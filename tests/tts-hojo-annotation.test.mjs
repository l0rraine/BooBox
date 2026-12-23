import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: 'export { createTtsPlayer } from "./src/lib/tts"; export { saveBuiltinReading } from "./src/lib/pronunciation";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "iife",
  globalName: "reader",
}).outputFiles[0].text;

for (const provider of ["system", "mimo", "hojo40"]) {
  test(provider + " applies and refreshes HOJO-only annotations only for the annotated model", async () => {
    const spoken = [];
    const window = Object.assign(new EventTarget(), {
      setTimeout,
      clearTimeout,
      __TAURI_INTERNALS__: {
        invoke: async (_, { args }) => {
          spoken.push(args.text);
          return { data_url: "mock", synth_ms: 10, audio_ms: 1000 };
        },
      },
      __BBTts: {
        stop() {},
        offsetOf() { return 0; },
        speakChapter(id, texts) {
          spoken.push(...JSON.parse(texts));
          window.__bbTtsEvent({ type: "start", id });
        },
      },
    });
    const data = new Map();
    const context = vm.createContext({
      window,
      Event,
      document: new EventTarget(),
      setTimeout,
      clearTimeout,
      localStorage: {
        getItem: key => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, value),
        removeItem: key => data.delete(key),
      },
      Audio: class { async play() {} pause() {} removeAttribute() {} },
    });
    vm.runInContext(bundle, context);
    const { createTtsPlayer, saveBuiltinReading } = context.reader;
    const player = createTtsPlayer({ provider });
    player.start([{ text: "重庆", para: 0 }]);
    await new Promise(setImmediate);
    assert.deepEqual(spoken, ["崇庆"]);

    saveBuiltinReading({ word: "重庆", replacement: "<zh_chong2>庆", hojoOnly: true });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.deepEqual(spoken, provider === "hojo40" ? ["崇庆", "<zh_chong2>庆"] : ["崇庆"]);
    player.stop();
  });
}
