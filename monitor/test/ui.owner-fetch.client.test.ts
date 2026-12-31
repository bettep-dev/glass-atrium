// Loopback page fetch: a same-origin request refused for its page session (403 owner_session) is sent once more after one
// shell re-read; every other answer is handed back as it came, and the remote page keeps the fetch it had.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { loadScreenModule } from "./lib/render-screen.js";

const UI_SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src/ui.jsx");
const PAGE_ORIGIN = "http://127.0.0.1:16145";
const SHELL_URL = "/";

interface SentRequest {
  readonly url: string;
  readonly method: string;
  readonly cache: string | undefined;
  readonly body: string | null;
  readonly signal: AbortSignal | null | undefined;
}

type Answer = (request: SentRequest) => Response | Promise<Response>;

interface FakeWindow {
  location: { protocol: string; origin: string };
  fetch: (input: string | Request, init?: RequestInit) => Promise<Response>;
}

// the page's timers, run when a test says so
const timers = new Map<number, () => void>();
let lastTimer = 0;
const ui = await loadScreenModule(UI_SRC, {
  Headers, URL, Request, Response, AbortController,
  setTimeout: (run: () => void) => { lastTimer += 1; timers.set(lastTimer, run); return lastTimer; },
  clearTimeout: (timer: number) => { timers.delete(timer); },
});
const installOwnerFetch = ui.installOwnerFetch as (win: FakeWindow) => void;

const refuseSession = (): Response => new Response(JSON.stringify({ error: "owner_session" }), { status: 403 });
const answerOk = (): Response => new Response(JSON.stringify({ ok: true }), { status: 200 });

/** Browser stand-in: records every request the page sends and answers each from `answer`. */
function createWindow(answer: Answer, protocol = "http:"): { win: FakeWindow; sent: SentRequest[] } {
  const sent: SentRequest[] = [];
  const win: FakeWindow = {
    location: { protocol, origin: PAGE_ORIGIN },
    fetch: async (input, init = {}) => {
      const isRequest = input instanceof Request;
      const request: SentRequest = {
        url: isRequest ? input.url : String(input),
        method: (init.method ?? (isRequest ? input.method : "GET")).toUpperCase(),
        cache: init.cache,
        body: isRequest ? await input.text() : typeof init.body === "string" ? init.body : null,
        signal: init.signal,
      };
      sent.push(request);
      return answer(request);
    },
  };
  return { win, sent };
}

/** The session is absent until the shell is re-read, as after a monitor restart under an open tab. */
function createRestartedMonitor(): Answer {
  let hasSession = false;
  return (request) => {
    if (request.url === SHELL_URL) {
      hasSession = true;
      return new Response("<!doctype html>", { status: 200 });
    }
    return hasSession ? answerOk() : refuseSession();
  };
}

test("a request refused for its page session is sent once more after one shell re-read", async () => {
  const { win, sent } = createWindow(createRestartedMonitor());
  installOwnerFetch(win);

  const response = await win.fetch("/api/model-config", { method: "PUT", body: '{"a":1}' });

  assert.equal(response.status, 200);
  assert.deepEqual(
    sent.map((entry) => `${entry.method} ${entry.url}`),
    ["PUT /api/model-config", "GET /", "PUT /api/model-config"],
  );
  assert.equal(sent[1]?.cache, "no-store", "the re-read reaches the monitor, never the browser cache");
  assert.equal(sent[2]?.body, '{"a":1}', "the second send carries the same body");
});

test("requests refused together share one shell re-read", async () => {
  const { win, sent } = createWindow(createRestartedMonitor());
  installOwnerFetch(win);

  const responses = await Promise.all([win.fetch("/api/queue/items"), win.fetch("/api/outcomes/3/close", { method: "PATCH" }), win.fetch("/api/dashboard/update", { method: "POST" })]);

  assert.deepEqual(
    responses.map((response) => response.status),
    [200, 200, 200],
  );
  assert.equal(sent.filter((entry) => entry.url === SHELL_URL).length, 1);
});

test("a refused Request object is handed back as it came: its body is spent by the first send", async () => {
  const { win, sent } = createWindow(createRestartedMonitor());
  installOwnerFetch(win);

  const response = await win.fetch(new Request(`${PAGE_ORIGIN}/api/clauded-docs/group`, { method: "POST", body: '{"ids":[1,2]}' }));

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "owner_session" });
  assert.deepEqual(
    sent.map((entry) => entry.body),
    ['{"ids":[1,2]}'],
    "sent once, and no shell re-read",
  );
});

