use crate::models::{BookSource, FrontGuardConfig, SavedCookie};
use crate::rules::captcha::{build_payload_with, solve_slide};
use base64::Engine;
use hmac::{Hmac, Mac};
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use rand::rngs::OsRng;
use rand::RngCore;
use reqwest::cookie::{CookieStore, Jar};
use reqwest::{Client, Url};
use serde_json::{json, Value};
use sha2::Sha256;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

type HmacSha256 = Hmac<Sha256>;

pub const DEFAULT_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

/// 书海阁内置网页登录入口：旧版本地书源没有保存 loginUrl 时也能直接打开登录页。
pub const WASHAI_WEB_LOGIN_URL: &str = "https://book.washai.net/user/login.html";

fn is_washai_host(raw: &str) -> bool {
    Url::parse(raw)
        .ok()
        .and_then(|url| url.host_str().map(|host| host.to_ascii_lowercase()))
        .is_some_and(|host| host == "washai.net" || host.ends_with(".washai.net"))
}

pub fn washai_login_url(source: &BookSource) -> Option<&'static str> {
    let site = is_washai_host(&source.url);
    let guard = source
        .front_guard
        .as_ref()
        .is_some_and(|config| is_washai_host(&config.base_url));
    (site || guard).then_some(WASHAI_WEB_LOGIN_URL)
}

/// 未登录时书海阁正文接口只返回约 300 字试读。按去空白后的可见字符数做区间判定：
/// 正常章节远长于此，仅在书海阁（含显式 FrontGuard 指向书海阁）书源上启用。
pub fn suspected_trial_excerpt(source: &BookSource, content: &str) -> bool {
    if washai_login_url(source).is_none() {
        return false;
    }
    let chars = content.chars().filter(|ch| !ch.is_whitespace()).count();
    (250..=350).contains(&chars)
}

#[derive(Clone)]
pub struct FrontGuardSession {
    pub base_url: String,
    pub signing_key: SigningKey,
    pub secret: Vec<u8>,
    pub token: String,
    pub registered: bool,
    pub verified: bool,
    pub offset_secs: f64,
    pub config: FrontGuardConfig,
}

impl FrontGuardSession {
    fn new(config: &FrontGuardConfig) -> Self {
        let signing_key = SigningKey::random(&mut OsRng);
        let mut secret = vec![0u8; 32];
        OsRng.fill_bytes(&mut secret);
        Self {
            base_url: config.base_url.trim_end_matches('/').to_string(),
            signing_key,
            secret,
            token: String::new(),
            registered: false,
            verified: false,
            offset_secs: 0.0,
            config: config.clone(),
        }
    }
}

pub struct GuardState {
    pub session: Mutex<Option<FrontGuardSession>>,
    pub jar: Arc<Jar>,
    sources: std::sync::Mutex<std::collections::HashMap<(String, String), Arc<GuardState>>>,
    authenticated: std::sync::Mutex<Option<(Vec<SavedCookie>, Arc<Self>)>>,
    pub(super) reading_client: std::sync::OnceLock<reqwest::Client>,
}

impl GuardState {
    // Never share a cookie jar or authenticated connection between two book sources.
    pub(crate) fn for_source(&self, id: &str, url: &str) -> Arc<Self> {
        let mut sources = self.sources.lock().unwrap_or_else(|e| e.into_inner());
        let key = (id.to_owned(), url.to_owned());
        if let Some(existing) = sources.get(&key) { return existing.clone(); }
        if sources.len() >= 128 {
            if let Some(old) = sources.iter().find(|(_, v)| Arc::strong_count(v) == 1).map(|(k, _)| k.clone()) {
                sources.remove(&old);
            }
        }
        sources.entry(key).or_insert_with(|| Arc::new(Self::new(Arc::new(Jar::default())))).clone()
    }

    // Seed once per saved login. Reapplying the snapshot on every request
    // would overwrite cookies rotated by the server during the session.
    pub(super) fn for_front_guard(&self, source: &BookSource) -> Arc<Self> {
        let base = self.for_source(&source.id, &source.url);
        let mut slot = base.authenticated.lock().unwrap_or_else(|e| e.into_inner());
        if source.cookies.is_empty() {
            *slot = None;
            return base.clone();
        }
        if let Some((saved, session)) = slot.as_ref() {
            if saved == &source.cookies {
                return session.clone();
            }
        }
        let jar = Arc::new(Jar::default());
        super::siteguard::jar_store_cookies(&jar, &source.url, &source.cookies);
        let session = Arc::new(Self::new(jar));
        *slot = Some((source.cookies.clone(), session.clone()));
        session
    }

    pub(crate) fn forget_source(&self, id: &str) {
        self.sources.lock().unwrap_or_else(|e| e.into_inner()).retain(|(key, _), _| key != id);
    }

    pub fn new(jar: Arc<Jar>) -> Self {
        Self {
            session: Mutex::new(None),
            sources: Default::default(),
            authenticated: Default::default(),
            reading_client: std::sync::OnceLock::new(),
            jar,
        }
    }
}

pub fn b64url(data: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(data)
}

fn decode_b64url(text: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(text.trim().trim_end_matches('='))
        .map_err(|e| format!("base64url 解码失败: {}", e))
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut buf = vec![0u8; len];
    OsRng.fill_bytes(&mut buf);
    buf
}

fn cookie_value(jar: &Jar, base_url: &str, name: &str) -> String {
    let Ok(base) = Url::parse(&format!("{}/", base_url.trim_end_matches('/'))) else {
        return String::new();
    };
    let Some(header) = jar.cookies(&base) else {
        return String::new();
    };
    let Ok(raw) = header.to_str() else {
        return String::new();
    };
    for part in raw.split(';') {
        let kv = part.trim();
        if let Some((k, v)) = kv.split_once('=') {
            if k.trim() == name {
                return v.trim().to_string();
            }
        }
    }
    String::new()
}

fn user_agent(source: &BookSource) -> String {
    source
        .header
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| DEFAULT_UA.to_string())
}

