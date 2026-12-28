/**
 * 正文保留一份多栏排版。平移模式一直使用同一层和同一套绝对坐标，
 * 拖动、补间和静止之间不重置正文位置，让 WebView 复用已绘制的文字。
 *
 * 仿真模式只在排版时准备一次第二份纸面，拖动时直接裁剪，翻页不再重复克隆正文。
 */
import { SLIDE_TURN_MS, settleMs } from "./pageTurnMotion.ts";
import { PaperFold } from "./paperFold.ts";

export interface PageStripGeometry {
  /** 单栏宽度 */
  pageWidth: number;
  height?: number;
  /** 栏间距（双页模式下的中缝宽度） */
  gap: number;
  /** 1 = 单页，2 = 双页 */
  cols: 1 | 2;
}

export class PageStrip {
  private readonly layer: HTMLElement;
  private readonly article: HTMLElement;
  private readonly step: number;
  private readonly mode: "slide" | "curl" | "none";
  private readonly geometry: PageStripGeometry;
  private target = 0;
  private origin = 0;
  private padding = 0;
  private sheet: HTMLElement | null = null;
  private fold: PaperFold | null = null;
  private touchY = 0.85;
  private dragActive = false;
  private dragOffset = 0;
  /** 正在运行的平移动画相对正文对齐坐标（animCenter）的起点、终点偏移 */
  private animFrom = 0;
  private animTo = 0;
  private animCenter = 0;
  /** 当前平移/拖动对应的视觉方向：1 新页从右进，-1 旧页从左进，0 静止 */
  private transitionDir: -1 | 0 | 1 = 0;
  private shadows: { forward: HTMLElement; backward: HTMLElement } | null = null;
  private shadowRaf = 0;
  /** 光影层常驻提升，补间时只让合成器插值 opacity，避免每次松手临时建层造成阻塞 */
  private shadowAnim: Animation | null = null;
  animation: Animation | null = null;

  constructor(
    layer: HTMLElement,
    article: HTMLElement,
    step: number,
    mode: "slide" | "curl" | "none",
    initial: number,
    geometry?: PageStripGeometry,
  ) {
    this.layer = layer;
    this.article = article;
    this.step = step;
    this.mode = mode;
    this.geometry = geometry ?? { pageWidth: layer.clientWidth, gap: 0, cols: 1 };
    this.target = initial;
    this.prepare();
    if (mode !== "none") document.addEventListener("visibilitychange", this.prepare);
  }

  private center(x: number) {
    if (this.mode === "slide") {
      this.origin = x;
      this.layer.style.transform = this.slide(0);
      return;
    }
    this.article.style.transform = `translateX(${this.padding - x}px)`;
  }

  private stopShadowLoop() {
    if (this.shadowRaf) {
      cancelAnimationFrame(this.shadowRaf);
      this.shadowRaf = 0;
    }
  }

  private ensureShadows() {
    if (this.mode !== "slide" || this.shadows) return;
    const doc = this.layer.ownerDocument;
    // 与正文共用同一套排版尺寸，单双页切换或尺寸变化会重建 PageStrip。
    // 拖动时不能在写 transform 后再读 clientWidth，避免强制 WebView 同步布局。
    const { pageWidth, gap, cols } = this.geometry;
    const span = pageWidth * cols + gap * (cols - 1);
    const shadowWidth = Math.max(6, Math.min(30 / (window.devicePixelRatio || 1), span * 0.08));
    const make = (left: number, background: string) => {
      const el = doc.createElement("div");
      el.setAttribute("aria-hidden", "true");
      el.dataset.pageTurnShadow = "true";
      Object.assign(el.style, {
        position: "absolute",
        top: "0px",
        left: `${left}px`,
        width: `${shadowWidth}px`,
        height: "100%",
        zIndex: "1",
        pointerEvents: "none",
        willChange: "opacity",
        opacity: "0",
        background,
      });
      this.layer.appendChild(el);
      return el;
    };
    // 与 novel-sound _RevealedPage 一致：只在被露出的新页接缝一侧压一道
    // 由深到透的接触阴影，宽约 30 物理像素，随纸页抬起再落下而淡入淡出。
    this.shadows = {
      forward: make(this.step, "linear-gradient(to right, rgba(0,0,0,0.34) 0%, rgba(0,0,0,0.12) 42%, rgba(0,0,0,0) 100%)"),
      backward: make(span - this.step - shadowWidth, "linear-gradient(to left, rgba(0,0,0,0.34) 0%, rgba(0,0,0,0.12) 42%, rgba(0,0,0,0) 100%)"),
    };
  }

