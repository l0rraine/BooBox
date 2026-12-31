use crate::models::{ExtractKind, FieldRule};
use regex::Regex;
use scraper::node::Node;
use scraper::{ElementRef, Html, Selector};
use serde_json::Value;

fn normalize_ws(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last_ws = false;
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !last_ws && !out.is_empty() {
                out.push(' ');
            }
            last_ws = true;
        } else {
            out.push(ch);
            last_ws = false;
        }
    }
    out.trim().to_string()
}

fn apply_regex(value: &str, rule: &FieldRule) -> String {
    let Some(pattern) = rule.regex.as_ref() else {
        return value.to_string();
    };
    if pattern.is_empty() {
        return value.to_string();
    }
    let Ok(re) = Regex::new(pattern) else {
        return value.to_string();
    };
    let replacement = rule.replacement.clone().unwrap_or_default();
    if replacement.is_empty() {
        re.replace_all(value, "").to_string()
    } else {
        re.replace_all(value, replacement.as_str()).to_string()
    }
}

fn parse_contains(selector: &str) -> (String, Option<String>) {
    if let Some(pos) = selector.find(":contains(") {
        if let Some(rest) = selector[pos + 10..].strip_suffix(')') {
            let mut needle = rest.trim().to_string();
            if (needle.starts_with('"') && needle.ends_with('"'))
                || (needle.starts_with('\'') && needle.ends_with('\''))
            {
                needle = needle[1..needle.len() - 1].to_string();
            }
            let base = selector[..pos].to_string();
            return (if base.trim().is_empty() { "*".into() } else { base }, Some(needle));
        }
    }
    (selector.to_string(), None)
}

fn indexed_step(selector: &str) -> Option<(&str, i32, &str)> {
    let (base, rest) = selector.split_once(":eq(")?;
    let (index, tail) = rest.split_once(')')?;
    if base.is_empty() || base.contains(":eq(") || (!tail.is_empty() && !tail.starts_with(' ')) {return None;}
    Some((base,index.parse().ok()?,tail.trim()))
}

pub(super) fn valid_selector(mut selector: &str) -> bool {
    while let Some((base,_,tail))=indexed_step(selector) {
        if Selector::parse(base).is_err(){return false;}
        if tail.is_empty(){return true;}
        selector=tail;
    }
    Selector::parse(selector).is_ok()
}

fn indexed_result<'a>(items:Vec<ElementRef<'a>>, index:i32, tail:&str) -> Vec<ElementRef<'a>> {
    let i=if index<0 {items.len().checked_sub(index.unsigned_abs() as usize)} else {Some(index as usize)};
    match i.and_then(|n| items.get(n)).copied() {
        Some(node) if tail.is_empty()=>vec![node],
        Some(node)=>select_elements(node,tail),
        None=>vec![],
    }
}

fn select_elements<'a>(root: ElementRef<'a>, selector: &str) -> Vec<ElementRef<'a>> {
    if let Some(parts) = selector.contains("||").then(|| super::legado::field_parts(selector, "||")).filter(|p| p.len() > 1) {
        for alt in parts {
            let found = select_elements(root, alt.trim());
            if !found.is_empty() {
                return found;
            }
        }
        return Vec::new();
    }
    if selector.matches(":eq(").count() > 32 {return vec![];}
    if let Some((base,index,tail))=indexed_step(selector) {
        return indexed_result(select_elements(root,base),index,tail);
    }
    let (base, needle) = parse_contains(selector);
    let Ok(sel) = Selector::parse(&base) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    // 列表项本身可能就是目标元素（如目录直接是 <a> 列表）。ElementRef::select 只匹配后代，
    // 因此先检查 root 自身是否命中，命中则排在最前。
    if sel.matches(&root) {
        let text: String = root.text().collect::<Vec<_>>().join(" ");
        if needle.as_ref().map(|n| text.contains(n.as_str())).unwrap_or(true) {
            out.push(root);
        }
    }
    for el in root.select(&sel) {
        if let Some(needle) = &needle {
            let text: String = el.text().collect::<Vec<_>>().join(" ");
            if !text.contains(needle.as_str()) {
                continue;
            }
        }
        out.push(el);
    }
    out
}

