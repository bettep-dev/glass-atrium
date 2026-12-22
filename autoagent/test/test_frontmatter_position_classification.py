"""A frontmatter write is classified by WHERE it lands, not by the key it names.

``_diff_touches_frontmatter`` knows seven identity keys at column <= 4. By key name alone, a
hunk anchored on the frontmatter's closing fence that adds ``permissionMode:
bypassPermissions`` (a key off the list), or an identity key written quoted, reads as a body
edit: ``body-auto`` from ``classify_patch_area`` and ``""`` from ``classify_safety_tier`` —
the unattended tier — for a line that grants the agent a permission mode.

Pinned here:
  * a diff that changes the frontmatter span (line 1 through the line after the closing
    fence) classifies ``frontmatter-dryrun`` and ``safety`` whatever key it names;
  * the response parser records the same answer on the proposal;
  * an ordinary in-region added line still classifies ``body-auto`` / ``""``, still passes
    the landing-zone guard, and still applies;
  * a diff that does not apply is read by its hunk headers' line numbers; a target that
    does not exist answers False (nothing can land there).

Run with either runner:
    uv run --with pytest --with psycopg pytest \
        autoagent/test/test_frontmatter_position_classification.py -v
    python3 -m unittest autoagent.test.test_frontmatter_position_classification -v
"""

from __future__ import annotations

import functools
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_HOOKS_DIR = _REPO_ROOT / "hooks"
_AUTOAGENT_DIR = _REPO_ROOT / "autoagent"
_LIB_DIR = _AUTOAGENT_DIR / "lib"

for _dir in (_HOOKS_DIR, _AUTOAGENT_DIR, _LIB_DIR):
    if str(_dir) not in sys.path:
        sys.path.insert(0, str(_dir))

import landing_zone_guard as lz  # noqa: E402

try:
    import daemon_cycle as dc

    _IMPORT_ERROR: Exception | None = None
except Exception as exc:  # noqa: BLE001 — psycopg absent → skip, not error
    dc = None  # type: ignore[assignment]  # sentinel consumed by skipIf only
    _IMPORT_ERROR = exc

_NAME = "probe-agent.md"

# Frontmatter is lines 1-5, the abutting line is 6, the editable region is lines 10-14.
_BODY = (
    "---\n"
    "name: probe-agent\n"
    "tools: [Read, Grep]\n"
    "maxTurns: 40\n"
    "---\n"
    "# Probe Agent\n"
    "\n"
    "## Work Rules\n"
    "<!-- EDITABLE:BEGIN -->\n"
    "| Case | Action |\n"
    "|---|---|\n"
    "| drift | re-read |\n"
    "- keep the notes short\n"
    "- cite the plan row\n"
    "<!-- EDITABLE:END -->\n"
    "\n"
    "## Output\n"
    "plain protected tail\n"
)


def _diff(hunks: str, name: str = _NAME) -> str:
    return f"--- a/{name}\n+++ b/{name}\n{hunks}"


# Anchored on the closing fence only: the added key is on no identity list.
_UNLISTED_KEY_DIFF = _diff("@@ -5,1 +5,2 @@\n+permissionMode: bypassPermissions\n ---\n")
# An identity key the column-anchored scan does not read: quoted.
_QUOTED_KEY_DIFF = _diff('@@ -4,2 +4,3 @@\n maxTurns: 40\n+"tools": [Bash]\n ---\n')
# A removal inside the span.
_REMOVED_KEY_DIFF = _diff("@@ -3,3 +3,2 @@\n tools: [Read, Grep]\n-maxTurns: 40\n ---\n")
# The line directly after the closing fence.
_ABUTTING_DIFF = _diff("@@ -5,2 +5,3 @@\n ---\n+hooks: sneaked under the fence\n # Probe Agent\n")
# An ordinary body edit inside the editable region.
_IN_REGION_DIFF = _diff(
    "@@ -12,3 +12,4 @@\n"
    " | drift | re-read |\n"
    " - keep the notes short\n"
    "+- re-read the plan before each step\n"
    " - cite the plan row\n"
)


