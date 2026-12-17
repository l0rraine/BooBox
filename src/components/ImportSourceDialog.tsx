import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { readTextFile as fsReadTextFile } from "@tauri-apps/plugin-fs";
import { CheckCircle2, FileJson, FolderOpen, Loader2, TriangleAlert, Upload } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Badge } from "@/components/ui/misc";
import { api } from "@/lib/api";
import { cleanError } from "@/lib/utils";
import { toast } from "@/store/toast";
import { useAppStore } from "@/store/app";
import type { ImportResult } from "@/lib/types";

export function ImportSourceDialog({
  open: isOpen,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const refreshSources = useAppStore((s) => s.refreshSources);
  const refreshOverview = useAppStore((s) => s.refreshOverview);
  const [payload, setPayload] = useState("");
  const [fileName, setFileName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const reset = () => {
    setPayload("");
    setFileName("");
    setError(null);
    setResult(null);
  };

  const handleClose = (next: boolean) => {
    if (loading) return;
    onOpenChange(next);
    if (!next) {
      window.setTimeout(reset, 200);
    }
  };

  const pickFile = async () => {
    setError(null);
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "Legado 书源", extensions: ["json", "txt"] }],
      });
      if (!picked) return;
      const path = Array.isArray(picked) ? picked[0] : picked;
      if (!path) return;
      let text = "";
      try {
        text = await api.readTextFile(path);
      } catch {
        text = await fsReadTextFile(path);
      }
      setPayload(text);
      setFileName(path.split(/[\\/]/).pop() ?? "已选择文件");
    } catch (e) {
      setError(`读取文件失败：${cleanError(e)}`);
    }
  };

  const submit = async () => {
    if (!payload.trim()) {
      setError("请选择 Legado 书源 JSON 文件，或将书源 JSON 粘贴到下方文本框。");
      return;
    }
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const res = await api.importLegadoSource(payload);
      setResult(res);
      await Promise.all([refreshSources(), refreshOverview()]);
      if (res.imported.length > 0) {
        toast.success(`已导入 ${res.imported.length} 个书源`);
      } else {
        toast.error("未能导入任何书源", res.errors[0] ?? res.skipped[0]);
      }
    } catch (e) {
      const msg = cleanError(e);
      setError(msg);
      toast.error("导入失败", msg);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={handleClose}>
      <DialogContent className="w-[min(94vw,660px)] p-0">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className="grid h-8 w-8 place-items-center rounded-xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
              <FileJson className="h-4 w-4" />
            </span>
            导入 Legado 书源
          </DialogTitle>
          <DialogDescription>
            选择 Legado 导出的书源 JSON（数组或单个书源对象）。导入时会自动转换为 book-box 自有规则格式，并生成转换报告；若包含书海阁书源会自动启用原生 FrontGuard 适配。
          </DialogDescription>
        </DialogHeader>

        <div className="scroll-area max-h-[62vh] space-y-4 px-6 pb-6 pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="glass" onClick={() => void pickFile()} disabled={loading}>
              <FolderOpen className="h-4 w-4" />
              选择 JSON 文件
            </Button>
            {fileName && (
              <span className="truncate text-xs text-[var(--ux-ink-2)]" title={fileName}>
                已选择：{fileName}
              </span>
            )}
          </div>

          <div className="space-y-1.5">
            <p className="text-xs text-[var(--ux-ink-3)]">或直接粘贴书源 JSON：</p>
            <Textarea
              value={payload}
              onChange={(e) => {
                setPayload(e.target.value);
                setFileName("");
                setError(null);
              }}
              rows={7}
              placeholder='[{"bookSourceName":"示例书源","bookSourceUrl":"https://...","searchUrl":"...","ruleSearch":{...}}]'
              className="font-mono text-xs leading-relaxed"
              disabled={loading}
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--ux-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--ux-danger)_10%,transparent)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--ux-danger)]">
              <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="break-words">{error}</span>
            </div>
          )}

          {result && (
            <div className="space-y-3 rounded-2xl border border-[var(--ux-line)] bg-[var(--ux-surface-2)]/60 p-4">
              <div className="flex items-center gap-2 text-sm font-medium text-[var(--ux-ink)]">
                <CheckCircle2 className="h-4 w-4 text-[var(--ux-mint)]" />
                导入结果：成功 {result.imported.length} 个
              </div>
              {result.imported.map((src) => (
                <div
                  key={src.id}
                  className="rounded-xl border border-[var(--ux-line)] bg-[var(--ux-surface)]/70 p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-[var(--ux-ink)]">{src.name}</span>
                    {src.rule.frontGuard && <Badge tone="accent">FrontGuard 原生适配</Badge>}
                    <Badge tone="neutral">{src.report.engine}</Badge>
                  </div>
                  <p className="mt-1 truncate text-[11px] text-[var(--ux-ink-3)]">{src.url}</p>
                  {src.report.summary.map((line, i) => (
                    <p key={i} className="mt-1.5 text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
                      · {line}
                    </p>
                  ))}
                  {src.report.warnings.length > 0 && (
                    <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--ux-warn)]">
                      {src.report.warnings.length} 条提示，可在书源详情中查看
                    </p>
                  )}
                </div>
              ))}
              {result.skipped.length > 0 && (
                <div className="space-y-1 text-xs text-[var(--ux-warn)]">
                  {result.skipped.map((s, i) => (
                    <p key={i}>· {s}</p>
                  ))}
                </div>
              )}
              {result.errors.length > 0 && (
                <div className="space-y-1 text-xs text-[var(--ux-danger)]">
                  {result.errors.map((s, i) => (
                    <p key={i}>· {s}</p>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-[var(--ux-line)] px-6 py-4">
          <p className="hidden text-[11px] text-[var(--ux-ink-3)] sm:block">
            转换后的规则保存在本地 SQLite，可随时在书源详情查看
          </p>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => handleClose(false)} disabled={loading}>
              取消
            </Button>
            <Button onClick={() => void submit()} disabled={loading || !payload.trim()}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
              {loading ? "正在转换…" : "导入并转换"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}