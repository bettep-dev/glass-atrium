"""``pg_access.__all__`` names exactly what the two guarded PG imports bind, on either leg.

``_pg_seal.get_seam_owner`` routes a by-name patch by that list: a name the guarded imports
bind but the list misses is patched on ``daemon_cycle``, where nothing reads it, and the
binding the code reads stays live. The list is written by hand, so this module reads the
bound names from the source of ``pg_access.py`` and compares.
"""

from __future__ import annotations

import ast
import sys
import unittest
from pathlib import Path

_AUTOAGENT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_AUTOAGENT_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import daemon_cycle as dc  # noqa: E402
from _pg_seal import get_seam_owner  # noqa: E402


def _get_bound_names(block: list[ast.stmt]) -> set[str]:
    """The module-level names the statements of ``block`` bind (a ``with`` body counts)."""
    names: set[str] = set()
    for stmt in block:
        if isinstance(stmt, ast.With):
            names |= _get_bound_names(stmt.body)
        elif isinstance(stmt, (ast.Import, ast.ImportFrom)):
            names |= {alias.asname or alias.name for alias in stmt.names}
        elif isinstance(stmt, (ast.FunctionDef, ast.ClassDef)):
            names.add(stmt.name)
        elif isinstance(stmt, ast.Assign):
            names |= {target.id for target in stmt.targets if isinstance(target, ast.Name)}
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            names.add(stmt.target.id)
    return names


def get_guarded_names(source: str) -> set[str]:
    """Every name a top-level ``try`` of ``source`` binds, in its body or in a handler."""
    names: set[str] = set()
    for node in ast.parse(source).body:
        if isinstance(node, ast.Try):
            names |= _get_bound_names(node.body)
            for handler in node.handlers:
                names |= _get_bound_names(handler.body)
    return names


class AllNamesTest(unittest.TestCase):
    def test_the_list_is_what_the_guarded_imports_bind(self) -> None:
        source = Path(dc.pg_access.__file__).read_text(encoding="utf-8")

        listed = dc.pg_access.__all__

        self.assertEqual(sorted(set(listed)), sorted(listed), "a name is listed twice")
        self.assertEqual(set(listed), get_guarded_names(source))

    def test_a_listed_name_is_patched_on_pg_access_and_any_other_on_daemon_cycle(self) -> None:
        for name in dc.pg_access.__all__:
            with self.subTest(name):
                self.assertIs(get_seam_owner(name), dc.pg_access)
        self.assertIs(get_seam_owner("run_cycle"), dc)


class ScanTest(unittest.TestCase):
    def test_a_guarded_block_binds_its_imports_flags_fallbacks_and_exception_slot(self) -> None:
        source = (
            "import io\n"
            "_EXC: Exception | None = None\n"
            "try:\n"
            "    with open(io.devnull):\n"
            "        from helper import read as _pg_read, CONSTANT\n"
            "    HAS_HELPER = True\n"
            "except Exception as exc:\n"
            "    HAS_HELPER = False\n"
            "    _EXC = exc\n"
            "    CONSTANT = 'fallback'\n"
            "    class Result:\n"
            "        field = 1\n"
            "    def _pg_fallback():\n"
            "        local = 1\n"
            "        return local\n"
        )

        self.assertEqual(
            get_guarded_names(source),
            {"_pg_read", "CONSTANT", "HAS_HELPER", "_EXC", "Result", "_pg_fallback"},
        )


if __name__ == "__main__":
    unittest.main()
