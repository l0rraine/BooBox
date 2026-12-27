//! Hojo-TTS-Light-80M 本地推理。
//!
//! 与 40M 的差别在于它走零样本克隆：参考音频先过 codec encoder 编成离散音频 token
//! 拼进 prompt，再过 speaker encoder 取 2048 维音色向量喂给 decoder。
//! LM 本体仍是 Qwen3 结构的 `inputs_embeds` 自回归，输出 `[123]` 形式的音频 token。

use anyhow::{anyhow, bail, Result};
use ndarray::{s, Array2, Array3, Array4, ArrayD};
use ort::session::{Session, SessionInputValue};
use ort::value::Tensor;
use std::borrow::Cow;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Instant;

use super::istft::Istft;
use super::npz;
use super::sampler::{sample, Rng};

pub const SAMPLE_RATE: u32 = 24_000;
const CODEC_SR: u32 = 16_000;
const N_FFT: usize = 1920;
const HOP: usize = 480;
const SPK_SR: u32 = 24_000;
const SPK_SECONDS: f64 = 6.0;
const SPK_MEL_DIM: usize = 128;
const SPK_N_FFT: usize = 1024;
const SPK_HOP: usize = 256;
const SPK_FMIN: f32 = 0.0;
const SPK_FMAX: f32 = 12_000.0;

/// 随二进制带一份参考音频，开箱即可克隆（用户也可以往 refs/ 里放自己的）。
pub const BUILTIN_REF_NAME: &str = "zh1.wav";
pub const BUILTIN_REF_TEXT: &str = "现在的外卖确实坑多，要不咱换家稍微贵点的？可能品质好点。";

/// 列表：refs 目录下的 wav 文件名
pub fn list_refs(dir: &Path) -> Vec<String> {
    let refs = dir.join("refs");
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&refs) {
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().map(|x| x.eq_ignore_ascii_case("wav")).unwrap_or(false) {
                if let Some(n) = p.file_name().and_then(|s| s.to_str()) {
                    out.push(n.to_string());
                }
            }
        }
    }
    out.sort();
    if out.is_empty() {
        out.push(BUILTIN_REF_NAME.to_string());
    }
    out
}

fn pick(dir: &Path, names: &[&str]) -> Result<PathBuf> {
    for n in names {
        let p = dir.join(n);
        if p.is_file() {
            return Ok(p);
        }
    }
    bail!("缺少模型文件 {names:?}（目录 {}）", dir.display())
}

pub struct Hojo80 {
    lm: Session,
    enc: Session,
    dec: Session,
    spk: Session,
    tok: tokenizers::Tokenizer,
    id_to_code: Vec<i64>,
    emb: Vec<f32>,
    hid: usize,
    n_layers: usize,
    kv_dim: usize,
    past_in: Vec<String>,
    past_out: Vec<String>,
    id_ref_text_start: u32,
    id_ref_text_end: u32,
    id_target_text_start: u32,
    id_target_text_end: u32,
    id_ref_speech_start: u32,
    id_ref_speech_end: u32,
    id_target_speech_start: u32,
    id_speech_end: u32,
    istft: Istft,
    dir: PathBuf,
    pub load_ms: u128,
}

