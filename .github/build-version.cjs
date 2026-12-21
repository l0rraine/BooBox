// Stable tags occupy multiples of 1000. Reserve the intervening codes for local builds.
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");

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
  const next = base + 1;
  const code = Math.max(base * 1000, previous) + 1;
  if (!Number.isSafeInteger(code) || code >= next * 1000 || next > 2_100_000)
    throw Error("Local version range exhausted or tag history incomplete. Check git tags and the local counter.");
  const version = [Math.floor(next / 1_000_000), Math.floor(next / 1000) % 1000, next % 1000].join(".");
  return { name: version + "-local." + (code % 1000), code };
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
module.exports = { release, local };
