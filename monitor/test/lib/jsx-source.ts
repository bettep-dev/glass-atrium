// JSX-source probes shared by the suites that scan the client source (public/src) as text, with no browser.

import { readdirSync } from "node:fs";
import { resolve } from "node:path";

/** Every .jsx file under `dir`, at any depth, as an absolute path. */
export function listJsx(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return listJsx(path);
    return entry.name.endsWith(".jsx") ? [path] : [];
  });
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
