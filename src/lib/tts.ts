import { OpeningStream } from "./zonosPlayback";
import { cueStarts } from "./ttsTiming";
import { readingAdapter } from "./readingAdapters";
import { prepareReading, profile, usesSemantic, readingModeFor, type ReadingMode } from "./readingPolicy";
import { invoke } from "@tauri-apps/api/core";
import type { AppSettings, TtsModelParams, ZonosParams } from "./types";
import { zonosSynth, type PcmSink } from "./zonos";
import { SystemTtsPlayer } from "./systemTts";
import { planBatch, splitRejectedBatch, SpeechPace, START_BUDGET, type Batch, type SpeakItem } from "./ttsChunks";
export { buildSpeakItems, type SpeakItem } from "./ttsChunks";

/**
 * 取某个朗读引擎自己的语速倍率（0.5–2.0，缺省 1）。
 * 每个引擎的语速独立保存，切换引擎不会互相影响。
 */
export function ttsSpeedFor(settings: Pick<AppSettings, "ttsSpeeds">, provider: string): number {
  const speed = settings.ttsSpeeds?.[provider];
  return typeof speed === "number" && Number.isFinite(speed)
    ? Math.min(2, Math.max(0.5, speed))
    : 1;
}

/** 朗读引擎配置（来自 AppSettings） */
export interface TtsConfig {
  provider: string;
  readingMode?: ReadingMode;
  voice: string;
  speed: number;
  /** 系统 TTS 音调（0.5–2.0），其他引擎忽略 */
  pitch?: number;
  apiKey: string;
  style: string;
  /** 本地模型的采样参数，缺省由 Rust 侧取官方默认 */
  params?: TtsModelParams;
  /** ZONOS3-Mini（WebGPU）的合成参数 */
  zonos?: ZonosParams;
}

/** 换章、跳句沿用本次朗读的声音。纠音模式仍随规则实时更新。 */
export function readerTtsConfig(settings: AppSettings, active?: TtsConfig): TtsConfig {
  if (active) return { ...active, readingMode: readingModeFor(active.provider) };
  const provider = settings.ttsProvider || "system";
  return {
    provider,
    readingMode: readingModeFor(provider),
    voice: provider === "system" ? "" : settings.ttsVoice,
    speed: ttsSpeedFor(settings, provider),
    pitch: settings.ttsPitch ?? 1,
    apiKey: settings.ttsMimoKey,
    style: settings.ttsStyle,
    params: settings.ttsModelParams?.[provider],
    zonos: settings.ttsZonos,
  };
}

export interface TtsModelInfo {
  id: string;
  name: string;
  hint: string;
  bytes: number;
  installed: boolean;
  partialBytes: number;
  voices: string[];
}

export interface TtsInfo {
  provider: string;
  models: TtsModelInfo[];
  loaded: string;
  runtimeError: string | null;
}

interface RawSynthOut {
  data_url: string;
  provider: string;
  chars: number;
  synth_ms: number;
  audio_ms: number;
  first_ms: number;
}

export interface SynthOut {
  pace?: number;
  dataUrl: string;
  provider: string;
  chars: number;
  synthMs: number;
  audioMs: number;
  firstMs: number;
}

/**
 * 该朗读引擎是不是能识别内联注音标记的「注音模型」。
 * BooBox 当前只在本地 HOJO（40M / 80M）上支持 `<zh_音节声调>`；
 * 别的模型即使也支持注音，标记语法通常也不同，不能直接复用。
 */
export function supportsPronunciationAnnotation(provider: string): boolean {
  return !!readingAdapter(provider).annotate;
}

export async function ttsInfo(): Promise<TtsInfo> {
  const raw = await invoke<{
    provider: string;
    models: {
      id: string;
      name: string;
      hint: string;
      bytes: number;
      installed: boolean;
      partial_bytes: number;
      voices: string[];
    }[];
    loaded: string;
    runtime_error: string | null;
  }>("tts_info");
  return {
    provider: raw.provider,
    loaded: raw.loaded,
    runtimeError: raw.runtime_error,
    models: raw.models.map((m) => ({
      id: m.id,
      name: m.name,
      hint: m.hint,
      bytes: m.bytes,
      installed: m.installed,
      partialBytes: m.partial_bytes,
      voices: m.voices,
    })),
  };
}

