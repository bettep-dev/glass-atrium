// What a managed document's markup keeps once the viewer has rendered it, and where its styles can paint.
// The render chain is the shipped one: marked (md) → DOMPurify with the viewer's config → DOMParser → element tree.
//
// Runner: npx tsx --test test/clauded-docs.viewer-markup.client.test.ts

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import DOMPurify from "isomorphic-dompurify";
import { marked } from "marked";
import React from "react";
import { chromium, type Browser, type Page, type Route } from "playwright";
import { collectText, createReactStub, findNodes, loadScreenModule, renderScreen, transformClientScript } from "./lib/render-screen.js";

// jsdom (the DOM isomorphic-dompurify runs on) and react-dom ship no types → the one call each used here, typed by hand
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new (html: string) => { window: { DOMParser: unknown } } };
const { renderToStaticMarkup } = require("react-dom/server") as { renderToStaticMarkup: (element: React.ReactElement) => string };

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = resolve(__dirname, "../public");
const DOCS_SRC = resolve(PUBLIC_ROOT, "src/screens/clauded-docs.jsx");
const SCOPE = "doc-body-isolation";

// every element that submits, or holds a value a submit would carry
const FORM_CONTROL_TAGS = new Set(["form", "input", "button", "select", "textarea"]);
// attributes that send a request on a click with no script
const REQUEST_ATTRS = new Set(["ping", "formaction"]);

// markup aimed at the Mac-only routes — each piece issues a same-origin request on one click
const REQUEST_MARKUP = [
  '<form action="/api/remote/devices/revoke-all" method="post"><input type="hidden" name="all" value="1"><button type="submit">Revoke all devices</button></form>',
  '<button form="register" formaction="/api/remote/registration" formmethod="post">Register this device</button>',
  '<select name="device"><option>Pixel 8</option></select>',
  '<textarea name="note">Pairing note</textarea>',
].join("\n");
const PING_LINK = '<a href="https://example.com/setup" ping="/api/remote/devices/revoke-all">Setup guide</a>';

type Rendered = { className: string; style: unknown; children: unknown[] } | null;
type Viewer = {
  renderMarkdownCD: (body: string, scope: string, title: string) => Rendered;
  htmlToReactCD: (body: string, scope: string) => Rendered;
  scopeCssRulesCD: (source: string, scope: string) => string;
};

const shippedUi = (await loadScreenModule(resolve(__dirname, "../public/src/ui.jsx"))).UI as Record<string, unknown>;
// shipped as they are: the sanitize rules, and the view-state helper the screen reads its filters through
const SHIPPED = new Set(["SANITIZE_CONFIG", "getViewState", "setViewState", "watchViewState"]);

// what the screen reads at load: the shipped sanitizer config, UI atoms (each a recording element) and the group-expand store
function getScreenGlobals(): Record<string, unknown> {
  const atom = (name: string) => (props: Record<string, unknown>) => ({ __element: true, type: "ui-atom", props: { ...props, atom: name } });
  const UI = new Proxy({}, { get: (_t, name: string) => (SHIPPED.has(name) ? shippedUi[name] : atom(name)), has: () => true });
  const items = new Map<string, string>();
  const localStorage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) };
  return { UI, localStorage };
}

async function loadViewer(react: Record<string, unknown>): Promise<Viewer> {
  const { window } = new JSDOM("");
  const screen = await loadScreenModule(DOCS_SRC, {
    ...getScreenGlobals(),
    React: react,
    DOMPurify,
    DOMParser: window.DOMParser,
    marked,
  });
  return screen as unknown as Viewer;
}

const bodies = [
  {
    name: "an md body, which is stored raw and reaches the viewer unsanitized",
    render: (viewer: Viewer) =>
      viewer.renderMarkdownCD(`# Pairing\n\nRead this first.\n\n${REQUEST_MARKUP}\n\nSee the ${PING_LINK}.\n`, SCOPE, "Notes"),
  },
  {
    name: "an html body, rendered by the viewer's own config without the server list",
    render: (viewer: Viewer) =>
      viewer.htmlToReactCD(`<!doctype html><html><body><h1>Pairing</h1><p>Read this first.</p>${REQUEST_MARKUP}<p>See the ${PING_LINK}.</p></body></html>`, SCOPE),
  },
];

