"""The A/A harness's fixed contract and the pure readings of it: the AA namespace (its query
texts, thresholds, verdict tokens, frozen duration, the closed fingerprint scope and the refusal
and restart reasons), the fingerprint of an installed manifest's scoped entries, the check that a
code tree is the install its own config.toml declares, and the join, sink and overall verdicts
with the result payload they fill. The balance, delivery and engine criteria are in aa_criteria.py.
No stage and no read or write of the ledger lives here.

Stdlib and sibling parts only, so it imports on an install's python3 3.9. Nothing here reads a
daemon_cycle global or the environment: a test's patch of `daemon_cycle.X` and a reload of
daemon_cycle reach only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from collections.abc import Mapping
import json
import os
from pathlib import Path
import re
from types import SimpleNamespace

from daemon_cycle_parts.aa_records import AaCriterion, AaFingerprintUnreadable, AaWindow
from daemon_cycle_parts.manifest_lines import _get_lines_without_row
from daemon_cycle_parts.manifest_records import ManifestIngest
from daemon_cycle_parts.stage_log import _describe_fault, _warn_aa


AA = SimpleNamespace(
    SQL=SimpleNamespace(
        # latest aa-start → its id, whether its aa-result or invalidation exists (either closes
        # it), the fingerprint and recorded_at
        # (window start) of the newest aa-start / aa-restart row since it, the start's frozen
        # duration, and that newest row's id (the window's arm salt)
        LATEST_START=(
            "SELECT s.id, EXISTS (SELECT 1 FROM core.autoagent_trial_ledger r "
            "WHERE (r.event = %(result)s AND r.dedupe_key = %(result_prefix)s::text || s.id::text) "
            "OR (r.event = %(invalidation)s "
            "AND r.dedupe_key = %(invalidation_prefix)s::text || s.id::text)), "
            "f.payload->'fingerprint', f.recorded_at, s.payload->'duration', f.id "
            "FROM core.autoagent_trial_ledger s CROSS JOIN LATERAL ("
            "SELECT id, payload, recorded_at FROM core.autoagent_trial_ledger "
            "WHERE event = ANY(%(fingerprinted)s) AND id >= s.id ORDER BY id DESC LIMIT 1) f "
            "WHERE s.event = %(start)s ORDER BY s.id DESC LIMIT 1"
        ),
        # one start → its aa-result's overall (NULL = none landed), then the reason and dedupe key
        # of the aa-restart row that opened its window (NULLs = the window is the start's own)
        STANDING=(
            "SELECT (SELECT payload->>'overall' FROM core.autoagent_trial_ledger "
            "WHERE event = %(result)s AND dedupe_key = %(result_key)s), "
            "(SELECT payload->>'reason' FROM core.autoagent_trial_ledger "
            "WHERE event = %(restart)s AND id = %(salt_id)s), "
            "(SELECT dedupe_key FROM core.autoagent_trial_ledger "
            "WHERE event = %(restart)s AND id = %(salt_id)s)"
        ),
        # whether an aa-start row carries the id → the cause its invalidation records, NULL = none
        INVALIDATION=(
            "SELECT EXISTS (SELECT 1 FROM core.autoagent_trial_ledger "
            "WHERE event = %(start)s AND id = %(start_id)s), "
            "(SELECT payload->>'cause' FROM core.autoagent_trial_ledger "
            "WHERE event = %(event)s AND dedupe_key = %(dedupe_key)s)"
        ),
        # roster outcomes in the window → (all, those carrying agent_id + session_id that join a spawn)
        JOIN_COVERAGE=(
            "SELECT count(*), count(*) FILTER (WHERE o.agent_id IS NOT NULL "
            "AND o.session_id IS NOT NULL AND EXISTS (SELECT 1 FROM core.spawn_manifest m "
            "WHERE m.agent_id = o.agent_id)) FROM core.outcomes o "
            "WHERE o.agent = ANY(%(agents)s) AND o.record_ts >= %(start)s AND o.record_ts < %(end)s"
        ),
        # given salt ids naming one of the events → id, event, agent, canary hash, decision row
        SALT_ROWS=(
            "SELECT s.id, s.event, s.agent, s.payload->'canary'->>'text_sha256', EXISTS ("
            "SELECT 1 FROM core.autoagent_trial_ledger d "
            "WHERE d.dedupe_key = s.trial_key || ':decision') "
            "FROM core.autoagent_trial_ledger s "
            "WHERE s.event = ANY(%(events)s) AND s.id = ANY(%(ids)s)"
        ),
        # MANIFEST spool closes recorded from the window start → (spool, lines read, lines without a row)
        SPOOL_CLOSES=(
            "SELECT subject, lines_read, lines_without_row FROM core.autoagent_loop_events "
            "WHERE eval_result = %(event)s AND event_ts >= %(start)s"
        ),
        # whether the window's extension row (keyed on its start and salt) exists
        EXTENSION=(
            "SELECT EXISTS (SELECT 1 FROM core.autoagent_trial_ledger "
            "WHERE event = %(event)s AND dedupe_key = %(dedupe_key)s)"
        ),
        # the window days of the start's landed instrument verdict row; no row before it lands
        VERDICT_DAYS=(
            "SELECT (payload->>'window_days')::int FROM core.autoagent_trial_ledger "
            "WHERE event = %(event)s AND dedupe_key = %(dedupe_key)s"
        ),
    ),
    SPOOL_CLOSE_COUNTS_MIGRATION="20261010000000_add_loop_event_spool_close_counts",
    UNDEFINED_COLUMN_SQLSTATE="42703",
    MINIMUM_JOIN_PERCENT=95,
    # a sample-ratio test on every agent from 200 spawns; delivery on 99% of treatment spawns
    BALANCE=SimpleNamespace(MINIMUM_SPAWNS=200, ALPHA=0.01),
    MINIMUM_DELIVERY_PERCENT=99,
    TOOL_USE_GUARDRAIL="tool_use",
    VERDICT=SimpleNamespace(
        PASS="pass", FAIL="fail", PENDING_ARMS="pending-arms", VOID="void"
    ),
    # frozen in the start row: 14 days; 28 when one of the five busiest agents has < 200 spawns
    DURATION={
        "days": 14,
        "extended_days": 28,
        "busiest_agents": 5,
        "minimum_spawns": 200,
    },
    # installed manifest entries a restart keys on: the code that writes or reads the A/A evidence,
    # bodies and each migration on a criterion table; live file bytes are never hashed. A closed
    # list, kept closed by autoagent/test/test_aa_scope_coverage.py
    SCOPE=SimpleNamespace(
        FILES=frozenset(
            {
                "hooks/inject-scope-rules.sh",
                "hooks/hook-utils.sh",
                "hooks/track-outcome.sh",
                "hooks/_outcome_signal.py",
                "hooks/_pg_learning_dualwrite.py",
                "scripts/_pg_dual_write_daemon.py",
                # evidence writers
                "hooks/agent-tracker.sh",
                "hooks/advisory-subagent-budget.sh",
                "hooks/_pg_dual_write.py",
                "hooks/_pg-write.py",
                "hooks/_pg_outcome_dualwrite.py",
                # what the evidence path sources, imports or runs
                "hooks/lib/pipe-drain.sh",
                "hooks/lib/project-env-drop.sh",
                "hooks/lib/project-settings-guard.sh",
                "hooks/lib/code-based-grader.sh",
                "hooks/lib/review-flag-reasons.sh",
                "hooks/lib/scope-match.sh",
                "hooks/lib/style-ref-consts.sh",
                "hooks/lib/styleref-roster.sh",
                "hooks/lib/hook-utils.sh",
                "hooks/lib/worktree-lock.sh",
                "hooks/lib/open-stop.sh",
                "hooks/lib/doc-ids.sh",
                "hooks/lib/monitor-port-pin.sh",
                "hooks/lib/style_ref_match.py",
                "hooks/lib/transcript_tail.py",
                "hooks/lib/spawn_type.py",
                "hooks/lib/reading_command.py",
                "hooks/lib/process_listing.py",
                "hooks/lib/trash_rm.py",
                "hooks/_learning_log_limits.py",
                "hooks/_pg_connect.py",
                "hooks/ga_paths.py",
                "hooks/daemon_config.py",
                "hooks/claude_call_sandbox.py",
                "hooks/claude_auth_failure.py",
                "hooks/compliance_telemetry.py",
                "scripts/lib/atrium-config.sh",
                "scripts/lib/apply-lock.sh",
                "scripts/lib/claude-memory-dir.sh",
                "scripts/lib/path-guard.sh",
                "scripts/lib/ga-python.sh",
            }
        ),
        DIRS=("autoagent/", "agents/"),
        MIGRATION=re.compile(r"monitor/prisma/migrations/[^/]+/migration\.sql"),
        # the six tables the A/A criteria read
        TABLE_NAME=re.compile(
            r'\bcore"?\."?(?:spawn_manifest|agent_events|budget_overages|outcomes'
            r'|autoagent_loop_events|autoagent_trial_ledger)\b'
        ),
    ),
    # an install's rendered config names the code tree it was installed as
    INSTALL=SimpleNamespace(
        CONFIG="config.toml",
        SECTION="[paths]",
        ROOT_KEY="root",
    ),
    RESTART_REASON=SimpleNamespace(
        CHANGED="fingerprint-changed", UNREADABLE="fingerprint-unreadable"
    ),
    REFUSAL=SimpleNamespace(
        MANIFEST_UNREADABLE="manifest-unreadable",
        ALREADY_OPEN="already-open",
        LEDGER_UNREADABLE="ledger-unreadable",
        LEDGER_UNWRITABLE="ledger-unwritable",
        UNKNOWN_START="unknown-start",
        CAUSE_MISSING="cause-missing",
        OPEN_UNCONFIRMED="open-unconfirmed",
    ),
)


def get_aa_fingerprint(root: Path) -> dict[str, str]:
    """The installed manifest's `.hashes` entries in the A/A scope: the evidence-path files,
    `autoagent/`, `agents/`, and each migration whose installed SQL names a criterion table.

    Raises AaFingerprintUnreadable on an unreadable or malformed manifest, an unreadable
    listed migration, or no scoped entry.
    """
    manifest = root / "manifest.json"
    try:
        hashes = json.loads(manifest.read_text(encoding="utf-8"))["hashes"]
        fingerprint = {
            path: digest for path, digest in hashes.items() if _is_aa_scoped(root, path)
        }
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise AaFingerprintUnreadable(f"{manifest}: {_describe_fault(exc)}") from exc
    if not fingerprint:
        raise AaFingerprintUnreadable(f"{manifest}: no entry in the A/A scope")
    return fingerprint


def _is_aa_scoped(root: Path, path: str) -> bool:
    if path in AA.SCOPE.FILES or path.startswith(AA.SCOPE.DIRS):
        return True
    if AA.SCOPE.MIGRATION.fullmatch(path) is None:
        return False
    # selection only: the installed SQL decides membership, its manifest hash is what is kept
    return (
        AA.SCOPE.TABLE_NAME.search((root / path).read_text(encoding="utf-8"))
        is not None
    )


def _get_install_refusal(root: Path) -> str | None:
    """None when root passes _is_install_tree; otherwise the refusal, naming only that check.

    Guards exactly four entries, each as its first check:
    - run_cycle when it writes (skip_loop_emit False): the whole cycle, reads included,
      by raising InstallRefusedError, which _main ends with
      ExitCode.CYCLE_INSTALL_REFUSED;
    - run_aa_stage, run_trial_stage and ingest_manifest_log, whose own checks cover a
      direct call.
    Not guarded: run_cycle in no-write mode (--dry-run, --skip-loop-emit), start_aa
    (--aa-start, the explicit command to open an A/A; a cycle opens its first one inside
    run_aa_stage, behind that entry's check), and a direct call to any other writing stage —
    run_shadow_stage among them.
    """
    if _is_install_tree(root):
        return None
    return (
        f"no {AA.INSTALL.CONFIG} in code tree {root} declares that tree as its "
        f"{AA.INSTALL.SECTION}.root"
    )


def _is_install_tree(root: Path) -> bool:
    """True when root is the install its own rendered config.toml declares as [paths].root.
    Compared by identity, so a symlinked path to the install matches."""
    declared = _get_config_root(root / AA.INSTALL.CONFIG)
    if declared is None or not Path(declared).is_absolute():
        return False
    try:
        return os.path.samefile(declared, root)
    except OSError:
        return False


def _get_config_root(config: Path) -> str | None:
    """[paths].root as scripts/lib/atrium-config.sh → atrium_toml_get reads it; None when the
    file or the key is absent or unreadable."""
    return _read_toml_value(config, AA.INSTALL.SECTION, AA.INSTALL.ROOT_KEY)


_TOML_BLANK = "[ \t\r\f\v]"


def _read_toml_value(config: Path, table: str, key: str) -> str | None:
    """One scalar from one config.toml table, or None when the file or the key is absent.

    The grammar of scripts/lib/atrium-config.sh → atrium_toml_get, line for line: a table opens
    at a line starting `[` and is compared with its whitespace removed, the first matching key in
    the wanted table wins, a trailing `# comment` goes, and one pair of surrounding double quotes
    is dropped.

    There are three readers of this grammar and they stay three on purpose: the shell one, this
    one, and hooks/lib/inject_chunk.py → read_toml_value, which runs isolated (`python3 -I -S`)
    on every agent spawn and must not depend on a second file being there. This part in turn
    takes nothing from hooks/. autoagent/test/test_toml_reader_parity.py reads one table of
    config texts through all three and fails when any two disagree.
    """
    try:
        lines = config.read_text(encoding="utf-8").split("\n")
    except (OSError, ValueError):
        return None
    wanted = re.compile("^%s*%s%s*=" % (_TOML_BLANK, re.escape(key), _TOML_BLANK))
    current = ""
    for line in lines:
        if re.match("^%s*\\[" % _TOML_BLANK, line):
            current = re.sub(_TOML_BLANK, "", line)
        if current != table or not wanted.match(line):
            continue
        value = re.sub("^[^=]*=%s*" % _TOML_BLANK, "", line, count=1)
        value = re.sub("%s*(#.*)?$" % _TOML_BLANK, "", value, count=1)
        if value.startswith('"'):
            value = value[1:]
        if value.endswith('"'):
            value = value[:-1]
        return value
    return None


def _get_aa_result_payload(
    window: AaWindow, criteria: Mapping[str, AaCriterion]
) -> dict:
    return {
        "window": {
            "start": window.start.isoformat(),
            "end": window.end.isoformat(),
            "days": window.days,
        },
        "criteria": {
            name: {"verdict": criterion.verdict, **criterion.detail}
            for name, criterion in criteria.items()
        },
        "overall": get_aa_overall(criteria),
    }


def get_aa_join_criterion(outcomes: int, joined: int) -> AaCriterion:
    """Join coverage: at least MINIMUM_JOIN_PERCENT of the window's roster outcomes joined; none fails."""
    is_covered = outcomes > 0 and joined * 100 >= outcomes * AA.MINIMUM_JOIN_PERCENT
    return AaCriterion(
        AA.VERDICT.PASS if is_covered else AA.VERDICT.FAIL,
        {"outcomes": outcomes, "joined": joined},
    )


def _get_aa_sink_criterion(
    closes: dict[str, tuple[int | None, int | None]] | None,
    manifest_ingest: ManifestIngest | None,
) -> AaCriterion:
    """Sink: every MANIFEST spool closed since the window start kept a row per line read.

    The close rows plus this cycle's ingest, each spool once; a close without its counts fails it
    by name, and a schema without the count columns fails it with a named WARN.
    """
    if closes is None:
        _warn_aa(
            "sink: core.autoagent_loop_events has no lines_read / lines_without_row "
            f"(apply migration {AA.SPOOL_CLOSE_COUNTS_MIGRATION})",
            "the sink criterion fails",
        )
        return AaCriterion(AA.VERDICT.FAIL, {"count_columns_absent": True})
    counts = dict(closes)
    if manifest_ingest is not None:  # this cycle's own rows are among closes → keyed once by spool
        counts.update(
            (close.spool, (close.lines_read, _get_lines_without_row(close)))
            for close in manifest_ingest.closed
        )
    uncounted = sorted(
        spool for spool, (read, lost) in counts.items() if read is None or lost is None
    )
    lost = sum(lost for read, lost in counts.values() if read is not None and lost is not None)
    return AaCriterion(
        AA.VERDICT.PASS if lost == 0 and not uncounted else AA.VERDICT.FAIL,
        {"spools": len(counts), "lines_lost": lost, "uncounted_closes": uncounted},
    )


def get_aa_overall(criteria: Mapping[str, AaCriterion]) -> str:
    """Pass only when every criterion passes; a failure outranks pending arms."""
    verdicts = {criterion.verdict for criterion in criteria.values()}
    if AA.VERDICT.FAIL in verdicts:
        return AA.VERDICT.FAIL
    if AA.VERDICT.PENDING_ARMS in verdicts:
        return AA.VERDICT.PENDING_ARMS
    return AA.VERDICT.PASS