  /** 根据图层相对静止态的偏移与当前过渡方向，把阴影放到正在露出的那页接缝上。 */
  private paintShadow(offset: number) {
    const shadows = this.shadows;
    if (!shadows) return;
    const dir = this.transitionDir;
    const progress = Math.min(1, Math.abs(offset) / this.step);
    const strength = dir === 0 || progress <= 0 || progress >= 1 ? 0 : Math.sin(Math.PI * progress);
    const forwardOpacity = dir > 0 ? String(strength) : "0";
    const backwardOpacity = dir < 0 ? String(strength) : "0";
    if (shadows.forward.style.opacity !== forwardOpacity) shadows.forward.style.opacity = forwardOpacity;
    if (shadows.backward.style.opacity !== backwardOpacity) shadows.backward.style.opacity = backwardOpacity;
    if (!dir) return;
    // 连续翻页接手时，露出的可能仍是中间屏。零位也要复位，供点击/按键直接起动画。
    const active = dir > 0 ? shadows.forward : shadows.backward;
    const x = this.origin - (offset * dir > 0 ? dir * this.step : 0);
    const shift = x ? `translate3d(${x}px, 0, 0)` : "";
    if (active.style.transform !== shift) active.style.transform = shift;
  }

  private currentOffset(): number {
    if (this.animation) {
      const progress = this.animation.effect?.getComputedTiming().progress ?? 1;
      return this.animFrom + (this.animTo - this.animFrom) * progress;
    }
    return this.dragActive ? this.dragOffset : 0;
  }

  private startShadowLoop() {
    this.stopShadowLoop();
    const tick = () => {
      this.paintShadow(this.currentOffset());
      this.shadowRaf = requestAnimationFrame(tick);
    };
    this.shadowRaf = requestAnimationFrame(tick);
  }

  private cancelShadowAnim() {
    const shadowAnim = this.shadowAnim;
    this.shadowAnim = null;
    if (shadowAnim) {
      shadowAnim.onfinish = null;
      shadowAnim.cancel();
    }
  }

  /**
   * 常规补间用 12 段 sin(πp) 采样 opacity 关键帧交给合成器；光影层已在
   * ensureShadows() 常驻提升，不能等松手时才临时提升（真机 A/B 会卡 50–120ms）。
   * 只有 offset 跨过 0、露出侧切到另一张纸的连续接手场景，才退回 rAF 同步位置。
   */
  private animateShadow(startOffset: number, endOffset: number, duration: number) {
    this.cancelShadowAnim();
    this.stopShadowLoop();
    const shadows = this.shadows;
    const dir = this.transitionDir;
    if (!shadows || !dir || duration <= 0) return;
    const crossesZero = (startOffset > 0 && endOffset < 0) || (startOffset < 0 && endOffset > 0);
    if (crossesZero) {
      this.startShadowLoop();
      return;
    }
    const active = dir > 0 ? shadows.forward : shadows.backward;
    const frames: Keyframe[] = [];
    const parts = 12;
    for (let i = 0; i <= parts; i++) {
      const u = i / parts;
      const offset = startOffset + (endOffset - startOffset) * u;
      const progress = Math.min(1, Math.abs(offset) / this.step);
      const strength = progress <= 0 || progress >= 1 ? 0 : Math.sin(Math.PI * progress);
      frames.push({ opacity: String(strength), offset: u });
    }
    this.shadowAnim = active.animate(frames, { duration, easing: "linear", fill: "both" });
  }

  private clearShadow() {
    this.stopShadowLoop();
    this.cancelShadowAnim();
    this.transitionDir = 0;
    this.paintShadow(0);
  }

  private clearCurl() {
    this.fold?.destroy();
    this.fold = null;
    if (this.sheet) this.sheet.style.opacity = "0";
  }

  private cancel() {
    const animation = this.animation;
    this.animation = null;
    if (animation) {
      animation.onfinish = null;
      animation.cancel();
    }
    this.dragActive = false;
    this.dragOffset = 0;
    this.clearShadow();
    this.clearCurl();
  }

  private slide = (px: number) => `translate3d(${px - this.origin}px, 0, 0)`;

  private prepare = () => {
    this.cancel();
    const enabled = !document.hidden && this.mode !== "none";
    this.padding = enabled ? this.step : 0;
    const inset = this.mode === "slide" ? 0 : this.padding;
    this.layer.style.left = -inset + "px";
    this.layer.style.width = `calc(100% + ${2 * inset}px)`;
    this.layer.style.willChange = enabled ? "transform" : "auto";
    if (this.mode === "slide") this.ensureShadows();
    else this.layer.style.transform = "";
    if (this.mode === "curl" && enabled) this.prepareSheet();
    this.center(this.target);
    this.paintShadow(0);
  };

