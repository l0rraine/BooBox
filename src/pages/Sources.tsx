import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  AlertCircle,
  ChevronDown,
  CheckCircle2,
  ClipboardPaste,
  Globe,
  ImageUp,
  Link2,
  Loader2,
  Plus,
  QrCode,
  XCircle,
} from "lucide-react";
import { Sheet } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/controls";
import { api } from "@/lib/api";
import { cleanError, cn } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import type { ImportResult, SourceRecord } from "@/lib/types";

type ImportMode = "paste" | "url" | "qr";

const IMPORT_TITLES: Record<ImportMode, string> = {
  paste: "粘贴 JSON 导入",
  url: "读取 URL 导入",
  qr: "扫码导入书源",
};

const IMPORT_DESCS: Record<ImportMode, string> = {
  paste: "支持 BooBox 原生规则与 Legado 书源 JSON，导入后自动转换。",
  url: "从远程地址拉取 JSON 文本后导入，适合书源合集订阅链接。",
  qr: "选择二维码图片识别书源链接，或直接粘贴二维码里的内容。",
};

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url.replace(/^https?:\/\//, "").split("/")[0] || url;
  }
}

function guardModeOf(s: SourceRecord): "inherit" | "auto" | "ask" | "off" {
  return s.rule.guardMode ?? "inherit";
}

