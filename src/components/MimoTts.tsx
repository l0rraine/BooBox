import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  CircleHelp,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  LogIn,
  MousePointerClick,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { Sheet } from "@/components/ui/sheet";
import { copyText } from "@/lib/copyText";
import { openExternalUrl } from "@/lib/openExternal";
import { cleanError } from "@/lib/utils";
import { useAppStore } from "@/store/app";
import { toast } from "@/store/toast";
import { registerBackInterceptor } from "@/lib/backNavigation";

/** Xiaomi MiMo 开放平台的 API Key 管理页面 */
export const MIMO_KEYS_URL = "https://mimo.mi.com/platform/console/api-keys";

function InlineTag({ children }: { children: ReactNode }) {
  return (
    <span className="mx-0.5 inline-block rounded-md border border-[var(--ux-line)] bg-[var(--ux-surface)] px-1.5 py-px text-[11px] font-medium leading-relaxed text-[var(--ux-ink)]">
      {children}
    </span>
  );
}

const STEPS: { icon: typeof Globe; title: string; desc: ReactNode }[] = [
  {
    icon: Globe,
    title: "打开 Xiaomi MiMo 开放平台",
    desc: "用浏览器打开控制台的 API Keys 页面。",
  },
  {
    icon: LogIn,
    title: "登录小米账号",
    desc: "使用自己的小米账号登录即可，没有账号按页面提示注册。",
  },
  {
    icon: MousePointerClick,
    title: "新建 API Key",
    desc: (
      <>
        点击页面右上的 <InlineTag>新建 API Key</InlineTag>；如果没找到，去左边的导航树找{" "}
        <InlineTag>API Keys</InlineTag>，打开后再新建。
      </>
    ),
  },
  {
    icon: KeyRound,
    title: "填写名称并确定",
    desc: (
      <>
        在弹出的对话框里，<InlineTag>API key 名称</InlineTag> 中随便填点什么，点击{" "}
        <InlineTag>确定</InlineTag>。
      </>
    ),
  },
  {
    icon: Copy,
    title: "复制 Key",
    desc: (
      <>
        看到 <InlineTag>API Key 已成功创建</InlineTag> 后，点击 <InlineTag>复制</InlineTag>。
      </>
    ),
  },
  {
    icon: ShieldCheck,
    title: "粘贴到栖页",
    desc: "回到这里把 Key 粘贴到输入框就可以了。Key 只保存在本机，不会上传。",
  },
];

