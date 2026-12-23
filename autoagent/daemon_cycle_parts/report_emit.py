"""The cycle report on its way out: the dict a report serializes to, with the run nonce the
driver handed this run when the environment carries a well-formed one, its JSON text, and the
atomic write of that text into the reports directory.

daemon_cycle.py imports the names it calls from here. Stdlib and
cycle_records.py only, so it imports on an install's python3 3.9. The nonce is read from the
environment at each call. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from dataclasses import asdict
from pathlib import Path

from daemon_cycle_parts.cycle_records import CycleReport


def emit_report(report: CycleReport, out_path: Path) -> None:
    """Atomic JSON write — mktemp + os.replace within the same directory."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(_report_to_dict(report), ensure_ascii=False, indent=2)
    fd, tmp_name = tempfile.mkstemp(
        prefix=out_path.name + ".",
        suffix=".tmp",
        dir=str(out_path.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.write("\n")
        os.replace(tmp_name, out_path)
    except OSError:
        # Best-effort cleanup of the tempfile on failure.
        try:
            os.unlink(tmp_name)
        except FileNotFoundError:
            pass
        raise


RUN_NONCE_ENV = "AUTOAGENT_RUN_NONCE"
_RUN_NONCE_RE = re.compile(r"^[0-9a-f]{32,128}$")


def get_run_nonce() -> str | None:
    """This run's nonce from daemon-cycle.sh; None when unset or malformed (no field written)."""
    nonce = os.environ.get(RUN_NONCE_ENV, "")
    return nonce if _RUN_NONCE_RE.fullmatch(nonce) else None


def _report_to_dict(report: CycleReport) -> dict:
    # the driver pushes a report only when it carries the nonce it handed this run
    nonce = get_run_nonce()
    return {
        **({"run_nonce": nonce} if nonce is not None else {}),
        "cycle_date": report.cycle_date,
        "generated_at": report.generated_at,
        "patterns_processed": report.patterns_processed,
        "cost_guard": report.cost_guard,
        "patches": [asdict(p) for p in report.patches],
        "manifest_ingest": (
            asdict(report.manifest_ingest) if report.manifest_ingest is not None else None
        ),
        "power_check": report.power_check,
        "aa_state": report.aa_state,
    }


def render_report_json(report: CycleReport) -> str:
    """Convenience: return the JSON string (used by --stdout mode)."""
    return json.dumps(_report_to_dict(report), ensure_ascii=False, indent=2)
