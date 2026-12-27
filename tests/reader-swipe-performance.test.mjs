import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

test("朗读期间前后滑动不占主线程：频谱离线 Worker、翻页暂停绘制、定位与状态栏缓存", () => {
  const spectrum = read("src/lib/useAudioSpectrum.ts");
  const worker = read("src/lib/wavSpectrum.worker.ts");
  const ball = read("src/components/FloatingTtsBall.tsx");
  const reader = read("src/pages/Reader.tsx");

  // 整段 WAV 包络只在独立 Worker 算，主线程不逐帧读 audio.src 或做 FFT。
  assert.match(spectrum, /isPageTurning: \(\) => boolean/);
  assert.match(spectrum, /new Worker\(new URL\("\.\/wavSpectrum\.worker\.ts", import\.meta\.url\), \{ type: "module" \}\)/);
  assert.match(spectrum, /audio\.addEventListener\("loadstart", onLoad\)/);
  assert.match(spectrum, /audio\.getAttribute\("src"\)/);
  assert.doesNotMatch(spectrum, /audio\.src/);
  assert.match(spectrum, /worker\.postMessage\(\{ generation: \+\+generation, src \}\)/);
  assert.match(spectrum, /if \(data\.generation === generation && !pending\) receive\(data\.envelope\)/);
  // loadstart 晚于派发到达时，只有 src 真的变了才作废在途结果。
  assert.match(spectrum, /const onLoad = \(\) => \{\s*if \(\(audio\.getAttribute\("src"\) \?\? ""\) !== requestedSrc\) pending = true;\s*\};/);
  // Worker 不可用时可回落到主线程同步分析，保证频谱仍可用。
  assert.match(spectrum, /worker\.onerror = \(\) => \{[\s\S]*worker = undefined;[\s\S]*pending = true;/);
  assert.match(spectrum, /else receive\(analyzeWavDataUrl\(src\)\)/);
  // 翻页动画期间以及结束后补栅格窗口内都不绘制，避免第一帧重绘撞上 WebView 补栅格。
  assert.match(spectrum, /const TURN_SETTLE_MS = 250;/);
  assert.match(spectrum, /if \(isPageTurning\(\)\) \{ settleUntil = now \+ TURN_SETTLE_MS; return; \}/);
  assert.match(spectrum, /if \(now < settleUntil \|\| now - last < 33 \|\| phaseRef\.current !== "playing" \|\| document\.hidden\) return;/);
  assert.match(worker, /import \{ analyzeWavDataUrl \} from "\.\/wavEnvelope";/);
  assert.match(worker, /self\.postMessage\(\{ generation: data\.generation, envelope: analyzeWavDataUrl\(data\.src\) \}\)/);

  // 系统 TTS：收片只存采样窗，绘制时才做一次 FFT；总帧数有上限。
  assert.match(spectrum, /const MAX_SYSTEM_TOTAL_FRAMES = 3600;/);
  assert.match(spectrum, /target\.push\(merged\.subarray\(offset, offset \+ SYSTEM_TTS_FFT_SIZE\)\)/);
  assert.match(spectrum, /const frame = activeQueue\[count - 1\];/);
  assert.match(spectrum, /painter\.current\(computeEnvelope\(frame, SYSTEM_TTS_SAMPLE_RATE, SYSTEM_TTS_FPS\)\.levels\[0\]\)/);
  assert.match(spectrum, /for \(const q of queues\.values\(\)\) total \+= q\.length;/);
  assert.match(spectrum, /if \(now < settleUntil \|\| !painter\.current\) return;/);
  assert.equal((spectrum.match(/settleUntil = now \+ TURN_SETTLE_MS/g) ?? []).length, 2);

  // 悬浮球：跨桥状态栏高度只在挂载 / resize 读取，形变走 transform。
  assert.match(ball, /const \[statusHeight, setStatusHeight\] = useState\(statusBarHeightCss\);/);
  assert.match(ball, /const savedPos = useMemo\(\(\) => pos \?\? loadBallPosition\(vp, BALL_SIZE, BALL_SIZE\),/);
  assert.match(ball, /function translateBox\(left: number, top: number\) \{\s*return \{ left: 0, top: 0, transform: `translate3d\(\$\{left\}px, \$\{top\}px, 0\)` \};\s*\}/);
  assert.match(ball, /const boxTransition = drag \? "none" : "transform 180ms ease, width 180ms ease, height 180ms ease";/);
  assert.match(ball, /useAudioSpectrum\(audioElement, ttsPhase, painter, style !== "off", isPageTurning\)/);

  // 阅读页：翻页 / 滚动动画期间暂停频谱，同句定位复用页码避免 Range 强制布局。
  assert.match(reader, /const isPageTurning = useCallback\(\(\) => !!pageStrip\.current\?\.animation \|\|/);
  assert.match(reader, /\(!pagedRef\.current && scrollSettled\.current !== undefined\)/);
  assert.match(reader, /scrollSettled\.current = undefined;\s*rejoin\.current\(\);/);
  assert.match(reader, /isPageTurning=\{isPageTurning\}/);
  assert.match(reader, /measuredCue\.current = null;/);
  assert.match(reader, /if \(paged && cached\?\.para === i && cached\.offset === offset\) \{\s*return alignCuePage\(cached\.page\);\s*\}/);
  assert.match(reader, /measuredCue\.current = \{ para: i, offset, page: target \};/);

  // 听书控制进度条只在松手 / 抬键时提交跳转，不随拖动逐帧重启合成。
  const sheet = read("src/components/ListeningSheet.tsx");
  assert.match(sheet, /onChange=\{e => setPreview\(Number\(e\.target\.value\)\)\}/);
  assert.match(sheet, /onPointerUp=\{e => commit\(e\.currentTarget\.value\)\}/);
  assert.doesNotMatch(sheet, /onInput=\{[^}]*seek/);
});

test("播放态频谱画布提升为独立合成层，设置页模拟预览不提升", () => {
  const picker = read("src/components/WaveStylePicker.tsx");
  // 频谱画布若与正文共层，翻页时每次 canvas 重绘都会让 WebView 重新栅格化正文大图层。
  assert.match(picker, /style=\{painter \? \{ transform: "translateZ\(0\)", willChange: "transform" \} : undefined\}/);
  assert.match(picker, /<canvas ref=\{element\} aria-hidden="true" width=\{150\} height=\{150\}/);
  // 模拟预览画布（不传 painter）保持原样，不额外占用合成层。
  assert.match(picker, /<WaveCanvas style=\{style\}\/>/);
  assert.equal((picker.match(/translateZ\(0\)/g) ?? []).length, 1);
  assert.equal((picker.match(/willChange: "transform"/g) ?? []).length, 1);
});
