# shellcheck shell=bash
# shellcheck disable=SC2154  # references shared globals (DRY_RUN/GA_DAEMON_SESSIONS/PG_SOCKET) assigned by ga_init_env in ga-env.sh — present at runtime after lib/ga-core.sh sources every domain, unresolvable when linted standalone
# Glass Atrium — detached daemon / tmux-session / unmanaged-postgres-orphan lifecycle domain. Sourced in-process by lib/ga-core.sh; no file-scope strict mode / traps (owned by the entry point).

# kill_daemon_tmux_sessions — kill the DETACHED daemon tmux sessions (GA_DAEMON_SESSIONS) that
# run `claude --channels plugin:fakechat@...` and SURVIVE `launchctl bootout` (reparented to
# PID 1), THEN free the daemon fakechat ports of any orphan bun reparented to PID 1 that still
# holds them (the confirmed EADDRINUSE squatter). Callers: uninstall (stop_detached_daemons) + the
# retirement routine (retire_launchd_jobs, only on observed retired residue); the port-free is folded
# HERE so both callers get it from one call. Guarded like unload_launchd_jobs: DRY_RUN report-only;
# is_sandbox_target skips the WHOLE teardown (tmux server + fakechat ports are per-USER host
# resources shared with the real user regardless of HOME, so a sandbox run must NEVER reap them);
# missing tmux = loud-log skip (Precondition Loud-Fail) BUT the port-free still runs (it needs no
# tmux — an orphan bun outlives its session). Best-effort, returns 0.
kill_daemon_tmux_sessions() {
  if "${DRY_RUN}"; then
    log "dry-run: skipping detached daemon tmux session teardown + fakechat port-free (${GA_DAEMON_SESSIONS[*]})"
    return 0
  fi
  # is_sandbox_target returns 0 by contract (stdout verdict) → masking is intentional
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ "$(is_sandbox_target)" == "yes" ]]; then
    log "sandbox target — detached daemon tmux sessions + fakechat ports untouched"
    return 0
  fi
  # (a) tmux session teardown — present-tmux only; absence is a loud-log skip, not a return,
  #     so the port-free below still reaps a reparented orphan bun.
  if command -v tmux >/dev/null 2>&1; then
    local sess
    for sess in "${GA_DAEMON_SESSIONS[@]}"; do
      if tmux has-session -t "${sess}" 2>/dev/null; then
        if tmux kill-session -t "${sess}" 2>/dev/null; then
          log "killed detached tmux session '${sess}'"
        else
          log "tmux kill-session '${sess}' failed (continuing)"
        fi
      else
        log "no detached tmux session '${sess}' to kill"
      fi
    done
  else
    log "tmux not found — skipping detached daemon tmux session teardown"
  fi
  # (b) fakechat port-free — reap the orphan bun (reparented to PID 1) still holding each
  #     daemon's fakechat port after its tmux session died. fakechat_free_port is STRICTLY
  #     PORT-SCOPED (lsof-by-port owner tree + port-keyed spawn helper), the LOAD-BEARING reap;
  #     the whole-system teardown has no peer to preserve, so uninstall additionally matches the
  #     reparented orphan broadly in stop_detached_daemons. Ports resolve from config; a
  #     CONFIGURED-invalid port (atrium_config_port rc 1) MUST NOT `die` a teardown — loud-log +
  #     free the literal per-role default instead of aborting.
  local aa_port wiki_port
  aa_port="$(atrium_config_port '[ports]' 'autoagent_fakechat' 8787)" || {
    log "invalid configured [ports].autoagent_fakechat — freeing the literal default 8787"
    aa_port=8787
  }
  wiki_port="$(atrium_config_port '[ports]' 'wiki_fakechat' 8788)" || {
    log "invalid configured [ports].wiki_fakechat — freeing the literal default 8788"
    wiki_port=8788
  }
  fakechat_free_port "${aa_port}"
  fakechat_free_port "${wiki_port}"
  return 0
}

