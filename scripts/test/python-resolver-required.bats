#!/usr/bin/env bats
# python-resolver-required.bats — the scripts that start a psycopg or PyYAML program take their
# interpreter from lib/ga-python.sh. The resolver ships with every install, so a copy without it is
# a broken install: each script stops with its own exit status and a line that names the missing
# file, instead of falling back to a bare python3.
#
# Hermetic: the scripts run from a copy of scripts/ under the test's own directory, with HOME and
# the data root pointing there too.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  # physical: the scripts name the resolver by their own `pwd`, and macOS reaches TMPDIR through a link
  WORK="$(cd -- "${BATS_TEST_TMPDIR}" && pwd -P)/work"
  export HOME="${WORK}/home"
  export GA_DATA_ROOT="${HOME}/.glass-atrium"
  export WIKI_ROOT="${WORK}/wiki"
  # what the scripts look for before they reach the resolver: the audit's thresholds file, a claude
  # binary and sqlite3
  mkdir -p "${HOME}/.claude/skills/glass-atrium-ops-token-audit" "${WORK}/bin" "${WIKI_ROOT}"
  : >"${HOME}/.claude/skills/glass-atrium-ops-token-audit/thresholds.yaml"
  # sqlite3 is only looked up on PATH before that point, never run
  printf '#!/bin/sh\nexit 0\n' >"${WORK}/bin/claude"
  cp "${WORK}/bin/claude" "${WORK}/bin/sqlite3"
  chmod +x "${WORK}/bin/claude" "${WORK}/bin/sqlite3"
  export WIKI_COMPILE_CLAUDE_BIN="${WORK}/bin/claude"
  cp -R "${GA}/scripts" "${WORK}/scripts"
  RESOLVER="${WORK}/scripts/lib/ga-python.sh"
  if ga_guard_path "${RESOLVER}"; then rm -f -- "${RESOLVER:?}"; fi
  [[ ! -e "${RESOLVER}" ]]
}

@test "each script stops with its own status and names the resolver when it is not beside the script" {
  local row script want
  # row: script | the exit status its own table gives a missing shared file
  for row in "wiki-sync.sh|1" "wiki-daily-compile.sh|1" "wiki-daemon-cycle.sh|2" "audit-context.sh|2" \
    "sync-registry-tools.sh|4"; do
    script="${row%%|*}" want="${row#*|}"
    PATH="${WORK}/bin:${PATH}" run --separate-stderr bash "${WORK}/scripts/${script}" </dev/null
    [[ "${status}" -eq "${want}" ]] || {
      printf '%s: exit %s, expected %s\n%s\n' "${script}" "${status}" "${want}" "${stderr}"
      return 1
    }
    [[ "${stderr}" == *"cannot source the interpreter resolver ${RESOLVER}"* ]] || {
      printf '%s: the line does not name the resolver\n%s\n' "${script}" "${stderr}"
      return 1
    }
  done
}

@test "the context audit started by its bare name from its own directory finds the resolver beside it" {
  cp "${GA}/scripts/lib/ga-python.sh" "${RESOLVER}"
  cd "${WORK}/scripts"
  run --separate-stderr bash audit-context.sh </dev/null
  [[ "${stderr}" != *"cannot source the interpreter resolver"* ]] || {
    printf 'exit %s\n%s\n' "${status}" "${stderr}"
    return 1
  }
  # the step after the resolver check makes the output directory
  [[ -d "${GA_DATA_ROOT}/data/audit" ]]
}
