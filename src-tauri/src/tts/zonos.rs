//! ZONOS3-Mini 本地朗读：模型管理（最小集 ~880MB）+ 本机回环 HTTP 文件服务。
//!
//! 合成在 WebView 的 WebGPU Worker 里完成（`public/web-engine/*`），这里只负责：
//!   * 模型是否完整 / 占用多少 / 有哪些音色（`tts_info` 用）；
//!   * 从 hf-mirror 下载最小集（backbone + zac + steer + laci + 1~2 个预置音色）；
//!   * 导入本地模型文件夹或 zip、导入克隆音色；
//!   * 在 127.0.0.1 随机端口起一个只读文件服务，把模型目录暴露给引擎 Worker
//!     （`engine.init(..., { base, cache: false })` 直接从这里读，不再往 Cache Storage 复制一份）。
//!
//! 剔除的 `encoder` / `teacher` / `spk` / `edit` / `aligner` / `zac-full_mr` 在引擎里都是懒加载，
//! 目录不存在时自动跳过，因此最小集只支持默认音色与自备音色，不提供现场克隆和语音编辑入口。

pub mod voice_zip;

use super::{download_one, models_root, DownloadProgress};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

pub const ID: &str = "zonos3";
pub const REPO: &str = "Zyphra/ZONOS3-Mini";
/// 最小集实际字节数：backbone 675,021,166 + zac 245,575,326 + steer 204,960
/// + laci 327,546 + 两个中文预置音色（含预览）1,182,966。
pub const BYTES: u64 = 922_311_964;
pub const HINT: &str = "约 880MB · 中文朗读 · 2 个中文预置音色 · 支持风格控制";

const HF_BASE: &str = "https://hf-mirror.com/Zyphra/ZONOS3-Mini/resolve/main/web/";

#[derive(Default)]
pub struct State {
    base: Mutex<Option<String>>,
}

