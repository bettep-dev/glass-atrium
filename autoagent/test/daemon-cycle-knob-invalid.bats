#!/usr/bin/env bats
# daemon-cycle-knob-invalid.bats — a rejected daemon-config.json tier knob, cycle budget or cycle
# agent cap, or a file that is not valid JSON, fails the cycle loud through the real driver + the real
# daemon_cycle.py: named rc 9 on the cycle stage line, a FATAL line naming the cause, no CLI call,
# and a degraded aggregate exit.
#
# Hermetic: the driver runs from a mktemp copy (its doctor / helper stages resolve to absent paths),
# HOME and the data root are fakes, the CLI is a recording stub, and psycopg is shadowed so even a
# regressed gate cannot reach a live database.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_DRIVER="${GA}/autoagent/daemon-cycle.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${REAL_DRIVER}" ]] || skip "daemon-cycle.sh not found: ${REAL_DRIVER}"
  WORK="$(ga_mktemp_dir_resolved -t daemon-cycle-knob-invalid.XXXXXX)"
  mkdir -p -- "${WORK}/real/autoagent" "${WORK}/home" "${WORK}/data" "${WORK}/py" "${WORK}/pgsock"
  cp -p -- "${REAL_DRIVER}" "${WORK}/real/autoagent/daemon-cycle.sh"
  # the driver sources the interpreter resolver and the login helper from scripts/lib beside its own directory
  mkdir -p -- "${WORK}/real/scripts/lib"
  cp -p -- "${GA}/scripts/lib/ga-python.sh" "${GA}/scripts/lib/claude-auth-env.sh" "${WORK}/real/scripts/lib/"
  # daemon_cycle.py resolves its hooks/lib imports from its realpath, so a symlink runs the real one.
  ln -s -- "${GA}/autoagent/daemon_cycle.py" "${WORK}/real/autoagent/daemon_cycle.py"
  printf 'raise ImportError("psycopg shadowed by daemon-cycle-knob-invalid.bats")\n' \
    >"${WORK}/py/psycopg.py"
  cat >"${WORK}/claude-stub" <<EOF
#!/bin/sh
printf 'called\n' >>"${WORK}/claude-calls"
exit 0
EOF
  chmod +x "${WORK}/claude-stub"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

run_driver_with_config() {
  printf '%s\n' "$1" >"${WORK}/daemon-config.json"
  # the dead PGHOST holds only with no PGHOSTADDR / PGSERVICE to route libpq past it
  run env -u PGHOSTADDR -u PGSERVICE HOME="${WORK}/home" GA_DATA_ROOT="${WORK}/data" \
    DAEMON_CONFIG="${WORK}/daemon-config.json" \
    AUTOAGENT_CLAUDE_BIN="${WORK}/claude-stub" \
    AUTOAGENT_AGENTS_DIR="${WORK}/home/agents" \
    PYTHONPATH="${WORK}/py" PGHOST="${WORK}/pgsock" \
    bash "${WORK}/real/autoagent/daemon-cycle.sh" --cycle-only --dry-run --out "${WORK}/report.json"
}

@test "a rejected tier knob fails the cycle stage with rc 9, a FATAL line and no CLI call" {
  run_driver_with_config '{"worker_model": "claude-sonnet-5", "worker_effort": "ultra"}'
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
  grep -qF '[daemon-cycle] stage=cycle rc=9 FAILED' <<<"${output}" || { echo "${output}"; return 1; }
  grep -qF 'FATAL: daemon-config.json worker_effort="ultra"' <<<"${output}" \
    || { echo "${output}"; return 1; }
  [[ ! -e "${WORK}/claude-calls" ]] || { echo "the CLI stub ran"; return 1; }
}

@test "a daemon-config.json with a JSON syntax error fails the cycle stage with rc 9" {
  run_driver_with_config '{"cycle_max_budget_usd": "40.00" "worker_model": "claude-sonnet-5"}'
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
  grep -qF '[daemon-cycle] stage=cycle rc=9 FAILED' <<<"${output}" || { echo "${output}"; return 1; }
  grep -qF 'FATAL: daemon-config.json could not be used (JSONDecodeError' <<<"${output}" \
    || { echo "${output}"; return 1; }
  [[ ! -e "${WORK}/claude-calls" ]] || { echo "the CLI stub ran"; return 1; }
}

@test "a rejected cycle budget fails the cycle stage with rc 9 and names the value" {
  run_driver_with_config '{"worker_model": "claude-sonnet-5", "cycle_max_budget_usd": "40"}'
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
  grep -qF '[daemon-cycle] stage=cycle rc=9 FAILED' <<<"${output}" || { echo "${output}"; return 1; }
  grep -qF 'FATAL: daemon-config.json cycle_max_budget_usd="40" is not a valid cycle budget' \
    <<<"${output}" || { echo "${output}"; return 1; }
  [[ ! -e "${WORK}/claude-calls" ]] || { echo "the CLI stub ran"; return 1; }
}

@test "a rejected cycle agent cap fails the cycle stage with rc 9 and names the value" {
  run_driver_with_config '{"worker_model": "claude-sonnet-5", "cycle_max_agents": "five"}'
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
  grep -qF '[daemon-cycle] stage=cycle rc=9 FAILED' <<<"${output}" || { echo "${output}"; return 1; }
  grep -qF 'FATAL: daemon-config.json cycle_max_agents="five" is not a valid agent cap' \
    <<<"${output}" || { echo "${output}"; return 1; }
  [[ ! -e "${WORK}/claude-calls" ]] || { echo "the CLI stub ran"; return 1; }
}

@test "a cycle agent cap, as a string or a number, and 0 for no cap pass the config gate" {
  local value
  for value in '"3"' '3' '"0"' '0'; do
    run_driver_with_config "{\"worker_model\": \"claude-sonnet-5\", \"cycle_max_agents\": ${value}}"
    [[ "${status}" -eq 0 ]] || { echo "${value}: ${output}"; return 1; }
    grep -qF '[daemon-cycle] stage=cycle rc=0' <<<"${output}" || { echo "${value}: ${output}"; return 1; }
    ! grep -qF 'FATAL: daemon-config.json' <<<"${output}" || { echo "${value}: ${output}"; return 1; }
  done
}

@test "a valid cycle budget passes the config gate" {
  run_driver_with_config '{"worker_model": "claude-sonnet-5", "cycle_max_budget_usd": "40.00"}'
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  grep -qF '[daemon-cycle] stage=cycle rc=0' <<<"${output}" || { echo "${output}"; return 1; }
  ! grep -qF 'FATAL: daemon-config.json' <<<"${output}" || { echo "${output}"; return 1; }
}
