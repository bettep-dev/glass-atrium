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
    interpreter: str = sys.executable, env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run the apply script's own diff_shape_violation, cut out so its preconditions never run."""
    text = _APPLY_SCRIPT.read_text(encoding="utf-8")
    start = text.index("diff_shape_violation() {")
    func = text[start:text.index("\n}\n", start) + 3]
    return subprocess.run(
        ["bash", "-c", f'set -uo pipefail\n{func}\ndiff_shape_violation "$1" "$2"', "_",
         target, str(diff_file)],
        capture_output=True, text=True, check=False, cwd=cwd,
        env={**(env or os.environ), "PKG_PYTHON": interpreter, "DIFF_SHAPE_PY": str(gate_file)},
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
                self.assertIn("F2 GATE", err.getvalue())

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

    def test_the_apply_script_holds_no_shape_rule_of_its_own(self) -> None:
        """The script's function only runs the gate file: a rule spelled there would be a copy."""
        text = _APPLY_SCRIPT.read_text(encoding="utf-8")
        start = text.index("diff_shape_violation() {")
        func = text[start:text.index("\n}\n", start) + 3]
        self.assertIn('"${PKG_PYTHON}" "${DIFF_SHAPE_PY}" shape', func)
        for word in ("git apply", "numstat", "rename", "binary", "mode"):
            self.assertNotIn(word, func)

    def test_a_gate_that_does_not_answer_refuses_the_row(self) -> None:
        tmp = Path(self._tmp.name)
        diff_file = tmp / "p.diff"
        diff_file.write_text(_HUNK, encoding="utf-8")
        crashing = tmp / "crashing.py"
        crashing.write_text("raise SystemExit(3)\n", encoding="utf-8")
        silent = tmp / "silent.py"
        silent.write_text("raise SystemExit(1)\n", encoding="utf-8")
        cases = {
            "the gate file is missing": {"gate_file": tmp / "absent.py"},
            "the interpreter is missing": {"interpreter": str(tmp / "no-python")},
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
            "an unknown form": ("pin", _TARGET, str(diff_file)),
            "an empty target name": ("shape", "", str(diff_file)),
            "a missing file": ("shape", _TARGET, str(tmp / "absent.diff")),
            "one argument too many": ("shape", _TARGET, str(diff_file), "extra"),
        }
        for name, argv in calls.items():
            with self.subTest(name):
                proc = _gate_file(*argv, cwd=tmp)
                self.assertEqual((proc.returncode, proc.stdout), (2, ""), proc.stderr)


if __name__ == "__main__":
    unittest.main()
