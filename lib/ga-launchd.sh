# shellcheck shell=bash
# shellcheck disable=SC2154  # references shared globals (GA_ROOT/LAUNCH_AGENTS/LAUNCHD_JOBS/LAUNCHD_TOGGLEABLE_JOBS/LAUNCHD_RETIRED_JOBS/GA_DAEMON_SESSIONS/LAUNCHD_LABEL_PREFIX/PLIST_RENDERER/RENDERED_PLIST_DIR/CONFIG_TOML/BOOTSTRAP_EXIT_*/DRY_RUN/LOAD_LAUNCHD/REPOINT_LAUNCHD) assigned by ga_init_env in ga-env.sh — present at runtime after lib/ga-core.sh sources every domain, unresolvable when linted standalone
# Glass Atrium — launchd plist render + job load/unload lifecycle domain. Sourced in-process by lib/ga-core.sh; no file-scope strict mode / traps (owned by the entry point).

# launchd repoint (guarded, OFF by default, never in dry-run)
repoint_launchd() {
  if "${DRY_RUN}"; then
    log "dry-run: skipping launchd repoint (never run in staging dry-run)"
    return 0
  fi
  if ! "${REPOINT_LAUNCHD}"; then
    log "launchd repoint OFF (default) — pass --repoint-launchd to enable"
    return 0
  fi
  # shellcheck disable=SC2310  # pure predicate
  if is_systemd_scheduler; then
    log "launchd repoint skipped — this host runs the jobs as systemd user units; 'glass-atrium reload-launchd' restarts the monitor"
    return 0
  fi
  command -v launchctl >/dev/null 2>&1 || die "launchctl not found"
  local label="com.glass-atrium.monitor"
  local plist="${LAUNCH_AGENTS}/${label}.plist"
  [[ -f "${plist}" ]] || die "monitor plist not found: ${plist} (provision it first)"

  log "repointing launchd monitor to ${GA_ROOT}/monitor + re-bootstrap"
  # bootout first (macOS 11+), fall back to legacy unload on non-zero exit
  launchctl bootout "gui/${UID}/${label}" 2>/dev/null \
    || launchctl unload -w "${plist}" 2>/dev/null || true
  launchctl bootstrap "gui/${UID}" "${plist}"
  log "launchd repoint done"
}

# get_launchd_log_dir — the log dir both renderers write into their jobs (DATA_LOG_DIR in
# scripts/render-launchd-plists.sh and scripts/render-systemd-units.sh): this user's, from the same
# function the renderers call (scripts/lib/atrium-config.sh → atrium_daemon_log_dir_of_home, loaded by
# ga_init_env).
get_launchd_log_dir() {
  atrium_daemon_log_dir_of_home "${HOME}"
}

# ensure_launchd_log_dir — make the owner-only log dir the rendered plists point StandardOutPath and
# StandardErrorPath at (scripts/render-launchd-plists.sh -> DATA_LOG_DIR), and the rendered systemd units their
# StandardOutput and StandardError (scripts/render-systemd-units.sh). launchd and systemd open those paths themselves
# and create no parent dir, so the dir must exist before a job loads. 0700, owned by this user, never a
# symlink: a dir anyone else can write or swap would take the daemons' output. Dies on a dir it cannot trust.
ensure_launchd_log_dir() {
  local dir
  dir="$(get_launchd_log_dir)"
  if [[ -L "${dir}" ]]; then
    die "launchd log dir ${dir} is a symlink — refusing to point daemon logs through it; remove it and re-run"
  fi
  (umask 077 && mkdir -p -- "${dir}") || die "cannot create launchd log dir ${dir}"
  [[ -O "${dir}" ]] || die "launchd log dir ${dir} is not owned by $(id -un) — refusing to write daemon logs there"
  chmod -- 700 "${dir}" || die "cannot set 0700 on launchd log dir ${dir}"
}

