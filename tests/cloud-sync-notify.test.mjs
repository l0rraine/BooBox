import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: ["src/lib/cloudSync.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "cloud",
  external: ["@/lib/api", "@/lib/types", "@/store/toast"],
}).outputFiles[0].text;

function report(over = {}) {
  return {
    booksAdded: 0,
    booksUpdated: 0,
    booksDeleted: 0,
    sourcesAdded: 0,
    sourcesUpdated: 0,
    sourcesDeleted: 0,
    booksDeletedNames: [],
    sourcesDeletedNames: [],
    orphanedBooks: [],
    booksSkipped: [],
    ...over,
  };
}

function load(syncResult) {
  const toasts = [];
  const calls = [];
  const ctx = vm.createContext({
    console,
    require(id) {
      if (id === "@/lib/api") {
        return { api: { cloudSync: (force) => { calls.push(force); return Promise.resolve(syncResult); } } };
      }
      if (id === "@/store/toast") {
        return {
          toast: {
            info(title, description, options) { toasts.push({ kind: "info", title, description, options }); },
          },
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    },
  });
  vm.runInContext(bundle, ctx);
  return { cloud: ctx.cloud, toasts, calls };
}

test("云端较新（只增改）时提示「云端存档较新，已自动更新」，不询问", () => {
  const t = load({ changed: true, report: report({ booksAdded: 2, sourcesUpdated: 1 }) });
  t.cloud.notify(report({ booksAdded: 2, sourcesUpdated: 1 }));

  assert.equal(t.toasts.length, 1);
  assert.equal(t.toasts[0].title, "云端存档较新，已自动更新");
  assert.match(t.toasts[0].description, /新增 2 项/);
  assert.match(t.toasts[0].description, /更新 1 项/);
  assert.equal(t.toasts[0].options, undefined, "没有可展开条目时不该带 details");
});

test("云端删了东西时优先说删除，并列出具体条目", () => {
  const t = load({ changed: true, report: null });
  t.cloud.notify(
    report({
      booksDeleted: 1,
      booksAdded: 1,
      booksDeletedNames: ["诡秘之主"],
      orphanedBooks: ["起点：宿命之环"],
    }),
  );

  assert.equal(t.toasts.length, 1);
  assert.equal(t.toasts[0].title, "云端已同步，跟随云端删除了 1 本书");
  const labels = [...t.toasts[0].options.details].map((d) => d.label);
  assert.deepEqual(labels, ["已删除书籍：诡秘之主", "失去书源：起点：宿命之环"]);
});

test("什么都没变时一个字都不说", () => {
  const t = load({ changed: false, report: null });
  t.cloud.notify(report());
  assert.deepEqual(t.toasts, []);
});

test("只有书因缺书源被跳过时也要说，不能静默吞掉", () => {
  const t = load({ changed: false, report: null });
  t.cloud.notify(report({ booksSkipped: ["某书：本地没有对应书源"] }));

  assert.equal(t.toasts.length, 1);
  assert.equal(t.toasts[0].title, "云端同步时有书未能导入");
  assert.equal(t.toasts[0].options.details[0].label, "未同步：某书：本地没有对应书源");
});

test("syncWithCloud 把后端报告交给提示，并把 changed 回传给调用方", async () => {
  const merged = report({ booksUpdated: 3 });
  const t = load({ changed: true, report: merged });

  assert.equal(await t.cloud.syncWithCloud(true), true);
  assert.deepEqual(t.calls, [true]);
  assert.equal(t.toasts.length, 1);
  assert.equal(t.toasts[0].title, "云端存档较新，已自动更新");

  const quiet = load({ changed: false, report: null });
  assert.equal(await quiet.cloud.syncWithCloud(false), false);
  assert.deepEqual(quiet.toasts, []);
});
