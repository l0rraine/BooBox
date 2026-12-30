//! Temporary catalog for a source switch. No content, progress or book is
//! written until the user confirms an index from this exact catalog.
#[cfg(test)]
mod aggregate_contract;

use crate::{cache, chapters, db::Db, engine, models::*, remote_catalog, AppState, EngineContext};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const CATALOG_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
use tauri::{AppHandle, State};

struct Pending {
    book: Book,
    chapters: Vec<Chapter>,
    aligned: Option<usize>,
    previous: Option<(usize, i64, f64)>,
    /// 新书源返回的书名或作者与原书不一致，未做任何章节匹配，直接定位末章。
    mismatch: bool,
    source_revision: i64,
    allow_confirm: bool,
}

fn metadata_mismatch(old_name: &str, old_author: &str, new_name: &str, new_author: &str) -> bool {
    old_name != new_name
        || (!old_author.trim().is_empty() && !new_author.trim().is_empty() && old_author != new_author)
}

#[derive(Clone)]
struct CachedRemote {
    source_revision: i64,
    at: Instant,
    start: Option<(Instant, usize)>,
    detail: engine::BookInfoData,
    chapters: Vec<Chapter>,
}

/// 搜索与换源共享远程目录，起读章随目录一起过期。
/// 只缓存远端目录数据，每次预览仍会为当前 token 建立独立的 Pending 会话，
/// 因此确认换源/试读的流程与鉴权校验都不受影响。
#[derive(Default)]
struct CatalogCache(Mutex<HashMap<String, CachedRemote>>);

impl CatalogCache {
    fn get(&self, key: &str, revision: i64) -> Option<(engine::BookInfoData, engine::TocData)> {
        let guard = self.0.lock().ok()?;
        let hit = guard.get(key)?;
        if hit.source_revision != revision || hit.at.elapsed() >= CATALOG_CACHE_TTL {
            return None;
        }
        let chapters = hit.chapters.clone();
        Some((
            hit.detail.clone(),
            engine::TocData { chapters, pages: 1, ms: 0 },
        ))
    }

    fn put(&self, key: &str, revision: i64, detail: &engine::BookInfoData, chapters: &[Chapter]) {
        if let Ok(mut guard) = self.0.lock() {
            guard.retain(|_, v| v.at.elapsed() <= CATALOG_CACHE_TTL);
            guard.insert(
                key.to_owned(),
                CachedRemote {
                    source_revision: revision,
                    at: Instant::now(),
                    start: None,
                    detail: detail.clone(),
                    chapters: chapters.to_vec(),
                },
            );
        }
    }

    fn start(&self, key: &str, revision: i64) -> Option<usize> {
        let entries = self.0.lock().ok()?;
        let target = entries.get(key)?;
        if target.source_revision != revision || target.at.elapsed() >= CATALOG_CACHE_TTL {
            return None;
        }
        if let Some((_, idx)) = target.start {
            return Some(idx);
        }
        if target.detail.name.trim().is_empty() {
            return None;
        }
        let (_, idx, old) = entries.values().filter_map(|entry| {
            let (at, idx) = entry.start?;
            (entry.at.elapsed() < CATALOG_CACHE_TTL && !metadata_mismatch(
                &entry.detail.name, &entry.detail.author, &target.detail.name, &target.detail.author,
            )).then_some((at, idx, entry))
        }).max_by_key(|v| v.0)?;
        chapters::Alignment::new(&old.chapters, &target.chapters).locate(idx)
            .or_else(|| fallback_by_index(true, idx as i64, target.chapters.len()))
    }

    fn invalidate(&self, key: &str) {
        if let Ok(mut guard) = self.0.lock() {
            guard.remove(key);
        }
    }
}

pub struct Store {
    pending: Mutex<Option<(String, Option<Arc<Pending>>)>>,
    catalogs: CatalogCache,
}

impl Default for Store {
    fn default() -> Self {
        Self {
            pending: Mutex::new(None),
            catalogs: CatalogCache::default(),
        }
    }
}

