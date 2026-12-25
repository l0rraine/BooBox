import { isAndroid, onWifiConnected, setBackAtRoot } from "@/lib/android";
import { resetBackgroundActivity } from "@/lib/backgroundActivity";
import { fallbackBackPath, runBackInterceptors } from "@/lib/backNavigation";
import { invoke } from "@tauri-apps/api/core";
import { useReleaseCheck } from "@/components/AppUpdate";
import { BackgroundTaskCenter } from "@/components/BackgroundTaskCenter";
import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import {
  HashRouter, useLocation, matchPath,
  Navigate,
  Outlet,
  Route,
  Routes,
  useNavigate,
} from "react-router-dom";
import { AlertTriangle, RotateCw } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { notify, syncWithCloud } from "@/lib/cloudSync";
import type { MergeReport } from "@/lib/types";
import { SchemaGate } from "@/components/SchemaGate";
import { ToastViewport } from "@/components/Toast";
import { BookshelfPage } from "@/pages/Bookshelf";
import { SearchPage } from "@/pages/Search";
import { BookDetailPage } from "@/pages/BookDetail";
import { ReaderPage } from "@/pages/Reader";
import { SourcesPage } from "@/pages/Sources";
import { SourceDetailPage } from "@/pages/SourceDetail";
import { SettingsPage } from "@/pages/Settings";
import { setupSystemThemeListener, useAppStore } from "@/store/app";

