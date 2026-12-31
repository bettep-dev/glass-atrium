#!/usr/bin/env bash
# SC2310: the functions here answer by their status, so nothing in them relies on errexit.
# SC2030, SC2031: _passes_add_variables runs inside the subshell of passes_get_digest, whose array it fills.
# shellcheck disable=SC2310,SC2030,SC2031
#
# test-passes.sh — the store of passed test runs by content, shared by every session and worktree of this install.
# Sourced, not executable.
#
# For one run of one test file, from the top of its repository:
#   digest="$(passes_get_digest <call> <versions> <time limit> [<variable>...] -- <test file> [<tied file>...])"
#   passes_find "${digest}"                          a pass is there → the run can be left out
#   passes_save "${digest}" <test file> <seconds>    every test passed, none was skipped, and the digest taken again
#                                                    after the run is the same
#   passes_delete "${digest}"                        the run failed, timed out or was cut off
#
# The store cannot judge how a run ended: a pass saved after another end makes a later run be left out wrongly. The
# root comes from the environment, so an entry script first drops what a project's settings set there.

# TUNE: the days also bound what no digest covers, such as a tool the test calls.
readonly _GA_PASSES_DAYS=7
readonly _GA_PASSES_LIMIT=5000
readonly _GA_PASSES_RECORD_LIMIT=8192
readonly _GA_PASSES_DIGEST='^([0-9a-f]{40}|[0-9a-f]{64})$'