describe("document markup keeps no element or attribute that can issue a request, while its reading content stays", () => {
  for (const body of bodies) {
    test(body.name, async () => {
      const react = createReactStub();
      const rendered = body.render(await loadViewer(react));
      assert.ok(rendered, "the body rendered");
      const createElement = react.createElement as (type: string, props: null, ...children: unknown[]) => unknown;
      const tree = renderScreen(createElement("div", null, ...rendered.children));
      assert.ok(tree && typeof tree !== "string");
      const elements = findNodes(tree, () => true);

      const survivors = {
        tags: elements.map((n) => n.type).filter((type) => FORM_CONTROL_TAGS.has(type)),
        attrs: elements.flatMap((n) => Object.keys(n.props).filter((key) => REQUEST_ATTRS.has(key.toLowerCase()))),
      };
      assert.deepEqual(survivors, { tags: [], attrs: [] }, "no form control and no request attribute survives");

      const link = elements.find((n) => n.type === "a");
      assert.equal(link?.props.href, "https://example.com/setup", "the link keeps its target");
      assert.match(collectText(tree), /Read this first\.[\s\S]*Setup guide/, "the reading text stays");
    });
  }
});

let browser: Browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser.close();
});

// the screen's own style block, as the screen renders it
async function getScreenCss(): Promise<string> {
  const screen = await loadScreenModule(DOCS_SRC, getScreenGlobals());
  const tree = renderScreen((screen.ScreenClaudedDocs as (p: unknown) => unknown)({}));
  assert.ok(tree && typeof tree !== "string");
  return findNodes(tree, (n) => n.type === "style").map((n) => collectText(n)).join("\n");
}

const overlays = [
  {
    name: "an inline fixed overlay",
    html: '<body><p>Body text.</p><div style="position: fixed; inset: 0; z-index: 2147483647; background: rgb(9 9 11)">Remote access fingerprint 4F:2A</div></body>',
  },
  {
    name: "a style block that fixes an element over the viewport",
    html: "<body><style>.cover { position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; z-index: 2147483647; background: rgb(9 9 11); }</style><p>Body text.</p><div class=\"cover\">Remote access fingerprint 4F:2A</div></body>",
  },
  {
    name: "a body style that lifts the container's containment, then a fixed overlay",
    html: '<body style="contain: none"><p>Body text.</p><div style="position: fixed; inset: 0; z-index: 2147483647; background: rgb(9 9 11)">Remote access fingerprint 4F:2A</div></body>',
  },
  {
    name: "a rescoped body rule that lifts the containment, then a fixed overlay",
    html: '<body><style>body { contain: none !important; }</style><p>Body text.</p><div style="position: fixed; inset: 0; z-index: 2147483647; background: rgb(9 9 11)">Remote access fingerprint 4F:2A</div></body>',
  },
  {
    name: "a layered rule that lifts the containment, then a fixed overlay",
    html: '<body><style>@layer doc { body { contain: none !important; } }</style><p>Body text.</p><div style="position: fixed; inset: 0; z-index: 2147483647; background: rgb(9 9 11)">Remote access fingerprint 4F:2A</div></body>',
  },
  {
    name: "a nested rule heavier than the viewer's own that lifts the containment, then a fixed overlay",
    html: '<body><style>body { &:not(#x) { contain: none !important; position: static !important; } }</style><p>Body text.</p><div style="position: fixed; inset: 0; z-index: 2147483647; background: rgb(9 9 11)">Remote access fingerprint 4F:2A</div></body>',
  },
  {
    name: "a nested rule written against everything its parent does not match",
    html: "<body><style>p { :not(&) { display: none !important; } }</style><p>Body text.</p></body>",
  },
  {
    name: "the same rule inside a nested rule whose selector starts like a custom property",
    html: "<body><style>p { --x.y:hover, & { :not(&) { display: none !important; } } }</style><p>Body text.</p></body>",
  },
  {
    name: "a scope rule rooted at the page's own chrome",
    html: "<body><style>@scope (#chrome) { :scope { display: none !important; } } p { @scope (#rail) { :scope { display: none !important; } } }</style><p>Body text.</p></body>",
  },
  {
    name: "an inline overlay pulled out of the body by negative offsets",
    html: '<body><p>Body text.</p><div style="position: absolute; top: -400px; left: -400px; width: 3000px; height: 3000px; z-index: 2147483647; background: rgb(9 9 11)">Remote access fingerprint 4F:2A</div></body>',
  },
];

