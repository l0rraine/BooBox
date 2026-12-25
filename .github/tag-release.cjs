// 创建正式版 tag：版本号 = 上一枚正式 tag + 自那以后 build-fast.ps1 预留的本地构建次数。
// 用法：npm run tag:release -- [--dry-run] [--push]
// 可通过环境变量 TAG_MESSAGE 提供 tag 说明；留空时自动列出上次 tag 之后的提交标题。
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { ordinal, latestStableTag, nextTag } = require("./build-version.cjs");

const args = process.argv.slice(2);
const push = args.includes("--push");
const dryRun = args.includes("--dry-run");
for (const arg of args) {
  if (!["--push", "--dry-run"].includes(arg)) throw Error("Unknown argument: " + arg);
}

const git = (argv, options = {}) =>
  execFileSync("git", argv, { encoding: "utf8", ...options });
const tags = git(["tag", "--list", "v*"]).split(/\r?\n/).filter(Boolean);
const last = latestStableTag(tags);
if (!last) throw Error("No stable release tag found");

// build-fast.ps1 把下一个可用的 versionCode 写进 .git/boobox-local-code。
const gitDir = git(["rev-parse", "--git-common-dir"]).trim();
const counterPath = path.resolve(process.cwd(), gitDir, "boobox-local-code");
const counter = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8").trim()) : 0;
const baseCode = ordinal(last) * 1000;
const localBuilds = Number.isFinite(counter) && counter > baseCode ? counter - baseCode : 0;
const tag = nextTag(tags, localBuilds);
if (tags.includes(tag)) throw Error("Tag already exists: " + tag);

const summary = {
  lastTag: last,
  localBuilds,
  nextTag: tag,
  dryRun,
  push,
};

if (!dryRun) {
  const message = (process.env.TAG_MESSAGE || "").trim()
    || `栖页 ${tag}\n\n` + git(["log", "--format=- %s", `${last}..HEAD`]).trim();
  git(["tag", "-a", tag, "-m", message], { stdio: "inherit" });
  if (push) {
    git(["push", "origin", "HEAD"], { stdio: "inherit" });
    git(["push", "origin", tag], { stdio: "inherit" });
  }
}

console.log(JSON.stringify(summary));
