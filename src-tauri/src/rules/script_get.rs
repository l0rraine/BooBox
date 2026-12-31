//! Script-initiated HTTP requests (`java.ajax` / `__bb.net.request`).
//! 不复用阅读器已登录的 HTTP 客户端或 Cookie 罐：不附带阅读 Cookie、不跟随跳转、每次连接固定到一个公网地址。
//! 同源匿名只读直接放行；跨站、提交数据、携带 Cookie/Authorization 等请求头或未加密连接由前台弹窗逐条说明后授权。
use super::scheduler::{HostScheduler, Priority, RequestOutcome};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use url::Url;

const MAX_URL: usize = 4096;
const MAX_BODY: usize = 256 * 1024;
const MAX_HEADER_VALUE: usize = 2048;

#[derive(Debug, Default)]
pub(super) struct ScriptRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

pub(super) fn is_public_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(ip) => {
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && !ip.is_multicast()
                && !matches!(
                    ip.octets(),
                    [0, ..]
                        | [100, 64..=127, ..]
                        | [192, 0, 0, _]
                        | [198, 18..=19, ..]
                        | [224..=255, ..]
                )
        }
        std::net::IpAddr::V6(ip) => {
            ip.segments()[0] & 0xe000 == 0x2000
                && ip.segments()[0] != 0x2001
                && ip.segments()[0] != 0x2002
        }
    }
}

/// 代理占位地址（fake-IP）：系统 DNS 被 TUN 接管时常见，此时改用 DoH 查询真实公网地址。
async fn doh_lookup(host: &str) -> Vec<std::net::IpAddr> {
    let client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
    {
        Ok(c) => c,
        Err(_) => return Vec::new(),
    };
    let urls = [
        format!("https://dns.google/resolve?type=A&name={host}"),
        format!("https://cloudflare-dns.com/dns-query?name={host}&type=A"),
    ];
    for url in urls {
        let response = match client
            .get(&url)
            .header(reqwest::header::ACCEPT, "application/dns-json")
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            _ => continue,
        };
        let Ok(data) = response.json::<serde_json::Value>().await else {
            continue;
        };
        let mut ips = Vec::new();
        if let Some(answers) = data["Answer"].as_array() {
            for answer in answers {
                if let Some(ip) = answer["data"]
                    .as_str()
                    .and_then(|s| s.trim().parse::<std::net::IpAddr>().ok())
                {
                    ips.push(ip);
                }
            }
        }
        if !ips.is_empty() {
            return ips;
        }
    }
    Vec::new()
}

pub(super) async fn resolve_public_ip(host: &str, port: u16) -> Result<std::net::IpAddr, String> {
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return if is_public_ip(ip) {
            Ok(ip)
        } else {
            Err("仅支持公网地址".into())
        };
    }
    if let Ok(addrs) = tokio::net::lookup_host((host, port)).await {
        let ips: Vec<_> = addrs.map(|a| a.ip()).collect();
        if !ips.is_empty() && ips.iter().all(|ip| is_public_ip(*ip)) {
            return Ok(ips[0]);
        }
        // Only proxy placeholder ranges may fall back to a fresh public lookup.
        if ips.iter().any(|ip| !matches!(ip, std::net::IpAddr::V4(v4) if matches!(v4.octets(), [198, 18..=19, ..]))) {
            return Err("域名解析包含非公网地址".into());
        }
    }
    // DoH 结果缓存 5 分钟，避免每次脚本请求都重新解析（TUN/fake-IP 环境下 System DNS 不可用）
    static CACHE: OnceLock<Mutex<HashMap<String, (std::net::IpAddr, Instant)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some((ip, at)) = guard.get(host) {
            if at.elapsed() < Duration::from_secs(300) && is_public_ip(*ip) {
                return Ok(*ip);
            }
        }
    }
    let mut resolved = Vec::new();
    for ip in doh_lookup(host).await {
        if is_public_ip(ip) {
            resolved.push(ip);
        }
    }
    if let Some(ip) = resolved.first().copied() {
        if let Ok(mut guard) = cache.lock() {
            if guard.len() > 256 {
                guard.clear();
            }
            guard.insert(host.to_string(), (ip, Instant::now()));
        }
        return Ok(ip);
    }
    Err("仅支持公网书源".into())
}

