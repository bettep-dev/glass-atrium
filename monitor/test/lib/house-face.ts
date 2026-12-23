// The house face text-measuring chromium e2e suites lay out in, so macOS and the Linux runner measure one font:
// the font stylesheet public/index.html links (styles/fonts.css over the vendored faces), set with unhinted glyph advances.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type LaunchOptions, type Page } from "playwright";

const PUBLIC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "public");
const INDEX_HTML = resolve(PUBLIC_ROOT, "index.html");

// hand-built pages have no server behind them → the stylesheet and its faces are answered from public/ under one made-up origin
const FACE_ORIGIN = "https://house-face.test";

// Linux chromium hints glyph advances to whole pixels → one face sets wider there than on macOS; unhinted, both set the font's own advances
const FONT_ARGS = ["--font-render-hinting=none"];

const HOUSE_FACE_URL = `${FACE_ORIGIN}/${getHouseFaceHref()}`;

const routedPages = new WeakSet<Page>();

/** A headless chromium that sets text with the font's own advances on every host; `options` adds to the launch, its `args` after the font's. */
export function createBrowser(options: LaunchOptions = {}): Promise<Browser> {
  return chromium.launch({ headless: true, ...options, args: [...FONT_ARGS, ...(options.args ?? [])] });
}

/** Links the app's house face into a hand-built page and resolves once every face its laid-out text uses has loaded. */
export async function setHouseFace(page: Page): Promise<void> {
  if (!routedPages.has(page)) {
    routedPages.add(page);
    // a face is a cross-origin font fetch → CORS mode, so the answer carries an allow-origin header
    await page.route(`${FACE_ORIGIN}/**`, (route) =>
      route.fulfill({
        path: resolve(PUBLIC_ROOT, decodeURIComponent(new URL(route.request().url()).pathname.slice(1))),
        headers: { "Access-Control-Allow-Origin": "*" },
      }),
    );
  }
  await page.addStyleTag({ url: HOUSE_FACE_URL });
  // a layout read starts the load of each face the text uses → fonts.ready settles on all of them
  await page.evaluate(async () => {
    void document.body.offsetWidth;
    await document.fonts.ready;
  });
}

function getHouseFaceHref(): string {
  const href = /<link rel="stylesheet" href="([^"]*fonts\.css)"/i.exec(readFileSync(INDEX_HTML, "utf8"))?.[1];
  if (!href) throw new Error(`no fonts.css stylesheet link in ${INDEX_HTML}`);
  return href.replace(/^\//, "");
}
