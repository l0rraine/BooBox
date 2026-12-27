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
  assert.match(spectrum, /if \(now - last < 33 \|\| phaseRef\.current !== "playing" \|\| document\.hidden \|\| isPageTurning\(\)\) return;/);
  assert.match(worker, /import \{ analyzeWavDataUrl \} from "\.\/wavEnvelope";/);
  assert.match(worker, /self\.postMessage\(\{ generation: data\.generation, envelope: analyzeWavDataUrl\(data\.src\) \}\)/);

  // 系统 TTS：收片只存采样窗，绘制时才做一次 FFT；总帧数有上限。
  assert.match(spectrum, /const MAX_SYSTEM_TOTAL_FRAMES = 3600;/);
  assert.match(spectrum, /target\.push\(merged\.subarray\(offset, offset \+ SYSTEM_TTS_FFT_SIZE\)\)/);
  assert.match(spectrum, /const frame = activeQueue\[count - 1\];/);
  assert.match(spectrum, /painter\.current\(computeEnvelope\(frame, SYSTEM_TTS_SAMPLE_RATE, SYSTEM_TTS_FPS\)\.levels\[0\]\)/);
  assert.match(spectrum, /for \(const q of queues\.values\(\)\) total \+= q\.length;/);
  assert.match(spectrum, /if \(isPageTurning\(\) \|\| !painter\.current\) return;/);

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
