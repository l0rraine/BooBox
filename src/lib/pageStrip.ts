/**
 * 正文只保留一份多栏排版。固定宽度的裁剪层包含相邻两屏，
 * 动画只平移这一层，到位后再移动裁剪范围，正文坐标保持不变。
 *
 * 仿真模式在位移之外再叠一张 3D 翻页纸：把当前页克隆到独立纸叶上，
 * 绕左侧书脊（双页模式为中间书脊）旋转，并配合纸面受光与底层投影。
 */
import { SLIDE_TURN_MS, settleMs } from "./pageTurnMotion";

export interface PageStripGeometry {
  /** 单栏宽度 */
  pageWidth: number;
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
  private start = 0;
  private padding = 0;
  /** 仿真翻页期间插入的临时节点（投影、舞台） */
  private curlNodes: HTMLElement[] = [];
  /** 仿真翻页的附加动画（纸面受光、底层投影） */
  private extras: Animation[] = [];
  /** 滑动翻页时手指拖动的图层偏移；仅 slide 模式使用 */
  private dragActive = false;
  private dragOffset = 0;
  /** 正在运行的平移动画相对正文对齐坐标（animCenter）的起点、终点偏移 */
  private animFrom = 0;
  private animTo = 0;
  private animCenter = 0;
  /** 当前正文实际对齐的页坐标（center() 写入），接缝光影据此定位 */
  private centered = 0;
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
    this.centered = x;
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
    const make = (background: string) => {
      const el = doc.createElement("div");
      el.setAttribute("aria-hidden", "true");
      el.dataset.pageTurnShadow = "true";
      Object.assign(el.style, {
        position: "absolute",
        top: "0px",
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
      forward: make("linear-gradient(to right, rgba(0,0,0,0.34) 0%, rgba(0,0,0,0.12) 42%, rgba(0,0,0,0) 100%)"),
      backward: make("linear-gradient(to left, rgba(0,0,0,0.34) 0%, rgba(0,0,0,0.12) 42%, rgba(0,0,0,0) 100%)"),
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
    if (!strength) return;
    const host = this.layer.parentElement;
    const span = host?.clientWidth ?? this.geometry.pageWidth;
    const shadowWidth = Math.max(6, Math.min(30 / (window.devicePixelRatio || 1), span * 0.08));
    if (dir > 0) {
      // 正向：若还在接近当前目标页（接手落位动画时 offset>0），新页就是 centered；
      // 否则新页是 centered 的下一页。
      const destination = offset > 0 ? this.centered : this.centered + this.step;
      const incomingStart = this.padding - this.centered + destination;
      const width = `${shadowWidth}px`;
      const left = `${incomingStart}px`;
      // 同一段补间里只改 opacity；宽度/位置仅在跨过零点切换露出页时写一次。
      if (shadows.forward.style.width !== width) shadows.forward.style.width = width;
      if (shadows.forward.style.left !== left) shadows.forward.style.left = left;
    } else {
      const destination = offset < 0 ? this.centered : this.centered - this.step;
      const incomingStart = this.padding - this.centered + destination;
      const width = `${shadowWidth}px`;
      const left = `${incomingStart + span - shadowWidth}px`;
      if (shadows.backward.style.width !== width) shadows.backward.style.width = width;
      if (shadows.backward.style.left !== left) shadows.backward.style.left = left;
    }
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
    for (const a of this.extras) a.cancel();
    this.extras = [];
    for (const n of this.curlNodes) n.remove();
    this.curlNodes = [];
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
    this.layer.style.transform = "";
    this.clearShadow();
    this.clearCurl();
  }

  private slide = (px: number) => `translate3d(${px}px, 0, 0)`;

  /** 滑动模式专属：清除预热用的宿主层样式。 */
  private restoreHost() {
    if (this.mode !== "slide") return;
    const host = this.layer.parentElement;
    if (!host) return;
    host.style.overflow = "";
    host.style.opacity = "";
  }

  /**
   * 预热相邻页：让裁剪宿主保持近不透明合成组并放开 overflow，
   * 合成器会把左侧上一页、右侧下一页一起栅格化到本层（两页安静时都在屏幕外，画面不变）。
   * 注意不能在 touchstart 或动画开始才切回 overflow:clip：切换宿主裁剪会让刚预热的 tile
   * 失效并在手指刚落下时触发重栅格，真机实测反而更卡；保持同一合成状态才能复用 tile。
   */
  private syncWarm() {
    if (this.mode !== "slide") return;
    const host = this.layer.parentElement;
    if (!host) return;
    if (document.hidden || !this.padding) {
      this.restoreHost();
      return;
    }
    host.style.opacity = "0.999";
    host.style.overflow = "visible";
  }

  private prepare = () => {
    this.cancel();
    const enabled = !document.hidden && this.mode !== "none";
    this.padding = enabled ? this.step : 0;
    this.layer.style.left = -this.padding + "px";
    this.layer.style.width = `calc(100% + ${2 * this.padding}px)`;
    this.layer.style.willChange = enabled ? "transform" : "auto";
    if (this.mode === "slide") this.ensureShadows();
    this.center(this.target);
    this.syncWarm();
    this.paintShadow(0);
  };

  /** `durationMs` 仅用于整段程序化翻页（键盘 100ms）；拖手/接手时按剩余比例乘 300ms。 */
  moveTo(x: number, durationMs = SLIDE_TURN_MS) {
    if (x === this.target) return;
    const previous = this.target;

    if (this.mode === "curl") {
      const canAnimate = !!this.padding && Math.abs(x - previous) === this.step;
      this.cancel();
      // 上一段转场若被中断，先落位到当前目标页，再从这一页开始翻。
      this.center(previous);
      this.target = x;
      if (!canAnimate) {
        this.center(x);
        return;
      }
      this.startCurl(previous, x);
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
      this.syncWarm();
      return;
    }

    // 连续快速翻页或松手时，从当前视觉位置续动，最多保留一屏未完成的位移。
    // 正文始终对齐上一目标页；上一页已光栅化的区域不重新坐标化，只让新页从旁边露出。
    this.center(previous);
    this.start = Math.max(previous - this.step, Math.min(previous + this.step, from));
    const startOffset = previous - this.start;
    const endOffset = previous - x;
    const distance = Math.abs(endOffset - startOffset);
    const duration = settleMs(0, Math.min(1, distance / this.step), Math.max(0, durationMs));
    if (duration === 0) {
      this.center(x);
      this.syncWarm();
      return;
    }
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
      this.center(x);
      this.cancel();
      this.syncWarm();
    };
  }

  /**
   * 手指按下：接管正在进行的平移动画，把正文对齐到目标页并用图层偏移保留当前画面。
   * 返回接手的初始有符号偏移（静止起手为 0）；curl / none 不跟手，返回 null。
   */
  beginDrag(): number | null {
    if (this.mode !== "slide" || !this.padding) return null;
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
    this.center(this.target);
    const held = this.target - centered + offset;
    this.syncWarm();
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
    this.layer.style.transform = this.slide(next);
    this.paintShadow(next);
  }

  /** 手势未翻页或无法翻页：从当前跟手位置回弹到原页。 */
  cancelDrag() {
    if (!this.dragActive) return;
    const from = this.dragOffset;
    this.dragActive = false;
    this.dragOffset = 0;
    if (Math.abs(from) < 0.5) {
      this.layer.style.transform = "";
      this.clearShadow();
      this.syncWarm();
      return;
    }
    this.center(this.target);
    const duration = settleMs(Math.min(1, Math.abs(from) / this.step), 0);
    if (duration === 0) {
      this.layer.style.transform = "";
      this.clearShadow();
      this.syncWarm();
      return;
    }
    this.syncWarm();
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
      this.center(this.target);
      this.cancel();
      this.syncWarm();
    };
  }

