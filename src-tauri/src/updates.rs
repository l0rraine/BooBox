use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{io::Write, time::Duration};
use tauri::{AppHandle, Emitter, Manager};

const LATEST: &str = "https://api.github.com/repos/l0rraine/BooBox/releases/latest";
const DOWNLOAD: &str = "https://github.com/l0rraine/BooBox/releases/download";
const MAX_SIZE: u64 = 300 * 1024 * 1024;

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    assets: Vec<Asset>,
    draft: bool,
    prerelease: bool,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    size: u64,
    digest: Option<String>,
}

#[derive(Serialize)]
pub struct Update {
    tag: String,
    name: String,
    size: u64,
    digest: String,
}

fn version(text: &str) -> Option<[u32; 3]> {
    let mut result = [0; 3];
    let mut parts = text.split('.');
    for n in &mut result {
        let part = parts.next()?;
        *n = part.parse().ok()?;
        if part != n.to_string() {
            return None;
        }
    }
    if parts.next().is_some() || result[0] > 2100 || result[1] > 999 || result[2] > 999 {
        return None;
    }
    Some(result)
}

fn select(release: Release, installed: &str, android: bool) -> Result<Option<Update>> {
    let tag = release.tag_name;
    ensure!(!release.draft && !release.prerelease, "非正式版本");
    let next = tag
        .strip_prefix('v')
        .and_then(version)
        .context("发布版本号无效")?;
    let local = installed.split_once("-local.");
    let current = version(local.map_or(installed, |(v, _)| v)).context("本机版本号无效")?;
    if next < current || (next == current && local.is_none()) {
        return Ok(None);
    }
    let platform = if android {
        "Android-arm64.apk"
    } else {
        "Windows-x64.zip"
    };
    let name = format!("BooBox-{tag}-{platform}");
    let asset = release
        .assets
        .into_iter()
        .find(|a| a.name == name)
        .context("此版本缺少对应设备的安装包")?;
    ensure!((1..=MAX_SIZE).contains(&asset.size), "安装包大小异常");
    let digest = asset
        .digest
        .as_deref()
        .and_then(|s| s.strip_prefix("sha256:"))
        .context("缺少 GitHub SHA-256 校验信息")?;
    ensure!(
        digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit()),
        "校验信息无效"
    );
    Ok(Some(Update {
        tag,
        name,
        size: asset.size,
        digest: digest.to_ascii_lowercase(),
    }))
}

fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent("BooBox-Updater")
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(600))
        .build()?)
}

async fn latest() -> Result<Option<Update>> {
    let res = client()?
        .get(LATEST)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .context("无法连接 GitHub")?;
    if res.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let release = res.error_for_status()?.json().await?;
    select(
        release,
        option_env!("BOOBOX_VERSION_NAME").unwrap_or(env!("CARGO_PKG_VERSION")),
        cfg!(target_os = "android"),
    )
}

#[tauri::command]
pub async fn check_release() -> Result<Option<Update>, String> {
    latest().await.map_err(|e| e.to_string())
}

fn verify(update: &Update, n: u64, hash: Sha256) -> Result<()> {
    ensure!(
        n == update.size && format!("{:x}", hash.finalize()) == update.digest,
        "安装包校验失败，请重新下载"
    );
    Ok(())
}

async fn download(app: AppHandle, tag: String) -> Result<String> {
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.try_lock().context("已有更新正在下载")?;
    let update = latest()
        .await
        .context("无法获取版本信息")?
        .context("暂无新版本")?;
    ensure!(update.tag == tag, "版本已变化，请重新检查更新");
    let android = cfg!(target_os = "android");
    let dir = if android {
        app.path().app_cache_dir()?.join("updates")
    } else {
        app.path().download_dir()?
    };
    std::fs::create_dir_all(&dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(&dir)?;
    let url = format!("{DOWNLOAD}/{}/{}", update.tag, update.name);
    let mut response = client()?
        .get(url)
        .send()
        .await
        .context("下载请求失败")?
        .error_for_status()
        .context("无法获取安装包")?;
    let mut hash = Sha256::new();
    let mut n = 0;
    let mut percent = 0;
    while let Some(chunk) = response.chunk().await.context("下载中断")? {
        n += chunk.len() as u64;
        ensure!(n <= update.size, "安装包超过预期大小");
        hash.update(&chunk);
        temp.write_all(&chunk)?;
        let p = n * 100 / update.size;
        if p != percent {
            percent = p;
            let _ = app.emit("release-progress", p);
        }
    }
    verify(&update, n, hash)?;
    temp.as_file().sync_all()?;
    let mut path = dir.join(&update.name);
    if android {
        path = dir.join("BooBox-update.apk");
        temp.persist(&path)?;
    } else {
        if path.exists() {
            path = dir.join(format!(
                "BooBox-{tag}-{}.zip",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)?
                    .as_millis()
            ));
        }
        temp.persist_noclobber(&path)?;
    }
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn download_release(app: AppHandle, tag: String) -> Result<String, String> {
    download(app, tag).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn example() -> Release {
        Release {
            tag_name: "v0.10.0".into(),
            draft: false,
            prerelease: false,
            assets: vec![Asset {
                name: "BooBox-v0.10.0-Android-arm64.apk".into(),
                size: 3,
                digest: Some(format!("sha256:{:x}", Sha256::digest(b"abc"))),
            }],
        }
    }
    #[test]
    fn release_selection() {
        assert!(select(example(), "0.9.9", true).unwrap().is_some());
        assert!(select(example(), "0.10.0", true).unwrap().is_none());
        assert!(select(example(), "0.10.0-local.3", true).unwrap().is_some());
        assert!(select(example(), "0.10.1-local.1", true).unwrap().is_none());
        assert!(select(example(), "1.0.0", true).unwrap().is_none());
        assert!(select(example(), "0.1.0", false).is_err());
        assert!(version("1.0.0/../").is_none());
        let mut bad = example();
        bad.assets[0].digest = None;
        assert!(select(bad, "0.1.0", true).is_err());
    }
    #[test]
    fn integrity() {
        let update = select(example(), "0.1.0", true).unwrap().unwrap();
        assert!(verify(&update, 3, Sha256::new().chain_update(b"abc")).is_ok());
        assert!(verify(&update, 3, Sha256::new().chain_update(b"abd")).is_err());
        assert!(verify(&update, 2, Sha256::new().chain_update(b"abc")).is_err());
    }
}
