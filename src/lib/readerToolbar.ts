/**
 * 朗读悬浮球的位置记忆、边缘吸附与视口钳制。
 *
 * 唯一定位点 = 迷你球左上角；水平方向只在靠近左/右停靠位时磁吸，其余位置原地停留；
 * 完整形态按左右哪边空间更充分决定展开方向，并以迷你球为锚点。
 */

export type BallPosition = { left: number; top: number };
export type BallSide = "left" | "right";

export const BALL_SIZE = 72;
export const BALL_MARGIN = 10;
/** 松手位置距左/右停靠位不超过该值（CSS px）才吸附，其余区域保持自由。 */
export const BALL_SNAP_RANGE = 48;
export const BALL_KEY = "reader.tts.ball.v1";

export const TTS_RING_RADIUS = 26;
export const TTS_RING_STROKE_WIDTH = 2.5;
export const EXPANDED_BALL_WIDTH = 188;
// 封面中心保持在距边缘 36px 处。另两个中心等距排列，两端留白相同。
export const BALL_COLUMN_WIDTH = (EXPANDED_BALL_WIDTH - BALL_SIZE) / 2;
export const BALL_PADDING = (BALL_SIZE - BALL_COLUMN_WIDTH) / 2 - 1; // 扣除单侧边框

export type ToolbarViewport = {
  width: number;
  height: number;
  /** 顶部安全边距（Android 状态栏 + 留白） */
  topMargin: number;
  /** 底部安全边距（导航栏 / 详情页操作栏） */
  bottomInset?: number;
};

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

export function clampBallPosition(pos: BallPosition, vp: ToolbarViewport, barWidth = BALL_SIZE, barHeight = BALL_SIZE): BallPosition {
  return {
    left: clamp(pos.left, BALL_MARGIN, vp.width - barWidth - BALL_MARGIN),
    top: clamp(pos.top, Math.max(BALL_MARGIN, vp.topMargin), vp.height - barHeight - BALL_MARGIN),
  };
}

/** 完整形态从哪一侧展开：贴右边缘 → "left"（向左扩展），贴左边缘 → "right"（向右扩展）。 */
export function ballSide(pos: BallPosition, vp: ToolbarViewport): BallSide {
  return pos.left + BALL_SIZE / 2 >= vp.width / 2 ? "left" : "right";
}

/** 松手后只吸附到磁吸范围内的左/右停靠位；自由区保留钳制后的原位，垂直位置始终自由。 */
export function snapBallToEdge(
  pos: BallPosition,
  vp: ToolbarViewport,
  barWidth = BALL_SIZE,
  barHeight = BALL_SIZE,
): BallPosition {
  const clamped = clampBallPosition(pos, vp, barWidth, barHeight);
  const leftEdge = BALL_MARGIN;
  const rightEdge = vp.width - barWidth - BALL_MARGIN;
  const leftDistance = clamped.left - leftEdge;
  const rightDistance = rightEdge - clamped.left;
  // 磁吸区在极窄视口可能重叠：选更近的停靠位，等距取左。
  if (leftDistance <= BALL_SNAP_RANGE && leftDistance <= rightDistance) {
    return { left: leftEdge, top: clamped.top };
  }
  if (rightDistance <= BALL_SNAP_RANGE) {
    return { left: rightEdge, top: clamped.top };
  }
  return clamped;
}

/**
 * 展开态固定 188px：按钮与注释共用同一功能区，不因文字长度改变按钮位置；
 * 仅极窄视口仍钳制在左右安全边距内。
 */
export function expandedBallWidth(viewportWidth: number): number {
  const safeViewport = Number.isFinite(viewportWidth) ? viewportWidth : 0;
  return Math.max(0, Math.min(EXPANDED_BALL_WIDTH, Math.floor(safeViewport - BALL_MARGIN * 2)));
}

/** 缺省位置：贴右边缘、底部安全区上方（桌面同样右下角）。 */
export function defaultBallPosition(vp: ToolbarViewport, barWidth = BALL_SIZE, barHeight = BALL_SIZE): BallPosition {
  const bottomInset = vp.width >= 768 ? 24 : Math.max(18, vp.bottomInset ?? 24);
  return snapBallToEdge(
    { left: vp.width - barWidth - BALL_MARGIN, top: vp.height - bottomInset - barHeight },
    vp,
    barWidth,
    barHeight,
  );
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadBallPosition(vp: ToolbarViewport, barWidth = BALL_SIZE, barHeight = BALL_SIZE, key = BALL_KEY): BallPosition {
  let stored: { left?: unknown; top?: unknown } | null = null;
  try {
    const raw = storage()?.getItem(key) ?? "null";
    const value = JSON.parse(raw);
    if (value && typeof value === "object") stored = value;
  } catch {
    stored = null;
  }
  if (typeof stored?.left === "number" && typeof stored.top === "number" &&
      Number.isFinite(stored.left) && Number.isFinite(stored.top)) {
    return snapBallToEdge({ left: stored.left, top: stored.top }, vp, barWidth, barHeight);
  }
  return defaultBallPosition(vp, barWidth, barHeight);
}

export function saveBallPosition(pos: BallPosition, key = BALL_KEY): void {
  try {
    storage()?.setItem(key, JSON.stringify(pos));
  } catch {
    // 隐私模式或配额不足时只影响记忆，不影响交互
  }
}
