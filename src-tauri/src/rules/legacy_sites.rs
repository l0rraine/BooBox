//! Frozen adapters for previously supported sources. New site logic belongs in source rules.
//! This module does not grant network access or execute source JavaScript.
use super::legado::strip_legado_options;
use crate::models::*;
use scraper::Html;
use serde_json::Value;

pub fn old_chapter_render(url: &str, cfg: &RenderOptions) -> bool {
    url.trim_end_matches('/') == "https://www.deqixss.com"
        && cfg.mode == "webview"
        && cfg.wait_for == "#chapter-content"
        && cfg.page_info.is_none()
        && cfg.timeout_ms == 45000
        && matches!(cfg.stable_ms, 2000 | 2500)
        && cfg.min_text_length == 20
}

// Only match the legacy layouts with known broken extraction chains. Keep
// the imported JSON untouched and never replace a user's CSS or render config.
pub(super) fn legacy_layout(value: &Value) -> Option<&'static str> {
    let url = value.get("bookSourceUrl")?.as_str()?.trim_end_matches('/');
    let search = value.get("ruleSearch")?;
    let toc = value.get("ruleToc")?;
    let content = value.get("ruleContent")?;
    if content.get("render").is_some() {
        return None;
    }
    match url {
        "https://m.qidian.com"
            if search["bookList"] == r#"//*[@class="y-list__item"]"#
                && search["bookUrl"] == r"{{@@a.0@href##chapter##book}}##\/0\/##.html"
                && toc["chapterList"] == ".y-list__item@a"
                && content["content"] == ".content@p@textNodes" =>
        {
            Some(include_str!("qidian.json"))
        }
        "https://www.deqixss.com"
            if search["bookList"] == "class.bookbox"
                && search["bookUrl"] == "class.bookname@a@href"
                && toc["chapterList"] == "#list-chapterAll@dd@a"
                && content["content"]
                    .as_str()?
                    .contains("/scripts/chapter.js.php")
                && value["searchUrl"]
                    .as_str()?
                    .starts_with("https://www.deqixss.com/modules/article/search.php,") =>
        {
            let (_, opts) = strip_legado_options(value["searchUrl"].as_str()?);
            let opts = opts?;
            if opts["method"] == "POST" && opts["body"] == "searchkey={{key}}&searchtype=all" {
                Some(include_str!("deqi.json"))
            } else {
                None
            }
        }
        _ => None,
    }
}

pub(super) fn front_guard_layout(
    base: &str,
    content: &mut ContentRule,
    content_val: &Value,
    report: &mut ConversionReport,
) -> Option<FrontGuardConfig> {
    let mut front_guard: Option<FrontGuardConfig> = None;
    let host = url::Url::parse(&base)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
        .unwrap_or_default();
    if host == "washai.net" || host.ends_with(".washai.net") {
        // 书海阁：正文由 FrontGuard 适配接口获取
        *content = ContentRule {
            render: None,
            title: Some(FieldRule {
                parts: Vec::new(),
                kind: ExtractKind::Json,
                expr: "data.bookIndex.indexName".into(),
                attr: None,
                regex: None,
                replacement: None,
            }),
            content: FieldRule {
                parts: Vec::new(),
                kind: ExtractKind::Json,
                expr: "data.contentHtml".into(),
                attr: None,
                regex: None,
                replacement: None,
            },
            next_url: None,
        };
        front_guard = Some(FrontGuardConfig {
            base_url: base.to_owned(),
            ..Default::default()
        });
        report.summary.push("检测到书海阁（book.washai.net）：已启用内置 FrontGuard 原生适配，正文通过 /book/queryReadPage 接口获取（含浏览器证明与滑块验证码自动处理）".into());
        report.field_mappings.push(FieldMapping {
            field: "ruleContent.content".into(),
            original: content_val["content"].as_str().unwrap_or_default().into(),
            converted: "json: data.contentHtml（POST/GET /book/queryReadPage）".into(),
            status: "adapted".into(),
            note: "由 FrontGuard 原生适配替换".into(),
        });
        report.field_mappings.push(FieldMapping {
            field: "ruleContent.title".into(),
            original: content_val["title"].as_str().unwrap_or_default().into(),
            converted: "json: data.bookIndex.indexName".into(),
            status: "adapted".into(),
            note: "由 FrontGuard 原生适配替换".into(),
        });
    }

    front_guard
}

pub(super) fn upgrade_render(base: &str, content: &mut ContentRule, report: &mut ConversionReport) {
    if let Some(cfg) = content
        .render
        .as_mut()
        .filter(|cfg| old_chapter_render(base, cfg))
    {
        cfg.auto_scroll = true;
        cfg.page_info = Some("h1.pt10".into());
        cfg.stable_ms = 900;
        cfg.min_text_length = 1;
        report
            .summary
            .push("动态正文按页滚动加载，并根据章名中的页数合并。".into());
    }
}

pub const FANQIE_WEB_LOGIN_URL: &str = "https://fanqienovel.com/main/writer/login";

pub fn default_login_url(source: &BookSource) -> Option<&'static str> {
    let host = url::Url::parse(&source.url)
        .ok()
        .and_then(|url| url.host_str().map(|host| host.to_ascii_lowercase()))?;
    (host == "fanqienovel.com" || host.ends_with(".fanqienovel.com"))
        .then_some(FANQIE_WEB_LOGIN_URL)
}

