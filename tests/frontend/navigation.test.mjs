import assert from "node:assert/strict";
import test from "node:test";
import { backFromReader, fallbackBackPath, goBack, readerFrom } from "../../src/lib/backNavigation.ts";

test("阅读页左上角返回详情，再返回时回到原入口", (t) => {
  const history = { state: { idx: 0 } };
  globalThis.window = { history };
  t.after(() => { delete globalThis.window; });
  for (const [origin, previous, state] of [
    ["/", "/", null],
    ["/search?q=书", "/book/a", readerFrom("/book/a").state],
    ["/book/b", "/book/b", readerFrom("/book/b").state],
    ["/settings", "/settings", readerFrom("/settings").state],
  ]) {
    const stack = origin === previous ? [origin] : [origin, previous];
    stack.push("/read/a");
    history.state.idx = stack.length - 1;
    function navigate(to, options) {
      if (to === -1) stack.pop();
      else if (options?.replace) stack[stack.length - 1] = to;
      else stack.push(to);
      history.state.idx = stack.length - 1;
    }
    backFromReader(navigate, "a", state);
    assert.equal(stack.at(-1), "/book/a");
    goBack(navigate, "/");
    assert.deepEqual(stack, [origin]);
  }
});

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
