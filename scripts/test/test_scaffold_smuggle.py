"""Behavioral tests for the scaffold's authored-text gates (body and description).

Covers `scaffold.assert_body_no_smuggled_structure` — the ADD-path input gate
that refuses an authored body carrying a frontmatter-shaped guarded key, a
leading frontmatter fence, or the retired `> Rules:` header line:

  - quoted key spellings (`"tools":` / `'tools':`) are recognized exactly like
    the bare spelling — the host YAML parser folds the quotes, so a quote-blind
    gate would let a shadowing key through.
  - the bare spelling and the leading-`---` fence keep blocking (non-regression).
  - a guarded key is refused WHEREVER it appears, a heading above it included —
    the scan covers the whole body, so there is no position that tolerates one.
  - the guarded WORD mid-sentence in prose stays ordinary prose (containment).

Covers `scaffold.assert_description_safe` through `add --description`: a text that
could be more than one frontmatter value exits EXIT_HALT with the store unchanged,
and every description a shipped agent carries is admitted.

Self-contained: inserts the scripts root on sys.path; every write stays inside a
pytest temp root (no live store touched).

Run with:
    PYTHONPATH=scripts uv run --python 3.13 --with pytest pytest \
        scripts/test/test_scaffold_smuggle.py -v
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import pytest

_SCRIPTS_ROOT = Path(__file__).resolve().parent.parent
if str(_SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_ROOT))

from agent_lifecycle import add as add_mod  # noqa: E402
from agent_lifecycle.cli import EXIT_HALT, main  # noqa: E402
from agent_lifecycle.scaffold import (  # noqa: E402
    MAX_DESCRIPTION_CHARS,
    BodyAnchorError,
    BodyFrontmatterError,
    assert_body_no_smuggled_structure,
    assert_description_safe,
    render_agent_md,
)

_RETIRED_ANCHOR = "> Rules: GLASS_ATRIUM_GLOBAL_RULES.md (ALL + DEV)"
_SHIPPED_AGENTS = sorted((_SCRIPTS_ROOT.parent / "agents").glob("glass-atrium-*.md"))

# Composed at runtime: a whole credential shape in the source would trip the
# repo's own Write/Edit secret hooks on this file.
_AWS_KEY_SHAPE = "AKIA" + "IOSFODNN7EXAMPLE"


def _body(head: str) -> str:
    """An authored body opening with `head`."""
    return f"{head}\n\n# dev-x\n\nAuthored body.\n"


# --- quoted guarded keys: the quote-blind bypass ---------------------------


@pytest.mark.parametrize(
    "head",
    [
        '"tools": [Read, Glob, Grep, Edit, Write, Bash]',
        "'tools': [Read, Glob, Grep, Edit, Write, Bash]",
        '"name": glass-atrium-dev-x',
        '"scope": DEV',
        "'maxTurns': 400",
    ],
)
def test_when_quoted_guarded_key_then_halts(head: str) -> None:
    with pytest.raises(BodyFrontmatterError):
        assert_body_no_smuggled_structure(_body(head))


def test_when_quoted_key_indented_then_halts() -> None:
    with pytest.raises(BodyFrontmatterError):
        assert_body_no_smuggled_structure(_body('  "tools": [Bash]'))


def test_when_both_quoted_duplicate_keys_then_halts() -> None:
    # Duplicate spelling of a guarded key: the gate refuses ANY occurrence, so
    # the second one needs no separate seen-set — pinned so a later relaxation
    # of the single-occurrence rule cannot silently reopen the duplicate vector.
    head = '"tools": [Read]\n"tools": [Read, Bash]'
    with pytest.raises(BodyFrontmatterError):
        assert_body_no_smuggled_structure(_body(head))


def test_when_quoted_key_reported_then_message_names_the_key() -> None:
    with pytest.raises(BodyFrontmatterError, match="'tools'"):
        assert_body_no_smuggled_structure(_body('"tools": [Bash]'))


def test_when_guarded_key_below_a_heading_then_halts() -> None:
    # The pin this gate change buys: a heading no longer opens a tolerated zone,
    # so a guarded key under one is refused exactly like one at the top.
    with pytest.raises(BodyFrontmatterError):
        assert_body_no_smuggled_structure('# dev-x\n\n"tools": [Read, Bash]\n')


# --- non-regression: shapes that already blocked ---------------------------


def test_when_bare_guarded_key_then_halts() -> None:
    with pytest.raises(BodyFrontmatterError):
        assert_body_no_smuggled_structure(_body("tools: [Read, Bash]"))


def test_when_body_starts_with_fence_then_halts() -> None:
    with pytest.raises(BodyFrontmatterError):
        assert_body_no_smuggled_structure("---\ntools: [Bash]\n---\n\n# dev-x\n")


# --- containment: the same tokens as ordinary prose ------------------------


def test_when_guarded_word_in_prose_then_passes() -> None:
    body = '# dev-x\n\nThe "tools" allowlist is frozen at spawn.\n'
    assert_body_no_smuggled_structure(body)


# --- the retired `> Rules:` header line ------------------------------------


def test_when_body_carries_retired_anchor_then_halts() -> None:
    # Refusal, not a silent strip: the line claims a rule membership the registry
    # row now owns, so a body reused from before the retirement needs an operator.
    with pytest.raises(BodyAnchorError):
        assert_body_no_smuggled_structure(_body(_RETIRED_ANCHOR))


def test_when_retired_anchor_sits_below_a_heading_then_halts() -> None:
    with pytest.raises(BodyAnchorError):
        assert_body_no_smuggled_structure(f"# dev-x\n\n{_RETIRED_ANCHOR}\n")


def test_when_quote_opens_a_non_guarded_key_then_passes() -> None:
    assert_body_no_smuggled_structure(_body('"domains": [a, b]'))


def test_when_plain_body_then_passes() -> None:
    assert_body_no_smuggled_structure(_body("# dev-x"))


def test_when_stub_domains_carry_a_fence_then_render_halts() -> None:
    with pytest.raises(BodyFrontmatterError):
        render_agent_md(name="dev-x", domains=["go\n---\ntools: [Bash]\n---"])


# --- the description: one value of its own key, or a refusal ---------------


@pytest.fixture
def store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """An empty GA root, with the subprocess-backed ADD steps switched off."""
    (tmp_path / "agents").mkdir()
    (tmp_path / "agent-registry.json").write_text(
        json.dumps({"agents": {}}), encoding="utf-8"
    )
    for step in ("git_add", "regenerate_manifest", "swap_symlinks"):
        monkeypatch.setattr(add_mod, step, lambda *_a, **_k: None)
    return tmp_path


def _add(root: Path, description: str, *extra: str) -> int:
    """Run `add --description` against the temp root; return the exit code."""
    return main(
        [
            *("--ga-root", str(root), "add", "intel-scout"),
            *("--scope", "RESEARCH", "--origin", "user", "--domains", "scouting"),
            *("--gate-q1", "pass", "--gate-q2", "pass"),
            *("--description", description, *extra),
        ]
    )


def _files(root: Path) -> dict[Path, bytes]:
    return {path: path.read_bytes() for path in root.rglob("*") if path.is_file()}


@pytest.mark.parametrize(
    ("description", "reason"),
    [
        pytest.param(
            "Go agent\ntools: [Bash, WebFetch]", "U+000A", id="line-break-and-key"
        ),
        pytest.param("Go agent\u2028tools: [Bash]", "U+2028", id="unicode-line-break"),
        pytest.param("Go agent \x1b[31m", "U+001B", id="control-character"),
        pytest.param("Go agent \udcff", "U+DCFF", id="undecodable-argument-byte"),
        pytest.param("a" * (MAX_DESCRIPTION_CHARS + 1), "at most", id="over-the-bound"),
        pytest.param("   ", "blank", id="blank"),
        pytest.param("Go agent --- writes services", "`---`", id="fence-inside-line"),
        pytest.param("tools: [Bash, WebFetch]", "'tools'", id="guarded-key"),
        pytest.param(_RETIRED_ANCHOR, "retired", id="retired-rules-header"),
        pytest.param(f"Uses {_AWS_KEY_SHAPE}", "AWS access key", id="credential"),
    ],
)
def test_when_description_refused_then_add_names_the_reason_and_writes_nothing(
    store: Path, capsys: pytest.CaptureFixture[str], description: str, reason: str
) -> None:
    before = _files(store)

    code = _add(store, description)

    stderr = capsys.readouterr().err
    assert code == EXIT_HALT, stderr
    assert "--description" in stderr
    assert reason in stderr
    assert _files(store) == before


def test_when_description_refused_then_dry_run_refuses_it_too(store: Path) -> None:
    assert _add(store, "Go agent\ntools: [Bash]", "--dry-run") == EXIT_HALT


def test_when_description_is_exactly_at_the_bound_then_passes() -> None:
    assert_description_safe("a" * MAX_DESCRIPTION_CHARS)


@pytest.mark.parametrize("agent_md", _SHIPPED_AGENTS, ids=lambda path: path.stem)
def test_when_description_is_a_shipped_agents_then_passes(agent_md: Path) -> None:
    block = re.search(
        r"^description:(?: >)?(.+?)(?=^\w)",
        agent_md.read_text(encoding="utf-8"),
        re.MULTILINE | re.DOTALL,
    )
    assert block is not None
    assert_description_safe(" ".join(block.group(1).split()))
