#!/usr/bin/env bats
# shellcheck disable=SC2016,SC2030,SC2031,SC2034,SC2154,SC2312,SC2329  # stub source text expands in the stub, not here; per-@test subshell env + engine globals read by the sourced lib; shadows invoked by it
# systemd-units.bats — the Linux form of the launchd jobs: scripts/render-systemd-units.sh renders one user
# service per active job plus a daily timer per scheduled job, and lib/ga-systemd.sh loads, switches and tears them
# down through the same entry points the launchd hosts use (reload-launchd, daemons on|off, uninstall).
#
# Hermetic: systemctl and launchctl are PATH recorders, HOME / XDG_CONFIG_HOME (so the user unit dir), the
# rendered dirs, config.toml and the reports dir are sandbox paths; GA_SCHEDULER pins the backend so the suite
# runs the same on macOS and Linux. No real systemd user instance is reached.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
RENDERER="${GA}/scripts/render-systemd-units.sh"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

# config.toml.example rendered for home $1 (the render_config substitution), timezone pinned
write_config() {
  sed -e "s|\${HOME}|$1|g" -e 's|^timezone = .*|timezone = "Etc/UTC"|' "${GA}/config.toml.example" >"${GA_CONFIG_TOML}"
}

setup() {
  [[ -f "${GA}/lib/ga-core.sh" ]] || skip "ga-core.sh not found: ${GA}/lib/ga-core.sh"
  [[ -f "${RENDERER}" ]] || skip "renderer not found: ${RENDERER}"
  SANDBOX="$(mktemp -d -t ga-systemd-bats.XXXXXX)"
  REC="${SANDBOX}/rec"
  mkdir -p "${SANDBOX}/bin" "${SANDBOX}/home" "${SANDBOX}/reports"
  : >"${REC}"
  # systemctl recorder: SYSTEMCTL_FAIL_ON=<verb> makes that verb fail
  printf '#!/bin/bash\nprintf "systemctl %%s\\n" "$*" >>"%s"\n[[ "$2" != "${SYSTEMCTL_FAIL_ON:-}" ]]\n' "${REC}" >"${SANDBOX}/bin/systemctl"
  printf '#!/bin/bash\nprintf "launchctl %%s\\n" "$*" >>"%s"\n' "${REC}" >"${SANDBOX}/bin/launchctl"
  chmod +x "${SANDBOX}/bin/systemctl" "${SANDBOX}/bin/launchctl"
  export HOME="${SANDBOX}/home" XDG_CONFIG_HOME="${SANDBOX}/home/.config"
  export GA_DATA_ROOT="${HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${SANDBOX}/reports" GA_PG_SOCKET="${SANDBOX}"
  export GA_CONFIG_TOML="${SANDBOX}/config.toml" GA_PLIST_OUT="${SANDBOX}/rendered/launchd"
  export GA_SYSTEMD_OUT="${SANDBOX}/rendered/systemd" GA_SKIP_DEP_PROBE=1 GA_SCHEDULER=systemd
  unset ATRIUM_CONFIG_TOML
  write_config "${HOME}"
  trap - ERR
  # shellcheck source=/dev/null
  source "${GA}/lib/ga-core.sh"
  ga_init_env "${GA}"
  DRY_RUN=false
  export PATH="${SANDBOX}/bin:${PATH}"
  UNIT_DIR="${SYSTEMD_USER_DIR}"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

calls() { grep -c -- "^systemctl --user $1\$" "${REC}" || true; }

@test "the renderer writes a service per active job and a timer per daily job, from config.toml" {
  run bash "${RENDERER}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  local job
  for job in "${LAUNCHD_JOBS[@]}"; do
    [[ -f "${GA_SYSTEMD_OUT}/glass-atrium-${job}.service" ]] || { ls "${GA_SYSTEMD_OUT}"; return 1; }
  done
  [[ ! -e "${GA_SYSTEMD_OUT}/glass-atrium-monitor.timer" ]] || { echo "the resident monitor got a timer"; return 1; }
  grep -qx 'Type=simple' "${GA_SYSTEMD_OUT}/glass-atrium-monitor.service" || return 1
  grep -qx 'Restart=on-failure' "${GA_SYSTEMD_OUT}/glass-atrium-monitor.service" || return 1
  grep -qx 'WantedBy=default.target' "${GA_SYSTEMD_OUT}/glass-atrium-monitor.service" || return 1
  grep -qx 'OnCalendar=\*-\*-\* 04:30:00' "${GA_SYSTEMD_OUT}/glass-atrium-autoagent-cycle.timer" || return 1
  grep -qx 'OnCalendar=\*-\*-\* 04:50:00' "${GA_SYSTEMD_OUT}/glass-atrium-wiki-compile.timer" || return 1
  grep -qx 'OnCalendar=\*-\*-\* 02:30:00' "${GA_SYSTEMD_OUT}/glass-atrium-pg-backup.timer" || return 1
  grep -qx 'Type=oneshot' "${GA_SYSTEMD_OUT}/glass-atrium-pg-backup.service" || return 1
  grep -qx "Environment=\"HOME=${HOME}\"" "${GA_SYSTEMD_OUT}/glass-atrium-autoagent-cycle.service" || return 1
  grep -qx "ExecStart=\"/bin/bash\" \"-l\" \"-c\" \"bash ${HOME}/.glass-atrium/autoagent/daemon-cycle.sh\"" \
    "${GA_SYSTEMD_OUT}/glass-atrium-autoagent-cycle.service" || { cat "${GA_SYSTEMD_OUT}/glass-atrium-autoagent-cycle.service"; return 1; }
  ! grep -q '@[A-Z_]*@' "${GA_SYSTEMD_OUT}"/* || { grep '@[A-Z_]*@' "${GA_SYSTEMD_OUT}"/*; return 1; }
  [[ ! -s "${REC}" ]] || { echo "the renderer reached systemctl"; cat "${REC}"; return 1; }
}

@test "the renderer roster mirrors LAUNCHD_JOBS" {
  local rendered
  rendered="$(sed -n '/^readonly -a JOBS=(/,/^)/{/^  /p;}' "${RENDERER}" | tr -d ' ')"
  [[ "${rendered}" == "$(printf '%s\n' "${LAUNCHD_JOBS[@]}")" ]] || { echo "${rendered}"; return 1; }
}

@test "a foreign-user render carries only the target user's paths" {
  write_config "/home/ga-fake-user"
  run bash "${RENDERER}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  ! grep -lF "${HOME}" "${GA_SYSTEMD_OUT}"/* || return 1
  grep -q '/home/ga-fake-user/.glass-atrium/monitor/dist/server/main.js' "${GA_SYSTEMD_OUT}/glass-atrium-monitor.service" || return 1
}

@test "every job log but the monitor's sits in the owner-only data-root log dir, none in /tmp" {
  # a home outside /tmp, so a /tmp path in a unit can only be a log sink (the sandbox home is under the temp dir)
  write_config "/home/ga-fake-user"
  run bash "${RENDERER}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  local unit path n=0
  for unit in "${GA_SYSTEMD_OUT}"/glass-atrium-*.service; do
    [[ "${unit}" == *glass-atrium-monitor.service ]] && continue # the monitor logs to [paths].log_root
    while IFS= read -r path; do
      n=$((n + 1))
      [[ "${path}" == "/home/ga-fake-user/.glass-atrium/logs/"* ]] || { echo "${unit##*/}: ${path}"; return 1; }
    done < <(sed -n -e 's/^StandardOutput=append://p' -e 's/^StandardError=append://p' "${unit}")
  done
  [[ "${n}" -eq 8 ]] || { echo "read ${n} log paths"; return 1; }
  grep -qx 'StandardOutput=append:/home/ga-fake-user/.claude/logs/monitor.out.log' \
    "${GA_SYSTEMD_OUT}/glass-atrium-monitor.service" || { cat "${GA_SYSTEMD_OUT}/glass-atrium-monitor.service"; return 1; }
  run grep -l '/tmp/' "${GA_SYSTEMD_OUT}"/glass-atrium-*.service
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
}

