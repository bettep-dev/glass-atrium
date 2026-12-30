// Screen-level view state in the address: a hash with a query renders the filtered, sorted and paged view,
// a pick on the screen rewrites the hash in place, and Back / Forward / a hand edit move the screen.
// ui.jsx and the screen share one window, as they do on the page; the reads never land, so every
// region keeps its loading face and the element tree keeps one shape across renders.
//
// Runner: npx tsx --test test/screens.view-state.client.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createStatefulReact, findNodes, loadScreenModule, renderScreen, type RenderedNode } from "./lib/render-screen.js";
import { createHashWindow, type HashWindow } from "./lib/hash-window.js";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../public/src");

type Component = (props: unknown) => unknown;
interface Mounted {
  win: HashWindow;
  /** Every address the screen asked the server for, in request order. */
  urls: string[];
  /** One render pass and its effects → the expanded tree. */
  render: () => RenderedNode;
  /** Fires the pending timeouts (a search field's debounce). */
  runTimers: () => void;
  /** One pass of a hook of the screen file and its effects → what the hook returns. */
  runHook: <T>(name: string) => T;
}

// the files beside a screen that it imports: the pieces both Learning views share · the Queue's waiting line
const NEIGHBOURS: Record<string, string[]> = { "improvement.jsx": ["improvement-shared.jsx"], "queue.jsx": ["queue-line.jsx"] };

async function mount(screenFile: string, component: string, hash: string): Promise<Mounted> {
  const win = createHashWindow(hash);
  await loadScreenModule(resolve(SRC, "ui.jsx"), { window: win });
  const stateful = createStatefulReact();
  const urls: string[] = [];
  let timers: Array<() => void> = [];
  const fetch = (url: string) => {
    urls.push(String(url));
    return new Promise(() => undefined);
  };
  win.fetch = fetch;
  win.localStorage = { getItem: () => null, setItem: () => undefined };
  win.Recharts = new Proxy({}, { get: (_target, name: string) => (props: Record<string, unknown>) => ({ __element: true, type: `recharts-${name}`, props }) });
  const neighbours = (NEIGHBOURS[screenFile] ?? []).map((file) => resolve(SRC, "screens", file));
  const mod = await loadScreenModule(resolve(SRC, "screens", screenFile), {
    window: win,
    React: stateful.react,
    fetch,
    location: win.location,
    history: win.history,
    document: { getElementById: () => null, querySelector: () => null, addEventListener: () => undefined, removeEventListener: () => undefined },
    URLSearchParams,
    AbortController,
    setTimeout: (run: () => void) => timers.push(run),
    clearTimeout: (id: number) => { timers[id - 1] = () => undefined; },
    setInterval: () => 0,
    clearInterval: () => undefined,
  }, neighbours);
  const create = stateful.react.createElement;
  const render = () => {
    stateful.resetCursor();
    const tree = renderScreen(create(mod[component] as Component, { onNav: () => undefined })) as RenderedNode;
    stateful.flushEffects();
    return tree;
  };
  const runTimers = () => {
    const due = timers;
    timers = [];
    for (const run of due) run();
  };
  const runHook = <T>(name: string): T => {
    stateful.resetCursor();
    const value = (mod[name] as () => T)();
    stateful.flushEffects();
    return value;
  };
  return { win, urls, render, runTimers, runHook };
}

const byType = (tree: RenderedNode, type: string) => findNodes(tree, (node) => node.type === type);
const one = (tree: RenderedNode, type: string, where: (node: RenderedNode) => boolean = () => true): RenderedNode => {
  const found = byType(tree, type).filter(where);
  assert.equal(found.length, 1, `one ${type} expected, found ${found.length}`);
  return found[0];
};
const trigger = (tree: RenderedNode, axis: string) => one(tree, "FilterTrigger", (node) => node.props.axis === axis);
// vm-realm arrays → this realm's, so deepEqual compares content
const chosen = (tree: RenderedNode, axis: string): string[] => Array.from(trigger(tree, axis).props.chosenKeys as string[]);
const lastUrl = (urls: string[], path: string, where: (url: string) => boolean = () => true): string => {
  const found = urls.filter((url) => url.startsWith(path) && where(url)).at(-1);
  assert.ok(found, `a request to ${path}: ${urls.join(" ")}`);
  return found;
};
const pressed = (tree: RenderedNode): string[] =>
  findNodes(tree, (node) => node.type === "button" && node.props["aria-pressed"] === true).map((node) => String(node.props["aria-label"]));
