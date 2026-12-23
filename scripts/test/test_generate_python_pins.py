"""The hashed requirement files of the runtime pins (lib/python-pins) and their generator.

The generator reads PyPI; here its one network call is replaced, so the rows run offline. The
last rows read the committed files and bind them to requirements.txt and to the generator's
table of needed packages, without asking PyPI for anything.
"""

from __future__ import annotations

import importlib.util
import re
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
_SPEC = importlib.util.spec_from_file_location(
    "generate_python_pins", REPO_ROOT / "scripts" / "generate-python-pins.py"
)
gen = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(gen)

DIGEST_A = "a" * 64
DIGEST_B = "b" * 64
DIGEST_C = "c" * 64


def _release(name, digests, requires=None):
    return {
        "info": {"name": name, "requires_dist": requires},
        "urls": [{"digests": {"sha256": digest}} for digest in digests],
    }


@pytest.fixture
def pypi(monkeypatch):
    """Serve releases from a dict keyed by (name, version); an unknown one is a test error."""
    served = {}

    def fetch(name, version):
        return served[(name, version)]

    monkeypatch.setattr(gen, "fetch_release", fetch)
    return served


@pytest.fixture
def tree(monkeypatch, tmp_path):
    """Point the generator at a requirements.txt and a pins directory of the test's own."""
    declaration = tmp_path / "requirements.txt"
    pins_dir = tmp_path / "lib" / "python-pins"
    monkeypatch.setattr(gen, "DECLARATION", declaration)
    monkeypatch.setattr(gen, "PINS_DIR", pins_dir)
    return declaration, pins_dir


def test_file_names_the_pin_first_with_every_hash_once_and_sorted(pypi, monkeypatch):
    monkeypatch.setattr(gen, "NEEDS", {"solo": ()})
    pypi[("solo", "1.0")] = _release("solo", [DIGEST_B, DIGEST_A, DIGEST_B])
    text = gen.get_file_text("solo", "1.0")
    assert text == (
        gen._HEADER
        + "solo==1.0 \\\n"
        + f"    --hash=sha256:{DIGEST_A} \\\n"
        + f"    --hash=sha256:{DIGEST_B}\n"
    )


def test_needed_package_follows_the_pin_with_its_marker_and_its_own_hashes(pypi, monkeypatch):
    need = 'helper==2.0 ; python_version < "3.13"'
    monkeypatch.setattr(gen, "NEEDS", {"main": (need,)})
    pypi[("main", "1.0")] = _release("main", [DIGEST_A], ['helper>=1.5; python_version < "3.13"'])
    pypi[("helper", "2.0")] = _release("helper", [DIGEST_C])
    text = gen.get_file_text("main", "1.0")
    assert text.endswith(f"{need} \\\n    --hash=sha256:{DIGEST_C}\n")
    assert text.index("main==1.0") < text.index("helper==2.0")


def test_dependency_the_table_lacks_stops_the_run(pypi, monkeypatch):
    monkeypatch.setattr(gen, "NEEDS", {"main": ()})
    pypi[("main", "1.0")] = _release("main", [DIGEST_A], ["surprise>=1"])
    with pytest.raises(SystemExit) as stop:
        gen.get_file_text("main", "1.0")
    assert "surprise" in str(stop.value)


def test_extras_and_windows_only_dependencies_need_no_entry(pypi, monkeypatch):
    monkeypatch.setattr(gen, "NEEDS", {"main": ()})
    pypi[("main", "1.0")] = _release(
        "main",
        [DIGEST_A],
        ['speedup==1.0; extra == "c"', 'tzdata; sys_platform == "win32"'],
    )
    assert "speedup" not in gen.get_file_text("main", "1.0")


def test_pin_with_no_entry_in_the_table_stops_the_run(pypi, monkeypatch):
    monkeypatch.setattr(gen, "NEEDS", {})
    pypi[("main", "1.0")] = _release("main", [DIGEST_A])
    with pytest.raises(SystemExit):
        gen.get_file_text("main", "1.0")


@pytest.mark.parametrize("digests", [[], ["not-a-digest"], [DIGEST_A.upper()]])
def test_release_without_usable_hashes_stops_the_run(digests):
    with pytest.raises(SystemExit):
        gen.get_hash_lines(_release("main", digests))


def test_declaration_line_that_is_not_an_exact_pin_stops_the_run(tree):
    declaration, _ = tree
    declaration.write_text("# a comment\nmain>=1.0\n", encoding="utf-8")
    with pytest.raises(SystemExit):
        gen.read_pins()