@test "the wiki daemon-cycle append goes to the data-root log dir, which the command creates first" {
  run bash "${RENDERER}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  local unit="${GA_SYSTEMD_OUT}/glass-atrium-wiki-compile.service" logs="${HOME}/.glass-atrium/logs"
  grep -qF "(umask 077 && mkdir -p '${logs}'); ${HOME}/.glass-atrium/scripts/wiki-daemon-cycle.sh >> '${logs}/wiki-daemon-loop.log' 2>&1\"" \
    "${unit}" || { cat "${unit}"; return 1; }
}

@test "loading the units creates the log dir 0700 first, and refuses a symlinked one" {
  bash "${RENDERER}" 2>/dev/null
  render_plists() { :; }
  local logs="${HOME}/.glass-atrium/logs"
  [[ ! -e "${logs}" ]] || { echo "the log dir exists before the load"; return 1; }
  LOAD_LAUNCHD=true
  run load_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ -d "${logs}" && ! -L "${logs}" ]] || { ls -la "${HOME}/.glass-atrium"; return 1; }
  # shellcheck disable=SC2012  # one known dir: the mode column is the value under test, portable across BSD and GNU
  [[ "$(ls -ld "${logs}" | cut -c1-10)" == "drwx------" ]] || { ls -ld "${logs}"; return 1; }

  rmdir "${logs}"
  mkdir -p "${SANDBOX}/elsewhere"
  ln -s "${SANDBOX}/elsewhere" "${logs}"
  : >"${REC}"
  run load_launchd_jobs
  [[ "${status}" -ne 0 ]] || { echo "a symlinked log dir was accepted"; return 1; }
  [[ "${output}" == *"is a symlink"* ]] || { echo "${output}"; return 1; }
  [[ ! -s "${REC}" ]] || { cat "${REC}"; return 1; }
}

