// DetailSurface and the ConfirmDialog drawn on it: naming, chrome, focus, dismissal and scroll lock.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { collectText, createEffectReact, createFakeDocument, createReactStub, findNodes, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_SRC = resolve(__dirname, "../public/src/ui.jsx");

type Component = (props: Record<string, unknown>) => unknown;
type CreateElement = (type: unknown, props: unknown, ...children: unknown[]) => unknown;

const ui = await loadScreenModule(UI_SRC);
const h = (ui.React as { createElement: CreateElement }).createElement;

function renderSurface(props: Record<string, unknown>): RenderedNode {
  const tree = renderScreen(h(ui.DetailSurface as Component, { open: true, onClose: () => undefined, ...props }, "body"));
  assert.ok(tree && typeof tree !== "string", "DetailSurface rendered");
  return tree;
}

function getDialog(tree: RenderedNode): RenderedNode {
  const dialogs = findNodes(tree, (n: RenderedNode) => n.props.role === "dialog");
  assert.equal(dialogs.length, 1, "one dialog node");
  return dialogs[0];
}

// Resolves the name the way assistive tech does: aria-labelledby ids (each must resolve once) win over aria-label.
function getAccessibleName(tree: RenderedNode): string | undefined {
  const dialog = getDialog(tree);
  const labelledBy = dialog.props["aria-labelledby"];
  if (typeof labelledBy !== "string") return dialog.props["aria-label"] as string | undefined;
  return labelledBy
    .split(/\s+/)
    .map((id) => {
      const targets = findNodes(tree, (n: RenderedNode) => n.props.id === id);
      assert.equal(targets.length, 1, `aria-labelledby id "${id}" resolves to exactly one rendered node`);
      return collectText(targets[0]).replace(/\s+/g, " ").trim();
    })
    .join(" ");
}

const elementTitle = () => h("span", null, "Agent ", h("b", null, "alpha"));

describe("DetailSurface accessible name", () => {
  const rows = [
    { name: "string title on a drawer", props: { title: "Session cost" }, expected: "Session cost" },
    { name: "string title on a bare fullscreen surface", props: { title: "Doc viewer", bare: true, variant: "fullscreen" }, expected: "Doc viewer" },
    { name: "string title on a confirm dialog", props: { title: "Delete agent?", variant: "confirm" }, expected: "Delete agent?" },
    { name: "element title on a drawer", props: { title: elementTitle() }, expected: "Agent alpha" },
    { name: "element title on a bare surface", props: { title: elementTitle(), bare: true, variant: "fullscreen" }, expected: "Agent alpha" },
    { name: "caller-supplied labelledBy", props: { title: "Node", labelledBy: "ar-node-detail-title" }, expected: "Node" },
  ];

  for (const row of rows) {
    test(`${row.name}: the dialog is named by the title text, never by a non-string aria-label`, () => {
      const tree = renderSurface(row.props);
      const label = getDialog(tree).props["aria-label"];

      assert.ok(label === undefined || typeof label === "string", `aria-label is a string or absent, got ${typeof label}`);
      assert.equal(getAccessibleName(tree), row.expected);
    });
  }

  test("a string title keeps aria-label and adds no labelledby indirection", () => {
    const dialog = getDialog(renderSurface({ title: "Session cost" }));

    assert.equal(dialog.props["aria-label"], "Session cost");
    assert.equal(dialog.props["aria-labelledby"], undefined);
  });

  test("two element-titled surfaces point their labelledby at distinct ids", () => {
    const first = getDialog(renderSurface({ title: elementTitle() })).props["aria-labelledby"];
    const second = getDialog(renderSurface({ title: elementTitle() })).props["aria-labelledby"];

    assert.equal(typeof first, "string");
    assert.notEqual(first, second);
  });
});