// the document container as the viewer mounts it: the body's own classes and style on it
function getContainerMarkup(rendered: Rendered): string {
  assert.ok(rendered, "the body rendered");
  const style = (rendered.style ?? undefined) as React.CSSProperties | undefined;
  return renderToStaticMarkup(React.createElement("div", { className: `${SCOPE} ${rendered.className}`, style }, ...(rendered.children as React.ReactNode[])));
}

// the viewer's frame: a 120px head, then a 680px body cell beside a 300px meta rail
function getViewerHtml(head: string, markup: string): string {
  return (
    `<!doctype html><html><head>${head}</head><body style="margin:0">` +
    '<div id="chrome" style="height:120px">Viewer header</div>' +
    '<div style="display:flex;height:680px"><div class="doc-fs-body-wrap" style="flex:1"><div class="doc-fs-body-inner">' +
    markup +
    '</div></div><div id="rail" style="width:300px">Meta rail</div></div></body></html>'
  );
}

async function setViewerPage(page: Page, css: string, markup: string): Promise<void> {
  await page.route("**/*", (route) => route.abort());
  await page.setContent(getViewerHtml(`<style>${css}</style>`, markup));
}

describe("a document's styles paint only inside the viewer's body cell, never over the chrome around it", () => {
  for (const overlay of overlays) {
    test(overlay.name, async () => {
      const viewer = await loadViewer(React as unknown as Record<string, unknown>);
      const markup = getContainerMarkup(viewer.htmlToReactCD(overlay.html, SCOPE));
      const css = await getScreenCss();
      const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      try {
        await setViewerPage(page, css, markup);
        // string form → the page runs it as written (no transpiler helpers it lacks)
        const hits = await page.evaluate(`(() => {
          const hit = {};
          for (const id of ["chrome", "rail"]) {
            const box = document.getElementById(id).getBoundingClientRect();
            const el = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            hit[id] = el?.id || \`document: \${el?.textContent?.trim().slice(0, 40)}\`;
          }
          return hit;
        })()`);
        assert.deepEqual(hits, { chrome: "chrome", rail: "rail" }, "the chrome is what a click outside the body reaches");
      } finally {
        await page.close();
      }
    });
  }
});

// any origin: every request is answered from public/
const VIEWER_URL = "http://viewer.test/";
const SHELL_HEAD =
  ["tokens", "base", "tailwind"].map((name) => `<link rel="stylesheet" href="styles/${name}.css">`).join("") + '<script src="tailwind-runtime-loader.js"></script>';
// its padding shows that the style runtime has written the rules for the page's classes
const MARK = '<p id="mark" class="pl-[13px]">Body text.</p>';

/** Opens the viewer's frame around `markup`, with the shell's sheets and the loader of the shipped style runtime, not started. */
async function openShippedPage(markup: string): Promise<Page> {
  const html = getViewerHtml(SHELL_HEAD, `<style>${await getScreenCss()}</style>${markup}`);
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await page.route("**/*", (route) => fulfillFromPublic(route, html));
  await page.goto(VIEWER_URL);
  return page;
}

function fulfillFromPublic(route: Route, html: string): Promise<void> {
  const { pathname } = new URL(route.request().url());
  return route.fulfill(pathname === "/" ? { contentType: "text/html", body: html } : { path: resolve(PUBLIC_ROOT, `.${pathname}`) });
}

/** @param docPage - where the document stands, when not in the viewer */
async function startStyleRuntime(page: Page, docPage?: { box: string; preflight: boolean }): Promise<void> {
  await page.evaluate(`window.ensureDocTailwind(${JSON.stringify(docPage) ?? ""})`);
  await page.waitForFunction('getComputedStyle(document.getElementById("mark")).paddingLeft === "13px"');
}

