use crate::models::*;
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};

fn chapter_render(
    toc: &Value,
    content: &Value,
    report: &mut ConversionReport,
) -> Option<RenderOptions> {
    if let Some(config) = content.get("render").filter(|v| !v.is_null()) {
        return serde_json::from_value(config.clone())
            .map_err(|_| {
                report
                    .warnings
                    .push("ruleContent.render 格式错误，未启用动态渲染".into());
            })
            .ok();
    }
    let (_, chapter) = strip_legado_options(&req_str(toc, "chapterUrl"));
    let (_, body) = strip_legado_options(&req_str(content, "content"));
    let mut enabled = false;
    for opt in [Some(content), chapter.as_ref(), body.as_ref()]
        .into_iter()
        .flatten()
    {
        enabled |= opt["webView"] == true || opt["webView"] == "true";
        if opt.get("webJs").is_some() {
            report
                .warnings
                .push("正文 webJs 不执行，请使用 render.waitFor 等声明式选项".into());
        }
    }
    enabled.then(RenderOptions::webview)
}

// Restrict interpolation to literal predicates. The extraction layer supports
// :contains() only as the last filter of the complete selector.
fn xpath_element(step: &str, final_element: bool) -> Option<String> {
    use std::sync::LazyLock;
    static CONTAINS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"^contains\(\s*(@class|text\(\))\s*,\s*(?:'([^'\\]+)'|"([^"\\]+)")\s*\)$"#).unwrap()
    });
    let name = step.split('[').next()?;
    if name != "*" && (name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')) {
        return None;
    }
    let mut css = name.to_owned();
    let mut text = None;
    for block in step.split('[').skip(1) {
        for condition in block.strip_suffix(']')?.split(" and ") {
            let condition = condition.trim();
            if let Some(attr) = condition.strip_prefix('@') {
                css.push_str(&format!("[{attr}]"));
            } else if let Some(caps) = CONTAINS.captures(condition) {
                let value = caps.get(2).or_else(|| caps.get(3))?.as_str();
                if value.contains(['"', '\'', '(', ')', '\n', '\r', ']']) { return None; }
                if &caps[1] == "@class" {
                    css.push_str(&format!(r#"[class*="{value}"]"#));
                } else if final_element && text.is_none() {
                    text = Some(format!(":contains({value})"));
                } else {
                    return None;
                }
            } else if let Ok(index) = condition.parse::<usize>() {
                // A single field takes the first match anyway. Avoid applying
                // nth-child to a class predicate with unrelated preceding nodes.
                if css != name || name == "*" {
                    if !final_element || index != 1 { return None; }
                } else if index > 0 {
                    css.push_str(&format!(":nth-of-type({index})"));
                } else { return None; }
            } else if !condition.is_empty() && condition.chars().all(|c| c.is_ascii_alphabetic()) {
                css.push_str(&format!(":has(> {condition})"));
            } else {
                return None;
            }
        }
    }
    scraper::Selector::parse(&css).ok()?;
    if let Some(t) = text { css.push_str(&t); }
    Some(css)
}

// Translate only simple element steps and literal attribute predicates.
fn simple_xpath(raw: &str, field: bool) -> Option<String> {
    let path = if raw
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("@xpath:"))
    {
        &raw[7..]
    } else {
        raw
    };
    let path = path.strip_prefix('.').unwrap_or(path);
    let path = path.strip_prefix("//").or_else(|| {
        // Legado permits row-relative /a/... fields. Keep literal URLs untouched.
        if path.ends_with("/text()") || path.contains("/@") { path.strip_prefix('/') } else { None }
    })?;
    let (path, cleanup) = path.split_once("##").unwrap_or((path, ""));
    let mut result = String::from("@css:");
    let mut sep = "";
    let mut steps = path.split('/').peekable();
    while let Some(step) = steps.next() {
        if step.is_empty() {
            sep = " ";
            continue;
        }
        if steps.peek().is_none() && (step == "text()" || step.starts_with('@')) {
            result.push_str(if step == "text()" { "@text" } else { step });
            break;
        }
        let mut rest = steps.clone().skip_while(|s| s.is_empty());
        let final_element = rest.next().map_or(true, |p| p == "text()" || p.starts_with('@'));
        let css = xpath_element(step, field && final_element)?;
        result.push_str(sep);
        result.push_str(&css);
        sep = " > ";
    }
    if !cleanup.is_empty() {
        result.push_str("##");
        result.push_str(cleanup);
    }
    Some(result)
}

/// 去掉 Legado URL / 规则末尾的 `,{...}` 选项（webView、webJs 等）。
pub fn strip_legado_options(raw: &str) -> (String, Option<Value>) {
    let text = raw.trim();
    // 从右往左找 `,{`，尝试把后续内容解析为 JSON 对象
    let bytes = text.as_bytes();
    let mut positions = Vec::new();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b',' && text[i+1..].trim_start().starts_with('{') {
            positions.push(i);
        }
        i += 1;
    }
    for pos in positions.into_iter().rev() {
        let candidate = &text[pos + 1..];
        // Some exported URL options use single quotes. Never evaluate an object as JS.
        if let Ok(value) = serde_json::from_str::<Value>(candidate).or_else(|error| {
            if candidate.contains('"') || !candidate.contains('\'') { return Err(error); }
            serde_json::from_str(&candidate.replace('\'', "\""))
        }) {
            if value.is_object() {
                return (text[..pos].trim().to_string(), Some(value));
            }
        }
    }
    (text.to_string(), None)
}

/// 请求用的干净地址：去掉旧导入遗留的 `,{"webView":...}` 选项尾巴。
pub fn clean_request_url(raw: &str) -> String {
    strip_legado_options(raw).0
}

/// 阅读器内部书址。外部链接、旧版 ZIP 导入仍只接受 HTTP(S)。
pub async fn reader_book_url(raw: String, consent: &super::consent::Consent) -> Result<String, String> {
    if super::local_data::is_local_data(&raw) {
        let header = raw.trim().split(',').next().unwrap_or_default();
        if header.eq_ignore_ascii_case("data:catalogUrl;base64") || header.eq_ignore_ascii_case("data:contentUrl;base64") {
            return Err("目录或正文章节地址不能用作书籍地址".into());
        }
        return super::local_data::storage_url(raw, consent, "此书").await;
    }
    let url = clean_request_url(&raw);
    if !is_http_book_url(&url) {
        return Err("该书源地址不受支持".into());
    }
    Ok(url)
}

pub fn is_http_book_url(url: &str) -> bool {
    let u = url.trim();
    let rest = if u.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("http://")) {
        u.get(7..)
    } else if u.get(..8).is_some_and(|s| s.eq_ignore_ascii_case("https://")) {
        u.get(8..)
    } else {
        None
    };
    rest.is_some_and(|r| !r.trim().is_empty())
}

fn options_has_webview(options: &Option<Value>) -> bool {
    options
        .as_ref()
        .and_then(|v| v.as_object())
        .map(|o| o.contains_key("webView") || o.contains_key("webJs"))
        .unwrap_or(false)
}

