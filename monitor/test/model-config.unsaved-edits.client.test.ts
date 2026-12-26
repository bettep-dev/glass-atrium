// An unsaved edit on Models & budgets is dropped only when the owner says so. The shipped shell and screen run on a
// jsdom page with real React, so links, Back, the address and focus are the browser's own.
//
// Runner: npx tsx --test test/model-config.unsaved-edits.client.test.ts

import test, { after, describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import React from "react";
import { IDLE_QUEUE_NAV, TweaksPanel } from "./lib/app-shell-names.js";
import { loadScreenModule } from "./lib/render-screen.js";

type PageWindow = Window & typeof globalThis;
interface Root {
  render: (node: unknown) => void;
  unmount: () => void;
}
type Field = HTMLInputElement | HTMLSelectElement;

// jsdom ships no types → the one constructor used here, typed by hand
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string, options: { url: string }) => { window: PageWindow } };

const __dirname = dirname(fileURLToPath(import.meta.url));
const getSource = (name: string): string => resolve(__dirname, "../public/src", name);

const CAP_FIELD = "Generation and wiki compile per-call cap in USD";
const PRE_VERIFY_CAP_FIELD = "Pre-verify per-call cap in USD";
const EFFORT_FIELD = "Generation effort level";
const SAVED_CAP = "0.50";
const WRITE_FAILURE = "disk full, not written";
const ARRIVED_ZONE = "America/New_York";

// react-dom reads the global window (event priority) → each page's window stands in while its test runs
const host = globalThis as Record<string, unknown>;
host.IS_REACT_ACT_ENVIRONMENT = true;
after(() => {
  delete host.window;
  delete host.document;
  delete host.IS_REACT_ACT_ENVIRONMENT;
});

/** GET answer, and PUT answer with its one clean write. */
function getConfig({ cap = SAVED_CAP, preVerifyCap = "2.00" } = {}) {
  const getRow = (domain: string, saved: string) => ({ domain, desired: saved, actual: saved, drift: false, apply_mode: "next-cycle" });
  return {
    domains: [],
    budgets: [getRow("budget.worker_max_usd", cap), getRow("budget.pre_verify_max_usd", preVerifyCap)],
    tiers: [getRow("tier.worker_effort", "low")],
    agents: [],
    unreadable: [],
    known_models: [],
    daemon_config_sync: "ok",
    surfaces: [{ surface: "daemon-config.json", status: "ok" }],
  };
}

/** PUT answer for a cap that was saved while daemon-config.json could not be written. */
function getFailedWriteConfig(cap: string) {
  const config = getConfig({ cap });
  const [capRow, ...otherRows] = config.budgets;
  return {
    ...config,
    budgets: [{ ...capRow, actual: SAVED_CAP, drift: true }, ...otherRows],
    daemon_config_sync: "drift",
    surfaces: [{ surface: "daemon-config.json", status: "failed", reason: WRITE_FAILURE }],
  };
}

