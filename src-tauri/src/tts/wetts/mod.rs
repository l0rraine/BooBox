//! Optional Mandarin frontend. Shares ORT with Hojo but never holds its synthesis lock.
mod install;

use anyhow::{anyhow, ensure, Result};
use ort::{session::Session, value::Tensor};
use serde::Serialize;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct State {
    session: Mutex<Option<Frontend>>,
    installing: tokio::sync::Mutex<()>,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(super::models_root(app)?.join("wetts-q8.onnx"))
}

#[tauri::command]
pub fn wetts_installed(app: AppHandle) -> Result<bool, String> {
    Ok(path(&app)?
        .metadata()
        .is_ok_and(|m| m.len() == install::SIZE))
}

#[tauri::command]
pub async fn wetts_install(
    app: AppHandle,
    source: Option<tauri_plugin_fs::FilePath>,
) -> Result<(), String> {
    use tauri_plugin_fs::{FsExt, OpenOptions};
    let state = app.state::<State>();
    let _guard = state
        .installing
        .try_lock()
        .map_err(|_| "语义模型正在安装".to_string())?;
    let dest = path(&app)?;
    let dir = dest.parent().unwrap();
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let archive = source.is_none();
    let input = if let Some(uri) = source {
        let mut options = OpenOptions::new();
        options.read(true);
        app.fs().open(uri, options).map_err(|e| e.to_string())?
    } else {
        let file = tempfile::tempfile_in(dir).map_err(|e| e.to_string())?;
        install::download(&app, file.try_clone().map_err(|e| e.to_string())?)
            .await
            .map_err(|e| e.to_string())?;
        file
    };
    tauri::async_runtime::spawn_blocking(move || install::install(&dest, input, archive))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    *state.session.lock().map_err(|e| e.to_string())? = None;
    Ok(())
}

#[tauri::command]
pub async fn wetts_remove(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<State>();
        let _guard = state
            .installing
            .try_lock()
            .map_err(|_| "请等待安装完成".to_string())?;
        let mut current = state.session.lock().map_err(|e| e.to_string())?;
        *current = None;
        let file = path(&app)?;
        if file.exists() {
            std::fs::remove_file(file).map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Debug)]
pub struct Hint {
    offset: usize,
    boundary: usize,
    pinyin: String,
    confidence: f32,
}

#[tauri::command]
pub async fn wetts_analyze(app: AppHandle, text: String) -> Result<Vec<Hint>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<State>();
        let mut guard = state.session.lock().map_err(|e| e.to_string())?;
        if guard.is_none() {
            *guard = Some(Frontend::load(&path(&app)?).map_err(|e| e.to_string())?);
        }
        guard
            .as_mut()
            .unwrap()
            .analyze(&text)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

struct Frontend {
    session: Session,
    vocab: HashMap<String, i64>,
    phones: Vec<String>,
    choices: HashMap<char, Vec<usize>>,
}

impl Frontend {
    fn load(path: &Path) -> Result<Self> {
        install::verify(path)?;
        super::ensure_ort().map_err(|s| anyhow!(s))?;
        let session = Session::builder()?
            .with_intra_threads(2)
            .map_err(|e| anyhow!("{e}"))?
            .with_intra_op_spinning(false)
            .map_err(|e| anyhow!("{e}"))?
            .commit_from_file(path)?;
        let [words, phones, rows]: [Vec<String>; 3] = serde_json::from_reader(
            flate2::read::GzDecoder::new(&include_bytes!("lexicon.gz")[..]),
        )?;
        let vocab = words
            .into_iter()
            .enumerate()
            .map(|(i, w)| (w, i as i64))
            .collect();
        let mut choices = HashMap::new();
        for row in rows {
            let Some((ch, list)) = row.split_once(' ') else {
                continue;
            };
            let ids: Vec<_> = list
                .split(',')
                .filter_map(|s| phones.iter().position(|v| v == s))
                .collect();
            if ids.len() > 1 {
                choices.insert(ch.chars().next().unwrap(), ids);
            }
        }
        Ok(Self {
            session,
            vocab,
            phones,
            choices,
        })
    }

    fn analyze(&mut self, text: &str) -> Result<Vec<Hint>> {
        let mut chars = Vec::new();
        let mut offset = 0;
        for ch in text.chars() {
            // Emoji 等词表外符号会让 [UNK] 干扰邻字读音。仅从推理输入略过，保留原文坐标。
            let id = self.vocab.get(&ch.to_string()).copied();
            if id.is_some()
                || ch.is_alphanumeric()
                || ch.is_whitespace()
                || ch.is_ascii_punctuation()
            {
                chars.push((offset, ch, id.unwrap_or(self.vocab["[UNK]"])));
                ensure!(chars.len() <= 510, "分析文本过长");
            }
            offset += ch.len_utf16();
        }
        if chars.is_empty() {
            return Ok(vec![]);
        }
        let mut ids = vec![self.vocab["[CLS]"]];
        ids.extend(chars.iter().map(|x| x.2));
        ids.push(self.vocab["[SEP]"]);
        let tensor = Tensor::from_array(([1, ids.len()], ids))?;
        let result = self.session.run(ort::inputs![tensor])?;
        let (_, phones) = result[0].try_extract_tensor::<f32>()?;
        let (_, breaks) = result[1].try_extract_tensor::<f32>()?;
        let mut hints = Vec::new();
        for (i, (offset, ch, _)) in chars.into_iter().enumerate() {
            let row = (i + 1) * 5;
            let boundary = (0..5)
                .max_by(|a, b| breaks[row + *a].total_cmp(&breaks[row + *b]))
                .unwrap();
            let mut pinyin = String::new();
            let mut confidence = 0.;
            if let Some(choices) = self.choices.get(&ch) {
                let mut mass = 0.;
                for &id in choices {
                    let prob = phones[(i + 1) * self.phones.len() + id];
                    mass += prob;
                    if prob > confidence {
                        confidence = prob;
                        pinyin = self.phones[id].clone();
                    }
                }
                // 只在本字的候选读音占多数时计算相对分数，避免将极小概率放大。
                if mass >= 0.5 {
                    confidence /= mass;
                }
            }
            if boundary != 0 || !pinyin.is_empty() {
                hints.push(Hint {
                    offset,
                    boundary,
                    pinyin,
                    confidence,
                });
            }
        }
        Ok(hints)
    }
}
