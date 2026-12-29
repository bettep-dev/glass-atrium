// Remote access screen (the Mac's loopback page): every state the spec draws, its words, the confirms that widen or end access,
// and the Mac-only routes it calls; the remote page never offers it.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { CA_DOWNLOAD, CONFIRM_HEADER, MAC_PAGE_HEADER, REMOTE_ADMIN_PATH } from "../src/server/remote/admin-routes.js";
import { getAttachmentDisposition } from "../src/server/response-headers.js";
import { REGISTRATION_CODE } from "../src/server/remote/registration-code.js";
import { collectText, createStatefulReact, findNodes, isEmptyStateInfo, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
const SCREEN_SRC = resolve(SRC, "screens/remote-access.jsx");
// the file GET /dist/screens/remote-access.js serves to every registered device (npm test → pretest builds it)
const SCREEN_BUNDLE = resolve(SRC, "../dist/screens/remote-access.js");
// the encoder the shell loads before the screen (index.html), run as the page runs it
const QR_ENCODER = vm.runInNewContext(`${readFileSync(resolve(SRC, "../assets/vendor/qrcode-generator-2.0.4.js"), "utf8")}\nqrcode`, { module: undefined, define: undefined });

interface SentRequest {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
  readonly pageHeader: string | null;
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Record<string, string>;
}

const ui = (await loadScreenModule(resolve(SRC, "ui.jsx"))).UI as Record<string, unknown>;

async function loadScreen(answer: Answer = { status: 200, body: {} }) {
  const sent: SentRequest[] = [];
  const mod = await loadScreenModule(SCREEN_SRC, {
    UI: ui,
    qrcode: QR_ENCODER,
    navigator: {},
    File,
    fetch: async (url: string, init: RequestInit = {}) => {
      sent.push({ url, method: init.method ?? "GET", body: init.body, pageHeader: new Headers(init.headers).get(MAC_PAGE_HEADER.NAME) });
      return new Response(JSON.stringify(answer.body), { status: answer.status, statusText: "x", headers: answer.headers });
    },
  });
  return { mod, sent };
}

const ROUTER = "192.168.0.1";
const FINGERPRINT = "9A:3F:1C:07:5E:B2:44:D0:61:0B:F8:2A:93:7C:E5:18:C4:2D:70:AB:06:9E:53:F1:8B:14:D7:3A:6F:20:CE:95";
const SETUP_ON = {
  enabled: true,
  isOffByDevice: false,
  listenReason: "trusted",
  hasRouter: true,
  isNetworkTrusted: true,
  trustedCount: 1,
  isAnswering: true,
  hostName: "studio-mac.local",
  address: "192.168.0.12",
  port: 16146,
  deviceLimit: 10,
  fingerprint: FINGERPRINT,
};
const SETUP_OFF = { ...SETUP_ON, enabled: false, listenReason: "disabled", isNetworkTrusted: false, trustedCount: 0, isAnswering: false };
// remote-access-switch.unit.test.ts → the device-off facts row, as getSetupFacts returned it, + the route's fingerprint
const SETUP_OFF_BY_DEVICE = {
  enabled: false,
  isOffByDevice: true,
  listenReason: "disabled",
  hasRouter: true,
  isNetworkTrusted: true,
  trustedCount: 1,
  isAnswering: false,
  hostName: "owner-mac.local",
  address: "192.168.0.24",
  port: 16443,
  deviceLimit: 10,
  fingerprint: FINGERPRINT,
};
const DEVICES = [
  { id: "3", label: "Owner's test phone, large model", createdAt: "2026-11-17T08:41:40.123Z", lastSeenAt: "2026-11-17T14:02:11.456Z" },
  { id: "7", label: "<b>iPad</b>", createdAt: "2026-11-02T21:15:02.001Z", lastSeenAt: "2026-11-16T23:48:59.999Z" },
  { id: "9", label: "Living-room tablet (kitchen)", createdAt: "2026-10-28T07:03:12.500Z", lastSeenAt: null },
];
// spec 44105 → iPhone or iPad, the scan step in its one-scan form
const IPHONE_TITLES = [
  "Send the certificate to your iPhone",
  "Match the fingerprint before installing",
  "Install the certificate",
  "Turn on full trust",
  "Scan, name the device, tap Register",
];
// spec 44105 → Galaxy phone: install, then compare, then the typed address
const GALAXY_TITLES = [
  "Send the certificate to your phone",
  "Open the certificate installer",
  "Install it as a CA certificate",
  "Match the fingerprint right after installing",
  "Open the address, enter the code",
];
// key directory (data/remote-access/), its CA and leaf files, a home path, and the commands that make or trust them
const NEVER_IN_BUNDLE = [/remote-access\//, /\b(?:ca|leaf)\.(?:pem|key)\b/, /~\//, /\/Users\//, /glass-atrium remote/, /openssl/, /remote-access-set\.sh/, /add-trusted-cert/, /\bsudo\b/];
// never on the page outside the open confirm: commands, key paths, the router, a hardware address, the Mac's link named as Wi-Fi
const NEVER_ON_PAGE = [/glass-atrium remote/, /ca\.pem/, /openssl/, /~\//, /remote-access\//, new RegExp(ROUTER.replaceAll(".", "\\.") + "(?!\\d)"), /\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/i, /Wi-Fi/];

type Mod = Record<string, unknown> & { React: { createElement: (type: unknown, props: unknown) => unknown } };

function render(mod: Mod, component: string, props: Record<string, unknown>): RenderedNode {
  return renderScreen(mod.React.createElement(mod[component], props)) as RenderedNode;
}

function renderPage(mod: Mod, read: Record<string, unknown>): { tree: RenderedNode; text: string } {
  const tree = render(mod, "RemoteAccessPageRA", { read, onReload: () => undefined, onDevicesRead: () => undefined });
  return { tree, text: collectText(tree).replace(/\s+/g, " ") };
}

// a button's name: its words, or its aria-label when it draws a glyph alone
function getButtonName(node: RenderedNode): string {
  return collectText(node).trim() || String(node.props["aria-label"] ?? "");
}

function getButtonNames(tree: RenderedNode): string[] {
  return findNodes(tree, (node) => node.type === "button").map((node) => collectText(node).trim());
}

// the sentence each empty state holds behind its ⓘ
function getInfoSentences(tree: RenderedNode): unknown[] {
  return findNodes(tree, isEmptyStateInfo).map((node) => node.props.title);
}

// the pane foot's Back: a glyph alone, named twice
function getBackButtons(tree: RenderedNode): RenderedNode[] {
  return findNodes(tree, (node) => node.type === "button" && node.props["aria-label"] === "Back");
}

const ready = (setup: Record<string, unknown>, devices: unknown[] = []) => ({ status: "ready", data: { setup, devices }, error: null, at: "2026-11-17T05:02:00.000Z" });

describe("each state shows its own words, and the on/off act sits on the title line", () => {
  const rows = [
    {
      name: "off, never turned off by a device, before any trust",
      read: ready(SETUP_OFF),
      present: ["Off", "Turn on"],
      info: "Turn on to use this monitor from a phone on your network.",
      absent: ["Turn it on to see the steps", "Turn off", "Connect a device", "Registered devices", "Trusted networks"],
    },
    {
      name: "off on a trusted network shows the trusted count with this network among them",
      read: ready({ ...SETUP_OFF, trustedCount: 2, isNetworkTrusted: true }),
      present: ["Turn on", "Trusted networks: 2 · this Mac's network is one of them"],
      absent: ["Turn off", "Connect a device"],
    },
    {
      name: "off on a network that is not trusted says so in the foot",
      read: ready({ ...SETUP_OFF, trustedCount: 1 }),
      present: ["Turn on", "Trusted networks: 1 · this Mac's network is not one of them"],
      absent: ["is one of them"],
    },
    {
      name: "off by a device says a device turned it off and every device was removed",
      read: ready(SETUP_OFF_BY_DEVICE),
      present: ["Off", "Turn on", "Trusted networks: 1 · this Mac's network is one of them"],
      info: "A registered device turned this off; every device was removed.",
      absent: ["Turn off", "Not answering", "Connect a device", "Turn on to use this monitor"],
    },
    {
      name: "off with no router read offers no turn-on and says to join a network",
      read: ready({ ...SETUP_OFF, hasRouter: false, trustedCount: 1 }),
      present: ["Off", "Trusted networks: 1"],
      info: "Connect this Mac to your network to turn this on.",
      absent: ["Turn on", "is one of them", "is not one of them"],
    },
    {
      name: "off with a device row left still lists it",
      read: ready({ ...SETUP_OFF, trustedCount: 1, isNetworkTrusted: true }, DEVICES.slice(0, 1)),
      present: ["Turn on", "Registered devices", "1 of 10", "Owner's test phone, large model", "Trusted networks: 1 · this Mac's network is one of them"],
      absent: ["Turn off", "Connect a device"],
    },
    {
      name: "on with no device opens the connect card on the device choice and an empty device list",
      read: ready(SETUP_ON),
      present: ["On", "Turn off", "Connect a device", "Which device are you connecting?", "iPhone or iPad", "Galaxy phone", "No device registered", "0 of 10", "Trusted networks: 1 · this Mac's network is one of them"],
      absent: ["Remove all", "Closed on this network", "https://", "Step 1 of 5", IPHONE_TITLES[0]],
    },
    {
      name: "on with devices lists them with one remove each and a remove-all",
      read: ready({ ...SETUP_ON, trustedCount: 2 }, DEVICES),
      present: ["On", "Turn off", "Connect a device", "3 of 10", "Remove all", "Device", "Registered", "Last seen", "Action", "None", "Trusted networks: 2 · this Mac's network is one of them"],
      absent: ["No device registered"],
    },
    {
      name: "on with one device offers its own remove and no remove-all",
      read: ready(SETUP_ON, DEVICES.slice(0, 1)),
      present: ["Turn off", "1 of 10", "Remove"],
      absent: ["Remove all"],
    },
    {
      name: "closed on this network offers the trust row and no steps",
      read: ready({ ...SETUP_ON, listenReason: "untrusted", isNetworkTrusted: false, isAnswering: false, trustedCount: 1 }, DEVICES),
      present: ["Closed on this network", "Turn off", "This Mac is on a network you have not trusted", "Registered devices reach this Mac only on networks you trust.", "Trust this network", "Registered devices", "Trusted networks: 1"],
      absent: ["Connect a device", "is one of them", "is not one of them"],
    },
    {
      name: "not on a network says devices reach the Mac only on a trusted network",
      read: ready({ ...SETUP_ON, listenReason: "identity_unreadable", hasRouter: false, isNetworkTrusted: false, isAnswering: false }),
      present: ["Not on a network", "Turn off", "This Mac is not on a network", "Registered devices reach this Mac only on a trusted network.", "Trusted networks: 1"],
      absent: ["Connect a device", "Trust this network"],
    },
    {
      name: "on but not answering says to refresh and reconnect from step 4",
      read: ready({ ...SETUP_ON, isAnswering: false }),
      present: ["Not answering", "Turn off", "Remote access is on, but this Mac is not answering", "Refresh in a minute; if it stays, turn off and on, then reconnect devices.", "Trusted networks: 1 · this Mac's network is one of them"],
      absent: ["Connect a device"],
    },
    {
      name: "a private-address refusal reads as not answering",
      read: ready({ ...SETUP_ON, listenReason: "address_not_private", isAnswering: false }),
      present: ["Not answering", "Turn off", "Remote access is on, but this Mac is not answering"],
      absent: ["Connect a device"],
    },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const { mod } = await loadScreen();

      const { tree, text } = renderPage(mod as Mod, row.read);

      const titleActs = getButtonNames(tree).filter((name) => /^Turn (on|off)$/.test(name));
      assert.deepEqual(titleActs, ["Turn on", "Turn off"].filter((act) => row.present.includes(act)), `${row.name}: the title-line act`);
      for (const word of row.present) assert.ok(text.includes(word), `${row.name}: shows "${word}"`);
      for (const word of row.absent) assert.ok(!text.includes(word), `${row.name}: never "${word}"`);
      for (const pattern of NEVER_ON_PAGE) assert.doesNotMatch(text, pattern, row.name);
      // the off line sits behind the ⓘ after "Remote access is off": off the face, read from the ⓘ
      if (row.info !== undefined) {
        assert.ok(!text.includes(row.info), `${row.name}: the off line is not on the face`);
        assert.deepEqual(getInfoSentences(tree), [row.info], `${row.name}: the off line behind the ⓘ`);
      }
    });
  }

  test("closed on this network, Trust this network is the page's one primary, at the small control size", async () => {
    const { mod } = await loadScreen();

    const { tree } = renderPage(mod as Mod, ready({ ...SETUP_ON, listenReason: "untrusted", isNetworkTrusted: false, isAnswering: false, trustedCount: 1 }, DEVICES));

    const primaries = findNodes(tree, (node) => node.type === "button" && String(node.props.className).split(/\s+/).includes("primary"));
    assert.deepEqual(primaries.map((node) => ({ name: collectText(node).trim(), isSmall: String(node.props.className).split(/\s+/).includes("sm") })), [{ name: "Trust this network", isSmall: true }]);
  });

});

// a done row reads its ✓ glyph and the screen reader's "Done:", then its title
const DONE_MARK = /^✓\s*Done:\s*/;

// the connect card driven through its own buttons: each press runs the screen's progress step over the card's last progress
// device → the device-choice button pressed first; null → the card left on the choice
async function driveConnect(over: Record<string, unknown> = {}, device: string | null = "iPhone or iPad") {
  const { mod, sent } = await loadScreen();
  let progress: unknown = null;
  const putProgress = mod.putProgressRA as (current: unknown, act: unknown) => unknown;
  const view = (): RenderedNode => render(mod as Mod, "ConnectBodyRA", {
    setup: SETUP_ON, devices: [], onDevicesRead: () => undefined, ...over, progress, onAct: (act: unknown) => { progress = putProgress(progress, act); },
  });
  const getButtons = () => findNodes(view(), (node) => node.type === "button");
  const press = (name: string) => {
    const button = getButtons().find((node) => getButtonName(node).replace(DONE_MARK, "").trim() === name);
    assert.ok(button, `a button named "${name}"`);
    (button.props.onClick as () => void)();
  };
  const text = () => collectText(view()).replace(/\s+/g, " ");
  const doneTitles = () => getButtons().map((node) => collectText(node)).filter((name) => DONE_MARK.test(name)).map((name) => name.replace(DONE_MARK, "").trim());
  const primaries = () => getButtons().filter((node) => String(node.props.className).split(/\s+/).includes("primary")).map((node) => collectText(node).trim());
  const heading = () => findNodes(view(), (node) => node.type === "h3" && node.props.tabIndex === -1).map((node) => collectText(node).replace(/\s+/g, " ").trim());
  if (device !== null) press(device);
  return { mod, sent, view, press, text, doneTitles, primaries, heading, getButtons };
}

// a device registering in the last step, as the code step reports it
function connectDevice(card: { view: () => RenderedNode }, label: string) {
  (findNodes(card.view(), (node) => node.type === "CodeStepRA")[0].props.onConnected as (label: string) => void)(label);
}

describe("the connect card is a procedure: one device, one open step, done steps checked", () => {
  test("it opens on step 1 with the progress line, never another device's steps, and every later title is faint text, not a control", async () => {
    const card = await driveConnect();

    const tree = card.view();
    const text = card.text();
    assert.doesNotMatch(text, /Which device|Galaxy|Android/, "the chosen device's steps alone");
    for (const word of ["Step 1 of 5 · iPhone or iPad", "Change device", "In Downloads, AirDrop “Glass Atrium Local CA” to your iPhone.", "Download certificate", "Next", ...IPHONE_TITLES]) {
      assert.ok(text.includes(word), `shows "${word}"`);
    }
    assert.equal(getBackButtons(tree).length, 0, "no Back on step 1");
    assert.equal(findNodes(tree, (node) => node.type === "ol").length, 1);
    assert.equal(findNodes(tree, (node) => node.type === "li").length, 5);
    assert.deepEqual(findNodes(tree, (node) => node.props["aria-current"] === "step").map((node) => ({ type: node.type, text: collectText(node).replace(/\s+/g, " ").trim() })), [{ type: "li", text: `1 ${IPHONE_TITLES[0]}` }]);
    assert.deepEqual(getButtonNames(tree).filter((name) => IPHONE_TITLES.some((title) => name.includes(title))), []);
  });

  test("Next marks the open step done and opens the one after it; a done title reopens its step with every mark kept", async () => {
    const card = await driveConnect();
    card.press("Next");
    card.press("Next");

    card.press(IPHONE_TITLES[0]);

    assert.ok(card.text().includes("Step 1 of 5"));
    assert.deepEqual(card.doneTitles(), [IPHONE_TITLES[1]]);
    card.press("Next");
    assert.ok(card.text().includes("Step 2 of 5"), "Next from a reopened step opens the step after it");
    assert.deepEqual(card.doneTitles(), [IPHONE_TITLES[0]]);
  });

  describe("each open step's pane names its step in the heading that takes focus and offers one primary, the spec's own", () => {
    const rows = [
      { name: "step 1 sends the certificate; Next stays secondary", nexts: 0, heading: IPHONE_TITLES[0], primaries: ["Download certificate"] },
      { name: "step 2 moves on by Next", nexts: 1, heading: IPHONE_TITLES[1], primaries: ["Next"] },
      { name: "step 3 moves on by Next", nexts: 2, heading: IPHONE_TITLES[2], primaries: ["Next"] },
      { name: "step 4 moves on by Next", nexts: 3, heading: IPHONE_TITLES[3], primaries: ["Next"] },
      { name: "step 5 opens a code", nexts: 4, heading: IPHONE_TITLES[4], primaries: ["Show QR code"] },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const card = await driveConnect();
        for (let i = 0; i < row.nexts; i++) card.press("Next");

        assert.deepEqual({ heading: card.heading(), primaries: card.primaries() }, { heading: [row.heading], primaries: row.primaries });
      });
    }

    test("a finished card heads its pane with the connected line and offers no primary", async () => {
      const card = await driveConnect();
      card.press("Trouble?");
      card.press("Go to step 5");

      connectDevice(card, "Owner's test phone");

      assert.deepEqual({ heading: card.heading(), primaries: card.primaries() }, { heading: ["✓ “Owner's test phone” is connected."], primaries: [] });
    });
  });

  test("Back opens the step before", async () => {
    const card = await driveConnect();
    card.press("Next");

    card.press("Back");

    assert.ok(card.text().includes("Step 1 of 5"));
  });

  test("the fingerprint step shows the Settings path, the four lines and the stop line, its Trouble? fold closed until pressed and closed again on the next step", async () => {
    const card = await driveConnect();
    card.press("Next");

    const closed = card.text();
    card.press("Trouble?");
    const opened = card.text();
    card.press("Next");

    for (const word of ["Settings › Profile Downloaded › More Details › Glass Atrium Local CA", "SHA-256 9A 3F 1C 07 5E B2 44 D0", "⚠ Warning: If lines differ, remove the profile and never turn on full trust."]) {
      assert.ok(closed.includes(word), `shows "${word}" without a press: ${closed}`);
    }
    assert.ok(!closed.includes("No lines before installing?"), "closed by default");
    assert.ok(opened.includes("No lines before installing? Install, then check General › VPN & Device Management."), opened);
    assert.ok(!card.text().includes("No “Profile Downloaded” in Settings? Repeat step 1."), "the next step's fold starts closed");
  });

  describe("Next on the fingerprint step waits for the fingerprint on screen", () => {
    const rows = [
      { name: "a missing fingerprint says to refresh before installing, in its place, and holds Next", fingerprint: null, isHeld: true },
      { name: "a fingerprint on screen lets Next move on", fingerprint: FINGERPRINT, isHeld: false },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const card = await driveConnect({ setup: { ...SETUP_ON, fingerprint: row.fingerprint } });
        card.press("Next");

        const next = findNodes(card.view(), (node) => node.type === "button" && collectText(node).trim() === "Next")[0];
        assert.equal(card.text().includes("Fingerprint not shown; refresh this page before installing."), row.isHeld, row.name);
        assert.equal(next?.props.disabled === true, row.isHeld, row.name);
      });
    }
  });

  test("Go to step 5 marks every earlier step done and opens the scan step, which moves on by itself, never by Next", async () => {
    const card = await driveConnect();
    card.press("Trouble?");

    card.press("Go to step 5");

    const text = card.text();
    for (const word of ["Step 5 of 5", "Close any page that says “This Connection Is Not Private”.", "Show QR code"]) {
      assert.ok(text.includes(word), `shows "${word}"`);
    }
    assert.deepEqual(
      getBackButtons(card.view()).map((node) => ({ words: collectText(node).trim(), title: node.props.title, className: node.props.className })),
      [{ words: "", title: "Back", className: "btn ghost icon" }],
    );
    assert.deepEqual(card.doneTitles(), IPHONE_TITLES.slice(0, 4));
    assert.ok(!getButtonNames(card.view()).includes("Next"));
  });

  test("with no code open the scan step offers Show QR code alone; the typed addresses wait behind Trouble?, with no code line", async () => {
    const card = await driveConnect();
    card.press("Trouble?");
    card.press("Go to step 5");

    assert.deepEqual(findNodes(card.view(), (node) => node.type === "QrCodeRA"), []);
    assert.ok(!card.text().includes("https://"), "no typed address while the fold is closed");
    card.press("Trouble?");
    const fold = card.text();
    assert.ok(fold.includes("Camera does nothing? Open this in Safari: https://studio-mac.local:16146"), fold);
    assert.ok(fold.includes("Still nothing? Try: https://192.168.0.12:16146"), fold);
    assert.ok(!fold.includes("Then type this code"), "no code line before a code is open");
  });

  test("without the encoder the scan step shows the address as text in the QR code's place", async () => {
    const { mod } = await loadScreen();
    vm.runInContext("qrcode = undefined", mod);

    const tree = render(mod as Mod, "QrCodeRA", { text: "https://studio-mac.local:16146" });

    assert.equal(findNodes(tree, (node) => node.type === "svg").length, 0);
    assert.ok(collectText(tree).includes("https://studio-mac.local:16146"));
  });

  test("the QR code draws every dark module the encoder computes, at 4 px a module inside a 4-module quiet zone", async () => {
    const { mod } = await loadScreen();
    const text = "https://studio-mac.local:16146";
    const qr = QR_ENCODER(0, "M");
    qr.addData(text);
    qr.make();
    const size = qr.getModuleCount();
    const dark = Array.from({ length: size * size }, (_, i) => qr.isDark(Math.floor(i / size), i % size)).filter(Boolean).length;

    const svg = findNodes(render(mod as Mod, "QrCodeRA", { text }), (node) => node.type === "svg")[0];

    assert.equal(svg.props.width, (size + 8) * 4);
    assert.equal(svg.props.viewBox, `0 0 ${size + 8} ${size + 8}`);
    assert.equal(String(findNodes(svg, (node) => node.type === "path")[0].props.d).match(/M/g)?.length, dark);
  });

  test("the QR code is named for what it is, never by the address or the code it carries", async () => {
    const { mod } = await loadScreen();
    const payloads = [
      { address: "https://studio-mac.local:16146", code: "K7QM4XZP" },
      { address: "https://192.168.0.12:16146", code: "PZX4MQ7K" },
    ];

    const labels = payloads.map(({ address, code }) => {
      const tree = render(mod as Mod, "QrCodeRA", { text: `${address}/sign-in.html#code=${code}` });
      return String(findNodes(tree, (node) => node.type === "svg")[0].props["aria-label"]);
    });

    assert.deepEqual(labels, ["QR code for the sign-in page with this code", "QR code for the sign-in page with this code"]);
    payloads.forEach(({ address, code }, i) => assert.ok(!labels[i].includes(address) && !labels[i].includes(code), labels[i]));
  });

  test("a device registering in the scan step finishes the card with no Change device", async () => {
    const card = await driveConnect();
    card.press("Trouble?");
    card.press("Go to step 5");

    connectDevice(card, "Owner's test phone");

    const text = card.text();
    assert.ok(text.includes("All 5 steps done · iPhone or iPad") && text.includes("“Owner's test phone” is connected."));
    assert.ok(!text.includes("Change device"), text);
    assert.deepEqual(card.doneTitles(), IPHONE_TITLES);
  });

  test("at the device limit the card holds the limit as its one empty state, with no button", async () => {
    const card = await driveConnect({ devices: Array.from({ length: 10 }, (_, i) => ({ ...DEVICES[0], id: String(i) })) }, null);

    assert.equal(card.text().trim().replace(/\s+/g, " "), "Device limit reached");
    assert.deepEqual(getInfoSentences(card.view()), ["10 of 10 devices registered; remove one to connect another."]);
    assert.deepEqual(getButtonNames(card.view()).filter(Boolean), [], "no worded button");
  });
});

