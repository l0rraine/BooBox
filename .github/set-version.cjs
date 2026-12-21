const fs = require("node:fs");
const version = process.env.VERSION;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("Expected a release version");

for (const file of ["package.json", "package-lock.json", "src-tauri/tauri.conf.json"]) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  data.version = version;
  if (file === "package-lock.json") data.packages[""].version = version;
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}
for (const file of ["src-tauri/Cargo.toml", "src-tauri/Cargo.lock"]) {
  const contents = fs.readFileSync(file, "utf8");
  const pattern = /(^name = "boobox"\r?\nversion = )"[^"]+"/m;
  if (!pattern.test(contents)) throw Error("Missing BooBox version in " + file);
  fs.writeFileSync(file, contents.replace(pattern, '$1"' + version + '"'));
}
