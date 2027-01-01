//! 礼貌抓取调度器（HostScheduler）
//!
//! 所有书源请求统一经过这里，按站点（可注册域名）分桶：
//! - 单站同一时刻只允许 1 个在途请求，全局并发上限按运行模式调整；
//! - 基线间隔约 1.3 秒，并叠加 ±30% 随机抖动；
//! - 四级优先级：P0 当前章 > P1 预取 > P2 刷新目录 > P3 整本批量缓存，
//!   低优先级在等待间隔时会让高优先级先走；
//! - AIMD 自适应：429 / 503 / 超时 / 高延迟会拉长间隔并触发整站冷却
//!   （30s 起指数递增，尊重 Retry-After），连续 3 次触发熔断提示；
//!   连续成功后逐步恢复到基线；
//! - 冷却与自适应间隔持久化到 SQLite，重启后仍然生效。

use crate::db::{now_ms, Db, HostStateRow};
use crate::models::{SchedulerHostStatus, SchedulerStatus};
use rand::Rng;
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

static NEXT_WAITER_ID: AtomicU64 = AtomicU64::new(1);

/// 请求优先级：数值越小越优先。
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Priority {
    /// P0：用户正在等的当前章正文、搜索、试跑等交互请求
    Interactive = 0,
    /// P1：阅读时自动预取后 N 章
    Prefetch = 1,
    /// P2：刷新目录 / 书架全部目录刷新
    Refresh = 2,
    /// P3：整本批量缓存
    Bulk = 3,
}

#[derive(Clone, Copy, Debug)]
pub struct SchedulerConfig {
    pub base_interval_ms: u64,
    pub jitter_pct: u64,
    pub max_interval_ms: u64,
    pub cooldown_base_ms: u64,
    pub cooldown_max_ms: u64,
    pub timeout_cooldown_ms: u64,
    pub max_global_concurrency: usize,
    pub slow_latency_ms: u64,
    /// 每处理多少章额外休息一次（批量缓存）
    pub batch_size: i64,
    pub batch_cooldown_min_ms: u64,
    pub batch_cooldown_max_ms: u64,
}

impl Default for SchedulerConfig {
    fn default() -> Self {
        Self {
            base_interval_ms: 1300,
            jitter_pct: 30,
            max_interval_ms: 15_000,
            cooldown_base_ms: 30_000,
            cooldown_max_ms: 300_000,
            timeout_cooldown_ms: 5_000,
            max_global_concurrency: 3,
            slow_latency_ms: 8_000,
            batch_size: 50,
            batch_cooldown_min_ms: 10_000,
            batch_cooldown_max_ms: 30_000,
        }
    }
}

impl SchedulerConfig {
    /// 单元测试用的快速参数（毫秒级间隔）。
    pub fn for_tests() -> Self {
        Self {
            base_interval_ms: 80,
            jitter_pct: 0,
            max_interval_ms: 400,
            cooldown_base_ms: 60,
            cooldown_max_ms: 240,
            timeout_cooldown_ms: 30,
            max_global_concurrency: 2,
            slow_latency_ms: 5_000,
            batch_size: 3,
            batch_cooldown_min_ms: 20,
            batch_cooldown_max_ms: 40,
        }
    }
}

/// 一次请求的结果，用于驱动自适应限速。
#[derive(Clone, Debug)]
pub enum RequestOutcome {
    Success { status: u16, latency_ms: u64 },
    HttpError {
        status: u16,
        retry_after_ms: Option<u64>,
        latency_ms: u64,
    },
    NetworkError { timeout: bool, latency_ms: u64 },
    /// 遇到 Cloudflare 人机验证（不是限流，不追加冷却，但保留正常间隔）
    Challenge,
}

struct Waiter {
    id: u64,
    priority: Priority,
}

struct HostRuntime {
    host: String,
    busy: bool,
    next_allowed: Option<Instant>,
    cooldown_until: Option<Instant>,
    interval_ms: u64,
    consecutive_blocks: u32,
    total_requests: u64,
    total_blocks: u64,
    last_status: Option<u16>,
    last_latency_ms: u64,
    last_error: Option<String>,
    waiters: Vec<Waiter>,
}

struct HostEntry {
    runtime: Mutex<HostRuntime>,
    notify: Notify,
}

// Changing the cap never cancels active requests or creates a second pool.
struct Limit {
    state: Mutex<(usize, usize)>,
    changed: Notify,
}

impl Limit {
    fn new(cap: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new((0, cap.max(1))),
            changed: Notify::new(),
        })
    }
    fn resize(&self, cap: usize) {
        lock(&self.state).1 = cap;
        self.changed.notify_waiters();
    }
    async fn acquire(self: &Arc<Self>) -> Slot {
        loop {
            let wait = self.changed.notified();
            {
                let mut state = lock(&self.state);
                if state.0 < state.1 {
                    state.0 += 1;
                    return Slot(self.clone());
                }
            }
            wait.await;
        }
    }
}

