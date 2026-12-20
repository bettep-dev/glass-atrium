"""One grammar, three readers: every reader of a config.toml scalar gives the same answer.

``scripts/lib/atrium-config.sh`` → ``atrium_toml_get`` (awk) is the grammar. Two Python readers
port it line for line and stay separate files on purpose:

- ``hooks/lib/inject_chunk.py`` → ``read_toml_value`` runs isolated on every agent spawn and takes
  nothing from another file;
- ``autoagent/daemon_cycle_parts/aa_contract.py`` → ``_read_toml_value`` is the daemon's, and that
  part takes nothing from hooks/.

What keeps three copies of a grammar honest is this table: each config text is read through all
three, and a row fails when any two disagree or when the answer is not the expected one.
No database, no install.

Run with either runner:
    uv run --with pytest pytest autoagent/test/test_toml_reader_parity.py -v
    python3 -m unittest autoagent.test.test_toml_reader_parity -v
"""

from __future__ import annotations

import importlib.util
import itertools
import random
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent

for _anchor in (_REPO_ROOT / "hooks", _REPO_ROOT / "autoagent", _REPO_ROOT / "autoagent" / "lib"):
    if str(_anchor) not in sys.path:
        sys.path.insert(0, str(_anchor))

import daemon_cycle as dc  # noqa: E402,F401 — autoagent dir pinned above; pins the parts' import path
from daemon_cycle_parts import aa_contract  # noqa: E402

_SHELL_LIB = _REPO_ROOT / "scripts" / "lib" / "atrium-config.sh"
_CHUNKER = _REPO_ROOT / "hooks" / "lib" / "inject_chunk.py"


def _load_chunker():
    spec = importlib.util.spec_from_file_location("inject_chunk_under_test", _CHUNKER)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_chunker = _load_chunker()

# (config text, table, key, expected value — None when the key is not found)
_ROWS: tuple[tuple[str, str, str, str | None], ...] = (
    ('[paths]\nroot = "/opt/ga"\n', "[paths]", "root", "/opt/ga"),
    ("[paths]\nroot = /opt/ga\n", "[paths]", "root", "/opt/ga"),
    ('[paths]\nroot="/opt/ga"\n', "[paths]", "root", "/opt/ga"),
    ('[paths]\n\troot\t=\t"/opt/ga"\t\n', "[paths]", "root", "/opt/ga"),
    ('[paths]\nroot = "/opt/ga"   # where it lives\n', "[paths]", "root", "/opt/ga"),
    ("[paths]\nroot = /opt/ga # where it lives\n", "[paths]", "root", "/opt/ga"),
    ('[paths]\nroot = "/Users/me/My Files/ga"\n', "[paths]", "root", "/Users/me/My Files/ga"),
    ('[paths]\nroot = "/opt/한글/ga"\n', "[paths]", "root", "/opt/한글/ga"),
    ('[paths]\nroot = ""\n', "[paths]", "root", ""),
    ("[paths]\nroot =\n", "[paths]", "root", ""),
    ("[paths]\nroot = # nothing set\n", "[paths]", "root", ""),
    # a `#` ends the value wherever it stands, inside quotes too: the grammar has no string state
    ('[paths]\nroot = "/opt/a#b"\n', "[paths]", "root", "/opt/a"),
    # only the first key line of the wanted table counts
    ('[paths]\nroot = "/first"\nroot = "/second"\n', "[paths]", "root", "/first"),
    # the same key in another table is not the wanted one, before or after it
    ('[other]\nroot = "/other"\n[paths]\nroot = "/opt/ga"\n', "[paths]", "root", "/opt/ga"),
    ('[paths]\nlog = "/var/log"\n[other]\nroot = "/other"\n', "[paths]", "root", None),
    # a table header is compared with its blanks removed, and may carry a comment of its own
    ('[ paths ]\nroot = "/opt/ga"\n', "[paths]", "root", "/opt/ga"),
    ('  [paths]\nroot = "/opt/ga"\n', "[paths]", "root", "/opt/ga"),
    ('[paths] # the tree\nroot = "/opt/ga"\n', "[paths]", "root", None),
    # a key is matched whole: a longer or a commented-out key is another line
    ('[paths]\nrootx = "/no"\nroot = "/opt/ga"\n', "[paths]", "root", "/opt/ga"),
    ('[paths]\nxroot = "/no"\n', "[paths]", "root", None),
    ('[paths]\n# root = "/no"\n', "[paths]", "root", None),
    ('[paths]\nroot.sub = "/no"\n', "[paths]", "root", None),
    # a key before any table, or no such table, or an empty file
    ('root = "/top"\n[paths]\nlog = "x"\n', "[paths]", "root", None),
    ('[ports]\nmonitor = 16145\n', "[paths]", "root", None),
    ("", "[paths]", "root", None),
    # other tables and keys, a number, an equals sign and a quote inside the value
    ("[ports]\nmonitor = 16145\n", "[ports]", "monitor", "16145"),
    ('[scope_rules]\nmode = "reference"\n', "[scope_rules]", "mode", "reference"),
    ('[a]\nk = "x=y"\n', "[a]", "k", "x=y"),
    ('[a]\nk = "say "hi" twice"\n', "[a]", "k", 'say "hi" twice'),
    ('[a]\nk = "unterminated\n', "[a]", "k", "unterminated"),
    # CRLF line ends and a last line with no newline
    ('[paths]\r\nroot = "/opt/ga"\r\n', "[paths]", "root", "/opt/ga"),
    ('[paths]\nroot = "/opt/ga"', "[paths]", "root", "/opt/ga"),
    # a key with a regex character in it is matched as text
    ('[a]\nk.v = "dot"\nkxv = "no"\n', "[a]", "kxv", "no"),
)