# clear_unmanaged_pg_orphan — INSTALL-scoped clear of a GENUINE unmanaged postgres orphan: a
# postmaster from a now-DELETED keg (files gone, alive PPID 1) that keeps :5432 / the peer-auth
# socket and, having lost its tzdata, REJECTS `SET timezone='UTC'` — breaking the monitor's
# UTC-gated pool. Called ONLY from preflight_pg_utc_guard's unmanaged-orphan branch (after
# ga_detect_postgres_utc=='broken' AND a brew RESTART failed to clear it), so a HEALTHY server
# (ok/down/absent) is NEVER entered or touched. Two layers, NO brew-service stop: (layer-2) lsof
# the socket/:5432, SIGINT (postgres FAST shutdown), poll the socket free (bounded); (layer-3)
# remove the stale socket so a fresh install binds clean. Carries its OWN DRY_RUN + sandbox
# guards — a skipped clear leaves the orphan, so the caller's re-verify stays 'broken' →
# loud-fail (never a false 'cleared'). GRACEFUL — missing tool / failed signal = loud-log skip,
# returns 0.
clear_unmanaged_pg_orphan() {
  local sock="${PG_SOCKET}/.s.PGSQL.5432"
  # install-scoped (own DRY_RUN + sandbox guards); a skipped clear leaves the orphan → caller re-verify stays 'broken' → loud-fail.
  if "${DRY_RUN}"; then
    log "dry-run: skipping unmanaged pg orphan clear on ${sock}"
    return 0
  fi
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ "$(is_sandbox_target)" == "yes" ]]; then
    log "sandbox target — unmanaged pg orphan on ${sock} left untouched"
    return 0
  fi
  # (layer-2) identify the postmaster owning the socket/:5432 and SIGINT it (fast shutdown).
  if ! command -v lsof >/dev/null 2>&1; then
    log "lsof not found — cannot detect an orphaned postmaster on ${sock}"
    return 0
  fi
  local pids
  pids="$(lsof -t -- "${sock}" 2>/dev/null || true)"
  [[ -z "${pids}" ]] && pids="$(lsof -ti tcp:5432 2>/dev/null || true)"
  if [[ -z "${pids}" ]]; then
    log "no orphaned postmaster bound to ${sock} / :5432"
  else
    local pid
    while IFS= read -r pid; do
      [[ -n "${pid}" ]] || continue
      # SIGINT = postgres "fast shutdown": rolls back active txns, then exits.
      if kill -INT "${pid}" 2>/dev/null; then
        log "sent SIGINT (fast shutdown) to orphaned postmaster pid ${pid}"
      else
        log "could not signal postmaster pid ${pid} (continuing)"
      fi
    done <<EOF
${pids}
EOF
    # bounded poll until the socket frees, by a SECONDS-delta wall-clock ceiling (~10s default,
    # GA_PG_SOCKET_FREE_TIMEOUT_SECS): an iteration count drifts when a probe blocks, the SECONDS
    # anchor caps true elapsed. An unbounded wait would be a new hang path.
    local ceiling="${GA_PG_SOCKET_FREE_TIMEOUT_SECS:-10}" started="${SECONDS}"
    while [[ "$((SECONDS - started))" -lt "${ceiling}" ]]; do
      [[ -e "${sock}" ]] || break
      [[ -z "$(lsof -t -- "${sock}" 2>/dev/null || true)" ]] && break
      sleep 1
    done
  fi
  # (layer-3) remove a stale socket left by the killed postmaster so a fresh install binds clean.
  if [[ -S "${sock}" ]]; then
    # A guard refusal counts as a failed removal (else false), so it takes the same warn branch.
    # shellcheck disable=SC2310  # guard verdict branched on — a refusal is a skip, never an abort
    if ga_guard_path "${sock}"; then
      rm -f -- "${sock:?}"
    else
      false
    fi || {
      log "could not remove stale postgres socket ${sock} (continuing)"
      return 0
    }
    log "removed stale postgres socket ${sock}"
  fi
  return 0
}

