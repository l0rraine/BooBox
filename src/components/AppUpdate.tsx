import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { Switch } from "@/components/ui/controls";
import { installUpdate, isAndroid, setUpdateActive } from "@/lib/android";
import { cleanError } from "@/lib/utils";
import { toast } from "@/store/toast";

type Release = { tag: string; size: number; name: string; digest: string };
type State = {
  automatic: boolean;
  checking: boolean;
  progress: number | null;
  release: Release | null;
  path: string;
  message: string;
};

const DOWNLOADED_KEY = "downloadedUpdate";

function isRelease(value: unknown): value is Release {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.tag === "string" && typeof r.name === "string" && r.name.length > 0
    && typeof r.size === "number" && r.size > 0
    && typeof r.digest === "string" && r.digest.length > 0;
}

function readDownloaded(): { release: Release | null; path: string } {
  try {
    const raw = localStorage.getItem(DOWNLOADED_KEY);
    if (!raw) return { release: null, path: "" };
    const saved = JSON.parse(raw) as { release?: unknown; path?: unknown };
    if (isRelease(saved?.release) && typeof saved.path === "string" && saved.path) {
      return { release: saved.release, path: saved.path };
    }
  } catch { /* 本地记录损坏时按未下载处理 */ }
  return { release: null, path: "" };
}

function saveDownloaded(release: Release, path: string) {
  try {
    localStorage.setItem(DOWNLOADED_KEY, JSON.stringify({ release, path }));
  } catch { /* 存储不可用时仍保留本次会话状态 */ }
}

function clearDownloaded() {
  try { localStorage.removeItem(DOWNLOADED_KEY); } catch { /* 忽略 */ }
}

function parseVersion(text: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

// 与后端 select 的规则一致：仅当发布版本更高，或本机是同版本的本地构建时才可升级。
function isNewerRelease(tag: string, installed: string): boolean {
  const next = parseVersion(tag.replace(/^v/, ""));
  if (!next) return false;
  const current = parseVersion(installed);
  if (!current) return true;
  for (let i = 0; i < 3; i++) {
    if (next[i] !== current[i]) return next[i] > current[i];
  }
  return installed.includes("-local.");
}

const stored = readDownloaded();
const useUpdate = create<State>(() => ({
  automatic: localStorage.getItem("autoUpdate") !== "off",
  checking: false, progress: null, release: stored.release, path: stored.path, message: "",
}));

async function check(manual: boolean) {
  const current = useUpdate.getState();
  if (current.checking || current.progress !== null) return;
  useUpdate.setState({ checking: true, message: "" });
  try {
    const release = await invoke<Release | null>("check_release");
    localStorage.setItem("releaseChecked", String(Date.now()));
    const changed = current.release?.tag !== release?.tag || current.release?.digest !== release?.digest;
    if (changed) {
      clearDownloaded();
      useUpdate.setState({ release, path: "", message: !release && manual ? "暂无新版本" : "" });
    } else {
      useUpdate.setState({ message: !release && manual ? "暂无新版本" : "" });
    }
    if (release && !manual) toast.info("栖页 " + release.tag + " 已发布", "可在设置中下载更新");
  } catch (e) {
    if (manual) useUpdate.setState({ message: "检查失败 · " + cleanError(e) });
  } finally { useUpdate.setState({ checking: false }); }
}

export function useReleaseCheck() {
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!useUpdate.getState().automatic) return;
      const last = Number(localStorage.getItem("releaseChecked"));
      if (!last || last > Date.now() || Date.now() - last >= 86400000) {
        void check(false);
      }
    }, 4000);
    return () => clearTimeout(timer);
  }, []);
}

async function download(release: Release) {
  if (useUpdate.getState().progress !== null) return;
  useUpdate.setState({ progress: 0, message: "正在连接 GitHub，可切换页面" });
  setUpdateActive(true);
  let unlisten: (() => void) | undefined;
  try {
    unlisten = await listen<[number, number, boolean]>("release-progress", ({payload: [bytes, retry, connecting]}) => {
      useUpdate.setState({progress: Math.floor(bytes * 100 / release.size), message: connecting
        ? (retry ? "重新连接中 · " + retry + "/2" : "正在连接 GitHub，可切换页面")
        : (bytes / 1048576).toFixed(2) + " / " + (release.size / 1048576).toFixed(2) + " MB"});
    });
    const path = await invoke<string>("download_release", { tag: release.tag });
    saveDownloaded(release, path);
    useUpdate.setState({ release, path, message: "" });
    toast.success("更新已下载并校验", "可在设置中查看");
  } catch (e) {
    toast.error("更新下载失败", cleanError(e));
    useUpdate.setState({ message: "下载失败 · " + cleanError(e) });
  } finally {
    setUpdateActive(false);
    unlisten?.();
    useUpdate.setState({ progress: null });
  }
}

export function AppUpdate({ version }: { version: string }) {
  const { automatic, checking, progress, release, path, message } = useUpdate();
  const android = isAndroid();
  const busy = checking || progress !== null;

  useEffect(() => {
    if (!version) return;
    const current = useUpdate.getState();
    if (current.release && !isNewerRelease(current.release.tag, version)) {
      clearDownloaded();
      useUpdate.setState({ release: null, path: "", progress: null, message: "" });
    }
  }, [version]);

  const downloaded = Boolean(path);
  const actionLabel = checking
    ? "检查中…"
    : progress !== null
      ? (progress === 100 ? "校验中…" : `下载中 ${progress}%`)
      : downloaded
        ? (android ? "安装" : "重新下载")
        : release ? "下载" : "检查更新";

  const runAction = () => {
    if (busy) return;
    if (downloaded && android) {
      try { installUpdate(); } catch (e) { toast.error("安装失败", cleanError(e)); }
      return;
    }
    if (release) return void download(release);
    void check(true);
  };

  return <section className="paper-card mt-5 space-y-3 p-4 text-sm [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h2 className="font-semibold">应用更新</h2>
        <p className="text-xs text-[var(--ux-ink-2)]">栖页 {version && "v" + version}</p>
      </div>
      <button disabled={busy} onClick={runAction}
        className="rounded-full bg-[var(--ux-accent-soft)] px-4 py-2 text-xs font-medium text-[var(--ux-accent)] disabled:opacity-60">
        {actionLabel}
      </button>
    </div>
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <p>自动检查更新</p>
        <p className="text-xs text-[var(--ux-ink-2)]">启动时每天检查一次 GitHub Releases，仅提醒</p>
      </div>
      <Switch checked={automatic} onCheckedChange={value => {
        localStorage.setItem("autoUpdate", value ? "on" : "off");
        useUpdate.setState({ automatic: value });
      }} />
    </div>
    {release && <div className="space-y-2 border-t border-[var(--ux-line)] pt-3">
      <p className="font-medium">新版本 {release.tag} · {(release.size / 1048576).toFixed(1)} MB</p>
      {path && <p className="text-xs leading-relaxed text-[var(--ux-ink-2)]">
        SHA-256 校验通过。{android ? "点击「安装」后请在系统安装界面确认更新。" : "退出栖页后，将便携包解压到应用目录。文件已保存到 " + path}
      </p>}
      {path && android && <button className="text-xs text-[var(--ux-accent)]" disabled={busy}
        onClick={() => void download(release)}>重新下载</button>}
    </div>}
    {message && <p role="status" className="text-xs text-[var(--ux-ink-2)]">{message}</p>}
  </section>;
}
