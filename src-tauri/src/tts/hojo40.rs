//! Hojo-TTS-Light-40M 的纯 Rust 推理链：
//! LM 自回归出 audio token -> fine_local 二值化 -> codec 出 mag/phase -> ISTFT -> 24kHz 波形。

use anyhow::{anyhow, bail, Context, Result};
use ndarray::{Array2, Array3, Array4, ArrayD, s};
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
const N_SLOTS: usize = 16;

/// 前端音色列表里只保留中文音色（voice_ids 里形如 `hojo_zh_f_01`）。
pub fn is_ui_voice(name: &str) -> bool {
    name.starts_with("hojo_zh_")
}

/// 诊断用：累计 lm.run（纯 ORT 时间）与整步时间
static LM_RUN_US: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static LM_ALL_US: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub struct Stats {
    pub load_ms: u128,
    pub prefill_ms: u128,
    pub decode_ms: u128,
    pub tokens: usize,
    pub audio_secs: f32,
    pub synth_ms: u128,
}

pub struct Hojo {
    lm: Session,
    fine: Session,
    codec: Session,
    tok: tokenizers::Tokenizer,
    id_to_code: Vec<i64>,
    emb: Vec<f32>,
    vocab: usize,
    hid: usize,
    spk_embeds: Vec<f32>,
    spk_vecs: Vec<f32>,
    vec_dim: usize,
    voices: Vec<String>,
    n_layers: usize,
    kv_dim: usize,
    past_in: Vec<String>,
    past_out: Vec<String>,
    id_text_start: u32,
    id_text_end: u32,
    id_spk_start: u32,
    id_spk_end: u32,
    id_speech_start: u32,
    id_speech_end: u32,
    istft: Istft,
    pub load_ms: u128,
}

fn pick(dir: &Path, names: &[&str]) -> Result<PathBuf> {
    for n in names {
        let p = dir.join(n);
        if p.is_file() {
            return Ok(p);
        }
    }
    bail!("missing model file {names:?} in {}", dir.display())
}

impl Hojo {
    pub fn new(models_dir: &str) -> Result<Self> {
        let t0 = Instant::now();
        let dir = Path::new(models_dir);

        // HOJO_GRAPH=int8 时优先用仓库里现成的 int8 图（体积、速度都更小）
        let int8 = std::env::var("HOJO_GRAPH").map(|v| v == "int8").unwrap_or(false);
        let lm_path = if int8 {
            pick(dir, &["Hojo-TTS-Light-40M-llm.onnx"])?
        } else {
            pick(
                dir,
                &["Hojo-TTS-Light-40M-llm-fp32.onnx", "Hojo-TTS-Light-40M-llm.onnx"],
            )?
        };
        let fine_path = if int8 {
            pick(dir, &["Hojo-TTS-Light-40M-fine_local.onnx"])?
        } else {
            pick(
                dir,
                &[
                    "Hojo-TTS-Light-40M-fine_local-fp32.onnx",
                    "Hojo-TTS-Light-40M-fine_local.onnx",
                ],
            )?
        };
        let codec_path = pick(dir, &["Hojo-TTS-Light-40M-decoder.onnx"])?;

        // 线程数：这个 40M 小模型用满核反而更慢（同步开销 > 并行收益）。
        // 本机 8 核实测 4 线程最快：1→8.2s 2→7.2s 4→6.8s 8→7.6s。
        let threads: usize = std::env::var("TTS_THREADS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or_else(|| {
                let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
                let max = if cfg!(target_os = "android") { 2 } else { 4 };
                (cores / 2).clamp(2, max)
            });
        let mk = |p: &std::path::Path| -> Result<Session> {
            let b = Session::builder()?;
            // Avoid busy-waiting on mobile while other sessions decode audio.
            #[cfg(target_os = "android")]
            let b = b.with_intra_op_spinning(false)
                .map_err(|e| anyhow::anyhow!("{e}"))?;
            let mut b = if threads > 0 {
                b.with_intra_threads(threads).map_err(|e| anyhow::anyhow!("{e}"))?
            } else {
                b
            };
            b.commit_from_file(p).map_err(|e| anyhow::anyhow!("{e}"))
        };
        let lm = mk(&lm_path)?;
        let fine = mk(&fine_path)?;
        let codec = mk(&codec_path)?;

