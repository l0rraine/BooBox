/**
 * ZONOS3-Mini WebGPU 引擎（public/web-engine/*）的加载与合成入口。
 *
 * 引擎是官方 `servers/web` 的预构建产物，跑在独立 Worker 里；模型文件由 Rust 侧的
 * 本机回环 HTTP 服务提供（`zonos_server` 命令返回 base URL）。`engine.init` 只执行一次，
 * 之后所有批次都走同一个 `localFetch('/v2/generate')`。
 */
import { ZonosLeveler, zonosPace } from "./zonosAudio";
import { invoke } from "@tauri-apps/api/core";
import { mergePhonemeGroups } from "./pinyinIpa";
import type { ZonosParams } from "./types";
import {
  applyZonosSpeed,
  applyZonosVoice,
  type ZonosVoicePrompt,
  buildZonosRequest,
  encodeWavDataUrl,
  float32FromPcm,
  friendlyZonosError,
  mergeZonosParams,
  normalizeZonosText,
  zonosNarration,
  type ZonosPauses,
  ZONOS_DEFAULT_VOICE,
} from "./zonosCore";

export const ZONOS_STATE_EVENT = "boobox-zonos-state";

export interface ZonosEngineState {
  phase: "loading" | "ready" | "error";
  loaded?: number;
  total?: number;
  fetched?: number;
  models?: string[];
  message?: string;
}

interface EngineProgress {
  models: string[];
  loaded: number;
  total: number;
  fetched: number;
}

interface ZonosEngineModule {
  pauses?: ZonosPauses;
  engine: {
    init(progress: (p: EngineProgress) => void, opts?: { base?: string; cache?: boolean }): Promise<void>;
    onFatal(cb: (message: string) => void): void;
    onEncoderProgress(cb: (p: EngineProgress) => void): void;
  };
  localFetch: typeof fetch;
  dispose(error: Error): void;
}

let loading: Promise<ZonosEngineModule> | null = null;
let ready = false;
let activeEngine: ZonosEngineModule | null = null;

function emitState(state: ZonosEngineState) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ZonosEngineState>(ZONOS_STATE_EVENT, { detail: state }));
}

/** 主线程是否有 WebGPU（引擎 init 与 Worker 都需要）。 */
export function zonosWebGpuAvailable(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { gpu?: unknown };
  return "gpu" in nav && !!nav.gpu;
}

export function zonosEngineReady(): boolean {
  return ready;
}

export async function checkZonosGpu(): Promise<boolean> {
  if (!zonosWebGpuAvailable()) return false;
  const gpu = (navigator as Navigator & { gpu: { requestAdapter(): Promise<unknown> } }).gpu;
  try {
    return !!(await gpu.requestAdapter());
  } catch {
    return false;
  }
}

function engineModuleUrl(): string {
  return new URL("/web-engine/engine.js", location.href).href;
}

async function resolveBase(): Promise<string> {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    const base = await invoke<string>("zonos_server");
    if (!base) throw new Error("无法启动 ZONOS3-Mini 本地模型服务");
    return base.endsWith("/") ? base : `${base}/`;
  }
  // 浏览器预览（没有 Tauri 后端）时回退同源 /models/
  return new URL("/models/", location.href).href;
}

async function loadEngine(cache: boolean): Promise<ZonosEngineModule> {
  if (loading) return loading;
  const task = (async () => {
    if (!(await checkZonosGpu())) {
      throw new Error("当前浏览器不支持 WebGPU");
    }
    emitState({ phase: "loading", loaded: 0, total: 0 });
    const base = await resolveBase();
    const { createEngine } = await import(/* @vite-ignore */ engineModuleUrl()) as {
      createEngine(): ZonosEngineModule;
    };
    const mod = createEngine();
    activeEngine = mod;
    mod.engine.onFatal((message) => {
      if (activeEngine !== mod) return;
      activeEngine = null;
      ready = false;
      loading = null;
      mod.dispose(new Error(message));
      emitState({ phase: "error", message: friendlyZonosError(message) });
    });
    try {
      await mod.engine.init(
        (p) => emitState({
          phase: "loading",
          loaded: p.loaded,
          total: p.total,
          fetched: p.fetched,
          models: p.models,
        }),
        { base, cache },
      );
    } catch (e) {
      activeEngine = null;
      mod.dispose(new Error(friendlyZonosError(e)));
      throw new Error(friendlyZonosError(e));
    }
    // 各模型的停顿标记和时长可能不同，旧模型回退到普通标点。
    try {
      const response = await mod.localFetch("/v2/capabilities");
      const pauses = response.ok && (await response.json()).pause_tokens;
      if (Array.isArray(pauses?.seconds) && Array.isArray(pauses.markers)) mod.pauses = pauses;
    } catch {
      if (activeEngine !== mod) throw new Error("ZONOS3 引擎已关闭");
    }
    ready = true;
    emitState({ phase: "ready" });
    return mod;
  })().catch((e) => {
    loading = null;
    ready = false;
    emitState({ phase: "error", message: friendlyZonosError(e) });
    throw e;
  });
  loading = task;
  return task;
}

