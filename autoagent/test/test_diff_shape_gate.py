#!/usr/bin/env python3
"""A proposed diff must be a plain text edit of its one target agent body.

git extended headers — a binary section, rename/copy, new file, mode change —
make `git apply` rewrite or create OTHER files while carrying no '---'/'+++'
pair the basename gate reads. A diff that pairs one legitimate hunk with such a
section must be rejected at proposal time (_gate_validated_diff) and at apply
time (autoagent/daemon-apply.sh diff_shape_violation).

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
                script = _REPO_ROOT / "autoagent" / "daemon-apply.sh"
                text = script.read_text(encoding="utf-8")
                start = text.index("diff_shape_violation() {")
                func = text[start:text.index("\n}\n", start) + 3]
                proc = subprocess.run(
                    ["bash", "-c", f'{func}\ndiff_shape_violation "$1" "$2"', "_",
                     _TARGET, str(diff_file)],
                    capture_output=True, text=True, check=False, cwd=self.repo)
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)

    def test_the_apply_script_refuses_the_same_sections(self) -> None:
        script = _REPO_ROOT / "autoagent" / "daemon-apply.sh"
        # Source only the function under test: extract it so the script's
        # top-level preconditions never run.
        text = script.read_text(encoding="utf-8")
        start = text.index("diff_shape_violation() {")
        end = text.index("\n}\n", start) + 3
        func = text[start:end]
        cases = {"plain edit": (_HUNK, 0), **{k: (v, 1) for k, v in self._attacks().items()}}
        for name, (diff, want_rc) in cases.items():
            with self.subTest(name):
                diff_file = Path(self._tmp.name) / "p.diff"
                diff_file.write_text(diff, encoding="utf-8")
                proc = subprocess.run(
                    ["bash", "-c", f'{func}\ndiff_shape_violation "$1" "$2"', "_",
                     _TARGET, str(diff_file)],
                    capture_output=True, text=True, check=False, cwd=self._tmp.name,
                )
                self.assertEqual(proc.returncode, want_rc, proc.stdout + proc.stderr)
                if want_rc:
                    self.assertTrue(proc.stdout.strip())


if __name__ == "__main__":
    unittest.main()