fn resolve_target(base: &str, raw: &str) -> Result<Url, String> {
    let raw = raw.trim();
    if raw.is_empty()
        || raw.len() > MAX_URL
        || raw.contains(",{")
        || raw.chars().any(char::is_control)
    {
        return Err("脚本请求地址无效".into());
    }
    let url = if raw.starts_with("http://") || raw.starts_with("https://") {
        Url::parse(raw)
    } else {
        Url::parse(base).and_then(|b| b.join(raw))
    }
    .map_err(|_| "脚本请求地址无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.password().is_some()
        || !url.username().is_empty()
        || url.host_str().is_none()
        || url.as_str().len() > MAX_URL
    {
        return Err("脚本请求仅支持匿名 HTTP(S) 地址".into());
    }
    if let Some(host) = url.host_str() {
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
            if !is_public_ip(ip) {
                return Err("脚本请求仅支持公网地址".into());
            }
        }
    }
    Ok(url)
}

/// 连接与报文边界由 HTTP 客户端接管，脚本不能改写这些头。
fn reserved_header(lower: &str) -> bool {
    matches!(
        lower,
        "host"
            | "content-length"
            | "transfer-encoding"
            | "connection"
            | "upgrade"
            | "keep-alive"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "expect"
    )
}

/// 基础头之外、需要在授权弹窗中列出的请求头；其中 Cookie/Authorization/自定义头视为敏感头，单独授权。
fn noted_header(lower: &str) -> Option<bool> {
    if super::search_request::allowed_header(lower) {
        return None;
    }
    Some(!matches!(lower, "referer" | "origin"))
}

struct ScriptHeaders {
    map: reqwest::header::HeaderMap,
    /// (显示名称, 是否敏感)
    noted: Vec<(String, bool)>,
}

fn parse_headers(headers: &[(String, String)]) -> Result<ScriptHeaders, String> {
    let mut map = reqwest::header::HeaderMap::new();
    let mut noted = Vec::new();
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if reserved_header(&lower)
            || name.is_empty()
            || name.len() > 64
            || value.len() > MAX_HEADER_VALUE
            || value.contains(['\r', '\n'])
        {
            return Err(format!("脚本请求头不允许修改或非法: {name}"));
        }
        // Legado 书源常用空 Cookie 占位，直接省略
        if lower == "cookie" && value.trim().is_empty() {
            continue;
        }
        let header_name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| format!("脚本请求头名称无效: {name}"))?;
        let header_value = reqwest::header::HeaderValue::from_str(value)
            .map_err(|_| format!("脚本请求头值无效: {name}"))?;
        map.append(header_name, header_value);
        if let Some(sensitive) = noted_header(&lower) {
            noted.push((name.clone(), sensitive));
        }
    }
    Ok(ScriptHeaders { map, noted })
}

