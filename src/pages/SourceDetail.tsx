import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { motion } from "motion/react";
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  Copy,
  FlaskConical,
  Globe,
  Info,
  Loader2,
  LogIn,
  Play,
  ShieldCheck,
  Trash2,
  XCircle,
} from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { LoginDialog } from "@/components/LoginDialog";
import { EmptyState } from "@/components/PageHeader";
import { Badge, SectionCard, Skeleton } from "@/components/ui/misc";
import { Tabs, TabsContent, TabsList, TabsTrigger, Switch } from "@/components/ui/controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { cleanError, formatMs, formatRelativeTime } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import type { SourceRecord, SourceTestResult, TestStep } from "@/lib/types";

function copyText(text: string, label: string) {
  const fallback = () => {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      if (ok) toast.success("已复制", label);
      else toast.error("复制失败", "请手动选中文本复制");
    } catch {
      toast.error("复制失败", "请手动选中文本复制");
    }
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast.success("已复制", label),
      fallback,
    );
  } else {
    fallback();
  }
}

function CodeBlock({ code, label }: { code: string; label: string }) {
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => copyText(code, label)}
        className="absolute right-3 top-3 z-10 inline-flex items-center gap-1.5 rounded-lg border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]"
      >
        <Copy className="h-3 w-3" />
        复制
      </button>
      <pre className="scroll-area max-h-[560px] overflow-auto rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.65)] p-4 pr-20 font-mono text-[11.5px] leading-relaxed text-[var(--ux-ink-2)]">
        <code className="whitespace-pre-wrap break-words">{code}</code>
      </pre>
    </div>
  );
}

function statusTone(status: string): "mint" | "accent" | "warn" | "neutral" | "danger" {
  if (status === "converted") return "mint";
  if (status === "adapted") return "accent";
  if (status === "unsupported") return "danger";
  if (status === "ignored") return "warn";
  return "neutral";
}

const statusLabels: Record<string, string> = {
  converted: "已转换",
  adapted: "已适配",
  ignored: "已忽略",
  unsupported: "不支持",
};

