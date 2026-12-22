#!/usr/bin/env bats
# shellcheck disable=SC2154,SC2016  # bats injects BATS_TEST_DIRNAME and BATS_TEST_TMPDIR; the sample sources stay literal
# shipped-suite reference guard — the install runs the four suite roots in place from the
# manifest's members alone, so a shipped test that reads any other tracked path, or git's
# tracked-file list, passes in a repo checkout and fails in the install.
#
# Two rules over every shipped .bats/.bash/.sh/.py under the suite roots:
#   * a tracked path named from the repository root is a manifest member (a shipped file, or a
#     directory holding one) or a REPO_ONLY_PATHS entry. Untracked paths are runtime data or
#     sandbox output and are not judged.
#   * a test that reads a repo-only path or git's tracked-file list skips outside a checkout: the
#     test, its setup or a function it calls checks for a repo-only path or the checkout root.
#
# Hermetic: reads manifest.json, git's tracked set and the shipped test sources read-only.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"

# Tracked non-members a shipped test names on purpose; each reader skips where the path is absent.
REPO_ONLY_PATHS='install.sh
README.md
README.ko.md
README.ja.md
README.zh.md
SECURITY.md
CHANGELOG.md
requirements-dev.txt
scripts/publish-release.sh
ruff.toml
mypy.ini
.github/workflows/ci.yml
.github/workflows/release.yml
.github/actions/install-pinned-shellcheck/action.yml
.github/actions/install-playwright-chromium/action.yml
.github/actions/retry-apt-install/action.yml
.github/actions/setup-postgres-peer-auth/action.yml
autoagent/reviewer-catch-rate'

# A finding with no skip yet; the scan fails once it is gone, so the entry cannot outlive it.
KNOWN_FINDING=$'autoagent/test/test_daemon_cycle_reexports.py\tgit tracked-file list'

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 absent — the source scan has no runner"
}

# Leaves the manifest's members and git's tracked set in BATS_TEST_TMPDIR; skips outside a checkout.
read_repo_lists() {
  local top=""
  # GA's own toplevel, never BATS_TEST_DIRNAME's → an install's test roots are their own repos
  top="$(git -C "${GA}" rev-parse --show-toplevel 2>/dev/null || true)"
  [[ "${top}" -ef "${GA}" ]] \
    || skip "not a repo checkout root: ${GA} — membership is judged against git's tracked set"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  jq -r '.files[]' -- "${GA}/manifest.json" >"${BATS_TEST_TMPDIR}/members.txt"
  git -C "${GA}" ls-files >"${BATS_TEST_TMPDIR}/tracked.txt"
}

