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

function load(sources) {
  const nativeActive = [];
  const nativeStatus = [];
  const pending = [];
  const ctx = vm.createContext({
    console: { warn() {} },
    performance: { now: () => 0 },
    window: { setTimeout() { return 1; }, clearTimeout() {} },
    localStorage: { getItem: () => null, setItem() {} },
    require: () => ({
       create(init) {
         let state;
         const set = (change) => {
           Object.assign(state, typeof change === "function" ? change(state) : change);
         };
         const get = () => state;
         state = init(set, get);
         return { getState: get, setState: set };
       },
      useAppStore: {
        getState: () => ({ sources, settings: { timeoutMs: 30000 } }),
        setState() {},
      },
      api: {
        testSource() {
          return new Promise((resolve, reject) => pending.push({ resolve, reject }));
        },
      },
      toast: { info() {}, error() {}, success() {} },
      cleanError: (error) => String(error),
      setBackgroundTaskActive(active) { nativeActive.push(active); },
      updateBackgroundTaskStatus(title, detail, done, total) {
        nativeStatus.push({ title, detail, done, total });
      },
    }),
  });
  vm.runInContext(bundle, ctx);
  return { tests: ctx.tests, nativeActive, nativeStatus, pending };
}

const result = (ok = true) => ({
  ok,
  steps: [],
  summary: ok ? "通过" : "失败",
  keyword: "书名",
  totalMs: 10,
  sampleCover: null,
  sampleAuthor: null,
  sampleIntro: null,
  chapterSample: null,
});

async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

test("the batch queue keeps one native keep-alive until every source finishes", async () => {
  const t = load([
    { id: "a", name: "A", rule: {} },
    { id: "b", name: "B", rule: {} },
  ]);
  const run = t.tests.verifyAll();
  assert.deepEqual(t.nativeActive, [true]);
  assert.equal(t.pending.length, 1);
  assert.equal(t.nativeStatus.at(-1).title, "检测全部书源");

  t.pending[0].resolve(result());
  await flush();
  assert.deepEqual(t.nativeActive, [true], "must not stop between two sources");
  assert.equal(t.pending.length, 2);
  assert.equal(t.nativeStatus.at(-1).done, 1);

  t.pending[1].resolve(result());
  await run;
  assert.deepEqual(t.nativeActive, [true, false]);
  assert.equal(t.tests.useTests.getState().total, 0);
});

test("a failed source does not drop the batch keep-alive before the next source", async () => {
  const t = load([
    { id: "a", name: "A", rule: {} },
    { id: "b", name: "B", rule: {} },
  ]);
  const run = t.tests.verifyAll();
  t.pending[0].reject(new Error("网络错误"));
  await flush();
  assert.deepEqual(t.nativeActive, [true]);
  assert.equal(t.pending.length, 2);

  t.pending[1].resolve(result());
  await run;
  assert.deepEqual(t.nativeActive, [true, false]);
  assert.equal(t.tests.useTests.getState().total, 0);
});

test("a manual single-source check still works without entering the batch queue", async () => {
  const t = load([{ id: "a", name: "A", rule: {} }]);
  const run = t.tests.verifySource("a", "书名");
  t.pending[0].resolve(result());
  assert.equal((await run).ok, true);
  assert.deepEqual(t.nativeActive, []);
  assert.equal(t.tests.useTests.getState().manual, false);
});
