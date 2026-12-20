import { useEffect, useRef } from "react";
import { NavLink, useLocation } from "react-router-dom";
import { motion } from "motion/react";
import { BookOpen, LibraryBig, Library, Search, Settings2 } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { cn } from "@/lib/utils";
import { toast } from "@/store/toast";
import type { GuardStatusEvent } from "@/lib/types";

const navItems = [
  { to: "/", label: "书架", icon: BookOpen, match: (p: string) => p === "/" || p.startsWith("/book/") || p.startsWith("/preview") },
  { to: "/search", label: "搜索", icon: Search, match: (p: string) => p.startsWith("/search") },
  { to: "/sources", label: "书源", icon: Library, match: (p: string) => p.startsWith("/sources") },
  { to: "/settings", label: "设置", icon: Settings2, match: (p: string) => p.startsWith("/settings") },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const scrollRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0, behavior: "auto" });
  }, [location.pathname]);

  // 站点守卫（登录窗口 / Cloudflare 验证窗口）状态提示
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<GuardStatusEvent>("guard-status", (event) => {
      const p = event.payload;
      if (!p) return;
      const label =
        p.kind === "login" ? "登录" : p.kind === "site" ? "站点验证" : "Cloudflare 验证";
      if (p.phase === "opening") {
        toast.info(p.kind === "login" ? "正在打开登录窗口" : `需要${label}`, p.message);
      } else if (p.phase === "waiting" || p.phase === "auto-click") {
        toast.info(p.kind === "login" ? "等待完成登录" : `${label}中`, p.message);
      } else if (p.phase === "passed") {
        toast.success(p.kind === "login" ? "登录状态已保存" : `${label}通过`, p.message);
      } else if (p.phase === "failed") {
        toast.error(p.kind === "login" ? "登录未完成" : `${label}未通过`, p.message);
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
    <div className="relative h-full">
      <div className="ambient" aria-hidden />
      {/* 桌面侧栏 */}
      <aside className="glass-subtle fixed inset-y-0 left-0 z-30 hidden w-[228px] flex-col border-y-0 border-l-0 px-4 py-6 md:flex">
        <div className="mb-8 flex items-center gap-3 px-2">
          <div className="relative grid h-10 w-10 place-items-center rounded-2xl grad-bg text-[var(--ux-on-accent)] shadow-[0_10px_30px_-10px_var(--ux-accent)]">
            <LibraryBig className="h-5 w-5" />
          </div>
          <div>
            <p className="text-[15px] font-semibold leading-none tracking-tight text-[var(--ux-ink)]">
              book-box
            </p>
            <p className="mt-1.5 text-[10px] uppercase tracking-[0.2em] text-[var(--ux-ink-3)]">
              reader · v1
            </p>
          </div>
        </div>

        <nav className="flex flex-1 flex-col gap-1.5">
          {navItems.map((item) => {
            const active = item.match(location.pathname);
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                className={cn(
                  "relative flex items-center gap-3 rounded-2xl px-3.5 py-2.5 text-sm font-medium transition-colors duration-200",
                  active
                    ? "text-[var(--ux-ink)]"
                    : "text-[var(--ux-ink-2)] hover:text-[var(--ux-ink)]",
                )}
              >
                {active && (
                  <motion.span
                    layoutId="sidebar-active"
                    transition={{ type: "spring", stiffness: 420, damping: 34 }}
                    className="absolute inset-0 rounded-2xl border border-[var(--ux-line-2)] bg-[var(--ux-surface-2)] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
                  />
                )}
                <span
                  className={cn(
                    "relative grid h-7 w-7 place-items-center rounded-lg transition-colors",
                    active
                      ? "bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]"
                      : "text-current",
                  )}
                >
                  <Icon className="h-4 w-4" />
                </span>
                <span className="relative">{item.label}</span>
                {active && (
                  <span className="relative ml-auto h-1.5 w-1.5 rounded-full bg-[var(--ux-accent)] shadow-[0_0_10px_var(--ux-accent)]" />
                )}
              </NavLink>
            );
          })}
        </nav>

        <div className="mt-4 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-3.5">
          <p className="text-[11px] font-medium text-[var(--ux-ink-2)]">自有书源规则</p>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
            支持导入 Legado 书源并转换为 book-box 规则，运行时不依赖 Legado 运行时。
          </p>
        </div>
      </aside>

      {/* 主内容区 */}
      <main
        ref={scrollRef}
        className="scroll-area relative z-10 h-full md:pl-[228px]"
      >
        <div className="mx-auto w-full max-w-[1180px] px-4 pb-28 pt-5 sm:px-6 md:px-9 md:pb-14 md:pt-9">
          {children}
        </div>
      </main>

      {/* 移动端底部导航 */}
      <nav className="glass-strong safe-bottom fixed inset-x-0 bottom-0 z-40 flex items-stretch justify-around border-x-0 border-b-0 px-2 pb-1 pt-1.5 md:hidden">
        {navItems.map((item) => {
          const active = item.match(location.pathname);
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              className="relative flex flex-1 flex-col items-center gap-0.5 rounded-xl py-2 text-[10px] font-medium"
            >
              {active && (
                <motion.span
                  layoutId="mobile-nav-active"
                  className="absolute inset-x-2 inset-y-0.5 rounded-xl bg-[var(--ux-accent-soft)]"
                  transition={{ type: "spring", stiffness: 420, damping: 34 }}
                />
              )}
              <Icon
                className={cn(
                  "relative h-[19px] w-[19px] transition-colors",
                  active ? "text-[var(--ux-accent)]" : "text-[var(--ux-ink-2)]",
                )}
              />
              <span
                className={cn(
                  "relative transition-colors",
                  active ? "text-[var(--ux-accent)]" : "text-[var(--ux-ink-2)]",
                )}
              >
                {item.label}
              </span>
            </NavLink>
          );
        })}
      </nav>
    </div>
  );
}