  /** `durationMs` 仅用于整段程序化翻页（键盘 100ms）；拖手/接手时按剩余比例乘 300ms。 */
  moveTo(x: number, durationMs = SLIDE_TURN_MS) {
    if (x === this.target) return;
    const previous = this.target;

    if (this.mode === "curl") {
      const dir = x > previous ? 1 : -1;
      if (!this.dragActive) {
        this.cancel();
        this.touchY = 0.85;
      }
      this.target = x;
      if (!this.padding || !this.sheet || Math.abs(x - previous) !== this.step) {
        this.cancel();
        this.center(x);
        return;
      }
      if (!this.fold) this.beginFold(previous, dir);
      this.settleFold(true, durationMs);
      return;
    }

    const dragged = this.dragActive;
    let from = previous;
    if (this.animation) {
      const progress = this.animation.effect?.getComputedTiming().progress ?? 1;
      const offset = this.animFrom + (this.animTo - this.animFrom) * progress;
      from = this.animCenter - offset;
    } else if (dragged) {
      from = previous - this.dragOffset;
    }
    this.cancel();
    this.target = x;
    // 首次定位、跨多屏跳转、后台朗读均直接落位。
    if (!this.padding || Math.abs(x - previous) !== this.step || Math.abs(x - from) < 0.5) {
      this.center(x);
      return;
    }

    // 连续快速翻页或松手时，从当前视觉位置续动，最多保留一屏未完成的位移。
    this.origin = previous;
    const startOffset = Math.max(-this.step, Math.min(this.step, previous - from));
    const endOffset = previous - x;
    const distance = Math.abs(endOffset - startOffset);
    const duration = settleMs(0, Math.min(1, distance / this.step), Math.max(0, durationMs));
    if (duration === 0) {
      this.center(x);
      return;
    }
    // 先写入静止态。动画结束后撤销覆盖，合成层的最终矩阵完全不变。
    this.layer.style.transform = `translate3d(${-x}px, 0, 0)`;
    const frames: Keyframe[] = [{ transform: this.slide(startOffset) }, { transform: this.slide(endOffset) }];
    const animation = this.layer.animate(frames, {
      duration,
      easing: "linear",
      fill: "both",
    });
    this.animation = animation;
    this.animFrom = startOffset;
    this.animTo = endOffset;
    this.animCenter = previous;
    this.transitionDir = x > previous ? 1 : -1;
    this.paintShadow(startOffset);
    this.animateShadow(startOffset, endOffset, duration);
    animation.onfinish = () => {
      if (this.animation !== animation) return;
      this.origin = x;
      this.animation = null;
      animation.cancel();
      this.clearShadow();
    };
  }

  /**
   * 横拖接管进行中的补间，在绝对坐标不变的情况下换算手势相对偏移。
   * 返回接手的初始有符号偏移（静止起手为 0），无动画时返回 null。
   */
  beginDrag(touchY = 0.85): number | null {
    if (this.mode === "none" || !this.padding) return null;
    if (this.mode === "curl") {
      if (!this.sheet) return null;
      this.cancel();
      this.center(this.target);
      this.touchY = touchY;
      this.dragActive = true;
      return 0;
    }
    const animation = this.animation;
    let offset = 0;
    let centered = this.target;
    if (animation) {
      const progress = animation.effect?.getComputedTiming().progress ?? 0;
      offset = this.animFrom + (this.animTo - this.animFrom) * progress;
      centered = this.animCenter;
      this.animation = null;
      animation.onfinish = null;
      animation.cancel();
    }
    this.stopShadowLoop();
    this.cancelShadowAnim();
    this.origin = this.target;
    const held = this.target - centered + offset;
    this.dragActive = true;
    this.dragOffset = held;
    this.layer.style.transform = this.slide(held);
    this.paintShadow(held);
    return held;
  }

  /**
   * 手指移动：传入状态机算出的有符号图层偏移（像素），只写 transform 跟手，
   * 不触发 React 重渲染。direction 是锁定后的翻页方向，用于接缝光影选边与定位。
   */
  dragTo(offset: number, direction: -1 | 0 | 1 = 0) {
    if (!this.dragActive) return;
    if (direction) this.transitionDir = direction;
    const next = Math.max(-this.step, Math.min(this.step, offset));
    this.dragOffset = next;
    if (this.mode === "curl" && direction) {
      if (!this.fold) this.beginFold(this.target, direction);
      const p = Math.abs(next) / this.step;
      this.fold?.seek(direction > 0 ? p : 1 - p);
      return;
    }
    this.layer.style.transform = this.slide(next);
    this.paintShadow(next);
  }

