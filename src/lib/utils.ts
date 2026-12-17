import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return "-";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
}

export function formatRelativeTime(ts: number): string {
  if (!ts) return "";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

/** 未读角标：总章节 − 已读（当前章节及之前）；>99 显示 99+；为 0 隐藏 */
export function unreadBadgeText(unread: number): string | null {
  if (!Number.isFinite(unread) || unread <= 0) return null;
  if (unread > 99) return "99+";
  return String(unread);
}

export function cleanError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err ?? "未知错误");
  return text.replace(/^Error:\s*/i, "").trim() || "未知错误";
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function statusLabel(status: string): string {
  switch (status) {
    case "converted":
      return "已转换";
    case "adapted":
      return "已适配";
    case "ignored":
      return "已忽略";
    case "unsupported":
      return "不支持";
    default:
      return status;
  }
}