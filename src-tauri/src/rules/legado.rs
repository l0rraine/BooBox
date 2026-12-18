use crate::models::*;
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// 去掉 Legado URL / 规则末尾的 `,{...}` 选项（webView、webJs 等）。
pub fn strip_legado_options(raw: &str) -> (String, Option<Value>) {
    let text = raw.trim();
    // 从右往左找 `,{`，尝试把后续内容解析为 JSON 对象
    let bytes = text.as_bytes();
    let mut positions = Vec::new();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b',' && bytes[i + 1] == b'{' {
            positions.push(i);
        }
        i += 1;
    }
    for pos in positions.into_iter().rev() {
        let candidate = &text[pos + 1..];
        if let Ok(value) = serde_json::from_str::<Value>(candidate) {
            if value.is_object() {
                return (text[..pos].trim().to_string(), Some(value));
            }
        }
    }
    (text.to_string(), None)
}

fn options_has_webview(options: &Option<Value>) -> bool {
    options
        .as_ref()
        .and_then(|v| v.as_object())
        .map(|o| o.contains_key("webView") || o.contains_key("webJs"))
        .unwrap_or(false)
}

/// Legado 默认选择器（class.xxx / id.xxx / tag.xxx）到 CSS 的轻量转换。
fn legacy_selector_to_css(selector: &str) -> Option<(String, Vec<String>)> {
    let mut warnings = Vec::new();
    let mut parts: Vec<String> = Vec::new();
    for (idx, seg) in selector.split('@').enumerate() {
        let seg = seg.trim();
        if seg.is_empty() {
            continue;
        }
        let fields: Vec<&str> = seg.split('.').collect();
        match fields.first().copied() {
            Some("class") if fields.len() >= 2 && !fields[1].is_empty() => {
                if fields.len() >= 3 && fields[2] != "0" && !fields[2].is_empty() {
                    warnings.push(format!("Legado 选择器索引 `{}` 已忽略，仅保留 class", seg));
                }
                parts.push(format!(".{}", fields[1]));
            }
            Some("id") if fields.len() >= 2 && !fields[1].is_empty() => {
                parts.push(format!("#{}", fields[1]));
            }
            Some("tag") if fields.len() >= 2 && !fields[1].is_empty() => {
                if idx == 0 && fields.len() >= 3 && fields[2] != "0" && !fields[2].is_empty() {
                    warnings.push(format!("Legado 选择器索引 `{}` 已忽略，仅保留 tag", seg));
                }
                parts.push(fields[1].to_string());
            }
            Some("text") => {
                // 文本节点选择：退化为 * 并由文本提取处理
                parts.push("*".to_string());
                warnings.push("Legado text. 选择器已近似转换为 *".to_string());
            }
            _ => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some((parts.join(" "), warnings))
    }
}

fn selector_warnings(selector: &str) -> Vec<String> {
    let mut warnings = Vec::new();
    if selector.contains(":contains(") {
        warnings.push("包含 :contains() 伪类（book-box 引擎已支持）".to_string());
    }
    let _ = legacy_selector_to_css(selector);
    warnings
}

fn split_selector_attr(part: &str) -> (String, Option<String>) {
    if let Some(pos) = part.rfind('@') {
        let suffix = &part[pos + 1..];
        let valid = !suffix.is_empty()
            && suffix
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            && suffix
                .chars()
                .next()
                .map(|c| c.is_ascii_alphabetic() || c == '_')
                .unwrap_or(false);
        if valid {
            return (part[..pos].trim().to_string(), Some(suffix.to_string()));
        }
    }
    (part.trim().to_string(), None)
}

fn looks_like_css(selector: &str) -> bool {
    selector.starts_with('.')
        || selector.starts_with('#')
        || selector.starts_with('[')
        || selector.contains('>')
        || selector.contains(" > ")
        || selector.contains(' ')
        || selector.starts_with('*')
}

/// 解析单个 Legado 字段规则为 book-box FieldRule。
pub fn parse_field_rule(raw: &str, field_path: &str, report: &mut ConversionReport) -> Option<FieldRule> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (clean, options) = strip_legado_options(trimmed);
    let mut notes: Vec<String> = Vec::new();
    if options_has_webview(&options) {
        notes.push("已忽略 webView/webJs 选项（由原生 HTTP 引擎处理）".to_string());
    }

    let mut lower = clean.as_str();
    let mut kind = ExtractKind::Css;
    let mut is_css_prefix = false;
    if lower.len() >= 5 && lower[..5].eq_ignore_ascii_case("@css:") {
        lower = &lower[5..];
        kind = ExtractKind::Css;
        is_css_prefix = true;
    } else if lower.len() >= 6 && lower[..6].eq_ignore_ascii_case("@json:") {
        lower = &lower[6..];
        kind = ExtractKind::Json;
    } else if lower.len() >= 7 && lower[..7].eq_ignore_ascii_case("@xpath:") {
        report.warnings.push(format!(
            "{} 使用了 XPath 规则 `{}`，book-box 第一版暂不支持 XPath",
            field_path, raw
        ));
        report.field_mappings.push(FieldMapping {
            field: field_path.to_string(),
            original: raw.to_string(),
            converted: "（空）".into(),
            status: "unsupported".into(),
            note: "XPath 暂不支持".into(),
        });
        return Some(FieldRule {
            kind: ExtractKind::Const,
            expr: String::new(),
            attr: None,
            regex: None,
            replacement: None,
        });
    } else if lower.starts_with("//") {
        report.warnings.push(format!(
            "{} 疑似 XPath 规则 `{}`，book-box 第一版暂不支持 XPath",
            field_path, raw
        ));
        report.field_mappings.push(FieldMapping {
            field: field_path.to_string(),
            original: raw.to_string(),
            converted: "（空）".into(),
            status: "unsupported".into(),
            note: "XPath 暂不支持".into(),
        });
        return Some(FieldRule {
            kind: ExtractKind::Const,
            expr: String::new(),
            attr: None,
            regex: None,
            replacement: None,
        });
    } else if lower.starts_with("$.") || lower.starts_with("json:") {
        if let Some(rest) = lower.strip_prefix("json:") {
            lower = rest;
        }
        kind = ExtractKind::Json;
    }

    // 拆分 ##regex##replacement
    let segments: Vec<&str> = lower.split("##").collect();
    let selector_part_raw = segments.first().copied().unwrap_or("").trim();
    let regex = segments
        .get(1)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let replacement = if segments.len() >= 3 {
        Some(segments[2..].join("##").to_string())
    } else if segments.len() == 2 && regex.is_some() {
        Some(String::new())
    } else {
        None
    };

    let mut field = match kind {
        ExtractKind::Json => {
            let mut expr = selector_part_raw.to_string();
            if let Some(rest) = expr.strip_prefix("$.") {
                expr = rest.to_string();
            }
            if expr.is_empty() {
                return None;
            }
            FieldRule {
                kind: ExtractKind::Json,
                expr,
                attr: None,
                regex,
                replacement,
            }
        }
        _ => {
            let (selector_raw, attr) = split_selector_attr(selector_part_raw);
            let mut selector = selector_raw;

            if !is_css_prefix {
                if let Some((css, warns)) = legacy_selector_to_css(&selector) {
                    selector = css;
                    notes.extend(warns);
                } else if looks_like_css(&selector) {
                    // 直接按 CSS 处理
                } else if selector.starts_with('@') {
                    // 例如 @text
                    selector = String::new();
                } else {
                    // 最后尝试当作 CSS 标签选择器（如 h1）
                    if selector
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
                    {
                        // 当作 tag/class 近似
                    } else {
                        report.warnings.push(format!(
                            "{} 规则 `{}` 无法识别，已按原样作为 CSS 选择器尝试",
                            field_path, raw
                        ));
                    }
                }
            }
            if selector.is_empty() {
                selector = "body".to_string();
            }
            notes.extend(selector_warnings(&selector));
            FieldRule {
                kind: ExtractKind::Css,
                expr: selector,
                attr: attr.or_else(|| Some("text".into())),
                regex,
                replacement,
            }
        }
    };
    let _ = &mut field;

    let mut status = "converted";
    let mut note = notes.join("；");
    if options_has_webview(&options) {
        status = "adapted";
    }
    if note.is_empty() && field.regex.is_some() {
        note = format!("正则提取：{}", field.regex.clone().unwrap_or_default());
    }
    report.field_mappings.push(FieldMapping {
        field: field_path.to_string(),
        original: raw.to_string(),
        converted: describe_rule(&field),
        status: status.into(),
        note,
    });
    Some(field)
}

