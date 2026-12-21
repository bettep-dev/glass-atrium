#!/usr/bin/env python3
# _pg_push_autoagent_cycle.py — invoked by daemon-cycle.sh after the cycle
# stage emits ~/.glass-atrium/data/daemon-reports/autoagent-YYYY-MM-DD.json.
#
# Reads the daily JSON (env OUT_PATH) and pushes:
#   * core.daemon_runs (daemon_name='autoagent', run_date=CYCLE_DATE) with
#     aggregate stats (cost_guard_state, patches_count, patches_apply_count,
#     patches_reject_count).
#   * core.daemon_run_payload (FK 1:1) with the full JSON blob.
#   * core.autoagent_proposals — one UPSERT per patches[] entry, keyed by
#     (cycle_date, pattern_label, target_file). cost_guard_state is the
#     cycle-level snapshot copied to every proposal row. A patch carrying a
#     preregistration_payload object goes as one combined op: the UPSERT and its
#     live pre-registration in one transaction. Any other non-None value is a
#     named fault for that patch alone — nothing sent, never the plain write.
#
# Run-row-only mode (`--run-row-only`, RUN_ROW_STAGE=apply|aggregate): for a dispatch whose
# cycle stage wrote no report of its own (--apply-only / --aggregate-only). It reads NO report —
# OUT_PATH is ignored — and sends exactly one ensure_daemon_run op: the day's core.daemon_runs row
# is inserted with zero patch counts, status partial (never ok: no cycle ran) and a notes line
# that opens with RUN_ROW_ONLY_NOTE_PREFIX and names the stage, only when the date has no row
# yet; a row an earlier writing run left is kept as it is. Never a payload, a proposal or a
# pre-registration. It exists so the apply-health compose that follows an apply-only run has a
# row to fold into; the compose keeps such a row from reading ok whatever the apply verdict.
#
# All writes go through the sibling _pg_dual_write_daemon.py
# (subprocess) so retry / hook_failures / fail-loud-and-skip semantics
# match wiki-sync.sh and daemon-cycle.sh writes.
#
# Exit code: 0 when every attempted PG write committed (or the cycle had
# nothing to push — missing/empty/unparseable report); 1 when one or more
# writes FAILED (DB down / connection refused, a rolled-back combined write) or a
# patch was refused. The daemon still never BLOCKS —
# every write is attempted and each failure is recorded to core.hook_failures +
# stderr — but a failed cycle now surfaces non-zero so daemon-cycle.sh folds it
# into PIPELINE_RC and the log aggregator sees a degraded run (DF-16).

import json
import os
import subprocess
import sys
from datetime import datetime, timezone

OUT_PATH = os.environ.get("OUT_PATH", "")
CYCLE_DATE = os.environ.get("CYCLE_DATE", "")
CYCLE_STARTED_AT = os.environ.get("CYCLE_STARTED_AT", "")

# Daemon failure_class token (hyphen) ↔ core.daemon_runs status enum (underscore).
# Token SoT is daemon_cycle.FAILURE_CLASS_QUOTA; kept as a literal here to avoid
# importing daemon_cycle (heavy config resolution at import) into the writer.
_FAILURE_CLASS_QUOTA = "quota-limit"
_STATUS_QUOTA_EXCEEDED = "quota_exceeded"
# Sibling of this module — scripts/ is consumed in place from the store.
HELPER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_pg_dual_write_daemon.py")
# The writer imports psycopg, so it starts under the interpreter this module runs in — the one the
# cycle wrapper resolved (the install's pinned environment, else python3).
_PYTHON = sys.executable or "python3"
# The PatchResult field the cycle fills, read here under the same name.
_PREREGISTRATION_KEY = "preregistration_payload"