# launchd plist render (file-write only — NEVER touches launchctl). Renders the active-roster
# com.glass-atrium.* plists from the rendered config.toml. Loading them into
# ~/Library/LaunchAgents stays a MANUAL user action (see scripts/daemon-README.md); the only
# launchctl mutation glass-atrium performs is --repoint-launchd above.
render_plists() {
  if "${DRY_RUN}"; then
    log "dry-run: skipping launchd plist render (file-write step)"
    return 0
  fi
  [[ -f "${PLIST_RENDERER}" ]] || die "plist renderer missing: ${PLIST_RENDERER}"
  # GA_CONFIG_TOML pins the renderer to THIS install's (possibly sandboxed)
  # config; GA_PLIST_OUT passes through from the environment.
  GA_CONFIG_TOML="${CONFIG_TOML}" bash "${PLIST_RENDERER}" \
    || die "launchd plist render failed — exit codes: 3=config 4=key 5=lint 6=path-leak"
  ensure_launchd_log_dir
  # on a systemd host the units are what gets loaded; the plists stay rendered for the doctor's reference render
  # shellcheck disable=SC2310  # pure predicate
  if is_systemd_scheduler; then render_systemd_units; fi
}

# launchd job load (OPT-IN: --load-launchd, post-health-gate only)
# Copy each rendered plist into ~/Library/LaunchAgents, then launchctl bootstrap it (the same
# primitive repoint_launchd uses). OFF by default — no flag = NO launchctl (review-first).
# Reached only AFTER the bootstrap health gate passes, so a loaded job always tracks a verified
# build. --dry-run logs what WOULD load (no launchctl). Idempotent: bootout → settle-poll →
# bootstrap (settle poll + single transient retry close the async-bootout rc=5 race).
# Named exit codes: 22 = plists not rendered (render gap) · 23 = a bootstrap failed.
load_launchd_jobs() {
  # default OFF — the no-flag path emits NOTHING and never calls launchctl.
  if ! "${LOAD_LAUNCHD}"; then
    return 0
  fi
  # a Linux host loads the same roster as systemd user units (lib/ga-systemd.sh)
  # shellcheck disable=SC2310  # pure predicate
  if is_systemd_scheduler; then
    load_systemd_jobs
    return 0
  fi

  log "== bootstrap [4/4]: --load-launchd — loading ${#LAUNCHD_JOBS[@]} com.glass-atrium.* launchd jobs =="

  # GUARD — only load if the plists were rendered. The renderer writes the whole roster in one pass, so the
  # first job's plist is a sufficient presence probe; a missing dir = render gap (loud-fail, exit 22).
  local first_plist="${RENDERED_PLIST_DIR}/${LAUNCHD_LABEL_PREFIX}.${LAUNCHD_JOBS[0]}.plist"
  if [[ ! -d "${RENDERED_PLIST_DIR}" || ! -f "${first_plist}" ]]; then
    if "${DRY_RUN}"; then
      log "  dry-run: rendered plists absent (${RENDERED_PLIST_DIR}) — a real run would exit ${BOOTSTRAP_EXIT_LOAD_NORENDER}"
      return 0
    fi
    printf 'FATAL: --load-launchd requested but rendered plists are absent in %s — run render-plists first\n' \
      "${RENDERED_PLIST_DIR}" >&2
    exit "${BOOTSTRAP_EXIT_LOAD_NORENDER}"
  fi

  # retired labels leave the domain before the active roster loads → reload-launchd is an honest doctor remedy
  retire_launchd_jobs_or_warn

  # dry-run: report what WOULD load, touch neither launchctl nor LaunchAgents.
  if "${DRY_RUN}"; then
    local job would_load=0 would_skip=0
    for job in "${LAUNCHD_JOBS[@]}"; do
      # shellcheck disable=SC2310  # the switch verdict is branched on
      if ! ga_daemon_is_enabled "${job}"; then
        log "  dry-run: would skip ${LAUNCHD_LABEL_PREFIX}.${job} — switched off ([daemon.${job}] enabled = false)"
        would_skip=$((would_skip + 1))
        continue
      fi
      log "  dry-run: would load ${LAUNCHD_LABEL_PREFIX}.${job} (copy → ${LAUNCH_AGENTS}, launchctl bootstrap gui/${UID})"
      would_load=$((would_load + 1))
    done
    log "== bootstrap: dry-run — --load-launchd would load ${would_load}/${#LAUNCHD_JOBS[@]} jobs (${would_skip} switched off, no launchctl invoked) =="
    return 0
  fi

  command -v launchctl >/dev/null 2>&1 || die "launchctl not found — required for --load-launchd"
  mkdir -p -- "${LAUNCH_AGENTS}"
  ensure_launchd_log_dir

  local job label src dst loaded=0 skipped=0
  for job in "${LAUNCHD_JOBS[@]}"; do
    label="${LAUNCHD_LABEL_PREFIX}.${job}"
    src="${RENDERED_PLIST_DIR}/${label}.plist"
    dst="${LAUNCH_AGENTS}/${label}.plist"

    # STEP0 — a job the user switched off (`[daemon.<job>] enabled = false`, only the Claude-calling jobs) leaves the
    # domain: settled bootout + removal of its deployed copy, so it stops spending tokens, the doctor (which reads only
    # deployed plists) stays quiet, and the updater (which reloads only loaded jobs) never brings it back.
    # shellcheck disable=SC2310  # the switch verdict is branched on
    if ! ga_daemon_is_enabled "${job}"; then
      # shellcheck disable=SC2310  # a not-loaded label is a no-op bootout
      bootout_launchd_label "${label}" || true
      wait_launchd_label_unloaded "${label}"
      # shellcheck disable=SC2310  # an absent copy is the already-off state
      delete_launchd_plist "${label}" || true
      log "  skip: ${label} switched off ([daemon.${job}] enabled = false) — not loaded, deployed plist removed"
      skipped=$((skipped + 1))
      continue
    fi

    # per-job render-gap guard — a partial render (some plists missing) loud-fails, never loads a subset.
    if [[ ! -f "${src}" ]]; then
      printf 'FATAL: rendered plist missing for %s: %s — re-run render-plists\n' "${label}" "${src}" >&2
      exit "${BOOTSTRAP_EXIT_LOAD_NORENDER}"
    fi

    # STEP1 — stage the reviewed plist into the launchd-canonical location.
    cp -f -- "${src}" "${dst}" \
      || die "failed to copy ${src} → ${dst} (--load-launchd)"

    # STEP2 — idempotent reload: bootout, WAIT for the real unload, then bootstrap. `bootout` is
    # ASYNCHRONOUS — an already-loaded job (esp. com.glass-atrium.monitor, holding :16145) does not
    # release its port instantly, so an IMMEDIATE re-bootstrap races the still-terminating instance
    # and fails with rc=5 (Input/output error) → spurious exit 23. The settle poll closes the race:
    # a not-loaded job passes immediately (bootout a no-op), a re-load waits out the teardown.
    # stdio hygiene — bootout/bootstrap detach stdin/stdout/stderr so no inherited capture/tty fd
    # reaches launchctl or a daemon; the loop keys on EXIT CODE only, so suppressing stdio is safe.
    # shellcheck disable=SC2310  # a not-loaded label is a no-op bootout
    bootout_launchd_label "${label}" || true
    wait_launchd_label_unloaded "${label}"

    # bootstrap with a single transient retry — if the first attempt still hits the rc=5 race
    # residue (unload settled but launchd hasn't released the domain slot), sleep + retry ONCE
    # before FATAL. A bootstrap failure after the retry is a loud-fail (exit 23), never absorbed.
    if ! launchctl bootstrap "gui/${UID}" "${dst}" </dev/null >/dev/null 2>&1; then
      log "  load: ${label} first bootstrap returned non-zero — retrying once after 1s (transient race)"
      sleep 1
      if ! launchctl bootstrap "gui/${UID}" "${dst}" </dev/null >/dev/null 2>&1; then
        printf 'FATAL: launchctl bootstrap failed for %s (%s) after retry\n' "${label}" "${dst}" >&2
        exit "${BOOTSTRAP_EXIT_LOAD_FAILED}"
      fi
    fi
    log "  load: ${label} bootstrapped (gui/${UID})"
    loaded=$((loaded + 1))
  done

  log "== bootstrap: --load-launchd done — ${loaded}/${#LAUNCHD_JOBS[@]} launchd jobs loaded (${skipped} switched off) =="
}

