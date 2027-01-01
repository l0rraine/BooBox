//! 整本批量缓存任务 + 阅读时后 N 章预取。
//!
//! 批量缓存以 P3（最低优先级）走 HostScheduler：单站串行、约 1.3–1.7 秒一章、
//! 每 50 章额外休息 10–30 秒、站点冷却时等待、用户阅读时自动暂停；
//! 任务进度持久化到 SQLite，支持暂停 / 继续 / 取消与重启后继续。

use crate::db::{now_ms, Db};
use crate::models::CacheJob;
use crate::rules::engine::{self, EngineContext};
use crate::rules::scheduler::{batch_rest_duration, bucket_host, Priority};
use crate::rules::siteguard;
use crate::AppState;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Clone)]
pub struct CacheManager {
    inner: Arc<CacheInner>,
}

/// 一次在途预取的完成通知：值为 `None` 表示仍在抓取；`Some(Ok((标题, 正文)))` 表示已写入缓存；
/// `Some(Err(原因))` 表示失败。阅读页翻到正在预取的章节时直接等待这里的结果，避免重复请求。
pub(crate) type PrefetchOutcome = Result<(String, String), String>;

struct CacheInner {
    controls: Mutex<HashMap<String, Arc<JobControl>>>,
    reading_until: Mutex<Option<Instant>>,
    prefetch_inflight: Mutex<HashMap<(String, i64), tokio::sync::watch::Receiver<Option<PrefetchOutcome>>>>,
    /// 每次阅读页发起新一轮预取时递增；旧轮次完成当前章节后不再继续后面的章节。
    prefetch_gen: AtomicU64,
    stop_prefetch: tokio::sync::watch::Sender<()>,
}

pub struct JobControl {
    paused: AtomicBool,
    cancelled: AtomicBool,
}

impl CacheManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(CacheInner {
                controls: Mutex::new(HashMap::new()),
                reading_until: Mutex::new(None),
                prefetch_inflight: Mutex::new(HashMap::new()),
                prefetch_gen: AtomicU64::new(0),
                stop_prefetch: tokio::sync::watch::channel(()).0,
            }),
        }
    }

    /// 标记用户正在阅读：批量缓存（P3）会因此暂停让路，预取（P1）不受影响。
    pub fn note_reading(&self) {
        let until = Instant::now() + Duration::from_secs(60);
        let mut guard = lock(&self.inner.reading_until);
        if guard.map(|t| t < until).unwrap_or(true) {
            *guard = Some(until);
        }
    }

    pub fn is_user_reading(&self) -> bool {
        let guard = lock(&self.inner.reading_until);
        guard.map(|t| t > Instant::now()).unwrap_or(false)
    }

    /// 用户明确发起批量缓存时清除“正在阅读”让路标记；之后若继续阅读最新章节会自动重新置位。
    pub fn clear_reading(&self) {
        let mut guard = lock(&self.inner.reading_until);
        *guard = None;
    }

    pub fn stop_prefetch(&self) { self.inner.stop_prefetch.send_replace(()); }

    /// 等待某一章的在途预取结果；没有在途预取时立即返回 `None`。
    /// 预取失败或已停止时返回 `Some(Err(..))`，调用方应回退到前台抓取。
    pub(crate) async fn wait_prefetch(&self, book_id: &str, idx: i64) -> Option<PrefetchOutcome> {
        let rx = {
            let inflight = lock(&self.inner.prefetch_inflight);
            inflight.get(&(book_id.to_owned(), idx))?.clone()
        };
        wait_prefetch_slot(rx).await
    }

    pub fn cancel_all(&self) {
        self.stop_prefetch();
        let controls = lock(&self.inner.controls);
        for ctrl in controls.values() {
            ctrl.cancelled.store(true, Ordering::SeqCst);
            ctrl.paused.store(false, Ordering::SeqCst);
        }
    }

    fn controls(&self) -> MutexGuard<'_, HashMap<String, Arc<JobControl>>> {
        lock(&self.inner.controls)
    }
}

