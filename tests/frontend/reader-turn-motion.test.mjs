import test from "node:test";
import assert from "node:assert/strict";
import {
  ReaderTurnDrag,
  SLIDE_TURN_MS,
  slideMotion,
  TAP_SLIDE_MS,
  KEY_TURN_MS,
  TURN_DIRECTION_SLOP,
  EDGE_BOUNDARY_DISTANCE,
  settleMs,
} from "../../src/lib/pageTurnMotion.ts";

test("滑动翻页方向锁与 2px 回退滞回：1px 抖动不改变推进/回退状态", () => {
  assert.equal(SLIDE_TURN_MS, 300);
  assert.equal(KEY_TURN_MS, 100);
  assert.equal(TURN_DIRECTION_SLOP, 6);
  assert.equal(EDGE_BOUNDARY_DISTANCE, 32);
  const drag = new ReaderTurnDrag({ startX: 200, width: 400 });
  drag.update(197);
  assert.equal(drag.locked, false);
  assert.equal(drag.offset, 0);
  drag.update(194); // 左移 6px 锁定向下一页
  assert.equal(drag.locked, true);
  assert.equal(drag.direction, 1);
  assert.equal(drag.distance, 6);
  assert.equal(drag.progress, 0.015);
  assert.equal(drag.offset, -6);
  assert.equal(drag.advancing, true);

  drag.update(190); // 前进到 10px
  assert.equal(drag.distance, 10);
  drag.update(191); // 回退 1px：在滞回带内，仍算推进
  assert.equal(drag.distance, 9);
  assert.equal(drag.retreating, false);
  assert.equal(drag.advancing, true);
  drag.update(193); // 相对最远点累计回退 3px：真正进入回退
  assert.equal(drag.distance, 7);
  assert.equal(drag.retreating, true);
  assert.equal(drag.advancing, false);
  drag.update(192); // 再前进 1px：不超过滞回带，仍算回退
  assert.equal(drag.distance, 8);
  assert.equal(drag.retreating, true);
  assert.equal(drag.advancing, false);
  drag.update(190); // 相对回退后的最远点前进 3px：恢复推进
  assert.equal(drag.distance, 10);
  assert.equal(drag.retreating, false);
  assert.equal(drag.advancing, true);
});

test("松手决策：推进即提交，拖过中点后回退仍取消", () => {
  const width = 400;
  const startX = 200;
  const drag = new ReaderTurnDrag({ startX, width });
  drag.update(194); // 仅 6px 也算推进
  assert.equal(drag.release(), "commit");
  assert.equal(settleMs(drag.progress, 1), 296); // 300 × 剩余 0.985

  const pastHalf = new ReaderTurnDrag({ startX, width });
  pastHalf.update(-20); // 前进 220px = 55%
  assert.equal(pastHalf.progress, 0.55);
  pastHalf.update(30); // 回退到 170px（42.5%），已明显回退
  assert.equal(pastHalf.progress, 0.425);
  assert.equal(pastHalf.retreating, true);
  assert.equal(pastHalf.release(), "cancel");
  assert.equal(settleMs(pastHalf.progress, 0), 128); // 300 × 当前已走 0.425 = 127.5 → 128

  const cancel = new ReaderTurnDrag({ startX, width }).update(100);
  assert.equal(cancel.release({ cancel: true }), "cancel");
  assert.equal(new ReaderTurnDrag({ startX, width }).release(), "cancel");
});

test("翻页距离夹在 [0,width]，反向越过起点不会跳到另一方向", () => {
  const drag = new ReaderTurnDrag({ startX: 200, width: 400 });
  drag.update(120);
  assert.equal(drag.distance, 80);
  drag.update(-300);
  assert.equal(drag.distance, 400);
  assert.equal(drag.progress, 1);
  assert.equal(drag.offset, -400);
  drag.update(320); // 方向仍锁定为 1，回到起点另一侧 distance=0
  assert.equal(drag.direction, 1);
  assert.equal(drag.distance, 0);
  assert.equal(drag.offset, 0);
  assert.equal(drag.advancing, false);
  assert.equal(drag.release(), "cancel");
});

