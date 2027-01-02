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
  test(provider + " 根据引擎分发同音字和旧版注音，MiMo 默认不改原文", async () => {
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
    player.start([{ text: "行长", para: 0 }]);
    await new Promise(setImmediate);
    const first = provider === "mimo" ? "行长" : provider === "system" ? "航掌" : "<zh_hang2><zh_zhang3>";
    assert.deepEqual(spoken, [first]);

    saveBuiltinReading({ word: "行长", replacement: "<zh_zhong4>掌", hojoOnly: true });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.deepEqual(spoken, [first], "保存纠错不打断当前句");
    player.start([{ text: "行长", para: 0 }]);
    await new Promise(setImmediate);
    assert.deepEqual(spoken, provider === "mimo" ? [first, first] : [first, provider === "hojo40" ? "<zh_zhong4>掌" : "众掌"]);
    player.stop();
  });
}
