import { useEffect, useMemo, useState } from "react";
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

function shortMessage(messages: string[]) {
  const last = messages.length ? messages[messages.length - 1] : "";
  const compact = last.replace(/\s+/g, " ").trim();
  return compact.length > 100 ? compact.slice(0, 100) + "…" : compact;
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
  const inputItems = useMemo(
    () => uiItems.filter((item) => item.type === "text" || item.type === "password"),
    [uiItems],
  );
  const buttonItems = useMemo(
    () => uiItems.filter((item) => item.type === "button" && Boolean(item.action)),
    [uiItems],
  );
  const hasAccountLogin = Boolean(loginConfig?.script?.trim() && (inputItems.length > 0 || buttonItems.length > 0));
  const guangyu = isGuangyuSource(record?.raw);
  const savedLoginUrl = rule?.loginUrl || loginConfig?.webUrl || (guangyu && !hasAccountLogin ? "https://v1.qingtian618.com/user" : "");
  const [url, setUrl] = useState(savedLoginUrl);
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [running, setRunning] = useState<string | null>(null);
  const [messages, setMessages] = useState<string[]>([]);

  useEffect(() => {
    if (open) {
      setUrl(savedLoginUrl);
      setBusy(false);
      setClearing(false);
      setRunning(null);
      setMessages([]);
      setValues({});
    }
    // 只在打开时同步一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 打开时读取已保存的登录信息，预填账号密码等输入项
  const recordId = record?.id;
  const inputNames = useMemo(() => inputItems.map((item) => item.name), [inputItems]);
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
    if (!(target.startsWith("http://") || target.startsWith("https://"))) {
      toast.error("登录地址无效", "请填写以 http:// 或 https:// 开头的网页登录地址");
      return;
    }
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
    if (!record) return;
    setClearing(true);
    try {
      const next = await api.clearSourceCookies(record.id);
      onUpdated(next);
      toast.info("已清除登录状态与验证 Cookie");
    } catch (e) {
      toast.error("清除失败", cleanError(e));
    } finally {
      setClearing(false);
    }
  };

  const working = busy || Boolean(running);

  return (
    <Dialog open={open} onOpenChange={(v) => !working && onOpenChange(v)}>
      <DialogContent className="max-h-[88dvh] w-[min(94vw,520px)] overflow-x-hidden overflow-y-auto p-0 [overflow-wrap:anywhere]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <LogIn className="h-4.5 w-4.5 text-[var(--ux-accent)]" />
            {hasAccountLogin ? "账号登录" : guangyu ? "光遇用户后台" : "书源登录"}
          </DialogTitle>
          <DialogDescription>
            {hasAccountLogin
              ? "登录脚本取自书源，在应用沙箱内运行；仅在点击下方按钮时执行，匿名阅读不受影响。"
              : guangyu ? "在应用内登录或管理账号，登录后可继续通过该源阅读。" : "通过内置网页登录，保存的登录状态仅用于该书源匹配的站点请求。"}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-6 pb-6 pt-2">
          {hasAccountLogin && (
            <div className="space-y-3">
              {inputItems.map((item) => (
                <div key={item.name}>
                  <label className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]">
                    {item.name}
                  </label>
                  <Input
                    type={item.type === "password" ? "password" : "text"}
                    value={values[item.name] ?? ""}
                    onChange={(e) => setValues((prev) => ({ ...prev, [item.name]: e.target.value }))}
                    placeholder={`请输入${item.name}`}
                    disabled={working}
                    autoComplete={item.type === "password" ? "current-password" : "off"}
                    className="h-10 rounded-xl"
                  />
                </div>
              ))}

              {buttonItems.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {buttonItems.map((item) => {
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
            </div>
          )}

          <div>
            {hasAccountLogin && (
              <p className="mb-2 text-xs font-medium text-[var(--ux-ink-2)]">网页登录 / Cookie</p>
            )}
            <label className="mb-1.5 block text-xs font-medium text-[var(--ux-ink-2)]">
              网页登录地址
            </label>
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/login"
              disabled={busy}
              className="h-10 rounded-xl"
            />
            <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
              {guangyu && !hasAccountLogin ? "默认使用书源内的第一条线路，可修改为其他可信线路。" : rule?.loginUrl || loginConfig?.webUrl
                ? "已从书源 loginUrl 自动带入，可修改。"
                : "该书源没有提供网页登录地址，请手动填写站点登录页地址。"}
            </p>
          </div>

          <div className="rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-3.5 text-xs leading-relaxed text-[var(--ux-ink-2)]">
            {isAndroid() ? (
              <>
                点击后将临时打开登录页：请在页面里完成登录，然后
                点页面底部
                <b className="text-[var(--ux-ink)]">「获取登录状态」</b>
                （或按系统返回键）回到 BooBox，登录状态会自动保存。页面右下角可调整缩放。
              </>
            ) : (
              <>
                点击后会弹出一个独立的登录窗口：请在窗口里完成登录，然后
                <b className="text-[var(--ux-ink)]">直接关闭该窗口</b>
                ，登录状态会自动保存。可用窗口内右下角的缩放按钮或 Ctrl+滚轮调整大小。
              </>
            )}
          </div>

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

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {cookies.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void clearLogin()}
                disabled={working || clearing}
                className="mr-auto text-[var(--ux-danger)]"
              >
                {clearing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                清除登录状态
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={working}>
              关闭
            </Button>
            <Button size="sm" onClick={() => void startLogin()} disabled={working || !record || !url.trim()}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogIn className="h-3.5 w-3.5" />}
              {busy ? "等待登录完成…" : guangyu && !hasAccountLogin ? "打开用户后台" : "打开登录页"}
            </Button>
          </div>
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
  );
}
