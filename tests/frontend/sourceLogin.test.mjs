import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const dialog = readFileSync("src/components/LoginDialog.tsx", "utf8");
const detail = readFileSync("src/pages/SourceDetail.tsx", "utf8");

test("登录入口由书源动作与静态地址提供，不内置聚合站点或线路", () => {
  assert.doesNotMatch(dialog + detail, /guangyu|光遇|qingtian618|\["线路"\]/i);
  assert.match(dialog, /api\.runSourceLoginAction\(record.id, item.action, values\)/);
  assert.match(dialog, /rule\?\.loginUrl \|\| loginConfig\?\.webUrl/);
  assert.match(dialog, /api\.startSourceLogin\(record.id, target\)/);
});

test("登录面板只持久化打开标志，清理旧草稿并核对设置页消息来源", () => {
  assert.match(dialog, /localStorage\.removeItem\(`boobox\.sourceLogin\./);
  assert.deepEqual(dialog.match(/localStorage\.setItem\(.+?\)/g), ['localStorage.setItem(key, "1")']);
  assert.match(dialog, /event.source !== frame.contentWindow/);
});

test("登录面板不执行书源脚本，注销先运行退出动作再清理登录状态", () => {
  assert.doesNotMatch(dialog, /\b(eval|Function)\s*\(/);
  assert.match(dialog, /if \(logoutButton\?\.action\)[\s\S]*api\.runSourceLoginAction\(record\.id, logoutButton\.action, \{\}\)/);
  assert.match(dialog, /api\.clearSourceCookies\(record\.id\)/);
  assert.match(dialog, /if \(!still\) \{[\s\S]*setValues\(\{\}\);/);
});