describe("DetailSurface chrome", () => {
  const classesOf = (node: RenderedNode): string[] => String(node.props.className ?? "").split(/\s+/);
  const getButton = (tree: RenderedNode, label: string): RenderedNode => {
    const [button] = findNodes(tree, (n: RenderedNode) => n.type === "button" && n.props["aria-label"] === label);
    assert.ok(button, `a "${label}" button`);
    return button;
  };

  test("the close button is the square icon-only control, its tooltip its name, as every other icon-only close", () => {
    const close = getButton(renderSurface({ title: "Session cost" }), "Close details");

    for (const name of ["btn", "ghost", "sm", "icon"]) assert.ok(classesOf(close).includes(name), `close lacks .${name}: ${close.props.className}`);
    assert.equal(close.props.title, close.props["aria-label"]);
  });

  test("record nav draws Previous / Next as glyph buttons, each named and titled with its words", () => {
    const tree = renderSurface({ title: "Run", nav: { hasPrev: true, hasNext: false, onPrev: () => undefined, onNext: () => undefined } });
    const rows = [{ label: "Previous record", glyph: "chevron-up", isDisabled: false }, { label: "Next record", glyph: "chevron-down", isDisabled: true }];

    for (const row of rows) {
      const button = getButton(tree, row.label);
      assert.equal(collectText(button).trim(), "", `${row.label} draws no word`);
      assert.deepEqual([button.props["aria-label"], button.props.title, button.props.type], [row.label, row.label, "button"]);
      assert.deepEqual(classesOf(button), ["btn", "ghost", "icon"]);
      assert.deepEqual(findNodes(button, (n) => n.type === "Icon").map((n) => [n.props.name, n.props.size]), [[row.glyph, 16]]);
      assert.equal(Boolean(button.props.disabled), row.isDisabled, `${row.label} is unavailable only at its end`);
    }
  });

  // design.md §5.3: a definition opens from a focusable ⓘ → a surface's own terms ride an ⓘ in its head
  describe("the info button", () => {
    const NOTE = "what each figure counts";
    const getHeadButtons = (tree: RenderedNode): RenderedNode[] => {
      const [head] = findNodes(tree, (n: RenderedNode) => n.props.className === "detail-head");
      assert.ok(head, "the surface draws its head");
      return findNodes(head, (n: RenderedNode) => n.type === "button");
    };
    const getLabels = (buttons: RenderedNode[]): unknown[] => buttons.map((button) => button.props["aria-label"]);

    const rows = [
      { name: "a string title", props: { title: "Session cost" }, title: "Session cost" },
      { name: "an element title", props: { title: elementTitle() }, title: "Agent alpha" },
    ];
    for (const row of rows) {
      test(`${row.name}: the ⓘ sits before Close, the card's icon-only control, named by the shared label and described by the title`, () => {
        const tree = renderSurface({ ...row.props, info: NOTE });
        const buttons = getHeadButtons(tree);
        assert.deepEqual(getLabels(buttons), ["How this is counted", "Close details"]);

        const [info] = buttons;
        assert.deepEqual(classesOf(info), ["btn", "ghost", "sm", "icon"]);
        assert.deepEqual(
          [info.props.type, info.props["aria-haspopup"], info.props["aria-expanded"], info.props.title],
          ["button", "dialog", false, "How this is counted"],
        );
        assert.deepEqual(findNodes(info, (n) => n.type === "Icon").map((n) => [n.props.name, n.props.size]), [["info", 16]]);

        const describedBy = info.props["aria-describedby"];
        assert.equal(typeof describedBy, "string", "the ⓘ points at the surface's title");
        const titles = findNodes(tree, (n: RenderedNode) => n.props.id === describedBy);
        assert.deepEqual(titles.map((n) => collectText(n).replace(/\s+/g, " ").trim()), [row.title]);
        assert.equal(getAccessibleName(tree), row.title, "the dialog keeps its own name");
        assert.doesNotMatch(collectText(tree), new RegExp(NOTE), "closed: the note is not on the surface");
      });
    }

    test("a caller's label names the ⓘ in place of the shared one", () => {
      const [info] = getHeadButtons(renderSurface({ title: "Session cost", info: NOTE, infoLabel: "About this agent" }));

      assert.equal(info.props["aria-label"], "About this agent");
    });

    test("a surface given no note draws Close alone, and its string title takes no id", () => {
      const tree = renderSurface({ title: "Session cost" });
      const [title] = findNodes(tree, (n: RenderedNode) => n.props.className === "detail-title");

      assert.deepEqual(getLabels(getHeadButtons(tree)), ["Close details"]);
      assert.equal(title?.props.id, undefined);
    });

    test("a bare surface draws no head, so no ⓘ", () => {
      const tree = renderSurface({ title: "Doc viewer", bare: true, variant: "fullscreen", info: NOTE });

      assert.deepEqual(findNodes(tree, (n: RenderedNode) => n.type === "button"), []);
    });

    test("opened, the ⓘ stacks a drawer over the surface, titled by the label and holding the note", async () => {
      // the ⓘ's open flag is the only boolean state under a surface → the stub seats it open
      const react = { ...createReactStub(), useState: (initial: unknown) => [initial === false ? true : initial, () => undefined] };
      const opened = await loadScreenModule(UI_SRC, { React: react });
      const createElement = (opened.React as { createElement: CreateElement }).createElement;
      const tree = renderScreen(createElement(opened.DetailSurface as Component, { open: true, onClose: () => undefined, title: "Session cost", info: NOTE }, "body"));
      assert.ok(tree && typeof tree !== "string", "DetailSurface rendered");
      const dialogs = findNodes(tree, (n: RenderedNode) => n.props.role === "dialog");

      assert.deepEqual(dialogs.map((dialog) => dialog.props["aria-label"]), ["Session cost", "How this is counted"]);
      assert.equal(getHeadButtons(tree)[0].props["aria-expanded"], true);
      assert.match(collectText(dialogs[1]), new RegExp(NOTE));
      assert.deepEqual(getLabels(findNodes(dialogs[1], (n: RenderedNode) => n.type === "button")), ["Close details"], "the note's own drawer carries no ⓘ");
    });
  });
});

