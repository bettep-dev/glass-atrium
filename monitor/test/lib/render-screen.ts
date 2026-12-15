// Screen-level render harness for the browser screens. The sandbox harness the
// client tests already use evaluates a screen module but never renders a
// component; this one supplies a recording React plus a depth-bounded expander,
// so an element-tree assertion is possible without a DOM or react-dom.

import vm from "node:vm";
import esbuild from "esbuild";

export interface RenderedNode {
  type: string;
  props: Record<string, unknown>;
  children: Array<RenderedNode | string>;
}

interface ElementNode {
  __element: true;
  type: unknown;
  props: Record<string, unknown>;
}

const FRAGMENT = Symbol("Fragment");

// React.Component for a stubbed render: holds props, expands render(); no error catching — that is real React's
class StubComponent {
  props: Record<string, unknown>;
  constructor(props: Record<string, unknown>) {
    this.props = props;
  }
}
const isClassComponent = (type: unknown): type is new (props: Record<string, unknown>) => { render: () => unknown } =>
  typeof type === "function" && type.prototype instanceof StubComponent;
// a class returning this.props.children returns the stub's children array → a fragment of it, as React draws it
const getClassOutput = (output: unknown): unknown =>
  Array.isArray(output) ? { __element: true, type: FRAGMENT, props: { children: output } } : output;
const MAX_DEPTH = 60;
const IIFE_OPEN = "(() => {";
const IIFE_CLOSE = "})();";

export function createReactStub(): Record<string, unknown> {
  const createElement = (
    type: unknown,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ): ElementNode => ({
    __element: true,
    type,
    props: { ...(props ?? {}), ...(children.length > 0 ? { children } : {}) },
  });

  return {
    createElement,
    Fragment: FRAGMENT,
    Component: StubComponent,
    useState: (initial: unknown) => [
      typeof initial === "function" ? (initial as () => unknown)() : initial,
      () => undefined,
    ],
    useReducer: (_reducer: unknown, initial: unknown) => [initial, () => undefined],
    useEffect: () => undefined,
    useLayoutEffect: () => undefined,
    useMemo: (factory: () => unknown) => factory(),
    useCallback: (fn: unknown) => fn,
    useRef: (initial: unknown) => ({ current: initial }),
    useContext: () => undefined,
    memo: (fn: unknown) => fn,
  };
}

type Effect = () => unknown;
type Deps = unknown[] | undefined;

/** Hook slots keyed by call order, reset per render (resetCursor) — state, refs and effects persist across renders as React keeps them. */
export function createStatefulReact() {
  const base = createReactStub();
  const slots: unknown[] = [];
  let cursor = 0;
  let pending: Effect[] = [];
  const claim = (init: () => unknown): number => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = init();
    return index;
  };

  // createReactStub is typed as a loose record; its createElement is the variadic factory
  const createElement = base.createElement as (type: unknown, props: unknown, ...children: unknown[]) => unknown;
  const react = {
    ...base,
    createElement,
    useState: (initial: unknown) => {
      const index = claim(() => (typeof initial === "function" ? (initial as () => unknown)() : initial));
      const setter = (next: unknown) => {
        slots[index] = typeof next === "function" ? (next as (p: unknown) => unknown)(slots[index]) : next;
      };
      return [slots[index], setter];
    },
    useRef: (initial: unknown) => slots[claim(() => ({ current: initial }))],
    // memoized by deps like React → a stable callback keeps its effect from re-running every render
    useCallback: (fn: unknown, deps: Deps) => {
      const index = claim(() => ({ fn, deps }));
      const memo = slots[index] as { fn: unknown; deps: Deps };
      const changed = !deps || !memo.deps || deps.some((dep, i) => dep !== memo.deps?.[i]);
      if (changed) slots[index] = { fn, deps };
      return (slots[index] as { fn: unknown }).fn;
    },
    useEffect: (effect: Effect, deps: Deps) => {
      const index = claim(() => undefined);
      const prev = slots[index] as Deps;
      const changed = !deps || !prev || deps.some((dep, i) => dep !== prev[i]);
      if (!changed) return;
      slots[index] = deps;
      pending.push(effect);
    },
  };
  const flushEffects = () => {
    const run = pending;
    pending = [];
    for (const effect of run) effect();
  };
  const resetCursor = () => {
    cursor = 0;
  };
  return { react, flushEffects, resetCursor };
}

type EffectCallback = () => void | (() => void);
type RefAttach = (element: ElementNode) => unknown;

export interface EffectReact {
  react: Record<string, unknown>;
  mount: (render: () => unknown, attach: RefAttach) => { tree: unknown; unmount: () => void };
}

