import { useEffect, useRef, useState, type RefObject } from "react";
import type { PlayerState } from "./tts";
import { subscribeSystemTtsAudio } from "./systemTts";
import {
  analyzeWavDataUrl, computeEnvelope, decodePcm16Base64, levelsAtTime, type Envelope,
} from "./wavEnvelope";


const silence = new Float32Array(6);
/** 系统 TTS 在本机引擎输出为 24kHz 单声道 16bit PCM，分片长度与实时播放同步 */
const SYSTEM_TTS_SAMPLE_RATE = 24000;
const SYSTEM_TTS_FPS = 30;
const SYSTEM_TTS_HOP = Math.round(SYSTEM_TTS_SAMPLE_RATE / SYSTEM_TTS_FPS);
/** 与离线整段分析保持一致：每帧 1024 样本做 Hann 窗 FFT，步长 800 样本（约 224 样本重叠） */
const SYSTEM_TTS_FFT_SIZE = 1024;
/** 单句系统 TTS 帧队列上限（约 60 秒）；每句独立排队，避免提前合成的后续句子拖慢当前句 */
const MAX_SYSTEM_FRAMES = 1800;
/** 所有句子合计的采样窗上限（约 120 秒 / 14MB）；只防引擎预合成整章时内存膨胀 */
const MAX_SYSTEM_TOTAL_FRAMES = 3600;
/**
 * 翻页动画结束后再让频谱静默一小段。WebView 在动画落位后还要用百毫秒级补栅格新页，
 * 此时第一帧频谱重绘若与其重叠，真机实测会拉出 50–140ms 长帧；等栅格余量回落后再画。
 */
const TURN_SETTLE_MS = 600;

/**
 * 朗读频谱驱动：不创建 AudioContext，也不接管 <audio> 的输出。
 * 直接离线解析当前片段 WAV 的 PCM 得到每帧频段强度，播放时按原生 audio.currentTime
 * 取帧绘制声波。音量路径与加入频谱前完全一致。
 * 系统 TTS（audio === null）时改听原生 TextToSpeech 的 onAudioAvailable PCM 分片，
 * 同样按帧队列实时驱动柱子；拿不到 PCM 时不渲染频谱，绝不影响朗读本身。
 */
