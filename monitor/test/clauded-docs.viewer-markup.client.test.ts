// What a managed document's markup keeps once the viewer has rendered it, and where its styles can paint.
// The render chain is the shipped one: marked (md) → DOMPurify with the viewer's config → DOMParser → element tree.
//
// Runner: npx tsx --test test/clauded-docs.viewer-markup.client.test.ts

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import DOMPurify from "isomorphic-dompurify";
import { marked } from "marked";
import React from "react";
import { chromium, type Browser, type Page } from "playwright";
import { collectText, createReactStub, findNodes, loadScreenModule, renderScreen } from "./lib/render-screen.js";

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
function getContainerMarkup(rendered: NonNullable<Rendered>): string {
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
      const rendered = viewer.htmlToReactCD(overlay.html, SCOPE);
      assert.ok(rendered, "the body rendered");
      const markup = getContainerMarkup(rendered);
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
  await page.route("**/*", (route) => {
    const { pathname } = new URL(route.request().url());
    return route.fulfill(pathname === "/" ? { contentType: "text/html", body: html } : { path: resolve(PUBLIC_ROOT, `.${pathname}`) });
  });
  await page.goto(VIEWER_URL);
  return page;
}

async function startStyleRuntime(page: Page): Promise<void> {
  await page.evaluate("window.ensureDocTailwind()");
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
  { name: "utilities, a group, a peer and the container component", html: `<body class="p-8 group">${MARK}<p class="container peer flex">Text</p><p class="peer-hover:p-2 group-hover:p-2 *:p-2 before:p-2">Text</p></body>` },
];

describe("a document's classes style nothing around the viewer's body cell", () => {
  for (const { name, html } of classDocuments) {
    test(name, async () => {
      const viewer = await loadViewer(React as unknown as Record<string, unknown>);
      const rendered = viewer.htmlToReactCD(html, SCOPE);
      assert.ok(rendered, "the body rendered");
      const page = await openShippedPage(getContainerMarkup(rendered));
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
      '<h2 id="heading">Findings</h2><div id="grid" class="grid grid-cols-3">Cells</div><div id="column" class="container">Text</div>' +
      '<ul class="[&>li]:pl-[7px] space-y-4"><li>First</li><li id="item">Second</li></ul>' +
      '<p id="wide" class="min-[900px]:pt-[9px] max-[900px]:hidden md:pb-[4px]">Text</p><p id="card" class="card pt-[5px]">Text</p></body>',
    SCOPE,
  );
  assert.ok(rendered, "the body rendered");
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
      wide: ["9px", "4px", "block"],
      cardTop: "3px",
    });
  } finally {
    await page.close();
  }
});

// pieces of class names whose joins decide what a rule selects and where it ends
const CLASS_PIECES = {
  variant: ["", "", "md:", "hover:", "*:", "group-hover:", "has-[", "group-[", "peer-[", "data-[", "supports-[", "min-[", "[&", "[", "[@media", "[@keyframes_spin]:", "[@supports"],
  inner: ["", "&", "_&", ":not(&)", ":hover", "_p", ",", ",*", "*", ">*", "(", ")", "[", "]", "'", '"', "/*", "*/", "\\", "}", "{", "x", "=a", "\u00a0"],
  close: ["]:", "]:", "]/side:", ")]:", "']:", ":", "/**/]:"],
  base: ["hidden", "container", "p-2", "!flex", "sr-only", "space-y-2", "w-[", "[--x:", "[color:", "bg-[url(", "content-["],
  value: ["1px", "red", "/*'*/", '/*"*/', "}", "{", ";", "*", "*{color:red", "'", '"', "(", ")", ":not(&)", "\\", "url(", "\u00a0", ","],
  end: ["]", "]", ")]", "']", '"]', "", "/*'*/]"],
};

test("whatever class names the page holds, the style runtime writes rules for the document alone", async () => {
  const { variant, inner, close, base, value, end } = CLASS_PIECES;
  const names = getSources(4000, (pick, next) => {
    const many = (pieces: string[], most: number): string => Array.from({ length: next(most) }, () => pick(pieces)).join("");
    const lead = pick(variant);
    const head = lead.endsWith(":") || lead === "" ? lead : `${lead}${many(inner, 5)}${pick(close)}`;
    const tail = pick(base);
    return `${head}${/[[(:]$/.test(tail) ? `${tail}${many(value, 6)}${pick(end)}` : tail}`;
  });
  const page = await openShippedPage(`<div class="${SCOPE}">${MARK}</div>`);
  try {
    // on the page itself, not in the container: a diagram's labels stand there while mermaid draws them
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

// pieces of CSS whose joins decide where a string, a url(), a name or a block ends
const CSS_PIECES = {
  lead: ["", " ", "a: ", "--x: ", "--x.a", "--x", "--", "a", ":not(&), a", "@media all ", "@layer a;"],
  joint: ["", "1", "1.", ".5", "1e+", "-", "<!--", "-->", "#", "@", "/", "\\", "\\ ", "/* c */", "\u00a0"],
  name: ["", "url(", "URL(", "ur/* c */l(", "u\\72l(", "\\75 r\\6c (", "\\75 r\\6c\u00a0(", "x(", ":hover, "],
  gap: ["", " ", "\n", "\t", "\u00a0", "\u2003", " ".repeat(300), "/* c */", "x"],
  tail: ['"', "'", "(", ")", "{", "}", ";", ",", "\n", '"\\41\n', " ", "a: ", " ) ", '" ', "* { color: red }", "} * { color: red }", ":not(&) { color: red }"],
  end: [" }", ") }", '" }', '") }', '" ) }', "' }", "} }"],
};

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
  const { lead, joint, name, gap, tail, end } = CSS_PIECES;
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
  assert.ok(rendered, "the body rendered");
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
