//! Only index public OS font directories. Never accept a path from the WebView.
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::OnceLock,
};

#[derive(Clone, serde::Serialize)]
pub struct SystemFont {
    id: String,
    name: String,
    chinese: bool,
}

fn roots() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let mut dirs = Vec::new();
        if let Some(root) = std::env::var_os("WINDIR") {
            dirs.push(PathBuf::from(root).join("Fonts"));
        }
        if let Some(root) = std::env::var_os("LOCALAPPDATA") {
            dirs.push(PathBuf::from(root).join("Microsoft/Windows/Fonts"));
        }
        dirs
    }
    #[cfg(target_os = "android")]
    {
        [
            "/system/fonts",
            "/product/fonts",
            "/vendor/fonts",
            "/system_ext/fonts",
        ]
        .into_iter()
        .map(PathBuf::from)
        .collect()
    }
    #[cfg(not(any(windows, target_os = "android")))]
    {
        Vec::new()
    }
}

fn files() -> &'static BTreeMap<String, PathBuf> {
    static FILES: OnceLock<BTreeMap<String, PathBuf>> = OnceLock::new();
    FILES.get_or_init(|| {
        let mut files = BTreeMap::new();
        for root in roots() {
            let Ok(entries) = std::fs::read_dir(root) else {
                continue;
            };
            for entry in entries.flatten() {
                if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                    continue;
                }
                let path = entry.path();
                let ext = path
                    .extension()
                    .and_then(|v| v.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if !matches!(ext.as_str(), "ttf" | "otf" | "ttc" | "otc") {
                    continue;
                }
                let digest = format!("{:x}", Sha256::digest(path.to_string_lossy().as_bytes()));
                files.insert(format!("sys-{}", &digest[..24]), path);
            }
        }
        files
    })
}

pub fn resolve(id: &str) -> Result<PathBuf, String> {
    files()
        .get(id)
        .cloned()
        .ok_or_else(|| "系统字体不可用，请重新选择".to_owned())
}

fn describe(id: &str, path: &Path) -> Option<SystemFont> {
    use ttf_parser::{name_id, Face};
    if std::fs::metadata(path).ok()?.len() > 64 * 1024 * 1024 {
        return None;
    }
    let data = std::fs::read(path).ok()?;
    // FontFace uses the first face of a collection.
    let face = Face::parse(&data, 0).ok()?;
    let chinese = ['中', '文', '书']
        .iter()
        .all(|c| face.glyph_index(*c).is_some());
    let name = face
        .names()
        .into_iter()
        .filter_map(|n| {
            if !matches!(n.name_id, name_id::FULL_NAME | name_id::FAMILY) {
                return None;
            }
            let value = n.to_string()?;
            let value = value.trim();
            if value.is_empty() {
                return None;
            }
            let language = match n.language_id {
                0x0804 => 3,
                0x0404 | 0x0c04 => 2,
                0x0409 => 1,
                _ => 0,
            };
            Some((
                (n.name_id == name_id::FULL_NAME, language),
                value.chars().take(96).collect::<String>(),
            ))
        })
        .max_by_key(|(rank, _)| *rank)?
        .1;
    Some(SystemFont {
        id: id.to_owned(),
        name,
        chinese,
    })
}

#[tauri::command]
pub async fn list_system_fonts() -> Result<Vec<SystemFont>, String> {
    static INDEX: OnceLock<Vec<SystemFont>> = OnceLock::new();
    tauri::async_runtime::spawn_blocking(|| {
        INDEX
            .get_or_init(|| {
                let mut fonts: Vec<_> = files()
                    .iter()
                    .filter_map(|(id, path)| describe(id, path))
                    .collect();
                fonts.sort_by(|a, b| b.chinese.cmp(&a.chinese).then(a.name.cmp(&b.name)));
                fonts.dedup_by(|a, b| a.name == b.name);
                fonts
            })
            .clone()
    })
    .await
    .map_err(|e| e.to_string())
}
