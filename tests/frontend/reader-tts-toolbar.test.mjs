import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BALL_KEY, BALL_MARGIN, BALL_SIZE, BALL_SNAP_RANGE, BALL_COLUMN_WIDTH, BALL_PADDING,
  EXPANDED_BALL_WIDTH, TTS_RING_RADIUS, TTS_RING_STROKE_WIDTH,
  ballSide, clampBallPosition, defaultBallPosition, expandedBallWidth, loadBallPosition, saveBallPosition, snapBallToEdge,
} from "../../src/lib/readerToolbar.ts";
import { SPECTRUM_BARS } from "../../src/lib/wavEnvelope.ts";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

const entries = new Map();
globalThis.localStorage = {
  getItem: (key) => entries.get(key) ?? null,
  setItem: (key, value) => entries.set(key, String(value)),
  removeItem: (key) => entries.delete(key),
  clear: () => entries.clear(),
};

const vp = { width: 365, height: 800, topMargin: 28, bottomInset: 92 };

test("悬浮球默认贴右边缘，位置记忆保留自由区原位", () => {
  entries.clear();
  const def = defaultBallPosition(vp, BALL_SIZE, BALL_SIZE);
  assert.equal(def.left, 365 - BALL_SIZE - BALL_MARGIN);
  assert.equal(ballSide(def, vp), "left"); // 贴右 → 向左扩展

  const saved = { left: BALL_MARGIN, top: 312 };
  saveBallPosition(saved);
  assert.equal(entries.has(BALL_KEY), true);
  assert.deepEqual(loadBallPosition(vp, BALL_SIZE, BALL_SIZE), saved);
  assert.equal(ballSide(saved, vp), "right"); // 贴左 → 向右扩展

  // 250 离右侧停靠位 33px，仍在磁吸区内，重新加载时贴右。
  entries.set(BALL_KEY, JSON.stringify({ left: 250, top: 180 }));
  assert.deepEqual(loadBallPosition(vp, BALL_SIZE, BALL_SIZE), {
    left: 365 - BALL_SIZE - BALL_MARGIN,
    top: 180,
  });
  // 150 远离两侧停靠位，保存再读出必须原地不动。
  const interior = { left: 150, top: 180 };
  saveBallPosition(interior);
  assert.deepEqual(loadBallPosition(vp, BALL_SIZE, BALL_SIZE), interior);
  assert.deepEqual(snapBallToEdge({ left: 40, top: 999 }, vp, BALL_SIZE, BALL_SIZE), {
    left: BALL_MARGIN,
    top: 800 - BALL_SIZE - BALL_MARGIN,
  });
});

test("只在距左右停靠位 48px 内磁吸，中间自由区松手原地停留", () => {
  assert.equal(BALL_SNAP_RANGE, 48);
  const leftRest = BALL_MARGIN;
  const rightRest = vp.width - BALL_SIZE - BALL_MARGIN; // 365 宽时为 283
  const snap = (left, top = 200) => snapBallToEdge({ left, top }, vp, BALL_SIZE, BALL_SIZE);

  assert.equal(snap(leftRest + BALL_SNAP_RANGE - 1).left, leftRest);
  assert.equal(snap(leftRest + BALL_SNAP_RANGE).left, leftRest); // 边界值包含在磁吸区内
  assert.equal(snap(leftRest + BALL_SNAP_RANGE + 1).left, leftRest + BALL_SNAP_RANGE + 1); // 59 留在原地
  assert.deepEqual(snap(150, 123), { left: 150, top: 123 });
  assert.equal(snap(rightRest - BALL_SNAP_RANGE - 1).left, rightRest - BALL_SNAP_RANGE - 1); // 234 留在原地
  assert.equal(snap(rightRest - BALL_SNAP_RANGE).left, rightRest); // 235 吸右
  assert.equal(snap(rightRest).left, rightRest);

  // 拖出视口先钳制，再根据钳制后的位置决定是否吸附；纵向照旧钳制、不参与横向磁吸。
  assert.deepEqual(snap(-40, 999), { left: leftRest, top: 800 - BALL_SIZE - BALL_MARGIN });
  assert.deepEqual(snap(999, 120), { left: rightRest, top: 120 });
});

