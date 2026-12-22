// Suppression vocabulary of the self-improvement loop: the transition-reason
// openers and loop-event tokens the daemon stamps when it holds a pattern back,
// the operator copy for each cause, and the two helpers that turn them into SQL
// and into reply buckets. Read by the learning-log query (learning-log.ts).

import { Prisma } from "../../generated/prisma/client.js";
import type { ImprovementApplyCapRecord } from "../types/improvement.js";

// Opening literal of daemon_cycle_parts/park_reasons.py APPLY_CAP_REASON_TEMPLATE, stamped onto
// last_transition_reason by drop_apply_capped_patterns. It and the record pattern below
// are the only markers that separate a repeat-apply cap from any other terminal
// 'rejected' transition, so the count keys on them rather than on status alone.
export const APPLY_CAP_REASON_PREFIX = "repeat-apply cap:";

// The cap's record as that template formats it, counts included, wherever it sits in a
// reason: a row another reason was stamped over keeps the record further on in the text.
// The template owns the format; autoagent/test/test_apply_cap_record_pin.py runs this
// pattern over the template's own output. No backslash, so the one literal reads the same
// in PostgreSQL's ~, in RegExp and in that test. Six digits at most, far past any count
// the daemon can write.
export const APPLY_CAP_RECORD_PATTERN =
  "repeat-apply cap: ([0-9]{1,6}) applied proposals [(]cap ([0-9]{1,6})[)]";

// Bucket key of a closed row that carries a cap record under a later reason.
export const APPLY_CAP_OVERWRITTEN_CAUSE = "repeat-apply-cap-overwritten";

// Operator-facing text for a parked pattern, making the same claims as the daemon's
// APPLY_CAP_REASON_TEMPLATE: a status reset is inert and lossy, because
// drop_apply_capped_patterns recomputes the cap each cycle from the agent's applied
// proposals, so a reset row re-parks and loses its original park timestamp and reason.
// The two are worded separately rather than shared because their budgets differ — the
// daemon's reason is sliced to LEARNING_LOG_REASON_MAX on write, this banner is not.
// Exported for test/improvement.rearm-hint.unit.test.ts, which pins the claims this
// text makes without standing up a database.
export const APPLY_CAP_REARM_HINT =
  "The repeat-apply cap is terminal and never self re-arms. Setting a parked " +
  "pattern's core.learning_log status back to 'identified' does NOT re-arm it: " +
  "the cap is recomputed every cycle from that agent's applied-proposal history " +
  "in core.autoagent_proposals, so the pattern re-parks on the next run and its " +
  "original park timestamp and reason are overwritten. A real re-arm has to " +
  "clear or scope that apply evidence; until that ships, treat a parked row as " +
  "an open design decision and leave its status alone.";

// -- Loop suppression surface ------------------------------------------------
//
// The repeat-apply cap is one of several mechanisms that stop a pattern from
// reaching a proposal. Each of the other suppression mechanisms (non-promptable
// selections, staleness skips, roster mismatches) outnumbered the repeat-apply cap,
// and only the cap was visible anywhere.
//
// Reported over three populations that are never summed — contract and the reason
// on ImprovementLoopSuppressionState (types/improvement.ts).

// Opening literals of the daemon's last_transition_reason stamps
// (daemon_cycle_parts/park_reasons.py APPLY_CAP_REASON_TEMPLATE / REJECT_STREAK_REASON_TEMPLATE /
// NON_AUTO_FIXABLE_REASON / REVERTED_SNOOZE_REASON).
// Hardcoded rather than derived: a daemon rewording must surface as a bucket
// dropping to zero, not as a silently tracked rename.
//
// 'non-promptable' — no longer written; terminal rows stamped by the retired label
// skip, in two wordings that share this bare prefix.
export const SUPPRESSION_REASON_PREFIXES = {
  "repeat-apply-cap": APPLY_CAP_REASON_PREFIX,
  "non-promptable": "non-promptable",
  "reject-streak-snooze": "reject-streak snooze:",
  "non-auto-fixable": "non-auto-fixable:",
  "reverted-snooze": "reverted snooze:",
} as const;

