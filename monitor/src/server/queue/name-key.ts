// Session name key: the one form every server comparison of session names reads. Names stay stored and shown as written.

import { readFileSync } from "node:fs";

import { INVISIBLE_CHARACTER, getStrippedText } from "./envelope.js";

const SEPARATOR = String.raw`[\p{White_Space}\p{P}\p{S}]`;
const SEPARATOR_RUN = new RegExp(`${SEPARATOR}+`, "gu");
const SEPARATOR_CHARACTER = new RegExp(`^${SEPARATOR}$`, "u");
const INVISIBLE_ONE = new RegExp(`^${INVISIBLE_CHARACTER.source}$`, "u");
// Co-located UTS #39 data (confusables.provenance.json pins it), copied into dist by build:assets; read once at module init
const PROTOTYPE = getPrototypes(new URL("./confusables.json", import.meta.url));

/** getFoldedName → per-character confusable skeleton → lower case. */
export function getNameKey(text: string): string {
  return Array.from(getFoldedName(text), (char) => PROTOTYPE.get(char) ?? char).join("").toLowerCase();
}

/** The key before its skeleton step: NFKC + invisible strip (getStrippedText) → full case fold + NFKC → separator runs to one space, trimmed. */
export function getFoldedName(text: string): string {
  const folded = getStrippedText(text).toUpperCase().toLowerCase().normalize("NFKC");
  return folded.replace(SEPARATOR_RUN, " ").trim();
}

/** A character steps 1-4 can hand to the skeleton step: NFKC-stable, visible, no separator → the data holds only these. */
export function canReachSkeleton(char: string): boolean {
  return char.normalize("NFKC") === char && !INVISIBLE_ONE.test(char) && !SEPARATOR_CHARACTER.test(char);
}

// A corrupt data file fails the server at start, never a silent identity skeleton
function getPrototypes(url: URL): ReadonlyMap<string, string> {
  const parsed: unknown = JSON.parse(readFileSync(url, "utf8"));
  const entries = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? Object.entries(parsed) : [];
  if (entries.length === 0 || entries.some(([, prototype]) => typeof prototype !== "string")) {
    throw new Error(`confusables data invalid: expected a non-empty object of strings (${url.pathname})`);
  }
  return new Map(entries as Array<[string, string]>); // every value checked to be a string just above
}
