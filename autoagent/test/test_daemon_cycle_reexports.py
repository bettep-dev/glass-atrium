"""daemon_cycle re-exports — every `X as X` import is read by someone.

daemon_cycle.py re-binds another module's name as `X as X` only so that code outside the module can
read it as `daemon_cycle.X`. A re-export nothing reads is dead: it says a name is part of the
module's surface when no caller uses it there.

Protected invariant: each `X as X` import in daemon_cycle.py, whatever module it comes from, has a
reader outside daemon_cycle.py — a Python file that binds the module (`import daemon_cycle as
dc`) and reads `dc.X`, names "X" as the attribute of a call on the bound module
(`mock.patch.object(dc, "X")`, `getattr(dc, "X")`), spells the dotted target "daemon_cycle.X",
or imports it (`from daemon_cycle import X`); or a shell file that spells `daemon_cycle.X`.
A string that names X anywhere else — a message, a log line, a patch of the part module — reads
nothing off daemon_cycle and does not count. Neither does a name passed through a variable.

No database, no network: the tracked source files are read as text. A root with no git data of its
own (an install) has no tracked set, so the reader scan skips there.

Run: python3 -m unittest autoagent.test.test_daemon_cycle_reexports -v
"""

from __future__ import annotations

import ast
import re
import sys
import unittest
from collections.abc import Iterable
from pathlib import Path

_TEST_DIR = Path(__file__).resolve().parent
if str(_TEST_DIR) not in sys.path:
    sys.path.insert(0, str(_TEST_DIR))

from test_aa_scope_coverage import _get_tracked_in  # noqa: E402 — test dir anchored above

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_MODULE = "daemon_cycle"
_MODULE_PATH = _REPO_ROOT / "autoagent" / "daemon_cycle.py"
_SHELL_SUFFIXES = (".sh", ".bash", ".bats")


def _get_reexports(source: str) -> dict[str, int]:
    """name -> line of every top-level `X as X` import."""
    names: dict[str, int] = {}
    for node in ast.parse(source).body:
        if not isinstance(node, ast.ImportFrom):
            continue
        for alias in node.names:
            if alias.asname == alias.name:
                names[alias.name] = node.lineno
    return names


def _get_python_reads(source: str) -> set[str]:
    """Names a Python file reads off the module: attributes, `from` imports, the attribute
    string of a call on the bound module, and the name after `daemon_cycle.` in a dotted string."""
    tree = ast.parse(source)
    bound: set[str] = set()
    reads: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            bound.update(a.asname or a.name for a in node.names if a.name == _MODULE)
        elif isinstance(node, ast.ImportFrom):
            if node.module == _MODULE:
                reads.update(a.name for a in node.names)
            bound.update(a.asname or a.name for a in node.names if a.name == _MODULE)
    if not bound:
        return reads
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
            if node.value.id in bound:
                reads.add(node.attr)
        elif isinstance(node, ast.Call):
            name = _get_named_attribute(node, bound)
            if name:
                reads.add(name)
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            segments = node.value.split(".")
            if len(segments) > 1 and segments[0] == _MODULE:
                reads.add(segments[1])
    return reads


def _get_named_attribute(call: ast.Call, bound: set[str]) -> str | None:
    """The string a call names as an attribute of the module: its second positional argument
    when the first is a bound module name — `mock.patch.object(dc, "X")`, `getattr(dc, "X")`."""
    if len(call.args) < 2:
        return None
    target, attribute = call.args[0], call.args[1]
    if not (isinstance(target, ast.Name) and target.id in bound):
        return None
    if isinstance(attribute, ast.Constant) and isinstance(attribute.value, str):
        return attribute.value
    return None


def _get_shell_reads(source: str) -> set[str]:
    return set(re.findall(rf"\b{_MODULE}\.([A-Za-z_][A-Za-z0-9_]*)", source))


def _get_reads(root: Path, paths: Iterable[str]) -> set[str]:
    """Every name some tracked file other than daemon_cycle.py reads off the module."""
    reads: set[str] = set()
    for rel in paths:
        path = root / rel
        if path == _MODULE_PATH or not path.is_file():
            continue
        if path.suffix == ".py":
            reads |= _get_python_reads(path.read_text(encoding="utf-8"))
        elif path.suffix in _SHELL_SUFFIXES:
            reads |= _get_shell_reads(path.read_text(encoding="utf-8", errors="replace"))
    return reads


class ReexportReaderTest(unittest.TestCase):
    def test_every_reexport_has_a_reader_outside_the_module(self) -> None:
        reexports = _get_reexports(_MODULE_PATH.read_text(encoding="utf-8"))
        self.assertTrue(reexports, "no `X as X` import found — the scan matched nothing")
        reads = _get_reads(_REPO_ROOT, _get_tracked_in(_REPO_ROOT))
        unread = sorted(name for name in reexports if name not in reads)
        self.assertEqual(
            unread,
            [],
            "re-exported by daemon_cycle.py but read by no file outside it; "
            "drop the `X as X` import, or the whole import when daemon_cycle.py does not use it",
        )


class ScanTest(unittest.TestCase):
    def test_a_same_name_import_from_any_module_counts_as_a_reexport(self) -> None:
        source = (
            "from daemon_cycle_parts.a import (kept as kept, plain, renamed as other)\n"
            "from _outcome_signal import outside as outside\n"
        )
        self.assertEqual(_get_reexports(source), {"kept": 1, "outside": 2})

    def test_a_python_reader_is_an_attribute_a_from_import_or_a_string_name(self) -> None:
        source = (
            "import daemon_cycle as dc\n"
            "from daemon_cycle import imported\n"
            "dc.attribute\n"
            'mock.patch.object(dc, "patched")\n'
            'mock.patch("daemon_cycle.dotted")\n'
            "other.not_ours\n"
        )
        reads = _get_python_reads(source)
        self.assertLessEqual({"attribute", "imported", "patched", "dotted"}, reads)
        self.assertNotIn("not_ours", reads)

    def test_a_string_that_names_another_object_or_a_part_is_not_a_read(self) -> None:
        source = (
            "import daemon_cycle as dc\n"
            "from daemon_cycle_parts import trial_ledger\n"
            'mock.patch.object(trial_ledger, "on_a_part")\n'
            'mock.patch("daemon_cycle_parts.trial_ledger.dotted_on_a_part")\n'
            'self.fail("in_a_message")\n'
            'log("[daemon-cycle] text.in_a_log_line")\n'
            'getattr(other, "on_another_object")\n'
            'getattr(dc, "by_getattr")\n'
            'mock.patch("daemon_cycle.pg_access.nested")\n'
        )
        self.assertEqual(_get_python_reads(source), {"by_getattr", "pg_access"})

    def test_a_file_that_never_binds_the_module_reads_nothing(self) -> None:
        self.assertEqual(_get_python_reads('other.name\nvalue = "name"\n'), set())

    def test_a_shell_reader_spells_the_module_name(self) -> None:
        self.assertEqual(
            _get_shell_reads('python3 -c "import daemon_cycle; daemon_cycle.run()"'), {"run"}
        )


if __name__ == "__main__":
    unittest.main()
