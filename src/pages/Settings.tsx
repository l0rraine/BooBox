import { LayoutSettingsPage } from "./Reader";
import { TapSettings, useTapGrid } from "@/components/ReaderTools";
import { readingModeFor } from "@/lib/readingPolicy";
import { voiceLabel } from "@/lib/listening";
import { waveNames } from "@/lib/wavePainter";
import { WaveStylePicker } from "@/components/WaveStylePicker";
import { AppUpdate } from "@/components/AppUpdate";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ReadingRules } from "@/components/ReadingRules";
import { ReadingAssist, SemanticEngine, sampleText } from "@/components/ReadingAssist";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate, useParams, useLocation } from "react-router-dom";
import { open, save as saveFile } from "@tauri-apps/plugin-dialog";
import { isAndroid } from "@/lib/android";
import { MimoKeyField, MimoSetupSheet } from "@/components/MimoTts";
import {
  AudioLines,
  Settings as SettingsIcon,
  ArrowLeft,
  BookText,
  Grid3X3,
  Check,
  ChevronRight,
  Cloud,
  CloudDownload,
  CloudUpload,
  Database,
  Download,
  Eye,
  FileArchive,
  FileUp,
  FolderOpen,
  EyeOff,
  HardDriveDownload,
  Info,
  KeyRound,
  Loader2,
  Minus,
  Monitor,
  Moon,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sun,
  Trash2,
  Volume2,
} from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { notify, syncWithCloud } from "@/lib/cloudSync";
import { Sheet } from "@/components/ui/sheet";
import { SpeechSpeed, SpeechPitch, SpeechStyle } from "@/components/SpeechControls";
import { ZonosStyle } from "@/components/ZonosStyle";
import { SegmentedControl, Switch } from "@/components/ui/controls";
import { adjacentStep, engineLimits, storageSteps, timeoutLabel } from "@/lib/storageSteps";
import { api } from "@/lib/api";
import { openExternalUrl } from "@/lib/openExternal";
import { openSystemTtsSettings, systemTtsAvailable, waitSystemTtsInfo } from "@/lib/systemTts";
import { buildSpeakItems, createTtsPlayer, ttsDelete, ttsDownload, ttsInfo, ttsSpeedFor, type TtsInfo, type TtsModelInfo, type TtsPlayerLike } from "@/lib/tts";
import { TTS_PARAMS_DEFAULT, type AppSettings, type BackupFileInfo, type CustomDetector, type GuardDetector, type LocalBackupCleanupResult, type TtsModelParams, type ZonosParams } from "@/lib/types";
import { bytesToBase64, mergeZonosParams } from "@/lib/zonosCore";
import { clearZonosCache, zonosEngineReady, checkZonosGpu, ZONOS_STATE_EVENT, type ZonosEngineState } from "@/lib/zonos";
import { cleanError, cn } from "@/lib/utils";

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "时间未知";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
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
    case "zonos3":
      return "ZONOS3-Mini";
    case "system":
      return "系统 TTS";
    default:
      return id || "系统 TTS";
  }
}

const GUARD_OPTIONS = [
  { value: "auto", label: "自动处理", desc: "正文为空时自动检测并尝试放行或弹出验证窗口" },
  { value: "ask", label: "询问弹出", desc: "发现站点验证时先提示用户确认" },
  { value: "off", label: "禁用守卫", desc: "不检测站点验证" },
] as const;

// 本地备份保留天数的档位。0 = 永久保留。旧设置里不在档位上的值（比如手填的 45）
// 照样能加减：adjacentStep 会落到最近的档位上。
const KEEP_DAY_STEPS: readonly number[] = [0, 1, 2, 3, 5, 7, 10, 14, 21, 30, 60, 90, 180, 365];

function StorageStepper({label,hint,values,value,display,onChange}:{
  label:string; hint:string; values:readonly number[]; value:number; display:string;
  onChange:(next:number)=>void;
}) {
  const previous=adjacentStep(values,value,-1);
  const next=adjacentStep(values,value,1);
  const button="grid size-10 shrink-0 place-items-center rounded-xl text-[var(--ux-accent)] active:bg-[var(--ux-accent-soft)] disabled:opacity-30";
  return <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5 sm:px-5">
    <div className="min-w-0 flex-1 basis-28">
      <p className="text-sm font-medium">{label}</p>
      <p className="mt-0.5 text-[11px] text-[var(--ux-ink-2)]">{hint}</p>
    </div>
    <div role="group" aria-label={label} className="ml-auto flex items-center rounded-xl bg-[var(--ux-surface-2)]">
      <button type="button" aria-label={"减少"+label} className={button} disabled={previous===undefined}
        onClick={()=>previous!==undefined && onChange(previous)}><Minus size={16}/></button>
      <output className="min-w-16 text-center text-sm font-medium tabular-nums">{display}</output>
      <button type="button" aria-label={"增加"+label} className={button} disabled={next===undefined}
        onClick={()=>next!==undefined && onChange(next)}><Plus size={16}/></button>
    </div>
  </div>;
}

function SubHeader({ title, desc }: { title: string; desc?: string }) {
  const navigate = useNavigate();

  return (
    <div className="mb-5">
      <button
        type="button"
        onClick={() => {
          if (isAndroid() && window.history.state?.idx > 0) navigate(-1);
          else navigate("/settings", { replace: isAndroid() });
        }}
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
  if (section === "layout") return <LayoutSettingsPage />;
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
  const [gridOpen, setGridOpen] = useState(false);
  const [grid, changeGrid] = useTapGrid();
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
        <p className="mt-1.5 text-[13px] text-[var(--ux-ink-2)]">外观、阅读、朗读与缓存</p>
      </header>

      {/* 外观 */}
      <p className="mb-2 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">外观</p>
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
            <SegmentedControl
              ariaLabel="外观模式"
              value={settings.theme ?? "light"}
              onChange={(v) => void setTheme(v)}
              options={[
                { value: "system", label: <><Monitor className="h-3.5 w-3.5" />跟随系统</> },
                { value: "light", label: <><Sun className="h-3.5 w-3.5" />浅色</> },
                { value: "dark", label: <><Moon className="h-3.5 w-3.5" />深色</> },
              ]}
            />
          </div>
        </div>

      </section>

      <p className="mb-2 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">阅读</p>
      <section className="paper-card mb-5 overflow-hidden">
        <SettingsLinkRow icon={<BookText size={18}/>} title="排版"
          sub="字体、间距、纸色与翻页动画" onClick={() => navigate("/settings/layout")} />
        <SettingsLinkRow icon={<Grid3X3 size={18}/>} title="点击热区"
          sub="设置阅读页面各区域的点击操作" onClick={() => setGridOpen(true)} />
      </section>
      {gridOpen && <TapSettings grid={grid} save={changeGrid} close={() => setGridOpen(false)} />}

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
          <span className="flex shrink-0 items-center gap-1 text-[13px] text-[var(--ux-ink-2)]">
            {providerLabel(settings.ttsProvider || "system")}
            <ChevronRight className="h-4 w-4 text-[var(--ux-ink-3)]" />
          </span>
        </button>
      </section>

      {/* 网络与缓存 */}
      <p className="mb-2 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">网络、缓存与书源守卫</p>
      <section className="paper-card overflow-hidden">
        <SettingsLinkRow
          icon={<Database className="h-[18px] w-[18px]" />}
          title="正文与缓存"
          sub={`已缓存 ${overview.cachedChapters} 章 · 共占用 ${formatBytes(cacheBytes)}`}
          value={formatBytes(cacheBytes)}
          onClick={() => navigate("/settings/storage")}
        />
        <SettingsLinkRow
          icon={<ShieldCheck className="h-[18px] w-[18px]" />}
          title="站点守卫与 Cookie"
          sub={`全局策略：${guardLabel}${overrideCount > 0 ? ` · ${overrideCount} 个书源单独配置` : ""}`}
          onClick={() => navigate("/settings/guard")}
        />
        <SettingsLinkRow
          icon={<Cloud className="h-[18px] w-[18px]" />}
          title="备份与恢复"
          sub={settings.webdavUrl ? `本地目录 + WebDAV（${settings.webdavUrl.replace(/^https?:\/\//, "").slice(0, 28)}）` : "本地目录备份 · 可配置 WebDAV 云端同步"}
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
      <ChevronRight className="h-4 w-4 shrink-0 text-[var(--ux-ink-3)]" />
    </button>
  );
}

/* ============================== 朗读 TTS ============================== */

