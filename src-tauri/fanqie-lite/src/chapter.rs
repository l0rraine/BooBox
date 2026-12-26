//! Single-chapter text path from fqapi-core's `endpoints/content.rs`.
//!
//! Only the primary `reading/reader/full/v` request is kept here. Batch,
//! legacy,图文, DH and CM fallbacks belong to the larger project and are not
//! compiled into this crate.

use serde_json::Value;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

use crate::crypto::decrypt_upstream;
use crate::device::{pool_crypto, register, DevicePool, MIN_POOL_SIZE};
use crate::sign::Manager;
use crate::upstream::http::API_BODY_LIMIT_BYTES;
use crate::upstream::{ClientError, UpstreamClient, UpstreamRequest};

const CONTENT_FULL_URL: &str = "https://api5-normal-sinfonlinec.fqnovel.com/reading/reader/full/v/";
const CHAPTER_BAG: &str = "iid={install_id}&device_id={device_id}&ac=wifi&channel=vivo_8662_64&aid=8662&app_name=novelread&version_code=74532&version_name=7.4.5.32&device_platform=android&os=android&ssmix=a&device_type=P30&device_brand=Huawei&language=zh&os_api=30&os_version=12&manifest_version_code=74532&resolution=1280*720&dpi=240&update_version_code=74532&host_abi=armeabi-v7a&cdid={cdid}&openudid={openudid}";
const READING_SEARCH_URL: &str =
    "https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/search/tab/v?";
const READING_SEARCH_BAG: &str = "&tab_name=store&pad_column_cover=0&is_first_enter_search=false&iid={install_id}&device_id={device_id}&ac=wifi&channel=xiaomi_1967_64&aid=1967&app_name=novelapp&version_code=65132&version_name=6.5.1.32&device_platform=android&os=android&ssmix=a&device_type=FRD-AL10&device_brand=honor&language=zh&os_api=28&os_version=9&manifest_version_code=65132&resolution=1080%2A1920&dpi=480&update_version_code=65132&pv_player=65132&gender=2&need_personal_recommend=1&player_so_load=1&is_android_pad_screen=0&host_abi=arm64-v8a&dragon_device_type=phone&rom_version=FRD-AL10%2B8.0.0.556%28C00%29&compliance_status=0";

/// The small, JSON-shaped result of one App chapter request. `content_html`
/// is the decrypted original; the caller is responsible for extracting plain
/// paragraphs and rejecting incomplete content.
#[derive(Debug, Clone)]
pub struct AppChapter {
    pub title: String,
    pub content_html: String,
    pub declared_words: Option<u64>,
    pub need_pay: bool,
    pub paid_flag: bool,
}

impl AppChapter {
    pub fn is_paid(&self) -> bool {
        self.need_pay || self.paid_flag
    }
}

pub struct FanqieLite {
    pool: Arc<DevicePool>,
    upstream: UpstreamClient,
    /// Set after a full refresh round still did not get a usable chapter.
    /// Keeps a genuinely invalid chapter from registering a new device pool on
    /// every retry.
    refresh_cooldown: Mutex<Option<Instant>>,
}

const REFRESH_COOLDOWN: Duration = Duration::from_secs(10 * 60);

/// Why a chapter payload could not be turned into usable content. A
/// `Retryable` rejection is the signal that upstream refused this device (as
/// opposed to a logical error about the book/chapter).
#[derive(Debug, Clone, PartialEq, Eq)]
enum ChapterRejection {
    Retryable(String),
    Fatal(String),
}

impl FanqieLite {
    /// Loads the encrypted pool at `pool_path` using a 32-byte `pool_key` and
    /// creates the signing client. The key is process-global in the upstream
    /// implementation, so callers should keep one key per process.
    pub async fn open(
        pool_path: impl AsRef<std::path::Path>,
        pool_key: Vec<u8>,
    ) -> Result<Self, String> {
        pool_crypto::provision_pool_key(pool_key)?;
        register::set_upstream_identity(crate::config::UpstreamIdentity::default().resolved());
        let pool = DevicePool::new(pool_path).await?;
        let upstream = UpstreamClient::new(pool.clone(), Manager::new())?;
        Ok(Self {
            pool,
            upstream,
            refresh_cooldown: Mutex::new(None),
        })
    }

    pub async fn device_count(&self) -> usize {
        self.pool.count().await
    }

    /// Registers only the missing identities up to the upstream minimum.
    pub async fn ensure_devices(&self) -> Result<usize, String> {
        let missing = MIN_POOL_SIZE.saturating_sub(self.pool.count().await);
        if missing > 0 {
            self.pool.refill(missing).await?;
        }
        Ok(self.pool.count().await)
    }

