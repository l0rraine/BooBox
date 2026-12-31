//! 站点守卫：书源登录窗口 + Cloudflare 验证（自动放行并缓存 cf_clearance）。
//!
//! 桌面端：打开独立的 `bb-guard` WebviewWindow 让用户在真实浏览器内核里完成登录 / 通过
//! Cloudflare 验证，轮询该 webview 的 Cookie（含 HttpOnly），采集后持久化到书源规则里；
//! 后续由 reqwest 引擎以相同的 User-Agent + Cookie 直接请求，不再重复验证。
//! Android 端 Tauri 不支持多窗口，改为把主 webview 临时导航到登录 / 验证页，完成后自动导航回应用。

use crate::models::{BookSource, SavedCookie};
use reqwest::cookie::{CookieStore, Jar};
use reqwest::header::HeaderMap;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use url::Url;

/// 引擎返回的 Cloudflare 挑战错误前缀：`bb-cf::<host>|<url>`
pub const CF_ERR_PREFIX: &str = "bb-cf::";

/// 引擎返回的通用站点验证错误前缀：`bb-guard::<host>|<url>|<检测器>：<理由>`
pub const GUARD_ERR_PREFIX: &str = "bb-guard::";

/// 守卫窗口 label（桌面端）
pub const GUARD_LABEL: &str = "bb-guard";

/// 浏览器数据通道窗口 label（桌面端；用于复现浏览器 TLS/JS 环境抓取被 Bot 防护拦截的页面）
pub const FETCH_LABEL: &str = "bb-fetch";

/// 运行时状态：最近一次探针上报 + 串行化锁
pub struct GuardRuntime {
    /// 守卫窗口内注入脚本上报的信息（标题、是否 Cloudflare 挑战页、Turnstile iframe 位置）
    pub probe: Mutex<Option<Value>>,
    /// 浏览器数据通道 fetch 结果（插件命令 guard_fetch_result 写入）
    pub fetch_result: Mutex<Option<Value>>,
    pub verification_wait: Mutex<Option<(u64, bool)>>,
    /// Android login banner button: the page explicitly asked us to collect
    /// cookies now instead of waiting for the user to press Back.
    pub login_done: AtomicBool,
    /// 同一时间只允许一个登录 / 验证 / 数据抓取流程
    pub lock: tokio::sync::Mutex<()>,
}

impl GuardRuntime {
    pub fn new() -> Self {
        Self {
            probe: Mutex::new(None),
            fetch_result: Mutex::new(None),
            verification_wait: Mutex::new(None),
            login_done: AtomicBool::new(false),
            lock: tokio::sync::Mutex::new(()),
        }
    }
}

struct BrowserBridge {
    app: AppHandle,
    rt: Arc<GuardRuntime>,
}

static BROWSER_BRIDGE: OnceLock<BrowserBridge> = OnceLock::new();

/// 由 setup 注入 AppHandle 与 GuardRuntime，供引擎在 HTTP 指纹被拦截时走浏览器数据通道。
pub fn install_bridge(app: AppHandle, rt: Arc<GuardRuntime>) {
    let _ = BROWSER_BRIDGE.set(BrowserBridge { app, rt });
}

#[derive(Clone, Debug)]
pub struct BrowserFetchOutcome {
    pub status: u16,
    pub final_url: String,
    pub text: String,
    pub server: String,
}

pub(super) async fn render_chapter(
    url: &str,
    script: &str,
    timeout: u64,
) -> Result<BrowserFetchOutcome, String> {
    let b = bridge().ok_or("当前环境缺少 WebView 正文渲染能力")?;
    #[cfg(not(desktop))]
    let _serial = b.rt.lock.lock().await;
    #[cfg(desktop)]
    return super::render::desktop(&b.app, url, script, timeout).await;
    #[cfg(target_os = "android")]
    return android_request(b, url, script, timeout, true).await;
    #[cfg(all(not(desktop), not(target_os = "android")))]
    Err("当前平台暂不支持动态正文".into())
}

fn bridge() -> Option<&'static BrowserBridge> {
    BROWSER_BRIDGE.get()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GuardKind {
    Login,
    Cloudflare,
    /// 通用站点验证（自建滑块 / 第三方验证码等），成功判据不依赖 cf_clearance
    Site,
}

impl GuardKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            GuardKind::Login => "login",
            GuardKind::Cloudflare => "cloudflare",
            GuardKind::Site => "site",
        }
    }
}

#[derive(Clone, Debug)]
pub struct GuardOutcome {
    pub kind: GuardKind,
    pub host: String,
    pub cookies: Vec<SavedCookie>,
    /// 验证窗口实际使用的 User-Agent（cf_clearance 与 UA 绑定，后续引擎请求需用同一个 UA）
    pub user_agent: String,
    pub message: String,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn host_of(url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_default()
}

/// Cookie 域名匹配：cookie.domain 可能为空（按 host 处理）、为 host 本身，或为 `.example.com`
pub fn domain_matches(cookie_domain: &str, host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let d = cookie_domain.trim().trim_start_matches('.').to_ascii_lowercase();
    if d.is_empty() {
        return true;
    }
    host == d || host.ends_with(&format!(".{}", d))
}

pub(crate) fn normalized_cookie_path(path: Option<&str>) -> &str {
    path.map(str::trim)
        .filter(|path| path.starts_with('/'))
        .unwrap_or("/")
}

fn cookie_path_matches(path: Option<&str>, request_path: &str) -> bool {
    let cookie_path = normalized_cookie_path(path);
    request_path == cookie_path
        || (request_path.starts_with(cookie_path)
            && (cookie_path.ends_with('/')
                || request_path.as_bytes().get(cookie_path.len()) == Some(&b'/')))
}

fn push_pair(pairs: &mut Vec<(String, String)>, name: &str, value: &str) {
    let name = name.trim();
    if name.is_empty() {
        return;
    }
    if let Some(existing) = pairs.iter_mut().find(|(n, _)| n.eq_ignore_ascii_case(name)) {
        existing.1 = value.trim().to_string();
    } else {
        pairs.push((name.to_string(), value.trim().to_string()));
    }
}

/// 组装要发送的 Cookie 请求头：书源 header 里的 Cookie < jar 中会话 Cookie < 持久化 Cookie（优先级最高）。
pub fn cookie_header_for(jar: &Jar, source: &BookSource, url: &Url) -> String {
    cookie_header_with(jar, source, url, &source.header)
}

pub(super) fn cookie_header_with(
    jar: &Jar, source: &BookSource, url: &Url, headers: &BTreeMap<String, String>,
) -> String {
    if url.scheme() != "https" { return String::new(); }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let mut pairs: Vec<(String, String)> = Vec::new();
    // 1) 未带域名的 Cookie 仅能发回书源 HTTPS 原站。
    let same_site = Url::parse(&source.url)
        .is_ok_and(|u| u.scheme() == "https" && u.origin() == url.origin());
    if let Some((_, raw)) = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("cookie"))
        .filter(|_| same_site)
    {
        for part in raw.split(';') {
            if let Some((n, v)) = part.trim().split_once('=') {
                push_pair(&mut pairs, n, v);
            }
        }
    }
    // 2) 内存 Jar 中的会话 Cookie（服务器 Set-Cookie 写入的）
    if let Some(header) = jar.cookies(url) {
        if let Ok(raw) = header.to_str() {
            for part in raw.split(';') {
                if let Some((n, v)) = part.trim().split_once('=') {
                    push_pair(&mut pairs, n, v);
                }
            }
        }
    }
    // 3) 持久化的 Cookie（登录 / Cloudflare 采集）
    for c in &source.cookies {
        if c.name.is_empty() {
            continue;
        }
        if domain_matches(&c.domain, &host) && cookie_path_matches(c.path.as_deref(), url.path()) {
            push_pair(&mut pairs, &c.name, &c.value);
        }
    }
    pairs
        .iter()
        .map(|(n, v)| format!("{}={}", n, v))
        .collect::<Vec<_>>()
        .join("; ")
}

/// 把验证/登录窗口采集的 Cookie 写入共享 Jar，使同一操作内的后续引擎请求立即带上新 Cookie。
pub fn jar_store_cookies(jar: &Jar, url: &str, cookies: &[SavedCookie]) {
    let Ok(target) = Url::parse(url) else { return };
    for c in cookies {
        let name = c.name.trim();
        if name.is_empty() {
            continue;
        }
        let mut line = format!("{name}={}", c.value);
        let path = c
            .path
            .as_deref()
            .map(str::trim)
            .filter(|p| p.starts_with('/'))
            .unwrap_or("/");
        line.push_str(&format!("; Path={path}"));
        let domain = c.domain.trim();
        if !domain.is_empty() {
            line.push_str(&format!("; Domain={domain}"));
        }
        jar.add_cookie_str(&line, &target);
    }
}

