import { useEffect, useState } from "react";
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
import type { SourceRecord } from "@/lib/types";

function isAndroid() {
  return typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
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
  onUpdated: (next: SourceRecord) => void;
}) {
  const rule = record?.rule;
  const savedLoginUrl = rule?.loginUrl ?? "";
  const [url, setUrl] = useState(savedLoginUrl);
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    if (open) {
      setUrl(record?.rule?.loginUrl ?? "");
      setBusy(false);
      setClearing(false);
    }
    // 只在打开时同步一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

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
      onUpdated(next);
      const saved = (next.rule.cookies ?? []).filter((c) => c.origin === "login");
      toast.success("登录状态已保存", `共 ${saved.length} 个 Cookie`);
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

  return (
    <Dialog open={open} onOpenChange={(v) => !busy && onOpenChange(v)}>
      <DialogContent className="max-w-[520px] p-0">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <LogIn className="h-4.5 w-4.5 text-[var(--ux-accent)]" />
            书源登录
          </DialogTitle>
          <DialogDescription>
            在应用内打开登录页，登录完成后会自动采集 Cookie（含 HttpOnly）并保存到该书源，之后搜索、目录、正文请求都会带上登录态。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-6 pb-6 pt-2">
          <div>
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
              {rule?.loginUrl
                ? "已从书源 loginUrl 自动带入，可修改。"
                : "该书源没有提供网页登录地址，请手动填写站点登录页地址。"}
              书源的 loginUrl 若是 Legado JS 登录脚本（配合 loginUi 账号密码表单），book-box 不执行 JS，需要在这里填写该站点的普通网页登录地址。
            </p>
          </div>

          <div className="rounded-2xl border border-[var(--ux-line)] bg-[rgb(var(--ux-surface-2-rgb)_/_0.55)] p-3.5 text-xs leading-relaxed text-[var(--ux-ink-2)]">
            {isAndroid() ? (
              <>
                点击后将临时打开登录页：请在页面里完成登录，然后
                <b className="text-[var(--ux-ink)]">按系统返回键</b>
                回到 book-box，登录状态会自动保存。
              </>
            ) : (
              <>
                点击后会弹出一个独立的登录窗口：请在窗口里完成登录，然后
                <b className="text-[var(--ux-ink)]">直接关闭该窗口</b>
                ，登录状态会自动保存。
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
                disabled={busy || clearing}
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
            <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
              取消
            </Button>
            <Button size="sm" onClick={() => void startLogin()} disabled={busy || !record}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogIn className="h-3.5 w-3.5" />}
              {busy ? "等待登录完成…" : "打开登录页"}
            </Button>
          </div>
          {busy && (
            <p className="text-[11px] leading-relaxed text-[var(--ux-ink-3)]">
              {isAndroid()
                ? "正在打开登录页… 完成登录后按系统返回键回到应用。"
                : "登录窗口已打开：完成登录后关闭该窗口，这里会自动保存并关闭本提示。"}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}