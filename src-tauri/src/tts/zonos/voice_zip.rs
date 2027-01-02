//! 单音色 NPY 和 ZIP。只读取 NPY，把校验过的条件单独保存，不解压用户路径或重写模型清单。
use super::{installed, model_dir, models_root, read_voices, safe_relative};
use crate::tts::npz::{parse_descr, parse_shape, split_npy};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{Cursor, Read};
use std::path::Path;
use std::sync::Mutex;
use tauri::AppHandle;
use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};

pub(super) const PACKS: &str = "voice-packs.json";
pub(super) static IMPORT_LOCK: Mutex<()> = Mutex::new(());
const MAX_ZIP: u64 = 32 * 1024 * 1024;
const MAX_NPY: u64 = 1024 * 1024;

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Prompt {
    Reference(Vec<[u16; 10]>),
    Embedding(String),
}

pub(super) fn read_packs(dir: &Path) -> Result<BTreeMap<String, Prompt>, String> {
    match std::fs::read(dir.join(PACKS)) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "音色包清单损坏，未覆盖原文件".into())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(format!("读取音色包失败：{e}")),
    }
}

fn parse_array(bytes: &[u8], codes: bool) -> Result<Prompt, String> {
    let (header, offset) = split_npy(bytes).map_err(|_| "音色文件不是有效的 NPY")?;
    if !header
        .split_whitespace()
        .collect::<String>()
        .contains("'fortran_order':False")
    {
        return Err("仅支持 C 顺序的 NPY 音色文件".into());
    }
    let dtype = parse_descr(&header).map_err(|_| "无法读取音色数据类型")?;
    let shape = parse_shape(&header).map_err(|_| "无法读取音色数组维度")?;
    let data = &bytes[offset..];
    if !codes {
        if dtype != "<f4" || !(shape == [192] || shape == [1, 192]) || data.len() != 192 * 4 {
            return Err("需要 ZONOS3 导出的 192 维 float32 音色向量".into());
        }
        let mut nonzero = false;
        for word in data.chunks_exact(4) {
            let v = f32::from_le_bytes(word.try_into().unwrap());
            if !v.is_finite() {
                return Err("音色向量含无效数值".into());
            }
            nonzero |= v != 0.0;
        }
        if !nonzero {
            return Err("音色向量全为零".into());
        }
        return Ok(Prompt::Embedding(STANDARD.encode(bytes)));
    }
    let width = match dtype.as_str() {
        "<i4" | "<u4" => 4,
        "<i8" | "<u8" => 8,
        _ => return Err("参考码需要 int32 或 int64 格式".into()),
    };
    if shape.len() != 2
        || shape[1] != 10
        || shape[0] == 0
        || data.len() % (10 * width) != 0
        || data.len() / (10 * width) != shape[0]
    {
        return Err("参考码应为非空的 [帧数, 10] 数组".into());
    }
    let mut frames = Vec::new();
    for frame in data.chunks_exact(10 * width).take(900) {
        let mut row = [0; 10];
        for (slot, word) in row.iter_mut().zip(frame.chunks_exact(width)) {
            let mut raw = [0; 8];
            raw[..width].copy_from_slice(word);
            let id = u64::from_le_bytes(raw);
            if id >= 4096 {
                return Err("参考码超出 0–4095 范围".into());
            }
            *slot = id as u16;
        }
        frames.push(row);
    }
    Ok(Prompt::Reference(frames))
}

fn voice_name(name: &str) -> Result<(&str, bool), String> {
    let lower = name.to_ascii_lowercase();
    if !safe_relative(name) || name.contains('/') || !lower.ends_with(".npy") {
        return Err("请选择 .npy 音色文件".into());
    }
    let codes = lower.ends_with(".codes.npy");
    let suffix = if codes {
        ".codes.npy"
    } else if lower.ends_with(".embedding.npy") {
        ".embedding.npy"
    } else {
        ".npy"
    };
    let stem = name[..name.len() - suffix.len()].trim();
    if stem.is_empty() || stem.chars().count() > 120 || stem.chars().any(char::is_control) {
        return Err("音色文件名无效，请用音色名命名 NPY 文件".into());
    }
    Ok((stem, codes))
}

