import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { Loader2, LogIn, ShieldCheck, Trash2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { registerBackInterceptor } from "@/lib/backNavigation";
import { cleanError } from "@/lib/utils";
import { toast } from "@/store/toast";
import type { LoginUiItem, SourceRecord } from "@/lib/types";

function isAndroid() {
  return typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
}

/** 光遇用脚本描述后台入口，只识别已知站点，不运行导入的代码。 */
export function isGuangyuSource(raw: unknown) {
  if (!raw || typeof raw !== "object") return false;
  const { bookSourceUrl, jsLib } = raw as Record<string, unknown>;
  return bookSourceUrl === "光遇聚合" && typeof jsLib === "string" &&
    jsLib.includes("https://v1.qingtian618.com");
}

/** 去掉按钮名前的表情前缀，用于提示文案。 */
function plainLabel(name: string) {
  const text = name.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  return text || name;
}

const GUANGYU_DEFAULT_LINE = "https://v1.qingtian618.com";

/** 从书源源变量 JSON 里取光遇源当前的线路地址（BaseUrl() 同一份数据）。 */
function guangyuLine(variableRaw: string) {
  try {
    const parsed = JSON.parse(variableRaw);
    const line = parsed?.["线路"];
    if (typeof line === "string" && /^https?:\/\//i.test(line.trim())) {
      return line.trim().replace(/\/+$/, "");
    }
  } catch { /* 忽略损坏的变量 */ }
  return "";
}

/** 光遇站点登录页：账号登录用 /login，用户后台用 /user。 */
function guangyuWebUrl(line: string, account: boolean) {
  const base = (line || GUANGYU_DEFAULT_LINE).replace(/\/+$/, "");
  return `${base}${account ? "/login" : "/user"}`;
}

function shortMessage(messages: string[]) {
  const last = messages.length ? messages[messages.length - 1] : "";
  const compact = last.replace(/\s+/g, " ").trim();
  return compact.length > 100 ? compact.slice(0, 100) + "…" : compact;
}

type HtmlDialogPayload = { id: string; title: string; html: string };

/** 书源脚本用 `java.startBrowserAwait(data:text/html...)` 打开的设置页：右上角 √ 应用并回传 DOM。 */
function SourceHtmlDialog({
  payload,
  onConfirm,
  onCancel,
}: {
  payload: HtmlDialogPayload;
  onConfirm: (html: string) => void;
  onCancel: () => void;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  // Android 返回键 / 返回手势：先关掉这个页面，回到登录面板，而不是把登录面板一起关掉。
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  useEffect(() => registerBackInterceptor(() => {
    cancelRef.current();
    return true;
  }), []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      cancelRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const srcDoc = useMemo(() => {
    const bridge = `<script>(function(){window.addEventListener('message',function(e){var d=e.data||{};if(d&&d.type==='bb-html-read'){var html='<!DOCTYPE html>\\n'+(document.documentElement?document.documentElement.outerHTML:'');try{parent.postMessage({type:'bb-html-reply',id:d.id,html:html},'*');}catch(err){}}});})();</script>`;
    return /<\/body>/i.test(payload.html)
      ? payload.html.replace(/<\/body>/i, `${bridge}</body>`)
      : payload.html + bridge;
  }, [payload.html]);

  const readAndConfirm = () => {
    const frame = frameRef.current;
    if (!frame?.contentWindow || busy || !ready) return;
    setBusy(true);
    const id = `bb-${Date.now()}`;
    let settled = false;
    const cleanup = (handler: (event: MessageEvent) => void) => {
      window.removeEventListener("message", handler);
      window.clearTimeout(timer);
    };
    const handler = (event: MessageEvent) => {
      const data = event.data as { type?: string; id?: string; html?: unknown } | null;
      if (!data || data.type !== "bb-html-reply" || data.id !== id) return;
      if (settled) return;
      settled = true;
      cleanup(handler);
      onConfirm(typeof data.html === "string" ? data.html : "");
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup(handler);
      setBusy(false);
      toast.error("页面操作失败", "读取页面内容超时，请重试");
    }, 5000);
    window.addEventListener("message", handler);
    frame.contentWindow.postMessage({ type: "bb-html-read", id }, "*");
  };

  // Radix 模态弹窗打开时会把 body 设成 pointer-events:none，portal 挂在 body 下会连带失效，
  // 这里显式恢复指针事件，否则按钮点不动、iframe 也滚不动。顶部再让出 Android 状态栏高度。
  return createPortal(
    <div
      className="pointer-events-auto fixed inset-0 z-[100] flex flex-col bg-[var(--ux-surface)]"
      style={{
        pointerEvents: "auto",
        paddingTop: "var(--android-status-bar, 0px)",
        paddingBottom: "env(safe-area-inset-bottom, 0px)",
      }}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--ux-line)] px-3 py-2">
        <span className="min-w-0 flex-1 truncate pl-1 text-sm font-medium text-[var(--ux-ink)]">
          {payload.title || "书源页面"}
        </span>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full border border-[var(--ux-line)] px-3 text-[13px] font-medium text-[var(--ux-ink-2)] disabled:opacity-50"
        >
          ✕ 返回
        </button>
        <button
          type="button"
          onClick={readAndConfirm}
          disabled={busy || !ready}
          className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full bg-[var(--ux-accent)] px-3.5 text-[13px] font-semibold text-[var(--ux-on-accent)] disabled:opacity-60"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "✓"} 应用设置
        </button>
      </div>
      <p className="shrink-0 bg-[var(--ux-surface-2)] px-4 py-1.5 text-[11px] leading-snug text-[var(--ux-ink-3)]">
        在下方页面完成设置后，点右上角「✓ 应用设置」保存并生效；点「✕ 返回」放弃本次修改。页面内可上下滑动。
      </p>
      <iframe
        ref={frameRef}
        title={payload.title || "书源页面"}
        srcDoc={srcDoc}
        sandbox="allow-scripts allow-forms allow-modals"
        onLoad={() => setReady(true)}
        className="min-h-0 w-full flex-1 touch-auto overscroll-contain border-0 bg-white"
      />
    </div>,
    document.body,
  );
}

