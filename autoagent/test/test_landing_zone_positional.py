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
  * an addition at a region's first or last line passes with the marker and the lines past it
    as context, and only when the scratch apply proves every outside byte unchanged;
  * an addition the pipeline rebuilds is put beside a marker only where its own lines put it,
    and one whose context names no place stays refused;
  * the apply reads a stored row beside a marker only when the row's input set is one whose
    additions were placed that way;
  * ``verify_patched`` (daemon-apply.sh) asks the same question of the bytes the real apply
    wrote, so a failure hands off to the transaction's atomic restore;
  * an ordinary in-region edit still passes both, and a diff that no longer applies still
    reads ``ok`` so the apply reports it on its existing needs_regen route.

Run with either runner:
    uv run --with pytest pytest autoagent/test/test_landing_zone_positional.py -v
    python3 -m unittest autoagent.test.test_landing_zone_positional -v
"""

from __future__ import annotations

import difflib
import io
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_LIB_DIR = _REPO_ROOT / "autoagent" / "lib"
_DAEMON_APPLY_SH = _REPO_ROOT / "autoagent" / "daemon-apply.sh"

for _anchor in (_REPO_ROOT / "hooks", _REPO_ROOT / "autoagent", _LIB_DIR):
    if str(_anchor) not in sys.path:
        sys.path.insert(0, str(_anchor))

import daemon_cycle as dc  # noqa: E402
import landing_zone_guard as lz  # noqa: E402
from daemon_cycle_parts import haiku_text  # noqa: E402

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


_BEGIN = "<!-- EDITABLE:BEGIN -->\n"
_END = "<!-- EDITABLE:END -->\n"
_ADDED = "- a rule the loop adds\n"

# A one-line region and a longer one, close enough for one three-line-context hunk to span both.
_EDGE_BODY = (
    "---\n"
    "name: probe-agent\n"
    "---\n"
    "# Probe Agent\n"
    "\n"
    "## Goal\n"
    f"{_BEGIN}"
    "Keep the probe honest.\n"
    f"{_END}"
    "\n"
    "## Absolute Rules\n"
    "- Never push.\n"
    "## Work Rules\n"
    f"{_BEGIN}"
    "- read the file first\n"
    "- cite the file you read\n"
    "- keep the notes short\n"
    f"{_END}"
    "\n"
    "## Output\n"
    "plain protected tail\n"
)


def _get_diff(before: str, after: str, width: int) -> str:
    return "".join(
        difflib.unified_diff(
            before.splitlines(keepends=True),
            after.splitlines(keepends=True),
            f"a/{_NAME}",
            f"b/{_NAME}",
            n=width,
        )
    )


@unittest.skipIf(shutil.which("git") is None, "git not on PATH — the guard's dry-run needs it")
class TestRegionEdge(unittest.TestCase):
    """A region's first and last line take an addition; its markers and its surroundings do not move."""

    def setUp(self) -> None:
        self.work = Path(tempfile.mkdtemp(prefix="lz-edge-"))
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        self.target = self.work / _NAME

    def verdict(self, before: str, diff: str) -> str:
        self.target.write_bytes(before.encode("utf-8"))
        return lz.get_verdict(diff, str(self.target))

    def test_an_added_line_passes_exactly_where_it_lands_between_a_marker_pair(self) -> None:
        lines = _EDGE_BODY.splitlines(keepends=True)
        for index in range(len(lines) + 1):
            above = lines[:index]
            is_inside = above.count(_BEGIN) > above.count(_END)
            after = "".join([*above, _ADDED, *lines[index:]])
            for width in (1, 2, 3):
                with self.subTest(line=index + 1, width=width):
                    self.assertEqual(
                        self.verdict(_EDGE_BODY, _get_diff(_EDGE_BODY, after, width)),
                        "ok" if is_inside else "out_of_region",
                    )

    def test_one_hunk_over_two_regions_passes_only_without_a_change_between_them(self) -> None:
        edges = _EDGE_BODY.replace("honest.\n", f"honest.\n{_ADDED}").replace(
            "- read the file first\n", f"{_ADDED}- read the file first\n"
        )
        rows = {
            "both additions inside": (edges, "ok"),
            "a third between the regions": (
                edges.replace("- Never push.\n", f"- Never push.\n{_ADDED}"),
                "out_of_region",
            ),
        }
        for name, (after, expected) in rows.items():
            with self.subTest(name):
                diff = _get_diff(_EDGE_BODY, after, 3)
                self.assertEqual(diff.count("\n@@ "), 1)
                self.assertEqual(self.verdict(_EDGE_BODY, diff), expected)

    def test_a_change_to_a_marker_beside_an_addition_is_refused(self) -> None:
        last = "- keep the notes short\n"
        first = "- read the file first\n"
        rows = {
            "END removed": (f"{last}{_END}", f"{last}{_ADDED}"),
            "END reworded": (f"{last}{_END}", f"{last}{_ADDED}<!-- EDITABLE:STOP -->\n"),
            "END indented": (f"{last}{_END}", f"{last}{_ADDED}  {_END}"),
            "END moved up": (f"{last}{_END}", f"{_ADDED}{_END}{last}"),
            "END moved down": (f"{_END}\n## Output\n", f"{_ADDED}\n## Output\n{_END}"),
            "BEGIN removed": (f"{_BEGIN}{first}", f"{_ADDED}{first}"),
            "BEGIN moved up": (f"## Work Rules\n{_BEGIN}", f"{_BEGIN}## Work Rules\n{_ADDED}"),
            "a marker pair added": (f"{last}{_END}", f"{last}{_END}{_ADDED}{_BEGIN}{_END}"),
        }
        for name, (old, new) in rows.items():
            for width in (1, 2, 3):
                with self.subTest(name, width=width):
                    self.assertEqual(_EDGE_BODY.count(old), 1)
                    diff = _get_diff(_EDGE_BODY, _EDGE_BODY.replace(old, new), width)
                    self.assertEqual(self.verdict(_EDGE_BODY, diff), "out_of_region")

    def test_a_removed_line_beside_a_marker_is_refused(self) -> None:
        rows = {
            "the last line rewritten": ("- keep the notes short\n", _ADDED),
            "the only line removed": ("Keep the probe honest.\n", ""),
        }
        for name, (old, new) in rows.items():
            for width in (1, 2, 3):
                with self.subTest(name, width=width):
                    diff = _get_diff(_EDGE_BODY, _EDGE_BODY.replace(old, new), width)
                    self.assertEqual(self.verdict(_EDGE_BODY, diff), "out_of_region")

    def test_a_marker_that_bounds_no_region_admits_nothing_beside_it(self) -> None:
        # Region text beside the marker: the hunk reads as a region edge, only its landing refuses it.
        copied = "- read the file first\n- cite the file you read\n- keep the notes short\n"
        rows = {
            "BEGIN with no END after it": (
                f"{_EDGE_BODY}{_BEGIN}{copied}",
                f"tail\n{_BEGIN}",
                f"tail\n{_BEGIN}{_ADDED}",
            ),
            "END with no BEGIN before it": (
                _EDGE_BODY.replace("# Probe Agent\n", f"{copied}{_END}# Probe Agent\n"),
                f"{_END}# Probe Agent\n",
                f"{_ADDED}{_END}# Probe Agent\n",
            ),
        }
        for name, (before, old, new) in rows.items():
            for width in (1, 2, 3):
                with self.subTest(name, width=width):
                    self.assertEqual(before.count(old), 1)
                    diff = _get_diff(before, before.replace(old, new), width)
                    self.assertEqual(self.verdict(before, diff), "outside_region_changed")

    def test_context_that_names_no_region_or_no_longer_matches_stays_refused(self) -> None:
        # A marker and a blank line are the same text at every region, so neither says which one.
        blank_led = _EDGE_BODY.replace(
            f"{_BEGIN}- read the file first\n", f"{_BEGIN}\n- read the file first\n"
        )
        at_blank = blank_led.replace(f"{_BEGIN}\n", f"{_BEGIN}{_ADDED}\n")
        at_end = _EDGE_BODY.replace(f"short\n{_END}", f"short\n{_ADDED}{_END}")
        rows = {
            "no context": (_EDGE_BODY, _get_diff(_EDGE_BODY, at_end, 0)),
            "a marker and a blank line only": (blank_led, _get_diff(blank_led, at_blank, 1)),
            "a line past the marker drifted": (
                _EDGE_BODY,
                _get_diff(_EDGE_BODY, at_end, 3).replace(" ## Output\n", " ## Outcome\n"),
            ),
        }
        for name, (before, diff) in rows.items():
            with self.subTest(name):
                self.assertIn(_ADDED, diff)
                self.assertEqual(self.verdict(before, diff), "out_of_region")

    def test_a_line_ending_conversion_past_the_marker_is_refused_at_an_edge_only(self) -> None:
        # core.autocrlf=input: git rewrites every CRLF of the target, protected lines included.
        before = _EDGE_BODY.replace("\n", "\r\n")
        rows = {
            "at the edge": (f"short\n{_END}", f"short\n{_ADDED}{_END}", "outside_region_changed"),
            "inside": ("- cite the file", f"{_ADDED}- cite the file", "ok"),
        }
        config = {
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "core.autocrlf",
            "GIT_CONFIG_VALUE_0": "input",
        }
        for name, (old, new, expected) in rows.items():
            with self.subTest(name), mock.patch.dict(os.environ, config):
                diff = _get_diff(_EDGE_BODY, _EDGE_BODY.replace(old, new), 1)
                self.assertEqual(self.verdict(before, diff), expected)

    def test_both_generator_templates_say_which_lines_may_serve_as_context(self) -> None:
        placement_rules = [
            template[template.index("- Place additions inside") :]
            for template in (haiku_text._PROMPT_TEMPLATE, haiku_text._CONSOLIDATED_PROMPT_TEMPLATE)
        ]
        self.assertEqual(placement_rules[0], placement_rules[1])
        self.assertIn("one non-blank context line from inside that section", placement_rules[0])
        self.assertIn("marker line", placement_rules[0])