pub fn describe_rule(rule: &FieldRule) -> String {
    let mut s = match rule.kind {
        ExtractKind::Css => {
            let attr = rule.attr.clone().unwrap_or_else(|| "text".into());
            if rule.expr.is_empty() {
                format!("css: {} @{}", "body", attr)
            } else {
                format!("css: {} @{}", rule.expr, attr)
            }
        }
        ExtractKind::Json => format!("json: {}", rule.expr),
        ExtractKind::Const => format!("const: {}", rule.expr),
        ExtractKind::Regex => format!("regex: {}", rule.expr),
    };
    if let Some(rx) = &rule.regex {
        s.push_str(" ##");
        s.push_str(rx);
        if let Some(rep) = &rule.replacement {
            s.push_str("##");
            s.push_str(rep);
        }
    }
    s
}

fn parse_list_selector(raw: &str, field_path: &str, report: &mut ConversionReport) -> String {
    let (clean, options) = strip_legado_options(raw);
    let mut s = clean.trim().to_string();
    if s.len() >= 5 && s[..5].eq_ignore_ascii_case("@css:") {
        s = s[5..].trim().to_string();
    } else if s.len() >= 7 && s[..7].eq_ignore_ascii_case("@xpath:") {
        report.warnings.push(format!("{} 为 XPath 列表选择器，暂不支持，已回退 body", field_path));
        s = "body".into();
    } else if let Some((css, warns)) = legacy_selector_to_css(&s) {
        s = css;
        for w in warns {
            report.warnings.push(w);
        }
    }
    // 去掉列表选择器末尾意外附带的 @attr
    let (sel, _attr) = split_selector_attr(&s);
    let sel = if sel.is_empty() { "body".to_string() } else { sel };
    let mut note = String::new();
    if options_has_webview(&options) {
        note = "已忽略 webView 选项".into();
    }
    report.field_mappings.push(FieldMapping {
        field: field_path.to_string(),
        original: raw.to_string(),
        converted: format!("css list: {}", sel),
        status: if note.is_empty() { "converted".into() } else { "adapted".into() },
        note,
    });
    sel
}