pub fn model_dir(root: &Path) -> PathBuf {
    root.join(ID)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VoiceEntry {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub file: String,
    pub codes: String,
    pub embedding: String,
}

#[derive(Deserialize)]
struct Manifest {
    shards: Vec<String>,
}

fn nonempty(path: &Path) -> bool {
    path.metadata().map(|m| m.is_file() && m.len() > 0).unwrap_or(false)
}

fn manifest_shards(path: &Path) -> Option<Vec<String>> {
    let text = std::fs::read_to_string(path).ok()?;
    let man: Manifest = serde_json::from_str(&text).ok()?;
    Some(man.shards)
}

pub fn read_voices(dir: &Path) -> Option<Vec<VoiceEntry>> {
    let text = std::fs::read_to_string(dir.join("voices/voices.json")).ok()?;
    serde_json::from_str(&text).ok()
}

/// 模型是否完整：manifest 列出的分片、steer、laci index 指向的头文件、音色的 codes/embedding。
pub fn installed(dir: &Path) -> bool {
    let backbone = dir.join("backbone");
    let Some(shards) = manifest_shards(&backbone.join("manifest.json")) else {
        return false;
    };
    if shards.is_empty() || !shards.iter().all(|s| nonempty(&backbone.join(s))) {
        return false;
    }
    let zac = dir.join("zac");
    let Some(shards) = manifest_shards(&zac.join("manifest.json")) else {
        return false;
    };
    if shards.is_empty() || !shards.iter().all(|s| nonempty(&zac.join(s))) {
        return false;
    }
    if !nonempty(&dir.join("companions/steer.gguf")) {
        return false;
    }
    let laci = dir.join("laci");
    let Ok(index_text) = std::fs::read_to_string(laci.join("index.json")) else {
        return false;
    };
    let Ok(index) = serde_json::from_str::<BTreeMap<String, String>>(&index_text) else {
        return false;
    };
    if index.is_empty() {
        return false;
    }
    let mut files: Vec<&String> = index.values().collect();
    files.sort();
    files.dedup();
    if !files.iter().all(|f| nonempty(&laci.join(f))) {
        return false;
    }
    let Some(voices) = read_voices(dir) else {
        return false;
    };
    if voices.is_empty() {
        return false;
    }
    voices.iter().all(|v| {
        nonempty(&dir.join("voices").join(&v.codes)) && nonempty(&dir.join("voices").join(&v.embedding))
    })
}

pub fn voices(dir: &Path) -> Vec<String> {
    let mut ids: Vec<String> = read_voices(dir)
        .unwrap_or_default().into_iter().map(|v| v.id).collect();
    if let Ok(packs) = voice_zip::read_packs(dir) {
        ids.extend(packs.into_keys());
    }
    ids
}

/// 模型目录（含未下完的文件）当前占用字节数。
pub fn dir_bytes(dir: &Path) -> u64 {
    fn walk(path: &Path, total: &mut u64) {
        let Ok(rd) = std::fs::read_dir(path) else {
            return;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_dir() {
                walk(&p, total);
            } else if meta.is_file() {
                *total += meta.len();
            }
        }
    }
    let mut total = 0;
    walk(dir, &mut total);
    total
}

// ---------------------------------------------------------------- 下载

fn file_url(rel: &str) -> Result<String, String> {
    let base = url::Url::parse(HF_BASE).map_err(|e| e.to_string())?;
    // 官方音色目录里有空格（如 Mandarin Chinese/...），手动编码避免相对 URL 解析差异。
    let encoded = rel.replace(' ', "%20");
    base.join(&encoded).map(|u| u.to_string()).map_err(|e| e.to_string())
}

async fn fetch_text(client: &reqwest::Client, url: &str) -> Result<String, String> {
    let resp = client.get(url).send().await.map_err(|e| format!("请求失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    resp.text().await.map_err(|e| format!("读取响应失败: {e}"))
}

fn emit_progress(app: &AppHandle, file: &str, done: u64, total: u64) {
    let percent = if total > 0 {
        (done as f64 / total as f64 * 100.0).min(99.5)
    } else {
        0.0
    };
    let _ = app.emit(
        "tts-download",
        DownloadProgress {
            model: ID.to_string(),
            file: file.to_string(),
            done,
            total,
            percent,
        },
    );
}

fn write_text(
    app: &AppHandle,
    dir: &Path,
    rel: &str,
    text: &str,
    done: u64,
    total: u64,
) -> Result<u64, String> {
    let dest = dir.join(rel);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let len = text.len() as u64;
    if dest.metadata().map(|m| m.len() == len).unwrap_or(false) {
        return Ok(len);
    }
    std::fs::write(&dest, text.as_bytes()).map_err(|e| format!("写入 {rel} 失败: {e}"))?;
    emit_progress(app, rel, done + len, total);
    Ok(len)
}

/// 下载一个文件：`dest_rel` 是本地落盘相对路径，`src_rel` 是模型仓库 web/ 下的源路径。
/// 两者通常相同，只有预置音色不同（官方路径带 `Mandarin Chinese/` 且文件名不同）。
async fn fetch_file_from(
    client: &reqwest::Client,
    app: &AppHandle,
    dir: &Path,
    dest_rel: &str,
    src_rel: &str,
    done: u64,
    total: u64,
) -> Result<u64, String> {
    let dest = dir.join(dest_rel);
    if let Ok(meta) = dest.metadata() {
        if meta.is_file() && meta.len() > 0 {
            return Ok(meta.len());
        }
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let file_name = dest
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into());
    let tmp = dest.with_file_name(format!(".{file_name}.part"));
    let url = file_url(src_rel)?;
    match download_one(client, app, ID, dest_rel, &url, &tmp, dir, done, total, 1).await {
        Ok(size) => {
            std::fs::rename(&tmp, &dest).map_err(|e| format!("落盘 {dest_rel} 失败: {e}"))?;
            Ok(size)
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(format!("下载 {dest_rel} 失败（{src_rel}）：{e}"))
        }
    }
}

async fn fetch_file(
    client: &reqwest::Client,
    app: &AppHandle,
    dir: &Path,
    rel: &str,
    done: u64,
    total: u64,
) -> Result<u64, String> {
    fetch_file_from(client, app, dir, rel, rel, done, total).await
}

fn parse_shards(text: &str, what: &str) -> Result<Vec<String>, String> {
    let man: Manifest = serde_json::from_str(text).map_err(|e| format!("{what} 清单格式异常：{e}"))?;
    if man.shards.is_empty() {
        return Err(format!("{what} 清单里没有分片"));
    }
    Ok(man.shards)
}

/// 从官方音色表里挑 1~2 个预置音色（中文女声 Meilin + 中文男声 Haoran）。
fn pick_voices(official: &[VoiceEntry]) -> Vec<(String, VoiceEntry)> {
    let mut out = Vec::new();
    for (id, needle) in [("meilin", "Meilin"), ("haoran", "Haoran")] {
        if let Some(v) = official
            .iter()
            .find(|v| v.label.starts_with(needle) || v.id.contains(needle))
        {
            out.push((id.to_string(), v.clone()));
        }
    }
    if out.is_empty() {
        for (i, v) in official.iter().take(2).enumerate() {
            out.push((format!("voice{}", i + 1), v.clone()));
        }
    }
    out
}

struct VoicePlan {
    codes_dest: String,
    embedding_dest: String,
    audio_dest: String,
    codes_src: Option<String>,
    embedding_src: Option<String>,
    audio_src: Option<String>,
}

/// 官方音色条目 → 本地扁平文件名 + 仓库源路径（官方路径带 `Mandarin Chinese/` 等目录和长文件名）。
fn voice_plan(new_id: &str, v: &VoiceEntry) -> VoicePlan {
    let ext = Path::new(&v.file)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty())
        .unwrap_or("wav")
        .to_ascii_lowercase();
    VoicePlan {
        codes_dest: format!("voices/{new_id}.codes.npy"),
        embedding_dest: format!("voices/{new_id}.embedding.npy"),
        audio_dest: format!("voices/{new_id}.{ext}"),
        codes_src: (!v.codes.is_empty()).then(|| format!("voices/{}", v.codes)),
        embedding_src: (!v.embedding.is_empty()).then(|| format!("voices/{}", v.embedding)),
        audio_src: (!v.file.is_empty()).then(|| format!("voices/{}", v.file)),
    }
}

/// 下载 ZONOS3-Mini 最小集到 `models/zonos3/`。已存在的文件跳过，可断点续下。
pub async fn download(app: &AppHandle, root: &Path) -> Result<(), String> {
    let dir = model_dir(root);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建模型目录失败: {e}"))?;
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(900))
        .build()
        .map_err(|e| e.to_string())?;
    let total = BYTES;
    let mut done: u64 = 0;

    // 1. backbone（Q4_0 专家 + Q8_0 混合量化骨干）
    let bb_manifest = fetch_text(&client, &file_url("backbone/manifest.json")?).await
        .map_err(|e| format!("获取骨干模型清单失败：{e}"))?;
    let shards = parse_shards(&bb_manifest, "骨干")?;
    done += write_text(app, &dir, "backbone/manifest.json", &bb_manifest, done, total)?;
    for shard in &shards {
        let rel = format!("backbone/{shard}");
        done += fetch_file(&client, app, &dir, &rel, done, total).await?;
    }

    // 2. zac（默认 keep2 解码器）
    let zac_manifest = fetch_text(&client, &file_url("zac/manifest.json")?).await
        .map_err(|e| format!("获取解码器清单失败：{e}"))?;
    let shards = parse_shards(&zac_manifest, "解码器")?;
    done += write_text(app, &dir, "zac/manifest.json", &zac_manifest, done, total)?;
    for shard in &shards {
        let rel = format!("zac/{shard}");
        done += fetch_file(&client, app, &dir, &rel, done, total).await?;
    }

    // 3. companions/steer.gguf（风格控制参数）
    done += fetch_file(&client, app, &dir, "companions/steer.gguf", done, total).await?;

    // 4. laci（43 个语种对齐头 + index）
    let laci_index = fetch_text(&client, &file_url("laci/index.json")?).await
        .map_err(|e| format!("获取对齐头索引失败：{e}"))?;
    let index: BTreeMap<String, String> =
        serde_json::from_str(&laci_index).map_err(|e| format!("对齐头索引格式异常：{e}"))?;
    done += write_text(app, &dir, "laci/index.json", &laci_index, done, total)?;
    let mut heads: Vec<String> = index.values().cloned().collect();
    heads.sort();
    heads.dedup();
    for file in &heads {
        let rel = format!("laci/{file}");
        done += fetch_file(&client, app, &dir, &rel, done, total).await?;
    }

    // 5. 裁剪后的预置音色（只保留 2 个中文音色）
    let official_text = fetch_text(&client, &file_url("voices/voices.json")?).await
        .map_err(|e| format!("获取音色清单失败：{e}"))?;
    let official: Vec<VoiceEntry> =
        serde_json::from_str(&official_text).map_err(|e| format!("音色清单格式异常：{e}"))?;
    let picks = pick_voices(&official);
    if picks.is_empty() {
        return Err("官方音色清单为空".into());
    }
    let mut trimmed: Vec<VoiceEntry> = Vec::new();
    for (new_id, v) in picks {
        let plan = voice_plan(&new_id, &v);
        if let Some(src) = plan.codes_src.as_deref() {
            done += fetch_file_from(&client, app, &dir, &plan.codes_dest, src, done, total).await?;
        }
        if let Some(src) = plan.embedding_src.as_deref() {
            done += fetch_file_from(&client, app, &dir, &plan.embedding_dest, src, done, total).await?;
        }
        if let Some(src) = plan.audio_src.as_deref() {
            // 预览音频可选：下载失败不阻断模型安装，只是没有试听音频。
            match fetch_file_from(&client, app, &dir, &plan.audio_dest, src, done, total).await {
                Ok(n) => done += n,
                Err(e) => eprintln!("[zonos] 跳过预览音频 {}：{e}", v.file),
            }
        }
        trimmed.push(VoiceEntry {
            id: new_id.clone(),
            label: v.label.clone(),
            file: plan.audio_dest,
            codes: format!("{new_id}.codes.npy"),
            embedding: format!("{new_id}.embedding.npy"),
        });
    }
    let voices_json = serde_json::to_string_pretty(&trimmed).map_err(|e| e.to_string())?;
    let _ = write_text(app, &dir, "voices/voices.json", &voices_json, done, total)?;

    if !installed(&dir) {
        return Err("模型文件不完整，请检查网络后重试下载".into());
    }
    emit_progress(app, "voices/voices.json", total, total);
    let _ = app.emit("tts-download-done", ID.to_string());
    Ok(())
}

// ---------------------------------------------------------------- 本机回环文件服务

pub fn ensure_server(app: &AppHandle) -> Result<String, String> {
    let state = app.state::<State>();
    let mut guard = state.base.lock().map_err(|_| "ZONOS 服务状态锁失败".to_string())?;
    if let Some(base) = guard.as_ref() {
        return Ok(base.clone());
    }
    let root = model_dir(&models_root(app)?);
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("启动本地模型服务失败: {e}"))?;
    std_listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = std_listener.local_addr().map_err(|e| e.to_string())?.port();
    let base = format!("http://127.0.0.1:{port}/models/");
    tauri::async_runtime::spawn(async move {
        match tokio::net::TcpListener::from_std(std_listener) {
            Ok(listener) => serve(listener, root).await,
            Err(e) => eprintln!("[zonos] 本地模型服务启动失败: {e}"),
        }
    });
    *guard = Some(base.clone());
    Ok(base)
}

