// db-failure classifier + responder tests (pins the taxonomy split regression).
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/db-failure.unit.test.ts
//
// Pinned invariant: SQLSTATE class 22/23 → 400 invalid_input(WARN) ·
// connection-class/unknown → 503 database_unavailable (ERROR + sqlstate/kind structured log).
// The synthesized shape matches the shape measured on @prisma/adapter-pg 7.8 (meta.driverAdapterError.cause).

import test, { after } from "node:test";
import assert from "node:assert/strict";

import "dotenv/config";

import type { FastifyReply, FastifyRequest } from "fastify";

import { classifyDbFailure, respondDbFailure } from "../src/server/db-failure.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { CallerGoneError } from "../src/server/page-reads.js";

after(async () => {
  await disconnectPrisma();
});

// Prisma 7 driver-adapter error synthesis builder — mirrors the measured shape.
function makeAdapterError(cause: Record<string, unknown>): Error {
  const error = new Error("Raw query failed.");
  Object.assign(error, {
    code: "P2010",
    meta: { driverAdapterError: { name: "DriverAdapterError", cause } },
  });
  return error;
}

test("classifyDbFailure: SQLSTATE class 22/23 → input", () => {
  const overflow = classifyDbFailure(
    makeAdapterError({
      originalCode: "22003",
      originalMessage: 'value "9223372036854775808" is out of range for type bigint',
    }),
  );
  assert.strictEqual(overflow.kind, "input");
  assert.strictEqual(overflow.sqlState, "22003");
  assert.ok(overflow.reason.includes("out of range"), "the pg message is passed through as the reason");

  const fk = classifyDbFailure(
    makeAdapterError({ originalCode: "23503", originalMessage: "violates foreign key constraint" }),
  );
  assert.strictEqual(fk.kind, "input");
  assert.strictEqual(fk.sqlState, "23503");
});

test("classifyDbFailure: connection-class SQLSTATE / DatabaseNotReachable / syscall code → outage", () => {
  assert.strictEqual(
    classifyDbFailure(makeAdapterError({ originalCode: "08006", originalMessage: "x" })).kind,
    "outage",
  );
  assert.strictEqual(
    classifyDbFailure(makeAdapterError({ originalCode: "57P01", originalMessage: "x" })).kind,
    "outage",
  );
  assert.strictEqual(
    classifyDbFailure(makeAdapterError({ kind: "DatabaseNotReachable", host: "h", port: 1 })).kind,
    "outage",
  );
  const syscall = new Error("connect ECONNREFUSED");
  Object.assign(syscall, { code: "ECONNREFUSED" });
  assert.strictEqual(classifyDbFailure(syscall).kind, "outage");
});

test("classifyDbFailure: non-input, non-connection SQLSTATE (42601) and a generic Error → unknown (stays 503)", () => {
  const syntax = classifyDbFailure(
    makeAdapterError({ originalCode: "42601", originalMessage: "syntax error" }),
  );
  assert.strictEqual(syntax.kind, "unknown");
  assert.strictEqual(syntax.sqlState, "42601", "code bugs also surface their sqlstate in the log");

  assert.strictEqual(classifyDbFailure(new Error("plain")).kind, "unknown");
  assert.strictEqual(classifyDbFailure(null).kind, "unknown");
});

const nonSqlStateRows = [
  { name: "a broken pipe", code: "EPIPE", kind: "outage" },
  { name: "an errno name outside the outage list", code: "EPERM", kind: "unknown" },
  { name: "the Prisma raw-query code with no adapter cause", code: "P2010", kind: "unknown" },
];
for (const row of nonSqlStateRows) {
  test(`classifyDbFailure: ${row.name} (${row.code}) is ${row.kind}, never reported as a SQLSTATE`, () => {
    const { kind, sqlState } = classifyDbFailure(Object.assign(new Error("query failed"), { code: row.code }));
    assert.deepStrictEqual({ kind, sqlState }, { kind: row.kind, sqlState: null });
  });
}

// respondDbFailure status code/log level mapping — minimal stub (records calls only).
function makeReplyStub(): { reply: FastifyReply; codes: number[] } {
  const codes: number[] = [];
  const reply = {
    code(status: number) {
      codes.push(status);
      return this;
    },
  } as unknown as FastifyReply;
  return { reply, codes };
}

test("respondDbFailure: input → 400 invalid_input + WARN · unknown → 503 + ERROR", () => {
  const counters = { warns: 0, errors: 0 };
  const request = {
    log: {
      warn: () => {
        counters.warns += 1;
      },
      error: () => {
        counters.errors += 1;
      },
    },
  } as unknown as FastifyRequest;

  const inputCase = makeReplyStub();
  const inputBody = respondDbFailure(
    request,
    inputCase.reply,
    "/test",
    makeAdapterError({ originalCode: "23503", originalMessage: "fk" }),
    "test query failed",
  );
  assert.deepStrictEqual(inputCase.codes, [400]);
  assert.deepStrictEqual(inputBody, { error: "invalid_input", reason: "fk" });
  assert.strictEqual(counters.warns, 1);
  assert.strictEqual(counters.errors, 0);

  const outageCase = makeReplyStub();
  const outageBody = respondDbFailure(
    request,
    outageCase.reply,
    "/test",
    new Error("plain"),
    "test query failed",
  );
  assert.deepStrictEqual(outageCase.codes, [503]);
  assert.deepStrictEqual(outageBody, { error: "database_unavailable" });
  assert.strictEqual(counters.errors, 1);
});

test("respondDbFailure: a read dropped because its caller left is a debug line, never a database error", () => {
  const levels: string[] = [];
  const log = Object.fromEntries(["debug", "warn", "error"].map((level) => [level, () => levels.push(level)]));
  const { reply, codes } = makeReplyStub();

  respondDbFailure({ log } as unknown as FastifyRequest, reply, "/test", new CallerGoneError(), "test query failed");

  assert.deepStrictEqual(levels, ["debug"]);
  assert.deepStrictEqual(codes, [503]);
});

test("classifyDbFailure: measured on the live adapter — bigint overflow classified as input", async () => {
  // If the synthesized shape drifts from the adapter version, it is caught here (read-only query).
  const prisma = getPrisma();
  try {
    await prisma.$queryRaw`SELECT ${"abc"}::bigint AS v`;
    assert.fail("invalid cast must throw");
  } catch (error) {
    const classification = classifyDbFailure(error);
    assert.strictEqual(classification.kind, "input");
    assert.strictEqual(classification.sqlState, "22P02");
  }
});
