import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_TEST_WORD,
  DEFAULT_TEST_WORDS,
  truncateTestWord,
  verifyButtonLabel,
  verifyResultLabel,
} from "../src/lib/sourceTestLabels.ts";

test("source verification uses 诡秘之主 as the default title", () => {
  assert.equal(DEFAULT_TEST_WORD, "诡秘之主");
  assert.equal(DEFAULT_TEST_WORDS[0], "诡秘之主");
});

test("source titles longer than five characters end with an ellipsis", () => {
  assert.equal(truncateTestWord("诡秘之主"), "诡秘之主");
  assert.equal(truncateTestWord("诡秘之主二"), "诡秘之主二");
  assert.equal(truncateTestWord("诡秘之主第二部"), "诡秘之主第…");
  assert.equal(truncateTestWord("  斗破苍穹之大主宰  "), "斗破苍穹之…");
});

test("verification button and result labels include the truncated title", () => {
  assert.equal(verifyButtonLabel("诡秘之主"), "使用 诡秘之主 校验");
  assert.equal(verifyButtonLabel("诡秘之主第二部"), "使用 诡秘之主第… 校验");
  assert.equal(verifyResultLabel("诡秘之主", true), "使用诡秘之主校验通过");
  assert.equal(verifyResultLabel("诡秘之主第二部", false), "使用诡秘之主第…校验失败");
  assert.equal(verifyButtonLabel(""), "校验");
  assert.equal(verifyResultLabel("", true), "校验通过");
});