export function useAudioSpectrum(
  audio: HTMLAudioElement | null,
  phase: PlayerState,
  painter: RefObject<((levels: Float32Array) => void) | null>,
  active: boolean,
  isPageTurning: () => boolean,
): boolean {
  const [enabled, setEnabled] = useState(Boolean(audio));
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  useEffect(() => {
    if (!active || !audio) return;
    let raf = 0;
    let last = 0;
    let settleUntil = 0;
    let pending = true;
    let requestedSrc = "";
    let envelope: Envelope | null = null;
    // src 是整段 WAV 的 data URL。只在换段时读取，避免每帧解析并比较长字符串。
    // loadstart 可能晚于 rAF 派发才到达，只有 src 真的变了才让在途结果失效。
    const onLoad = () => {
      if ((audio.getAttribute("src") ?? "") !== requestedSrc) pending = true;
    };
    audio.addEventListener("loadstart", onLoad);
    let worker: Worker | undefined;
    let generation = 0;
    const receive = (result: Envelope | null) => {
      envelope = result;
      setEnabled(result !== null);
      if (!result) painter.current?.(silence);
    };
    const analyze = (src: string) => {
      if (worker) worker.postMessage({ generation: ++generation, src });
      else receive(analyzeWavDataUrl(src));
    };
    try {
      worker = new Worker(new URL("./wavSpectrum.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }) => {
        if (data.generation === generation && !pending) receive(data.envelope);
      };
      worker.onerror = () => {
        worker?.terminate();
        worker = undefined;
        // 旧 WebView / 受限协议不支持模块 Worker：下个 tick 回落到主线程同步分析。
        pending = true;
      };
    } catch { /* 旧 WebView 不支持模块 Worker，沿用本地分析。 */ }
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      // 每帧都检查翻页态，动画最后一帧之后完整静默 TURN_SETTLE_MS 再恢复绘制。
      if (isPageTurning()) { settleUntil = now + TURN_SETTLE_MS; return; }
      if (now < settleUntil || now - last < 33 || phaseRef.current !== "playing" || document.hidden) return;
      last = now;
      if (pending) {
        pending = false;
        envelope = null;
        const src = audio.getAttribute("src") ?? "";
        requestedSrc = src;
        analyze(src);
      }
      if (!envelope || !painter.current) return;
      const levels = levelsAtTime(envelope, audio.currentTime);
      if (!levels) { painter.current?.(silence); return; }
      painter.current?.(levels);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      audio.removeEventListener("loadstart", onLoad);
      worker?.terminate();
      cancelAnimationFrame(raf);
      painter.current?.(silence);
    };
  }, [audio, painter, active, isPageTurning]);

  // 系统 TTS：没有 <audio>，消费原生 onAudioAvailable 推送的 PCM 实时分片
  useEffect(() => {
    if (!active || audio) return;
    setEnabled(false);
    let raf = 0;
    let nextFrameAt = 0;
    let settleUntil = 0;
    let hasAudio = false;
    /** 按 utteranceId 分开缓存：引擎会提前合成后面的句子，不能混进当前句的播放队列 */
    const queues = new Map<string, Float32Array[]>();
    const residuals = new Map<string, Float32Array>();
    let activeId = "";
    let activeQueue: Float32Array[] | null = null;
    const paintFloor = () => painter.current?.(silence);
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
        if (activeId && activeId !== ev.id) {
          queues.delete(activeId);
          residuals.delete(activeId);
        }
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
        // 先保留采样窗，只对实际显示的帧做 FFT。引擎提前推送整句时不会抢占手势处理。
        target.push(merged.subarray(offset, offset + SYSTEM_TTS_FFT_SIZE));
        offset += SYSTEM_TTS_HOP;
      }
      residuals.set(ev.id, merged.slice(offset));
      if (target.length > MAX_SYSTEM_FRAMES) target.splice(0, target.length - MAX_SYSTEM_FRAMES);
      // 引擎可能提前合成后续多句：限制总采样窗，优先裁掉非当前句队列末尾尚未播放的帧。
      let total = 0;
      for (const q of queues.values()) total += q.length;
      if (total > MAX_SYSTEM_TOTAL_FRAMES) {
        let excess = total - MAX_SYSTEM_TOTAL_FRAMES;
        for (const [id, q] of queues) {
          if (id === activeId || !excess) continue;
          const drop = Math.min(q.length, excess);
          q.splice(Math.max(0, q.length - drop), drop);
          excess -= drop;
        }
        if (excess > 0 && activeQueue) {
          activeQueue.splice(Math.max(0, activeQueue.length - excess), excess);
        }
      }
      if (target === activeQueue && !nextFrameAt && target.length) nextFrameAt = performance.now();
      if (!hasAudio) { hasAudio = true; setEnabled(true); }
    });
    const onVisibility = () => { if (document.hidden) { reset(); paintFloor(); } };
    document.addEventListener("visibilitychange", onVisibility);
    let last = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      // 翻页动画及其落位后的补栅格窗口内不绘制，恢复后按播放时钟直接取最新帧。
      if (isPageTurning()) { settleUntil = now + TURN_SETTLE_MS; return; }
      if (now - last < 33) return;
      last = now;
      if (document.hidden) { reset(); paintFloor(); return; }
      const current = phaseRef.current;
      if (current === "paused" || current === "idle") { reset(); paintFloor(); return; }
      if (now < settleUntil || !painter.current) return;
      // 缓冲阶段只收集分片；真正开播后按 30fps 的绝对节奏释放，不因 rAF 抖动掉帧
      if (current !== "playing") { paintFloor(); return; }
      if (!activeQueue || activeQueue.length === 0) { nextFrameAt = 0; paintFloor(); return; }
      if (!nextFrameAt) nextFrameAt = now;
      if (now < nextFrameAt) return;
      // 动画结束后直接取播放时钟对应的帧，不补画已经过去的波形。
      const due = Math.floor((now - nextFrameAt) * SYSTEM_TTS_FPS / 1000) + 1;
      const count = Math.min(activeQueue.length, due);
      const frame = activeQueue[count - 1];
      activeQueue.splice(0, count);
      nextFrameAt += count * 1000 / SYSTEM_TTS_FPS;
      painter.current(computeEnvelope(frame, SYSTEM_TTS_SAMPLE_RATE, SYSTEM_TTS_FPS).levels[0]);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      cancelAnimationFrame(raf);
    };
  }, [audio, painter, active, isPageTurning]);

  return active && enabled;
}
