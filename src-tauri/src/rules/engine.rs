use crate::models::*;
use super::script::{self,Session};
use super::local_data::{diagnostic_url, storage_url};
use super::search_request::Options as SearchOptions;
use crate::rules::extract::{
    extract_from_doc, extract_from_element, extract_from_json, html_to_paragraphs, resolve_url, rule_address, source_address,
    select_list,
};
use crate::rules::front_guard::{self, GuardState, DEFAULT_UA};
use crate::rules::scheduler::{bucket_host, HostScheduler, Priority, RequestOutcome};
use crate::rules::siteguard;
use crate::rules::verify;
use reqwest::cookie::Jar;
use reqwest::Client;
use scraper::Html;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// 单章正文最多跟随的额外分页数（防止站点分页成环导致无限抓取）。
const MAX_CONTENT_PAGES: usize = 20;

pub struct EngineContext<'a> {
    pub client: &'a Client,
    pub guard: &'a GuardState,
    pub settings: &'a AppSettings,
    pub scheduler: &'a HostScheduler,
}

#[derive(Clone)]
pub struct FetchedPage {
    pub final_url: String,
    pub text: String,
    pub status: u16,
    pub attempts: u32,
    pub ms: u64,
    /// 响应头（验证检测器需要读取 cf-mitigated / x-browser-renew 等信号）
    pub headers: reqwest::header::HeaderMap,
}

// Keep JSON rows relative to their own item, just like HTML result elements.
enum Row<'a> {
    Html(scraper::ElementRef<'a>),
    Json(&'a Value),
}

impl Row<'_> {
    fn raw(&self) -> String {
        match self {
            Self::Html(el) => el.html(),
            Self::Json(value) => value.to_string(),
        }
    }

    fn field(&self, rule: &FieldRule, doc: &Html, url: &str) -> String {
        match self {
            Self::Html(el) => extract_from_element(rule, doc, Some(*el), url),
            Self::Json(value) => extract_from_json(rule, value, url),
        }
    }
}

fn page_json(page: &FetchedPage) -> Option<Value> {
    let s = page.text.trim_start_matches('\u{feff}').trim_start();
    if s.starts_with(['{', '[']) {
        serde_json::from_str(s).ok()
    } else {
        None
    }
}

// 支持两类递归列表。不执行 JSONPath 内的脚本或任意表达式。
fn descendant_rows<'a>(root: &'a Value, path: &str) -> Option<Vec<Row<'a>>> {
    static FILTER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"^\[\?\(\s*@\.([\w-]+)\s*&&\s*@\.([\w-]+)\s*!=\s*(?:'([^']*)'|"([^"]*)")\s*\)\]$"#).unwrap()
    });
    let array = path.strip_suffix("[*]").filter(|key| {
        !key.is_empty() && key.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-')
    });
    let filter = FILTER.captures(path);
    if array.is_none() && filter.is_none() {
        return None;
    }
    let mut result = Vec::new();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        match node {
            Value::Object(map) => {
                if let Some(key) = array {
                    if let Some(Value::Array(list)) = map.get(key) {
                        result.extend(list.iter().map(Row::Json));
                    }
                } else if let Some(cond) = &filter {
                    let excluded = cond.get(3).or_else(|| cond.get(4)).unwrap().as_str();
                    if map.get(&cond[1]).is_some_and(|v| !v.is_null())
                        && map.get(&cond[2]).and_then(Value::as_str) != Some(excluded)
                    {
                        result.push(Row::Json(node));
                    }
                }
                stack.extend(map.values().rev());
            }
            Value::Array(list) => stack.extend(list.iter().rev()),
            _ => {}
        }
    }
    Some(result)
}

fn rows<'a>(doc: &'a Html, json: Option<&'a Value>, selector: &str) -> Vec<Row<'a>> {
    if selector.contains("||") {
        for alt in selector.split("||") {
            let items = rows(doc, json, alt.trim());
            if !items.is_empty() { return items; }
        }
        return vec![];
    }
    if let Some(path) = selector.strip_prefix("json:").or_else(|| json.map(|_| selector)) {
        if let (Some(root), Some(expr)) = (json, path.strip_prefix("$..")) {
            if let Some(found) = descendant_rows(root, expr) {
                return found;
            }
        }
        let mut values: Vec<_> = json.into_iter().collect();
        // A trailing [*] marks the final array; each additional [*] selects
        // one more nested array level. Drop only the trailing empty split
        // segment so `a[*][*]` becomes ["a", ""] and flattens twice.
        let mut parts: Vec<_> = path.split("[*]").collect();
        if parts.last() == Some(&"") {
            parts.pop();
        }
        for part in parts {
            values = values
                .into_iter()
                .filter_map(|v| super::extract::json_path_get(v, part.trim_start_matches('.')))
                .filter_map(Value::as_array)
                .flatten()
                .collect();
        }
        return values.into_iter().map(Row::Json).collect();
    }
    select_list(doc, selector)
        .into_iter()
        .map(Row::Html)
        .collect()
}

fn list_input(
    js: &Session,
    path: &str,
    page: &FetchedPage,
    selector: &str,
) -> Result<(Html, Option<Value>, String), String> {
    let doc = Html::parse_document(&page.text);
    let json = page_json(page);
    if !js.has(path) {
        return Ok((doc, json, selector.into()));
    }
    let raw = if js.raw_input(path) {
        Vec::new()
    } else {
        rows(&doc, json.as_ref(), selector)
            .iter()
            .map(Row::raw)
            .collect::<Vec<_>>()
    };
    let output = js.field(path, serde_json::to_string(&raw).unwrap_or_default())?;
    let data: Value =
        serde_json::from_str(&output).map_err(|_| format!("{path} JS 需要返回数组"))?;
    let array = data
        .as_array()
        .ok_or_else(|| format!("{path} JS 需要返回数组"))?;
    if array.iter().all(Value::is_string) {
        let has_json_objects = array.iter().any(|v| v.as_str().is_some_and(|x| x.trim_start().starts_with('{')));
        if has_json_objects && array.iter().all(|v| v.as_str().is_some_and(|x| x.trim_start().starts_with('{'))) {
            let parsed: Vec<Value> = array
                .iter()
                .filter_map(Value::as_str)
                .map(|x| serde_json::from_str::<Value>(x))
                .collect::<Result<_, _>>()
                .map_err(|_| format!("{path} JS 需要返回对象数组或 HTML 数组"))?;
            return Ok((doc, Some(Value::Array(parsed)), "json:$".into()));
        }
        let html = array.iter().filter_map(Value::as_str).collect::<String>();
        return Ok((Html::parse_document(&html), None, "body > *".into()));
    }
    Ok((doc, Some(data), "json:$".into()))
}

fn detail_context<'a>(
    init: Option<&str>, doc: &'a Html, json: Option<&'a Value>,
) -> Result<Option<Row<'a>>, String> {
    let Some(sel) = init.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let row = if let Some(data) = json {
        super::extract::json_path_get(data, sel.strip_prefix("json:").unwrap_or(sel))
            .filter(|v| v.is_object()).map(Row::Json)
    } else if sel.starts_with("json:") {
        None
    } else {
        select_list(doc, sel).into_iter().next().map(Row::Html)
    };
    row.map(Some).ok_or_else(|| "ruleBookInfo.init 未匹配详情容器或 JSON 对象".into())
}

fn page_field(rule: &FieldRule, doc: &Html, json: Option<&Value>, url: &str) -> String {
    if let Some(data) = json {
        if rule.kind.is_group() || matches!(rule.kind, ExtractKind::Template | ExtractKind::Json | ExtractKind::Css) {
            return extract_from_json(rule, data, url);
        }
    }
    extract_from_doc(rule, doc, url)
}

#[derive(Clone)]
pub struct BookInfoData {
    pub name: String,
    pub author: String,
    pub cover: String,
    pub intro: String,
    pub kind: String,
    pub word_count: String,
    pub last_chapter: String,
    pub toc_url: String,
    // Never serialize the script's request body, headers or query into the bookshelf.
    pub(crate) toc_request: Option<TocRequest>,
}

#[derive(Clone)]
pub(crate) struct TocRequest {
    address: String,
    options: SearchOptions,
}

fn scripted_toc(source: &BookSource, base: &str, raw: String) -> Result<(String, Option<TocRequest>), String> {
    if raw.trim().is_empty() {
        return Ok((base.to_owned(), None));
    }
    let invalid = || "目录请求选项无效，仅支持 GET 或携带字符串请求体的 POST".to_owned();
    let (address, options) = SearchOptions::split(raw.trim()).map_err(|_| invalid())?;
    let target = Session::resolve_target("ruleBookInfo.tocUrl", address.to_owned(), source, base)?;
    let method = options.method.as_deref().unwrap_or("GET");
    options.check(&target, method, source.toc.render.is_some()).map_err(|_| invalid())?;
    if method == "GET" && options.headers.is_empty() {
        return Ok((target, None));
    }
    if source.toc.render.is_some() || source.front_guard.is_some() || (method == "POST" && options.body.is_none()) {
        return Err(invalid());
    }
    Ok((String::new(), Some(TocRequest { address: target, options })))
}

#[derive(Clone)]
pub struct TocData {
    pub chapters: Vec<Chapter>,
    pub pages: usize,
    pub ms: u64,
}

pub struct FetchedContent {
    pub title: String,
    pub content: String,
    pub paragraphs: Vec<String>,
}

/// Error prefix consumed by the reader UI to open the source's login flow.
pub const LOGIN_REQUIRED_PREFIX: &str = "bb-login::";
/// Error prefix for a site that serves only a preview on the web even when
/// the user is logged in (Fanqie after chapter 10).
pub const WEB_PREVIEW_PREFIX: &str = "bb-web-preview::";

/// Fanqie's own web login page. Some book sources only mention the login page
/// inside an unextractable script, so the built-in Fanqie handler can always
/// fall back to this address.
pub use super::fanqie::{default_login_url, login_cookies_authenticated, FANQIE_WEB_LOGIN_URL};
pub use super::front_guard::{washai_login_url, WASHAI_WEB_LOGIN_URL};
use super::fanqie::{ChapterAccess, fanqie_chapter_access};

/// 缓存正文是否属于登录截断/试读：番茄看旧提示标记，书海阁看约 300 字短正文。
pub fn cached_content_is_login_gated(source: &BookSource, content: &str) -> bool {
    super::fanqie::cached_content_is_login_gated(source, content)
        || front_guard::suspected_trial_excerpt(source, content)
}

fn login_required_error(detail: &str) -> String {
    format!("{LOGIN_REQUIRED_PREFIX}{detail}")
}

fn web_preview_error(detail: &str) -> String {
    format!("{WEB_PREVIEW_PREFIX}{detail}")
}

/// Always emit the prefix so the reader shows the login action, even when the
/// source author did not expose a browser login address. Clicking it either
/// opens Fanqie's built-in login page or reports that the address is missing.
fn source_login_required_error(source: &BookSource, detail: &str) -> String {
    if source.login_url.as_deref().is_some_and(|url| !url.trim().is_empty())
        || default_login_url(source).is_some()
        || washai_login_url(source).is_some()
        || source.login.as_ref().is_some_and(|l| !l.is_empty())
    {
        login_required_error(detail)
    } else {
        login_required_error(&format!(
            "{detail}；该书源尚未配置网页登录地址，请到书源详情填写登录页"
        ))
    }
}

fn is_login_landing_url(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    parsed
        .path()
        .to_ascii_lowercase()
        .split('/')
        .any(|segment| {
            matches!(
                segment.split('.').next().unwrap_or(segment),
                "login" | "signin" | "sign-in" | "sign_in" | "passport"
            )
        })
}

fn source_ua(source: &BookSource) -> String {
    source
        .header
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| DEFAULT_UA.to_string())
}

/// 该请求实际使用的 User-Agent（登录 / Cloudflare 验证窗口也使用同一个 UA，保证 Cookie 可复用）。
pub fn effective_ua(source: &BookSource) -> String {
    source_ua(source)
}

fn encode_key(key: &str, charset: &str) -> String {
    let enc = encoding_rs::Encoding::for_label(charset.trim().as_bytes()).unwrap_or(encoding_rs::UTF_8);
    let (cow, _, _) = enc.encode(key);
    url::form_urlencoded::byte_serialize(&cow).collect()
}

/// Evaluate the deliberately tiny arithmetic subset accepted in URL templates.
/// Only `page`, integer literals, parentheses and `+ - *` are allowed. Keep this
/// parser local instead of evaluating arbitrary JavaScript: search URLs can come
/// from imported third-party sources.
fn evaluate_page_expression(input: &str, page: i64) -> Option<i64> {
    struct Parser<'a> {
        input: &'a [u8],
        pos: usize,
        page: i64,
    }

    impl Parser<'_> {
        fn skip_ws(&mut self) {
            while self.input.get(self.pos).is_some_and(u8::is_ascii_whitespace) {
                self.pos += 1;
            }
        }

        fn add_sub(&mut self) -> Option<i64> {
            let mut value = self.mul()?;
            loop {
                self.skip_ws();
                match self.input.get(self.pos).copied() {
                    Some(b'+') => {
                        self.pos += 1;
                        value = value.checked_add(self.mul()?)?;
                    }
                    Some(b'-') => {
                        self.pos += 1;
                        value = value.checked_sub(self.mul()?)?;
                    }
                    _ => return Some(value),
                }
            }
        }

        fn mul(&mut self) -> Option<i64> {
            let mut value = self.unary()?;
            loop {
                self.skip_ws();
                if self.input.get(self.pos) == Some(&b'*') {
                    self.pos += 1;
                    value = value.checked_mul(self.unary()?)?;
                } else {
                    return Some(value);
                }
            }
        }

        fn unary(&mut self) -> Option<i64> {
            self.skip_ws();
            match self.input.get(self.pos).copied() {
                Some(b'-') => {
                    self.pos += 1;
                    self.unary()?.checked_neg()
                }
                Some(b'+') => {
                    self.pos += 1;
                    self.unary()
                }
                _ => self.primary(),
            }
        }

        fn primary(&mut self) -> Option<i64> {
            self.skip_ws();
            if self.input.get(self.pos) == Some(&b'(') {
                self.pos += 1;
                let value = self.add_sub()?;
                self.skip_ws();
                if self.input.get(self.pos) != Some(&b')') {
                    return None;
                }
                self.pos += 1;
                return Some(value);
            }
            if self.input[self.pos..].starts_with(b"page") {
                let end = self.pos + 4;
                if end == self.input.len()
                    || !(self.input[end].is_ascii_alphanumeric() || self.input[end] == b'_')
                {
                    self.pos = end;
                    return Some(self.page);
                }
            }
            let start = self.pos;
            while self.input.get(self.pos).is_some_and(u8::is_ascii_digit) {
                self.pos += 1;
            }
            if start == self.pos {
                return None;
            }
            std::str::from_utf8(&self.input[start..self.pos])
                .ok()?
                .parse::<i64>()
                .ok()
        }
    }

    let mut parser = Parser { input: input.as_bytes(), pos: 0, page };
    let value = parser.add_sub()?;
    parser.skip_ws();
    (parser.pos == parser.input.len()).then_some(value)
}

// Recognize the common Legado path template without evaluating arbitrary expressions.
fn render_template_with_key(tpl: &str, encoded_key: &str, key: &str, page: Option<&str>) -> String {
    let mut out = tpl
        .replace("{{key}}", encoded_key)
        .replace("{{searchKey}}", encoded_key);
    if out.contains("{{encodeURIComponent(") {
        // JS uses UTF-8 and %20 even when the source's form charset is GBK.
        let component = encode_key(key, "utf-8")
            .replace('+', "%20")
            .replace("%21", "!").replace("%27", "'")
            .replace("%28", "(").replace("%29", ")").replace("%7E", "~");
        out = out.replace("{{encodeURIComponent(key)}}", &component)
            .replace("{{encodeURIComponent(searchKey)}}", &component);
    }
    if let Some(p) = page {
        out = out.replace("{{page}}", p).replace("{{searchPage}}", p);
        if let Ok(number) = p.parse::<u32>() {
            if out.contains("{{") {
                static PAGE_SUFFIX: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
                    regex::Regex::new(r#"\{\{\s*page\s*>\s*1\s*\?\s*(?:'/'|"/")\s*\+\s*page\s*:\s*(?:''|"")\s*\}\}"#).unwrap()
                });
                let suffix = if number > 1 { format!("/{number}") } else { String::new() };
                out = PAGE_SUFFIX.replace_all(&out, suffix.as_str()).into_owned();
            }
        }
        if let Ok(number) = p.parse::<i64>() {
            if out.contains("{{") {
                static PAGE_NUMBER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
                    regex::Regex::new(r"\{\{\s*([^{}]*?)\s*\}\}").unwrap()
                });
                out = PAGE_NUMBER
                    .replace_all(&out, |caps: &regex::Captures| {
                        evaluate_page_expression(&caps[1], number)
                            .map(|value| value.to_string())
                            .unwrap_or_else(|| caps[0].to_string())
                    })
                    .into_owned();
            }
        }
    }
    out
}

fn check_search_template(value: &str) -> Result<(), String> {
    if value.contains("{{") && value.contains("}}") {
        return Err("搜索模板包含暂不支持的表达式，请检查 searchUrl 或请求体，未发送请求".into());
    }
    Ok(())
}

/// 构造交给验证窗口打开的 URL：对于 POST 表单搜索，把表单字段拼到查询串，
/// 这样验证窗口打开的 URL 本身就会触发站点搜索门禁页（如 69shuba 的 Turnstile 页面），
/// 完成验证并刷新后 Cookie 才会真正写入浏览器存储。
fn guard_nav_url(url: &str, method: &str, body: Option<&str>) -> String {
    if method.eq_ignore_ascii_case("POST") {
        if let Some(b) = body {
            let b = b.trim();
            if !b.is_empty()
                && b.len() < 2000
                && b.contains('=')
                && !b.starts_with('{')
                && !b.contains('\n')
                && !url.contains('?')
            {
                return format!("{}?{}", url, b);
            }
        }
    }
    url.to_string()
}

/// Legado 的静态搜索入口可以是根路径或相对路径。仅允许在原站内补全。
fn static_search_url(base: &str, rendered: String) -> Result<String, String> {
    check_search_template(&rendered)?;
    source_address(base, &rendered).ok_or_else(|| "搜索地址无效".into())
}

fn diagnostic_search_url(source: &BookSource, keyword: &str) -> String {
    if source
        .scripts
        .as_ref()
        .is_some_and(|p| p.fields.contains_key("searchUrl"))
    {
        return "JS 动态计算（不展示脚本和运行参数）".into();
    }
    let charset = source.search.charset.as_deref().unwrap_or("utf-8");
    let rendered = render_template_with_key(
        &source.search.url, &encode_key(keyword, charset), keyword, Some("1"),
    );
    if super::local_data::is_local_data(&rendered) {
        return diagnostic_url(&rendered).to_owned();
    }
    static_search_url(&source.url, rendered).unwrap_or_else(|_| "未生成有效搜索地址".into())
}

fn render_template(tpl: &str, key: &str, page: Option<&str>) -> String {
    let encoded_key = encode_key(key, "utf-8");
    render_template_with_key(tpl, &encoded_key, key, page)
}

fn charset_from_content_type(ct: &str) -> Option<String> {
    let lower = ct.to_ascii_lowercase();
    let pos = lower.find("charset=")?;
    let rest = &lower[pos + 8..];
    let label: String = rest
        .trim_start_matches(['"', '\'', ' '])
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
        .collect();
    if label.is_empty() {
        None
    } else {
        Some(label)
    }
}

/// 按响应头 / HTML meta / BOM 识别字符集并解码（大量中文小说站仍是 GBK / GB2312）。
pub fn decode_body(headers: &reqwest::header::HeaderMap, bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    let ct = headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let mut label = charset_from_content_type(ct);
    if label.is_none() {
        // 只看页面头部 4096 字节里的 <meta charset> / <meta http-equiv="Content-Type" content="...charset=...">
        let head_len = bytes.len().min(4096);
        let head = String::from_utf8_lossy(&bytes[..head_len]).to_ascii_lowercase();
        label = head.find("charset=").map(|pos| {
            let rest = &head[pos + 8..];
            rest.trim_start_matches(['"', '\'', ' ', '='])
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
                .collect::<String>()
        });
    }
    let label = label.unwrap_or_else(|| "utf-8".to_string());
    let enc = encoding_rs::Encoding::for_label(label.trim().as_bytes()).unwrap_or(encoding_rs::UTF_8);
    let (cow, _, _) = enc.decode(bytes);
    cow.into_owned()
}