  /** 手势未翻页或无法翻页：从当前跟手位置回弹到原页。 */
  cancelDrag() {
    if (!this.dragActive) return;
    if (this.mode === "curl") {
      this.settleFold(false, SLIDE_TURN_MS);
      return;
    }
    const from = this.dragOffset;
    this.dragActive = false;
    this.dragOffset = 0;
    if (Math.abs(from) < 0.5) {
      this.layer.style.transform = this.slide(0);
      this.clearShadow();
      return;
    }
    this.center(this.target);
    const duration = settleMs(Math.min(1, Math.abs(from) / this.step), 0);
    if (duration === 0) {
      this.clearShadow();
      return;
    }
    const animation = this.layer.animate(
      [{ transform: this.slide(from) }, { transform: this.slide(0) }],
      { duration, easing: "linear", fill: "both" },
    );
    this.animation = animation;
    this.animFrom = from;
    this.animTo = 0;
    this.animCenter = this.target;
    this.paintShadow(from);
    this.animateShadow(from, 0, duration);
    animation.onfinish = () => {
      if (this.animation !== animation) return;
      this.cancel();
    };
  }

  private prepareSheet() {
    const host = this.layer.parentElement;
    if (!host || this.sheet || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const sheet = this.layer.ownerDocument.createElement("div");
    sheet.className = "absolute inset-0 overflow-clip pointer-events-none";
    sheet.setAttribute("aria-hidden", "true");
    sheet.inert = true;
    sheet.style.opacity = "0";
    sheet.style.willChange = "transform, opacity";
    // 复用同一份多栏排版。纸面不参与辅助功能、选区及朗读定位。
    const copy = this.article.cloneNode(true) as HTMLElement;
    copy.removeAttribute("id");
    const surface = this.layer.ownerDocument.createElement("div");
    surface.className = "absolute inset-0 will-change-transform";
    surface.appendChild(copy);
    sheet.appendChild(surface);
    host.appendChild(sheet);
    this.sheet = sheet;
  }

  private beginFold(from: number, dir: 1 | -1) {
    const sheet = this.sheet!;
    const next = from + dir * this.step;
    const { pageWidth, gap, cols, height } = this.geometry;
    const width = pageWidth * cols + gap * (cols - 1);
    this.transitionDir = dir;
    this.center(dir > 0 ? next : from);
    const surface = sheet.firstElementChild as HTMLElement;
    const face = surface.firstElementChild as HTMLElement;
    face.style.transform = `translate3d(${-(dir > 0 ? from : next)}px, 0, 0)`;
    sheet.style.opacity = "1";
    this.fold = new PaperFold(sheet, width, height ?? this.layer.clientHeight, this.touchY, surface);
  }

  private settleFold(commit: boolean, total: number) {
    const p = Math.abs(this.dragOffset) / this.step;
    const forward = this.transitionDir > 0;
    const from = forward ? p : 1 - p;
    const to = forward === commit ? 1 : 0;
    const duration = settleMs(from, to, total);
    this.dragActive = false;
    this.dragOffset = 0;
    const finish = () => {
      this.center(this.target);
      this.animation = null;
      this.clearCurl();
    };
    if (!this.fold || !duration) return finish();
    this.animation = this.fold.play(from, to, duration);
    this.animation.onfinish = finish;
  }

  /** 排版面板的短演示只移动图层，不提交页码、朗读位置或阅读进度。 */
  preview(direction: 1 | -1) {
    if (!this.padding || this.mode === "none") return;
    this.cancel();
    this.center(this.target);
    if (this.mode === "curl" && this.sheet) {
      this.touchY = 0.18;
      this.beginFold(this.target, direction);
      this.animation = this.fold!.play(direction > 0 ? 0 : 1, direction > 0 ? 0.61 : 0.39, 850, true);
    } else if (this.mode === "slide") {
      this.origin = this.target;
      this.animation = this.layer.animate(
        [0, -direction * this.step * 0.39, 0].map(x => ({ transform: this.slide(x) })),
        { duration: 720, easing: "ease-in-out" },
      );
    }
    const demo = this.animation;
    const stop = () => {
      if (!demo || this.animation !== demo) return;
      this.cancel();
      this.center(this.target);
    };
    if (demo) demo.onfinish = stop;
    return stop;
  }

  destroy() {
    document.removeEventListener("visibilitychange", this.prepare);
    this.cancel();
    this.sheet?.remove();
    this.sheet = null;
    this.layer.style.transform = "";
    this.article.style.transform = "";
    this.layer.style.left = "";
    this.layer.style.width = "";
    this.layer.style.willChange = "";
    this.shadows?.forward.remove();
    this.shadows?.backward.remove();
    this.shadows = null;
  }
}
