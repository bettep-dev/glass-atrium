#!/usr/bin/env bash
# install-digests.sh — the digest records of an install and the comparison with what stands there now. It writes nothing and
# logs nothing, and rests on python3 and project-settings-guard.sh alone, so that a hook can load it as the doctor does.
# lib/ga-doctor.sh → set_digest_record writes the records. Declaration-only. Bash 3.2+ (macOS stock).
#
# One sha256 line per kind, <account's home>/.glass-atrium/data/integrity/<kind>.sha256, in the folder that both guards
# close to agents. The step that made a state records it, a reader never does:
#   release-files      manifest.json itself · an install, an update
#   monitor-build      every file the monitor's build puts out · the last step of a build
#   monitor-packages   the monitor's installed packages · a clean install from the lock file, never a build
# Only the account's own install has them. Any other root (a source tree, a test root) records none and is not compared.
# Verdicts are printed words, because bash 3.2 runs an inherited ERR trap for a non-zero substitution.

INSTALL_DIGEST_KINDS=(release-files monitor-build monitor-packages)

# The account's home folder as the account database names it, never from HOME, which a project's settings can move; empty
# when the database names none.
_get_account_home() {
  local home
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=project-settings-guard.sh
  source "${BASH_SOURCE[0]%/*}/project-settings-guard.sh" || return 0
  # shellcheck disable=SC2311
  home="$(project_guard_get_account_home)"
  # bash answers / for an account the database does not hold
  [[ "${home}" != /?* ]] || printf '%s\n' "${home}"
}

# <install root> → the records' folder; empty when the account has no home folder on record, `none` when this root is not
# the account's install.
get_digest_dir() {
  local home
  # shellcheck disable=SC2311
  home="$(_get_account_home)"
  if [[ -z "${home}" ]]; then
    return 0
  elif [[ "$1" -ef "${home}/.glass-atrium" ]]; then
    printf '%s\n' "${home}/.glass-atrium/data/integrity"
  else
    printf 'none\n'
  fi
}

# <install root> → a line `<kind> <state>` for every kind: `same` as its record · `changed`, or what stands there cannot be
# read · `missing`, no readable record. In their place `account no-home` when no record can be looked for and `account
# other-install` when the root keeps none. An answer without a kind's line is a comparison that was cut off, never a match.
get_digest_states() {
  local dir kind recorded
  # shellcheck disable=SC2311
  dir="$(get_digest_dir "$1")"
  case "${dir}" in
    none) printf 'account other-install\n' ;;
    '') printf 'account no-home\n' ;;
    *)
      for kind in "${INSTALL_DIGEST_KINDS[@]}"; do
        # shellcheck disable=SC2311
        recorded="$(_get_recorded_digest "${dir}/${kind}.sha256")"
        # shellcheck disable=SC2311,SC2312
        if [[ -z "${recorded}" ]]; then
          printf '%s missing\n' "${kind}"
        elif [[ "${recorded}" != "$(get_current_digest "$1" "${kind}")" ]]; then
          printf '%s changed\n' "${kind}"
        else
          printf '%s same\n' "${kind}"
        fi
      done
      ;;
  esac
}

# <install root> → each kind without a readable record, one a line; nothing where none is kept or can be looked for.
get_unrecorded_digest_kinds() {
  local dir kind
  # shellcheck disable=SC2311
  dir="$(get_digest_dir "$1")"
  if [[ -z "${dir}" || "${dir}" == none ]]; then return 0; fi
  for kind in "${INSTALL_DIGEST_KINDS[@]}"; do
    # shellcheck disable=SC2311,SC2312
    [[ -n "$(_get_recorded_digest "${dir}/${kind}.sha256")" ]] || printf '%s\n' "${kind}"
  done
}

# <record> → the digest in it; empty when the file is missing, unreadable or holds anything else.
_get_recorded_digest() {
  local recorded=""
  [[ ! -f "$1" ]] || IFS= read -r recorded 2>/dev/null <"$1" || recorded=""
  [[ ! "${recorded}" =~ ^[0-9a-f]{64}$ ]] || printf '%s\n' "${recorded}"
}

