/**
 * 正文只保留一份多栏排版。固定宽度的裁剪层包含相邻两屏，
 * 动画只平移这一层，到位后再移动裁剪范围，正文坐标保持不变。
 *
 * 仿真模式在位移之外再叠一张 3D 翻页纸：把当前页克隆到独立纸叶上，
 * 绕左侧书脊（双页模式为中间书脊）旋转，并配合纸面受光与底层投影。
 */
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
    this.article.style.transform = `translateX(${this.padding - x}px)`;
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
    this.clearCurl();
  }

  private prepare = () => {
    this.cancel();
    const enabled = !document.hidden && this.mode !== "none";
    this.padding = enabled ? this.step : 0;
    this.layer.style.left = -this.padding + "px";
    this.layer.style.width = `calc(100% + ${2 * this.padding}px)`;
    this.layer.style.willChange = enabled ? "transform" : "auto";
    this.center(this.target);
  };

  moveTo(x: number) {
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

    const progress = this.animation?.effect?.getComputedTiming().progress ?? 1;
    const from = this.animation ? this.start + (previous - this.start) * progress : previous;
    const interrupted = !!this.animation;
    this.cancel();
    this.target = x;
    // 首次定位、跨多屏跳转、后台朗读均直接落位。
    if (!this.padding || Math.abs(x - previous) !== this.step || Math.abs(x - from) < 0.5) {
      this.center(x);
      return;
    }

    // 连续快速翻页时，从当前视觉位置续动，最多保留一屏未完成的位移。
    if (interrupted) this.center(previous);
    this.start = Math.max(previous - this.step, Math.min(previous + this.step, from));
    const start = previous - this.start;
    const end = previous - x;
    const slide = (px: number) => `translate3d(${px}px, 0, 0)`;
    const frames: Keyframe[] = [{ transform: slide(start) }];
    frames.push({ transform: slide(end) });
    const animation = this.layer.animate(frames, {
      duration: interrupted ? 155 : 220,
      easing: "cubic-bezier(.22,1,.36,1)",
      fill: "both",
    });
    this.animation = animation;
    animation.onfinish = () => {
      if (this.animation !== animation) return;
      this.center(x);
      this.cancel();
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
    this.article.style.transform = "";
    this.layer.style.left = "";
    this.layer.style.width = "";
    this.layer.style.willChange = "";
  }
}