/** 说明面板：讲清 MiMo API Key 的获取步骤，底部是「去获取」大按钮。 */
export function MimoGuideDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onOpenChange(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    return registerBackInterceptor(() => {
      onOpenChange(false);
      return true;
    });
  }, [open, onOpenChange]);

  const openKeysPage = async (url = MIMO_KEYS_URL) => {
    if (opening) return;
    setOpening(true);
    try {
      const ok = await openExternalUrl(url);
      if (ok) return;
      try {
        await copyText(url);
        toast.error("无法自动打开浏览器", "链接已复制，请粘贴到浏览器地址栏打开");
      } catch {
        toast.error("无法打开浏览器", url);
      }
    } finally {
      setOpening(false);
    }
  };

  if (!open) return null;

  // 用独立的高层级浮层：从底部面板（z-70）里打开也能稳定盖在最上面
  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-end justify-center md:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="mimo-guide-title"
    >
      <div
        className="absolute inset-0 bg-[rgba(20,16,10,0.48)]"
        onClick={() => onOpenChange(false)}
        aria-hidden
      />
      <div
        className="relative z-10 flex w-[min(94vw,470px)] flex-col overflow-hidden rounded-t-[26px] border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-[var(--ux-shadow-float)] md:rounded-[26px]"
        style={{ maxHeight: "88dvh" }}
      >
        <div className="relative shrink-0 overflow-hidden border-b border-[var(--ux-line)] bg-[var(--ux-accent-soft)] px-5 pb-4 pt-5 md:px-6 md:pt-6">
          <div
            aria-hidden
            className="pointer-events-none absolute -right-10 -top-12 h-36 w-36 rounded-full bg-[rgb(var(--ux-accent-rgb)_/_0.16)] blur-2xl"
          />
          <div className="relative flex items-start gap-3 pr-9">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[16px] bg-[var(--ux-grad)] text-[var(--ux-on-accent)] shadow-[0_10px_22px_-12px_rgb(var(--ux-accent-rgb)_/_0.9)]">
              <Sparkles className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <h2
                id="mimo-guide-title"
                className="text-[17px] font-semibold leading-snug tracking-tight text-[var(--ux-ink)]"
              >
                开通 MiMo 在线朗读
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                按下面 6 步获取 API Key，大约 1 分钟就能开始朗读。
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={() => onOpenChange(false)}
            className="absolute right-3 top-3 z-10 grid h-8 w-8 place-items-center rounded-full bg-[var(--ux-surface)] text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 md:px-6">
          <ol className="flex flex-col">
            {STEPS.map((step, i) => {
              const Icon = step.icon;
              const last = i === STEPS.length - 1;
              return (
                <li key={step.title} className={`relative flex gap-3 ${last ? "" : "pb-2.5"}`}>
                  {!last && (
                    <span
                      aria-hidden
                      className="absolute left-[15px] top-9 h-[calc(100%-28px)] w-px bg-[var(--ux-line-2)]"
                    />
                  )}
                  <span className="relative z-[1] grid h-8 w-8 shrink-0 place-items-center rounded-full border border-[var(--ux-line)] bg-[var(--ux-surface)] text-[var(--ux-accent)] shadow-[var(--ux-shadow)]">
                    <Icon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 py-2.5">
                    <div className="flex items-baseline gap-2">
                      <span className="shrink-0 text-[10px] font-semibold tabular-nums tracking-wide text-[var(--ux-accent)]">
                        {String(i + 1).padStart(2, "0")}
                      </span>
                      <p className="min-w-0 text-[13.5px] font-semibold leading-snug text-[var(--ux-ink)]">
                        {step.title}
                      </p>
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-[var(--ux-ink-2)]">{step.desc}</p>
                    {i === 0 && (
                      <button
                        type="button"
                        onClick={() => void openKeysPage()}
                        className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-[var(--ux-line)] bg-[var(--ux-surface)] px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--ux-accent)] transition-colors hover:border-[var(--ux-accent)]/60"
                      >
                        <Globe className="h-3 w-3 shrink-0" />
                        <span className="truncate">mimo.mi.com/platform/console/api-keys</span>
                        <ExternalLink className="h-3 w-3 shrink-0" />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>

        <div className="shrink-0 border-t border-[var(--ux-line)] bg-[var(--ux-surface)] px-4 pb-[max(16px,env(safe-area-inset-bottom))] pt-3.5 md:px-6">
          <button
            type="button"
            disabled={opening}
            onClick={() => void openKeysPage()}
            className="flex h-12 w-full items-center justify-center gap-2 rounded-[16px] bg-[var(--ux-grad)] text-[15px] font-semibold text-[var(--ux-on-accent)] shadow-[0_12px_26px_-14px_rgb(var(--ux-accent-rgb)_/_0.95)] transition-transform active:scale-[0.98] disabled:opacity-70"
          >
            <ExternalLink className="h-[18px] w-[18px]" />
            去获取
          </button>
          <p className="mt-2 text-center text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
            将在系统浏览器中打开 Xiaomi MiMo 开放平台
          </p>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * MiMo API Key 输入框：密码显示切换眼睛按钮，左侧是获取步骤的说明按钮。
 * 两个按钮的高度与输入框对齐，整个控件在各处设置面板里复用。
 */
export function MimoKeyField({
  value,
  onChange,
  onBlur,
  placeholder = "粘贴 MiMo API Key",
}: {
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  placeholder?: string;
}) {
  const [show, setShow] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);

  return (
    <>
      <div className="flex items-center gap-2">
        <input
          type={show ? "text" : "password"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          placeholder={placeholder}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          className="h-11 min-w-0 flex-1 rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] px-3.5 text-sm text-[var(--ux-ink)] outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
        />
        <button
          type="button"
          aria-label="如何获取 API Key"
          title="如何获取 API Key"
          aria-haspopup="dialog"
          onClick={() => setGuideOpen(true)}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-[14px] bg-[var(--ux-surface-2)] text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-accent)] active:scale-95"
        >
          <CircleHelp className="h-[18px] w-[18px]" />
        </button>
        <button
          type="button"
          aria-label={show ? "隐藏 API Key" : "显示 API Key"}
          title={show ? "隐藏 API Key" : "显示 API Key"}
          onClick={() => setShow((v) => !v)}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-[14px] bg-[var(--ux-surface-2)] text-[var(--ux-ink-2)] transition-colors hover:text-[var(--ux-ink)] active:scale-95"
        >
          {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
      <MimoGuideDialog open={guideOpen} onOpenChange={setGuideOpen} />
    </>
  );
}

/**
 * 未配置 Key 时点击 MiMo 卡片弹出的配置面板：
 * 粘贴 Key 保存后自动切换到 MiMo 在线朗读。
 */
export function MimoSetupSheet({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const settings = useAppStore((s) => s.settings);
  const persistSettings = useAppStore((s) => s.persistSettings);
  const [key, setKey] = useState("");
  const [style, setStyle] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setKey(settings.ttsMimoKey ?? "");
    setStyle(settings.ttsStyle ?? "");
    setSaving(false);
    // 只在打开时取一次当前配置，避免输入过程中被外部状态覆盖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const canSave = key.trim().length > 0;

  const save = async () => {
    if (!canSave || saving) return;
    setSaving(true);
    try {
      await persistSettings({
        ttsMimoKey: key.trim(),
        ttsStyle: style.trim(),
        // 填好 Key 后直接启用 MiMo 在线，省去再点一次
        ttsProvider: "mimo",
        ttsVoice: settings.ttsVoices?.mimo || "mimo_default",
      });
      toast.success("MiMo 在线已启用", "已切换到 MiMo 在线朗读");
      onClose();
    } catch (e) {
      toast.error("保存失败", cleanError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      title="配置 MiMo 在线"
      description="粘贴 API Key 并保存，即可使用 MiMo 在线朗读。"
      footer={
        <div className="flex w-full gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="h-11 flex-1 rounded-full border border-[var(--ux-line-2)] text-sm font-medium text-[var(--ux-ink)] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canSave || saving}
            onClick={() => void save()}
            className="h-11 flex-[1.4] rounded-full bg-[var(--ux-accent)] text-sm font-semibold text-[var(--ux-on-accent)] disabled:opacity-40"
          >
            {saving ? "保存中…" : "保存并使用"}
          </button>
        </div>
      }
    >
      <div className="pb-2">
        <div className="rounded-[18px] border border-[var(--ux-line)] bg-[var(--ux-surface)] p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--ux-ink-2)]">MiMo API Key</span>
            <span className="rounded-full bg-[var(--ux-accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--ux-accent)]">
              仅保存在本机
            </span>
          </div>
          <MimoKeyField value={key} onChange={setKey} />
          <p className="mt-2.5 flex items-start gap-1.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
            <CircleHelp className="mt-px h-3.5 w-3.5 shrink-0 text-[var(--ux-accent)]" />
            还没有 Key？点击输入框右侧的「?」查看获取步骤，底部一键打开 MiMo 开放平台。
          </p>
        </div>
        <label className="mt-4 block">
          <span className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]">
            朗读风格（可选）
          </span>
          <textarea
            rows={2}
            value={style}
            onChange={(e) => setStyle(e.target.value)}
            placeholder="例如：语气轻松，像在讲故事"
            className="w-full resize-none rounded-[14px] border border-[var(--ux-line)] bg-[var(--ux-surface-2)] p-3 text-sm leading-relaxed text-[var(--ux-ink)] outline-none placeholder:text-[var(--ux-ink-3)] focus:border-[var(--ux-accent)]"
          />
        </label>
      </div>
    </Sheet>
  );
}
