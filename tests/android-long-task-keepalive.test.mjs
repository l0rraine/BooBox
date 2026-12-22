import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const manifest = readFileSync("src-tauri/gen/android/app/src/main/AndroidManifest.xml", "utf8");
const service = readFileSync(
  "src-tauri/gen/android/app/src/main/java/com/boobox/reader/BackgroundTaskService.kt",
  "utf8",
);
const activity = readFileSync(
  "src-tauri/gen/android/app/src/main/java/com/boobox/reader/MainActivity.kt",
  "utf8",
);

test("long background tasks use the untimed specialUse foreground service type", () => {
  const block = manifest.match(
    /<service\s+[^>]*android:name="\.BackgroundTaskService"[\s\S]*?<\/service>/,
  )?.[0];
  assert.ok(block, "BackgroundTaskService declaration must exist");
  assert.match(block, /android:foregroundServiceType="specialUse"/);
  assert.doesNotMatch(
    block,
    /android:foregroundServiceType="[^"]*dataSync/,
    "dataSync is capped at 6h per 24h on Android 15+",
  );
  assert.match(block, /PROPERTY_SPECIAL_USE_FGS_SUBTYPE/);
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_SPECIAL_USE/);
  assert.match(service, /FOREGROUND_SERVICE_TYPE_SPECIAL_USE/);
  assert.doesNotMatch(service, /override\s+fun\s+onTimeout\b/);
});

test("background task keep-alive stays held until the queue releases it", () => {
  const body = activity.match(
    /private fun acquireBackgroundTaskWakeLock\(\)[\s\S]*?private fun releaseBackgroundTaskWakeLock\(\)/,
  )?.[0];
  assert.ok(body, "background task wake-lock helper must exist");
  assert.match(body, /lock\.acquire\(\s*\)/, "must not impose a wake-lock deadline");
  assert.doesNotMatch(body, /lock\.acquire\([^)]/, "must not pass a timeout to acquire");
});