pub(super) struct ScriptResponse {
    pub status: u16,
    pub body: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Gate {
    /// 同源匿名只读，与普通阅读一致
    Silent,
    /// 无界面内核/命令行显式预置授权
    Preauthorized,
    /// 本机长期授权
    Saved,
}

/// 执行一次脚本补充请求，仅回传真实状态和解码后的正文。
pub(super) async fn request(
    scheduler: &HostScheduler,
    id: &str,
    source: &str,
    base: &str,
    req: &ScriptRequest,
) -> Result<ScriptResponse, String> {
    let base = if super::local_data::is_local_data(base) {
        source
    } else {
        base
    };
    let url = resolve_target(base, &req.url)?;
    #[cfg(test)]
    if let Some(scope) = &scheduler.consent.fixture_scope { scope.check(&url)?; }
    let method = if req.method.trim().is_empty() {
        "GET".to_string()
    } else {
        req.method.trim().to_ascii_uppercase()
    };
    if !matches!(method.as_str(), "GET" | "POST" | "HEAD") {
        return Err(format!("脚本请求方法不支持: {method}"));
    }
    if method != "POST" && req.body.is_some() {
        return Err("脚本请求不允许携带正文".into());
    }
    if req.body.as_ref().is_some_and(|b| b.len() > MAX_BODY) {
        return Err("脚本请求正文超过 256 KiB".into());
    }
    let headers = parse_headers(&req.headers)?;
    let same = Url::parse(source).is_ok_and(|site| site.origin() == url.origin());
    let insecure = url.scheme() == "http";
    let sensitive = headers.noted.iter().any(|(_, sensitive)| *sensitive);
    let has_body = req.body.is_some();
    let target = url.origin().ascii_serialization();
    // 同源 HTTPS 的匿名只读请求不询问；其余请求都在弹窗里逐条说明后由用户决定。
    let silent =
        !scheduler.headless && !insecure && same && headers.noted.is_empty() && matches!(method.as_str(), "GET" | "HEAD") && !sensitive && !has_body;
    // 预置授权来自无界面内核/命令行的显式开关，只覆盖安全传输且不带敏感头的请求。
    let preauthorized = !insecure
        && !sensitive
        && scheduler.script_permitted(id, source, &url, &method);
    if insecure && (sensitive || has_body || url.query_pairs().any(|(k, _)| super::local_data::credential_key(&k))) {
        return Err("脚本请求禁止通过 HTTP 发送凭据或正文".into());
    }
    if scheduler.headless && !preauthorized {
        return Err("无界面内核未授权脚本补充请求".into());
    }
    let gate = if silent {
        Gate::Silent
    } else if preauthorized {
        Gate::Preauthorized
    } else {
        match scheduler
            .consent
            .request_permission(
                source,
                &super::consent::ScriptAccess {
                    origin: &target,
                    method: &method,
                    headers: &headers.noted,
                    body: has_body,
                    insecure,
                    same_site: same,
                },
            )
            .await
        {
            Ok(true) => Gate::Saved,
            #[cfg(test)]
            Ok(false) if scheduler.consent.fixture_scope.is_some() => Gate::Silent,
            _ => return Err("脚本请求未获授权".to_string()),
        }
    };
    tokio::time::timeout(Duration::from_secs(12), async {
        let host = url.host_str().ok_or("脚本请求地址缺少主机")?.to_string();
        let host_bare = host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_string();
        let port = url
            .port_or_known_default()
            .unwrap_or(if url.scheme() == "https" { 443 } else { 80 });
        let permit = scheduler.acquire(url.as_str(), Priority::Prefetch).await?;
        let address = resolve_public_ip(&host_bare, port)
            .await
            .map_err(|e| e.to_string())?;
        let still_allowed = match gate {
            Gate::Silent => true,
            Gate::Preauthorized => {
                !insecure
                    && !sensitive
                    && scheduler.script_permitted(id, source, &url, &method)
            }
            Gate::Saved => scheduler.consent.request_allowed(&target, &method, sensitive),
        };
        if !still_allowed {
            return Err("脚本请求未获授权".into());
        }
        let mut builder = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(8));
        if host_bare.parse::<std::net::IpAddr>().is_err() {
            builder = builder.resolve(&host_bare, std::net::SocketAddr::new(address, port));
        }
        let client = builder.build().map_err(|_| "无法建立匿名请求")?;
        let started = Instant::now();
        let mut request = match method.as_str() {
            "POST" => client.post(url.clone()),
            "HEAD" => client.head(url.clone()),
            _ => client.get(url.clone()),
        };
        request = request.headers(headers.map);
        if let Some(body) = &req.body {
            request = request.body(body.clone());
        }
        #[cfg(test)]
        if let Some(scope) = &scheduler.consent.fixture_scope { scope.check(&url)?; }
        scheduler.note_target(id, &url);
        let response = request.send().await.map_err(|e| {
            if e.is_timeout() {
                "脚本补充请求超时"
            } else {
                "脚本补充请求失败"
            }
        })?;
        #[cfg(test)]
        if let Some(scope) = &scheduler.consent.fixture_scope { scope.observe(response.status().as_u16()); }
        let result = read_response(response).await?;
        permit.finish(RequestOutcome::Success {
            status: result.status,
            latency_ms: started.elapsed().as_millis() as u64,
        });
        Ok(result)
    })
    .await
    .map_err(|_| "脚本补充请求超时".to_owned())?
}

async fn read_response(mut response: reqwest::Response) -> Result<ScriptResponse, String> {
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        // 脚本补充请求（如书源探测可选接口 /get_avatar）失败不记入站点风控冷却：
        // 调度器按可注册域名聚合，单条补充请求的 4xx/5xx 不应冷却主请求路径。
        // 这里直接释放许可，仅保留基础请求间隔。
        return Err(format!("脚本请求 HTTP {status}"));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "脚本读取失败")? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return Err("脚本响应超过 1 MiB".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(ScriptResponse {
        status,
        body: super::engine::decode_body(response.headers(), &bytes),
    })
}

#[tokio::test]
async fn script_http_preserves_status_and_hides_error_body() {
    let response = |status, text: &'static str| {
        tauri::http::Response::builder()
            .status(status)
            .body(text)
            .unwrap()
            .into()
    };
    let created = read_response(response(201, "created")).await.unwrap();
    assert_eq!((created.status, created.body.as_str()), (201, "created"));
    assert_eq!(read_response(response(204, "")).await.unwrap().status, 204);
    assert_eq!(
        read_response(response(429, "private")).await.err().unwrap(),
        "脚本请求 HTTP 429"
    );
}

#[tokio::test]
async fn headless_denies_implicit_same_origin_requests_before_dns() {
    let mut scheduler = HostScheduler::new(None);
    scheduler.headless = true;
    let site = "https://fixture.invalid/";
    for method in ["GET", "HEAD"] {
        let req = ScriptRequest { method: method.into(), url: site.into(), ..Default::default() };
        let result = request(&scheduler, "demo", site, site, &req).await;
        assert!(matches!(result, Err(ref e) if e.contains("未授权")));
    }
}

