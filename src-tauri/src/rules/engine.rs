use crate::models::*;
use crate::rules::extract::{
    extract_from_doc, extract_from_element, extract_from_json, html_to_paragraphs, resolve_url,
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
use std::collections::{BTreeMap, HashSet};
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

pub struct FetchedPage {
    pub final_url: String,
    pub text: String,
    pub status: u16,
    pub attempts: u32,
    pub ms: u64,
    /// 响应头（验证检测器需要读取 cf-mitigated / x-browser-renew 等信号）
    pub headers: reqwest::header::HeaderMap,
}

pub struct BookInfoData {
    pub name: String,
    pub author: String,
    pub cover: String,
    pub intro: String,
    pub kind: String,
    pub word_count: String,
    pub last_chapter: String,
    pub toc_url: String,
}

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

fn render_template_with_key(tpl: &str, encoded_key: &str, page: Option<&str>) -> String {
    let mut out = tpl
        .replace("{{key}}", encoded_key)
        .replace("{{searchKey}}", encoded_key);
    if let Some(p) = page {
        out = out.replace("{{page}}", p);
    }
    out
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

fn render_template(tpl: &str, key: &str, page: Option<&str>) -> String {
    let encoded_key = encode_key(key, "utf-8");
    render_template_with_key(tpl, &encoded_key, page)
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
    request_page(ctx, source, method, url, body, priority, interactive).await
}

async fn request_page(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    method: &str,
    url: &str,
    body: Option<&str>,
    priority: Priority,
    interactive: bool,
) -> Result<FetchedPage, String> {
    let timeout_ms = source.timeout_ms.unwrap_or(ctx.settings.timeout_ms).clamp(3000, 120000);
    let retries = source.max_retries.unwrap_or(ctx.settings.max_retries).min(4);
    let is_post = method.eq_ignore_ascii_case("POST");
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
            .map(|u| siteguard::cookie_header_for(&ctx.guard.jar, source, &u))
            .unwrap_or_default();
        let mut builder = if is_post {
            ctx.client
                .post(url)
                .header(
                    reqwest::header::CONTENT_TYPE,
                    "application/x-www-form-urlencoded",
                )
                .body(body.unwrap_or("").to_string())
        } else {
            ctx.client.get(url)
        };
        builder = builder
            .timeout(Duration::from_millis(timeout_ms))
            .header("User-Agent", source_ua(source))
            .header(
                "Accept",
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            )
            .header("Accept-Language", "zh-CN,zh;q=0.9");
        for (k, v) in &source.header {
            if k.eq_ignore_ascii_case("user-agent")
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
        match builder.send().await {
            Ok(resp) => {
                let status = resp.status();
                let final_url = resp.url().to_string();
                let headers = resp.headers().clone();
                let retry_after_ms = parse_retry_after_ms(&headers);
                let bytes = match resp.bytes().await {
                    Ok(b) => b,
                    Err(e) => {
                        let latency_ms = permit.elapsed_ms();
                        permit.finish(RequestOutcome::NetworkError {
                            timeout: e.is_timeout(),
                            latency_ms,
                        });
                        // 响应头已到、body 还在传时撞上总超时，reqwest 会报
                        // "error decoding response body"，这里统一按超时给出可操作的提示
                        let timed_out = e.is_timeout()
                            || e.to_string().contains("error decoding response body");
                        last_err = if timed_out {
                            format!(
                                "读取响应超时（单次请求上限 {} ms，可在「设置 → 请求超时」调大）",
                                timeout_ms
                            )
                        } else {
                            format!("读取响应失败: {}", e)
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
                    if !interactive {
                        return Err(siteguard::cf_error(url));
                    }
                    // 非浏览器 TLS/HTTP2 指纹会被 Bot 防护拦截（如 69shuba 即使带合法 cf_clearance 仍返回 403），
                    // 统一改走 WebView 浏览器数据通道：复用浏览器 Cookie、真实指纹，并处理站点 Turnstile 门禁页。
                    let nav_url = guard_nav_url(url, method, body);
                    match siteguard::browser_fetch(url, method, &source.header, body, timeout_ms).await {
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
                last_err = format!("网络请求失败: {}", e);
            }
        }
        if attempt < retries {
            tokio::time::sleep(Duration::from_millis(550 * (attempt as u64 + 1))).await;
        }
    }
    Err(format!("请求失败（{}）：{}", url, last_err))
}

pub async fn search_source(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    keyword: &str,
) -> Result<Vec<SearchItem>, String> {
    search_with_ui(ctx, source, keyword, true).await
}

pub async fn search_with_ui(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    keyword: &str,
    interactive: bool,
) -> Result<Vec<SearchItem>, String> {
    if source.search.url.is_empty() {
        return Err("书源未配置 searchUrl".into());
    }
    let charset = source.search.charset.as_deref().unwrap_or("utf-8");
    let encoded_key = encode_key(keyword, charset);
    let rendered = render_template_with_key(&source.search.url, &encoded_key, Some("1"));
    let url = if rendered.starts_with("http://") || rendered.starts_with("https://") {
        rendered
    } else {
        resolve_url(&source.url, &rendered)
    };
    let method = source.search.method.as_deref().unwrap_or("GET").to_ascii_uppercase();
    let page = if method == "POST" {
        let body_tpl = source.search.body.clone().unwrap_or_default();
        let body = render_template_with_key(&body_tpl, &encoded_key, Some("1"));
        request_page(ctx, source, "POST", &url, Some(&body), Priority::Interactive, interactive).await?
    } else {
        request_page(ctx, source, "GET", &url, None, Priority::Interactive, interactive).await?
    };
    let doc = Html::parse_document(&page.text);
    let list = select_list(&doc, &source.search.list);
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    for el in list {
        let name = extract_from_element(&source.search.name, &doc, Some(el), &page.final_url);
        if name.is_empty() {
            continue;
        }
        let raw_url = extract_from_element(&source.search.book_url, &doc, Some(el), &page.final_url);
        let book_url = resolve_url(&page.final_url, &raw_url);
        if book_url.is_empty() || !seen.insert(book_url.clone()) {
            continue;
        }
        let field = |rule: &Option<FieldRule>| -> String {
            rule.as_ref()
                .map(|r| extract_from_element(r, &doc, Some(el), &page.final_url))
                .unwrap_or_default()
        };
        let cover_raw = field(&source.search.cover_url);
        items.push(SearchItem {
            source_id: source.id.clone(),
            source_name: source.name.clone(),
            book_url,
            name,
            author: field(&source.search.author),
            cover: resolve_url(&page.final_url, &cover_raw),
            kind: field(&source.search.kind),
            word_count: field(&source.search.word_count),
            last_chapter: field(&source.search.last_chapter),
            intro: field(&source.search.intro),
        });
    }
    if items.is_empty() {
        // 搜索 0 条本身可能是正常情况，但书源声明「有验证」时先让检测器判断是否被拦
        if let Some(e) = guard_verdict(ctx, source, &url, &page) {
            return Err(e);
        }
    }
    Ok(items)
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
    let page = get_html_with_priority(ctx, source, book_url, priority).await?;
    let doc = Html::parse_document(&page.text);
    let f = |rule: &Option<FieldRule>| -> String {
        rule.as_ref()
            .map(|r| extract_from_doc(r, &doc, &page.final_url))
            .unwrap_or_default()
    };
    let name = f(&source.book_info.name);
    let author = f(&source.book_info.author);
    let kind = f(&source.book_info.kind);
    let word_count = f(&source.book_info.word_count);
    let last_chapter = f(&source.book_info.last_chapter);
    let intro = f(&source.book_info.intro);
    let cover_raw = f(&source.book_info.cover_url);
    let cover = resolve_url(&page.final_url, &cover_raw);
    let toc_raw = f(&source.book_info.toc_url);
    let toc_url = if toc_raw.is_empty() {
        page.final_url.clone()
    } else {
        resolve_url(&page.final_url, &toc_raw)
    };
    if name.trim().is_empty() {
        if let Some(e) = guard_verdict(ctx, source, book_url, &page) {
            return Err(e);
        }
    }
    Ok(BookInfoData {
        name,
        author,
        cover,
        intro,
        kind,
        word_count,
        last_chapter,
        toc_url,
    })
}

pub async fn fetch_toc(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    toc_url: &str,
) -> Result<TocData, String> {
    fetch_toc_with_priority(ctx, source, toc_url, Priority::Interactive).await
}

pub async fn fetch_toc_with_priority(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    toc_url: &str,
    priority: Priority,
) -> Result<TocData, String> {
    let started = Instant::now();
    let mut current = toc_url.to_string();
    let mut visited: HashSet<String> = HashSet::new();
    let mut chapters: Vec<Chapter> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();
    let mut pages = 0usize;
    let max_pages = 300usize;
    while pages < max_pages {
        if current.is_empty() || !visited.insert(current.clone()) {
            break;
        }
        let page = get_html_with_priority(ctx, source, &current, priority).await?;
        pages += 1;
        let doc = Html::parse_document(&page.text);
        let list = select_list(&doc, &source.toc.list);
        if list.is_empty() && pages == 1 && chapters.is_empty() {
            if let Some(e) = guard_verdict(ctx, source, &current, &page) {
                return Err(e);
            }
            return Err(format!(
                "目录页未匹配到任何章节（选择器：{}）",
                source.toc.list
            ));
        }
        for el in list {
            let title = extract_from_element(&source.toc.name, &doc, Some(el), &page.final_url);
            let title = if title.is_empty() {
                format!("第 {} 章", chapters.len() + 1)
            } else {
                title
            };
            let raw_url = match &source.toc.url {
                Some(rule) if !rule.expr.is_empty() || rule.attr.is_some() => {
                    extract_from_element(rule, &doc, Some(el), &page.final_url)
                }
                _ => {
                    let fallback = FieldRule {
                        kind: ExtractKind::Css,
                        expr: "a".into(),
                        attr: Some("href".into()),
                        regex: None,
                        replacement: None,
                    };
                    extract_from_element(&fallback, &doc, Some(el), &page.final_url)
                }
            };
            let url = resolve_url(&page.final_url, &raw_url);
            if url.is_empty()
                || url.starts_with("javascript")
                || url == "#"
                || !seen_urls.insert(url.clone())
            {
                continue;
            }
            chapters.push(Chapter {
                idx: chapters.len() as i64,
                title,
                url,
            });
        }
        let next_raw = source
            .toc
            .next_url
            .as_ref()
            .map(|r| extract_from_doc(r, &doc, &page.final_url))
            .unwrap_or_default();
        let next = resolve_url(&page.final_url, &next_raw);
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
) -> ContentPageParts {
    let doc = Html::parse_document(&page.text);

    // 正文规则若是 JSON 规则，则尝试把页面作为 JSON 解析
    let content_value = if matches!(source.content.content.kind, ExtractKind::Json) {
        match serde_json::from_str::<Value>(&page.text) {
            Ok(json) => extract_from_json(&source.content.content, &json),
            Err(_) => String::new(),
        }
    } else {
        extract_from_doc(&source.content.content, &doc, &page.final_url)
    };
    let paragraphs = html_fragment_to_paragraphs(&content_value);

    let mut title = source
        .content
        .title
        .as_ref()
        .map(|r| extract_from_doc(r, &doc, &page.final_url))
        .unwrap_or_default();
    if title.trim().is_empty() {
        let fallback = FieldRule {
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
        .map(|r| extract_from_doc(r, &doc, &page.final_url))
        .unwrap_or_default();

    ContentPageParts {
        paragraphs,
        title,
        next_raw,
    }
}

pub async fn fetch_content_with_priority(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    chapter_url: &str,
    title_hint: &str,
    priority: Priority,
) -> Result<FetchedContent, String> {
    if let Some(_cfg) = &source.front_guard {
        // FrontGuard 流程内部会连续发多个请求：整段持有该站点许可，保证同站不并发、章节间仍有间隔
        let permit = ctx.scheduler.acquire(chapter_url, priority).await?;
        let started = Instant::now();
        let mut effective = source.clone();
        effective.timeout_ms.get_or_insert(ctx.settings.timeout_ms);
        effective.max_retries.get_or_insert(ctx.settings.max_retries);
        let res = front_guard::fetch_content(ctx.client, ctx.guard, &effective, chapter_url).await;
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
        return Ok(FetchedContent {
            title,
            content: paragraphs.join("\n"),
            paragraphs,
        });
    }

    let page = get_html_with_priority(ctx, source, chapter_url, priority).await?;
    let first = parse_content_page(source, &page, title_hint);
    let mut paragraphs = first.paragraphs;
    if paragraphs.is_empty() {
        if let Some(e) = guard_verdict(ctx, source, chapter_url, &page) {
            return Err(e);
        }
        return Err(format!(
            "未提取到正文内容（规则：{}）",
            source.content.content.expr
        ));
    }
    let title = first.title;

    // 正文分页：跟随 nextContentUrl 继续抓取并拼接（章节被站点拆成多页时必须补齐）。
    // scraper::Html 不是 Send，不能跨 await 持有，因此所有解析都放在同步函数里，
    // 跨 await 只保留 String。
    if source.content.next_url.is_some() {
        let mut current_url = page.final_url.clone();
        let mut next_raw = first.next_raw;
        let mut visited: Vec<String> = vec![current_url.clone()];
        for _ in 1..MAX_CONTENT_PAGES {
            let next = resolve_url(&current_url, &next_raw);
            if next.is_empty()
                || next.starts_with("javascript")
                || next == "#"
                || visited.contains(&next)
            {
                break;
            }
            let next_page = match get_html_with_priority(ctx, source, &next, priority).await {
                Ok(p) => p,
                // 后续页拿不到时保留已抓到的正文，不让整章失败
                Err(_) => break,
            };
            let parts = parse_content_page(source, &next_page, title_hint);
            if parts.paragraphs.is_empty() {
                break;
            }
            paragraphs.extend(parts.paragraphs);
            visited.push(next.clone());
            current_url = next_page.final_url;
            next_raw = parts.next_raw;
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

async fn test_steps(ctx: &EngineContext<'_>, source: &BookSource, keyword: &str, interactive: bool) -> SourceTestResult {
    let started = Instant::now();
    let mut steps: Vec<TestStep> = Vec::new();
    let mut sample_cover = None;
    let mut sample_author = None;
    let mut sample_intro = None;
    let mut chapter_sample = None;
    let mut first_item: Option<SearchItem> = None;

    // 搜索
    let t = Instant::now();
    let search_res = search_with_ui(ctx, source, keyword, interactive).await;
    match search_res {
        Ok(items) if !items.is_empty() => {
            let ms = t.elapsed().as_millis() as u64;
            let mut details = vec![format!("命中 {} 本书", items.len())];
            for it in items.iter().take(5) {
                details.push(format!(
                    "{} · {}{}",
                    it.name,
                    if it.author.is_empty() { "未知作者" } else { &it.author },
                    if it.book_url.is_empty() { "" } else { "" }
                ));
            }
            let first = items[0].clone();
            details.push(format!("书籍地址：{}", first.book_url));
            sample_cover = if first.cover.is_empty() { None } else { Some(first.cover.clone()) };
            sample_author = if first.author.is_empty() { None } else { Some(first.author.clone()) };
            sample_intro = if first.intro.is_empty() { None } else { Some(first.intro.clone()) };
            first_item = Some(first);
            steps.push(TestStep {
                key: "search".into(),
                label: "搜索".into(),
                ok: true,
                ms,
                message: format!("搜索成功，共 {} 条结果", items.len()),
                details,
            });
        }
        Ok(_) => {
            steps.push(TestStep {
                key: "search".into(),
                label: "搜索".into(),
                ok: false,
                ms: t.elapsed().as_millis() as u64,
                message: "搜索成功但结果列表为空".into(),
                details: vec![format!(
                    "搜索地址：{}",
                    render_template(&source.search.url, keyword, Some("1"))
                )],
            });
        }
        Err(e) => {
            steps.push(TestStep {
                key: "search".into(),
                label: "搜索".into(),
                ok: false,
                ms: t.elapsed().as_millis() as u64,
                message: e,
                details: vec![format!(
                    "搜索地址：{}",
                    render_template(&source.search.url, keyword, Some("1"))
                )],
            });
        }
    }

    let Some(item) = first_item else {
        for (key, label) in [("detail", "详情"), ("toc", "目录"), ("content", "正文")] {
            steps.push(TestStep {
                key: key.into(),
                label: label.into(),
                ok: false,
                ms: 0,
                message: "上一步搜索失败，已跳过".into(),
                details: vec![],
            });
        }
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
            details.push(format!("目录地址：{}", d.toc_url));
            steps.push(TestStep {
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
            steps.push(TestStep {
                key: "detail".into(),
                label: "详情".into(),
                ok: false,
                ms: t.elapsed().as_millis() as u64,
                message: e,
                details: vec![format!("详情地址：{}", item.book_url)],
            });
            None
        }
    };

    let Some(detail) = detail else {
        for (key, label) in [("toc", "目录"), ("content", "正文")] {
            steps.push(TestStep {
                key: key.into(),
                label: label.into(),
                ok: false,
                ms: 0,
                message: "上一步详情失败，已跳过".into(),
                details: vec![],
            });
        }
        return SourceTestResult {
            // 搜索已经有结果就说明这个源能用；详情失败只提示，不改可用状态
            ok: true,
            keyword: keyword.to_string(),
            total_ms: started.elapsed().as_millis() as u64,
            steps,
            summary: "搜索可用；详情阶段未通过（进书详情可能缺简介/封面）".into(),
            sample_cover,
            sample_author,
            sample_intro,
            chapter_sample,
        };
    };

    // 目录
    let t = Instant::now();
    let toc_res = fetch_toc(ctx, source, &detail.toc_url).await;
    let toc = match toc_res {
        Ok(t_data) => {
            let mut details = vec![
                format!("共 {} 章，分 {} 页", t_data.chapters.len(), t_data.pages),
                format!("目录耗时 {} ms", t_data.ms),
            ];
            for ch in t_data.chapters.iter().take(3) {
                details.push(format!("{} · {}", ch.title, ch.url));
            }
            if let Some(last) = t_data.chapters.last() {
                details.push(format!("最后一章：{}", last.title));
            }
            steps.push(TestStep {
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
            steps.push(TestStep {
                key: "toc".into(),
                label: "目录".into(),
                ok: false,
                ms: t.elapsed().as_millis() as u64,
                message: e,
                details: vec![format!("目录地址：{}", detail.toc_url)],
            });
            None
        }
    };

    let Some(toc) = toc else {
        steps.push(TestStep {
            key: "content".into(),
            label: "正文".into(),
            ok: false,
            ms: 0,
            message: "上一步目录失败，已跳过".into(),
            details: vec![],
        });
        return SourceTestResult {
            // 同上：目录失败也保留搜索可用，避免整源被标异常后搜索被跳过
            ok: true,
            keyword: keyword.to_string(),
            total_ms: started.elapsed().as_millis() as u64,
            steps,
            summary: "搜索可用；目录阶段未通过（打开书可能拿不到章节列表）".into(),
            sample_cover,
            sample_author,
            sample_intro,
            chapter_sample,
        };
    };

    // 正文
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
                format!("正文地址：{}", first_chapter.url),
                format!("预览：{}…", preview),
            ];
            if source.front_guard.is_some() {
                details.push("已使用原生 FrontGuard 适配（浏览器证明 / 签名 / 滑块验证码）".into());
            }
            chapter_sample = Some(preview);
            steps.push(TestStep {
                key: "content".into(),
                label: "正文".into(),
                ok: true,
                ms: t.elapsed().as_millis() as u64,
                message: format!("正文解析成功，共 {} 字", char_count),
                details,
            });
        }
        Err(e) => {
            steps.push(TestStep {
                key: "content".into(),
                label: "正文".into(),
                ok: false,
                ms: t.elapsed().as_millis() as u64,
                message: e,
                details: vec![format!("正文地址：{}", first_chapter.url)],
            });
        }
    }

    let search_ok = steps
        .iter()
        .find(|s| s.key == "search")
        .map(|s| s.ok)
        .unwrap_or(false);
    // 判定书源「可用」只看搜索能否出结果；详情/目录/正文的失败在步骤里可见，
    // 但不再把整个源打成异常（否则搜索时会被跳过）。
    let ok = search_ok;
    let summary = if ok {
        let failed = steps
            .iter()
            .filter(|s| !s.ok)
            .map(|s| s.label.clone())
            .collect::<Vec<_>>();
        if failed.is_empty() {
            "全部阶段通过：搜索 → 详情 → 目录 → 正文".to_string()
        } else {
            format!("搜索可用；{} 阶段未通过", failed.join("、"))
        }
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

pub fn make_http_client(jar: Arc<Jar>) -> Result<Client, String> {
    let mut builder = Client::builder()
        .cookie_provider(jar)
        .redirect(reqwest::redirect::Policy::limited(10))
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
}