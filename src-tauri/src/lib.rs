mod cache;
mod chapters;
mod desktop_recovery;
mod preview;
mod db;
mod fanqie_app;
mod models;
mod online_fonts;
mod rules;
pub mod kernel;
mod system_fonts;
mod tts;
mod updates;

use cache::CacheManager;
use db::Db;
use models::*;
use reqwest::cookie::Jar;
use rules::engine::{self, EngineContext};
use rules::front_guard::GuardState;
use rules::legado;
use rules::scheduler::{self, HostScheduler, Priority};
use rules::siteguard::{self, GuardKind};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "windows")]
pub use desktop_recovery::relaunch_unelevated_if_needed;

static SOURCE_TEST_CANCEL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static CATALOG_REFRESH_CANCEL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static SEARCH_CANCEL_THROUGH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

async fn wait_for_cancel(flag: &'static std::sync::atomic::AtomicBool) {
  while !flag.load(std::sync::atomic::Ordering::SeqCst) {
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
  }
}

#[tauri::command]
fn cancel_source_test() {
  SOURCE_TEST_CANCEL.store(true, std::sync::atomic::Ordering::SeqCst);
}

#[tauri::command]
fn cancel_catalog_refresh() {
  CATALOG_REFRESH_CANCEL.store(true, std::sync::atomic::Ordering::SeqCst);
}

#[tauri::command]
fn cancel_search_books(request_id: u64) {
  SEARCH_CANCEL_THROUGH.fetch_max(request_id, std::sync::atomic::Ordering::SeqCst);
}

async fn wait_for_search_cancel(request_id: u64) {
  while SEARCH_CANCEL_THROUGH.load(std::sync::atomic::Ordering::SeqCst) < request_id {
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
  }
}

/// 把单个书源的检索结果整理成前端逐源展示所需的 timing 和过滤后的条目。
fn source_search_outcome(
    source: &SourceRecord,
    result: &Result<Vec<SearchItem>, String>,
    ms: u64,
    default_timeout_ms: u64,
) -> (SourceTiming, Vec<SearchItem>) {
    match result {
        Ok(found) => {
            let items = found.clone();
            let count = items.len();
            (
                SourceTiming {
                    source_id: source.id.clone(),
                    source_name: source.name.clone(),
                    ms,
                    count,
                    needs_verification: false,
                    error: None,
                },
                items,
            )
        }
        Err(e) => {
            let mut msg = humanize_site_error(e, None);
            let lower = msg.to_lowercase();
            if lower.contains("请求超时") || lower.contains("timeout") || lower.contains("timed out") {
                let limit = source.rule.timeout_ms.unwrap_or(default_timeout_ms);
                msg = format!("{}（单次请求上限 {} ms，可在「设置 → 请求超时」调整）", msg, limit);
            }
            (
                SourceTiming {
                    source_id: source.id.clone(),
                    source_name: source.name.clone(),
                    ms,
                    count: 0,
                    needs_verification: siteguard::parse_site_error(e).is_some(),
                    error: Some(msg),
                },
                Vec::new(),
            )
        }
    }
}

fn filter_exact_search_items(
    result: Result<Vec<SearchItem>, String>,
    keyword: &str,
) -> Result<Vec<SearchItem>, String> {
    result.map(|items| {
        items
            .into_iter()
            .filter(|item| item.name.trim() == keyword)
            .collect()
    })
}

/// 番茄同一个书名最多返回的条数。
const FANQIE_SAME_NAME_LIMIT: usize = 3;

/// 同一本书的判定键：优先用番茄 bookId，URL 里没有 ID 时退回完整链接。
fn fanqie_search_item_key(item: &SearchItem) -> String {
    match fanqie_app::book_id_from_url(&item.book_url) {
        Some(book_id) => format!("book:{book_id}"),
        None => format!("url:{}", item.book_url.trim()),
    }
}

/// 番茄书源搜索统一收口（网页结果在前、App 结果在后）：
/// - 只保留书名与关键词完全相同的条目；
/// - 同一本书（bookId 相同）只返回一条，网页端结果优先；
/// - 同一个书名最多返回 `FANQIE_SAME_NAME_LIMIT` 条。
fn finalize_fanqie_search_items(
    web: Vec<SearchItem>,
    app: Vec<SearchItem>,
    keyword: &str,
) -> Vec<SearchItem> {
    let keyword = keyword.trim();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut per_name: HashMap<String, usize> = HashMap::new();
    for item in web.into_iter().chain(app) {
        let name = item.name.trim();
        if name != keyword {
            continue;
        }
        let key = fanqie_search_item_key(&item);
        if !seen.insert(key) {
            continue;
        }
        let count = per_name.entry(name.to_string()).or_insert(0);
        if *count >= FANQIE_SAME_NAME_LIMIT {
            continue;
        }
        *count += 1;
        out.push(item);
    }
    out
}

/// 番茄有网页与 App 两个客户端，同一 bookId 的书在两端可能显示不同书名。
/// 搜索时两个地方都查，但两边都只认与关键词同名的条目：只要有一端匹配上，
/// 这本书就返回一条（同一 bookId 去重，网页端优先）；两端都匹配不上就是没有。
fn merge_fanqie_search_results(
    web: Result<Vec<SearchItem>, String>,
    app: Result<Vec<SearchItem>, String>,
    keyword: &str,
) -> Result<Vec<SearchItem>, String> {
    let web = filter_exact_search_items(web, keyword);
    let app = app.and_then(|items| filter_exact_search_items(Ok(items), keyword));
    match (web, app) {
        (Ok(web), Ok(app)) => Ok(finalize_fanqie_search_items(web, app, keyword)),
        (Ok(web), Err(error)) => {
            eprintln!("番茄 App 搜索补充失败: {error}");
            Ok(finalize_fanqie_search_items(web, Vec::new(), keyword))
        }
        (Err(error), Ok(app)) if !app.is_empty() => {
            eprintln!("番茄原搜索失败，使用 App 搜索结果: {error}");
            Ok(finalize_fanqie_search_items(Vec::new(), app, keyword))
        }
        (Err(error), Ok(_)) => Err(error),
        (Err(error), Err(app_error)) => {
            eprintln!("番茄 App 搜索补充失败: {app_error}");
            Err(error)
        }
    }
}

async fn merge_fanqie_app_search(
    fanqie: &fanqie_app::Manager,
    source: &SourceRecord,
    keyword: &str,
    result: Result<Vec<SearchItem>, String>,
) -> Result<Vec<SearchItem>, String> {
    let app = fanqie.search_items(source, keyword).await;
    merge_fanqie_search_results(result, app, keyword)
}

#[derive(Clone)]
pub struct AppState {
    pub(crate) db: Db,
    pub(crate) client: reqwest::Client,
    pub(crate) guard: Arc<GuardState>,
    pub(crate) settings: Arc<Mutex<AppSettings>>,
    pub(crate) siteguard: Arc<siteguard::GuardRuntime>,
    pub(crate) scheduler: HostScheduler,
    pub(crate) cache: CacheManager,
    pub(crate) fanqie_app: fanqie_app::Manager,
    /// 启动期迁移的结果。成功时前端完全无感；失败时用于非阻塞提示与日志展示。
    pub(crate) startup_migration: Arc<Mutex<Option<MigrationOutcome>>>,
    /// 前端上报的 `Date#getTimezoneOffset()`，用来把「每天一个备份文件」切在本地零点。
    pub(crate) tz_offset_minutes: Arc<Mutex<i32>>,
    /// 书源登录动作请求的本地 HTML 页面（设置页等）：内核等待前端页面返回编辑后的 HTML。
    pub(crate) html_dialog: Arc<Mutex<Option<(String, std::sync::mpsc::Sender<Result<String, String>>)>>>,
}