fn webview_enabled(options: &Option<Value>) -> bool {
    options
        .as_ref()
        .and_then(|v| v.get("webView"))
        .is_some_and(|v| v.as_bool() == Some(true) || v.as_str() == Some("true"))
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
        let indexed = base.strip_suffix(']').and_then(|v| v.rsplit_once('['))
            .or_else(|| base.rsplit_once('.'))
            .and_then(|(name, i)| Some((name, i.parse::<i32>().ok()?)))
            .filter(|(name, _)| !name.is_empty() && !matches!(*name, "class" | "tag" | "id" | "text"));
        let name = indexed.map_or(base, |(name, _)| name);
        let mut out = if let Some(class) = name.strip_prefix("class.") {
            format!(".{}", class.split_whitespace().collect::<Vec<_>>().join("."))
        } else if let Some(id) = name.strip_prefix("id.") {
            format!("#{id}")
        } else if let Some(tag) = name.strip_prefix("tag.") {
            tag.to_owned()
        } else if name.starts_with("text.") {
            warnings.push("Legado text. 选择器已近似转换为 *".into());
            "*".into()
        } else if scraper::Selector::parse(name).is_ok() {
            if !parts.is_empty() && matches!(name, "text" | "href" | "src" | "html" | "textNodes") {
                break;
            }
            name.to_owned()
        } else {
            return None;
        };
        let nth = if out.starts_with(['.', '#']) && !out.contains(' ') { "nth-child" } else { "nth-of-type" };
        if let Some((_, index)) = indexed {
            if !excluded.is_empty() { return None; }
            out.push_str(&format!(":eq({index})"));
        }
        if !excluded.is_empty() {
            let indices = excluded.split(':').map(str::parse::<i32>).collect::<Result<Vec<_>, _>>().ok()?;
            if indices.len() > 1 && indices.iter().enumerate().all(|(i, n)| i as i32 == *n) {
                out.push_str(&format!(":{nth}(n+{})", indices.len() + 1));
            } else {
                for i in indices {
                    if i < 0 {
                        let last = if nth == "nth-child" { "nth-last-child" } else { "nth-last-of-type" };
                        out.push_str(&format!(":not(:{last}({}))", i.unsigned_abs()));
                    } else {
                        out.push_str(&format!(":not(:{nth}({}))", i as u32 + 1));
                    }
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
    t.get(..4).is_some_and(|s| s.eq_ignore_ascii_case("@js:")) || t.starts_with("<js>") || t.starts_with("<JS>") || t.starts_with("<Js>")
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

// Split only at the outer level. Filters, templates and quoted attributes can contain operators.
pub(super) fn field_parts<'a>(input: &'a str, op: &str) -> Vec<&'a str> {
    let mut result = Vec::new();
    let mut start = 0;
    let mut depth = 0usize;
    let mut quote = None;
    let mut escaped = false;
    for (i, ch) in input.char_indices() {
        if i < start { continue; }
        if escaped { escaped = false; continue; }
        if ch == '\\' { escaped = true; continue; }
        if quote.is_some() {
            if quote == Some(ch) { quote = None; }
            continue;
        }
        match ch {
            '"' | '\'' | '\u{60}' => quote = Some(ch),
            '[' | '(' | '{' => depth += 1,
            ']' | ')' | '}' => depth = depth.saturating_sub(1),
            _ if depth == 0 && input[i..].starts_with(op) => {
                result.push(input[start..i].trim());
                start = i + op.len();
            }
            _ => {}
        }
    }
    result.push(input[start..].trim());
    result
}

/// 解析单个 Legado 字段规则为 BooBox FieldRule。
pub fn parse_field_rule(raw: &str, field_path: &str, report: &mut ConversionReport) -> Option<FieldRule> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (clean, options) = strip_legado_options(trimmed);
    let mut notes: Vec<String> = Vec::new();
    if matches!(
        field_path,
        "ruleToc.chapterUrl"
            | "ruleContent.content"
            | "ruleBookInfo.tocUrl"
            | "ruleToc.nextTocUrl"
            | "searchUrl"
            | "ruleSearch.bookUrl"
    ) && options_has_webview(&options)
    {
        notes.push("webView 由阶段渲染配置处理，不执行 webJs".into());
    } else if options_has_webview(&options) {
        notes.push("已忽略 webView/webJs 选项（由原生 HTTP 引擎处理）".to_string());
    }

    // 导入只生成计划，不运行脚本。已识别的静态适配优先。
    if looks_like_js(&clean) {
        let lower_path = field_path.to_ascii_lowercase();
        if lower_path.ends_with(".intro") && trimmed.contains("navtxt") && trimmed.contains("@tag.p") {
            let rule = FieldRule {
                parts: Vec::new(),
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
            "{} 使用了 JavaScript 规则，需要运行时验证接口兼容性",
            field_path
        ));
        report.field_mappings.push(FieldMapping {
            field: field_path.to_string(),
            original: trimmed.chars().take(160).collect::<String>(),
            converted: "（空）".into(),
            status: "unsupported".into(),
            note: "由独立 JS 运行时处理".into(),
        });
        return Some(FieldRule {
            parts: Vec::new(),
            kind: ExtractKind::Const,
            expr: String::new(),
            attr: None,
            regex: None,
            replacement: None,
        });
    }

    for (op, kind, limit) in [
        ("||", ExtractKind::Fallback, 12),
        ("&&", ExtractKind::Concat, 32),
        ("%%", ExtractKind::Interleave, 32),
    ] {
        if !clean.contains(op) { continue; }
        let branches = field_parts(&clean, op);
        if branches.len() == 1 { continue; }
        let mut branch_report = ConversionReport::default();
        let mut parts = Vec::new();
        if branches.len() <= limit {
            for branch in &branches {
                if looks_like_js(branch) { break; }
                let Some(part) = parse_field_rule(branch, field_path, &mut branch_report) else { break; };
                if part.kind == ExtractKind::Const && part.expr.is_empty() { break; }
                parts.push(part);
            }
        }
        report.warnings.extend(branch_report.warnings);
        if parts.len() != branches.len() {
            report.warnings.push(format!("{field_path} 组合字段 {op} 分支无效或超过 {limit} 项，未做部分转换"));
            report.field_mappings.push(FieldMapping {
                field: field_path.into(), original: raw.into(), converted: String::new(),
                status: "unsupported".into(), note: "组合字段无法完整转换".into(),
            });
            return None;
        }
        let field = FieldRule { kind, parts, expr: String::new(), attr: None, regex: None, replacement: None };
        report.field_mappings.push(FieldMapping {
            field: field_path.into(), original: raw.into(), converted: describe_rule(&field),
            status: "converted".into(), note: format!("组合字段 {op}，按分支分别提取和清洗"),
        });
        return Some(field);
    }
    let mut lower = clean.as_str();
    let xpath;
    if let Some(mapped) = simple_xpath(lower, true) {
        xpath = mapped;
        lower = &xpath;
        notes.push("基础 XPath 已转换为 CSS".into());
    }
    if let Some((prefix, _)) = lower.split_once("@js:").or_else(||lower.split_once("<js>")) {
        report.warnings.push(format!("{field_path} 的提取结果将交给 JS 处理"));
        lower = prefix.trim();
    }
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
            parts: Vec::new(),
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
            parts: Vec::new(),
            kind: ExtractKind::Const,
            expr: String::new(),
            attr: None,
            regex: None,
            replacement: None,
        });
    } else if lower.starts_with("$.") || lower.starts_with("$[") || lower.starts_with("json:") {
        if let Some(rest) = lower.strip_prefix("json:") {
            lower = rest;
        }
        kind = ExtractKind::Json;
    }

    // 拆分 ##regex##replacement
    // Keep cleanup operators inside {{...}} attached to their own field.
    let mut rest = lower;
    while let Some((prefix, tail)) = rest.split_once("{{") {
        if prefix.contains("##") { break; }
        let Some((_, after)) = tail.split_once("}}") else { break; };
        rest = after;
    }
    let boundary = rest.find("##").map(|i| lower.len() - rest.len() + i).unwrap_or(lower.len());
    let segments: Vec<&str> = std::iter::once(&lower[..boundary])
        .chain(lower[boundary..].strip_prefix("##").into_iter().flat_map(|s| s.split("##"))).collect();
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

    if selector_part_raw.contains("{{") {
        if super::template::expand(selector_part_raw, None, "", true).is_some()
            && !options.as_ref().is_some_and(|v| v.get("body").is_some() || v.get("method").and_then(Value::as_str).is_some_and(|m| !m.eq_ignore_ascii_case("GET"))) {
            kind = ExtractKind::Template;
        } else {
            report.warnings.push(format!("{field_path} 含有不支持的模板表达式或请求参数"));
            return None;
        }
    }
    let field = match kind {
        ExtractKind::Template => FieldRule {
            parts: Vec::new(),
            kind, expr: selector_part_raw.to_owned(), attr: None, regex, replacement,
        },
        ExtractKind::Json => {
            let mut expr = selector_part_raw.to_string();
            if let Some(rest) = expr.strip_prefix("$.") {
                expr = rest.to_string();
            }
            if expr.is_empty() {
                return None;
            }
            FieldRule {
                parts: Vec::new(),
                kind: ExtractKind::Json,
                expr,
                attr: None,
                regex,
                replacement,
            }
        }
        _ => {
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
                parts: Vec::new(),
                kind: ExtractKind::Css,
                expr: selector,
                attr: attr.or_else(|| Some("text".into())),
                regex,
                replacement,
            }
        }
    };

    if field.kind == ExtractKind::Css && !field.expr.is_empty() && !field.expr.contains(":contains(")
        && !crate::rules::extract::valid_selector(&field.expr) {
        report.warnings.push(format!("{field_path} 含有无法解析的 CSS，需核对原规则"));
    }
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
        ExtractKind::Template => format!("template: {}", rule.expr),
        ExtractKind::Json => format!("json: {}", rule.expr),
        ExtractKind::Const => format!("const: {}", rule.expr),
        ExtractKind::Regex => format!("regex: {}", rule.expr),
        ExtractKind::Concat | ExtractKind::Interleave | ExtractKind::Fallback => {
            let sep = match rule.kind {
                ExtractKind::Concat => " && ",
                ExtractKind::Interleave => " %% ",
                _ => " || ",
            };
            rule.parts.iter().map(describe_rule).collect::<Vec<_>>().join(sep)
        }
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