impl Store {
    fn get(&self, id: &str) -> Result<Arc<Pending>, String> {
        self.pending
            .lock()
            .map_err(|_| "预览忙")?
            .as_ref()
            .filter(|(token, _)| token == id)
            .and_then(|(_, item)| item.clone())
            .ok_or_else(|| "预览已关闭，请重新选择书源".into())
    }
    fn discard(&self, id: &str) {
        if let Ok(mut slot) = self.pending.lock() {
            if slot.as_ref().is_some_and(|(key, _)| key == id) {
                *slot = None;
            }
        }
    }
}

fn cache_key(source_id: &str, book_url: &str) -> String {
    format!("{source_id}\0{book_url}")
}

async fn load_remote_catalog(
    app: &AppHandle,
    state: &AppState,
    store: &Store,
    book: &Book,
    source_revision: i64,
    force: bool,
) -> Result<(engine::BookInfoData, engine::TocData), String> {
    let key = cache_key(&book.source_id, &book.url);
    if !force {
        if let Some(hit) = store.catalogs.get(&key, source_revision) {
            return Ok(hit);
        }
    } else {
        store.catalogs.invalidate(&key);
    }
    let (detail, toc) = remote_catalog(app, state, book).await?;
    if !toc.chapters.is_empty() {
        // 站点验证可能更新了书源 cookie。
        let source_revision = state.db.get_source(&book.source_id)?.ok_or("书源不存在")?.updated_at;
        store.catalogs.put(&key, source_revision, &detail, &toc.chapters);
    }
    Ok((detail, toc))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    name: String,
    author: String,
    titles: Vec<String>,
    aligned: Option<usize>,
    index_fallback: Option<usize>,
    previous: Option<usize>,
    bookmarks: Vec<Option<usize>>,
}

/// 原书目录尚未加载（如从备份恢复后）时没有章名可比，只能沿用当前阅读章节
/// 的序号；新源章节不足时夹到末章。
fn fallback_by_index(old_is_empty: bool, current_chapter_idx: i64, new_len: usize) -> Option<usize> {
    if !old_is_empty || new_len == 0 {
        return None;
    }
    usize::try_from(current_chapter_idx)
        .ok()
        .map(|idx| idx.min(new_len - 1))
}

fn restored(
    saved: Option<(String, String, i64, f64)>,
    list: &[Chapter],
    book: &str,
) -> Option<(usize, i64, f64)> {
    let (url, title, page, scroll) = saved?;
    let title = chapters::title(&title, book);
    let idx = list
        .iter()
        .position(|c| !url.is_empty() && c.url == url)
        .or_else(|| {
            let mut hits = list
                .iter()
                .enumerate()
                .filter(|(_, c)| !title.is_empty() && c.title == title);
            let first = hits.next()?.0;
            hits.next().is_none().then_some(first)
        })?;
    Some((idx, page, scroll))
}

