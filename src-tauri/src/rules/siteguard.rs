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
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use url::Url;

/// 引擎返回的 Cloudflare 挑战错误前缀：`bb-cf::<host>|<url>`
pub const CF_ERR_PREFIX: &str = "bb-cf::";

/// 守卫窗口 label（桌面端）
pub const GUARD_LABEL: &str = "bb-guard";

/// 运行时状态：最近一次探针上报 + 串行化锁
pub struct GuardRuntime {
    /// 守卫窗口内注入脚本上报的信息（标题、是否 Cloudflare 挑战页、Turnstile iframe 位置）
    pub probe: Mutex<Option<Value>>,
    /// 同一时间只允许一个登录 / 验证流程
    pub lock: tokio::sync::Mutex<()>,
}

impl GuardRuntime {
    pub fn new() -> Self {
        Self {
            probe: Mutex::new(None),
            lock: tokio::sync::Mutex::new(()),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GuardKind {
    Login,
    Cloudflare,
}

impl GuardKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            GuardKind::Login => "login",
            GuardKind::Cloudflare => "cloudflare",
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
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let mut pairs: Vec<(String, String)> = Vec::new();
    // 1) 书源自定义 header 中的 Cookie
    if let Some((_, raw)) = source
        .header
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("cookie"))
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
        if domain_matches(&c.domain, &host) {
            push_pair(&mut pairs, &c.name, &c.value);
        }
    }
    pairs
        .iter()
        .map(|(n, v)| format!("{}={}", n, v))
        .collect::<Vec<_>>()
        .join("; ")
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
}

pub fn cf_error(url: &str) -> String {
    format!("{}{}|{}", CF_ERR_PREFIX, host_of(url), url)
}

pub fn parse_cf_error(err: &str) -> Option<(String, String)> {
    let rest = err.strip_prefix(CF_ERR_PREFIX)?;
    let (host, url) = rest.split_once('|')?;
    Some((host.to_string(), url.to_string()))
}

pub fn has_cf_clearance(cookies: &[SavedCookie]) -> bool {
    cookies.iter().any(|c| c.name == "cf_clearance" && !c.value.is_empty())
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
            "try{window.__TAURI_INTERNALS__.invoke('guard_probe',{payload:{ua:navigator.userAgent,ts:Date.now()}}).catch(function(){})}catch(e){}",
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
                origin: kind.as_str().to_string(),
                saved_at: now,
            }
        })
        .collect()
}

