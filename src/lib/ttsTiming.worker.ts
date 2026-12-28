import { cueStarts } from "./ttsTiming";
import type { SpeakItem } from "./ttsChunks";

self.onmessage = ({ data }: MessageEvent<{ token: number; items: SpeakItem[]; dataUrl: string }>) => {
  self.postMessage({ token: data.token, starts: cueStarts(data.items, data.dataUrl) });
};