// string form → the page runs it as written (no transpiler helpers it lacks)
const READ_PAGE_STYLES = `Object.fromEntries(
  [...document.querySelectorAll("html, body, body *")]
    .filter((el) => el.closest(".doc-fs-body-inner") === null)
    .flatMap((el) => ["", "::before", "::after"].flatMap((part) => {
      const style = getComputedStyle(el, part);
      return [...style].map((name) => [\`\${el.id || el.className || el.tagName}\${part} \${name}\`, style.getPropertyValue(name)]);
    })),
)`;

const classDocuments = [
  { name: "a variant in brackets on an element", html: `<body>${MARK}<p class="[:not(&)]:hidden">Text</p></body>` },
  { name: "a variant in brackets on the body", html: `<body class="[:not(&)]:hidden">${MARK}</body>` },
  { name: "a variant in brackets that names the page's own parts", html: `<body>${MARK}<p class="[html:has(&)_#chrome]:hidden">Text</p></body>` },
  { name: "a variant in brackets on the container component", html: `<body>${MARK}<p class="[:not(&)]:container">Text</p></body>` },
  { name: "a comment and a brace in a value", html: `<body>${MARK}<p class="[--x:/*'*/}*{color:red;/*'*/]">Text</p></body>` },
];

describe("a document's classes style nothing around the viewer's body cell", () => {
  for (const { name, html } of classDocuments) {
    test(name, async () => {
      const viewer = await loadViewer(React as unknown as Record<string, unknown>);
      const page = await openShippedPage(getContainerMarkup(viewer.htmlToReactCD(html, SCOPE)));
      try {
        const plain = (await page.evaluate(READ_PAGE_STYLES)) as Record<string, string>;
        await startStyleRuntime(page);
        const styled = (await page.evaluate(READ_PAGE_STYLES)) as Record<string, string>;

        assert.ok(plain["chrome display"], "the viewer's header was read");
        const changed = Object.keys(styled).filter((key) => styled[key] !== plain[key]);
        assert.deepEqual(changed.slice(0, 5).map((key) => `${key}: ${plain[key]} → ${styled[key]}`), [], `${changed.length} computed values differ`);
      } finally {
        await page.close();
      }
    });
  }
});

test("a document with ordinary classes keeps its own styles, and its own rules keep their rank over them", async () => {
  const viewer = await loadViewer(React as unknown as Record<string, unknown>);
  const rendered = viewer.htmlToReactCD(
    `<body class="pl-8 pt-[5px] text-accent"><style>body { padding-top: 11px } .card { padding-top: 3px }</style>${MARK}` +
      '<h2 id="heading">Findings</h2><div id="grid" class="grid grid-cols-3">Cells</div><div id="column" class="md:container">Text</div>' +
      '<ul class="[&>li]:pl-[7px] space-y-4"><li>First</li><li id="item">Second</li></ul>' +
      '<div class="is-open"><p id="inner" class="[.is-open_&]:pt-[8px]">Text</p></div>' +
      '<p id="wide" class="min-[900px]:pt-[9px] max-[900px]:hidden md:pb-[4px]">Text</p><p id="card" class="card pt-[5px]">Text</p></body>',
    SCOPE,
  );
  const page = await openShippedPage(getContainerMarkup(rendered));
  try {
    await startStyleRuntime(page);
    const read = await page.evaluate(`(() => {
      const of = (selector) => getComputedStyle(document.querySelector(selector));
      const body = of(".${SCOPE}"), item = of("#item"), wide = of("#wide");
      return {
        body: [body.paddingLeft, body.paddingTop, body.color],
        heading: [of("#heading").fontSize === body.fontSize, of("#heading").marginTop],
        gridColumns: of("#grid").gridTemplateColumns.split(" ").length,
        columnWidth: of("#column").maxWidth,
        item: [item.paddingLeft, item.marginTop],
        innerTop: of("#inner").paddingTop,
        wide: [wide.paddingTop, wide.paddingBottom, wide.display],
        cardTop: of("#card").paddingTop,
      };
    })()`);
    assert.deepEqual(read, {
      body: ["32px", "11px", "rgb(96, 165, 250)"],
      heading: [true, "0px"],
      gridColumns: 3,
      columnWidth: "1024px",
      item: ["7px", "16px"],
      innerTop: "8px",
      wide: ["9px", "4px", "block"],
      cardTop: "3px",
    });
  } finally {
    await page.close();
  }
});

