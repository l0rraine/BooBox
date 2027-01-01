import { describeSourceAccess } from "@/lib/sourceAccess";
import {selectWord,deleteWord,keywordFor,lastTest,useTests,verifySource} from "@/store/sourceTests";
import {repairPrompt} from "@/lib/repairPrompt";
import { useCallback, useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import {
  ScrollText, Copy, Pencil, Plus, AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  CircleHelp,
  ChevronDown,
  Loader2,
  LogIn,
  Minus,
  Play,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Trash2,
  XCircle,
} from "lucide-react";
import { copyText } from "@/lib/copyText";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { InlineTaskTip } from "@/components/InlineTaskTip";
import { LoginDialog } from "@/components/LoginDialog";
import { SegmentedControl, Switch } from "@/components/ui/controls";
import { Sheet, PromptSheet } from "@/components/ui/sheet";
import { SourceStatusIcon } from "@/components/SourceStatus";
import { api } from "@/lib/api";
import { truncateTestWord, verifyResultLabel } from "@/lib/sourceTestLabels";
import { storageSteps, timeoutLabel } from "@/lib/storageSteps";
import { cleanSourceError, cn, formatMs, formatRelativeTime } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { enqueueBackgroundTask, isActiveBackgroundTask, useBackgroundTasks } from "@/store/backgroundTasks";
import { revealIntro, toggleProgress } from "@/store/backgroundTips";
import { FAILURE_TOAST_DURATION_MS, toast } from "@/store/toast";
import { goBack } from "@/lib/backNavigation";
import type { Delivery, GuardMode, ShelfRefreshResult, SourceRecord, SourceTestResult, TestStep } from "@/lib/types";

const GUARD_MODES: { value: GuardMode; label: string }[] = [
  { value: "inherit", label: "跟随全局" },
  { value: "auto", label: "自动" },
  { value: "ask", label: "询问" },
  { value: "off", label: "禁用" },
];

function batchCatalogKey(sourceId: string, bookIds: Iterable<string>): string {
  return `catalog:books:${sourceId}:${[...bookIds].sort().join(",")}`;
}

type TestLogItem = {
  key: string;
  label: string;
  ok?: boolean;
  ms?: number;
  message?: string;
  details?: string[];
  pending?: boolean;
};

function rowsAfterFailure(steps: TestStep[]): TestLogItem[] {
  const failed = steps.findIndex((step) => !step.ok);
  return failed >= 0 ? steps.slice(0, failed + 1) : steps;
}

function runningLogRows(stages: string[], liveSteps: TestStep[]): TestLogItem[] {
  let current = "";
  for (const stage of stages) {
    if (stage === "开始校验") current = "开始校验";
    else if (stage === "等待人机验证" || stage === "等待书源授权") current = stage.slice(2);
    else if (stage.startsWith("验证窗口已关闭")) current = "校验中";
    else if (/^\d+\/\d+\s+/.test(stage)) current = stage.replace(/^\d+\/\d+\s+/, "");
  }
  const rows = rowsAfterFailure(liveSteps).map((step) => ({ ...step }));
  const failed = rows.some((row) => row.ok === false);
  const pendingLabel = failed ? "" : current;
  if (pendingLabel && !rows.some((row) => row.label === pendingLabel)) {
    rows.push({ key: `pending-${pendingLabel}`, label: pendingLabel, pending: true });
  }
  if (rows.length === 0) rows.push({ key: "pending-start", label: "开始校验", pending: true });
  return rows;
}

function runningTestLabel(stage: string) {
  if (stage === "等待人机验证") return "正在验证…";
  if (stage === "等待书源授权") return "等待书源授权…";
  if (stage.includes("搜索")) return "正在搜索…";
  if (stage.includes("详情")) return "正在获取详情…";
  if (stage.includes("目录")) return "正在获取目录…";
  if (stage.includes("正文")) return "正在获取正文…";
  return "正在校验…";
}

function TestLogRow({
  label, ok = false, pending = false, ms, message, details = [],
}: {
  label: string;
  ok?: boolean;
  pending?: boolean;
  ms?: number | null;
  message?: string;
  details?: string[];
}) {
  const [showDetails, setShowDetails] = useState(false);
  return (
    <div data-log-step={label} className="flex items-start gap-2.5">
      {pending ? (
        <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[var(--ux-accent)]" />
      ) : ok ? (
        <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ux-mint)]" />
      ) : (
        <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ux-danger)]" />
      )}
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 text-xs font-medium text-[var(--ux-ink)]">
          {label}
          {!!details.length && <button type="button" aria-label={label + "详情"} aria-expanded={showDetails}
            onClick={() => setShowDetails(!showDetails)} className="grid size-7 place-items-center text-[var(--ux-ink-2)]">
            <CircleHelp size={15}/>
          </button>}
          {ms != null && <span className="text-[10px] font-normal tabular-nums text-[var(--ux-ink-3)]">{formatMs(ms)}</span>}
        </p>
        {message && <p className="mt-0.5 break-words text-[11px] leading-relaxed text-[var(--ux-ink-2)]">{ok || pending ? message : cleanSourceError(message)}</p>}
        {showDetails && details.map((detail, index) => (
          <p key={index} className="mt-0.5 [overflow-wrap:anywhere] text-[11px] text-[var(--ux-ink-3)]">{detail}</p>
        ))}
      </div>
    </div>
  );
}