pub(super) struct Slot(Arc<Limit>);
impl Drop for Slot {
    fn drop(&mut self) {
        lock(&self.0.state).0 -= 1;
        self.0.changed.notify_waiters();
    }
}

struct QueueGuard {
    entry: Arc<HostEntry>,
    id: u64,
    reserved: bool,
    transferred: bool,
}
impl Drop for QueueGuard {
    fn drop(&mut self) {
        if self.transferred {
            return;
        }
        let mut rt = lock(&self.entry.runtime);
        rt.waiters.retain(|w| w.id != self.id);
        if self.reserved {
            rt.busy = false;
        }
        drop(rt);
        self.entry.notify.notify_waiters();
    }
}

struct Inner {
    cfg: SchedulerConfig,
    hosts: Mutex<HashMap<String, Arc<HostEntry>>>,
    global: Arc<Limit>,
    js: Arc<Limit>,
    web: Arc<Limit>,
    recent: Mutex<std::collections::VecDeque<(String, String)>>,
    prefetch_denials: Mutex<std::collections::VecDeque<(String, String)>>,
    script_permissions: Mutex<(Vec<String>, Vec<crate::models::ScriptGrant>)>,
    /// 书源脚本运行时状态的内存镜像（键：source\0scope\0key），跨阶段/页面共享
    kv_mem: Mutex<HashMap<String, String>>,
    db: Option<Db>,
}

/// 调度器内存镜像的条目上限（cacheMem 只存在内存里，防止脚本无限写入）
const MAX_KV_MEM: usize = 4096;

#[derive(Clone)]
pub struct HostScheduler {
    inner: Arc<Inner>,
    pub(crate) consent: super::consent::Consent,
    pub(crate) headless: bool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 把 URL 或主机名归一为“站点桶”：例如 book.washai.net / www.washai.net → washai.net，
/// example.com.cn 保留三级后缀，IP / localhost 原样返回。
pub fn bucket_host(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return "unknown".to_string();
    }
    let host_raw = if trimmed.contains("://") {
        url::Url::parse(trimmed)
            .ok()
            .and_then(|u| u.host_str().map(|s| s.to_string()))
            .unwrap_or_default()
    } else {
        let no_path = trimmed.split('/').next().unwrap_or(trimmed);
        let no_user = no_path.rsplit('@').next().unwrap_or(no_path);
        if no_user.starts_with('[') {
            no_user
                .split(']')
                .next()
                .unwrap_or(no_user)
                .trim_start_matches('[')
                .to_string()
        } else {
            no_user.split(':').next().unwrap_or(no_user).to_string()
        }
    };
    let host = host_raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return "unknown".to_string();
    }
    if host.parse::<IpAddr>().is_ok() || !host.contains('.') {
        return host;
    }
    let parts: Vec<&str> = host.split('.').filter(|s| !s.is_empty()).collect();
    if parts.len() < 2 {
        return host;
    }
    let last_two = format!("{}.{}", parts[parts.len() - 2], parts[parts.len() - 1]);
    let three_part_suffixes = [
        "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "com.hk", "com.tw", "co.jp", "co.uk",
        "com.au", "com.sg", "com.my",
    ];
    let start = if parts.len() >= 3 && three_part_suffixes.contains(&last_two.as_str()) {
        parts.len() - 3
    } else {
        parts.len() - 2
    };
    parts[start..].join(".")
}

fn jitter_ms(base: u64, pct: u64) -> u64 {
    if base == 0 {
        return 0;
    }
    let pct = pct.min(90);
    let lo = base.saturating_mul(100 - pct) / 100;
    let hi = (base.saturating_mul(100 + pct) / 100).max(lo);
    if hi <= lo {
        return lo;
    }
    rand::thread_rng().gen_range(lo..=hi)
}

impl HostScheduler {
    // Keep origins only, never paths, query strings, request bodies or headers.
    pub(super) fn note_target(&self, id: &str, url: &url::Url) {
        if !matches!(url.scheme(), "http" | "https") { return; }
        let item = (id.to_owned(), url.origin().ascii_serialization());
        let mut recent = lock(&self.inner.recent);
        recent.retain(|entry| entry != &item);
        recent.push_front(item);
        recent.truncate(512);
    }

    pub(crate) fn recent_targets(&self, id: &str) -> Vec<String> {
        lock(&self.inner.recent).iter().filter(|(key, _)| key == id)
            .take(12).map(|(_, origin)| origin.clone()).collect()
    }

    pub(crate) fn forget_source(&self, id: &str) {
        lock(&self.inner.recent).retain(|(key, _)| key != id);
        lock(&self.inner.prefetch_denials).retain(|(key, _)| key != id);
        lock(&self.inner.kv_mem).retain(|key, _| key.split('\0').next() != Some(id));
    }

    pub fn foreground(&self, app: &tauri::AppHandle, rule: &crate::models::BookSource) -> Self {
        Self {
            inner: self.inner.clone(),
            headless: self.headless,
            consent: super::consent::Consent::foreground(app, &rule.name).bind(self.inner.db.as_ref(), rule),
        }
    }