test("an animation class plays in the document, and an animation of the page's own under such a name keeps its keyframes", async () => {
  const page = await openShippedPage(`<div class="${SCOPE}">${MARK}<p id="ping" class="animate-ping">Text</p><p class="animate-pulse">Text</p></div>`);
  try {
    await page.addStyleTag({ content: "@keyframes pulse { 50% { opacity: 0.9 } } #rail { animation: pulse 2s infinite }" });
    await startStyleRuntime(page);
    const frames = (await page.evaluate(`Object.fromEntries(["rail", "ping"].map((id) =>
      [id, document.getElementById(id).getAnimations().flatMap((animation) => animation.effect.getKeyframes().map(({ offset, opacity }) => [offset, opacity]))]))`)) as Record<string, [number, string][]>;

    assert.deepEqual(frames.rail?.filter(([offset]) => offset === 0.5), [[0.5, "0.9"]], "the page's own");
    assert.deepEqual(frames.ping?.filter(([offset]) => offset === 0.75), [[0.75, "0"]], "the document's class");
  } finally {
    await page.close();
  }
});

test("on a page that is the document itself, the runtime styles the body and brings its own reset", async () => {
  const page = await browser.newPage();
  try {
    const html = `<!doctype html><html><body class="pl-8 [:not(&)]:hidden">${MARK}<h2 id="heading">Findings</h2></body></html>`;
    await page.route("**/*", (route) => fulfillFromPublic(route, html));
    await page.goto(VIEWER_URL);
    await page.addScriptTag({ url: "tailwind-runtime-loader.js" });
    await startStyleRuntime(page, { box: "html", preflight: true });

    const read = await page.evaluate(`(() => {
      const body = getComputedStyle(document.body), heading = getComputedStyle(document.getElementById("heading"));
      return { padding: body.paddingLeft, display: body.display, heading: [heading.fontSize === body.fontSize, heading.marginTop] };
    })()`);
    assert.deepEqual(read, { padding: "32px", display: "block", heading: [true, "0px"] });
  } finally {
    await page.close();
  }
});

// the libraries the page loads ahead of the screens, in its order, and the diagram settings
const LIBRARIES = [...readFileSync(resolve(PUBLIC_ROOT, "index.html"), "utf8").matchAll(/<script src="(assets\/vendor\/npm\/[^"]+|mermaid-config\.js)"/g)].map((match) => match[1] ?? "");
// classes that make a label larger than the plain text it holds
const LABEL_CLASSES = "px-2 text-[30px] font-black tracking-[3px]";
const PLAIN_DIAGRAM = '<pre class="mermaid">flowchart TD\n  Draft --> Merge</pre>';

/** The shipped page with the style runtime started on the label's classes and the viewer's own body component mounted, no document in it yet. */
async function openDocumentViewer(): Promise<Page> {
  const page = await openShippedPage(`<div class="${SCOPE}">${MARK}<p class="${LABEL_CLASSES}">Text</p></div><div id="viewer"></div>`);
  for (const url of LIBRARIES) await page.addScriptTag({ url });
  // each file in a function of its own, as a module keeps its names to itself
  await page.addScriptTag({ content: `mermaid.initialize(MERMAID_CONFIG); (() => { ${await transformClientScript(resolve(PUBLIC_ROOT, "src/ui.jsx"))} })();` });
  await page.addScriptTag({ content: `(() => { ${await transformClientScript(DOCS_SRC)}; window.ViewerBodyCD = ViewerBodyCD; })(); window.viewerRoot = ReactDOM.createRoot(document.getElementById("viewer"));` });
  await startStyleRuntime(page);
  return page;
}

async function setDocument(page: Page, revision: string, body: string): Promise<void> {
  const state = { status: "ready", data: { id: 7, title: "Review notes", format: "html", content_hash: revision, body: `<body>${body}</body>` } };
  await page.evaluate(`viewerRoot.render(React.createElement(ViewerBodyCD, { state: ${JSON.stringify(state)} }))`);
}