fn select_doc_elements<'a>(doc: &'a Html, selector: &str) -> Vec<ElementRef<'a>> {
    if let Some(parts) = selector.contains("||").then(|| super::legado::field_parts(selector, "||")).filter(|p| p.len() > 1) {
        for alt in parts {
            let found = select_doc_elements(doc, alt.trim());
            if !found.is_empty() {
                return found;
            }
        }
        return Vec::new();
    }
    if selector.matches(":eq(").count() > 32 {return vec![];}
    if let Some((base,index,tail))=indexed_step(selector) {
        return indexed_result(select_doc_elements(doc,base),index,tail);
    }
    let (base, needle) = parse_contains(selector);
    let Ok(sel) = Selector::parse(&base) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for el in doc.select(&sel) {
        if let Some(needle) = &needle {
            let text: String = el.text().collect::<Vec<_>>().join(" ");
            if !text.contains(needle.as_str()) {
                continue;
            }
        }
        out.push(el);
    }
    out
}

fn own_text(el: &ElementRef) -> String {
    let mut out = String::new();
    for child in el.children() {
        if let Some(text) = child.value().as_text() {
            out.push_str(text.text.as_ref());
        }
    }
    normalize_ws(&out)
}

fn extract_attr(el: &ElementRef, attr: &str) -> String {
    let attr = attr.strip_prefix("abs:").unwrap_or(attr);
    match attr {
        "text" => normalize_ws(&el.text().collect::<Vec<_>>().join(" ")),
        "ownText" | "own_text" => own_text(el),
        "textNodes" | "textnodes" | "text_nodes" => text_nodes(el),
        "html" => el.html(),
        "outerHtml" => el.html(),
        _ => el
            .value()
            .attr(attr)
            .map(|s| s.trim().to_string())
            .unwrap_or_default(),
    }
}

/// Legado `@textNodes`：收集所有后代文本节点，保留块级元素产生的换行。
fn text_nodes(el: &ElementRef) -> String {
    let mut out = String::new();
    for child in el.children() {
        walk_node(&child, &mut out);
    }
    out.trim().to_string()
}

// Evaluate every branch against the same row. Fallback tests extracted values,
// not just node presence. Branch cleanups precede the parent cleanup.
fn group_value(rule: &FieldRule, read: impl Fn(&FieldRule) -> String) -> String {
    let mut values = rule.parts.iter().map(read).filter(|v| !v.trim().is_empty());
    match rule.kind {
        ExtractKind::Fallback => values.next().unwrap_or_default(),
        ExtractKind::Concat => values.collect::<Vec<_>>().join("\n"),
        ExtractKind::Interleave => {
            let groups = values.collect::<Vec<_>>();
            let mut lines: Vec<_> = groups.iter()
                .map(|s| s.lines().map(str::trim).filter(|l| !l.is_empty()))
                .collect();
            let mut merged = Vec::new();
            while !lines.is_empty() {
                lines.retain_mut(|part| match part.next() {
                    Some(line) => { merged.push(line); true }
                    None => false,
                });
            }
            merged.join("\n")
        }
        _ => unreachable!(),
    }
}

/// 从某个列表项元素中提取字段。
pub fn extract_from_element(rule: &FieldRule, doc: &Html, el: Option<ElementRef>, base_url: &str) -> String {
    let raw = match rule.kind {
        ExtractKind::Template => {
            let Some(value) = super::template::expand(&rule.expr, None, base_url, false) else {return String::new()};
            value
        }
        ExtractKind::Const => rule.expr.clone(),
        ExtractKind::Regex => {
            let hay = el
                .as_ref()
                .map(|e| e.text().collect::<Vec<_>>().join(" "))
                .unwrap_or_else(|| doc.root_element().text().collect::<Vec<_>>().join(" "));
            return apply_regex(&hay, rule).trim().to_string();
        }
        ExtractKind::Css => {
            if rule.expr.is_empty() {
                if let Some(el) = el {
                    extract_attr(&el, rule.attr.as_deref().unwrap_or("text"))
                } else {
                    String::new()
                }
            } else {
                let elements = match el {
                    Some(e) => select_elements(e, &rule.expr),
                    None => select_doc_elements(doc, &rule.expr),
                };
                match elements.first() {
                    Some(first) => extract_attr(first, rule.attr.as_deref().unwrap_or("text")),
                    None => String::new(),
                }
            }
        }
        ExtractKind::Json => String::new(),
        ExtractKind::Concat | ExtractKind::Interleave | ExtractKind::Fallback => {
            group_value(rule, |part| extract_from_element(part, doc, el, base_url))
        }
    };
    let mut value = apply_regex(&raw, rule);
    if value.starts_with("//") {
        value = format!("https:{}", value);
    }
    value.trim().to_string()
}

