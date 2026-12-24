import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle } from "lucide-react";
import { toast } from "@/store/toast";

type SchemaStatus = {
  appVersion: number;
  dbVersion: number;
  newerThanApp: boolean;
  migrationPending: boolean;
  pendingSteps: string[];
};

export type MigrationOutcome = {
  attempted: boolean;
  ok: boolean;
  fromVersion: number;
  toVersion: number;
  steps: string[];
  backupPath: string | null;
  logPath: string | null;
  error: string | null;
  at: number;
};

/**
 * 数据结构闸门。
 *
 * 迁移在启动时（窗口显示前）由后端同步做完：先写完整快照，再迁移，**成功时完全无提示**。
 * 这里只负责两件不打断用户的事：
 *
 * - 库比程序新：顶部提示条 + 跳设置页（备份导入由后端拦截）。
 * - 启动迁移失败：一条 toast，告诉用户「已回滚、已备份」，详情去备份页看日志。
 *
 * `onSettled` 在检查完成后调用一次，调用方据此挂载业务界面。
 */
export function SchemaGate({ onSettled }: { onSettled?: () => void }) {
  const navigate = useNavigate();
  const [blocked, setBlocked] = useState<SchemaStatus | null>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    const settle = () => {
      if (settledRef.current) return;
      settledRef.current = true;
      onSettled?.();
    };
    void (async () => {
      try {
        const status = await invoke<SchemaStatus>("schema_status");
        if (status.newerThanApp) {
          setBlocked(status);
          navigate("/settings", { replace: true });
        }
      } catch {
        /* 读不到结构状态不该拦住用户，后端命令自己会报错。 */
      }
      try {
        const outcome = await invoke<MigrationOutcome | null>("migration_outcome");
        if (outcome?.attempted && !outcome.ok) {
          toast.error(
            "数据结构升级失败",
            outcome.backupPath
              ? "已自动回滚，数据没有损坏；升级前已为你备份了一份完整快照。详情见「设置 → 备份与恢复 → 迁移日志」。"
              : "已自动回滚，数据没有损坏。详情见「设置 → 备份与恢复 → 迁移日志」。",
          );
        }
      } catch {
        /* 同上。 */
      }
      settle();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!blocked) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-[100] flex justify-center p-3">
      <div className="glass pointer-events-auto flex w-full max-w-2xl items-start gap-3 rounded-2xl border border-[rgb(var(--ux-danger-rgb)_/_0.35)] p-4">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ux-danger)]" />
        <div className="min-w-0 text-sm">
          <p className="font-medium text-[var(--ux-ink)]">数据库由更新版本的栖页写入</p>
          <p className="mt-1 text-[var(--ux-ink-2)]">
            当前程序支持结构版本 {blocked.appVersion}，数据库是版本 {blocked.dbVersion}。
            请先更新程序；在更新前，导入备份已被停用，以免写坏数据。
          </p>
        </div>
      </div>
    </div>
  );
}
