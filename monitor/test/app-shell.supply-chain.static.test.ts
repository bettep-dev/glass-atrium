// App-shell supply chain — the shell loads only same-origin files, each pinned by bytes, and the CSP allows exactly that set.
// Runner: npx tsx --test test/app-shell.supply-chain.static.test.ts
//
// Browserless and offline: markup + sidecar + bytes on disk. Whether the pinned bytes still load,
// and whether every screen runs under the policy, is app-shell.csp.e2e.test.ts.

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { parse as parseHtml, type HTMLElement } from "node-html-parser";

const PUBLIC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
const VENDOR_ROOT = resolve(PUBLIC_ROOT, "assets", "vendor");
const PATH = {
  INDEX: resolve(PUBLIC_ROOT, "index.html"),
  TAILWIND_PROVENANCE: resolve(VENDOR_ROOT, "tailwindcss-play-cdn.provenance.json"),
  TAILWIND_LOADER: resolve(PUBLIC_ROOT, "tailwind-runtime-loader.js"),
  QR_PROVENANCE: resolve(VENDOR_ROOT, "qrcode-generator.provenance.json"),
  NPM_SIDECAR: resolve(VENDOR_ROOT, "npm", "vendor-assets.json"),
  NOTICES: resolve(VENDOR_ROOT, "THIRD-PARTY-NOTICES.md"),
  LOCKFILE: resolve(PUBLIC_ROOT, "..", "package-lock.json"),
  QR_INSTALLED: resolve(PUBLIC_ROOT, "..", "node_modules", "qrcode-generator", "dist", "qrcode.js"),
};

// served prefix of the npm copies → a shell asset under it must be a file the sidecar lists
const NPM_PREFIX = "assets/vendor/npm/";

interface NpmSidecarEntry {
  package: string;
  version: string;
  license: string;
  tarball_integrity: string;
  files: Record<string, string>;
}

interface TailwindProvenance {
  version: string;
  source_url: string;
  bundle_file: string;
  bundle_sha256: string;
  bundle_bytes: number;
  license: string;
}

const html = readFileSync(PATH.INDEX, "utf8");
const root = parseHtml(html);
const scripts = root.querySelectorAll("script");
const scriptSrcs = scripts.map((node) => node.getAttribute("src") ?? "").filter((src) => src !== "");
const inlineScripts = scripts.filter((node) => !node.hasAttribute("src"));
const npmSidecar = JSON.parse(readFileSync(PATH.NPM_SIDECAR, "utf8")) as { packages: NpmSidecarEntry[] };

/** Served path (under NPM_PREFIX) → sha256 the sidecar pins, for every listed file. */
const npmFiles = new Map(
  npmSidecar.packages.flatMap((entry) =>
    Object.entries(entry.files).map(([file, sha]): [string, string] => [`${entry.package}@${entry.version}/${basename(file)}`, sha]),
  ),
);

function getCspMeta(): HTMLElement {
  const metas = root.querySelectorAll("meta").filter((node) => node.getAttribute("http-equiv")?.toLowerCase() === "content-security-policy");
  assert.equal(metas.length, 1, `index.html carries ${metas.length} CSP meta tags — expected exactly one`);
  return metas[0];
}

/** directive name → source tokens, from the meta's content attribute */
function getDirectives(): Map<string, string[]> {
  const content = getCspMeta().getAttribute("content") ?? "";
  const entries = content
    .split(";")
    .map((part) => part.trim().split(/\s+/))
    .filter((tokens) => tokens[0] !== "")
    .map(([name, ...sources]): [string, string[]] => [name.toLowerCase(), sources]);
  return new Map(entries);
}

function getStylesheetHrefs(): string[] {
  return root.querySelectorAll('link[rel="stylesheet"]').map((node) => node.getAttribute("href") ?? "");
}

/** The page-relative path a same-origin href or src names, query dropped. */
function getServedPath(ref: string): string {
  return ref.replace(/^\//, "").split("?")[0];
}

/** Each @font-face url() of a same-origin stylesheet the shell links, as a path under public/. */
function getFaceFiles(href: string): string[] {
  const sheet = resolve(PUBLIC_ROOT, getServedPath(href));
  const css = readFileSync(sheet, "utf8");
  const blocks = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
  return blocks.flatMap((block) => [...block.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/g)].map((match) => relative(PUBLIC_ROOT, resolve(dirname(sheet), match[2]))));
}

