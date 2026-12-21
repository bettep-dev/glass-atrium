"""A stand-in `claude` for the suites that run the daemon's `claude -p` call.

Shared by test_daemon_tier_knobs.py and test_gap_arbiter.py, which each kept a copy. The stub's
own text stays with its suite: what it records differs from one suite to the next.
"""

from __future__ import annotations

import os
from pathlib import Path
from unittest import mock

# hooks/claude_call_sandbox.py: the child's environment is an allowlist, and this variable adds
# name prefixes to it
ENV_KEEP = "GA_CLAUDE_CALL_ENV_KEEP"


def keep_stub_env(prefix: str) -> mock._patch_dict:
    """A patch that keeps the variables starting with ``prefix`` in the `claude -p` child's
    environment, so the stub can read its control variables. Start it in setUpModule and stop it in
    tearDownModule."""
    return mock.patch.dict(os.environ, {ENV_KEEP: prefix})


def write_stub(dirpath: Path, text: str) -> str:
    """Write ``text`` as an executable `claude-stub` under ``dirpath`` → its path."""
    stub = dirpath / "claude-stub"
    stub.write_text(text, encoding="utf-8")
    stub.chmod(0o755)
    return str(stub)
