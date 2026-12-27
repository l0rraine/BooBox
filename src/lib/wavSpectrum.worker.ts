import { analyzeWavDataUrl } from "./wavEnvelope";

self.onmessage = ({ data }: MessageEvent<{ generation: number; src: string }>) => {
  self.postMessage({ generation: data.generation, envelope: analyzeWavDataUrl(data.src) });
};