function NetworkAccess({ source }: { source: SourceRecord }) {
  const [access, setAccess] = useState<Awaited<ReturnType<typeof api.sourceAccess>>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const id = source.id;
  useEffect(() => {
    let active = true;
    let request = 0;
    const load = async () => {
      const index = ++request;
      try {
        const result = await api.sourceAccess(id);
        if (active && index === request) { setAccess(result); setError(""); }
      } catch (e) {
        if (active && index === request) { setAccess(undefined); setError(cleanSourceError(e)); }
      }
    };
    const subscription = listen<string>("source-access-changed", event => {
      if (event.payload === id) void load();
    }, { target: "main" });
    const initialLoad = () => { if (active) void load(); };
    void subscription.then(initialLoad, initialLoad);
    return () => { active = false; void subscription.then(off => off(), () => {}); };
  }, [id, source.updatedAt, refresh]);

  const revoke = async (origin?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.revokeSourceAccess(id, origin);
    } catch (e) { toast.error("撤销失败", cleanSourceError(e)); }
    finally { setBusy(false); setRefresh(n => n + 1); }
  };
  const revokeButton = (label: string, origin?: string) => (
    <button type="button" disabled={busy} onClick={() => void revoke(origin)}
      aria-label={origin ? `撤销对 ${origin} 的授权` : label}
      className="shrink-0 px-2 py-2 text-xs font-medium text-[var(--ux-accent)] disabled:opacity-50">{label}</button>
  );
  const { sites, globalTrust, anyTrust, recent } = describeSourceAccess(access);
  if (!error && !anyTrust && !recent.length && !access?.lastPrefetchDenial) return null;
  return <section className="mt-3 rounded-xl bg-[var(--ux-surface-2)] px-3 py-2">
    <div className="flex min-h-8 items-center justify-between gap-3">
      <h3 className="flex items-center gap-1.5 text-xs font-medium"><ShieldCheck size={15}/>
        {globalTrust ? "信任此书源的所有公网地址" : access?.allSites ? "允许全部阅读地址" : anyTrust ? "已授权访问" : "联网记录"}
      </h3>
      {(error || globalTrust || access?.allSites || sites.length > 1) && revokeButton("撤销全部")}
    </div>
    {error && <p role="alert" className="text-xs text-amber-600">{error}</p>}
    {access?.lastPrefetchDenial && <p className="break-all text-xs text-[var(--ux-ink-2)]">
      本次启动后最近一次预读受阻于 {access.lastPrefetchDenial}。可单独校验书源或手动打开对应章节确认权限。
    </p>}
    {globalTrust && <p className="text-xs text-[var(--ux-ink-2)]">含脚本补充请求、HTTPS 认证头和后台访问</p>}
    {sites.map(([site, scope]) => <div key={site} className="flex items-center justify-between gap-2 py-1 text-xs">
      <div className="min-w-0"><span className="break-all">{site}</span>
        <p className="mt-0.5 text-[var(--ux-ink-2)]">{scope}</p>
      </div>{revokeButton("撤销", site)}
    </div>)}
    {recent.length > 0 && <details className="py-1 text-xs text-[var(--ux-ink-2)]">
      <summary className="cursor-pointer">本次启动后最近请求的站点（{recent.length}）</summary>
      <ul className="mt-2 space-y-1">{recent.map(site => <li className="break-all" key={site}>{site}</li>)}</ul>
    </details>}
  </section>;
}

