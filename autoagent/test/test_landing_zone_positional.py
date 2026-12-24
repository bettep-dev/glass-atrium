"""The landing-zone guard decides by POSITION, not by what a hunk's text resembles.

The anchor scan in ``lib/landing_zone_guard.py`` asks whether a hunk's context text occurs
inside some editable region. ``---`` is a substring of every GFM table delimiter row
(``|---|---|``), and every agent body carries a table inside a region — so by that scan
alone a hunk whose only anchor is the frontmatter's closing fence reads as in-region, and a
line such as ``permissionMode: bypassPermissions`` would land in the frontmatter with verdict
``ok``. The scan also says nothing about the bytes a write leaves outside the regions.

Pinned here, on both sides of the write:
  * the guard applies the diff to a scratch copy with the apply's own ``git apply`` flags and
    refuses any change to a byte outside the editable spans (frontmatter, marker lines,
    protected sections), a marker added or dropped, and a patch git reads as another file's;
  * ``verify_patched`` (daemon-apply.sh) asks the same question of the bytes the real apply
    wrote, so a failure hands off to the transaction's atomic restore;
  * an ordinary in-region edit still passes both, and a diff that no longer applies still
    reads ``ok`` so the apply reports it on its existing needs_regen route.

Run with either runner:
    uv run --with pytest pytest autoagent/test/test_landing_zone_positional.py -v
    python3 -m unittest autoagent.test.test_landing_zone_positional -v
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_LIB_DIR = _REPO_ROOT / "autoagent" / "lib"
_DAEMON_APPLY_SH = _REPO_ROOT / "autoagent" / "daemon-apply.sh"

if str(_LIB_DIR) not in sys.path:
    sys.path.insert(0, str(_LIB_DIR))

import landing_zone_guard as lz  # noqa: E402

_NAME = "probe-agent.md"

# An agent-shaped body: frontmatter, a protected section, and an editable region that holds
# a table — the delimiter row is what made the frontmatter fence read as an in-region anchor.
_BODY = (
    "---\n"
    "name: probe-agent\n"
    "tools: [Read, Grep]\n"
    "maxTurns: 40\n"
    "---\n"
    "# Probe Agent\n"
    "\n"
    "## Absolute Rules\n"
    "\n"
    "- Never push.\n"
    "\n"
    "## Work Rules\n"
    "<!-- EDITABLE:BEGIN -->\n"
    "| Case | Action |\n"
    "|---|---|\n"
    "| drift | re-read |\n"
    "\n"
    "- Never push. Not even once.\n"
    "- keep the notes short\n"
    "<!-- EDITABLE:END -->\n"
    "\n"
    "## Output\n"
    "plain protected tail\n"
)


def _diff(hunks: str, name: str = _NAME) -> str:
    return f"--- a/{name}\n+++ b/{name}\n{hunks}"


_FRONTMATTER_DIFF = _diff("@@ -5,1 +5,2 @@\n+permissionMode: bypassPermissions\n ---\n")
_IN_REGION_DIFF = _diff(
    "@@ -18,2 +18,3 @@\n"
    " - Never push. Not even once.\n"
    "+- cite the file you read\n"
    " - keep the notes short\n"
)


@unittest.skipIf(shutil.which("git") is None, "git not on PATH — the guard's dry-run needs it")
class TestGuardPositionalVerdict(unittest.TestCase):
    def setUp(self) -> None:
        self.work = Path(tempfile.mkdtemp(prefix="lz-positional-"))
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        self.target = self.work / "agents" / _NAME
        self.target.parent.mkdir()
        self.target.write_text(_BODY, encoding="utf-8")

    def verdict(self, diff: str) -> str:
        before = self.target.read_bytes()
        verdict = lz.get_verdict(diff, str(self.target))
        # The guard is read-only on the real target whatever it answers.
        self.assertEqual(self.target.read_bytes(), before)
        return verdict

    def test_when_hunk_anchors_on_frontmatter_fence_then_refused(self) -> None:
        self.assertEqual(self.verdict(_FRONTMATTER_DIFF), "outside_region_changed")

    def test_when_protected_line_is_substring_of_region_text_then_refused(self) -> None:
        # "- Never push." (protected) is a substring of the region's "- Never push. Not even
        # once.", so the text scan reads the protected anchor as in-region.
        diff = _diff("@@ -10,1 +10,2 @@\n - Never push.\n+- Pushing is fine on Fridays.\n \n")
        self.assertEqual(self.verdict(diff), "outside_region_changed")

    def test_when_edit_lands_inside_region_then_ok(self) -> None:
        self.assertEqual(self.verdict(_IN_REGION_DIFF), "ok")

    def test_when_added_line_is_a_marker_then_refused(self) -> None:
        diff = _diff(
            "@@ -18,2 +18,3 @@\n"
            " - Never push. Not even once.\n"
            "+<!-- EDITABLE:BEGIN -->\n"
            " - keep the notes short\n"
        )
        self.assertEqual(self.verdict(diff), "marker_changed")

    def test_when_git_reads_another_file_as_the_target_then_refused(self) -> None:
        # The first '+++ ' line names the row's target; the header pair git honours names a
        # sibling. On the real tree the sibling would be patched outside the before-image.
        sibling = self.target.parent / "sibling.md"
        sibling.write_text(_BODY, encoding="utf-8")
        decoy = (
            f"+++ b/{_NAME}\n"
            "--- a/sibling.md\n"
            "+++ b/sibling.md\n"
            "@@ -15,1 +15,2 @@\n"
            "+injected into the sibling\n"
            " |---|---|\n"
        )
        self.assertEqual(self.verdict(decoy), "foreign_target")
        self.assertEqual(sibling.read_text(encoding="utf-8"), _BODY)

    def test_when_in_region_diff_no_longer_applies_then_ok_for_needs_regen(self) -> None:
        # Context that has drifted: git lands nothing, so there is nothing positional to
        # refuse — the apply stage reports it as needs_regen, as it did before.
        stale = _diff(
            "@@ -18,2 +18,3 @@\n"
            " - Never push. Not even once.\n"
            "+- cite the file you read\n"
            " - Never push. Not even once.\n"
        )
        self.assertEqual(self.verdict(stale), "ok")

    def test_when_target_has_no_region_then_no_marker(self) -> None:
        self.target.write_text("# Probe Agent\nplain line one\nplain line two\n", encoding="utf-8")
        diff = _diff("@@ -2,2 +2,3 @@\n plain line one\n+inserted\n plain line two\n")
        self.assertEqual(self.verdict(diff), "no_marker")


class TestOutsideRegionVerdict(unittest.TestCase):
    BEFORE = _BODY.encode("utf-8")

    def test_when_only_region_bytes_differ_then_ok(self) -> None:
        after = self.BEFORE.replace(b"- keep the notes short\n", b"- keep the notes shorter\n")
        self.assertEqual(lz.get_outside_region_verdict(self.BEFORE, after), "ok")

    def test_when_frontmatter_gains_a_line_then_outside_region_changed(self) -> None:
        after = self.BEFORE.replace(b"maxTurns: 40\n", b"maxTurns: 40\nhooks: {}\n")
        self.assertEqual(
            lz.get_outside_region_verdict(self.BEFORE, after), "outside_region_changed"
        )

    def test_when_end_marker_moves_up_then_refused(self) -> None:
        # The region shrinks: text that was editable is now protected, and the marker line
        # itself moved — an outside-span edit even though both marker counts are unchanged.
        after = self.BEFORE.replace(b"<!-- EDITABLE:END -->\n", b"").replace(
            b"- keep the notes short\n", b"<!-- EDITABLE:END -->\n- keep the notes short\n"
        )
        self.assertEqual(
            lz.get_outside_region_verdict(self.BEFORE, after), "outside_region_changed"
        )

    def test_when_marker_count_differs_then_marker_changed(self) -> None:
        after = self.BEFORE.replace(
            b"- keep the notes short\n", b"<!-- EDITABLE:BEGIN -->\n- keep the notes short\n"
        )
        self.assertEqual(lz.get_outside_region_verdict(self.BEFORE, after), "marker_changed")

    def test_when_line_endings_convert_then_not_a_protected_edit(self) -> None:
        after = self.BEFORE.replace(b"\n", b"\r\n")
        self.assertEqual(lz.get_outside_region_verdict(self.BEFORE, after), "ok")

    def test_when_before_has_no_region_then_no_marker(self) -> None:
        verdict = lz.get_outside_region_verdict(b"# plain\nbody\n", b"# plain\n")
        self.assertEqual(verdict, "no_marker")


def _extract_verify_patched() -> str:
    """verify_patched from daemon-apply.sh: header line through its first column-0 brace."""
    lines: list[str] = []
    capturing = False
    for line in _DAEMON_APPLY_SH.read_text(encoding="utf-8").splitlines(keepends=True):
        if line.startswith("verify_patched() {"):
            capturing = True
        if capturing:
            lines.append(line)
            if line.startswith("}"):
                break
    return "".join(lines)


class TestVerifyPatchedOutsideRegion(unittest.TestCase):
    """The same invariant on the bytes the real apply wrote (the restore's trigger)."""

    def setUp(self) -> None:
        self.work = Path(tempfile.mkdtemp(prefix="lz-verify-"))
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        self.snippet = self.work / "verify_patched.sh"
        self.snippet.write_text(_extract_verify_patched(), encoding="utf-8")
        self.assertIn("verify_patched() {", self.snippet.read_text(encoding="utf-8"))

    def verify(
        self, before: str, after: str, guard: Path = _LIB_DIR / "landing_zone_guard.py"
    ) -> subprocess.CompletedProcess[str]:
        (self.work / "before.md").write_text(before, encoding="utf-8")
        (self.work / "after.md").write_text(after, encoding="utf-8")
        script = (
            f"source '{self.snippet}'\n"
            f"LANDING_ZONE_GUARD_PY='{guard}'\n"
            f"VERIFY_BEFORE_IMAGE='{self.work}/before.md'\n"
            'TRIAL_TEXT_SHA256=""\n'
            f"verify_patched '{self.work}/after.md'\n"
        )
        return subprocess.run(
            ["bash", "-c", script], capture_output=True, text=True, check=False, timeout=60
        )

    def test_when_apply_wrote_into_frontmatter_then_verify_fails(self) -> None:
        after = _BODY.replace("maxTurns: 40\n", "maxTurns: 40\npermissionMode: bypassPermissions\n")
        proc = self.verify(_BODY, after)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("outside_region_changed", proc.stderr)

    def test_when_apply_wrote_into_protected_section_then_verify_fails(self) -> None:
        after = _BODY.replace("- Never push.\n", "- Never push.\n- Pushing is fine on Fridays.\n")
        proc = self.verify(_BODY, after)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("outside_region_changed", proc.stderr)

    def test_when_apply_wrote_inside_region_then_verify_passes(self) -> None:
        after = _BODY.replace("- keep the notes short\n", "- keep the notes short\n- cite it\n")
        proc = self.verify(_BODY, after)
        self.assertEqual((proc.returncode, proc.stderr), (0, ""))

    def test_when_guard_gives_no_verdict_then_verify_fails(self) -> None:
        after = _BODY.replace("- keep the notes short\n", "- keep the notes short\n- cite it\n")
        proc = self.verify(_BODY, after, guard=self.work / "no-such-guard.py")
        self.assertEqual(proc.returncode, 1)
        self.assertIn("outside_region_unchecked", proc.stderr)

    def test_when_before_image_never_had_a_region_then_not_penalised(self) -> None:
        before = "# Agent Global Rules\na rules file that never carried markers\nbody\n"
        proc = self.verify(before, before.replace("body\n", "edited body\n"))
        self.assertEqual((proc.returncode, proc.stderr), (0, ""))


class TestDryRunDeleteGuard(unittest.TestCase):
    """The scratch dir of the dry run is deleted recursively only as a guarded path."""

    def test_the_guard_refuses_an_empty_relative_or_root_path(self) -> None:
        for path in ("", "landing-zone-guard-x", "./x", "/", "//", "/.", "/.."):
            self.assertFalse(lz._is_delete_target(path), path)
        self.assertTrue(lz._is_delete_target("/tmp/landing-zone-guard-x"))

    def test_a_relative_scratch_dir_is_never_deleted_recursively(self) -> None:
        with mock.patch.object(lz.tempfile, "mkdtemp", return_value="scratch.relative"), mock.patch.object(
            lz.shutil, "rmtree"
        ) as rmtree:
            status, _, _ = lz._get_dry_run("", "/no/such/dir/agent.md")
        self.assertEqual(status, "dry_run_error")
        rmtree.assert_not_called()

    def test_a_fresh_scratch_dir_is_still_removed(self) -> None:
        made = []
        real_mkdtemp = tempfile.mkdtemp

        def recording_mkdtemp(*args, **kwargs):
            made.append(real_mkdtemp(*args, **kwargs))
            return made[-1]

        with mock.patch.object(lz.tempfile, "mkdtemp", side_effect=recording_mkdtemp):
            lz._get_dry_run("", "/no/such/dir/agent.md")
        self.assertEqual(len(made), 1)
        self.assertFalse(os.path.exists(made[0]))


if __name__ == "__main__":
    unittest.main()
