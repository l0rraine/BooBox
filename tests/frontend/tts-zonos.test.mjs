import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: `export * from "./src/lib/zonosCore";
export * from "./src/lib/zonosAudio";
export * from "./src/lib/ttsChunks";
export { checkZonosGpu } from "./src/lib/zonos";
export { OpeningStream } from "./src/lib/zonosPlayback";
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

test("旧深情预设加强起伏，用户另调的生动度保持不变", () => {
  const old = { presetVersion: 1, controlValues: { sad: 2.5, lively: 1 } };
  const p = z.mergeZonosParams(old);
  assert.equal(z.activeZonosStyle(p).label, "深情");
  assert.deepEqual({ ...p.controlValues }, { sad: 1, lively: 3, pace: -0.25 });
  assert.equal(z.mergeZonosParams({ ...old, controlValues: { sad: 2.5, lively: 2 } }).controlValues.lively, 2);
  assert.equal(z.mergeZonosParams({ ...p, controlValues: old.controlValues }).controlValues.lively, 1);
});

test("按模型时长选停顿，保留千分位、引号和短句结尾", () => {
  const pauses = { markers: ["长", "短", "中"], seconds: [0.6, 0.18, 0.3] };
  assert.equal(z.zonosNarration("他拿出1,000元， 轻声说：“请收好”", pauses),
    "他拿出1,000元，短轻声说：“请收好。”中");
  assert.equal(z.zonosNarration("“好！”", pauses), "“好！”");
  assert.equal(z.zonosNarration("风停了,雨也停了\n天亮了"), "风停了， 雨也停了。\n天亮了。");
  assert.equal(z.zonosNarration("风停了，雨也停了", { markers: ["长"], seconds: [1] }), "风停了， 雨也停了。");
});

test("轻声起音不突增，尾部仅补足缺少的静音", () => {
  for (const silence of [0, 50, 200]) {
    const out = [];
    const leveler = new z.ZonosLeveler(1000, pcm => out.push(...pcm));
    leveler.push(new Float32Array(300).fill(0.025));
    leveler.push(new Float32Array(silence));
    leveler.flush();
    leveler.padTail();
    assert.ok(out[0] <= 0.026);
    assert.ok(out[299] > 0);
    assert.equal(out.length, 300 + Math.max(140, silence));
    assert.ok(out.slice(300).every(v => v === 0));
  }
});

test("默认请求使用整段有声书参数与中文参考音色", () => {
  const body = z.buildZonosRequest("长街尽头，雨停了。", "meilin");
  assert.equal(body.text, "长街尽头，雨停了。");
  assert.equal(body.speaker_embedding_id, "meilin");
  assert.equal(body.speaker_mode, "reference");
  assert.equal(body.language, "cmn");
  assert.equal(body.stream, false);
  assert.equal(body.format, "pcm");
  assert.equal(body.temperature, 0.6);
  assert.equal(body.topk, 60);
  assert.equal(body.top_p, 0.6);
  assert.equal(body.min_p, 0);
  assert.equal(body.repetition_penalty, 2.4);
  assert.equal(body.repetition_window, 96);
  assert.equal(body.repetition_codebooks, 6);
  assert.equal(body.seed, 42);
  assert.equal(body.silence_prefill_frames, 3);
  assert.equal(body.start_immediately, false);
  assert.equal(body.decode_context, true);
  assert.equal(body.laci, true);
  assert.equal(body.short_text, "auto");
  assert.equal(body.speaker_cfg_scale, 1);
  assert.equal(body.fade_out_ms, 0);
  assert.equal("max_tokens" in body, false);
  assert.equal("headroom_db" in body, false);
  assert.equal("controls" in body, false);
  assert.equal(body.condition_values.speaking_rate, 13);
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
    speakerCfgScale: 1.5,
    conditionValues: { loudness: -22, fmax: 15000, speakingRate: 12.5 },
    headroomDb: 2.5,
    fadeOutMs: 120,
    stream: true,
    streamDecode: "whole",
    streamCodebooks: 4,
    streamCodebooksScope: "all",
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
  assert.equal(body.speaker_mode, "reference");
  assert.equal(body.speaker_cfg_scale, 1.5);
  assert.equal("controls_cfg_scale" in body, false);
  assert.deepEqual({ ...body.condition_values }, { loudness: -22, fmax: 15000, speaking_rate: 12.5 });
  assert.equal(body.headroom_db, 2.5);
  assert.equal(body.fade_out_ms, 120);
  assert.equal(body.stream, true);
  assert.equal(body.stream_decode, "whole");
  assert.equal(body.stream_codebooks, 4);
  assert.equal(body.stream_codebooks_scope, "all");
  assert.equal(body.language, "cmn");
});

test("风格控制只保留参考码模式可用的表达 / 情绪项，音色设计方向自动丢弃", () => {
  const body = z.buildZonosRequest("测试", "meilin", {
    controlValues: { gender: 2, pace: -1.5, "accent:british": 1.5, happy: 4, deep: 3 },
  });
  assert.deepEqual({ ...body.controls }, {
    "delivery.tempo": -1.5,
    "emotions.happy": 4,
  });
  const none = z.buildZonosRequest("测试", "meilin", {
    controlValues: { gender: 2, deep: 3, "accent:british": 1 },
  });
  assert.equal("controls" in none, false);
  // 旧设置里遗留的不可用控制项在合并参数时就被清掉
  const merged = z.mergeZonosParams({ controlValues: { gender: 2, pace: 1, happy: 2, deep: 3 } });
  assert.deepEqual({ ...merged.controlValues }, { pace: 1, happy: 2 });
  assert.equal(z.usableZonosControls().length, 13);
});

test("精简模型忽略旧版释放曲线，LACI 强制音色引导为 1", () => {
  const constant = z.buildZonosRequest("测试", "meilin", {
    controlValues: { happy: 2 },
    steerHold: 1,
  });
  assert.equal("steer_hold" in constant, false);
  const released = z.buildZonosRequest("测试", "meilin", {
    controlValues: { happy: 2 },
    steerHold: 0.4,
    steerOnsetSeconds: 2,
    steerRampSeconds: 1.5,
  });
  assert.ok(released.controls);
  for (const key of ["steer_hold", "steer_onset_seconds", "steer_ramp_seconds"]) {
    assert.equal(key in released, false);
  }
  assert.equal(z.buildZonosRequest("测试", "meilin", { speakerCfgScale: 1.05 }).speaker_cfg_scale, 1);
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

test("音色名与朗读配置", () => {
  assert.equal(z.voiceLabel("zonos3", "meilin"), "梅琳 · 中文女声");
  assert.equal(z.voiceLabel("zonos3", "haoran"), "浩然 · 中文男声");
  assert.equal(z.voiceLabel("zonos3", "我的克隆音色"), "我的克隆音色");
  const cfg = z.readerTtsConfig({
    ttsProvider: "zonos3",
    ttsVoice: "meilin",
    ttsSpeeds: { zonos3: 1.25 },
    ttsZonos: { temperature: 0.9 },
  });
  assert.equal(cfg.provider, "zonos3");
  assert.equal(cfg.voice, "meilin");
  assert.equal(cfg.speed, 1.25);
  assert.equal(cfg.zonos.temperature, 0.9);
});

test("四种朗读风格共用速度、种子和采样，风格互切不残留上一个情绪", () => {
  assert.equal(z.ZONOS_STYLES.length, 4);
  for (const voice of ["meilin", "haoran", "custom"]) {
    let p = z.mergeZonosParams({ seed: 33, controlValues: { angry: 3 } });
    for (const style of z.ZONOS_STYLES) {
      p = z.mergeZonosParams({ ...p, ...z.zonosStylePatch(style) });
      assert.equal(z.activeZonosStyle(p), style);
      const body = z.buildZonosRequest("清晨。", voice, p);
      assert.equal(body.speaker_embedding_id, voice);
      assert.equal(body.condition_values.speaking_rate, 13);
      assert.equal(body.temperature, 0.6);
      assert.equal(body.seed, 42);
      assert.equal(body.controls?.["emotions.angry"], undefined);
    }
  }
});

test("旧版预设升级一次，保留用户自己的设置", () => {
  const old = { temperature: 0.75, topP: 0.69, topK: 80, minP: 0, repetitionPenalty: 2.4 };
  const p = z.mergeZonosParams({ ...old, presetVersion: 0, conditionValues: { speakingRate: null } });
  assert.equal(z.activeZonosStyle(p).label, "有声书");
  assert.equal(z.mergeZonosParams({ ...p, ...old }).temperature, 0.75);
  const vivid = z.mergeZonosParams({ temperature: 0.9, topP: 0.8, topK: 100, minP: 0.02, repetitionPenalty: 2.2 });
  assert.equal(z.activeZonosStyle(vivid).label, "明快");
  const deep = z.mergeZonosParams({ temperature: 0.85, topP: 0.72, topK: 80, minP: 0.05, repetitionPenalty: 2 });
  assert.equal(z.activeZonosStyle(deep).label, "深情");
  const custom = z.mergeZonosParams({ ...old, temperature: 0.72, decodeContext: false, conditionValues: { speakingRate: 16 } });
  assert.equal(custom.temperature, 0.72);
  assert.equal(custom.decodeContext, false);
  assert.equal(custom.conditionValues.speakingRate, 16);
  assert.equal(z.activeZonosStyle(custom), undefined);
  assert.equal(z.mergeZonosParams({ ...old, decodeContext: false }).decodeContext, false);
});

test("整段合成保留旁白与对白，跨章预热使用相同边界", () => {
  const text = "夜雨渐渐停了，街角的小店还亮着灯。“你怎么还没走？”她低声问。他把伞放在门边，轻轻叹了口气。";
  const items = z.buildSpeakItems([text]);
  assert.equal(z.planBatch(items, 0, 22, items.length, "zonos3").text, text);
  assert.equal(z.openingText([text], "zonos3"), text);
});

test("音量平衡不抬升静音，流式切块与整段输出一致，强弱差距缩小且峰值受限", () => {
  const data = new Float32Array(32000);
  for (let i = 3200; i < data.length; i++) data[i] = Math.sin(i * 0.15) * (i < 16000 ? 0.05 : 0.5);
  data[16000] = 1;
  function process(size) {
    const out = [];
    const leveler = new z.ZonosLeveler(8000, pcm => out.push(...pcm));
    for (let i = 0; i < data.length; i += size) leveler.push(data.subarray(i, i + size));
    leveler.flush();
    return out;
  }
  const out = process(227);
  assert.deepEqual(out, process(data.length));
  assert.equal(out.length, data.length);
  assert.ok(out.slice(0, 3200).every(x => x === 0));
  assert.ok(out.every(x => Math.abs(x) <= 0.931));
  const rms = a => Math.sqrt(a.reduce((n, x) => n + x*x, 0) / a.length);
  assert.ok(rms(out.slice(-4000)) / rms(out.slice(8000, 12000)) < 1.5);
});

test("语速补偿有上限，保留短对白和混排的原始节奏", () => {
  const text = "长街尽头的最后一家店铺里，几个人正围坐在火炉旁边。";
  assert.equal(z.zonosPace(text, 15, 13), 1.08);
  assert.equal(z.zonosPace(text, 2, 13), 0.92);
  assert.equal(z.zonosPace("怎么了？", 5, 13), 1);
  assert.equal(z.zonosPace(text + "2025", 15, 13), 1);
});

test("ZONOS3 合成前把数字 / 符号交给中文规范化，无后端或失败时保留原文", async () => {
  const calls = [];
  const normalized = await z.normalizeZonosText("第3章 2026年 50%", async (cmd, args) => {
    calls.push([cmd, { ...args }]);
    return "第三章 二零二六年 百分之五十";
  });
  assert.equal(normalized, "第三章 二零二六年 百分之五十");
  assert.deepEqual(calls, [["tts_normalize_zh", { text: "第3章 2026年 50%" }]]);
  assert.equal(await z.normalizeZonosText("第3章"), "第3章");
  assert.equal(await z.normalizeZonosText("第3章", async () => { throw new Error("boom"); }), "第3章");
  assert.equal(await z.normalizeZonosText("第3章", async () => ""), "第3章");
});

test("WebGPU 不可用和模型缺失的错误文案", () => {
  assert.match(z.friendlyZonosError(new Error("WebGPU is not available in this browser")), /不支持 WebGPU/);
  assert.match(z.friendlyZonosError(new Error("failed to fetch http://127.0.0.1:1/models/backbone/manifest.json: 404")), /模型文件不完整/);
  assert.equal(z.friendlyZonosError(new Error("ZONOS3 合成失败：unknown voice 'x'")), "ZONOS3 合成失败：unknown voice 'x'");
});


test("WebGPU 接口存在但适配器缺失或被驱动拒绝时不可用", async () => {
  for (const result of [null, {}, new Error("driver")]) {
    context.navigator.gpu = { requestAdapter: async () => {
      if (result instanceof Error) throw result;
      return result;
    }};
    assert.equal(await z.checkZonosGpu(), !!result && !(result instanceof Error));
  }
  delete context.navigator.gpu;
});

test("首段 PCM 按语速连续排队，暂停或停止时不切到下一段", () => {
  const nodes = [];
  context.AudioContext = class {
    state = "running";
    currentTime = 1;
    createBuffer(_, length, rate) {
      return { duration: length / rate, getChannelData: () => new Float32Array(length) };
    }
    createBufferSource() {
      const node = { playbackRate: {}, connect() {}, start(time) { this.at = time; } };
      nodes.push(node);
      return node;
    }
    async suspend() {}
    async resume() {}
    async close() {}
  };
  let starts = 0, ends = 0;
  for (const stop of [true, false]) {
    const stream = z.OpeningStream.create(2, () => starts++);
    stream.push(new Float32Array(100), 100);
    stream.push(new Float32Array(100), 100);
    const [first, second] = nodes.splice(0);
    assert.equal(second.at - first.at, 0.5);
    stream.finish(() => ends++);
    first.onended();
    stream.pause();
    if (stop) stream.close();
    second.onended();
    assert.equal(ends, 0);
    stream.resume();
    stream.close();
  }
  assert.equal(starts, 2);
  assert.equal(ends, 1);
  delete context.AudioContext;
});

test("Worker 崩溃会结束等响应和读流中的请求，重建后可再请求", async () => {
  const { createEngine } = await import("../../public/web-engine/engine.js");
  const workers = [];
  const globals = { Worker: globalThis.Worker, location: globalThis.location };
  globalThis.location = { href: "http://localhost/" };
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage(message) { this.id = message.id; }
    terminate() { this.stopped = true; }
    send(type) { this.onmessage({ data: { type, id: this.id, status: 200 } }); }
  };
  try {
    const engine = createEngine();
    const pending = engine.localFetch("/v2/generate");
    const reading = engine.localFetch("/v2/generate");
    workers[0].send("res");
    const body = (await reading).arrayBuffer();
    engine.dispose(new Error("worker failed"));
    await assert.rejects(pending, /worker failed/);
    await assert.rejects(body, /worker failed/);
    assert.ok(workers.every(w => w.stopped));
    const retry = createEngine();
    const response = retry.localFetch("/v2/generate");
    workers[2].send("res");
    workers[2].send("end");
    assert.equal((await response).status, 200);
    retry.dispose(new Error("test complete"));
  } finally {
    Object.assign(globalThis, globals);
  }
});

test("ZIP 参考码和 Lite 嵌入互斥，均不借用模型预置音色 ID", () => {
  const reference = z.buildZonosRequest("测试", "旁白");
  const rows = [Array(10).fill(1)];
  z.applyZonosVoice(reference, { reference: rows });
  assert.equal(reference.speaker_mode, "reference");
  assert.equal(reference.speaker_reference_codes, rows);
  assert.equal(reference.speaker_embedding_id, undefined);
  assert.equal(reference.speaker_embedding_base64, undefined);

  const lite = z.buildZonosRequest("测试", "轻声");
  z.applyZonosVoice(lite, { embedding: "data" });
  assert.equal(lite.speaker_mode, "embedding");
  assert.equal(lite.speaker_embedding_base64, "data");
  assert.equal(lite.speaker_embedding_id, undefined);
  assert.equal(lite.decode_context_frames, undefined);
  assert.equal(lite.language, "cmn");
  assert.equal(lite.condition_values.speaking_rate, 13);
});
