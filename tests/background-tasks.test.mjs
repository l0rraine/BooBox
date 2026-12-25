import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: ["src/store/backgroundTasks.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "queue",
  external: ["@/lib/android", "@/lib/utils", "./toast", "zustand"],
}).outputFiles[0].text;

function load() {
  const nativeActive = [];
  const nativeStatus = [];
  const toasts = [];
  const ctx = vm.createContext({
    console: { warn() {} },
    require(id) {
      if (id === "zustand") {
        return {
          create(init) {
            let state = init();
            return {
              getState: () => state,
              setState(change) { Object.assign(state, typeof change === "function" ? change(state) : change); },
            };
          },
        };
      }
      if (id === "@/lib/android") {
        return {
          setBackgroundTaskActive(active) { nativeActive.push(active); },
          updateBackgroundTaskStatus(title, detail, done, total) {
            nativeStatus.push({ title, detail, done, total });
          },
        };
      }
      if (id === "@/lib/utils") return { cleanError: (error) => error?.message ?? String(error) };
      if (id === "./toast") {
        return {
          toast: {
            info(title, description) { toasts.push({ kind: "info", title, description }); },
            error(title, description) { toasts.push({ kind: "error", title, description }); },
            success(title, description) { toasts.push({ kind: "success", title, description }); },
          },
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    },
  });
  vm.runInContext(bundle, ctx);
  return { q: ctx.queue, nativeActive, nativeStatus, toasts };
}

async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

test("queued tasks run serially and hold one native keep-alive across the gap", async () => {
  const t = load();
  const order = [];
  let releaseA;
  let releaseB;
  const a = t.q.enqueueBackgroundTask({
    kind: "source-test",
    key: "a",
    title: "任务 A",
    total: 2,
    async run(ctx) {
      order.push("start A");
      ctx.progress(1, 2, "A 做到一半");
      await new Promise((resolve) => { releaseA = resolve; });
      order.push("end A");
      return "A";
    },
  });
  const b = t.q.enqueueBackgroundTask({
    kind: "catalog",
    key: "b",
    title: "任务 B",
    total: 1,
    async run(ctx) {
      order.push("start B");
      ctx.progress(1, 1, "B 完成");
      await new Promise((resolve) => { releaseB = resolve; });
      order.push("end B");
      return "B";
    },
  });

  assert.ok(a && b);
  assert.deepEqual(t.nativeActive, [true]);
  assert.equal(t.q.useBackgroundTasks.getState().tasks.find((task) => task.id === b.id).status, "queued");
  assert.equal(t.nativeStatus.at(-1).done, 1);
  assert.equal(t.nativeStatus.at(-1).detail, "A 做到一半");

  releaseA();
  assert.equal(await a.done, "A");
  await flush();
  assert.deepEqual(order, ["start A", "end A", "start B"]);
  assert.deepEqual(t.nativeActive, [true], "must not release between queued tasks");

  releaseB();
  assert.equal(await b.done, "B");
  await flush();
  assert.deepEqual(order, ["start A", "end A", "start B", "end B"]);
  assert.deepEqual(t.nativeActive, [true, false]);
  assert.equal(t.q.useBackgroundTasks.getState().tasks[0].status, "done");
});

test("cancelling the running task asks the backend to stop and releases the keep-alive", async () => {
  const t = load();
  let cancelCalls = 0;
  let rejectRun;
  const h = t.q.enqueueBackgroundTask({
    kind: "source-test",
    title: "可停止任务",
    total: 3,
    cancel() { cancelCalls += 1; },
    run(ctx) {
      return new Promise((_resolve, reject) => {
        rejectRun = reject;
        ctx.onCancel(() => reject(new Error("已停止校验")));
      });
    },
  });
  assert.ok(h);
  assert.equal(t.q.cancelBackgroundTask(h.id), true);
  assert.equal(cancelCalls, 1);
  assert.equal(t.q.useBackgroundTasks.getState().tasks[0].status, "stopping");
  rejectRun(new Error("已停止校验"));
  assert.equal(await h.done, undefined);
  await flush();

  assert.equal(t.q.useBackgroundTasks.getState().tasks[0].status, "cancelled");
  assert.deepEqual(t.nativeActive, [true, false]);
  assert.equal(t.toasts.some((toast) => toast.title === "已停止后台任务"), true);
});

test("a queued task can be removed without calling its backend cancel callback", async () => {
  const t = load();
  let releaseFirst;
  let queuedCancelCalls = 0;
  const first = t.q.enqueueBackgroundTask({
    kind: "catalog",
    title: "当前任务",
    async run() { await new Promise((resolve) => { releaseFirst = resolve; }); return "first"; },
  });
  const second = t.q.enqueueBackgroundTask({
    kind: "catalog",
    title: "排队任务",
    cancel() { queuedCancelCalls += 1; },
    async run() { return "second"; },
  });
  assert.ok(first && second);
  assert.equal(t.q.cancelBackgroundTask(second.id), true);
  assert.equal(queuedCancelCalls, 0);
  assert.equal(await second.done, undefined);
  await flush();
  assert.equal(t.q.useBackgroundTasks.getState().tasks.find((task) => task.id === second.id).status, "cancelled");
  assert.deepEqual(t.nativeActive, [true]);

  releaseFirst();
  assert.equal(await first.done, "first");
  await flush();
  assert.deepEqual(t.nativeActive, [true, false]);
});

test("a duplicate key is rejected while active, but allowed after completion", async () => {
  const t = load();
  let release;
  const first = t.q.enqueueBackgroundTask({
    kind: "catalog",
    key: "same",
    title: "同一任务",
    async run() { await new Promise((resolve) => { release = resolve; }); return 1; },
  });
  assert.ok(first);
  assert.equal(t.q.enqueueBackgroundTask({
    kind: "catalog",
    key: "same",
    title: "重复任务",
    async run() { return 2; },
  }), null);
  release();
  await first.done;
  await flush();
  assert.ok(t.q.enqueueBackgroundTask({
    kind: "catalog",
    key: "same",
    title: "下一次任务",
    async run() { return 3; },
  }));
});

test("动作条默认隐藏：入队不弹出，只提示再点一次按钮查看进度", async () => {
  const t = load();
  assert.equal(t.q.useBackgroundTasks.getState().panelVisible, false);

  let release;
  const handle = t.q.enqueueBackgroundTask({
    kind: "catalog",
    key: "panel",
    title: "批量更新目录",
    async run() { await new Promise((resolve) => { release = resolve; }); return 1; },
  });
  assert.ok(handle);
  assert.equal(t.q.useBackgroundTasks.getState().panelVisible, false, "入队不应自动弹出动作条");
  assert.equal(
    t.toasts.some((toast) => toast.title === "任务已在后台开始" && toast.description.includes("再点一次")),
    true,
  );

  t.q.showBackgroundTaskPanel();
  assert.equal(t.q.useBackgroundTasks.getState().panelVisible, true);
  t.q.hideBackgroundTaskPanel();
  assert.equal(t.q.useBackgroundTasks.getState().panelVisible, false);

  release();
  assert.equal(await handle.done, 1);
});

test("a failed task reports an error and the queue continues", async () => {
  const t = load();
  let reject;
  const first = t.q.enqueueBackgroundTask({
    kind: "catalog",
    key: "fail",
    title: "会失败的任务",
    run() { return new Promise((_resolve, rejectRun) => { reject = rejectRun; }); },
  });
  const second = t.q.enqueueBackgroundTask({
    kind: "catalog",
    key: "next",
    title: "后续任务",
    async run() { return "ok"; },
  });
  assert.ok(first && second);
  reject(new Error("网络中断"));
  assert.equal(await first.done, undefined);
  assert.equal(await second.done, "ok");
  await flush();
  const tasks = t.q.useBackgroundTasks.getState().tasks;
  assert.equal(tasks.find((task) => task.id === first.id).status, "failed");
  assert.equal(tasks.find((task) => task.id === second.id).status, "done");
  assert.equal(t.toasts.some((toast) => toast.kind === "error" && toast.description.includes("网络中断")), true);
  assert.deepEqual(t.nativeActive, [true, false]);
});

test("inline 呈现的批量任务不弹开始 toast，也不进入悬浮动作条", async () => {
  const t = load();
  let release;
  const handle = t.q.enqueueBackgroundTask({
    kind: "catalog",
    presentation: "inline",
    key: "inline-batch",
    title: "批量更新目录",
    async run() { await new Promise((resolve) => { release = resolve; }); return 1; },
  });
  assert.ok(handle);
  const task = t.q.useBackgroundTasks.getState().tasks.find((item) => item.id === handle.id);
  assert.equal(task.presentation, "inline");
  assert.equal(t.toasts.length, 0, "inline 任务入队时不应弹任何开始 toast");
  assert.deepEqual(t.nativeActive, [true], "仍需持有 Android 保活");

  release();
  assert.equal(await handle.done, 1);
  await flush();
  assert.equal(t.q.useBackgroundTasks.getState().tasks.find((item) => item.id === handle.id).status, "done");
  assert.deepEqual(t.nativeActive, [true, false]);
});
