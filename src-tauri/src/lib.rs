mod cache;
mod db;
mod models;
mod rules;

use cache::CacheManager;
use db::Db;
use models::*;
use reqwest::cookie::Jar;
use rules::engine::{self, EngineContext};
use rules::front_guard::GuardState;
use rules::legado;
use rules::scheduler::{self, HostScheduler, Priority};
use rules::siteguard::{self, GuardKind};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Emitter, State};

#[derive(Clone)]
pub struct AppState {
    pub(crate) db: Db,
    pub(crate) client: reqwest::Client,
    pub(crate) guard: Arc<GuardState>,
    pub(crate) settings: Arc<Mutex<AppSettings>>,
    pub(crate) siteguard: Arc<siteguard::GuardRuntime>,
    pub(crate) scheduler: HostScheduler,
    pub(crate) cache: CacheManager,
}

impl AppState {
    pub(crate) fn settings(&self) -> AppSettings {
        self.settings
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

/// 把新采集的 Cookie 合并进书源规则并落库（同来源、同域名、同名的旧 Cookie 被替换）。
fn merge_source_cookies(
    db: &Db,
    source_id: &str,
    origin: &str,
    cookies: &[SavedCookie],
) -> Result<SourceRecord, String> {
    let rec = db
        .get_source(source_id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let mut rule = rec.rule.clone();
    let incoming: std::collections::HashSet<(String, String)> = cookies
        .iter()
        .map(|c| (c.domain.to_ascii_lowercase(), c.name.clone()))
        .collect();
    rule.cookies.retain(|c| {
        !(c.origin == origin && incoming.contains(&(c.domain.to_ascii_lowercase(), c.name.clone())))
    });
    rule.cookies.extend(cookies.iter().cloned());
    if rule.cookies.len() > 300 {
        let cut = rule.cookies.len() - 300;
        rule.cookies.drain(0..cut);
    }
    db.update_source_rule(source_id, &rule)?;
    db.get_source(source_id)?
        .ok_or_else(|| "读取书源失败".to_string())
}

/// 把守卫窗口采集到的 Cookie 与 UA 一起写回书源：
/// cf_clearance 与 User-Agent 绑定，所以后续请求必须沿用验证窗口的 UA。
fn apply_guard_result(
    db: &Db,
    source_id: &str,
    origin: &str,
    cookies: &[SavedCookie],
    user_agent: &str,
) -> Result<SourceRecord, String> {
    let rec = merge_source_cookies(db, source_id, origin, cookies)?;
    let ua = user_agent.trim();
    if ua.is_empty() {
        return Ok(rec);
    }
    let existing_key = rec
        .rule
        .header
        .keys()
        .find(|k| k.eq_ignore_ascii_case("user-agent"))
        .cloned();
    if let Some(key) = &existing_key {
        if rec.rule.header.get(key).map(|v| v.as_str()) == Some(ua) {
            return Ok(rec);
        }
    }
    let mut rule = rec.rule.clone();
    match existing_key {
        Some(key) => {
            rule.header.insert(key, ua.to_string());
        }
        None => {
            rule.header.insert("User-Agent".to_string(), ua.to_string());
        }
    }
    db.update_source_rule(source_id, &rule)?;
    db.get_source(source_id)?
        .ok_or_else(|| "读取书源失败".to_string())
}

/// 对单个书源执行 Cloudflare 验证（打开验证窗口 / 验证页），成功后把放行 Cookie 写回书源。
async fn verify_cloudflare(
    app: &tauri::AppHandle,
    state: &AppState,
    source: &SourceRecord,
    challenge_url: &str,
) -> Result<SourceRecord, String> {
    let ua = engine::effective_ua(&source.rule);
    let outcome =
        siteguard::run_guard(app, &state.siteguard, challenge_url, GuardKind::Cloudflare, &ua)
            .await?;
    if outcome.cookies.is_empty() {
        return Err("Cloudflare 验证通过但未采集到 Cookie".into());
    }
    apply_guard_result(
        &state.db,
        &source.id,
        GuardKind::Cloudflare.as_str(),
        &outcome.cookies,
        &outcome.user_agent,
    )
}

/// 把引擎里的 Cloudflare 挑战标记转换成用户能看懂的提示。
fn humanize_site_error(msg: &str, verify_err: Option<&str>) -> String {
    if let Some((host, _)) = siteguard::parse_cf_error(msg) {
        let host_part = if host.is_empty() { "目标站点".to_string() } else { host };
        return match verify_err {
            Some(e) => format!("{} 需要 Cloudflare 人机验证，但验证未通过：{}", host_part, e),
            None => format!(
                "{} 需要 Cloudflare 人机验证；请在验证窗口 / 验证页完成验证后重试",
                host_part
            ),
        };
    }
    msg.to_string()
}

/// 早期转换器会把 Legado 的 JS 列表规则、`{{java.put(...)}}` 模板、`-` 倒序目录等原样保留，
/// 启动时用最新的转换器自动修复这些书源，同时保留已采集的 Cookie、UA 与登录地址。
fn repair_outdated_sources(db: &Db) {
    let Ok(list) = db.list_sources() else { return };
    for rec in list {
        let r = &rec.rule;
        let needs_repair = r.search.list.contains("<js>")
            || r.search.list.contains('@')
            || r
                .search
                .body
                .as_deref()
                .map(|b| b.contains("java."))
                .unwrap_or(false)
            || r.toc.list.contains("<js>")
            || r.toc.list.contains('@')
            || r.toc.list.starts_with('-');
        if !needs_repair {
            continue;
        }
        let raw = rec.raw.clone();
        if raw.is_null() {
            continue;
        }
        let Ok((mut converted, report)) = legado::convert_legado(&raw) else {
            continue;
        };
        converted.id = rec.id.clone();
        converted.name = rec.name.clone();
        converted.url = rec.url.clone();
        converted.enabled = r.enabled;
        if r.timeout_ms.is_some() {
            converted.timeout_ms = r.timeout_ms;
        }
        if r.max_retries.is_some() {
            converted.max_retries = r.max_retries;
        }
        if !r.cookies.is_empty() {
            converted.cookies = r.cookies.clone();
        }
        if r.login_url.is_some() {
            converted.login_url = r.login_url.clone();
        }
        if let Some(ua) = r
            .header
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
            .map(|(_, v)| v.clone())
        {
            if let Some(key) = converted
                .header
                .keys()
                .find(|k| k.eq_ignore_ascii_case("user-agent"))
                .cloned()
            {
                converted.header.insert(key, ua);
            } else {
                converted.header.insert("User-Agent".into(), ua);
            }
        }
        let _ = db.update_source_rule_and_report(&rec.id, &converted, &report);
    }
}

fn sanitize_settings(mut s: AppSettings) -> AppSettings {
    if !["dark", "light", "system"].contains(&s.theme.as_str()) {
        s.theme = "dark".into();
    }
    if !["paper", "sepia", "green", "night"].contains(&s.reader_theme.as_str()) {
        s.reader_theme = "paper".into();
    }
    // 只保留文件仍存在的自定义字体，避免设置里残留幽灵字体
    s.custom_fonts
        .retain(|f| !f.id.is_empty() && std::path::Path::new(&f.path).exists());
    let custom_ok = s
        .font_family
        .strip_prefix("custom:")
        .map(|id| s.custom_fonts.iter().any(|f| f.id == id))
        .unwrap_or(false);
    if !["serif", "sans", "kai"].contains(&s.font_family.as_str()) && !custom_ok {
        s.font_family = "serif".into();
    }
    s.font_size = s.font_size.clamp(12.0, 34.0);
    s.line_height = s.line_height.clamp(1.2, 3.0);
    s.page_width = s.page_width.clamp(520, 1400);
    s.paragraph_gap = s.paragraph_gap.clamp(0.2, 2.0);
    if !["slide", "curl", "scroll", "none"].contains(&s.page_turn.as_str()) {
        s.page_turn = "slide".into();
    }
    s.timeout_ms = s.timeout_ms.clamp(3000, 120000);
    s.max_retries = s.max_retries.min(5);
    s.prefetch_chapters = s.prefetch_chapters.clamp(0, 5);
    s
}

#[tauri::command]
fn list_sources(state: State<'_, AppState>) -> Result<Vec<SourceRecord>, String> {
    state.db.list_sources()
}

#[tauri::command]
fn get_source(state: State<'_, AppState>, id: String) -> Result<SourceRecord, String> {
    state
        .db
        .get_source(&id)?
        .ok_or_else(|| "书源不存在".to_string())
}

#[tauri::command]
fn import_legado_source(state: State<'_, AppState>, payload: String) -> Result<ImportResult, String> {
    let trimmed = payload.trim();
    if trimmed.is_empty() {
        return Err("导入内容为空".into());
    }
    let value: serde_json::Value =
        serde_json::from_str(trimmed).map_err(|e| format!("JSON 解析失败: {}", e))?;
    let list: Vec<(usize, serde_json::Value)> = match value {
        serde_json::Value::Array(items) => items.into_iter().enumerate().collect(),
        serde_json::Value::Object(ref map) => {
            if map.contains_key("bookSourceUrl") || map.contains_key("bookSourceName") {
                vec![(0, value.clone())]
            } else if let Some(serde_json::Value::Array(items)) = map.get("sources") {
                items.iter().cloned().enumerate().collect()
            } else {
                return Err("无法识别的 Legado 书源格式：需要书源对象或书源数组".into());
            }
        }
        _ => return Err("无法识别的 Legado 书源格式".into()),
    };

    let mut result = ImportResult {
        imported: Vec::new(),
        skipped: Vec::new(),
        errors: Vec::new(),
    };
    for (idx, item) in list {
        if !item.is_object() {
            result.skipped.push(format!("第 {} 项不是对象，已跳过", idx + 1));
            continue;
        }
        let name = item
            .get("bookSourceName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        match legado::convert_legado(&item) {
            Ok((mut source, report)) => {
                // 重新导入同一书源时保留已采集的登录 / Cloudflare Cookie 与手动填写的登录地址
                if let Ok(Some(existing)) = state.db.get_source(&source.id) {
                    if source.cookies.is_empty() {
                        source.cookies = existing.rule.cookies;
                    }
                    if source.login_url.is_none() {
                        source.login_url = existing.rule.login_url;
                    }
                }
                match state.db.save_source(&source, &report, &item) {
                    Ok(record) => result.imported.push(record),
                    Err(e) => result.errors.push(format!(
                        "第 {} 项《{}》保存失败: {}",
                        idx + 1,
                        if name.is_empty() { "未命名" } else { &name },
                        e
                    )),
                }
            }
            Err(e) => result.errors.push(format!(
                "第 {} 项{}转换失败: {}",
                idx + 1,
                if name.is_empty() {
                    String::new()
                } else {
                    format!("《{}》", name)
                },
                e
            )),
        }
    }
    Ok(result)
}

#[tauri::command]
fn delete_source(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.db.delete_source(&id)
}

#[tauri::command]
fn set_source_enabled(state: State<'_, AppState>, id: String, enabled: bool) -> Result<(), String> {
    state.db.set_source_enabled(&id, enabled)
}

#[tauri::command]
async fn test_source(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    keyword: Option<String>,
) -> Result<SourceTestResult, String> {
    let keyword = keyword
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .unwrap_or_else(|| "灵植".to_string());
    let mut record = state
        .db
        .get_source(&id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let settings = state.settings();
    let mut result = {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
            scheduler: &state.scheduler,
        };
        engine::run_source_test(&ctx, &record.rule, &keyword).await
    };
    // 若试跑中遇到 Cloudflare 挑战：自动打开验证窗口 / 验证页，拿到放行 Cookie 后再试一次
    let cf = result
        .steps
        .iter()
        .find_map(|s| if s.ok { None } else { siteguard::parse_cf_error(&s.message) });
    if let Some((_host, url)) = cf {
        let mut verify_err: Option<String> = None;
        match verify_cloudflare(&app, &state, &record, &url).await {
            Ok(updated) => {
                record = updated;
                let ctx = EngineContext {
                    client: &state.client,
                    guard: &state.guard,
                    settings: &settings,
                    scheduler: &state.scheduler,
                };
                result = engine::run_source_test(&ctx, &record.rule, &keyword).await;
            }
            Err(e) => verify_err = Some(e),
        }
        for step in result.steps.iter_mut() {
            if !step.ok && siteguard::parse_cf_error(&step.message).is_some() {
                step.message = humanize_site_error(&step.message, verify_err.as_deref());
            }
        }
        if !result.ok && verify_err.is_some() {
            result.summary = "试跑失败：站点要求 Cloudflare 验证且验证未通过".into();
        }
    }
    let msg = result.summary.clone();
    let _ = state.db.update_source_test(&id, result.ok, &msg);
    Ok(result)
}

#[tauri::command]
async fn search_books(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    keyword: String,
    source_id: Option<String>,
) -> Result<SearchResponse, String> {
    let keyword = keyword.trim().to_string();
    if keyword.is_empty() {
        return Err("请输入搜索关键词".into());
    }
    let sources: Vec<SourceRecord> = if let Some(sid) = source_id.filter(|s| !s.is_empty()) {
        state
            .db
            .get_source(&sid)?
            .into_iter()
            .collect()
    } else {
        state
            .db
            .list_sources()?
            .into_iter()
            .filter(|s| s.enabled)
            .collect()
    };
    if sources.is_empty() {
        return Err("没有可用的书源，请先在书源页导入并启用书源".into());
    }
    let settings = state.settings();
    let client = state.client.clone();
    let guard = state.guard.clone();
    let scheduler = state.scheduler.clone();
    let mut futs = Vec::new();
    for source in sources {
        let client = client.clone();
        let guard = guard.clone();
        let scheduler = scheduler.clone();
        let settings = settings.clone();
        let keyword = keyword.clone();
        futs.push(async move {
            let started = Instant::now();
            let ctx = EngineContext {
                client: &client,
                guard: &guard,
                settings: &settings,
                scheduler: &scheduler,
            };
            let result = engine::search_source(&ctx, &source.rule, &keyword).await;
            let ms = started.elapsed().as_millis() as u64;
            (source, result, ms)
        });
    }
    let mut results: Vec<(SourceRecord, Result<Vec<SearchItem>, String>, u64)> =
        futures::future::join_all(futs).await;

    // 遇到 Cloudflare 挑战的书源：依次打开验证窗口 / 验证页，通过后自动重试该源
    for i in 0..results.len() {
        let cf_url = match &results[i].1 {
            Err(e) => siteguard::parse_cf_error(e).map(|(_, u)| u),
            Ok(_) => None,
        };
        let Some(url) = cf_url else { continue };
        match verify_cloudflare(&app, &state, &results[i].0, &url).await {
            Ok(updated) => {
                let started = Instant::now();
                let ctx = EngineContext {
                    client: &state.client,
                    guard: &state.guard,
                    settings: &settings,
                    scheduler: &state.scheduler,
                };
                let again = engine::search_source(&ctx, &updated.rule, &keyword).await;
                results[i].0 = updated;
                results[i].1 = again;
                results[i].2 = started.elapsed().as_millis() as u64;
            }
            Err(e) => {
                if let Err(orig) = &results[i].1 {
                    results[i].1 = Err(humanize_site_error(orig, Some(&e)));
                }
            }
        }
    }

    let mut items = Vec::new();
    let mut timings = Vec::new();
    for (source, result, ms) in results {
        match result {
            Ok(mut found) => {
                let count = found.len();
                timings.push(SourceTiming {
                    source_id: source.id.clone(),
                    source_name: source.name.clone(),
                    ms,
                    count,
                    error: None,
                });
                items.append(&mut found);
            }
            Err(e) => {
                timings.push(SourceTiming {
                    source_id: source.id.clone(),
                    source_name: source.name.clone(),
                    ms,
                    count: 0,
                    error: Some(humanize_site_error(&e, None)),
                });
            }
        }
    }
    Ok(SearchResponse { items, timings })
}

#[tauri::command]
fn add_book(state: State<'_, AppState>, input: AddBookInput) -> Result<Book, String> {
    state.db.add_book(&input)
}

#[tauri::command]
fn get_bookshelf(state: State<'_, AppState>) -> Result<Vec<Book>, String> {
    state.db.list_books()
}

#[tauri::command]
fn get_book(state: State<'_, AppState>, id: String) -> Result<Book, String> {
    state
        .db
        .get_book(&id)?
        .ok_or_else(|| "书籍不存在".to_string())
}

#[tauri::command]
async fn refresh_book(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    book_id: String,
) -> Result<FetchTocResult, String> {
    let book = state
        .db
        .get_book(&book_id)?
        .ok_or_else(|| "书籍不存在".to_string())?;
    let mut source = state
        .db
        .get_source(&book.source_id)?
        .ok_or_else(|| "该书对应的书源已被删除".to_string())?;
    let settings = state.settings();
    // 详情页：遇到 Cloudflare 挑战时自动验证并重试一次
    let mut detail_retry = false;
    let detail = loop {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
            scheduler: &state.scheduler,
        };
        match engine::fetch_detail(&ctx, &source.rule, &book.url).await {
            Ok(d) => break d,
            Err(e) => {
                if !detail_retry {
                    if let Some((_, url)) = siteguard::parse_cf_error(&e) {
                        detail_retry = true;
                        match verify_cloudflare(&app, &state, &source, &url).await {
                            Ok(updated) => {
                                source = updated;
                                continue;
                            }
                            Err(ve) => return Err(humanize_site_error(&e, Some(&ve))),
                        }
                    }
                }
                return Err(humanize_site_error(&e, None));
            }
        }
    };
    // 保留已有书名作为后备，避免详情页偶发空值覆盖
    let detail_for_db = engine::BookInfoData {
        name: if detail.name.trim().is_empty() { book.name.clone() } else { detail.name.clone() },
        author: if detail.author.trim().is_empty() { book.author.clone() } else { detail.author.clone() },
        cover: if detail.cover.trim().is_empty() { book.cover.clone() } else { detail.cover.clone() },
        intro: if detail.intro.trim().is_empty() { book.intro.clone() } else { detail.intro.clone() },
        kind: if detail.kind.trim().is_empty() { book.kind.clone() } else { detail.kind.clone() },
        word_count: if detail.word_count.trim().is_empty() { book.word_count.clone() } else { detail.word_count.clone() },
        last_chapter: if detail.last_chapter.trim().is_empty() { book.last_chapter.clone() } else { detail.last_chapter.clone() },
        toc_url: detail.toc_url.clone(),
    };
    state.db.update_book_detail(&book_id, &detail_for_db)?;
    let toc_url = detail.toc_url.clone();
    let mut toc_retry = false;
    let toc = loop {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
            scheduler: &state.scheduler,
        };
        match engine::fetch_toc(&ctx, &source.rule, &toc_url).await {
            Ok(t) => break t,
            Err(e) => {
                if !toc_retry {
                    if let Some((_, url)) = siteguard::parse_cf_error(&e) {
                        toc_retry = true;
                        match verify_cloudflare(&app, &state, &source, &url).await {
                            Ok(updated) => {
                                source = updated;
                                continue;
                            }
                            Err(ve) => return Err(humanize_site_error(&e, Some(&ve))),
                        }
                    }
                }
                return Err(humanize_site_error(&e, None));
            }
        }
    };
    if state.db.chapters_mapping_changed(&book_id, &toc.chapters)? {
        cache::invalidate_job(&state, &book_id, "目录已更新，缓存任务已取消");
    }
    state.db.save_chapters(&book_id, &toc_url, &toc.chapters)?;
    let updated = state
        .db
        .get_book(&book_id)?
        .ok_or_else(|| "刷新后读取书籍失败".to_string())?;
    Ok(FetchTocResult {
        book: updated,
        pages: toc.pages,
        total: toc.chapters.len(),
        chapters: toc.chapters,
        ms: toc.ms,
    })
}

#[tauri::command]
fn get_chapters(state: State<'_, AppState>, book_id: String) -> Result<Vec<Chapter>, String> {
    state.db.get_chapters(&book_id)
}

#[tauri::command]
async fn get_chapter_content(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    book_id: String,
    idx: i64,
    force_refresh: Option<bool>,
) -> Result<ChapterContent, String> {
    let started = Instant::now();
    // 阅读活动会通知批量缓存（P3）让路
    state.cache.note_reading();
    let book = state
        .db
        .get_book(&book_id)?
        .ok_or_else(|| "书籍不存在".to_string())?;
    let chapter = state
        .db
        .get_chapter(&book_id, idx)?
        .ok_or_else(|| "章节不存在，请先刷新目录".to_string())?;
    if !force_refresh.unwrap_or(false) {
        if let Some((title, content)) = state.db.get_cached_content(&book_id, idx)? {
            let paragraphs: Vec<String> = content
                .lines()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            return Ok(ChapterContent {
                book_id,
                idx,
                title,
                content,
                paragraphs,
                cached: true,
                ms: started.elapsed().as_millis() as u64,
            });
        }
    }
    let mut source = state
        .db
        .get_source(&book.source_id)?
        .ok_or_else(|| "该书对应的书源已被删除".to_string())?;
    let settings = state.settings();
    // 正文页：遇到 Cloudflare 挑战时自动验证并重试一次
    let mut content_retry = false;
    let fetched = loop {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
            scheduler: &state.scheduler,
        };
        match engine::fetch_content(&ctx, &source.rule, &chapter.url, &chapter.title).await {
            Ok(f) => break f,
            Err(e) => {
                if !content_retry {
                    if let Some((_, url)) = siteguard::parse_cf_error(&e) {
                        content_retry = true;
                        match verify_cloudflare(&app, &state, &source, &url).await {
                            Ok(updated) => {
                                source = updated;
                                continue;
                            }
                            Err(ve) => return Err(humanize_site_error(&e, Some(&ve))),
                        }
                    }
                }
                return Err(humanize_site_error(&e, None));
            }
        }
    };
    state
        .db
        .save_cached_content(&book_id, idx, &fetched.title, &fetched.content)?;
    Ok(ChapterContent {
        book_id,
        idx,
        title: fetched.title,
        content: fetched.content,
        paragraphs: fetched.paragraphs,
        cached: false,
        ms: started.elapsed().as_millis() as u64,
    })
}

