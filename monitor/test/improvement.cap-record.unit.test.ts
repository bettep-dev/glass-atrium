// A capped row keeps its repeat-apply-cap record when another reason is stamped over it,
// and the learning-log read finds that record wherever it sits in the reason text.
//
// What counts as a record is the head the daemon formats, counts included
// (daemon_cycle_parts/park_reasons.py APPLY_CAP_REASON_TEMPLATE). The words
// "repeat-apply cap" alone are not one: a reason that mentions the cap in prose must keep
// the class its own opening words give it. The head is typed out here, so a monitor pattern
// that moves away from the format the daemon writes goes red. A reworded template
// does not: autoagent/test/test_apply_cap_record_pin.py sees that one, running the pattern over
// the template's own output.
//
// No DB dependency. Runner: npx tsx --test test/improvement.cap-record.unit.test.ts

import test from "node:test";
import assert from "node:assert/strict";

import {
  APPLY_CAP_OVERWRITTEN_CAUSE,
  APPLY_CAP_REASON_PREFIX,
  getApplyCapRecord,
} from "../src/server/improvement/suppression-causes.js";

const CAP_STAMP =
  "repeat-apply cap: 5 applied proposals (cap 3) did NOT abate the signal — STOP PROPOSING";
// The retired intake rule's wording, as a row stamped by it opens.
const RETIRED_RULE_REASON =
  "non-promptable signal: an operational counter no agent-body sentence can abate";

test("the writer's stamp reads as a record that opens its reason", () => {
  assert.ok(CAP_STAMP.startsWith(APPLY_CAP_REASON_PREFIX));
  assert.deepStrictEqual(getApplyCapRecord(CAP_STAMP, "repeat-apply-cap"), {
    applied_proposals: 5,
    overwritten_by: null,
  });
});

test("a record under a retired rule's reason is read, and names the rule stamped over it", () => {
  const record = getApplyCapRecord(
    `${RETIRED_RULE_REASON} — earlier record: ${CAP_STAMP}`,
    APPLY_CAP_OVERWRITTEN_CAUSE,
  );
  assert.deepStrictEqual(record, {
    applied_proposals: 5,
    overwritten_by: "Non-promptable signal (retired)",
  });
});

test("a record under a reason no marker names is still read", () => {
  const record = getApplyCapRecord(
    `held by an operator; was: ${CAP_STAMP}`,
    APPLY_CAP_OVERWRITTEN_CAUSE,
  );
  assert.strictEqual(record?.applied_proposals, 5);
  assert.strictEqual(record?.overwritten_by, null, "an opener with no marker has no name");
});

test("a retired-rule reason with no cap record carries none", () => {
  assert.strictEqual(getApplyCapRecord(RETIRED_RULE_REASON, "non-promptable"), null);
  assert.strictEqual(getApplyCapRecord(null, "other"), null);
});

test("a reason that only mentions the cap in prose carries no record", () => {
  for (const prose of [
    `${RETIRED_RULE_REASON}; the repeat-apply cap fired on this family before`,
    "held by an operator — see the repeat-apply cap: applied proposals did not abate it",
    "superseded repeat-apply-cap record, 5 applied proposals",
    "repeat-apply cap: many applied proposals (cap 3)",
    "repeat-apply cap: 5 applied proposals, cap 3",
  ]) {
    assert.strictEqual(getApplyCapRecord(prose, "other"), null, prose);
  }
});
