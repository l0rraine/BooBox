import assert from "node:assert/strict";
import test from "node:test";
import {
  correctReading,
  hojoPinyinToken,
  isBuiltinReadingWord,
  loadBuiltinReadings,
  loadCustomReadings,
  loadReadings,
  resetBuiltinReadings,
  restoreBuiltinReading,
  saveBuiltinReading,
  saveCustomReadings,
} from "../../src/lib/pronunciation.ts";
import { DEFAULT_READINGS } from "../../src/lib/defaultReadings.ts";

function withStorage(fn) {
  const previous = globalThis.localStorage;
  const stored = new Map();
  globalThis.localStorage = {
    getItem: k => stored.get(k) ?? null,
    setItem: (k, v) => stored.set(k, v),
    removeItem: k => stored.delete(k),
  };
  try {
    return fn(stored);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
}

test("custom rules are the default view and stay separate from built-ins", () => withStorage(() => {
  assert.deepEqual(loadCustomReadings(), []);
  assert.equal(loadBuiltinReadings().length, DEFAULT_READINGS.length);
  assert.ok(loadBuiltinReadings().every(r => r.state === "default"));
  assert.equal(loadReadings().length, DEFAULT_READINGS.length);

  const custom = { word: "zzz", replacement: "yyy" };
  saveCustomReadings([custom]);
  assert.deepEqual(loadCustomReadings(), [custom]);
  assert.equal(loadBuiltinReadings().length, DEFAULT_READINGS.length);
  assert.equal(correctReading("zzz", loadReadings()), "yyy");
  assert.equal(correctReading("行长", loadReadings()), "航掌");
  assert.equal(isBuiltinReadingWord("行长"), true);
  assert.equal(isBuiltinReadingWord("zzz"), false);
}));

test("legacy saved copies of defaults do not leak into the custom list", () => withStorage(stored => {
  const custom = { word: "zzz", replacement: "yyy" };
  stored.set("boobox:hojo40:pronunciation", JSON.stringify([custom, ...DEFAULT_READINGS]));
  assert.deepEqual(loadCustomReadings(), [custom]);
  assert.ok(loadBuiltinReadings().every(r => r.state === "default"));
  assert.equal(loadReadings().length, DEFAULT_READINGS.length + 1);
  assert.equal(correctReading("行长", loadReadings()), "航掌");
}));

test("built-ins can be edited and reset without touching custom rules", () => withStorage(() => {
  const custom = { word: "zzz", replacement: "yyy" };
  saveCustomReadings([custom]);

  saveBuiltinReading({ word: "行长", replacement: "银行" });
  let chongqing = loadBuiltinReadings().find(r => r.rule.word === "行长");
  assert.equal(chongqing.state, "modified");
  assert.equal(chongqing.rule.replacement, "银行");
  assert.equal(correctReading("行长", loadReadings()), "银行");
  assert.deepEqual(loadCustomReadings(), [custom]);

  saveBuiltinReading({ word: "行长", replacement: "银行" });
  saveBuiltinReading({ word: "乐清", replacement: "乐青" });
  resetBuiltinReadings();
  assert.ok(loadBuiltinReadings().every(r => r.state === "default"));
  assert.equal(correctReading("行长", loadReadings()), "航掌");
  assert.deepEqual(loadCustomReadings(), [custom]);
  assert.equal(correctReading("zzz", loadReadings()), "yyy");

  saveBuiltinReading({ word: "行长", replacement: "航掌" });
  assert.equal(loadBuiltinReadings().find(r => r.rule.word === "行长").state, "default");
}));

test("legacy disabled built-ins can still be reset", () => withStorage(stored => {
  stored.set("boobox:hojo40:pronunciation:off", JSON.stringify(["行长"]));
  assert.equal(loadBuiltinReadings().find(r => r.rule.word === "行长").state, "deleted");
  assert.equal(correctReading("行长", loadReadings()), "行长");
  restoreBuiltinReading("行长");
  assert.equal(loadBuiltinReadings().find(r => r.rule.word === "行长").state, "default");
  assert.equal(correctReading("行长", loadReadings()), "航掌");
}));

test("旧版专用词条可供纯文本引擎使用，未识别的注音不外泄", () => withStorage(() => {
  saveCustomReadings([{ word: "zzz", replacement: "yyy", hojoOnly: true }]);
  assert.equal(correctReading("zzz", loadReadings()), "yyy");
  assert.equal(correctReading("zzz", loadReadings(true), true), "yyy");
  assert.equal(correctReading("zzz", [{ word: "zzz", replacement: "yyy", hojoOnly: true }]), "zzz");
  assert.equal(correctReading("zzz", [{ word: "zzz", replacement: "yyy", hojoOnly: true }], true), "yyy");

  saveBuiltinReading({ word: "行长", replacement: "<zh_hang2><zh_zhang3>", hojoOnly: true });
  const chongqing = loadBuiltinReadings().find(r => r.rule.word === "行长");
  assert.equal(chongqing.state, "modified");
  assert.equal(chongqing.rule.hojoOnly, true);
  assert.equal(correctReading("行长", loadReadings()), "航掌");
  assert.equal(correctReading("行长", loadReadings(true), true), "<zh_hang2><zh_zhang3>");
  saveBuiltinReading({ word: "行长", replacement: "<zh_unknown2>掌", hojoOnly: true });
  assert.equal(correctReading("行长", loadReadings()), "航掌");
}));

test("HOJO pinyin tokens use the model's syllable plus tone-number vocabulary", () => {
  assert.equal(hojoPinyinToken("chóng"), "<zh_chong2>");
  assert.equal(hojoPinyinToken("zhòng"), "<zh_zhong4>");
  assert.equal(hojoPinyinToken("lǜ"), "<zh_lv4>");
  assert.equal(hojoPinyinToken("lüè"), "<zh_lve4>");
  assert.equal(hojoPinyinToken("nǚ"), "<zh_nv3>");
  assert.equal(hojoPinyinToken("de"), "<zh_de5>");
  assert.equal(hojoPinyinToken("chóng!"), null);
});
