import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: 'export * from "./src/lib/readingPolicy"; export * from "./src/lib/pronunciation"; export * from "./src/lib/defaultReadings";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "iife",
  globalName: "reader",
}).outputFiles[0].text;

function setup(predict = () => []) {
  const data = new Map();
  const window = Object.assign(new EventTarget(), {
    setTimeout,
    clearTimeout,
    __TAURI_INTERNALS__: {
      invoke: async (cmd, params) => {
        if (cmd === "g2pw_analyze") return { hints: await predict(params.text), words: [] };
        throw new Error("unexpected " + cmd);
      },
    },
  });
  const localStorage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
  const context = vm.createContext({ window, localStorage, Event, document: new EventTarget(), setTimeout, clearTimeout });
  vm.runInContext(bundle, context);
  context.reader.noteInstalled(true);
  return context.reader;
}

test("ZONOS3 列表规则渲染成音素组，其他引擎保持原样", async () => {
  const r = setup();
  const read = async (text, provider = "zonos3", readingMode = "dictionary") =>
    (await r.prepareReading(text, { provider, readingMode }, [])).text;
  assert.equal(await read("重庆"), "\uE000ʈʂʰʊŋ˧˥\uE001庆");
  assert.equal(await read("银行"), "银\uE000xɑŋ˧˥\uE001");
  // 连续多个要改读的字合并进同一个音素组（模型对相邻两个组会乱读）
  assert.equal(await read("银行行长"), "银\uE000xɑŋ˧˥xɑŋ˧˥ʈʂɑŋ˨˩˦\uE001");
  assert.equal(await read("校长"), "校\uE000ʈʂɑŋ˨˩˦\uE001");
  assert.equal(await read("慢慢地走"), "慢慢\uE000tɤ\uE001走");
  assert.equal(await read("重庆", "hojo40"), "<zh_chong2>庆");
  assert.equal(await read("重庆", "mimo"), "崇庆");
  assert.equal(await read("重庆", "system"), "崇庆");
  // 规则决策带位置、长度、拼音、置信度、来源
  const plan = await r.prepareReading("重庆", { provider: "zonos3", readingMode: "dictionary" }, []);
  assert.equal(plan.decisions.length, 1);
  assert.equal(plan.decisions[0].offset, 0);
  assert.equal(plan.decisions[0].length, 1);
  assert.equal(plan.decisions[0].pinyin, "chong2");
  assert.equal(plan.decisions[0].confidence, 1);
  assert.equal(plan.decisions[0].source, "拼音词典");
});

test("ZONOS3 语义预测不依赖同音字表，可直接给任意汉字注音", async () => {
  const r = setup(() => [{ offset: 0, boundary: 1, pinyin: "lou4", confidence: 0.82 }]);
  // 「露甲」不在 pypinyin 词典中，交给 g2pW 预测
  const plan = await r.prepareReading("露甲", { provider: "zonos3", readingMode: "semantic" });
  assert.equal(plan.text, "\uE000loʊ˥˩\uE001甲");
  const hint = plan.decisions.find(d => d.source === "智能预测");
  assert.equal(hint.pinyin, "lou4");
  assert.equal(hint.confidence, 0.82);
  assert.equal(hint.length, 1);
  const hojo = await r.prepareReading("露甲", { provider: "hojo40", readingMode: "semantic" });
  assert.equal(hojo.text, "<zh_lou4>甲");
});

test("ZONOS3 语义预测相邻两个字的注音合并成一个音素组", async () => {
  const r = setup(() => [
    { offset: 0, boundary: 1, pinyin: "hang2", confidence: 0.95 },
    { offset: 1, boundary: 2, pinyin: "zhang3", confidence: 0.95 },
  ]);
  const plan = await r.prepareReading("行甲", { provider: "zonos3", readingMode: "semantic" });
  assert.equal(plan.text, "\uE000xɑŋ˧˥ʈʂɑŋ˨˩˦\uE001");
});