    pub(crate) fn last_prefetch_denial(&self, id: &str) -> Option<String> {
        lock(&self.inner.prefetch_denials).iter()
            .find(|(key, _)| key == id).map(|(_, notice)| notice.clone())
    }

    pub(crate) fn prefetch(&self, rule: &crate::models::BookSource) -> Self {
        let mut scheduler = self.background(rule);
        let inner = self.inner.clone();
        let id = rule.id.clone();
        // 在授权检查处记录，避免脚本捕获异常后丢失原因。仅保留站点和固定说明。
        scheduler.consent.blocked = Some(Arc::new(move |origin, reason| {
            let mut denials = lock(&inner.prefetch_denials);
            denials.retain(|(key, _)| key != &id);
            denials.push_front((id.clone(), format!("{origin}（{reason}）")));
            denials.truncate(128);
        }));
        scheduler
    }

    pub fn background(&self, rule: &crate::models::BookSource) -> Self {
        Self {
            inner: self.inner.clone(),
            headless: self.headless,
            consent: super::consent::Consent::default().bind(self.inner.db.as_ref(), rule),
        }
    }

    pub fn new(db: Option<Db>) -> Self {
        Self::with_config(db, SchedulerConfig::default())
    }

    pub fn with_config(db: Option<Db>, cfg: SchedulerConfig) -> Self {
        let inner = Arc::new(Inner {
            cfg,
            hosts: Mutex::new(HashMap::new()),
            global: Limit::new(cfg.max_global_concurrency),
            js: Limit::new(2),
            web: Limit::new(1),
            recent: Mutex::default(),
            prefetch_denials: Mutex::default(),
            script_permissions: Mutex::default(),
            kv_mem: Mutex::new(HashMap::new()),
            db,
        });
        let scheduler = Self { inner, consent: Default::default(), headless: false };
        if let Some(db) = &scheduler.inner.db {
            if let Ok(rows) = db.load_host_states() {
                for row in rows {
                    scheduler.restore_row(row);
                }
            }
        }
        scheduler
    }

    fn restore_row(&self, row: HostStateRow) {
        let cfg = self.inner.cfg;
        let mut hosts = lock(&self.inner.hosts);
        let entry = hosts
            .entry(row.host.clone())
            .or_insert_with(|| {
                Arc::new(HostEntry {
                    runtime: Mutex::new(HostRuntime {
                        host: row.host.clone(),
                        busy: false,
                        next_allowed: None,
                        cooldown_until: None,
                        interval_ms: cfg.base_interval_ms,
                        consecutive_blocks: 0,
                        total_requests: 0,
                        total_blocks: 0,
                        last_status: None,
                        last_latency_ms: 0,
                        last_error: None,
                        waiters: Vec::new(),
                    }),
                    notify: Notify::new(),
                })
            })
            .clone();
        let mut rt = lock(&entry.runtime);
        let now_epoch = now_ms();
        let remaining = row.cooldown_until.saturating_sub(now_epoch);
        rt.total_requests = row.total_requests.max(0) as u64;
        rt.total_blocks = row.total_blocks.max(0) as u64;
        rt.last_status = row.last_status.and_then(|s| u16::try_from(s).ok());
        rt.last_latency_ms = row.last_latency_ms.max(0) as u64;
        rt.last_error = row.last_error.clone();
        if remaining > 0 {
            rt.cooldown_until = Some(Instant::now() + Duration::from_millis(remaining as u64));
            rt.consecutive_blocks = row.consecutive_blocks.max(0) as u32;
            rt.interval_ms = (row.interval_ms as u64).clamp(cfg.base_interval_ms, cfg.max_interval_ms);
        } else {
            // 冷却已经过期：从基线间隔重新开始，避免重启后永久变慢
            rt.cooldown_until = None;
            rt.consecutive_blocks = 0;
            rt.interval_ms = cfg.base_interval_ms;
        }
    }

    pub fn apply_settings(&self, settings: &crate::models::AppSettings) {
        self.apply_mode(settings.engine_mode);
        if self.headless {
            *lock(&self.inner.script_permissions) = (settings.script_get_sources.clone(), settings.script_grants.clone());
        }
    }
    // ---------- 书源脚本运行时状态（跨阶段共享，按书源隔离） ----------
    /// 读取脚本状态。`source`/`cookie`/`loginInfo`/`loginHeader`/`book`/`cache` 落在内存镜像与数据库；
    /// `cacheMem` 只存在于当前进程的调度器里。
    pub fn store_get(&self, source_id: &str, scope: &str, key: &str) -> String {
        let full = format!("{source_id}\u{0}{scope}\u{0}{key}");
        {
            let mem = lock(&self.inner.kv_mem);
            if let Some(v) = mem.get(&full) {
                return v.clone();
            }
        }
        if scope == "cacheMem" {
            return String::new();
        }
        let Some(db) = &self.inner.db else {
            return String::new();
        };
        let value = db.runtime_kv_get(source_id, scope, key).unwrap_or_default();
        if !value.is_empty() {
            lock(&self.inner.kv_mem).insert(full, value.clone());
        }
        value
    }