fn timeout_for(source: &BookSource) -> Duration {
    Duration::from_millis(source.timeout_ms.unwrap_or(30000).clamp(3000, 300000))
}

fn apply_source_headers(
    mut builder: reqwest::RequestBuilder,
    source: &BookSource,
    config: &FrontGuardConfig,
    token: &str,
    referer: &str,
) -> reqwest::RequestBuilder {
    let ua = user_agent(source);
    builder = builder.header("User-Agent", ua.clone());
    for (k, v) in &source.header {
        if !k.eq_ignore_ascii_case("user-agent") {
            builder = builder.header(k, v);
        }
    }
    builder = builder
        .header("Accept-Language", "zh-CN,zh;q=0.9")
        .header("Referer", referer)
        .header("Origin", config.base_url.trim_end_matches('/'))
        .header("X-Requested-With", "XMLHttpRequest")
        .header("Accept", "application/json")
        .header("X-Browser-Token", token);
    builder
}

async fn renew_token(
    client: &Client,
    jar: &Jar,
    source: &BookSource,
    session: &mut FrontGuardSession,
    referer: &str,
    force: bool,
) -> Result<String, String> {
    let url = format!("{}{}", session.base_url, session.config.renew_path);
    let mut last_err = String::new();
    for attempt in 0..4 {
        // 首次取 token 时可复用已有 Cookie；服务端明确要求续期时必须真正请求 renew，
        // 否则会把同一个过期 token 原样带回去，续期与滑块分支永远不会执行。
        let existing = cookie_value(jar, &session.base_url, "novel_browser_token");
        if !force && !existing.is_empty() {
            if !session.token.is_empty() && session.token != existing {
                session.registered = false;
                session.verified = false;
            }
            session.token = existing.clone();
            return Ok(existing);
        }
        let builder = client
            .post(&url)
            .timeout(timeout_for(source))
            .header("User-Agent", user_agent(source))
            .header("Accept", "application/json")
            .header("Referer", referer)
            .header("Origin", session.base_url.clone())
            .header("X-Requested-With", "XMLHttpRequest")
            .header("X-Browser-Token", existing.clone());
        match builder.send().await {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                let mut token = cookie_value(jar, &session.base_url, "novel_browser_token");
                // 强制续期时旧 Cookie 仍会留在 Jar 中，只有确实换了新值才算续期成功。
                if !token.is_empty() && (!force || token != existing) {
                    if !session.token.is_empty() && session.token != token {
                        session.registered = false;
                        session.verified = false;
                    }
                    session.token = token.clone();
                    return Ok(token);
                }
                let json: Option<Value> = serde_json::from_str(&text).ok();
                let captcha_required = json
                    .as_ref()
                    .and_then(|v| v.get("captchaRequired"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if captcha_required {
                    // 服务端在响应里给出本次滑块的用途绑定，原样回传。
                    let purpose = json
                        .as_ref()
                        .and_then(|v| v.get("purpose"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    // 新会话首次续期常需过滑块：验证通过后服务端会直接 Set-Cookie novel_browser_token
                    match solve_captcha(client, source, session, referer, &purpose).await {
                        Ok(()) => {
                            token = cookie_value(jar, &session.base_url, "novel_browser_token");
                            if !token.is_empty() && (!force || token != existing) {
                                session.token = token.clone();
                                session.registered = true;
                                session.verified = true;
                                return Ok(token);
                            }
                            last_err = "滑块验证已通过但未获得新的 novel_browser_token".into();
                        }
                        Err(e) => last_err = e,
                    }
                } else if force && !existing.is_empty() && token == existing {
                    last_err = format!(
                        "续期接口未签发新 token（HTTP {}，{} 字节）：{}",
                        status,
                        text.len(),
                        snippet(&text)
                    );
                } else {
                    last_err = format!(
                        "续期失败 HTTP {}（{} 字节）：{}",
                        status,
                        text.len(),
                        snippet(&text)
                    );
                }
            }
            Err(e) => last_err = format!("续期请求失败: {}", e),
        }
        if attempt < 3 {
            tokio::time::sleep(Duration::from_millis(220)).await;
        }
    }
    Err(last_err)
}

async fn register_key(
    client: &Client,
    source: &BookSource,
    session: &mut FrontGuardSession,
    referer: &str,
) -> Result<(), String> {
    // 真实浏览器在首次进入阅读页时还没有 novel_browser_token，
    // 仍会先注册 P-256 证明密钥并完成 proof，再由 /browser/renew 签发 token。
    let vk = session.signing_key.verifying_key();
    let point = vk.to_encoded_point(false);
    let bytes = point.as_bytes();
    if bytes.len() != 65 {
        return Err("生成 P-256 公钥失败".into());
    }
    let public_jwk = json!({
        "kty": "EC",
        "crv": "P-256",
        "x": b64url(&bytes[1..33]),
        "y": b64url(&bytes[33..65]),
    });
    let body = json!({
        "publicKey": public_jwk,
        "requestSecret": b64url(&session.secret),
    });
    let url = format!("{}{}", session.base_url, session.config.register_path);
    let token = session.token.clone();
    let builder = apply_source_headers(client.post(&url), source, &session.config, &token, referer)
        .timeout(timeout_for(source))
        .header("Content-Type", "application/json")
        .json(&body);
    let mut last_err = String::new();
    for attempt in 0..3 {
        match builder
            .try_clone()
            .ok_or_else(|| "请求体无法克隆".to_string())?
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                let parsed: Option<Value> = serde_json::from_str(&text).ok();
                let code_ok = parsed
                    .as_ref()
                    .and_then(|v| v.get("code"))
                    .and_then(|c| c.as_i64())
                    .map(|c| c == 200)
                    .unwrap_or(false);
                if status.is_success() && code_ok {
                    session.registered = true;
                    return Ok(());
                }
                last_err = format!("注册浏览器证明失败 HTTP {}：{}", status, snippet(&text));
            }
            Err(e) => last_err = format!("注册浏览器证明请求失败: {}", e),
        }
        if attempt < 2 {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
    let _ = decode_b64url;
    Err(last_err)
}

fn snippet(text: &str) -> String {
    let compact = text.split_whitespace().collect::<Vec<_>>().join(" ");
    compact.chars().take(220).collect()
}

fn build_environment(source: &BookSource) -> Value {
    let ua = user_agent(source);
    let (platform, mobile) = if cfg!(target_os = "android") {
        ("Linux armv8l", true)
    } else if cfg!(target_os = "windows") {
        ("Win32", false)
    } else if cfg!(target_os = "macos") {
        ("MacIntel", false)
    } else {
        ("Linux x86_64", false)
    };
    let (sw, sh, ratio): (i32, i32, f64) = if mobile {
        (412, 915, 2.625)
    } else {
        (1920, 1080, 1.0)
    };
    json!({
        "userAgent": ua,
        "platform": platform,
        "languages": ["zh-CN", "zh"],
        "hardwareConcurrency": 8,
        "deviceMemory": 8,
        "maxTouchPoints": if mobile { 5 } else { 0 },
        "webdriver": false,
        "timezone": "Asia/Shanghai",
        "tzOffset": -480,
        "screen": {
            "width": sw,
            "height": sh,
            "availWidth": sw,
            "availHeight": sh - 80,
            "outerWidth": if mobile { sw } else { 1280 },
            "outerHeight": if mobile { sh } else { 900 },
            "colorDepth": 24,
            "pixelRatio": ratio,
        },
        "webgl": {
            "vendor": "Google Inc. (AMD)",
            "renderer": if mobile { "Adreno (TM) 740" } else { "ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)" },
        },
        "canvas": "4f1e2c3d9a8b7c6",
        "plugins": 5,
        "chrome": true,
        "uaData": {
            "mobile": mobile,
            "platform": if mobile { "Android" } else { "Windows" },
            "brands": [
                { "brand": "Chromium", "version": "143" },
                { "brand": "Google Chrome", "version": "143" }
            ]
        },
        "media": { "h264": true, "aac": true, "webm": true },
        "css": { "grid": true, "backdropFilter": true, "aspectRatio": true }
    })
}

async fn prove(
    client: &Client,
    source: &BookSource,
    session: &mut FrontGuardSession,
    referer: &str,
) -> Result<(), String> {
    let token = session.token.clone();
    let env_value = build_environment(source);
    let env_b64 = b64url(env_value.to_string().as_bytes());
    let mut last_err = String::new();
    for attempt in 0..6 {
        if session.token != token {
            return Err("浏览器凭证在验证过程中发生变化".into());
        }
        let challenge_url = format!("{}{}", session.base_url, session.config.challenge_path);
        let challenge_resp = apply_source_headers(
            client.get(&challenge_url),
            source,
            &session.config,
            &token,
            referer,
        )
        .timeout(Duration::from_millis(
            source.timeout_ms.unwrap_or(30000).min(30000),
        ))
        .send()
        .await;
        let response = match challenge_resp {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("获取 proof challenge 失败: {}", e);
                tokio::time::sleep(Duration::from_millis(600)).await;
                continue;
            }
        };
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        if !status.is_success() {
            last_err = format!("proof challenge HTTP {}：{}", status, snippet(&text));
            tokio::time::sleep(Duration::from_millis(600)).await;
            continue;
        }
        let body: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => {
                last_err = format!("proof challenge 返回非 JSON：{}", snippet(&text));
                tokio::time::sleep(Duration::from_millis(600)).await;
                continue;
            }
        };
        let data = body.get("data").cloned().unwrap_or(Value::Null);
        let Some(challenge) = data.get("challenge").and_then(|v| v.as_str()) else {
            last_err = format!("proof challenge 缺少 challenge：{}", snippet(&text));
            tokio::time::sleep(Duration::from_millis(600)).await;
            continue;
        };
        if let Some(server_time) = data.get("serverTime").and_then(|v| v.as_f64()) {
            let offset = server_time - now_secs();
            if offset.is_finite() && offset.abs() < 86400.0 {
                session.offset_secs = offset;
            }
        }
        let input = format!("{}.{}", challenge, env_b64);
        let signature: Signature = session.signing_key.sign(input.as_bytes());
        let sig_bytes = signature.to_bytes();
        let payload = json!({
            "challenge": challenge,
            "environment": env_b64,
            "signature": b64url(sig_bytes.as_ref()),
        });
        let verify_url = format!("{}{}", session.base_url, session.config.verify_path);
        let vr = apply_source_headers(
            client.post(&verify_url),
            source,
            &session.config,
            &token,
            referer,
        )
        .timeout(Duration::from_millis(
            source.timeout_ms.unwrap_or(30000).min(30000),
        ))
        .header("Content-Type", "application/json")
        .json(&payload)
        .send()
        .await;
        match vr {
            Ok(resp) => {
                let vstatus = resp.status();
                let vtext = resp.text().await.unwrap_or_default();
                let vjson: Option<Value> = serde_json::from_str(&vtext).ok();
                let code = vjson
                    .as_ref()
                    .and_then(|v| v.get("code"))
                    .and_then(|c| c.as_i64());
                if vstatus.is_success() && code == Some(200) {
                    session.verified = true;
                    return Ok(());
                }
                // 站点在 proof verify 也会下发 captchaRequired：此时必须先过滑块再重试证明，
                // 否则会一直拿同一份失败响应空转到超时。
                let captcha_required = vjson
                    .as_ref()
                    .and_then(|v| v.get("captchaRequired"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if captcha_required && attempt < 5 {
                    let purpose = vjson
                        .as_ref()
                        .and_then(|v| v.get("purpose"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    match solve_captcha(client, source, session, referer, &purpose).await {
                        Ok(()) => {
                            session.registered = true;
                            last_err = "滑块已通过，重试浏览器证明".into();
                            continue;
                        }
                        Err(e) => last_err = e,
                    }
                } else {
                    last_err = format!("proof verify HTTP {}：{}", vstatus, snippet(&vtext));
                }
            }
            Err(e) => last_err = format!("proof verify 请求失败: {}", e),
        }
        if attempt < 5 {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
    Err(last_err)
}

async fn solve_captcha(
    client: &Client,
    source: &BookSource,
    session: &mut FrontGuardSession,
    referer: &str,
    purpose: &str,
) -> Result<(), String> {
    let token = session.token.clone();
    let mut last_err = String::new();
    for attempt in 0..3 {
        let slide_url = format!(
            "{}{}",
            session.base_url, session.config.captcha_challenge_path
        );
        let resp = apply_source_headers(
            client.get(&slide_url),
            source,
            &session.config,
            &token,
            referer,
        )
        .timeout(timeout_for(source))
        .send()
        .await
        .map_err(|e| format!("获取滑块验证码失败: {}", e))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            last_err = format!("滑块验证码 HTTP {}：{}", status, snippet(&text));
            continue;
        }
        let body: Value = serde_json::from_str(&text)
            .map_err(|_| format!("滑块验证码返回非 JSON：{}", snippet(&text)))?;
        let data = body.get("data").cloned().unwrap_or(Value::Null);
        let id = data.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let master = data
            .get("masterImage")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let tile = data.get("tileImage").and_then(|v| v.as_str()).unwrap_or("");
        let tile_y = data.get("tileY").and_then(|v| v.as_f64()).unwrap_or(0.0);
        // 服务端下发的绑定值必须原样回传，否则 verify 判为未通过（403）。
        let book_id = data.get("bookId").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() || master.is_empty() || tile.is_empty() {
            last_err = format!("滑块验证码数据不完整：{}", snippet(&text));
            continue;
        }
        let target_x = match solve_slide(master, tile, tile_y) {
            Ok(x) => x,
            Err(e) => {
                last_err = e;
                continue;
            }
        };
        let payload = build_payload_with(id, target_x, tile_y, book_id, purpose);
        let verify_url = format!("{}{}", session.base_url, session.config.captcha_verify_path);
        let vr = apply_source_headers(
            client.post(&verify_url),
            source,
            &session.config,
            &token,
            referer,
        )
        .timeout(timeout_for(source))
        .header("Content-Type", "application/json")
        .json(&payload)
        .send()
        .await;
        match vr {
            Ok(resp) => {
                let vstatus = resp.status();
                let vtext = resp.text().await.unwrap_or_default();
                let vjson: Option<Value> = serde_json::from_str(&vtext).ok();
                let code = vjson
                    .as_ref()
                    .and_then(|v| v.get("code"))
                    .and_then(|c| c.as_i64());
                if vstatus.is_success() && code == Some(200) {
                    return Ok(());
                }
                last_err = format!("滑块验证失败 HTTP {}：{}", vstatus, snippet(&vtext));
            }
            Err(e) => last_err = format!("滑块验证请求失败: {}", e),
        }
        if attempt < 2 {
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
    }
    Err(last_err)
}

pub struct FrontGuardContent {
    pub title: String,
    pub content_html: String,
    pub book_id: String,
    pub index_id: String,
}

fn parse_bootstrap(html: &str) -> Option<(String, String)> {
    let re = regex::Regex::new(r#"(?s)id="readPageBootstrap">(.*?)</script>"#).ok()?;
    let caps = re.captures(html)?;
    let value: Value = serde_json::from_str(caps.get(1)?.as_str()).ok()?;
    let book_id = value
        .pointer("/book/id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let index_id = value
        .pointer("/bookIndex/id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if book_id.is_empty() || index_id.is_empty() {
        None
    } else {
        Some((book_id, index_id))
    }
}

fn parse_ids_from_url(chapter_url: &str) -> Option<(String, String)> {
    let parsed = Url::parse(chapter_url).ok()?;
    let segs: Vec<&str> = parsed.path().split('/').filter(|s| !s.is_empty()).collect();
    for i in 0..segs.len() {
        if segs[i] == "book" && i + 2 < segs.len() {
            let book_id = segs[i + 1].to_string();
            let index_id = segs[i + 2].trim_end_matches(".html").to_string();
            if !book_id.is_empty() && !index_id.is_empty() {
                return Some((book_id, index_id));
            }
        }
    }
    None
}

/// 服务端仅在“顶层导航”请求（带 Sec-Fetch-Dest/Mode 等浏览器导航头）时，
/// 才会在 readPageBootstrap 中下发 readSession 并写入 novel_read_grant Cookie。
/// 缺少这些头时章节页仍然返回 200，但正文接口会一直报 readSessionRequired。
fn browser_nav_headers(mut req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    req = req
        .header(
            "Accept",
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        )
        .header("Accept-Language", "zh-CN,zh;q=0.9")
        .header("Sec-Fetch-Dest", "document")
        .header("Sec-Fetch-Mode", "navigate")
        .header("Sec-Fetch-Site", "same-origin")
        .header("Sec-Fetch-User", "?1")
        .header("Upgrade-Insecure-Requests", "1")
        .header("Cache-Control", "no-cache");
    req
}

fn parse_read_session(html: &str) -> String {
    let Ok(re) = regex::Regex::new(r#"(?s)id="readPageBootstrap">(.*?)</script>"#) else {
        return String::new();
    };
    let Some(caps) = re.captures(html) else {
        return String::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(caps.get(1).map(|m| m.as_str()).unwrap_or(""))
    else {
        return String::new();
    };
    value
        .get("readSession")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

async fn fetch_chapter_page(
    client: &Client,
    source: &BookSource,
    url: &str,
) -> Result<String, String> {
    let mut last_err = String::new();
    let retries = source.max_retries.unwrap_or(2).min(4);
    for attempt in 0..=retries {
        let mut req = browser_nav_headers(
            client
                .get(url)
                .timeout(timeout_for(source))
                .header("User-Agent", user_agent(source)),
        );
        for (k, v) in &source.header {
            if !k.eq_ignore_ascii_case("user-agent") {
                req = req.header(k, v);
            }
        }
        match req.send().await {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                if status.is_success() && text.len() > 200 {
                    return Ok(text);
                }
                last_err = format!("章节页 HTTP {}（{} 字节）", status, text.len());
            }
            Err(e) => last_err = format!("章节页请求失败: {}", e),
        }
        if attempt < retries {
            tokio::time::sleep(Duration::from_millis(650)).await;
        }
    }
    Err(last_err)
}

/// 原生抓取书海阁（FrontGuard）章节正文。
pub async fn fetch_content(
    client: &Client,
    guard: &GuardState,
    source: &BookSource,
    chapter_url: &str,
) -> Result<FrontGuardContent, String> {
    let config = source
        .front_guard
        .clone()
        .ok_or_else(|| "书源未配置 FrontGuard 适配".to_string())?;

    // 1. 打开章节页，获取 bootstrap id（首次无 Cookie 时通常还没有 readSession）
    let page_html = fetch_chapter_page(client, source, chapter_url).await?;
    let (book_id, index_id) = parse_bootstrap(&page_html)
        .or_else(|| parse_ids_from_url(chapter_url))
        .ok_or_else(|| "无法从章节页解析 bookId / bookIndexId".to_string())?;
    let mut read_session = parse_read_session(&page_html);

    let mut guard_lock = guard.session.lock().await;
    if guard_lock
        .as_ref()
        .map(|s| s.base_url != config.base_url.trim_end_matches('/'))
        .unwrap_or(true)
    {
        *guard_lock = Some(FrontGuardSession::new(&config));
    }
    let session = guard_lock.as_mut().unwrap();

    // 2. 真实浏览器顺序：先注册 P-256 密钥并完成 proof，再续期 token（可能触发滑块验证）
    let mut token = cookie_value(&guard.jar, &session.base_url, "novel_browser_token");
    if token.is_empty() && !session.token.is_empty() {
        session.token.clear();
        session.registered = false;
        session.verified = false;
    } else if !token.is_empty() && session.token != token {
        session.token = token.clone();
        session.registered = false;
        session.verified = false;
    }
    if !session.registered {
        register_key(client, source, session, chapter_url).await?;
    }
    if !session.verified {
        prove(client, source, session, chapter_url).await?;
    }
    if session.token.is_empty() {
        token = renew_token(client, &guard.jar, source, session, chapter_url, false).await?;
        session.token = token.clone();
    }

    // 3. 带证明 Cookie / token 并模拟浏览器顶层导航再取一次章节页，服务端才会下发 readSession
    if read_session.is_empty() {
        if let Ok(html) = fetch_chapter_page(client, source, chapter_url).await {
            read_session = parse_read_session(&html);
        }
    }

    let api_path = format!(
        "{}?bookId={}&bookIndexId={}&contentFormat=html",
        config.chapter_api_path, book_id, index_id
    );
    let mut retry_header: Option<&'static str> = None;
    let mut last_err = String::new();
    let mut session_refreshes = 0;
    let mut renew_retried = false;

    for _attempt in 0..5 {
        token = cookie_value(&guard.jar, &session.base_url, "novel_browser_token");
        if token.is_empty() {
            token = renew_token(client, &guard.jar, source, session, chapter_url, false).await?;
        }
        if session.token != token {
            session.token = token.clone();
            session.registered = false;
            session.verified = false;
        }
        if !session.registered {
            register_key(client, source, session, chapter_url).await?;
        }
        if !session.verified {
            prove(client, source, session, chapter_url).await?;
        }
        let ts = ((now_secs() + session.offset_secs).floor() as i64).to_string();
        let nonce = b64url(&random_bytes(18));
        let mut mac = HmacSha256::new_from_slice(&session.secret)
            .map_err(|_| "初始化 HMAC 失败".to_string())?;
        mac.update(format!("GET\n{}\n{}\n{}", api_path, ts, nonce).as_bytes());
        let signature = b64url(&mac.finalize().into_bytes());
        let url = format!("{}{}", session.base_url, api_path);
        let mut builder = apply_source_headers(
            client.get(&url),
            source,
            &session.config,
            &session.token,
            chapter_url,
        )
        .timeout(timeout_for(source))
        .header("X-Browser-Proof-Time", &ts)
        .header("X-Browser-Proof-Nonce", &nonce)
        .header("X-Browser-Proof-Signature", signature)
        .header("Accept", "application/json, text/plain, */*");
        if !read_session.is_empty() {
            builder = builder.header("X-Read-Session", &read_session);
        }
        if let Some(kind) = retry_header.take() {
            builder = builder.header("X-Front-Retry", kind);
        }
        match builder.send().await {
            Ok(resp) => {
                let status = resp.status();
                let renew_header = resp
                    .headers()
                    .get("x-browser-renew")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let text = resp.text().await.unwrap_or_default();
                let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                if status.is_success() && body.get("code").and_then(|v| v.as_i64()) == Some(200) {
                    let data = body.get("data").cloned().unwrap_or(Value::Null);
                    let content_html = data
                        .get("contentHtml")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let title = data
                        .pointer("/bookIndex/indexName")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if content_html.trim().is_empty() {
                        last_err = "接口返回成功但 contentHtml 为空".into();
                        continue;
                    }
                    return Ok(FrontGuardContent {
                        title,
                        content_html,
                        book_id,
                        index_id,
                    });
                }
                let flag_captcha = body
                    .get("captchaRequired")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let flag_proof = body
                    .get("browserProofRequired")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let flag_read_session = body
                    .get("readSessionRequired")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let msg = body.get("msg").and_then(|v| v.as_str()).unwrap_or("");
                if status.as_u16() == 403 && flag_captcha {
                    let purpose = body
                        .get("purpose")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    solve_captcha(client, source, session, chapter_url, &purpose).await?;
                    retry_header = Some("slider");
                    continue;
                }
                if status.as_u16() == 403 && flag_proof {
                    session.verified = false;
                    prove(client, source, session, chapter_url).await?;
                    retry_header = Some("proof");
                    continue;
                }
                if flag_read_session || msg.contains("阅读会话") || msg.contains("刷新页面")
                {
                    if session_refreshes < 2 {
                        session_refreshes += 1;
                        if let Ok(html) = fetch_chapter_page(client, source, chapter_url).await {
                            let fresh = parse_read_session(&html);
                            if !fresh.is_empty() {
                                read_session = fresh;
                                continue;
                            }
                        }
                    }
                    last_err = format!("阅读会话获取失败：HTTP {} {}", status, snippet(&text));
                    break;
                }
                if renew_header == "1" || msg.contains("过期") || msg.contains("凭证") {
                    if !renew_retried {
                        renew_retried = true;
                        token = renew_token(client, &guard.jar, source, session, chapter_url, true)
                            .await?;
                        session.token = token;
                        retry_header = Some("renew");
                        continue;
                    }
                    last_err = format!("浏览器 token 续期后仍被拒绝：{}", snippet(&text));
                    break;
                }
                if status.as_u16() == 403 {
                    if !renew_retried {
                        // 只在确属 403 且未续期过时尝试一次续期，避免原来的 6 次重试拖到 1 分钟
                        renew_retried = true;
                        token = renew_token(client, &guard.jar, source, session, chapter_url, true)
                            .await?;
                        session.token = token;
                        retry_header = Some("renew");
                        continue;
                    }
                    last_err = format!("正文接口 HTTP {}：{}", status, snippet(&text));
                    break;
                }
                last_err = format!("正文接口 HTTP {}：{}", status, snippet(&text));
                break;
            }
            Err(e) => {
                last_err = format!("正文接口请求失败: {}", e);
                break;
            }
        }
    }
    Err(format!("章节正文抓取失败：{}", last_err))
}

pub struct FrontGuardTocPage {
    pub html: String,
    pub total: Option<usize>,
    pub count: usize,
}

/// Fetch one directory API page through the same signed FrontGuard session
/// used for chapters. The caller keeps HostScheduler pacing between pages.
pub async fn fetch_toc_page(
    client: &Client,
    guard: &GuardState,
    source: &BookSource,
    toc_url: &str,
    curr: u32,
) -> Result<FrontGuardTocPage, String> {
    let config = source
        .front_guard
        .clone()
        .ok_or_else(|| "书源未配置 FrontGuard 适配".to_string())?;
    let toc_api = config.toc_api_path.as_deref().map(str::trim).unwrap_or("");
    if !toc_api.starts_with('/') {
        return Err("目录接口路径必须以 / 开头".into());
    }
    let book_id = toc_book_id(toc_url).ok_or("无法从目录地址解析 bookId")?;
    let limit = config.toc_api_limit.unwrap_or(5000).clamp(1, 50_000);
    let mut guard_lock = guard.session.lock().await;
    if guard_lock
        .as_ref()
        .map(|s| s.base_url != config.base_url.trim_end_matches('/'))
        .unwrap_or(true)
    {
        *guard_lock = Some(FrontGuardSession::new(&config));
    }
    let session = guard_lock.as_mut().unwrap();
    let mut token = cookie_value(&guard.jar, &session.base_url, "novel_browser_token");
    if token.is_empty() && !session.token.is_empty() {
        session.token.clear();
        session.registered = false;
        session.verified = false;
    } else if !token.is_empty() && session.token != token {
        session.token = token.clone();
        session.registered = false;
        session.verified = false;
    }
    if !session.registered {
        register_key(client, source, session, toc_url).await?;
    }
    if !session.verified {
        prove(client, source, session, toc_url).await?;
    }
    if session.token.is_empty() {
        token = renew_token(
            client,
            &guard.jar,
            source,
            session,
            toc_url,
            false,
        )
        .await?;
        session.token = token;
    }

    let path = toc_api_path(&config, &book_id, curr, limit);
    let body = signed_api_json(client, &guard.jar, source, session, toc_url, &path)
        .await
        .map_err(|e| format!("第 {curr} 页：{e}"))?;
    let data = body.get("data").ok_or("目录接口响应缺少 data")?;
    let list = data
        .get("list")
        .and_then(Value::as_array)
        .or_else(|| data.as_array())
        .ok_or("目录接口响应缺少 data.list")?;
    let total = data
        .get("total")
        .and_then(Value::as_u64)
        .map(|n| n as usize);
    let count = list.len();
    let html = if count == 0 {
        String::new()
    } else {
        render_toc_html(&book_id, list)?
    };
    Ok(FrontGuardTocPage { html, total, count })
}

fn toc_book_id(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    let path = url.path();
    let rest = path
        .strip_prefix("/book/indexList-")
        .or_else(|| path.strip_prefix("/book/indexList/"))?;
    let id = rest.split(['.', '/']).next()?;
    (!id.is_empty() && id.chars().all(|c| c.is_ascii_digit())).then(|| id.to_string())
}

fn escape_html_text(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn toc_api_path(config: &FrontGuardConfig, book_id: &str, curr: u32, limit: u32) -> String {
    let path = config.toc_api_path.as_deref().unwrap_or("").trim();
    let sep = if path.contains('?') { '&' } else { '?' };
    format!(
        "{path}{sep}bookId={book_id}&indexId=&curr={curr}&limit={limit}&orderBy=index_num%20asc"
    )
}

fn render_toc_html(book_id: &str, rows: &[Value]) -> Result<String, String> {
    let mut html = String::from(
        "<!doctype html><html><body><ul id=\"bookIndexList\">",
    );
    let mut written = 0usize;
    for row in rows {
        let id = match row.get("id") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => continue,
        };
        let Some(name) = row.get("indexName").and_then(Value::as_str) else {
            continue;
        };
        if id.is_empty()
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            continue;
        }
        html.push_str(&format!(
            "<li data-index-id=\"{}\"><a href=\"/book/{}/{}.html\">{}</a></li>",
            id,
            book_id,
            id,
            escape_html_text(name)
        ));
        written += 1;
    }
    if written == 0 {
        return Err("目录接口没有返回可用章节".into());
    }
    html.push_str("</ul></body></html>");
    Ok(html)
}

async fn signed_api_json(
    client: &Client,
    jar: &Jar,
    source: &BookSource,
    session: &mut FrontGuardSession,
    referer: &str,
    api_path: &str,
) -> Result<Value, String> {
    let mut retry_header: Option<&'static str> = None;
    let mut renew_retried = false;
    let mut last_err = String::new();
    for _attempt in 0..5 {
        // The server may rotate the browser token after a request. Adopt the
        // new value but keep this proven session; otherwise every directory
        // page would repeat registration and proof unnecessarily.
        let latest_token = cookie_value(jar, &session.base_url, "novel_browser_token");
        if !latest_token.is_empty() {
            session.token = latest_token;
        }
        if !session.registered {
            register_key(client, source, session, referer).await?;
        }
        if !session.verified {
            prove(client, source, session, referer).await?;
        }
        if session.token.is_empty() {
            let fresh = renew_token(client, jar, source, session, referer, false).await?;
            session.token = fresh;
        }
        let ts = ((now_secs() + session.offset_secs).floor() as i64).to_string();
        let nonce = b64url(&random_bytes(18));
        let mut mac = HmacSha256::new_from_slice(&session.secret)
            .map_err(|_| "初始化 HMAC 失败".to_string())?;
        mac.update(format!("GET\n{}\n{}\n{}", api_path, ts, nonce).as_bytes());
        let signature = b64url(&mac.finalize().into_bytes());
        let url = format!("{}{}", session.base_url, api_path);
        let mut builder = apply_source_headers(
            client.get(&url),
            source,
            &session.config,
            &session.token,
            referer,
        )
        .timeout(timeout_for(source))
        .header("X-Browser-Proof-Time", &ts)
        .header("X-Browser-Proof-Nonce", &nonce)
        .header("X-Browser-Proof-Signature", signature)
        .header("Accept", "application/json, text/plain, */*");
        if let Some(kind) = retry_header.take() {
            builder = builder.header("X-Front-Retry", kind);
        }
        match builder.send().await {
            Ok(resp) => {
                let status = resp.status();
                let renew_header = resp
                    .headers()
                    .get("x-browser-renew")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let text = resp.text().await.unwrap_or_default();
                let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                if status.is_success() && body.get("code").and_then(|v| v.as_i64()) == Some(200) {
                    return Ok(body);
                }
                let flag_captcha = body
                    .get("captchaRequired")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let flag_proof = body
                    .get("browserProofRequired")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let msg = body.get("msg").and_then(Value::as_str).unwrap_or("");
                if status.as_u16() == 403 && flag_captcha {
                    let purpose = body.get("purpose").and_then(Value::as_str).unwrap_or("");
                    solve_captcha(client, source, session, referer, purpose).await?;
                    retry_header = Some("slider");
                    continue;
                }
                if status.as_u16() == 403 && flag_proof {
                    session.verified = false;
                    prove(client, source, session, referer).await?;
                    retry_header = Some("proof");
                    continue;
                }
                if renew_header == "1" || msg.contains("过期") || msg.contains("凭证") {
                    if !renew_retried {
                        renew_retried = true;
                        let fresh =
                            renew_token(client, jar, source, session, referer, true).await?;
                        session.token = fresh;
                        retry_header = Some("renew");
                        continue;
                    }
                    last_err = format!("目录接口续期后仍被拒绝：{}", snippet(&text));
                    break;
                }
                if status.as_u16() == 403 && !renew_retried {
                    renew_retried = true;
                    let fresh =
                        renew_token(client, jar, source, session, referer, true).await?;
                    session.token = fresh;
                    retry_header = Some("renew");
                    continue;
                }
                last_err = format!("目录接口 HTTP {}：{}", status, snippet(&text));
                break;
            }
            Err(e) => {
                last_err = format!("目录接口请求失败: {}", e);
                break;
            }
        }
    }
    Err(format!("目录接口请求失败：{last_err}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn test_source(base_url: &str) -> BookSource {
        let raw = json!({
            "bookSourceName": "front-guard-test",
            "bookSourceUrl": base_url,
        });
        let (mut source, _) = crate::rules::legado::convert_legado(&raw).expect("转换测试书源");
        source.timeout_ms = Some(3_000);
        source
    }

    #[test]
    fn front_guard_restores_and_rotates_saved_login_per_source() {
        let root = GuardState::new(Arc::new(Jar::default()));
        let mut source = test_source("https://book.example.org");
        source.cookies.push(SavedCookie {
            name: "session".into(), value: "first".into(), origin: "login".into(),
            domain: "book.example.org".into(), path: Some("/api".into()), ..Default::default()
        });
        let api = "https://book.example.org/api/read";
        let read = |s: &BookSource| cookie_value(&root.for_front_guard(s).jar, api, "session");
        let session = root.for_front_guard(&source);
        assert_eq!(read(&source), "first");
        assert_eq!(cookie_value(&session.jar, &source.url, "session"), "");
        assert_eq!(cookie_value(&session.jar, "https://other.example.org/api/read", "session"), "");
        session.jar.add_cookie_str("session=rotated; Path=/api", &Url::parse(api).unwrap());
        assert_eq!(read(&source), "rotated");
        let mut other = source.clone();
        other.id.push_str("-other");
        other.cookies.clear();
        assert_eq!(read(&other), "");
        source.cookies[0].value = "second".into();
        assert_eq!(read(&source), "second");
        source.cookies.clear();
        assert_eq!(read(&source), "");
    }

    fn test_session(base_url: &str) -> FrontGuardSession {
        let config = FrontGuardConfig {
            base_url: base_url.to_string(),
            ..Default::default()
        };
        let mut session = FrontGuardSession::new(&config);
        session.token = "stale".into();
        session
    }

    fn spawn_renew_server(
        requests: usize,
        set_cookie: Option<&'static str>,
    ) -> (String, Arc<AtomicUsize>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("监听测试端口");
        let base_url = format!("http://{}", listener.local_addr().expect("读取测试端口"));
        let hits = Arc::new(AtomicUsize::new(0));
        let server_hits = hits.clone();
        let handle = std::thread::spawn(move || {
            for _ in 0..requests {
                let (mut stream, _) = listener.accept().expect("接受续期请求");
                server_hits.fetch_add(1, Ordering::SeqCst);
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .expect("设置读取超时");
                let mut request = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let read = stream.read(&mut buf).expect("读取续期请求");
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buf[..read]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                let request = String::from_utf8_lossy(&request).to_ascii_lowercase();
                assert!(
                    request.starts_with("post /browser/renew "),
                    "request={request}"
                );
                assert!(
                    request.contains("x-browser-token: stale"),
                    "request={request}"
                );

                let body = r#"{"code":200}"#;
                let cookie = set_cookie
                    .map(|value| format!("Set-Cookie: {value}\r\n"))
                    .unwrap_or_default();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n{cookie}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .expect("写入续期响应");
            }
        });
        (base_url, hits, handle)
    }

    #[tokio::test]
    async fn existing_token_is_reused_without_forcing_renewal() {
        let base_url = "http://127.0.0.1:9";
        let jar = Arc::new(Jar::default());
        jar.add_cookie_str(
            "novel_browser_token=stale; Path=/",
            &Url::parse(&format!("{base_url}/")).expect("解析测试地址"),
        );
        let client = Client::builder()
            .cookie_provider(jar.clone())
            .build()
            .expect("创建测试客户端");
        let source = test_source(base_url);
        let mut session = test_session(base_url);

        let token = renew_token(
            &client,
            jar.as_ref(),
            &source,
            &mut session,
            &format!("{base_url}/book/1/2.html"),
            false,
        )
        .await
        .expect("复用已有 token");

        assert_eq!(token, "stale");
        assert_eq!(session.token, "stale");
    }

    #[tokio::test]
    async fn forced_renewal_requests_and_rotates_existing_token() {
        let (base_url, hits, server) =
            spawn_renew_server(1, Some("novel_browser_token=fresh; Path=/"));
        let jar = Arc::new(Jar::default());
        jar.add_cookie_str(
            "novel_browser_token=stale; Path=/",
            &Url::parse(&format!("{base_url}/")).expect("解析测试地址"),
        );
        let client = Client::builder()
            .cookie_provider(jar.clone())
            .build()
            .expect("创建测试客户端");
        let source = test_source(&base_url);
        let mut session = test_session(&base_url);

        let token = renew_token(
            &client,
            jar.as_ref(),
            &source,
            &mut session,
            &format!("{base_url}/book/1/2.html"),
            true,
        )
        .await
        .expect("强制续期");

        server.join().expect("测试服务结束");
        assert_eq!(token, "fresh");
        assert_eq!(session.token, "fresh");
        assert!(!session.registered);
        assert!(!session.verified);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn forced_renewal_does_not_accept_the_same_stale_token() {
        let (base_url, hits, server) = spawn_renew_server(4, None);
        let jar = Arc::new(Jar::default());
        jar.add_cookie_str(
            "novel_browser_token=stale; Path=/",
            &Url::parse(&format!("{base_url}/")).expect("解析测试地址"),
        );
        let client = Client::builder()
            .cookie_provider(jar.clone())
            .build()
            .expect("创建测试客户端");
        let source = test_source(&base_url);
        let mut session = test_session(&base_url);

        let err = renew_token(
            &client,
            jar.as_ref(),
            &source,
            &mut session,
            &format!("{base_url}/book/1/2.html"),
            true,
        )
        .await
        .expect_err("未签发新 token 时必须失败");

        server.join().expect("测试服务结束");
        assert!(err.contains("未签发新 token"), "err={err}");
        assert_eq!(session.token, "stale");
        assert_eq!(hits.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn toc_api_helpers_parse_ids_and_escape_rows() {
        assert_eq!(
            toc_book_id("https://book.washai.net/book/indexList-1262260513468564078.html").as_deref(),
            Some("1262260513468564078")
        );
        assert_eq!(
            toc_book_id("https://book.washai.net/book/indexList/1262260513468564078/2.html").as_deref(),
            Some("1262260513468564078")
        );
        assert_eq!(toc_book_id("https://book.washai.net/book/1.html"), None);

        let config = FrontGuardConfig {
            toc_api_path: Some("/book/queryIndexList".into()),
            toc_api_limit: Some(5000),
            ..Default::default()
        };
        assert_eq!(
            toc_api_path(&config, "1262260513468564078", 2, 80),
            "/book/queryIndexList?bookId=1262260513468564078&indexId=&curr=2&limit=80&orderBy=index_num%20asc"
        );

        let rows = vec![
            json!({"id": "2039351400475858722", "indexName": "第一章 <雨夜> & 灯火"}),
            json!({"id": "not/a/path", "indexName": "skip"}),
            json!({"id": 2039351400475858723u64, "indexName": "第二章"}),
        ];
        let html = render_toc_html("1262260513468564078", &rows).unwrap();
        assert!(html.contains("data-index-id=\"2039351400475858722\""));
        assert!(html.contains("/book/1262260513468564078/2039351400475858722.html"));
        assert!(html.contains("第一章 &lt;雨夜&gt; &amp; 灯火"));
        assert!(html.contains("data-index-id=\"2039351400475858723\""));
        assert!(!html.contains("not/a/path"));
        assert!(!html.contains("<雨夜>"));
    }

    #[test]
    fn toc_api_html_fits_existing_toc_rules() {
        let html = render_toc_html(
            "1262260513468564078",
            &[json!({"id": "2039351400475858722", "indexName": "第一章 陨落的天才"})],
        )
        .unwrap();
        let doc = scraper::Html::parse_document(&html);
        let rows = crate::rules::extract::select_list(
            &doc,
            "#bookIndexList > li[data-index-id]",
        );
        assert_eq!(rows.len(), 1);
        let link = crate::rules::extract::select_list(&doc, "a").remove(0);
        assert_eq!(link.value().attr("href"), Some("/book/1262260513468564078/2039351400475858722.html"));
        assert_eq!(link.text().collect::<String>(), "第一章 陨落的天才");
    }
}