interface FakeNode {
  name: string;
  tagName: string;
  inert: boolean;
  parentElement: FakeNode | null;
  children: FakeNode[];
}

function createNode(name: string, children: FakeNode[] = [], inert = false): FakeNode {
  const node: FakeNode = { name, tagName: name.toUpperCase(), inert, parentElement: null, children };
  for (const child of children) child.parentElement = node;
  return node;
}

describe("DetailSurface focus containment", () => {
  type TrapArgs = { focusables: unknown[]; active: unknown; panel: unknown; shiftKey: boolean };
  const getTrapFocusTarget = ui.getTrapFocusTarget as (args: TrapArgs) => unknown;

  const first = { name: "close" };
  const middle = { name: "link" };
  const last = { name: "summary" };
  const outside = { name: "trigger" };
  const focusables = [first, middle, last];
  const panel = { name: "panel", contains: (node: unknown) => node === panel || focusables.includes(node as typeof first) };

  const rows = [
    { name: "Tab with nothing focused enters at the first control", args: { focusables, active: null, shiftKey: false }, expected: first },
    { name: "Tab in an empty panel keeps focus on the panel", args: { focusables: [], active: panel, shiftKey: false }, expected: panel },
    { name: "Tab from outside the panel pulls focus to the first control", args: { focusables, active: outside, shiftKey: false }, expected: first },
    { name: "Shift+Tab from outside the panel pulls focus to the last control", args: { focusables, active: outside, shiftKey: true }, expected: last },
    { name: "Tab from the focused panel enters at the first control", args: { focusables, active: panel, shiftKey: false }, expected: first },
    { name: "Tab from the last control wraps to the first", args: { focusables, active: last, shiftKey: false }, expected: first },
    { name: "Shift+Tab from the first control wraps to the last", args: { focusables, active: first, shiftKey: true }, expected: last },
    { name: "Tab between inner controls stays native", args: { focusables, active: middle, shiftKey: false }, expected: null },
  ];

  for (const row of rows) {
    test(`${row.name}`, () => {
      assert.equal(getTrapFocusTarget({ ...row.args, panel }), row.expected);
    });
  }

  describe("stacked surfaces: only the topmost one traps the keyboard", () => {
    const setSurfaceOpen = ui.setSurfaceOpen as (entry: object, isOpen: boolean) => void;
    const getTopSurface = ui.getTopSurface as () => unknown;
    const outer = { name: "drawer" };
    const inner = { name: "confirm" };
    const rows = [
      { name: "a surface opened over another owns the trap", steps: [[outer, true], [inner, true]], expected: inner },
      { name: "closing the inner surface hands the trap back to the outer one", steps: [[outer, true], [inner, true], [inner, false]], expected: outer },
      { name: "closing the outer surface first leaves the inner one on top", steps: [[outer, true], [inner, true], [outer, false]], expected: inner },
      { name: "a re-mount of the same surface never stacks it twice", steps: [[outer, true], [outer, true], [outer, false]], expected: null },
    ] as const;

    for (const row of rows) {
      test(row.name, () => {
        for (const [entry, isOpen] of row.steps) setSurfaceOpen(entry, isOpen);
        const top = getTopSurface();
        setSurfaceOpen(outer, false);
        setSurfaceOpen(inner, false);

        assert.equal(top, row.expected);
      });
    }
  });

  test("the panel is focusable by script so an empty surface can still hold focus", () => {
    const dialog = getDialog(renderSurface({ title: "Doc viewer", bare: true, variant: "fullscreen" }));

    assert.equal(dialog.props.tabIndex, -1);
  });
});

