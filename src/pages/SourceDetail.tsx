import {deleteWord,keywordFor,lastTest,useTests,verifySource} from "@/store/sourceTests";
import {repairPrompt} from "@/lib/repairPrompt";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Play,
  ShieldCheck,
  Trash2,
  XCircle,
} from "lucide-react";
import { copyText } from "@/lib/copyText";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { LoginDialog, isGuangyuSource } from "@/components/LoginDialog";
import { Switch } from "@/components/ui/controls";
import { Sheet, PromptSheet } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { cleanError, cn, formatMs, formatRelativeTime } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import type { GuardMode, SourceRecord, SourceTestResult } from "@/lib/types";

const GUARD_MODES: { value: GuardMode; label: string }[] = [
  { value: "inherit", label: "跟随全局" },
  { value: "auto", label: "自动" },
  { value: "ask", label: "询问" },
  { value: "off", label: "禁用" },
];

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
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
  const [choices,setChoices] = useState(false);
  const [expanded,setExpanded] = useState(false);
  const {words,total,manual} = useTests();
  const [testing, setTesting] = useState(false);
  const [testRes, setTestRes] = useState<SourceTestResult | null>(null);
  const [showRules, setShowRules] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [guardBusy, setGuardBusy] = useState(false);
  const [newName, setNewName] = useState<string | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);

  const [booksOpen, setBooksOpen] = useState(false);
  const [selectedBookIds, setSelectedBookIds] = useState<Set<string>>(new Set());
  const [targetSourceId, setTargetSourceId] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);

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
    } catch (e) {
      setError(cleanError(e));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    setExpanded(false); setKeyword(keywordFor(id ?? "")); setTestRes(null);
    void load();
  }, [load,id]);
  const live = sources.find(s=>s.id===id);
  useEffect(()=>{if(live && !testing && live.testOk!==null) {setSource(prev=>prev ? {...prev,testOk:live.testOk,testMsg:live.testMsg}:prev);setTestRes(lastTest(live));}},[live,testing]);

  const toggleEnabled = async (enabled: boolean) => {
    if (!source) return;
    try {
      await api.setSourceEnabled(source.id, enabled);
      await load();
      await refreshSources();
      toast.success(enabled ? "书源已启用" : "书源已停用", source.name);
    } catch (e) {
      toast.error("操作失败", cleanError(e));
    }
  };

  const runTest = async () => {
    if (!source) return;
    setExpanded(true); setChoices(false);
    setTesting(true);
    setTestRes(null);
    try {
      const word = keyword.trim() || keywordFor(source.id);
      setKeyword(word);
      const res = await verifySource(source.id,word);
      setTestRes(res);
      if (res.ok) toast.success("书源验证通过", res.summary);
      else toast.error("书源验证未通过", res.summary);
      await load();
      await refreshSources();
    } catch (e) {
      const summary = cleanError(e);
      setTestRes({ ok:false, keyword, summary, totalMs:0, steps:[], sampleCover:null, sampleAuthor:null, sampleIntro:null, chapterSample:null });
      toast.error("验证失败", summary);
    } finally {
      setTesting(false);
    }
  };

  const changeGuard = async (mode: GuardMode) => {
    if (!source) return;
    setGuardBusy(true);
    try {
      const next = await api.setSourceGuardMode(source.id, mode);
      setSource(next);
      await refreshSources();
      toast.success("验证策略已更新", GUARD_MODES.find((m) => m.value === mode)?.label);
    } catch (e) {
      toast.error("设置失败", cleanError(e));
    } finally {
      setGuardBusy(false);
    }
  };

  const openBatch = () => {
    if (shelfBooks.length === 0) {
      toast.info("该书源下暂无书架书籍");
      return;
    }
    setSelectedBookIds(new Set(shelfBooks.map((b) => b.id)));
    setTargetSourceId(otherSources[0]?.id ?? "");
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
    setBatchBusy(true);
    try {
      const n = await api.batchChangeBookSource([...selectedBookIds], targetSourceId);
      await refreshSources();
      await refreshBookshelf();
      const targetName = sources.find((s) => s.id === targetSourceId)?.name ?? "";
      toast.success(`已为 ${n} 本书更换书源归属`, `目标书源：${targetName}（不重新搜索、不刷新目录）`);
      setBooksOpen(false);
    } catch (e) {
      toast.error("批量换源失败", cleanError(e));
    } finally {
      setBatchBusy(false);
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
      toast.error("删除失败", cleanError(e));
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
        <button type="button" onClick={() => navigate("/sources")} className="mb-4 inline-flex items-center gap-1.5 text-sm text-[var(--ux-ink-2)]">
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
      ["目录列表", rule.toc?.list],
      ["章节名规则", fmtField(rule.toc?.name)],
    ] as [string, string | undefined][]
  ).filter(([, v]) => Boolean(v)) as [string, string][];

  return (
    <div className="page-enter mx-auto max-w-2xl">
      <button
        type="button"
        onClick={() => (window.history.length > 1 ? navigate(-1) : navigate("/sources"))}
        className="mb-4 inline-flex items-center gap-1.5 text-sm font-medium text-[var(--ux-ink-2)] hover:text-[var(--ux-ink)]"
      >
        <ArrowLeft className="h-4 w-4" />
        返回书源
      </button>

      {/* 头部卡片 */}
      <section className="paper-card p-5 md:p-6">
        <div className="space-y-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="w-full min-w-0 [overflow-wrap:anywhere] text-[19px] font-semibold tracking-tight text-[var(--ux-ink)]">{source.name}</h1>
              <button className="text-xs text-[var(--ux-accent)]" onClick={() => setNewName(source.name)}>改名</button>
              {source.testOk === true ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[rgb(var(--ux-mint-rgb)/0.12)] px-2 py-0.5 text-[11px] font-medium text-[var(--ux-mint)]">
                  <CheckCircle2 className="h-3 w-3" />
                  可用
                </span>
              ) : source.testOk === false ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[rgb(var(--ux-danger-rgb)/0.12)] px-2 py-0.5 text-[11px] font-medium text-[var(--ux-danger)]">
                  <XCircle className="h-3 w-3" />
                  异常
                </span>
              ) : (
                <span className="shrink-0 rounded-full bg-[var(--ux-surface-2)] px-2 py-0.5 text-[11px] text-[var(--ux-ink-3)]">未测试</span>
              )}
            </div>
            <p className="mt-1 truncate text-xs text-[var(--ux-ink-2)]">{hostOf(source.url)}</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-3)]">
              导入于 {new Date(source.createdAt).toLocaleString()} · {rule.format || "未知"}
              {source.testMsg ? ` · ${source.testMsg}` : ""}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Switch checked={source.enabled} onCheckedChange={(v) => void toggleEnabled(v)} />
            <span className="text-[11px] text-[var(--ux-ink-3)]">{source.enabled ? "已启用" : "已停用"}</span>
          </div>
        </div>

        <div className="mt-5 flex gap-2">
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onFocus={()=>setChoices(true)} placeholder="输入验证书名"
            className="h-11 min-w-0 flex-1 rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-4 text-[13px] outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
          />
          <button aria-label="选择验证书名" aria-expanded={choices} onClick={()=>setChoices(v=>!v)} className="px-2">▾</button>
          <button
            type="button"
            disabled={testing || !!total || manual}
            onClick={() => void runTest()}
            className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-full bg-[var(--ux-accent)] px-5 text-sm font-medium text-[var(--ux-on-accent)] disabled:opacity-50"
          >
            {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {testing ? "验证中…" : "验证连接"}
          </button>
        </div>

        {choices && <div className="mt-2 max-h-44 overflow-y-auto rounded-xl bg-[var(--ux-surface-2)] px-3 text-sm">
          {words.map(w=><div key={w} className="flex items-center gap-2">
            <button className="min-w-0 flex-1 truncate py-3 text-left" onClick={()=>{setKeyword(w);setChoices(false);}}>{w}</button>
            <button aria-label={"删除"+w} className="p-2" onClick={()=>{deleteWord(w);if(keyword===w)setKeyword(keywordFor(source.id));}}>×</button>
          </div>)}
          {!words.length && <p className="py-3">输入书名并验证后会保存在这里</p>}
        </div>}
        {testRes && <button className="mt-3 w-full text-left text-xs" aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}>
          {expanded?"收起":"展开"}验证过程 · {testRes.keyword} {expanded?"▴":"▾"}</button>}
        {testRes && expanded && (
          <div className="mt-4 rounded-[18px] bg-[var(--ux-surface-2)] p-4">
            <div className="flex items-center justify-between gap-2">
              <p className={cn("text-sm font-semibold", testRes.ok ? "text-[var(--ux-mint)]" : "text-[var(--ux-danger)]")}>
                {testRes.ok ? "验证通过" : "验证未通过"}
              </p>
              <span className="text-[11px] tabular-nums text-[var(--ux-ink-3)]">总耗时 {formatMs(testRes.totalMs)}</span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">{testRes.summary}</p>
            <div className="mt-3 space-y-2">
              {testRes.steps.map((st) => (
                <div key={st.key} className="flex items-start gap-2.5">
                  {st.ok ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ux-mint)]" />
                  ) : (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ux-danger)]" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 text-xs font-medium text-[var(--ux-ink)]">
                      {st.label}
                      <span className="text-[10px] font-normal tabular-nums text-[var(--ux-ink-3)]">{formatMs(st.ms)}</span>
                    </p>
                    <p className="mt-0.5 break-words text-[11px] leading-relaxed text-[var(--ux-ink-2)]">{st.message}</p>
                    {st.details.slice(0, 3).map((d, i) => (
                      <p key={i} className="mt-0.5 truncate text-[10px] text-[var(--ux-ink-3)]">{d}</p>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <RepairHelp source={source} result={testRes}/>
          </div>
        )}
      </section>

      {/* 验证策略 */}
      <section className="paper-card mt-4 p-5 md:p-6">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="flex items-center gap-2 text-[15px] font-semibold text-[var(--ux-ink)]">
              <ShieldCheck className="h-4 w-4 text-[var(--ux-accent)]" />
              验证策略
            </p>
            <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">
              触发 Cloudflare 或滑块拦截时的处理方式。当前生效：
              {mode === "inherit" ? `跟随全局（${globalLabel}）` : GUARD_MODES.find((m) => m.value === mode)?.label}
            </p>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-4 gap-1 rounded-full bg-[var(--ux-surface-2)] p-1">
          {GUARD_MODES.map((m) => {
            const active = mode === m.value;
            return (
              <button
                key={m.value}
                type="button"
                disabled={guardBusy}
                onClick={() => void changeGuard(m.value)}
                className={cn(
                  "h-9 rounded-full text-xs font-medium transition-colors",
                  active ? "bg-[var(--ux-accent)] text-[var(--ux-on-accent)]" : "text-[var(--ux-ink-2)]",
                )}
              >
                {m.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* 书籍与登录 */}
      <section className="paper-card mt-4 overflow-hidden">
        <button
          type="button"
          onClick={openBatch}
          className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-[var(--ux-surface-2)] md:px-6"
        >
          <span className="min-w-0">
            <span className="block text-[14px] font-medium text-[var(--ux-ink)]">该书源下的书籍</span>
            <span className="mt-0.5 block text-xs text-[var(--ux-ink-2)]">
              当前共 {shelfBooks.length} 本 · 可批量更换书源
            </span>
          </span>
          <span className="shrink-0 text-xs text-[var(--ux-ink-3)]">
            {shelfBooks.length > 0 ? "批量换源 ›" : "0 本"}
          </span>
        </button>
        <SourceLoginNotice raw={source.raw} />
        <button
          type="button"
          onClick={() => setLoginOpen(true)}
          className="flex w-full items-center justify-between gap-3 border-t border-[var(--ux-line)] px-5 py-4 text-left transition-colors hover:bg-[var(--ux-surface-2)] md:px-6"
        >
          <span className="min-w-0">
            <span className="block text-[14px] font-medium text-[var(--ux-ink)]">{isGuangyuSource(source.raw) ? "光遇用户后台 · 应用内登录" : "网页登录 / Cookie"}</span>
            <span className="mt-0.5 block text-xs text-[var(--ux-ink-2)]">
              已保存 {(source.rule.cookies ?? []).length} 条会话凭证
            </span>
          </span>
          <span className="shrink-0 text-xs text-[var(--ux-ink-3)]">管理 ›</span>
        </button>
      </section>

      {/* 规则摘要 */}
      <section className="paper-card mt-4 overflow-hidden">
        <button
          type="button"
          onClick={() => setShowRules((v) => !v)}
          className="flex w-full items-center justify-between px-5 py-4 text-left md:px-6"
        >
          <span>
            <span className="block text-[15px] font-semibold text-[var(--ux-ink)]">规则摘要</span>
            <span className="mt-0.5 block text-xs text-[var(--ux-ink-2)]">
              导入自 {rule.format || "未知格式"}
              {source.raw && typeof source.raw === "object" && "bookSourceName" in (source.raw as object) ? " · 保留原始 Legado 规则" : ""}
            </span>
          </span>
          <ChevronDown className={cn("h-4 w-4 text-[var(--ux-ink-3)] transition-transform", showRules && "rotate-180")} />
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
              最近测试：{source.testMsg || "尚未测试"}
              {source.updatedAt > 0 ? ` · 更新于 ${formatRelativeTime(source.updatedAt)}` : ""}
            </p>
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

      <PromptSheet open={newName !== null} title="修改书源名称" value={newName ?? ""}
        onChange={setNewName} onClose={() => setNewName(null)}
        onConfirm={async () => {
          if (!newName?.trim()) return;
          try {
            setSource(await api.renameSource(source.id, newName.trim()));
            setNewName(null);
            await Promise.all([refreshSources(), refreshBookshelf()]);
          } catch (e) { toast.error("改名失败", cleanError(e)); }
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
        onClose={() => {
          if (!batchBusy) setBooksOpen(false);
        }}
        title={`管理「${source.name}」的书籍`}
        description="选择书籍后更换归属书源，只改归属，不重新搜索、不刷新目录。"
      >
        {shelfBooks.length === 0 ? (
          <p className="py-6 text-center text-sm text-[var(--ux-ink-2)]">该书源下暂无书架书籍</p>
        ) : (
          <div className="flex flex-col gap-3">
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
                      disabled={batchBusy}
                      onClick={() => setTargetSourceId(s.id)}
                      className={cn(
                        "h-8 max-w-full truncate rounded-full border px-3 text-xs font-medium transition-colors",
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
function SourceLoginNotice({ raw }: { raw: unknown }) {
  if (!raw || typeof raw !== "object") return null;
  const { loginUi, loginUrl, searchUrl } = raw as Record<string, unknown>;
  const scriptedSearch = /^\s*(<js>|@js:)/i.test(String(searchUrl));
  const scriptedLogin = !/^https?:/i.test(String(loginUrl)) &&
    /function\s|java\.|<js>|@js:/i.test(String(loginUrl));
  if (!scriptedSearch && !scriptedLogin) return null;
  let actions: string[] = [];
  try {
    const fields = typeof loginUi === "string" ? JSON.parse(loginUi) : loginUi;
    if (Array.isArray(fields)) actions = fields.filter(f => f?.type === "button" && typeof f.name === "string").map(f => f.name);
  } catch { /* 部分书源使用非 JSON 的表单 */ }
  return <div className="border-t border-[var(--ux-line)] px-5 py-3 text-xs leading-relaxed [overflow-wrap:anywhere]">
    <strong>需要 Legado 脚本支持</strong>
    <p>{[scriptedLogin && "登录", scriptedSearch && "搜索"].filter(Boolean).join("和")}依赖脚本，普通网页登录无法代替。脚本功能需在原阅读应用中使用。</p>
    {actions.length > 0 && <details><summary>查看脚本操作</summary><p className="mt-1 text-[var(--ux-ink-2)]">书源提供的操作：{actions.join("、")}</p></details>}
  </div>;
}

function RepairHelp({source,result}:{source:SourceRecord;result:SourceTestResult}) {
  const [preview,setPreview]=useState("");
  return <div className="mt-4 text-xs">
    <button className="rounded-xl bg-[var(--ux-accent)] px-3 py-2 text-[var(--ux-on-accent)]"
      onClick={()=>{const text=repairPrompt(source,result);void copyText(text).then(()=>toast.success("已复制完整修复提示词","分享前请检查规则内是否还有隐私信息")).catch(()=>setPreview(text));}}>复制修复提示词</button>
    <button className="ml-3 py-2" onClick={()=>setPreview(preview?"":repairPrompt(source,result))}>{preview?"收起":"预览"}</button>
    {preview && <textarea readOnly aria-label="修复提示词" className="mt-2 h-48 w-full rounded-xl p-2" value={preview}/>}
  </div>;
}
