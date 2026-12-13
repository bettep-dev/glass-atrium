// Registration code: shown once on the Mac, valid 5 minutes and one use, 60 bits; a guessing address is shut out without burning the code; one opaque refusal.

import test from "node:test";
import assert from "node:assert/strict";

import { REGISTRATION_CODE, RegistrationCodes } from "../src/server/remote/registration-code.js";

const OPENED_AT = Date.parse("2026-11-14T14:20:00.123Z");

function createCodes(clock: { now: number }): RegistrationCodes {
  return new RegistrationCodes({ now: () => clock.now });
}

/** A wrong code of the right shape: the real code with its first symbol swapped for another alphabet symbol. */
function getWrongCode(code: string): string {
  const first = REGISTRATION_CODE.ALPHABET.indexOf(code[0] ?? "");
  const swapped = REGISTRATION_CODE.ALPHABET[(first + 1) % REGISTRATION_CODE.ALPHABET.length];
  return `${swapped}${code.slice(1)}`;
}

test("a code is 12 symbols (60 bits) of a 32-symbol alphabet with no look-alike characters", () => {
  assert.equal(new Set(REGISTRATION_CODE.ALPHABET).size, 32);
  for (const lookAlike of ["0", "O", "1", "I"]) assert.equal(REGISTRATION_CODE.ALPHABET.includes(lookAlike), false, lookAlike);
  const codes = createCodes({ now: OPENED_AT });
  const drawn = Array.from({ length: 200 }, () => codes.open());
  const shape = new RegExp(`^[${REGISTRATION_CODE.ALPHABET}]{12}$`);
  for (const code of drawn) assert.match(code, shape);
  assert.ok(new Set(drawn).size > 190, "draws are random, not repeated");
});

test("the right code registers once inside the window, and a second use is refused", () => {
  const codes = createCodes({ now: OPENED_AT });
  const code = codes.open();
  assert.equal(codes.consume(code), "accepted");
  assert.equal(codes.consume(code), "refused");
});

test("a code typed in lower case or with surrounding spaces is the same code", () => {
  const codes = createCodes({ now: OPENED_AT });
  const code = codes.open();
  assert.equal(codes.consume(`  ${code.toLowerCase()} `), "accepted");
});

test("the window closes 5 minutes after opening", () => {
  const rows = [
    { name: "last millisecond inside the window", elapsedMs: 5 * 60_000 - 1, expected: "accepted" },
    { name: "exactly 5 minutes after opening", elapsedMs: 5 * 60_000, expected: "refused" },
  ] as const;
  for (const row of rows) {
    const clock = { now: OPENED_AT };
    const codes = createCodes(clock);
    const code = codes.open();
    clock.now = OPENED_AT + row.elapsedMs;
    assert.equal(codes.consume(code), row.expected, row.name);
  }
});

test("an address's 5th wrong entry shuts that address out, while the open code stays usable for another address", () => {
  const codes = createCodes({ now: OPENED_AT });
  const code = codes.open();
  for (let attempt = 0; attempt < REGISTRATION_CODE.MAX_FAILURES_PER_ADDRESS; attempt += 1) assert.equal(codes.consume(getWrongCode(code), "192.168.1.66"), "refused");
  assert.equal(codes.consume(code, "192.168.1.66"), "refused", "the guessing address is refused even with the right code");
  assert.equal(codes.consume(code, "192.168.1.10"), "accepted", "the owner's device still registers");
});

test("4 wrong entries from one address leave it able to register", () => {
  const codes = createCodes({ now: OPENED_AT });
  const code = codes.open();
  for (let attempt = 0; attempt < REGISTRATION_CODE.MAX_FAILURES_PER_ADDRESS - 1; attempt += 1) codes.consume(getWrongCode(code), "192.168.1.20");
  assert.equal(codes.consume(code, "192.168.1.20"), "accepted");
});

test("the total wrong entries across addresses close the code only at the high ceiling", () => {
  const codes = createCodes({ now: OPENED_AT });
  const code = codes.open();
  for (let attempt = 0; attempt < REGISTRATION_CODE.MAX_FAILURES - 1; attempt += 1) codes.consume(getWrongCode(code), `10.0.${Math.floor(attempt / 4)}.${attempt % 4}`);
  assert.equal(codes.consume(code, "192.168.1.10"), "accepted", "one below the ceiling, the code still works");
  const burned = createCodes({ now: OPENED_AT });
  const second = burned.open();
  for (let attempt = 0; attempt < REGISTRATION_CODE.MAX_FAILURES; attempt += 1) burned.consume(getWrongCode(second), `10.0.${Math.floor(attempt / 4)}.${attempt % 4}`);
  assert.equal(burned.consume(second, "192.168.1.10"), "refused", "at the ceiling the code is closed");
});

test("a code typed with the Mac page's grouping spaces is the same code", () => {
  const codes = createCodes({ now: OPENED_AT });
  const code = codes.open();
  assert.equal(codes.consume(code.match(/.{1,4}/g)?.join(" ") ?? code), "accepted");
});

test("an entry of any length counts as a wrong entry, never an error", () => {
  const codes = createCodes({ now: OPENED_AT });
  const code = codes.open();
  for (const entry of ["", "A", `${code}X`, `${code}${code}`, "x".repeat(4096)]) assert.equal(codes.consume(entry), "refused", JSON.stringify(entry.slice(0, 12)));
  assert.equal(codes.consume(code), "refused", "5 wrong entries shut that address out");
  assert.equal(codes.consume(code, "192.168.1.10"), "accepted", "another address still registers");
});

test("with no registration open every entry is refused", () => {
  const codes = createCodes({ now: OPENED_AT });
  assert.equal(codes.consume("23456789ABCD"), "refused");
});

test("opening a new registration replaces the open code", () => {
  const codes = createCodes({ now: OPENED_AT });
  const first = codes.open();
  const second = codes.open();
  assert.equal(codes.consume(first === second ? getWrongCode(second) : first), "refused");
  assert.equal(codes.consume(second), "accepted");
});

test("the open code is held as a digest, never as its text", () => {
  const codes = createCodes({ now: OPENED_AT });
  const code = codes.open();
  assert.equal(JSON.stringify(codes).includes(code), false);
  assert.equal(String(Object.values(codes)).includes(code), false);
});
