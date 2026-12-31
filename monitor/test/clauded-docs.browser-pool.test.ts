// Shared chromium browser pool regression test — PDF + HTML export share a single chromium, relaunch on reset.
// real chromium (Playwright, a boundary, so no mocking) → requires `npx playwright install chromium` first.

import test, { after } from "node:test";
import assert from "node:assert/strict";

import { chromium } from "playwright";

import {
  acquireBrowser,
  BrowserPoolError,
  getBrowserLaunchHealth,
  probeBrowserLaunch,
  resetBrowserForTests,
} from "../src/server/clauded-docs/browser-pool.js";

after(async () => {
  await resetBrowserForTests();
});

test("acquireBrowser: returns a connected browser", async () => {
  const browser = await acquireBrowser();
  assert.ok(browser.isConnected(), "acquired browser is connected");
});

test("acquireBrowser: the browser runs with its sandbox on", async () => {
  const browser = await acquireBrowser();
  const session = await browser.newBrowserCDPSession();
  const { commandLine } = await session.send("SystemInfo.getInfo");
  await session.detach();
  const switches: string[] = commandLine.match(/--[a-z][a-z-]*/g) ?? [];
  assert.ok(switches.includes("--headless"), "the browser tells the switches it was started with");
  assert.deepEqual(switches.filter((name) => name.includes("sandbox")), [], "no switch turns a sandbox off");
});

test("acquireBrowser: a browser that cannot start with its sandbox is a launch error, never started without it", async (t) => {
  await resetBrowserForTests();
  const launch = t.mock.method(chromium, "launch", async () => {
    throw new Error("Chromium sandboxing failed!");
  });
  await assert.rejects(acquireBrowser(), BrowserPoolError);
  assert.deepEqual(
    launch.mock.calls.map((call) => call.arguments[0]?.chromiumSandbox),
    [true],
    "one start, with the sandbox",
  );
  assert.strictEqual(getBrowserLaunchHealth().status, "failed", "the health answer tells it");
});

test("acquireBrowser: reuses the same instance across calls (single shared chromium)", async () => {
  const first = await acquireBrowser();
  const second = await acquireBrowser();
  assert.strictEqual(first, second, "second acquire returns the SAME browser instance");
});

test("acquireBrowser: concurrent first-callers share a single launch", async () => {
  await resetBrowserForTests();
  // Fire both before either resolves — the in-flight guard must hand both the
  // same instance rather than racing two chromium spawns.
  const [a, b] = await Promise.all([acquireBrowser(), acquireBrowser()]);
  assert.strictEqual(a, b, "concurrent acquires share one launch");
});

test("resetBrowserForTests: forces a relaunch (new instance after reset)", async () => {
  const before = await acquireBrowser();
  await resetBrowserForTests();
  const afterReset = await acquireBrowser();
  assert.notStrictEqual(
    before,
    afterReset,
    "reset clears the cache so the next acquire relaunches a fresh browser",
  );
  // The stale handle is closed; the fresh one is connected.
  assert.ok(afterReset.isConnected(), "relaunched browser is connected");
});

test("disconnected browser → next acquire relaunches instead of returning a dead handle", async () => {
  const browser = await acquireBrowser();
  // Simulate a crash/manual close — the pool's disconnected handler clears the
  // cache; the next acquire MUST hand back a fresh connected instance.
  await browser.close();
  const relaunched = await acquireBrowser();
  assert.notStrictEqual(browser, relaunched, "dead handle is not returned");
  assert.ok(relaunched.isConnected(), "relaunched after disconnect is connected");
});

test("probeBrowserLaunch: unprobed → a successful probe updates launchHealth to ok + checked_at", async () => {
  await resetBrowserForTests();
  assert.strictEqual(getBrowserLaunchHealth().status, "unprobed", "unprobed right after reset");
  const health = await probeBrowserLaunch();
  assert.strictEqual(health.status, "ok", `the probe must succeed: ${JSON.stringify(health)}`);
  assert.ok(
    typeof health.checked_at === "string" && health.checked_at.length > 0,
    "checked_at ISO timestamp recorded",
  );
  assert.strictEqual(getBrowserLaunchHealth().status, "ok", "reflected in the module health state too");
});

test("probeBrowserLaunch: reuses a connected shared instance — the probe doesn't close the shared browser", async () => {
  await resetBrowserForTests();
  const shared = await acquireBrowser();
  const health = await probeBrowserLaunch();
  assert.strictEqual(health.status, "ok");
  assert.ok(shared.isConnected(), "the shared instance stays connected after the probe");
});

test("acquireBrowser: a real launch also updates launchHealth to ok (state tracking after the boot probe)", async () => {
  await resetBrowserForTests();
  assert.strictEqual(getBrowserLaunchHealth().status, "unprobed");
  await acquireBrowser();
  assert.strictEqual(getBrowserLaunchHealth().status, "ok");
});