/// 判断响应是否为 Cloudflare 人机验证（managed challenge / JS challenge / 拦截页）。
pub fn is_cloudflare_challenge(status: u16, headers: &HeaderMap, body: &str) -> bool {
    let header_str = |name: &str| -> String {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase()
    };
    if header_str("cf-mitigated").contains("challenge") {
        return true;
    }
    let server_cf = header_str("server").contains("cloudflare");
    if !server_cf {
        return false;
    }
    // 正常 200 页面也会被 Cloudflare 注入 challenge-platform / challenges.cloudflare.com 脚本，
    // 因此只有 403/429/503 才用脚本特征判定；200 响应必须出现明确的拦截提示文案。
    let interstitial = [
        "Just a moment",
        "请稍候",
        "Checking your browser",
        "Attention Required",
        "正在进行安全验证",
        "Verify you are human",
        "Enable JavaScript and cookies",
    ]
    .iter()
    .any(|m| body.contains(m));
    if status == 200 {
        if interstitial && body.len() <= 30_000 {
            return true;
        }
        // 部分站点（如 69shuba）在 Cloudflare 之后还有自建 Turnstile 门禁页：
        // HTTP 200 返回整站外壳 + 中央 Turnstile 挂件（turnstile.render），验证后 POST /verify.php 写入 Cookie 并刷新。
        let lower = body.to_ascii_lowercase();
        let turnstile_gate = lower.contains("challenges.cloudflare.com/turnstile")
            && (body.contains("verify.php")
                || lower.contains("onloadturnstilecallback")
                || lower.contains("turnstile.render"));
        return turnstile_gate && body.len() <= 30_000;
    }
    let strong = [
        "challenges.cloudflare.com",
        "cf-chl",
        "__cf_chl",
        "challenge-platform",
        "cf-turnstile",
    ]
    .iter()
    .any(|m| body.contains(m));
    if strong {
        return true;
    }
    let weak = [
        "Just a moment",
        "请稍候",
        "Checking your browser",
        "Attention Required",
        "正在进行安全验证",
        "Verify you are human",
    ]
    .iter()
    .any(|m| body.contains(m));
    weak && matches!(status, 403 | 429 | 503)
        || server_cf
            && matches!(status, 403 | 429 | 503)
            && {
                // 部分开启 Bot 防护的站点（如 69shuba）对非浏览器内核请求不会返回完整挑战页，
                // 而是由 Cloudflare 边缘直接返回一个很短的 403（例如 "page not found"）。
                // 这种响应必须同样交给验证窗口，否则 Android/HTTP 引擎只会报普通 403。
                let body_trim = body.trim();
                let lower_body = body_trim.to_ascii_lowercase();
                (body_trim.len() <= 64
                    && (lower_body == "page not found"
                        || lower_body == "access denied"
                        || lower_body.contains("error 1020")
                        || lower_body.contains("blocked")))
                    || body_trim.len() <= 64 && body_trim.is_empty()
            }
}

pub fn cf_error(url: &str) -> String {
    format!("{}{}|{}", CF_ERR_PREFIX, host_of(url), url)
}

/// 通用站点验证错误：带上命中的检测器与理由，供上层决定是否弹出验证窗口。
pub fn guard_error(url: &str, verdict: &crate::rules::verify::Verdict) -> String {
    format!(
        "{}{}|{}|{}：{}",
        GUARD_ERR_PREFIX,
        host_of(url),
        url,
        verdict.detector_name,
        verdict.reason
    )
}

/// 解析通用站点验证错误，返回（host, url, 检测器与理由）。
pub fn parse_guard_error(err: &str) -> Option<(String, String, String)> {
    let rest = err.strip_prefix(GUARD_ERR_PREFIX)?;
    let mut parts = rest.splitn(3, '|');
    let host = parts.next()?.to_string();
    let url = parts.next()?.to_string();
    let detail = parts.next().unwrap_or("站点人机验证").to_string();
    Some((host, url, detail))
}

pub fn parse_cf_error(err: &str) -> Option<(String, String)> {
    let rest = err.strip_prefix(CF_ERR_PREFIX)?;
    let (host, url) = rest.split_once('|')?;
    Some((host.to_string(), url.to_string()))
}

/// 统一入口：先按通用验证标记解析，再按 Cloudflare 标记解析。
/// 返回（host, url, 说明）。
pub fn parse_site_error(err: &str) -> Option<(String, String, String)> {
    if let Some((host, url, detail)) = parse_guard_error(err) {
        return Some((host, url, detail));
    }
    parse_cf_error(err).map(|(host, url)| (host, url, "Cloudflare 人机验证".to_string()))
}

pub fn has_cf_clearance(cookies: &[SavedCookie]) -> bool {
    cookies.iter().any(|c| c.name == "cf_clearance" && !c.value.is_empty())
}

fn cf_clearance_values(cookies: &[SavedCookie]) -> Vec<String> {
    cookies
        .iter()
        .filter(|c| c.name == "cf_clearance" && !c.value.is_empty())
        .map(|c| c.value.clone())
        .collect()
}

/// Cookie 指纹（name=value），用于判断验证前后 Cookie 集合是否发生变化。
fn cookie_fingerprints(cookies: &[SavedCookie]) -> Vec<String> {
    cookies
        .iter()
        .filter(|c| !c.name.is_empty() && !c.value.is_empty())
        .map(|c| format!("{}={}", c.name, c.value))
        .collect()
}

/// 是否有 Cookie 相对基线新增或取值变化。
fn has_new_cookies(cookies: &[SavedCookie], baseline: &[String]) -> bool {
    cookie_fingerprints(cookies)
        .iter()
        .any(|fp| !baseline.contains(fp))
}

/// 是否拿到了一个“新”的 cf_clearance（与打开验证窗口前的基线不同），避免把共享 WebView
/// Cookie 存储里的旧放行 Cookie 当成刚刚验证成功。
fn has_fresh_cf_clearance(cookies: &[SavedCookie], baseline: &[String]) -> bool {
    let now_values = cf_clearance_values(cookies);
    if now_values.is_empty() {
        return false;
    }
    baseline.is_empty() || now_values.iter().any(|v| !baseline.contains(v))
}

fn same_site_host(a: &str, b: &str) -> bool {
    let a = a.trim().trim_start_matches('.').to_ascii_lowercase();
    let b = b.trim().trim_start_matches('.').to_ascii_lowercase();
    if a.is_empty() || b.is_empty() {
        return false;
    }
    a == b || a.ends_with(&format!(".{}", b)) || b.ends_with(&format!(".{}", a))
}

/// 验证窗口探针是否已经落到目标站点的非挑战页面。
fn probe_landed(probe: &Option<Value>, host: &str) -> bool {
    let Some(p) = probe else { return false };
    let href = p.get("href").and_then(|v| v.as_str()).unwrap_or("").trim();
    if href.is_empty() {
        return false;
    }
    let challenge = p.get("challenge").and_then(|v| v.as_bool()).unwrap_or(true);
    if challenge {
        return false;
    }
    same_site_host(&host_of(href), host)
}

fn emit_status(app: &AppHandle, phase: &str, kind: GuardKind, host: &str, message: &str) {
    let _ = app.emit(
        "guard-status",
        json!({
            "phase": phase,
            "kind": kind.as_str(),
            "host": host,
            "message": message,
        }),
    );
}

