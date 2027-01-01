//! Experimental Android and Windows bridge to the trimmed Fanqie App text client.
//!
//! This module keeps no port and no HTTP server. The device pool, signing and
//! single-chapter request all happen in-process through `fanqie-lite`.

use crate::models::{Chapter, SearchItem, SourceRecord};
use crate::rules::extract::{extract_from_json, resolve_url};
use crate::rules::engine::FetchedContent;
use fanqie_lite::FanqieLite;
use scraper::{Html, Selector};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

pub(crate) fn should_fetch_preview(error: &str) -> bool {
    cfg!(any(target_os = "android", target_os = "windows"))
        && error.starts_with(crate::rules::engine::WEB_PREVIEW_PREFIX)
}

const INIT_TIMEOUT: Duration = Duration::from_secs(45);

/// Lazily initialised, per-application Fanqie client. No work is done until a
/// Fanqie chapter falls back from the web preview error.
#[derive(Clone)]
pub struct Manager {
    inner: Arc<Mutex<Option<Arc<FanqieLite>>>>,
    data_dir: Arc<PathBuf>,
}

impl Manager {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(None)),
            data_dir: Arc::new(data_dir.into()),
        }
    }

    async fn client(&self) -> Result<Arc<FanqieLite>, String> {
        if let Some(client) = self.inner.lock().await.as_ref() {
            return Ok(client.clone());
        }
        let mut slot = self.inner.lock().await;
        if let Some(client) = slot.as_ref() {
            return Ok(client.clone());
        }
        let data_dir = self.data_dir.as_ref().clone();
        let create = tokio::task::spawn_blocking(move || prepare_dir_and_key(&data_dir));
        let (pool_path, pool_key) = create
            .await
            .map_err(|_| "番茄 App 设备目录初始化失败".to_string())?
            .map_err(|_| "番茄 App 设备目录初始化失败".to_string())?;
        let client = tokio::time::timeout(INIT_TIMEOUT, FanqieLite::open(&pool_path, pool_key))
            .await
            .map_err(|_| "番茄 App 设备注册超时".to_string())?
            .map_err(|_| "番茄 App 设备加载失败".to_string())?;
        tokio::time::timeout(INIT_TIMEOUT, client.ensure_devices())
            .await
            .map_err(|_| "番茄 App 设备注册超时".to_string())?
            .map_err(|_| "番茄 App 设备注册失败".to_string())?;
        let client = Arc::new(client);
        *slot = Some(client.clone());
        Ok(client)
    }

    pub(crate) async fn resolve_preview(
        &self,
        book_url: &str,
        chapter: &Chapter,
        web_error: &str,
    ) -> Result<FetchedContent, String> {
        self.fetch_preview_chapter(book_url, chapter)
            .await
            .map_err(|error| format!("{web_error}；App 正文回退失败：{error}"))
    }

    /// Called only after the normal web source has returned the known Fanqie
    /// preview error. Success is cached by the normal chapter cache path.
    async fn fetch_preview_chapter(
        &self,
        book_url: &str,
        chapter: &Chapter,
    ) -> Result<FetchedContent, String> {
        let (book_id, item_id) = ids_from_urls(book_url, &chapter.url)
            .ok_or_else(|| "无法从番茄链接取得书籍或章节 ID".to_string())?;
        let client = self.client().await?;
        let raw = client
            .fetch_chapter(&book_id, &item_id)
            .await
            .map_err(|error| format!("番茄 App 正文请求失败：{error}"))?;
        chapter_from_app(raw, &chapter.title)
    }

    /// Search through the Fanqie app index. The app can show a different
    /// title for the same book id than the website; the caller keeps only
    /// exact-title rows from both clients and merges them by book id.
    pub async fn search_items(
        &self,
        source: &SourceRecord,
        keyword: &str,
    ) -> Result<Vec<SearchItem>, String> {
        let client = self.client().await?;
        let rows = client.search_books(keyword, 0).await?;
        Ok(rows
            .iter()
            .filter_map(|row| app_search_item(source, row))
            .collect())
    }
}

fn json_text(value: Option<&serde_json::Value>) -> String {
    match value {
        Some(serde_json::Value::String(text)) => text.clone(),
        Some(serde_json::Value::Number(number)) => number.to_string(),
        Some(serde_json::Value::Bool(flag)) => flag.to_string(),
        _ => String::new(),
    }
}

fn first_text(row: &serde_json::Value, keys: &[&str]) -> String {
    keys.iter()
        .map(|key| json_text(row.get(*key)))
        .find(|text| !text.trim().is_empty())
        .unwrap_or_default()
}

fn format_word_count(raw: &str) -> String {
    let raw = raw.trim();
    match raw.parse::<u64>() {
        Ok(n) if n >= 10_000 => format!("{:.1}万字", n as f64 / 10_000.0),
        Ok(n) if n > 0 => format!("{n}字"),
        Ok(_) => String::new(),
        Err(_) => raw.to_string(),
    }
}