# is_toggleable_daemon — 0 when $1 is one of LAUNCHD_TOGGLEABLE_JOBS (the jobs that call Claude on a schedule).
is_toggleable_daemon() {
  local job
  for job in "${LAUNCHD_TOGGLEABLE_JOBS[@]}"; do
    [[ "${job}" == "$1" ]] && return 0
  done
  return 1
}

# ga_daemon_is_enabled — 0 when launchd job $1 should load. Only a toggleable job reads its switch; every other job
# is always on. Absent key or `true` → on (the stock default); `false` → off. Any other value is FAIL-SAFE ON with a
# warning: a typo must never silently stop a daemon the user did not mean to stop (turning one off is opt-in).
ga_daemon_is_enabled() {
  local job="$1" raw
  # shellcheck disable=SC2310  # pure predicate
  is_toggleable_daemon "${job}" || return 0
  raw="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get "[daemon.${job}]" "enabled")"
  case "${raw}" in
    "" | true) return 0 ;;
    false) return 1 ;;
    *)
      log "  warn : [daemon.${job}] enabled = '${raw}' is neither true nor false — ${job} stays on"
      return 0
      ;;
  esac
}

# ga_daemons_set_enabled — atomic write of `enabled = <true|false>` into config.toml's existing [daemon.<job>] stanza
# (same temp-file + mv idiom as ga_remote_set_config). Replaces the key when present, otherwise adds it at the end of
# the stanza. Returns 1, leaving the file untouched, when config.toml or the stanza is absent.
ga_daemons_set_enabled() {
  local job="$1" value="$2" tmp
  [[ -f "${CONFIG_TOML}" ]] || return 1
  tmp="$(umask 077 && mktemp "$(dirname -- "${CONFIG_TOML}")/.config.toml.XXXXXX")" || return 1
  if TABLE="[daemon.${job}]" VALUE="${value}" awk '
    function put() { if (in_table && !done) { print "enabled = " ENVIRON["VALUE"]; done = 1 } }
    function flush() { if (blank != "") { printf "%s", blank; blank = "" } }
    /^[[:space:]]*\[/ { h = $0; gsub(/[[:space:]]/, "", h); put(); flush(); in_table = (h == ENVIRON["TABLE"]); seen = seen || in_table; print; next }
    in_table && /^[[:space:]]*enabled[[:space:]]*=/ { flush(); put(); next }
    in_table && /^[[:space:]]*$/ { blank = blank $0 "\n"; next }
    { flush(); print }
    END { put(); flush(); exit (seen ? 0 : 3) }
  ' "${CONFIG_TOML}" >"${tmp}"; then
    mv -f -- "${tmp}" "${CONFIG_TOML}"
  else
    if ga_guard_path "${tmp}"; then rm -f -- "${tmp:?}"; fi
    return 1
  fi
}

# join_words — its arguments on one line, separated by single spaces. The entry point runs with IFS=$'\n\t', so a
# bare "${array[*]}" joins with newlines and splits a one-line message; the local IFS keeps the join a space.
join_words() {
  local IFS=' '
  printf '%s' "$*"
}

# ga_daemons_list — the `daemons list` table: per job its switch in config.toml (on / off / always-on) and whether
# the service manager has it loaded right now (loaded / not loaded, or n/a when it cannot be asked). On a launchd
# host that is `launchctl list`; on a systemd host (ga_scheduler) it is the job's timer or service being active in
# `systemctl --user list-units`. A switch value other than true/false is reported on stderr (the job stays on),
# and a switch the loaded state disagrees with is named with the command that applies it. Read-only: that one
# listing is the only service-manager call.
ga_daemons_list() {
  local job label when state loaded verdict warn listing="" can_probe=false manager=LAUNCHD
  local -a warnings=() off_but_loaded=() on_but_unloaded=()
  # every substitution here ends in a command that succeeds: bash 3.2 fires an inherited ERR trap inside `$( )`
  # on a failing last command even under `if`, so a failure is carried out as text instead
  # shellcheck disable=SC2310  # pure predicate
  if is_systemd_scheduler; then
    manager=SYSTEMD
    listing="$(systemd_units_listing)"
    if [[ "${listing}" == *'#probed' ]]; then can_probe=true; fi
  elif command -v launchctl >/dev/null 2>&1; then
    listing="$(launchctl list 2>/dev/null && printf '%s' '#probed' || :)"
    if [[ "${listing}" == *'#probed' ]]; then can_probe=true; fi
  fi
  printf '%-20s %-10s %-11s %s\n' "JOB" "SWITCH" "${manager}" "WHAT IT DOES"
  for job in "${LAUNCHD_JOBS[@]}"; do
    label="${LAUNCHD_LABEL_PREFIX}.${job}"
    state=always-on
    # shellcheck disable=SC2310  # pure predicate
    if is_toggleable_daemon "${job}"; then
      # the switch verdict and its invalid-value warning come from the one rule load_launchd_jobs uses; the
      # warning is captured (not dropped) and the verdict rides out as the last line
      # shellcheck disable=SC2310  # the verdict is carried as text
      verdict="$(ga_daemon_is_enabled "${job}" 2>&1 && printf '\n=on' || printf '\n=off')"
      state="${verdict##*=}"
      warn="${verdict%=*}"
      warn="${warn%$'\n'}"
      if [[ -n "${warn}" ]]; then warnings+=("${warn#"${warn%%[![:space:]]*}"}"); fi
    fi
    loaded=n/a
    if "${can_probe}"; then
      loaded="not loaded"
      if [[ "${manager}" == SYSTEMD ]]; then
        # shellcheck disable=SC2310  # pure predicate
        if systemd_job_is_loaded "${job}" "${listing}"; then loaded=loaded; fi
      elif awk -v l="${label}" '$3 == l { found = 1 } END { exit found ? 0 : 1 }' <<<"${listing}"; then
        loaded=loaded
      fi
      if [[ "${state}" == off && "${loaded}" == loaded ]]; then off_but_loaded+=("${job}"); fi
      if [[ "${state}" != off && "${loaded}" != loaded ]]; then on_but_unloaded+=("${job}"); fi
    fi
    if [[ "${state}" == always-on ]]; then
      printf '%-20s %-10s %-11s %s\n' "${job}" "${state}" "${loaded}" "core job, cannot be switched off"
    else
      when="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get "[daemon.${job}]" "time")"
      when="${when:+daily at ${when}}"
      printf '%-20s %-10s %-11s %s\n' "${job}" "${state}" "${loaded}" "calls Claude ${when:-on its schedule}"
    fi
  done
  if ! "${can_probe}"; then
    if [[ "${manager}" == SYSTEMD ]]; then
      printf '\nSYSTEMD n/a: systemctl --user could not list the units here (no systemctl, or no user systemd instance for this login), so only the switches are shown.\n'
    else
      printf '\nLAUNCHD n/a: launchctl is not available here (launchd runs only on macOS), so only the switches are shown.\n'
    fi
  fi
  if [[ "${#off_but_loaded[@]}" -gt 0 ]]; then
    printf "\nSwitched off but still loaded: %s — run 'glass-atrium reload-launchd' to unload.\n" "$(join_words "${off_but_loaded[@]}")"
  fi
  if [[ "${#on_but_unloaded[@]}" -gt 0 ]]; then
    printf "\nOn but not loaded: %s — run 'glass-atrium reload-launchd' to load.\n" "$(join_words "${on_but_unloaded[@]}")"
  fi
  # the `+` form, because bash 3.2 under `set -u` treats an empty array as unbound
  for warn in ${warnings[@]+"${warnings[@]}"}; do
    printf 'daemons: %s\n' "${warn}" >&2
  done
  return 0
}

# ga_daemons_main — the `daemons` subcommand: list the launchd jobs with their switch and loaded state, or switch one
# of the Claude-calling jobs on/off and reload. Exit: 0 done · 1 config write or reload failed · 2 usage/refused name.
ga_daemons_main() {
  local sub="${1:-list}" job="${2:-}" value names
  names="$(join_words "${LAUNCHD_TOGGLEABLE_JOBS[@]}")"
  case "${sub}" in
    list)
      ga_daemons_list
      return 0
      ;;
    on) value=true ;;
    off) value=false ;;
    *)
      printf 'usage: glass-atrium daemons [list | on <name> | off <name>]   (names: %s)\n' "${names}" >&2
      return 2
      ;;
  esac
  # shellcheck disable=SC2310  # pure predicate
  if ! is_toggleable_daemon "${job}"; then
    printf "daemons: '%s' cannot be switched — only the jobs that call Claude can: %s\n" "${job}" "${names}" >&2
    return 2
  fi
  # shellcheck disable=SC2310  # verdict branched on
  if ! ga_daemons_set_enabled "${job}" "${value}"; then
    printf 'daemons: could not write [daemon.%s] enabled = %s in %s — nothing changed\n' "${job}" "${value}" "${CONFIG_TOML}" >&2
    return 1
  fi
  printf 'daemons: %s switched %s in %s\n' "${job}" "${sub}" "${CONFIG_TOML}"
  # a subshell, because reload_launchd_jobs exits (not returns) on a held apply lock or a failed bootstrap
  local reload_rc=0
  (reload_launchd_jobs) || reload_rc=$?
  if [[ "${reload_rc}" -ne 0 ]]; then
    printf "daemons: the setting is saved, but the launchd reload failed (rc=%s) — run 'glass-atrium reload-launchd' to apply it\n" "${reload_rc}" >&2
    return 1
  fi
  return 0
}

