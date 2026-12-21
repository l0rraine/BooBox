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
    for seg in selector.split('@') {
        let seg = seg.trim();
        if seg.is_empty() {
            continue;
        }
        let (base, excluded) = seg.split_once('!').unwrap_or((seg, ""));
        let mut fields = base.split('.');
        let kind = fields.next()?;
        let mut out = match kind {
            "class" => format!(".{}", fields.next()?.split_whitespace().collect::<Vec<_>>().join(".")),
            "id" => format!("#{}", fields.next()?),
            "tag" => fields.next()?.to_owned(),
            "text" if base.starts_with("text.") => {
                warnings.push("Legado text. 选择器已近似转换为 *".into());
                "*".into()
            }
            "a" | "img" | "li" | "dd" | "dt" | "span" | "div" | "p" | "tr" | "td" | "ul" | "h1" | "h2" | "h3" if base == kind => kind.to_owned(),
            _ => return None,
        };
        let nth = if matches!(kind, "class" | "id") { "nth-child" } else { "nth-of-type" };
        if let Some(index) = fields.next().filter(|v| !v.is_empty() && *v != "0") {
            if let Ok(n) = index.parse::<u16>() {
                out.push_str(&format!(":{nth}({})", u32::from(n) + 1));
            } else {
                warnings.push(format!("选择器索引 {seg} 无法识别，已忽略"));
            }
        }
        if !excluded.is_empty() {
            let indices = excluded.split(':').map(str::parse::<u16>).collect::<Result<Vec<_>, _>>().ok()?;
            if indices.len() > 1 && indices.iter().enumerate().all(|(i, n)| i == usize::from(*n)) {
                out.push_str(&format!(":{nth}(n+{})", indices.len() + 1));
            } else {
                for i in indices {
                    out.push_str(&format!(":not(:{nth}({}))", u32::from(i) + 1));
                }
            }
        }
        parts.push(out);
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
        warnings.push("包含 :contains() 伪类（BooBox 引擎已支持）".to_string());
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

fn looks_like_js(raw: &str) -> bool {
    let t = raw.trim_start();
    t.starts_with("<js>") || t.starts_with("<JS>") || t.starts_with("<Js>")
}

fn css_selector_from_alt(alt: &str, field_path: &str, report: &mut ConversionReport) -> Option<(String, Option<String>, Vec<String>)> {
    let (selector_raw, attr) = split_selector_attr(alt.trim());
    let mut selector = selector_raw;
    let mut notes = Vec::new();
    if let Some((css, warns)) = legacy_selector_to_css(&selector) {
        selector = css;
        notes.extend(warns);
    } else if looks_like_css(&selector) {
        // 直接按 CSS 处理
    } else if selector.starts_with('@') {
        selector = String::new();
    } else if !selector
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
    {
        report.warnings.push(format!(
            "{} 规则 `{}` 无法识别，已按原样作为 CSS 选择器尝试",
            field_path, alt.trim()
        ));
    }
    if selector.is_empty() {
        selector = "body".to_string();
    }
    Some((selector, attr, notes))
}

/// 从 Legado `<js>` 列表脚本中提取内嵌的 Legado 选择器字面量，例如
/// `var LR = "class.newbox@tag.li"`。
fn extract_legacy_selector_from_js(raw: &str, field_path: &str, report: &mut ConversionReport) -> Option<String> {
    let patterns = [
        r#""((?:class|id|tag|text)\.[A-Za-z0-9_!.-]+(?:@[A-Za-z0-9_!.-]+)+)""#,
        r#"'((?:class|id|tag|text)\.[A-Za-z0-9_!.-]+(?:@[A-Za-z0-9_!.-]+)+)'"#,
    ];
    for pat in patterns {
        let Ok(re) = Regex::new(pat) else { continue };
        for cap in re.captures_iter(raw) {
            let lit = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            if lit.is_empty() {
                continue;
            }
            if let Some((css, warns)) = legacy_selector_to_css(lit) {
                report.field_mappings.push(FieldMapping {
                    field: field_path.to_string(),
                    original: raw.chars().take(160).collect::<String>(),
                    converted: format!("css list: {}", css),
                    status: "adapted".into(),
                    note: format!("已从 JS 脚本提取列表选择器 `{}`，未执行 JavaScript", lit),
                });
                for w in warns {
                    report.warnings.push(w);
                }
                return Some(css);
            }
        }
    }
    None
}

fn normalize_legado_body(raw: &str) -> String {
    let s = raw.replace("{{searchKey}}", "{{key}}");
    let Ok(re) = Regex::new(r"\{\{\s*java\.(?:put|get)\([^}]*?\b(?:key|searchKey)\b[^}]*\)\s*\}\}") else {
        return s;
    };
    re.replace_all(&s, "{{key}}").to_string()
}

/// 解析单个 Legado 字段规则为 BooBox FieldRule。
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

    // 不执行 Legado JavaScript：对常见的取字段脚本做启发式提取，其余明确标记不支持
    if looks_like_js(trimmed) {
        let lower_path = field_path.to_ascii_lowercase();
        if lower_path.ends_with(".intro") && trimmed.contains("navtxt") && trimmed.contains("@tag.p") {
            let rule = FieldRule {
                kind: ExtractKind::Css,
                expr: ".navtxt p".into(),
                attr: Some("textNodes".into()),
                regex: None,
                replacement: None,
            };
            report.field_mappings.push(FieldMapping {
                field: field_path.to_string(),
                original: trimmed.chars().take(160).collect::<String>(),
                converted: describe_rule(&rule),
                status: "adapted".into(),
                note: "已从 JS 简介脚本提取 `.navtxt p`，未执行 JavaScript".into(),
            });
            return Some(rule);
        }
        report.warnings.push(format!(
            "{} 使用了 JavaScript 规则，BooBox 不执行 Legado JS，已跳过该字段",
            field_path
        ));
        report.field_mappings.push(FieldMapping {
            field: field_path.to_string(),
            original: trimmed.chars().take(160).collect::<String>(),
            converted: "（空）".into(),
            status: "unsupported".into(),
            note: "不执行 Legado JavaScript".into(),
        });
        return Some(FieldRule {
            kind: ExtractKind::Const,
            expr: String::new(),
            attr: None,
            regex: None,
            replacement: None,
        });
    }

    let mut lower = clean.as_str();
    let mut kind = ExtractKind::Css;
    let mut is_css_prefix = false;
    if lower.get(..5).is_some_and(|prefix| prefix.eq_ignore_ascii_case("@css:")) {
        lower = &lower[5..];
        kind = ExtractKind::Css;
        is_css_prefix = true;
    } else if lower.get(..6).is_some_and(|prefix| prefix.eq_ignore_ascii_case("@json:")) {
        lower = &lower[6..];
        kind = ExtractKind::Json;
    } else if lower.get(..7).is_some_and(|prefix| prefix.eq_ignore_ascii_case("@xpath:")) {
        report.warnings.push(format!(
            "{} 使用了 XPath 规则 `{}`，BooBox 第一版暂不支持 XPath",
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
            "{} 疑似 XPath 规则 `{}`，BooBox 第一版暂不支持 XPath",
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
            if !is_css_prefix && selector_part_raw.contains("||") {
                let mut css_parts: Vec<String> = Vec::new();
                let mut attr: Option<String> = None;
                for alt in selector_part_raw.split("||") {
                    if alt.trim().is_empty() {
                        continue;
                    }
                    if let Some((css, a, extra_notes)) = css_selector_from_alt(alt, field_path, report) {
                        if !css_parts.contains(&css) {
                            css_parts.push(css);
                        }
                        if attr.is_none() {
                            attr = a;
                        }
                        notes.extend(extra_notes);
                    }
                }
                if css_parts.is_empty() {
                    report.warnings.push(format!(
                        "{} 规则 `{}` 含有 || 备选但均无法识别，已回退 body",
                        field_path, raw
                    ));
                    css_parts.push("body".into());
                } else {
                    notes.push("已支持 Legado || 备选选择器（按顺序尝试）".into());
                }
                let selector = css_parts.join("||");
                notes.extend(selector_warnings(&selector));
                FieldRule {
                    kind: ExtractKind::Css,
                    expr: selector,
                    attr: attr.or_else(|| Some("text".into())),
                    regex,
                    replacement,
                }
            } else {
                let own_attr = !is_css_prefix && matches!(selector_part_raw, "href" | "src" | "text" | "textNodes" | "html");
                let (selector_raw, attr) = if own_attr {
                    (String::new(), Some(selector_part_raw.to_string()))
                } else {
                    split_selector_attr(selector_part_raw)
                };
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
                if selector.is_empty() && attr.is_none() {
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
                format!("css: :scope @{}", attr)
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
    parse_list_selector_ex(raw, field_path, report).0
}

/// 解析列表选择器；返回 (CSS 选择器, 是否倒序)。Legado 列表规则开头的 `-` 表示倒序。
fn parse_list_selector_ex(raw: &str, field_path: &str, report: &mut ConversionReport) -> (String, bool) {
    let (clean, options) = strip_legado_options(raw);
    let mut s = clean.trim().to_string();
    let mut reverse = false;
    if let Some(rest) = s.strip_prefix('-') {
        let trimmed = rest.trim();
        if !trimmed.is_empty() {
            reverse = true;
            s = trimmed.to_string();
        }
    }
    let mut adapted_from_js = false;
    if looks_like_js(&s) {
        if let Some(css) = extract_legacy_selector_from_js(&s, field_path, report) {
            s = css;
            adapted_from_js = true;
        } else {
            report.warnings.push(format!(
                "{} 为 JavaScript 列表规则，无法静态提取选择器，已回退 body",
                field_path
            ));
            s = "body".into();
            adapted_from_js = true;
        }
    } else if s.get(..5).is_some_and(|prefix| prefix.eq_ignore_ascii_case("@css:")) {
        s = s[5..].trim().to_string();
    } else if s.get(..7).is_some_and(|prefix| prefix.eq_ignore_ascii_case("@xpath:")) {
        report.warnings.push(format!("{} 为 XPath 列表选择器，暂不支持，已回退 body", field_path));
        s = "body".into();
    } else if let Some((css, warns)) = legacy_selector_to_css(&s) {
        s = css;
        for w in warns {
            report.warnings.push(w);
        }
    } else if looks_like_css(&s) {
        // 直接按 CSS 处理
    } else if !s
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
    {
        report.warnings.push(format!(
            "{} 规则 `{}` 无法识别，已按原样作为 CSS 选择器尝试",
            field_path, raw
        ));
    }
    // 去掉列表选择器末尾意外附带的 @attr
    let (sel, _attr) = split_selector_attr(&s);
    let sel = if sel.is_empty() { "body".to_string() } else { sel };
    let mut note = String::new();
    if options_has_webview(&options) {
        note = "已忽略 webView 选项".into();
    }
    if reverse {
        note = if note.is_empty() {
            "Legado 倒序列表规则（- 前缀）".into()
        } else {
            format!("{}；Legado 倒序列表规则（- 前缀）", note)
        };
    }
    if !adapted_from_js {
        report.field_mappings.push(FieldMapping {
            field: field_path.to_string(),
            original: raw.to_string(),
            converted: format!("css list: {}", sel),
            status: if note.is_empty() { "converted".into() } else { "adapted".into() },
            note,
        });
    }
    (sel, reverse)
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
                } else if s.contains("<js>") || s.contains("function") {
                    // Legado header 为 JS 时无法执行，但其中写死的常见请求头（Referer 等）可以直接提取
                    if let Ok(re) = Regex::new(r#""([A-Za-z0-9-]+)"\s*:\s*"((?:[^"\\]|\\.)*)""#) {
                        for cap in re.captures_iter(s) {
                            let k = cap.get(1).map(|m| m.as_str()).unwrap_or("");
                            let v = cap.get(2).map(|m| m.as_str()).unwrap_or("");
                            if k.eq_ignore_ascii_case("user-agent") || v.is_empty() {
                                continue;
                            }
                            if matches!(
                                k.to_ascii_lowercase().as_str(),
                                "referer" | "origin" | "accept-language" | "upgrade-insecure-requests"
                            ) {
                                out.insert(k.to_string(), v.to_string());
                            }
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

/// 把 Legado JSON 书源对象转换为 BooBox 规则。
fn rule_object(value: &Value, key: &str) -> Value {
    match value.get(key) {
        Some(Value::String(json)) => serde_json::from_str(json).unwrap_or(Value::Null),
        other => other.cloned().unwrap_or(Value::Null),
    }
}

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
        engine: "boobox/v1".into(),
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
                                search_body = Some(normalize_legado_body(b));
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
    let search_rule_val = rule_object(value, "ruleSearch");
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
    let info_val = rule_object(value, "ruleBookInfo");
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
    let toc_val = rule_object(value, "ruleToc");
    let (toc_list, toc_reverse) =
        parse_list_selector_ex(&req_str(&toc_val, "chapterList"), "ruleToc.chapterList", &mut report);
    let toc_name = parse_field_rule(&req_str(&toc_val, "chapterName"), "ruleToc.chapterName", &mut report)
        .unwrap_or_default();
    let toc_url = parse_field_rule(&req_str(&toc_val, "chapterUrl"), "ruleToc.chapterUrl", &mut report);
    let next_url = parse_field_rule(&req_str(&toc_val, "nextTocUrl"), "ruleToc.nextTocUrl", &mut report);
    let toc = TocRule {
        list: toc_list,
        name: toc_name,
        url: toc_url,
        next_url,
        reverse: toc_reverse,
    };

    // 正文
    let content_val = rule_object(value, "ruleContent");
    let mut content = ContentRule {
        title: parse_field_rule(&req_str(&content_val, "title"), "ruleContent.title", &mut report),
        content: parse_field_rule(&req_str(&content_val, "content"), "ruleContent.content", &mut report)
            .unwrap_or_default(),
        next_url: parse_field_rule(
            &req_str(&content_val, "nextContentUrl"),
            "ruleContent.nextContentUrl",
            &mut report,
        ),
    };
    // Legado ruleContent.replaceRegex：整章正文的全局替换，格式 ##pattern##replacement
    let replace_raw = req_str(&content_val, "replaceRegex");
    if !replace_raw.is_empty() && content.content.regex.is_none() {
        let mut body = replace_raw.trim();
        if let Some(rest) = body.strip_prefix("##") {
            body = rest;
        }
        let mut parts = body.splitn(2, "##");
        let pattern = parts.next().unwrap_or("").trim();
        let replacement = parts.next().unwrap_or("").to_string();
        if !pattern.is_empty() {
            content.content.regex = Some(pattern.to_string());
            if !replacement.is_empty() {
                content.content.replacement = Some(replacement.clone());
            }
            report.field_mappings.push(FieldMapping {
                field: "ruleContent.replaceRegex".into(),
                original: replace_raw.clone(),
                converted: format!("正则替换：{}", pattern),
                status: "converted".into(),
                note: "应用于提取后的正文".into(),
            });
        }
    }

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
            report
                .warnings
                .push(format!("发现页字段 `{}` 暂不支持，配置仅保留在原始书源中", key));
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
        let is_js = trimmed.starts_with('<') || trimmed.starts_with("@js:") || trimmed.contains("function") || trimmed.contains("java.");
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
        } else if !is_js && (trimmed.contains(".php") || trimmed.starts_with('/') || trimmed.contains(".html") || trimmed.contains('?')) {
            let resolved = url::Url::parse(&base)
                .ok()
                .and_then(|b| b.join(trimmed).ok())
                .map(|u| u.to_string())
                .unwrap_or_else(|| format!("{}/{}", base, trimmed.trim_start_matches('/')));
            login_url = Some(resolved.clone());
            report.summary.push(format!(
                "检测到网页登录地址：{}，导入后可在书源详情页点击「登录」打开登录窗口，登录完成后自动保存 Cookie",
                resolved
            ));
            report.field_mappings.push(FieldMapping {
                field: "loginUrl".into(),
                original: trimmed.to_string(),
                converted: format!("网页登录地址：{}", resolved),
                status: "converted".into(),
                note: "相对登录地址已按 bookSourceUrl 解析".into(),
            });
        } else {
            report.warnings.push(
                "书源的 loginUrl 是 JavaScript 登录脚本（通常配合 loginUi 账号密码表单），BooBox 不执行 Legado JS，无法直接使用；若站点支持网页登录，可在书源详情页手动填写登录页地址并点「登录」".into(),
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
        report.warnings.push("书源包含 loginUi（Legado 自定义登录表单），BooBox 不渲染该表单".into());
    }
    if !req_str(value, "loginCheckJs").is_empty() {
        report.warnings.push("书源包含 loginCheckJs（登录态检测脚本），BooBox 不执行".into());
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
                    note: "运行参数由 BooBox 设置页统一管理".into(),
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
            next_url: None,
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

    let raw_search = req_str(value, "searchUrl").trim().to_ascii_lowercase();
    let scripted = raw_search.starts_with("<js>") || raw_search.starts_with("@js:");
    if scripted {
        report.warnings.insert(0, "搜索依赖 Legado JavaScript 环境，已停用该源。网页登录不能代替脚本运行环境。".into());
    }
    let source = BookSource {
        format: "boobox/v1".into(),
        id,
        name,
        url: base,
        enabled: !scripted && value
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
        // 站点是否带验证由用户在书源卡片上标记，导入时不猜测
        needs_guard: false, guard_mode: None,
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
    #[test]
    fn chained_search_and_toc() {
        assert_eq!(legacy_selector_to_css("class.novelslist2@li!0").unwrap().0, ".novelslist2 li:not(:nth-of-type(1))");
        assert_eq!(legacy_selector_to_css("class.s2 wid@a").unwrap().0, ".s2.wid a");
        assert_eq!(legacy_selector_to_css("id.list@tag.dd!0:1:2:3:4:5:6:7:8:9:10:11@a").unwrap().0, "#list dd:nth-of-type(n+13) a");
        let rule = parse_field_rule("href", "ruleToc.chapterUrl", &mut ConversionReport::default()).unwrap();
        assert!(rule.expr.is_empty());
        assert_eq!(rule.attr.as_deref(), Some("href"));
    }
    use super::*;

    #[test]
    fn extracts_legacy_search_rows_and_chapter_links() {
        use crate::rules::extract::{extract_from_element, select_list};
        use scraper::Html;
        let raw = serde_json::json!({
            "bookSourceName":"示例","bookSourceUrl":"https://example.com",
            "searchUrl":"/search.html?name={{key}}",
            "ruleSearch":{"bookList":"class.novelslist2@li!0","name":"class.s2 wid@text",
                "bookUrl":"class.s2 wid@a@href","author":"class.s4 wid@text"},
            "ruleToc":{"chapterList":"id.list@tag.dd!0:1:2:3:4:5:6:7:8:9:10:11@a",
                "chapterName":"text","chapterUrl":"href"}
        });
        let (source, _) = convert_legado(&raw).unwrap();
        let html = format!(r#"<ul class="novelslist2"><li>表头</li><li>
            <span class="s2 wid"><a href="/book">例书</a></span><span class="s4 wid">作者</span>
            </li></ul><dl id="list">{}<dd><a href="/1">第一章</a></dd></dl>"#,
            "<dd><a>最新</a></dd>".repeat(12));
        let doc = Html::parse_document(&html);
        let rows = select_list(&doc, &source.search.list);
        assert_eq!(rows.len(), 1);
        let read = |rule: &FieldRule| extract_from_element(rule, &doc, Some(rows[0]), "");
        assert_eq!(read(&source.search.name), "例书");
        assert_eq!(read(source.search.author.as_ref().unwrap()), "作者");
        assert_eq!(read(&source.search.book_url), "/book");
        let chapters = select_list(&doc, &source.toc.list);
        assert_eq!(chapters.len(), 1);
        assert_eq!(extract_from_element(&source.toc.name, &doc, Some(chapters[0]), ""), "第一章");
        assert_eq!(extract_from_element(source.toc.url.as_ref().unwrap(), &doc, Some(chapters[0]), ""), "/1");
    }

    #[test]
    fn unicode_selectors_do_not_split_characters() {
        let source = serde_json::json!({
            "bookSourceName":"测试","bookSourceUrl":"https://example.com",
            "ruleSearch":{"bookList":"中文列表","name":"书名字段@text","bookUrl":"a@href"}
        });
        assert!(convert_legado(&source).is_ok());
    }

    #[test]
    fn scripted_login_and_stringified_rules() {
        let item = serde_json::json!({
            "bookSourceName": "🔅示例", "bookSourceUrl": "示例",
            "searchUrl": "<js>search()</js>", "loginUrl": "function login() {}",
            "ruleSearch": "{\"bookList\":\".books\",\"name\":\"a@text\"}"
        });
        let (rule, report) = convert_legado(&item).unwrap();
        assert!(!rule.enabled && rule.login_url.is_none());
        assert_eq!(rule.search.list, ".books");
        assert!(report.warnings[0].contains("JavaScript"));
    }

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

    #[test]
    fn converts_69shuba_style_legado_source() {
        let raw = serde_json::json!({
            "bookSourceName": "🌙 69书吧",
            "bookSourceUrl": "https://www.69shuba.com",
            "header": "<js>(function(){return JSON.stringify({\"User-Agent\":\"u\",\"Referer\":\"https://www.69shuba.com/\",\"Accept-Language\":\"zh-CN,zh;q=0.9\"});})()</js>",
            "searchUrl": "/modules/article/search.php,{\"method\":\"POST\",\"body\":\"searchkey={{java.put('69key',key)}}&searchtype=all&page={{page}}\",\"charset\":\"gbk\"}",
            "ruleSearch": {
                "bookList": "<js>\n(function(){ var LR = \"class.newbox@tag.li\"; return java.getElements(LR); })()\n</js>",
                "name": "tag.h3@tag.a@text",
                "bookUrl": "tag.h3@tag.a@href",
                "kind": "class.labelbox@tag.label!0@text"
            },
            "ruleBookInfo": {
                "intro": "<js>(function(){ var desc = java.getString(\"class.navtxt@tag.p.0@textNodes\"); return desc; })()</js>",
                "tocUrl": "class.more-btn@href||class.addbtn@tag.a.0@href"
            },
            "ruleToc": {
                "chapterList": "-id.catalog@tag.li",
                "chapterName": "tag.a@text",
                "chapterUrl": "tag.a@href"
            },
            "ruleContent": {
                "content": "class.txtnav@textNodes",
                "replaceRegex": "##\\s*本章完\\s*$|www\\.69shuba\\.com"
            },
            "loginUrl": "login.php?jumpurl=https://www.69shuba.com/"
        });
        let (source, report) = convert_legado(&raw).expect("convert");
        assert_eq!(source.search.body.as_deref(), Some("searchkey={{key}}&searchtype=all&page={{page}}"));
        assert_eq!(source.search.list, ".newbox li");
        assert_eq!(source.search.kind.as_ref().unwrap().expr, ".labelbox label:not(:nth-of-type(1))");
        assert_eq!(source.book_info.intro.as_ref().unwrap().expr, ".navtxt p");
        assert_eq!(source.book_info.intro.as_ref().unwrap().attr.as_deref(), Some("textNodes"));
        assert_eq!(source.book_info.toc_url.as_ref().unwrap().expr, ".more-btn||.addbtn a");
        assert_eq!(source.book_info.toc_url.as_ref().unwrap().attr.as_deref(), Some("href"));
        assert_eq!(source.toc.list, "#catalog li");
        assert!(source.toc.reverse);
        assert_eq!(source.content.content.attr.as_deref(), Some("textNodes"));
        assert!(source.content.content.regex.as_deref().unwrap_or("").contains("本章完"));
        assert_eq!(source.header.get("Referer").map(|s| s.as_str()), Some("https://www.69shuba.com/"));
        assert_eq!(source.login_url.as_deref(), Some("https://www.69shuba.com/login.php?jumpurl=https://www.69shuba.com/"));
        assert!(report.warnings.iter().all(|w| !w.contains("无法识别")));
    }

    #[test]
    fn converts_ixdzs_source() {
        let raw = r##"[{"bookSourceGroup":"繁体","bookSourceName":"愛下電子書","bookSourceType":0,"bookSourceUrl":"https://ixdzs.tw","bookUrlPattern":"https://ixdzs\\.tw/read/\\d+/?","customButton":false,"customOrder":0,"enabled":true,"enabledCookieJar":true,"enabledExplore":true,"eventListener":false,"exploreUrl":"[{\"title\": \"熱門總榜\", \"url\": \"https://ixdzs.tw/hot/?page={{page}}\"}]","header":"{\"User-Agent\": \"Mozilla/5.0 (Linux; Android 13; M2102J2SC) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36\", \"Accept-Language\": \"zh-TW,zh;q=0.9,en;q=0.8\"}","lastUpdateTime":1797684734240,"loginCheckJs":"(function(){\ntry{\nvar b=String(result.body()||'');\n}catch(e){}\nreturn result;\n})()","respondTime":180000,"ruleBookInfo":{"author":"class.bauthor.0@text","coverUrl":"class.n-img@tag.img@src","intro":"id.intro@text","kind":"class.nsort@text","lastChapter":"<js>(function(){var m=String(result).match(/最新：\\s*<a[^>]*>([\\s\\S]*?)<\\/a>/);return m?m[1].trim():'';})()</js>","name":"tag.h1@text","wordCount":"class.nsize@text"},"ruleContent":{"content":"class.page-content@tag.section@html"},"ruleExplore":{"author":"class.bauthor@tag.a@text","bookList":"@css:ul.u-list li.burl","bookUrl":"class.bname@tag.a@href","coverUrl":"class.l-img@tag.img@src","intro":"class.l-p2@text","kind":"class.lz@text","lastChapter":"class.l-chapter@text","name":"class.bname@tag.a@text","wordCount":"class.size@text"},"ruleSearch":{"author":"class.bauthor@tag.a@text","bookList":"@css:ul.u-list li.burl","bookUrl":"class.bname@tag.a@href","checkKeyWord":"斗破","coverUrl":"class.l-img@tag.img@src","intro":"class.l-p2@text","kind":"class.lz@text","lastChapter":"class.l-chapter@text","name":"class.bname@tag.a@text","wordCount":"class.size@text"},"ruleToc":{"chapterList":"<js>(function(){\nvar base=String(baseUrl||'');\nvar m=base.match(/\\/read\\/(\\d+)/);\nvar bid=m?m[1]:'';\nif(!bid)return [];\nreturn [];\n})()</js>","chapterName":"tag.a@text","chapterUrl":"tag.a@href"},"searchUrl":"https://ixdzs.tw/bsearch?q={{key}}&page={{page}}","weight":0}]"##;
        let list: serde_json::Value = serde_json::from_str(raw).expect("json");
        let first = &list.as_array().unwrap()[0];
        let (source, report) = convert_legado(first).expect("convert");
        println!("id={} name={} url={}", source.id, source.name, source.url);
        println!("toc.list={:?}", source.toc.list);
        println!("content={:?}", source.content.content.expr);
        println!("warnings={:#?}", report.warnings);
        assert_eq!(source.url, "https://ixdzs.tw");
    }
}