const press = (tree: RenderedNode, label: string) => {
  const [button] = findNodes(tree, (node) => node.type === "button" && node.props["aria-label"] === label);
  assert.ok(button, `a button named ${label}`);
  (button.props.onClick as () => void)();
};

describe("Task results", () => {
  const SEARCH = "/api/outcomes/search?";
  // the ledger's own read — the Needs-you reads share the route and always start at the first row
  const getLedgerQuery = (urls: string[]) =>
    new URLSearchParams(lastUrl(urls, SEARCH, (url) => !url.includes("needs_attention")).slice(SEARCH.length));

  test("a hash with a query renders the filtered, sorted and paged ledger", async () => {
    const screen = await mount("outcomes.jsx", "ScreenOutcomes", "#outcomes?days=7&result=fail&q=slow%20query&scope=all&sort=record_ts%3Aasc&page=3");
    const tree = screen.render();
    const query = getLedgerQuery(screen.urls);

    assert.deepEqual(
      Object.fromEntries(query),
      { days: "7", limit: "50", offset: "100", sort: "record_ts:asc", result: "fail", q: "slow query", include_all: "1" },
    );
    assert.equal(one(tree, "BarSearch").props.value, "slow query");
    assert.deepEqual(chosen(tree, "Result"), ["fail"]);
    assert.deepEqual(chosen(tree, "Scope"), ["all"]);
    assert.deepEqual(chosen(tree, "Sort"), ["record_ts:asc"]);
    assert.equal(screen.win.location.hash, "#outcomes?days=7&result=fail&q=slow%20query&scope=all&sort=record_ts%3Aasc&page=3");
  });

  test("picking a filter rewrites the hash in place and returns to the first page", async () => {
    const screen = await mount("outcomes.jsx", "ScreenOutcomes", "#outcomes?result=fail&page=3");
    (trigger(screen.render(), "Result").props.onPick as (key: string) => void)("blocked");
    const tree = screen.render();

    assert.equal(screen.win.location.hash, "#outcomes?result=blocked");
    assert.deepEqual(screen.win.pushed, [], "a pick adds no history entry");
    assert.deepEqual(chosen(tree, "Result"), ["blocked"]);
    assert.deepEqual([getLedgerQuery(screen.urls).get("result"), getLedgerQuery(screen.urls).get("offset")], ["blocked", "0"]);
  });

  test("Reset filters clears the query", async () => {
    const screen = await mount("outcomes.jsx", "ScreenOutcomes", "#outcomes?days=7&agent=dev-node&result=fail&q=x&scope=all&sort=record_ts%3Aasc&page=2");
    (one(screen.render(), "FilterBar").props.onReset as () => void)();
    screen.render();

    assert.equal(screen.win.location.hash, "#outcomes");
  });

  test("Back to an earlier address moves the ledger to that view", async () => {
    const screen = await mount("outcomes.jsx", "ScreenOutcomes", "#outcomes?result=fail");
    screen.render();
    screen.win.go("#outcomes?agent=dev-node&page=2");
    const tree = screen.render();
    const query = getLedgerQuery(screen.urls);

    assert.deepEqual([query.get("agent"), query.get("result"), query.get("offset")], ["dev-node", null, "50"]);
    assert.deepEqual(chosen(tree, "Result"), [""]);
    assert.equal(screen.win.location.hash, "#outcomes?agent=dev-node&page=2");
  });

  test("values the screen does not accept render the default view and leave the address", async () => {
    const screen = await mount("outcomes.jsx", "ScreenOutcomes", "#outcomes?result=exploded&days=14&sort=id&page=-1&q=%E0%A4%A");
    const tree = screen.render();
    const query = getLedgerQuery(screen.urls);

    assert.deepEqual(Object.fromEntries(query), { days: "30", limit: "50", offset: "0", sort: "record_ts:desc" });
    assert.equal(one(tree, "BarSearch").props.value, "");
    assert.equal(screen.win.location.hash, "#outcomes");
  });
});

