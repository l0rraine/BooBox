import { CheckCircle2, Unlink2 } from "lucide-react";
import { cn } from "@/lib/utils";

/** 书源状态图标：通过用圈内对号，未通过用横向的断链标志。 */
export function SourceStatusIcon({ passed, className }: { passed: boolean; className?: string }) {
  if (passed) {
    return <CheckCircle2 aria-hidden="true" className={cn("shrink-0", className)} />;
  }
  return <Unlink2 aria-hidden="true" className={cn("shrink-0", className)} />;
}

/**
 * 书源未校验时盖在封面中央的断链标志。
 * 黑白滤镜只作用于封面，未读角标仍保持原色。
 */
export function UnverifiedCoverMark({ compact = false, className }: { compact?: boolean; className?: string }) {
  return (
    <span
      role="img"
      aria-label="书源未校验"
      title="书源未校验"
      className={cn(
        "pointer-events-none absolute inset-0 z-10 grid place-items-center",
        className,
      )}
    >
      <span
        className={cn(
          "grid place-items-center rounded-full border border-white/25 bg-black/50 text-white shadow-[0_2px_10px_rgba(0,0,0,0.28)] backdrop-blur-[2px]",
          compact ? "h-7 w-7" : "h-10 w-10",
        )}
      >
        <Unlink2
          aria-hidden="true"
          strokeWidth={1.85}
          className={compact ? "h-[15px] w-[15px]" : "h-5 w-5"}
        />
      </span>
    </span>
  );
}