fn app_search_item(source: &SourceRecord, row: &serde_json::Value) -> Option<SearchItem> {
    let book_id = first_text(row, &["book_id", "bookId", "id"]);
    let raw_name = first_text(row, &["book_name", "bookName", "title", "name"]);
    if book_id.is_empty() && raw_name.is_empty() {
        return None;
    }
    // The source's search rules were written for the website result shape.
    // Add the handful of aliases used there before applying those rules.
    let mut normalized = row.clone();
    if let Some(object) = normalized.as_object_mut() {
        object
            .entry("book_id".to_string())
            .or_insert_with(|| serde_json::Value::String(book_id.clone()));
        if !raw_name.is_empty() {
            object
                .entry("title".to_string())
                .or_insert_with(|| serde_json::Value::String(raw_name.clone()));
            object
                .entry("book_name".to_string())
                .or_insert_with(|| serde_json::Value::String(raw_name.clone()));
        }
    }
    let base = "https://fanqienovel.com/";
    let field = |rule: Option<&crate::models::FieldRule>| -> String {
        rule.map(|rule| extract_from_json(rule, &normalized, base))
            .unwrap_or_default()
    };
    let name = {
        let from_rule = field(Some(&source.rule.search.name));
        if from_rule.trim().is_empty() { raw_name.clone() } else { from_rule }
    }
    .trim()
    .to_string();
    if name.is_empty() {
        return None;
    }
    let mut book_url = {
        let raw = field(Some(&source.rule.search.book_url));
        if raw.trim().is_empty() {
            format!("https://fanqienovel.com/api/book/info?bookId={book_id}")
        } else {
            resolve_url(base, &raw)
        }
    };
    if book_url.trim().is_empty() {
        return None;
    }
    book_url = book_url.trim().to_string();
    let cover = {
        let from_rule = field(source.rule.search.cover_url.as_ref());
        if from_rule.trim().is_empty() {
            first_text(row, &["thumb_url", "thumbUrl", "cover_url", "coverUrl"])
        } else {
            resolve_url(base, &from_rule)
        }
    };
    let intro = {
        let from_rule = field(source.rule.search.intro.as_ref());
        if from_rule.trim().is_empty() {
            first_text(row, &["abstract", "intro", "description"])
        } else {
            from_rule
        }
    };
    let author = {
        let from_rule = field(source.rule.search.author.as_ref());
        if from_rule.trim().is_empty() {
            first_text(row, &["author", "author_name", "authorName"])
        } else {
            from_rule
        }
    };
    let kind = {
        let from_rule = field(source.rule.search.kind.as_ref());
        if from_rule.trim().is_empty() {
            first_text(row, &["category", "kind", "category_name", "categoryName"])
        } else {
            from_rule
        }
    };
    let word_count = {
        let from_rule = field(source.rule.search.word_count.as_ref());
        if from_rule.trim().is_empty() {
            format_word_count(&first_text(
                row,
                &["word_number", "wordNumber", "word_count", "wordCount"],
            ))
        } else {
            from_rule
        }
    };
    let last_chapter = {
        let from_rule = field(source.rule.search.last_chapter.as_ref());
        if from_rule.trim().is_empty() {
            first_text(
                row,
                &[
                    "last_chapter_title",
                    "lastChapterTitle",
                    "last_chapter_name",
                    "lastChapterName",
                ],
            )
        } else {
            from_rule
        }
    };
    Some(SearchItem {
        source_id: source.id.clone(),
        source_name: source.name.clone(),
        book_url,
        name,
        author: author.trim().to_string(),
        cover,
        kind: kind.trim().to_string(),
        word_count: word_count.trim().to_string(),
        last_chapter: last_chapter.trim().to_string(),
        intro: intro.trim().to_string(),
    })
}

