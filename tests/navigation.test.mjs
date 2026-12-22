import assert from "node:assert/strict";
import test from "node:test";
import { fallbackBackPath } from "../src/lib/backNavigation.ts";

test("Android 返回在没有站内历史时逐级回到书架", () => {
  assert.equal(fallbackBackPath("/read/book-1"), "/book/book-1");
  assert.equal(fallbackBackPath("/book/book-1"), "/");
  assert.equal(fallbackBackPath("/preview"), "/search");
  assert.equal(fallbackBackPath("/sources/src-1"), "/sources");
  assert.equal(fallbackBackPath("/sources"), "/");
  assert.equal(fallbackBackPath("/settings/tts"), "/settings");
  assert.equal(fallbackBackPath("/settings"), "/");
  assert.equal(fallbackBackPath("/search"), "/");
  assert.equal(fallbackBackPath("/unknown"), "/");
});
