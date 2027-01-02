//! 百度 LAC v2.0.0 轻量版。BiGRU 由 ONNX Runtime 执行，CRF 在 CPU 上解码。
//! 模型转换说明见 docs/tts-reading-policy.md。词边界只用于选音。
use anyhow::{anyhow, ensure, Result};
use ort::{session::Session, value::Tensor};
use serde::Serialize;
use std::collections::HashMap;

const N: usize = 49;
const TRANSITIONS: &[u8; (N + 2) * N * 4] = include_bytes!("crf.bin");

#[derive(Debug, Serialize)]
pub(super) struct Word {
    start: usize,
    end: usize,
    pos: &'static str,
}

pub(super) struct Segmenter {
    session: Session,
    ids: HashMap<char, i64>,
    tags: [&'static str; N],
    crf: Vec<f32>,
}

fn pairs(data: &'static str) -> impl Iterator<Item = (&'static str, &'static str)> {
    data.lines().filter_map(|line| line.split_once('\t'))
}

impl Segmenter {
    pub(super) fn load() -> Result<Self> {
        let session = Session::builder()?
            .with_intra_threads(1)
            .map_err(|e| anyhow!("{e}"))?
            .with_intra_op_spinning(false)
            .map_err(|e| anyhow!("{e}"))?
            .commit_from_memory(include_bytes!("model.onnx"))?;
        let mut ids = HashMap::new();
        for (id, word) in pairs(include_str!("word.dic")) {
            if let Ok(ch) = word.parse::<char>() {
                ids.insert(ch, id.parse()?);
            }
        }
        let mut normalized = ids.clone();
        for (a, b) in pairs(include_str!("q2b.dic")) {
            if let (Ok(ch), Ok(dest)) = (a.parse::<char>(), b.parse::<char>()) {
                normalized.insert(ch, ids.get(&dest).copied().unwrap_or(8223));
            }
        }
        let mut tags = [""; N];
        for (id, label) in pairs(include_str!("tag.dic")) {
            tags[id.parse::<usize>()?] = label;
        }
        ensure!(tags.iter().all(|s| !s.is_empty()), "LAC 标签不完整");
        let crf = TRANSITIONS
            .chunks_exact(4)
            .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
            .collect();
        Ok(Self {
            session,
            ids: normalized,
            tags,
            crf,
        })
    }

    pub(super) fn segment(&mut self, text: &str) -> Result<Vec<Word>> {
        let mut words = Vec::new();
        let mut offset = 0;
        for line in text.split_inclusive('\n') {
            let body = line.trim_end_matches(['\r', '\n']);
            let ids: Vec<_> = body
                .chars()
                .map(|c| self.ids.get(&c).copied().unwrap_or(8223))
                .collect();
            if !ids.is_empty() {
                let len = ids.len();
                let input = Tensor::from_array(([len, 1], ids))?;
                let output = self.session.run(ort::inputs!["ids"=>input])?;
                let (_, scores) = output[0].try_extract_tensor::<f32>()?;
                ensure!(scores.len() == len * N, "LAC 输出维度异常");
                let path = viterbi(scores, &self.crf);
                let mut start = offset;
                for (ch, id) in body.chars().zip(path) {
                    let tag = self.tags[id];
                    let end = start + ch.len_utf16();
                    if start == offset || !tag.ends_with("-I") {
                        words.push(Word {
                            start,
                            end,
                            pos: tag.trim_end_matches("-B"),
                        });
                    } else if let Some(word) = words.last_mut() {
                        word.end = end;
                    }
                    start = end;
                }
            }
            offset += line.encode_utf16().count();
        }
        Ok(words)
    }
}

// 转移矩阵的前两行分别是起点与终点，后续行为上一标签到当前标签的得分。
fn viterbi(scores: &[f32], crf: &[f32]) -> Vec<usize> {
    let mut rows = scores.chunks_exact(N);
    let Some(first) = rows.next() else {
        return Vec::new();
    };
    let mut best: [f32; N] = std::array::from_fn(|i| first[i] + crf[i]);
    let mut back = Vec::with_capacity(rows.len());
    for row in rows {
        let mut next = [f32::NEG_INFINITY; N];
        let mut from = [0u8; N];
        for (prev, &score) in best.iter().enumerate() {
            let transitions = &crf[(prev + 2) * N..][..N];
            for i in 0..N {
                let s = score + transitions[i];
                if s > next[i] {
                    next[i] = s;
                    from[i] = prev as u8;
                }
            }
        }
        for i in 0..N {
            best[i] = next[i] + row[i];
        }
        back.push(from);
    }
    let mut path = vec![0; back.len() + 1];
    let mut last = 0;
    for i in 1..N {
        if best[i] + crf[N + i] > best[last] + crf[N + last] {
            last = i;
        }
    }
    path[back.len()] = last;
    for i in (0..back.len()).rev() {
        path[i] = back[i][path[i + 1]] as usize;
    }
    path
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn crf_uses_end_scores_and_backtracks() {
        let mut tr = vec![0.; (N + 2) * N];
        tr[2] = 2.;
        tr[(2 + 2) * N + 3] = 5.;
        tr[N + 3] = 4.;
        let mut scores = vec![0.; 2 * N];
        scores[N + 1] = 7.;
        assert_eq!(viterbi(&scores, &tr), [2, 3]);
    }

    #[test]
    #[ignore = "requires ORT_DYLIB"]
    fn embedded_lac() {
        super::super::super::ensure_ort().unwrap();
        let mut lac = Segmenter::load().unwrap();
        let words = lac.segment("😀\r\n追着落叶跑\n两只小鸟").unwrap();
        assert!(
            words.iter().any(|w| (w.start, w.end, w.pos) == (5, 6, "u")),
            "{words:?}"
        );
        assert!(
            words
                .iter()
                .any(|w| (w.start, w.end, w.pos) == (10, 12, "m")),
            "{words:?}"
        );
        assert_eq!(words.last().unwrap().end, 14);
    }
}
