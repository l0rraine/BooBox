//! 兼容垫片（legado-compat）加载与热更新。
//!
//! 优先级：应用数据目录的下载缓存（通过 manifest 校验 sha256 / minAbi / 版本格式）→ APP 内置垫片。
//! 规范见 `legado-rule-converter/manifest/v1/legado-js.md` §5.7：
//! - 垫片是纯 JS，只依赖 `__bb` 原语，与作者脚本同一沙箱、同一信任边界；
//! - 全局兼容层只接受内置同版同内容或受信发布签名。单站适配见 site_shim。
//! - 离线或缓存损坏时回落到内置版本，不阻塞书源使用。
use super::primitives::{abi_compatible, parse_version, ABI_VERSION};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, RwLock};

/// APP 内置垫片版本，与 `runtime/legado-compat.js` 文件头及 converter 的 `runtime/manifest.json` 一致。
pub const BUILTIN_VERSION: &str = "1.1.0";
const BUILTIN_MIN_ABI: &str = "1.0";
const BUILTIN_CODE: &str = include_str!("runtime/legado-compat.js");

pub const MANIFEST_NAME: &str = "manifest.json";
pub const SHIM_NAME: &str = "legado-compat.js";
const MAX_MANIFEST_BYTES: usize = 64 * 1024;
const MAX_SHIM_BYTES: usize = 2 * 1024 * 1024;

/// 网站托管的 `/runtime/manifest.json` 结构（只取客户端关心的字段，其余忽略）。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeManifest {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub abi: String,
    #[serde(default)]
    pub min_abi: String,
    #[serde(default)]
    pub compatible_range: String,
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub signature: String,
    #[serde(default)]
    pub primitives: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct ActiveShim {
    pub version: String,
    /// `embedded`（APP 内置）或 `cached`（下载缓存）
    pub origin: String,
    pub sha256: String,
    pub min_abi: String,
    pub code: Arc<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShimStatus {
    pub version: String,
    pub origin: String,
    pub sha256: String,
    pub min_abi: String,
    pub abi: String,
    /// 最近一次加载/更新失败的原因（成功为 None）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

struct State {
    active: ActiveShim,
    last_error: Option<String>,
}

static STATE: OnceLock<RwLock<State>> = OnceLock::new();

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn builtin() -> ActiveShim {
    ActiveShim {
        version: BUILTIN_VERSION.to_string(),
        origin: "embedded".to_string(),
        sha256: sha256_hex(BUILTIN_CODE.as_bytes()),
        min_abi: BUILTIN_MIN_ABI.to_string(),
        code: Arc::new(BUILTIN_CODE.to_string()),
    }
}

fn state() -> &'static RwLock<State> {
    STATE.get_or_init(|| {
        RwLock::new(State {
            active: builtin(),
            last_error: None,
        })
    })
}

fn read_state() -> std::sync::RwLockReadGuard<'static, State> {
    state().read().unwrap_or_else(|e| e.into_inner())
}

fn write_state() -> std::sync::RwLockWriteGuard<'static, State> {
    state().write().unwrap_or_else(|e| e.into_inner())
}

/// 当前生效的兼容垫片（默认内置；`init_from_dir` 成功加载缓存后切换）。
pub fn active() -> ActiveShim {
    read_state().active.clone()
}

pub fn active_version() -> String {
    read_state().active.version.clone()
}

pub fn status() -> ShimStatus {
    let st = read_state();
    ShimStatus {
        version: st.active.version.clone(),
        origin: st.active.origin.clone(),
        sha256: st.active.sha256.clone(),
        min_abi: st.active.min_abi.clone(),
        abi: ABI_VERSION.to_string(),
        last_error: st.last_error.clone(),
    }
}

fn record_error(err: String) -> String {
    write_state().last_error = Some(err.clone());
    err
}

fn valid_version(version: &str) -> bool {
    parse_version(version).is_some()
}

/// 校验 manifest 自身：名称、版本格式、sha256 格式、minAbi 不高于当前内核 ABI。
pub fn validate_manifest(manifest: &RuntimeManifest, kernel_abi: &str) -> Result<(), String> {
    if manifest.name.trim() != "legado-compat" {
        return Err(format!("RUNTIME_MANIFEST_INVALID:name {}", manifest.name));
    }
    if !valid_version(manifest.version.trim()) {
        return Err(format!("RUNTIME_MANIFEST_INVALID:version {}", manifest.version));
    }
    let sha = manifest.sha256.trim();
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("RUNTIME_MANIFEST_INVALID:sha256".into());
    }
    let min_abi = manifest.min_abi.trim();
    if !min_abi.is_empty() && !abi_compatible(min_abi, kernel_abi) {
        return Err(format!("KERNEL_TOO_OLD:minAbi {min_abi} (kernel {kernel_abi})"));
    }
    Ok(())
}

