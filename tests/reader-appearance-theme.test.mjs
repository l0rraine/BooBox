import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: ["src/lib/readerTheme.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "readerTheme",
}).outputFiles[0].text;
const ctx = vm.createContext({});
vm.runInContext(bundle, ctx);
const { resolveReaderThemeClass, normalizeReaderPaperTheme } = ctx.readerTheme;

const readerSource = readFileSync("src/pages/Reader.tsx", "utf8");
const settingsSource = readFileSync("src/pages/Settings.tsx", "utf8");

test("外观为深色时阅读器直接使用原有夜间配色，不论保存了哪档浅色纸色", () => {
  for (const paper of ["paper", "sepia", "green", "night", null, undefined]) {
    assert.equal(resolveReaderThemeClass(paper, "dark"), "reader-night");
  }
});

test("浅色外观下按保存的纸色取日间/羊皮纸/护眼，旧 night 回落日间", () => {
  assert.equal(resolveReaderThemeClass("paper", "light"), "reader-paper");
  assert.equal(resolveReaderThemeClass("sepia", "light"), "reader-sepia");
  assert.equal(resolveReaderThemeClass("green", "light"), "reader-green");
  assert.equal(resolveReaderThemeClass("night", "light"), "reader-paper");
  assert.equal(resolveReaderThemeClass(undefined, "light"), "reader-paper");
  assert.equal(resolveReaderThemeClass("unknown", "light"), "reader-paper");
});

test("旧纸色归一化保留羊皮纸/护眼，夜间归为日间", () => {
  assert.equal(normalizeReaderPaperTheme("sepia"), "sepia");
  assert.equal(normalizeReaderPaperTheme("green"), "green");
  assert.equal(normalizeReaderPaperTheme("paper"), "paper");
  assert.equal(normalizeReaderPaperTheme("night"), "paper");
  assert.equal(normalizeReaderPaperTheme(null), "paper");
});

test("阅读器和设置页的可选纸色里都不再出现夜间", () => {
  const readerOptions = readerSource.match(/const themeOptions:[\s\S]*?\n\];/)?.[0];
  assert.ok(readerOptions, "Reader themeOptions must exist");
  for (const value of ["paper", "sepia", "green"]) {
    assert.match(readerOptions, new RegExp(`value: "${value}"`));
  }
  assert.doesNotMatch(readerOptions, /night|夜间/);

  const settingsOptions = settingsSource.match(/const PAPER_THEMES:[\s\S]*?\n\];/)?.[0];
  assert.ok(settingsOptions, "Settings PAPER_THEMES must exist");
  for (const value of ["paper", "sepia", "green"]) {
    assert.match(settingsOptions, new RegExp(`value: "${value}"`));
  }
  assert.doesNotMatch(settingsOptions, /night|夜间/);
});

test("阅读器接入外观解析结果，阅读页切换实际配色时同步刷新状态栏", () => {
  assert.match(
    readerSource,
    /const resolvedTheme = useAppStore\(\(s\) => s\.resolvedTheme\)/
  );
  assert.match(
    readerSource,
    /const readerThemeClass = resolveReaderThemeClass\(settings\.readerTheme, resolvedTheme\)/
  );
  assert.match(readerSource, /\}, \[readerThemeClass, visible\]\);/);
});