/// 内容为空时的验证兜底：书源声明「有验证」时，用检测器判断这次响应是否被站点验证拦截。
/// 命中返回通用守卫错误（上层据此弹出验证窗口并重试），未命中返回 None，交给原有的规则错误。
///
/// 生效的检测器 = 全局开关 ∩ 该站点（按 host）单独配置；站点未配置时沿用全局开关。
fn guard_verdict(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    url: &str,
    page: &FetchedPage,
) -> Option<String> {
    // 生效策略：书源单独配置（auto / ask → 开启；off → 关闭）优先；
    // inherit 或缺省时继承全局策略（全局 off 才关闭），同时兼容旧数据的 needs_guard 标记。
    // `data:` 是书源阶段之间的本地 JSON 交接地址，不是站点响应，不能拿去判拦截或开验证窗口。
    if super::local_data::is_local_data(url) {
        return None;
    }
    let effective = match source.guard_mode.as_deref() {
        Some("auto") | Some("ask") => true,
        Some("off") => false,
        _ => source.needs_guard || ctx.settings.global_guard_mode != "off",
    };
    if !effective {
        return None;
    }
    let host = siteguard::host_of(&source.url);
    let enabled = verify::resolve_enabled(
        &ctx.settings.guard_detectors,
        ctx.settings.guard_site_rules.get(&host),
        &ctx.settings.custom_detectors,
    );
    if enabled.is_empty() {
        return None;
    }
    let probe = verify::Probe {
        url,
        status: page.status,
        headers: &page.headers,
        body: &page.text,
        expects_content: true,
    };
    let verdict = verify::detect(&probe, &enabled, &ctx.settings.custom_detectors)?;
    Some(siteguard::guard_error(url, &verdict))
}

pub async fn get_html(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    url: &str,
) -> Result<FetchedPage, String> {
    request_html(ctx, source, "GET", url, None).await
}
pub async fn get_html_with_priority(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    url: &str,
    priority: Priority,
) -> Result<FetchedPage, String> {
    request_html_with_priority(ctx, source, "GET", url, None, priority).await
}

/// 发起一次页面请求（GET / POST），返回解码后的 HTML。
pub async fn request_html(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    method: &str,
    url: &str,
    body: Option<&str>,
) -> Result<FetchedPage, String> {
    request_html_with_priority(ctx, source, method, url, body, Priority::Interactive).await
}

fn parse_retry_after_ms(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let raw = headers
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim();
    let secs = raw.parse::<u64>().ok()?;
    Some(secs.saturating_mul(1000))
}

/// 所有页面请求都会先经过按站礼貌调度器（HostScheduler）：单站串行、间隔+抖动、
/// 优先级排队、自适应降速与站点冷却。priority 决定它在站内队列中的先后。
tokio::task_local! { static TEST_INTERACTIVE: bool; }

pub async fn request_html_with_priority(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    method: &str,
    url: &str,
    body: Option<&str>,
    priority: Priority,
) -> Result<FetchedPage, String> {
    let interactive = TEST_INTERACTIVE.try_with(|v| *v).unwrap_or(true);
    request_page(ctx, source, method, url, body, priority, interactive, None).await
}

/// 请求头：静态 `header` 与动态 `header` 脚本合并。Legado 书源可用 `header: @js: ...`
/// 在每次请求前计算请求头（如按时间戳签名、附带登录 Token），脚本返回 JSON 对象。
/// 返回的第二个集合是动态脚本生成的请求头名（小写）：它们是按当前请求现场算出的签名/令牌，
/// 跨站时不能按静态头白名单裁掉（如聚合源 `bookSourceUrl` 不是真实地址、接口在 API 域名）；
/// 这类头只在 `request_hop` 里按站点授权发往已授权目标。
async fn request_headers(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    url: &str,
) -> Result<(BTreeMap<String, String>, BTreeSet<String>), String> {
    // 持久化的登录请求头（source.putLoginHeader）：Legado 每次请求都会自动附带，规则静态 header 可覆盖
    let mut headers = BTreeMap::new();
    let mut scripted: BTreeSet<String> = BTreeSet::new();
    let stored = ctx.scheduler.store_get(&source.id, "loginHeader", "");
    let same_site = url::Url::parse(&source.url).ok().zip(url::Url::parse(url).ok())
        .is_some_and(|(site, target)| site.scheme() == "https" && site.origin() == target.origin());
    if same_site && !stored.trim().is_empty() {
        if let Ok(serde_json::Value::Object(obj)) = serde_json::from_str::<serde_json::Value>(&stored) {
            for (k, v) in obj {
                let text = match v {
                    serde_json::Value::String(text) => text,
                    serde_json::Value::Null => continue,
                    other => other.to_string(),
                };
                if !text.trim().is_empty() {
                    headers.insert(k, text);
                }
            }
        }
    }
    for (key, value) in &source.header {
        if key.eq_ignore_ascii_case("referer") && !same_site { continue; }
        headers.retain(|name, _| !name.eq_ignore_ascii_case(key));
        headers.insert(key.clone(), value.clone());
    }
    // URL 动态切换站点时不能继承原站凭据。域名 Cookie 由站点存储按目标地址匹配。
    let allowed = |key: &str| same_site || !matches!(key.to_ascii_lowercase().as_str(),
        "cookie" | "authorization" | "proxy-authorization" | "x-api-key" | "x-auth-token" | "token" | "x-token");
    headers.retain(|k,_| allowed(k));
    let has_script = source
        .scripts
        .as_ref()
        .is_some_and(|plan| plan.fields.contains_key("header"));
    if !has_script {
        return Ok((headers, scripted));
    }
    let page = FetchedPage {
        final_url: url.to_string(),
        text: String::new(),
        status: 0,
        attempts: 0,
        ms: 0,
        headers: Default::default(),
    };
    let (_, raw) = script::parse(ctx.scheduler, source, "header", page, "", |_, _, js| {
        js.field("header", String::new())
    })
    .await?;
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok((headers, scripted));
    }
    let value: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| "header JS 输出不是 JSON 对象".to_string())?;
    let obj = value
        .as_object()
        .ok_or_else(|| "header JS 输出不是 JSON 对象".to_string())?;
    for (k, v) in obj {
        let text = match v {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Null => continue,
            other => other.to_string(),
        };
        let lower = k.to_ascii_lowercase();
        // 动态脚本头是书源按当前请求现场计算的（签名、令牌等），不按敏感头名称拒绝；
        // 只拦截连接控制头与非法报文，避免脚本改写连接语义。
        if text.trim().is_empty()
            || k.is_empty()
            || k.len() > 64
            || k.bytes().any(|b| b <= b' ' || b == b':' || b == 0x7f)
            || text.contains(['\r', '\n'])
            || matches!(lower.as_str(),
                "host" | "content-length" | "transfer-encoding" | "connection"
                | "upgrade" | "keep-alive" | "proxy-connection" | "te" | "trailer" | "expect")
        {
            continue;
        }
        headers.retain(|name, _| !name.eq_ignore_ascii_case(k));
        headers.insert(k.clone(), text);
        scripted.insert(lower);
    }
    Ok((headers, scripted))
}

// 只适用于引擎自身的阅读请求。脚本补充联网、登录窗口等有独立的授权流程。
fn public_target(url: &url::Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.host() {
        Some(url::Host::Domain(name)) => {
            let name = name.trim_end_matches('.');
            if !name.contains('.') || name.ends_with(".localhost") || name.ends_with(".local")
                || name.ends_with(".internal") || name.ends_with(".lan") {
                return false;
            }
        }
        Some(url::Host::Ipv4(ip)) if super::script_get::is_public_ip(ip.into()) => {}
        Some(url::Host::Ipv6(ip)) if super::script_get::is_public_ip(ip.into()) => {}
        _ => return false,
    }
    true
}

fn cleartext_credentials(url: &url::Url, body: Option<&str>) -> bool {
    if url.scheme() != "http" { return false; }
    if url.query_pairs().any(|(name, _)| super::local_data::credential_key(&name)) { return true; }
    let Some(body) = body else { return false; };
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        return super::local_data::has_credentials(&value);
    }
    url::form_urlencoded::parse(body.as_bytes()).any(|(name, _)| super::local_data::credential_key(&name))
}

fn ordinary_read(url: &url::Url, body: Option<&str>) -> bool {
    if !public_target(url) { return false; }
    if url.query_pairs().any(|(key, _)| super::local_data::credential_key(&key)) {
        return false;
    }
    let Some(body) = body.map(str::trim).filter(|s| !s.is_empty()) else { return true };
    // 只自动提交常用搜索、分页和书籍标识字段。未知结构和不透明正文仍需确认。
    let ordinary_field = |name: &str| matches!(
        name.to_ascii_lowercase().replace(['_', '-'], "").as_str(),
        "q" | "s" | "wd" | "w" | "k" | "key" | "keys" | "keyword" | "keywords" | "query"
        | "search" | "searchkey" | "searchword" | "searchtype" | "searchtext" | "word"
        | "name" | "bookname" | "title" | "author" | "id" | "bookid" | "chapterid"
        | "page" | "p" | "pageno" | "pagenum" | "pagesize" | "limit" | "offset"
        | "type" | "sort" | "order" | "submit" | "action" | "classid" | "category"
    );
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(body) {
        return map.iter().all(|(k, v)| ordinary_field(k) && !v.is_array() && !v.is_object());
    }
    body.contains('=') && url::form_urlencoded::parse(body.as_bytes()).all(|(k, _)| ordinary_field(&k))
}

async fn check_read_target(
    ctx: &EngineContext<'_>, source: &BookSource, raw: &str, method: &str,
    body: Option<&str>, forwarding: bool,
) -> Result<(), String> {
    let target = url::Url::parse(raw).map_err(|_| "书源请求地址无效")?;
    if cleartext_credentials(&target, body) && !super::consent::test_loopback(raw) { return Err("禁止通过 HTTP 发送登录参数，请使用 HTTPS".into()); }
    if !public_target(&target) && !super::consent::test_loopback(raw) { return Err("书源请求仅允许公网 HTTP(S) 地址".into()); }
    if ordinary_read(&target, body) {
        return Ok(());
    }
    let purpose = if forwarding {
        "跳转将转发可能含登录信息的请求正文。"
    } else {
        "请求可能含敏感参数、非普通搜索数据，或目标为本地地址。"
    };
    ctx.scheduler.consent.network(&source.url, raw, method, purpose, forwarding).await
}

// 封面由前端加载。按目标站点合并同批确认，拒绝封面时仍保留书籍。
async fn check_cover(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    cover: &mut String,
    decisions: &mut BTreeMap<String, bool>,
) {
    let Ok(url) = url::Url::parse(cover) else {
        return;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return;
    }
    if !url.username().is_empty() || url.password().is_some() {
        cover.clear();
        return;
    }
    // 常规图片不写入授权缓存，避免同站其他含凭据的图片复用放行结果。
    if (!public_target(&url) || cleartext_credentials(&url, None)) && !super::consent::test_loopback(cover) { cover.clear(); return; }
    if ordinary_read(&url, None) {
        return;
    }
    let origin = url.origin().ascii_serialization();
    let allowed = if let Some(allowed) = decisions.get(&origin) {
        *allowed
    } else {
        let allowed = ctx
            .scheduler
            .consent
            .network(
                &source.url,
                cover,
                "GET",
                "允许加载该站点的本批书籍封面？",
                false,
            )
            .await
            .is_ok();
        decisions.insert(origin, allowed);
        allowed
    };
    if !allowed {
        cover.clear();
    }
}

async fn request_page(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    method: &str,
    url: &str,
    body: Option<&str>,
    priority: Priority,
    interactive: bool,
    search: Option<&SearchOptions>,
) -> Result<FetchedPage, String> {
    let mut target = url.to_owned();
    let mut method = method;
    let mut body = body;
    let mut search = search;
    let mut cross_redirect = false;
    let mut strip_private_headers = false;
    for _ in 0..=10 {
        // Forwarding a POST is a separate decision. For the initial request, check
        // credentials first so granting script trust can cover reading in one prompt.
        if strip_private_headers {
            check_read_target(ctx, source, &target, method, body, cross_redirect && body.is_some()).await?;
        }
        let page = request_hop(
            ctx,
            source,
            method,
            &target,
            body,
            priority,
            interactive,
            search,
            strip_private_headers,
        )
        .await?;
        if !matches!(page.status, 301 | 302 | 303 | 307 | 308) {
            return Ok(page);
        }
        let current = url::Url::parse(&page.final_url).map_err(|_| "无效的书源地址")?;
        let next = page
            .headers
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| current.join(s).ok())
            .ok_or("书源跳转地址无效")?;
        if matches!(page.status, 301 | 302 | 303) {
            method = "GET";
            body = None;
        }
        cross_redirect = current.origin() != next.origin();
        if cross_redirect {
            strip_private_headers = true;
            search = None;
        }
        target = next.to_string();
    }
    Err("书源请求跳转次数过多".into())
}

async fn request_hop(
    ctx: &EngineContext<'_>, source: &BookSource, method: &str, url: &str, body: Option<&str>,
    priority: Priority, interactive: bool, search: Option<&SearchOptions>, strip_private_headers: bool,
) -> Result<FetchedPage, String> {
    let timeout_ms = source.timeout_ms.unwrap_or(ctx.settings.timeout_ms).clamp(3000, 300000);
    // A single approval never authorizes another transmission on a failed connection.
    let target = url::Url::parse(url).map_err(|_| "书源请求地址无效")?;
    #[cfg(test)]
    if let Some(scope) = &ctx.scheduler.consent.fixture_scope { scope.check(&target)?; }
    if !public_target(&target) && !super::consent::test_loopback(url) {
        return Err("书源请求仅允许公网 HTTP(S) 地址".into());
    }
    if cleartext_credentials(&target, body) && !super::consent::test_loopback(url) {
        return Err("禁止通过 HTTP 发送登录参数，请使用 HTTPS".into());
    }
    let cross_site = !url::Url::parse(&source.url).is_ok_and(|site| site.origin() == target.origin());
    let retries = if (cross_site && !ordinary_read(&target, body)) || strip_private_headers { 0 } else {
        source.max_retries.unwrap_or(ctx.settings.max_retries).min(4)
    };
    let is_post = method.eq_ignore_ascii_case("POST");
    let (mut source_headers, scripted_headers) = request_headers(ctx, source, url).await?;
    if cross_site && !strip_private_headers {
        source_headers.retain(|name, _| {
            let lower = name.to_ascii_lowercase();
            scripted_headers.contains(&lower) || super::search_request::allowed_header(&lower)
        });
    }
    // Script trust is separate from a reading approval, even for www aliases.
    let credentials: Vec<_> = scripted_headers.iter()
        .filter(|name| !super::search_request::allowed_header(name))
        .map(|name| (name.clone(), true)).collect();
    let origin = target.origin().ascii_serialization();
    let mut saved_trust = false;
    if !strip_private_headers && !credentials.is_empty() {
        if target.scheme() != "https" && !super::consent::test_loopback(&origin) {
            return Err("禁止通过 HTTP 发送脚本凭据，请使用 HTTPS".into());
        }
        if cross_site {
            let access = super::consent::ScriptAccess {
                origin: &origin, method, headers: &credentials, body: body.is_some(),
                insecure: target.scheme() != "https", same_site: false,
            };
            saved_trust = ctx.scheduler.consent.request_permission(&source.url, &access)
                .await.map_err(|_| "SCRIPT_ORIGIN_CONFIRMATION_REQUIRED 未允许脚本向该站点发送认证头")?;
        }
    }
    if !strip_private_headers && (credentials.is_empty() || !cross_site) {
        check_read_target(ctx, source, url, method, body, false).await?;
    }
    if target.scheme() == "http" && !super::consent::test_loopback(url) {
        source_headers.retain(|name, _| super::search_request::allowed_header(&name.to_ascii_lowercase()));
    }
    if strip_private_headers {
        source_headers.retain(|name,_| matches!(name.to_ascii_lowercase().as_str(),
            "content-type" | "user-agent" | "accept" | "accept-language"));
    }
    if let Some(options) = search {
        source_headers.retain(|k,_| !options.headers.contains_key(&k.to_ascii_lowercase()));
        source_headers.extend(options.headers.clone());
    }
    let header = |name: &str, fallback: &str| source_headers.iter()
        .find(|(k,_)| k.eq_ignore_ascii_case(name))
        .map(|(_,v)| v.clone()).unwrap_or_else(|| fallback.to_owned());
    let dynamic_post = search.is_some() && is_post;
    // 逐跳检查目标，复用连接池，避免每本书或每次跳转都新建客户端。
    let session = ctx.guard.for_source(&source.id, &source.url);
    let pool = &session.reading_client;
    if pool.get().is_none() {
        let client = reading_client()?;
        let _ = pool.set(client);
    }
    let client = pool.get().expect("reading client initialized");
    let host = bucket_host(url);
    let mut last_err = String::new();
    let started = Instant::now();
    let mut attempts = 0u32;
    for attempt in 0..=retries {
        attempts = attempt + 1;
        let permit = match ctx.scheduler.acquire(&host, priority).await {
            Ok(p) => p,
            Err(e) => {
                last_err = e;
                break;
            }
        };
        // 合并书源 header 里的 Cookie、内存 Jar 会话 Cookie 与持久化的登录 / Cloudflare Cookie
        let cookie = url::Url::parse(url)
            .ok()
            .map(|u| siteguard::cookie_header_with(&session.jar, source, &u, &source_headers))
            .unwrap_or_default();
        let mut builder = if is_post {
            client
                .post(url)
                .header(
                    reqwest::header::CONTENT_TYPE,
                    header("content-type", "application/x-www-form-urlencoded"),
                )
                .body(body.unwrap_or("").to_string())
        } else {
            client.get(url)
        };
        let ua = source_headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
            .map(|(_, v)| v.clone())
            .unwrap_or_else(|| source_ua(source));
        builder = builder
            .timeout(Duration::from_millis(timeout_ms))
            .header("User-Agent", ua)
            .header(
                "Accept",
                header("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"),
            )
            .header("Accept-Language", header("accept-language", "zh-CN,zh;q=0.9"));
        for (k, v) in &source_headers {
            if k.eq_ignore_ascii_case("user-agent")
                || k.eq_ignore_ascii_case("accept")
                || k.eq_ignore_ascii_case("accept-language")
                || k.eq_ignore_ascii_case("cookie")
                || (is_post && k.eq_ignore_ascii_case("content-type"))
            {
                continue;
            }
            builder = builder.header(k, v);
        }
        if !cookie.is_empty() {
            builder = builder.header(reqwest::header::COOKIE, cookie.as_str());
        }
        #[cfg(test)]
        if let Some(scope) = &ctx.scheduler.consent.fixture_scope { scope.check(&target)?; }
        if saved_trust && !ctx.scheduler.consent.request_allowed(&origin, method, true) {
            return Err("书源脚本授权已撤销".into());
        }
        ctx.scheduler.note_target(&source.id, &target);
        match builder.send().await {
            Ok(resp) => {
                #[cfg(test)]
                if let Some(scope) = &ctx.scheduler.consent.fixture_scope { scope.observe(resp.status().as_u16()); }
                if target.scheme() == "https" {
                    for item in resp.headers().get_all(reqwest::header::SET_COOKIE) {
                        if let Ok(value) = item.to_str() { session.jar.add_cookie_str(value, &target); }
                    }
                }
                let status = resp.status();
                let final_url = resp.url().to_string();
                let headers = resp.headers().clone();
                if matches!(status.as_u16(),301|302|303|307|308) {
                    let ms = permit.elapsed_ms();
                    permit.finish(RequestOutcome::Success { status: status.as_u16(), latency_ms: ms });
                    return Ok(FetchedPage { final_url, headers, status: status.as_u16(), text: String::new(), attempts, ms });
                }
                let retry_after_ms = parse_retry_after_ms(&headers);
                let bytes = match resp.bytes().await {
                    Ok(b) => b,
                    Err(e) => {
                        let latency_ms = permit.elapsed_ms();
                        permit.finish(RequestOutcome::NetworkError {
                            timeout: e.is_timeout(),
                            latency_ms,
                        });
                        // A body read can also be cut off by the peer before the
                        // configured deadline. Do not label that as a timeout.
                        let timed_out = e.is_timeout();
                        last_err = if timed_out {
                            format!(
                                "读取响应超时（单次请求上限 {} ms，可在「设置 → 请求超时」调大）",
                                timeout_ms
                            )
                        } else {
                            format!("读取响应失败或连接被中断: {}", e)
                        };
                        if attempt < retries {
                            tokio::time::sleep(Duration::from_millis(550 * (attempt as u64 + 1))).await;
                        }
                        continue;
                    }
                };
                let text = decode_body(&headers, &bytes);
                // Cloudflare 人机验证：交给站点守卫（验证窗口）处理后重试
                if siteguard::is_cloudflare_challenge(status.as_u16(), &headers, &text) {
                    permit.finish(RequestOutcome::Challenge);
                    // 聚合检索只返回待验证状态，不在后台弹出站点页面。
                    // 动态正文只发往已核对的目标，不拼入验证页面地址或在浏览器重放。
                    if !interactive || dynamic_post || source.scripts.is_some() {
                        return Err(siteguard::cf_error(url));
                    }
                    // 非浏览器 TLS/HTTP2 指纹会被 Bot 防护拦截（如 69shuba 即使带合法 cf_clearance 仍返回 403），
                    // 统一改走 WebView 浏览器数据通道：复用浏览器 Cookie、真实指纹，并处理站点 Turnstile 门禁页。
                    let nav_url = guard_nav_url(url, method, body);
                    match siteguard::browser_fetch(url, method, &source_headers, body, timeout_ms).await {
                        Ok(b) => {
                            let mut bheaders = reqwest::header::HeaderMap::new();
                            if !b.server.is_empty() {
                                if let Ok(v) = reqwest::header::HeaderValue::from_str(&b.server) {
                                    bheaders.insert("server", v);
                                }
                            }
                            if siteguard::is_cloudflare_challenge(b.status, &bheaders, &b.text) {
                                let lower = b.text.to_ascii_lowercase();
                                // 仅当响应确实是可交互的挑战页时才交给桌面验证窗口；
                                // Cloudflare 边缘直接返回的短 403（page not found / access denied）没有可验证内容，
                                // 开窗口只会白等到 120 秒超时，这里直接给出可读错误。
                                let interactive_challenge = lower.contains("just a moment")
                                    || lower.contains("checking your browser")
                                    || lower.contains("cf-chl")
                                    || lower.contains("challenge-platform")
                                    || lower.contains("cf-turnstile")
                                    || lower.contains("__cf_chl")
                                    || b.text.len() > 128;
                                #[cfg(desktop)]
                                {
                                    if interactive_challenge {
                                        return Err(siteguard::cf_error(&nav_url));
                                    }
                                    return Err(format!(
                                        "请求失败（{}）：站点返回 HTTP {}，已被站点人机验证/风控暂时拦截，请稍后重试",
                                        url, b.status
                                    ));
                                }
                                #[cfg(not(desktop))]
                                {
                                    // Android 的浏览器通道已由原生隐藏 WebView 处理过站点验证；
                                    // 这里不再回退到“主 WebView 导航验证页”，避免销毁应用前端上下文。
                                    let _ = interactive_challenge;
                                    return Err(format!(
                                        "请求失败（{}）：站点返回 HTTP {}，可能触发了站点人机验证或风控限制，请稍后重试",
                                        url, b.status
                                    ));
                                }
                            }
                            if (200..300).contains(&b.status) && !b.text.trim().is_empty() {
                                return Ok(FetchedPage {
                                    final_url: b.final_url,
                                    text: b.text,
                                    status: b.status,
                                    attempts,
                                    ms: started.elapsed().as_millis() as u64,
                                    headers: bheaders,
                                });
                            }
                            if b.status == 401 && b.text.trim().is_empty() {
                                return Err(format!(
                                    "请求失败（{}）：站点返回 HTTP 401，可能暂时限制了访问，请稍后在浏览器中打开站点完成验证后重试",
                                    url
                                ));
                            }
                            return Err(format!(
                                "请求失败（{}）：浏览器通道 HTTP {}（{} 字节）",
                                url,
                                b.status,
                                b.text.len()
                            ));
                        }
                        Err(e) => {
                            // 浏览器通道已经展示过验证窗口/门禁页，这里直接返回可读错误，避免再次弹窗循环
                            return Err(format!("请求失败（{}）：{}", url, e));
                        }
                    }
                }
                let latency_ms = permit.elapsed_ms();
                if status.is_success() && !text.trim().is_empty() {
                    permit.finish(RequestOutcome::Success {
                        status: status.as_u16(),
                        latency_ms,
                    });
                    return Ok(FetchedPage {
                        final_url,
                        text,
                        status: status.as_u16(),
                        attempts,
                        ms: started.elapsed().as_millis() as u64,
                        headers,
                    });
                }
                if status.is_success() {
                    permit.finish(RequestOutcome::Success {
                        status: status.as_u16(),
                        latency_ms,
                    });
                } else {
                    permit.finish(RequestOutcome::HttpError {
                        status: status.as_u16(),
                        retry_after_ms,
                        latency_ms,
                    });
                }
                last_err = format!("HTTP {}（{} 字节）", status.as_u16(), text.len());
                if !(status.is_server_error() || status.as_u16() == 429) && !status.is_success() {
                    // 4xx 不重试
                    break;
                }
            }
            Err(e) => {
                let timeout = e.is_timeout();
                let latency_ms = permit.elapsed_ms();
                permit.finish(RequestOutcome::NetworkError { timeout, latency_ms });
                last_err = if timeout { "网络请求超时".into() }
                    else if e.is_connect() { "网络连接失败，请检查域名解析、证书或网络连接".into() }
                    else { format!("网络请求失败: {}", e.without_url()) };
            }
        }
        if attempt < retries {
            tokio::time::sleep(Duration::from_millis(550 * (attempt as u64 + 1))).await;
        }
    }
    Err(format!("请求失败（{}）：{}", origin, last_err))
}

