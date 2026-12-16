// Body format of a managed document: the allowed tokens and the file-extension mapping.
// monitor.documents has no format column; the stored path's extension is the format.

import type { DocFormatToken } from "../types/clauded-docs.js";
import type { PlainExtensionToken } from "./storage.js";

// format derives directly from which body field is provided; audience is a 2-value exposure bit.

export const ALLOWED_FORMATS: ReadonlySet<DocFormatToken> = new Set<DocFormatToken>([
  "html", "md", "yaml", "json", "txt",
]);

/**
 * file extension → DocFormatToken, the single SoT (no `format` DB column).
 * `.yml` also reads as yaml; new writes use `.yaml`. Unknown extension →
 * 'html' fallback (legacy-row defensive).
 */
export function formatFromPath(path: string): DocFormatToken {
  if (path.endsWith(".html")) return "html";
  if (path.endsWith(".md")) return "md";
  if (path.endsWith(".yaml") || path.endsWith(".yml")) return "yaml";
  if (path.endsWith(".json")) return "json";
  if (path.endsWith(".txt")) return "txt";
  return "html";
}

/**
 * DocFormatToken → file extension (no leading dot). html is excluded from the
 * input because computeHtmlPath handles it; callers branch before calling.
 */
export function plainExtensionFor(format: Exclude<DocFormatToken, "html">): PlainExtensionToken {
  return format;
}
