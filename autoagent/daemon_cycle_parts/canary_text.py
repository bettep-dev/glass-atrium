"""The canary's text and its hashes: the block a diff's added lines render, the text field of a
canary file's bytes as the hook reads it, and the sha256 of a text and of a text read from
elsewhere. Text and bytes in, values out: the canary files are read and written in
daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import hashlib
import json

from daemon_cycle_parts.diff_text import _get_diff_line_kinds


def get_canary_text(diff: str) -> str:
    """The rendered canary block: the diff's added lines, '+' stripped, each with its newline.

    Removed and context lines are left out, so only an add-only diff's block is the bytes
    graduation adds to the body; pre-registration refuses any other diff.
    """
    return "".join(
        f"{line[1:]}\n" for kind, line in _get_diff_line_kinds(diff) if kind == "added"
    )


def _get_text_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _get_canary_text(raw: bytes) -> str | None:
    """The canary object's text field as the hook reads it — the bytes as UTF-8, never an encoding
    json guesses — or None. The hook's read drops NUL bytes, and no JSON parse admits a raw NUL, so
    a file the two could read apart (UTF-16 or UTF-32, NUL-bearing) yields None."""
    try:
        body = json.loads(raw.decode("utf-8"))
    # ValueError spans JSONDecodeError, UnicodeError and the int digit limit; RecursionError = depth
    except (ValueError, RecursionError):
        return None
    text = body.get("text") if isinstance(body, dict) else None
    return text if isinstance(text, str) else None


def _get_foreign_text_sha256(text: str | None) -> str | None:
    if text is None:
        return None
    # surrogatepass: a lone surrogate (JSON "\ud800") is foreign text, hashed not raised
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()
