//! 中文多音字上下文模型（g2pW INT8 ONNX）。
//!
//! 前端传入待预测位置，保留整段上下文。已确定的读音与相邻窗口重叠区不重复推理。
mod install;
mod lac;

use anyhow::{anyhow, ensure, Result};
use ort::{session::Session, value::Tensor};
use serde::Serialize;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

const VOCAB: &str = include_str!("vocab.txt");
const POLYPHONIC: &str = include_str!("POLYPHONIC_CHARS.txt");
const BOPOMOFO: &str = include_str!("bopomofo_to_pinyin_wo_tune_dict.json");
const S2T: &str = include_str!("bert-base-chinese_s2t_dict.txt");
const LABELS: usize = 1305;
const WINDOW: usize = 32;

#[derive(Default)]
pub struct State {
    session: Mutex<Option<Frontend>>,
    installing: tokio::sync::Mutex<()>,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(super::models_root(app)?.join("g2pw.int8.onnx"))
}

#[tauri::command]
pub fn g2pw_installed(app: AppHandle) -> Result<bool, String> {
    Ok(path(&app)?
        .metadata()
        .is_ok_and(|m| m.len() == install::SIZE))
}

#[tauri::command]
pub async fn g2pw_install(
    app: AppHandle,
    source: Option<tauri_plugin_fs::FilePath>,
) -> Result<(), String> {
    use tauri_plugin_fs::{FsExt, OpenOptions};
    let state = app.state::<State>();
    let _guard = state
        .installing
        .try_lock()
        .map_err(|_| "g2pW 模型正在安装".to_string())?;
    let dest = path(&app)?;
    let dir = dest.parent().unwrap();
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let input = if let Some(uri) = source {
        let mut options = OpenOptions::new();
        options.read(true);
        app.fs().open(uri, options).map_err(|e| e.to_string())?
    } else {
        let file = tempfile::tempfile_in(dir).map_err(|e| e.to_string())?;
        install::download(&app, file)
            .await
            .map_err(|e| e.to_string())?
    };
    tauri::async_runtime::spawn_blocking(move || install::install(&dest, input))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    *state.session.lock().map_err(|e| e.to_string())? = None;
    Ok(())
}

#[tauri::command]
pub async fn g2pw_remove(app: AppHandle) -> Result<(), String> {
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

#[derive(Serialize)]
pub struct Analysis {
    hints: Vec<Hint>,
    words: Vec<lac::Word>,
    warning: Option<String>,
}

#[tauri::command]
pub async fn g2pw_analyze(
    app: AppHandle,
    text: String,
    offsets: Option<Vec<usize>>,
    segment: Option<bool>,
) -> Result<Analysis, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<State>();
        let mut guard = state.session.lock().map_err(|e| e.to_string())?;
        if guard.is_none() {
            *guard = Some(Frontend::load(&path(&app)?).map_err(|e| e.to_string())?);
        }
        let front = guard.as_mut().unwrap();
        front.analyze_window(&text, offsets.as_deref(), segment.unwrap_or(false))
    })
    .await
    .map_err(|e| e.to_string())?
}

struct Frontend {
    lac: Option<Result<lac::Segmenter, String>>,
    session: Session,
    vocab: HashMap<String, i64>,
    labels: Vec<String>,
    char2phonemes: HashMap<char, Vec<usize>>,
    char_id: HashMap<char, usize>,
    masks: HashMap<char, Vec<f32>>,
    b2p: HashMap<String, String>,
    s2t: HashMap<char, char>,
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

        let vocab: HashMap<String, i64> = VOCAB
            .lines()
            .enumerate()
            .map(|(i, w)| (w.to_string(), i as i64))
            .collect();
        ensure!(
            vocab.contains_key("[CLS]")
                && vocab.contains_key("[SEP]")
                && vocab.contains_key("[UNK]"),
            "g2pW 词表缺少特殊符号"
        );

