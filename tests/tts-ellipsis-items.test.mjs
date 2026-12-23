import assert from "node:assert/strict";
import test from "node:test";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: 'export { buildSpeakItems } from "./src/lib/tts";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "iife",
  globalName: "reader",
}).outputFiles[0].text;

import vm from "node:vm";
const ctx = vm.createContext({ window: { addEventListener() {}, removeEventListener() {} }, document: { addEventListener() {} }, EventTarget, Event });
vm.runInContext(bundle, ctx);
const { buildSpeakItems } = ctx.reader;

test("省略号不再把句子切成孤立碎片，纯省略号段落不进朗读", () => {
  const items = buildSpeakItems(["他愣住……我不知道。", "……", "但…"]);
  assert.equal(
    JSON.stringify(items.map((i) => [i.para, i.text])),
    JSON.stringify([[0, "他愣住……我不知道。"], [2, "但…"]]),
  );
});

test("超长句仍可在省略号处软切", () => {
  const long = "这句话特别特别长".repeat(5) + "……" + "后面还有很长的一段内容需要继续朗读下去".repeat(4);
  const items = buildSpeakItems([long], { maxChars: 30 });
  assert.ok(items.length >= 2);
  for (const item of items) assert.ok(/[\p{Script=Han}]/u.test(item.text));
});
