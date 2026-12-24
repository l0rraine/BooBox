import { isAndroid, setBackAtRoot } from "@/lib/android";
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
  // 数据结构闸门放行前不挂载业务界面：迁移期间数据库连接被整段占用，
  // 任何同步命令撞上锁都会卡住主线程，窗口会假死、进度条也刷不出来。
  const [schemaSettled, setSchemaSettled] = useState(false);
  useEffect(() => {
    // 页面重新加载时清掉上一次 WebView 留下的保活登记（旧的任务已无法继续）。
    resetBackgroundActivity();
  }, []);
  useEffect(() => {
    const onHidden = () => {
      if (!document.hidden) return;
      const settings = useAppStore.getState().settings;
      const remote = Boolean(settings.webdavAutoBackup && settings.webdavUrl.trim());
      if (!settings.localAutoBackup && !remote) return;
      void invoke<{ lastBackupAt: number; lastAutoBackupAt: number }>("backup_on_hide")
        .then((result) => {
          const store = useAppStore.getState();
          store.updateSettingsLocal({
            lastBackupAt: Math.max(store.settings.lastBackupAt ?? 0, result.lastBackupAt ?? 0),
            lastAutoBackupAt: Math.max(store.settings.lastAutoBackupAt ?? 0, result.lastAutoBackupAt ?? 0),
          });
        })
        .catch((e) => console.warn("自动备份失败", e));
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => document.removeEventListener("visibilitychange", onHidden);
  }, []);
  const refreshAll = useAppStore((s) => s.refreshAll);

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
