import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BALL_KEY, BALL_MARGIN, BALL_SIZE,
  ballSide, clampBallPosition, defaultBallPosition, loadBallPosition, saveBallPosition, snapBallToEdge,
} from "../src/lib/readerToolbar.ts";
import { SPECTRUM_BARS } from "../src/lib/wavEnvelope.ts";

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

test("横向柱状频谱改为离线 PCM 分析：原生直放、镜像按钮与进度环", () => {
  assert.equal(SPECTRUM_BARS, 6);
  const ball = read("src/components/FloatingTtsBall.tsx");
  assert.match(ball, /const showFull = mode === "full" && !drag/);
  assert.match(ball, /const isRight = side === "left"/);
  // 完整形态不再为频谱预留宽度：宽度收窄到 316，仍保证状态两行可读
  assert.match(ball, /const FULL_WIDTH = 316;/);
  assert.match(ball, /flex min-w-0 flex-1 items-center gap-1\.5 pr-1 transition-opacity/);
  assert.equal((ball.match(/isRight && "flex-row-reverse"/g) ?? []).length, 2);
  assert.match(ball, /const fullLeft = isRight \? effectivePos\.left \+ BALL_SIZE - fullWidth : effectivePos\.left/);
  assert.match(ball, /transition: drag \? "none" : "left 180ms ease, top 180ms ease, width 180ms ease, height 180ms ease"/);
  assert.match(ball, /snapBallToEdge\(dragPoint\(e, session\), viewport\(\), BALL_SIZE, BALL_SIZE\)/);
  assert.match(ball, /if \(mode === "full"\) expand\(\); else collapse\(\);/);
  assert.match(ball, /const AUTO_COLLAPSE_MS = 3000;/);
  assert.match(ball, /setTimeout\(\(\) => \{[\s\S]*setMode\("mini"\)[\s\S]*\}, AUTO_COLLAPSE_MS\)/);
  assert.doesNotMatch(ball, /\.setPointerCapture\(/);
  assert.doesNotMatch(ball, /BOTTOM_SNAP_ZONE|dockPositionFromDrag|isBottomZone/);
  // 进度弧保留，声波曲线已移除
  assert.match(ball, /<circle cx="36" cy="36" r=\{miniR\}[\s\S]*strokeDashoffset=\{miniC \* \(1 - ringPct \/ 100\)\}/);
  assert.doesNotMatch(ball, /buildWavePath|waveRef/);
  // 横向柱状频谱只挂在封面圆内：mini 与完整形态播放时都显示，暂停/加载时不显示
  assert.match(ball, /<span key=\{i\} ref=\{el => \{ barsRef\.current\[i\] = el; \}\} className="tts-spectrum-bar" \/>/);
  assert.match(ball, /\{ttsPhase === "playing" && spectrumEnabled && <div className="tts-spectrum-dark/);
  assert.doesNotMatch(ball, /!showFull && ttsPhase === "playing"/);
  assert.equal((ball.match(/\{spectrum\(\)\}/g) ?? []).length, 1);
  // 完整形态控件行不渲染频谱，也不为频谱留占位
  assert.doesNotMatch(ball, /\{showFull && spectrum\(\)\}/);
  // 加载时大忙碌圈 + 圈内时间
  assert.match(ball, /Loader2 className="absolute inset-0 h-8 w-8 animate-spin text-white\/90"/);
  assert.match(ball, /<span className="text-\[10px\] font-semibold tabular-nums text-white">\{busySec\}s<\/span>/);

  const spectrum = read("src/lib/useAudioSpectrum.ts");
  // 不创建任何 Web Audio 输出节点，朗读始终由原生 <audio> 直接播放
  assert.doesNotMatch(spectrum, /new (window\.)?AudioContext|webkitAudioContext|createMediaElementSource|captureStream|createAnalyser|createGain|destination/);
  assert.doesNotMatch(spectrum, /__bbRigDebug|__bbEnvelopeDebug/);
  assert.match(spectrum, /analyzeWavDataUrl/);
  assert.match(spectrum, /levelsAtTime\(envelope, audio\.currentTime\)/);
  assert.match(spectrum, /barsRef\.current/i);

  const css = read("src/index.css");
  assert.match(css, /\.tts-spectrum-bar \{[\s\S]*transform-origin: bottom;/);
  assert.match(css, /\.tts-spectrum-dark \.tts-spectrum-bar/);

  const reader = read("src/pages/Reader.tsx");
  assert.equal((reader.match(/<FloatingTtsBall/g) ?? []).length, 1);
  assert.match(reader, /audioElement=\{playerRef\.current\?\.audioElement \?\? null\}/);
  assert.match(reader, /setTtsOn\(true\);[\s\S]{0,120}setBarsVisible\(false\);\s*setMoreOpen\(false\);/);
  assert.match(read("src/lib/tts.ts"), /readonly audioElement: HTMLAudioElement \| null/);
  assert.match(read("src/lib/systemTts.ts"), /readonly audioElement: HTMLAudioElement \| null = null/);
  assert.doesNotMatch(read("src/components/ReaderTools.tsx"), /ReaderSelectionTracker|setPointerCapture/);
});
