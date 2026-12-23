// The image viewer's zoom arithmetic (screens/queue.jsx): limits, zoom around a point, pan bounds, the key and wheel mapping, taps.
// A level is CSS pixels per image pixel (1 = natural size); a view is null at fit, else its level and the picture centre's offset from the stage's.
//
// Runner: npx tsx --test test/queue.viewer-zoom.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadScreenModule } from "./lib/render-screen.js";

interface Point { x: number; y: number }
interface View extends Point { level: number }
interface Size { width: number; height: number }
interface Frame { stage: Size; natural: Size; fit: number }
type Side = "width" | "height";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");
const { UI } = (await loadScreenModule(resolve(SRC, "ui.jsx"))) as { UI: unknown };
const screen = (await loadScreenModule(resolve(SRC, "screens/queue.jsx"), { URLSearchParams, window: { UI, location: { hash: "#queue" } } })) as Record<string, (...args: unknown[]) => unknown>;
// vm-realm values → this realm's prototypes, so deepEqual compares content
const call = <T>(name: string, ...args: unknown[]): T => JSON.parse(JSON.stringify(screen[name]!(...args) ?? null)) as T;

const STAGE = { width: 1200, height: 800 };
const buildFrame = (natural: Size, stage: Size = STAGE): Frame => ({ stage, natural, fit: Math.min(1, stage.width / natural.width, stage.height / natural.height) });
const FRAMES = [
  { name: "a picture wider than the window", frame: buildFrame({ width: 2880, height: 1800 }) },
  { name: "an icon at its natural size", frame: buildFrame({ width: 48, height: 48 }) },
  { name: "a tall page capture past five times its fit", frame: buildFrame({ width: 1200, height: 12_000 }) },
  { name: "a picture on a phone", frame: buildFrame({ width: 2880, height: 1800 }, { width: 360, height: 690 }) },
];
const CENTRE = { x: 0, y: 0 };
const zoom = (view: View | null, frame: Frame, level: number, point: Point = CENTRE) => call<View | null>("getZoomedViewQ", view, frame, level, point);
const pan = (view: View | null, frame: Frame, by: Point) => call<View | null>("getPannedViewQ", view, frame, by);
const getMax = (frame: Frame) => call<number>("getLevelMaxQ", frame);
const isNear = (actual: number, expected: number) => Math.abs(actual - expected) < 1e-6;
// the picture's two edges on one side, from the stage's centre
const getEdges = (view: View, frame: Frame, side: Side) => {
  const half = (frame.natural[side] * view.level) / 2;
  const offset = side === "width" ? view.x : view.y;
  return [offset - half, offset + half] as const;
};

describe("the viewer's zoom limits", () => {
  test("the maximum is the larger of natural size and five times the fitted size", () => {
    assert.deepEqual(FRAMES.map(({ frame }) => getMax(frame) === Math.max(1, frame.fit * 5)), FRAMES.map(() => true));
    assert.ok(FRAMES.some(({ frame }) => getMax(frame) === 1) && FRAMES.some(({ frame }) => getMax(frame) > 1), "both sides of the rule are read");
  });

  for (const { name, frame } of FRAMES) {
    test(`${name}: any level asked for lands between fit, where the view is none, and the maximum`, () => {
      for (const times of [0.1, 0.99, 1, 1.01, 2, 4.9, 5, 20, 1000]) {
        const view = zoom(null, frame, frame.fit * times);
        if (times <= 1) assert.equal(view, null, `${times} times the fit`);
        else assert.ok(view !== null && view.level > frame.fit && view.level <= getMax(frame), `${times} times the fit: ${view?.level}`);
      }
    });

    test(`${name}: as many steps out as in end at fit`, () => {
      let view: View | null = null;
      for (const factor of [1.25, 1.25, 1.25, 1 / 1.25, 1 / 1.25, 1 / 1.25]) view = zoom(view, frame, (view?.level ?? frame.fit) * factor);
      assert.equal(view, null);
    });

    test(`${name}: enlarging goes past fit inside the limits, reaches at least natural size, and the same act goes back to fit`, () => {
      const enlarged = call<View | null>("getToggledViewQ", null, frame, CENTRE);
      assert.ok(enlarged !== null && enlarged.level > frame.fit && enlarged.level >= 1 && enlarged.level <= getMax(frame));
      assert.equal(call("getToggledViewQ", enlarged, frame, CENTRE), null);
    });
  }

  test("at the maximum a further zoom at another point moves nothing", () => {
    const { frame } = FRAMES[0]!;
    const atMax = zoom(null, frame, 99, { x: 200, y: 100 });
    assert.deepEqual(zoom(atMax, frame, 99, { x: -400, y: -300 }), atMax);
  });
});

