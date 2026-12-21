/**
 * 正文只保留一份多栏排版。固定宽度的裁剪层包含相邻两屏，
 * 动画只平移这一层，到位后再移动裁剪范围，正文坐标保持不变。
 */
export class PageStrip {
  private readonly layer: HTMLElement;
  private readonly article: HTMLElement;
  private readonly step: number;
  private readonly mode: "slide" | "curl" | "none";
  private target = 0;
  private start = 0;
  private padding = 0;
  animation: Animation | null = null;

  constructor(layer: HTMLElement, article: HTMLElement, step: number, mode: "slide" | "curl" | "none", initial: number) {
    this.layer = layer;
    this.article = article;
    this.step = step;
    this.mode = mode;
    this.target = initial;
    this.prepare();
    if (mode !== "none") document.addEventListener("visibilitychange", this.prepare);
  }

  private center(x: number) {
    this.article.style.transform = `translateX(${this.padding - x}px)`;
  }

  private cancel() {
    const animation = this.animation;
    this.animation = null;
    if (animation) {
      animation.onfinish = null;
      animation.cancel();
    }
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
    if (this.mode === "curl") {
      // 只在转场中间轻微倾斜，避免对整章文字应用亮度滤镜。
      frames.push({
        offset: 0.5,
        transform: slide((start + end) / 2) + ` perspective(1800px) rotateY(${Math.sign(end - start) * 3}deg)`,
      });
    }
    frames.push({ transform: slide(end) });
    const animation = this.layer.animate(frames, {
      duration: interrupted ? 155 : this.mode === "curl" ? 265 : 210,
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

  destroy() {
    document.removeEventListener("visibilitychange", this.prepare);
    this.cancel();
    this.article.style.transform = "";
    this.layer.style.left = "";
    this.layer.style.width = "";
    this.layer.style.willChange = "";
  }
}