/// 前端启动引擎前拿模型目录的 loopback 地址。
#[tauri::command]
pub fn zonos_server(app: AppHandle) -> Result<String, String> {
    ensure_server(&app)
}

pub async fn serve(listener: tokio::net::TcpListener, root: PathBuf) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let root = root.clone();
                tokio::spawn(async move {
                    handle_conn(stream, root).await;
                });
            }
            Err(e) => {
                eprintln!("[zonos] accept: {e}");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

fn cors_headers(preflight: bool) -> String {
    if preflight {
        "Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n\
         Access-Control-Allow-Headers: *\r\n\
         Access-Control-Allow-Private-Network: true\r\n\
         Access-Control-Max-Age: 600\r\n\
         Cross-Origin-Resource-Policy: cross-origin\r\n\
         Cache-Control: no-store\r\n"
            .to_string()
    } else {
        "Access-Control-Allow-Origin: *\r\n\
         Cross-Origin-Resource-Policy: cross-origin\r\n\
         Cache-Control: no-store\r\n"
            .to_string()
    }
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                if i + 2 >= bytes.len() {
                    return None;
                }
                let hi = (bytes[i + 1] as char).to_digit(16)?;
                let lo = (bytes[i + 2] as char).to_digit(16)?;
                out.push((hi * 16 + lo) as u8);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn safe_relative(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') || rel.contains('\0') {
        return false;
    }
    rel.split('/').all(|seg| !seg.is_empty() && seg != "." && seg != ".." && !seg.contains(':'))
}

fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "json" => "application/json",
        "js" => "text/javascript",
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "npy" => "application/octet-stream",
        _ => "application/octet-stream",
    }
}

async fn write_simple(
    stream: &mut tokio::net::TcpStream,
    status: u16,
    reason: &str,
    mime: &str,
    body: &[u8],
    head_only: bool,
) {
    use tokio::io::AsyncWriteExt;
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\n{}Connection: close\r\n\r\n",
        body.len(),
        cors_headers(false)
    );
    if stream.write_all(header.as_bytes()).await.is_err() {
        return;
    }
    if !head_only {
        let _ = stream.write_all(body).await;
    }
}