@unittest.skipIf(shutil.which("git") is None, "git not on PATH — the gate and the guard need it")
class TestRebuiltAddition(unittest.TestCase):
    """A rebuilt addition stands beside a marker only where its own lines put it."""

    GOAL = " Keep the probe honest.\n"
    RULE = f"+{_ADDED}"
    PAST_GOAL = f" {_END} \n ## Absolute Rules\n"

    def setUp(self) -> None:
        self.work = Path(tempfile.mkdtemp(prefix="lz-rebuilt-"))
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        subprocess.run(["git", "init", "-q", str(self.work)], check=True)
        self.target = self.work / _NAME
        self.target.write_text(_EDGE_BODY, encoding="utf-8")

    def get_answers(self, fragment: str) -> dict[str, str]:
        """Per rebuild path, the guard's verdict on the diff it makes; "no diff" when it makes none."""
        stored = _diff(f"@@ -1,1 +1,2 @@\n{fragment}")
        unreadable = _diff(f"@@ -x,y +x,y @@\n{fragment}")
        with redirect_stderr(io.StringIO()):
            rebuilt = {
                "headerless": dc._normalize_to_unified_diff(fragment, self.target),
                "stale": dc._rederive_diff_against_file(stored, self.target),
                "unreadable": dc._gate_validated_diff(unreadable, self.target, self.work),
            }
            stored_as = {
                path: diff and dc._gate_validated_diff(diff, self.target, self.work)
                for path, diff in rebuilt.items()
            }
        self.assertEqual(stored_as, rebuilt)
        return {
            path: lz.get_verdict(diff, str(self.target)) if diff else "no diff"
            for path, diff in rebuilt.items()
        }

    def assert_refused(self, fragment: str) -> None:
        refused = {"headerless": "out_of_region", "stale": "no diff", "unreadable": "out_of_region"}
        self.assertEqual(self.get_answers(fragment), refused)

    def test_an_addition_whose_context_names_no_place_stays_refused(self) -> None:
        rows = {
            "no context": self.RULE,
            "a marker first": f" {_BEGIN}{self.RULE}{self.GOAL}",
            "a line the file does not hold": f" - a line since removed\n{self.RULE}",
        }
        for name, fragment in rows.items():
            with self.subTest(name):
                self.assert_refused(fragment)

    def test_an_addition_with_no_line_to_stand_beside_stays_refused(self) -> None:
        # Below the header row it would split the table; the only other line is the region's last.
        table = "| Case | Action |\n|---|---|\n| drift | re-read |\n"
        body = f"## Cases\n{_BEGIN}{table}{_END}## Goal\n{_BEGIN}Keep the probe honest.\n{_END}"
        self.target.write_text(body, encoding="utf-8")
        self.assert_refused(f" | Case | Action |\n{self.RULE}")

    def test_a_marker_quoted_in_a_sentence_gives_an_addition_no_place(self) -> None:
        # The quoted BEGIN opens a span down to the real END, so the real BEGIN line lies in it.
        quoted = f"Keep `{_BEGIN.strip()}` / `{_END.strip()}` as they are.\n"
        table = "|---|---|\n| drift | re-read |\n"
        rows = {
            "the real BEGIN line named first": (
                f"## Goal\n{_BEGIN}Keep the probe honest.\n{_END}## Output\ntail\n",
                f" {_BEGIN} ## Output\n{self.RULE}",
            ),
            "the real BEGIN line chosen for a table that takes no line": (
                f"## Goal\n{_BEGIN}| Aim | Do |\n{table}{_END}## Cases\n{_BEGIN}| Case | Do |\n{table}{_END}",
                f" | Case | Do |\n{self.RULE}",
            ),
        }
        for name, (body, fragment) in rows.items():
            with self.subTest(name):
                self.target.write_text(f"{quoted}{body}", encoding="utf-8")
                self.assert_refused(fragment)

    def test_an_addition_before_a_line_that_opens_a_section_stays_refused(self) -> None:
        # The builder writes after the line it names: past a BEGIN line or a heading that is the
        # section below it, not the one the addition was written in.
        quoted = f"Keep `{_BEGIN.strip()}` / `{_END.strip()}` as they are.\n"
        rows = {
            "the only BEGIN line, its region opening above the next heading": (
                f"{quoted}## Goal\n{_BEGIN}## Rules\n- read the file first\n{_END}",
                f"{self.RULE} {_BEGIN} ## Rules\n",
            ),
            "a heading that closes a region": (
                f"## Goal\n{_BEGIN}- read the file first\n### Notes\n{_END}",
                f"{self.RULE} ### Notes\n",
            ),
        }
        for name, (body, fragment) in rows.items():
            with self.subTest(name):
                self.target.write_text(body, encoding="utf-8")
                self.assert_refused(fragment)

    def test_an_addition_at_a_region_end_is_rebuilt_only_beside_the_line_it_names(self) -> None:
        inside = {
            "after the line": f"{self.GOAL}{self.RULE}",
            "before the line": f"{self.RULE}{self.GOAL}",
            "with the lines past the marker": f"{self.GOAL}{self.RULE}{self.PAST_GOAL}",
        }
        expected = _EDGE_BODY.replace(self.GOAL[1:], f"{self.GOAL[1:]}{_ADDED}").encode()
        for name, fragment in inside.items():
            with self.subTest(name):
                answers = self.get_answers(fragment)
                self.assertEqual((answers["headerless"], answers["stale"]), ("ok", "ok"))
                diff = dc._normalize_to_unified_diff(fragment, self.target)
                self.assertEqual(lz._get_dry_run(diff, str(self.target))[2], expected)
        elsewhere = {
            "past the marker": f"{self.GOAL} {_END} \n{self.RULE} ## Absolute Rules\n",
            "a second hunk in another section": (
                f"{self.GOAL}{self.RULE}@@ -15,1 +16,2 @@\n - read the file first\n+- a second rule\n"
            ),
            "a line of another section after it": f"{self.GOAL}{self.RULE} - read the file first\n",
            "an addition on each side of the line": f"{self.RULE}{self.GOAL}+- a second rule\n",
            "a line past the marker drifted": (
                f"{self.GOAL}{self.RULE}{self.PAST_GOAL}".replace("Absolute", "Former")
            ),
        }
        for name, fragment in elsewhere.items():
            with self.subTest(name):
                self.assert_refused(fragment)


