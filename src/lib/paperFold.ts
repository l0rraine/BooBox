// 右边的纸角先抬起，斜折线掠过纸面，再从左边落下。反翻沿同一条轨迹倒放。
function foldLine(progress: number, aspect: number, touchY: number) {
  const p = Math.min(1, Math.max(0, progress));
  const lift = p === 0 || p === 1 ? 0 : Math.sin(Math.PI * p);
  const side = touchY < 0.5 ? 1 : -1;
  // 宽屏也要保证镜像后的纸边和触点水平线有唯一交点。
  const tilt = side * Math.min(0.27 + Math.abs(touchY - 0.5) * 0.36, 0.65 / aspect) * lift;
  return { p, lift, tilt };
}

/** 点按补间的前后各 18% 匀加减速，中段匀速，避免首帧掀开大片正文。 */
export function foldTime(t: number) {
  const ramp = 0.18;
  const x = Math.min(t, 1 - t);
  const distance = (x < ramp ? x * x / (2 * ramp) : x - ramp / 2) / (1 - ramp);
  return t < 0.5 ? distance : 1 - distance;
}

/** 松手后保持原来的起步速度，最后四分之一平滑减速到静止。 */
export function releaseFoldTime(t: number) {
  const u = Math.max(0, 4 * t - 3);
  return t + u * u * (1 - t);
}

/** 正翻跟随翻起的自由边，回翻跟随从左侧进入的折线。距离按实际纸宽归一化。 */
export function dragFoldProgress(distance: number, aspect: number, touchY: number, forward: boolean) {
  if (distance <= 0) return forward ? 0 : 1;
  const target = Math.min(1, distance);
  // 倾角随进度改变，反解手指所在高度的纸边位移。只做标量运算，不读取 DOM。
  let lo = 0, hi = 1;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    const { tilt } = foldLine(mid, aspect, touchY);
    const crease = mid - tilt * (touchY - 0.5);
    const displacement = forward ? 2 * crease / (1 - (tilt * aspect) ** 2) : 1 - crease;
    if (forward ? displacement < target : displacement > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function foldGeometry(progress: number, aspect: number, touchY: number) {
  const { p, lift, tilt } = foldLine(progress, aspect, touchY);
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
export interface FoldPlayback {
  onfinish: (() => void) | null;
  cancel(): void;
}

export class PaperFold {
  private readonly front: HTMLElement;
  private readonly surface?: HTMLElement;
  private readonly stage: HTMLElement;
  private readonly flap: HTMLElement;
  private readonly back: HTMLElement;
  private readonly aspect: number;
  private readonly width: number;
  private readonly touchY: number;
  private playback?: FoldPlayback;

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
    this.width = width;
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

  drag(distance: number, forward: boolean) {
    const progress = dragFoldProgress(distance / this.width, this.aspect, this.touchY, forward);
    this.seek(progress);
    return progress;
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

  play(from: number, to: number, duration: number, preview = false, released = false) {
    this.playback?.cancel();
    let frame = 0;
    const playback: FoldPlayback = {
      onfinish: null,
      cancel: () => {
        cancelAnimationFrame(frame);
        playback.onfinish = null;
      },
    };
    this.playback = playback;
    // 接着手指最后一帧更新同一套变换，松手时不再启动四条独立时间线。
    this.seek(from);
    // 从首个绘制回调开始计时。首帧准备或某一帧过慢时，不把等待时间当成已翻过的距离。
    let previous: number | undefined;
    let elapsed = 0;
    const tick = (now: number) => {
      if (previous !== undefined) elapsed += Math.max(0, Math.min(1000 / 40, now - previous));
      previous = now;
      const t = duration > 0 ? Math.min(1, elapsed / duration) : 1;
      const progress = preview ? Math.sin(Math.PI * t) : released ? releaseFoldTime(t) : foldTime(t);
      this.seek(from + (to - from) * progress);
      if (t < 1) frame = requestAnimationFrame(tick);
      else playback.onfinish?.();
    };
    frame = requestAnimationFrame(tick);
    return playback;
  }

  destroy() {
    this.playback?.cancel();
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
