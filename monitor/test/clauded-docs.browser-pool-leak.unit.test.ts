// browser_reason path regression — a sibling site of an earlier fix. Keeps the absolute browser binary path
// carried in chromium launch failure messages out of the GET /api/health response.
// buildLaunchFailReason is the pure function that builds launchHealth.reason (→ browser_reason)
// → verified without real chromium/DB (no mocking needed).

import test from "node:test";
import assert from "node:assert/strict";

import { buildLaunchFailReason } from "../src/server/clauded-docs/browser-pool.js";

// Absolute path traces — must not remain in the result for any launch failure input.
const PATH_MARKERS = ["/Users/", "/home/"];

function assertPathFreeNonEmpty(reason: string): void {
  assert.ok(reason.length > 0, "the diagnostic reason must not be empty");
  for (const marker of PATH_MARKERS) {
    assert.ok(
      !reason.includes(marker),
      `browser_reason must not carry an absolute path (${marker}): ${JSON.stringify(reason)}`,
    );
  }
}

test("buildLaunchFailReason: Playwright absolute-path message (no code) → generic reason without the path", () => {
  // Playwright's typical failure — the message carries the binary's absolute path without an errno code.
  const err = new Error(
    "browserType.launch: Executable doesn't exist at " +
      "/Users/testuser/Library/Caches/ms-playwright/chromium-1179/chrome-mac/Chromium.app/Contents/MacOS/Chromium",
  );
  const reason = buildLaunchFailReason(err);
  assertPathFreeNonEmpty(reason);
  assert.strictEqual(reason, "chromium launch failed");
});

test("buildLaunchFailReason: spawn errno (ENOENT) → only the errno code, no path", () => {
  const err = Object.assign(
    new Error("spawn /Users/testuser/.cache/ms-playwright/chromium/chrome ENOENT"),
    { code: "ENOENT" },
  );
  const reason = buildLaunchFailReason(err);
  assertPathFreeNonEmpty(reason);
  assert.strictEqual(reason, "launch error (ENOENT)");
});

test("buildLaunchFailReason: Linux /home absolute-path message → generic reason without the path", () => {
  const err = new Error(
    "Executable doesn't exist at /home/ci/.cache/ms-playwright/chromium-1179/chrome-linux/chrome",
  );
  const reason = buildLaunchFailReason(err);
  assertPathFreeNonEmpty(reason);
});

test("buildLaunchFailReason: EACCES errno → only the errno code, no path", () => {
  const err = Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
  const reason = buildLaunchFailReason(err);
  assertPathFreeNonEmpty(reason);
  assert.strictEqual(reason, "launch error (EACCES)");
});

test("buildLaunchFailReason: non-Error value → generic reason without the path (not empty)", () => {
  for (const value of ["/Users/testuser/leak", undefined, null, 42]) {
    const reason = buildLaunchFailReason(value);
    assertPathFreeNonEmpty(reason);
    assert.strictEqual(reason, "chromium launch failed");
  }
});