pub async fn search_source(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    keyword: &str,
) -> Result<Vec<SearchItem>, String> {
    search_with_ui(ctx, source, keyword, true).await
}

#[derive(Default)]
struct SearchRows {
    items: Vec<SearchItem>,
    matched: usize,
    missing_name: usize,
    missing_url: usize,
    rejected_local_urls: usize,
    sensitive_rows: HashSet<usize>,
}

impl SearchRows {
    async fn confirm(mut self, consent: &super::consent::Consent) -> Result<Self, String> {
        let count = self.sensitive_rows.len();
        if count > 0 && !consent.local(&format!("{count} 条搜索结果")).await {
            let mut idx = 0;
            self.items.retain(|_| {
                let keep = !self.sensitive_rows.contains(&idx);
                idx += 1;
                keep
            });
            self.rejected_local_urls += count;
            if self.items.is_empty() {
                return Err(format!(
                    "{}（已跳过 {count} 条）",
                    super::local_data::NEEDS_CONSENT
                ));
            }
        }
        self.sensitive_rows.clear();
        Ok(self)
    }
}

struct SearchFailure {
    message: String,
    details: Vec<String>,
}

// Keep URLs with query credentials, page text and headers out of the repair prompt.
fn empty_search(source: &BookSource, page: &FetchedPage, keyword: &str, result: &SearchRows) -> SearchFailure {
    let html = Html::parse_document(&page.text);
    let count = |css| select_list(&html,css).len();
    let title = select_list(&html,"title").first()
        .map(|e| e.text().collect::<String>()).unwrap_or_default();
    let final_host = url::Url::parse(&page.final_url).ok()
        .and_then(|u|u.host_str().map(str::to_owned)).unwrap_or_default();
    let body = page.text.trim_start_matches('\u{feff}').trim_start();
    let kind = if body.starts_with(['{','[']) {"JSON"}
        else if body.starts_with('<') {"网页"}
        else if body.contains('\u{fffd}') {"疑似编码或压缩异常"}
        else {"文本"};
    let has = |words: &[&str]| words.iter().any(|word| title.contains(word));
    let reason = if has(&["安全验证","人机验证","验证码","Just a moment","访问验证"]) || count("iframe[src*='captcha'],#challenge-form") > 0 {
        "搜索返回了验证页"
    } else if has(&["请登录","用户登录","账号登录"]) || (result.matched == 0 && count("input[type=password]") > 0 && count("a[href]") < 5) {
        "搜索返回了登录页"
    } else if has(&["访问频繁","请求频繁","访问过于频繁","Too Many Requests"]) {
        "搜索疑似被限流"
    } else if result.matched == 0 && ["没有找到","暂无搜索结果","搜索结果为空","未搜索到"].iter().any(|s| title.contains(s) || html.root_element().text().any(|v|v.trim().starts_with(s))) {
        "网站提示没有搜索结果"
    } else if result.matched == 0 {
        "搜索列表规则没有匹配到记录"
    } else if result.missing_name == result.matched {
        "匹配到了搜索记录，但书名均为空"
    } else if result.missing_name == 0 {
        "匹配到了书名，但书籍链接均为空"
    } else {
        "搜索记录缺少书名或书籍链接"
    };
    let rule = &source.search;
    let selector = |s:&str| {
        if s.is_empty() {return "当前行".to_owned();}
        if s.len()>100 || s.contains(['?', '=', '{', '}', '\n', '/']) { return "复杂选择器".to_owned(); }
        s.to_owned()
    };
    let hit = if page.text.contains(keyword) { "是" } else { "否" };
    let details = vec![
        format!("HTTP {} · {} · {} · 解码后 {} 字节 · 链接 {} 个 · 含关键词 {}",page.status,final_host,kind,page.text.len(),count("a[href]"),hit),
        format!("匹配 {} 条 · 书名为空 {} 条 · 链接为空 {} 条",result.matched,result.missing_name,result.missing_url),
        format!("列表 {} · 书名 {} · 链接 {}",selector(&rule.list),selector(&rule.name.expr),selector(&rule.book_url.expr)),
    ];
    SearchFailure {message: reason.into(),details}
}

pub async fn search_with_ui(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    keyword: &str,
    interactive: bool,
) -> Result<Vec<SearchItem>, String> {
    Ok(search_run(ctx, source, keyword, interactive, None).await?.items)
}

async fn search_run(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    keyword: &str,
    interactive: bool,
    diagnostics: Option<&mut Option<SearchFailure>>,
) -> Result<SearchRows, String> {
    let has_search_script = source
        .scripts
        .as_ref()
        .is_some_and(|p| p.fields.contains_key("searchUrl"));
    if source.search.url.is_empty() && !has_search_script {
        return Err("书源未配置 searchUrl".into());
    }
    let charset = source.search.charset.as_deref().unwrap_or("utf-8");
    let encoded_key = encode_key(keyword, charset);
    let mut options = SearchOptions::default();
    let rendered = if has_search_script {
        let input = FetchedPage {
            final_url: source.url.clone(),
            text: keyword.to_owned(),
            status: 0,
            attempts: 0,
            ms: 0,
            headers: Default::default(),
        };
        let (_, raw) = script::parse(
            ctx.scheduler,
            source,
            "searchUrl",
            input,
            keyword,
            |source, page, js| {
                let template = source.search.url.split("@js:").next().unwrap_or_default();
                let input = render_template_with_key(
                    template,
                    &encode_key(
                        &page.text,
                        source.search.charset.as_deref().unwrap_or("utf-8"),
                    ),
                    &page.text,
                    Some("1"),
                );
                js.field("searchUrl", input)
            },
        )
        .await?;
        let raw = raw.trim();
        if raw.is_empty() {
            return Err("搜索脚本返回空地址".into());
        }
        let (address, parsed) = SearchOptions::split(raw)?;
        options = parsed;
        let expanded = render_template_with_key(address, &encoded_key, keyword, Some("1"));
        if expanded.starts_with("http://")
            || expanded.starts_with("https://")
            || super::local_data::is_local_data(&expanded)
        {
            expanded
        } else {
            source_address(&source.url, &expanded).unwrap_or_else(|| resolve_url(&source.url, &expanded))
        }
    } else {
        render_template_with_key(&source.search.url, &encoded_key, keyword, Some("1"))
    };
    let local = super::local_data::is_local_data(&rendered);
    if !local && has_search_script {
        check_search_template(&rendered)?;
    }
    let url = if !local && !has_search_script {
        static_search_url(&source.url, rendered)?
    } else if rendered.starts_with("http://") || rendered.starts_with("https://") || local {
        rendered
    } else {
        resolve_url(&source.url, &rendered)
    };
    let method = options.method.as_deref().or(source.search.method.as_deref())
        .unwrap_or("GET").to_ascii_uppercase();
    if has_search_script {
        options.check(&url, &method, source.search.render.is_some())?;
    }
    if !matches!(method.as_str(), "GET" | "POST") {
        return Err("搜索仅支持 GET 或 POST".into());
    }
    let page = if local {
        super::local_data::local_page(&url)?
    } else if let Some(options) = &source.search.render {
        if method != "GET" {
            return Err("搜索 WebView 渲染仅支持 GET 请求".into());
        }
        render_stage_page(
            ctx,
            source,
            &url,
            Priority::Interactive,
            options,
            &source.search.list,
        )
        .await?
    } else {
        let body = if method == "POST" {
            let template = options.body.as_deref().or(source.search.body.as_deref()).unwrap_or_default();
            let body = render_template_with_key(template, &encoded_key, keyword, Some("1"));
            check_search_template(&body)?;
            Some(body)
        } else {
            None
        };
        request_page(
            ctx, source, &method, &url, body.as_deref(), Priority::Interactive,
            interactive, has_search_script.then_some(&options),
        ).await?
    };
    let (page, result) = script::parse(
        ctx.scheduler,
        source,
        "ruleSearch",
        page,
        keyword,
        parse_search_rows,
    )
    .await?;
    let mut result = result.confirm(&ctx.scheduler.consent).await?;
    let mut decisions = BTreeMap::new();
    for item in &mut result.items {
        check_cover(ctx, source, &mut item.cover, &mut decisions).await;
    }
    if result.items.is_empty() {
        // 搜索 0 条本身可能是正常情况，但书源声明「有验证」时先让检测器判断是否被拦
        if let Some(e) = guard_verdict(ctx, source, &url, &page) {
            return Err(e);
        }
        if let Some(details) = diagnostics {
            *details = Some(empty_search(source, &page, keyword, &result));
        }
    }
    Ok(result)
}

#[cfg(test)]
fn parse_search(
    source: &BookSource,
    page: &FetchedPage,
    js: &Session<'_>,
) -> Result<Vec<SearchItem>, String> {
    Ok(parse_search_rows(source, page, js)?.items)
}

fn parse_search_rows(
    source: &BookSource,
    page: &FetchedPage,
    js: &Session,
) -> Result<SearchRows, String> {
    let (doc, json, selector) = list_input(js, "ruleSearch.bookList", page, &source.search.list)?;
    let list = rows(&doc, json.as_ref(), &selector);
    let mut result = SearchRows { matched: list.len(), ..Default::default() };
    let mut first_rejection = None;
    let mut seen = HashSet::new();
    for el in list {
        if js.active() {
            match &el {
                Row::Json(_) => js.set_row_json(el.raw()),
                Row::Html(_) => js.set_row(el.raw()),
            }
        }
        let name = js.field(
            "ruleSearch.name",
            el.field(&source.search.name, &doc, &page.final_url),
        )?;
        let name=crate::chapters::book_title(&name);
        if name.trim().is_empty() {
            result.missing_name += 1;
            continue;
        }
        let raw_url = js.url(
            "ruleSearch.bookUrl",
            el.field(&source.search.book_url, &doc, &page.final_url),
            source,
            &page.final_url,
        )?;
        // 聚合源的各条搜索结果独立。无效本地书址不进入缓存，也不影响其他来源。
        let (book_url, sensitive) = match super::local_data::prepare_url(rule_address(
            &source.url, &page.final_url, Some(&source.search.book_url), &raw_url,
        )) {
            Ok(url) => url,
            Err(reason) => {
                result.rejected_local_urls += 1;
                first_rejection.get_or_insert(reason);
                continue;
            }
        };
        if book_url.is_empty() {
            result.missing_url += 1;
            continue;
        }
        if !seen.insert(book_url.clone()) {
            continue;
        }
        let field = |path: &str, rule: &Option<FieldRule>| -> String {
            let value = rule
                .as_ref()
                .map(|r| el.field(r, &doc, &page.final_url))
                .unwrap_or_default();
            if path == "ruleSearch.coverUrl" {
                js.url(path, value, source, &page.final_url)
                    .unwrap_or_default()
            } else {
                js.field(path, value).unwrap_or_default()
            }
        };
        let cover_raw = field("ruleSearch.coverUrl", &source.search.cover_url);
        if sensitive {
            result.sensitive_rows.insert(result.items.len());
        }
        result.items.push(SearchItem {
            source_id: source.id.clone(),
            source_name: source.name.clone(),
            book_url,
            name,
            author: field("ruleSearch.author", &source.search.author),
            cover: rule_address(&source.url, &page.final_url, source.search.cover_url.as_ref(), &cover_raw),
            kind: field("ruleSearch.kind", &source.search.kind),
            word_count: field("ruleSearch.wordCount", &source.search.word_count),
            last_chapter: field("ruleSearch.lastChapter", &source.search.last_chapter),
            intro: field("ruleSearch.intro", &source.search.intro),
        });
    }
    if result.items.is_empty() {
        if let Some(reason) = first_rejection {
            return Err(format!("{reason}（已过滤 {} 条本地书址）", result.rejected_local_urls));
        }
    }
    Ok(result)
}

pub async fn fetch_detail(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    book_url: &str,
) -> Result<BookInfoData, String> {
    fetch_detail_with_priority(ctx, source, book_url, Priority::Interactive).await
}

pub async fn fetch_detail_with_priority(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    book_url: &str,
    priority: Priority,
) -> Result<BookInfoData, String> {
    let cleaned_url = if super::local_data::is_local_data(book_url) {
        book_url.trim().to_string()
    } else {
        super::legado::clean_request_url(book_url)
    };
    let cleaned_url = source_address(&source.url, &cleaned_url).unwrap_or(cleaned_url);
    let book_url = cleaned_url.as_str();
    let page = if super::local_data::is_local_data(book_url) {
        super::local_data::local_page(book_url)?
    } else if let Some(options) = &source.book_info.render {
        render_stage_page(
            ctx,
            source,
            book_url,
            priority,
            options,
            source
                .book_info
                .name
                .as_ref()
                .map(|r| r.expr.as_str())
                .unwrap_or("body"),
        )
        .await?
    } else {
        get_html_with_priority(ctx, source, book_url, priority).await?
    };
    let (page, (name, author, kind, word_count, last_chapter, intro, cover, (toc_url, toc_request))) =
        script::parse(
            ctx.scheduler,
            source,
            "ruleBookInfo",
            page,
            "",
            |source, page, js| {
                let doc = Html::parse_document(&page.text);
                let mut json = page_json(&page);
                if let Some(data) = &mut json {
                    super::fanqie::restore_directory_id(&page.final_url, data);
                }
                // ruleBookInfo.init 支持 JS 初始化：返回 JSON 对象（可带 JSONPath 后缀）作为详情容器
                let init_value = if js.active() && js.has("ruleBookInfo.init") {
                    js.set_row(page.text.clone());
                    let raw = js.field("ruleBookInfo.init", page.text.clone())?;
                    let v: Value = serde_json::from_str(&raw)
                        .map_err(|_| "ruleBookInfo.init 脚本需返回 JSON 对象".to_string())?;
                    Some(v)
                } else {
                    None
                };
                let context: Option<Row> = if let Some(v) = init_value.as_ref() {
                    if !v.is_object() {
                        return Err("ruleBookInfo.init 脚本需返回 JSON 对象".into());
                    }
                    Some(Row::Json(v))
                } else {
                    detail_context(source.book_info.init.as_deref(), &doc, json.as_ref())?
                };
                if let Some(row) = &context {
                    if js.active() {
                        match row {
                            Row::Json(_) => js.set_row_json(row.raw()),
                            Row::Html(_) => js.set_row(row.raw()),
                        }
                    }
                }
                let f = |path: &str, rule: &Option<FieldRule>| -> Result<String, String> {
                    let value = rule
                        .as_ref()
                        .map(|r| match &context {
                            Some(row) => row.field(r, &doc, &page.final_url),
                            None => page_field(r, &doc, json.as_ref(), &page.final_url),
                        })
                        .unwrap_or_default();
                    if path.ends_with("Url") && path != "ruleBookInfo.tocUrl" {
                        js.url(path, value, source, &page.final_url)
                    } else {
                        js.field(path, value)
                    }
                };
                let name = f("ruleBookInfo.name", &source.book_info.name)?;
                let author = f("ruleBookInfo.author", &source.book_info.author).unwrap_or_default();
                let kind = f("ruleBookInfo.kind", &source.book_info.kind).unwrap_or_default();
                let word_count =
                    f("ruleBookInfo.wordCount", &source.book_info.word_count).unwrap_or_default();
                let last_chapter = f("ruleBookInfo.lastChapter", &source.book_info.last_chapter)
                    .unwrap_or_default();
                let intro = f("ruleBookInfo.intro", &source.book_info.intro).unwrap_or_default();
                let cover_raw =
                    f("ruleBookInfo.coverUrl", &source.book_info.cover_url).unwrap_or_default();
                let cover = rule_address(&source.url, &page.final_url, source.book_info.cover_url.as_ref(), &cover_raw);
                let toc_raw = f("ruleBookInfo.tocUrl", &source.book_info.toc_url)?;
                // Split options before URL parsing can percent-encode the JSON quotes.
                let toc_url = if js.has("ruleBookInfo.tocUrl") {
                    scripted_toc(source, &page.final_url, toc_raw)?
                } else if toc_raw.is_empty() {
                    (page.final_url.clone(), None)
                } else {
                    (rule_address(&source.url, &page.final_url, source.book_info.toc_url.as_ref(), &toc_raw), None)
                };
                Ok((
                    name,
                    author,
                    kind,
                    word_count,
                    last_chapter,
                    intro,
                    cover,
                    toc_url,
                ))
            },
        )
        .await?;
    if name.trim().is_empty() {
        if let Some(e) = guard_verdict(ctx, source, book_url, &page) {
            return Err(e);
        }
    }
    let mut cover = cover;
    check_cover(ctx, source, &mut cover, &mut BTreeMap::new()).await;
    Ok(BookInfoData {
        name: crate::chapters::book_title(&name),
        author,
        cover,
        intro,
        kind,
        word_count,
        last_chapter,
        toc_url: storage_url(toc_url, &ctx.scheduler.consent, "目录").await?,
        toc_request,
    })
}

