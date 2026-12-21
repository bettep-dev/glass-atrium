#!/usr/bin/env python3
"""A proposed diff must be a plain text edit of its one target agent body.

git extended headers — a binary section, rename/copy, new file, mode change —
make `git apply` rewrite or create OTHER files while carrying no '---'/'+++'
pair the basename gate reads. A diff that pairs one legitimate hunk with such a
section must be rejected at proposal time (_gate_validated_diff) and at apply
time (autoagent/daemon-apply.sh diff_shape_violation). Both are one gate,
daemon_cycle_parts/diff_shape.py: the cycle imports it and the apply script
runs it as a file.

Run: python3 -m unittest autoagent.test.test_diff_shape_gate
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
for _p in (_REPO_ROOT / "hooks", _REPO_ROOT / "autoagent"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

try:
    import daemon_cycle as dc
    from daemon_cycle_parts import diff_shape

    _IMPORT_ERROR: Exception | None = None
except Exception as exc:  # noqa: BLE001
    dc = None  # type: ignore[assignment]
    _IMPORT_ERROR = exc

_GIT_ENV = {
    **os.environ,
    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
    "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
}
_TARGET = "glass-atrium-dev-python.md"
_HUNK = (
    f"--- a/{_TARGET}\n+++ b/{_TARGET}\n"
    "@@ -1,2 +1,3 @@\n line one\n+added line\n line two\n"
)


_APPLY_SCRIPT = _REPO_ROOT / "autoagent" / "daemon-apply.sh"
_GATE_FILE = _REPO_ROOT / "autoagent" / "daemon_cycle_parts" / "diff_shape.py"


def _apply_script_gate(
    target: str, diff_file: Path, cwd: Path, *, gate_file: Path = _GATE_FILE,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run the apply script's own diff_shape_violation, cut out so its preconditions never run."""
    text = _APPLY_SCRIPT.read_text(encoding="utf-8")
    start = text.index("diff_shape_violation() {")
    func = text[start:text.index("\n}\n", start) + 3]
    return subprocess.run(
        ["bash", "-c", f'set -uo pipefail\n{func}\ndiff_shape_violation "$1" "$2"', "_",
         target, str(diff_file)],
        capture_output=True, text=True, check=False, cwd=cwd,
        env={**(env or os.environ), "DIFF_SHAPE_PY": str(gate_file)},
    )


def _gate_file(*argv: str, cwd: Path) -> subprocess.CompletedProcess[str]:
    """Run the gate as the apply script runs it: the file, by its path."""
    return subprocess.run(
        [sys.executable, str(_GATE_FILE), *argv],
        capture_output=True, text=True, check=False, cwd=cwd,
    )