fn probe_ua(probe: &Option<Value>) -> String {
    probe
        .as_ref()
        .and_then(|v| v.get("ua"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

/// 在主 webview（应用页面）里读取它的 navigator.userAgent 并写入探针。
/// 登录 / 验证窗口沿用同一个 WebView2 环境（默认 UA），因此这就是验证窗口与后续请求要用的 UA。
async fn capture_main_ua(app: &AppHandle, rt: &GuardRuntime) -> String {
    if let Some(main) = app.get_webview_window("main") {
        let view: &tauri::Webview = main.as_ref();
        let _ = view.eval(
            "try{window.__TAURI_INTERNALS__.invoke('plugin:bbguard|guard_probe',{payload:{ua:navigator.userAgent,ts:Date.now()}}).catch(function(){})}catch(e){}",
        );
        for _ in 0..12 {
            tokio::time::sleep(Duration::from_millis(70)).await;
            let ua = rt.probe.lock().ok().and_then(|p| {
                let u = probe_ua(&p);
                if u.is_empty() { None } else { Some(u) }
            });
            if let Some(ua) = ua {
                return ua;
            }
        }
    }
    String::new()
}

fn snapshot_from_cookies(
    list: &[tauri::webview::Cookie<'static>],
    host: &str,
    kind: GuardKind,
) -> Vec<SavedCookie> {
    let now = now_ms();
    list.iter()
        .filter(|c| !c.name().is_empty())
        .map(|c| {
            let domain = c
                .domain()
                .map(|d| d.trim().to_string())
                .filter(|d| !d.is_empty())
                .unwrap_or_else(|| host.to_string());
            SavedCookie {
                name: c.name().to_string(),
                value: c.value().to_string(),
                domain,
                path: c.path().map(str::to_string),
                origin: kind.as_str().to_string(),
                saved_at: now,
            }
        })
        .collect()
}

fn merge_cookie_snapshot(target: &mut Vec<SavedCookie>, incoming: impl IntoIterator<Item = SavedCookie>) {
    for cookie in incoming {
        let existing = target.iter_mut().find(|old| {
            old.domain.eq_ignore_ascii_case(&cookie.domain)
                && old.name.eq_ignore_ascii_case(&cookie.name)
                && normalized_cookie_path(old.path.as_deref())
                    == normalized_cookie_path(cookie.path.as_deref())
        });
        if let Some(existing) = existing {
            *existing = cookie;
        } else {
            target.push(cookie);
        }
    }
}

fn snapshot_site_cookies(
    view: &tauri::Webview,
    host: &str,
    url: &Url,
    kind: GuardKind,
) -> Vec<SavedCookie> {
    #[cfg(desktop)]
    {
        if kind == GuardKind::Login {
            // Login may finish on a different path or subdomain than the URL we
            // opened. cookies_for_url(login_url) misses path-scoped cookies that
            // the reader would use, so desktop reads the shared store and keeps
            // every cookie belonging to this site.
            if let Ok(list) = view.cookies() {
                let mut all = snapshot_from_cookies(&list, host, kind);
                all.retain(|cookie| domain_matches(&cookie.domain, host));
                if !all.is_empty() {
                    return all;
                }
            }
        }
    }
    // Android's all-cookie API is unsupported. Collect the cookies visible to
    // the current URL; the guard loop accumulates what it sees after redirects.
    view.cookies_for_url(url.clone())
        .ok()
        .map(|list| snapshot_from_cookies(&list, host, kind))
        .unwrap_or_default()
        .into_iter()
        .filter(|cookie| domain_matches(&cookie.domain, host))
        .collect()
}

/// 注入到守卫窗口的探针脚本（document start）：上报页面标题、是否处于验证页、Turnstile iframe 位置。
const PROBE_SCRIPT: &str = r#"
(function () {
  try {
    if (window.top !== window) return;
    var send = function (payload) {
      try {
        if (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke) {
          window.__TAURI_INTERNALS__.invoke('plugin:bbguard|guard_probe', { payload: payload }).catch(function () {});
        }
      } catch (e) {}
    };
    var last = '';
    setInterval(function () {
      try {
        var title = document.title || '';
        var html = document.documentElement ? document.documentElement.innerHTML : '';
        var low = html.toLowerCase();
        var challenge = title.toLowerCase().indexOf('just a moment') >= 0
          || title.indexOf('请稍候') >= 0
          || title.indexOf('稍等') >= 0
          || low.indexOf('challenges.cloudflare.com') >= 0
          || low.indexOf('cf-chl') >= 0
          || low.indexOf('challenge-platform') >= 0
          || low.indexOf('cf-turnstile') >= 0
          || low.indexOf('captcha') >= 0
          || html.indexOf('人机验证') >= 0
          || html.indexOf('安全验证') >= 0
          || html.indexOf('滑动验证') >= 0
          || html.indexOf('滑块验证') >= 0
          || html.indexOf('请完成验证') >= 0;
        var rect = null;
        var ifr = document.querySelector('iframe[src*="challenges.cloudflare.com"]');
        if (ifr) {
          var r = ifr.getBoundingClientRect();
          if (r.width > 50 && r.height > 20) {
            rect = { x: r.left, y: r.top, w: r.width, h: r.height };
          }
        }
        var payload = { title: title, challenge: challenge, rect: rect, href: location.href, ua: navigator.userAgent || '', ts: Date.now() };
        var key = JSON.stringify(payload);
        if (key !== last) {
          last = key;
          send(payload);
        }
      } catch (e) {}
    }, 600);
  } catch (e) {}
})();
"#;

/// Login-only page helper. The site's viewport is locked to `user-scalable=0`,
/// so on narrow windows give the login form a way to fit and zoom. It also
/// focuses the first visible input on desktop. Deliberately does not poll the
/// DOM: the old probe continuously serialized the whole page and could stall
/// the slider verification.
const LOGIN_PAGE_SCRIPT: &str = r##"
(function () {
  try {
    if (window.top !== window) return;
    if (window.__bbLoginPageReady) return;
    window.__bbLoginPageReady = true;
    var zoom = 1;
    var label = null;
    var booted = false;

    function applyZoom(value) {
      if (!document.body) return;
      zoom = Math.max(0.25, Math.min(2.5, Math.round(value * 100) / 100));
      document.body.style.zoom = String(zoom);
      if (label) label.textContent = Math.round(zoom * 100) + '%';
    }

    function fitToWidth() {
      var body = document.body;
      if (!body) return;
      var previous = body.style.zoom;
      body.style.zoom = '1';
      var width = Math.max(document.documentElement.scrollWidth || 0, body.scrollWidth || 0, 1);
      // Fanqie's login card has a fixed 428px width inside an overflow-hidden
      // page: document.scrollWidth stays at the viewport width on phones even
      // though the card is clipped. Measure the visible form itself too.
      var forms = document.querySelectorAll('form');
      for (var i = 0; i < forms.length; i++) {
        var rect = forms[i].getBoundingClientRect();
        if (rect.width > width && rect.height > 0) width = rect.width;
      }
      var viewport = document.documentElement.clientWidth || window.innerWidth || 1;
      body.style.zoom = previous;
      applyZoom(width > viewport + 1 ? viewport / width : 1);
    }

    function makeButton(root, text, title, handler) {
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = text;
      button.title = title;
      button.setAttribute('aria-label', title);
      button.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        handler();
      });
      root.appendChild(button);
    }

    function addControls() {
      if (document.getElementById('bb-login-zoom-root')) return;
      var host = document.createElement('div');
      host.id = 'bb-login-zoom-root';
      host.style.cssText = 'display:block!important;visibility:visible!important;opacity:1!important;pointer-events:auto!important;position:fixed;right:10px;bottom:calc(120px + env(safe-area-inset-bottom,0px));z-index:2147483647;';
      var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
      var style = document.createElement('style');
      style.textContent = '.wrap{display:flex;align-items:center;gap:2px;background:rgba(17,17,20,.92);color:#fff;border-radius:12px;padding:3px;box-shadow:0 4px 18px rgba(0,0,0,.28);font:600 12px system-ui,-apple-system,sans-serif;user-select:none}.wrap button{appearance:none;border:0;background:transparent;color:#fff;min-width:34px;height:34px;border-radius:9px;padding:0 8px;font:600 16px/1 system-ui;cursor:pointer}.wrap button:active{background:rgba(255,255,255,.18)}.pct{min-width:44px;text-align:center;font:600 12px system-ui;font-variant-numeric:tabular-nums}';
      root.appendChild(style);
      var wrap = document.createElement('div');
      wrap.className = 'wrap';
      makeButton(wrap, '−', '缩小', function () { applyZoom(zoom - 0.1); });
      label = document.createElement('span');
      label.className = 'pct';
      label.textContent = '100%';
      wrap.appendChild(label);
      makeButton(wrap, '＋', '放大', function () { applyZoom(zoom + 0.1); });
      makeButton(wrap, '适宽', '缩至屏幕宽度', fitToWidth);
      root.appendChild(wrap);
      (document.documentElement || document.body).appendChild(host);
    }

    function focusLogin() {
      if (/Android|Mobi/i.test(navigator.userAgent || '')) return;
      var inputs = document.querySelectorAll('input');
      for (var i = 0; i < inputs.length; i++) {
        var input = inputs[i];
        var type = (input.type || 'text').toLowerCase();
        if (type === 'hidden' || type === 'checkbox' || type === 'radio' || input.disabled) continue;
        var rect = input.getBoundingClientRect();
        if (rect.width < 24 || rect.height < 12) continue;
        try { input.focus({ preventScroll: false }); } catch (e) { try { input.focus(); } catch (_) {} }
        return;
      }
    }

    function boot() {
      if (booted || !document.body) return;
      booted = true;
      var viewport = document.querySelector('meta[name="viewport"]');
      if (viewport) viewport.setAttribute('content', 'width=device-width,initial-scale=1,minimum-scale=0.5,maximum-scale=5,user-scalable=yes');
      addControls();
      fitToWidth();
      setTimeout(focusLogin, 250);
      setTimeout(focusLogin, 900);
    }

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
      setTimeout(boot, 120);
    } else {
      document.addEventListener('DOMContentLoaded', function () { setTimeout(boot, 120); }, { once: true });
    }
    setTimeout(boot, 2000);
  } catch (e) {}
})();
"##;

/// 从探针数据中计算 Turnstile 复选框的点击位置（CSS 像素，相对页面左上角）。
/// 只在识别到标准尺寸的 Turnstile 挂件（约 300x65）时返回坐标，避免误点。
pub fn auto_click_point(probe: &Value) -> Option<(f64, f64)> {
    if !probe.get("challenge").and_then(|v| v.as_bool()).unwrap_or(false) {
        return None;
    }
    let rect = probe.get("rect")?;
    let x = rect.get("x")?.as_f64()?;
    let y = rect.get("y")?.as_f64()?;
    let w = rect.get("w")?.as_f64()?;
    let h = rect.get("h")?.as_f64()?;
    if !(180.0..=420.0).contains(&w) || !(45.0..=110.0).contains(&h) {
        return None;
    }
    // 标准挂件里复选框位于左侧约 30px 处、垂直居中
    Some((x + 30.0, y + h / 2.0))
}

#[cfg(windows)]
fn click_screen(x: i32, y: i32) -> Result<(), String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        MOUSEEVENTF_MOVE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    unsafe {
        let sw = GetSystemMetrics(SM_CXSCREEN).max(1) as f64;
        let sh = GetSystemMetrics(SM_CYSCREEN).max(1) as f64;
        let nx = ((x as f64) * 65535.0 / sw).round() as i32;
        let ny = ((y as f64) * 65535.0 / sh).round() as i32;
        let mut inputs: [INPUT; 3] = std::mem::zeroed();
        let flags = [
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE,
            MOUSEEVENTF_LEFTDOWN,
            MOUSEEVENTF_LEFTUP,
        ];
        for (i, f) in flags.iter().enumerate() {
            inputs[i].r#type = INPUT_MOUSE;
            inputs[i].Anonymous.mi = windows_sys::Win32::UI::Input::KeyboardAndMouse::MOUSEINPUT {
                dx: nx,
                dy: ny,
                mouseData: 0,
                dwFlags: *f,
                time: 0,
                dwExtraInfo: 0,
            };
        }
        let sent = SendInput(3, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32);
        if sent == 0 {
            return Err("SendInput 失败".into());
        }
    }
    Ok(())
}

/// 在守卫窗口的客户区内按 CSS 像素坐标模拟一次真实鼠标左键点击（仅 Windows）。
#[cfg(windows)]
fn click_client_point(win: &tauri::WebviewWindow, css_x: f64, css_y: f64) -> Result<(), String> {
    let origin = win.inner_position().map_err(|e| format!("取得窗口位置失败: {}", e))?;
    let scale = win.scale_factor().unwrap_or(1.0);
    let sx = origin.x as f64 + css_x * scale;
    let sy = origin.y as f64 + css_y * scale;
    click_screen(sx.round() as i32, sy.round() as i32)
}

