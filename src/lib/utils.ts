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

/** 章节地址一般是绝对 URL；旧数据里的相对路径按当前书址补全。 */
export function resolveChapterUrl(chapterUrl: string, bookUrl?: string): string {
  const raw = chapterUrl.trim();
  if (!raw) return "";
  try {
    const url = new URL(raw, bookUrl || undefined);
    return /^https?:$/.test(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

export function formatRelativeTime(ts: number): string {
  if (!ts) return "";
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

/** 未读角标：总章节 − 已读（当前章节及之前）；>99 显示 99+；为 0 隐藏 */
export function unreadBadgeText(unread: number): string | null {
  if (!Number.isFinite(unread) || unread <= 0) return null;
  if (unread > 99) return "99+";
  return String(unread);
}

const LOGIN_REQUIRED_PREFIX = "bb-login::";
const WEB_PREVIEW_PREFIX = "bb-web-preview::";

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err ?? "未知错误")).replace(/^Error:\s*/i, "").trim();
}

/** A chapter fetch explicitly reported that the source needs a fresh login. */
export function loginRequiredMessage(err: unknown): string | null {
  const text = errorText(err);
  if (!text.startsWith(LOGIN_REQUIRED_PREFIX)) return null;
  return text.slice(LOGIN_REQUIRED_PREFIX.length).trim() || "需要登录后才能继续阅读。";
}

/** The site serves only a preview on the web and logging in cannot unlock it. */
export function webPreviewMessage(err: unknown): string | null {
  const text = errorText(err);
  if (!text.startsWith(WEB_PREVIEW_PREFIX)) return null;
  return text.slice(WEB_PREVIEW_PREFIX.length).trim() || "该章节只提供网页试读片段，请换源阅读。";
}

export function cleanError(err: unknown): string {
  return loginRequiredMessage(err) ?? webPreviewMessage(err) ?? (errorText(err) || "未知错误");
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