export function SourcesPage() {
  const navigate = useNavigate();
  const sources = useAppStore((s) => s.sources);
  const sourcesLoaded = useAppStore((s) => s.sourcesLoaded);
  const refreshSources = useAppStore((s) => s.refreshSources);

  const [filter, setFilter] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [mode, setMode] = useState<ImportMode>("paste");
  const [pasteText, setPasteText] = useState("");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [qrText, setQrText] = useState("");
  const [qrNote, setQrNote] = useState("");
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const qrInputRef = useRef<HTMLInputElement>(null);

  const enabledCount = sources.filter((s) => s.enabled).length;
  const okCount = sources.filter((s) => s.enabled && s.testOk === true).length;

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return sources;
    return sources.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.url.toLowerCase().includes(q) ||
        (s.rule.format || "").toLowerCase().includes(q),
    );
  }, [sources, filter]);

  // 点击页面其他位置时关闭下拉
  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [menuOpen]);

  const openImport = (m: ImportMode) => {
    setMenuOpen(false);
    setMode(m);
    setResult(null);
    setQrNote("");
    setQrText("");
    setImportOpen(true);
  };

  const toggleEnabled = async (s: SourceRecord, enabled: boolean) => {
    setTogglingId(s.id);
    try {
      await api.setSourceEnabled(s.id, enabled);
      await refreshSources();
      toast.success(`${s.name} 已${enabled ? "启用" : "停用"}`);
    } catch (e) {
      toast.error("操作失败", cleanError(e));
    } finally {
      setTogglingId(null);
    }
  };

  const doImportPayload = async (payload: string, closeAfter = false) => {
    const text = payload.trim();
    if (!text) {
      toast.error("内容为空", "请先粘贴书源 JSON 或地址");
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      let body = text;
      // 智能识别：纯网址 → 先抓取远程书源文本
      if (/^https?:\/\/\S+$/i.test(text)) {
        body = await api.fetchSourceText(text);
      }
      const res = await api.importLegadoSource(body);
      setResult(res);
      await refreshSources();
      if (res.imported.length > 0) {
        toast.success(`已导入 ${res.imported.length} 个书源`, res.errors.length > 0 ? `${res.errors.length} 项失败` : undefined);
        if (closeAfter) setImportOpen(false);
      } else if (res.errors.length > 0) {
        toast.error("导入失败", res.errors[0]);
      } else {
        toast.info("没有可导入的书源", res.skipped[0] ?? "内容已存在或被跳过");
      }
    } catch (e) {
      toast.error("导入失败", cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  const doImportUrl = async () => {
    const u = url.trim();
    if (!u) return;
    setBusy(true);
    setResult(null);
    try {
      const text = await api.fetchSourceText(u);
      const res = await api.importLegadoSource(text);
      setResult(res);
      await refreshSources();
      if (res.imported.length > 0) toast.success(`已导入 ${res.imported.length} 个书源`);
      else if (res.errors.length > 0) toast.error("导入失败", res.errors[0]);
      else toast.info("没有可导入的书源", res.skipped[0] ?? "内容已存在");
    } catch (e) {
      toast.error("网址导入失败", cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  /** 扫码导入：优先用浏览器内置 BarcodeDetector 识别二维码图片；不支持时引导粘贴二维码内容 */
  const decodeQrFile = async (file: File) => {
    setQrNote("");
    const BD = (window as unknown as {
      BarcodeDetector?: new (o?: { formats: string[] }) => { detect: (src: ImageBitmapSource) => Promise<{ rawValue: string }[]> };
    }).BarcodeDetector;
    if (!BD) {
      setQrNote("当前系统不支持图片识码，请在扫码后把二维码里的链接或文本粘贴到下方直接导入。");
      return;
    }
    setBusy(true);
    try {
      const bitmap = await createImageBitmap(file);
      const detector = new BD({ formats: ["qr_code"] });
      const codes = await detector.detect(bitmap);
      bitmap.close?.();
      if (codes.length === 0) {
        setQrNote("图片里没有识别到二维码，请换一张更清晰的图片。");
        return;
      }
      const raw = codes[0].rawValue.trim();
      setQrText(raw);
      await doImportPayload(raw, false);
    } catch (e) {
      setQrNote(`识别失败：${cleanError(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page-enter">
      <header className="mb-5 flex items-start justify-between gap-3 md:mb-8">
        <div>
          <p className="mb-1 text-[11px] font-medium tracking-[0.18em] text-[var(--ux-ink-3)] md:hidden">
            书巢 · BooBox
          </p>
          <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-[var(--ux-ink)] md:text-[32px]">书源</h1>
          <p className="mt-1.5 text-[13px] text-[var(--ux-ink-2)]">
            <span className="text-[16px] font-semibold tabular-nums text-[var(--ux-accent)]">{enabledCount}</span> 个已启用 · 共 {sources.length} 个 · {okCount} 个已验证可用
          </p>
        </div>
        <div className="relative shrink-0" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            className="inline-flex h-10 items-center gap-1.5 rounded-full bg-[var(--ux-accent)] px-4 text-sm font-medium text-[var(--ux-on-accent)] transition-transform active:scale-[0.98]"
          >
            <Plus className="h-4 w-4" />
            导入
            <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", menuOpen && "rotate-180")} />
          </button>
          {menuOpen && (
            <div
              role="menu"
              className="absolute right-0 top-full z-40 mt-2 w-44 overflow-hidden rounded-[18px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-1.5 shadow-[var(--ux-shadow-float)]"
            >
              {(
                [
                  ["paste", "粘贴 JSON", ClipboardPaste],
                  ["url", "读取 URL", Link2],
                  ["qr", "扫码导入", QrCode],
                ] as const
              ).map(([k, label, Icon]) => (
                <button
                  key={k}
                  type="button"
                  role="menuitem"
                  onClick={() => openImport(k)}
                  className="flex w-full items-center gap-2.5 rounded-[13px] px-3 py-2.5 text-left text-[13px] font-medium text-[var(--ux-ink)] transition-colors hover:bg-[var(--ux-surface-2)]"
                >
                  <Icon className="h-4 w-4 text-[var(--ux-accent)]" />
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      </header>

      {/* 筛选 */}
      {sources.length > 0 && (
        <div className="mb-3.5">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="筛选书源名称或域名"
            className="h-10 w-full rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] px-4 text-[13px] outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)] md:max-w-sm"
          />
        </div>
      )}

      {/* 列表 */}
      {!sourcesLoaded ? (
        <div className="grid gap-2.5 md:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-[76px] animate-pulse rounded-[20px] bg-[var(--ux-surface-3)]" />
          ))}
        </div>
      ) : sources.length === 0 ? (
        <div className="paper-card flex flex-col items-center px-6 py-12 text-center">
          <div className="grid h-14 w-14 place-items-center rounded-[20px] bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
            <Globe className="h-6 w-6" />
          </div>
          <h3 className="mt-4 text-[15px] font-semibold text-[var(--ux-ink)]">还没有书源</h3>
          <p className="mt-1.5 max-w-xs text-[13px] leading-relaxed text-[var(--ux-ink-2)]">
            粘贴 Legado / BooBox 书源 JSON，或从网址订阅导入，导入后就能搜索与阅读。
          </p>
          <button
            type="button"
            onClick={() => openImport("paste")}
            className="mt-5 h-10 rounded-full bg-[var(--ux-accent)] px-5 text-sm font-medium text-[var(--ux-on-accent)]"
          >
            导入第一个书源
          </button>
        </div>
      ) : visible.length === 0 ? (
        <div className="paper-card px-6 py-10 text-center text-sm text-[var(--ux-ink-2)]">没有匹配「{filter}」的书源</div>
      ) : (
        <div className="grid gap-2.5 md:grid-cols-2">
          {visible.map((s) => {
            const mode = guardModeOf(s);
            return (
              <div
                key={s.id}
                role="button"
                tabIndex={0}
                onClick={() => navigate(`/sources/${s.id}`)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") navigate(`/sources/${s.id}`);
                }}
                className={cn(
                  "flex cursor-pointer items-center gap-3 rounded-[20px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-3.5 text-left transition-colors hover:border-[rgb(var(--ux-accent-rgb)/0.4)]",
                  !s.enabled && "opacity-60",
                )}
              >
                <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[14px] bg-[var(--ux-accent-soft)] text-[15px] font-semibold text-[var(--ux-accent)]">
                  {s.name.trim().charAt(0) || <Globe className="h-[19px] w-[19px]" />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[14px] font-semibold text-[var(--ux-ink)]">{s.name}</span>
                    {s.enabled &&
                      (s.testOk === true ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-[rgb(var(--ux-mint-rgb)/0.12)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ux-mint)]">
                          <CheckCircle2 className="h-2.5 w-2.5" />
                          可用
                        </span>
                      ) : s.testOk === false ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-[rgb(var(--ux-danger-rgb)/0.12)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ux-danger)]">
                          <XCircle className="h-2.5 w-2.5" />
                          异常
                        </span>
                      ) : null)}
                    {mode !== "inherit" && (
                      <span className="rounded-full bg-[var(--ux-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ux-accent)]">
                        {mode === "auto" ? "自动验证" : mode === "ask" ? "询问验证" : "禁用验证"}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-[11px] text-[var(--ux-ink-3)]">{hostOf(s.url)}</p>
                </div>
                <div onClick={(e) => e.stopPropagation()} className="shrink-0">
                  <Switch
                    checked={s.enabled}
                    disabled={togglingId === s.id}
                    onCheckedChange={(v) => void toggleEnabled(s, v)}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 导入弹层 */}
      <Sheet
        open={importOpen}
        onClose={() => {
          if (!busy) setImportOpen(false);
        }}
        title={IMPORT_TITLES[mode]}
        description={IMPORT_DESCS[mode]}
      >
        {mode === "paste" && (
          <div>
            <textarea
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              rows={8}
              placeholder="粘贴书源 JSON（单个对象或数组），也可以直接粘贴一个 http(s) 书源订阅地址"
              className="w-full resize-none rounded-[18px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] p-3.5 font-mono text-xs leading-relaxed text-[var(--ux-ink)] outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
            />
            <button
              type="button"
              disabled={busy || !pasteText.trim()}
              onClick={() => void doImportPayload(pasteText)}
              className="mt-3 inline-flex h-11 w-full items-center justify-center gap-2 rounded-full bg-[var(--ux-accent)] text-sm font-medium text-[var(--ux-on-accent)] disabled:opacity-40"
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              {busy ? "正在解析导入…" : "解析并导入"}
            </button>
          </div>
        )}

        {mode === "url" && (
          <div>
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && url.trim() && !busy) void doImportUrl();
              }}
              placeholder="https://example.com/sources.json"
              className="h-12 w-full rounded-[16px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-4 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
            />
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
              从远程地址拉取 JSON 文本后导入，适合书源合集订阅链接。
            </p>
            <button
              type="button"
              disabled={busy || !url.trim()}
              onClick={() => void doImportUrl()}
              className="mt-3 inline-flex h-11 w-full items-center justify-center gap-2 rounded-full bg-[var(--ux-accent)] text-sm font-medium text-[var(--ux-on-accent)] disabled:opacity-40"
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              {busy ? "正在获取并导入…" : "读取并导入"}
            </button>
          </div>
        )}

        {mode === "qr" && (
          <div>
            <input
              ref={qrInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void decodeQrFile(f);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => qrInputRef.current?.click()}
              className="flex w-full flex-col items-center justify-center gap-2 rounded-[20px] border border-dashed border-[var(--ux-line-2)] bg-[var(--ux-surface-2)] py-8 text-[var(--ux-ink-2)]"
            >
              {busy ? <Loader2 className="h-6 w-6 animate-spin text-[var(--ux-accent)]" /> : <ImageUp className="h-6 w-6 text-[var(--ux-accent)]" />}
              <span className="text-xs font-medium">{busy ? "正在识别二维码…" : "选择二维码图片识别"}</span>
            </button>
            {qrNote && (
              <p className="mt-2 flex items-start gap-1.5 rounded-[14px] bg-[rgb(var(--ux-warn-rgb)/0.1)] px-3 py-2 text-[11px] leading-relaxed text-[var(--ux-warn)]">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                {qrNote}
              </p>
            )}
            <div className="mt-3">
              <p className="mb-1.5 text-[11px] text-[var(--ux-ink-3)]">也可以把二维码里的书源链接 / 文本粘贴到这里：</p>
              <div className="flex gap-2">
                <input
                  value={qrText}
                  onChange={(e) => setQrText(e.target.value)}
                  placeholder="二维码内容或订阅地址"
                  className="h-10 min-w-0 flex-1 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3 text-xs outline-none focus:border-[var(--ux-accent)]"
                />
                <button
                  type="button"
                  disabled={busy || !qrText.trim()}
                  onClick={() => void doImportPayload(qrText)}
                  className="h-10 shrink-0 rounded-full bg-[var(--ux-ink)] px-4 text-xs font-medium text-[var(--ux-page)] disabled:opacity-40"
                >
                  导入
                </button>
              </div>
            </div>
          </div>
        )}

        {result && (
          <div className="mt-4 rounded-[18px] bg-[var(--ux-surface-2)] p-3.5">
            <p className="text-xs font-semibold text-[var(--ux-ink)]">
              导入结果：成功 {result.imported.length} · 跳过 {result.skipped.length} · 失败 {result.errors.length}
            </p>
            {result.imported.length > 0 && (
              <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-[var(--ux-mint)]">
                {result.imported.map((r) => r.name).join("、")}
              </p>
            )}
            {result.skipped.length > 0 && (
              <ul className="mt-1.5 space-y-0.5 text-[11px] text-[var(--ux-ink-2)]">
                {result.skipped.slice(0, 3).map((s, i) => (
                  <li key={i}>跳过：{s}</li>
                ))}
              </ul>
            )}
            {result.errors.length > 0 && (
              <ul className="mt-1.5 space-y-0.5 text-[11px] text-[var(--ux-danger)]">
                {result.errors.slice(0, 3).map((s, i) => (
                  <li key={i} className="break-words">{s}</li>
                ))}
              </ul>
            )}
            {result.imported.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setImportOpen(false);
                  setPasteText("");
                  setUrl("");
                  setResult(null);
                }}
                className="mt-3 h-9 w-full rounded-full bg-[var(--ux-accent)] text-xs font-medium text-[var(--ux-on-accent)]"
              >
                完成
              </button>
            )}
          </div>
        )}
      </Sheet>
    </div>
  );
}