        let mut pairs: Vec<(char, String)> = Vec::new();
        for line in POLYPHONIC.lines() {
            let line = line.trim_end();
            if line.is_empty() {
                continue;
            }
            if let Some((c, ph)) = line.split_once('\t') {
                if let Some(ch) = c.chars().next() {
                    pairs.push((ch, ph.to_string()));
                }
            }
        }
        let mut labels: Vec<String> = pairs.iter().map(|(_, ph)| ph.clone()).collect();
        labels.sort();
        labels.dedup();
        ensure!(
            labels.len() == LABELS,
            "g2pW 多音字标签数量异常: {}",
            labels.len()
        );
        let label_index: HashMap<&str, usize> = labels
            .iter()
            .enumerate()
            .map(|(i, l)| (l.as_str(), i))
            .collect();
        let mut char2phonemes: HashMap<char, Vec<usize>> = HashMap::new();
        for (ch, ph) in &pairs {
            char2phonemes
                .entry(*ch)
                .or_default()
                .push(label_index[ph.as_str()]);
        }
        let mut chars: Vec<char> = char2phonemes.keys().copied().collect();
        chars.sort();
        let char_id: HashMap<char, usize> =
            chars.iter().enumerate().map(|(i, c)| (*c, i)).collect();
        let mut masks: HashMap<char, Vec<f32>> = HashMap::new();
        for (ch, idxs) in &char2phonemes {
            let mut m = vec![0f32; LABELS];
            for &i in idxs {
                m[i] = 1.0;
            }
            masks.insert(*ch, m);
        }

        let b2p: HashMap<String, String> = serde_json::from_str(BOPOMOFO)?;
        let s2t: HashMap<char, char> = S2T
            .lines()
            .filter_map(|line| {
                let (a, b) = line.split_once('\t')?;
                Some((a.chars().next()?, b.chars().next()?))
            })
            .collect();
        Ok(Self {
            lac: None,
            session,
            vocab,
            labels,
            char2phonemes,
            char_id,
            masks,
            b2p,
            s2t,
        })
    }

    fn analyze_window(
        &mut self,
        text: &str,
        offsets: Option<&[usize]>,
        segment: bool,
    ) -> Result<Analysis, String> {
        let hints = self.analyze(text, offsets).map_err(|e| e.to_string())?;
        let mut result = Analysis {
            hints,
            words: Vec::new(),
            warning: None,
        };
        if segment {
            let lac = self
                .lac
                .get_or_insert_with(|| lac::Segmenter::load().map_err(|e| e.to_string()));
            match lac
                .as_mut()
                .map_err(|e| e.clone())
                .and_then(|s| s.segment(text).map_err(|e| e.to_string()))
            {
                Ok(words) => result.words = words,
                Err(e) => result.warning = Some(format!("分词不可用，继续使用词典与语义预测。{e}")),
            }
        }
        Ok(result)
    }

    fn analyze(&mut self, text: &str, targets: Option<&[usize]>) -> Result<Vec<Hint>> {
        let chars: Vec<char> = text.chars().collect();
        let mut offsets = Vec::with_capacity(chars.len());
        let mut offset = 0usize;
        for c in &chars {
            offsets.push(offset);
            offset += c.len_utf16();
        }
        // g2pW 在繁体上训练，简转繁为字符级映射（长度不变）。
        let trad: Vec<char> = chars
            .iter()
            .map(|c| *self.s2t.get(c).unwrap_or(c))
            .collect();
        let targets = targets.map(|indices| {
            indices
                .iter()
                .copied()
                .collect::<std::collections::HashSet<_>>()
        });
        let mut hints = Vec::new();
        for (i, ch) in trad.iter().enumerate() {
            if targets
                .as_ref()
                .is_some_and(|set| !set.contains(&offsets[i]))
                || !self.char2phonemes.contains_key(ch)
            {
                continue;
            }
            let start = i.saturating_sub(WINDOW / 2);
            let end = (i + WINDOW / 2).min(trad.len());
            let sub: String = trad[start..end].iter().collect();
            let q = i - start;
            let (tokens, text2token) = tokenize(&sub, &self.vocab);
            let Some(qt) = text2token.get(q).copied().flatten() else {
                continue;
            };
            let mut ids: Vec<i64> = Vec::with_capacity(tokens.len() + 2);
            ids.push(self.vocab["[CLS]"]);
            for t in &tokens {
                ids.push(*self.vocab.get(t).unwrap_or(&self.vocab["[UNK]"]));
            }
            ids.push(self.vocab["[SEP]"]);
            let len = ids.len();
            let input_ids = Tensor::from_array(([1usize, len], ids))?;
            let token_type_ids = Tensor::from_array(([1usize, len], vec![0i64; len]))?;
            let attention_mask = Tensor::from_array(([1usize, len], vec![1i64; len]))?;
            let phoneme_mask = Tensor::from_array(([1usize, LABELS], self.masks[ch].clone()))?;
            let char_ids = Tensor::from_array(([1usize], vec![self.char_id[ch] as i64]))?;
            let position_ids = Tensor::from_array(([1usize], vec![(qt + 1) as i64]))?;
            let result = self.session.run(ort::inputs![
                "input_ids" => input_ids,
                "token_type_ids" => token_type_ids,
                "attention_mask" => attention_mask,
                "phoneme_mask" => phoneme_mask,
                "char_ids" => char_ids,
                "position_ids" => position_ids
            ])?;
            let (_, probs) = result[0].try_extract_tensor::<f32>()?;
            ensure!(probs.len() == LABELS, "g2pW 输出维度异常: {}", probs.len());
            let mut best = 0usize;
            let mut best_p = f32::MIN;
            for (j, p) in probs.iter().enumerate() {
                if *p > best_p {
                    best_p = *p;
                    best = j;
                }
            }
            let label = &self.labels[best];
            let tone = &label[label.len() - 1..];
            let Some(base) = self.b2p.get(&label[..label.len() - 1]) else {
                continue;
            };
            hints.push(Hint {
                offset: offsets[i],
                boundary: 0,
                pinyin: format!("{base}{tone}"),
                confidence: best_p,
            });
        }
        Ok(hints)
    }
}