        let past_out: Vec<String> = lm
            .outputs()
            .iter()
            .map(|o| o.name().to_string())
            .filter(|n| n != "logits" && n != "last_hidden_state")
            .collect();

        if std::env::var("TTS_DEBUG").is_ok() {
            for i in lm.inputs() {
                println!("[lm in ] {:<28} {:?}", i.name(), i.dtype());
            }
            for i in fine.inputs() {
                println!("[fine in] {:<28} {:?}", i.name(), i.dtype());
            }
            for i in codec.inputs() {
                println!("[codec in] {:<28} {:?}", i.name(), i.dtype());
            }
            for i in codec.outputs() {
                println!("[codec out] {:<28} {:?}", i.name(), i.dtype());
            }
        }

        let cfg: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("config.json"))?)?;
        let n_layers = cfg["num_hidden_layers"].as_u64().unwrap_or(10) as usize;
        let kv_dim = cfg["head_dim"].as_u64().unwrap_or(128) as usize;

        let voices_path = dir.join("Hojo-TTS-Light-40M-voice.npz");
        let npz = npz::load_npz(voices_path.to_str().unwrap())?;
        let te = npz.arrays.get("token_embedding").ok_or_else(|| anyhow!("no token_embedding"))?;
        let vocab = te.shape[0];
        let hid = te.shape[1];
        let emb = te.data.clone();

        let se = npz.arrays.get("speaker_embeds").ok_or_else(|| anyhow!("no speaker_embeds"))?;
        let n_voices = se.shape[0];
        let spk_embeds = se.data.clone();
        let sv = npz.arrays.get("speaker_vecs").ok_or_else(|| anyhow!("no speaker_vecs"))?;
        let spk_vecs = sv.data.clone();
        let vec_dim = *sv.shape.get(1).unwrap_or(&192);

        let voices = npz
            .raw
            .get("voice_ids")
            .map(|p| npz::scan_strings(p, b"hojo_", n_voices))
            .unwrap_or_default();

        let tok = tokenizers::Tokenizer::from_file(dir.join("tokenizer.json")).map_err(|e| anyhow!("tokenizer: {e}"))?;
        let id_of = |t: &str| -> Result<u32> {
            tok.token_to_id(t).ok_or_else(|| anyhow!("tokenizer missing {t}"))
        };
        let id_text_start = id_of("[target_text_start]")?;
        let id_text_end = id_of("[target_text_end]")?;
        let id_spk_start = id_of("[spk_start]")?;
        let id_spk_end = id_of("[spk_end]")?;
        let id_speech_start = id_of("[target_speech_start]")?;
        let id_speech_end = id_of("[target_speech_end]")?;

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

        Ok(Self {
            lm,
            fine,
            codec,
            tok,
            id_to_code,
            emb,
            vocab,
            hid,
            spk_embeds,
            spk_vecs,
            vec_dim,
            voices,
            n_layers,
            kv_dim,
            past_in,
            past_out,
            id_text_start,
            id_text_end,
            id_spk_start,
            id_spk_end,
            id_speech_start,
            id_speech_end,
            istft: Istft::new(1920, 480),
            load_ms: t0.elapsed().as_millis(),
        })
    }

    pub fn voices(&self) -> Vec<String> {
        // 模型自带 15 个音色里 13 个是英文音色（en_f/en_m/en_u），只对外暴露中文音色。
        // 注意：内部 self.voices 保留完整 15 个名字，用来把音色名映射回正确的 speaker 行号。
        self.voices
            .iter()
            .filter(|v| is_ui_voice(v))
            .cloned()
            .collect()
    }

    fn embed_ids(&self, ids: &[u32]) -> Vec<f32> {
        let mut out = Vec::with_capacity(ids.len() * self.hid);
        for &i in ids {
            let off = (i as usize) * self.hid;
            out.extend_from_slice(&self.emb[off..off + self.hid]);
        }
        out
    }

    fn build_prompt(&self, text: &str) -> Vec<u32> {
        let mut ids = vec![self.id_text_start];
        let enc = self.tok.encode(text, true).expect("encode");
        ids.extend_from_slice(enc.get_ids());        ids.push(self.id_text_end);
        ids.push(self.id_spk_start);
        for s in 0..N_SLOTS {
            let name = format!("[spk_emb_{s}]");
            ids.push(self.tok.token_to_id(&name).unwrap_or(0));
        }
        ids.push(self.id_spk_end);
        ids.push(self.id_speech_start);
        ids
    }

    #[allow(clippy::too_many_arguments)]
    fn lm_run(
        &mut self,
        mut embeds: Array3<f32>,
        pos: Array2<i64>,
        kv: Vec<ArrayD<f32>>,
    ) -> Result<(Vec<f32>, Vec<f32>, usize, Vec<ArrayD<f32>>)> {
        let seq = embeds.shape()[1];
        let dbg = std::env::var("TTS_DEBUG").is_ok();
        let emb_t = Tensor::from_array(std::mem::take(&mut embeds))?;
        let pos_t = Tensor::from_array(pos)?;
        if dbg {
            println!("[feed] embeds {:?} pos {:?}", emb_t.dtype(), pos_t.dtype());
        }
        let mut feed: Vec<(Cow<'static, str>, SessionInputValue)> = Vec::with_capacity(2 + kv.len());
        feed.push((Cow::Owned("inputs_embeds".to_string()), emb_t.into()));
        feed.push((Cow::Owned("position_ids".to_string()), pos_t.into()));
        for (i, arr) in kv.into_iter().enumerate() {
            let t = Tensor::from_array(arr)?;
            if dbg && i < 2 {
                println!("[feed] {} {:?}", self.past_in[i], t.dtype());
            }
            feed.push((Cow::Owned(self.past_in[i].clone()), t.into()));
        }
        let t_run0 = Instant::now();
        let out = self.lm.run(feed)?;
        let run_us = t_run0.elapsed().as_micros() as u64;
        LM_RUN_US.fetch_add(run_us, std::sync::atomic::Ordering::Relaxed);

        let hidden: Vec<f32> = out["last_hidden_state"].try_extract_array::<f32>()?.iter().cloned().collect();
        let logits: Vec<f32> = out["logits"]
            .try_extract_array::<f32>()?
            .slice(s![0, seq as isize - 1, ..])
            .to_vec();
        let mut past = Vec::with_capacity(self.past_out.len());
        for name in &self.past_out {
            past.push(out[name.as_str()].try_extract_array::<f32>()?.to_owned());
        }
        LM_ALL_US.fetch_add(t_run0.elapsed().as_micros() as u64, std::sync::atomic::Ordering::Relaxed);
        Ok((logits, hidden, seq, past))
    }

    pub fn synthesize(
        &mut self,
        text: &str,
        voice: &str,
        temperature: f32,
        top_p: f32,
        rep_penalty: f32,
        max_new: usize,
        seed: u64,
    ) -> Result<(Vec<f32>, Stats)> {
        let t_all = Instant::now();
        let dbg = std::env::var("TTS_DEBUG").is_ok();
        let vi = self
            .voices
            .iter()
            .position(|v| v == voice)
            .ok_or_else(|| anyhow!("unknown voice {voice}"))?;

        let ids = self.build_prompt(text);
        let seq = ids.len();
        let mut emb = self.embed_ids(&ids);
        // 在 [spk_start] 之后的 16 个槽位注入音色向量
        if let Some(p) = ids.iter().position(|&x| x == self.id_spk_start) {
            for slot in 0..N_SLOTS {
                let pos = p + 1 + slot;
                if pos >= seq {
                    break;
                }
                let src = &self.spk_embeds[(vi * N_SLOTS + slot) * self.hid..][..self.hid];
                emb[pos * self.hid..(pos + 1) * self.hid].copy_from_slice(src);
            }
        }
        let embeds = Array3::from_shape_vec((1, seq, self.hid), emb)?;
        let pos: Array2<i64> = Array2::from_shape_fn((1, seq), |(_, j)| j as i64);

        let empty_kv: Vec<ArrayD<f32>> = (0..self.n_layers * 2)
            .map(|_| Array4::<f32>::zeros((1, 1, 0, self.kv_dim)).into_dyn())
            .collect();

        let t_pre = Instant::now();
        let (mut logits, hidden, _, mut kv) = self.lm_run(embeds, pos, empty_kv)?;
        let prefill_ms = t_pre.elapsed().as_millis();

        let mut hiddens: Vec<f32> = hidden;
        let mut n_hidden = seq;
        let mut generated: Vec<u32> = Vec::new();
        let mut seen: HashSet<u32> = HashSet::new();
        let mut rng = Rng::new(seed);

        let mut next = sample(&mut logits, temperature, top_p, &seen, rep_penalty, &mut rng);
        generated.push(next);
        seen.insert(next);

        let t_dec = Instant::now();
        let mut cur_len = seq;
        for _ in 0..max_new.saturating_sub(1) {
            if next == self.id_speech_end {
                break;
            }
            let step_ids = [next];
            let e = Array3::from_shape_vec((1, 1, self.hid), self.embed_ids(&step_ids))?;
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
        let decode_ms = t_dec.elapsed().as_millis();
        if next != self.id_speech_end {
            // 到达 max_new 仍没吐出结束符：后续音频只会是截断/拖尾噪声，明确报错而不是静默返回半句。
            bail!("Hojo 40M 生成达到上限 {max_new} 仍未收尾，请调高「长句上限」或缩短分段");
        }

        // audio token 位置
        let mut positions: Vec<usize> = Vec::new();
        for (k, &g) in generated.iter().enumerate() {
            if g == self.id_speech_end {
                break;
            }
            if self.id_to_code[g as usize] >= 0 {
                positions.push(seq + k);
            }
        }
        if positions.is_empty() {
            bail!("LM 没有生成合法的音频 token");
        }

        let n = positions.len();
        let mut hs = Vec::with_capacity(n * self.hid);
        let mut coarse_ids = Vec::with_capacity(n);
        for &p in &positions {
            let h = p - 1;
            if h >= n_hidden {
                bail!("hidden 长度不足：需要 {h}，实际 {n_hidden}");
            }
            hs.extend_from_slice(&hiddens[h * self.hid..(h + 1) * self.hid]);
            coarse_ids.push(generated[p - seq]);
        }
        let coarse = self.embed_ids(&coarse_ids);

        let hidden_t = Array3::from_shape_vec((1, n, self.hid), hs)?;
        let coarse_t = Array3::from_shape_vec((1, n, self.hid), coarse)?;
        let spk = Array2::from_shape_vec(
            (1, self.vec_dim),
            self.spk_vecs[vi * self.vec_dim..(vi + 1) * self.vec_dim].to_vec(),
        )?;
        let mask = Array2::from_elem((1, n), true);

        let ht = Tensor::from_array(hidden_t)?;
        let ct = Tensor::from_array(coarse_t)?;
        let st = Tensor::from_array(spk)?;
        let mt = Tensor::from_array(mask)?;
        if dbg {
            println!(
                "[fine] h {:?} c {:?} s {:?} m {:?}",
                ht.dtype(),
                ct.dtype(),
                st.dtype(),
                mt.dtype()
            );
        }
        let fo = self.fine.run(ort::inputs![
            "hidden_states" => ht,
            "coarse_embeddings" => ct,
            "speaker_embedding" => st,
            "valid_mask" => mt
        ])?;
        let fl = fo[0].try_extract_array::<f32>()?;
        let bins_n = fl.shape()[2];
        let mut bits: Vec<f32> = Vec::with_capacity(n * bins_n);
        for i in 0..n {
            for k in 0..bins_n {
                bits.push(if fl[[0, i, k]] > 0.0 { 1.0 } else { -1.0 });
            }
        }
        let bits_t = Array2::from_shape_vec((n, bins_n), bits)?;
        drop(fo);

        let bt = Tensor::from_array(bits_t)?;
        if dbg {
            println!("[codec] bits {:?} n={} k={}", bt.dtype(), n, bins_n);
        }
        let co = self.codec.run(ort::inputs!["bits" => bt])?;
        let mag: Vec<f32> = co[0].try_extract_array::<f32>()?.iter().cloned().collect();
        let phase: Vec<f32> = co[1].try_extract_array::<f32>()?.iter().cloned().collect();
        drop(co);

        let frames = self.istft.forward(&mag, &phase, n);
        let audio_secs = frames.len() as f32 / SAMPLE_RATE as f32;

        if dbg {
            eprintln!(
                "[hojo] lm.run={}ms  lm.run+抽取={}ms  tokens={}",
                LM_RUN_US.load(std::sync::atomic::Ordering::Relaxed) / 1000,
                LM_ALL_US.load(std::sync::atomic::Ordering::Relaxed) / 1000,
                generated.len()
            );
        }

        Ok((
            frames,
            Stats {
                load_ms: self.load_ms,
                prefill_ms,
                decode_ms,
                tokens: generated.len(),
                audio_secs,
                synth_ms: t_all.elapsed().as_millis(),
            },
        ))
    }
}