/** The shell on Cost & usage, then moved to Models & budgets by its address → Back has a screen to return to. */
async function openModelsPage(t: TestContext) {
  const { window: page } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost/#cost" });
  const { document } = page;
  host.window = page;
  host.document = document;
  const { createRoot } = require("react-dom/client") as { createRoot: (node: Element) => Root };
  let root: Root | null = null;
  const getAnswer = (config: ReturnType<typeof getConfig>) => ({ ok: true, status: 200, json: async () => config });
  // saves and the shell's own reads in flight, each answered by its test
  const saves: Array<(answer: unknown) => void> = [];
  const shellReads: Array<{ url: string; answer: (answer: unknown) => void }> = [];
  const intervalTicks: Array<() => void> = [];
  const fetch = (url: string, init?: RequestInit) => {
    if (url !== "/api/model-config") return new Promise((answer) => shellReads.push({ url, answer }));
    if (init?.method === "PUT") return new Promise((answer) => saves.push(answer));
    return Promise.resolve(getAnswer(getConfig()));
  };
  const env = {
    React,
    ReactDOM: { createRoot: (node: Element) => (root = createRoot(node)) },
    window: page,
    document,
    fetch,
    setTimeout: page.setTimeout.bind(page),
    clearTimeout: page.clearTimeout.bind(page),
    setInterval: (tick: () => void) => intervalTicks.push(tick),
    clearInterval: () => undefined,
    AbortController,
    URL,
  };

  Object.assign(page, { fetch });
  await loadScreenModule(getSource("ui.jsx"), env);
  const { ScreenModelConfig } = await loadScreenModule(getSource("screens/model-config.jsx"), env);
  Object.assign(page, {
    ScreenModelConfig,
    QueueNav: IDLE_QUEUE_NAV,
    TweaksPanel,
    useTweaks: () => [{ density: "comfortable" }, () => undefined],
    HealthModel: { foldHarness: () => ({ status: "loading" }) },
  });
  await React.act(async () => {
    await loadScreenModule(getSource("app.jsx"), env);
  });
  t.after(async () => {
    await React.act(async () => root?.unmount());
    page.close();
  });

  const until = async <T>(what: string, read: () => T | null | undefined | false): Promise<T> => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const found = read();
      if (found) return found;
      await React.act(async () => {
        await new Promise((done) => setTimeout(done, 5));
      });
    }
    return assert.fail(`never seen: ${what}`);
  };
  const findField = (name: string) =>
    Array.from(document.querySelectorAll<Field>("main input, main select")).find(
      (field) => (field.getAttribute("aria-label") ?? field.labels?.[0]?.textContent) === name,
    );
  const getField = (name: string) => until(`the field ${name}`, () => findField(name));
  const setField = async (name: string, value: string) => {
    const field = await getField(name);
    // past React's own value tracking, as typing is
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, value);
    await React.act(async () => {
      field.dispatchEvent(new page.Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    });
  };
  // focused first, as a press does in a browser and click() does not
  const pressButton = async (name: string, within: ParentNode = document) => {
    const button = await until(`the button ${name}`, () =>
      Array.from(within.querySelectorAll("button")).find((candidate) => [candidate.title, candidate.textContent?.trim()].includes(name)),
    );
    await React.act(async () => {
      button.focus();
      button.click();
    });
  };
  const pickFromMenu = async (name: string) => {
    await pressButton("Open the menu");
    await pressButton(name, await until("the menu", () => document.querySelector('[role="dialog"]')));
  };
  /** Every shell read in flight answers: health with its zone, the others refused, as no test here reads them. */
  const answerShellReads = async (timezone: string) => {
    await React.act(async () => {
      for (const { url, answer } of shellReads.splice(0)) answer(url === "/api/health" ? { ok: true, json: async () => ({ timezone }) } : { ok: false, status: 503 });
    });
    const { UI } = page as unknown as { UI: { getDisplayTimezone: () => string } };
    await until(`the page in ${timezone}`, () => UI.getDisplayTimezone() === timezone);
  };
  const pollShell = () => React.act(async () => intervalTicks.forEach((tick) => tick()));
  const answerSave = async (config: ReturnType<typeof getConfig>) => {
    const answer = await until("a save in flight", () => saves.shift());
    await React.act(async () => answer(getAnswer(config)));
    // toast and failure both live on the screen → a save that also ends in a leave shows as the new route
    await until("the save's result", () => /Changes saved/.test(document.body.textContent ?? "") || isFailureShown() || getRoute() !== "model-config");
  };
  const findQuestion = () => Array.from(document.querySelectorAll('[role="dialog"]')).find((dialog) => /not saved/.test(dialog.textContent ?? ""));
  const isFailureShown = () => (document.querySelector("main")?.textContent ?? "").includes(WRITE_FAILURE);
  const getRoute = () => document.querySelector("[data-route]")?.getAttribute("data-route");

  await React.act(async () => {
    page.location.hash = "#model-config";
  });
  await getField(CAP_FIELD);
  return {
    page, document, until, findField, getField, setField, pressButton, pickFromMenu, answerSave, answerShellReads, pollShell, findQuestion, isFailureShown, getRoute,
  };
}

