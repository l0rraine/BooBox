import assert from "node:assert/strict";
import test from "node:test";
import { friendlyToastError } from "../../src/lib/errorToast.ts";

test("release 下把网络 / 超时等原始报错换成能看懂的说明", () => {
  const network = friendlyToastError(
    "Error: error sending request for url (https://example.com/search?q=abc): connection closed before message completed\n    at invoke (http://tauri.localhost/assets/index.js:1:234)",
  );
  assert.equal(network, "网络连接失败，请检查网络后重试");

  const timeout = friendlyToastError("请求失败（https://example.com）：请求超时 deadline has elapsed");
  assert.equal(timeout, "请求超时，请检查网络后重试");
});

test("release 下保留报错原因，但去掉 URL 与字节数", () => {
  assert.equal(
    friendlyToastError("请求失败（https://example.com/api?token=abc）：HTTP 503（2048 字节）"),
    "站点暂时不可用（HTTP 503），请稍后重试",
  );
  assert.equal(
    friendlyToastError("请求失败（https://example.com/book）：HTTP 404（321 字节）"),
    "内容不存在或已下架（HTTP 404）",
  );
  assert.equal(
    friendlyToastError("请求失败：https://example.com/book：HTTP 502"),
    "请求失败：站点暂时不可用（HTTP 502），请稍后重试",
  );
  assert.equal(
    friendlyToastError("请求失败 https://example.com/book：HTTP 503"),
    "站点暂时不可用（HTTP 503），请稍后重试",
  );
});

test("release 下不展示堆栈、HTML 和长串代码", () => {
  const html = friendlyToastError(
    '<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body><div class="error">nginx</div></body></html>',
  );
  assert.ok(html.length < 40);
  assert.doesNotMatch(html, /[<>]|DOCTYPE|nginx/i);

  const stack = friendlyToastError(
    "TypeError: Cannot read properties of undefined (reading 'map')\n    at BookDetail (http://localhost:1420/src/BookDetail.tsx:10:2)\n    at renderWithHooks (react-dom.development.js:1:2)",
  );
  assert.equal(stack, "内容处理失败，请稍后重试");
  assert.doesNotMatch(stack, /TypeError|BookDetail|react-dom|:\\d+/);
});

test("release 下把日期入库 / 文件 / 存储等系统错误转成用户提示", () => {
  assert.equal(friendlyToastError("UNIQUE constraint failed: books.id"), "本地数据读写失败，请稍后重试");
  assert.equal(friendlyToastError("database is locked"), "本地数据读写失败，请稍后重试");
  assert.equal(friendlyToastError("No such file or directory (os error 2)"), "文件不存在或已被移动，请重新选择");
  assert.equal(friendlyToastError("Permission denied (os error 13)"), "没有访问权限，请检查系统设置");
  assert.equal(friendlyToastError("No space left on device (os error 28)"), "设备存储空间不足，请清理后重试");
});

test("release 下清理后的报错仍保留上下文前缀", () => {
  assert.equal(
    friendlyToastError("第 3 本书：error sending request for url (https://example.com): timed out"),
    "第 3 本书：请求超时，请检查网络后重试",
  );
  assert.equal(
    friendlyToastError("更新分类「玄幻」：请求失败（https://example.com/a）：HTTP 500（12 字节）"),
    "更新分类「玄幻」：站点暂时不可用（HTTP 500），请稍后重试",
  );
});

test("简短的说明原样保留，过长时截断；空错误给兜底提示", () => {
  assert.equal(friendlyToastError("目录正在刷新，请稍后再试"), "目录正在刷新，请稍后再试");
  assert.equal(friendlyToastError("校验超时（45 秒）"), "校验超时（45 秒）");

  const long = friendlyToastError("站点暂时无法完成这个操作，" + "请稍后再试。".repeat(30));
  assert.ok(long.endsWith("…"));
  assert.ok(Array.from(long).length <= 96);

  assert.equal(friendlyToastError(""), "操作失败，请稍后重试");
  assert.equal(friendlyToastError(undefined), "操作失败，请稍后重试");
  assert.equal(friendlyToastError("Error: "), "操作失败，请稍后重试");
});

test("开发模式保留原始报错，便于定位问题", () => {
  assert.equal(
    friendlyToastError("请求失败（https://example.com）：HTTP 500", false),
    "请求失败（https://example.com）：HTTP 500",
  );
});