    pub fn store_set(
        &self,
        source_id: &str,
        scope: &str,
        key: &str,
        value: &str,
    ) -> Result<(), String> {
        let full = format!("{source_id}\u{0}{scope}\u{0}{key}");
        {
            let mut mem = lock(&self.inner.kv_mem);
            if !mem.contains_key(&full) && mem.len() >= MAX_KV_MEM {
                return Err("脚本状态条目过多".into());
            }
            mem.insert(full, value.to_string());
        }
        if scope != "cacheMem" {
            if let Some(db) = &self.inner.db {
                db.runtime_kv_set(source_id, scope, key, value)?;
            }
        }
        Ok(())
    }

    pub fn store_del(&self, source_id: &str, scope: &str, key: &str) {
        let full = format!("{source_id}\u{0}{scope}\u{0}{key}");
        lock(&self.inner.kv_mem).remove(&full);
        if scope != "cacheMem" {
            if let Some(db) = &self.inner.db {
                let _ = db.runtime_kv_del(source_id, scope, key);
            }
        }
    }

    /// 删除某个书源在指定 scope 下的全部状态（如清除登录 Cookie）。
    pub fn store_clear_scope(&self, source_id: &str, scope: &str) {
        let prefix = format!("{source_id}\u{0}{scope}\u{0}");
        lock(&self.inner.kv_mem).retain(|key, _| !key.starts_with(&prefix));
        if scope != "cacheMem" {
            if let Some(db) = &self.inner.db {
                let _ = db.runtime_kv_clear_scope(source_id, scope);
            }
        }
    }

    /// 无界面内核/命令行通过设置显式给出的脚本补充请求预置许可；前台阅读不依赖它。
    pub(super) fn script_permitted(&self, id: &str, source: &str, url: &url::Url, method: &str) -> bool {
        if !self.headless || url.scheme() != "https" || method != "GET" { return false; }
        let permissions = lock(&self.inner.script_permissions);
        if !permissions.0.iter().any(|s| s == id) { return false; }
        if method == "GET" && url::Url::parse(source).is_ok_and(|site| site.origin() == url.origin()) {
            return true;
        }
        let origin = url.origin().ascii_serialization();
        permissions.1.iter().any(|g| g.source_id == id && g.method == method && g.origin == origin)
    }

    pub fn apply_mode(&self, mode: crate::models::EngineMode) {
        let (network, js, _, _) = mode.limits();
        self.inner.global.resize(network);
        self.inner.js.resize(js);
        self.inner.web.resize(
            if cfg!(desktop) && mode == crate::models::EngineMode::Performance {
                2
            } else {
                1
            },
        );
    }

    pub(super) async fn web_slot(&self) -> Slot {
        self.inner.web.acquire().await
    }

    pub(super) async fn js_slot(&self) -> Slot {
        self.inner.js.acquire().await
    }

    pub fn config(&self) -> SchedulerConfig {
        SchedulerConfig {
            max_global_concurrency: lock(&self.inner.global.state).1,
            ..self.inner.cfg
        }
    }

    fn host_entry(&self, host: &str) -> Arc<HostEntry> {
        let mut hosts = lock(&self.inner.hosts);
        if let Some(e) = hosts.get(host) {
            return e.clone();
        }
        let entry = Arc::new(HostEntry {
            runtime: Mutex::new(HostRuntime {
                host: host.to_string(),
                busy: false,
                next_allowed: None,
                cooldown_until: None,
                interval_ms: self.inner.cfg.base_interval_ms,
                consecutive_blocks: 0,
                total_requests: 0,
                total_blocks: 0,
                last_status: None,
                last_latency_ms: 0,
                last_error: None,
                waiters: Vec::new(),
            }),
            notify: Notify::new(),
        });
        hosts.insert(host.to_string(), entry.clone());
        entry
    }