type ModelsPage = Awaited<ReturnType<typeof openModelsPage>>;

const WAYS_OUT: Array<{ name: string; target: string; go: (models: ModelsPage) => Promise<void> }> = [
  { name: "a sidebar item", target: "wiki", go: ({ pressButton }) => pressButton("Wiki") },
  {
    name: "a link on the page",
    target: "cost",
    go: ({ document }) => React.act(async () => document.querySelector<HTMLAnchorElement>('main a[href="#cost"]')?.click()),
  },
  { name: "Back", target: "cost", go: ({ page }) => React.act(async () => page.history.back()) },
];

describe("leaving the screen with an unsaved edit", () => {
  for (const way of WAYS_OUT) {
    test(`${way.name} asks first, and Keep editing keeps the screen, the edit and the address`, async (t) => {
      const models = await openModelsPage(t);
      await models.setField(CAP_FIELD, "9.99");

      await way.go(models);
      await models.until("the question", models.findQuestion);
      await models.pressButton("Keep editing");

      assert.equal(models.findQuestion(), undefined, "the question closes on its answer");
      assert.equal((await models.getField(CAP_FIELD)).value, "9.99");
      assert.equal(models.page.location.hash, "#model-config");
    });

    test(`${way.name} goes where it was headed once the owner chooses to leave`, async (t) => {
      const models = await openModelsPage(t);
      await models.setField(CAP_FIELD, "9.99");

      await way.go(models);
      await models.until("the question", models.findQuestion);
      await models.pressButton("Leave without saving");

      assert.equal(models.getRoute(), way.target);
      assert.equal(models.page.location.hash, `#${way.target}`);
      assert.equal(models.findQuestion(), undefined, "the question closes on its answer");
    });
  }

  test("a second Back after Keep editing still leads to the same earlier screen", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");
    await React.act(async () => models.page.history.back());
    await models.until("the question", models.findQuestion);
    await models.pressButton("Keep editing");

    await React.act(async () => models.page.history.back());
    await models.until("the second question", models.findQuestion);
    await models.pressButton("Leave without saving");

    assert.equal(models.getRoute(), "cost");
  });

  test("Escape on the question keeps the edit", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");
    await models.pressButton("Wiki");
    await models.until("the question", models.findQuestion);

    await React.act(async () => {
      models.document.dispatchEvent(new models.page.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    assert.equal(models.findQuestion(), undefined);
    assert.equal(models.findField(CAP_FIELD)?.value, "9.99");
  });

  test("a save that lands while the question is open answers it: the owner goes where they were headed", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");
    await models.pressButton("Save changes");
    await models.pressButton("Wiki");
    await models.until("the question", models.findQuestion);

    await models.answerSave(getConfig({ cap: "9.99" }));

    assert.equal(models.findQuestion()?.textContent, undefined, "nothing is left unsaved to ask about");
    assert.equal(models.getRoute(), "wiki");
    assert.equal(models.page.location.hash, "#wiki");
  });

  for (const way of WAYS_OUT) {
    test(`a save that ends with a failed write calls off the move by ${way.name}, and the failure is on view`, async (t) => {
      const models = await openModelsPage(t);
      await models.setField(CAP_FIELD, "9.99");
      await models.pressButton("Save changes");
      await way.go(models);
      await models.until("the question", models.findQuestion);

      await models.answerSave(getFailedWriteConfig("9.99"));

      assert.equal(models.getRoute(), "model-config");
      assert.equal(models.isFailureShown(), true, "the owner sees what was not written");
      assert.equal(models.findQuestion()?.textContent, undefined, "no question covers the failure");
      assert.equal(models.page.location.hash, "#model-config");
    });
  }

  test("a failed write closes the question even while a later edit is still unsaved", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");
    await models.pressButton("Save changes");
    await models.setField(EFFORT_FIELD, "high");
    await models.pressButton("Wiki");
    await models.until("the question", models.findQuestion);

    await models.answerSave(getFailedWriteConfig("9.99"));

    assert.equal(models.findQuestion()?.textContent, undefined, "no question covers the failure");
    assert.equal(models.findField(EFFORT_FIELD)?.value, "high");
  });

  test("a failed write already on view does not answer the question about a new edit", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");
    await models.pressButton("Save changes");
    await models.answerSave(getFailedWriteConfig("9.99"));

    await models.setField(CAP_FIELD, "8.88");
    await models.pressButton("Wiki");
    await models.until("the question", models.findQuestion);
    await models.pressButton("Leave without saving");

    assert.equal(models.getRoute(), "wiki");
  });
});