/// BERT 风格分词：中文单字、英文数字按 wordpiece、空白跳过。
fn tokenize(text: &str, vocab: &HashMap<String, i64>) -> (Vec<String>, Vec<Option<usize>>) {
    let chars: Vec<char> = text.chars().collect();
    let mut tokens: Vec<String> = Vec::new();
    let mut text2token: Vec<Option<usize>> = vec![None; chars.len()];
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        if ch.is_ascii_alphanumeric() {
            let mut j = i;
            while j < chars.len() && chars[j].is_ascii_alphanumeric() {
                j += 1;
            }
            let word: String = chars[i..j].iter().collect::<String>().to_ascii_lowercase();
            let wts = wordpiece(&word, vocab);
            let first = tokens.len();
            tokens.extend(wts);
            for k in i..j {
                text2token[k] = Some(first);
            }
            i = j;
            continue;
        }
        let token = ch.to_string();
        let token = if vocab.contains_key(&token) {
            token
        } else {
            "[UNK]".to_string()
        };
        text2token[i] = Some(tokens.len());
        tokens.push(token);
        i += 1;
    }
    (tokens, text2token)
}

fn wordpiece(word: &str, vocab: &HashMap<String, i64>) -> Vec<String> {
    let chars: Vec<char> = word.chars().collect();
    let mut out = Vec::new();
    let mut start = 0;
    while start < chars.len() {
        let mut end = chars.len();
        let mut cur: Option<String> = None;
        while start < end {
            let mut sub: String = chars[start..end].iter().collect();
            if start > 0 {
                sub = format!("##{sub}");
            }
            if vocab.contains_key(&sub) {
                cur = Some(sub);
                break;
            }
            end -= 1;
        }
        match cur {
            Some(s) => {
                out.push(s);
                start = end;
            }
            None => {
                out.push("[UNK]".to_string());
                start += 1;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wordpiece_and_tokenize() {
        let vocab: HashMap<String, i64> = VOCAB
            .lines()
            .enumerate()
            .map(|(i, w)| (w.to_string(), i as i64))
            .collect();
        let (tokens, map) = tokenize("银行ABC", &vocab);
        // 词表里已有小写 "abc" 整词，连续字母数字作为一个 wordpiece 词。
        assert_eq!(tokens, vec!["银", "行", "abc"]);
        assert_eq!(map, vec![Some(0), Some(1), Some(2), Some(2), Some(2)]);
        assert_eq!(wordpiece("abcz", &vocab), vec!["abc", "##z"]);
    }

    #[test]
    #[ignore = "requires ORT_DYLIB and a local G2PW_MODEL"]
    fn local_model_analyze() {
        let path = std::env::var("G2PW_MODEL").unwrap();
        let mut front = Frontend::load(Path::new(&path)).unwrap();
        // 可选回归语料，每行一句，输出原文、预测与分词供前端离线复测。
        if let Some(file) = std::env::var_os("G2PW_CORPUS") {
            for text in std::fs::read_to_string(file).unwrap().lines() {
                let result = front.analyze_window(text, None, true).unwrap();
                assert!(result.warning.is_none(), "{:?}", result.warning);
                println!("CORPUS {}", serde_json::to_string(&(text, result)).unwrap());
            }
        }
        let selected = front
            .analyze(
                "😀小猫在院子里追着落叶跑了好几圈才发现三小只里面最小的那只已经躲到树下睡着了。",
                Some(&[9]),
            )
            .unwrap();
        assert_eq!(selected.len(), 1);
        assert_eq!(
            (selected[0].offset, selected[0].pinyin.as_str()),
            (9, "zhe5")
        );
        assert!(selected[0].confidence >= 0.95);
        for (text, expected) in [
            ("追着落叶", &[(1, "zhe5")][..]),
            ("他看着火车远去", &[(2, "zhe5")]),
            ("他重重地摔倒了", &[(1, "zhong4"), (2, "zhong4")]),
            ("困难重重", &[(2, "chong2"), (3, "chong2")]),
            ("仓库着火了", &[(2, "zhao2")]),
            ("步行长达两小时", &[(1, "xing2"), (2, "chang2")]),
        ] {
            let hints = front.analyze(text, None).unwrap();
            for &(offset, py) in expected {
                assert!(
                    hints
                        .iter()
                        .any(|h| h.offset == offset && h.pinyin == py && h.confidence >= 0.95),
                    "{text} at {offset}: {hints:?}"
                );
            }
        }
        for text in [
            "这首歌的调子很好听，你调一下音量，字典能读对吗？",
            "小猫在院子里追着落叶跑了好几圈才发现三小只里面最小的那只已经躲到树下睡着了。",
        ] {
            let hints = front.analyze(text, None).unwrap();
            let line: Vec<String> = hints
                .iter()
                .map(|h| format!("{}={}:{:.3}", h.offset, h.pinyin, h.confidence))
                .collect();
            eprintln!("{}", line.join(" "));
            assert!(!hints.is_empty());
        }
    }

    #[test]
    fn resources_parse() {
        let pairs = POLYPHONIC.lines().filter(|l| l.contains('\t')).count();
        assert!(pairs > 7000);
        let b2p: HashMap<String, String> = serde_json::from_str(BOPOMOFO).unwrap();
        assert!(b2p.contains_key("ㄓㄨㄥ"));
        let s2t: HashMap<char, char> = S2T
            .lines()
            .filter_map(|l| {
                let (a, b) = l.split_once('\t')?;
                Some((a.chars().next()?, b.chars().next()?))
            })
            .collect();
        assert_eq!(s2t.get(&'着'), Some(&'著'));
        assert_eq!(s2t.get(&'长'), Some(&'長'));
    }
}
