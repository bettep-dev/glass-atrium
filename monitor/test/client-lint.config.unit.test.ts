// What the client lint (eslint.config.mjs → `npm run lint`) reports on a public/src script: a bare name no script
// declares, a hook behind a condition under the per-file hook aliases, and a `window.<Name>` outside the declared
// cross-file contract. Each case lints a snippet under a public/src path with the real config.
//
// Runner: npx tsx --test test/client-lint.config.unit.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { ESLint } from "eslint";

const MONITOR_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const eslint = new ESLint({ cwd: MONITOR_ROOT });

// a path no WINDOW_GLOBALS entry names → the file owns no global
const SCREEN = "public/src/screens/example.jsx";

async function getFindings(code: string, filePath = SCREEN): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: resolve(MONITOR_ROOT, filePath) });
  assert.ok(result, "precondition: the config covers the path");
  return result.messages.map((message) => `${message.ruleId}: ${message.message}`);
}

test("a bare name is read only when the browser, React or ReactDOM defines it", async () => {
  assert.deepEqual(await getFindings("const { useState: useStateX } = React;\nReactDOM.createRoot(document.body);\nuseStateX;\n"), []);

  const findings = await getFindings("function Row() { return UI.Card; }\nRow();\n");
  assert.deepEqual(findings, ["no-undef: 'UI' is not defined."]);
});

test("a hook called behind a condition is reported under an aliased hook name", async () => {
  const code = [
    "const { useState: useStateX } = React;",
    "function Row({ isOpen }) {",
    "  if (isOpen) useStateX(0);",
    "  return <div />;",
    "}",
    "window.ScreenExample = Row;",
  ].join("\n");
  const findings = await getFindings(code);
  assert.ok(findings.some((finding) => finding.startsWith("react-hooks/rules-of-hooks:")), findings.join("\n"));
});

test("a component used only as a JSX tag counts as used; an unused local is reported unless it starts with _", async () => {
  assert.deepEqual(await getFindings("function Row() { const { Card } = window.UI; return <Card />; }\nRow();\n"), []);
  assert.deepEqual(await getFindings("function f(text) { try { return JSON.parse(text); } catch (_e) { return null; } }\nf();\n"), []);

  const findings = await getFindings("function f() { const count = 1; return 2; }\nf();\n");
  assert.equal(findings.length, 1);
  assert.match(findings[0], /^no-unused-vars: 'count' is assigned a value but never used/);
});

test("window.<Name> is read only for a browser global or a declared cross-file global", async () => {
  const clean = "function f() { const { Card } = window.UI; return [Card, window.UI?.Icon, window.location.hash, window.Recharts]; }\nf();\n";
  assert.deepEqual(await getFindings(clean), []);

  for (const code of ["window.Typo.run();\n", "const { Typo } = window;\nTypo();\n", 'window["Typo"]();\n']) {
    const findings = await getFindings(code);
    assert.equal(findings.length, 1, code);
    assert.match(findings[0], /^monitor\/window-globals: window\.Typo is neither a browser global nor a cross-file global/);
  }
});

test("a name another parameter or local calls window is not the page's window", async () => {
  assert.deepEqual(await getFindings("function f(window) { return window.Typo; }\nf({});\n"), []);
});

test("a cross-file global is assigned only by the file the contract names", async () => {
  assert.deepEqual(await getFindings("window.UI = {};\n", "public/src/ui.jsx"), []);

  for (const code of ["window.UI = {};\n", "Object.assign(window, { UI: {} });\n", "delete window.UI;\n", "window.Recharts = null;\n"]) {
    const findings = await getFindings(code);
    assert.equal(findings.length, 1, code);
    assert.match(findings[0], /^monitor\/window-globals: window\.(UI|Recharts) is assigned here, but/);
  }
});

test("a file the contract names as a source has to assign the global", async () => {
  const findings = await getFindings("const UI = {};\nUI;\n", "public/src/ui.jsx");
  assert.equal(findings.length, 1);
  assert.match(findings[0], /^monitor\/window-globals: .* lists this file as the source of window\.UI, but the file never assigns it/);
});
