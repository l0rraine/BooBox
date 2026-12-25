import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const LIGHT_PAGE = "#F6F4EF";
const DARK_PAGE = "#0F1012";

const androidBundle = buildSync({
  entryPoints: ["src/lib/android.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "android",
}).outputFiles[0].text;

const storeBundle = buildSync({
  entryPoints: ["src/store/app.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "appStore",
  external: ["zustand", "@/lib/customFonts", "@/lib/api", "@/lib/android", "./toast"],
}).outputFiles[0].text;

function computedColor(value) {
  const hex = String(value).trim().match(/^#([0-9a-f]{6})$/i);
  if (!hex) return String(value).trim();
  const n = Number.parseInt(hex[1], 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

function createPhone() {
  let systemDark = false;
  let settings = { theme: "light", ttsProvider: "system", fontFamily: "serif" };
  const native = [];
  const systemListeners = new Set();
  const classes = new Set();
  const meta = { attrs: {}, setAttribute(name, value) { this.attrs[name] = value; } };
  const style = {
    values: new Map(),
    colorScheme: "",
    setProperty(name, value) { this.values.set(name, value); },
    getPropertyValue(name) { return this.values.get(name) ?? ""; },
  };
  const root = { dataset: {}, style };
  const body = {
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    appendChild(node) { return node; },
  };
  const document = {
    documentElement: root,
    body,
    createElement() { return { style: { color: "" }, remove() {} }; },
    querySelector(selector) {
      return selector.includes('meta[name="theme-color"]') ? meta : null;
    },
  };
  function getComputedStyle(element) {
    if (element === root) {
      return {
        getPropertyValue(name) {
          if (name === "--ux-page") return root.dataset.theme === "dark" ? DARK_PAGE : LIGHT_PAGE;
          return style.getPropertyValue(name);
        },
      };
    }
    return { color: computedColor(element.style.color) };
  }
  const bridge = {
    setStatusBarHidden(hidden) { native.push({ type: "hidden", hidden }); },
    setStatusBarLightBackground(light) { native.push({ type: "light", light }); },
    statusBarHeight() { return 72; },
  };
  const matchMedia = {
    get matches() { return systemDark; },
    addEventListener(type, fn) { if (type === "change") systemListeners.add(fn); },
    removeEventListener(type, fn) { if (type === "change") systemListeners.delete(fn); },
  };
  const window = {
    __BBAndroidUi: bridge,
    devicePixelRatio: 3,
    matchMedia: () => matchMedia,
    getComputedStyle,
  };
  const api = {
    async getSettings() { return { ...settings }; },
    async saveSettings(next) { settings = { ...next }; return { ...settings }; },
    async getBookshelf() { return []; },
    async listSources() { return []; },
    async getOverview() { return {}; },
  };
  const ctx = vm.createContext({ window, document, navigator: { userAgent: "Android" } });
  vm.runInContext(androidBundle, ctx);
  const android = ctx.android;
  ctx.require = (id) => {
    if (id === "zustand") {
      return {
        create(init) {
          let state;
          const set = (change) => {
            Object.assign(state, typeof change === "function" ? change(state) : change);
          };
          const get = () => state;
          state = init(set, get);
          return { getState: get, setState: set };
        },
      };
    }
    if (id === "@/lib/android") return android;
    if (id === "@/lib/customFonts") return { customFontIdOf: () => "", loadCustomFont() {} };
    if (id === "@/lib/api") return { api };
    if (id === "./toast") return { defaultSettings: { theme: "light" } };
    throw new Error(`Unexpected require: ${id}`);
  };
  vm.runInContext(storeBundle, ctx);
  return {
    android,
    store: ctx.appStore.useAppStore,
    app: ctx.appStore,
    native,
    root,
    body,
    meta,
    setSettings(next) { settings = { ...next }; },
    setSystemDark(next) {
      systemDark = next;
      for (const fn of [...systemListeners]) fn({ matches: next });
    },
  };
}

const lastLightCall = (phone) => phone.native.filter((call) => call.type === "light").at(-1)?.light;

test("启动时按已保存的深色主题刷新 Android 状态栏留白和图标明暗", async () => {
  const phone = createPhone();
  phone.setSettings({ theme: "dark", ttsProvider: "system", fontFamily: "serif" });
  // main.tsx 在异步读取设置之前先按默认浅色主题初始化。
  phone.android.initStatusBar();
  assert.equal(phone.root.style.getPropertyValue("--android-status-bar-bg"), LIGHT_PAGE);
  assert.equal(lastLightCall(phone), true);

  await phone.store.getState().loadSettings();
  assert.equal(phone.root.dataset.theme, "dark");
  assert.equal(phone.store.getState().resolvedTheme, "dark");
  assert.equal(
    phone.root.style.getPropertyValue("--android-status-bar-bg"),
    DARK_PAGE,
    "深色主题加载后状态栏留白不能停在启动时的浅色",
  );
  assert.equal(lastLightCall(phone), false, "深色底上应改用浅色状态栏图标");
});

test("设置页切换深色/浅色时同步 Android 状态栏", async () => {
  const phone = createPhone();
  phone.android.initStatusBar();
  await phone.store.getState().loadSettings();
  assert.equal(lastLightCall(phone), true);

  await phone.store.getState().persistSettings({ theme: "dark" });
  assert.equal(phone.root.dataset.theme, "dark");
  assert.equal(phone.store.getState().resolvedTheme, "dark");
  assert.equal(phone.root.style.getPropertyValue("--android-status-bar-bg"), DARK_PAGE);
  assert.equal(lastLightCall(phone), false);

  await phone.store.getState().persistSettings({ theme: "light" });
  assert.equal(phone.root.dataset.theme, "light");
  assert.equal(phone.store.getState().resolvedTheme, "light");
  assert.equal(phone.root.style.getPropertyValue("--android-status-bar-bg"), LIGHT_PAGE);
  assert.equal(lastLightCall(phone), true);
});

test("跟随系统时系统切换深浅色也会同步 Android 状态栏", async () => {
  const phone = createPhone();
  phone.setSettings({ theme: "system", ttsProvider: "system", fontFamily: "serif" });
  phone.setSystemDark(true);
  const cleanup = phone.app.setupSystemThemeListener();
  phone.android.initStatusBar();
  await phone.store.getState().loadSettings();
  assert.equal(phone.root.dataset.theme, "dark");
  assert.equal(phone.store.getState().resolvedTheme, "dark");
  assert.equal(phone.root.style.getPropertyValue("--android-status-bar-bg"), DARK_PAGE);
  assert.equal(lastLightCall(phone), false);

  phone.setSystemDark(false);
  assert.equal(phone.root.dataset.theme, "light");
  assert.equal(phone.store.getState().resolvedTheme, "light");
  assert.equal(phone.root.style.getPropertyValue("--android-status-bar-bg"), LIGHT_PAGE);
  assert.equal(lastLightCall(phone), true);
  cleanup();
});

test("阅读页自己的桌面底色不会被主题同步覆盖", () => {
  const phone = createPhone();
  phone.android.initStatusBar();
  phone.android.setStatusBarBackground("#F5EFE2");
  const callsBefore = phone.native.length;
  phone.body.classList.add("reader-active");
  phone.root.dataset.theme = "dark";

  phone.android.syncStatusBarWithTheme();
  assert.equal(phone.root.style.getPropertyValue("--android-status-bar-bg"), "#F5EFE2");
  assert.equal(phone.native.length, callsBefore);
});

test("旧版本保存的夜间纸色加载为日间，外观模式保持原样", async () => {
  const phone = createPhone();
  phone.setSettings({ theme: "light", readerTheme: "night", ttsProvider: "system" });
  await phone.store.getState().loadSettings();
  assert.equal(phone.store.getState().settings.readerTheme, "paper");
  assert.equal(phone.store.getState().resolvedTheme, "light");
});
