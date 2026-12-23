# shellcheck shell=bash
# shellcheck disable=SC2154  # references shared globals (LAUNCHD_JOBS/SYSTEMD_RENDERER/RENDERED_SYSTEMD_DIR/SYSTEMD_USER_DIR/SYSTEMD_UNIT_PREFIX/CONFIG_TOML/BOOTSTRAP_EXIT_*/DRY_RUN/LOAD_LAUNCHD) assigned by ga_init_env in ga-env.sh
# Glass Atrium — systemd user-unit render + load/unload lifecycle for Linux hosts. Sourced in-process by lib/ga-core.sh;
# no file-scope strict mode / traps (owned by the entry point).
#
# The launchd entry points in ga-launchd.sh (render_plists, load_launchd_jobs, unload_launchd_jobs) hand over to
# the functions here when ga_scheduler answers systemd, so reload-launchd, `daemons on|off`, --load-launchd, the menu
# Install and uninstall all reach the same roster, the same [daemon.<job>] enabled switch and the same exit codes.

# ga_scheduler — the service manager that runs the jobs: launchd or systemd (stdout verdict, always exits 0).
# GA_SCHEDULER=launchd|systemd pins it. Otherwise a Linux host without launchctl on PATH uses systemd, and every other
# host (macOS, or a Linux test run that puts a launchctl stand-in on PATH) keeps launchd.
ga_scheduler() {
  case "${GA_SCHEDULER:-auto}" in
    launchd | systemd)
      printf '%s\n' "${GA_SCHEDULER}"
      return 0
      ;;
    auto) ;;
    *) log "  warn : GA_SCHEDULER='${GA_SCHEDULER}' is neither launchd nor systemd — choosing automatically" ;;
  esac
  if [[ "$(uname -s 2>/dev/null)" == "Linux" ]] && ! command -v launchctl >/dev/null 2>&1; then
    printf 'systemd\n'
  else
    printf 'launchd\n'
  fi
}

# is_systemd_scheduler — 0 when the jobs run under systemd user units.
is_systemd_scheduler() {
  # shellcheck disable=SC2312  # ga_scheduler always exits 0; its stdout is the verdict
  [[ "$(ga_scheduler)" == "systemd" ]]
}

# render_systemd_units — file-write only (never systemctl): the unit files for the active roster, from config.toml.
render_systemd_units() {
  if "${DRY_RUN}"; then
    log "dry-run: skipping systemd unit render (file-write step)"
    return 0
  fi
  [[ -f "${SYSTEMD_RENDERER}" ]] || die "systemd unit renderer missing: ${SYSTEMD_RENDERER}"
  GA_CONFIG_TOML="${CONFIG_TOML}" GA_SYSTEMD_OUT="${RENDERED_SYSTEMD_DIR}" bash "${SYSTEMD_RENDERER}" \
    || die "systemd unit render failed — exit codes: 3=config 4=key 6=path-leak"
}

# systemctl_user — one `systemctl --user` call, stdio detached; the rc is systemctl's.
systemctl_user() {
  systemctl --user "$@" </dev/null >/dev/null 2>&1
}

# systemd_job_activation — the unit that starts job $1: its .timer when one is rendered or deployed, else its .service.
systemd_job_activation() {
  local unit="${SYSTEMD_UNIT_PREFIX}-$1"
  if [[ -f "${RENDERED_SYSTEMD_DIR}/${unit}.timer" || -f "${SYSTEMD_USER_DIR}/${unit}.timer" ]]; then
    printf '%s.timer\n' "${unit}"
  else
    printf '%s.service\n' "${unit}"
  fi
}

# systemd_units_listing — one read-only `systemctl --user list-units` over this install's units (a line per unit
# systemd holds: UNIT LOAD ACTIVE SUB DESCRIPTION), ending in the line `#probed` when the user manager answered.
# No systemctl, or no user manager for this login, prints nothing. Always exits 0: the verdict rides out as text,
# so a caller's `$( )` never ends in a failing command.
systemd_units_listing() {
  command -v systemctl >/dev/null 2>&1 || return 0
  if systemctl --user list-units --all --plain --no-legend --no-pager "${SYSTEMD_UNIT_PREFIX}-*" </dev/null 2>/dev/null; then
    printf '%s\n' '#probed'
  fi
  return 0
}

