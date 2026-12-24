import { create } from "zustand";
import { api } from "@/lib/api";
import { setBackgroundActivity, updateBackgroundActivity } from "@/lib/backgroundActivity";
import type { CacheJob } from "@/lib/types";
import { useAppStore } from "./app";

const CACHE_OWNER = "cache-jobs";

export const useCacheTasks = create<{ jobs: Record<string, CacheJob> }>(() => ({ jobs: {} }));

function runningCacheJob(): CacheJob | null {
  let newest: CacheJob | null = null;
  for (const job of Object.values(useCacheTasks.getState().jobs)) {
    if (job.status !== "running") continue;
    if (!newest || job.updatedAt >= newest.updatedAt) newest = job;
  }
  return newest;
}

function syncCacheActivity(): void {
  const job = runningCacheJob();
  setBackgroundActivity(CACHE_OWNER, Boolean(job));
  if (!job) return;
  const book = useAppStore.getState().books.find((item) => item.id === job.bookId);
  const waiting = job.waitReason === "reading"
    ? "阅读中让路"
    : job.waitReason === "cooldown"
      ? "站点冷却中"
      : job.waitReason === "batch"
        ? "批次休息中"
        : "";
  updateBackgroundActivity(CACHE_OWNER, {
    title: `正在缓存《${book?.name || "书籍"}》`,
    detail: `已处理 ${job.done}/${job.total} 章${waiting ? " · " + waiting : ""}`,
    done: job.done,
    total: job.total,
  });
}

/** 由缓存事件或开始/暂停/继续/取消命令的返回值更新全局状态。 */
export function observeCacheJob(job: CacheJob): void {
  useCacheTasks.setState((state) => ({ jobs: { ...state.jobs, [job.bookId]: job } }));
  syncCacheActivity();
}

export async function syncCacheJobs(): Promise<void> {
  try {
    const jobs = await api.listCacheJobs();
    useCacheTasks.setState({ jobs: Object.fromEntries(jobs.map((job) => [job.bookId, job])) });
    syncCacheActivity();
  } catch {
    // 缓存事件监听仍然可用；启动时拉不到旧任务不阻塞界面。
  }
}

export async function cancelCacheJob(bookId: string): Promise<void> {
  const job = await api.cancelBulkCache(bookId);
  observeCacheJob(job);
}

export async function pauseCacheJob(bookId: string): Promise<void> {
  const job = await api.pauseBulkCache(bookId);
  observeCacheJob(job);
}

export async function resumeCacheJob(bookId: string): Promise<void> {
  const job = await api.resumeBulkCache(bookId);
  observeCacheJob(job);
}

/** 缓存任务还在队列里（进行中或已暂停），入口按钮据此改成「点开动作条」。 */
export function isActiveCacheJob(job: CacheJob | null | undefined): boolean {
  return !!job && (job.status === "running" || job.status === "paused");
}