    /// Fetches one chapter through the same primary endpoint and signed-device
    /// flow as fqapi-core's `GET /api/v1/chapters/{item_id}` path.
    ///
    /// Upstream can refuse a persisted device at the business layer while
    /// still answering HTTP 200 (`code=0`, `content="Invalid"`, or an empty
    /// body). That is treated like a failed device: replace it, then try the
    /// next least-recently-used device. A full round is bounded by the pool
    /// size, and a failed round arms a cooldown before another can run.
    pub async fn fetch_chapter(&self, book_id: &str, item_id: &str) -> Result<AppChapter, String> {
        validate_numeric_id(book_id, "book_id")?;
        validate_numeric_id(item_id, "item_id")?;
        let url = format!("{CONTENT_FULL_URL}?{CHAPTER_BAG}&item_id={item_id}");
        let request = UpstreamRequest {
            method: Some("GET".to_string()),
            url,
            body: None,
            headers: vec![("User-Agent".to_string(), "com.dragon.read".to_string())],
            chapter_envelope: true,
        };
        let max_swaps = self.pool.count().await;
        let mut swaps = 0usize;
        let mut last_rejection: Option<String> = None;
        loop {
            let (raw, dev) = self
                .upstream
                .do_with_device_capped(&request, API_BODY_LIMIT_BYTES)
                .await
                .map_err(client_error_text)?;
            match parse_chapter_payload(&raw, &dev.secret_key) {
                Ok(chapter) => return Ok(chapter),
                Err(ChapterRejection::Fatal(message)) => return Err(message),
                Err(ChapterRejection::Retryable(message)) => {
                    last_rejection = Some(message);
                    if swaps >= max_swaps {
                        break;
                    }
                    {
                        let cooldown = self.refresh_cooldown.lock().await;
                        if cooldown.is_some_and(|at| at.elapsed() < REFRESH_COOLDOWN) {
                            break;
                        }
                    }
                    match self.pool.replace_failed(&dev.device_id).await {
                        Ok(_) => swaps += 1,
                        Err(error) => {
                            return Err(format!(
                                "{}；更换设备失败：{error}",
                                last_rejection.as_deref().unwrap_or("番茄 App 正文请求失败")
                            ));
                        }
                    }
                }
            }
        }
        let last_rejection = last_rejection.unwrap_or_else(|| "番茄 App 正文请求失败".to_string());
        if swaps > 0 {
            let mut cooldown = self.refresh_cooldown.lock().await;
            if cooldown.is_none_or(|at| at.elapsed() >= REFRESH_COOLDOWN) {
                *cooldown = Some(Instant::now());
            }
            return Err(format!(
                "{last_rejection}（已更换 {swaps} 个设备重试仍失败）"
            ));
        }
        Err(last_rejection)
    }

    /// Search books through the Fanqie app endpoint. Websites and apps can
    /// show different titles for the same book, so this complements the
    /// book source's normal search instead of replacing it.
    pub async fn search_books(&self, keyword: &str, offset: usize) -> Result<Vec<Value>, String> {
        let keyword = keyword.trim();
        if keyword.is_empty() {
            return Err("搜索关键词为空".into());
        }
        let encoded = url::form_urlencoded::byte_serialize(keyword.as_bytes()).collect::<String>();
        let url = format!(
            "{READING_SEARCH_URL}bookshelf_search_plan=4&offset={offset}&user_is_login=1&bookstore_tab=2&passback={offset}&query={encoded}&count=0&search_source=1&clicked_content=search_history&use_lynx=false&use_correct=true&tab_type=3{READING_SEARCH_BAG}"
        );
        let request = UpstreamRequest {
            method: Some("GET".to_string()),
            url,
            body: None,
            headers: vec![("User-Agent".to_string(), "com.dragon.read".to_string())],
            chapter_envelope: false,
        };
        let (raw, _) = self
            .upstream
            .do_with_device_capped(&request, API_BODY_LIMIT_BYTES)
            .await
            .map_err(client_error_text)?;
        let payload: Value = serde_json::from_slice(&raw)
            .map_err(|e| format!("search response is not JSON: {e}"))?;
        let code = payload.get("code").and_then(Value::as_i64).unwrap_or(0);
        if code != 0 {
            let message = payload
                .get("message")
                .or_else(|| payload.get("msg"))
                .and_then(Value::as_str)
                .unwrap_or("ERROR");
            return Err(format!(
                "search request rejected: code={code} message={message}"
            ));
        }
        let tabs = payload
            .get("search_tabs")
            .or_else(|| payload.pointer("/data/search_tabs"))
            .and_then(Value::as_array)
            .ok_or_else(|| "search response has no search_tabs".to_string())?;
        let tab = tabs
            .iter()
            .find(|tab| tab.get("tab_type").and_then(|v| v.as_str()) == Some("3"))
            .or_else(|| {
                tabs.iter()
                    .find(|tab| tab.get("tab_type").and_then(Value::as_i64) == Some(3))
            })
            .or_else(|| tabs.first())
            .ok_or_else(|| "search response has no tabs".to_string())?;
        let mut books = Vec::new();
        for cell in tab
            .get("data")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            match cell.get("book_data") {
                Some(Value::Array(items)) => books.extend(items.iter().cloned()),
                Some(Value::Object(_)) => {
                    if let Some(item) = cell.get("book_data") {
                        books.push(item.clone());
                    }
                }
                _ => {}
            }
        }
        Ok(books)
    }
}