def _aggregate(payload):
    patches = payload.get("patches") or []
    apply_count = 0
    reject_count = 0
    for p in patches:
        if not isinstance(p, dict):
            continue
        cls = p.get("classification") or ""
        # Free-form daemon labels: anything starting with body-/frontmatter- is
        # an apply candidate; "reject" is a reject. See helper's
        # _CLASSIFICATION_TO_ENUM for the canonical mapping.
        if cls == "reject":
            reject_count += 1
        elif cls.startswith("body-") or cls.startswith("frontmatter-"):
            apply_count += 1
        else:
            # Unknown labels collapse to reject for the count (consistent
            # with the helper's defensive coercion).
            reject_count += 1
    cg = payload.get("cost_guard") or {}
    # cost_guard in the daemon JSON is a dict of policy params (max_haiku_calls
    # etc.), not a state enum. Derive a single ok/warn/block snapshot from
    # observable signals: if any patch has a non-empty error -> warn; otherwise
    # ok. The schema enum allows ok/warn/block — block is reserved for explicit
    # cost-guard tripwires which the current daemon cycle does not surface.
    saw_error = any(
        isinstance(p, dict) and (p.get("error") or "").strip() for p in patches
    )
    cost_guard_state = "warn" if saw_error else "ok"
    # If the policy dict explicitly has a state field, prefer it (the daemon now
    # emits it). 'infra_fault' is the auth/401 (credential outage) state — it MUST
    # be in the accepted set, else the new value is silently dropped and saw_error
    # forces 'warn', mislabeling a credential outage as a spending warning.
    explicit_state = cg.get("state") if isinstance(cg, dict) else None
    if explicit_state in ("ok", "warn", "block", "infra_fault"):
        cost_guard_state = explicit_state

    # Status accuracy: subdivide the former blanket 'partial' by the failure_class
    # of the error-bearing patches (same set that drives saw_error, so the ok vs
    # non-ok boundary is unchanged). A cycle whose failures are ALL quota-limit is
    # an external usage ceiling, not a code fault → 'quota_exceeded' (monitor
    # renders "Usage limit"). Mixed / other / malformed-or-absent failure_class
    # stays 'partial' — never a silent 'ok'.
    failing_classes = {
        (p.get("failure_class") or "").strip()
        for p in patches
        if isinstance(p, dict) and (p.get("error") or "").strip()
    }
    if not saw_error:
        status = "ok"
    elif failing_classes == {_FAILURE_CLASS_QUOTA}:
        status = _STATUS_QUOTA_EXCEEDED
    else:
        status = "partial"
    return {
        "patches_count": len(patches),
        "patches_apply_count": apply_count,
        "patches_reject_count": reject_count,
        "cost_guard_state": cost_guard_state,
        "status": status,
        "patches": patches,
    }


def _invoke_helper(envelope):
    """Invoke the dual-write helper for one envelope; return True on a committed
    write, False on any failure.

    The helper exits with a named non-zero code on every internal failure path
    (2 envelope-parse / 3 unknown-op / 4 PG-write-after-retry / 5 psycopg-absent),
    so the exit code IS a success discriminator. The stdout token stays a
    belt-and-suspenders conjunct: a committed write emits the elapsed_ms integer
    on stdout, every failure path emits nothing there. stderr is inherited so the
    log aggregator still sees the pg_write=ok/fail line.
    """
    try:
        result = subprocess.run(
            [_PYTHON, HELPER],
            input=json.dumps(envelope),
            text=True,
            timeout=10,
            check=False,
            stdout=subprocess.PIPE,
        )
    except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip
        sys.stderr.write(
            "[autoagent-cycle-pg] helper invocation failed (op=%s): %s\n"
            % (envelope.get("op", "?"), str(exc).replace('"', "'"))
        )
        return False
    # Committed = named exit 0 AND the elapsed_ms stdout token; every helper
    # failure path fails both conjuncts.
    return result.returncode == 0 and bool((result.stdout or "").strip())


RUN_ROW_ONLY_FLAG = "--run-row-only"
# The dispatch modes that write no report of their own → the stages a run-row-only record names.
RUN_ROW_STAGES = ("apply", "aggregate")
# What a run-row-only record's notes open with. The apply-health compose reads the same words
# (scripts/_pg_dual_write_daemon.py → RUN_ROW_ONLY_NOTE_PREFIX) to know the row holds no cycle.
RUN_ROW_ONLY_NOTE_PREFIX = "run row only:"
# The status of such a record: part of a cycle ran and no patch generation did, so the day never
# reads as a clean cycle. A full cycle that runs later the same date replaces the row with its own.
RUN_ROW_ONLY_STATUS = "partial"


