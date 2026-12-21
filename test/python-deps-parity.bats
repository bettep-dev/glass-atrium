#!/usr/bin/env bats
# python-deps-parity.bats — binds the DECLARED python dependency set (requirements.txt) to the
# EXECUTED one (the GA_PYTHON_IMPORTS array in lib/ga-deps.sh).
#
# Runs UNGUARDED: every file it reads is a manifest member that exists in a consumer install, so
# paths resolve from GA_ROOT rather than from a repo-checkout assumption.

setup() {
  GA_ROOT="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
}

# PEP-508 → PEP-503 normalization: drop environment markers, version specifiers and extras,
# then case-fold and collapse -_. runs, so a legitimate version pin is never banned.
_dist_names() {
  # SC2259: a heredoc would OWN stdin and starve the piped package list — capture the
  # program first, then let stdin carry the data.
  local py_src
  py_src="$(cat <<'PY'
import re, sys
out = set()
for line in sys.stdin:
    line = line.split('#', 1)[0].strip()
    if not line or line.startswith('-'):
        continue
    line = line.split(';', 1)[0]
    line = re.split(r'[<>=!~]', line, maxsplit=1)[0]
    line = re.sub(r'\[.*?\]', '', line)
    name = line.strip()
    if name:
        out.add(re.sub(r'[-_.]+', '-', name).lower())
print('\n'.join(sorted(out)))
PY
)"
  python3 -c "${py_src}"
}

_array_pip_names() {
  (
    # shellcheck source=/dev/null
    source "${GA_ROOT}/lib/ga-deps.sh"
    printf '%s\n' "${GA_PYTHON_IMPORTS[@]}"
  ) | sed 's/^[^:]*://'
}

@test "parity: requirements.txt declaration set == GA_PYTHON_IMPORTS executed set" {
  command -v python3 >/dev/null 2>&1 \
    || skip "python3 absent — the PEP-503 normalization has no runner"
  local declared executed
  declared="$(_dist_names <"${GA_ROOT}/requirements.txt")"
  executed="$(_array_pip_names | _dist_names)"
  if [[ "${declared}" != "${executed}" ]]; then
    printf 'declared (requirements.txt):\n%s\n' "${declared}" >&2
    printf 'executed (GA_PYTHON_IMPORTS):\n%s\n' "${executed}" >&2
    return 1
  fi
}

# name==version pairs, case-folded name; a line without an exact pin prints as name==<unpinned>.
_pins() {
  python3 -c '
import re, sys
out = set()
for line in sys.stdin:
    line = line.split("#", 1)[0].strip()
    if not line or line.startswith("-"):
        continue
    m = re.fullmatch(r"([A-Za-z0-9][A-Za-z0-9._-]*)\s*==\s*([A-Za-z0-9.+!-]+)", line)
    if m:
        out.add(re.sub(r"[-_.]+", "-", m.group(1)).lower() + "==" + m.group(2))
    else:
        out.add(re.sub(r"[-_.]+", "-", re.split(r"[<>=!~;\[ ]", line, maxsplit=1)[0]).lower() + "==<unpinned>")
print("\n".join(sorted(out)))
'
}

@test "parity: GA_PYTHON_IMPORTS installs the exact pins declared in requirements.txt" {
  command -v python3 >/dev/null 2>&1 \
    || skip "python3 absent — the pin comparison has no runner"
  local declared executed
  declared="$(_pins <"${GA_ROOT}/requirements.txt")"
  executed="$(_array_pip_names | _pins)"
  [[ "${declared}" != *"<unpinned>"* ]] || { printf 'unpinned in requirements.txt:\n%s\n' "${declared}" >&2; return 1; }
  if [[ "${declared}" != "${executed}" ]]; then
    printf 'declared (requirements.txt):\n%s\n' "${declared}" >&2
    printf 'executed (GA_PYTHON_IMPORTS):\n%s\n' "${executed}" >&2
    return 1
  fi
}

