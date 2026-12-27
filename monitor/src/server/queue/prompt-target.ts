// What a permission-prompt item may show of a call's target: which tools show one, the secret scan over the whole text, then
// the home-path cut and the length cap. Withheld text goes nowhere: not into the return value, an error or a log line.

import { getCwdSegments, getCwdTail } from "./cwd-tail.js";
import { INVISIBLE_CHARACTER, getStrippedText } from "./envelope.js";
import { QueueRequestError } from "./errors.js";
import { assertTextsClean } from "./post-scan.js";

/** SCANNED_BYTES: a longer target is withheld unscanned · SHOWN_LENGTH: code points an item shows. */
export const TARGET_LIMIT = { SCANNED_BYTES: 64 * 1024, SHOWN_LENGTH: 300 } as const;

/**
 * The one list of tools whose target is shown, and what the hook reports as it; every other tool shows its name alone, plan
 * approval's text included.
 * - program: a shell command's program name, never its arguments · path: the file · address · question: its text, the one form shown with its line breaks
 */
const TARGET_FORM: ReadonlyMap<string, "program" | "path" | "address" | "question"> = new Map([
  ["Bash", "program"],
  ["AskUserQuestion", "question"],
  ["WebFetch", "address"],
  ["Read", "path"],
  ["Write", "path"],
  ["Edit", "path"],
  ["NotebookEdit", "path"],
]);

// no space, quote, slash, "=" or operator → an argument, a setting or a path sent along is withheld, not cut
const PROGRAM_NAME = /^\w[\w.+-]{0,63}$/;

