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

const useUpdate = create<State>(() => ({
  automatic: localStorage.getItem("autoUpdate") !== "off",
  checking: false, progress: null, release: null, path: "", message: "",
}));

async function check(manual: boolean) {
  const current = useUpdate.getState();
  if (current.checking || current.progress !== null) return;
  useUpdate.setState({ checking: true, message: "" });
  try {
    const release = await invoke<Release | null>("check_release");
    localStorage.setItem("releaseChecked", String(Date.now()));
    const changed = current.release?.tag !== release?.tag || current.release?.digest !== release?.digest;
    useUpdate.setState({ release, path: changed ? "" : current.path, message: !release && manual ? "暂无新版本" : "" });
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
  useUpdate.setState({ progress: 0, message: "正在连接 GitHub，可切换页面", path: "" });
  setUpdateActive(true);
  let unlisten: (() => void) | undefined;
  try {
    unlisten = await listen<[number, number, boolean]>("release-progress", ({payload: [bytes, retry, connecting]}) => {
      useUpdate.setState({progress: Math.floor(bytes * 100 / release.size), message: connecting
        ? (retry ? "重新连接中 · " + retry + "/2" : "正在连接 GitHub，可切换页面")
        : (bytes / 1048576).toFixed(2) + " / " + (release.size / 1048576).toFixed(2) + " MB"});
    });
    const path = await invoke<string>("download_release", { tag: release.tag });
    useUpdate.setState({ path, message: "" });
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
  return <section className="paper-card mt-5 space-y-3 p-4 text-sm [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h2 className="font-semibold">应用更新</h2>
        <p className="text-xs text-[var(--ux-ink-2)]">栖页 {version && "v" + version}</p>
      </div>
      <button disabled={busy} onClick={() => void check(true)}
        className="rounded-full bg-[var(--ux-accent-soft)] px-4 py-2 text-xs font-medium text-[var(--ux-accent)]">
        {checking ? "检查中…" : "检查更新"}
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
      {path && <p className="select-text text-xs leading-relaxed text-[var(--ux-ink-2)]">
        SHA-256 校验通过。{android ? "请在系统安装界面确认更新。" : "退出栖页后，将便携包解压到应用目录。文件已保存到 " + path}
      </p>}
      {(!path || android) && <button className="w-full rounded-xl bg-[var(--ux-accent)] px-3 py-2.5 text-[var(--ux-on-accent)]"
        disabled={busy} onClick={() => {
          if (!path) return void download(release);
          try { installUpdate(); } catch (e) { toast.error("安装失败", cleanError(e)); }
        }}>{path ? "安装更新" : progress !== null ? (progress === 100 ? "校验中…" : "下载中 " + progress + "%") : "下载并校验"}</button>}
      {path && <button className="text-xs text-[var(--ux-accent)]" disabled={busy} onClick={() => void download(release)}>重新下载</button>}
    </div>}
    {message && <p role="status" className="text-xs text-[var(--ux-ink-2)]">{message}</p>}
  </section>;
}