#[cfg(desktop)]
pub async fn run_guard(
    app: &AppHandle,
    rt: &GuardRuntime,
    url: &str,
    kind: GuardKind,
    _ua_hint: &str,
) -> Result<GuardOutcome, String> {
    use tauri::WebviewUrl;

    let _permit = rt.lock.lock().await;
    let host = host_of(url);
    // 关闭可能残留的旧守卫窗口
    if let Some(old) = app.get_webview_window(GUARD_LABEL) {
        let _ = old.close();
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    if let Ok(mut p) = rt.probe.lock() {
        *p = None;
    }
    let parsed = Url::parse(url).map_err(|e| format!("无效的地址：{}", e))?;
    // 打开验证窗口前先记录共享 WebView Cookie 存储里已有的 Cookie 快照，
    // 后续必须看到“新值”或页面探针确实落到了非验证页，才算验证通过。
    let baseline: Vec<SavedCookie> = app
        .get_webview_window("main")
        .and_then(|main| {
            let wv: &tauri::Webview = main.as_ref();
            wv.cookies_for_url(parsed.clone())
                .ok()
                .map(|list| snapshot_from_cookies(&list, &host, kind))
        })
        .unwrap_or_default();
    let baseline_cf = cf_clearance_values(&baseline);
    let baseline_fp = cookie_fingerprints(&baseline);
    let title = match kind {
        GuardKind::Login => format!("登录 - {}（完成登录后关闭本窗口即可）", host),
        GuardKind::Cloudflare => format!("Cloudflare 验证 - {}（通过后自动关闭）", host),
        GuardKind::Site => format!("站点验证 - {}（完成验证后自动关闭）", host),
    };
    // 注意：不能用 .user_agent() 给守卫窗口单独设 UA —— WebView2 不允许同一用户数据目录下
    // 用不同的环境选项创建第二个环境（会报 0x8007139F）。守卫窗口沿用主窗口的
    // WebView2 环境（同一份默认 UA）与同一份浏览器参数，渲染进程复用后 Cookie 也落在同一存储里。
    let page_script = if kind == GuardKind::Login { LOGIN_PAGE_SCRIPT } else { PROBE_SCRIPT };
    let mut builder = tauri::WebviewWindowBuilder::new(app, GUARD_LABEL, WebviewUrl::External(parsed.clone()))
        .title(&title)
        .inner_size(560.0, 800.0)
        .center()
        .initialization_script(page_script);
    if kind == GuardKind::Login {
        // Desktop WebView2 supports browser-level zoom for the login page.
        let app_for_popup = app.clone();
        builder = builder.zoom_hotkeys_enabled(true).on_new_window(move |url, _| {
            // Tauri's desktop window does not manage a script-opened popup for
            // this short-lived guard. Keep a verification/login popup in the
            // same WebView so its page remains observable and interactive.
            if matches!(url.scheme(), "http" | "https") {
                if let Some(win) = app_for_popup.get_webview_window(GUARD_LABEL) {
                    let _ = win.navigate(url);
                }
            }
            tauri::webview::NewWindowResponse::Deny
        });
    }
    #[cfg(windows)]
    {
        let main_args = app
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == "main")
            .and_then(|w| w.additional_browser_args.clone());
        if let Some(args) = main_args {
            builder = builder.additional_browser_args(&args);
        }
    }
    let _win = builder
        .build()
        .map_err(|e| format!("无法打开验证窗口：{}", e))?;
    emit_status(app, "opening", kind, &host, &title);
    // 读取主 webview 的 UA（与守卫窗口同一 WebView2 环境，UA 相同），记为后续请求的 UA
    let mut guard_ua = capture_main_ua(app, rt).await;

    let timeout = match kind {
        GuardKind::Login => Duration::from_secs(600),
        GuardKind::Cloudflare | GuardKind::Site => Duration::from_secs(180),
    };
    let started = std::time::Instant::now();
    let mut snapshot: Vec<SavedCookie> = Vec::new();
    let mut cleared_at: Option<std::time::Instant> = None;
    let mut fresh_at: Option<std::time::Instant> = None;
    let mut click_attempts = 0u32;
    let mut last_click: Option<std::time::Instant> = None;
    let mut announced_wait = false;
    let mut announced_click = false;

    loop {
        tokio::time::sleep(Duration::from_millis(400)).await;

        // 窗口被用户关闭：登录视为完成；Cloudflare 视为取消（若已拿到 clearance 也算成功）
        let Some(win) = app.get_webview_window(GUARD_LABEL) else {
            match kind {
                GuardKind::Login => {
                    // The guard window can disappear before its last cookie is
                    // polled. The main window shares WebView2's cookie store,
                    // so take one final all-path snapshot there.
                    if let Some(main) = app.get_webview_window("main") {
                        let main_view: &tauri::Webview = main.as_ref();
                        merge_cookie_snapshot(
                            &mut snapshot,
                            snapshot_site_cookies(main_view, &host, &parsed, kind),
                        );
                    }
                    if snapshot.is_empty() {
                        return Err("登录窗口已关闭，但没有采集到任何 Cookie".into());
                    }
                    let message = format!("已保存 {} 个 Cookie", snapshot.len());
                    emit_status(app, "passed", kind, &host, &message);
                    return Ok(GuardOutcome { kind, host, cookies: snapshot, user_agent: guard_ua, message });
                }
                GuardKind::Cloudflare => {
                    if has_cf_clearance(&snapshot) {
                        let message = format!("Cloudflare 验证通过，已保存 {} 个 Cookie", snapshot.len());
                        emit_status(app, "passed", kind, &host, &message);
                        return Ok(GuardOutcome { kind, host, cookies: snapshot, user_agent: guard_ua, message });
                    }
                    return Err("验证窗口已关闭，Cloudflare 验证未完成".into());
                }
                GuardKind::Site => {
                    if has_new_cookies(&snapshot, &baseline_fp) {
                        let message = format!("站点验证通过，已保存 {} 个 Cookie", snapshot.len());
                        emit_status(app, "passed", kind, &host, &message);
                        return Ok(GuardOutcome { kind, host, cookies: snapshot, user_agent: guard_ua, message });
                    }
                    return Err("验证窗口已关闭，站点验证未完成".into());
                }
            }
        };
        // 探针脚本上报的 UA（守卫窗口自身的 navigator.userAgent）
        if let Some(ua) = rt.probe.lock().ok().map(|p| probe_ua(&p)).filter(|u| !u.is_empty()) {
            guard_ua = ua;
        }

        let wv: &tauri::Webview = win.as_ref();
        merge_cookie_snapshot(
            &mut snapshot,
            snapshot_site_cookies(wv, &host, &parsed, kind),
        );

        if matches!(kind, GuardKind::Cloudflare | GuardKind::Site) && cleared_at.is_none() {
            let probe = rt.probe.lock().ok().and_then(|p| p.clone());
            let landed = probe_landed(&probe, &host);
            let fresh = has_fresh_cf_clearance(&snapshot, &baseline_cf);
            if fresh && fresh_at.is_none() {
                fresh_at = Some(std::time::Instant::now());
            }
            // 探针确认已经落到目标站真实页面（非挑战页/非门禁页）：可放行。
            // 站点自有 Turnstile 门禁刷新后 cf_clearance 不会变化，但页面已落到真实内容，
            // 且会写入新的业务 Cookie（如 shuba_userverfiy），同样应判定验证通过。
            // 若页面仍在挑战中，则仅当拿到新的 cf_clearance 且探针缺失（异常页面）12 秒兜底放行。
            let shot_has_cookie = !snapshot.is_empty();
            let fallback_ok = fresh_at
                .map(|t| t.elapsed() > Duration::from_secs(12))
                .unwrap_or(false)
                && probe.is_none();
            // 通用站点验证：滑块通过后站点未必换 Cookie，但页面会跳到真实内容，
            // 因此「探针落地 + Cookie 相对基线有变化」即视为通过。
            let site_ok = kind == GuardKind::Site && landed && has_new_cookies(&snapshot, &baseline_fp);
            if landed && shot_has_cookie || fallback_ok || site_ok {
                cleared_at = Some(std::time::Instant::now());
                let _ = win.set_title(&format!("验证通过 ✓ - {}（正在返回应用…）", host));
                let label = if kind == GuardKind::Site { "站点验证" } else { "Cloudflare 验证" };
                let message = format!("{}通过，已采集 {} 个 Cookie", label, snapshot.len());
                emit_status(app, "passed", kind, &host, &message);
            }
        }
        if let Some(t) = cleared_at {
            if t.elapsed() > Duration::from_millis(1000) {
                let _ = win.close();
                tokio::time::sleep(Duration::from_millis(300)).await;
                let label = if kind == GuardKind::Site { "站点验证" } else { "Cloudflare 验证" };
                let message = format!("{}通过，已保存 {} 个 Cookie", label, snapshot.len());
                return Ok(GuardOutcome { kind, host, cookies: snapshot, user_agent: guard_ua, message });
            }
        }
        if matches!(kind, GuardKind::Cloudflare | GuardKind::Site)
            && !announced_wait
            && started.elapsed() > Duration::from_millis(2500)
        {
            announced_wait = true;
            emit_status(
                app,
                "waiting",
                kind,
                &host,
                "请在验证窗口中完成验证（拖动滑块 / 勾选复选框），通过后窗口会自动关闭",
            );
        }
        if kind == GuardKind::Login && !announced_wait && started.elapsed() > Duration::from_millis(1500) {
            announced_wait = true;
            emit_status(app, "waiting", kind, &host, "请在登录窗口中完成登录，完成后关闭该窗口即可自动保存登录状态");
        }

        // Windows：Cloudflare 交互式验证自动点击（Turnstile 复选框）
        #[cfg(windows)]
        if matches!(kind, GuardKind::Cloudflare | GuardKind::Site)
            && cleared_at.is_none()
            && click_attempts < 3
            && started.elapsed() > Duration::from_millis(6000)
            && last_click.map(|t| t.elapsed() > Duration::from_millis(9000)).unwrap_or(true)
        {
            let point = rt.probe.lock().ok().and_then(|p| p.clone()).and_then(|p| auto_click_point(&p));
            if let Some((cx, cy)) = point {
                let _ = win.set_focus();
                tokio::time::sleep(Duration::from_millis(200)).await;
                if click_client_point(&win, cx, cy).is_ok() {
                    click_attempts += 1;
                    last_click = Some(std::time::Instant::now());
                    if !announced_click {
                        announced_click = true;
                        let _ = win.set_title(&format!("站点验证 - {}（已自动点击验证框，等待放行…）", host));
                        emit_status(app, "auto-click", kind, &host, "检测到交互式验证框，已自动点击验证");
                    }
                }
            }
        }

        if started.elapsed() > timeout {
            let _ = win.close();
            return Err(match kind {
                GuardKind::Login => "登录等待超时（10 分钟），已关闭登录窗口".into(),
                GuardKind::Cloudflare | GuardKind::Site => {
                    "站点验证超时（180 秒）；请在验证窗口中完成验证，或检查网络后重试".into()
                }
            });
        }
    }
}