describe("the device choice comes before any step, and every way back starts the next device at its step 1", () => {
  test("with no device chosen the card asks one question over two equal device buttons, with no step drawn", async () => {
    const card = await driveConnect({}, null);

    const tree = card.view();
    assert.deepEqual(card.heading(), ["Which device are you connecting?"]);
    assert.deepEqual(getButtonNames(tree), ["iPhone or iPad", "Galaxy phone"]);
    assert.deepEqual(card.primaries(), []);
    assert.equal(findNodes(tree, (node) => node.type === "ol").length, 0);
  });

  const devices = [
    { name: "iPhone or iPad", titles: IPHONE_TITLES, other: GALAXY_TITLES },
    { name: "Galaxy phone", titles: GALAXY_TITLES, other: IPHONE_TITLES },
  ];
  for (const row of devices) {
    test(`${row.name} opens its own step 1 and never the other device's steps`, async () => {
      const card = await driveConnect({}, row.name);

      const text = card.text();
      assert.ok(text.includes(`Step 1 of 5 · ${row.name}`), text);
      assert.deepEqual(card.heading(), [row.titles[0]]);
      for (const title of row.titles) assert.ok(text.includes(title), `shows "${title}"`);
      for (const title of row.other.filter((other) => !row.titles.includes(other))) assert.ok(!text.includes(title), `never "${title}"`);
    });
  }

  const resets = [
    {
      name: "Change device mid-way",
      reach: (card: Awaited<ReturnType<typeof driveConnect>>) => { card.press("Next"); card.press("Next"); },
      back: "Change device",
    },
    {
      name: "Connect another device after finishing",
      reach: (card: Awaited<ReturnType<typeof driveConnect>>) => { card.press("Trouble?"); card.press("Go to step 5"); connectDevice(card, "Owner's test phone"); },
      back: "Connect another device",
    },
  ];
  for (const row of resets) {
    test(`${row.name} returns to the choice, and the Galaxy then opens on its step 1 with no mark`, async () => {
      const card = await driveConnect();
      row.reach(card);

      card.press(row.back);

      assert.deepEqual(card.heading(), ["Which device are you connecting?"]);
      card.press("Galaxy phone");
      assert.deepEqual({ heading: card.heading(), done: card.doneTitles(), isStepOne: card.text().includes("Step 1 of 5 · Galaxy phone") }, { heading: [GALAXY_TITLES[0]], done: [], isStepOne: true });
    });
  }

  test("Turn off leaves the card on the device choice with no mark once access is on again", async () => {
    const { react, flushEffects, resetCursor } = createStatefulReact();
    const mod = await loadScreenModule(SCREEN_SRC, { React: react, UI: ui, navigator: {}, File, fetch: async () => new Response("{}", { status: 200 }) });
    let setup: Record<string, unknown> = SETUP_ON;
    const render = (): RenderedNode => {
      resetCursor();
      const props = { setup, devices: [], view: setup.enabled ? "on" : "off", check: { act: null, error: null }, onWiden: () => undefined, onChanged: () => undefined, onDevicesRead: () => undefined, onRemoveAll: () => undefined };
      const tree = renderScreen(react.createElement(mod.BodyRA, props)) as RenderedNode;
      flushEffects();
      return tree;
    };
    const press = (name: string) => {
      const button = findNodes(render(), (node) => node.type === "button" && collectText(node).trim() === name)[0];
      assert.ok(button, `a button named "${name}"`);
      (button.props.onClick as () => void)();
    };
    press("Galaxy phone");
    press("Next");

    setup = SETUP_OFF;
    render();
    setup = SETUP_ON;

    const text = collectText(render());
    assert.ok(text.includes("Which device are you connecting?"), text);
    assert.ok(!text.includes("Step "), text);
  });
});

