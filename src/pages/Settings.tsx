import { AppUpdate } from "@/components/AppUpdate";
import { getVersion } from "@tauri-apps/api/app";
import { ReadingRules } from "@/components/ReadingRules";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { open, save as saveFile } from "@tauri-apps/plugin-dialog";
import { isAndroid } from "@/lib/android";
import {
  ArrowLeft,
  BookText,
  Check,
  ChevronRight,
  Cloud,
  CloudDownload,
  CloudUpload,
  Database,
  Download,
  Eye,
  EyeOff,
  HardDriveDownload,
  Info,
  Loader2,
  Monitor,
  Moon,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sun,
  Trash2,
  Volume2,
} from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Sheet } from "@/components/ui/sheet";
import { Slider, Switch } from "@/components/ui/controls";
import { api } from "@/lib/api";
import { systemTtsAvailable, systemTtsInfo, waitSystemTtsInfo, type SystemTtsInfo } from "@/lib/systemTts";
import { createTtsPlayer, ttsDelete, ttsDownload, ttsInfo, type TtsInfo, type TtsModelInfo, type TtsPlayerLike } from "@/lib/tts";
import { TTS_PARAMS_DEFAULT, type BackupInfo, type CustomDetector, type GuardDetector, type TtsModelParams } from "@/lib/types";
import { cleanError, cn } from "@/lib/utils";

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";

const SYSTEM_TTS_ID = "system";

function providerLabel(id: string): string {
  switch (id) {
    case "hojo40":
      return "Hojo 40M";
    case "hojo80":
      return "Hojo 80M";
    case "mimo":
      return "MiMo 在线";
    case "system":
      return "系统 TTS";
    default:
      return id || "未选择";
  }
}

const GUARD_OPTIONS = [
  { value: "auto", label: "自动处理", desc: "正文为空时自动检测并尝试放行或弹出验证窗口" },
  { value: "ask", label: "询问弹出", desc: "发现站点验证时先提示用户确认" },
  { value: "off", label: "禁用守卫", desc: "不检测站点验证" },
] as const;

const PAPER_THEMES: { value: "paper" | "sepia" | "green" | "night"; label: string; bg: string; fg: string }[] = [
  { value: "paper", label: "日间", bg: "#FAF8F4", fg: "#24211D" },
  { value: "sepia", label: "羊皮", bg: "#F0E6D2", fg: "#3A2E20" },
  { value: "green", label: "护眼", bg: "#E2ECE1", fg: "#1F3022" },
  { value: "night", label: "夜间", bg: "#121316", fg: "#C9C5BC" },
];

