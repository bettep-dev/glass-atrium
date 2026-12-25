// What the owner reads and can do on the mounted Remote access page: real React + react-dom on a jsdom document over the
// shipped client files, against a made-up server. Assertions read and press named controls, never the markup behind them.
//
// Runner: npx tsx --test test/remote-access.page.client.test.ts

import test, { after, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import React from "react";
import { REMOTE_ADMIN_PATH } from "../src/server/remote/admin-routes.js";
import { loadScreenModule } from "./lib/render-screen.js";

type PageWindow = Window & typeof globalThis;
type Server = (path: string, method: string) => Response | Promise<Response>;
interface Root {
  render: (node: unknown) => void;
  unmount: () => void;
}
interface Device {
  id: string;
  label: string;
  createdAt: string;
  lastSeenAt: string | null;
}

// jsdom ships no types → the one constructor used here, typed by hand
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string, options: { url: string }) => { window: PageWindow } };

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");

// react-dom reads the global window (event priority) → the jsdom window stands in for this file's run
const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost/#remote-access" });
const { document } = window;
const host = globalThis as Record<string, unknown>;
Object.assign(host, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = require("react-dom/client") as { createRoot: (container: unknown) => Root };

const page: { server: Server; root: Root | null; intervals: Map<number, () => void>; intervalId: number } = {
  server: () => answer({}), root: null, intervals: new Map(), intervalId: 0,
};
const env = {
  React, window, document, location: window.location, history: window.history, navigator: window.navigator, File, setTimeout, clearTimeout, AbortController, URL,
  setInterval: (run: () => void) => {
    page.intervals.set(++page.intervalId, run);
    return page.intervalId;
  },
  clearInterval: (id: number) => page.intervals.delete(id),
  fetch: async (url: string, init?: { method?: string }) => page.server(url, init?.method ?? "GET"),
};
await loadScreenModule(resolve(SRC, "ui.jsx"), env);
const ScreenRemoteAccess = (await loadScreenModule(resolve(SRC, "screens/remote-access.jsx"), env)).ScreenRemoteAccess as React.FunctionComponent;

afterEach(async () => {
  await React.act(async () => page.root?.unmount());
  page.root = null;
});
after(() => {
  for (const name of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) delete host[name];
});

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

// every answer the server gives settles in microtasks → one macrotask lets a whole read, and the reads it starts, land
const settle = () => React.act(async () => { await new Promise((done) => setTimeout(done, 0)); });

async function openPage(server: Server): Promise<void> {
  page.server = server;
  page.root = createRoot(document.getElementById("root"));
  await React.act(async () => page.root?.render(React.createElement(ScreenRemoteAccess)));
  await settle();
}

const getButtonName = (button: Element) => (button.getAttribute("aria-label") ?? button.textContent ?? "").trim();
const getButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>("button"));

async function press(name: string): Promise<void> {
  const button = getButtons().find((candidate) => getButtonName(candidate) === name);
  assert.ok(button, `no "${name}" among ${getButtons().map(getButtonName).join(" | ")}`);
  await React.act(async () => button.click());
  await settle();
}

// everything the page repeats on its own runs once
async function passTime(): Promise<void> {
  await React.act(async () => { for (const run of [...page.intervals.values()]) run(); });
  await settle();
}