describe("the Galaxy procedure installs, then compares, and only then shows the address and the code", () => {
  const driveGalaxy = (over: Record<string, unknown> = {}) => driveConnect(over, "Galaxy phone");

  describe("each open step's pane names its step and offers one primary, the spec's own", () => {
    const rows = [
      { name: "step 1 sends the certificate; Next stays secondary", nexts: 0, primaries: ["Download certificate"] },
      { name: "step 2 moves on by Next", nexts: 1, primaries: ["Next"] },
      { name: "step 3 moves on by Next", nexts: 2, primaries: ["Next"] },
      { name: "step 4 moves on by Lines match alone", nexts: 3, primaries: ["Lines match"] },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const card = await driveGalaxy();
        for (let i = 0; i < row.nexts; i++) card.press("Next");

        assert.deepEqual({ heading: card.heading(), primaries: card.primaries() }, { heading: [GALAXY_TITLES[row.nexts]], primaries: row.primaries });
      });
    }

    test("step 5 opens a code with Show address and code", async () => {
      const card = await driveGalaxy();
      for (let i = 0; i < 3; i++) card.press("Next");

      card.press("Lines match");

      assert.deepEqual({ heading: card.heading(), primaries: card.primaries() }, { heading: [GALAXY_TITLES[4]], primaries: ["Show address and code"] });
    });
  });

  test("the file the Galaxy step sends is named for Android's installer and holds the same bytes as the iPhone's", async () => {
    const pem = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ2xhdWRlIGxvY2FsIENBIHRlc3Qx\n-----END CERTIFICATE-----\n";
    const { mod } = await loadScreen({ status: 200, body: pem, headers: { "content-disposition": getAttachmentDisposition(CA_DOWNLOAD.FILE_NAME) } });
    const read = mod.readCertificateRA as (fileName?: string | null) => Promise<File>;
    const galaxy = (vm.runInContext("DEVICE_RA", mod) as Record<string, { fileName: string | null }>).galaxy;

    const [iphoneFile, galaxyFile] = await Promise.all([read(), read(galaxy.fileName)]);

    assert.deepEqual([iphoneFile.name, galaxyFile.name], [CA_DOWNLOAD.FILE_NAME, "Glass Atrium Local CA.cer"]);
    assert.deepEqual(Buffer.from(await galaxyFile.arrayBuffer()), Buffer.from(await iphoneFile.arrayBuffer()));
    assert.equal(galaxyFile.type, iphoneFile.type);
  });

  test("Go to step 4 opens the compare step with steps 1-3 done and step 4 not, never the last step", async () => {
    const card = await driveGalaxy();
    card.press("Trouble?");

    card.press("Go to step 4");

    assert.ok(card.text().includes("Step 4 of 5 · Galaxy phone"), card.text());
    assert.deepEqual({ heading: card.heading(), done: card.doneTitles() }, { heading: [GALAXY_TITLES[3]], done: GALAXY_TITLES.slice(0, 3) });
  });

  test("before Lines match is pressed no step draws the address, the code or its open control, and no code is requested", async () => {
    const card = await driveGalaxy();
    const seen: string[] = [];
    const buttons: string[] = [];
    for (let step = 0; step < 4; step++) {
      card.press("Trouble?");
      seen.push(card.text());
      buttons.push(...card.getButtons().map((node) => collectText(node).trim()));
      assert.equal(findNodes(card.view(), (node) => node.type === "CodeStepRA" || node.type === "QrCodeRA").length, 0, `step ${step + 1}: no code view`);
      if (step < 3) card.press("Next");
    }

    for (const text of seen) assert.doesNotMatch(text, /https:\/\/[a-z0-9]|192\.168\.0\.12|studio-mac\.local|Show address and code|Or scan with Camera/, text);
    assert.ok(!buttons.includes("Go to step 5"), "no jump lands on the last step");
    assert.deepEqual(card.sent.filter((entry) => entry.method === "POST"), []);
  });

  test("the last step opens only through Lines match: no Next, no jump, and its rail row is never a button", async () => {
    const card = await driveGalaxy();
    for (let i = 0; i < 3; i++) card.press("Next");
    const compareButtons = card.getButtons().map((node) => collectText(node).replace(DONE_MARK, "").trim());
    card.press("Lines match");

    connectDevice(card, "Owner's second test phone");

    assert.ok(!compareButtons.includes("Next") && !compareButtons.includes(GALAXY_TITLES[4]), compareButtons.join(" | "));
    assert.ok(card.text().includes("All 5 steps done · Galaxy phone"), card.text());
    assert.deepEqual(card.doneTitles(), GALAXY_TITLES.slice(0, 4), "the finished last step is marked, not pressable");
  });

  describe("the compare step holds Lines match without a fingerprint and keeps its stop line in the body", () => {
    const STOP = "⚠ Warning: Lines differ or missing? Tap Remove now; do not scan or open the address.";
    const rows = [
      { name: "a fingerprint on screen sits under the phone's own field name and lets Lines match move on", fingerprint: FINGERPRINT, present: ["SHA-256 fingerprint 9A 3F 1C 07 5E B2 44 D0"], isHeld: false },
      { name: "a missing fingerprint says to refresh, then compare, in its place, and holds Lines match", fingerprint: null, present: ["Fingerprint not shown; refresh this page, then compare."], isHeld: true },
    ];
    for (const row of rows) {
      test(row.name, async () => {
        const card = await driveGalaxy({ setup: { ...SETUP_ON, fingerprint: row.fingerprint } });
        for (let i = 0; i < 3; i++) card.press("Next");

        const text = card.text();
        const forward = card.getButtons().filter((node) => /^(Next|Lines match)$/.test(collectText(node).trim()));
        assert.ok(text.includes("Settings › Security and privacy › More security settings › Trusted credentials › User › Glass Atrium Local CA"), text);
        for (const word of [...row.present, STOP]) assert.ok(text.includes(word), `shows "${word}" with the fold closed: ${text}`);
        assert.ok(!text.includes("Not listed under User?"), "the fold starts closed");
        assert.deepEqual(forward.map((node) => ({ name: collectText(node).trim(), isHeld: node.props.disabled === true })), [{ name: "Lines match", isHeld: row.isHeld }]);
      });
    }
  });

  test("the compare step's fold sends a phone that lists no certificate under User back to step 3, never on through Lines match", async () => {
    const card = await driveGalaxy();
    for (let i = 0; i < 3; i++) card.press("Next");

    card.press("Trouble?");

    assert.ok(card.text().includes("Not listed under User? Repeat step 3; never press Lines match."), card.text());
  });

  test("no Galaxy text before the last step holds a value slot", async () => {
    const { mod } = await loadScreen();
    const galaxy = (vm.runInContext("DEVICE_RA", mod) as Record<string, { steps: Array<Record<string, unknown>> }>).galaxy;
    const getLeaves = (value: unknown): string[] => (typeof value === "string" ? [value] : Object.values(value as object).flatMap(getLeaves));

    // copied out of the screen's realm → the result compares as a plain array
    const slotted = [...galaxy.steps.slice(0, 4)].flatMap(getLeaves).filter((text) => /\{[a-z0-9-]+\}/.test(text));

    assert.equal(galaxy.steps.length, 5);
    assert.deepEqual(slotted, []);
  });

  test("with no code open the last step names the browser that needs no permission and its fold offers the Chrome fallback and the warning stop", async () => {
    const card = await driveGalaxy();
    for (let i = 0; i < 3; i++) card.press("Next");
    card.press("Lines match");

    card.press("Trouble?");

    const text = card.text();
    for (const word of ["In Samsung Internet, type the address, https:// included.", "Chrome cannot reach the page? Type the address in Samsung Internet.", "Warning in the browser? Close the page, then repeat step 4."]) {
      assert.ok(text.includes(word), `shows "${word}": ${text}`);
    }
    // A17 → no permission label on the screen; a warning is a stop, never named as passable
    for (const word of ["not private", "Page will not open?", "studio-mac.local", "permission", "earby"]) assert.ok(!text.includes(word), `never "${word}": ${text}`);
  });

  test("with a code open the last step's fold offers the .local name, then the Samsung Internet fallback, then the warning stop", async () => {
    const { mod } = await loadScreen();
    const galaxy = (vm.runInContext("DEVICE_RA", mod) as Record<string, { steps: Array<{ trouble: unknown[] }> }>).galaxy;
    const values = { address: "https://192.168.0.12:16146", "address-2": "https://studio-mac.local:16146", code: "K7QM 4XZP" };

    const text = collectText(render(mod as Mod, "TroubleRA", { rows: galaxy.steps[4].trouble, values, isOpen: true, jump: 3, onAct: () => undefined })).replace(/\s+/g, " ");

    const at = ["Page will not open? Try: https://studio-mac.local:16146", "Chrome cannot reach the page? Type the address in Samsung Internet.", "Warning in the browser? Close the page, then repeat step 4."].map((word) => text.indexOf(word));
    assert.ok(at.every((index, i) => index >= 0 && (i === 0 || index > at[i - 1])), `three lines in order ${at}: ${text}`);
  });
});