# systemd_job_is_loaded — 0 when the unit that starts job $1 (systemd_job_activation: its timer, or the monitor's
# service) is active in the listing $2 from systemd_units_listing — an armed timer or a running service, the state
# load_systemd_jobs leaves a job in. A failed unit's line opens with a status mark on some systemd versions, so the
# unit name is taken from the first or second field.
systemd_job_is_loaded() {
  local activation
  activation="$(systemd_job_activation "$1")"
  awk -v u="${activation}" '
    $1 == u && $3 == "active" { found = 1 }
    $2 == u && $4 == "active" { found = 1 }
    END { exit found ? 0 : 1 }
  ' <<<"$2"
}

# systemd_stop_job — disable + stop job $1 (its timer and its service); a unit that is not loaded is a no-op.
systemd_stop_job() {
  local unit="${SYSTEMD_UNIT_PREFIX}-$1" activation
  activation="$(systemd_job_activation "$1")"
  # shellcheck disable=SC2310  # a unit systemd does not know is the already-off state
  systemctl_user disable --now "${activation}" || true
  if [[ "${activation}" == *.timer ]]; then
    # shellcheck disable=SC2310  # a service that is not running is the already-off state
    systemctl_user stop "${unit}.service" || true
  fi
}

# delete_systemd_units — remove job $1's deployed unit copies (regenerable copies of the rendered files, so `rm -f`
# fits); returns 0 only when at least one copy was removed.
delete_systemd_units() {
  local unit="${SYSTEMD_UNIT_PREFIX}-$1" f removed=1
  for f in "${SYSTEMD_USER_DIR}/${unit}.service" "${SYSTEMD_USER_DIR}/${unit}.timer"; do
    [[ -e "${f}" ]] || continue
    # shellcheck disable=SC2310  # guard verdict branched on — a refusal is a skip, never an abort
    if ga_guard_path "${f}"; then
      rm -f -- "${f:?}"
      removed=0
    fi
  done
  return "${removed}"
}

