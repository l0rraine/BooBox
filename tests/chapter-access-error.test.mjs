import assert from "node:assert/strict";
import test from "node:test";
import { cleanError, loginRequiredMessage, webPreviewMessage } from "../src/lib/utils.ts";

test("chapter access errors are routed to the right reader action", () => {
  assert.equal(loginRequiredMessage("Error: bb-login::请先登录"), "请先登录");
  assert.equal(loginRequiredMessage("bb-web-preview::仅提供试读"), null);
  assert.equal(webPreviewMessage("Error: bb-web-preview::仅提供试读"), "仅提供试读");
  assert.equal(webPreviewMessage("bb-login::请先登录"), null);
  assert.equal(cleanError("bb-web-preview::仅提供试读"), "仅提供试读");
  assert.equal(cleanError("bb-login::请先登录"), "请先登录");
  assert.equal(cleanError("Error: 普通错误"), "普通错误");
});