/**
 * React stub that commits one render the way React does: host refs attach, then layout effects,
 * then passive effects, each in declaration order. Unmount runs layout cleanups, detaches refs,
 * then passive cleanups — also in declaration order.
 * Nested function components render inside the same commit, parent before child — React runs a child's effects first.
 */
export function createEffectReact(): EffectReact {
  let layout: EffectCallback[] = [];
  let passive: EffectCallback[] = [];
  const react = {
    ...createReactStub(),
    useEffect: (effect: EffectCallback) => { passive.push(effect); },
    useLayoutEffect: (effect: EffectCallback) => { layout.push(effect); },
  };

  function mount(render: () => unknown, attach: RefAttach) {
    layout = [];
    passive = [];
    const tree = getExpanded(render());
    const refs = putRefs(tree, attach, []);
    const layoutCleanups = layout.map((effect) => effect());
    const passiveCleanups = passive.map((effect) => effect());
    const unmount = () => {
      runCleanups(layoutCleanups);
      for (const ref of refs) ref.current = null;
      runCleanups(passiveCleanups);
    };
    return { tree, unmount };
  }

  return { react, mount };
}

// function-component elements → their output, host elements kept as elements so their refs still attach
function getExpanded(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(getExpanded);
  if (!isElement(node)) return node;
  if (typeof node.type === "function") return getExpanded((node.type as (p: unknown) => unknown)(node.props));
  return { ...node, props: { ...node.props, children: getExpanded(node.props.children) } };
}

function putRefs(node: unknown, attach: RefAttach, refs: Array<{ current: unknown }>): Array<{ current: unknown }> {
  if (Array.isArray(node)) {
    for (const child of node) putRefs(child, attach, refs);
    return refs;
  }
  if (!isElement(node)) return refs;

  const ref = node.props.ref as { current: unknown } | undefined;
  if (ref && typeof ref === "object") {
    ref.current = attach(node);
    refs.push(ref);
  }
  return putRefs(node.props.children, attach, refs);
}

function runCleanups(cleanups: Array<void | (() => void)>): void {
  for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
}

export interface FakeDocument {
  activeElement: unknown;
  body: { style: { overflow: string } };
  addEventListener: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener: (type: string, listener: (event: unknown) => void) => void;
  dispatch: (type: string, event: Record<string, unknown>) => void;
  getElementById: (id: string) => unknown;
  elements: Map<string, unknown>;
  querySelector: (selector: string) => unknown;
  attached: Array<{ props: Record<string, unknown> }>;
  reset: () => void;
}

// Just enough `document` for focus, listener and scroll-lock effects; reset() between tests.
export function createFakeDocument(): FakeDocument {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const doc: FakeDocument = {
    activeElement: null,
    body: { style: { overflow: "auto" } },
    addEventListener: (type, listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    },
    removeEventListener: (type, listener) => { listeners.get(type)?.delete(listener); },
    dispatch: (type, event) => {
      for (const listener of Array.from(listeners.get(type) ?? [])) listener({ preventDefault: () => undefined, ...event });
    },
    getElementById: (id) => doc.elements.get(id) ?? null,
    elements: new Map(),
    // attribute-presence selectors (`[name]`) only, over `attached` in attach order
    querySelector: (selector) => {
      const name = /^\[([\w-]+)\]$/.exec(selector)?.[1];
      const node = name ? doc.attached.find((candidate) => candidate.props[name] != null) : undefined;
      return node ? { getAttribute: (attr: string) => (node.props[attr] == null ? null : String(node.props[attr])) } : null;
    },
    attached: [],
    reset: () => {
      listeners.clear();
      doc.elements.clear();
      doc.attached.length = 0;
      doc.activeElement = doc.body;
      doc.body.style.overflow = "auto";
    },
  };
  return doc;
}

// Evaluates the shipped screen module in a sandbox and returns its top-level
// bindings (functions and consts), the same shape the existing client tests read.
// neighbours: files beside the screen that it imports (not ui.js or a data file) and the test wants real — each
// runs first in the same context, so the screen's import of it reads the neighbour's own names (runNeighbours).
export async function loadScreenModule(
  src: string,
  globals: Record<string, unknown> = {},
  neighbours: string[] = [],
): Promise<Record<string, unknown>> {
  const built = await esbuild.build({
    entryPoints: [src],
    bundle: false,
    write: false,
    loader: { ".jsx": "jsx" },
    jsx: "transform",
    format: "iife",
    target: "es2020",
  });

  const context: Record<string, unknown> = {
    React: createReactStub(),
    console,
    crypto: globalThis.crypto,
    fetch: async () => {
      throw new Error("fetch is not available in the render harness");
    },
    ...globals,
  };
  context.window = context.window ?? context;
  context.globalThis = context;
  // A screen written as an ES module names its neighbours by path. The sandbox has no module
  // loader, so esbuild's iife output asks require() for each one → answer with the window global
  // that file publishes, which is where a test already puts its stubs.
  context.require = context.require ?? ((specifier: string) => getImported(specifier, context.window as Record<string, unknown>));
  vm.createContext(context);
  await runNeighbours(context, context.window as Record<string, unknown>, neighbours);
  // esbuild emits `"use strict";\n(() => { … })();` — unwrap by locating the
  // wrapper itself, so the module's top-level declarations land on the context
  // (a line-anchored regex misses the leading directive and cuts only the tail).
  vm.runInContext(unwrapIife(built.outputFiles[0].text), context);
  return context;
}

