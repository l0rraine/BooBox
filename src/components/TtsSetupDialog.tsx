import { ReadingRules } from "@/components/ReadingRules";
import { useCallback, useEffect, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  Download,
  HardDriveDownload,
  Loader2,
  Settings,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  Wifi,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { MimoKeyField } from "@/components/MimoTts";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import { TTS_PARAMS_DEFAULT, type TtsModelParams } from "@/lib/types";
import {
  ttsDelete,
  ttsDownload,
  ttsInfo,
  type TtsModelInfo,
} from "@/lib/tts";
import {
  openSystemTtsSettings,
  systemTtsAvailable,
  waitSystemTtsInfo,
  type SystemTtsInfo,
} from "@/lib/systemTts";

/** 系统 TTS 的 provider id（前端虚拟档位，Rust 侧没有对应模型） */
export const SYSTEM_TTS_ID = "system";

/**
 * 把系统 TTS 包装成和 Rust 模型卡片同构的一项，插在本地模型之后、在线模型之前。
 * 只列出已安装语音数据的音色（未安装的选了也会报 LANG_MISSING_DATA）。
 */
function withSystemModel(models: TtsModelInfo[], sys: SystemTtsInfo): TtsModelInfo[] {
  const card: TtsModelInfo = {
    id: SYSTEM_TTS_ID,
    name: "系统 TTS（Android）",
    hint: "调用系统自带的文字转语音引擎 · 不占存储 · 引擎与音色在「系统设置」里调整",
    bytes: 0,
    installed: Boolean(sys.ready),
    partialBytes: 0,
    voices: [],
  };
  const idx = models.findIndex((m) => m.id === "mimo");
  if (idx < 0) return [...models, card];
  return [...models.slice(0, idx), card, ...models.slice(idx)];
}

function clamp(v: number, lo: number, hi: number) {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

function fmtBytes(n: number): string {
  if (n <= 0) return "0";
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 参数面板里的一行数值输入 */
function ParamField({
  label,
  hint,
  value,
  step,
  min,
  max,
  onChange,
}: {
  label: string;
  hint: string;
  value: number;
  step: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="flex items-center justify-between gap-3 rounded-xl border border-[var(--ux-line)] px-3 py-2">
      <span className="min-w-0">
        <span className="block text-xs font-medium">{label}</span>
        <span className="block text-[11px] leading-relaxed text-[var(--ux-ink-3)]">{hint}</span>
      </span>
      <input
        type="number"
        inputMode="decimal"
        step={step}
        min={min}
        max={max}
        value={Number.isFinite(value) ? value : 0}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-8 w-24 shrink-0 rounded-lg border border-[var(--ux-line)] bg-[var(--ux-surface)] px-2 text-right text-sm tabular-nums outline-none focus:border-[var(--ux-accent)]"
      />
    </label>
  );
}

/**
 * 朗读方式选择 / 本地模型管理。
 *
 * 首次点朗读按钮、或者设置里主动进入时打开：选本地档位或在线，本地档位在这里
 * 下载到应用数据目录（可删）。选好之后回调 onReady，由调用方决定是继续朗读还是
 * 只是保存配置。
 */
export function TtsSetupDialog({
  open,
  onOpenChange,
  onReady,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReady?: () => void;
}) {
  const settings = useAppStore((s) => s.settings);
  const persistSettings = useAppStore((s) => s.persistSettings);

  const [models, setModels] = useState<TtsModelInfo[]>([]);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  /** Android 系统 TTS 状态（桌面端没有这条通道，始终为 null） */
  const [sysInfo, setSysInfo] = useState<SystemTtsInfo | null>(null);
  const [sysLoading, setSysLoading] = useState(false);
  const [provider, setProvider] = useState(settings.ttsProvider || "system");
  const [voice, setVoice] = useState(settings.ttsVoice || "");
  const [apiKey, setApiKey] = useState(settings.ttsMimoKey || "");
  /** 未配置 Key 时点击 MiMo：不选中，先进入 Key 配置视图 */
  const [mimoSetup, setMimoSetup] = useState(false);
  const [busy, setBusy] = useState<string>("");
  const [progress, setProgress] = useState<{ model: string; percent: number; file: string } | null>(
    null,
  );
  const [confirmDelete, setConfirmDelete] = useState<TtsModelInfo | null>(null);
  /** 正在编辑参数的模型 id（null = 看列表） */
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<TtsModelParams>(TTS_PARAMS_DEFAULT);
  const [draftStyle, setDraftStyle] = useState("");

  const refresh = useCallback(async () => {
    setLoadingInfo(true);
    let base: TtsModelInfo[] = [];
    let rtErr: string | null = null;
    try {
      const info = await ttsInfo();
      base = info.models;
      rtErr = info.runtimeError;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
    setRuntimeError(rtErr);
    setModels(base);
    setLoadingInfo(false);

    // Android 系统 TTS：引擎绑定是异步的，单独等，不拖住本地模型列表先显示
    let list = base;
    if (systemTtsAvailable()) {
      setSysLoading(true);
      let sys: SystemTtsInfo | null = null;
      try {
        sys = await waitSystemTtsInfo(10000);
      } finally {
        setSysLoading(false);
      }
      setSysInfo(sys);
      if (sys) {
        list = withSystemModel(base, sys);
        setModels(list);
      }
    } else {
      setSysInfo(null);
    }

    // 已选中的档位如果音色不在列表里，回落到第一个
    setVoice((cur) => {
      const m = list.find((x) => x.id === provider);
      if (!m) return cur;
      if (cur && m.voices.includes(cur)) return cur;
      return m.voices[0] ?? "";
    });
  }, [provider]);

  useEffect(() => {
    if (!open) {
      setEditing(null);
      setMimoSetup(false);
      return;
    }
    setProvider(settings.ttsProvider || "system");
    setApiKey(settings.ttsMimoKey || "");
    setMimoSetup(false);
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    let un: UnlistenFn | undefined;
    let un2: UnlistenFn | undefined;
    void (async () => {
      un = await listen<{ model: string; file: string; done: number; total: number; percent: number }>(
        "tts-download",
        (e) => {
          setProgress({
            model: e.payload.model,
            percent: e.payload.percent,
            file: e.payload.file,
          });
        },
      );
      un2 = await listen<string>("tts-download-done", () => {
        setProgress(null);
        void refresh();
      });
    })();
    return () => {
      un?.();
      un2?.();
    };
  }, [refresh]);

  const startDownload = async (m: TtsModelInfo) => {
    setBusy(m.id);
    setProgress({ model: m.id, percent: 0, file: "" });
    try {
      await ttsDownload(m.id);
      toast.success(`${m.name} 下载完成`);
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setProgress(null);
      setBusy("");
    }
  };

  const removeModel = async (m: TtsModelInfo) => {
    try {
      await ttsDelete(m.id);
      toast.success(`${m.name} 已删除`);
      if (provider === m.id) setVoice("");
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const currentModel = models.find((m) => m.id === provider);
  const editingModel = models.find((m) => m.id === editing) ?? null;

  /**
   * 打开某个模型的参数面板：缺省值取官方默认，已有配置覆盖上去。
   * 这里不动 provider / voice：参数是「改配置」，不是「换这个模型朗读」，
   * 若顺手改了 provider 而不改 voice，会把上一个模型的音色带进另一个模型提交（如
   * hojo_zh_f_01 提交给 MiMo、冰糖 提交给 Hojo），朗读直接报未知音色。
   */
  const openParams = (m: TtsModelInfo) => {
    const saved = settings.ttsModelParams?.[m.id];
    setDraft({ ...TTS_PARAMS_DEFAULT, ...(saved ?? {}) });
    setDraftStyle(settings.ttsStyle ?? "");
    setEditing(m.id);
  };

  const saveParams = async () => {
    const id = editing;
    if (!id) return;
    if (id === "mimo") {
      await persistSettings({ ttsStyle: draftStyle.trim() });
      toast.success("在线参数已保存");
      setEditing(null);
      return;
    }
    const clean: TtsModelParams = {
      temperature: Number(clamp(draft.temperature, 0.05, 2).toFixed(2)),
      topP: Number(clamp(draft.topP, 0.1, 1).toFixed(2)),
      repetitionPenalty: Number(clamp(draft.repetitionPenalty, 1, 2).toFixed(2)),
      maxNewTokens: Math.round(clamp(draft.maxNewTokens, 256, 8192)),
      seed: Math.max(0, Math.round(clamp(draft.seed, 0, 1e9))),
    };
    await persistSettings({
      ttsModelParams: { ...(settings.ttsModelParams ?? {}), [id]: clean },
    });
    toast.success("参数已保存", "重新开始朗读后生效");
    setEditing(null);
  };

  const resetParams = () => setDraft({ ...TTS_PARAMS_DEFAULT });

  /** 点选模型卡片：MiMo 没有 Key 时不可选中，直接切到 Key 配置视图 */
  const pickModel = (m: TtsModelInfo) => {
    if (m.id === "mimo" && !apiKey.trim()) {
      setDraftStyle(settings.ttsStyle ?? "");
      setMimoSetup(true);
      return;
    }
    setProvider(m.id);
    setVoice(m.voices[0] ?? "");
  };

  const saveMimoSetup = async () => {
    const key = apiKey.trim();
    if (!key) return;
    try {
      await persistSettings({
        ttsMimoKey: key,
        ttsStyle: draftStyle.trim(),
        ttsProvider: "mimo",
        ttsVoice: settings.ttsVoices?.mimo || "mimo_default",
      });
      toast.success("MiMo 在线已启用", "已切换到 MiMo 在线朗读");
      onOpenChange(false);
      onReady?.();
    } catch (e) {
      toast.error("保存失败", e instanceof Error ? e.message : String(e));
    }
  };

  const canStart =
    provider === "mimo"
      ? apiKey.trim().length > 0
      : provider === SYSTEM_TTS_ID
        ? Boolean(sysInfo?.ready)
        : Boolean(currentModel?.installed);

  const commit = async () => {
    // 兜底：音色不在当前模型的音色表里（例如旧配置残留）就回落到第一个，避免把
    // 别的模型的音色名提交给当前引擎导致「unknown voice」中断朗读
    const voices = currentModel?.voices ?? [];
    const picked = provider === SYSTEM_TTS_ID ? "" : voice && (voices.length === 0 || voices.includes(voice)) ? voice : voices[0] ?? "";
    const v =
      provider === "mimo"
        ? picked || "mimo_default"
        : picked;
    await persistSettings({
      ttsProvider: provider,
      ttsVoice: v,
      ttsMimoKey: apiKey.trim(),
    });
    onOpenChange(false);
    onReady?.();
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[86vh] w-[min(94vw,560px)] max-w-[560px] overflow-x-hidden overflow-y-auto [overflow-wrap:anywhere] !bg-[var(--ux-surface)] p-0 border border-[var(--ux-line)]">
          <DialogHeader className="px-4 pb-2 pt-5 md:px-6 md:pt-6">
            <DialogTitle className="pr-8">选择朗读方式</DialogTitle>
            <DialogDescription className="px-0">
              本地模型下载到应用数据目录，离线可用、不花流量；在线模型不占存储但需要联网与
              API Key；Android 上还可以直接用系统自带的文字转语音引擎。
            </DialogDescription>
          </DialogHeader>

          {runtimeError && (
            <div className="mx-4 mb-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-200 md:mx-6">
              本地推理运行时不可用：{runtimeError}
            </div>
          )}

          <div className="flex flex-col gap-2 px-4 md:px-6">
            <ReadingRules />
            {editing && (
              <div className="flex flex-col gap-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      {editingModel?.name ?? editing} · 参数
                    </p>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                      {editing === "mimo"
                        ? "在线模型的风格指令（自然语言），留空则用默认播报风格。"
                        : "本地推理的采样参数，默认值来自官方 onnx_model.py。温度低更平、更稳，高一点起伏更像真人；改完重新开始朗读生效。"}
                    </p>
                  </div>
                  {editing !== "mimo" && (
                    <Button size="sm" variant="ghost" onClick={resetParams}>
                      官方默认
                    </Button>
                  )}
                </div>


                {editing === "mimo" ? (
                  <textarea
                    value={draftStyle}
                    onChange={(e) => setDraftStyle(e.target.value)}
                    rows={4}
                    placeholder="例：用轻松的语气，语速偏慢，像在讲故事"
                    className="w-full resize-none rounded-xl border border-[var(--ux-line)] bg-[var(--ux-surface)] px-3 py-2 text-sm leading-relaxed outline-none focus:border-[var(--ux-accent)]"
                  />
                ) : (
                  <div className="flex flex-col gap-2">
                    <ParamField
                      label="温度 temperature"
                      hint="0.05–2.0 · 官方 0.8"
                      value={draft.temperature}
                      step={0.05}
                      min={0.05}
                      max={2}
                      onChange={(v) => setDraft({ ...draft, temperature: v })}
                    />
                    <ParamField
                      label="核采样 top_p"
                      hint="0.10–1.00 · 官方 0.95"
                      value={draft.topP}
                      step={0.01}
                      min={0.1}
                      max={1}
                      onChange={(v) => setDraft({ ...draft, topP: v })}
                    />
                    <ParamField
                      label="重复惩罚"
                      hint="1.00–2.00 · 官方 1.10"
                      value={draft.repetitionPenalty}
                      step={0.01}
                      min={1}
                      max={2}
                      onChange={(v) => setDraft({ ...draft, repetitionPenalty: v })}
                    />
                    <ParamField
                      label="单段上限（token）"
                      hint="256–8192 · 官方 2048，约 50 秒/1200"
                      value={draft.maxNewTokens}
                      step={64}
                      min={256}
                      max={8192}
                      onChange={(v) => setDraft({ ...draft, maxNewTokens: v })}
                    />
                    <ParamField
                      label="随机种子"
                      hint="固定则同一句结果可复现"
                      value={draft.seed}
                      step={1}
                      min={0}
                      max={1000000000}
                      onChange={(v) => setDraft({ ...draft, seed: v })}
                    />
                  </div>
                )}
              </div>
            )}
            {!editing && mimoSetup && (
              <div className="flex flex-col gap-3 pb-1">
                <div>
                  <p className="text-sm font-medium">配置 MiMo 在线</p>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                    填写 API Key 后即可使用 MiMo 在线朗读，Key 只保存在本机。
                  </p>
                </div>
                <label className="block">
                  <span className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]">
                    MiMo API Key
                  </span>
                  <MimoKeyField value={apiKey} onChange={setApiKey} />
                </label>
                <p className="text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                  还没有 Key？点输入框右侧的「?」查看获取步骤，底部可一键打开 MiMo 开放平台。
                </p>
                <label className="block text-xs font-medium text-[var(--ux-ink-2)]">
                  朗读风格（可选）
                  <textarea
                    rows={2}
                    value={draftStyle}
                    onChange={(e) => setDraftStyle(e.target.value)}
                    placeholder="例如，语气轻松，像在讲故事"
                    className="mt-1.5 w-full resize-none rounded-xl border border-[var(--ux-line)] bg-[var(--ux-surface)] p-3 text-sm font-normal leading-relaxed outline-none focus:border-[var(--ux-accent)]"
                  />
                </label>
              </div>
            )}
            {!editing && !mimoSetup && loadingInfo && models.length === 0 && (
              <div className="flex items-center gap-2 py-6 text-sm text-[var(--ux-ink-2)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在读取模型状态…
              </div>
            )}
            {!editing &&
              !mimoSetup &&
              models.map((m) => {
              const active = provider === m.id;
              const downloading = progress?.model === m.id;
              const isMimo = m.id === "mimo";
              const isSystem = m.id === SYSTEM_TTS_ID;
              const sysDown = isSystem && Boolean(sysInfo?.error) && !sysInfo?.ready;
              const locked = isMimo && !active && !apiKey.trim();
              return (
                <div
                  key={m.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => pickModel(m)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      pickModel(m);
                    }
                  }}
                  className={`cursor-pointer rounded-2xl border px-4 py-3 transition-colors ${
                    active
                      ? "border-[var(--ux-accent)] bg-[rgb(var(--ux-accent-rgb)_/_0.10)]"
                      : "border-[var(--ux-line)] bg-[var(--ux-surface)] hover:border-[var(--ux-accent)]/50"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <div className="mt-0.5 shrink-0 text-[var(--ux-accent)]">
                      {isSystem ? (
                        <Smartphone className="h-4 w-4" />
                      ) : isMimo ? (
                        <Wifi className="h-4 w-4" />
                      ) : (
                        <HardDriveDownload className="h-4 w-4" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm font-medium leading-snug">{m.name}</p>
                      <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--ux-ink-2)]">
                        {locked ? "需要先填写 API Key，点击直接配置" : m.hint}
                      </p>
                      {!isMimo && !isSystem && (
                        <p className="mt-1 text-[11px] tabular-nums text-[var(--ux-ink-3)]">
                          {m.installed
                            ? `已安装 · ${fmtBytes(m.partialBytes)}`
                            : m.partialBytes > 0
                              ? `已下载 ${fmtBytes(m.partialBytes)} / 约 ${fmtBytes(m.bytes)}`
                              : `未安装 · 约 ${fmtBytes(m.bytes)}`}
                        </p>
                      )}
                      {isSystem && (
                        <p
                          className={`mt-1 break-words text-[11px] leading-relaxed ${
                            sysDown ? "text-amber-300" : "text-[var(--ux-ink-3)]"
                          }`}
                        >
                          {sysDown
                            ? sysInfo?.error
                            : sysInfo?.ready
                              ? `引擎：${sysInfo.engineLabel || sysInfo.engine || "系统默认"}`
                              : "正在连接系统语音引擎…"}
                        </p>
                      )}
                      {downloading && (
                        <div className="mt-2">
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--ux-surface-2)]">
                            <div
                              className="h-full rounded-full bg-[var(--ux-accent)] transition-[width]"
                              style={{ width: `${Math.max(1, progress?.percent ?? 0)}%` }}
                            />
                          </div>
                          <p className="mt-1 break-all text-[11px] tabular-nums text-[var(--ux-ink-3)]">
                            {(progress?.percent ?? 0).toFixed(1)}% · {progress?.file || "准备中"}
                          </p>
                        </div>
                      )}
                    </div>
                  </div>

                  {active && (
                  <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">
                    {!isSystem && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="min-w-0 whitespace-normal"
                        title="编辑这个模型的参数"
                        onClick={(e) => {
                          e.stopPropagation();
                          openParams(m);
                        }}
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5" />
                        参数
                      </Button>
                    )}
                    {isSystem && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="min-w-0 whitespace-normal"
                        title="打开系统的文字转语音设置"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!openSystemTtsSettings()) {
                            toast.error("无法打开系统设置", "请到系统设置 → 辅助功能 → 文字转语音 里调整");
                          }
                        }}
                      >
                        <Settings className="h-3.5 w-3.5" />
                        系统设置
                      </Button>
                    )}
                    {!isMimo &&
                      !isSystem &&
                      (m.installed ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="min-w-0 whitespace-normal"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDelete(m);
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          删除
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant={active ? "default" : "ghost"}
                          className="min-w-0 whitespace-normal"
                          disabled={busy === m.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            void startDownload(m);
                          }}
                        >
                          {busy === m.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Download className="h-3.5 w-3.5" />
                          )}
                          下载
                        </Button>
                      ))}
                  </div>
                  )}

                  {active && ((m.voices.length > 0 && !isSystem) || isMimo) && (
                    <div className="mt-3 border-t border-[var(--ux-line)] pt-3">
                      <p className="mb-1.5 text-[11px] font-medium text-[var(--ux-ink-2)]">音色</p>
                      <div className="flex flex-wrap gap-1.5">
                        {m.voices.map((v) => {
                          const hojoZh = m.id === "hojo40" ? /^hojo_zh_f_0?(\d+)$/.exec(v) : null;
                          const label = hojoZh ? `中文女声 ${hojoZh[1]}` : v;
                          return (
                            <button
                              key={v}
                              type="button"
                              title={v}
                              onClick={(e) => {
                                e.stopPropagation();
                                setVoice(v);
                              }}
                              className={`rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                                voice === v
                                  ? "border-[var(--ux-accent)] bg-[rgb(var(--ux-accent-rgb)_/_0.16)] text-[var(--ux-ink)]"
                                  : "border-[var(--ux-line)] text-[var(--ux-ink-2)] hover:border-[var(--ux-accent)]/60"
                              }`}
                            >
                              {v === "mimo_default" ? "默认" : label}
                            </button>
                          );
                        })}
                        {!isMimo && m.voices.length === 0 && (
                          <span className="text-xs text-[var(--ux-ink-3)]">
                            模型未安装，装好后会列出音色
                          </span>
                        )}
                      </div>
                      {isMimo && (
                        <div className="mt-3">
                          <p className="mb-1.5 text-[11px] font-medium text-[var(--ux-ink-2)]">
                            MiMo API Key
                          </p>
                          <MimoKeyField value={apiKey} onChange={setApiKey} />
                          <p className="mt-1 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                            点输入框右侧「?」查看获取步骤。Key 只保存在本机，按字数计费；朗读时每段一次请求。
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex justify-end gap-2 px-4 pb-5 pt-4 md:px-6 md:pb-6">
            {editing ? (
              <>
                <Button variant="ghost" onClick={() => setEditing(null)}>
                  返回
                </Button>
                <Button onClick={() => void saveParams()}>保存参数</Button>
              </>
            ) : mimoSetup ? (
              <>
                <Button variant="ghost" onClick={() => setMimoSetup(false)}>
                  返回
                </Button>
                <Button disabled={!apiKey.trim()} onClick={() => void saveMimoSetup()}>
                  保存并使用
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" onClick={() => onOpenChange(false)}>
                  取消
                </Button>
                <Button disabled={!canStart} onClick={() => void commit()}>
                  用这个朗读
                </Button>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(v) => !v && setConfirmDelete(null)}
        title="删除本地模型？"
        description={`将删除「${confirmDelete?.name ?? ""}」的全部模型文件，之后需要重新下载才能离线朗读。`}
        confirmLabel="删除"
        danger
        onConfirm={async () => {
          const m = confirmDelete;
          setConfirmDelete(null);
          if (m) await removeModel(m);
        }}
      />
    </>
  );
}
