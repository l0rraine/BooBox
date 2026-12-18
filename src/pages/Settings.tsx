import { useEffect, useRef, useState } from "react";
import {
  Activity,
  BookOpen,
  Check,
  Database,
  HardDrive,
  Info,
  Loader2,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Settings2,
  Sun,
  Trash2,
  Type,
  Wifi,
} from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Badge, SectionCard, Segmented } from "@/components/ui/misc";
import { Slider } from "@/components/ui/controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { cleanError, formatMs } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import type { AppSettings, SchedulerStatus } from "@/lib/types";

const readerThemes: { value: AppSettings["readerTheme"]; label: string; bg: string; ink: string }[] = [
  { value: "paper", label: "日间", bg: "#F7F3EA", ink: "#2A2620" },
  { value: "sepia", label: "羊皮纸", bg: "#EDE2CB", ink: "#3A2E1E" },
  { value: "green", label: "护眼", bg: "#DCE8DC", ink: "#1F3225" },
  { value: "night", label: "夜间", bg: "#111218", ink: "#D8D4CA" },
];

export function SettingsPage() {
  const settings = useAppStore((s) => s.settings);
  const settingsLoaded = useAppStore((s) => s.settingsLoaded);
  const persistSettings = useAppStore((s) => s.persistSettings);
  const updateSettingsLocal = useAppStore((s) => s.updateSettingsLocal);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);
  const refreshSources = useAppStore((s) => s.refreshSources);
  const refreshOverview = useAppStore((s) => s.refreshOverview);
  const overview = useAppStore((s) => s.overview);

  const [timeoutDraft, setTimeoutDraft] = useState(String(settings.timeoutMs));
  const [retriesDraft, setRetriesDraft] = useState(String(settings.maxRetries));
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [clearOpen, setClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [scheduler, setScheduler] = useState<SchedulerStatus | null>(null);
  const [schedulerLoading, setSchedulerLoading] = useState(false);
  const [resettingHost, setResettingHost] = useState<string | null>(null);
  const savedTimerRef = useRef<number | null>(null);
  const debounceRef = useRef<number | null>(null);

  const loadSchedulerStatus = async () => {
    setSchedulerLoading(true);
    try {
      setScheduler(await api.getSchedulerStatus());
    } catch {
      // 非 Tauri 环境忽略
    } finally {
      setSchedulerLoading(false);
    }
  };

  useEffect(() => {
    void loadSchedulerStatus();
  }, []);

  const resetCooldown = async (host?: string) => {
    setResettingHost(host ?? "*");
    try {
      await api.resetSchedulerCooldown(host ?? null);
      await loadSchedulerStatus();
      toast.success(host ? `已重置 ${host} 的冷却` : "已重置全部站点冷却");
    } catch (e) {
      toast.error("重置失败", cleanError(e));
    } finally {
      setResettingHost(null);
    }
  };

  useEffect(() => {
    setTimeoutDraft(String(settings.timeoutMs));
    setRetriesDraft(String(settings.maxRetries));
  }, [settings.timeoutMs, settings.maxRetries]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
      if (savedTimerRef.current) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  const flashSaved = () => {
    setSaveState("saved");
    if (savedTimerRef.current) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => setSaveState("idle"), 1800);
  };

  const saveNow = async (patch: Partial<AppSettings>) => {
    setSaveState("saving");
    try {
      await persistSettings(patch);
      flashSaved();
    } catch (e) {
      setSaveState("error");
      toast.error("保存设置失败", cleanError(e));
    }
  };

  const scheduleSave = (patch: Partial<AppSettings>, delay = 420) => {
    updateSettingsLocal(patch);
    setSaveState("saving");
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      void saveNow(patch);
    }, delay);
  };

  const commitNumberSettings = () => {
    const timeout = Math.min(120000, Math.max(3000, Number(timeoutDraft) || settings.timeoutMs));
    const retries = Math.min(5, Math.max(0, Math.round(Number(retriesDraft) || 0)));
    setTimeoutDraft(String(timeout));
    setRetriesDraft(String(retries));
    void saveNow({ timeoutMs: timeout, maxRetries: retries });
  };

  const clearCache = async () => {
    setClearing(true);
    const before = overview.cachedChapters;
    try {
      await api.clearCache();
      await Promise.all([refreshOverview(), refreshBookshelf(), refreshSources()]);
      toast.success("缓存已清空", `已删除 ${before} 章正文缓存，书架与阅读进度不受影响`);
      setClearOpen(false);
    } catch (e) {
      toast.error("清空缓存失败", cleanError(e));
    } finally {
      setClearing(false);
    }
  };

  const refreshAllData = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refreshBookshelf(), refreshSources(), refreshOverview()]);
      toast.success("数据已刷新");
    } finally {
      setRefreshing(false);
    }
  };

  if (!settingsLoaded) {
    return (
      <div className="page-enter flex items-center gap-2.5 py-16 text-sm text-[var(--ux-ink-2)]">
        <Loader2 className="h-4 w-4 animate-spin" />
        正在读取设置…
      </div>
    );
  }

  return (
    <div className="page-enter">
      <PageHeader
        eyebrow="Preferences"
        title="设置"
        subtitle="外观、阅读偏好、网络参数与本地数据管理"
        actions={
          <div className="flex items-center gap-2">
            {saveState === "saving" && (
              <span className="inline-flex items-center gap-1.5 text-xs text-[var(--ux-ink-2)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                正在保存…
              </span>
            )}
            {saveState === "saved" && (
              <span className="inline-flex items-center gap-1.5 text-xs text-[var(--ux-mint)]">
                <Check className="h-3.5 w-3.5" />
                已自动保存
              </span>
            )}
            {saveState === "error" && (
              <span className="text-xs text-[var(--ux-danger)]">保存失败</span>
            )}
          </div>
        }
      />

      <div className="grid gap-4 lg:grid-cols-2">
        {/* 外观 */}
        <SectionCard className="p-5 md:p-6">
          <div className="mb-5 flex items-center gap-2.5">
            <div className="grid h-9 w-9 place-items-center rounded-xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
              <Palette className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--ux-ink)]">界面外观</h2>
              <p className="text-xs text-[var(--ux-ink-2)]">应用整体的明暗主题</p>
            </div>
          </div>
          <Segmented<AppSettings["theme"]>
            value={settings.theme}
            onChange={(v) => void saveNow({ theme: v })}
            options={[
              { value: "dark", label: "深色", icon: <Moon className="h-3.5 w-3.5" /> },
              { value: "light", label: "浅色", icon: <Sun className="h-3.5 w-3.5" /> },
              { value: "system", label: "跟随系统", icon: <Monitor className="h-3.5 w-3.5" /> },
            ]}
            className="w-full"
          />
          <p className="mt-3 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
            深色采用 Lucian 风格玻璃与渐变高光；浅色为暖灰纸感底色。阅读器内部配色独立设置，不受此选项影响。
          </p>
        </SectionCard>

        {/* 阅读偏好 */}
        <SectionCard className="p-5 md:p-6">
          <div className="mb-5 flex items-center gap-2.5">
            <div className="grid h-9 w-9 place-items-center rounded-xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
              <Type className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--ux-ink)]">阅读偏好</h2>
              <p className="text-xs text-[var(--ux-ink-2)]">默认正文主题与排版，也可在阅读界面内随时调整</p>
            </div>
          </div>

          <p className="mb-2.5 text-xs font-medium text-[var(--ux-ink-2)]">默认阅读主题</p>
          <div className="grid grid-cols-4 gap-2">
            {readerThemes.map((t) => {
              const active = settings.readerTheme === t.value;
              return (
                <button
                  key={t.value}
                  type="button"
                  onClick={() => scheduleSave({ readerTheme: t.value }, 80)}
                  className={`flex flex-col items-center gap-2 rounded-2xl border p-2.5 transition-all ${
                    active
                      ? "border-[var(--ux-accent)] bg-[var(--ux-accent-soft)]"
                      : "border-[var(--ux-line)] hover:border-[var(--ux-line-2)]"
                  }`}
                >
                  <span
                    className="grid h-9 w-9 place-items-center rounded-full border border-black/10 text-[11px] font-semibold"
                    style={{ background: t.bg, color: t.ink }}
                  >
                    Aa
                  </span>
                  <span className="text-[11px] font-medium text-[var(--ux-ink)]">{t.label}</span>
                </button>
              );
            })}
          </div>

          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--ux-ink-2)]">正文字号</span>
                <span className="text-xs tabular-nums text-[var(--ux-ink-2)]">{settings.fontSize} px</span>
              </div>
              <Slider
                min={14}
                max={28}
                step={1}
                value={[settings.fontSize]}
                onValueChange={(v) => v[0] !== undefined && scheduleSave({ fontSize: v[0] })}
              />
            </div>
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--ux-ink-2)]">行间距</span>
                <span className="text-xs tabular-nums text-[var(--ux-ink-2)]">
                  {settings.lineHeight.toFixed(2)}
                </span>
              </div>
              <Slider
                min={1.4}
                max={2.4}
                step={0.05}
                value={[settings.lineHeight]}
                onValueChange={(v) =>
                  v[0] !== undefined &&
                  scheduleSave({ lineHeight: Math.round(v[0] * 100) / 100 })
                }
              />
            </div>
          </div>
          <p className="mt-4 inline-flex items-start gap-1.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
            <BookOpen className="mt-0.5 h-3 w-3 shrink-0" />
            更多排版选项（字体、段间距、版心宽度）可在阅读页面右上角的设置抽屉中调整。
          </p>
        </SectionCard>

        {/* 书籍解析 */}
        <SectionCard className="p-5 md:p-6">
          <div className="mb-5 flex items-center gap-2.5">
            <div className="grid h-9 w-9 place-items-center rounded-xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
              <Wifi className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--ux-ink)]">书籍解析与网络</h2>
              <p className="text-xs text-[var(--ux-ink-2)]">搜索、目录与正文请求的超时和重试策略</p>
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]" htmlFor="timeout-input">
                请求超时（毫秒）
              </label>
              <Input
                id="timeout-input"
                type="number"
                min={3000}
                max={120000}
                step={1000}
                value={timeoutDraft}
                onChange={(e) => setTimeoutDraft(e.target.value)}
                onBlur={commitNumberSettings}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                }}
                className="h-10 rounded-xl tabular-nums"
              />
              <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                范围 3000–120000 ms。书源规则里单独设置的超时优先生效。
              </p>
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]" htmlFor="retries-input">
                失败重试次数
              </label>
              <Input
                id="retries-input"
                type="number"
                min={0}
                max={5}
                step={1}
                value={retriesDraft}
                onChange={(e) => setRetriesDraft(e.target.value)}
                onBlur={commitNumberSettings}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                }}
                className="h-10 rounded-xl tabular-nums"
              />
              <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                设为 0 表示不重试，单次解析到超时即返回错误。
              </p>
            </div>
          </div>
          <div className="mt-4 flex items-start gap-2 rounded-xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] px-3.5 py-3 text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ux-accent)]" />
            正文解析采用 Rust 原生 HTTP 引擎（支持 FrontGuard 浏览器证明与滑块验证），不依赖隐藏 WebView，因此比 WebView 方案更快、更稳定。
          </div>
        </SectionCard>

        {/* 礼貌抓取与自动预取 */}
        <SectionCard className="p-5 md:p-6 lg:col-span-2">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="grid h-9 w-9 place-items-center rounded-xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
                <Activity className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[var(--ux-ink)]">礼貌抓取与自动预取</h2>
                <p className="text-xs text-[var(--ux-ink-2)]">
                  所有书源请求统一按站点限速排队，避免触发反爬 / 封禁
                </p>
              </div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void loadSchedulerStatus()}
              disabled={schedulerLoading}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${schedulerLoading ? "animate-spin" : ""}`} />
              刷新状态
            </Button>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-4">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--ux-ink-2)]">阅读时预取后 N 章</span>
                <span className="text-xs font-semibold tabular-nums text-[var(--ux-ink)]">
                  {settings.prefetchChapters === 0 ? "关闭" : `${settings.prefetchChapters} 章`}
                </span>
              </div>
              <Slider
                min={0}
                max={5}
                step={1}
                value={[settings.prefetchChapters]}
                onValueChange={(v) =>
                  v[0] !== undefined && scheduleSave({ prefetchChapters: v[0] }, 200)
                }
              />
              <p className="mt-2 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                打开一章后，后台按 P1 低优先级依次缓存后 {settings.prefetchChapters || 0}{" "}
                章（默认 3 章，0 为关闭）。当前章请求始终优先，预取失败静默不影响阅读。
              </p>
            </div>
            <div className="rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-4 text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
              <p className="mb-1 text-xs font-medium text-[var(--ux-ink)]">调度策略</p>
              <p>
                同一站点同一时刻只发 1 个请求（全局最多{" "}
                {scheduler?.maxGlobalConcurrency ?? 3} 个），基线间隔{" "}
                {((scheduler?.baseIntervalMs ?? 1300) / 1000).toFixed(1)} 秒并叠加 ±30% 随机抖动。
              </p>
              <p className="mt-1">
                优先级：P0 当前章 &gt; P1 预取 &gt; P2 刷新目录 &gt; P3 整本批量缓存。遇到 403 / 429 /
                503 / 超时会拉长间隔并进入整站冷却（{Math.round((scheduler?.cooldownBaseMs ?? 30000) / 1000)}
                秒起指数递增，尊重 Retry-After），连续 3 次触发熔断提示；成功后逐步恢复基线。
              </p>
              <p className="mt-1 text-[var(--ux-ink-3)]">
                冷却状态、任务进度均持久化到本地，重启后仍然有效。
              </p>
            </div>
          </div>

          <div className="mt-4 flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-[var(--ux-ink-2)]">站点限速状态</p>
            {scheduler && scheduler.hosts.length > 0 && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => void resetCooldown()}
                disabled={resettingHost !== null}
              >
                全部重置冷却
              </Button>
            )}
          </div>
          {scheduler && scheduler.hosts.length > 0 ? (
            <div className="mt-2 space-y-2">
              {scheduler.hosts.map((h) => (
                <div
                  key={h.host}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] px-3.5 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-[var(--ux-ink)]">{h.host}</span>
                      {h.circuitOpen && <Badge tone="danger">熔断中</Badge>}
                      {h.cooldownRemainingMs > 0 && !h.circuitOpen && (
                        <Badge tone="warn">
                          冷却 {Math.ceil(h.cooldownRemainingMs / 1000)} 秒
                        </Badge>
                      )}
                      <span className="text-[11px] text-[var(--ux-ink-3)]">
                        间隔 {(h.intervalMs / 1000).toFixed(1)} 秒
                        {h.intervalMs > h.baseIntervalMs
                          ? `（基线 ${(h.baseIntervalMs / 1000).toFixed(1)} 秒）`
                          : ""}
                      </span>
                    </div>
                    <p className="mt-1 break-words text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
                      请求 {h.totalRequests} 次 · 触发限流/失败 {h.totalBlocks} 次
                      {h.lastStatus ? ` · 最近状态 HTTP ${h.lastStatus}` : ""}
                      {h.lastLatencyMs > 0 ? ` · 耗时 ${formatMs(h.lastLatencyMs)}` : ""}
                      {h.lastError ? ` · ${h.lastError}` : ""}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => void resetCooldown(h.host)}
                    disabled={resettingHost !== null}
                  >
                    {resettingHost === h.host && <Loader2 className="h-3 w-3 animate-spin" />}
                    重置冷却
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <div className="mt-2 rounded-2xl border border-dashed border-[var(--ux-line)] px-3.5 py-4 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
              暂无已记录的站点请求。完成搜索、刷新目录或阅读后，这里会显示各站点的当前间隔、冷却倒计时与触发次数。
            </div>
          )}
        </SectionCard>

        {/* 数据管理 */}
        <SectionCard className="p-5 md:p-6">
          <div className="mb-5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="grid h-9 w-9 place-items-center rounded-xl bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]">
                <Database className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[var(--ux-ink)]">数据与缓存</h2>
                <p className="text-xs text-[var(--ux-ink-2)]">本地 SQLite 存储，离线保存书架与阅读进度</p>
              </div>
            </div>
            <Button variant="ghost" size="sm" onClick={() => void refreshAllData()} disabled={refreshing}>
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
              刷新
            </Button>
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <StatTile label="书架书籍" value={overview.books} />
            <StatTile label="书源数量" value={overview.sources} />
            <StatTile label="已同步章节" value={overview.chapters} />
            <StatTile label="正文缓存" value={overview.cachedChapters} />
          </div>

          <div className="mt-4 flex flex-col gap-3 rounded-2xl border border-[var(--ux-line)] p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="text-xs font-medium text-[var(--ux-ink)]">清空章节正文缓存</p>
              <p className="mt-1 text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
                删除已缓存的正文，下次阅读将重新从书源解析。不会影响书架、目录、阅读进度与书源规则。
              </p>
            </div>
            <Button
              variant="danger"
              size="sm"
              className="shrink-0"
              onClick={() => setClearOpen(true)}
              disabled={clearing || overview.cachedChapters === 0}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {overview.cachedChapters === 0 ? "暂无缓存" : "清空缓存"}
            </Button>
          </div>
        </SectionCard>
      </div>

      {/* 关于 */}
      <SectionCard className="mt-4 p-5 md:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl grad-bg text-[var(--ux-on-accent)]">
              <HardDrive className="h-4.5 w-4.5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--ux-ink)]">book-box 书匣</h2>
                <Badge tone="neutral">v0.1.0</Badge>
                <Badge tone="accent">Tauri 2 · Windows + Android</Badge>
              </div>
              <p className="mt-1.5 max-w-2xl text-xs leading-relaxed text-[var(--ux-ink-2)]">
                本地优先的双端阅读器。自有书源规则格式{" "}
                <code className="rounded bg-[var(--ux-surface-3)] px-1 font-mono text-[10.5px] text-[var(--ux-accent)]">
                  book-box/v1
                </code>
                ，支持导入 Legado 书源并转换为自有规则；Rust 原生解析引擎负责搜索、详情、目录与正文抓取。
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--ux-ink-3)]">
            <Settings2 className="h-3.5 w-3.5" />
            数据仅保存在本机
          </div>
        </div>
      </SectionCard>

      <ConfirmDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        title="清空正文缓存？"
        description={`将删除 ${overview.cachedChapters} 章已缓存的正文内容。下次阅读这些章节时会重新请求书源解析，书架与阅读进度不受影响。`}
        confirmLabel="清空缓存"
        danger
        loading={clearing}
        onConfirm={clearCache}
      />
    </div>
  );
}

function StatTile({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] px-3 py-3 text-center">
      <p className="text-xl font-semibold tabular-nums tracking-tight text-[var(--ux-ink)]">{value}</p>
      <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">{label}</p>
    </div>
  );
}