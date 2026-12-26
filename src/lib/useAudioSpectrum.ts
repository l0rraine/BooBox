import { useEffect, useState, type RefObject } from "react";
import type { PlayerState } from "./tts";

/** 频谱频段数量（fftSize=256 → 128 个频点） */
export const SPECTRUM_BARS = 6;
const BANDS: [number, number][] = [
  [2, 6], [6, 12], [12, 22], [22, 36], [36, 56], [56, 84],
];

const CX = 36;
const CY = 36;
/** 声波曲线基准半径与径向起伏（适配 72×72 悬浮球，振幅足够肉眼可见） */
const WAVE_BASE_R = 30;
const WAVE_AMPLITUDE = 6;
const WAVE_LEVEL_GAIN = 2.2;

type Rig = { ctx: AudioContext; analyser: AnalyserNode; data: Uint8Array<ArrayBuffer> };
/** 每个 HTMLAudioElement 的旁路取样链复用一次 */
const rigs = new WeakMap<HTMLAudioElement, Rig>();

function ensureRig(audio: HTMLAudioElement): Rig | null {
  try {
    const hit = rigs.get(audio);
    if (hit) return hit;
    // captureStream 只复制一份音频流供分析，不改变 <audio> 原本的发声链路；
    // 若改用 createMediaElementSource + destination，Android WebView 会让输出音量变轻。
    const capture = (audio as HTMLAudioElement & { captureStream?: () => MediaStream }).captureStream;
    if (typeof capture !== "function") return null;
    const stream = capture.call(audio);
    if (!stream) return null;
    const Ctor = window.AudioContext ?? (window as unknown as {
      webkitAudioContext?: typeof AudioContext;
    }).webkitAudioContext;
    if (!Ctor) return null;
    const ctx = new Ctor();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.72;
    // 只接 analyser，不接 destination：原音频直接播放，音量与未接频谱时完全一致
    source.connect(analyser);
    const rig: Rig = { ctx, analyser, data: new Uint8Array(analyser.frequencyBinCount) };
    rigs.set(audio, rig);
    return rig;
  } catch {
    return null;
  }
}

/**
 * 由 6 个频段幅值生成闭合平滑曲线（左右镜像对称，共 12 个采样点）。
 * 用二次贝塞尔穿过相邻点中点，避免折线尖角。
 */
export function buildWavePath(levels: number[], baseR = WAVE_BASE_R, amplitude = WAVE_AMPLITUDE): string {
  const values = Array.from({ length: SPECTRUM_BARS }, (_, i) => Math.max(0, Math.min(1, levels[i] ?? 0)));
  // 交错排布并左右镜像，让相邻采样点幅值有明显落差，曲线呈可见波浪而非近圆
  const spread = [values[0], values[2], values[4], values[1], values[3], values[5]];
  const ring = [...spread, ...spread.slice().reverse()];
  const points = ring.map((level, i) => {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / ring.length;
    const r = baseR + (level - 0.2) * amplitude;
    return [CX + r * Math.cos(angle), CY + r * Math.sin(angle)] as const;
  });
  const midpoint = (a: readonly [number, number], b: readonly [number, number]) =>
    [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as const;
  const first = midpoint(points[points.length - 1], points[0]);
  let d = `M ${first[0].toFixed(2)} ${first[1].toFixed(2)}`;
  for (let i = 0; i < points.length; i++) {
    const next = midpoint(points[i], points[(i + 1) % points.length]);
    d += ` Q ${points[i][0].toFixed(2)} ${points[i][1].toFixed(2)} ${next[0].toFixed(2)} ${next[1].toFixed(2)}`;
  }
  return d + " Z";
}

/**
 * 真实音频频谱驱动：直接写 SVG path 的 d 属性，不进 React state。
 * 系统 TTS（audio === null）、AudioContext 不可用或旁路取样失败时不渲染声波曲线。
 */
export function useAudioSpectrum(
  audio: HTMLAudioElement | null,
  phase: PlayerState,
  waveRef: RefObject<SVGPathElement | null>,
): boolean {
  const [enabled, setEnabled] = useState(Boolean(audio));

  useEffect(() => {
    if (!audio) { setEnabled(false); return; }
    let raf = 0;
    let last = 0;
    let retry = 0;
    const levels = new Array<number>(SPECTRUM_BARS).fill(0);
    const flat = buildWavePath(levels);
    const paint = (d: string) => waveRef.current?.setAttribute("d", d);
    let rig = ensureRig(audio);
    const resume = () => {
      if (rig?.ctx.state === "suspended") void rig.ctx.resume().catch(() => {});
    };
    const start = (active: Rig) => {
      const tick = (now: number) => {
        raf = requestAnimationFrame(tick);
        if (now - last < 33) return; // ~30fps
        last = now;
        if (phase !== "playing" || document.hidden || active.ctx.state !== "running") {
          paint(flat);
          return;
        }
        active.analyser.getByteFrequencyData(active.data);
        for (let i = 0; i < SPECTRUM_BARS; i++) {
          const [from, to] = BANDS[i];
          let sum = 0;
          for (let j = from; j < to; j++) sum += active.data[j];
        levels[i] = Math.max(0, Math.min(1, (sum / (to - from) / 255) * WAVE_LEVEL_GAIN));
        }
        paint(buildWavePath(levels));
      };
      resume();
      document.addEventListener("visibilitychange", resume);
      window.addEventListener("focus", resume);
      raf = requestAnimationFrame(tick);
    };
    if (!rig) {
      setEnabled(false);
      // captureStream 在音频元素尚未就绪时可能抛错，短间隔重试直到成功
      retry = window.setInterval(() => {
        const next = ensureRig(audio);
        if (!next) return;
        window.clearInterval(retry);
        retry = 0;
        rig = next;
        setEnabled(true);
        start(next);
      }, 500);
    } else {
      setEnabled(true);
      start(rig);
    }
    return () => {
      cancelAnimationFrame(raf);
      if (retry) window.clearInterval(retry);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      paint(flat);
    };
  }, [audio, phase, waveRef]);

  return enabled;
}
