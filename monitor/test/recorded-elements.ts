// The element tree a client screen draws under client-sandbox.ts, recorded instead of rendered, and the
// readers the suites walk it with. Assign recordElement to the sandbox's React.createElement first.
//
// Not a *.test.ts file → outside the `test/*.test.ts` runner glob by design.

export interface RecordedElement {
  type: unknown;
  props: Record<string, unknown>;
}

export function recordElement(type: unknown, props: Record<string, unknown> | null, ...rest: unknown[]): RecordedElement {
  return { type, props: { ...(props ?? {}), children: rest.length > 1 ? rest : rest[0] } };
}

/** What a recorded component element draws, one level down; throws on null and on a host element. */
export function drawComponent(el: RecordedElement | null): RecordedElement {
  if (typeof el?.type !== "function") throw new TypeError(`not a component element: ${String(el?.type)}`);
  return (el.type as (props: Record<string, unknown>) => RecordedElement)(el.props);
}

/** Every element at and under `node`, in document order, appended to `out`. */
export function collectElements(node: unknown, out: RecordedElement[]): RecordedElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (!isElement(node)) return out;
  out.push(node);
  const children = node.props.children;
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) collectElements(child, out);
  return out;
}

function isElement(value: unknown): value is RecordedElement {
  return typeof value === "object" && value !== null && "props" in value && "type" in value;
}

export function getPrintedText(node: RecordedElement): string {
  return collectElements(node, [])
    .flatMap((el) => (Array.isArray(el.props.children) ? el.props.children : [el.props.children]))
    .filter((child) => typeof child === "string" || typeof child === "number")
    .join(" ");
}

/** The inline-pad classes an element carries. */
export function padOf(el: RecordedElement | null | undefined): string[] {
  return String(el?.props.className ?? "").split(/\s+/).filter((word) => /^px-/.test(word));
}

// through JSON: the sandbox builds its values in its own realm, the expectations are built in the suite's
export function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
