import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: ["src/store/sourceTests.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "tests",
  external: ["@/*", "./app", "./toast", "zustand"],
}).outputFiles[0].text;

function storageOf(initial) {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    key(index) {
      return [...data.keys()][index] ?? null;
    },
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
  };
}

function loadStore(initial) {
  const localStorage = storageOf(initial);
  const ctx = vm.createContext({
    localStorage,
    performance: { now: () => 0 },
    window: { setTimeout() {}, clearTimeout() {} },
    require: () => ({
      create(init) {
        const state = init();
        return {
          getState: () => state,
          setState(change) {
            Object.assign(state, typeof change === "function" ? change(state) : change);
          },
        };
      },
      useAppStore: {
        getState: () => ({ sources: [], settings: { timeoutMs: 30000 } }),
        setState() {},
      },
      api: {},
      toast: { info() {}, error() {}, success() {} },
      cleanError: (error) => String(error),
    }),
  });
  vm.runInContext(bundle, ctx);
  return { tests: ctx.tests, localStorage };
}

test("a fresh store defaults to 诡秘之主", () => {
  const { tests, localStorage } = loadStore({});
  assert.deepEqual([...tests.useTests.getState().words], ["诡秘之主", "斗破苍穹"]);
  assert.equal(tests.keywordFor("new-source"), "诡秘之主");
  assert.equal(localStorage.getItem("test-words-default:guimi"), "1");
});

test("old default title state migrates once to 诡秘之主", () => {
  const { tests, localStorage } = loadStore({
    "test-words": JSON.stringify(["斗破苍穹", "诡秘之主"]),
    "manual-word:old-default": JSON.stringify("斗破苍穹"),
    "manual-word:custom": JSON.stringify("其他书名"),
  });
  assert.deepEqual([...tests.useTests.getState().words], ["诡秘之主", "斗破苍穹"]);
  assert.equal(tests.keywordFor("old-default"), "诡秘之主");
  assert.equal(tests.keywordFor("custom"), "其他书名");
  assert.equal(tests.keywordFor("new-source"), "诡秘之主");
  assert.equal(localStorage.getItem("manual-word:old-default"), JSON.stringify("诡秘之主"));
  assert.equal(localStorage.getItem("manual-word:custom"), JSON.stringify("其他书名"));
});

test("a completed migration does not overwrite a later title choice", () => {
  const { tests } = loadStore({
    "test-words-default:guimi": "1",
    "test-words": JSON.stringify(["宿命之环", "诡秘之主"]),
    "manual-word:current": JSON.stringify("宿命之环"),
  });
  assert.deepEqual([...tests.useTests.getState().words], ["宿命之环", "诡秘之主"]);
  assert.equal(tests.keywordFor("current"), "宿命之环");
});
