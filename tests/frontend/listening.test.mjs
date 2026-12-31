import assert from "node:assert/strict";
import test from "node:test";
import { voiceLabel, cuePage, afterChapter, sentenceAt, listeningTimeline, sentenceAtPercent,
  saveListening, loadListening, clearListening } from "../../src/lib/listening.ts";

test("章节定时只在读完指定章数后停止，时间定时跨章保持", () => {
  const next = afterChapter({ chapters: 2 });
  assert.deepEqual(next, { chapters: 1 });
  assert.equal(afterChapter(next), null);
  const time = { until: 500 };
  assert.equal(afterChapter(time), time);
  assert.equal(afterChapter(null), null);
});

test("按正文 UTF-16 偏移和章内文字比例定位句首", () => {
  const items = [{ para: 0, text: "甲😀。" }, { para: 0, offset: 4, text: "乙。" }, { para: 2, text: "丙。" }];
  assert.equal(sentenceAt(items, 0, 3), 0);
  assert.equal(sentenceAt(items, 0, 4), 1);
  assert.equal(sentenceAt(items, 1), 2);
  assert.equal(sentenceAt(items, 3), -1);
  const { starts, total } = listeningTimeline(items);
  assert.deepEqual(starts, [0, 4, 6]);
  assert.deepEqual([0, 49, 50, 100].map(p => sentenceAtPercent(starts, total, p)), [0, 0, 1, 2]);
  assert.equal(sentenceAtPercent([], 0, 50), -1);
});

test("听书进度按书源和章节恢复，兼容目录重排和损坏数据", () => {
  const data = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key)
  } });
  try {
    const book = { id: "one", sourceId: "source" };
    const chapter = { title: "第一章", url: "/1" };
    saveListening(book, chapter, { para: 2, offset: 8 });
    assert.deepEqual(loadListening(book, [{ url: "/0" }, chapter]), { index: 1, para: 2, offset: 8 });
    assert.equal(loadListening({ ...book, sourceId: "other" }, [chapter]), undefined);
    assert.equal(loadListening(book, [{ ...chapter, title: "另一章" }]), undefined);
    data.set([...data.keys()][0], "{");
    assert.equal(loadListening(book, [chapter]), undefined);
    clearListening(book.id);
    assert.equal(data.size, 0);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  }
});

test("句首按阅读视口定位，横屏双栏共享同一页", () => {
  assert.equal(cuePage(0,360,1),0);
  assert.equal(cuePage(390,360,1),1);
  assert.equal(cuePage(390,360,2),0);
  assert.equal(cuePage(760,360,2),2);
  assert.equal(cuePage(1100,360,2),2);
});

test("音色名称统一显示中文且保留自定义命名", () => {
  assert.equal(voiceLabel("hojo40","hojo_zh_f_01"),"中文女声 1");
  assert.equal(voiceLabel("hojo40","hojo_zh_f_02"),"中文女声 2");
  assert.equal(voiceLabel("system",""),"系统默认");
  assert.equal(voiceLabel("mimo","茉莉"),"茉莉");
});
