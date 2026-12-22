// What a page must show of a held call, read from its bytes alone: every field in the order sent, every value of a name given
// twice, and each string as inert text whose hidden characters stand as marks, whose look-alike letters, and punctuation or
// symbols outside ASCII, are flagged, and whose right-to-left letters stand apart.
// Stands alone, without the server or a Node API → a page in a browser reads a call by the same rules.
// Also the monitor's one set of hidden characters.

import confusables from "./confusables.json" with { type: "json" };
import { type EventValue, TOOL_INPUT, findValues, getEventReading, getRepeatIn } from "./event-values.js";

const TOOL_NAME = "tool_name";

/**
 * A character nobody sees, or sees as something else than it is: controls, lone surrogates, separators, every space but
 * U+0020, combining marks, private-use, unassigned, the blank glyphs braille blank + musical null notehead + Egyptian full
 * and half blank, and the format and default-ignorable set, the direction-changing ones among them.
 */
export const HIDDEN_CHARACTER =
  /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Mn}\p{Me}\p{Co}\p{Cn}\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\u2800\u{1D159}\u{13441}\u{13442}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

const PUNCTUATION_OR_SYMBOL = /[\p{P}\p{S}]/u;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
// UTS #39 data, each character with the one it looks like (name-key.ts reads the same file)
const LOOKALIKES: Readonly<Record<string, string | undefined>> = {
  ...confusables,
  // letters that are one bare stroke; the data knows them as what others look like at most, never as the ASCII sign they read as
  "\u30FC": "-",
  "\u3161": "-",
  "\u3163": "|",
  "\u4E28": "|",
};
// the blocks Unicode gives to right-to-left scripts, unassigned places included
const RIGHT_TO_LEFT = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/**
 * One piece of a string; the pieces in order are the whole string.
 * A page shows each piece isolated in direction and the pieces from left to right → they stand in the order of the bytes.
 * - text: characters that are what they look like, none of them written from right to left
 * - rightToLeft: characters of a right-to-left script in a row, which a browser shows in the reverse order
 * - mark: `count` equal hidden characters in a row, or spaces that could go unseen, by code point
 * - flagged: one character that looks like `like`, or a punctuation or symbol character outside ASCII (`like` null → the
 *   data names none); `mark` is its code point; it may be a right-to-left letter
 */
export type CallSegment =
  | { readonly text: string }
  | { readonly rightToLeft: string }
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

/**
 * The whole call, or nothing of it.
 * @param bytes - as the host sent them; the caller has compared their digest
 * @returns null for anything but one whole message with a tool name and a tool input object, and for a name given twice
 * outside the tool input: nothing such a message says is certain
 */
export function getMarkedCall(bytes: Uint8Array): MarkedCall | null {
  const reading = getEventReading(bytes);
  if (reading === null) return null;
  const values = [...findValues(reading.text)];
  if (!isWholeCall(values)) return null;
  const host = values.filter(({ depth, name, isInput }) => depth > 0 && !isInput && !(depth === 1 && name === TOOL_INPUT));
  return { host: host.map((value) => toEntry(value, 1)), input: values.filter(({ isInput }) => isInput).map((value) => toEntry(value, 2)) };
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
      if ("rightToLeft" in segment) return segment.rightToLeft;
      return String.fromCodePoint(Number.parseInt(segment.mark.slice(2), 16)).repeat(segment.count);
    })
    .join("");
}

/** @param char - one code point */
export function getMark(char: string): string {
  const codePoint = char.codePointAt(0) ?? 0;
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

function isWholeCall(values: readonly EventValue[]): boolean {
  const fields = values.filter(({ depth }) => depth === 1);
  const hasInput = fields.some(({ name, token }) => name === TOOL_INPUT && token === "{");
  return values[0]?.token === "{" && hasInput && fields.some(({ name }) => name === TOOL_NAME) && getRepeatIn(values) !== "message";
}

function toEntry({ depth, name, token, isRepeated }: EventValue, topDepth: number): CallEntry {
  return { depth: depth - topDepth, name: name === null ? null : getSegments(name), value: toValue(token), isRepeated };
}

function toValue(token: string): CallValue {
  if (token === "{") return { kind: "object" };
  if (token === "[") return { kind: "list" };
  if (token.startsWith('"')) return { kind: "text", segments: getSegments(JSON.parse(token)) };
  return { kind: "literal", source: token };
}

/** Index after the run that starts at `start`: equal hidden characters, one flagged character, or characters of one kind up to the next of another. */
function getRunEnd(chars: readonly string[], start: number): number {
  const kind = getKindAt(chars, start);
  let end = start + 1;
  if (kind === "flagged") return end;
  while (end < chars.length && getKindAt(chars, end) === kind && (kind !== "mark" || chars[end] === chars[start])) end += 1;
  return end;
}

function toSegment(chars: readonly string[], start: number, end: number): CallSegment {
  const char = chars[start] ?? "";
  const kind = getKindAt(chars, start);
  if (kind === "mark") return { mark: getMark(char), count: end - start };
  if (kind === "flagged") return { flagged: char, mark: getMark(char), like: getLike(char) };
  const run = chars.slice(start, end).join("");
  return kind === "text" ? { text: run } : { rightToLeft: run };
}

function getKindAt(chars: readonly string[], index: number): "mark" | "flagged" | "rightToLeft" | "text" {
  const char = chars[index] ?? "";
  if (isHiddenAt(chars, index)) return "mark";
  if (isFlagged(char)) return "flagged";
  return RIGHT_TO_LEFT.test(char) ? "rightToLeft" : "text";
}

/** Every punctuation or symbol character outside ASCII is flagged, whether or not the data knows what it looks like. */
function isFlagged(char: string): boolean {
  return char > "\x7f" && (PUNCTUATION_OR_SYMBOL.test(char) || getLike(char) !== null);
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
function getLike(char: string): string | null {
  if (char <= "\x7f") return null;
  const like = LOOKALIKES[char];
  if (like !== undefined) return like;
  const plain = [...char.normalize("NFKC")].map((part) => (part <= "\x7f" ? part : (LOOKALIKES[part] ?? part))).join("");
  return PRINTABLE_ASCII.test(plain) ? plain : null;
}
