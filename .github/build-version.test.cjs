const test = require("node:test");
const assert = require("node:assert/strict");
const { release, local, nextTag, latestStableTag } = require("./build-version.cjs");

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
  assert.equal(local(["v0.999.100"], 0).name, "1.0.1-local.1");
  assert.equal(release("v2.100.0").code, 2100000000);
  for (const tag of ["v2.100.1", "v0.1.2-local.1", "v01.1.1", "v0.0.0"])
    assert.throws(() => release(tag));
  assert.throws(() => local(["v0.1.1"], 1001999));
  assert.throws(() => local(["v0.1.0"], 1001001));
});

test("release tag version counts local builds since the last tag", () => {
  assert.equal(latestStableTag(["v0.1.9-local.3", "v0.1.8", "v0.1.22", "v9.9.9-rc.1"]), "v0.1.22");
  assert.equal(nextTag(["v0.1.7", "v0.1.8"], 14), "v0.1.22");
  assert.equal(nextTag(["v0.1.8"], 0), "v0.1.9");
  assert.equal(nextTag(["v0.1.8"], -3), "v0.1.9");
  assert.equal(nextTag(["v0.1.99"], 1), "v0.1.100");
  assert.equal(nextTag(["v0.1.100"], 1), "v0.2.1");
  assert.equal(nextTag(["v0.1.104"], 104), "v0.3.8");
  assert.equal(nextTag(["v0.1.998"], 5), "v0.11.3");
  assert.equal(nextTag(["v0.999.998"], 5), "v1.9.3");
  assert.equal(local(["v0.1.100"], 0).name, "0.2.1-local.1");
  assert.throws(() => nextTag(["v0.0.0"], 1));
  assert.throws(() => nextTag([], 1));
});
