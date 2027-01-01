import assert from "node:assert/strict";
import test from "node:test";
import { layoutPresets, selectedLayout } from "../../src/lib/readerLayout.ts";
import { foldGeometry, foldTime, dragFoldProgress } from "../../src/lib/paperFold.ts";

test("疏密预设仅联动行距、段距、字距和四边留白，细调后识别为自定义", () => {
  const keys = ["lineHeight", "paragraphGap", "letterSpacing", "pageMarginTop",
    "pageMarginBottom", "pageMarginLeft", "pageMarginRight"];
  assert.deepEqual(layoutPresets.map(p => p.label), ["紧凑", "标准", "舒展"]);
  for (const [i, { label, spacing }] of layoutPresets.entries()) {
    assert.deepEqual(Object.keys(spacing).sort(), [...keys].sort());
    assert.equal(selectedLayout({ ...spacing, fontSize: 24, pageTurn: "curl" }), label);
    for (const key of keys) {
      if (i) assert.ok(spacing[key] > layoutPresets[i - 1].spacing[key], key);
      assert.equal(selectedLayout({ ...spacing, [key]: spacing[key] + 0.01 }), undefined);
    }
  }
});

test("仿真翻页的纸背沿斜折线反射，上下起手方向相反，首尾无阴影", () => {
  for (const aspect of [0.42, 1, 1.8]) {
    for (const y of [0.1, 0.9]) {
      for (const p of [0, 0.25, 0.5, 0.75, 1]) {
        const fold = foldGeometry(p, aspect, y);
        const mask = value => value.match(/translate3d\(([^%]+)%,0,0\) skewX\(([^r]+)rad\)/).slice(1).map(Number);
        const [move, angle] = mask(fold.mask);
        const [counter, reverse] = mask(fold.inverse);
        assert.equal(move + counter, 0);
        assert.equal(angle + reverse, 0);
        const [top, bottom] = [...fold.clipPath.matchAll(/([\d.]+)% (?:0|100%)/g)].map(m => Number(m[1]) / 100);
        assert.ok(Math.abs(1 + move / 100 - Math.tan(angle) / aspect / 2 - top) < 1e-8);
        assert.ok(Math.abs(1 + move / 100 + Math.tan(angle) / aspect / 2 - bottom) < 1e-8);
        const [tx, ty, a, b, c, d] = fold.flapTransform.match(/translate3d\(([^%]+)%,([^%]+)%,0\) matrix\(([^,]+),([^,]+),([^,]+),([^,]+),0,0\)/).slice(1).map(Number);
        // 以页高为单位，反射矩阵保持折线两端不动，且反转朝向。
        for (const [x, h] of [[aspect * top, 0], [aspect * bottom, 1]]) {
          assert.ok(Math.abs(a*x + c*h + tx*aspect/100 - x) < 1e-8);
          assert.ok(Math.abs(b*x + d*h + ty/100 - h) < 1e-8);
        }
        assert.ok(Math.abs(a*d - b*c + 1) < 1e-8);
        if (p === 0 || p === 1) {
          assert.equal(fold.opacity, 0);
          assert.equal(top, 1-p);
          assert.equal(bottom, 1-p);
        } else {
          assert.equal(top < bottom, y < 0.5);
        }
      }
    }
  }
});

test("仿真翻页起止轻缓，露出的下一页宽度持续递增", () => {
  assert.equal(foldTime(0), 0);
  assert.equal(foldTime(1), 1);
  assert.ok(foldTime(1/18) < .012);
  for (let i = 1; i <= 120; i++) {
    const t = i / 120;
    assert.ok(foldTime(t) > foldTime((i - 1) / 120));
    assert.ok(Math.abs(foldTime(t) + foldTime(1 - t) - 1) < 1e-8);
  }
});

test("手指高度处的纸边与拖动等距，回拖沿原轨迹返回", () => {
  for (const aspect of [.42, 1, 1.8, 2.5]) {
    for (const y of [.08, .35, .5, .78, .94]) {
      for (const forward of [true, false]) {
        let prev = forward ? 0 : 1;
        for (let i = 0; i <= 100; i++) {
          const d = i / 100;
          const p = dragFoldProgress(d, aspect, y, forward);
          assert.ok(forward ? p >= prev : p <= prev);
          prev = p;
          const fold = foldGeometry(p, aspect, y);
          const [, tx, , a, b] = fold.flapTransform.match(/translate3d\(([^%]+)%,([^%]+)%,0\) matrix\(([^,]+),([^,]+),/).map(Number);
          // 反射矩阵是自身的逆，检查所期望的屏幕边缘是否确实映回纸张右边。
          const edge = forward ? a * (1 - d) + b * y / aspect + tx / 100
            : a * d + b * y / aspect + tx / 100;
          assert.ok(Math.abs(edge - (forward ? 1 : d)) < .00004);
        }
      }
    }
  }
});
