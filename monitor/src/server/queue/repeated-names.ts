// Search for repeated names: a JSON parser keeps one value of a name given twice and drops the rest unseen, so what is shown
// and what the host runs may differ. Stands alone, without imports or Node APIs → a page can run the same search.

const TOOL_INPUT = "tool_input";

/**
 * Where the host's event gives a name twice in one object.
 * - `tool_input` — inside the tool input and nowhere else → whose call it is stays certain
 * - `message` — anywhere else, or the search failed → nothing the message says is certain
 */
export type NameRepeat = "none" | "tool_input" | "message";

interface FoundName {
  readonly name: string;
  /** 1 → a top-level field of the message. */
  readonly depth: number;
  readonly isRepeated: boolean;
}

/** The event as text and as a parser reads that text; made by getEventReading alone → `text` is JSON. */
export interface EventReading {
  readonly text: string;
  readonly value: unknown;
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

/** Names are compared after unescaping, as a parser compares them. Never throws. */
export function getNameRepeat(reading: EventReading | null): NameRepeat {
  if (reading === null) return "message";
  try {
    return getRepeatIn(reading.text);
  } catch {
    return "message";
  }
}

function getRepeatIn(text: string): NameRepeat {
  let field: string | null = null;
  let repeat: NameRepeat = "none";
  for (const { name, depth, isRepeated } of findNames(text)) {
    if (depth === 1) field = name;
    if (!isRepeated) continue;
    if (depth === 1 || field !== TOOL_INPUT) return "message";
    repeat = "tool_input";
  }
  return repeat;
}

/** Every name of every object, in order; relies on the grammar of JSON. A loop, not a recursion → no nesting depth ends the search. */
function* findNames(text: string): Generator<FoundName> {
  // One entry per open object or list; a list has no names
  const open: Array<Set<string> | null> = [];
  let previous = "";
  for (const token of findTokens(text)) {
    const names = open.at(-1);
    if (token === "{") open.push(new Set());
    else if (token === "[") open.push(null);
    else if (token === "}" || token === "]") open.pop();
    else if (names && token.startsWith('"') && (previous === "{" || previous === ",")) {
      const name: string = JSON.parse(token);
      yield { name, depth: open.length, isRepeated: names.has(name) };
      names.add(name);
    }
    previous = token;
  }
}

/** Strings with their quotes and the structure characters; numbers, literals and spaces are left out. */
function* findTokens(text: string): Generator<string> {
  for (let at = 0; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (char === '"') {
      const end = getStringEnd(text, at);
      yield text.slice(at, end + 1);
      at = end;
    } else if ("{}[],:".includes(char)) yield char;
  }
}

/** Index of the quote that closes the string opened at `start`. */
function getStringEnd(text: string, start: number): number {
  let end = start + 1;
  while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
  return end;
}
