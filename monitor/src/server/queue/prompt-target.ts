// What a permission-prompt item may show of a call's target: which tools show one, the secret scan over the whole text, then
// the home-path cut and the length cap. Withheld text goes nowhere: not into the return value, an error or a log line.

import { getCwdSegments, getCwdTail } from "./cwd-tail.js";
import { INVISIBLE_CHARACTER } from "./envelope.js";
import { QueueRequestError } from "./errors.js";
import { assertTextsClean } from "./post-scan.js";

/** SCANNED_BYTES: a longer target is withheld unscanned · SHOWN_LENGTH: code points an item shows. */
export const TARGET_LIMIT = { SCANNED_BYTES: 64 * 1024, SHOWN_LENGTH: 300 } as const;

// the one list of tools whose target is shown; every other tool shows its name alone, plan approval's text included
const TARGET_FORM: ReadonlyMap<string, "text" | "path"> = new Map([
  ["Bash", "text"],
  ["AskUserQuestion", "text"],
  ["WebFetch", "text"],
  ["Read", "path"],
  ["Write", "path"],
  ["Edit", "path"],
  ["NotebookEdit", "path"],
]);

const MARK = "\uFFFD";
// controls but LF and tab, and lone surrogates: Postgres JSON refuses NUL and a lone surrogate
const UNSHOWABLE = /[^\n\t\P{Cc}]|\p{Cs}/gu;

export interface TargetDeps {
  /** The install's one scanner (relay-scan.ts → getSecretScannerPath). */
  scannerPath: string;
  homeDir: string;
}

export function hasShownTarget(tool: string): boolean {
  return TARGET_FORM.has(tool);
}

/**
 * The part of a call's target an item shows; null when it is withheld: no text reported, too long to scan, a credential
 * match, or a scan that could not run.
 */
export async function getShownTarget(tool: string, target: string | undefined, deps: TargetDeps): Promise<string | null> {
  if (target === undefined || Buffer.byteLength(target, "utf8") > TARGET_LIMIT.SCANNED_BYTES) return null;
  if (!(await isClean(target, deps.scannerPath))) return null;
  const cut = TARGET_FORM.get(tool) === "path" ? getPathCut(target, deps.homeDir) : getTextCut(target, deps.homeDir);
  return getDisplayText(cut, TARGET_LIMIT.SHOWN_LENGTH);
}

/** Caller text as a page shows it: an invisible, reordering or control character as a mark, then cut to `max` code points. */
export function getDisplayText(text: string, max: number): string {
  const points = [...text.replace(INVISIBLE_CHARACTER, MARK).replace(UNSHOWABLE, MARK)];
  return points.length <= max ? points.join("") : `${points.slice(0, max - 1).join("")}…`;
}

async function isClean(target: string, scannerPath: string): Promise<boolean> {
  try {
    await assertTextsClean(scannerPath, [target], "permission prompt target");
    return true;
  } catch (error) {
    if (error instanceof QueueRequestError) return false;
    throw error;
  }
}

function getPathCut(target: string, homeDir: string): string {
  if (target !== homeDir && !target.startsWith(`${homeDir}/`)) return target;
  return getHomeTail(target.slice(homeDir.length));
}

// ponytail: a path with an unescaped space inside a command is cut at the space → its later folders stay, the home directory never does
function getTextCut(target: string, homeDir: string): string {
  const home = homeDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const homePath = new RegExp(`(?:${home}|\\$HOME|\\$\\{HOME\\}|(?<![\\w/.-])~)(?![\\w.-])((?:/(?:\\\\.|[^\\s"'\`;|&<>(){}:,=\\\\])*)?)`, "g");
  return target.replace(homePath, (_match, rest: string) => getHomeTail(rest));
}

function getHomeTail(rest: string): string {
  const depth = getCwdSegments(rest).length;
  if (depth === 0) return "~";
  return `~/${depth > 2 ? "…/" : ""}${getCwdTail(rest)}`;
}