impl Hojo80 {
    pub fn new(models_dir: &str) -> Result<Self> {
        let t0 = Instant::now();
        let dir = Path::new(models_dir);
        let lm_path = pick(dir, &["Hojo-TTS-Light-llm.onnx"])?;
        let enc_path = pick(dir, &["Hojo-TTS-Light-encoder.onnx"])?;
        let dec_path = pick(dir, &["Hojo-TTS-Light-decoder.onnx"])?;
        let spk_path = pick(dir, &["Hojo-TTS-Light-speaker.onnx"])?;

        let threads: usize = std::env::var("TTS_THREADS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or_else(|| {
                let cores = std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4);
                let max = if cfg!(target_os = "android") { 2 } else { 4 };
                (cores / 2).clamp(2, max)
            });
        let mk = |p: &Path| -> Result<Session> {
            let b = Session::builder()?;
            // Avoid busy-waiting on mobile while other sessions decode audio.
            #[cfg(target_os = "android")]
            let b = b.with_intra_op_spinning(false)
                .map_err(|e| anyhow::anyhow!("{e}"))?;
            let mut b = if threads > 0 {
                b.with_intra_threads(threads)
                    .map_err(|e| anyhow!("{e}"))?
            } else {
                b
            };
            b.commit_from_file(p).map_err(|e| anyhow!("{e}"))
        };
        let lm = mk(&lm_path)?;
        let enc = mk(&enc_path)?;
        let dec = mk(&dec_path)?;
        let spk = mk(&spk_path)?;

        let past_out: Vec<String> = lm
            .outputs()
            .iter()
            .map(|o| o.name().to_string())
            .filter(|n| n != "logits" && n != "last_hidden_state")
            .collect();

        let cfg: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("config.json"))?)?;
        let n_layers = cfg["num_hidden_layers"].as_u64().unwrap_or(17) as usize;
        let kv_dim = cfg["head_dim"].as_u64().unwrap_or(128) as usize;

        let npz_file = npz::load_npz(
            dir.join("Hojo-TTS-Light-voice.npz")
                .to_str()
                .ok_or_else(|| anyhow!("路径不是 UTF-8"))?,
        )?;
        let te = npz_file
            .arrays
            .get("token_embedding")
            .ok_or_else(|| anyhow!("voice.npz 缺少 token_embedding"))?;
        let hid = te.shape[1];
        let emb = te.data.clone();

        let tok = tokenizers::Tokenizer::from_file(dir.join("tokenizer.json"))
            .map_err(|e| anyhow!("tokenizer: {e}"))?;
        let id_of = |t: &str| -> Result<u32> {
            tok.token_to_id(t)
                .ok_or_else(|| anyhow!("tokenizer 缺少 {t}"))
        };
        let id_ref_text_start = id_of("[ref_text_start]")?;
        let id_ref_text_end = id_of("[ref_text_end]")?;
        let id_target_text_start = id_of("[target_text_start]")?;
        let id_target_text_end = id_of("[target_text_end]")?;
        let id_ref_speech_start = id_of("[ref_speech_start]").or_else(|_| id_of("[speech_start]"))?;
        let id_ref_speech_end = id_of("[ref_speech_end]").or_else(|_| id_of("[speech_end]"))?;
        let id_target_speech_start = id_of("[target_speech_start]").or_else(|_| id_of("[speech_start]"))?;
        let id_speech_end = id_of("[target_speech_end]")?;

        // 每层一个音频 token：[123] 形式
        let vocab = tok.get_vocab_size(false);
        let mut id_to_code = vec![-1i64; vocab];
        for tid in 0..vocab as u32 {
            if let Some(s) = tok.id_to_token(tid) {
                let s = s.trim();
                if s.starts_with('[') && s.ends_with(']') && s.len() >= 3 {
                    if let Ok(v) = s[1..s.len() - 1].parse::<i64>() {
                        id_to_code[tid as usize] = v;
                    }
                }
            }
        }

        let past_in = (0..n_layers)
            .flat_map(|l| {
                [
                    format!("past_key_values.{l}.key"),
                    format!("past_key_values.{l}.value"),
                ]
            })
            .collect();

        let s = Self {
            lm,
            enc,
            dec,
            spk,
            tok,
            id_to_code,
            emb,
            hid,
            n_layers,
            kv_dim,
            past_in,
            past_out,
            id_ref_text_start,
            id_ref_text_end,
            id_target_text_start,
            id_target_text_end,
            id_ref_speech_start,
            id_ref_speech_end,
            id_target_speech_start,
            id_speech_end,
            istft: Istft::new(N_FFT, HOP),
            dir: dir.to_path_buf(),
            load_ms: t0.elapsed().as_millis(),
        };
        s.ensure_builtin_ref();
        Ok(s)
    }

    /// 首次加载时把内置参考音频落到 refs/，方便用户替换/增补。
    fn ensure_builtin_ref(&self) {
        let refs = self.dir.join("refs");
        if std::fs::create_dir_all(&refs).is_err() {
            return;
        }
        let p = refs.join(BUILTIN_REF_NAME);
        if !p.is_file() {
            let _ = std::fs::write(&p, builtin_ref_wav());
        }
    }

    fn embed_ids(&self, ids: &[u32]) -> Vec<f32> {
        let mut out = Vec::with_capacity(ids.len() * self.hid);
        for &i in ids {
            let off = (i as usize) * self.hid;
            out.extend_from_slice(&self.emb[off..off + self.hid]);
        }
        out
    }

    fn build_prompt(&self, ref_text: &str, target: &str, codes: &[i64]) -> Result<Vec<u32>> {
        let audio: String = codes.iter().map(|c| format!("[{c}]")).collect();
        // 逐段拼（tokenizer 会把这些特殊 token 当成单 token）
        let mut s = String::new();
        s.push_str("[ref_text_start]");
        s.push_str(ref_text);
        s.push_str("[ref_text_end] ");
        s.push_str("[target_text_start]");
        s.push_str(target);
        s.push_str("[target_text_end]");
        s.push_str("[ref_speech_start]");
        s.push_str(&audio);
        s.push_str("[ref_speech_end]");
        s.push_str("[target_speech_start]");
        let enc = self.tok.encode(s.as_str(), true).map_err(|e| anyhow!("{e}"))?;
        let mut ids: Vec<u32> = enc.get_ids().to_vec();
        // 极少数 tokenizer 会把方括号拆开，这里兜底：若首 token 不是 ref_text_start 就直接前置
        if ids.first() != Some(&self.id_ref_text_start) {
            ids.insert(0, self.id_ref_text_start);
        }
        Ok(ids)
    }

    #[allow(clippy::too_many_arguments)]
    fn lm_run(
        &mut self,
        mut embeds: Array3<f32>,
        pos: Array2<i64>,
        kv: Vec<ArrayD<f32>>,
    ) -> Result<(Vec<f32>, Vec<f32>, usize, Vec<ArrayD<f32>>)> {
        let seq = embeds.shape()[1];
        let emb_t = Tensor::from_array(std::mem::take(&mut embeds))?;
        let pos_t = Tensor::from_array(pos)?;
        let mut feed: Vec<(Cow<'static, str>, SessionInputValue)> = Vec::with_capacity(2 + kv.len());
        feed.push((Cow::Owned("inputs_embeds".to_string()), emb_t.into()));
        feed.push((Cow::Owned("position_ids".to_string()), pos_t.into()));
        for (i, arr) in kv.into_iter().enumerate() {
            let t = Tensor::from_array(arr)?;
            feed.push((Cow::Owned(self.past_in[i].clone()), t.into()));
        }
        let out = self.lm.run(feed)?;
        let hidden: Vec<f32> = out["last_hidden_state"]
            .try_extract_array::<f32>()?
            .iter()
            .cloned()
            .collect();
        let logits: Vec<f32> = out["logits"]
            .try_extract_array::<f32>()?
            .slice(s![0, seq as isize - 1, ..])
            .to_vec();
        let mut past = Vec::with_capacity(self.past_out.len());
        for name in &self.past_out {
            past.push(out[name.as_str()].try_extract_array::<f32>()?.to_owned());
        }
        Ok((logits, hidden, seq, past))
    }

    /// 参考音频 -> codec 离散码（16kHz）
    fn encode_ref_codes(&mut self, wav: &[f32], sr: u32) -> Result<Vec<i64>> {
        let mono = resample(wav, sr, CODEC_SR);
        let arr = Array3::from_shape_vec((1, 1, mono.len()), mono)?;
        // encoder 输入是 fp32 [1,1,time]，输出 int64 codes
        let name = self.enc.inputs()[0].name().to_string();
        let out = self
            .enc
            .run(vec![(
                Cow::Owned(name),
                SessionInputValue::from(Tensor::from_array(arr)?),
            )])?;
        Ok(out[0].try_extract_array::<i64>()?.iter().cloned().collect())
    }

    /// 参考音频 -> 2048 维音色向量
    fn encode_speaker(&mut self, wav: &[f32], sr: u32) -> Result<Vec<f32>> {
        let mut w = resample(wav, sr, SPK_SR);
        let want = (SPK_SECONDS * SPK_SR as f64).round() as usize;
        w.resize(want, 0.0);
        let mels = log_mel_128(&w, SPK_SR)?;
        let name = self.spk.inputs()[0].name().to_string();
        let out = self.spk.run(vec![(
            Cow::Owned(name),
            SessionInputValue::from(Tensor::from_array(mels)?),
        )])?;
        Ok(out[0].try_extract_array::<f32>()?.iter().cloned().collect())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn synthesize(
        &mut self,
        text: &str,
        voice: &str,
        temperature: f32,
        top_p: f32,
        rep_penalty: f32,
        max_new: usize,
        seed: u64,
    ) -> Result<(Vec<f32>, u64)> {
        let t_all = Instant::now();
        let ref_name = if voice.trim().is_empty() {
            BUILTIN_REF_NAME.to_string()
        } else {
            voice.trim().to_string()
        };
        let ref_path = self.dir.join("refs").join(&ref_name);
        let ref_path = if ref_path.is_file() {
            ref_path
        } else {
            self.dir.join("refs").join(BUILTIN_REF_NAME)
        };
        let (ref_wav, ref_sr) = read_wav_f32(&ref_path)
            .map_err(|e| anyhow!("读取参考音频 {} 失败: {e}", ref_path.display()))?;
        let ref_text = ref_text_for(&self.dir, &ref_name).unwrap_or_else(|| BUILTIN_REF_TEXT.to_string());

        let codes = self.encode_ref_codes(&ref_wav, ref_sr)?;
        if codes.is_empty() {
            bail!("参考音频编码为空");
        }
        let ids = self.build_prompt(&ref_text, text, &codes)?;
        let seq = ids.len();
        let mut emb = self.embed_ids(&ids);
        let embeds = Array3::from_shape_vec((1, seq, self.hid), std::mem::take(&mut emb))?;
        let pos: Array2<i64> = Array2::from_shape_fn((1, seq), |(_, j)| j as i64);
        let empty_kv: Vec<ArrayD<f32>> = (0..self.n_layers * 2)
            .map(|_| Array4::<f32>::zeros((1, 1, 0, self.kv_dim)).into_dyn())
            .collect();

        let t_pre = Instant::now();
        let (mut logits, hidden, _, mut kv) = self.lm_run(embeds, pos, empty_kv)?;
        let first_ms = t_pre.elapsed().as_millis() as u64;

        let mut hiddens: Vec<f32> = hidden;
        let mut n_hidden = seq;
        let mut generated: Vec<u32> = Vec::new();
        let mut seen: HashSet<u32> = HashSet::new();
        let mut rng = Rng::new(seed);
        let mut next = sample(&mut logits, temperature, top_p, &seen, rep_penalty, &mut rng);
        generated.push(next);
        seen.insert(next);

        let mut cur_len = seq;
        // 至少生成 10 个 token 再允许停（模型容易一开口就 EOS）
        const MIN_NEW: usize = 10;
        for _ in 0..max_new.saturating_sub(1) {
            if generated.len() >= MIN_NEW && next == self.id_speech_end {
                break;
            }
            let e = Array3::from_shape_vec((1, 1, self.hid), self.embed_ids(&[next]))?;
            let p = Array2::from_shape_vec((1, 1), vec![cur_len as i64])?;
            let (mut lg, h, _, new_kv) = self.lm_run(e, p, std::mem::take(&mut kv))?;
            kv = new_kv;
            hiddens.extend_from_slice(&h);
            n_hidden += 1;
            next = sample(&mut lg, temperature, top_p, &seen, rep_penalty, &mut rng);
            generated.push(next);
            seen.insert(next);
            cur_len += 1;
        }

        // 与 40M 一致，不能把超限被截断的半句当成成功，前端会缩小批次后重试。
        if !generated.contains(&self.id_speech_end) {
            bail!("Hojo 80M 生成达到上限 {max_new} 仍未收尾，请调高「长句上限」或缩短分段");
        }
        // 音频 token 在全序列中的位置
        let mut positions: Vec<usize> = Vec::new();
        let mut coarse_ids: Vec<u32> = Vec::new();
        for (k, &g) in generated.iter().enumerate() {
            if g == self.id_speech_end {
                break;
            }
            if (g as usize) < self.id_to_code.len() && self.id_to_code[g as usize] >= 0 {
                positions.push(seq + k);
                coarse_ids.push(g);
            }
        }
        if positions.is_empty() {
            bail!("LM 没有生成合法的音频 token");
        }
        let n = positions.len();
        let mut hs = Vec::with_capacity(n * self.hid);
        for &p in &positions {
            let h = p - 1;
            if h >= n_hidden {
                bail!("hidden 长度不足");
            }
            hs.extend_from_slice(&hiddens[h * self.hid..(h + 1) * self.hid]);
        }
        // decoder 还需要参考音频那段说话人的音色向量
        let spk_vec = self.encode_speaker(&ref_wav, ref_sr)?;

        let hidden_t = Array3::from_shape_vec((1, n, self.hid), hs)?;
        let coarse_t = Array3::from_shape_vec((1, n, self.hid), self.embed_ids(&coarse_ids))?;
        let spk_t = Array2::from_shape_vec((1, spk_vec.len()), spk_vec)?;
        let mask = Array2::from_elem((1, n), true);

        let out = self.dec.run(ort::inputs![
            "hidden_states" => Tensor::from_array(hidden_t)?,
            "coarse_embeddings" => Tensor::from_array(coarse_t)?,
            "speaker_embedding" => Tensor::from_array(spk_t)?,
            "valid_mask" => Tensor::from_array(mask)?
        ])?;
        // 输出可能是 (log_mag, phase) 两个张量，也可能是一个拼起来的
        let mut log_mag: Vec<f32> = Vec::new();
        let mut phase: Vec<f32> = Vec::new();
        if out.len() >= 2 {
            log_mag = out[0].try_extract_array::<f32>()?.iter().cloned().collect();
            phase = out[1].try_extract_array::<f32>()?.iter().cloned().collect();
        } else {
            let all = out[0].try_extract_array::<f32>()?;
            let shape = all.shape().to_vec();
            if shape.len() >= 3 {
                let bins = shape[shape.len() - 2];
                let frames = shape[shape.len() - 1];
                let half = bins / 2;
                let flat: Vec<f32> = all.iter().cloned().collect();
                for b in 0..bins {
                    for f in 0..frames {
                        let v = flat[b * frames + f];
                        if b < half {
                            log_mag.push(v);
                        } else {
                            phase.push(v);
                        }
                    }
                }
            } else {
                let flat: Vec<f32> = all.iter().cloned().collect();
                let half = flat.len() / 2;
                log_mag.extend_from_slice(&flat[..half]);
                phase.extend_from_slice(&flat[half..]);
            }
        }
        drop(out);
        // decoder 出的是 log 幅度，ISTFT 要线性幅度
        let mag: Vec<f32> = log_mag.iter().map(|v| v.exp().clamp(0.0, 1e2)).collect();
        let frames = self.istft.forward(&mag, &phase, n);
        Ok((frames, first_ms))
    }
}

fn ref_text_for(dir: &Path, name: &str) -> Option<String> {
    let p = dir.join("refs").join("refs.json");
    let raw = std::fs::read_to_string(p).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    v.get(name).and_then(|x| x.as_str()).map(|s| s.to_string())
}

fn builtin_ref_wav() -> &'static [u8] {
    include_bytes!("../assets/ref_zh1.wav")
}