# load_systemd_jobs — the systemd form of load_launchd_jobs: copy each rendered unit into ~/.config/systemd/user,
# daemon-reload, then enable + restart each job's timer (daily jobs) or service (the monitor). A job switched off
# (`[daemon.<job>] enabled = false`) is disabled, stopped and its deployed units removed instead.
# Named exit codes as load_launchd_jobs: 22 = units not rendered · 23 = a daemon-reload / enable / restart failed.
load_systemd_jobs() {
  "${LOAD_LAUNCHD}" || return 0
  log "== bootstrap [4/4]: --load-launchd — loading ${#LAUNCHD_JOBS[@]} ${SYSTEMD_UNIT_PREFIX}-* systemd user jobs =="

  local first="${RENDERED_SYSTEMD_DIR}/${SYSTEMD_UNIT_PREFIX}-${LAUNCHD_JOBS[0]}.service"
  if [[ ! -f "${first}" ]]; then
    if "${DRY_RUN}"; then
      log "  dry-run: rendered units absent (${RENDERED_SYSTEMD_DIR}) — a real run would exit ${BOOTSTRAP_EXIT_LOAD_NORENDER}"
      return 0
    fi
    printf 'FATAL: --load-launchd requested but rendered systemd units are absent in %s — run render-plists first\n' \
      "${RENDERED_SYSTEMD_DIR}" >&2
    exit "${BOOTSTRAP_EXIT_LOAD_NORENDER}"
  fi

  local job
  if "${DRY_RUN}"; then
    for job in "${LAUNCHD_JOBS[@]}"; do
      # shellcheck disable=SC2310  # the switch verdict is branched on
      if ! ga_daemon_is_enabled "${job}"; then
        log "  dry-run: would skip ${SYSTEMD_UNIT_PREFIX}-${job} — switched off ([daemon.${job}] enabled = false)"
        continue
      fi
      log "  dry-run: would enable ${SYSTEMD_UNIT_PREFIX}-${job} (copy → ${SYSTEMD_USER_DIR}, systemctl --user enable + restart)"
    done
    log "== bootstrap: dry-run — --load-launchd would load ${#LAUNCHD_JOBS[@]} jobs (no systemctl invoked) =="
    return 0
  fi

  command -v systemctl >/dev/null 2>&1 || die "systemctl not found — required for --load-launchd on Linux"
  mkdir -p -- "${SYSTEMD_USER_DIR}"
  # the units' StandardOutput/StandardError point into this dir and systemd creates no parent dir for them
  ensure_launchd_log_dir

  local unit src activation old_timer skipped=0 started=()
  for job in "${LAUNCHD_JOBS[@]}"; do
    unit="${SYSTEMD_UNIT_PREFIX}-${job}"
    # shellcheck disable=SC2310  # the switch verdict is branched on
    if ! ga_daemon_is_enabled "${job}"; then
      systemd_stop_job "${job}"
      # shellcheck disable=SC2310  # an absent copy is the already-off state
      delete_systemd_units "${job}" || true
      log "  skip: ${unit} switched off ([daemon.${job}] enabled = false) — disabled, deployed units removed"
      skipped=$((skipped + 1))
      continue
    fi
    src="${RENDERED_SYSTEMD_DIR}/${unit}.service"
    if [[ ! -f "${src}" ]]; then
      printf 'FATAL: rendered unit missing for %s: %s — re-run render-plists\n' "${unit}" "${src}" >&2
      exit "${BOOTSTRAP_EXIT_LOAD_NORENDER}"
    fi
    cp -f -- "${src}" "${SYSTEMD_USER_DIR}/${unit}.service" || die "failed to copy ${src} → ${SYSTEMD_USER_DIR}"
    if [[ -f "${RENDERED_SYSTEMD_DIR}/${unit}.timer" ]]; then
      cp -f -- "${RENDERED_SYSTEMD_DIR}/${unit}.timer" "${SYSTEMD_USER_DIR}/${unit}.timer" \
        || die "failed to copy ${unit}.timer → ${SYSTEMD_USER_DIR}"
      activation="${unit}.timer"
    elif [[ -e "${SYSTEMD_USER_DIR}/${unit}.timer" ]]; then
      # the job became resident since the last load: retire its old timer before the service takes over
      # shellcheck disable=SC2310  # a timer systemd does not know is the already-off state
      systemctl_user disable --now "${unit}.timer" || true
      old_timer="${SYSTEMD_USER_DIR}/${unit}.timer"
      # shellcheck disable=SC2310  # a refused path leaves the timer in place
      if ga_guard_path "${old_timer}"; then rm -f -- "${old_timer:?}"; fi
      activation="${unit}.service"
    else
      activation="${unit}.service"
    fi
    started+=("${activation}")
  done

  # shellcheck disable=SC2310  # the rc is the verdict
  if ! systemctl_user daemon-reload; then
    printf 'FATAL: systemctl --user daemon-reload failed — is a user systemd instance running for this login?\n' >&2
    exit "${BOOTSTRAP_EXIT_LOAD_FAILED}"
  fi
  # enable makes the job survive a re-login; restart picks up a changed unit (and re-arms a timer) right away
  for activation in ${started[@]+"${started[@]}"}; do
    # shellcheck disable=SC2310  # the rc is the verdict
    if ! systemctl_user enable "${activation}" || ! systemctl_user restart "${activation}"; then
      printf 'FATAL: systemctl --user enable/restart failed for %s\n' "${activation}" >&2
      exit "${BOOTSTRAP_EXIT_LOAD_FAILED}"
    fi
    log "  load: ${activation} enabled + started (systemctl --user)"
  done

  log "== bootstrap: --load-launchd done — ${#started[@]}/${#LAUNCHD_JOBS[@]} systemd jobs loaded (${skipped} switched off) =="
}

# unload_systemd_jobs — uninstall teardown on a systemd host: disable + stop each job and remove its deployed unit
# copies (the rendered files stay), then one daemon-reload. Best-effort and idempotent; returns 0. The caller
# (unload_launchd_jobs) has already applied the dry-run and sandbox guards.
unload_systemd_jobs() {
  if ! command -v systemctl >/dev/null 2>&1; then
    log "uninstall: systemctl not found — skipping systemd teardown"
    return 0
  fi
  local job removed=0
  log "uninstall: tearing down ${#LAUNCHD_JOBS[@]} ${SYSTEMD_UNIT_PREFIX}-* systemd user jobs"
  for job in "${LAUNCHD_JOBS[@]}"; do
    systemd_stop_job "${job}"
    # shellcheck disable=SC2310  # per-job rc counted, never an abort
    delete_systemd_units "${job}" && removed=$((removed + 1)) || true
  done
  # shellcheck disable=SC2310  # best-effort: a missing user instance leaves nothing to reload
  systemctl_user daemon-reload || true
  log "uninstall: systemd teardown done (${removed} jobs' unit files removed)"
  return 0
}
