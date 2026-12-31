import test from "node:test";
import assert from "node:assert/strict";
import { lineInsets, mergeLineBoxes, measureReaderLines } from "../../src/lib/readerLines.ts";

test("紧凑排版的相邻字框轻微重叠时仍按独立行裁切", () => {
  const lines = mergeLineBoxes([
    { top: 0, bottom: 31 }, { top: 30.8, bottom: 61.8 }, { top: 61.6, bottom: 92.6 },
  ]);
  assert.equal(lines.length, 3);
  assert.equal(lines[0].bottom, lines[1].top);
  assert.equal(lines[1].bottom, lines[2].top);
  assert.equal(lineInsets(lines, 10, 70).top, lines[1].top - 10);
});

test("滚动测量以正文自身为原点，仅在字框超出行高时补足留白", (t) => {
  const body = { style: { lineHeight: "30.8px" } };
  const article = {
    getBoundingClientRect: () => ({ top: -126.5 }),
    querySelectorAll: () => [{ tagName: "P" }],
  };
  const original = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  globalThis.getComputedStyle = el => el.style;
  globalThis.document = { createRange: () => ({
    selectNodeContents() {},
    getClientRects() {
      return [0, 1].map(i => {
        const top = -120.5 + i * parseFloat(body.style.lineHeight);
        return { top, bottom: top + 31, height: 31, width: 240 };
      });
    },
  }) };
  assert.deepEqual(measureReaderLines(article, body), [{ top: 5, bottom: 38 }, { top: 38, bottom: 71 }]);
  assert.equal(body.style.lineHeight, "33px");
  body.style.lineHeight = "42px";
  assert.deepEqual(measureReaderLines(article, body)[1], { top: 47, bottom: 80 });
  assert.equal(body.style.lineHeight, "42px");
});

test("滚动裁剪按整行处理混合字体、段间距和小数像素", () => {
  const lines = mergeLineBoxes([
    {top: 12, bottom: 31}, {top: 10.25, bottom: 29.5},
    {top: 43, bottom: 64.5}, {top: 95, bottom: 116.75},
  ]);
  assert.equal(lines.length, 3);
  assert.deepEqual(lineInsets(lines, 10.25, 106.5), {top: 0, bottom: 0});
  assert.deepEqual(lineInsets(lines, 20, 85), {top: 11, bottom: 10});
  assert.deepEqual(lineInsets(lines, 32, 55), {top: 0, bottom: 0});
  assert.deepEqual(lineInsets([], 0, 700), {top: 0, bottom: 0});
});

test("任意滚动位置只隐藏不完整的行，不漏掉完整行", () => {
  const lines = Array.from({length: 120}, (_, i) => ({
    top: i * 36.5 + Math.floor(i / 3) * 19,
    bottom: i * 36.5 + Math.floor(i / 3) * 19 + 27.25,
  }));
  for (let y = 0; y < 4500; y += 1.25) {
    const height = 635;
    const {top, bottom} = lineInsets(lines, y, height);
    for (const line of lines) {
      const full = line.top >= y && line.bottom <= y + height;
      const visible = line.bottom > y + top && line.top < y + height - bottom;
      assert.equal(visible, full);
    }
  }
});