test("an answer with no status is handed back untouched", async () => {
  const answer = { ok: true, json: async () => ({ rows: [] }) } as unknown as Response;
  const { win, sent } = createWindow(() => answer);
  installOwnerFetch(win);

  assert.equal(await win.fetch("/api/health"), answer);
  assert.equal(sent.length, 1);
});

test("a request still refused after the re-read is handed back, never sent a third time", async () => {
  const { win, sent } = createWindow((request) => (request.url === SHELL_URL ? new Response("<!doctype html>", { status: 200 }) : refuseSession()));
  installOwnerFetch(win);

  const response = await win.fetch("/api/agents/x", { method: "DELETE" });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "owner_session" });
  assert.equal(sent.filter((entry) => entry.url === "/api/agents/x").length, 2);
});

test("a failed shell re-read hands the first answer back", async () => {
  const rows = [
    { name: "the shell answers an error", shell: (): Response => new Response("", { status: 503 }) },
    {
      name: "the shell read throws",
      shell: (): Response => {
        throw new TypeError("network down");
      },
    },
  ];
  for (const row of rows) {
    const { win, sent } = createWindow((request) => (request.url === SHELL_URL ? row.shell() : refuseSession()));
    installOwnerFetch(win);

    const response = await win.fetch("/api/model-config", { method: "PUT" });

    assert.equal(response.status, 403, row.name);
    assert.deepEqual(await response.json(), { error: "owner_session" }, `${row.name}: the body is still readable`);
    assert.equal(sent.filter((entry) => entry.url === "/api/model-config").length, 1, row.name);
  }
});

test("a shell re-read that never answers ends at the read limit: requests refused together share it, and the next refused one starts another", async () => {
  const NO_ANSWER = "no answer";
  // long past every stubbed answer → a request still waiting then waits for good
  const getStatuses = (requests: Array<Promise<Response>>) =>
    Promise.race([Promise.all(requests).then((responses) => responses.map((response) => response.status)), new Promise((done) => setTimeout(done, 100, NO_ANSWER))]);
  const monitor = createRestartedMonitor();
  let isShellSilent = true;
  const { win, sent } = createWindow((request) => (request.url === SHELL_URL && isShellSilent ? new Promise<Response>(() => undefined) : monitor(request)));
  installOwnerFetch(win);
  const getShellReads = () => sent.filter((entry) => entry.url === SHELL_URL);

  const refused = [win.fetch("/api/queue/items"), win.fetch("/api/queue/count")];
  const before = { statuses: await getStatuses(refused), shellReads: getShellReads().length };
  for (const run of [...timers.values()]) run();
  const after = { statuses: await getStatuses(refused), isEnded: getShellReads()[0]?.signal?.aborted };
  isShellSilent = false;
  const next = { statuses: await getStatuses([win.fetch("/api/queue/items")]), shellReads: getShellReads().length };

  assert.deepEqual({ before, after, next }, {
    before: { statuses: NO_ANSWER, shellReads: 1 },
    after: { statuses: [403, 403], isEnded: true },
    next: { statuses: [200], shellReads: 2 },
  });
});

test("every other answer is handed back as it came, with no shell re-read", async () => {
  const rows = [
    { name: "a 200", answer: answerOk },
    { name: "a 403 for another reason", answer: (): Response => new Response(JSON.stringify({ error: "not_page_origin" }), { status: 403 }) },
    { name: "a 403 with no JSON body", answer: (): Response => new Response("Forbidden", { status: 403 }) },
    { name: "a 500 naming the session", answer: (): Response => new Response(JSON.stringify({ error: "owner_session" }), { status: 500 }) },
  ];
  for (const row of rows) {
    const { win, sent } = createWindow(row.answer);
    installOwnerFetch(win);

    const response = await win.fetch("/api/model-config", { method: "PUT" });

    assert.equal(response.status, row.answer().status, row.name);
    assert.equal(sent.length, 1, row.name);
  }
});

test("a request to another origin is never sent twice", async () => {
  const { win, sent } = createWindow(refuseSession);
  installOwnerFetch(win);

  const response = await win.fetch("https://cdn.jsdelivr.net/npm/x");

  assert.equal(response.status, 403);
  assert.equal(sent.length, 1);
});

test("the remote page keeps the fetch it had", async () => {
  const { win } = createWindow(refuseSession, "https:");
  const browserFetch = win.fetch;

  installOwnerFetch(win);

  assert.equal(win.fetch, browserFetch);
});
