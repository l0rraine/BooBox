import { CheckCircle2 } from "lucide-react";
import { cn } from "@/lib/utils";

/** 书源状态图标：通过用圈内对号，其余情况用倾斜的字体感叹号。 */
export function SourceStatusIcon({ passed, className }: { passed: boolean; className?: string }) {
  if (passed) {
    return <CheckCircle2 aria-hidden="true" className={cn("shrink-0", className)} />;
  }
  return (
    <span aria-hidden="true" className={cn("inline-grid shrink-0 -rotate-45 place-items-center font-black leading-none", className)}>
      !
    </span>
  );
}

/**
 * 书架上的断网角标：占据原未读角标的位置。
 * 直接使用字体里的感叹号，并从第二象限向第四象限倾斜。
 */
export function BrokenSourceMark({ compact = false, className }: { compact?: boolean; className?: string }) {
  return (
    <span
      role="img"
      aria-label="书源未检测通过，网络可能中断"
      title="书源未检测通过，网络可能中断"
      className={cn(
        "inline-grid -rotate-45 place-items-center rounded-[7px] bg-[var(--ux-danger)] text-[var(--ux-on-accent)] shadow-sm",
        compact ? "h-6 w-6" : "h-7 w-7",
        className,
      )}
    >
      <span aria-hidden="true" className={cn("font-black leading-none", compact ? "text-[13px]" : "text-[15px]")}>
        !
      </span>
    </span>
  );
}
