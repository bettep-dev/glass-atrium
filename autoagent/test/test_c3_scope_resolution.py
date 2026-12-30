"""Behavioral tests for C3 scope-file resolution in pre-verify prompt assembly.

``daemon_cycle._scope_file_for_agent`` resolves the target agent's scope-*.md
against the live scoped store, and every miss is loud. Covered here:
  (a) every entry in the agent→scope map resolves to an existing file, asserted
      by ABSENCE of unresolved entries across the full map (never a count), with
      each resolved basename derived-equal to its mapped value;
  (b) a mapped-but-absent scope file surfaces the named failure signal on stderr
      AND inside the prompt, instead of the neutral not-available placeholder;
  (c) an agent with no map entry is loud on the same named signal;
  (d) for a mapped agent the assembled prompt header names the resolved file,
      asserted by absence of the unknown-scope literal;
  (e) the shipped list, which answers without a registry, agrees with the shipped
      ``agents/`` roster in BOTH directions and with the shipped registry, so an
      agent shipped without an entry is red here rather than silent at daemon
      runtime;
  (f) the map stays a CLOSED set of scope-*.md files while the injected
      turn-budget source shares the same scoped store — that source EXTENDS the
      store's readers and is reached by its own resolver, never by a map entry;
  (g) an agent resolves to the scope file its registry row names, with that
      scope's guardrail count; a row naming no scope file stays a loud miss, and an
      unreadable registry is named while the shipped agents keep resolving.

The scoped store and the registry are pointed at the repo's own via ``GA_DATA_ROOT``
(the ga_paths seam both python and shell consumers share), so the suite asserts
against the real scope-file set without depending on an installed
``~/.glass-atrium``.

Run with either runner:
    uv run --with pytest pytest autoagent/test/test_c3_scope_resolution.py -v
    python3 -m unittest autoagent.test.test_c3_scope_resolution -v
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_AUTOAGENT_DIR = _REPO_ROOT / "autoagent"
_HOOKS_DIR = _REPO_ROOT / "hooks"
_SCRIPTS_DIR = _REPO_ROOT / "scripts"

for _anchor in (_SCRIPTS_DIR, _HOOKS_DIR, _AUTOAGENT_DIR):
    if str(_anchor) not in sys.path:
        sys.path.insert(0, str(_anchor))

from agent_lifecycle.registry_ops import build_entry  # noqa: E402 — scripts dir pinned above

try:
    import daemon_cycle as dc

    _IMPORT_ERROR: Exception | None = None
except Exception as exc:  # noqa: BLE001 — psycopg absent → skip, not error
    dc = None  # type: ignore[assignment]
    _IMPORT_ERROR = exc

# The neutral degradation this task removes from the C3 slot: it reads to the
# verifier as an inspected-and-clear axis.
_PLACEHOLDER = "(file not available)"
_UNKNOWN_SCOPE_LITERAL = "scope-(unknown).md"


def _base_root(path: Path):
    """Point the ga_paths seam at `path` — resolution is per-call, so this binds."""
    return mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(path)})


def _read_scope_map(root: Path) -> dict[str, str]:
    """The whole agent→scope map as resolved against `root`."""
    with _base_root(root), contextlib.redirect_stderr(io.StringIO()):
        return dict(dc._AGENT_SCOPE_MAP)


def _read_shipped_list() -> dict[str, str]:
    # an install without a registry → the shipped list alone answers
    with tempfile.TemporaryDirectory() as empty:
        return _read_scope_map(Path(empty))


def _pattern(agent: str):
    return dc.Pattern(
        date="2026-08-16",
        label="test signal",
        frequency="3",
        agent=agent,
        status="identified",
        tier="user-pending",
        raw_line="pg:learning_log:1:test signal|" + agent,
    )


def _patch_proposal(target_file: str):
    return dc.PatchProposal(
        target_file=target_file,
        rationale="test rationale",
        proposed_diff="+ a line",
        touched_frontmatter=False,
        estimated_added_lines=1,
        raw_response="",
    )


def _get_prompt(agent: str) -> tuple[str, str]:
    """Assemble the pre-verify prompt for `agent`; return (prompt, stderr)."""
    captured = io.StringIO()
    with contextlib.redirect_stderr(captured):
        prompt = dc._build_pre_verify_prompt(
            _patch_proposal(str(_REPO_ROOT / "agents" / f"{agent}.md")),
            _pattern(agent),
        )
    return prompt, captured.getvalue()


@unittest.skipIf(dc is None, f"daemon_cycle import failed: {_IMPORT_ERROR}")
class ScopeFileResolutionTest(unittest.TestCase):
    def test_when_store_present_then_no_map_entry_is_unresolved(self):
        scope_map = _read_scope_map(_REPO_ROOT)
        with _base_root(_REPO_ROOT):
            resolved = {a: dc._scope_file_for_agent(a) for a in scope_map}

        unresolved = sorted(a for a, p in resolved.items() if p is None)
        self.assertEqual(unresolved, [], "agents whose scope file did not resolve")
        # Derived equality: each resolved file is the one the map names, on disk.
        for agent, path in resolved.items():
            self.assertEqual(path.name, scope_map[agent])
            self.assertTrue(path.is_file(), f"{path} is not a readable file")

    def test_when_agent_shipped_then_it_has_a_map_entry(self):
        # Roster derived from the shipped agent files, never restated here: a
        # hand-copied list drifts the moment the farm grows, which is the very
        # drift this asserts against.
        shipped = {
            p.stem for p in (_REPO_ROOT / "agents").glob("glass-atrium-*.md")
        }
        self.assertTrue(shipped, "no shipped agent files found to derive from")
        listed = set(_read_shipped_list())
        self.assertEqual(
            sorted(shipped - listed),
            [],
            "shipped agents with no agent→scope map entry (C3 judges nothing)",
        )
        self.assertEqual(
            sorted(listed - shipped),
            [],
            "map entries naming an agent that is not shipped",
        )

    def test_the_shipped_list_and_the_shipped_registry_name_the_same_scope_files(self):
        self.assertEqual(_read_shipped_list(), _read_scope_map(_REPO_ROOT))

    def test_when_store_present_then_resolution_leaves_stderr_silent(self):
        captured = io.StringIO()
        with _base_root(_REPO_ROOT), contextlib.redirect_stderr(captured):
            for agent in dc._AGENT_SCOPE_MAP:
                dc._scope_file_for_agent(agent)
        self.assertNotIn(dc.SCOPE_UNRESOLVED_SIGNAL, captured.getvalue())

    def test_when_scope_file_absent_then_named_signal_replaces_placeholder(self):
        with tempfile.TemporaryDirectory() as empty:
            with _base_root(Path(empty)):
                prompt, stderr = _get_prompt("glass-atrium-dev-python")

        self.assertIn(dc.SCOPE_UNRESOLVED_SIGNAL, stderr)
        self.assertIn("scope-dev.md", stderr)
        self.assertIn(dc.SCOPE_UNRESOLVED_SIGNAL, prompt)
        # The C3 slot must not degrade into the neutral placeholder.
        c3_block = prompt.split("[C3 ", 1)[1].split("[C4 ", 1)[0]
        self.assertNotIn(_PLACEHOLDER, c3_block)
        self.assertIn("C3: FAIL", c3_block)

    def test_when_scope_path_is_a_directory_then_named_signal_is_loud(self):
        # A directory satisfies exists() but not a read: the resolver returned it, the
        # excerpt became "(read error: Is a directory)" and C3 carried no verdict — the
        # neutral blind axis the signal exists to eliminate, reached by a second route.
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "scoped" / "scope-dev.md").mkdir(parents=True)
            with _base_root(Path(root)):
                prompt, stderr = _get_prompt("glass-atrium-dev-python")

        self.assertIn(dc.SCOPE_UNRESOLVED_SIGNAL, stderr)
        self.assertIn(dc.SCOPE_UNRESOLVED_SIGNAL, prompt)
        c3_block = prompt.split("[C3 ", 1)[1].split("[C4 ", 1)[0]
        self.assertIn("C3: FAIL", c3_block)

    def test_when_agent_unmapped_then_named_signal_is_loud(self):
        with _base_root(_REPO_ROOT):
            prompt, stderr = _get_prompt("glass-atrium-not-an-agent")

        self.assertIn(dc.SCOPE_UNRESOLVED_SIGNAL, stderr)
        self.assertIn(dc.SCOPE_UNRESOLVED_SIGNAL, prompt)

    def test_when_agent_mapped_then_header_names_resolved_file(self):
        with _base_root(_REPO_ROOT):
            prompt, _ = _get_prompt("glass-atrium-dev-python")

        self.assertIn("[C3 scope-dev.md ", prompt)
        self.assertNotIn(_UNKNOWN_SCOPE_LITERAL, prompt)
        self.assertNotIn(dc.SCOPE_UNRESOLVED_SIGNAL, prompt)
        # The excerpt is the scope file's real text, not a stand-in.
        c3_block = prompt.split("[C3 ", 1)[1].split("[C4 ", 1)[0]
        self.assertNotIn(_PLACEHOLDER, c3_block)
        self.assertIn("DEV Scope Rules", c3_block)

    def test_when_scope_file_empty_then_named_signal_is_loud(self):
        # A zero-byte scope file resolves and reads clean, so the excerpt was
        # blank and C3 carried no verdict — the same blind axis, content-side.
        with tempfile.TemporaryDirectory() as root:
            scope_file = Path(root) / "scoped" / "scope-dev.md"
            scope_file.parent.mkdir(parents=True)
            scope_file.write_text("", encoding="utf-8")
            with _base_root(Path(root)):
                prompt, stderr = _get_prompt("glass-atrium-dev-python")

        self.assertIn(dc.SCOPE_EMPTY_SIGNAL, stderr)
        self.assertIn(dc.SCOPE_EMPTY_SIGNAL, prompt)
        c3_block = prompt.split("[C3 ", 1)[1].split("[C4 ", 1)[0]
        self.assertIn("C3: FAIL", c3_block)


@unittest.skipIf(dc is None, f"daemon_cycle import failed: {_IMPORT_ERROR}")
class RegistryScopeTest(unittest.TestCase):
    """(g) the registry of the install answers first, the shipped list behind it."""

    def setUp(self):
        install = tempfile.TemporaryDirectory()
        self.addCleanup(install.cleanup)
        self.registry = Path(install.name) / "agent-registry.json"
        (Path(install.name) / "scoped").symlink_to(_REPO_ROOT / "scoped")
        root = _base_root(Path(install.name))
        root.start()
        self.addCleanup(root.stop)

    def _put_registry(self, rows: dict[str, object]) -> None:
        registry = json.loads((_REPO_ROOT / "agent-registry.json").read_text(encoding="utf-8"))
        registry["agents"].update(rows)
        self.registry.write_text(json.dumps(registry), encoding="utf-8")

    def _resolve(self, agent: str) -> tuple[str | None, int, str]:
        """(scope file name, guardrail count, stderr) of one agent."""
        captured = io.StringIO()
        with contextlib.redirect_stderr(captured):
            path = dc._scope_file_for_agent(agent)
            count = dc.get_guardrail_count(agent)
        return path and path.name, count, captured.getvalue()

    def test_an_agent_resolves_to_its_rows_scope_file_with_that_scopes_guardrail_count(self):
        added = {
            "glass-atrium-dev-go": "DEV",
            "glass-atrium-ops-runbook": "META",
            "glass-atrium-dev-gsap": "DESIGN",
        }
        self._put_registry(
            {
                agent: build_entry(domains=["runbooks"], origin="user", scope=scope)
                for agent, scope in added.items()
            }
        )
        rows = (
            ("shipped DEV", "glass-atrium-dev-python", "scope-dev.md", 4),
            ("added DEV", "glass-atrium-dev-go", "scope-dev.md", 4),
            ("shipped META", "glass-atrium-meta-agent", "scope-meta.md", 3),
            ("added META", "glass-atrium-ops-runbook", "scope-meta.md", 3),
            ("shipped name added again under another scope", "glass-atrium-dev-gsap", "scope-design.md", 3),
        )
        for name, agent, scope_file, count in rows:
            with self.subTest(name):
                self.assertEqual(self._resolve(agent), (scope_file, count, ""))

    def test_a_row_that_names_no_scope_file_stays_a_loud_miss(self):
        rows = (
            ("no rules", {}),
            ("no scope", {"rules": {}}),
            ("a rule file of another kind", {"rules": {"scope": "scoped/shared-testing.md"}}),
            ("a path out of the store", {"rules": {"scope": "scoped/../agents/scope-dev.md"}}),
            ("not a string", {"rules": {"scope": ["scoped/scope-dev.md"]}}),
            ("not an object", "scoped/scope-dev.md"),
        )
        for name, row in rows:
            with self.subTest(name):
                self._put_registry({"glass-atrium-dev-go": row})
                scope_file, count, stderr = self._resolve("glass-atrium-dev-go")
                self.assertEqual((scope_file, count), (None, 4))
                self.assertIn(dc.SCOPE_UNRESOLVED_SIGNAL, stderr)

    def test_an_unreadable_registry_is_named_and_the_shipped_agents_still_resolve(self):
        rows = (
            ("absent", None),
            ("cut off", '{"agents": {'),
            ("no agents object", '{"version": "1.1"}'),
            ("agents not an object", '{"agents": []}'),
            ("not an object", "[]"),
        )
        for name, content in rows:
            with self.subTest(name):
                if content is not None:
                    self.registry.write_text(content, encoding="utf-8")
                scope_file, count, stderr = self._resolve("glass-atrium-meta-agent")
                self.assertEqual((scope_file, count), ("scope-meta.md", 3))
                self.assertIn(f"agent registry {self.registry} not readable", stderr)


@unittest.skipIf(dc is None, f"daemon_cycle import failed: {_IMPORT_ERROR}")
class ScopedStoreClosureTest(unittest.TestCase):
    """(f) the injected turn-budget source shares the store, not the map."""

    def test_when_map_read_then_every_value_is_still_a_scope_file(self):
        # The closure the C3 axis rests on: a map value resolves a scope-*.md and
        # nothing else, so no new source can arrive through it by accident.
        scope_map = _read_scope_map(_REPO_ROOT)
        for agent, relative in scope_map.items():
            with self.subTest(agent=agent):
                self.assertTrue(relative.startswith("scope-"), relative)
                self.assertTrue(relative.endswith(".md"), relative)
        self.assertNotIn(dc.TURN_BUDGET_SRC_NAME, set(scope_map.values()))

    def test_when_seam_bound_then_the_budget_source_sits_in_the_scoped_store(self):
        with tempfile.TemporaryDirectory() as live:
            live_root = Path(live)
            with _base_root(live_root):
                # Derived on both sides: same parent directory as every C3 file,
                # so the source inherits the store the map is resolved against.
                self.assertEqual(
                    dc._get_turn_budget_src().parent, dc._get_scoped_dir()
                )
                self.assertEqual(dc._get_turn_budget_src().name, dc.TURN_BUDGET_SRC_NAME)

    def test_when_repo_store_bound_then_the_budget_source_resolves_readable(self):
        with _base_root(_REPO_ROOT):
            src = dc._get_turn_budget_src()
        self.assertTrue(src.is_file(), f"{src} is not a readable file")


if __name__ == "__main__":
    unittest.main()