export async function ttsDownload(model: string): Promise<void> {
  await invoke("tts_model_download", { model });
}

export async function ttsDelete(model: string): Promise<void> {
  await invoke("tts_model_delete", { model });
}

export async function ttsSynth(text: string, cfg: TtsConfig, valid?: () => boolean, signal?: AbortSignal, onPcm?: PcmSink): Promise<SynthOut> {
  const start = Date.now();
  const prepared = await prepareReading(text, cfg);
  const analysisMs = usesSemantic(cfg.readingMode) ? Math.max(0, Date.now() - start) : 0;
  if (valid && !valid()) throw new Error("已取消朗读");
  if (!prepared.text.trim()) {
    return { dataUrl: "", provider: cfg.provider, chars: 0, synthMs: 0, audioMs: 0, firstMs: 0 };
  }
  if (cfg.provider === "zonos3") {
    const out = await zonosSynth(
      prepared.text,
      { voice: cfg.voice, speed: cfg.speed, zonos: cfg.zonos, onPcm },
      undefined,
      signal,
    );
    return {
      dataUrl: out.dataUrl,
      provider: out.provider,
      chars: out.chars,
      synthMs: out.synthMs + analysisMs,
      audioMs: out.audioMs,
      firstMs: out.firstMs + analysisMs,
      pace: out.pace,
    };
  }
  const raw = await invoke<RawSynthOut>("tts_synth", {
    args: {
      text: prepared.text,
      provider: cfg.provider,
      voice: cfg.voice || null,
      speed: cfg.speed,
      api_key: cfg.apiKey || null,
      style: cfg.style || null,
      params: cfg.params ?? null,
    },
  });
  return {
    dataUrl: raw.data_url,
    provider: raw.provider,
    chars: raw.chars,
    synthMs: raw.synth_ms + analysisMs,
    audioMs: raw.audio_ms,
    firstMs: raw.first_ms,
  };
}

export type PlayerState = "idle" | "buffering" | "playing" | "paused";

/**
 * 朗读播放器的统一接口：本地 / 在线走 TtsPlayer（合成出音频再播），
 * Android 系统 TTS 走 SystemTtsPlayer（直接交给系统引擎念）。
 * Reader 只依赖这个接口，不关心背后是哪一种。
 */
export interface TtsPlayerLike {
  isPageTurning?: () => boolean;
  onIndex?: (item: SpeakItem, index: number) => void;
  onState?: (state: PlayerState) => void;
  onEnd?: () => void;
  onError?: (msg: string) => void;
  /** 本队剩余不足 2 段时通知一次，便于提前合成下一章开头 */
  onNearEnd?: () => void;
  readonly state: PlayerState;
  /** 是否为 Android 系统 TTS 播放器（换朗读方式时据此重建播放器） */
  readonly isSystem: boolean;
  /** 合成音频元素（系统 TTS 没有 WebView 音频流，返回 null） */
  readonly audioElement: HTMLAudioElement | null;
  setConfig(cfg: TtsConfig): void;
  start(items: SpeakItem[], from?: number, paused?: boolean): void;
  pause(): void;
  resume(): void;
  stop(): void;
  warm(texts: string[]): Promise<void>;
}

/** 按 provider 选播放器：system = Android 系统 TTS，其余走合成音频队列 */
export function createTtsPlayer(cfg: TtsConfig): TtsPlayerLike {
  if (cfg.provider === "system") {
    return new SystemTtsPlayer(cfg);
  }
  return new TtsPlayer(cfg);
}

type QueuedBatch = Batch & { onPcm?: PcmSink; synthesis?: Promise<SynthOut>; request?: Promise<SynthOut> };

/** 合成串行预取，当前播放与预取共享同一个请求。 */
export class TtsPlayer implements TtsPlayerLike {
  isPageTurning?: () => boolean;
  readonly isSystem = false;
  get audioElement(): HTMLAudioElement | null {
    return this.audio;
  }
  state: PlayerState = "idle";
  onIndex?: (item: SpeakItem, index: number) => void;
  onState?: (state: PlayerState) => void;
  onEnd?: () => void;
  onError?: (msg: string) => void;
  onNearEnd?: () => void;

