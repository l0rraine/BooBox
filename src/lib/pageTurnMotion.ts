/**
 * 滑动翻页手势状态机（对齐 novel-sound ReaderTurnDrag 的核心节奏）：
 * - 首次横向位移 >= 6px 才锁定翻页方向；
 * - 以手指相对起点的距离映射 0..width，不随中途抖动重算起点；
 * - 记录最远推进点，反向必须累计超过 2px 才算真正回退；
 * - 松手仍处于推进态就完成，明显回退则取消（哪怕已经拖过一半）；
 * - 页边界不移动纸页，只有推进超过 32px 才请求跨章；
 * - 补间时长按剩余/已走比例线性计算，平移按甩动速度缩短，仿真保留完整卷页时间。
 *
 * 纯 TS 逻辑，不依赖 DOM，供 PageStrip / Reader 共用并被单测覆盖。
 */
export const TAP_SLIDE_MS = 185;
export const SLIDE_MS = 220;
const SWIPE_MAX_MS = 135;

/** 按手势平均速度估算整屏时间，PageStrip 再按剩余距离折算。 */
export function swipeDurationMs(distance: number, width: number, elapsed: number) {
  if (elapsed <= 0 || width <= 0 || Math.abs(distance) < TURN_DIRECTION_SLOP) return SWIPE_MAX_MS;
  return Math.max(90, Math.min(SWIPE_MAX_MS, Math.round(elapsed * width / Math.abs(distance))));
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

  update(x: number): this {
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