# get_unshipped_references ROOT — file<TAB>path<TAB>reason for each reference under ROOT that breaks
# one of the two rules, judged against BATS_TEST_TMPDIR's members.txt and tracked.txt.
# ponytail: a static read — a path held in an array, a helper sourced from another file and a skip
# placed after the read are not seen; running each suite from a members-only copy would see them.
get_unshipped_references() {
  cat >"${BATS_TEST_TMPDIR}/scan.py" <<'PY'
import itertools
import posixpath
import re
import sys
from pathlib import Path

SUITES = re.compile(r"(?:test|hooks/test|scripts/test|autoagent/test)/.*\.(?:bats|bash|sh|py)")
HERE = "${BATS_TEST_DIRNAME}"
TOKEN = re.compile(r"\$\{\w+\}(?:/|[\w.@-]|\$\{\w+\})*")
LISTING = re.compile(
    r'(?:git -C "?(\$\{\w+\})"? (?:-c \S+ )*|cd (?:-- )?"(\$\{\w+\})" && git )(?:ls-files|ls-tree|grep)\b'
    r'|ga_get_tracked_paths "(\$\{\w+\})"'
)
CHECKOUT = re.compile(r'git -C "?(\$\{\w+\})"? rev-parse --(?:show-toplevel|is-inside-work-tree)')
PRESENCE = re.compile(r'-[defrs] "(\$[^"]+)"|(\$\{\w+\}[\w./-]*)\)?\.(?:exists|is_file|is_dir)\(\)')
SKIP = re.compile(r'\bskip "|\bSkipTest\b|\bskip(?:Test|If|Unless)\b')
SETUPS = {"setup", "setup_file", "setUp", "setUpClass", "setUpModule"}


def get_lines(path):
    return Path(path).read_text(encoding="utf-8").splitlines()


def get_with_parents(paths):
    return {str(p) for path in paths for p in (Path(path), *Path(path).parents)} - {"."}


def get_shell_text(text):
    """Shell source, each lookup of the file's own directory written as HERE."""
    text = re.sub(r"\\\n\s*", " ", text)
    # a heredoc's column-0 lines open and close no block; a jq --arg value opens no file
    heredoc = r"(?ms)(?<!<)<<-?[\"']?(\w+)[\"']?[^\n]*\n.*?^\s*\1$"
    text = re.sub(heredoc, lambda m: m[0].replace("\n", "\n "), text)
    text = re.sub(r'--arg \w+ "[^"]*"', "", text)
    text = re.sub(r'\$\(dirname (?:-- )?"\$\{BASH_SOURCE\[0\]\}"\)', HERE, text)
    return re.sub(r'\$\(cd (?:-P )?(?:-- )?"([^"()]+)" && pwd(?: -P)?\)', r"\1", text)


def get_python_text(text):
    """Python source, its paths and git argument lists written in the shell spelling."""
    text = re.sub(
        r"Path\(__file__\)\.resolve\(\)(?:\.parents\[(\d)\]|((?:\.parent)+))",
        lambda m: HERE + "/.." * (int(m[1]) if m[1] else m[2].count(".parent") - 1),
        text,
    )
    text = re.sub(r"\bstr\((\w+|\$\{[^()]*)\)", r"\1", text)
    text = re.sub(r"(?m)^(\s*\w+)(?:: \w+)? = (\$\{BATS_TEST_DIRNAME\}[/.]*)", r"\1=\2", text)
    for name in set(re.findall(r"(?m)^\s*(\w+)=\$\{BATS_TEST_DIRNAME\}", text)):
        text = re.sub(rf"(?<![\w.{{\"']){name}(?![\w=\"'])", f"${{{name}}}", text)
    while (joined := re.sub(r'(\$\{\w+\}[\w./-]*) / "([^"]+)"', r"\1/\2", text)) != text:
        text = joined
    git_args = r'"git",\s*"-C",\s*(\$\{\w+\}),\s*"([\w-]+)"(?:,\s*"([\w-]+)")?'
    return re.sub(git_args, r"git -C \1 \2 \3", text)


def get_blocks(text, is_python):
    """(name, title, body) of each function and test; a function has no title."""
    if is_python:
        shape = r"(?m)^( *)(?:async )?def (\w+)\(.*\n(?:(?:\1[ )].*)?\n)*"
        found = [(m[2], m[0]) for m in re.finditer(shape, text)]
        return [(name, name if name.startswith("test") else "", body) for name, body in found]
    shape = r'(?ms)^(?:@test "(.*?)" \{$|([\w-]+)\(\) [({])([^\n]*[)}]$|.*?^[)}])'
    return [(m[2] or "", m[1] or "", m[3]) for m in re.finditer(shape, text)]


class Source:
    def __init__(self, file, text, unshipped):
        is_python = file.endswith(".py")
        text = re.sub(r"(?m)^\s*#.*$", "", text)
        self.text = get_python_text(text) if is_python else get_shell_text(text)
        self.blocks = get_blocks(self.text, is_python)
        self.unshipped = unshipped
        self.values = {"BATS_TEST_DIRNAME": {"@/" + posixpath.dirname(file)}}
        for name, value in re.findall(r'(\w+)="?(\$\{\w+\}[^"\s;]*)', self.text):
            self.values.setdefault(name, set()).add(value)
        for name, words in re.findall(r"\bfor (\w+) in ([^;\n]+)", self.text):
            self.values.setdefault(name, set()).update(words.replace('"', "").split())
        self.values.setdefault("GA", {"@"})  # a helper takes it from the suite that sources it

    def get_strings(self, token, depth=4):
        """Every string a token can expand to; "@" stands for the repository root."""
        choices = [[part] for part in re.split(r"(\$\{\w+\})", token)]
        for choice in choices:
            if depth and choice[0].startswith("${"):
                values = self.values.get(choice[0][2:-1], ())
                choice[:] = [s for value in values for s in self.get_strings(value, depth - 1)]
        return {"".join(parts) for parts in itertools.product(*choices)}

    def get_paths(self, token):
        """Root-relative paths a token can name; "." is the root itself."""
        strings = self.get_strings(token)
        return {posixpath.normpath(s[1:].lstrip("/") or ".") for s in strings if s.startswith("@")}

    def get_reads(self, text):
        """The repo-only paths a text names."""
        return {p for token in TOKEN.findall(text) for p in self.get_paths(token)} & self.unshipped

    def is_listing(self, text):
        return any(self.get_paths("".join(roots)) for roots in LISTING.findall(text))

    def is_skipping(self, text):
        at_root = any("." in self.get_paths(root) for root in CHECKOUT.findall(text))
        tested = ["".join(pair) for pair in PRESENCE.findall(text)]
        has_check = at_root or any(p.endswith("/.git") or self.get_reads(p) for p in tested)
        return has_check and bool(SKIP.search(text))

    def get_tests(self):
        """(title, text) per test: its body, its setup and every function those name."""
        helpers = {name: body for name, title, body in self.blocks if not title}
        setup = "".join(body for name, body in helpers.items() if name in SETUPS)
        for _, title, body in self.blocks:
            if not title:
                continue
            text, called = setup + body, set()
            while new := (set(re.findall(r"[\w-]+", text)) & helpers.keys()) - called:
                called |= new
                text += "".join(helpers[name] for name in sorted(new))
            yield title, text


def get_findings(source, declared):
    for path in source.get_reads(source.text):
        if not any(path == d or path.startswith(d + "/") for d in declared):
            yield path, "neither shipped nor declared repo-only"
    for title, text in source.get_tests():
        reads = source.get_reads(text)
        if source.is_listing(text):
            reads.add("git tracked-file list")
        if not source.is_skipping(text):
            yield from ((read, f"read with no skip outside a checkout: {title}") for read in reads)


def main(root, members_file, tracked_file, declared):
    members = get_lines(members_file)
    # the release stages manifest.json beside the members it lists
    unshipped = get_with_parents(get_lines(tracked_file)) - get_with_parents(members) - {"manifest.json"}
    resolved = 0
    for file in filter(SUITES.fullmatch, members):
        source = Source(file, (Path(root) / file).read_text(encoding="utf-8"), unshipped)
        resolved += sum(len(source.get_paths(token)) for token in TOKEN.findall(source.text))
        for finding in get_findings(source, declared.split("\n")):
            print(file, *finding, sep="\t")
    if not resolved:
        sys.exit("no root-anchored references read")


main(*sys.argv[1:])
PY
  python3 -I "${BATS_TEST_TMPDIR}/scan.py" "$1" "${BATS_TEST_TMPDIR}/members.txt" \
    "${BATS_TEST_TMPDIR}/tracked.txt" "${REPO_ONLY_PATHS}" >"${BATS_TEST_TMPDIR}/unshipped.txt" || return 1
  LC_ALL=C sort -u "${BATS_TEST_TMPDIR}/unshipped.txt"
}