test("向回翻页与接手落位动画：signed offset 和剩余比例一致", () => {
  const backward = new ReaderTurnDrag({ startX: 100, width: 400 });
  backward.update(106);
  assert.equal(backward.direction, -1);
  assert.equal(backward.distance, 6);
  assert.equal(backward.offset, 6); // 向回翻：图层正向偏移
  assert.equal(backward.release(), "commit");
  assert.equal(settleMs(backward.progress, 1), 296);

  // 接手一段向前的落位动画：画面相对当前目标偏移 +150px（还在旧页一侧）。
  const handing = new ReaderTurnDrag({ startX: 200, width: 400, initialOffset: 150 });
  handing.update(205); // 未过方向死区：保持接手画面
  assert.equal(handing.locked, false);
  assert.equal(handing.offset, 150);
  handing.update(210); // 向右拖 = 回上一页：offset 增大
  assert.equal(handing.direction, -1);
  assert.equal(handing.distance, 10);
  assert.equal(handing.offset, 160);
  assert.equal(handing.release(), "commit");
  assert.equal(settleMs(handing.progress, 1), 293); // 300 × 0.975 = 292.5 → 293

  const handingForward = new ReaderTurnDrag({ startX: 200, width: 400, initialOffset: 150 });
  handingForward.update(190); // 继续向左：offset 减小，朝当前目标补完
  assert.equal(handingForward.direction, 1);
  assert.equal(handingForward.offset, 140);
});

test("页边界不挪纸：推进超过 32px 才请求跨章，回退/取消都不请求", () => {
  const base = { startX: 200, width: 400 };
  const short = new ReaderTurnDrag(base).update(180); // 20px
  assert.equal(short.release({ atEdge: true }), "cancel");
  const edge = new ReaderTurnDrag(base).update(160); // 40px
  assert.equal(edge.release({ atEdge: true }), "boundary");
  assert.equal(edge.release({ atEdge: true, cancel: true }), "cancel");
  const retreated = new ReaderTurnDrag(base).update(120); // 80px
  retreated.update(150); // 回退到 50px，仍 >32px 但是回退态
  assert.equal(retreated.distance, 50);
  assert.equal(retreated.retreating, true);
  assert.equal(retreated.release({ atEdge: true }), "cancel");
  const noMove = new ReaderTurnDrag(base).update(202);
  assert.equal(noMove.release({ atEdge: true }), "cancel");
});

test("线性补间时长按位移比例四舍五入，零剩余为零", () => {
  assert.equal(settleMs(0, 1), 300);
  assert.equal(settleMs(0.25, 1), 225);
  assert.equal(settleMs(0.75, 0), 225);
  assert.equal(settleMs(1, 1), 0);
  assert.equal(settleMs(0, 0.0004), 0);
  assert.equal(settleMs(-2, 3), 300); // 越界进度钳制
  assert.equal(settleMs(0, 0.5, 100), 50);
  assert.throws(() => new ReaderTurnDrag({ startX: 0, width: 0 }), RangeError);
});

test("轻点用 220ms 三次减速，手势保留最近速度，停住再放手时归零", () => {
  assert.equal(TAP_SLIDE_MS, 220);
  assert.equal(slideMotion(400).easing, "cubic-bezier(.215,.61,.355,1)");
  assert.equal(slideMotion(-400, KEY_TURN_MS).duration, 100);
  const drag = new ReaderTurnDrag({ startX: 360, width: 400 });
  drag.update(350, 10).update(300, 120).update(260, 140);
  assert.equal(drag.releaseVelocity(240, 150), -2);
  assert.equal(drag.releaseVelocity(240, 250), 0);
});

test("临界阻尼滑动保留松手速度，双向落位不越界", () => {
  for (const delta of [-400, -10, 10, 400]) {
    const rest = slideMotion(delta, { velocity: 0 });
    const fast = slideMotion(delta, { velocity: delta * .02 });
    assert.ok(fast.points[1] > rest.points[1]);
    assert.ok(fast.duration < rest.duration);
    for (const velocity of [-8, -1, 0, 1, 8]) {
      const { points, duration } = slideMotion(delta, { velocity });
      assert.equal(points[0], 0);
      assert.equal(points.at(-1), 1);
      assert.ok(points.every((x, i) => !i || x > points[i - 1]));
      assert.ok(duration > 0 && duration <= 460);
    }
  }
});
