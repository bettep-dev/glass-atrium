#!/usr/bin/env bats
# shellcheck disable=SC2016,SC2030,SC2031,SC2034,SC2154,SC2312,SC2329  # stub source text expands in the stub, not here; per-@test subshell env + engine globals read by the sourced lib; recorders invoked by it
# daemon-toggles.bats — the switch for the two launchd jobs that call Claude (autoagent-cycle, wiki-compile):
# `[daemon.<job>] enabled = false` keeps load_launchd_jobs from loading the job (settled bootout + deployed plist
# removed), and `glass-atrium daemons list|on|off <name>` reads and writes that key, then reloads. The core jobs
# (monitor, monitor-log-rotate, pg-backup) cannot be switched; a value other than true/false warns and stays on.
#
# Hermetic: launchctl is a PATH recorder, HOME (so LaunchAgents) and the reports dir are sandbox paths, the
# renderer is a recorder writing one plist per active job, and the daemon retirement is shadowed in-process.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

write_config() {
  cat >"${GA_CONFIG_TOML}" <<TOML
[meta]
timezone = "auto"

[daemon.monitor]
mode = "keepalive"

[daemon.monitor-log-rotate]
time = "02:30"

[daemon.pg-backup]
time = "02:30"

[daemon.autoagent-cycle]
time = "04:30"
$1

[daemon.wiki-compile]
time = "04:50"
$2

[remote_access]
enabled = false
TOML
}

