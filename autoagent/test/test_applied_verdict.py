# What the two regenerate writers answer for a pending row whose text is already in its target, or
# whose target an unfinished apply holds: "already applied" only of a finished apply, and never a
# second addition of the same lines.
#
# The row store is the stdlib stand-in; the staleness check, the re-derivation and the diff gate
# are the real ones, run on files of the test's own. That the journal read here is the one
# daemon-apply.sh writes is held in daemon-apply-landing-zone.bats.
#
# Run: python3 -m unittest autoagent.test.test_applied_verdict

from __future__ import annotations

import io
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stderr
from pathlib import Path
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_TEST_DIR = Path(__file__).resolve().parent
for _anchor in (
    _REPO_ROOT / "hooks",
    _REPO_ROOT / "autoagent",
    _REPO_ROOT / "scripts" / "test",
    _TEST_DIR,
):
    if str(_anchor) not in sys.path:
        sys.path.insert(0, str(_anchor))

try:
    import daemon_cycle as dc

    _IMPORT_ERROR: Exception | None = None
except Exception as exc:  # noqa: BLE001 — import failure → skip, not error
    dc = None  # type: ignore[assignment]
    _IMPORT_ERROR = exc

import _pg_stub_backend as stub  # noqa: E402 — stub dir anchored above
from _pg_seal import (  # noqa: E402 — test dir anchored above
    create_trial_ledger_table,
    get_seam_owner,
    seal_pg_reach,
)

_RULE = "- run the affected tests before each commit"
_BEFORE = (
    "# Probe agent\n"
    "<!-- EDITABLE:BEGIN -->\n"
    "goal line one\n"
    "goal line two\n"
    "<!-- EDITABLE:END -->\n"
)
_APPLIED = _BEFORE.replace("goal line one\n", f"goal line one\n{_RULE}\n")
# A context line reworded since the diff was stored, the rule not in the file.
_DRIFTED = _BEFORE.replace("goal line two", "goal line two, reworded")


def _get_diff(target: Path) -> str:
    return (
        f"--- a/{target.name}\n+++ b/{target.name}\n@@ -3,2 +3,3 @@\n"
        f" goal line one\n+{_RULE}\n goal line two\n"
    )


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class _AgentTreeFixture(unittest.TestCase):
    """An agents folder and a before-image root of the test's own, no database in reach."""

    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name).resolve()
        self.agents = self.root / "agents"
        self.agents.mkdir()
        self.backup_root = self.root / "agents-bak"
        env = mock.patch.dict(
            os.environ,
            {
                "AUTOAGENT_BACKUP_DIR": str(self.backup_root),
                "AUTOAGENT_GIT_ROOT": str(self.root),
                "AUTOAGENT_GIT_PATHSPEC": "agents/",
                "GA_DATA_ROOT": str(self.root / "data"),
            },
        )
        env.start()
        self.addCleanup(env.stop)
        self.pg_reach = seal_pg_reach(self)

    def _put_target(self, name: str, body: str | bytes) -> Path:
        target = self.agents / name
        target.write_bytes(body if isinstance(body, bytes) else body.encode("utf-8"))
        return target

    def _put_journal(self, subdir: str, *lines: str) -> Path:
        journal = self.backup_root / subdir / "apply.journal"
        journal.parent.mkdir(parents=True)
        journal.write_text("".join(f"{line}\n" for line in lines), encoding="utf-8")
        return journal

    def _put_unfinished_apply(self, target: Path) -> Path:
        """The journal of an apply cut off before the write was known to be complete."""
        subdir = f"2026-10-10_{target.stem}"
        image = self.backup_root / subdir / f"{target.name}.bak"
        return self._put_journal(subdir, "1", str(target), str(image), "0" * 64, "", "")


class SingleRegenAnswerTest(_AgentTreeFixture):
    """The accept path's answer for a target that holds the row's text."""

    def _get_action(self, target: Path) -> str:
        pattern = dc.Pattern(
            date="", label="probe", frequency="", agent="probe", status="", tier="", raw_line=""
        )
        return dc._classify_single_regen(
            proposal_id=1,
            stored_diff=_get_diff(target),
            target_file=target,
            pattern=pattern,
            skip_pre_verify=True,
            claude_bin="claude",
        ).action

    def test_text_in_the_file_is_unfinished_exactly_while_a_journal_may_name_its_target(self) -> None:
        rows = (
            ("no journal", lambda target, _other: None, "already_applied"),
            ("a journal of this target", lambda target, _other: self._put_unfinished_apply(target), "unfinished"),
            ("a journal of another target", lambda _target, other: self._put_unfinished_apply(other), "already_applied"),
            ("a journal that names no target", lambda _target, _other: self._put_journal("torn", "1"), "unfinished"),
            (
                "a journal that cannot be read",
                lambda target, _other: self._put_unfinished_apply(target).chmod(0),
                "unfinished",
            ),
        )
        target = self._put_target("probe.md", _APPLIED)
        other = self._put_target("other.md", _APPLIED)
        for name, put_journal, expected in rows:
            self.backup_root = self.root / name
            os.environ["AUTOAGENT_BACKUP_DIR"] = str(self.backup_root)
            put_journal(target, other)
            with self.subTest(name):
                self.assertEqual(self._get_action(target), expected)

    def test_a_journal_names_the_file_behind_the_link_a_row_stores(self) -> None:
        target = self._put_target("probe.md", _APPLIED)
        link = self.root / "facade.md"
        link.symlink_to(target)
        self._put_unfinished_apply(target)
        self.assertEqual(self._get_action(link), "unfinished")


