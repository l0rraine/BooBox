//! Signed upstream access used by the minimal Fanqie client.

pub mod client;
pub mod http;

pub use client::{substitute_device, ClientError, UpstreamClient, UpstreamRequest};
pub use http::{HttpTransport, RawResponse, TransportError};
