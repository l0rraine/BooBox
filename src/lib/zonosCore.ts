/**
 * ZONOS3-Mini 的纯前端逻辑（不碰 Tauri / WebGPU，方便单测）：
 * 参数合并、`/v2/generate` 请求构造、风格控制换算、44.1kHz PCM → 16bit WAV、语速重采样。
 */
import metaRaw from "./zonosControls.json";
import { ZONOS_PARAMS_DEFAULT, type ZonosParams } from "./types";

export interface ZonosControlMeta {
  id: string;
  group: string;
  label: string;
  type: "bipolar" | "unipolar";
  poles?: [string, string] | null;
  map: Record<string, Record<string, number>> | Record<string, number>;
  range: [number, number];
  safe: [number, number];
  effect?: string;
  spanOnly?: boolean;
  accent?: boolean;
}

export interface ZonosControlsMeta {
  groups: { id: string; label: string; hue: string }[];
  controls: ZonosControlMeta[];
  presets: Record<string, Record<string, number>>;
  setSpaces: Record<string, string>;
  accentTabs: string[];
}

export const ZONOS_CONTROLS_META = metaRaw as unknown as ZonosControlsMeta;

const ZONOS_VOICE_LABELS: Record<string, string> = {
  meilin: "梅琳 · 中文女声",
  haoran: "浩然 · 中文男声",
};

export function zonosVoiceLabel(id: string): string {
  return ZONOS_VOICE_LABELS[id] ?? id;
}

export const ZONOS_DEFAULT_VOICE = "meilin";

/**
 * 浏览器版引擎不做文本规范化（数字、日期、货币、单位等原样进 tokenizer），合成前复用 Rust 侧的中文 TN。
 * 没有 Tauri 后端或调用失败时保留原文。
 */
