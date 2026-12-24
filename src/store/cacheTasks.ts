import { create } from "zustand";
import { api } from "@/lib/api";
import { setBackgroundActivity, updateBackgroundActivity } from "@/lib/backgroundActivity";
import type { CacheJob } from "@/lib/types";
import { useAppStore } from "./app";
import { toast } from "./toast";

const CACHE_OWNER = "cache-jobs";

export const useCacheTasks = create<{ jobs: Record<string, CacheJob> }>(() => ({ jobs: {} }));

/** 上一次看到的每本书任务状态，用来判断「刚结束」并只汇报一次。 */
const lastStatus = new Map<string, string>();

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

/**
 * 任务结束汇报：动作条默认隐藏，用户不会盯着进度条，所以结束时必须给一句话结果。
 * 只在「运行中/已暂停 → 终态」时触发一次，事件和命令返回值重复到达也不会重复弹。
 */
function reportIfFinished(job: CacheJob, previous: string | undefined): void {
  const wasActive = previous === "running" || previous === "paused";
  if (!wasActive || job.status === "running" || job.status === "paused") return;
  const name = useAppStore.getState().books.find((item) => item.id === job.bookId)?.name || "书籍";
  if (job.status === "done") {
    toast.success(
      `《${name}》缓存完成`,
      job.failed > 0 ? `处理 ${job.total} 章 · ${job.failed} 章失败` : `${job.total} 章全部就绪`,
    );
    return;
  }
  if (job.status === "cancelled") {
    toast.info(`《${name}》缓存已取消`, `已处理 ${job.done}/${job.total} 章`);
    return;
  }
  if (job.lastError) toast.error(`《${name}》缓存中断`, job.lastError);
}

/** 由缓存事件或开始/暂停/继续/取消命令的返回值更新全局状态。 */
export function observeCacheJob(job: CacheJob): void {
  const previous = lastStatus.get(job.bookId) ?? useCacheTasks.getState().jobs[job.bookId]?.status;
  lastStatus.set(job.bookId, job.status);
  useCacheTasks.setState((state) => ({ jobs: { ...state.jobs, [job.bookId]: job } }));
  syncCacheActivity();
  reportIfFinished(job, previous);
}

export async function syncCacheJobs(): Promise<void> {
  try {
    const jobs = await api.listCacheJobs();
    for (const job of jobs) lastStatus.set(job.bookId, job.status);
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