describe("Agents", () => {
  test("a hash with a query renders that time range and sort", async () => {
    const screen = await mount("agents.jsx", "ScreenAgents", "#agents?days=7&sort=runs");
    const tree = screen.render();

    assert.deepEqual(pressed(tree), ["Last 7d"]);
    assert.equal(one(tree, "AgentSummaryCard").props.sortBy, "runs");
    assert.match(lastUrl(screen.urls, "/api/agents/summary"), /days=7\b/);
  });

  test("picking a time range and a sort column rewrites the hash in place", async () => {
    const screen = await mount("agents.jsx", "ScreenAgents", "#agents");
    const first = screen.render();
    assert.deepEqual(pressed(first), ["Last 30d"]);
    press(first, "Last 90d");
    (one(first, "AgentSummaryCard").props.onSortChange as (key: string) => void)("p95");
    const tree = screen.render();

    assert.equal(screen.win.location.hash, "#agents?days=90&sort=p95");
    assert.deepEqual(screen.win.pushed, []);
    assert.deepEqual(pressed(tree), ["Last 90d"]);
  });

  test("picking the defaults again returns to the bare address", async () => {
    const screen = await mount("agents.jsx", "ScreenAgents", "#agents?days=90&sort=p95");
    const first = screen.render();
    press(first, "Last 30d");
    (one(first, "AgentSummaryCard").props.onSortChange as (key: string) => void)("failures");
    screen.render();

    assert.equal(screen.win.location.hash, "#agents");
  });

  test("a time range and a sort the screen does not offer render the defaults", async () => {
    const screen = await mount("agents.jsx", "ScreenAgents", "#agents?days=14&sort=cost");
    const tree = screen.render();

    assert.deepEqual(pressed(tree), ["Last 30d"]);
    assert.equal(one(tree, "AgentSummaryCard").props.sortBy, "failures");
    assert.equal(screen.win.location.hash, "#agents");
  });
});

describe("Learning", () => {
  test("a hash with a query opens the Instrumentation tab", async () => {
    const screen = await mount("improvement.jsx", "ScreenImprovement", "#improvement?view=instrumentation");
    assert.equal(one(screen.render(), "Tabs").props.value, "instrumentation");
  });

  test("picking a tab rewrites the hash in place, and the default tab leaves it bare", async () => {
    const screen = await mount("improvement.jsx", "ScreenImprovement", "#improvement");
    const first = one(screen.render(), "Tabs");
    assert.equal(first.props.value, "operator");

    (first.props.onChange as (key: string) => void)("instrumentation");
    const second = one(screen.render(), "Tabs");
    assert.equal(screen.win.location.hash, "#improvement?view=instrumentation");
    assert.equal(second.props.value, "instrumentation");

    (second.props.onChange as (key: string) => void)("operator");
    screen.render();
    assert.equal(screen.win.location.hash, "#improvement");
    assert.deepEqual(screen.win.pushed, []);
  });

  test("Back to the bare address returns to the Operator tab", async () => {
    const screen = await mount("improvement.jsx", "ScreenImprovement", "#improvement?view=instrumentation");
    screen.render();
    screen.win.go("#improvement");
    assert.equal(one(screen.render(), "Tabs").props.value, "operator");
  });
});

