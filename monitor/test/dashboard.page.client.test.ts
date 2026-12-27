// What the owner reads and can do on the mounted Dashboard: real React + react-dom on a jsdom document over the
// shipped client files. Assertions read page text and press named controls, never the markup behind them.
//
// Runner: npx tsx --test test/dashboard.page.client.test.ts

import test, { after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import React from "react";
import { loadScreenModule } from "./lib/render-screen.js";

type PageWindow = Window & typeof globalThis;
interface Root {
  render: (node: unknown) => void;
  unmount: () => void;
}
type Server = (path: string, method: string) => Response | Promise<Response>;

// jsdom ships no types → the one constructor used here, typed by hand
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string, options: { url: string }) => { window: PageWindow } };

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
const ORIGIN = "http://localhost";

// react-dom reads the global window (event priority) → the jsdom window stands in for this file's run
const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: `${ORIGIN}/#dashboard` });
const { document } = window;
const host = globalThis as Record<string, unknown>;
Object.assign(host, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = require("react-dom/client") as { createRoot: (container: unknown) => Root };

const page: { server: Server; root: Root | null } = { server: () => answer({}), root: null };
const env = {
  React, window, document, setTimeout, clearTimeout, AbortController, URL, URLSearchParams,
  setInterval: () => 0,
  clearInterval: () => undefined,
  fetch: async (url: string, init?: { method?: string }) => page.server(new URL(url, ORIGIN).pathname, init?.method ?? "GET"),
};
await loadScreenModule(resolve(SRC, "ui.jsx"), env);
const ScreenDashboard = (await loadScreenModule(resolve(SRC, "screens/dashboard.jsx"), env)).ScreenDashboard as React.FunctionComponent<
  Record<string, unknown>
>;

afterEach(async () => {
  await React.act(async () => page.root?.unmount());
  page.root = null;
});
after(() => {
  for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) delete host[name];
});

const answer = (body: unknown, status = 200) => Response.json(body, { status });

// every stubbed answer settles in microtasks → one macrotask lets a whole read, and the reads it starts, land
const settle = () => React.act(async () => { await new Promise((done) => setTimeout(done, 0)); });

async function openPage(server: Server): Promise<void> {
  page.server = server;
  page.root = createRoot(document.getElementById("root"));
  await React.act(async () => page.root?.render(React.createElement(ScreenDashboard, { harness: { status: "loading" }, onNav: () => undefined })));
  await settle();
}

const getNeedsYou = () => document.querySelector<HTMLElement>('[aria-label="Needs you"]');
const getNeedsYouText = () => getNeedsYou()?.textContent ?? "";
const findButton = (name: RegExp, within: ParentNode | null = document) => Array.from(within?.querySelectorAll("button") ?? [])
  .find((button) => name.test((button.getAttribute("aria-label") ?? button.textContent ?? "").trim()));

async function press(button: HTMLElement | undefined, what: string): Promise<void> {
  assert.ok(button, `no ${what} control on the page`);
  await React.act(async () => button.click());
  await settle();
}

// GET /api/dashboard/update-status — the server compares the two versions itself
type Verdict = "update-available" | "current" | "unknown";
const buildAvailability = (status: Verdict, installed: string, latest: string | null) =>
  ({ status, local_version: installed, latest_version: latest, reason: null, checked_at: "2026-06-01T10:00:00.000Z" });

// GET /api/dashboard/update-job — the newest job row, weeks old
const buildJob = (status: "completed" | "failed" | "in-progress", target: string) => ({
  status, id: 41, target_version: target, started_at: "2026-05-01T10:00:00.000Z", heartbeat_at: "2026-05-01T10:01:05.965Z",
  failure_reason: status === "failed" ? "aborted (exit=1)" : null,
});

const buildUpdateServer = (availability: unknown, job: unknown): Server => (path) => {
  if (path === "/api/dashboard/update-status") return answer(availability);
  return answer(path === "/api/dashboard/update-job" ? job : {});
};

