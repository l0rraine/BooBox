import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: ["src/store/search.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "searchStore",
  external: ["@/*", "zustand"],
}).outputFiles[0].text;

const timing = (sourceId, count) => ({
  needsVerification: false,
  sourceId,
  sourceName: sourceId,
  ms: 12,
  count,
  error: null,
});

const item = (sourceId) => ({
  sourceId,
  sourceName: sourceId,
  bookUrl: "https://example.com/" + sourceId,
  name: "示例书",
  author: "作者",
  cover: "",
  kind: "都市",
  wordCount: "",
  lastChapter: "第 10 章",
  intro: "",
});

function loadStore() {
  let release;
  let lastOptions;
  const saved = [];
  const api = {
    searchBooks(keyword, sourceId, options) {
      lastOptions = options;
      // 第一本书源已经返回，第二本要等 release 后才返回。
      options.onProgress({
        done: 1,
        total: 2,
        timing: timing("src-1", 1),
        items: [item("src-1")],
      });
      return new Promise((resolve) => {
        release = () => {
          options.onProgress({
            done: 2,
            total: 2,
            timing: timing("src-0", 1),
            items: [item("src-0")],
          });
          resolve({
            timings: [timing("src-0", 1), timing("src-1", 1)],
            items: [item("src-0"), item("src-1")],
          });
        };
      });
    },
    cancelSearchBooks() {
      return Promise.resolve();
    },
  };
  const ctx = vm.createContext({
    require(id) {
      if (id === "zustand") {
        return {
          create(init) {
            const state = { ...init() };
            return {
              getState: () => state,
              setState(change) {
                Object.assign(state, typeof change === "function" ? change(state) : change);
              },
            };
          },
        };
      }
      if (id === "@/lib/api") return { api };
      if (id === "@/lib/backgroundActivity") {
        return { setBackgroundActivity() {}, updateBackgroundActivity() {} };
      }
      if (id === "@/lib/searchCache") {
        return { saveSearchItems(keyword, items) { saved.push({ keyword, items }); } };
      }
      if (id === "@/lib/utils") return { cleanError: (error) => String(error) };
      if (id === "@/store/toast") {
        return { toast: { info() {}, error() {}, success() {} } };
      }
      throw new Error("Unexpected require: " + id);
    },
  });
  vm.runInContext(bundle, ctx);
  return {
    store: ctx.searchStore,
    saved,
    release: () => release(),
    progress: (event) => lastOptions.onProgress(event),
  };
}

test("全量搜索逐个书源返回时即时写入结果，不必等全部书源结束", async () => {
  const { store, saved, release } = loadStore();
  const pending = store.searchAll("示例书", 2);

  let state = store.useSearchSession.getState();
  assert.equal(state.loading, true);
  assert.equal(state.lastQuery, "示例书");
  assert.equal(state.completed, 1);
  assert.equal(state.total, 2);
  assert.deepEqual(Array.from(state.timings, (t) => t.sourceId), ["src-1"]);
  assert.deepEqual(Array.from(state.items, (t) => t.sourceId), ["src-1"]);
  assert.equal(saved.length, 0, "搜索完成前不写缓存");

  release();
  await pending;
  state = store.useSearchSession.getState();
  assert.equal(state.loading, false);
  assert.deepEqual(Array.from(state.timings, (t) => t.sourceId), ["src-0", "src-1"]);
  assert.deepEqual(Array.from(state.items, (t) => t.sourceId), ["src-0", "src-1"]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].keyword, "示例书");
});

test("忽略首尾空格，清空输入后退出搜索结果并重置滚动位置", async () => {
  const { store, release } = loadStore();
  const pending = store.searchAll("示例书", 2);
  release();
  await pending;
  store.searchScroll.top = 120;
  store.editSearch(" 示例书 ");
  assert.equal(store.useSearchSession.getState().items.length, 2);
  assert.equal(store.searchScroll.top, 120);
  store.editSearch("");
  const state = store.useSearchSession.getState();
  assert.equal(state.keyword, "");
  assert.equal(state.lastQuery, "");
  assert.equal(state.items.length, 0);
  assert.equal(store.searchScroll.top, 0);
});

test("修改关键词后立即恢复本地匹配，忽略旧搜索迟到的结果", async () => {
  const { store, saved, release } = loadStore();
  const pending = store.searchAll("示例书", 2);
  store.editSearch("新书");
  assert.equal(store.useSearchSession.getState().loading, false);
  assert.equal(store.useSearchSession.getState().lastQuery, "");
  release();
  await pending;
  const state = store.useSearchSession.getState();
  assert.equal(state.keyword, "新书");
  assert.equal(state.items.length, 0);
  assert.equal(state.timings.length, 0);
  assert.equal(saved.length, 0);
});

test("同一书源重复上报时替换旧结果，不会产生重复条目", async () => {
  const { store, release, progress } = loadStore();
  const pending = store.searchAll("示例书", 2);
  assert.equal(store.useSearchSession.getState().items.length, 1);

  progress({
    done: 1,
    total: 2,
    timing: timing("src-1", 2),
    items: [item("src-1"), { ...item("src-1"), bookUrl: "https://example.com/src-1/2" }],
  });

  const state = store.useSearchSession.getState();
  assert.equal(state.items.length, 2);
  assert.equal(state.timings.length, 1);
  assert.equal(state.timings[0].count, 2);
  assert.equal(store.useSearchSession.getState().completed, 1);

  release();
  await pending;
});