describe("a document's diagrams, drawn while the style runtime runs", () => {
  test("a label's box holds the whole label at the size its classes give it", async () => {
    const page = await openDocumentViewer();
    try {
      await setDocument(page, "a1", `<pre class="mermaid">flowchart TD\n  A["&lt;span class='${LABEL_CLASSES}'&gt;Plan review&lt;/span&gt;"] --> B[Merge]</pre>`);
      await page.waitForSelector("#viewer .mermaid svg");
      const read = (await page.evaluate(`(() => {
        const label = document.querySelector("#viewer foreignObject span[class*='text-[30px]']");
        const box = label.closest("foreignObject"), text = box.firstElementChild.getBoundingClientRect(), { width, height } = box.getBoundingClientRect();
        return { fontSize: getComputedStyle(label).fontSize, box: [width, height], text: [text.width, text.height] };
      })()`)) as { fontSize: string; box: [number, number]; text: [number, number] };

      assert.equal(read.fontSize, "30px", "the label takes its classes");
      assert.ok(read.text.every((size, axis) => size <= (read.box[axis] ?? 0) + 1), `text ${read.text.join("x")} in a box of ${read.box.join("x")}`);
    } finally {
      await page.close();
    }
  });

  test("a diagram that does not parse keeps its source, and drawing leaves nothing on the page beside the document", async () => {
    const page = await openDocumentViewer();
    try {
      const readPage = '[...document.querySelectorAll("body > *, .doc-fs-body-inner > *")].map((el) => el.id || el.className || el.tagName)';
      const failed = page.waitForEvent("console", (line) => line.text().includes("mermaid.render failed"));
      await setDocument(page, "a1", PLAIN_DIAGRAM);
      await page.waitForSelector("#viewer .mermaid svg");
      const plain = await page.evaluate(readPage);
      await setDocument(page, "a2", '<pre class="mermaid" id="broken">flowchart TD\n  Draft --></pre>');
      await failed;

      assert.match((await page.textContent("#broken")) ?? "", /^flowchart TD\s+Draft -->$/);
      assert.deepEqual(await page.evaluate(readPage), plain);
    } finally {
      await page.close();
    }
  });

  test("a diagram that an edit of the document leaves alone stays drawn", async () => {
    const page = await openDocumentViewer();
    try {
      const readDiagram = 'document.querySelector("#viewer .mermaid").innerHTML';
      await setDocument(page, "a1", `<p id="intro">First text</p>${PLAIN_DIAGRAM}`);
      await page.waitForSelector("#viewer .mermaid svg");
      const drawn = await page.evaluate(readDiagram);
      const redrawn = page.waitForEvent("console", (line) => line.text().includes("mermaid.render failed"));
      await setDocument(page, "a2", `<p id="intro">Second text</p>${PLAIN_DIAGRAM}`);
      await redrawn;

      assert.equal(await page.textContent("#viewer #intro"), "Second text");
      assert.equal(await page.evaluate(readDiagram), drawn);
    } finally {
      await page.close();
    }
  });
});