// WebView 的 eval 异步排队，执行时可能已经从站点切回应用。
#[cfg(any(not(desktop), test))]
fn mobile_guard_script(host: &str, script: &str) -> String {
    format!("if (location.hostname === {}) {{\n{script}\n}}", json!(host))
}

#[cfg(not(desktop))]
struct GuardBanner<'a>(&'a tauri::Webview);

#[cfg(not(desktop))]
impl Drop for GuardBanner<'_> {
    fn drop(&mut self) {
        // 轮询被取消、超时或正常结束时都要清理，不能依赖页面一定会重新加载。
        let _ = self.0.eval("document.getElementById('bb-guard-banner')?.remove()");
    }
}

/// Android / 移动端：Tauri 不支持多窗口，把主 webview 临时导航到登录 / 验证页，完成后导航回应用。
#[cfg(not(desktop))]
pub async fn run_guard(
    app: &AppHandle,
    rt: &GuardRuntime,
    url: &str,
    kind: GuardKind,
    _ua: &str,
) -> Result<GuardOutcome, String> {
    let _permit = rt.lock.lock().await;
    rt.login_done.store(false, Ordering::SeqCst);
    let host = host_of(url);
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "找不到主窗口".to_string())?;
    let view: &tauri::Webview = main.as_ref();
    let parsed = Url::parse(url).map_err(|e| format!("无效的地址：{}", e))?;
    let return_url = view
        .url()
        .map(|u| u.to_string())
        .unwrap_or_else(|_| "http://tauri.localhost/".to_string());
    let app_host = host_of(&return_url);
    if let Ok(mut probe) = rt.probe.lock() {
        *probe = None;
    }

    let title = match kind {
        GuardKind::Login => format!("登录 - {}", host),
        GuardKind::Cloudflare => format!("Cloudflare 验证 - {}", host),
        GuardKind::Site => format!("站点验证 - {}", host),
    };
    emit_status(app, "opening", kind, &host, &title);
    // 先读出主 webview（Android System WebView）的 UA，后续 reqwest 请求要用同一个 UA 复用 cf_clearance
    let guard_ua = capture_main_ua(app, rt).await;
    let baseline: Vec<SavedCookie> = view
        .cookies_for_url(parsed.clone())
        .ok()
        .map(|list| snapshot_from_cookies(&list, &host, kind))
        .unwrap_or_default();
    let baseline_cf = cf_clearance_values(&baseline);
    let baseline_fp = cookie_fingerprints(&baseline);

    view.navigate(parsed.clone())
        .map_err(|e| format!("无法打开验证页：{}", e))?;

    let timeout = match kind {
        GuardKind::Login => Duration::from_secs(600),
        GuardKind::Cloudflare | GuardKind::Site => Duration::from_secs(180),
    };
    let started = std::time::Instant::now();
    let mut snapshot: Vec<SavedCookie> = Vec::new();
    let mut cleared_at: Option<std::time::Instant> = None;
    let mut last_banner: Option<std::time::Instant> = None;
    let mut last_login_script_url = String::new();
    let banner = GuardBanner(view);
    let mut visited_site = false;

    let result: Result<Vec<SavedCookie>, String> = loop {
        tokio::time::sleep(Duration::from_millis(500)).await;

        let cur = view.url().map(|u| u.to_string()).unwrap_or_default();
        let cur_host = host_of(&cur);
        let on_site = !cur_host.is_empty() && cur_host != app_host;
        visited_site |= on_site;
        let back_in_app = cur_host == app_host
            && (visited_site || started.elapsed() > Duration::from_millis(1800));
        if on_site && kind == GuardKind::Login {
            // 登录页只注入一次说明和缩放控件。验证码弹出后不要再反复改 DOM，
            // 否则拖拽中的滑块可能被重排或重复执行的脚本打断。
            if same_site_host(&cur_host, &host) && cur != last_login_script_url {
                let _ = view.eval(mobile_guard_script(&cur_host, LOGIN_PAGE_SCRIPT));
                let _ = view.eval(mobile_guard_script(&cur_host, &login_banner_script(
                    "完成登录后点右侧按钮（或按返回键）",
                )));
                last_login_script_url = cur.clone();
                last_banner = Some(std::time::Instant::now());
            }
        } else if on_site && last_banner.map(|t| t.elapsed() > Duration::from_millis(1400)).unwrap_or(true) {
            // 定时注入浮动提示条（页面跳转后会丢失，所以循环注入）
            let msg = match kind {
                GuardKind::Cloudflare => {
                    "正在等待 Cloudflare 验证通过，通过后会自动返回 BooBox；如出现验证框请点一下"
                }
                GuardKind::Site => {
                    "请在当前页面完成站点验证（拖动滑块 / 勾选复选框），通过后会自动返回 BooBox"
                }
                GuardKind::Login => unreachable!(),
            };
            let _ = view.eval(mobile_guard_script(&cur_host, &banner_script(msg)));
            last_banner = Some(std::time::Instant::now());
        }

        if on_site && matches!(kind, GuardKind::Cloudflare | GuardKind::Site) {
            // 在 Android WebView 当前页执行一次探针，上报标题 / 是否挑战页 / Turnstile 位置。
            // 主 WebView 导航到远程站点后没有初始化脚本，需要每轮主动注入。
            let _ = view.eval(
                r#"(function(){try{if(window.top!==window)return;var html=document.documentElement?document.documentElement.innerHTML:'';var title=document.title||'';var challenge=title.toLowerCase().indexOf('just a moment')>=0||title.indexOf('请稍候')>=0||title.indexOf('稍等')>=0||html.indexOf('challenges.cloudflare.com')>=0||html.indexOf('cf-chl')>=0||html.indexOf('challenge-platform')>=0||html.indexOf('cf-turnstile')>=0;var rect=null;var ifr=document.querySelector('iframe[src*="challenges.cloudflare.com"]');if(ifr){var r=ifr.getBoundingClientRect();if(r.width>50&&r.height>20){rect={x:r.left,y:r.top,w:r.width,h:r.height};}}var payload={title:title,challenge:challenge,rect:rect,href:location.href,ua:navigator.userAgent||'',ts:Date.now()};try{window.__TAURI_INTERNALS__.invoke('plugin:bbguard|guard_probe',{payload:payload}).catch(function(){});}catch(e){}}catch(e){}})();"#,
            );
        }
        if kind == GuardKind::Login {
            if let Ok(current_url) = Url::parse(&cur) {
                if same_site_host(&host_of(&cur), &host) {
                    merge_cookie_snapshot(
                        &mut snapshot,
                        snapshot_site_cookies(view, &host, &current_url, kind),
                    );
                }
            }
        } else {
            merge_cookie_snapshot(
                &mut snapshot,
                snapshot_site_cookies(view, &host, &parsed, kind),
            );
        }

        match kind {
            GuardKind::Cloudflare | GuardKind::Site => {
                if back_in_app && cleared_at.is_none() {
                    break Err("站点验证未完成（已返回应用）".into());
                }
                let probe = rt.probe.lock().ok().and_then(|p| p.clone());
                let landed = probe_landed(&probe, &host);
                let fresh = has_fresh_cf_clearance(&snapshot, &baseline_cf);
                let site_ok = kind == GuardKind::Site
                    && landed
                    && has_new_cookies(&snapshot, &baseline_fp);
                if cleared_at.is_none()
                    && ((landed && !snapshot.is_empty()) || fresh || site_ok)
                {
                    cleared_at = Some(std::time::Instant::now());
                    let label = if kind == GuardKind::Site { "站点验证" } else { "Cloudflare 验证" };
                    let message = format!("{}通过，已采集 {} 个 Cookie", label, snapshot.len());
                    emit_status(app, "passed", kind, &host, &message);
                }
                if let Some(t) = cleared_at {
                    if t.elapsed() > Duration::from_millis(900) {
                        break Ok(snapshot.clone());
                    }
                }
            }
            GuardKind::Login => {
                if rt.login_done.load(Ordering::SeqCst) {
                    if snapshot.is_empty() {
                        break Err("已请求获取登录状态，但没有采集到任何 Cookie".into());
                    }
                    break Ok(snapshot.clone());
                }
                if back_in_app {
                    if snapshot.is_empty() {
                        break Err("已返回应用，但没有采集到任何 Cookie".into());
                    }
                    break Ok(snapshot.clone());
                }
            }
        }

        if started.elapsed() > timeout {
            break Err(match kind {
                GuardKind::Login => "登录等待超时（10 分钟），已返回应用".into(),
                GuardKind::Cloudflare | GuardKind::Site => {
                    "站点验证超时（180 秒），已返回应用；请重试并在验证页内完成验证".into()
                }
            });
        }
    };

    drop(banner);
    // 系统后退已回到应用时，不再重载页面或覆盖用户刚切换的路由。
    if !view.url().is_ok_and(|u| host_of(u.as_str()) == app_host) {
        if let Ok(back) = Url::parse(&return_url) {
            let _ = view.navigate(back);
        } else {
            let _ = view.navigate(Url::parse("http://tauri.localhost/").unwrap());
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }

    match result {
        Ok(cookies) => {
            let message = format!("已保存 {} 个 Cookie", cookies.len());
            emit_status(app, "passed", kind, &host, &message);
            Ok(GuardOutcome { kind, host, cookies, user_agent: guard_ua, message })
        }
        Err(e) => {
            emit_status(app, "failed", kind, &host, &e);
            Err(e)
        }
    }
}