pub async fn fetch_toc(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    detail: &BookInfoData,
) -> Result<TocData, String> {
    fetch_toc_with_priority(ctx, source, &detail.toc_url, detail.toc_request.as_ref(), Priority::Interactive).await
}

fn parse_toc_page(
    source: &BookSource,
    page: &FetchedPage,
    js: &Session,
) -> Result<(Vec<(String, String)>, String), String> {
    let (doc, json, selector) = list_input(js, "ruleToc.chapterList", page, &source.toc.list)?;
    let list = rows(&doc, json.as_ref(), &selector);
    let fallback = FieldRule {
        expr: "a".into(),
        attr: Some("href".into()),
        ..Default::default()
    };
    let link = source
        .toc
        .url
        .as_ref()
        .filter(|r| r.kind.is_group() || !r.expr.is_empty() || r.attr.is_some())
        .unwrap_or(&fallback);
    let mut entries = Vec::with_capacity(list.len());
    for el in list {
        if js.active() {
            match &el {
                Row::Json(_) => js.set_row_json(el.raw()),
                Row::Html(_) => js.set_row(el.raw()),
            }
        }
        let title = js.field(
            "ruleToc.chapterName",
            el.field(&source.toc.name, &doc, &page.final_url),
        )?;
        let url = js.url(
            "ruleToc.chapterUrl",
            el.field(link, &doc, &page.final_url),
            source,
            &page.final_url,
        )?;
        entries.push((title, url));
    }
    if js.active() {
        js.set_row(page.text.clone());
    }
    let next = source
        .toc
        .next_url
        .as_ref()
        .map(|r| page_field(r, &doc, json.as_ref(), &page.final_url))
        .unwrap_or_default();
    Ok((
        entries,
        js.url("ruleToc.nextTocUrl", next, source, &page.final_url)?,
    ))
}

pub(crate) async fn fetch_toc_with_priority(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    toc_url: &str,
    first_request: Option<&TocRequest>,
    priority: Priority,
) -> Result<TocData, String> {
    let cleaned_url = if let Some(req) = first_request {
        req.address.clone()
    } else if super::local_data::is_local_data(toc_url) {
        toc_url.trim().to_string()
    } else {
        super::legado::clean_request_url(toc_url)
    };
    let cleaned_url = source_address(&source.url, &cleaned_url).unwrap_or(cleaned_url);
    let toc_url = cleaned_url.as_str();
    let started = Instant::now();
    let mut current = toc_url.to_string();
    let mut visited: HashSet<String> = HashSet::new();
    let mut chapters: Vec<Chapter> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();
    let mut pages = 0usize;
    let max_pages = 300usize;
    let mut use_toc_api = source
        .front_guard
        .as_ref()
        .and_then(|cfg| cfg.toc_api_path.as_deref())
        .is_some_and(|path| !path.trim().is_empty());
    let mut api_curr = 1u32;
    let mut api_total: Option<usize> = None;
    let mut api_received = 0usize;
    let mut api_last_count = 0usize;
    while pages < max_pages {
        if current.is_empty() {
            break;
        }
        if use_toc_api {
            if pages == 0 {
                visited.insert(current.clone());
            }
        } else if !visited.insert(current.clone()) {
            break;
        }
        let page = if let Some(req) = first_request.filter(|_| pages == 0) {
            let options = &req.options;
            let interactive = TEST_INTERACTIVE.try_with(|v| *v).unwrap_or(true);
            request_page(
                ctx, source, options.method.as_deref().unwrap_or("GET"), &current,
                options.body.as_deref(), priority, interactive, Some(options),
            ).await?
        } else if super::local_data::is_local_data(&current) {
            super::local_data::local_page(&current)?
        } else if use_toc_api {
            match front_guard_toc_page(ctx, source, &current, priority, api_curr).await {
                Ok((page, total, count)) => {
                    api_curr += 1;
                    api_received += count;
                    api_last_count = count;
                    if total.is_some() {
                        api_total = total;
                    }
                    page
                }
                Err(error) => {
                    let Some(fallback) = toc_html_url_for_page(toc_url, api_curr) else {
                        return Err(error);
                    };
                    // A protected API page can fail independently of the public
                    // directory. Continue from that same page in its HTML form
                    // instead of losing the chapters already collected.
                    use_toc_api = false;
                    current = fallback;
                    visited.clear();
                    if let Some(wait) = ctx.scheduler.cooldown_remaining(&current) {
                        tokio::time::sleep(wait + Duration::from_millis(50)).await;
                    }
                    continue;
                }
            }
        } else if let Some(options) = &source.toc.render {
            render_stage_page(
                ctx,
                source,
                &current,
                priority,
                options,
                &source.toc.list,
            )
            .await?
        } else {
            get_html_with_priority(ctx, source, &current, priority).await?
        };
        pages += 1;
        let (page,(list,next_raw))=script::parse(ctx.scheduler,source,"ruleToc",page,"",parse_toc_page).await?;
        if list.is_empty() && pages == 1 && chapters.is_empty() {
            if let Some(e) = guard_verdict(ctx, source, &current, &page) {
                return Err(e);
            }
            return Err(format!(
                "目录页未匹配到任何章节（选择器：{}）",
                source.toc.list
            ));
        }
        for (title,raw_url) in list {
            let url = storage_url(rule_address(&source.url, &page.final_url, source.toc.url.as_ref(), &raw_url), &ctx.scheduler.consent, "章节").await?;
            if url.is_empty() || url.starts_with("javascript") || url=="#" || !seen_urls.insert(url.clone()){continue;}
            let title=if title.is_empty(){format!("第 {} 章",chapters.len()+1)}else{title};
            chapters.push(Chapter{idx:chapters.len() as i64,title,url});
        }
        if use_toc_api {
            if api_last_count == 0 || api_total.is_some_and(|total| api_received >= total) {
                break;
            }
            continue;
        }
        let next = rule_address(&source.url, &page.final_url, source.toc.next_url.as_ref(), &next_raw);
        // 末页的「下一页」常是 javascript:void(0) 之类的假链接，必须过滤，否则会当成地址去请求
        if next.is_empty()
            || next.starts_with("javascript")
            || next == "#"
            || next == current
            || visited.contains(&next)
        {
            break;
        }
        current = next;
    }
    if let Some(expected) = api_total {
        if chapters.len() < expected {
            return Err(format!(
                "目录接口返回不完整：收到 {} 章，接口声明 {} 章",
                chapters.len(),
                expected
            ));
        }
    }
    if chapters.is_empty() {
        return Err("目录为空".into());
    }
    if source.toc.reverse {
        chapters.reverse();
        for (i, c) in chapters.iter_mut().enumerate() {
            c.idx = i as i64;
        }
    }
    Ok(TocData {
        chapters,
        pages,
        ms: started.elapsed().as_millis() as u64,
    })
}

fn toc_html_url_for_page(toc_url: &str, page: u32) -> Option<String> {
    if page <= 1 {
        return Some(toc_url.to_string());
    }
    let mut url = url::Url::parse(toc_url).ok()?;
    let path = url.path();
    let book_id = path
        .strip_prefix("/book/indexList-")
        .and_then(|rest| rest.split('.').next())
        .or_else(|| {
            path.strip_prefix("/book/indexList/")
                .and_then(|rest| rest.split('/').next())
        })?;
    if book_id.is_empty() || !book_id.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    url.set_path(&format!("/book/indexList/{book_id}/{page}.html"));
    url.set_query(None);
    url.set_fragment(None);
    Some(url.to_string())
}

fn html_fragment_to_paragraphs(value: &str) -> Vec<String> {
    if value.contains('<') && value.contains('>') {
        html_to_paragraphs(value)
    } else {
        let mut out = Vec::new();
        for line in value.lines() {
            let cleaned = line.split_whitespace().collect::<Vec<_>>().join(" ");
            if !cleaned.is_empty() {
                out.push(cleaned);
            }
        }
        out
    }
}

pub async fn fetch_content(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    chapter_url: &str,
    title_hint: &str,
) -> Result<FetchedContent, String> {
    fetch_content_with_priority(ctx, source, chapter_url, title_hint, Priority::Interactive).await
}

fn classify_fetch_error(msg: &str, latency_ms: u64) -> RequestOutcome {
    let lower = msg.to_ascii_lowercase();
    if siteguard::parse_cf_error(msg).is_some()
        || lower.contains("cloudflare")
        || msg.contains("验证码")
        || lower.contains("captcha")
    {
        return RequestOutcome::Challenge;
    }
    if msg.contains("429") || lower.contains("too many requests") {
        return RequestOutcome::HttpError {
            status: 429,
            retry_after_ms: None,
            latency_ms,
        };
    }
    if msg.contains("503") || lower.contains("service unavailable") {
        return RequestOutcome::HttpError {
            status: 503,
            retry_after_ms: None,
            latency_ms,
        };
    }
    if lower.contains("timeout") || msg.contains("超时") || lower.contains("timed out") {
        return RequestOutcome::NetworkError {
            timeout: true,
            latency_ms,
        };
    }
    if msg.contains("请求失败")
        || lower.contains("error sending request")
        || lower.contains("connect")
        || lower.contains("dns")
        || msg.contains("网络请求失败")
        || msg.contains("请求异常")
    {
        return RequestOutcome::NetworkError {
            timeout: false,
            latency_ms,
        };
    }
    // 解析/内容层面的错误说明 HTTP 请求本身已完成
    RequestOutcome::Success {
        status: 200,
        latency_ms,
    }
}

/// 单页正文的解析结果。解析逻辑全部放在这个同步函数里，
/// 这样 `scraper::Html`（非 Send）不会跨越 async 函数的 await 点。
struct ContentPageParts {
    paragraphs: Vec<String>,
    title: String,
    /// 下一页链接原始值（未 resolve）；未配置 nextContentUrl 时为空
    next_raw: String,
}

fn parse_content_page(
    source: &BookSource,
    page: &FetchedPage,
    title_hint: &str,
    js: &Session,
) -> Result<ContentPageParts, String> {
    if let Some(access) = default_login_url(source).and_then(|_| fanqie_chapter_access(&page.text)) {
        return Err(match access {
            ChapterAccess::WebPreview => web_preview_error(
                "番茄网页版第10章以后只提供试读片段，登录网页版也不能解锁。请换源阅读，或使用番茄 App。",
            ),
            ChapterAccess::Paid => {
                "本章是付费章节，登录无法解锁；当前书源没有提供购买后的正文。".into()
            }
        });
    }
    let doc = Html::parse_document(&page.text);

    let json = page_json(page);
    let content_value = if json.is_none() && (source.content.content.kind == ExtractKind::Css || source.content.content.kind.is_group()) {
        super::extract::chapter_text_at(&source.content.content, &doc, &page.final_url)
    } else {
        page_field(
            &source.content.content,
            &doc,
            json.as_ref(),
            &page.final_url,
        )
    };
    let content_value = js.field("ruleContent.content", content_value)?;
    let content_value = js.field("ruleContent.replaceRegex", content_value)?;
    let paragraphs = html_fragment_to_paragraphs(&content_value);

    let mut title = source
        .content
        .title
        .as_ref()
        .map(|r| page_field(r, &doc, json.as_ref(), &page.final_url))
        .unwrap_or_default();
    title = js.field("ruleContent.title", title)?;
    if title.trim().is_empty() {
        let fallback = FieldRule {
            parts: Vec::new(),
            kind: ExtractKind::Css,
            expr: "h1".into(),
            attr: Some("text".into()),
            regex: None,
            replacement: None,
        };
        let h1 = extract_from_doc(&fallback, &doc, &page.final_url);
        title = if h1.trim().is_empty() {
            title_hint.to_string()
        } else {
            h1
        };
    }

    let next_raw = source
        .content
        .next_url
        .as_ref()
        .map(|r| page_field(r, &doc, json.as_ref(), &page.final_url))
        .unwrap_or_default();

    let next_raw = js.url(
        "ruleContent.nextContentUrl",
        next_raw,
        source,
        &page.final_url,
    )?;
    Ok(ContentPageParts {
        paragraphs,
        title,
        next_raw,
    })
}

async fn parse_chapter(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    page: FetchedPage,
    hint: &str,
) -> Result<(FetchedPage, ContentPageParts), String> {
    let title = hint.to_string();
    script::parse(
        ctx.scheduler,
        source,
        "ruleContent",
        page,
        hint,
        move |source, page, js| parse_content_page(source, page, &title, js),
    )
    .await
}

async fn chapter_page(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    url: &str,
    priority: Priority,
) -> Result<FetchedPage, String> {
    if super::local_data::is_local_data(url) {
        return super::local_data::local_page(url);
    }
    let Some(options) = &source.content.render else {
        let page = match get_html_with_priority(ctx, source, url, priority).await {
            Ok(page) => page,
            Err(error)
                if source.login_url.as_deref().is_some_and(|url| !url.trim().is_empty())
                    && error.contains("HTTP 401") =>
            {
                return Err(login_required_error("本章需要登录后访问。"));
            }
            Err(error) => return Err(error),
        };
        if page.final_url != url && is_login_landing_url(&page.final_url) {
            return Err(source_login_required_error(
                source,
                "本章跳转到了登录页，需要登录后阅读。",
            ));
        }
        return Ok(page);
    };
    let target = super::render::target(source, url, &ctx.scheduler.consent).await?;
    let _web = ctx.scheduler.web_slot().await;
    let permit = ctx.scheduler.acquire(url, priority).await?;
    let started = Instant::now();
    let result = super::render::load(source, target, options).await;
    let latency_ms = started.elapsed().as_millis() as u64;
    permit.finish(match &result {
        Ok(_) => RequestOutcome::Success {
            status: 200,
            latency_ms,
        },
        Err(msg) => classify_fetch_error(msg, latency_ms),
    });
    result
}

async fn render_stage_page(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    url: &str,
    priority: Priority,
    options: &RenderOptions,
    fallback_wait: &str,
) -> Result<FetchedPage, String> {
    let target = super::render::target(source, url, &ctx.scheduler.consent).await?;
    let _web = ctx.scheduler.web_slot().await;
    let permit = ctx.scheduler.acquire(url, priority).await?;
    let started = Instant::now();
    let result = super::render::load_stage(source, target, options, fallback_wait).await;
    let latency_ms = started.elapsed().as_millis() as u64;
    permit.finish(match &result {
        Ok(_) => RequestOutcome::Success {
            status: 200,
            latency_ms,
        },
        Err(msg) => classify_fetch_error(msg, latency_ms),
    });
    result
}

async fn front_guard_toc_page(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    url: &str,
    priority: Priority,
    curr: u32,
) -> Result<(FetchedPage, Option<usize>, usize), String> {
    check_read_target(ctx, source, url, "GET", None, false).await?;
    // The FrontGuard flow makes several requests while holding this site permit.
    let permit = ctx.scheduler.acquire(url, priority).await?;
    let started = Instant::now();
    let session = ctx.guard.for_front_guard(source);
    let client = make_http_client(session.jar.clone())?;
    let result = front_guard::fetch_toc_page(&client, &session, source, url, curr).await;
    let latency_ms = started.elapsed().as_millis() as u64;
    permit.finish(match &result {
        Ok(_) => RequestOutcome::Success {
            status: 200,
            latency_ms,
        },
        Err(msg) => classify_fetch_error(msg, latency_ms),
    });
    let page = result?;
    Ok((
        FetchedPage {
            final_url: url.to_string(),
            text: page.html,
            status: 200,
            attempts: 1,
            ms: latency_ms,
            headers: Default::default(),
        },
        page.total,
        page.count,
    ))
}

