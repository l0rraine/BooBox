/** 同一套增益包络处理流式首段和整段 WAV，按采样位置分窗，独立于 Worker 的分块。 */
export class ZonosLeveler {
  private frame: Float32Array;
  private used = 0;
  private gain?: number;
  private quiet = 0;

  padTail() {
    const missing = Math.round(this.rate * 0.14) - this.quiet;
    if (missing > 0) this.emit(new Float32Array(missing));
  }

  constructor(private rate: number, private emit: (pcm: Float32Array) => void) {
    this.frame = new Float32Array(Math.max(1, Math.round(rate * 0.32)));
  }

  push(pcm: Float32Array) {
    let offset = 0;
    while (offset < pcm.length) {
      const n = Math.min(this.frame.length - this.used, pcm.length - offset);
      this.frame.set(pcm.subarray(offset, offset + n), this.used);
      offset += n;
      this.used += n;
      if (this.used === this.frame.length) this.flush();
    }
  }

  flush() {
    if (!this.used) return;
    const out = this.frame.slice(0, this.used);
    this.used = 0;
    // 排除静音和底噪，避免长停顿把下一句抬得过响。
    const step = Math.max(1, Math.round(this.rate * 0.02));
    let energy = 0, voiced = 0;
    for (let i = 0; i < out.length; i += step) {
      const end = Math.min(i + step, out.length);
      let sum = 0;
      for (let j = i; j < end; j++) {
        if (!Number.isFinite(out[j])) out[j] = 0;
        sum += out[j] * out[j];
      }
      if (sum > (end - i) * 0.0001) {
        voiced += end - i;
        energy += sum;
      }
    }
    // 有声部分目标约 -22 dBFS。快速压低响声，缓慢抬升轻声，保留句内轻重。
    let target = this.gain ?? 1;
    if (voiced >= step * 2) {
      // 保留一部分原始强弱差异，避免把重读和轻声拉到同一响度。
      target = Math.max(0.25, Math.min(2.5, (0.08 / Math.sqrt(energy / voiced)) ** 0.88));
      // 首窗可能只有一小段轻声，避免直接把起音放大到 2.5 倍。
      this.gain ??= Math.min(1, target);
    }
    let gain = this.gain ?? 1;
    const smoothing = 1 - Math.exp(-1 / (this.rate * (target < gain ? 0.012 : 0.42)));
    for (let i = 0; i < out.length; i++) {
      gain += (target - gain) * smoothing;
      const x = out[i] * gain;
      const a = Math.abs(x);
      this.quiet = a < 0.003 ? this.quiet + 1 : 0;
      out[i] = a <= 0.75 ? x : Math.sign(x) * (0.75 + 0.18 * Math.tanh((a - 0.75) / 0.18));
    }
    if (this.gain !== undefined) this.gain = gain;
    this.emit(out);
  }
}

/** 仅在足够长的中文段落明显偏离目标时做小幅保调变速，不干预短对白、数字和混排。 */
export function zonosPace(text: string, seconds: number, bytesPerSecond: number | null) {
  if (!bytesPerSecond || seconds <= 0 || /[a-z0-9]/i.test(text)) return 1;
  const chars = Array.from(text.replace(/[\s“”‘’「」『』]/gu, ""));
  if (chars.length < 20 || chars.filter(c => /\p{Script=Han}/u.test(c)).length < chars.length * 0.7) return 1;
  const ratio = seconds * bytesPerSecond / (3 * chars.length);
  const deviation = Math.max(0, Math.abs(ratio - 1) - 0.08);
  return 1 + Math.sign(ratio - 1) * Math.min(0.08, deviation * 0.65);
}