  private stream?: OpeningStream;
  private syncStream?: () => void;
  private audio: HTMLAudioElement | null = null;
  private cache = new Map<string, Promise<SynthOut>>();
  private sizes = new Map<string, number>();
  private preparing = new Set<string>();
  private aborts = new Map<string, AbortController>();
  private policy: ReturnType<typeof profile>;
  private items: SpeakItem[] = [];
  private idx = 0;
  private token = 0;
  private cfg: TtsConfig;
  private pace = new SpeechPace();
  private queue: QueuedBatch[] = [];
  private durationMs = 0;
  private starting = false;
  private audioToken = -1;
  private cueTimer?: number;
  private timingWorker?: Worker;

  constructor(cfg: TtsConfig) {
    this.cfg = cfg;
    this.policy = profile(cfg);
  }

  setConfig(cfg: TtsConfig) {
    const policy = profile(cfg);
    if (policy.signature !== this.policy.signature || JSON.stringify(cfg) !== JSON.stringify(this.cfg)) {
      this.cache.clear();
      this.sizes.clear();
      this.preparing.clear();
      this.pace = new SpeechPace();
      for (const batch of this.queue.slice(1)) batch.request = batch.synthesis = undefined;
      for (const [text, controller] of this.aborts) {
        if (text !== this.queue[0]?.text) {
          controller.abort();
          this.aborts.delete(text);
        }
      }

      this.policy = policy;
      this.cfg = cfg;
      if (this.state === "playing") void this.prefetch(this.token);
      return;
    }
    this.cfg = cfg;
  }

  private phase(value: PlayerState) {
    if (this.state === value) return;
    this.state = value;
    this.onState?.(value);
  }

  private synth(text: string, batch?: QueuedBatch) {
    const hit = this.cache.get(text);
    if (hit) {
      this.cache.delete(text);
      this.cache.set(text, hit);
      return hit;
    }
    const online = this.cfg.provider === "mimo";
    const cfg = this.cfg;
    // 切换设置后，只有正在播放或准备的队首允许沿用旧请求。
    const retained = () => this.cache.get(text) === request || (!!batch && batch === this.queue[0] && batch.synthesis === request);
    const valid = (): boolean => {
      if (!retained()) return false;
      this.preparing.delete(text);
      return true;
    };
    this.preparing.add(text);
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    if (controller) this.aborts.set(text, controller);
    const request: Promise<SynthOut> = ttsSynth(text, cfg, valid, controller?.signal, batch?.onPcm).catch(async error => {
      if (!online || !/请求 MiMo 失败|读取响应失败|MiMo 接口 5\d\d/.test(String(error))) throw error;
      if (!retained()) throw error;
      this.preparing.add(text);
      await new Promise(resolve=>setTimeout(resolve, 1200));
      if (!retained()) throw error;
      return ttsSynth(text, cfg, valid, controller?.signal);
    }).then(out => {
      if (controller && this.aborts.get(text) === controller) this.aborts.delete(text);
      if (this.cache.get(text) === request) {
        this.pace.observe(text.length, out.synthMs, out.audioMs);
        // WAV 长度随语速、文本变化很大。按实际 base64 长度淘汰，播放队列独立持有待播请求。
        this.sizes.set(text, out.dataUrl.length);
        let total = 0;
        for (const length of this.sizes.values()) total += length;
        const limit = (online ? 10 : 4) * 1024 * 1024;
        for (const key of this.cache.keys()) {
          if (total <= limit && this.sizes.size <= (online ? 128 : 24)) break;
          const length = this.sizes.get(key);
          if (length === undefined) continue;
          total -= length;
          this.sizes.delete(key);
          this.cache.delete(key);
        }
      }
      return out;
    }).catch(error => {
      if (controller && this.aborts.get(text) === controller) this.aborts.delete(text);
      if (this.cache.get(text) === request) {
        this.cache.delete(text);
        this.preparing.delete(text);
      }
      throw error;
    });
    this.cache.set(text, request);
    return request;
  }

