import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BALL_KEY, BALL_MARGIN, BALL_SIZE,
  ballSide, clampBallPosition, defaultBallPosition, loadBallPosition, saveBallPosition, snapBallToEdge,
} from "../src/lib/readerToolbar.ts";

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

  // 中间位置加载时吸附到最近边缘，垂直位置保留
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

test("单一形变容器、迷你球锚点拖动、边缘吸附与展开方向", () => {
  const ball = read("src/components/FloatingTtsBall.tsx");
  assert.match(ball, /const showFull = mode === "full" && !drag/);
  assert.match(ball, /const isRight = side === "left"/);
  // 贴右：完整形态右缘与迷你球右缘重合；贴左：完整形态左缘与迷你球左缘重合
  assert.match(ball, /const fullLeft = isRight \? effectivePos\.left \+ BALL_SIZE - fullWidth : effectivePos\.left/);
  assert.equal((ball.match(/isRight && "flex-row-reverse"/g) ?? []).length, 2); // 容器与控件行都镜像
  // 频谱只挂在当前可见形态，避免同一 barsRef 被隐藏实例覆盖
  assert.match(ball, /const spectrum = \(\) => spectrumEnabled \?/);
  assert.equal((ball.match(/\{spectrum\(\)\}/g) ?? []).length, 1); // 迷你叠层一处
  assert.match(ball, /\{showFull && spectrum\(\)\}/); // 完整控件行一处，二者互斥
  // 迷你球外圈章节进度环放在容器层，避免被封面 overflow-hidden 裁掉
  assert.match(ball, /\{!showFull && <svg aria-hidden="true" viewBox="0 0 56 56"/);
  assert.match(ball, /strokeDashoffset=\{2 \* Math\.PI \* 26 \* \(1 - ringPct \/ 100\)\}/);
  assert.match(ball, /transition: drag \? "none" : "left 180ms ease, top 180ms ease, width 180ms ease, height 180ms ease"/);
  // 拖动期间只渲染迷你几何，按迷你球尺寸钳制，松手吸附边缘并重启计时
  assert.match(ball, /dragPoint[\s\S]*vp, BALL_SIZE, BALL_SIZE/);
  assert.match(ball, /snapBallToEdge\(dragPoint\(e, session\), viewport\(\), BALL_SIZE, BALL_SIZE\)/);
  assert.match(ball, /if \(mode === "full"\) expand\(\); else collapse\(\);/);
  assert.match(ball, /setTimeout\(\(\) => \{[\s\S]*setMode\("mini"\)[\s\S]*\}, 2000\)/);
  assert.doesNotMatch(ball, /\.setPointerCapture\(/);
  assert.doesNotMatch(ball, /BOTTOM_SNAP_ZONE|dockPositionFromDrag|isBottomZone/);

  const reader = read("src/pages/Reader.tsx");
  assert.equal((reader.match(/<FloatingTtsBall/g) ?? []).length, 1);
  assert.match(reader, /audioElement=\{playerRef\.current\?\.audioElement \?\? null\}/);
  // 起播时上下工具条回位，只显示悬浮球
  assert.match(reader, /setTtsOn\(true\);[\s\S]{0,120}setBarsVisible\(false\);\s*setMoreOpen\(false\);/);

  const spectrum = read("src/lib/useAudioSpectrum.ts");
  assert.match(spectrum, /createMediaElementSource/);
  assert.match(spectrum, /getByteFrequencyData/);
  assert.match(read("src/lib/tts.ts"), /readonly audioElement: HTMLAudioElement \| null/);
  assert.match(read("src/lib/systemTts.ts"), /readonly audioElement: HTMLAudioElement \| null = null/);

  // 选词工具条保持原样
  assert.doesNotMatch(read("src/components/ReaderTools.tsx"), /ReaderSelectionTracker|setPointerCapture/);
});