fn unpack(source: impl Read) -> Result<(String, Prompt), String> {
    // Android 文档提供方返回的流不一定支持 seek。
    let mut bytes = Vec::new();
    source
        .take(MAX_ZIP + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取音色包失败：{e}"))?;
    if bytes.len() as u64 > MAX_ZIP {
        return Err("音色 ZIP 超过 32 MB，请只打包一个音色".into());
    }
    let mut zip =
        zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| "请选择有效的 ZIP 音色包")?;
    if zip.len() > 128 {
        return Err("文件过多，请只打包一个音色".into());
    }
    let mut label = None;
    let mut reference = None;
    let mut embedding = None;
    for i in 0..zip.len() {
        let mut entry = zip
            .by_index(i)
            .map_err(|e| format!("读取音色 ZIP 条目失败：{e}"))?;
        if entry.is_dir() {
            continue;
        }
        let path = entry
            .name()
            .map_err(|_| "无法读取 ZIP 文件名，请使用 UTF-8 编码")?
            .replace('\\', "/");
        if !safe_relative(&path) || entry.enclosed_name().is_none() {
            return Err("音色包包含无效路径".into());
        }
        if path
            .split('/')
            .any(|s| s.starts_with('.') || s == "__MACOSX")
        {
            continue;
        }
        let name = path.rsplit('/').next().unwrap();
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".npy") {
            continue;
        }
        let (stem, codes) = voice_name(name)?;
        let slot = if codes {
            &mut reference
        } else {
            &mut embedding
        };
        if slot.is_some() || label.as_deref().is_some_and(|s: &str| s != stem) {
            return Err("一个 ZIP 只能包含一个音色，参考码和音色向量需同名".into());
        }
        label = Some(stem.to_string());
        let mut data = Vec::new();
        (&mut entry)
            .take(MAX_NPY + 1)
            .read_to_end(&mut data)
            .map_err(|e| format!("读取 {name} 失败：{e}"))?;
        if data.len() as u64 > MAX_NPY {
            return Err(format!("{name} 超过 1 MB"));
        }
        *slot = Some(parse_array(&data, codes).map_err(|e| format!("{name}：{e}"))?);
    }
    let prompt = reference
        .or(embedding)
        .ok_or("ZIP 内缺少克隆音色，请放入 Lite 导出的 .npy 或同名 .codes.npy 和 .embedding.npy")?;
    Ok((label.unwrap(), prompt))
}

pub(super) fn install(dir: &Path, source: impl Read) -> Result<String, String> {
    let (name, prompt) = unpack(source)?;
    save_prompt(dir, name, prompt)
}

pub(super) fn install_npy(dir: &Path, filename: &str, data_base64: &str) -> Result<String, String> {
    let (name, codes) = voice_name(filename)?;
    if data_base64.len() > (MAX_NPY as usize).div_ceil(3) * 4 {
        return Err("音色文件超过 1 MiB".into());
    }
    let bytes = STANDARD
        .decode(data_base64)
        .map_err(|_| "读取音色文件失败")?;
    if bytes.len() as u64 > MAX_NPY {
        return Err("音色文件超过 1 MiB".into());
    }
    let prompt = parse_array(&bytes, codes)?;
    save_prompt(dir, name.to_string(), prompt)
}

fn save_prompt(dir: &Path, name: String, prompt: Prompt) -> Result<String, String> {
    let _guard = IMPORT_LOCK.lock().map_err(|_| "音色导入锁异常")?;
    if !installed(dir) {
        return Err("请先安装完整的 ZONOS3-Mini 模型".into());
    }
    let mut packs = read_packs(dir)?;
    let original = read_voices(dir).ok_or("无法读取原音色清单")?;
    if original.iter().any(|v| v.id.eq_ignore_ascii_case(&name))
        || packs.keys().any(|k| k.eq_ignore_ascii_case(&name))
    {
        return Err(format!("已有音色「{name}」，请修改 NPY 文件名后再导入"));
    }
    packs.insert(name.clone(), prompt);
    let mut tmp =
        tempfile::NamedTempFile::new_in(dir).map_err(|e| format!("创建音色清单失败：{e}"))?;
    serde_json::to_writer(&mut tmp, &packs).map_err(|e| format!("保存音色失败：{e}"))?;
    tmp.persist(dir.join(PACKS))
        .map_err(|e| format!("更新音色清单失败：{e}"))?;
    Ok(name)
}

#[tauri::command]
pub async fn zonos_voice_npy_import(
    app: AppHandle,
    filename: String,
    data_base64: String,
) -> Result<String, String> {
    let dir = model_dir(&models_root(&app)?);
    tauri::async_runtime::spawn_blocking(move || install_npy(&dir, &filename, &data_base64))
        .await
        .map_err(|e| format!("音色导入失败：{e}"))?
}

#[tauri::command]
pub async fn zonos_voice_zip_import(app: AppHandle, source: FilePath) -> Result<String, String> {
    let dir = model_dir(&models_root(&app)?);
    tauri::async_runtime::spawn_blocking(move || {
        let mut options = OpenOptions::new();
        options.read(true);
        let file = app
            .fs()
            .open(source, options)
            .map_err(|e| format!("无法打开音色 ZIP：{e}"))?;
        install(&dir, file)
    })
    .await
    .map_err(|e| format!("音色导入失败：{e}"))?
}

#[tauri::command]
pub async fn zonos_voice_prompt(app: AppHandle, voice: String) -> Result<Option<Prompt>, String> {
    let dir = model_dir(&models_root(&app)?);
    Ok(read_packs(&dir)?.remove(&voice))
}
