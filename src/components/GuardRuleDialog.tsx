import { useEffect, useMemo, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/misc";
import { api } from "@/lib/api";
import { cleanError } from "@/lib/utils";
import { toast } from "@/store/toast";
import type { GuardDetector } from "@/lib/types";

/**
 * 书源「有验证」打开时的规则选择弹窗。
 *
 * 候选 = 设置页全局启用的检测器（关掉的不出现在这里）。
 * 选择结果按站点 host 持久化，所以同一网站的多个书源共用一份配置。
 */
export function GuardRuleDialog({
  open,
  onOpenChange,
  host,
  sourceName,
  detectors,
  /** 该站当前已保存的选择；undefined 表示未单独配置（沿用全局开关） */
  currentRule,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 站点 host（用于持久化） */
  host: string;
  sourceName: string;
  /** 全局启用的检测器清单（设置页开关为开的那些） */
  detectors: GuardDetector[];
  currentRule: string[] | undefined;
  onSaved: () => void | Promise<void>;
}) {
  // 未单独配置时默认全选，避免用户点确认后什么都没勾
  const initial = useMemo(
    () => (currentRule === undefined ? detectors.map((d) => d.id) : currentRule),
    [currentRule, detectors],
  );
  const [picked, setPicked] = useState<string[]>(initial);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setPicked(initial);
  }, [open, initial]);

  const toggle = (id: string) => {
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const save = async () => {
    setSaving(true);
    try {
      await api.setSiteGuardRule(host, picked);
      await onSaved();
      toast.success(
        "已保存验证规则",
        picked.length === 0
          ? `${host}：不检测验证，内容为空时不会弹验证窗口`
          : `${host}：启用 ${picked.length} 条规则`,
      );
      onOpenChange(false);
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="p-0">
        <DialogHeader>
          <DialogTitle>选择验证检测规则</DialogTitle>
          <DialogDescription>
            {sourceName}（{host}）。内容为空时，命中任一勾选的规则就弹出验证窗口。配置按网站保存，同站书源共用。
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[46vh] space-y-2 overflow-y-auto px-6 pb-2 pt-2">
          {detectors.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[var(--ux-line)] px-3.5 py-4 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
              没有可用的检测器。请先到「设置 → 站点验证检测」里打开或添加检测规则。
            </p>
          ) : (
            detectors.map((d) => {
              const on = picked.includes(d.id);
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => toggle(d.id)}
                  className={`flex w-full items-start gap-3 rounded-2xl border px-3.5 py-3 text-left transition-all ${
                    on
                      ? "border-[var(--ux-accent)] bg-[var(--ux-accent-soft)]"
                      : "border-[var(--ux-line)] hover:border-[var(--ux-line-2)]"
                  }`}
                >
                  <span
                    className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded border transition-colors ${
                      on
                        ? "border-[var(--ux-accent)] bg-[var(--ux-accent)] text-[var(--ux-on-accent)]"
                        : "border-[var(--ux-line-2)]"
                    }`}
                  >
                    {on && <Check className="h-3 w-3" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-medium text-[var(--ux-ink)]">{d.name}</span>
                      {d.builtin ? (
                        <Badge tone="neutral">内置</Badge>
                      ) : (
                        <Badge tone="accent">自定义</Badge>
                      )}
                    </span>
                    <span className="mt-1 block text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                      {d.desc}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-6 pb-6 pt-4">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setPicked(detectors.map((d) => d.id))}
              disabled={saving || detectors.length === 0}
            >
              全选
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setPicked([])}
              disabled={saving || picked.length === 0}
            >
              清空
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
              取消
            </Button>
            <Button onClick={() => void save()} disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              保存并启用
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
