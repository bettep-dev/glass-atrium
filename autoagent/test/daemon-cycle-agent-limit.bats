#!/usr/bin/env bats
# daemon-cycle-agent-limit.bats — the cycle driver hands the cycle module a --limit only when one
# was given, so a bare run leaves the per-cycle agent cap to daemon-config.json cycle_max_agents and
# its default, while an explicit limit, 0 (unbounded) included, still reaches the module as given.
#
# Hermetic: a copied driver in a mktemp tree, a fake HOME, and AUTOAGENT_PYTHON_BIN pointed at a bash
# stub that logs each call's argv — no python stage, helper, launcher or database is reached.

bats_require_minimum_version 1.5.0

# shellcheck disable=SC2154  # BATS_TEST_DIRNAME comes from bats
GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_DRIVER="${GA}/autoagent/daemon-cycle.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${REAL_DRIVER}" ]] || skip "daemon-cycle.sh not found: ${REAL_DRIVER}"
  local tmp
  tmp="$(mktemp -d -t daemon-cycle-agent-limit.XXXXXX)"
  WORK="$(cd -- "${tmp}" && pwd -P)"
  FAKE_HOME="${WORK}/home"
  REPORTS="${WORK}/reports"
  CALL_LOG="${WORK}/calls.log"
  OUT_JSON="${WORK}/cycle.json"
  mkdir -p -- "${FAKE_HOME}/.glass-atrium/hooks" "${WORK}/real/autoagent" "${WORK}/bin" "${REPORTS}"
  DRIVER="${WORK}/real/autoagent/daemon-cycle.sh"
  cp -p -- "${REAL_DRIVER}" "${DRIVER}"
  # the driver sources the interpreter resolver and the login helper from scripts/lib beside its own directory
  mkdir -p -- "${WORK}/real/scripts/lib"
  cp -p -- "${GA}/scripts/lib/ga-python.sh" "${GA}/scripts/lib/claude-auth-env.sh" "${WORK}/real/scripts/lib/"
  # existence only: the driver checks this file, the python stub never reads it
  : >"${WORK}/real/autoagent/daemon_cycle.py"
  # completion record, no re-arm marker → the backfill head stage is not pending and calls nothing
  : >"${REPORTS}/.unadjudicated-backfill-done"
  printf '%s\n' '{"patches": []}' >"${OUT_JSON}"
  cat >"${WORK}/bin/python-stub" <<'EOF'
#!/usr/bin/env bash
case " $* " in
  *" --out "*) printf 'cycle %s\n' "$*" >>"${STUB_CALL_LOG}" ;;
  *) printf 'py %s\n' "$*" >>"${STUB_CALL_LOG}" ;;
esac
exit 0
EOF
  printf '#!/usr/bin/env bash\nexit 1\n' >"${WORK}/bin/claude"
  chmod +x "${WORK}/bin/python-stub" "${WORK}/bin/claude"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# run_cycle_stage_only — the cycle stage alone; extra `NAME=value` pairs before `--` join the env.
run_cycle_stage_only() {
  local env_pairs=()
  while [[ $# -gt 0 && "$1" != "--" ]]; do
    env_pairs+=("$1")
    shift
  done
  if [[ $# -gt 0 ]]; then shift; fi
  : >"${CALL_LOG}"
  run env -u AUTOAGENT_CLAUDE_BIN -u DATABASE_URL -u ATRIUM_UPDATE_DB_NAME -u GA_SKIP_DB_SETUP \
    -u GA_DB_NAME -u GA_TARGET_HOME -u AUTOAGENT_DAEMON_LIMIT \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${WORK}/data-root" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    ATRIUM_APPLY_LOCK_LIB="${GA}/scripts/lib/apply-lock.sh" \
    AUTOAGENT_PYTHON_BIN="${WORK}/bin/python-stub" STUB_CALL_LOG="${CALL_LOG}" \
    PATH="${WORK}/bin:${PATH}" ${env_pairs[@]+"${env_pairs[@]}"} \
    bash "${DRIVER}" --cycle-only --out "${OUT_JSON}" "$@"
}

# cycle_calls — every cycle module call the last run made, one per line.
cycle_calls() {
  grep '^cycle ' "${CALL_LOG}" || true
}

@test "a bare run hands the cycle module no --limit" {
  run_cycle_stage_only --
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  local calls
  calls="$(cycle_calls)"
  [[ "${calls}" == "cycle "*" --out ${OUT_JSON}" && "${calls}" != *$'\n'* ]] || {
    echo "cycle calls: ${calls}"
    return 1
  }
  [[ "${calls}" != *"--limit"* ]] || { echo "cycle calls: ${calls}"; return 1; }
}

@test "--limit N reaches the cycle module as given, 0 included" {
  local given
  for given in 3 0; do
    run_cycle_stage_only -- --limit "${given}"
    [[ "${status}" -eq 0 ]] || { echo "--limit ${given}: ${output}"; return 1; }
    [[ "$(cycle_calls)" == *" --limit ${given}" ]] || {
      echo "--limit ${given} cycle calls: $(cycle_calls)"
      return 1
    }
    run_cycle_stage_only -- "--limit=${given}"
    [[ "${status}" -eq 0 ]] || { echo "--limit=${given}: ${output}"; return 1; }
    [[ "$(cycle_calls)" == *" --limit ${given}" ]] || {
      echo "--limit=${given} cycle calls: $(cycle_calls)"
      return 1
    }
  done
}

@test "AUTOAGENT_DAEMON_LIMIT reaches the cycle module, 0 included, and --limit wins over it" {
  local given
  for given in 4 0; do
    run_cycle_stage_only "AUTOAGENT_DAEMON_LIMIT=${given}" --
    [[ "${status}" -eq 0 ]] || { echo "env ${given}: ${output}"; return 1; }
    [[ "$(cycle_calls)" == *" --limit ${given}" ]] || {
      echo "env ${given} cycle calls: $(cycle_calls)"
      return 1
    }
  done
  run_cycle_stage_only AUTOAGENT_DAEMON_LIMIT=4 -- --limit 2
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(cycle_calls)" == *" --limit 2" ]] || { echo "cycle calls: $(cycle_calls)"; return 1; }
}

@test "an empty AUTOAGENT_DAEMON_LIMIT is no limit" {
  run_cycle_stage_only AUTOAGENT_DAEMON_LIMIT= --
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(cycle_calls)" == "cycle "* && "$(cycle_calls)" != *"--limit"* ]] || {
    echo "cycle calls: $(cycle_calls)"
    return 1
  }
}

@test "a limit that is not a non-negative integer stops the driver before the cycle module" {
  local bad
  for bad in "--limit=abc" "--limit=-1" "--limit=" "--limit=config"; do
    run_cycle_stage_only -- "${bad}"
    [[ "${status}" -eq 2 ]] || { echo "${bad}: status ${status}: ${output}"; return 1; }
    grep -qF 'FATAL: --limit must be a non-negative integer' <<<"${output}" || {
      echo "${bad}: ${output}"
      return 1
    }
    [[ -z "$(cycle_calls)" ]] || { echo "${bad}: the cycle module ran"; return 1; }
  done
  run_cycle_stage_only AUTOAGENT_DAEMON_LIMIT=abc --
  [[ "${status}" -eq 2 ]] || { echo "env abc: status ${status}: ${output}"; return 1; }
  [[ -z "$(cycle_calls)" ]] || { echo "env abc: the cycle module ran"; return 1; }
}