// Dormant-reason openers (aggregator PAIR_REASON_PREFIX, roster-mismatch drop) — hardcoded as above
export const DORMANT_REASON_PREFIXES = {
  "aggregator-pair": "aggregator-pair",
  "roster-mismatch": "roster-mismatch",
} as const;

// eval_result tokens the daemon emits when a gate DROPS or fails open on a
// selection. 'stale-gate-unknown-family' is the loud fail-open: the pattern was
// KEPT because no gate could judge it, which is a different fact from a drop and
// is labelled as one. 'non-promptable', 'stale-unobserved-skip' and
// 'stale-gate-unknown-family' are no longer emitted; kept so events still inside
// the window stay counted.
export const SUPPRESSION_EVAL_RESULTS = [
  "no-metric-key",
  "non-promptable",
  "stale-pattern-skip",
  "stale-unobserved-skip",
  "stale-gate-unknown-family",
  "roster-mismatch",
  "repeat-apply-cap",
  "reject-streak-snooze",
  "reverted-snooze",
  "non-auto-fixable-skip",
] as const;

// Operator-facing name + remedy per cause. Shared by every population: the same
// mechanism can hold a row AND recur per cycle (the cap and roster mismatch do both),
// and a reader comparing the lists must not meet two descriptions of one thing.
const NON_AUTO_FIXABLE_COPY = {
  label: "Non-auto-fixable",
  hint: "The fix would remove a locked line. Wrap it in an EDITABLE region.",
};

const SUPPRESSION_CAUSE_COPY: Record<string, { label: string; hint: string }> = {
  "repeat-apply-cap": {
    label: "Repeat-apply cap",
    hint: "Applied fixes did not reduce it, so the loop stopped. Nothing here restarts it.",
  },
  [APPLY_CAP_OVERWRITTEN_CAUSE]: {
    label: "Repeat-apply cap, owner decision open",
    hint:
      "Closed by the repeat-apply cap, then a later reason was stamped over the cap's. " +
      "The owner decides whether the cap still holds; nothing reopens these.",
  },
  "no-metric-key": {
    label: "No metric key",
    hint:
      "A discovery row with no primary metric, so no trial can measure a patch " +
      "against it. Skipped at intake every cycle; only a keyed pattern is eligible.",
  },
  "non-promptable": {
    label: "Non-promptable signal (retired)",
    hint: "Set aside by a retired intake rule. Nothing to do.",
  },
  "stale-pattern-skip": {
    label: "Pair re-check skip",
    hint:
      "The intake re-check found the keyed pattern's detection and confirmation " +
      "pair no longer passing. No status is written; the aggregator moves the row " +
      "to dormant.",
  },
  "stale-unobserved-skip": {
    label: "Not re-observed (retired)",
    hint:
      "The retired staleness gate's skip for a family with no live-rate recompute. " +
      "No longer emitted; its events age out of the window.",
  },
  "stale-gate-unknown-family": {
    label: "Unchecked (unknown family, retired)",
    hint:
      "NOT a suppression — the retired staleness gate could not judge this label " +
      "family and let the pattern through. No longer emitted; its events age out " +
      "of the window.",
  },
  "roster-mismatch": {
    label: "Roster mismatch",
    hint: "It names an agent with no agent file. Correct the name or retire the row.",
  },
  "aggregator-pair": {
    label: "Pair verdict not met",
    hint:
      "The aggregator's detection and confirmation windows no longer both support " +
      "the pattern — a keyed row by its occurrence floor, a discovery row by its " +
      "family rule. Self re-arming: a passing pair whose detection starts after " +
      "the move returns it to identified.",
  },
  "reject-streak-snooze": {
    label: "Reject-streak snooze",
    hint: "Review refused this fix several times in a row. Clear those refusals to restart it.",
  },
  "reverted-snooze": {
    label: "Reverted snooze",
    hint: "A person reverted the applied fix. Nothing to do.",
  },
  "non-auto-fixable": NON_AUTO_FIXABLE_COPY,
  // Same gate, two keys: the transition-reason marker above, the eval_result token
  // here. One copy object so a reworded remedy cannot land on only one of them.
  "non-auto-fixable-skip": NON_AUTO_FIXABLE_COPY,
};