pub(super) fn parse_list_selector(raw: &str, field_path: &str, report: &mut ConversionReport) -> String {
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
    if let Some(rest) = s.strip_prefix('+') { s = rest.trim().to_string(); }
    if !looks_like_js(&s) {
        if let Some((base,_))=s.split_once("@js:").or_else(||s.split_once("<js>")) {
            report.warnings.push(format!("{field_path} 的列表脚本需检测确认"));
            s=base.trim().to_owned();
        }
    }
    if s.contains("||") && !looks_like_js(&s) {
        let items = s.split("||").map(str::trim).filter(|v|!v.is_empty())
            .map(|v|parse_list_selector(v,field_path,report)).collect::<Vec<_>>();
        return (items.join("||"),reverse);
    }
    if s.contains("[*]") && s.chars().all(|c| c.is_alphanumeric() || "_.-[]*".contains(c)) {
        return (format!("json:{s}"), reverse);
    }
    if s.starts_with("$.") || s.starts_with("$[") || s == "$" || s.starts_with("json:")
        || s.get(..6).is_some_and(|v|v.eq_ignore_ascii_case("@json:")) {
        let path = if s.starts_with('$') { s.as_str() } else { s.split_once(':').unwrap().1 };
        return (format!("json:{path}"), reverse);
    }
    if let Some(css) = simple_xpath(&s, false) {
        s = css;
    }
    let mut adapted_from_js = false;
    if looks_like_js(&s) {
        if let Some(css) = extract_legacy_selector_from_js(&s, field_path, report) {
            s = css;
            adapted_from_js = true;
        } else {
            report.warnings.push(format!(
                "{} 为 JavaScript 列表规则，无法静态提取选择器，将尝试运行列表脚本",
                field_path
            ));
            s = "body".into();
            adapted_from_js = true;
        }
    } else if s.get(..5).is_some_and(|prefix| prefix.eq_ignore_ascii_case("@css:")) {
        s = s[5..].trim().to_string();
    } else if s.starts_with("//") || s.get(..7).is_some_and(|prefix| prefix.eq_ignore_ascii_case("@xpath:")) {
        report.warnings.push(format!("{} 为复杂 XPath 列表选择器，未转换", field_path));
        s = ":not(*)".into();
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
    let sel = if s.contains('@') { split_selector_attr(&s).0 } else { s };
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

/// 解析 Legado `loginUi` 表单定义（JSON 字符串或数组），只保留客户端渲染/执行所需字段。
fn parse_login_ui(raw: Option<&Value>) -> Vec<LoginUiItem> {
    let arr: Vec<Value> = match raw {
        Some(Value::Array(items)) => items.clone(),
        Some(Value::String(text)) => serde_json::from_str::<Value>(text)
            .ok()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default(),
        _ => return Vec::new(),
    };
    arr.into_iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if name.is_empty() {
                return None;
            }
            let kind = obj
                .get("type")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("text")
                .to_string();
            let action = obj
                .get("action")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let style = obj.get("style").filter(|v| v.is_object()).cloned();
            Some(LoginUiItem { name, kind, action, style })
        })
        .collect()
}

/// Extract only the literal URL opened by `java.startBrowserAwait(...)`.

/// The rest of a book-source login script is never executed: the native login
/// window performs the login and collects the site's cookies.
fn extract_browser_login_url(script: &str) -> Option<String> {
    static CALL: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r#"startBrowserAwait\s*\(\s*["'](https?://[^"']+)["']"#).unwrap()
    });
    let url = CALL.captures(script)?.get(1)?.as_str();
    url::Url::parse(url).ok()?;
    Some(url.to_string())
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

fn split_script(raw: &str) -> Option<ScriptStep> {
    let (rule, _) = strip_legado_options(raw);
    let lower = rule.to_ascii_lowercase();
    let at = [lower.find("@js:"), lower.find("<js>")]
        .into_iter()
        .flatten()
        .min()?;
    let tagged = lower[at..].starts_with("<js>");
    let mut code = rule[at + 4..].trim();
    let mut path = None;
    if tagged {
        if let Some(end) = code.to_ascii_lowercase().find("</js>") {
            let trailing = code[end + 5..].trim();
            code = code[..end].trim();
            if trailing.starts_with('$') {
                path = Some(trailing.to_owned());
            }
        }
    }
    if code.is_empty() {
        return None;
    }
    Some(ScriptStep {
        code: code.to_owned(),
        use_raw: at == 0,
        path,
    })
}

