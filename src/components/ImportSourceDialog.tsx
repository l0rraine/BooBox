import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { readTextFile as fsReadTextFile } from "@tauri-apps/plugin-fs";
import { CheckCircle2, CloudDownload, FileJson, FolderOpen, Loader2, TriangleAlert, Upload } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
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
  const [conflict,setConflict] = useState<{text:string;message:string}|null>(null);
  const [payload, setPayload] = useState("");
  const [urlInput, setUrlInput] = useState("");
  const [fileName, setFileName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const reset = () => {
    setConflict(null);
    setPayload("");
    setUrlInput("");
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
        filters: [{ name: "书源文件", extensions: ["json", "txt", "md"] }],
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
      setError(
        `读取文件失败：${cleanError(e)}。手机上的文件选择器常拿不到内容，请把书源 JSON 直接粘贴到下方文本框再导入。`,
      );
    }
  };

  const submit = async (raw?: string,overwrite=false) => {
    setConflict(null);
    const text = (raw ?? payload).trim();
    if (!text) {
      setError("请选择 Legado 书源 JSON 文件、填写书源网址，或将书源 JSON 粘贴到下方文本框。");
      return;
    }
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const res = await api.importLegadoSource(text,overwrite);
      setResult(res);
      await Promise.all([refreshSources(), refreshOverview()]);
      if (res.imported.length > 0) {
        toast.success(`已导入 ${res.imported.length} 个书源`);
      } else {
        toast.error("未能导入任何书源", res.errors[0] ?? res.skipped[0]);
      }
    } catch (e) {
      const msg = cleanError(e);
      if (msg.startsWith("OVERWRITE:")) {setConflict({text,message:msg.slice(10)});return;}
      setError(msg);
      toast.error("导入失败", msg);
    } finally {
      setLoading(false);
    }
  };

  const fetchFromUrl = async () => {
    const target = urlInput.trim();
    if (!target) {
      setError("请输入书源 JSON 的网址（http:// 或 https:// 开头）");
      return;
    }
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const text = await api.fetchSourceText(target);
      setPayload(text);
      setFileName("");
      setLoading(false);
      await submit(text);
    } catch (e) {
      const msg = cleanError(e);
      setError(`拉取失败：${msg}`);
      toast.error("拉取失败", msg);
      setLoading(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={handleClose}>
      <DialogContent className="flex max-h-[88vh] w-[min(94vw,660px)] flex-col overflow-hidden p-0">
        <DialogHeader className="shrink-0 px-4 pb-2 pt-5 md:px-6 md:pt-6">
          <DialogTitle className="flex items-center gap-2 pr-8">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
              <FileJson className="h-4 w-4" />
            </span>
            导入书源
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed md:text-sm">
            支持 Legado 书源与 boobox/v1 自有规则：可选 JSON 文件、填网址拉取（网址里是书源 JSON）、或直接粘贴。
          </DialogDescription>
        </DialogHeader>

        <div className="scroll-area min-h-0 flex-1 space-y-4 overflow-y-auto px-4 pb-4 pt-2 md:px-6 md:pb-6">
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
            <p className="text-xs text-[var(--ux-ink-3)]">或填写书源网址（网址返回的内容仍是书源 JSON）：</p>
            <div className="flex items-center gap-2">
              <Input
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  setError(null);
                }}
                placeholder="https://example.com/legado-sources.json"
                className="min-w-0 flex-1 text-xs"
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                disabled={loading}
              />
              <Button
                variant="glass"
                className="shrink-0"
                onClick={() => void fetchFromUrl()}
                disabled={loading || !urlInput.trim()}
              >
                {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <CloudDownload className="h-4 w-4" />}
                拉取
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <p className="text-xs text-[var(--ux-ink-3)]">
              或直接粘贴书源 JSON（Legado 书源或 boobox/v1 自有规则均可）：
            </p>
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

          {conflict && <div className="space-y-2 text-sm">
            <p>{conflict.message}。覆盖将保留书架关联并清空旧检测结果。</p>
            <Button onClick={()=>setConflict(null)}>取消</Button>
            <Button onClick={()=>void submit(conflict.text,true)}>覆盖并导入</Button>
          </div>}
          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-[rgb(var(--ux-danger-rgb)_/_0.35)] bg-[rgb(var(--ux-danger-rgb)_/_0.10)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--ux-danger)]">
              <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="break-words">{error}</span>
            </div>
          )}

          {result && (
            <div className="space-y-3 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.60)] p-4">
              <div className="flex items-center gap-2 text-sm font-medium text-[var(--ux-ink)]">
                <CheckCircle2 className="h-4 w-4 text-[var(--ux-mint)]" />
                导入结果：成功 {result.imported.length} 个
              </div>
              {result.imported.map((src) => (
                <div
                  key={src.id}
                  className="rounded-xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-rgb)_/_0.70)] p-3"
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

        <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--ux-line)] px-4 py-3 md:px-6 md:py-4">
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