// the progress steps themselves, whatever control the markup offers or withholds
describe("the progress steps hold the compare step's rules, not only its markup", () => {
  type Progress = { open: number | null; done: boolean[] };
  const getActs = async () => {
    const { mod } = await loadScreen();
    const put = mod.putProgressRA as (current: unknown, act: unknown) => Progress;
    // the device's compare step, opened by Next presses through every step before it
    const openCompare = (device: string) => {
      const steps = (vm.runInContext("DEVICE_RA", mod) as Record<string, { steps: Array<{ kind: string }> }>)[device].steps;
      const compare = steps.findIndex((step) => step.kind === "fingerprint");
      let progress = put(null, { type: "choose", device });
      for (let i = 0; i < compare; i++) progress = put(progress, { type: "next", hasFingerprint: true });
      return { progress, compare };
    };
    return { put, openCompare };
  };

  for (const device of ["iphone", "galaxy"]) {
    test(`${device}: Next from the compare step leaves progress as it was without a fingerprint and opens the next step with one`, async () => {
      const { put, openCompare } = await getActs();
      const { progress, compare } = openCompare(device);

      const held = put(progress, { type: "next", hasFingerprint: false });
      const moved = put(progress, { type: "next", hasFingerprint: true });

      assert.equal(progress.open, compare);
      assert.equal(held, progress, "the same progress, nothing marked");
      assert.deepEqual({ open: moved.open, isCompareDone: moved.done[compare] }, { open: compare + 1, isCompareDone: true });
    });
  }

  test("galaxy: the locked last step reopens only once the compare step is done", async () => {
    const { put, openCompare } = await getActs();
    const { progress, compare } = openCompare("galaxy");
    const early = put(put(progress, { type: "back" }), { type: "reopen", index: compare + 1 });
    const matched = put(put(put(progress, { type: "next", hasFingerprint: true }), { type: "back" }), { type: "reopen", index: compare + 1 });

    assert.deepEqual({ early: early.open, matched: matched.open }, { early: compare - 1, matched: compare + 1 });
  });
});

