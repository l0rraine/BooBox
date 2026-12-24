import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ChevronDown, ChevronUp, HardDriveDownload, Loader2, Pause, Play, RefreshCw, Search, Square, X } from "lucide-react";
import { cleanError, cn } from "@/lib/utils";
import type { CacheJob } from "@/lib/types";
import { useAppStore } from "@/store/app";
import {
  cancelAllBackgroundTasks,
  cancelBackgroundTask,
  hideBackgroundTaskPanel,
  isActiveBackgroundTask,
  useBackgroundTasks,
} from "@/store/backgroundTasks";
import {
  cancelCacheJob,
  isActiveCacheJob,
  observeCacheJob,
  pauseCacheJob,
  resumeCacheJob,
  syncCacheJobs,
  useCacheTasks,
} from "@/store/cacheTasks";
import { cancelSearch, useSearchSession } from "@/store/search";
import { toast } from "@/store/toast";

interface ActiveEntry {
  id: string;
  kind: "queue" | "cache" | "search";
  title: string;
  detail: string;
  done: number;
  total: number;
  status: string;
  stopping: boolean;
  stop(): void;
  /** 缓存任务可暂停/继续；其余类型没有这个动作。 */
  toggle?(): void;
  paused?: boolean;
}

/**
 * 全局任务中心。任务本体不依赖任何页面，所以关闭操作弹层、切换页面、锁屏后
 * 仍可在这里看到进度并手动停止。Android 的常驻通知使用同一组状态。
 */
