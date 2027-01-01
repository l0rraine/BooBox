/**
 * 正文保留一份多栏排版。平移模式一直使用同一层和同一套绝对坐标，
 * 拖动、补间和静止之间不重置正文位置，让 WebView 复用已绘制的文字。
 *
 * 仿真模式只在排版时准备一次第二份纸面，拖动时直接裁剪，翻页不再重复克隆正文。
 */
import { TAP_SLIDE_MS, SLIDE_TURN_MS, settleMs, slideMotion, type TurnMotion } from "./pageTurnMotion.ts";
import { PaperFold, type FoldPlayback } from "./paperFold.ts";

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
  private flap?: HTMLElement;
  private fold: PaperFold | null = null;
  private touchY = 0.85;
  private foldProgress = 0;
  private touching = false;
  private pageCommit?: () => void;
  private turnCallbacks = new Set<() => void>();
  private dragActive = false;
  private dragOffset = 0;
  /** 正在运行的平移动画相对正文对齐坐标（animCenter）的起点、终点偏移 */
  private animFrom = 0;
  private animTo = 0;
  private animCenter = 0;
  /** 仿真折页方向 */
  private transitionDir: -1 | 0 | 1 = 0;
  private animPoints: number[] = [0, 1];
  animation: Animation | FoldPlayback | null = null;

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

  private clearCurl() {
    this.fold?.destroy();
    this.fold = null;
    if (this.sheet) this.sheet.style.opacity = "0";
  }

  private notifyTurnEnd() {
    if (this.touching || this.animation || this.dragActive) return;
    const commit = this.pageCommit;
    this.pageCommit = undefined;
    commit?.();
    const pending = this.turnCallbacks;
    if (!pending.size) return;
    this.turnCallbacks = new Set();
    pending.forEach(done => done());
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
    this.clearCurl();
    this.notifyTurnEnd();
  }

  private slide = (px: number) => `translate3d(${px - this.origin}px, 0, 0)`;

  private prepare = () => {
    if (document.hidden) this.touching = false;
    this.cancel();
    const enabled = !document.hidden && this.mode !== "none";
    this.padding = enabled ? this.step : 0;
    const inset = this.mode === "slide" ? 0 : this.padding;
    this.layer.style.left = -inset + "px";
    this.layer.style.width = `calc(100% + ${2 * inset}px)`;
    this.layer.style.willChange = enabled ? "transform" : "auto";
    if (this.mode !== "slide") this.layer.style.transform = "";
    if (this.mode === "curl" && enabled) this.prepareSheet();
    this.center(this.target);
  };

  // 连续滑动时只对齐视觉位置，避免在下一次按下事件内同步刷新阅读器。
  beginTouch() {
    this.touching = true;
  }

  endTouch() {
    this.touching = false;
    this.notifyTurnEnd();
  }

  commitPage(done: () => void) {
    this.pageCommit = done;
    this.notifyTurnEnd();
  }

  /** 高亮等独立任务可单独取消，不随中间页码一起丢弃。 */
  afterTurn(done: () => void) {
    if (this.animation) this.turnCallbacks.add(done);
    else done();
    return () => { this.turnCallbacks.delete(done); };
  }

  finishSlide() {
    if (this.mode !== "slide" || !this.animation) return;
    this.cancel();
    this.center(this.target);
  }

  moveTo(x: number, motion?: TurnMotion) {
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
      this.settleFold(true, typeof motion === "number" ? motion : SLIDE_TURN_MS);
      return;
    }

    const dragged = this.dragActive;
    let from = previous;
    // 连点从上次目标页起步，不累积未完成的位移。手指接管仍从实际位置起步。
    if (dragged) {
      from = previous - this.dragOffset;
    }
    this.cancel();
    this.target = x;
    // 首次定位、跨多屏跳转、后台朗读均直接落位。
    if (!this.padding || Math.abs(x - previous) !== this.step || Math.abs(x - from) < 0.5) {
      this.center(x);
      return;
    }

    // 松手后从当前视觉位置补齐剩余距离。
    this.origin = previous;
    const startOffset = Math.max(-this.step, Math.min(this.step, previous - from));
    const endOffset = previous - x;
    const timing = motion ?? (dragged ? { velocity: 0 } : TAP_SLIDE_MS);
    if (timing === 0) {
      this.center(x);
      return;
    }
    this.layer.style.transform = `translate3d(${-x}px, 0, 0)`;
    this.animateSlide(startOffset, endOffset, timing);
  }

  private animateSlide(startOffset: number, endOffset: number, motion: TurnMotion) {
    const delta = endOffset - startOffset;
    const { points, duration, easing } = slideMotion(delta, motion);
    this.animPoints = points;
    const frames = points.map(p => ({ transform: this.slide(startOffset + delta * p) }));
    const animation = this.layer.animate(frames, { duration, easing, fill: "both" });
    this.animation = animation;
    this.animFrom = startOffset;
    this.animTo = endOffset;
    this.animCenter = this.origin;
    animation.onfinish = () => {
      if (this.animation !== animation) return;
      this.origin = this.target;
      this.animation = null;
      animation.cancel();
      this.notifyTurnEnd();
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
    if (animation && "effect" in animation) {
      const progress = animation.effect?.getComputedTiming().progress ?? 0;
      const index = progress * (this.animPoints.length - 1);
      const left = Math.floor(index);
      const start = this.animPoints[left];
      const fraction = start + (this.animPoints[Math.ceil(index)] - start) * (index - left);
      offset = this.animFrom + (this.animTo - this.animFrom) * fraction;
      centered = this.animCenter;
      this.animation = null;
      animation.onfinish = null;
      animation.cancel();
      this.notifyTurnEnd();
    }
    this.origin = this.target;
    const held = this.target - centered + offset;
    this.dragActive = true;
    this.dragOffset = held;
    this.layer.style.transform = this.slide(held);
    return held;
  }

  /**
   * 手指移动：传入状态机算出的有符号图层偏移（像素），只写 transform 跟手，
   * 不触发 React 重渲染。direction 是锁定后的翻页方向，用于仿真折页定位。
   */
  dragTo(offset: number, direction: -1 | 0 | 1 = 0) {
    if (!this.dragActive) return;
    const next = Math.max(-this.step, Math.min(this.step, offset));
    this.dragOffset = next;
    if (this.mode === "curl" && direction) {
      if (!this.fold) this.beginFold(this.target, direction);
      this.foldProgress = this.fold!.drag(Math.abs(next), direction > 0);
      return;
    }
    this.layer.style.transform = this.slide(next);
  }

  /** 手势未翻页或无法翻页：从当前跟手位置回弹到原页。 */
  cancelDrag(velocity = 0) {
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
      return;
    }
    this.center(this.target);
    this.animateSlide(from, 0, { velocity });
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
    surface.className = "absolute inset-0 overflow-clip [contain:paint] will-change-transform";
    // 排版时准备一次透字层，翻页时只同步页偏移。
    surface.appendChild(copy);
    this.flap = PaperFold.prepareFlap(surface, copy.cloneNode(true));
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
    this.foldProgress = dir > 0 ? 0 : 1;
    this.center(dir > 0 ? next : from);
    const surface = sheet.firstElementChild as HTMLElement;
    const face = surface.firstElementChild as HTMLElement;
    // 让正文在单页容器内绘制。3D 位移会把整章多栏文字提升为独立的超宽图层。
    face.style.transform = `translateX(${-(dir > 0 ? from : next)}px)`;
    sheet.style.opacity = "1";
    const ink = this.flap!.firstElementChild as HTMLElement;
    ink.style.transform = face.style.transform;
    this.fold = new PaperFold(sheet, width, height ?? this.layer.clientHeight, this.touchY, surface, this.flap);
  }

  private settleFold(commit: boolean, total: number) {
    const forward = this.transitionDir > 0;
    const from = this.foldProgress;
    const to = forward === commit ? 1 : 0;
    const released = this.dragActive;
    const duration = settleMs(from, to, total);
    this.dragActive = false;
    this.dragOffset = 0;
    const finish = () => {
      this.animation = null;
      this.clearCurl();
      this.notifyTurnEnd();
    };
    if (!this.fold || !duration) {
      this.center(this.target);
      return finish();
    }
    const playback = this.animation = this.fold.play(from, to, duration, false, released);
    // 先绘制完整的最后一帧。回翻时在纸面遮挡下对齐正文，再撤掉纸面。
    playback.onfinish = () => {
      requestAnimationFrame(() => {
        if (this.animation !== playback) return;
        this.center(this.target);
        if (to === 1) return finish();
        requestAnimationFrame(() => {
          if (this.animation === playback) finish();
        });
      });
    };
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
    this.touching = false;
    this.cancel();
    this.sheet?.remove();
    this.sheet = null;
    this.flap = undefined;
    this.layer.style.transform = "";
    this.article.style.transform = "";
    this.layer.style.left = "";
    this.layer.style.width = "";
    this.layer.style.willChange = "";
  }
}
