import { invoke } from "@tauri-apps/api/core";
import type { TtsModelParams } from "./types";
import { SystemTtsPlayer } from "./systemTts";

/** 朗读引擎配置（来自 AppSettings） */
export interface TtsConfig {
  provider: string;
  voice: string;
  speed: number;
  /** 系统 TTS 音调（0.5–2.0），其他引擎忽略 */
  pitch?: number;
  apiKey: string;
  style: string;
  /** 本地模型的采样参数，缺省由 Rust 侧取官方默认 */
  params?: TtsModelParams;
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
  dataUrl: string;
  provider: string;
  chars: number;
  synthMs: number;
  audioMs: number;
  firstMs: number;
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

export async function ttsSynth(text: string, cfg: TtsConfig): Promise<SynthOut> {
  const raw = await invoke<RawSynthOut>("tts_synth", {
    args: {
      text,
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
    synthMs: raw.synth_ms,
    audioMs: raw.audio_ms,
    firstMs: raw.first_ms,
  };
}

/** 朗读片段：一段原文按句读切开后的一条 */
export interface SpeakItem {
  text: string;
  /** 这一段在 paragraphs 里的下标，用于翻页对齐 */
  para: number;
}

/**
 * 把正文切成适合逐条合成的片段。
 *
 * 不按真实段落直接成条：小说里大量 3、5 个字的短段落（对话、动作）如果单独合成，
 * 会又碎又难听。改为先按标点切成句子，再把相邻句子跨段落拼到 64 字左右；
 * 仍保留「para」下标（片段起始段落），播到哪一段就知道该翻到哪一页。
 */
export function buildSpeakItems(
  paragraphs: string[],
  opts?: { maxChars?: number; fromPara?: number },
): SpeakItem[] {
  const max = Math.max(16, opts?.maxChars ?? 64);
  // 当前片段很短时，允许略微超出 max 把下一整句带上，避免又生成一条只有几个字的碎片
  const carryMax = max + 24;
  const out: SpeakItem[] = [];
  const start = Math.max(0, opts?.fromPara ?? 0);

  const terminal = new Set(Array.from("。！？；!?;…"));
  const closers = new Set(Array.from("”’」』）)】》〉\"'"));
  const softBreak = /[，,、：:—]/;
  const endsWithPunct = /[。！？；!?;…，,、：:—]["'”’」』）)】》〉]*$/;

  // 1) 一个段落按句末标点切成句子（连续标点与收尾引号跟在前句后面）
  const splitSentences = (raw: string): string[] => {
    const chars = Array.from(raw);
    const pieces: string[] = [];
    let buf = "";
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (ch === "\n" || ch === "\r") {
        const t = buf.trim();
        if (t) pieces.push(t);
        buf = "";
        continue;
      }
      buf += ch;
      if (terminal.has(ch)) {
        while (i + 1 < chars.length && (terminal.has(chars[i + 1]) || closers.has(chars[i + 1]))) {
          i += 1;
          buf += chars[i];
        }
        const t = buf.trim();
        if (t) pieces.push(t);
        buf = "";
      }
    }
    const tail = buf.trim();
    if (tail) pieces.push(tail);
    return pieces;
  };

  // 2) 单句超过 max 时，优先在靠近 max 的逗号/顿号处补切，没有标点再硬切
  const splitLong = (piece: string): string[] => {
    const chunks: string[] = [];
    let rest = piece.trim();
    while (rest.length > max) {
      let cut = -1;
      const from = Math.floor(max * 0.35);
      for (let i = Math.min(max, rest.length) - 1; i >= from; i -= 1) {
        if (softBreak.test(rest[i])) {
          cut = i + 1;
          break;
        }
      }
      if (cut <= 0) cut = max;
      const head = rest.slice(0, cut).trim();
      if (head) chunks.push(head);
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks;
  };

  // 3) 按标点句子顺序装箱：相邻句子（即使来自不同段落）拼到 max 左右
  let cur = "";
  let curPara = -1;
  const flush = () => {
    const t = cur.trim();
    if (t) out.push({ text: t, para: curPara });
    cur = "";
    curPara = -1;
  };
  for (let pi = start; pi < paragraphs.length; pi += 1) {
    const raw = (paragraphs[pi] ?? "").trim();
    if (!raw) continue;
    for (const sentence of splitSentences(raw)) {
      for (const seg of splitLong(sentence)) {
        if (!seg) continue;
        const sep = cur && !endsWithPunct.test(cur) ? "，" : "";
        const candidate = cur.length + sep.length + seg.length;
        const allowCarry = cur.length > 0 && cur.length < 16 && candidate <= carryMax;
        if (cur && candidate > max && !allowCarry) flush();
        if (!cur) curPara = pi;
        cur += (cur ? sep : "") + seg;
      }
    }
  }
  flush();
  return out;
}

export type PlayerState = "idle" | "buffering" | "playing" | "paused";

/**
 * 朗读播放器的统一接口：本地 / 在线走 TtsPlayer（合成出音频再播），
 * Android 系统 TTS 走 SystemTtsPlayer（直接交给系统引擎念）。
 * Reader 只依赖这个接口，不关心背后是哪一种。
 */
export interface TtsPlayerLike {
  onIndex?: (item: SpeakItem) => void;
  onState?: (state: PlayerState) => void;
  onEnd?: () => void;
  onError?: (msg: string) => void;
  /** 本队剩余不足 2 段时通知一次，便于提前合成下一章开头 */
  onNearEnd?: () => void;
  readonly state: PlayerState;
  /** 是否为 Android 系统 TTS 播放器（换朗读方式时据此重建播放器） */
  readonly isSystem: boolean;
  setConfig(cfg: TtsConfig): void;
  start(items: SpeakItem[], from?: number): void;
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

/**
 * 逐条合成 + 播放的队列。
 *
 * 一次只播一条，播完立刻续下一条；播放当前条时后台预取后一条，避免每句之间
 * 都干等一次推理。暂停保留音频播放位置，停止则整体作废。
 */
export class TtsPlayer implements TtsPlayerLike {
  private audio: HTMLAudioElement | null = null;
  private cache = new Map<string, string>();
  private items: SpeakItem[] = [];
  private idx = 0;
  private token = 0;
  private cfg: TtsConfig;
  private prefetching = new Set<string>();

  onIndex?: (item: SpeakItem) => void;
  onState?: (state: PlayerState) => void;
  onEnd?: () => void;
  onError?: (msg: string) => void;
  /** 本队剩余不足 2 段时通知一次，便于提前合成下一章开头 */
  onNearEnd?: () => void;

  constructor(cfg: TtsConfig) {
    this.cfg = cfg;
  }

  get state(): PlayerState {
    if (!this.audio || !this.audio.src) return "idle";
    if (this.audio.paused) return "paused";
    return "playing";
  }

  readonly isSystem = false;

  setConfig(cfg: TtsConfig) {
    const changed =
      cfg.provider !== this.cfg.provider ||
      cfg.voice !== this.cfg.voice ||
      cfg.speed !== this.cfg.speed ||
      cfg.apiKey !== this.cfg.apiKey ||
      cfg.style !== this.cfg.style ||
      this.fp(cfg) !== this.fp(this.cfg);
    this.cfg = cfg;
    // 只有配置真变了才丢缓存，否则每次起播都要重新合成一遍
    if (changed) this.cache.clear();
  }

  /** 采样参数指纹：参数变了必须重合成，否则会命中旧参数下的音频 */
  private fp(cfg: TtsConfig) {
    const p = cfg.params;
    return p
      ? `${p.temperature},${p.topP},${p.repetitionPenalty},${p.maxNewTokens},${p.seed}`
      : "default";
  }

  start(items: SpeakItem[], from = 0) {
    this.stop();
    this.items = items;
    this.idx = Math.max(0, from);
    this.playCurrent();
  }

  /** 只换队列内容，不打断正在播的那条（跨章时用）。缓存不清：上一章的预热音频
   *  正是靠它留着，清了就又要「准备中」。上限定 400 条防内存涨上去。 */
  replaceQueue(items: SpeakItem[]) {
    this.items = items;
    this.idx = 0;
    if (this.cache.size > 400) {
      const keep = [...this.cache.entries()].slice(-200);
      this.cache = new Map(keep);
    }
  }

  /**
   * 预合成下一章开头，结果直接进缓存，不改变当前播放队列。
   * 只预热 1 段：t_synth 在 Rust 侧是同一把引擎锁串行跑，塞 2-3 段进去反而会把
   * 真正要播的那一条堵在队列后面，「准备中」不但没省还会变长。
   */
  async warm(texts: string[]) {
    const list = texts.filter((t) => t.trim()).slice(0, 1);
    await Promise.all(
      list.map(async (text) => {
        const k = this.key(text);
        if (this.cache.has(k) || this.prefetching.has(k)) return;
        this.prefetching.add(k);
        try {
          const out = await ttsSynth(text, this.cfg);
          this.cache.set(k, out.dataUrl);
        } catch {
          // 预取失败不打扰用户
        } finally {
          this.prefetching.delete(k);
        }
      }),
    );
  }

  pause() {
    this.audio?.pause();
    this.onState?.("paused");
  }

  resume() {
    if (this.audio && this.audio.src) {
      void this.audio.play().then(
        () => this.onState?.("playing"),
        (e) => this.onError?.(`继续播放失败：${String(e)}`),
      );
    } else {
      this.playCurrent();
    }
  }

  stop() {
    this.token += 1;
    if (this.audio) {
      this.audio.pause();
      this.audio.onended = null;
      this.audio.removeAttribute("src");
    }
    this.items = [];
    this.idx = 0;
    this.onState?.("idle");
  }

  private key(text: string) {
    return `${this.cfg.provider}|${this.cfg.voice}|${this.cfg.speed}|${this.fp(this.cfg)}|${text}`;
  }

  private async playCurrent() {
    const my = this.token;
    if (this.idx >= this.items.length) {
      this.onEnd?.();
      return;
    }
    const item = this.items[this.idx];
    this.onState?.("buffering");
    let src = this.cache.get(this.key(item.text));
    if (!src) {
      try {
        const out = await ttsSynth(item.text, this.cfg);
        src = out.dataUrl;
      } catch (e) {
        if (my !== this.token) return;
        this.onError?.(e instanceof Error ? e.message : String(e));
        this.stop();
        return;
      }
      if (my !== this.token) return;
      this.cache.set(this.key(item.text), src);
    }
    const audio = this.audio ?? (this.audio = new Audio());
    audio.onended = null;
    audio.src = src;
    audio.onended = () => {
      if (my !== this.token) return;
      this.idx += 1;
      void this.playCurrent();
    };
    this.onIndex?.(item);
    try {
      await audio.play();
    } catch (e) {
      if (my !== this.token) return;
      this.onError?.(`播放被系统拦下了：${String(e)}`);
      this.stop();
      return;
    }
    if (my !== this.token) return;
    this.onState?.("playing");
    if (this.items.length - this.idx <= 2) this.onNearEnd?.();
    void this.prefetch(this.idx + 1);
  }

  private async prefetch(next: number) {
    if (next >= this.items.length) return;
    const item = this.items[next];
    const k = this.key(item.text);
    if (this.cache.has(k) || this.prefetching.has(k)) return;
    this.prefetching.add(k);
    try {
      const out = await ttsSynth(item.text, this.cfg);
      this.cache.set(k, out.dataUrl);
    } catch {
      // 预取失败不打扰用户，真正播到时会再试
    } finally {
      this.prefetching.delete(k);
    }
  }
}
