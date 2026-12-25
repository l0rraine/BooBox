import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const toastSource = readFileSync("src/components/Toast.tsx", "utf8");
const appSource = readFileSync("src/App.tsx", "utf8");
const detailSource = readFileSync("src/pages/BookDetail.tsx", "utf8");

test("搜索预览页的提示从「返回搜索」那一行下方出现", () => {
  const viewport = toastSource.match(/export function ToastViewport\(\)[\s\S]*?\n\}/)?.[0];
  assert.ok(viewport, "ToastViewport must exist");
  assert.match(viewport, /const \{ pathname \} = useLocation\(\);/);
  assert.match(viewport, /pathname === "\/preview"/);
  const classes = viewport.match(/clearBackBar\s*\?\s*"([^"]+)"\s*:\s*"([^"]+)"/);
  assert.ok(classes, "preview placement must differ from the default");
  const [, previewClass, defaultClass] = classes;
  assert.match(
    previewClass,
    /top-\[max\(calc\(var\(--android-status-bar,0px\)\+60px\),calc\(env\(safe-area-inset-top,0px\)\+60px\)\)\] md:top-\[84px\]/,
    "窄屏要在 36px 返回栏 + 上下留白之外再开始显示提示，桌面端也要让开这一行",
  );
  assert.match(defaultClass, /\+14px/);
  assert.match(defaultClass, /md:top-5/);
});

test("ToastViewport 位于 HashRouter 内，路由变化能立即更新提示位置", () => {
  assert.match(appSource, /<ToastViewport \/>\s*<\/HashRouter>/);
});

test("搜索预览加入书架只由弹层确认，不再叠一条会挡住返回栏的顶部成功提示", () => {
  const addToShelf = detailSource.match(/const addToShelf = async \(\) => \{[\s\S]*?\n  \};/)?.[0];
  assert.ok(addToShelf, "addToShelf must exist");
  assert.doesNotMatch(addToShelf, /toast\.success\(/);
  assert.match(addToShelf, /setAddOpen\(true\)/);
});