// a line end, an operator or a substitution → another program may run beside the first word's
const SECOND_PROGRAM = /[\n\r;&|`]|[$<>]\(/;

const MARK = "\uFFFD";
// controls and lone surrogates: Postgres JSON refuses NUL and a lone surrogate · inLines keeps LF and tab, inLine marks every line break
const UNSHOWABLE = { inLine: /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu, inLines: /[^\n\t\P{Cc}]|\p{Cs}/gu } as const;

/**
 * Credentials as a command line or an address carries them, which the scanner's table of tokens and assignments does not know.
 * - judged by place, not by value → a variable reference in that place is withheld too
 * - bounded repeats → a target at the scanned limit stays fast to judge
 */
const CREDENTIAL_PLACE: readonly RegExp[] = [
  // authorization or cookie header, in a command or in code
  /(?:authorization|cookie)[\\"'\]]*\s*[:=,]\s*\S/i,
  /\bbearer\s+[\w.~+/=$-]{8}/i,
  // address user info: a password, a lone user but ssh's fixed account, or the pair without a scheme
  /:(?:\\?\/){2}[^\s/:@]{0,256}:(?!\d{1,5}[/?#])[^\s@]{1,1024}@/,
  /(?<!ssh):(?:\\?\/){2}[^\s/?#@:]{1,1024}@/i,
  /(?:^|[\s"'=])[^\s/:@"'=]{1,256}:[^\s/@]{1,1024}@(?!sha\d)\w/,
  /[?&][\w-]{0,64}(?:signature|credential|sig|key|auth|pwd|pass|password|secret|token)=[^\s&]/i,
  // user option holding "name:password"; a "+" starts a time format
  /(?<![\w-])(?:-[a-zA-Z]{0,8}[uU]|--(?:proxy-)?user)[\s=]*(?!["']?\+)(?:["'][^"'\n]{0,256}|[^\s:]{0,256}):(?!\/\/)\S/,
  // long option, registry setting, variable or statement named for a secret
  /(?<![\w-])-[\w-]{0,64}(?:password|passwd|passphrase|pass|pwd|token|secret|credentials?|(?:api|access|secret|account|auth|private)[-_]?key)["']?(?:\s*=\s*|\s+)(?!-)\S/i,
  /(?<!\w)_(?:auth(?:token)?|password)["']?[\s=]+\S/i,
  /(?:password|passwd|passphrase|\w_pwd|\w_pass)["']?=["']?[^\s"'&=]/i,
  /\b(?:password|identified by)\s+'/i,
];

/** The one-letter password option of the commands that have one; the same letter means something else elsewhere, as in mkdir -p. */
const PASSWORD_OPTION: ReadonlyArray<{ command: RegExp; option: RegExp }> = [
  // joined only: after a space these read the word as a database or a file
  { command: /\b(?:mysql|mariadb|7z)/i, option: /(?<![\w-])-p\S/ },
  { command: /\b(?:sshpass|mongo\w*|login)\b/i, option: /(?<![\w-])-p\s*\S/ },
  { command: /\b(?:un)?zip\b/i, option: /(?<![\w-])-P\s*\S/ },
  { command: /\bredis-cli\b/i, option: /(?<![\w-])-a\s*\S/ },
  { command: /\bldap\w+\b/i, option: /(?<![\w-])-w\s*\S/ },
];

export interface TargetDeps {
  /** The install's one scanner (relay-scan.ts → getSecretScannerPath). */
  scannerPath: string;
  homeDir: string;
}

/** `too_long` → nothing was searched · `scan_unavailable` → the scanner could not run, so nothing says the text is clean. */
export type TextFinding = "clean" | "too_long" | "secret_shape" | "scan_unavailable";

export function hasShownTarget(tool: string): boolean {
  return TARGET_FORM.has(tool);
}

/**
 * The part of a call's target an item shows; null when it is withheld: no text reported, more than a program name for a shell
 * call, too long to scan, a credential match, text where a command line or an address carries a credential, or a scan that
 * could not run.
 */
export async function getShownTarget(tool: string, target: string | undefined, deps: TargetDeps): Promise<string | null> {
  if (target === undefined || Buffer.byteLength(target, "utf8") > TARGET_LIMIT.SCANNED_BYTES) return null;
  const form = TARGET_FORM.get(tool);
  if (form === "program" && !PROGRAM_NAME.test(target)) return null;
  const joined = getJoinedText(target);
  // a set → a text without such lines is scanned once
  if (hasCredentialPlace(joined) || !(await isClean([...new Set([target, joined])], deps.scannerPath))) return null;
  const cut = form === "path" ? getPathCut(target, deps.homeDir) : getTextCut(target, deps.homeDir);
  return getDisplayText(cut, TARGET_LIMIT.SHOWN_LENGTH, form === "question" ? "inLines" : "inLine");
}

/**
 * The one program a shell call's own input starts, never its arguments; null for every other tool, and when it is withheld:
 * no single program certain from the text alone, or as getShownTarget withholds.
 */
export async function getShownProgram(tool: string, { command }: Readonly<Record<string, unknown>>, deps: TargetDeps): Promise<string | null> {
  if (TARGET_FORM.get(tool) !== "program" || typeof command !== "string") return null;
  const text = command.trim();
  return SECOND_PROGRAM.test(text) ? null : getShownTarget(tool, text.split(/\s/, 1)[0], deps);
}

/**
 * The one search of a call's text for a credential, over all of `texts` in one scanner run, each as it stands and as the shell
 * joins its lines. A shape found is a trigger, and "clean" no proof that there is none.
 * @param texts - each judged on its own for a place that carries a credential; together at most SCANNED_BYTES, else nothing is searched
 */
export async function getTextFinding(texts: readonly string[], scannerPath: string): Promise<TextFinding> {
  if (texts.reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0) > TARGET_LIMIT.SCANNED_BYTES) return "too_long";
  const joined = texts.map(getJoinedText);
  if (joined.some(hasCredentialPlace)) return "secret_shape";
  try {
    // a set → a text without such lines is scanned once
    await assertTextsClean(scannerPath, [...new Set([...texts, ...joined])], "a waiting call's text");
    return "clean";
  } catch (error) {
    if (!(error instanceof QueueRequestError)) throw error;
    return error.code === "secret_match" ? "secret_shape" : "scan_unavailable";
  }
}

/** Caller text as a page shows it: an invisible, reordering or control character as a mark, then cut to `max` code points; on one line unless `form` says otherwise. */
export function getDisplayText(text: string, max: number, form: keyof typeof UNSHOWABLE = "inLine"): string {
  const points = [...text.replace(INVISIBLE_CHARACTER, MARK).replace(UNSHOWABLE[form], MARK)];
  return points.length <= max ? points.join("") : `${points.slice(0, max - 1).join("")}…`;
}

/** As the shell reads it: a backslash at a line's end joins the next line; compatibility forms and invisible characters are gone first. */
function getJoinedText(text: string): string {
  return getStrippedText(text).replace(/\\\r?\n/g, "");
}

/** @param text - its lines already joined */
function hasCredentialPlace(text: string): boolean {
  if (CREDENTIAL_PLACE.some((place) => place.test(text))) return true;
  return PASSWORD_OPTION.some(({ command, option }) => {
    const start = text.search(command);
    return start !== -1 && option.test(text.slice(start));
  });
}

async function isClean(texts: readonly string[], scannerPath: string): Promise<boolean> {
  try {
    await assertTextsClean(scannerPath, texts, "permission prompt target");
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

// ponytail: a path with a space inside a question is cut at the space → its later folders stay, the home directory never does
function getTextCut(target: string, homeDir: string): string {
  const home = homeDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const homePath = new RegExp(`(?:${home}|(?<![\\w/.-])~)(?![\\w.-])((?:/[^\\s"'\`;|&<>(){}:,=\\\\]*)?)`, "g");
  return target.replace(homePath, (_match, rest: string) => getHomeTail(rest));
}

function getHomeTail(rest: string): string {
  const depth = getCwdSegments(rest).length;
  if (depth === 0) return "~";
  return `~/${depth > 2 ? "…/" : ""}${getCwdTail(rest)}`;
}
