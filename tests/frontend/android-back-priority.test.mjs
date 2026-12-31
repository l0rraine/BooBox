import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const activity = readFileSync(
  "src-tauri/gen/android/app/src/main/java/com/boobox/reader/MainActivity.kt",
  "utf8",
);

test("MainActivity 的返回回调排在 Wry 的 WebView 历史回调之后", () => {
  const create = activity.match(
    /override fun onWebViewCreate\(webView: WebView\)[\s\S]*?\n  \}/,
  )?.[0];
  assert.ok(create, "onWebViewCreate must exist");
  const superAt = create.indexOf("super.onWebViewCreate(webView)");
  const removeAt = create.indexOf("backCallback.remove()");
  const addAt = create.indexOf(
    "onBackPressedDispatcher.addCallback(this, backCallback)",
    removeAt,
  );
  assert.ok(
    superAt >= 0 && removeAt > superAt && addAt > removeAt,
    "Wry 的 setWebView 会先注册自己的 WebView 历史返回回调；这里必须把 backCallback 重新挂到栈顶",
  );
});

test("返回键统一走 onBackPressedDispatcher，不再绕过回调栈", () => {
  const dispatch = activity.match(
    /override fun dispatchKeyEvent\(event: KeyEvent\)[\s\S]*?\n  \}/,
  )?.[0];
  assert.ok(dispatch, "dispatchKeyEvent must exist");
  assert.match(dispatch, /onBackPressedDispatcher\.onBackPressed\(\)/);
  assert.doesNotMatch(
    dispatch,
    /backCallback\.handleOnBackPressed\(\)/,
    "直接调用 backCallback 会跳过 OnBackPressedDispatcher 的回调优先级，预测性返回仍会退回书架",
  );
});