#[tauri::command]
fn update_reading_progress(
    state: State<'_, AppState>,
    book_id: String,
    idx: i64,
    title: String,
) -> Result<Book, String> {
    // 仅保存进度不代表正在阅读；阅读让路由 get_chapter_content 触发
    state.db.update_progress(&book_id, idx, &title)?;
    state
        .db
        .get_book(&book_id)?
        .ok_or_else(|| "更新进度后读取书籍失败".to_string())
}

#[tauri::command]
fn remove_book(state: State<'_, AppState>, book_id: String) -> Result<(), String> {
    cache::invalidate_job(&state, &book_id, "书籍已移出书架");
    state.db.delete_book(&book_id)
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> AppSettings {
    state.settings()
}

#[tauri::command]
fn save_settings(state: State<'_, AppState>, settings: AppSettings) -> Result<AppSettings, String> {
    let clean = sanitize_settings(settings);
    state.db.save_settings(&clean)?;
    if let Ok(mut guard) = state.settings.lock() {
        *guard = clean.clone();
    }
    Ok(clean)
}

#[tauri::command]
fn get_overview(state: State<'_, AppState>) -> Result<AppOverview, String> {
    state.db.overview()
}

/// 书架下拉刷新：按域名分组、同站顺序、单本只刷目录页（1 个请求）。
/// 10 分钟内已经同步过且目录非空的书籍默认跳过（force 可强制）。
async fn refresh_single_book(
    app: &AppHandle,
    state: &AppState,
    book: &Book,
    force: bool,
) -> Result<bool, String> {
    let now = db::now_ms();
    if !force
        && book.total_chapters > 0
        && book.toc_synced_at > 0
        && now.saturating_sub(book.toc_synced_at) < 10 * 60 * 1000
    {
        return Ok(false);
    }
    let settings = state.settings();
    let mut source = state
        .db
        .get_source(&book.source_id)?
        .ok_or_else(|| "该书对应的书源已被删除".to_string())?;
    let mut toc_url = book.toc_url.clone();
    if toc_url.trim().is_empty() {
        // 还没同步过详情页：先取详情拿到目录地址
        let mut detail_retry = true;
        let detail = loop {
            let ctx = EngineContext {
                client: &state.client,
                guard: &state.guard,
                settings: &settings,
                scheduler: &state.scheduler,
            };
            match engine::fetch_detail_with_priority(&ctx, &source.rule, &book.url, Priority::Refresh)
                .await
            {
                Ok(d) => break d,
                Err(e) => {
                    if detail_retry {
                        if let Some((_, url)) = siteguard::parse_cf_error(&e) {
                            detail_retry = false;
                            match verify_cloudflare(app, state, &source, &url).await {
                                Ok(updated) => {
                                    source = updated;
                                    continue;
                                }
                                Err(ve) => return Err(humanize_site_error(&e, Some(&ve))),
                            }
                        }
                    }
                    return Err(humanize_site_error(&e, None));
                }
            }
        };
        let detail_for_db = engine::BookInfoData {
            name: if detail.name.trim().is_empty() { book.name.clone() } else { detail.name.clone() },
            author: if detail.author.trim().is_empty() { book.author.clone() } else { detail.author.clone() },
            cover: if detail.cover.trim().is_empty() { book.cover.clone() } else { detail.cover.clone() },
            intro: if detail.intro.trim().is_empty() { book.intro.clone() } else { detail.intro.clone() },
            kind: if detail.kind.trim().is_empty() { book.kind.clone() } else { detail.kind.clone() },
            word_count: if detail.word_count.trim().is_empty() { book.word_count.clone() } else { detail.word_count.clone() },
            last_chapter: if detail.last_chapter.trim().is_empty() { book.last_chapter.clone() } else { detail.last_chapter.clone() },
            toc_url: detail.toc_url.clone(),
        };
        state.db.update_book_detail(&book.id, &detail_for_db)?;
        toc_url = if detail.toc_url.trim().is_empty() {
            book.url.clone()
        } else {
            detail.toc_url.clone()
        };
    }
    let mut toc_retry = true;
    let toc = loop {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
            scheduler: &state.scheduler,
        };
        match engine::fetch_toc_with_priority(&ctx, &source.rule, &toc_url, Priority::Refresh).await {
            Ok(t) => break t,
            Err(e) => {
                if toc_retry {
                    if let Some((_, url)) = siteguard::parse_cf_error(&e) {
                        toc_retry = false;
                        match verify_cloudflare(app, state, &source, &url).await {
                            Ok(updated) => {
                                source = updated;
                                continue;
                            }
                            Err(ve) => return Err(humanize_site_error(&e, Some(&ve))),
                        }
                    }
                }
                return Err(humanize_site_error(&e, None));
            }
        }
    };
    if state.db.chapters_mapping_changed(&book.id, &toc.chapters)? {
        cache::invalidate_job(state, &book.id, "目录已更新，缓存任务已取消");
    }
    state.db.save_chapters(&book.id, &toc_url, &toc.chapters)?;
    Ok(true)
}