@test "percent and dollar signs in a configured path are written so systemd takes them literally" {
  sed -i.bak -e 's|^root = .*|root = "/opt/ga%x/$y"|' "${GA_CONFIG_TOML}"
  run bash "${RENDERER}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  grep -qF 'ExecStart="/bin/bash" "/opt/ga%%x/$$y/scripts/monitor-log-rotate.sh"' \
    "${GA_SYSTEMD_OUT}/glass-atrium-monitor-log-rotate.service" || { cat "${GA_SYSTEMD_OUT}/glass-atrium-monitor-log-rotate.service"; return 1; }
}

@test "a job with neither keepalive nor a valid time fails the render with exit 4" {
  sed -i.bak -e 's|^time = "04:30"|time = "25:00"|' "${GA_CONFIG_TOML}"
  run bash "${RENDERER}"
  [[ "${status}" -eq 4 ]] || { echo "${status} ${output}"; return 1; }
}

@test "the scheduler is chosen from the host: Linux without launchctl → systemd, launchctl present → launchd" {
  local stub="${SANDBOX}/only"
  mkdir -p "${stub}"
  printf '#!/bin/bash\necho "${FAKE_UNAME}"\n' >"${stub}/uname"
  chmod +x "${stub}/uname"
  unset GA_SCHEDULER
  [[ "$(FAKE_UNAME=Linux PATH="${stub}" ga_scheduler)" == systemd ]] || return 1
  [[ "$(FAKE_UNAME=Darwin PATH="${stub}" ga_scheduler)" == launchd ]] || return 1
  cp "${SANDBOX}/bin/launchctl" "${stub}/launchctl"
  [[ "$(FAKE_UNAME=Linux PATH="${stub}" ga_scheduler)" == launchd ]] || return 1
  [[ "$(GA_SCHEDULER=systemd FAKE_UNAME=Darwin PATH="${stub}" ga_scheduler)" == systemd ]] || return 1
}