    /// 获取一个站点请求许可（会按优先级排队、等待冷却与请求间隔、占用全局并发名额）。
    pub async fn acquire(&self, host_input: &str, priority: Priority) -> Result<RequestPermit, String> {
        let host = bucket_host(host_input);
        let entry = self.host_entry(&host);
        let id = NEXT_WAITER_ID.fetch_add(1, Ordering::Relaxed);
        let mut registered = false;
        let mut queue = QueueGuard {entry:entry.clone(),id,reserved:false,transferred:false};

        loop {
            let notified = entry.notify.notified();
            tokio::pin!(notified);
            let mut granted = false;
            let mut sleep_for: Option<Duration> = None;
            let mut cooldown_err: Option<String> = None;

            {
                let mut rt = lock(&entry.runtime);
                if !registered {
                    rt.waiters.push(Waiter { id, priority });
                    registered = true;
                    // 新来的可能优先级更高，唤醒正在等待的其他任务重新评估
                    entry.notify.notify_waiters();
                }
                let now = Instant::now();
                if let Some(until) = rt.cooldown_until {
                    let rem = until.saturating_duration_since(now);
                    if !rem.is_zero() {
                        if rem > Duration::from_millis(400) {
                            cooldown_err = Some(format!(
                                "站点 {} 风控冷却中，请约 {} 秒后再试",
                                host,
                                (rem.as_millis() as u64 + 999) / 1000
                            ));
                        } else {
                            sleep_for = Some(rem.min(Duration::from_millis(100)).max(Duration::from_millis(10)));
                        }
                    } else {
                        rt.cooldown_until = None;
                    }
                }

                if cooldown_err.is_none() && sleep_for.is_none() {
                    let best_id = rt
                        .waiters
                        .iter()
                        .min_by_key(|w| (w.priority as u8, w.id))
                        .map(|w| w.id);
                    if !rt.busy && best_id == Some(id) {
                        let now2 = Instant::now();
                        let wait = rt
                            .next_allowed
                            .and_then(|t| t.checked_duration_since(now2))
                            .filter(|d| !d.is_zero());
                        match wait {
                            Some(rem) => {
                                // 保持排队但先不占用站点；若高优先级到达会在下一次循环优先获得许可
                                sleep_for = Some(rem.min(Duration::from_millis(120)).max(Duration::from_millis(10)));
                            }
                            None => {
                                rt.waiters.retain(|w| w.id != id);
                                rt.busy = true;
                                granted = true;
                            }
                        }
                    }
                }
            }

            if granted {
                queue.reserved=true;
                let global = self.inner.global.acquire().await;
                queue.transferred=true;
                return Ok(RequestPermit {
                    scheduler: self.clone(),
                    host,
                    entry: entry.clone(),
                    global: Some(global),
                    started: Instant::now(),
                    finished: false,
                });
            }

            if let Some(err) = cooldown_err {
                let mut rt = lock(&entry.runtime);
                rt.waiters.retain(|w| w.id != id);
                drop(rt);
                entry.notify.notify_waiters();
                return Err(err);
            }

            match sleep_for {
                Some(d) => {
                    tokio::select! {
                        _ = &mut notified => {}
                        _ = tokio::time::sleep(d) => {}
                    }
                }
                None => {
                    notified.await;
                }
            }
        }
    }

    /// 站点还需要冷却多久（无冷却返回 None）。
    pub fn cooldown_remaining(&self, host_input: &str) -> Option<Duration> {
        let host = bucket_host(host_input);
        let entry = {
            let hosts = lock(&self.inner.hosts);
            hosts.get(&host).cloned()
        }?;
        let rt = lock(&entry.runtime);
        let now = Instant::now();
        rt.cooldown_until
            .and_then(|t| t.checked_duration_since(now))
            .filter(|d| !d.is_zero())
    }

    pub fn status(&self) -> SchedulerStatus {
        let cfg = self.inner.cfg;
        let now = Instant::now();
        let entries: Vec<Arc<HostEntry>> = {
            let hosts = lock(&self.inner.hosts);
            hosts.values().cloned().collect()
        };
        let mut hosts: Vec<SchedulerHostStatus> = entries
            .into_iter()
            .filter_map(|entry| {
                let rt = lock(&entry.runtime);
                let cooldown_remaining_ms = rt
                    .cooldown_until
                    .and_then(|t| t.checked_duration_since(now))
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                if rt.total_requests == 0 && cooldown_remaining_ms == 0 {
                    return None;
                }
                Some(SchedulerHostStatus {
                    host: rt.host.clone(),
                    interval_ms: rt.interval_ms,
                    base_interval_ms: cfg.base_interval_ms,
                    cooldown_remaining_ms,
                    circuit_open: cooldown_remaining_ms > 0 && rt.consecutive_blocks >= 3,
                    consecutive_blocks: rt.consecutive_blocks,
                    total_requests: rt.total_requests,
                    total_blocks: rt.total_blocks,
                    last_status: rt.last_status,
                    last_latency_ms: rt.last_latency_ms,
                    last_error: rt.last_error.clone(),
                })
            })
            .collect();
        hosts.sort_by(|a, b| {
            b.cooldown_remaining_ms
                .cmp(&a.cooldown_remaining_ms)
                .then_with(|| a.host.cmp(&b.host))
        });
        SchedulerStatus {
            hosts,
            base_interval_ms: cfg.base_interval_ms,
            max_global_concurrency: self.config().max_global_concurrency,
            max_interval_ms: cfg.max_interval_ms,
            cooldown_base_ms: cfg.cooldown_base_ms,
        }
    }