test("极窄视口磁吸区重叠时选更近的停靠位", () => {
  const narrow = { width: 150, height: 400, topMargin: 10 }; // 停靠位：10 与 68
  const snapLeft = left => snapBallToEdge({ left, top: 100 }, narrow, BALL_SIZE, BALL_SIZE).left;
  assert.equal(snapLeft(30), 10); // 距左 20、距右 38
  assert.equal(snapLeft(40), 68); // 距左 30、距右 28
  assert.equal(snapLeft(39), 10); // 都距 29，等距取左
  assert.equal(snapLeft(50), 68); // 距左 40、距右 18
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

test("展开态两侧镜像，三个中心等距，说明文字位于两键正中", () => {
  assert.equal(BALL_SIZE, 72);
  assert.equal(TTS_RING_RADIUS, 26);
  assert.equal(TTS_RING_STROKE_WIDTH, 2.5);
  assert.equal(EXPANDED_BALL_WIDTH, 188);
  const inset = BALL_PADDING + 1;
  assert.equal(BALL_COLUMN_WIDTH, 50 + 2 * 4);
  assert.equal(2 * inset + BALL_COLUMN_WIDTH, BALL_SIZE);
  const controls = EXPANDED_BALL_WIDTH - 2 * inset - BALL_COLUMN_WIDTH;
  for (const mirror of [false, true]) {
    const x = value => mirror ? EXPANDED_BALL_WIDTH - value : value;
    const cover = x(BALL_SIZE / 2);
    const settings = x(inset + BALL_COLUMN_WIDTH + controls / 4);
    const stop = x(inset + BALL_COLUMN_WIDTH + 3 * controls / 4);
    const label = x(inset + BALL_COLUMN_WIDTH + controls / 2);
    assert.equal(Math.abs(settings - cover), 58);
    assert.equal(settings - cover, stop - settings);
    assert.equal(label, (settings + stop) / 2);
  }

  // 宽度不再看文案；正常手机/桌面恒为 188，只有极窄视口才钳到左右各 10px 安全边距。
  assert.equal(expandedBallWidth(vp.width), 188);
  assert.equal(expandedBallWidth(220), 188);
  assert.equal(expandedBallWidth(208), 188);
  assert.equal(expandedBallWidth(207), 187);
  assert.equal(expandedBallWidth(180), 160);
  assert.equal(expandedBallWidth(0), 0);
  assert.equal(expandedBallWidth(-10), 0);
  assert.equal(expandedBallWidth(Number.NaN), 0);
});

test("横向柱状频谱改为离线 PCM 分析：原生直放、镜像按钮与进度环", () => {
  assert.equal(SPECTRUM_BARS, 6);
  const ball = read("src/components/FloatingTtsBall.tsx");
  assert.match(ball, /const showFull = mode === "full" && !drag/);
  assert.match(ball, /const isRight = side === "left"/);
  // 完整形态固定 188×72；按钮位置不随引擎文字变化。
  assert.doesNotMatch(ball, /const FULL_WIDTH =/);
  assert.match(ball, /const FULL_HEIGHT = 72;/);
  assert.match(ball, /const fullWidth = expandedBallWidth\(vp\.width\);/);
  assert.match(ball, /paddingInline: BALL_PADDING/);
  assert.ok(ball.includes("relative flex h-full min-w-0 flex-1 items-center"));
  assert.equal(ball.split("grid h-[44px] w-[44px] min-w-0").length - 1, 2);
  // 外层容器和居中的图标行都随贴边方向镜像。
  assert.equal((ball.match(/isRight && "flex-row-reverse"/g) ?? []).length, 2);
  // 图标行在内容列里居中；右锚定只镜像图标顺序，不再贴封面留出外侧大片空白。
  assert.match(ball, /"flex w-full items-center justify-around", isRight && "flex-row-reverse"/);
  // 自由区展开：先取封面锚点方向，再钳制到视口安全区内；窄屏才允许水平平移整个完整面板。
  assert.match(ball, /const fullLeft = clamp\(\s*isRight \? effectivePos\.left \+ BALL_SIZE - fullWidth : effectivePos\.left,\s*BALL_MARGIN, vp\.width - fullWidth - BALL_MARGIN,\s*\);/);
  assert.match(ball, /\? \{ left: fullLeft, top: fullTop, width: fullWidth, height: FULL_HEIGHT \}/);
  // 起拖取当前实际画出的封面端（完整面板向右展开时封面在右端），不能直接用面板左边或旧锚点。
  assert.match(ball, /originLeft: showFull && isRight \? box\.left \+ box\.width - BALL_SIZE : box\.left,/);
  assert.match(ball, /originTop: box\.top,/);
  assert.doesNotMatch(ball, /originLeft: effectivePos\.left|originTop: effectivePos\.top/);
  // 固定宽后无需测量/宽度门控；mini↔full 仍连续形变，拖动时直接跟手。
  assert.match(ball, /const boxTransition = drag \? "none" : "transform 180ms ease, width 180ms ease, height 180ms ease";/);
  assert.match(ball, /translateBox\(box\.left, box\.top\)/);
  assert.match(ball, /transition: native\.active \? "none" : boxTransition,/);
  assert.doesNotMatch(ball, /labelNaturalWidth|widthTransitionReady|labelMeasureRef|useLayoutEffect|ResizeObserver|getBoundingClientRect|requestAnimationFrame/);
  assert.match(ball, /snapBallToEdge\(dragPoint\(e, session\), viewport\(\), BALL_SIZE, BALL_SIZE\)/);
  // resize 时即使还没拖动过也要读入实际位置，再按同一磁吸规则更新。
  assert.match(ball, /setPos\(current => snapBallToEdge\(\s*current \?\? loadBallPosition\(vp, BALL_SIZE, BALL_SIZE\),\s*vp, BALL_SIZE, BALL_SIZE,\s*\)\);/);
  // 引擎与倍速只用于显示，不再参与任何宽度计算或隐藏副本测量。
  assert.match(ball, /const LABEL_TEXT_CLASS = "flex items-center gap-1 whitespace-nowrap text-\[10px\] leading-\[12px\]";/);
  assert.doesNotMatch(ball, /-left-\[9999px\]|w-max opacity-0/);
  assert.match(ball, /if \(mode === "full"\) openFull\(ttsPhase !== "paused"\);\s*else collapse\(\);/);
  assert.match(ball, /const AUTO_COLLAPSE_MS = 3000;/);
  assert.match(ball, /setTimeout\(function shrink\(\) \{[\s\S]*isPageTurning\(\)[\s\S]*setMode\("mini"\)[\s\S]*\}, AUTO_COLLAPSE_MS\)/);
  // 起播完整形态 3 秒；暂停时常驻展开；从暂停恢复直接回 mini；切页暂停仍保留完整面板
  assert.match(ball, /useEffect\(\(\) => \{\s*openFull\(true\);/);
  assert.match(ball, /if \(ttsPhase === "paused"\) \{\s*openFull\(false\);\s*return;\s*\}\s*if \(prev === "paused"\) collapse\(\);/);
  assert.match(ball, /if \(ttsPhase === "paused"\) openFull\(false\);\s*else collapse\(\);/);
  // 迷你球只展开，展开后的封面才切换播放
  assert.match(ball, /onClick=\{showFull \? undefined : guardClick\(\(\) => openFull\(true\)\)\}/);
  assert.match(ball, /onClick=\{showFull \? guardClick\(onToggleSpeak\) : undefined\}/);
  assert.doesNotMatch(ball, /onMiniClick|pendingExpand|onBackToReader/);
  assert.doesNotMatch(ball, /\.setPointerCapture\(/);
  assert.doesNotMatch(ball, /BOTTOM_SNAP_ZONE|dockPositionFromDrag|isBottomZone/);
  // 进度弧保留，声波曲线已移除
  assert.match(ball, /<circle cx="36" cy="36" r=\{miniR\}[\s\S]*strokeDashoffset=\{miniC \* \(1 - ringPct \/ 100\)\}/);
  // 封面放大到 50px 填满进度环内圈（72 - 2×11），去掉多余内描边，由 overflow-hidden 圆形裁切
  assert.match(ball, /className="relative mx-\[4px\] h-\[50px\] w-\[50px\] shrink-0"/);
  // 50px 圆封面自己必须 relative + overflow-hidden：暂停/频谱叠层 absolute inset-0 才不会按外层 72px 框铺成方块。
  assert.match(ball, /className="relative h-full w-full overflow-hidden rounded-\[25px\] bg-\[var\(--ux-surface\)\]">\s*<BookCover/);
  assert.match(ball, /<BookCover cover=\{cover\} name=\{bookName \|\| "阅读"\} showTitleInFallback=\{false\} className="h-full w-full rounded-\[25px\]" \/>/);
  assert.doesNotMatch(ball, /BookCover[^\n]*className="h-full w-full rounded-full"/);
  assert.doesNotMatch(ball, /overflow-hidden rounded-full border border-\[var\(--ux-line\)\] bg-\[var\(--ux-surface\)\]">/);
  assert.match(ball, /className="pointer-events-none absolute -inset-\[11px\] h-\[72px\] w-\[72px\] -rotate-90"/);
  assert.match(read("src/components/BookCover.tsx"), /"h-full w-full object-cover transition-opacity duration-300"/);
  assert.doesNotMatch(ball, /buildWavePath|waveRef/);
  // 迷你球只显示所选声波；模型加载提示单独浮在封面外。
  assert.match(ball, /!showFull && ttsPhase === "playing" && spectrumEnabled && style !== "off"/);
  assert.match(ball, /<WaveCanvas style=\{style\} painter=\{painter\}/);
  assert.match(ball, /\{showFull && ttsPhase === "playing" && <div[^>]+>\s*<Pause/);
  assert.equal((ball.match(/<WaveCanvas/g) ?? []).length, 1);
  assert.match(ball, /loadingModel && <div role="status"/);
  assert.match(ball, /正在加载模型/);
  assert.doesNotMatch(ball, /busySec|setBusySec/);
  assert.match(ball, /ttsPhase === "buffering" && <div className="absolute inset-0/);
  // 暂停时封面内显示开始按钮；完整形态不再有状态文案，也没有大播放按钮
  assert.match(ball, /\{ttsPhase === "paused" && <div className="absolute inset-0 grid place-items-center">/);
  assert.match(ball, /style !== "off" \|\| showFull \|\| ttsPhase === "paused" \|\| ttsPhase === "buffering"[\s\S]{0,110}bg-black\/50/);
  const paint = read("src-tauri/gen/android/app/src/main/java/com/boobox/reader/ListeningPainter.kt");
  assert.match(paint, /if \(data\.optString\("style"\) != "off" \|\| width > 95f[^}]*c\.drawColor\(0x80000000\.toInt\(\)\)/);
  assert.doesNotMatch(paint.slice(paint.indexOf("private fun wave")), /drawColor/);
  assert.doesNotMatch(ball, /!showFull && ttsPhase === "paused"/);
  assert.doesNotMatch(ball, /statusTitle|正在朗读|已暂停|正在准备语音/);
  assert.doesNotMatch(ball, /viewBox="0 0 46 46"|ringR|ringOffset/);
  // 设置换回原标准 Settings2 图标；与红色退出并排在内容列居中，右锚定时镜像顺序。
  assert.match(ball, /import \{ Loader2, Pause, Play, Settings2, X \} from "lucide-react";/);
  assert.match(ball, /<Settings2 className="h-\[18px\] w-\[18px\]" \/>/);
  assert.doesNotMatch(ball, /LongSettingsIcon|SlidersHorizontal|preserveAspectRatio="none"/);
  assert.match(ball, /flex w-full items-center justify-around[\s\S]{0,120}flex-row-reverse[\s\S]{0,900}aria-label="停止朗读"[\s\S]{0,260}text-\[var\(--ux-danger\)\]/);
  // 引擎与倍速作为低优先级注释（10px、ink-3）放在功能区底部，以两键中点为轴居中，不再挂在设置按钮列下。
  assert.match(ball, /"absolute inset-x-0 bottom-\[6px\] min-w-0 overflow-hidden px-1 text-\[var\(--ux-ink-3\)\]",\s*LABEL_TEXT_CLASS,/);
  assert.match(ball, /"justify-center",/);
  assert.doesNotMatch(ball, /"mt-1 w-full|justify-center px-\[22px\]|justify-end pl-\[22px\]/);
  assert.doesNotMatch(ball, /justify-end pl-\[22px\]|justify-start pl-0\.5 pr-\[22px\]/);
  assert.match(ball, /<span className="min-w-0 truncate">\{engineLabel\}<\/span>/);
  assert.match(ball, /<span className="shrink-0 tabular-nums">· \{speedLabel\}<\/span>/);
  assert.match(ball, /title=\{`\$\{engineLabel\} · \$\{speedLabel\}`\}/);
  assert.doesNotMatch(ball, /\{engineLabel\} · \{speedLabel\}<\/p>/);

  const spectrum = read("src/lib/useAudioSpectrum.ts");
  // 不创建任何 Web Audio 输出节点，朗读始终由原生 <audio> 直接播放
  assert.doesNotMatch(spectrum, /new (window\.)?AudioContext|webkitAudioContext|createMediaElementSource|captureStream|createAnalyser|createGain|destination/);
  assert.doesNotMatch(spectrum, /__bbRigDebug|__bbEnvelopeDebug|__bbSysDebug/);
  assert.match(spectrum, /analyzeWavDataUrl/);
  assert.match(spectrum, /isPageTurning: \(\) => boolean/);
  assert.match(spectrum, /new Worker\(new URL\("\.\/wavSpectrum\.worker\.ts", import\.meta\.url\), \{ type: "module" \}\)/);
  assert.match(spectrum, /levelsAtTime\(envelope, audio\.currentTime\)/);
  assert.match(spectrum, /painter\.current\?\.\(levels\)/);
  const picker = read("src/components/WaveStylePicker.tsx");
  assert.match(picker, /createPainter\(canvas,style/);
  assert.match(picker, /persistSettings\(\{ttsWaveStyle:next\}\)/);

  const reader = read("src/pages/Reader.tsx");
  assert.equal((reader.match(/<FloatingTtsBall/g) ?? []).length, 1);
  // 悬浮球固定左控制区较窄：Hojo 只显示模型简称，倍速仍完整；完整名称留在设置页。
  assert.match(reader, /provider === "hojo40"\s*\? "Hojo 40M"\s*: provider === "hojo80"\s*\? "Hojo 80M"/);
  assert.doesNotMatch(reader, /"Hojo 40M 本地"|"Hojo 80M 本地"/);
  assert.match(reader, /audioElement=\{playerRef\.current\?\.audioElement \?\? null\}/);
  assert.doesNotMatch(reader, /onBackToReader/);
  assert.match(reader, /updateTrack\(selected\);[\s\S]{0,120}setBarsVisible\(false\);\s*setMoreOpen\(false\);/);
  assert.match(read("src/lib/tts.ts"), /readonly audioElement: HTMLAudioElement \| null/);
  assert.match(read("src/lib/systemTts.ts"), /readonly audioElement: HTMLAudioElement \| null = null/);
  assert.doesNotMatch(read("src/components/ReaderTools.tsx"), /ReaderSelectionTracker|setPointerCapture/);
});

test("听书控制、声音弹窗和 Android 音频焦点跟随当前会话", () => {
  const reader = read("src/pages/Reader.tsx");
  assert.match(reader, /const provider = track\?\.config\.provider/);
  assert.match(reader, /publishListening\([^\n]+provider === "system"\)/);
  assert.match(reader, /voiceLabel\(provider, track\.config\.voice\)/);
  assert.match(reader, /speedLabel\(provider, track\.config\.speed\)/);
  assert.match(reader, /<VoicePicker [^\n]+active=\{track\?\.config\}/);
  const picker = read("src/components/ReaderTools.tsx");
  assert.match(picker, /useState\(active\?\.provider \?\?/);
  assert.match(picker, /provider !== active\.provider/);
});

test("系统 TTS 通过原生 onAudioAvailable 实时 PCM 驱动频谱，不改变播放路径", () => {
  const bridge = read("src-tauri/gen/android/app/src/main/java/com/boobox/reader/SystemTtsBridge.kt");
  assert.match(bridge, /override fun onAudioAvailable\(utteranceId: String\?, audio: ByteArray\?\)/);
  assert.match(bridge, /android\.util\.Base64\.encodeToString\(audio, android\.util\.Base64\.NO_WRAP\)/);
  assert.match(bridge, /obj\.put\("type", "audio"\)/);
  assert.doesNotMatch(bridge, /__bbAudioProbe|__bbTtsProbe|audioCallbacks/);

  const system = read("src/lib/systemTts.ts");
  assert.match(system, /export function subscribeSystemTtsAudio/);
  assert.match(system, /if \(ev\.type === "audio"\)/);
  assert.match(system, /for \(const listener of audioListeners\)/);
  assert.match(system, /listener\(\{ type: "audio", id: ev\.id, data: ev\.data, current: ev\.id === this\.curId && this\.phase === "playing" \}\)/);
  assert.match(system, /listener\(\{ type: "start", id: ev\.id \}\)/);
  assert.match(system, /this\.phase !== "paused" && this\.phase !== "idle"/);

  const spectrum = read("src/lib/useAudioSpectrum.ts");
  assert.match(spectrum, /import \{ subscribeSystemTtsAudio \} from "\.\/systemTts"/);
  assert.match(spectrum, /const SYSTEM_TTS_SAMPLE_RATE = 24000;/);
  assert.match(spectrum, /const SYSTEM_TTS_FFT_SIZE = 1024;/);
  assert.match(spectrum, /decodePcm16Base64\(ev\.data\)/);
  assert.match(spectrum, /computeEnvelope\(frame, SYSTEM_TTS_SAMPLE_RATE, SYSTEM_TTS_FPS\)\.levels\[0\]/);
  assert.match(spectrum, /while \(merged\.length - offset >= SYSTEM_TTS_FFT_SIZE\)/);
  // 按 utteranceId 分开缓存，每句 onStart 时切到自己的队列并从第一帧重新计时
  assert.match(spectrum, /const queues = new Map<string, Float32Array\[\]>\(\);/);
  assert.match(spectrum, /if \(ev\.type === "start" \|\| \(ev\.current && !activeId\)\) \{[\s\S]*activeId = ev\.id;[\s\S]*nextFrameAt = performance\.now\(\);/);
  assert.match(spectrum, /const target = queues\.get\(ev\.id\) \?\? \[\];/);
  assert.match(spectrum, /const frame = activeQueue\[count - 1\]/);
  assert.match(spectrum, /const MAX_SYSTEM_TOTAL_FRAMES = 3600;/);
  assert.match(spectrum, /if \(current === "paused" \|\| current === "idle"\) \{ reset\(\); paintFloor\(\); return; \}/);
  assert.match(spectrum, /if \(current !== "playing"\) \{ paintFloor\(\); return; \}/);

  const wav = read("src/lib/wavEnvelope.ts");
  assert.match(wav, /export function decodePcm16Base64/);
});