/// 注入到守卫窗口的探针脚本（document start）：上报页面标题、是否 Cloudflare 挑战页、Turnstile iframe 位置。
const PROBE_SCRIPT: &str = r#"
(function () {
  try {
    if (window.top !== window) return;
    var send = function (payload) {
      try {
        if (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke) {
          window.__TAURI_INTERNALS__.invoke('guard_probe', { payload: payload }).catch(function () {});
        }
      } catch (e) {}
    };
    var last = '';
    setInterval(function () {
      try {
        var title = document.title || '';
        var html = document.documentElement ? document.documentElement.innerHTML : '';
        var challenge = title.toLowerCase().indexOf('just a moment') >= 0
          || title.indexOf('请稍候') >= 0
          || title.indexOf('稍等') >= 0
          || html.indexOf('challenges.cloudflare.com') >= 0
          || html.indexOf('cf-chl') >= 0
          || html.indexOf('challenge-platform') >= 0
          || html.indexOf('cf-turnstile') >= 0;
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
    let title = match kind {
        GuardKind::Login => format!("登录 - {}（完成登录后关闭本窗口即可）", host),
        GuardKind::Cloudflare => format!("Cloudflare 验证 - {}（通过后自动关闭）", host),
    };
    // 注意：不能用 .user_agent() 给守卫窗口单独设 UA —— WebView2 不允许同一用户数据目录下
    // 用不同的环境选项创建第二个环境（会报 0x8007139F）。守卫窗口沿用主窗口的
    // WebView2 环境（同一份默认 UA）与同一份浏览器参数，渲染进程复用后 Cookie 也落在同一存储里。
    let mut builder = tauri::WebviewWindowBuilder::new(app, GUARD_LABEL, WebviewUrl::External(parsed.clone()))
        .title(&title)
        .inner_size(560.0, 800.0)
        .center()
        .initialization_script(PROBE_SCRIPT);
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
        GuardKind::Cloudflare => Duration::from_secs(120),
    };
    let started = std::time::Instant::now();
    let mut snapshot: Vec<SavedCookie> = Vec::new();
    let mut cleared_at: Option<std::time::Instant> = None;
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
            }
        };
        // 探针脚本上报的 UA（守卫窗口自身的 navigator.userAgent）
        if let Some(ua) = rt.probe.lock().ok().map(|p| probe_ua(&p)).filter(|u| !u.is_empty()) {
            guard_ua = ua;
        }

        let wv: &tauri::Webview = win.as_ref();
        match wv.cookies_for_url(parsed.clone()) {
            Ok(list) => {
                let snap = snapshot_from_cookies(&list, &host, kind);
                if !snap.is_empty() {
                    snapshot = snap;
                }
            }
            Err(_) => {}
        }

        if kind == GuardKind::Cloudflare && cleared_at.is_none() && has_cf_clearance(&snapshot) {
            cleared_at = Some(std::time::Instant::now());
            let _ = win.set_title(&format!("验证通过 ✓ - {}（正在返回应用…）", host));
            let message = format!("Cloudflare 验证通过，已采集 {} 个 Cookie", snapshot.len());
            emit_status(app, "passed", kind, &host, &message);
        }
        if let Some(t) = cleared_at {
            if t.elapsed() > Duration::from_millis(1000) {
                let _ = win.close();
                tokio::time::sleep(Duration::from_millis(300)).await;
                let message = format!("Cloudflare 验证通过，已保存 {} 个 Cookie", snapshot.len());
                return Ok(GuardOutcome { kind, host, cookies: snapshot, user_agent: guard_ua, message });
            }
        }
        if kind == GuardKind::Login && !announced_wait && started.elapsed() > Duration::from_millis(1500) {
            announced_wait = true;
            emit_status(app, "waiting", kind, &host, "请在登录窗口中完成登录，完成后关闭该窗口即可自动保存登录状态");
        }

        // Windows：Cloudflare 交互式验证自动点击（Turnstile 复选框）
        #[cfg(windows)]
        if kind == GuardKind::Cloudflare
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
                        let _ = win.set_title(&format!("Cloudflare 验证 - {}（已自动点击验证框，等待放行…）", host));
                        emit_status(app, "auto-click", kind, &host, "检测到 Cloudflare 交互式验证框，已自动点击验证");
                    }
                }
            }
        }

        if started.elapsed() > timeout {
            let _ = win.close();
            return Err(match kind {
                GuardKind::Login => "登录等待超时（10 分钟），已关闭登录窗口".into(),
                GuardKind::Cloudflare => {
                    "Cloudflare 验证超时（120 秒）；请在验证窗口中完成验证，或检查网络后重试".into()
                }
            });
        }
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

    let title = match kind {
        GuardKind::Login => format!("登录 - {}", host),
        GuardKind::Cloudflare => format!("Cloudflare 验证 - {}", host),
    };
    emit_status(app, "opening", kind, &host, &title);
    // 先读出主 webview（Android System WebView）的 UA，后续 reqwest 请求要用同一个 UA 复用 cf_clearance
    let guard_ua = capture_main_ua(app, rt).await;

    view.navigate(parsed.clone())
        .map_err(|e| format!("无法打开验证页：{}", e))?;

    let timeout = match kind {
        GuardKind::Login => Duration::from_secs(600),
        GuardKind::Cloudflare => Duration::from_secs(120),
    };
    let started = std::time::Instant::now();
    let mut snapshot: Vec<SavedCookie> = Vec::new();
    let mut cleared_at: Option<std::time::Instant> = None;
    let mut last_banner: Option<std::time::Instant> = None;

    let result: Result<Vec<SavedCookie>, String> = loop {
        tokio::time::sleep(Duration::from_millis(500)).await;

        // 定时注入浮动提示条（页面跳转后会丢失，所以循环注入）
        if last_banner.map(|t| t.elapsed() > Duration::from_millis(1400)).unwrap_or(true) {
            let msg = match kind {
                GuardKind::Login => "请在当前页面完成登录，然后按系统返回键回到 book-box，登录状态会自动保存",
                GuardKind::Cloudflare => {
                    "正在等待 Cloudflare 验证通过，通过后会自动返回 book-box；如出现验证框请点一下"
                }
            };
            let _ = view.eval(format!("{}", banner_script(msg)));
            last_banner = Some(std::time::Instant::now());
        }

        let cur = view.url().map(|u| u.to_string()).unwrap_or_default();
        let cur_host = host_of(&cur);
        if let Ok(list) = view.cookies_for_url(parsed.clone()) {
            let snap = snapshot_from_cookies(&list, &host, kind);
            if !snap.is_empty() {
                snapshot = snap;
            }
        }
        let back_in_app = cur_host == app_host && started.elapsed() > Duration::from_millis(1800);

        match kind {
            GuardKind::Cloudflare => {
                if cleared_at.is_none() && has_cf_clearance(&snapshot) {
                    cleared_at = Some(std::time::Instant::now());
                    let message = format!("Cloudflare 验证通过，已采集 {} 个 Cookie", snapshot.len());
                    emit_status(app, "passed", kind, &host, &message);
                }
                if let Some(t) = cleared_at {
                    if t.elapsed() > Duration::from_millis(900) {
                        break Ok(snapshot.clone());
                    }
                } else if back_in_app {
                    break Err("Cloudflare 验证未完成（已返回应用）".into());
                }
            }
            GuardKind::Login => {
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
                GuardKind::Cloudflare => {
                    "Cloudflare 验证超时（120 秒），已返回应用；请重试并在验证页内完成验证".into()
                }
            });
        }
    };

    // 回到应用页面（保留原来的 hash 路由）
    if let Ok(back) = Url::parse(&return_url) {
        let _ = view.navigate(back);
    } else {
        let _ = view.navigate(Url::parse("http://tauri.localhost/").unwrap());
    }
    tokio::time::sleep(Duration::from_millis(400)).await;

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

#[cfg(not(desktop))]
fn banner_script(msg: &str) -> String {
    let escaped = msg.replace('\\', "\\\\").replace('\'', "\\'");
    format!(
        r#"(function(){{try{{if(window.top!==window)return;var id='bb-guard-banner';var el=document.getElementById(id);if(!el){{el=document.createElement('div');el.id=id;el.style.cssText='position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:12px 16px;background:rgba(17,17,20,0.94);color:#fff;font:14px/1.5 system-ui,-apple-system,sans-serif;text-align:center;pointer-events:none;';if(document.body){{document.body.appendChild(el);}}}}el.textContent='{}';}}catch(e){{}}}})();"#,
        escaped
    )
}

#[cfg(test)]
mod tests {
    use super::*;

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
            origin: "cloudflare".into(),
            saved_at: 1,
        });
        source.cookies.push(SavedCookie {
            name: "other".into(),
            value: "1".into(),
            domain: "example.com".into(),
            origin: "login".into(),
            saved_at: 1,
        });
        let header = cookie_header_for(&jar, &source, &url);
        assert_eq!(header, "cf_clearance=fresh");
    }
}