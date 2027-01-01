/**
 * 滑动翻页手势状态机（对齐 novel-sound ReaderTurnDrag 的核心节奏）：
 * - 首次横向位移 >= 6px 才锁定翻页方向；
 * - 以手指相对起点的距离映射 0..width，不随中途抖动重算起点；
 * - 记录最远推进点，反向必须累计超过 2px 才算真正回退；
 * - 松手仍处于推进态就完成，明显回退则取消（哪怕已经拖过一半）；
 * - 页边界不移动纸页，只有推进超过 32px 才请求跨章；
 * - 仿真按剩余距离补间，滑动按松手速度落位。
 */
export const TAP_SLIDE_MS = 220;
export type TurnMotion = number | { velocity: number };

/** 轻点使用 easeOutCubic。手势用临界阻尼弹簧，速度和位移均以屏幕向右为正。 */
export function slideMotion(delta: number, motion: TurnMotion = TAP_SLIDE_MS) {
  if (typeof motion === "number") {
    return { duration: motion, easing: motion === TAP_SLIDE_MS ? "cubic-bezier(.215,.61,.355,1)" : "linear", points: [0, 1] };
  }
  // 解析解 x(t)=1-(1+(ω-v)t)exp(-ωt)。只取朝目标的速度并限制越界。
  const omega = 0.026;
  const speed = delta ? Math.max(0, motion.velocity / delta) : 0;
  const points = [0];
  const dt = 1000 / 120;
  for (let i = 1; i <= 54; i++) {
    const t = i * dt;
    const remaining = (1 + (omega - speed) * t) * Math.exp(-omega * t);
    if (remaining * Math.abs(delta) <= .35) break;
    points.push(1 - remaining);
  }
  points.push(1);
  return { duration: (points.length - 1) * dt, easing: "linear", points };
}

export const SLIDE_TURN_MS = 300;
export const KEY_TURN_MS = 100;
export const TURN_DIRECTION_SLOP = 6;
export const TURN_REVERSE_HYSTERESIS = 2;
export const EDGE_BOUNDARY_DISTANCE = 32;

export type TurnRelease = "commit" | "cancel" | "boundary";

export interface ReaderTurnDragOptions {
  startX: number;
  width: number;
  /**
   * 接手尚在落位的动画时，图层相对当前目标页的初始偏移（像素）。
   * 向前拖动 offset 继续减小，向后拖动 offset 增大；静止起手为 0。
   */
  initialOffset?: number;
}

export class ReaderTurnDrag {
  readonly startX: number;
  readonly width: number;
  readonly initialOffset: number;
  private _direction: -1 | 0 | 1 = 0;
  private _distance = 0;
  private _extreme = 0;
  private _retreating = false;
  private samples: { x: number; time: number }[] = [];

  /** 只看松手前 80ms 的横向运动，停住后不沿用旧速度。单位为 CSS px/ms。 */
  releaseVelocity(x: number, time: number) {
    const first = this.samples.find(point => time - point.time <= 80 && time - point.time >= 5);
    return first ? (x - first.x) / (time - first.time) : 0;
  }

  constructor({ startX, width, initialOffset = 0 }: ReaderTurnDragOptions) {
    if (!(width > 0)) throw new RangeError("ReaderTurnDrag width must be > 0");
    this.startX = startX;
    this.width = width;
    this.initialOffset = initialOffset;
  }

  get locked(): boolean {
    return this._direction !== 0;
  }

  /** 1 = 向下一秒（手指向左），-1 = 向上一屏（手指向右），0 = 尚未锁定 */
  get direction(): -1 | 0 | 1 {
    return this._direction;
  }

  /** 锁定方向后的推进距离，已夹在 [0, width] */
  get distance(): number {
    return this._distance;
  }

  get progress(): number {
    return this._distance / this.width;
  }

  get retreating(): boolean {
    return this._retreating;
  }

  get advancing(): boolean {
    return !this._retreating && this._distance > 0;
  }

  /** 图层应处的有符号平移量（像素）；未锁方向时保持接手时的画面。 */
  get offset(): number {
    if (this._direction === 0) return this.initialOffset;
    return this.initialOffset - this._direction * this._distance;
  }

  update(x: number, time?: number): this {
    if (time !== undefined) {
      while (this.samples.length && time - this.samples[0].time > 80) this.samples.shift();
      this.samples.push({ x, time });
    }
    const delta = x - this.startX;
    if (this._direction === 0) {
      if (Math.abs(delta) < TURN_DIRECTION_SLOP) return this;
      this._direction = delta < 0 ? 1 : -1;
      this._distance = Math.min(this.width, Math.max(0, (this.startX - x) * this._direction));
      this._extreme = this._distance;
      this._retreating = false;
      return this;
    }
    // 与 Flutter PageView 惯性滑动一致：把位移相对手指起点归一化，
    // 反向越靠近起点越趋于 0，不会越过起点跳到另一方向。
    this._distance = Math.min(this.width, Math.max(0, (this.startX - x) * this._direction));
    const change = this._distance - this._extreme;
    // 回退中要越过滞回带才重新算前进；前进中同理，滤掉 1–2px 的采样抖动。
    if ((this._retreating ? change < 0 : change > 0) || Math.abs(change) > TURN_REVERSE_HYSTERESIS) {
      this._extreme = this._distance;
      this._retreating = change < 0;
    }
    return this;
  }

  release({ cancel = false, atEdge = false }: { cancel?: boolean; atEdge?: boolean } = {}): TurnRelease {
    if (cancel) return "cancel";
    if (this._direction === 0 || this._distance <= 0) return "cancel";
    if (atEdge) return this.advancing && this._distance > EDGE_BOUNDARY_DISTANCE ? "boundary" : "cancel";
    return this.advancing ? "commit" : "cancel";
  }
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** 与 novel-sound 相同的线性补间时长：300ms × 位移比例，四舍五入到毫秒。 */
export function settleMs(fromProgress: number, toProgress: number, total = SLIDE_TURN_MS): number {
  return Math.max(0, Math.min(total, Math.round(total * Math.abs(clamp01(toProgress) - clamp01(fromProgress)))));
}