  async warm(texts: string[]) {
    if (texts[0]) await this.synth(texts[0]).catch(() => {});
  }

  // 预取和播放共享已经确定的边界与请求。切换音频时只移除队首，不重排在途批次。
  private render(batch: QueuedBatch): Promise<SynthOut> {
    if (batch.request) return batch.request;
    batch.synthesis = this.synth(batch.text, batch);
    const { provider, speed } = this.cfg;
    const split = (hints: {offset:number; boundary:number}[] = []) => {
      const index = this.queue.indexOf(batch);
      if (index < 0 || batch.request !== request) return;
      const parts = splitRejectedBatch(this.items, batch, hints);
      if (!parts) return;
      batch.request = undefined;
      Object.assign(batch, parts[0]);
      this.queue.splice(index + 1, 0, parts[1]);
      return this.render(batch);
    };
    const request: Promise<SynthOut> = batch.synthesis.then(out => {
      // Hojo 有时在正常结束前回读。按原速估算，只对足够长的中文尝试拆分，
      // 数字、外文展开后时长不可预测。无法安全拆分时保留完整音频。
      if (supportsPronunciationAnnotation(provider) && batch.text.length >= 24
          && out.audioMs * (speed || 1) > batch.text.length * 360 + 600
          && /^[\p{Script=Han}\p{P}\s]+$/u.test(batch.text)) {
        return split() ?? out;
      }
      return out;
    }, async error => {
      const index = this.queue.indexOf(batch);
      if (index < 0 || batch.request !== request) throw error;
      if (!supportsPronunciationAnnotation(provider) || !String(error).includes("生成达到上限")) {
        batch.request = undefined;
        throw error;
      }
      const hints = this.policy.semantic ? (await prepareReading(batch.text, this.cfg)).hints : [];
      const retry = split(hints);
      if (retry) return retry;
      if (batch.request === request) batch.request = undefined;
      throw error;
    });
    batch.request = request;
    return request;
  }

  private async prefetch(token: number) {
    const online = this.cfg.provider === "mimo";
    const target = online ? 120000 : 24000;
    let ready = 0;
    for (let i = 1; i <= (online ? 120 : 8); i++) {
      if (token !== this.token || this.state === "paused") return;
      const start = this.queue[i - 1].end;
      if (!this.queue[i] && start >= this.items.length) {
        if (i <= 2) this.onNearEnd?.();
        return;
      }
      const remaining = Math.max(0, this.durationMs - (this.audio?.currentTime || 0) * 1000);
      const buffered = remaining + ready;
      if (ready >= target) return;
      const batch = this.queue[i] ??= planBatch(this.items, start, this.pace.budget(buffered), this.items.length, this.cfg.provider);
      // 留出下一段保底。缓冲充足时，等手势和回弹结束再启动额外推理。
      if (!batch.request && i > 1 && buffered > 6000 && this.isPageTurning?.()) {
        await new Promise(resolve => window.setTimeout(resolve, 120));
        i--;
        continue;
      }
      try {
        const out = await this.render(batch);
        ready += out.audioMs || batch.text.length * 200;
      } catch {
        return; // 播到这一批时再试
      }
    }
  }

  private async prime(current: Batch) {
    if (!this.queue[1] && current.end >= this.items.length) return;
    const next = this.queue[1] ??= planBatch(this.items, current.end, this.pace.budget(this.durationMs), this.items.length, this.cfg.provider);
    const pending = this.render(next).catch(() => {});
    const delay = this.pace.leadMs(next.text.length, this.durationMs);
    if (delay > 0) {
      let timer: number | undefined;
      await Promise.race([pending, new Promise(resolve => { timer = window.setTimeout(resolve, delay); })]);
      window.clearTimeout(timer);
    }
  }

  private refreshRules = () => {
    if (this.cfg.readingMode !== "raw")
      this.setConfig({ ...this.cfg, readingMode: readingModeFor(this.cfg.provider) });
  };