#[tauri::command]
pub async fn preview_source(
    app: AppHandle,
    state: State<'_, AppState>,
    store: State<'_, Store>,
    token: String,
    book_id: String,
    source_id: String,
    book_url: String,
    bookmarks: Vec<usize>,
    force: Option<bool>,
) -> Result<Catalog, String> {
    *store.pending.lock().map_err(|_| "预览忙")? = Some((token.clone(), None));
    let mut book = state.db.get_book(&book_id)?.ok_or("书籍不存在")?;
    let old = state.db.get_chapters(&book_id)?;
    let source = state.db.get_source(&source_id)?.ok_or("目标书源不存在")?;
    let source_revision = source.updated_at;
    let consent = crate::rules::consent::Consent::foreground(&app, &source.name);
    let book_url = crate::rules::legado::reader_book_url(book_url, &consent).await?;
    let saved = state.db.source_position(&book_id, &source_id, &book_url)?;
    book.source_id = source_id.clone();
    book.url = book_url;
    book.toc_url.clear();
    let (detail, toc) = load_remote_catalog(
        &app,
        &state,
        &store,
        &book,
        source_revision,
        force.unwrap_or(false),
    )
    .await?;
    if toc.chapters.is_empty() {
        return Err("新源目录为空，原书未改动".into());
    }
    // 书名或作者与原书不同时不是同一本书：完全不尝试章节名/序号匹配，
    // 也不复用旧位置或书签映射，预览直接定位到末章。
    let mismatch = metadata_mismatch(&book.name, &book.author, &detail.name, &detail.author);
    let matches = if mismatch {
        None
    } else {
        Some(chapters::Alignment::new(&old, &toc.chapters))
    };
    let aligned = if mismatch {
        None
    } else {
        matches
            .as_ref()
            .and_then(|m| usize::try_from(book.current_chapter_idx).ok().and_then(|i| m.locate(i)))
    };
    let index_fallback = if mismatch {
        None
    } else {
        fallback_by_index(old.is_empty(), book.current_chapter_idx, toc.chapters.len())
    };
    let previous = if mismatch {
        None
    } else {
        restored(saved, &toc.chapters, &detail.name)
    };
    // Catalog requests may have completed a site verification and updated
    // the saved cookies. Confirm against the revision that actually loaded
    // this catalog, not the pre-verification record.
    let source_revision = state
        .db
        .get_source(&source_id)?
        .ok_or("目标书源不存在")?
        .updated_at;
    let result = Catalog {
        name: detail.name,
        author: detail.author.clone(),
        titles: toc.chapters.iter().map(|c| c.title.clone()).collect(),
        aligned,
        index_fallback,
        previous: previous.map(|x| x.0),
        bookmarks: bookmarks
            .into_iter()
            .map(|idx| matches.as_ref().and_then(|m| m.locate(idx)))
            .collect(),
    };
    book.toc_url = detail.toc_url;
    book.cover = detail.cover;
    book.author = detail.author;
    book.intro = detail.intro;
    book.last_chapter = detail.last_chapter;
    book.kind = detail.kind;
    book.word_count = detail.word_count;
    let mut slot = store.pending.lock().map_err(|_| "预览忙")?;
    let (_, data) = slot
        .as_mut()
        .filter(|(id, _)| *id == token)
        .ok_or("已离开预览")?;
    *data = Some(Arc::new(Pending {
        book,
        chapters: toc.chapters,
        aligned,
        previous,
        mismatch,
        source_revision,
        allow_confirm: true,
    }));
    Ok(result)
}

/// Load an arbitrary search candidate's full catalog into the same temporary
/// preview store. Only an explicit start selection may change reading progress.
#[tauri::command]
pub async fn preview_catalog(
    app: AppHandle,
    state: State<'_, AppState>,
    store: State<'_, Store>,
    token: String,
    source_id: String,
    book_url: String,
    book_name: Option<String>,
    author: Option<String>,
    force: Option<bool>,
) -> Result<Catalog, String> {
    *store.pending.lock().map_err(|_| "预览忙")? = Some((token.clone(), None));
    let source = state
        .db
        .get_source(&source_id)?
        .ok_or("书源不存在")?;
    let source_revision = source.updated_at;
    let consent = crate::rules::consent::Consent::foreground(&app, &source.name);
    let book_url = crate::rules::legado::reader_book_url(book_url, &consent).await?;
    let mut book = Book {
        id: String::new(),
        source_id: source_id.clone(),
        source_name: source.name,
        url: book_url,
        name: book_name.unwrap_or_default(),
        author: author.unwrap_or_default(),
        cover: String::new(),
        intro: String::new(),
        kind: String::new(),
        word_count: String::new(),
        last_chapter: String::new(),
        toc_url: String::new(),
        total_chapters: 0,
        current_chapter_idx: -1,
        current_chapter_title: String::new(),
        current_page_idx: 0,
        current_scroll_pct: 0.0,
        unread: 0,
        toc_synced_at: 0,
        group: String::new(),
        created_at: 0,
        updated_at: 0,
    };
    let (detail, toc) = load_remote_catalog(
        &app,
        &state,
        &store,
        &book,
        source_revision,
        force.unwrap_or(false),
    )
    .await?;
    if toc.chapters.is_empty() {
        return Err("书源目录为空".into());
    }
    let source_revision = state
        .db
        .get_source(&source_id)?
        .ok_or("书源不存在")?
        .updated_at;
    let result = Catalog {
        name: detail.name.clone(),
        author: detail.author.clone(),
        titles: toc.chapters.iter().map(|c| c.title.clone()).collect(),
        aligned: None,
        index_fallback: None,
        previous: store.catalogs.start(&cache_key(&source_id, &book.url), source_revision),
        bookmarks: Vec::new(),
    };
    book.name = detail.name;
    book.author = detail.author;
    book.cover = detail.cover;
    book.intro = detail.intro;
    book.kind = detail.kind;
    book.word_count = detail.word_count;
    book.last_chapter = detail.last_chapter;
    book.toc_url = detail.toc_url;
    let mut slot = store.pending.lock().map_err(|_| "预览忙")?;
    let (_, data) = slot
        .as_mut()
        .filter(|(id, _)| *id == token)
        .ok_or("已离开预览")?;
    *data = Some(Arc::new(Pending {
        book,
        chapters: toc.chapters,
        aligned: None,
        previous: None,
        mismatch: false,
        source_revision,
        allow_confirm: false,
    }));
    Ok(result)
}

