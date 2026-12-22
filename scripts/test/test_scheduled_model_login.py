"""Every scheduled script that reaches a model call loads the headless login.

A scheduled job runs in a session that cannot refresh the stored desktop login, so a `claude -p`
call it reaches logs in only with the headless token (scripts/lib/claude-auth-env.sh). A new entry
point that forgets to load it fails every call it makes, and nothing else goes red. This suite
decides the question by rule, over what ships:

* the scheduled scripts are the shell and Python files the rendered launchd plists and systemd
  units name under the install root (the real renderers, on a fixture config);
* a script reaches a model call when it, or a file it starts, sources or imports (followed
  transitively through the shipped tree), holds one: a Python argv list that begins with a claude
  binary name and carries the print-mode flag, or a shell command line that runs a claude binary
  variable with that flag. Following every file a script names over-counts on purpose: a wrong
  "reaches" asks for a login that is not needed, a wrong "does not reach" hides a missing one;
* such a script loads the login when it reads the helper file and calls one of the helper's
  loaders. With the loader that exports nothing it must also pass the token on with the helper's
  run wrapper, and wrap every model call it makes itself.

scripts/test/scheduled-model-login.bats runs this file in the bats job as well, because a change
to a shell script alone does not start the Python job.

Runs under either runner:
    python3 -m pytest scripts/test/test_scheduled_model_login.py -v
    python3 -m unittest scripts.test.test_scheduled_model_login -v
"""

from __future__ import annotations

import ast
import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_HELPER = "scripts/lib/claude-auth-env.sh"
_RENDERERS = ("scripts/render-launchd-plists.sh", "scripts/render-systemd-units.sh")
_FIXTURE_HOME = "/home/fixture-user"
_RENDER_TIMEOUT_S = 60

_FILE_REF = re.compile(r"[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*\.(?:sh|py)\b")
_PRINT_MODE_FLAG = "-p"
# A claude binary variable, or the bare command at the start of a line, then the print-mode flag.
_SHELL_MODEL_CALL = re.compile(
    r"(?i)(?:\"?\$\{?\w*claude\w*\}?\"?|^\s*claude)\s+-p(?:\s|$)", re.MULTILINE
)
_RUN_WRAPPER = "claude_auth_run"
_LOADER = re.compile(r"(?m)^(claude_auth_load_\w+)\(\) \{$(.*?)^\}$", re.DOTALL)


def _read_code_lines(path: Path) -> list[str]:
    """The file's lines without whole-line comments."""
    text = path.read_text(encoding="utf-8", errors="replace")
    return [line for line in text.splitlines() if not line.lstrip().startswith("#")]


def _is_test_path(rel: str) -> bool:
    return "test" in Path(rel).parts[:-1]


