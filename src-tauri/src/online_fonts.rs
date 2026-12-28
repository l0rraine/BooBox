use crate::{font_dir, models::CustomFont, save_custom_font};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::{path::Path, time::Duration};
use tokio::sync::OnceCell;

const CATALOG: &str = "https://fonts.1jia.life/pick?fonts=huiwen-mincho-gbk%2Cgenryumin%2Ci-ming%2Clxgw-bright-code%2Clxgw-wenkai-screen%2Czhuque-fangsong&format=json";
const LIMIT: usize = 60 * 1024 * 1024;
static FONTS: OnceCell<Vec<OnlineFont>> = OnceCell::const_new();

#[derive(Deserialize)]
struct Catalog {
    version: u32,
    items: Vec<OnlineFont>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineFont {
    slug: String,
    name_zh: String,
    #[serde(skip_serializing)]
    download_url: String,
}

fn parse_catalog(data: &[u8]) -> Result<Vec<OnlineFont>, String> {
    let catalog: Catalog = serde_json::from_slice(data).map_err(|_| "字体清单格式错误")?;
    if catalog.version != 1 {
        return Err("暂不支持这个字体清单版本".into());
    }
    let mut seen = std::collections::HashSet::new();
    let items: Vec<_> = catalog
        .items
        .into_iter()
        .filter(|font| {
            let slug = &font.slug;
            let prefix = format!("https://fonts.1jia.life/fonts/{slug}/");
            let Some(file) = font.download_url.strip_prefix(&prefix) else {
                return false;
            };
            !slug.is_empty()
                && slug.len() <= 64
                && slug
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && !font.name_zh.trim().is_empty()
                && font.name_zh.chars().count() <= 40
                && file
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
                && (file.ends_with(".ttf") || file.ends_with(".otf"))
                && seen.insert(slug.clone())
        })
        .collect();
    if items.is_empty() {
        return Err("没有可下载的字体".into());
    }
    Ok(items)
}

fn client() -> Result<Client, String> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())
}

async fn fetch(url: &str, limit: usize, mut report: impl FnMut(u8)) -> Result<Vec<u8>, String> {
    let mut response = client()?
        .get(url)
        .send()
        .await
        .map_err(|e| format!("连接字体库失败：{e}"))?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("字体库响应异常：{}", response.status()));
    }
    let size = response.content_length().unwrap_or(0);
    if size > limit as u64 {
        return Err("文件超出大小限制".into());
    }
    let mut bytes = Vec::with_capacity(size as usize);
    let mut last = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("下载中断：{e}"))?
    {
        if bytes.len() + chunk.len() > limit {
            return Err("文件超出大小限制".into());
        }
        bytes.extend_from_slice(&chunk);
        if size > 0 {
            let pct = (bytes.len() as u64 * 100 / size).min(100) as u8;
            if pct > last {
                report(pct);
                last = pct;
            }
        }
    }
    if size != 0 && size != bytes.len() as u64 {
        return Err("下载不完整".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn list_online_fonts() -> Result<Vec<OnlineFont>, String> {
    FONTS
        .get_or_try_init(|| async { parse_catalog(&fetch(CATALOG, 128 * 1024, |_| {}).await?) })
        .await
        .cloned()
}

async fn download(dir: &Path, slug: &str, progress: impl FnMut(u8)) -> Result<CustomFont, String> {
    let font = list_online_fonts()
        .await?
        .into_iter()
        .find(|font| font.slug == slug)
        .ok_or("字体已不在清单中")?;
    let data = fetch(&font.download_url, LIMIT, progress).await?;
    if !matches!(crate::sniff_font_ext(&data), Some("ttf" | "otf"))
        || ttf_parser::Face::parse(&data, 0).is_err()
    {
        return Err("字体文件损坏或格式不支持".into());
    }
    save_custom_font(dir, data, &font.name_zh, Some(font.slug))
}

#[tauri::command]
pub async fn download_online_font(
    app: tauri::AppHandle,
    slug: String,
    progress: tauri::ipc::Channel<u8>,
) -> Result<CustomFont, String> {
    download(&font_dir(&app)?, &slug, |pct| {
        let _ = progress.send(pct);
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_only_accepts_hosted_fonts() {
        let list = serde_json::json!({"version":1,"items":[
            {"slug":"kai","nameZh":"楷体","downloadUrl":"https://other.test/fonts/kai/k.ttf"},
            {"slug":"kai","nameZh":"楷体","downloadUrl":"https://fonts.1jia.life/fonts/kai/../k.ttf"},
            {"slug":"kai","nameZh":"楷体","downloadUrl":"https://fonts.1jia.life/fonts/kai/test.otf"},
            {"slug":"kai","nameZh":"楷体","downloadUrl":"https://fonts.1jia.life/fonts/kai/test.ttf"}
        ]});
        let fonts = parse_catalog(&serde_json::to_vec(&list).unwrap()).unwrap();
        assert_eq!(fonts.len(), 1);
        assert!(fonts[0].download_url.ends_with("test.otf"));
        assert!(parse_catalog(b"{}").is_err());
        assert!(parse_catalog(br#"{"version":1,"items":[]}"#).is_err());
    }

    #[tokio::test]
    #[ignore = "在线验证字体清单及下载，需联网"]
    async fn download_real_font() {
        let dir = tempfile::tempdir().unwrap();
        let mut percent = 0;
        let font = download(dir.path(), "zhuque-fangsong", |p| percent = p)
            .await
            .unwrap();
        assert_eq!(font.name, "朱雀仿宋");
        assert_eq!(font.source_slug.as_deref(), Some("zhuque-fangsong"));
        assert!(percent == 0 || percent == 100);
        assert!(Path::new(&font.path).starts_with(dir.path()));
        let bytes = std::fs::read(&font.path).unwrap();
        assert_eq!(font.id, crate::sha256_hex(&bytes)[..16]);
        assert!(ttf_parser::Face::parse(&bytes, 0)
            .unwrap()
            .glyph_index('书')
            .is_some());
        assert!(download(dir.path(), "not-listed", |_| {}).await.is_err());
    }
}
