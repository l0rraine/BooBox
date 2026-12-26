/**
 * 朗读悬浮球的位置记忆、边缘吸附与视口钳制。
 *
 * 唯一定位点 = 迷你球左上角；水平方向吸附到左/右边缘，完整形态以迷你球为锚点向左或向右展开。
 */

export type BallPosition = { left: number; top: number };
export type BallSide = "left" | "right";

export const BALL_SIZE = 56;
export const BALL_MARGIN = 10;
export const BALL_KEY = "reader.tts.ball.v1";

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

/** 松手后把迷你球吸附到最近的左/右边缘，垂直位置保持自由。 */
export function snapBallToEdge(
  pos: BallPosition,
  vp: ToolbarViewport,
  barWidth = BALL_SIZE,
  barHeight = BALL_SIZE,
): BallPosition {
  const clamped = clampBallPosition(pos, vp, barWidth, barHeight);
  const leftEdge = BALL_MARGIN;
  const rightEdge = vp.width - barWidth - BALL_MARGIN;
  const center = clamped.left + barWidth / 2;
  return {
    left: center >= vp.width / 2 ? rightEdge : leftEdge,
    top: clamped.top,
  };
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