// 签名覆盖实际执行代码的散列、版本与 ABI 下限。发布私钥不进入 APP 或服务。
fn signing_message(m: &RuntimeManifest) -> Vec<u8> {
    serde_json::to_vec(&(&m.name, &m.version, &m.min_abi, m.bytes, &m.sha256)).unwrap()
}

fn verify_release(m: &RuntimeManifest) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};
    let version = parse_version(&m.version).ok_or("RUNTIME_MANIFEST_INVALID:version")?;
    let current = active();
    if version < parse_version(&current.version).unwrap() { return Err("RUNTIME_ROLLBACK".into()); }
    if version == parse_version(&current.version).unwrap() {
        return if m.sha256 == current.sha256 { Ok(()) } else { Err("RUNTIME_VERSION_CONFLICT".into()) };
    }
    #[cfg(not(test))]
    let key = {
        let pin = option_env!("BOOBOX_RUNTIME_PUBLIC_KEY").ok_or("RUNTIME_SIGNER_NOT_CONFIGURED")?;
        let raw = STANDARD.decode(pin).map_err(|_| "RUNTIME_BAD_PUBLIC_KEY")?;
        VerifyingKey::from_sec1_bytes(&raw).map_err(|_| "RUNTIME_BAD_PUBLIC_KEY")?
    };
    #[cfg(test)]
    let key: VerifyingKey = *test_signer().verifying_key();
    let sig = STANDARD.decode(&m.signature).ok().and_then(|bytes| Signature::from_slice(&bytes).ok())
        .ok_or("RUNTIME_SIGNATURE_INVALID")?;
    key.verify(&signing_message(m), &sig).map_err(|_| "RUNTIME_SIGNATURE_INVALID".into())
}

#[cfg(test)]
fn test_signer() -> &'static p256::ecdsa::SigningKey {
    static KEY: OnceLock<p256::ecdsa::SigningKey> = OnceLock::new();
    KEY.get_or_init(|| p256::ecdsa::SigningKey::random(&mut rand::rngs::OsRng))
}

/// 读取并校验缓存目录中的垫片。失败时不修改任何状态，由调用方决定回落。
pub fn select_from_dir(dir: &Path, kernel_abi: &str) -> Result<(RuntimeManifest, Arc<String>), String> {
    let manifest_raw = std::fs::read(dir.join(MANIFEST_NAME))
        .map_err(|_| "RUNTIME_CACHE_MISSING:manifest".to_string())?;
    if manifest_raw.len() > MAX_MANIFEST_BYTES {
        return Err("RUNTIME_MANIFEST_INVALID:manifest too large".into());
    }
    let manifest: RuntimeManifest = serde_json::from_slice(&manifest_raw)
        .map_err(|e| format!("RUNTIME_MANIFEST_INVALID:{e}"))?;
    validate_manifest(&manifest, kernel_abi)?;
    let code_bytes = std::fs::read(dir.join(SHIM_NAME))
        .map_err(|_| "RUNTIME_CACHE_MISSING:shim".to_string())?;
    if code_bytes.len() > MAX_SHIM_BYTES {
        return Err("RUNTIME_MANIFEST_INVALID:shim too large".into());
    }
    if manifest.bytes > 0 && code_bytes.len() as u64 != manifest.bytes {
        return Err(format!(
            "RUNTIME_HASH_MISMATCH:size {} != {}",
            code_bytes.len(),
            manifest.bytes
        ));
    }
    if !sha256_hex(&code_bytes).eq_ignore_ascii_case(manifest.sha256.trim()) {
        return Err("RUNTIME_HASH_MISMATCH:sha256".into());
    }
    verify_release(&manifest)?;
    let code = String::from_utf8(code_bytes).map_err(|_| "RUNTIME_MANIFEST_INVALID:utf8".to_string())?;
    Ok((manifest, Arc::new(code)))
}

/// 启动时加载缓存垫片；缓存缺失或校验失败时保留内置版本并记录原因。
pub fn init_from_dir(dir: &Path) {
    if let Err(err) = activate_from_dir(dir) {
        record_error(err);
    }
}

