import { isActiveBackgroundTask, useBackgroundTasks } from "@/store/backgroundTasks";

/**
 * 切页后唯一的「任务仍在后台运行」感知：主内容区顶部 2px 呼吸细线。
 * 纯氛围、不承担进度信息也不可点击；想看进度或停止就回到发起页点按钮。
 */
export function AmbientActivityLine() {
  const active = useBackgroundTasks((state) => state.tasks.some(
    (task) => task.presentation === "inline" && isActiveBackgroundTask(task),
  ));
  if (!active) return null;
  return (
    <div
      aria-hidden="true"
      className="ambient-activity-line pointer-events-none fixed right-0 z-[35] h-[2px] bg-[var(--ux-accent)] left-0 md:left-[236px]"
      style={{ top: "var(--android-status-bar, 0px)" }}
    />
  );
}