#[tauri::command]
pub fn select_preview_start(
    state: State<'_, AppState>,
    store: State<'_, Store>,
    token: String,
    idx: usize,
    shelf_id: Option<String>,
) -> Result<(), String> {
    let pending = store.get(&token)?;
    let book = &pending.book;
    if pending.allow_confirm || !book.id.is_empty() || idx >= pending.chapters.len() {
        return Err("无效的试读章节".into());
    }
    let key = cache_key(&book.source_id, &book.url);
    let revision = state.db.get_source(&book.source_id)?.ok_or("书源不存在")?.updated_at;
    {
        let mut entries = store.catalogs.0.lock().map_err(|_| "目录忙")?;
        let entry = entries.get_mut(&key).filter(|e| {
            e.source_revision == revision && revision == pending.source_revision
                && e.at.elapsed() < CATALOG_CACHE_TTL
                && e.chapters.get(idx).is_some_and(|c| c.url == pending.chapters[idx].url)
        }).ok_or("目录已失效，请重新打开目录")?;
        entry.start = Some((Instant::now(), idx));
    }
    if let Some(id) = shelf_id {
        let saved = state.db.get_book(&id)?.ok_or("书籍不存在")?;
        if saved.source_id != book.source_id || saved.url != book.url {
            return Err("书源已变化，请重新打开目录".into());
        }
        let local = shelf_chapters(&state.db, &store, &id, false)?;
        let pos = local.iter().position(|c| c.url == pending.chapters[idx].url)
            .or_else(|| chapters::Alignment::new(&pending.chapters, &local).locate(idx))
            .ok_or("书架目录中找不到该章，请刷新目录")?;
        state.db.update_progress(&id, pos as i64, &local[pos].title, Some(0), Some(0.0))?;
    }
    Ok(())
}

pub async fn add_to_shelf(db: &Db, store: &Store, mut input: AddBookInput, consent: &crate::rules::consent::Consent) -> Result<Book, String> {
    input.book_url = crate::rules::legado::reader_book_url(input.book_url, consent).await?;
    let book = db.add_book(&input)?;
    shelf_chapters(db, store, &book.id, true)?;
    db.get_book(&book.id)?.ok_or_else(|| "书籍不存在".into())
}

pub fn shelf_chapters(db: &Db, store: &Store, id: &str, adding: bool) -> Result<Vec<Chapter>, String> {
    let local = db.get_chapters(id)?;
    if !local.is_empty() {
        return Ok(local);
    }
    let book = db.get_book(id)?.ok_or("书籍不存在")?;
    let key = cache_key(&book.source_id, &book.url);
    let Some(source) = db.get_source(&book.source_id)? else { return Ok(local) };
    let Some((detail, toc)) = store.catalogs.get(&key, source.updated_at) else { return Ok(local) };
    db.save_chapters(id, &detail.toc_url, &toc.chapters)?;
    if adding && book.current_chapter_idx < 0 {
        if let Some(idx) = store.catalogs.start(&key, source.updated_at) {
            if let Some(ch) = toc.chapters.get(idx) {
                db.update_progress(id, idx as i64, &ch.title, Some(0), Some(0.0))?;
            }
        }
    }
    Ok(toc.chapters)
}

