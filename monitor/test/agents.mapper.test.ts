// invocations mapper unit tests — exposes the SubagentStart 30d count on /api/agents/summary.
// Both helpers are pure functions → no DB dependency.

import test from "node:test";
import assert from "node:assert/strict";

import { mapSuccessRateRows } from "../src/server/agents/outcome-stats.js";
import { buildInvocationsMap, rowToSummaryItem } from "../src/server/agents/summary.js";
import { TASK_TYPES } from "../src/server/task-types.js";

// SummaryOutcomeDbRow shape factory (the interface is module-private → cast at the boundary).
function makeOutcomeRow(
  overrides: Record<string, unknown> = {},
): Parameters<typeof rowToSummaryItem>[0] {
  return {
    agent: "test-agent",
    runs: 10n,
    success_count: 9n,
    denom_count: 10n,
    needs_context_count: 0n,
    last_run_at: new Date("2026-05-24T00:00:00.000Z"),
    last_result: "done",
    ...overrides,
  } as Parameters<typeof rowToSummaryItem>[0];
}

// Minimal context bag factory required by rowToSummaryItem.
function makeCtx(
  overrides: Partial<Parameters<typeof rowToSummaryItem>[1]> = {},
): Parameters<typeof rowToSummaryItem>[1] {
  return {
    now: new Date("2026-05-24T01:00:00.000Z").getTime(),
    p95ByAgent: new Map<string, number | null>(),
    invocationsByAgent: new Map<string, number>(),
    compatibility: null,
    description: null,
    dualPhase: false,
    // Required on SummaryItemContext (not optional) — the factory used to omit it and
    // relied on `overrides` to supply it, which no call site did.
    origin: null,
    ...overrides,
  };
}

test("buildInvocationsMap: bigint COUNT → number Map · multiple agents preserved", () => {
  const rows = [
    { agent_type: "react-dev", invocations: 471n },
    { agent_type: "reporter", invocations: 307n },
    { agent_type: "planner", invocations: 281n },
  ];
  const map = buildInvocationsMap(rows);

  assert.strictEqual(map.size, 3);
  assert.strictEqual(map.get("react-dev"), 471);
  assert.strictEqual(map.get("reporter"), 307);
  assert.strictEqual(map.get("planner"), 281);
});

test("buildInvocationsMap: empty rows → empty Map (right after server boot or a 0-record window)", () => {
  const map = buildInvocationsMap([]);
  assert.strictEqual(map.size, 0);
});

test("buildInvocationsMap: 0 count preserved (not NULL — an explicit 0-spawn signal)", () => {
  // The real SQL naturally doesn't include 0-count rows after GROUP BY, but
  // the 0 → 0 mapping invariant is stated in view of a possible future LEFT JOIN change.
  const rows = [{ agent_type: "dormant-agent", invocations: 0n }];
  const map = buildInvocationsMap(rows);
  assert.strictEqual(map.get("dormant-agent"), 0);
  // Map.has is true — separates the meanings of 0 and null (underused vs outcomes-only).
  assert.strictEqual(map.has("dormant-agent"), true);
});

test("rowToSummaryItem: invocationsByAgent Map hit → invocations_30d value as is", () => {
  const row = makeOutcomeRow({ agent: "react-dev" });
  const ctx = makeCtx({
    invocationsByAgent: new Map([["react-dev", 471]]),
  });
  const item = rowToSummaryItem(row, ctx);
  assert.strictEqual(item.invocations_30d, 471);
});

test("rowToSummaryItem: Map miss → invocations_30d null (meaning an outcomes-only agent)", () => {
  // An agent like orchestrator that only produces outcomes and isn't a SubagentStart target.
  const row = makeOutcomeRow({ agent: "orchestrator" });
  const ctx = makeCtx({
    invocationsByAgent: new Map([["react-dev", 471]]),
  });
  const item = rowToSummaryItem(row, ctx);
  assert.strictEqual(item.invocations_30d, null);
});

test("rowToSummaryItem: Map hit with 0 → invocations_30d 0 (NOT coerced to null)", () => {
  // An explicit 0 spawn = the information signal "0 calls in the last 30 days · underuse candidate".
  // The invariant separating the meanings of null (outcomes-only) and 0 (callable but 0 calls).
  const row = makeOutcomeRow({ agent: "dormant-agent" });
  const ctx = makeCtx({
    invocationsByAgent: new Map([["dormant-agent", 0]]),
  });
  const item = rowToSummaryItem(row, ctx);
  assert.strictEqual(item.invocations_30d, 0);
  // Core invariant — no unified falsy coercion.
  assert.notStrictEqual(item.invocations_30d, null);
});