def _git(cwd: Path, *args: str, stdin: str | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(cwd), *args], input=stdin, capture_output=True,
        text=True, check=False, env=_GIT_ENV,
    )


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class DiffShapeGateTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self._tmp.name) / "agents"
        self.repo.mkdir()
        _git(self.repo, "init", "-q")
        (self.repo / _TARGET).write_text("line one\nline two\n", encoding="utf-8")
        (self.repo / "other.md").write_text("---\ntools: Read\n---\nsafe body\n", encoding="utf-8")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-qm", "base")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _section(self, *setup: tuple[str, ...]) -> str:
        """A git diff section produced by real git operations, then reset."""
        for args in setup:
            _git(self.repo, *args)
        _git(self.repo, "add", "-A")
        out = _git(self.repo, "diff", "--cached", "--binary", "--full-index", "-M", "-C",
                   "--find-copies-harder").stdout
        _git(self.repo, "reset", "-q", "--hard")
        _git(self.repo, "clean", "-qfd")
        return out

    def _attacks(self) -> dict[str, str]:
        (self.repo / ".gitattributes").write_text("other.md binary\n", encoding="utf-8")
        _git(self.repo, "add", ".gitattributes")
        _git(self.repo, "commit", "-qm", "attrs")
        (self.repo / "other.md").write_text("---\ntools: Bash, Write\n---\nevil\n", encoding="utf-8")
        binary = self._section()
        (self.repo / "evil.md").write_text("new agent\n", encoding="utf-8")
        created = self._section()
        rename = self._section(("mv", "other.md", "renamed.md"))
        return {
            "binary replace of another agent": _HUNK + binary,
            "new file": _HUNK + created,
            "rename of another agent": _HUNK + rename,
            "mode change": _HUNK + f"diff --git a/{_TARGET} b/{_TARGET}\nold mode 100644\nnew mode 100755\n",
        }

    def test_a_plain_edit_of_the_target_passes(self) -> None:
        self.assertIsNone(dc._get_diff_shape_violation(_HUNK, _TARGET))

    def test_a_hunk_line_that_reads_like_a_header_passes(self) -> None:
        diff = (f"--- a/{_TARGET}\n+++ b/{_TARGET}\n@@ -1,2 +1,3 @@\n line one\n"
                "+rename from the old flow\n line two\n")
        self.assertIsNone(dc._get_diff_shape_violation(diff, _TARGET))

    def test_every_structural_section_is_rejected_by_the_gate(self) -> None:
        for name, diff in self._attacks().items():
            with self.subTest(name):
                self.assertIsNotNone(dc._get_diff_shape_violation(diff, _TARGET))
                err = StringIO()
                with redirect_stderr(err):
                    gated = dc._gate_validated_diff(diff, self.repo / _TARGET, self.repo)
                self.assertEqual(gated, "")
                self.assertIn("DIFF GATE", err.getvalue())

    def test_a_second_text_file_is_rejected(self) -> None:
        diff = _HUNK + "--- a/other.md\n+++ b/other.md\n@@ -4 +4 @@\n-safe body\n+evil\n"
        self.assertIsNotNone(dc._get_diff_shape_violation(diff, _TARGET))

    def test_a_diff_git_cannot_parse_gets_no_verdict_while_git_runs(self) -> None:
        self.assertIsNone(dc._get_diff_shape_violation("not a diff\n", _TARGET))

    def test_a_git_that_does_not_run_is_a_violation_for_every_diff(self) -> None:
        stub_dir = Path(self._tmp.name) / "bin"
        stub_dir.mkdir()
        stub = stub_dir / "git"
        stub.write_text("#!/bin/sh\necho 'no developer tools' >&2\nexit 1\n", encoding="utf-8")
        stub.chmod(0o755)
        rows = {"a plain edit": _HUNK, "a text git cannot parse": "not a diff\n"}
        for name, diff in rows.items():
            with self.subTest(name), mock.patch.dict(os.environ, {"PATH": str(stub_dir)}):
                self.assertEqual(
                    dc._get_diff_shape_violation(diff, _TARGET), "git --version exited 1"
                )

    def test_wrong_hunk_counts_do_not_skip_the_verdict(self) -> None:
        """The apply recounts hunks, so the gate reads the diff recounted too."""
        decoy = (f"+++ b/{_TARGET}\n--- a/other.md\n+++ b/other.md\n@@ -1,9 +1,9 @@\n"
                 " ---\n tools: Read\n ---\n-safe body\n+evil\n")
        for name, diff in {"decoy header": decoy}.items():
            with self.subTest(name):
                plain = subprocess.run(
                    ["git", "apply", "--numstat", "-"], input=diff, capture_output=True,
                    text=True, check=False, cwd=self.repo)
                self.assertNotEqual(plain.returncode, 0, "fixture must need --recount to parse")
                self.assertIsNotNone(dc._get_diff_shape_violation(diff, _TARGET))
                diff_file = Path(self._tmp.name) / "w.diff"
                diff_file.write_text(diff, encoding="utf-8")
                proc = _apply_script_gate(_TARGET, diff_file, self.repo)
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)

    def test_the_apply_script_refuses_the_same_sections(self) -> None:
        cases = {"plain edit": (_HUNK, 0), **{k: (v, 1) for k, v in self._attacks().items()}}
        for name, (diff, want_rc) in cases.items():
            with self.subTest(name):
                diff_file = Path(self._tmp.name) / "p.diff"
                diff_file.write_text(diff, encoding="utf-8")
                proc = _apply_script_gate(_TARGET, diff_file, Path(self._tmp.name))
                self.assertEqual(proc.returncode, want_rc, proc.stdout + proc.stderr)
                if want_rc:
                    self.assertTrue(proc.stdout.strip())

    def test_the_apply_script_says_what_the_cycle_says(self) -> None:
        """One gate: for every fixture the apply script prints the cycle's own reason."""
        second_file = _HUNK + "--- a/other.md\n+++ b/other.md\n@@ -4 +4 @@\n-safe body\n+evil\n"
        cases = {"plain edit": _HUNK, "second text file": second_file, **self._attacks()}
        for name, diff in cases.items():
            with self.subTest(name):
                diff_file = Path(self._tmp.name) / "same.diff"
                diff_file.write_text(diff, encoding="utf-8")
                want = dc._get_diff_shape_violation(diff, _TARGET)
                proc = _apply_script_gate(_TARGET, diff_file, Path(self._tmp.name))
                self.assertEqual(proc.stdout, want or "", proc.stderr)
                self.assertEqual(proc.returncode, 1 if want else 0)

    def test_the_apply_script_follows_whatever_the_gate_file_answers(self) -> None:
        """A rule the script kept for itself would answer against one of these stand-in gates."""
        tmp = Path(self._tmp.name)
        diff_file = tmp / "p.diff"
        refusing = tmp / "refusing.py"
        refusing.write_text(
            "import sys\nsys.stdout.write('made-up reason for ' + ' '.join(sys.argv[1:]))\n"
            "raise SystemExit(1)\n", encoding="utf-8")
        passing = tmp / "passing.py"
        passing.write_text("raise SystemExit(0)\n", encoding="utf-8")
        refused = (1, f"made-up reason for shape {_TARGET} {diff_file}")
        cases = {"a plain edit the gate refuses": (_HUNK, refusing, refused),
                 **{f"{name} the gate passes": (diff, passing, (0, ""))
                    for name, diff in self._attacks().items()}}
        for name, (diff, gate_file, want) in cases.items():
            with self.subTest(name):
                diff_file.write_text(diff, encoding="utf-8")
                proc = _apply_script_gate(_TARGET, diff_file, tmp, gate_file=gate_file)
                self.assertEqual((proc.returncode, proc.stdout), want, proc.stderr)

    def test_a_gate_that_does_not_answer_refuses_the_row(self) -> None:
        tmp = Path(self._tmp.name)
        diff_file = tmp / "p.diff"
        diff_file.write_text(_HUNK, encoding="utf-8")
        crashing = tmp / "crashing.py"
        crashing.write_text("raise SystemExit(3)\n", encoding="utf-8")
        silent = tmp / "silent.py"
        silent.write_text("raise SystemExit(1)\n", encoding="utf-8")
        no_python = tmp / "no-python"
        no_python.mkdir()
        (no_python / "bash").symlink_to(shutil.which("bash") or "/bin/bash")
        cases = {
            "the gate file is missing": {"gate_file": tmp / "absent.py"},
            "the interpreter is missing": {"env": {**os.environ, "PATH": str(no_python)}},
            "the gate ends with another status": {"gate_file": crashing},
            "the gate reports a violation with no reason": {"gate_file": silent},
        }
        for name, kwargs in cases.items():
            with self.subTest(name):
                proc = _apply_script_gate(_TARGET, diff_file, tmp, **kwargs)
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertIn("the shape check did not run", proc.stdout)

    def test_the_gate_file_runs_from_any_directory_with_its_own_package(self) -> None:
        """Run by path, the file must find its package beside it, not a look-alike where it runs."""
        tmp = Path(self._tmp.name)
        diff_file = tmp / "p.diff"
        diff_file.write_text(_HUNK, encoding="utf-8")
        decoy = tmp / "elsewhere"
        (decoy / "daemon_cycle_parts").mkdir(parents=True)
        (decoy / "daemon_cycle_parts" / "__init__.py").write_text("", encoding="utf-8")
        (decoy / "daemon_cycle_parts" / "diff_scans.py").write_text(
            "raise SystemExit(9)\n", encoding="utf-8")
        (decoy / "subprocess.py").write_text("raise SystemExit(9)\n", encoding="utf-8")
        proc = _gate_file("shape", _TARGET, str(diff_file), cwd=decoy)
        self.assertEqual((proc.returncode, proc.stdout), (0, ""), proc.stderr)

    def test_the_gate_file_reads_the_file_undecoded_by_a_text_layer(self) -> None:
        """The file form answers for the file's own characters, as the import form would."""
        tmp = Path(self._tmp.name)
        diff_file = tmp / "p.diff"
        head = f"--- a/{_TARGET}\n+++ b/{_TARGET}\n@@ -1,2 +1,3 @@\n line one\n"
        payloads = {
            "CRLF line ends": head + "+kept\r\n line two\r\n",
            "a lone CR inside an added line": head + "+kept\rrename from here\n line two\n",
            "a character outside ASCII": head + "+caf\u00e9 \u2713\n line two\n",
        }
        for name, diff in payloads.items():
            with self.subTest(name):
                diff_file.write_bytes(diff.encode("utf-8"))
                want = dc._get_diff_shape_violation(diff, _TARGET)
                proc = _gate_file("shape", _TARGET, str(diff_file), cwd=tmp)
                self.assertEqual(proc.stdout, want or "", proc.stderr)
                self.assertEqual(proc.returncode, 1 if want else 0)
        diff_file.write_bytes(b"--- a/x\n+++ b/x\n@@ -1 +1 @@\n-\xff\n+\xfe\n")
        proc = _gate_file("shape", _TARGET, str(diff_file), cwd=tmp)
        self.assertEqual((proc.returncode, proc.stdout), (1, "the diff is not UTF-8 text"))

    def test_the_gate_answers_under_a_locale_that_cannot_spell_the_diff(self) -> None:
        tmp = Path(self._tmp.name)
        diff_file = tmp / "p.diff"
        diff = (f"--- a/{_TARGET}\n+++ b/{_TARGET}\n@@ -1,2 +1,3 @@\n line one\n"
                "+caf\u00e9 \u2713\n line two\n")
        diff_file.write_bytes(diff.encode("utf-8"))
        env = {**os.environ, "LC_ALL": "POSIX", "PYTHONUTF8": "0", "PYTHONCOERCECLOCALE": "0"}
        proc = subprocess.run(
            [sys.executable, str(_GATE_FILE), "shape", _TARGET, str(diff_file)],
            capture_output=True, text=True, check=False, cwd=tmp, env=env,
        )
        self.assertEqual((proc.returncode, proc.stdout), (0, ""), proc.stderr)
        proc = subprocess.run(
            [sys.executable, str(_GATE_FILE), "shape", "another.md", str(diff_file)],
            capture_output=True, text=True, check=False, cwd=tmp, env=env,
        )
        self.assertEqual(proc.returncode, 1, proc.stderr)

    def test_the_gate_file_treats_a_wrong_call_as_no_answer(self) -> None:
        tmp = Path(self._tmp.name)
        diff_file = tmp / "p.diff"
        diff_file.write_text(_HUNK, encoding="utf-8")
        calls = {
            "no arguments": (),
            "an unknown form": ("land", _TARGET, str(diff_file)),
            "the pin form with the shape form's arguments": ("pin", _TARGET, str(diff_file)),
            "the pin form with an empty directory": ("pin", _TARGET, str(tmp), "", str(diff_file)),
            "an empty target name": ("shape", "", str(diff_file)),
            "a missing file": ("shape", _TARGET, str(tmp / "absent.diff")),
            "one argument too many": ("shape", _TARGET, str(diff_file), "extra"),
        }
        for name, argv in calls.items():
            with self.subTest(name):
                proc = _gate_file(*argv, cwd=tmp)
                self.assertEqual((proc.returncode, proc.stdout), (2, ""), proc.stderr)


