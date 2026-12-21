import { useReleaseCheck } from "@/components/AppUpdate";
import { Component, useEffect, type ErrorInfo, type ReactNode } from "react";
import {
  HashRouter,
  Navigate,
  Outlet,
  Route,
  Routes,
  useNavigate,
} from "react-router-dom";
import { AlertTriangle, RotateCw } from "lucide-react";
import { AppShell } from "@/components/AppShell";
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

export default function App() {
  useReleaseCheck();
  const refreshAll = useAppStore((s) => s.refreshAll);

  useEffect(() => {
    void refreshAll();
    const cleanup = setupSystemThemeListener();
    return cleanup;
  }, [refreshAll]);

  return (
    <AppErrorBoundary>
      <HashRouter>
        <Routes>
          <Route path="/read/:bookId" element={<ReaderPage />} />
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
      </HashRouter>
      <ToastViewport />
    </AppErrorBoundary>
  );
}