fn validate_numeric_id(value: &str, name: &str) -> Result<(), String> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("invalid {name}"));
    }
    Ok(())
}

/// Turn a decoded chapter payload into [AppChapter]. Kept free of network
/// access so every rejection shape can be unit-tested.
fn parse_chapter_payload(raw: &[u8], secret_key: &str) -> Result<AppChapter, ChapterRejection> {
    let payload: Value = serde_json::from_slice(raw)
        .map_err(|_| ChapterRejection::Retryable("章节响应为空或不是 JSON".to_string()))?;
    let code = payload.get("code").and_then(Value::as_i64).unwrap_or(0);
    if code != 0 {
        let message = payload
            .get("message")
            .or_else(|| payload.get("msg"))
            .and_then(Value::as_str)
            .unwrap_or("ERROR");
        let message: String = message.chars().take(160).collect();
        let reason = format!("章节请求被上游拒绝：code={code} message={message}");
        return Err(if code == 110 {
            ChapterRejection::Retryable(reason)
        } else {
            ChapterRejection::Fatal(reason)
        });
    }
    let data = payload
        .get("data")
        .and_then(Value::as_object)
        .ok_or_else(|| ChapterRejection::Retryable("章节响应缺少 data".to_string()))?;
    let content = data.get("content").and_then(Value::as_str).unwrap_or("");
    if content.trim().is_empty() {
        return Err(ChapterRejection::Retryable(
            "章节响应没有正文内容".to_string(),
        ));
    }
    // v0.7.0 upstream treats this sentinel as "primary path refused; try a
    // fallback". Sending it to the base64 decoder only yields "Invalid
    // padding" and hides what actually happened.
    if content.trim() == "Invalid" {
        return Err(ChapterRejection::Retryable(
            "上游返回 Invalid 哨兵（当前设备被拒绝）".to_string(),
        ));
    }
    let crypt_status = data
        .get("crypt_status")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let content_html = if crypt_status == 2 {
        // Already plaintext; base64-decrypting it can only fail.
        content.to_string()
    } else {
        let plain = decrypt_upstream(content, secret_key)
            .map_err(|error| ChapterRejection::Retryable(format!("App 正文解密失败：{error}")))?;
        String::from_utf8(plain)
            .map_err(|_| ChapterRejection::Retryable("App 正文不是有效 UTF-8".to_string()))?
    };
    let novel = data.get("novel_data").and_then(Value::as_object);
    let declared_words = novel
        .and_then(|n| n.get("chapter_word_number"))
        .or_else(|| data.get("chapter_word_number"))
        .and_then(value_as_u64);
    let need_pay = novel
        .and_then(|n| n.get("need_pay"))
        .or_else(|| data.get("need_pay"))
        .is_some_and(positive_flag);
    let paid_flag = [
        "isPaidPublication",
        "isPaidStory",
        "isPaidChapter",
        "is_paid_publication",
        "is_paid_story",
        "is_paid_chapter",
    ]
    .iter()
    .any(|key| {
        data.get(*key)
            .or_else(|| novel.and_then(|n| n.get(*key)))
            .is_some_and(positive_flag)
    });
    Ok(AppChapter {
        title: data
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        content_html,
        declared_words,
        need_pay,
        paid_flag,
    })
}

fn positive_flag(value: &Value) -> bool {
    match value {
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_i64().is_some_and(|n| n != 0),
        Value::String(text) => {
            let text = text.trim();
            text.eq_ignore_ascii_case("true") || text.parse::<i64>().is_ok_and(|number| number != 0)
        }
        _ => false,
    }
}