async fn handle_conn(mut stream: tokio::net::TcpStream, root: PathBuf) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut buf = vec![0u8; 16 * 1024];
    let mut len = 0usize;
    loop {
        if len == buf.len() {
            break;
        }
        match tokio::time::timeout(Duration::from_secs(10), stream.read(&mut buf[len..])).await {
            Ok(Ok(0)) => return,
            Ok(Ok(n)) => {
                len += n;
                if buf[..len].windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            _ => return,
        }
    }
    let head = String::from_utf8_lossy(&buf[..len]);
    let first = head.lines().next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");

    if method == "OPTIONS" {
        let resp = format!(
            "HTTP/1.1 204 No Content\r\n{}Content-Length: 0\r\nConnection: close\r\n\r\n",
            cors_headers(true)
        );
        let _ = stream.write_all(resp.as_bytes()).await;
        return;
    }
    let head_only = method == "HEAD";
    if method != "GET" && method != "HEAD" {
        write_simple(&mut stream, 405, "Method Not Allowed", "text/plain; charset=utf-8", b"method not allowed", head_only).await;
        return;
    }
    let mut path = target.split('?').next().unwrap_or("");
    if let Some(rest) = path.strip_prefix("http://").or_else(|| path.strip_prefix("https://")) {
        path = rest.find('/').map(|i| &rest[i..]).unwrap_or("/");
    }
    let Some(rel) = path.strip_prefix("/models/") else {
        write_simple(&mut stream, 404, "Not Found", "text/plain; charset=utf-8", b"not found", head_only).await;
        return;
    };
    let Some(decoded) = percent_decode(rel) else {
        write_simple(&mut stream, 400, "Bad Request", "text/plain; charset=utf-8", b"bad path", head_only).await;
        return;
    };
    if !safe_relative(&decoded) {
        write_simple(&mut stream, 404, "Not Found", "text/plain; charset=utf-8", b"not found", head_only).await;
        return;
    }
    let Ok(root_canon) = root.canonicalize() else {
        write_simple(&mut stream, 404, "Not Found", "text/plain; charset=utf-8", b"not found", head_only).await;
        return;
    };
    let candidate = root.join(&decoded);
    let Ok(file_canon) = candidate.canonicalize() else {
        write_simple(&mut stream, 404, "Not Found", "text/plain; charset=utf-8", b"not found", head_only).await;
        return;
    };
    if !file_canon.starts_with(&root_canon) || file_canon.ends_with(voice_zip::PACKS) {
        write_simple(&mut stream, 404, "Not Found", "text/plain; charset=utf-8", b"not found", head_only).await;
        return;
    }
    let meta = match tokio::fs::metadata(&file_canon).await {
        Ok(m) if m.is_file() => m,
        _ => {
            write_simple(&mut stream, 404, "Not Found", "text/plain; charset=utf-8", b"not found", head_only).await;
            return;
        }
    };
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\n{}Connection: close\r\n\r\n",
        mime_for(&file_canon),
        meta.len(),
        cors_headers(false)
    );
    if stream.write_all(header.as_bytes()).await.is_err() {
        return;
    }
    if head_only {
        return;
    }
    let Ok(mut file) = tokio::fs::File::open(&file_canon).await else {
        return;
    };
    let mut chunk = vec![0u8; 256 * 1024];
    loop {
        match file.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                if stream.write_all(&chunk[..n]).await.is_err() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let _ = stream.shutdown().await;
}

// ---------------------------------------------------------------- 导入

#[derive(Serialize, Clone)]
struct ImportProgress {
    done: u64,
    total: u64,
    percent: f64,
}

fn emit_import(app: &AppHandle, done: u64, total: u64) {
    let percent = if total > 0 {
        (done as f64 / total as f64 * 100.0).min(99.5)
    } else {
        0.0
    };
    let _ = app.emit("zonos-import", ImportProgress { done, total, percent });
}

fn find_model_root(path: &Path) -> Option<PathBuf> {
    fn walk(dir: &Path, depth: usize) -> Option<PathBuf> {
        if dir.join("backbone/manifest.json").is_file() && dir.join("zac/manifest.json").is_file() {
            return Some(dir.to_path_buf());
        }
        if depth == 0 {
            return None;
        }
        let rd = std::fs::read_dir(dir).ok()?;
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if let Some(found) = walk(&p, depth - 1) {
                    return Some(found);
                }
            }
        }
        None
    }
    walk(path, 3)
}

/// 最小集需要的文件（相对模型根目录）：骨干 / 解码器分片、steer、laci 头、voices.json 与登记的音色文件。
fn minimal_files(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut out: Vec<PathBuf> = Vec::new();
    let bb = dir.join("backbone");
    let shards = manifest_shards(&bb.join("manifest.json"))
        .ok_or_else(|| "缺少骨干模型清单（backbone/manifest.json）".to_string())?;
    out.push(PathBuf::from("backbone/manifest.json"));
    for s in shards {
        out.push(PathBuf::from("backbone").join(s));
    }
    let zac = dir.join("zac");
    let shards = manifest_shards(&zac.join("manifest.json"))
        .ok_or_else(|| "缺少解码器清单（zac/manifest.json）".to_string())?;
    out.push(PathBuf::from("zac/manifest.json"));
    for s in shards {
        out.push(PathBuf::from("zac").join(s));
    }
    out.push(PathBuf::from("companions/steer.gguf"));
    let laci = dir.join("laci");
    let index_text = std::fs::read_to_string(laci.join("index.json"))
        .map_err(|_| "缺少对齐头索引（laci/index.json）".to_string())?;
    let index: BTreeMap<String, String> =
        serde_json::from_str(&index_text).map_err(|e| format!("对齐头索引格式异常：{e}"))?;
    if index.is_empty() {
        return Err("对齐头索引为空".into());
    }
    out.push(PathBuf::from("laci/index.json"));
    let mut heads: Vec<String> = index.values().cloned().collect();
    heads.sort();
    heads.dedup();
    for f in heads {
        out.push(PathBuf::from("laci").join(f));
    }
    let voices = read_voices(dir).ok_or_else(|| "缺少音色清单（voices/voices.json）".to_string())?;
    if voices.is_empty() {
        return Err("音色清单里没有音色".into());
    }
    out.push(PathBuf::from("voices/voices.json"));
    for v in voices {
        out.push(PathBuf::from("voices").join(&v.codes));
        out.push(PathBuf::from("voices").join(&v.embedding));
        if !v.file.is_empty() {
            let audio = PathBuf::from("voices").join(&v.file);
            if nonempty(&dir.join(&audio)) {
                out.push(audio);
            }
        }
    }
    for rel in &out {
        if !nonempty(&dir.join(rel)) {
            return Err(format!("缺少 {}", rel.display()));
        }
    }
    Ok(out)
}