function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  disabled,
}: {
  options: { label: string; value: T }[];
  value: T;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-wrap rounded-2xl bg-[var(--ux-surface-2)] p-1">
      {options.map((o) => {
        const active = value === o.value;
        return (
          <button
            key={String(o.value)}
            type="button"
            disabled={disabled}
            onClick={() => onChange(o.value)}
            className={cn(
              "min-h-8 rounded-full px-2.5 text-xs font-medium transition-colors disabled:opacity-50",
              active
                ? "bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-sm"
                : "text-[var(--ux-ink-2)] hover:text-[var(--ux-ink)]",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function SubHeader({ title, desc }: { title: string; desc?: string }) {
  const navigate = useNavigate();
  return (
    <div className="mb-5">
      <button
        type="button"
        onClick={() => navigate("/settings")}
        className="mb-3 inline-flex items-center gap-1.5 text-sm font-medium text-[var(--ux-ink-2)] hover:text-[var(--ux-ink)]"
      >
        <ArrowLeft className="h-4 w-4" />
        返回设置
      </button>
      <h1 className="text-[24px] font-semibold tracking-tight text-[var(--ux-ink)] md:text-[28px]">{title}</h1>
      {desc && <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ux-ink-2)]">{desc}</p>}
    </div>
  );
}

export function SettingsPage() {
  const { section } = useParams<{ section?: string }>();
  if (section === "tts") return <TtsSection />;
  if (section === "storage") return <StorageSection />;
  if (section === "guard") return <GuardSection />;
  if (section === "backup") return <BackupSection />;
  return <SettingsHome />;
}

/* ============================== 设置主页 ============================== */

function SettingsHome() {
  const [version, setVersion] = useState("");
  useEffect(() => { void getVersion().then(setVersion).catch(() => {}); }, []);
  const navigate = useNavigate();
  const settings = useAppStore((s) => s.settings);
  const overview = useAppStore((s) => s.overview);
  const sources = useAppStore((s) => s.sources);
  const persistSettings = useAppStore((s) => s.persistSettings);
  const refreshOverview = useAppStore((s) => s.refreshOverview);

  useEffect(() => {
    void refreshOverview();
  }, [refreshOverview]);

  const setTheme = async (theme: "light" | "dark" | "system") => {
    try {
      await persistSettings({ theme });
    } catch (e) {
      toast.error("切换主题失败", cleanError(e));
    }
  };

  const cacheBytes = (overview.cacheTextBytes ?? 0) + (overview.coverBytes ?? 0);
  const guardLabel = GUARD_OPTIONS.find((o) => o.value === (settings.globalGuardMode ?? "auto"))?.label ?? "自动处理";
  const overrideCount = sources.filter((s) => s.rule.guardMode && s.rule.guardMode !== "inherit").length;

  return (
    <div className="page-enter mx-auto min-w-0 max-w-2xl overflow-x-clip [overflow-wrap:anywhere]">
      <header className="mb-4 md:mb-8">
        <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-[var(--ux-ink)] md:text-[32px]">设置</h1>
        <p className="mt-1.5 text-[13px] text-[var(--ux-ink-2)]">外观、阅读默认、朗读与缓存</p>
      </header>

      {/* 外观与阅读 */}
      <p className="mb-2 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">外观与阅读</p>
      <section className="paper-card mb-5 divide-y divide-[var(--ux-line)] p-5">
        <div className="pt-0">
          <div className="flex items-center gap-3">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-[var(--ux-surface-2)] text-[var(--ux-ink)]">
              <Sun className="h-4 w-4" />
            </span>
            <div>
              <p className="text-[14.5px] font-medium text-[var(--ux-ink)]">外观模式</p>
              <p className="mt-0.5 text-xs text-[var(--ux-ink-3)]">支持跟随系统自动切换深浅色</p>
            </div>
          </div>
          <div className="mt-3">
            <div className="grid grid-cols-3 gap-1 rounded-full bg-[var(--ux-surface-2)] p-1">
              {(
                [
                  ["system", "跟随系统", Monitor],
                  ["light", "浅色", Sun],
                  ["dark", "深色", Moon],
                ] as const
              ).map(([v, label, Icon]) => {
                const active = (settings.theme ?? "light") === v;
                return (
                  <button
                    key={v}
                    type="button"
                    onClick={() => void setTheme(v)}
                    className={cn(
                      "inline-flex h-9 items-center justify-center gap-1.5 rounded-full text-xs font-medium transition-colors",
                      active
                        ? "bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-sm"
                        : "text-[var(--ux-ink-2)] hover:text-[var(--ux-ink)]",
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="pt-4">
          <div className="flex items-center gap-3">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-[var(--ux-surface-2)] text-[var(--ux-ink)]">
              <BookText className="h-4 w-4" />
            </span>
            <div>
              <p className="text-[14.5px] font-medium text-[var(--ux-ink)]">默认阅读纸色</p>
              <p className="mt-0.5 text-xs text-[var(--ux-ink-3)]">进入阅读器时使用的默认纸色，可随时切换</p>
            </div>
          </div>
          <div className="mt-3 grid grid-cols-4 gap-2">
            {PAPER_THEMES.map((t) => {
              const active = (settings.readerTheme ?? "paper") === t.value;
              return (
                <button
                  key={t.value}
                  type="button"
                  onClick={async () => {
                    try {
                      await persistSettings({ readerTheme: t.value });
                    } catch (e) {
                      toast.error("保存失败", cleanError(e));
                    }
                  }}
                  style={{ background: t.bg, color: t.fg }}
                  className={cn(
                    "flex h-10 items-center justify-center gap-1 rounded-[12px] border text-xs font-medium transition-all",
                    active ? "border-[var(--ux-accent)] ring-2 ring-[rgb(var(--ux-accent-rgb)/0.35)]" : "border-[var(--ux-line)]",
                  )}
                >
                  {active && <Check className="h-3.5 w-3.5" />}
                  {t.label}
                </button>
              );
            })}
          </div>
        </div>

      </section>

      {/* 语音朗读 */}
      <p className="mb-2 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">语音朗读 (TTS)</p>
      <section className="paper-card mb-5 overflow-hidden">
        <button
          type="button"
          onClick={() => navigate("/settings/tts")}
          className="flex w-full items-center gap-3 px-5 py-4 text-left transition-colors hover:bg-[var(--ux-surface-2)]"
        >
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-[var(--ux-surface-2)] text-[var(--ux-ink)]">
            <Volume2 className="h-4 w-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[14.5px] font-medium text-[var(--ux-ink)]">朗读引擎与参数</span>
            <span className="mt-0.5 block truncate text-xs text-[var(--ux-ink-3)]">
              Hojo 本地模型、MiMo 在线与系统语音
            </span>
          </span>
          <span className="shrink-0 text-[13px] text-[var(--ux-ink-2)]">
            {providerLabel(settings.ttsProvider)} ›
          </span>
        </button>
        <div className="flex items-center gap-3 border-t border-[var(--ux-line)] px-5 py-3.5">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-[var(--ux-surface-2)] text-[var(--ux-ink)]">
            <Smartphone className="h-4 w-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[14.5px] font-medium text-[var(--ux-ink)]">后台听书保活</span>
            <span className="mt-0.5 block text-[11px] text-[var(--ux-ink-3)]">Android 前台服务常驻，锁屏后继续朗读</span>
          </span>
          <Switch
            checked={settings.ttsKeepAlive ?? true}
            onCheckedChange={async (v) => {
              try {
                await persistSettings({ ttsKeepAlive: v });
              } catch (e) {
                toast.error("保存失败", cleanError(e));
              }
            }}
          />
        </div>
      </section>

      {/* 网络与缓存 */}
      <p className="mb-2 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">网络、缓存与书源守卫</p>
      <section className="paper-card overflow-hidden">
        <SettingsLinkRow
          icon={<Database className="h-[18px] w-[18px]" />}
          title="正文与缓存"
          sub={`已缓存 ${overview.cachedChapters} 章 · 共占用 ${formatBytes(cacheBytes)}`}
          value={`${formatBytes(cacheBytes)} ›`}
          onClick={() => navigate("/settings/storage")}
        />
        <SettingsLinkRow
          icon={<ShieldCheck className="h-[18px] w-[18px]" />}
          title="站点守卫与 Cookie"
          sub={`全局策略：${guardLabel}${overrideCount > 0 ? ` · ${overrideCount} 个书源单独配置` : ""}`}
          value="›"
          onClick={() => navigate("/settings/guard")}
        />
        <SettingsLinkRow
          icon={<Cloud className="h-[18px] w-[18px]" />}
          title="备份与恢复"
          sub={settings.webdavUrl ? `本地目录 + WebDAV（${settings.webdavUrl.replace(/^https?:\/\//, "").slice(0, 28)}）` : "本地目录备份 · 可配置 WebDAV 云端同步"}
          value="›"
          onClick={() => navigate("/settings/backup")}
        />
      </section>

      <AppUpdate version={version} />
    </div>
  );
}

function SettingsLinkRow({
  icon,
  title,
  sub,
  value,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  sub: string;
  value?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-3 border-b border-[var(--ux-line)] px-5 py-4 text-left transition-colors last:border-b-0 hover:bg-[var(--ux-surface-2)]"
    >
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-[var(--ux-surface-2)] text-[var(--ux-ink)]">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[14.5px] font-medium text-[var(--ux-ink)]">{title}</span>
        <span className="mt-0.5 block truncate text-xs text-[var(--ux-ink-3)]">{sub}</span>
      </span>
      {value && <span className="shrink-0 text-[13px] text-[var(--ux-ink-2)]">{value}</span>}
      {!value && <ChevronRight className="h-4 w-4 shrink-0 text-[var(--ux-ink-3)]" />}
    </button>
  );
}

/* ============================== 朗读 TTS ============================== */

function defaultVoiceFor(provider: string, models: TtsModelInfo[], sys: SystemTtsInfo | null): string {
  if (provider === SYSTEM_TTS_ID) {
    const zh = sys?.voices.find((v) => v.locale.startsWith("zh") || v.display === "普通话");
    return zh?.name ?? sys?.voices[0]?.name ?? "";
  }
  if (provider === "mimo") return "mimo_default";
  return models.find((m) => m.id === provider)?.voices[0] ?? "";
}

function voiceTagOf(label: string, value: string): "女声" | "男声" | "旁白" {
  const s = `${label} ${value}`.toLowerCase();
  if (/女|female|woman|girl|xiaoxiao|xiaoyi|xiaohan|xiaomo|xiaoxuan|xiaochen|晓|女声|温婉|温柔|轻甜|清朗|清澈/.test(s)) return "女声";
  if (/男|male|\bman\b|boy|yunxi|yunyang|yunjian|yunze|yunfeng|云希|云扬|云健|云泽|云枫|男声|低沉|磁性|大叔|儒雅|醇厚/.test(s)) return "男声";
  return "旁白";
}

function TtsSection() {
  const settings = useAppStore((s) => s.settings);
  const persistSettings = useAppStore((s) => s.persistSettings);

  const [info, setInfo] = useState<TtsInfo | null>(null);
  const [sysInfo, setSysInfo] = useState<SystemTtsInfo | null>(() => systemTtsInfo());
  const [downloading, setDownloading] = useState<string | null>(null);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceQuery, setVoiceQuery] = useState("");
  const [voiceTag, setVoiceTag] = useState<"all" | "女声" | "男声" | "旁白">("all");
  const [auditioning, setAuditioning] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [mimoKey, setMimoKey] = useState(settings.ttsMimoKey ?? "");
  const playerRef = useRef<TtsPlayerLike | null>(null);
  const sysAvail = systemTtsAvailable();

  const refreshInfo = useCallback(async () => {
    try {
      setInfo(await ttsInfo());
    } catch {
      setInfo(null);
    }
  }, []);

  useEffect(() => {
    setMimoKey(settings.ttsMimoKey ?? "");
  }, [settings.ttsMimoKey]);

  useEffect(() => {
    void refreshInfo();
    if (sysAvail) {
      void waitSystemTtsInfo(4000).then((r) => {
        if (r) setSysInfo(r);
      });
    }
    return () => {
      playerRef.current?.stop();
      playerRef.current = null;
    };
  }, [refreshInfo, sysAvail]);

  const provider = settings.ttsProvider || info?.provider || "hojo40";
  const models = info?.models ?? [];
  const currentModel = models.find((m) => m.id === provider);

  const voices: { value: string; label: string; sub?: string; tag: "女声" | "男声" | "旁白" }[] = useMemo(() => {
    if (provider === SYSTEM_TTS_ID) {
      return (sysInfo?.voices ?? []).map((v) => {
        const label = v.display || v.label || v.name;
        return {
          value: v.name,
          label,
          sub: `${v.locale}${v.network ? " · 网络音色" : ""}${v.installed ? "" : " · 未安装"}`,
          tag: voiceTagOf(label, v.name),
        };
      });
    }
    if (provider === "mimo") {
      return (currentModel?.voices.length ? currentModel.voices : ["mimo_default"]).map((v) => ({
        value: v,
        label: v === "mimo_default" ? "MiMo 默认音色" : v,
        sub: "在线合成 · 音质自然",
        tag: (v === "mimo_default" ? "旁白" : ["冰糖", "茉莉", "Mia", "Chloe"].includes(v) ? "女声" : "男声") as "旁白" | "女声" | "男声",
      }));
    }
    const list = currentModel?.voices ?? [];
    return list.map((v) => ({ value: v, label: v, tag: voiceTagOf(v, v) }));
  }, [provider, sysInfo, currentModel, settings.ttsVoice]);

  const filteredVoices = useMemo(() => {
    const q = voiceQuery.trim().toLowerCase();
    return voices.filter((v) => {
      if (voiceTag !== "all" && v.tag !== voiceTag) return false;
      if (!q) return true;
      return v.label.toLowerCase().includes(q) || v.value.toLowerCase().includes(q) || (v.sub ?? "").toLowerCase().includes(q);
    });
  }, [voices, voiceQuery, voiceTag]);

  const activeVoice = voices.find((v) => v.value === (settings.ttsVoice ?? ""))?.label ?? (settings.ttsVoice || "未选择");

  const stopAudition = () => {
    playerRef.current?.stop();
    playerRef.current = null;
    setAuditioning(false);
  };

  const cfgOf = (voiceOverride?: string) => ({
    provider,
    voice: voiceOverride ?? settings.ttsVoice ?? "",
    speed: settings.ttsSpeed ?? 1,
    pitch: settings.ttsPitch ?? 1,
    apiKey: settings.ttsMimoKey ?? "",
    style: settings.ttsStyle ?? "",
    params: (settings.ttsModelParams ?? {})[provider],
  });

  const pickProvider = async (id: string) => {
    stopAudition();
    const remembered = settings.ttsVoices?.[id];
    const voice = remembered || defaultVoiceFor(id, models, sysInfo);
    try {
      await persistSettings({ ttsProvider: id, ttsVoice: voice });
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    }
  };

  const pickVoice = async (voice: string) => {
    try {
      await persistSettings({
        ttsVoice: voice,
        ttsVoices: { ...(settings.ttsVoices ?? {}), [provider]: voice },
      });
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    }
  };

  const audit = async (voiceOverride?: string) => {
    stopAudition();
    setAuditioning(true);
    try {
      const player = createTtsPlayer(cfgOf(voiceOverride));
      playerRef.current = player;
      player.onEnd = () => {
        setAuditioning(false);
        playerRef.current = null;
      };
      player.onError = (msg) => {
        toast.error("试听失败", msg);
        setAuditioning(false);
        playerRef.current = null;
      };
      player.start([{ text: "这是一段试听，听听这个声音读小说合不合适。", para: 0 }], 0);
    } catch (e) {
      toast.error("试听失败", cleanError(e));
      setAuditioning(false);
    }
  };

  const download = async (model: string) => {
    setDownloading(model);
    try {
      await ttsDownload(model);
      toast.success("模型下载完成");
      await refreshInfo();
    } catch (e) {
      toast.error("下载失败", cleanError(e));
    } finally {
      setDownloading(null);
    }
  };

  const removeModel = async (model: string) => {
    try {
      await ttsDelete(model);
      toast.success("已删除模型文件");
      await refreshInfo();
    } catch (e) {
      toast.error("删除失败", cleanError(e));
    }
  };

  const currentParams: TtsModelParams = { ...TTS_PARAMS_DEFAULT, ...((settings.ttsModelParams ?? {})[provider] ?? {}) };
  const saveParams = async (patch: Partial<TtsModelParams>) => {
    const next = { ...(settings.ttsModelParams ?? {}), [provider]: { ...currentParams, ...patch } };
    try {
      await persistSettings({ ttsModelParams: next });
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    }
  };

  const KNOWN: Record<string, { name: string; desc: string }> = {
    hojo40: { name: "Hojo 40M 本地", desc: "约 40MB，低功耗快速推理，适合日常手机本地听书" },
    hojo80: { name: "Hojo 80M 本地", desc: "约 80MB，更自然的韵律与停顿，推荐旗舰机型" },
    mimo: { name: "MiMo 2.5 在线", desc: "使用预置音色，填入 API Key 后可试听" },
    system: { name: "系统 TTS", desc: "调用系统原生语音引擎，零体积、即开即用" },
  };

  const providerCards: { id: string; name: string; desc: string }[] = [];
  for (const id of ["hojo40", "hojo80"]) {
    const m = models.find((x) => x.id === id);
    if (m || !info) {
      providerCards.push({ id, name: KNOWN[id].name, desc: KNOWN[id].desc });
    }
  }
  for (const m of models) {
    if (providerCards.some((c) => c.id === m.id)) continue;
    providerCards.push({ id: m.id, name: m.name || providerLabel(m.id), desc: KNOWN[m.id]?.desc || m.hint || "本地离线合成" });
  }
  if (!providerCards.some((c) => c.id === "mimo")) {
    providerCards.push({ id: "mimo", name: KNOWN.mimo.name, desc: KNOWN.mimo.desc });
  }
  if (sysAvail || provider === SYSTEM_TTS_ID) {
    providerCards.push({ id: SYSTEM_TTS_ID, name: KNOWN.system.name, desc: KNOWN.system.desc });
  }

  const isLocal = provider !== "mimo" && provider !== SYSTEM_TTS_ID;

  return (
    <div className="page-enter mx-auto min-w-0 max-w-2xl overflow-x-clip [overflow-wrap:anywhere] pb-4">
      <SubHeader title="朗读" desc="选择朗读引擎、音色与语速。朗读时可在阅读器底部悬浮条里随时暂停或调整。" />

      {/* 引擎 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">选择引擎</p>
      <section className="mb-6 flex flex-col gap-2.5">
        {providerCards.map((p) => {
          const active = provider === p.id;
          const model = p.id === "mimo" || p.id === SYSTEM_TTS_ID ? undefined : models.find((m) => m.id === p.id);
          return (
            <div
              key={p.id}
              role="button"
              tabIndex={0}
              onClick={() => void pickProvider(p.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void pickProvider(p.id);
              }}
              className={cn(
                "cursor-pointer rounded-[22px] border p-4 transition-colors",
                active ? "border-[var(--ux-accent)] bg-[var(--ux-accent-soft)]" : "border-[var(--ux-line)] bg-[var(--ux-surface)]",
              )}
            >
              <div className="flex items-start gap-3">
                <span
                  className={cn(
                    "mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full border",
                    active ? "border-[var(--ux-accent)] bg-[var(--ux-accent)] text-[var(--ux-on-accent)]" : "border-[var(--ux-line-2)]",
                  )}
                >
                  {active && <Check className="h-3 w-3" />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-[var(--ux-ink)]">
                    {p.name}
                    {model?.installed && (
                      <span className="rounded-full bg-[rgb(var(--ux-mint-rgb)/0.14)] px-2 py-0.5 text-[10px] font-medium text-[var(--ux-mint)]">
                        已下载 · {formatBytes(model.bytes)}
                      </span>
                    )}
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">{p.desc}</p>
                </div>
              </div>
              {model && !model.installed && p.id !== SYSTEM_TTS_ID && (
                <div className="mt-3 flex items-center gap-2 pl-8">
                  <button
                    type="button"
                    disabled={downloading !== null}
                    onClick={(e) => {
                      e.stopPropagation();
                      void download(model.id);
                    }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--ux-ink)] px-3.5 text-xs font-medium text-[var(--ux-page)] disabled:opacity-50"
                  >
                    {downloading === model.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                    {downloading === model.id ? "下载中…" : `下载模型（${formatBytes(model.bytes)}）`}
                  </button>
                </div>
              )}
              {model && model.installed && active && (
                <div className="mt-3 flex items-center gap-2 pl-8">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void removeModel(model.id);
                    }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-[var(--ux-danger)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    删除模型文件
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </section>

      {/* 音色与语速 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">音色与语速</p>
      <section className="paper-card mb-4 overflow-hidden">
        <button
          type="button"
          onClick={() => {
            setVoiceQuery("");
            setVoiceTag("all");
            setVoiceOpen(true);
          }}
          className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-[var(--ux-surface-2)]"
        >
          <span className="min-w-0">
            <span className="block text-[15px] font-semibold text-[var(--ux-ink)]">模型音色</span>
            <span className="mt-0.5 block text-xs text-[var(--ux-ink-2)]">
              {voices.length > 0 ? `${voices.length} 个音色可选 · 支持搜索与试听` : "该引擎暂无可选音色"}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--ux-accent)]">
            <span className="max-w-[130px] truncate">{activeVoice}</span>
            <ChevronRight className="h-3.5 w-3.5" />
          </span>
        </button>

        <div className="border-t border-[var(--ux-line)] px-5 py-4">
          <div className="flex items-center justify-between">
            <p className="text-[13px] font-medium text-[var(--ux-ink)]">播放语速（通用）</p>
            <span className="text-xs font-medium tabular-nums text-[var(--ux-accent)]">{(settings.ttsSpeed ?? 1).toFixed(2)}×</span>
          </div>
          <Slider
            className="mt-2"
            min={0.5}
            max={2}
            step={0.05}
            value={[settings.ttsSpeed ?? 1]}
            onValueChange={([v]) => void persistSettings({ ttsSpeed: v }).catch(() => undefined)}
          />
          <div className="mt-1 flex justify-between text-[10px] text-[var(--ux-ink-3)]">
            <span>0.5× 慢</span>
            <span>1.0× 原速</span>
            <span>2.0× 快</span>
          </div>
        </div>

        {provider === SYSTEM_TTS_ID && (
          <div className="border-t border-[var(--ux-line)] px-5 py-4">
            <div className="flex items-center justify-between">
              <p className="text-[13px] font-medium text-[var(--ux-ink)]">音调（系统 TTS 原生支持）</p>
              <span className="text-xs font-medium tabular-nums text-[var(--ux-accent)]">{(settings.ttsPitch ?? 1).toFixed(2)}</span>
            </div>
            <Slider
              className="mt-2"
              min={0.5}
              max={2}
              step={0.05}
              value={[settings.ttsPitch ?? 1]}
              onValueChange={([v]) => void persistSettings({ ttsPitch: v }).catch(() => undefined)}
            />
            <div className="mt-1 flex justify-between text-[10px] text-[var(--ux-ink-3)]">
              <span>0.5 低沉</span>
              <span>1.0 默认</span>
              <span>2.0 清亮</span>
            </div>
          </div>
        )}
      </section>

      {provider === "hojo40" && <ReadingRules />}

      {/* 本地推理参数 */}
      {isLocal && (
        <>
          <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">本地推理参数 (ONNX)</p>
          <div className="mb-3 flex flex-wrap gap-2">
            {([["平稳", 0.65, 0.88], ["自然", 0.8, 0.95], ["生动", provider === "hojo40" ? 0.86 : 0.93, provider === "hojo40" ? 0.95 : 0.97]] as const).map(([label, temperature, topP]) =>
              <button key={label} className="rounded-full bg-[var(--ux-surface-2)] px-4 py-2 text-xs aria-pressed:bg-[var(--ux-accent-soft)] aria-pressed:text-[var(--ux-accent)]"
                aria-pressed={currentParams.temperature === temperature && currentParams.topP === topP}
                onClick={() => void saveParams({ temperature, topP })}>{label}</button>)}
          </div>
          <section className="paper-card mb-4 space-y-4 p-5">
            <ParamSlider
              label="Temperature"
              min={0.1}
              max={1.5}
              step={0.05}
              value={currentParams.temperature}
              format={(v) => v.toFixed(2)}
              onChange={(v) => void saveParams({ temperature: v })}
            />
            <ParamSlider
              label="Top P"
              min={0.5}
              max={1}
              step={0.01}
              value={currentParams.topP}
              format={(v) => v.toFixed(2)}
              onChange={(v) => void saveParams({ topP: v })}
            />
            <ParamSlider
              label="Repetition Penalty"
              min={1}
              max={1.5}
              step={0.02}
              value={currentParams.repetitionPenalty}
              format={(v) => v.toFixed(2)}
              onChange={(v) => void saveParams({ repetitionPenalty: v })}
            />
            <ParamSlider
              label="Max New Tokens"
              min={128}
              max={4096}
              step={64}
              value={currentParams.maxNewTokens}
              format={(v) => String(Math.round(v))}
              onChange={(v) => void saveParams({ maxNewTokens: Math.round(v) })}
            />
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-[13px] font-medium text-[var(--ux-ink)]">Seed 随机种子</p>
                <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">固定种子时同一句结果可复现</p>
              </div>
              <input
                type="number"
                min={0}
                max={4294967295}
                step={1}
                value={currentParams.seed}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n >= 0) void saveParams({ seed: Math.floor(n) });
                }}
                className="h-9 w-[110px] shrink-0 rounded-[12px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3 text-center text-sm tabular-nums text-[var(--ux-ink)] outline-none focus:border-[var(--ux-accent)]"
              />
            </div>
            <button
              type="button"
              onClick={() => void saveParams(TTS_PARAMS_DEFAULT)}
              className="h-9 rounded-full border border-[var(--ux-line-2)] px-4 text-xs font-medium text-[var(--ux-ink)]"
            >
              恢复默认参数
            </button>
          </section>
        </>
      )}

      {/* MiMo 在线配置 */}
      {provider === "mimo" && (
        <>
          <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">MiMo 在线配置</p>
          <section className="paper-card mb-4 p-5">
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]">API Key</span>
              <div className="flex items-center gap-2">
                <input
                  type={showKey ? "text" : "password"}
                  value={mimoKey}
                  onChange={(e) => setMimoKey(e.target.value)}
                  onBlur={() => {
                    const v = mimoKey.trim();
                    if (v !== (settings.ttsMimoKey ?? "")) {
                      void persistSettings({ ttsMimoKey: v }).catch((e) => toast.error("保存失败", cleanError(e)));
                    }
                  }}
                  placeholder="粘贴 MiMo API Key"
                  autoComplete="off"
                  className="h-11 min-w-0 flex-1 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
                />
                <button
                  type="button"
                  aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                  onClick={() => setShowKey((v) => !v)}
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-[14px] bg-[var(--ux-surface-2)] text-[var(--ux-ink-2)]"
                >
                  {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </label>
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">仅保存在本机设置里，用于在线合成语音。</p>
          </section>
        </>
      )}

      {/* 音色选择底部弹层 */}
      <Sheet
        open={voiceOpen}
        onClose={() => {
          stopAudition();
          setVoiceOpen(false);
        }}
        title={`选择音色 · ${providerLabel(provider)}`}
        description={voices.length > 0 ? `共 ${voices.length} 个音色，支持搜索、按风格筛选与试听` : undefined}
      >
        <div className="flex flex-col">
          <input
            value={voiceQuery}
            onChange={(e) => setVoiceQuery(e.target.value)}
            placeholder="搜索音色名称或风格…"
            className="h-10 w-full shrink-0 rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-4 text-[13px] outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
          />
          <div className="mb-2 mt-3 flex flex-wrap gap-1.5">
            {(
              [
                ["all", "全部"],
                ["女声", "女声"],
                ["男声", "男声"],
                ["旁白", "旁白"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setVoiceTag(k)}
                className={cn(
                  "h-8 shrink-0 rounded-full px-3.5 text-xs font-medium transition-colors",
                  voiceTag === k
                    ? "bg-[var(--ux-ink)] text-[var(--ux-page)]"
                    : "border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)]",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          {voices.length === 0 ? (
            <p className="py-8 text-center text-xs leading-relaxed text-[var(--ux-ink-2)]">
              {provider === SYSTEM_TTS_ID
                ? "没有检测到系统语音引擎，请到系统设置中安装或启用文字转语音引擎。"
                : currentModel && !currentModel.installed
                  ? "模型尚未下载，下载完成后可选择音色。"
                  : "该引擎没有可选音色，将使用默认音色。"}
            </p>
          ) : (
            <div className="max-h-[52vh] overflow-y-auto">
              {filteredVoices.length === 0 && <p className="py-8 text-center text-xs text-[var(--ux-ink-3)]">未找到匹配音色</p>}
              {filteredVoices.map((v) => {
                const active = (settings.ttsVoice ?? "") === v.value;
                return (
                  <div
                    key={v.value}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      void pickVoice(v.value).then(() => {
                        stopAudition();
                        setVoiceOpen(false);
                      });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        void pickVoice(v.value).then(() => {
                          stopAudition();
                          setVoiceOpen(false);
                        });
                      }
                    }}
                    className={cn(
                      "flex cursor-pointer items-center gap-3 border-b border-[var(--ux-line)] px-1 py-3 last:border-b-0",
                      active && "bg-[var(--ux-accent-soft)]/40",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className={cn("truncate text-[14px] font-medium", active ? "text-[var(--ux-accent)]" : "text-[var(--ux-ink)]")}>
                          {v.label}
                        </span>
                        <span className="shrink-0 rounded-full bg-[var(--ux-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--ux-ink-2)]">{v.tag}</span>
                      </div>
                      {v.sub && <p className="mt-0.5 truncate text-[11px] text-[var(--ux-ink-3)]">{v.sub}</p>}
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (auditioning) stopAudition();
                        else void audit(v.value);
                      }}
                      className="h-8 shrink-0 rounded-full bg-[var(--ux-surface-2)] px-3 text-[11.5px] font-medium text-[var(--ux-ink-2)] hover:text-[var(--ux-accent)]"
                    >
                      {auditioning ? "停止" : "试听"}
                    </button>
                    <span className="w-4 shrink-0 text-center text-sm font-bold text-[var(--ux-accent)]">{active ? "✓" : ""}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Sheet>
    </div>
  );
}


function ParamSlider({
  label,
  min,
  max,
  step,
  value,
  onChange,
  format,
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (v: number) => void;
  format?: (v: number) => string;
}) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] font-medium text-[var(--ux-ink)]">{label}</p>
        <span className="text-xs font-medium tabular-nums text-[var(--ux-accent)]">{format ? format(value) : value}</span>
      </div>
      <Slider className="mt-1" min={min} max={max} step={step} value={[value]} onValueChange={([v]) => onChange(v)} />
    </div>
  );
}

/* ============================== 正文与缓存 ============================== */

function StorageSection() {
  const settings = useAppStore((s) => s.settings);
  const persistSettings = useAppStore((s) => s.persistSettings);
  const overview = useAppStore((s) => s.overview);
  const refreshOverview = useAppStore((s) => s.refreshOverview);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | "text" | "covers" | "all">(null);

  useEffect(() => {
    void refreshOverview();
  }, [refreshOverview]);

  const run = async (kind: "text" | "covers" | "all") => {
    setBusy(kind);
    try {
      await api.clearCache(kind);
      await refreshOverview();
      toast.success(kind === "text" ? "已清空正文缓存" : kind === "covers" ? "已清空封面缓存" : "已清空全部缓存");
      setConfirm(null);
    } catch (e) {
      toast.error("清理失败", cleanError(e));
    } finally {
      setBusy(null);
    }
  };

  const save = (patch: Parameters<typeof persistSettings>[0]) => {
    void persistSettings(patch).catch((e) => toast.error("保存失败", cleanError(e)));
  };

  const textBytes = overview.cacheTextBytes ?? 0;
  const coverBytes = overview.coverBytes ?? 0;

  return (
    <div className="page-enter mx-auto min-w-0 max-w-2xl overflow-x-clip [overflow-wrap:anywhere] pb-4">
      <SubHeader title="正文与缓存" desc="已缓存的正文可离线阅读；封面缩略图会随浏览自动缓存。清理不会影响书架、书源与阅读进度。" />

      {/* 请求策略 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">请求策略</p>
      <section className="paper-card mb-5 divide-y divide-[var(--ux-line)]">
        <div className="flex flex-col items-start gap-2.5 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-[var(--ux-ink)]">请求超时时间</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">单次抓取等待上限</p>
          </div>
          <Segmented
            options={[
              { label: "10s", value: 10000 },
              { label: "15s", value: 15000 },
              { label: "30s", value: 30000 },
            ]}
            value={
              [10000, 15000, 30000].includes(settings.timeoutMs ?? 15000)
                ? (settings.timeoutMs ?? 15000)
                : settings.timeoutMs && settings.timeoutMs < 15000
                  ? 10000
                  : settings.timeoutMs && settings.timeoutMs < 30000
                    ? 15000
                    : 30000
            }
            onChange={(v) => save({ timeoutMs: v })}
          />
        </div>
        <div className="flex flex-col items-start gap-2.5 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-[var(--ux-ink)]">最大重试次数</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">网络抖动时自动重试</p>
          </div>
          <Segmented
            options={[
              { label: "0", value: 0 },
              { label: "1", value: 1 },
              { label: "2", value: 2 },
              { label: "3", value: 3 },
            ]}
            value={Math.min(3, Math.max(0, settings.maxRetries ?? 2))}
            onChange={(v) => save({ maxRetries: v })}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
          <div><p className="text-sm">离线缓存重试次数</p>
            <p className="text-xs opacity-60">依次间隔 3 章、8 章，之后排到队尾</p></div>
          <Segmented options={[0,1,2,3,5].map(value => ({ label: String(value), value }))}
            value={settings.cacheRetries ?? 3} onChange={cacheRetries => save({ cacheRetries })} />
        </div>
        <div className="flex flex-col items-start gap-2.5 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-[var(--ux-ink)]">自动预取后续章节</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">阅读时静默缓存后续正文</p>
          </div>
          <Segmented
            options={[
              { label: "关闭", value: 0 },
              { label: "3章", value: 3 },
              { label: "5章", value: 5 },
              { label: "10章", value: 10 },
            ]}
            value={[0, 3, 5, 10].includes(settings.prefetchChapters ?? 3) ? (settings.prefetchChapters ?? 3) : 3}
            onChange={(v) => save({ prefetchChapters: v })}
          />
        </div>
        <div className="flex items-center justify-between gap-3 px-5 py-3.5">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-[var(--ux-ink)]">仅 Wi-Fi 自动预取</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">移动网络下跳过自动预取，节省流量</p>
          </div>
          <Switch
            checked={settings.prefetchWifiOnly ?? true}
            onCheckedChange={(v) => save({ prefetchWifiOnly: v })}
          />
        </div>
      </section>

      {/* 缓存管理 */}
      <div className="mb-2.5 flex items-center justify-between px-1">
        <p className="text-xs font-semibold text-[var(--ux-ink-2)]">缓存管理</p>
        <button
          type="button"
          onClick={() => void refreshOverview()}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--ux-accent)]"
        >
          <RefreshCw className="h-3 w-3" />
          重新统计
        </button>
      </div>
      <section className="paper-card mb-5 overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--ux-line)] px-5 py-4">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-[var(--ux-ink)]">章节正文缓存</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">已缓存 {overview.cachedChapters} 章正文 · 清理不影响书架与进度</p>
          </div>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => setConfirm("text")}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] px-3 text-xs font-medium text-[var(--ux-ink)] disabled:opacity-50"
          >
            {busy === "text" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            清理 {formatBytes(textBytes)}
          </button>
        </div>
        <div className="flex items-center justify-between gap-3 border-b border-[var(--ux-line)] px-5 py-4">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-[var(--ux-ink)]">本地封面缓存</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">单张上限 8 MB · {overview.coverFiles ?? 0} 张封面</p>
          </div>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => setConfirm("covers")}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] px-3 text-xs font-medium text-[var(--ux-ink)] disabled:opacity-50"
          >
            {busy === "covers" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            清理 {formatBytes(coverBytes)}
          </button>
        </div>
        <div className="flex items-center justify-between gap-3 px-5 py-4">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-[var(--ux-danger)]">清空全部缓存</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">同时清空正文与封面缓存，共 {formatBytes(textBytes + coverBytes)}</p>
          </div>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => setConfirm("all")}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[rgb(var(--ux-danger-rgb)/0.1)] px-3 text-xs font-medium text-[var(--ux-danger)] disabled:opacity-50"
          >
            {busy === "all" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
            清空全部
          </button>
        </div>
      </section>

      <section className="paper-card p-5">
        <p className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--ux-ink)]">
          <Info className="h-3.5 w-3.5 text-[var(--ux-ink-3)]" />
          当前数据规模
        </p>
        <div className="mt-3 grid grid-cols-3 gap-2 text-center">
          <div className="rounded-[14px] bg-[var(--ux-surface-2)] py-2.5">
            <p className="text-base font-semibold tabular-nums text-[var(--ux-ink)]">{overview.books}</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-3)]">本书</p>
          </div>
          <div className="rounded-[14px] bg-[var(--ux-surface-2)] py-2.5">
            <p className="text-base font-semibold tabular-nums text-[var(--ux-ink)]">{overview.sources}</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-3)]">个书源</p>
          </div>
          <div className="rounded-[14px] bg-[var(--ux-surface-2)] py-2.5">
            <p className="text-base font-semibold tabular-nums text-[var(--ux-ink)]">{overview.chapters}</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-3)]">章目录</p>
          </div>
        </div>
      </section>

      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(v) => !v && setConfirm(null)}
        title={confirm === "text" ? "清空正文缓存？" : confirm === "covers" ? "清空封面缓存？" : "清空全部缓存？"}
        description={
          confirm === "text"
            ? `将删除 ${overview.cachedChapters} 章已缓存正文（${formatBytes(textBytes)}），正在进行的缓存任务会被取消。`
            : confirm === "covers"
              ? `将删除 ${overview.coverFiles ?? 0} 张本地封面（${formatBytes(coverBytes)}）。`
              : `将删除全部正文缓存（${formatBytes(textBytes)}）与封面缓存（${formatBytes(coverBytes)}）。`
        }
        confirmLabel="清空"
        danger
        loading={busy !== null}
        onConfirm={() => run(confirm ?? "all")}
      />
    </div>
  );
}