_GA_PASSES_LIB_DIR="$(cd -- "${BASH_SOURCE[0]%/*}" && pwd -P)"
readonly _GA_PASSES_LIB_DIR

# shellcheck source-path=SCRIPTDIR source=path-guard.sh
source "${_GA_PASSES_LIB_DIR}/path-guard.sh"

# Prints the store's folder; status 1 = no absolute root to put it under.
passes_get_dir() {
  local root="${GA_DATA_ROOT:-${HOME:+${HOME%/}/.glass-atrium}}"
  [[ "${root}" == /* ]] || return 1
  printf '%s\n' "${root%/}/data/test-passes"
}

# Prints the digest that names a run. $2 holds the versions of runner, interpreter and system; the variables are those
# the test names, the files are named from the top of the repository, always in the same order. A value goes into the
# digest and nowhere else. The writer is in it too: a pass of a runner of CI, known by its variable CI, and one of a
# local run are never taken for each other.
# Status 1 = no digest: an argument is missing or a file cannot be read · 2 = a variable is secret-named, or the judge
# of names did not answer. Either way the run cannot be reused.
passes_get_digest() (
  set -o pipefail
  (($# > 4)) && [[ -n "$1" && -n "$2" && -n "$3" ]] || exit 1
  _passes_facts=("$1" "$2" "$3" "${CI:+runner}") _passes_names=()
  shift 3
  while (($# > 0)) && [[ "$1" != -- ]]; do
    _passes_names+=("$1")
    shift
  done
  (($# > 1)) || exit 1
  shift
  if ((${#_passes_names[@]} > 0)); then _passes_add_variables "${_passes_names[@]}" || exit; fi
  contents="$(git hash-object --no-filters -- "$@")" || exit 1
  modes=""
  for file in "$@"; do
    if [[ -x "${file}" ]]; then modes+=x; else modes+=-; fi
  done
  # NUL between the fields and -- behind the variables: no two different runs read the same
  printf '%s\0' "${_passes_facts[@]}" -- "${modes}" "${contents}" "$@" | git hash-object --stdin
)

# Adds of each variable $1... its name, whether it is set and its value to _passes_facts, one that is not exported as not
# set: a test gets exported ones alone. Status as passes_get_digest.
# Whatever is set before the values are read has a prefix: it would stand in for the test's variable of that name.
_passes_add_variables() {
  for _passes_name in "$@"; do
    # ${!name} evaluates a subscript, and with it a command inside one
    [[ "${_passes_name}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || return 1
  done
  _passes_are_public "$@" || return 2
  _passes_exported=$'\n'"$(compgen -e)"$'\n'
  for _passes_name in "$@"; do
    if [[ "${_passes_exported}" == *$'\n'"${_passes_name}"$'\n'* ]]; then
      _passes_facts+=("${_passes_name}" "${!_passes_name+set}" "${!_passes_name-}")
    else
      _passes_facts+=("${_passes_name}" "" "")
    fi
  done
}

# True when no variable $1... is secret-named; any trouble of the judge counts as one that is.
_passes_are_public() {
  python3 -I -S -c 'import sys
sys.path.insert(0, sys.argv[1])
from process_listing import is_class_name
sys.exit(any(is_class_name(name) for name in sys.argv[2:]))' "${_GA_PASSES_LIB_DIR}/../../hooks/lib" "$@"
}

# Prints "<time> <seconds>" of the pass kept for digest $1: when it ended, in UTC, and how long it took. Status 1 = no
# pass to reuse: none was kept, it is too old, or its record is not whole, not of the right shape, a link or not the
# user's own.
passes_find() (
  LC_ALL=C
  dir="$(passes_get_dir)" && _passes_is_digest "${1:-}" && _passes_is_usable "${dir}" || exit 1
  _passes_load "${dir}/$1" "$1" && now="$(date +%s)" || exit 1
  # a time ahead of the clock tells no age
  ((now >= epoch && now - epoch < _GA_PASSES_DAYS * 24 * 60 * 60)) || exit 1
  printf '%s %s\n' "${ended_at}" "${seconds}"
)

# Keeps the pass of digest $1: test file $2 took $3 seconds. Then clears what is over the limits. Status 1 = not kept.
passes_save() (
  LC_ALL=C
  umask 077
  dir="$(passes_get_dir)" && _passes_is_digest "${1:-}" || exit 1
  mkdir -p -- "${dir}" && _passes_is_usable "${dir}" && chmod -- 700 "${dir}" || exit 1
  # mv would put the draft into a folder that stands there, a linked one too
  [[ ! -d "${dir}/$1" ]] || exit 1
  draft="$(mktemp "${dir}/.draft.XXXXXX")" || exit 1
  # read back before the rename: a cut write or a name that does not fit in one line is not kept
  if now="$(date -u '+%s%t%Y-%m-%dT%H:%M:%SZ')" \
    && printf '%s\t%s\t%s\t%s\n' "$1" "${now}" "${3:-}" "${2:-}" >"${draft}" \
    && _passes_load "${draft}" "$1" && mv -f -- "${draft}" "${dir}/$1"; then
    _passes_clear "${dir}" || true
    exit 0
  fi
  _passes_delete_file "${draft}" || true
  exit 1
)

# Takes the pass of digest $1 away, if there is one. Status 1 = it may still be there, which stderr says as well. Also
# status 1, with nothing on stderr: no absolute root, or $1 is no digest; passes_find finds no pass in these two cases.
passes_delete() (
  LC_ALL=C
  dir="$(passes_get_dir)" && _passes_is_digest "${1:-}" || exit 1
  [[ -e "${dir}" || -L "${dir}" ]] || exit 0
  if _passes_is_usable "${dir}" && _passes_delete_file "${dir}/$1"; then exit 0; fi
  (printf 'test-passes: an earlier pass of a failed test may still be kept, delete this file: %s\n' "${dir}/$1") >&2 || true
  exit 1
)

_passes_is_digest() { [[ "$1" =~ ${_GA_PASSES_DIGEST} ]]; }

_passes_is_usable() { [[ -d "$1" && ! -L "$1" && -O "$1" && -r "$1" && -w "$1" && -x "$1" ]]; }

# Reads record $1 of digest $2 into epoch, ended_at and seconds. The digest inside tells a record under another one's
# name.
_passes_load() {
  local digest="" test_file="" rest=""
  epoch="" ended_at="" seconds=""
  [[ -f "$1" && ! -L "$1" && -O "$1" && -r "$1" ]] || return 1
  {
    IFS=$'\t' read -r -n "${_GA_PASSES_RECORD_LIMIT}" digest epoch ended_at seconds test_file || return 1
    if IFS= read -r -n 1 rest; then return 1; fi
  } 2>/dev/null <"$1"
  [[ "${digest}" == "$2" && "${epoch}" =~ ^[1-9][0-9]{0,11}$ && "${ended_at}" =~ ^[0-9]{4}(-[0-9]{2}){2}T([0-9]{2}:){2}[0-9]{2}Z$ &&
    "${seconds}" =~ ^[0-9]{1,9}$ && -n "${test_file}" && "${test_file}" != *[[:cntrl:]]* ]]
}

# Clears folder $1 down to the limits, the oldest first, with the drafts of writers that were cut off. By the files'
# own times, since passes_find judges the age of a record itself. Files of any other name are not the store's: the root
# comes from the environment, so the folder can hold them.
_passes_clear() {
  local file files name surplus
  files="$(find "$1" -maxdepth 1 -type f -mmin "+$((_GA_PASSES_DAYS * 24 * 60))")" || return 1
  while IFS= read -r file; do
    name="${file##*/}"
    if _passes_is_digest "${name}" || [[ "${name}" == .draft.* ]]; then _passes_delete_file "${file}"; fi
  done <<<"${files}"
  files="$(ls -tr -- "$1")" || return 1
  files="$(grep -E "${_GA_PASSES_DIGEST}" <<<"${files}")" || return 1
  surplus=$(($(wc -l <<<"${files}") - _GA_PASSES_LIMIT))
  while ((surplus > 0)) && IFS= read -r name; do
    _passes_delete_file "$1/${name}"
    surplus=$((surplus - 1))
  done <<<"${files}"
}

_passes_delete_file() {
  local file="$1"
  if ga_guard_path "${file}"; then
    rm -f -- "${file:?}"
    return
  fi
  return 1
}