// ------------------------------------------------------------------ 音频工具

/// 带抗混叠的线性重采样：下采样时先做半带低通，再线性插值。
fn resample(input: &[f32], src: u32, dst: u32) -> Vec<f32> {
    if src == dst || input.is_empty() {
        return input.to_vec();
    }
    let mut buf = input.to_vec();
    if src > dst {
        // 简单的滑动平均低通（3~8 点），抑制镜像后再插值
        let taps = ((src as f64 / dst as f64).ceil() as usize).clamp(2, 16);
        let mut out = vec![0f32; buf.len()];
        let half = taps / 2;
        for i in 0..buf.len() {
            let lo = i.saturating_sub(half);
            let hi = (i + half + 1).min(buf.len());
            let mut acc = 0f32;
            for v in &buf[lo..hi] {
                acc += *v;
            }
            out[i] = acc / (hi - lo) as f32;
        }
        buf = out;
    }
    let ratio = src as f64 / dst as f64;
    let n_out = ((buf.len() as f64) / ratio).floor().max(1.0) as usize;
    let last = buf.len() - 1;
    let mut out = Vec::with_capacity(n_out);
    for i in 0..n_out {
        let pos = i as f64 * ratio;
        let i0 = pos.floor() as usize;
        let frac = (pos - i0 as f64) as f32;
        let a = buf[i0.min(last)];
        let b = buf[(i0 + 1).min(last)];
        out.push(a + (b - a) * frac);
    }
    out
}