fn req_str(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string()
}

fn parse_headers(value: &Value) -> std::collections::BTreeMap<String, String> {
    let mut out = std::collections::BTreeMap::new();
    if let Some(header) = value.get("header") {
        match header {
            Value::String(s) if !s.trim().is_empty() => {
                if let Ok(map) = serde_json::from_str::<serde_json::Map<String, Value>>(s) {
                    for (k, v) in map {
                        if let Some(sv) = v.as_str() {
                            out.insert(k, sv.to_string());
                        }
                    }
                }
            }
            Value::Object(map) => {
                for (k, v) in map {
                    if let Some(sv) = v.as_str() {
                        out.insert(k.clone(), sv.to_string());
                    }
                }
            }
            _ => {}
        }
    }
    out
}

pub fn make_source_id(name: &str, url: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(name.as_bytes());
    hasher.update(b"|");
    hasher.update(url.as_bytes());
    let digest = hasher.finalize();
    format!("src_{}", hex_prefix(&digest, 8))
}

pub fn make_book_id(source_id: &str, url: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(source_id.as_bytes());
    hasher.update(b"|");
    hasher.update(url.as_bytes());
    let digest = hasher.finalize();
    format!("bk_{}", hex_prefix(&digest, 8))
}

fn hex_prefix(bytes: &[u8], n: usize) -> String {
    let mut s = String::new();
    for b in bytes.iter().take(n) {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

/// 把 Legado JSON 书源对象转换为 book-box 规则。
pub fn convert_legado(value: &Value) -> Result<(BookSource, ConversionReport), String> {
    let name = req_str(value, "bookSourceName");
    let url = req_str(value, "bookSourceUrl");
    if name.is_empty() || url.is_empty() {
        return Err("缺少 bookSourceName 或 bookSourceUrl".into());
    }
    let base = if url.ends_with('/') { url.trim_end_matches('/').to_string() } else { url.clone() };
    let id = make_source_id(&name, &url);
    let mut report = ConversionReport {
        source_name: name.clone(),
        engine: "book-box/v1".into(),
        summary: Vec::new(),
        warnings: Vec::new(),
        field_mappings: Vec::new(),
    };

    // 搜索
    let (search_url, search_opts) = strip_legado_options(&req_str(value, "searchUrl"));
    // searchUrl 的可选 JSON：支持 method / body / charset（POST 搜索、GBK 站点关键词编码）
    let mut search_method: Option<String> = None;
    let mut search_body: Option<String> = None;
    let mut search_charset: Option<String> = None;
    let mut dropped_opts: Vec<String> = Vec::new();
    if let Some(opts) = &search_opts {
        if let Some(obj) = opts.as_object() {
            for (k, v) in obj {
                match k.as_str() {
                    "method" => {
                        if let Some(m) = v.as_str() {
                            let m = m.trim().to_ascii_uppercase();
                            if !m.is_empty() && m != "GET" {
                                search_method = Some(m);
                            }
                        }
                    }
                    "body" => {
                        if let Some(b) = v.as_str() {
                            if !b.trim().is_empty() {
                                search_body = Some(b.replace("{{searchKey}}", "{{key}}"));
                            }
                        }
                    }
                    "charset" => {
                        if let Some(c) = v.as_str() {
                            let c = c.trim().to_ascii_lowercase();
                            if !c.is_empty() {
                                search_charset = Some(c);
                            }
                        }
                    }
                    "webView" | "webJs" => dropped_opts.push(k.clone()),
                    _ => {}
                }
            }
        }
        let mut note_parts: Vec<String> = Vec::new();
        if let Some(m) = &search_method {
            note_parts.push(format!("{} 请求（body 模板已保留）", m));
        }
        if let Some(c) = &search_charset {
            note_parts.push(format!("关键词按 {} 编码", c));
        }
        if !dropped_opts.is_empty() {
            note_parts.push(format!("忽略 {} 选项，改为原生 HTTP 请求", dropped_opts.join("/")));
        }
        report.field_mappings.push(FieldMapping {
            field: "searchUrl".into(),
            original: req_str(value, "searchUrl"),
            converted: search_url.clone(),
            status: if note_parts.iter().any(|n| n.contains("忽略")) { "adapted".into() } else { "converted".into() },
            note: if note_parts.is_empty() { "已解析 searchUrl 选项".into() } else { note_parts.join("；") },
        });
    }
    if search_url.contains("{{searchKey}}") {
        // 统一成 key 模板
    }
    let search_rule_val = value.get("ruleSearch").cloned().unwrap_or(Value::Null);
    let list = parse_list_selector(&req_str(&search_rule_val, "bookList"), "ruleSearch.bookList", &mut report);
    let s_name = parse_field_rule(&req_str(&search_rule_val, "name"), "ruleSearch.name", &mut report)
        .unwrap_or_default();
    let s_url = parse_field_rule(&req_str(&search_rule_val, "bookUrl"), "ruleSearch.bookUrl", &mut report)
        .unwrap_or_default();
    let search = SearchRule {
        url: search_url.replace("{{searchKey}}", "{{key}}"),
        method: search_method,
        body: search_body,
        charset: search_charset,
        list,
        name: s_name,
        book_url: s_url,
        author: parse_field_rule(&req_str(&search_rule_val, "author"), "ruleSearch.author", &mut report),
        kind: parse_field_rule(&req_str(&search_rule_val, "kind"), "ruleSearch.kind", &mut report),
        word_count: parse_field_rule(&req_str(&search_rule_val, "wordCount"), "ruleSearch.wordCount", &mut report),
        last_chapter: parse_field_rule(&req_str(&search_rule_val, "lastChapter"), "ruleSearch.lastChapter", &mut report),
        intro: parse_field_rule(&req_str(&search_rule_val, "intro"), "ruleSearch.intro", &mut report),
        cover_url: parse_field_rule(&req_str(&search_rule_val, "coverUrl"), "ruleSearch.coverUrl", &mut report),
    };

    // 详情
    let info_val = value.get("ruleBookInfo").cloned().unwrap_or(Value::Null);
    let book_info = BookInfoRule {
        name: parse_field_rule(&req_str(&info_val, "name"), "ruleBookInfo.name", &mut report),
        author: parse_field_rule(&req_str(&info_val, "author"), "ruleBookInfo.author", &mut report),
        kind: parse_field_rule(&req_str(&info_val, "kind"), "ruleBookInfo.kind", &mut report),
        word_count: parse_field_rule(&req_str(&info_val, "wordCount"), "ruleBookInfo.wordCount", &mut report),
        last_chapter: parse_field_rule(&req_str(&info_val, "lastChapter"), "ruleBookInfo.lastChapter", &mut report),
        intro: parse_field_rule(&req_str(&info_val, "intro"), "ruleBookInfo.intro", &mut report),
        cover_url: parse_field_rule(&req_str(&info_val, "coverUrl"), "ruleBookInfo.coverUrl", &mut report),
        toc_url: parse_field_rule(&req_str(&info_val, "tocUrl"), "ruleBookInfo.tocUrl", &mut report),
    };

    // 目录
    let toc_val = value.get("ruleToc").cloned().unwrap_or(Value::Null);
    let toc_list = parse_list_selector(&req_str(&toc_val, "chapterList"), "ruleToc.chapterList", &mut report);
    let toc_name = parse_field_rule(&req_str(&toc_val, "chapterName"), "ruleToc.chapterName", &mut report)
        .unwrap_or_default();
    let toc_url = parse_field_rule(&req_str(&toc_val, "chapterUrl"), "ruleToc.chapterUrl", &mut report);
    let next_url = parse_field_rule(&req_str(&toc_val, "nextTocUrl"), "ruleToc.nextTocUrl", &mut report);
    let toc = TocRule {
        list: toc_list,
        name: toc_name,
        url: toc_url,
        next_url,
    };

    // 正文
    let content_val = value.get("ruleContent").cloned().unwrap_or(Value::Null);
    let mut content = ContentRule {
        title: parse_field_rule(&req_str(&content_val, "title"), "ruleContent.title", &mut report),
        content: parse_field_rule(&req_str(&content_val, "content"), "ruleContent.content", &mut report)
            .unwrap_or_default(),
    };

    // 其他未支持字段：记录警告
    for key in ["exploreUrl", "ruleExplore"] {
        let v = value.get(key);
        let non_empty = match v {
            Some(Value::String(s)) => !s.trim().is_empty(),
            Some(Value::Object(m)) => !m.is_empty(),
            Some(Value::Array(a)) => !a.is_empty(),
            Some(Value::Null) | None => false,
            _ => true,
        };
        if non_empty {
            report.summary.push(format!("发现页字段 `{}` 已保留在原始书源中，第一版暂不启用发现页", key));
            report.field_mappings.push(FieldMapping {
                field: key.into(),
                original: "（发现页配置）".into(),
                converted: "—".into(),
                status: "ignored".into(),
                note: "第一版暂不启用发现页".into(),
            });
        }
    }
    // 登录：
    // - loginUrl 为 http(s) 地址：可直接在应用内嵌登录窗口打开，用户登录后自动采集 Cookie
    // - loginUrl 为 JS 函数（配合 loginUi 自定义账号密码表单）：依赖 Legado JS 运行时，暂不支持
    let login_raw = req_str(value, "loginUrl");
    let mut login_url: Option<String> = None;
    if !login_raw.is_empty() && login_raw != "/" {
        let trimmed = login_raw.trim();
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            login_url = Some(trimmed.to_string());
            report.summary.push(format!(
                "检测到网页登录地址：{}，导入后可在书源详情页点击「登录」打开登录窗口，登录完成后自动保存 Cookie",
                trimmed
            ));
            report.field_mappings.push(FieldMapping {
                field: "loginUrl".into(),
                original: trimmed.to_string(),
                converted: format!("网页登录地址：{}", trimmed),
                status: "converted".into(),
                note: "由应用内登录窗口完成登录并采集 Cookie".into(),
            });
        } else {
            report.warnings.push(
                "书源的 loginUrl 是 JavaScript 登录脚本（通常配合 loginUi 账号密码表单），book-box 不执行 Legado JS，无法直接使用；若站点支持网页登录，可在书源详情页手动填写登录页地址并点「登录」".into(),
            );
            report.field_mappings.push(FieldMapping {
                field: "loginUrl".into(),
                original: trimmed.chars().take(120).collect::<String>(),
                converted: "—".into(),
                status: "unsupported".into(),
                note: "JS 登录脚本不支持；可改用网页登录地址".into(),
            });
        }
    }
    if !req_str(value, "loginUi").is_empty() {
        report.warnings.push("书源包含 loginUi（Legado 自定义登录表单），book-box 不渲染该表单".into());
    }
    if !req_str(value, "loginCheckJs").is_empty() {
        report.warnings.push("书源包含 loginCheckJs（登录态检测脚本），book-box 不执行".into());
    }
    if !req_str(value, "jsLib").is_empty() {
        report.warnings.push("书源包含 jsLib，第一版规则引擎不执行通用 JavaScript".into());
    }
    for key in ["responseTime", "respondTime", "concurrentRate", "enabledExplore"] {
        if let Some(Value::String(s)) = value.get(key) {
            if !s.trim().is_empty() {
                report.field_mappings.push(FieldMapping {
                    field: key.into(),
                    original: s.clone(),
                    converted: "—".into(),
                    status: "ignored".into(),
                    note: "运行参数由 book-box 设置页统一管理".into(),
                });
            }
        }
    }

    let mut front_guard: Option<FrontGuardConfig> = None;
    let host = url::Url::parse(&base)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
        .unwrap_or_default();
    if host.contains("washai.net") {
        // 书海阁：正文由 FrontGuard 适配接口获取
        content = ContentRule {
            title: Some(FieldRule {
                kind: ExtractKind::Json,
                expr: "data.bookIndex.indexName".into(),
                attr: None,
                regex: None,
                replacement: None,
            }),
            content: FieldRule {
                kind: ExtractKind::Json,
                expr: "data.contentHtml".into(),
                attr: None,
                regex: None,
                replacement: None,
            },
        };
        front_guard = Some(FrontGuardConfig {
            base_url: base.clone(),
            ..Default::default()
        });
        report.summary.push("检测到书海阁（book.washai.net）：已启用内置 FrontGuard 原生适配，正文通过 /book/queryReadPage 接口获取（含浏览器证明与滑块验证码自动处理）".into());
        report.field_mappings.push(FieldMapping {
            field: "ruleContent.content".into(),
            original: req_str(&content_val, "content"),
            converted: "json: data.contentHtml（POST/GET /book/queryReadPage）".into(),
            status: "adapted".into(),
            note: "由 FrontGuard 原生适配替换".into(),
        });
        report.field_mappings.push(FieldMapping {
            field: "ruleContent.title".into(),
            original: req_str(&content_val, "title"),
            converted: "json: data.bookIndex.indexName".into(),
            status: "adapted".into(),
            note: "由 FrontGuard 原生适配替换".into(),
        });
    }

    let source = BookSource {
        format: "book-box/v1".into(),
        id,
        name,
        url: base,
        enabled: value
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
        header: parse_headers(value),
        timeout_ms: None,
        max_retries: None,
        search,
        book_info,
        toc,
        content,
        front_guard,
        login_url,
        cookies: Vec::new(),
    };

    if report.field_mappings.is_empty() {
        report.summary.push("没有需要转换的字段".into());
    }
    if source.search.url.is_empty() {
        report.warnings.push("缺少 searchUrl，搜索将不可用".into());
    }
    if source.search.list.is_empty() {
        report.warnings.push("缺少 ruleSearch.bookList，搜索将不可用".into());
    }
    if source.toc.list.is_empty() {
        report.warnings.push("缺少 ruleToc.chapterList，目录将不可用".into());
    }
    Ok((source, report))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_options_and_parses_rule() {
        let raw = r#"@CSS:h3.classBookTitle > a@href##^/(.*)$##https://book.washai.net/$1,{"webView":true,"webJs":"x()"}"#;
        let (clean, opts) = strip_legado_options(raw);
        assert!(opts.is_some());
        assert_eq!(clean, "@CSS:h3.classBookTitle > a@href##^/(.*)$##https://book.washai.net/$1");
        let mut report = ConversionReport::default();
        let rule = parse_field_rule(raw, "ruleSearch.bookUrl", &mut report).unwrap();
        assert_eq!(rule.kind, ExtractKind::Css);
        assert_eq!(rule.expr, "h3.classBookTitle > a");
        assert_eq!(rule.attr.as_deref(), Some("href"));
        assert_eq!(rule.regex.as_deref(), Some("^/(.*)$"));
        assert_eq!(rule.replacement.as_deref(), Some("https://book.washai.net/$1"));
    }

    #[test]
    fn empty_replacement_is_kept() {
        let mut report = ConversionReport::default();
        let rule = parse_field_rule("@CSS:a@href##$##,{\"webView\":true}", "ruleToc.chapterUrl", &mut report)
            .unwrap();
        assert_eq!(rule.regex.as_deref(), Some("$"));
        assert_eq!(rule.replacement.as_deref(), Some(""));
        assert_eq!(rule.attr.as_deref(), Some("href"));
    }
}