fn origin_url_of(parsed: &Url) -> String {
    let mut root = parsed.clone();
    root.set_path("/");
    root.set_query(None);
    root.set_fragment(None);
    root.to_string()
}

fn build_fetch_script(
    id: u64,
    url: &str,
    method: &str,
    headers: &BTreeMap<String, String>,
    body: Option<&str>,
) -> String {
    use base64::Engine as _;
    let mut safe_headers = serde_json::Map::new();
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "user-agent"
                | "cookie"
                | "host"
                | "connection"
                | "content-length"
                | "referer"
                | "origin"
                | "upgrade-insecure-requests"
                | "accept-encoding"
        ) || lower.starts_with("sec-")
            || lower.starts_with(":")
        {
            continue;
        }
        safe_headers.insert(k.clone(), Value::String(v.clone()));
    }
    let is_post = method.eq_ignore_ascii_case("POST");
    if is_post && !safe_headers.keys().any(|k| k.eq_ignore_ascii_case("content-type")) {
        safe_headers.insert(
            "Content-Type".into(),
            Value::String("application/x-www-form-urlencoded".into()),
        );
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(body.unwrap_or("").as_bytes());
    let url_json = serde_json::to_string(url).unwrap_or_else(|_| "\"\"".into());
    let method_json = serde_json::to_string(&method.to_ascii_uppercase()).unwrap_or_else(|_| "\"GET\"".into());
    let headers_json = Value::Object(safe_headers).to_string();
    let b64_json = serde_json::to_string(&b64).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function(){{
  var id = {id};
  var url = {url_json};
  var method = {method_json};
  var headers = {headers_json};
  var b64 = {b64_json};
  function finish(obj) {{
    try {{ obj.id = id; window.__TAURI_INTERNALS__.invoke('plugin:bbguard|guard_fetch_result', {{ payload: obj }}).catch(function(){{}}); }} catch (e) {{}}
  }}
  try {{
    var bin = atob(b64 || '');
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var init = {{ method: method, headers: headers, credentials: 'include', cache: 'no-store' }};
    if (method !== 'GET' && method !== 'HEAD') init.body = bytes;
    fetch(url, init).then(function(resp) {{
      return resp.arrayBuffer().then(function(buf) {{
        var ct = resp.headers.get('content-type') || '';
        var m = /charset\s*=\s*["']?([\w-]+)/i.exec(ct);
        if (!m) {{
          try {{
            var head = new TextDecoder('latin1').decode(buf.slice(0, 4096));
            m = /charset\s*=\s*["']?([\w-]+)/i.exec(head);
          }} catch (e) {{}}
        }}
        var label = m ? m[1] : 'utf-8';
        var text;
        try {{ text = new TextDecoder(label).decode(buf); }}
        catch (e) {{ text = new TextDecoder('utf-8').decode(buf); }}
        finish({{ ok: true, status: resp.status, url: resp.url || url, text: text, server: resp.headers.get('server') || '' }});
      }});
    }}).catch(function(err) {{
      finish({{ ok: false, error: String(err && err.message ? err.message : err) }});
    }});
  }} catch (e) {{
    finish({{ ok: false, error: String(e) }});
  }}
}})();"#
    )
}

static FETCH_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// 是否为站点自建的 Turnstile 验证门禁页（例如 69shuba 搜索时返回的整站外壳 + 中央挂件页）。
pub fn is_site_turnstile_gate(body: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    lower.contains("challenges.cloudflare.com/turnstile")
        && (body.contains("verify.php")
            || lower.contains("onloadturnstilecallback")
            || lower.contains("turnstile.render"))
        && body.len() <= 30_000
}

/// 把服务端返回的门禁页 HTML 写入当前 WebView 文档，让 Turnstile 挂件真正渲染出来。
/// 需要与 fetch 在同一个 origin 页面上下文中执行，验证回调里的 /verify.php 与 Cookie 写入才能生效。
fn build_display_gate_script(html: &str) -> String {
    let html_json = serde_json::to_string(html).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function(){{try{{var __bbGateHtml={html_json};document.open();document.write(__bbGateHtml);document.close();window.scrollTo(0,0);try{{window.__TAURI_INTERNALS__.invoke('plugin:bbguard|guard_probe',{{payload:{{gateShown:true,ts:Date.now()}}}}).catch(function(){{}});}}catch(e){{}}}}catch(e){{}}}})();"#
    )
}

const PROBE_ONCE_SCRIPT: &str = r#"(function(){try{if(window.top!==window)return;var title=document.title||'';var html=document.documentElement?document.documentElement.innerHTML:'';var challenge=title.toLowerCase().indexOf('just a moment')>=0||title.indexOf('请稍候')>=0||title.indexOf('稍等')>=0||html.indexOf('challenges.cloudflare.com')>=0||html.indexOf('cf-chl')>=0||html.indexOf('challenge-platform')>=0||html.indexOf('cf-turnstile')>=0;var rect=null;var ifr=document.querySelector('iframe[src*="challenges.cloudflare.com"]');if(ifr){var r=ifr.getBoundingClientRect();if(r.width>50&&r.height>20){rect={x:r.left,y:r.top,w:r.width,h:r.height};}}var payload={title:title,challenge:challenge,rect:rect,href:location.href,ua:navigator.userAgent||'',ts:Date.now()};if(window.__TAURI_INTERNALS__&&window.__TAURI_INTERNALS__.invoke){window.__TAURI_INTERNALS__.invoke('plugin:bbguard|guard_probe',{payload:payload}).catch(function(){});}}catch(e){}})();"#;

fn next_fetch_id() -> u64 {
    let seq = FETCH_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    (now_ms() as u64).wrapping_mul(1000).wrapping_add(seq % 1000)
}