def push_run_row_only(stage):
    """Insert this dispatch's daemon_runs row when the date has none (ensure_daemon_run); 0 on a
    committed write, 1 on a failed one or an unknown stage. Reads no report. The row's status is
    RUN_ROW_ONLY_STATUS, never ok: a day whose full cycle did not run must not read as clean."""
    if not CYCLE_DATE:
        sys.stderr.write("[autoagent-cycle-pg] run-row-only: missing CYCLE_DATE; skipping\n")
        return 0
    if stage not in RUN_ROW_STAGES:
        sys.stderr.write(
            "[autoagent-cycle-pg] run-row-only refused: RUN_ROW_STAGE=%r (accepted: %s)\n"
            % (stage, " ".join(RUN_ROW_STAGES))
        )
        return 1
    ended_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    envelope = {
        "op": "ensure_daemon_run",
        "args": {
            "daemon_name": "autoagent",
            "run_date": CYCLE_DATE,
            "started_at": CYCLE_STARTED_AT or ended_at,
            "ended_at": ended_at,
            "status": RUN_ROW_ONLY_STATUS,
            "cost_guard_state": "ok",
            "patches_count": 0,
            "patches_apply_count": 0,
            "patches_reject_count": 0,
            "notes": "%s %s-only dispatch, no patch generation" % (RUN_ROW_ONLY_NOTE_PREFIX, stage),
        },
    }
    if _invoke_helper(envelope):
        return 0
    sys.stderr.write(
        "[autoagent-cycle-pg] run-row-only write failed — exiting non-zero for the log aggregator\n"
    )
    return 1