describe("Documents", () => {
  test("a hash with a query renders the search text and both filters, and keeps the document id", async () => {
    const screen = await mount("clauded-docs.jsx", "ScreenClaudedDocs", "#clauded-docs?doc=12&q=plan&show=all&audience=agent-only");
    const tree = screen.render();

    assert.equal(one(tree, "BarSearch").props.value, "plan");
    assert.deepEqual(chosen(tree, "Show"), [""]);
    assert.deepEqual(chosen(tree, "Audience"), ["agent-only"]);
    assert.match(lastUrl(screen.urls, "/api/clauded-docs/search"), /\bq=plan\b/);
    assert.equal(screen.win.location.hash, "#clauded-docs?doc=12&q=plan&show=all&audience=agent-only");
  });

  test("typing in the search field replaces the address once the search applies", async () => {
    const screen = await mount("clauded-docs.jsx", "ScreenClaudedDocs", "#clauded-docs");
    const search = one(screen.render(), "BarSearch");
    for (const text of ["r", "ro", "roadmap 2"]) {
      (search.props.onChange as (value: string) => void)(text);
      screen.render();
    }
    screen.runTimers();
    screen.render();

    assert.equal(screen.win.location.hash, "#clauded-docs?q=roadmap%202");
    assert.deepEqual(screen.win.replaced, ["#clauded-docs?q=roadmap%202"]);
    assert.deepEqual(screen.win.pushed, []);
  });

  test("Reset filters clears the query", async () => {
    const screen = await mount("clauded-docs.jsx", "ScreenClaudedDocs", "#clauded-docs?q=plan&show=done&audience=visible");
    (one(screen.render(), "FilterBar").props.onReset as () => void)();
    screen.render();
    screen.runTimers();
    screen.render();

    assert.equal(screen.win.location.hash, "#clauded-docs");
  });
});

describe("single time-range screens", () => {
  const rows = [
    { name: "Cost", file: "cost.jsx", component: "ScreenCost", id: "cost", api: "/api/cost/by-model" },
    { name: "Wiki", file: "wiki.jsx", component: "ScreenWiki", id: "wiki", api: "/api/health/wiki-reports" },
  ];
  for (const row of rows) {
    test(`${row.name}: a hash with a query asks for that range, and one outside the offered set asks for the default`, async () => {
      const picked = await mount(row.file, row.component, `#${row.id}?days=90`);
      picked.render();
      assert.match(lastUrl(picked.urls, row.api), /days=90\b/);
      assert.equal(picked.win.location.hash, `#${row.id}?days=90`);

      const refused = await mount(row.file, row.component, `#${row.id}?days=365`);
      refused.render();
      assert.match(lastUrl(refused.urls, row.api), /days=30\b/);
      assert.equal(refused.win.location.hash, `#${row.id}`);
    });
  }

  test("Cost: picking a time range rewrites the hash in place", async () => {
    const screen = await mount("cost.jsx", "ScreenCost", "#cost");
    press(screen.render(), "Last 7d");
    const tree = screen.render();

    assert.equal(screen.win.location.hash, "#cost?days=7");
    assert.deepEqual(screen.win.pushed, []);
    assert.deepEqual(pressed(tree), ["Last 7d"]);
  });

  test("Wiki: picking the run table's range rewrites the hash in place", async () => {
    const screen = await mount("wiki.jsx", "ScreenWiki", "#wiki");
    const segmented = one(screen.render(), "Segmented");
    assert.equal(segmented.props.value, 30);
    (segmented.props.onChange as (key: number) => void)(7);
    const tree = screen.render();

    assert.equal(screen.win.location.hash, "#wiki?days=7");
    assert.equal(one(tree, "Segmented").props.value, 7);
  });
});

describe("Queue", () => {
  type Filter = [{ profile: string }, unknown];

  test("Back to an earlier address moves the account filter, and the record id in the hash stays", async () => {
    const screen = await mount("queue.jsx", "ScreenQueue", "#queue?profile=work&item=41");
    const profiles = [screen.runHook<Filter>("useFilterQ")[0].profile];
    for (const hash of ["#queue?profile=personal&item=41", "#queue?item=41"]) {
      screen.win.go(hash);
      profiles.push(screen.runHook<Filter>("useFilterQ")[0].profile);
      assert.equal(screen.win.location.hash, hash);
    }

    assert.deepEqual(profiles, ["work", "personal", ""]);
    assert.deepEqual(screen.win.pushed, []);
  });
});

test("a screen opened from another screen's address reads none of that query", async () => {
  const screen = await mount("cost.jsx", "ScreenCost", "#agents?days=7&sort=runs");
  screen.render();

  assert.match(lastUrl(screen.urls, "/api/cost/by-model"), /days=30\b/);
  assert.equal(screen.win.location.hash, "#agents?days=7&sort=runs", "a screen writes only under its own id");
});
