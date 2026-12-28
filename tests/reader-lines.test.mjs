import test from "node:test";
import assert from "node:assert/strict";
import { lineInsets, mergeLineBoxes } from "../src/lib/readerLines.ts";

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