describe("the Galaxy's last step shows the address and the code typed first, the QR code beside them", () => {
  const ADDRESS = "https://192.168.0.12:16146";
  const OPEN = { status: "open", code: "K7QM4XZP", expiresAt: "2026-11-17T05:07:00.000Z" };
  const rows = [
    { name: "at rest it offers Show address and code alone", state: { status: "idle" }, present: ["Show address and code"], absent: [ADDRESS, "Code", "Or scan with Camera"], qr: [], primaries: ["Show address and code"] },
    { name: "while opening the button says so", state: { status: "opening" }, present: ["Opening…"], absent: [ADDRESS, "Show address and code"], qr: [], primaries: ["Opening…"] },
    { name: "an open code shows the private address and the code, then the QR code under its own label", state: OPEN, present: ["Address", ADDRESS, "Code", "K7QM 4XZP", "One use · valid until", "Show a new code", "Or scan with Camera"], absent: ["Show address and code"], qr: [`${ADDRESS}/sign-in.html#code=K7QM4XZP`], primaries: [] },
    { name: "an expired code takes the address, the code and the QR code with it", state: { status: "expired" }, present: ["That code expired; show a new one.", "Show address and code"], absent: [ADDRESS, "K7QM"], qr: [], primaries: ["Show address and code"] },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const { mod } = await loadScreen();

      const tree = render(mod as Mod, "CodeViewRA", { onOpen: () => undefined, address: ADDRESS, isTyped: true, state: row.state });
      const text = collectText(tree);

      for (const word of row.present) assert.ok(text.includes(word), `${row.name}: "${word}"`);
      for (const word of row.absent) assert.ok(!text.includes(word), `${row.name}: never "${word}"`);
      assert.deepEqual(findNodes(tree, (node) => node.type === "QrCodeRA").map((node) => node.props.text), row.qr, `${row.name}: QR code`);
      assert.deepEqual(findNodes(tree, (node) => node.type === "button" && String(node.props.className).split(/\s+/).includes("primary")).map((node) => collectText(node).trim()), row.primaries);
      assert.deepEqual(findNodes(tree, (node) => node.type === "a"), [], "the address is text, never a link");
    });
  }

  test("without the encoder the typed route stands alone", async () => {
    const { mod } = await loadScreen();
    vm.runInContext("qrcode = undefined", mod);

    const text = collectText(render(mod as Mod, "CodeViewRA", { onOpen: () => undefined, address: ADDRESS, isTyped: true, state: OPEN }));

    assert.ok(text.includes(ADDRESS) && text.includes("K7QM 4XZP"), text);
    assert.ok(!text.includes("Or scan with Camera") && !text.includes("sign-in.html"), text);
  });
});

describe("the step words keep to the card's caps", () => {
  // spec 44105 → Caps: a word is a whitespace-separated token holding a letter, digit, { or &
  const countWords = (text: string) => text.split(/\s+/).filter((token) => /[\p{L}\p{N}{&]/u.test(token)).length;
  interface StepWords { title: string; line?: string | Record<string, string>; path?: string; stop?: string; trouble: Array<{ text: string }> }

  test("every title holds at most 6 words, every line at most 14, every fold at most three lines of at most 14", async () => {
    const { mod } = await loadScreen();
    // copied out of the screen's realm → the result compares as a plain array
    const steps = Object.values(vm.runInContext("DEVICE_RA", mod) as Record<string, { steps: StepWords[] }>).flatMap((device) => [...device.steps]);

    const over = steps.flatMap((step) => {
      const lines = [step.line, step.path, step.stop].flatMap((value) => (typeof value === "object" ? Object.values(value) : value ?? []));
      return [
        ...(countWords(step.title) > 6 ? [`title "${step.title}"`] : []),
        ...lines.filter((line) => countWords(line) > 14).map((line) => `line "${line}"`),
        ...(step.trouble.length > 3 ? [`fold of ${step.trouble.length} lines under "${step.title}"`] : []),
        ...step.trouble.filter((row) => countWords(row.text) > 14).map((row) => `fold line "${row.text}"`),
      ];
    });

    assert.equal(steps.length, 10, "both devices' step tables were read");
    assert.deepEqual(over, []);
  });

  test("every string a step body or its code view shows holds at most 14 words", async () => {
    const { mod } = await loadScreen();
    // STEP_TEXT_RA → the step bodies' own words · OPEN_ERROR_RA → the code view's refusals · each device's compare words
    const getLeaves = (value: unknown): string[] => (typeof value === "string" ? [value] : Object.values(value as object).flatMap(getLeaves));
    const compares = Object.values(vm.runInContext("DEVICE_RA", mod) as Record<string, { compare: unknown }>).map((device) => device.compare);
    const shown = [...["STEP_TEXT_RA", "OPEN_ERROR_RA"].map((name) => vm.runInContext(name, mod)), ...compares].flatMap(getLeaves);

    const over = shown.filter((text) => countWords(text) > 14);

    assert.ok(shown.length >= 12, `the body tables were read: ${shown.length}`);
    assert.deepEqual(over, []);
  });
});

describe("the page mounts the type scale its own text classes take", () => {
  test("every fs-* class on the page has a rule in a style the page renders", async () => {
    const { mod } = await loadScreen();

    const { tree } = renderPage(mod as Mod, ready(SETUP_ON, DEVICES));

    const css = findNodes(tree, (node) => node.type === "style").map((node) => collectText(node)).join("\n");
    const classNames = findNodes(tree, (node) => typeof node.props.className === "string").flatMap((node) => String(node.props.className).split(/\s+/));
    const scaleClasses = new Set(classNames.filter((name) => name.startsWith("fs-")));
    assert.ok(scaleClasses.size > 0, "the page carries type-scale classes");
    for (const name of scaleClasses) assert.match(css, new RegExp(`\\.${name}\\s*\\{`), `.${name} has a rule on the page`);
  });
});

describe("before a read lands, the page offers no act", () => {
  const rows = [
    { name: "the first read shows the loading placeholder", read: { status: "loading", data: null, error: null, at: null }, atom: "LoadingPlaceholder" },
    { name: "a first read that fails shows the region failure with Retry", read: { status: "failed", data: null, error: new Error("HTTP 500 x"), at: null }, atom: "RegionUnavailable" },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const { mod } = await loadScreen();

      const { tree } = renderPage(mod as Mod, row.read);

      assert.equal(findNodes(tree, (node) => node.type === row.atom).length, 1, row.name);
      assert.equal(findNodes(tree, (node) => node.type === "Badge").length, 0, `${row.name}: no status word`);
      assert.deepEqual(getButtonNames(tree).filter((name) => /^Turn (on|off)$/.test(name)), [], `${row.name}: no on/off act`);
    });
  }

  test("a failed read after a good one keeps the last content", async () => {
    const { mod } = await loadScreen();

    const { text } = renderPage(mod as Mod, { ...ready(SETUP_ON), status: "failed", error: new Error("HTTP 500 x") });

    assert.ok(text.includes("Connect a device") && text.includes("Turn off"));
  });
});

describe("the confirms name what they do, with Cancel before the commit", () => {
  const widen = [
    { name: "turning on an untrusted network trusts it in the same act", act: "on", network: { router: ROUTER, link: "wifi", isNetworkTrusted: false }, title: "Turn on remote access?", lead: "This also trusts this Mac's network; the trust stays after Turn off.", label: "Router of this Mac's Wi-Fi", commit: "Turn on and trust" },
    { name: "turning on a trusted network adds no trust", act: "on", network: { router: ROUTER, link: "wired", isNetworkTrusted: true }, title: "Turn on remote access?", lead: "This Mac's network is already trusted.", label: "Router of this Mac's wired network", commit: "Turn on" },
    { name: "trusting a network on a link the server cannot tell", act: "trust", network: { router: ROUTER, link: "unknown", isNetworkTrusted: false }, title: "Trust this network?", lead: "Registered devices can then reach this Mac here; the trust stays after Turn off.", label: "Router of this Mac's network", commit: "Trust this network" },
  ];
  for (const row of widen) {
    test(row.name, async () => {
      const { mod } = await loadScreen();

      const tree = render(mod as Mod, "WidenConfirmRA", { act: row.act, network: row.network, isBusy: false, error: null, onCommit: () => undefined, onCancel: () => undefined });
      const text = collectText(tree).replace(/\s+/g, " ");

      for (const word of [row.title, row.lead, row.label, ROUTER, "Match it with “Router” in your phone's Wi-Fi details; if different, choose Cancel.", "Trust only a network you control: it does not check who else joins."]) {
        assert.ok(text.includes(word), `${row.name}: "${word}"`);
      }
      assert.deepEqual(getButtonNames(tree).filter((name) => name !== ""), ["Cancel", row.commit], row.name);
    });
  }

  const off = [
    { name: "turning off with devices says how many are removed", count: 3, body: "This removes 3 registered devices; trusted networks stay trusted." },
    { name: "turning off with one device uses the singular", count: 1, body: "This removes 1 registered device; trusted networks stay trusted." },
    { name: "turning off with no device says only that the Mac stops answering", count: 0, body: "This Mac stops answering other devices; trusted networks stay trusted." },
  ];
  for (const row of off) {
    test(row.name, async () => {
      const { mod } = await loadScreen();

      const tree = render(mod as Mod, "EndConfirmRA", { act: "off", count: row.count, isBusy: false, error: null, onCommit: () => undefined, onCancel: () => undefined });

      assert.ok(collectText(tree).includes(row.body), row.name);
      assert.deepEqual(getButtonNames(tree).filter((name) => name !== ""), ["Cancel", "Turn off"], row.name);
    });
  }

  test("removing every device names the count and the commit", async () => {
    const { mod } = await loadScreen();

    const tree = render(mod as Mod, "EndConfirmRA", { act: "remove-all", count: 3, isBusy: true, error: null, onCommit: () => undefined, onCancel: () => undefined });
    const text = collectText(tree);

    assert.ok(text.includes("Remove all 3 devices?") && text.includes("Each device must scan a new code to connect again."));
    assert.deepEqual(getButtonNames(tree).filter((name) => name !== ""), ["Cancel", "Removing…"]);
  });

  test("a failed act shows its sentence as an alert inside the dialog", async () => {
    const { mod } = await loadScreen();

    const tree = render(mod as Mod, "EndConfirmRA", { act: "off", count: 0, isBusy: false, error: { text: "Remote access is still on; try again.", detail: "HTTP 500 x" }, onCommit: () => undefined, onCancel: () => undefined });

    const alerts = findNodes(tree, (node) => node.props.role === "alert").map((node) => collectText(node));
    assert.ok(alerts.some((text) => text.includes("Remote access is still on; try again.")));
  });
});

