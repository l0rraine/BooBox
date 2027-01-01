import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: `export * from "./src/lib/zonosCore";
export { ZONOS_LANGUAGES, zonosLanguageLabel } from "./src/lib/zonosLanguages";
export { voiceLabel } from "./src/lib/listening";
export { readerTtsConfig } from "./src/lib/tts";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "iife",
  globalName: "zonos",
}).outputFiles[0].text;

const window = Object.assign(new EventTarget(), { __TAURI_INTERNALS__: { invoke: async () => null } });
const context = vm.createContext({
  window,
  Event,
  EventTarget,
  CustomEvent: class CustomEvent extends Event { constructor(type, init) { super(type); this.detail = init?.detail; } },
  document: new EventTarget(),
  navigator: {},
  setTimeout,
  clearTimeout,
  console,
  btoa: globalThis.btoa,
  atob: globalThis.atob,
});
vm.runInContext(bundle, context);
const z = context.zonos;

test("默认请求对齐官方 generation.json 与音色引用", () => {
  const body = z.buildZonosRequest("长街尽头，雨停了。", "meilin");
  assert.equal(body.text, "长街尽头，雨停了。");
  assert.equal(body.speaker_embedding_id, "meilin");
  assert.equal(body.speaker_mode, "reference");
  assert.equal(body.language, "cmn");
  assert.equal(body.stream, false);
  assert.equal(body.format, "pcm");
  assert.equal(body.temperature, 0.75);
  assert.equal(body.topk, 80);
  assert.equal(body.top_p, 0.69);
  assert.equal(body.min_p, 0);
  assert.equal(body.repetition_penalty, 2.4);
  assert.equal(body.repetition_window, 96);
  assert.equal(body.repetition_codebooks, 6);
  assert.equal(body.seed, 42);
  assert.equal(body.silence_prefill_frames, 3);
  assert.equal(body.start_immediately, false);
  assert.equal(body.decode_context, false);
  assert.equal(body.laci, true);
  assert.equal(body.short_text, "auto");
  assert.equal(body.speaker_cfg_scale, 1);
  assert.equal(body.fade_out_ms, 0);
  assert.equal("max_tokens" in body, false);
  assert.equal("headroom_db" in body, false);
  assert.equal("controls" in body, false);
  assert.equal("condition_values" in body, false);
  assert.equal("controls_cfg_scale" in body, false);
});

test("立即起读时静音预填充默认交给引擎清零，显式修改才发送", () => {
  const auto = z.buildZonosRequest("你好。", "haoran", { startImmediately: true });
  assert.equal(auto.start_immediately, true);
  assert.equal("silence_prefill_frames" in auto, false);
  const explicit = z.buildZonosRequest("你好。", "haoran", { startImmediately: true, silencePrefillFrames: 8 });
  assert.equal(explicit.silence_prefill_frames, 8);
  const off = z.buildZonosRequest("你好。", "haoran", { silencePrefillFrames: 0 });
  assert.equal(off.silence_prefill_frames, 0);
});

test("所有可调参数都会映射到请求字段", () => {
  const body = z.buildZonosRequest("Hello world.", "haoran", {
    temperature: 0.9,
    topK: 120,
    topP: 0.8,
    minP: 0.03,
    repetitionPenalty: 2.1,
    repetitionWindow: 128,
    repetitionCodebooks: 8,
    seed: 12345,
    maxTokens: 600,
    silencePrefillFrames: 5,
    startImmediately: false,
    decodeContext: true,
    decodeContextFrames: 45,
    laci: false,
    shortText: "off",
    speakerMode: "embedding",
    speakerCfgScale: 1.5,
    controlsCfgScale: 2,
    conditionValues: { loudness: -22, fmax: 15000, speakingRate: 12.5 },
    headroomDb: 2.5,
    fadeOutMs: 120,
    stream: true,
    streamDecode: "whole",
    streamCodebooks: 4,
    streamCodebooksScope: "all",
    language: "en_us",
  });
  assert.equal(body.temperature, 0.9);
  assert.equal(body.topk, 120);
  assert.equal(body.top_p, 0.8);
  assert.equal(body.min_p, 0.03);
  assert.equal(body.repetition_penalty, 2.1);
  assert.equal(body.repetition_window, 128);
  assert.equal(body.repetition_codebooks, 8);
  assert.equal(body.seed, 12345);
  assert.equal(body.max_tokens, 600);
  assert.equal(body.silence_prefill_frames, 5);
  assert.equal(body.decode_context, true);
  assert.equal(body.decode_context_frames, 45);
  assert.equal(body.laci, false);
  assert.equal(body.short_text, "off");
  assert.equal(body.speaker_mode, "embedding");
  assert.equal(body.speaker_cfg_scale, 1.5);
  assert.equal(body.controls_cfg_scale, 2);
  assert.deepEqual({ ...body.condition_values }, { loudness: -22, fmax: 15000, speaking_rate: 12.5 });
  assert.equal(body.headroom_db, 2.5);
  assert.equal(body.fade_out_ms, 120);
  assert.equal(body.stream, true);
  assert.equal(body.stream_decode, "whole");
  assert.equal(body.stream_codebooks, 4);
  assert.equal(body.stream_codebooks_scope, "all");
  assert.equal(body.language, "en_us");
  assert.equal("controls_cfg_scale" in z.buildZonosRequest("x", "meilin", { speakerMode: "reference", controlsCfgScale: 2 }), false);
});

test("风格控制按模式换算成原始剂量，raw 方向在精确克隆下自动丢弃", () => {
  const embedding = z.buildZonosRequest("测试", "meilin", {
    speakerMode: "embedding",
    controlValues: {
      gender: 2,
      pace: -1.5,
      "accent:british": 1.5,
      happy: 4,
      deep: 3,
    },
  });
  assert.deepEqual({ ...embedding.controls }, {
    "identity.gender": 2,
    "delivery.tempo": -1.5,
    "accents_en.british": 1.5,
    "emotions.happy": 4,
    "texture.deep": 3,
  });
  const reference = z.buildZonosRequest("测试", "meilin", {
    speakerMode: "reference",
    controlValues: { gender: 2, pace: 1, "accent:british": 1, happy: 2, deep: 3 },
  });
  assert.deepEqual({ ...reference.controls }, {
    "delivery.tempo": 1,
    "emotions.happy": 2,
  });
  const none = z.buildZonosRequest("测试", "meilin", {
    speakerMode: "reference",
    controlValues: { gender: 2, deep: 3 },
  });
  assert.equal("controls" in none, false);
});

test("控制保持量只在非 1 或显式设置起止时间时发送", () => {
  const constant = z.buildZonosRequest("测试", "meilin", {
    speakerMode: "embedding",
    controlValues: { happy: 2 },
    steerHold: 1,
  });
  assert.equal("steer_hold" in constant, false);
  const released = z.buildZonosRequest("测试", "meilin", {
    speakerMode: "embedding",
    controlValues: { happy: 2 },
    steerHold: 0.4,
    steerOnsetSeconds: 2,
    steerRampSeconds: 1.5,
  });
  assert.equal(released.steer_hold, 0.4);
  assert.equal(released.steer_onset_seconds, 2);
  assert.equal(released.steer_ramp_seconds, 1.5);
});

test("双音色混合只在音色设计模式且 A/B 不同时生效", () => {
  const blend = z.buildZonosRequest("测试", "meilin", {
    speakerMode: "embedding",
    blendVoiceA: "meilin",
    blendVoiceB: "haoran",
    blendT: 0.25,
  });
  assert.equal("speaker_embedding_id" in blend, false);
  assert.equal(blend.speaker_blend_embedding_id_a, "meilin");
  assert.equal(blend.speaker_blend_embedding_id_b, "haoran");
  assert.equal(blend.speaker_blend_t, 0.25);
  const same = z.buildZonosRequest("测试", "meilin", {
    speakerMode: "embedding",
    blendVoiceA: "meilin",
    blendVoiceB: "meilin",
  });
  assert.equal(same.speaker_embedding_id, "meilin");
  assert.equal("speaker_blend_embedding_id_a" in same, false);
  const reference = z.buildZonosRequest("测试", "meilin", {
    speakerMode: "reference",
    blendVoiceA: "meilin",
    blendVoiceB: "haoran",
  });
  assert.equal(reference.speaker_embedding_id, "meilin");
  assert.equal("speaker_blend_embedding_id_a" in reference, false);
});

test("语速重采样、PCM 解码与 16bit WAV 编码", () => {
  const input = new Float32Array([0, 0.5, 1, 1.5]);
  const fast = z.applyZonosSpeed(input, 2);
  assert.equal(fast.length, 2);
  assert.ok(Math.abs(fast[0] - 0) < 1e-6);
  assert.ok(Math.abs(fast[1] - 1) < 1e-6);
  const same = z.applyZonosSpeed(input, 1);
  assert.equal(same, input);

  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat32(0, 0.25, true);
  view.setFloat32(4, -0.5, true);
  const samples = z.float32FromPcm(buffer);
  assert.deepEqual([...samples], [0.25, -0.5]);

  const wav = z.encodeWavBase64(new Float32Array([0, 0.5, -0.5, 1]), 44100);
  const bytes = Buffer.from(wav, "base64");
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
  assert.equal(bytes.readUInt16LE(20), 1);
  assert.equal(bytes.readUInt16LE(22), 1);
  assert.equal(bytes.readUInt32LE(24), 44100);
  assert.equal(bytes.readUInt16LE(34), 16);
  assert.equal(bytes.toString("ascii", 36, 40), "data");
  assert.equal(bytes.readUInt32LE(40), 8);
  assert.equal(bytes.readInt16LE(44), 0);
  assert.equal(bytes.readInt16LE(46), Math.round(0.5 * 32767));
  assert.equal(bytes.readInt16LE(48), Math.round(-0.5 * 32767));
  assert.equal(bytes.readInt16LE(50), 32767);
});

test("语言表、音色名与朗读配置", () => {
  assert.equal(z.ZONOS_LANGUAGES.length, 44);
  assert.equal(z.ZONOS_LANGUAGES[0].code, "en_us");
  assert.ok(z.ZONOS_LANGUAGES.some((l) => l.code === "cmn" && l.zh.includes("中文")));
  assert.equal(z.zonosLanguageLabel("cmn"), "中文（普通话） · cmn");
  assert.equal(z.voiceLabel("zonos3", "meilin"), "梅琳 · 中文女声");
  assert.equal(z.voiceLabel("zonos3", "haoran"), "浩然 · 中文男声");
  assert.equal(z.voiceLabel("zonos3", "我的克隆音色"), "我的克隆音色");
  const cfg = z.readerTtsConfig({
    ttsProvider: "zonos3",
    ttsVoice: "meilin",
    ttsSpeeds: { zonos3: 1.25 },
    ttsZonos: { temperature: 0.9, language: "cmn" },
  });
  assert.equal(cfg.provider, "zonos3");
  assert.equal(cfg.voice, "meilin");
  assert.equal(cfg.speed, 1.25);
  assert.equal(cfg.zonos.temperature, 0.9);
});

test("WebGPU 不可用和模型缺失的错误文案", () => {
  assert.match(z.friendlyZonosError(new Error("WebGPU is not available in this browser")), /不支持 WebGPU/);
  assert.match(z.friendlyZonosError(new Error("failed to fetch http://127.0.0.1:1/models/backbone/manifest.json: 404")), /模型文件不完整/);
  assert.equal(z.friendlyZonosError(new Error("ZONOS3 合成失败：unknown voice 'x'")), "ZONOS3 合成失败：unknown voice 'x'");
});
