#!/usr/bin/env bats
# wiki-metrics-epoch.bats — pins the compile-time KPI on hosts without BSD `date -j`.
#
# The KPI subtracts the "compiling:" stamp from the "success:"/"failed:" stamp of each trace entry.
# The epoch is computed inside awk, so the figure must be the same on GNU and BSD hosts and must not
# depend on any `date` binary on PATH.

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
SCRIPT="${GA}/scripts/wiki-metrics.sh"

setup() {
  export HOME="${BATS_TEST_TMPDIR}/home"
  export GA_DATA_ROOT="${HOME}/.glass-atrium"
  export WIKI_ROOT="${BATS_TEST_TMPDIR}/wiki"
  unset CLAUDE_CONFIG_DIR
  PROJ_DIR="-${HOME#/}"
  PROJ_DIR="${PROJ_DIR//\//-}"
  TRACE_DIR="${HOME}/.claude/projects/${PROJ_DIR}/memory/traces"
  mkdir -p -- "${TRACE_DIR}" "${WIKI_ROOT}"
}

seed_trace() {
  cat >"${TRACE_DIR}/wiki-compile-2024-03-01.log" <<'LOG'
[2024-02-29T23:59:30Z] compiling: a.md
tool_name: Read
cost_usd: 0.0100
[2024-03-01T00:00:30Z] success: a.md
[2024-12-31T23:59:50Z] compiling: b.md
[2025-01-01T00:00:20Z] failed: b.md
LOG
}

@test "compile time per file spans midnight, a leap day and a year end without date -j" {
  seed_trace
  run bash "${SCRIPT}"
  [ "${status}" -eq 0 ]
  # (60s + 30s) / 2 files = 45.0s
  [[ "${output}" == *"compile time/file"*"45.0s"* ]] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" == *"samples: 2 files"* ]] || return 1
}

@test "the figure does not call date for the stamps, even where BSD date -j exists" {
  seed_trace
  local shim="${BATS_TEST_TMPDIR}/shim" real_date
  real_date="$(command -v date)"
  mkdir -p -- "${shim}"
  # A date that answers -j with a wrong epoch: a parser that shells out to date would pick it up.
  printf '#!/bin/sh\ncase " $* " in *" -j "*) echo 1; exit 0 ;; esac\nexec %s "$@"\n' "${real_date}" >"${shim}/date"
  chmod +x "${shim}/date"
  PATH="${shim}:${PATH}" run bash "${SCRIPT}"
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"compile time/file"*"45.0s"* ]] || { printf '%s\n' "${output}"; return 1; }
}

@test "the trace logs are read under CLAUDE_CONFIG_DIR when it is set, and ~/.claude is not read then" {
  local row config other
  # row: the config directory the reader runs with | the directory that holds the log
  for row in "|${HOME}/.claude" "${HOME}/.claude-alt|${HOME}/.claude-alt" "${HOME}/.claude-alt|${HOME}/.claude"; do
    config="${row%%|*}" other="${row#*|}"
    find "${HOME}" -name 'wiki-compile-*.log' -delete
    TRACE_DIR="${other}/projects/${PROJ_DIR}/memory/traces"
    mkdir -p -- "${TRACE_DIR}"
    seed_trace
    if [[ -n "${config}" ]]; then
      CLAUDE_CONFIG_DIR="${config}" run bash "${SCRIPT}"
    else
      run bash "${SCRIPT}"
    fi
    [ "${status}" -eq 0 ] || { printf '%s: %s\n' "${row}" "${output}"; return 1; }
    if [[ "${config:-${HOME}/.claude}" == "${other}" ]]; then
      [[ "${output}" == *"samples: 2 files"* ]] || { printf '%s: %s\n' "${row}" "${output}"; return 1; }
    else
      [[ "${output}" == *"No trace logs found in ${config}/projects/${PROJ_DIR}/memory/traces"* ]] \
        || { printf '%s: %s\n' "${row}" "${output}"; return 1; }
    fi
  done
}