fn temp_import_dir(root: &Path) -> Result<PathBuf, String> {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let base = root.parent().ok_or_else(|| "模型目录没有父目录".to_string())?;
    std::fs::create_dir_all(base).map_err(|e| format!("创建目录失败: {e}"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = base.join(format!(".zonos3-import-{stamp}-{seq}"));
    if dir.exists() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败: {e}"))?;
    Ok(dir)
}

fn swap_into_place(tmp_root: &Path, dest: &Path) -> Result<(), String> {
    if !installed(tmp_root) {
        return Err("导入的文件不是完整的 ZONOS3-Mini 最小模型集（需要骨干、解码器、风格控制、对齐头、音色等目录）".into());
    }
    if dest.exists() {
        std::fs::remove_dir_all(dest).map_err(|e| format!("替换旧模型失败: {e}"))?;
    }
    std::fs::rename(tmp_root, dest).map_err(|e| format!("落盘模型失败: {e}"))?;
    Ok(())
}

fn copy_model_dir(app: &AppHandle, src: &Path, dest: &Path) -> Result<(), String> {
    let rels = minimal_files(src)?;
    let mut files: Vec<(PathBuf, PathBuf, u64)> = Vec::new();
    for rel in rels {
        let from = src.join(&rel);
        let size = from.metadata().map(|m| m.len()).unwrap_or(0);
        files.push((from, rel, size));
    }
    let total: u64 = files.iter().map(|(_, _, n)| *n).sum();
    let tmp = temp_import_dir(dest)?;
    let result = (|| -> Result<(), String> {
        let mut done = 0u64;
        let mut last = Instant::now() - Duration::from_secs(1);
        for (from, rel, size) in &files {
            let to = tmp.join(rel);
            if let Some(parent) = to.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
            }
            std::fs::copy(from, &to).map_err(|e| format!("复制 {} 失败: {e}", rel.display()))?;
            done += *size;
            if last.elapsed() >= Duration::from_millis(200) {
                last = Instant::now();
                emit_import(app, done, total);
            }
        }
        swap_into_place(&tmp, dest)
    })();
    if result.is_err() && tmp.exists() {
        let _ = std::fs::remove_dir_all(&tmp);
    }
    result
}

fn extract_zip<R: std::io::Read + std::io::Seek>(app: &AppHandle, reader: R, dest: &Path) -> Result<(), String> {
    let mut zip = zip::ZipArchive::new(reader).map_err(|e| format!("不是有效的压缩包：{e}"))?;
    if zip.len() == 0 || zip.len() > 4000 {
        return Err("压缩包为空或文件数量异常".into());
    }
    let mut total: u64 = 0;
    for i in 0..zip.len() {
        let entry = zip.by_index_raw(i).map_err(|e| format!("读取压缩包失败: {e}"))?;
        total = total.saturating_add(entry.size());
    }
    if total > 2_500_000_000 {
        return Err("压缩包解压后超过 2.5GB，不像是精简模型包".into());
    }
    let tmp = temp_import_dir(dest)?;
    let result = (|| -> Result<(), String> {
        let mut done = 0u64;
        let mut last = Instant::now() - Duration::from_secs(1);
        for i in 0..zip.len() {
            let mut entry = zip.by_index(i).map_err(|e| format!("读取压缩包条目失败: {e}"))?;
            let Some(rel) = entry.enclosed_name() else {
                continue;
            };
            if entry.is_dir() {
                continue;
            }
            // 只保留最小集需要的目录；完整 web 导出里的 encoder/teacher/spk/edit/aligner/zac-full_mr 直接跳过。
            let rel_text = rel.to_string_lossy().replace('\\', "/");
            let skip = rel_text.split('/').any(|seg| {
                matches!(
                    seg.to_ascii_lowercase().as_str(),
                    "encoder" | "teacher" | "spk" | "edit" | "aligner" | "zac-full_mr" | "__macosx"
                )
            });
            if skip {
                continue;
            }
            let size = entry.size();
            let to = tmp.join(&rel);
            if let Some(parent) = to.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
            }
            let mut out = std::fs::File::create(&to).map_err(|e| format!("写入 {} 失败: {e}", rel.display()))?;
            std::io::copy(&mut entry, &mut out).map_err(|e| format!("解压 {} 失败: {e}", rel.display()))?;
            done += size;
            if last.elapsed() >= Duration::from_millis(200) {
                last = Instant::now();
                emit_import(app, done, total);
            }
        }
        let model_root = find_model_root(&tmp).ok_or_else(|| "压缩包里没有找到 ZONOS3-Mini 模型目录".to_string())?;
        if !installed(&model_root) {
            return Err("压缩包里的模型不是完整的 ZONOS3-Mini 最小集（需要骨干、解码器、风格控制、对齐头、音色等目录）".into());
        }
        // 只落盘最小集，顺手裁掉压缩包里多余的音色 / 预览音频。
        copy_model_dir(app, &model_root, dest)
    })();
    if tmp.exists() {
        let _ = std::fs::remove_dir_all(&tmp);
    }
    result
}