setup() {
  [[ -f "${GA}/lib/ga-core.sh" ]] || skip "ga-core.sh not found: ${GA}/lib/ga-core.sh"
  SANDBOX="$(mktemp -d -t ga-daemon-toggles-bats.XXXXXX)"
  REC="${SANDBOX}/rec"
  mkdir -p "${SANDBOX}/bin" "${SANDBOX}/home/Library/LaunchAgents" "${SANDBOX}/rendered" "${SANDBOX}/reports"
  : >"${REC}"
  printf '#!/bin/bash\nprintf "launchctl %%s\\n" "$*" >>"%s"\n[[ "$1" != print ]]\n' "${REC}" >"${SANDBOX}/bin/launchctl"
  chmod +x "${SANDBOX}/bin/launchctl"
  export HOME="${SANDBOX}/home" GA_PLIST_OUT="${SANDBOX}/rendered" GA_CONFIG_TOML="${SANDBOX}/config.toml"
  export GA_DATA_ROOT="${SANDBOX}/data" AUTOAGENT_REPORTS_DIR="${SANDBOX}/reports" GA_PG_SOCKET="${SANDBOX}"
  export GA_LAUNCHD_SETTLE_TIMEOUT_SECS=1
  unset ATRIUM_CONFIG_TOML
  write_config "" ""
  trap - ERR
  # shellcheck source=/dev/null
  source "${GA}/lib/ga-core.sh"
  ga_init_env "${GA}"
  DRY_RUN=false
  export PATH="${SANDBOX}/bin:${PATH}"
  render_plists() {
    local job
    printf 'render\n' >>"${REC}"
    for job in "${LAUNCHD_JOBS[@]}"; do : >"${RENDERED_PLIST_DIR}/${LAUNCHD_LABEL_PREFIX}.${job}.plist"; done
  }
  retire_launchd_jobs_or_warn() { :; }
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

bootstraps_of() { grep -c "^launchctl bootstrap .*${LAUNCHD_LABEL_PREFIX}\.$1\.plist$" "${REC}" || true; }

@test "the stock config (no enabled key) loads every active job" {
  run reload_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(grep -c '^launchctl bootstrap ' "${REC}")" -eq "${#LAUNCHD_JOBS[@]}" ]] || { cat "${REC}"; return 1; }
  [[ "${output}" == *"(0 switched off)"* ]] || { echo "${output}"; return 1; }
}

@test "enabled = false skips the job: booted out, deployed plist removed, the rest still load" {
  write_config "enabled = false" ""
  : >"${LAUNCH_AGENTS}/${LAUNCHD_LABEL_PREFIX}.autoagent-cycle.plist"
  run reload_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(bootstraps_of autoagent-cycle)" -eq 0 ]] || { cat "${REC}"; return 1; }
  [[ "$(bootstraps_of wiki-compile)" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ "$(grep -c '^launchctl bootstrap ' "${REC}")" -eq $((${#LAUNCHD_JOBS[@]} - 1)) ]] || { cat "${REC}"; return 1; }
  grep -q "^launchctl bootout gui/[0-9]*/${LAUNCHD_LABEL_PREFIX}.autoagent-cycle$" "${REC}" || { cat "${REC}"; return 1; }
  [[ ! -e "${LAUNCH_AGENTS}/${LAUNCHD_LABEL_PREFIX}.autoagent-cycle.plist" ]] || { echo "deployed plist left behind"; return 1; }
  [[ "${output}" == *"skip: ${LAUNCHD_LABEL_PREFIX}.autoagent-cycle switched off"* ]] || { echo "${output}"; return 1; }
}

@test "a value other than true/false warns and keeps the job on (fail-safe)" {
  write_config "" 'enabled = "nope"'
  run reload_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(bootstraps_of wiki-compile)" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ "${output}" == *"[daemon.wiki-compile] enabled = 'nope' is neither true nor false"* ]] || { echo "${output}"; return 1; }
}

@test "the switch is read only for the two Claude-calling jobs — a core job ignores enabled = false" {
  printf '[daemon.monitor]\nmode = "keepalive"\nenabled = false\n\n[daemon.pg-backup]\ntime = "02:30"\nenabled = false\n' >"${GA_CONFIG_TOML}"
  run ga_daemon_is_enabled monitor
  [[ "${status}" -eq 0 ]] || { echo "monitor read as off"; return 1; }
  run ga_daemon_is_enabled pg-backup
  [[ "${status}" -eq 0 ]] || { echo "pg-backup read as off"; return 1; }
}

@test "daemons list shows each job's switch, and the core jobs as always-on" {
  write_config "enabled = false" "enabled = true"
  run ga_daemons_main list
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"autoagent-cycle      off        calls Claude daily at 04:30"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"wiki-compile         on         calls Claude daily at 04:50"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"monitor              always-on"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"pg-backup            always-on"* ]] || { echo "${output}"; return 1; }
  [[ ! -s "${REC}" ]] || { cat "${REC}"; return 1; }
}

@test "daemons off writes enabled = false into that stanza only, then reloads without the job" {
  run ga_daemons_main off wiki-compile
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(ATRIUM_CONFIG_TOML="${GA_CONFIG_TOML}" atrium_toml_get '[daemon.wiki-compile]' enabled)" == false ]] || { cat "${GA_CONFIG_TOML}"; return 1; }
  [[ -z "$(ATRIUM_CONFIG_TOML="${GA_CONFIG_TOML}" atrium_toml_get '[daemon.autoagent-cycle]' enabled)" ]] || { cat "${GA_CONFIG_TOML}"; return 1; }
  [[ "$(ATRIUM_CONFIG_TOML="${GA_CONFIG_TOML}" atrium_toml_get '[daemon.wiki-compile]' time)" == "04:50" ]] || { cat "${GA_CONFIG_TOML}"; return 1; }
  [[ "$(ATRIUM_CONFIG_TOML="${GA_CONFIG_TOML}" atrium_toml_get '[remote_access]' enabled)" == false ]] || { cat "${GA_CONFIG_TOML}"; return 1; }
  [[ "$(head -1 "${REC}")" == render ]] || { cat "${REC}"; return 1; }
  [[ "$(bootstraps_of wiki-compile)" -eq 0 ]] || { cat "${REC}"; return 1; }
  [[ "$(bootstraps_of autoagent-cycle)" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ "$(grep -c '^enabled = ' "${GA_CONFIG_TOML}")" -eq 2 ]] || { cat "${GA_CONFIG_TOML}"; return 1; }
}

@test "daemons on replaces an existing enabled = false in place" {
  write_config "enabled = false" ""
  run ga_daemons_main on autoagent-cycle
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(ATRIUM_CONFIG_TOML="${GA_CONFIG_TOML}" atrium_toml_get '[daemon.autoagent-cycle]' enabled)" == true ]] || { cat "${GA_CONFIG_TOML}"; return 1; }
  [[ "$(grep -c '^enabled = true$' "${GA_CONFIG_TOML}")" -eq 1 ]] || { cat "${GA_CONFIG_TOML}"; return 1; }
  [[ "$(bootstraps_of autoagent-cycle)" -eq 1 ]] || { cat "${REC}"; return 1; }
}

@test "daemons refuses a core job or an unknown name, touching neither config.toml nor launchd" {
  local before name
  before="$(cat "${GA_CONFIG_TOML}")"
  for name in monitor pg-backup monitor-log-rotate bogus ""; do
    run ga_daemons_main off "${name}"
    [[ "${status}" -eq 2 ]] || { echo "${name}: ${status} ${output}"; return 1; }
    [[ "${output}" == *"cannot be switched"* ]] || { echo "${output}"; return 1; }
  done
  run ga_daemons_main frobnicate
  [[ "${status}" -eq 2 && "${output}" == *"usage: glass-atrium daemons"* ]] || { echo "${output}"; return 1; }
  [[ "$(cat "${GA_CONFIG_TOML}")" == "${before}" ]] || { echo "config changed"; return 1; }
  [[ ! -s "${REC}" ]] || { cat "${REC}"; return 1; }
}

@test "daemons off fails without writing when config.toml has no stanza for the job" {
  printf '[meta]\ntimezone = "auto"\n' >"${GA_CONFIG_TOML}"
  run ga_daemons_main off wiki-compile
  [[ "${status}" -eq 1 ]] || { echo "${status} ${output}"; return 1; }
  [[ "$(cat "${GA_CONFIG_TOML}")" == $'[meta]\ntimezone = "auto"' ]] || { cat "${GA_CONFIG_TOML}"; return 1; }
  [[ -z "$(find "${SANDBOX}" -maxdepth 1 -name '.config.toml.*')" ]] || { echo "temp file left"; return 1; }
  [[ ! -s "${REC}" ]] || { cat "${REC}"; return 1; }
}

@test "daemons reports a saved-but-not-applied setting when the reload is refused" {
  mkdir -p "${SANDBOX}/reports/.apply-lock"
  printf '%s\n' "$$" >"${SANDBOX}/reports/.apply-lock/pid"
  run ga_daemons_main off autoagent-cycle
  [[ "${status}" -eq 1 ]] || { echo "${status} ${output}"; return 1; }
  [[ "${output}" == *"the setting is saved, but the launchd reload failed"* ]] || { echo "${output}"; return 1; }
  [[ "$(ATRIUM_CONFIG_TOML="${GA_CONFIG_TOML}" atrium_toml_get '[daemon.autoagent-cycle]' enabled)" == false ]] || { cat "${GA_CONFIG_TOML}"; return 1; }
}

@test "glass-atrium routes the daemons subcommand to the switch (usage error exits 2)" {
  run bash "${GA}/glass-atrium" daemons frobnicate
  [[ "${status}" -eq 2 && "${output}" == *"usage: glass-atrium daemons"* ]] || { echo "${status} ${output}"; return 1; }
}