describe("the focus after Keep editing", () => {
  const rows = [
    { name: "goes back to the sidebar item that asked", ask: (models: ModelsPage) => models.pressButton("Wiki"), holder: "Wiki" },
    { name: "goes to the menu button when a menu item asked, which closed with its menu", ask: (models: ModelsPage) => models.pickFromMenu("Wiki"), holder: "Open the menu" },
  ];
  for (const row of rows) {
    test(row.name, async (t) => {
      const models = await openModelsPage(t);
      await models.setField(CAP_FIELD, "9.99");
      await row.ask(models);
      await models.pressButton("Keep editing", await models.until("the question", models.findQuestion));

      assert.equal(models.document.activeElement?.getAttribute("title"), row.holder);
    });
  }
});

describe("a display time zone that arrives over an unsaved edit", () => {
  test("leaves the edit in its field and asks nothing", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");

    await models.answerShellReads(ARRIVED_ZONE);

    assert.equal((await models.getField(CAP_FIELD)).value, "9.99");
    assert.equal(models.findQuestion(), undefined);
  });

  test("does not take the later save's failure off the page at the shell's next read", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");
    await models.answerShellReads(ARRIVED_ZONE);
    await models.pressButton("Save changes");
    await models.answerSave(getFailedWriteConfig("9.99"));

    await models.pollShell();
    await models.answerShellReads(ARRIVED_ZONE);

    assert.equal(models.isFailureShown(), true, "the owner still sees what was not written");
  });
});

describe("the two questions before an unsaved edit is dropped", () => {
  const rows = [
    {
      name: "leaving the screen",
      opener: "Wiki",
      title: "Leave without saving?",
      body: "Models & budgets holds changes that are not saved. Leaving the screen drops them.",
      buttons: ["Close details", "Keep editing", "Leave without saving"],
    },
    {
      name: "discarding every edit",
      opener: "Discard",
      title: "Discard unsaved changes?",
      body: "This reverts every field back to the last saved values. Any edits you have not saved will be lost — this cannot be undone.",
      buttons: ["Close details", "Keep editing", "Discard all unsaved changes"],
    },
  ];
  const askQuestion = async (models: ModelsPage, opener: string): Promise<HTMLElement> => {
    await models.pressButton(opener);
    return models.until("the question", () => models.document.querySelector<HTMLElement>('[role="dialog"]'));
  };
  const getButtons = (dialog: HTMLElement) => Array.from(dialog.querySelectorAll("button"));

  for (const row of rows) {
    test(`${row.name}: asks in its own words, the way back before the commit, and opens on no button`, async (t) => {
      const models = await openModelsPage(t);
      await models.setField(CAP_FIELD, "9.99");

      const dialog = await askQuestion(models, row.opener);

      assert.equal(dialog.getAttribute("aria-label"), row.title);
      assert.ok((dialog.textContent ?? "").replace(/\s+/g, " ").includes(row.body), dialog.textContent ?? "");
      assert.deepEqual(getButtons(dialog).map((button) => button.getAttribute("aria-label") ?? button.textContent), row.buttons);
      assert.equal(models.document.activeElement?.getAttribute("aria-label"), row.title, "Enter answers nothing by reflex");
    });

    test(`${row.name}: a press beside the question answers nothing`, async (t) => {
      const models = await openModelsPage(t);
      await models.setField(CAP_FIELD, "9.99");
      const dialog = await askQuestion(models, row.opener);

      await React.act(async () => {
        for (const type of ["mousedown", "mouseup", "click"]) dialog.parentElement?.dispatchEvent(new models.page.MouseEvent(type, { bubbles: true }));
      });

      assert.equal(dialog.isConnected, true, "the question still waits for its answer");
      assert.equal(models.findField(CAP_FIELD)?.value, "9.99");
    });
  }

  test("both commits that drop the edit wear one look", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");
    const looks: string[] = [];

    for (const row of rows) {
      const commit = getButtons(await askQuestion(models, row.opener)).at(-1);
      looks.push(`${commit?.className} | ${commit?.getAttribute("style")}`);
      await models.pressButton("Keep editing");
    }

    assert.match(looks[0], /--crit/, "the red outline is drawn");
    assert.equal(looks[0], looks[1]);
  });
});

