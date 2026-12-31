// Source contract over the Queue page's files in public/src/screens: images drawn with <img> only, no embedding element, no raw HTML.
// Read as a syntax tree, never evaluated → a word inside a string or a comment is no hit.
// Runner: npx tsx --test test/queue.source-contract.static.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { listPageFiles } from "./lib/jsx-source.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const PAGE_FILES = listPageFiles(fileURLToPath(new URL("../public/src/screens/queue.jsx", import.meta.url)));
const EMBEDDING_TAGS = new Set(["iframe", "object", "embed"]);
const RAW_HTML_NAMES = new Set(["dangerouslySetInnerHTML", "innerHTML"]);

test("the queue page creates no iframe, object or embed element and sets no raw HTML", () => {
  assert.deepEqual(PAGE_FILES.flatMap(getRawHtmlSites), []);
});

test("a page's files are what it imports from its folder and the folders below, each path read from the file that writes it, and nothing beside them", () => {
  const prefix = "queue-source-contract-";
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const sources = {
    "page/page.jsx": 'import "./parts/part.js";',
    "page/parts/part.jsx": 'import "../shared.js";\nimport "../../page-other/other.js";',
    "page/shared.jsx": "",
  };
  try {
    mkdirSync(path.join(root, "page/parts"), { recursive: true });
    for (const [name, source] of Object.entries(sources)) writeFileSync(path.join(root, name), source);

    const files = listPageFiles(path.join(root, "page/page.jsx"));

    assert.deepEqual(files.map((file) => path.relative(root, file)), Object.keys(sources));
  } finally {
    deleteTempDirectory(root, prefix);
  }
});

function getRawHtmlSites(filePath: string): string[] {
  const fileName = path.basename(filePath);
  const file = ts.createSourceFile(fileName, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
  const sites: string[] = [];
  const visit = (node: ts.Node): void => {
    const name = getElementName(node, file) ?? getPropertyName(node);
    if (name !== null) sites.push(`${name} in ${fileName} at line ${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return sites;
}

// a JSX tag, or a createElement call naming the tag as a string
function getElementName(node: ts.Node, file: ts.SourceFile): string | null {
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    const tag = node.tagName.getText(file);
    return EMBEDDING_TAGS.has(tag.toLowerCase()) ? tag : null;
  }
  if (!ts.isCallExpression(node) || !node.expression.getText(file).endsWith("createElement")) return null;
  const [tag] = node.arguments;
  return tag !== undefined && ts.isStringLiteralLike(tag) && EMBEDDING_TAGS.has(tag.text.toLowerCase()) ? tag.text : null;
}

// a JSX attribute, a property read or write, an element access by string, or an object key
function getPropertyName(node: ts.Node): string | null {
  const name =
    ts.isJsxAttribute(node) || ts.isPropertyAccessExpression(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)
      ? node.name
      : ts.isElementAccessExpression(node)
        ? node.argumentExpression
        : null;
  if (name === null || !(ts.isIdentifier(name) || ts.isStringLiteralLike(name))) return null;
  return RAW_HTML_NAMES.has(name.text) ? name.text : null;
}