fn prepare_dir_and_key(dir: &Path) -> Result<(PathBuf, Vec<u8>), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create data dir: {e}"))?;
    let key_path = dir.join("pool.key");
    let key = match std::fs::read(&key_path) {
        Ok(bytes) if bytes.len() == 32 => bytes,
        Ok(_) => return Err("invalid pool key length".to_string()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut key = vec![0u8; 32];
            rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut key);
            write_private_file(&key_path, &key)?;
            key
        }
        Err(err) => return Err(format!("read pool key: {err}")),
    };
    Ok((dir.join("device_pool.json"), key))
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|e| format!("create private key file: {e}"))?;
    file.write_all(bytes)
        .map_err(|e| format!("write private key file: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("sync private key file: {e}"))
}

fn is_fanqie_host(url: &url::Url) -> bool {
    url.host_str().is_some_and(|host| {
        let host = host.to_ascii_lowercase();
        host == "fanqienovel.com" || host.ends_with(".fanqienovel.com")
    })
}

fn numeric_after(url: &url::Url, allowed_first: &[&str]) -> Option<String> {
    if !is_fanqie_host(url) {
        return None;
    }
    let segments: Vec<&str> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    let mut iter = segments.iter();
    while let Some(segment) = iter.next() {
        if allowed_first
            .iter()
            .any(|name| segment.eq_ignore_ascii_case(name))
        {
            if let Some(next) = iter.next() {
                if next.bytes().all(|b| b.is_ascii_digit()) && !next.is_empty() {
                    return Some((*next).to_string());
                }
            }
        }
    }
    url.query_pairs()
        .find(|(key, value)| {
            matches!(key.as_ref(), "book_id" | "item_id" | "bookId" | "itemId")
                && !value.is_empty()
                && value.bytes().all(|b| b.is_ascii_digit())
        })
        .map(|(_, value)| value.into_owned())
}

/// Book id of a Fanqie book URL (`/page/{book_id}` or any URL carrying a
/// `bookId` / `book_id` query parameter).
pub(crate) fn book_id_from_url(book_url: &str) -> Option<String> {
    let url = url::Url::parse(book_url).ok()?;
    numeric_after(&url, &["page", "book"])
}

/// Parse the official Fanqie URLs kept by the existing book source:
/// `/page/{book_id}` and `/reader/{item_id}`. Query-id forms are accepted as a
/// fallback. Both URLs must belong to `fanqienovel.com` (or a subdomain).
pub(crate) fn ids_from_urls(book_url: &str, chapter_url: &str) -> Option<(String, String)> {
    let book = url::Url::parse(book_url).ok()?;
    let chapter = url::Url::parse(chapter_url).ok()?;
    let book_id = numeric_after(&book, &["page", "book"])?;
    let item_id = numeric_after(&chapter, &["reader", "show"])?;
    Some((book_id, item_id))
}

fn extract_paragraphs(html: &str) -> Result<Vec<String>, String> {
    let document = Html::parse_document(html);
    let selector = Selector::parse("p").map_err(|_| "内置段落选择器无效".to_string())?;
    let paragraphs: Vec<String> = document
        .select(&selector)
        .map(|element| {
            element
                .text()
                .collect::<String>()
                .replace(['\u{200b}', '\u{feff}'], "")
                .trim()
                .to_string()
        })
        .filter(|paragraph| !paragraph.is_empty())
        .collect();
    if paragraphs.is_empty() {
        // crypt_status=2 responses carry plaintext without <p> wrappers.
        // Fall back to the parsed text's own lines so those chapters remain
        // readable instead of being rejected as empty.
        let text = document.root_element().text().collect::<String>();
        let lines: Vec<String> = text
            .lines()
            .map(|line| {
                line.replace(['\u{200b}', '\u{feff}'], "")
                    .trim()
                    .to_string()
            })
            .filter(|line| !line.is_empty())
            .collect();
        if lines.is_empty() {
            return Err("App 正文里没有可读段落".to_string());
        }
        return Ok(lines);
    }
    Ok(paragraphs)
}

fn visible_chars(texts: &[String]) -> usize {
    texts
        .iter()
        .flat_map(|text| text.chars())
        .filter(|ch| !ch.is_whitespace() && !matches!(ch, '\u{200b}' | '\u{feff}'))
        .count()
}

fn has_bad_glyphs(texts: &[String]) -> bool {
    texts.iter().any(|text| {
        text.chars()
            .any(|ch| matches!(ch, '\u{e000}'..='\u{f8ff}' | '\u{fffd}'))
    })
}

/// Turn the decrypted App chapter into BooBox's text shape, rejecting paid,
/// empty, truncated or corrupted results before anything can reach the cache.
pub(crate) fn chapter_from_app(
    raw: fanqie_lite::AppChapter,
    title_hint: &str,
) -> Result<FetchedContent, String> {
    if raw.is_paid() {
        return Err("本章在番茄 App 中为付费章节".to_string());
    }
    let paragraphs = extract_paragraphs(&raw.content_html)?;
    if has_bad_glyphs(&paragraphs) {
        return Err("App 正文包含无法解码的字符".to_string());
    }
    let actual = visible_chars(&paragraphs);
    if let Some(declared) = raw.declared_words {
        if declared > 0 && (actual as u64) < declared {
            return Err(format!("App 正文不完整（{actual}/{declared} 字），未保存"));
        }
    }
    let title = if raw.title.trim().is_empty() {
        title_hint.to_string()
    } else {
        raw.title
    };
    Ok(FetchedContent {
        title,
        content: paragraphs.join("\n"),
        paragraphs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(html: &str, declared: Option<u64>) -> fanqie_lite::AppChapter {
        fanqie_lite::AppChapter {
            title: "第11章 测试".to_string(),
            content_html: html.to_string(),
            declared_words: declared,
            need_pay: false,
            paid_flag: false,
        }
    }

    #[test]
    fn fallback_only_for_web_previews() {
        assert_eq!(
            should_fetch_preview("bb-web-preview::试读"),
            cfg!(any(target_os = "windows", target_os = "android"))
        );
        assert!(!should_fetch_preview("本章是付费章节"));
        assert!(!should_fetch_preview("bb-login::请登录"));
        assert!(!should_fetch_preview("请求超时"));
    }

    #[test]
    fn parses_only_official_fanqie_urls() {
        let ids = ids_from_urls(
            "https://fanqienovel.com/page/7276384138653862966",
            "https://fanqienovel.com/reader/7279983198358995456",
        );
        assert_eq!(
            ids,
            Some((
                "7276384138653862966".to_string(),
                "7279983198358995456".to_string()
            ))
        );
        assert!(ids_from_urls(
            "https://example.com/page/7276384138653862966",
            "https://fanqienovel.com/reader/7279983198358995456"
        )
        .is_none());
        assert!(ids_from_urls(
            "https://fanqienovel.com/page/7276384138653862966",
            "https://fanqienovel.com/reader/not-a-number"
        )
        .is_none());
    }

    #[test]
    fn extracts_body_paragraphs_not_heading_or_style() {
        let html = r#"<!DOCTYPE html><html><head><style>.x { font-size: 20px }</style></head><body><h1>第11章 测试</h1><p idx="0"><blk>第一段文字。</blk></p><p idx="1"><blk>第二段文字！</blk></p></body></html>"#;
        let fetched = chapter_from_app(raw(html, Some(10)), "ignored").unwrap();
        assert_eq!(fetched.paragraphs, vec!["第一段文字。", "第二段文字！"]);
        assert_eq!(fetched.title, "第11章 测试");
        assert_eq!(fetched.content, "第一段文字。\n第二段文字！");
    }

    #[test]
    fn rejects_truncated_paid_or_garbled_results() {
        let html = r#"<html><body><p>短</p></body></html>"#;
        assert!(chapter_from_app(raw(html, Some(2000)), "t").is_err());

        let mut paid = raw(html, Some(1));
        paid.need_pay = true;
        assert!(chapter_from_app(paid, "t").is_err());

        let garbled = r#"<html><body><p>正常正文&#xE000;。</p></body></html>"#;
        assert!(chapter_from_app(raw(garbled, None), "t").is_err());
    }

    #[test]
    fn accepts_full_text_even_with_zero_width_markers() {
        let html = "<html><body><h1>标题</h1><p>第一段。</p><p>第二段\u{200b}！</p></body></html>";
        let fetched = chapter_from_app(raw(html, Some(8)), "t").unwrap();
        assert_eq!(visible_chars(&fetched.paragraphs), 8);
        assert_eq!(fetched.paragraphs[1], "第二段！");
    }

    #[test]
    fn plaintext_without_paragraph_tags_splits_by_line() {
        let text = "第一段。\n第二段。\n\n第三段。";
        let fetched = chapter_from_app(raw(text, Some(12)), "t").unwrap();
        assert_eq!(fetched.paragraphs, vec!["第一段。", "第二段。", "第三段。"]);
        assert_eq!(fetched.content, "第一段。\n第二段。\n第三段。");
    }

    #[test]
    fn formats_app_search_word_counts_like_the_search_list() {
        assert_eq!(format_word_count("3201288"), "320.1万字");
        assert_eq!(format_word_count("5000"), "5000字");
        assert_eq!(format_word_count(""), "");
    }

    #[tokio::test]
    #[ignore = "contacts upstream and registers a temporary anonymous device pool"]
    async fn live_fallback_returns_full_chapter_text() {
        let dir = tempfile::tempdir().unwrap();
        let manager = Manager::new(dir.path().join("fanqie_app"));
        let book_url = "https://fanqienovel.com/page/7276384138653862966";
        for (chapter_no, item_id, declared) in [
            (11, "7279983198358995456", 2057usize),
            (1000, "7441233399940907582", 2083usize),
            (1922, "7630762849136017982", 6630usize),
        ] {
            let chapter = Chapter {
                idx: chapter_no,
                title: format!("第{chapter_no}章"),
                url: format!("https://fanqienovel.com/reader/{item_id}"),
            };
            let fetched = manager
                .fetch_preview_chapter(book_url, &chapter)
                .await
                .unwrap();
            assert_eq!(visible_chars(&fetched.paragraphs), declared);
            assert_eq!(fetched.content.lines().count(), fetched.paragraphs.len());
            println!(
                "chapter={chapter_no} chars={declared} paragraphs={}",
                fetched.paragraphs.len()
            );
        }
    }
}