# stop_detached_daemons — uninstall teardown of the orphans that survive `launchctl bootout` +
# `claude plugin uninstall`: (a) the detached daemon tmux sessions and (b) lingering fakechat
# channel procs (`claude --channels plugin:fakechat@...` + their `spawn-unix-fd.py` helpers).
# Runs BEFORE the DB drop so the daemons release their DB connections first. The postgres SERVER
# + its /tmp peer-auth socket are LEFT ALONE — uninstall never stops a server it did not start
# (the orphan clear lives install-side in preflight_pg_utc_guard, for a broken/unmanaged
# squatter). Guarded like unload_launchd_jobs (DRY_RUN report-only, is_sandbox_target skip —
# per-USER host resources shared regardless of HOME). Best-effort + loud-log; returns 0.
stop_detached_daemons() {
  # (a) tmux sessions — shared helper carries its own DRY_RUN + sandbox + tmux-absent guards.
  kill_daemon_tmux_sessions

  if "${DRY_RUN}"; then
    log "dry-run: skipping fakechat proc reap"
    return 0
  fi
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ "$(is_sandbox_target)" == "yes" ]]; then
    log "sandbox target — fakechat procs untouched"
    return 0
  fi

  # (b) lingering fakechat channel procs + spawn helpers (outlive the plugin uninstall).
  if command -v pkill >/dev/null 2>&1; then
    if pkill -f 'claude --channels plugin:fakechat@' 2>/dev/null; then
      log "reaped lingering fakechat channel procs (claude --channels plugin:fakechat@)"
    else
      log "no lingering fakechat channel procs to reap"
    fi
    if pkill -f 'spawn-unix-fd.py' 2>/dev/null; then
      log "reaped fakechat spawn-unix-fd.py helper procs"
    else
      log "no fakechat spawn-unix-fd.py helper procs to reap"
    fi
  else
    log "pkill not found — skipping fakechat proc reap"
  fi
  # postgres server + /tmp socket intentionally NOT touched — a healthy server is the user's (orphan clear is install-scoped).
  return 0
}

# The interpreter resolver (ga_autoagent_python_bin) is loaded here when this lib is sourced alone (the
# launcher's engine has already loaded it through lib/ga-env.sh).
if ! declare -F ga_autoagent_python_bin >/dev/null && [[ -f "${BASH_SOURCE[0]%/*}/../scripts/lib/ga-python.sh" ]]; then
  # shellcheck source=scripts/lib/ga-python.sh
  source "${BASH_SOURCE[0]%/*}/../scripts/lib/ga-python.sh"
fi

# ga_is_agent_session — this shell runs inside a Claude Code session; an act that is the owner's alone refuses there
ga_is_agent_session() { [[ -n "${CLAUDECODE:-}" || -n "${CLAUDE_CODE_ENTRYPOINT:-}" ]]; }

# ga_approve_trial_is_terminal — the test seam for ga_approve_trial; the test itself is lib/ga-remote.sh's
ga_approve_trial_is_terminal() { ga_remote_is_terminal; }

# ga_approve_trial KEY — `glass-atrium approve-trial <trial key>`: the owner's approval of one open live
# trial's canary text. Runs this install's autoagent/daemon_cycle.py --approve-trial KEY on the owner's
# own terminal: it shows the exact text every treatment-arm spawn will receive (control characters
# escaped) and records a sealed approval only when the first characters of the text's sha256 are typed
# back. Until then the daemon writes no canary for that trial. The daemon module enforces every rule
# itself (agent-session env refused, both ends a terminal, open trial, sealed pre-registration, hash
# match); the checks here only fail early with the CLI's own usage line, and its exit code passes
# through (18 = refused, nothing written). Python: ga_autoagent_python_bin's answer
# (AUTOAGENT_PYTHON_BIN, else the install's pinned environment when it has one, else python3) — the
# interpreter daemon-cycle.sh runs the module with. Returns 2 on a usage error.
ga_approve_trial() {
  local key="${1:-}" python_bin
  python_bin="$(ga_autoagent_python_bin)"
  local module="${GA_ROOT}/autoagent/daemon_cycle.py"
  if [[ $# -ne 1 || ! "${key}" =~ ^[0-9a-f]{64}$ ]]; then
    printf '%s\n' 'usage: glass-atrium approve-trial <trial key>   (64 lowercase hex characters, as the daemon'"'"'s warning names it)' >&2
    return 2
  fi
  if ga_is_agent_session; then
    printf '%s\n' 'glass-atrium approve-trial: refused — run from an agent session; the approval is the owner'"'"'s, typed in a terminal' >&2
    return 18
  fi
  if ! ga_approve_trial_is_terminal; then
    printf '%s\n' 'glass-atrium approve-trial: refused — no interactive terminal' >&2
    return 18
  fi
  if [[ ! -f "${module}" ]]; then
    printf 'glass-atrium approve-trial: %s not found — is this an installed tree?\n' "${module}" >&2
    return 1
  fi
  if ! command -v "${python_bin}" >/dev/null 2>&1; then
    printf 'glass-atrium approve-trial: %s not found\n' "${python_bin}" >&2
    return 1
  fi
  "${python_bin}" "${module}" --approve-trial "${key}"
}
