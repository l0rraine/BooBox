mod db;
mod models;
mod rules;

use db::Db;
use models::*;
use reqwest::cookie::Jar;
use rules::engine::{self, EngineContext};
use rules::front_guard::GuardState;
use rules::legado;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::State;

pub struct AppState {
    db: Db,
    client: reqwest::Client,
    guard: Arc<GuardState>,
    settings: Mutex<AppSettings>,
}

impl AppState {
    fn settings(&self) -> AppSettings {
        self.settings
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

fn sanitize_settings(mut s: AppSettings) -> AppSettings {
    if !["dark", "light", "system"].contains(&s.theme.as_str()) {
        s.theme = "dark".into();
    }
    if !["paper", "sepia", "green", "night"].contains(&s.reader_theme.as_str()) {
        s.reader_theme = "paper".into();
    }
    if !["serif", "sans", "kai"].contains(&s.font_family.as_str()) {
        s.font_family = "serif".into();
    }
    s.font_size = s.font_size.clamp(12.0, 34.0);
    s.line_height = s.line_height.clamp(1.2, 3.0);
    s.page_width = s.page_width.clamp(520, 1400);
    s.paragraph_gap = s.paragraph_gap.clamp(0.2, 2.0);
    s.timeout_ms = s.timeout_ms.clamp(3000, 120000);
    s.max_retries = s.max_retries.min(5);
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
            Ok((source, report)) => match state.db.save_source(&source, &report, &item) {
                Ok(record) => result.imported.push(record),
                Err(e) => result.errors.push(format!(
                    "第 {} 项《{}》保存失败: {}",
                    idx + 1,
                    if name.is_empty() { "未命名" } else { &name },
                    e
                )),
            },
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
    state: State<'_, AppState>,
    id: String,
    keyword: Option<String>,
) -> Result<SourceTestResult, String> {
    let source = state
        .db
        .get_source(&id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let keyword = keyword
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .unwrap_or_else(|| "灵植".to_string());
    let settings = state.settings();
    let ctx = EngineContext {
        client: &state.client,
        guard: &state.guard,
        settings: &settings,
    };
    let result = engine::run_source_test(&ctx, &source.rule, &keyword).await;
    let msg = result.summary.clone();
    let _ = state.db.update_source_test(&id, result.ok, &msg);
    Ok(result)
}

#[tauri::command]
async fn search_books(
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
    let mut futs = Vec::new();
    for source in sources {
        let client = client.clone();
        let guard = guard.clone();
        let settings = settings.clone();
        let keyword = keyword.clone();
        futs.push(async move {
            let started = Instant::now();
            let ctx = EngineContext {
                client: &client,
                guard: &guard,
                settings: &settings,
            };
            let result = engine::search_source(&ctx, &source.rule, &keyword).await;
            let ms = started.elapsed().as_millis() as u64;
            (source, result, ms)
        });
    }
    let results = futures::future::join_all(futs).await;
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
                    error: Some(e),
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
async fn refresh_book(state: State<'_, AppState>, book_id: String) -> Result<FetchTocResult, String> {
    let book = state
        .db
        .get_book(&book_id)?
        .ok_or_else(|| "书籍不存在".to_string())?;
    let source = state
        .db
        .get_source(&book.source_id)?
        .ok_or_else(|| "该书对应的书源已被删除".to_string())?;
    let settings = state.settings();
    let detail = {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
        };
        engine::fetch_detail(&ctx, &source.rule, &book.url).await?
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
    let toc = {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
        };
        engine::fetch_toc(&ctx, &source.rule, &toc_url).await?
    };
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
    state: State<'_, AppState>,
    book_id: String,
    idx: i64,
    force_refresh: Option<bool>,
) -> Result<ChapterContent, String> {
    let started = Instant::now();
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
    let source = state
        .db
        .get_source(&book.source_id)?
        .ok_or_else(|| "该书对应的书源已被删除".to_string())?;
    let settings = state.settings();
    let fetched = {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
        };
        engine::fetch_content(&ctx, &source.rule, &chapter.url, &chapter.title).await?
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
    state.db.update_progress(&book_id, idx, &title)?;
    state
        .db
        .get_book(&book_id)?
        .ok_or_else(|| "更新进度后读取书籍失败".to_string())
}

#[tauri::command]
fn remove_book(state: State<'_, AppState>, book_id: String) -> Result<(), String> {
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

#[tauri::command]
fn clear_cache(state: State<'_, AppState>) -> Result<AppOverview, String> {
    state.db.clear_cache()?;
    state.db.overview()
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    let clean = path.trim().trim_start_matches("file://").to_string();
    std::fs::read_to_string(&clean).map_err(|e| format!("读取文件失败: {}", e))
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
            let settings = db.get_settings();
            let jar = Arc::new(Jar::default());
            let client = engine::make_http_client(jar.clone())
                .map_err(|e| format!("无法初始化 HTTP 客户端: {}", e))?;
            let guard = Arc::new(GuardState::new(jar));
            app.manage(AppState {
                db,
                client,
                guard,
                settings: Mutex::new(settings),
            });
            Ok(())
        })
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
            read_text_file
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
        let ctx = EngineContext {
            client: &client,
            guard: &guard,
            settings: &settings,
        };
        let result = run_source_test(&ctx, &source, "灵植").await;
        println!("{}", serde_json::to_string_pretty(&result).unwrap());
        assert!(result.ok, "试跑失败: {}", result.summary);
    }
}