function sha(algorithm: "sha256" | "sha384", bytes: Buffer, encoding: "hex" | "base64"): string {
  return createHash(algorithm).update(bytes).digest(encoding);
}

function getInlineHashSource(node: HTMLElement): string {
  return `'sha256-${createHash("sha256").update(node.rawText, "utf8").digest("base64")}'`;
}

describe("the shell loads nothing from another origin", () => {
  test("every script and stylesheet is a same-origin path", () => {
    const refs = [...scriptSrcs, ...getStylesheetHrefs(), ...root.querySelectorAll("link").map((node) => node.getAttribute("href") ?? "")];
    assert.deepEqual(refs.filter((ref) => /^(https?:)?\/\//.test(ref)), []);
  });

  // public/dist is the esbuild output, written by `npm run build:client` → absent from a fresh checkout by design
  test("every script and stylesheet the shell names is a file under public/", () => {
    const refs = [...scriptSrcs, ...getStylesheetHrefs()].map(getServedPath).filter((path) => !path.startsWith("dist/"));
    assert.deepEqual(refs.filter((path) => !existsSync(resolve(PUBLIC_ROOT, path))), []);
  });

  // the server answers each request for a file by its content (an entity tag, no age) → a value kept by hand on a link only goes stale
  test("no stylesheet link carries a value of its own beside the file it names", () => {
    assert.deepEqual(getStylesheetHrefs().filter((href) => /[?#]/.test(href)), []);
  });

  // the plugin's own caching, as the app registers it (src/server/app.ts) → tried on a folder whose bytes can change
  test("each link to a stylesheet of the page's own is answered 'not modified' until the file's bytes change, then sent anew", async (t) => {
    const folder = mkdtempSync(join(tmpdir(), "shell-sheets-"));
    const app = Fastify({ logger: false });
    await app.register(fastifyStatic, { root: folder, prefix: "/styles/" });
    t.after(async () => {
      await app.close();
      rmdirSync(folder);
    });
    for (const href of getStylesheetHrefs().filter((one) => one.startsWith("styles/"))) {
      const file = join(folder, basename(getServedPath(href)));
      const get = (headers = {}) => app.inject({ method: "GET", url: `/${href}`, headers });
      writeFileSync(file, "/* first */");
      const first = await get();
      const held = { "if-none-match": String(first.headers.etag) };
      const again = await get(held);
      writeFileSync(file, "/* changed since */");
      const changed = await get(held);
      unlinkSync(file);

      assert.deepEqual([first.statusCode, again.statusCode, changed.statusCode, changed.body], [200, 304, 200, "/* changed since */"], href);
    }
  });

  test("a script carrying an integrity attribute names the sha384 of the bytes on disk", () => {
    const pinned = scripts.filter((node) => node.hasAttribute("integrity"));
    assert.ok(pinned.length >= 10, `only ${pinned.length} scripts carry an integrity attribute`);
    const drifted = pinned
      .map((node) => ({ src: node.getAttribute("src") ?? "", integrity: node.getAttribute("integrity") }))
      .filter(({ src, integrity }) => integrity !== `sha384-${sha("sha384", readFileSync(resolve(PUBLIC_ROOT, getServedPath(src))), "base64")}`);
    assert.deepEqual(drifted, []);
  });
});

describe("the npm copies are the files their sidecar pins", () => {
  test("each listed file's bytes match its sha256", () => {
    const drifted = [...npmFiles].filter(([path, pinned]) => sha("sha256", readFileSync(resolve(VENDOR_ROOT, "npm", path)), "hex") !== pinned);
    assert.deepEqual(drifted.map(([path]) => path), []);
  });

  test("every entry records the integrity of the tarball it was copied from", () => {
    assert.deepEqual(npmSidecar.packages.filter((entry) => !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.tarball_integrity)).map((entry) => entry.package), []);
  });

  test("no file sits under assets/vendor/npm/ that the sidecar does not list", () => {
    const onDisk = (readdirSync(resolve(VENDOR_ROOT, "npm"), { recursive: true, withFileTypes: true }) as import("node:fs").Dirent[])
      .filter((dirent) => dirent.isFile())
      .map((dirent) => relative(resolve(VENDOR_ROOT, "npm"), resolve(dirent.parentPath, dirent.name)))
      .filter((path) => path !== "vendor-assets.json");
    assert.deepEqual(onDisk.filter((path) => !npmFiles.has(path)), []);
  });

  test("every npm copy the shell loads is a listed file", () => {
    const shellPaths = [...scriptSrcs, ...getStylesheetHrefs()].map(getServedPath).filter((path) => path.startsWith(NPM_PREFIX));
    assert.ok(shellPaths.length >= 10, `the shell loads only ${shellPaths.length} npm copies`);
    assert.deepEqual(shellPaths.filter((path) => !npmFiles.has(path.slice(NPM_PREFIX.length))), []);
  });

  test("the notices name each package with its version and license", () => {
    const rows = readFileSync(PATH.NOTICES, "utf8").split("\n").filter((line) => line.startsWith("|"));
    const missing = npmSidecar.packages.filter(
      (entry) => !rows.some((row) => row.includes(`\`${entry.package}\``) && row.includes(entry.version) && row.includes(entry.license)),
    );
    assert.deepEqual(missing.map((entry) => entry.package), []);
  });
});

describe("the shell CSP allows exactly the scripts the shell runs", () => {
  test("the policy precedes every script — a meta CSP governs only what follows it", () => {
    getCspMeta();
    assert.ok(html.indexOf('http-equiv="Content-Security-Policy"') < html.indexOf("<script"), "CSP meta sits after a <script>");
  });

  test("script-src is self and each inline script by its current hash", () => {
    const expected = ["'self'", ...inlineScripts.map(getInlineHashSource)];
    assert.ok(inlineScripts.length > 0, "no inline script found — the hash arm would be vacuous");
    assert.deepEqual([...(getDirectives().get("script-src") ?? [])].sort(), [...expected].sort());
  });

  test("plugins are off and <base> cannot re-root the self-relative scripts", () => {
    const directives = getDirectives();
    assert.deepEqual(directives.get("object-src"), ["'none'"]);
    assert.deepEqual(directives.get("base-uri"), ["'self'"]);
  });

  test("an injected script cannot send queue text to another origin by fetch or form post", () => {
    const directives = getDirectives();
    assert.deepEqual(directives.get("connect-src"), ["'self'"]);
    assert.deepEqual(directives.get("form-action"), ["'self'"]);
  });
});

describe("the shell CSP refuses every fetch kind it does not name", () => {
  test("default-src is 'none' — a fetch kind with no directive of its own loads nothing", () => {
    assert.deepEqual(getDirectives().get("default-src"), ["'none'"]);
  });

  // the viewer's Tailwind runtime, mermaid's SVG and document bodies write <style> elements at run time → no hash can name them
  test("style-src is self, and inline for the style elements written at run time", () => {
    assert.deepEqual([...(getDirectives().get("style-src") ?? [])].sort(), ["'self'", "'unsafe-inline'"]);
  });

  test("images come only from this origin and from the data: and blob: URLs the page builds itself", () => {
    assert.deepEqual([...(getDirectives().get("img-src") ?? [])].sort(), ["'self'", "blob:", "data:"]);
  });

  test("fonts come only from this origin", () => {
    assert.deepEqual(getDirectives().get("font-src"), ["'self'"]);
  });

  test("every face a linked stylesheet names is a pinned npm copy", () => {
    const faces = getStylesheetHrefs().flatMap(getFaceFiles);
    assert.ok(faces.length > 0, "the linked stylesheets name no @font-face url — the check would be vacuous");
    const prefix = `public/${NPM_PREFIX}`;
    assert.deepEqual(faces.filter((face) => !(`public/${face}`.startsWith(prefix) && npmFiles.has(face.slice(NPM_PREFIX.length)))), []);
  });
});

describe("the Tailwind runtime is the vendored file its sidecar pins", () => {
  const provenance = JSON.parse(readFileSync(PATH.TAILWIND_PROVENANCE, "utf8")) as TailwindProvenance;

  test("the bytes on disk are the bytes the sidecar pins", () => {
    const bytes = readFileSync(resolve(VENDOR_ROOT, provenance.bundle_file));
    assert.equal(bytes.length, provenance.bundle_bytes, "byte count vs sidecar");
    assert.equal(createHash("sha256").update(bytes).digest("hex"), provenance.bundle_sha256, "sha256 vs sidecar");
  });

  // the shell styles itself from the static tailwind.css; the runtime starts only when the document viewer asks the loader
  test("the shell links the static CSS, loads the loader instead of the runtime, and the loader names that file", () => {
    assert.ok(getStylesheetHrefs().includes("styles/tailwind.css"), "index.html does not link styles/tailwind.css");
    assert.ok(scriptSrcs.includes("tailwind-runtime-loader.js"), "index.html does not load tailwind-runtime-loader.js");
    assert.deepEqual(scriptSrcs.filter((src) => src.includes("tailwindcss")), []);
    assert.match(readFileSync(PATH.TAILWIND_LOADER, "utf8"), new RegExp(`"assets/vendor/${provenance.bundle_file.replace(/\./g, "\\.")}"`));
  });

  test("the sidecar's file name, source URL and notice agree on one version", () => {
    assert.ok(provenance.bundle_file.includes(provenance.version), "bundle_file names another version");
    assert.ok(provenance.source_url.endsWith(`/${provenance.version}`), "source_url names another version");
    const notice = readFileSync(PATH.NOTICES, "utf8")
      .split("\n")
      .find((line) => line.includes("`tailwindcss`") && line.includes("|"));
    assert.ok(notice?.includes(provenance.version) && notice.includes(provenance.license), "THIRD-PARTY-NOTICES.md has no matching tailwindcss row");
  });
});

describe("the QR encoder is the unmodified package file its sidecar pins", () => {
  const provenance = JSON.parse(readFileSync(PATH.QR_PROVENANCE, "utf8")) as TailwindProvenance & { tarball_integrity: string };
  const bytes = readFileSync(resolve(VENDOR_ROOT, provenance.bundle_file));

  test("the bytes on disk are the bytes the sidecar pins", () => {
    assert.equal(bytes.length, provenance.bundle_bytes, "byte count vs sidecar");
    assert.equal(createHash("sha256").update(bytes).digest("hex"), provenance.bundle_sha256, "sha256 vs sidecar");
  });

  test("the copy is the file npm installed from the tarball the lockfile resolved", () => {
    const lock = JSON.parse(readFileSync(PATH.LOCKFILE, "utf8")) as { packages: Record<string, { version: string; integrity: string }> };
    const entry = lock.packages["node_modules/qrcode-generator"];
    assert.equal(entry?.version, provenance.version, "lockfile version vs sidecar");
    assert.equal(entry?.integrity, provenance.tarball_integrity, "lockfile integrity vs sidecar");
    assert.ok(bytes.equals(readFileSync(PATH.QR_INSTALLED)), "vendored copy differs from node_modules/qrcode-generator/dist/qrcode.js");
  });

  test("the shell loads that file before the screens, from its own origin", () => {
    const at = scriptSrcs.indexOf(`assets/vendor/${provenance.bundle_file}`);
    assert.ok(at !== -1, `index.html does not load assets/vendor/${provenance.bundle_file}`);
    assert.ok(at < scriptSrcs.indexOf("dist/screens/remote-access.js"), "the encoder loads after the screen that draws with it");
  });

  test("the notice names the same version and license", () => {
    const notice = readFileSync(resolve(VENDOR_ROOT, "THIRD-PARTY-NOTICES.md"), "utf8")
      .split("\n")
      .find((line) => line.includes("`qrcode-generator`") && line.includes("|"));
    assert.ok(notice?.includes(provenance.version) && notice.includes(provenance.license), "THIRD-PARTY-NOTICES.md has no matching qrcode-generator row");
  });
});

// the development builds run extra checks on every render and are ~11x the bytes → the shell ships the production builds
describe("the shell loads React's production builds", () => {
  test("react and react-dom come from their umd production.min files", () => {
    assert.ok(scriptSrcs.includes(`${NPM_PREFIX}react@18.3.1/react.production.min.js`), "react production build not loaded");
    assert.ok(scriptSrcs.includes(`${NPM_PREFIX}react-dom@18.3.1/react-dom.production.min.js`), "react-dom production build not loaded");
  });

  test("no development build of any library is loaded", () => {
    assert.deepEqual(scriptSrcs.filter((src) => /\.development\.js$/.test(src)), []);
  });
});
