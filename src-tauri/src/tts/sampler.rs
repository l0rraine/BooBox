//! 确定性随机数与带 top-p / 重复惩罚的采样（不依赖第三方 rand，方便交叉编译到移动端）。

use std::collections::HashSet;

pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    #[inline]
    pub fn next_f32(&mut self) -> f32 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        ((z >> 11) as f32) / ((1u64 << 53) as f32)
    }
}

/// logits -> token id。temperature<=0 时退化为贪心（用于可复现对比）。
pub fn sample(
    logits: &mut [f32],
    temperature: f32,
    top_p: f32,
    generated: &HashSet<u32>,
    repetition_penalty: f32,
    rng: &mut Rng,
) -> u32 {
    if repetition_penalty != 1.0 && !generated.is_empty() {
        for &t in generated {
            let i = t as usize;
            if i < logits.len() {
                let v = logits[i];
                logits[i] = if v > 0.0 { v / repetition_penalty } else { v * repetition_penalty };
            }
        }
    }
    if temperature <= 0.0 {
        let mut best = 0usize;
        let mut best_v = f32::NEG_INFINITY;
        for (i, &v) in logits.iter().enumerate() {
            if v > best_v {
                best_v = v;
                best = i;
            }
        }
        return best as u32;
    }

    let max = logits.iter().cloned().fold(f32::NEG_INFINITY, f32::max);
    // 复用一次性 logits，避免每生成一个音频 token 再分配整张概率表。
    let probs = logits;
    for p in probs.iter_mut() {
        *p = ((*p - max) / temperature).exp();
    }
    let sum: f32 = probs.iter().sum();
    for p in probs.iter_mut() {
        *p /= sum;
    }

    if top_p < 1.0 {
        let mut order: Vec<usize> = (0..probs.len()).filter(|&i| probs[i] > 0.0).collect();
        let compare = |&a: &usize, &b: &usize| probs[b].total_cmp(&probs[a]).then(a.cmp(&b));
        // 先排最高的 64 个候选。若累计概率不足，再按需扩大范围。
        let mut keep = 0;
        let mut cum = 0.0;
        while keep < order.len() && cum <= top_p {
            let end = (keep * 2).max(64).min(order.len());
            if end < order.len() {
                order[keep..].select_nth_unstable_by(end - keep, compare);
            }
            order[keep..end].sort_unstable_by(compare);
            while keep < end && cum <= top_p {
                cum += probs[order[keep]];
                keep += 1;
            }
        }
        if keep > 0 && keep < order.len() {
            // 保持按原始 token 顺序抽样，固定种子时结果稳定。
            order[..keep].sort_unstable();
            let sum: f32 = order[..keep].iter().map(|&i| probs[i]).sum();
            let u = rng.next_f32();
            let mut mass = 0.0;
            for &i in &order[..keep] {
                mass += probs[i] / sum;
                if u <= mass { return i as u32; }
            }
            return order[keep - 1] as u32;
        }
    }

    let u = rng.next_f32();
    let mut cum = 0.0f32;
    for (i, &p) in probs.iter().enumerate() {
        cum += p;
        if u <= cum {
            return i as u32;
        }
    }
    (probs.len() - 1) as u32
}
