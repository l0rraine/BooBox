const test = require("node:test");
const assert = require("node:assert/strict");
const { release, local } = require("./build-version.cjs");

test("local builds precede the next signed release", () => {
  const tags = ["v0.1.1", "v0.1.0", "v0.2.0-rc.1"];
  const first = local(tags, 0);
  assert.deepEqual(first, {name:"0.1.2-local.1", code:1001001});
  const second = local(tags, first.code);
  assert.deepEqual(second, {name:"0.1.2-local.2", code:1001002});
  assert.ok(second.code < release("v0.1.2").code);
  tags.push("v0.1.2");
  assert.deepEqual(local(tags, second.code), {name:"0.1.3-local.1", code:1002001});
});

test("carry, bounds and invalid release tags", () => {
  assert.equal(local(["v0.999.999"], 0).name, "1.0.0-local.1");
  assert.equal(release("v2.100.0").code, 2100000000);
  for (const tag of ["v2.100.1", "v0.1.2-local.1", "v01.1.1", "v0.0.0"])
    assert.throws(() => release(tag));
  assert.throws(() => local(["v0.1.1"], 1001999));
  assert.throws(() => local(["v0.1.0"], 1001001));
});