#[tauri::command]
async fn refresh_shelf(
    app: AppHandle,
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<ShelfRefreshResult, String> {
    let state = state.inner().clone();
    let force = force.unwrap_or(false);
    let books = state.db.list_books()?;
    let total = books.len();
    let started = Instant::now();
    if total == 0 {
        let _ = app.emit(
            "shelf-refresh",
            ShelfRefreshEvent {
                phase: "done".into(),
                total: 0,
                done: 0,
                refreshed: 0,
                skipped: 0,
                failed: 0,
                book_id: None,
                book_name: None,
                ok: None,
                error: None,
                host: None,
            },
        );
        return Ok(ShelfRefreshResult {
            total: 0,
            refreshed: 0,
            skipped: 0,
            failed: Vec::new(),
            ms: 0,
        });
    }

    // 按站点分桶，保持书架顺序（在读优先、最近更新优先）
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<Book>> = HashMap::new();
    for b in books {
        let key_url = if b.toc_url.is_empty() { &b.url } else { &b.toc_url };
        let host = scheduler::bucket_host(key_url);
        if !groups.contains_key(&host) {
            order.push(host.clone());
        }
        groups.entry(host).or_default().push(b);
    }

    let _ = app.emit(
        "shelf-refresh",
        ShelfRefreshEvent {
            phase: "start".into(),
            total,
            done: 0,
            refreshed: 0,
            skipped: 0,
            failed: 0,
            book_id: None,
            book_name: None,
            ok: None,
            error: None,
            host: None,
        },
    );

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(
        Option<String>,
        Option<String>,
        Option<String>,
        Result<bool, String>,
    )>();
    let mut handles = Vec::new();
    for host in order {
        let group = groups.remove(&host).unwrap_or_default();
        let tx = tx.clone();
        let app2 = app.clone();
        let state2 = state.clone();
        let host2 = host.clone();
        handles.push(tauri::async_runtime::spawn(async move {
            let mut cooldown_err: Option<String> = None;
            for book in group {
                let outcome = if let Some(err) = &cooldown_err {
                    Err(err.clone())
                } else {
                    let r = refresh_single_book(&app2, &state2, &book, force).await;
                    if let Err(e) = &r {
                        if e.contains("冷却中") {
                            cooldown_err = Some(e.clone());
                        }
                    }
                    r
                };
                let _ = tx.send((
                    Some(host2.clone()),
                    Some(book.id.clone()),
                    Some(book.name.clone()),
                    outcome,
                ));
            }
        }));
    }
    drop(tx);

    let mut result = ShelfRefreshResult {
        total,
        refreshed: 0,
        skipped: 0,
        failed: Vec::new(),
        ms: 0,
    };
    let mut done = 0usize;
    while let Some((host, book_id, book_name, outcome)) = rx.recv().await {
        done += 1;
        let (ok_flag, error) = match outcome {
            Ok(true) => {
                result.refreshed += 1;
                (Some(true), None)
            }
            Ok(false) => {
                result.skipped += 1;
                (Some(true), None)
            }
            Err(e) => {
                result.failed.push(ShelfRefreshFailure {
                    book_id: book_id.clone().unwrap_or_default(),
                    name: book_name.clone().unwrap_or_default(),
                    error: e.clone(),
                });
                (Some(false), Some(e))
            }
        };
        let _ = app.emit(
            "shelf-refresh",
            ShelfRefreshEvent {
                phase: "progress".into(),
                total,
                done,
                refreshed: result.refreshed,
                skipped: result.skipped,
                failed: result.failed.len(),
                book_id,
                book_name,
                ok: ok_flag,
                error,
                host,
            },
        );
    }
    for h in handles {
        let _ = h.await;
    }
    result.ms = started.elapsed().as_millis() as u64;
    let _ = app.emit(
        "shelf-refresh",
        ShelfRefreshEvent {
            phase: "done".into(),
            total,
            done,
            refreshed: result.refreshed,
            skipped: result.skipped,
            failed: result.failed.len(),
            book_id: None,
            book_name: None,
            ok: None,
            error: None,
            host: None,
        },
    );
    Ok(result)
}

/// 阅读时预取后 N 章（P1 低优先级，不阻塞当前章请求）。
#[tauri::command]
fn prefetch_chapters(
    state: State<'_, AppState>,
    book_id: String,
    from_idx: i64,
    count: Option<i64>,
) -> Result<(), String> {
    let n = count
        .unwrap_or_else(|| state.settings().prefetch_chapters)
        .clamp(0, 5) as usize;
    if n == 0 {
        return Ok(());
    }
    cache::spawn_prefetch(state.inner().clone(), book_id, from_idx, n);
    Ok(())
}

#[tauri::command]
fn start_bulk_cache(
    app: AppHandle,
    state: State<'_, AppState>,
    book_id: String,
    from_idx: Option<i64>,
    to_idx: Option<i64>,
) -> Result<CacheJob, String> {
    cache::start_job(app, state.inner().clone(), book_id, from_idx, to_idx)
}

#[tauri::command]
fn pause_bulk_cache(
    app: AppHandle,
    state: State<'_, AppState>,
    book_id: String,
) -> Result<CacheJob, String> {
    cache::pause_job(&app, &state, &book_id)
}

#[tauri::command]
fn resume_bulk_cache(
    app: AppHandle,
    state: State<'_, AppState>,
    book_id: String,
) -> Result<CacheJob, String> {
    cache::resume_job(&app, &state, &book_id)
}

#[tauri::command]
fn cancel_bulk_cache(
    app: AppHandle,
    state: State<'_, AppState>,
    book_id: String,
) -> Result<CacheJob, String> {
    cache::cancel_job(&app, &state, &book_id)
}

#[tauri::command]
fn get_cache_status(state: State<'_, AppState>, book_id: String) -> Result<Option<CacheJob>, String> {
    cache::get_job(&state, &book_id)
}

#[tauri::command]
fn list_cache_jobs(state: State<'_, AppState>) -> Result<Vec<CacheJob>, String> {
    cache::list_jobs(&state)
}

#[tauri::command]
fn get_scheduler_status(state: State<'_, AppState>) -> SchedulerStatus {
    state.scheduler.status()
}

#[tauri::command]
fn reset_scheduler_cooldown(state: State<'_, AppState>, host: Option<String>) -> Result<(), String> {
    state.scheduler.reset(host.as_deref())
}

fn font_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位数据目录: {}", e))?
        .join("fonts");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建字体目录失败: {}", e))?;
    Ok(dir)
}

