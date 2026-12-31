//! Opt-in, anonymous script HTTP requests (`java.ajax` / `__bb.net.request`).
//! Never reuses the reader's authenticated HTTP client or cookie jar: no cookies are attached,
//! no redirects followed, every connection pinned to one public address.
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

async fn resolve_public_ip(host: &str, port: u16) -> Result<std::net::IpAddr, String> {
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return if is_public_ip(ip) {
            Ok(ip)
        } else {
            Err("仅支持公网地址".into())
        };
    }
    if let Ok(addrs) = tokio::net::lookup_host((host, port)).await {
        if let Some(ip) = addrs.map(|a| a.ip()).find(|ip| is_public_ip(*ip)) {
            return Ok(ip);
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
    if url.scheme() != "https"
        || url.password().is_some()
        || !url.username().is_empty()
        || url.host_str().is_none()
        || url.as_str().len() > MAX_URL
    {
        return Err("脚本请求仅支持匿名 HTTPS 地址".into());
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

fn header_map(headers: &[(String, String)]) -> Result<reqwest::header::HeaderMap, String> {
    let mut map = reqwest::header::HeaderMap::new();
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        let forbidden = !super::search_request::allowed_header(&lower)
            && !matches!(lower.as_str(), "referer" | "origin");
        if forbidden
            || name.is_empty()
            || name.len() > 64
            || value.len() > MAX_HEADER_VALUE
            || value.contains(['\r', '\n'])
        {
            return Err(format!("脚本请求头不允许或非法: {name}"));
        }
        let header_name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| format!("脚本请求头名称无效: {name}"))?;
        let header_value = reqwest::header::HeaderValue::from_str(value)
            .map_err(|_| format!("脚本请求头值无效: {name}"))?;
        map.append(header_name, header_value);
    }
    Ok(map)
}

pub(super) struct ScriptResponse {
    pub status: u16,
    pub body: String,
}

/// 执行一次匿名补充请求，仅回传真实状态和解码后的正文。
pub(super) async fn request(
    scheduler: &HostScheduler,
    id: &str,
    source: &str,
    base: &str,
    req: &ScriptRequest,
) -> Result<ScriptResponse, String> {
    let enabled = scheduler.allows_script_get(id);
    let base = if super::local_data::is_local_data(base) {
        source
    } else {
        base
    };
    let url = resolve_target(base, &req.url)?;
    let method = if req.method.trim().is_empty() {
        "GET".to_string()
    } else {
        req.method.trim().to_ascii_uppercase()
    };
    if !matches!(method.as_str(), "GET" | "POST" | "HEAD") {
        return Err(format!("脚本请求方法不支持: {method}"));
    }
    let permitted = scheduler.script_permitted(id, source, &url, &method);
    if method != "POST" && req.body.is_some() {
        return Err("脚本请求不允许携带正文".into());
    }
    if req.body.as_ref().is_some_and(|b| b.len() > MAX_BODY) {
        return Err("脚本请求正文超过 256 KiB".into());
    }
    let headers = header_map(&req.headers)?;
    let same = Url::parse(source).is_ok_and(|site| super::consent::same_source_site(&site, &url));
    let target = url.origin().ascii_serialization();
    let legacy = enabled
        && (if same {
            permitted
        } else {
            scheduler.consent.site_allowed(&target)
        });
    let saved = if legacy {
        false
    } else {
        scheduler
            .consent
            .request_permission(source, &target, &method)
            .await
            .map_err(|_| {
                if enabled {
                    "脚本请求不允许访问该站点"
                } else {
                    "脚本补充请求未开启"
                }
                .to_string()
            })?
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
        if (saved && !scheduler.consent.request_allowed(&target, &method))
            || (legacy
                && (!scheduler.allows_script_get(id)
                    || (same && !scheduler.script_permitted(id, source, &url, &method))
                    || (!same && !scheduler.consent.site_allowed(&target))))
        {
            return Err("脚本请求不允许访问该站点".into());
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
        request = request.headers(headers);
        if let Some(body) = &req.body {
            request = request.body(body.clone());
        }
        let response = request.send().await.map_err(|e| {
            if e.is_timeout() {
                "脚本补充请求超时"
            } else {
                "脚本补充请求失败"
            }
        })?;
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

#[test]
fn exact_grants_do_not_follow_the_page_or_cross_sources() {
    let scheduler = HostScheduler::new(None);
    let mut settings = crate::models::AppSettings::default();
    settings.script_get_sources = vec!["a".into(), "b".into()];
    settings.script_grants.push(crate::models::ScriptGrant {
        source_id: "a".into(),
        origin: "https://api.example.org".into(),
        method: "POST".into(),
    });
    scheduler.apply_settings(&settings);
    let site = "https://example.org/";
    let api = Url::parse("https://api.example.org/read").unwrap();
    assert!(scheduler.script_permitted("a", site, &Url::parse(site).unwrap(), "GET"));
    let www = Url::parse("https://www.example.org/search").unwrap();
    assert!(scheduler.script_permitted("a", site, &www, "GET"));
    assert!(!scheduler.script_permitted("a", site, &www, "POST"));
    assert!(!scheduler.script_permitted("a", site, &api, "GET"));
    assert!(scheduler.script_permitted("a", "名称型来源", &api, "POST"));
    assert!(!scheduler.script_permitted("b", site, &api, "POST"));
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
async fn saved_cross_origin_grant_still_needs_a_live_confirmation() {
    let scheduler = HostScheduler::new(None);
    let mut settings = crate::models::AppSettings::default();
    settings.script_get_sources.push("a".into());
    settings.script_grants.push(crate::models::ScriptGrant {
        source_id: "a".into(),
        origin: "https://api.example.org".into(),
        method: "POST".into(),
    });
    scheduler.apply_settings(&settings);
    let req = ScriptRequest {
        url: "/query".into(),
        method: "POST".into(),
        ..Default::default()
    };
    let result = request(
        &scheduler,
        "a",
        "https://example.org",
        "https://api.example.org/book",
        &req,
    )
    .await;
    assert_eq!(result.err().as_deref(), Some("脚本请求不允许访问该站点"));
}

#[test]
fn anonymous_only() {
    let site = "https://example.org";
    assert!(resolve_target(site, "/list").is_ok());
    assert!(resolve_target(site, "https://api.example.net/v1/search").is_ok());
    for bad in [
        "http://example.org/",
        "https://127.0.0.1/",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "https://x@example.org",
        "/a,{}",
        "https://example.org/\r\nX: y",
    ] {
        assert!(resolve_target(site, bad).is_err(), "{bad}");
    }
    assert!(header_map(&[("User-Agent".into(), "ua".into())]).is_ok());
    for name in ["xss", "xst", "data-decrypt"] {
        assert!(header_map(&[(name.into(), "sample".into())]).is_ok());
    }
    for bad in [
        ("Cookie".into(), "x".into()),
        ("Authorization".into(), "x".into()),
        ("X-Token".into(), "x".into()),
        ("Host".to_string(), "x".to_string()),
        ("X-Evil".to_string(), "a\r\nb".to_string()),
        ("Proxy-Authorization".to_string(), "x".to_string()),
    ] {
        assert!(header_map(&[bad]).is_err());
    }
}
