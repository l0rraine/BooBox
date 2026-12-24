import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, CheckCircle2, Database, Loader2, RefreshCw } from "lucide-react";

type SchemaStatus = {
  appVersion: number;
  dbVersion: number;
  newerThanApp: boolean;
  migrationPending: boolean;
  pendingSteps: string[];
};

type MigrationProgress = {
  running: boolean;
  finished: boolean;
  fromVersion: number;
  toVersion: number;
  stepFrom: number;
  stepName: string;
  done: number;
  total: number;
  error: string | null;
};

type MigrationReport = {
  fromVersion: number;
  toVersion: number;
  steps: string[];
};

type Phase = "checking" | "migrating" | "done" | "failed" | "blocked" | "ready";

/**
 * 数据结构闸门。
 *
 * - 库比程序旧：全屏锁定，说明结构已更改，自动逐级迁移并显示进度，完成后提示用户。
 * - 库比程序新：不拦截启动，自动跳设置页提示更新；备份导入由后端拦截。
 * - 结构一致：什么都不做。
 *
 * `onSettled` 在闸门放行（结构一致 / 迁移完成 / 仅提示更新）时调用一次。
 * 调用方必须等它放行后再挂载业务界面：迁移期间数据库连接被整段占用，
 * 此时任何同步命令都会卡住主线程，窗口会直接假死。
 */