function defaultVoiceFor(provider: string, models: TtsModelInfo[]): string {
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
  const updateSettingsLocal = useAppStore((s) => s.updateSettingsLocal);
  const zonosSaveTimer = useRef<number | undefined>(undefined);
  const location = useLocation();
  const navigate = useNavigate();

  const [info, setInfo] = useState<TtsInfo | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [deleteModelId, setDeleteModelId] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [waveOpen, setWaveOpen] = useState(false);
  const [mimoOpen, setMimoOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceQuery, setVoiceQuery] = useState("");
  const [voiceTag, setVoiceTag] = useState<"all" | "女声" | "男声" | "旁白">("all");
  const [auditioning, setAuditioning] = useState<string | null>(null);
  const [mimoKey, setMimoKey] = useState(settings.ttsMimoKey ?? "");
  const [mimoStyle,setMimoStyle] = useState(settings.ttsStyle ?? "");
  useEffect(()=>setMimoStyle(settings.ttsStyle ?? ""),[settings.ttsStyle]);
  const [zonosState, setZonosState] = useState<ZonosEngineState | null>(null);
  const [dlPercent, setDlPercent] = useState<number | null>(null);
  const [importPercent, setImportPercent] = useState<number | null>(null);
  const [importing, setImporting] = useState(false);
  const voiceFileInput = useRef<HTMLInputElement>(null);
  const [voiceImporting, setVoiceImporting] = useState<"npy" | "zip" | "folder" | null>(null);
  const playerRef = useRef<TtsPlayerLike | null>(null);
  const sysAvail = systemTtsAvailable();
  const [webgpu, setWebgpu] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    void checkZonosGpu().then(ok => { if (alive) setWebgpu(ok); });
    return () => { alive = false; };
  }, []);
  const zonosParams = useMemo(() => mergeZonosParams(settings.ttsZonos), [settings.ttsZonos]);

  useEffect(() => {
    const onState = (event: Event) => {
      setZonosState((event as CustomEvent<ZonosEngineState>).detail);
    };
    window.addEventListener(ZONOS_STATE_EVENT, onState);
    return () => window.removeEventListener(ZONOS_STATE_EVENT, onState);
  }, []);

  useEffect(() => {
    let alive = true;
    const offs: Promise<() => void>[] = [];
    offs.push(listen<{ model: string; percent: number }>("tts-download", (event) => {
      if (alive && event.payload.model === "zonos3") setDlPercent(event.payload.percent);
    }).catch(() => () => {}));
    offs.push(listen<{ percent: number }>("zonos-import", (event) => {
      if (alive) setImportPercent(event.payload.percent);
    }).catch(() => () => {}));
    offs.push(listen("tts-download-done", () => { if (alive) setDlPercent(null); }).catch(() => () => {}));
    offs.push(listen("zonos-import-done", () => { if (alive) setImportPercent(null); }).catch(() => () => {}));
    return () => {
      alive = false;
      for (const off of offs) void off.then((fn) => fn()).catch(() => {});
    };
  }, []);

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
    return () => {
      playerRef.current?.stop();
      playerRef.current = null;
    };
  }, [refreshInfo]);

  const selectedProvider = settings.ttsProvider || "system";
  const provider = editing ?? selectedProvider;
  useEffect(() => {
    if (provider === SYSTEM_TTS_ID && sysAvail) void waitSystemTtsInfo(4000);
  }, [provider, sysAvail]);
  const currentSpeed = ttsSpeedFor(settings, provider);
  const models = info?.models ?? [];
  const currentModel = models.find((m) => m.id === provider);

  const voices: { value: string; label: string; sub?: string; tag: "女声" | "男声" | "旁白" }[] = useMemo(() => {
    if (provider === SYSTEM_TTS_ID) return [];
    if (provider === "mimo") {
    
  return (currentModel?.voices.length ? currentModel.voices : ["mimo_default"]).map((v) => ({
        value: v,
        label: v === "mimo_default" ? "MiMo 默认音色" : v,
        sub: "在线合成 · 音质自然",
        tag: (v === "mimo_default" ? "旁白" : ["冰糖", "茉莉", "Mia", "Chloe"].includes(v) ? "女声" : "男声") as "旁白" | "女声" | "男声",
      }));
    }
    const list = currentModel?.voices ?? [];
    return list.map(value => {
      const label = voiceLabel(provider, value);
      return { value, label, tag: voiceTagOf(label, value) };
    });
  }, [provider, currentModel]);

  const filteredVoices = useMemo(() => {
    const q = voiceQuery.trim().toLowerCase();
    return voices.filter((v) => {
      if (voiceTag !== "all" && v.tag !== voiceTag) return false;
      if (!q) return true;
      return v.label.toLowerCase().includes(q) || v.value.toLowerCase().includes(q) || (v.sub ?? "").toLowerCase().includes(q);
    });
  }, [voices, voiceQuery, voiceTag]);

  const voice = provider === SYSTEM_TTS_ID ? "" :
    (provider === selectedProvider && settings.ttsVoice) || settings.ttsVoices?.[provider] || defaultVoiceFor(provider, models);
  const activeVoice = voices.find(v => v.value === voice)?.label ?? (voice ? voiceLabel(provider, voice) : "未选择");
  const wave = settings.ttsWaveStyle ?? "bars";

  const stopAudition = () => {
    playerRef.current?.stop();
    playerRef.current = null;
    setAuditioning(null);
  };

  const cfgOf = (voiceOverride?: string) => ({
    provider,
    readingMode: readingModeFor(provider),
    voice: provider === SYSTEM_TTS_ID ? "" : voiceOverride ?? voice,
    speed: ttsSpeedFor(settings, provider),
    pitch: settings.ttsPitch ?? 1,
    apiKey: mimoKey.trim(),
    style: mimoStyle.trim(),
    params: (settings.ttsModelParams ?? {})[provider],
    zonos: zonosParams,
  });

  const pickProvider = async (id: string) => {
    // MiMo 必须先有 Key：未配置时不允许选中，点击直接弹出配置面板
    if (id === "mimo" && !settings.ttsMimoKey?.trim()) {
      stopAudition();
      setMimoOpen(true);
      return;
    }
    if (selectedProvider === id) { setEditing(id); return; }
    stopAudition();
    const remembered = settings.ttsVoices?.[id];
    const voice = id === SYSTEM_TTS_ID ? "" : remembered || defaultVoiceFor(id, models);
    try {
      await persistSettings({
        ttsProvider: id, ttsVoice: voice,
        ttsVoices: { ...settings.ttsVoices, [selectedProvider]: settings.ttsVoice, [id]: voice },
      });
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    }
  };

  // 从阅读页「朗读设置」点了未配置的 MiMo 时，直接落到这里并弹出配置面板
  useEffect(() => {
    const st = location.state as { openMimo?: boolean } | null;
    if (!st?.openMimo) return;
    stopAudition();
    setMimoOpen(true);
    navigate(location.pathname, { replace: true, state: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state]);

  const pickVoice = async (voice: string) => {
    try {
      await persistSettings({
        ...(provider === selectedProvider ? { ttsVoice: voice } : {}),
        ttsVoices: { ...(settings.ttsVoices ?? {}), [provider]: voice },
      });
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    }
  };

  const audit = async (voiceOverride?: string) => {
    stopAudition();
    setAuditioning(voiceOverride ?? voice);
    try {
      const player = createTtsPlayer(cfgOf(voiceOverride));
      playerRef.current = player;
      player.onEnd = () => {
        if (playerRef.current !== player) return;
        setAuditioning(null);
        playerRef.current = null;
      };
      player.onError = (msg) => {
        if (playerRef.current !== player) return;
        toast.error("试听失败", msg);
        setAuditioning(null);
        playerRef.current = null;
      };
      player.start(buildSpeakItems([sampleText]));
    } catch (e) {
      stopAudition();
      toast.error("试听失败", cleanError(e));
    }
  };

  const download = async (model: string) => {
    setDownloading(model);
    if (model === "zonos3") setDlPercent(0);
    try {
      if (model === "zonos3" && !(await checkZonosGpu())) {
        setWebgpu(false);
        throw new Error("当前设备无法使用 WebGPU");
      }
      await ttsDownload(model);
      if (model === "zonos3") await clearZonosCache();
      toast.success("模型下载完成");
      await refreshInfo();
    } catch (e) {
      toast.error("下载失败", cleanError(e));
    } finally {
      setDownloading(null);
      if (model === "zonos3") setDlPercent(null);
    }
  };

  const importModel = async () => {
    if (importing) return;
    try {
      const android = isAndroid();
      const picked = await open({
        directory: !android,
        multiple: false,
        title: android ? "选择 ZONOS3-Mini 模型压缩包" : "选择 ZONOS3-Mini 模型文件夹（含骨干、解码器、对齐头、音色等目录）",
        ...(android ? { filters: [{ name: "压缩包", extensions: ["zip"] }] } : {}),
      });
      if (!picked || Array.isArray(picked)) return;
      stopAudition();
      setImporting(true);
      setImportPercent(0);
      await invoke("zonos_import", { source: picked });
      await clearZonosCache();
      toast.success("模型导入完成");
      await refreshInfo();
      if (zonosEngineReady()) window.setTimeout(() => window.location.reload(), 800);
    } catch (e) {
      toast.error("导入失败", cleanError(e));
    } finally {
      setImporting(false);
      setImportPercent(null);
    }
  };

  const importVoice = async (kind: "npy" | "zip" | "folder", file?: File) => {
    if (voiceImporting) return;
    setVoiceImporting(kind);
    try {
      let name: string;
      if (kind === "npy") {
        if (!file) return;
        if (!/\.npy$/i.test(file.name)) throw new Error("请选择 .npy 音色文件");
        if (file.size > 1024 * 1024) throw new Error("音色文件超过 1 MiB");
        stopAudition();
        name = await invoke<string>("zonos_voice_npy_import", {
          filename: file.name,
          dataBase64: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
        });
      } else {
        const picked = await open({
          directory: kind === "folder",
          multiple: false,
          title: kind === "zip" ? "选择 ZONOS3 克隆音色 ZIP" : "选择克隆音色文件夹",
          ...(kind === "zip" ? { filters: [{ name: "ZIP 音色包", extensions: ["zip"] }] } : {}),
        });
        if (!picked || Array.isArray(picked)) return;
        stopAudition();
        if (kind === "folder") {
          await invoke<string[]>("zonos_voice_import", { folder: picked });
          await refreshInfo();
          toast.success("音色已导入", "新音色需要重启应用后生效");
          if (zonosEngineReady()) window.setTimeout(() => window.location.reload(), 900);
          return;
        }
        name = await invoke<string>("zonos_voice_zip_import", { source: picked });
      }
      await refreshInfo();
      toast.success(`已导入「${name}」`, "可在音色列表中选择并试听");
    } catch (e) {
      toast.error("导入音色失败", cleanError(e));
    } finally {
      setVoiceImporting(null);
    }
  };

  const removeModel = async (model: string) => {
    try {
      await ttsDelete(model);
      if (model === "zonos3") await clearZonosCache();
      toast.success("已删除模型文件");
      await refreshInfo();
      if (model === "zonos3" && zonosEngineReady()) window.setTimeout(() => window.location.reload(), 800);
    } catch (e) {
      toast.error("删除失败", cleanError(e));
    }
  };

  const currentParams: TtsModelParams = { ...TTS_PARAMS_DEFAULT, ...((settings.ttsModelParams ?? {})[provider] ?? {}) };
  const saveParams = async (patch: Partial<TtsModelParams>) => {
    stopAudition();
    const next = { ...(settings.ttsModelParams ?? {}), [provider]: { ...currentParams, ...patch } };
    try {
      await persistSettings({ ttsModelParams: next });
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    }
  };

  const saveZonos = (patch: Partial<ZonosParams>) => {
    stopAudition();
    const base = mergeZonosParams(useAppStore.getState().settings.ttsZonos);
    const next: ZonosParams = {
      ...base,
      ...patch,
      conditionValues: patch.conditionValues
        ? { ...base.conditionValues, ...patch.conditionValues }
        : base.conditionValues,
      controlValues: patch.controlValues ?? base.controlValues,
    };
    if (patch.cache === false && base.cache) void clearZonosCache();
    // 滑块拖动会连续触发，先乐观更新界面，停手 250ms 后再落盘。
    updateSettingsLocal({ ttsZonos: next });
    window.clearTimeout(zonosSaveTimer.current);
    zonosSaveTimer.current = window.setTimeout(() => {
      void persistSettings({ ttsZonos: next }).catch((e) => toast.error("保存失败", cleanError(e)));
    }, 250);
  };

  const KNOWN: Record<string, { name: string; desc: string }> = {
    hojo40: { name: "Hojo 40M 本地", desc: "下载后可离线朗读" },
    zonos3: { name: "ZONOS3-Mini 本地", desc: "WebGPU 中文朗读，约 880MB" },
    mimo: { name: "MiMo 2.5 在线", desc: "在线合成，使用 API 额度" },
    system: { name: "系统 TTS", desc: "跟随手机的语音服务，可调音调" },
  };

  const providerCards = [...new Set(["hojo40", ...models.map(model => model.id), "mimo", SYSTEM_TTS_ID])]
    .map(id => ({ id, ...(KNOWN[id] ?? { name:providerLabel(id), desc:"本地语音模型" }) }));

  const isLocal = provider !== "mimo" && provider !== SYSTEM_TTS_ID;
  const previewHint = provider === "zonos3" && !webgpu ? "当前设备 WebView 不支持 WebGPU，无法使用 ZONOS3-Mini。"
    : isLocal && !currentModel?.installed ? (provider === "zonos3" ? "请先下载或导入 ZONOS3-Mini 模型。" : "请先下载所选模型。")
    : provider === "mimo" && !mimoKey.trim() ? "请先填写 MiMo 密钥。"
    : provider === SYSTEM_TTS_ID && !sysAvail ? "当前设备不支持系统语音服务。"
    : "";
  const savePlayback = (patch: {speed?: number; ttsPitch?: number}) => {
    stopAudition();
    const next: Partial<AppSettings> = {};
    if (patch.speed !== undefined) {
      next.ttsSpeeds = { ...(settings.ttsSpeeds ?? {}), [provider]: patch.speed };
    }
    if (patch.ttsPitch !== undefined) next.ttsPitch = patch.ttsPitch;
    void persistSettings(next).catch(e => toast.error("保存失败", cleanError(e)));
  };


  return (
    <div className="page-enter mx-auto min-w-0 max-w-2xl overflow-x-clip [overflow-wrap:anywhere] pb-4">
      <SubHeader title="朗读" desc="点齿轮调整声音和纠错，正在播放的书沿用原引擎。" />

      {/* 引擎 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">默认引擎</p>
      <section className="mb-6 flex flex-col gap-2.5">
        {providerCards.map((p) => {
          const unavailable = (p.id === SYSTEM_TTS_ID && !sysAvail) || (p.id === "zonos3" && !webgpu);
          const locked = p.id === "mimo" && !settings.ttsMimoKey?.trim();
          const active = !unavailable && selectedProvider === p.id;
        
  return (
            <div key={p.id} className={cn("flex items-center rounded-[22px] border transition-colors",
              active ? "border-[var(--ux-accent)] bg-[var(--ux-accent-soft)]" : "border-[var(--ux-line)] bg-[var(--ux-surface)]")}>
              <button type="button" disabled={unavailable} aria-pressed={active}
                onClick={()=>void pickProvider(p.id)}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-[22px] p-4 text-left disabled:opacity-60">
                <span className={cn("grid size-5 shrink-0 place-items-center rounded-full border",
                  active ? "border-[var(--ux-accent)] bg-[var(--ux-accent)] text-[var(--ux-on-accent)]"
                    : locked ? "border-dashed border-[var(--ux-line-2)] text-[var(--ux-ink-3)]"
                      : "border-[var(--ux-line-2)]")}>
                  {active ? <Check size={13}/> : locked ? <KeyRound size={11}/> : null}
                </span>
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[15px] font-semibold">{p.name}</span>
                    {locked && (
                      <span className="rounded-full bg-[var(--ux-surface-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--ux-ink-2)]">
                        未配置 Key
                      </span>
                    )}
                  </span>
                  <span className="mt-1 block text-xs leading-relaxed text-[var(--ux-ink-2)]">
                    {p.id === "zonos3" && !webgpu ? (webgpu === null ? "正在检测 WebGPU…" : "当前设备不支持 WebGPU")
                      : unavailable ? "仅 Android 可用"
                      : locked ? "点击填写 API Key 后即可启用"
                      : (p.id === "hojo40" || p.id === "zonos3") && models.find(m => m.id === p.id)?.installed ? "已下载，可离线朗读"
                      : p.desc}
                  </span>
                </span>
              </button>
              {!unavailable && <button type="button" aria-label={p.name+" 设置"} aria-haspopup="dialog"
                className="mr-3 grid size-11 shrink-0 place-items-center rounded-full bg-[var(--ux-surface)] text-[var(--ux-accent)] active:scale-95"
                onClick={()=>setEditing(p.id)}>
                <SettingsIcon size={20}/>
              </button>}
            </div>
          );
        })}
      </section>

      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">通用设置</p>
      <section className="mb-6 flex flex-col gap-2.5">
        {isAndroid() && <div className="paper-card">
          <div className="flex items-center gap-3 px-5 py-3.5">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-[var(--ux-surface-2)] text-[var(--ux-ink)]">
              <Smartphone className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[14.5px] font-medium text-[var(--ux-ink)]">后台听书保活</span>
              <span className="mt-0.5 block text-[11px] text-[var(--ux-ink-3)]">锁屏或切到后台时继续朗读</span>
            </span>
            <Switch
              aria-label="后台听书保活" checked={settings.ttsKeepAlive ?? true}
              onCheckedChange={async (v) => {
                try {
                  await persistSettings({ ttsKeepAlive: v });
                } catch (e) {
                  toast.error("保存失败", cleanError(e));
                }
              }}
            />
          </div>
        </div>}
        <button type="button" className="paper-card flex w-full items-center gap-3 px-5 py-3.5 text-left"
          aria-haspopup="dialog" onClick={() => setWaveOpen(true)}>
          <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-[var(--ux-surface-2)]"><AudioLines size={16}/></span>
          <span className="flex-1 text-[14.5px] font-medium">声波样式</span>
          <span className="text-[13px] text-[var(--ux-ink-2)]">{wave === "off" ? "关闭" : wave === "random" ? "随机" : waveNames[wave]}</span>
          <ChevronRight size={15} className="text-[var(--ux-ink-3)]"/>
        </button>
        <SemanticEngine />
        <ReadingRules />
      </section>

      <Sheet open={waveOpen} title="声波样式" onClose={() => setWaveOpen(false)}>
        <WaveStylePicker hideTitle />
      </Sheet>

      <Sheet open={!!editing} title={providerLabel(provider)}
        onClose={()=>{stopAudition();setEditing(null);}}
        footer={<button type="button" disabled={!!previewHint}
          onClick={() => auditioning !== null ? stopAudition() : void audit()}
          className="flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-[var(--ux-accent)] px-3 text-sm font-medium text-[var(--ux-on-accent)] disabled:opacity-50">
          {auditioning === null && <Play size={15}/>}
          {auditioning !== null ? "停止试听" : "试听当前设置"}
        </button>}>
        {isLocal && !currentModel?.installed && <section className="paper-card mb-4 px-4 py-3 text-sm">
          <div className="flex items-center justify-between gap-2">
            <span>{currentModel ? "离线模型 · "+formatBytes(currentModel.bytes) : "暂未获取模型信息"}</span>
            <div className="flex items-center gap-3">
              {provider === "zonos3" && (
                <button type="button" disabled={!!downloading || importing} className="flex min-h-11 items-center gap-1 text-xs text-[var(--ux-accent)] disabled:opacity-50"
                  onClick={()=>void importModel()}>
                  {importing ? <Loader2 className="animate-spin" size={15}/> : isAndroid() ? <FileArchive size={15}/> : <FolderOpen size={15}/>}
                  {importing ? `导入中 ${Math.round(importPercent ?? 0)}%` : isAndroid() ? "导入压缩包" : "导入文件夹"}
                </button>
              )}
              <button type="button" disabled={!!downloading || importing || (provider === "zonos3" && !webgpu)} className="flex min-h-11 items-center gap-1 text-xs text-[var(--ux-accent)] disabled:opacity-50"
                  onClick={()=>currentModel ? void download(currentModel.id) : void refreshInfo()}>
                  {downloading ? <Loader2 className="animate-spin" size={15}/> : <Download size={15}/>}
                  {downloading ? (currentModel?.id === "zonos3" ? `下载中 ${Math.round(dlPercent ?? 0)}%` : "下载中…") : currentModel ? "下载模型" : "重试"}
              </button>
            </div>
          </div>
          {provider === "zonos3" && (
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
              精简最小集约 880MB：量化骨干 + 默认解码器 + 风格控制参数 + 43 语种对齐头 + 2 个中文预置音色；
              不含现场克隆和语音编辑。也可把模型文件夹（桌面）或压缩包（双端）放到本机后导入。
            </p>
          )}
        </section>}
        {provider === "mimo" && (
            <details className="paper-card mb-4 px-4 py-3.5" open={!settings.ttsMimoKey?.trim()}>
              <summary className="cursor-pointer text-sm font-medium">API Key · {settings.ttsMimoKey?.trim() ? "已配置" : "待填写"}</summary>
              <label className="mt-3 block">
                <span className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]">API Key</span>
                <MimoKeyField
                  value={mimoKey}
                  onChange={setMimoKey}
                  onBlur={() => {
                    const v = mimoKey.trim();
                    if (v !== (settings.ttsMimoKey ?? "")) {
                      void persistSettings({ ttsMimoKey: v }).catch((e) => toast.error("保存失败", cleanError(e)));
                    }
                  }}
                />
              </label>
              <p className="mt-2 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                密钥仅保存在本机。点问号查看获取方法。
              </p>
            </details>
        )}
        {currentModel?.id === "zonos3" && currentModel.installed && (
          <section className="paper-card mb-4 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <h3 className="text-sm font-medium">导入克隆音色</h3>
              <div className="flex flex-wrap items-center gap-x-3 text-xs text-[var(--ux-accent)]">
                <input ref={voiceFileInput} type="file" className="hidden" accept={isAndroid() ? undefined : ".npy"}
                  onChange={e => {
                    const file = e.currentTarget.files?.[0];
                    e.currentTarget.value = "";
                    if (file) void importVoice("npy", file);
                  }}/>
                <button type="button" disabled={!!voiceImporting}
                  className="flex min-h-11 items-center gap-1 font-medium disabled:opacity-50"
                  onClick={() => voiceFileInput.current?.click()}>
                  {voiceImporting === "npy" ? <Loader2 className="animate-spin" size={15}/> : <FileUp size={15}/>}
                  {voiceImporting === "npy" ? "导入中…" : "导入 NPY"}
                </button>
                <button type="button" disabled={!!voiceImporting} className="flex min-h-11 items-center gap-1 disabled:opacity-50"
                  onClick={() => void importVoice("zip")}>
                  {voiceImporting === "zip" ? <Loader2 className="animate-spin" size={15}/> : <FileArchive size={15}/>}
                  {voiceImporting === "zip" ? "导入中…" : "导入音色 ZIP"}
                </button>
                {!isAndroid() && (
                  <button type="button" disabled={!!voiceImporting} className="flex min-h-11 items-center gap-1 disabled:opacity-50"
                    onClick={() => void importVoice("folder")}>
                    {voiceImporting === "folder" ? <Loader2 className="animate-spin" size={15}/> : <FolderOpen size={15}/>}
                    导入文件夹
                  </button>
                )}
              </div>
            </div>
            <p className="text-xs leading-relaxed text-[var(--ux-ink-2)]">
              直接选择 Lite 导出的 .npy、.embedding.npy 或 .codes.npy 文件即可。音色名取自文件名，导入后可在下方选择。
            </p>
            {!isAndroid() && <p className="mt-1 text-xs text-[var(--ux-ink-3)]">文件夹导入需要两个同名文件，重启后生效。</p>}
          </section>
        )}
        {/* 音色与语速 */}
        <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">音色与语速</p>
        <section className="paper-card mb-4 overflow-hidden">
          {provider === SYSTEM_TTS_ID ? <button className="w-full p-5 text-left text-sm" onClick={()=>{if(!openSystemTtsSettings()) toast.error("请在系统设置中搜索文字转语音")}}>
            系统语音设置 ›<span className="mt-1 block text-xs opacity-70">在手机设置中选择语音服务和发音人</span>
          </button> : <button
            type="button"
            onClick={() => {
              stopAudition();
              setVoiceQuery("");
              setVoiceTag("all");
              setVoiceOpen(true);
            }}
            className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-[var(--ux-surface-2)]"
          >
            <span className="min-w-0">
              <span className="block text-[15px] font-semibold text-[var(--ux-ink)]">音色</span>
              <span className="mt-0.5 block text-xs text-[var(--ux-ink-2)]">
                {voices.length > 0 ? `${voices.length} 个音色可选` : "该引擎暂无可选音色"}
              </span>
            </span>
            <span className="flex min-w-0 max-w-[45%] items-center gap-1 text-xs font-medium text-[var(--ux-accent)]">
              <span className="break-all">{activeVoice}</span>
              <ChevronRight className="h-3.5 w-3.5" />
            </span>
          </button>}

          <div className="space-y-4 border-t border-[var(--ux-line)] p-4 sm:p-5">
            <SpeechSpeed provider={provider} value={currentSpeed} onChange={speed => savePlayback({speed})}/>
            {provider === SYSTEM_TTS_ID && (
              <SpeechPitch value={settings.ttsPitch ?? 1} onChange={ttsPitch => savePlayback({ttsPitch})}/>
            )}
            {(currentSpeed !== 1 || (provider === SYSTEM_TTS_ID && (settings.ttsPitch ?? 1) !== 1)) &&
              <button type="button" className="text-xs font-medium text-[var(--ux-accent)]"
                onClick={() => savePlayback(provider === SYSTEM_TTS_ID ? {speed:1, ttsPitch:1} : {speed:1})}>
                {provider === SYSTEM_TTS_ID ? "恢复原速和原声" : "恢复原速"}
              </button>}
            {isLocal && (provider === "zonos3"
              ? <ZonosStyle params={zonosParams} save={saveZonos}/>
              : <SpeechStyle provider={provider} params={currentParams} save={saveParams}/>)}
            {provider === "mimo" && <label className="block text-sm font-medium">朗读风格
              <textarea rows={2} value={mimoStyle} onChange={e=>setMimoStyle(e.target.value)}
                placeholder="轻声讲述，人物对白更有起伏"
                onBlur={()=>{if(mimoStyle.trim()!==(settings.ttsStyle??"")) void persistSettings({ttsStyle:mimoStyle.trim()}).catch(e=>toast.error("保存失败",cleanError(e)));}}
                className="mt-2 w-full rounded-xl border border-[var(--ux-line)] bg-[var(--ux-surface-2)] p-3 text-sm font-normal"/>
            </label>}
          </div>
        </section>
        <ReadingAssist key={provider} cfg={cfgOf()} label={providerLabel(provider)}
          previewHint={previewHint} stopAudition={stopAudition} />
        <h4 className="mb-2 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">试听文本</h4>
        <p className="rounded-2xl bg-[var(--ux-surface-2)] p-4 text-sm leading-7">{sampleText}</p>
        {(previewHint || provider === "mimo") && <p className="mt-2 px-1 text-xs text-[var(--ux-ink-2)]">
          {previewHint || "试听会使用 MiMo 在线额度。"}
        </p>}
        {provider === "zonos3" && zonosState?.phase === "loading" && (
          <p className="mt-2 px-1 text-xs text-[var(--ux-ink-2)]">
            {zonosState.total && (zonosState.loaded ?? 0) >= zonosState.total
              ? "正在预热 WebGPU 引擎…"
              : zonosState.total
                ? `正在加载 ZONOS3-Mini 模型 ${Math.round(((zonosState.loaded ?? 0) / zonosState.total) * 100)}%`
                : "正在启动 ZONOS3-Mini WebGPU 引擎…"}
          </p>
        )}
        {provider === "zonos3" && zonosState?.phase === "error" && zonosState.message && (
          <p className="mt-2 px-1 text-xs leading-relaxed text-[var(--ux-danger)]">{zonosState.message}</p>
        )}
        {isLocal && currentModel?.installed &&
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-[var(--ux-ink-2)]">
            <span>离线模型 · {formatBytes(currentModel.bytes)}</span>
            <span className="flex items-center gap-3">
              <button type="button" disabled={!!voiceImporting} className="flex min-h-11 items-center gap-1 text-[var(--ux-danger)]"
                onClick={()=>{stopAudition();setDeleteModelId(currentModel.id);}}>
                <Trash2 size={15}/>删除模型
              </button>
            </span>
          </div>}
      </Sheet>

      <MimoSetupSheet open={mimoOpen} onClose={() => setMimoOpen(false)} />

      <ConfirmDialog
        open={deleteModelId !== null}
        onOpenChange={(v) => !v && setDeleteModelId(null)}
        title="删除本地语音模型？"
        description={deleteModelId === "zonos3"
          ? "将删除 ZONOS3-Mini 离线模型（约 880MB）、导入的克隆音色及浏览器里的模型缓存（如果开启过缓存），删除后需重新下载或导入才能离线朗读。"
          : `将删除 ${deleteModelId ? providerLabel(deleteModelId) : "模型"} 离线文件，删除后需重新下载才能离线朗读。`}
        confirmLabel="删除"
        danger
        onConfirm={async () => {
          if (!deleteModelId) return;
          const target = deleteModelId;
          setDeleteModelId(null);
          await removeModel(target);
        }}
      />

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
            <div className="max-h-[52vh] min-w-0 overflow-y-auto overflow-x-hidden">
              {filteredVoices.length === 0 && <p className="py-8 text-center text-xs text-[var(--ux-ink-3)]">未找到匹配音色</p>}
              {filteredVoices.map((v) => {
                const active = voice === v.value;
              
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
                      if (e.key === "Enter" && e.target === e.currentTarget) {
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
                      disabled={!!previewHint}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (auditioning === v.value) stopAudition();
                        else void audit(v.value);
                      }}
                      className="h-8 shrink-0 rounded-full bg-[var(--ux-surface-2)] px-3 text-[11.5px] font-medium text-[var(--ux-ink-2)] hover:text-[var(--ux-accent)]"
                    >
                      {auditioning === v.value ? "停止" : "试听"}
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


/* ============================== 正文与缓存 ============================== */

function ObsoleteConfigCleanup() {
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void api.hasObsoleteConfig().then(setAvailable).catch(() => {});
  }, []);
  if (!available) return null;
  return <section className="paper-card mb-5 p-4">
    <h3 className="text-sm font-medium">旧版书源转换配置</h3>
    <p className="mt-2 text-xs leading-relaxed text-[var(--ux-ink-2)]">本机转换已不再使用该文件，其中可能保留明文 API Token。</p>
    <button className="mt-2 py-2 text-sm font-medium text-[var(--ux-accent)]" onClick={() => setOpen(true)}>清理旧配置</button>
    <ConfirmDialog open={open} onOpenChange={setOpen} title="删除旧版转换配置？"
      description="将永久移除旧服务器地址和 Token，不影响书源、登录状态与书架。使用旧版应用时需要重新配置。"
      confirmLabel="删除" danger loading={busy} onConfirm={async () => {
        setBusy(true);
        try {
          await api.removeObsoleteConfig();
          setAvailable(false);
          toast.success("已清理旧版转换配置");
        } catch (e) { toast.error("清理失败", cleanError(e)); }
        finally { setBusy(false); }
      }}/>
  </section>;
}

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

  const timeout = settings.timeoutMs ?? 30000;
  const retries = Math.min(4,settings.maxRetries ?? 0);
  const cacheRetries = Math.min(5,settings.cacheRetries ?? 3);
  const prefetch = (settings.prefetchChapters ?? 3) > 0;
  const engineMode = settings.engineMode ?? "balanced";
  const [http, js, normal, dynamic] = engineLimits[engineMode];
  const textBytes = overview.cacheTextBytes ?? 0;
  const coverBytes = overview.coverBytes ?? 0;


  return (
    <div className="page-enter mx-auto min-w-0 max-w-2xl overflow-x-clip [overflow-wrap:anywhere] pb-4">
      <SubHeader title="正文与缓存" desc="已缓存的正文可离线阅读；封面缩略图会随浏览自动缓存。清理不会影响书架、书源与阅读进度。" />

      <section className="paper-card mb-5 px-5 py-4">
        <h3 className="text-sm font-medium text-[var(--ux-ink)]">书源运行模式</h3>
        <div className="mt-3">
          <SegmentedControl
            ariaLabel="书源运行模式"
            value={engineMode}
            onChange={(mode) => save({ engineMode: mode, prefetchChapters: prefetch ? engineLimits[mode][2] : 0 })}
            options={[
              { value: "saver", label: "省电" },
              { value: "balanced", label: "均衡" },
              { value: "performance", label: "高性能" },
            ]}
          />
        </div>
        <p className="mt-3 text-xs leading-relaxed text-[var(--ux-ink-2)]">
          最多同时处理 {http} 个请求、{js} 个脚本任务。同一网站仍按顺序请求。
          {!prefetch ? "已关闭自动预取。" : "普通章节最多预取 " + normal + " 章，" +
            (dynamic ? "动态网页最多预取 " + dynamic + " 章。" : "动态网页仅在阅读时加载。")}
        </p>
        <div className="mt-3 flex items-center justify-between gap-3 border-t border-[var(--ux-line)] pt-3 text-sm">
          自动预取后续章节
          <Switch checked={prefetch} onCheckedChange={enabled=>save({prefetchChapters:enabled ? normal : 0})}/>
        </div>
        {prefetch && <div className="mt-3 flex items-center justify-between gap-3 text-sm">
          仅 Wi-Fi 自动预取
          <Switch checked={settings.prefetchWifiOnly ?? true} onCheckedChange={prefetchWifiOnly=>save({prefetchWifiOnly})}/>
        </div>}
      </section>


      <ObsoleteConfigCleanup />
      {/* 请求策略 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">请求策略</p>
      <section className="paper-card mb-5 divide-y divide-[var(--ux-line)]">
        <StorageStepper label="请求超时时间" hint="单次请求最多等待多久"
          values={storageSteps.timeoutMs} value={timeout} display={timeoutLabel(timeout)}
          onChange={timeoutMs=>save({timeoutMs})}/>
        <StorageStepper label="最大重试次数" hint="网络请求失败后重试"
          values={storageSteps.maxRetries} value={retries} display={retries+" 次"}
          onChange={maxRetries=>save({maxRetries})}/>
        <StorageStepper label="离线缓存重试次数" hint="失败章节延后重试"
          values={storageSteps.cacheRetries} value={cacheRetries} display={cacheRetries+" 次"}
          onChange={cacheRetries=>save({cacheRetries})}/>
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
  const [siteOpen, setSiteOpen] = useState(false);
  const [siteHost, setSiteHost] = useState("");
  const [siteSelected, setSiteSelected] = useState<string[]>([]);
  const [siteSaving, setSiteSaving] = useState(false);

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

  const sourceHosts = useMemo(
    () => [...new Set(sources.map((s) => hostOf(s.url)).filter((h) => h && h.includes(".")))],
    [sources],
  );
  const detectorNameById = useMemo(
    () => new Map(detectors.map((d) => [d.id, d.name])),
    [detectors],
  );
  const openSiteRule = (host = "", ids?: string[]) => {
    setSiteHost(host);
    setSiteSelected(ids ?? detectors.filter((d) => isEnabled(d.id)).map((d) => d.id));
    setSiteOpen(true);
  };
  const saveSiteRule = async () => {
    const raw = siteHost.trim().toLowerCase();
    if (!raw) {
      toast.error("请输入站点域名");
      return;
    }
    const normalized = raw.includes("://") ? hostOf(raw) : raw.split("/")[0].replace(/:\d+$/, "");
    if (!normalized) {
      toast.error("站点域名格式无效");
      return;
    }
    setSiteSaving(true);
    try {
      await api.setSiteGuardRule(normalized, siteSelected);
      await useAppStore.getState().refreshAll();
      toast.success("已保存站点规则", normalized);
      setSiteOpen(false);
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    } finally {
      setSiteSaving(false);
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
              <SegmentedControl
                ariaLabel="匹配方式"
                value={dKind}
                onChange={setDKind}
                options={[
                  { value: "body", label: "页面关键词" },
                  { value: "header", label: "响应头" },
                  { value: "status", label: "HTTP 状态码" },
                ]}
              />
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
          <SegmentedControl
            ariaLabel="全局默认策略"
            value={settings.globalGuardMode ?? "auto"}
            onChange={(v) => void setMode(v)}
            options={GUARD_OPTIONS.map((o) => ({ value: o.value, label: o.label, title: o.desc }))}
          />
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
      <div className="mb-2.5 flex items-center justify-between px-1">
        <p className="text-xs font-semibold text-[var(--ux-ink-2)]">按站点指定检测器</p>
        <button
          type="button"
          onClick={() => openSiteRule()}
          className="inline-flex items-center gap-1 text-xs font-medium text-[var(--ux-accent)]"
        >
          <Plus className="h-3.5 w-3.5" />
          添加站点规则
        </button>
      </div>
      <section className="paper-card p-5">
        <p className="text-xs leading-relaxed text-[var(--ux-ink-2)]">为某个站点指定只使用部分检测器；未列出的站点使用全局开关。</p>
        {sites.length === 0 ? (
          <p className="mt-3 text-xs text-[var(--ux-ink-3)]">还没有按站点单独配置的规则。</p>
        ) : (
          <div className="mt-3 flex flex-col gap-1.5">
            {sites.map(([host, ids]) => (
              <div key={host} className="flex items-center justify-between gap-3 rounded-[16px] bg-[var(--ux-surface-2)] px-3.5 py-2.5">
                <button
                  type="button"
                  onClick={() => openSiteRule(host, ids)}
                  className="min-w-0 flex-1 text-left"
                >
                  <p className="truncate text-[13px] font-medium text-[var(--ux-ink)]">{host}</p>
                  <p className="mt-0.5 truncate text-[11px] text-[var(--ux-ink-3)]">
                    {ids.length ? ids.map((id) => detectorNameById.get(id) ?? id).join("、") : "禁用全部检测器"}
                  </p>
                </button>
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

      <Sheet
        open={siteOpen}
        onClose={() => { if (!siteSaving) setSiteOpen(false); }}
        title="站点检测器规则"
        description="只对指定域名生效；未勾选任何检测器表示在该站点停用验证检测。"
        footer={
          <div className="flex w-full gap-2">
            <button
              type="button"
              disabled={siteSaving}
              onClick={() => setSiteOpen(false)}
              className="h-10 flex-1 rounded-full bg-[var(--ux-surface-2)] text-sm font-medium text-[var(--ux-ink)] disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              disabled={siteSaving || !siteHost.trim()}
              onClick={() => void saveSiteRule()}
              className="h-10 flex-[1.4] rounded-full bg-[var(--ux-accent)] text-sm font-medium text-[var(--ux-on-accent)] disabled:opacity-40"
            >
              {siteSaving ? "保存中…" : "保存规则"}
            </button>
          </div>
        }
      >
        <div className="space-y-4 pb-2">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]">站点域名</label>
            <input
              value={siteHost}
              onChange={(e) => setSiteHost(e.target.value)}
              placeholder="例如：example.com"
              autoCapitalize="off"
              spellCheck={false}
              className="h-11 w-full rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
            />
            {sourceHosts.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {sourceHosts.slice(0, 8).map((host) => (
                  <button
                    key={host}
                    type="button"
                    onClick={() => setSiteHost(host)}
                    className={cn(
                      "max-w-full truncate rounded-full border px-2.5 py-1 text-[11px] transition-colors",
                      siteHost.trim().toLowerCase() === host
                        ? "border-[var(--ux-accent)] bg-[var(--ux-accent-soft)] text-[var(--ux-accent)]"
                        : "border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink-2)]",
                    )}
                  >
                    {host}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div>
            <p className="mb-1.5 text-xs font-medium text-[var(--ux-ink-2)]">启用的检测器（{siteSelected.length} / {detectors.length}）</p>
            <div className="space-y-1.5">
              {detectors.map((d) => {
                const checked = siteSelected.includes(d.id);
                return (
                  <button
                    key={d.id}
                    type="button"
                    aria-pressed={checked}
                    onClick={() => setSiteSelected((prev) => checked ? prev.filter((x) => x !== d.id) : [...prev, d.id])}
                    className={cn(
                      "flex w-full items-center justify-between gap-3 rounded-[14px] border px-3.5 py-2.5 text-left text-xs transition-colors",
                      checked
                        ? "border-[var(--ux-accent)] bg-[var(--ux-accent-soft)] text-[var(--ux-ink)]"
                        : "border-[var(--ux-line)] bg-[var(--ux-surface-2)] text-[var(--ux-ink-2)]",
                    )}
                  >
                    <span className="min-w-0 truncate font-medium">{d.name}</span>
                    <span className="shrink-0 text-[11px]">{checked ? "已启用" : "停用"}</span>
                  </button>
                );
              })}
              {detectors.length === 0 && (
                <p className="py-3 text-center text-xs text-[var(--ux-ink-3)]">暂无可选检测器</p>
              )}
            </div>
          </div>
        </div>
      </Sheet>
    </div>
  );
}


type Migration = Awaited<ReturnType<typeof api.importLegadoBackup>>;

/**
 * 迁移错误日志。
 *
 * 结构迁移在启动时静默执行（先备份、再迁移），成功不提示。
 * 失败时后端已回滚并写了日志，这里只是把它摆出来：可读、可复制、可一键带到 GitHub issue。
 * 平时没有日志就整块不渲染，不给用户添噪音。
 */
function MigrationLogs() {
  const [logs, setLogs] = useState<{ name: string; path: string; at: number }[]>([]);
  const [openLog, setOpenLog] = useState<{ name: string; body: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    void api.migrationLogs().then(setLogs).catch(() => setLogs([]));
  }, []);
  useEffect(reload, [reload]);

  const retry = async () => {
    setBusy(true);
    try {
      const outcome = await api.retrySchemaMigration();
      if (outcome.ok) { toast.success("迁移完成", "数据结构已升级，可以继续使用"); setLogs([]); }
      else toast.error("迁移仍然失败", "已自动回滚并重新备份，详情见下方日志");
      reload();
    } catch (e) { toast.error("重试迁移失败", cleanError(e)); }
    finally { setBusy(false); }
  };

  const open = async (path: string, name: string) => {
    try { setOpenLog({ name, body: await api.readMigrationLog(path) }); }
    catch (e) { toast.error("打开日志失败", cleanError(e)); }
  };

  const copy = async () => {
    if (!openLog) return;
    try { await navigator.clipboard.writeText(openLog.body); toast.success("日志已复制"); }
    catch { toast.error("复制失败", "请手动选中日志内容复制"); }
  };

  const toGithub = () => {
    if (!openLog) return;
    // issue 正文走 URL 参数，长度有限；超长时截断，完整内容仍可用「复制」贴上去。
    const body = `数据结构迁移失败\n\n\`\`\`\n${openLog.body.slice(0, 6000)}\n\`\`\``;
    const url = `https://github.com/l0rraine/BooBox/issues/new?title=${encodeURIComponent("数据结构迁移失败")}&body=${encodeURIComponent(body)}`;
    void openExternalUrl(url).then(ok => { if (!ok) toast.error("无法打开浏览器", "请手动复制日志到 GitHub 提交"); });
  };

  if (!logs.length) return null;


  return (
    <>
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">迁移日志</p>
      <section className="paper-card mb-5 p-5">
        <p className="text-xs leading-relaxed text-[var(--ux-ink-2)]">
          结构升级失败时，数据库已自动回滚、升级前的完整快照也已保留，所以你的数据没有损坏。
          下面是失败原因，可以打开查看或提交到 GitHub 让我们修。
        </p>
        <div className="mt-3 space-y-1">
          {logs.map(log => (
            <button key={log.path} type="button"
              onClick={() => void open(log.path, log.name)}
              className="flex w-full items-center justify-between gap-3 rounded-xl px-2 py-2 text-left text-sm hover:bg-[var(--ux-surface-2)]">
              <span className="min-w-0 truncate">{log.at > 0 ? new Date(log.at).toLocaleString() : log.name}</span>
              <ChevronRight className="h-4 w-4 shrink-0 text-[var(--ux-ink-3)]" />
            </button>
          ))}
        </div>
        <button type="button" disabled={busy} onClick={() => void retry()}
          className="mt-3 inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] px-3.5 text-xs font-medium disabled:opacity-50">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          重试迁移
        </button>
      </section>

      <Sheet open={!!openLog} onClose={() => setOpenLog(null)} title={openLog?.name ?? "迁移日志"}>
        <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap break-words rounded-xl bg-[var(--ux-surface-2)] p-3 font-mono text-[11px] leading-relaxed text-[var(--ux-ink-2)]">
          {openLog?.body}
        </pre>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button type="button" onClick={() => void copy()}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] text-[13px] font-medium">
            复制日志
          </button>
          <button type="button" onClick={toGithub}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full bg-[var(--ux-accent)] text-[13px] font-medium text-[var(--ux-on-accent)]">
            提交到 GitHub
          </button>
        </div>
      </Sheet>
    </>
  );
}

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

type DavConfig = {url:string;folder:string;user:string;pass:string};

function WebdavSettings({initial,onClose}:{initial:DavConfig;onClose:()=>void}) {
  const [url,setUrl]=useState(initial.url);
  const [folder,setFolder]=useState(initial.folder);
  const [user,setUser]=useState(initial.user);
  const [pass,setPass]=useState(initial.pass);
  const [showPass,setShowPass]=useState(false);
  const [busy,setBusy]=useState<"save"|"test"|null>(null);
  const persist=useAppStore(s=>s.persistSettings);

  async function run(action:"save"|"test") {
    if (busy) return;
    const address=url.trim();
    if (action==="test" && !address) return toast.error("请先填写 WebDAV 地址");
    setBusy(action);
    try {
      if (action==="test") {
        const msg=await api.webdavTest(address,user.trim(),pass,folder.trim());
        toast.success("WebDAV 连接正常",msg);
      } else {
        await persist({webdavUrl:address,webdavFolder:folder.trim(),webdavUser:user.trim(),webdavPass:pass,
          ...(!address ? {webdavAutoBackup:false} : {})});
        onClose();
      }
    } catch(e) {
      toast.error(action==="test"?"连接测试失败":"保存 WebDAV 配置失败",cleanError(e));
    } finally {setBusy(null);}
  }

  return <Sheet open title="WebDAV 设置" onClose={()=>{if (!busy) onClose();}}
    footer={<div className="grid grid-cols-2 gap-2 text-sm">
      <button disabled={!!busy} onClick={()=>void run("test")} className="h-10 rounded-full bg-[var(--ux-surface-2)] disabled:opacity-50">
        {busy==="test"?"测试中…":"测试连接"}
      </button>
      <button disabled={!!busy} onClick={()=>void run("save")} className="h-10 rounded-full bg-[var(--ux-accent)] text-[var(--ux-on-accent)] disabled:opacity-50">
        {busy==="save"?"保存中…":"保存"}
      </button>
    </div>}>
    <fieldset disabled={!!busy} className="min-w-0 pb-3">
        <p className="text-xs leading-relaxed text-[var(--ux-ink-2)]">
          填写服务根地址和备份文件夹。测试或备份时会自动创建文件夹，留空则使用服务根目录。
        </p>
        <div className="mt-4 space-y-2.5">
          <label className="block">
            <span className="mb-1 block text-xs text-[var(--ux-ink-2)]">WebDAV 地址</span>
            <input
              value={url} onChange={e=>setUrl(e.target.value)}
              placeholder="https://dav.example.com/dav/"
              className="h-11 w-full rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
            />
          </label>
          <label className="block"><span className="mb-1 block text-xs">备份文件夹</span>
            <input value={folder} onChange={e=>setFolder(e.target.value)}
              placeholder="BooBox" className="h-11 w-full rounded-xl bg-[var(--ux-surface-2)] px-3 text-sm"/>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-[var(--ux-ink-2)]">账号</span>
            <input
              value={user} onChange={e=>setUser(e.target.value)}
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
                value={pass} onChange={e=>setPass(e.target.value)}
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
    </fieldset>
  </Sheet>;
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
  const [remoteBusy, setRemoteBusy] = useState<null | "backup" | "restore" | "sync">(null);
  const [davOpen,setDavOpen] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState<null | { kind: "local"; path: string; name: string } | { kind: "remote"; name:string }>(null);
  const [files,setFiles] = useState<{remote:boolean; dir?:string; items:BackupFileInfo[]} | null>(null);
  const [cleanupPlan, setCleanupPlan] = useState<LocalBackupCleanupResult | null>(null);
  const [cleanupBusy, setCleanupBusy] = useState(false);

  const original = settings.webdavUrl ?? "";
  const legacy = !settings.webdavFolder && original.match(/\/(boobox)\/?$/i);
  const url = legacy ? original.slice(0,-legacy[0].length) : original;
  const folder = settings.webdavFolder || (legacy && legacy[1]) || (original ? "" : "BooBox");
  const user = settings.webdavUser ?? "";
  const pass = settings.webdavPass ?? "";
  const backupDir = (settings.backupDir ?? "").trim();
  // 备份时间走后端 backup_state（不写 settings，否则会顶高变更戳造成「备份→又有变更」死循环）
  const [backupState, setBackupState] = useState<{ lastBackupAt: number; lastCloudBackupAt: number; lastCloudCheckAt?: number } | null>(null);
  useEffect(() => {
    void api.backupState().then(setBackupState).catch(() => setBackupState(null));
  }, [files, localBusy, remoteBusy]);
  const lastAt = backupState?.lastBackupAt ?? 0;
  const keepDays = settings.localBackupKeepDays ?? 0;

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
        const path = await saveFile({ title: "保存栖页备份", defaultPath: `boobox-backup-${Date.now()}.db.gz` });
        if (!path) return;
        const info = await api.exportDocument(path);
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
      await persistSettings({ backupDir: dir });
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
        title: "选择栖页备份或 Legado ZIP",
        filters: [{ name: "阅读备份", extensions: ["db", "gz", "sqlite", "sqlite3", "zip"] }],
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
      toast.success("已从本地备份恢复", "书源、书架与设置已还原；目录与正文缓存需重新刷新");
      setConfirmRestore(null);
    } catch (e) {
      toast.error("恢复失败", cleanError(e));
    } finally {
      setLocalBusy(null);
    }
  };

  const readLocal = async () => {
    try {
      const result = await api.autoFiles();
      if (result.files.length) { setFiles({remote:false, dir:result.dir, items:result.files}); return; }
    } catch { /* 目录不可访问时仍可用系统文件选择器。 */ }
    await pickRestoreLocal();
  };

  const previewLocalCleanup = async () => {
    if (keepDays <= 0) {
      toast.info("当前为永久保留", "先把保留天数改成具体天数，再清理旧备份");
      return;
    }
    try {
      const plan = await api.cleanupLocalBackups(keepDays, new Date().getTimezoneOffset(), true);
      if (plan.removedCount === 0) {
        toast.info("没有可清理的旧备份", `最近 ${keepDays} 天的 ${plan.keptCount} 个备份都会保留`);
        return;
      }
      setCleanupPlan(plan);
    } catch (e) {
      toast.error("读取可清理的备份失败", cleanError(e));
    }
  };

  const runLocalCleanup = async () => {
    if (!cleanupPlan) return;
    setCleanupBusy(true);
    try {
      const result = await api.cleanupLocalBackups(cleanupPlan.keepDays, new Date().getTimezoneOffset(), false);
      toast.success("已清理旧本地备份", `删除 ${result.removedCount} 个 · 释放 ${formatBytes(result.freedBytes)}`);
      setCleanupPlan(null);
      setFiles(null);
    } catch (e) {
      toast.error("清理旧本地备份失败", cleanError(e));
    } finally {
      setCleanupBusy(false);
    }
  };

  const runWebdav = async (kind: "backup" | "restore") => {
    if (!url.trim()) { setDavOpen(true); return; }
    setRemoteBusy(kind);
    try {
      if (kind === "restore") {
        setFiles({remote:true, items:await api.webdavFiles(url,user,pass,folder)});
      } else {
        // 上传前后端会先拉取合并：云端比本地新时先同步进来，再把并集传上去。
        const result = await api.webdavBackup(url, user, pass, folder);
        if (result.report) {
          notify(result.report);
          await refreshAll();
        }
        toast.success("云端备份已上传", `${result.info.name} · ${formatBytes(result.info.size)}`);
      }
    } catch (e) {
      toast.error(kind === "restore" ? "读取失败" : "上传失败", cleanError(e));
    } finally {
      setRemoteBusy(null);
    }
  };

  const doRestoreRemote = async () => {
    setRemoteBusy("restore");
    try {
      if (confirmRestore?.kind !== "remote") return;
      await api.webdavRestore(url, user, pass, folder, confirmRestore.name);
      await refreshAll();
      toast.success("已从云端备份恢复", "书源、书架与设置已还原；目录与正文缓存需重新刷新");
      setConfirmRestore(null);
    } catch (e) {
      toast.error("云端恢复失败", cleanError(e));
    } finally {
      setRemoteBusy(null);
    }
  };

  const lastText = lastAt > 0 ? new Date(lastAt).toLocaleString() : "尚未备份";


  return (
    <div className="page-enter mx-auto min-w-0 max-w-2xl overflow-x-clip [overflow-wrap:anywhere] pb-4">
      <SubHeader
        title="备份与恢复"
        desc="备份包含书源、书架、阅读进度与设置，不含目录和正文缓存。本地每 30 分钟检查一次，有改动就备份，每天只留一个文件，随后自动同步到云端；连上 WiFi 时必然自动同步。"
      />

      {/* WebDAV */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">WebDAV 云端同步</p>
      <section className="paper-card mb-5 p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm">
            使用流量自动同步
            <Switch checked={settings.webdavMobileSync !== false} onCheckedChange={enabled=>{
              void persistSettings({webdavMobileSync:enabled}).catch(e=>toast.error("保存同步设置失败",cleanError(e)));
            }}/>
          </div>
          <button className="rounded-full bg-[var(--ux-surface-2)] px-4 py-2 text-xs font-medium" aria-label="WebDAV 设置"
            disabled={!!remoteBusy} onClick={()=>setDavOpen(true)}>设置</button>
        </div>
        <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
          连接 WiFi 时必然自动同步，不受此开关限制。上次自动检查：{backupState?.lastCloudCheckAt ? formatDateTime(backupState.lastCloudCheckAt) : "尚未检查"}
        </p>
        <div className="mt-3 grid grid-cols-2 gap-2">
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
            恢复历史备份
          </button>
        </div>
        <button
          type="button"
          disabled={remoteBusy !== null}
          onClick={() => void (async () => {
            if (!url) { setDavOpen(true); return; }
            setRemoteBusy("sync");
            try {
              const changed = await syncWithCloud(true);
              if (changed) {
                await refreshAll();
              } else {
                toast.info("已是最新", "云端没有本地缺少的内容");
              }
            } catch (e) {
              toast.error("云端同步失败", cleanError(e));
            } finally {
              setRemoteBusy(null);
            }
          })()}
          className="mt-2 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-full border border-[var(--ux-line)] text-[13px] text-[var(--ux-ink)] disabled:opacity-50"
        >
          {remoteBusy === "sync" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          立即增量同步
        </button>
      </section>

      {/* 本地备份 */}
      <p className="mb-2.5 px-1 text-xs font-semibold text-[var(--ux-ink-2)]">本地备份</p>
      <section className="paper-card mb-5 p-5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">备份文件</p>
            <p className="mt-1 text-xs text-[var(--ux-ink-2)]">{lastText}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-xs">
            自动备份
            <Switch checked={!!settings.localAutoBackup} onCheckedChange={localAutoBackup=>
              void persistSettings({localAutoBackup}).catch(e=>toast.error("保存本地备份设置失败",cleanError(e)))}/>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-sm font-medium text-[var(--ux-ink)]">保留天数</span>
            <button
              type="button"
              onClick={() => void previewLocalCleanup()}
              disabled={cleanupBusy || keepDays <= 0}
              title={keepDays <= 0 ? "当前为永久保留，改为具体天数后可清理旧备份" : undefined}
              className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-[var(--ux-accent)] disabled:opacity-40"
            >
              <Trash2 className="h-3 w-3" />
              清理旧备份
            </button>
          </div>
          <div role="group" aria-label="保留天数" className="flex shrink-0 items-center rounded-full bg-[var(--ux-surface-2)]">
            <button
              type="button"
              aria-label="减少保留天数"
              disabled={keepDays <= KEEP_DAY_STEPS[0]}
              onClick={() => {
                const next = adjacentStep(KEEP_DAY_STEPS, keepDays, -1);
                if (next === undefined) return;
                void persistSettings({ localBackupKeepDays: next })
                  .catch(err => toast.error("保存保留天数失败", cleanError(err)));
              }}
              className="grid size-8 place-items-center rounded-full text-[var(--ux-accent)] active:bg-[var(--ux-accent-soft)] disabled:opacity-30"
            ><Minus size={15}/></button>
            <output className="min-w-16 text-center text-xs font-medium tabular-nums text-[var(--ux-ink)]">
              {keepDays <= 0 ? "永久" : `${keepDays} 天`}
            </output>
            <button
              type="button"
              aria-label="增加保留天数"
              disabled={keepDays >= KEEP_DAY_STEPS[KEEP_DAY_STEPS.length - 1]}
              onClick={() => {
                const next = adjacentStep(KEEP_DAY_STEPS, keepDays, 1);
                if (next === undefined) return;
                void persistSettings({ localBackupKeepDays: next })
                  .catch(err => toast.error("保存保留天数失败", cleanError(err)));
              }}
              className="grid size-8 place-items-center rounded-full text-[var(--ux-accent)] active:bg-[var(--ux-accent-soft)] disabled:opacity-30"
            ><Plus size={15}/></button>
          </div>
        </div>
        {!mobile && <div className="mt-3 flex items-center justify-between gap-2">
          <span className="min-w-0 truncate text-xs text-[var(--ux-ink-2)]" title={backupDir}>{backupDir || "默认目录"}</span>
          <button
            type="button"
            disabled={localBusy !== null}
            onClick={() => void pickBackupDir()}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] px-3.5 text-xs font-medium text-[var(--ux-ink)] disabled:opacity-50"
          >
            {localBusy === "dir" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            选择目录
          </button>
        </div>}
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
            onClick={() => void readLocal()}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full bg-[var(--ux-surface-2)] text-[13px] font-medium text-[var(--ux-ink)] disabled:opacity-50"
          >
            {localBusy === "restore" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            从本地读取
          </button>
        </div>
      </section>

      <LegadoImport busy={localBusy !== null} result={migration} onImport={mergeZip} />

      <Sheet open={!!files} onClose={()=>setFiles(null)} title={files?.remote?"选择云端备份":"选择本地备份"}>
        {files && !files.remote && <button className="w-full py-3 text-left text-sm text-[var(--ux-accent)]"
          onClick={()=>{setFiles(null);void pickRestoreLocal();}}>选择其他文件…</button>}
        {files && !files.remote && files.dir && (
          <p className="break-all px-1 pb-2 text-[11px] text-[var(--ux-ink-3)]">读取目录：{files.dir}</p>
        )}
        {!files?.items.length && <p className="py-6 text-center text-sm">暂无备份</p>}
        {files?.items.map(item=>(
          <button key={item.name} className="flex w-full items-center justify-between gap-3 border-b border-[var(--ux-line)] py-3 text-left text-sm" onClick={()=>{
            setConfirmRestore(files.remote
              ? {kind:"remote",name:item.name}
              : {kind:"local",name:item.name,path:item.path ?? `${files.dir ?? ""}/${item.name}`});
            setFiles(null);
          }}>
            <span className="min-w-0 truncate tabular-nums">{formatDateTime(item.updatedAt)}</span>
            <span className="shrink-0 text-xs tabular-nums text-[var(--ux-ink-3)]">{formatBytes(item.size)}</span>
          </button>
        ))}
      </Sheet>
      {davOpen && <WebdavSettings initial={{url,folder,user,pass}} onClose={()=>setDavOpen(false)}/>}

      <div className="mt-5">
        <MigrationLogs />
      </div>

      <ConfirmDialog
        open={cleanupPlan !== null}
        onOpenChange={(v) => !v && !cleanupBusy && setCleanupPlan(null)}
        title="清理旧本地备份？"
        description={
          cleanupPlan
            ? `将删除 ${cleanupPlan.removedCount} 个超过 ${cleanupPlan.keepDays} 天的本地备份，释放 ${formatBytes(cleanupPlan.freedBytes)}；只保留最近 ${cleanupPlan.keepDays} 天的 ${cleanupPlan.keptCount} 个。云端备份、目录与正文缓存不受影响，此操作不可撤销。`
            : ""
        }
        confirmLabel="清理"
        danger
        loading={cleanupBusy}
        onConfirm={() => void runLocalCleanup()}
      />

      <ConfirmDialog
        open={confirmRestore !== null}
        onOpenChange={(v) => !v && setConfirmRestore(null)}
        title="确认从备份恢复？"
        description={
          confirmRestore?.kind === "remote"
            ? `将从 WebDAV 拉取「${confirmRestore.name}」并覆盖当前的书源、书架、阅读进度与设置；目录与正文缓存不会恢复，需联网刷新。`
            : `将用备份「${confirmRestore?.name ?? ""}」覆盖当前的书源、书架、阅读进度与设置；目录与正文缓存不会恢复，需联网刷新。此操作不可撤销。`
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