class TomlReaderParityTest(unittest.TestCase):
    def setUp(self) -> None:
        self._dir = Path(tempfile.mkdtemp(prefix="toml-parity."))
        self.addCleanup(shutil.rmtree, self._dir, ignore_errors=True)
        self._config = self._dir / "config.toml"

    def _read_shell(self, table: str, key: str) -> str | None:
        """atrium_toml_get's answer: None when it prints nothing at all (key not found), "" when
        it prints an empty line (the key is there with no value)."""
        done = subprocess.run(
            ["bash", "-c", 'source "$1"; atrium_toml_get "$2" "$3"', "_", str(_SHELL_LIB), table, key],
            env={"PATH": "/usr/bin:/bin:/usr/local/bin", "ATRIUM_CONFIG_TOML": str(self._config)},
            capture_output=True,
            text=True,
            check=True,
        )
        if done.stdout == "":
            return None
        return done.stdout.rstrip("\n")

    def _read_all(self, text: str, table: str, key: str) -> dict[str, str | None]:
        self._config.write_bytes(text.encode("utf-8"))
        return {
            "shell": self._read_shell(table, key),
            "chunker": _chunker.read_toml_value(str(self._config), table, key),
            "daemon": aa_contract._read_toml_value(self._config, table, key),
        }

    def test_every_row_reads_the_same_through_all_three(self) -> None:
        for text, table, key, expected in _ROWS:
            with self.subTest(text=text, table=table, key=key):
                answers = self._read_all(text, table, key)
                self.assertEqual(answers["shell"], expected)
                self.assertEqual(answers["chunker"], expected)
                self.assertEqual(answers["daemon"], expected)

    def test_generated_configs_read_the_same_through_all_three(self) -> None:
        """Configs put together from the pieces a hand-edited file holds, in a fixed order."""
        rng = random.Random(20261220)
        pieces = (
            "[paths]",
            " [ paths ] ",
            "[other]",
            "[paths] # x",
            'root = "/a"',
            "root=/b",
            'root = "/c" # y',
            "  root   =   /d   ",
            "# root = /e",
            "rootx = /f",
            'log = "/g"',
            "",
            'root = "/h#i"',
            "root =",
        )
        for _ in range(300):
            text = "\n".join(rng.choice(pieces) for _ in range(rng.randint(1, 7))) + "\n"
            with self.subTest(text=text):
                answers = self._read_all(text, "[paths]", "root")
                self.assertEqual(answers["chunker"], answers["daemon"])
                self.assertEqual(answers["shell"], answers["daemon"])

    def test_an_absent_file_reads_as_no_value_everywhere(self) -> None:
        missing = self._dir / "no-such-config.toml"
        self.assertIsNone(_chunker.read_toml_value(str(missing), "[paths]", "root"))
        self.assertIsNone(aa_contract._read_toml_value(missing, "[paths]", "root"))
        self._config = missing
        self.assertIsNone(self._read_shell("[paths]", "root"))

    def test_the_install_root_reader_is_the_shared_grammar(self) -> None:
        for text, expected in itertools.chain(
            (('[paths]\nroot = "/opt/ga" # tree\n', "/opt/ga"),),
            (("[paths]\nroot = /opt/ga\n", "/opt/ga"),),
            (("[other]\nroot = /no\n", None),),
        ):
            with self.subTest(text=text):
                self._config.write_text(text, encoding="utf-8")
                self.assertEqual(aa_contract._get_config_root(self._config), expected)


if __name__ == "__main__":
    sys.exit(unittest.main())
