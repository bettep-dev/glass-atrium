// Remote banner acts: a registered device signs itself out (back to the sign-in page) or turns remote access off for every device
// (the listener closes, so the page stays and says so); a refused act never leaves the page, except that a device already
// removed on the Mac is signed out.
import test, { after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import React from "react";

import { IDLE_QUEUE_NAV, TweaksPanel } from "./lib/app-shell-names.js";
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

async function loadApp(status: number) {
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
      return new Response(JSON.stringify(status < 300 ? {} : { error: "not_page_origin" }), { status });
    },
  });
  return { deleteRemoteAccess: mod.deleteRemoteAccess as (act: RemoteAct) => Promise<string>, RemoteBanner: mod.RemoteBanner, sent, replaced };
}

describe("a remote device reduces access from its own banner", () => {
  test("signing out posts an empty logout and opens the sign-in page", async () => {
    const app = await loadApp(200);

    await app.deleteRemoteAccess("logout");

    assert.deepEqual(app.sent, [{ url: "/api/remote/logout", method: "POST", body: undefined }]);
    assert.deepEqual(app.replaced, ["/sign-in.html"]);
  });

  test("turning remote access off posts an empty off and stays on the page, now closed", async () => {
    const app = await loadApp(200);

    const state = await app.deleteRemoteAccess("off");

    assert.deepEqual(app.sent, [{ url: "/api/remote/off", method: "POST", body: undefined }]);
    assert.equal(state, "closed");
    assert.deepEqual(app.replaced, []);
  });

  for (const act of ["logout", "off"] as const) {
    test(`a refused ${act} rejects and never leaves the page`, async () => {
      const app = await loadApp(403);

      await assert.rejects(app.deleteRemoteAccess(act));

      assert.deepEqual(app.replaced, [], act);
    });
  }
});

// what the owner sees on the whole mounted page: real React + react-dom on a jsdom document, a made-up gate behind its fetch
describe("a press on the mounted remote page", () => {
  type PageWindow = Window & typeof globalThis;
  type Gate = (path: string) => Response;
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

  // the gate's answers (remote/gate.ts): a removed device gets this 401 on every route, the session read included
  const REMOVED: Gate = () => Response.json({ error: "not_registered" }, { status: 401 });
  const UNAVAILABLE: Gate = () => Response.json({ error: "device_lookup_unavailable" }, { status: 503 });
  const REGISTERED: Gate = (path) => Response.json(path === SESSION_URL ? { csrf: "c3Jm", device: { id: "3", label: "Pixel 8" } } : {});
  const unreached: Gate = () => {
    throw new TypeError("Failed to fetch");
  };

  // opens the page under one gate, then presses the named button under another
  async function press(name: string, { onOpen, onPress }: { onOpen: Gate; onPress: Gate }) {
    const { document } = window;
    const opened: string[] = [];
    let gate = onOpen;
    const env = { React, document, Headers, URL, Request, setInterval: () => 0, clearInterval: () => undefined };
    const pageUi = (await loadScreenModule(UI_SRC, env)).UI as Record<string, unknown>;
    await React.act(async () => {
      await loadScreenModule(APP_SRC, {
        ...env,
        ReactDOM: { createRoot: (container: unknown) => (root = ReactDOM.createRoot(container)) },
        UI: pageUi,
        HealthModel: { foldHarness: () => ({ status: "loading" }) },
        QueueNav: IDLE_QUEUE_NAV,
        TweaksPanel,
        ScreenDashboard: () => null,
        useTweaks: () => [{ density: "comfortable" }, () => undefined],
        location: { protocol: "https:", origin: "https://studio-mac.local:16146", hash: "#dashboard", replace: (url: string) => opened.push(url) },
        history: { replaceState: () => undefined },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        fetch: async (path: string) => gate(path),
      });
    });
    const find = () => Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === name);
    assert.deepEqual([opened, find() !== undefined], [[], true], `the page opened and offers ${name}`);
    gate = onPress;
    await React.act(async () => {
      find()?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      await new Promise((settle) => setImmediate(settle));
    });
    return { opened, alert: document.querySelector('[role="alert"]')?.textContent ?? null, isOffered: find() !== undefined };
  }

  const signOutRows = [
    { name: "a device removed on the Mac while the page is open", onOpen: REGISTERED },
    { name: "a removed device whose first session read had failed", onOpen: UNAVAILABLE },
  ];
  for (const row of signOutRows) {
    test(`Sign out ends on the sign-in page, with no failure line: ${row.name}`, async () => {
      const { opened, alert } = await press("Sign out", { onOpen: row.onOpen, onPress: REMOVED });

      assert.deepEqual({ opened, alert }, { opened: ["/sign-in.html"], alert: null });
    });
  }

  const failedRows = [
    { name: "Sign out while the monitor cannot look the device up", button: "Sign out", onPress: UNAVAILABLE, line: /Sign out failed — try again/ },
    { name: "Sign out while the Mac is out of reach", button: "Sign out", onPress: unreached, line: /Sign out failed — try again/ },
    { name: "Turn off from a removed device, which leaves remote access on", button: "Turn off remote access", onPress: REMOVED, line: /Turn off failed — try again/ },
  ];
  for (const row of failedRows) {
    test(`a failed act stays on the page, says so and can be pressed again: ${row.name}`, async () => {
      const { opened, alert, isOffered } = await press(row.button, { onOpen: REGISTERED, onPress: row.onPress });

      assert.deepEqual({ opened, isOffered }, { opened: [], isOffered: true });
      assert.match(alert ?? "", row.line);
    });
  }
});

test("the banner names the device and offers sign out and turn off as buttons", async () => {
  const app = await loadApp(200);

  const tree = renderScreen((react.createElement as (t: unknown, p: unknown) => unknown)(app.RemoteBanner, {})) as RenderedNode;

  const buttons = findNodes(tree, (node) => node.type === "button").map((node) => collectText(node).trim());
  assert.deepEqual(buttons, ["Sign out", "Turn off remote access"]);
  assert.match(collectText(tree), /Remote device/);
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