describe("zooming around a point", () => {
  test("the image pixel under the point stays under it", () => {
    const { frame } = FRAMES[0]!;
    const from = zoom(null, frame, 1)!;
    for (const point of [{ x: 0, y: 0 }, { x: 310, y: -120 }, { x: -500, y: 300 }]) {
      const to = zoom(from, frame, 1.7, point)!;
      const getPixel = (view: View) => [(point.x - view.x) / view.level, (point.y - view.y) / view.level] as const;
      const [before, after] = [getPixel(from), getPixel(to)];
      assert.ok(isNear(before[0], after[0]) && isNear(before[1], after[1]), `${JSON.stringify(point)}: ${before} → ${after}`);
    }
  });

  test("two fingers spreading zoom by their distance, and the pixels under both stay under them", () => {
    const { frame } = FRAMES[0]!;
    const start = zoom(null, frame, 0.8)!;
    const from = [{ x: -100, y: 0 }, { x: 100, y: 0 }];
    const to = [{ x: -130, y: 40 }, { x: 170, y: 40 }];
    const view = call<View>("getDraggedViewQ", start, frame, from, to);
    assert.ok(isNear(view.level, 0.8 * 1.5), `level ${view.level}`);
    for (const [index, finger] of from.entries()) assert.ok(isNear((finger.x - start.x) / start.level, (to[index]!.x - view.x) / view.level) && isNear((finger.y - start.y) / start.level, (to[index]!.y - view.y) / view.level), `finger ${index}`);
  });

  test("two fingers closing past fit end at fit", () => {
    const { frame } = FRAMES[3]!;
    assert.equal(call("getDraggedViewQ", zoom(null, frame, frame.fit * 1.5), frame, [{ x: -100, y: 0 }, { x: 100, y: 0 }], [{ x: -20, y: 0 }, { x: 20, y: 0 }]), null);
  });
});

describe("the viewer's pan bounds", () => {
  for (const { name, frame } of FRAMES) {
    test(`${name}: however far it is dragged, a side larger than the stage covers it and a smaller one stays centred`, () => {
      for (const times of [1.05, 2, 5]) {
        for (const by of [{ x: 9e5, y: 9e5 }, { x: -9e5, y: 9e5 }, { x: 37, y: -9e5 }]) {
          const view = pan(zoom(null, frame, frame.fit * times), frame, by)!;
          for (const side of ["width", "height"] as const) {
            const [low, high] = getEdges(view, frame, side);
            const half = frame.stage[side] / 2;
            const isInside = high - low > frame.stage[side] ? low <= -half + 1e-6 && high >= half - 1e-6 : isNear(low, -high);
            assert.ok(isInside, `${times} times the fit, ${side}: ${low} to ${high} in ${half}`);
          }
        }
      }
    });
  }

  test("at fit there is nothing to pan", () => {
    for (const { name, frame } of FRAMES) assert.equal(pan(null, frame, { x: 200, y: 200 }), null, name);
  });

  test("the arrows alone bring every edge of a picture at its maximum into view", () => {
    const { frame } = FRAMES[0]!;
    const held = (key: string) => {
      let view = zoom(null, frame, 99);
      for (let press = 0; press < 200; press += 1) view = pan(view, frame, call<{ by: Point }>("getViewerKeyActQ", { key }, { isZoomed: true, index: 0, count: 1 }).by);
      return view!;
    };
    const edges = { left: getEdges(held("ArrowLeft"), frame, "width")[0], right: getEdges(held("ArrowRight"), frame, "width")[1], top: getEdges(held("ArrowUp"), frame, "height")[0], bottom: getEdges(held("ArrowDown"), frame, "height")[1] };
    assert.deepEqual(edges, { left: -600, right: 600, top: -400, bottom: 400 });
  });

  test("a view kept over a resize is brought inside the new window's limits, and is none once the new fit reaches it", () => {
    const natural = { width: 2880, height: 1800 };
    const kept = { level: 0.5, x: 120, y: 50 };
    const turned = buildFrame(natural, { width: 360, height: 690 });
    const view = call<View>("getBoundViewQ", kept, turned);
    assert.ok(view.level >= turned.fit && view.level <= getMax(turned));
    assert.ok(getEdges(view, turned, "width")[0] <= -180 && getEdges(view, turned, "width")[1] >= 180);
    assert.equal(call("getBoundViewQ", kept, buildFrame(natural, { width: 2400, height: 1500 })), null);
  });
});

