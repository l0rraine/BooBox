//! 番茄（fanqienovel.com）保留的独立适配：网页登录入口、登录态识别与
//! 详情缺失时补全目录所需的书籍 ID、网页试读片段判定。
use crate::models::{BookSource, SavedCookie};
use scraper::Html;
use serde_json::Value;

pub const FANQIE_WEB_LOGIN_URL: &str = "https://fanqienovel.com/main/writer/login";

/// 部分有声版本的详情返回“查无此书”，但同一 bookId 的目录仍可用。
/// 只补齐原请求的 ID，目录地址和章节提取仍由书源规则决定。
pub(super) fn restore_directory_id(detail_url: &str, json: &mut Value) {
    if json["code"] != -1 || json["message"] != "查无此书" {
        return;
    }
    let Ok(url) = url::Url::parse(detail_url) else { return };
    if url.scheme() != "https" || url.host_str() != Some("fanqienovel.com")
        || url.path() != "/api/book/info"
    {
        return;
    }
    let Some((_, id)) = url.query_pairs().find(|(key, _)| key == "bookId") else { return };
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return;
    }
    if let Some(data) = json.get_mut("data").and_then(Value::as_object_mut) {
        data.entry("bookId").or_insert_with(|| Value::String(id.into_owned()));
    }
}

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