fn value_as_u64(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
}

fn client_error_text(error: ClientError) -> String {
    match error {
        ClientError::DeviceFailed(m) => format!("upstream rejected the device: {m}"),
        ClientError::Transient { message, .. } => format!("temporary upstream failure: {message}"),
        ClientError::Http(m) | ClientError::Other(m) => m,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use serde_json::json;

    fn encoded(value: Value) -> Vec<u8> {
        serde_json::to_vec(&value).unwrap()
    }

    #[test]
    fn invalid_sentinel_is_retryable_and_never_reaches_decryption() {
        let error = parse_chapter_payload(
            &encoded(json!({
                "code": 0,
                "data": {"title": "第752章 测试", "content": "Invalid", "crypt_status": 2}
            })),
            "not-a-valid-key",
        )
        .unwrap_err();
        assert!(
            matches!(error, ChapterRejection::Retryable(ref message) if message.contains("Invalid")),
            "{error:?}"
        );
    }

    #[test]
    fn empty_or_missing_chapter_content_is_retryable() {
        for data in [
            json!({"content": ""}),
            json!({}),
            json!({"content": "  \n "}),
        ] {
            let error = parse_chapter_payload(
                &encoded(json!({"code": 0, "data": data})),
                "not-a-valid-key",
            )
            .unwrap_err();
            assert!(matches!(error, ChapterRejection::Retryable(_)), "{error:?}");
        }
    }

    #[test]
    fn crypt_status_two_uses_plaintext_without_decoding() {
        let chapter = parse_chapter_payload(
            &encoded(json!({
                "code": 0,
                "data": {
                    "title": "第752章 测试",
                    "content": "第一段。\n第二段。",
                    "crypt_status": 2,
                    "chapter_word_number": 8
                }
            })),
            "not-a-valid-key",
        )
        .unwrap();
        assert_eq!(chapter.content_html, "第一段。\n第二段。");
        assert_eq!(chapter.title, "第752章 测试");
        assert_eq!(chapter.declared_words, Some(8));
        assert!(!chapter.is_paid());
    }

    #[test]
    fn code_110_is_retryable_but_a_logical_rejection_is_fatal() {
        let retry = parse_chapter_payload(&encoded(json!({"code": 110, "message": "ERROR"})), "k")
            .unwrap_err();
        assert!(matches!(retry, ChapterRejection::Retryable(ref m) if m.contains("code=110")));

        let fatal = parse_chapter_payload(
            &encoded(json!({"code": 101004, "message": "该书不存在或已停止合作"})),
            "k",
        )
        .unwrap_err();
        assert!(matches!(fatal, ChapterRejection::Fatal(ref m) if m.contains("code=101004")));
    }

    #[test]
    fn non_json_body_and_broken_ciphertext_are_retryable() {
        let empty = parse_chapter_payload(b"", "00112233445566778899aabbccddeeff").unwrap_err();
        assert!(matches!(empty, ChapterRejection::Retryable(_)));

        let broken = parse_chapter_payload(
            &encoded(json!({"code": 0, "data": {"content": "AAAA", "crypt_status": 0}})),
            "00112233445566778899aabbccddeeff",
        )
        .unwrap_err();
        assert!(
            matches!(broken, ChapterRejection::Retryable(_)),
            "{broken:?}"
        );
    }

    #[test]
    fn normal_encrypted_payload_still_decrypts_and_keeps_flags() {
        let key = hex::decode("00112233445566778899aabbccddeeff").unwrap();
        let iv = [3u8; 16];
        let plain = "<p>第一段。</p><p>第二段。</p>";
        let encrypted = crate::crypto::aes_cbc_encrypt(
            &crate::crypto::pkcs7_pad(plain.as_bytes(), 16),
            &key,
            &iv,
        );
        let mut raw = iv.to_vec();
        raw.extend_from_slice(&encrypted);
        let content = base64::engine::general_purpose::STANDARD.encode(raw);
        let chapter = parse_chapter_payload(
            &encoded(json!({
                "code": 0,
                "data": {
                    "title": "第1章 测试",
                    "content": content,
                    "novel_data": {"chapter_word_number": "10", "need_pay": 0},
                    "isPaidPublication": false
                }
            })),
            "00112233445566778899aabbccddeeff",
        )
        .unwrap();
        assert_eq!(chapter.content_html, plain);
        assert_eq!(chapter.declared_words, Some(10));
        assert!(!chapter.is_paid());
    }
}
