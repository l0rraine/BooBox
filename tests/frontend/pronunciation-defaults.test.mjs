import {correctReading, loadReadings, resetReadings, saveReadings} from "../../src/lib/pronunciation.ts";
import {DEFAULT_READINGS} from "../../src/lib/defaultReadings.ts";
import {adaptReadings, readingAdapter} from "../../src/lib/readingAdapters.ts";
import assert from "node:assert/strict";
import test from "node:test";

test("内置普通词条的所有替换字均可转为 Hojo 注音，保留原词中的其他字", () => {
  const adapted = adaptReadings(DEFAULT_READINGS, readingAdapter("hojo40"));
  for (const [i, rule] of DEFAULT_READINGS.entries()) {
    if (rule.regex) continue;
    const units = adapted[i].replacement.match(/<zh_[a-z]+[1-5]>|./gu);
    const source = Array.from(rule.word);
    assert.equal(units.length, source.length, rule.word);
    Array.from(rule.replacement).forEach((ch, j) => {
      if (source[j] === ch) assert.equal(units[j], ch, rule.word);
      else assert.match(units[j], /^<zh_[a-z]+[1-5]>$/, rule.word);
    });
  }
});

test("default readings cover high-frequency polyphones without single-character blanket replacement", () => {
  assert.ok(DEFAULT_READINGS.length > 300);
  assert.equal(correctReading("重庆", DEFAULT_READINGS), "崇庆");
  assert.equal(correctReading("重要", DEFAULT_READINGS), "众要");
  assert.equal(correctReading("重新", DEFAULT_READINGS), "崇新");
  assert.equal(correctReading("银行行长", DEFAULT_READINGS), "银航航掌");
  assert.equal(correctReading("行走", DEFAULT_READINGS), "型走");
  assert.equal(correctReading("角色", DEFAULT_READINGS), "绝色");
  assert.equal(correctReading("角落", DEFAULT_READINGS), "脚落");
  assert.equal(correctReading("音乐快乐", DEFAULT_READINGS), "音月快勒");
  assert.equal(correctReading("必须是", DEFAULT_READINGS), "必须是");
  assert.equal(correctReading("参差", DEFAULT_READINGS), "参疵");
  assert.equal(correctReading("出差差不多", DEFAULT_READINGS), "出拆岔不多");
});

test("default regex rules handle adverbial 地 and zhǎng titles", () => {
  assert.equal(correctReading("他慢慢地行走", DEFAULT_READINGS), "他慢慢的型走");
  assert.equal(correctReading("校长和处长成长了", DEFAULT_READINGS), "校掌和触掌成掌了");
  assert.equal(correctReading("他姓单，单于", DEFAULT_READINGS), "他姓善，蝉于");
});

const RARE_ALLOWED = new Set(["崆", "簸", "骈", "钌", "谑", "霎"]);

test("replacement characters stay in common-use set unless no common homophone exists", () => {
  const decoder = new TextDecoder("gb2312");
  const level1 = new Set();
  for (let hi = 0xB0; hi <= 0xD7; hi++) for (let lo = 0xA1; lo <= 0xFE; lo++) {
    if (hi === 0xD7 && lo > 0xF9) continue;
    level1.add(decoder.decode(Uint8Array.of(hi, lo)));
  }
  for (const rule of DEFAULT_READINGS) {
    if (rule.regex) continue;
    const from = [...rule.word], to = [...rule.replacement];
    assert.equal(to.length, from.length, `length mismatch: ${rule.word} → ${rule.replacement}`);
    for (let i = 0; i < from.length; i++) {
      if (from[i] === to[i]) continue;
      assert.ok(level1.has(to[i]) || RARE_ALLOWED.has(to[i]), `uncommon replacement ${to[i]} in ${rule.word} → ${rule.replacement}`);
    }
  }
});

test("neutral-tone and tone-sandhi cases are not broken", () => {
  for (const word of ["地方", "便宜", "折腾", "应付", "照应", "应酬", "数落", "数叨"]) {
    assert.equal(correctReading(word, DEFAULT_READINGS), word);
  }
  assert.equal(correctReading("一下", DEFAULT_READINGS), "宜下");
  assert.equal(correctReading("一觉", DEFAULT_READINGS), "宜叫");
  assert.equal(correctReading("跑得快", DEFAULT_READINGS), "跑的快");
});

test("default rules can be overridden, deleted and restored", () => {
  const previous = globalThis.localStorage;
  const stored = new Map();
  globalThis.localStorage = {
    getItem: k => stored.get(k) ?? null,
    setItem: (k, v) => stored.set(k, v),
    removeItem: k => stored.delete(k),
  };
  try {
    assert.deepEqual(loadReadings(), DEFAULT_READINGS);
    const without = DEFAULT_READINGS.filter(r => r.word !== "重庆");
    saveReadings(without);
    assert.equal(correctReading("重庆", loadReadings()), "重庆");
    assert.equal(correctReading("重要", loadReadings()), "众要");

    saveReadings([{word: "重庆", replacement: "重复"}, ...without]);
    assert.equal(correctReading("重庆", loadReadings()), "重复");

    resetReadings();
    assert.deepEqual(loadReadings(), DEFAULT_READINGS);
    assert.equal(correctReading("重庆", loadReadings()), "崇庆");
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
});
