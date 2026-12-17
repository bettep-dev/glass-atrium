"""The daemon's text-only `claude -p` calls run tool-less, env-allowlisted, in an empty cwd.

Covers hooks/claude_call_sandbox.py and its three daemon call sites: the
autoagent worker call, the autoagent pre-verify call and the wiki daemon worker
call. A recording stub stands in for the CLI and dumps its argv, cwd, the cwd's
contents and selected env vars.

Run:
    python3 -m unittest autoagent.test.test_claude_call_sandbox -v
"""

from __future__ import annotations

import io
import os
import stat
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
for _p in (_REPO_ROOT / "autoagent", _REPO_ROOT / "hooks", _REPO_ROOT / "scripts"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

try:
    import claude_call_sandbox as sb
    import daemon_cycle as dc

    _IMPORT_ERROR: Exception | None = None
except Exception as exc:  # noqa: BLE001 — import failure -> skip, not error
    sb = None  # type: ignore[assignment]
    dc = None  # type: ignore[assignment]
    _IMPORT_ERROR = exc

# The stub finds its log through SBX_STUB_LOG, which the allowlist keeps only
# because the test names that prefix in GA_CLAUDE_CALL_ENV_KEEP.
_STUB = """#!/bin/sh
{
  printf 'ARGC=%s\\n' "$#"
  for a in "$@"; do printf 'ARG=[%s]\\n' "$a"; done
  printf 'PWD=%s\\n' "$(pwd -P)"
  printf 'LS=%s\\n' "$(ls -A)"
  printf 'SECRET=%s\\n' "${PLANTED_DB_PASSWORD-<unset>}"
  printf 'OAUTH=%s\\n' "${CLAUDE_CODE_OAUTH_TOKEN-<unset>}"
  printf 'PROXY=%s\\n' "${HTTPS_PROXY-<unset>}"
} > "$SBX_STUB_LOG"
printf 'C1: PASS\\nC2: PASS\\nC3: PASS\\nC4: PASS\\nVERDICT: verified\\nRATIONALE: stub\\n'
"""


def _read_log(path: Path) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        key, _, value = line.partition("=")
        out.setdefault(key, []).append(value)
    return out


@unittest.skipIf(_IMPORT_ERROR is not None, f"module import failed: {_IMPORT_ERROR}")
class SandboxCallTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.data_root = self.tmp / "ga-root"
        self.log = self.tmp / "stub.log"
        stub = self.tmp / "claude-stub"
        stub.write_text(_STUB, encoding="utf-8")
        stub.chmod(0o755)
        self.stub = str(stub)
        self.env = mock.patch.dict(os.environ, {
            "GA_DATA_ROOT": str(self.data_root),
            "GA_CLAUDE_CALL_ENV_KEEP": "SBX_STUB_",
            "SBX_STUB_LOG": str(self.log),
            "PLANTED_DB_PASSWORD": "hunter2",
            "CLAUDE_CODE_OAUTH_TOKEN": "oauth-fixture",
            "HTTPS_PROXY": "http://proxy.fixture:8080",
        })
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()
        self._tmp.cleanup()

    def _assert_sandboxed(self) -> None:
        rec = _read_log(self.log)
        args = rec["ARG"]
        # Every sandbox flag is present, in order, with its value.
        flags = list(sb.SANDBOX_ARGV)
        joined = "\x00".join(f"[{a}]" for a in flags)
        self.assertIn(joined, "\x00".join(args))
        self.assertIn("[]", args, "--tools must receive an EMPTY value")
        # The call ran in a fresh empty dir under the Atrium base root, not $HOME.
        pwd = Path(rec["PWD"][0])
        sandbox_root = (self.data_root / "run" / "claude-call-sandbox").resolve()
        self.assertEqual(pwd.parent, sandbox_root)
        self.assertEqual(rec["LS"], [""])
        self.assertEqual(stat.S_IMODE(sandbox_root.stat().st_mode), 0o700)
        # ...and the dir is gone afterwards.
        self.assertFalse(pwd.exists())
        # Env: the planted secret is dropped, auth and proxy survive.
        self.assertEqual(rec["SECRET"], ["<unset>"])
        self.assertEqual(rec["OAUTH"], ["oauth-fixture"])
        self.assertEqual(rec["PROXY"], ["http://proxy.fixture:8080"])

    def test_the_worker_call_is_sandboxed(self) -> None:
        completed, early, _ = dc._invoke_haiku_cli(
            prompt="draft", claude_bin=self.stub, timeout_sec=30
        )
        self.assertIsNone(early)
        self.assertEqual(completed.returncode, 0)
        self._assert_sandboxed()

    def test_the_pre_verify_call_is_sandboxed(self) -> None:
        patch = dc.PatchProposal(
            target_file="/nonexistent/glass-atrium-dev-python.md",
            rationale="fixture",
            proposed_diff="--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n",
            touched_frontmatter=False,
            estimated_added_lines=1,
            raw_response="",
        )
        pattern = dc.Pattern(
            date="2026-10-01", label="fixture", frequency="5",
            agent="glass-atrium-dev-python", status="identified", tier="auto", raw_line="",
        )
        with (
            mock.patch.object(dc, "_build_pre_verify_prompt", return_value="verify"),
            redirect_stderr(io.StringIO()),
        ):
            dc.run_pre_verify(patch, pattern, claude_bin=self.stub)
        self._assert_sandboxed()

    def test_the_wiki_daemon_worker_call_is_sandboxed(self) -> None:
        import wiki_daemon_cycle as wd

        raw_file = self.tmp / "raw.md"
        raw_file.write_text("raw body\n", encoding="utf-8")
        raw = mock.MagicMock()
        raw.abs_path = raw_file
        raw.rel_path = "raw.md"
        raw.slug = "raw"
        raw.size_bytes = 9
        raw.mtime = "2026-12-12T00:00:00Z"
        with redirect_stderr(io.StringIO()):
            wd.propose_compilation(raw, claude_bin=self.stub, timeout_sec=30)
        self._assert_sandboxed()


@unittest.skipIf(_IMPORT_ERROR is not None, f"module import failed: {_IMPORT_ERROR}")
class ChildEnvTest(unittest.TestCase):
    def test_only_cli_relevant_names_survive(self) -> None:
        base = {
            "PATH": "/bin", "HOME": "/h", "LC_ALL": "C",
            "CLAUDE_CONFIG_DIR": "/c", "ANTHROPIC_BASE_URL": "u",
            "PGPASSWORD": "x", "GITHUB_TOKEN": "y", "AWS_SECRET_ACCESS_KEY": "z",
        }
        with mock.patch.dict(os.environ, {"GA_CLAUDE_CALL_ENV_KEEP": ""}):
            env = sb.build_child_env(base)
        self.assertEqual(
            set(env), {"PATH", "HOME", "LC_ALL", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL"}
        )


@unittest.skipIf(_IMPORT_ERROR is not None, f"module import failed: {_IMPORT_ERROR}")
class SandboxCwdDeleteGuardTest(unittest.TestCase):
    def test_the_guard_refuses_an_empty_relative_or_root_path(self) -> None:
        for path in ("", "call.x", "./call.x", "/", "//", "/.", "/.."):
            self.assertFalse(sb._is_delete_target(path), path)
        self.assertTrue(sb._is_delete_target("/tmp/call.x"))

    def test_a_relative_sandbox_dir_is_never_deleted_recursively(self) -> None:
        with tempfile.TemporaryDirectory() as root, mock.patch.object(
            sb, "_get_sandbox_root", return_value=Path(root)
        ), mock.patch.object(sb.tempfile, "mkdtemp", return_value="call.relative"), mock.patch.object(
            sb.os, "chmod"
        ), mock.patch.object(sb.shutil, "rmtree") as rmtree:
            with sb.sandbox_cwd() as path:
                self.assertEqual(path, "call.relative")
        rmtree.assert_not_called()

    def test_a_fresh_sandbox_dir_is_still_removed(self) -> None:
        with tempfile.TemporaryDirectory() as root, mock.patch.object(
            sb, "_get_sandbox_root", return_value=Path(root)
        ):
            with sb.sandbox_cwd() as path:
                self.assertTrue(os.path.isdir(path))
            self.assertFalse(os.path.exists(path))


if __name__ == "__main__":
    unittest.main()