/// 读 wav：支持 PCM16 / PCM24 / float32，多声道取均值。
fn read_wav_f32(path: &Path) -> Result<(Vec<f32>, u32)> {
    let raw = std::fs::read(path)?;
    if raw.len() < 44 || &raw[0..4] != b"RIFF" || &raw[8..12] != b"WAVE" {
        bail!("不是标准 wav");
    }
    let mut i = 12usize;
    let mut channels = 1usize;
    let mut sr = 24_000u32;
    let mut bits = 16u16;
    let mut fmt = 1u16;
    let mut data: Option<(usize, usize)> = None;
    while i + 8 <= raw.len() {
        let id = &raw[i..i + 4];
        let size =
            u32::from_le_bytes([raw[i + 4], raw[i + 5], raw[i + 6], raw[i + 7]]) as usize;
        let body = i + 8;
        if id == b"fmt " && body + 16 <= raw.len() {
            fmt = u16::from_le_bytes([raw[body], raw[body + 1]]);
            channels = u16::from_le_bytes([raw[body + 2], raw[body + 3]]).max(1) as usize;
            sr = u32::from_le_bytes([raw[body + 4], raw[body + 5], raw[body + 6], raw[body + 7]]);
            bits = u16::from_le_bytes([raw[body + 14], raw[body + 15]]);
        }
        if id == b"data" {
            data = Some((body, (body + size).min(raw.len())));
            break;
        }
        i = body + size + (size & 1);
    }
    let (start, end) = data.ok_or_else(|| anyhow!("wav 没有 data 块"))?;
    let body = &raw[start..end];
    let mut out: Vec<f32> = Vec::new();
    match (fmt, bits) {
        (3, 32) => {
            for c in body.chunks_exact(4) {
                out.push(f32::from_le_bytes([c[0], c[1], c[2], c[3]]));
            }
        }
        (_, 16) => {
            for c in body.chunks_exact(2) {
                out.push(i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0);
            }
        }
        (_, 24) => {
            for c in body.chunks_exact(3) {
                let v = ((c[2] as i32) << 16 | (c[1] as i32) << 8 | c[0] as i32) << 8 >> 8;
                out.push(v as f32 / 8_388_608.0);
            }
        }
        (_, 32) => {
            for c in body.chunks_exact(4) {
                out.push(i32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f32 / 2_147_483_648.0);
            }
        }
        _ => bail!("不支持的 wav 位深 {bits}"),
    }
    if channels > 1 {
        let n = out.len() / channels;
        let mut mono = Vec::with_capacity(n);
        for k in 0..n {
            let mut acc = 0f32;
            for c in 0..channels {
                acc += out[k * channels + c];
            }
            mono.push(acc / channels as f32);
        }
        out = mono;
    }
    Ok((out, sr))
}