/// Preview the catalog already saved for a shelf book. Reading a chapter from
/// this session still fetches into memory only and never writes progress.
#[tauri::command]
pub fn preview_local_catalog(
    state: State<'_, AppState>,
    store: State<'_, Store>,
    token: String,
    book_id: String,
) -> Result<Catalog, String> {
    *store.pending.lock().map_err(|_| "预览忙")? = Some((token.clone(), None));
    let book = state.db.get_book(&book_id)?.ok_or("书籍不存在")?;
    let chapters = shelf_chapters(&state.db, &store, &book_id, false)?;
    if chapters.is_empty() {
        return Err("这本书还没有目录，请先刷新目录".into());
    }
    let source_revision = state
        .db
        .get_source(&book.source_id)?
        .ok_or("该书对应的书源已被删除")?
        .updated_at;
    let result = Catalog {
        name: book.name.clone(),
        author: book.author.clone(),
        titles: chapters.iter().map(|c| c.title.clone()).collect(),
        aligned: None,
        index_fallback: None,
        previous: None,
        bookmarks: Vec::new(),
    };
    let mut slot = store.pending.lock().map_err(|_| "预览忙")?;
    let (_, data) = slot
        .as_mut()
        .filter(|(id, _)| *id == token)
        .ok_or("已离开预览")?;
    *data = Some(Arc::new(Pending {
        book,
        chapters,
        aligned: None,
        previous: None,
        mismatch: false,
        source_revision,
        allow_confirm: false,
    }));
    Ok(result)
}

#[tauri::command]
pub async fn preview_content(
    app: AppHandle,
    state: State<'_, AppState>,
    store: State<'_, Store>,
    token: String,
    idx: usize,
) -> Result<Vec<String>, String> {
    let pending = store.get(&token)?;
    let chapter = pending.chapters.get(idx).ok_or("章节不存在")?;
    let source = state
        .db
        .get_source(&pending.book.source_id)?
        .ok_or("目标书源不存在")?;
    if source.updated_at != pending.source_revision {
        return Err("书源已更新，请重新预览".into());
    }
    let settings = state.settings();
    let ctx = EngineContext {
        client: &state.client,
        guard: &state.guard,
        settings: &settings,
        scheduler: &state.scheduler.foreground(&app, &source.rule),
    };
    let result = match engine::fetch_content(&ctx, &source.rule, &chapter.url, &chapter.title).await {
        Ok(fetched) => fetched,
        Err(error) => {
            // 目录预览与阅读页共用同一条番茄正文回退：Android 上网页版第
            // 10 章后只有试读时改取 App 正文。预览结果只在内存里显示，
            // 不写阅读进度或正文缓存。
            #[cfg(target_os = "android")]
            {
                if !error.starts_with(engine::WEB_PREVIEW_PREFIX) {
                    return Err(error);
                }
                match state
                    .fanqie_app
                    .fetch_preview_chapter(&pending.book.url, chapter)
                    .await
                {
                    Ok(fetched) => fetched,
                    Err(app_error) => {
                        return Err(format!("{error}；App 正文回退失败：{app_error}"));
                    }
                }
            }
            #[cfg(not(target_os = "android"))]
            {
                return Err(error);
            }
        }
    };
    if result.paragraphs.is_empty() {
        return Err("该章没有正文".into());
    }
    Ok(result.paragraphs)
}

#[tauri::command]
pub fn discard_preview(store: State<'_, Store>, token: String) {
    store.discard(&token);
}