# reload_launchd_jobs — the `reload-launchd` subcommand: re-render the plists and reload every active job through
# load_launchd_jobs, holding the shared .apply-lock (the updater's and daemon-apply's writer lock) so a reload never
# interleaves with an update or an apply. Named exit: RELOAD_EXIT_LOCKED when a live holder keeps the lock.
reload_launchd_jobs() {
  local lock_dir rc=0
  lock_dir="$(apply_lock_get_dir)"
  mkdir -p -- "${lock_dir%/*}"
  apply_lock_acquire "${lock_dir}"
  if ! "${apply_lock_acquired}"; then
    printf 'reload-launchd: an update or apply holds %s — nothing reloaded; run it again once that finishes\n' \
      "${lock_dir}" >&2
    exit "${RELOAD_EXIT_LOCKED}"
  fi
  # a subshell, so a failing render or bootstrap exits there and the lock is still released below
  set +e
  (
    set -e
    LOAD_LAUNCHD=true
    render_plists
    load_launchd_jobs
  )
  rc=$?
  set -e
  apply_lock_release "${lock_dir}"
  return "${rc}"
}

# unload_launchd_jobs — uninstall teardown: bootout + remove the deployed plist for each
# LAUNCHD_JOBS and LAUNCHD_RETIRED_JOBS label (inverse of load_launchd_jobs, plus the retired labels). IDEMPOTENT (not-loaded job / absent plist fine).
# launchctl absent → skip with a log. SANDBOX-GUARDED — is_sandbox_target (fake HOME or
# GA_TARGET_HOME) skips the WHOLE teardown, because the gui/${UID} domain is shared with the real
# user regardless of HOME. The deployed plists in ${LAUNCH_AGENTS} are regenerable COPIES of the
# rendered SoT (${RENDERED_PLIST_DIR}, left intact) — so `rm -f` is correct (generated artifact,
# not user config). Returns 0 (best-effort, never fatal).
unload_launchd_jobs() {
  local jobs=("${LAUNCHD_JOBS[@]}" "${LAUNCHD_RETIRED_JOBS[@]}")
  if "${DRY_RUN}"; then
    log "dry-run: skipping launchd teardown (${#jobs[@]} com.glass-atrium.* jobs — bootout + plist rm)"
    return 0
  fi
  # SANDBOX GUARD: gui-domain labels are per-UID, NOT per-HOME — a sandboxed run (fake HOME or
  # GA_TARGET_HOME) would bootout the REAL user's live jobs. Skip the WHOLE teardown, not just
  # bootout: under a GA_TARGET_HOME-only sandbox HOME stays real, so ${LAUNCH_AGENTS} is the REAL
  # ~/Library/LaunchAgents and the plist rm would hit real plists. Skipping is fail-open; real-home
  # runs are byte-identical to pre-guard behavior.
  # is_sandbox_target returns 0 by contract (stdout verdict) → masking is intentional
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ "$(is_sandbox_target)" == "yes" ]]; then
    log "uninstall: sandbox target — launchd domain untouched (bootout + plist rm skipped)"
    return 0
  fi
  # the systemd user manager is per-UID too, so the sandbox guard above covers it as well
  # shellcheck disable=SC2310  # pure predicate
  if is_systemd_scheduler; then
    unload_systemd_jobs
    return 0
  fi
  if ! command -v launchctl >/dev/null 2>&1; then
    log "uninstall: launchctl not found — skipping launchd teardown"
    return 0
  fi
  local job label booted=0 removed=0
  log "uninstall: tearing down ${#jobs[@]} com.glass-atrium.* launchd jobs"
  for job in "${jobs[@]}"; do
    label="${LAUNCHD_LABEL_PREFIX}.${job}"
    # shellcheck disable=SC2310  # per-label rc counted, never an abort
    bootout_launchd_label "${label}" && booted=$((booted + 1)) || true
    # shellcheck disable=SC2310  # per-label rc counted, never an abort
    delete_launchd_plist "${label}" && removed=$((removed + 1)) || true
  done
  log "uninstall: launchd teardown done (${booted} booted out, ${removed} plists removed)"
  return 0
}