describe("Needs you weighs the newest update job against the installed and the released version", () => {
  const UNFINISHED = /update did not finish/i;
  const READY = /update available v?1\.5\.0/i;
  const NOTHING = /^$/;

  const rows = [
    { name: "a release newer than the finished update is announced",
      job: buildJob("completed", "1.4.0"), availability: buildAvailability("update-available", "1.4.0", "1.5.0"), reads: READY },
    { name: "a finished update is not offered again while the version check lags behind it",
      job: buildJob("completed", "1.5.0"), availability: buildAvailability("update-available", "1.4.0", "v1.5.0"), reads: NOTHING },
    { name: "a finished update outranks a version check that knew only an older release",
      job: buildJob("completed", "1.10.0"), availability: buildAvailability("update-available", "1.8.0", "1.9.0"), reads: NOTHING },
    { name: "a failed update is over once its own version is installed",
      job: buildJob("failed", "1.5.0"), availability: buildAvailability("current", "1.5.0", "1.5.0"), reads: NOTHING },
    { name: "a failed update is over once a later version is installed",
      job: buildJob("failed", "1.4.0"), availability: buildAvailability("current", "1.5.0", "1.5.0"), reads: NOTHING },
    { name: "a failed update is over even when the latest release cannot be read",
      job: buildJob("failed", "1.4.0"), availability: buildAvailability("unknown", "1.4.0", null), reads: NOTHING },
    { name: "a failed update that was made good leaves the next release announced",
      job: buildJob("failed", "1.4.0"), availability: buildAvailability("update-available", "1.4.0", "1.5.0"), reads: READY },
    { name: "an update that failed before it learned its version is hidden while the install is current",
      job: buildJob("failed", "pending"), availability: buildAvailability("current", "1.5.0", "1.5.0"), reads: NOTHING },
    { name: "an update that stopped answering is over once its version is installed",
      job: buildJob("in-progress", "1.5.0"), availability: buildAvailability("current", "1.5.0", "1.5.0"), reads: NOTHING },
    { name: "a failed update stays while its version is not installed",
      job: buildJob("failed", "1.10.0"), availability: buildAvailability("update-available", "1.9.0", "1.10.0"), reads: UNFINISHED },
    { name: "a failed update stays while a version check from before its release calls the install current",
      job: buildJob("failed", "1.5.0"), availability: buildAvailability("current", "1.4.0", "1.4.0"), reads: UNFINISHED },
    { name: "an update that failed before it learned its version shows while any release waits, its own or a later one",
      job: buildJob("failed", "pending"), availability: buildAvailability("update-available", "1.4.0", "1.5.0"), reads: UNFINISHED },
    { name: "a failed update stays when the installed version cannot be read",
      job: buildJob("failed", "1.5.0"), availability: buildAvailability("unknown", "unknown", null), reads: UNFINISHED },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      await openPage(buildUpdateServer(row.availability, row.job));

      assert.match(getNeedsYouText(), row.reads);
    });
  }
});

describe("an update the owner starts from Needs you", () => {
  const WAITING = buildAvailability("update-available", "1.4.0", "1.5.0");
  const REASON = "the updater binary is missing on this host";
  const refuse = () => answer({ error: "update_refused", reason: REASON }, 500);
  const neverAnswer = () => new Promise<Response>(() => undefined);
  const findUpdateButton = () => findButton(/update/i, getNeedsYou());
  const pressRefresh = () => press(findButton(/^refresh dashboard/i), "Refresh");

  // attempts: one answer per POST, in order · state: what the reads answer, changeable between two refreshes
  const buildServer = (attempts: Array<() => Response | Promise<Response>>, state = { availability: WAITING }, job: unknown = { status: "none" }): Server =>
    (path, method) => {
      if (method === "POST") return attempts.shift()?.() ?? answer({});
      return buildUpdateServer(state.availability, job)(path, method);
    };

  const rows = [
    { name: "a refusal that names its cause", attempt: refuse, reason: new RegExp(REASON) },
    { name: "a missing tool", attempt: () => answer({ error: "claude_unresolved", reason: "not resolvable" }, 500), reason: /couldn't find the tool it needs/ },
    { name: "a job the host would not queue", attempt: () => answer({ error: "enqueue_failed", reason: "Bootstrap failed: 5: Input/output error" }, 500),
      reason: /Bootstrap failed: 5: Input\/output error/ },
    { name: "no answer at all", attempt: () => { throw new TypeError("Failed to fetch"); }, reason: /Failed to fetch/ },
    { name: "an error answer without a reason", attempt: () => answer({ error: "internal" }, 500), reason: /HTTP 500/ },
  ];
  for (const row of rows) {
    test(`${row.name}: Needs you says that it failed and why, and offers it again`, async () => {
      await openPage(buildServer([row.attempt]));

      await press(findUpdateButton(), "update");

      assert.match(getNeedsYouText(), row.reason);
      assert.match(getNeedsYouText(), /could not be started/i);
      assert.doesNotMatch(getNeedsYouText(), /ready to apply/i, "the row does not contradict its own control");
      assert.ok(findUpdateButton(), "the update can be tried again");
    });
  }

  test("an update being started never carries the version of the one that finished before it", async () => {
    await openPage(buildServer([neverAnswer], { availability: WAITING }, buildJob("completed", "1.4.0")));

    await press(findUpdateButton(), "update");

    assert.match(getNeedsYouText(), /updating/i);
    assert.doesNotMatch(getNeedsYouText(), /1\.4\.0/);
  });

  test("the reason outlasts a refresh of the page", async () => {
    await openPage(buildServer([refuse]));
    await press(findUpdateButton(), "update");

    await pressRefresh();

    assert.match(getNeedsYouText(), new RegExp(REASON));
  });

  test("the reason goes when the next attempt starts", async () => {
    await openPage(buildServer([refuse, neverAnswer]));
    await press(findUpdateButton(), "update");

    await press(findUpdateButton(), "update");

    assert.doesNotMatch(getNeedsYouText(), new RegExp(REASON));
  });

  test("a later release is announced without the reason an earlier one was refused for", async () => {
    const state = { availability: WAITING };
    await openPage(buildServer([refuse], state));
    await press(findUpdateButton(), "update");
    state.availability = buildAvailability("current", "1.5.0", "1.5.0");
    await pressRefresh();
    state.availability = buildAvailability("update-available", "1.5.0", "1.6.0");

    await pressRefresh();

    assert.match(getNeedsYouText(), /1\.6\.0/);
    assert.doesNotMatch(getNeedsYouText(), new RegExp(REASON));
  });
});