    /// 手动解除某个站点（或全部站点）的冷却并恢复基线间隔。
    pub fn reset(&self, host_input: Option<&str>) -> Result<(), String> {
        let cfg = self.inner.cfg;
        match host_input.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            Some(h) => {
                let bucket = bucket_host(h);
                let entry = self.host_entry(&bucket);
                {
                    let mut rt = lock(&entry.runtime);
                    rt.cooldown_until = None;
                    rt.consecutive_blocks = 0;
                    rt.interval_ms = cfg.base_interval_ms;
                    rt.next_allowed = None;
                    rt.last_error = None;
                }
                entry.notify.notify_waiters();
                if let Some(db) = &self.inner.db {
                    db.clear_host_cooldowns(Some(&bucket), cfg.base_interval_ms as i64)?;
                }
            }
            None => {
                let entries: Vec<Arc<HostEntry>> = {
                    let hosts = lock(&self.inner.hosts);
                    hosts.values().cloned().collect()
                };
                for entry in &entries {
                    let mut rt = lock(&entry.runtime);
                    rt.cooldown_until = None;
                    rt.consecutive_blocks = 0;
                    rt.interval_ms = cfg.base_interval_ms;
                    rt.next_allowed = None;
                    rt.last_error = None;
                    drop(rt);
                    entry.notify.notify_waiters();
                }
                if let Some(db) = &self.inner.db {
                    db.clear_host_cooldowns(None, cfg.base_interval_ms as i64)?;
                }
            }
        }
        Ok(())
    }
}

/// 一次在途请求的许可；必须调用 [`RequestPermit::finish`] 上报结果才能更新限速状态。
pub struct RequestPermit {
    scheduler: HostScheduler,
    host: String,
    entry: Arc<HostEntry>,
    global: Option<Slot>,
    started: Instant,
    finished: bool,
}

impl RequestPermit {
    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn elapsed_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    pub fn finish(mut self, outcome: RequestOutcome) {
        self.finished = true;
        let global = self.global.take();
        let latency = self.started.elapsed();
        finish_request(&self.scheduler.inner, &self.entry, &self.host, latency, outcome);
        drop(global);
    }
}

impl Drop for RequestPermit {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        // 异常路径兜底：释放站点占用，避免死锁
        let cfg = self.scheduler.inner.cfg;
        {
            let mut rt = lock(&self.entry.runtime);
            rt.busy = false;
            rt.next_allowed =
                Some(Instant::now() + Duration::from_millis(jitter_ms(cfg.base_interval_ms, cfg.jitter_pct)));
        }
        self.entry.notify.notify_waiters();
    }
}

fn apply_penalty(rt: &mut HostRuntime, cfg: &SchedulerConfig, cooldown_ms: Option<u64>, error: String) {
    let now = Instant::now();
    rt.consecutive_blocks = rt.consecutive_blocks.saturating_add(1);
    let doubled = rt
        .interval_ms
        .max(cfg.base_interval_ms)
        .saturating_mul(2)
        .min(cfg.max_interval_ms);
    rt.interval_ms = doubled.max(cfg.base_interval_ms);
    let exp = 1u64
        .checked_shl(rt.consecutive_blocks.saturating_sub(1).min(5))
        .unwrap_or(32);
    let cooldown = match cooldown_ms {
        Some(ms) => ms.max(1),
        None => cfg
            .cooldown_base_ms
            .saturating_mul(exp)
            .min(cfg.cooldown_max_ms)
            .max(1),
    };
    rt.cooldown_until = Some(now + Duration::from_millis(cooldown));
    rt.last_error = Some(error);
}

fn finish_request(
    inner: &Inner,
    entry: &Arc<HostEntry>,
    host: &str,
    latency: Duration,
    outcome: RequestOutcome,
) {
    let cfg = inner.cfg;
    let now_epoch = now_ms();
    let row: HostStateRow;
    {
        let mut rt = lock(&entry.runtime);
        rt.busy = false;
        let now = Instant::now();
        match outcome {
            RequestOutcome::Success { status, latency_ms } => {
                rt.total_requests += 1;
                rt.last_status = Some(status);
                rt.last_latency_ms = latency_ms;
                rt.last_error = None;
                rt.consecutive_blocks = 0;
                if let Some(until) = rt.cooldown_until {
                    if until <= now {
                        rt.cooldown_until = None;
                    }
                }
                if latency_ms > cfg.slow_latency_ms {
                    // 延迟异常升高：放慢请求间隔（不触发整站冷却）
                    rt.interval_ms = rt
                        .interval_ms
                        .max(cfg.base_interval_ms)
                        .saturating_mul(2)
                        .min(cfg.max_interval_ms);
                } else if rt.interval_ms > cfg.base_interval_ms {
                    // 正常成功后逐步恢复
                    let gap = rt.interval_ms - cfg.base_interval_ms;
                    let step = (gap / 4).max(10);
                    rt.interval_ms = rt.interval_ms.saturating_sub(step).max(cfg.base_interval_ms);
                }
            }
            RequestOutcome::HttpError {
                status,
                retry_after_ms,
                latency_ms,
            } => {
                rt.total_requests += 1;
                rt.last_status = Some(status);
                rt.last_latency_ms = latency_ms;
                let is_block = matches!(status, 403 | 429 | 503) || status >= 500;
                if is_block {
                    rt.total_blocks += 1;
                    let msg = format!("HTTP {}", status);
                    apply_penalty(&mut rt, &cfg, retry_after_ms, msg);
                } else {
                    rt.consecutive_blocks = 0;
                    rt.last_error = Some(format!("HTTP {}", status));
                }
            }
            RequestOutcome::NetworkError { timeout, latency_ms } => {
                rt.total_requests += 1;
                rt.total_blocks += 1;
                rt.last_latency_ms = latency_ms;
                rt.last_status = None;
                let exp = 1u64
                    .checked_shl(rt.consecutive_blocks.min(5))
                    .unwrap_or(32);
                let cooldown = cfg
                    .timeout_cooldown_ms
                    .saturating_mul(exp)
                    .min(cfg.cooldown_max_ms);
                let msg = if timeout {
                    "请求超时".to_string()
                } else {
                    "网络请求失败".to_string()
                };
                apply_penalty(&mut rt, &cfg, Some(cooldown), msg);
            }
            RequestOutcome::Challenge => {
                rt.total_requests += 1;
                rt.last_status = Some(403);
                rt.last_error = Some("Cloudflare 人机验证".to_string());
            }
        }
        let jittered = jitter_ms(rt.interval_ms.max(cfg.base_interval_ms), cfg.jitter_pct).max(1);
        let base = rt
            .cooldown_until
            .filter(|t| *t > now)
            .unwrap_or(now);
        rt.next_allowed = Some(base + Duration::from_millis(jittered));

        let cooldown_until_epoch = rt
            .cooldown_until
            .map(|t| now_epoch + t.saturating_duration_since(now).as_millis() as i64)
            .unwrap_or(0);
        row = HostStateRow {
            host: host.to_string(),
            interval_ms: rt.interval_ms as i64,
            cooldown_until: cooldown_until_epoch,
            consecutive_blocks: rt.consecutive_blocks as i64,
            total_requests: rt.total_requests as i64,
            total_blocks: rt.total_blocks as i64,
            last_status: rt.last_status.map(|s| s as i64),
            last_latency_ms: rt.last_latency_ms as i64,
            last_error: rt.last_error.clone(),
            updated_at: now_epoch,
        };
    }
    entry.notify.notify_waiters();
    if let Some(db) = &inner.db {
        let _ = db.save_host_state(&row);
    }
}

