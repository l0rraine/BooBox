import { spokenSymbols } from "./ttsTiming";
/**
 * Android 系统 TTS（window.__BBTts，MainActivity 注入 SystemTtsBridge）。
 *
 * 把系统 / 第三方「文字转语音」引擎包装成和本地 Hojo、在线 MiMo 一样的朗读方式：
 *  - systemTtsAvailable()  当前平台有没有这条通道（桌面端为 false）；
 *  - waitSystemTtsInfo()   等引擎初始化完成，拿引擎名与可用音色；失败返回带 error 的快照；
 *  - SystemTtsPlayer       与 TtsPlayer 同接口的播放器：逐句交给系统引擎念，
 *                          引擎通过 window.__bbTtsEvent 回报 start / done / error。
 *
 * 系统引擎没有「暂停」接口：暂停 = stop()，记住当前句的字位（onRangeStart），
 * 继续时从该字位用 speak(offset) 续念。
 */
import { correctReading } from "./pronunciation";
import { profile, prepareSystemLines, readingModeFor } from "./readingPolicy";
import type { PlayerState, SpeakItem, TtsConfig, TtsPlayerLike } from "./tts";

export interface SystemVoiceInfo {
  name: string;
  label: string;
  /** 简短中文名（如「普通话」「粤语」），可能缺省 */
  display?: string;
  locale: string;
  /** 该音色需要联网（网络音色） */
  network: boolean;
  /** 语音数据是否已安装（false = 还需在系统设置里下载） */
  installed: boolean;
}

export interface SystemTtsInfo {
  ok: boolean;
  ready: boolean;
  error: string | null;
  engine?: string;
  engineLabel?: string;
  voices: SystemVoiceInfo[];
  zhVoices?: number;
  totalVoices?: number;
}

interface NativeTtsBridge {
  info(): string;
  retry?(): void;
  speak(id: string, text: string, voice: string, rate: number, offset: number, pitch?: number): void;
  setSpectrumEnabled?(enabled: boolean): void;
  drainQueue?(id: string): void;
  speakChapter?(id:string, texts:string, voice:string, rate:number, offset:number, pitch:number):void;
  stop(): void;
  offsetOf(id: string): number;
  openSettings?(): void;
}

type TtsEvent = { id: string; type: "start" | "done" | "error" | "audio" | "interrupted"; message?: string; data?: string };
type Listener = (ev: TtsEvent) => void;
export type SystemAudioEvent =
  | { type: "audio"; id: string; data: string; current: boolean }
  | { type: "start"; id: string };

const listeners = new Map<string, Listener>();
const audioListeners = new Set<(ev: SystemAudioEvent) => void>();
let eventHooked = false;

/** 订阅原生系统 TTS 的实时 PCM 分片（base64 16bit 小端单声道）与每句开始事件，用于按句对齐频谱 */
export function subscribeSystemTtsAudio(listener: (ev: SystemAudioEvent) => void): () => void {
  audioListeners.add(listener);
  const update = () => bridge()?.setSpectrumEnabled?.(!document.hidden && audioListeners.size > 0);
  document.addEventListener("visibilitychange", update);
  update();
  return () => {
    audioListeners.delete(listener);
    document.removeEventListener("visibilitychange", update);
    update();
  };
}

declare global {
  interface Window {
    __BBTts?: NativeTtsBridge;
    __bbTtsEvent?: (ev: TtsEvent) => void;
  }
}

function bridge(): NativeTtsBridge | null {
  if (typeof window === "undefined") return null;
  const b = window.__BBTts;
  if (!b) return null;
  if (!eventHooked) {
    eventHooked = true;
    window.__bbTtsEvent = (ev) => {
      if (!ev || !ev.id) return;
      const fn = listeners.get(ev.id.split(":")[0]);
      if (fn) fn(ev);
    };
  }
  return b;
}

/** 当前端有没有系统 TTS 通道（只有 Android 有） */
export function systemTtsAvailable(): boolean {
  return bridge() !== null;
}

/** 打开 Android 系统设置里的「文字转语音输出」页面 */
export function openSystemTtsSettings(): boolean {
  const b = bridge();
  if (!b?.openSettings) return false;
  try {
    b.openSettings();
    return true;
  } catch {
    return false;
  }
}

function parseInfo(raw: string): SystemTtsInfo | null {
  try {
    const o = JSON.parse(raw) as Partial<SystemTtsInfo> & { error?: unknown };
    return {
      ok: o.ok !== false,
      ready: Boolean(o.ready),
      error: typeof o.error === "string" && o.error ? o.error : null,
      engine: typeof o.engine === "string" ? o.engine : undefined,
      engineLabel: typeof o.engineLabel === "string" ? o.engineLabel : undefined,
      voices: Array.isArray(o.voices) ? (o.voices as SystemVoiceInfo[]) : [],
      zhVoices: typeof o.zhVoices === "number" ? o.zhVoices : undefined,
      totalVoices: typeof o.totalVoices === "number" ? o.totalVoices : undefined,
    };
  } catch {
    return null;
  }
}