pub async fn fetch_content_with_priority(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    chapter_url: &str,
    title_hint: &str,
    priority: Priority,
) -> Result<FetchedContent, String> {
    let resolved = source_address(&source.url, chapter_url);
    let chapter_url = resolved.as_deref().unwrap_or(chapter_url);
    if let Some(_cfg) = &source.front_guard {
        // FrontGuard 流程内部会连续发多个请求：整段持有该站点许可，保证同站不并发、章节间仍有间隔
        check_read_target(ctx, source, chapter_url, "GET", None, false).await?;
        let permit = ctx.scheduler.acquire(chapter_url, priority).await?;
        let started = Instant::now();
        let mut effective = source.clone();
        effective.timeout_ms.get_or_insert(ctx.settings.timeout_ms);
        effective.max_retries.get_or_insert(ctx.settings.max_retries);
        let session = ctx.guard.for_front_guard(source);
        let client = make_http_client(session.jar.clone())?;
        let res = front_guard::fetch_content(&client, &session, &effective, chapter_url).await;
        let latency_ms = started.elapsed().as_millis() as u64;
        match &res {
            Ok(_) => permit.finish(RequestOutcome::Success {
                status: 200,
                latency_ms,
            }),
            Err(e) => permit.finish(classify_fetch_error(e, latency_ms)),
        }
        let c = res?;
        let paragraphs = html_fragment_to_paragraphs(&c.content_html);
        let title = if c.title.trim().is_empty() {
            title_hint.to_string()
        } else {
            c.title
        };
        if paragraphs.is_empty() {
            return Err("正文内容为空".into());
        }
        let content = paragraphs.join("\n");
        // 未登录时书海阁只返回约 300 字试读：不当作完整正文，引导用户登录后重试。
        if front_guard::suspected_trial_excerpt(source, &content) {
            return Err(source_login_required_error(
                source,
                "本章疑似只返回了约 300 字试读片段，登录后可继续阅读。",
            ));
        }
        if let Some(hint) = content_blocked_hint(&paragraphs) {
            if source.login_url.as_deref().is_some_and(|u| !u.trim().is_empty())
                || washai_login_url(source).is_some()
                || default_login_url(source).is_some()
                || source.login.as_ref().is_some_and(|l| !l.is_empty())
            {
                return Err(source_login_required_error(
                    source,
                    &format!("本章正文被站点限制（{hint}），登录后可继续阅读。"),
                ));
            }
        }
        return Ok(FetchedContent {
            title,
            content,
            paragraphs,
        });
    }

    let page = chapter_page(ctx, source, chapter_url, priority).await?;
    let (page,first) = parse_chapter(ctx,source,page,title_hint).await?;
    let mut paragraphs = first.paragraphs;
    if paragraphs.is_empty() {
        if let Some(e) = guard_verdict(ctx, source, chapter_url, &page) {
            return Err(e);
        }
        return Err(super::render::diagnose(source, &page.text));
    }
    let title = first.title;

    // 正文分页：跟随 nextContentUrl 继续抓取并拼接（章节被站点拆成多页时必须补齐）。
    // scraper::Html 不是 Send，不能跨 await 持有，因此所有解析都放在同步函数里，
    // 跨 await 只保留 String。
    if let Some(info) = source.content.render.as_ref().and_then(|r| r.page_info.as_deref()) {
        let (total, pages) =
            super::render::chapter_pages(&page.final_url, &page.text, info, MAX_CONTENT_PAGES)?;
        for (index, next) in pages.into_iter().enumerate() {
            let expected = index + 2;
            let response = chapter_page(ctx, source, &next, priority).await?;
            super::render::verify_page(&response.text, info, expected, total)?;
            let (_, parts) = parse_chapter(ctx, source, response, title_hint).await?;
            if parts.paragraphs.is_empty() {
                return Err(format!("正文第 {expected}/{total} 页为空，未保存不完整章节"));
            }
            paragraphs.extend(parts.paragraphs);
        }
    } else if source.content.next_url.is_some() {
        let mut current_url = page.final_url.clone();
        let mut next_raw = first.next_raw;
        let mut visited: Vec<String> = vec![current_url.clone()];
        for _ in 1..MAX_CONTENT_PAGES {
            let next = rule_address(&source.url, &current_url, source.content.next_url.as_ref(), &next_raw);
            if next.is_empty()
                || next.starts_with("javascript")
                || next == "#"
                || visited.contains(&next)
            {
                break;
            }
            let next_page = match chapter_page(ctx, source, &next, priority).await {
                Err(e) if source.content.render.is_some() => return Err(e),
                Ok(p) => p,
                // 后续页拿不到时保留已抓到的正文，不让整章失败
                Err(_) => break,
            };
            let (next_page,parts) = parse_chapter(ctx,source,next_page,title_hint).await?;
            if parts.paragraphs.is_empty() {
                break;
            }
            paragraphs.extend(parts.paragraphs);
            visited.push(next.clone());
            current_url = next_page.final_url;
            next_raw = parts.next_raw;
        }
    }

    // 正文是站点返回的限额/未登录短提示时，不再当作章节内容展示；有登录配置的书源引导用户登录
    if let Some(hint) = content_blocked_hint(&paragraphs) {
        if source.login.as_ref().is_some_and(|l| !l.is_empty())
            || source.login_url.as_deref().is_some_and(|u| !u.trim().is_empty())
            || default_login_url(source).is_some()
        {
            return Err(source_login_required_error(
                source,
                &format!("本章正文被站点限制（{hint}），登录后可继续阅读。"),
            ));
        }
    }

    Ok(FetchedContent {
        title,
        content: paragraphs.join("\n"),
        paragraphs,
    })
}

pub async fn run_source_test(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    keyword: &str,
) -> SourceTestResult {
    test_with_ui(ctx, source, keyword, true).await
}

pub async fn test_with_ui(ctx: &EngineContext<'_>, source: &BookSource, keyword: &str, interactive: bool) -> SourceTestResult {
    TEST_INTERACTIVE.scope(interactive, test_steps(ctx,source,keyword,interactive)).await
}

tokio::task_local! { pub static TEST_PROGRESS: tauri::ipc::Channel<TestProgress>; }
tokio::task_local! { pub static TEST_WAIT: tokio::sync::watch::Sender<Option<&'static str>>; }

pub struct VerificationWait;
impl VerificationWait {
    pub fn start() -> Self {
        Self::waiting_for("人机验证")
    }
    pub(super) fn waiting_for(reason: &'static str) -> Self {
        let _ = TEST_WAIT.try_with(|tx| tx.send_replace(Some(reason)));
        Self
    }
}
impl Drop for VerificationWait {
    fn drop(&mut self) {
        let _ = TEST_WAIT.try_with(|tx| tx.send_replace(None));
    }
}

/// 正文有效内容判断：聚合源匿名配额耗尽或未登录时，正文常返回「今日次数已用完」「请登录后阅读」
/// 这类很短的提示而不是章节正文。识别这类提示并判为正文失败，避免把错误提示当正文通过验证。
fn content_blocked_hint(paragraphs: &[String]) -> Option<String> {
    let text: String = paragraphs
        .iter()
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let len = compact.chars().count();
    if len == 0 || len > 200 {
        return None;
    }
    let lower = compact.to_lowercase();
    const DIRECT: &[&str] = &[
        "请登录", "请先登录", "未登录", "登录后", "登录即可", "开通会员", "会员专享", "vip专享",
        "访问频繁", "请求过于频繁", "请稍后重试", "稍后再试", "稍后重试", "missing_token",
        "无权访问", "权限不足", "token无效", "token失效", "章节不存在", "获取失败", "加载失败",
        "资源失效", "已下架", "内容不存在",
    ];
    let subject = ["次数", "上限", "限额", "额度", "配额", "limit", "quota"];
    let exhausted = ["用完", "耗尽", "已达", "达到", "超过", "超出", "不足", "受限", "限制", "exceeded", "exhausted", "reached", "rate"];
    let blocked = DIRECT.iter().any(|k| lower.contains(k))
        || (subject.iter().any(|k| lower.contains(k)) && exhausted.iter().any(|k| lower.contains(k)));
    if !blocked {
        return None;
    }
    Some(compact.chars().take(80).collect())
}

fn report_stage(stage: &str) {
    let _ = TEST_PROGRESS.try_with(|channel| channel.send(TestProgress::Stage { stage: stage.to_owned() }));
}
fn record_step(steps: &mut Vec<TestStep>, step: TestStep) {
    let _ = TEST_PROGRESS.try_with(|channel| channel.send(TestProgress::Step { step: step.clone() }));
    steps.push(step);
}
async fn test_steps(ctx: &EngineContext<'_>, source: &BookSource, keyword: &str, interactive: bool) -> SourceTestResult {
    let started = Instant::now();
    let mut steps: Vec<TestStep> = Vec::new();
    let mut sample_cover = None;
    let mut sample_author = None;
    let mut sample_intro = None;
    let mut chapter_sample = None;
    let mut first_item: Option<SearchItem> = None;

    // 搜索
    report_stage("1/4 搜索");
    let t = Instant::now();
    let mut diagnostics = None;
    let search_res = search_run(ctx, source, keyword, interactive, Some(&mut diagnostics)).await;
    match search_res {
        Ok(rows) if !rows.items.is_empty() => {
            let items = rows.items;
            let ms = t.elapsed().as_millis() as u64;
            let mut details = vec![format!("命中 {} 本书", items.len())];
            if rows.rejected_local_urls > 0 {
                details.push(format!("已跳过 {} 条未获许可或无效的本地书址", rows.rejected_local_urls));
            }
            for it in items.iter().take(5) {
                details.push(format!(
                    "{} · {}{}",
                    it.name,
                    if it.author.is_empty() { "未知作者" } else { &it.author },
                    if it.book_url.is_empty() { "" } else { "" }
                ));
            }
            let first = items[0].clone();
            details.push(format!("书籍地址：{}", diagnostic_url(&first.book_url)));
            sample_cover = if first.cover.is_empty() { None } else { Some(first.cover.clone()) };
            sample_author = if first.author.is_empty() { None } else { Some(first.author.clone()) };
            sample_intro = if first.intro.is_empty() { None } else { Some(first.intro.clone()) };
            first_item = Some(first);
            record_step(&mut steps, TestStep {
                key: "search".into(),
                label: "搜索".into(),
                ok: true,
                ms,
                message: format!("搜索成功，共 {} 条结果", items.len()),
                details,
            });
        }
        Ok(_) => {
            let failure = diagnostics.unwrap_or_else(|| SearchFailure { message: "没有搜索结果".into(), details: vec![] });
            record_step(&mut steps, TestStep {
                key: "search".into(),
                label: "搜索".into(),
                ok: false,
                ms: t.elapsed().as_millis() as u64,
                message: failure.message,
                details: failure.details,
            });
        }
        Err(e) => {
            record_step(&mut steps, TestStep {
                key: "search".into(),
                label: "搜索".into(),
                ok: false,
                ms: t.elapsed().as_millis() as u64,
                message: e,
                details: vec![format!(
                    "搜索地址：{}",
                    diagnostic_search_url(source,keyword)
                )],
            });
        }
    }

    let Some(item) = first_item else {
        return SourceTestResult {
            ok: false,
            keyword: keyword.to_string(),
            total_ms: started.elapsed().as_millis() as u64,
            steps,
            summary: "试跑失败：搜索阶段未通过".into(),
            sample_cover,
            sample_author,
            sample_intro,
            chapter_sample,
        };
    };

    // 详情
    report_stage("2/4 详情");
    let t = Instant::now();
    let detail_res = fetch_detail(ctx, source, &item.book_url).await;
    let detail = match detail_res {
        Ok(d) => {
            let mut details = Vec::new();
            if !d.name.is_empty() {
                details.push(format!("书名：{}", d.name));
            }
            if !d.author.is_empty() {
                details.push(format!("作者：{}", d.author));
            }
            if !d.kind.is_empty() {
                details.push(format!("分类：{}", d.kind));
            }
            if !d.word_count.is_empty() {
                details.push(format!("字数：{}", d.word_count));
            }
            if !d.last_chapter.is_empty() {
                details.push(format!("最新章节：{}", d.last_chapter));
            }
            details.push(if d.toc_request.is_some() {
                "目录地址：动态请求（已隐藏）".into()
            } else {
                format!("目录地址：{}", diagnostic_url(&d.toc_url))
            });
            record_step(&mut steps, TestStep {
                key: "detail".into(),
                label: "详情".into(),
                ok: true,
                ms: t.elapsed().as_millis() as u64,
                message: format!(
                    "详情解析成功：{}",
                    if d.name.is_empty() { "（未取得书名）" } else { &d.name }
                ),
                details,
            });
            Some(d)
        }
        Err(e) => {
            record_step(&mut steps, TestStep {
                key: "detail".into(),
                label: "详情".into(),
                ok: false,
                ms: t.elapsed().as_millis() as u64,
                message: e,
                details: vec![format!("详情地址：{}", diagnostic_url(&item.book_url))],
            });
            None
        }
    };

    let Some(detail) = detail else {
        return SourceTestResult {
            ok: false,
            keyword: keyword.to_string(),
            total_ms: started.elapsed().as_millis() as u64,
            steps,
            summary: "校验失败；详情阶段未通过（进书详情可能缺简介/封面）".into(),
            sample_cover,
            sample_author,
            sample_intro,
            chapter_sample,
        };
    };

    // 目录
    report_stage("3/4 目录");
    let t = Instant::now();
    let toc_res = fetch_toc(ctx, source, &detail).await;
    let toc = match toc_res {
        Ok(t_data) => {
            let mut details = vec![
                format!("共 {} 章，分 {} 页", t_data.chapters.len(), t_data.pages),
                format!("目录耗时 {} ms", t_data.ms),
            ];
            for ch in t_data.chapters.iter().take(3) {
                details.push(format!("{} · {}", ch.title, diagnostic_url(&ch.url)));
            }
            if let Some(last) = t_data.chapters.last() {
                details.push(format!("最后一章：{}", last.title));
            }
            record_step(&mut steps, TestStep {
                key: "toc".into(),
                label: "目录".into(),
                ok: true,
                ms: t.elapsed().as_millis() as u64,
                message: format!("目录解析成功，共 {} 章", t_data.chapters.len()),
                details,
            });
            Some(t_data)
        }
        Err(e) => {
            record_step(&mut steps, TestStep {
                key: "toc".into(),
                label: "目录".into(),
                ok: false,
                ms: t.elapsed().as_millis() as u64,
                message: e,
                details: vec![format!("目录地址：{}", diagnostic_url(&detail.toc_url))],
            });
            None
        }
    };

    let Some(toc) = toc else {
        return SourceTestResult {
            ok: false,
            keyword: keyword.to_string(),
            total_ms: started.elapsed().as_millis() as u64,
            steps,
            summary: "校验失败；目录阶段未通过（打开书可能拿不到章节列表）".into(),
            sample_cover,
            sample_author,
            sample_intro,
            chapter_sample,
        };
    };

    // 正文
    report_stage("4/4 正文");
    let t = Instant::now();
    let first_chapter = toc.chapters[0].clone();
    let content_res = fetch_content(ctx, source, &first_chapter.url, &first_chapter.title).await;
    match content_res {
        Ok(c) => {
            let char_count: usize = c.paragraphs.iter().map(|p| p.chars().count()).sum();
            let preview: String = c.paragraphs.join(" ").chars().take(90).collect();
            let mut details = vec![
                format!("章节标题：{}", c.title),
                format!("段落数：{}，总字数：{}", c.paragraphs.len(), char_count),
                format!("正文地址：{}", diagnostic_url(&first_chapter.url)),
                format!("预览：{}…", preview),
            ];
            if source.content.render.is_some() && source.front_guard.is_none() {
                details.push("正文使用 WebView 动态渲染，请核对章节末尾是否完整".into());
            }
            if source.front_guard.is_some() {
                details.push("已使用原生 FrontGuard 适配（浏览器证明 / 签名 / 滑块验证码）".into());
            }
            chapter_sample = Some(preview);
            let blocked = content_blocked_hint(&c.paragraphs);
            if let Some(hint) = &blocked {
                details.push(format!("正文疑似限额/错误提示：{}", hint));
            }
            record_step(&mut steps, TestStep {
                key: "content".into(),
                label: "正文".into(),
                ok: blocked.is_none() && c.paragraphs.iter().any(|p| !p.trim().is_empty()),
                ms: t.elapsed().as_millis() as u64,
                message: if let Some(hint) = &blocked {
                    format!("正文是限额/错误提示而非章节内容：{}", hint)
                } else if c.paragraphs.iter().all(|p| p.trim().is_empty()) {
                    "正文为空".into()
                } else {
                    format!("正文解析成功，共 {} 字", char_count)
                },
                details,
            });
        }
        Err(e) => {
            record_step(&mut steps, TestStep {
                key: "content".into(),
                label: "正文".into(),
                ok: false,
                ms: t.elapsed().as_millis() as u64,
                message: e,
                details: vec![format!("正文地址：{}", diagnostic_url(&first_chapter.url))],
            });
        }
    }

    let ok = steps.iter().all(|s| s.ok) && steps.iter().any(|s| s.key == "content");
    let summary = if ok {
        "全部阶段通过：搜索 → 详情 → 目录 → 正文".to_string()
    } else {
        let failed = steps
            .iter()
            .filter(|s| !s.ok)
            .map(|s| s.label.clone())
            .collect::<Vec<_>>()
            .join("、");
        format!("试跑未通过：{} 阶段失败", failed)
    };

    SourceTestResult {
        ok,
        keyword: keyword.to_string(),
        total_ms: started.elapsed().as_millis() as u64,
        steps,
        summary,
        sample_cover,
        sample_author,
        sample_intro,
        chapter_sample,
    }
}

#[cfg(windows)]
fn detect_system_proxy() -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        .ok()?;
    let enabled: u32 = key.get_value("ProxyEnable").unwrap_or(0);
    if enabled == 0 {
        return None;
    }
    let server: String = key.get_value("ProxyServer").unwrap_or_default();
    let server = server.trim();
    if server.is_empty() {
        return None;
    }
    let chosen = if server.contains('=') {
        server
            .split(';')
            .filter_map(|pair| pair.split_once('='))
            .find(|(k, _)| k.eq_ignore_ascii_case("https"))
            .or_else(|| server.split(';').filter_map(|pair| pair.split_once('=')).next())
            .map(|(_, v)| v.trim().to_string())?
    } else {
        server.to_string()
    };
    if chosen.starts_with("http://")
        || chosen.starts_with("https://")
        || chosen.starts_with("socks")
    {
        Some(chosen)
    } else {
        Some(format!("http://{}", chosen))
    }
}

#[cfg(not(windows))]
fn detect_system_proxy() -> Option<String> {
    None
}

struct PublicDns;
impl reqwest::dns::Resolve for PublicDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let ip = super::script_get::resolve_public_ip(name.as_str(), 0).await.map_err(std::io::Error::other)?;
            let addresses = [std::net::SocketAddr::new(ip, 0)];
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn reading_client() -> Result<Client, String> {
    // Use the checked addresses directly. Cookies are attached explicitly for HTTPS only.
    Client::builder().no_proxy().dns_resolver(Arc::new(PublicDns))
        .redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(10))
        .pool_idle_timeout(Duration::from_secs(30)).http1_only().build()
        .map_err(|e| format!("初始化阅读客户端失败: {e}"))
}

pub fn make_http_client(jar: Arc<Jar>) -> Result<Client, String> {
    make_http_client_with_policy(jar, reqwest::redirect::Policy::limited(10))
}

pub(crate) fn make_http_client_with_policy(jar: Arc<Jar>, policy: reqwest::redirect::Policy) -> Result<Client, String> {
    let mut builder = Client::builder()
        .cookie_provider(jar)
        .redirect(policy)
        .connect_timeout(Duration::from_secs(10))
        .pool_idle_timeout(Duration::from_secs(30))
        .http1_only();
    let env_proxy_present = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]
        .iter()
        .any(|k| std::env::var(k).map(|v| !v.trim().is_empty()).unwrap_or(false));
    if !env_proxy_present {
        if let Some(proxy_url) = detect_system_proxy() {
            if let Ok(proxy) = reqwest::Proxy::all(&proxy_url) {
                builder = builder.proxy(proxy);
            }
        }
    }
    builder
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {}", e))
}