/// 批量缓存执行时使用的分批休息间隔（含随机抖动）。
pub fn batch_rest_duration(cfg: &SchedulerConfig) -> Duration {
    let lo = cfg.batch_cooldown_min_ms;
    let hi = cfg.batch_cooldown_max_ms.max(lo);
    let ms = if hi <= lo {
        lo
    } else {
        rand::thread_rng().gen_range(lo..=hi)
    };
    Duration::from_millis(ms)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn test_cfg(base: u64) -> SchedulerConfig {
        SchedulerConfig {
            base_interval_ms: base,
            jitter_pct: 0,
            max_interval_ms: base * 6,
            cooldown_base_ms: 40,
            cooldown_max_ms: 200,
            timeout_cooldown_ms: 20,
            max_global_concurrency: 2,
            slow_latency_ms: 5_000,
            batch_size: 3,
            batch_cooldown_min_ms: 20,
            batch_cooldown_max_ms: 40,
        }
    }

    #[test]
    fn recent_origins_are_bounded_redacted_and_scoped() {
        let scheduler = HostScheduler::new(None);
        for n in 0..15 {
            let url = url::Url::parse(&format!("https://s{n}.example.org/private?token=secret")).unwrap();
            scheduler.note_target("book", &url);
        }
        let entries = scheduler.recent_targets("book");
        assert_eq!(entries.len(), 12);
        assert_eq!(entries[0], "https://s14.example.org");
        assert!(scheduler.recent_targets("other").is_empty());
        scheduler.forget_source("book");
        assert!(scheduler.recent_targets("book").is_empty());
    }

    #[test]
    fn bucket_host_groups_subdomains_and_suffixes() {
        assert_eq!(bucket_host("https://book.washai.net/api/x"), "washai.net");
        assert_eq!(bucket_host("www.69shuba.com"), "69shuba.com");
        assert_eq!(bucket_host("m.example.com.cn"), "example.com.cn");
        assert_eq!(bucket_host("127.0.0.1:8080"), "127.0.0.1");
        assert_eq!(bucket_host("http://localhost:8787/x"), "localhost");
    }

    #[tokio::test]
    async fn pacing_respects_base_interval() {
        let sched = HostScheduler::with_config(None, test_cfg(90));
        let p = sched.acquire("https://example.com/a", Priority::Interactive).await.unwrap();
        p.finish(RequestOutcome::Success { status: 200, latency_ms: 5 });
        let started = Instant::now();
        let p2 = sched.acquire("example.com/b", Priority::Interactive).await.unwrap();
        assert!(started.elapsed() >= Duration::from_millis(85), "elapsed={:?}", started.elapsed());
        p2.finish(RequestOutcome::Success { status: 200, latency_ms: 5 });
    }

    #[tokio::test]
    async fn same_host_is_serial_and_global_concurrency_is_bounded() {
        let sched = HostScheduler::with_config(None, test_cfg(20));
        let active_same = Arc::new(AtomicUsize::new(0));
        let max_same = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for _ in 0..4 {
            let s = sched.clone();
            let a = active_same.clone();
            let m = max_same.clone();
            tasks.push(tokio::spawn(async move {
                let _permit = s.acquire("https://same.example.com/x", Priority::Bulk).await.unwrap();
                let now = a.fetch_add(1, Ordering::SeqCst) + 1;
                m.fetch_max(now, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(30)).await;
                a.fetch_sub(1, Ordering::SeqCst);
                // 不调用 finish 也可以，Drop 会兜底释放
            }));
        }
        for t in tasks {
            t.await.unwrap();
        }
        assert_eq!(max_same.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn priority_preempts_low_priority_pacing_waiter() {
        let sched = HostScheduler::with_config(None, test_cfg(200));
        let p = sched.acquire("https://prio.example.com/a", Priority::Interactive).await.unwrap();
        p.finish(RequestOutcome::Success { status: 200, latency_ms: 5 });

        let order = Arc::new(Mutex::new(Vec::<u8>::new()));
        let s1 = sched.clone();
        let o1 = order.clone();
        let low = tokio::spawn(async move {
            let p = s1.acquire("https://prio.example.com/b", Priority::Bulk).await.unwrap();
            o1.lock().unwrap().push(3);
            p.finish(RequestOutcome::Success { status: 200, latency_ms: 5 });
        });
        tokio::time::sleep(Duration::from_millis(40)).await;
        let s2 = sched.clone();
        let o2 = order.clone();
        let high = tokio::spawn(async move {
            let p = s2.acquire("https://prio.example.com/c", Priority::Interactive).await.unwrap();
            o2.lock().unwrap().push(0);
            p.finish(RequestOutcome::Success { status: 200, latency_ms: 5 });
        });
        high.await.unwrap();
        low.await.unwrap();
        assert_eq!(*order.lock().unwrap(), vec![0, 3]);
    }

    #[tokio::test]
    async fn http_429_triggers_cooldown_and_circuit_breaker() {
        let mut cfg = test_cfg(30);
        cfg.cooldown_base_ms = 450;
        cfg.cooldown_max_ms = 1200;
        cfg.max_interval_ms = 120;
        let sched = HostScheduler::with_config(None, cfg);
        let host = "https://limited.example.com/x";
        for _ in 0..3 {
            let permit = loop {
                match sched.acquire(host, Priority::Interactive).await {
                    Ok(p) => break p,
                    Err(e) => {
                        assert!(e.contains("冷却中"), "unexpected error: {}", e);
                        tokio::time::sleep(Duration::from_millis(15)).await;
                    }
                }
            };
            permit.finish(RequestOutcome::HttpError {
                status: 429,
                retry_after_ms: None,
                latency_ms: 10,
            });
        }
        // 熔断：冷却中拒绝请求
        let err = sched.acquire(host, Priority::Interactive).await.err().expect("should be cooling down");
        assert!(err.contains("冷却中"));
        let st = sched.status();
        let h = st.hosts.iter().find(|h| h.host == "example.com").unwrap();
        assert!(h.circuit_open);
        assert!(h.consecutive_blocks >= 3);
        assert!(h.interval_ms > h.base_interval_ms);
        // 手动重置后恢复
        sched.reset(Some("limited.example.com")).unwrap();
        let permit = sched.acquire(host, Priority::Interactive).await.unwrap();
        permit.finish(RequestOutcome::Success { status: 200, latency_ms: 10 });
        let h = sched.status().hosts.into_iter().find(|h| h.host == "example.com").unwrap();
        assert_eq!(h.consecutive_blocks, 0);
        assert_eq!(h.interval_ms, h.base_interval_ms);
    }

    #[tokio::test]
    async fn retry_after_is_respected() {
        let sched = HostScheduler::with_config(None, test_cfg(20));
        let permit = sched.acquire("https://retry.example.com/x", Priority::Interactive).await.unwrap();
        permit.finish(RequestOutcome::HttpError {
            status: 503,
            retry_after_ms: Some(180),
            latency_ms: 10,
        });
        let remaining = sched.cooldown_remaining("retry.example.com").unwrap();
        assert!(remaining >= Duration::from_millis(120), "remaining={:?}", remaining);
    }
}
#[cfg(test)]
mod mode_tests {
    use super::*;
    use crate::models::EngineMode;
    #[tokio::test]
    async fn active_limits_and_cancellation() {
        let s=HostScheduler::new(None);
        s.apply_mode(EngineMode::Saver);
        assert_eq!(s.config().max_global_concurrency,4);
        let _first=s.js_slot().await;
        assert!(tokio::time::timeout(Duration::from_millis(10),s.js_slot()).await.is_err());
        s.apply_mode(EngineMode::Balanced);
        let _second=s.js_slot().await;
        assert_eq!(s.config().max_global_concurrency,8);
        s.inner.global.resize(1);
        let p=s.acquire("a.org",Priority::Interactive).await.unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(15),s.acquire("b.org",Priority::Prefetch)).await.is_err());
        drop(p);
        let _b=tokio::time::timeout(Duration::from_secs(1),s.acquire("b.org",Priority::Interactive)).await.unwrap().unwrap();
    }
}