/// 导入模型：桌面端可选文件夹（含 backbone/zac/companions/laci/voices）或 zip；
/// Android 端通过文件选择器选 zip（content URI 也能读）。
#[tauri::command]
pub async fn zonos_import(app: AppHandle, source: tauri_plugin_fs::FilePath) -> Result<(), String> {
    let root = models_root(&app)?;
    let dest = model_dir(&root);
    if let Some(path) = source.as_path() {
        if path.is_dir() {
            let src = find_model_root(path).ok_or_else(|| {
                "所选文件夹里没有找到 ZONOS3-Mini 模型（需要包含骨干、解码器、风格控制、对齐头、音色等目录）".to_string()
            })?;
            if !installed(&src) {
                return Err(
                    "所选文件夹不是完整的 ZONOS3-Mini 最小模型集（需要骨干、解码器、风格控制、对齐头、音色等目录）".into(),
                );
            }
            let app2 = app.clone();
            tauri::async_runtime::spawn_blocking(move || copy_model_dir(&app2, &src, &dest))
                .await
                .map_err(|e| format!("导入线程异常: {e}"))??;
            let _ = app.emit("zonos-import-done", ());
            return Ok(());
        }
        if path.is_file() {
            let file = std::fs::File::open(path).map_err(|e| format!("无法读取所选文件：{e}"))?;
            let app2 = app.clone();
            tauri::async_runtime::spawn_blocking(move || extract_zip(&app2, file, &dest))
                .await
                .map_err(|e| format!("导入线程异常: {e}"))??;
            let _ = app.emit("zonos-import-done", ());
            return Ok(());
        }
    }
    use tauri_plugin_fs::{FsExt, OpenOptions};
    let mut options = OpenOptions::new();
    options.read(true);
    let file = app.fs().open(source, options).map_err(|e| format!("无法读取所选文件：{e}"))?;
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || extract_zip(&app2, file, &dest))
        .await
        .map_err(|e| format!("导入线程异常: {e}"))??;
    let _ = app.emit("zonos-import-done", ());
    Ok(())
}