async fn wait_fetch_result(rt: &GuardRuntime, id: u64, deadline: tokio::time::Instant) -> Result<Value, String> {
    let mut verification = None;
    loop {
        if let Ok(mut guard) = rt.fetch_result.lock() {
            if guard.as_ref().and_then(|v| v.get("id")).and_then(Value::as_u64) == Some(id) {
                return Ok(guard.take().unwrap_or(Value::Null));
            }
        }
        if let Ok(mut status) = rt.verification_wait.lock() {
            if let Some((request_id, waiting)) = *status {
                if request_id == id {
                    *status = None;
                    if waiting {
                        verification.get_or_insert_with(super::engine::VerificationWait::start);
                    } else {
                        verification.take();
                    }
                }
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return Err("浏览器通道获取超时".into());
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
}

pub(super) fn decode_browser_fetch_payload(v: &Value) -> Result<BrowserFetchOutcome, String> {
    if !v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false) {
        let e = v.get("error").and_then(|x| x.as_str()).unwrap_or("浏览器 fetch 失败");
        return Err(format!("浏览器通道请求失败：{}", e));
    }
    let status = v.get("status").and_then(|x| x.as_u64()).unwrap_or(0) as u16;
    let final_url = v.get("url").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let text = v.get("text").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let server = v.get("server").and_then(|x| x.as_str()).unwrap_or("").to_string();
    Ok(BrowserFetchOutcome { status, final_url, text, server })
}

/// 使用 WebView 的真实浏览器上下文抓取页面。
/// 用于 Cloudflare Bot 防护按 TLS/HTTP2 指纹拦截 reqwest 的站点（如 69shuba）：
/// 即使请求带了合法的 cf_clearance，非浏览器客户端仍会收到 403，此时改由 WebView 内核 fetch。
pub async fn browser_fetch(
    url: &str,
    method: &str,
    headers: &BTreeMap<String, String>,
    body: Option<&str>,
    timeout_ms: u64,
) -> Result<BrowserFetchOutcome, String> {
    let Some(bridge) = bridge() else {
        return Err("浏览器数据通道未初始化".into());
    };
    browser_fetch_impl(bridge, url, method, headers, body, timeout_ms).await
}

#[cfg(desktop)]
async fn browser_fetch_impl(
    bridge: &BrowserBridge,
    url: &str,
    method: &str,
    headers: &BTreeMap<String, String>,
    body: Option<&str>,
    timeout_ms: u64,
) -> Result<BrowserFetchOutcome, String> {
    use tauri::WebviewUrl;
    let _serial = bridge.rt.lock.lock().await;
    let parsed = Url::parse(url).map_err(|e| format!("无效的地址：{}", e))?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let origin = origin_url_of(&parsed);
    let app = &bridge.app;
    let rt = &bridge.rt;

    if let Some(old) = app.get_webview_window(FETCH_LABEL) {
        let _ = old.close();
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    if let Ok(mut p) = rt.probe.lock() {
        *p = None;
    }
    if let Ok(mut r) = rt.fetch_result.lock() {
        *r = None;
    }

    let mut fetch_builder = tauri::WebviewWindowBuilder::new(app, FETCH_LABEL, WebviewUrl::External(origin.parse().unwrap()))
        .title("BooBox · 数据通道")
        .inner_size(520.0, 360.0)
        .skip_taskbar(true)
        .initialization_script(PROBE_SCRIPT);
    // 必须与主窗口使用完全相同的 WebView2 浏览器参数，否则第二个 WebView 创建会返回 ERROR_INVALID_STATE
    if let Some(args) = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .and_then(|w| w.additional_browser_args.clone())
    {
        fetch_builder = fetch_builder.additional_browser_args(&args);
    }
    let win = fetch_builder
        .build()
        .map_err(|e| format!("创建数据通道窗口失败：{}", e))?;
    // WebView2 不支持以 visible(false) 首次创建（返回 ERROR_INVALID_STATE），先创建再立即隐藏
    let _ = win.hide();

    let result: Result<BrowserFetchOutcome, String> = async {
        let start = std::time::Instant::now();
        let landing_timeout = Duration::from_millis(timeout_ms.max(45_000));
        let mut verification = None;
        loop {
            if app.get_webview_window(FETCH_LABEL).is_none() {
                return Err(format!("{} 验证窗口已关闭，验证未完成", host));
            }
            let probe = rt.probe.lock().ok().and_then(|p| p.clone());
            if probe_landed(&probe, &host) {
                break;
            }
            let challenge = probe
                .as_ref()
                .and_then(|p| p.get("challenge"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if challenge && verification.is_none() {
                verification = Some(super::engine::VerificationWait::start());
                let _ = win.show();
                let _ = win.set_title(&format!("{} · 请在验证页完成验证", host));
            }
            if start.elapsed() > landing_timeout {
                return Err(format!("{} 页面加载 / 验证超时", host));
            }
            tokio::time::sleep(Duration::from_millis(220)).await;
        }

        drop(verification);
        let wv: &tauri::Webview = win.as_ref();
        let mut fetch_try = 0u32;
        loop {
            fetch_try += 1;
            if let Ok(mut r) = rt.fetch_result.lock() {
                *r = None;
            }
            let id = next_fetch_id();
            let script = build_fetch_script(id, url, method, headers, body);
            wv.eval(script).map_err(|e| format!("注入抓取脚本失败：{}", e))?;
            let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms.max(30_000));
            let payload = wait_fetch_result(rt, id, deadline).await?;
            let decoded = decode_browser_fetch_payload(&payload);
            // 站点自建 Turnstile 门禁页：把门禁 HTML 渲染到当前同源页面中，等待用户/自动点击完成验证，
            // 验证成功后 Cookie 写入 WebView 共享存储并自动刷新，然后重试一次原始请求。
            if fetch_try < 2 {
                if let Ok(o) = &decoded {
                    if is_site_turnstile_gate(&o.text) {
                        let _waiting = super::engine::VerificationWait::start();
                        let _ = win.show();
                        let _ = win.set_title(&format!("{} · 请完成人机验证", host));
                        if let Ok(mut p) = rt.probe.lock() {
                            *p = None;
                        }
                        let display = build_display_gate_script(&o.text);
                        wv.eval(display).map_err(|e| format!("渲染验证页失败：{}", e))?;
                        tokio::time::sleep(Duration::from_millis(700)).await;
                        let _ = wv.eval(PROBE_ONCE_SCRIPT);
                        let gate_started = std::time::Instant::now();
                        let mut saw_challenge = false;
                        let mut attempts = 0u32;
                        let mut last_click: Option<std::time::Instant> = None;
                        loop {
                            if app.get_webview_window(FETCH_LABEL).is_none() {
                                return Err(format!("{} 验证窗口已关闭，验证未完成", host));
                            }
                            tokio::time::sleep(Duration::from_millis(400)).await;
                            let _ = wv.eval(PROBE_ONCE_SCRIPT);
                            let probe = rt.probe.lock().ok().and_then(|p| p.clone());
                            let challenge = probe
                                .as_ref()
                                .and_then(|p| p.get("challenge"))
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            if challenge {
                                saw_challenge = true;
                            }
                            if saw_challenge && probe_landed(&probe, &host) {
                                break;
                            }
                            #[cfg(windows)]
                            if challenge
                                && attempts < 3
                                && gate_started.elapsed() > Duration::from_millis(5000)
                                && last_click.map(|t| t.elapsed() > Duration::from_millis(8000)).unwrap_or(true)
                            {
                                if let Some((cx, cy)) = probe.as_ref().and_then(auto_click_point) {
                                    let _ = win.set_focus();
                                    tokio::time::sleep(Duration::from_millis(150)).await;
                                    if click_client_point(&win, cx, cy).is_ok() {
                                        attempts += 1;
                                        last_click = Some(std::time::Instant::now());
                                    }
                                }
                            }
                            if gate_started.elapsed() > Duration::from_secs(120) {
                                return Err(format!("{} 人机验证超时，请重试并在验证窗口完成验证", host));
                            }
                        }
                        let _ = win.hide();
                        let _ = win.set_title("BooBox · 数据通道");
                        if let Ok(mut p) = rt.probe.lock() {
                            *p = None;
                        }
                        tokio::time::sleep(Duration::from_millis(600)).await;
                        continue;
                    }
                }
            }
            return decoded;
        }
    }
    .await;
    let _ = win.close();
    tokio::time::sleep(Duration::from_millis(160)).await;
    result
}

#[cfg(not(desktop))]
async fn browser_fetch_impl(
    bridge: &BrowserBridge,
    url: &str,
    method: &str,
    headers: &BTreeMap<String, String>,
    body: Option<&str>,
    timeout_ms: u64,
) -> Result<BrowserFetchOutcome, String> {
    // Android 不支持多窗口，也不能让主 WebView 离开应用页面（否则前端 JS 上下文会被销毁，正在等待的命令结果丢失）。
    // 这里通过主页面注入的 Android 原生桥 __BBAndroidFetch 启动一个隐藏 WebView：
    // 隐藏 WebView 在同源页面上下文中 fetch、共享系统 Cookie；遇到站点 Turnstile 门禁时由原生层显示验证叠层并自动点击，
    // 验证完成后重试一次，再把最终 payload 通过主页面回调交回 Rust。主应用界面与前端状态全程不受影响。
    let _serial = bridge.rt.lock.lock().await;
    let parsed = Url::parse(url).map_err(|e| format!("无效的地址：{}", e))?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let origin = origin_url_of(&parsed);
    let id = next_fetch_id();
    let fetch_script = build_fetch_script(id, url, method, headers, body);
    android_send(bridge, id, &host, &origin, &fetch_script, timeout_ms, false).await
}

#[cfg(target_os="android")]
async fn android_request(bridge: &BrowserBridge, url: &str, script: &str, timeout: u64, render: bool) -> Result<BrowserFetchOutcome, String> {
    android_send(bridge, next_fetch_id(), "", url, script, timeout, render).await
}

#[cfg(not(desktop))]
async fn android_send(bridge: &BrowserBridge, id: u64, host: &str, origin: &str, fetch_script: &str, timeout_ms: u64, render: bool) -> Result<BrowserFetchOutcome, String> {
    let rt = &bridge.rt;
    let main = bridge.app.get_webview_window("main").ok_or("主 WebView 不可用")?;
    if let Ok(mut r) = rt.fetch_result.lock() { *r = None; }
    let request = serde_json::json!({
        "render": render,
        "id": id,
        "host": host,
        "origin": origin,
        "fetchScript": fetch_script,
        "probeScript": PROBE_ONCE_SCRIPT,
        "timeoutMs": if render { timeout_ms } else { timeout_ms.max(30_000) },
    });
    let req_json = serde_json::to_string(&request).map_err(|e| format!("构造浏览器通道请求失败：{}", e))?;
    // Android @JavascriptInterface 只可靠接收字符串/基本类型：这里把请求 JSON 作为 JS 字符串字面量传入
    let req_arg = serde_json::to_string(&req_json).map_err(|e| format!("构造浏览器通道参数失败：{}", e))?;
    let main_script = format!(
        r#"(function(){{try{{window.__bbAndroidFetchResult=function(id,payload){{try{{window.__TAURI_INTERNALS__.invoke('plugin:bbguard|guard_fetch_result',{{payload:payload}}).catch(function(){{}});}}catch(e){{}}}};if(window.__BBAndroidFetch&&window.__BBAndroidFetch.start){{window.__BBAndroidFetch.start({req_arg});}}else{{window.__bbAndroidFetchResult({id},{{id:{id},ok:false,error:'Android 浏览器桥不可用'}});}}}}catch(e){{try{{window.__TAURI_INTERNALS__.invoke('plugin:bbguard|guard_fetch_result',{{payload:{{id:{id},ok:false,error:String(e)}}}}).catch(function(){{}});}}catch(_e){{}}}}}})();"#
    );
    let wv: &tauri::Webview = main.as_ref();
    wv.eval(main_script)
        .map_err(|e| format!("注入 Android 浏览器桥脚本失败：{}", e))?;
    // Kotlin 内部最多等待一次人机验证（120s），Rust 侧留足余量；正常超时由 Kotlin 的 timeoutMs 控制并回报错误。
    let deadline = tokio::time::Instant::now()
        + Duration::from_millis(if render { timeout_ms + 2000 } else { timeout_ms.max(30_000) + 140_000 });
    struct CancelFetch<'a>(&'a tauri::Webview, u64);
    impl Drop for CancelFetch<'_> {
        fn drop(&mut self) {
            let _=self.0.eval(format!("window.__BBAndroidFetch?.cancel({})", self.1));
        }
    }
    let _cancel = CancelFetch(wv, id);
    let payload = wait_fetch_result(rt, id, deadline).await?;
    decode_browser_fetch_payload(&payload)
}

#[cfg(not(desktop))]
fn banner_script(msg: &str) -> String {
    let escaped = msg.replace('\\', "\\\\").replace('\'', "\\'");
    format!(
        r#"(function(){{try{{if(window.top!==window)return;var id='bb-guard-banner';var el=document.getElementById(id);if(!el){{el=document.createElement('div');el.id=id;el.style.cssText='position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:12px 16px;background:rgba(17,17,20,0.94);color:#fff;font:14px/1.5 system-ui,-apple-system,sans-serif;text-align:center;pointer-events:none;';if(document.body){{document.body.appendChild(el);}}}}el.textContent='{}';}}catch(e){{}}}})();"#,
        escaped
    )
}

/// Android login banner with a button that asks Rust to collect cookies right
/// away. Pressing Back still works as before.
#[cfg(not(desktop))]
fn login_banner_script(msg: &str) -> String {
    let escaped = msg.replace('\\', "\\\\").replace('\'', "\\'");
    format!(
        r#"(function(){{try{{if(window.top!==window)return;var id='bb-guard-banner';var el=document.getElementById(id);if(!el){{el=document.createElement('div');el.id=id;el.style.cssText='position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 12px;background:rgba(17,17,20,0.94);color:#fff;font:14px/1.5 system-ui,-apple-system,sans-serif;text-align:center;pointer-events:none;display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;';if(document.body){{document.body.appendChild(el);}}}}el.style.pointerEvents='none';el.style.display='flex';var text=document.getElementById('bb-guard-banner-text');if(!text){{text=document.createElement('span');text.id='bb-guard-banner-text';el.appendChild(text);}}text.textContent='{}';var btn=document.getElementById('bb-guard-login-done');if(!btn){{btn=document.createElement('button');btn.id='bb-guard-login-done';btn.type='button';btn.textContent='获取登录状态';btn.style.cssText='pointer-events:auto;display:inline-flex;align-items:center;justify-content:center;appearance:none;border:0;border-radius:10px;padding:8px 14px;background:#fff;color:#18181b;font:600 13px/1.2 system-ui,-apple-system,sans-serif;cursor:pointer;';btn.addEventListener('click',function(event){{event.preventDefault();event.stopPropagation();if(btn.disabled)return;btn.disabled=true;btn.textContent='正在获取…';try{{window.__TAURI_INTERNALS__.invoke('plugin:bbguard|guard_login_done',{{}}).catch(function(){{btn.disabled=false;btn.textContent='获取登录状态';}});}}catch(e){{btn.disabled=false;btn.textContent='获取登录状态';}}}});el.appendChild(btn);}}}}catch(e){{}}}})();"#,
        escaped
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queued_mobile_banner_only_runs_on_the_verification_host() {
        let rt = rquickjs::Runtime::new().unwrap();
        let ctx = rquickjs::Context::full(&rt).unwrap();
        let script = mobile_guard_script("verify.example.org", "shown = true;");
        ctx.with(|ctx| {
            for (host, expected) in [("tauri.localhost", false), ("verify.example.org", true)] {
                let js = format!("var location = {{hostname: '{}'}}; var shown = false; {script}; shown", host);
                assert_eq!(ctx.eval::<bool, _>(js).unwrap(), expected);
            }
        });
    }

    #[test]
    fn domain_match_rules() {
        assert!(domain_matches("", "www.69shuba.com"));
        assert!(domain_matches("www.69shuba.com", "www.69shuba.com"));
        assert!(domain_matches(".69shuba.com", "www.69shuba.com"));
        assert!(domain_matches("69shuba.com", "69shuba.com"));
        assert!(!domain_matches("other.com", "www.69shuba.com"));
        assert!(!domain_matches("69shuba.com", "evil69shuba.com"));
    }

    #[test]
    fn auto_click_only_for_standard_turnstile() {
        let probe = json!({"challenge": true, "rect": {"x": 100.0, "y": 200.0, "w": 300.0, "h": 65.0}});
        let (x, y) = auto_click_point(&probe).unwrap();
        assert!((x - 130.0).abs() < 0.01);
        assert!((y - 232.5).abs() < 0.01);
        let not_challenge = json!({"challenge": false, "rect": {"x": 100.0, "y": 200.0, "w": 300.0, "h": 65.0}});
        assert!(auto_click_point(&not_challenge).is_none());
        let fullscreen = json!({"challenge": true, "rect": {"x": 0.0, "y": 0.0, "w": 1000.0, "h": 600.0}});
        assert!(auto_click_point(&fullscreen).is_none());
    }

    #[test]
    fn cf_error_roundtrip() {
        let err = cf_error("https://www.69shuba.com/modules/article/search.php?searchkey=x");
        assert!(err.starts_with(CF_ERR_PREFIX));
        let (host, url) = parse_cf_error(&err).unwrap();
        assert_eq!(host, "www.69shuba.com");
        assert_eq!(url, "https://www.69shuba.com/modules/article/search.php?searchkey=x");
        assert!(parse_cf_error("请求失败").is_none());
    }

    #[test]
    fn cookie_header_prefers_saved_cookies() {
        let jar = Jar::default();
        let url = Url::parse("https://www.69shuba.com/modules/article/search.php").unwrap();
        jar.add_cookie_str("cf_clearance=old; Domain=.69shuba.com; Path=/", &url);
        let raw = json!({"bookSourceName": "t", "bookSourceUrl": "https://www.69shuba.com"});
        let (mut source, _) = crate::rules::legado::convert_legado(&raw).unwrap();
        source.cookies.push(SavedCookie {
            name: "cf_clearance".into(),
            value: "fresh".into(),
            domain: ".69shuba.com".into(),
            path: Some("/".into()),
            origin: "cloudflare".into(),
            saved_at: 1,
        });
        source.cookies.push(SavedCookie {
            name: "other".into(),
            value: "1".into(),
            domain: "example.com".into(),
            path: Some("/".into()),
            origin: "login".into(),
            saved_at: 1,
        });
        source.cookies.push(SavedCookie {
            name: "reader_session".into(),
            value: "1".into(),
            domain: ".69shuba.com".into(),
            path: Some("/reader".into()),
            origin: "login".into(),
            saved_at: 1,
        });
        let header = cookie_header_for(&jar, &source, &url);
        assert_eq!(header, "cf_clearance=fresh");
        let reader = Url::parse("https://www.69shuba.com/reader/123").unwrap();
        assert_eq!(
            cookie_header_for(&jar, &source, &reader),
            "cf_clearance=fresh; reader_session=1"
        );
        let lookalike = Url::parse("https://www.69shuba.com/reader-guide").unwrap();
        assert_eq!(cookie_header_for(&jar, &source, &lookalike), "cf_clearance=fresh");
    }

    #[test]
    fn detects_cf_edge_page_not_found_as_challenge() {
        let mut headers = HeaderMap::new();
        headers.insert("server", "cloudflare".parse().unwrap());
        assert!(is_cloudflare_challenge(403, &headers, "page not found"));
        assert!(is_cloudflare_challenge(403, &headers, "Just a moment..."));
        assert!(!is_cloudflare_challenge(404, &headers, "page not found"));
        assert!(!is_cloudflare_challenge(403, &headers, &"<html><body>forbidden by origin policy</body></html>".repeat(10)));
    }

    #[test]
    fn detects_site_turnstile_gate_but_not_normal_cf_script() {
        let mut headers = HeaderMap::new();
        headers.insert("server", "cloudflare".parse().unwrap());
        let gate = r##"<html><head><title>69书吧</title><script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onloadTurnstileCallback"></script><script>window.onloadTurnstileCallback=function(){turnstile.render("#cfts",{});fetch("/verify.php",{method:"POST"});}</script></head><body><div id="cfts"></div></body></html>"##;
        assert!(is_site_turnstile_gate(gate));
        assert!(is_cloudflare_challenge(200, &headers, gate));
        let normal = format!(
            "<html><head><script src=\"https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/scripts/jsd/main.js\"></script></head><body>{}</body></html>",
            "正常正文".repeat(2000)
        );
        assert!(!is_site_turnstile_gate(&normal));
        assert!(!is_cloudflare_challenge(200, &headers, &normal));
    }

    #[test]
    fn requires_fresh_clearance_or_landed_probe() {
        let baseline = vec!["old".to_string()];
        let old = vec![SavedCookie {
            name: "cf_clearance".into(),
            value: "old".into(),
            domain: ".69shuba.com".into(),
            path: Some("/".into()),
            origin: "cloudflare".into(),
            saved_at: 1,
        }];
        assert!(!has_fresh_cf_clearance(&old, &baseline));
        let fresh = vec![SavedCookie { value: "new".into(), ..old[0].clone() }];
        assert!(has_fresh_cf_clearance(&fresh, &baseline));
        assert!(has_fresh_cf_clearance(&old, &[]));
        assert!(probe_landed(&Some(json!({"href":"https://www.69shuba.com/","challenge":false})), "www.69shuba.com"));
        assert!(!probe_landed(&Some(json!({"href":"https://www.69shuba.com/","challenge":true})), "www.69shuba.com"));
        assert!(!probe_landed(&Some(json!({"href":"http://tauri.localhost/","challenge":false})), "www.69shuba.com"));
    }
}