#[test]
fn exact_grants_do_not_follow_the_page_or_cross_sources() {
    let mut scheduler = HostScheduler::new(None);
    scheduler.headless = true;
    let mut settings = crate::models::AppSettings::default();
    settings.script_get_sources = vec!["a".into(), "b".into()];
    settings.script_grants.push(crate::models::ScriptGrant {
        source_id: "a".into(),
        origin: "https://api.example.org".into(),
        method: "GET".into(),
    });
    scheduler.apply_settings(&settings);
    let site = "https://example.org/";
    let api = Url::parse("https://api.example.org/read").unwrap();
    assert!(scheduler.script_permitted("a", site, &Url::parse(site).unwrap(), "GET"));
    let www = Url::parse("https://www.example.org/search").unwrap();
    assert!(!scheduler.script_permitted("a", site, &www, "GET"));
    assert!(!scheduler.script_permitted("a", site, &www, "POST"));
    assert!(scheduler.script_permitted("a", site, &api, "GET"));
    assert!(!scheduler.script_permitted("a", "名称型来源", &api, "POST"));
    assert!(!scheduler.script_permitted("b", site, &api, "GET"));
    assert!(!scheduler.script_permitted(
        "a",
        site,
        &Url::parse("https://api.example.org:9443/").unwrap(),
        "POST"
    ));
    scheduler.apply_settings(&crate::models::AppSettings::default());
    assert!(!scheduler.script_permitted("a", site, &api, "POST"));
}

#[tokio::test]
async fn missing_authorization_fails_before_network() {
    let scheduler = HostScheduler::new(None);
    let req = ScriptRequest {
        url: "https://api.example.org/query".into(),
        ..Default::default()
    };
    let result = request(
        &scheduler,
        "a",
        "https://example.org",
        "https://example.org/",
        &req,
    )
    .await;
    assert_eq!(result.err().as_deref(), Some("脚本请求未获授权"));
    // 同源匿名只读免询问，但携带 Cookie 的请求仍需弹窗授权，不会自动放行
    let req = ScriptRequest {
        url: "/query".into(),
        headers: vec![("Cookie".into(), "sid=PRIVATE".into())],
        ..Default::default()
    };
    let result = request(
        &scheduler,
        "a",
        "https://example.org",
        "https://example.org/",
        &req,
    )
    .await;
    assert_eq!(result.err().as_deref(), Some("脚本请求未获授权"));
}

#[test]
fn only_acceptable_targets_and_headers() {
    let site = "https://example.org";
    assert!(resolve_target(site, "/list").is_ok());
    assert!(resolve_target(site, "https://api.example.net/v1/search").is_ok());
    assert!(resolve_target(site, "http://api.example.net/v1/search").is_ok());
    for bad in [
        "https://127.0.0.1/",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "https://x@example.org",
        "/a,{}",
        "https://example.org/\r\nX: y",
    ] {
        assert!(resolve_target(site, bad).is_err(), "{bad}");
    }
    let plain = parse_headers(&[("User-Agent".into(), "ua".into())]).unwrap();
    assert!(plain.noted.is_empty());
    for name in ["xss", "xst", "data-decrypt"] {
        let parsed = parse_headers(&[(name.into(), "sample".into())]).unwrap();
        assert!(parsed.noted.is_empty(), "{name}");
    }
    let referer = parse_headers(&[("Referer".into(), "https://example.org/".into())]).unwrap();
    assert_eq!(referer.noted, vec![("Referer".to_string(), false)]);
    let cookie = parse_headers(&[("Cookie".into(), "sid=x".into())]).unwrap();
    assert_eq!(cookie.noted, vec![("Cookie".to_string(), true)]);
    assert!(cookie.map.contains_key("cookie"));
    // 空 Cookie 占位符省略，不进入弹窗也不发送
    let empty = parse_headers(&[("cookie".into(), "  ".into())]).unwrap();
    assert!(empty.noted.is_empty() && empty.map.is_empty());
    for (name, sensitive) in [
        ("Authorization", true),
        ("Proxy-Authorization", true),
        ("X-Token", true),
        ("Origin", false),
    ] {
        let parsed = parse_headers(&[(name.into(), "x".into())]).unwrap();
        assert_eq!(parsed.noted, vec![(name.to_string(), sensitive)], "{name}");
    }
    for bad in [
        ("Host", "x"),
        ("Content-Length", "1"),
        ("Transfer-Encoding", "chunked"),
        ("Connection", "close"),
        ("X-Evil", "a\r\nb"),
    ] {
        assert!(parse_headers(&[(bad.0.into(), bad.1.into())]).is_err(), "{}", bad.0);
    }
}
