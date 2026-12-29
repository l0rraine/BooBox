import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useLocation } from "react-router-dom";
import { AlertCircle, CheckCircle2, ChevronDown, Info, X } from "lucide-react";
import { useToastStore, type ToastItem } from "@/store/toast";
import { cn } from "@/lib/utils";

function ToastCard({ toast: t, dismiss }: { toast: ToastItem; dismiss: (id: number) => void }) {
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const hasDetails = !!t.details?.length;
  // 悬停或展开失败明细时暂停自动关闭，方便查看
  const paused = hovered || (hasDetails && expanded);
  const remainingRef = useRef(t.durationMs);
  const dragStartRef = useRef<number | null>(null);

  useEffect(() => {
    if (paused) return;
    const startedAt = Date.now();
    const timer = window.setTimeout(() => dismiss(t.id), Math.max(0, remainingRef.current));
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAt));
    };
  }, [paused, t.id, dismiss]);

  return (
    <motion.div
      role={t.kind === "error" ? "alert" : "status"}
      aria-live={t.kind === "error" ? "assertive" : "polite"}
      aria-atomic="true"
      initial={{ opacity: 0, y: -12, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -8, scale: 0.96 }}
      transition={{ duration: 0.25, ease: [0.2, 0.8, 0.2, 1] }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => {
        setHovered(false);
        dragStartRef.current = null;
      }}
      onPointerDown={(e) => {
        if (!hasDetails) return;
        const target = e.target as HTMLElement;
        if (target.closest("button, [data-toast-list]")) return;
        dragStartRef.current = e.clientY;
      }}
      onPointerUp={(e) => {
        if (!hasDetails || dragStartRef.current === null) return;
        const delta = e.clientY - dragStartRef.current;
        dragStartRef.current = null;
        if (delta > 24) setExpanded(true);
        else if (delta < -24) setExpanded(false);
      }}
      onPointerCancel={() => {
        dragStartRef.current = null;
      }}
      className="pointer-events-auto w-full max-w-sm rounded-[18px] border border-[var(--ux-line)] bg-[var(--ux-surface)] px-4 py-3 shadow-[var(--ux-shadow-float)]"
    >
      <div className="flex items-start gap-3">
        <span className="mt-0.5 shrink-0">
          {t.kind === "success" && (
            <CheckCircle2 className="h-4 w-4 text-[var(--ux-mint)]" />
          )}
          {t.kind === "error" && (
            <AlertCircle className="h-4 w-4 text-[var(--ux-danger)]" />
          )}
          {t.kind === "info" && (
            <Info className="h-4 w-4 text-[var(--ux-accent)]" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-[var(--ux-ink)]">{t.title}</p>
          {t.description && (!expanded || !hasDetails) && (
            <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--ux-ink-2)]">
              {t.description}
            </p>
          )}
          {hasDetails && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-[var(--ux-accent)] transition-colors hover:text-[var(--ux-ink)]"
            >
              {expanded ? "收起" : `下拉查看 ${t.details!.length} 本未成功的书`}
              <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", expanded && "rotate-180")} />
            </button>
          )}
        </div>
        <button
          type="button"
          aria-label="关闭提示"
          onClick={() => dismiss(t.id)}
          className="rounded-md p-1 text-[var(--ux-ink-3)] transition-colors hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {expanded && hasDetails && (
        <ul
          data-toast-list
          className="scroll-area mt-2 max-h-[42dvh] space-y-1.5 overflow-y-auto overscroll-contain rounded-[14px] bg-[var(--ux-surface-2)] p-2"
        >
          {t.details!.map((detail, index) => (
            <li
              key={`${detail.label}-${index}`}
              className="rounded-[10px] bg-[var(--ux-surface)] px-2.5 py-2"
            >
              <p className="break-words text-xs font-medium text-[var(--ux-ink)]">{detail.label}</p>
              {detail.description && (
                <p className="mt-0.5 break-words text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
                  {detail.description}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </motion.div>
  );
}

export function ToastViewport() {
  const { toasts, dismiss } = useToastStore();
  const { pathname } = useLocation();
  // 搜索预览、书籍详情、书源详情和设置子页顶部都有返回栏；提示从返回栏下方出现，
  // 避免成功/错误提示整行盖住返回入口（窄屏下尤其明显）。
  const clearBackBar =
    pathname === "/preview" ||
    pathname.startsWith("/book/") ||
    /^\/sources\/.+/.test(pathname) ||
    pathname.startsWith("/settings/");
  return (
    <div className={cn(
      "pointer-events-none fixed inset-x-0 z-[10000] flex flex-col items-center gap-2 px-4 md:inset-x-auto md:right-6 md:items-end",
      clearBackBar
        ? "top-[max(calc(var(--android-status-bar,0px)+60px),calc(env(safe-area-inset-top,0px)+60px))] md:top-[84px]"
        : "top-[max(calc(var(--android-status-bar,0px)+14px),calc(env(safe-area-inset-top,0px)+14px))] md:top-5",
    )}>
      <AnimatePresence>
        {toasts.map((t) => (
          <ToastCard key={t.id} toast={t} dismiss={dismiss} />
        ))}
      </AnimatePresence>
    </div>
  );
}