# retire_launchd_jobs — retire the LAUNCHD_RETIRED_JOBS labels and GA_DAEMON_SESSIONS an install still carries.
# Observe first: no residue → one no-residue line; no mutating launchctl verb, rm, session kill, port lookup or signal.
# Residue → per retired label a settled bootout + plist removal, then kill_daemon_tmux_sessions once (port-scoped free).
# Never stop_detached_daemons — its account-wide pkill stays uninstall-only. Guards as unload_launchd_jobs.
# Returns 1 only when observed residue is still present after acting; the best-effort port free never sets it.
retire_launchd_jobs() {
  if "${DRY_RUN}"; then
    log "dry-run: skipping retired launchd job retirement ($(join_words "${LAUNCHD_RETIRED_JOBS[@]}") + $(join_words "${GA_DAEMON_SESSIONS[@]}"))"
    return 0
  fi
  # is_sandbox_target returns 0 by contract (stdout verdict) → masking is intentional
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ "$(is_sandbox_target)" == "yes" ]]; then
    log "retire: sandbox target — launchd domain and daemon sessions untouched"
    return 0
  fi
  if ! command -v launchctl >/dev/null 2>&1; then
    log "retire: launchctl not found — skipping retired launchd job retirement"
    return 0
  fi
  local residue kind name
  residue="$(get_retired_residue)"
  if [[ -z "${residue}" ]]; then
    log "retire: no retired residue ($(join_words "${LAUNCHD_RETIRED_JOBS[@]}") + $(join_words "${GA_DAEMON_SESSIONS[@]}")) — nothing to do"
    return 0
  fi
  log "retire: retired residue present — ${residue//$'\n'/, }"
  while IFS=' ' read -r kind name; do
    case "${kind}" in
      loaded)
        # shellcheck disable=SC2310  # the settle wait and the re-observation below decide the outcome
        bootout_launchd_label "${name}" || true
        wait_launchd_label_unloaded "${name}"
        ;;
      plist)
        # shellcheck disable=SC2310  # a refused removal stays residue → reported by the re-observation
        delete_launchd_plist "${name}" || log "retire: could not remove ${LAUNCH_AGENTS}/${name}.plist (continuing)"
        ;;
      *) : ;;
    esac
  done <<<"${residue}"
  kill_daemon_tmux_sessions
  residue="$(get_retired_residue)"
  if [[ -n "${residue}" ]]; then
    log "WARNING: retire: retired residue still present after teardown — ${residue//$'\n'/, }"
    return 1
  fi
  log "retire: retired launchd jobs and daemon sessions cleared"
  return 0
}

