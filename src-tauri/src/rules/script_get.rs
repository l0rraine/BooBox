//! Opt-in, anonymous, same-origin GET. Never reuse the reader's authenticated HTTP client.
use super::scheduler::{HostScheduler, Priority, RequestOutcome};
use std::time::{Duration, Instant};
use url::Url;

fn target(site: &str, base: &str, raw: &str) -> Result<Url, String> {
    let origin = Url::parse(site).map_err(|_| "需要有效书源地址")?;
    let url = Url::parse(base)
        .and_then(|b| b.join(raw))
        .map_err(|_| "脚本请求地址无效")?;
    if url.scheme() != "https"
        || url.origin() != origin.origin()
        || url.password().is_some()
        || !url.username().is_empty()
        || url.domain().is_none()
        || url.as_str().len() > 4096
        || raw.contains(",{")
    {
        return Err("仅支持本站匿名 HTTPS GET，不能包含请求选项".into());
    }
    Ok(url)
}

pub(super) async fn read(
    scheduler: &HostScheduler,
    id: &str,
    site: &str,
    base: &str,
    raw: &str,
) -> Result<String, String> {
    if !scheduler.allows_script_get(id) {
        return Err("脚本补充请求未开启".into());
    }
    let url = target(site, base, raw)?;
    let domain = url.domain().ok_or("需要公开域名")?;
    let permit = scheduler.acquire(url.as_str(), Priority::Prefetch).await?;
    if !scheduler.allows_script_get(id) {
        return Err("脚本补充请求已关闭".into());
    }
    // Pin this request to one public address; no redirects, cookies, proxy or custom headers.
    let address = tokio::net::lookup_host((domain, url.port_or_known_default().unwrap_or(443)))
        .await
        .map_err(|_| "书源域名解析失败")?
        .find(|a| match a.ip() {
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
        })
        .ok_or("仅支持公网书源")?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .resolve(domain, address)
        .build()
        .map_err(|_| "无法建立匿名请求")?;
    let started = Instant::now();
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "脚本补充请求失败")?;
    let status = response.status().as_u16();
    let latency_ms = started.elapsed().as_millis() as u64;
    if !(200..300).contains(&status) {
        let retry_after_ms = response
            .headers()
            .get("retry-after")
            .and_then(|h| h.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .map(|s| s.min(3600) * 1000);
        permit.finish(RequestOutcome::HttpError {
            status,
            retry_after_ms,
            latency_ms,
        });
        return Err(format!("脚本请求 HTTP {status}"));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "脚本读取失败")? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return Err("脚本响应超过 1 MiB".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    permit.finish(RequestOutcome::Success { status, latency_ms });
    Ok(super::engine::decode_body(response.headers(), &bytes))
}

#[test]
fn anonymous_only() {
    let site = "https://example.org";
    assert!(target(site, site, "/list").is_ok());
    for bad in [
        "https://other.invalid",
        "http://example.org/",
        "https://x@example.org",
        "//example.org:444",
        "/a,{}",
    ] {
        assert!(target(site, site, bad).is_err());
    }
}