fn safe_font_id(id: &str) -> Result<&str, String> {
    let id = id.trim();
    if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("字体标识非法".into());
    }
    Ok(id)
}

/// 把前端读到的字体字节落盘到应用数据目录，返回字体记录（id 取内容哈希前 16 位，重复导入自动复用）。
#[tauri::command]
fn save_custom_font(
    app: tauri::AppHandle,
    name: String,
    ext: String,
    data_base64: String,
) -> Result<CustomFont, String> {
    use base64::Engine;

    let ext = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    if !["ttf", "otf", "ttc", "woff", "woff2"].contains(&ext.as_str()) {
        return Err("只支持 ttf / otf / ttc / woff / woff2 字体文件".into());
    }
    let payload = data_base64.trim();
    let payload = payload
        .split_once(',')
        .filter(|(head, _)| head.contains("base64"))
        .map(|(_, tail)| tail)
        .unwrap_or(payload);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload.as_bytes())
        .map_err(|e| format!("字体数据解析失败: {}", e))?;
    if bytes.len() < 512 {
        return Err("字体文件为空或已损坏".into());
    }
    if bytes.len() > 60 * 1024 * 1024 {
        return Err("字体文件过大（上限 60MB）".into());
    }
    let id = sha256_hex(&bytes)[..16].to_string();
    let dir = font_dir(&app)?;
    let path = dir.join(format!("{}.{}", id, ext));
    if !path.exists() {
        std::fs::write(&path, &bytes).map_err(|e| format!("保存字体失败: {}", e))?;
    }
    let trimmed = name.trim();
    let name = if trimmed.is_empty() {
        "自定义字体".to_string()
    } else {
        trimmed.chars().take(40).collect()
    };
    Ok(CustomFont {
        id,
        name,
        path: path.to_string_lossy().to_string(),
    })
}

