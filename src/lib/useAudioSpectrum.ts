import { useEffect, useRef, useState, type RefObject } from "react";
import type { PlayerState } from "./tts";
import { subscribeSystemTtsAudio } from "./systemTts";
import {
  analyzeWavDataUrl, computeEnvelope, decodePcm16Base64, levelsAtTime, SPECTRUM_BARS, type Envelope,
} from "./wavEnvelope";

export { SPECTRUM_BARS } from "./wavEnvelope";
const FLOOR = 0.12;
/** 系统 TTS 在本机引擎输出为 24kHz 单声道 16bit PCM，分片长度与实时播放同步 */
const SYSTEM_TTS_SAMPLE_RATE = 24000;
const SYSTEM_TTS_FPS = 30;
const SYSTEM_TTS_HOP = Math.round(SYSTEM_TTS_SAMPLE_RATE / SYSTEM_TTS_FPS);
/** 与离线整段分析保持一致：每帧 1024 样本做 Hann 窗 FFT，步长 800 样本（约 224 样本重叠） */
const SYSTEM_TTS_FFT_SIZE = 1024;
/** 单句系统 TTS 帧队列上限（约 60 秒）；每句独立排队，避免提前合成的后续句子拖慢当前句 */
const MAX_SYSTEM_FRAMES = 1800;

/**
 * 朗读频谱驱动：不创建 AudioContext，也不接管 <audio> 的输出。
 * 直接离线解析当前片段 WAV 的 PCM 得到每帧频段强度，播放时按原生 audio.currentTime
 * 取帧写入柱子 transform。音量路径与加入频谱前完全一致。
 * 系统 TTS（audio === null）时改听原生 TextToSpeech 的 onAudioAvailable PCM 分片，
 * 同样按帧队列实时驱动柱子；拿不到 PCM 时不渲染频谱，绝不影响朗读本身。
 */
export function useAudioSpectrum(
  audio: HTMLAudioElement | null,
  phase: PlayerState,
  barsRef: RefObject<(HTMLSpanElement | null)[]>,
): boolean {
  const [enabled, setEnabled] = useState(Boolean(audio));
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  useEffect(() => {
    if (!audio) return;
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

  // 系统 TTS：没有 <audio>，消费原生 onAudioAvailable 推送的 PCM 实时分片
  useEffect(() => {
    if (audio) return;
    setEnabled(false);
    let raf = 0;
    let nextFrameAt = 0;
    let hasAudio = false;
    /** 按 utteranceId 分开缓存：引擎会提前合成后面的句子，不能混进当前句的播放队列 */
    const queues = new Map<string, Float32Array[]>();
    const residuals = new Map<string, Float32Array>();
    let activeId = "";
    let activeQueue: Float32Array[] | null = null;
    const paintFloor = () => {
      for (const el of barsRef.current ?? []) {
        if (el) el.style.transform = `scaleY(${FLOOR})`;
      }
    };
    const paintLevels = (levels: Float32Array) => {
      for (let i = 0; i < SPECTRUM_BARS; i++) {
        const el = barsRef.current?.[i];
        if (el) el.style.transform = `scaleY(${levels[i] ?? FLOOR})`;
      }
    };
    const reset = () => {
      queues.clear();
      residuals.clear();
      activeId = "";
      activeQueue = null;
      nextFrameAt = 0;
      if (hasAudio) { hasAudio = false; setEnabled(false); }
    };
    const unsubscribe = subscribeSystemTtsAudio((ev) => {
      const current = phaseRef.current;
      if (current === "paused" || current === "idle" || document.hidden) return;
      if (ev.type === "start") {
        // 每句真正开播时切到该句自己的队列，并从第一帧重新计时
        if (activeId && activeId !== ev.id) queues.delete(activeId);
        activeId = ev.id;
        activeQueue = queues.get(ev.id) ?? [];
        queues.set(ev.id, activeQueue);
        nextFrameAt = performance.now();
        return;
      }
      const chunk = decodePcm16Base64(ev.data);
      if (!chunk.length) return;
      // 保留跨分片的剩余样本，按 1024 点窗 + 800 步长取重叠帧，与离线分析完全一致
      const pending = residuals.get(ev.id) ?? new Float32Array(0);
      const merged = new Float32Array(pending.length + chunk.length);
      merged.set(pending);
      merged.set(chunk, pending.length);
      const target = queues.get(ev.id) ?? [];
      queues.set(ev.id, target);
      let offset = 0;
      while (merged.length - offset >= SYSTEM_TTS_FFT_SIZE) {
        const frame = merged.subarray(offset, offset + SYSTEM_TTS_FFT_SIZE);
        target.push(computeEnvelope(frame, SYSTEM_TTS_SAMPLE_RATE, SYSTEM_TTS_FPS).levels[0]);
        offset += SYSTEM_TTS_HOP;
      }
      residuals.set(ev.id, merged.slice(offset));
      if (target.length > MAX_SYSTEM_FRAMES) target.splice(0, target.length - MAX_SYSTEM_FRAMES);
      if (!hasAudio) { hasAudio = true; setEnabled(true); }
    });
    const onVisibility = () => { if (document.hidden) { reset(); paintFloor(); } };
    document.addEventListener("visibilitychange", onVisibility);
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (document.hidden) { reset(); paintFloor(); return; }
      const current = phaseRef.current;
      if (current === "paused" || current === "idle") { reset(); paintFloor(); return; }
      // 缓冲阶段只收集分片；真正开播后按 30fps 的绝对节奏释放，不因 rAF 抖动掉帧
      if (current !== "playing") { paintFloor(); return; }
      if (!activeQueue || activeQueue.length === 0) { nextFrameAt = 0; paintFloor(); return; }
      if (!nextFrameAt) nextFrameAt = now;
      let painted = 0;
      while (activeQueue.length > 0 && now >= nextFrameAt && painted < 3) {
        paintLevels(activeQueue.shift()!);
        nextFrameAt += 1000 / SYSTEM_TTS_FPS;
        painted++;
      }
    };
    raf = requestAnimationFrame(tick);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      cancelAnimationFrame(raf);
    };
  }, [audio, barsRef]);

  return enabled;
}