/// 校验并切换到目录中的缓存垫片（热切换，无需重启）。
pub fn activate_from_dir(dir: &Path) -> Result<ShimStatus, String> {
    let (manifest, code) = select_from_dir(dir, ABI_VERSION)?;
    let mut st = write_state();
    st.active = ActiveShim {
        version: manifest.version.trim().to_string(),
        origin: "cached".to_string(),
        sha256: sha256_hex(code.as_bytes()),
        min_abi: manifest.min_abi.trim().to_string(),
        code,
    };
    st.last_error = None;
    drop(st);
    Ok(status())
}

/// 把站点地址规范化为 `/runtime` 目录（支持填站点根地址或完整 `/runtime` 地址）。
pub fn normalize_runtime_base(base: &str) -> Result<String, String> {
    let base = base.trim().trim_end_matches('/');
    let url = url::Url::parse(base).map_err(|_| "RUNTIME_BAD_BASE")?;
    let local = url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    if (url.scheme() != "https" && !local) || url.host_str().is_none() || !url.username().is_empty()
        || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err("RUNTIME_BAD_BASE:仅允许 HTTPS 站点或本机回环地址".into());
    }
    let base = url.as_str().trim_end_matches('/');
    if base.ends_with("/runtime") {
        Ok(base.to_string())
    } else {
        Ok(format!("{base}/runtime"))
    }
}

/// 解析 manifest 给出的垫片地址（绝对地址 / 相对站点根的 `/runtime/...`）。
pub fn resolve_shim_url(runtime_base: &str, manifest: &RuntimeManifest) -> Result<String, String> {
    let raw = manifest.url.trim();
    let raw = if raw.is_empty() {
        format!("/runtime/legado-compat@{}.js", manifest.version.trim())
    } else {
        raw.to_string()
    };
    let base = url::Url::parse(&format!("{runtime_base}/")).map_err(|_| "RUNTIME_BAD_BASE")?;
    let target = base.join(&raw).map_err(|_| "RUNTIME_MANIFEST_INVALID:url")?;
    if target.origin() != base.origin() || !target.username().is_empty() || target.password().is_some() {
        return Err("RUNTIME_MANIFEST_INVALID:origin".into());
    }
    Ok(target.to_string())
}

async fn fetch_limited(
    client: &reqwest::Client,
    url: &str,
    limit: usize,
    what: &str,
) -> Result<Vec<u8>, String> {
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("RUNTIME_FETCH_FAILED:{what}:{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!(
            "RUNTIME_FETCH_FAILED:{what}:HTTP {}",
            status.as_u16()
        ));
    }
    if let Some(len) = resp.content_length() {
        if len as usize > limit {
            return Err(format!("RUNTIME_FETCH_FAILED:{what}:too large"));
        }
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| format!("RUNTIME_FETCH_FAILED:{what}"))? {
        if bytes.len() + chunk.len() > limit { return Err(format!("RUNTIME_FETCH_FAILED:{what}:too large")); }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).map_err(|e| format!("RUNTIME_CACHE_FAILED:{e}"))?;
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(_) => {
            // Windows 上目标已存在时 rename 会失败，先删除再替换
            let _ = std::fs::remove_file(path);
            std::fs::rename(&tmp, path).map_err(|e| format!("RUNTIME_CACHE_FAILED:{e}"))
        }
    }
}