describe("the scan step shows one code at a time and what became of it, opening a code as its primary", () => {
  const base = { onOpen: () => undefined };
  const rows = [
    { name: "at rest it offers the QR code alone", state: { status: "idle" }, present: ["Show QR code"], absent: ["One use", "Code", "Show a new code"], qr: [], primaries: ["Show QR code"] },
    { name: "while opening the button says so", state: { status: "opening" }, present: ["Opening…"], absent: ["Show QR code", "Show a new code"], qr: [], primaries: ["Opening…"] },
    { name: "an open code draws a QR code of the sign-in page with the code in its fragment, beside the code in two groups of four, its time and a new-code button", state: { status: "open", code: "K7QM4XZP", expiresAt: "2026-11-17T05:07:00.000Z" }, present: ["Code", "K7QM 4XZP", "One use · valid until", "Show a new code"], absent: ["expired", "Show QR code"], qr: ["https://studio-mac.local:16146/sign-in.html#code=K7QM4XZP"], primaries: [] },
    { name: "an expired code gives way to the expired line and the QR code goes", state: { status: "expired" }, present: ["That code expired; show a new one.", "Show QR code"], absent: ["K7QM", "Show a new code"], qr: [], primaries: ["Show QR code"] },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const { mod } = await loadScreen();

      const tree = render(mod as Mod, "CodeViewRA", { ...base, address: "https://studio-mac.local:16146", state: row.state });
      const text = collectText(tree);

      for (const word of row.present) assert.ok(text.includes(word), `${row.name}: "${word}"`);
      for (const word of row.absent) assert.ok(!text.includes(word), `${row.name}: never "${word}"`);
      assert.deepEqual(findNodes(tree, (node) => node.type === "QrCodeRA").map((node) => node.props.text), row.qr, `${row.name}: QR code`);
      const primaries = findNodes(tree, (node) => node.type === "button" && String(node.props.className).split(/\s+/).includes("primary")).map((node) => collectText(node).trim());
      assert.deepEqual(primaries, row.primaries, `${row.name}: the one primary, none beside an open code`);
    });
  }

  const refusals = [
    { name: "a rate-limited open says to wait a minute", status: 429, code: "too_many_requests", text: "Too many codes opened; wait a minute, then show a new one." },
    { name: "an open with no audit row says to try again in a minute", status: 503, code: "audit_unavailable", text: "No code was opened; try again in a minute." },
    { name: "any other refusal says no code was opened", status: 500, code: "internal", text: "No code was opened; try again." },
  ];
  for (const row of refusals) {
    test(row.name, async () => {
      const { mod } = await loadScreen({ status: row.status, body: { error: row.code } });

      const error = await (mod.createRegistrationRA as () => Promise<string>)().catch((caught: unknown) => caught);

      assert.equal((mod.getOpenErrorTextRA as (e: unknown) => string)(error), row.text, row.name);
    });
  }
});

describe("a refused widening act names whether the network moved", () => {
  const rows = [
    { name: "a stale confirm on turn-on says nothing was turned on", act: "on", code: "confirm_stale", text: "Nothing was turned on: the network changed; check the number again." },
    { name: "a changed network on trust says nothing was trusted", act: "trust", code: "network_changed", text: "Nothing was trusted: the network changed; check the number again." },
    { name: "a turn-on whose write step ended unnamed says it may or may not be on", act: "on", code: "write_failed", text: "Remote access may or may not be on; refresh to check." },
    { name: "a turn-on that threw says it may or may not be on", act: "on", code: "act_failed", text: "Remote access may or may not be on; refresh to check." },
    { name: "a trust whose write step ended unnamed says it may or may not be trusted", act: "trust", code: "write_failed", text: "This network may or may not be trusted; refresh to check." },
    { name: "a trust that threw says it may or may not be trusted", act: "trust", code: "act_failed", text: "This network may or may not be trusted; refresh to check." },
    { name: "a turn-on whose config was written but not its monitor settings says it may or may not be on", act: "on", code: "env_not_rendered", text: "Remote access may or may not be on; refresh to check." },
    { name: "a turn-on written but not applied by this process says it starts at the next restart", act: "on", code: "start_failed", text: "Remote access starts at the next monitor restart; Turn off cancels it." },
    { name: "a trust written but not applied by this process says it applies at the next restart", act: "trust", code: "start_failed", text: "This network is trusted from the next monitor restart." },
    { name: "any other turn-on failure says it was not turned on", act: "on", code: "keys_not_created", text: "Remote access was not turned on; try again." },
    { name: "any other trust failure says it was not trusted", act: "trust", code: "network_unreadable", text: "This network was not trusted; try again." },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const { mod } = await loadScreen({ status: 409, body: { error: row.code } });

      const error = await (mod.postAccessRA as (act: string) => Promise<unknown>)(row.act).catch((caught: unknown) => caught);

      assert.equal((mod.getWidenErrorTextRA as (act: string, e: unknown) => string)(row.act, error), row.text, row.name);
    });
  }
});

test("a failed act's line folds the server's answer under Details", async () => {
  const { mod } = await loadScreen();
  const detail = "HTTP 500 Internal Server Error: act_failed";

  const tree = render(mod as Mod, "ActErrorRA", { error: { text: "Remote access may or may not be on; refresh to check.", detail } });

  assert.ok(collectText(tree).includes(detail));
  assert.ok(findNodes(tree, (node) => node.type === "details").length === 1);
});

