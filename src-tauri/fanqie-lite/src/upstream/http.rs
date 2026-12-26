//! Small signed-request transport used by device registration and chapter text.
//!
//! Adapted from fqapi-core's `upstream/http.rs` (GPL-3.0-only). The HTTP
//! server, playback tracing and account-cookie transport were left behind.

use std::time::Duration;

use futures::StreamExt;

use crate::crypto::{gunzip_capped, GunzipError, MAX_GUNZIP_BYTES};

pub const API_BODY_LIMIT_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct RawResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl RawResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

#[derive(Debug, Clone)]
pub enum TransportError {
    Network(String),
    TooLarge(String),
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TransportError::Network(message) => f.write_str(message),
            TransportError::TooLarge(message) => f.write_str(message),
        }
    }
}

pub struct HttpTransport {
    client: reqwest::Client,
    timeout: Duration,
}

impl HttpTransport {
    pub fn new(timeout_secs: u64) -> Result<Self, String> {
        ensure_crypto_provider();
        let tls = build_tls_config()?;
        let client = reqwest::Client::builder()
            .tls_backend_preconfigured(tls)
            .build()
            .map_err(|e| format!("build http client: {e}"))?;
        Ok(Self {
            client,
            timeout: Duration::from_secs(timeout_secs),
        })
    }

    /// Bounded request used by the registration and chapter paths. All callers
    /// use `Some(limit)`; following the upstream contract the limit is enforced
    /// while streaming, before the whole body is buffered.
    pub async fn request_with_limit(
        &self,
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
        timeout: Option<Duration>,
        body_limit: Option<usize>,
    ) -> Result<RawResponse, TransportError> {
        let timeout = timeout.unwrap_or(self.timeout);
        if timeout.is_zero() {
            return Err(TransportError::Network(
                "request deadline exceeded".to_string(),
            ));
        }
        let method = reqwest::Method::from_bytes(method.as_bytes())
            .map_err(|_| TransportError::Network(format!("bad method {method}")))?;
        let mut builder = self.client.request(method, url).timeout(timeout);
        if !headers.is_empty() {
            let mut map = reqwest::header::HeaderMap::new();
            for (k, v) in headers {
                if let (Ok(name), Ok(value)) = (
                    reqwest::header::HeaderName::from_bytes(k.as_bytes()),
                    reqwest::header::HeaderValue::from_str(v),
                ) {
                    map.insert(name, value);
                }
            }
            builder = builder.headers(map);
        }
        if let Some(body) = body {
            builder = builder.body(body);
        }
        let response = builder
            .send()
            .await
            // The request URL carries the device id / install id. Never let
            // reqwest's default error text (which embeds it) reach a message
            // that may be shown or logged.
            .map_err(|e| TransportError::Network(e.without_url().to_string()))?;
        let status = response.status().as_u16();
        let headers: Vec<(String, String)> = response
            .headers()
            .iter()
            .map(|(k, v)| {
                (
                    k.as_str().to_string(),
                    String::from_utf8_lossy(v.as_bytes()).into_owned(),
                )
            })
            .collect();

        let mut raw = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| TransportError::Network(e.without_url().to_string()))?;
            if let Some(limit) = body_limit {
                if chunk.len() > limit.saturating_sub(raw.len()) {
                    return Err(TransportError::TooLarge(format!(
                        "response body exceeds {limit} bytes"
                    )));
                }
            }
            raw.extend_from_slice(&chunk);
        }

        let gzip_header = headers.iter().any(|(k, v)| {
            k.eq_ignore_ascii_case("content-encoding") && v.eq_ignore_ascii_case("gzip")
        });
        let gzip_magic = raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b;
        let body = if gzip_header || gzip_magic {
            let limit = body_limit.unwrap_or(MAX_GUNZIP_BYTES).min(MAX_GUNZIP_BYTES);
            match gunzip_capped(&raw, limit) {
                Ok(inflated) => inflated,
                Err(GunzipError::Corrupt(_)) => raw,
                Err(GunzipError::OverLimit) => {
                    return Err(TransportError::TooLarge(format!(
                        "gunzip output exceeds {limit} bytes"
                    )));
                }
            }
        } else {
            raw
        };

        Ok(RawResponse {
            status,
            headers,
            body,
        })
    }
}

fn ensure_crypto_provider() {
    use std::sync::Once;
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

fn build_tls_config() -> Result<rustls::ClientConfig, String> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("tls protocol versions: {e}"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(config)
}
