import { analyzeWavDataUrl } from "./wavEnvelope";

self.onmessage = ({ data }: MessageEvent<{ generation: number; src: string; native?: boolean }>) => {
  const envelope = analyzeWavDataUrl(data.src);
  if (!data.native) {
    self.postMessage({ generation: data.generation, envelope });
    return;
  }
  // 原生只需要量化后的六个频带，不把每帧 Float32Array 和 RMS 复制到 UI 线程。
  if (!envelope) return;
  const bytes = new Uint8Array(envelope.levels.length * 6);
  envelope.levels.forEach((levels, i) => {
    for (let b = 0; b < 6; b++) bytes[i * 6 + b] = Math.round(255 * levels[b]);
  });
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  self.postMessage({ generation: data.generation, levels: btoa(binary) });
};