  start(items: SpeakItem[], from = 0, paused = false) {
    this.stop();
    this.setConfig(this.cfg);
    window.addEventListener("boobox-readings", this.refreshRules);
    this.items = items;
    this.idx = Math.max(0, from);
    this.starting = true;
    document.addEventListener("visibilitychange", this.recover);
    window.addEventListener("boobox-playback-check", this.checkEnded);
    window.addEventListener("pageshow", this.recover);
    window.addEventListener("focus", this.recover);
    if (paused) this.phase("paused");
    else void this.playCurrent();
  }

  private checkEnded = () => {
    if (this.state === "playing" && this.audioToken === this.token && this.audio?.ended) {
      this.next(this.token);
    }
  };

  private recover = () => {
    const audio = this.audio;
    if (document.hidden || this.state === "paused" || !audio || this.audioToken !== this.token) return;
    if (audio.ended) this.next(this.token);
    else if (audio.paused && this.state === "playing") this.phase("paused");
  };

  pause() {
    window.clearTimeout(this.cueTimer);
    this.phase("paused");
    this.stream?.pause();
    this.audio?.pause();
  }

  resume() {
    if (this.state !== "paused") return;
    if (this.stream) {
      this.phase(this.stream.started ? "playing" : "buffering");
      this.stream.resume();
      this.syncStream?.();
      return;
    }
    if (this.audioToken === this.token && this.audio?.ended) {
      this.phase("buffering");
      this.next(this.token);
    } else if (this.audioToken === this.token && this.audio?.src) {
      void this.playAudio(this.audio, this.token);
    } else {
      void this.playCurrent();
    }
  }

  stop() {
    this.token++;
    this.syncStream = undefined;
    this.stream?.close();
    this.stream = undefined;
    this.timingWorker?.terminate();
    this.timingWorker = undefined;
    window.clearTimeout(this.cueTimer);
    for (const text of this.preparing) this.cache.delete(text);
    this.preparing.clear();
    for (const [text, controller] of this.aborts) {
      if (this.cfg.provider === "zonos3") this.cache.delete(text);
      controller.abort();
    }
    this.aborts.clear();
    window.removeEventListener("boobox-readings", this.refreshRules);
    document.removeEventListener("visibilitychange", this.recover);
    window.removeEventListener("boobox-playback-check", this.checkEnded);
    window.removeEventListener("pageshow", this.recover);
    window.removeEventListener("focus", this.recover);
    if (this.audio) {
      this.audio.onended = null;
      this.audio.ontimeupdate = null;
      this.audio.onpause = null;
      this.audio.onplaying = null;
      this.audio.pause();
      this.audio.removeAttribute("src");
    }
    this.queue = [];
    this.items = [];
    this.idx = 0;
    this.phase("idle");
  }

  private next(token: number) {
    if (token !== this.token || this.state === "paused") return;
    window.clearTimeout(this.cueTimer);
    const finished = this.queue.shift();
    if (!finished) return;
    // 超限重试可能把一个定位单元分成两次播放，后半段仍属于同一索引。
    this.idx = this.queue[0]?.start ?? finished.end;
    void this.playCurrent();
  }

