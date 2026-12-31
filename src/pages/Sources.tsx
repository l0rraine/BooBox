import {SOURCE_TEST_ALL_KEY,useTests,verifyAll} from "@/store/sourceTests";
import { isActiveBackgroundTask, useBackgroundTasks } from "@/store/backgroundTasks";
import { toggleProgress } from "@/store/backgroundTips";
import {ConfirmDialog} from "@/components/ConfirmDialog";
import { InlineTaskTip } from "@/components/InlineTaskTip";
import { useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  AlertCircle,
  ChevronDown,
  ClipboardPaste,
  Globe,
  ImageUp,
  Link2,
  Loader2,
  Plus,
  QrCode,
  Search as SearchIcon,
  X,
} from "lucide-react";
import { SourceStatusIcon } from "@/components/SourceStatus";
import { Sheet } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/controls";
import { api } from "@/lib/api";
import { cleanSourceError, cn } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import type { ImportResult, SourceRecord } from "@/lib/types";

async function readCode(image: ImageBitmap | HTMLVideoElement) {
  const { default: decode } = await import("jsqr");
  const [w, h] = image instanceof HTMLVideoElement
    ? [image.videoWidth, image.videoHeight] : [image.width, image.height];
  if (!w || !h) return;
  const scale = Math.min(1, 960 / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return decode(frame.data, frame.width, frame.height)?.data.trim();
}

type ImportMode = "paste" | "url" | "qr";

const IMPORT_TITLES: Record<ImportMode, string> = {
  paste: "粘贴 JSON 导入",
  url: "读取 URL 导入",
  qr: "扫码导入书源",
};

const IMPORT_DESCS: Record<ImportMode, string> = {
  paste: "支持 BooBox 原生规则与 Legado 书源 JSON，导入后自动转换。",
  url: "从远程地址拉取 JSON 文本后导入，适合书源合集订阅链接。",
  qr: "扫描二维码、选择图片或粘贴内容，确认后导入。",
};

const segmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

function initial(name: string) {
  const value = name.trim();
  return segmenter?.segment(value).containing(0)?.segment ?? Array.from(value)[0];
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url.replace(/^https?:\/\//, "").split("/")[0] || url;
  }
}

// 让每条列表历史记录保留各自的筛选、导入顺序和位置，WebView 重建后也能恢复。
type ListPosition = {
  filter: string;
  status: number;
  recentImport: string[];
  id: string;
  offset: number;
  top: number;
};

// 按「校验通过 / 校验未通过 / 全部」分别记住各自的纵向滚动位置。
const sourceScrollByStatus: Record<number, number> = {};

export function SourcesPage() {
  const [serverProgress, setServerProgress] = useState<[number,number] | null>(null);
  const [fullCheck, setFullCheck] = useState(false);
  const [serverBase, setServerBase] = useState("");
  useEffect(() => {
    void api.sourceServerSettings().then(s => { setFullCheck(s.public && s.enabled); setServerBase(s.enabled ? (s.public ? s.publicBase : s.base) : ""); }).catch(() => setServerBase(""));
  }, []);
  const navigate = useNavigate();
  const sources = useAppStore((s) => s.sources);
  const sourcesLoaded = useAppStore((s) => s.sourcesLoaded);
  const refreshSources = useAppStore((s) => s.refreshSources);

  const location = useLocation();
  const listRef = useRef<HTMLDivElement>(null);
  const filterBarRef = useRef<HTMLDivElement>(null);
  const pendingScrollRef = useRef<number | null>(null);
  const restore: ListPosition | undefined = location.state?.sourceList;
  const [pending,setPending] = useState<{body:string;message:string}|null>(null);
  const [status,setStatus] = useState(restore?.status ?? 1);
  const fallbackAllRef = useRef(false);
  useEffect(() => {
    if (fallbackAllRef.current || restore || !sourcesLoaded || !sources.length) return;
    fallbackAllRef.current = true;
    if (status === 1 && !sources.some((s) => s.testOk === true)) setStatus(0);
  }, [restore, sourcesLoaded, sources, status]);
  const tests = useTests();
  const sourceTestTask = useBackgroundTasks((s) =>
    [...s.tasks].reverse().find((task) => task.key === SOURCE_TEST_ALL_KEY && isActiveBackgroundTask(task)));
  const [filter, setFilter] = useState(restore?.filter ?? "");
  // 最近一次导入的书源 id：导入后切到「校验未通过」并把它们排在该分类第一位。
  const [recentImport, setRecentImport] = useState<string[]>(restore?.recentImport ?? []);
  useLayoutEffect(() => {
    const list = listRef.current;
    const main = list?.closest("main");
    if (!list || !main) return;
    if (!restore || !sourcesLoaded) {
      main.scrollTop = 0;
      return;
    }
    // 校验改变分类时原行会消失，此时保留原滚动值，避免最后一行消失时多跳一行。
    const anchor = Array.from(list.querySelectorAll<HTMLElement>("[data-source-id]"))
      .find(row => row.dataset.sourceId === restore.id);
    main.scrollTop = anchor
      ? anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - restore.offset
      : restore.top;
    sourceScrollByStatus[restore.status] = main.scrollTop;
  }, [restore, sourcesLoaded]);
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

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    // 两类：校验通过（testOk === true）与校验未通过（false 或尚未检测）。
    const list = status === 1
      ? sources.filter((x) => x.testOk === true)
      : status === 2
        ? sources.filter((x) => x.testOk !== true)
        : sources;
    const filtered = q ? list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.url.toLowerCase().includes(q) ||
        (s.rule.format || "").toLowerCase().includes(q),
    ) : list;
    // 导入后把新导入的书源排到「校验未通过」的第一位（按导入顺序）。
    if (status === 2 && recentImport.length) {
      const rank = new Map(recentImport.map((id, i) => [id, i] as const));
      return [...filtered].sort((a, b) =>
        (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
    }
    return filtered;
  }, [sources, filter, status, recentImport]);

  // 切换分类后，等新分类的书源列表渲染完成，再恢复该分类自己的滚动位置。
  useLayoutEffect(() => {
    const pending = pendingScrollRef.current;
    if (pending === null) return;
    const main = listRef.current?.closest("main");
    if (!main) return;
    pendingScrollRef.current = null;
    main.scrollTop = pending;
    sourceScrollByStatus[status] = main.scrollTop;
  }, [status, visible]);

  function selectStatus(next: number, forceTop = false) {
    if (next === status && !forceTop) return;
    const main = listRef.current?.closest("main");
    const current = main?.scrollTop ?? 0;
    sourceScrollByStatus[status] = current;
    const bar = filterBarRef.current;
    // 筛选栏已经吸顶时，未访问过的新分类沿用当前滚动位置，不跳回顶部露出页头。
    const sticky = !!main && current > 0 && !!bar
      && bar.getBoundingClientRect().top <= main.getBoundingClientRect().top + 1;
    const saved = sourceScrollByStatus[next];
    const target = forceTop ? 0 : (saved ?? (sticky ? current : 0));
    sourceScrollByStatus[next] = target;
    pendingScrollRef.current = target;
    setStatus(next);
  }

  function openSource(index: number, row: HTMLElement) {
    const list = listRef.current;
    const main = list?.closest("main");
    if (list && main) {
      const sourceList: ListPosition = {
        filter, status, recentImport,
        id: visible[index].id,
        offset: row.getBoundingClientRect().top - list.getBoundingClientRect().top - main.scrollTop,
        top: main.scrollTop,
      };
      // 在 push 详情前同步更新当前记录，保留路由的 key 和 idx。
      const state = window.history.state;
      window.history.replaceState({ ...state, usr: { ...location.state, sourceList } }, "");
    }
    navigate(`/sources/${visible[index].id}`, { state: { fromSourceList: true } });
  }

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
      toast.error("操作失败", cleanSourceError(e));
    } finally {
      setTogglingId(null);
    }
  };

  const doImportPayload = async (payload: string, overwrite=false) => {
    let text = payload.trim();
    if (/^legado:\/\/import\/booksource\?/i.test(text)) {
      text = new URLSearchParams(text.split("?")[1]).get("src") ?? "";
    };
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
      const res = await api.importLegadoSource(body,overwrite,setServerProgress).catch(e=>{
        const msg = cleanSourceError(e);
        if (!msg.startsWith("OVERWRITE:")) throw e;
        setPending({body,message:msg.slice(10)}); return null;
      });
      if (!res) return;
      setResult(res.imported.length ? null : res);
      await refreshSources();
      if (res.imported.length > 0) {
        // 新导入的书源尚未校验：切到「校验未通过」并把它们排到该分类第一位。
        setRecentImport(res.imported.map((item) => item.id));
        selectStatus(2, true);
        setFilter("");
        const notices = [];
        const verified = res.imported.filter(item => item.report?.summary?.[0]?.startsWith("服务器四阶段校验通过")).length;
        if (verified) notices.push(`服务器校验通过 ${verified} 个`);
        if (res.localFallback) notices.push("公共校验未完成，剩余书源已在本机转换");
        if (res.errors.length) notices.push(`${res.errors.length} 项失败`);
        if (res.skipped.length) notices.push(`跳过 ${res.skipped.length} 项`);
        const disabled = res.imported.filter(item => item.enabled === false).length;
        if (disabled) notices.push(`${disabled} 个未启用，请查看书源详情`);
        toast.success(`已导入 ${res.imported.length} 个书源`, notices.join(" · ") || undefined);
        setImportOpen(false);
        setPasteText("");
        setUrl("");
        setQrText("");
      } else if (res.errors.length > 0) {
        toast.error("导入失败", cleanSourceError(res.errors[0]));
      } else {
        toast.info("没有可导入的书源", res.skipped[0] ?? "内容已存在或被跳过");
      }
    } catch (e) {
      toast.error("导入失败", cleanSourceError(e));
    } finally {
      setBusy(false);
      setServerProgress(null);
    }
  };

  const doImportUrl = () => doImportPayload(url);
  const [scanning, setScanning] = useState(false);
  const preview = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!scanning || !importOpen || pending || mode !== "qr") return;
    let stopped = false;
    let stream: MediaStream | undefined;
    let timer: number | undefined;
    const stop = () => stream?.getTracks().forEach(track => track.stop());
    const scan = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } } });
        if (stopped || !preview.current) return stop();
        const video = preview.current;
        video.srcObject = stream;
        await video.play();
        const frame = async () => {
          if (stopped) return;
          const code = await readCode(video);
          if (stopped) return;
          if (code) {
            setScanning(false);
            setQrText(code);
          } else timer = window.setTimeout(() => void frame().catch(fail), 200);
        };
        await frame();
      } catch { fail(); }
    };
    function fail() {
      if (stopped) return;
      setScanning(false);
      setQrNote("无法使用相机，请检查相机权限或选择二维码图片。");
    }
    void scan();
    return () => { stopped = true; clearTimeout(timer); stop(); };
  }, [scanning, mode, importOpen,pending]);

  const decodeQrFile = async (file: File) => {
    setQrNote("");
    setBusy(true);
    try {
      const bitmap = await createImageBitmap(file);
      try {
        const raw = await readCode(bitmap);
        if (raw) setQrText(raw);
        else setQrNote("未识别到二维码，请换一张更清晰的图片。");
      } finally { bitmap.close(); }
    } catch (e) {
      setQrNote(cleanSourceError(e));
    } finally { setBusy(false); }
  };

  return (
    <div ref={listRef} className={restore ? undefined : "page-enter"}>
      <header className="mb-4 flex items-start justify-between gap-3 md:mb-8">
        <div className="min-w-0">
          <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-[var(--ux-ink)] md:text-[32px]">书源</h1>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ux-ink-2)]">导入、校验与管理书源，让搜索与阅读有更多选择</p>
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
              className="absolute right-0 top-full z-[55] mt-2 w-44 overflow-hidden rounded-[18px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-1.5 shadow-[var(--ux-shadow-float)]"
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

      <ConfirmDialog open={!!pending} onOpenChange={v=>!v&&setPending(null)} title="覆盖已有书源？"
        description={(pending?.message ?? "")+"。将替换规则并清空旧检测结果，保留书架关联和启用状态。取消则本次全部不导入。"}
        confirmLabel="覆盖并导入" onConfirm={()=>{if (pending) void doImportPayload(pending.body,true);setPending(null);}}/>
      {/* 筛选 */}
      {sources.length > 0 && (
        <div ref={filterBarRef} className="sticky top-0 z-30 -mx-1 mb-3.5 bg-[var(--ux-page)] px-1 py-2">
          <div className="relative md:max-w-sm">
            <SearchIcon className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ux-ink-3)]" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="筛选书源名称或域名"
              className="h-10 w-full rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] pl-10 pr-9 text-[13px] outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
            />
            {filter && (
              <button
                type="button"
                aria-label="清空筛选"
                onClick={() => setFilter("")}
                className="absolute right-2 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded-full text-[var(--ux-ink-3)] hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
            {([
              { value: 0, label: "全部", count: sources.length },
              { value: 1, label: "校验通过", count: sources.filter((s) => s.testOk === true).length },
              { value: 2, label: "校验未通过", count: sources.filter((s) => s.testOk !== true).length },
            ] as const).map(({ value, label, count }) => (
              <button
                key={value}
                type="button"
                aria-pressed={status === value}
                className={cn(
                  "inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[13px] transition-colors",
                  status === value
                    ? "bg-[var(--ux-ink)] font-semibold text-[var(--ux-page)]"
                    : "bg-transparent font-medium text-[var(--ux-ink-2)] hover:bg-[var(--ux-surface-2)] hover:text-[var(--ux-ink)]",
                )}
                onClick={() => selectStatus(value)}
              >
                {label}
                <span className={cn("text-[11px] tabular-nums", status === value ? "opacity-65" : "opacity-55")}>
                  {count}
                </span>
              </button>
            ))}
            <InlineTaskTip anchor="sources-test-all" task={sourceTestTask} align="right" className="ml-auto">
              <button
                className="py-2 font-semibold text-[var(--ux-accent)] disabled:opacity-50"
                disabled={!sourceTestTask && (tests.manual || busy)}
                title={sourceTestTask ? "点击查看后台检测进度" : undefined}
                onClick={() => {
                  if (sourceTestTask) {
                    toggleProgress("sources-test-all");
                    return;
                  }
                  void verifyAll();
                }}
              >
                {sourceTestTask && <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" />}
                {sourceTestTask
                  ? sourceTestTask.status === "queued"
                    ? "检测任务已排队"
                    : "检测中 "+tests.done+"/"+tests.total
                  : tests.total ? "检测中 "+tests.done+"/"+tests.total : "检测全部书源"}</button>
            </InlineTaskTip>
          </div>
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
        <div className="paper-card px-6 py-10 text-center text-sm text-[var(--ux-ink-2)]">
          {filter.trim() ? `没有匹配「${filter}」的书源` : "当前分类下没有书源"}
        </div>
      ) : (
        <div className="grid gap-2.5 md:grid-cols-2">
          {visible.map((s, index) => {
            return (
              <div
                key={s.id}
                data-source-id={s.id}
                role="button"
                tabIndex={0}
                onClick={e => openSource(index, e.currentTarget)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && e.target === e.currentTarget) openSource(index, e.currentTarget);
                }}
                className="flex cursor-pointer items-center gap-3 rounded-[20px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-3.5 text-left transition-colors hover:border-[rgb(var(--ux-accent-rgb)/0.4)]"
              >
                <span style={{ fontFamily: 'system-ui, "Segoe UI Emoji", "Noto Color Emoji"' }} className={cn("grid h-11 w-11 shrink-0 place-items-center rounded-[14px] bg-[var(--ux-accent-soft)] text-[15px] font-semibold text-[var(--ux-accent)]", !s.enabled && "opacity-55")}>
                  {initial(s.name) || <Globe className="h-[19px] w-[19px]" />}
                </span>
                <div className={cn("min-w-0 flex-1", !s.enabled && "opacity-60")}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[14px] font-semibold text-[var(--ux-ink)]">{s.name}</span>
                    {s.enabled &&
                      (s.testOk === true ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-[rgb(var(--ux-mint-rgb)/0.12)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ux-mint)]">
                          <SourceStatusIcon passed className="h-2.5 w-2.5" />
                          校验通过
                        </span>
                      ) : s.testOk === false ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-[rgb(var(--ux-danger-rgb)/0.12)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ux-danger)]">
                          <SourceStatusIcon passed={false} className="h-2.5 w-2.5" />
                          校验失败
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-[rgb(var(--ux-warn-rgb)/0.12)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ux-warn)]">
                          <SourceStatusIcon passed={false} className="h-2.5 w-2.5" />
                          未检测
                        </span>
                      ))}
                  </div>
                  <p className="mt-0.5 truncate text-[11px] text-[var(--ux-ink-3)]">{hostOf(s.url)}</p>
                  <p className="mt-0.5 text-[10px] text-[var(--ux-ink-3)]">{new Date(s.createdAt).toLocaleDateString()} 导入</p>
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
        open={importOpen && !pending}
        onClose={() => {
          if (!busy) { setScanning(false); setImportOpen(false); }
        }}
        title={IMPORT_TITLES[mode]}
        description={IMPORT_DESCS[mode] + (serverBase ? ` Legado 规则将发送至 ${serverBase} ${fullCheck ? "逐个转换并联网校验" : "转换"}。` : "")}
      >
        {busy && serverProgress && (
          <p role="status" className="mb-3 text-sm text-[var(--ux-accent)]">
            服务器正在转换并校验第 {serverProgress[0]} / {serverProgress[1]} 个书源
          </p>
        )}
        {mode === "paste" && (
          <div>
            <textarea
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              rows={6} style={{ height: "clamp(80px, 26dvh, 200px)" }}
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
            {scanning && <video ref={preview} muted playsInline autoPlay className="mb-2 h-[28dvh] w-full rounded-2xl bg-black object-contain" />}
            <button disabled={busy} className="mb-3 h-11 w-full rounded-full bg-[var(--ux-accent)] text-sm text-[var(--ux-on-accent)]"
              onClick={() => { setQrNote(""); setQrText(""); setScanning(!scanning); }}>
              {scanning ? "关闭相机" : "打开相机扫码"}
            </button>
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
              disabled={busy || scanning}
              onClick={() => qrInputRef.current?.click()}
              className="flex w-full flex-col items-center justify-center gap-2 rounded-[20px] border border-dashed border-[var(--ux-line-2)] bg-[var(--ux-surface-2)] py-3 text-[var(--ux-ink-2)]"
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
                  disabled={busy || scanning || !qrText.trim()}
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
          </div>
        )}
      </Sheet>
    </div>
  );
}