describe("DetailSurface inert background", () => {
  const getInertTargets = ui.getInertTargets as (overlay: FakeNode) => FakeNode[];

  function buildPage() {
    const overlay = createNode("overlay");
    const list = createNode("list");
    const screen = createNode("screen", [list, overlay]);
    const nav = createNode("nav");
    const main = createNode("main", [nav, screen]);
    const sidebar = createNode("sidebar");
    const toast = createNode("toast", [], true);
    const body = createNode("body", [sidebar, main, toast]);
    const head = createNode("head");
    createNode("html", [head, body]);
    return { overlay, ancestors: [screen, main, body], background: [list, nav, sidebar], toast, head };
  }

  test("every sibling along the overlay's ancestor path up to body is marked, never an ancestor", () => {
    const page = buildPage();
    const names = Array.from(getInertTargets(page.overlay), (node) => node.name);

    assert.deepEqual(names.sort(), page.background.map((node) => node.name).sort());
    for (const ancestor of page.ancestors) assert.ok(!names.includes(ancestor.name), `${ancestor.name} stays live`);
  });

  test("a node already inert is left out so closing the surface does not revive it", () => {
    const page = buildPage();
    const targets = getInertTargets(page.overlay);

    assert.ok(!targets.includes(page.toast));
    assert.ok(!targets.includes(page.head), "the walk stops at body");
  });
});

describe("DetailSurface inert background across stacked surfaces", async () => {
  const effects = createEffectReact();
  const doc = createFakeDocument();
  const live = await loadScreenModule(UI_SRC, { React: effects.react, document: doc });

  function buildStack() {
    const overlays = [createNode("drawer-overlay"), createNode("confirm-overlay")];
    const list = createNode("list");
    const sidebar = createNode("sidebar");
    createNode("body", [sidebar, createNode("main", [list, ...overlays])]);
    const mount = (overlay: FakeNode) => {
      const panel = { name: "panel", querySelectorAll: () => [], contains: (node: unknown) => node === panel, focus: () => { doc.activeElement = panel; } };
      return effects.mount(
        () => (live.DetailSurface as Component)({ open: true, onClose: () => undefined, title: "Session cost", children: "body" }),
        (element) => (element.props.role === "dialog" ? panel : overlay),
      );
    };
    return { overlays, background: [list, sidebar], mount };
  }

  const rows = [
    { name: "the drawer closed while the confirm over it stays open", releaseOrder: [0, 1] },
    { name: "the confirm closed before the drawer under it", releaseOrder: [1, 0] },
  ];

  for (const row of rows) {
    test(`${row.name}: the shared background stays inert until the last modal surface closes`, () => {
      doc.reset();
      const stack = buildStack();
      const surfaces = stack.overlays.map((overlay) => stack.mount(overlay));
      const [firstIndex, secondIndex] = row.releaseOrder;
      surfaces[firstIndex].unmount();
      const afterFirstRelease = stack.background.map((node) => node.inert);
      surfaces[secondIndex].unmount();

      assert.deepEqual(
        { afterFirstRelease, afterRelease: stack.background.map((node) => node.inert) },
        { afterFirstRelease: [true, true], afterRelease: [false, false] },
      );
    });
  }
});

