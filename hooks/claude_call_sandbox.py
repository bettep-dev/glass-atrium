"""Tool-less sandbox for the daemons' unattended text-only `claude -p` calls.

The autoagent worker / pre-verify calls and the wiki duplicate check only need a
TEXT answer back: every write is done by the daemon itself from that text. Yet a
bare `claude -p` inherits the user's settings (hooks, permissions such as
`Bash(*)`), MCP servers found by an upward walk from the cwd, the built-in tool
set, and the daemon's whole environment. Prompt text the daemon embeds is
attacker-influenced (pattern labels, agent bodies, proposed diffs, wiki note
excerpts), so an injected instruction could otherwise run a shell or read files
anywhere under $HOME during the unattended run.

This module is the single definition of the confinement:

- ``SANDBOX_ARGV``: no built-in tools, no MCP surface, no user settings source,
  and a permission mode that denies anything not pre-approved.
- ``build_child_env``: an allowlisted environment — what the CLI needs to run
  and authenticate (PATH, HOME, locale, proxy/CA, CLAUDE_CODE_* / ANTHROPIC_*),
  nothing else the daemon happens to hold.
- ``sandbox_cwd``: a fresh empty mode-700 directory under the Atrium base root
  (never the shared /tmp), so `--setting-sources project,local` resolves inside
  a tree no other user can populate. Removed after the call.

Stdlib only, importable from hooks/, autoagent/ and scripts/ through the same
hooks-dir sys.path insert that daemon_config.py uses.
"""

from __future__ import annotations

import contextlib
import os
import shutil
import tempfile
from collections.abc import Iterator, Mapping
from pathlib import Path

import ga_paths

# `--tools ""` empties the BUILT-IN tool allowlist; it does not bound MCP tools,
# so `--strict-mcp-config` (with no --mcp-config) is what empties the MCP
# surface. `--setting-sources project,local` drops the user source (its hooks and
# allow rules); both remaining sources resolve inside the empty sandbox cwd.
# `dontAsk` turns any permission request that slips through into a denial.
SANDBOX_ARGV: tuple[str, ...] = (
    "--tools", "",
    "--strict-mcp-config",
    "--setting-sources", "project,local",
    "--permission-mode", "dontAsk",
)

# Exact names the CLI needs to start, find its config/keychain, and reach the
# API through a proxy. Everything else is dropped.
_ENV_NAMES: frozenset[str] = frozenset({
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "TZ", "LANG",
    "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY",
    "https_proxy", "http_proxy", "no_proxy", "all_proxy",
    "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
    "__CF_USER_TEXT_ENCODING",
})
# Name prefixes kept whole: CLI auth/config (CLAUDE_CODE_OAUTH_TOKEN,
# CLAUDE_CONFIG_DIR, CLAUDE_CODE_MAX_OUTPUT_TOKENS, ...), API endpoint/auth
# (ANTHROPIC_*), locale (LC_*), and XDG base dirs.
_ENV_PREFIXES: tuple[str, ...] = ("CLAUDE_", "ANTHROPIC_", "LC_", "XDG_")

# Operator/test escape hatch: a comma-separated list of extra NAME PREFIXES to
# keep (e.g. a CLI stub's control vars in the test suites). Read from the
# daemon's own environment, which an attacker who can set it already controls.
_ENV_KEEP_VAR = "GA_CLAUDE_CALL_ENV_KEEP"

_SANDBOX_DIR_NAME = "claude-call-sandbox"


def build_child_env(base: Mapping[str, str] | None = None) -> dict[str, str]:
    """Return the allowlisted subset of ``base`` (default: os.environ)."""
    source = os.environ if base is None else base
    extra = tuple(
        item.strip()
        for item in os.environ.get(_ENV_KEEP_VAR, "").split(",")
        if item.strip()
    )
    prefixes = _ENV_PREFIXES + extra
    return {
        name: value
        for name, value in source.items()
        if name in _ENV_NAMES or name.startswith(prefixes)
    }


def _get_sandbox_root() -> Path:
    """Owner-only parent of the per-call dirs, under the Atrium base root."""
    root = ga_paths.get_base_root() / "run" / _SANDBOX_DIR_NAME
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    # mkdir's mode is masked by umask and ignored for an existing dir.
    os.chmod(root, 0o700)
    return root


def _is_delete_target(path: str) -> bool:
    """The recursive delete's path guard: False for an empty, relative or filesystem-root path."""
    return bool(path) and os.path.isabs(path) and os.path.normpath(path).strip(os.sep) != ""


@contextlib.contextmanager
def sandbox_cwd() -> Iterator[str]:
    """Yield a fresh empty mode-700 directory to run one call in, then remove it."""
    path = tempfile.mkdtemp(prefix="call.", dir=_get_sandbox_root())
    try:
        os.chmod(path, 0o700)
        yield path
    finally:
        if _is_delete_target(path):
            shutil.rmtree(path, ignore_errors=True)
