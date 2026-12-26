import { useEffect, useState, type RefObject } from "react";
import type { PlayerState } from "./tts";
import { analyzeWavDataUrl, levelsAtTime, SPECTRUM_BARS, type Envelope } from "./wavEnvelope";

export { SPECTRUM_BARS } from "./wavEnvelope";
const FLOOR = 0.12;

/**
 * 朗读频谱驱动：不创建 AudioContext，也不接管 <audio> 的输出。
 * 直接离线解析当前片段 WAV 的 PCM 得到每帧频段强度，播放时按原生 audio.currentTime
 * 取帧写入柱子 transform。音量路径与加入频谱前完全一致。
 * 系统 TTS（audio === null）或解析失败时不渲染频谱柱。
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
    let token = 0;
    let cancelled = false;
    let analyzedSrc = "";
    let envelope: Envelope | null = null;
    const paint = (v: number) => {
      for (const el of barsRef.current ?? []) {
        if (el) el.style.transform = `scaleY(${v})`;
      }
    };
    const analyze = (src: string) => {
      if (src === analyzedSrc) return;
      analyzedSrc = src;
      const mine = ++token;
      if (!src.startsWith("data:audio/wav")) {
        envelope = null;
        if (!cancelled && mine === token) setEnabled(false);
        return;
      }
      // 解析放到下一个宏任务，避免阻塞切换片段的播放启动
      window.setTimeout(() => {
        if (cancelled || mine !== token) return;
        const result = analyzeWavDataUrl(src);
        if (cancelled || mine !== token) return;
        envelope = result;
        setEnabled(result !== null);
        if (!result) paint(FLOOR);
      }, 0);
    };
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - last < 33) return; // ~30fps
      last = now;
      const src = audio.src;
      if (src !== analyzedSrc) analyze(src);
      if (phase !== "playing" || document.hidden || !envelope || src !== analyzedSrc) {
        paint(FLOOR);
        return;
      }
      const levels = levelsAtTime(envelope, audio.currentTime);
      if (!levels) { paint(FLOOR); return; }
      for (let i = 0; i < SPECTRUM_BARS; i++) {
        const el = barsRef.current?.[i];
        if (el) el.style.transform = `scaleY(${levels[i] ?? FLOOR})`;
      }
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      paint(FLOOR);
    };
  }, [audio, phase, barsRef]);

  return enabled;
}
