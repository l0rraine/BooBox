//! Signed device request with a very small retry path.
//!
//! Trimmed from fqapi-core's `upstream/client.rs`. Only the single-chapter
//! request path remains: no playback signer, no video download, no response
//! tracing and no DH/CM fallback.

use std::sync::Arc;
use std::time::Duration;

use crate::device::{Device, DevicePool};
use crate::sign::Manager;
use crate::upstream::http::{HttpTransport, TransportError};

const DEFAULT_USER_AGENT: &str = "com.dragon.read/66732 (Linux; U; Android 10; zh_CN; Pixel 4 XL; Build/QD1A.190821.007; tt-ok/3.12.13.4-tiktok)";
const TRANSIENT_RETRIES: usize = 2;
const TRANSIENT_BACKOFF: Duration = Duration::from_millis(200);
const RETRY_AFTER_CAP: Duration = Duration::from_secs(5);

fn is_auth_fail_status(status: u16) -> bool {
    matches!(status, 401 | 403)
}

fn is_retryable_status(status: u16) -> bool {
    status == 429 || (500..=599).contains(&status)
}

fn parse_retry_after(value: Option<&str>) -> Option<Duration> {
    let secs = value?.trim().parse::<u64>().ok()?;
    Some(Duration::from_secs(secs).min(RETRY_AFTER_CAP))
}

#[derive(Debug, Clone)]
pub enum ClientError {
    DeviceFailed(String),
    Transient {
        message: String,
        retry_after: Option<Duration>,
    },
    Http(String),
    Other(String),
}

impl ClientError {
    pub fn is_device_failed(&self) -> bool {
        matches!(self, ClientError::DeviceFailed(_))
    }
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClientError::DeviceFailed(m) => write!(f, "device failed: {m}"),
            ClientError::Transient { message, .. } => f.write_str(message),
            ClientError::Http(m) => f.write_str(m),
            ClientError::Other(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for ClientError {}

/// One signed upstream call. `body = None` means GET.
#[derive(Debug, Clone, Default)]
pub struct UpstreamRequest {
    pub method: Option<String>,
    pub url: String,
    pub body: Option<Vec<u8>>,
    pub headers: Vec<(String, String)>,
    pub chapter_envelope: bool,
}

pub struct UpstreamClient {
    http: HttpTransport,
    sign: Manager,
    pool: Arc<DevicePool>,
    max_retries: usize,
}

impl UpstreamClient {
    pub fn new(pool: Arc<DevicePool>, sign: Manager) -> Result<Self, String> {
        Ok(Self {
            http: HttpTransport::new(15)?,
            sign,
            pool,
            max_retries: 3,
        })
    }

    async fn do_resp(
        &self,
        req: &UpstreamRequest,
        body_limit: Option<usize>,
        auth_is_device_failure: bool,
    ) -> Result<Vec<u8>, ClientError> {
        let parsed =
            url::Url::parse(&req.url).map_err(|e| ClientError::Other(format!("parse url: {e}")))?;
        let method = match &req.method {
            Some(m) if !m.is_empty() => m.clone(),
            _ if req.body.is_some() => "POST".to_string(),
            _ => "GET".to_string(),
        };
        let mut headers: Vec<(String, String)> =
            vec![("User-Agent".to_string(), DEFAULT_USER_AGENT.to_string())];
        for (k, v) in &req.headers {
            headers.retain(|(hk, _)| !hk.eq_ignore_ascii_case(k));
            headers.push((k.clone(), v.clone()));
        }
        let query = parsed.query().unwrap_or("");
        let sig = self.sign.generate_headers(query, req.body.as_deref());
        for (k, v) in sig {
            headers.retain(|(hk, _)| !hk.eq_ignore_ascii_case(&k));
            headers.push((k, v));
        }

        let resp = self
            .http
            .request_with_limit(
                &method,
                &req.url,
                &headers,
                req.body.clone(),
                None,
                body_limit,
            )
            .await
            .map_err(|e| match e {
                TransportError::Network(message) => ClientError::Transient {
                    message,
                    retry_after: None,
                },
                TransportError::TooLarge(message) => ClientError::Other(message),
            })?;

        if resp.status != 200 {
            if is_auth_fail_status(resp.status) && auth_is_device_failure {
                return Err(ClientError::DeviceFailed(format!("HTTP {}", resp.status)));
            }
            if is_retryable_status(resp.status) {
                return Err(ClientError::Transient {
                    message: format!("HTTP {}", resp.status),
                    retry_after: parse_retry_after(resp.header("retry-after")),
                });
            }
            return Err(ClientError::Http(format!("HTTP {}", resp.status)));
        }
        Ok(resp.body)
    }

    async fn do_resp_with_transient_retry(
        &self,
        req: UpstreamRequest,
        body_limit: Option<usize>,
        auth_is_device_failure: bool,
    ) -> Result<Vec<u8>, ClientError> {
        let mut attempt = 0usize;
        let mut delay = TRANSIENT_BACKOFF;
        loop {
            match self.do_resp(&req, body_limit, auth_is_device_failure).await {
                Err(ClientError::Transient { retry_after, .. }) if attempt < TRANSIENT_RETRIES => {
                    tokio::time::sleep(retry_after.unwrap_or(delay)).await;
                    delay = (delay * 2).min(RETRY_AFTER_CAP);
                    attempt += 1;
                }
                result => return result,
            }
        }
    }

    /// Fetches a pooled device, expands its placeholders, signs the request and
    /// retries only device-class failures with another pooled identity.
    pub async fn do_with_device_capped(
        &self,
        req: &UpstreamRequest,
        body_limit: usize,
    ) -> Result<(Vec<u8>, Device), ClientError> {
        let mut last_err: Option<ClientError> = None;
        for _attempt in 0..self.max_retries {
            let dev = self
                .pool
                .get()
                .await
                .map_err(|e| ClientError::Other(format!("get device: {e}")))?;
            let mut attempt = req.clone();
            attempt.url = substitute_device(&req.url, &dev);
            if attempt.chapter_envelope {
                let (url, headers) = crate::sign::v5::chapter_envelope_url(
                    &attempt.url,
                    attempt.body.as_deref().unwrap_or(&[]),
                    &dev.device_id,
                )
                .map_err(ClientError::Other)?;
                attempt.url = url;
                attempt.headers.extend(headers);
            }
            match self
                .do_resp_with_transient_retry(attempt, Some(body_limit), true)
                .await
            {
                Ok(data) => return Ok((data, dev)),
                Err(err) => {
                    last_err = Some(err.clone());
                    if err.is_device_failed() {
                        let _ = self.pool.replace_failed(&dev.device_id).await;
                        continue;
                    }
                    return Err(err);
                }
            }
        }
        Err(ClientError::Other(format!(
            "device request failed after {} retries: {}",
            self.max_retries,
            last_err.map(|e| e.to_string()).unwrap_or_default()
        )))
    }
}

pub fn substitute_device(raw_url: &str, dev: &Device) -> String {
    let openudid = if dev.openudid.is_empty() {
        dev.device_id.as_str()
    } else {
        dev.openudid.as_str()
    };
    [
        ("{device_id}", dev.device_id.as_str()),
        ("{install_id}", dev.install_id.as_str()),
        ("{secret_key}", dev.secret_key.as_str()),
        ("{cdid}", dev.cdid.as_str()),
        ("{openudid}", openudid),
    ]
    .into_iter()
    .fold(raw_url.to_owned(), |url, (token, value)| {
        url.replace(token, value)
    })
}
