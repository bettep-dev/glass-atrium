"""daemon_cycle re-exports — every `X as X` import from daemon_cycle_parts is read by someone.

daemon_cycle.py re-binds a part's name as `X as X` only so that code outside the module can
read it as `daemon_cycle.X`. A re-export nothing reads is dead: it says a name is part of the
module's surface when no caller uses it there.

Protected invariant: each `X as X` import from `daemon_cycle_parts.*` in daemon_cycle.py has a
reader outside daemon_cycle.py — a Python file that binds the module (`import daemon_cycle as
dc`) and reads `dc.X`, names "X" as a string (the `mock.patch.object(dc, "X")` and `getattr`
forms), or imports it (`from daemon_cycle import X`); or a shell file that spells
`daemon_cycle.X`.

No database, no network: the tracked source files are read as text.

Run: python3 -m unittest autoagent.test.test_daemon_cycle_reexports -v
"""

from __future__ import annotations

import ast
import re
import subprocess
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_MODULE = "daemon_cycle"
_MODULE_PATH = _REPO_ROOT / "autoagent" / "daemon_cycle.py"
_PARTS_PACKAGE = "daemon_cycle_parts"
_SHELL_SUFFIXES = (".sh", ".bash", ".bats")


def _get_reexports(source: str) -> dict[str, int]:
    """name -> line of every `X as X` import from the parts package."""
    names: dict[str, int] = {}
    for node in ast.parse(source).body:
        if not isinstance(node, ast.ImportFrom) or node.level:
            continue
        if (node.module or "").split(".")[0] != _PARTS_PACKAGE:
            continue
        for alias in node.names:
            if alias.asname == alias.name:
                names[alias.name] = node.lineno
    return names


def _get_python_reads(source: str) -> set[str]:
    """Names a Python file reads off the module: attributes, `from` imports, string names."""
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
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            reads.add(node.value.rsplit(".", 1)[-1])
    return reads


def _get_shell_reads(source: str) -> set[str]:
    return set(re.findall(rf"\b{_MODULE}\.([A-Za-z_][A-Za-z0-9_]*)", source))


def _get_reads(root: Path, paths: list[str]) -> set[str]:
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


def _get_tracked_paths() -> list[str]:
    proc = subprocess.run(  # nosec — list form, no shell
        ["git", "-C", str(_REPO_ROOT), "ls-files", "-z"],
        capture_output=True,
        text=True,
        check=True,
        timeout=60,
    )
    return [rel for rel in proc.stdout.split("\0") if rel]


class ReexportReaderTest(unittest.TestCase):
    def test_every_parts_reexport_has_a_reader_outside_the_module(self) -> None:
        reexports = _get_reexports(_MODULE_PATH.read_text(encoding="utf-8"))
        self.assertTrue(reexports, "no `X as X` parts import found — the scan matched nothing")
        reads = _get_reads(_REPO_ROOT, _get_tracked_paths())
        unread = sorted(name for name in reexports if name not in reads)
        self.assertEqual(
            unread,
            [],
            "re-exported from daemon_cycle_parts but read by no file outside daemon_cycle.py; "
            "drop the `X as X` import, or the whole import when daemon_cycle.py does not use it",
        )


class ScanTest(unittest.TestCase):
    def test_only_same_name_parts_imports_count_as_reexports(self) -> None:
        source = (
            "from daemon_cycle_parts.a import (kept as kept, plain, renamed as other)\n"
            "from _outcome_signal import outside as outside\n"
        )
        self.assertEqual(_get_reexports(source), {"kept": 1})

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

    def test_a_file_that_never_binds_the_module_reads_nothing(self) -> None:
        self.assertEqual(_get_python_reads('other.name\nvalue = "name"\n'), set())

    def test_a_shell_reader_spells_the_module_name(self) -> None:
        self.assertEqual(
            _get_shell_reads('python3 -c "import daemon_cycle; daemon_cycle.run()"'), {"run"}
        )


if __name__ == "__main__":
    unittest.main()
