/**
 * 朗读频谱的离线分析：
 * 后端合成的朗读片段固定是 24kHz 单声道 16bit PCM WAV（data URL）。
 * 直接解析 WAV 的 PCM，按 30fps 预计算每帧的 6 个频段强度与 RMS 响度，
 * 播放时由原生 <audio>.currentTime 取帧驱动柱子 —— 完全不动 Web Audio 输出链路。
 */

export const SPECTRUM_BARS = 6;
export const ENVELOPE_FPS = 30;
/** 6 个语音频段（Hz）：TTS 人声能量集中在 1.8kHz 以下，等宽频段能避免高柱长期空着 */
const BANDS_HZ: [number, number][] = [
  [80, 200],
  [200, 350],
  [350, 520],
  [520, 760],
  [760, 1060],
  [1060, 1500],
];
const FFT_SIZE = 1024;
const FLOOR = 0.12;
/** 归一化后的频段能量到柱高的增益（经真机 PCM 实测校准） */
const BAND_GAIN = 6;

export type WavPcm = {
  sampleRate: number;
  /** 归一化到 [-1, 1] 的单声道样本 */
  samples: Float32Array;
};

export type Envelope = {
  fps: number;
  duration: number;
  /** 每帧 6 根柱子的高度（0.12–1） */
  levels: Float32Array[];
  /** 每帧 RMS 响度（dBFS） */
  rmsDb: Float32Array;
  /** 整段平均 / 峰值 RMS（dBFS） */
  meanDb: number;
  peakDb: number;
};

/** 解码原生 onAudioAvailable 传来的 16bit 小端单声道 PCM base64 */
export function decodePcm16Base64(base64: string): Float32Array {
  const binary = atob(base64);
  const count = binary.length >> 1;
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    let v = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8);
    if (v & 0x8000) v -= 0x10000;
    samples[i] = v / 32768;
  }
  return samples;
}

/** 按原生 <audio>.currentTime 取当前帧柱高；越界时间钳制到首/尾帧。 */
export function levelsAtTime(envelope: Envelope, seconds: number): Float32Array | null {
  if (envelope.levels.length === 0) return null;
  const raw = Number.isFinite(seconds) ? Math.floor(seconds * envelope.fps) : 0;
  const index = Math.min(envelope.levels.length - 1, Math.max(0, raw));
  return envelope.levels[index] ?? null;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

export function parseWavDataUrl(dataUrl: string): WavPcm | null {
  try {
    const marker = dataUrl.indexOf(";base64,");
    if (!dataUrl.startsWith("data:audio/wav") || marker < 0) return null;
    const base64 = dataUrl.slice(marker + ";base64,".length);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 44 || readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 4) !== "WAVE") return null;

    let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null;
    let dataOffset = -1;
    let dataLength = 0;
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const id = readAscii(bytes, offset, 4);
      const size = view.getUint32(offset + 4, true);
      const body = offset + 8;
      if (id === "fmt " && body + 16 <= bytes.length) {
        fmt = {
          format: view.getUint16(body, true),
          channels: view.getUint16(body + 2, true),
          sampleRate: view.getUint32(body + 4, true),
          bits: view.getUint16(body + 14, true),
        };
      } else if (id === "data") {
        dataOffset = body;
        dataLength = Math.min(size, bytes.length - body);
        break;
      }
      offset = body + size + (size & 1);
    }
    // 只支持后端实际生成的 PCM 16bit 单声道
    if (!fmt || fmt.format !== 1 || fmt.channels !== 1 || fmt.bits !== 16 || fmt.sampleRate < 8000 || dataOffset < 0 || dataLength < 2) {
      return null;
    }
    const count = Math.floor(dataLength / 2);
    const samples = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      samples[i] = view.getInt16(dataOffset + i * 2, true) / 32768;
    }
    return { sampleRate: fmt.sampleRate, samples };
  } catch {
    return null;
  }
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let j = 0; j < half; j++) {
        const a = i + j;
        const b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        const ur = re[a];
        const ui = im[a];
        re[a] = ur + xr;
        im[a] = ui + xi;
        re[b] = ur - xr;
        im[b] = ui - xi;
        const next = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = next;
      }
    }
  }
}

/** 按帧计算每段柱高与 RMS 响度。纯函数、不访问 DOM/AudioContext。 */
export function computeEnvelope(samples: Float32Array, sampleRate: number, fps = ENVELOPE_FPS): Envelope {
  const hop = Math.max(1, Math.round(sampleRate / fps));
  const frameCount = Math.max(1, Math.ceil(samples.length / hop));
  const window = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));
  const binHz = sampleRate / FFT_SIZE;
  const bandBins = BANDS_HZ.map(([lo, hi]) => {
    const from = Math.max(1, Math.ceil(lo / binHz));
    const to = Math.min(FFT_SIZE / 2, Math.floor(hi / binHz));
    return [from, Math.max(from, to)] as const;
  });
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const levels: Float32Array[] = [];
  const rmsDb = new Float32Array(frameCount);
  let sumDb = 0;
  let peakDb = -Infinity;

  for (let frame = 0; frame < frameCount; frame++) {
    const start = frame * hop;
    const count = Math.min(hop, samples.length - start);
    let energy = 0;
    let peak = 0;
    for (let i = 0; i < count; i++) {
      const s = samples[start + i];
      energy += s * s;
      if (s > peak) peak = s; else if (-s > peak) peak = -s;
    }
    const rms = count > 0 ? Math.sqrt(energy / count) : 0;
    const db = 20 * Math.log10(Math.max(rms, 1e-6));
    rmsDb[frame] = db;
    sumDb += db;
    if (rms > peakDb) peakDb = rms;

    re.fill(0);
    im.fill(0);
    for (let i = 0; i < FFT_SIZE; i++) {
      const idx = start + i;
      if (idx < samples.length) re[i] = samples[idx] * window[i];
    }
    fft(re, im);
    const bar = new Float32Array(SPECTRUM_BARS);
    for (let b = 0; b < SPECTRUM_BARS; b++) {
      const [from, to] = bandBins[b];
      let power = 0;
      for (let k = from; k < to; k++) power += re[k] * re[k] + im[k] * im[k];
      // 频段内 RMS 能量，比逐 bin 平均更能保留单音/谐波的起伏
      const amp = Math.sqrt(power / Math.max(1, to - from)) * (4 / FFT_SIZE);
      // 压缩动态范围，让轻声和较弱的高频也能带动动画。
      bar[b] = FLOOR + (1 - FLOOR) * Math.min(1, Math.sqrt(amp * BAND_GAIN));
    }
    levels.push(bar);
  }
  return {
    fps,
    duration: samples.length / sampleRate,
    levels,
    rmsDb,
    meanDb: sumDb / frameCount,
    peakDb: 20 * Math.log10(Math.max(peakDb, 1e-6)),
  };
}

const cache = new Map<string, Envelope | null>();
const CACHE_LIMIT = 6;

/** 解析 WAV data URL 并计算包络；同一片段重复播放时复用缓存。 */
export function analyzeWavDataUrl(dataUrl: string, fps = ENVELOPE_FPS): Envelope | null {
  if (cache.has(dataUrl)) return cache.get(dataUrl) ?? null;
  const pcm = parseWavDataUrl(dataUrl);
  const envelope = pcm ? computeEnvelope(pcm.samples, pcm.sampleRate, fps) : null;
  cache.set(dataUrl, envelope);
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return envelope;
}