export type PcmSink = (samples: Float32Array, rate: number) => void;

export interface ZonosSynthConfig {
  onPcm?: PcmSink;
  voice?: string;
  speed?: number;
  zonos?: Partial<ZonosParams> | null;
}

export interface ZonosSynthOut {
  dataUrl: string;
  provider: string;
  chars: number;
  synthMs: number;
  audioMs: number;
  firstMs: number;
  pace: number;
}

/** 用 WebGPU 引擎合成一段文字，返回 44.1kHz 16bit 单声道 WAV data URL。 */
export async function zonosSynth(
  text: string,
  cfg: ZonosSynthConfig,
  valid?: () => boolean,
  signal?: AbortSignal,
): Promise<ZonosSynthOut> {
  const start = Date.now();
  const params = mergeZonosParams(cfg.zonos);
  let mod: ZonosEngineModule;
  try {
    mod = await loadEngine(!!params.cache);
  } catch (e) {
    throw new Error(friendlyZonosError(e));
  }
  if (signal?.aborted) throw new DOMException("已取消朗读", "AbortError");
  if (valid && !valid()) throw new Error("已取消朗读");

  const voice = cfg.voice || ZONOS_DEFAULT_VOICE;
  const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  // 浏览器版引擎不认阿拉伯数字与符号，先用项目里的中文 TN 转成口语读法（失败时保留原文）。
  const normalized = await normalizeZonosText(text, hasTauri ? (cmd, args) => invoke(cmd, args) : undefined);
  if (signal?.aborted) throw new DOMException("已取消朗读", "AbortError");
  if (valid && !valid()) throw new Error("已取消朗读");
  const body = buildZonosRequest(zonosNarration(mergePhonemeGroups(normalized), mod.pauses), voice, params);
  if (voice !== "meilin" && voice !== "haoran" && "__TAURI_INTERNALS__" in window) {
    const prompt = await invoke<ZonosVoicePrompt | null>("zonos_voice_prompt", { voice });
    if (prompt) applyZonosVoice(body, prompt);
  }
  let res: Response;
  try {
    res = await mod.localFetch("/v2/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw new DOMException("已取消朗读", "AbortError");
    throw new Error(friendlyZonosError(e));
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { detail?: unknown };
      if (typeof data?.detail === "string") detail = data.detail;
      else if (data?.detail) detail = JSON.stringify(data.detail);
    } catch {
      /* 保留 HTTP 状态 */
    }
    throw new Error(`ZONOS3 合成失败：${detail}`);
  }
  const rate = Number(res.headers.get("x-audio-sample-rate") || 44100) || 44100;
  let firstMs: number | undefined;
  const chunks: Float32Array[] = [];
  let length = 0;
  const leveler = new ZonosLeveler(rate, chunk => {
    firstMs ??= Date.now() - start;
    chunks.push(chunk);
    length += chunk.length;
    if (params.stream) cfg.onPcm?.(chunk, rate);
  });
  if (params.stream && res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      leveler.push(new Float32Array(value.buffer, value.byteOffset, value.byteLength / 4));
    }
  } else {
    leveler.push(float32FromPcm(await res.arrayBuffer()));
  }
  leveler.flush();
  const pace = zonosPace(normalized, length / rate, params.conditionValues.speakingRate);
  // 给播放设备留出排空时间，已有尾静音时不重复叠加。
  if (length) leveler.padTail();
  let samples: Float32Array = new Float32Array(length || Math.round(rate * 0.2));
  let offset = 0;
  for (const chunk of chunks) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }
  samples = applyZonosSpeed(samples, cfg.speed ?? 1);
  const audioMs = Math.round((samples.length * 1000) / rate);
  const synthMs = Math.max(0, Date.now() - start);
  return {
    dataUrl: encodeWavDataUrl(samples, rate),
    provider: "zonos3",
    chars: Array.from(text).length,
    synthMs,
    audioMs,
    firstMs: firstMs ?? synthMs,
    pace,
  };
}

/** 删除模型或关闭缓存后清掉引擎写入的 Cache Storage（约 0.9GB）。 */
export async function clearZonosCache(): Promise<void> {
  try {
    if (typeof caches === "undefined") return;
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith("zonos3-web-models-") || k.startsWith("zonos3-models-"))
        .map((k) => caches.delete(k)),
    );
  } catch {
    /* 某些 WebView 没有 Cache Storage */
  }
}
