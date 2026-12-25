import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: ["src/store/backgroundTips.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "tips",
  external: ["./backgroundTasks", "zustand"],
}).outputFiles[0].text;

function load({ activeInline = true } = {}) {
  const stored = new Map();
  const timers = [];
  let hasActive = activeInline;
  const ctx = vm.createContext({
    window: {
      setTimeout(fn) { timers.push(fn); return timers.length; },
      clearTimeout() {},
    },
    localStorage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, value),
    },
    require(id) {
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
      if (id === "./backgroundTasks") {
        return {
          isActiveBackgroundTask: () => hasActive,
          useBackgroundTasks: { getState: () => ({ tasks: [] }) },
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    },
  });
  vm.runInContext(bundle, ctx);
  return {
    tips: ctx.tips,
    state: () => ctx.tips.useInlineTips.getState(),
    stored,
    timers,
    setActive(value) { hasActive = value; },
  };
}

test("首次说明必须手动关闭，关闭后全局不再显示；引导只自动出现一次", () => {
  const t = load({ activeInline: false });
  t.state().revealIntro("shelf-refresh");
  assert.equal(t.state().introAnchor, "shelf-refresh");
  // 首次说明期间点按钮不切换进度 tip
  t.state().toggleProgress("shelf-refresh");
  assert.equal(t.state().progressAnchor, null);

  t.state().dismissIntro();
  assert.equal(t.state().introDismissed, true);
  assert.equal(t.stored.get("bb-background-continuity-hint-dismissed"), "1");
  assert.equal(t.state().guideAnchor, null);
  assert.equal(t.state().guidePending, true);

  // 第一次任务结束太快，引导留到下一次任务开始时补上
  t.state().revealIntro("sources-test-all");
  assert.equal(t.state().introAnchor, null);
  assert.equal(t.state().guideAnchor, "sources-test-all");
  t.state().hideGuide();
  assert.equal(t.state().guideSeen, true);
  assert.equal(t.stored.get("bb-background-progress-guide-seen"), "1");

  t.state().revealIntro("source-detail-batch");
  assert.equal(t.state().introAnchor, null);
  assert.equal(t.state().guideAnchor, null);
});

test("进度 tip 由按钮切换、切页关闭，且不影响首次说明", () => {
  const t = load();
  t.state().toggleProgress("shelf-refresh");
  assert.equal(t.state().progressAnchor, "shelf-refresh");
  t.state().toggleProgress("shelf-refresh");
  assert.equal(t.state().progressAnchor, null);

  t.state().toggleProgress("shelf-refresh");
  t.state().closeProgress("other-anchor");
  assert.equal(t.state().progressAnchor, "shelf-refresh");
  t.state().closeProgress("shelf-refresh");
  assert.equal(t.state().progressAnchor, null);

  t.state().revealIntro("shelf-refresh");
  t.state().toggleProgress("shelf-refresh");
  assert.equal(t.state().progressAnchor, null);
});