function StepRow({ step, index, last }: { step: TestStep; index: number; last: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative flex gap-3.5 pb-5 last:pb-0">
      {!last && (
        <span className="absolute left-[15px] top-8 h-[calc(100%-2rem)] w-px bg-[var(--ux-line)]" />
      )}
      <div
        className={`relative z-10 grid h-8 w-8 shrink-0 place-items-center rounded-xl ${
          step.ok
            ? "bg-[rgb(var(--ux-mint-rgb)_/_0.16)] text-[var(--ux-mint)]"
            : "bg-[rgb(var(--ux-danger-rgb)_/_0.16)] text-[var(--ux-danger)]"
        }`}
      >
        {step.ok ? <CheckCircle2 className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
      </div>
      <div className="min-w-0 flex-1 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.45)] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium text-[var(--ux-ink)]">
            <span className="mr-2 text-[11px] font-normal tabular-nums text-[var(--ux-ink-3)]">
              {String(index + 1).padStart(2, "0")}
            </span>
            {step.label}
          </p>
          <span className="text-[11px] tabular-nums text-[var(--ux-ink-3)]">{formatMs(step.ms)}</span>
        </div>
        <p
          className={`mt-1.5 break-words text-xs leading-relaxed ${
            step.ok ? "text-[var(--ux-ink-2)]" : "text-[var(--ux-danger)]"
          }`}
        >
          {step.message}
        </p>
        {step.details.length > 0 && (
          <div className="mt-2">
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--ux-accent)]"
            >
              {open ? "收起细节" : `查看细节（${step.details.length}）`}
              <ChevronDown className={`h-3 w-3 transition-transform ${open ? "rotate-180" : ""}`} />
            </button>
            {open && (
              <ul className="mt-2 space-y-1 rounded-xl bg-[rgb(var(--ux-surface-2-rgb)_/_0.75)] p-2.5 text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
                {step.details.map((d, i) => (
                  <li key={i} className="break-words">
                    {d}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function SourceDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const refreshSources = useAppStore((s) => s.refreshSources);
  const refreshOverview = useAppStore((s) => s.refreshOverview);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);

  const [record, setRecord] = useState<SourceRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<SourceTestResult | null>(null);
  const [toggling, setToggling] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setLoadError(null);
    try {
      const rec = await api.getSource(id);
      setRecord(rec);
    } catch (e) {
      setLoadError(cleanError(e));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const runTest = async () => {
    if (!id) return;
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    try {
      const res = await api.testSource(id, keyword.trim() || undefined);
      setTestResult(res);
      if (res.ok) {
        toast.success("书源测试通过", `总耗时 ${formatMs(res.totalMs)} · 关键词：${res.keyword}`);
      } else {
        toast.error("书源测试未通过", res.summary);
      }
      // 刷新测试状态徽标
      try {
        const updated = await api.getSource(id);
        setRecord(updated);
        void refreshSources();
      } catch {
        // 忽略刷新失败
      }
    } catch (e) {
      const msg = cleanError(e);
      setTestError(msg);
      toast.error("测试执行失败", msg);
    } finally {
      setTesting(false);
    }
  };

  const toggleEnabled = async (enabled: boolean) => {
    if (!id || !record) return;
    setToggling(true);
    try {
      await api.setSourceEnabled(id, enabled);
      setRecord({ ...record, enabled });
      await refreshSources();
      toast.success(enabled ? "已启用书源" : "已停用书源", record.name);
    } catch (e) {
      toast.error("操作失败", cleanError(e));
    } finally {
      setToggling(false);
    }
  };

  const deleteSource = async () => {
    if (!id || !record) return;
    setDeleting(true);
    try {
      await api.deleteSource(id);
      await Promise.all([refreshSources(), refreshOverview(), refreshBookshelf()]);
      toast.success("已删除书源", record.name);
      navigate("/sources", { replace: true });
    } catch (e) {
      toast.error("删除失败", cleanError(e));
    } finally {
      setDeleting(false);
    }
  };

  if (loading) {
    return (
      <div className="page-enter">
        <Skeleton className="mb-4 h-6 w-24 rounded-lg" />
        <Skeleton className="h-40 w-full rounded-3xl" />
        <Skeleton className="mt-4 h-64 w-full rounded-3xl" />
      </div>
    );
  }

  if (loadError || !record) {
    return (
      <div className="page-enter">
        <EmptyState
          icon={<AlertCircle className="h-7 w-7" />}
          title="无法打开书源"
          description={loadError ?? "书源不存在或已删除。"}
          action={
            <>
              <Button onClick={() => void load()}>重试</Button>
              <Button variant="glass" onClick={() => navigate("/sources")}>
                返回书源列表
              </Button>
            </>
          }
        />
      </div>
    );
  }

  const report = record.report;
  const rule = record.rule;
  const ruleJson = JSON.stringify(rule, null, 2);
  const rawJson =
    typeof record.raw === "string" ? record.raw : JSON.stringify(record.raw, null, 2);

  return (
    <div className="page-enter">
      <button
        type="button"
        onClick={() => navigate("/sources")}
        className="mb-4 inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        返回书源列表
      </button>

      <SectionCard className="p-5 md:p-6">
        <div className="flex flex-col gap-5 md:flex-row md:items-start">
          <div className="relative grid h-14 w-14 shrink-0 place-items-center overflow-hidden rounded-2xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
            <div className="absolute inset-0 grad-bg opacity-20" />
            <Globe className="relative h-6 w-6" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold tracking-tight text-[var(--ux-ink)] md:text-2xl">
                {record.name}
              </h1>
              {record.testOk === true && (
                <Badge tone="mint">
                  <CheckCircle2 className="h-3 w-3" />
                  可用
                </Badge>
              )}
              {record.testOk === false && (
                <Badge tone="danger">
                  <XCircle className="h-3 w-3" />
                  异常
                </Badge>
              )}
              {record.testOk === null && <Badge tone="neutral">未测试</Badge>}
              <Badge tone="accent">
                <ShieldCheck className="h-3 w-3" />
                {rule.format || "book-box/v1"}
              </Badge>
              {rule.frontGuard && <Badge tone="warn">FrontGuard 浏览器证明</Badge>}
            </div>
            <p className="mt-1.5 break-all text-xs text-[var(--ux-ink-3)]">{record.url}</p>
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[var(--ux-ink-2)]">
              <span>书源 ID：{record.id}</span>
              <span>规则更新：{formatRelativeTime(record.updatedAt)}</span>
              <span>字段映射：{report?.fieldMappings?.length ?? 0} 项</span>
              {(() => {
                const all = rule.cookies ?? [];
                const loginCount = all.filter((c) => c.origin === "login").length;
                const cfCount = all.filter((c) => c.origin === "cloudflare").length;
                if (all.length === 0) return <span>登录状态：未登录</span>;
                return (
                  <span className="inline-flex items-center gap-1 text-[var(--ux-mint)]">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    {loginCount > 0 ? `已登录（${loginCount} 个 Cookie）` : "已保存 Cookie"}
                    {cfCount > 0 ? ` · Cloudflare 放行 ${cfCount} 个` : ""}
                  </span>
                );
              })()}
              {(report?.warnings?.length ?? 0) > 0 && (
                <span className="inline-flex items-center gap-1 text-[var(--ux-warn)]">
                  <AlertCircle className="h-3.5 w-3.5" />
                  {report.warnings.length} 条转换警告
                </span>
              )}
            </div>
            {record.testMsg && (
              <p
                className={`mt-3 rounded-xl px-3 py-2 text-xs leading-relaxed ${
                  record.testOk
                    ? "bg-[rgb(var(--ux-mint-rgb)_/_0.10)] text-[var(--ux-mint)]"
                    : "bg-[rgb(var(--ux-danger-rgb)_/_0.09)] text-[var(--ux-danger)]"
                }`}
              >
                最近测试：{record.testMsg}
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 rounded-xl border border-[var(--ux-line)] px-3 py-2">
              <span className="text-xs text-[var(--ux-ink-2)]">启用</span>
              <Switch
                checked={record.enabled}
                disabled={toggling}
                onCheckedChange={(v) => void toggleEnabled(v)}
                aria-label="启用或停用书源"
              />
            </div>
            <Button variant="glass" size="sm" onClick={() => setLoginOpen(true)}>
              <LogIn className="h-3.5 w-3.5" />
              登录
            </Button>
            <Button variant="danger" size="sm" onClick={() => setDeleteOpen(true)}>
              <Trash2 className="h-3.5 w-3.5" />
              删除
            </Button>
          </div>
        </div>
      </SectionCard>

      {/* 测试面板 */}
      <SectionCard className="mt-4 p-5 md:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-[var(--ux-ink)]">试跑书源</p>
            <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">
              依次执行搜索 → 详情 → 目录 → 正文，展示每一步耗时、结果与细节；成功后会标记书源为可用。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !testing) void runTest();
              }}
              placeholder="测试关键词（默认：灵植）"
              className="h-10 w-[190px] rounded-xl"
            />
            <Button onClick={() => void runTest()} disabled={testing} className="h-10 shrink-0">
              {testing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : testResult ? (
                <FlaskConical className="h-4 w-4" />
              ) : (
                <Play className="h-4 w-4" />
              )}
              {testing ? "测试中…" : testResult ? "重新测试" : "开始测试"}
            </Button>
          </div>
        </div>

        {testing && (
          <div className="mt-5 flex items-center gap-3 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-4">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--ux-accent)]" />
            <p className="text-xs text-[var(--ux-ink-2)]">
              正在按顺序试跑搜索、详情、目录与正文，首次抓取正文需要完成站点校验，请稍候…
            </p>
          </div>
        )}

        {testError && (
          <div className="mt-5 flex items-start gap-2 rounded-2xl border border-[rgb(var(--ux-danger-rgb)_/_0.30)] bg-[rgb(var(--ux-danger-rgb)_/_0.09)] p-4 text-xs leading-relaxed text-[var(--ux-danger)]">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="break-words">测试执行失败：{testError}</span>
          </div>
        )}

        {testResult && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.3 }}
            className="mt-5"
          >
            <div
              className={`flex flex-wrap items-center justify-between gap-2 rounded-2xl border p-4 ${
                testResult.ok
                  ? "border-[rgb(var(--ux-mint-rgb)_/_0.32)] bg-[rgb(var(--ux-mint-rgb)_/_0.08)]"
                  : "border-[rgb(var(--ux-danger-rgb)_/_0.32)] bg-[rgb(var(--ux-danger-rgb)_/_0.08)]"
              }`}
            >
              <div className="flex items-center gap-2.5">
                {testResult.ok ? (
                  <CheckCircle2 className="h-5 w-5 text-[var(--ux-mint)]" />
                ) : (
                  <XCircle className="h-5 w-5 text-[var(--ux-danger)]" />
                )}
                <div>
                  <p className="text-sm font-medium text-[var(--ux-ink)]">
                    {testResult.ok ? "测试通过" : "测试未通过"} · 关键词「{testResult.keyword}」
                  </p>
                  <p className="mt-0.5 text-xs text-[var(--ux-ink-2)]">{testResult.summary}</p>
                </div>
              </div>
              <Badge tone="neutral">总耗时 {formatMs(testResult.totalMs)}</Badge>
            </div>

            <div className="mt-5">
              {testResult.steps.map((step, i) => (
                <StepRow
                  key={`${step.key}-${i}`}
                  step={step}
                  index={i}
                  last={i === testResult.steps.length - 1}
                />
              ))}
            </div>

            {(testResult.sampleAuthor || testResult.sampleIntro || testResult.chapterSample) && (
              <div className="mt-2 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.45)] p-4">
                <p className="mb-2 inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--ux-ink-3)]">
                  <Info className="h-3 w-3" />
                  抽样结果
                </p>
                <div className="space-y-1.5 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                  {testResult.sampleAuthor && (
                    <p>
                      <span className="text-[var(--ux-ink-3)]">作者：</span>
                      {testResult.sampleAuthor}
                    </p>
                  )}
                  {testResult.chapterSample && (
                    <p>
                      <span className="text-[var(--ux-ink-3)]">章节样例：</span>
                      {testResult.chapterSample}
                    </p>
                  )}
                  {testResult.sampleIntro && (
                    <p className="line-clamp-3">
                      <span className="text-[var(--ux-ink-3)]">简介：</span>
                      {testResult.sampleIntro}
                    </p>
                  )}
                </div>
              </div>
            )}
          </motion.div>
        )}
      </SectionCard>

      <div className="mt-4">
        <Tabs defaultValue="rule">
          <TabsList className="h-11">
            <TabsTrigger value="rule">规则详情</TabsTrigger>
            <TabsTrigger value="report">
              转换报告
              {report?.warnings?.length ? (
                <span className="rounded-full bg-[rgb(var(--ux-warn-rgb)_/_0.18)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--ux-warn)]">
                  {report.warnings.length}
                </span>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value="raw">原始 Legado</TabsTrigger>
          </TabsList>

          <TabsContent value="rule">
            <SectionCard className="p-4 md:p-5">
              <div className="mb-4 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                <InfoCell label="格式" value={rule.format} />
                <InfoCell
                  label="超时 / 重试"
                  value={
                    rule.timeoutMs === undefined && rule.maxRetries === undefined
                      ? "跟随全局设置"
                      : `${rule.timeoutMs ?? "全局"} ms / ${rule.maxRetries ?? "全局"} 次`
                  }
                />
                <InfoCell
                  label="请求头"
                  value={Object.keys(rule.header ?? {}).length > 0 ? Object.keys(rule.header).join(", ") : "无自定义请求头"}
                />
              </div>
              {rule.frontGuard && (
                <div className="mb-4 rounded-2xl border border-[rgb(var(--ux-warn-rgb)_/_0.28)] bg-[rgb(var(--ux-warn-rgb)_/_0.07)] p-4">
                  <p className="text-xs font-semibold text-[var(--ux-warn)]">FrontGuard 浏览器证明配置</p>
                  <div className="mt-2 grid gap-1.5 font-mono text-[11px] text-[var(--ux-ink-2)] sm:grid-cols-2">
                    {Object.entries(rule.frontGuard).map(([k, v]) => (
                      <p key={k} className="break-all">
                        <span className="text-[var(--ux-ink-3)]">{k}:</span> {String(v)}
                      </p>
                    ))}
                  </div>
                </div>
              )}
              <CodeBlock code={ruleJson} label="book-box/v1 规则 JSON" />
              {record.report?.summary?.length > 0 && (
                <div className="mt-4 rounded-2xl border border-[var(--ux-line)] p-4">
                  <p className="mb-2 text-xs font-semibold text-[var(--ux-ink)]">规则说明</p>
                  <ul className="space-y-1.5 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                    {record.report.summary.map((s, i) => (
                      <li key={i} className="flex gap-2">
                        <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-[var(--ux-accent)]" />
                        <span>{s}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </SectionCard>
          </TabsContent>

          <TabsContent value="report">
            <SectionCard className="p-4 md:p-5">
              {report?.summary?.length > 0 && (
                <div className="mb-5">
                  <p className="mb-2 text-sm font-semibold text-[var(--ux-ink)]">转换摘要</p>
                  <ul className="space-y-1.5 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                    {report.summary.map((s, i) => (
                      <li key={i} className="flex gap-2">
                        <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-[var(--ux-accent)]" />
                        <span>{s}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {report?.warnings?.length > 0 && (
                <div className="mb-5 rounded-2xl border border-[rgb(var(--ux-warn-rgb)_/_0.30)] bg-[rgb(var(--ux-warn-rgb)_/_0.07)] p-4">
                  <p className="mb-2 inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--ux-warn)]">
                    <AlertCircle className="h-3.5 w-3.5" />
                    转换警告（{report.warnings.length}）
                  </p>
                  <ul className="space-y-1.5 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                    {report.warnings.map((w, i) => (
                      <li key={i} className="flex gap-2">
                        <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-[var(--ux-warn)]" />
                        <span className="break-words">{w}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <p className="mb-3 text-sm font-semibold text-[var(--ux-ink)]">
                字段映射（{report?.fieldMappings?.length ?? 0}）
              </p>
              {report?.fieldMappings?.length ? (
                <div className="scroll-area overflow-x-auto rounded-2xl border border-[var(--ux-line)]">
                  <table className="w-full min-w-[820px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.65)] text-[11px] uppercase tracking-wider text-[var(--ux-ink-3)]">
                        <th className="w-32 px-3 py-2.5 font-medium">字段</th>
                        <th className="w-24 px-3 py-2.5 font-medium">状态</th>
                        <th className="px-3 py-2.5 font-medium">Legado 原始规则</th>
                        <th className="px-3 py-2.5 font-medium">book-box 规则</th>
                        <th className="w-52 px-3 py-2.5 font-medium">说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.fieldMappings.map((m, i) => (
                        <tr
                          key={`${m.field}-${i}`}
                          className="border-b border-[var(--ux-line)] last:border-0 align-top"
                        >
                          <td className="px-3 py-3 font-medium text-[var(--ux-ink)]">{m.field}</td>
                          <td className="px-3 py-3">
                            <Badge tone={statusTone(m.status)}>
                              {statusLabels[m.status] ?? m.status}
                            </Badge>
                          </td>
                          <td className="px-3 py-3">
                            <code className="block max-w-[280px] whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-[var(--ux-ink-2)]">
                              {m.original || "—"}
                            </code>
                          </td>
                          <td className="px-3 py-3">
                            <code className="block max-w-[260px] whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-[var(--ux-accent)]">
                              {m.converted || "—"}
                            </code>
                          </td>
                          <td className="px-3 py-3 text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
                            {m.note || "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="rounded-2xl border border-[var(--ux-line)] p-4 text-xs text-[var(--ux-ink-2)]">
                  没有字段映射记录。
                </p>
              )}
            </SectionCard>
          </TabsContent>

          <TabsContent value="raw">
            <SectionCard className="p-4 md:p-5">
              <p className="mb-3 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                导入时保留的 Legado 原始书源内容（只读），转换逻辑不会在运行时读取它。
              </p>
              <CodeBlock code={rawJson} label="原始 Legado 书源 JSON" />
            </SectionCard>
          </TabsContent>
        </Tabs>
      </div>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="删除书源？"
        description={`将删除书源「${record.name}」及其规则与转换报告。使用该书源的书籍将无法继续刷新目录与正文。此操作不可撤销。`}
        confirmLabel="删除书源"
        danger
        loading={deleting}
        onConfirm={deleteSource}
      />

      <LoginDialog
        open={loginOpen}
        record={record}
        onOpenChange={setLoginOpen}
        onUpdated={(next) => {
          setRecord(next);
          void refreshSources();
        }}
      />
    </div>
  );
}

function InfoCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.45)] px-3.5 py-3">
      <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--ux-ink-3)]">
        {label}
      </p>
      <p className="mt-1 break-words text-xs font-medium text-[var(--ux-ink)]">{value}</p>
    </div>
  );
}