/* ============================== 站点守卫 ============================== */

function GuardSection() {
  const settings = useAppStore((s) => s.settings);
  const sources = useAppStore((s) => s.sources);
  const persistSettings = useAppStore((s) => s.persistSettings);
  const navigate = useNavigate();
  const [detectors, setDetectors] = useState<GuardDetector[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAdd, setShowAdd] = useState(false);
  const [dName, setDName] = useState("");
  const [dKind, setDKind] = useState<CustomDetector["kind"]>("body");
  const [dValue, setDValue] = useState("");
  const [dDesc, setDDesc] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setDetectors(await api.listGuardDetectors());
    } catch (e) {
      toast.error("读取检测器失败", cleanError(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const setMode = async (mode: "auto" | "ask" | "off") => {
    try {
      await persistSettings({ globalGuardMode: mode });
      toast.success("全局默认守卫已更新", GUARD_OPTIONS.find((o) => o.value === mode)?.label);
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    }
  };

  const enabledIds = settings.guardDetectors ?? [];
  const allIds = detectors.map((d) => d.id);
  const isEnabled = (id: string) => enabledIds.length === 0 || enabledIds.includes(id);

  const toggleDetector = async (id: string, next: boolean) => {
    const base = enabledIds.length === 0 ? allIds : enabledIds;
    if (!next && base.length <= 1 && base.includes(id)) {
      toast.info("至少保留一个检测器");
      return;
    }
    const set = new Set(base);
    if (next) set.add(id);
    else set.delete(id);
    const nextIds = allIds.filter((x) => set.has(x));
    setBusyId(id);
    try {
      await persistSettings({ guardDetectors: nextIds });
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    } finally {
      setBusyId(null);
    }
  };

  const addDetector = async () => {
    if (!dName.trim() || !dValue.trim()) return;
    setSaving(true);
    try {
      await api.addCustomDetector({
        id: `custom:${Date.now().toString(36)}`,
        name: dName.trim(),
        desc: dDesc.trim(),
        kind: dKind,
        value: dValue.trim(),
      });
      await useAppStore.getState().loadSettings();
      toast.success("已添加自定义检测器", dName.trim());
      setDName("");
      setDValue("");
      setDDesc("");
      setShowAdd(false);
      await load();
    } catch (e) {
      toast.error("添加失败", cleanError(e));
    } finally {
      setSaving(false);
    }
  };

  const removeDetector = async (d: GuardDetector) => {
    setBusyId(d.id);
    try {
      await api.removeCustomDetector(d.id);
      await useAppStore.getState().loadSettings();
      toast.success("已删除检测器", d.name);
      await load();
    } catch (e) {
      toast.error("删除失败", cleanError(e));
    } finally {
      setBusyId(null);
    }
  };

  const builtinList = detectors.filter((d) => d.builtin);
  const customList = detectors.filter((d) => !d.builtin);
  const overrides = sources.filter((s) => s.rule.guardMode && s.rule.guardMode !== "inherit");
  const siteRules: Record<string, string[]> = settings.guardSiteRules ?? {};
  const sites = Object.entries(siteRules);

  const hostOf = (url: string) => {
    try {
      return new URL(url).hostname;
    } catch {
      return url.replace(/^https?:\/\//, "").split("/")[0] || url;
    }
  };

  return (
    <div className="page-enter mx-auto min-w-0 max-w-2xl overflow-x-clip [overflow-wrap:anywhere] pb-4">
      <SubHeader title="站点守卫与 Cookie" desc="遇到 Cloudflare 等站点人机验证时，按策略检测并弹出验证窗口；单个书源可在详情页单独覆盖，登录 Cookie 也可在书源详情页管理。" />

      {/* 内置检测器 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">内置验证检测器</p>
      <section className="paper-card mb-5 overflow-hidden">
        {loading && detectors.length === 0 ? (
          <div className="flex items-center gap-2 px-5 py-4 text-xs text-[var(--ux-ink-2)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            读取中…
          </div>
        ) : builtinList.length === 0 ? (
          <p className="px-5 py-4 text-xs text-[var(--ux-ink-3)]">暂无内置检测器</p>
        ) : (
          builtinList.map((d) => (
            <div key={d.id} className="flex items-center gap-3 border-b border-[var(--ux-line)] px-5 py-3.5 last:border-b-0">
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-medium text-[var(--ux-ink)]">{d.name}</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--ux-ink-2)]">{d.desc}</p>
              </div>
              <Switch
                checked={isEnabled(d.id)}
                disabled={busyId === d.id}
                onCheckedChange={(v) => void toggleDetector(d.id, v)}
              />
            </div>
          ))
        )}
      </section>

      {/* 自定义检测器 */}
      <div className="mb-2.5 flex items-center justify-between px-1">
        <p className="text-xs font-semibold text-[var(--ux-ink-2)]">自定义检测器</p>
        <button
          type="button"
          onClick={() => setShowAdd((v) => !v)}
          className="inline-flex items-center gap-1 text-xs font-medium text-[var(--ux-accent)]"
        >
          <Plus className="h-3.5 w-3.5" />
          {showAdd ? "收起" : "添加规则"}
        </button>
      </div>
      <section className="mb-5">
        {showAdd && (
          <div className="mb-2.5 flex flex-col gap-3 rounded-[20px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-4">
            <input
              value={dName}
              onChange={(e) => setDName(e.target.value)}
              maxLength={30}
              placeholder="规则名称（如：某站人机验证）"
              className="h-11 w-full rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
            />
            <div>
              <p className="mb-1.5 text-xs font-medium text-[var(--ux-ink-2)]">匹配方式</p>
              <div className="grid grid-cols-3 gap-2">
                {(["body", "header", "status"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setDKind(k)}
                    className={cn(
                      "h-9 rounded-[12px] text-xs font-medium",
                      dKind === k ? "bg-[var(--ux-accent)] text-[var(--ux-on-accent)]" : "bg-[var(--ux-surface-2)] text-[var(--ux-ink-2)]",
                    )}
                  >
                    {k === "body" ? "页面关键词" : k === "header" ? "响应头" : "HTTP 状态码"}
                  </button>
                ))}
              </div>
            </div>
            <input
              value={dValue}
              onChange={(e) => setDValue(e.target.value)}
              placeholder={dKind === "status" ? "如：403 或 403,503" : dKind === "header" ? "如：cf-mitigated: challenge" : "页面中出现的关键词"}
              className="h-11 w-full rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
            />
            <input
              value={dDesc}
              onChange={(e) => setDDesc(e.target.value)}
              placeholder="说明（可选，命中后如何提示）"
              className="h-11 w-full rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
            />
            <div className="flex gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setShowAdd(false);
                  setDName("");
                  setDValue("");
                  setDDesc("");
                }}
                className="h-10 flex-1 rounded-full border border-[var(--ux-line-2)] text-xs font-medium text-[var(--ux-ink)] disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="button"
                disabled={saving || !dName.trim() || !dValue.trim()}
                onClick={() => void addDetector()}
                className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--ux-accent)] text-xs font-medium text-[var(--ux-on-accent)] disabled:opacity-40"
              >
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                保存规则
              </button>
            </div>
          </div>
        )}
        <div className="paper-card overflow-hidden">
          {loading && customList.length === 0 ? (
            <p className="px-5 py-4 text-center text-xs text-[var(--ux-ink-3)]">读取中…</p>
          ) : customList.length === 0 ? (
            <p className="px-5 py-5 text-center text-xs text-[var(--ux-ink-3)]">暂无自定义检测规则</p>
          ) : (
            customList.map((d) => (
              <div key={d.id} className="flex items-center gap-3 border-b border-[var(--ux-line)] px-5 py-3.5 last:border-b-0">
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] font-medium text-[var(--ux-ink)]">{d.name}</p>
                  <p className="mt-0.5 truncate font-mono text-[11px] text-[var(--ux-ink-2)]">
                    {d.value ? `${d.kind ?? ""} · ${d.value}` : d.desc}
                  </p>
                </div>
                <Switch
                  checked={isEnabled(d.id)}
                  disabled={busyId === d.id}
                  onCheckedChange={(v) => void toggleDetector(d.id, v)}
                />
                <button
                  type="button"
                  aria-label={`删除 ${d.name}`}
                  disabled={busyId === d.id}
                  onClick={() => void removeDetector(d)}
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--ux-danger)] disabled:opacity-40"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))
          )}
        </div>
      </section>

      {/* 全局默认策略 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">全局默认策略</p>
      <section className="paper-card mb-5 p-5">
        <p className="text-[14px] font-medium text-[var(--ux-ink)]">未单独配置时的默认行为</p>
        <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">新导入书源或选择「跟随全局」的书源均适用</p>
        <div className="mt-3">
          <div className="grid grid-cols-3 gap-1 rounded-full bg-[var(--ux-surface-2)] p-1">
            {GUARD_OPTIONS.map((o) => {
              const active = (settings.globalGuardMode ?? "auto") === o.value;
              return (
                <button
                  key={o.value}
                  type="button"
                  title={o.desc}
                  onClick={() => void setMode(o.value)}
                  className={cn(
                    "h-9 rounded-full text-xs font-medium transition-colors",
                    active ? "bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-sm" : "text-[var(--ux-ink-2)] hover:text-[var(--ux-ink)]",
                  )}
                >
                  {o.label}
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* 已单独配置的书源 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">已单独配置的书源</p>
      <section className="paper-card mb-5 overflow-hidden">
        {overrides.length === 0 ? (
          <p className="px-5 py-5 text-center text-xs text-[var(--ux-ink-3)]">暂无单独覆盖的书源</p>
        ) : (
          overrides.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => navigate(`/sources/${s.id}`)}
              className="flex w-full items-center justify-between gap-3 border-b border-[var(--ux-line)] px-5 py-3.5 text-left last:border-b-0 hover:bg-[var(--ux-surface-2)]"
            >
              <span className="min-w-0">
                <span className="block truncate text-[14px] font-medium text-[var(--ux-ink)]">{s.name}</span>
                <span className="mt-0.5 block truncate text-[11px] text-[var(--ux-ink-3)]">{hostOf(s.url)}</span>
              </span>
              <span className="shrink-0 text-xs text-[var(--ux-ink-2)]">
                {s.rule.guardMode === "auto" ? "自动" : s.rule.guardMode === "ask" ? "询问" : "禁用"} ›
              </span>
            </button>
          ))
        )}
      </section>

      {/* 按站点指定检测器 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">按站点指定检测器</p>
      <section className="paper-card p-5">
        <p className="text-xs leading-relaxed text-[var(--ux-ink-2)]">为某个站点指定只使用部分检测器；未列出的站点使用全局开关。</p>
        {sites.length === 0 ? (
          <p className="mt-3 text-xs text-[var(--ux-ink-3)]">还没有按站点单独配置的规则。</p>
        ) : (
          <div className="mt-3 flex flex-col gap-1.5">
            {sites.map(([host, ids]) => (
              <div key={host} className="flex items-center justify-between gap-3 rounded-[16px] bg-[var(--ux-surface-2)] px-3.5 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-[13px] font-medium text-[var(--ux-ink)]">{host}</p>
                  <p className="mt-0.5 truncate text-[11px] text-[var(--ux-ink-3)]">{ids.join("、") || "无检测器"}</p>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await api.setSiteGuardRule(host, null);
                      await useAppStore.getState().refreshAll();
                      toast.success("已删除站点规则", host);
                    } catch (e) {
                      toast.error("删除失败", cleanError(e));
                    }
                  }}
                  className="shrink-0 text-xs font-medium text-[var(--ux-danger)]"
                >
                  删除
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}


type Migration = Awaited<ReturnType<typeof api.importLegadoBackup>>;
function LegadoImport({ onImport, busy, result }: { result?: Migration; onImport: (path: string) => Promise<void>; busy: boolean }) {
  const choose = async () => {
    try {
      const file = await open({ multiple: false, title: "选择 Legado 备份", filters: [{ name: "Legado", extensions: ["zip"] }] });
      if (!file || typeof file !== "string") return;
      await onImport(file);
    } catch (error) { toast.error("备份导入失败", cleanError(error)); }
  };
  return (
    <section className="paper-card mb-5 p-5 text-sm">
      <h3 className="font-semibold">导入 Legado / 阅读 Sigma 备份</h3>
      <p className="my-2 text-xs leading-relaxed text-[var(--ux-ink-2)]">
        合并书源、书架和分组，跳过已有记录。多分组书籍取首个匹配分组。缺失书源的书籍仍会保留，需手动换源。不会复制本地书籍文件。
      </p>
      <button type="button" disabled={busy} onClick={choose} className="rounded-xl bg-[var(--ux-accent)] px-4 py-2 text-[var(--ux-on-accent)]">
        {busy ? "正在导入…" : "选择 ZIP 备份"}
      </button>
      {result && <div role="status" className="mt-3 space-y-1 text-xs">
        <p>新增 {result.books} 本书、{result.groups} 个分组、{result.sources} 个书源。跳过 {result.skipped} 项，待换源 {result.unmatched} 本。</p>
        {!!result.issues.length && <details>
          <summary>查看 {result.issues.length} 条兼容提示与失败记录</summary>
          <ul className="mt-2 max-h-52 space-y-1 overflow-y-auto">{result.issues.map((msg,i) => <li key={i}>{msg}</li>)}</ul>
        </details>}
      </div>}
    </section>
  );
}

function BackupSection() {
  const mobile = isAndroid();
  const [migration, setMigration] = useState<Migration>();
  const mergeZip = async (file: string) => {
    setLocalBusy("restore");
    setMigration(undefined);
    try {
      const report = await api.importLegadoBackup(file);
      setMigration(report);
      await useAppStore.getState().refreshAll();
      toast.success("Legado 合并完成", `新增 ${report.books} 本书 · ${report.sources} 个书源 · ${report.groups} 个分组`);
    } catch (error) { toast.error("备份导入失败", cleanError(error)); }
    finally { setLocalBusy(null); }
  };
  const settings = useAppStore((s) => s.settings);
  const persistSettings = useAppStore((s) => s.persistSettings);
  const refreshAll = useAppStore((s) => s.refreshAll);

  const [localBusy, setLocalBusy] = useState<"export" | "restore" | "dir" | null>(null);
  const [lastLocal, setLastLocal] = useState<BackupInfo | null>(null);
  const [remoteBusy, setRemoteBusy] = useState<null | "test" | "backup" | "restore">(null);
  const [lastRemote, setLastRemote] = useState<BackupInfo | null>(null);
  const [showPass, setShowPass] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState<null | { kind: "local"; path: string; name: string } | { kind: "remote" }>(null);

  const url = settings.webdavUrl ?? "";
  const user = settings.webdavUser ?? "";
  const pass = settings.webdavPass ?? "";
  const backupDir = (settings.backupDir ?? "").trim();
  const lastAt = settings.lastBackupAt ?? 0;

  const pickBackupDir = async () => {
    setLocalBusy("dir");
    try {
      const dir = await open({ directory: true, multiple: false, title: "选择本地备份目录" });
      if (!dir || Array.isArray(dir)) return;
      await persistSettings({ backupDir: dir });
      toast.success("已设置备份目录", dir);
    } catch (e) {
      toast.error("选择目录失败", cleanError(e));
    } finally {
      setLocalBusy(null);
    }
  };

  const exportLocal = async () => {
    let dir = backupDir;
    try {
      if (mobile) {
        setLocalBusy("export");
        const path = await saveFile({ title: "保存栖页备份", defaultPath: `boobox-backup-${Date.now()}.db` });
        if (!path) return;
        const info = await api.exportDocument(path);
        setLastLocal(info);
        await persistSettings({ lastBackupAt: info.createdAt });
        toast.success("备份已导出", formatBytes(info.size));
        return;
      }
      if (!dir) {
        const picked = await open({ directory: true, multiple: false, title: "选择备份保存目录" });
        if (!picked || Array.isArray(picked)) return;
        dir = picked;
      }
      setLocalBusy("export");
      const info = await api.exportBackup(dir);
      setLastLocal(info);
      await persistSettings({ backupDir: dir, lastBackupAt: info.createdAt });
      toast.success("备份已导出", `${info.name} · ${formatBytes(info.size)}`);
    } catch (e) {
      toast.error("导出失败", cleanError(e));
    } finally {
      setLocalBusy(null);
    }
  };

  const pickRestoreLocal = async () => {
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        title: "选择栖页数据库或 Legado ZIP",
        filters: [{ name: "阅读备份", extensions: ["db", "sqlite", "sqlite3", "zip"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const kind = await api.inspectBackup(picked);
      if (kind === "zip") {
        await mergeZip(picked);
        return;
      }
      let name = picked;
      try { name = decodeURIComponent(picked); } catch { /* 保留原文件名 */ }
      setConfirmRestore({ kind: "local", path: picked, name: name.split(/[\\/]/).pop() || "栖页备份" });
    } catch (e) {
      toast.error("选择文件失败", cleanError(e));
    }
  };

  const doRestoreLocal = async (path: string) => {
    setLocalBusy("restore");
    try {
      await api.restoreBackup(path);
      await refreshAll();
      toast.success("已从本地备份恢复", "书源、书架与设置已还原");
      setConfirmRestore(null);
    } catch (e) {
      toast.error("恢复失败", cleanError(e));
    } finally {
      setLocalBusy(null);
    }
  };

  const saveWebdav = async (patch: Partial<{ webdavUrl: string; webdavUser: string; webdavPass: string; webdavAutoBackup: boolean }>) => {
    try {
      await persistSettings(patch);
    } catch (e) {
      toast.error("保存 WebDAV 配置失败", cleanError(e));
    }
  };

  const runWebdav = async (kind: "test" | "backup" | "restore") => {
    if (!url.trim()) {
      toast.error("请先填写 WebDAV 地址");
      return;
    }
    if (kind === "restore") {
      setConfirmRestore({ kind: "remote" });
      return;
    }
    setRemoteBusy(kind);
    try {
      if (kind === "test") {
        const msg = await api.webdavTest(url, user, pass);
        toast.success("WebDAV 连接正常", msg);
      } else {
        const info = await api.webdavBackup(url, user, pass);
        setLastRemote(info);
        await persistSettings({ lastBackupAt: info.createdAt });
        toast.success("云端备份已上传", `${info.name} · ${formatBytes(info.size)}`);
      }
    } catch (e) {
      toast.error(kind === "test" ? "连接测试失败" : "上传失败", cleanError(e));
    } finally {
      setRemoteBusy(null);
    }
  };

  const doRestoreRemote = async () => {
    setRemoteBusy("restore");
    try {
      await api.webdavRestore(url, user, pass);
      await refreshAll();
      toast.success("已从云端备份恢复", "书源、书架与设置已还原");
      setConfirmRestore(null);
    } catch (e) {
      toast.error("云端恢复失败", cleanError(e));
    } finally {
      setRemoteBusy(null);
    }
  };

  const lastText = lastAt > 0 ? `上次备份：${new Date(lastAt).toLocaleString()}` : "尚未备份";

  return (
    <div className="page-enter mx-auto min-w-0 max-w-2xl overflow-x-clip [overflow-wrap:anywhere] pb-4">
      <SubHeader title="备份与恢复" desc="备份包含书源、书架、目录缓存与全部设置（不含已下载的朗读模型与自定义字体文件）。恢复会覆盖当前数据。" />

      <LegadoImport busy={localBusy !== null} result={migration} onImport={mergeZip} />
      {/* 本地备份 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">本地备份</p>
      <section className="paper-card mb-5 p-5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-[14px] font-medium text-[var(--ux-ink)]">{mobile ? "备份文件" : "备份目录"}</p>
            <p className={cn("mt-0.5 break-all font-mono text-[11px]", backupDir ? "text-[var(--ux-ink-2)]" : "text-[var(--ux-ink-3)]")}>
              {mobile ? "导出时使用系统文件选择器指定保存位置" : backupDir || "未选择（首次备份时再选）"}
            </p>
          </div>
          {!mobile && <button
            type="button"
            disabled={localBusy !== null}
            onClick={() => void pickBackupDir()}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] px-3.5 text-xs font-medium text-[var(--ux-ink)] disabled:opacity-50"
          >
            {localBusy === "dir" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            选择目录
          </button>}
        </div>
        <p className="mt-2.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
          {lastText} · 含书架、书源、阅读进度与设置
        </p>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={localBusy !== null}
            onClick={() => void exportLocal()}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full bg-[var(--ux-accent)] text-[13px] font-medium text-[var(--ux-on-accent)] disabled:opacity-50"
          >
            {localBusy === "export" ? <Loader2 className="h-4 w-4 animate-spin" /> : <HardDriveDownload className="h-4 w-4" />}
            备份到本地
          </button>
          <button
            type="button"
            disabled={localBusy !== null}
            onClick={() => void pickRestoreLocal()}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] text-[13px] font-medium text-[var(--ux-ink)] disabled:opacity-50"
          >
            {localBusy === "restore" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            从本地读取
          </button>
        </div>
        {lastLocal && (
          <div className="mt-3 rounded-[14px] bg-[var(--ux-surface-2)] px-3.5 py-2.5 text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
            <p className="font-medium text-[var(--ux-ink)]">最近导出：{lastLocal.name}</p>
            <p className="mt-0.5 break-all">{lastLocal.path}</p>
            <p className="mt-0.5">{formatBytes(lastLocal.size)} · {new Date(lastLocal.createdAt).toLocaleString()}</p>
          </div>
        )}
      </section>

      {/* WebDAV */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">WebDAV 备份</p>
      <section className="paper-card p-5">
        <p className="text-xs leading-relaxed text-[var(--ux-ink-2)]">
          支持坚果云、Nextcloud 等 WebDAV 服务。上传时写入带时间戳的文件与 <code className="rounded bg-[var(--ux-surface-2)] px-1">boobox-backup-latest.db</code>，恢复时读取 latest。
        </p>
        <div className="mt-4 space-y-2.5">
          <label className="block">
            <span className="mb-1 block text-xs text-[var(--ux-ink-2)]">WebDAV 地址</span>
            <input
              defaultValue={url}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v !== url) void saveWebdav({ webdavUrl: v });
              }}
              placeholder="https://dav.example.com/boobox/"
              className="h-11 w-full rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-[var(--ux-ink-2)]">账号</span>
            <input
              defaultValue={user}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v !== user) void saveWebdav({ webdavUser: v });
              }}
              placeholder="输入 WebDAV 账号"
              autoComplete="off"
              className="h-11 w-full rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-[var(--ux-ink-2)]">应用密码</span>
            <div className="flex items-center gap-2">
              <input
                type={showPass ? "text" : "password"}
                defaultValue={pass}
                onBlur={(e) => {
                  const v = e.target.value;
                  if (v !== pass) void saveWebdav({ webdavPass: v });
                }}
                placeholder="输入应用密码"
                autoComplete="off"
                className="h-11 min-w-0 flex-1 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
              />
              <button
                type="button"
                aria-label={showPass ? "隐藏应用密码" : "显示应用密码"}
                onClick={() => setShowPass((v) => !v)}
                className="grid h-11 w-11 shrink-0 place-items-center rounded-[14px] bg-[var(--ux-surface-2)] text-[var(--ux-ink-2)]"
              >
                {showPass ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </label>
        </div>

        <div className="mt-4 flex items-center justify-between gap-3 border-y border-[var(--ux-line)] py-3.5">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-[var(--ux-ink)]">退出时自动备份</p>
            <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">仅 Wi-Fi 环境下静默上传</p>
          </div>
          <Switch
            checked={settings.webdavAutoBackup ?? false}
            onCheckedChange={(v) => {
              if (v && !url.trim()) {
                toast.error("请先填写 WebDAV 地址");
                return;
              }
              void saveWebdav({ webdavAutoBackup: v });
            }}
          />
        </div>

        <button
          type="button"
          disabled={remoteBusy !== null}
          onClick={() => void runWebdav("test")}
          className="mt-4 inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] text-[13px] font-medium text-[var(--ux-ink)] disabled:opacity-50"
        >
          {remoteBusy === "test" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          测试 WebDAV 连接
        </button>
        <div className="mt-2 grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={remoteBusy !== null}
            onClick={() => void runWebdav("backup")}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full bg-[var(--ux-accent)] text-[13px] font-medium text-[var(--ux-on-accent)] disabled:opacity-50"
          >
            {remoteBusy === "backup" ? <Loader2 className="h-4 w-4 animate-spin" /> : <CloudUpload className="h-4 w-4" />}
            备份到云端
          </button>
          <button
            type="button"
            disabled={remoteBusy !== null}
            onClick={() => void runWebdav("restore")}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] text-[13px] font-medium text-[var(--ux-ink)] disabled:opacity-50"
          >
            {remoteBusy === "restore" ? <Loader2 className="h-4 w-4 animate-spin" /> : <CloudDownload className="h-4 w-4" />}
            从云端读取
          </button>
        </div>
        {lastRemote && (
          <div className="mt-3 rounded-[14px] bg-[var(--ux-surface-2)] px-3.5 py-2.5 text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
            <p className="font-medium text-[var(--ux-ink)]">最近上传：{lastRemote.name}</p>
            <p className="mt-0.5 break-all">{lastRemote.remoteUrl ?? lastRemote.path}</p>
            <p className="mt-0.5">{formatBytes(lastRemote.size)} · {new Date(lastRemote.createdAt).toLocaleString()}</p>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={confirmRestore !== null}
        onOpenChange={(v) => !v && setConfirmRestore(null)}
        title="确认从备份恢复？"
        description={
          confirmRestore?.kind === "remote"
            ? "将从 WebDAV 拉取 boobox-backup-latest.db 并覆盖当前的书源、书架、目录缓存与设置。建议先上传一份当前备份。"
            : `将用备份「${confirmRestore?.name ?? ""}」覆盖当前的书源、书架、目录缓存与设置，此操作不可撤销。`
        }
        confirmLabel="恢复备份"
        danger
        loading={localBusy === "restore" || remoteBusy === "restore"}
        onConfirm={async () => {
          if (!confirmRestore) return;
          if (confirmRestore.kind === "local") await doRestoreLocal(confirmRestore.path);
          else await doRestoreRemote();
        }}
      />
    </div>
  );
}
