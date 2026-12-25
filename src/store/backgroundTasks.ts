import { create } from "zustand";
import { cleanError } from "@/lib/utils";
import { setBackgroundActivity, updateBackgroundActivity } from "../lib/backgroundActivity";
import { toast } from "./toast";

export type BackgroundTaskKind = "source-test" | "catalog" | "search" | "other";
export type BackgroundTaskStatus = "queued" | "running" | "stopping" | "done" | "failed" | "cancelled";
/** inline：由发起按钮锚定的 tip 展示，切页自动收起；floating：底部动作条。 */
export type BackgroundTaskPresentation = "inline" | "floating";

export interface BackgroundTask {
  id: string;
  key: string;
  kind: BackgroundTaskKind;
  presentation: BackgroundTaskPresentation;
  title: string;
  detail: string;
  done: number;
  total: number;
  status: BackgroundTaskStatus;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface BackgroundTaskContext {
  readonly cancelled: boolean;
  progress(done: number, total?: number, detail?: string): void;
  onCancel(listener: () => void): () => void;
}

export interface EnqueueBackgroundTask<T> {
  kind: BackgroundTaskKind;
  title: string;
  /** 同一个 key 处于排队或运行时不会重复入队。 */
  key?: string;
  /** 默认 floating；批量更新/检测书源这类后台任务用 inline。 */
  presentation?: BackgroundTaskPresentation;
  detail?: string;
  total?: number;
  run(context: BackgroundTaskContext): Promise<T>;
  /** 主动通知原生后端停止当前任务，例如取消 Rust 侧的循环。 */
  cancel?(): void | Promise<void>;
}

export interface BackgroundTaskHandle<T> {
  id: string;
  /** 完成时得到 run 的返回值；失败或取消时得到 undefined（错误/取消已有统一提示）。 */
  done: Promise<T | undefined>;
}

export const useBackgroundTasks = create<{ tasks: BackgroundTask[]; panelVisible: boolean }>(() => ({
  tasks: [],
  // 动作条默认隐藏：任务在后台跑，用户不主动点开就不该被一条浮条挡住内容。
  panelVisible: false,
}));

/** 再次点击发起队列任务的按钮时显示动作条。 */
export function showBackgroundTaskPanel(): void {
  useBackgroundTasks.setState({ panelVisible: true });
}

export function hideBackgroundTaskPanel(): void {
  useBackgroundTasks.setState({ panelVisible: false });
}

/**
 * 动作条默认隐藏，所以任何任务进入后台时都必须告诉用户怎么把进度找回来。
 * 队列任务与缓存任务共用这条提示。
 */
export function notifyBackgroundTaskStarted(title = "任务已在后台开始"): void {
  toast.info(title, "再点一次刚才的按钮即可查看进度");
}

const QUEUE_OWNER = "task-queue";
let nextId = 0;
let running: Runner | null = null;
let pending: Runner[] = [];

interface Control {
  cancelled: boolean;
  listeners: Set<() => void>;
  cancel(): void;
}

interface Runner {
  id: string;
  key: string;
  kind: BackgroundTaskKind;
  presentation: BackgroundTaskPresentation;
  title: string;
  detail: string;
  total: number;
  control: Control;
  run: (context: BackgroundTaskContext) => Promise<unknown>;
  cancel?: () => void | Promise<void>;
  resolve: (value: unknown) => void;
}

function patchTask(id: string, patch: Partial<BackgroundTask>): void {
  useBackgroundTasks.setState((state) => ({
    tasks: state.tasks.map((task) => (task.id === id ? { ...task, ...patch } : task)),
  }));
}

function snapshot(runner: Runner): BackgroundTask | undefined {
  return useBackgroundTasks.getState().tasks.find((task) => task.id === runner.id);
}

function publishStatus(runner: Runner): void {
  const task = snapshot(runner);
  if (!task || task.status === "done" || task.status === "failed" || task.status === "cancelled") return;
  updateBackgroundActivity(QUEUE_OWNER, {
    title: task.title,
    detail: task.detail,
    done: task.done,
    total: task.total,
  });
}

function syncQueueActivity(): void {
  setBackgroundActivity(QUEUE_OWNER, Boolean(running) || pending.length > 0);
}

function makeControl(): Control {
  const listeners = new Set<() => void>();
  return {
    cancelled: false,
    listeners,
    cancel() {
      if (this.cancelled) return;
      this.cancelled = true;
      for (const listener of [...listeners]) {
        try { listener(); } catch { /* A listener must not break queue cancellation. */ }
      }
    },
  };
}

function finish(runner: Runner, status: "done" | "failed" | "cancelled", error?: string): void {
  patchTask(runner.id, {
    status,
    error,
    finishedAt: Date.now(),
  });
  if (status === "cancelled") toast.info("已停止后台任务", runner.title);
}

async function pump(): Promise<void> {
  if (running || pending.length === 0) {
    syncQueueActivity();
    return;
  }
  const runner = pending.shift()!;
  running = runner;
  patchTask(runner.id, { status: "running", startedAt: Date.now(), detail: runner.detail });
  publishStatus(runner);
  try {
    const value = await runner.run({
      get cancelled() { return runner.control.cancelled; },
      progress(done, total, detail) {
        if (runner.control.cancelled) return;
        const current = snapshot(runner);
        if (!current) return;
        const safeDone = Math.max(0, Math.trunc(done));
        const nextTotal = total != null && total > 0 ? Math.trunc(total) : current.total;
        patchTask(runner.id, {
          done: nextTotal > 0 ? Math.min(safeDone, nextTotal) : safeDone,
          ...(total != null && total > 0 ? { total: Math.trunc(total) } : {}),
          ...(detail !== undefined ? { detail } : {}),
        });
        publishStatus(runner);
      },
      onCancel(listener) {
        runner.control.listeners.add(listener);
        return () => runner.control.listeners.delete(listener);
      },
    });
    if (runner.control.cancelled) {
      finish(runner, "cancelled");
      runner.resolve(undefined);
    } else {
      finish(runner, "done");
      runner.resolve(value);
    }
  } catch (error) {
    if (runner.control.cancelled) {
      finish(runner, "cancelled");
      runner.resolve(undefined);
    } else {
      const message = cleanError(error);
      finish(runner, "failed", message);
      toast.error("后台任务失败", `${runner.title}：${message}`);
      runner.resolve(undefined);
    }
  } finally {
    if (running === runner) running = null;
    runner.control.listeners.clear();
    syncQueueActivity();
    if (pending.length > 0) void pump();
  }
}

/**
 * 把批量网络任务加入全局队列。队列中的任务依次执行，状态保存在全局 store 中，
 * 不依赖任何页面或弹层；页面卸载不会影响任务。
 */
export function enqueueBackgroundTask<T>(spec: EnqueueBackgroundTask<T>): BackgroundTaskHandle<T> | null {
  const key = spec.key ?? spec.title;
  if (useBackgroundTasks.getState().tasks.some(
    (task) => task.key === key && (task.status === "queued" || task.status === "running" || task.status === "stopping"),
  )) {
    return null;
  }
  const id = `background-task-${++nextId}`;
  const control = makeControl();
  let resolve!: (value: T | undefined) => void;
  const done = new Promise<T | undefined>((r) => { resolve = r; });
  const runner: Runner = {
    id,
    key,
    kind: spec.kind,
    presentation: spec.presentation ?? "floating",
    title: spec.title,
    detail: spec.detail ?? "",
    total: Math.max(0, Math.trunc(spec.total ?? 0)),
    control,
    run: spec.run,
    cancel: spec.cancel,
    resolve: (value) => resolve(value as T | undefined),
  };
  useBackgroundTasks.setState((state) => ({
    tasks: [...state.tasks, {
      id,
      key,
      kind: spec.kind,
      presentation: runner.presentation,
      title: spec.title,
      detail: spec.detail ?? "",
      done: 0,
      total: runner.total,
      status: "queued",
      createdAt: Date.now(),
    } satisfies BackgroundTask],
  }));
  pending.push(runner);
  syncQueueActivity();
  if (runner.presentation === "floating") notifyBackgroundTaskStarted();
  void pump();
  return { id, done };
}

export function cancelBackgroundTask(id: string): boolean {
  const queued = pending.find((runner) => runner.id === id);
  if (queued) {
    pending = pending.filter((runner) => runner !== queued);
    queued.control.cancel();
    finish(queued, "cancelled");
    queued.resolve(undefined);
    syncQueueActivity();
    return true;
  }
  if (!running || running.id !== id || running.control.cancelled) return false;
  running.control.cancel();
  patchTask(id, { status: "stopping" });
  publishStatus(running);
  try {
    void Promise.resolve(running.cancel?.()).catch((error) => {
      console.warn("取消后台任务失败", cleanError(error));
    });
  } catch (error) {
    console.warn("取消后台任务失败", cleanError(error));
  }
  return true;
}

export function cancelAllBackgroundTasks(): void {
  for (const task of useBackgroundTasks.getState().tasks) {
    if (task.status === "queued" || task.status === "running" || task.status === "stopping") {
      cancelBackgroundTask(task.id);
    }
  }
}

export function isActiveBackgroundTask(task: BackgroundTask | null | undefined): boolean {
  return !!task && (task.status === "queued" || task.status === "running" || task.status === "stopping");
}