@test "requirements-dev.txt pins every CI test package exactly" {
  command -v python3 >/dev/null 2>&1 \
    || skip "python3 absent — the pin comparison has no runner"
  local pins
  pins="$(_pins <"${GA_ROOT}/requirements-dev.txt")"
  [[ -n "${pins}" && "${pins}" != *"<unpinned>"* ]] || { printf '%s\n' "${pins}" >&2; return 1; }
}

@test "the user-site consent line carries the pins for a missing package" {
  run bash -c '
    source "$1/lib/ga-deps.sh"
    ga_python_import_present() { printf "no\n"; }
    ga_label_python_libs_user
  ' _ "${GA_ROOT}"
  [[ "${status}" -eq 0 ]]
  # the pins are read from requirements.txt, so a bump there needs no edit here
  local prefix="python3 -m pip install --user --require-hashes " want got
  [[ "${output}" == "${prefix}"* ]] || { printf 'not the user-site pip line: %s\n' "${output}" >&2; return 1; }
  want="$(grep -E '^[A-Za-z0-9_.-]+==[^[:space:]]+$' "${GA_ROOT}/requirements.txt" | LC_ALL=C sort)"
  got="$(tr ' ' '\n' <<<"${output#"${prefix}"}" | LC_ALL=C sort)"
  [[ -n "${want}" ]] || { printf 'no pin read from requirements.txt\n' >&2; return 1; }
  [[ "${got}" == "${want}" ]] || {
    printf 'pins on the line:\n%s\npins in requirements.txt:\n%s\n' "${got}" "${want}" >&2
    return 1
  }
}

@test "every executed pin has a hashed requirements file that names it, and no file is left over" {
  # ga_python_pin_args fails for a pin with no file and for a file that names another version
  run bash -c '
    source "$1/lib/ga-deps.sh"
    pins=()
    for entry in "${GA_PYTHON_IMPORTS[@]}"; do pins+=("${entry##*:}"); done
    ga_python_pin_args "${pins[@]}" || exit 1
    printf "%s\n" "${GA_PYTHON_PIN_ARGS[@]}"
  ' _ "${GA_ROOT}"
  [[ "${status}" -eq 0 ]] || { printf '%s\n' "${output}" >&2; return 1; }
  [[ "${lines[0]}" == "--require-hashes" ]] || { printf 'pip is not told to require hashes: %s\n' "${output}" >&2; return 1; }
  [[ "${lines[1]}" == "--only-binary=:all:" ]] || { printf 'pip may build a source archive: %s\n' "${output}" >&2; return 1; }
  local used on_disk
  used="$(printf '%s\n' "${lines[@]}" | grep -E '\.txt$' | sed 's|.*/||' | LC_ALL=C sort)"
  on_disk="$(cd -- "${GA_ROOT}/lib/python-pins" && printf '%s\n' *.txt | LC_ALL=C sort)"
  [[ "${used}" == "${on_disk}" ]] || {
    printf 'files the step reads:\n%s\nfiles in lib/python-pins:\n%s\n' "${used}" "${on_disk}" >&2
    return 1
  }
}

@test "every requirement in a hashed file is an exact pin followed only by sha256 hashes" {
  local file bad
  for file in "${GA_ROOT}"/lib/python-pins/*.txt; do
    # a requirement line: name==version, an optional marker, then the line continues; the last
    # hash line of a requirement has no backslash. Anything else in the file is a comment.
    bad="$(grep -vE '^(#.*|[A-Za-z0-9][A-Za-z0-9._-]*==[A-Za-z0-9.+!-]+( ; [^\\]+)? \\|    --hash=sha256:[0-9a-f]{64}( \\)?)$' "${file}" || true)"
    [[ -z "${bad}" ]] || { printf '%s holds a line that is not a pinned, hashed requirement:\n%s\n' "${file}" "${bad}" >&2; return 1; }
    grep -q -- '--hash=sha256:' "${file}" || { printf '%s holds no hash\n' "${file}" >&2; return 1; }
  done
}