/// librosa 风格的 128 维 log-mel（slaney 归一化，periodic hann，center=False + reflect pad）。
fn log_mel_128(wav: &[f32], sr: u32) -> Result<Array3<f32>> {
    let pad = (SPK_N_FFT - SPK_HOP) / 2;
    let mut y = Vec::with_capacity(wav.len() + 2 * pad);
    // reflect 边界
    for k in 1..=pad.min(wav.len().saturating_sub(1)) {
        y.push(wav[k]);
    }
    y.reverse();
    y.extend_from_slice(wav);
    let tail_start = wav.len().saturating_sub(pad + 1);
    for k in (tail_start..wav.len().saturating_sub(1)).rev() {
        y.push(wav[k]);
    }
    if y.len() < SPK_N_FFT {
        return Err(anyhow!("参考音频太短"));
    }
    let n_frames = 1 + (y.len() - SPK_N_FFT) / SPK_HOP;
    let win: Vec<f32> = (0..SPK_N_FFT)
        .map(|i| {
            0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / SPK_N_FFT as f32).cos()
        })
        .collect();

    let mut planner = realfft::RealFftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(SPK_N_FFT);
    let mut spec_in = fft.make_input_vec();
    let mut spec_out = fft.make_output_vec();
    let bins = SPK_N_FFT / 2 + 1;

    // magnitude 谱 (bins x frames)
    let mut mag = vec![0f32; bins * n_frames];
    for t in 0..n_frames {
        let start = t * SPK_HOP;
        for k in 0..SPK_N_FFT {
            spec_in[k] = y[start + k] * win[k];
        }
        fft.process(&mut spec_in, &mut spec_out).map_err(|e| anyhow!("{e}"))?;
        for k in 0..bins {
            let re = spec_out[k].re;
            let im = spec_out[k].im;
            mag[k * n_frames + t] = (re * re + im * im + 1e-9).sqrt();
        }
    }

    let mel = mel_filterbank(sr, SPK_FMAX)?;
    // mel(128 x bins) * mag(bins x frames) -> (128 x frames) -> log
    let mut out = Array3::<f32>::zeros((1, n_frames, SPK_MEL_DIM));
    for m in 0..SPK_MEL_DIM {
        for t in 0..n_frames {
            let mut acc = 0f32;
            for k in 0..bins {
                let w = mel[m * bins + k];
                if w != 0.0 {
                    acc += w * mag[k * n_frames + t];
                }
            }
            out[[0, t, m]] = acc.max(1e-5).ln();
        }
    }
    Ok(out)
}

