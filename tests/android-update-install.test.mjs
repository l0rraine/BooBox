import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const manifest = readFileSync("src-tauri/gen/android/app/src/main/AndroidManifest.xml", "utf8");
const activity = readFileSync(
  "src-tauri/gen/android/app/src/main/java/com/boobox/reader/MainActivity.kt",
  "utf8",
);

test("update install is handed to the system installer instead of pre-redirecting to Settings", () => {
  assert.match(manifest, /android\.permission\.REQUEST_INSTALL_PACKAGES/);
  assert.doesNotMatch(activity, /canRequestPackageInstalls/);
  assert.doesNotMatch(activity, /ACTION_MANAGE_UNKNOWN_APP_SOURCES/);

  const install = activity.match(
    /private fun installVerifiedUpdate\(\)[\s\S]*?private inner class UiJsInterface/,
  )?.[0];
  assert.ok(install, "installVerifiedUpdate must exist");
  assert.match(install, /Intent\.ACTION_VIEW/);
  assert.match(install, /application\/vnd\.android\.package-archive/);
  assert.match(install, /FLAG_GRANT_READ_URI_PERMISSION/);
});
