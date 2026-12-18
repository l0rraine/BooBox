import { invoke } from "@tauri-apps/api/core";

/**
 * 封面缓存（前端内存 + 后端磁盘）
 *
 * - 后端 `cache_cover` 会把封面下载到 app data 目录并返回 data URL，之后完全离线可用。
 * - 这里再做一层内存缓存，避免同一张封面在多个页面反复 invoke。
 */
const mem = new Map<string, string>();
const failedAt = new Map<string, number>();
const inflight = new Map<string, Promise<string | null>>();

/** 失败后允许重试的间隔，避免一次网络抖动就让封面永远不进本地缓存 */
const RETRY_AFTER_MS = 60_000;

function isFreshFailure(url: string): boolean {
  const at = failedAt.get(url);
  if (at === undefined) return false;
  return Date.now() - at < RETRY_AFTER_MS;
}

export function peekCover(url?: string | null): string | null {
  if (!url) return null;
  return mem.get(url) ?? null;
}

export function isCoverFailed(url?: string | null): boolean {
  return Boolean(url && isFreshFailure(url));
}

export async function ensureCover(url?: string | null): Promise<string | null> {
  if (!url) return null;
  const cached = mem.get(url);
  if (cached) return cached;
  if (isFreshFailure(url)) return null;

  const running = inflight.get(url);
  if (running) return running;

  const task = (async () => {
    try {
      const dataUrl = await invoke<string | null>("cache_cover", { url });
      if (dataUrl && dataUrl.startsWith("data:")) {
        mem.set(url, dataUrl);
        failedAt.delete(url);
        return dataUrl;
      }
      failedAt.set(url, Date.now());
      return null;
    } catch {
      failedAt.set(url, Date.now());
      return null;
    } finally {
      inflight.delete(url);
    }
  })();

  inflight.set(url, task);
  return task;
}

/** 书架等列表页批量预取封面，让下一次打开直接命中本地缓存 */
export function prefetchCovers(urls: Array<string | null | undefined>) {
  urls.forEach((url) => {
    if (url) void ensureCover(url);
  });
}