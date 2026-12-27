// Remote device fetch: on the remote page every same-origin mutation carries the device's CSRF value in one shared place,
// read once from the session route, and the gate's 401 opens the sign-in page; the Mac's loopback page keeps the browser's own fetch.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { loadScreenModule } from "./lib/render-screen.js";

const UI_SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src/ui.jsx");
const REMOTE_ORIGIN = "https://studio-mac.local:16146";
const SESSION_URL = "/api/remote/session";
const CSRF_VALUE = "c2Vzc2lvbi1kZXJpdmVkLWNzcmYtdmFsdWU";

interface SentRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
}

interface FakeWindow {
  location: { protocol: string; origin: string; replace: (url: string) => void };
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

const ui = await loadScreenModule(UI_SRC, { Headers, URL, Request, Response });
const installRemoteFetch = ui.installRemoteFetch as (win: FakeWindow) => void;

/** Browser stand-in: records every request the page sends and every page it opens; the session route answers with `sessionStatuses`, any other with `status`. */
function createRemoteWindow(sessionStatuses: number[] = [200], status = 200): { win: FakeWindow; sent: SentRequest[]; opened: string[] } {
  const sent: SentRequest[] = [];
  const opened: string[] = [];
  const statuses = [...sessionStatuses];
  const win: FakeWindow = {
    location: { protocol: "https:", origin: REMOTE_ORIGIN, replace: (url) => opened.push(url) },
    fetch: async (input, init = {}) => {
      sent.push({ url: String(input), method: (init.method ?? "GET").toUpperCase(), headers: new Headers(init.headers) });
      if (String(input) !== SESSION_URL) return new Response("{}", { status });
      const sessionStatus = statuses.shift() ?? 200;
      const body = sessionStatus === 200 ? { csrf: CSRF_VALUE, device: { id: "3", label: "Pixel 8" } } : { error: "not_registered" };
      return new Response(JSON.stringify(body), { status: sessionStatus });
    },
  };
  return { win, sent, opened };
}

describe("remote page fetch adds the device CSRF value to same-origin mutations only", () => {
  const rows = [
    { name: "a same-origin POST carries it", url: "/api/queue/items/7/answer", method: "POST", expected: CSRF_VALUE },
    { name: "a same-origin PATCH carries it", url: "/api/clauded-docs/12", method: "PATCH", expected: CSRF_VALUE },
    { name: "a same-origin DELETE carries it", url: "/api/agents/x", method: "DELETE", expected: CSRF_VALUE },
    { name: "a same-origin PUT written in lower case carries it", url: "/api/model-config", method: "put", expected: CSRF_VALUE },
    { name: "an absolute same-origin URL carries it", url: `${REMOTE_ORIGIN}/api/dashboard/update`, method: "POST", expected: CSRF_VALUE },
    { name: "a same-origin GET carries none", url: "/api/health", method: "GET", expected: null },
    { name: "a cross-origin POST carries none", url: "https://cdn.jsdelivr.net/npm/x", method: "POST", expected: null },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const { win, sent } = createRemoteWindow();
      installRemoteFetch(win);

      await win.fetch(row.url, { method: row.method, headers: { "Content-Type": "application/json" } });

      const request = sent.find((entry) => entry.url === row.url);
      assert.ok(request, `${row.name}: request not sent`);
      assert.equal(request.headers.get("x-csrf-token"), row.expected, row.name);
      assert.equal(request.headers.get("content-type"), "application/json", `${row.name}: caller header kept`);
    });
  }
});

test("the session route is read once for every mutation the page sends", async () => {
  const { win, sent } = createRemoteWindow();
  installRemoteFetch(win);

  await Promise.all([win.fetch("/api/a", { method: "POST" }), win.fetch("/api/b", { method: "DELETE" }), win.fetch("/api/c", { method: "PATCH" })]);

  assert.equal(sent.filter((entry) => entry.url === SESSION_URL).length, 1);
});

test("a failed session read sends no mutation and is read again by the next one", async () => {
  const { win, sent } = createRemoteWindow([500, 200]);
  installRemoteFetch(win);

  await assert.rejects(win.fetch("/api/a", { method: "POST" }));
  await win.fetch("/api/b", { method: "POST" });

  assert.deepEqual(
    sent.map((entry) => `${entry.method} ${entry.url} ${entry.headers.get("x-csrf-token") ?? "-"}`),
    [`GET ${SESSION_URL} -`, `GET ${SESSION_URL} -`, `POST /api/b ${CSRF_VALUE}`],
  );
});

describe("only a 401 from the page's own origin opens the sign-in page, and the caller always gets the answer's status", () => {
  const rows = [
    { name: "a refused read opens it", url: "/api/health", method: "GET", status: 401, expected: ["/sign-in.html"] },
    { name: "a refused mutation opens it", url: "/api/model-config", method: "PUT", status: 401, expected: ["/sign-in.html"] },
    { name: "a denied route stays", url: "/api/health", method: "GET", status: 403, expected: [] },
    { name: "a rate limit stays", url: "/api/health", method: "GET", status: 429, expected: [] },
    { name: "a failed device lookup stays", url: "/api/health", method: "GET", status: 503, expected: [] },
    { name: "another origin's 401 stays", url: "https://cdn.jsdelivr.net/npm/x", method: "GET", status: 401, expected: [] },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const { win, opened } = createRemoteWindow([200], row.status);
      installRemoteFetch(win);

      const response = await win.fetch(row.url, { method: row.method });

      assert.deepEqual({ opened, status: response.status }, { opened: row.expected, status: row.status });
    });
  }
});

test("the Mac's loopback page keeps the browser's own fetch", () => {
  const { win } = createRemoteWindow();
  Object.assign(win.location, { protocol: "http:", origin: "http://127.0.0.1:16145" });
  const browserFetch = win.fetch;

  installRemoteFetch(win);

  assert.equal(win.fetch, browserFetch);
});
