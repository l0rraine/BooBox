/**
 * ZONOS3-Mini WebGPU 引擎（public/web-engine/*）的加载与合成入口。
 *
 * 引擎是官方 `servers/web` 的预构建产物，跑在独立 Worker 里；模型文件由 Rust 侧的
 * 本机回环 HTTP 服务提供（`zonos_server` 命令返回 base URL）。`engine.init` 只执行一次，
 * 之后所有批次都走同一个 `localFetch('/v2/generate')`。
 */
import { invoke } from "@tauri-apps/api/core";
import type { ZonosParams } from "./types";
import {
  applyZonosSpeed,
  buildZonosRequest,
  encodeWavDataUrl,
  float32FromPcm,
  friendlyZonosError,
  mergeZonosParams,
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
  engine: {
    init(progress: (p: EngineProgress) => void, opts?: { base?: string; cache?: boolean }): Promise<void>;
    onFatal(cb: (message: string) => void): void;
    onEncoderProgress(cb: (p: EngineProgress) => void): void;
  };
  localFetch: typeof fetch;
}

let loading: Promise<ZonosEngineModule> | null = null;
let ready = false;
let fatalHooked = false;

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

/** 仅测试用：重置模块状态。 */
export function resetZonosEngineForTest() {
  loading = null;
  ready = false;
  fatalHooked = false;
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
    if (!zonosWebGpuAvailable()) {
      throw new Error("WebGPU is not available in this browser");
    }
    emitState({ phase: "loading", loaded: 0, total: 0 });
    const base = await resolveBase();
    const mod = (await import(/* @vite-ignore */ engineModuleUrl())) as ZonosEngineModule;
    if (!fatalHooked) {
      fatalHooked = true;
      mod.engine.onFatal?.((message) => {
        emitState({ phase: "error", message: friendlyZonosError(message) });
      });
    }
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
      throw new Error(friendlyZonosError(e));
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

export interface ZonosSynthConfig {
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

  const body = buildZonosRequest(text, cfg.voice || ZONOS_DEFAULT_VOICE, params);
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
  const raw = await res.arrayBuffer();
  const rate = Number(res.headers.get("x-audio-sample-rate") || 44100) || 44100;
  let samples = float32FromPcm(raw);
  if (!samples.length) samples = new Float32Array(Math.round(rate * 0.2));
  samples = applyZonosSpeed(samples, cfg.speed ?? 1);
  const audioMs = Math.round((samples.length * 1000) / rate);
  const synthMs = Math.max(0, Date.now() - start);
  return {
    dataUrl: encodeWavDataUrl(samples, rate),
    provider: "zonos3",
    chars: Array.from(text).length,
    synthMs,
    audioMs,
    firstMs: synthMs,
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
