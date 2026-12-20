//! 最小 ISTFT：mag/phase -> 波形，hann 窗 + overlap-add + 窗包络归一化。

use realfft::num_complex::Complex;
use realfft::RealFftPlanner;
use std::sync::Arc;

pub struct Istft {
    n_fft: usize,
    hop: usize,
    win: Vec<f32>,
    fft: Arc<dyn realfft::ComplexToReal<f32>>,
}

fn hann_periodic(n: usize) -> Vec<f32> {
    // np.hanning(n + 1)[:-1]
    (0..n)
        .map(|i| {
            let x = 2.0 * std::f32::consts::PI * (i as f32) / (n as f32);
            0.5 - 0.5 * x.cos()
        })
        .collect()
}

impl Istft {
    pub fn new(n_fft: usize, hop: usize) -> Self {
        let mut planner = RealFftPlanner::<f32>::new();
        let fft = planner.plan_fft_inverse(n_fft);
        Self { n_fft, hop, win: hann_periodic(n_fft), fft }
    }

    pub fn hop(&self) -> usize {
        self.hop
    }

    /// spec: (freq_bins, frames) 复数谱；返回 1 维波形
    pub fn forward(&self, mag: &[f32], phase: &[f32], frames: usize) -> Vec<f32> {
        let bins = self.n_fft / 2 + 1;
        let pad = (self.n_fft - self.hop) / 2;
        let total = (frames - 1) * self.hop + self.n_fft;

        let mut acc = vec![0f32; total];
        let mut env = vec![0f32; total];

        let mut spec = self.fft.make_input_vec();
        let mut out = self.fft.make_output_vec();

        // 窗包络只算一次
        for t in 0..frames {
            let start = t * self.hop;
            for k in 0..self.n_fft {
                env[start + k] += self.win[k] * self.win[k];
            }
        }

        for t in 0..frames {
            for k in 0..bins {
                let m = mag[k * frames + t].max(1e-12).min(1e2);
                let p = phase[k * frames + t];
                spec[k] = Complex::new(m * p.cos(), m * p.sin());
            }
            // 与 numpy.irfft 一致：DC 与 Nyquist 的虚部被忽略
            spec[0] = Complex::new(spec[0].re, 0.0);
            spec[bins - 1] = Complex::new(spec[bins - 1].re, 0.0);
            self.fft.process(&mut spec, &mut out).expect("istft");
            let inv = 1.0 / self.n_fft as f32;
            let start = t * self.hop;
            for k in 0..self.n_fft {
                acc[start + k] += out[k] * inv * self.win[k];
            }
        }

        let len = total - 2 * pad;
        let mut wav = vec![0f32; len];
        for i in 0..len {
            let e = env[i + pad];
            wav[i] = if e > 1e-11 { acc[i + pad] / e } else { 0.0 };
        }
        wav
    }
}
