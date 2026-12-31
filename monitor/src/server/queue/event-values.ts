// The host's event: its one strict reading, each value of it where it stands in the text, and where it gives a name twice.
// A JSON parser keeps one value of a name given twice and drops the rest unseen, so what is shown and what the host runs may differ.
// No import and no Node API → a page in a browser reads a call by the same rules.

export const TOOL_INPUT = "tool_input";
const STRUCTURE = "{}[],:";
const SPACE = " \t\n\r";

/** The event as text and as a parser reads that text; made by getEventReading alone → `text` is JSON. */
export interface EventReading {
  readonly text: string;
  readonly value: unknown;
}

export interface EventValue {
  /** 0 → the message itself · 1 → a field of the message. */
  readonly depth: number;
  /** Unescaped, as a parser compares names; null → the message itself or an element of a list. */
  readonly name: string | null;
  /** As written, a string with its quotes; `{` or `[` for an object or a list, whose values follow it one level deeper. */
  readonly token: string;
  /** Stands inside the tool input, at any depth; false for the tool input itself. */
  readonly isInput: boolean;
  /** Its object gives this name more than once; certain once the walk has ended, as the second of a name marks the first. */
  readonly isRepeated: boolean;
}

/**
 * Where the host's event gives a name twice in one object.
 * - `tool_input` — inside the tool input and nowhere else → whose call it is stays certain
 * - `message` — anywhere else, or the search failed → nothing the message says is certain
 */
export type NameRepeat = "none" | "tool_input" | "message";

/**
 * UTF-8 with nothing repaired, a leading byte-order mark kept and so refused, then JSON.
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

/** Never throws. */
export function getNameRepeat(reading: EventReading | null): NameRepeat {
  if (reading === null) return "message";
  try {
    return getRepeatIn(findValues(reading.text));
  } catch {
    return "message";
  }
}

/** @param values - of one whole event, in order */
export function getRepeatIn(values: Iterable<EventValue>): NameRepeat {
  let repeat: NameRepeat = "none";
  for (const { isRepeated, isInput } of values) {
    if (!isRepeated) continue;
    if (!isInput) return "message";
    repeat = "tool_input";
  }
  return repeat;
}

/** Every value in order, the message itself first; relies on the grammar of JSON. A loop, not a recursion → no nesting depth ends it. */
export function* findValues(text: string): Generator<EventValue> {
  // One entry per open object or list, an object's with its names so far; a list has none
  const open: Array<Map<string, { isRepeated: boolean }> | null> = [];
  let previous = "";
  let name: string | null = null;
  let isInputField = false;
  for (const token of findTokens(text)) {
    const names = open.at(-1);
    if (token === "}" || token === "]") open.pop();
    else if (names && token.startsWith('"') && (previous === "{" || previous === ",")) name = JSON.parse(token);
    else if (token !== "," && token !== ":") {
      const depth = open.length;
      if (depth === 1) isInputField = name === TOOL_INPUT;
      const first = name === null ? undefined : names?.get(name);
      const value = { depth, name, token, isInput: depth > 1 && isInputField, isRepeated: first !== undefined };
      if (first !== undefined) first.isRepeated = true;
      else if (name !== null) names?.set(name, value);
      yield value;
      name = null;
      if (token === "{") open.push(new Map());
      else if (token === "[") open.push(null);
    }
    previous = token;
  }
}

/** Every token as written; only the spaces between tokens are left out. */
function* findTokens(text: string): Generator<string> {
  for (let at = 0; at < text.length; ) {
    const end = getTokenEnd(text, at);
    const token = text.slice(at, end);
    if (!SPACE.includes(token)) yield token;
    at = end;
  }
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