@test "reload-launchd on a systemd host deploys the units and enables + restarts each job" {
  run reload_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  local job
  for job in "${LAUNCHD_JOBS[@]}"; do
    [[ -f "${UNIT_DIR}/glass-atrium-${job}.service" ]] || { ls -la "${UNIT_DIR}"; return 1; }
  done
  [[ "$(calls daemon-reload)" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ "$(calls 'enable glass-atrium-monitor.service')" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ "$(calls 'restart glass-atrium-monitor.service')" -eq 1 ]] || { cat "${REC}"; return 1; }
  for job in monitor-log-rotate pg-backup autoagent-cycle wiki-compile; do
    [[ -f "${UNIT_DIR}/glass-atrium-${job}.timer" ]] || return 1
    [[ "$(calls "enable glass-atrium-${job}.timer")" -eq 1 ]] || { cat "${REC}"; return 1; }
    [[ "$(calls "restart glass-atrium-${job}.timer")" -eq 1 ]] || { cat "${REC}"; return 1; }
  done
  ! grep -q '^launchctl ' "${REC}" || { cat "${REC}"; return 1; }
  [[ "${output}" == *"5/5 systemd jobs loaded (0 switched off)"* ]] || { echo "${output}"; return 1; }
}

@test "daemons off on a systemd host disables the job's timer, stops it and removes its deployed units" {
  run reload_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  : >"${REC}"
  run ga_daemons_main off autoagent-cycle
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(ATRIUM_CONFIG_TOML="${GA_CONFIG_TOML}" atrium_toml_get '[daemon.autoagent-cycle]' enabled)" == false ]] || return 1
  [[ "$(calls 'disable --now glass-atrium-autoagent-cycle.timer')" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ "$(calls 'stop glass-atrium-autoagent-cycle.service')" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ "$(calls 'enable glass-atrium-autoagent-cycle.timer')" -eq 0 ]] || { cat "${REC}"; return 1; }
  [[ ! -e "${UNIT_DIR}/glass-atrium-autoagent-cycle.service" && ! -e "${UNIT_DIR}/glass-atrium-autoagent-cycle.timer" ]] \
    || { ls "${UNIT_DIR}"; return 1; }
  [[ "$(calls 'enable glass-atrium-wiki-compile.timer')" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ "${output}" == *"skip: glass-atrium-autoagent-cycle switched off"* ]] || { echo "${output}"; return 1; }

  : >"${REC}"
  run ga_daemons_main on autoagent-cycle
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(calls 'enable glass-atrium-autoagent-cycle.timer')" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ -f "${UNIT_DIR}/glass-atrium-autoagent-cycle.timer" ]] || return 1
}

@test "a failed enable exits 23 and units that were never rendered exit 22" {
  export SYSTEMCTL_FAIL_ON=enable
  run reload_launchd_jobs
  unset SYSTEMCTL_FAIL_ON
  [[ "${status}" -eq 23 ]] || { echo "${status} ${output}"; return 1; }
  [[ "${output}" == *"enable/restart failed"* ]] || { echo "${output}"; return 1; }

  render_plists() { :; }
  if ga_guard_path "${GA_SYSTEMD_OUT}"; then rm -rf -- "${GA_SYSTEMD_OUT:?}"; fi
  LOAD_LAUNCHD=true
  run load_launchd_jobs
  [[ "${status}" -eq 22 ]] || { echo "${status} ${output}"; return 1; }
}

@test "--dry-run reports what would load and never calls systemctl" {
  bash "${RENDERER}" 2>/dev/null
  LOAD_LAUNCHD=true DRY_RUN=true
  run load_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"would enable glass-atrium-wiki-compile"* ]] || { echo "${output}"; return 1; }
  [[ ! -s "${REC}" ]] || { cat "${REC}"; return 1; }
}

@test "uninstall on a systemd host disables every job, removes the deployed units and reloads once" {
  run reload_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  : >"${REC}"
  is_sandbox_target() { printf 'no\n'; }
  run unload_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(calls 'disable --now glass-atrium-monitor.service')" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ "$(calls 'disable --now glass-atrium-pg-backup.timer')" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ "$(calls daemon-reload)" -eq 1 ]] || { cat "${REC}"; return 1; }
  [[ -z "$(find "${UNIT_DIR}" -name 'glass-atrium-*')" ]] || { ls "${UNIT_DIR}"; return 1; }
  [[ -f "${GA_SYSTEMD_OUT}/glass-atrium-monitor.service" ]] || { echo "the rendered units were removed"; return 1; }
}

@test "uninstall from a sandboxed home leaves the systemd user manager alone" {
  run unload_launchd_jobs
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"sandbox target"* ]] || { echo "${output}"; return 1; }
  [[ ! -s "${REC}" ]] || { cat "${REC}"; return 1; }
}