/// 从站点拉取 `/runtime/manifest.json` 与对应版本垫片，校验通过后写入缓存目录。
/// 校验或下载失败时不改动缓存目录。
pub async fn refresh(base: &str, cache_dir: &Path) -> Result<RuntimeManifest, String> {
    let runtime_base = normalize_runtime_base(base)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(20))
        .user_agent(format!("BooBox/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("RUNTIME_FETCH_FAILED:client:{e}"))?;
    let manifest_url = format!("{runtime_base}/{MANIFEST_NAME}");
    let manifest_bytes = fetch_limited(&client, &manifest_url, MAX_MANIFEST_BYTES, "manifest").await?;
    let manifest: RuntimeManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|e| format!("RUNTIME_MANIFEST_INVALID:{e}"))?;
    validate_manifest(&manifest, ABI_VERSION)?;
    verify_release(&manifest)?;
    let shim_url = resolve_shim_url(&runtime_base, &manifest)?;
    let shim_bytes = fetch_limited(&client, &shim_url, MAX_SHIM_BYTES, "shim").await?;
    if manifest.bytes > 0 && shim_bytes.len() as u64 != manifest.bytes {
        return Err(format!(
            "RUNTIME_HASH_MISMATCH:size {} != {}",
            shim_bytes.len(),
            manifest.bytes
        ));
    }
    if !sha256_hex(&shim_bytes).eq_ignore_ascii_case(manifest.sha256.trim()) {
        return Err("RUNTIME_HASH_MISMATCH:sha256".into());
    }
    std::str::from_utf8(&shim_bytes).map_err(|_| "RUNTIME_MANIFEST_INVALID:utf8")?;
    std::fs::create_dir_all(cache_dir).map_err(|e| format!("RUNTIME_CACHE_FAILED:{e}"))?;
    // 先写脚本再写清单：中途失败时旧清单与新脚本哈希不匹配，加载端会回落内置版本
    write_atomic(&cache_dir.join(SHIM_NAME), &shim_bytes)?;
    write_atomic(&cache_dir.join(MANIFEST_NAME), &manifest_bytes)?;
    Ok(manifest)
}

/// 拉取、校验、落盘并热切换到新垫片。远端版本低于当前生效版本时不降级。
pub async fn refresh_and_activate(base: &str, cache_dir: &Path) -> Result<ShimStatus, String> {
    static UPDATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = UPDATE.lock().await;
    let outcome = async {
        refresh(base, cache_dir).await?;
        activate_from_dir(cache_dir)
    }.await;
    match outcome {
        Ok(st) => Ok(st),
        Err(err) => Err(record_error(err)),
    }
}

