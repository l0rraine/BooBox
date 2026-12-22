/**
 * 所有可能长时间运行、需要熄屏后继续的任务共用同一个 Android 保活服务。
 *
 * 每个任务类型持有自己的 owner；只有第一个 owner 出现时才启动前台服务，
 * 最后一个 owner 释放时才停止，避免批量任务在相邻两项之间停掉服务。
 */
import { setBackgroundTaskActive, updateBackgroundTaskStatus } from "@/lib/android";

export interface BackgroundActivityStatus {
  title: string;
  detail: string;
  done: number;
  total: number;
}

const owners = new Set<string>();
type StoredStatus = { status: BackgroundActivityStatus; at: number };
const statuses = new Map<string, StoredStatus>();
let active = false;
let statusSeq = 0;

function publishStatus(): void {
  if (!active) return;
  let latest: StoredStatus | null = null;
  for (const item of statuses.values()) {
    if (!latest || item.at > latest.at) latest = item;
  }
  if (!latest) return;
  const { title, detail, done, total } = latest.status;
  updateBackgroundTaskStatus(title, detail, done, total);
}

function syncNative(): void {
  const next = owners.size > 0;
  if (next === active) return;
  active = next;
  setBackgroundTaskActive(next);
  if (next) publishStatus();
}

export function setBackgroundActivity(owner: string, on: boolean): void {
  if (on) {
    if (owners.has(owner)) return;
    owners.add(owner);
  } else {
    if (!owners.delete(owner)) return;
    statuses.delete(owner);
  }
  syncNative();
  if (active) publishStatus();
}

/** 更新某个 owner 当前显示在常驻通知中的任务信息。 */
export function updateBackgroundActivity(owner: string, status: BackgroundActivityStatus): void {
  if (!owners.has(owner)) return;
  statuses.set(owner, { status, at: ++statusSeq });
  publishStatus();
}

/**
 * 应用界面重新加载后，JS 侧持有状态已丢失；此时必须主动收回上一次页面留下的
 * 原生保活服务。
 */
export function resetBackgroundActivity(): void {
  owners.clear();
  statuses.clear();
  active = false;
  setBackgroundTaskActive(false);
}