export function SourceDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const settings = useAppStore((s) => s.settings);
  const sources = useAppStore((s) => s.sources);
  const books = useAppStore((s) => s.books);
  const refreshSources = useAppStore((s) => s.refreshSources);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);

  const [source, setSource] = useState<SourceRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState(()=>keywordFor(id ?? ""));
  const [managing,setManaging] = useState(false);
  const [draft,setDraft] = useState<string|null>(null);
  const [choices,setChoices] = useState(false);
  const [expanded,setExpanded] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const {words,total,manual,activeId,stages,liveSteps} = useTests();
  const [testing, setTesting] = useState(false);
  const [timeoutBusy, setTimeoutBusy] = useState(false);
  const [testRes, setTestRes] = useState<SourceTestResult | null>(null);
  const [showRules, setShowRules] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [guardBusy, setGuardBusy] = useState(false);
  const [newName, setNewName] = useState<string | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [delivery, setDelivery] = useState<Delivery | null>(null);

  const [booksOpen, setBooksOpen] = useState(false);
  const [selectedBookIds, setSelectedBookIds] = useState<Set<string>>(new Set());
  const [targetSourceId, setTargetSourceId] = useState("");
  const [sourceChangeBusy, setSourceChangeBusy] = useState(false);
  const [batchMode, setBatchMode] = useState<"toc" | "source">("toc");

  const batchTask = useBackgroundTasks((s) => {
    const prefix = id ? `catalog:books:${id}:` : "";
    return [...s.tasks].reverse().find((task) => task.kind === "catalog" && task.key.startsWith(prefix));
  });
  const batchBusy = sourceChangeBusy || isActiveBackgroundTask(batchTask);
  const batchRunning = isActiveBackgroundTask(batchTask);
  const batchProgress = batchTask && batchTask.total > 0 ? { done: batchTask.done, total: batchTask.total } : null;

  const shelfBooks = useMemo(
    () => (source ? books.filter((b) => b.sourceId === source.id) : []),
    [books, source],
  );
  const otherSources = useMemo(
    () => (source ? sources.filter((s) => s.id !== source.id) : []),
    [sources, source],
  );

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const record=await api.getSource(id);
      setSource(record);
      if (record) setTestRes(lastTest(record));
      setDelivery(record?.report?.delivery ?? null);
      void api.checkSourceDelivery(id).then(setDelivery).catch(() => {});
    } catch (e) {
      setError(cleanSourceError(e));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    setChoices(false); setExpanded(false); setKeyword(keywordFor(id ?? "")); setTestRes(null);
    if (id) {
      try {
        if (localStorage.getItem(`boobox.loginOpen.${id}`) === "1") setLoginOpen(true);
      } catch { /* 忽略存储异常 */ }
    }
    void load();
  }, [load,id]);
  useEffect(()=>{ if (id && activeId===id) setExpanded(true); },[id,activeId]);
  useEffect(() => {
    if (!id) return;
    let off: (() => void) | undefined;
    void listen<{ sourceId?: string }>("source-login-updated", (event) => {
      if (event.payload?.sourceId !== id) return;
      void load();
      void refreshSources();
    }).then((unlisten) => { off = unlisten; });
    return () => { off?.(); };
  }, [id, load, refreshSources]);
  const live = sources.find(s=>s.id===id);
  useEffect(() => {
    if (!live || testing) return;
    setSource(live);
    setTestRes(lastTest(live));
  }, [live, testing]);

  const toggleEnabled = async (enabled: boolean) => {
    if (!source) return;
    try {
      await api.setSourceEnabled(source.id, enabled);
      await load();
      await refreshSources();
      toast.success(enabled ? "书源已启用" : "书源已停用", source.name);
    } catch (e) {
      toast.error("操作失败", cleanSourceError(e));
    }
  };

  const runTest = async () => {
    if (!source) return;
    if (!keyword) { setManaging(false); setChoices(true); setDraft(""); return; }
    setExpanded(true); setChoices(false);
    setTesting(true);
    setTestRes(null);
    try {
      const word = keyword.trim() || keywordFor(source.id);
      setKeyword(word);
      const res = await verifySource(source.id,word);
      setTestRes(res);
      if (res.ok) toast.success("校验通过", res.summary);
      else toast.error("校验失败", cleanSourceError(res.summary));
      void refreshSources().catch(e=>console.warn("刷新书源失败",e));
    } catch (e) {
      const summary = cleanSourceError(e);
      setTestRes({ ok:false, keyword, summary, totalMs:0, steps:[], sampleCover:null, sampleAuthor:null, sampleIntro:null, chapterSample:null });
      toast.error("校验失败", summary);
    } finally {
      setTesting(false);
    }
  };

  const chooseKeyword = (word: string) => {
    if (!source) return;
    selectWord(source.id, word);
    setKeyword(word);
    if (testRes?.keyword !== word) setTestRes(null);
  };

  const changeGuard = async (mode: GuardMode) => {
    if (!source) return;
    setGuardBusy(true);
    try {
      const next = await api.setSourceGuardMode(source.id, mode);
      setSource(next);
      await refreshSources();
      toast.success("网站人机验证已更新", GUARD_MODES.find((m) => m.value === mode)?.label);
    } catch (e) {
      toast.error("设置失败", cleanSourceError(e));
    } finally {
      setGuardBusy(false);
    }
  };

  const changeTimeout = async (ms: number | undefined) => {
    if (!source || ms === undefined || timeoutBusy) return;
    const systemTimeout = settings.timeoutMs ?? 30000;
    setTimeoutBusy(true);
    try {
      const next = await api.setSourceTimeout(source.id, ms === systemTimeout ? null : ms);
      setSource(next);
      await refreshSources();
    } catch (e) {
      toast.error("超时设置保存失败", cleanSourceError(e));
    } finally {
      setTimeoutBusy(false);
    }
  };

  const openBatch = () => {
    if (shelfBooks.length === 0) {
      toast.info("该书源下暂无书架书籍");
      return;
    }
    setSelectedBookIds(new Set(shelfBooks.map((b) => b.id)));
    setTargetSourceId(otherSources.find((s) => s.enabled)?.id ?? "");
    setBatchMode("toc");
    setBooksOpen(true);
  };

  const toggleBook = (bookId: string) => {
    setSelectedBookIds((prev) => {
      const next = new Set(prev);
      if (next.has(bookId)) next.delete(bookId);
      else next.add(bookId);
      return next;
    });
  };

  const allSelected = shelfBooks.length > 0 && selectedBookIds.size === shelfBooks.length;

  const runBatch = async () => {
    if (!source || !targetSourceId || selectedBookIds.size === 0) return;
    setSourceChangeBusy(true);
    try {
      const n = await api.batchChangeBookSource([...selectedBookIds], targetSourceId);
      await refreshSources();
      await refreshBookshelf();
      const targetName = sources.find((s) => s.id === targetSourceId)?.name ?? "";
      toast.success(`已为 ${n} 本书更换书源归属`, `目标书源：${targetName}（不重新搜索、不刷新目录）`);
      setBooksOpen(false);
    } catch (e) {
      toast.error("批量换源失败", cleanSourceError(e));
    } finally {
      setSourceChangeBusy(false);
    }
  };

  const runBatchRefresh = async () => {
    if (!source || selectedBookIds.size === 0) return;
    const verified = (sources.find((s) => s.id === source.id)?.testOk ?? source.testOk) === true;
    if (!verified) {
      toast.info("书源尚未通过校验", "请先完成书源校验，再批量更新目录");
      return;
    }
    const bookIds = [...selectedBookIds];
    const handle = enqueueBackgroundTask<ShelfRefreshResult>({
      kind: "catalog",
      key: batchCatalogKey(source.id, bookIds),
      presentation: "inline",
      title: `批量更新目录（${bookIds.length} 本）`,
      detail: "正在准备更新所选书籍的目录",
      total: bookIds.length,
      cancel: () => api.cancelCatalogRefresh(),
      run: async (ctx) => {
        const res = await api.refreshBooks(bookIds, true, (event) => {
          if (event.phase === "start" || event.phase === "progress") {
            ctx.progress(
              event.done,
              event.total,
              event.bookName ? `正在更新：${event.bookName}` : "正在更新目录",
            );
          }
        });
        if (ctx.cancelled) return res;
        await refreshBookshelf();
        if (res.failed.length > 0) {
          toast.error(
            `有 ${res.failed.length} 本目录更新失败`,
            res.failed.slice(0, 2).map((item) => `${item.name}：${item.error}`).join("；"),
            {
              durationMs: FAILURE_TOAST_DURATION_MS,
              details: res.failed.map((item) => ({ label: item.name, description: item.error })),
            },
          );
        } else {
          toast.success(
            `已更新 ${res.refreshed} 本书的目录`,
            `共 ${res.total} 本 · ${(res.ms / 1000).toFixed(1)}s`,
          );
        }
        return res;
      },
    });
    if (!handle) return;
    revealIntro("source-detail-batch");
    const res = await handle.done;
    if (!res) return;
    if (res.failed.length > 0) {
      setSelectedBookIds(new Set(res.failed.map((item) => item.bookId)));
    } else {
      setBooksOpen(false);
    }
  };

  const remove = async () => {
    if (!source) return;
    setDeleting(true);
    try {
      await api.deleteSource(source.id);
      await refreshSources();
      toast.success("已删除书源", source.name);
      if (location.state?.fromSourceList) navigate(-1);
      else navigate("/sources", { replace: true });
    } catch (e) {
      toast.error("删除失败", cleanSourceError(e));
    } finally {
      setDeleting(false);
    }
  };

  if (loading) {
    return (
      <div className="page-enter mx-auto max-w-2xl">
        <div className="h-8 w-24 animate-pulse rounded-full bg-[var(--ux-surface-3)]" />
        <div className="mt-4 h-44 animate-pulse rounded-[26px] bg-[var(--ux-surface-3)]" />
        <div className="mt-4 h-56 animate-pulse rounded-[26px] bg-[var(--ux-surface-3)]" />
      </div>
    );
  }

  if (error || !source) {
    return (
      <div className="page-enter mx-auto max-w-2xl">
        <button type="button" onClick={() => goBack(navigate, "/sources")} className="mb-4 inline-flex items-center gap-1.5 text-sm text-[var(--ux-ink-2)]">
          <ArrowLeft className="h-4 w-4" />
          返回书源
        </button>
        <div className="paper-card px-6 py-12 text-center">
          <AlertCircle className="mx-auto h-6 w-6 text-[var(--ux-danger)]" />
          <p className="mt-3 text-sm text-[var(--ux-ink-2)]">{error ?? "书源不存在"}</p>
        </div>
      </div>
    );
  }

  const mode: GuardMode = source.rule.guardMode ?? "inherit";
  const globalLabel = { auto: "自动识别", ask: "询问", off: "关闭" }[settings.globalGuardMode ?? "auto"];
  const rule = source.rule;
  const cookieCount = rule.cookies?.length ?? 0;
  const fmtField = (f: unknown): string => {
    if (f == null) return "";
    if (typeof f === "string") return f;
    return JSON.stringify(f);
  };
  const ruleRows: [string, string][] = (
    [
      ["搜索入口", rule.search?.url],
      ["搜索列表", rule.search?.list],
      ["书名规则", fmtField(rule.search?.name)],
      ["正文规则", fmtField(rule.content?.content)],
      ["脚本处理", rule.scripts ? "QuickJS · " + Object.keys(rule.scripts.fields).length + " 个字段" : undefined],
      ["正文获取", rule.frontGuard ? "专用适配" : rule.content?.render
        ? '动态网页 · ' + (rule.content.render.waitFor || rule.content.content.expr) +
          (rule.content.render.autoScroll ? ' · 自动滚动' : '') : "静态请求"],
      ["目录列表", rule.toc?.list],
      ["章节名规则", fmtField(rule.toc?.name)],
    ] as [string, string | undefined][]
  ).filter(([, v]) => Boolean(v)) as [string, string][];

  const runningTest = testing || activeId === source.id;
  const runningLabel = runningTestLabel(stages.at(-1) ?? "");
  const shownResult = testRes ?? lastTest(source);
  const settledOk = shownResult?.ok ?? source.testOk;
  const settledWord = shownResult?.keyword || keyword;
  const repairResult = !runningTest && testRes && !testRes.ok ? testRes : null;
  const systemTimeout = settings.timeoutMs ?? 30000;
  const timeoutValue = source.rule.timeoutMs ?? systemTimeout;
  const timeoutValues = [...new Set([...storageSteps.timeoutMs, systemTimeout, timeoutValue])].sort((a, b) => a - b);
  const timeoutIndex = timeoutValues.indexOf(timeoutValue);
  const previousTimeout = timeoutIndex > 0 ? timeoutValues[timeoutIndex - 1] : undefined;
  const nextTimeout = timeoutIndex < timeoutValues.length - 1 ? timeoutValues[timeoutIndex + 1] : undefined;
  const sameTimeoutAsSystem = timeoutValue === systemTimeout;

  return (
    <div className="page-enter mx-auto max-w-2xl">
      <button
        type="button"
        onClick={() => goBack(navigate, "/sources")}
        className="mb-4 inline-flex items-center gap-1.5 text-sm font-medium text-[var(--ux-ink-2)] hover:text-[var(--ux-ink)]"
      >
        <ArrowLeft className="h-4 w-4" />
        返回书源
      </button>

      {/* 头部卡片 */}
      <section className="paper-card p-5 md:p-6">
        <div className="space-y-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h1 title={source.name} className="min-w-0 truncate text-[19px] font-semibold tracking-tight text-[var(--ux-ink)]">{source.name}</h1>
              <button aria-label="改名" title="改名" className="grid size-10 shrink-0 place-items-center text-[var(--ux-ink-2)]" onClick={() => setNewName(source.name)}><Pencil size={16}/></button>
              {runningTest ? (
                <span data-source-status="running" aria-live="polite" className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--ux-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--ux-accent)]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {runningLabel}
                </span>
              ) : settledOk === true ? (
                <span data-source-status="passed" title={settledWord ? `使用 ${settledWord} 校验通过` : undefined} className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[rgb(var(--ux-mint-rgb)/0.12)] px-2 py-0.5 text-[11px] font-medium text-[var(--ux-mint)]">
                  <CheckCircle2 className="h-3 w-3" />
                  校验通过
                </span>
              ) : settledOk === false ? (
                <span data-source-status="failed" title={settledWord ? `使用 ${settledWord} 校验失败` : undefined} className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[rgb(var(--ux-danger-rgb)/0.12)] px-2 py-0.5 text-[11px] font-medium text-[var(--ux-danger)]">
                  <SourceStatusIcon passed={false} className="h-3 w-3" />
                  校验失败
                </span>
              ) : (
                <span data-source-status="untested" className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[rgb(var(--ux-warn-rgb)/0.12)] px-2 py-0.5 text-[11px] font-medium text-[var(--ux-warn)]">
                  <SourceStatusIcon passed={false} className="h-3 w-3" />
                  本机未检测
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 text-xs text-[var(--ux-ink-2)]">
              <span className="truncate" title={source.url}>{source.url.replace(/^https?:\/\//i,"").replace(/\/$/,"")}</span>
              <button aria-label="复制地址" title="复制地址" className="grid size-10 shrink-0 place-items-center text-[var(--ux-accent)]" onClick={()=>void copyText(source.url).then(()=>toast.success("已复制地址")).catch(()=>toast.error("复制失败"))}><Copy size={16}/></button>
              <span className="ml-auto flex shrink-0 items-center gap-2">{source.enabled ? "已启用" : "已停用"}
                <Switch checked={source.enabled} onCheckedChange={(v) => void toggleEnabled(v)} />
              </span>
            </div>
            <div className="flex items-center gap-1 text-[11px] text-[var(--ux-ink-3)]">
              <span>导入于 {new Date(source.createdAt).toLocaleString()}</span>
              <button type="button" aria-label="书源与授权说明" aria-expanded={showHelp}
                className="grid size-8 place-items-center text-[var(--ux-ink-2)]"
                onClick={() => setShowHelp(!showHelp)}><CircleHelp size={16}/></button>
            </div>
          </div>
        </div>

        {showHelp && <div className="mt-2 space-y-2 rounded-xl bg-[var(--ux-surface-2)] p-3 text-xs leading-relaxed text-[var(--ux-ink-2)] [overflow-wrap:anywhere]">
          <p>普通阅读与脚本联网共用新授权。「同意此地址」仅限当前站点，「同意所有地址」包括今后新增的公网站点。两者都允许发送 POST 和 HTTPS 认证头，搜索、校验、预读和缓存共用。请只对可信书源授权。旧版仅阅读授权保持原范围。脚本更新后需重新确认，转发敏感数据和保存敏感地址仍会单独询问。</p>
          {source.report?.engine === "legado-rule-converter/v1" && <p>历史转换报告 · {source.report.summary?.[0]}</p>}
          {delivery && <p>规则版本 {delivery.version} · 最低支持版本 {delivery.minimumVersion}
            {delivery.reasons.map((r,i) => <span key={i} className="block">{r.code} {r.field}</span>)}
          </p>}
          {!!rule.runtime?.patches?.length && <p>站点适配 · {rule.runtime.patches.map(p => p.id).join("、")}</p>}
          <SourceLoginNotice raw={source.raw} resolvedLoginUrl={source.rule.loginUrl} />
        </div>}
        {(rule.scripts || rule.login?.script) && <NetworkAccess key={source.id} source={source} />}

        <button
          type="button"
          onClick={() => setLoginOpen(true)}
          className="mt-4 flex w-full items-center justify-between gap-3 rounded-xl bg-[var(--ux-surface-2)] px-3.5 py-3 text-left transition-colors hover:bg-[var(--ux-surface-3)]"
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <LogIn size={16} className="shrink-0 text-[var(--ux-accent)]" />
            <span className="min-w-0">
              <span className="block text-[14px] font-medium text-[var(--ux-ink)]">
                {(rule.login?.ui?.length ?? 0) > 0 ? "账号登录" : "网页登录 / Cookie"}
              </span>
              <span className="mt-0.5 block text-xs text-[var(--ux-ink-2)]">
                {cookieCount > 0 ? `已保存 ${cookieCount} 条会话凭证` : "管理账号登录状态"}
              </span>
            </span>
          </span>
          <span className="shrink-0 text-xs text-[var(--ux-ink-3)]">管理 ›</span>
        </button>

        <div className="@container mt-5 flex min-w-0 items-center gap-1.5 whitespace-nowrap @min-[400px]:gap-3">
          <span className="shrink-0 text-[13px] text-[var(--ux-ink-2)] @min-[340px]:text-sm">使用</span>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={choices}
            aria-label="选择检测书名"
            title={keyword ? `当前检测书名：${keyword}` : "选择检测书名"}
            onClick={() => { setManaging(false); setDraft(null); setChoices(true); }}
            className="flex h-11 min-w-0 flex-1 items-center gap-0.5 overflow-hidden text-left text-[13px] text-[var(--ux-accent)] @min-[340px]:text-sm"
          >
            <span className="truncate underline decoration-dotted underline-offset-4">
              {truncateTestWord(keyword) || "选择书名"}
            </span>
            <ChevronDown className="shrink-0" size={14} />
          </button>
          <button
            type="button"
            disabled={testing || !!total || manual}
            onClick={() => void runTest()}
            aria-label={keyword ? `使用 ${keyword} 校验` : "选择书名并校验"}
            title={total ? "全量检测进行中，请稍候" : keyword ? `使用 ${keyword} 校验` : undefined}
            className="inline-flex h-11 shrink-0 items-center justify-center rounded-full bg-[var(--ux-accent)] px-3 text-[13px] font-medium text-[var(--ux-on-accent)] disabled:opacity-50 @min-[340px]:text-sm"
          >
            <span className="inline-grid place-items-center">
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 inline-flex items-center justify-center gap-1">
                <Loader2 className="hidden size-3.5 shrink-0 @min-[280px]:block" />
                <span>校验中…</span>
              </span>
              <span className="col-start-1 row-start-1 inline-flex items-center justify-center gap-1">
                {testing || activeId===source.id ? (
                  <>
                    <Loader2 className="hidden size-3.5 shrink-0 animate-spin @min-[280px]:block" />
                    <span>校验中…</span>
                  </>
                ) : (
                  <>
                    <Play className="hidden size-3.5 shrink-0 @min-[280px]:block" />
                    <span>校验</span>
                  </>
                )}
              </span>
            </span>
          </button>
          <button type="button"
            aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}
            className="inline-flex h-11 shrink-0 items-center gap-0.5 rounded-full border border-[var(--ux-line)] px-2 text-xs font-medium text-[var(--ux-ink-2)] aria-expanded:bg-[var(--ux-accent-soft)] aria-expanded:text-[var(--ux-accent)] @min-[320px]:px-3">
            <ScrollText className="hidden @min-[320px]:block" size={14}/>查看日志
            <ChevronDown size={13} className={expanded?"rotate-180":""}/>
          </button>
        </div>

        <Sheet open={choices} title="检测书名" onClose={()=>setChoices(false)}>
          <div className="flex items-center gap-3 text-sm">
            <span className="mr-auto text-[var(--ux-ink-2)]">{managing?"点击书名即可删除":"历史书名 · "+words.length}</span>
            <button className="h-11 px-2 text-[var(--ux-accent)]" onClick={()=>{setDraft(null);setManaging(!managing);}}>{managing?"完成":"管理"}</button>
            <button aria-label="添加书名" className="grid size-11 place-items-center rounded-full bg-[var(--ux-surface-2)]" onClick={()=>{setManaging(false);setDraft("");}}><Plus size={19}/></button>
          </div>
          {draft!==null && <form className="mt-3 flex gap-2" onSubmit={e=>{
            e.preventDefault();
            const word=draft.trim();
            if(word){chooseKeyword(word);setChoices(false);setDraft(null);}
          }}>
            <input autoFocus aria-label="书名" placeholder="输入书名" value={draft} onChange={e=>setDraft(e.target.value)} className="h-11 min-w-0 flex-1 rounded-xl bg-[var(--ux-surface-2)] px-3 text-sm"/>
            <button disabled={!draft.trim()} className="px-3 text-sm text-[var(--ux-accent)] disabled:opacity-40">添加</button>
          </form>}
          <div className="mt-3 max-h-[48dvh] overflow-y-auto pb-3">
            {words.map(w=><button key={w} className="flex min-h-12 w-full items-center justify-between gap-3 border-b border-[var(--ux-line)] py-3 text-left text-sm" onClick={()=>{
              if(managing){deleteWord(w);if(keyword===w){setKeyword(keywordFor(source.id));setTestRes(null);}return;}
              chooseKeyword(w);setChoices(false);
            }}>
              <span className="break-all">{w}</span>
              {managing?<Trash2 className="shrink-0 text-[var(--ux-danger)]" size={16}/>:w===keyword?<Check className="shrink-0 text-[var(--ux-accent)]" size={18}/>:null}
            </button>)}
            {!words.length && <p className="py-5 text-center text-sm text-[var(--ux-ink-2)]">点击 ＋ 添加书名</p>}
          </div>
        </Sheet>

        {expanded && (
          <div data-test-log className="mt-4 rounded-[18px] bg-[var(--ux-surface-2)] p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="min-w-0 truncate text-xs font-medium text-[var(--ux-ink-2)]">
                {!runningTest && !testRes && source.testMsg ? "最近检测摘要" : <>检测书名 · {truncateTestWord(runningTest ? keyword : (testRes?.keyword || keyword)) || "未选择"}</>}
              </p>
              {!runningTest && testRes && (
                <span className="text-[11px] tabular-nums text-[var(--ux-ink-3)]">总耗时 {formatMs(testRes.totalMs)}</span>
              )}
            </div>
            {!runningTest && !testRes ? (
              <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                {source.testMsg ? `最近检测：${cleanSourceError(source.testMsg)}（无分步日志）` : "尚未校验，点击「校验」开始。"}
              </p>
            ) : (
              <>
                <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                  {runningTest ? "正在按顺序检查搜索、详情、目录和正文" : testRes ? verifyResultLabel(testRes.keyword, testRes.ok) : ""}
                </p>
                <div className="mt-3 space-y-2">
                  {runningTest
                    ? runningLogRows(stages, liveSteps).map((row) => (
                        <TestLogRow
                          key={row.key}
                          label={row.label}
                          ok={row.ok}
                          pending={row.pending}
                          ms={row.ms}
                          message={row.message}
                          details={row.details}
                        />
                      ))
                    : rowsAfterFailure(testRes?.steps ?? []).map((step) => (
                        <TestLogRow
                          key={step.key}
                          label={step.label}
                          ok={step.ok}
                          ms={step.ms}
                          message={step.message}
                          details={step.details}
                        />
                      ))}
                </div>
                {repairResult && (
                  <button
                    type="button"
                    onClick={() => {
                      void copyText(repairPrompt(source, repairResult))
                        .then(() => toast.success("已复制完整修复提示词", "分享前请检查规则内是否还有隐私信息"))
                        .catch((e) => toast.error("复制失败", cleanSourceError(e)));
                    }}
                    className="mt-4 inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-[var(--ux-accent)] px-4 text-sm font-semibold text-[var(--ux-on-accent)] shadow-sm transition-opacity hover:opacity-90"
                  >
                    <Copy className="h-4 w-4" />
                    复制修复提示词
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </section>

      {/* 该书源下的书籍 */}
      <section className="paper-card mt-4 overflow-hidden">
        <button
          type="button"
          onClick={openBatch}
          className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-[var(--ux-surface-2)] md:px-6"
        >
          <span className="min-w-0">
            <span className="block text-[14px] font-medium text-[var(--ux-ink)]">该书源下的书籍</span>
            <span className="mt-0.5 block text-xs text-[var(--ux-ink-2)]">
              {batchRunning && batchProgress
                ? `正在批量更新目录 ${batchProgress.done}/${batchProgress.total} · 点击查看进度`
                : `当前共 ${shelfBooks.length} 本 · 可批量更新目录、更换书源`}
            </span>
          </span>
          <span className={cn("inline-flex shrink-0 items-center gap-1 text-xs", batchRunning ? "font-medium text-[var(--ux-accent)]" : "text-[var(--ux-ink-3)]")}>
            {batchRunning && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {batchRunning ? "更新中 ›" : shelfBooks.length > 0 ? "批量管理 ›" : "0 本"}
          </span>
        </button>
      </section>

      {/* 高级设置 */}
      <section className="paper-card mt-4 overflow-hidden">
        <button
          type="button"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left md:px-6"
        >
          <span className="flex min-w-0 items-center gap-3">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[12px] bg-[var(--ux-surface-2)] text-[var(--ux-ink-2)]">
              <Settings2 size={17} />
            </span>
            <span className="min-w-0">
              <span className="block text-[15px] font-semibold text-[var(--ux-ink)]">高级设置</span>
              <span className="mt-0.5 block text-xs text-[var(--ux-ink-2)]">超时 · 人机验证 · 规则</span>
            </span>
          </span>
          <ChevronDown className={cn("h-4 w-4 shrink-0 text-[var(--ux-ink-3)] transition-transform", advancedOpen && "rotate-180")} />
        </button>
        {advancedOpen && (
          <div className="border-t border-[var(--ux-line)]">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--ux-line)] px-5 py-3 md:px-6">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-[var(--ux-ink)]">请求超时</p>
                <p className="mt-0.5 truncate text-[11px] text-[var(--ux-ink-2)]">
                  {sameTimeoutAsSystem ? `系统 ${timeoutLabel(systemTimeout)}` : `本书源 · 系统 ${timeoutLabel(systemTimeout)}`}
                </p>
              </div>
              <div role="group" aria-label="请求超时" className="flex shrink-0 items-center rounded-xl bg-[var(--ux-surface-2)]">
                <button
                  type="button"
                  aria-label="减少请求超时"
                  disabled={timeoutBusy || previousTimeout === undefined}
                  onClick={() => void changeTimeout(previousTimeout)}
                  className="grid size-10 shrink-0 place-items-center rounded-xl text-[var(--ux-accent)] active:bg-[var(--ux-accent-soft)] disabled:opacity-30"
                >
                  <Minus size={16} />
                </button>
                <output className={cn("min-w-20 whitespace-nowrap px-1 text-center text-sm font-medium tabular-nums", sameTimeoutAsSystem ? "text-[var(--ux-ink-2)]" : "text-[var(--ux-ink)]")}>
                  {sameTimeoutAsSystem ? "与系统相同" : timeoutLabel(timeoutValue)}
                </output>
                <button
                  type="button"
                  aria-label="增加请求超时"
                  disabled={timeoutBusy || nextTimeout === undefined}
                  onClick={() => void changeTimeout(nextTimeout)}
                  className="grid size-10 shrink-0 place-items-center rounded-xl text-[var(--ux-accent)] active:bg-[var(--ux-accent-soft)] disabled:opacity-30"
                >
                  <Plus size={16} />
                </button>
              </div>
            </div>
            <div className="px-5 py-4 md:px-6">
              <p className="flex items-center gap-2 text-[14px] font-semibold text-[var(--ux-ink)]">
                <ShieldCheck className="h-4 w-4 text-[var(--ux-accent)]" />
                网站人机验证
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                遇到验证码或滑块时的处理方式 ·
                {mode === "inherit" ? `跟随全局（${globalLabel}）` : GUARD_MODES.find((m) => m.value === mode)?.label}
              </p>
              <SegmentedControl
                className="mt-4"
                ariaLabel="网站人机验证"
                value={mode}
                disabled={guardBusy}
                onChange={(v) => void changeGuard(v)}
                options={GUARD_MODES}
              />
            </div>
            <button
              type="button"
              aria-expanded={showRules}
              onClick={() => setShowRules((v) => !v)}
              className="flex w-full items-center justify-between border-t border-[var(--ux-line)] px-5 py-4 text-left md:px-6"
            >
              <span className="min-w-0">
                <span className="block text-[14px] font-medium text-[var(--ux-ink)]">规则摘要</span>
                <span className="mt-0.5 block text-xs text-[var(--ux-ink-2)]">搜索、目录、正文与脚本规则</span>
              </span>
              <ChevronDown className={cn("h-4 w-4 shrink-0 text-[var(--ux-ink-3)] transition-transform", showRules && "rotate-180")} />
            </button>
            {showRules && (
              <div className="border-t border-[var(--ux-line)] px-5 py-3 md:px-6">
                {ruleRows.length === 0 ? (
                  <p className="py-2 text-xs text-[var(--ux-ink-3)]">没有可展示的规则字段</p>
                ) : (
                  <dl className="space-y-2.5">
                    {ruleRows.map(([k, v]) => (
                      <div key={k} className="grid grid-cols-[72px_1fr] gap-3 text-xs">
                        <dt className="text-[var(--ux-ink-3)]">{k}</dt>
                        <dd className="break-all font-mono text-[11px] leading-relaxed text-[var(--ux-ink)]">{v}</dd>
                      </div>
                    ))}
                  </dl>
                )}
                <p className="mt-4 text-[11px] text-[var(--ux-ink-3)]">
                  最近检测：{source.testMsg ? cleanSourceError(source.testMsg) : "尚未检测"}
                  {source.updatedAt > 0 ? ` · 更新于 ${formatRelativeTime(source.updatedAt)}` : ""}
                </p>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 其他操作 */}
      <section className="mt-4 flex flex-col gap-2">
        <button
          type="button"
          onClick={() => setDeleteOpen(true)}
          className="flex items-center gap-3 rounded-[18px] border border-[rgb(var(--ux-danger-rgb)/0.25)] bg-[var(--ux-surface)] px-4 py-3.5 text-left text-sm font-medium text-[var(--ux-danger)]"
        >
          <Trash2 className="h-4 w-4" />
          删除书源
        </button>
      </section>

      <PromptSheet open={newName !== null} title="修改书源名称" maxLength={60} value={newName ?? ""}
        onChange={setNewName} onClose={() => setNewName(null)}
        onConfirm={async () => {
          if (!newName?.trim()) return;
          try {
            setSource(await api.renameSource(source.id, newName.trim()));
            setNewName(null);
            await Promise.all([refreshSources(), refreshBookshelf()]);
          } catch (e) { toast.error("改名失败", cleanSourceError(e)); }
        }} />
      <LoginDialog
        open={loginOpen}
        record={source}
        onOpenChange={setLoginOpen}
        onUpdated={(next) => { setSource(next); void refreshSources(); }}
      />

      {/* 该书源下的书籍：批量换源 */}
      <Sheet
        open={booksOpen}
        onClose={() => setBooksOpen(false)}
        title={`管理「${source.name}」的书籍`}
        description="选择书籍后可批量更新目录，或更换归属书源。"
      >
        {shelfBooks.length === 0 ? (
          <p className="py-6 text-center text-sm text-[var(--ux-ink-2)]">该书源下暂无书架书籍</p>
        ) : (
          <div className="flex flex-col gap-3">
            <SegmentedControl
              ariaLabel="批量操作模式"
              value={batchMode}
              disabled={batchBusy}
              onChange={setBatchMode}
              options={[
                { value: "toc", label: "更新目录" },
                { value: "source", label: "更换书源" },
              ]}
            />
            <div className="flex items-center justify-between">
              <span className="text-xs text-[var(--ux-ink-2)]">已选 {selectedBookIds.size} / {shelfBooks.length} 本</span>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => setSelectedBookIds(allSelected ? new Set() : new Set(shelfBooks.map((b) => b.id)))}
                className="text-xs font-medium text-[var(--ux-accent)]"
              >
                {allSelected ? "取消全选" : "全选"}
              </button>
            </div>
            <div className="flex max-h-[240px] flex-col gap-1.5 overflow-auto">
              {shelfBooks.map((b) => {
                const checked = selectedBookIds.has(b.id);
                return (
                  <button
                    key={b.id}
                    type="button"
                    disabled={batchBusy}
                    onClick={() => toggleBook(b.id)}
                    className="flex items-center gap-2.5 rounded-[14px] bg-[var(--ux-surface-2)] px-3 py-2.5 text-left disabled:opacity-60"
                  >
                    <span
                      className={cn(
                        "grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[6px] border",
                        checked
                          ? "border-[var(--ux-accent)] bg-[var(--ux-accent)] text-[var(--ux-on-accent)]"
                          : "border-[var(--ux-line-2)]",
                      )}
                    >
                      {checked && <Check className="h-3 w-3" />}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-[var(--ux-ink)]">{b.name}</span>
                    <span className="shrink-0 text-[11px] text-[var(--ux-ink-3)]">{b.group || "未分组"}</span>
                  </button>
                );
              })}
            </div>
            {batchMode === "toc" ? (
              <>
                <p className="rounded-[14px] bg-[var(--ux-surface-2)] px-3 py-2.5 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                  拉取所选书籍的最新目录，保留阅读进度；仅当目录重排时才会清理对应正文缓存。
                </p>
                <InlineTaskTip anchor="source-detail-batch" task={batchTask} align="full" placement="above">
                  <button
                    type="button"
                    disabled={selectedBookIds.size === 0 || (batchBusy && !batchRunning)}
                    title={batchRunning ? "点击查看后台更新进度" : undefined}
                    onClick={() => {
                      if (batchRunning) {
                        toggleProgress("source-detail-batch");
                        return;
                      }
                      void runBatchRefresh();
                    }}
                    className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-full bg-[var(--ux-accent)] text-sm font-medium text-[var(--ux-on-accent)] disabled:opacity-40"
                  >
                    {batchBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                    {batchBusy
                      ? batchProgress
                        ? `正在批量更新目录 ${batchProgress.done}/${batchProgress.total}`
                        : "正在准备更新…"
                      : `批量更新目录（${selectedBookIds.size} 本）`}
                  </button>
                </InlineTaskTip>
              </>
            ) : (
              <>
                <div>
                  <p className="mb-1.5 text-xs font-medium text-[var(--ux-ink-2)]">目标书源</p>
                  {otherSources.length === 0 ? (
                    <p className="text-xs text-[var(--ux-ink-3)]">暂无其他可选书源</p>
                  ) : (
                    <div className="flex max-h-[120px] flex-wrap gap-1.5 overflow-y-auto">
                      {otherSources.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          disabled={batchBusy || !s.enabled}
                          onClick={() => setTargetSourceId(s.id)}
                          className={cn(
                            "h-8 max-w-full truncate rounded-full border px-3 text-xs font-medium transition-colors disabled:opacity-45",
                            targetSourceId === s.id
                              ? "border-[var(--ux-accent)] bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]"
                              : "border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)]",
                          )}
                        >
                          {s.name}
                          {!s.enabled ? " · 停用" : ""}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  disabled={selectedBookIds.size === 0 || !targetSourceId || batchBusy}
                  onClick={() => void runBatch()}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-full bg-[var(--ux-accent)] text-sm font-medium text-[var(--ux-on-accent)] disabled:opacity-40"
                >
                  {batchBusy && <Loader2 className="h-4 w-4 animate-spin" />}
                  确认更换（{selectedBookIds.size} 本）
                </button>
              </>
            )}
          </div>
        )}
      </Sheet>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="删除书源？"
        description={`删除「${source.name}」后，归属它的书籍将无法从该源刷新目录与正文，书架记录会保留。`}
        confirmLabel="删除"
        danger
        loading={deleting}
        onConfirm={remove}
      />
    </div>
  );
}
function SourceLoginNotice({ raw, resolvedLoginUrl }: { raw: unknown; resolvedLoginUrl?: string }) {
  if (!raw || typeof raw !== "object") return null;
  const { loginUi, loginUrl, searchUrl } = raw as Record<string, unknown>;
  const scriptedSearch = /^\s*(<js>|@js:)/i.test(String(searchUrl));
  const scriptedLogin = !/^https?:/i.test(String(loginUrl)) &&
    /function\s|java\.|<js>|@js:/i.test(String(loginUrl));
  const extractedWebLogin = scriptedLogin && Boolean(resolvedLoginUrl?.trim());
  if (!scriptedSearch && !scriptedLogin) return null;
  let actions: string[] = [];
  try {
    const fields = typeof loginUi === "string" ? JSON.parse(loginUi) : loginUi;
    if (Array.isArray(fields)) actions = fields.filter(f => f?.type === "button" && typeof f.name === "string").map(f => f.name);
  } catch { /* 部分书源使用非 JSON 的表单 */ }
  return <div className="border-t border-[var(--ux-line)] px-5 py-3 text-xs leading-relaxed [overflow-wrap:anywhere]">
    <strong>脚本兼容性</strong>
    {scriptedSearch && <p>这个书源会在搜索时生成访问地址。</p>}
    {scriptedLogin && (actions.length > 0
      ? <p>登录表单与登录脚本随规则保留，可在上方「账号登录」面板按需执行（匿名阅读不依赖登录）{extractedWebLogin ? "；也可使用其中的网页登录地址完成网页登录。" : "。"}</p>
      : extractedWebLogin
        ? <p>已提取登录脚本中的网页登录地址，可使用上方「网页登录 / Cookie」完成登录。</p>
        : <p>书源未提供登录表单；普通网页登录可能无法替代脚本登录。</p>)}
    {actions.length > 0 && <details><summary>查看脚本操作</summary><p className="mt-1 text-[var(--ux-ink-2)]">书源提供的操作：{actions.join("、")}</p></details>}
  </div>;
}