class ShippedTree:
    """The files an install carries (manifest.json), minus its test folders."""

    def __init__(self, root: Path, files: list[str]) -> None:
        self.root = root
        self.files = {rel for rel in files if not _is_test_path(rel)}
        self._script_dirs = sorted(
            {str(Path(rel).parent) for rel in self.files if rel.endswith((".sh", ".py"))}
        )

    def _resolve(self, ref: str, referrer: str) -> set[str]:
        """Shipped files a path written in ``referrer`` can name: the longest suffix of it that
        exists beside the referrer or at the root; a bare module name is looked up in every folder
        that holds scripts."""
        parts = ref.split("/")
        here = str(Path(referrer).parent)
        for start in range(len(parts)):
            suffix = "/".join(parts[start:])
            bases = [here, "."] if "/" in suffix else [here, ".", *self._script_dirs]
            found = {
                os.path.normpath(os.path.join(base, suffix))
                for base in bases
                if os.path.normpath(os.path.join(base, suffix)) in self.files
            }
            if found:
                return found
        return set()

    def _read_python_refs(self, path: Path) -> list[str]:
        refs: list[str] = []
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Import):
                refs += [alias.name.replace(".", "/") + ".py" for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and node.module:
                module = node.module.replace(".", "/")
                refs.append(module + ".py")
                refs += [f"{module}/{alias.name}.py" for alias in node.names]
            elif (
                isinstance(node, ast.Constant)
                and isinstance(node.value, str)
                and _FILE_REF.fullmatch(node.value)
            ):
                refs.append(node.value)
        return refs

    def get_references(self, rel: str) -> set[str]:
        """Shipped scripts ``rel`` starts, sources or imports."""
        path = self.root / rel
        if rel.endswith(".py"):
            refs = self._read_python_refs(path)
        else:
            refs = _FILE_REF.findall("\n".join(_read_code_lines(path)))
        found: set[str] = set()
        for ref in refs:
            found |= self._resolve(ref, rel)
        return found - {rel}

    def get_reachable(self, entry: str) -> set[str]:
        seen, todo = {entry}, [entry]
        while todo:
            for ref in self.get_references(todo.pop()):
                if ref not in seen:
                    seen.add(ref)
                    todo.append(ref)
        return seen

    def makes_model_call(self, rel: str) -> bool:
        path = self.root / rel
        if not rel.endswith(".py"):
            return bool(_SHELL_MODEL_CALL.search("\n".join(_read_code_lines(path))))
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if not isinstance(node, (ast.List, ast.Tuple)) or not node.elts:
                continue
            flags = [e.value for e in node.elts if isinstance(e, ast.Constant)]
            if _PRINT_MODE_FLAG in flags and "claude" in ast.unparse(node.elts[0]).lower():
                return True
        return False

    def get_model_callers(self, entry: str) -> list[str]:
        return sorted(rel for rel in self.get_reachable(entry) if self.makes_model_call(rel))

    def _read_loaders(self) -> dict[str, bool]:
        """The helper's loader functions → whether the loader exports the token."""
        helper = (self.root / _HELPER).read_text(encoding="utf-8")
        return {
            name: bool(re.search(r"(?m)^\s*export\b", body))
            for name, body in _LOADER.findall(helper)
        }

    def describe_login_gap(self, entry: str) -> str:
        """Why ``entry`` does not load the login; empty when it does."""
        lines = _read_code_lines(self.root / entry)
        if _HELPER not in self.get_references(entry):
            return f"does not read {_HELPER}"
        called = [
            name
            for name in self._read_loaders()
            if any(re.match(rf"\s*{name}\b(?!\s*\()", line) for line in lines)
        ]
        if not called:
            return "calls none of the helper's loaders"
        if any(self._read_loaders()[name] for name in called):
            return ""
        wrapped = [line for line in lines if re.search(rf"\b{_RUN_WRAPPER}\s+\S", line)]
        if not wrapped:
            return f"holds the token unexported and never passes it on with {_RUN_WRAPPER}"
        bare = [
            line.strip()
            for line in lines
            if _SHELL_MODEL_CALL.search(line) and _RUN_WRAPPER not in line
        ]
        if bare:
            return f"makes a model call outside {_RUN_WRAPPER}: {bare[0]}"
        return ""

    def find_login_gaps(self, entries: list[str]) -> dict[str, str]:
        gaps = {}
        for entry in entries:
            if self.get_model_callers(entry):
                gap = self.describe_login_gap(entry)
                if gap:
                    gaps[entry] = gap
        return gaps


def _load_shipped_tree() -> ShippedTree:
    manifest = json.loads((_REPO_ROOT / "manifest.json").read_text(encoding="utf-8"))
    return ShippedTree(_REPO_ROOT, manifest["files"])


def _render_scheduled_scripts() -> list[str]:
    """Shell and Python files the rendered plists and units name under the install root."""
    install_root = f"{_FIXTURE_HOME}/.glass-atrium/"
    config = (_REPO_ROOT / "config.toml.example").read_text(encoding="utf-8")
    config = config.replace("${HOME}", _FIXTURE_HOME)
    config = re.sub(r"(?m)^timezone = .*$", 'timezone = "Etc/UTC"', config)
    named: set[str] = set()
    with tempfile.TemporaryDirectory() as tmp:
        config_path = Path(tmp) / "config.toml"
        config_path.write_text(config, encoding="utf-8")
        env = {
            **{k: v for k, v in os.environ.items() if k != "GA_ROOT"},
            "GA_CONFIG_TOML": str(config_path),
            "GA_PLIST_OUT": str(Path(tmp) / "launchd"),
            "GA_SYSTEMD_OUT": str(Path(tmp) / "systemd"),
        }
        for renderer in _RENDERERS:
            result = subprocess.run(
                ["bash", str(_REPO_ROOT / renderer)],
                env=env,
                capture_output=True,
                text=True,
                timeout=_RENDER_TIMEOUT_S,
                check=False,
            )
            if result.returncode != 0:
                raise AssertionError(f"{renderer} exited {result.returncode}: {result.stderr}")
        for out_dir in ("launchd", "systemd"):
            for unit in sorted((Path(tmp) / out_dir).iterdir()):
                text = unit.read_text(encoding="utf-8")
                named |= set(
                    re.findall(re.escape(install_root) + r"([A-Za-z0-9_./-]+\.(?:sh|py))\b", text)
                )
    return sorted(named)


class ScheduledScriptsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tree = _load_shipped_tree()
        cls.scheduled = _render_scheduled_scripts()

    def test_the_rendered_units_name_shipped_scripts(self) -> None:
        self.assertTrue(self.scheduled, "the rendered units name no script")
        self.assertEqual([rel for rel in self.scheduled if rel not in self.tree.files], [])

    def test_some_scheduled_script_reaches_a_model_call(self) -> None:
        """Without one, the check below would pass by finding nothing to check."""
        reaching = [rel for rel in self.scheduled if self.tree.get_model_callers(rel)]
        self.assertTrue(reaching, f"no model call found from {self.scheduled}")

    def test_every_scheduled_script_that_reaches_a_model_call_loads_the_login(self) -> None:
        gaps = self.tree.find_login_gaps(self.scheduled)
        self.assertEqual(
            gaps,
            {},
            "\n".join(
                f"{entry} reaches a model call ({', '.join(self.tree.get_model_callers(entry))}) "
                f"but {gap}"
                for entry, gap in gaps.items()
            ),
        )


class RuleTest(unittest.TestCase):
    """The rule on a small made-up tree: each way a script can reach a call or miss the login."""

    _STAGE = 'import subprocess\n\ndef run(claude_bin):\n    subprocess.run([claude_bin, "-p", "x"])\n'
    _LOAD = '. "${DIR}/lib/claude-auth-env.sh"\nclaude_auth_load_token\n'

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self._write(_HELPER, (_REPO_ROOT / _HELPER).read_text(encoding="utf-8"))
        self._write("scripts/stage.py", self._STAGE)
        self._write("scripts/stage.sh", '"${PYTHON}" "${DIR}/stage.py"\n')
        self._write("scripts/tidy.py", 'import subprocess\nsubprocess.run(["mkdir", "-p", "x"])\n')

    def _write(self, rel: str, text: str) -> None:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def _find_gaps(self, entry_text: str) -> dict[str, str]:
        self._write("scripts/job.sh", entry_text)
        files = [str(p.relative_to(self.root)) for p in self.root.rglob("*") if p.is_file()]
        return ShippedTree(self.root, files).find_login_gaps(["scripts/job.sh"])

    def test_a_script_that_reaches_a_call_through_a_stage_and_loads_nothing_is_a_gap(self) -> None:
        gaps = self._find_gaps('"${DIR}/stage.sh"\n')
        self.assertEqual(gaps, {"scripts/job.sh": f"does not read {_HELPER}"})

    def test_reading_the_helper_without_calling_a_loader_is_a_gap(self) -> None:
        gaps = self._find_gaps('. "${DIR}/lib/claude-auth-env.sh"\n"${DIR}/stage.sh"\n')
        self.assertEqual(gaps, {"scripts/job.sh": "calls none of the helper's loaders"})

    def test_holding_the_token_without_passing_it_on_is_a_gap(self) -> None:
        gaps = self._find_gaps(self._LOAD + '"${DIR}/stage.sh"\n')
        self.assertIn("never passes it on", gaps["scripts/job.sh"])

    def test_a_model_call_of_its_own_outside_the_wrapper_is_a_gap(self) -> None:
        gaps = self._find_gaps(
            self._LOAD + 'claude_auth_run "${DIR}/stage.sh"\n"${CLAUDE_BIN}" -p "x"\n'
        )
        self.assertIn("outside claude_auth_run", gaps["scripts/job.sh"])

    def test_loading_and_wrapping_is_no_gap(self) -> None:
        text = self._LOAD + 'claude_auth_run "${DIR}/stage.sh"\nclaude_auth_run "$CLAUDE" -p "x"\n'
        self.assertEqual(self._find_gaps(text), {})

    def test_the_exporting_loader_needs_no_wrapper(self) -> None:
        text = '. "${DIR}/lib/claude-auth-env.sh"\nclaude_auth_load_env\n"${DIR}/stage.sh"\n'
        self.assertEqual(self._find_gaps(text), {})

    def test_a_script_that_reaches_no_model_call_needs_no_login(self) -> None:
        # a comment that names the stage and a non-claude -p argv are not a model call
        self.assertEqual(self._find_gaps('# see stage.sh\n"${PYTHON}" "${DIR}/tidy.py"\n'), {})


if __name__ == "__main__":
    unittest.main()
