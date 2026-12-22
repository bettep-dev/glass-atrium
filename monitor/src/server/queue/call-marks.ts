// What a page must show of a held call, read from its bytes alone: every field in the order sent, every value of a name given
// twice, and each string as inert text whose hidden characters stand as marks and whose look-alike letters, and punctuation or
// symbols outside ASCII, are flagged.
// Stands alone, without the server or a Node API → a page in a browser reads a call by the same rules.
// Also the monitor's one tokenizer of JSON text and its one set of hidden characters.

import confusables from "./confusables.json" with { type: "json" };

const TOOL_INPUT = "tool_input";
const TOOL_NAME = "tool_name";
const STRUCTURE = "{}[],:";
const SPACE = " \t\n\r";

/**
 * A character nobody sees, or sees as something else than it is: controls, lone surrogates, separators, every space but
 * U+0020, combining marks, private-use, unassigned, the blank glyphs braille blank + musical null notehead, and the format
 * and default-ignorable set, the direction-changing ones among them.
 */
export const HIDDEN_CHARACTER =
  /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Mn}\p{Me}\p{Co}\p{Cn}\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\u2800\u{1D159}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

const PUNCTUATION_OR_SYMBOL = /[\p{P}\p{S}]/u;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
// UTS #39 data, each character with the one it looks like (name-key.ts reads the same file)
const LOOKALIKES: Readonly<Record<string, string | undefined>> = confusables;

/**
 * One piece of a string; the pieces in order are the whole string.
 * - text: characters that are what they look like
 * - mark: `count` equal hidden characters in a row, or spaces that could go unseen, by code point
 * - flagged: one character that looks like `like`, or a punctuation or symbol character outside ASCII (`like` null → the
 *   data names none); `mark` is its code point
 */
export type CallSegment =
  | { readonly text: string }
  | { readonly mark: string; readonly count: number }
  | { readonly flagged: string; readonly mark: string; readonly like: string | null };

/** `source`: a number, true, false or null as it was written; the fields of an object or a list follow it, one level deeper. */
export type CallValue =
  | { readonly kind: "text"; readonly segments: readonly CallSegment[] }
  | { readonly kind: "literal"; readonly source: string }
  | { readonly kind: "object" | "list" };

export interface CallEntry {
  /** 0 → a field of the message or of the tool input itself. */
  readonly depth: number;
  /** null → an element of a list. */
  readonly name: readonly CallSegment[] | null;
  readonly value: CallValue;
  /** Its object gives this name more than once → every one of them is flagged, as which value the host runs is not known. */
  readonly isRepeated: boolean;
}

export interface MarkedCall {
  /** What stands around the tool input, on either side of it; the host's, not the agent's. */
  readonly host: readonly CallEntry[];
  readonly input: readonly CallEntry[];
}

/** The event as text and as a parser reads that text; made by getEventReading alone → `text` is JSON. */
export interface EventReading {
  readonly text: string;
  readonly value: unknown;
}

/** One value where it stands in the text. */
interface FoundValue {
  readonly depth: number;
  readonly name: string | null;
  readonly token: string;
  isRepeated: boolean;
}

/**
 * The one strict reading of the host's event: UTF-8 with nothing repaired, a leading byte-order mark kept and so refused, then JSON.
 * @param bytes - the event as received
 * @returns null when they are anything else; the parser's error is dropped, as its message quotes the call
 */
export function getEventReading(bytes: Uint8Array): EventReading | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, value: JSON.parse(text) };
  } catch {
    return null;
  }
}

/** Every token of a JSON text as written, strings with their quotes; only the spaces between tokens are left out. */
export function* findTokens(text: string): Generator<string> {
  for (let at = 0; at < text.length; ) {
    const end = getTokenEnd(text, at);
    const token = text.slice(at, end);
    if (!SPACE.includes(token)) yield token;
    at = end;
  }
}

/**
 * The whole call, or nothing of it.
 * @param bytes - as the host sent them; the caller has compared their digest
 * @returns null for anything but one whole message with a tool name and a tool input object, and for a name given twice
 * outside the tool input: nothing such a message says is certain
 */
export function getMarkedCall(bytes: Uint8Array): MarkedCall | null {
  const reading = getEventReading(bytes);
  if (reading === null) return null;
  const [message, ...values] = findValues(reading.text);
  if (message?.token !== "{") return null;

  const host: FoundValue[] = [];
  const input: FoundValue[] = [];
  let field: FoundValue | null = null;
  let hasInput = false;
  for (const value of values) {
    if (value.depth === 1) field = value;
    if (field?.name !== TOOL_INPUT) host.push(value);
    else if (value !== field) input.push(value);
    else if (value.token !== "{" || value.isRepeated) return null;
    else hasInput = true;
  }
  if (!hasInput || host.some((value) => value.isRepeated) || !host.some(({ depth, name }) => depth === 1 && name === TOOL_NAME)) return null;
  return { host: host.map((value) => toEntry(value, 1)), input: input.map((value) => toEntry(value, 2)) };
}

