import { startSpectrumClock } from "../../src/lib/spectrumClock.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { releaseFoldTime } from "../../src/lib/paperFold.ts";
import { paintSentenceBackground } from "../../src/lib/sentenceBackground.ts";
import { PageStrip } from "../../src/lib/pageStrip.ts";
import { setReaderVisible } from "../../src/lib/android.ts";

const root = new URL("../../", import.meta.url);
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
  assert.doesNotMatch(spectrum, /requestAnimationFrame/);
  assert.equal(spectrum.split("startSpectrumClock(isPageTurning, tick)").length, 3);
  assert.match(worker, /import \{ analyzeWavDataUrl \} from "\.\/wavEnvelope";/);
  assert.match(worker, /const envelope = analyzeWavDataUrl\(data.src\)/);
  assert.match(worker, /if \(!data.native\) \{\s*self.postMessage\(\{ generation: data.generation, envelope \}\)/);

  // 系统 TTS：收片只存采样窗，绘制时才做一次 FFT；总帧数有上限。
  assert.match(spectrum, /const MAX_SYSTEM_TOTAL_FRAMES = 3600;/);
  assert.match(spectrum, /target\.push\(merged\.subarray\(offset, offset \+ SYSTEM_TTS_FFT_SIZE\)\)/);
  assert.match(spectrum, /const frame = activeQueue\[count - 1\];/);
  assert.match(spectrum, /painter\.current\(computeEnvelope\(frame, SYSTEM_TTS_SAMPLE_RATE, SYSTEM_TTS_FPS\)\.levels\[0\]\)/);
  assert.match(spectrum, /for \(const q of queues\.values\(\)\) total \+= q\.length;/);

  assert.match(ball, /const BallSurface = memo/);
  assert.match(ball, /if \(isPageTurning\(\)\) timer = window.setTimeout\(settle, 150\)/);
  assert.match(reader, /onToggleSpeak=\{toggleFromBall\}/);
  // 悬浮球：跨桥状态栏高度只在挂载 / resize 读取，形变走 transform。
  assert.match(ball, /const \[statusHeight, setStatusHeight\] = useState\(statusBarHeightCss\);/);
  assert.match(ball, /const savedPos = useMemo\(\(\) => pos \?\? loadBallPosition\(vp, BALL_SIZE, BALL_SIZE\),/);
  assert.match(ball, /function translateBox\(left: number, top: number\) \{\s*return \{ left: 0, top: 0, transform: `translate3d\(\$\{left\}px, \$\{top\}px, 0\)` \};\s*\}/);
  assert.match(ball, /const boxTransition = drag \? "none" : "transform 180ms ease, width 180ms ease, height 180ms ease";/);
  assert.match(ball, /useAudioSpectrum\(audioElement, ttsPhase, painter,\s*foreground && !native\.supported && !hidden && !showFull && style !== "off" && ttsPhase !== "paused", isPageTurning\)/);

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
test("滑动翻页：弹簧落位、无阴影与稳定的正文图层", () => {
  const strip = read("src/lib/pageStrip.ts");
  const reader = read("src/pages/Reader.tsx");

  // slide 模式：横拖时接管画面，移动直接改图层 transform，松手从手指位置补齐剩余位移。
  assert.match(strip, /private dragActive = false;/);
  assert.match(strip, /beginDrag\(touchY = 0\.85\): number \| null \{[\s\S]*?const held = this\.target - centered \+ offset;[\s\S]*?this\.layer\.style\.transform = this\.slide\(held\);[\s\S]*?return held;/);
  assert.match(strip, /dragTo\(offset: number, direction: -1 \| 0 \| 1 = 0\) \{[\s\S]*?this\.dragOffset = next;[\s\S]*?this\.layer\.style\.transform = this\.slide\(next\);/);
  assert.match(strip, /this\.animateSlide\(from, 0, \{ velocity \}\)/);
  assert.match(strip, /from = previous - this\.dragOffset;/);
  assert.match(strip, /slideMotion\(delta, motion\)/);
  assert.doesNotMatch(strip, /pageTurnShadow|paintShadow|linear-gradient/);

  // 仅视口裁剪正文，固定的三屏裁剪层会截掉后续页面。
  assert.match(reader, /turnMode === "slide" \|\| old \? "absolute top-0 h-full w-full overflow-visible"/);
  assert.doesNotMatch(strip, /host\.style\.(opacity|overflow) =/);

  // 阅读页手势接线：slide 和 curl 走方向锁状态机，松手由 commit/cancel/boundary 决定；
  // scroll / none 保留原 pageSwipe；键盘整段翻页可传入 100ms。
  const gesture = reader.slice(reader.indexOf("onTouchStart="), reader.indexOf("onTouchCancel="));
  assert.doesNotMatch(gesture.split("onTouchMove=")[0], /beginDrag/);
  assert.match(gesture, /Math\.abs\(dx\)>=TURN_DIRECTION_SLOP && Math\.abs\(dx\)>Math\.abs\(dy\)\*0\.8[\s\S]*?beginDrag\(start\.paperY\)/);
  assert.match(gesture, /new ReaderTurnDrag\(\{startX:start\.x,width:stride\*colsPerView,initialOffset:base\}\)/);
  assert.match(reader, /const atEdge=dir>0 \? next>=pageCount : next<0;\s*if \(!atEdge\) pageStrip\.current\?\.dragTo\(drag\.offset,dir\);/);
  assert.match(reader, /const action=drag\.release\(\{atEdge\}\);/);
  assert.match(reader, /if \(action==="cancel"\) \{[\s\S]*?pageStrip\.current\?\.cancelDrag\(swipeMotion\?\.velocity\);\s*return;/);
  assert.match(reader, /if \(action==="boundary"\) \{[\s\S]*?pageStrip\.current\?\.cancelDrag\(\);\s*advancePage\(dir, swipeMotion\);\s*return;/);
  assert.match(reader, /const dir=pageSwipe\(dx,dy,e\.timeStamp-start\.at,paged\);[\s\S]*?Math\.abs\(dx\)<=EDGE_BOUNDARY_DISTANCE/);
  assert.match(reader, /advancePage\(-1, KEY_TURN_MS\);/);
  assert.match(reader, /advancePage\(1, KEY_TURN_MS\);/);
  assert.match(reader, /pageStrip\.current\?\.moveTo\(next \* stride, motion\);[\s\S]*?setPageIdx\(next\);/);
  assert.match(reader, /onTouchCancel=\{\(\) => \{[\s\S]*?pageStrip\.current\?\.cancelDrag\(\);/);
  assert.ok((reader.match(/pageStrip\.current\?\.cancelDrag\(\)/g) ?? []).length >= 6);
});

test("正文、排版预览和字重示例共用同色字形，不用文字描边", () => {
  const reader = read("src/pages/Reader.tsx");
  assert.doesNotMatch(reader, /WebkitTextStroke|text-stroke/);
  assert.equal(reader.match(/textShadow: fontWeightShadow\(settings.fontWeight, settings.fontSize\)/g)?.length, 2);
  assert.match(reader, /textShadow: fontWeightShadow\(weight, 15\)/);
});

test("滑动朗读高亮保留跨栏句子的行框，跟随正文平移，不改正文内容", () => {
  const reader = read("src/pages/Reader.tsx");
  assert.match(reader, /turnMode === "slide" && sentenceBackground.current[^{]*\{\s*return paintSentenceBackground/);
  const host = {
    ownerDocument: { createElement: () => ({style: {}}) },
    getBoundingClientRect: () => ({left: -760, top: 50}),
    replaceChildren(...blocks) { this.blocks = blocks; },
  };
  const clear = paintSentenceBackground(host, { getClientRects: () => [
    {left: 155.5, top: 650, width: 121, height: 26},
    {left: 410, top: 52.5, width: 0, height: 26},
    {left: 410, top: 52.5, width: 305.5, height: 26},
  ] });
  assert.deepEqual(host.blocks.map(({style: s}) => [s.left, s.top, s.width, s.height]), [
    ["915.5px", "600px", "121px", "26px"],
    ["1170px", "2.5px", "305.5px", "26px"],
  ]);
  clear();
  assert.deepEqual(host.blocks, []);
});

test("连续右滑只结算最后一页，点按打断和取消也能正确落位", t => {
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  t.after(() => { delete globalThis.document; });
  const layer = { style: {}, animate: () => ({ cancel() {} }) };
  const strip = new PageStrip(layer, { style: {} }, 400, "slide", 17 * 400, { pageWidth: 400, gap: 0, cols: 1 });
  const pages = [];
  for (let page = 16; page >= 5; page--) {
    strip.beginTouch();
    strip.finishSlide();
    strip.beginDrag();
    strip.dragTo(210, -1);
    strip.moveTo(page * 400, { velocity: 1 });
    strip.commitPage(() => pages.push(page));
    strip.endTouch();
    assert.deepEqual(pages, []);
  }
  strip.animation.onfinish();
  assert.deepEqual(pages, [5]);
  assert.equal(layer.style.transform, "translate3d(-2000px, 0, 0)");
  for (const cancel of [true, false]) {
    strip.moveTo(cancel ? 1600 : 1200);
    strip.commitPage(() => pages.push(cancel ? 4 : 3));
    strip.beginTouch();
    strip.finishSlide();
    if (cancel) {
      strip.beginDrag();
      strip.cancelDrag();
    }
    assert.equal(pages.at(-1), cancel ? 5 : 4);
    strip.endTouch();
  }
  assert.deepEqual(pages, [5, 4, 3]);
  strip.destroy();
});

test("单页和双页不再创建接缝，拖动与动画接手不再同步读取宽度", t => {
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
    assert.deepEqual(shadows, []);
    assert.equal(strip.beginDrag(), 0);
    strip.dragTo(-step / 2, 1);
    strip.moveTo(step);
    const animation = strip.animation;
    assert.ok(animation.frames.length > 2);
    assert.equal(animation.frames[0].transform, "translate3d(" + (-step / 2) + "px, 0, 0)");
    assert.equal(animation.frames.at(-1).transform, "translate3d(" + (-step) + "px, 0, 0)");
    strip.moveTo(step);
    assert.equal(strip.animation, animation, "React 同步页码不能重启动画");
    const held = strip.beginDrag();
    assert.ok(held > 0 && held < step / 4, "接手时按弹簧的实际位置计算");
    assert.equal(layer.style.transform, "translate3d(" + (held - step) + "px, 0, 0)");
    strip.dragTo(-10, 1);
    strip.cancelDrag();
    strip.animation.onfinish();
    assert.equal(layer.style.transform, "translate3d(" + (-step) + "px, 0, 0)");
    strip.moveTo(2 * step, 220);
    assert.equal(strip.animation.duration, 220);
    assert.equal(strip.animation.easing, "cubic-bezier(.215,.61,.355,1)");
    let updates = 0;
    strip.afterTurn(() => updates++);
    const cancelHighlight = strip.afterTurn(() => assert.fail("过期的朗读高亮不能重放"));
    cancelHighlight();
    assert.equal(updates, 0);
    strip.finishSlide();
    assert.equal(updates, 1);
    assert.equal(strip.animation, null);
    assert.equal(strip.beginDrag(), 0);
    strip.cancelDrag();
    strip.moveTo(3 * step);
    strip.afterTurn(() => updates++);
    strip.moveTo(4 * step);
    assert.equal(updates, 2);
    strip.afterTurn(() => updates++);
    assert.equal(strip.animation.frames[0].transform, "translate3d(" + (-3 * step) + "px, 0, 0)", "连点时不累积上一次未完成的位移");
    strip.animation.onfinish();
    assert.equal(updates, 3);
    strip.moveTo(step);
    for (const page of [2, 3, 4, 5, 4, 3, 2, 1, 0]) {
      const before = layer.style.transform;
      strip.moveTo(page * step);
      const { frames } = strip.animation;
      assert.equal(strip.animation.duration, 220);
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

test("Android 静态阅读时释放高刷，横拖结束后覆盖回弹时长", () => {
  const activity = read("src-tauri/gen/android/app/src/main/java/com/boobox/reader/MainActivity.kt");
  assert.ok(activity.includes("if (!readerVisible || activityPaused || !readerTurning)"));
  assert.ok(activity.includes("view.postDelayed(releaseRefresh, 400L)"));
  assert.match(activity, /ACTION_DOWN -> [\s\S]*?beginReaderRefresh\(\)[^}]*postDelayed\(releaseRefresh, 350L\)/);
  assert.match(activity, /if \(!readerTurning && Build.VERSION.SDK_INT >= 30[^}]*SOURCE_TOUCHSCREEN[^}]*SOURCE_CLASS_POINTER[^}]*postDelayed\(restoreInput, 48L\)/);
  assert.match(activity, /val restoreInput = Runnable [^}]*SOURCE_CLASS_NONE/);
  assert.match(activity, /ACTION_CANCEL -> if \(readerTurning\) \{\s*finishEarlyInput\(\)/);
  assert.ok(activity.includes("params.preferredDisplayModeId = target.modeId"));
  assert.ok(activity.includes("web?.requestedFrameRate = target.refreshRate"));
  assert.ok(activity.includes("params.preferredDisplayModeId = previous.modeId"));
  assert.ok(activity.includes("mainWebView?.requestedFrameRate = previous.webRate"));
  assert.ok(activity.includes("params.preferredRefreshRate = previous.rate"));
  assert.match(activity, /fun requestPageRefresh\(\)[^}]*beginReaderRefresh\(\)[^}]*postDelayed\(releaseRefresh, 400L\)/);
  assert.match(read("src/pages/Reader.tsx"), /function alignCuePage[^}]*requestPageRefresh\(\);[^}]*setPageIdx\(target\);/);
});

test("频谱在翻页时休眠，回到前台只恢复一个时钟，卸载取消定时器", t => {
  const timers = new Map();
  let seq = 0, turning = false, draws = 0;
  globalThis.document = new EventTarget();
  globalThis.window = {
    setTimeout(fn, ms) { timers.set(++seq, {fn, ms}); return seq; },
    clearTimeout(id) { timers.delete(id); }
  };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  function run(delay) {
    assert.equal(timers.size, 1);
    const [id, task] = [...timers][0];
    assert.equal(task.ms, delay);
    timers.delete(id);
    task.fn();
  }
  const stop = startSpectrumClock(() => turning, () => draws++);
  run(0);
  turning = true;
  run(1000 / 30);
  run(150);
  turning = false;
  run(150);
  assert.equal(draws, 1);
  run(600);
  assert.equal(draws, 2);
  document.hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(timers.size, 0);
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  run(0);
  stop();
  assert.equal(timers.size, 0);
});

test("后台朗读请求 1Hz，原生频谱只缓存不绘制，网页频谱分析停止，滚动中续期高刷", () => {
  const dir = "src-tauri/gen/android/app/src/main/java/com/boobox/reader/";
  const activity = read(dir + "MainActivity.kt");
  const surface = read(dir + "ListeningSurface.kt");
  const bridge = read(dir + "SystemTtsBridge.kt");
  const ball = read("src/lib/nativeListeningBall.ts");
  assert.match(activity, /override fun onPause\(\)[^}]*updateForeground\(false\)/);
  assert.match(activity, /!spectrumForeground && ttsKeepAlive[\s\S]*preferredRefreshRate = 1f[\s\S]*requestedFrameRate = 1f/);
  // 系统 TTS 后台仍累积 PCM 帧（只缓存不绘制），回前台按原句时间轴续画；网页回退路径后台不收事件。
  assert.match(bridge, /activity\.listeningSurface\?\.pcm\(utteranceId, audio\)[\s\S]*?if \(!activity\.spectrumForeground \|\| !spectrumEnabled \|\| activity\.readerTurning\) return/);
  assert.match(surface, /fun pcm\(id: String, bytes: ByteArray\) \{\s*if \(!capture\) return/);
  const foregroundBlock = surface.slice(surface.indexOf("fun foreground"), surface.indexOf("override fun surfaceCreated"));
  assert.match(foregroundBlock, /audio = ByteArray\(0\)/);
  assert.doesNotMatch(foregroundBlock, /speech\.clear\(\)/);
  assert.match(ball, /const analyze = foreground && active/);
  assert.match(ball, /worker\.terminate\(\)/);
  assert.match(read("src/pages/Reader.tsx"), /now >= nextScrollRefresh.current[^}]*requestPageRefresh\(\)/);
});

test("Android 悬浮球使用独立 Surface，翻页期间继续取音频帧", () => {
  const dir = "src-tauri/gen/android/app/src/main/java/com/boobox/reader/";
  const surface = read(dir + "ListeningSurface.kt");
  const bridge = read(dir + "SystemTtsBridge.kt");
  const ball = read("src/lib/nativeListeningBall.ts");
  assert.ok(surface.includes("SurfaceView(host), SurfaceHolder.Callback"));
  assert.ok(surface.includes('HandlerThread("ListeningBall")'));
  assert.ok(surface.includes("worker.postAtTime(frame"));
  assert.ok(surface.includes("thread.quitSafely()"));
  assert.doesNotMatch(surface + ball, /isPageTurning|readerTurning|requestAnimationFrame/);
  assert.ok(bridge.indexOf("listeningSurface?.pcm") >= 0);
  assert.ok(bridge.indexOf("listeningSurface?.pcm") < bridge.indexOf("activity.readerTurning"));
  assert.ok(ball.includes("bridge.listeningLevels(data.levels, audio.currentTime)"));
  assert.ok(read("src/lib/wavSpectrum.worker.ts").includes("levels: btoa(binary)"));
  assert.doesNotMatch(ball, /btoa\(binary\)|envelope\.levels/);
});

test("仿真正反翻页复用已挂载的透字层，离开章节时一起释放", t => {
  let clones = 0;
  const doc = {
    addEventListener() {}, removeEventListener() {},
    createElement: () => ({
      ownerDocument: doc, children: [], style: {}, classList: { add() {}, remove() {} },
      setAttribute() {}, removeAttribute() {},
      get firstElementChild() { return this.children[0]; },
      cloneNode() { clones++; return doc.createElement(); },
      appendChild(child) {
        assert.ok(!child.parentElement, "不重复挂载正文");
        child.parentElement = this;
        this.children.push(child);
      },
      remove() {
        this.parentElement.children = this.parentElement.children.filter(child => child !== this);
        this.parentElement = null;
      },
    }),
  };
  globalThis.document = doc;
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const host = doc.createElement(), layer = doc.createElement();
  host.appendChild(layer);
  const strip = new PageStrip(layer, doc.createElement(), 400, "curl", 0, {
    pageWidth: 380, height: 700, gap: 20, cols: 1,
  });
  const surface = host.children[1].firstElementChild;
  assert.match(surface.className, /overflow-clip/);
  assert.match(surface.className, /contain:paint/);
  const flap = surface.children[1], ink = flap.firstElementChild;
  for (const [page, dir] of [[1, 1], [2, 1], [1, -1], [0, -1]]) {
    strip.beginDrag(.8);
    strip.dragTo(-150 * dir, dir);
    assert.equal(ink.style.transform, surface.firstElementChild.style.transform);
    assert.match(ink.style.transform, /^translateX\(/, "避免将整章多栏正文提升为超宽 3D 图层");
    strip.moveTo(page * 400, 0);
    assert.equal(surface.children[1], flap);
    assert.equal(flap.firstElementChild, ink);
    assert.equal(host.children.length, 2);
  }
  // 松手继续写同一张纸，取消需撤销待执行帧，不能残留旧折痕或重复落位。
  let nextFrame = null;
  globalThis.requestAnimationFrame = callback => { nextFrame = callback; return 1; };
  globalThis.cancelAnimationFrame = () => { nextFrame = null; };
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; });
  strip.beginDrag(.75);
  strip.dragTo(-160, 1);
  const atRelease = flap.style.transform;
  strip.moveTo(400);
  assert.equal(flap.style.transform, atRelease);
  let commits = 0;
  strip.afterTurn(() => commits++);
  nextFrame(500);
  assert.equal(flap.style.transform, atRelease, "首帧迟到仍应从手指停下的位置开始");
  nextFrame(700);
  assert.notEqual(flap.style.transform, atRelease);
  assert.equal(commits, 0, "长帧不会直接跳到结束");
  for (let now = 710; nextFrame && now < 1100; now += 10) nextFrame(now);
  assert.equal(commits, 1);
  assert.equal(strip.animation, null);
  assert.equal(host.children.length, 2);
  strip.moveTo(0, 100);
  strip.afterTurn(() => commits++);
  for (let now = 0; now <= 100; now += 20) nextFrame(now);
  assert.equal(host.children[1].style.opacity, "1", "回翻最后一帧保留纸面");
  nextFrame(120);
  assert.equal(commits, 1, "先对齐底层正文");
  assert.equal(host.children[1].style.opacity, "1");
  nextFrame(140);
  assert.equal(host.children[1].style.opacity, "0");
  assert.equal(commits, 2);
  strip.moveTo(400, 0);
  strip.moveTo(800);
  strip.afterTurn(() => commits++);
  strip.beginDrag(.2);
  assert.equal(commits, 3, "下一次手势接管时结算上一次卷页");
  assert.equal(nextFrame, null);
  assert.equal(strip.animation, null);
  strip.dragTo(140, -1);
  strip.cancelDrag();
  assert.ok(nextFrame);
  assert.equal(clones, 2);
  strip.destroy();
  assert.equal(nextFrame, null);
  assert.equal(host.children.length, 1);
});

test("仿真松手后保持起步速度，末段单调落稳", () => {
  assert.equal(releaseFoldTime(.5), .5);
  for (let i = 1; i <= 100; i++) {
    assert.ok(releaseFoldTime(i / 100) > releaseFoldTime((i - 1) / 100));
  }
  assert.equal(releaseFoldTime(1), 1);
  assert.ok(1 - releaseFoldTime(.99) < .001);
});