export function BackgroundTaskCenter() {
  const tasks = useBackgroundTasks((state) => state.tasks);
  const panelVisible = useBackgroundTasks((state) => state.panelVisible);
  const cacheJobs = useCacheTasks((state) => state.jobs);
  const books = useAppStore((state) => state.books);
  const searchLoading = useSearchSession((state) => state.loading);
  const searchRetrying = useSearchSession((state) => state.retrying);
  const searchKeyword = useSearchSession((state) => state.lastQuery || state.keyword);
  const searchCompleted = useSearchSession((state) => state.completed);
  const searchTotal = useSearchSession((state) => state.total);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void syncCacheJobs();
    void listen<CacheJob>("cache-progress", (event) => {
      if (!disposed) observeCacheJob(event.payload);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const queueEntries: ActiveEntry[] = tasks
    .filter(isActiveBackgroundTask)
    .map((task) => ({
      id: task.id,
      kind: "queue",
      title: task.title,
      detail: task.detail || "正在后台处理",
      done: task.done,
      total: task.total,
      status: task.status === "queued" ? "排队中" : task.status === "stopping" ? "正在停止" : "进行中",
      stopping: task.status === "stopping",
      stop: () => cancelBackgroundTask(task.id),
    }));

  const cacheEntries: ActiveEntry[] = Object.values(cacheJobs)
    .filter(isActiveCacheJob)
    .map((job) => {
      const name = books.find((book) => book.id === job.bookId)?.name || "书籍";
      const paused = job.status === "paused";
      return {
        id: `cache:${job.bookId}`,
        kind: "cache",
        title: paused ? `已暂停缓存《${name}》` : `正在缓存《${name}》`,
        detail: `已处理 ${job.done}/${job.total} 章${job.waitReason === "reading" ? " · 阅读中让路" : job.waitReason === "cooldown" ? " · 站点冷却中" : job.waitReason === "batch" ? " · 批次休息中" : ""}`,
        done: job.done,
        total: job.total,
        status: paused ? "已暂停" : "缓存中",
        stopping: false,
        paused,
        stop: () => {
          void cancelCacheJob(job.bookId).catch((error) => toast.error("停止缓存失败", cleanError(error)));
        },
        toggle: () => {
          const action = paused ? resumeCacheJob : pauseCacheJob;
          void action(job.bookId).catch((error) => toast.error(paused ? "继续缓存失败" : "暂停缓存失败", cleanError(error)));
        },
      };
    });

  const searchEntry: ActiveEntry | null = searchLoading || searchRetrying
    ? {
        id: "active-search",
        kind: "search",
        title: searchLoading ? `搜索《${searchKeyword}》` : `重试搜索：${searchRetrying}`,
        detail: searchLoading ? "正在搜索全部书源" : `正在检索《${searchKeyword}》`,
        done: searchCompleted,
        total: searchLoading ? searchTotal : 1,
        status: searchLoading ? "搜索中" : "重试中",
        stopping: false,
        stop: cancelSearch,
      }
    : null;

  const allEntries = [...queueEntries, ...(searchEntry ? [searchEntry] : []), ...cacheEntries];
  // 队列与缓存都有发起按钮可以再点开，默认隐藏；搜索没有按钮，用户在等结果时照旧常显。
  const hasButtonTask = queueEntries.length > 0 || cacheEntries.length > 0;
  // 这两类任务一结束就收起动作条，保证下一次任务重新从隐藏开始。
  useEffect(() => {
    if (!hasButtonTask && panelVisible) hideBackgroundTaskPanel();
  }, [hasButtonTask, panelVisible]);
  const active = hasButtonTask && !panelVisible
    ? (searchEntry ? [searchEntry] : [])
    : allEntries;
  if (active.length === 0) return null;
  const current = active.find((entry) => entry.status === "进行中" || entry.status === "缓存中")
    ?? active.find((entry) => entry.stopping) ?? active[0];
  const percent = current.total > 0 ? Math.max(0, Math.min(100, Math.round((current.done / current.total) * 100))) : 0;

  return (
    <div className="pointer-events-none fixed inset-x-3 bottom-[calc(86px+env(safe-area-inset-bottom))] z-50 md:inset-x-auto md:right-5 md:bottom-5 md:w-[380px]">
      <section
        aria-label="后台任务队列"
        className="pointer-events-auto overflow-hidden rounded-[20px] border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-rgb)/0.97)] shadow-[var(--ux-shadow-float)] backdrop-blur-md"
      >
        <div className="flex items-center gap-2.5 px-3.5 py-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[12px] bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
            {current.kind === "queue"
              ? <Loader2 className="h-4 w-4 animate-spin" />
              : current.kind === "search"
                ? <Search className="h-4 w-4" />
                : current.paused
                  ? <HardDriveDownload className="h-4 w-4" />
                  : <Loader2 className="h-4 w-4 animate-spin" />}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12.5px] font-semibold text-[var(--ux-ink)]">{current.title}</p>
            <p className="mt-0.5 truncate text-[11px] text-[var(--ux-ink-3)]">
              {current.stopping ? current.status : current.detail}
              {current.total > 0 ? ` · ${current.done}/${current.total}` : ""}
            </p>
            {current.total > 0 && (
              <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--ux-surface-2)]">
                <div className="h-full rounded-full bg-[var(--ux-accent)] transition-[width]" style={{ width: `${percent}%` }} />
              </div>
            )}
          </div>
          {current.toggle && (
            <button
              type="button"
              aria-label={current.paused ? "继续当前任务" : "暂停当前任务"}
              title={current.paused ? "继续" : "暂停"}
              onClick={current.toggle}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--ux-ink-2)] transition-colors hover:bg-[var(--ux-surface-2)]"
            >
              {current.paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
            </button>
          )}
          <button
            type="button"
            aria-label="停止当前任务"
            title="停止当前任务"
            disabled={current.stopping}
            onClick={current.stop}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--ux-danger)] transition-colors hover:bg-[var(--ux-surface-2)] disabled:opacity-40"
          >
            <Square className="h-4 w-4 fill-current" />
          </button>
          {hasButtonTask && panelVisible && (
            <button
              type="button"
              aria-label="收起后台任务条"
              title="收起（再点一次发起任务的按钮可重新打开）"
              onClick={() => {
                setExpanded(false);
                hideBackgroundTaskPanel();
              }}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--ux-ink-3)] transition-colors hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]"
            >
              <X className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            aria-label="展开后台任务队列"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--ux-ink-2)] transition-colors hover:bg-[var(--ux-surface-2)]"
          >
            {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
          </button>
        </div>
        {expanded && (
          <div className="border-t border-[var(--ux-line)] px-3.5 py-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <p className="text-[11px] font-medium text-[var(--ux-ink-3)]">后台任务 · {active.length}</p>
              <button
                type="button"
                aria-label="停止全部后台任务"
                onClick={() => {
                  cancelAllBackgroundTasks();
                  if (searchLoading || searchRetrying) cancelSearch();
                  for (const entry of cacheEntries) entry.stop();
                }}
                className="text-[11px] font-medium text-[var(--ux-danger)]"
              >
                全部停止
              </button>
            </div>
            <div className="flex flex-col gap-1">
              {active.map((entry) => (
                <div key={entry.id} className="flex items-center gap-2 rounded-[12px] bg-[var(--ux-surface-2)] px-2.5 py-2">
                  {entry.kind === "queue"
                    ? <RefreshCw className={cn("h-3.5 w-3.5 shrink-0 text-[var(--ux-accent)]", !entry.stopping && "animate-spin")} />
                    : entry.kind === "search"
                      ? <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ux-accent)]" />
                      : entry.paused
                        ? <HardDriveDownload className="h-3.5 w-3.5 shrink-0 text-[var(--ux-accent)]" />
                        : <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--ux-accent)]" />}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[11.5px] font-medium text-[var(--ux-ink)]">{entry.title}</p>
                    <p className="truncate text-[10.5px] text-[var(--ux-ink-3)]">
                      {entry.status}{entry.total > 0 ? ` · ${entry.done}/${entry.total}` : ""}
                    </p>
                  </div>
                  {entry.toggle && (
                    <button
                      type="button"
                      aria-label={(entry.paused ? "继续 " : "暂停 ") + entry.title}
                      onClick={entry.toggle}
                      className="shrink-0 rounded-full px-2 py-1 text-[10.5px] font-medium text-[var(--ux-ink-2)]"
                    >
                      {entry.paused ? "继续" : "暂停"}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={"停止 " + entry.title}
                    disabled={entry.stopping}
                    onClick={entry.stop}
                    className="shrink-0 rounded-full px-2 py-1 text-[10.5px] font-medium text-[var(--ux-danger)] disabled:opacity-40"
                  >
                    {entry.stopping ? "停止中" : "停止"}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
