import { useEffect, useState, type RefObject } from "react";
import type { PlayerState } from "./tts";

/** 频谱柱数量与频段（fftSize=256 → 128 个频点） */
export const SPECTRUM_BARS = 6;
const BANDS: [number, number][] = [
  [2, 6], [6, 12], [12, 22], [22, 36], [36, 56], [56, 84],
];

type Rig = { ctx: AudioContext; analyser: AnalyserNode; data: Uint8Array<ArrayBuffer> };
/** 每个 HTMLAudioElement 只能 createMediaElementSource 一次，跨组件复用同一条音频输出链 */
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
    // 不断开 source→destination：那是音频输出链路，断开会静音
    source.connect(analyser);
    analyser.connect(ctx.destination);
    const rig: Rig = { ctx, analyser, data: new Uint8Array(analyser.frequencyBinCount) };
    rigs.set(audio, rig);
    return rig;
  } catch {
    return null;
  }
}

/**
 * 真实音频频谱驱动：直接改柱子 DOM 的 transform，不进 React state。
 * 系统 TTS（audio === null）或 AudioContext 不可用时不渲染频谱柱。
 */
export function useAudioSpectrum(
  audio: HTMLAudioElement | null,
  phase: PlayerState,
  barsRef: RefObject<(HTMLSpanElement | null)[]>,
): boolean {
  const [enabled, setEnabled] = useState(Boolean(audio));
  useEffect(() => { setEnabled(Boolean(audio)); }, [audio]);

  useEffect(() => {
    if (!audio) return;
    const rig = ensureRig(audio);
    if (!rig) { setEnabled(false); return; }
    let raf = 0;
    let last = 0;
    const paint = (v: number) => {
      for (const el of barsRef.current ?? []) {
        if (el) el.style.transform = `scaleY(${v})`;
      }
    };
    const resume = () => {
      if (rig.ctx.state === "suspended") void rig.ctx.resume().catch(() => {});
    };
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - last < 33) return; // ~30fps
      last = now;
      if (phase !== "playing" || document.hidden || rig.ctx.state !== "running") {
        paint(0.12);
        return;
      }
      rig.analyser.getByteFrequencyData(rig.data);
      for (let i = 0; i < SPECTRUM_BARS; i++) {
        const [from, to] = BANDS[i];
        let sum = 0;
        for (let j = from; j < to; j++) sum += rig.data[j];
        const level = Math.max(0.12, Math.min(1, (sum / (to - from) / 255) * 1.6));
        const el = barsRef.current?.[i];
        if (el) el.style.transform = `scaleY(${level})`;
      }
    };
    resume();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      paint(0.12);
    };
  }, [audio, phase, barsRef]);

  return enabled;
}