  /** 仿真翻页：单页绕左书脊翻动，双页绕中缝翻动（正反两面都有内容）。 */
  private startCurl(from: number, to: number) {
    const host = this.layer.parentElement;
    if (!host) {
      this.center(to);
      return;
    }
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!w || !h) {
      this.center(to);
      return;
    }
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      this.center(to);
      return;
    }

    const { pageWidth, gap, cols } = this.geometry;
    const spread = cols === 2 && pageWidth > 0;
    if (!spread && pageWidth < w * 0.98) {
      // 与正文排版几何不一致时不做克隆翻页，退回直接落位。
      this.center(to);
      return;
    }
    const forward = to > from;
    const spine = pageWidth + gap / 2;
    const leafWidth = spread ? w - spine : w;
    if (leafWidth <= 0) {
      this.center(to);
      return;
    }

    // 单页向后翻时，旧页需要在纸叶下面保留到翻完；其余情况底层直接铺新页。
    if (spread || forward) this.center(to);

    const surface = host.closest(".reader-shell")?.querySelector<HTMLElement>(".reader-paper-surface");
    const texClass = surface
      ? Array.from(surface.classList).find((c) => c.startsWith("paper-tex-")) ?? ""
      : "";

    const makeFace = (contentOffset: number, back = false) => {
      const face = document.createElement("div");
      face.className = `page-curl-face${back ? " page-curl-back" : ""}${texClass ? ` ${texClass}` : ""}`;
      if (back) face.style.transform = "rotateY(180deg)";
      const tex = document.createElement("div");
      tex.className = "reader-paper-texture";
      face.appendChild(tex);
      const holder = document.createElement("div");
      holder.className = "page-curl-content";
      // 克隆整篇正文，只保留当前页露出的那一栏。
      const clone = this.article.cloneNode(true) as HTMLElement;
      clone.setAttribute("aria-hidden", "true");
      clone.removeAttribute("id");
      clone.style.position = "absolute";
      clone.style.left = "0px";
      clone.style.top = "0px";
      clone.style.margin = "0px";
      clone.style.pointerEvents = "none";
      clone.style.userSelect = "none";
      clone.style.transform = `translate3d(${-contentOffset}px, 0, 0)`;
      holder.appendChild(clone);
      face.appendChild(holder);
      const shade = document.createElement("div");
      shade.className = "page-curl-shade";
      face.appendChild(shade);
      return { face, shade };
    };

    const shadow = document.createElement("div");
    shadow.className = "page-curl-shadow";

    const stage = document.createElement("div");
    stage.className = "page-curl-stage";
    stage.setAttribute("aria-hidden", "true");
    stage.setAttribute("inert", "");
    stage.style.perspective = `${Math.max(1100, Math.round(w * 3))}px`;
    stage.style.perspectiveOrigin = "50% 45%";

    const leaf = document.createElement("div");
    leaf.className = "page-curl-leaf";
    leaf.style.left = `${spread ? spine : 0}px`;
    leaf.style.width = `${leafWidth}px`;
    leaf.style.height = `${h}px`;

    const shades: { el: HTMLElement; lift: boolean }[] = [];
    let staticShade: HTMLElement | null = null;

    if (spread) {
      // 正向：正面是旧右页，背面翻过来成为新左页；反向相反。
      const frontBase = forward ? from : to;
      const front = makeFace(frontBase + spine);
      const back = makeFace(forward ? to : from, true);
      leaf.append(front.face, back.face);
      // 抬起的一面先亮后暗，落下的一面由暗转亮并在落地前收干净。
      shades.push(
        { el: front.shade, lift: forward },
        { el: back.shade, lift: !forward },
      );

      // 静止的那半页仍是旧内容：正向固定旧左页，反向固定旧右页。
      const fixed = makeFace(forward ? from : from + spine);
      fixed.face.classList.add("page-curl-static");
      if (forward) fixed.face.classList.add("page-curl-static-left");
      fixed.face.style.left = `${forward ? 0 : spine}px`;
      fixed.face.style.top = "0px";
      fixed.face.style.width = `${spine}px`;
      fixed.face.style.height = "100%";
      staticShade = fixed.shade;
      stage.appendChild(fixed.face);
    } else {
      const front = makeFace(forward ? from : to);
      leaf.appendChild(front.face);
      shades.push({ el: front.shade, lift: forward });
    }

    stage.appendChild(leaf);
    host.append(shadow, stage);
    this.curlNodes = [shadow, stage];

    const duration = spread ? 520 : 440;
    const startAngle = spread ? (forward ? 0 : -180) : forward ? 0 : -90;
    const endAngle = spread ? (forward ? -180 : 0) : forward ? -90 : 0;

    const rotation = leaf.animate(
      [
        { transform: `rotateY(${startAngle}deg)` },
        { transform: `rotateY(${endAngle}deg)` },
      ],
      {
        duration,
        easing: "cubic-bezier(.24,.72,.24,1)",
        fill: "both",
      },
    );
    this.animation = rotation;

    const extras: Animation[] = [];
    for (const { el, lift } of shades) {
      if (lift) {
        // 抬起的纸面：由平放时的明亮逐渐转入侧立时的阴影，结束时已贴到书脊，
        // 保持较高阴影也不会露出接缝。
        extras.push(
          el.animate(
            [
              { opacity: 0, offset: 0 },
              { opacity: 0.5, offset: 0.28 },
              { opacity: 0.9, offset: 0.6 },
              { opacity: 0.72, offset: 1 },
            ],
            { duration, easing: "linear", fill: "both" },
          ),
        );
      } else {
        // 落下的纸面：从斜侧阴影过渡到平放，落地瞬间阴影归零，与底层页面无缝衔接。
        extras.push(
          el.animate(
            [
              { opacity: 0, offset: 0 },
              { opacity: 0.7, offset: 0.5 },
              { opacity: 0.55, offset: 0.65 },
              { opacity: 0.25, offset: 0.86 },
              { opacity: 0, offset: 1 },
            ],
            { duration, easing: "linear", fill: "both" },
          ),
        );
      }
    }
    if (staticShade) {
      // 翻起的纸叶在静止半页上的投影：越靠近覆盖越深，覆盖完成后随静止页一起被遮住。
      extras.push(
        staticShade.animate(
          forward
            ? [
                { opacity: 0, offset: 0 },
                { opacity: 0.35, offset: 0.26 },
                { opacity: 0.85, offset: 0.5 },
                { opacity: 0.9, offset: 1 },
              ]
            : [
                { opacity: 0, offset: 0 },
                { opacity: 0.15, offset: 0.5 },
                { opacity: 0.75, offset: 0.82 },
                { opacity: 0.9, offset: 1 },
              ],
          { duration, easing: "linear", fill: "both" },
        ),
      );
    }
    extras.push(
      shadow.animate(
        [
          { opacity: 0, offset: 0 },
          { opacity: 0.85, offset: 0.34 },
          { opacity: 0.42, offset: 0.72 },
          { opacity: 0, offset: 1 },
        ],
        { duration, easing: "linear", fill: "both" },
      ),
    );
    this.extras = extras;

    rotation.onfinish = () => {
      if (this.animation !== rotation) return;
      // 单页向后翻：纸叶已经完整盖住视口，再切到底层的新页。
      if (!spread && !forward) this.center(to);
      this.animation = null;
      rotation.cancel();
      this.clearCurl();
    };
  }

  destroy() {
    document.removeEventListener("visibilitychange", this.prepare);
    this.cancel();
    this.restoreHost();
    this.article.style.transform = "";
    this.layer.style.left = "";
    this.layer.style.width = "";
    this.layer.style.willChange = "";
    this.shadows?.forward.remove();
    this.shadows?.backward.remove();
    this.shadows = null;
  }
}