# <install root> <kind> → the digest of that kind as the install stands now; empty when it cannot be taken. The file list is
# the install's own, whatever GA_MANIFEST names.
get_current_digest() {
  case "$2" in
    release-files) _run_digest_reader file "$1/manifest.json" ;;
    monitor-build) _run_digest_reader tree "$1/monitor" "" dist public/dist ;;
    # .cache is no package: the prisma commands of an update write there, and the running monitor loads nothing from it
    monitor-packages) _run_digest_reader tree "$1/monitor" node_modules/.cache node_modules ;;
    *) ;;
  esac
}

# <install root> <kind> <records' folder> → "yes" when what that kind was made from is the release's, else "no": the output
# of changed sources, or of another lock file, would otherwise pass for the release's own. The packages are not asked for
# the recorded file list, because a first install makes them before it records that list.
is_digest_source_released() {
  local recorded
  case "$2" in
    monitor-build)
      # shellcheck disable=SC2311
      recorded="$(_get_recorded_digest "$3/release-files.sha256")"
      # shellcheck disable=SC2311,SC2312
      if [[ -n "${recorded}" && "${recorded}" == "$(get_current_digest "$1" release-files)" ]]; then
        is_install_as_listed "$1" monitor/
      else
        printf 'no\n'
      fi
      ;;
    monitor-packages) is_install_as_listed "$1" monitor/package ;;
    *) printf 'yes\n' ;;
  esac
}

# <install root> <start of a path> → "yes" when manifest.json lists files whose path starts so and each has the listed
# content, else "no".
is_install_as_listed() {
  local verdict
  # shellcheck disable=SC2311
  verdict="$(_run_digest_reader listed "$1" "$2")"
  printf '%s\n' "${verdict:-no}"
}

# The reader below on its arguments; nothing when it fails.
_run_digest_reader() {
  local py_src
  # shellcheck disable=SC2311
  py_src="$(_get_digest_reader)"
  python3 -I -S -c "${py_src}" "$@" 2>/dev/null || true
}

# file <path>                         its sha256
# tree <root> <left out> <folder>...  one digest over every file and link below the folders of the root, one folder left
#                                     out: path and content of a file, path and target of a link, in path order
# listed <root> <start of a path>     "yes" or "no", see is_install_as_listed
# It fails when a folder is missing, or anything in it cannot be read or is neither a file nor a link.
_get_digest_reader() {
  cat <<'PY'
import hashlib
import json
import os
import stat
import sys


def get_file_digest(path):
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        for part in iter(lambda: file.read(1 << 20), b""):
            digest.update(part)
    return digest


def fail(error):
    raise error


def get_paths(top, left_out):
    for folder, subs, files in os.walk(top, onerror=fail):
        subs[:] = [name for name in subs if os.path.join(folder, name) != left_out]
        yield from (os.path.join(folder, name) for name in files)
        yield from (path for path in (os.path.join(folder, name) for name in subs) if os.path.islink(path))


def get_content(path):
    mode = os.lstat(path).st_mode
    if stat.S_ISLNK(mode):
        return b"link", os.readlink(path)
    if not stat.S_ISREG(mode):
        raise ValueError("neither a file nor a link")
    return b"file", get_file_digest(path).digest()


def get_tree_digest(root, left_out, tops):
    total = hashlib.sha256()
    paths = (path for top in tops for path in get_paths(os.path.join(root, top), os.path.join(root, left_out)))
    for path in sorted(paths):
        # each part behind its length, so no name can pass for the end of another part
        for part in (os.path.relpath(path, root), *get_content(path)):
            total.update(b"%d:" % len(part) + part)
    return total.hexdigest()


def get_listed_verdict(root, start):
    with open(os.path.join(root, "manifest.json"), encoding="utf-8") as file:
        hashes = json.load(file).get("hashes") or {}
    listed = {path: digest for path, digest in hashes.items() if path.startswith(start)}
    is_same = all(get_file_digest(os.path.join(root, path)).hexdigest() == digest for path, digest in listed.items())
    return "yes" if listed and is_same else "no"


mode, first, *rest = sys.argv[1:]
if mode == "file":
    print(get_file_digest(first).hexdigest())
elif mode == "listed":
    print(get_listed_verdict(first, rest[0]))
else:
    print(get_tree_digest(os.fsencode(first), os.fsencode(rest[0]), [os.fsencode(top) for top in rest[1:]]))
PY
}