#[tauri::command]
pub fn confirm_source(
    state: State<'_, AppState>,
    store: State<'_, Store>,
    token: String,
    idx: usize,
) -> Result<(), String> {
    let p = store.get(&token)?;
    if !p.allow_confirm {
        return Err("这是目录预览，不能执行换源".into());
    }
    let mut book = p.book.clone();
    let chapter = p.chapters.get(idx).ok_or("章节不存在")?;
    if state
        .db
        .get_source(&book.source_id)?
        .ok_or("目标书源不存在")?
        .updated_at
        != p.source_revision
    {
        return Err("书源已变化，请重新预览".into());
    }
    let unread = book.current_chapter_idx < 0 && idx == 0 && p.previous.is_none();
    book.current_chapter_idx = if unread { -1 } else { chapter.idx };
    book.current_chapter_title = if unread {
        String::new()
    } else {
        chapter.title.clone()
    };
    let fallback_last = p.mismatch && idx + 1 == p.chapters.len();
    if let Some((_, page, scroll)) = p.previous.filter(|x| x.0 == idx) {
        book.current_page_idx = page;
        book.current_scroll_pct = scroll;
    } else if p.aligned != Some(idx) && !fallback_last {
        book.current_page_idx = 0;
        book.current_scroll_pct = 0.;
    }
    state
        .db
        .commit_catalog(&book.id, &book.toc_url, &p.chapters, Some(&book))?;
    cache::invalidate_job(&state, &book.id, "已确认换源，旧源缓存任务已取消");
    state.cache.stop_prefetch();
    store.discard(&token);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn metadata_mismatch_skips_alignment() {
        assert!(!metadata_mismatch("书", "作者", "书", "作者"));
        assert!(!metadata_mismatch("书", "作者", "书", ""));
        assert!(metadata_mismatch("旧书", "作者", "新书", "作者"));
        assert!(metadata_mismatch("书", "作者", "书", "另一作者"));
    }

    #[test]
    fn index_fallback_only_when_old_catalog_missing() {
        assert_eq!(fallback_by_index(true, 9, 100), Some(9));
        assert_eq!(fallback_by_index(true, 150, 100), Some(99));
        assert_eq!(fallback_by_index(true, -1, 100), None);
        assert_eq!(fallback_by_index(false, 9, 100), None);
        assert_eq!(fallback_by_index(true, 0, 0), None);
    }

    #[test]
    fn previous_position_follows_url_after_reorder() {
        let chapters = [Chapter {
            idx: 0,
            title: "第135章 春".into(),
            url: "/138".into(),
        }];
        assert_eq!(
            restored(
                Some(("/138".into(), "第138章 春".into(), 3, 0.4)),
                &chapters,
                ""
            ),
            Some((0, 3, 0.4))
        );
    }

    fn cached_entry(key: &str, revision: i64, age: Duration) -> CatalogCache {
        let cache = CatalogCache::default();
        cache.put(
            key,
            revision,
            &engine::BookInfoData {
                name: "书".into(),
                author: String::new(),
                cover: String::new(),
                intro: String::new(),
                kind: String::new(),
                word_count: String::new(),
                last_chapter: String::new(),
                toc_url: String::new(),
                toc_request: None,
            },
            &[Chapter { idx: 0, title: "第1章 甲".into(), url: "/1".into() }],
        );
        if let Ok(mut guard) = cache.0.lock() {
            if let Some(entry) = guard.get_mut(key) {
                entry.at = Instant::now() - age;
            }
        }
        cache
    }

    #[test]
    fn search_start_aligns_only_matching_books_and_expires_with_catalog() {
        let key = cache_key("s1", "/book/1");
        let other = cache_key("s2", "/book/2");
        let cache = cached_entry(&key, 7, Duration::ZERO);
        let (mut detail, mut toc) = cache.get(&key, 7).unwrap();
        cache.0.lock().unwrap().get_mut(&key).unwrap().start = Some((Instant::now(), 0));
        assert_eq!(cache.start(&key, 7), Some(0));
        assert_eq!(cache.start(&key, 8), None);
        toc.chapters.insert(0, Chapter { idx: 0, title: "序言".into(), url: "/0".into() });
        toc.chapters[1].idx = 1;
        cache.put(&other, 9, &detail, &toc.chapters);
        assert_eq!(cache.start(&other, 9), Some(1));
        detail.name = "另一本书".into();
        cache.put(&other, 9, &detail, &toc.chapters);
        assert_eq!(cache.start(&other, 9), None);
        cache.0.lock().unwrap().get_mut(&key).unwrap().at = Instant::now() - CATALOG_CACHE_TTL;
        assert_eq!(cache.start(&key, 7), None);
    }

    #[test]
    fn preview_catalog_cache_expires_after_thirty_minutes() {
        let key = cache_key("s1", "/book/1");
        let fresh = cached_entry(&key, 7, Duration::from_secs(1799));
        assert_eq!(fresh.get(&key, 7).map(|(_, toc)| toc.chapters.len()), Some(1));
        assert_eq!(fresh.get(&key, 8).map(|(_, toc)| toc.chapters.len()), None, "书源更新后缓存失效");

        let stale = cached_entry(&key, 7, Duration::from_secs(1801));
        assert_eq!(stale.get(&key, 7).map(|(_, toc)| toc.chapters.len()), None, "超过 30 分钟失效");

        stale.invalidate(&key);
        assert!(stale.get(&key, 7).is_none());
    }
}