@unittest.skipIf(shutil.which("git") is None, "git not on PATH — the guard's dry-run needs it")
class TestStoredRowInputSet(unittest.TestCase):
    """The guard as daemon-apply.sh runs it: the row's input set decides whether an edge is read."""

    EARLIER = ("", "gen-inputs-1", "gen-inputs-2")

    def setUp(self) -> None:
        self.work = Path(tempfile.mkdtemp(prefix="lz-stored-"))
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        self.target = self.work / _NAME

    def verdict(self, body: str, diff: str, *input_version: str) -> str:
        self.target.write_text(body, encoding="utf-8")
        return subprocess.run(
            [sys.executable, str(_LIB_DIR / "landing_zone_guard.py"), str(self.target), *input_version],
            input=diff,
            capture_output=True,
            text=True,
            check=True,
        ).stdout

    def test_an_addition_at_the_end_of_a_files_last_region_needs_a_row_of_this_input_set(self) -> None:
        # Rows of an earlier set hold this diff for an addition whose context named another
        # section, or none: nothing in the diff says which.
        admitted = []
        for file in sorted((_REPO_ROOT / "agents").glob("*.md")):
            body = file.read_text(encoding="utf-8")
            above, end, below = body.rpartition(_END)
            if not end:
                continue
            diff = _get_diff(body, f"{above}{_ADDED}{end}{below}", 3)
            for input_version in self.EARLIER:
                with self.subTest(file.name, input_version=input_version):
                    self.assertEqual(self.verdict(body, diff, input_version), "out_of_region")
            if self.verdict(body, diff, dc.GENERATOR_INPUT_VERSION) == "ok":
                admitted.append(file.name)
        self.assertGreater(len(admitted), 1)

    def test_an_input_set_the_guard_cannot_read_admits_no_edge(self) -> None:
        after = _EDGE_BODY.replace("- read the file first\n", f"{_ADDED}- read the file first\n")
        diff = _get_diff(_EDGE_BODY, after, 3)
        self.assertEqual(self.verdict(_EDGE_BODY, diff, "gen-inputs-10"), "ok")
        self.assertEqual(self.verdict(_EDGE_BODY, diff), "out_of_region")
        for input_version in ("gen-inputs-", "gen-inputs-3x", "3", "x|gen-inputs-3", "gen-inputs-3\n"):
            with self.subTest(input_version):
                self.assertEqual(self.verdict(_EDGE_BODY, diff, input_version), "out_of_region")

    def test_an_edit_inside_a_region_passes_whatever_the_input_set(self) -> None:
        for input_version in (*self.EARLIER, dc.GENERATOR_INPUT_VERSION):
            with self.subTest(input_version):
                self.assertEqual(self.verdict(_BODY, _IN_REGION_DIFF, input_version), "ok")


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
