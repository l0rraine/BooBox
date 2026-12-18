import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { motion } from "motion/react";
import {
  AlertCircle,
  BookMarked,
  CheckCircle2,
  FlaskConical,
  Globe,
  Info,
  Loader2,
  LogIn,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  XCircle,
} from "lucide-react";
import { PageHeader, EmptyState, IconButton } from "@/components/PageHeader";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ImportSourceDialog } from "@/components/ImportSourceDialog";
import { LoginDialog } from "@/components/LoginDialog";
import { Badge, SectionCard, Skeleton } from "@/components/ui/misc";
import { Switch } from "@/components/ui/controls";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { cleanError, formatRelativeTime } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import type { SourceRecord } from "@/lib/types";

export function SourcesPage() {
  const navigate = useNavigate();
  const sources = useAppStore((s) => s.sources);
  const sourcesLoaded = useAppStore((s) => s.sourcesLoaded);
  const refreshSources = useAppStore((s) => s.refreshSources);
  const refreshOverview = useAppStore((s) => s.refreshOverview);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);

  const [importOpen, setImportOpen] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SourceRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loginSource, setLoginSource] = useState<SourceRecord | null>(null);

  useEffect(() => {
    void refreshSources();
  }, [refreshSources]);

  const manualRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refreshSources(), refreshOverview()]);
    } finally {
      setRefreshing(false);
    }
  };

  const toggleEnabled = async (source: SourceRecord, enabled: boolean) => {
    setTogglingId(source.id);
    try {
      await api.setSourceEnabled(source.id, enabled);
      await refreshSources();
      toast.success(enabled ? "已启用书源" : "已停用书源", source.name);
    } catch (e) {
      toast.error("操作失败", cleanError(e));
    } finally {
      setTogglingId(null);
    }
  };

  const runTest = async (source: SourceRecord) => {
    setTestingId(source.id);
    try {
      const result = await api.testSource(source.id);
      if (result.ok) {
        toast.success(`测试通过 · ${result.summary}`, `关键词：${result.keyword} · 总耗时 ${result.totalMs} ms`);
      } else {
        toast.error("测试未通过", result.summary);
      }
      await refreshSources();
    } catch (e) {
      toast.error("测试失败", cleanError(e));
    } finally {
      setTestingId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteSource(deleteTarget.id);
      await Promise.all([refreshSources(), refreshOverview(), refreshBookshelf()]);
      toast.success("已删除书源", deleteTarget.name);
      setDeleteTarget(null);
    } catch (e) {
      toast.error("删除失败", cleanError(e));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="page-enter">
      <PageHeader
        eyebrow="Sources"
        title="书源"
        subtitle={
          sourcesLoaded
            ? `共 ${sources.length} 个书源 · 使用自有 book-box/v1 规则，支持转换 Legado 书源`
            : "管理阅读器的书源规则"
        }
        actions={
          <>
            <IconButton label="刷新列表" onClick={() => void manualRefresh()} disabled={refreshing}>
              <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
            </IconButton>
            <Button onClick={() => setImportOpen(true)}>
              <Upload className="h-4 w-4" />
              导入 Legado 书源
            </Button>
          </>
        }
      />

      <div className="mb-6 flex items-start gap-3 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-accent-rgb)_/_0.07)] px-4 py-3.5 text-xs leading-relaxed text-[var(--ux-ink-2)]">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ux-accent)]" />
        <div>
          <span className="font-medium text-[var(--ux-ink)]">自有规则格式 </span>
          运行时不兼容 Legado 规则；导入 Legado JSON 后会转换为{" "}
          <code className="rounded bg-[var(--ux-surface-3)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ux-accent)]">
            book-box/v1
          </code>
          （CSS / JSON / 正则提取，Rust 原生解析，不依赖 WebView）。转换结果与无法转换的字段会完整记录在转换报告中。
        </div>
      </div>

      {!sourcesLoaded ? (
        <div className="flex flex-col gap-3">
          {Array.from({ length: 2 }).map((_, i) => (
            <Skeleton key={i} className="h-[116px] w-full rounded-3xl" />
          ))}
        </div>
      ) : sources.length === 0 ? (
        <EmptyState
          icon={<BookMarked className="h-7 w-7" />}
          title="还没有书源"
          description="导入 Legado JSON 书源文件，系统会自动转换为 book-box 自有规则并生成转换报告。转换完成后可立即测试、搜索。"
          action={
            <Button onClick={() => setImportOpen(true)}>
              <Upload className="h-4 w-4" />
              导入 Legado 书源
            </Button>
          }
        />
      ) : (
        <motion.div layout className="flex flex-col gap-3">
          {sources.map((source, index) => {
            const isTesting = testingId === source.id;
            const warnings = source.report?.warnings?.length ?? 0;
            const mappings = source.report?.fieldMappings?.length ?? 0;
            return (
              <motion.div
                key={source.id}
                layout
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.3, delay: Math.min(index * 0.04, 0.2) }}
              >
                <SectionCard className="p-4 transition-colors hover:border-[var(--ux-line-2)] md:p-5">
                  <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
                    <button
                      type="button"
                      onClick={() => navigate(`/sources/${source.id}`)}
                      className="flex min-w-0 flex-1 items-start gap-3.5 text-left focus-visible:outline-none"
                    >
                      <div className="relative grid h-12 w-12 shrink-0 place-items-center overflow-hidden rounded-2xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
                        <div className="absolute inset-0 grad-bg opacity-20" />
                        <Globe className="relative h-5 w-5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="truncate text-[15px] font-semibold text-[var(--ux-ink)] transition-colors hover:text-[var(--ux-accent)]">
                            {source.name}
                          </h3>
                          {source.testOk === true && (
                            <Badge tone="mint">
                              <CheckCircle2 className="h-3 w-3" />
                              可用
                            </Badge>
                          )}
                          {source.testOk === false && (
                            <Badge tone="danger">
                              <XCircle className="h-3 w-3" />
                              异常
                            </Badge>
                          )}
                          {source.testOk === null && <Badge tone="neutral">未测试</Badge>}
                          {!source.enabled && <Badge tone="warn">已停用</Badge>}
                          {(source.rule?.cookies ?? []).some((c) => c.origin === "login") && (
                            <Badge tone="mint">
                              <ShieldCheck className="h-3 w-3" />
                              已登录
                            </Badge>
                          )}
                          {(source.rule?.cookies ?? []).some((c) => c.origin === "cloudflare") && (
                            <Badge tone="accent">
                              <ShieldCheck className="h-3 w-3" />
                              CF 已放行
                            </Badge>
                          )}
                        </div>
                        <p className="mt-1 truncate text-xs text-[var(--ux-ink-3)]">{source.url}</p>
                        <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--ux-ink-2)]">
                          <span className="rounded-md bg-[var(--ux-surface-3)] px-1.5 py-0.5 font-mono text-[10px]">
                            {source.rule?.format || "book-box/v1"}
                          </span>
                          <span>{mappings} 项字段映射</span>
                          {warnings > 0 && (
                            <span className="inline-flex items-center gap-1 text-[var(--ux-warn)]">
                              <AlertCircle className="h-3 w-3" />
                              {warnings} 条警告
                            </span>
                          )}
                          <span className="text-[var(--ux-ink-3)]">
                            更新于 {formatRelativeTime(source.updatedAt)}
                          </span>
                        </div>
                      </div>
                    </button>

                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 sm:flex-col sm:items-end sm:justify-start">
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-[var(--ux-ink-2)]">
                          {source.enabled ? "已启用" : "已停用"}
                        </span>
                        <Switch
                          checked={source.enabled}
                          disabled={togglingId === source.id}
                          onCheckedChange={(v) => void toggleEnabled(source, v)}
                          aria-label={`启用或停用 ${source.name}`}
                        />
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          variant="glass"
                          size="sm"
                          onClick={() => void runTest(source)}
                          disabled={isTesting}
                        >
                          {isTesting ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <FlaskConical className="h-3.5 w-3.5" />
                          )}
                          {isTesting ? "测试中…" : "测试"}
                        </Button>
                        <Button
                          variant="glass"
                          size="sm"
                          onClick={() => setLoginSource(source)}
                        >
                          <LogIn className="h-3.5 w-3.5" />
                          登录
                        </Button>
                        <Button
                          variant="default"
                          size="sm"
                          onClick={() => navigate(`/sources/${source.id}`)}
                        >
                          详情与报告
                        </Button>
                        <IconButton
                          label="删除书源"
                          className="h-8 w-8 rounded-lg text-[var(--ux-ink-2)] hover:text-[var(--ux-danger)]"
                          onClick={() => setDeleteTarget(source)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </IconButton>
                      </div>
                    </div>
                  </div>
                  {source.testMsg && source.testOk === false && (
                    <div className="mt-3 rounded-xl border border-[rgb(var(--ux-danger-rgb)_/_0.28)] bg-[rgb(var(--ux-danger-rgb)_/_0.08)] px-3 py-2 text-[11px] leading-relaxed text-[var(--ux-danger)]">
                      上次测试：{source.testMsg}
                    </div>
                  )}
                </SectionCard>
              </motion.div>
            );
          })}
        </motion.div>
      )}

      <ImportSourceDialog open={importOpen} onOpenChange={setImportOpen} />

      <LoginDialog
        open={loginSource !== null}
        record={loginSource ?? sources[0]}
        onOpenChange={(open) => {
          if (!open) setLoginSource(null);
        }}
        onUpdated={(next) => {
          setLoginSource(next);
          void refreshSources();
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title="删除书源？"
        description={
          deleteTarget
            ? `将删除书源「${deleteTarget.name}」及其规则与转换报告。使用该书源的书籍将无法继续刷新目录与正文。此操作不可撤销。`
            : ""
        }
        confirmLabel="删除书源"
        danger
        loading={deleting}
        onConfirm={confirmDelete}
      />
    </div>
  );
}