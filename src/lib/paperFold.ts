// 右边的纸角先抬起，斜折线掠过纸面，再从左边落下。反翻沿同一条轨迹倒放。
export function foldGeometry(progress: number, aspect: number, touchY: number) {
  const p = Math.min(1, Math.max(0, progress));
  const lift = p === 0 || p === 1 ? 0 : Math.sin(Math.PI * p);
  const side = touchY < 0.5 ? 1 : -1;
  const tilt = side * (0.27 + Math.abs(touchY - 0.5) * 0.36) * lift;
  const edge = 1 - p;
  const width = lift * (0.135 - 0.04 * p);
  const top = edge - tilt / 2;
  const bottom = edge + tilt / 2;
  // 将折线 x = top * 页宽 + m * y 右侧的纸面镜像到左侧，折线上的点保持不动。
  const m = tilt * aspect;
  const q = 1 + m * m;
  const a = (m * m - 1) / q, b = 2 * m / q, tx = 2 * top / q;
  const angle = Math.atan(m);
  return {
    clipPath: `polygon(0 0, ${top * 100}% 0, ${bottom * 100}% 100%, 0 100%)`,
    mask: `translate3d(${-100 * p}%,0,0) skewX(${angle}rad)`,
    inverse: `translate3d(${100 * p}%,0,0) skewX(${-angle}rad)`,
    flapTransform: `translate3d(${100 * tx}%,${-100 * m * tx * aspect}%,0) matrix(${a},${b},${b},${-a},0,0)`,
    transform: `translate3d(${(0.5 - p) * 100}%,0,0) skewX(${angle}rad) scaleX(${width * 2})`,
    opacity: Math.min(1, lift * 9),
  };
}

/** 正面保留文字排版，纸背和折痕单独绘制。拖动和松手共用同一几何。 */
export class PaperFold {
  private readonly front: HTMLElement;
  private readonly surface?: HTMLElement;
  private readonly stage: HTMLElement;
  private readonly flap: HTMLElement;
  private readonly back: HTMLElement;
  private readonly aspect: number;
  private readonly touchY: number;
  private animations: Animation[] = [];

  static prepareFlap(parent: HTMLElement, ink: Node) {
    const flap = parent.ownerDocument.createElement("div");
    flap.className = "paper-fold-flap";
    flap.inert = true;
    flap.setAttribute("aria-hidden", "true");
    flap.appendChild(ink);
    parent.appendChild(flap);
    return flap;
  }

  constructor(front: HTMLElement, width: number, height: number, touchY = 0.85, surface?: HTMLElement, preparedFlap?: HTMLElement) {
    this.front = front;
    this.surface = surface;
    this.aspect = width / Math.max(1, height);
    this.touchY = Math.min(1, Math.max(0, touchY));
    const doc = front.ownerDocument;
    this.stage = doc.createElement("div");
    this.stage.className = "paper-fold-stage";
    this.stage.setAttribute("aria-hidden", "true");
    const { left, top } = front.style;
    Object.assign(this.stage.style, { left: left || "0", top: top || "0", width: width + "px", height: height + "px" });
    // 章内纸背始终挂在隐藏纸面上。跨章时才复制已定位的图层。
    this.flap = preparedFlap ?? PaperFold.prepareFlap(surface ?? front, front.firstElementChild!.cloneNode(true));
    this.back = doc.createElement("div");
    this.back.className = "paper-fold-back";
    // 纸背与正文共用裁切边界。章内通过反向变换固定文字，不在拖动时重绘多边形遮罩。
    this.stage.appendChild(this.back);
    front.classList.add("paper-fold-front");
    front.parentElement!.appendChild(this.stage);
  }

  seek(progress: number) {
    const { clipPath, mask, inverse, flapTransform, transform, opacity } = foldGeometry(progress, this.aspect, this.touchY);
    if (this.surface) {
      this.front.style.transform = mask;
      this.surface.style.transform = inverse;
    } else this.front.style.clipPath = clipPath;
    this.flap.style.transform = flapTransform;
    this.back.style.transform = transform;
    this.back.style.opacity = String(opacity);
  }

  play(from: number, to: number, duration: number, preview = false) {
    const face: Keyframe[] = [], paper: Keyframe[] = [], flap: Keyframe[] = [], back: Keyframe[] = [];
    for (let i = 0; i <= 24; i++) {
      const t = i / 24;
      const p = from + (to - from) * (preview ? Math.sin(Math.PI * t) : t);
      const { clipPath, mask, inverse, flapTransform, transform, opacity } = foldGeometry(p, this.aspect, this.touchY);
      face.push(this.surface ? { transform: mask } : { clipPath });
      paper.push({ transform: inverse });
      flap.push({ transform: flapTransform });
      back.push({ transform, opacity });
    }
    const timing = { duration, fill: "both", easing: "linear" } as const;
    this.animations = [this.front.animate(face, timing), this.flap.animate(flap, timing), this.back.animate(back, timing)];
    if (this.surface) this.animations.push(this.surface.animate(paper, timing));
    return this.animations[0];
  }

  destroy() {
    for (const animation of this.animations) {
      animation.onfinish = null;
      animation.cancel();
    }
    this.front.classList.remove("paper-fold-front");
    if (this.surface) {
      this.front.style.transform = "";
      this.surface.style.transform = "";
    }
    this.front.style.clipPath = "";
    if (!this.surface) this.flap.remove();
    this.stage.remove();
  }
}