export function SchemaGate({ onSettled }: { onSettled?: () => void }) {
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>("checking");
  const [status, setStatus] = useState<SchemaStatus | null>(null);
  const [progress, setProgress] = useState<MigrationProgress | null>(null);
  const [report, setReport] = useState<MigrationReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const startedRef = useRef(false);
  const settledRef = useRef(false);

  const settle = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    onSettled?.();
  };

  const check = async () => {
    try {
      const next = await invoke<SchemaStatus>("schema_status");
      setStatus(next);
      if (next.newerThanApp) {
        setPhase("blocked");
        navigate("/settings", { replace: true });
        settle();
        return;
      }
      if (next.migrationPending) {
        setPhase("migrating");
        return;
      }
      setPhase("ready");
      settle();
    } catch (e) {
      setError(String(e));
      setPhase("failed");
    }
  };

  useEffect(() => {
    void check();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 迁移期间轮询进度。迁移本身在后台线程跑，这里只负责把进度画出来。
  useEffect(() => {
    if (phase !== "migrating") return;
    const timer = window.setInterval(() => {
      void invoke<MigrationProgress>("migration_progress")
        .then(setProgress)
        .catch(() => {});
    }, 200);
    return () => window.clearInterval(timer);
  }, [phase]);

  useEffect(() => {
    if (phase !== "migrating" || startedRef.current) return;
    startedRef.current = true;
    void invoke<MigrationReport>("start_schema_migration")
      .then((result) => {
        setReport(result);
        setPhase("done");
      })
      .catch((e) => {
        setError(String(e));
        setPhase("failed");
      });
  }, [phase]);

  const retry = () => {
    startedRef.current = false;
    setError(null);
    setProgress(null);
    setPhase("checking");
    void check();
  };

  const finish = () => {
    // 迁移前界面是锁定的，业务界面尚未挂载，所以这里只需要放行；
    // 书架与设置由 App 在放行后统一重载，不会读到迁移前的旧结构。
    setPhase("ready");
    settle();
  };

  if (phase === "ready" || phase === "checking") return null;

  if (phase === "blocked") {
    return (
      <div className="pointer-events-none fixed inset-x-0 top-0 z-[100] flex justify-center p-3">
        <div className="glass pointer-events-auto flex w-full max-w-2xl items-start gap-3 rounded-2xl border border-[rgb(var(--ux-danger-rgb)_/_0.35)] p-4">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ux-danger)]" />
          <div className="min-w-0 text-sm">
            <p className="font-medium text-[var(--ux-ink)]">数据库由更新版本的栖页写入</p>
            <p className="mt-1 text-[var(--ux-ink-2)]">
              当前程序支持结构版本 {status?.appVersion}，数据库是版本 {status?.dbVersion}。
              请先更新程序；在更新前，导入备份已被停用，以免写坏数据。
            </p>
          </div>
        </div>
      </div>
    );
  }

  const total = progress?.total ?? 0;
  const done = progress?.done ?? 0;
  const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : null;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--ux-bg)] p-6">
      <div className="glass w-full max-w-lg rounded-3xl p-6">
        <div className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-2xl bg-[rgb(var(--ux-accent-rgb)_/_0.15)] text-[var(--ux-accent)]">
          {phase === "done" ? (
            <CheckCircle2 className="h-5 w-5" />
          ) : phase === "failed" ? (
            <AlertTriangle className="h-5 w-5 text-[var(--ux-danger)]" />
          ) : (
            <Database className="h-5 w-5" />
          )}
        </div>

        {phase === "migrating" && (
          <>
            <h1 className="text-center text-base font-semibold text-[var(--ux-ink)]">
              数据结构已更改，正在迁移
            </h1>
            <p className="mt-2 text-center text-sm text-[var(--ux-ink-2)]">
              这次更新改了本地数据库的结构，必须先迁移才能使用。
              迁移只新建表并搬运数据，不会删除或覆盖你的旧数据。
            </p>
            <div className="mt-5">
              <div className="flex items-center justify-between text-xs text-[var(--ux-ink-2)]">
                <span className="truncate">
                  {progress?.stepName || "准备中"}
                </span>
                <span className="shrink-0 tabular-nums">
                  {percent === null ? "" : `${percent}%`}
                </span>
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--ux-surface-2)]">
                <div
                  className="h-full rounded-full bg-[var(--ux-accent)] transition-[width] duration-150"
                  style={{ width: `${percent ?? 8}%` }}
                />
              </div>
              <p className="mt-2 text-center text-xs text-[var(--ux-ink-3)]">
                结构版本 {status?.dbVersion} → {status?.appVersion}
                {total > 0 ? ` · ${done} / ${total}` : ""}
              </p>
            </div>
            <div className="mt-5 flex items-center justify-center gap-2 text-xs text-[var(--ux-ink-2)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              迁移期间请不要关闭程序
            </div>
          </>
        )}

        {phase === "done" && (
          <>
            <h1 className="text-center text-base font-semibold text-[var(--ux-ink)]">
              数据结构已更改
            </h1>
            <p className="mt-2 text-center text-sm text-[var(--ux-ink-2)]">
              迁移完成，书籍、书源、设置和阅读进度都在。
            </p>
            <ul className="mt-4 space-y-1.5 rounded-2xl bg-[var(--ux-surface-2)] p-3 text-xs text-[var(--ux-ink-2)]">
              {(report?.steps ?? []).map((step) => (
                <li key={step} className="flex items-start gap-2">
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ux-accent)]" />
                  <span>{step}</span>
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={finish}
              className="mt-5 w-full rounded-xl bg-[var(--ux-accent)] px-4 py-2.5 text-sm font-medium text-white"
            >
              继续使用
            </button>
          </>
        )}

        {phase === "failed" && (
          <>
            <h1 className="text-center text-base font-semibold text-[var(--ux-ink)]">
              数据结构迁移失败
            </h1>
            <p className="mt-2 text-center text-sm text-[var(--ux-ink-2)]">
              迁移停在当前步骤，数据库没有被写坏，可以重试。
            </p>
            <p className="mt-3 break-words rounded-xl bg-[var(--ux-surface-2)] p-3 text-left font-mono text-xs text-[var(--ux-ink-2)]">
              {error}
            </p>
            <button
              type="button"
              onClick={retry}
              className="mt-5 inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--ux-accent)] px-4 py-2.5 text-sm font-medium text-white"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重试迁移
            </button>
          </>
        )}
      </div>
    </div>
  );
}