# retire_launchd_jobs_or_warn — install-start and --load-launchd form: residue left in place is a named warning, never
# an abort (doctor and the next autoagent-cycle retry it); the retire-launchd-jobs passthrough keeps the routine's rc.
retire_launchd_jobs_or_warn() {
  # shellcheck disable=SC2310  # the routine's rc is the warning trigger
  retire_launchd_jobs && return 0
  log "WARNING: retired launchd residue left in place — doctor and the next autoagent-cycle retry the retirement"
  return 0
}

# get_retired_residue — one `<kind> <name>` line per retired item present now (read-only probes only):
# `loaded`/`plist` per LAUNCHD_RETIRED_JOBS label, `session` per GA_DAEMON_SESSIONS name.
get_retired_residue() {
  local job label sess
  for job in "${LAUNCHD_RETIRED_JOBS[@]}"; do
    label="${LAUNCHD_LABEL_PREFIX}.${job}"
    # shellcheck disable=SC2310  # the probe verdict is branched on
    if is_launchd_label_loaded "${label}"; then
      printf 'loaded %s\n' "${label}"
    fi
    if [[ -e "${LAUNCH_AGENTS}/${label}.plist" ]]; then
      printf 'plist %s\n' "${label}"
    fi
  done
  command -v tmux >/dev/null 2>&1 || return 0
  for sess in "${GA_DAEMON_SESSIONS[@]}"; do
    if tmux has-session -t "${sess}" 2>/dev/null; then
      printf 'session %s\n' "${sess}"
    fi
  done
  return 0
}