describe("with nothing unsaved", () => {
  test("an edit typed back to the saved value is left at once, with no question", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");
    await models.setField(CAP_FIELD, SAVED_CAP);

    await models.pressButton("Wiki");

    assert.equal(models.getRoute(), "wiki");
    assert.equal(models.findQuestion(), undefined);
  });

  test("the next screen does not inherit the question of the one that was left", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");
    await models.pressButton("Wiki");
    await models.pressButton("Leave without saving");

    await models.pressButton("Agents");

    assert.equal(models.getRoute(), "agents");
    assert.equal(models.findQuestion(), undefined);
  });
});

describe("an edit made while a save runs", () => {
  const rows = [
    { name: "of another field", field: EFFORT_FIELD, value: "high" },
    { name: "of the field being saved, back to the value it had before", field: CAP_FIELD, value: SAVED_CAP },
  ];
  for (const row of rows) {
    test(`${row.name} stays in its field as an unsaved change once the save succeeds`, async (t) => {
      const models = await openModelsPage(t);
      await models.setField(CAP_FIELD, "9.99");
      await models.pressButton("Save changes");

      await models.setField(row.field, row.value);
      await models.answerSave(getConfig({ cap: "9.99" }));

      assert.equal(models.findField(row.field)?.value, row.value);
      assert.match(models.document.querySelector("main")?.textContent ?? "", /1 unsaved change(?!s)/);
    });
  }

  test("leaves every field nobody touched since the send on the server's value", async (t) => {
    const models = await openModelsPage(t);
    await models.setField(CAP_FIELD, "9.99");
    await models.pressButton("Save changes");

    await models.setField(EFFORT_FIELD, "high");
    await models.answerSave(getConfig({ cap: "9.90", preVerifyCap: "3.00" }));

    assert.equal(models.findField(CAP_FIELD)?.value, "9.90", "the field that was saved");
    assert.equal(models.findField(PRE_VERIFY_CAP_FIELD)?.value, "3.00", "a field changed on the server meanwhile");
  });
});

test("closing the tab asks only while an edit is unsaved", async (t) => {
  const models = await openModelsPage(t);
  const isCloseHeld = () => {
    const event = new models.page.Event("beforeunload", { cancelable: true });
    models.page.dispatchEvent(event);
    return event.defaultPrevented;
  };

  const held = [isCloseHeld()];
  await models.setField(CAP_FIELD, "9.99");
  held.push(isCloseHeld());
  await models.setField(CAP_FIELD, SAVED_CAP);
  held.push(isCloseHeld());

  assert.deepEqual(held, [false, true, false], "untouched, edited, typed back to the saved value");
});