impl AppState {
    pub(crate) fn settings(&self) -> AppSettings {
        self.settings
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub(crate) fn tz_offset_minutes(&self) -> i32 {
        self.tz_offset_minutes.lock().map(|g| *g).unwrap_or(0)
    }

    pub(crate) fn set_tz_offset_minutes(&self, offset: i32) {
        if let Ok(mut g) = self.tz_offset_minutes.lock() {
            *g = offset;
        }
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
    let cookie_key = |cookie: &SavedCookie| {
        (
            cookie.domain.to_ascii_lowercase(),
            cookie.name.clone(),
            siteguard::normalized_cookie_path(cookie.path.as_deref()).to_string(),
        )
    };
    let incoming: std::collections::HashSet<(String, String, String)> = cookies
        .iter()
        .map(cookie_key)
        .collect();
    rule.cookies.retain(|c| {
        !(c.origin == origin && incoming.contains(&cookie_key(c)))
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

/// 对单个书源执行站点验证（打开验证窗口 / 验证页），成功后把放行 Cookie 写回书源。
/// `kind` 决定成功判据：Cloudflare 依赖 cf_clearance，通用站点验证依赖 Cookie 变化 + 探针落地。
async fn verify_site(
    app: &tauri::AppHandle,
    state: &AppState,
    source: &SourceRecord,
    challenge_url: &str,
    kind: GuardKind,
) -> Result<SourceRecord, String> {
    let ua = engine::effective_ua(&source.rule);
    let outcome = siteguard::run_guard(app, &state.siteguard, challenge_url, kind, &ua).await?;
    if outcome.cookies.is_empty() {
        return Err("验证通过但未采集到 Cookie".into());
    }
    apply_guard_result(
        &state.db,
        &source.id,
        kind.as_str(),
        &outcome.cookies,
        &outcome.user_agent,
    )
}

/// 引擎抛出的验证错误：Cloudflare 走原通道，通用站点验证走 Site 通道。
async fn verify_for_error(
    app: &tauri::AppHandle,
    state: &AppState,
    source: &SourceRecord,
    err: &str,
) -> Result<SourceRecord, String> {
    let Some((_host, url, _detail)) = siteguard::parse_site_error(err) else {
        return Err("不是站点验证错误".into());
    };
    // 验证窗口只能打开真实的 http(s) 页面；本地 data: 或名称型地址直接拒绝，避免 WebView 报 ERR_INVALID_URL。
    let Ok(target) = url::Url::parse(&url) else {
        return Err("验证地址无效".into());
    };
    if !matches!(target.scheme(), "http" | "https") {
        return Err("验证地址无效".into());
    }
    let kind = if siteguard::parse_cf_error(err).is_some() {
        GuardKind::Cloudflare
    } else {
        GuardKind::Site
    };
    verify_site(app, state, source, &url, kind).await
}

/// 把引擎里的站点验证标记转换成用户能看懂的提示。
fn humanize_site_error(msg: &str, verify_err: Option<&str>) -> String {
    if let Some((host, _url, detail)) = siteguard::parse_site_error(msg) {
        let host_part = if host.is_empty() { "目标站点".to_string() } else { host };
        return match verify_err {
            Some(e) => format!("{} 需要人机验证（{}），但验证未通过：{}", host_part, detail, e),
            None => format!(
                "{} 需要人机验证（{}）；请在验证窗口 / 验证页完成验证后重试",
                host_part, detail
            ),
        };
    }
    msg.to_string()
}

fn legacy_rule_group<T: serde::Serialize>(value: &T) -> serde_json::Value {
    serde_json::to_value(value).unwrap_or(serde_json::Value::Null)
}

/// 旧版内置适配曾被写进转换结果，但 `raw_json` 仍是旧布局。这里做一次性、幂等的迁移：
/// 把新版内置规则写回 `raw_json`，保留运行时状态与用户改动过的那一组规则。
/// 直接导入旧版失效规则时不会自动修正，只在转换报告中提示更新。
fn migrate_legacy_source(db: &Db, rec: SourceRecord) -> Result<SourceRecord, String> {
    let Some(upgrade) = rules::builtin_rules::legacy_upgrade(&rec.raw) else {
        return Ok(rec);
    };
    let (broken, _) = legado::convert_legado(&rec.raw)
        .map_err(|e| format!("旧版书源规则无法比对，已保留现有规则：{e}"))?;
    if broken.url.trim_end_matches('/') != rec.url.trim_end_matches('/') {
        return Ok(rec);
    }
    let (baseline, _) = legado::convert_legado(&upgrade.raw)
        .map_err(|e| format!("新版内置规则无法转换，已保留现有规则：{e}"))?;
    // 只有当前规则明显来自旧版自动适配（或在其基础上改过一部分）才迁移；
    // 与新导入的旧版失效规则（等于未修正转换结果）保持一致，只给出更新提示。
    let old = &rec.rule;
    let group_adapted = |old: &serde_json::Value, broken: &serde_json::Value, baseline: &serde_json::Value| {
        old == baseline && baseline != broken
    };
    let adapted = group_adapted(&legacy_rule_group(&old.search), &legacy_rule_group(&broken.search), &legacy_rule_group(&baseline.search))
        || group_adapted(&legacy_rule_group(&old.book_info), &legacy_rule_group(&broken.book_info), &legacy_rule_group(&baseline.book_info))
        || group_adapted(&legacy_rule_group(&old.toc), &legacy_rule_group(&broken.toc), &legacy_rule_group(&baseline.toc))
        || group_adapted(&legacy_rule_group(&old.content), &legacy_rule_group(&broken.content), &legacy_rule_group(&baseline.content));
    if !adapted {
        return Ok(rec);
    }
    if upgrade.kind == rules::builtin_rules::LegacyRule::Washai && old.front_guard.is_none() {
        return Ok(rec);
    }
    let kind = upgrade.kind;
    let mut raw = upgrade.raw;
    if let Some(object) = raw.as_object_mut() {
        object.insert("bookSourceName".into(), serde_json::Value::String(rec.name.clone()));
    }
    let (mut updated, mut report) = legado::convert_legado(&raw)
        .map_err(|e| format!("迁移旧版书源规则失败，已保留现有规则：{e}"))?;
    if updated.url.trim_end_matches('/') != rec.url.trim_end_matches('/') {
        return Err("原规则与书源地址不一致，已保留现有规则".into());
    }
    fn pick<T: serde::Serialize + Clone>(old: &T, broken: &T, fresh: &T) -> T {
        let old_value = legacy_rule_group(old);
        let broken_value = legacy_rule_group(broken);
        let fresh_value = legacy_rule_group(fresh);
        if old_value == fresh_value || old_value == broken_value {
            fresh.clone()
        } else {
            old.clone()
        }
    }
    updated.id = rec.id.clone();
    updated.name = rec.name.clone();
    updated.url = rec.url.clone();
    updated.enabled = rec.enabled;
    updated.guard_mode = old.guard_mode.clone();
    updated.needs_guard = old.needs_guard;
    updated.search = pick(&old.search, &broken.search, &updated.search);
    updated.book_info = pick(&old.book_info, &broken.book_info, &updated.book_info);
    updated.toc = pick(&old.toc, &broken.toc, &updated.toc);
    updated.content = pick(&old.content, &broken.content, &updated.content);
    updated.header.extend(old.header.clone());
    updated.timeout_ms = old.timeout_ms.or(updated.timeout_ms);
    updated.max_retries = old.max_retries.or(updated.max_retries);
    if !old.cookies.is_empty() { updated.cookies = old.cookies.clone(); }
    if old.login_url.is_some() { updated.login_url = old.login_url.clone(); }
    if updated.login.is_none() { updated.login = old.login.clone(); }
    report.source_name = rec.name.clone();
    report.summary.push(format!(
        "已将旧版{}内置适配迁移为书源规则，原始规则已升级，后续转换不再依赖站点特判",
        kind.label()
    ));
    db.save_source(&updated, &report, &raw)
}

/// Rebuild only imported Legado rules. Preserve runtime state and keep raw_json for the next upgrade.
fn current_source(db: &Db, rec: SourceRecord) -> Result<SourceRecord, String> {
    let rec = migrate_legacy_source(db, rec)?;
    if rec.report.engine == "legado-rule-converter/v1" || rec.report.engine == legado::CONVERTER_VERSION
        || !rec.raw.get("bookSourceUrl").is_some_and(|v| v.is_string())
        || !rec.raw.get("bookSourceName").is_some_and(|v| v.is_string()) {
        return Ok(rec);
    }
    let (mut converted, report) = legado::convert_legado(&rec.raw)
        .map_err(|e| format!("从已保存的 Legado 原规则转换失败，旧规则已保留：{e}"))?;
    if converted.url.trim_end_matches('/') != rec.url.trim_end_matches('/') {
        return Err("原规则与书源地址不一致，已保留现有规则".into());
    }
    let mut report = report;
    report.source_name = rec.name.clone();
    converted.id = rec.id.clone();
    converted.name = rec.name.clone();
    converted.url = rec.url.clone();
    converted.enabled = rec.enabled;
    let old = &rec.rule;
    converted.guard_mode = old.guard_mode.clone();
    converted.needs_guard = old.needs_guard;
    if let Some(cfg) = &old.content.render {
        converted.content.render = Some(cfg.clone());
    }
    converted.header.extend(old.header.clone());
    converted.timeout_ms = old.timeout_ms.or(converted.timeout_ms);
    converted.max_retries = old.max_retries.or(converted.max_retries);
    if !old.cookies.is_empty() { converted.cookies = old.cookies.clone(); }
    if old.login_url.is_some() { converted.login_url = old.login_url.clone(); }
    if converted.login.is_none() { converted.login = old.login.clone(); }
    if serde_json::to_value(old).ok() != serde_json::to_value(&converted).ok() {
        db.save_source(&converted, &report, &rec.raw)
    } else {
        db.update_source_rule_and_report(&rec.id, &converted, &report)?;
        Ok(SourceRecord {rule: converted, report, ..rec})
    }
}

fn repair_outdated_sources(db: &Db) {
    let Ok(list) = db.list_sources() else { return };
    for rec in list {
        let rec = match migrate_legacy_source(db, rec) {
            Ok(rec) => rec,
            Err(_) => continue,
        };
        if rec.report.engine == legado::CONVERTER_VERSION { continue; }
        // Existing startup migrations remain selective. Manual and batch tests check all versions.
        if legado::needs_selector_upgrade(&rec.raw)
            || rec.rule.search.list.contains('@') || rec.rule.toc.list.contains('@')
            || rec.rule.toc.list.starts_with('-')
            || (rec.report.engine == "boobox/v1" && rec.report.warnings.iter().any(|v| v.contains("JS") || v.contains("JavaScript")))
        {
            let _ = current_source(db, rec);
        }
    }
}

/// 启动失败时必须让用户看见原因。桌面端弹原生消息框（不依赖事件循环，可阻塞到用户确认），
/// 其它平台至少落到 stderr。
fn fatal_startup_message(title: &str, message: &str) {
    eprintln!("{title}: {message}");
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, MB_ICONERROR, MB_OK,
        };
        let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
        let title_w = wide(title);
        let message_w = wide(message);
        // SAFETY: 两个缓冲区都以 NUL 结尾，窗口句柄为空表示无属主窗口。
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                message_w.as_ptr(),
                title_w.as_ptr(),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

fn sanitize_settings(mut s: AppSettings) -> AppSettings {
    if !["dark", "light", "system"].contains(&s.theme.as_str()) {
        s.theme = "dark".into();
    }
    // 夜间不再是可选纸色，阅读器是否深色只跟外观模式走；旧版本存的 night 回落为日间。
    if !["paper", "sepia", "green"].contains(&s.reader_theme.as_str()) {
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
    let system_ok = s.font_family.strip_prefix("system:sys-")
        .is_some_and(|id| id.len() == 24 && id.bytes().all(|ch| ch.is_ascii_hexdigit()));
    if !["serif", "sans", "kai"].contains(&s.font_family.as_str()) && !custom_ok && !system_ok {
        s.font_family = "serif".into();
    }
    s.font_size = s.font_size.clamp(12.0, 34.0);
    s.font_weight = ((s.font_weight.clamp(400, 800) + 50) / 100 * 100).clamp(400, 800);
    s.line_height = s.line_height.clamp(1.2, 3.0);
    s.page_width = s.page_width.clamp(520, 1400);
    s.paragraph_gap = s.paragraph_gap.clamp(0.2, 2.0);
    s.page_margin_top = s.page_margin_top.clamp(0, 64);
    s.page_margin_bottom = s.page_margin_bottom.clamp(0, 64);
    s.page_margin_left = s.page_margin_left.clamp(0, 64);
    s.page_margin_right = s.page_margin_right.clamp(0, 64);
    if !["slide", "curl", "scroll", "none"].contains(&s.page_turn.as_str()) {
        s.page_turn = "slide".into();
    }
    s.timeout_ms = s.timeout_ms.clamp(3000, 300000);
    s.max_retries = s.max_retries.min(4);
    s.cache_retries = s.cache_retries.map(|n| n.min(5));
    s.prefetch_chapters = s.prefetch_chapters.clamp(0, 10);
    // 丢弃已不存在的检测器 id（升级后检测器被移除时避免残留），全空则恢复默认全开。
    // 自定义检测器先清洗：id 非法、重复、校验不过的一律丢掉。
    let mut seen_custom = std::collections::HashSet::new();
    s.custom_detectors.retain(|c| {
        rules::verify::validate_custom(c).is_ok() && seen_custom.insert(c.id.clone())
    });
    let custom_ids: Vec<String> = s.custom_detectors.iter().map(|c| c.id.clone()).collect();
    let known: Vec<String> = rules::verify::builtin_ids()
        .into_iter()
        .chain(custom_ids.iter().cloned())
        .collect();
    s.guard_detectors.retain(|id| known.contains(id));
    if s.guard_detectors.is_empty() {
        s.guard_detectors = known.clone();
    }
    // 站点规则：host 小写化、丢弃已不存在的检测器 id；规则里的 id 去掉重复
    let mut cleaned_rules = std::collections::BTreeMap::new();
    for (host, ids) in s.guard_site_rules.iter() {
        let h = host.trim().to_ascii_lowercase();
        if h.is_empty() {
            continue;
        }
        let mut kept: Vec<String> = Vec::new();
        for id in ids {
            if known.contains(id) && !kept.contains(id) {
                kept.push(id.clone());
            }
        }
        cleaned_rules.insert(h, kept);
    }
    s.guard_site_rules = cleaned_rules;
    // 新增字段的取值约束
    if !["auto", "ask", "off"].contains(&s.global_guard_mode.as_str()) {
        s.global_guard_mode = "auto".into();
    }
    if !["system", "hojo40", "hojo80", "mimo", crate::tts::zonos::ID].contains(&s.tts_provider.as_str()) {
        // 旧版本默认留空；默认朗读方式统一为系统 TTS。
        s.tts_provider = "system".into();
    }
    s.tts_pitch = s.tts_pitch.clamp(0.5, 2.0);
    // 旧版只有一个全局语速 tts_speed：升级时迁移到当前引擎名下，之后各引擎独立调节。
    if s.tts_speed.is_finite() {
        let legacy = s.tts_speed.clamp(0.5, 2.0);
        if (legacy - 1.0).abs() > 0.001 {
            s.tts_speeds.entry(s.tts_provider.clone()).or_insert(legacy);
        }
    }
    s.tts_speed = 1.0;
    // 按引擎独立的语速：去掉空键、非有限值与越界值
    s.tts_speeds.retain(|k, v| {
        if k.trim().is_empty() || !v.is_finite() {
            return false;
        }
        *v = v.clamp(0.5, 2.0);
        true
    });
    // 按引擎记住的音色：只保留非空键值
    s.tts_voices.retain(|k, v| !k.trim().is_empty() && !v.trim().is_empty());
    s.tts_zonos.sanitize();
    s.last_backup_at = s.last_backup_at.max(0);
    if s.last_backup_at > 0 && s.last_backup_at > db::now_ms() + 60_000 {
        s.last_backup_at = 0;
    }
    s.last_auto_backup_at = s.last_auto_backup_at.max(0);
    if s.last_auto_backup_at > 0 && s.last_auto_backup_at > db::now_ms() + 60_000 {
        s.last_auto_backup_at = 0;
    }
    // 默认备份目录：只保留绝对路径形态的目录，避免非法值残留
    let bd = s.backup_dir.trim().to_string();
    s.backup_dir = if bd.is_empty() || bd.len() > 512 {
        String::new()
    } else {
        bd
    };
    // 书架分组：去首尾空白、去空、去重，限长
    let mut groups: Vec<String> = Vec::new();
    for g in s.shelf_groups.drain(..) {
        let t = g.trim().chars().take(20).collect::<String>();
        if !t.is_empty() && t != "全部" && t != "未分组" && !groups.contains(&t) {
            groups.push(t);
        }
        if groups.len() >= 40 {
            break;
        }
    }
    s.shelf_groups = groups;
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

/// 新建一个空的 boobox/v1 书源骨架（选择器留给用户在详情页里填）
#[tauri::command]
fn create_source(state: State<'_, AppState>, name: String, url: String) -> Result<SourceRecord, String> {
    let name = name.trim().to_string();
    let url = url.trim().trim_end_matches('/').to_string();
    if name.is_empty() || url.is_empty() {
        return Err("书源名称和网址都不能为空".into());
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("网址需要以 http:// 或 https:// 开头".into());
    }
    let id = legado::make_source_id(&name, &url);
    if matches!(state.db.get_source(&id), Ok(Some(_))) {
        return Err("同名同网址的书源已存在，直接编辑原书源即可".into());
    }
    let source = models::BookSource {
        format: "boobox/v1".into(),
        id,
        name: name.clone(),
        url,
        enabled: true,
        header: Default::default(),
        timeout_ms: None,
        max_retries: None,
        search: Default::default(),
        book_info: Default::default(),
        toc: Default::default(),
        content: Default::default(),
        scripts: None, front_guard: None,
        runtime: None,
        login_url: None,
        login: None,
        cookies: Vec::new(),
        needs_guard: false, guard_mode: None,
    };
    let raw = serde_json::to_value(&source).map_err(|e| e.to_string())?;
    let report = models::ConversionReport {
        source_name: name,
        engine: "boobox/v1".into(),
        summary: vec!["新建的空书源，请补全搜索 / 目录 / 正文选择器".into()],
        ..Default::default()
    };
    state.db.save_source(&source, &report, &raw)
}

/// 判断一个 JSON 对象是不是 BooBox 自有规则（而不是 Legado 书源）
fn is_boobox_source(v: &serde_json::Value) -> bool {
    if !v.is_object() {
        return false;
    }
    let declared = v
        .get("format")
        .and_then(|f| f.as_str())
        .map(|f| f.trim().eq_ignore_ascii_case("boobox/v1"))
        .unwrap_or(false);
    if declared {
        return true;
    }
    // 没写 format 的老自有书源：靠规则结构特征识别
    v.get("search").is_some() && v.get("toc").is_some() && v.get("content").is_some()
}

#[tauri::command]
fn rename_source(state: State<'_, AppState>, id: String, name: String) -> Result<SourceRecord, String> {
    state.db.rename_source(&id, &name)
}

#[tauri::command]
async fn import_legado_backup(app: AppHandle, state: State<'_, AppState>, path: tauri_plugin_fs::FilePath) -> Result<db::legado_backup::Migration, String> {
    use tauri_plugin_fs::{FsExt, OpenOptions};
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut options = OpenOptions::new();
        options.read(true);
        let file = app.fs().open(path, options).map_err(|e| e.to_string())?;
        // Android 文档提供方可能只允许顺序读取，ZIP 需要可随机访问的文件。
        let mut tmp = temporary_document(&app, file)?;
        let file = tmp.as_file_mut();
        let mut current = state.settings.lock().map_err(|_| "设置锁失败".to_string())?;
        let mut next = current.clone();
        let report = state.db.merge_legado(file, &mut next).map_err(|e| e.to_string())?;
        *current = next;
        Ok(report)
    }).await.map_err(|e|e.to_string())?
}

#[tauri::command]
async fn import_legado_source(state: State<'_, AppState>, payload: String, overwrite: Option<bool>) -> Result<ImportResult, String> {
    // 复制粘贴来的 JSON 常带 BOM、零宽字符或全角空格，先清洗再解析
    let cleaned: String = payload
        .trim_start_matches('\u{feff}')
        .chars()
        .filter(|c| !matches!(c, '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{feff}'))
        .map(|c| if c == '\u{00a0}' { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return Err("导入内容为空".into());
    }
    let value: serde_json::Value = serde_json::from_str(trimmed).map_err(|e| {
        let head: String = trimmed.chars().take(40).collect();
        format!(
            "JSON 解析失败: {}（内容 {} 字符，开头：{}）",
            e,
            trimmed.chars().count(),
            head
        )
    })?;
    let list: Vec<(usize, serde_json::Value)> = match value {
        serde_json::Value::Array(items) => items.into_iter().enumerate().collect(),
        serde_json::Value::Object(ref map) => {
            // 常见导出包装：{"format":"boobox/v1","sources":[...]} / {"rule":{...}} /
            // {"bookSource":{...}} / 数据库 SourceRecord 形状（id/name/url/rule/report）。
            // 这些都要能认出来，否则用户从详情页复制的 JSON 会报"无法识别"。
            let unwrapped = map
                .get("rule")
                .filter(|v| v.is_object())
                .or_else(|| map.get("bookSource").filter(|v| v.is_object()))
                .or_else(|| map.get("source").filter(|v| v.is_object()));
            if map.contains_key("bookSourceUrl") || map.contains_key("bookSourceName") {
                vec![(0, value.clone())]
            } else if let Some(serde_json::Value::Array(items)) = map.get("sources").or_else(||map.get("bookSources")).or_else(||map.get("bookSource").filter(|v|v.is_array())) {
                items.iter().cloned().enumerate().collect()
            } else if let Some(inner) = unwrapped {
                vec![(0, inner.clone())]
            } else if is_boobox_source(&value) {
                vec![(0, value.clone())]
            } else {
                return Err(
                    "无法识别的书源格式：需要 Legado 书源对象 / 书源数组，或 boobox/v1 自有规则"
                        .into(),
                );
            }
        }
        _ => {
            return Err(
                "无法识别的书源格式：需要 JSON 对象或 JSON 数组（Legado 书源或 boobox/v1 自有规则）"
                    .into(),
            )
        }
    };

    let mut result = ImportResult {
        imported: Vec::new(),
        skipped: Vec::new(),
        errors: Vec::new(),
    };
    let mut pending = Vec::new();
    let mut conflicts = Vec::new();
    for (idx, mut item) in list {
        if !item.is_object() {
            result.skipped.push(format!("第 {} 项不是对象，已跳过", idx + 1));
            continue;
        }
        // 自有 boobox/v1 规则：原样反序列化直接入库，不做 Legado 转换
        if is_boobox_source(&item) {
            match serde_json::from_value::<models::BookSource>(item.clone()) {
                Ok(mut source) => {
                    if source.name.trim().is_empty() || source.url.trim().is_empty() {
                        result
                            .errors
                            .push(format!("第 {} 项自有书源缺少 name 或 url", idx + 1));
                        continue;
                    }
                    if source.id.trim().is_empty() {
                        source.id = legado::make_source_id(&source.name, &source.url);
                    }
                    let name = source.name.clone();
                    let mut report = models::ConversionReport {
                        source_name: name.clone(),
                        engine: "boobox/v1".into(),
                        ..Default::default()
                    };
                    report
                        .summary
                        .push("自有 boobox/v1 规则，未做转换，原样导入".into());
                    if let Some(existing) = state.db.get_source(&source.id)? {
                        if existing.url != source.url {
                            result.errors.push(format!("书源 {} 的标识已被其他网址占用", source.name));
                            continue;
                        }
                        conflicts.push(existing.name.clone());
                        source.enabled = existing.enabled;
                        if source.cookies.is_empty() {
                            source.cookies = existing.rule.cookies;
                        }
                        if source.login_url.is_none() {
                            source.login_url = existing.rule.login_url;
                        }
                        if source.login.is_none() {
                            source.login = existing.rule.login.clone();
                        }
                    }
                    pending.push((source,report,item));
                }
                Err(e) => result.errors.push(format!(
                    "第 {} 项自有 boobox/v1 规则解析失败: {}（缺字段请对照导出样例检查）",
                    idx + 1,
                    e
                )),
            }
            continue;
        }
        let name = item
            .get("bookSourceName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        match legado::convert_legado(&item) {
            Ok((mut source, mut report)) => {
                // 重新导入同一书源时保留已采集的登录 / Cloudflare Cookie、手动填写的登录地址与本地改名；
                // 保留的 Legado 原规则里的 bookSourceName 也要与本地名称保持一致。
                if let Some(existing) = state.db.get_source(&source.id)? {
                    if existing.url != source.url {
                        result.errors.push(format!("书源 {} 的标识已被其他网址占用", source.name));
                        continue;
                    }
                    conflicts.push(existing.name.clone());
                    source.enabled = existing.enabled;
                    source.name = existing.name.clone();
                    report.source_name = existing.name.clone();
                    item["bookSourceName"] = serde_json::Value::String(existing.name.clone());
                    if source.cookies.is_empty() {
                        source.cookies = existing.rule.cookies;
                    }
                    if source.login_url.is_none() {
                        source.login_url = existing.rule.login_url;
                    }
                    if source.login.is_none() {
                        source.login = existing.rule.login.clone();
                    }
                }
                pending.push((source,report,item));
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
    if !conflicts.is_empty() && !overwrite.unwrap_or(false) {
        return Err(format!("OVERWRITE:{} 个书源已存在，包括 {}",conflicts.len(),conflicts.into_iter().take(3).collect::<Vec<_>>().join("、")));
    }
    for (source,report,item) in pending {
        match state.db.save_source(&source,&report,&item) {
            Ok(record) => result.imported.push(record),
            Err(e) => result.errors.push(format!("《{}》保存失败 {e}",source.name)),
        }
    }
    Ok(result)
}

// Old builds stored a token here. Never return the contents or take a path from the UI.
fn obsolete_config_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_data_dir().map(|p| p.join("source-server.json")).map_err(|_| "无法定位应用目录".into())
}

#[tauri::command]
fn has_obsolete_config(app: AppHandle) -> Result<bool, String> {
    let path = obsolete_config_path(&app)?;
    match std::fs::symlink_metadata(path) {
        Ok(meta) => Ok(meta.is_file()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err("无法检查旧版配置".into()),
    }
}

#[tauri::command]
fn remove_obsolete_config(app: AppHandle) -> Result<(), String> {
    let path = obsolete_config_path(&app)?;
    if !has_obsolete_config(app)? { return Ok(()); }
    std::fs::remove_file(path).map_err(|_| "无法清理旧版配置".into())
}

#[tauri::command]
fn source_access(state: State<'_, AppState>, id: String) -> Result<db::source_access::Access, String> {
    let mut access = state.db.source_access(&id)?;
    access.recent_targets = state.scheduler.recent_targets(&id);
    access.last_prefetch_denial = state.scheduler.last_prefetch_denial(&id);
    Ok(access)
}

#[tauri::command]
fn revoke_source_access(state: State<'_, AppState>, id: String, origin: Option<String>) -> Result<(), String> {
    state.db.revoke_access(&id, origin.as_deref())
}

#[tauri::command]
fn delete_source(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.db.delete_source(&id)?;
    state.guard.forget_source(&id);
    state.scheduler.forget_source(&id);
    Ok(())
}

#[tauri::command]
fn set_source_enabled(state: State<'_, AppState>, id: String, enabled: bool) -> Result<(), String> {
    state.db.set_source_enabled(&id, enabled)
}

/// 切换书源的「有验证」标记：打开后，内容为空时会跑验证检测器，命中则弹出验证窗口。
#[tauri::command]
fn set_source_needs_guard(
    state: State<'_, AppState>,
    id: String,
    needs_guard: bool,
) -> Result<SourceRecord, String> {
    let rec = state
        .db
        .get_source(&id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let mut rule = rec.rule.clone();
    rule.needs_guard = needs_guard;
    state.db.update_source_rule(&id, &rule)?;
    state
        .db
        .get_source(&id)?
        .ok_or_else(|| "读取书源失败".to_string())
}

/// 设置书源的站点验证策略：inherit（继承全局）| auto | ask | off
#[tauri::command]
fn set_source_guard_mode(
    state: State<'_, AppState>,
    id: String,
    mode: String,
) -> Result<SourceRecord, String> {
    if !matches!(mode.as_str(), "inherit" | "auto" | "ask" | "off") {
        return Err("未知的验证策略".into());
    }
    let rec = state
        .db
        .get_source(&id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let mut rule = rec.rule.clone();
    match mode.as_str() {
        "inherit" => rule.guard_mode = None,
        "auto" | "ask" => {
            rule.guard_mode = Some(mode.clone());
            rule.needs_guard = true;
        }
        "off" => {
            rule.guard_mode = Some("off".into());
            rule.needs_guard = false;
        }
        _ => {}
    }
    state.db.update_source_rule(&id, &rule)?;
    state
        .db
        .get_source(&id)?
        .ok_or_else(|| "读取书源失败".to_string())
}

#[tauri::command]
fn set_source_timeout(
    state: State<'_, AppState>,
    id: String,
    timeout_ms: Option<u64>,
) -> Result<SourceRecord, String> {
    let rec = state
        .db
        .get_source(&id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let mut rule = rec.rule;
    rule.timeout_ms = timeout_ms.map(|ms| ms.clamp(3000, 300000));
    state.db.update_source_rule(&id, &rule)?;
    state
        .db
        .get_source(&id)?
        .ok_or_else(|| "读取书源失败".to_string())
}

/// 修改单本书的自定义分组（空字符串 = 未分组）
#[tauri::command]
fn set_book_group(state: State<'_, AppState>, book_id: String, group: String) -> Result<Book, String> {
    let g = group.trim().to_string();
    state.db.set_book_group(&book_id, &g)?;
    state
        .db
        .get_book(&book_id)?
        .ok_or_else(|| "书籍不存在".to_string())
}

/// 批量更换书籍归属书源：只更新归属字段，不重新搜索、不刷新目录、不改变阅读进度
#[tauri::command]
fn batch_change_book_source(
    state: State<'_, AppState>,
    book_ids: Vec<String>,
    source_id: String,
) -> Result<usize, String> {
    if state.db.get_source(&source_id)?.is_none() {
        return Err("目标书源不存在".into());
    }
    state.db.batch_set_book_source(&book_ids, &source_id)
}

fn covers_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    use tauri::Manager;
    app.path().app_data_dir().ok().map(|d| d.join("covers"))
}

fn dir_stats(dir: &std::path::Path) -> (i64, i64) {
    let mut bytes = 0i64;
    let mut files = 0i64;
    if let Ok(rd) = std::fs::read_dir(dir) {
        for entry in rd.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    bytes += meta.len() as i64;
                    files += 1;
                }
            }
        }
    }
    (bytes, files)
}

fn overview_with_covers(app: &AppHandle, state: &AppState) -> Result<AppOverview, String> {
    let mut ov = state.db.overview()?;
    if let Some(dir) = covers_dir(app) {
        let (bytes, files) = dir_stats(&dir);
        ov.cover_bytes = bytes;
        ov.cover_files = files;
    }
    Ok(ov)
}

/// 站点验证检测器清单（设置页与书源规则选择弹窗渲染用）。
/// 内置注册表 + 用户在设置页添加的自定义检测器，统一结构返回。
#[tauri::command]
fn list_guard_detectors(state: State<'_, AppState>) -> Vec<rules::verify::DetectorInfo> {
    rules::verify::list_detectors(&state.settings().custom_detectors)
}

/// 新增或替换一个自定义检测器（设置页「添加检测规则」）。
#[tauri::command]
fn add_custom_detector(
    state: State<'_, AppState>,
    detector: rules::verify::CustomDetector,
) -> Result<AppSettings, String> {
    rules::verify::validate_custom(&detector)?;
    let mut s = state.settings();
    if s.custom_detectors.iter().any(|c| c.id == detector.id) {
        return Err("该检测器 id 已存在".into());
    }
    if s.custom_detectors.iter().any(|c| c.name == detector.name) {
        return Err("已有同名检测器".into());
    }
    s.custom_detectors.push(detector.clone());
    // 新加的检测器默认全局启用，否则用户添加完发现书源弹窗里看不到它
    s.guard_detectors.push(detector.id);
    save_and_apply_settings(&state, s)
}

/// 删除一个自定义检测器，并从全局开关与各站点规则里一并清掉。
#[tauri::command]
fn remove_custom_detector(
    state: State<'_, AppState>,
    id: String,
) -> Result<AppSettings, String> {
    let mut s = state.settings();
    if !s.custom_detectors.iter().any(|c| c.id == id) {
        return Err("检测器不存在".into());
    }
    s.custom_detectors.retain(|c| c.id != id);
    s.guard_detectors.retain(|d| *d != id);
    for ids in s.guard_site_rules.values_mut() {
        ids.retain(|d| *d != id);
    }
    save_and_apply_settings(&state, s)
}

/// 设置某个站点的验证检测器选择（按 host 持久化）。
/// `detectors` 传 null 表示删除该站单独配置，恢复「沿用全局开关」。
#[tauri::command]
fn set_site_guard_rule(
    state: State<'_, AppState>,
    host: String,
    detectors: Option<Vec<String>>,
) -> Result<AppSettings, String> {
    let h = host.trim().to_ascii_lowercase();
    if h.is_empty() {
        return Err("站点 host 不能为空".into());
    }
    let mut s = state.settings();
    match detectors {
        None => {
            s.guard_site_rules.remove(&h);
        }
        Some(ids) => {
            s.guard_site_rules.insert(h, ids);
        }
    }
    save_and_apply_settings(&state, s)
}

/// 落库并刷新内存里的设置快照（sanitize 会顺带清洗非法值）。
fn save_and_apply_settings(state: &AppState, s: AppSettings) -> Result<AppSettings, String> {
    let clean = sanitize_settings(s);
    state.db.save_settings(&clean)?;
    if state.settings().engine_mode != clean.engine_mode || state.settings().prefetch_chapters != clean.prefetch_chapters {
        state.cache.stop_prefetch();
    }
    state.scheduler.apply_settings(&clean);
    if let Ok(mut guard) = state.settings.lock() {
        *guard = clean.clone();
    }
    Ok(clean)
}

#[tauri::command]
async fn test_source(
    background: Option<bool>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    keyword: Option<String>,
    progress: tauri::ipc::Channel<TestProgress>,
) -> Result<SourceTestResult, String> {
    SOURCE_TEST_CANCEL.store(false, std::sync::atomic::Ordering::SeqCst);
    let keyword = keyword
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .unwrap_or_else(|| "灵植".to_string());
    let saved = state.db.get_source(&id)?.ok_or("书源不存在")?;
    let previous = saved.report.engine.clone();
    let mut record = current_source(&state.db, saved)?;
    if previous != record.report.engine {
        let _ = progress.send(TestProgress::Stage { stage: "已从 Legado 原规则更新转换结果".to_owned() });
    }
    let settings = state.settings();
    let request_ms = record.rule.timeout_ms.unwrap_or(settings.timeout_ms).clamp(3000, 300000);
    let render_budget = |render: Option<&models::RenderOptions>| {
        render
            .map(|r| r.timeout_ms.clamp(1000, 300000))
            .unwrap_or(0)
    };
    let limit = request_ms
        + render_budget(record.rule.search.render.as_ref())
        + render_budget(record.rule.book_info.render.as_ref())
        + render_budget(record.rule.toc.render.as_ref())
        + render_budget(record.rule.content.render.as_ref());
    let (wait_tx, mut wait_rx) = tokio::sync::watch::channel(None);
    let started = tokio::time::Instant::now();
    let interactive = !background.unwrap_or(false);
    let scheduler = if interactive { state.scheduler.foreground(&app, &record.rule) } else { state.scheduler.background(&record.rule) };
    let task = engine::TEST_WAIT.scope(wait_tx, engine::TEST_PROGRESS.scope(progress.clone(), async {
            let mut result = {
                let ctx = EngineContext {
                    client: &state.client,
                    guard: &state.guard,
                    settings: &settings,
                    scheduler: &scheduler,
                };
                let ui = interactive.then(|| {
                    reading_ui_handler(app.clone(), &state, record.id.clone(), record.url.clone(), scheduler.consent.clone())
                });
                crate::rules::script::with_ui(
                    ui,
                    engine::test_with_ui(&ctx, &record.rule, &keyword, interactive),
                )
                .await
            };
            // 若试跑中遇到站点验证：自动打开验证窗口 / 验证页，拿到放行 Cookie 后再试一次
            let blocked = result
                .steps
                .iter()
                .find_map(|s| if s.ok { None } else { siteguard::parse_site_error(&s.message) });
            if let Some((_host, _url, _detail)) = blocked.filter(|_| !background.unwrap_or(false)) {
                let mut verify_err: Option<String> = None;
                let err_msg = result
                    .steps
                    .iter()
                    .find(|s| !s.ok && siteguard::parse_site_error(&s.message).is_some())
                    .map(|s| s.message.clone())
                    .unwrap_or_default();
                let verification = {
                    let _waiting = engine::VerificationWait::start();
                    verify_for_error(&app, &state, &record, &err_msg).await
                };
                match verification {
                    Ok(updated) => {
                        record = updated;
                        let ctx = EngineContext {
                            client: &state.client,
                            guard: &state.guard,
                            settings: &settings,
                            scheduler: &scheduler,
                        };
                        let ui = interactive.then(|| {
                            reading_ui_handler(app.clone(), &state, record.id.clone(), record.url.clone(), scheduler.consent.clone())
                        });
                        result = crate::rules::script::with_ui(
                            ui,
                            engine::run_source_test(&ctx, &record.rule, &keyword),
                        )
                        .await;
                    }
                    Err(e) => verify_err = Some(e),
                }
                for step in result.steps.iter_mut() {
                    if !step.ok && siteguard::parse_site_error(&step.message).is_some() {
                        step.message = humanize_site_error(&step.message, verify_err.as_deref());
                    }
                }
                if !result.ok && verify_err.is_some() {
                    result.summary = "试跑失败：站点要求人机验证且验证未通过".into();
                }
            }
            result
    }));
    tokio::pin!(task);
    // Charge only time spent in a verification window to the separate, bounded wait budget.
    let mut remaining = std::time::Duration::from_millis(limit);
    let mut verification = std::time::Duration::from_secs(180);
    let mut waiting = None;
    let mut stopped = false;
    let mut result = loop {
        let since = tokio::time::Instant::now();
        let budget = if waiting.is_some() { &mut verification } else { &mut remaining };
        tokio::select! {
            biased;
            result = &mut task => break result,
            Ok(()) = wait_rx.changed() => {
                *budget = budget.saturating_sub(since.elapsed());
                waiting = *wait_rx.borrow_and_update();
                let _ = progress.send(TestProgress::Stage {
                    stage: waiting.map(|reason| format!("等待{reason}"))
                        .unwrap_or_else(|| "验证窗口已关闭，继续检测".to_owned()),
                });
            }
            _ = wait_for_cancel(&SOURCE_TEST_CANCEL) => {
                stopped = true;
                break SourceTestResult {
                    ok: false, keyword: keyword.clone(), total_ms: 0, steps: vec![],
                    summary: "已停止校验".into(),
                    sample_cover: None, sample_author: None, sample_intro: None, chapter_sample: None,
                };
            }
            _ = tokio::time::sleep(*budget) => break SourceTestResult {
                ok: false, keyword: keyword.clone(), total_ms: 0, steps: vec![],
                summary: waiting.map(|reason| format!("{reason}等待超时"))
                    .unwrap_or_else(|| format!("校验超时（{} 秒）", limit as f64 / 1000.0)),
                sample_cover: None, sample_author: None, sample_intro: None, chapter_sample: None,
            },
        }
    };
    if stopped {
        return Err("已停止校验".into());
    }
    result.total_ms = started.elapsed().as_millis() as u64;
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
    interactive: Option<bool>,
    request_id: Option<u64>,
    progress: tauri::ipc::Channel<SearchProgress>,
) -> Result<SearchResponse, String> {
    let interactive = interactive.unwrap_or(false) && source_id.as_deref().is_some_and(|id| !id.is_empty());
    #[cfg(not(desktop))]
    let _ = &app;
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
    let fanqie = state.fanqie_app.clone();
    let total = sources.len();
    let completed = std::sync::atomic::AtomicUsize::new(0);
    let stream_results = !interactive;
    let default_timeout_ms = settings.timeout_ms;
    let _ = progress.send(SearchProgress {
        done: 0,
        total,
        timing: None,
        items: Vec::new(),
    });
    let mut futs = Vec::new();
    for (order,source) in sources.into_iter().enumerate() {
        let progress = &progress;
        let completed = &completed;
        let client = client.clone();
        let guard = guard.clone();
        let scheduler = scheduler.foreground(&app, &source.rule);
        let fanqie = fanqie.clone();
        let settings = &settings;
        let keyword = &keyword;
        let ui = if interactive {
            Some(reading_ui_handler(app.clone(), &state, source.id.clone(), source.url.clone(), scheduler.consent.clone()))
        } else {
            None
        };
        futs.push(async move {
            let started = Instant::now();
            let ctx = EngineContext {
                client: &client,
                guard: &guard,
                settings,
                scheduler: &scheduler,
            };
            let result = crate::rules::script::with_ui(
                ui,
                engine::search_with_ui(&ctx, &source.rule, keyword, interactive),
            )
            .await;
            let result = filter_exact_search_items(result, keyword);
            let result = if engine::default_login_url(&source.rule).is_some() {
                merge_fanqie_app_search(&fanqie, &source, keyword, result).await
            } else {
                result
            };
            let ms = started.elapsed().as_millis() as u64;
            let done = completed.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            let progress_event = if stream_results {
                let (timing, items) =
                    source_search_outcome(&source, &result, ms, default_timeout_ms);
                SearchProgress {
                    done,
                    total,
                    timing: Some(timing),
                    items,
                }
            } else {
                SearchProgress {
                    done,
                    total,
                    timing: None,
                    items: Vec::new(),
                }
            };
            let _ = progress.send(progress_event);
            (order,(source, result, ms))
        });
    }
    // Bound live response bodies even when hundreds of sources are selected.
    use futures::StreamExt;
    let request_id = request_id.unwrap_or(0);
    let search_stream = futures::stream::iter(futs)
        .buffer_unordered(settings.engine_mode.limits().0 * 2);
    let mut finished: Vec<_> = if request_id > 0 {
        tokio::select! {
            biased;
            _ = wait_for_search_cancel(request_id) => return Err("已停止搜索".into()),
            finished = search_stream.collect() => finished,
        }
    } else {
        search_stream.collect().await
    };
    finished.sort_unstable_by_key(|(order,_)|*order);
    let results: Vec<(SourceRecord, Result<Vec<SearchItem>, String>, u64)> =
        finished.into_iter().map(|(_,value)|value).collect();

    // 仅桌面端有独立认证窗口。移动端检索不允许导航主 WebView，
    // 单源交互只能使用独立浮层，避免销毁 React 页面及正在播放的音频。
    #[cfg(desktop)]
    let mut results = results;
    #[cfg(desktop)]
    if interactive {
        for i in 0..results.len() {
            let blocked = match &results[i].1 {
                Err(e) => siteguard::parse_site_error(e).is_some(),
                Ok(_) => false,
            };
            if !blocked {
                continue;
            }
            let err_msg = match &results[i].1 {
                Err(e) => e.clone(),
                Ok(_) => continue,
            };
            match verify_for_error(&app, &state, &results[i].0, &err_msg).await {
                Ok(updated) => {
                    let started = Instant::now();
                    let ctx = EngineContext {
                        client: &state.client,
                        guard: &state.guard,
                        settings: &settings,
                        scheduler: &state.scheduler.foreground(&app, &updated.rule),
                    };
                    let ui = if interactive {
                        Some(reading_ui_handler(
                            app.clone(),
                            &state,
                            updated.id.clone(),
                            updated.url.clone(),
                            ctx.scheduler.consent.clone(),
                        ))
                    } else {
                        None
                    };
                    let again = crate::rules::script::with_ui(
                        ui,
                        engine::search_source(&ctx, &updated.rule, &keyword),
                    )
                    .await;
                    let again = filter_exact_search_items(again, &keyword);
                    let again = if engine::default_login_url(&updated.rule).is_some() {
                        merge_fanqie_app_search(&fanqie, &updated, &keyword, again).await
                    } else {
                        again
                    };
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
    }

    let mut items = Vec::new();
    let mut timings = Vec::new();
    for (source, result, ms) in results {
        let (timing, mut source_items) =
            source_search_outcome(&source, &result, ms, settings.timeout_ms);
        timings.push(timing);
        items.append(&mut source_items);
    }
    Ok(SearchResponse { items, timings })
}

#[tauri::command]
async fn add_book(app: AppHandle, state: State<'_, AppState>, store: State<'_, preview::Store>, input: AddBookInput) -> Result<Book, String> {
    let source = state.db.get_source(&input.source_id)?.ok_or("书源不存在")?;
    let consent = rules::consent::Consent::foreground(&app, &source.name);
    preview::add_to_shelf(&state.db, &store, input, &consent).await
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

async fn remote_catalog(app:&AppHandle,state:&AppState,book:&Book)->Result<(engine::BookInfoData,engine::TocData),String>{
    let mut source = state
        .db
        .get_source(&book.source_id)?
        .ok_or_else(|| "该书对应的书源已被删除".to_string())?;
    let settings = state.settings();
    let scheduler = state.scheduler.foreground(app, &source.rule);
    // 详情页：遇到 Cloudflare 挑战时自动验证并重试一次
    let mut detail_retry = false;
    let detail = loop {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
            scheduler: &scheduler,
        };
        let ui = Some(reading_ui_handler(
            app.clone(),
            state,
            source.id.clone(),
            source.url.clone(),
            scheduler.consent.clone(),
        ));
        match crate::rules::script::with_ui(ui, engine::fetch_detail(&ctx, &source.rule, &book.url)).await {
            Ok(d) => break d,
            Err(e) => {
                if !detail_retry {
                    if siteguard::parse_site_error(&e).is_some() {
                        detail_retry = true;
                        match verify_for_error(app, state, &source, &e).await {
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
        toc_request: None,
    };
    let mut toc_retry = false;
    let mut toc = loop {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
            scheduler: &scheduler,
        };
        let ui = Some(reading_ui_handler(
            app.clone(),
            state,
            source.id.clone(),
            source.url.clone(),
            scheduler.consent.clone(),
        ));
        match crate::rules::script::with_ui(ui, engine::fetch_toc(&ctx, &source.rule, &detail)).await {
            Ok(t) => break t,
            Err(e) => {
                if !toc_retry {
                    if siteguard::parse_site_error(&e).is_some() {
                        toc_retry = true;
                        match verify_for_error(app, state, &source, &e).await {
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
    for ch in &mut toc.chapters {
        ch.title=chapters::title(&ch.title,&detail_for_db.name);
    }
    Ok((detail_for_db,toc))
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
    let (detail,toc) = remote_catalog(&app,&state,&book).await?;
    state.db.update_book_detail(&book_id, &detail)?;
    let toc_url = detail.toc_url;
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
async fn get_chapters(state: State<'_, AppState>, store: State<'_, preview::Store>, book_id: String) -> Result<Vec<Chapter>, String> {
    preview::shelf_chapters(&state.db, &store, &book_id, false)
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
    let cached_source = state.db.get_source(&book.source_id)?;
    let cache_hit = |title: &str, content: &str| -> ChapterContent {
        let paragraphs: Vec<String> = content
            .lines()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        ChapterContent {
            book_id: book_id.clone(),
            idx,
            title: chapters::title(title, &book.name),
            content: content.to_string(),
            paragraphs,
            cached: true,
            ms: started.elapsed().as_millis() as u64,
        }
    };
    if !force_refresh.unwrap_or(false) {
        let usable = |content: &str| {
            !cached_source.as_ref().is_some_and(|source| {
                engine::cached_content_is_login_gated(&source.rule, content)
            })
        };
        if let Some((title, content)) = state.db.get_cached_content(&book_id, idx)? {
            if usable(&content) {
                return Ok(cache_hit(&title, &content));
            }
        }
        // 这一章可能正在后台预取：直接等它的结果，不再重复发一条排在同站预取后面的前台请求。
        if let Some(outcome) = state.cache.wait_prefetch(&book_id, idx).await {
            if let Ok((title, content)) = outcome {
                if usable(&content) {
                    return Ok(cache_hit(&title, &content));
                }
            }
        }
        // 等待期间预取可能刚好完成并清掉在途标记，再查一次缓存兜底。
        if let Some((title, content)) = state.db.get_cached_content(&book_id, idx)? {
            if usable(&content) {
                return Ok(cache_hit(&title, &content));
            }
        }
    }
    let mut source = cached_source
        .ok_or_else(|| "该书对应的书源已被删除".to_string())?;
    let settings = state.settings();
    let scheduler = state.scheduler.foreground(&app, &source.rule);
    // 正文页：遇到 Cloudflare 挑战时自动验证并重试一次
    let mut content_retry = false;
    let fetched = loop {
        let ctx = EngineContext {
            client: &state.client,
            guard: &state.guard,
            settings: &settings,
            scheduler: &scheduler,
        };
        let ui = Some(reading_ui_handler(
            app.clone(),
            &state,
            source.id.clone(),
            source.url.clone(),
            scheduler.consent.clone(),
        ));
        match crate::rules::script::with_ui(
            ui,
            engine::fetch_content(&ctx, &source.rule, &chapter.url, &chapter.title),
        )
        .await
        {
            Ok(f) => break f,
            Err(e) => {
                if fanqie_app::should_fetch_preview(&e) {
                    break state.fanqie_app.resolve_preview(&book.url, &chapter, &e).await?;
                }
                if !content_retry {
                    if siteguard::parse_site_error(&e).is_some() {
                        content_retry = true;
                        match verify_for_error(&app, &state, &source, &e).await {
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
    let title = chapters::title(&fetched.title, &book.name);
    state
        .db
        .save_cached_content(&book_id, idx, &title, &fetched.content)?;
    Ok(ChapterContent {
        book_id,
        idx,
        title,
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
    page_idx: Option<i64>,
    scroll_pct: Option<f64>,
) -> Result<Book, String> {
    // 仅保存进度不代表正在阅读；阅读让路由 get_chapter_content 触发
    let page = page_idx.map(|p| p.max(0));
    let pct = scroll_pct.map(|p| if p.is_finite() { p.clamp(0.0, 1.0) } else { 0.0 });
    state.db.update_progress(&book_id, idx, &title, page, pct)?;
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

/// 用系统默认浏览器打开外部链接（Android 由前端走 WebView 原生桥，不走这里）。
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("只允许打开 http 或 https 链接".into());
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let to_wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
        let verb = to_wide("open");
        let target = to_wide(&url);
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            )
        };
        if (result as isize) <= 32 {
            return Err("无法打开系统浏览器".into());
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("无法打开系统浏览器：{e}"))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "android"), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("无法打开系统浏览器：{e}"))?;
        Ok(())
    }
    #[cfg(target_os = "android")]
    {
        let _ = url;
        Err("请使用系统浏览器打开链接".into())
    }
}

#[tauri::command]
fn save_settings(state: State<'_, AppState>, settings: AppSettings) -> Result<AppSettings, String> {
    save_and_apply_settings(&state, settings)
}

#[tauri::command]
async fn get_overview(app: AppHandle, state: State<'_, AppState>) -> Result<AppOverview, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || overview_with_covers(&app, &state))
        .await
        .map_err(|e| e.to_string())?
}

/// 书架全部目录刷新：按域名分组、同站顺序、单本只刷目录页（1 个请求）。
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
    let mut toc_request = None;
    if toc_url.trim().is_empty() || source.rule.scripts.as_ref()
        .is_some_and(|s| s.fields.contains_key("ruleBookInfo.tocUrl")) {
        // 动态目录参数只在内存使用，后台刷新从详情重新生成。
        let mut detail_retry = true;
        let detail = loop {
            let ctx = EngineContext {
                client: &state.client,
                guard: &state.guard,
                settings: &settings,
                scheduler: &state.scheduler.background(&source.rule),
            };
            match engine::fetch_detail_with_priority(&ctx, &source.rule, &book.url, Priority::Refresh)
                .await
            {
                Ok(d) => break d,
                Err(e) => {
                    if detail_retry {
                        if siteguard::parse_site_error(&e).is_some() {
                            detail_retry = false;
                            match verify_for_error(app, state, &source, &e).await {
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
            toc_request: None,
        };
        state.db.update_book_detail(&book.id, &detail_for_db)?;
        toc_request = detail.toc_request;
        toc_url = if toc_request.is_none() && detail.toc_url.trim().is_empty() {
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
            scheduler: &state.scheduler.background(&source.rule),
        };
        match engine::fetch_toc_with_priority(&ctx, &source.rule, &toc_url, toc_request.as_ref(), Priority::Refresh).await {
            Ok(t) => break t,
            Err(e) => {
                if toc_retry {
                    if siteguard::parse_site_error(&e).is_some() {
                        toc_retry = false;
                        match verify_for_error(app, state, &source, &e).await {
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

static CATALOG_REFRESH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn emit_catalog_refresh(
    app: &AppHandle,
    progress: Option<&tauri::ipc::Channel<ShelfRefreshEvent>>,
    event: ShelfRefreshEvent,
) {
    let _ = app.emit("shelf-refresh", event.clone());
    if let Some(progress) = progress {
        let _ = progress.send(event);
    }
}

async fn refresh_catalog(
    app: AppHandle,
    state: AppState,
    books: Vec<Book>,
    force: bool,
    progress: Option<tauri::ipc::Channel<ShelfRefreshEvent>>,
) -> Result<ShelfRefreshResult, String> {
    // 批量更新只处理已通过校验的书源；未检测或校验失败的书源保持原样。
    let verified: HashSet<String> = state
        .db
        .list_sources()?
        .into_iter()
        .filter(|source| source.test_ok == Some(true))
        .map(|source| source.id)
        .collect();
    let books: Vec<Book> = books
        .into_iter()
        .filter(|book| verified.contains(&book.source_id))
        .collect();
    let total = books.len();
    let started = Instant::now();
    CATALOG_REFRESH_CANCEL.store(false, std::sync::atomic::Ordering::SeqCst);
    if total == 0 {
        emit_catalog_refresh(
            &app,
            progress.as_ref(),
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

    emit_catalog_refresh(
        &app,
        progress.as_ref(),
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
        let progress2 = progress.clone();
        handles.push(tauri::async_runtime::spawn(async move {
            let mut cooldown_err: Option<String> = None;
            for book in group {
                if CATALOG_REFRESH_CANCEL.load(std::sync::atomic::Ordering::SeqCst) {
                    break;
                }
                let outcome = if let Some(err) = &cooldown_err {
                    Err(err.clone())
                } else {
                    // 提前告知前端正在更新哪本书，供书卡在未读数位置显示“更新中”。
                    emit_catalog_refresh(
                        &app2,
                        progress2.as_ref(),
                        ShelfRefreshEvent {
                            phase: "book".into(),
                            total,
                            done: 0,
                            refreshed: 0,
                            skipped: 0,
                            failed: 0,
                            book_id: Some(book.id.clone()),
                            book_name: Some(book.name.clone()),
                            ok: None,
                            error: None,
                            host: Some(host2.clone()),
                        },
                    );
                    let r = tokio::select! {
                        biased;
                        _ = wait_for_cancel(&CATALOG_REFRESH_CANCEL) => {
                            break;
                        }
                        r = refresh_single_book(&app2, &state2, &book, force) => r,
                    };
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
        emit_catalog_refresh(
            &app,
            progress.as_ref(),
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
    emit_catalog_refresh(
        &app,
        progress.as_ref(),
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

#[tauri::command]
async fn refresh_shelf(
    app: AppHandle,
    state: State<'_, AppState>,
    force: Option<bool>,
    progress: tauri::ipc::Channel<ShelfRefreshEvent>,
) -> Result<ShelfRefreshResult, String> {
    let _guard = CATALOG_REFRESH
        .try_lock()
        .map_err(|_| "目录正在刷新，请稍后再试".to_string())?;
    let state = state.inner().clone();
    let force = force.unwrap_or(false);
    let books = state.db.list_books()?;
    refresh_catalog(app, state, books, force, Some(progress)).await
}

/// 只刷新指定书籍的目录，供书架的“更新分类”和书源详情页批量更新使用。
#[tauri::command]
async fn refresh_books(
    app: AppHandle,
    state: State<'_, AppState>,
    book_ids: Vec<String>,
    force: Option<bool>,
    progress: tauri::ipc::Channel<ShelfRefreshEvent>,
) -> Result<ShelfRefreshResult, String> {
    let _guard = CATALOG_REFRESH
        .try_lock()
        .map_err(|_| "目录正在刷新，请稍后再试".to_string())?;
    let state = state.inner().clone();
    let mut seen = HashSet::new();
    let mut books = Vec::new();
    for id in book_ids {
        if !seen.insert(id.clone()) {
            continue;
        }
        if let Some(book) = state.db.get_book(&id)? {
            books.push(book);
        }
    }
    refresh_catalog(app, state, books, force.unwrap_or(true), Some(progress)).await
}

/// 阅读时预取后 N 章（P1 低优先级，不阻塞当前章请求）。
#[tauri::command]
fn stop_prefetch(state: State<'_, AppState>) { state.cache.stop_prefetch(); }

#[tauri::command]
async fn prefetch_chapters(
    state: State<'_, AppState>,
    book_id: String,
    from_idx: i64,
    count: Option<i64>,
) -> Result<Option<ChapterContent>, String> {
    let n = count
        .unwrap_or_else(|| state.settings().prefetch_chapters)
        .clamp(0, 10) as usize;
    if n == 0 {
        return Ok(None);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    cache::spawn_prefetch(state.inner().clone(), book_id.clone(), from_idx, n, tx);
    let book_name = state
        .db
        .get_book(&book_id)
        .ok()
        .flatten()
        .map(|book| book.name)
        .unwrap_or_default();
    Ok(rx.await.ok().map(|(title, content)| ChapterContent {
        book_id,
        idx: from_idx,
        title: chapters::title(&title, &book_name),
        paragraphs: content.lines().map(str::trim).filter(|p| !p.is_empty()).map(str::to_owned).collect(),
        content,
        cached: true,
        ms: 0,
    }))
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

/// 按字体标识（内容哈希前 16 位）在字体目录里找落盘文件。
fn find_font_file(app: &tauri::AppHandle, id: &str) -> Result<std::path::PathBuf, String> {
    let id = safe_font_id(id)?;
    let dir = font_dir(app)?;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
            if stem == id && path.is_file() {
                return Ok(path);
            }
        }
    }
    Err("字体文件不存在，请重新导入".to_string())
}

fn normalize_font_ext(ext: &str) -> Result<&'static str, String> {
    let lower = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    match lower.as_str() {
        "ttf" => Ok("ttf"),
        "otf" => Ok("otf"),
        "ttc" => Ok("ttc"),
        "woff" => Ok("woff"),
        "woff2" => Ok("woff2"),
        _ => Err("只支持 ttf / otf / ttc / woff / woff2 字体文件".into()),
    }
}

/// 按文件头魔数识别字体格式，返回扩展名；不是字体时返回 None。
fn sniff_font_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() < 12 {
        return None;
    }
    let head = &bytes[..4];
    if head == b"wOFF" {
        return Some("woff");
    }
    if head == b"wOF2" {
        return Some("woff2");
    }
    if head == b"ttcf" {
        return Some("ttc");
    }
    if head == b"OTTO" {
        return Some("otf");
    }
    if head == [0x00, 0x01, 0x00, 0x00] || head == b"true" || head == b"typ1" {
        return Some("ttf");
    }
    None
}

/// 部分中文字体把 vhea 表版本写成 0x00010001，Android WebView 的 OTS 校验会直接拒绝整份字体
/// （前端表现为 FontFace 报 “Invalid font data in ArrayBuffer.”）。OTS 只认 0x00010000 / 0x00011000，
/// 两个版本的 vhea 布局一致，这里统一按 1.1 修正为 0x00011000。
const VHEA_BAD_VERSION: [u8; 4] = [0x00, 0x01, 0x00, 0x01];
const VHEA_FIXED_VERSION: [u8; 4] = [0x00, 0x01, 0x10, 0x00];

fn sfnt_num_tables(header: &[u8]) -> Option<usize> {
    if header.len() < 12 {
        return None;
    }
    let sig = &header[..4];
    if !(sig == [0x00, 0x01, 0x00, 0x00] || sig == b"OTTO" || sig == b"true" || sig == b"typ1") {
        return None;
    }
    Some(u16::from_be_bytes([header[4], header[5]]) as usize)
}

/// 在完整字体字节里定位需要修正的 vhea 版本字段，返回文件内偏移。
fn find_bad_vhea_offset(bytes: &[u8]) -> Option<usize> {
    let num = sfnt_num_tables(bytes)?;
    let dir_end = 12usize.checked_add(num.checked_mul(16)?)?;
    if num == 0 || bytes.len() < dir_end {
        return None;
    }
    for i in 0..num {
        let rec = 12 + i * 16;
        if &bytes[rec..rec + 4] == b"vhea" {
            let off = u32::from_be_bytes(bytes[rec + 8..rec + 12].try_into().ok()?) as usize;
            let len = u32::from_be_bytes(bytes[rec + 12..rec + 16].try_into().ok()?) as usize;
            if len >= 4 && off.checked_add(4)? <= bytes.len() && bytes[off..off + 4] == VHEA_BAD_VERSION {
                return Some(off);
            }
            return None;
        }
    }
    None
}

/// 从已打开文件里定位需要修正的 vhea 版本字段（供分片读取时按需打补丁，不改磁盘文件）。
fn find_bad_vhea_offset_in_file(file: &mut std::fs::File) -> Option<u64> {
    use std::io::{Read, Seek, SeekFrom};
    let mut header = [0u8; 12];
    file.seek(SeekFrom::Start(0)).ok()?;
    file.read_exact(&mut header).ok()?;
    let num = sfnt_num_tables(&header)?;
    if num == 0 || num > 4096 {
        return None;
    }
    let mut dir = vec![0u8; num * 16];
    file.read_exact(&mut dir).ok()?;
    for i in 0..num {
        let rec = i * 16;
        if &dir[rec..rec + 4] == b"vhea" {
            let off = u32::from_be_bytes(dir[rec + 8..rec + 12].try_into().ok()?) as u64;
            let len = u32::from_be_bytes(dir[rec + 12..rec + 16].try_into().ok()?);
            if len < 4 {
                return None;
            }
            let mut ver = [0u8; 4];
            file.seek(SeekFrom::Start(off)).ok()?;
            file.read_exact(&mut ver).ok()?;
            if ver == VHEA_BAD_VERSION {
                return Some(off);
            }
            return None;
        }
    }
    None
}

/// 导入落盘前修正常见的 OTS 拒绝项，保证真机 WebView 能加载。
fn patch_font_for_webview(bytes: &mut [u8]) {
    if let Some(off) = find_bad_vhea_offset(bytes) {
        bytes[off..off + 4].copy_from_slice(&VHEA_FIXED_VERSION);
    }
}

/// 接收分片上传的字体字节（每片 ≤ 1MB，避免大字体整段 base64 走 IPC 在真机 WebView 里卡死/失败）。
/// index == 0 时新建临时文件，之后按序追加；完成后调用 custom_font_import_finish 落盘。
#[tauri::command]
fn custom_font_import_chunk(
    app: tauri::AppHandle,
    token: String,
    index: u32,
    data_base64: String,
) -> Result<(), String> {
    use base64::Engine;
    use std::io::Write;

    let token = safe_font_id(&token)?;
    if token.len() < 8 {
        return Err("导入标识非法".into());
    }
    let payload = data_base64.trim();
    let payload = payload
        .split_once(',')
        .filter(|(head, _)| head.contains("base64"))
        .map(|(_, tail)| tail)
        .unwrap_or(payload);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload.as_bytes())
        .map_err(|e| format!("字体分片解析失败: {}", e))?;
    let dir = font_dir(&app)?;
    let part = dir.join(format!(".import-{}.part", token));
    let existing = if index == 0 {
        0u64
    } else {
        std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0)
    };
    if existing + bytes.len() as u64 > 60 * 1024 * 1024 {
        let _ = std::fs::remove_file(&part);
        return Err("字体文件过大（上限 60MB）".into());
    }
    let mut file = if index == 0 {
        std::fs::File::create(&part)
    } else {
        std::fs::OpenOptions::new().append(true).open(&part)
    }
    .map_err(|e| format!("写入字体分片失败: {}", e))?;
    file.write_all(&bytes)
        .and_then(|_| file.flush())
        .map_err(|e| {
            let _ = std::fs::remove_file(&part);
            format!("写入字体分片失败: {}", e)
        })
}

/// 合并分片：校验字体魔数、计算内容哈希、挪到正式文件名，返回字体记录。
#[tauri::command]
fn custom_font_import_finish(
    app: tauri::AppHandle,
    token: String,
    name: String,
    ext: String,
) -> Result<CustomFont, String> {
    let token = safe_font_id(&token)?;
    let dir = font_dir(&app)?;
    let part = dir.join(format!(".import-{}.part", token));
    let bytes = std::fs::read(&part).map_err(|e| format!("读取字体临时文件失败: {}", e))?;
    let _ = std::fs::remove_file(&part);
    normalize_font_ext(&ext)?;
    save_custom_font(&dir, bytes, &name, None)
}

fn save_custom_font(
    dir: &std::path::Path,
    mut bytes: Vec<u8>,
    name: &str,
    source_slug: Option<String>,
) -> Result<CustomFont, String> {
    use std::io::Write;
    if bytes.len() < 512 {
        return Err("字体文件为空或已损坏".into());
    }
    if bytes.len() > 60 * 1024 * 1024 {
        return Err("字体文件过大（上限 60MB）".into());
    }
    let sniffed = sniff_font_ext(&bytes)
        .ok_or_else(|| "不是有效的字体文件（支持 ttf / otf / ttc / woff / woff2）".to_string())?;
    patch_font_for_webview(&mut bytes);
    // 以文件头识别的格式为准，避免用户把 .ttf 改名成别的后缀时 Content-Type 不匹配
    let ext = sniffed;
    let id = sha256_hex(&bytes)[..16].to_string();
    let path = dir.join(format!("{}.{}", id, ext));
    if !path.exists() {
        let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| format!("创建字体文件失败: {e}"))?;
        tmp.write_all(&bytes).map_err(|e| format!("保存字体失败: {e}"))?;
        tmp.persist(&path).map_err(|e| format!("保存字体失败: {e}"))?;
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
        source_slug,
    })
}

/// 取消未完成的字体导入，删掉临时分片。
/// 分片读取已导入的字体（base64），前端拼成 ArrayBuffer 后直接交给 FontFace。
/// 不走自定义协议 / 网络栈，避免部分真机 WebView 对 localhost 字体 URL 的拦截。
#[tauri::command]
fn custom_font_read_chunk(
    app: tauri::AppHandle,
    id: String,
    offset: u64,
    len: u32,
) -> Result<String, String> {
    use base64::Engine;
    use std::io::{Read, Seek, SeekFrom};

    let path = if id.starts_with("sys-") {
        system_fonts::resolve(&id)?
    } else {
        find_font_file(&app, &id)?
    };
    let mut file = std::fs::File::open(&path).map_err(|e| format!("打开字体文件失败: {}", e))?;
    let total = file.metadata().map(|m| m.len()).unwrap_or(0);
    let start = offset.min(total);
    let take = (len as u64).min(total - start).min(2 * 1024 * 1024) as usize;
    let patch_at = find_bad_vhea_offset_in_file(&mut file);
    let mut buf = vec![0u8; take];
    if take > 0 {
        file.seek(SeekFrom::Start(start))
            .map_err(|e| format!("定位字体文件失败: {}", e))?;
        file.read_exact(&mut buf)
            .map_err(|e| format!("读取字体文件失败: {}", e))?;
    }
    // 旧版本导入、尚未落盘修正的字体：读取时实时修正 vhea 版本，无需用户重新导入
    if let Some(off) = patch_at {
        let chunk_end = start + take as u64;
        let patch_end = off + 4;
        let ov_start = off.max(start);
        let ov_end = patch_end.min(chunk_end);
        if ov_start < ov_end {
            for abs in ov_start..ov_end {
                let idx = (abs - start) as usize;
                buf[idx] = VHEA_FIXED_VERSION[(abs - off) as usize];
            }
        }
    }
    Ok(base64::engine::general_purpose::STANDARD.encode(&buf))
}

#[tauri::command]
fn custom_font_import_cancel(app: tauri::AppHandle, token: String) -> Result<(), String> {
    let token = safe_font_id(&token)?;
    let dir = font_dir(&app)?;
    let _ = std::fs::remove_file(dir.join(format!(".import-{}.part", token)));
    Ok(())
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

/// 清理缓存。kind：None/"all" 清正文 + 封面；"text" 只清正文；"covers" 只清封面。
#[tauri::command]
fn clear_cache(
    app: AppHandle,
    state: State<'_, AppState>,
    kind: Option<String>,
) -> Result<AppOverview, String> {
    let k = kind.as_deref().unwrap_or("all");
    if k == "all" || k == "text" {
        state.cache.cancel_all();
        cache::invalidate_all(&state, "缓存已清空");
        state.db.clear_text_cache()?;
    }
    if k == "all" || k == "covers" {
        if let Some(dir) = covers_dir(&app) {
            if let Ok(rd) = std::fs::read_dir(&dir) {
                for entry in rd.flatten() {
                    if entry.path().is_file() {
                        let _ = std::fs::remove_file(entry.path());
                    }
                }
            }
        }
    }
    overview_with_covers(&app, &state)
}

// ---------- 备份 / 恢复（本地 + WebDAV） ----------

fn backup_file_name() -> String {
    format!("boobox-backup-{}.db.gz", db::now_ms())
}

fn write_temp_backup(
    app: &AppHandle,
    state: &AppState,
) -> Result<(std::path::PathBuf, db::ChangeStamp), String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("boobox-backup");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败: {}", e))?;
    let name = backup_file_name();
    let path = dir.join(name);
    let stamp = state.db.export_to(&path)?;
    Ok((path, stamp))
}

/// 恢复前自动留一份**完整**快照（含目录与正文缓存），失败就取消恢复。
/// 只保留最新几份，避免备份目录无限膨胀。
const BEFORE_RESTORE_KEEP: usize = 5;

fn write_before_restore_snapshot(app: &AppHandle, st: &AppState) -> Result<std::path::PathBuf, String> {
    let dir = auto_dir(app, &st.settings())?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建备份目录失败: {e}"))?;
    let target = dir.join(format!("before-restore-{}.db.gz", db::now_ms()));
    st.db
        .export_full_to(&target)
        .map_err(|e| format!("恢复前备份失败，已取消恢复以免丢失数据：{e}"))?;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let mut snaps: Vec<std::path::PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("before-restore-") && n.ends_with(".db.gz"))
            })
            .collect();
        snaps.sort();
        let excess = snaps.len().saturating_sub(BEFORE_RESTORE_KEEP);
        for path in snaps.into_iter().take(excess) {
            let _ = std::fs::remove_file(path);
        }
    }
    Ok(target)
}

#[tauri::command]
fn schema_status(state: State<'_, AppState>) -> Result<db::SchemaStatus, String> {
    state.db.schema_status()
}

// ---------- 启动期静默迁移 ----------
//
// 迁移只要一秒不到，所以**不打断用户**：启动时（窗口还没显示）在 setup 里同步做完，
// 顺序固定为「先写一份完整快照 → 再迁移」。成功时前端一个字都不提示。
//
// 失败时不做整库还原：每步迁移是独立事务，失败的那一步已经回滚，库停在最后一个成功版本，
// 而迁移链只做加法（AGENT.md 1.3），所以旧结构仍然可读、程序照常启动。
// 我们只把错误写进日志，让用户在设置 → 备份与恢复里自己看、自己决定要不要上报。

/// 迁移前快照保留份数。
const MIGRATION_SNAPSHOT_KEEP: usize = 5;
/// 迁移错误日志保留份数。
const MIGRATION_LOG_KEEP: usize = 20;

#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MigrationOutcome {
    /// 本次启动是否真的需要迁移。结构一致时为 false，前端什么都不用做。
    attempted: bool,
    ok: bool,
    from_version: i64,
    to_version: i64,
    steps: Vec<String>,
    /// 迁移前自动写的完整快照（含目录与正文缓存）
    backup_path: Option<String>,
    /// 失败时的错误日志路径
    log_path: Option<String>,
    error: Option<String>,
    at: i64,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MigrationLogEntry {
    name: String,
    path: String,
    at: i64,
}

fn migration_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("migration");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建迁移目录失败: {e}"))?;
    Ok(dir)
}

/// 只保留最新 `keep` 份同前缀文件。目录里只有我们自己的文件，删多了也不会碰到用户数据。
fn prune_prefixed(dir: &std::path::Path, prefix: &str, suffix: &str, keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<std::path::PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(prefix) && n.ends_with(suffix))
        })
        .collect();
    files.sort();
    let excess = files.len().saturating_sub(keep);
    for path in files.into_iter().take(excess) {
        let _ = std::fs::remove_file(path);
    }
}

fn write_migration_log(app: &AppHandle, body: &str) -> Option<String> {
    let dir = migration_dir(app).ok()?;
    let path = dir.join(format!("migration-{}.log", db::now_ms()));
    std::fs::write(&path, body).ok()?;
    prune_prefixed(&dir, "migration-", ".log", MIGRATION_LOG_KEEP);
    Some(path.to_string_lossy().into_owned())
}

/// 错误日志内容。写成人能直接贴进 GitHub issue 的样子：环境、版本、失败步骤、原始错误。
fn migration_log_body(outcome: &MigrationOutcome, status: &db::SchemaStatus) -> String {
    format!(
        "栖页 数据结构迁移错误日志\n\
         ============================\n\
         时间: {at}\n\
         程序版本: {ver}\n\
         系统: {os} / {arch}\n\
         SQLite: {sqlite}\n\
         \n\
         库结构版本: {from} → 目标 {to}\n\
         迁移后库版本: {after}\n\
         待执行步骤: {pending}\n\
         已完成步骤: {done}\n\
         \n\
         错误:\n{error}\n\
         \n\
         迁移前完整快照: {backup}\n\
         \n\
         说明: 每步迁移是独立事务，失败的那一步已回滚，数据库停在最后一个成功的结构版本，\n\
         旧数据未被删除或覆盖。请把本文件内容贴到 https://github.com/l0rraine/BooBox/issues 。\n",
        at = outcome.at,
        ver = env!("CARGO_PKG_VERSION"),
        os = std::env::consts::OS,
        arch = std::env::consts::ARCH,
        sqlite = rusqlite::version(),
        from = outcome.from_version,
        to = outcome.to_version,
        after = status.db_version,
        pending = if status.pending_steps.is_empty() {
            "无".to_string()
        } else {
            status.pending_steps.join("；")
        },
        done = if outcome.steps.is_empty() {
            "无".to_string()
        } else {
            outcome.steps.join("；")
        },
        error = outcome.error.clone().unwrap_or_else(|| "未知错误".into()),
        backup = outcome.backup_path.clone().unwrap_or_else(|| "未生成".into()),
    )
}

/// 先备份、再迁移。**不抛错**：所有失败都变成 `MigrationOutcome`，让程序照常启动。
fn run_migration_with_backup(app: &AppHandle, db: &Db) -> MigrationOutcome {
    let now = db::now_ms();
    let status = match db.schema_status() {
        Ok(s) => s,
        Err(e) => {
            return MigrationOutcome {
                attempted: false,
                ok: false,
                error: Some(format!("读取数据库结构失败：{e}")),
                at: now,
                ..Default::default()
            };
        }
    };
    if status.newer_than_app || !status.migration_pending {
        return MigrationOutcome {
            attempted: false,
            ok: true,
            from_version: status.db_version,
            to_version: status.db_version,
            at: now,
            ..Default::default()
        };
    }

    // 1. 迁移前完整快照。备份失败就**不迁移**——没有兜底就动结构等于裸奔。
    let backup = migration_dir(app).and_then(|dir| {
        let target = dir.join(format!("before-migration-{}.db.gz", now));
        db.export_full_to(&target)?;
        prune_prefixed(&dir, "before-migration-", ".db.gz", MIGRATION_SNAPSHOT_KEEP);
        Ok(target)
    });
    let backup_path = match backup {
        Ok(p) => Some(p.to_string_lossy().into_owned()),
        Err(e) => {
            let mut outcome = MigrationOutcome {
                attempted: true,
                ok: false,
                from_version: status.db_version,
                to_version: status.app_version,
                error: Some(format!("迁移前备份失败，已中止迁移：{e}")),
                at: now,
                ..Default::default()
            };
            outcome.log_path = write_migration_log(app, &migration_log_body(&outcome, &status));
            return outcome;
        }
    };

    // 2. 直接迁移。
    match db.migrate_schema() {
        Ok(report) => MigrationOutcome {
            attempted: true,
            ok: true,
            from_version: report.from_version,
            to_version: report.to_version,
            steps: report.steps,
            backup_path,
            at: now,
            ..Default::default()
        },
        Err(e) => {
            let after = db.schema_status().unwrap_or(status.clone());
            let mut outcome = MigrationOutcome {
                attempted: true,
                ok: false,
                from_version: status.db_version,
                to_version: status.app_version,
                backup_path,
                error: Some(e),
                at: now,
                ..Default::default()
            };
            outcome.log_path = write_migration_log(app, &migration_log_body(&outcome, &after));
            outcome
        }
    }
}

/// 启动期迁移结果。成功时前端不提示，失败时用于非阻塞提示。
#[tauri::command]
fn migration_outcome(state: State<'_, AppState>) -> Option<MigrationOutcome> {
    state.startup_migration.lock().ok().and_then(|g| g.clone())
}

/// 迁移错误日志清单（新的在前）。
#[tauri::command]
fn migration_logs(app: AppHandle) -> Result<Vec<MigrationLogEntry>, String> {
    let dir = migration_dir(&app)?;
    let mut logs: Vec<MigrationLogEntry> = std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            let name = path.file_name()?.to_str()?.to_string();
            if !name.starts_with("migration-") || !name.ends_with(".log") {
                return None;
            }
            let at = name
                .trim_start_matches("migration-")
                .trim_end_matches(".log")
                .parse::<i64>()
                .unwrap_or(0);
            Some(MigrationLogEntry {
                name,
                path: path.to_string_lossy().into_owned(),
                at,
            })
        })
        .collect();
    logs.sort_by(|a, b| b.at.cmp(&a.at));
    Ok(logs)
}

/// 读取一份迁移错误日志。只允许读迁移目录里的文件，避免变成任意文件读取。
#[tauri::command]
fn read_migration_log(app: AppHandle, path: String) -> Result<String, String> {
    let dir = migration_dir(&app)?;
    let target = std::fs::canonicalize(&path).map_err(|e| format!("无法打开日志：{e}"))?;
    let root = std::fs::canonicalize(&dir).map_err(|e| e.to_string())?;
    if !target.starts_with(&root) {
        return Err("只能读取迁移目录里的日志".into());
    }
    std::fs::read_to_string(&target).map_err(|e| format!("读取日志失败：{e}"))
}

/// 手动重试迁移（设置页的「重试迁移」）。同样先备份再迁移。
#[tauri::command]
async fn retry_schema_migration(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<MigrationOutcome, String> {
    let st = state.inner().clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let outcome = run_migration_with_backup(&app, &st.db);
        if let Ok(mut g) = st.startup_migration.lock() {
            *g = Some(outcome.clone());
        }
        outcome
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(outcome)
}

fn read_backup_into_app(
    app: &AppHandle,
    state: &AppState,
    path: &std::path::Path,
) -> Result<AppSettings, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("无法打开备份文件：{e}"))?;
    if backup_kind(&file)? == "zip" {
        return Err("ZIP 请使用 Legado 合并导入".into());
    }
    let snapshot = write_before_restore_snapshot(app, state)?;
    eprintln!("恢复前已备份当前数据到 {}", snapshot.display());
    state.db.import_from(path)?;
    // 设置已由 import_from 合并写入；解析失败时只用于界面展示，绝不再写回数据库。
    let next = match state.db.get_settings_checked() {
        Ok(s) => sanitize_settings(s),
        Err(e) => {
            eprintln!("恢复后设置无法解析，跳过写回：{e}");
            sanitize_settings(AppSettings::default())
        }
    };
    state.scheduler.apply_settings(&next);
    if let Ok(mut g) = state.settings.lock() {
        *g = next.clone();
    }
    Ok(next)
}

/// 导出备份到指定目录，返回备份文件信息
#[tauri::command]
fn export_backup(app: AppHandle, state: State<'_, AppState>, dir: String) -> Result<BackupInfo, String> {
    let d = dir.trim();
    if d.is_empty() {
        return Err("请选择备份目录".into());
    }
    let _ = app;
    let dir_path = std::path::PathBuf::from(d);
    std::fs::create_dir_all(&dir_path).map_err(|e| format!("无法访问备份目录: {}", e))?;
    let name = backup_file_name();
    let path = dir_path.join(&name);
    state.db.export_to(&path)?;
    let size = std::fs::metadata(&path).map(|m| m.len() as i64).unwrap_or(0);
    let created_at = db::now_ms();
    // 记住目录供下次直接沿用。备份时间写进 backup_state 而不是 settings：
    // settings 挂着变更触发器，写它会把 rev 顶上去，下一轮自动备份又判定「有变更」。
    let mut s = state.settings();
    s.backup_dir = dir_path.to_string_lossy().to_string();
    let _ = save_and_apply_settings(&state, s);
    if let Ok(stamp) = state.db.change_stamp() {
        let _ = state.db.update_backup_state(|b| {
            b.last_backup_at = created_at;
            b.last_backup_rev = stamp.rev;
        });
    }
    Ok(BackupInfo {
        name,
        path: path.to_string_lossy().to_string(),
        size,
        created_at,
        remote_url: None,
    })
}

#[tauri::command]
async fn lookup_word(word: String) -> Result<serde_json::Value, String> {
    let word = word.trim();
    if word.is_empty() || word.chars().count() > 40 ||
        !word.chars().all(|c| c.is_alphabetic() || matches!(c, ' ' | '-' | '\'')) {
        return Err("请选择单个字词".into());
    }
    let base = if word.is_ascii() { "https://api.dictionaryapi.dev/api/v2/entries/en" }
        else { "https://www.moedict.tw/uni" };
    let mut url = url::Url::parse(base).map_err(|e| e.to_string())?;
    url.path_segments_mut().map_err(|_| "词典地址不可用")?.push(word);
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(10))
        .build().map_err(|e| e.to_string())?;
    client.get(url).send().await.and_then(|r| r.error_for_status())
        .map_err(|_| "无法查询词典")?.json().await.map_err(|_| "词典格式异常".into())
}

fn open_document(app: &AppHandle, path: tauri_plugin_fs::FilePath) -> Result<std::fs::File, String> {
    use tauri_plugin_fs::{FsExt, OpenOptions};
    let mut options = OpenOptions::new();
    options.read(true);
    app.fs().open(path, options).map_err(|e| format!("打开备份失败：{e}"))
}

fn temporary_document(app: &AppHandle, mut file: std::fs::File) -> Result<tempfile::NamedTempFile, String> {
    use std::io::Seek;
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e|e.to_string())?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e|e.to_string())?;
    std::io::copy(&mut file, tmp.as_file_mut()).map_err(|e| format!("暂存备份失败：{e}"))?;
    tmp.as_file_mut().rewind().map_err(|e|e.to_string())?;
    Ok(tmp)
}

fn backup_kind(mut file: &std::fs::File) -> Result<&'static str, String> {
    use std::io::Read;
    let mut header = [0;16];
    file.read_exact(&mut header).map_err(|_| "无法读取备份文件头".to_string())?;
    if header.starts_with(b"PK\x03\x04") { return Ok("zip"); }
    if header.starts_with(&[0x1f, 0x8b]) { return Ok("gzip"); }
    if &header == b"SQLite format 3\0" { return Ok("db"); }
    Err("无法识别备份，请选择栖页备份或 Legado ZIP".into())
}

#[tauri::command]
async fn inspect_backup(app: AppHandle, path: tauri_plugin_fs::FilePath) -> Result<String,String> {
    tauri::async_runtime::spawn_blocking(move || {
        backup_kind(&open_document(&app,path)?).map(str::to_owned)
    }).await.map_err(|e|e.to_string())?
}

#[tauri::command]
async fn export_document(app: AppHandle, state: State<'_, AppState>, path: tauri_plugin_fs::FilePath) -> Result<BackupInfo,String> {
    use tauri_plugin_fs::{FsExt, OpenOptions};
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<BackupInfo,String> {
        let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e|e.to_string())?;
        let tmp = tempfile::tempdir_in(dir).map_err(|e|e.to_string())?;
        let name = backup_file_name();
        let file = tmp.path().join(&name);
        db.export_to(&file)?;
        let mut src = std::fs::File::open(file).map_err(|e| e.to_string())?;
        let mut options = OpenOptions::new();
        options.write(true).truncate(true);
        let mut target = app.fs().open(path,options).map_err(|e|e.to_string())?;
        let size = std::io::copy(&mut src, &mut target).map_err(|e| e.to_string())? as i64;
        Ok(BackupInfo { path: name.clone(), name, size, created_at: db::now_ms(), remote_url: None })
    }).await.map_err(|e|e.to_string())?
}

#[tauri::command]
async fn restore_backup(app: AppHandle, state: State<'_, AppState>, path: tauri_plugin_fs::FilePath) -> Result<AppSettings, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let tmp = temporary_document(&app, open_document(&app,path)?)?;
        read_backup_into_app(&app,&state,tmp.path())
    }).await.map_err(|e|e.to_string())?
}

fn backup_stamp(name: &str) -> Option<u64> {
    let stem = name.strip_prefix("boobox-backup-")?;
    let stamp = stem
        .strip_suffix(".db.gz")
        .or_else(|| stem.strip_suffix(".db"))?;
    if stamp.len() != 13 || !stamp.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    stamp.parse().ok()
}

/// 备份文件的时间键：时间戳名取毫秒，日期名取当天零点。
/// `latest` 没有可信时间，返回 `None`——它只当兜底，绝不参与「谁更新」的比较。
fn cloud_backup_key(name: &str) -> Option<i64> {
    if let Some(stamp) = backup_stamp(name) {
        return Some(stamp as i64);
    }
    dated_backup_day(name).map(|day| day * 86_400_000)
}

/// 本地自动备份按天命名（`boobox-backup-2026-12-24.db.gz`），当天重复备份覆盖同一个文件，
/// 天然满足「每天只有一个文件」。返回该文件名对应的天数序号，用于清理超期文件。
fn dated_backup_day(name: &str) -> Option<i64> {
    let stem = name.strip_prefix("boobox-backup-")?.strip_suffix(".db.gz")?;
    let (y, rest) = stem.split_once('-')?;
    let (m, d) = rest.split_once('-')?;
    if y.len() != 4 || m.len() != 2 || d.len() != 2 {
        return None;
    }
    let (y, m, d) = (y.parse::<i64>().ok()?, m.parse::<i64>().ok()?, d.parse::<i64>().ok()?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(days_from_ymd(y, m, d))
}

/// 公历日期 → 距 1970-01-01 的天数（Howard Hinnant 的 civil_from_days 逆运算）。
fn days_from_ymd(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// 天数序号 → 公历日期。
fn ymd_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 本地日期。`tz_offset_minutes` 取自前端 `Date#getTimezoneOffset()`：
/// 后端没有跨平台可靠的本地时区 API，让前端报一次最省事，也避免用 UTC 把「一天」切在早上八点。
fn local_day(ms: i64, tz_offset_minutes: i32) -> i64 {
    (ms - (tz_offset_minutes as i64) * 60_000).div_euclid(86_400_000)
}

fn local_date_string(ms: i64, tz_offset_minutes: i32) -> String {
    let (y, m, d) = ymd_from_days(local_day(ms, tz_offset_minutes));
    format!("{y:04}-{m:02}-{d:02}")
}

/// 按保留天数清理超期的每日备份。`keep_days <= 0` 表示永久保留，一个文件都不删。
fn prune_dated_backups(dir: &std::path::Path, keep_days: i64, today: i64) {
    if keep_days <= 0 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(day) = dated_backup_day(&name) else { continue };
        if today - day >= keep_days {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn auto_dir(app: &AppHandle, settings: &AppSettings) -> Result<std::path::PathBuf, String> {
    if !cfg!(target_os = "android") && !settings.backup_dir.trim().is_empty() {
        return Ok(settings.backup_dir.clone().into());
    }
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("backups"))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoBackupResult {
    last_backup_at: i64,
    last_auto_backup_at: i64,
    /// 本次是否真的写了备份
    backed_up: bool,
    /// 当前库变更戳
    rev: i64,
    /// 推送前从云端拉取合并的结果；没拉、或云端没有本机没见过的版本时为 None。
    /// 前端据此提示「云端存档较新，已自动更新」。
    report: Option<db::MergeReport>,
}

fn auto_backup_result(
    st: &AppState,
    backed_up: bool,
    rev: i64,
    report: Option<db::MergeReport>,
) -> AutoBackupResult {
    let state = st.db.backup_state().unwrap_or_default();
    AutoBackupResult {
        last_backup_at: state.last_backup_at,
        last_auto_backup_at: state.last_auto_backup_at,
        backed_up,
        rev,
        report,
    }
}

fn write_local_snapshot(
    app: &AppHandle,
    st: &AppState,
    name: &str,
) -> Result<(std::path::PathBuf, db::ChangeStamp), String> {
    let dir = auto_dir(app, &st.settings())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let tmp = tempfile::tempdir_in(&dir).map_err(|e| e.to_string())?;
    let path = tmp.path().join("snapshot.db");
    let stamp = st.db.export_to(&path)?;
    let target = dir.join(name);
    std::fs::rename(&path, &target).map_err(|e| e.to_string())?;
    Ok((target, stamp))
}

/// 自动备份：**只看数据有没有变**，不看时间。
///
/// 前端每 5 分钟调一次、切后台时也调一次；`change_log.rev` 没变就直接返回，
/// 一次多余的写盘和上传都不会发生。`with_cloud` 由调用方决定：
/// 连上 WiFi、退出程序时才顺带上传，平时只管本地。
///
/// **推送前必须先拉一次**。本地数据可能比云端旧（比如另一台设备刚传过），
/// 这时直接 PUT 会用旧快照整份盖掉云端的新数据——云端按天覆盖，连回退都没有。
/// 所以顺序固定为「拉取合并 → 重新取变更戳 → 写本地快照 → 上传」。
/// 拉取失败就整轮不推：不确定云端是不是更新的时候，绝不覆盖。
async fn run_auto_backup(
    app: &AppHandle,
    st: &AppState,
    allow_cloud: bool,
) -> Result<AutoBackupResult, String> {
    static RUNNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = RUNNING.lock().await;
    let s = st.settings();
    let mut stamp = st.db.change_stamp()?;
    let mut state = st.db.backup_state()?;
    let mut changed = state.last_backup_rev != stamp.rev;

    let cloud_configured = !s.webdav_url.trim().is_empty();
    let cloud_enabled = allow_cloud && cloud_configured;
    // 云端推送看自己的水印：本地 5/30 分钟备份不能吃掉云端待推送标记。
    let mut cloud_changed = state.last_cloud_rev != stamp.rev;
    let want_push = cloud_changed && cloud_enabled;
    let creds = DavCreds {
        url: &s.webdav_url,
        user: &s.webdav_user,
        pass: &s.webdav_pass,
        folder: &s.webdav_folder,
    };

    // 和 cloud_sync、webdav_backup 共用同一把锁，**从拉取一直持有到上传结束**。
    // 中途放掉的话，另一个同步插进来就会拿到「拉取前」的判断再推一次。
    let mut report: Option<db::MergeReport> = None;
    let mut push_allowed = want_push;
    let _cloud = if want_push {
        let guard = CLOUD_LOCK.lock().await;
        match pull_from_cloud(app, st, &creds).await {
            Ok(pull) => {
                report = pull.and_then(|p| p.report);
                // 合并会写库，触发器把 rev 顶上去；快照必须基于合并后的库重取。
                stamp = st.db.change_stamp()?;
                state = st.db.backup_state()?;
                changed = state.last_backup_rev != stamp.rev;
                cloud_changed = state.last_cloud_rev != stamp.rev;
            }
            Err(e) => {
                // 拉不到就无法判断云端是不是更新，这一轮宁可不推。
                eprintln!("推送前拉取云端失败，本轮不上传: {e}");
                push_allowed = false;
            }
        }
        Some(guard)
    } else {
        None
    };

    let local_due = changed && s.local_auto_backup;
    let remote_due = cloud_changed && push_allowed;
    if !local_due && !remote_due {
        return Ok(auto_backup_result(st, false, stamp.rev, report));
    }

    let now = db::now_ms();
    let offset = st.tz_offset_minutes();
    let day = local_day(now, offset);
    let name = format!("boobox-backup-{}.db.gz", local_date_string(now, offset));
    let mut snapshot: Option<(std::path::PathBuf, db::ChangeStamp)> = None;
    let mut local_stamp: Option<db::ChangeStamp> = None;
    let mut local_ok = false;

    if local_due {
        let handle = app.clone();
        let state = st.clone();
        let file_name = name.clone();
        match tauri::async_runtime::spawn_blocking(move || {
            let exported = write_local_snapshot(&handle, &state, &file_name)?;
            prune_dated_backups(&auto_dir(&handle, &state.settings())?, s.local_backup_keep_days, day);
            Ok::<(std::path::PathBuf, db::ChangeStamp), String>(exported)
        })
        .await
        {
            Ok(Ok((path, exported))) => {
                snapshot = Some((path, exported));
                local_stamp = Some(exported);
                local_ok = true;
            }
            Ok(Err(e)) => eprintln!("自动本地备份失败: {e}"),
            Err(e) => eprintln!("自动本地备份失败: {e}"),
        }
    }

    let mut cloud_ok = false;
    let mut remote_stamp: Option<db::ChangeStamp> = None;
    if remote_due {
        let (bytes, exported) = match &snapshot {
            Some((path, exported)) => (
                std::fs::read(path).map_err(|e| format!("读取本地备份失败: {e}"))?,
                *exported,
            ),
            None => {
                let (temp, exported) = write_temp_backup(app, st)?;
                let result = std::fs::read(&temp).map_err(|e| format!("读取备份失败: {e}"));
                let _ = std::fs::remove_file(&temp);
                (result?, exported)
            }
        };
        // 云端和本地用同一个日期名：当天重复上传覆盖同一个文件，云端也是每天一个。
        match put_webdav_backup(
            st,
            &s.webdav_url,
            &s.webdav_user,
            &s.webdav_pass,
            &s.webdav_folder,
            &name,
            &bytes,
        )
            .await
        {
            Ok(_) => {
                cloud_ok = true;
                remote_stamp = Some(exported);
            }
            Err(e) => eprintln!("自动 WebDAV 备份失败: {e}"),
        }
        if let Some(exported) = remote_stamp {
            // 探针记录的就是这份上传快照的 change_log.updated_at，故障时下次仍可回退下载比对。
            apply_cloud_stamp(st, &creds, exported.updated_at).await;
        }
    }

    // 只有真的写成功才推进 rev，否则下次轮询会重试。
    // 记账只写 backup_state（没有触发器），不会反过来把 rev 顶上去造成死循环。
    if local_ok || cloud_ok {
        st.db.update_backup_state(|b| {
            b.last_auto_backup_at = now;
            if local_ok {
                b.last_backup_at = now;
                b.last_backup_rev = local_stamp.map(|s| s.rev).unwrap_or(stamp.rev);
            }
            if let Some(exported) = remote_stamp {
                acknowledge_cloud_upload(b, exported, now);
            }
        })?;
    }
    Ok(auto_backup_result(st, local_ok || cloud_ok, stamp.rev, report))
}

/// 前端每 30 分钟、以及切后台时调用。`tz_offset_minutes` 是 `Date#getTimezoneOffset()`，
/// 用来把「每天一个文件」切在本地零点而不是 UTC 零点。
/// `allow_cloud` 由前端按网络类型与「使用流量自动同步」开关决定；本地写成功后自动云备份。
#[tauri::command]
async fn backup_tick(
    app: AppHandle,
    state: State<'_, AppState>,
    tz_offset_minutes: Option<i32>,
    allow_cloud: Option<bool>,
) -> Result<AutoBackupResult, String> {
    let st = state.inner().clone();
    if let Some(offset) = tz_offset_minutes {
        st.set_tz_offset_minutes(offset);
    }
    run_auto_backup(&app, &st, allow_cloud.unwrap_or(false)).await
}

/// 连上 WiFi 时调用：不需要用户选择，必然允许云端同步（本地那份由 30 分钟轮询负责）。
#[tauri::command]
async fn backup_on_wifi(
    app: AppHandle,
    state: State<'_, AppState>,
    tz_offset_minutes: Option<i32>,
) -> Result<AutoBackupResult, String> {
    let st = state.inner().clone();
    if let Some(offset) = tz_offset_minutes {
        st.set_tz_offset_minutes(offset);
    }
    run_auto_backup(&app, &st, true).await
}

/// 本机备份状态 + 当前变更戳，供设置页展示。
#[tauri::command]
fn backup_state(state: State<'_, AppState>) -> Result<db::BackupState, String> {
    state.db.backup_state()
}

fn read_auto_backup_files(dir: &std::path::Path) -> Result<Vec<BackupFileInfo>, String> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut files: Vec<_> = std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter(|f| {
            let name = f.file_name().to_string_lossy().into_owned();
            f.file_type().is_ok_and(|t| t.is_file())
                && (backup_stamp(&name).is_some() || dated_backup_day(&name).is_some())
        })
        .filter_map(|f| {
            let name = f.file_name().to_string_lossy().into_owned();
            let meta = f.metadata().ok()?;
            let fallback = backup_stamp(&name)
                .map(|s| s as i64)
                .or_else(|| dated_backup_day(&name).map(|d| d * 86_400_000))
                .unwrap_or(0);
            let updated_at = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(fallback);
            Some(BackupFileInfo {
                name,
                size: meta.len() as i64,
                updated_at,
                path: Some(f.path().to_string_lossy().into_owned()),
            })
        })
        .collect();
    files.sort_unstable_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| b.name.cmp(&a.name)));
    Ok(files)
}

#[tauri::command]
fn auto_files(app: AppHandle, state: State<'_, AppState>) -> Result<AutoFilesResult, String> {
    let dir = auto_dir(&app, &state.settings())?;
    let files = read_auto_backup_files(&dir)?;
    Ok(AutoFilesResult { dir: dir.to_string_lossy().into_owned(), files })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalBackupCleanupResult {
    keep_days: i64,
    kept_count: usize,
    removed_count: usize,
    freed_bytes: i64,
    removed_names: Vec<String>,
}

/// Names older than the local-day retention window, using the same
/// `updated_at` the 从本地读取 list shows. `keep_days == 2` keeps today and
/// yesterday. Unknown non-backup files never reach this helper: the caller
/// only builds its input from [read_auto_backup_files].
fn cleanup_local_backup_targets(
    files: &[BackupFileInfo],
    keep_days: i64,
    tz_offset_minutes: i32,
    now_ms: i64,
) -> Vec<String> {
    if keep_days <= 0 {
        return Vec::new();
    }
    let today = local_day(now_ms, tz_offset_minutes);
    files
        .iter()
        .filter(|file| today - local_day(file.updated_at, tz_offset_minutes) >= keep_days)
        .map(|file| file.name.clone())
        .collect()
}

#[tauri::command]
fn cleanup_local_backups(
    app: AppHandle,
    state: State<'_, AppState>,
    keep_days: i64,
    tz_offset_minutes: i32,
    dry_run: bool,
) -> Result<LocalBackupCleanupResult, String> {
    if keep_days <= 0 {
        return Err("当前为永久保留，没有可清理的旧备份".into());
    }
    let dir = auto_dir(&app, &state.settings())?;
    let files = read_auto_backup_files(&dir)?;
    let targets = cleanup_local_backup_targets(&files, keep_days, tz_offset_minutes, db::now_ms());
    let target_count = targets.len();
    let kept_count = files.len().saturating_sub(target_count);
    let mut freed_bytes = 0i64;
    let mut removed_names = Vec::new();
    if dry_run {
        for name in &targets {
            if let Some(file) = files.iter().find(|file| &file.name == name) {
                freed_bytes += file.size;
            }
        }
        removed_names = targets;
    } else {
        for name in &targets {
            let size = files
                .iter()
                .find(|file| &file.name == name)
                .map(|file| file.size)
                .unwrap_or(0);
            std::fs::remove_file(dir.join(name))
                .map_err(|error| format!("删除本地备份 {name} 失败：{error}"))?;
            freed_bytes += size;
            removed_names.push(name.clone());
        }
    }
    Ok(LocalBackupCleanupResult {
        keep_days,
        kept_count,
        removed_count: if dry_run { target_count } else { removed_names.len() },
        freed_bytes,
        removed_names,
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoFilesResult {
    dir: String,
    files: Vec<BackupFileInfo>,
}

async fn dav_dir(
    state: &AppState,
    url: &str,
    user: &str,
    pass: &str,
    folder: &str,
) -> Result<String, String> {
    let mut base = url::Url::parse(url.trim()).map_err(|_| "WebDAV 地址无效")?;
    if !matches!(base.scheme(), "https" | "http")
        || base.query().is_some()
        || base.fragment().is_some()
    {
        return Err("请填写完整的 WebDAV 服务地址".into());
    }
    let mut path = folder.trim().trim_matches('/').to_owned();
    if path.is_empty()
        && base
            .path()
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or("")
            .eq_ignore_ascii_case("boobox")
    {
        path = base
            .path()
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap()
            .to_owned();
        base.path_segments_mut().unwrap().pop_if_empty().pop();
    }
    for segment in path.split('/').filter(|part| !part.is_empty()) {
        if matches!(segment, "." | "..") || segment.contains('\\') {
            return Err("备份文件夹名称无效".into());
        }
        base.path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .push(segment)
            .push("");
        let found = state
            .client
            .request(
                reqwest::Method::from_bytes(b"PROPFIND").unwrap(),
                base.clone(),
            )
            .basic_auth(user.trim(), Some(pass))
            .header("Depth", "0")
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if found.status().is_success() {
            continue;
        }
        if found.status().as_u16() != 404 {
            return Err(format!("检查备份目录失败 · {}", found.status()));
        }
        let response = state
            .client
            .request(reqwest::Method::from_bytes(b"MKCOL").unwrap(), base.clone())
            .basic_auth(user.trim(), Some(pass))
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !response.status().is_success() && response.status().as_u16() != 405 {
            return Err(format!("无法创建文件夹 · {}", response.status()));
        }
    }
    Ok(base.as_str().trim_end_matches('/').to_string())
}

async fn dav_find(
    state: &AppState,
    url: &str,
    user: &str,
    pass: &str,
    folder: &str,
    depth: &str,
) -> Result<String, String> {
    let base = dav_dir(state, url, user, pass, folder).await?;
    let response = state
        .client
        .request(
            reqwest::Method::from_bytes(b"PROPFIND").unwrap(),
            format!("{base}/"),
        )
        .basic_auth(user.trim(), Some(pass))
        .header("Depth", depth)
        .header("Content-Type", "application/xml")
        .body("<propfind xmlns='DAV:'><prop><resourcetype/><getcontentlength/><getlastmodified/></prop></propfind>")
        .timeout(std::time::Duration::from_secs(25))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("读取 WebDAV 目录失败 · {}", response.status()));
    }
    response.text().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn webdav_test(
    state: State<'_, AppState>,
    url: String,
    user: String,
    pass: String,
    folder: String,
) -> Result<String, String> {
    dav_find(&state, &url, &user, &pass, &folder, "0").await?;
    Ok("备份目录可用".into())
}

#[tauri::command]
async fn webdav_files(
    state: State<'_, AppState>,
    url: String,
    user: String,
    pass: String,
    folder: String,
) -> Result<Vec<BackupFileInfo>, String> {
    let xml = dav_find(&state, &url, &user, &pass, &folder, "1").await?;
    Ok(dav_entries(&xml))
}

fn parse_http_date(s: &str) -> Option<i64> {
    let parts: Vec<&str> = s.trim().split_whitespace().collect();
    let i = if parts.first().is_some_and(|p| p.ends_with(',')) { 1 } else { 0 };
    let day: i64 = parts.get(i)?.parse().ok()?;
    let mon = match *parts.get(i + 1)? {
        "Jan" => 1, "Feb" => 2, "Mar" => 3, "Apr" => 4, "May" => 5, "Jun" => 6,
        "Jul" => 7, "Aug" => 8, "Sep" => 9, "Oct" => 10, "Nov" => 11, "Dec" => 12,
        _ => return None,
    };
    let year: i64 = parts.get(i + 2)?.parse().ok()?;
    let mut time = parts.get(i + 3)?.split(':');
    let h: i64 = time.next()?.parse().ok()?;
    let m: i64 = time.next()?.parse().ok()?;
    let sec: i64 = time.next()?.parse().ok()?;
    Some((days_from_ymd(year, mon, day) * 86_400 + h * 3600 + m * 60 + sec) * 1000)
}

/// 从 PROPFIND 响应里解析备份文件名、大小与更新时间。
fn dav_entries(xml: &str) -> Vec<BackupFileInfo> {
    let response = regex::Regex::new(r"(?is)<(?:[\w.-]+:)?response\b[^>]*>(.*?)</(?:[\w.-]+:)?response>").unwrap();
    let href = regex::Regex::new(r"(?is)<(?:[\w.-]+:)?href\b[^>]*>([^<]+)<").unwrap();
    let length = regex::Regex::new(r"(?is)<(?:[\w.-]+:)?getcontentlength\b[^>]*>\s*(\d+)\s*<").unwrap();
    let modified = regex::Regex::new(r"(?is)<(?:[\w.-]+:)?getlastmodified\b[^>]*>([^<]+)<").unwrap();
    let mut files: Vec<BackupFileInfo> = Vec::new();
    for cap in response.captures_iter(xml) {
        let block = &cap[1];
        let Some(h) = href.captures(block) else { continue };
        let name = h[1].trim().rsplit('/').next().unwrap_or("");
        if cloud_backup_key(name).is_none()
            && name != LATEST_BACKUP_NAME
            && name != LEGACY_LATEST_BACKUP_NAME
        {
            continue;
        }
        let size = length.captures(block).and_then(|c| c[1].parse().ok()).unwrap_or(0);
        let updated_at = modified
            .captures(block)
            .and_then(|c| parse_http_date(&c[1]))
            .or_else(|| cloud_backup_key(name))
            .unwrap_or(0);
        files.push(BackupFileInfo { name: name.to_owned(), size, updated_at, path: None });
    }
    files.sort_unstable_by(|a, b| a.name.cmp(&b.name));
    files.dedup_by(|a, b| a.name == b.name);
    files.sort_unstable_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| b.name.cmp(&a.name)));
    files
}

const LATEST_BACKUP_NAME: &str = "boobox-backup-latest.db.gz";
const LEGACY_LATEST_BACKUP_NAME: &str = "boobox-backup-latest.db";
/// 云端最新备份的 `change_log.updated_at` 镜像，供同步前用极小请求判断是否需要下载大备份。
const CLOUD_STAMP_NAME: &str = "boobox-stamp.txt";

fn dav_names(xml: &str) -> Vec<String> {
    let href = regex::Regex::new(r"(?is)<(?:[\w.-]+:)?href\b[^>]*>([^<]+)<").unwrap();
    let mut files: Vec<String> = Vec::new();
    let mut latest: Option<&'static str> = None;
    for cap in href.captures_iter(xml) {
        let name = cap[1].trim().rsplit('/').next().unwrap_or("");
        if cloud_backup_key(name).is_some() {
            files.push(name.to_owned());
        } else if name == LATEST_BACKUP_NAME {
            latest = Some(LATEST_BACKUP_NAME);
        } else if name == LEGACY_LATEST_BACKUP_NAME && latest.is_none() {
            latest = Some(LEGACY_LATEST_BACKUP_NAME);
        }
    }
    // 按时间新的在前。`latest` 没有可信时间，只在没有任何带时间的备份时才顶上。
    files.sort_unstable_by(|a, b| {
        cloud_backup_key(b)
            .cmp(&cloud_backup_key(a))
            .then_with(|| b.cmp(a))
    });
    files.dedup();
    if files.is_empty() {
        if let Some(name) = latest {
            files.push(name.to_owned());
        }
    }
    files
}

#[test]
fn lists_dav_snapshots_once_newest_first() {
    let xml = r#"<d:href>/dav/boobox-backup-1710000000000.db.gz</d:href>
      <D:href>https://example.org/path/boobox-backup-1790000000000.db.gz</D:href>
      <href>/boobox-backup-1710000000000.db</href>
      <d:href>/boobox-backup-2026-12-24.db.gz</d:href>
      <d:href>/boobox-backup-latest.db.gz</d:href>
      <d:href>/other.db</d:href><d:href>/boobox-backup-1710000000010.db/</d:href>"#;
    assert_eq!(
        dav_names(xml),
        vec![
            // 日期名按当天零点参与排序：2026-12-24 比 1790000000000（2026-09-22）新
            "boobox-backup-2026-12-24.db.gz",
            "boobox-backup-1790000000000.db.gz",
            "boobox-backup-1710000000000.db.gz",
            "boobox-backup-1710000000000.db"
        ],
        "有带时间的备份时 latest 不参与排序，也不能挤掉它们"
    );
    assert_eq!(
        dav_names("<href>/boobox-backup-latest.db.gz</href>"),
        vec!["boobox-backup-latest.db.gz"]
    );
    assert_eq!(
        dav_names("<href>/boobox-backup-latest.db</href>"),
        vec!["boobox-backup-latest.db"]
    );
    assert!(backup_stamp("../boobox-backup-1710000000000.db").is_none());
    assert_eq!(
        backup_stamp("boobox-backup-1710000000000.db.gz"),
        Some(1_710_000_000_000)
    );
    // latest 没有可信时间，永远排不到带时间的备份前面
    assert_eq!(cloud_backup_key(LATEST_BACKUP_NAME), None);
    assert!(cloud_backup_key("boobox-backup-2026-12-24.db.gz").is_some());
}

#[test]
fn cloud_stamp_and_dav_entries_report_time_and_size() {
    assert_eq!(parse_cloud_stamp(" 1798200495867 \n").unwrap(), Some(1798200495867));
    assert_eq!(parse_cloud_stamp("").unwrap(), None);
    assert!(parse_cloud_stamp("not-a-number").is_err());
    // Fri, 25 Dec 2026 13:00:00 GMT
    assert_eq!(parse_http_date("Fri, 25 Dec 2026 13:00:00 GMT"), Some(1798203600000));

    let xml = r#"
      <d:multistatus xmlns:d="DAV:">
        <d:response>
          <d:href>/dav/boobox-stamp.txt</d:href>
          <d:propstat><d:prop><d:getcontentlength>13</d:getcontentlength></d:prop></d:propstat>
        </d:response>
        <d:response>
          <d:href>/dav/boobox-backup-2026-12-25.db.gz</d:href>
          <d:propstat><d:prop><d:getcontentlength>2048</d:getcontentlength>
            <d:getlastmodified>Fri, 25 Dec 2026 13:00:00 GMT</d:getlastmodified></d:prop></d:propstat>
        </d:response>
        <d:response>
          <d:href>/dav/boobox-backup-1790000000000.db.gz</d:href>
          <d:propstat><d:prop><d:getcontentlength>1024</d:getcontentlength></d:prop></d:propstat>
        </d:response>
      </d:multistatus>"#;
    let entries = dav_entries(xml);
    assert_eq!(entries.len(), 2, "时间戳探针不进备份列表");
    assert_eq!(entries[0].name, "boobox-backup-2026-12-25.db.gz");
    assert_eq!(entries[0].size, 2048);
    assert_eq!(entries[0].updated_at, 1798203600000);
    assert_eq!(entries[1].name, "boobox-backup-1790000000000.db.gz");
    assert_eq!(entries[1].size, 1024);
    assert_eq!(entries[1].updated_at, 1790000000000);
    assert!(dav_names(xml).iter().all(|n| n != CLOUD_STAMP_NAME));
}

#[test]
fn daily_backup_names_follow_local_date_and_prune_by_age() {
    // 2026-12-24T00:00Z 在东八区已是当天 08:00；换日发生在 UTC 16:00，而不是 UTC 零点。
    let ms = 1_798_070_400_000; // 2026-12-24T00:00:00Z
    assert_eq!(local_date_string(ms, -480), "2026-12-24");
    assert_eq!(local_date_string(ms + 16 * 3_600_000 - 1, -480), "2026-12-24");
    assert_eq!(local_date_string(ms + 16 * 3_600_000, -480), "2026-12-25");

    assert_eq!(dated_backup_day("boobox-backup-2026-12-24.db.gz"), Some(local_day(ms, -480)));
    assert_eq!(dated_backup_day("boobox-backup-1710000000000.db.gz"), None);
    assert_eq!(dated_backup_day("boobox-backup-2026-13-01.db.gz"), None);

    // 日期与天数互逆
    let day = days_from_ymd(2026, 12, 24);
    assert_eq!(ymd_from_days(day), (2026, 12, 24));
    assert_eq!(days_from_ymd(1970, 1, 1), 0);

    let dir = std::env::temp_dir().join(format!("boobox-prune-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    for name in ["boobox-backup-2026-12-10.db.gz", "boobox-backup-2026-12-23.db.gz", "boobox-backup-2026-12-24.db.gz"] {
        std::fs::write(dir.join(name), b"x").unwrap();
    }
    let today = days_from_ymd(2026, 12, 24);
    prune_dated_backups(&dir, 0, today);
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 3, "保留天数 0 = 永久保留");
    prune_dated_backups(&dir, 2, today);
    let mut left: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    left.sort();
    assert_eq!(left, vec!["boobox-backup-2026-12-23.db.gz", "boobox-backup-2026-12-24.db.gz"]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cleanup_local_backups_only_targets_expired_backup_files() {
    let at = |day: i64, hour: i64| {
        days_from_ymd(2026, 12, day) * 86_400_000 + hour * 3_600_000
    };
    let info = |name: &str, updated_at: i64| BackupFileInfo {
        name: name.to_string(),
        size: 10,
        updated_at,
        path: None,
    };
    let old_stamp_name = format!("boobox-backup-{}.db.gz", at(23, 12));
    let files = vec![
        info("boobox-backup-2026-12-26.db.gz", at(26, 12)),
        info("boobox-backup-2026-12-25.db.gz", at(25, 12)),
        info("boobox-backup-2026-12-24.db.gz", at(24, 12)),
        info(&old_stamp_name, at(23, 12)),
    ];
    let targets = cleanup_local_backup_targets(&files, 2, -480, at(26, 15));
    assert_eq!(
        targets,
        vec![
            "boobox-backup-2026-12-24.db.gz".to_string(),
            old_stamp_name
        ]
    );
    assert!(cleanup_local_backup_targets(&files, 0, -480, at(26, 15)).is_empty());

    // read_auto_backup_files is the whitelist: safety snapshots and unrelated
    // files in the same directory must never enter the cleanup candidate list.
    let dir = std::env::temp_dir().join(format!("boobox-backup-cleanup-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    for name in [
        "boobox-backup-2026-12-26.db.gz",
        "before-restore-1798214125005.db.gz",
        "migration.log",
        "other.db",
    ] {
        std::fs::write(dir.join(name), b"x").unwrap();
    }
    let listed = read_auto_backup_files(&dir).unwrap();
    let names: Vec<&str> = listed.iter().map(|file| file.name.as_str()).collect();
    assert_eq!(names, vec!["boobox-backup-2026-12-26.db.gz"]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn fanqie_search_merges_both_clients_by_book_id_with_exact_titles_only() {
    let item = |id: &str, name: &str| SearchItem {
        source_id: "s".into(),
        source_name: "番茄小说".into(),
        book_url: format!("https://fanqienovel.com/page/{id}"),
        name: name.into(),
        author: String::new(),
        cover: String::new(),
        kind: String::new(),
        word_count: String::new(),
        last_chapter: String::new(),
        intro: String::new(),
    };
    // 网页端：1、3 同名；2 是另一个书名（不匹配）。
    // App 端：1 是同一本书的重复项；2 在 App 端书名与关键词相同（保留）；
    // 4 是模糊结果（丢弃）。
    let merged = merge_fanqie_search_results(
        Ok(vec![
            item("1", "十日终焉"),
            item("2", "十日终焉：虚妄者"),
            item("3", "十日终焉"),
        ]),
        Ok(vec![
            item("1", "十日终焉"),
            item("2", "十日终焉"),
            item("4", "我是伪人惊悚世界唯一预言家"),
        ]),
        "十日终焉",
    )
    .unwrap();
    let ids: Vec<_> = merged
        .iter()
        .map(|entry| entry.book_url.rsplit('/').next().unwrap())
        .collect();
    assert_eq!(ids, vec!["1", "3", "2"]);
    assert!(merged.iter().all(|entry| entry.name == "十日终焉"));
}

#[test]
fn fanqie_search_caps_same_title_at_three() {
    let item = |id: &str, name: &str| SearchItem {
        source_id: "s".into(),
        source_name: "番茄小说".into(),
        book_url: format!("https://fanqienovel.com/api/book/info?bookId={id}"),
        name: name.into(),
        author: String::new(),
        cover: String::new(),
        kind: String::new(),
        word_count: String::new(),
        last_chapter: String::new(),
        intro: String::new(),
    };
    let capped = merge_fanqie_search_results(
        Ok(vec![
            item("1", "十日终焉"),
            item("2", "十日终焉"),
            item("3", "十日终焉"),
        ]),
        Ok(vec![
            item("1", "十日终焉"),
            item("4", "十日终焉"),
            item("5", "十日终焉"),
        ]),
        "十日终焉",
    )
    .unwrap();
    assert_eq!(capped.len(), FANQIE_SAME_NAME_LIMIT);
    let ids: Vec<_> = capped
        .iter()
        .map(|entry| entry.book_url.rsplit('=').next().unwrap())
        .collect();
    assert_eq!(ids, vec!["1", "2", "3"]);
}

#[test]
fn fanqie_search_app_fallback_drops_fuzzy_titles() {
    let item = |id: &str, name: &str| SearchItem {
        source_id: "s".into(),
        source_name: "番茄小说".into(),
        book_url: format!("https://fanqienovel.com/page/{id}"),
        name: name.into(),
        author: String::new(),
        cover: String::new(),
        kind: String::new(),
        word_count: String::new(),
        last_chapter: String::new(),
        intro: String::new(),
    };
    // 网页端失败时，App 端只有模糊结果：保留原错误，不能把模糊结果当命中。
    let err = merge_fanqie_search_results(
        Err("网页失败".into()),
        Ok(vec![item("1", "十日终焉：虚妄者")]),
        "十日终焉",
    )
    .unwrap_err();
    assert_eq!(err, "网页失败");
    // App 端有同名结果时才作为兜底返回。
    let fallback = merge_fanqie_search_results(
        Err("网页失败".into()),
        Ok(vec![item("1", "十日终焉：虚妄者"), item("2", "十日终焉")]),
        "十日终焉",
    )
    .unwrap();
    assert_eq!(fallback.len(), 1);
    assert_eq!(fallback[0].name, "十日终焉");
    // 网页端成功、App 端失败时只保留网页端同名结果。
    let web_only = merge_fanqie_search_results(
        Ok(vec![item("1", "十日终焉"), item("2", "十日终焉：虚妄者")]),
        Err("App 失败".into()),
        "十日终焉",
    )
    .unwrap();
    assert_eq!(web_only.len(), 1);
}

/// 上传备份到 WebDAV。**只写一个文件**：当天重复上传覆盖同一个，云端也是每天一个。
/// 不再写 `latest`——它是第二个文件，还让「谁更新」的判断失去时间依据。
/// 读取侧仍然认 `latest` 和旧的时间戳名，老备份照样能恢复。
async fn put_webdav_backup(
    state: &AppState,
    url: &str,
    user: &str,
    pass: &str,
    folder: &str,
    name: &str,
    bytes: &[u8],
) -> Result<BackupInfo, String> {
    let base = dav_dir(state,url,user,pass,folder).await?;
    let remote = format!("{}/{}", base, name);
    let resp = state
        .client
        .put(remote.as_str())
        .basic_auth(user.trim(), if pass.is_empty() { None } else { Some(pass) })
        .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
        .timeout(std::time::Duration::from_secs(120))
        .body(bytes.to_vec())
        .send()
        .await
        .map_err(|e| format!("上传失败: {}", e))?;
    let code = resp.status().as_u16();
    if !(200..300).contains(&code) {
        return Err(match code {
            401 | 403 => "认证失败：请检查用户名与密码".into(),
            404 => "目标目录不存在（404）".into(),
            413 => "备份文件超过服务器允许的大小".into(),
            _ => format!("上传失败：HTTP {}", code),
        });
    }
    Ok(BackupInfo {
        name: name.to_string(),
        path: remote.clone(),
        size: bytes.len() as i64,
        created_at: db::now_ms(),
        remote_url: Some(remote),
    })
}

/// 把当前上传快照的 `change_log.updated_at` 写到 WebDAV 的小时间戳文件。
/// 这个文件不是备份，只是数据库里已有字段的镜像，让下次同步不必下载整个 .db.gz。
async fn put_cloud_stamp(state: &AppState, creds: &DavCreds<'_>, updated_at: i64) -> Result<(), String> {
    let base = dav_dir(state, creds.url, creds.user, creds.pass, creds.folder).await?;
    let remote = format!("{base}/{CLOUD_STAMP_NAME}");
    let resp = state
        .client
        .put(&remote)
        .basic_auth(
            creds.user.trim(),
            if creds.pass.is_empty() { None } else { Some(creds.pass) },
        )
        .header(reqwest::header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .timeout(std::time::Duration::from_secs(30))
        .body(updated_at.to_string())
        .send()
        .await
        .map_err(|e| format!("写入云端时间戳失败: {e}"))?;
    if !(200..300).contains(&resp.status().as_u16()) {
        return Err(format!("写入云端时间戳失败：HTTP {}", resp.status().as_u16()));
    }
    Ok(())
}

/// 读取云端时间戳文件的内容；404 时返回 None（旧云端没有探针，调用方回退到大备份比对）。
async fn read_cloud_stamp(state: &AppState, creds: &DavCreds<'_>) -> Result<Option<i64>, String> {
    let base = dav_dir(state, creds.url, creds.user, creds.pass, creds.folder).await?;
    let remote = format!("{base}/{CLOUD_STAMP_NAME}");
    let resp = state
        .client
        .get(&remote)
        .basic_auth(
            creds.user.trim(),
            if creds.pass.is_empty() { None } else { Some(creds.pass) },
        )
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| format!("读取云端时间戳失败: {e}"))?;
    let code = resp.status().as_u16();
    if code == 404 {
        return Ok(None);
    }
    if code == 401 || code == 403 {
        return Err("认证失败：请检查用户名与密码".into());
    }
    if !(200..300).contains(&code) {
        return Err(format!("读取云端时间戳失败：HTTP {code}"));
    }
    let text = resp.text().await.map_err(|e| format!("读取云端时间戳失败: {e}"))?;
    parse_cloud_stamp(&text)
}

fn parse_cloud_stamp(text: &str) -> Result<Option<i64>, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    trimmed
        .parse::<i64>()
        .map(Some)
        .map_err(|_| "云端时间戳格式无效".into())
}

async fn apply_cloud_stamp(state: &AppState, creds: &DavCreds<'_>, updated_at: i64) {
    if let Err(e) = put_cloud_stamp(state, creds, updated_at).await {
        eprintln!("云端时间戳写入失败，下次同步将回退大备份比对: {e}");
    }
}

/// 手动「备份到云端」的结果：上传本身 + 上传前从云端拉取合并的报告。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudBackupResult {
    info: BackupInfo,
    report: Option<db::MergeReport>,
}

/// 手动上传。**同样先拉后推**：本地可能比云端旧，直接 PUT 会盖掉云端更新的存档。
async fn upload_backup_to_webdav(
    app: &AppHandle,
    state: &AppState,
    url: &str,
    user: &str,
    pass: &str,
    folder: &str,
) -> Result<CloudBackupResult, String> {
    let _cloud = CLOUD_LOCK.lock().await;
    let creds = DavCreds {
        url,
        user,
        pass,
        folder,
    };
    let pull = pull_from_cloud(app, state, &creds).await?;
    let (temp, uploaded) = write_temp_backup(app, state)?;
    let bytes = std::fs::read(&temp).map_err(|e| format!("读取备份失败: {}", e))?;
    let _ = std::fs::remove_file(&temp);
    let name = format!(
        "boobox-backup-{}.db.gz",
        local_date_string(db::now_ms(), state.tz_offset_minutes())
    );
    let info = put_webdav_backup(state, url, user, pass, folder, &name, &bytes).await?;
    let creds = DavCreds { url, user, pass, folder };
    apply_cloud_stamp(state, &creds, uploaded.updated_at).await;
    if is_saved_cloud_destination(state, &creds) {
        let now = db::now_ms();
        state.db.update_backup_state(|b| acknowledge_cloud_upload(b, uploaded, now))?;
    }
    Ok(CloudBackupResult {
        info,
        report: pull.and_then(|p| p.report),
    })
}

#[tauri::command]
async fn webdav_backup(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    user: String,
    pass: String,
    folder: String,
) -> Result<CloudBackupResult, String> {
    upload_backup_to_webdav(&app, &state, &url, &user, &pass, &folder).await
}

/// 从 WebDAV 拉取选定的备份并恢复
#[tauri::command]
async fn webdav_restore(
    folder:String, name:String,
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    user: String,
    pass: String,
) -> Result<AppSettings, String> {
    if cloud_backup_key(&name).is_none()
        && name != LATEST_BACKUP_NAME
        && name != LEGACY_LATEST_BACKUP_NAME
    {
        return Err("无效备份名".into());
    }
    let base = dav_dir(&state,&url,&user,&pass,&folder).await?;
    let target = format!("{base}/{name}");
    let resp = state
        .client
        .get(&target)
        .basic_auth(user.trim(), if pass.is_empty() { None } else { Some(pass.as_str()) })
        .timeout(std::time::Duration::from_secs(120))
        .send()
        .await
        .map_err(|e| format!("连接失败: {}", e))?;
    let code = resp.status().as_u16();
    if code == 404 {
        return Err("所选备份已不存在".into());
    }
    if code == 401 || code == 403 {
        return Err("认证失败：请检查用户名与密码".into());
    }
    if !(200..300).contains(&code) {
        return Err(format!("下载失败：HTTP {}", code));
    }
    let bytes = resp.bytes().await.map_err(|e| format!("下载失败: {}", e))?;
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("boobox-backup");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("restore-{}.db", db::now_ms()));
    std::fs::write(&path, &bytes).map_err(|e| format!("写入临时文件失败: {}", e))?;
    let result = read_backup_into_app(&app, &state, &path);
    let _ = std::fs::remove_file(&path);
    result
}

// ---------- 云端同步 ----------
//
// 同步就是同步：云端增就增、删就删、进度变了就覆盖，不问用户「要不要拉取」。
// 仍然不是整库覆盖——只动书籍、书源、阅读位置，设置、目录、正文缓存一律不碰。
//
// 「云端是不是比本地新」不能用 `rev` 比：rev 是每台设备自己的计数器，两台设备各写各的，
// 跨设备比大小毫无意义。用 `change_log.updated_at`（最后变更时间）比：
// 云端备份的 updated_at 比上次已处理过的云端版本新，才值得再同步一次。

/// 回前台后至少隔这么久才再同步一次。启动时总会同步一次。
const CLOUD_SYNC_INTERVAL_MS: i64 = 6 * 60 * 60 * 1000;

/// 云端读写的**唯一一把锁**。推送和拉取必须互斥：
/// 推的途中插进一次拉、或拉的途中插进一次推，都会让「谁更新」的判断失效，
/// 旧数据就可能盖掉新数据。以前 `cloud_sync` 和 `run_auto_backup` 各有一把锁，
/// 启动时的同步和连 WiFi 的上传可以同时跑——这正是会丢数据的地方。
static CLOUD_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudSyncResult {
    /// 本次是否真的去云端了（没到间隔、没配 WebDAV 时为 false）
    checked: bool,
    /// 本次是否真的改了本地库
    changed: bool,
    /// 云端备份文件名；没查到时为空
    name: String,
    /// 云端快照的变更时间
    cloud_updated_at: i64,
    /// 同步结果；没同步时为 None
    report: Option<db::MergeReport>,
}

/// 一次拉取的结果。
struct CloudPull {
    /// 云端备份文件名
    name: String,
    /// 云端快照的变更时间
    cloud_updated_at: i64,
    /// 合并报告；这个版本本机已经处理过时为 None
    report: Option<db::MergeReport>,
}

/// 云端读写的凭据。自动同步读设置页存的值，手动「备份到云端」用对话框里现填的。
struct DavCreds<'a> {
    url: &'a str,
    user: &'a str,
    pass: &'a str,
    folder: &'a str,
}

/// 成功上传后的本机记账。戳必须来自实际上传的那份快照；只前进，不倒退。
fn acknowledge_cloud_upload(b: &mut db::BackupState, uploaded: db::ChangeStamp, now: i64) {
    b.last_cloud_backup_at = now;
    b.last_cloud_rev = uploaded.rev;
    // 自己上传的版本已经是本机处理过的最大戳，避免再把旧快照当成「云端较新」。
    b.last_cloud_seen_at = b.last_cloud_seen_at.max(uploaded.updated_at);
}

fn normalized_cloud_destination(url: &str, user: &str, folder: &str) -> (String, String, String) {
    (
        url.trim().trim_end_matches('/').to_string(),
        user.trim().to_string(),
        folder.trim().trim_matches('/').to_string(),
    )
}

/// 手动上传是否写到了自动同步正在使用的同一个 WebDAV 目标。
/// 只有同一目标才能把这次上传记为本机云端水位；别的目录不能影响自动同步判断。
fn is_saved_cloud_destination(state: &AppState, creds: &DavCreds<'_>) -> bool {
    let saved = state.settings();
    !saved.webdav_url.trim().is_empty()
        && normalized_cloud_destination(&saved.webdav_url, &saved.webdav_user, &saved.webdav_folder)
            == normalized_cloud_destination(creds.url, creds.user, creds.folder)
}

fn report_changed(report: &db::MergeReport) -> bool {
    report.books_added
        + report.books_updated
        + report.books_deleted
        + report.sources_added
        + report.sources_updated
        + report.sources_deleted
        > 0
}

/// 下载云端某个备份到缓存目录，返回本地路径。
async fn download_cloud_backup(
    app: &AppHandle,
    state: &AppState,
    creds: &DavCreds<'_>,
    name: &str,
) -> Result<std::path::PathBuf, String> {
    if creds.url.trim().is_empty() {
        return Err("还没有配置 WebDAV，无法检查云端进度".into());
    }
    let base = dav_dir(state, creds.url, creds.user, creds.pass, creds.folder).await?;
    let target = format!("{base}/{name}");
    let resp = state
        .client
        .get(&target)
        .basic_auth(
            creds.user.trim(),
            if creds.pass.is_empty() {
                None
            } else {
                Some(creds.pass)
            },
        )
        .timeout(std::time::Duration::from_secs(120))
        .send()
        .await
        .map_err(|e| format!("连接失败: {}", e))?;
    let code = resp.status().as_u16();
    if code == 404 {
        return Err("云端还没有备份".into());
    }
    if code == 401 || code == 403 {
        return Err("认证失败：请检查用户名与密码".into());
    }
    if !(200..300).contains(&code) {
        return Err(format!("下载失败：HTTP {}", code));
    }
    let bytes = resp.bytes().await.map_err(|e| format!("下载失败: {}", e))?;
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("boobox-cloud");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("cloud-{}.db.gz", db::now_ms()));
    std::fs::write(&path, &bytes).map_err(|e| format!("写入临时文件失败: {}", e))?;
    Ok(path)
}

/// 云端最新一份备份的文件名。`dav_names` 已按时间排好序，`latest` 只在没有任何带时间的
/// 备份时才会出现在结果里——它没有可信时间，不能拿它当「最新」。
async fn newest_cloud_backup(
    state: &AppState,
    creds: &DavCreds<'_>,
) -> Result<Option<String>, String> {
    let xml = dav_find(state, creds.url, creds.user, creds.pass, creds.folder, "1").await?;
    Ok(dav_names(&xml).into_iter().next())
}

/// **先拉后推的「拉」**：把云端最新备份合并进本地。
///
/// 调用方必须已经持有 `CLOUD_LOCK`——拉取和推送共用一把锁，否则两者交错会互相覆盖。
/// 云端没有备份、或这个版本本机已经处理过时，什么都不改（`report` 为 None）。
async fn pull_from_cloud(
    app: &AppHandle,
    st: &AppState,
    creds: &DavCreds<'_>,
) -> Result<Option<CloudPull>, String> {
    // 先用极小的时间戳文件判断云端是否更新，命中时零 PROPFIND、零大备份下载。
    let seen = st.db.backup_state()?.last_cloud_seen_at;
    if let Some(stamp) = read_cloud_stamp(st, creds).await? {
        if stamp > 0 && stamp <= seen {
            return Ok(None);
        }
    }
    let Some(name) = newest_cloud_backup(st, creds).await? else {
        return Ok(None);
    };
    let path = download_cloud_backup(app, st, creds, &name).await?;

    let db = st.db.clone();
    let handle = app.clone();
    let st_for_task = st.clone();
    let path_for_task = path.clone();
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<CloudPull, String> {
        let seen = db::read_backup_stamp(&path_for_task)?
            .map(|c| c.updated_at)
            .unwrap_or(0);
        // 这个云端版本上次已经同步过，什么都不用做。
        if seen > 0 && seen <= db.backup_state()?.last_cloud_seen_at {
            return Ok(CloudPull {
                name: String::new(),
                cloud_updated_at: seen,
                report: None,
            });
        }
        let snapshot = write_before_restore_snapshot(&handle, &st_for_task)?;
        eprintln!("同步云端前已备份当前数据到 {}", snapshot.display());
        let report = db.merge_backup(&path_for_task)?;
        db.update_backup_state(|b| {
            if seen > 0 {
                b.last_cloud_seen_at = seen;
            }
        })?;
        Ok(CloudPull {
            name: String::new(),
            cloud_updated_at: seen,
            report: Some(report),
        })
    })
    .await
    .map_err(|e| e.to_string());
    let _ = std::fs::remove_file(&path);
    let mut pull = result??;
    pull.name = name;
    Ok(Some(pull))
}

/// 与云端同步一次：云端增就增、删就删、进度变了就覆盖。**不询问用户**。
///
/// 合并前先写一份完整快照兜底。仍然不是整库覆盖：设置、目录、正文缓存一律不碰。
/// `force` 为真时忽略 6 小时间隔（设置页的「立即同步」用）。
#[tauri::command]
async fn cloud_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<CloudSyncResult, String> {
    let st = state.inner().clone();
    let s = st.settings();
    let empty = CloudSyncResult {
        checked: false,
        changed: false,
        name: String::new(),
        cloud_updated_at: 0,
        report: None,
    };
    if s.webdav_url.trim().is_empty() {
        return Ok(empty);
    }
    let now = db::now_ms();
    let state_now = st.db.backup_state()?;
    if !force.unwrap_or(false)
        && state_now.last_cloud_check_at > 0
        && now.saturating_sub(state_now.last_cloud_check_at) < CLOUD_SYNC_INTERVAL_MS
    {
        return Ok(empty);
    }

    // 同一时刻只允许一个云端操作在跑：启动同步、回前台同步、WiFi 上传可能撞在一起。
    let _guard = CLOUD_LOCK.lock().await;

    let creds = DavCreds {
        url: &s.webdav_url,
        user: &s.webdav_user,
        pass: &s.webdav_pass,
        folder: &s.webdav_folder,
    };
    let pull = pull_from_cloud(&app, &st, &creds).await?;
    st.db
        .update_backup_state(|b| b.last_cloud_check_at = db::now_ms())?;
    let Some(pull) = pull else {
        return Ok(empty);
    };
    let changed = pull.report.as_ref().is_some_and(report_changed);
    Ok(CloudSyncResult {
        checked: true,
        changed,
        name: pull.name,
        cloud_updated_at: pull.cloud_updated_at,
        report: pull.report,
    })
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    let clean = path.trim().trim_start_matches("file://").to_string();
    std::fs::read_to_string(&clean).map_err(|e| format!("读取文件失败: {}", e))
}

/// 从网址拉取书源 JSON（远程书源列表），返回原始文本交给导入流程清洗解析
#[tauri::command]
async fn fetch_source_text(url: String) -> Result<String, String> {
    let u = url.trim();
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return Err("请输入以 http:// 或 https:// 开头的地址".into());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .user_agent(
            "Mozilla/5.0 (Linux; Android 14; SM-S9080) AppleWebKit/537.36 (KHTML, like Gecko) \
             Chrome/120.0.0.0 Mobile Safari/537.36",
        )
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(u)
        .send()
        .await
        .map_err(|e| format!("请求失败: {}", e))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取响应失败: {}", e))?;
    if !status.is_success() {
        let head: String = text.chars().take(150).collect();
        return Err(format!("HTTP {}：{}", status.as_u16(), head));
    }
    if text.trim().is_empty() {
        return Err("网址返回了空内容".into());
    }
    if text.trim_start().starts_with('<') {
        let page = scraper::Html::parse_document(&text);
        let selector = scraper::Selector::parse("pre#jsonpre, pre, textarea").unwrap();
        for node in page.select(&selector) {
            let json = node.text().collect::<String>();
            if json.contains("bookSourceUrl") && serde_json::from_str::<serde_json::Value>(&json).is_ok() {
                return Ok(json);
            }
        }
        return Err("网页没有可导入的书源 JSON，请使用书源直链".into());
    }
    Ok(text)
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

/// Android 登录页底部提示条里的「获取登录状态」按钮：立即结束等待并采集当前 Cookie。
#[tauri::command]
fn guard_login_done(state: State<'_, AppState>) -> Result<(), String> {
    state
        .siteguard
        .login_done
        .store(true, std::sync::atomic::Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
async fn guard_fetch_result(
    state: State<'_, AppState>,
    payload: serde_json::Value,
) -> Result<(), String> {
    // Progress must never replace a completed response waiting for collection.
    if let (Some(id), Some(waiting)) = (
        payload.get("id").and_then(|v| v.as_u64()),
        payload.get("verificationWait").and_then(|v| v.as_bool()),
    ) {
        if let Ok(mut status) = state.siteguard.verification_wait.lock() {
            *status = Some((id, waiting));
        }
    } else if let Ok(mut r) = state.siteguard.fetch_result.lock() {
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
        .or_else(|| engine::washai_login_url(&rec.rule).map(str::to_string))
        .or_else(|| engine::default_login_url(&rec.rule).map(str::to_string))
        .ok_or_else(|| {
            "该书源没有配置登录地址，请填写网页登录地址或相对路径".to_string()
        })?;
    let url = resolve_login_web_url(&rec.rule.url, &url)?;
    // 书源提供的静态登录地址或用户手填的跨站地址同样按当前书源校验授权。
    state
        .scheduler
        .foreground(&app, &rec.rule)
        .consent
        .network(
            &rec.rule.url,
            &url,
            "浏览器",
            "登录面板申请打开网页，可能读取页面内容或登录状态。",
            false,
        )
        .await?;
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
    if !engine::login_cookies_authenticated(&rec.rule, &outcome.cookies) {
        return Err("还没有检测到番茄登录状态，请重新打开登录页并完成登录后再返回".into());
    }
    let next = apply_guard_result(
        &state.db,
        &source_id,
        GuardKind::Login.as_str(),
        &outcome.cookies,
        &outcome.user_agent,
    )?;
    // A new login may unlock full chapters whose truncated text was cached
    // earlier. Drop that text and stop work that could write old results back.
    state.cache.stop_prefetch();
    let cached_books = state.db.clear_source_chapter_cache(&source_id)?;
    for book_id in cached_books {
        cache::invalidate_job(&state, &book_id, "登录状态已更新，缓存正文已清空");
    }
    // Android uses the main WebView as the login page and returns to the
    // previous route before the command persists cookies. Refresh that page
    // once more after the cookie/source update so the waiting chapter loads
    // with the new session and the cleared cache.
    #[cfg(not(desktop))]
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.eval("window.location.reload()");
    }
    Ok(next)
}

/// 登录面板脚本动作结果：`value` 为脚本返回值（无返回值为空串），`messages` 为 toast/longToast 文案。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginActionResult {
    value: String,
    messages: Vec<String>,
    logs: Vec<String>,
}

/// 解析登录脚本给出的网页地址：仅允许 http(s)，相对地址按书源地址补齐。
fn resolve_login_web_url(source_url: &str, raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("登录脚本未提供网页地址".into());
    }
    let address = crate::rules::extract::source_address(source_url, raw)
        .ok_or_else(|| "无法根据书源网址补全登录地址".to_string())?;
    let parsed = url::Url::parse(&address).map_err(|_| "无效的网页地址".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("仅支持不含内嵌凭据的 http(s) 网页地址".into());
    }
    Ok(parsed.to_string())
}

async fn script_browser_url(
    consent: &rules::consent::Consent,
    site: &str,
    raw: &str,
) -> Result<String, String> {
    let url = resolve_login_web_url(site, raw)?;
    consent
        .network(
            site,
            &url,
            "浏览器",
            "脚本申请打开网页，可能读取页面内容或登录状态。",
            false,
        )
        .await?;
    Ok(url)
}

/// 打开网页窗口（登录 / 验证），采集 Cookie 写回书源；`refetch` 为真时用新 Cookie 重新抓取页面对应
/// Legado `java.startBrowserAwait(url, title, refetch)` 的语义，返回 `{ok, code, url, headers, body}` JSON。
async fn browser_await_page(
    app: &tauri::AppHandle,
    guard_rt: &Arc<siteguard::GuardRuntime>,
    db: &Db,
    source_id: &str,
    url: &str,
    refetch: bool,
    kind: GuardKind,
    jar: &Arc<Jar>,
    consent: &rules::consent::Consent,
) -> Result<String, String> {
    let rec = db
        .get_source(source_id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let ua = engine::effective_ua(&rec.rule);
    let outcome = match siteguard::run_guard(app, guard_rt, url, kind, &ua).await {
        Ok(outcome) => Some(outcome),
        // 登录窗口关闭但没有新 Cookie：不当作失败，按原状态继续；站点验证则视为未完成
        Err(e) if kind == GuardKind::Login && e.contains("没有采集到任何 Cookie") => None,
        Err(e) => return Err(e),
    };
    if kind != GuardKind::Login && outcome.as_ref().map_or(true, |o| o.cookies.is_empty()) {
        return Err("验证窗口已关闭，未采集到验证 Cookie，请完成验证后重试".into());
    }
    if let Some(outcome) = &outcome {
        if !outcome.cookies.is_empty() {
            apply_guard_result(
                db,
                source_id,
                kind.as_str(),
                &outcome.cookies,
                &outcome.user_agent,
            )?;
            // 共享 Jar 同步新 Cookie，同一操作内后续引擎请求立即带上
            siteguard::jar_store_cookies(jar, url, &outcome.cookies);
            if kind == GuardKind::Login {
                let _ = app.emit("source-login-updated", serde_json::json!({"sourceId": source_id}));
            }
        }
    }
    if !refetch {
        return Ok(serde_json::json!({
            "ok": true, "code": 200, "url": url, "headers": {}, "body": ""
        })
        .to_string());
    }
    let rec = db
        .get_source(source_id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let rule = &rec.rule;
    let client =
        engine::make_http_client_with_policy(jar.clone(), reqwest::redirect::Policy::none())?;
    let mut target = url::Url::parse(url).map_err(|_| "无效的网页地址".to_string())?;
    let mut redirects = 0;
    let resp = loop {
        consent
            .network(
                &rule.url,
                target.as_str(),
                "GET",
                "网页关闭后，脚本申请重新读取页面内容。",
                false,
            )
            .await?;
        let cookie = siteguard::cookie_header_for(jar, rule, &target);
        let mut req = client
            .get(target.clone())
            .timeout(std::time::Duration::from_millis(
                rule.timeout_ms.unwrap_or(20000).clamp(3000, 60000),
            ))
            .header("User-Agent", engine::effective_ua(rule))
            .header(
                "Accept",
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            )
            .header("Accept-Language", "zh-CN,zh;q=0.9");
        if !cookie.is_empty() {
            req = req.header("Cookie", cookie);
        }
        let response = req
            .send()
            .await
            .map_err(|e| format!("网页窗口已关闭，但重新获取页面失败：{}", e.without_url()))?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            break response;
        }
        if redirects >= 10 {
            return Err("网页跳转次数过多".into());
        }
        target = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| target.join(s).ok())
            .ok_or("无效的网页跳转地址")?;
        redirects += 1;
    };
    let status = resp.status().as_u16();
    let final_url = resp.url().to_string();
    let headers = resp.headers().clone();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取页面失败：{e}"))?;
    let text = engine::decode_body(&headers, &bytes);
    let header_map: serde_json::Map<String, serde_json::Value> = headers
        .iter()
        .filter_map(|(k, v)| {
            v.to_str().ok().map(|s| {
                (
                    k.as_str().to_string(),
                    serde_json::Value::String(s.to_string()),
                )
            })
        })
        .collect();
    Ok(serde_json::json!({
        "ok": (200..400).contains(&status),
        "code": status,
        "url": final_url,
        "headers": header_map,
        "body": text,
    })
    .to_string())
}

/// 解析书源脚本生成的 `data:text/html` 页面（设置页用），不访问网络。
fn decode_html_data_url(raw: &str) -> Result<String, String> {
    let rest = raw
        .strip_prefix("data:")
        .ok_or_else(|| "仅支持网页地址或本地 HTML".to_string())?;
    let comma = rest.find(',').ok_or_else(|| "本地 HTML 地址无效".to_string())?;
    let meta = rest[..comma].to_ascii_lowercase();
    if !meta.starts_with("text/html") {
        return Err("仅支持显示书源提供的 HTML 页面".into());
    }
    let payload = &rest[comma + 1..];
    let bytes = if meta.contains(";base64") {
        use base64::Engine;
        let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
        base64::engine::general_purpose::STANDARD
            .decode(cleaned.as_bytes())
            .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(cleaned.as_bytes()))
            .map_err(|_| "本地 HTML 解码失败".to_string())?
    } else {
        let raw = payload.as_bytes();
        let hex = |b: u8| -> Option<u8> {
            match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                b'A'..=b'F' => Some(b - b'A' + 10),
                _ => None,
            }
        };
        let mut out = Vec::with_capacity(raw.len());
        let mut i = 0;
        while i < raw.len() {
            if raw[i] == b'%' && i + 2 < raw.len() {
                if let (Some(hi), Some(lo)) = (hex(raw[i + 1]), hex(raw[i + 2])) {
                    out.push(hi * 16 + lo);
                    i += 3;
                    continue;
                }
            }
            out.push(raw[i]);
            i += 1;
        }
        out
    };
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("本地 HTML 过大".into());
    }
    String::from_utf8(bytes).map_err(|_| "本地 HTML 编码无效".into())
}

/// 把脚本生成的本地 HTML 页交给前端 WebView 显示，等待用户点右上角√后返回编辑后的 HTML。
fn show_script_html_dialog(
    app: &tauri::AppHandle,
    slot: &Arc<Mutex<Option<(String, std::sync::mpsc::Sender<Result<String, String>>)>>>,
    raw: &str,
    title: &str,
) -> Result<String, String> {
    let html = decode_html_data_url(raw)?;
    let id = format!(
        "html-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    let (tx, rx) = std::sync::mpsc::channel();
    {
        let mut guard = slot.lock().map_err(|_| "页面会话状态异常".to_string())?;
        *guard = Some((id.clone(), tx));
    }
    let title = if title.trim().is_empty() { "书源页面" } else { title.trim() };
    let _ = app.emit(
        "source-html-dialog",
        serde_json::json!({"id": id, "title": title, "html": html}),
    );
    let received = rx.recv_timeout(std::time::Duration::from_secs(600));
    {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|(cur, _)| cur == &id) {
            *guard = None;
        }
    }
    match received {
        Ok(result) => result,
        Err(_) => Err("等待页面操作超时".into()),
    }
}

/// 前端关闭/确认书源 HTML 页面后回传结果；`html=None` 表示取消。
#[tauri::command]
fn source_html_dialog_result(
    state: State<'_, AppState>,
    id: String,
    html: Option<String>,
) -> Result<(), String> {
    let mut guard = state
        .html_dialog
        .lock()
        .map_err(|_| "页面会话状态异常".to_string())?;
    let Some((current, tx)) = guard.take() else {
        return Err("没有待处理的页面".into());
    };
    if current != id {
        *guard = Some((current, tx));
        return Err("页面会话已过期".into());
    }
    drop(guard);
    let _ = tx.send(match html {
        Some(text) => Ok(text),
        None => Err("已取消页面操作".into()),
    });
    Ok(())
}

/// 登录面板动作的 UI 原语桥：toast/longToast 收集并推送事件；startBrowserAwait / reLoginView 打开
/// 网页窗口并采集 Cookie；非阻塞浏览器动作后台打开；其余交互返回 INTERACTION_REQUIRED。
fn login_ui_handler(
    app: tauri::AppHandle,
    state: &AppState,
    source_id: String,
    source_url: String,
    consent: rules::consent::Consent,
    messages: Arc<Mutex<Vec<String>>>,
) -> crate::rules::script::UiHandler {
    use crate::rules::script::UiHandler;
    let handle = tokio::runtime::Handle::current();
    let guard_rt = state.siteguard.clone();
    let db = state.db.clone();
    let jar = state.guard.for_source(&source_id, &source_url).jar.clone();
    let html_dialog = state.html_dialog.clone();
    Arc::new(move |name: &str, args_json: &str| -> Result<String, String> {
        let args: Vec<serde_json::Value> = serde_json::from_str(args_json).unwrap_or_default();
        let first = || -> String {
            args.first()
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let browser_url = || handle.block_on(script_browser_url(&consent, &source_url, &first()));
        match name {
            "toast" | "longToast" => {
                let text = first();
                if !text.trim().is_empty() {
                    if let Ok(mut m) = messages.lock() {
                        if m.len() < 100 {
                            m.push(text.clone());
                        }
                    }
                    let _ = app.emit(
                        "source-login-message",
                        serde_json::json!({"sourceId": source_id, "message": text}),
                    );
                }
                Ok(String::new())
            }
            "startBrowserAwait" | "reLoginView" => {
                let raw = first();
                if raw.starts_with("data:") {
                    let title = args.get(1).and_then(|v| v.as_str()).unwrap_or("");
                    let body = show_script_html_dialog(&app, &html_dialog, &raw, title)?;
                    return Ok(serde_json::json!({
                        "ok": true, "code": 200, "url": "", "headers": {}, "body": body
                    })
                    .to_string());
                }
                let url = browser_url()?;
                let refetch = args.get(2).and_then(|v| v.as_bool()).unwrap_or(true);
                let (tx, rx) = std::sync::mpsc::channel();
                let app = app.clone();
                let guard_rt = guard_rt.clone();
                let db = db.clone();
                let jar = jar.clone();
                let sid = source_id.clone();
                let consent = consent.clone();
                handle.spawn(async move {
                    let result = browser_await_page(
                        &app,
                        &guard_rt,
                        &db,
                        &sid,
                        &url,
                        refetch,
                        GuardKind::Login,
                        &jar,
                        &consent,
                    )
                    .await;
                    let _ = tx.send(result);
                });
                rx.recv_timeout(std::time::Duration::from_secs(660))
                    .map_err(|_| "等待网页窗口超时".to_string())?
            }
            "startBrowser" | "startBrowserDp" | "showBrowser" | "showReadingBrowser" => {
                let raw = first();
                if raw.starts_with("data:") {
                    let title = args.get(1).and_then(|v| v.as_str()).unwrap_or("");
                    // 非等待式浏览器调用不消费结果，用户取消也不当作失败。
                    let _ = show_script_html_dialog(&app, &html_dialog, &raw, title);
                    return Ok(String::new());
                }
                let url = browser_url()?;
                let app = app.clone();
                let guard_rt = guard_rt.clone();
                let db = db.clone();
                let jar = jar.clone();
                let sid = source_id.clone();
                let consent = consent.clone();
                handle.spawn(async move {
                    let _ = browser_await_page(
                        &app,
                        &guard_rt,
                        &db,
                        &sid,
                        &url,
                        false,
                        GuardKind::Login,
                        &jar,
                        &consent,
                    )
                    .await;
                });
                Ok(String::new())
            }
            "open" => {
                let _ = open_external_url(browser_url()?);
                Ok(String::new())
            }
            "refreshExplore" | "searchBook" | "getVerificationCode" => Ok(String::new()),
            other => Err(format!("INTERACTION_REQUIRED:{other}")),
        }
    })
}

/// 阅读 / 校验 / 搜索路径的 UI 原语桥。与登录面板桥的区别：
/// - `toast`/`longToast` 通过 `source-runtime-message` 事件推送到前端（全局 toast），不收集；
/// - `startBrowserAwait`/`reLoginView` 按标题/动作选择站点验证或登录窗口，采集 Cookie 写回书源
///   并同步共享 Jar，再按 `refetch` 用新 Cookie 重取页面，返回 `{ok,code,url,headers,body}`；
/// - 非阻塞浏览器动作与 `open` 交系统浏览器，不在后台弹窗；
/// - 其余交互返回 `INTERACTION_REQUIRED:<name>`，由脚本决定是否继续。
fn reading_ui_handler(
    app: tauri::AppHandle,
    state: &AppState,
    source_id: String,
    source_url: String,
    consent: rules::consent::Consent,
) -> crate::rules::script::UiHandler {
    use crate::rules::script::UiHandler;
    let handle = tokio::runtime::Handle::current();
    let guard_rt = state.siteguard.clone();
    let db = state.db.clone();
    let jar = state.guard.for_source(&source_id, &source_url).jar.clone();
    Arc::new(move |name: &str, args_json: &str| -> Result<String, String> {
        let args: Vec<serde_json::Value> = serde_json::from_str(args_json).unwrap_or_default();
        let first = || -> String {
            args.first()
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let browser_url = || handle.block_on(script_browser_url(&consent, &source_url, &first()));
        match name {
            "toast" | "longToast" => {
                let text = first();
                if !text.trim().is_empty() {
                    let _ = app.emit(
                        "source-runtime-message",
                        serde_json::json!({"sourceId": source_id, "message": text}),
                    );
                }
                Ok(String::new())
            }
            "startBrowserAwait" | "reLoginView" => {
                let url = browser_url()?;
                let title = args.get(1).and_then(|v| v.as_str()).unwrap_or("");
                let refetch = args.get(2).and_then(|v| v.as_bool()).unwrap_or(true);
                let lower = title.to_ascii_lowercase();
                let kind = if name == "reLoginView" || title.contains("登录") || lower.contains("login") {
                    GuardKind::Login
                } else {
                    GuardKind::Site
                };
                let (tx, rx) = std::sync::mpsc::channel();
                let app2 = app.clone();
                let guard_rt2 = guard_rt.clone();
                let db2 = db.clone();
                let jar2 = jar.clone();
                let sid2 = source_id.clone();
                let consent = consent.clone();
                handle.spawn(async move {
                    let result = browser_await_page(
                        &app2, &guard_rt2, &db2, &sid2, &url, refetch, kind, &jar2, &consent,
                    )
                    .await;
                    let _ = tx.send(result);
                });
                rx.recv_timeout(std::time::Duration::from_secs(660))
                    .map_err(|_| "等待验证窗口超时".to_string())?
            }
            "startBrowser" | "startBrowserDp" | "showBrowser" | "showReadingBrowser" | "open" => {
                let _ = open_external_url(browser_url()?);
                Ok(String::new())
            }
            "refreshExplore" | "searchBook" | "getVerificationCode" => Ok(String::new()),
            other => Err(format!("INTERACTION_REQUIRED:{other}")),
        }
    })
}

/// 执行书源登录面板里按钮的 action（如 `login(true)`）：在沙箱内运行登录脚本，
/// 表单值作为 `result` 暴露；toast 通过事件推送并随结果返回。匿名阅读路径不经过这里。
#[tauri::command]
async fn run_source_login_action(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    source_id: String,
    action: String,
    values: Option<serde_json::Value>,
) -> Result<LoginActionResult, String> {
    let rec = state
        .db
        .get_source(&source_id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    let Some(login) = rec.rule.login.as_ref().filter(|l| !l.script.trim().is_empty()) else {
        return Err("该书源没有账号登录脚本，请使用网页登录".into());
    };
    let _ = login;
    let messages: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let scheduler = state.scheduler.foreground(&app, &rec.rule);
    let ui = login_ui_handler(
        app,
        &state,
        source_id.clone(),
        rec.rule.url.clone(),
        scheduler.consent.clone(),
        messages.clone(),
    );
    let values = values.unwrap_or_else(|| serde_json::json!({}));
    let saved_fields = values.clone();
    let outcome = crate::rules::script::run_login_action(
        &scheduler,
        &rec.rule,
        &action,
        values,
        Some(ui),
    )
    .await?;
    // 账号密码等表单值独立于脚本保存，脚本不调用 putLoginInfo 时重新打开面板仍能回填。
    if let Some(fields) = saved_fields.as_object() {
        let existing = scheduler.store_get(&source_id, "loginInfo", "");
        let mut info = serde_json::from_str::<serde_json::Value>(&existing)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        for (key, value) in fields {
            if value.is_string() || value.is_number() || value.is_boolean() {
                info.insert(key.clone(), value.clone());
            }
        }
        if let Ok(saved) = serde_json::to_string(&serde_json::Value::Object(info)) {
            let _ = scheduler.store_set(&source_id, "loginInfo", "", &saved);
        }
    }
    let collected = messages.lock().map(|m| m.clone()).unwrap_or_default();
    Ok(LoginActionResult {
        value: outcome.value,
        messages: collected,
        logs: outcome.logs,
    })
}

/// 按当前内核 ABI 与生效的兼容垫片复检书源交付状态（契约 1.3）。
#[tauri::command]
fn check_source_delivery(
    state: State<'_, AppState>,
    source_id: String,
) -> Result<models::Delivery, String> {
    let rec = state
        .db
        .get_source(&source_id)?
        .ok_or_else(|| "书源不存在".to_string())?;
    Ok(crate::rules::delivery::assess(
        &rec.rule,
        &crate::rules::shim::active_version(),
    ))
}

/// 读取已保存的登录信息（source.putLoginInfo），供登录面板预填表单。
#[tauri::command]
fn source_login_info(state: State<'_, AppState>, source_id: String) -> serde_json::Value {
    let raw = state.scheduler.store_get(&source_id, "loginInfo", "");
    serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}))
}

/// 是否已保存该 IP 的登录态（网页登录 Cookie、脚本登录请求头或脚本写入的 Cookie）。
#[tauri::command]
fn source_login_state(state: State<'_, AppState>, source_id: String) -> bool {
    let Ok(Some(rec)) = state.db.get_source(&source_id) else {
        return false;
    };
    if rec.rule.cookies.iter().any(|c| c.origin == "login") {
        return true;
    }
    if !state
        .scheduler
        .store_get(&source_id, "loginHeader", "")
        .trim()
        .is_empty()
    {
        return true;
    }
    state.db.runtime_kv_has_nonempty(&source_id, "cookie")
}

/// 清除书源的登录态 / Cloudflare 放行 Cookie。kind 为 None 时清除全部；Some("login") 只清登录态。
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
        None => {
            rule.cookies.clear();
            state.scheduler.store_del(&source_id, "loginHeader", "");
            state.scheduler.store_clear_scope(&source_id, "cookie");
        }
    }
    state.db.update_source_rule(&source_id, &rule)?;
    state.guard.forget_source(&source_id);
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
        .register_uri_scheme_protocol("bbfont", |ctx, request| {
            use tauri::http::{header, Response, StatusCode};
            let fail = |status: StatusCode, body: &str| -> Response<Vec<u8>> {
                Response::builder()
                    .status(status)
                    .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(body.as_bytes().to_vec())
                    .unwrap()
            };
            let id = request.uri().path().trim_matches('/');
            match find_font_file(ctx.app_handle(), id) {
                Ok(path) => match std::fs::read(&path) {
                    Ok(bytes) => {
                        let ext = path
                            .extension()
                            .and_then(|e| e.to_str())
                            .unwrap_or("ttf")
                            .to_ascii_lowercase();
                        let mime = match ext.as_str() {
                            "otf" => "font/otf",
                            "ttc" => "font/collection",
                            "woff" => "font/woff",
                            "woff2" => "font/woff2",
                            _ => "font/ttf",
                        };
                        Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_TYPE, mime)
                            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                            .header(header::CACHE_CONTROL, "no-store")
                            .body(bytes)
                            .unwrap()
                    }
                    Err(e) => fail(StatusCode::INTERNAL_SERVER_ERROR, &format!("读取字体失败: {}", e)),
                },
                Err(e) => fail(StatusCode::NOT_FOUND, &e),
            }
        })
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::path::PathBuf::from("."));
            std::fs::create_dir_all(&data_dir).ok();
            let db = match Db::open(&data_dir.join("boobox.db")) {
                Ok(db) => db,
                Err(e) => {
                    let message = format!("无法初始化数据库：{e}");
                    fatal_startup_message("栖页无法启动", &message);
                    return Err(message.into());
                }
            };
            // 结构迁移在窗口显示前同步做完：先备份、再迁移，成功完全无感。
            // 失败也不阻止启动——失败的那一步已回滚，库停在最后一个成功版本，仍可读可写。
            let startup_migration = Arc::new(Mutex::new(Some(run_migration_with_backup(
                app.handle(),
                &db,
            ))));
            repair_outdated_sources(&db);
            // 设置解析失败时绝不能把默认值写回数据库——那会静默清空用户配置。
            let mut settings = match db.get_settings_checked() {
                Ok(s) => {
                    let clean = sanitize_settings(s);
                    let _ = db.save_settings(&clean);
                    clean
                }
                Err(e) => {
                    eprintln!("读取设置失败，已跳过写回以免覆盖用户配置：{e}");
                    sanitize_settings(AppSettings::default())
                }
            };
            // 仅迁移旧版 Hojo 40M 的“生动”预设，避免覆盖其它参数组合。
            if let Some(p) = settings.tts_model_params.get_mut("hojo40") {
                if (p.temperature - 0.93).abs() < 0.0001 && (p.top_p - 0.97).abs() < 0.0001 {
                    p.temperature = 0.86;
                    p.top_p = 0.95;
                }
            }
            let jar = Arc::new(Jar::default());
            let client = engine::make_http_client(jar.clone())
                .map_err(|e| format!("无法初始化 HTTP 客户端: {}", e))?;
            let guard = Arc::new(GuardState::new(jar));
            let scheduler = HostScheduler::new(Some(db.clone()));
            scheduler.apply_settings(&settings);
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
                fanqie_app: fanqie_app::Manager::new(data_dir.join("fanqie_app")),
                startup_migration,
                tz_offset_minutes: Arc::new(Mutex::new(0)),
                html_dialog: Arc::new(Mutex::new(None)),
            });
            app.manage(preview::Store::default());
            app.manage(tts::TtsState::new());
            app.manage(tts::g2pw::State::default());
            app.manage(tts::zonos::State::default());
            // 旧版本已缓存的兼容脚本仍需通过本地校验，缺失或无效时使用内置版本。
            crate::rules::shim::init_from_dir(&data_dir.join("runtime"));
            Ok(())
        })
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("bbguard")
                .invoke_handler(tauri::generate_handler![
                    guard_probe,
                    guard_login_done,
                    guard_fetch_result
                ])
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            updates::check_release,
            updates::download_release,
            list_sources,
            get_source,
            create_source,
            import_legado_source,
            has_obsolete_config,
            remove_obsolete_config,
            import_legado_backup,
            rename_source,
            fetch_source_text,
            delete_source,
            source_access,
            revoke_source_access,
            set_source_enabled,
            set_source_needs_guard,
            set_source_guard_mode,
            set_source_timeout,
            set_book_group,
            batch_change_book_source,
            preview::preview_source,
            preview::preview_catalog,
            preview::select_preview_start,
            preview::preview_local_catalog,
            preview::preview_content,
            preview::discard_preview,
            preview::confirm_source,
            export_backup,
            inspect_backup,
            lookup_word,
            export_document,
            restore_backup,
            schema_status,
            migration_outcome,
            migration_logs,
            read_migration_log,
            retry_schema_migration,
            webdav_test,
            webdav_files,
            auto_files,
            cleanup_local_backups,
            backup_tick,
            backup_on_wifi,
            backup_state,
            webdav_backup,
            webdav_restore,
            cloud_sync,
            list_guard_detectors,
            add_custom_detector,
            remove_custom_detector,
            set_site_guard_rule,
            test_source,
            cancel_source_test,
            search_books,
            cancel_search_books,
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
            open_external_url,
            get_overview,
            clear_cache,
            read_text_file,
            cache_cover,
            custom_font_import_chunk,
            custom_font_import_finish,
            custom_font_import_cancel,
            online_fonts::list_online_fonts,
            online_fonts::download_online_font,
            system_fonts::list_system_fonts,
            custom_font_read_chunk,
            delete_custom_font,
            start_source_login,
            run_source_login_action,
            source_html_dialog_result,
            source_login_info,
            source_login_state,
            check_source_delivery,
            clear_source_cookies,
            refresh_shelf,
            refresh_books,
            cancel_catalog_refresh,
            prefetch_chapters,
            stop_prefetch,
            start_bulk_cache,
            pause_bulk_cache,
            resume_bulk_cache,
            cancel_bulk_cache,
            get_cache_status,
            list_cache_jobs,
            get_scheduler_status,
            reset_scheduler_cooldown,
            tts::tts_info,
            tts::g2pw::g2pw_installed,
            tts::g2pw::g2pw_install,
            tts::g2pw::g2pw_remove,
            tts::g2pw::g2pw_analyze,
            tts::tts_model_download,
            tts::tts_model_delete,
            tts::tts_synth,
            tts::tts_normalize_zh,
            tts::zonos::zonos_server,
            tts::zonos::zonos_import,
            tts::zonos::zonos_voice_import,
            tts::zonos::voice_zip::zonos_voice_npy_import,
            tts::zonos::voice_zip::zonos_voice_zip_import,
            tts::zonos::voice_zip::zonos_voice_prompt
        ])
        .build(tauri::generate_context!())
        .expect("error while building BooBox")
        .run(|app, event| {
            // 退出时兜底：有变更就先备份（含云端），做完再退。没变更就直接走，不拖慢退出。
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_some() {
                    return;
                }
                let state = app.state::<AppState>();
                let s = state.settings();
                let cloud_enabled = !s.webdav_url.trim().is_empty();
                let local_enabled = s.local_auto_backup;
                if !local_enabled && !cloud_enabled {
                    return;
                }
                let unchanged = state
                    .db
                    .backup_state()
                    .ok()
                    .zip(state.db.change_stamp().ok())
                    .is_some_and(|(b, c)| {
                        (!local_enabled || b.last_backup_rev == c.rev)
                            && (!cloud_enabled || b.last_cloud_rev == c.rev)
                    });
                if unchanged {
                    return;
                }
                api.prevent_exit();
                static SAVING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
                if SAVING.swap(true, std::sync::atomic::Ordering::SeqCst) { return; }
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let st = handle.state::<AppState>();
                    if let Err(e) = run_auto_backup(&handle, &st, true).await {
                        eprintln!("退出自动备份失败: {e}");
                    }
                    handle.exit(0);
                });
            }
        });
}

#[cfg(test)]
mod integration_tests {
    use super::*;
    use crate::rules::engine::{run_source_test, EngineContext};
    use crate::rules::legado::convert_legado;

    #[test]
    fn html_data_url_decodes_base64_and_plain() {
        use base64::Engine;
        let html = "<html><body>设置</body></html>";
        let url = format!(
            "data:text/html;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(html.as_bytes())
        );
        assert_eq!(super::decode_html_data_url(&url).unwrap(), html);
        assert_eq!(
            super::decode_html_data_url("data:text/html,%3Cb%3Eok%3C%2Fb%3E").unwrap(),
            "<b>ok</b>"
        );
        assert!(super::decode_html_data_url("data:image/png;base64,AAAA").is_err());
        assert!(super::decode_html_data_url("javascript:alert(1)").is_err());
    }

    #[tokio::test]
    async fn login_browser_targets_follow_source_authorization() {
        use crate::rules::consent::Consent;
        // 同源静态地址不需要授权。
        let same = Consent::default();
        assert_eq!(
            script_browser_url(&same, "https://example.org", "https://example.org/login")
                .await
                .unwrap(),
            "https://example.org/login"
        );
        // 跨站或名称型书源的下一次动作按实际目标地址申请授权。
        assert!(script_browser_url(&same, "https://example.org", "https://other.example/login")
            .await
            .is_err());
        assert!(script_browser_url(&same, "光遇聚合", "https://api.example.org/user")
            .await
            .is_err());
        let allowed = Consent::simulated(true);
        assert_eq!(
            script_browser_url(&allowed, "https://example.org", "https://api.example.org/user")
                .await
                .unwrap(),
            "https://api.example.org/user"
        );
        let denied = Consent::simulated(false);
        let err = script_browser_url(&denied, "https://example.org", "https://api.example.org/user")
            .await
            .unwrap_err();
        assert!(err.contains("未获许可"), "{err}");
        // 名称型书源无法补全相对地址，也不接受内嵌凭据或非 HTTP(S) 地址。
        assert!(script_browser_url(&allowed, "光遇聚合", "/user").await.is_err());
        assert!(script_browser_url(&allowed, "https://example.org", "https://u:p@example.org/login")
            .await
            .is_err());
        assert!(script_browser_url(&allowed, "https://example.org", "javascript:alert(1)")
            .await
            .is_err());
    }

    #[test]
    fn reader_paper_theme_only_keeps_light_papers_and_migrates_legacy_night() {
        for paper in ["paper", "sepia", "green"] {
            let mut settings = AppSettings::default();
            settings.reader_theme = paper.into();
            assert_eq!(sanitize_settings(settings).reader_theme, paper);
        }
        // 旧数据只改纸色，不改用户的外观模式；深色外观下阅读器会按外观自动使用夜间配色。
        let mut legacy = AppSettings::default();
        legacy.theme = "dark".into();
        legacy.reader_theme = "night".into();
        let clean = sanitize_settings(legacy);
        assert_eq!(clean.reader_theme, "paper");
        assert_eq!(clean.theme, "dark");
    }

    #[test]
    fn detection_preserves_historical_server_rules() {
        let db = Db::open_memory().unwrap();
        let raw = serde_json::json!({"bookSourceName":"历史书源","bookSourceUrl":"https://test.invalid/",
            "ruleSearch":{"bookList":"li","name":"b@text","bookUrl":"a@href"}});
        let (mut rule, mut report) = convert_legado(&raw).unwrap();
        rule.search.list = "#saved".into();
        report.engine = "legado-rule-converter/v1".into();
        let saved = db.save_source(&rule, &report, &raw).unwrap();
        let record = current_source(&db, saved).unwrap();
        assert_eq!(record.raw, raw);
        assert_eq!(record.rule.search.list, "#saved");
        assert_eq!(record.report.engine, report.engine);
        assert_eq!(db.get_source(&rule.id).unwrap().unwrap().rule.search.list, "#saved");
    }

    #[test]
    fn same_domain_custom_source_keeps_its_own_render() {
        let db = Db::open_memory().unwrap();
        let raw = serde_json::json!({"bookSourceName":"测试","bookSourceUrl":"https://www.deqixss.com/",
            "ruleSearch":{"bookList":"li","name":"a@text","bookUrl":"a@href"},
            "ruleContent":{"content":"@css:#chapter-content@textNodes","render":{"mode":"webview","waitFor":"#chapter-content","minTextLength":20,"stableMs":2500,"timeoutMs":45000,"autoScroll":false}}});
        let (rule, mut report) = convert_legado(&raw).unwrap();
        report.engine = "boobox/v1-js2".into();
        let saved = db.save_source(&rule, &report, &raw).unwrap();
        let now = current_source(&db, saved).unwrap();
        let cfg = now.rule.content.render.as_ref().unwrap();
        assert!(!cfg.auto_scroll);
        assert_eq!(cfg.page_info, None);
        assert_eq!(now.raw, raw);
        assert_eq!(now.report.engine, legado::CONVERTER_VERSION);
        assert!(now.report.warnings.iter().all(|w| !w.contains("旧版得奇")));
        // 再次转换不回退也不会重复保存。
        let again = current_source(&db, now.clone()).unwrap();
        assert_eq!(again.updated_at, now.updated_at);
        assert!(!again.rule.content.render.as_ref().unwrap().auto_scroll);
    }

    fn old_qidian_raw() -> serde_json::Value {
        serde_json::json!({
            "bookSourceName": "起点",
            "bookSourceUrl": "https://m.qidian.com",
            "bookSourceGroup": "keep",
            "searchUrl": "/so/{{key}}.html?pageNum={{page}}",
            "ruleSearch": {"bookList": r#"//*[@class="y-list__item"]"#, "bookUrl": r"{{@@a.0@href##chapter##book}}##\/0\/##.html", "name": "@css:h2@text"},
            "ruleToc": {"chapterList": ".y-list__item@a", "chapterName": "p@text", "chapterUrl": "href"},
            "ruleContent": {"content": ".content@p@textNodes", "title": "h1@text"}
        })
    }

    #[test]
    fn legacy_adapted_qidian_record_migrates_once_and_keeps_user_edits() {
        let db = Db::open_memory().unwrap();
        let old_raw = old_qidian_raw();
        let (mut old_rule, mut report) =
            convert_legado(&rules::builtin_rules::rule_value(rules::builtin_rules::QIDIAN_RULE)).unwrap();
        old_rule.name = "我的起点".into();
        old_rule.search.name.expr = "h3.custom".into();
        old_rule.content.title.as_mut().unwrap().expr = "h1.custom".into();
        old_rule.header.insert("X-Keep".into(), "1".into());
        old_rule.timeout_ms = Some(41000);
        report.engine = "boobox/v1-js3".into();
        db.save_source(&old_rule, &report, &old_raw).unwrap();
        db.rename_source(&old_rule.id, "我的起点").unwrap();
        db.set_source_enabled(&old_rule.id, false).unwrap();

        repair_outdated_sources(&db);
        let saved = db.get_source(&old_rule.id).unwrap().unwrap();
        assert_eq!(saved.report.engine, legado::CONVERTER_VERSION);
        assert_eq!(saved.raw["ruleSearch"]["bookList"], "@css:.y-list__item > a[data-bid]");
        assert_eq!(saved.raw["ruleSearch"]["bookUrl"], "@css:a[data-bid]@data-bid##^([0-9]+)$##/book/$1/");
        assert_eq!(saved.raw["bookSourceGroup"], "keep");
        assert_eq!(saved.raw["bookSourceName"], "我的起点");
        assert_eq!(saved.rule.search.name.expr, "h3.custom");
        assert_eq!(saved.rule.content.title.as_ref().unwrap().expr, "h1.custom");
        assert_eq!(saved.rule.toc.list, ".y-list__item a[data-cid][href]");
        assert_eq!(saved.rule.header["X-Keep"], "1");
        assert_eq!(saved.rule.timeout_ms, Some(41000));
        assert!(!saved.enabled);
        assert!(saved.report.summary.iter().any(|v| v.contains("已将旧版起点内置适配迁移")));

        let once = saved.clone();
        repair_outdated_sources(&db);
        let twice = db.get_source(&old_rule.id).unwrap().unwrap();
        assert_eq!(twice.updated_at, once.updated_at);
        assert_eq!(twice.raw, once.raw);
        assert_eq!(serde_json::to_value(&twice.rule).unwrap(), serde_json::to_value(&once.rule).unwrap());
        assert_eq!(current_source(&db, twice).unwrap().updated_at, once.updated_at);
    }

    #[test]
    fn obsolete_qidian_import_only_warns_and_is_not_rewritten() {
        let db = Db::open_memory().unwrap();
        let raw = old_qidian_raw();
        let (rule, report) = convert_legado(&raw).unwrap();
        assert!(report.warnings.iter().any(|w| w.contains("旧版起点规则")));
        let baseline = convert_legado(&rules::builtin_rules::rule_value(rules::builtin_rules::QIDIAN_RULE)).unwrap().0;
        assert_ne!(rule.search.list, baseline.search.list);
        let saved = db.save_source(&rule, &report, &raw).unwrap();
        repair_outdated_sources(&db);
        let after = current_source(&db, saved).unwrap();
        assert_eq!(after.raw, raw);
        assert_eq!(after.rule.search.list, rule.search.list);
        assert!(after.report.warnings.iter().any(|w| w.contains("旧版起点规则")));
    }

    #[test]
    fn legacy_adapted_deqi_record_upgrades_post_and_paged_render_once() {
        let db = Db::open_memory().unwrap();
        let old_raw = serde_json::json!({
            "bookSourceName": "得奇",
            "bookSourceUrl": "https://www.deqixss.com",
            "loginUrl": "login.php?jumpurl=https://www.deqixss.com/",
            "searchUrl": r#"https://www.deqixss.com/modules/article/search.php,{"method":"POST","body":"searchkey={{key}}&searchtype=all"}"#,
            "ruleSearch": {"bookList": "class.bookbox", "bookUrl": "class.bookname@a@href"},
            "ruleToc": {"chapterList": "#list-chapterAll@dd@a"},
            "ruleContent": {"content": ".content@html##/scripts/chapter.js.php"}
        });
        let (old_rule, mut report) =
            convert_legado(&rules::builtin_rules::rule_value(rules::builtin_rules::DEQI_RULE)).unwrap();
        report.engine = "boobox/v1-js2".into();
        let id = old_rule.id.clone();
        db.save_source(&old_rule, &report, &old_raw).unwrap();

        repair_outdated_sources(&db);
        let saved = db.get_source(&id).unwrap().unwrap();
        assert_eq!(saved.report.engine, legado::CONVERTER_VERSION);
        assert_eq!(saved.raw["ruleSearch"]["bookList"], ".bookbox||html:has(.booktitle)");
        assert!(saved.raw["searchUrl"].as_str().unwrap().contains("action=login&searchkey={{key}}&searchtype=all"));
        assert_eq!(saved.raw["loginUrl"], "login.php?jumpurl=https://www.deqixss.com/");
        let search = &saved.rule.search;
        assert_eq!(search.method.as_deref(), Some("POST"));
        assert_eq!(search.body.as_deref(), Some("action=login&searchkey={{key}}&searchtype=all"));
        assert_eq!(search.charset.as_deref(), Some("utf-8"));
        let render = saved.rule.content.render.as_ref().unwrap();
        assert_eq!(render.wait_for, "#chapter-content");
        assert!(render.auto_scroll);
        assert_eq!(render.stable_ms, 900);
        assert_eq!(render.min_text_length, 1);
        assert_eq!(render.page_info.as_deref(), Some("h1.pt10"));
        assert!(saved.report.summary.iter().any(|v| v.contains("已将旧版得奇内置适配迁移")));

        let once = saved.clone();
        repair_outdated_sources(&db);
        let twice = db.get_source(&id).unwrap().unwrap();
        assert_eq!(twice.updated_at, once.updated_at);
        assert_eq!(twice.raw, once.raw);
    }

    #[test]
    fn legacy_washai_migration_requires_adapted_record_and_explicit_declaration() {
        let db = Db::open_memory().unwrap();
        let old_raw = serde_json::json!({
            "bookSourceName": "书海阁",
            "bookSourceUrl": "https://book.washai.net/",
            "searchUrl": "https://book.washai.net/book/bookclass.html?k={{key}}",
            "ruleSearch": {"bookList": "#bookList > article", "name": "h3 a@text", "bookUrl": "h3 a@href"},
            "ruleToc": {"chapterList": "#bookIndexList > li", "chapterName": "a@text", "chapterUrl": "a@href"},
            "ruleContent": {"content": "@CSS:.readChapterAppendBody@html", "title": "@CSS:h1@text", "render": {"mode": "webview", "waitFor": ".readChapterAppendBody", "autoScroll": true}}
        });
        // 直接导入未声明 frontGuard 的同域书源：不自动启用协议，也不改写正文规则，只给提示。
        let (fresh, fresh_report) = convert_legado(&old_raw).unwrap();
        assert!(fresh.front_guard.is_none());
        assert_eq!(fresh.content.content.expr, ".readChapterAppendBody");
        assert_eq!(fresh.content.content.attr.as_deref(), Some("html"));
        assert!(fresh.content.render.is_some());
        assert!(fresh_report.warnings.iter().any(|w| w.contains("旧版书海阁规则")));
        db.save_source(&fresh, &fresh_report, &old_raw).unwrap();
        repair_outdated_sources(&db);
        let after = db.get_source(&fresh.id).unwrap().unwrap();
        assert!(after.rule.front_guard.is_none());
        assert_eq!(after.rule.content.content.expr, ".readChapterAppendBody");
        assert_eq!(after.raw, old_raw);
        assert_eq!(after.report.engine, legado::CONVERTER_VERSION);

        // 旧版自动适配过的存量记录：升级 raw_json 写入显式 frontGuard 与对应正文规则。
        let builtin = convert_legado(&rules::builtin_rules::rule_value(rules::builtin_rules::WASHAI_RULE)).unwrap().0;
        let mut adapted = fresh.clone();
        adapted.id = crate::rules::legado::make_source_id("旧书海阁", "https://book.washai.net");
        adapted.name = "旧书海阁".into();
        adapted.front_guard = builtin.front_guard.clone();
        adapted.content = builtin.content.clone();
        let mut old_report = fresh_report.clone();
        old_report.engine = "boobox/v1-js3".into();
        db.save_source(&adapted, &old_report, &old_raw).unwrap();
        repair_outdated_sources(&db);
        let migrated = db.get_source(&adapted.id).unwrap().unwrap();
        assert_eq!(migrated.report.engine, legado::CONVERTER_VERSION);
        assert_eq!(migrated.raw["frontGuard"]["baseUrl"], "https://book.washai.net");
        assert_eq!(migrated.rule.front_guard.as_ref().unwrap().base_url, "https://book.washai.net");
        assert_eq!(migrated.rule.content.content.expr, "data.contentHtml");
        assert_eq!(migrated.rule.content.title.as_ref().unwrap().expr, "data.bookIndex.indexName");
        assert!(migrated.report.summary.iter().any(|v| v.contains("已将旧版书海阁内置适配迁移")));
        let once = migrated.clone();
        repair_outdated_sources(&db);
        let twice = db.get_source(&adapted.id).unwrap().unwrap();
        assert_eq!(twice.updated_at, once.updated_at);
        assert_eq!(twice.raw, once.raw);
    }

    #[test]
    fn explicit_washai_rule_survives_save_reload_and_reconversion() {
        let item = rules::builtin_rules::rule_value(rules::builtin_rules::WASHAI_RULE);
        let (source, report) = convert_legado(&item).expect("转换内置书海阁规则");
        let saved = Db::open_memory().unwrap();
        saved.save_source(&source, &report, &item).unwrap();
        let loaded = saved.get_source(&source.id).unwrap().unwrap();
        let config = loaded.rule.front_guard.as_ref().expect("frontGuard 应保留");
        assert_eq!(config.base_url, "https://book.washai.net");
        assert_eq!(config.chapter_api_path, "/book/queryReadPage");
        assert_eq!(loaded.rule.content.content.expr, "data.contentHtml");
        assert_eq!(loaded.raw, item);
        let (again, _) = convert_legado(&loaded.raw).unwrap();
        assert_eq!(
            serde_json::to_value(&again.front_guard).unwrap(),
            serde_json::to_value(&loaded.rule.front_guard).unwrap()
        );
    }

    #[test]
    fn upgrade_legacy_xpath_once_and_preserve_user_state() {
        let db = Db::open_memory().unwrap();
        let raw = serde_json::json!({
            "bookSourceName":"demo","bookSourceUrl":"https://example.org",
            "searchUrl":"/search/{{key}}",
            "ruleSearch":{"bookList":"//*[contains(@class, 'bookbox')]","name":"@XPath:.//a/text()","bookUrl":"@XPath:.//a/@href"}
        });
        let (mut rule,mut report) = convert_legado(&raw).unwrap();
        report.engine="boobox/v1-js1".into();
        rule.search.list=":not(*)".into();
        rule.timeout_ms=Some(39000);
        rule.header.insert("X-Custom".into(),"keep".into());
        db.save_source(&rule,&report,&raw).unwrap();
        db.set_source_enabled(&rule.id,false).unwrap();
        db.rename_source(&rule.id,"kept").unwrap();
        let mut renamed_raw = raw.clone();
        renamed_raw["bookSourceName"] = serde_json::json!("kept");
        db.update_source_test(&rule.id,false,"old").unwrap();
        repair_outdated_sources(&db);
        let saved=db.get_source(&rule.id).unwrap().unwrap();
        assert_eq!(saved.raw,renamed_raw);
        assert_eq!(saved.name,"kept");
        assert!(!saved.enabled);
        assert_eq!(saved.rule.header["X-Custom"],"keep");
        assert_eq!(saved.rule.timeout_ms,Some(39000));
        assert_eq!(saved.test_ok,None);
        assert_eq!(saved.report.engine,legado::CONVERTER_VERSION);
        assert!(saved.rule.search.list.contains("bookbox"));
        db.update_source_test(&rule.id,false,"new").unwrap();
        repair_outdated_sources(&db);
        assert_eq!(db.get_source(&rule.id).unwrap().unwrap().test_msg.as_deref(),Some("new"));
    }

    /// 自有 boobox/v1 规则必须能被导入入口识别并原样反序列化
    #[test]
    fn boobox_native_source_is_recognized() {
        let cases = [
            serde_json::json!({
                "format": "boobox/v1",
                "id": "src_c65a12ac03995888",
                "name": "书海阁（book.washai.net）",
                "url": "https://book.washai.net",
                "search": { "url": "https://book.washai.net/book/bookclass.html?k={{key}}", "list": "#bookList > article",
                    "name": {"kind": "css", "expr": "h3 a", "attr": "text"},
                    "bookUrl": {"kind": "css", "expr": "h3 a", "attr": "href"} },
                "bookInfo": {},
                "toc": { "list": "#bookIndexList > li", "name": {"kind": "css", "expr": "a", "attr": "ownText"},
                    "url": {"kind": "css", "expr": "a", "attr": "href"} },
                "content": { "content": {"kind": "json", "expr": "data.contentHtml"} },
                "frontGuard": { "baseUrl": "https://book.washai.net" },
                "needsGuard": true
            }),
            // 老自有书源可能没写 format
            serde_json::json!({
                "id": "src_old",
                "name": "老书源",
                "url": "https://example.com",
                "search": { "url": "https://example.com/s?q={{key}}", "list": "ul li",
                    "name": {"kind": "css", "expr": "a", "attr": "text"},
                    "bookUrl": {"kind": "css", "expr": "a", "attr": "href"} },
                "toc": { "list": "ul li", "name": {"kind": "css", "expr": "a", "attr": "text"},
                    "url": {"kind": "css", "expr": "a", "attr": "href"} },
                "content": { "content": {"kind": "css", "expr": "#content", "attr": "html"} }
            }),
        ];
        for item in cases {
            assert!(is_boobox_source(&item), "应识别为自有格式: {}", item);
            let source: models::BookSource =
                serde_json::from_value(item.clone()).expect("反序列化自有书源");
            assert!(!source.name.is_empty() && !source.url.is_empty());
            // 不能被误当成 Legado（Legado 转换会因为缺 bookSourceName 失败）
            assert!(convert_legado(&item).is_err());
            // 本地保存并重新加载后显式 frontGuard 配置保持不变
            let db = Db::open_memory().unwrap();
            let saved = db.save_source(&source, &ConversionReport::default(), &item).unwrap();
            let loaded = db.get_source(&source.id).unwrap().unwrap();
            assert_eq!(
                loaded.rule.front_guard.as_ref().map(|cfg| cfg.base_url.as_str()),
                source.front_guard.as_ref().map(|cfg| cfg.base_url.as_str()),
                "frontGuard 配置应在保存和重新加载后保留"
            );
            assert_eq!(saved.raw, item);
        }
    }

    #[tokio::test]
    #[ignore]
    async fn live_washai_full_chain() {
        let item = rules::builtin_rules::rule_value(rules::builtin_rules::WASHAI_RULE);
        let (source, report) = convert_legado(&item).expect("转换书源");
        assert!(source.front_guard.is_some());
        assert!(report.warnings.iter().all(|w| !w.contains("旧版书海阁")));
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

    /// Optional live check for the web Fanqie source. The source JSON contains
    /// font maps that change upstream; point BOOBOX_FANQIE_SOURCE at a saved
    /// copy. This only tests the public first-chapter path and never logs in.
    #[tokio::test]
    #[ignore]
    async fn live_fanqie_web_source_chain() {
        let path = std::env::var("BOOBOX_FANQIE_SOURCE").expect("set BOOBOX_FANQIE_SOURCE");
        let raw = std::fs::read_to_string(path).expect("read Fanqie source");
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let item = if value.is_array() { value[0].clone() } else { value };
        let (source, report) = convert_legado(&item).expect("convert Fanqie source");
        assert_eq!(
            source.login_url.as_deref(),
            Some("https://fanqienovel.com/main/writer/login")
        );
        assert!(
            report.warnings.iter().any(|w| w.contains("loginUi") || w.contains("筛选")),
            "the source's unsupported UI should be reported"
        );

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
        let result = run_source_test(&ctx, &source, "十日终焉").await;
        println!("{}", serde_json::to_string_pretty(&result).unwrap());
        assert!(result.ok, "试跑失败: {}", result.summary);
        let sample = result.chapter_sample.expect("first chapter preview");
        assert!(
            !sample.chars().any(|c| ('\u{e000}'..='\u{f8ff}').contains(&c)),
            "font map left private-use glyphs: {sample}"
        );
        assert!(!sample.contains("字体映射"));

        let locked = match engine::fetch_content(
            &ctx,
            &source,
            "https://fanqienovel.com/reader/7175147347041911356",
            "第11章",
        )
        .await
        {
            Err(error) => error,
            Ok(_) => panic!("locked chapter unexpectedly returned content"),
        };
        assert!(locked.starts_with(engine::WEB_PREVIEW_PREFIX));
    }

    /// 篱笆好文学全链路：POST 搜索 → 详情 → 目录（分页）→ 正文（分页拼接）。
    /// 首次访问会被 302 到 /challenge.php 做指纹验证；本测试直接带上已签发的
    /// client_fingerprint Cookie，验证规则本身是否正确（验证链路另由检测器 + 守卫窗口覆盖）。
    #[tokio::test]
    #[ignore]
    async fn live_libahao_full_chain() {
        let raw = std::fs::read_to_string(r"D:\work\legado-bs-maker\sources\m.libahao22.com.json")
            .expect("读取篱笆好书源");
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let item = if value.is_array() { value[0].clone() } else { value };
        let (mut source, report) = convert_legado(&item).expect("转换书源");
        println!("=== 转换报告 warnings ===\n{}", report.warnings.join("\n"));
        // 确认 POST 搜索与正文分页规则被正确转换
        assert_eq!(source.search.method.as_deref(), Some("POST"), "搜索应为 POST");
        assert!(source.search.body.is_some(), "搜索应带 body 模板");
        assert!(source.content.next_url.is_some(), "正文应支持分页");

        // 预先签发一个放行 Cookie（服务端不校验指纹内容，任意 hash 均可）
        let jar = Arc::new(Jar::default());
        let client = engine::make_http_client(jar.clone()).unwrap();
        let verify = client
            .post("https://m.libahao22.com/challenge.php?redirect=https%3A%2F%2Fm.libahao22.com%2F")
            .header("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
            .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
            .body("action=verify&fingerprint_hash=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef&fingerprint_version=2.0&fingerprint_entropy=3.7000")
            .send()
            .await
            .expect("提交指纹");
        println!("指纹提交状态: {}", verify.status());
        assert!(verify.status().is_success(), "指纹提交失败");

        let guard = GuardState::new(jar);
        let settings = AppSettings::default();
        let sched = HostScheduler::new(None);
        let ctx = EngineContext {
            client: &client,
            guard: &guard,
            settings: &settings,
            scheduler: &sched,
        };
        let result = run_source_test(&ctx, &source, "斗罗").await;
        println!("{}", serde_json::to_string_pretty(&result).unwrap());
        assert!(result.ok, "试跑失败: {}", result.summary);
    }

    #[test]
    fn successful_upload_acknowledges_exact_snapshot_and_never_lowers_seen() {
        let mut state = db::BackupState::default();
        let uploaded = db::ChangeStamp { rev: 7, updated_at: 5_000 };
        acknowledge_cloud_upload(&mut state, uploaded, 9_000);
        assert_eq!(state.last_cloud_backup_at, 9_000);
        assert_eq!(state.last_cloud_rev, 7);
        assert_eq!(state.last_cloud_seen_at, 5_000);
        assert!(uploaded.updated_at <= state.last_cloud_seen_at, "自己的探针戳必须立刻短路");

        acknowledge_cloud_upload(&mut state, db::ChangeStamp { rev: 8, updated_at: 4_500 }, 10_000);
        assert_eq!(state.last_cloud_seen_at, 5_000, "已处理的更大戳不能被旧上传倒退");
    }

    #[test]
    fn manual_upload_destination_matching_ignores_slashes_and_whitespace_only() {
        assert_eq!(
            normalized_cloud_destination(" https://dav.example.com/dav/ ", " alice ", " /boobox/ "),
            normalized_cloud_destination("https://dav.example.com/dav", "alice", "boobox"),
        );
        assert_ne!(
            normalized_cloud_destination("https://dav.example.com/dav", "alice", "boobox"),
            normalized_cloud_destination("https://dav.example.com/dav", "bob", "boobox"),
        );
        assert_ne!(
            normalized_cloud_destination("https://dav.example.com/dav", "alice", "boobox"),
            normalized_cloud_destination("https://dav.example.com/dav", "alice", "other"),
        );
    }
}
