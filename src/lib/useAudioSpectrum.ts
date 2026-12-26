import { useEffect, useState, type RefObject } from "react";
import type { PlayerState } from "./tts";

/** 频谱柱数量与频段（fftSize=256 → 128 个频点） */
export const SPECTRUM_BARS = 6;
const BANDS: [number, number][] = [
  [2, 6], [6, 12], [12, 22], [22, 36], [36, 56], [56, 84],
];
const LEVEL_GAIN = 1.2;

type Rig = { ctx: AudioContext; analyser: AnalyserNode; data: Uint8Array<ArrayBuffer> };
/** 每个 HTMLAudioElement 的旁路取样链复用一次 */
const rigs = new WeakMap<HTMLAudioElement, Rig>();

function ensureRig(audio: HTMLAudioElement): Rig | null {
  try {
    const hit = rigs.get(audio);
    if (hit) return hit;
    const Ctor = window.AudioContext ?? (window as unknown as {
      webkitAudioContext?: typeof AudioContext;
    }).webkitAudioContext;
    if (!Ctor) return null;
    const ctx = new Ctor();
    const source = ctx.createMediaElementSource(audio);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.72;
    // Android WebView 上 captureStream 会间歇性静音；改用稳定的 MediaElementSource，
    // 并以 GainNode 补偿 Web Audio 输出相对直接播放偏轻的音量。
    const gain = ctx.createGain();
    gain.gain.value = 1.35;
    source.connect(analyser);
    analyser.connect(gain);
    gain.connect(ctx.destination);
    const rig: Rig = { ctx, analyser, data: new Uint8Array(analyser.frequencyBinCount) };
    (window as unknown as { __bbRigDebug?: Rig }).__bbRigDebug = rig;
    rigs.set(audio, rig);
    return rig;
  } catch {
    return null;
  }
}

/**
 * 真实音频频谱驱动：直接改柱子 DOM 的 transform，不进 React state。
 * 系统 TTS（audio === null）或旁路取样失败时不渲染频谱柱。
 */
export function useAudioSpectrum(
  audio: HTMLAudioElement | null,
  phase: PlayerState,
  barsRef: RefObject<(HTMLSpanElement | null)[]>,
): boolean {
  const [enabled, setEnabled] = useState(Boolean(audio));

  useEffect(() => {
    if (!audio) { setEnabled(false); return; }
    let raf = 0;
    let last = 0;
    let retry = 0;
    const paint = (v: number) => {
      for (const el of barsRef.current ?? []) {
        if (el) el.style.transform = `scaleY(${v})`;
      }
    };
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
          paint(0.12);
          return;
        }
        active.analyser.getByteFrequencyData(active.data);
        for (let i = 0; i < SPECTRUM_BARS; i++) {
          const [from, to] = BANDS[i];
          let sum = 0;
          for (let j = from; j < to; j++) sum += active.data[j];
          const level = Math.max(0.12, Math.min(1, (sum / (to - from) / 255) * LEVEL_GAIN));
          const el = barsRef.current?.[i];
          if (el) el.style.transform = `scaleY(${level})`;
        }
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
      paint(0.12);
    };
  }, [audio, phase, barsRef]);

  return enabled;
}
