// The render harness reads a screen written as an ES module: its imports resolve to the window
// globals a test stubs, and its top-level functions stay readable by name.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import vm from "node:vm";

import { deleteTempDirectory } from "./lib/remove-dir.js";
import { loadScreenModule, transformClientScript } from "./lib/render-screen.js";

const MODULE_SCREEN = `
import { Card, fmtCount } from "../ui.js";
import { getState } from "../data/health-model.js";
import { getTokenRate } from "../data/pricing.js";

export const ROW_LIMIT = 3;

function getTitle(count) {
  return fmtCount(count) + " · " + getState("ok") + " · " + getTokenRate("m");
}

export function ScreenProbe() {
  return <Card title={getTitle(ROW_LIMIT)} />;
}
`;

const SUITE_DIR_PREFIX = "render-screen-module-";
// one folder for the whole suite; each screen gets its own file name in it
const suiteDir = mkdtempSync(join(tmpdir(), SUITE_DIR_PREFIX));
let writtenScreens = 0;

after(() => {
  deleteTempDirectory(suiteDir, SUITE_DIR_PREFIX);
});

function writeScreen(source: string): string {
  writtenScreens += 1;
  const file = join(suiteDir, `probe-${writtenScreens}.jsx`);
  writeFileSync(file, source);

  return file;
}

describe("render harness · a screen written as an ES module", () => {
  it("resolves each import to the window global the imported file publishes", async () => {
    const Card = () => null;
    const context = await loadScreenModule(writeScreen(MODULE_SCREEN), {
      window: {
        UI: { Card, fmtCount: (count: number) => `${count} rows` },
        HealthModel: { getState: (key: string) => `state:${key}` },
        getTokenRate: (model: string) => `rate:${model}`,
      },
    });

    const getTitle = context.getTitle as (count: number) => string;
    assert.equal(getTitle(3), "3 rows · state:ok · rate:m");

    const element = (context.ScreenProbe as () => { type: unknown; props: Record<string, unknown> })();
    assert.equal(element.type, Card);
    assert.equal(element.props.title, "3 rows · state:ok · rate:m");
  });

  it("reads an imported name through a stub that answers any name", async () => {
    const asked: string[] = [];
    const UI = new Proxy(
      {},
      {
        get: (_target, name: string) => {
          asked.push(name);
          return (count: number) => `${name}(${count})`;
        },
      },
    );
    const context = await loadScreenModule(writeScreen(MODULE_SCREEN), {
      window: { UI, HealthModel: { getState: () => "s" }, getTokenRate: () => "r" },
    });

    assert.equal((context.getTitle as (count: number) => string)(2), "fmtCount(2) · s · r");
    assert.ok(asked.includes("fmtCount"), "the import reads the stub at call time");
  });

  it("loads with no global in place for an import, and reads the name when the screen uses it", async () => {
    const window: Record<string, unknown> = { UI: { fmtCount: (count: number) => `${count} rows` }, getTokenRate: () => "r" };
    const context = await loadScreenModule(writeScreen(MODULE_SCREEN), { window });
    const getTitle = context.getTitle as (count: number) => string;

    assert.throws(
      () => getTitle(1),
      { name: "TypeError", message: /getState/ },
      "no model on window yet — the call fails where the name is used",
    );

    window.HealthModel = { getState: (key: string) => `state:${key}` };
    assert.equal(getTitle(1), "1 rows · state:ok · r");
  });

  it("still reads a screen written as a plain script", async () => {
    const context = await loadScreenModule(
      writeScreen("const { fmtCount } = window.UI;\nfunction getLabel(n) { return fmtCount(n); }\nwindow.ScreenProbe = getLabel;\n"),
      { window: { UI: { fmtCount: (count: number) => `${count}!` } } },
    );

    assert.equal((context.getLabel as (count: number) => string)(4), "4!");
  });
});

// a context a test builds by hand runs the files in its own order — the model may land after the screen, or never
describe("render harness · a hand-built context and the health model", () => {
  const MODEL_READER = `
import { getState } from "../../src/data/health-model.js";

function hasModel() {
  return typeof getState === "function";
}

function readState(key) {
  return getState(key);
}
`;

  it("answers a health-model import with the model on window when the name is used, not when the file loads", async () => {
    const window: Record<string, unknown> = {};
    const context = vm.createContext({ window });
    vm.runInContext(await transformClientScript(writeScreen(MODEL_READER)), context);

    assert.equal(vm.runInContext("hasModel()", context), false, "no model on window yet — the name answers undefined");

    window.HealthModel = { getState: (key: string) => `state:${key}` };
    assert.equal(vm.runInContext("hasModel()", context), true);
    assert.equal(vm.runInContext('readState("ok")', context), "state:ok");
  });
});