export async function normalizeZonosText(
  text: string,
  invokeFn?: (cmd: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<string> {
  if (!invokeFn) return text;
  try {
    const out = await invokeFn("tts_normalize_zh", { text });
    return typeof out === "string" && out.trim() ? out : text;
  } catch {
    return text;
  }
}

/** 某个方向是否能在精简模型（固定参考码精确克隆）下使用：raw 空间方向属于音色设计，不开放 */
export function controlAllowed(dirId: string): boolean {
  const set = dirId.split(".")[0];
  const space = ZONOS_CONTROLS_META.setSpaces[set];
  if (!space) return true;
  return space !== "raw";
}

/** 界面控制项在精简模型下是否可用（映射到的每个方向都允许） */
export function controlUsable(c: ZonosControlMeta): boolean {
  if (c.accent) {
    return Object.keys(c.map as Record<string, number>).every(controlAllowed);
  }
  const map = c.map as Record<string, Record<string, number>>;
  return [map["+"], map["-"]].every(m => !m || Object.keys(m).every(controlAllowed));
}

/** 当前（精确克隆）模式下可用的风格控制项 */
export function usableZonosControls(): ZonosControlMeta[] {
  return ZONOS_CONTROLS_META.controls.filter(c => !c.spanOnly && controlUsable(c));
}

// 风格仅改变表达和情绪。重选时重置影响声音的参数，保留缓存、流式开关等播放偏好。
export const ZONOS_STYLES: { label: string; hint: string; controlValues: Record<string, number> }[] = [
  { label: "有声书", hint: "语气自然，保留段落里的停顿和转折，适合长篇旁白。", controlValues: {} },
  { label: "轻柔", hint: "收敛重音，语气更平静，适合睡前听书。", controlValues: { calm: 3, arousal: -1.5 } },
  { label: "明快", hint: "语调明亮，起伏更鲜明，适合轻松对白。", controlValues: { valence: 1.5, lively: 2 } },
  { label: "深情", hint: "语气有起伏，节奏稍缓，适合内心独白。", controlValues: { sad: 1, lively: 3, pace: -0.25 } },
];

export function zonosStylePatch(style: typeof ZONOS_STYLES[number]) {
  const { temperature, topK, topP, minP, repetitionPenalty, repetitionWindow, repetitionCodebooks,
    seed, decodeContext, decodeContextFrames, laci, speakerCfgScale, conditionValues,
    silencePrefillFrames, startImmediately, shortText } = ZONOS_PARAMS_DEFAULT;
  return { temperature, topK, topP, minP, repetitionPenalty, repetitionWindow, repetitionCodebooks,
    seed, decodeContext, decodeContextFrames, laci, speakerCfgScale, conditionValues: { ...conditionValues },
    silencePrefillFrames, startImmediately, shortText, controlValues: { ...style.controlValues } };
}

export function activeZonosStyle(p: ZonosParams) {
  return ZONOS_STYLES.find(style => {
    const patch = zonosStylePatch(style);
    const { conditionValues, controlValues, ...fields } = patch;
    return (Object.keys(fields) as (keyof typeof fields)[]).every(k => p[k] === fields[k])
      && (Object.keys(conditionValues) as (keyof typeof conditionValues)[]).every(k => p.conditionValues[k] === conditionValues[k])
      && Object.keys(p.controlValues).length === Object.keys(controlValues).length
      && Object.entries(controlValues).every(([k, v]) => p.controlValues[k] === v);
  });
}

// 旧版预设没有标识，按完整采样组合识别，用户自定义控制和声学条件优先。
const legacyStyles = [
  [0.75, 80, 0.69, 0, 2.4, 0], [0.6, 60, 0.6, 0, 2.4, 0],
  [0.9, 100, 0.8, 0.02, 2.2, 2], [0.8, 90, 0.72, 0.01, 2.3, 2],
  [0.85, 80, 0.72, 0.05, 2, 3], [0.78, 80, 0.7, 0.02, 2.3, 3],
];

export function mergeZonosParams(raw?: Partial<ZonosParams> | null): ZonosParams {
  const p = { ...ZONOS_PARAMS_DEFAULT, ...(raw ?? {}) };
  p.conditionValues = {
    ...ZONOS_PARAMS_DEFAULT.conditionValues,
    ...(raw?.conditionValues ?? {}),
  };
  if (!raw?.presetVersion) {
    const values = [p.temperature, p.topK, p.topP, p.minP, p.repetitionPenalty];
    const legacy = legacyStyles.find(row => values.every((v, i) => Math.abs(v - row[i]) < 1e-6));
    if (legacy) {
      const { temperature, topK, topP, minP, repetitionPenalty } = ZONOS_PARAMS_DEFAULT;
      Object.assign(p, { temperature, topK, topP, minP, repetitionPenalty });
      if (!Object.keys(p.controlValues ?? {}).length) p.controlValues = ZONOS_STYLES[legacy[5]].controlValues;
    }
    p.conditionValues.speakingRate ??= 13;
  }
  if ((raw?.presetVersion ?? 0) < 2) {
    const c = p.controlValues;
    if (c?.sad === 2.5 && c.lively === 1 && Object.keys(c).length === 2) {
      p.controlValues = ZONOS_STYLES[3].controlValues;
    }
    p.presetVersion = 2;
  }
  // 丢掉旧版本遗留的不可用控制项（音色设计方向的 raw 控制、口音项、span-only 项）
  const usable = new Set(usableZonosControls().map(c => c.id));
  const controls = p.controlValues;
  p.controlValues = {};
  for (const [id, value] of Object.entries(controls ?? {})) {
    if (usable.has(id) && Number.isFinite(value) && value) p.controlValues[id] = value;
  }
  return p;
}

function clamp(v: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

/** 界面控制值（含 `accent:<id>`）→ 请求里的原始 controls（`<set>.<direction>` → dose） */
export function controlsToDoses(values: Record<string, number> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  const add = (map: Record<string, number>, scale: number) => {
    for (const [id, w] of Object.entries(map)) {
      if (!Number.isFinite(w) || !controlAllowed(id)) continue;
      out[id] = (out[id] ?? 0) + w * scale;
    }
  };
  for (const c of ZONOS_CONTROLS_META.controls) {
    const v = clamp(Number(values?.[c.id] ?? 0), c.range[0], c.range[1], 0);
    if (!v || c.spanOnly) continue;
    if (c.accent) {
      const map = c.map as Record<string, number>;
      if (controlUsable(c)) add(map, v);
      continue;
    }
    const map = c.map as Record<string, Record<string, number>>;
    const plus = map["+"];
    const minus = map["-"];
    if (!controlUsable(c)) continue;
    if (v > 0 && plus) add(plus, v);
    else if (v < 0 && minus) add(minus, -v);
  }
  for (const id of Object.keys(out)) {
    out[id] = Math.round(out[id] * 1e4) / 1e4;
    if (!out[id]) delete out[id];
  }
  return out;
}

export interface ZonosPauses { markers: string[]; seconds: number[] }

/** 只改送模文本。短对白留给引擎的 short_text 补句逻辑。 */
export function zonosNarration(text: string, pauses?: ZonosPauses | null) {
  const closest = (target: number, max: number) => {
    let marker = "", distance = Infinity;
    pauses?.seconds.forEach((s, i) => {
      if (s > 0 && s <= max && Math.abs(s - target) < distance && pauses.markers[i]) {
        distance = Math.abs(s - target);
        marker = pauses.markers[i];
      }
    });
    return marker;
  };
  const comma = closest(0.2, 0.32);
  const result = text.split(/[\r\n]+/).map(line => {
    let s = line.trim();
    if (!/\p{Script=Han}/u.test(s)) return s;
    s = s.replace(/[，,]\s*(?=[^\s，,。！？；…])/gu, (mark, i) => {
      if (/[0-9０-９]/.test(s[i - 1]) && /[0-9０-９]/.test(s[i + 1])) return mark;
      return "，" + (comma || " ");
    });
    // 音素组以 U+E001 收尾，视同字词结尾，补句号避免整段旁白被吞掉句末停顿。
    return s.replace(/([\p{L}\p{N}\uE001])([”’」』）】"']*)$/u, "$1。$2");
  }).join("\n").trim();
  if ((result.match(/\p{Script=Han}/gu)?.length ?? 0) < 10) return result;
  return result + (/[，,]$/.test(result) ? comma : closest(0.3, 0.45));
}

/** ZIP 音色直接随请求传入，不需要重新加载模型或现场克隆。 */
export type ZonosVoicePrompt = { reference: number[][] } | { embedding: string };

export function applyZonosVoice(body: Record<string, unknown>, prompt: ZonosVoicePrompt) {
  delete body.speaker_embedding_id;
  if ("reference" in prompt) {
    body.speaker_reference_codes = prompt.reference;
  } else {
    body.speaker_mode = "embedding";
    body.speaker_embedding_base64 = prompt.embedding;
    body.speaker_embedding_name = "voice.npy";
    delete body.decode_context;
    delete body.decode_context_frames;
  }
}

/** 构造 `/v2/generate` 请求体（音色模式、采样、静音预填充、LACI、条件、风格控制等） */
export function buildZonosRequest(
  text: string,
  voice: string,
  raw?: Partial<ZonosParams> | null,
): Record<string, unknown> {
  const p = mergeZonosParams(raw);
  const body: Record<string, unknown> = {
    text,
    speaker_embedding_id: voice || ZONOS_DEFAULT_VOICE,
    // 精简模型固定参考码精确克隆；只保留中文朗读（cmn）
    speaker_mode: "reference",
    language: "cmn",
    stream: !!p.stream,
    format: "pcm",
    temperature: clamp(p.temperature, 0, 2, 0.75),
    topk: Math.round(clamp(p.topK, 1, 1024, 80)),
    top_p: clamp(p.topP, 0, 1, 0.69),
    min_p: clamp(p.minP, 0, 1, 0),
    repetition_penalty: clamp(p.repetitionPenalty, 0.5, 4, 2.4),
    repetition_window: Math.round(clamp(p.repetitionWindow, 0, 512, 96)),
    repetition_codebooks: Math.round(clamp(p.repetitionCodebooks, 0, 10, 6)),
    seed: Math.round(clamp(p.seed, 0, 4294967295, 42)) >>> 0,
    start_immediately: !!p.startImmediately,
    decode_context: !!p.decodeContext,
    laci: !!p.laci,
    short_text: p.shortText === "off" ? "off" : "auto",
    speaker_cfg_scale: p.laci ? 1 : clamp(p.speakerCfgScale, 0, 10, 1),
    fade_out_ms: clamp(p.fadeOutMs, 0, 5000, 0),
  };
  // 立即起读时引擎默认把静音预填充降到 0；只有用户显式改过静音帧才发送。
  if (!(p.startImmediately && p.silencePrefillFrames === 3)) {
    body.silence_prefill_frames = Math.round(clamp(p.silencePrefillFrames, 0, 30, 3));
  }
  if (p.maxTokens > 0) {
    body.max_tokens = Math.round(clamp(p.maxTokens, 1, 2000, 2000));
  }
  if (p.decodeContext) {
    body.decode_context_frames = Math.round(clamp(p.decodeContextFrames, 1, 450, 30));
  }
  if (p.headroomDb !== null && p.headroomDb !== undefined) {
    body.headroom_db = clamp(p.headroomDb, 0, 24, 3);
  }
  if (p.stream) {
    body.stream_decode = p.streamDecode === "whole" ? "whole" : "prefix";
    body.stream_codebooks = Math.round(clamp(p.streamCodebooks, 1, 10, 1));
    body.stream_codebooks_scope = p.streamCodebooksScope === "all" ? "all" : "first";
  }
  const cond: Record<string, number> = {};
  const cv = p.conditionValues;
  if (cv.loudness !== null && cv.loudness !== undefined && Number.isFinite(cv.loudness)) cond.loudness = cv.loudness;
  if (cv.fmax !== null && cv.fmax !== undefined && Number.isFinite(cv.fmax)) cond.fmax = cv.fmax;
  if (cv.speakingRate !== null && cv.speakingRate !== undefined && Number.isFinite(cv.speakingRate)) {
    cond.speaking_rate = cv.speakingRate;
  }
  if (Object.keys(cond).length) body.condition_values = cond;

  const doses = controlsToDoses(p.controlValues);
  // 精简模型没有 steer_release，忽略旧设置中的释放曲线。
  if (Object.keys(doses).length) body.controls = doses;
  return body;
}

/** 引擎返回的 float32 小端单声道 PCM → Float32Array */
export function float32FromPcm(buffer: ArrayBuffer): Float32Array {
  const n = Math.floor(buffer.byteLength / 4);
  const out = new Float32Array(n);
  const view = new DataView(buffer);
  for (let i = 0; i < n; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

/** 与 Rust 侧 `apply_speed` 相同的线性重采样：加速会同时升高音调 */
export function applyZonosSpeed(samples: Float32Array, speed: number): Float32Array {
  const s = clamp(speed, 0.5, 2, 1);
  if (Math.abs(s - 1) < 0.01 || samples.length < 4) return samples;
  const nOut = Math.max(1, Math.round(samples.length / s));
  const out = new Float32Array(nOut);
  const last = samples.length - 1;
  for (let i = 0; i < nOut; i++) {
    const pos = i * s;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const a = samples[Math.min(i0, last)];
    const b = samples[Math.min(i0 + 1, last)];
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 16bit 单声道 WAV（与 Rust 侧 `wav_data_url` 的头结构一致） */
export function encodeWavBase64(samples: Float32Array, rate: number): string {
  const n = samples.length;
  const bytes = new Uint8Array(44 + n * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + n * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] || 0));
    view.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }
  return bytesToBase64(bytes);
}

export function encodeWavDataUrl(samples: Float32Array, rate: number): string {
  return `data:audio/wav;base64,${encodeWavBase64(samples, rate)}`;
}

/** 引擎错误转成用户能看懂的中文提示 */
export function friendlyZonosError(error: unknown): string {
  const raw = error && typeof error === "object" && "message" in error
    ? String((error as { message: unknown }).message)
    : String(error);
  if (/WebGPU is not available|navigator\.gpu|GPUAdapter|no adapter|requestAdapter/i.test(raw)) {
    return "当前设备的 WebView 不支持 WebGPU，无法运行 ZONOS3-Mini。";
  }
  if (/failed to fetch|404|Not Found/i.test(raw) && /manifest|backbone|zac|voices|models/i.test(raw)) {
    return "ZONOS3-Mini 模型文件不完整，请重新下载或导入模型。";
  }
  return raw;
}
