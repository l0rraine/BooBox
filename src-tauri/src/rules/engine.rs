use crate::models::*;
use crate::rules::extract::{
    extract_from_doc, extract_from_element, extract_from_json, html_to_paragraphs, resolve_url,
    select_list,
};
use crate::rules::front_guard::{self, GuardState, DEFAULT_UA};
use reqwest::cookie::Jar;
use reqwest::Client;
use scraper::Html;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub struct EngineContext<'a> {
    pub client: &'a Client,
    pub guard: &'a GuardState,
    pub settings: &'a AppSettings,
}

pub struct FetchedPage {
    pub final_url: String,
    pub text: String,
    pub status: u16,
    pub attempts: u32,
    pub ms: u64,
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

fn render_template(tpl: &str, key: &str, page: Option<&str>) -> String {
    let encoded_key: String = url::form_urlencoded::byte_serialize(key.as_bytes()).collect();
    let mut out = tpl
        .replace("{{key}}", &encoded_key)
        .replace("{{searchKey}}", &encoded_key);
    if let Some(p) = page {
        out = out.replace("{{page}}", p);
    }
    out
}

pub async fn get_html(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    url: &str,
) -> Result<FetchedPage, String> {
    let timeout_ms = source.timeout_ms.unwrap_or(ctx.settings.timeout_ms).clamp(3000, 120000);
    let retries = source.max_retries.unwrap_or(ctx.settings.max_retries).min(4);
    let mut last_err = String::new();
    let started = Instant::now();
    let mut attempts = 0u32;
    for attempt in 0..=retries {
        attempts = attempt + 1;
        let mut builder = ctx
            .client
            .get(url)
            .timeout(Duration::from_millis(timeout_ms))
            .header("User-Agent", source_ua(source))
            .header(
                "Accept",
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            )
            .header("Accept-Language", "zh-CN,zh;q=0.9");
        for (k, v) in &source.header {
            if !k.eq_ignore_ascii_case("user-agent") {
                builder = builder.header(k, v);
            }
        }
        match builder.send().await {
            Ok(resp) => {
                let status = resp.status();
                let final_url = resp.url().to_string();
                let text = resp.text().await.unwrap_or_default();
                if status.is_success() && !text.trim().is_empty() {
                    return Ok(FetchedPage {
                        final_url,
                        text,
                        status: status.as_u16(),
                        attempts,
                        ms: started.elapsed().as_millis() as u64,
                    });
                }
                last_err = format!("HTTP {}（{} 字节）", status.as_u16(), text.len());
                if !(status.is_server_error() || status.as_u16() == 429) && !status.is_success() {
                    // 4xx 不重试
                    break;
                }
            }
            Err(e) => {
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
    if source.search.url.is_empty() {
        return Err("书源未配置 searchUrl".into());
    }
    let rendered = render_template(&source.search.url, keyword, Some("1"));
    let url = if rendered.starts_with("http://") || rendered.starts_with("https://") {
        rendered
    } else {
        resolve_url(&source.url, &rendered)
    };
    let page = get_html(ctx, source, &url).await?;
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
    Ok(items)
}

pub async fn fetch_detail(
    ctx: &EngineContext<'_>,
    source: &BookSource,
    book_url: &str,
) -> Result<BookInfoData, String> {
    let page = get_html(ctx, source, book_url).await?;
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
        let page = get_html(ctx, source, &current).await?;
        pages += 1;
        let doc = Html::parse_document(&page.text);
        let list = select_list(&doc, &source.toc.list);
        if list.is_empty() && pages == 1 && chapters.is_empty() {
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
        if next.is_empty() || next == current || visited.contains(&next) {
            break;
        }
        current = next;
    }
    if chapters.is_empty() {
        return Err("目录为空".into());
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
    if let Some(_cfg) = &source.front_guard {
        let c = front_guard::fetch_content(ctx.client, ctx.guard, source, chapter_url).await?;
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

    let page = get_html(ctx, source, chapter_url).await?;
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
    if paragraphs.is_empty() {
        return Err(format!(
            "未提取到正文内容（规则：{}）",
            source.content.content.expr
        ));
    }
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
    let started = Instant::now();
    let mut steps: Vec<TestStep> = Vec::new();
    let mut sample_cover = None;
    let mut sample_author = None;
    let mut sample_intro = None;
    let mut chapter_sample = None;
    let mut first_item: Option<SearchItem> = None;

    // 搜索
    let t = Instant::now();
    let search_res = search_source(ctx, source, keyword).await;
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
            ok: false,
            keyword: keyword.to_string(),
            total_ms: started.elapsed().as_millis() as u64,
            steps,
            summary: "试跑失败：详情阶段未通过".into(),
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
            ok: false,
            keyword: keyword.to_string(),
            total_ms: started.elapsed().as_millis() as u64,
            steps,
            summary: "试跑失败：目录阶段未通过".into(),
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

    let ok = steps.iter().all(|s| s.ok);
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
}