/// 读回字体字节（base64），前端用 FontFace 注册到 document.fonts。
#[tauri::command]
fn read_custom_font(app: tauri::AppHandle, id: String) -> Result<String, String> {
    use base64::Engine;

    let id = safe_font_id(&id)?;
    let dir = font_dir(&app)?;
    let mut found: Option<std::path::PathBuf> = None;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
            if stem == id {
                found = Some(path);
                break;
            }
        }
    }
    let path = found.ok_or_else(|| "字体文件不存在，请重新导入".to_string())?;
    let bytes = std::fs::read(&path).map_err(|e| format!("读取字体失败: {}", e))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
fn delete_custom_font(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let id = safe_font_id(&id)?;
    let dir = font_dir(&app)?;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
            if stem == id {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn clear_cache(state: State<'_, AppState>) -> Result<AppOverview, String> {
    state.cache.cancel_all();
    cache::invalidate_all(&state, "缓存已清空");
    state.db.clear_cache()?;
    state.db.overview()
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    let clean = path.trim().trim_start_matches("file://").to_string();
    std::fs::read_to_string(&clean).map_err(|e| format!("读取文件失败: {}", e))
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect()
}

fn image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/jpeg"
    }
}

fn cover_data_url(bytes: &[u8]) -> String {
    use base64::Engine;
    format!(
        "data:{};base64,{}",
        image_mime(bytes),
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

/// 封面落盘缓存：命中磁盘直接返回 data URL，未命中则下载后保存。
/// 任何失败都返回 Ok(None)，由前端回退到远端 URL，不打断界面。
#[tauri::command]
async fn cache_cover(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    url: String,
) -> Result<Option<String>, String> {
    use tauri::Manager;

    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Ok(None);
    }
    let dir = match app.path().app_data_dir() {
        Ok(dir) => dir.join("covers"),
        Err(_) => return Ok(None),
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return Ok(None);
    }
    let path = dir.join(format!("{}.img", sha256_hex(url.as_bytes())));
    if let Ok(bytes) = std::fs::read(&path) {
        if !bytes.is_empty() {
            return Ok(Some(cover_data_url(&bytes)));
        }
    }

    let referer = url.split('/').take(3).collect::<Vec<_>>().join("/");
    let resp = state
        .client
        .get(&url)
        .header(reqwest::header::REFERER, referer)
        .header(
            reqwest::header::ACCEPT,
            "image/avif,image/webp,image/*,*/*;q=0.8",
        )
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await;
    let resp = match resp {
        Ok(resp) => resp,
        Err(_) => return Ok(None),
    };
    if !resp.status().is_success() {
        return Ok(None);
    }
    let bytes = match resp.bytes().await {
        Ok(bytes) => bytes,
        Err(_) => return Ok(None),
    };
    if bytes.len() < 1024 || bytes.len() > 8 * 1024 * 1024 {
        return Ok(None);
    }
    let _ = std::fs::write(&path, &bytes);
    Ok(Some(cover_data_url(&bytes)))
}

/// 守卫窗口内注入脚本上报的探针信息（仅桌面端使用）。
#[tauri::command]
async fn guard_probe(
    state: State<'_, AppState>,
    payload: serde_json::Value,
) -> Result<(), String> {
    if let Ok(mut p) = state.siteguard.probe.lock() {
        *p = Some(payload);
    }
    Ok(())
}

#[tauri::command]
async fn guard_fetch_result(
    state: State<'_, AppState>,
    payload: serde_json::Value,
) -> Result<(), String> {
    if let Ok(mut r) = state.siteguard.fetch_result.lock() {
        *r = Some(payload);
    }
    Ok(())
}


/// 书源登录：在应用内打开登录页（桌面端为独立窗口，Android 为主界面临时跳转），
/// 用户完成登录后采集 webview 中的 Cookie（含 HttpOnly）并持久化到书源规则。
#[tauri::command]
async fn start_source_login(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    source_id: String,
    login_url: Option<String>,
) -> Result<SourceRecord, String> {
    let rec = state
        .db
        .get_source(&source_id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let url = login_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            rec.rule
                .login_url
                .clone()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| {
            "该书源没有配置登录地址，请填写网页登录地址（以 http:// 或 https:// 开头）".to_string()
        })?;
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("登录地址必须以 http:// 或 https:// 开头".into());
    }
    if rec.rule.login_url.as_deref() != Some(url.as_str()) {
        let mut rule = rec.rule.clone();
        rule.login_url = Some(url.clone());
        state.db.update_source_rule(&source_id, &rule)?;
    }
    let rec = state
        .db
        .get_source(&source_id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let ua = engine::effective_ua(&rec.rule);
    let outcome = siteguard::run_guard(&app, &state.siteguard, &url, GuardKind::Login, &ua).await?;
    if outcome.cookies.is_empty() {
        return Err("没有采集到任何 Cookie，请确认已在登录窗口中完成登录".into());
    }
    apply_guard_result(
        &state.db,
        &source_id,
        GuardKind::Login.as_str(),
        &outcome.cookies,
        &outcome.user_agent,
    )
}

/// 清除书源的登录态 / Cloudflare 放行 Cookie。kind 为 None 时清除全部，Some("login") 只清登录态。
#[tauri::command]
fn clear_source_cookies(
    state: State<'_, AppState>,
    source_id: String,
    kind: Option<String>,
) -> Result<SourceRecord, String> {
    let rec = state
        .db
        .get_source(&source_id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let mut rule = rec.rule.clone();
    match kind
        .as_deref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        Some(k) => rule.cookies.retain(|c| c.origin != k),
        None => rule.cookies.clear(),
    }
    state.db.update_source_rule(&source_id, &rule)?;
    state
        .db
        .get_source(&source_id)?
        .ok_or_else(|| "读取书源失败".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            use tauri::Manager;
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::path::PathBuf::from("."));
            std::fs::create_dir_all(&data_dir).ok();
            let db = Db::open(&data_dir.join("bookbox.db"))
                .map_err(|e| format!("无法初始化数据库: {}", e))?;
            repair_outdated_sources(&db);
            let settings = db.get_settings();
            let jar = Arc::new(Jar::default());
            let client = engine::make_http_client(jar.clone())
                .map_err(|e| format!("无法初始化 HTTP 客户端: {}", e))?;
            let guard = Arc::new(GuardState::new(jar));
            let scheduler = HostScheduler::new(Some(db.clone()));
            let _ = db.recover_cache_jobs();
            let site_guard = Arc::new(siteguard::GuardRuntime::new());
            siteguard::install_bridge(app.handle().clone(), site_guard.clone());
            app.manage(AppState {
                db,
                client,
                guard,
                settings: Arc::new(Mutex::new(settings)),
                siteguard: site_guard,
                scheduler,
                cache: CacheManager::new(),
            });
            Ok(())
        })
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("bbguard")
                .invoke_handler(tauri::generate_handler![guard_probe, guard_fetch_result])
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            list_sources,
            get_source,
            import_legado_source,
            delete_source,
            set_source_enabled,
            test_source,
            search_books,
            add_book,
            get_bookshelf,
            get_book,
            refresh_book,
            get_chapters,
            get_chapter_content,
            update_reading_progress,
            remove_book,
            get_settings,
            save_settings,
            get_overview,
            clear_cache,
            read_text_file,
            cache_cover,
            save_custom_font,
            read_custom_font,
            delete_custom_font,
            start_source_login,
            clear_source_cookies,
            refresh_shelf,
            prefetch_chapters,
            start_bulk_cache,
            pause_bulk_cache,
            resume_bulk_cache,
            cancel_bulk_cache,
            get_cache_status,
            list_cache_jobs,
            get_scheduler_status,
            reset_scheduler_cooldown
        ])
        .run(tauri::generate_context!())
        .expect("error while running book-box");
}

#[cfg(test)]
mod integration_tests {
    use super::*;
    use crate::rules::engine::{run_source_test, EngineContext};
    use crate::rules::legado::convert_legado;

    #[tokio::test]
    #[ignore]
    async fn live_washai_full_chain() {
        let raw = std::fs::read_to_string(r"D:\work\legado-bs-maker\sources\book.washai.net.json")
            .expect("读取书海阁书源");
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let item = if value.is_array() { value[0].clone() } else { value };
        let (source, report) = convert_legado(&item).expect("转换书源");
        assert!(source.front_guard.is_some());
        assert!(!report.warnings.is_empty());
        let jar = Arc::new(Jar::default());
        let client = engine::make_http_client(jar.clone()).unwrap();
        let guard = GuardState::new(jar);
        let settings = AppSettings::default();
        let sched = HostScheduler::new(None);
        let ctx = EngineContext {
            client: &client,
            guard: &guard,
            settings: &settings,
            scheduler: &sched,
        };
        let result = run_source_test(&ctx, &source, "灵植").await;
        println!("{}", serde_json::to_string_pretty(&result).unwrap());
        assert!(result.ok, "试跑失败: {}", result.summary);
    }
}