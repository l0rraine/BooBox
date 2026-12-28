import { useEffect, useRef, useState } from "react";
import type { Envelope } from "./wavEnvelope";

interface BallBridge {
  isSpectrumForeground?(): boolean;
  listeningBall(state: string): void;
  listeningCover(data: string): void;
  listeningLevels(data: string, seconds: number): void;
  listeningTime(seconds: number, playing: boolean): void;
}

function getBridge() {
  const bridge = (window as unknown as { __BBAndroidUi?: BallBridge }).__BBAndroidUi;
  return typeof bridge?.listeningBall === "function" ? bridge : null;
}

interface BallState {
  left: number; top: number; width: number; right: boolean; dragging: boolean;
  phase: string; style: string; label: string; progress: number; system: boolean;
}

function rgb(css: string | undefined, fallback: number) {
  const channels = css?.match(/\d+/g)?.map(Number);
  return channels && channels.length >= 3 ? channels[0] * 65536 + channels[1] * 256 + channels[2] : fallback;
}

// 后台保活会恢复 WebView，document.hidden 不能单独代表 Activity 是否可见。
function spectrumVisible() {
  return !document.hidden && (getBridge()?.isSpectrumForeground?.() ?? true);
}

export function useSpectrumVisible() {
  const [visible, setVisible] = useState(spectrumVisible);
  useEffect(() => {
    const sync = () => setVisible(spectrumVisible());
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("boobox-foreground", sync);
    sync();
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("boobox-foreground", sync);
    };
  }, []);
  return visible;
}

// Android 负责像素，WebView 保留原来的触摸区域、键盘操作和无障碍语义。
export function useNativeListeningBall(state: BallState, hidden: boolean, theme: string, cover: string | undefined,
  audio: HTMLAudioElement | null, foreground: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const bridge = failed ? null : getBridge();
  const active = !!bridge && !hidden;
  const payload = JSON.stringify(state);
  useEffect(() => {
    if (!bridge) return;
    const fallback = () => setFailed(true);
    window.addEventListener("boobox-ball-error", fallback);
    return () => {
      window.removeEventListener("boobox-ball-error", fallback);
      bridge.listeningBall("");
    };
  }, [bridge]);

  useEffect(() => {
    if (!bridge) return;
    if (!active || !root.current) { bridge.listeningBall(""); return; }
    const el = root.current;
    const css = getComputedStyle(el);
    const ring = el.querySelectorAll("svg circle")[1];
    bridge.listeningBall(JSON.stringify({
      ...JSON.parse(payload), scale: window.devicePixelRatio,
      bg: rgb(css.backgroundColor, 0xffffff), ink: rgb(css.color, 0x222222),
      accent: rgb(ring && getComputedStyle(ring).stroke, 0x278077),
    }));
  }, [bridge, active, payload, theme]);

  useEffect(() => {
    const el = root.current;
    if (!bridge || !active || !el) return;
    bridge.listeningCover("");
    const update = () => {
      const image = el.querySelector("img");
      if (!image?.naturalWidth) return;
      const size = Math.min(image.naturalWidth, image.naturalHeight);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 160;
      try {
        canvas.getContext("2d")!.drawImage(image, (image.naturalWidth-size)/2, (image.naturalHeight-size)/2, size, size, 0, 0, 160, 160);
        bridge.listeningCover(canvas.toDataURL("image/png").split(",")[1]);
      } catch { /* 远程图片受限时等待本地封面缓存就绪。 */ }
    };
    update();
    el.addEventListener("load", update, true);
    return () => el.removeEventListener("load", update, true);
  }, [bridge, active, cover]);

  // 每段一次传入 6 个频带的量化数据。原生按播放时钟取帧，不依赖 JS 帧回调。
  const analyze = foreground && active && !state.system && state.style !== "off";
  useEffect(() => {
    if (!bridge || !audio || !analyze) return;
    let worker: Worker;
    try { worker = new Worker(new URL("./wavSpectrum.worker.ts", import.meta.url), { type: "module" }); }
    catch { setFailed(true); return; }
    let generation = 0;
    let previous = "";
    const sync = () => bridge.listeningTime(audio.currentTime, !audio.paused && !audio.ended);
    const load = () => {
      if (!spectrumVisible()) return;
      const src = audio.getAttribute("src") || "";
      if (previous === src) return;
      previous = src;
      bridge.listeningLevels("", 0);
      worker.postMessage({ generation: ++generation, src });
    };
    worker.onerror = () => setFailed(true);
    worker.onmessage = ({data}: MessageEvent<{ generation: number; envelope: Envelope | null }>) => {
      if (data.generation !== generation || !data.envelope || !spectrumVisible()) return;
      const bytes = new Uint8Array(data.envelope.levels.length * 6);
      data.envelope.levels.forEach((levels, i) => {
        for (let b = 0; b < 6; b++) bytes[i*6+b] = Math.round(255 * levels[b]);
      });
      let binary = "";
      for (let i=0; i<bytes.length; i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
      bridge.listeningLevels(btoa(binary), audio.currentTime);
      sync();
    };
    const events = ["playing","pause","seeked","waiting","ended","timeupdate"];
    for (const name of events) audio.addEventListener(name, sync);
    audio.addEventListener("loadstart", load);
    load();
    return () => {
      worker.terminate();
      audio.removeEventListener("loadstart", load);
      for (const name of events) audio.removeEventListener(name, sync);
    };
  }, [bridge, analyze, audio]);

  return { root, active, supported: !!bridge };
}
