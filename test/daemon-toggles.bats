#!/usr/bin/env bats
# shellcheck disable=SC2016,SC2030,SC2031,SC2034,SC2154,SC2312,SC2329  # stub source text expands in the stub, not here; per-@test subshell env + engine globals read by the sourced lib; recorders invoked by it
# daemon-toggles.bats — the switch for the two launchd jobs that call Claude (autoagent-cycle, wiki-compile):
# `[daemon.<job>] enabled = false` keeps load_launchd_jobs from loading the job (settled bootout + deployed plist
# removed), and `glass-atrium daemons list|on|off <name>` reads and writes that key, then reloads. The core jobs
# (monitor, monitor-log-rotate, pg-backup) cannot be switched; a value other than true/false warns and stays on.
# `daemons list` shows each job's switch beside whether launchd has it loaded (n/a where launchctl is absent).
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
  # `launchctl list` prints ${SANDBOX}/listing when present (the loaded jobs) and fails when ${SANDBOX}/list-fails exists
  printf '#!/bin/bash\nprintf "launchctl %%s\\n" "$*" >>"%s"\nif [[ "$1" == list ]]; then [[ -e "%s/list-fails" ]] && exit 1; [[ -f "%s/listing" ]] && cat "%s/listing"; exit 0; fi\n[[ "$1" != print ]]\n' \
    "${REC}" "${SANDBOX}" "${SANDBOX}" "${SANDBOX}" >"${SANDBOX}/bin/launchctl"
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

# loaded_listing <job>... — a `launchctl list` table (PID, status, label) with each named job loaded
loaded_listing() {
  local job
  printf 'PID\tStatus\tLabel\n' >"${SANDBOX}/listing"
  for job in "$@"; do printf -- '-\t0\t%s.%s\n' "${LAUNCHD_LABEL_PREFIX}" "${job}" >>"${SANDBOX}/listing"; done
}

@test "daemons list shows each job's switch, and the core jobs as always-on" {
  write_config "enabled = false" "enabled = true"
  run ga_daemons_main list
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"autoagent-cycle      off        not loaded  calls Claude daily at 04:30"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"wiki-compile         on         not loaded  calls Claude daily at 04:50"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"monitor              always-on"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"pg-backup            always-on"* ]] || { echo "${output}"; return 1; }
  # read-only: `launchctl list` once, nothing that changes the domain
  [[ "$(cat "${REC}")" == "launchctl list" ]] || { cat "${REC}"; return 1; }
}

@test "daemons list shows the loaded state beside the switch and names each mismatch" {
  write_config "enabled = false" ""
  loaded_listing autoagent-cycle monitor
  run ga_daemons_main list
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"autoagent-cycle      off        loaded      calls Claude daily at 04:30"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"wiki-compile         on         not loaded  calls Claude daily at 04:50"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"monitor              always-on  loaded      core job, cannot be switched off"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"pg-backup            always-on  not loaded  core job"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"Switched off but still loaded: autoagent-cycle — run 'glass-atrium reload-launchd' to unload."* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"On but not loaded: monitor-log-rotate pg-backup wiki-compile — run 'glass-atrium reload-launchd' to load."* ]] \
    || { echo "${output}"; return 1; }
  [[ "$(cat "${REC}")" == "launchctl list" ]] || { cat "${REC}"; return 1; }
}

@test "daemons list degrades to the switches alone when launchctl is absent or cannot list" {
  write_config "enabled = false" ""
  : >"${SANDBOX}/list-fails"
  run ga_daemons_main list
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"autoagent-cycle      off        n/a         calls Claude daily at 04:30"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"LAUNCHD n/a: launchctl is not available here"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *"loaded"* ]] || { echo "${output}"; return 1; }

  # no launchctl on PATH at all (Linux): only awk is needed to read config.toml
  mkdir -p "${SANDBOX}/nolaunchctl"
  ln -s "$(command -v awk)" "${SANDBOX}/nolaunchctl/awk"
  : >"${REC}"
  PATH="${SANDBOX}/nolaunchctl" run ga_daemons_main list
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"wiki-compile         on         n/a         calls Claude daily at 04:50"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"LAUNCHD n/a"* ]] || { echo "${output}"; return 1; }
  [[ ! -s "${REC}" ]] || { cat "${REC}"; return 1; }
}

@test "daemons list surfaces a switch value that is neither true nor false (the job stays on)" {
  write_config "" 'enabled = "nope"'
  run --separate-stderr ga_daemons_main list
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"wiki-compile         on         not loaded  calls Claude daily at 04:50"* ]] || { echo "${output}"; return 1; }
  [[ "${stderr}" == "daemons: warn : [daemon.wiki-compile] enabled = 'nope' is neither true nor false — wiki-compile stays on" ]] \
    || { echo "stderr: ${stderr}"; return 1; }
  [[ "${output}" != *"warn"* ]] || { echo "${output}"; return 1; }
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

@test "the entry point's newline IFS keeps the usage and refusal messages on one line" {
  # glass-atrium runs with IFS=$'\n\t' — a bare "${array[*]}" would put each name on its own line
  run bash "${GA}/glass-atrium" daemons frobnicate
  [[ "${status}" -eq 2 ]] || { echo "${status} ${output}"; return 1; }
  [[ "${lines[0]}" == "usage: glass-atrium daemons [list | on <name> | off <name>]   (names: autoagent-cycle wiki-compile)" ]] \
    || { echo "${output}"; return 1; }
  run bash "${GA}/glass-atrium" daemons off monitor
  [[ "${status}" -eq 2 ]] || { echo "${status} ${output}"; return 1; }
  [[ "${lines[0]}" == "daemons: 'monitor' cannot be switched — only the jobs that call Claude can: autoagent-cycle wiki-compile" ]] \
    || { echo "${output}"; return 1; }
}

@test "daemons list runs under the entry point's strict mode with a switched-off job and a bad value" {
  write_config "enabled = false" 'enabled = "nope"'
  loaded_listing monitor
  run bash "${GA}/glass-atrium" daemons list
  [[ "${status}" -eq 0 ]] || { echo "${status} ${output}"; return 1; }
  [[ "${output}" == *"autoagent-cycle      off        not loaded"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"wiki-compile         on         not loaded"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"daemons: warn : [daemon.wiki-compile] enabled = 'nope'"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"On but not loaded: monitor-log-rotate pg-backup wiki-compile —"* ]] || { echo "${output}"; return 1; }
}

@test "a dry run counts only the jobs it would load, not the switched-off ones" {
  write_config "enabled = false" "enabled = false"
  render_plists
  : >"${REC}"
  DRY_RUN=true LOAD_LAUNCHD=true
  run load_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  local want=$((${#LAUNCHD_JOBS[@]} - 2))
  [[ "${output}" == *"would load ${want}/${#LAUNCHD_JOBS[@]} jobs (2 switched off, no launchctl invoked)"* ]] || { echo "${output}"; return 1; }
  [[ "$(grep -c 'dry-run: would load ' <<<"${output}")" -eq "${want}" ]] || { echo "${output}"; return 1; }
  [[ ! -s "${REC}" ]] || { cat "${REC}"; return 1; }
}