def test_run_writes_one_file_per_pin_and_a_second_run_changes_nothing(tree, pypi, monkeypatch):
    declaration, pins_dir = tree
    declaration.write_text("# header\nmain==1.0\nother==3.1  # note\n", encoding="utf-8")
    monkeypatch.setattr(gen, "NEEDS", {"main": (), "other": ()})
    pypi[("main", "1.0")] = _release("main", [DIGEST_A])
    pypi[("other", "3.1")] = _release("other", [DIGEST_B])
    assert gen.main([]) == 0
    assert sorted(path.name for path in pins_dir.iterdir()) == ["main.txt", "other.txt"]
    before = {path.name: path.stat().st_mtime_ns for path in pins_dir.iterdir()}
    assert gen.main([]) == 0
    assert before == {path.name: path.stat().st_mtime_ns for path in pins_dir.iterdir()}
    assert gen.main(["--check"]) == 0


def test_check_reports_a_differing_file_and_writes_nothing(tree, pypi, monkeypatch):
    declaration, pins_dir = tree
    declaration.write_text("main==1.0\n", encoding="utf-8")
    monkeypatch.setattr(gen, "NEEDS", {"main": ()})
    pypi[("main", "1.0")] = _release("main", [DIGEST_A])
    assert gen.main([]) == 0
    pypi[("main", "1.0")] = _release("main", [DIGEST_B])
    stale = (pins_dir / "main.txt").read_text(encoding="utf-8")
    assert gen.main(["--check"]) == 1
    assert (pins_dir / "main.txt").read_text(encoding="utf-8") == stale


def test_check_with_no_file_on_disk_fails_and_creates_nothing(tree, pypi, monkeypatch):
    declaration, pins_dir = tree
    declaration.write_text("main==1.0\n", encoding="utf-8")
    monkeypatch.setattr(gen, "NEEDS", {"main": ()})
    pypi[("main", "1.0")] = _release("main", [DIGEST_A])
    assert gen.main(["--check"]) == 1
    assert not pins_dir.exists()


def test_file_no_pin_names_fails_the_run(tree, pypi, monkeypatch):
    declaration, pins_dir = tree
    declaration.write_text("main==1.0\n", encoding="utf-8")
    monkeypatch.setattr(gen, "NEEDS", {"main": ()})
    pypi[("main", "1.0")] = _release("main", [DIGEST_A])
    pins_dir.mkdir(parents=True)
    (pins_dir / "dropped.txt").write_text("dropped==0.1\n", encoding="utf-8")
    assert gen.main([]) == 1
    assert (pins_dir / "dropped.txt").exists(), "the run reports the file, it does not delete it"


def test_unknown_argument_is_a_usage_error():
    assert gen.main(["--offline"]) == 2


# --- the committed files -------------------------------------------------------------------------

_REQUIREMENT = re.compile(
    r"(?P<name>[A-Za-z0-9][A-Za-z0-9._-]*)==(?P<version>[A-Za-z0-9.+!-]+)(?P<marker> ; [^\\]+)?"
)
_HASH = re.compile(r"--hash=sha256:[0-9a-f]{64}")


def _requirements(path: Path) -> list[tuple[str, list[str]]]:
    """(requirement line, its option words) for every requirement of one committed file."""
    logical = path.read_text(encoding="utf-8").replace("\\\n", " ")
    found = []
    for line in logical.splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        head, *options = re.split(r"\s+(?=--)", line.strip())
        found.append((head.strip(), [option.strip() for option in options]))
    return found


def _committed_files() -> list[Path]:
    return sorted((REPO_ROOT / "lib" / "python-pins").glob("*.txt"))


def test_committed_files_are_one_per_pin_of_the_declaration():
    pins = gen.read_pins()
    assert pins, "requirements.txt holds no pin"
    assert sorted(path.name for path in _committed_files()) == sorted(f"{name}.txt" for name, _ in pins)
    assert set(gen.NEEDS) == {name for name, _ in pins}


def test_committed_files_hold_the_pin_then_exactly_the_needed_packages():
    for name, version in gen.read_pins():
        lines = [head for head, _ in _requirements(REPO_ROOT / "lib" / "python-pins" / f"{name}.txt")]
        assert lines == [f"{name}=={version}", *gen.NEEDS[name]], name


def test_every_committed_requirement_is_an_exact_pin_with_only_sha256_hashes():
    for path in _committed_files():
        requirements = _requirements(path)
        assert requirements, path.name
        for head, options in requirements:
            assert _REQUIREMENT.fullmatch(head), f"{path.name}: {head!r}"
            assert options, f"{path.name}: {head!r} has no hash"
            assert all(_HASH.fullmatch(option) for option in options), f"{path.name}: {head!r}"
            assert len(set(options)) == len(options), f"{path.name}: {head!r} repeats a hash"


def test_committed_files_carry_no_option_line_of_their_own():
    # an index, a link source or a trusted-host line in one of these files would move the install
    # to another source; a requirement is all a file may hold
    for path in _committed_files():
        for line in path.read_text(encoding="utf-8").splitlines():
            assert not line.lstrip().startswith("-") or line.startswith("    --hash=sha256:"), (
                f"{path.name}: {line!r}"
            )
