"""Behavioral tests for the autoagent cycle status classifier (T4).

``_pg_push_autoagent_cycle._aggregate`` derives the ``core.daemon_runs.status``
enum from the cycle report. The protected invariant is 3-branch fidelity plus a
loud-fail fallback:
  (1) every error-bearing patch carries failure_class 'quota-limit' → the cycle
      is an external usage ceiling, NOT a code fault → 'quota_exceeded';
  (2) mixed / other failure classes → 'partial';
  (3) no error-bearing patch → 'ok';
  (4) malformed / absent failure_class on a failing patch → 'partial', never a
      silent 'ok' (pipeline loud-fail hygiene).
Successful patches (empty error) are excluded from the failing-class set, so a
cycle with successes alongside all-quota failures still reads 'quota_exceeded'.
A chronic-timeout back-off row rides branch (3) for the same reason: the
generation unit leaves its error empty because the skip is intentional, not a cycle fault.

The same writer sends each patch's proposal status: a status the patch carries is
forwarded as-is, and only an absent one falls back — `rejected` for a reject
classification (a gate verdict, never `unadjudicated`), `pending` otherwise. The
patch's pattern link and generator-input version reach the envelope as the patch
carries them, and an absent one is sent as None. A patch carrying a pre-registration
body is sent as one combined proposal-and-pre-registration write; a body that is no
object is a named fault for that patch alone, and the push exits non-zero. A bound
candidate the cycle itself serialized reaches that combined write carrying the body the
cycle built.

The report file the cycle writes for that writer carries no Solution History key,
and a reported patch carries no prior-day outcome sample count.

Run with either runner:
    python3 -m unittest autoagent.test.test_cycle_status_classification -v
    uv run --python 3.13 --with pytest pytest \\
        autoagent/test/test_cycle_status_classification.py -v
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, UTC
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_TEST_DIR = Path(__file__).resolve().parent
for _path in (_REPO_ROOT / "scripts", _REPO_ROOT / "hooks", _REPO_ROOT / "autoagent", _TEST_DIR):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

import _pg_push_autoagent_cycle as writer  # noqa: E402
from _pg_seal import seal_pg_reach  # noqa: E402

try:
    import daemon_cycle as dc

    _IMPORT_ERROR: Exception | None = None
except Exception as exc:  # noqa: BLE001 — psycopg absent → skip, not error
    dc = None  # type: ignore[assignment]
    _IMPORT_ERROR = exc

_PROBE_AGENT = "pattern-link-probe-agent"
_OP = SimpleNamespace(
    PLAIN="write_autoagent_proposal",
    COMBINED="write_autoagent_proposal_preregistration",
)
_PREREGISTRATION_PAYLOAD = {
    "metric_key": "budget_overage",
    "looks": [{"fraction": 0.25, "milestone": 281.5, "boundary": 3.9}],
}


def _patch(**overrides: object) -> dict:
    base = {
        "pattern_label": "p",
        "target_file": "f",
        "classification": "reject",
        "error": "",
        "failure_class": "",
    }
    base.update(overrides)
    return base


def _fail(failure_class: str, error: str = "boom") -> dict:
    return _patch(error=error, failure_class=failure_class)


class CycleStatusClassification(unittest.TestCase):
    def test_when_all_failures_quota_limit_then_quota_exceeded(self) -> None:
        payload = {"patches": [_fail("quota-limit"), _fail("quota-limit")]}
        self.assertEqual(writer._aggregate(payload)["status"], "quota_exceeded")

    def test_when_quota_alongside_successful_patch_then_quota_exceeded(self) -> None:
        # A clean apply (empty error) is excluded from the failing-class set.
        payload = {
            "patches": [
                _patch(classification="body-tweak", error=""),
                _fail("quota-limit"),
            ]
        }
        self.assertEqual(writer._aggregate(payload)["status"], "quota_exceeded")

    def test_when_mixed_failure_classes_then_partial(self) -> None:
        payload = {"patches": [_fail("quota-limit"), _fail("quality")]}
        self.assertEqual(writer._aggregate(payload)["status"], "partial")

    def test_when_non_quota_failure_then_partial(self) -> None:
        payload = {"patches": [_fail("chronic-timeout")]}
        self.assertEqual(writer._aggregate(payload)["status"], "partial")

    def test_when_chronic_backoff_skip_row_then_ok(self) -> None:
        # Back-off skip shape as the generation unit emits it: empty error (the
        # skip is intentional, not a cycle fault) carried alongside the
        # distinguishing haiku_status/status. Pairs with the fresh-timeout pin above — the
        # first N timeouts stay 'partial', only the backed-off row reads 'ok'.
        payload = {
            "patches": [
                _patch(
                    error="",
                    failure_class="",
                    haiku_status="skipped:chronic-timeout-backoff",
                    status="unadjudicated",
                )
            ]
        }
        self.assertEqual(writer._aggregate(payload)["status"], "ok")

    def test_when_no_error_bearing_patch_then_ok(self) -> None:
        payload = {"patches": [_patch(classification="body-tweak", error="")]}
        self.assertEqual(writer._aggregate(payload)["status"], "ok")

    def test_when_empty_patches_then_ok(self) -> None:
        self.assertEqual(writer._aggregate({"patches": []})["status"], "ok")

    def test_when_failing_patch_failure_class_absent_then_partial(self) -> None:
        # Malformed/absent failure_class on an error-bearing patch must not
        # collapse to quota_exceeded nor to a silent ok.
        payload = {"patches": [_fail("quota-limit"), _patch(error="boom")]}
        self.assertEqual(writer._aggregate(payload)["status"], "partial")

    def test_when_failing_patch_failure_class_absent_alone_then_partial(self) -> None:
        payload = {"patches": [_patch(error="boom", failure_class="")]}
        self.assertEqual(writer._aggregate(payload)["status"], "partial")


class ProposalStatusSent(unittest.TestCase):
    def _push(
        self, patches: list[dict], failing_op: str = ""
    ) -> tuple[int, list[dict], str]:
        """main() over one report → its exit code, every envelope sent, its stderr."""
        sent: list[dict] = []

        def record(envelope: dict) -> bool:
            sent.append(envelope)
            return envelope["op"] != failing_op

        stderr = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            report = Path(tmp) / "autoagent-2026-10-03.json"
            report.write_text(json.dumps({"patches": patches}), encoding="utf-8")
            with (
                mock.patch.object(writer, "OUT_PATH", str(report)),
                mock.patch.object(writer, "CYCLE_DATE", "2026-10-03"),
                mock.patch.object(writer, "_invoke_helper", side_effect=record),
                contextlib.redirect_stderr(stderr),
            ):
                exit_code = writer.main()
        return exit_code, sent, stderr.getvalue()

    def _get_sent_args(self, patch: dict) -> dict:
        exit_code, sent, _ = self._push([patch])
        self.assertEqual(exit_code, 0)
        (proposal,) = [e for e in sent if e["op"] == _OP.PLAIN]
        return proposal["args"]

    def test_the_run_row_of_a_cycle_sends_empty_notes(self) -> None:
        # the upsert keeps a column the write does not name, so a run-row-only record's notes on
        # the same date would outlive the cycle that replaces its row unless the notes are sent
        exit_code, sent, _ = self._push([_patch()])
        self.assertEqual(exit_code, 0)
        (run_row,) = [e for e in sent if e["op"] == "write_daemon_run"]
        self.assertEqual(run_row["args"]["notes"], "")
        self.assertFalse(run_row["args"]["notes"].startswith(writer.RUN_ROW_ONLY_NOTE_PREFIX))

    def test_a_carried_status_is_sent_and_only_an_absent_one_falls_back(self) -> None:
        rows = [
            ("reject without status", _patch(), "rejected"),
            ("reject with empty status", _patch(status=""), "rejected"),
            ("apply without status", _patch(classification="body-tweak"), "pending"),
            ("reject carrying unadjudicated", _patch(status="unadjudicated"), "unadjudicated"),
            ("apply carrying snoozed", _patch(classification="body-tweak", status="snoozed"), "snoozed"),
        ]
        for name, patch, expected in rows:
            with self.subTest(name):
                self.assertEqual(self._get_sent_args(patch)["status"], expected)

    def test_the_pattern_link_and_input_version_are_sent_as_the_patch_carries_them(
        self,
    ) -> None:
        rows = [
            (
                "both carried",
                _patch(learning_pattern_id=4127, generator_input_version="gen-inputs-2"),
                (4127, "gen-inputs-2"),
            ),
            ("both absent", _patch(), (None, None)),
        ]
        for name, patch, expected in rows:
            with self.subTest(name):
                args = self._get_sent_args(patch)
                self.assertEqual(
                    (args["learning_pattern_id"], args["generator_input_version"]),
                    expected,
                )

    @unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
    def test_the_generation_unit_sends_its_pattern_link_and_input_version(self) -> None:
        # Report JSON built by the cycle's own serializer, so a field the dataclass
        # drops never reaches the envelope; a synthetic pattern (row_id 0) links nothing.
        pg_reach = seal_pg_reach(self)
        for name, row_id, expected in (
            ("stored pattern", 4127, 4127),
            ("synthetic pattern", 0, None),
        ):
            with self.subTest(name):
                exit_code, sent, _ = self._push([self._build_report_patch(row_id)])
                (args,) = [e["args"] for e in sent if e["op"] == _OP.PLAIN]
                self.assertEqual(exit_code, 0)
                self.assertEqual(args["learning_pattern_id"], expected)
                self.assertEqual(
                    args["generator_input_version"], dc.GENERATOR_INPUT_VERSION
                )
                self.assertEqual([e for e in sent if e["op"] == _OP.COMBINED], [])
        self.assertEqual(pg_reach, [])

    def test_a_patch_carrying_a_preregistration_body_sends_one_combined_write_and_no_plain_one(
        self,
    ) -> None:
        unbound = _patch(classification="body-tweak", learning_pattern_id=4127)
        plain_args = self._get_sent_args(unbound)
        for name, payload in (("body", _PREREGISTRATION_PAYLOAD), ("empty object", {})):
            with self.subTest(name):
                exit_code, sent, _ = self._push(
                    [{**unbound, "preregistration_payload": payload}]
                )
                proposal_writes = [
                    e for e in sent if e["op"] in (_OP.PLAIN, _OP.COMBINED)
                ]
                self.assertEqual(exit_code, 0)
                self.assertEqual([e["op"] for e in proposal_writes], [_OP.COMBINED])
                self.assertEqual(
                    proposal_writes[0]["args"],
                    {**plain_args, "preregistration_payload": payload},
                )

    def test_a_failed_combined_write_lets_the_push_carry_on_and_exit_non_zero(
        self,
    ) -> None:
        bound = _patch(
            classification="body-tweak",
            preregistration_payload=_PREREGISTRATION_PAYLOAD,
        )
        later = _patch(pattern_label="q")

        exit_code, sent, _ = self._push([bound, later], failing_op=_OP.COMBINED)

        self.assertEqual(exit_code, 1)
        self.assertEqual(
            [
                (e["op"], e["args"]["pattern_label"])
                for e in sent
                if "pattern_label" in e["args"]
            ],
            [(_OP.COMBINED, "p"), (_OP.PLAIN, "q")],
        )

    def test_a_preregistration_body_that_is_no_object_is_a_named_fault_for_its_patch_alone(
        self,
    ) -> None:
        rows = (
            ("array (a serialized NamedTuple)", [0.25, 281.5]),
            ("empty array", []),
            ("text", "looks"),
            ("number", 0),
            ("false", False),
        )
        for name, payload in rows:
            with self.subTest(name):
                refused = _patch(
                    classification="body-tweak", preregistration_payload=payload
                )

                exit_code, sent, stderr = self._push(
                    [refused, _patch(pattern_label="q")]
                )

                self.assertEqual(exit_code, 1)
                self.assertEqual(
                    [
                        e["args"]["pattern_label"]
                        for e in sent
                        if "pattern_label" in e["args"]
                    ],
                    ["q"],
                )
                self.assertIn("preregistration_payload", stderr)
                self.assertIn("pattern_label=p", stderr)

    @unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
    def test_a_bound_candidate_the_cycle_serializes_reaches_one_combined_write_with_its_payload(
        self,
    ) -> None:
        pg_reach = seal_pg_reach(self)
        result = self._build_bound_result()
        report = dc.CycleReport(
            cycle_date="2026-10-03",
            generated_at="2026-10-03T02:00:00.000Z",
            patterns_processed=1,
            cost_guard={},
            patches=[result],
        )
        (patch,) = dc._report_to_dict(report)["patches"]

        exit_code, sent, _ = self._push([patch])

        proposal_writes = [e for e in sent if e["op"] in (_OP.PLAIN, _OP.COMBINED)]
        self.assertEqual(exit_code, 0)
        self.assertIsInstance(result.preregistration_payload, dict)
        self.assertEqual([e["op"] for e in proposal_writes], [_OP.COMBINED])
        self.assertEqual(
            proposal_writes[0]["args"]["preregistration_payload"],
            result.preregistration_payload,
        )
        self.assertIn("redelegation", result.preregistration_payload)
        self.assertEqual(pg_reach, [])

    def _build_bound_result(self) -> dc.PatchResult:
        """A writing cycle's generation unit on the bound path; generator and pre-verify faked."""
        pattern = dc.Pattern(
            date="2026-10-02",
            label="budget-overage concentration",
            frequency="9",
            agent=_PROBE_AGENT,
            status="identified",
            tier="user-pending",
            raw_line=f"pg:learning_log:4127:budget-overage concentration|{_PROBE_AGENT}",
            row_id=4127,
            metric_key="budget_overage",
        )
        baseline = dc.WindowCount(spawns=200, events=20, sessions=20)
        power_pass = dc.PowerPass(pattern, baseline, 1.5, 500.0, [], None, None)
        windows = dc.get_pair_windows(datetime(2026, 10, 3, 2, 0, tzinfo=UTC))
        power = dc.PowerResult({}, [power_pass], windows)
        with tempfile.TemporaryDirectory() as tmp:
            agents_dir = Path(tmp)
            target = agents_dir / f"{_PROBE_AGENT}.md"
            # the diff's context line inside the body's one editable region: a diff the apply could land
            target.write_text("<!-- EDITABLE:BEGIN -->\n# probe\n<!-- EDITABLE:END -->\n", encoding="utf-8")
            proposal = dc.PatchProposal(
                target_file=str(target),
                rationale="probe rationale",
                proposed_diff="--- a\n+++ b\n@@ -1 +1,2 @@\n # probe\n+- probe rule\n",
                touched_frontmatter=False,
                estimated_added_lines=1,
                raw_response="probe raw response",
            )
            with (
                mock.patch.object(
                    dc, "generate_consolidated_proposal", lambda *a, **k: proposal
                ),
                mock.patch.object(
                    dc,
                    "run_pre_verify",
                    lambda *a, **k: dc.PreVerifyResult(True, "ok", {}, "ok", 0),
                ),
                # the roster read at its DB seam: every roster name answered, no spawn
                mock.patch.object(dc.pg_access, "HAS_PG_PATTERN_READ", True),
                mock.patch.object(
                    dc.pg_access,
                    "_pg_read_spawn_facts",
                    lambda names, _windows: (None, {name: [] for name in names}),
                ),
                # the bound payload is sealed with the daemon key → a key under this data root only
                mock.patch.dict(os.environ, {"GA_DATA_ROOT": tmp}),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                return dc.build_patch_result(
                    _PROBE_AGENT,
                    [pattern],
                    cycle_date="2026-10-03",
                    agents_dir=agents_dir,
                    seen_targets=set(),
                    skip_haiku=True,
                    skip_pre_verify=False,
                    skip_loop_emit=False,
                    preregistration=dc.PreregistrationSource(
                        power, dc.RosterSpawnRead(agents_dir, windows, dc.get_tool_budget({}))
                    ),
                )

    @unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
    def test_a_reported_patch_carries_no_outcome_sample_count(self) -> None:
        pg_reach = seal_pg_reach(self)
        patch = self._build_report_patch(4127)
        self.assertEqual(patch["pattern_agent"], _PROBE_AGENT)
        self.assertNotIn("outcomes_sampled", patch)
        self.assertEqual(pg_reach, [])

    def _build_report_patch(self, lead_row_id: int) -> dict:
        lead, trailing = (
            dc.Pattern(
                date="2026-10-02",
                label=label,
                frequency=frequency,
                agent=_PROBE_AGENT,
                status="identified",
                tier="user-pending",
                raw_line=f"pg:learning_log:{row_id}:{label}|{_PROBE_AGENT}",
                row_id=row_id,
            )
            for label, frequency, row_id in (
                ("lead pattern", "9", lead_row_id),
                ("trailing pattern", "3", 5000),
            )
        )
        with tempfile.TemporaryDirectory() as tmp:
            agents_dir = Path(tmp)
            (agents_dir / f"{_PROBE_AGENT}.md").write_text("# probe\n", encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()):
                result = dc.build_patch_result(
                    _PROBE_AGENT,
                    [lead, trailing],
                    cycle_date="2026-10-03",
                    agents_dir=agents_dir,
                    seen_targets=set(),
                    skip_haiku=True,
                    skip_pre_verify=True,
                    skip_loop_emit=True,
                )
        report = dc.CycleReport(
            cycle_date="2026-10-03",
            generated_at="2026-10-03T02:00:00.000Z",
            patterns_processed=2,
            cost_guard={},
            patches=[result],
        )
        (patch,) = dc._report_to_dict(report)["patches"]
        return patch


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class CycleReportJson(unittest.TestCase):
    def test_the_written_report_carries_no_solution_history(self) -> None:
        report = dc.CycleReport(
            cycle_date="2026-10-03",
            generated_at="2026-10-03T02:00:00.000Z",
            patterns_processed=0,
            cost_guard={},
        )
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "autoagent-2026-10-03.json"
            dc.emit_report(report, out)
            written = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(written["cycle_date"], "2026-10-03")
        self.assertNotIn("solution_history", written)


class RunRowOnly(unittest.TestCase):
    """--run-row-only: one insert-if-absent run row, never the report, a payload or a proposal."""

    def _push(self, stage: str, *, is_committed: bool = True) -> tuple[int, list[dict], str]:
        sent: list[dict] = []

        def record(envelope: dict) -> bool:
            sent.append(envelope)
            return is_committed

        stderr = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            # a report at OUT_PATH from an earlier run: run-row-only must not read it
            report = Path(tmp) / "autoagent-2026-10-03.json"
            report.write_text(
                json.dumps({"patches": [{"pattern_label": "p", "target_file": "agents/a.md"}]}),
                encoding="utf-8",
            )
            with (
                mock.patch.object(writer, "OUT_PATH", str(report)),
                mock.patch.object(writer, "CYCLE_DATE", "2026-10-03"),
                mock.patch.object(writer, "CYCLE_STARTED_AT", "2026-10-03T02:00:00Z"),
                mock.patch.object(writer, "_invoke_helper", side_effect=record),
                mock.patch.dict(os.environ, {"RUN_ROW_STAGE": stage}),
                contextlib.redirect_stderr(stderr),
            ):
                exit_code = writer.main(["--run-row-only"])
        return exit_code, sent, stderr.getvalue()

    def test_each_stage_sends_one_insert_if_absent_run_row_and_nothing_else(self) -> None:
        for stage in ("apply", "aggregate"):
            with self.subTest(stage):
                exit_code, sent, _ = self._push(stage)

                self.assertEqual(exit_code, 0)
                (envelope,) = sent
                self.assertEqual(envelope["op"], "ensure_daemon_run")
                args = envelope["args"]
                self.assertEqual(
                    {key: args[key] for key in ("daemon_name", "run_date", "started_at", "status")},
                    {
                        "daemon_name": "autoagent",
                        "run_date": "2026-10-03",
                        "started_at": "2026-10-03T02:00:00Z",
                        # never ok: no cycle ran, so the day must not read as a clean one
                        "status": "partial",
                    },
                )
                self.assertTrue(args["notes"].startswith(f"run row only: {stage}-only dispatch"))
                self.assertEqual(
                    (args["patches_count"], args["patches_apply_count"], args["patches_reject_count"]),
                    (0, 0, 0),
                )
                self.assertIn(f"{stage}-only", args["notes"])
                self.assertNotIn("payload", args)

    def test_an_unknown_stage_sends_nothing_and_fails(self) -> None:
        exit_code, sent, stderr_text = self._push("cycle")

        self.assertEqual((exit_code, sent), (1, []))
        self.assertIn("run-row-only refused", stderr_text)

    def test_a_failed_write_exits_non_zero(self) -> None:
        exit_code, sent, stderr_text = self._push("apply", is_committed=False)

        self.assertEqual((exit_code, len(sent)), (1, 1))
        self.assertIn("run-row-only write failed", stderr_text)

    def test_an_unknown_argument_is_a_usage_error(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(writer.main(["--payload-too"]), 2)


if __name__ == "__main__":
    unittest.main()
