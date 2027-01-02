// Stable tags occupy multiples of 1000. Reserve the intervening codes for local builds.
// Patch numbers stop at 100: one past 100 carries into minor and restarts at 1 (0.1.101 -> 0.2.1).
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");

const PATCH_MAX = 100;

function ordinal(tag) {
  const parts = /^v(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(tag);
  if (!parts) return null;
  return +parts[1] * 1_000_000 + +parts[2] * 1000 + +parts[3];
}

function release(tag) {
  const code = ordinal(tag) * 1000;
  if (!code || code > 2_100_000_000) throw Error("Invalid release tag: " + tag);
  return { name: tag.slice(1), code };
}

function local(tags, previous) {
  const base = tags.reduce((n, tag) => Math.max(n, ordinal(tag) ?? 0), 0);
  let next = base + 1;
  let major = Math.floor(next / 1_000_000);
  let minor = Math.floor(next / 1000) % 1000;
  let patch = next % 1000;
  if (patch > PATCH_MAX) {
    minor += 1;
    patch = 1;
  }
  if (minor > 999) {
    major += Math.floor(minor / 1000);
    minor %= 1000;
  }
  next = major * 1_000_000 + minor * 1000 + patch;
  const code = Math.max(base * 1000, previous) + 1;
  if (!Number.isSafeInteger(code) || code >= next * 1000 || next > 2_100_000)
    throw Error("Local version range exhausted or tag history incomplete. Check git tags and the local counter.");
  const version = [major, minor, patch].join(".");
  return { name: version + "-local." + (code % 1000), code };
}

function latestStableTag(tags) {
  return tags
    .filter((tag) => (ordinal(tag) ?? 0) > 0)
    .sort((a, b) => ordinal(b) - ordinal(a))[0] ?? null;
}

// 下一次正式发版的版本号 = 上一枚正式 tag + 自上次 tag 以来的本地 build 次数。
// 没有本地构建时至少递增一个 patch，保证每次发版版本号严格变大。
function nextTag(tags, localBuilds = 0) {
  const last = latestStableTag(tags);
  if (!last) throw Error("No stable release tag found");
  const index = ordinal(last);
  let major = Math.floor(index / 1_000_000);
  let minor = Math.floor(index / 1000) % 1000;
  let patch = index % 1000;
  const count = Number.isFinite(Number(localBuilds)) ? Math.max(0, Math.trunc(Number(localBuilds))) : 0;
  patch += Math.max(1, count);
  if (patch > PATCH_MAX) {
    minor += 1;
    patch = 1;
  }
  if (minor > 999) {
    major += Math.floor(minor / 1000);
    minor %= 1000;
  }
  if (major > 2100 || minor > 999 || patch > PATCH_MAX) {
    throw Error("Next release version is out of range: " + last + " + " + count + " local builds");
  }
  return `v${major}.${minor}.${patch}`;
}

if (require.main === module) {
  if (process.argv[2] === "--local") {
    const counter = process.argv[3];
    const tags = execFileSync("git", ["tag", "--list", "v*"], {encoding:"utf8"}).split(/\r?\n/);
    tags.push("v" + require("../package.json").version);
    const previous = fs.existsSync(counter) ? Number(fs.readFileSync(counter,"utf8")) : 0;
    const build = local(tags, previous);
    // The caller holds an exclusive lock. Never reuse a number after a partial build.
    fs.writeFileSync(counter + ".tmp", String(build.code));
    fs.renameSync(counter + ".tmp", counter);
    console.log(JSON.stringify(build));
  } else {
    const { name, code } = release(process.env.GITHUB_REF_NAME);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, "name=" + name + "\ncode=" + code + "\n");
  }
}
module.exports = { release, local, ordinal, latestStableTag, nextTag };
