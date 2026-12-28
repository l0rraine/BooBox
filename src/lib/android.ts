/**
 * Android 原生能力桥接（仅 Android 端存在，其它平台静默无操作）。
 *
 * MainActivity 在 WebView 上注入了 `__BBAndroidUi`：
 * - `setStatusBarHidden(bool)`：控制状态栏显隐；
 * - `setStatusBarLightBackground(bool)`：状态栏下方背景是否为浅色（决定图标明暗）；
 * - `statusBarHeight()`：返回状态栏高度（物理像素）。
 *
 * Tauri 的 Android WebView 里 `env(safe-area-inset-top)` 恒为 0，前端拿不到安全区，
 * 所以状态栏可见时由这里把高度写进 CSS 变量 `--android-status-bar`，
 * 根节点据此留白。阅读页背景铺满屏幕，正文和菜单独立避让。
 *
 * edge-to-edge 下状态栏本身是透明的，它的颜色就是 WebView 顶部留白区的颜色，
 * 所以留白区背景由 `--android-status-bar-bg` 控制，图标明暗也必须跟着它走，
 * 否则深色图标压在深色留白上会彻底看不见。
 */
interface AndroidUi {
  publishListening?: (title: string, chapter: string, playing: boolean, previous: boolean, next: boolean, systemTts: boolean) => void;
  installUpdate?: () => void;
  setStatusBarHidden: (hidden: boolean) => void;
  setStatusBarLightBackground?: (light: boolean) => void;
  statusBarHeight: () => number;
  /** 当前是否已在书架首页；是则把系统返回手势交还给 Android。 */
  setBackAtRoot?: (atRoot: boolean) => void;
  /** 当前是否连着 WiFi；用于决定自动同步是否允许使用流量。 */
  isWifiConnected?: () => boolean;
  requestPageRefresh?: () => void;
  /** 阅读页可见性用于手势高刷和自绘选词工具条。 */
  setReaderVisible?: (active: boolean) => void;
  /** 旧版仅支持选词工具条。 */
  setReaderSelectionMode?: (active: boolean) => void;
  /** 朗读期间通知原生保持 WebView 运行 + WakeLock，切后台/熄屏不中断 */
  setUpdateActive?: (active:boolean) => void;
  setTtsKeepAlive?: (active: boolean) => void;
  /** 后台任务队列运行期间保持 WebView、CPU 和前台服务运行，锁屏不中断 */
  setBackgroundTaskKeepAlive?: (active: boolean) => void;
  /** 更新常驻通知中的后台任务标题、阶段和进度 */
  updateBackgroundTaskStatus?: (title: string, detail: string, done: number, total: number) => void;
  /** 用系统浏览器打开外部链接（仅允许 http/https） */
  openUrl?: (url: string) => void;
}

/** 根节点上记录状态栏留白的 CSS 变量 */
const CSS_VAR = "--android-status-bar";
/** 根节点上记录状态栏留白区背景色的 CSS 变量 */
const CSS_BG_VAR = "--android-status-bar-bg";

function bridge(): AndroidUi | null {
  const w = window as unknown as { __BBAndroidUi?: AndroidUi };
  return w.__BBAndroidUi ?? null;
}

/** 当前是否运行在 Android 端（Tauri Android 注入的桥存在即判定为 Android）。 */
export function isAndroid(): boolean {
  return bridge() !== null || /Android/i.test(navigator.userAgent);
}

/** 读取原生上报的状态栏高度，换算成 CSS 像素；拿不到返回 0。 */
export function statusBarHeightCss(): number {
  const b = bridge();
  if (!b) return 0;
  try {
    const px = b.statusBarHeight();
    if (!px || px <= 0) return 0;
    const dpr = window.devicePixelRatio || 1;
    return Math.round(px / dpr);
  } catch {
    return 0;
  }
}

/**
 * 设置状态栏显隐，并把对应留白写进 CSS 变量。
 * 非 Android 平台直接忽略，不抛错。
 *
 * @param hidden 是否隐藏状态栏
 * @returns 是否真的调用到了原生桥
 */
export function setStatusBarHidden(hidden: boolean): boolean {
  const b = bridge();
  if (!b) return false;
  try {
    b.setStatusBarHidden(hidden);
  } catch {
    return false;
  }
  const inset = hidden ? 0 : statusBarHeightCss();
  document.documentElement.style.setProperty(CSS_VAR, `${inset}px`);
  return true;
}

/**
 * 设置状态栏下方背景色，并同步图标明暗。
 *
 * edge-to-edge 下状态栏透明，背景就是 WebView 顶部留白区，所以这里既写 CSS 变量，
 * 也按亮度告诉原生该用深色还是浅色图标。非 Android 平台直接忽略。
 *
 * @param color 任意 CSS 颜色（hex / rgb() / 关键字）
 * @returns 是否真的调用到了原生桥
 */
export function setStatusBarBackground(color: string): boolean {
  const b = bridge();
  if (!b) return false;
  document.documentElement.style.setProperty(CSS_BG_VAR, color);
  const light = isLightColor(color);
  if (typeof b.setStatusBarLightBackground === "function") {
    try {
      b.setStatusBarLightBackground(light);
    } catch {
      return false;
    }
  }
  return true;
}