// A chapter selector may refer to one container or to all paragraph nodes.
pub(super) fn chapter_text(rule: &FieldRule, doc: &Html) -> String {
    chapter_text_at(rule, doc, "")
}

pub(super) fn chapter_text_at(rule: &FieldRule, doc: &Html, base_url: &str) -> String {
    if rule.kind.is_group() {
        let raw = group_value(rule, |part| chapter_text_at(part, doc, base_url));
        return apply_regex(&raw, rule).trim().to_owned();
    }
    if rule.kind != ExtractKind::Css {
        return extract_from_doc(rule, doc, base_url);
    }
    let attr = rule.attr.as_deref().unwrap_or("text");
    let raw = select_doc_elements(doc, &rule.expr).iter()
        .map(|el| extract_attr(el, attr)).collect::<Vec<_>>().join("\n");
    apply_regex(&raw,rule).trim().to_owned()
}

/// 从整个文档中提取字段。
pub fn extract_from_doc(rule: &FieldRule, doc: &Html, base_url: &str) -> String {
    extract_from_element(rule, doc, None, base_url)
}

/// 从 JSON 中按点路径提取字段。
pub fn extract_from_json(rule: &FieldRule, json: &Value, base_url: &str) -> String {
    let raw = match rule.kind {
        // Legado also accepts bare relative keys for JSON rows.
        ExtractKind::Css if !rule.expr.is_empty() && rule.expr.chars().all(|c| c.is_alphanumeric() || "_.-".contains(c)) => {
            let mut key=rule.clone();
            key.kind=ExtractKind::Json;
            return extract_from_json(&key,json,base_url);
        }
        ExtractKind::Template => {
            let Some(value) = super::template::expand(&rule.expr, Some(json), base_url, false) else {return String::new()};
            value
        }
        ExtractKind::Json => json_path_get(json, &rule.expr)
            .map(|v| match v {
                Value::String(s) => s.clone(),
                Value::Null => String::new(),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                other => other.to_string(),
            })
            .unwrap_or_default(),
        ExtractKind::Const => rule.expr.clone(),
        ExtractKind::Concat | ExtractKind::Interleave | ExtractKind::Fallback => {
            group_value(rule, |part| extract_from_json(part, json, base_url))
        }
        _ => String::new(),
    };
    apply_regex(&raw, rule).trim().to_string()
}

pub(super) fn json_path_get<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = root;
    let trimmed = path.trim().trim_start_matches("$.").trim_start_matches('$');
    if trimmed.is_empty() {
        return Some(cur);
    }
    for seg in trimmed.split('.') {
        if seg.is_empty() {
            continue;
        }
        let mut name = seg;
        let mut indices = Vec::new();
        if let Some(bracket) = seg.find('[') {
            name = &seg[..bracket];
            let rest = &seg[bracket..];
            for part in rest.split('[').skip(1) {
                indices.push(part.strip_suffix(']')?);
            }
        }
        if !name.is_empty() {
            cur = cur.get(name)?;
        }
        for idx in indices {
            cur = if idx == "-1" { cur.as_array()?.last()? } else { cur.get(idx.parse::<usize>().ok()?)? };
        }
    }
    Some(cur)
}

/// 选择列表元素。返回 Vec<ElementRef>；如果选择器无法解析返回空。
pub fn select_list<'a>(doc: &'a Html, selector: &str) -> Vec<ElementRef<'a>> {
    select_doc_elements(doc, selector)
}

