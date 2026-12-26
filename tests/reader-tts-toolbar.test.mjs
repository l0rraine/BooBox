import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BALL_KEY, BALL_MARGIN, BALL_SIZE,
  ballSide, clampBallPosition, defaultBallPosition, loadBallPosition, saveBallPosition, snapBallToEdge,
} from "../src/lib/readerToolbar.ts";
import { buildWavePath, SPECTRUM_BARS } from "../src/lib/useAudioSpectrum.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

const entries = new Map();
globalThis.localStorage = {
  getItem: (key) => entries.get(key) ?? null,
  setItem: (key, value) => entries.set(key, String(value)),
  removeItem: (key) => entries.delete(key),
  clear: () => entries.clear(),
};

const vp = { width: 365, height: 800, topMargin: 28, bottomInset: 92 };

test("悬浮球默认贴右边缘，位置记忆并吸附到最近边缘", () => {
  entries.clear();
  const def = defaultBallPosition(vp, BALL_SIZE, BALL_SIZE);
  assert.equal(def.left, 365 - BALL_SIZE - BALL_MARGIN);
  assert.equal(ballSide(def, vp), "left"); // 贴右 → 向左扩展

  const saved = { left: BALL_MARGIN, top: 312 };
  saveBallPosition(saved);
  assert.equal(entries.has(BALL_KEY), true);
  assert.deepEqual(loadBallPosition(vp, BALL_SIZE, BALL_SIZE), saved);
  assert.equal(ballSide(saved, vp), "right"); // 贴左 → 向右扩展

  entries.set(BALL_KEY, JSON.stringify({ left: 250, top: 180 }));
  assert.deepEqual(loadBallPosition(vp, BALL_SIZE, BALL_SIZE), {
    left: 365 - BALL_SIZE - BALL_MARGIN,
    top: 180,
  });
  assert.deepEqual(snapBallToEdge({ left: 40, top: 999 }, vp, BALL_SIZE, BALL_SIZE), {
    left: BALL_MARGIN,
    top: 800 - BALL_SIZE - BALL_MARGIN,
  });
});

test("拖动时以迷你球钳制，水平全屏自由", () => {
  assert.deepEqual(clampBallPosition({ left: -20, top: 0 }, vp, BALL_SIZE, BALL_SIZE), { left: 10, top: 28 });
  assert.deepEqual(clampBallPosition({ left: 200, top: 300 }, vp, BALL_SIZE, BALL_SIZE), { left: 200, top: 300 });
  assert.deepEqual(clampBallPosition({ left: 999, top: 999 }, vp, BALL_SIZE, BALL_SIZE), {
    left: 365 - BALL_SIZE - 10,
    top: 800 - BALL_SIZE - 10,
  });
  assert.deepEqual(defaultBallPosition({ width: 800, height: 600, topMargin: 10 }, BALL_SIZE, BALL_SIZE), {
    left: 800 - BALL_SIZE - 10,
    top: 600 - 24 - BALL_SIZE,
  });
});

test("声波曲线随幅值变化且闭合平滑", () => {
  const flat = buildWavePath(new Array(SPECTRUM_BARS).fill(0));
  const loud = buildWavePath(new Array(SPECTRUM_BARS).fill(1));
  assert.match(flat, /^M [\d.-]+ [\d.-]+ Q /);
  assert.ok(flat.endsWith(" Z"));
  assert.notEqual(flat, loud);
  assert.equal((loud.match(/ Q /g) ?? []).length, 12);
});

test("内圈进度弧 + 外圈声波曲线、边缘吸附、2 秒收起与恢复开关", () => {
  const ball = read("src/components/FloatingTtsBall.tsx");
  assert.match(ball, /const showFull = mode === "full" && !drag/);
  assert.match(ball, /const isRight = side === "left"/);
  assert.equal((ball.match(/isRight && "flex-row-reverse"/g) ?? []).length, 2);
  assert.match(ball, /const fullLeft = isRight \? effectivePos\.left \+ BALL_SIZE - fullWidth : effectivePos\.left/);
  assert.match(ball, /transition: drag \? "none" : "left 180ms ease, top 180ms ease, width 180ms ease, height 180ms ease"/);
  assert.match(ball, /snapBallToEdge\(dragPoint\(e, session\), viewport\(\), BALL_SIZE, BALL_SIZE\)/);
  assert.match(ball, /if \(mode === "full"\) expand\(\); else collapse\(\);/);
  assert.match(ball, /setTimeout\(\(\) => \{[\s\S]*setMode\("mini"\)[\s\S]*\}, 2000\)/);
  assert.doesNotMatch(ball, /\.setPointerCapture\(/);
  assert.doesNotMatch(ball, /BOTTOM_SNAP_ZONE|dockPositionFromDrag|isBottomZone/);
  // 进度弧与声波曲线在同一个 SVG 内、置于封面裁切容器之外
  assert.match(ball, /<circle cx="36" cy="36" r=\{miniR\}[\s\S]*strokeDashoffset=\{miniC \* \(1 - ringPct \/ 100\)\}/);
  assert.match(ball, /viewBox="0 0 72 72"/);
  assert.match(ball, /<path ref=\{waveRef\}[\s\S]*d=\{buildWavePath\(\[\]\)\}/);
  // 加载时大忙碌圈 + 圈内时间
  assert.match(ball, /Loader2 className="absolute inset-0 h-8 w-8 animate-spin text-white\/90"/);
  assert.match(ball, /<span className="text-\[10px\] font-semibold tabular-nums text-white">\{busySec\}s<\/span>/);

  const spectrum = read("src/lib/useAudioSpectrum.ts");
  assert.match(spectrum, /captureStream\?: \(\) => MediaStream/);
  assert.match(spectrum, /createMediaStreamSource/);
  assert.doesNotMatch(spectrum, /\.createMediaElementSource\(/);
  assert.doesNotMatch(spectrum, /analyser\.connect\(ctx\.destination\)/);
  assert.match(spectrum, /getByteFrequencyData/);
  assert.match(spectrum, /setEnabled\(true\);/); // 重试成功后恢复开关

  const reader = read("src/pages/Reader.tsx");
  assert.equal((reader.match(/<FloatingTtsBall/g) ?? []).length, 1);
  assert.match(reader, /audioElement=\{playerRef\.current\?\.audioElement \?\? null\}/);
  assert.match(reader, /setTtsOn\(true\);[\s\S]{0,120}setBarsVisible\(false\);\s*setMoreOpen\(false\);/);
  assert.match(read("src/lib/tts.ts"), /readonly audioElement: HTMLAudioElement \| null/);
  assert.match(read("src/lib/systemTts.ts"), /readonly audioElement: HTMLAudioElement \| null = null/);
  assert.doesNotMatch(read("src/components/ReaderTools.tsx"), /ReaderSelectionTracker|setPointerCapture/);
});