@test "every shipped test reads shipped paths alone, or skips outside a checkout" {
  local findings offenders
  read_repo_lists
  findings="$(get_unshipped_references "${GA}")"
  offenders="$(grep -vF -- "${KNOWN_FINDING}" <<<"${findings}" || true)"
  [[ -z "${offenders}" ]] || {
    printf 'shipped test reads what an install does not hold (ship it, or declare it repo-only and skip):\n%s\n' \
      "${offenders}"
    return 1
  }
  [[ "${findings}" == *"${KNOWN_FINDING}"* ]] || {
    printf 'KNOWN_FINDING is fixed, delete it and its two uses here: %s\n' "${KNOWN_FINDING}"
    return 1
  }
}

# scan_sample FILE TEXT — the findings for a tree whose one shipped file holds TEXT (printf %b) and
# whose guide.txt is tracked but not shipped.
scan_sample() {
  local tree="${BATS_TEST_TMPDIR}/tree"
  mkdir -p "${tree}/$(dirname -- "$1")"
  printf '%b' "$2" >"${tree}/$1"
  printf '%s\n' "$1" >"${BATS_TEST_TMPDIR}/members.txt"
  printf '%s\n' "$1" guide.txt >"${BATS_TEST_TMPDIR}/tracked.txt"
  get_unshipped_references "${tree}"
}

