import assert from "node:assert/strict";
import test from "node:test";
import { describeSourceAccess } from "../../src/lib/sourceAccess.ts";

const site = "https://api.example.org";
const reading = { allSites: false, origins: [site] };
test("旧版阅读权限不升级为脚本信任", () => {
  const a = describeSourceAccess({ ...reading, allSites: true });
  assert.equal(a.globalTrust, false);
  assert.deepEqual(a.sites, [[site, "仅阅读"]]);
});
test("历史请求与同站授权只显示一条，可区分脚本权限", () => {
  const old = { ...reading, requests: [[site, "GET"]] };
  assert.deepEqual(describeSourceAccess(old).sites, [[site, "阅读与旧版单项请求"]]);
  assert.deepEqual(describeSourceAccess({...old, scriptSites: [site]}).sites, [[site, "阅读与脚本联网"]]);
  assert.deepEqual(describeSourceAccess({...old, allScriptSites: true}).sites, []);
});
test("最近访问不代表授权", () => {
  const a = describeSourceAccess({ allSites: false, origins: [], recentTargets: [site] });
  assert.equal(a.anyTrust, false);
  assert.deepEqual(a.recent, [site]);
});
