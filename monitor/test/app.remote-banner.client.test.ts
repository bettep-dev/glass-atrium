// Remote banner acts: a registered device signs itself out (back to the sign-in page) or turns remote access off for every device
// (the listener closes, so the page stays and says so); a refused act never leaves the page, except that the page of a device
// removed on the Mac opens sign-in at its first refused request.
import test, { after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import Fastify, { type InjectOptions } from "fastify";
import React from "react";

import { DeviceConnections } from "../src/server/remote/connections.js";
import { registerRemoteGate } from "../src/server/remote/gate.js";
import { DEVICE_COOKIE, getCsrfToken } from "../src/server/remote/session.js";
import { getUnlimitedAnswer, IDLE_QUEUE_NAV, TweaksPanel } from "./lib/app-shell-names.js";
import { collectText, createReactStub, createStatefulReact, findNodes, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_SRC = resolve(HERE, "../public/src/app.jsx");
const UI_SRC = resolve(HERE, "../public/src/ui.jsx");

interface SentRequest {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}

type RemoteAct = "logout" | "off";

const react = createReactStub();
const SESSION_URL = "/api/remote/session";
const uiGlobals = { React: react, setInterval: () => 0, clearInterval: () => undefined, Headers, URL, Request };
const ui = (await loadScreenModule(UI_SRC, uiGlobals)).UI as Record<string, unknown>;

async function loadApp() {
  const sent: SentRequest[] = [];
  const replaced: string[] = [];
  const mod = await loadScreenModule(APP_SRC, {
    React: react,
    ReactDOM: { createRoot: () => ({ render: () => undefined }) },
    UI: ui,
    // the shell imports the health model; the banner under test reads none of its names
    HealthModel: {},
    location: { protocol: "https:", origin: "https://studio-mac.local:16146", hash: "", replace: (url: string) => replaced.push(url) },
    document: { getElementById: () => null, querySelector: () => null, documentElement: { setAttribute: () => undefined } },
    fetch: async (url: string, init: RequestInit = {}) => {
      // the page's shared CSRF read → answered, kept out of the acts under test
      if (url === SESSION_URL) return new Response(JSON.stringify({ csrf: "c3Jm", device: { id: "3", label: "Pixel 8" } }), { status: 200 });
      sent.push({ url, method: init.method ?? "GET", body: init.body });
      return Response.json({});
    },
  });
  return { deleteRemoteAccess: mod.deleteRemoteAccess as (act: RemoteAct) => Promise<string>, RemoteBanner: mod.RemoteBanner, sent, replaced };
}

describe("a remote device reduces access from its own banner", () => {
  test("signing out posts an empty logout and opens the sign-in page", async () => {
    const app = await loadApp();

    await app.deleteRemoteAccess("logout");

    assert.deepEqual(app.sent, [{ url: "/api/remote/logout", method: "POST", body: undefined }]);
    assert.deepEqual(app.replaced, ["/sign-in.html"]);
  });

  test("turning remote access off posts an empty off and stays on the page, now closed", async () => {
    const app = await loadApp();

    const state = await app.deleteRemoteAccess("off");

    assert.deepEqual(app.sent, [{ url: "/api/remote/off", method: "POST", body: undefined }]);
    assert.equal(state, "closed");
    assert.deepEqual(app.replaced, []);
  });
});

// what the owner sees on the whole mounted page: real React + react-dom on a jsdom document, the remote listener's own gate behind its fetch
describe("the mounted remote page", () => {
  type PageWindow = Window & typeof globalThis;
  type Answer = (path: string, init?: RequestInit) => Promise<Response>;
  interface Root {
    render: (node: unknown) => void;
    unmount: () => void;
  }
  // jsdom ships no types → the one constructor used here, typed by hand
  const require = createRequire(import.meta.url);
  const { JSDOM } = require("jsdom") as { JSDOM: new (html: string) => { window: PageWindow } };
  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  // react-dom reads the global window (event priority) → the jsdom window stands in for this file's run
  const host = globalThis as Record<string, unknown>;
  Object.assign(host, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const ReactDOM = require("react-dom/client") as { createRoot: (container: unknown) => Root };
  let root: Root | null = null;
  afterEach(async () => {
    await React.act(async () => root?.unmount());
    root = null;
  });
  after(() => {
    for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) delete host[name];
  });

  const HOST = "studio-mac.local:16146";
  const SIGN_IN_URL = "/sign-in.html";
  const POLL_MS = 60_000;

  // one device behind the real gate, through inject → the gate's own refusals, its count of them and the block they end in
  async function createGate() {
    const credential = "cGl4ZWwtOC1kZXZpY2UtY3JlZGVudGlhbC12YWx1ZQ";
    const clock = { now: Date.parse("2026-12-25T09:00:00.123Z") };
    const store: { device: "registered" | "removed" | "unreadable" } = { device: "registered" };
    const app = Fastify();
    await registerRemoteGate(app, {
      getHosts: () => new Set([HOST]),
      getPageOrigins: () => new Set([`https://${HOST}`]),
      findDevice: async () => {
        if (store.device === "unreadable") throw new Error("device store unreachable");
        return store.device === "registered" ? { id: 3n, label: "Pixel 8" } : null;
      },
      getRouteClass: () => "page",
      preAuthRoutes: new Set([`GET ${SIGN_IN_URL}`]),
      connections: new DeviceConnections(),
      audit: { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined },
      now: () => clock.now,
    });
    app.get(SESSION_URL, async () => ({ csrf: getCsrfToken(credential), device: { id: "3", label: "Pixel 8" } }));
    app.get("/api/*", async () => ({}));
    app.get(SIGN_IN_URL, async () => "sign-in page");
    const asked: string[] = [];
    const answer: Answer = async (path, init = {}) => {
      asked.push(path);
      const headers = { host: HOST, cookie: `${DEVICE_COOKIE.NAME}=${credential}` };
      const reply = await app.inject({ method: (init.method ?? "GET") as InjectOptions["method"], url: path, headers });
      return new Response(reply.body, { status: reply.statusCode });
    };
    return { answer, asked, clock, store };
  }

  async function openPage(answer: Answer) {
    const { document } = window;
    const opened: string[] = [];
    const polls: (() => void)[] = [];
    const pending = new Set<Promise<Response>>();
    // one step, with everything it asks for answered and drawn
    const act = (step: () => void) =>
      React.act(async () => {
        step();
        do {
          await Promise.allSettled([...pending]);
          await new Promise((turn) => setImmediate(turn));
        } while (pending.size > 0);
      });
    const env = { React, document, Headers, URL, Request, setInterval: () => 0, clearInterval: () => undefined };
    const pageUi = (await loadScreenModule(UI_SRC, env)).UI as Record<string, unknown>;
    await React.act(async () => {
      await loadScreenModule(APP_SRC, {
        ...env,
        setInterval: (poll: () => void) => polls.push(poll),
        ReactDOM: { createRoot: (container: unknown) => (root = ReactDOM.createRoot(container)) },
        UI: pageUi,
        HealthModel: { foldHarness: () => ({ status: "loading" }) },
        QueueNav: IDLE_QUEUE_NAV,
        getLimitedAnswer: getUnlimitedAnswer,
        TweaksPanel,
        ScreenDashboard: () => null,
        useTweaks: () => [{ density: "comfortable" }, () => undefined],
        location: { protocol: "https:", origin: `https://${HOST}`, hash: "#dashboard", replace: (url: string) => opened.push(url) },
        history: { replaceState: () => undefined },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        fetch: (path: string, init?: RequestInit) => {
          const reply: Promise<Response> = answer(path, init).finally(() => pending.delete(reply));
          pending.add(reply);
          return reply;
        },
      });
    });
    await act(() => undefined);
    const find = (name: string) => Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === name);
    const press = async (name: string) => {
      const button = find(name);
      assert.ok(button, `the page offers ${name}`);
      await act(() => button.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
    };
    const poll = () => act(() => polls.forEach((read) => read()));
    return { opened, find, press, poll, getAlert: () => document.querySelector('[role="alert"]')?.textContent ?? null };
  }

  // the browser asks before it drops unsaved input → an owner can keep a page open after it was told to leave
  async function keepOpen(gate: Awaited<ReturnType<typeof createGate>>, page: Awaited<ReturnType<typeof openPage>>, minutes: number) {
    for (let minute = 0; minute < minutes; minute += 1) {
      gate.clock.now += POLL_MS;
      await page.poll();
    }
  }

  test("the page of a device removed on the Mac opens sign-in at its next poll and asks the monitor nothing more", async () => {
    const gate = await createGate();
    const page = await openPage(gate.answer);
    await keepOpen(gate, page, 1);
    assert.deepEqual(page.opened, [], "a registered device stays on the page");

    gate.store.device = "removed";
    await keepOpen(gate, page, 1);
    const askedCount = gate.asked.length;
    await keepOpen(gate, page, 10);

    assert.deepEqual({ opened: page.opened, askedLater: gate.asked.slice(askedCount) }, { opened: [SIGN_IN_URL], askedLater: [] });
  });

  const signOutRows = [
    { name: "pressed before the next poll", onOpen: "registered", minutes: 0 },
    { name: "pressed before the next poll, the first session read failed", onOpen: "unreadable", minutes: 0 },
    { name: "pressed on a page kept open for ten minutes", onOpen: "registered", minutes: 10 },
    { name: "pressed on a page kept open for ten minutes, the first session read failed", onOpen: "unreadable", minutes: 10 },
  ] as const;
  for (const row of signOutRows) {
    test(`Sign out of a device removed on the Mac opens a sign-in page that answers, with no failure line: ${row.name}`, async () => {
      const gate = await createGate();
      gate.store.device = row.onOpen;
      const page = await openPage(gate.answer);
      gate.store.device = "removed";
      await keepOpen(gate, page, row.minutes);
      page.opened.length = 0;

      await page.press("Sign out");

      const signIn = await gate.answer(SIGN_IN_URL);
      assert.deepEqual({ opened: page.opened, alert: page.getAlert(), signInStatus: signIn.status }, { opened: [SIGN_IN_URL], alert: null, signInStatus: 200 });
    });
  }

  test("Turn off from a device removed on the Mac opens sign-in and never reads as done", async () => {
    const gate = await createGate();
    const page = await openPage(gate.answer);
    gate.store.device = "removed";

    await page.press("Turn off remote access");

    assert.deepEqual(page.opened, [SIGN_IN_URL]);
    assert.match(page.getAlert() ?? "", /Turn off failed — try again/);
  });

  const refuse = (status: number, error: string): Answer => async () => Response.json({ error }, { status });
  const failedRows: { name: string; onPress: Answer }[] = [
    { name: "refused by the gate for a registered device", onPress: refuse(403, "not_page_origin") },
    { name: "the monitor cannot look the device up", onPress: refuse(503, "device_lookup_unavailable") },
    { name: "the Mac is out of reach", onPress: async () => Promise.reject(new TypeError("Failed to fetch")) },
  ];
  for (const row of failedRows) {
    test(`a failed Sign out stays on the page, says so and can be pressed again: ${row.name}`, async () => {
      let { answer } = await createGate();
      const page = await openPage((path, init) => answer(path, init));
      answer = row.onPress;

      await page.press("Sign out");

      assert.deepEqual({ opened: page.opened, isOffered: page.find("Sign out") !== undefined }, { opened: [], isOffered: true });
      assert.match(page.getAlert() ?? "", /Sign out failed — try again/);
    });
  }
});

test("the banner names the device and offers sign out and turn off as buttons", async () => {
  const app = await loadApp();

  const tree = renderScreen((react.createElement as (t: unknown, p: unknown) => unknown)(app.RemoteBanner, {})) as RenderedNode;

  const buttons = findNodes(tree, (node) => node.type === "button").map((node) => collectText(node).trim());
  assert.deepEqual(buttons, ["Sign out", "Turn off remote access"]);
  assert.match(collectText(tree), /Remote device/);
});

test("of the banner's acts only the one that ends access for every device wears the red outline", async () => {
  const app = await loadApp();

  const tree = renderScreen((react.createElement as (t: unknown, p: unknown) => unknown)(app.RemoteBanner, {})) as RenderedNode;

  const edges = findNodes(tree, (node) => node.type === "button").map((node) => [
    collectText(node).trim(),
    // props are untyped → a button's style is a React style object or absent
    (node.props.style as { borderColor?: string } | undefined)?.borderColor,
  ]);
  assert.deepEqual(edges, [["Sign out", undefined], ["Turn off remote access", "rgb(var(--crit))"]]);
});

// a long device label cut by the banner's width → the label becomes a button that opens it in full; a label that fits stays plain text
describe("the banner's device label", () => {
  const LONG = "Owner's test phone, large model (work, second account)";
  type Element = { type: unknown; props: Record<string, unknown> };
  async function mountLabel(label: string, size: { scrollWidth: number; clientWidth: number }) {
    const stateful = createStatefulReact();
    const react = { ...stateful.react, useLayoutEffect: stateful.react.useEffect };
    const listeners: string[] = [];
    const mod = await loadScreenModule(APP_SRC, {
      React: react,
      ReactDOM: { createRoot: () => ({ render: () => undefined }) },
      UI: ui,
      HealthModel: {},
      location: { protocol: "https:", origin: "https://studio-mac.local:16146", hash: "", replace: () => undefined },
      document: { getElementById: () => null, querySelector: () => null, documentElement: { setAttribute: () => undefined } },
      addEventListener: (type: string) => listeners.push(type),
      removeEventListener: () => undefined,
    });
    const Label = mod.RemoteDeviceLabel as (props: { label: string }) => Element;
    // one commit: render, attach the measured box to the ref, run the layout effect
    const commit = () => {
      stateful.resetCursor();
      const element = Label({ label });
      (element.props.ref as { current: unknown }).current = size;
      stateful.flushEffects();
      return element;
    };
    commit();
    return { commit, listeners };
  }

  test("a label that fits stays plain text with its full words in the title", async () => {
    const { commit } = await mountLabel("Pixel 8", { scrollWidth: 60, clientWidth: 120 });
    const element = commit();
    assert.deepEqual([element.type, element.props.title, collectText(renderScreen(element) as RenderedNode).replace(/\s+/g, " ")], ["span", "Pixel 8", "Remote device · Pixel 8"]);
  });

  test("a cut label is a button that a press opens in full and a second press folds", async () => {
    const { commit, listeners } = await mountLabel(LONG, { scrollWidth: 400, clientWidth: 120 });
    const folded = commit();
    (folded.props.onClick as () => void)();
    const opened = commit();
    (opened.props.onClick as () => void)();
    const refolded = commit();
    assert.deepEqual(
      [folded.type, folded.props["aria-expanded"], opened.props["aria-expanded"], refolded.props["aria-expanded"], folded.props.title],
      ["button", false, true, false, LONG],
    );
    assert.ok(listeners.includes("resize"), "a window resize measures the label again");
  });
});