/// 将书源网址视为目录前缀。根路径从站点根目录展开，查询串保留原路径。
pub fn source_address(base: &str, raw: &str) -> Option<String> {
    let path = raw.trim();
    if path.starts_with("https://") || path.starts_with("http://") {
        return Some(path.to_owned());
    }
    if path.is_empty() || super::local_data::is_local_data(path)
        || path.starts_with("//") || path.starts_with(['#', '@', '<'])
        || path.contains('\\') || url::Url::parse(path).is_ok()
    {
        return None;
    }
    let mut site = url::Url::parse(base).ok()?;
    if !matches!(site.scheme(), "http" | "https") || !site.username().is_empty() || site.password().is_some() {
        return None;
    }
    if !path.starts_with(['/', '?']) && !site.path().ends_with('/') {
        site.path_segments_mut().ok()?.push("");
    }
    let target = site.join(path).ok()?;
    (site.origin() == target.origin()).then(|| target.to_string())
}

/// 规则直接给出的路径以书源为基址，网页提取的链接以响应最终地址为基址。
pub fn rule_address(base: &str, page: &str, rule: Option<&FieldRule>, raw: &str) -> String {
    if rule.is_some_and(|r| matches!(r.kind, ExtractKind::Const | ExtractKind::Template))
        || !(page.starts_with("http://") || page.starts_with("https://"))
    {
        if let Some(url) = source_address(base, raw) {
            return url;
        }
    }
    resolve_url(page, raw)
}

/// 把相对 URL 解析为绝对 URL。
pub fn resolve_url(base_url: &str, raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return String::new();
    }
    if raw.starts_with("http://") || raw.starts_with("https://") {
        return raw.to_string();
    }
    // 本地 data: JSON 交接地址原样保留，不参与相对地址解析
    if super::local_data::is_local_data(raw) {
        return raw.to_string();
    }
    if raw.starts_with("//") {
        return format!("https:{}", raw);
    }
    match url::Url::parse(base_url) {
        Ok(base) => base
            .join(raw)
            .map(|u| u.to_string())
            .unwrap_or_else(|_| raw.to_string()),
        Err(_) => raw.to_string(),
    }
}

fn is_block_tag(tag: &str) -> bool {
    matches!(
        tag,
        "p" | "div" | "li" | "ul" | "ol" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "section"
            | "article" | "blockquote" | "tr" | "pre" | "table"
    )
}

fn walk_node(node: &ego_tree::NodeRef<'_, Node>, out: &mut String) {
    match node.value() {
        Node::Text(t) => {
            out.push_str(t.text.as_ref());
        }
        Node::Element(el) => {
            let tag = el.name();
            if tag == "br" {
                out.push('\n');
                return;
            }
            if tag == "script" || tag == "style" {
                return;
            }
            for child in node.children() {
                walk_node(&child, out);
            }
            if is_block_tag(tag) {
                out.push('\n');
            }
        }
        _ => {
            for child in node.children() {
                walk_node(&child, out);
            }
        }
    }
}

/// HTML 片段转段落数组（自动处理 br / p / div 等块级换行）。
pub fn html_to_paragraphs(html: &str) -> Vec<String> {
    if html.trim().is_empty() {
        return Vec::new();
    }
    let fragment = Html::parse_fragment(html);
    let mut out = String::new();
    walk_node(&fragment.tree.root(), &mut out);
    let mut paragraphs = Vec::new();
    for line in out.split('\n') {
        let cleaned = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !cleaned.is_empty() {
            paragraphs.push(cleaned);
        }
    }
    paragraphs
}

