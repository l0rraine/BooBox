import assert from "node:assert/strict";
import test from "node:test";
import { watchPrefetchAvailability } from "../../src/lib/readerPrefetch.ts";

test("resume the same chapter after background, reconnect or Wi-Fi return", () => {
  const page = new EventTarget();
  const browser = new EventTarget();
  const connection = new EventTarget();
  let visible = false, online = true, wifi = true;
  const changes = [];
  const dispose = watchPrefetchAvailability(page, browser, connection,
    () => visible && online && wifi, value => changes.push(value));
  assert.deepEqual(changes, []);
  visible = true;
  page.dispatchEvent(new Event("visibilitychange"));
  connection.dispatchEvent(new Event("change"));
  assert.deepEqual(changes, [true]);
  visible = false;
  page.dispatchEvent(new Event("visibilitychange"));
  visible = true;
  page.dispatchEvent(new Event("visibilitychange"));
  online = false;
  browser.dispatchEvent(new Event("offline"));
  online = true;
  browser.dispatchEvent(new Event("online"));
  wifi = false;
  connection.dispatchEvent(new Event("change"));
  wifi = true;
  connection.dispatchEvent(new Event("change"));
  dispose();
  page.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(changes, [true, false, true, false, true, false, true, false]);
});
