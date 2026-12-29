import { useEffect, useRef, type ReactNode } from "react";
import { Loader2, Square } from "lucide-react";
import { cn } from "@/lib/utils";
import { cancelBackgroundTask, isActiveBackgroundTask, type BackgroundTask } from "@/store/backgroundTasks";
import { useInlineTips } from "@/store/backgroundTips";

interface InlineTaskTipProps {
  /** 发起按钮的唯一标识，切页/关闭后用于自动收起。 */
  anchor: string;
  task?: BackgroundTask | null;
  children: ReactNode;
  align?: "right" | "left" | "full";
  placement?: "below" | "above";
  className?: string;
}

const TIP_BASE =
  "tip-caret absolute z-[56] w-[248px] rounded-[16px] border p-3 shadow-[var(--ux-shadow-float)]";

/**
 * 挂在发起按钮上的连续 tip：
 * 1. 首次点击显示「任务正在后台执行」，必须点「我知道了」才关闭，且全局只显示一次；
 * 2. 关闭后短暂显示「再点一次按钮可看进度」，自动淡出；
 * 3. 之后再点按钮展开进度 tip（当前在做什么 + 进度 + 停止），切页自动收起。
 */
export function InlineTaskTip({ anchor, task, children, align = "right", placement = "below", className }: InlineTaskTipProps) {
  const introAnchor = useInlineTips((s) => s.introAnchor);
  const guideAnchor = useInlineTips((s) => s.guideAnchor);
  const progressAnchor = useInlineTips((s) => s.progressAnchor);
  const dismissIntro = useInlineTips((s) => s.dismissIntro);
  const hideGuide = useInlineTips((s) => s.hideGuide);
  const closeProgress = useInlineTips((s) => s.closeProgress);
  const rootRef = useRef<HTMLDivElement>(null);

  const active = !!task && isActiveBackgroundTask(task);
  const showIntro = introAnchor === anchor;
  const showGuide = guideAnchor === anchor && active;
  const showProgress = progressAnchor === anchor && active;

  useEffect(() => {
    if (!active && progressAnchor === anchor) closeProgress(anchor);
    if (!active && guideAnchor === anchor) hideGuide();
  }, [active, anchor, progressAnchor, guideAnchor, closeProgress, hideGuide]);

  // 离开页面时收起本锚点的 tip，任务本身不受影响。
  useEffect(() => () => {
    const state = useInlineTips.getState();
    state.closeProgress(anchor);
    if (state.guideAnchor === anchor) state.hideGuide();
  }, [anchor]);

  // 进度 tip 点击空白处或按 Escape 收起；首次说明只接受「我知道了」。
  useEffect(() => {
    if (!showProgress) return;
    const onDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) closeProgress(anchor);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeProgress(anchor);
    };
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [showProgress, anchor, closeProgress]);

  const posClass = align === "full" ? "left-0 right-0" : align === "left" ? "left-0" : "right-0";
  const placementClass = placement === "above" ? "tip-above bottom-full mb-2" : "top-full mt-2";
  const percent = task && task.total > 0
    ? Math.max(0, Math.min(100, Math.round((task.done / task.total) * 100)))
    : 0;

  return (
    <div ref={rootRef} className={cn("relative", align === "full" ? "w-full" : "inline-flex", className)}>
      {children}
      {showIntro && (
        <div
          role="status"
          aria-label="后台任务说明"
          className={cn(TIP_BASE, placementClass, "tip-intro border-[rgb(var(--ux-accent-rgb)/0.4)] bg-[var(--ux-accent-soft)]", posClass)}
        >
          <p className="text-[12.5px] font-semibold text-[var(--ux-accent)]">任务正在后台执行</p>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--ux-accent)]">
            切换页面、关闭弹层都不会中断任务；回到此页点按钮可查看进度或停止。
          </p>
          <div className="mt-2.5 flex items-center justify-between">
            <span className="text-[10px] opacity-70">仅显示一次</span>
            <button
              type="button"
              onClick={dismissIntro}
              className="rounded-full bg-[var(--ux-accent)] px-3 py-1 text-[11px] font-semibold text-[var(--ux-on-accent)]"
            >
              我知道了
            </button>
          </div>
        </div>
      )}
      {showGuide && !showIntro && (
        <div
          role="status"
          className={cn(TIP_BASE, placementClass, "border-[var(--ux-line)] bg-[var(--ux-surface)]", posClass)}
        >
          <p className="text-[12px] font-semibold text-[var(--ux-ink)]">再点一次按钮可看进度</p>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
            查看当前正在处理什么，或随时停止任务。
          </p>
        </div>
      )}
      {showProgress && !showIntro && task && (
        <div
          role="status"
          aria-label="后台任务进度"
          className={cn(TIP_BASE, placementClass, "border-[var(--ux-line)] bg-[var(--ux-surface)]", posClass)}
        >
          <p className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--ux-ink)]">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--ux-accent)]" />
            <span className="min-w-0 truncate">
              {task.status === "queued"
                ? `${task.title} · 排队中`
                : task.status === "stopping"
                  ? "正在停止"
                  : task.detail || task.title}
            </span>
          </p>
          {task.total > 0 && (
            <div className="mt-2 flex items-center gap-2">
              <div className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--ux-surface-2)]">
                <div
                  className="h-full rounded-full bg-[var(--ux-accent)] transition-[width]"
                  style={{ width: `${percent}%` }}
                />
              </div>
              <span className="text-[10.5px] tabular-nums text-[var(--ux-ink-3)]">
                {task.done}/{task.total}
              </span>
            </div>
          )}
          <div className="mt-2.5 flex items-center justify-between border-t border-[var(--ux-line)] pt-2">
            <span className="text-[10.5px] text-[var(--ux-ink-3)]">点按钮或空白处收起</span>
            <button
              type="button"
              disabled={task.status === "stopping"}
              onClick={() => cancelBackgroundTask(task.id)}
              className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-[var(--ux-danger)] disabled:opacity-40"
            >
              <Square className="h-3 w-3 fill-current" />
              停止
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
