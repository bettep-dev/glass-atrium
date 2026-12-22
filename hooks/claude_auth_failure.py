"""The login-failure signatures of the `claude` CLI, for the daemons that call it unattended.

A scheduled session cannot refresh an expired login, so the call answers with a 401/403 credential
error: an infrastructure fault, neither a quality reject nor a usage cap. Stdlib only, importable
from hooks/, autoagent/ and scripts/ through the hooks-dir sys.path insert daemon_config.py uses.
"""

from __future__ import annotations

import re

# Precision limits — a caller tests these before its quota check, so a broad pattern steals a quota
# signal:
#   - no bare "unauthorized": it matches the quota text "unauthorized region blocked by rate-limit"
#   - 401 and 403 only behind "API Error:" or "HTTP": a bare number matches path and version tokens
#     (/v1/403-foo), so an unprefixed "401 The socket connection was closed" is no login failure
_AUTH_FAILURE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"Invalid\s+authentication\s+credentials", re.IGNORECASE),
    re.compile(r"Failed\s+to\s+authenticate", re.IGNORECASE),
    re.compile(r"API\s+Error:\s*401", re.IGNORECASE),
    re.compile(r"HTTP\s*401", re.IGNORECASE),
    re.compile(r"API\s+Error:\s*403", re.IGNORECASE),
    re.compile(r"HTTP\s*403", re.IGNORECASE),
)


def detect_auth_failure(stderr: str, stdout: str) -> bool:
    """True iff a failed call's output carries a login-failure signature anywhere."""
    combined = (stderr or "") + "\n" + (stdout or "")
    return any(pat.search(combined) for pat in _AUTH_FAILURE_PATTERNS)


def starts_with_auth_failure(stdout: str) -> bool:
    """True iff an exit-0 call's output opens with a login-failure signature.

    The CLI can exit 0 with its own error as the output. Further in, the same words are a model
    answer whose subject is a login error.
    """
    return any(pat.match(stdout.lstrip()) for pat in _AUTH_FAILURE_PATTERNS)
