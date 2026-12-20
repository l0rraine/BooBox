import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/misc";
import type { CustomDetector, CustomDetectorKind } from "@/lib/types";

const KIND_OPTIONS: { value: CustomDetectorKind; label: string }[] = [
  { value: "body", label: "响应体关键词" },
  { value: "header", label: "响应头" },
  { value: "status", label: "状态码" },
];

const KIND_HINT: Record<CustomDetectorKind, { placeholder: string; help: string }> = {
  body: {
    placeholder: "例如：访问过于频繁",
    help: "响应体包含该关键词即判定被验证拦截，不区分大小写。",
  },
  header: {
    placeholder: "例如：x-blocked 或 x-blocked:1",
    help: "填「头名」判断响应头是否存在；填「头名:期望值」判断值是否包含期望值。",
  },
  status: {
    placeholder: "例如：403,429",
    help: "多个状态码用逗号分隔，命中任一即判定被验证拦截。",
  },
};

/** 生成自定义检测器的稳定 id。 */
function makeId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `custom:${Date.now().toString(36)}${rand}`;
}

export function AddDetectorDialog({
  open,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 提交成功返回 true，由调用方刷新列表与全局开关 */
  onSubmit: (detector: CustomDetector) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [kind, setKind] = useState<CustomDetectorKind>("body");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setDesc("");
    setKind("body");
    setValue("");
    setError(null);
  }, [open]);

  const submit = async () => {
    const trimmedName = name.trim();
    const trimmedValue = value.trim();
    if (!trimmedName) {
      setError("请填写检测器名称");
      return;
    }
    if (!trimmedValue) {
      setError("请填写匹配内容");
      return;
    }
    if (kind === "status") {
      const bad = trimmedValue
        .split(/[,，\s]+/)
        .filter((s) => s.length > 0)
        .some((s) => !/^\d+$/.test(s));
      if (bad) {
        setError("状态码必须是数字，多个用逗号分隔");
        return;
      }
    }
    if (kind === "header" && !trimmedValue.split(":")[0].trim()) {
      setError("响应头格式应为「头名」或「头名:期望值」");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSubmit({
        id: makeId(),
        name: trimmedName,
        desc: desc.trim(),
        kind,
        value: trimmedValue,
      });
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="p-0">
        <DialogHeader>
          <DialogTitle>添加检测规则</DialogTitle>
          <DialogDescription>
            自定义判断方法会加入检测器清单，默认全局启用；之后可在书源的规则选择里按网站勾选。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-6 pb-2 pt-2">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]" htmlFor="detector-name">
              名称
            </label>
            <Input
              id="detector-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：站点限流提示"
              className="h-10 rounded-xl"
              maxLength={40}
            />
          </div>

          <div>
            <span className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]">匹配方式</span>
            <Segmented<CustomDetectorKind>
              value={kind}
              onChange={setKind}
              options={KIND_OPTIONS}
              className="w-full"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]" htmlFor="detector-value">
              匹配内容
            </label>
            <Input
              id="detector-value"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={KIND_HINT[kind].placeholder}
              className="h-10 rounded-xl"
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
            />
            <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
              {KIND_HINT[kind].help}
            </p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]" htmlFor="detector-desc">
              说明（可选）
            </label>
            <Input
              id="detector-desc"
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              placeholder="留空则按匹配方式自动生成"
              className="h-10 rounded-xl"
              maxLength={80}
            />
          </div>

          {error && (
            <p className="rounded-xl border border-[rgb(var(--ux-danger-rgb)_/_0.28)] bg-[rgb(var(--ux-danger-rgb)_/_0.08)] px-3 py-2 text-[11px] leading-relaxed text-[var(--ux-danger)]">
              {error}
            </p>
          )}
        </div>

        <div className="flex justify-end gap-2 px-6 pb-6 pt-4">
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
            取消
          </Button>
          <Button onClick={() => void submit()} disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            添加
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