@test "the scan reports an unguarded read in every shape a suite writes it, and accepts the guarded one" {
  local row name file want guard source reported
  local sh_root='ROOT_DIR="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"\n'
  local py_root='ROOT = Path(__file__).resolve().parent.parent.parent\n\nclass A(TestCase):\n    def test_a(self):\n'
  local if_guide='  [[ -f "${ROOT_DIR}/guide.txt" ]] || skip "guide.txt absent"\n'
  local if_root='  [[ "$(git -C "${ROOT_DIR}" rev-parse --show-toplevel)" -ef "${ROOT_DIR}" ]] || skip "no checkout"\n'
  local if_git='        if not (ROOT / ".git").exists():\n            raise SkipTest("no checkout")\n'
  local sh=scripts/test/a.bats py=autoagent/test/test_a.py list='git tracked-file list'
  # name ~ file ~ the read reported ~ the skip ~ source, SKIP marking where the skip goes
  local rows=(
    "a root under another name~${sh}~guide.txt~${if_guide}~${sh_root}"'@test "t" {\nSKIP  cat "${ROOT_DIR}/guide.txt"\n}\n'
    "a path from a loop variable~${sh}~guide.txt~${if_guide}~${sh_root}"'@test "t" {\nSKIP  for doc in a.txt guide.txt; do cat "${ROOT_DIR}/${doc}"; done\n}\n'
    "a listing of the root~${sh}~${list}~${if_root}~${sh_root}"'@test "t" {\nSKIP  git -C "${ROOT_DIR}" ls-files\n}\n'
    "a listing after a cd~${sh}~${list}~${if_root}~${sh_root}"'@test "t" {\nSKIP  (cd "${ROOT_DIR}" && git ls-files)\n}\n'
    "a listing in a python test~${py}~${list}~${if_git}~${py_root}"'SKIP        run(["git", "-C", str(ROOT), "ls-files"])\n'
    "a path in a python test~${py}~guide.txt~${if_git}~${py_root}"'SKIP        (ROOT / "guide.txt").read_text()\n'
    "a read in a called function~${sh}~guide.txt~${if_guide}~${sh_root}"'show() {\n  cat "${ROOT_DIR}/guide.txt"\n}\n@test "t" {\nSKIP  show\n}\n'
    "a skip only another test has~${sh}~guide.txt~${if_guide}~${sh_root}@test \"u\" {\n${if_guide}}\n"'@test "t" {\nSKIP  cat "${ROOT_DIR}/guide.txt"\n}\n'
  )
  REPO_ONLY_PATHS=guide.txt
  for row in "${rows[@]}"; do
    IFS='~' read -r name file want guard source <<<"${row}"
    reported="$(scan_sample "${file}" "${source/SKIP/}")"
    [[ "${reported}" == "${file}"$'\t'"${want}"$'\t'"read with no skip outside a checkout: t"* ]] \
      || {
        echo "${name}: not reported: ${reported}"
        return 1
      }
    reported="$(scan_sample "${file}" "${source/SKIP/${guard}}")"
    [[ -z "${reported}" ]] || {
      echo "${name}: reported though it skips: ${reported}"
      return 1
    }
  done
}

@test "a tracked path that is neither shipped nor declared is reported even where its reader skips" {
  local reported
  REPO_ONLY_PATHS=other.txt
  reported="$(scan_sample scripts/test/a.bats 'BASE="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
@test "t" {\n  [[ -f "${BASE}/guide.txt" ]] || skip "absent"\n}\n')"
  [[ "${reported}" == $'scripts/test/a.bats\tguide.txt\tneither shipped nor declared repo-only' ]] \
    || {
      echo "${reported}"
      return 1
    }
}

@test "every declared repo-only path is tracked and outside the manifest" {
  local path
  read_repo_lists
  while IFS= read -r path; do
    grep -qE "^${path//./[.]}(/|$)" "${BATS_TEST_TMPDIR}/tracked.txt" || {
      echo "not tracked: ${path}"
      return 1
    }
    ! grep -qE "^${path//./[.]}(/|$)" "${BATS_TEST_TMPDIR}/members.txt" || {
      echo "shipped: ${path}"
      return 1
    }
  done <<<"${REPO_ONLY_PATHS}"
}
