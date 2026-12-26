import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync("src/index.css", "utf8");
const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, "");
const detailSource = readFileSync("src/pages/BookDetail.tsx", "utf8");

test("Radix 弹窗锁滚动时仍保留 Android 状态栏留白，顶部返回栏不会被顶到状态栏后面", () => {
  assert.match(cssCode, /body\s*\{[^}]*padding-top:\s*var\(--android-status-bar,\s*0px\);/);
  const locked = cssCode.match(/body\[data-scroll-locked\]\s*\{([^}]*)\}/)?.[1];
  assert.ok(locked, "scroll-locked body rule must exist");
  assert.match(
    locked,
    /padding-top:\s*var\(--android-status-bar,\s*0px\)\s*!important;/,
    "否则 react-remove-scroll 注入的 padding-top:0 会覆盖安全区，弹窗打开时整页上移",
  );
});

test("书籍详情右上角的移出入口使用垃圾桶图标，与搜索预览一致", () => {
  const header = detailSource.match(/<div className="mb-3 flex items-center justify-between gap-2">[\s\S]*?<\/div>/)?.[0];
  assert.ok(header, "book detail header row must exist");
  assert.match(header, /aria-label="移出书架"/);
  assert.match(header, /<Trash2\s/);
  assert.doesNotMatch(header, /BookmarkCheck/);
});
