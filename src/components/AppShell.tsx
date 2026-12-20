import { useEffect, useRef } from "react";
import { NavLink, useLocation } from "react-router-dom";
import { motion } from "motion/react";
import { BookOpen, Library, LibraryBig, Search, Settings2 } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { cn } from "@/lib/utils";
import { toast } from "@/store/toast";
import { useAppStore } from "@/store/app";
import type { GuardStatusEvent } from "@/lib/types";

const navItems = [
  {
    to: "/",
    label: "书架",
    icon: BookOpen,
    match: (p: string) => p === "/" || p.startsWith("/book/") || p.startsWith("/preview"),
  },
  { to: "/search", label: "搜索", icon: Search, match: (p: string) => p.startsWith("/search") },
  { to: "/sources", label: "书源", icon: Library, match: (p: string) => p.startsWith("/sources") },
  {
    to: "/settings",
    label: "设置",
    icon: Settings2,
    match: (p: string) => p.startsWith("/settings"),
  },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const scrollRef = useRef<HTMLElement | null>(null);
  const books = useAppStore((s) => s.books);
  const sources = useAppStore((s) => s.sources);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0, behavior: "auto" });
  }, [location.pathname]);

  // 详情类页面在移动端隐藏底部胶囊导航，避免遮挡操作区
  const p = location.pathname;
  const hideMobileNav =
    p.startsWith("/book/") ||
    p.startsWith("/preview") ||
    /^\/sources\/.+/.test(p) ||
    (p.startsWith("/settings") && p !== "/settings");

  // 站点守卫（登录窗口 / Cloudflare 验证窗口）状态提示
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<GuardStatusEvent>("guard-status", (event) => {
      const pl = event.payload;
      if (!pl) return;
      const label =
        pl.kind === "login" ? "登录" : pl.kind === "site" ? "站点验证" : "Cloudflare 验证";
      if (pl.phase === "opening") {
        toast.info(pl.kind === "login" ? "正在打开登录窗口" : `需要${label}`, pl.message);
      } else if (pl.phase === "waiting" || pl.phase === "auto-click") {
        toast.info(pl.kind === "login" ? "等待完成登录" : `${label}中`, pl.message);
      } else if (pl.phase === "passed") {
        toast.success(pl.kind === "login" ? "登录状态已保存" : `${label}通过`, pl.message);
      } else if (pl.phase === "failed") {
        toast.error(pl.kind === "login" ? "登录未完成" : `${label}未通过`, pl.message);
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // 非 Tauri 环境下忽略
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  return (
    <div className="relative h-full bg-[var(--ux-page)]">
      {/* ---------- 桌面端侧栏（Windows） ---------- */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-[236px] flex-col border-r border-[var(--ux-line)] bg-[var(--ux-surface)] px-4 py-7 md:flex">
        <div className="mb-9 flex items-center gap-3 px-2">
          <div className="grid h-10 w-10 place-items-center rounded-[14px] bg-[var(--ux-accent)] text-[var(--ux-on-accent)] shadow-[0_10px_24px_-10px_rgb(var(--ux-accent-rgb)/0.75)]">
            <LibraryBig className="h-[19px] w-[19px]" />
          </div>
          <div className="min-w-0">
            <p className="text-[16px] font-semibold leading-none tracking-tight text-[var(--ux-ink)]">
              BooBox
            </p>
            <p className="mt-1.5 text-[11px] leading-none text-[var(--ux-ink-3)]">书巢 · 安静地读</p>
          </div>
        </div>

        <nav className="flex flex-1 flex-col gap-1">
          {navItems.map((item) => {
            const active = item.match(p);
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                className={cn(
                  "relative flex items-center gap-3 rounded-[14px] px-3.5 py-2.5 text-sm font-medium transition-colors duration-200",
                  active
                    ? "text-[var(--ux-accent)]"
                    : "text-[var(--ux-ink-2)] hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]",
                )}
              >
                {active && (
                  <motion.span
                    layoutId="sidebar-active"
                    transition={{ type: "spring", stiffness: 420, damping: 34 }}
                    className="absolute inset-0 rounded-[14px] bg-[var(--ux-accent-soft)]"
                  />
                )}
                <Icon className="relative h-[18px] w-[18px]" />
                <span className="relative">{item.label}</span>
                {active && (
                  <span className="relative ml-auto h-1.5 w-1.5 rounded-full bg-[var(--ux-accent)]" />
                )}
              </NavLink>
            );
          })}
        </nav>

        <div className="mt-4 flex items-center justify-between rounded-[18px] bg-[var(--ux-surface-2)] px-4 py-3.5">
          <div>
            <p className="text-[18px] font-semibold leading-none tabular-nums text-[var(--ux-ink)]">
              {books.length}
            </p>
            <p className="mt-1.5 text-[11px] text-[var(--ux-ink-3)]">本藏书</p>
          </div>
          <span className="h-8 w-px bg-[var(--ux-line-2)]" />
          <div>
            <p className="text-[18px] font-semibold leading-none tabular-nums text-[var(--ux-ink)]">
              {sources.filter((s) => s.enabled).length}
            </p>
            <p className="mt-1.5 text-[11px] text-[var(--ux-ink-3)]">个书源</p>
          </div>
          <span className="h-8 w-px bg-[var(--ux-line-2)]" />
          <div>
            <p className="text-[18px] font-semibold leading-none tabular-nums text-[var(--ux-accent)]">
              {sources.filter((s) => s.enabled && s.rule.search?.list).length > 0 ? "就绪" : "待配"}
            </p>
            <p className="mt-1.5 text-[11px] text-[var(--ux-ink-3)]">检索</p>
          </div>
        </div>
      </aside>

      {/* ---------- 主内容区 ---------- */}
      <main ref={scrollRef} className="scroll-area relative z-10 h-full md:pl-[236px]">
        <div
          className={cn(
            "mx-auto w-full max-w-[1200px] px-4 pt-5 sm:px-6 md:px-10 md:pt-9",
            hideMobileNav ? "pb-10" : "pb-[116px] md:pb-16",
          )}
        >
          {children}
        </div>
      </main>

      {/* ---------- 移动端底部胶囊导航 ---------- */}
      {!hideMobileNav && (
        <nav className="fixed inset-x-0 bottom-0 z-40 flex justify-center px-4 pb-[max(14px,env(safe-area-inset-bottom))] md:hidden">
          <div className="flex w-full max-w-[360px] items-center justify-between rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] p-1.5 shadow-[var(--ux-shadow-float)]">
            {navItems.map((item) => {
              const active = item.match(p);
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={cn(
                    "relative flex h-11 flex-1 items-center justify-center gap-1.5 rounded-full text-[12px] font-medium transition-colors",
                    active ? "text-[var(--ux-on-accent)]" : "text-[var(--ux-ink-3)]",
                  )}
                >
                  {active && (
                    <motion.span
                      layoutId="mobile-nav-active"
                      className="absolute inset-0 rounded-full bg-[var(--ux-accent)]"
                      transition={{ type: "spring", stiffness: 420, damping: 34 }}
                    />
                  )}
                  <Icon className="relative h-[17px] w-[17px]" strokeWidth={active ? 2.2 : 1.8} />
                  {active && <span className="relative">{item.label}</span>}
                  {!active && <span className="sr-only">{item.label}</span>}
                </NavLink>
              );
            })}
          </div>
        </nav>
      )}
    </div>
  );
}