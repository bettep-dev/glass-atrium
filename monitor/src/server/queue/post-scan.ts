// Session post secret check: a report's or decision's title, body and option text, and a session file's text, pass the install's one scanner
// (relay-scan.ts, the same table the relay check and the write hook read) before any row is written. A match refuses
// the post naming at most the pattern code, never the text; a scan that could not run refuses it too (fail-closed).

import { getComparableText, getStrippedText } from "./envelope.js";
import { QueueRequestError } from "./errors.js";
import { type ScanSource, scanText } from "./relay-scan.js";
import type { PostItemBody } from "./schemas.js";

/** Every text field of a post a session wrote; a secret-approval post carries none (the server writes its text). */
export function getPostTexts(body: PostItemBody): string[] {
  if (body.kind === "secret-approval") return [];
  const options = body.kind === "decision" ? body.options.flatMap((option) => [option.label, option.pros, option.cons]) : [];
  return [body.title, body.body, ...options];
}

/** How a scan reads its text: `every` form the relay check reads, or the `raw` text alone (a PDF's bytes); and the bounds it runs in. */
export interface ScanOptions extends Pick<ScanSource, "timeoutMs" | "isFile"> {
  forms?: "every" | "raw";
}

/**
 * Scans the texts in one scanner run, by default in every form the relay check reads (raw, normalized, normalized and case-folded).
 * @throws QueueRequestError 422 secret_match (with the pattern code when the scanner named one) · 503 scan_unavailable
 */
export async function assertTextsClean(scannerPath: string, texts: readonly string[], subject: string, options: ScanOptions = {}): Promise<void> {
  if (texts.length === 0) return;
  const joined = texts.join("\n");
  const scanned = options.forms === "raw" ? joined : [joined, getStrippedText(joined), getComparableText(joined)].join("\n");
  const scan = await scanText(scannerPath, scanned, { route: "post", timeoutMs: options.timeoutMs, isFile: options.isFile });
  if (scan.verdict === "match") {
    throw new QueueRequestError(422, "secret_match", `${subject} matches a credential pattern — nothing was stored`, scan.pattern === null ? {} : { pattern: scan.pattern });
  }
  if (scan.verdict === "unavailable") {
    throw new QueueRequestError(503, "scan_unavailable", `the secret scan could not run — ${subject} was not stored`);
  }
}
