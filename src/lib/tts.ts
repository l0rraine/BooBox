import { correctReading, loadReadings, type ReadingRule } from "./pronunciation";
import { invoke } from "@tauri-apps/api/core";
import type { AppSettings, TtsModelParams } from "./types";
import { SystemTtsPlayer } from "./systemTts";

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

/**
 * 该朗读引擎是不是能识别内联注音标记的「注音模型」。
 * BooBox 当前只在本地 HOJO（40M / 80M）上支持 `<zh_音节声调>`；
 * 别的模型即使也支持注音，标记语法通常也不同，不能直接复用。
 */
export function supportsPronunciationAnnotation(provider: string): boolean {
  return provider === "hojo40" || provider === "hojo80";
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
  const hojo = supportsPronunciationAnnotation(cfg.provider);
  const raw = await invoke<RawSynthOut>("tts_synth", {
    args: {
      text: correctReading(text, loadReadings(hojo), hojo),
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
  offset?: number;
}

/** 按句末标点分段，记录原文位置，便于跨页时从可见字符续读。 */
export function buildSpeakItems(
  paragraphs: string[],
  opts?: { maxChars?: number; limit?: number; fromPara?: number; offset?: number },
): SpeakItem[] {
  // 不再使用 42 字硬切：整句优先，超长才在标点处切；仅在没有标点的超长串上按 110 字兜底硬切。
  const max = Math.max(16, opts?.maxChars ?? 110);
  const hardMax = Math.max(max, 260);
  const out: SpeakItem[] = [];
  const start = Math.max(0, opts?.fromPara ?? 0);
  // 省略号不当句末硬切点：切碎了会把「他……说」变成孤立的「他」单字，诱发模型乱编音。
  const terminal = new Set(Array.from("。！？；!?;"));
  const closers = new Set(Array.from("”’」』）)】》〉\"'"));
  const softBreak = /[，,、：:—…]/;
  const speakable = /[\p{Script=Han}A-Za-z0-9]/u;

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
      // 短分句紧跟上文时尽量保留上下文，避免新一段从四五个字的短语起声。
      if (cut > 0 && /^[^，,、：:—…]{1,5}(?:[，,、：:—…]|$)/.test(rest.slice(cut))) {
        for (let i = cut - 2; i >= from; i--) {
          if (!softBreak.test(rest[i])) continue;
          if (cut - i - 1 <= max - 6) cut = i + 1;
          break;
        }
      }
      if (cut <= 0) {
        // 预算点前没有自然标点：向后找下一个标点再切（不超 hardMax）；
        // 彻底没有标点的超长串才在 max 处硬切兜底。
        const limit = Math.min(rest.length, hardMax);
        for (let i = max; i < limit; i += 1) {
          if (softBreak.test(rest[i]) || terminal.has(rest[i])) {
            cut = i + 1;
            break;
          }
        }
        if (cut <= 0) cut = Math.min(max, rest.length);
      }
      if ((/\d/.test(rest[cut-1]) && rest[cut] === ".") || rest[cut-1] === ".") {
        const numberStart = rest.slice(0,cut).search(/\d+\.?$/);
        if (numberStart > 0) cut = numberStart;
      }
      if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
      const head = rest.slice(0, cut).trim();
      if (head) chunks.push(head);
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks;
  };

  for (let para = start; para < paragraphs.length; para++) {
    const raw = paragraphs[para];
    let cursor = para === start ? opts?.offset ?? 0 : 0;
    for (const sentence of splitSentences(raw.slice(cursor))) {
      for (const text of splitLong(sentence)) {
        const offset = raw.indexOf(text, cursor);
        if (offset < 0) continue;
        cursor = offset + text.length;
        // 纯标点段落（如单独的「……」）不进 TTS，避免模型生成咕哝声。
        if (!speakable.test(text)) continue;
        out.push({ text, para, offset });
        if (opts?.limit && out.length >= opts.limit) return out;
      }
    }
  }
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
  /** 合成音频元素（系统 TTS 没有 WebView 音频流，返回 null） */
  readonly audioElement: HTMLAudioElement | null;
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

/** 合成串行预取，当前播放与预取共享同一个请求。 */
export class TtsPlayer implements TtsPlayerLike {
  readonly isSystem = false;
  get audioElement(): HTMLAudioElement | null {
    return this.audio;
  }
  state: PlayerState = "idle";
  onIndex?: (item: SpeakItem) => void;
  onState?: (state: PlayerState) => void;
  onEnd?: () => void;
  onError?: (msg: string) => void;
  onNearEnd?: () => void;

  private audio: HTMLAudioElement | null = null;
  private cache = new Map<string, Promise<SynthOut>>();
  private readings: ReadingRule[];
  private items: SpeakItem[] = [];
  private idx = 0;
  private token = 0;
  private cfg: TtsConfig;
  private synthMs = 3000;
  private audioToken = -1;

  constructor(cfg: TtsConfig) {
    this.cfg = cfg;
    this.readings = loadReadings(supportsPronunciationAnnotation(cfg.provider));
  }

  setConfig(cfg: TtsConfig) {
    const readings = loadReadings(supportsPronunciationAnnotation(cfg.provider));
    if (JSON.stringify([cfg, readings]) !== JSON.stringify([this.cfg, this.readings])) {
      this.cache.clear();
      this.readings = readings;
    }
    this.cfg = cfg;
  }

  private phase(value: PlayerState) {
    if (this.state === value) return;
    this.state = value;
    this.onState?.(value);
  }

  private synth(text: string) {
    const hit = this.cache.get(text);
    if (hit) {
      this.cache.delete(text);
      this.cache.set(text, hit);
      return hit;
    }
    const online = this.cfg.provider === "mimo";
    const cfg = this.cfg;
    const request: Promise<SynthOut> = ttsSynth(text, cfg).catch(async error => {
      if (!online || !/请求 MiMo 失败|读取响应失败|MiMo 接口 5\d\d/.test(String(error))) throw error;
      await new Promise(resolve=>setTimeout(resolve, 1200));
      if (this.cache.get(text) !== request) throw error;
      return ttsSynth(text, cfg);
    }).then(out => {
      this.synthMs = 0.7 * this.synthMs + 0.3 * out.synthMs;
      return out;
    }).catch(error => {
      if (this.cache.get(text) === request) this.cache.delete(text);
      throw error;
    });
    this.cache.set(text, request);
    if (this.cache.size > (online ? 128 : 24)) this.cache.delete(this.cache.keys().next().value!);
    return request;
  }

  async warm(texts: string[]) {
    if (texts[0]) await this.synth(texts[0]).catch(() => {});
  }

  private async prefetch(token: number) {
    const online = this.cfg.provider === "mimo";
    const target = online ? 120000 : Math.min(24000, Math.max(8000, this.synthMs * 3));
    let buffered = 0;
    for (const item of this.items.slice(this.idx + 1, this.idx + (online ? 121 : 9))) {
      if (token !== this.token || buffered >= target || this.state === "paused") return;
      try {
        const out = await this.synth(item.text);
        buffered += out.audioMs || item.text.length * 200;
      } catch {
        return; // 播到该句时再试
      }
    }
    if (token === this.token && this.items.length - this.idx <= 2) this.onNearEnd?.();
  }
  private refreshRules = () => {
    const text = this.items[this.idx]?.text;
    const hojo = supportsPronunciationAnnotation(this.cfg.provider);
    const before = text && correctReading(text,this.readings,hojo);
    this.setConfig(this.cfg);
    if (text && before !== correctReading(text,this.readings,hojo)) {
      this.audioToken = -1;
      if (this.audio) {
        this.audio.onended = null;
        this.audio.pause();
      }
      if (this.state !== "paused") void this.playCurrent();
    } else if (this.state === "playing") void this.prefetch(this.token);
  };

  start(items: SpeakItem[], from = 0) {
    this.stop();
    this.setConfig(this.cfg);
    window.addEventListener("boobox-readings", this.refreshRules);
    this.items = items;
    this.idx = Math.max(0, from);
    document.addEventListener("visibilitychange", this.recover);
    window.addEventListener("pageshow", this.recover);
    window.addEventListener("focus", this.recover);
    void this.playCurrent();
  }

  private recover = () => {
    const audio = this.audio;
    if (document.hidden || this.state === "paused" || !audio || this.audioToken !== this.token) return;
    if (audio.ended) this.next(this.token);
    else if (audio.paused || this.state === "buffering") this.resume();
  };

  pause() {
    this.phase("paused");
    this.audio?.pause();
  }

  resume() {
    if (this.audioToken === this.token && this.audio?.src && !this.audio.ended) {
      void this.playAudio(this.audio, this.token);
    } else {
      void this.playCurrent();
    }
  }

  stop() {
    this.token++;
    window.removeEventListener("boobox-readings", this.refreshRules);
    document.removeEventListener("visibilitychange", this.recover);
    window.removeEventListener("pageshow", this.recover);
    window.removeEventListener("focus", this.recover);
    if (this.audio) {
      this.audio.onended = null;
      this.audio.pause();
      this.audio.removeAttribute("src");
    }
    this.items = [];
    this.idx = 0;
    this.phase("idle");
  }

  private next(token: number) {
    if (token !== this.token || this.state === "paused") return;
    this.idx++;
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
      const out = await this.synth(item.text);
      if (token !== this.token || this.state === "paused") return;
      const audio = this.audio ?? (this.audio = new Audio());
      this.audioToken = token;
      audio.src = out.dataUrl;
      audio.onended = () => { if (audio.ended) this.next(token); };
      this.onIndex?.(item);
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
      this.phase("playing");
      void this.prefetch(token);
    } catch (e) {
      if (token !== this.token || this.state === "paused") return;
      if (document.hidden) {
        this.phase("buffering"); // WebView 恢复可见时重试
        return;
      }
      this.stop();
      this.onError?.(`播放失败：${String(e)}`);
    }
  }
}