fn script_plan(source: &Value, report: &mut ConversionReport, keep_library: bool) -> Option<ScriptPlan> {
    let mut plan = ScriptPlan::default();
    if let Some(mut step) = split_script(&req_str(source, "searchUrl")) {
        // 搜索地址脚本返回的是地址，不接 JSONPath 抽取
        step.path = None;
        plan.fields.insert("searchUrl".into(), step);
    }
    // 动态请求头：每次请求前由内核执行脚本并合并返回的 JSON 对象
    if let Some(mut step) = split_script(&req_str(source, "header")) {
        step.path = None;
        plan.fields.insert("header".into(), step);
    }
    for (section, keys) in [
        (
            "ruleSearch",
            &[
                "bookList",
                "name",
                "author",
                "bookUrl",
                "intro",
                "coverUrl",
                "kind",
                "lastChapter",
                "wordCount",
            ][..],
        ),
        (
            "ruleBookInfo",
            &[
                "init",
                "name",
                "author",
                "intro",
                "coverUrl",
                "kind",
                "lastChapter",
                "wordCount",
                "tocUrl",
            ][..],
        ),
        (
            "ruleToc",
            &["chapterList", "chapterName", "chapterUrl", "nextTocUrl"][..],
        ),
        (
            "ruleContent",
            &["title", "content", "nextContentUrl", "replaceRegex"][..],
        ),
    ] {
        let object = rule_object(source, section);
        for key in keys {
            let path = format!("{section}.{key}");
            let raw = req_str(&object, key);
            let Some(step) = split_script(&raw) else {
                continue;
            };
            // Prefer an existing, recognized native adaptation.
            if report
                .field_mappings
                .iter()
                .any(|m| m.field == path && m.status == "adapted" && m.note.contains("已从"))
            {
                continue;
            }
            if step.code.len() > 128 * 1024
                || step.code.contains("java.post(")
                || step.code.contains("java.connect(")
            {
                report
                    .warnings
                    .push(format!("{path} 脚本过大或需要未开放的网络接口"));
            }
            if step.code.contains("java.ajax(") {
                report.warnings.push(format!(
                    "{path} 需要联网，使用时会询问"
                ));
            }
            plan.fields.insert(path, step);
        }
    }
    // 登录脚本也运行在同一个沙箱里，即使没有字段脚本也要保留 jsLib。
    let library = req_str(source, "jsLib");
    if plan.fields.is_empty() && (!keep_library || library.trim().is_empty()) {
        return None;
    }
    plan.library = library;
    if plan.fields.is_empty() {
        return Some(plan);
    }
    report.summary.push(format!(
        "{} 个字段使用独立 JS 环境，按需执行",
        plan.fields.len()
    ));
    for item in &mut report.field_mappings {
        if plan.fields.contains_key(&item.field) {
            item.status = "adapted".into();
            item.note = "在独立 JS 环境计算，支持的接口以运行结果为准".into();
            if item.converted == "（空）" {
                item.converted = "JS".into();
            }
        }
    }
    Some(plan)
}

/// 把 Legado JSON 书源对象转换为 BooBox 规则。
fn rule_object(value: &Value, key: &str) -> Value {
    match value.get(key) {
        Some(Value::String(json)) => serde_json::from_str(json).unwrap_or(Value::Null),
        other => other.cloned().unwrap_or(Value::Null),
    }
}

pub const CONVERTER_VERSION: &str = "boobox/v1-js9";

pub fn needs_selector_upgrade(raw: &Value) -> bool {
    if raw.get("bookSourceName").is_none() || raw.get("bookSourceUrl").is_none() {
        return false;
    }
    !req_str(&rule_object(raw, "ruleBookInfo"), "init").is_empty()
        || ["ruleSearch","ruleBookInfo","ruleToc","ruleContent"].iter().any(|key| {
        let object = rule_object(raw, key);
        object.as_object().is_some_and(|fields| fields.values().any(|v| {
            v.as_str().is_some_and(|s| {
                let s = s.trim_start();
                s.starts_with("//") || s.starts_with(".//") || s.get(..7).is_some_and(|p|p.eq_ignore_ascii_case("@xpath:"))
                    || (s.starts_with('/') && (s.contains("/@") || s.ends_with("/text()")))
            })
        }))
    })
}