function ShellLayout() {
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

/**
 * Android 返回手势：有站内历史就一路返回，没有历史时按层级返回；
 * 只有回到书架首页才关闭原生回调，把返回手势交给系统。
 */
function AndroidBackBridge() {
  const location = useLocation();
  const navigate = useNavigate();
  const pathname = useRef(location.pathname);
  pathname.current = location.pathname;

  useEffect(() => {
    if (!isAndroid()) return;
    setBackAtRoot(location.pathname === "/");
  }, [location.pathname]);

  useEffect(() => {
    if (!isAndroid()) return;
    const w = window as Window & { __BBAndroidBack?: () => boolean };
    const handleBack = () => {
      if (runBackInterceptors()) return true;
      const current = pathname.current;
      if (current === "/") return false;
      const historyIndex = Number(window.history.state?.idx ?? 0);
      if (historyIndex > 0) navigate(-1);
      else navigate(fallbackBackPath(current), { replace: true });
      return true;
    };
    w.__BBAndroidBack = handleBack;
    return () => {
      if (w.__BBAndroidBack === handleBack) delete w.__BBAndroidBack;
    };
  }, [navigate]);

  return null;
}

function NotFound() {
  const navigate = useNavigate();
  return (
    <div className="glass mx-auto mt-16 max-w-md rounded-3xl p-8 text-center">
      <p className="text-lg font-semibold text-[var(--ux-ink)]">页面不存在</p>
      <p className="mt-2 text-sm text-[var(--ux-ink-2)]">你访问的地址没有对应的页面。</p>
      <button
        type="button"
        onClick={() => navigate("/", { replace: true })}
        className="mt-5 rounded-xl bg-[var(--ux-accent)] px-4 py-2 text-sm font-medium text-white"
      >
        返回书架
      </button>
    </div>
  );
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("BooBox UI error:", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-full min-h-[100dvh] items-center justify-center p-6">
          <div className="glass w-full max-w-lg rounded-3xl p-6 text-center">
            <div className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-2xl bg-[rgb(var(--ux-danger-rgb)_/_0.15)] text-[var(--ux-danger)]">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <h1 className="text-base font-semibold text-[var(--ux-ink)]">界面出现异常</h1>
            <p className="mt-2 break-words rounded-xl bg-[var(--ux-surface-2)] p-3 text-left font-mono text-xs text-[var(--ux-ink-2)]">
              {this.state.error.message}
            </p>
            <div className="mt-5 flex justify-center gap-2">
              <button
                type="button"
                onClick={() => this.setState({ error: null })}
                className="rounded-xl border border-[var(--ux-line)] px-4 py-2 text-sm text-[var(--ux-ink)]"
              >
                重试渲染
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--ux-accent)] px-4 py-2 text-sm font-medium text-white"
              >
                <RotateCw className="h-3.5 w-3.5" />
                重新加载
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// 只保留正在朗读的书及当前阅读的书。按路径复用，跨页时不销毁音频队列。
function ReadingSessions() {
  const location = useLocation();
  const [owner, setOwner] = useState<typeof location | null>(null);
  const reading = matchPath("/read/:bookId", location.pathname);
  const sessions = owner ? [owner] : [];
  if (reading && location.pathname !== owner?.pathname) sessions.push(location);
  return sessions.map(session => {
    const visible = session.pathname === location.pathname;
    return <div key={session.pathname} className={visible ? "h-full" : "invisible opacity-0 pointer-events-none fixed inset-0"} aria-hidden={!visible}>
      <Routes location={session}>
        <Route path="/read/:bookId" element={<ReaderPage visible={visible} entry={visible ? location : session}
          onPlayback={active => setOwner(current => active ? session : current?.pathname === session.pathname ? null : current)} />} />
      </Routes>
    </div>;
  });
}

export default function App() {
  useReleaseCheck();
  // 结构迁移已在启动时（窗口显示前）由后端同步做完，成功无提示；
  // 闸门只负责「库比程序新」的提示条和迁移失败的 toast，不阻塞业务界面。
  const [schemaSettled, setSchemaSettled] = useState(false);
  useEffect(() => {
    // 页面重新加载时清掉上一次 WebView 留下的保活登记（旧的任务已无法继续）。
    resetBackgroundActivity();
  }, []);
  useEffect(() => {
    // 本地备份每 5 分钟查一次：后端只看「数据有没有变」，没变就什么都不做。
    // 切到后台时也查一次，尽量把最后一次改动落盘。Android 上从最近任务划掉卡片
    // 系统直接 SIGKILL，没有时机可挂，最坏丢 5 分钟。
    const tick = () => {
      const settings = useAppStore.getState().settings;
      if (!settings.localAutoBackup) return;
      void invoke<{ backedUp: boolean; lastBackupAt: number }>("backup_tick", {
        tzOffsetMinutes: new Date().getTimezoneOffset(),
      }).catch((e) => console.warn("自动备份失败", e));
    };
    const onHidden = () => {
      if (document.hidden) tick();
    };
    const timer = window.setInterval(tick, 5 * 60 * 1000);
    document.addEventListener("visibilitychange", onHidden);
    // 连上 WiFi：本地那份照常兜底，有变更就顺手传云端。
    // 推送前后端会先拉取合并；云端较新时把结果带回来，提示用户并刷新界面。
    const offWifi = onWifiConnected(() => {
      const settings = useAppStore.getState().settings;
      if (!settings.webdavAutoBackup || !settings.webdavUrl?.trim()) return;
      void invoke<{ report: MergeReport | null }>("backup_on_wifi", {
        tzOffsetMinutes: new Date().getTimezoneOffset(),
      })
        .then((result) => {
          if (!result.report) return;
          notify(result.report);
          void useAppStore.getState().refreshAll();
        })
        .catch((e) => console.warn("WiFi 云端备份失败", e));
    });
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onHidden);
      offWifi();
    };
  }, []);
  const refreshAll = useAppStore((s) => s.refreshAll);
  // 云端同步：启动同步一次，之后从后台回前台时再同步（后端判 6 小时间隔）。
  // 不询问用户——云端增就增、删就删、进度变了就覆盖。
  useEffect(() => {
    if (!schemaSettled) return;
    let cancelled = false;
    const sync = () => {
      const settings = useAppStore.getState().settings;
      if (!settings.webdavUrl?.trim()) return;
      void syncWithCloud(false)
        .then((changed) => {
          if (!cancelled && changed) void refreshAll();
        })
        .catch((e) => console.warn("云端同步失败", e));
    };
    sync();
    const onVisible = () => {
      if (!document.hidden) sync();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [schemaSettled, refreshAll]);

  useEffect(() => {
    if (!schemaSettled) return;
    void refreshAll();
    const cleanup = setupSystemThemeListener();
    return cleanup;
  }, [schemaSettled, refreshAll]);

  return (
    <AppErrorBoundary>
      <HashRouter>
        <SchemaGate onSettled={() => setSchemaSettled(true)} />
        {schemaSettled && (
          <>
            <AndroidBackBridge />
            <ReadingSessions />
            <Routes>
              <Route path="/read/:bookId" element={<></>} />
              <Route element={<ShellLayout />}>
                <Route path="/" element={<BookshelfPage />} />
                <Route path="/search" element={<SearchPage />} />
                <Route path="/book/:id" element={<BookDetailPage />} />
                <Route path="/preview" element={<BookDetailPage preview />} />
                <Route path="/sources" element={<SourcesPage />} />
                <Route path="/sources/:id" element={<SourceDetailPage />} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="/settings/:section" element={<SettingsPage />} />
                <Route path="*" element={<NotFound />} />
              </Route>
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
            <BackgroundTaskCenter />
          </>
        )}
      </HashRouter>
      <ToastViewport />
    </AppErrorBoundary>
  );
}