# bootout_launchd_label — boot one label out of this UID's gui domain, stdio detached; the rc is launchctl's.
bootout_launchd_label() {
  launchctl bootout "gui/${UID}/$1" </dev/null >/dev/null 2>&1
}

# delete_launchd_plist — remove one label's deployed LaunchAgents copy (a regenerable copy of the rendered SoT, so
# `rm -f` fits); returns 0 only when a copy was removed — an absent or guard-refused copy returns 1.
delete_launchd_plist() {
  local plist="${LAUNCH_AGENTS}/$1.plist"
  [[ -e "${plist}" ]] || return 1
  # shellcheck disable=SC2310  # guard verdict branched on — a refusal is a skip, never an abort
  if ga_guard_path "${plist}"; then
    rm -f -- "${plist:?}"
  else
    return 1
  fi
}

# is_launchd_label_loaded — returns 0 when the label is loaded in this UID's gui domain (`launchctl list`, label = column 3).
is_launchd_label_loaded() {
  # shellcheck disable=SC2312  # awk exit code IS the verdict; pipe-masking is intentional
  launchctl list 2>/dev/null | awk -v l="$1" '$3 == l { found = 1 } END { exit found ? 0 : 1 }'
}

# wait_launchd_label_unloaded — `bootout` is ASYNCHRONOUS: poll until the label leaves the domain, bounded by a
# SECONDS-delta ceiling (GA_LAUNCHD_SETTLE_TIMEOUT_SECS, ~10s) — an iteration count drifts when a probe blocks.
wait_launchd_label_unloaded() {
  local settle_started="${SECONDS}" settle_ceiling="${GA_LAUNCHD_SETTLE_TIMEOUT_SECS:-10}"
  while [[ "$((SECONDS - settle_started))" -lt "${settle_ceiling}" ]]; do
    # shellcheck disable=SC2310  # the probe verdict is branched on
    is_launchd_label_loaded "$1" || break
    sleep 0.2
  done
  return 0
}