/// 导入一个克隆好的音色：文件夹里放 `*.codes.npy`、`*.embedding.npy`，可选一条预览音频。
/// 音色 id 直接使用文件夹名（同时作为界面显示名），写入 voices/voices.json。
#[tauri::command]
pub async fn zonos_voice_import(app: AppHandle, folder: String) -> Result<Vec<String>, String> {
    let root = models_root(&app)?;
    let dir = model_dir(&root);
    if !dir.join("backbone/manifest.json").is_file() {
        return Err("请先安装 ZONOS3-Mini 模型，再导入音色".into());
    }
    let src = PathBuf::from(folder.trim());
    if !src.is_dir() {
        return Err("所选路径不是文件夹".into());
    }
    let label = src
        .file_name()
        .map(|s| s.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "无法读取音色名称".to_string())?;
    let voices_dir = dir.join("voices");
    std::fs::create_dir_all(&voices_dir).map_err(|e| format!("创建音色目录失败: {e}"))?;
    let mut codes: Option<PathBuf> = None;
    let mut embedding: Option<PathBuf> = None;
    let mut audio: Option<PathBuf> = None;
    let rd = std::fs::read_dir(&src).map_err(|e| format!("读取文件夹失败: {e}"))?;
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let name = p.file_name().map(|s| s.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
        if name.ends_with(".codes.npy") {
            codes = Some(p);
        } else if name.ends_with(".embedding.npy") {
            embedding = Some(p);
        } else if [".wav", ".mp3", ".ogg", ".flac", ".m4a"]
            .iter()
            .any(|ext| name.ends_with(ext))
        {
            audio = Some(p);
        }
    }
    let codes = codes.ok_or_else(|| "文件夹里缺少 *.codes.npy（参考音频编码）".to_string())?;
    let embedding = embedding.ok_or_else(|| "文件夹里缺少 *.embedding.npy（音色嵌入）".to_string())?;
    let _guard = voice_zip::IMPORT_LOCK.lock().map_err(|_| "音色导入锁异常")?;
    let mut list = read_voices(&dir).ok_or("无法读取原音色清单")?;
    if list.iter().any(|v| v.id == label) || voice_zip::read_packs(&dir)?.contains_key(&label) {
        return Err(format!("已经有名为「{label}」的音色了，请改一下文件夹名"));
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let base = format!("voice_{stamp}");
    let codes_name = format!("{base}.codes.npy");
    let embedding_name = format!("{base}.embedding.npy");
    std::fs::copy(&codes, voices_dir.join(&codes_name)).map_err(|e| format!("复制参考音频编码失败: {e}"))?;
    std::fs::copy(&embedding, voices_dir.join(&embedding_name)).map_err(|e| format!("复制音色嵌入失败: {e}"))?;
    let file_name = if let Some(audio) = audio {
        let ext = audio
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("wav")
            .to_ascii_lowercase();
        let name = format!("{base}.{ext}");
        std::fs::copy(&audio, voices_dir.join(&name)).map_err(|e| format!("复制预览音频失败: {e}"))?;
        name
    } else {
        String::new()
    };
    list.push(VoiceEntry {
        id: label.clone(),
        label,
        file: file_name,
        codes: codes_name,
        embedding: embedding_name,
    });
    let json = serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?;
    std::fs::write(voices_dir.join("voices.json"), json.as_bytes())
        .map_err(|e| format!("写入音色清单失败: {e}"))?;
    Ok(list.into_iter().map(|v| v.id).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn write(path: &Path, data: &[u8]) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, data).unwrap();
    }

    fn fixture(root: &Path) {
        write(&root.join("backbone/manifest.json"), br#"{"format":"zonos3-web-v1","shards":["shard-000.bin"]}"#);
        write(&root.join("backbone/shard-000.bin"), b"bb");
        write(&root.join("zac/manifest.json"), br#"{"format":"zonos3-web-v1","shards":["shard-000.bin"]}"#);
        write(&root.join("zac/shard-000.bin"), b"zac");
        write(&root.join("companions/steer.gguf"), b"steer");
        write(&root.join("laci/index.json"), br#"{"cmn":"heads_zh.json"}"#);
        write(&root.join("laci/heads_zh.json"), b"heads");
        write(
            &root.join("voices/voices.json"),
            br#"[{"id":"meilin","label":"Meilin zh F 1","file":"meilin.wav","codes":"meilin.codes.npy","embedding":"meilin.embedding.npy"}]"#,
        );
        write(&root.join("voices/meilin.codes.npy"), b"codes");
        write(&root.join("voices/meilin.embedding.npy"), b"emb");
    }

    fn voice_archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::{Cursor, Write};
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for &(path, data) in files {
            writer.start_file(path, zip::write::SimpleFileOptions::default()).unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn voice_array(dtype: &str, shape: &str, values: &[u8]) -> Vec<u8> {
        let header = format!("{{'descr': '{dtype}', 'fortran_order': False, 'shape': ({shape}), }}\n");
        let mut bytes = b"\x93NUMPY\x01\x00".to_vec();
        bytes.extend_from_slice(&(header.len() as u16).to_le_bytes());
        bytes.extend_from_slice(header.as_bytes());
        bytes.extend_from_slice(values);
        bytes
    }

    #[test]
    fn voice_npy_direct_import_uses_the_same_library_as_zip() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let emb = voice_array("<f4", "192,", &0.5f32.to_le_bytes().repeat(192));
        let encoded = STANDARD.encode(&emb);
        let import = |name: &str, data: &str| voice_zip::install_npy(dir, name, data);
        assert!(import("夜读.npy", &encoded).is_err());
        fixture(dir);
        assert_eq!(import("夜读.npy", &encoded).unwrap(), "夜读");
        assert_eq!(import("温柔.EMBEDDING.NPY", &encoded).unwrap(), "温柔");
        let codes = voice_array("<i4", "1, 10", &1i32.to_le_bytes().repeat(10));
        assert_eq!(import("旁白.codes.npy", &STANDARD.encode(codes)).unwrap(), "旁白");
        let duplicate = voice_archive(&[("夜读.embedding.npy", &emb)]);
        assert!(voice_zip::install(dir, &duplicate[..]).is_err());
        for name in ["meilin.npy", "../未知.npy", ".npy", "音色.wav", "错误.codes.npy"] {
            assert!(import(name, &encoded).is_err());
        }
        assert!(import("损坏.npy", "bad!").is_err());
        assert!(import("无效.npy", &STANDARD.encode(b"bad")).is_err());
        let saved = voice_zip::read_packs(dir).unwrap();
        assert_eq!(saved.len(), 3);
        assert!(matches!(&saved["夜读"], voice_zip::Prompt::Embedding(data) if data == &encoded));
        assert!(matches!(&saved["旁白"], voice_zip::Prompt::Reference(rows) if rows.len() == 1));
    }

    #[test]
    fn voice_zip_imports_lite_and_reference_without_replacing_the_model() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        fixture(dir);
        let manifest = std::fs::read(dir.join("voices/voices.json")).unwrap();
        let embedding = voice_array("<f4", "192,", &0.25f32.to_le_bytes().repeat(192));
        let codes = voice_array("<i4", "2, 10", &13i32.to_le_bytes().repeat(20));
        let lite = voice_archive(&[("轻声.npy", &embedding)]);
        let pair = voice_archive(&[
            ("音色/旁白.codes.npy", &codes),
            ("音色/旁白.embedding.npy", &embedding),
            ("音色/试听.wav", b"ignored"),
        ]);
        assert_eq!(voice_zip::install(dir, &lite[..]).unwrap(), "轻声");
        assert_eq!(voice_zip::install(dir, &pair[..]).unwrap(), "旁白");
        assert!(voice_zip::install(dir, &lite[..]).is_err());
        assert_eq!(voices(dir), ["meilin", "旁白", "轻声"]);
        let packs = voice_zip::read_packs(dir).unwrap();
        assert!(matches!(packs["轻声"], voice_zip::Prompt::Embedding(_)));
        assert!(matches!(&packs["旁白"], voice_zip::Prompt::Reference(rows) if rows == &vec![[13; 10]; 2]));
        assert_eq!(std::fs::read(dir.join("voices/voices.json")).unwrap(), manifest);
        assert!(installed(dir));
    }

    #[test]
    fn voice_zip_rejects_bad_or_ambiguous_inputs_without_writing() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        fixture(dir);
        let emb = voice_array("<f4", "192,", &0.5f32.to_le_bytes().repeat(192));
        let invalid = voice_array("<i4", "1, 10", &4096i32.to_le_bytes().repeat(10));
        for bytes in [
            voice_archive(&[("bad.npy", b"\x93NUMPY\x02\x00\xff\xff")]),
            voice_archive(&[("a.npy", &emb), ("b.npy", &emb)]),
            voice_archive(&[("meilin.npy", &emb)]),
            voice_archive(&[("audio.wav", b"raw")]),
            voice_archive(&[("bad.codes.npy", &invalid)]),
            voice_archive(&[("../outside.npy", &emb)]),
            voice_archive(&[("bad.npy", &vec![0; 1024 * 1024 + 1])]),
        ] {
            assert!(voice_zip::install(dir, &bytes[..]).is_err());
        }
        assert!(!dir.join(voice_zip::PACKS).exists());
        assert_eq!(voices(dir), ["meilin"]);
    }

    #[test]
    fn installed_requires_all_minimal_parts() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("zonos3");
        assert!(!installed(&dir));
        fixture(&dir);
        assert!(installed(&dir));
        assert_eq!(voices(&dir), vec!["meilin".to_string()]);
        std::fs::remove_file(dir.join("zac/shard-000.bin")).unwrap();
        assert!(!installed(&dir));
        fixture(&dir);
        std::fs::remove_file(dir.join("voices/meilin.embedding.npy")).unwrap();
        assert!(!installed(&dir));
    }

    #[test]
    fn minimal_files_only_keeps_required_parts() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("zonos3");
        fixture(&dir);
        write(&dir.join("encoder/shard-000.bin"), b"huge");
        write(&dir.join("voices/extra.codes.npy"), b"extra");
        let rels = minimal_files(&dir).unwrap();
        let text: Vec<String> = rels.iter().map(|p| p.to_string_lossy().replace('\\', "/")).collect();
        assert!(text.contains(&"backbone/manifest.json".to_string()));
        assert!(text.contains(&"backbone/shard-000.bin".to_string()));
        assert!(text.contains(&"zac/shard-000.bin".to_string()));
        assert!(text.contains(&"companions/steer.gguf".to_string()));
        assert!(text.contains(&"laci/heads_zh.json".to_string()));
        assert!(text.contains(&"voices/meilin.codes.npy".to_string()));
        assert!(text.contains(&"voices/meilin.embedding.npy".to_string()));
        assert!(!text.iter().any(|p| p.starts_with("encoder/")));
        assert!(!text.iter().any(|p| p.ends_with("extra.codes.npy")));
    }

    #[test]
    fn find_model_root_handles_wrapper_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let nested = tmp.path().join("release/web");
        fixture(&nested);
        assert_eq!(find_model_root(tmp.path()).unwrap(), nested);
        assert!(find_model_root(&tmp.path().join("missing")).is_none());
    }

    #[test]
    fn dir_bytes_sums_nested_files() {
        let tmp = tempfile::tempdir().unwrap();
        fixture(tmp.path());
        assert!(dir_bytes(tmp.path()) > 0);
    }

    async fn raw_get(port: u16, path: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        stream.read_to_end(&mut out).await.unwrap();
        String::from_utf8_lossy(&out).to_string()
    }

    #[test]
    fn file_url_encodes_spaces_in_official_voice_paths() {
        let url = file_url("voices/Mandarin Chinese/Meilin_zh-energetic_F_1.codes.npy").unwrap();
        assert!(url.starts_with("https://hf-mirror.com/Zyphra/ZONOS3-Mini/resolve/main/web/"));
        assert!(url.contains("Mandarin%20Chinese/Meilin_zh-energetic_F_1.codes.npy"));
    }

    #[test]
    fn voice_plan_uses_official_source_and_flat_destination() {
        let v = VoiceEntry {
            id: "default_x".into(),
            label: "Meilin zh energetic F 1".into(),
            file: "Mandarin Chinese/Meilin_zh-energetic_F_1.wav".into(),
            codes: "Mandarin Chinese/Meilin_zh-energetic_F_1.codes.npy".into(),
            embedding: "Mandarin Chinese/Meilin_zh-energetic_F_1.embedding.npy".into(),
        };
        let plan = voice_plan("meilin", &v);
        assert_eq!(plan.codes_dest, "voices/meilin.codes.npy");
        assert_eq!(plan.embedding_dest, "voices/meilin.embedding.npy");
        assert_eq!(plan.audio_dest, "voices/meilin.wav");
        assert_eq!(plan.codes_src.as_deref(), Some("voices/Mandarin Chinese/Meilin_zh-energetic_F_1.codes.npy"));
        assert_eq!(plan.embedding_src.as_deref(), Some("voices/Mandarin Chinese/Meilin_zh-energetic_F_1.embedding.npy"));
        assert_eq!(plan.audio_src.as_deref(), Some("voices/Mandarin Chinese/Meilin_zh-energetic_F_1.wav"));
        let url = file_url(plan.codes_src.as_deref().unwrap()).unwrap();
        assert!(url.ends_with("/web/voices/Mandarin%20Chinese/Meilin_zh-energetic_F_1.codes.npy"), "{url}");
        assert!(!url.contains("/voices/meilin.codes.npy"));
    }

    #[test]
    fn pick_voices_prefers_meilin_and_haoran() {
        let official = vec![
            VoiceEntry { id: "a".into(), label: "Cillian en Irish M 1".into(), file: "a.wav".into(), codes: "a.codes.npy".into(), embedding: "a.emb.npy".into() },
            VoiceEntry { id: "b".into(), label: "Meilin zh energetic F 1".into(), file: "b.wav".into(), codes: "b.codes.npy".into(), embedding: "b.emb.npy".into() },
            VoiceEntry { id: "c".into(), label: "Haoran zh energetic M 1".into(), file: "c.mp3".into(), codes: "c.codes.npy".into(), embedding: "c.emb.npy".into() },
        ];
        let picks = pick_voices(&official);
        assert_eq!(picks.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), vec!["meilin", "haoran"]);
        assert_eq!(picks[1].1.file, "c.mp3");
        let fallback = pick_voices(&official[..1]);
        assert_eq!(fallback[0].0, "voice1");
    }

    #[tokio::test]
    async fn server_serves_files_with_cors_and_blocks_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("models");
        write(&root.join("backbone/manifest.json"), br#"{"ok":true}"#);
        write(&tmp.path().join("secret.txt"), b"secret");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let root2 = root.clone();
        tokio::spawn(async move { serve(listener, root2).await });

        let ok = raw_get(port, "/models/backbone/manifest.json").await;
        assert!(ok.starts_with("HTTP/1.1 200 OK"), "{ok}");
        assert!(ok.contains("Access-Control-Allow-Origin: *"));
        assert!(ok.contains("Cache-Control: no-store"));
        assert!(ok.ends_with("{\"ok\":true}"));

        let encoded = raw_get(port, "/models/%62ackbone/manifest.json").await;
        assert!(encoded.starts_with("HTTP/1.1 200 OK"), "{encoded}");

        let missing = raw_get(port, "/models/nope.bin").await;
        assert!(missing.starts_with("HTTP/1.1 404"), "{missing}");

        let traversal = raw_get(port, "/models/%2e%2e/secret.txt").await;
        assert!(traversal.starts_with("HTTP/1.1 404"), "{traversal}");

        let outside = raw_get(port, "/models/..%2fsecret.txt").await;
        assert!(outside.starts_with("HTTP/1.1 404"), "{outside}");
    }
}