describe("DetailSurface dismissal", async () => {
  const effects = createEffectReact();
  const doc = createFakeDocument();
  const live = await loadScreenModule(UI_SRC, { React: effects.react, document: doc });

  function mountSurface(onClose: () => void, controls: unknown[] = [], props: Record<string, unknown> = {}) {
    const trigger = { name: "trigger", focus: () => undefined as void };
    const list = createNode("list");
    const overlay = createNode("overlay");
    const sidebar = createNode("sidebar");
    createNode("body", [sidebar, createNode("main", [list, overlay])]);
    const panel = {
      name: "panel",
      querySelectorAll: () => controls,
      contains: (node: unknown) => node === panel || controls.includes(node),
      focus: () => { doc.activeElement = panel; },
    };
    doc.reset();
    doc.activeElement = trigger;
    const mounted = effects.mount(
      () => (live.DetailSurface as Component)({ open: true, onClose, title: "Session cost", children: "body", ...props }),
      (element) => (element.props.role === "dialog" ? panel : overlay),
    );
    return { ...mounted, trigger, background: [list, sidebar] };
  }

  test("opening focuses the panel itself, never its first control, so Tab enters at that control", () => {
    const close = { name: "close", focus: () => { doc.activeElement = close; } };
    const surface = mountSurface(() => undefined, [close]);
    const focused = doc.activeElement;
    surface.unmount();

    assert.equal((focused as { name?: string } | null)?.name, "panel");
  });

  test("Esc on the topmost surface closes it", () => {
    let closes = 0;
    const surface = mountSurface(() => { closes += 1; });

    doc.dispatch("keydown", { key: "Escape", shiftKey: false });
    surface.unmount();

    assert.equal(closes, 1);
  });

  // the owner's act is running → the surface that will tell its answer stays, and its one drawn way out says so
  const owners = [
    { name: "a busy owner's surface stays open whichever way it is dismissed, its close button marked unavailable and still focusable", isBusy: true, expected: { mark: "true", isNativelyOff: false, closedBy: [] } },
    { name: "an idle owner's surface closes whichever way it is dismissed, its close button live", isBusy: false, expected: { mark: undefined, isNativelyOff: false, closedBy: ["close button", "backdrop", "Esc"] } },
  ];
  for (const row of owners) {
    test(row.name, () => {
      const closedBy: string[] = [];
      let way = "";
      const surface = mountSurface(() => { closedBy.push(way); }, [], { isBusy: row.isBusy });
      const tree = renderScreen(surface.tree) as RenderedNode;
      const [close] = findNodes(tree, (n) => n.props["aria-label"] === "Close details");
      const [scrim] = findNodes(tree, (n) => String(n.props.className).startsWith("detail-overlay"));
      const pressAt = { target: scrim, currentTarget: scrim };

      way = "close button";
      (close.props.onClick as () => void)();
      way = "backdrop";
      for (const phase of ["onMouseDown", "onMouseUp", "onClick"]) (scrim.props[phase] as (e: unknown) => void)(pressAt);
      way = "Esc";
      doc.dispatch("keydown", { key: "Escape", shiftKey: false });
      surface.unmount();

      assert.deepEqual({ mark: close.props["aria-disabled"], isNativelyOff: Boolean(close.props.disabled), closedBy }, row.expected);
    });
  }

  test("closing returns focus to the trigger only once the background is live and scroll is restored", () => {
    const surface = mountSurface(() => undefined);
    const refocus: Array<{ isBackgroundLive: boolean; overflow: string }> = [];
    surface.trigger.focus = () => {
      refocus.push({ isBackgroundLive: surface.background.every((node) => !node.inert), overflow: doc.body.style.overflow });
    };

    assert.equal(doc.body.style.overflow, "hidden", "scroll locked while open");
    doc.activeElement = doc.body;
    surface.unmount();

    assert.deepEqual(refocus, [{ isBackgroundLive: true, overflow: "auto" }]);
  });
});

