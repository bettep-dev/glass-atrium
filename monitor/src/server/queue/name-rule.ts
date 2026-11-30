// Session name rule: what a registered name may not claim. Registration and the go-live pass read this one check.

import { INVISIBLE_CHARACTER } from "./envelope.js";
import { getFoldedName, getNameKey } from "./name-key.js";

/** Where a name came from: `register --name` (explicit), or a job state or transcript title (derived). */
export type NameOrigin = "explicit" | "derived";

// Closed list → adding a phrase is a security ruling change
const RESERVED_PHRASES = [
  "owner",
  "system",
  "monitor",
  "admin",
  "verified",
  "trusted",
  "official",
  "self",
  "start directory",
  "사장님",
  "소유자",
  "오너",
  "주인",
  "시스템",
  "모니터",
  "관리자",
  "검증",
  "인증",
];
// Each phrase as key words → compared with the name's key words, so look-alike spellings meet the same list
const RESERVED_WORDS = RESERVED_PHRASES.map((phrase) => getNameKey(phrase).split(" "));
// Hex only once separators drop → reads as a session id or its prefix
const ID_LOOK = /^[0-9a-f]{8,}$/;
const INVISIBLE_ANY = new RegExp(INVISIBLE_CHARACTER.source, "u");

/** The start-directory fallback is never stored, so never checked here. */
export function isRefusedName(name: string, origin: NameOrigin): boolean {
  if (origin === "explicit" && INVISIBLE_ANY.test(name)) return true;
  const key = getNameKey(name);
  return key === "" || ID_LOOK.test(getFoldedName(name).replaceAll(" ", "")) || hasReservedPhrase(key.split(" "));
}

function hasReservedPhrase(words: string[]): boolean {
  return RESERVED_WORDS.some((phrase) => words.some((_, start) => isPhraseAt(words, start, phrase)));
}

// Every phrase word but the last equals a name word; the last starts one (plurals, particles) → never inside a word
function isPhraseAt(words: string[], start: number, phrase: string[]): boolean {
  const lastIndex = phrase.length - 1;
  return phrase.every((word, offset) => {
    const nameWord = words[start + offset];
    return nameWord !== undefined && (offset === lastIndex ? nameWord.startsWith(word) : nameWord === word);
  });
}