/** A string in pieces; a space stays text only alone between two characters that are seen. */
export function getSegments(text: string): CallSegment[] {
  const chars = [...text];
  const segments: CallSegment[] = [];
  for (let start = 0; start < chars.length; ) {
    const end = getRunEnd(chars, start);
    segments.push(toSegment(chars, start, end));
    start = end;
  }
  return segments;
}

/** The string the segments stand for. */
export function getSegmentsText(segments: readonly CallSegment[]): string {
  return segments
    .map((segment) => {
      if ("text" in segment) return segment.text;
      if ("flagged" in segment) return segment.flagged;
      return String.fromCodePoint(Number.parseInt(segment.mark.slice(2), 16)).repeat(segment.count);
    })
    .join("");
}

/** @param char - one code point */
export function getMark(char: string): string {
  const codePoint = char.codePointAt(0) ?? 0;
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Index after the token, or after the single space character, that starts at `start`. */
function getTokenEnd(text: string, start: number): number {
  const char = text.charAt(start);
  if (char === '"') return getStringEnd(text, start) + 1;
  let end = start + 1;
  if (STRUCTURE.includes(char) || SPACE.includes(char)) return end;
  while (end < text.length && !STRUCTURE.includes(text.charAt(end)) && !SPACE.includes(text.charAt(end))) end += 1;
  return end;
}

/** Index of the quote that closes the string opened at `start`. */
function getStringEnd(text: string, start: number): number {
  let end = start + 1;
  while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
  return end;
}

/** Every value in order, the message itself first at depth 0; relies on the grammar of JSON. A loop, not a recursion → no nesting depth ends it. */
function findValues(text: string): FoundValue[] {
  const values: FoundValue[] = [];
  // One entry per open object or list, an object's with its names so far; a list has none
  const open: Array<Map<string, FoundValue> | null> = [];
  let previous = "";
  let name: string | null = null;
  for (const token of findTokens(text)) {
    const names = open.at(-1);
    if (token === "}" || token === "]") open.pop();
    else if (names && token.startsWith('"') && (previous === "{" || previous === ",")) name = JSON.parse(token);
    else if (token !== "," && token !== ":") {
      const first = name === null ? undefined : names?.get(name);
      const value: FoundValue = { depth: open.length, name, token, isRepeated: first !== undefined };
      if (first !== undefined) first.isRepeated = true;
      else if (name !== null) names?.set(name, value);
      values.push(value);
      name = null;
      if (token === "{") open.push(new Map());
      else if (token === "[") open.push(null);
    }
    previous = token;
  }
  return values;
}

function toEntry({ depth, name, token, isRepeated }: FoundValue, topDepth: number): CallEntry {
  return { depth: depth - topDepth, name: name === null ? null : getSegments(name), value: toValue(token), isRepeated };
}

function toValue(token: string): CallValue {
  if (token === "{") return { kind: "object" };
  if (token === "[") return { kind: "list" };
  if (token.startsWith('"')) return { kind: "text", segments: getSegments(JSON.parse(token)) };
  return { kind: "literal", source: token };
}

/** Index after the run that starts at `start`: equal hidden characters, one flagged character, or text up to the next of either. */
function getRunEnd(chars: readonly string[], start: number): number {
  let end = start + 1;
  if (isHiddenAt(chars, start)) {
    while (chars[end] === chars[start] && isHiddenAt(chars, end)) end += 1;
  } else if (!isFlagged(chars[start])) {
    while (end < chars.length && !isHiddenAt(chars, end) && !isFlagged(chars[end])) end += 1;
  }
  return end;
}

function toSegment(chars: readonly string[], start: number, end: number): CallSegment {
  const char = chars[start] ?? "";
  if (isHiddenAt(chars, start)) return { mark: getMark(char), count: end - start };
  if (isFlagged(char)) return { flagged: char, mark: getMark(char), like: getLike(char) };
  return { text: chars.slice(start, end).join("") };
}

/** Every punctuation or symbol character outside ASCII is flagged, whether or not the data knows what it looks like. */
function isFlagged(char: string | undefined): boolean {
  return char !== undefined && char > "\x7f" && (PUNCTUATION_OR_SYMBOL.test(char) || getLike(char) !== null);
}

function isHiddenAt(chars: readonly string[], index: number): boolean {
  const char = chars[index];
  if (char !== " ") return isHidden(char);
  return [chars[index - 1], chars[index + 1]].some((next) => next === " " || isHidden(next));
}

/** Past either end of the string nothing is seen. */
function isHidden(char: string | undefined): boolean {
  return char === undefined || HIDDEN_CHARACTER.test(char);
}

/** What a character other than plain ASCII looks like, by the data; a compatibility form, such as a full-width letter, only when it reads as plain ASCII. */
function getLike(char: string | undefined): string | null {
  if (char === undefined || char <= "\x7f") return null;
  const like = LOOKALIKES[char];
  if (like !== undefined) return like;
  const plain = [...char.normalize("NFKC")].map((part) => (part <= "\x7f" ? part : (LOOKALIKES[part] ?? part))).join("");
  return PRINTABLE_ASCII.test(plain) ? plain : null;
}
