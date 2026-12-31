import test from "node:test";
import assert from "node:assert/strict";
import {
  ENVELOPE_FPS, SPECTRUM_BARS,
  analyzeWavDataUrl, computeEnvelope, decodePcm16Base64, levelsAtTime, parseWavDataUrl,
} from "../../src/lib/wavEnvelope.ts";

const RATE = 24000;

/** 按后端 wav_data_url 的固定格式生成 16bit 单声道 PCM WAV data URL */
function makeWav(samples, sampleRate = RATE) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const dv = new DataView(buf);
  const write = (offset, text) => { for (let i = 0; i < text.length; i++) dv.setUint8(offset + i, text.charCodeAt(i)); };
  write(0, "RIFF");
  dv.setUint32(4, 36 + samples.length * 2, true);
  write(8, "WAVEfmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  write(36, "data");
  dv.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) dv.setInt16(44 + i * 2, samples[i], true);
  return "data:audio/wav;base64," + Buffer.from(buf).toString("base64");
}

function tone(seconds, freq, amplitude) {
  const out = new Int16Array(Math.round(seconds * RATE));
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / RATE) * amplitude * 32767);
  }
  return out;
}

function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Int16Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

const silence = (seconds) => new Int16Array(Math.round(seconds * RATE));
function envelopeOf(rawSamples) {
  const pcm = parseWavDataUrl(makeWav(rawSamples));
  assert.ok(pcm);
  return computeEnvelope(pcm.samples, pcm.sampleRate);
}

test("解析后端固定格式的 24kHz 单声道 WAV，拒绝其它数据", () => {
  const pcm = parseWavDataUrl(makeWav(tone(0.1, 440, 0.5)));
  assert.ok(pcm);
  assert.equal(pcm.sampleRate, 24000);
  assert.equal(pcm.samples.length, 2400);
  assert.notEqual(pcm.samples[100], 0);
  assert.equal(parseWavDataUrl("data:audio/mpeg;base64,AAAA"), null);
  assert.equal(parseWavDataUrl("data:audio/wav;base64,AAAA"), null);
  assert.equal(parseWavDataUrl("not a data url"), null);
});

test("离线包络随真实 PCM 强弱变化，静音帧落回低位", () => {
  const samples = concat(silence(0.5), tone(0.5, 440, 0.2), silence(0.5), tone(0.5, 440, 0.8));
  const envelope = envelopeOf(samples);
  assert.equal(envelope.fps, ENVELOPE_FPS);
  assert.ok(Math.abs(envelope.duration - 2) < 0.01);
  assert.equal(envelope.levels.length, 60);

  const quiet = levelsAtTime(envelope, 0.25);
  const low = levelsAtTime(envelope, 0.75);
  const high = levelsAtTime(envelope, 1.75);
  assert.ok(quiet && low && high);
  for (const v of quiet) assert.ok(Math.abs(v - 0.12) < 1e-6);
  assert.ok(Math.max(...low) > 0.2);
  assert.ok(Math.max(...high) > Math.max(...low) + 0.2);
  assert.ok(Math.max(...high) <= 1);

  // 每帧 RMS 响度与幅度一致：0.2 → -17dBFS 左右，0.8 → -5dBFS 左右
  assert.ok(envelope.rmsDb[7] < -80);
  assert.ok(envelope.rmsDb[22] > -19 && envelope.rmsDb[22] < -15);
  assert.ok(envelope.rmsDb[52] > -7 && envelope.rmsDb[52] < -3);
  assert.ok(envelope.peakDb > envelope.meanDb);
});

test("频段能量落在对应柱子，且按 currentTime 取帧正确", () => {
  const samples = concat(tone(0.5, 300, 0.5), tone(0.5, 900, 0.5));
  const envelope = envelopeOf(samples);
  const lowTone = levelsAtTime(envelope, 0.25);
  const midTone = levelsAtTime(envelope, 0.75);
  assert.ok(lowTone && midTone);
  // 300Hz 落在第 2 根柱，900Hz 落在第 5 根柱
  assert.equal(Math.max(...lowTone), lowTone[1]);
  assert.equal(Math.max(...midTone), midTone[4]);
  assert.ok(lowTone[4] < 0.13);
  assert.ok(midTone[1] < 0.13);
  // 越界时间钳制到首/尾帧
  assert.deepEqual(Array.from(levelsAtTime(envelope, -1)), Array.from(envelope.levels[0]));
  assert.deepEqual(Array.from(levelsAtTime(envelope, 99)), Array.from(envelope.levels[envelope.levels.length - 1]));
  assert.equal(envelope.levels[0].length, SPECTRUM_BARS);
});

test("同一 WAV 片段分析走缓存，坏数据返回 null", () => {
  const url = makeWav(tone(0.2, 440, 0.5));
  const a = analyzeWavDataUrl(url);
  const b = analyzeWavDataUrl(url);
  assert.ok(a && a === b);
  assert.equal(analyzeWavDataUrl("data:audio/wav;base64,AAAA"), null);
});

test("系统 TTS 推送的 16bit 小端 PCM base64 能解码为相同波形", () => {
  const values = [0, 32767, -32768, -5, 1000, -1234];
  const buf = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => buf.writeInt16LE(v, i * 2));
  const decoded = decodePcm16Base64(buf.toString("base64"));
  assert.equal(decoded.length, values.length);
  values.forEach((v, i) => assert.ok(Math.abs(decoded[i] - v / 32768) < 1e-6));
});

test("实时分片按 1024 点窗切片时与整段离线分析第一帧一致", () => {
  const pcm = parseWavDataUrl(makeWav(tone(1, 440, 0.6)));
  assert.ok(pcm);
  const full = computeEnvelope(pcm.samples, RATE);
  // 流式路径拿到 1024 个样本后调用 computeEnvelope(...).levels[0]
  const streamed = computeEnvelope(pcm.samples.subarray(0, 1024), RATE).levels[0];
  full.levels[0].forEach((v, i) => assert.ok(Math.abs(v - streamed[i]) < 1e-6));
});
