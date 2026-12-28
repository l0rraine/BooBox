import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PageStrip } from "../src/lib/pageStrip.ts";
import { setReaderVisible } from "../src/lib/android.ts";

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
  assert.match(spectrum, /const TURN_SETTLE_MS = 600;/);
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
test("滑动翻页：线性剩余补间、接缝光影与稳定的正文图层", () => {
  const strip = read("src/lib/pageStrip.ts");
  const reader = read("src/pages/Reader.tsx");

  // slide 模式：横拖时接管画面，移动直接改图层 transform，松手从手指位置补齐剩余位移。
  assert.match(strip, /private dragActive = false;/);
  assert.match(strip, /beginDrag\(touchY = 0\.85\): number \| null \{[\s\S]*?const held = this\.target - centered \+ offset;[\s\S]*?this\.layer\.style\.transform = this\.slide\(held\);[\s\S]*?return held;/);
  assert.match(strip, /dragTo\(offset: number, direction: -1 \| 0 \| 1 = 0\) \{[\s\S]*?this\.dragOffset = next;[\s\S]*?this\.layer\.style\.transform = this\.slide\(next\);[\s\S]*?this\.paintShadow\(next\);/);
  assert.match(strip, /cancelDrag\(\) \{[\s\S]*?const duration = settleMs\(Math\.min\(1, Math\.abs\(from\) \/ this\.step\), 0\);[\s\S]*?this\.layer\.animate\([\s\S]*?easing: "linear"[\s\S]*?this\.animTo = 0;/);
  assert.match(strip, /from = previous - this\.dragOffset;/);
  assert.match(strip, /const duration = settleMs\(0, Math\.min\(1, distance \/ this\.step\), Math\.max\(0, durationMs\)\);[\s\S]*?easing: "linear"/);
  assert.doesNotMatch(strip, /interrupted \? 155|Math\.max\(110, Math\.round\(220|cubic-bezier\(\.22,1,\.36,1\)", fill: "both" \},\s*\);\s*this\.animation = animation;\s*this\.animTo = 0/);

  // 接缝光影：两个 pointer-events:none 的绝对定位层跟随图层，只压在新页露出侧；
  // 强度用 sin(pi*p)，0/1 严格归零；rAF 只更新两个光影节点，不触发 React state。
  assert.match(strip, /el\.dataset\.pageTurnShadow = "true";/);
  assert.match(strip, /pointerEvents: "none"/);
  // 光影层从创建起就常驻提升，补间只插值 opacity；动态提升或逐帧写样式都会在真机抢主线程。
  assert.match(strip, /willChange: "opacity"/);
  assert.match(strip, /linear-gradient\(to right, rgba\(0,0,0,0\.34\) 0%, rgba\(0,0,0,0\.12\) 42%, rgba\(0,0,0,0\) 100%\)/);
  assert.match(strip, /linear-gradient\(to left, rgba\(0,0,0,0\.34\) 0%, rgba\(0,0,0,0\.12\) 42%, rgba\(0,0,0,0\) 100%\)/);
  assert.match(strip, /const strength = dir === 0 \|\| progress <= 0 \|\| progress >= 1 \? 0 : Math\.sin\(Math\.PI \* progress\);/);
  assert.match(strip, /Math\.min\(30 \/ \(window\.devicePixelRatio \|\| 1\), span \* 0\.08\)/);
  assert.match(strip, /private animateShadow\(startOffset: number, endOffset: number, duration: number\) \{[\s\S]*?if \(crossesZero\) \{\s*this\.startShadowLoop\(\);\s*return;\s*\}[\s\S]*?const parts = 12;[\s\S]*?this\.shadowAnim = active\.animate\(frames, \{ duration, easing: "linear", fill: "both" \}\);/);
  assert.match(strip, /private startShadowLoop\(\) \{[\s\S]*?this\.paintShadow\(this\.currentOffset\(\)\);[\s\S]*?requestAnimationFrame\(tick\);/);
  assert.match(strip, /destroy\(\) \{[\s\S]*?this\.shadows\?\.forward\.remove\(\);[\s\S]*?this\.shadows\?\.backward\.remove\(\);/);

  // 仅视口裁剪正文，固定的三屏裁剪层会截掉后续页面。
  assert.match(reader, /turnMode === "slide" \|\| old \? "absolute top-0 h-full w-full overflow-visible"/);
  assert.doesNotMatch(strip, /host\.style\.(opacity|overflow) =/);

  // 阅读页手势接线：slide 和 curl 走方向锁状态机，松手由 commit/cancel/boundary 决定；
  // scroll / none 保留原 pageSwipe；键盘整段翻页可传入 100ms。
  const gesture = reader.slice(reader.indexOf("onTouchStart="), reader.indexOf("onTouchCancel="));
  assert.doesNotMatch(gesture.split("onTouchMove=")[0], /beginDrag/);
  assert.match(gesture, /Math\.abs\(dx\)>=TURN_DIRECTION_SLOP && Math\.abs\(dx\)>Math\.abs\(dy\)\*0\.8[\s\S]*?beginDrag\(start\.y \/ Math\.max\(1, size\.h\)\)/);
  assert.match(gesture, /new ReaderTurnDrag\(\{startX:start\.x,width:stride\*colsPerView,initialOffset:base\}\)/);
  assert.match(reader, /const atEdge=dir>0 \? next>=pageCount : next<0;\s*if \(!atEdge\) pageStrip\.current\?\.dragTo\(drag\.offset,dir\);/);
  assert.match(reader, /const action=drag\.release\(\{atEdge\}\);/);
  assert.match(reader, /if \(action==="cancel"\) \{[\s\S]*?pageStrip\.current\?\.cancelDrag\(\);\s*return;/);
  assert.match(reader, /if \(action==="boundary"\) \{[\s\S]*?pageStrip\.current\?\.cancelDrag\(\);\s*advancePage\(dir\);\s*return;/);
  assert.match(reader, /const dir=pageSwipe\(dx,dy,e\.timeStamp-start\.at,paged\);[\s\S]*?Math\.abs\(dx\)<=EDGE_BOUNDARY_DISTANCE/);
  assert.match(reader, /advancePage\(-1, KEY_TURN_MS\);/);
  assert.match(reader, /advancePage\(1, KEY_TURN_MS\);/);
  assert.match(reader, /pageStrip\.current\?\.moveTo\(next \* stride, durationMs\);[\s\S]*?setPageIdx\(next\);/);
  assert.match(reader, /onTouchCancel=\{\(\) => \{[\s\S]*?pageStrip\.current\?\.cancelDrag\(\);/);
  assert.ok((reader.match(/pageStrip\.current\?\.cancelDrag\(\)/g) ?? []).length >= 6);
});

test("单页和双页接缝预先定位，拖动与动画接手不再同步读取宽度", t => {
  globalThis.window = { devicePixelRatio: 2 };
  globalThis.document = {
    addEventListener() {}, removeEventListener() {},
    createElement: () => ({
      style: {}, dataset: {}, setAttribute() {}, remove() {},
      animate: (frames, options) => ({ frames, ...options, cancel() {}, effect: { getComputedTiming: () => ({progress: 0.5}) } }),
    }),
  };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  for (const cols of [1, 2]) {
    const step = 400 * cols;
    const host = {style: {}, get clientWidth() { assert.fail("拖动不能读取布局"); }};
    const shadows = [];
    const layer = Object.assign(document.createElement(), {
      ownerDocument: document, parentElement: host, appendChild: el => shadows.push(el),
    });
    const article = document.createElement();
    const strip = new PageStrip(layer, article, step, "slide", 0, {pageWidth: 360, gap: 40, cols});
    const [forward, backward] = shadows;
    assert.equal(forward.style.width, "15px");
    assert.equal(parseFloat(forward.style.left), step);
    assert.equal(parseFloat(backward.style.left), -40 - 15);
    assert.equal(strip.beginDrag(), 0);
    strip.dragTo(-step / 2, 1);
    assert.equal(forward.style.opacity, "1");
    strip.moveTo(step);
    const animation = strip.animation;
    assert.equal(animation.duration, 150);
    strip.moveTo(step);
    assert.equal(strip.animation, animation, "React 同步页码不能重启动画");
    assert.equal(strip.beginDrag(), step / 4);
    assert.equal(forward.style.transform, "");
    assert.equal(layer.style.transform, "translate3d(" + (-step * 0.75) + "px, 0, 0)");
    strip.dragTo(-10, 1);
    assert.equal(forward.style.transform, "translate3d(" + step + "px, 0, 0)");
    strip.cancelDrag();
    strip.animation.onfinish();
    assert.equal(layer.style.transform, "translate3d(" + (-step) + "px, 0, 0)");
    assert.equal(forward.style.opacity, "0");
    for (const page of [2, 3, 4, 5, 4, 3, 2, 1, 0]) {
      const before = layer.style.transform;
      strip.moveTo(page * step);
      const { frames } = strip.animation;
      assert.equal(frames[0].transform, before);
      const final = frames[1].transform;
      assert.equal(layer.style.transform, final);
      strip.animation.onfinish();
      assert.equal(layer.style.transform, final, "落位后不能把变换从合成层移回正文");
      assert.equal(article.style.transform, undefined);
    }
    strip.destroy();
    assert.equal(layer.style.transform, "");
  }
});

test("阅读页通知 Android 进入和退出，兼容仅支持选词的旧桥和桌面端", t => {
  const changes = [];
  const ui = { setReaderVisible: active => changes.push(active), setReaderSelectionMode: () => changes.push("legacy") };
  globalThis.window = { __BBAndroidUi: ui };
  t.after(() => { delete globalThis.window; });
  setReaderVisible(true);
  setReaderVisible(false);
  delete ui.setReaderVisible;
  setReaderVisible(true);
  delete window.__BBAndroidUi;
  setReaderVisible(false);
  assert.deepEqual(changes, [true, false, "legacy"]);
});