def main(argv=()):
    """argv: the CLI arguments (the __main__ entry passes sys.argv[1:]); none → the report push."""
    argv = list(argv)
    if argv == [RUN_ROW_ONLY_FLAG]:
        return push_run_row_only(os.environ.get("RUN_ROW_STAGE", ""))
    if argv:
        sys.stderr.write("[autoagent-cycle-pg] usage: %s [%s]\n" % (sys.argv[0], RUN_ROW_ONLY_FLAG))
        return 2
    if not OUT_PATH or not CYCLE_DATE:
        sys.stderr.write("[autoagent-cycle-pg] missing OUT_PATH or CYCLE_DATE; skipping\n")
        return 0
    if not os.path.isfile(OUT_PATH):
        sys.stderr.write("[autoagent-cycle-pg] OUT_PATH missing: %s; skipping\n" % OUT_PATH)
        return 0
    # Skip 0-byte files (cycle stage failed before writing any content).
    try:
        if os.path.getsize(OUT_PATH) == 0:
            sys.stderr.write("[autoagent-cycle-pg] OUT_PATH 0-byte: %s; skipping\n" % OUT_PATH)
            return 0
    except OSError as exc:
        sys.stderr.write(
            "[autoagent-cycle-pg] stat failed: %s\n" % str(exc).replace('"', "'")
        )
        return 0

    try:
        with open(OUT_PATH, encoding="utf-8") as fh:
            payload = json.load(fh)
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(
            "[autoagent-cycle-pg] JSON parse failed: %s\n"
            % str(exc).replace('"', "'")
        )
        return 0

    stats = _aggregate(payload)
    ended_at = payload.get("generated_at") or CYCLE_STARTED_AT
    try:
        source_mtime = int(os.path.getmtime(OUT_PATH))
    except OSError:
        source_mtime = 0

    run_env = {
        "op": "write_daemon_run",
        "args": {
            "daemon_name": "autoagent",
            "run_date": CYCLE_DATE,
            "started_at": CYCLE_STARTED_AT,
            "ended_at": ended_at,
            "status": stats["status"],
            "cost_guard_state": stats["cost_guard_state"],
            "patches_count": stats["patches_count"],
            "patches_apply_count": stats["patches_apply_count"],
            "patches_reject_count": stats["patches_reject_count"],
            # A cycle's row is no run-row-only record. The upsert keeps a column this write
            # does not send, so the notes are sent, empty: an earlier apply-only or
            # aggregate-only dispatch's mark on the same date must not outlive the cycle
            # that replaces its row (the compose would read the cycle as that dispatch).
            "notes": "",
        },
    }
    payload_env = {
        "op": "write_daemon_run_payload",
        "args": {
            "daemon_name": "autoagent",
            "run_date": CYCLE_DATE,
            "payload": payload,
        },
    }

    # Track whether every attempted write committed. A DB-down cycle fails all
    # of them → non-zero exit surfaces the degraded cycle to daemon-cycle.sh.
    all_writes_ok = True
    all_writes_ok &= _invoke_helper(run_env)
    all_writes_ok &= _invoke_helper(payload_env)

    # Per-patch UPSERT into core.autoagent_proposals.
    source_file_basename = os.path.basename(OUT_PATH)
    for patch in stats["patches"]:
        if not isinstance(patch, dict):
            continue
        pattern_label = patch.get("pattern_label") or ""
        target_file = patch.get("target_file") or ""
        if not pattern_label or not target_file:
            # Schema requires both NOT NULL — skip incomplete rows but log.
            sys.stderr.write(
                "[autoagent-cycle-pg] skip patch missing label/target: %s\n"
                % json.dumps(patch)[:200]
            )
            continue
        preregistration = patch.get(_PREREGISTRATION_KEY)
        if preregistration is not None and not isinstance(preregistration, dict):
            sys.stderr.write(
                f"[autoagent-cycle-pg] patch refused (pattern_label={pattern_label}, "
                f"target_file={target_file}): {_PREREGISTRATION_KEY} is "
                f"{type(preregistration).__name__}, not an object — neither the proposal "
                "row nor its live pre-registration written\n"
            )
            all_writes_ok = False
            continue
        patch_classification = patch.get("classification") or "reject"
        # Status fallback derives from classification — a reject patch with an
        # absent/empty status settles as 'rejected', not the blanket 'pending'
        # (which would fossilize auto-reject rows). A status-less reject is the
        # gate's verdict, so never 'unadjudicated': non-verdicts carry their status.
        status_fallback = (
            "rejected" if patch_classification == "reject" else "pending"
        )
        proposal_env = {
            "op": "write_autoagent_proposal",
            "args": {
                "cycle_date": CYCLE_DATE,
                "pattern_label": pattern_label,
                "target_file": target_file,
                "target_agent": patch.get("pattern_agent"),
                "classification": patch_classification,
                "rationale": patch.get("rationale"),
                "haiku_status": patch.get("haiku_status"),
                # approval_tier is derived inside the helper from classification;
                # pass through any explicit override the daemon emits later.
                "approval_tier": patch.get("approval_tier") or "",
                "status": patch.get("status") or status_fallback,
                # The pusher's own token, not a patch field: PatchResult declares
                # no actor, and the cycle push is what produced this status.
                "reviewed_by": "daemon-cycle-push",
                "proposed_diff": patch.get("proposed_diff"),
                "cost_guard_state": stats["cost_guard_state"],
                "source_file": source_file_basename,
                "source_file_mtime": source_mtime,
                # Pre-verify dual-write — daemon_cycle_parts/models.py PatchResult emits
                # 4 fields (passed/status/rationale/axes); axes is dict.
                "pre_verify_passed": patch.get("pre_verify_passed"),
                "pre_verify_status": patch.get("pre_verify_status", ""),
                "pre_verify_rationale": patch.get("pre_verify_rationale", ""),
                "pre_verify_axes": patch.get("pre_verify_axes") or {},
                # Proposal-row labels from daemon_cycle_parts/models.py PatchResult;
                # confidence_observed has no producer → None (helper stores NULL).
                "confidence_observed": patch.get("confidence_observed"),
                "project_key": patch.get("project_key") or "",
                "promotion_tier": patch.get("promotion_tier") or "",
                # Absent → None; the helper stores NULL and a re-push keeps a stored pair.
                "learning_pattern_id": patch.get("learning_pattern_id"),
                "generator_input_version": patch.get("generator_input_version"),
            },
        }
        if preregistration is not None:
            proposal_env = {
                "op": "write_autoagent_proposal_preregistration",
                "args": {**proposal_env["args"], _PREREGISTRATION_KEY: preregistration},
            }
        all_writes_ok &= _invoke_helper(proposal_env)

    if not all_writes_ok:
        sys.stderr.write(
            "[autoagent-cycle-pg] one or more PG writes failed or patches were refused "
            "— exiting non-zero for the log aggregator\n"
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