/** 读一次当前状态（不做等待） */
export function systemTtsInfo(): SystemTtsInfo | null {
  const b = bridge();
  if (!b) return null;
  try {
    return parseInfo(b.info());
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 等系统 TTS 引擎初始化完成。
 * 首次调用会触发原生 TextToSpeech 绑定（异步，通常 0.2–2 秒）。
 * 上次初始化失败过时会先让原生重试一次（用户可能刚装了引擎）。
 */
export async function waitSystemTtsInfo(timeoutMs = 12000): Promise<SystemTtsInfo | null> {
  const b = bridge();
  if (!b) return null;
  const t0 = Date.now();
  let retried = false;
  for (;;) {
    const info = systemTtsInfo();
    if (!info) return null;
    if (info.ready) return info;
    if (info.error) {
      if (!retried) {
        retried = true;
        try {
          b.retry?.();
        } catch {
          // ignore
        }
        await sleep(300);
        continue;
      }
      return info;
    }
    if (Date.now() - t0 > timeoutMs) {
      return { ...info, error: "系统 TTS 引擎初始化超时，请检查系统的「文字转语音」引擎设置" };
    }
    await sleep(250);
  }
}

const WATCHDOG_MS = 10000;

/**
 * 系统 TTS 播放器：接口与 TtsPlayer 完全一致，Reader 可以无差别替换。
 */
export class SystemTtsPlayer implements TtsPlayerLike {
  private cfg: TtsConfig;
  private items: SpeakItem[] = [];
  private idx = 0;
  /** 当前句已念到的字符偏移（暂停时记下，继续时传给 speak 续读） */
  private offset = 0;
  private token = 0;
  private curId = "";
  private phase: PlayerState = "idle";
  private watchdog: number | null = null;

  onIndex?: (item: SpeakItem, index: number) => void;
  onState?: (state: PlayerState) => void;
  onEnd?: () => void;
  onError?: (msg: string) => void;
  onNearEnd?: () => void;

  constructor(cfg: TtsConfig) {
    this.cfg = cfg;
    this.policy = profile(cfg);
    bridge();
  }

  get state(): PlayerState {
    return this.phase;
  }

  readonly isSystem = true;
  readonly audioElement: HTMLAudioElement | null = null;

  private policy: ReturnType<typeof profile>;
  private refreshRules = () => {
    if (this.cfg.readingMode !== "raw")
      this.setConfig({ ...this.cfg, readingMode: readingModeFor("system") });
  };

  private queueStart = 0;

  setConfig(cfg: TtsConfig) {
    const policy = profile(cfg);
    const changed = policy.signature !== this.policy.signature || JSON.stringify(cfg) !== JSON.stringify(this.cfg);
    this.cfg = cfg;
    this.policy = policy;
    if (changed && this.curId) bridge()?.drainQueue?.(this.curId.split(":")[0]);
  }

  async warm(_texts: string[]): Promise<void> {
    // 系统引擎边合边播，没有可提前缓存的音频
  }

  start(items: SpeakItem[], from = 0, paused = false) {
    this.stop();
    this.policy = profile(this.cfg);
    window.addEventListener("boobox-readings", this.refreshRules);
    this.items = items;
    this.idx = Math.max(0, from);
    this.offset = 0;
    if (paused) this.setPhase("paused");
    else this.speakCurrent();
  }

  pause() {
    if (this.phase !== "playing" && this.phase !== "buffering") return;
    this.token += 1;
    this.clearWatchdog();
    let off = this.offset;
    if (this.curId) {
      try {
        const o = bridge()?.offsetOf(this.curId) ?? 0;
        if (o > off) off = o;
      } catch {
        // 拿不到字位就从头续读本句
      }
      listeners.delete(this.curId.split(":")[0]);
      this.curId = "";
    }
    try {
      bridge()?.stop();
    } catch {
      // ignore
    }
    this.offset = off;
    this.setPhase("paused");
  }

  resume() {
    if (this.phase !== "paused") return;
    this.speakCurrent();
  }

  stop() {
    window.removeEventListener("boobox-readings", this.refreshRules);
    this.token += 1;
    this.clearWatchdog();
    if (this.curId) {
      listeners.delete(this.curId.split(":")[0]);
      this.curId = "";
    }
    try {
      bridge()?.stop();
    } catch {
      // ignore
    }
    this.items = [];
    this.idx = 0;
    this.offset = 0;
    this.setPhase("idle");
  }

  private setPhase(p: PlayerState) {
    this.phase = p;
    this.onState?.(p);
  }

  private clearWatchdog() {
    if (this.watchdog !== null) {
      window.clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  private armWatchdog(my: number) {
    this.clearWatchdog();
    this.watchdog = window.setTimeout(() => {
      this.watchdog = null;
      if (my !== this.token) return;
      this.fail(my, "系统 TTS 10 秒没有响应：请检查系统「文字转语音」引擎是否正常，或换一个本地音色。");
    }, WATCHDOG_MS);
  }

  private handleEvent(my: number, id: string, ev: TtsEvent) {
    if (my !== this.token) return;
    if (ev.type === "audio") {
      if (ev.data && this.phase !== "paused" && this.phase !== "idle") {
        for (const listener of audioListeners) {
          try { listener({ type: "audio", id: ev.id, data: ev.data, current: ev.id === this.curId && this.phase === "playing" }); } catch { /* 频谱异常不影响朗读 */ }
        }
      }
      return;
    }
    const offset = Number(ev.id.split(":")[1] || 0);
    const current = this.queueStart + offset;
    if (current > this.idx && current < this.items.length) {
      this.idx = current;
      this.offset = 0;
      this.curId = ev.id;
      this.onIndex?.(this.items[current], current);
    }
    if (ev.type === "start") {
      this.clearWatchdog();
      if (this.phase !== "playing") this.setPhase("playing");
      for (const listener of audioListeners) {
        try { listener({ type: "start", id: ev.id }); } catch { /* 频谱异常不影响朗读 */ }
      }
      if (this.items.length - this.idx <= 2) this.onNearEnd?.();
      return;
    }
    if (ev.type === "interrupted") {
      this.pause();
      return;
    }
    if (ev.type === "done") {
      this.clearWatchdog();
      listeners.delete(id);
      this.curId = "";
      this.idx += 1;
      this.offset = 0;
      if (this.idx >= this.items.length) {
        this.setPhase("idle");
        window.removeEventListener("boobox-readings", this.refreshRules);
        this.onEnd?.();
      } else {
        this.speakCurrent();
      }
      return;
    }
    if (ev.type === "error") {
      this.fail(my, ev.message || "系统 TTS 朗读出错");
    }
  }

  private fail(my: number, msg: string) {
    if (my !== this.token) return;
    window.removeEventListener("boobox-readings", this.refreshRules);
    this.token += 1;
    this.clearWatchdog();
    if (this.curId) {
      listeners.delete(this.curId.split(":")[0]);
      this.curId = "";
    }
    try {
      bridge()?.stop();
    } catch {
      // ignore
    }
    this.items = [];
    this.idx = 0;
    this.offset = 0;
    this.setPhase("idle");
    this.onError?.(msg);
  }

  private windowAt(start: number) {
    const lines: string[] = [];
    let length = 0;
    for (let i = start; i < this.items.length && length < 160; i++) {
      lines.push(this.items[i].text);
      length += this.items[i].text.length + 1;
    }
    return lines;
  }

  private pronounce(text: string) {
    return this.policy.mode === "raw" ? text : spokenSymbols(correctReading(text, this.policy.rules));
  }

  private async speakCurrent() {
    const b = bridge();
    const my = ++this.token;
    if (!b) {
      this.fail(my, "当前不是 Android 环境，无法使用系统 TTS");
      return;
    }
    if (this.idx >= this.items.length) {
      this.setPhase("idle");
      window.removeEventListener("boobox-readings", this.refreshRules);
      this.onEnd?.();
      return;
    }
    let item = this.items[this.idx];
    // 暂停前刚好念完这一句（游标停在末尾）→ 直接进入下一句
    while (this.offset >= this.pronounce(item.text).trimEnd().length) {
      this.idx += 1;
      this.offset = 0;
      if (this.idx >= this.items.length) {
        this.setPhase("idle");
        window.removeEventListener("boobox-readings", this.refreshRules);
        this.onEnd?.();
        return;
      }
      item = this.items[this.idx];
    }
    const id = `t${my}-${Date.now().toString(36)}-${this.idx}`;
    this.queueStart = this.idx;
    this.curId = id;
    listeners.set(id, (ev) => this.handleEvent(my, id, ev));
    this.setPhase("buffering");
    this.onIndex?.(item, this.idx);
    try {
      const {voice, speed, pitch} = this.cfg;
      let texts: string[];
      if (this.policy.semantic) {
        const lines = b.speakChapter ? this.windowAt(this.idx) : [item.text];
        texts = await prepareSystemLines(lines, this.cfg);
        if (my !== this.token) return;
        const next = this.windowAt(this.idx + lines.length);
        if (next.length && b.speakChapter) void prepareSystemLines(next, this.cfg).catch(() => {});
      } else {
        texts = (b.speakChapter ? this.items.slice(this.idx) : [item])
          .map(it => this.pronounce(it.text));
      }
      // 纠错可删除整行。分批提交，保持 Android 回调序号与原文一一对应。
      const empty = texts.findIndex(text => !text.trim());
      if (empty === 0) {
        listeners.delete(id);
        this.curId = "";
        this.idx++;
        this.offset = 0;
        return void this.speakCurrent();
      }
      if (empty > 0) texts.length = empty;
      this.armWatchdog(my);
      if (b.speakChapter) {
        b.speakChapter(id,JSON.stringify(texts),voice || "",speed || 1,this.offset,pitch ?? 1);
      } else {
        b.speak(id,texts[0],voice || "",speed || 1,this.offset,pitch ?? 1);
      }
    } catch (e) {
      this.fail(my, `调用系统 TTS 失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
