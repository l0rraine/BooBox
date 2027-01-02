//! g2pW INT8 ONNX 的下载、导入与校验。
use anyhow::{bail, ensure, Result};
use sha2::{Digest, Sha256};
use std::{
    io::{self, Read, Seek, Write},
    path::Path,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

const URL: &str =
    "https://huggingface.co/ONLY4DarkKnight/g2pW-int8-onnx/resolve/main/g2pw.int8.onnx";
pub const SIZE: u64 = 159_287_335;
const SHA: &str = "f62c27a1cb918b06470a7b6030cf9786e9a8c068080b0ce50ec44ea21a9b1c22";

pub fn verify(path: &Path) -> Result<()> {
    let mut input = std::fs::File::open(path)?;
    ensure!(
        input.metadata()?.len() == SIZE,
        "文件大小不符，请选择 159 MB 的 g2pw.int8.onnx"
    );
    let mut hash = Sha256::new();
    io::copy(&mut input, &mut hash)?;
    ensure!(
        format!("{:x}", hash.finalize()) == SHA,
        "g2pW 模型校验失败，请重新下载或导入匹配的版本"
    );
    Ok(())
}

pub async fn download(app: &AppHandle, mut file: std::fs::File) -> Result<std::fs::File> {
    use futures::StreamExt;
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(1800))
        .build()?;
    let mut stream = client
        .get(URL)
        .send()
        .await?
        .error_for_status()?
        .bytes_stream();
    let mut done = 0u64;
    let mut last = Instant::now();
    while let Some(chunk) = stream.next().await {
        let data = chunk?;
        done += data.len() as u64;
        ensure!(done <= SIZE, "上游 g2pW 模型已变更");
        file.write_all(&data)?;
        if last.elapsed() >= Duration::from_millis(200) {
            let _ = app.emit("g2pw-progress", done * 100 / SIZE);
            last = Instant::now();
        }
    }
    ensure!(done == SIZE, "g2pW 下载不完整");
    let _ = app.emit("g2pw-progress", 100);
    rewind_download(file)
}

fn rewind_download(mut file: std::fs::File) -> Result<std::fs::File> {
    file.rewind()?;
    Ok(file)
}

pub fn install(dest: &Path, mut input: std::fs::File) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(dest.parent().unwrap())?;
    if io::copy(&mut Read::by_ref(&mut input).take(SIZE + 1), &mut tmp)? != SIZE {
        bail!("请选择 159 MB 的 g2pw.int8.onnx");
    }
    verify(tmp.path())?;
    tmp.persist(dest)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completed_download_is_read_from_the_start() {
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(b"model").unwrap();
        let mut input = rewind_download(file).unwrap();
        let mut bytes = Vec::new();
        input.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"model");
    }

    #[test]
    fn failed_import_leaves_existing_model_intact() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("model");
        std::fs::write(&path, "existing").unwrap();
        assert!(install(&path, std::fs::File::open(&path).unwrap()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"existing");
        assert_eq!(root.path().read_dir().unwrap().count(), 1);
    }
}
