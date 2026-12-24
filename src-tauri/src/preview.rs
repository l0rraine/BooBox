//! Temporary catalog for a source switch. No content, progress or book is
//! written until the user confirms an index from this exact catalog.
use crate::{cache, chapters, engine, models::*, remote_catalog, AppState, EngineContext};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State};

struct Pending {
    book: Book,
    chapters: Vec<Chapter>,
    aligned: Option<usize>,
    previous: Option<(usize, i64, f64)>,
    source_revision: i64,
    allow_confirm: bool,
}

#[derive(Default)]
pub struct Store(Mutex<Option<(String, Option<Arc<Pending>>)>>);

impl Store {
    fn get(&self, id: &str) -> Result<Arc<Pending>, String> {
        self.0
            .lock()
            .map_err(|_| "预览忙")?
            .as_ref()
            .filter(|(token, _)| token == id)
            .and_then(|(_, item)| item.clone())
            .ok_or_else(|| "预览已关闭，请重新选择书源".into())
    }
    fn discard(&self, id: &str) {
        if let Ok(mut slot) = self.0.lock() {
            if slot.as_ref().is_some_and(|(key, _)| key == id) {
                *slot = None;
            }
        }
    }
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
) -> Result<Catalog, String> {
    *store.0.lock().map_err(|_| "预览忙")? = Some((token.clone(), None));
    let mut book = state.db.get_book(&book_id)?.ok_or("书籍不存在")?;
    let old = state.db.get_chapters(&book_id)?;
    if state.db.get_source(&source_id)?.is_none() {
        return Err("目标书源不存在".into());
    }
    let saved = state.db.source_position(&book_id, &source_id, &book_url)?;
    book.source_id = source_id.clone();
    book.url = book_url;
    book.toc_url.clear();
    let (detail, toc) = remote_catalog(&app, &state, &book).await?;
    if toc.chapters.is_empty() {
        return Err("新源目录为空，原书未改动".into());
    }
    let matches = chapters::Alignment::new(&old, &toc.chapters);
    let aligned = usize::try_from(book.current_chapter_idx)
        .ok()
        .and_then(|i| matches.locate(i));
    let index_fallback = fallback_by_index(
        old.is_empty(),
        book.current_chapter_idx,
        toc.chapters.len(),
    );
    let previous = restored(saved, &toc.chapters, &detail.name);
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
            .map(|idx| matches.locate(idx))
            .collect(),
    };
    book.toc_url = detail.toc_url;
    book.cover = detail.cover;
    book.author = detail.author;
    book.intro = detail.intro;
    book.last_chapter = detail.last_chapter;
    book.kind = detail.kind;
    book.word_count = detail.word_count;
    let mut slot = store.0.lock().map_err(|_| "预览忙")?;
    let (_, data) = slot
        .as_mut()
        .filter(|(id, _)| *id == token)
        .ok_or("已离开预览")?;
    *data = Some(Arc::new(Pending {
        book,
        chapters: toc.chapters,
        aligned,
        previous,
        source_revision,
        allow_confirm: true,
    }));
    Ok(result)
}

/// Load an arbitrary search candidate's full catalog into the same temporary
/// preview store. It is deliberately read-only: there is no bookshelf row to
/// update and confirm_source refuses this session.
#[tauri::command]
pub async fn preview_catalog(
    app: AppHandle,
    state: State<'_, AppState>,
    store: State<'_, Store>,
    token: String,
    source_id: String,
    book_url: String,
) -> Result<Catalog, String> {
    *store.0.lock().map_err(|_| "预览忙")? = Some((token.clone(), None));
    let source = state
        .db
        .get_source(&source_id)?
        .ok_or("书源不存在")?;
    let mut book = Book {
        id: String::new(),
        source_id: source_id.clone(),
        source_name: source.name,
        url: book_url,
        name: String::new(),
        author: String::new(),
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
    let (detail, toc) = remote_catalog(&app, &state, &book).await?;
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
        previous: None,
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
    let mut slot = store.0.lock().map_err(|_| "预览忙")?;
    let (_, data) = slot
        .as_mut()
        .filter(|(id, _)| *id == token)
        .ok_or("已离开预览")?;
    *data = Some(Arc::new(Pending {
        book,
        chapters: toc.chapters,
        aligned: None,
        previous: None,
        source_revision,
        allow_confirm: false,
    }));
    Ok(result)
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
    *store.0.lock().map_err(|_| "预览忙")? = Some((token.clone(), None));
    let book = state.db.get_book(&book_id)?.ok_or("书籍不存在")?;
    let chapters = state.db.get_chapters(&book_id)?;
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
    let mut slot = store.0.lock().map_err(|_| "预览忙")?;
    let (_, data) = slot
        .as_mut()
        .filter(|(id, _)| *id == token)
        .ok_or("已离开预览")?;
    *data = Some(Arc::new(Pending {
        book,
        chapters,
        aligned: None,
        previous: None,
        source_revision,
        allow_confirm: false,
    }));
    Ok(result)
}

#[tauri::command]
pub async fn preview_content(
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
        scheduler: &state.scheduler,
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
    if let Some((_, page, scroll)) = p.previous.filter(|x| x.0 == idx) {
        book.current_page_idx = page;
        book.current_scroll_pct = scroll;
    } else if p.aligned != Some(idx) {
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
}
