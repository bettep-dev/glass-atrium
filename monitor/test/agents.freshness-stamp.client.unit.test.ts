// The Agents header stamp reports the summary's last successful read: a read in flight or failed never advances it.
//
// Runner: npx tsx --test test/agents.freshness-stamp.client.unit.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { buildScreenSandbox } from "./client-sandbox.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const AGENTS_SRC = resolve(__dirname, "../public/src/screens/agents.jsx");

interface FetchState {
  status: string;
  data: { fetched_at?: string } | null;
}

interface StampSandbox {
  getLastReadAtAg: (prevAt: string | null, state: FetchState) => string | null;
}

const sandbox = await buildScreenSandbox<StampSandbox>(AGENTS_SRC);

const NOW = Date.parse("2026-01-10T12:00:00.000Z");
const PREV_AT = new Date(NOW - 120_000).toISOString();
const READ_AT = new Date(NOW - 60_000).toISOString();

const ready: FetchState = { status: "ready", data: { fetched_at: READ_AT } };
const loading: FetchState = { status: "loading", data: null };
const failed: FetchState = { status: "error", data: null };

test("only a successful summary read advances the stamp; loading and failure keep the last one", () => {
  assert.strictEqual(sandbox.getLastReadAtAg(PREV_AT, ready), READ_AT);
  assert.strictEqual(sandbox.getLastReadAtAg(PREV_AT, loading), PREV_AT);
  assert.strictEqual(sandbox.getLastReadAtAg(PREV_AT, failed), PREV_AT);
  assert.strictEqual(sandbox.getLastReadAtAg(null, failed), null);
});
