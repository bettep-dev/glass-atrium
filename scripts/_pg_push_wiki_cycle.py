#!/usr/bin/env python3
# _pg_push_wiki_cycle.py — invoked by wiki-daemon-cycle.sh after stages complete.
#
# Reads the daily wiki JSON report (env OUT_PATH) and pushes two rows:
#   * core.daemon_runs (daemon_name='wiki', run_date=CYCLE_DATE) with aggregate stats
#   * core.daemon_run_payload (FK 1:1) with the full JSON blob
# The wrapper names the stages that failed (env FAILED_STAGES); when they left no report at all,
# the run row alone is pushed.
#
# wiki-daily-compile.sh, the first step of the same job, has usually written that
# core.daemon_runs row already, with its own verdict. This push therefore MERGES into it
# (helper op merge_daemon_run): the row keeps the worse of the two statuses and the first
# start time, and ends when this step's stages are over.
#
# Both writes go through the sibling _pg_dual_write_daemon.py (subprocess)
# so retry / hook_failures / fail-loud-and-skip semantics are preserved
# identically to wiki-sync.sh writes.
#
# Exit codes:
#   0 — happy path (helpers invoked; their own failures are logged but not propagated)
#   2 — env_missing OR path_missing with no failed stage (invalid invocation; caller must detect)
#   3 — parse_error (OUT_PATH contains non-JSON; surfaced to <data root>/logs/wiki-daemon-loop.log)
# Helper subprocess failures still suppressed (return 0) — the helper now exits
# with a named non-zero code per failure path, but this pusher deliberately does
# not propagate it: the daemon must not block on PG transient errors.

import json
import os
import subprocess
import sys
from datetime import datetime, timezone

OUT_PATH = os.environ.get("OUT_PATH", "")
CYCLE_DATE = os.environ.get("CYCLE_DATE", "")
CYCLE_STARTED_AT = os.environ.get("CYCLE_STARTED_AT", "")
# Space-separated stages that were asked for and failed or could not start; a stage left out by
# the run's mode is not named.
FAILED_STAGES = os.environ.get("FAILED_STAGES", "")
# Sibling of this module — scripts/ is consumed in place from the store.
HELPER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_pg_dual_write_daemon.py")
# The writer imports psycopg, so it starts under the interpreter this module runs in — the one the
# cycle wrapper resolved (the install's pinned environment, else python3).
_PYTHON = sys.executable or "python3"


def _is_index_sync_incomplete(result):
    """True when the report records a forced index sync that did not complete: skipped because
    the sync script could not be run, or run and failed. A report with no sync record (a stage
    mode that runs none) and a sync the operator switched off (mode 'dry-run') are not faults."""
    if not isinstance(result, dict):
        return False
    mode = result.get("mode")
    if mode == "dry-run":
        return False
    return not (mode == "real" and result.get("exit_code") == 0)


def _has_failed_model_call(dedup):
    """True when the duplicate check, the one stage of this step that calls the model, counted a
    failed call: dedup_proposals.llm_errors, error class → count. A report without the stage, and
    calls the operator switched off (--skip-llm, --dry-run), count none."""
    return isinstance(dedup, dict) and bool(dedup.get("llm_errors"))


def _aggregate(payload, failed_stages):
    deadlinks_count = (
        len(payload.get("deadlink_fixes") or [])
        + len(payload.get("deadlink_dryrun") or [])
    )
    # If dedup_proposals is a dict (current), count the list length under the proposals key
    # If a list (legacy), use it as-is — defend with 0 for None/absent/other types
    _dp = payload.get("dedup_proposals")
    if isinstance(_dp, dict):
        dedup_count = len(_dp.get("proposals") or [])
    elif isinstance(_dp, list):
        dedup_count = len(_dp)
    else:
        dedup_count = 0
    # This step's own verdict; the compile step's is merged in by the database. A stage that
    # could not do its work makes the step partial: one that failed as a whole (it may have left
    # no part in the report to judge), a dead-link error, an index sync that did not complete, a
    # model call that failed.
    is_degraded = (
        bool(failed_stages)
        or bool(payload.get("deadlink_errors"))
        or _is_index_sync_incomplete(payload.get("force_index_result"))
        or _has_failed_model_call(_dp)
    )
    status = "partial" if is_degraded else "ok"
    # true_backlog is not aggregated here — it reaches PG via the verbatim JSONB
    # payload (core.daemon_run_payload.payload->'true_backlog'), the monitor's
    # read path; core.daemon_runs has no column for it. compile_ms is not named
    # either: this step compiles nothing, and a column the merge does not name
    # keeps what the compile step stored.
    return {
        "deadlinks_count": deadlinks_count,
        "dedup_count": dedup_count,
        "status": status,
    }


def main():
    # Invalid env vars → explicit failure (caller can detect)
    if not OUT_PATH or not CYCLE_DATE:
        print(
            "[wiki-cycle-push] SKIP reason=env_missing OUT_PATH=%r CYCLE_DATE=%r"
            % (OUT_PATH, CYCLE_DATE),
            file=sys.stderr,
            flush=True,
        )
        return 2
    # OUT_PATH file absent → block silent skip (a missing report with no
    # daemon_runs row created would surface as a false-negative alert).
    has_report = os.path.isfile(OUT_PATH)
    if not has_report and not FAILED_STAGES:
        print(
            "[wiki-cycle-push] SKIP reason=path_missing path=%s" % OUT_PATH,
            file=sys.stderr,
            flush=True,
        )
        return 2
    payload = {}
    try:
        if has_report:
            with open(OUT_PATH, encoding="utf-8") as fh:
                payload = json.load(fh)
    # JSON parse fail → emit 200B preview + error together (non-JSON content
    # must not be silently skipped).
    except json.JSONDecodeError as exc:
        preview = ""
        try:
            with open(OUT_PATH, "rb") as fh:
                preview = fh.read(200).decode("utf-8", errors="replace")
        except OSError:
            preview = "<unreadable>"
        print(
            "[wiki-cycle-push] SKIP reason=parse_error path=%s preview=%r error=%s"
            % (OUT_PATH, preview, exc),
            file=sys.stderr,
            flush=True,
        )
        return 3

    stats = _aggregate(payload, FAILED_STAGES)
    # The cycle wrapper starts this push once its last stage has returned, so the clock here is
    # the step's end. The report's generated_at is not: the first stage stamps it.
    ended_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    run_env = {
        "op": "merge_daemon_run",
        "args": {
            "daemon_name": "wiki",
            "run_date": CYCLE_DATE,
            "started_at": CYCLE_STARTED_AT,
            "ended_at": ended_at,
            "status": stats["status"],
            "deadlinks_count": stats["deadlinks_count"],
            "dedup_count": stats["dedup_count"],
        },
    }
    payload_env = {
        "op": "write_daemon_run_payload",
        "args": {
            "daemon_name": "wiki",
            "run_date": CYCLE_DATE,
            "payload": payload,
        },
    }

    for env in (run_env, payload_env) if has_report else (run_env,):
        try:
            subprocess.run(
                [_PYTHON, HELPER],
                input=json.dumps(env),
                text=True,
                timeout=10,
                check=False,
            )
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(
                "[wiki-cycle-pg] helper invocation failed (op=%s): %s\n"
                % (env["op"], str(exc).replace('"', "'"))
            )
    return 0


if __name__ == "__main__":
    sys.exit(main())
