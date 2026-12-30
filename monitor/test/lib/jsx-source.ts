// JSX-source probes shared by the suites that scan the client source (public/src) as text, with no browser.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import ts from "typescript";

/**
 * Every file under `dir`, at any depth, whose name ends in one of `extensions`, as an absolute
 * path. The one walk of the client source tree for the suites that scan it.
 */
export function listSourceFiles(dir: string, extensions: readonly string[]): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return listSourceFiles(path, extensions);
    return extensions.some((extension) => entry.name.endsWith(extension)) ? [path] : [];
  });
}

/** Every .jsx file under `dir`, at any depth, as an absolute path. */
export function listJsx(dir: string): string[] {
  return listSourceFiles(dir, [".jsx"]);
}

/** The files that make up one page, as absolute paths: `entry`, then every file of its folder, at any depth, that it imports, directly or through another, however the path is written. */
export function listPageFiles(entry: string): string[] {
  const folder = dirname(entry) + sep;
  const files = new Set([entry]);
  // a set hands out what is added while it is walked
  for (const file of files) {
    for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf8")).importedFiles) {
      const path = resolve(dirname(file), fileName.replace(/\.js$/, ".jsx"));
      if (fileName.startsWith(".") && path.startsWith(folder)) files.add(path);
    }
  }
  return [...files];
}

/** The opening tag that starts at `from` — up to the first `>` outside a {…} expression and outside a quoted string. */
export function readOpeningTag(source: string, from: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < source.length; i++) {
    const char = source[i]!;
    if (quote) {
      if (char === quote && source[i - 1] !== "\\") quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
    else if (char === ">" && depth === 0) return source.slice(from, i + 1);
  }
  throw new Error(`unterminated tag at offset ${from}`);
}