  private async playCurrent() {
    const token = ++this.token;
    const item = this.items[this.idx];
    if (!item) {
      this.stop();
      this.onEnd?.();
      return;
    }
    this.phase("buffering");
    try {
      const batch = this.queue[0] ??= planBatch(this.items, this.idx, START_BUDGET, this.items.length, this.cfg.provider);
      // 仅队首直出。预取和已缓存的整段仍走 Audio，避免后台合成抢播。
      if (this.starting && this.cfg.provider === "zonos3" && this.cfg.zonos?.stream
          && this.cfg.zonos.streamDecode !== "whole" && !this.cache.has(batch.text)) {
        const stream = OpeningStream.create(this.cfg.speed, () => {
          this.onIndex?.(item, this.idx);
          if (this.state !== "paused") this.phase("playing");
        });
        this.stream = stream;
        if (stream) batch.onPcm = stream.push;
      }
      const out = await this.render(batch);
      if (token !== this.token) return;
      const stream = this.stream;
      if (stream?.started) {
        this.starting = false;
        this.durationMs = out.audioMs;
        const starts = cueStarts(this.items.slice(batch.start, batch.end), out.dataUrl);
        let cue = 0;
        const sync = () => {
          if (token !== this.token || this.stream !== stream || this.state === "paused") return;
          while (cue + 1 < starts.length && stream.position >= starts[cue + 1]) {
            const index = batch.start + ++cue;
            this.onIndex?.(this.items[index], index);
          }
          if (cue + 1 < starts.length) this.cueTimer = window.setTimeout(sync, 60);
        };
        this.syncStream = sync;
        sync();
        void this.prefetch(token);
        stream.finish(() => {
          if (token !== this.token) return;
          stream.close();
          this.syncStream = undefined;
          this.stream = undefined;
          this.next(token);
        });
        return;
      }
      stream?.close();
      this.stream = undefined;
      if (this.state === "paused") return;
      if (!out.dataUrl && out.chars === 0) return this.next(token);
      this.durationMs = out.audioMs || batch.text.length * 200;
      if (this.starting) {
        this.starting = false;
        await this.prime(batch);
        if (token !== this.token || (this.state as PlayerState) === "paused") return;
      }
      const audio = this.audio ?? (this.audio = new Audio());
      this.audioToken = token;
      audio.src = out.dataUrl;
      if (out.provider === "zonos3" || audio.defaultPlaybackRate !== 1) {
        audio.preservesPitch = true;
        audio.defaultPlaybackRate = audio.playbackRate = out.pace ?? 1;
      }
      const items = this.items.slice(batch.start, batch.end);
      // 先按字数定位，WAV 解码和停顿对齐放到后台，避免手势中同步扫描整段音频。
      let starts = cueStarts(items, "");
      if (items.length > 1 && typeof Worker !== "undefined") {
        try {
          const worker = this.timingWorker ??= new Worker(new URL("./ttsTiming.worker.ts", import.meta.url), { type: "module" });
          worker.onmessage = ({ data }) => {
            if (data.token !== this.token || token !== this.token) return;
            starts = data.starts;
            sync();
          };
          worker.postMessage({ token, items, dataUrl: out.dataUrl });
        } catch { /* 不支持 Worker 时保留字数定位。 */ }
      }
      let cue = 0;
      const sync = () => {
        if (token !== this.token || this.state !== "playing") return;
        window.clearTimeout(this.cueTimer);
        const duration = audio.duration || this.durationMs / 1000;
        const position = audio.currentTime / duration;
        while (cue + 1 < starts.length && position >= starts[cue + 1]) {
          const index = batch.start + ++cue;
          this.onIndex?.(this.items[index], index);
        }
        // timeupdate 可能相隔数百毫秒，短促语气词另按播放时钟唤醒。
        if (cue + 1 < starts.length && !audio.paused && duration > 0) {
          const wait = (starts[cue + 1] * duration - audio.currentTime) * 1000 / (audio.playbackRate || 1);
          this.cueTimer = window.setTimeout(sync, Math.max(32, wait));
        }
      };
      audio.ontimeupdate = sync;
      audio.onended = () => { if (audio.ended) this.next(token); };
      // WebView 可能自行恢复被来电中断的音频，只有显式 resume 才能解除暂停。
      audio.onpause = () => {
        if (token === this.token && audio.paused && !audio.ended && this.state === "playing")
          this.phase("paused");
      };
      audio.onplaying = () => {
        if (token === this.token && this.state === "paused") audio.pause();
      };
      this.onIndex?.(item, this.idx);
      await this.playAudio(audio, token);
    } catch (e) {
      if (token !== this.token) return;
      this.stop();
      this.onError?.(String(e));
    }
  }

  private async playAudio(audio: HTMLAudioElement, token: number) {
    this.phase("buffering");
    try {
      await audio.play();
      if (token !== this.token || this.state === "paused") return;
      if (audio.paused && !audio.ended) { this.phase("paused"); return; }
      this.phase("playing");
      audio.ontimeupdate?.(new Event("timeupdate"));
      void this.prefetch(token);
    } catch (e) {
      if (token !== this.token || this.state === "paused") return;
      if (document.hidden || (e instanceof Error && e.name === "AbortError")) {
        this.phase("paused");
        return;
      }
      this.stop();
      this.onError?.(`播放失败：${String(e)}`);
    }
  }
}