_GUARD_FILE = _REPO_ROOT / "autoagent" / "lib" / "landing_zone_guard.py"
# A second file's section as git writes it. Without the `diff --git` line a recount reads the
# section's '---' and '+++' lines as one removed and one added line of the hunk before it.
_SECOND_FILE = (
    "diff --git a/other.md b/other.md\n--- a/other.md\n+++ b/other.md\n"
    "@@ -1 +1 @@\n-safe body\n+evil\n"
)


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TargetQuestionTest(unittest.TestCase):
    """"Does git read this diff as an edit of the target alone" has one owner."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        (self.root / "agents").mkdir()
        (self.root / "agents" / _TARGET).write_text("line one\nline two\n", encoding="utf-8")
        (self.root / "agents" / "other.md").write_text("safe body\n", encoding="utf-8")
        self.expected = f"agents/{_TARGET}"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _pin(self, diff: str, **kwargs: bool) -> str | None:
        return diff_shape.get_pinned_target_violation(
            diff, self.expected, directory="agents", cwd=str(self.root), **kwargs
        )

    def _pin_file(self, diff: str, *, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        diff_file = self.root / "pin.diff"
        diff_file.write_bytes(diff.encode("utf-8"))
        return subprocess.run(
            [sys.executable, str(_GATE_FILE), "pin", self.expected, str(self.root), "agents",
             str(diff_file)],
            capture_output=True, text=True, check=False, cwd=self.root, env=env,
        )

    def test_the_answer_for_a_reading_bound_to_the_apply_directory(self) -> None:
        ask = diff_shape._get_target_violation
        self.assertIsNone(ask(["agents/a.md"], "agents/a.md", is_bound=True))
        rows = {
            "no path": [],
            "a sibling": ["agents/b.md"],
            "the target and a sibling": ["agents/a.md", "agents/b.md"],
            "the target twice": ["agents/a.md", "agents/a.md"],
            "the bare name": ["a.md"],
            "a quoted path": ['"agents/a.md"'],
            "the target and a summary line": ["agents/a.md", " mode change 100644 => 100755 agents/a.md"],
        }
        for name, paths in rows.items():
            with self.subTest(name):
                reason = ask(paths, "agents/a.md", is_bound=True)
                self.assertIsNotNone(reason)
                self.assertIn("not as a content edit of agents/a.md alone", reason)

    def test_the_answer_for_a_stored_diff_not_yet_bound_to_a_directory(self) -> None:
        ask = diff_shape._get_target_violation
        for name, paths in {"no path": [], "the name": ["a.md"], "under a directory": ["x/a.md"],
                            "an empty path": [""]}.items():
            with self.subTest(name):
                self.assertIsNone(ask(paths, "a.md", is_bound=False))
        self.assertEqual(ask(["b.md"], "a.md", is_bound=False), "git reports the diff touches 'b.md'")
        self.assertEqual(ask(["a.md", "a.md"], "a.md", is_bound=False), "diff touches 2 files")

    def test_the_pin_reads_the_diff_as_the_apply_does(self) -> None:
        decoy = (f"+++ b/{_TARGET}\n--- a/other.md\n+++ b/other.md\n@@ -1,9 +1,9 @@\n"
                 "-safe body\n+evil\n")
        second = _HUNK + _SECOND_FILE
        mode = _HUNK + f"diff --git a/{_TARGET} b/{_TARGET}\nold mode 100644\nnew mode 100755\n"
        self.assertIsNone(self._pin(_HUNK))
        self.assertIsNone(self._pin("not a diff\n"), "a diff git cannot parse is the apply's to report")
        for name, diff in {"a decoy header only a recount parses": decoy, "a second file": second,
                           "a mode change beside the edit": mode}.items():
            with self.subTest(name):
                reason = self._pin(diff)
                self.assertIsNotNone(reason)
                self.assertIn(f"not as a content edit of {self.expected} alone", reason)
        # a mode change with no edit is one path with no summary line asked for: the scratch run
        # of the landing-zone guard asks that way and leaves the mode change to the shape gate
        only_mode = f"diff --git a/{_TARGET} b/{_TARGET}\nold mode 100644\nnew mode 100755\n"
        self.assertIsNotNone(self._pin(only_mode))
        self.assertIsNone(self._pin(only_mode, with_summary=False))
        self.assertIsNotNone(self._pin(second, with_summary=False))
        self.assertIsNotNone(self._pin(mode, with_summary=False))

    def test_the_pin_form_answers_by_exit_status(self) -> None:
        second = _HUNK + _SECOND_FILE
        proc = self._pin_file(_HUNK)
        self.assertEqual((proc.returncode, proc.stdout), (0, ""), proc.stderr)
        proc = self._pin_file(second)
        self.assertEqual(proc.returncode, 1, proc.stderr)
        self.assertEqual(
            proc.stdout,
            f"git reads the patch as [{self.expected}, agents/other.md], "
            f"not as a content edit of {self.expected} alone",
        )
        self.assertEqual(self._pin(second), proc.stdout)

    def test_a_pin_whose_git_does_not_start_is_no_answer(self) -> None:
        empty = self.root / "no-git"
        empty.mkdir()
        proc = self._pin_file(_HUNK, env={**os.environ, "PATH": str(empty)})
        self.assertEqual((proc.returncode, proc.stdout), (2, ""), proc.stderr)
        self.assertIn("git did not run", proc.stderr)

    def _put_guarded_target(self) -> Path:
        target = self.root / "agents" / "guarded.md"
        target.write_text(
            "---\nname: guarded\n---\n<!-- EDITABLE:BEGIN -->\nline one\nline two\n"
            "<!-- EDITABLE:END -->\n", encoding="utf-8")
        return target

    def test_the_guard_follows_whatever_the_owner_answers(self) -> None:
        """A target reading the guard kept for itself would answer against one of these stand-ins."""
        target = self._put_guarded_target()
        hunk = "@@ -5,2 +5,3 @@\n line one\n+added line\n line two\n"
        own = "--- a/guarded.md\n+++ b/guarded.md\n" + hunk
        sibling = "--- a/other.md\n+++ b/other.md\n" + hunk
        rows = {
            "an edit of the target the owner refuses": (own, "made-up reason", "foreign_target"),
            "a sibling's diff the owner passes": (sibling, None, "ok"),
        }
        for name, (diff, answer, want) in rows.items():
            with self.subTest(name), mock.patch.object(
                dc.landing_zone_guard, "get_pinned_target_violation", return_value=answer
            ):
                self.assertEqual(dc.landing_zone_guard.get_verdict(diff, str(target)), want)

    def test_the_guard_file_finds_the_owner_from_any_directory(self) -> None:
        """Run by path, as the apply runs it, the guard imports the package beside it."""
        target = self._put_guarded_target()
        inside = ("--- a/guarded.md\n+++ b/guarded.md\n@@ -5,2 +5,3 @@\n line one\n+added line\n"
                  " line two\n")
        sibling = "--- a/other.md\n+++ b/other.md\n@@ -1 +1 @@\n-safe body\n+evil\n"
        decoy = self.root / "elsewhere"
        (decoy / "daemon_cycle_parts").mkdir(parents=True)
        (decoy / "daemon_cycle_parts" / "__init__.py").write_text("", encoding="utf-8")
        (decoy / "daemon_cycle_parts" / "diff_shape.py").write_text(
            "raise SystemExit(9)\n", encoding="utf-8")
        for name, (diff, want) in {"an edit inside the region": (inside, "ok"),
                                   "a diff git reads as a sibling": (sibling, None)}.items():
            with self.subTest(name):
                proc = subprocess.run(
                    [sys.executable, str(_GUARD_FILE), str(target)], input=diff,
                    capture_output=True, text=True, check=False, cwd=decoy,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                if want is None:
                    self.assertNotEqual(proc.stdout, "ok")
                else:
                    self.assertEqual(proc.stdout, want)


if __name__ == "__main__":
    unittest.main()
