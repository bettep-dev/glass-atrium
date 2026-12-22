#!/usr/bin/env bats
# shellcheck disable=SC2154  # bats injects BATS_TEST_DIRNAME
# shell-system-bash-parse.bats — every tracked shell file parses under this host's /bin/bash.
# On a stock Mac that is bash 3.2, whose parser rejects text a newer bash accepts, so a clean sweep
# under any other version still reads "not run" for 3.2.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"

setup() {
  local top=""
  # shellcheck disable=SC2016  # /bin/bash expands its own version
  SYSTEM_BASH="$(/bin/bash -c 'printf "%s.%s" "${BASH_VERSINFO[0]}" "${BASH_VERSINFO[1]}"' 2>/dev/null || true)"
  [[ -n "${SYSTEM_BASH}" ]] || skip "not run: no /bin/bash on this host"
  # GA's own toplevel, never BATS_TEST_DIRNAME's → an install's test roots are their own repos
  top="$(git -C "${GA}" rev-parse --show-toplevel 2>/dev/null || true)"
  [[ "${top}" -ef "${GA}" ]] || skip "not run: not a repo checkout root: ${GA}"
  # shellcheck source-path=SCRIPTDIR source=../lib/tracked-paths.sh
  source "${GA}/scripts/lib/tracked-paths.sh"
}

# One line per tracked file bash itself reads: a .sh or .bash name, or no extension and a bash
# shebang (the launcher). A .bats file is left out: bats rewrites it before bash parses it.
get_shell_files() {
  local tracked="" path="" first=""
  tracked="$(ga_get_tracked_paths "${GA}")" || return 1
  while IFS= read -r path; do
    [[ -f "${GA}/${path}" ]] || continue
    case "${path##*/}" in
      *.sh | *.bash) ;;
      *.*) continue ;;
      *)
        first=""
        IFS= read -r first <"${GA}/${path}" || true
        [[ "${first}" == '#!'*bash* ]] || continue
        ;;
    esac
    printf '%s\n' "${path}"
  done <<<"${tracked}"
}

@test "every tracked shell file parses under /bin/bash, which is bash 3.2 on macOS" {
  local files="" path="" anchor="" failed="" count=0
  files="$(get_shell_files)"
  for anchor in glass-atrium install.sh hooks/hook-utils.sh scripts/update.sh lib/ga-env.sh; do
    [[ $'\n'"${files}"$'\n' == *$'\n'"${anchor}"$'\n'* ]] || {
      echo "the sweep does not reach ${anchor}"
      return 1
    }
  done
  while IFS= read -r path; do
    count=$((count + 1))
    /bin/bash -n "${GA}/${path}" || failed="${failed} ${path}"
  done <<<"${files}"
  [[ -z "${failed}" ]] || {
    echo "of ${count} shell files, not parsed by /bin/bash ${SYSTEM_BASH}:${failed}"
    return 1
  }
  [[ "${SYSTEM_BASH}" == "3.2" ]] || skip "not run under 3.2: ${count} shell files parse under /bin/bash ${SYSTEM_BASH}"
}