describe("the registered devices when an older read answers after a newer one", () => {
  const SETUP = {
    enabled: true,
    isOffByDevice: false,
    listenReason: "trusted",
    hasRouter: true,
    isNetworkTrusted: true,
    trustedCount: 1,
    isAnswering: true,
    hostName: "studio-mac.local",
    address: "192.0.2.10",
    port: 16146,
    deviceLimit: 10,
    fingerprint: Array.from({ length: 32 }, () => "AB").join(":"),
  };
  const buildDevice = (id: string, label: string): Device => ({ id, label, createdAt: "2026-06-01T10:00:00.000Z", lastSeenAt: null });

  /** A Mac with two registered devices; its device list is answered as it stood when the read began, by `reply` at once unless a test changes it. */
  function buildMac() {
    const late: Array<() => void> = [];
    const answerNow = (list: Response): Response | Promise<Response> => list;
    const mac = {
      devices: [buildDevice("1", "first phone"), buildDevice("2", "second phone")],
      reply: answerNow,
      server: ((path, method) => {
        if (method === "DELETE") {
          mac.devices = mac.devices.filter((device) => path !== `${REMOTE_ADMIN_PATH.DEVICES}/${device.id}`);
          return answer({ revoked: 1 });
        }
        if (path === REMOTE_ADMIN_PATH.REGISTRATION) return answer({ code: "ABCD2345" });
        if (path === REMOTE_ADMIN_PATH.SETUP) return answer(SETUP);
        return path === REMOTE_ADMIN_PATH.DEVICES ? mac.reply(answer({ devices: mac.devices })) : answer({});
      }) as Server,
      // the device reads `start` begins keep their answers until releaseLate
      holdReads: async (start: () => Promise<void>) => {
        mac.reply = (list) => new Promise((land) => late.push(() => land(list)));
        await start();
        mac.reply = answerNow;
        assert.ok(late.length > 0, "a device read is on its way");
      },
      failReads: async (start: () => Promise<void>) => {
        mac.reply = () => answer({ error: "internal" }, 500);
        await start();
        mac.reply = answerNow;
      },
      releaseLate: async () => {
        for (const land of late.splice(0)) land();
        await settle();
      },
    };
    return mac;
  }

  // the page with a registration code open → it looks for the new device on its own
  async function openCode(): Promise<ReturnType<typeof buildMac>> {
    const mac = buildMac();
    await openPage(mac.server);
    for (const name of ["Connect a device", "iPhone or iPad", "Trouble?", "Go to step 5", "Show QR code"]) await press(name);
    return mac;
  }

  // a registered device is one the page offers to remove
  const getRegistered = () => getButtons().map((button) => /^Remove (.+ phone)$/.exec(getButtonName(button))?.[1]).filter(Boolean);
  const refresh = () => press("Refresh remote access");

  const reads = [
    { name: "a look for a new device", start: passTime },
    { name: "a refresh", start: refresh },
  ];
  for (const { name, start } of reads) {
    test(`${name} begun before a removal and answered after it does not bring the device back`, async () => {
      const mac = await openCode();
      await mac.holdReads(start);
      await press("Remove second phone");
      assert.deepEqual(getRegistered(), ["first phone"], "the removal shows at once");

      await mac.releaseLate();

      assert.deepEqual(getRegistered(), ["first phone"]);
    });
  }

  test("a device that registers while a refresh is on its way is listed once the page has looked again", async () => {
    const mac = await openCode();
    await mac.holdReads(refresh);
    mac.devices = [...mac.devices, buildDevice("3", "third phone")];
    await passTime();

    await mac.releaseLate();
    await passTime();

    assert.deepEqual(getRegistered(), ["first phone", "second phone", "third phone"]);
  });

  test("a look for a new device that is due while a refresh is on its way leaves the page able to refresh again", async () => {
    const mac = await openCode();
    await mac.holdReads(refresh);
    await passTime();
    await mac.releaseLate();
    mac.devices = [...mac.devices, buildDevice("3", "third phone")];

    await refresh();

    assert.deepEqual(getRegistered(), ["first phone", "second phone", "third phone"]);
  });

  for (const { name, start } of reads) {
    test(`${name} that fails does not stop the page from finding a new device`, async () => {
      const mac = await openCode();
      await mac.failReads(start);
      mac.devices = [...mac.devices, buildDevice("3", "third phone")];

      await passTime();

      assert.deepEqual(getRegistered(), ["first phone", "second phone", "third phone"]);
    });
  }
});