export function LoginDialog({
  open,
  record,
  onOpenChange,
  onUpdated,
}: {
  open: boolean;
  record?: SourceRecord | null;
  onOpenChange: (open: boolean) => void;
  /** `event.value === "true"` 表示登录脚本或网页登录成功（供阅读页决定是否重新加载章节） */
  onUpdated: (next: SourceRecord, event?: { action: string; value: string }) => void;
}) {
  const rule = record?.rule;
  const loginConfig = rule?.login;
  const uiItems = useMemo<LoginUiItem[]>(() => loginConfig?.ui ?? [], [loginConfig]);
  // 标记「备用设置方案」之后是给旧客户端准备的冗余入口（发现页来源/搜索来源等），
  // 主设置页已由书源提供的 HTML 设置界面负责，避免把源变量当成登录凭据展示。
  const visibleUiItems = useMemo(() => {
    const cut = uiItems.findIndex(
      (item) => item.type === "button" && (/备用设置方案/.test(item.name) || /^=+.*=+$/.test(item.name.trim())),
    );
    return cut >= 0 ? uiItems.slice(0, cut) : uiItems;
  }, [uiItems]);
  const inputItems = useMemo(
    () => visibleUiItems.filter((item) => item.type === "text" || item.type === "password"),
    [visibleUiItems],
  );
  const buttonItems = useMemo(
    () => visibleUiItems.filter((item) => item.type === "button" && Boolean(item.action)),
    [visibleUiItems],
  );
  // 主登录动作（如「登录账号」）直接放在密码下方，其余功能按钮留作次要入口。
  const primaryLogin = useMemo(() => {
    if (buttonItems.length === 0) return null;
    const label = (item: LoginUiItem) => plainLabel(item.name);
    const exact = buttonItems.find((item) =>
      /^(登录账号|登录帐号|登录|立即登录|账号登录|登录账户)$/.test(label(item)),
    );
    if (exact) return exact;
    return (
      buttonItems.find(
        (item) => /登录/.test(label(item)) && !/退出|注册|登出|切换|扫码|重新|跳转|网页/.test(label(item)),
      ) ?? null
    );
  }, [buttonItems]);
  const otherButtons = useMemo(
    () => buttonItems.filter((item) => item !== primaryLogin),
    [buttonItems, primaryLogin],
  );
  // 退出登录脚本由登录态主按钮「清除登录状态」统一处理，不在次要按钮里重复出现。
  const logoutButton = useMemo(
    () => buttonItems.find((item) => /^(退出登录|退出登陆|退出|登出)$/.test(plainLabel(item.name))) ?? null,
    [buttonItems],
  );
  const secondaryButtons = useMemo(
    () => otherButtons.filter((item) => item !== logoutButton),
    [otherButtons, logoutButton],
  );
  const hasAccountLogin = Boolean(loginConfig?.script?.trim() && (inputItems.length > 0 || buttonItems.length > 0));
  const guangyu = isGuangyuSource(record?.raw);
  const [url, setUrl] = useState("");
  const [line, setLine] = useState("");
  // 只有没有账号登录界面的书源（如番茄）才把网页登录当主入口；
  // 有 loginUi 的书源（如光遇）主按钮执行书源登录脚本，直接用上面填的账号密码登录，
  // 不再跳到站点网页里重新输一遍用户名密码。
  const webPrimary = !hasAccountLogin;
  const savedLoginUrl = guangyu
    ? line
      ? guangyuWebUrl(line, hasAccountLogin)
      : rule?.loginUrl || loginConfig?.webUrl || guangyuWebUrl("", hasAccountLogin)
    : rule?.loginUrl || loginConfig?.webUrl || "";
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [loggedIn, setLoggedIn] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [running, setRunning] = useState<string | null>(null);
  const [messages, setMessages] = useState<string[]>([]);
  const [htmlDialog, setHtmlDialog] = useState<HtmlDialogPayload | null>(null);

  const draftKey = record?.id ? `boobox.sourceLogin.${record.id}` : "";
  const saveDraft = (nextValues: Record<string, string>, nextUrl: string) => {
    if (!draftKey) return;
    try {
      localStorage.setItem(draftKey, JSON.stringify({ values: nextValues, url: nextUrl }));
    } catch { /* 存储不可用时静默降级 */ }
  };

  useEffect(() => {
    if (open) {
      let draft: { values?: Record<string, string>; url?: string } = {};
      if (draftKey) {
        try {
          const raw = localStorage.getItem(draftKey);
          if (raw) draft = JSON.parse(raw);
        } catch { /* 忽略损坏草稿 */ }
      }
      setUrl(typeof draft.url === "string" && draft.url.trim() ? draft.url : savedLoginUrl);
      setBusy(false);
      setClearing(false);
      setRunning(null);
      setMessages([]);
      setValues(draft.values && typeof draft.values === "object" ? draft.values : {});
    }
    // 只在打开时同步一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 光遇书源的登录页由脚本按 BaseUrl() 拼出，地址来自源变量「线路」；打开面板时读出来作为登录页默认地址。
  useEffect(() => {
    if (!open || !guangyu || !record?.id) return;
    let alive = true;
    let hasDraftUrl = false;
    try {
      const raw = draftKey ? localStorage.getItem(draftKey) : null;
      const draft = raw ? JSON.parse(raw) : null;
      hasDraftUrl = typeof draft?.url === "string" && draft.url.trim().length > 0;
    } catch { /* 忽略损坏草稿 */ }
    void api.sourceVariable(record.id).then((raw) => {
      if (!alive) return;
      const nextLine = guangyuLine(raw || "");
      setLine(nextLine);
      if (!hasDraftUrl && nextLine) setUrl(guangyuWebUrl(nextLine, hasAccountLogin));
    }).catch(() => {});
    return () => { alive = false; };
  }, [open, guangyu, record?.id, draftKey, hasAccountLogin]);

  // 记住登录面板是否打开：Android 网页登录会临时导航离开应用，返回后自动恢复面板和表单。
  useEffect(() => {
    if (!record?.id) return;
    try {
      const key = `boobox.loginOpen.${record.id}`;
      if (open) localStorage.setItem(key, "1");
      else localStorage.removeItem(key);
    } catch { /* 存储不可用时忽略 */ }
  }, [open, record?.id]);

  // 书源脚本请求的本地 HTML 设置页
  useEffect(() => {
    if (!open || !record?.id) return;
    let off: (() => void) | undefined;
    void listen<HtmlDialogPayload>("source-html-dialog", (event) => {
      setHtmlDialog(event.payload);
    }).then((unlisten) => { off = unlisten; });
    return () => { off?.(); };
  }, [open, record?.id]);

  const finishHtmlDialog = async (html: string | null) => {
    const current = htmlDialog;
    if (!current) return;
    setHtmlDialog(null);
    try {
      await api.sourceHtmlDialogResult(current.id, html);
    } catch (e) {
      if (html !== null) toast.error("页面操作失败", cleanError(e));
    }
  };

  // 打开时读取已保存的登录信息，预填账号密码等输入项
  const recordId = record?.id;
  const inputNames = useMemo(() => inputItems.map((item) => item.name), [inputItems]);
  useEffect(() => {
    if (!open || !recordId) return;
    let alive = true;
    void api.sourceLoginState(recordId)
      .then((value) => { if (alive) setLoggedIn(Boolean(value)); })
      .catch(() => {});
    return () => { alive = false; };
  }, [open, recordId, record?.updatedAt]);
  useEffect(() => {
    if (!open || !recordId || inputNames.length === 0) return;
    let alive = true;
    void api.sourceLoginInfo(recordId).then((info) => {
      if (!alive) return;
      const next: Record<string, string> = {};
      for (const name of inputNames) {
        const value = info?.[name];
        if (typeof value === "string" || typeof value === "number") next[name] = String(value);
      }
      if (Object.keys(next).length) setValues((prev) => ({ ...next, ...prev }));
    }).catch(() => {});
    return () => { alive = false; };
  }, [open, recordId, inputNames]);

  // 登录脚本执行期间的 toast/longToast 进度消息（事件实时推送）
  useEffect(() => {
    if (!open || !recordId) return;
    let unlisten: (() => void) | undefined;
    void listen<{ sourceId: string; message: string }>("source-login-message", (event) => {
      if (event.payload.sourceId !== recordId) return;
      const message = event.payload.message;
      if (!message.trim()) return;
      setMessages((prev) => (prev.includes(message) ? prev : [...prev, message].slice(-8)));
    }).then((off) => { unlisten = off; });
    return () => { unlisten?.(); };
  }, [open, recordId]);

  const runAction = async (item: LoginUiItem) => {
    if (!record || !item.action || running) return;
    setRunning(item.action);
    setMessages([]);
    try {
      const result = await api.runSourceLoginAction(record.id, item.action, values);
      const collected = result.messages ?? [];
      if (collected.length) setMessages(collected.slice(-8));
      const tail = shortMessage(collected);
      const label = plainLabel(item.name);
      if (result.value === "false") {
        toast.error(`${label}失败`, tail || "登录脚本返回 false");
      } else if (result.value === "true") {
        toast.success(`${label}完成`, tail || undefined);
      } else if (tail) {
        toast.info(label, tail);
      }
      const next = await api.getSource(record.id);
      onUpdated(next, { action: item.action ?? "", value: result.value });
      try {
        setLoggedIn(Boolean(await api.sourceLoginState(record.id)));
      } catch { /* 状态读取失败时保持当前界面 */ }
    } catch (e) {
      toast.error("登录操作失败", cleanError(e));
    } finally {
      setRunning(null);
    }
  };

  const cookies = rule?.cookies ?? [];
  const loginCookies = cookies.filter((c) => c.origin === "login");
  const cfCookies = cookies.filter((c) => c.origin === "cloudflare");

  const startLogin = async () => {
    const target = url.trim();
    if (!record) return;
    if (!target) return;
    setBusy(true);
    try {
      const next = await api.startSourceLogin(record.id, target);
      const saved = (next.rule.cookies ?? []).filter((c) => c.origin === "login");
      onUpdated(next, saved.length > 0 ? { action: "web-login", value: "true" } : undefined);
      if (saved.length > 0) toast.success("已保存网页登录状态");
      else toast.info("已关闭网页", "未检测到可保存的登录状态");
      onOpenChange(false);
    } catch (e) {
      toast.error("登录未完成", cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  const clearLogin = async () => {
    if (!record || clearing) return;
    setClearing(true);
    try {
      if (logoutButton?.action) {
        const result = await api.runSourceLoginAction(record.id, logoutButton.action, {});
        if (result.value === "false") {
          toast.error("清除登录状态失败", shortMessage(result.messages ?? []) || "退出登录脚本返回 false");
        }
      }
      const next = await api.clearSourceCookies(record.id);
      onUpdated(next);
      const still = await api.sourceLoginState(record.id).catch(() => false);
      setLoggedIn(Boolean(still));
      if (!still) {
        setMessages([]);
        toast.info("已清除登录状态");
      }
    } catch (e) {
      toast.error("清除失败", cleanError(e));
    } finally {
      setClearing(false);
    }
  };

  const working = busy || Boolean(running);

  return (
    <>
    <Dialog open={open} modal={!htmlDialog} onOpenChange={(v) => !working && !htmlDialog && onOpenChange(v)}>
      <DialogContent className="max-h-[88dvh] w-[min(94vw,520px)] overflow-x-hidden overflow-y-auto p-0 [overflow-wrap:anywhere]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <LogIn className="h-4.5 w-4.5 text-[var(--ux-accent)]" />
            {hasAccountLogin ? "账号登录" : guangyu ? "光遇用户后台" : "书源登录"}
          </DialogTitle>
          <DialogDescription>
            {hasAccountLogin
              ? loggedIn
                ? "已保存登录状态，账号与密码已隐藏。需要切换账号时先清除登录状态。"
                : "登录脚本取自书源，在应用沙箱内运行；填写账号密码后点登录，仅执行这一次，匿名阅读不受影响。"
              : guangyu ? "在应用内登录或管理账号，登录后可继续通过该源阅读。" : "通过内置网页登录，保存的登录状态仅用于该书源匹配的站点请求。"}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-6 pb-6 pt-2">
          {loggedIn ? (
            <div className="space-y-3">
              <p className="rounded-xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] px-3.5 py-3 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                已保存登录状态，账号与密码已隐藏。需要切换账号时先清除登录状态。
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={working || clearing}
                onClick={() => void clearLogin()}
                className="h-10 w-full justify-center rounded-xl text-sm font-semibold text-[var(--ux-danger)]"
              >
                {clearing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                清除登录状态
              </Button>
              {secondaryButtons.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {secondaryButtons.map((item) => {
                    const isRunning = running === item.action;
                    return (
                      <Button
                        key={item.name}
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={working}
                        onClick={() => void runAction(item)}
                        className="min-w-[calc(50%-0.25rem)] flex-1 justify-center"
                      >
                        {isRunning && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        {item.name}
                      </Button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="space-y-3">
                {inputItems.map((item) => (
                  <div key={item.name}>
                    <label className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]">
                      {item.name}
                    </label>
                    <Input
                      type={item.type === "password" ? "password" : "text"}
                      value={values[item.name] ?? ""}
                      onChange={(e) => {
                        const next = { ...values, [item.name]: e.target.value };
                        setValues(next);
                        saveDraft(next, url);
                      }}
                      placeholder={`请输入${item.name}`}
                      disabled={working}
                      autoComplete={item.type === "password" ? "current-password" : "off"}
                      className="h-10 rounded-xl"
                    />
                  </div>
                ))}

                {hasAccountLogin ? (
                  primaryLogin && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={working}
                      onClick={() => void runAction(primaryLogin)}
                      className="h-10 w-full justify-center rounded-xl text-sm font-semibold"
                    >
                      {running === primaryLogin.action && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      {plainLabel(primaryLogin.name)}
                    </Button>
                  )
                ) : (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      disabled={working || !record || !url.trim()}
                      onClick={() => void startLogin()}
                      className="h-10 w-full justify-center rounded-xl text-sm font-semibold"
                    >
                      {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogIn className="h-3.5 w-3.5" />}
                      {busy ? "等待登录完成…" : guangyu ? "打开用户后台" : "打开登录页"}
                    </Button>
                    <p className="text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                      点击后在应用内打开站点登录页，在网页里完成登录；回到 BooBox 时自动保存登录 Cookie。匿名阅读不受影响。
                    </p>
                  </>
                )}

                {secondaryButtons.length > 0 && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {secondaryButtons.map((item) => {
                      const isRunning = running === item.action;
                      return (
                        <Button
                          key={item.name}
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={working}
                          onClick={() => void runAction(item)}
                          className="min-w-[calc(50%-0.25rem)] flex-1 justify-center"
                        >
                          {isRunning && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                          {item.name}
                        </Button>
                      );
                    })}
                  </div>
                )}
              </div>

              {webPrimary && (
                <>
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]">
                      登录页地址
                    </label>
                    <Input
                      value={url}
                      onChange={(e) => {
                        setUrl(e.target.value);
                        saveDraft(values, e.target.value);
                      }}
                      placeholder="登录网址或相对路径，如 /login"
                      disabled={busy}
                      className="h-10 rounded-xl"
                    />
                    <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
                      {guangyu
                        ? line
                          ? `使用当前线路 ${line} 的登录页，可手动改为其他线路。`
                          : "默认使用书源内的第一条线路，可手动改为其他线路。"
                        : rule?.loginUrl || loginConfig?.webUrl
                          ? "已从书源 loginUrl 自动带入，可修改。"
                          : "该书源没有提供网页登录地址，请手动填写站点登录页地址。"}
                    </p>
                  </div>

                  <div className="rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-3.5 text-xs leading-relaxed text-[var(--ux-ink-2)]">
                    {isAndroid() ? (
                      <>
                        打开登录页后：在页面里完成登录，然后
                        点页面底部
                        <b className="text-[var(--ux-ink)]">「获取登录状态」</b>
                        （或按系统返回键）回到 BooBox，登录状态会自动保存。页面右下角可调整缩放。
                      </>
                    ) : (
                      <>
                        打开登录页后会弹出一个独立的登录窗口：请在窗口里完成登录，然后
                        <b className="text-[var(--ux-ink)]">直接关闭该窗口</b>
                        ，登录状态会自动保存。可用窗口内右下角的缩放按钮或 Ctrl+滚轮调整大小。
                      </>
                    )}
                  </div>
                </>
              )}
            </>
          )}

          {messages.length > 0 && (
            <div className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] px-3 py-2 text-[11.5px] leading-relaxed text-[var(--ux-ink-2)]">
              {messages.join("\n")}
            </div>
          )}
          {running && (
            <p className="text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
              正在执行登录脚本… 若弹出网页窗口，请在窗口中完成操作后关闭窗口。
            </p>
          )}

          {cookies.length > 0 && (
            <div className="rounded-xl border border-[var(--ux-line)] px-3.5 py-2.5 text-[11.5px] text-[var(--ux-ink-2)]">
              已保存：
              {loginCookies.length > 0 && <span> 登录态 {loginCookies.length} 个 Cookie</span>}
              {loginCookies.length > 0 && cfCookies.length > 0 && <span> · </span>}
              {cfCookies.length > 0 && (
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck className="h-3 w-3 text-[var(--ux-mint)]" />
                  Cloudflare 放行 {cfCookies.length} 个
                </span>
              )}
            </div>
          )}

          {busy && (
            <p className="text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
              {isAndroid()
                ? "正在打开登录页… 完成登录后点页面底部「获取登录状态」回到应用。"
                : "登录窗口已打开：完成登录后关闭该窗口，这里会自动保存并关闭本提示。"}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
    {htmlDialog && (
      <SourceHtmlDialog
        payload={htmlDialog}
        onConfirm={(html) => void finishHtmlDialog(html)}
        onCancel={() => void finishHtmlDialog(null)}
      />
    )}
    </>
  );
}