/// 规则显式声明 `frontGuard` 才启用原生 FrontGuard 适配。
/// 同站但未声明的书源保持自己的选择器，不自动启用协议或改写正文规则。
fn explicit_front_guard(base: &str, value: &Value, report: &mut ConversionReport) -> Option<FrontGuardConfig> {
    let raw = value.get("frontGuard").filter(|v| !v.is_null())?;
    let config: FrontGuardConfig = match serde_json::from_value(raw.clone()) {
        Ok(config) => config,
        Err(_) => {
            report.warnings.push("frontGuard 配置格式错误，未启用 FrontGuard 适配".into());
            return None;
        }
    };
    let same_site = url::Url::parse(config.base_url.trim())
        .ok()
        .zip(url::Url::parse(base).ok())
        .is_some_and(|(target, source)| {
            matches!(target.scheme(), "http" | "https")
                && super::consent::same_source_site(&source, &target)
        });
    if !same_site {
        report.warnings.push("frontGuard.baseUrl 必须与书源网址同站，未启用 FrontGuard 适配".into());
        return None;
    }
    report.summary.push("书源显式声明 FrontGuard 适配，正文通过声明接口获取".into());
    Some(config)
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
        delivery: None,
    };
    if let Some(warning) = super::builtin_rules::deprecated_warning(value) {
        report.warnings.push(warning.to_string());
    }

    // 搜索
    let (search_url, search_opts) = strip_legado_options(&req_str(value, "searchUrl"));

    // searchUrl 的可选 JSON：支持 method / body / charset（POST 搜索、GBK 站点关键词编码）
    let mut search_method: Option<String> = None;
    let mut search_body: Option<String> = None;
    let mut search_charset: Option<String> = None;
    let mut search_render: Option<RenderOptions> = None;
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
                    "webView" => {
                        if v.as_bool() == Some(true) || v.as_str() == Some("true") {
                            search_render = Some(RenderOptions::webview());
                        }
                    }
                    "webJs" => {
                        dropped_opts.push(k.clone());
                        report
                            .warnings
                            .push("搜索 webJs 不执行，请使用 render.waitFor 等声明式选项".into());
                    }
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
        if search_render.is_some() {
            note_parts.push("搜索页由 WebView 渲染".into());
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
        render: search_render,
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
    let raw_init = req_str(&info_val, "init");
    let selector = raw_init.trim();
    let init = if selector.is_empty() {
        None
    } else if split_script(selector).is_some() {
        // JS init（如按 data:detailsUrl 现场请求详情接口）由 scripts.fields["ruleBookInfo.init"] 执行
        None
    } else if ["@put:", "@get:", "{{", "##", "||", "&&", "%%", "[*]"]
        .iter().any(|token| selector.to_ascii_lowercase().contains(token))
    {
        report.warnings.push("ruleBookInfo.init 暂不支持动态或组合规则，详情需人工核对".into());
        None
    } else {
        Some(parse_list_selector(selector, "ruleBookInfo.init", &mut report))
    };
    let book_info_render = webview_enabled(
        &strip_legado_options(&req_str(&search_rule_val, "bookUrl")).1,
    )
    .then(RenderOptions::webview);
    let book_info = BookInfoRule {
        init,
        render: book_info_render,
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
    let toc_url_opts = strip_legado_options(&req_str(&info_val, "tocUrl")).1;
    let next_url_opts = strip_legado_options(&req_str(&toc_val, "nextTocUrl")).1;
    let toc_render = (webview_enabled(&toc_url_opts) || webview_enabled(&next_url_opts))
        .then(RenderOptions::webview);
    let toc = TocRule {
        list: toc_list,
        name: toc_name,
        render: toc_render,
        url: toc_url,
        next_url,
        reverse: toc_reverse,
    };

    // 正文
    let content_val = rule_object(value, "ruleContent");
    let mut content = ContentRule {
        render: chapter_render(&toc_val, &content_val, &mut report),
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
    if looks_like_js(&replace_raw) {
        report.warnings.push("ruleContent.replaceRegex 使用 JS，将在正文提取后清洗".into());
    } else if !replace_raw.is_empty() && content.content.regex.is_none() {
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
    // 可选登录（M3）：
    // - loginUi：表单条目随规则保留，客户端登录面板渲染，按钮 action 由内核沙箱执行
    // - loginUrl：http(s)/相对地址 → 网页登录地址；JS 登录脚本 → 随规则保留，并提取 startBrowserAwait 字面量地址
    // - loginCheckJs：随规则保留
    let login_raw = req_str(value, "loginUrl");
    let mut login_url: Option<String> = None;
    let mut login_script = String::new();
    let mut login_web_url: Option<String> = None;
    if !login_raw.is_empty() && login_raw != "/" {
        let trimmed = login_raw.trim();
        let is_js = trimmed.starts_with('<')
            || trimmed.starts_with("@js:")
            || trimmed.contains("function")
            || trimmed.contains("java.");
        let browser_login = is_js.then(|| extract_browser_login_url(trimmed)).flatten();
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            login_url = Some(trimmed.to_string());
            login_web_url = Some(trimmed.to_string());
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
        } else if let Some(resolved) = super::extract::source_address(&base, trimmed)
            .filter(|_| !is_js && !trimmed.contains(['(', ')', '{', '}', ';', ' ']))
        {
            login_url = Some(resolved.clone());
            login_web_url = Some(resolved.clone());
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
            login_script = trimmed.to_string();
            login_web_url = browser_login.clone();
            if let Some(browser_url) = browser_login {
                login_url = Some(browser_url.clone());
                report.summary.push(format!(
                    "已从登录脚本中提取网页登录地址：{}；登录脚本随规则保留，可在客户端登录面板按需执行",
                    browser_url
                ));
                report.field_mappings.push(FieldMapping {
                    field: "loginUrl".into(),
                    original: trimmed.chars().take(160).collect::<String>(),
                    converted: format!("网页登录地址：{}；登录脚本随规则下发", browser_url),
                    status: "adapted".into(),
                    note: "提取 startBrowserAwait 字面量地址；登录脚本在客户端沙箱内按需执行".into(),
                });
            } else {
                report.summary.push(
                    "检测到 JavaScript 登录脚本：随规则保留，由客户端登录面板按需执行".into(),
                );
                report.field_mappings.push(FieldMapping {
                    field: "loginUrl".into(),
                    original: trimmed.chars().take(120).collect::<String>(),
                    converted: "登录脚本（客户端按需执行）".into(),
                    status: "converted".into(),
                    note: "匿名路径不执行登录脚本".into(),
                });
            }
        }
    }
    let login_ui = parse_login_ui(value.get("loginUi"));
    let login_check = req_str(value, "loginCheckJs").trim().to_string();
    if !login_ui.is_empty() {
        report.summary.push(format!(
            "检测到 loginUi 登录表单（{} 项）：随规则保留，客户端可按需打开登录面板，匿名路径不受影响",
            login_ui.len()
        ));
        report.field_mappings.push(FieldMapping {
            field: "loginUi".into(),
            original: "已隐藏".into(),
            converted: format!("登录表单（{} 项）", login_ui.len()),
            status: "converted".into(),
            note: "客户端登录面板按需渲染并执行按钮动作".into(),
        });
    }
    if !login_check.is_empty() {
        report.field_mappings.push(FieldMapping {
            field: "loginCheckJs".into(),
            original: "已隐藏".into(),
            converted: "登录态检测脚本".into(),
            status: "converted".into(),
            note: "随规则下发，客户端按需执行".into(),
        });
    }
    let keep_login_library = !login_script.trim().is_empty() || !login_check.trim().is_empty();
    let login = {
        let config = SourceLogin {
            ui: login_ui,
            script: login_script,
            check_script: login_check,
            web_url: login_web_url,
        };
        (!config.is_empty()).then_some(config)
    };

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

    let front_guard = explicit_front_guard(&base, value, &mut report);

    let raw_search = req_str(value, "searchUrl").trim().to_ascii_lowercase();
    let scripted = raw_search.starts_with("<js>") || raw_search.starts_with("@js:");
    if scripted {
        report.warnings.insert(0, "搜索入口使用 JavaScript，联网按当前书源的授权范围执行。".into());
    }
    let scripts = script_plan(value, &mut report, keep_login_library);
    if let Some(plan)=&scripts {
        if plan.fields.values().any(|s|s.code.contains("java.ajax")) || plan.library.contains("java.ajax") {
            report.summary.push("需要额外联网时会询问".into());
        }
    }
    report.engine = CONVERTER_VERSION.into();
    let source = BookSource {
        scripts,
        runtime: None,
        format: "boobox/v1".into(),
        id,
        name,
        url: base,
        enabled: value
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(!scripted || url::Url::parse(&url).is_ok()),
        header: parse_headers(value),
        timeout_ms: None,
        max_retries: None,
        search,
        book_info,
        toc,
        content,
        front_guard,
        login_url,
        login,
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
    report.delivery = Some(crate::rules::delivery::assess(
        &source,
        &crate::rules::shim::active_version(),
    ));
    Ok((source, report))
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_http_book_urls_are_allowed() {
        assert!(super::is_http_book_url("https://book.washai.net/book/1.html"));
        assert!(super::is_http_book_url("HTTP://example.org/a"));
        assert!(!super::is_http_book_url("data:;base64,eyJhIjoxfQ==, {\"type\":\"qingtian\"}"));
        assert!(!super::is_http_book_url("data:detailsUrl;base64,abc"));
        assert!(!super::is_http_book_url("javascript:void(0)"));
        assert!(!super::is_http_book_url(""));
        assert!(!super::is_http_book_url("https://"));
    }

    #[test]
    fn request_url_drops_legacy_legado_options() {
        let dirty = r#"https://book.washai.net/book/indexList-1262260513468570101.html,{"webView":true,"webJs":"(function(){return 1})()"}"#;
        assert_eq!(
            super::clean_request_url(dirty),
            "https://book.washai.net/book/indexList-1262260513468570101.html"
        );
        assert_eq!(
            super::clean_request_url("https://book.washai.net/book/1.html"),
            "https://book.washai.net/book/1.html"
        );
    }

    #[test]
    #[ignore = "set BOOBOX_CORPUS to local Legado JSON arrays separated by the platform path separator"]
    fn corpus_audit() {
        use std::collections::HashSet;
        let mut seen = HashSet::new();
        let mut failures = [0usize; 5];
        let mut passed = 0;
        let mut plans = 0;
        let mut pending = 0;
        let css = |s: &str| {
            !s.is_empty()
                && s != "body"
                && s != ":not(*)"
                && (s.starts_with("json:")
                    || s.split("||")
                        .all(|p| crate::rules::extract::valid_selector(p)))
        };
        let field = |f: &FieldRule| match f.kind {
            ExtractKind::Css => (f.expr.is_empty() && f.attr.is_some()) || css(&f.expr),
            ExtractKind::Json | ExtractKind::Template => !f.expr.is_empty(),
            _ => false,
        };
        for path in std::env::split_paths(&std::env::var_os("BOOBOX_CORPUS").unwrap()) {
            let data = std::fs::read_to_string(path).unwrap();
            let pack: Vec<Value> = serde_json::from_str(data.trim_start_matches('\u{feff}')).unwrap();
            for item in pack {
                if !seen.insert((
                    req_str(&item, "bookSourceName"),
                    req_str(&item, "bookSourceUrl"),
                )) {
                    continue;
                }
                let Ok((s, _)) = convert_legado(&item) else {
                    failures[0] += 1;
                    continue;
                };
                let checks = [
                    !s.search.url.is_empty() && !looks_like_js(&s.search.url),
                    css(&s.search.list) && field(&s.search.name) && field(&s.search.book_url),
                    css(&s.toc.list) && field(&s.toc.name) && s.toc.url.as_ref().is_some_and(field),
                    field(&s.content.content) && !s.content.content.expr.is_empty(),
                ];
                for (i, ok) in checks.iter().enumerate() {
                    if !ok {
                        failures[i + 1] += 1;
                    }
                }
                let native = checks.iter().all(|v| *v);
                if native {
                    passed += 1;
                }
                if let Some(plan) = &s.scripts {
                    plans += 1;
                    let has = |key: &str| plan.fields.contains_key(key);
                    let covered = [
                        checks[0] || has("searchUrl"),
                        (css(&s.search.list) || has("ruleSearch.bookList"))
                            && (field(&s.search.name) || has("ruleSearch.name"))
                            && (field(&s.search.book_url) || has("ruleSearch.bookUrl")),
                        (css(&s.toc.list) || has("ruleToc.chapterList"))
                            && (field(&s.toc.name) || has("ruleToc.chapterName"))
                            && (s.toc.url.as_ref().is_some_and(field) || has("ruleToc.chapterUrl")),
                        checks[3] || has("ruleContent.content"),
                    ];
                    if !native && covered.iter().all(|v| *v) {
                        pending += 1;
                    }
                }
            }
        }
        println!("structural candidates {passed}/{}; failures [conversion, entry, search, toc, content] {failures:?}",seen.len());
        println!("sources with JS plans {plans}; additional candidates requiring runtime verification {pending}");
        assert!(!seen.is_empty());
    }

    #[test]
    fn dynamic_chapter_import() {
        let mut raw = serde_json::json!({"bookSourceName":"demo","bookSourceUrl":"https://example.org",
                "ruleToc":{"chapterList":"#list-chapterAll@dd@a","chapterUrl":"href,{\"webView\":true}"},
                "ruleContent":{"content":"#chapter-content@html","replaceRegex":"@js:bad()"}});
        let (source, report) = convert_legado(&raw).unwrap();
        assert_eq!(source.toc.list, "#list-chapterAll dd a");
        let (field, opts) = strip_legado_options("href##$##, {'webView': true}");
        assert_eq!(field, "href##$##");
        assert_eq!(opts.unwrap()["webView"], true);
        assert_eq!(source.content.render.unwrap().timeout_ms, 20000);
        assert!(source.content.content.regex.is_none());
        assert!(report.warnings.iter().any(|w| w.contains("replaceRegex")));
        raw["ruleContent"]["render"] = serde_json::json!({"mode":"webview","autoScroll":true});
        let (source, _) = convert_legado(&raw).unwrap();
        assert!(source.content.render.unwrap().auto_scroll);
        raw["ruleContent"]["render"] = Value::Null;
        raw["ruleToc"]["chapterUrl"] = serde_json::json!("href,{\"webView\":false}");
        assert!(convert_legado(&raw).unwrap().0.content.render.is_none());
    }

    #[test]
    fn webview_url_options_enable_search_and_toc_rendering() {
        let mut raw = serde_json::json!({
            "bookSourceName": "stage-render-demo",
            "bookSourceUrl": "https://example.org",
            "searchUrl": "https://example.org/search?q={{key}},{\"webView\":true}",
            "ruleSearch": {
                "bookList": ".result",
                "name": "a@text",
                "bookUrl": "a@href,{\"webView\":true}"
            },
            "ruleBookInfo": {
                "tocUrl": "a#all@href,{\"webView\":true}"
            },
            "ruleToc": {
                "chapterList": "#chapters a",
                "chapterName": "text",
                "chapterUrl": "href"
            },
            "ruleContent": {"content": "#body"}
        });
        let (source, report) = convert_legado(&raw).unwrap();
        assert!(source.search.render.is_some());
        assert!(source.book_info.render.is_some());
        assert!(source.toc.render.is_some());
        assert!(source.content.render.is_none());
        assert!(report.warnings.iter().all(|w| !w.contains("忽略 webView")));

        raw["searchUrl"] = serde_json::json!("https://example.org/search?q={{key}},{\"webView\":false}");
        raw["ruleBookInfo"]["tocUrl"] = serde_json::json!("a#all@href");
        let (source, _) = convert_legado(&raw).unwrap();
        assert!(source.search.render.is_none());
        assert!(source.toc.render.is_none());
    }

    #[test]
    fn common_lists_and_xpath() {
        let report = &mut ConversionReport::default();
        let doc = scraper::Html::parse_document("<div><a>one</a></div><p><a>two</a></p>");
        for (raw, expected) in [
            ("a.1@text", "two"),
            ("tag.a.-1@text", "two"),
            ("a.0@text", "one"),
        ] {
            let f = parse_field_rule(raw, "name", report).unwrap();
            assert_eq!(
                crate::rules::extract::extract_from_doc(&f, &doc, ""),
                expected
            );
        }
        assert_eq!(
            parse_list_selector(".col-md-6@dl", "list", report),
            ".col-md-6 dl"
        );
        assert_eq!(
            parse_list_selector("class.x||class.y", "list", report),
            ".x||.y"
        );
        assert_eq!(
            parse_list_selector("$.data.items[*]", "list", report),
            "json:$.data.items[*]"
        );
        let f = parse_field_rule("//div[@id='list']/a/@href", "name", report).unwrap();
        assert_eq!(f.expr, "div[id='list'] > a");
        assert_eq!(f.attr.as_deref(), Some("href"));
    }

    #[test]
    fn xpath_predicates_and_relative_attributes() {
        let doc = scraper::Html::parse_document(
            "<div id='all'><dd>skip</dd><dd><a href='/a'>one</a></dd></div>\
             <p class='info author'>作者：甲</p><p class='author'>字数：10</p>\
             <a id='next' href='/2'>下一页</a>");
        let report = &mut ConversionReport::default();
        let list = parse_list_selector("//*[@id='all']//dd[a]", "list", report);
        assert_eq!(super::super::extract::select_list(&doc, &list).len(), 1);
        for (raw, expected) in [
            ("@XPath:.//*[contains(@class, 'author')][1]/text()##作者：", "甲"),
            ("//*[contains(@class, 'author')][contains(text(), '字数')]/text()##字数：", "10"),
            ("//*[@id='next' and contains(text(), '下一页')]/@href", "/2"),
            ("/dd/a/@href", "/a")
        ] {
            let rule = parse_field_rule(raw, "test", report).unwrap();
            assert_eq!(super::super::extract::extract_from_doc(&rule,&doc,""), expected, "{raw}");
        }
        assert!(simple_xpath("//div[unsupported()]", true).is_none());
    }

    #[test]
    fn mixed_chains_and_negative_indices() {
        let doc = scraper::Html::parse_document(
            "<ul class='chapter'><li>old</li></ul><ul class='chapter'><li>ads</li><li><a>one</a><a>two</a></li><li>end</li></ul>");
        for raw in [".chapter.1@li!0:-1@a[-1]", ".chapter[-1]@li a.-1", "class.chapter.1@li[1]@a.1"] {
            let css = parse_list_selector(raw, "list", &mut ConversionReport::default());
            let elements = super::super::extract::select_list(&doc, &css);
            assert_eq!(elements.len(), 1, "{css}");
            assert_eq!(elements[0].inner_html(), "two", "{css}");
        }
    }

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
    fn grouped_fields_respect_filters_quotes_and_precedence() {
        let mut report = ConversionReport::default();
        let rule = parse_field_rule(r#"a[data-x='a||b']@text&&i@text||$.items[?(@.a && @.b)]"#, "name", &mut report).unwrap();
        assert_eq!(rule.kind, ExtractKind::Fallback);
        assert_eq!(rule.parts[0].kind, ExtractKind::Concat);
        assert_eq!(rule.parts[1].kind, ExtractKind::Json);
        assert!(parse_field_rule("a@text||", "name", &mut report).is_none());
        assert!(parse_field_rule(&["a"; 13].join("||"), "name", &mut report).is_none());
    }

    #[test]
    fn relative_login_path_keeps_source_directory() {
        let raw = serde_json::json!({
            "bookSourceName": "relative", "bookSourceUrl": "https://example.org/books",
            "searchUrl": "/search?q={{key}}", "loginUrl": "account/login"
        });
        let (source, _) = convert_legado(&raw).unwrap();
        assert_eq!(source.login_url.as_deref(), Some("https://example.org/books/account/login"));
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
    fn js_list_script_keeps_trailing_json_path() {
        let raw = serde_json::json!({
            "bookSourceName": "聚合示例", "bookSourceUrl": "聚合示例",
            "searchUrl": "<js>\nreturn 'data:;base64,e30=';\n</js>",
            "ruleSearch": {
                "bookList": "<js>\nconst res = JSON.parse(java.hexDecodeToString(result));\nrequest(res.url);\n</js>\n$.data",
                "name": "$.name", "bookUrl": "$.url"
            }
        });
        let (source, _) = convert_legado(&raw).unwrap();
        let fields = &source.scripts.as_ref().expect("scripts").fields;
        let list = &fields["ruleSearch.bookList"];
        assert_eq!(list.path.as_deref(), Some("$.data"));
        assert!(list.code.ends_with("request(res.url);"), "code={:?}", list.code);
        assert!(!list.code.contains("</js>"));
        assert!(list.use_raw);
        assert_eq!(fields["searchUrl"].path, None);
    }

    #[test]
    fn plain_tagged_script_has_no_path() {
        let step = split_script("<js>return 1;</js>").unwrap();
        assert_eq!(step.code, "return 1;");
        assert_eq!(step.path, None);
        let step = split_script("<js>return 1;</js>\n##x##y").unwrap();
        assert_eq!(step.code, "return 1;");
        assert_eq!(step.path, None);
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
    fn extracts_browser_login_url_without_running_script() {
        let script = r#"
            function webLogin() {
              java.startBrowserAwait("https://fanqienovel.com/main/writer/login", "登录");
            }
        "#;
        assert_eq!(
            extract_browser_login_url(script).as_deref(),
            Some("https://fanqienovel.com/main/writer/login")
        );
        assert_eq!(extract_browser_login_url("function login() { java.toast('x'); }"), None);
        assert_eq!(extract_browser_login_url("startBrowserAwait('file:///tmp/login')"), None);

        let raw = serde_json::json!({
            "bookSourceName": "番茄小说",
            "bookSourceUrl": "https://fanqienovel.com",
            "loginUrl": script,
            "ruleSearch": {
                "bookList": "$.data.list[*]",
                "name": ".name",
                "bookUrl": ".href"
            }
        });
        let (source, report) = convert_legado(&raw).expect("convert");
        assert_eq!(
            source.login_url.as_deref(),
            Some("https://fanqienovel.com/main/writer/login")
        );
        assert!(report
            .field_mappings
            .iter()
            .any(|m| m.field == "loginUrl" && m.status == "adapted"));
    }

    #[test]
    fn retains_login_ui_and_login_script_for_client_login() {
        let raw = serde_json::json!({
            "bookSourceName": "login-ui",
            "bookSourceUrl": "https://example.org",
            "searchUrl": "https://example.org/s?q={{key}}",
            "loginUi": "[{\"name\":\"邮箱\",\"type\":\"text\"},{\"name\":\"登录\",\"type\":\"button\",\"action\":\"login(true)\"}]",
            "loginUrl": "function login(flag){ java.startBrowserAwait('https://example.org/login', '登录'); }",
            "loginCheckJs": "result.length > 0"
        });
        let (source, report) = convert_legado(&raw).unwrap();
        let login = source.login.as_ref().expect("login config");
        assert_eq!(login.ui.len(), 2);
        assert_eq!(login.ui[0].name, "邮箱");
        assert_eq!(login.ui[1].kind, "button");
        assert_eq!(login.ui[1].action.as_deref(), Some("login(true)"));
        assert!(login.script.contains("function login"));
        assert_eq!(login.check_script, "result.length > 0");
        assert_eq!(login.web_url.as_deref(), Some("https://example.org/login"));
        assert_eq!(source.login_url.as_deref(), Some("https://example.org/login"));
        assert!(report
            .field_mappings
            .iter()
            .any(|m| m.field == "loginUi" && m.status == "converted"));

        // 仅 loginUi 无 loginUrl：仍保留表单配置，匿名路径照常
        let (ui_only, _) = convert_legado(&serde_json::json!({
            "bookSourceName": "ui-only",
            "bookSourceUrl": "https://example.org",
            "searchUrl": "https://example.org/s?q={{key}}",
            "loginUi": [{"name": "账号", "type": "text"}]
        }))
        .unwrap();
        let login = ui_only.login.as_ref().expect("login ui");
        assert_eq!(login.ui.len(), 1);
        assert!(login.script.is_empty());
        assert!(ui_only.login_url.is_none());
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
        let toc = source.book_info.toc_url.as_ref().unwrap();
        assert_eq!(toc.kind, ExtractKind::Fallback);
        assert_eq!(toc.parts.len(), 2);
        assert_eq!(toc.parts[0].expr, ".more-btn");
        assert_eq!(toc.parts[1].expr, ".addbtn a:eq(0)");
        assert!(toc.parts.iter().all(|p| p.attr.as_deref() == Some("href")));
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
    #[test]
    fn builtin_qidian_rule_is_standalone_and_extracts_all_stages() {
        use super::convert_legado;
        use crate::rules::extract::{extract_from_doc, extract_from_element, select_list, source_address};
        use crate::rules::builtin_rules::{rule_value, QIDIAN_RULE};
        use scraper::Html;

        let raw = rule_value(QIDIAN_RULE);
        let (source, report) = convert_legado(&raw).expect("内置起点规则应可直接转换");
        assert!(report.warnings.iter().all(|w| !w.contains("旧版起点")));
        assert_eq!(source.url, "https://m.qidian.com");
        assert_eq!(source.search.url, "/so/{{key}}.html?pageNum={{page}}");
        assert_eq!(source.search.list, ".y-list__item > a[data-bid]");
        let search_doc = Html::parse_fragment(
            r#"<div class="y-list__item"><a data-bid="1024170099" href="/book/1024170099/"><h2>书名</h2><img data-src="https://cover.example/a.jpg"><p>简介</p></a></div>"#,
        );
        let rows = select_list(&search_doc, &source.search.list);
        assert_eq!(rows.len(), 1);
        let book_url = extract_from_element(&source.search.book_url, &search_doc, Some(rows[0]), "https://m.qidian.com");
        assert_eq!(book_url, "/book/1024170099/");
        assert_eq!(source_address("https://m.qidian.com", &book_url).as_deref(), Some("https://m.qidian.com/book/1024170099/"));
        assert_eq!(extract_from_element(&source.search.name, &search_doc, Some(rows[0]), "https://m.qidian.com"), "书名");
        assert_eq!(extract_from_element(source.search.cover_url.as_ref().unwrap(), &search_doc, Some(rows[0]), "https://m.qidian.com"), "https://cover.example/a.jpg");

        let detail_doc = Html::parse_fragment(
            r#"<html><head><meta property="og:novel:book_name" content="书名"><meta property="og:novel:author" content="作者"><meta property="og:novel:category" content="玄幻"></head><body><a class="detail__chapters-catalog" href="/book/1024170099/catalog/">目录</a></body></html>"#,
        );
        assert_eq!(extract_from_doc(source.book_info.name.as_ref().unwrap(), &detail_doc, "https://m.qidian.com"), "书名");
        assert_eq!(extract_from_doc(source.book_info.toc_url.as_ref().unwrap(), &detail_doc, "https://m.qidian.com"), "/book/1024170099/catalog/");

        let toc_doc = Html::parse_fragment(
            r#"<div class="y-list__item"><a data-cid="456" href="/chapter/1024170099/456/"><h2>第一章</h2></a></div>"#,
        );
        let links = select_list(&toc_doc, &source.toc.list);
        assert_eq!(links.len(), 1);
        assert_eq!(extract_from_element(&source.toc.name, &toc_doc, Some(links[0]), "https://m.qidian.com"), "第一章");
        assert_eq!(extract_from_element(source.toc.url.as_ref().unwrap(), &toc_doc, Some(links[0]), "https://m.qidian.com"), "/chapter/1024170099/456/");

        let content_doc = Html::parse_document(
            r#"<html><body><h1 class="title">第一章 初遇</h1><main class="content"><p>第一段</p><p>第二段</p></main></body></html>"#,
        );
        assert_eq!(extract_from_doc(source.content.title.as_ref().unwrap(), &content_doc, "https://m.qidian.com"), "第一章 初遇");
        let content = crate::rules::extract::chapter_text(&source.content.content, &content_doc);
        assert!(content.contains("第一段") && content.contains("第二段"), "{content}");
    }

    #[test]
    fn builtin_deqi_rule_is_standalone_with_post_and_paged_render() {
        use super::convert_legado;
        use crate::rules::extract::{extract_from_doc, extract_from_element, select_list};
        use crate::rules::builtin_rules::{rule_value, DEQI_RULE};
        use scraper::Html;

        let raw = rule_value(DEQI_RULE);
        let (source, report) = convert_legado(&raw).expect("内置得奇规则应可直接转换");
        assert!(report.warnings.iter().all(|w| !w.contains("旧版得奇")));
        assert_eq!(source.search.url, "https://www.deqixss.com/modules/article/search.php");
        assert_eq!(source.search.method.as_deref(), Some("POST"));
        assert_eq!(source.search.body.as_deref(), Some("action=login&searchkey={{key}}&searchtype=all"));
        assert_eq!(source.search.charset.as_deref(), Some("utf-8"));
        assert_eq!(source.login_url.as_deref(), Some("https://www.deqixss.com/login.php?jumpurl=https://www.deqixss.com/"));
        assert_eq!(source.toc.list, "#list-chapterAll dd a[href]");
        assert_eq!(source.content.content.expr, "#chapter-content");
        let render = source.content.render.as_ref().expect("正文分页渲染配置");
        assert_eq!(render.mode, "webview");
        assert_eq!(render.wait_for, "#chapter-content");
        assert_eq!(render.min_text_length, 1);
        assert_eq!(render.stable_ms, 900);
        assert_eq!(render.timeout_ms, 45000);
        assert!(render.auto_scroll);
        assert_eq!(render.page_info.as_deref(), Some("h1.pt10"));

        let doc = Html::parse_fragment(
            r#"<div class="bookbox"><div class="bookname"><a href="/book/123.html">书名</a></div><div class="author">作者：某人</div><div class="update">简介：内容</div></div>"#,
        );
        let rows = select_list(&doc, &source.search.list);
        assert_eq!(rows.len(), 1);
        assert_eq!(extract_from_element(&source.search.name, &doc, Some(rows[0]), "https://www.deqixss.com"), "书名");
        assert_eq!(extract_from_element(source.search.author.as_ref().unwrap(), &doc, Some(rows[0]), "https://www.deqixss.com"), "某人");
        assert_eq!(extract_from_element(&source.search.book_url, &doc, Some(rows[0]), "https://www.deqixss.com"), "/book/123.html");

        let toc_doc = Html::parse_fragment(r#"<dl id="list-chapterAll"><dd><a href="/book/123/1.html">第一章</a></dd></dl>"#);
        assert_eq!(select_list(&toc_doc, &source.toc.list).len(), 1);
        let content_doc = Html::parse_document(r#"<html><body><h1 class="pt10">第12章 初遇（第1/3页）</h1><div id="chapter-content"><p>第一段</p></div></body></html>"#);
        let title = extract_from_doc(source.content.title.as_ref().unwrap(), &content_doc, "https://www.deqixss.com");
        assert_eq!(title, "第12章 初遇");
        let content = crate::rules::extract::chapter_text(&source.content.content, &content_doc);
        assert!(content.contains("第一段"), "{content}");
    }

    #[test]
    fn front_guard_is_enabled_only_by_explicit_same_site_declaration() {
        use super::convert_legado;
        use crate::models::ExtractKind;
        use crate::rules::builtin_rules::{rule_value, WASHAI_RULE};

        let raw = rule_value(WASHAI_RULE);
        let (source, report) = convert_legado(&raw).expect("内置书海阁规则应可直接转换");
        let config = source.front_guard.as_ref().expect("显式声明 frontGuard 应启用适配");
        assert_eq!(config.base_url, "https://book.washai.net");
        assert_eq!(config.renew_path, "/browser/renew");
        assert_eq!(config.chapter_api_path, "/book/queryReadPage");
        assert_eq!(source.content.content.kind, ExtractKind::Json);
        assert_eq!(source.content.content.expr, "data.contentHtml");
        assert_eq!(source.content.title.as_ref().unwrap().expr, "data.bookIndex.indexName");
        assert!(report.summary.iter().any(|v| v.contains("FrontGuard")));
        assert!(report.warnings.iter().all(|w| !w.contains("旧版书海阁")));

        let undeclared = serde_json::json!({
            "bookSourceName": "同域自定义",
            "bookSourceUrl": "https://book.washai.net",
            "searchUrl": "https://book.washai.net/book/bookclass.html?k={{key}}",
            "ruleSearch": {"bookList": "#bookList > article", "name": "h3 a@text", "bookUrl": "h3 a@href"},
            "ruleToc": {"chapterList": "#bookIndexList > li", "name": "a@text", "url": "a@href"},
            "ruleContent": {"content": "@CSS:.customBody@html", "title": "@CSS:h1@text"}
        });
        let (custom, custom_report) = convert_legado(&undeclared).unwrap();
        assert!(custom.front_guard.is_none());
        assert_eq!(custom.content.content.expr, ".customBody");
        assert_eq!(custom.content.content.attr.as_deref(), Some("html"));
        assert!(custom_report.warnings.iter().any(|w| w.contains("旧版书海阁规则")));

        let detailed = serde_json::json!({
            "bookSourceName": "显式适配",
            "bookSourceUrl": "https://example.org",
            "searchUrl": "https://example.org/s?q={{key}}",
            "ruleSearch": {"bookList": "li", "name": "a@text", "bookUrl": "a@href"},
            "ruleContent": {"content": "@css:#content@html"},
            "frontGuard": {"baseUrl": "https://example.org", "tocApiPath": "/book/indexList", "tocApiLimit": 100}
        });
        let (explicit, explicit_report) = convert_legado(&detailed).unwrap();
        let config = explicit.front_guard.as_ref().unwrap();
        assert_eq!(config.toc_api_path.as_deref(), Some("/book/indexList"));
        assert_eq!(config.toc_api_limit, Some(100));
        assert_eq!(explicit.content.content.expr, "#content");
        assert!(explicit_report.warnings.iter().all(|w| !w.contains("frontGuard")));

        let cross_site = serde_json::json!({
            "bookSourceName": "跨站声明",
            "bookSourceUrl": "https://example.org",
            "searchUrl": "https://example.org/s?q={{key}}",
            "frontGuard": {"baseUrl": "https://book.washai.net"}
        });
        let (ignored, report) = convert_legado(&cross_site).unwrap();
        assert!(ignored.front_guard.is_none());
        assert!(report.warnings.iter().any(|w| w.contains("frontGuard.baseUrl 必须与书源网址同站")));

        let malformed = serde_json::json!({
            "bookSourceName": "错误声明",
            "bookSourceUrl": "https://example.org",
            "searchUrl": "https://example.org/s?q={{key}}",
            "frontGuard": "invalid"
        });
        let (ignored, report) = convert_legado(&malformed).unwrap();
        assert!(ignored.front_guard.is_none());
        assert!(report.warnings.iter().any(|w| w.contains("frontGuard 配置格式错误")));
    }

}