/// 兼容垫片缓存目录（应用数据目录下 `runtime/`）。
pub fn cache_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("runtime")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "boobox-shim-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn manifest_for(code: &str, version: &str) -> RuntimeManifest {
        use p256::ecdsa::signature::Signer;
        use base64::Engine;
        let mut manifest = RuntimeManifest {
            name: "legado-compat".into(),
            version: version.into(),
            abi: "1.0".into(),
            min_abi: "1.0".into(),
            url: format!("/runtime/legado-compat@{version}.js"),
            bytes: code.len() as u64,
            sha256: sha256_hex(code.as_bytes()),
            ..Default::default()
        };
        let sig: p256::ecdsa::Signature = test_signer().sign(&signing_message(&manifest));
        manifest.signature = base64::engine::general_purpose::STANDARD.encode(sig.to_bytes());
        manifest
    }

    #[test]
    fn rejects_unsigned_changes_and_rollbacks() {
        let mut m = manifest_for("v2", "1.2.0");
        assert!(verify_release(&m).is_ok());
        m.signature.clear();
        assert_eq!(verify_release(&m).unwrap_err(), "RUNTIME_SIGNATURE_INVALID");
        assert_eq!(verify_release(&manifest_for("old","1.0.0")).unwrap_err(), "RUNTIME_ROLLBACK");
        assert_eq!(verify_release(&manifest_for("other",BUILTIN_VERSION)).unwrap_err(), "RUNTIME_VERSION_CONFLICT");
        assert!(verify_release(&manifest_for(BUILTIN_CODE,BUILTIN_VERSION)).is_ok());
    }

    fn write_cache(dir: &Path, manifest: &RuntimeManifest, code: &str) {
        std::fs::write(dir.join(SHIM_NAME), code).unwrap();
        std::fs::write(dir.join(MANIFEST_NAME), serde_json::to_vec(manifest).unwrap()).unwrap();
    }

    #[test]
    fn builtin_shim_is_active_by_default() {
        let st = status();
        assert_eq!(st.version, BUILTIN_VERSION);
        assert_eq!(st.origin, "embedded");
        assert_eq!(st.abi, ABI_VERSION);
        assert_eq!(st.sha256, sha256_hex(BUILTIN_CODE.as_bytes()));
        assert!(!active().code.is_empty());
    }

    #[test]
    fn validates_manifest_and_cached_shim() {
        let dir = temp_dir("valid");
        let code = "/* shim */";
        let manifest = manifest_for(code, "1.2.0");
        write_cache(&dir, &manifest, code);
        let (m, loaded) = select_from_dir(&dir, ABI_VERSION).unwrap();
        assert_eq!(m.version, "1.2.0");
        assert_eq!(loaded.as_str(), code);

        // 哈希不匹配
        std::fs::write(dir.join(SHIM_NAME), "/* tampered */").unwrap();
        let err = select_from_dir(&dir, ABI_VERSION).unwrap_err();
        assert!(err.starts_with("RUNTIME_HASH_MISMATCH"), "{err}");

        // 大小不匹配
        let mut m2 = manifest.clone();
        m2.bytes = 1;
        write_cache(&dir, &m2, code);
        let err = select_from_dir(&dir, ABI_VERSION).unwrap_err();
        assert!(err.contains("size"), "{err}");

        // minAbi 高于内核
        let mut m3 = manifest.clone();
        m3.min_abi = "1.5".into();
        write_cache(&dir, &m3, code);
        let err = select_from_dir(&dir, ABI_VERSION).unwrap_err();
        assert!(err.starts_with("KERNEL_TOO_OLD"), "{err}");

        // 非法清单
        let err = validate_manifest(&RuntimeManifest::default(), ABI_VERSION).unwrap_err();
        assert!(err.starts_with("RUNTIME_MANIFEST_INVALID"), "{err}");
        std::fs::write(dir.join(MANIFEST_NAME), "{not json").unwrap();
        let err = select_from_dir(&dir, ABI_VERSION).unwrap_err();
        assert!(err.starts_with("RUNTIME_MANIFEST_INVALID"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_runtime_urls_without_hardcoded_host() {
        assert_eq!(normalize_runtime_base("https://example.org").unwrap(), "https://example.org/runtime");
        assert_eq!(
            normalize_runtime_base("https://example.org/runtime/").unwrap(),
            "https://example.org/runtime"
        );
        assert!(normalize_runtime_base("ftp://example.org").is_err());
        let manifest = manifest_for("x", "1.2.0");
        assert_eq!(
            resolve_shim_url("https://example.org/runtime", &manifest).unwrap(),
            "https://example.org/runtime/legado-compat@1.2.0.js"
        );
        let mut abs = manifest.clone();
        abs.url = "https://cdn.example.net/shim.js".into();
        assert!(resolve_shim_url("https://example.org/runtime", &abs).is_err());
        assert!(normalize_runtime_base("http://example.org").is_err());
        assert!(normalize_runtime_base("https://user@example.org").is_err());
        let mut empty = manifest;
        empty.url.clear();
        assert_eq!(
            resolve_shim_url("https://example.org/runtime", &empty).unwrap(),
            "https://example.org/runtime/legado-compat@1.2.0.js"
        );
    }

    #[tokio::test]
    async fn refresh_downloads_and_verifies_from_local_server() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // 使用内置垫片内容 + 新版本号模拟网站发布的新垫片（不切换全局状态，避免干扰并行用例）
        let code = BUILTIN_CODE.to_string();
        let manifest = manifest_for(&code, "1.9.9");
        let manifest_json = serde_json::to_vec(&manifest).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shim_bytes = code.clone().into_bytes();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                let body: Vec<u8> = if req.starts_with("GET /runtime/manifest.json") {
                    manifest_json.clone()
                } else if req.starts_with("GET /runtime/legado-compat@1.9.9.js") {
                    shim_bytes.clone()
                } else {
                    b"not found".to_vec()
                };
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                sock.write_all(head.as_bytes()).await.unwrap();
                sock.write_all(&body).await.unwrap();
                let _ = sock.shutdown().await;
            }
        });

        let dir = temp_dir("refresh");
        let base = format!("http://{addr}");
        let m = refresh(&base, &dir).await.unwrap();
        assert_eq!(m.version, "1.9.9");
        assert!(dir.join(MANIFEST_NAME).exists() && dir.join(SHIM_NAME).exists());
        let (selected, loaded) = select_from_dir(&dir, ABI_VERSION).unwrap();
        assert_eq!(selected.version, "1.9.9");
        assert_eq!(loaded.as_bytes(), BUILTIN_CODE.as_bytes());
        server.abort();

        // 站点 404 → RUNTIME_FETCH_FAILED，缓存目录不被破坏
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bad_addr = listener.local_addr().unwrap();
        let bad_server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });
        let err = refresh(&format!("http://{bad_addr}"), &dir).await.unwrap_err();
        assert!(err.starts_with("RUNTIME_FETCH_FAILED"), "{err}");
        bad_server.abort();
        let (selected, _) = select_from_dir(&dir, ABI_VERSION).unwrap();
        assert_eq!(selected.version, "1.9.9");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