describe("the viewer's keys", () => {
  const AT_FIT = { isZoomed: false, index: 1, count: 3 };
  const ZOOMED = { ...AT_FIT, isZoomed: true };
  const rows = [
    { name: "+ zooms in", key: "+", state: AT_FIT, kind: "zoom" },
    { name: "= zooms in, the same key with no Shift", key: "=", state: ZOOMED, kind: "zoom" },
    { name: "- zooms out", key: "-", state: ZOOMED, kind: "zoom" },
    { name: "0 fits", key: "0", state: ZOOMED, kind: "fit" },
    { name: "Right steps at fit", key: "ArrowRight", state: AT_FIT, kind: "step" },
    { name: "Left steps at fit", key: "ArrowLeft", state: AT_FIT, kind: "step" },
    { name: "Right on the last image at fit does nothing", key: "ArrowRight", state: { ...AT_FIT, index: 2 }, kind: null },
    { name: "Up does nothing at fit", key: "ArrowUp", state: AT_FIT, kind: null },
    { name: "Right pans while zoomed", key: "ArrowRight", state: ZOOMED, kind: "pan" },
    { name: "Left pans while zoomed", key: "ArrowLeft", state: ZOOMED, kind: "pan" },
    { name: "Up pans while zoomed", key: "ArrowUp", state: ZOOMED, kind: "pan" },
    { name: "Down pans while zoomed", key: "ArrowDown", state: ZOOMED, kind: "pan" },
    { name: "Escape is left to the surface", key: "Escape", state: ZOOMED, kind: null },
    { name: "a letter does nothing", key: "z", state: ZOOMED, kind: null },
  ];
  for (const row of rows) {
    test(`${row.name}, and with Ctrl, Cmd or Alt it is the browser's`, () => {
      const getKind = (modifier: Record<string, boolean>) => call<{ kind: string } | null>("getViewerKeyActQ", { key: row.key, ...modifier }, row.state)?.kind ?? null;
      assert.deepEqual([getKind({}), getKind({ ctrlKey: true }), getKind({ metaKey: true }), getKind({ altKey: true })], [row.kind, null, null, null]);
    });
  }

  test("a step in and a step out undo each other", () => {
    const [zoomIn, zoomOut] = ["+", "-"].map((key) => call<{ factor: number }>("getViewerKeyActQ", { key }, ZOOMED).factor);
    assert.ok(zoomIn! > 1 && isNear(zoomIn! * zoomOut!, 1));
  });
});

describe("the viewer's wheel", () => {
  const getFactor = (deltaY: number, deltaMode = 0) => call<number>("getWheelFactorQ", { deltaY, deltaMode }, STAGE.height);

  test("up zooms in, down zooms out by the same share, and a sideways turn changes nothing", () => {
    assert.ok(getFactor(-100) > 1);
    assert.ok(isNear(getFactor(-100) * getFactor(100), 1));
    assert.equal(getFactor(0), 1);
  });

  test("one turn split into small moves zooms as far as the turn at once", () => {
    assert.ok(isNear(Array.from({ length: 25 }, () => getFactor(-4)).reduce((product, factor) => product * factor, 1), getFactor(-100)));
  });

  test("a turn told in lines or pages zooms further than the same number of pixels", () => {
    assert.ok(getFactor(-1, 0) < getFactor(-1, 1) && getFactor(-1, 1) < getFactor(-1, 2));
  });
});

describe("a tap on the picture", () => {
  const first = { x: 40, y: 40, at: 1000 };
  const rows = [
    { name: "near and soon counts as the same place", from: first, to: { x: 46, y: 38, at: 1180 }, expected: true },
    { name: "near but late does not", from: first, to: { x: 40, y: 40, at: 1900 }, expected: false },
    { name: "soon but far does not", from: first, to: { x: 140, y: 40, at: 1100 }, expected: false },
    { name: "with none before does not", from: null, to: first, expected: false },
  ];
  for (const row of rows) test(row.name, () => assert.equal(call("isSameTapQ", row.from, row.to), row.expected));

  const [spot, away] = [{ x: 40, y: 40 }, { x: 90, y: 40 }];
  const presses = [
    { name: "two quick taps on one spot are one double tap, and a third starts anew", isTouch: true, from: spot, expected: [false, true, false] },
    { name: "quick swipes that end on one spot are none", isTouch: true, from: away, expected: [false, false, false] },
    { name: "a mouse's quick clicks are none: the browser tells its double-click", isTouch: false, from: spot, expected: [false, false, false] },
  ];
  for (const row of presses) {
    test(row.name, () => {
      let tap: unknown = null;
      const doubles = [1000, 1120, 1240].map((at) => {
        const lift = call<{ tap: unknown; isDouble: boolean }>("getLiftQ", { isTouch: row.isTouch, down: { ...row.from, at }, tap }, { ...spot, at: at + 40 });
        tap = lift.tap;
        return lift.isDouble;
      });
      assert.deepEqual(doubles, row.expected);
    });
  }
});

test("the level reads in whole percent of natural size", () => {
  assert.deepEqual([1, 0.4166, 5].map((level) => call("getLevelTextQ", level)), ["100%", "42%", "500%"]);
});