fn hz_to_mel(f: f32) -> f32 {
    const F_SP: f32 = 200.0 / 3.0;
    const MIN_LOG_HZ: f32 = 1000.0;
    const MIN_LOG_MEL: f32 = MIN_LOG_HZ / F_SP;
    let logstep = (6.4f32).ln() / 27.0;
    if f < MIN_LOG_HZ {
        f / F_SP
    } else {
        MIN_LOG_MEL + (f / MIN_LOG_HZ).ln() / logstep
    }
}

fn mel_to_hz(m: f32) -> f32 {
    const F_SP: f32 = 200.0 / 3.0;
    const MIN_LOG_HZ: f32 = 1000.0;
    const MIN_LOG_MEL: f32 = MIN_LOG_HZ / F_SP;
    let logstep = (6.4f32).ln() / 27.0;
    if m < MIN_LOG_MEL {
        m * F_SP
    } else {
        MIN_LOG_HZ * (logstep * (m - MIN_LOG_MEL)).exp()
    }
}

/// (128 x (n_fft/2+1)) 的三角滤波组，含 slaney 面积归一化
fn mel_filterbank(sr: u32, fmax: f32) -> Result<Vec<f32>> {
    let bins = SPK_N_FFT / 2 + 1;
    let fmin = SPK_FMIN;
    let mel_min = hz_to_mel(fmin);
    let mel_max = hz_to_mel(fmax);
    let mut f: Vec<f32> = Vec::with_capacity(SPK_MEL_DIM + 2);
    for i in 0..SPK_MEL_DIM + 2 {
        let m = mel_min + (mel_max - mel_min) * i as f32 / (SPK_MEL_DIM + 1) as f32;
        f.push(mel_to_hz(m));
    }
    let freqs: Vec<f32> = (0..bins)
        .map(|k| (sr as f32 / 2.0) * k as f32 / (bins - 1) as f32)
        .collect();
    let mut w = vec![0f32; SPK_MEL_DIM * bins];
    for m in 0..SPK_MEL_DIM {
        let lower = f[m];
        let center = f[m + 1];
        let upper = f[m + 2];
        let norm = 2.0 / (upper - lower);
        for k in 0..bins {
            let fr = freqs[k];
            let mut v = 0f32;
            if fr >= lower && fr <= center {
                v = (fr - lower) / (center - lower);
            } else if fr > center && fr <= upper {
                v = (upper - fr) / (upper - center);
            }
            if v < 0.0 {
                v = 0.0;
            }
            w[m * bins + k] = v * norm;
        }
    }
    Ok(w)
}