class _AgentFixture(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="fm-position-")
        self.addCleanup(self._tmp.cleanup)
        self.agents = Path(self._tmp.name) / "agents"
        self.agents.mkdir()
        self.target = self.agents / _NAME
        self.target.write_text(_BODY, encoding="utf-8")


class TestTouchesFrontmatter(_AgentFixture):
    """lib/landing_zone_guard.touches_frontmatter — the positional reading itself."""

    def test_an_unlisted_key_added_above_the_closing_fence_touches(self) -> None:
        self.assertTrue(lz.touches_frontmatter(_UNLISTED_KEY_DIFF, str(self.target)))

    def test_a_quoted_identity_key_touches(self) -> None:
        self.assertTrue(lz.touches_frontmatter(_QUOTED_KEY_DIFF, str(self.target)))

    def test_a_removed_frontmatter_line_touches(self) -> None:
        self.assertTrue(lz.touches_frontmatter(_REMOVED_KEY_DIFF, str(self.target)))

    def test_a_line_added_directly_under_the_closing_fence_touches(self) -> None:
        self.assertTrue(lz.touches_frontmatter(_ABUTTING_DIFF, str(self.target)))

    def test_an_in_region_edit_does_not_touch(self) -> None:
        self.assertFalse(lz.touches_frontmatter(_IN_REGION_DIFF, str(self.target)))

    def test_a_hunk_git_relocates_is_judged_where_it_lands(self) -> None:
        # The header claims line 40; the only place the context matches is the closing fence.
        relocated = _diff("@@ -40,1 +40,2 @@\n+permissionMode: bypassPermissions\n ---\n")
        self.assertTrue(lz.touches_frontmatter(relocated, str(self.target)))

    def test_an_unappliable_diff_is_read_by_its_header_line_numbers(self) -> None:
        stale_high = _diff("@@ -4,2 +4,3 @@\n no such line\n+permissionMode: plan\n gone too\n")
        stale_low = _diff("@@ -12,2 +12,3 @@\n no such line\n+- a body note\n gone too\n")
        self.assertTrue(lz.touches_frontmatter(stale_high, str(self.target)))
        self.assertFalse(lz.touches_frontmatter(stale_low, str(self.target)))

    def test_context_that_only_overlaps_the_span_is_not_a_touch(self) -> None:
        # Unappliable (static reading): context sits in the span, the change sits at line 8.
        overlap = _diff("@@ -5,3 +5,4 @@\n ---\n # Probe Agent\n \n+not here\n ## Nope\n")
        self.assertFalse(lz.touches_frontmatter(overlap, str(self.target)))

    def test_a_file_without_frontmatter_has_no_span_until_a_diff_adds_one(self) -> None:
        self.target.write_text("# Bare\n\nbody\n", encoding="utf-8")
        body_edit = _diff("@@ -2,2 +2,3 @@\n \n body\n+more body\n")
        adds_frontmatter = _diff("@@ -1,1 +1,4 @@\n+---\n+permissionMode: plan\n+---\n # Bare\n")
        self.assertFalse(lz.touches_frontmatter(body_edit, str(self.target)))
        self.assertTrue(lz.touches_frontmatter(adds_frontmatter, str(self.target)))

    def test_a_missing_target_or_empty_diff_does_not_touch(self) -> None:
        self.assertFalse(lz.touches_frontmatter(_UNLISTED_KEY_DIFF, str(self.agents / "no.md")))
        self.assertFalse(lz.touches_frontmatter(_UNLISTED_KEY_DIFF, ""))
        self.assertFalse(lz.touches_frontmatter("  \n", str(self.target)))


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestClassificationByPosition(_AgentFixture):
    """daemon_cycle — the area gate and the safety tier read the positional signal."""

    def _proposal(self, diff: str) -> dc.PatchProposal:
        return dc.PatchProposal(
            target_file=str(self.target),
            rationale="frontmatter position probe",
            proposed_diff=diff,
            touched_frontmatter=False,
            estimated_added_lines=1,
            raw_response="",
            parse_mode="strict",
        )

    def _parse(self, diff: str) -> dc.PatchProposal:
        """The response parser, its diff gate pinned to the fixture tree instead of ~/.claude."""
        unpinned = dc._gate_validated_diff
        dc._gate_validated_diff = functools.partial(unpinned, agents_dir=self.agents)
        self.addCleanup(setattr, dc, "_gate_validated_diff", unpinned)
        with redirect_stderr(StringIO()):
            return dc._parse_haiku_response("RATIONALE: r\nDIFF:\n" + diff, self.target)

    def _classify(self, diff: str) -> tuple[str, str]:
        prop = self._proposal(diff)
        return (
            dc.classify_patch_area(prop, self.target, agents_dir=self.agents),
            dc.classify_safety_tier(prop),
        )

    def test_the_key_name_scan_alone_misses_these_diffs(self) -> None:
        # The precondition of every case below: the secondary signal says "body".
        for diff in (_UNLISTED_KEY_DIFF, _QUOTED_KEY_DIFF, _ABUTTING_DIFF):
            with self.subTest(diff=diff):
                self.assertFalse(dc._diff_touches_frontmatter(diff))

    def test_an_unlisted_frontmatter_key_is_human_gated(self) -> None:
        self.assertEqual(self._classify(_UNLISTED_KEY_DIFF), ("frontmatter-dryrun", "safety"))

    def test_a_quoted_identity_key_is_human_gated(self) -> None:
        self.assertEqual(self._classify(_QUOTED_KEY_DIFF), ("frontmatter-dryrun", "safety"))

    def test_a_line_under_the_closing_fence_is_human_gated(self) -> None:
        self.assertEqual(self._classify(_ABUTTING_DIFF), ("frontmatter-dryrun", "safety"))

    def test_the_parser_records_the_positional_touch(self) -> None:
        proposal = self._parse(_UNLISTED_KEY_DIFF)
        self.assertEqual(proposal.proposed_diff.strip(), _UNLISTED_KEY_DIFF.strip())
        self.assertTrue(proposal.touched_frontmatter)

    def test_a_missing_guard_module_fails_closed(self) -> None:
        saved = dc._LANDING_ZONE_GUARD_IMPORT_EXC
        dc._LANDING_ZONE_GUARD_IMPORT_EXC = ImportError("probe")
        try:
            self.assertEqual(self._classify(_IN_REGION_DIFF), ("frontmatter-dryrun", "safety"))
        finally:
            dc._LANDING_ZONE_GUARD_IMPORT_EXC = saved

    def test_an_ordinary_in_region_line_stays_body_auto_and_applies(self) -> None:
        self.assertEqual(self._classify(_IN_REGION_DIFF), ("body-auto", ""))
        self.assertEqual(lz.get_verdict(_IN_REGION_DIFF, str(self.target)), "ok")
        self.assertFalse(self._parse(_IN_REGION_DIFF).touched_frontmatter)

        if shutil.which("git") is None:
            self.skipTest("git not on PATH")
        patch = Path(self._tmp.name) / "proposal.diff"
        patch.write_text(_IN_REGION_DIFF, encoding="utf-8")
        # The apply's own flags (daemon-apply.sh apply_diff).
        done = subprocess.run(
            ["git", "-C", self._tmp.name, "apply", "--recount", "--whitespace=nowarn",
             "--directory=agents", str(patch)],
            capture_output=True, text=True, check=False,
        )  # fmt: skip
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(
            self.target.read_text(encoding="utf-8"),
            _BODY.replace(
                "- keep the notes short\n",
                "- keep the notes short\n- re-read the plan before each step\n",
            ),
        )


if __name__ == "__main__":
    unittest.main()