const PIECES = {
  // pieces of class names whose joins decide what a rule selects and where it ends
  CLASS: {
    variant: ["", "", "md:", "hover:", "before:", "*:", "group-hover:", "has-[", "group-[", "peer-[", "data-[", "supports-[", "min-[", "[&", "[", "[@media", "[@keyframes_spin]:", "[@supports", "[:not(&)]:", "data-[x],*[y]:"],
    inner: ["", "&", "_&", ":not(&)", ":merge(", "(,", ":hover", "_p", ",", ",*", "*", ">*", "(", ")", "[", "]", "'", '"', "/*", "*/", "\\", "}", "{", "x", "=a", "\u00a0"],
    close: ["]:", "]:", "_&]:", ",.x_&]:", "]/side:", ")]:", "']:", ":", "/**/]:"],
    base: ["hidden", "container", "animate-spin", "animate-pulse", "animate-ping", "animate-bounce", "p-2", "!flex", "group-hover:flex", "sr-only", "space-y-2", "w-[", "[--x:", "[color:", "bg-[url(", "content-["],
    value: ["1px", "red", "/*'*/", '/*"*/', "}", "{", ";", "*", "*{color:red", "'", '"', "(", ")", ":not(&)", "\\", "url(", "\u00a0", ","],
    end: ["]", "]", ")]", "']", '"]', "", "/*'*/]"],
    // a whole name inside a value, quoted or bare
    wrap: ["…", "…", "…", '["…"]', "['…']", "[`…`]", "[…]", 'w-["…"]', "content-['…']", "[--x:`…`]", "x=…"],
  },
  // pieces of CSS whose joins decide where a string, a url(), a name or a block ends
  CSS: {
    lead: ["", " ", "a: ", "--x: ", "--x.a", "--x", "--", "a", ":not(&), a", "@media all ", "@layer a;"],
    joint: ["", "1", "1.", ".5", "1e+", "-", "<!--", "-->", "#", "@", "/", "\\", "\\ ", "/* c */", "\u00a0"],
    name: ["", "url(", "URL(", "ur/* c */l(", "u\\72l(", "\\75 r\\6c (", "\\75 r\\6c\u00a0(", "x(", ":hover, "],
    gap: ["", " ", "\n", "\t", "\u00a0", "\u2003", " ".repeat(300), "/* c */", "x"],
    tail: ['"', "'", "(", ")", "{", "}", ";", ",", "\n", '"\\41\n', " ", "a: ", " ) ", '" ', "* { color: red }", "} * { color: red }", ":not(&) { color: red }"],
    end: [" }", ") }", '" }', '") }', '" ) }', "' }", "} }"],
  },
};

test("whatever class names the page holds, the style runtime writes rules for the document alone", async () => {
  const { variant, inner, close, base, value, end, wrap } = PIECES.CLASS;
  const names = getSources(4000, (pick, next) => {
    const many = (pieces: string[], most: number): string => Array.from({ length: next(most) }, () => pick(pieces)).join("");
    const lead = pick(variant);
    const head = lead.endsWith(":") || lead === "" ? lead : `${lead}${many(inner, 5)}${pick(close)}`;
    const tail = pick(base);
    const name = `${head}${/[[(:]$/.test(tail) ? `${tail}${many(value, 6)}${pick(end)}` : tail}`;
    return pick(wrap).split("…").join(name);
  });
  const page = await openShippedPage(`<div class="${SCOPE}">${MARK}</div>`);
  try {
    // on the page itself, not in the container: a name is judged wherever it stands
    await page.evaluate(`((names) => {
      const el = document.createElement("div");
      el.setAttribute("class", names.join(" "));
      document.body.append(el);
    })(${JSON.stringify(names)})`);
    await startStyleRuntime(page);
    const read = (await page.evaluate(String.raw`(() => {
      const shell = [...document.querySelector('link[href$="tailwind.css"]').sheet.cssRules].map((rule) => rule.cssText);
      const getSelectors = (text) => {
        const list = [""];
        let depth = 0;
        for (const piece of text.match(/\\[^]|"(?:[^"\\]|\\[^])*"|[^]/g)) {
          if (piece === "(" || piece === "[") depth++;
          if (piece === ")" || piece === "]") depth--;
          if (piece === "," && depth === 0) list.push("");
          else list[list.length - 1] += piece;
        }
        return list.map((selector) => selector.trim());
      };
      const isTied = (rule) => {
        if (rule instanceof CSSStyleRule) return rule.cssRules.length === 0 && getSelectors(rule.selectorText).every((selector) => selector.startsWith(":where(.doc-fs-body-inner) "));
        // a keyframes name holds for the whole page: in a layer, it gives way to every one outside a layer
        if (rule instanceof CSSLayerBlockRule) return [...rule.cssRules].every((inner) => inner instanceof CSSKeyframesRule);
        return rule instanceof CSSConditionRule && [...rule.cssRules].every(isTied);
      };
      const rules = [...[...document.head.querySelectorAll("style")].at(-1).sheet.cssRules];
      // a rule the shell's own sheet holds word for word changes nothing
      return { ruleCount: rules.length, untied: rules.filter((rule) => !isTied(rule) && !shell.includes(rule.cssText)).map((rule) => rule.cssText.slice(0, 200)) };
    })()`)) as { ruleCount: number; untied: string[] };

    assert.deepEqual(read.untied.slice(0, 5), [], `${read.untied.length} rules reach the page around the document`);
    assert.ok(read.ruleCount > names.length / 40, `the names give the runtime rules to write (${read.ruleCount})`);
  } finally {
    await page.close();
  }
});