class StaleSweepAnswerTest(_AgentTreeFixture):
    """One sweep over pending rows, each on a target of its own."""

    def setUp(self) -> None:
        super().setUp()
        self.db = self.root / "proposals.sqlite"
        stub.create_proposals_table(self.db)
        create_trial_ledger_table(self.db)
        for name, value in (
            ("HAS_PG_LOOP_WRITE", True),
            ("_pg_connect", lambda: stub.create_connection(self.db)),
        ):
            patcher = mock.patch.object(get_seam_owner(name), name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = mock.patch.object(
            dc.pg_access,
            "TRIAL_LEDGER",
            stub.get_trial_ledger(),
            create=not hasattr(dc.pg_access, "TRIAL_LEDGER"),
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def _put_row(self, proposal_id: int, target: Path) -> None:
        with closing(sqlite3.connect(self.db)) as db:
            db.execute(
                "INSERT INTO autoagent_proposals (id, cycle_date, pattern_label, target_agent,"
                " target_file, approval_tier, status, proposed_diff)"
                " VALUES (?, '2026-10-10', ?, ?, ?, 'auto', 'pending', ?)",
                (proposal_id, f"pattern {proposal_id}", target.stem, str(target), _get_diff(target)),
            )
            db.commit()

    def _get_row(self, proposal_id: int) -> tuple[str, str]:
        with closing(sqlite3.connect(self.db)) as db:
            return db.execute(
                "SELECT status, proposed_diff FROM autoagent_proposals WHERE id = ?", (proposal_id,)
            ).fetchone()

    def _sweep(self) -> dict[int, str]:
        with redirect_stderr(io.StringIO()):
            results = dc.regenerate_stale_proposals()
        self.assertEqual(self.pg_reach, [])
        return {row["id"]: row["action"] for row in results}

    def test_a_row_whose_text_is_in_the_file_never_gets_a_diff_that_adds_it_again(self) -> None:
        for proposal_id, name, is_unfinished, expected in (
            (1, "applied", False, "skipped-already-applied"),
            (2, "unfinished", True, "skipped-unfinished"),
        ):
            target = self._put_target(f"{name}.md", _APPLIED)
            self._put_row(proposal_id, target)
            if is_unfinished:
                self._put_unfinished_apply(target)
            with self.subTest(name):
                self.assertEqual(self._sweep()[proposal_id], expected)
                status, stored = self._get_row(proposal_id)
                self.assertEqual((status, stored), ("pending", _get_diff(target)))
                self.assertFalse(dc._diff_applies_to_file(stored, target))
                self.assertEqual(target.read_text(encoding="utf-8").count(_RULE), 1)

    def test_a_drifted_row_keeps_its_diff_while_an_unfinished_apply_holds_its_target(self) -> None:
        held = self._put_target("held.md", _DRIFTED)
        free = self._put_target("free.md", _DRIFTED)
        self._put_row(1, held)
        self._put_row(2, free)
        self._put_unfinished_apply(held)
        self.assertEqual(self._sweep(), {1: "skipped-unfinished", 2: "regenerated"})
        self.assertEqual(self._get_row(1), ("pending", _get_diff(held)))

    def test_a_target_that_is_not_utf8_costs_its_own_row_only(self) -> None:
        broken = self._put_target("broken.md", _DRIFTED.encode("utf-8") + b"\xff\n")
        drifted = self._put_target("drifted.md", _DRIFTED)
        self._put_row(1, broken)
        self._put_row(2, drifted)
        self.assertEqual(self._sweep(), {1: "skipped-unrecoverable", 2: "regenerated"})
        self.assertEqual(self._get_row(1)[1], _get_diff(broken))
        self.assertTrue(dc._diff_applies_to_file(self._get_row(2)[1], drifted))


if __name__ == "__main__":
    unittest.main()
