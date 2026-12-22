//! The only configuration still needed by the minimal kernel: the device
//! registration version/User-Agent identity.
//!
//! Trimmed from fqapi-core's `config.rs` (GPL-3.0-only). The server, proxy,
//! filter and anti-crawler settings are not part of this crate.

/// Device-registration version fields. Empty fields are filled by [resolved].
#[derive(Debug, Clone, Default)]
pub struct UpstreamIdentity {
    pub version_name: String,
    pub version_code: String,
    pub manifest_version_code: String,
    pub update_version_code: String,
    pub user_agent: String,
}

impl UpstreamIdentity {
    const DEFAULT_VERSION_NAME: &str = "6.5.1.32";
    const DEFAULT_VERSION_CODE: &str = "65132";

    /// Fill empty fields with the original built-in registration defaults.
    /// An explicit version_code wins; omitted companion codes follow it.
    pub fn resolved(&self) -> Self {
        let trimmed = |value: &str| value.trim().to_string();
        let configured = |value: &str| !value.trim().is_empty();
        let version_code = if configured(&self.version_code) {
            trimmed(&self.version_code)
        } else {
            Self::DEFAULT_VERSION_CODE.to_string()
        };
        let code_or_follow = |value: &str| {
            if configured(value) {
                trimmed(value)
            } else {
                version_code.clone()
            }
        };
        Self {
            version_name: if configured(&self.version_name) {
                trimmed(&self.version_name)
            } else {
                Self::DEFAULT_VERSION_NAME.to_string()
            },
            version_code: version_code.clone(),
            manifest_version_code: code_or_follow(&self.manifest_version_code),
            update_version_code: code_or_follow(&self.update_version_code),
            user_agent: trimmed(&self.user_agent),
        }
    }
}
