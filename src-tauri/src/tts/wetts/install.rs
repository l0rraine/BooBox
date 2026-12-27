//! Installer for the pinned Baker export. prepare.py generates byte ranges and
//! the INT8 graph without tensor data. Stream the archive once, never unpack paths.
use anyhow::{bail, ensure, Result};
use flate2::read::GzDecoder;
use futures::StreamExt;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

const URL: &str = "https://modelscope.cn/datasets/wenet/wetts_pretrained_models/resolve/master/baker_bert_onnx.tar.gz";
const ARCHIVE_SIZE: u64 = 411_903_544;
pub const SIZE: u64 = 108_445_182;
const SHA: &str = "4eea5555bee297935ea28ba2b31e5834d17d93e22ee7d4848ce633223d9ce541";

pub fn verify(path: &Path) -> Result<()> {
    let mut input = File::open(path)?;
    ensure!(
        input.metadata()?.len() == SIZE,
        "文件大小不符，请选择 WeTTS INT8 模型"
    );
    let mut hash = Sha256::new();
    io::copy(&mut input, &mut hash)?;
    ensure!(
        format!("{:x}", hash.finalize()) == SHA,
        "WeTTS 校验失败，请重新下载或导入匹配的版本"
    );
    Ok(())
}

pub async fn download(app: &AppHandle, mut file: File) -> Result<()> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(1200))
        .build()?;
    let mut stream = client
        .get(URL)
        .send()
        .await?
        .error_for_status()?
        .bytes_stream();
    let mut done = 0;
    let mut last = Instant::now();
    while let Some(chunk) = stream.next().await {
        let data = chunk?;
        done += data.len() as u64;
        ensure!(done <= ARCHIVE_SIZE, "上游 WeTTS 包已变更");
        file.write_all(&data)?;
        if last.elapsed() >= Duration::from_millis(200) {
            let _ = app.emit("wetts-progress", done * 100 / ARCHIVE_SIZE);
            last = Instant::now();
        }
    }
    ensure!(done == ARCHIVE_SIZE, "WeTTS 下载不完整");
    let _ = app.emit("wetts-progress", 100);
    Ok(())
}

// Absolute byte offsets in the decompressed archive and the destination graph,
// output byte count, per-tensor scale, zero point, optional square transpose width.
type Range = (u64, u64, u64, f32, i32, usize);

fn convert(archive: File, out: &mut File) -> Result<()> {
    let plan: Vec<Range> = serde_json::from_reader(GzDecoder::new(&include_bytes!("plan.gz")[..]))?;
    let mut graph = GzDecoder::new(&include_bytes!("graph.gz")[..]);
    let mut ordered = plan.clone();
    ordered.sort_by_key(|r| r.1);
    let mut cursor = 0;
    for (_, dest, size, ..) in ordered {
        io::copy(&mut graph.by_ref().take(dest - cursor), out)?;
        cursor = dest + size;
        out.seek(SeekFrom::Start(cursor))?;
    }
    io::copy(&mut graph, out)?;
    let mut source = GzDecoder::new(archive);
    let mut buf = vec![0u8; 256 * 1024];
    cursor = 0;
    for (start, dest, size, scale, zero, width) in plan {
        io::copy(
            &mut Read::by_ref(&mut source).take(start - cursor),
            &mut io::sink(),
        )?;
        out.seek(SeekFrom::Start(dest))?;
        if scale == 0.0 {
            io::copy(&mut Read::by_ref(&mut source).take(size), out)?;
            cursor = start + size;
            continue;
        }
        cursor = start + size * 4;
        let mut left = size as usize;
        let mut transpose = Vec::with_capacity(width * width);
        while left > 0 {
            let n = left.min(buf.len() / 4);
            source.read_exact(&mut buf[..n * 4])?;
            for i in 0..n {
                let value = f32::from_le_bytes(buf[i * 4..i * 4 + 4].try_into().unwrap());
                buf[i] = ((value / scale).round_ties_even() as i32).wrapping_add(zero) as u8;
            }
            if width == 0 {
                out.write_all(&buf[..n])?;
            } else {
                transpose.extend_from_slice(&buf[..n]);
            }
            left -= n;
        }
        if width != 0 {
            for i in 0..width {
                for j in 0..i {
                    transpose.swap(i * width + j, j * width + i);
                }
            }
            out.write_all(&transpose)?;
        }
    }
    Ok(())
}

pub fn install(dest: &Path, mut input: File, archive: bool) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(dest.parent().unwrap())?;
    if archive {
        input.rewind()?;
        convert(input, tmp.as_file_mut())?;
    } else if io::copy(&mut Read::by_ref(&mut input).take(SIZE + 1), &mut tmp)? != SIZE {
        bail!("请选择 108 MB 的 wetts-q8.onnx");
    }
    verify(tmp.path())?;
    tmp.persist(dest)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_import_leaves_existing_model_intact() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("model");
        std::fs::write(&path, "existing").unwrap();
        assert!(install(&path, File::open(&path).unwrap(), false).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"existing");
        assert_eq!(root.path().read_dir().unwrap().count(), 1);
    }

    #[test]
    #[ignore = "requires WETTS_ARCHIVE and ORT_DYLIB"]
    fn real_archive_and_inference() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dest = root.path().join("wetts-q8.onnx");
        install(&dest, File::open(std::env::var("WETTS_ARCHIVE")?)?, true)?;
        let mut model = super::super::Frontend::load(&dest)?;
        for (text, want) in [
            ("😀三小只兴奋地跑了过来。", "zhi1"),
            ("他推开门，看见三小只正趴在窗台上晒太阳。", "zhi1"),
            ("三小只一起扑进了他的怀里。", "zhi1"),
            ("三小只挤在门口，等着他回来。", "zhi1"),
            ("她看着三小只在院子里追逐打闹。", "zhi1"),
            ("三小只齐刷刷地转过头来，眼睛里满是疑惑。", "zhi1"),
            ("城南三小只招一年级新生。", "zhi3"),
            ("城南三小只允许家长在门口等候。", "zhi3"),
            ("市三小只接收本片区的学生。", "zhi3"),
            ("今年第三小学扩招了，三小只招一年级新生。", "zhi3"),
        ] {
            let result = model.analyze(text)?;
            let offset = text.split('只').next().unwrap().encode_utf16().count();
            let pred = result.iter().find(|p| p.offset == offset).unwrap();
            assert_eq!(pred.pinyin, want);
            assert!(pred.confidence >= 0.75, "{text} {pred:?}");
            println!("{text} {pred:?}");
        }
        Ok(())
    }
}