#[allow(dead_code)]
pub fn headers_placeholder() -> BTreeMap<String, String> {
    BTreeMap::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Optional local acceptance run. No user DB, login session, browser or persisted approval.
    #[tokio::test]
    #[ignore = "set BOOBOX_LOCAL_SOURCE_PATHS to an OS path list of selected Legado files"]
    async fn local_source_acceptance() {
        let files = std::env::var_os("BOOBOX_LOCAL_SOURCE_PATHS").expect("missing local samples");
        let mut failures = 0;
        for (index, path) in std::env::split_paths(&files).enumerate() {
            let data = std::fs::read_to_string(path).expect("cannot read selected source");
            let raw: Value = serde_json::from_str(data.trim_start_matches('\u{feff}')).expect("invalid source JSON");
            let raw = match raw {
                Value::Array(mut items) if items.len() == 1 => items.pop().unwrap(),
                other => other,
            };
            let (mut source, report) = crate::rules::legado::convert_legado(&raw).expect("local conversion failed");
            assert!(source.enabled);
            source.cookies.clear();
            source.header.retain(|name, _| super::super::search_request::allowed_header(&name.to_ascii_lowercase()));
            let db = crate::db::Db::open_memory().unwrap();
            let saved = db.save_source(&source, &report, &raw).unwrap();
            assert!(saved.raw == raw && saved.id == source.id);
            println!("sample {}: import ok, {} script fields, login={}, header={}", index + 1,
                source.scripts.as_ref().map_or(0, |s| s.fields.len()), source.login.is_some(),
                source.scripts.as_ref().is_some_and(|s| s.fields.contains_key("header")));
            if std::env::var("BOOBOX_LOCAL_VERIFY").as_deref() != Ok("1") { continue; }
            let jar = Arc::new(Jar::default());
            let client = make_http_client(jar.clone()).unwrap();
            let guard = GuardState::new(jar);
            let settings = AppSettings::default();
            let mut scheduler = HostScheduler::new(Some(db)).background(&source);
            let allowed = std::env::var("BOOBOX_LOCAL_HTTPS_DOMAINS").unwrap_or_default();
            let domains: Vec<_> = allowed.split(';').nth(index).unwrap_or("").split(',')
                .filter(|s| s.contains('.')).map(str::to_owned).collect();
            assert!(!domains.is_empty(), "supply an explicit HTTPS scope for each source");
            assert!(source.front_guard.is_none());
            scheduler.consent.fixture_scope = Some(Arc::new(super::super::consent::FixtureScope::new(domains)));
            let ctx = EngineContext { client: &client, guard: &guard, settings: &settings, scheduler: &scheduler };
            source.max_retries = Some(0);
            let result = tokio::time::timeout(Duration::from_secs(120), test_with_ui(&ctx, &source, "逆旅", false))
                .await.expect("sample time limit exceeded");
            for step in &result.steps {
                let code = ["SCRIPT_AJAX_DISABLED", "SCRIPT_ORIGIN_CONFIRMATION_REQUIRED", "SCRIPT_AJAX_BLOCKED",
                    "SCRIPT_AJAX_HTTP", "LEGADO_API_UNSUPPORTED", "INTERACTION_REQUIRED", "429", "登录", "超时", "授权", "未找到", "SCRIPT_SEARCH_ADDRESS", "网络连接失败", "FIXTURE_SCOPE_DENIED", "FIXTURE_STOPPED", "SCRIPT_AJAX_FAILED", "SCRIPT_AJAX_TIMEOUT", "SCRIPT_AJAX_LIMIT", "TypeError", "ReferenceError", "SyntaxError", "脚本", "未匹配", "无结果", "搜索结果为空", "请求失败", "无法", "为空", "地址", "解析", "网络", "格式", "未返回", "JS"]
                    .into_iter().find(|v| step.message.contains(v)).unwrap_or("");
                println!("sample {}: {} ok={} {}", index + 1, step.key, step.ok, if step.ok { "" } else { code });
            }
            failures += usize::from(!result.ok);
        }
        assert_eq!(failures, 0, "some sources did not pass all stages");
    }

    #[test]
    fn credentials_in_queries_forms_and_nested_json_need_tls() {
        let url = |s: &str| url::Url::parse(s).unwrap();
        let plain = url("http://example.org/");
        assert!(cleartext_credentials(&url("http://example.org/?api_key=demo"), None));
        assert!(cleartext_credentials(&plain, Some("passWord=demo")));
        assert!(cleartext_credentials(&plain, Some(r#"{"user":{"access_token":"demo"}}"#)));
        assert!(!cleartext_credentials(&plain, Some("q=book")));
        assert!(!cleartext_credentials(&url("https://example.org/"), Some("token=demo")));
    }

    #[test]
    fn sessions_never_share_cookies_between_sources_or_http() {
        let guard = GuardState::new(Arc::new(Jar::default()));
        let base = "https://same.example.org";
        let (source, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName":"A","bookSourceUrl":base
        })).unwrap();
        let a = guard.for_source("a", base);
        let url = url::Url::parse(base).unwrap();
        a.jar.add_cookie_str("test=isolated; Path=/", &url);
        let read = |id: &str, target: &url::Url| siteguard::cookie_header_for(&guard.for_source(id, base).jar, &source, target);
        assert_eq!(read("a", &url), "test=isolated");
        assert!(read("b", &url).is_empty());
        assert!(read("a", &url::Url::parse("http://same.example.org").unwrap()).is_empty());
        guard.forget_source("a");
        assert!(read("a", &url).is_empty());
    }

    #[test]
    fn search_appends_paths_to_book_source_directory() {
        for base in ["https://example.org:8443/books", "https://example.org:8443/books/"] {
            let path = render_template("search?q={{key}}&page={{page}}", "A&B", Some("1"));
            assert_eq!(
                static_search_url(base, path).unwrap(),
                "https://example.org:8443/books/search?q=A%26B&page=1"
            );
        }
        assert_eq!(
            static_search_url("https://example.org/search", "?q=title".into()).unwrap(),
            "https://example.org/search?q=title"
        );
        let full = "https://api.example.org/search";
        assert_eq!(static_search_url("https://example.org", full.into()).unwrap(), full);
    }

    #[test]
    fn static_search_resolves_relative_paths_only_on_source_site() {
        let base = "https://example.org/books/";
        for (path, expected) in [
            ("i/sor.aspx?key=%E8%AF%A1", "/books/i/sor.aspx?key=%E8%AF%A1"),
            ("/i/sor.aspx", "/i/sor.aspx"),
            ("/so/title.html?pageNum=1", "/so/title.html?pageNum=1"),
            ("/search?keyword=title&page=1", "/search?keyword=title&page=1"),
        ] {
            assert_eq!(static_search_url(base, path.into()).unwrap(), format!("https://example.org{expected}"));
        }
        for bad in ["", "//other.org", "/\\other.org", "javascript:void(0)", "file:///x", "/{{unknown}}"] {
            assert!(static_search_url(base, bad.into()).is_err());
        }
    }

    fn js_test_page(html: &str) -> FetchedPage {
        FetchedPage {
            final_url: "https://test.invalid/books/".into(),
            text: html.into(),
            status: 200,
            attempts: 1,
            ms: 0,
            headers: Default::default(),
        }
    }

    #[tokio::test]
    async fn scripted_catalog_posts_once_then_uses_get_without_the_body_or_headers() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let home = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", home.local_addr().unwrap());
        let (source, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName":"demo", "bookSourceUrl":base, "searchUrl":"/find",
            "ruleBookInfo":{"name":"$.title","tocUrl":r#"$.gid@js:'/list,'+JSON.stringify({method:'POST',body:'data='+JSON.stringify({gid:result}),headers:{Accept:'application/json'}})"#},
            "ruleToc":{"chapterList":"$.items","chapterName":"$.name","chapterUrl":"$.url","nextTocUrl":"$.next"}
        })).unwrap();
        let jar = Arc::new(Jar::default());
        let ctx = EngineContext {
            client: &make_http_client(jar.clone()).unwrap(),
            guard: &GuardState::new(jar),
            settings: &AppSettings::default(),
            scheduler: &HostScheduler::new(None),
        };
        let server = tokio::spawn(async move {
            for (path, json) in [
                ("GET /detail ", r#"{"title":"test","gid":"42"}"#),
                ("POST /list ", r#"{"items":[{"name":"A","url":"/a"}],"next":"/more"}"#),
                ("GET /more ", r#"{"items":[{"name":"B","url":"/b"}]}"#),
            ] {
                let (mut sock, _) = home.accept().await.unwrap();
                let mut bytes = Vec::new();
                let body = if path.starts_with("POST") { r#"data={"gid":"42"}"# } else { "" };
                while !bytes.windows(4).any(|v| v == b"\r\n\r\n") || !bytes.ends_with(body.as_bytes()) {
                    assert!(sock.read_buf(&mut bytes).await.unwrap() > 0 && bytes.len() < 8192);
                }
                let request = String::from_utf8(bytes).unwrap();
                assert!(request.starts_with(path), "{request}");
                assert_eq!(request.to_lowercase().contains("\r\naccept: application/json\r\n"), !body.is_empty());
                assert_eq!(request.split_once("\r\n\r\n").unwrap().1, body);
                sock.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",json.len()).as_bytes()).await.unwrap();
            }
        });
        let detail = fetch_detail(&ctx, &source, &format!("{base}/detail")).await.unwrap();
        assert!(detail.toc_url.is_empty() && detail.toc_request.is_some());
        let toc = fetch_toc(&ctx, &source, &detail).await.unwrap();
        assert_eq!(toc.chapters.len(), 2);
        assert_eq!(toc.chapters[1].title, "B");
        server.await.unwrap();
        for raw in [
            r#"/toc,{"method":"POST"}"#,
            r#"/toc,{"body":"PRIVATE"}"#,
            r#"/toc,{"headers":{"Cookie":"PRIVATE"}}"#,
            r#"/toc,{"method":"POST","body":"PRIVATE""#,
        ] {
            let err = scripted_toc(&source, &base, raw.to_owned()).err().unwrap();
            assert!(!err.contains("PRIVATE"));
        }
    }

    #[tokio::test]
    async fn ordinary_reading_is_silent_but_script_network_and_sensitive_data_are_not() {
        let (source, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName":"demo","bookSourceUrl":"https://example.org","searchUrl":"@js:'/search'"
        })).unwrap();
        let jar = Arc::new(Jar::default());
        let scheduler = HostScheduler::new(None);
        let ctx = EngineContext {
            client: &make_http_client(jar.clone()).unwrap(),
            guard: &GuardState::new(jar),
            settings: &AppSettings::default(),
            scheduler: &scheduler,
        };
        for url in [
            "https://novel.example.org/book/1", "https://read.example.org/chapter/2",
            "https://search.example.org/search?q=title", "https://other.example.net/search?key=title",
        ] {
            check_read_target(&ctx, &source, url, "GET", None, false).await.unwrap();
        }
        let api = "https://api.example.net/query";
        for body in ["searchkey=title&searchtype=all&page=1", r#"{"keyword":"title","page":1}"#] {
            check_read_target(&ctx, &source, api, "POST", Some(body), true).await.unwrap();
        }
        for body in ["q=title&password=PRIVATE", r#"{"keyword":"title","loginInfo":"PRIVATE"}"#, "opaque"] {
            assert!(check_read_target(&ctx, &source, api, "POST", Some(body), false).await.is_err());
        }
        for url in ["https://other.example.net/?access_token=PRIVATE", "http://localhost/a", "http://192.168.1.1/"] {
            assert!(check_read_target(&ctx, &source, url, "GET", None, false).await.is_err());
        }
        let mut decisions = BTreeMap::new();
        let mut cover = "https://img.example.org/cover.jpg".to_string();
        check_cover(&ctx, &source, &mut cover, &mut decisions).await;
        assert!(!cover.is_empty() && decisions.is_empty());
        cover.push_str("?token=PRIVATE");
        check_cover(&ctx, &source, &mut cover, &mut decisions).await;
        assert!(cover.is_empty());
        assert!(scheduler.consent.request_permission(
            &source.url,
            &crate::rules::consent::ScriptAccess {
                origin: "https://api.example.net",
                method: "GET",
                headers: &[],
                body: false,
                insecure: false,
                same_site: false,
            }
        ).await.is_err());
    }

    #[tokio::test]
    async fn scripted_redirect_requires_consent_before_second_connection() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let home = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let other = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", home.local_addr().unwrap());
        let target = format!("http://{}/PRIVATE", other.local_addr().unwrap());
        let (source, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName":"demo","bookSourceUrl":base,"searchUrl":r#"@js:'/search,' + JSON.stringify({headers:{xss:'sample', xst:123, 'data-decrypt':'false'}})"#
        }))
        .unwrap();
        let jar = Arc::new(Jar::default());
        let scheduler = HostScheduler::new(None);
        let ctx = EngineContext {
            client: &make_http_client(jar.clone()).unwrap(),
            guard: &GuardState::new(jar),
            settings: &AppSettings::default(),
            scheduler: &scheduler,
        };
        let redirected = target.clone();
        let handler = tokio::spawn(async move {
            let (mut sock, _) = home.accept().await.unwrap();
            let mut buf = [0; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let sent = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            for value in ["xss: sample", "xst: 123", "data-decrypt: false"] {
                assert!(sent.contains(value), "missing {value}");
            }
            sock.write_all(format!("HTTP/1.1 302 Found\r\nLocation: {redirected}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
        });
        let err = search_source(&ctx, &source, "test").await.unwrap_err();
        assert!(
            err.contains("SCRIPT_ORIGIN_CONFIRMATION_REQUIRED") && !err.contains("PRIVATE"),
            "{err}"
        );
        handler.await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(80), other.accept())
                .await
                .is_err()
        );
        let mut cover = target.clone();
        check_cover(&ctx, &source, &mut cover, &mut BTreeMap::new()).await;
        assert!(cover.is_empty());
    }

    #[tokio::test]
    async fn approved_redirect_replays_post_only_without_private_headers() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let home = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let other = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", home.local_addr().unwrap());
        let target = format!("http://{}/next", other.local_addr().unwrap());
        let (mut source, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName":"demo","bookSourceUrl":base,"searchUrl":"@js:'/search'"
        }))
        .unwrap();
        source.header.insert("X-Private".into(), "PRIVATE".into());
        let jar = Arc::new(Jar::default());
        let mut scheduler = HostScheduler::new(None);
        scheduler.consent = super::super::consent::Consent::simulated(true);
        let ctx = EngineContext {
            client: &make_http_client(jar.clone()).unwrap(),
            guard: &GuardState::new(jar),
            settings: &AppSettings::default(),
            scheduler: &scheduler,
        };
        let server = tokio::spawn(async move {
            let (mut sock, _) = home.accept().await.unwrap();
            let mut buf = [0; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            assert!(String::from_utf8_lossy(&buf[..n]).contains("PRIVATE"));
            sock.write_all(format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: {target}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
            let (mut sock, _) = other.accept().await.unwrap();
            let mut received = Vec::new();
            while !received.ends_with(b"q=test") && received.len() < 4096 {
                let n = sock.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                received.extend_from_slice(&buf[..n]);
            }
            assert!(received.starts_with(b"POST /next ") && received.ends_with(b"q=test"));
            assert!(!String::from_utf8_lossy(&received).contains("PRIVATE"));
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
        });
        let page = request_html_with_priority(
            &ctx,
            &source,
            "POST",
            &base,
            Some("q=test"),
            Priority::Interactive,
        )
        .await
        .unwrap();
        server.await.unwrap();
        assert_eq!(page.text, "ok");
    }

    #[tokio::test]
    async fn scripted_signature_headers_survive_cross_site_filtering() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // 聚合源常见形态：bookSourceUrl 不是真实地址（如「书山聚合」），接口在 API 域名，
        // 令牌与签名由 header 脚本每次现场计算（x-novel-token 等），必须随请求发出。
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            while !bytes.windows(4).any(|v| v == b"\r\n\r\n") {
                assert!(sock.read_buf(&mut bytes).await.unwrap() > 0 && bytes.len() < 8192);
            }
            let request = String::from_utf8_lossy(&bytes).to_lowercase();
            assert!(request.contains("\r\nx-novel-token: tok-123\r\n"), "{request}");
            assert!(request.contains("\r\nx-novel-public: abc\r\n"), "{request}");
            assert!(!request.contains("x-static-private"), "{request}");
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok}")
                .await
                .unwrap();
        });
        let (source, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName": "聚合", "bookSourceUrl": "聚合",
            "header": r#"@js:
JSON.stringify({'x-novel-token':'tok-123','x-novel-public':'abc','Cookie':'','Host':'evil'})"#,
            "searchUrl": format!("{base}/api/search")
        })).unwrap();
        let jar = Arc::new(Jar::default());
        let mut scheduler = HostScheduler::new(None);
        scheduler.consent = crate::rules::consent::Consent::simulated(true);
        let ctx = EngineContext {
            client: &make_http_client(jar.clone()).unwrap(),
            guard: &GuardState::new(jar),
            settings: &AppSettings::default(),
            scheduler: &scheduler,
        };
        let page = request_html_with_priority(
            &ctx,
            &source,
            "GET",
            &format!("{base}/api/search?keyword=x&page=1&tab=novel"),
            None,
            Priority::Interactive,
        )
        .await
        .unwrap();
        assert_eq!(page.text, "ok");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn scripted_credential_headers_stay_inside_authorized_sites() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // 脚本现场计算的令牌头（如聚合源的 x-novel-token）允许跨站发往 API 域名，
        // 但目标站点必须先经用户授权：未授权 → 拦截并弹窗；同意此地址 → 携带令牌放行并记住；之后静默。
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::open(&dir.path().join("test.db")).unwrap();
        let raw = serde_json::json!({
            "bookSourceName": "聚合", "bookSourceUrl": "聚合",
            "header": r#"@js:
JSON.stringify({'x-novel-token':'tok-123','x-novel-public':'abc'})"#,
            "searchUrl": "/api/search"
        });
        let (source, report) = crate::rules::legado::convert_legado(&raw).unwrap();
        db.save_source(&source, &report, &raw).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let origin = url::Url::parse(&base).unwrap().origin().ascii_serialization();
        let url = format!("{base}/api/search?keyword=x&page=1");
        let prompts = Arc::new(AtomicUsize::new(0));
        let settings = AppSettings::default();
        let jar = Arc::new(Jar::default());
        let client = make_http_client(jar.clone()).unwrap();
        let guard = GuardState::new(jar.clone());
        let mut scheduler = HostScheduler::new(Some(db.clone()));

        {
            scheduler.consent =
                crate::rules::consent::Consent::counted(&db, &source, vec![false], prompts.clone());
            let ctx = EngineContext {
                client: &client,
                guard: &guard,
                settings: &settings,
                scheduler: &scheduler,
            };
            let err = match request_hop(&ctx, &source, "GET", &url, None, Priority::Interactive, true, None, false)
                .await
            {
                Ok(_) => panic!("未授权目标不应发出请求"),
                Err(err) => err,
            };
            assert!(err.contains("SCRIPT_ORIGIN_CONFIRMATION_REQUIRED"), "{err}");
        }
        assert_eq!(prompts.load(Ordering::Relaxed), 1);
        assert_eq!(db.source_access(&source.id).unwrap(), Default::default());
        assert!(tokio::time::timeout(Duration::from_millis(80), listener.accept()).await.is_err());

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                while !bytes.windows(4).any(|v| v == b"\r\n\r\n") {
                    assert!(sock.read_buf(&mut bytes).await.unwrap() > 0 && bytes.len() < 8192);
                }
                let request = String::from_utf8_lossy(&bytes).to_lowercase();
                assert!(request.contains("\r\nx-novel-token: tok-123\r\n"), "{request}");
                assert!(request.contains("\r\nx-novel-public: abc\r\n"), "{request}");
                sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                    .await
                    .unwrap();
            }
        });

        {
            scheduler.consent =
                crate::rules::consent::Consent::counted(&db, &source, vec![true], prompts.clone());
            let ctx = EngineContext {
                client: &client,
                guard: &guard,
                settings: &settings,
                scheduler: &scheduler,
            };
            let page = request_hop(&ctx, &source, "GET", &url, None, Priority::Interactive, true, None, false)
                .await
                .unwrap();
            assert_eq!(page.text, "ok");
        }
        assert_eq!(prompts.load(Ordering::Relaxed), 2);
        assert_eq!(db.source_access(&source.id).unwrap().script_sites, BTreeSet::from([origin]));

        {
            scheduler.consent =
                crate::rules::consent::Consent::counted(&db, &source, Vec::new(), prompts.clone());
            let ctx = EngineContext {
                client: &client,
                guard: &guard,
                settings: &settings,
                scheduler: &scheduler,
            };
            let page = request_hop(&ctx, &source, "GET", &url, None, Priority::Interactive, true, None, false)
                .await
                .unwrap();
            assert_eq!(page.text, "ok");
        }
        assert_eq!(prompts.load(Ordering::Relaxed), 2, "已授权站点不应再询问");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn scripted_basic_headers_need_no_site_grant_cross_site() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // 脚本只改写 UA、Accept 等基础头时不携带凭据，跨站无需站点授权也不弹窗。
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::open(&dir.path().join("test.db")).unwrap();
        let raw = serde_json::json!({
            "bookSourceName": "基础头", "bookSourceUrl": "https://example.org",
            "header": r#"@js:
JSON.stringify({'User-Agent':'Agg/1.0','Accept':'application/json'})"#,
            "searchUrl": "/api/search"
        });
        let (source, report) = crate::rules::legado::convert_legado(&raw).unwrap();
        db.save_source(&source, &report, &raw).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            while !bytes.windows(4).any(|v| v == b"\r\n\r\n") {
                assert!(sock.read_buf(&mut bytes).await.unwrap() > 0 && bytes.len() < 8192);
            }
            let request = String::from_utf8_lossy(&bytes).to_lowercase();
            assert!(request.contains("\r\nuser-agent: agg/1.0\r\n"), "{request}");
            assert!(request.contains("\r\naccept: application/json\r\n"), "{request}");
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
        });
        let prompts = Arc::new(AtomicUsize::new(0));
        let mut scheduler = HostScheduler::new(Some(db.clone()));
        scheduler.consent = crate::rules::consent::Consent::counted(&db, &source, Vec::new(), prompts.clone());
        let settings = AppSettings::default();
        let jar = Arc::new(Jar::default());
        let client = make_http_client(jar.clone()).unwrap();
        let guard = GuardState::new(jar.clone());
        let ctx = EngineContext {
            client: &client,
            guard: &guard,
            settings: &settings,
            scheduler: &scheduler,
        };
        // A loopback fixture requires reading consent. Basic headers must not
        // ask for or silently acquire script trust on top of it.
        db.allow_site(&source.id, &crate::db::source_access::revision(&source), Some(&base)).unwrap();
        let reading_only = db.source_access(&source.id).unwrap();
        let page = request_hop(
            &ctx,
            &source,
            "GET",
            &format!("{base}/api/search?keyword=x&page=1"),
            None,
            Priority::Interactive,
            true,
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(page.text, "ok");
        assert_eq!(prompts.load(Ordering::Relaxed), 0);
        assert_eq!(db.source_access(&source.id).unwrap(), reading_only);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn dynamic_header_script_merges_into_request_headers() {
        let raw = serde_json::json!({
            "bookSourceName": "header-sample",
            "bookSourceUrl": "https://example.org",
            "header": "<js>JSON.stringify({'X-Token': 't-' + baseUrl.length, 'X-Static-Override': 'dyn', 'Empty': ''})</js>",
            "searchUrl": "/s"
        });
        let (mut source, _) = crate::rules::legado::convert_legado(&raw).unwrap();
        source.header.insert("X-Static".into(), "s".into());
        source.header.insert("X-Static-Override".into(), "static".into());
        let jar = Arc::new(Jar::default());
        let client = make_http_client(jar.clone()).unwrap();
        let guard = GuardState::new(jar);
        let settings = AppSettings::default();
        let scheduler = HostScheduler::new(None);
        let ctx = EngineContext {
            client: &client,
            guard: &guard,
            settings: &settings,
            scheduler: &scheduler,
        };
        let (headers, scripted) = request_headers(&ctx, &source, "https://example.org/search").await.unwrap();
        assert!(scripted.contains("x-token"));
        assert_eq!(headers.get("X-Static").map(String::as_str), Some("s"));
        assert_eq!(headers.get("X-Token").map(String::as_str), Some("t-26"));
        assert_eq!(headers.get("X-Static-Override").map(String::as_str), Some("dyn"));
        assert!(!headers.contains_key("Empty"));
        scheduler.store_set(&source.id, "loginHeader", "", r#"{"Authorization":"test","cookie":"session=demo"}"#).unwrap();
        let home = url::Url::parse("https://example.org/book").unwrap();
        let (merged, _) = request_headers(&ctx, &source, home.as_str()).await.unwrap();
        assert_eq!(siteguard::cookie_header_with(&ctx.guard.jar, &source, &home, &merged), "session=demo");
        source.header.insert("Cookie".into(),"synthetic=yes".into());
        source.header.insert("X-Api-Key".into(),"synthetic".into());
        for (url, allowed) in [("https://example.org/book",true),("http://example.org/book",false),
            ("https://other.example.org/book",false),("https://example.org:444/book",false)] {
            let (h, _) = request_headers(&ctx, &source, url).await.unwrap();
            for key in ["Authorization", "Cookie", "X-Api-Key"] {
                assert_eq!(h.contains_key(key), allowed, "{key}");
            }
            // 动态脚本生成的签名/令牌头按当前请求计算，跨站同样保留
            assert!(h.get("X-Token").is_some_and(|v| v.starts_with("t-")));
            let target = url::Url::parse(url).unwrap();
            let cookie = siteguard::cookie_header_with(&ctx.guard.jar, &source, &target, &h);
            assert_eq!(cookie, if allowed { "synthetic=yes" } else { "" });
            assert_eq!(siteguard::cookie_header_for(&ctx.guard.jar, &source, &target), cookie);
        }
        source.header.remove("Cookie");
        scheduler.store_del(&source.id, "loginHeader", "");
        let (cleared, _) = request_headers(&ctx, &source, home.as_str()).await.unwrap();
        assert!(!cleared.contains_key("Authorization"));
        assert!(siteguard::cookie_header_with(&ctx.guard.jar, &source, &home, &cleared).is_empty());
    }

    #[test]
    fn dynamic_request_template_preserves_page_aliases_and_encoding() {
        assert_eq!(render_template("q={{searchKey}}&p={{searchPage}}&n={{page}}", "A&B", Some("2")), "q=A%26B&p=2&n=2");
    }

    #[test]
    fn detects_content_quota_and_error_hints() {
        assert!(content_blocked_hint(&["今日免费阅读次数已用完，请明天再来".into()]).is_some());
        assert!(content_blocked_hint(&["请登录后阅读".into()]).is_some());
        assert!(content_blocked_hint(&["HTTP 401 missing_token".into()]).is_some());
        assert!(content_blocked_hint(&["本章剩余额度不足，开通会员可继续阅读".into()]).is_some());
        assert!(content_blocked_hint(&["他望着远方的山，陷入了沉思。".into()]).is_none());
        assert!(content_blocked_hint(&["他的力量没有上限".into()]).is_none());
        assert!(content_blocked_hint(&["少年站在山巅。".repeat(40)]).is_none());
    }

    #[tokio::test]
    async fn converter_static_contract() {
        let raw: Vec<Value> = serde_json::from_str(include_str!("../../../tests/fixtures/standard.json")).unwrap();
        let sources: Vec<_> = raw.iter().map(|v| crate::rules::legado::convert_legado(v).unwrap().0).collect();
        assert_eq!(sources.len(), 6);
        let scheduler = HostScheduler::new(None);
        for (idx, source) in sources.iter().enumerate() {
            let json = idx % 2 == 1;
            let grouped = (2..4).contains(&idx);
            assert!(source.scripts.is_none());
            assert_eq!(source.format, "boobox/v1");
            let key = if json { "https://test.invalid" } else { "https://test.invalid/" };
            assert_eq!(source.id, super::super::legado::make_source_id(&source.name, key));
            assert_eq!(source.search.method.as_deref().unwrap_or("GET"), if json { "POST" } else { "GET" });
            let template = source.search.body.as_ref().unwrap_or(&source.search.url);
            let rendered = render_template(template, "A&B", Some("1"));
            if json {
                assert_eq!(rendered, "q=A%26B");
            } else {
                assert_eq!(static_search_url(&source.url, rendered).unwrap(), "https://test.invalid/r?x7=A%26B");
            }
            let page = |html, data| js_test_page(if json { data } else { html });
            let search = page("<li><b>星河</b><i>甲</i><em>乙</em><a href='/b'></a></li>",
                r#"{"items":[{"title":"星河","url":"/b","a":"甲","b":"乙"}]}"#);
            let (_, books) = script::parse(&scheduler, source, "ruleSearch", search, "A&B", parse_search).await.unwrap();
            assert_eq!(books[0].name, "星河");
            if grouped {
                assert_eq!(books[0].intro, "甲\n乙");
            }
            assert_eq!(books[0].book_url, "https://test.invalid/b");
            let detail = if idx >= 4 {
                page("<a href='/wrong'></a><section id='info'><a href='/toc'></a></section>",
                    r#"{"catalog":"/wrong","data":{"book":{"catalog":"/toc"}}}"#)
            } else {
                page("<a href='/toc'>目录</a>", r#"{"catalog":"/toc"}"#)
            };
            let doc = Html::parse_document(&detail.text);
            let data = page_json(&detail);
            let context = detail_context(source.book_info.init.as_deref(), &doc, data.as_ref()).unwrap();
            let rule = source.book_info.toc_url.as_ref().unwrap();
            let toc_url = match context {
                Some(row) => row.field(rule, &doc, &books[0].book_url),
                None => page_field(rule, &doc, data.as_ref(), &books[0].book_url),
            };
            assert_eq!(resolve_url(&books[0].book_url, &toc_url), "https://test.invalid/toc");
            let toc = page("<a href='/c'>第一章</a>", r#"{"chapters":[{"title":"第一章","url":"/c"}]}"#);
            let (_, (rows, _)) = script::parse(&scheduler, source, "ruleToc", toc, "", parse_toc_page).await.unwrap();
            assert_eq!(rows[0].0, "第一章");
            assert_eq!(resolve_url(&detail.final_url, &rows[0].1), "https://test.invalid/c");
            let chapter = page("<div id='body'>完整正文</div><b>甲</b><b>丙</b><i>乙</i>",
                r#"{"text":"完整正文","a":"甲\n丙","b":"乙"}"#);
            let (_, part) = script::parse(&scheduler, source, "ruleContent", chapter, "",
                |s, p, js| parse_content_page(s, p, "", js)).await.unwrap();
            if grouped {
                assert_eq!(part.paragraphs, ["甲", "乙", "丙"]);
            } else {
                assert_eq!(part.paragraphs, ["完整正文"]);
            }
        }
    }

    #[test]
    fn detail_init_requires_one_container_or_object() {
        let doc = Html::parse_document("<main>first</main><main>second</main>");
        assert!(detail_context(None, &doc, None).unwrap().is_none());
        assert!(detail_context(Some("main"), &doc, None).unwrap().unwrap().raw().contains("first"));
        assert!(detail_context(Some("#missing"), &doc, None).is_err());
        let json = serde_json::json!({"items":[{"name":"book"}]});
        for path in ["items", "items[0].name", "missing"] {
            assert!(detail_context(Some(path), &doc, Some(&json)).is_err());
        }
        assert!(detail_context(Some("items[0]"), &doc, Some(&json)).unwrap().is_some());
    }

    #[tokio::test]
    #[ignore = "BOOBOX_REPLAY points to a local sanitized HTML fixture folder"]
    async fn replay_static_source() {
        let dir = std::path::PathBuf::from(std::env::var_os("BOOBOX_REPLAY").unwrap());
        let read = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap();
        let raw = serde_json::from_str(&read("repaired.json")).unwrap();
        let (source, _) = crate::rules::legado::convert_legado(&raw).unwrap();
        assert!(source.scripts.is_none(), "offline replay only accepts native rules");
        let scheduler = HostScheduler::new(None);
        let page = |stage: &str| FetchedPage {
            final_url: read(&format!("{stage}.url")),
            text: read(&format!("{stage}.html")),
            ..js_test_page("")
        };
        let (_, items) = script::parse(&scheduler, &source, "ruleSearch", page("search"), "", parse_search).await.unwrap();
        let first = items.first().expect("empty search");
        println!("search count {} name {} author {} link {} count {}", items.len(), first.name, first.author, first.book_url, first.word_count);
        let detail = page("detail");
        let doc = Html::parse_document(&detail.text);
        let field = |rule: &Option<FieldRule>| rule.as_ref().map(|r|page_field(r,&doc,None,&detail.final_url)).unwrap_or_default();
        let info = &source.book_info;
        assert_eq!(first.book_url, detail.final_url);
        assert_eq!(first.name,field(&info.name));
        assert_eq!(first.author,field(&info.author));
        assert!(!first.author.is_empty() && !field(&info.intro).is_empty());
        if std::env::var_os("BOOBOX_REPLAY_THROUGH_DETAIL").is_some() {
            println!("verified static search and detail only");
            return;
        }
        let url = field(&info.toc_url);
        let mut next = if url.is_empty() {detail.final_url} else {resolve_url(&detail.final_url, &url)};
        let mut links = HashSet::new();
        for i in 1..=10 {
            let stage = if i==1 {"toc".to_owned()} else {format!("toc{i}")};
            let p = page(&stage);
            assert_eq!(p.final_url, next);
            let (p,(entries,more)) = script::parse(&scheduler,&source,"ruleToc",p,"",parse_toc_page).await.unwrap();
            assert!(!entries.is_empty());
            if i==1 { assert_eq!(resolve_url(&p.final_url,&entries[0].1),read("content.url")); }
            for (name,url) in entries {
                assert!(!name.trim().is_empty() && !url.is_empty());
                links.insert(resolve_url(&p.final_url,&url));
            }
            next = resolve_url(&p.final_url,&more);
            if next.is_empty() {break;}
        }
        assert!(next.is_empty());
        println!("unique chapters {}",links.len());
        for stage in ["content","chapter1"] {
            if !dir.join(format!("{stage}.html")).is_file(){continue;}
            let p=page(stage);
            assert!(links.contains(&p.final_url));
            let (_, part) = script::parse(&scheduler,&source,"ruleContent",p,"",|s,p,js|parse_content_page(s,p,"",js)).await.unwrap();
            let expected = read(&format!("{stage}.txt"));
            let ps: Vec<_> = expected.lines().map(|line|line.split_whitespace().collect::<Vec<_>>().join(" ")).collect();
            println!("{} paragraphs {} expected {} render requested {}",stage,part.paragraphs.len(),ps.len(),source.content.render.is_some());
            assert!(source.content.render.is_some() || !ps.is_empty());
            assert_eq!(ps.len(),part.paragraphs.len());
            assert!(ps == part.paragraphs, "paragraph text differs");
        }
    }

    #[tokio::test]
    async fn hybrid_search_toc_chapter() {
        let data = serde_json::json!({
            "bookSourceUrl":"https://test.invalid","bookSourceName":"demo",
            "jsLib":"function clean(s) {return s.trim().toUpperCase()}",
            "ruleSearch":{"bookList":"li","name":"b@text@js:clean(result)","bookUrl":"a@href",
                "author":"<js>java.getString('i@text') + key</js>"},
            "ruleToc":{"chapterList":"#chapters@a","chapterName":"text@js:java.put('last', result); result.toUpperCase()",
                "chapterUrl":"href@js:result + '?chapter=' + java.get('last')"},
            "ruleContent":{"content":"<js>java.getString('#article@text')</js>","replaceRegex":"@js:const a = result.replace('bad',''); clean(a)"}
        });
        let (source, _) = crate::rules::legado::convert_legado(&data).unwrap();
        let scheduler = HostScheduler::new(None);
        let html="<ul><li><b>title</b><a href='/book'></a><i>name</i></li><li><b>more</b><a href='/second'></a><i>other</i></li></ul>";
        let (_, items) = script::parse(
            &scheduler,
            &source,
            "ruleSearch",
            js_test_page(html),
            "!",
            parse_search,
        )
        .await
        .unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].name, "TITLE");
        assert_eq!(items[1].author, "other!");
        let (_, (chapters, _)) = script::parse(
            &scheduler,
            &source,
            "ruleToc",
            js_test_page("<div id='chapters'><a href='/c'>one</a></div>"),
            "",
            parse_toc_page,
        )
        .await
        .unwrap();
        assert_eq!(
            chapters[0],
            ("ONE".into(), "https://test.invalid/c?chapter=one".into())
        );
        let (_, chapter) = script::parse(
            &scheduler,
            &source,
            "ruleContent",
            js_test_page("<div id='article'>bad first</div>"),
            "heading",
            |s, p, js| parse_content_page(s, p, "heading", js),
        )
        .await
        .unwrap();
        assert_eq!(chapter.paragraphs, ["FIRST"]);
    }

    #[test]
    fn multiple_paragraphs() {
        let doc = Html::parse_document("<p>开头</p><p>结尾</p>");
        let rule = FieldRule {
            expr: "p".into(),
            ..Default::default()
        };
        assert_eq!(
            super::super::extract::chapter_text(&rule, &doc),
            "开头\n结尾"
        );
    }

    #[test]
    fn recursive_json_lists_match_book_filters_and_nested_chapters() {
        let doc = Html::parse_document("");
        let raw = serde_json::json!({
            "bookSourceName":"demo","bookSourceUrl":"https://example.org",
            "searchUrl":"/s?q={{key}}",
            "ruleSearch":{"bookList":"$..[?(@.bid && @.first_category_name != '听书')]",
                "name":"$.title","bookUrl":"https://example.org/book/{{$.bid}}.html"},
            "ruleToc":{"chapterList":"$..volumeList[*]","chapterName":"$.chapterName"}
        });
        let (source, _) = super::super::legado::convert_legado(&raw).unwrap();
        let data = serde_json::json!({"aladdin":{"bid":1,"title":"甲"},"data":[
            {"bid":2,"first_category_name":"听书"},{"bid":3,"title":"乙"},{"title":"无链接"}
        ]});
        let results = rows(&doc, Some(&data), &source.search.list);
        assert_eq!(results.len(), 2);
        assert_eq!(results[1].field(&source.search.name, &doc, ""), "乙");
        assert_eq!(results[1].field(&source.search.book_url, &doc, ""), "https://example.org/book/3.html");
        let toc = serde_json::json!({"data":[{"volumeList":[{"chapterName":"一"}]},
            {"volumeList":[{"chapterName":"二"}]}]});
        let chapters = rows(&doc, Some(&toc), &source.toc.list);
        assert_eq!(chapters.len(), 2);
        assert_eq!(chapters[1].field(&source.toc.name, &doc, ""), "二");
    }

    #[test]
    fn imported_json_templates_follow_the_current_row() {
        let doc = Html::parse_document("");
        let data = serde_json::json!({"data":{"list":[{"id":13,"book":{"id":"abc"}},{"id":2}]}});
        let report = &mut crate::models::ConversionReport::default();
        let list = super::super::legado::parse_list_selector("missing||data.list[*]", "list", report);
        let rule = super::super::legado::parse_field_rule(
            "{{baseUrl}}/books/{{$.book.id}}/chapters/{{$.chapterId||$.id}}",
            "ruleToc.chapterUrl", report
        ).unwrap();
        let records = rows(&doc, Some(&data), &list);
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].field(&rule, &doc, "https://example.org"), "https://example.org/books/abc/chapters/13");
        assert_eq!(records[1].field(&rule, &doc, "https://example.org"), "");
        let body = super::super::legado::parse_field_rule("content", "ruleContent.content", report).unwrap();
        assert_eq!(page_field(&body, &doc, Some(&serde_json::json!({"content":"正文"})), ""), "正文");
    }

    #[test]
    fn fanqie_missing_detail_preserves_the_selected_edition_for_directory() {
        let url = "https://fanqienovel.com/api/book/info?bookId=7704995741764226110";
        let rule = FieldRule {
            kind: ExtractKind::Template,
            expr: "https://fanqienovel.com/api/reader/directory/detail?bookId={{$.data.bookId}}".into(),
            ..Default::default()
        };
        let doc = Html::parse_document("");
        let missing = serde_json::json!({"code":-1,"message":"查无此书","data":{}});
        let mut detail = missing.clone();
        super::super::fanqie::restore_directory_id(url, &mut detail);
        assert_eq!(page_field(&rule, &doc, Some(&detail), url),
            "https://fanqienovel.com/api/reader/directory/detail?bookId=7704995741764226110");
        for (address, original) in [
            (url.replace("fanqienovel.com", "other.example"), missing.clone()),
            (url.replace("bookId=", "bookId=abc"), missing.clone()),
            (url.to_owned(), serde_json::json!({"code":-1,"message":"需要登录","data":{}})),
            (url.to_owned(), serde_json::json!({"code":0,"data":{"bookId":"123"}})),
        ] {
            let mut data = original.clone();
            super::super::fanqie::restore_directory_id(&address, &mut data);
            assert_eq!(data, original);
        }
    }

    #[test]
    fn json_rows_and_fields() {
        let doc = Html::parse_document("");
        let v = serde_json::json!({"data":[{"title":"小城"},{"title":"大海"}]});
        let grouped = serde_json::json!({"volumes":[{"items":[1,2]},{"items":[3]}]});
        let nested = serde_json::json!({"data":{"chapterListWithVolume":[[{"title":"一"},{"title":"二"}],[{"title":"三"}]]}});
        assert_eq!(
            rows(&doc, Some(&grouped), "json:$.volumes[*].items[*]").len(),
            3
        );
        let chapters = rows(&doc, Some(&nested), "json:$.data.chapterListWithVolume[*][*]");
        assert_eq!(chapters.len(), 3);
        let title = FieldRule {
            kind: ExtractKind::Json,
            expr: "title".into(),
            ..Default::default()
        };
        assert_eq!(chapters[0].field(&title, &doc, ""), "一");
        assert_eq!(chapters[2].field(&title, &doc, ""), "三");
        let rows = rows(&doc, Some(&v), "json:$.data[*]");
        assert_eq!(rows.len(), 2);
        let rule = FieldRule {
            kind: ExtractKind::Json,
            expr: "title".into(),
            ..Default::default()
        };
        assert_eq!(rows[1].field(&rule, &doc, ""), "大海");
        let bare = FieldRule {
            expr: "title".into(),
            ..Default::default()
        };
        assert_eq!(rows[0].field(&bare, &doc, ""), "小城");
    }

    #[tokio::test]
    async fn mixed_search_results_never_cache_rejected_local_addresses() {
        use base64::Engine as _;
        let (source, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName":"demo","bookSourceUrl":"https://example.org",
            "ruleSearch":{"bookList":"$.items","name":"$.name","bookUrl":"$.url"}
        }))
        .unwrap();
        let scheduler = HostScheduler::new(None);
        let url = |text: &str| {
            format!(
                "data:;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(text)
            )
        };
        let bad = url(r#"{"url":"https://example.org/a?token=PRIVATE"}"#);
        let good = url(r#"{"book_id":"42"}"#);
        let page = |rows: Vec<&str>| {
            js_test_page(&serde_json::json!({
                "items": rows.iter().map(|link| serde_json::json!({"name":"书","url":link})).collect::<Vec<_>>()
            }).to_string())
        };
        for input in [page(vec![&bad, &good]), page(vec![&good, &bad])] {
            let (_, rows) = script::parse(
                &scheduler,
                &source,
                "ruleSearch",
                input,
                "",
                parse_search_rows,
            )
            .await
            .unwrap();
            let rows = rows
                .confirm(&super::super::consent::Consent::simulated(false))
                .await
                .unwrap();
            assert_eq!(rows.rejected_local_urls, 1);
            assert_eq!(rows.items.len(), 1);
            assert_eq!(rows.items[0].book_url, good);
        }
        let (_, rows) = script::parse(
            &scheduler,
            &source,
            "ruleSearch",
            page(vec![&bad, &good, &bad]),
            "",
            parse_search_rows,
        )
        .await
        .unwrap();
        let allowed = rows
            .confirm(&super::super::consent::Consent::simulated(true))
            .await
            .unwrap();
        assert_eq!(allowed.items.len(), 2);
        assert_eq!(allowed.items[0].book_url, bad);
        let (_, rows) = script::parse(
            &scheduler,
            &source,
            "ruleSearch",
            page(vec![&bad]),
            "",
            parse_search_rows,
        )
        .await
        .unwrap();
        let err = rows.confirm(&scheduler.consent).await.err().unwrap();
        assert!(err.starts_with("LOCAL_DATA_CONFIRMATION_REQUIRED"));
        assert!(!err.contains(&bad) && !err.contains("PRIVATE"));
    }

    #[tokio::test]
    async fn explain_empty_search_without_exposing_response() {
        let (source, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName":"demo","bookSourceUrl":"https://example.org",
            "ruleSearch":{"bookList":"li","name":"a@text","bookUrl":"a@href"}
        })).unwrap();
        let scheduler=HostScheduler::new(None);
        for (body, reason) in [
            ("<title>安全验证</title>", "验证页"),
            ("<main>SECRET</main>", "列表规则"),
            ("<li>SECRET</li>", "书名均为空"),
            ("<li><a>SECRET</a></li>", "链接均为空"),
            ("<li></li><li><a>SECRET</a></li>", "缺少书名或书籍链接")
        ] {
            let mut input=js_test_page(body);
            input.final_url.push_str("?token=SECRET");
            let (page,rows)=script::parse(&scheduler,&source,"ruleSearch",input,"a",parse_search_rows).await.unwrap();
            assert!(rows.items.is_empty());
            let failure=empty_search(&source,&page,"a",&rows);
            assert!(failure.message.contains(reason),"{}",failure.message);
            assert!(!failure.details.join("").contains("SECRET"));
        }
    }

    #[test]
    fn path_keywords_and_optional_page_suffix() {
        let tpl = "/search/{{encodeURIComponent(key)}}{{page > 1 ? '/' + page : ''}}.html";
        assert_eq!(render_template(tpl,"书 /+!",Some("1")), "/search/%E4%B9%A6%20%2F%2B!.html");
        assert_eq!(render_template(tpl,"a",Some("3")), "/search/a/3.html");
        assert!(check_search_template(&render_template("{{unknown(key)}}", "x", Some("1"))).is_err());
        assert!(check_search_template(&render_template("{{key}}", "{{x}}", Some("1"))).is_ok());
    }

    #[test]
    fn numeric_page_expressions_are_checked_and_rendered() {
        assert_eq!(evaluate_page_expression("(page-1)*10", 1), Some(0));
        assert_eq!(evaluate_page_expression(" (page - 1) * 10 + 5 ", 4), Some(35));
        assert_eq!(evaluate_page_expression("-2 * (page + 1)", 2), Some(-6));
        for bad in ["page / 2", "page % 2", "Math.max(page, 1)", "page + x", "1 ** 2", ""] {
            assert_eq!(evaluate_page_expression(bad, 1), None, "{bad}");
        }

        let rendered = render_template(
            "https://example.org/search?offset={{(page-1)*10}}&q={{key}}",
            "番茄",
            Some("1"),
        );
        assert_eq!(rendered, "https://example.org/search?offset=0&q=%E7%95%AA%E8%8C%84");
        assert_eq!(render_template("?offset={{(page-1)*10}}", "x", Some("4")), "?offset=30");
        assert!(check_search_template(&render_template("?offset={{page/2}}", "x", Some("1"))).is_err());
    }

    #[test]
    fn reads_fanqie_chapter_access_from_page_data() {
        let state = |lock: bool, paid: bool, returned: &str, declared: &str| {
            format!(
                "<html><script>window.__INITIAL_STATE__ = {};</script></html>",
                serde_json::json!({
                    "reader": {
                        "chapterData": {
                            "isChapterLock": lock,
                            "chapterWordNumber": declared,
                            "needPay": if paid { 1 } else { 0 },
                            "isPaidPublication": false,
                            "isPaidStory": false,
                            "content": format!("<p>{returned}</p>"),
                        }
                    }
                })
            )
        };

        // Locked and visibly shorter than the length declared by the server:
        // the count comes from the raw chapter payload, not a script message.
        let excerpt = state(true, false, &"翻".repeat(40), "2321");
        assert_eq!(
            fanqie_chapter_access(&excerpt),
            Some(ChapterAccess::WebPreview)
        );
        assert!(!excerpt.contains("只返回片段"));

        // The same lock flag can remain set for a signed-in reader. A complete
        // body must still pass, otherwise the reader would loop on login.
        let complete = state(true, false, &"翻".repeat(2321), "2321");
        assert_eq!(fanqie_chapter_access(&complete), None);
        let public = state(false, false, &"翻".repeat(40), "2321");
        assert_eq!(fanqie_chapter_access(&public), None);

        let paid = state(true, true, &"翻".repeat(40), "2321");
        assert_eq!(fanqie_chapter_access(&paid), Some(ChapterAccess::Paid));
        // Site APIs sometimes serialize these fields as strings.
        let string_flags = serde_json::json!({
            "data": { "chapterData": {
                "isChapterLock": "true",
                "chapterWordNumber": "2321",
                "needPay": "0",
                "isPaidPublication": "false",
                "isPaidStory": "false",
                "content": format!("<p>{}</p>", "翻".repeat(40))
            } }
        })
        .to_string();
        assert_eq!(
            fanqie_chapter_access(&string_flags),
            Some(ChapterAccess::WebPreview)
        );
        assert_eq!(
            fanqie_chapter_access("<p>【未登录：番茄网页端只返回片段】</p>"),
            None
        );
    }

    #[test]
    fn login_action_works_with_builtin_fanqie_address_and_detects_redirects() {
        let (source, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName": "需要登录的站点",
            "bookSourceUrl": "https://example.org",
            "loginUrl": "https://example.org/account/login"
        }))
        .unwrap();
        assert!(
            source_login_required_error(&source, "需要登录")
                .starts_with(LOGIN_REQUIRED_PREFIX)
        );

        let (other, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName": "没有网页登录的站点",
            "bookSourceUrl": "https://example.org"
        }))
        .unwrap();
        let other_error = source_login_required_error(&other, "需要登录");
        assert!(other_error.starts_with(LOGIN_REQUIRED_PREFIX));
        assert!(other_error.contains("尚未配置网页登录地址"));

        let (fanqie, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName": "没有写登录地址的番茄书源",
            "bookSourceUrl": "https://fanqienovel.com"
        }))
        .unwrap();
        assert_eq!(default_login_url(&fanqie), Some(FANQIE_WEB_LOGIN_URL));
        assert!(source_login_required_error(&fanqie, "需要登录")
            .starts_with(LOGIN_REQUIRED_PREFIX));
        assert!(is_login_landing_url("https://example.org/user/login?next=/reader/1"));
        assert!(is_login_landing_url("https://example.org/signin.php"));
        assert!(!is_login_landing_url("https://example.org/reader/login-guide"));
    }

    #[test]
    fn stale_fanqie_login_excerpts_are_not_served_from_cache() {
        let (fanqie, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName": "番茄小说",
            "bookSourceUrl": "https://fanqienovel.com"
        }))
        .unwrap();
        assert!(cached_content_is_login_gated(
            &fanqie,
            "正文\n\n【未登录：番茄网页端第10章以后只返回片段。】"
        ));
        assert!(cached_content_is_login_gated(
            &fanqie,
            "本章是登录后才能阅读的章节，站点只返回了部分内容。"
        ));
        // Ordinary prose must not be mistaken for a stale login notice.
        assert!(!cached_content_is_login_gated(
            &fanqie,
            "他笑着说：你登录后才能阅读这一章。"
        ));

        let (other, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName": "其他站点",
            "bookSourceUrl": "https://example.org"
        }))
        .unwrap();
        assert!(!cached_content_is_login_gated(
            &other,
            "【未登录：番茄网页端第10章以后只返回片段。】"
        ));
    }

    #[test]
    fn washai_login_and_trial_excerpt_are_detected() {
        let (washai, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName": "书海阁",
            "bookSourceUrl": "https://book.washai.net",
            "frontGuard": {"baseUrl": "https://book.washai.net"}
        }))
        .unwrap();
        assert_eq!(washai_login_url(&washai), Some(WASHAI_WEB_LOGIN_URL));
        assert!(source_login_required_error(&washai, "需要登录")
            .starts_with(LOGIN_REQUIRED_PREFIX));
        assert!(cached_content_is_login_gated(&washai, &"字".repeat(300)));
        assert!(cached_content_is_login_gated(&washai, &format!("{}\n{}", "字".repeat(250), "节".repeat(50))));
        assert!(!cached_content_is_login_gated(&washai, &"字".repeat(249)));
        assert!(!cached_content_is_login_gated(&washai, &"字".repeat(351)));
        assert!(!cached_content_is_login_gated(&washai, &"字".repeat(1200)));

        let (other, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName": "其他站点",
            "bookSourceUrl": "https://example.org"
        }))
        .unwrap();
        assert_eq!(washai_login_url(&other), None);
        assert!(!cached_content_is_login_gated(&other, &"字".repeat(300)));
    }

    #[test]
    fn fanqie_login_requires_an_authentication_cookie() {
        let (fanqie, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName": "番茄小说",
            "bookSourceUrl": "https://fanqienovel.com"
        }))
        .unwrap();
        let visitor = SavedCookie {
            name: "ttwid".into(),
            value: "visitor".into(),
            domain: "fanqienovel.com".into(),
            path: Some("/".into()),
            origin: "login".into(),
            saved_at: 1,
        };
        assert!(!login_cookies_authenticated(&fanqie, &[visitor.clone()]));
        let mut session = visitor;
        session.name = "sessionid".into();
        session.value = "authenticated".into();
        assert!(login_cookies_authenticated(&fanqie, &[session]));

        let (other, _) = crate::rules::legado::convert_legado(&serde_json::json!({
            "bookSourceName": "其他站点",
            "bookSourceUrl": "https://example.org"
        }))
        .unwrap();
        let visitor = SavedCookie {
            name: "sid".into(),
            value: "1".into(),
            domain: "example.org".into(),
            path: Some("/".into()),
            origin: "login".into(),
            saved_at: 1,
        };
        assert!(login_cookies_authenticated(&other, &[visitor]));
    }

    #[test]
    fn renders_keyword_template() {
        let rendered = render_template("https://book.washai.net/book/bookclass.html?k={{key}}", "灵植", Some("1"));
        assert_eq!(
            rendered,
            "https://book.washai.net/book/bookclass.html?k=%E7%81%B5%E6%A4%8D"
        );
    }

    #[test]
    fn guard_nav_url_appends_post_form_fields() {
        assert_eq!(
            guard_nav_url(
                "https://www.69shuba.com/modules/article/search.php",
                "POST",
                Some("searchkey=%CB%DE&searchtype=all&page=1")
            ),
            "https://www.69shuba.com/modules/article/search.php?searchkey=%CB%DE&searchtype=all&page=1"
        );
        assert_eq!(
            guard_nav_url("https://example.com/search", "POST", Some("{\"a\":1}")),
            "https://example.com/search"
        );
        assert_eq!(
            guard_nav_url("https://example.com/search?q=1", "POST", Some("a=1")),
            "https://example.com/search?q=1"
        );
        assert_eq!(
            guard_nav_url("https://example.com/search", "GET", Some("a=1")),
            "https://example.com/search"
        );
    }

    #[tokio::test]
    #[ignore = "live FrontGuard directory probe; set BOOBOX_WASHAI_RULE to a sanitized native source"]
    async fn live_washai_frontguard_toc_api() {
        let raw = std::fs::read_to_string(
            std::env::var_os("BOOBOX_WASHAI_RULE").expect("BOOBOX_WASHAI_RULE"),
        )
        .unwrap();
        let source: BookSource = serde_json::from_str(&raw).unwrap();
        let jar = Arc::new(Jar::default());
        let client = make_http_client(jar.clone()).unwrap();
        let guard = GuardState::new(jar);
        let settings = AppSettings::default();
        let scheduler = HostScheduler::new(None);
        let ctx = EngineContext {
            client: &client,
            guard: &guard,
            settings: &settings,
            scheduler: &scheduler,
        };
        let started = Instant::now();
        let keyword = std::env::var("BOOBOX_WASHAI_KEYWORD")
            .unwrap_or_else(|_| "斗破苍穹".to_string());
        let items = search_source(&ctx, &source, &keyword).await.unwrap();
        let detail = fetch_detail(&ctx, &source, &items[0].book_url).await.unwrap();
        let toc = fetch_toc(&ctx, &source, &detail).await.unwrap();
        println!(
            "LIVE keyword={} book={} toc={} chapters={} pages={} first={} last={} total_ms={}",
            keyword,
            detail.name,
            detail.toc_url,
            toc.chapters.len(),
            toc.pages,
            toc.chapters.first().map(|c| c.title.as_str()).unwrap_or(""),
            toc.chapters.last().map(|c| c.title.as_str()).unwrap_or(""),
            started.elapsed().as_millis()
        );
        assert!(toc.chapters.len() > 1000);
        assert!(toc.pages <= 300);
    }

    #[test]
    fn toc_html_fallback_urls_preserve_book_id() {
        assert_eq!(
            toc_html_url_for_page(
                "https://book.washai.net/book/indexList-1262260513468564078.html",
                1
            )
            .as_deref(),
            Some("https://book.washai.net/book/indexList-1262260513468564078.html")
        );
        assert_eq!(
            toc_html_url_for_page(
                "https://book.washai.net/book/indexList-1262260513468564078.html?order=desc",
                2
            )
            .as_deref(),
            Some("https://book.washai.net/book/indexList/1262260513468564078/2.html")
        );
        assert_eq!(
            toc_html_url_for_page("https://book.washai.net/book/1.html", 2),
            None
        );
    }
    #[test]
    fn builtin_qidian_search_template_resolves_against_source_host() {
        let (source, _) = crate::rules::legado::convert_legado(
            &crate::rules::builtin_rules::rule_value(crate::rules::builtin_rules::QIDIAN_RULE),
        )
        .unwrap();
        assert_eq!(source.search.url, "/so/{{key}}.html?pageNum={{page}}");
        let rendered = render_template(&source.search.url, "诡秘", Some("1"));
        assert_eq!(rendered, "/so/%E8%AF%A1%E7%A7%98.html?pageNum=1");
        assert_eq!(
            static_search_url(&source.url, rendered).unwrap(),
            "https://m.qidian.com/so/%E8%AF%A1%E7%A7%98.html?pageNum=1"
        );
        let rendered = render_template(&source.search.url, "诡秘", Some("2"));
        assert_eq!(
            static_search_url(&source.url, rendered).unwrap(),
            "https://m.qidian.com/so/%E8%AF%A1%E7%A7%98.html?pageNum=2"
        );
    }

    #[tokio::test]
    async fn builtin_deqi_search_posts_form_body_to_local_server() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut source, _) = crate::rules::legado::convert_legado(
            &crate::rules::builtin_rules::rule_value(crate::rules::builtin_rules::DEQI_RULE),
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        source.url = base.clone();
        source.search.url = format!("{base}/modules/article/search.php");
        let expected_body = format!("action=login&searchkey={}&searchtype=all", encode_key("灵植", "utf-8"));
        let expected_body_server = expected_body.clone();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            let mut buf = [0u8; 4096];
            let header_end = loop {
                let read = sock.read(&mut buf).await.unwrap();
                assert!(read > 0);
                bytes.extend_from_slice(&buf[..read]);
                if let Some(pos) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&bytes[..pos]).to_ascii_lowercase();
                    let length = head.lines().find_map(|line| line.strip_prefix("content-length:")).map(|v| v.trim().parse::<usize>().unwrap_or(0)).unwrap_or(0);
                    if bytes.len() >= pos + 4 + length { break pos; }
                }
                assert!(bytes.len() < 32768);
            };
            let text = String::from_utf8_lossy(&bytes).to_string();
            assert!(text.starts_with("POST /modules/article/search.php HTTP/1.1\r\n"), "{text}");
            assert!(text.to_ascii_lowercase().contains("content-type: application/x-www-form-urlencoded"), "{text}");
            assert_eq!(&text[header_end + 4..], expected_body_server);
            let body = r#"<html><body><div class="bookbox"><div class="bookname"><a href="/book/123.html">灵植</a></div><div class="author">作者：某人</div></div></body></html>"#;
            let _ = sock.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).as_bytes()).await;
        });
        let jar = Arc::new(Jar::default());
        let mut scheduler = HostScheduler::new(None);
        scheduler.consent = crate::rules::consent::Consent::simulated(true);
        let ctx = EngineContext {
            client: &make_http_client(jar.clone()).unwrap(),
            guard: &GuardState::new(jar),
            settings: &AppSettings::default(),
            scheduler: &scheduler,
        };
        let items = search_source(&ctx, &source, "灵植").await.unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "灵植");
        assert_eq!(items[0].author, "某人");
        assert_eq!(items[0].book_url, format!("{base}/book/123.html"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn next_content_url_concatenates_pages_once_and_stops_on_cycle() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_server = hits.clone();
        let server = tokio::spawn(async move {
            for index in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                hits_server.fetch_add(1, Ordering::SeqCst);
                let mut bytes = [0u8; 4096];
                let _ = sock.read(&mut bytes).await.unwrap();
                let body = if index == 0 {
                    r#"<div id="content"><p>第一页</p></div><a class="next" href="/ch2">下一页</a>"#
                } else {
                    r#"<div id="content"><p>第二页</p></div><a class="next" href="/ch1">回到开头</a>"#
                };
                let _ = sock.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).as_bytes()).await;
            }
            // 已访问链接不得再次请求。
            if let Ok(Ok(_)) = tokio::time::timeout(Duration::from_millis(150), listener.accept()).await {
                hits_server.fetch_add(10, Ordering::SeqCst);
            }
        });
        let raw = serde_json::json!({
            "bookSourceName": "分页", "bookSourceUrl": base,
            "ruleContent": {"content": "@css:#content@html", "nextContentUrl": "a.next@href"}
        });
        let (source, _) = crate::rules::legado::convert_legado(&raw).unwrap();
        let jar = Arc::new(Jar::default());
        let mut scheduler = HostScheduler::new(None);
        scheduler.consent = crate::rules::consent::Consent::simulated(true);
        let ctx = EngineContext {
            client: &make_http_client(jar.clone()).unwrap(),
            guard: &GuardState::new(jar),
            settings: &AppSettings::default(),
            scheduler: &scheduler,
        };
        let content = fetch_content_with_priority(&ctx, &source, &format!("{base}/ch1"), "第一章", Priority::Interactive)
            .await
            .unwrap();
        assert_eq!(content.paragraphs, vec!["第一页".to_string(), "第二页".to_string()]);
        assert_eq!(content.content, "第一页\n第二页");
        server.await.unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

}