describe("ConfirmDialog", async () => {
  const effects = createEffectReact();
  const doc = createFakeDocument();
  const live = await loadScreenModule(UI_SRC, { React: effects.react, document: doc });

  const rows = [
    { name: "an act at rest", props: {}, commit: { word: "Turn off", busy: undefined, isPrimary: true, isRedOutlined: false } },
    { name: "a destructive act at rest", props: { isDestructive: true }, commit: { word: "Turn off", busy: undefined, isPrimary: false, isRedOutlined: true } },
    { name: "a destructive act under way", props: { isDestructive: true, isBusy: true }, commit: { word: "Turning off…", busy: true, isPrimary: false, isRedOutlined: true } },
  ];
  for (const row of rows) {
    test(`${row.name}: the commit comes last and says its state, every way back works, a press outside is none`, () => {
      const calls: string[] = [];
      let way = "";
      const node = { name: "node", querySelectorAll: () => [], contains: () => true, focus: () => undefined };
      doc.reset();
      const mounted = effects.mount(
        () => (live.ConfirmDialog as Component)({
          title: "Turn off remote access?",
          commit: { label: "Turn off", busy: "Turning off…" },
          onCommit: () => calls.push("commit"),
          onCancel: () => calls.push(way),
          children: "body",
          ...row.props,
        }),
        () => node,
      );
      const tree = renderScreen(mounted.tree) as RenderedNode;
      const buttons = findNodes(tree, (n) => n.type === "button");
      const [close, cancel, commit] = buttons;
      const [scrim] = findNodes(tree, (n) => String(n.props.className).startsWith("detail-overlay"));

      way = "close button";
      (close.props.onClick as () => void)();
      way = "Cancel";
      (cancel.props.onClick as () => void)();
      way = "backdrop";
      for (const phase of ["onMouseDown", "onMouseUp", "onClick"]) (scrim.props[phase] as (e: unknown) => void)({ target: scrim, currentTarget: scrim });
      way = "Esc";
      doc.dispatch("keydown", { key: "Escape", shiftKey: false });
      (commit.props.onClick as () => void)();
      mounted.unmount();

      assert.deepEqual(buttons.map((button) => collectText(button).trim()), ["", "Cancel", row.commit.word]);
      assert.deepEqual(calls, ["close button", "Cancel", "Esc", "commit"]);
      assert.deepEqual(
        {
          word: collectText(commit).trim(),
          busy: commit.props["aria-busy"],
          isPrimary: String(commit.props.className).split(/\s+/).includes("primary"),
          isRedOutlined: /--crit/.test(JSON.stringify(commit.props.style ?? {})),
        },
        row.commit,
      );
    });
  }
});

describe("DetailSurface scroll lock", async () => {
  const effects = createEffectReact();
  const doc = createFakeDocument();
  const live = await loadScreenModule(UI_SRC, { React: effects.react, document: doc });

  function mountSurface(isOpen: boolean) {
    const panel = { name: "panel", querySelectorAll: () => [], contains: (node: unknown) => node === panel, focus: () => { doc.activeElement = panel; } };
    const overlay = { name: "overlay", tagName: "DIV", parentElement: null };
    return effects.mount(
      () => (live.DetailSurface as Component)({ open: isOpen, onClose: () => undefined, title: "Relay history", children: "body" }),
      (element) => (element.props.role === "dialog" ? panel : overlay),
    );
  }

  const rows = [
    { name: "a drawer closed before the confirm opened over it", opens: [true, true], releaseOrder: [0, 1], whileMounted: "hidden", afterFirstRelease: "hidden" },
    { name: "the confirm closed before the drawer under it", opens: [true, true], releaseOrder: [1, 0], whileMounted: "hidden", afterFirstRelease: "hidden" },
    { name: "two surfaces mounted closed, as a page at rest holds them", opens: [false, false], releaseOrder: [0, 1], whileMounted: "auto", afterFirstRelease: "auto" },
  ];

  for (const row of rows) {
    test(`${row.name}: the body locks only while a surface is open and scrolls again once every surface is gone`, () => {
      doc.reset();
      const surfaces = row.opens.map(mountSurface);
      const whileMounted = doc.body.style.overflow;
      const [firstIndex, secondIndex] = row.releaseOrder;
      surfaces[firstIndex].unmount();
      const afterFirstRelease = doc.body.style.overflow;
      surfaces[secondIndex].unmount();

      assert.deepEqual(
        { whileMounted, afterFirstRelease, afterRelease: doc.body.style.overflow },
        { whileMounted: row.whileMounted, afterFirstRelease: row.afterFirstRelease, afterRelease: "auto" },
      );
    });
  }
});