// Loop-event window. 7d = one week of daily cycles — long enough that a
// weekday-only gap does not read as the mechanism stopping, short enough that a
// mechanism retired last month does not keep reporting.
export const SUPPRESSION_WINDOW_DAYS = 7;

/**
 * Reason-marker CASE → bucket key, 'other' for no match or no reason.
 * Each arm binds its prefix as a parameter — no literal is concatenated into SQL.
 */
export function buildReasonCase(prefixes: Readonly<Record<string, string>>): Prisma.Sql {
  return Prisma.sql`CASE ${Prisma.join(
    Object.entries(prefixes).map(
      ([cause, prefix]) =>
        Prisma.sql`WHEN last_transition_reason LIKE ${`${prefix}%`} THEN ${cause}`,
    ),
    " ",
  )} ELSE 'other' END`;
}

// The reason carries the cap's record under other opening words: the cap closed the row
// and a later reason was stamped over it. Bound parameters only, as in buildReasonCase.
export function buildCapOverwrittenPredicate(): Prisma.Sql {
  return Prisma.sql`(last_transition_reason NOT LIKE ${`${APPLY_CAP_REASON_PREFIX}%`}
        AND last_transition_reason ~ ${APPLY_CAP_RECORD_PATTERN})`;
}

// A closed row is capped when its reason opens with the cap's stamp or is overwritten as above.
export function buildApplyCapPredicate(): Prisma.Sql {
  return Prisma.sql`(last_transition_reason LIKE ${`${APPLY_CAP_REASON_PREFIX}%`}
        OR ${buildCapOverwrittenPredicate()})`;
}

/**
 * The parked CASE: an overwritten cap record is read before any opener and is
 * APPLY_CAP_OVERWRITTEN_CAUSE; every other reason takes buildReasonCase's arm for its
 * opening words, as before.
 */
export function buildParkedReasonCase(): Prisma.Sql {
  return Prisma.sql`CASE WHEN ${buildCapOverwrittenPredicate()} THEN ${APPLY_CAP_OVERWRITTEN_CAUSE}
    ELSE ${buildReasonCase(SUPPRESSION_REASON_PREFIXES)} END`;
}

/** The cap record a reason carries, read with APPLY_CAP_RECORD_PATTERN; null when it carries none. */
export function getApplyCapRecord(reason: string | null): ImprovementApplyCapRecord | null {
  const found = reason === null ? null : new RegExp(APPLY_CAP_RECORD_PATTERN).exec(reason);
  if (reason === null || found === null) return null;
  const opener = Object.entries(SUPPRESSION_REASON_PREFIXES).find(([, prefix]) =>
    reason.startsWith(prefix),
  );
  const isOverwritten = !reason.startsWith(APPLY_CAP_REASON_PREFIX);
  return {
    applied_proposals: Number(found[1]),
    cap: Number(found[2]),
    is_overwritten: isOverwritten,
    overwritten_by:
      isOverwritten && opener !== undefined ? (SUPPRESSION_CAUSE_COPY[opener[0]]?.label ?? null) : null,
  };
}

// A cause with no copy entry still surfaces — an unlabelled bucket is a bug report,
// an omitted one is a silent hole of exactly the kind this field exists to close.
export function suppressionBucket(cause: string, count: number, agents: number) {
  const copy = SUPPRESSION_CAUSE_COPY[cause];
  return {
    cause,
    label: copy?.label ?? cause,
    count,
    agents,
    hint: copy?.hint ?? "Unrecognized suppression cause — no operator copy exists for it yet.",
  };
}