impl Default for CacheManager {
    fn default() -> Self {
        Self::new()
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn emit_job(app: &AppHandle, job: &CacheJob) {
    let _ = app.emit("cache-progress", job.clone());
}

fn truncate(s: &str, max_chars: usize) -> String {
    let cleaned: String = s.chars().filter(|c| *c != '\n' && *c != '\r').collect();
    if cleaned.chars().count() <= max_chars {
        cleaned
    } else {
        let mut out: String = cleaned.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

fn emit_progress_if_changed(
    app: &AppHandle,
    state: &AppState,
    job: &mut CacheJob,
    wait_reason: Option<&str>,
) -> Result<(), String> {
    let next = wait_reason.map(|s| s.to_string());
    if job.wait_reason != next {
        job.wait_reason = next;
        job.updated_at = now_ms();
        state.db.save_cache_job(job)?;
        emit_job(app, job);
    }
    Ok(())
}

/// 开始整本 / 区间批量缓存。
///
/// 只下载还没下载的章节：无论调用方给的是区间还是整本，任务范围都会收紧到该区间内
/// 实际缺失的章节边界，区间内已缓存的章节由 `run_job_inner` 直接跳过（不发请求）。
/// 没有缺失章节时直接返回错误，不空跑一遍。
pub fn start_job(
    app: AppHandle,
    state: AppState,
    book_id: String,
    from_idx: Option<i64>,
    to_idx: Option<i64>,
) -> Result<CacheJob, String> {
    if state.db.get_book(&book_id)?.is_none() {
        return Err("书籍不存在".to_string());
    }
    let chapters = state.db.get_chapters(&book_id)?;
    if chapters.is_empty() {
        return Err("目录为空，请先刷新目录".into());
    }
    let max_idx = chapters.len() as i64 - 1;
    // 默认整本：再点一次缓存 = 把这本书还没下载的章节补齐，不再锚定阅读进度。
    let requested_from = from_idx.unwrap_or(0).clamp(0, max_idx);
    let requested_to = to_idx.unwrap_or(max_idx).clamp(0, max_idx);
    if requested_from > requested_to {
        return Err("没有需要缓存的章节".into());
    }
    let cached: HashSet<i64> = state.db.list_cached_indices(&book_id)?.into_iter().collect();
    let mut first_missing: Option<i64> = None;
    let mut last_missing: Option<i64> = None;
    for idx in requested_from..=requested_to {
        if cached.contains(&idx) {
            continue;
        }
        if first_missing.is_none() {
            first_missing = Some(idx);
        }
        last_missing = Some(idx);
    }
    let (Some(from), Some(to)) = (first_missing, last_missing) else {
        return Err("所有章节都已缓存，无需重复下载".into());
    };
    // 用户此刻明确点击了开始缓存：不再因为刚翻过一章而等待 60 秒让路窗口
    state.cache.clear_reading();

    let mut controls = state.cache.controls();
    if let Some(ctrl) = controls.get(&book_id) {
        if ctrl.cancelled.load(Ordering::SeqCst) {
            return Err("缓存任务正在取消，请稍后再试".into());
        }
        if ctrl.paused.load(Ordering::SeqCst) {
            return Err("已有暂停的缓存任务，请点击“继续”或先取消".into());
        }
        return Err("这本书正在缓存中".into());
    }
    let now = now_ms();
    let job = CacheJob {
        book_id: book_id.clone(),
        status: "running".into(),
        from_idx: from,
        to_idx: to,
        cursor_idx: from,
        total: to - from + 1,
        done: 0,
        failed: 0,
        failures: vec![],
        wait_reason: None,
        last_error: None,
        created_at: now,
        updated_at: now,
    };
    state.db.save_cache_job(&job)?;
    controls.insert(
        book_id.clone(),
        Arc::new(JobControl {
            paused: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
        }),
    );
    drop(controls);

    emit_job(&app, &job);
    let app2 = app.clone();
    let state2 = state.clone();
    let bid = book_id.clone();
    tauri::async_runtime::spawn(async move {
        run_job(app2, state2, bid).await;
    });
    Ok(job)
}

pub fn pause_job(app: &AppHandle, state: &AppState, book_id: &str) -> Result<CacheJob, String> {
    let controls = state.cache.controls();
    let Some(ctrl) = controls.get(book_id).cloned() else {
        return state
            .db
            .get_cache_job(book_id)?
            .ok_or_else(|| "没有缓存任务".to_string());
    };
    if ctrl.cancelled.load(Ordering::SeqCst) {
        return Err("任务正在取消".into());
    }
    ctrl.paused.store(true, Ordering::SeqCst);
    let mut job = state
        .db
        .get_cache_job(book_id)?
        .ok_or_else(|| "没有缓存任务".to_string())?;
    if job.status == "running" {
        job.status = "paused".into();
        job.wait_reason = None;
        job.updated_at = now_ms();
        state.db.save_cache_job(&job)?;
    }
    drop(controls);
    emit_job(app, &job);
    Ok(job)
}

pub fn resume_job(app: &AppHandle, state: &AppState, book_id: &str) -> Result<CacheJob, String> {
    let mut controls = state.cache.controls();
    if let Some(ctrl) = controls.get(book_id).cloned() {
        if ctrl.cancelled.load(Ordering::SeqCst) {
            return Err("任务正在取消，请稍后再试".into());
        }
        ctrl.paused.store(false, Ordering::SeqCst);
        let mut job = state
            .db
            .get_cache_job(book_id)?
            .ok_or_else(|| "没有缓存任务".to_string())?;
        job.status = "running".into();
        job.wait_reason = None;
        job.updated_at = now_ms();
        state.db.save_cache_job(&job)?;
        drop(controls);
        emit_job(app, &job);
        return Ok(job);
    }

    let mut job = state
        .db
        .get_cache_job(book_id)?
        .ok_or_else(|| "没有缓存任务".to_string())?;
    // 用户手动点击“继续”也视为明确请求，不再等待此前的阅读让路窗口
    state.cache.clear_reading();
    match job.status.as_str() {
        "done" => return Err("这本书的缓存任务已完成".into()),
        "cancelled" => return Err("任务已取消，请重新开始缓存".into()),
        _ => {}
    }
    if job.cursor_idx > job.to_idx && job.failures.is_empty() {
        job.status = "done".into();
        job.wait_reason = None;
        job.updated_at = now_ms();
        state.db.save_cache_job(&job)?;
        return Ok(job);
    }
    job.status = "running".into();
    job.wait_reason = None;
    job.updated_at = now_ms();
    state.db.save_cache_job(&job)?;
    controls.insert(
        book_id.to_string(),
        Arc::new(JobControl {
            paused: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
        }),
    );
    drop(controls);

    emit_job(app, &job);
    let app2 = app.clone();
    let state2 = state.clone();
    let bid = book_id.to_string();
    tauri::async_runtime::spawn(async move {
        run_job(app2, state2, bid).await;
    });
    Ok(job)
}

pub fn cancel_job(app: &AppHandle, state: &AppState, book_id: &str) -> Result<CacheJob, String> {
    let controls = state.cache.controls();
    if let Some(ctrl) = controls.get(book_id) {
        ctrl.cancelled.store(true, Ordering::SeqCst);
        ctrl.paused.store(false, Ordering::SeqCst);
    }
    let mut job = state
        .db
        .get_cache_job(book_id)?
        .ok_or_else(|| "没有缓存任务".to_string())?;
    if matches!(job.status.as_str(), "running" | "paused" | "error") {
        job.status = "cancelled".into();
        job.wait_reason = None;
        job.updated_at = now_ms();
        state.db.save_cache_job(&job)?;
    }
    drop(controls);
    emit_job(app, &job);
    Ok(job)
}

/// 目录重排 / 删除书籍 / 清空缓存时调用：取消运行中的任务，避免旧内容写回错位章节。
pub fn invalidate_job(state: &AppState, book_id: &str, reason: &str) {
    {
        let controls = state.cache.controls();
        if let Some(ctrl) = controls.get(book_id) {
            ctrl.cancelled.store(true, Ordering::SeqCst);
            ctrl.paused.store(false, Ordering::SeqCst);
        }
    }
    if let Ok(Some(mut job)) = state.db.get_cache_job(book_id) {
        if matches!(job.status.as_str(), "running" | "paused" | "error") {
            job.status = "cancelled".into();
            job.wait_reason = None;
            job.last_error = Some(reason.to_string());
            job.updated_at = now_ms();
            let _ = state.db.save_cache_job(&job);
        }
    }
}

pub fn invalidate_all(state: &AppState, reason: &str) {
    let ids: Vec<String> = {
        let controls = state.cache.controls();
        controls
            .iter()
            .map(|(book_id, ctrl)| {
                ctrl.cancelled.store(true, Ordering::SeqCst);
                ctrl.paused.store(false, Ordering::SeqCst);
                book_id.clone()
            })
            .collect()
    };
    for book_id in ids {
        invalidate_job(state, &book_id, reason);
    }
}

enum RunEnd {
    Done,
    Paused,
    Cancelled,
    Error(String),
}

async fn sleep_interruptible(ms: u64, ctrl: &JobControl) -> bool {
    let mut remaining = ms;
    while remaining > 0 {
        if ctrl.cancelled.load(Ordering::SeqCst) || ctrl.paused.load(Ordering::SeqCst) {
            return false;
        }
        let chunk = remaining.min(100);
        tokio::time::sleep(Duration::from_millis(chunk)).await;
        remaining -= chunk;
    }
    !(ctrl.cancelled.load(Ordering::SeqCst) || ctrl.paused.load(Ordering::SeqCst))
}

async fn run_job(app: AppHandle, state: AppState, book_id: String) {
    let ctrl = {
        let controls = state.cache.controls();
        controls.get(&book_id).cloned()
    };
    let Some(ctrl) = ctrl else { return };

    loop {
        let end = match run_job_inner(&app, &state, &book_id, &ctrl).await {
            Ok(e) => e,
            Err(e) => RunEnd::Error(e),
        };
        match end {
            RunEnd::Paused => {
                let mut controls = state.cache.controls();
                let ours = controls
                    .get(&book_id)
                    .map(|c| Arc::ptr_eq(c, &ctrl))
                    .unwrap_or(false);
                if !ours {
                    return;
                }
                let cancelled = ctrl.cancelled.load(Ordering::SeqCst);
                let paused = ctrl.paused.load(Ordering::SeqCst);
                if !cancelled && !paused {
                    // 暂停期间用户点击了“继续”，同一任务直接接着跑
                    drop(controls);
                    continue;
                }
                let target = if cancelled { "cancelled" } else { "paused" };
                if let Ok(Some(mut job)) = state.db.get_cache_job(&book_id) {
                    if job.status != target || job.wait_reason.is_some() {
                        job.status = target.to_string();
                        job.wait_reason = None;
                        job.updated_at = now_ms();
                        let _ = state.db.save_cache_job(&job);
                    }
                    controls.remove(&book_id);
                    drop(controls);
                    emit_job(&app, &job);
                } else {
                    controls.remove(&book_id);
                }
                return;
            }
            RunEnd::Done => {
                finish_job(&app, &state, &book_id, &ctrl, "done", None);
                return;
            }
            RunEnd::Cancelled => {
                finish_job(&app, &state, &book_id, &ctrl, "cancelled", None);
                return;
            }
            RunEnd::Error(msg) => {
                finish_job(&app, &state, &book_id, &ctrl, "paused", Some(msg));
                return;
            }
        }
    }
}

fn finish_job(
    app: &AppHandle,
    state: &AppState,
    book_id: &str,
    ctrl: &Arc<JobControl>,
    status: &str,
    error: Option<String>,
) {
    let mut controls = state.cache.controls();
    let ours = controls
        .get(book_id)
        .map(|c| Arc::ptr_eq(c, ctrl))
        .unwrap_or(false);
    if !ours {
        return;
    }
    controls.remove(book_id);
    if let Ok(Some(mut job)) = state.db.get_cache_job(book_id) {
        let mut changed = false;
        if job.status != status {
            job.status = status.to_string();
            changed = true;
        }
        if job.wait_reason.is_some() {
            job.wait_reason = None;
            changed = true;
        }
        if let Some(e) = error {
            job.last_error = Some(e);
            changed = true;
        }
        if changed {
            job.updated_at = now_ms();
            let _ = state.db.save_cache_job(&job);
        }
        drop(controls);
        emit_job(app, &job);
    }
}

async fn run_job_inner(
    app: &AppHandle,
    state: &AppState,
    book_id: &str,
    ctrl: &JobControl,
) -> Result<RunEnd, String> {
    let mut job = match state.db.get_cache_job(book_id)? {
        Some(j) => j,
        None => return Ok(RunEnd::Cancelled),
    };
    let cfg = state.scheduler.config();
    let mut consecutive_fail: u32 = 0;
    let legacy_failed = (job.failed - job.failures.len() as i64).max(0);
    let mut batch_rest_for: i64 = -1;

    loop {
        if ctrl.cancelled.load(Ordering::SeqCst) {
            return Ok(RunEnd::Cancelled);
        }
        if ctrl.paused.load(Ordering::SeqCst) {
            return Ok(RunEnd::Paused);
        }
        let limit = state.settings().cache_retries.unwrap_or(3).min(5);
        let end = job.cursor_idx > job.to_idx;
        let retry = job.failures.iter()
            .filter(|f| limit > 0 && f.attempts <= limit && (end || job.cursor_idx >= f.next_cursor))
            .min_by_key(|f| f.retry_at);
        if end && retry.is_none() {
            job.status = "done".into();
            job.wait_reason = None;
            job.updated_at = now_ms();
            state.db.save_cache_job(&job)?;
            emit_job(app, &job);
            return Ok(RunEnd::Done);
        }
        if end && retry.is_some_and(|f| f.retry_at > now_ms()) {
            emit_progress_if_changed(app, state, &mut job, Some("cooldown"))?;
            sleep_interruptible(500, ctrl).await;
            continue;
        }
        let idx = retry.filter(|f| f.retry_at <= now_ms()).map_or(job.cursor_idx, |f| f.idx);

        // 已缓存：直接计入进度，不发请求
        if state.db.get_cached_content(book_id, idx)?.is_some() {
            job.cursor_idx = job.cursor_idx.max(idx + 1);
            job.failures.retain(|f| f.idx != idx);
            job.failed = legacy_failed + job.failures.len() as i64;
            job.done += 1;
            job.wait_reason = None;
            job.updated_at = now_ms();
            state.db.save_cache_job(&job)?;
            emit_job(app, &job);
            continue;
        }

        // 用户正在阅读：P3 让路（阅读后 60 秒自动恢复）
        if state.cache.is_user_reading() {
            emit_progress_if_changed(app, state, &mut job, Some("reading"))?;
            if !sleep_interruptible(400, ctrl).await {
                continue;
            }
            continue;
        }

        let Some(book) = state.db.get_book(book_id)? else {
            return Ok(RunEnd::Error("书籍已被移除".into()));
        };
        let Some(mut source) = state.db.get_source(&book.source_id)? else {
            return Ok(RunEnd::Error("该书对应的书源已被删除".into()));
        };
        let Some(chapter) = state.db.get_chapter(book_id, idx)? else {
            return Ok(RunEnd::Error("章节不存在，目录可能已变化".into()));
        };
        let host = bucket_host(&chapter.url);

        // 站点冷却中：等待冷却结束（不计入失败）
        if let Some(rem) = state.scheduler.cooldown_remaining(&host) {
            if rem > Duration::from_millis(200) {
                emit_progress_if_changed(app, state, &mut job, Some("cooldown"))?;
                if !sleep_interruptible(rem.as_millis().min(1000) as u64, ctrl).await {
                    continue;
                }
                continue;
            }
        }

        // 每 50 章额外休息 10–30 秒，降低长任务特征
        if cfg.batch_size > 0
            && job.done > 0
            && job.done % cfg.batch_size == 0
            && batch_rest_for != job.done
        {
            batch_rest_for = job.done;
            let rest = batch_rest_duration(&cfg);
            emit_progress_if_changed(app, state, &mut job, Some("batch"))?;
            if !sleep_interruptible(rest.as_millis() as u64, ctrl).await {
                continue;
            }
            continue;
        }

        let settings = state.settings();
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
            scheduler: &state.scheduler.background(&source.rule),
        };
        // 批量下载由队列统一重试。
        source.rule.max_retries = Some(0);
        let res = fetch_content_with_preview_fallback(
            &state,
            &ctx,
            &source.rule,
            &book,
            &chapter,
            Priority::Bulk,
        )
        .await;
        // 抓取返回后先检查取消：目录可能已刷新，旧正文不能写回新序号
        if ctrl.cancelled.load(Ordering::SeqCst) {
            return Ok(RunEnd::Cancelled);
        }
        match res {
            Ok(f) => {
                // 写入前再次确认目录里该序号的章节没有变化（避免刷新目录后旧正文写错位）
                match state.db.get_chapter(book_id, idx)? {
                    Some(current) if current.url == chapter.url => {}
                    _ => return Ok(RunEnd::Cancelled),
                }
                state.db.save_cached_content(
                    book_id,
                    idx,
                    &crate::chapters::title(&f.title, &book.name),
                    &f.content,
                )?;
                job.cursor_idx = job.cursor_idx.max(idx + 1);
                job.failures.retain(|f| f.idx != idx);
                job.failed = legacy_failed + job.failures.len() as i64;
                job.done += 1;
                job.wait_reason = None;
                job.last_error = None;
                job.updated_at = now_ms();
                consecutive_fail = 0;
                state.db.save_cache_job(&job)?;
                emit_job(app, &job);
            }
            Err(e) => {
                if ctrl.paused.load(Ordering::SeqCst) {
                    return Ok(RunEnd::Paused);
                }
                if siteguard::parse_cf_error(&e).is_some() {
                    return Ok(RunEnd::Error(
                        "站点需要 Cloudflare 人机验证，请先到详情页刷新目录或完成验证后再继续".into(),
                    ));
                }
                // 失败章跳过，不拖死整本任务
                job.cursor_idx = job.cursor_idx.max(idx + 1);
                let attempts = job.failures.iter().find(|f| f.idx == idx).map_or(1, |f| f.attempts + 1);
                job.failures.retain(|f| f.idx != idx);
                let gap = match attempts { 1 => 3, 2 => 8, _ => job.to_idx + 1 };
                job.failures.push(crate::models::CacheFailure {
                    idx, title: chapter.title.clone(), attempts, error: truncate(&e, 180),
                    next_cursor: job.cursor_idx.saturating_add(gap),
                    retry_at: now_ms() + 1000 * (1_i64 << attempts.min(6)),
                });
                job.failed = legacy_failed + job.failures.len() as i64;
                job.wait_reason = None;
                job.last_error = Some(truncate(&e, 180));
                job.updated_at = now_ms();
                consecutive_fail += 1;
                state.db.save_cache_job(&job)?;
                emit_job(app, &job);
                if consecutive_fail >= 5 && job.failures.len() >= 5 {
                    return Ok(RunEnd::Error(format!(
                        "连续 5 章失败，已暂停：{}",
                        truncate(&e, 160)
                    )));
                }
            }
        }
    }
}

/// 网页正文只返回番茄试读时改取 App 正文；预取和批量缓存与阅读页共用同一条回退。
async fn fetch_content_with_preview_fallback(
    state: &AppState,
    ctx: &EngineContext<'_>,
    source: &crate::models::BookSource,
    book: &crate::models::Book,
    chapter: &crate::models::Chapter,
    priority: Priority,
) -> Result<engine::FetchedContent, String> {
    match engine::fetch_content_with_priority(ctx, source, &chapter.url, &chapter.title, priority).await {
        Err(error) if crate::fanqie_app::should_fetch_preview(&error) => {
            state.fanqie_app.resolve_preview(&book.url, chapter, &error).await
        }
        result => result,
    }
}

/// 阅读时预取后 N 章（P1）。静默执行，失败不影响阅读。
pub fn spawn_prefetch(
    state: AppState,
    book_id: String,
    from_idx: i64,
    count: usize,
    first: tokio::sync::oneshot::Sender<(String, String)>,
) {
    if count == 0 || from_idx < 0 {
        return;
    }
    let mut stopped = state.cache.inner.stop_prefetch.subscribe();
    // 新一轮预取取代旧轮次：旧轮次抓完手上这一章后不再继续后面的章节，
    // 避免快速翻章时多轮预取在站点队列里叠加、把最新的下一章排在后面。
    let generation = state.cache.inner.prefetch_gen.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        // 只按索引读取所需章节；第一章完成即可交给阅读页，不必等待其余预取。
        let mut first = Some(first);
        let Ok(Some(book)) = state.db.get_book(&book_id) else { return };
        let Ok(Some(source)) = state.db.get_source(&book.source_id) else { return };
        let (_, _, normal, dynamic) = state.settings().engine_mode.limits();
        let cap = if source.rule.content.render.is_some() { dynamic } else { normal };
        for idx in from_idx..from_idx.saturating_add(count.min(cap) as i64) {
            if stopped.has_changed().unwrap_or(true) { break; }
            if state.cache.inner.prefetch_gen.load(Ordering::SeqCst) != generation { break; }
            let Ok(Some(chapter)) = state.db.get_chapter(&book_id, idx) else { break; };
            let key = (book_id.clone(), idx);
            let slot = {
                let mut inflight = lock(&state.cache.inner.prefetch_inflight);
                if let Some(existing) = inflight.get(&key).cloned() {
                    drop(inflight);
                    // 同一章已在其他轮次预取：这一轮跳过它，但首章的结果仍要回传给阅读页。
                    if idx == from_idx {
                        if let Some(tx) = first.take() {
                            tauri::async_runtime::spawn(async move {
                                if let Some(Ok((title, content))) = wait_prefetch_slot(existing).await {
                                    let _ = tx.send((title, content));
                                }
                            });
                        }
                    }
                    continue;
                }
                let (tx, rx) = tokio::sync::watch::channel(None);
                inflight.insert(key.clone(), rx);
                tx
            };
            let result: Result<(), String> = async {
                if let Some(cached) = state.db.get_cached_content(&book_id, idx)? {
                    if idx == from_idx {
                        if let Some(tx) = first.take() {
                            let _ = tx.send((
                                crate::chapters::title(&cached.0, &book.name),
                                cached.1,
                            ));
                        }
                    }
                    return Ok(());
                }
                let Some(book) = state.db.get_book(&book_id)? else {
                    return Err("书籍不存在".into());
                };
                let Some(source) = state.db.get_source(&book.source_id)? else {
                    return Err("书源不存在".into());
                };
                if let Some(rem) = state.scheduler.cooldown_remaining(&chapter.url) {
                    if rem > Duration::from_millis(200) {
                        return Err("站点冷却中，跳过预取".into());
                    }
                }
                let settings = state.settings();
                let ctx = EngineContext {
                    client: &state.client,
                    guard: &state.guard,
                    settings: &settings,
                    scheduler: &state.scheduler.prefetch(&source.rule),
                };
                let f = tokio::select! {
                    biased;
                    _ = stopped.changed() => return Err("已停止自动预取".into()),
                    result = fetch_content_with_preview_fallback(&state, &ctx, &source.rule, &book, &chapter, Priority::Prefetch) => result?,
                };
                match state.db.get_chapter(&book_id, idx)? {
                    Some(current) if current.url == chapter.url => {}
                    _ => return Err("目录已变化，放弃预取".into()),
                }
                state.db.save_cached_content(
                    &book_id,
                    idx,
                    &crate::chapters::title(&f.title, &book.name),
                    &f.content,
                )?;
                if idx == from_idx {
                    if let Some(tx) = first.take() {
                        let _ = tx.send((
                            crate::chapters::title(&f.title, &book.name),
                            f.content,
                        ));
                    }
                }
                Ok(())
            }
            .await;
            // 先把结果发布给正在等这一章的阅读页，再移除在途标记：
            // 翻到正在预取的章节时直接拿结果展示，不再重复发前台请求排在预取后面。
            let outcome: PrefetchOutcome = match &result {
                Ok(()) => match state.db.get_cached_content(&book_id, idx) {
                    Ok(Some(pair)) => Ok(pair),
                    Ok(None) => Err("预取结果未写入缓存".into()),
                    Err(e) => Err(e),
                },
                Err(e) => Err(e.clone()),
            };
            lock(&state.cache.inner.prefetch_inflight).remove(&key);
            let _ = slot.send(Some(outcome));
            if let Err(error) = &result {
                // 预取失败时停止本轮后续预取，避免继续打扰站点；用户翻到那一章时按当前章请求
                eprintln!("[prefetch] {book_id}#{idx} 未缓存，本轮停止：{error}");
                break;
            }
        }
    });
}

/// 等待一个在途预取槽位发布结果；发送端被丢弃时返回最后看到的值。
async fn wait_prefetch_slot(
    mut rx: tokio::sync::watch::Receiver<Option<PrefetchOutcome>>,
) -> Option<PrefetchOutcome> {
    loop {
        let current = rx.borrow_and_update().clone();
        if current.is_some() {
            return current;
        }
        if rx.changed().await.is_err() {
            return rx.borrow().clone();
        }
    }
}

/// 供命令层查询（避免 cache 模块直接暴露底层字段）
pub fn get_job(state: &AppState, book_id: &str) -> Result<Option<CacheJob>, String> {
    state.db.get_cache_job(book_id)
}

pub fn list_jobs(state: &AppState) -> Result<Vec<CacheJob>, String> {
    state.db.list_cache_jobs()
}

/// 测试辅助：直接读取 db 句柄类型（仅用于单元测试模块编译时的类型推导）
#[allow(dead_code)]
fn _db_type_hint(_db: &Db) {}

#[cfg(test)]
mod prefetch_tests {
    use super::*;
    use crate::models::{AddBookInput, AppSettings, Chapter, EngineMode};
    use crate::rules::front_guard::GuardState;
    use crate::rules::scheduler::HostScheduler;
    use reqwest::cookie::Jar;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn probe_state(db: Db, dir: &std::path::Path, settings: AppSettings) -> AppState {
        AppState {
            db: db.clone(),
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            guard: Arc::new(GuardState::new(Arc::new(Jar::default()))),
            settings: Arc::new(Mutex::new(settings)),
            siteguard: Arc::new(crate::rules::siteguard::GuardRuntime::new()),
            scheduler: HostScheduler::new(Some(db)),
            cache: CacheManager::new(),
            fanqie_app: crate::fanqie_app::Manager::new(dir.join("fanqie")),
            startup_migration: Arc::new(Mutex::new(None)),
            tz_offset_minutes: Arc::new(Mutex::new(0)),
            html_dialog: Arc::new(Mutex::new(None)),
        }
    }