/** 把任意 CSS 颜色解析成 [r,g,b]，解析失败返回 null。 */
function parseRgb(color: string): [number, number, number] | null {
  const probe = document.createElement("div");
  probe.style.position = "fixed";
  probe.style.left = "-9999px";
  probe.style.top = "0";
  probe.style.color = color;
  document.body.appendChild(probe);
  const computed = window.getComputedStyle(probe).color;
  probe.remove();
  const m = computed.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 相对亮度是否偏高（决定状态栏图标用深色还是浅色）。 */
function isLightColor(color: string): boolean {
  const rgb = parseRgb(color);
  if (!rgb) return false;
  const [r, g, b] = rgb;
  // ITU-R BT.601 亮度，够用且不需要 sRGB 线性化
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.55;
}

/** 通过 Android 原生桥用系统浏览器打开链接；非 Android 或桥不可用时返回 false。 */
export function openUrlOnAndroid(url: string): boolean {
  const b = bridge();
  if (!b || typeof b.openUrl !== "function") return false;
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    b.openUrl(url);
    return true;
  } catch {
    return false;
  }
}

/** 朗读开始/停止时通知原生：期间切后台或熄屏也保持 WebView 与 CPU 运行。 */
export function publishListening(title: string, chapter: string, playing: boolean, previous: boolean, next: boolean, systemTts: boolean) {
  bridge()?.publishListening?.(title, chapter, playing, previous, next, systemTts);
}

export function setTtsKeepAlive(active: boolean): void {
  const b = bridge();
  if (!b || typeof b.setTtsKeepAlive !== "function") return;
  try {
    b.setTtsKeepAlive(active);
  } catch {
    // 忽略桥调用异常
  }
}

/** 后台任务队列开始/清空时通知原生，期间切后台或锁屏也保持 WebView 与 CPU 运行。 */
export function setBackgroundTaskActive(active: boolean): void {
  const b = bridge();
  if (!b || typeof b.setBackgroundTaskKeepAlive !== "function") return;
  try {
    b.setBackgroundTaskKeepAlive(active);
  } catch {
    // 忽略桥调用异常，不影响任务本身
  }
}

/** 更新原生常驻通知中的当前任务和进度。 */
export function updateBackgroundTaskStatus(
  title: string,
  detail: string,
  done: number,
  total: number,
): void {
  const b = bridge();
  if (!b || typeof b.updateBackgroundTaskStatus !== "function") return;
  try {
    b.updateBackgroundTaskStatus(title, detail, done, total);
  } catch {
    // 通知只是辅助信息
  }
}

/**
 * 把状态栏留白区同步成应用当前页面底色，并更新图标明暗。
 *
 * 应用主题（包括「跟随系统」时的系统切换）可能在 initStatusBar 之后才加载或变化，
 * 所以每次主题生效后都要重新同步；否则深色模式下会一直停在启动时的浅色留白。
 * 阅读页有自己的桌面底色，由 Reader 管理，这里不能把书架的底色盖上去。
 */
export function syncStatusBarWithTheme(): void {
  if (!bridge()) return;
  if (document.body?.classList.contains("reader-active")) return;
  const page = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue("--ux-page")
    .trim();
  const fallback = document.documentElement.dataset.theme === "dark" ? "#0F1012" : "#F6F4EF";
  setStatusBarBackground(page || fallback);
}

/** 状态栏默认显示：应用启动时调用一次，把留白量写好（此时桥可能尚未注入，忽略失败）。 */
export function initStatusBar(): void {
  if (!bridge()) return;
  setStatusBarHidden(false);
  // 默认跟随应用主题的页面底色
  syncStatusBarWithTheme();
}

/** 从 URL 提取小写 host（不含端口，与后端 siteguard::host_of 保持一致），失败返回空串。 */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function installUpdate() {
  const ui = bridge();
  if (!ui?.installUpdate) throw new Error("此版本无法启动系统安装程序");
  ui.installUpdate();
}

export function setUpdateActive(active:boolean) {
  try { bridge()?.setUpdateActive?.(active); } catch { /* Native transfer remains usable. */ }
}

/** 告诉原生层当前是否在书架首页，决定系统返回手势是否继续交给系统。 */
export function setBackAtRoot(atRoot: boolean) {
  try { bridge()?.setBackAtRoot?.(atRoot); } catch { /* 旧版本桥没有该能力时忽略。 */ }
}

/** 当前是否连着 WiFi；非 Android 或旧桥返回 false。 */
export function isWifiConnected(): boolean {
  try { return bridge()?.isWifiConnected?.() === true; } catch { return false; }
}

/** 没有触摸事件的朗读翻页和跨章动画也需要短时高刷。 */
export function requestPageRefresh(): void {
  if (document.hidden) return;
  try { bridge()?.requestPageRefresh?.(); } catch { /* 兼容旧版 */ }
}

export function setReaderVisible(active: boolean): void {
  try {
    const ui = bridge();
    if (ui?.setReaderVisible) ui.setReaderVisible(active);
    else ui?.setReaderSelectionMode?.(active);
  } catch { /* 旧版本桥没有该能力时忽略。 */ }
}

/**
 * 订阅「连上 WiFi」。原生 MainActivity 注册了 NetworkCallback，WiFi 可用时回调这里。
 * 返回取消订阅函数；非 Android 平台返回空操作。
 */
export function onWifiConnected(handler: () => void): () => void {
  const w = window as unknown as { __BBAndroidWifi?: () => void };
  w.__BBAndroidWifi = () => {
    try { handler(); } catch { /* 回调里的异常不该影响原生 */ }
  };
  return () => {
    if (w.__BBAndroidWifi) delete w.__BBAndroidWifi;
  };
}