// Expands function components depth-first into a plain tree. A component that
// throws is surfaced as a node, never swallowed.
export function renderScreen(node: unknown, depth = 0): RenderedNode | string | null {
  if (node === null || node === undefined || node === false || node === true) {
    return null;
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (depth > MAX_DEPTH) {
    throw new Error(`render depth exceeded ${MAX_DEPTH} — component cycle?`);
  }
  if (!isElement(node)) {
    return null;
  }

  const { type, props } = node;
  const rawChildren = Array.isArray(props.children)
    ? props.children
    : props.children === undefined
      ? []
      : [props.children];

  if (typeof type === "function") {
    const rendered = isClassComponent(type) ? getClassOutput(new type(props).render()) : (type as (p: unknown) => unknown)(props);
    const child = renderScreen(rendered, depth + 1);
    const name = (type as { name?: string }).name || "Anonymous";
    return { type: name, props, children: child === null ? [] : [child] };
  }

  const children = flatten(rawChildren)
    .map((child) => renderScreen(child, depth + 1))
    .filter((child): child is RenderedNode | string => child !== null);

  return {
    type: type === FRAGMENT ? "Fragment" : String(type),
    props,
    children,
  };
}

const getKebabCase = (name: string): string => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

// React's unitless style properties (react-dom isUnitlessNumber, the subset a screen can set) → every other number takes px
const UNITLESS_STYLES = new Set([
  "animationIterationCount", "aspectRatio", "columnCount", "columns", "flex", "flexGrow", "flexShrink", "flexOrder", "fontWeight",
  "gridColumn", "gridColumnEnd", "gridColumnStart", "gridRow", "gridRowEnd", "gridRowStart", "lineClamp", "lineHeight", "opacity",
  "order", "orphans", "scale", "tabSize", "widows", "zIndex", "zoom", "fillOpacity", "floodOpacity", "stopOpacity", "strokeDasharray",
  "strokeDashoffset", "strokeMiterlimit", "strokeOpacity", "strokeWidth", "WebkitLineClamp",
]);
const getStyleValue = (prop: string, value: unknown): string =>
  typeof value === "number" && value !== 0 && !UNITLESS_STYLES.has(prop) ? `${value}px` : String(value);

/**
 * Host-element tree → HTML, so a browser suite lays out the shipped markup, not a hand copy of it.
 * Component wrappers unwrap to their output; handlers, refs and false/null props drop; style objects and stroke props kebab-case,
 * and a numeric style value takes px as react-dom writes it.
 */
export function getHtml(node: RenderedNode | string): string {
  if (typeof node === "string") return node.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  if (!/^[a-z]/.test(node.type)) return node.children.map(getHtml).join("");
  const attrs = Object.entries(node.props)
    .filter(([key, value]) => key !== "children" && key !== "ref" && value != null && value !== false && typeof value !== "function")
    .map(([key, value]) => {
      const name = key === "className" ? "class" : key.startsWith("stroke") ? getKebabCase(key) : key;
      const text =
        key === "style"
          ? Object.entries(value as Record<string, unknown>).map(([prop, v]) => `${getKebabCase(prop)}: ${getStyleValue(prop, v)}`).join("; ")
          : String(value);
      return ` ${name}="${text.replace(/"/g, "&quot;")}"`;
    })
    .join("");
  return `<${node.type}${attrs}>${node.children.map(getHtml).join("")}</${node.type}>`;
}

export function findNodes(
  node: RenderedNode | string | null,
  predicate: (candidate: RenderedNode) => boolean,
): RenderedNode[] {
  if (node === null || typeof node === "string") {
    return [];
  }
  const self = predicate(node) ? [node] : [];
  return node.children.reduce<RenderedNode[]>(
    (acc, child) => acc.concat(findNodes(child, predicate)),
    self,
  );
}

export function collectText(node: RenderedNode | string | null): string {
  if (node === null) {
    return "";
  }
  if (typeof node === "string") {
    return node;
  }
  return node.children.map(collectText).join(" ");
}

// import path → the window global the imported file publishes: ui.js → window.UI,
// data/health-model.js → window.HealthModel, every other file → window itself (it assigns its names there).
// The same answer as loadScreenModule's require, carried in the script itself: a vm context a test builds by
// hand needs no wiring of its own to load a source that imports a neighbour.
// The health model is read name by name when the screen uses it, not when the screen loads: a hand-built context may
// run the model after the screen, or never, when the test calls nothing that reads it.
const IMPORT_ANSWER = [
  "var require = globalThis.require ?? ((specifier) =>",
  "  /(^|\\/)ui\\.js$/.test(specifier) ? window.UI",
  "  : /(^|\\/)data\\/health-model\\.js$/.test(specifier) ? new Proxy({}, { get: (_target, name) => window.HealthModel?.[name] })",
  "  : window);",
  "",
].join("\n");

/**
 * One client source as a plain vm script — written as an ES module or as a plain script.
 * An import becomes a require() answered with the window global that file publishes; an export is dropped;
 * every top-level declaration stays, used or not, and lands on the vm context.
 * @param srcPath - absolute path of a file under public/src
 */
export async function transformClientScript(srcPath: string): Promise<string> {
  const built = await esbuild.build({
    entryPoints: [srcPath],
    bundle: false,
    write: false,
    loader: { ".jsx": "jsx" },
    jsx: "transform",
    jsxFactory: "React.createElement",
    jsxFragment: "React.Fragment",
    target: "es2022",
    format: "iife",
    treeShaking: false,
  });
  const output = built.outputFiles[0];
  if (output === undefined) {
    throw new Error(`esbuild produced no output for ${srcPath}`);
  }

  return IMPORT_ANSWER + unwrapIife(output.text);
}

/**
 * Runs one shipped data file (public/src/data) in a vm of its own and returns the window it put its names on.
 * For a test that stubs part of a data file and takes the rest as shipped.
 * @param srcPath - absolute path of a file under public/src/data
 */
export async function loadDataGlobals(srcPath: string): Promise<Record<string, unknown>> {
  const window: Record<string, unknown> = {};
  const context: Record<string, unknown> = { window };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(await transformClientScript(srcPath), context);

  return window;
}

/**
 * Runs each neighbour file in the context, then puts every name it exports on `win`, where a screen's import of
 * that file is answered. A neighbour exports its names as declared (`export { A }`, never `export { A as B }`).
 * @param context - the vm context the screen will run in
 * @param win - the object the context answers non-ui imports with (its window)
 * @param neighbours - absolute paths of files under public/src
 */
export async function runNeighbours(context: Record<string, unknown>, win: Record<string, unknown>, neighbours: string[]): Promise<void> {
  for (const neighbour of neighbours) {
    vm.runInContext(await transformClientScript(neighbour), context);
    for (const name of await getExportNames(neighbour)) {
      win[name] = vm.runInContext(name, context);
    }
  }
}

async function getExportNames(srcPath: string): Promise<string[]> {
  const built = await esbuild.build({
    entryPoints: [srcPath],
    bundle: false,
    write: false,
    metafile: true,
    loader: { ".jsx": "jsx" },
    jsx: "transform",
    format: "esm",
    outdir: "neighbour-exports",
  });
  const [output] = Object.values(built.metafile.outputs);
  if (output === undefined || output.exports.length === 0) {
    throw new Error(`${srcPath} exports nothing — it is no neighbour to import from`);
  }

  return output.exports;
}

function getImported(specifier: string, win: Record<string, unknown>): unknown {
  const imported = /(^|\/)ui\.js$/.test(specifier)
    ? win.UI
    : /(^|\/)data\/health-model\.js$/.test(specifier)
      ? win.HealthModel
      : win;
  if (imported === undefined || imported === null) {
    throw new Error(`"${specifier}" is imported, but the test put no window global in place for it`);
  }

  return imported;
}

function unwrapIife(text: string): string {
  const open = text.indexOf(IIFE_OPEN);
  const close = text.lastIndexOf(IIFE_CLOSE);
  if (open === -1 || close === -1 || close <= open) {
    throw new Error("esbuild iife wrapper not found — cannot expose top-level bindings");
  }

  return text.slice(open + IIFE_OPEN.length, close);
}

function flatten(values: unknown[]): unknown[] {
  return values.reduce<unknown[]>(
    (acc, value) => acc.concat(Array.isArray(value) ? flatten(value) : [value]),
    [],
  );
}

function isElement(value: unknown): value is ElementNode {
  return value !== null && typeof value === "object" && "__element" in value;
}