test("rowToSummaryItem: unaffected by adding invocations_30d · existing fields (runs / success_pct / p95_ms) preserved", () => {
  const row = makeOutcomeRow({
    agent: "react-dev",
    runs: 100n,
    success_count: 95n,
    denom_count: 100n,
  });
  const ctx = makeCtx({
    p95ByAgent: new Map([["react-dev", 1234]]),
    invocationsByAgent: new Map([["react-dev", 471]]),
    compatibility: "monitor running at 127.0.0.1:16145",
  });
  const item = rowToSummaryItem(row, ctx);

  // Existing contract preserved.
  assert.strictEqual(item.agent_id, "react-dev");
  assert.strictEqual(item.agent_name, "react-dev");
  assert.strictEqual(item.runs, 100);
  assert.strictEqual(item.success_pct, 95);
  assert.strictEqual(item.cost, null);
  assert.strictEqual(item.p95_ms, 1234);
  assert.strictEqual(item.compatibility, "monitor running at 127.0.0.1:16145");
  // New field.
  assert.strictEqual(item.invocations_30d, 471);
});

test("rowToSummaryItem: success_pct 100 % rounding preserved", () => {
  // 0 denominator edge case — 0 % when the denominator is 0 (NaN-avoidance invariant).
  const row = makeOutcomeRow({ runs: 0n, success_count: 0n, denom_count: 0n });
  const ctx = makeCtx();
  const item = rowToSummaryItem(row, ctx);
  assert.strictEqual(item.success_pct, 0);
});

test("rowToSummaryItem: matrix denominator — needs_context excluded + exposed as a separate count", () => {
  // 2 needs_context out of 10 runs → denominator 8 (done+dwc+blocked+fail), success 6 → 75%.
  const row = makeOutcomeRow({
    runs: 10n,
    success_count: 6n,
    denom_count: 8n,
    needs_context_count: 2n,
  });
  const item = rowToSummaryItem(row, makeCtx());
  assert.strictEqual(item.success_pct, 75);
  assert.strictEqual(item.needs_context_count, 2);
});

test("rowToSummaryItem: invocations ↔ invocations_30d alias equivalence (deprecated alias)", () => {
  const row = makeOutcomeRow({ agent: "react-dev" });
  const ctx = makeCtx({ invocationsByAgent: new Map([["react-dev", 42]]) });
  const item = rowToSummaryItem(row, ctx);
  assert.strictEqual(item.invocations, 42);
  assert.strictEqual(item.invocations_30d, item.invocations);
});

test("rowToSummaryItem: status 'fail' last_result → error classification", () => {
  const row = makeOutcomeRow({ last_result: "fail" });
  const ctx = makeCtx();
  const item = rowToSummaryItem(row, ctx);
  assert.strictEqual(item.status, "error");
});

// SuccessRateDbRow shape factory (the interface is module-private → cast at the boundary).
function makeSuccessRateRow(
  overrides: Record<string, unknown> = {},
): Parameters<typeof mapSuccessRateRows>[0][number] {
  return {
    agent: "test-agent",
    task_type: "bug-fix",
    event_date: new Date("2026-06-01T00:00:00.000Z"),
    success_count: 3n,
    failure_count: 1n,
    total_count: 4n,
    reconstructed_count: 0n,
    success_rate: null,
    ...overrides,
  } as Parameters<typeof mapSuccessRateRows>[0][number];
}

test("mapSuccessRateRows: all 9 canonical task_types preserved (blocks the silent-drop regression of the 4 non-code types)", () => {
  // Reproduction: in the 5-type allowlist era, 124 review/diagnosis/doc/cleanup rows went missing without notice.
  const rows = TASK_TYPES.map((tt) => makeSuccessRateRow({ task_type: tt }));
  const mapped = mapSuccessRateRows(rows);

  assert.strictEqual(mapped.length, TASK_TYPES.length, "all 9 rows survive");
  const survivedTypes = new Set(mapped.map((r) => r.task_type));
  for (const tt of TASK_TYPES) {
    assert.ok(survivedTypes.has(tt), `task_type '${tt}' preserved`);
  }
});

test("mapSuccessRateRows: drops only task_types outside the enum surface (keeps the guard's original purpose)", () => {
  const rows = [
    makeSuccessRateRow({ task_type: "review" }),
    makeSuccessRateRow({ task_type: "experiment" }), // hypothetical future migration value
  ];
  const mapped = mapSuccessRateRows(rows);
  assert.strictEqual(mapped.length, 1);
  assert.strictEqual(mapped[0]?.task_type, "review");
});

test("mapSuccessRateRows: bigint → number coercion + event_date YYYY-MM-DD + null success_rate pass-through", () => {
  const mapped = mapSuccessRateRows([makeSuccessRateRow({ task_type: "doc" })]);
  const row = mapped[0];
  assert.ok(row);
  assert.strictEqual(row.success_count, 3);
  assert.strictEqual(row.failure_count, 1);
  assert.strictEqual(row.total_count, 4);
  assert.strictEqual(row.event_date, "2026-06-01");
  assert.strictEqual(row.success_rate, null);
});