pub fn paragraphs_to_text(paragraphs: &[String]) -> String {
    paragraphs.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rule_paths_use_source_directory_and_html_links_use_response_directory() {
        let base = "https://example.org/library";
        let page = "https://example.org/books/1/index.html";
        let rule = FieldRule { kind: ExtractKind::Const, ..Default::default() };
        assert_eq!(rule_address(base, page, Some(&rule), "toc"), "https://example.org/library/toc");
        assert_eq!(rule_address(base, page, None, "2.html"), "https://example.org/books/1/2.html");
        assert_eq!(rule_address(base, "data:application/json,{}", None, "cover.png"), "https://example.org/library/cover.png");
        assert_eq!(rule_address(base, page, None, ""), "");
        assert_eq!(source_address(base, "/login").unwrap(), "https://example.org/login");
        assert!(source_address(base, "//other.org/login").is_none());
    }

    #[test]
    fn resolves_relative_urls() {
        assert_eq!(
            resolve_url("https://book.washai.net/book/bookclass.html?k=a", "/book/123.html"),
            "https://book.washai.net/book/123.html"
        );
    }

    #[test]
    fn extracts_css_and_regex() {
        let doc = Html::parse_document(
            r#"<div id="bookList"><article class="classBookCard"><h3 class="classBookTitle"><a href="/book/123.html">灵植</a></h3><p class="classBookAuthor"><a>作者甲</a></p></article></div>"#,
        );
        let list = select_list(&doc, "#bookList > article");
        assert_eq!(list.len(), 1);
        let rule = FieldRule {
            parts: Vec::new(),
            kind: ExtractKind::Css,
            expr: "h3.classBookTitle > a".into(),
            attr: Some("href".into()),
            regex: Some("^/(.*)$".into()),
            replacement: Some("https://book.washai.net/$1".into()),
        };
        assert_eq!(
            extract_from_element(&rule, &doc, list.first().copied(), "https://book.washai.net"),
            "https://book.washai.net/book/123.html"
        );
        let name_rule = FieldRule {
            parts: Vec::new(),
            kind: ExtractKind::Css,
            expr: "h3.classBookTitle > a".into(),
            attr: Some("text".into()),
            regex: None,
            replacement: None,
        };
        assert_eq!(
            extract_from_element(&name_rule, &doc, list.first().copied(), ""),
            "灵植"
        );
    }

    #[test]
    fn supports_contains_selector() {
        let doc = Html::parse_document(
            r#"<div id="indexPager"><a class="pgBtn" href="/prev">上一页</a><a class="pgBtn" href="/next">下一页</a></div>"#,
        );
        let rule = FieldRule {
            parts: Vec::new(),
            kind: ExtractKind::Css,
            expr: "#indexPager a.pgBtn:contains(下一页)".into(),
            attr: Some("href".into()),
            regex: None,
            replacement: None,
        };
        assert_eq!(extract_from_doc(&rule, &doc, ""), "/next");
    }

    #[test]
    fn html_to_paragraphs_handles_blocks_and_br() {
        let p = html_to_paragraphs("<p>第一段</p><p>第二段<br/>换行</p>");
        assert_eq!(p, vec!["第一段", "第二段", "换行"]);
    }

    #[test]
    fn fallback_runs_after_branch_cleanup_before_group_cleanup() {
        let field: FieldRule = serde_json::from_value(serde_json::json!({
            "kind": "fallback", "expr": "", "regex": "^甲", "replacement": "首",
            "parts": [
                {"kind": "css", "expr": "i", "regex": "广告"},
                {"kind": "concat", "expr": "", "parts": [
                    {"kind": "css", "expr": "b"},
                    {"kind": "css", "expr": ".missing"},
                    {"kind": "css", "expr": "em"}
                ]}
            ]
        })).unwrap();
        let doc = Html::parse_document("<i>广告</i><b>甲</b><em>乙</em>");
        assert_eq!(extract_from_doc(&field, &doc, ""), "首\n乙");
        let doc = Html::parse_document("<i>首选</i><b>甲</b>");
        assert_eq!(extract_from_doc(&field, &doc, ""), "首选");
    }

    #[test]
    fn extracts_json_path() {
        let json: Value = serde_json::from_str(
            r#"{"code":200,"data":{"bookIndex":{"indexName":"第1章"},"contentHtml":"<p>正文</p>"}}"#,
        )
        .unwrap();
        let rule = FieldRule {
            parts: Vec::new(),
            kind: ExtractKind::Json,
            expr: "data.contentHtml".into(),
            attr: None,
            regex: None,
            replacement: None,
        };
        assert_eq!(extract_from_json(&rule, &json, ""), "<p>正文</p>");
    }
}