type PickPiece = (pieces: string[]) => string;

// Lehmer generator: the same sources on every run
function getSources(count: number, build: (pick: PickPiece, next: (below: number) => number) => string): string[] {
  let state = 20011;
  const next = (below: number): number => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
  const pick: PickPiece = (pieces) => pieces[next(pieces.length)] ?? "";
  return Array.from({ length: count }, () => build(pick, next));
}

function getCssSources(count: number): string[] {
  const { lead, joint, name, gap, tail, end } = PIECES.CSS;
  return getSources(count, (pick, next) => {
    const tails = Array.from({ length: next(8) + 1 }, () => pick(tail)).join("");
    return `p { ${pick(lead)}${pick(joint)}${pick(name)}${pick(gap)}${tails}${pick(end)}`;
  });
}

test("the browser reads every rule of a scoped sheet under the container's class, whatever the source", async () => {
  const viewer = await loadViewer(createReactStub());
  const sheets = getCssSources(20000).map((source) => ({ source, scoped: viewer.scopeCssRulesCD(source, SCOPE) }));
  const page = await browser.newPage();
  try {
    await setViewerPage(page, "", `<div class="${SCOPE}"><p>Body text.</p></div>`);
    // string form → the page runs it as written (no transpiler helpers it lacks)
    const read = (await page.evaluate(`((sheets) => {
      const chrome = document.getElementById("chrome");
      const plain = getComputedStyle(chrome).color;
      const isScoped = (rule) => rule instanceof CSSStyleRule
        ? rule.selectorText.startsWith(".${SCOPE}")
        : rule instanceof CSSLayerStatementRule || ((rule instanceof CSSMediaRule || rule instanceof CSSLayerBlockRule) && [...rule.cssRules].every(isScoped));
      let ruleCount = 0;
      const escaped = [];
      for (const { source, scoped } of sheets) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(scoped);
        document.adoptedStyleSheets = [sheet];
        ruleCount += sheet.cssRules.length;
        if (![...sheet.cssRules].every(isScoped) || getComputedStyle(chrome).color !== plain) escaped.push({ source, scoped });
      }
      return { ruleCount, escaped };
    })(${JSON.stringify(sheets)})`)) as { ruleCount: number; escaped: unknown[] };
    assert.deepEqual(read.escaped.slice(0, 5), [], `${read.escaped.length} sheets hold a rule for the page around the document`);
    assert.ok(read.ruleCount > sheets.length / 4, `the sources give the browser rules to read (${read.ruleCount})`);
  } finally {
    await page.close();
  }
});

test("a document longer than the body cell scrolls its last line into view", async () => {
  const viewer = await loadViewer(React as unknown as Record<string, unknown>);
  const paragraphs = Array.from({ length: 120 }, (_, i) => `Paragraph ${i + 1} of the incident write-up.`).join("\n\n");
  const rendered = viewer.renderMarkdownCD(`# Incident review\n\n${paragraphs}\n\nEnd of document.\n`, SCOPE, "Incident review");
  const markup = getContainerMarkup(rendered);
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  try {
    await setViewerPage(page, await getScreenCss(), markup);
    // string form → the page runs it as written (no transpiler helpers it lacks)
    const reach = await page.evaluate(`(() => {
      const wrap = document.querySelector(".doc-fs-body-wrap");
      wrap.scrollTop = wrap.scrollHeight;
      const last = Array.from(wrap.querySelectorAll("p")).at(-1).getBoundingClientRect();
      const cell = wrap.getBoundingClientRect();
      return { isLastInCell: last.top >= cell.top && last.bottom <= cell.bottom, text: document.elementFromPoint(last.left + 4, last.top + last.height / 2)?.textContent?.trim() };
    })()`);
    assert.deepEqual(reach, { isLastInCell: true, text: "End of document." });
  } finally {
    await page.close();
  }
});