    async fn mock_book(state: &AppState, base: &str) -> (String, String) {
        let raw = serde_json::json!({
            "bookSourceName": "probe", "bookSourceUrl": base,
            "ruleContent": {"content": "@css:#c@html", "title": "@css:h1@text"}
        });
        let (source, report) = crate::rules::legado::convert_legado(&raw).unwrap();
        let saved = state.db.save_source(&source, &report, &raw).unwrap();
        let book = state
            .db
            .add_book(&AddBookInput {
                source_id: saved.id.clone(),
                book_url: format!("{base}/book/1"),
                name: "probe".into(),
                author: String::new(),
                cover: String::new(),
                intro: String::new(),
                kind: String::new(),
                word_count: String::new(),
                last_chapter: String::new(),
            })
            .unwrap();
        let chapters: Vec<Chapter> = (0..6)
            .map(|i| Chapter { idx: i, title: format!("第{}章", i + 1), url: format!("{base}/book/ch{}", i + 1) })
            .collect();
        state.db.save_chapters(&book.id, "/toc", &chapters).unwrap();
        (saved.id, book.id)
    }

    /// 返回 (base_url, 每章命中次数)。每个请求延迟 250ms，保证等待方有机会看到在途预取。
    async fn mock_server() -> (String, Arc<Mutex<HashMap<String, usize>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits: Arc<Mutex<HashMap<String, usize>>> = Arc::new(Mutex::new(HashMap::new()));
        let counter = hits.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let counter = counter.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = sock.read(&mut buf).await;
                    let req = String::from_utf8_lossy(&buf);
                    let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                    *lock(&counter).entry(path.clone()).or_insert(0) += 1;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    let body = format!("<html><body><h1>标题{path}</h1><div id=\"c\"><p>正文{path}</p></div></body></html>");
                    let _ = sock.write_all(format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(), body
                    ).as_bytes()).await;
                });
            }
        });
        (base, hits)
    }

    async fn wait_cached(state: &AppState, book_id: &str, idx: i64) -> Option<(String, String)> {
        for _ in 0..80 {
            if let Some(pair) = state.db.get_cached_content(book_id, idx).unwrap() { return Some(pair); }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        None
    }

    #[tokio::test]
    async fn reader_reuses_inflight_prefetch_without_duplicate_request() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("probe.db")).unwrap();
        let (base, hits) = mock_server().await;
        let mut settings = AppSettings::default();
        settings.engine_mode = EngineMode::Balanced;
        settings.prefetch_chapters = 3;
        settings.timeout_ms = 5000;
        settings.max_retries = 0;
        let state = probe_state(db, dir.path(), settings);
        let (_, book_id) = mock_book(&state, &base).await;

        let (tx, rx) = tokio::sync::oneshot::channel();
        spawn_prefetch(state.clone(), book_id.clone(), 1, 3, tx);
        // 阅读页翻到正在预取的下一章：等待在途结果，而不是再发一条重复请求。
        let waited = tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                if let Some(outcome) = state.cache.wait_prefetch(&book_id, 1).await {
                    break outcome;
                }
                // 预取可能已经完成并清掉在途标记，直接看缓存。
                if let Some(pair) = state.db.get_cached_content(&book_id, 1).unwrap() {
                    break Ok(pair);
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("wait_prefetch timed out");
        let (_, content) = waited.expect("in-flight prefetch should succeed");
        assert!(content.contains("/book/ch2"), "content={content}");
        let first = tokio::time::timeout(Duration::from_secs(8), rx).await.unwrap().unwrap();
        assert!(first.1.contains("/book/ch2"));
        for idx in 2..=3 {
            assert!(wait_cached(&state, &book_id, idx).await.is_some(), "chapter {idx} not cached");
        }
        // 等待复用不应造成重复请求：每章只抓一次。
        let hits = lock(&hits);
        for idx in 1..=3 {
            assert_eq!(hits.get(&format!("/book/ch{}", idx + 1)).copied().unwrap_or(0), 1, "chapter {idx} requested more than once: {hits:?}");
        }
    }

    #[tokio::test]
    async fn new_round_supersedes_old_round_without_wasting_requests() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("probe.db")).unwrap();
        let (base, hits) = mock_server().await;
        let mut settings = AppSettings::default();
        settings.engine_mode = EngineMode::Balanced;
        settings.prefetch_chapters = 3;
        settings.timeout_ms = 5000;
        settings.max_retries = 0;
        let state = probe_state(db, dir.path(), settings);
        let (_, book_id) = mock_book(&state, &base).await;

        let (tx1, _rx1) = tokio::sync::oneshot::channel();
        spawn_prefetch(state.clone(), book_id.clone(), 1, 3, tx1);
        assert!(wait_cached(&state, &book_id, 1).await.is_some(), "chapter 1 not cached");
        // 用户已经翻到第 2 章：新一轮从第 3 章开始，旧轮次抓完手上的第 2 章后停止。
        let (tx2, _rx2) = tokio::sync::oneshot::channel();
        spawn_prefetch(state.clone(), book_id.clone(), 3, 2, tx2);
        for idx in 2..=4 {
            assert!(wait_cached(&state, &book_id, idx).await.is_some(), "chapter {idx} not cached");
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
        let hits = lock(&hits);
        for idx in 1..=4 {
            let count = hits.get(&format!("/book/ch{}", idx + 1)).copied().unwrap_or(0);
            assert_eq!(count, 1, "chapter {idx} requested {count} times: {hits:?}");
        }
    }
}