/// Older builds cached the short login-gated excerpt that a Fanqie book source
/// appended to its text. That cache must not hide the current web-preview
/// explanation, so the reader treats it as stale and fetches the chapter again.
pub fn cached_content_is_login_gated(source: &BookSource, content: &str) -> bool {
    if default_login_url(source).is_none() {
        return false;
    }
    ["【未登录：番茄", "只返回片段", "本章是登录后才能阅读的章节"]
        .iter()
        .any(|marker| content.contains(marker))
}

/// Fanqie sets a few different auth-cookie names depending on the login route.
/// Their presence, rather than the login page's ordinary visitor cookies,
/// distinguishes a completed login from simply closing the login window.
pub fn login_cookies_authenticated(source: &BookSource, cookies: &[SavedCookie]) -> bool {
    if default_login_url(source).is_none() {
        return !cookies.is_empty();
    }
    cookies.iter().any(|cookie| {
        matches!(
            cookie.name.as_str(),
            "sessionid" | "sessionid_ss" | "sid_tt" | "sid_guard"
        )
    })
}

fn json_flag(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "true" | "1" | "yes"
        ),
        _ => false,
    }
}

fn json_u64(value: &Value) -> Option<u64> {
    match value {
        Value::Number(value) => value
            .as_u64()
            .or_else(|| value.as_f64().filter(|n| *n >= 0.0).map(|n| n as u64)),
        Value::String(value) => value.trim().parse().ok(),
        _ => None,
    }
}

fn json_positive_number(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value > 0.0),
        Some(Value::String(value)) => value.trim().parse::<f64>().is_ok_and(|value| value > 0.0),
        _ => false,
    }
}

fn find_chapter_payload(value: &Value) -> Option<&Value> {
    if let Some(object) = value.as_object() {
        if object.contains_key("isChapterLock") && object.contains_key("chapterWordNumber") {
            return Some(value);
        }
        for child in object.values() {
            if let Some(found) = find_chapter_payload(child) {
                return Some(found);
            }
        }
    } else if let Some(array) = value.as_array() {
        for child in array {
            if let Some(found) = find_chapter_payload(child) {
                return Some(found);
            }
        }
    }
    None
}

fn embedded_chapter_payload(text: &str) -> Option<Value> {
    const MARKER: &str = "__INITIAL_STATE__";
    let mut cursor = 0;
    while let Some(relative) = text[cursor..].find(MARKER) {
        let marker_at = cursor + relative;
        cursor = marker_at + MARKER.len();
        let tail = &text[cursor..];
        let Some(equals) = tail.find('=') else { break };
        let after_equals = &tail[equals + 1..];
        let Some(value_offset) = after_equals.find('{').or_else(|| after_equals.find('[')) else {
            continue;
        };
        let start = cursor + equals + 1 + value_offset;
        let mut values = serde_json::Deserializer::from_str(&text[start..]).into_iter::<Value>();
        if let Some(Ok(value)) = values.next() {
            return Some(value);
        }
    }
    None
}

fn page_chapter_payload(text: &str) -> Option<Value> {
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    if trimmed.starts_with(['{', '[']) {
        if let Ok(value) = serde_json::from_str(trimmed) {
            return Some(value);
        }
    }
    embedded_chapter_payload(text)
}

fn visible_html_char_count(html: &str) -> usize {
    Html::parse_fragment(html)
        .root_element()
        .text()
        .flat_map(str::chars)
        .filter(|ch| !ch.is_whitespace())
        .count()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ChapterAccess {
    WebPreview,
    Paid,
}

/// Read the locking state issued by Fanqie's own reader payload instead of
/// trusting text appended by a particular book-source script. The same page
/// can be turned into many different rule outputs; the server flags and the
/// declared chapter length are common to all of them.
pub(super) fn fanqie_chapter_access(text: &str) -> Option<ChapterAccess> {
    let payload = page_chapter_payload(text)?;
    let chapter = find_chapter_payload(&payload)?;
    let object = chapter.as_object()?;
    if !json_flag(object.get("isChapterLock")) {
        return None;
    }
    let declared_chars = object.get("chapterWordNumber").and_then(json_u64)?;
    if declared_chars == 0 {
        return None;
    }
    let returned_chars = object
        .get("content")
        .and_then(Value::as_str)
        .map(visible_html_char_count)
        .unwrap_or(0);
    // A chapter can keep isChapterLock=true after signing in while carrying
    // the full text. Only treat it as a preview when the returned body is
    // actually a fragment of the length declared by the server.
    if returned_chars as f64 >= declared_chars as f64 * 0.6 {
        return None;
    }
    let paid = json_positive_number(object.get("needPay"))
        || json_flag(object.get("isPaidPublication"))
        || json_flag(object.get("isPaidStory"))
        || json_flag(object.get("isPaidChapter"));
    Some(if paid {
        ChapterAccess::Paid
    } else {
        ChapterAccess::WebPreview
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn adapter_requires_a_real_host_boundary() {
        for (host, expected) in [
            ("book.washai.net", true),
            ("notwashai.net", false),
            ("washai.net.example.org", false),
        ] {
            let (rule, _) = crate::rules::legado::convert_legado(&serde_json::json!({
                "bookSourceName":"demo", "bookSourceUrl":format!("https://{host}")
            }))
            .unwrap();
            assert_eq!(rule.front_guard.is_some(), expected);
        }
    }
}
