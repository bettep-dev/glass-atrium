#!/usr/bin/env bash
# check-shell-parse.sh — fails on the first tracked shell file that /bin/bash cannot parse.
#
# `#!/usr/bin/env bash` resolves to /bin/bash 3.2 on a stock Mac, whose parser rejects text a newer
# bash accepts, so the verdict holds for the /bin/bash of the host that runs this.
#
# Usage: check-shell-parse.sh [<repo root>]   (default: the checkout holding this script)
#
# Exit codes:
#   0 = every tracked shell file parses
#   1 = a file does not parse — bash's message, then the file's name, on stderr
#   2 = usage error
#   3 = no verdict — the root is no git checkout, or tracks no shell file
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SCRIPT_DIR

# shellcheck source-path=SCRIPTDIR source=lib/tracked-paths.sh
source "${SCRIPT_DIR}/lib/tracked-paths.sh"

main() {
  [[ $# -le 1 ]] || {
    printf 'usage: check-shell-parse.sh [<repo root>]\n' >&2
    exit 2
  }
  local root="${1:-${SCRIPT_DIR%/*}}" tracked="" path="" count=0
  # shellcheck disable=SC2310  # the status is branched on, never left to errexit
  tracked="$(ga_get_tracked_paths "${root}")" || {
    printf 'cannot list the tracked files of %s\n' "${root}" >&2
    exit 3
  }
  while IFS= read -r path; do
    # shellcheck disable=SC2310  # a predicate: its status is the answer
    is_shell_file "${root}/${path}" || continue
    /bin/bash -n "${root}/${path}" || {
      printf 'not parsed by /bin/bash %s: %s\n' "${bash_version}" "${path}" >&2
      exit 1
    }
    count=$((count + 1))
  done <<<"${tracked}"
  [[ "${count}" -gt 0 ]] || {
    printf 'no tracked shell file under %s\n' "${root}" >&2
    exit 3
  }
  printf '%s tracked shell files parse under /bin/bash %s\n' "${count}" "${bash_version}"
}

# True for a file bash itself reads: a .sh or .bash name, or no extension and a bash shebang (the
# launcher). A .bats file is none: bats rewrites it before bash parses it.
is_shell_file() {
  local file="$1" first=""
  [[ -f "${file}" ]] || return 1
  case "${file##*/}" in
    *.sh | *.bash) return 0 ;;
    *.*) return 1 ;;
    *) ;;
  esac
  IFS= read -r first <"${file}" || true
  [[ "${first}" == '#!'*bash* ]]
}

# shellcheck disable=SC2016  # /bin/bash expands its own version
bash_version="$(/bin/bash -c 'printf "%s" "${BASH_VERSION}"')"
readonly bash_version

main "$@"