describe("after a refused widening act the confirm offers its commit only on a fresh network read", () => {
  const MOVED_ROUTER = "10.0.0.1";
  const SETUP_CLOSED = { ...SETUP_ON, listenReason: "untrusted", isNetworkTrusted: false };
  const ROUTE = { NETWORK: `GET ${REMOTE_ADMIN_PATH.CONFIRM_NETWORK}`, ON: `POST ${REMOTE_ADMIN_PATH.ACCESS_ON}`, TRUST: `POST ${REMOTE_ADMIN_PATH.TRUST}` };
  const OPENED = { status: 200, body: { router: ROUTER, link: "wifi", isNetworkTrusted: false, confirm: "q3Vx0Lr8TfWm1oKcYp2bGA" } };
  const FRESH_CONFIRM = "Zt7nE4sJk9HdQa0uCw6yRg";
  const SETUP_CLOSED_TITLE = "This Mac is on a network you have not trusted";
  const NETWORK_CHANGED_AGAIN = "Nothing was done: this Mac's network could not be read again.";
  const TURN_ON = { setup: SETUP_OFF, open: "Turn on", commit: "Turn on and trust", route: ROUTE.ON, refusal: { status: 409, body: { error: "confirm_stale" } } };
  const TRUST = { setup: SETUP_CLOSED, open: "Trust this network", commit: "Trust this network", route: ROUTE.TRUST, refusal: { status: 409, body: { error: "network_changed" } } };

  // the page with live hook state over scripted replies; the second network read waits for release()
  async function mountRefused(flow: typeof TURN_ON & { reloaded?: typeof SETUP_ON }) {
    const { react, flushEffects, resetCursor } = createStatefulReact();
    let release: (answer: Answer) => void = () => undefined;
    const replies: Record<string, Array<Answer | Promise<Answer>>> = {
      [ROUTE.NETWORK]: [OPENED, new Promise<Answer>((resolve) => { release = resolve; })],
      [flow.route]: [flow.refusal, { status: 200, body: { outcome: "written" } }],
    };
    const sent: string[] = [];
    const confirms: Array<string | null> = [];
    const page = { sent, confirms, reloads: 0, release: (answer: Answer) => release(answer) };
    const mod = await loadScreenModule(SCREEN_SRC, {
      React: react,
      UI: ui,
      navigator: {},
      File,
      fetch: async (url: string, init: RequestInit = {}) => {
        const route = `${init.method ?? "GET"} ${url}`;
        sent.push(route);
        if (init.method === "POST") confirms.push(new Headers(init.headers).get(CONFIRM_HEADER));
        const answer = await replies[route].shift();
        assert.ok(answer, `an unscripted call: ${route}`);
        return new Response(JSON.stringify(answer.body), { status: answer.status, statusText: "x" });
      },
    });
    const render = (): RenderedNode => {
      resetCursor();
      const props = { read: ready(page.reloads > 0 && flow.reloaded ? flow.reloaded : flow.setup), onReload: () => { page.reloads += 1; }, onDevicesRead: () => undefined };
      const tree = renderScreen(react.createElement(mod.RemoteAccessPageRA, props)) as RenderedNode;
      flushEffects();
      return tree;
    };
    // a press inside the open confirm when one is open, else on the page
    const press = async (name: string) => {
      const tree = render();
      const button = findNodes(getDialog(tree) ?? tree, (node) => node.type === "button" && collectText(node).trim() === name)[0];
      assert.ok(button, `a button named "${name}"`);
      (button.props.onClick as () => void)();
      await new Promise((resolve) => setImmediate(resolve));
    };
    await press(flow.open);
    await press(flow.commit);
    return Object.assign(page, { render, press });
  }

  function getDialog(tree: RenderedNode): RenderedNode | undefined {
    return findNodes(tree, (node) => node.type === "DetailSurface")[0];
  }

  test("while the fresh read is out the commit is held and a press sends nothing", async () => {
    const page = await mountRefused(TURN_ON);

    await page.press("Checking network…");

    assert.deepEqual(page.sent, [ROUTE.NETWORK, ROUTE.ON, ROUTE.NETWORK]);
    assert.ok(!getButtonNames(getDialog(page.render()) as RenderedNode).includes(TURN_ON.commit));
  });

  test("a fresh read with a router puts that router on screen and offers the commit again", async () => {
    const page = await mountRefused(TURN_ON);

    page.release({ status: 200, body: { router: MOVED_ROUTER, link: "wifi", isNetworkTrusted: false, confirm: FRESH_CONFIRM } });
    await new Promise((resolve) => setImmediate(resolve));
    const dialog = getDialog(page.render());

    assert.ok(dialog, "the confirm stays open");
    const text = collectText(dialog);
    assert.ok(text.includes(MOVED_ROUTER) && !text.includes(ROUTER), "the fresh router replaces the earlier one");
    assert.ok(text.includes("Nothing was turned on: the network changed; check the number again."));
    assert.deepEqual(getButtonNames(dialog).filter((name) => name !== ""), ["Cancel", TURN_ON.commit]);
  });

  const closing = [
    { name: "a fresh read that fails closes the confirm and says nothing was done", flow: TURN_ON, reread: { status: 500, body: { error: "internal" } }, reloads: 0 },
    { name: "a fresh read with no router closes the confirm, says nothing was done and rereads the page", flow: TURN_ON, reread: { status: 200, body: { router: null, link: "unknown", isNetworkTrusted: false, confirm: null } }, reloads: 1 },
    { name: "a trust confirm whose fresh read finds the network trusted closes, says nothing was done and rereads the page", flow: TRUST, reread: { status: 200, body: { router: MOVED_ROUTER, link: "wifi", isNetworkTrusted: true, confirm: FRESH_CONFIRM } }, reloads: 1 },
  ];
  for (const row of closing) {
    test(row.name, async () => {
      const page = await mountRefused(row.flow);

      page.release(row.reread);
      await new Promise((resolve) => setImmediate(resolve));
      const tree = page.render();

      assert.equal(getDialog(tree), undefined, `${row.name}: confirm closed`);
      assert.equal(page.reloads, row.reloads, `${row.name}: page reads`);
      assert.ok(collectText(tree).includes(NETWORK_CHANGED_AGAIN), `${row.name}: "${NETWORK_CHANGED_AGAIN}"`);
    });
  }

  test("a trust confirm closed by a fresh read keeps its words on a page that reread to a state with no attention row", async () => {
    const page = await mountRefused({ ...TRUST, reloaded: SETUP_ON });

    page.release({ status: 200, body: { router: MOVED_ROUTER, link: "wifi", isNetworkTrusted: true, confirm: FRESH_CONFIRM } });
    await new Promise((resolve) => setImmediate(resolve));
    const text = collectText(page.render());

    assert.ok(!text.includes(SETUP_CLOSED_TITLE), "the page shows the reread state");
    assert.ok(text.includes(NETWORK_CHANGED_AGAIN));
  });

  test("each commit carries the confirm value of the network read on screen at the press", async () => {
    const page = await mountRefused(TURN_ON);

    page.release({ status: 200, body: { router: MOVED_ROUTER, link: "wifi", isNetworkTrusted: false, confirm: FRESH_CONFIRM } });
    await new Promise((resolve) => setImmediate(resolve));
    await page.press(TURN_ON.commit);

    assert.deepEqual(page.confirms, [OPENED.body.confirm, FRESH_CONFIRM]);
  });

  // the confirm value is spent → a second press could only answer confirm_stale over words the first press may have made false
  const unsettled = [
    { name: "a turn-on that threw", flow: { ...TURN_ON, refusal: { status: 500, body: { error: "act_failed" } } }, notice: "Remote access may or may not be on; refresh to check." },
    { name: "a trust whose write step ended unnamed", flow: { ...TRUST, refusal: { status: 500, body: { error: "write_failed" } } }, notice: "This network may or may not be trusted; refresh to check." },
    { name: "a turn-on written but not applied, on a page reread to on", flow: { ...TURN_ON, refusal: { status: 500, body: { error: "start_failed" } }, reloaded: { ...SETUP_ON, isAnswering: false } }, notice: "Remote access starts at the next monitor restart; Turn off cancels it." },
    { name: "a trust written but not applied", flow: { ...TRUST, refusal: { status: 500, body: { error: "start_failed" } } }, notice: "This network is trusted from the next monitor restart." },
  ];
  for (const row of unsettled) {
    test(`${row.name} closes its confirm, rereads the page and keeps its words there`, async () => {
      const page = await mountRefused(row.flow);

      const tree = page.render();

      assert.equal(getDialog(tree), undefined, `${row.name}: confirm closed`);
      assert.equal(page.reloads, 1, `${row.name}: page reread`);
      assert.ok(collectText(tree).includes(row.notice), `${row.name}: "${row.notice}"`);
      assert.deepEqual(page.sent, [ROUTE.NETWORK, row.flow.route], `${row.name}: no fresh network read`);
    });
  }


  test("a confirm cancelled while the fresh read is out stays closed when the read lands", async () => {
    const page = await mountRefused(TURN_ON);

    await page.press("Cancel");
    page.release({ status: 200, body: { router: MOVED_ROUTER, link: "wifi", isNetworkTrusted: false } });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(getDialog(page.render()), undefined);
  });
});

describe("a network read never puts a widening confirm where another confirm was pressed", () => {
  const SETUP_CLOSED = { ...SETUP_ON, listenReason: "untrusted", isNetworkTrusted: false };
  const TRUSTING = { status: 200, body: { router: ROUTER, link: "wifi", isNetworkTrusted: false, confirm: "q3Vx0Lr8TfWm1oKcYp2bGA" } };

  // access on over an untrusted network with three devices; every network read waits for release()
  async function mountHeld() {
    const { react, flushEffects, resetCursor } = createStatefulReact();
    let release: (answer: Answer) => void = () => undefined;
    const held = new Promise<Answer>((resolve) => { release = resolve; });
    const sent: string[] = [];
    const mod = await loadScreenModule(SCREEN_SRC, {
      React: react,
      UI: ui,
      navigator: {},
      File,
      fetch: async (url: string, init: RequestInit = {}) => {
        sent.push(`${init.method ?? "GET"} ${url}`);
        const answer = await held;
        return new Response(JSON.stringify(answer.body), { status: answer.status, statusText: "x" });
      },
    });
    const render = (): RenderedNode => {
      resetCursor();
      const props = { read: ready(SETUP_CLOSED, DEVICES), onReload: () => undefined, onDevicesRead: () => undefined };
      const tree = renderScreen(react.createElement(mod.RemoteAccessPageRA, props)) as RenderedNode;
      flushEffects();
      return tree;
    };
    // the page's own button of that name, as a pointer reaching the page would press it
    const press = async (name: string) => {
      const button = findNodes(render(), (node) => node.type === "button" && collectText(node).trim() === name)[0];
      assert.ok(button, `a button named "${name}"`);
      (button.props.onClick as () => void)();
      await new Promise((resolve) => setImmediate(resolve));
    };
    const getTitle = () => findNodes(render(), (node) => node.type === "DetailSurface")[0]?.props.title;
    return { sent, render, press, getTitle, release: (answer: Answer) => release(answer) };
  }

  test("two presses read from one render start one network read", async () => {
    const page = await mountHeld();
    const trust = findNodes(page.render(), (node) => node.type === "button" && collectText(node).trim() === "Trust this network")[0];

    (trust.props.onClick as () => void)();
    (trust.props.onClick as () => void)();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(page.sent, [`GET ${REMOTE_ADMIN_PATH.CONFIRM_NETWORK}`]);
  });

  for (const opener of ["Turn off", "Remove all"]) {
    test(`${opener} opens nothing while a trust's network read runs`, async () => {
      const page = await mountHeld();
      await page.press("Trust this network");

      await page.press(opener);

      assert.equal(page.getTitle(), undefined, `${opener}: no confirm under the pending read`);
    });
  }

  test("a read that lands while another confirm is open leaves that confirm in place", async () => {
    const page = await mountHeld();
    await page.press("Turn off");
    await page.press("Trust this network");

    page.release(TRUSTING);
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual({ sent: page.sent, title: page.getTitle() }, { sent: [`GET ${REMOTE_ADMIN_PATH.CONFIRM_NETWORK}`], title: "Turn off remote access?" });
  });
});

describe("every Mac-only call carries the page header the admin routes require", () => {
  const rows = [
    { name: "the setup read", act: "readSetupRA", arg: undefined, sent: `GET ${REMOTE_ADMIN_PATH.SETUP}` },
    { name: "the device read", act: "readDevicesRA", arg: undefined, sent: `GET ${REMOTE_ADMIN_PATH.DEVICES}` },
    { name: "the confirm's network read", act: "readConfirmNetworkRA", arg: undefined, sent: `GET ${REMOTE_ADMIN_PATH.CONFIRM_NETWORK}` },
    { name: "the certificate read", act: "readCertificateRA", arg: undefined, sent: `GET ${REMOTE_ADMIN_PATH.CERTIFICATE}` },
    { name: "opening a code", act: "createRegistrationRA", arg: undefined, sent: `POST ${REMOTE_ADMIN_PATH.REGISTRATION}` },
    { name: "removing one device", act: "deleteDeviceRA", arg: "7", sent: "DELETE /api/remote/devices/7" },
    { name: "removing every device", act: "deleteAllDevicesRA", arg: undefined, sent: `POST ${REMOTE_ADMIN_PATH.REVOKE_ALL}` },
    { name: "turning on", act: "postAccessRA", arg: "on", sent: `POST ${REMOTE_ADMIN_PATH.ACCESS_ON}` },
    { name: "trusting the network", act: "postAccessRA", arg: "trust", sent: `POST ${REMOTE_ADMIN_PATH.TRUST}` },
    { name: "turning off", act: "postAccessRA", arg: "off", sent: `POST ${REMOTE_ADMIN_PATH.ACCESS_OFF}` },
  ];
  for (const row of rows) {
    test(`${row.name} goes to its own route with the header and no body`, async () => {
      const { mod, sent } = await loadScreen({
        status: 200,
        body: { ...SETUP_ON, devices: [], code: "K7QM4XZP", revoked: 1, outcome: "written" },
        headers: { "content-disposition": getAttachmentDisposition(CA_DOWNLOAD.FILE_NAME) },
      });

      await (mod[row.act] as (arg?: string) => Promise<unknown>)(row.arg);

      assert.deepEqual(sent.map((entry) => `${entry.method} ${entry.url}`), [row.sent], row.name);
      assert.deepEqual(sent.map((entry) => [entry.pageHeader, entry.body]), [[MAC_PAGE_HEADER.VALUE, undefined]], row.name);
    });
  }

  test("the certificate file takes the name the download's header carries", async () => {
    const name = "Studio Mac CA (2026).pem";
    const { mod } = await loadScreen({ status: 200, body: {}, headers: { "content-disposition": getAttachmentDisposition(name) } });

    const file = await (mod.readCertificateRA as () => Promise<File>)();

    assert.equal(file.name, name);
  });

  test("a certificate download with no file name in its header is a failed read", async () => {
    const { mod } = await loadScreen({ status: 200, body: {} });

    await assert.rejects((mod.readCertificateRA as () => Promise<File>)());
  });

  test("a device already gone counts as removed", async () => {
    const { mod } = await loadScreen({ status: 404, body: { error: "device_not_found" } });

    await (mod.deleteDeviceRA as (id: string) => Promise<void>)("7");
  });
});

// Chrome's rejection for a file it will not share: a NotAllowedError whose message is "Permission denied"
const SHARE_REFUSED = () => Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
const SHARE_CLOSED = () => Object.assign(new Error("Share canceled"), { name: "AbortError" });
const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

// step 1 mounted with live hook state: the certificate read answers as the server does, the share sheet answers by `share`,
// and every download the page starts is recorded with the file its object URL was made from
async function mountCertificateStep(device: "iphone" | "galaxy", share: () => Promise<void>) {
  const { react, flushEffects, resetCursor } = createStatefulReact();
  const shared: File[] = [];
  const downloads: Array<{ file: unknown; name: string }> = [];
  const objectUrls = new Map<string, unknown>();
  const step = { sentCount: 0, shared, downloads };
  // the shared saving step runs on this page's own browser stand-ins
  const { saveFile } = await loadScreenModule(resolve(SRC, "ui.jsx"), {
    setTimeout,
    URL: {
      createObjectURL: (file: unknown) => { const url = `blob:cert-${objectUrls.size}`; objectUrls.set(url, file); return url; },
      revokeObjectURL: () => undefined,
    },
    document: {
      createElement: () => ({ href: "", download: "", click() { downloads.push({ file: objectUrls.get(this.href), name: this.download }); } }),
    },
  });
  const mod = await loadScreenModule(SCREEN_SRC, {
    React: react,
    UI: { ...ui, saveFile },
    File,
    navigator: {
      canShare: () => true,
      share: ({ files }: { files: File[] }) => { shared.push(...files); return share(); },
    },
    fetch: async () => new Response(PEM, { status: 200, headers: { "content-type": CA_DOWNLOAD.CONTENT_TYPE, "content-disposition": getAttachmentDisposition(CA_DOWNLOAD.FILE_NAME) } }),
  });
  const entry = (vm.runInContext("DEVICE_RA", mod) as Record<string, { fileName: string | null; steps: Array<{ line: { share: string; download: string } }> }>)[device];
  const view = (): RenderedNode => {
    resetCursor();
    const tree = renderScreen(react.createElement(mod.CertificateStepRA, { line: entry.steps[0].line, fileName: entry.fileName, onSent: () => { step.sentCount += 1; } })) as RenderedNode;
    flushEffects();
    return tree;
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const text = () => collectText(view()).replace(/\s+/g, " ");
  const press = async (name: string) => {
    const button = findNodes(view(), (node) => node.type === "button" && collectText(node).trim() === name)[0];
    assert.ok(button, `a button named "${name}"`);
    (button.props.onClick as () => void)();
    await settle();
    await settle();
  };
  view();
  await settle();
  await settle();
  return Object.assign(step, { view, text, press, line: entry.steps[0].line, fileName: entry.fileName ?? CA_DOWNLOAD.FILE_NAME });
}

describe("step 1 always ends with the certificate leaving the page", () => {
  const FAILED = "The certificate was not sent; try again.";
  for (const device of ["galaxy", "iphone"] as const) {
    test(`${device}: a share the browser refuses saves the same file through the download and moves to the download line, the refusal under Details`, async () => {
      const step = await mountCertificateStep(device, async () => { throw SHARE_REFUSED(); });

      await step.press("Share certificate…");

      assert.equal(step.shared.length, 1);
      assert.deepEqual(step.downloads, [{ file: step.shared[0], name: step.fileName }]);
      const text = step.text();
      assert.ok(text.includes(step.line.download), text);
      assert.ok(!text.includes(step.line.share), text);
      assert.ok(!text.includes(FAILED), "no try-again dead end");
      assert.deepEqual(getButtonNames(step.view()), ["Download certificate"]);
      assert.equal(findNodes(step.view(), (node) => node.type === "details").length, 1);
      assert.ok(text.includes("Permission denied"), "the raw refusal kept under Details");
      assert.equal(step.sentCount, 0, "a download moves on by Next");
    });

    test(`${device}: after a refused share the control downloads again and never reopens the share sheet`, async () => {
      const step = await mountCertificateStep(device, async () => { throw SHARE_REFUSED(); });
      await step.press("Share certificate…");

      await step.press("Download certificate");

      assert.equal(step.shared.length, 1);
      assert.equal(step.downloads.length, 2);
      assert.ok(step.text().includes("Permission denied"));
    });

    test(`${device}: a share sheet the person closes is no error and no download`, async () => {
      const step = await mountCertificateStep(device, async () => { throw SHARE_CLOSED(); });

      await step.press("Share certificate…");

      const text = step.text();
      assert.deepEqual({ downloads: step.downloads.length, sent: step.sentCount, details: findNodes(step.view(), (node) => node.type === "details").length }, { downloads: 0, sent: 0, details: 0 });
      assert.ok(text.includes(step.line.share), text);
      assert.deepEqual(getButtonNames(step.view()), ["Share certificate…"]);
    });

    test(`${device}: a completed share sheet finishes step 1 with no download`, async () => {
      const step = await mountCertificateStep(device, async () => undefined);

      await step.press("Share certificate…");

      assert.deepEqual({ shared: step.shared.map((file) => file.name), downloads: step.downloads.length, sent: step.sentCount }, { shared: [step.fileName], downloads: 0, sent: 1 });
    });
  }
});

test("the fingerprint reads as four lines of eight pairs that rejoin to the server's value", async () => {
  const { mod } = await loadScreen();

  const lines = (mod.formatFingerprintRA as (value: string) => string[])(FINGERPRINT);

  assert.deepEqual([...lines].map((line) => line.split(" ").length), [8, 8, 8, 8]);
  assert.equal(lines.join(" ").replaceAll(" ", ":"), FINGERPRINT);
});

test("each device row shows its label as text and a remove button named for it", async () => {
  const { mod } = await loadScreen();

  const tree = render(mod as Mod, "DeviceTableRA", { devices: DEVICES.slice(0, 2), onRemove: () => undefined, pendingId: null });

  const names = findNodes(tree, (node) => node.type === "button").map((node) => node.props["aria-label"]);
  assert.deepEqual(names, ["Remove Owner's test phone, large model", "Remove <b>iPad</b>"]);
  assert.ok(collectText(tree).includes("<b>iPad</b>"), "label rendered as literal text");
  assert.equal(findNodes(tree, (node) => node.type === "b").length, 0, "label never parsed as markup");
});

test("a device's remove button wears the red outline, at rest and while it removes", async () => {
  const { mod } = await loadScreen();

  const tree = render(mod as Mod, "DeviceTableRA", { devices: DEVICES.slice(0, 2), onRemove: () => undefined, pendingId: DEVICES[0].id });

  const edges = findNodes(tree, (node) => node.type === "button").map((node) => [
    collectText(node).trim(),
    // props are untyped → a button's style is a React style object or absent
    (node.props.style as { borderColor?: string } | undefined)?.borderColor,
  ]);
  assert.deepEqual(edges, [["Removing…", "rgb(var(--crit))"], ["Remove", "rgb(var(--crit))"]]);
});

describe("the nav offers remote access only on the Mac's loopback page", () => {
  const rows = [
    { name: "the loopback page lists it", protocol: "http:", isListed: true },
    { name: "the remote page hides it", protocol: "https:", isListed: false },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      const app = await loadScreenModule(resolve(SRC, "app.jsx"), {
        UI: { ...ui, installRemoteFetch: () => undefined },
        // the shell imports the health model; the nav list read here needs none of its names
        HealthModel: {},
        ReactDOM: { createRoot: () => ({ render: () => undefined }) },
        location: { protocol: row.protocol, hash: "" },
        document: { getElementById: () => null, querySelector: () => null },
      });

      const navIds = (vm.runInContext("NAV_ITEMS", app) as { id: string }[]).map((item) => item.id);

      assert.equal(navIds.includes("remote-access"), row.isListed, row.name);
    });
  }
});

test("the code's validity the Mac page states is the server's own window", async () => {
  const { mod } = await loadScreen();

  assert.equal(vm.runInContext("CODE_WINDOW_MS_RA", mod), REGISTRATION_CODE.WINDOW_MS);
});

test("the served screen bundle carries no key-directory path and no command string", () => {
  const bundle = readFileSync(SCREEN_BUNDLE, "utf8");

  for (const pattern of NEVER_IN_BUNDLE) assert.doesNotMatch(bundle, pattern);
});
