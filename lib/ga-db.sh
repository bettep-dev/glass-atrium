# shellcheck shell=bash
# shellcheck disable=SC2154  # references shared globals (DB_NAME/DB_SETUP_SCRIPT/RECREATE_DB/RECREATE_YES/PG_SOCKET/GA_ROOT/DRY_RUN/LOAD_LAUNCHD/LAUNCHD_JOBS/BOOTSTRAP_EXIT_HEALTH/BOOTSTRAP_HEALTH_WINDOW_SECS) assigned by ga_init_env in ga-env.sh — present at runtime after lib/ga-core.sh sources every domain, unresolvable when linted standalone
# Glass Atrium — database provisioning/recreate + drop-with-backup + monitor health gate domain. Sourced in-process by lib/ga-core.sh; no file-scope strict mode / traps (owned by the entry point).

# DB-setup precondition guard (recreate_db_gate / run_db_setup shared) — asserts the oss-db-setup.sh
# script exists, dying with the exact remediation; both callers invoke it first.
_require_db_setup_ready() {
  [[ -f "${DB_SETUP_SCRIPT}" ]] || die "DB setup script missing: ${DB_SETUP_SCRIPT}"
}

# Hands the setup script this engine's socket directory (called inside the delegation subshell), so
# the probes here and the createdb/migrate there always address the same server — a suite that points
# GA_PG_SOCKET at a scratch directory has the setup script work there, never on a live cluster.
# On the /tmp default nothing is exported: the script resolves /tmp on its own, exactly as before.
_export_db_setup_socket() {
  [[ "${PG_SOCKET}" == "/tmp" ]] || export GA_PG_SOCKET="${PG_SOCKET}"
}

# GA-database existence probe (setup_database / drop_databases shared) — the single injection-safe
# audit surface. SECURITY: parameterized bind — $1 via psql -v dbname + the :'dbname' quoted
# substitution fed over STDIN, never SQL-string concat. STDIN not -c: psql expands :'var' only for
# stdin/-f (mirrors ga_detect_postgres_role; core-security.md). Echoes "1" when present, empty when
# absent; psql is the LAST command so its exit code surfaces to a caller's fail-closed gate (a failed
# server-unreachable probe stays non-zero).
_pg_database_exists_probe() {
  psql -h "${PG_SOCKET}" -d postgres -v dbname="$1" -tA 2>/dev/null <<'SQL'
SELECT 1 FROM pg_database WHERE datname=:'dbname'
SQL
}

# Prisma's applied-migration history table. The datasource declares three schemas but the
# connection string carries no `schema=` parameter, so the history lands on the default search path
# — public. GA_MIGRATION_HISTORY_TABLE re-points it for an install that DOES pin a search path;
# every reader prints the name it read, so a mis-pointed override reads as an absent table rather
# than as a silent pass.
# SECURITY: an identifier cannot be bound as a parameter, so the name is interpolated into SQL —
# constrain it to a bare [schema.]table first, and refuse (rc 1) rather than substitute a default.
_pg_migration_history_table() {
  local table="${GA_MIGRATION_HISTORY_TABLE:-public._prisma_migrations}"
  case "${table}" in
    "" | *[!A-Za-z0-9_.]* | *..* | .* | *.)
      printf 'GA_MIGRATION_HISTORY_TABLE is not a plain [schema.]table name: %s\n' "${table}" >&2
      return 1
      ;;
    *) ;; # a bare [schema.]name — accepted
  esac
  printf '%s' "${table}"
}

# History-table existence read ($1 = database). to_regclass yields NULL — an empty -tA field — when
# the table is absent, so "this database was never migrated" stays distinguishable from "the server
# was unreachable": psql is the LAST command, so its non-zero rc surfaces to the caller's capture,
# and an EMPTY stdout on rc 0 means absent. SECURITY: the table name travels as a VALUE here
# (-v tbl + the :'tbl' quoted substitution over STDIN), never as SQL-string concat.
_pg_migration_table_probe() {
  local table
  # shellcheck disable=SC2310,SC2311  # rc-capturing form: a refused override returns 1 here
  table="$(_pg_migration_history_table)" || return 1
  psql -h "${PG_SOCKET}" -d "$1" -v tbl="${table}" -tA 2>/dev/null <<'SQL'
SELECT to_regclass(:'tbl')::text
SQL
}

# Applied-history rows ($1 = database): migration_name, finished_at, rolled_back_at, unit-separator
# delimited. The separator is NOT whitespace on purpose — an empty timestamp is the very signal the
# applied predicate reads, and a whitespace IFS collapses consecutive delimiters so the empty field
# would vanish on read-back. psql is the LAST command, so an unreachable server keeps its rc.
_pg_migration_history_probe() {
  local table
  # shellcheck disable=SC2310,SC2311  # rc-capturing form: a refused override returns 1 here
  table="$(_pg_migration_history_table)" || return 1
  psql -h "${PG_SOCKET}" -d "$1" -tA -F $'\x1f' 2>/dev/null <<SQL
SELECT migration_name, coalesce(finished_at::text, ''), coalesce(rolled_back_at::text, '') FROM ${table} ORDER BY migration_name
SQL
}

# Classify history rows read on STDIN, one `applied <name>` / `rolled_back <name>` / `failed <name>`
# line out per row. APPLIED = finished_at non-empty AND rolled_back_at empty; ROLLED_BACK =
# rolled_back_at set; FAILED = an unfinished row that was not rolled back. Counting migration_name
# alone would read a failed or rolled-back attempt as applied — the false-green this whole surface
# exists to prevent, because re-applying never clears such a row.
get_migration_states() {
  local name finished rolled_back
  while IFS=$'\x1f' read -r name finished rolled_back; do
    [[ -n "${name}" ]] || continue
    if [[ -n "${rolled_back}" ]]; then
      printf 'rolled_back %s\n' "${name}"
    elif [[ -n "${finished}" ]]; then
      printf 'applied %s\n' "${name}"
    else
      printf 'failed %s\n' "${name}"
    fi
  done
}

# same-name conflict recreate gate (--recreate-db)
# Backs up + drops + recreates an EXISTING DB. SANDBOX-ONLY by construction:
#   * refuses on the live DB 'glass_atrium' unless GA_DB_NAME points the whole DB path at a
#     throwaway name (DB_NAME != glass_atrium). Mirrors oss-db-setup.sh's recreate_database guard
#     — defense in depth (both layers refuse).
#   * operator-approve: a TTY prompt defaulting to No, or --recreate-yes for non-interactive
#     (CI/sandbox) runs. Never default-yes (irreversible single-sink data loss — core-security.md LLM06).
# The backup-before-drop + connection-drain HOW lives in oss-db-setup.sh (recreate_database),
# invoked here with GA_DB_RECREATE=1.
recreate_db_gate() {
  # SAFETY: never recreate the live single-sink 'glass_atrium' DB from the installer.
  if [[ "${DB_NAME}" == "glass_atrium" ]]; then
    die "--recreate-db refused on the live DB 'glass_atrium' — set GA_DB_NAME to a throwaway name (sandbox/CI only)"
  fi

  log "RECREATE: DB '${DB_NAME}' exists and --recreate-db was requested."
  log "RECREATE: this BACKS UP (pg_dump), DROPS, and RECREATES '${DB_NAME}' — existing data is replaced."

  # operator-approve: explicit --recreate-yes, else a TTY prompt (default No); a non-TTY without it aborts (never default-yes).
  if ! "${RECREATE_YES}"; then
    local reply=""
    if [[ -t 0 ]]; then
      printf 'Back up, drop, and recreate DB "%s"? [y/N]: ' "${DB_NAME}" >&2
      read -r reply || reply=""
    fi
    case "${reply}" in
      y | Y) log "RECREATE: operator approved (TTY)" ;;
      *) die "--recreate-db declined (no approval) — DB '${DB_NAME}' left intact" ;;
    esac
  else
    log "RECREATE: operator approved (--recreate-yes)"
  fi

  # delegate to oss-db-setup.sh with GA_DB_RECREATE=1: it backs up (parameterized
  # pg_dump of DB_NAME, NEVER live glass_atrium), drains connections, drops, then runs
  # the full createdb + .env + migrate-deploy path against the recreated DB.
  _require_db_setup_ready
  log "== DB recreate: oss-db-setup.sh GA_DB_RECREATE=1 (cwd=${GA_ROOT}/monitor) =="
  # preserve the child's named exit code (5/6/7/8) — a CI/dashboard wrapper branches on them (not die's generic 1).
  local db_rc
  # set -E propagates the ERR trap into the subshell → a non-zero would fire a spurious ERROR line
  # before db_rc is captured. Suspend the trap for the bracketed call, restore it after.
  set +e
  trap - ERR
  (cd -- "${GA_ROOT}/monitor" && _export_db_setup_socket && GA_DB_RECREATE=1 bash "${DB_SETUP_SCRIPT}")
  db_rc=$?
  trap 'echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2' ERR
  set -e
  if [[ "${db_rc}" -ne 0 ]]; then
    log "DB recreate failed — oss-db-setup.sh exit codes: 5=createdb 6=prisma 7=override 8=recreate-guard (rc=${db_rc})"
    # force-quit-class guard: CLI keeps the named exit code; TUI run_step RETURNS it → FAIL panel (not a force-quit).
    exit_step "${db_rc}" || return "${db_rc}"
  fi
  log "== DB recreate done =="
}

# full DB path, regardless of DB presence — safe to repeat (oss-db-setup.sh is
# idempotent: createdb skip / .env preserve / migrate deploy applies pending only).
run_db_setup() {
  _require_db_setup_ready
  log "== DB bootstrap: oss-db-setup.sh (cwd=${GA_ROOT}/monitor) =="
  # cwd precondition of the script: monitor project root (prisma.config.ts)
  # preserve the child's named exit code (3/4/5/6) — a CI/dashboard wrapper branches on them.
  local db_rc
  # set -E propagates the ERR trap into the subshell → a non-zero would fire a spurious ERROR line
  # before db_rc is captured. Suspend the trap for the bracketed call, restore it after.
  set +e
  trap - ERR
  (cd -- "${GA_ROOT}/monitor" && _export_db_setup_socket && bash "${DB_SETUP_SCRIPT}")
  db_rc=$?
  trap 'echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2' ERR
  set -e
  if [[ "${db_rc}" -ne 0 ]]; then
    log "DB bootstrap failed — oss-db-setup.sh exit codes: 3=cwd 4=missing-cli 5=createdb 6=prisma (rc=${db_rc})"
    # force-quit-class guard (step-8 npm-ci/createdb/prisma): CLI keeps the named exit code; TUI run_step RETURNS it → FAIL panel, never a masked quit.
    exit_step "${db_rc}" || return "${db_rc}"
  fi
  log "== DB bootstrap done =="
  _rearm_unadjudicated_backfill
}

# Re-arm marker the daemon cycle head reads, in the shared reports dir: a DB kept across a reinstall may hold
# rows the backfill has not relabelled.
# No DB read here, so every install takes the same path; a write failure never changes the setup rc.
_rearm_unadjudicated_backfill() {
  local reports
  reports="$(apply_lock_get_reports_dir)"
  if ! { mkdir -p -- "${reports}" && : >"${reports}/.unadjudicated-backfill-pending"; }; then
    log "warn unadjudicated-backfill re-arm marker not written under ${reports} — setup continues; the next update or '${0##*/} db-setup' re-arms it"
  fi
  return 0
}

# DB bootstrap (fresh-machine gate — delegates to oss-db-setup.sh)
# glass-atrium owns the WHEN (fresh machine = 'glass_atrium' DB absent), oss-db-setup.sh owns the
# HOW. Existing-DB machines skip here so a re-run is zero-diff (never re-enters the heavy npm-ci
# path); applying PENDING migrations on an existing DB is an explicit operator action
# (`glass-atrium db-setup` runs the full path regardless of DB presence). GA_SKIP_DB_SETUP opts
# out entirely — sandbox/CI runs must never touch the machine-global PostgreSQL (mirrors the
# GA_TARGET_HOME override pattern).
setup_database() {
  if "${DRY_RUN}"; then
    log "dry-run: skipping DB bootstrap (mutation-free staging)"
    return 0
  fi
  if [[ -n "${GA_SKIP_DB_SETUP:-}" ]]; then
    log "DB bootstrap skipped (GA_SKIP_DB_SETUP set) — run '${0##*/} db-setup' later"
    return 0
  fi
  command -v psql >/dev/null 2>&1 \
    || die_step 1 "psql not found — install PostgreSQL, or set GA_SKIP_DB_SETUP=1 and run '${0##*/} db-setup' later" \
    || return 1
  # presence probe only — a server-down/unreachable socket falls through to the full setup path (createdb loud-fails with a named code).
  local db_exists
  # server-down/unreachable socket → || true → empty db_exists → falls through to the full setup path.
  # shellcheck disable=SC2310,SC2311
  db_exists="$(_pg_database_exists_probe "${DB_NAME}" || true)"
  if [[ "${db_exists}" == "1" ]]; then
    # SAME-NAME CONFLICT: --recreate-db requested AND the DB exists. Default (no flag) = bare skip (idempotent re-run).
    if "${RECREATE_DB}"; then
      recreate_db_gate
      return 0
    fi
    log "DB '${DB_NAME}' present — skipping bootstrap (pending migrations: '${0##*/} db-setup')"
    _rearm_unadjudicated_backfill
    return 0
  fi
  run_db_setup
}

# ga_resolve_backup_dir — the pg_dump backup directory, resolved through the ONE resolver that
# decides whether [paths].backup_dir is adopted (atrium_backup_dir, ADR-6) instead of re-derived
# here. The library is sourced LAZILY: ga-core.sh loads this file before ga_init_env runs, so
# GA_ROOT does not exist yet at file scope, and a resolve is only ever needed inside a call.
#
# LIBRARY-ABSENT FALLBACK. Uninstall is a data-preserving path, so an unreachable library must not
# abort the teardown: the default location is spelled here as the last-resort constant (honouring
# GA_DB_BACKUP_DIR, which the resolver would otherwise honour first) and the run continues after ONE
# warn. That literal is pinned byte-equal to the resolver's own default by
# test/db-backup-path-consistency.bats — the duplication is deliberate (the SoT is unreachable in
# exactly the branch that needs it) and mechanically held equal.
#
# SEAM: ATRIUM_CONFIG_LIB is a TEST-ONLY override of the library PATH — the sandbox
# seam the bats suites pin, never an operator knob. Production always resolves the
# sibling path spelled below, the same way ATRIUM_CONFIG_TOML and GA_DB_BACKUP_DIR
# are labelled test/sandbox overrides in atrium-config.sh.
ga_resolve_backup_dir() {
  local lib="${ATRIUM_CONFIG_LIB:-${GA_ROOT:-}/scripts/lib/atrium-config.sh}"
  # Already sourced (a sibling call, or a consumer that loaded the library itself) — reuse it.
  if declare -F atrium_backup_dir >/dev/null; then
    atrium_backup_dir
    return 0
  fi
  # An && chain, not `|| true`: every step's failure lands on the one fallback arm below, so no
  # status is discarded and the caller's set -e stays armed.
  # shellcheck source-path=SCRIPTDIR source=../scripts/lib/atrium-config.sh
  if [[ -r "${lib}" ]] && . "${lib}" && declare -F atrium_backup_dir >/dev/null; then
    atrium_backup_dir
    return 0
  fi
  log "warn: backup-dir resolver unavailable (${lib}) — using the default location"
  printf '%s\n' "${GA_DB_BACKUP_DIR:-${GA_DATA_ROOT:-${HOME}/.glass-atrium}/backups/postgres}"
}

# drop_databases — uninstall teardown: pre-drop BACKUP, then DROP, of the GA PostgreSQL databases
# (primary ${DB_NAME} + its shadow ${DB_NAME}_shadow) so a reinstall recreates a fresh, consistent
# DB while the dropped data stays RECOVERABLE. The fresh-DB intent stands (dev-agent roster +
# schema drift across installs → no auto-restore), but the drop is gated on a verified backup:
# BACKUP-BEFORE-DROP, FAIL-CLOSED per database. Each EXISTING database is pg_dump'ed (custom -F c,
# pg_restore-compatible) to <ga_resolve_backup_dir>/<db>-pre-uninstall-<ts>.dump
# (pg-backup.sh's timestamp convention; the directory comes from the shared ADR-6 resolver, which
# honours the GA_DB_BACKUP_DIR sandbox override ahead of the config, mirroring oss-db-setup.sh).
# A dump that FAILS or is EMPTY (non-empty gate = oss-db-setup.sh
# backup_db_to_file precedent) SKIPS the drop for THAT database — loud log, data preserved,
# uninstall continues; applied uniformly (the shadow may dump near-empty, same gate governs).
# Pre-uninstall dumps are KEEP-FOREVER: no rotation here, and pg-backup.sh's 14-dump keep-window
# excludes them from its rotation candidate glob (`glass_atrium-[0-9]*.dump` matches only the dated
# nightly form, never this `-pre-uninstall-` name) — so they neither rotate nor consume a nightly
# slot. Load-bearing: keep this name NON-digit-initial after `glass_atrium-`, else that glob would
# recapture it. An absent
# database skips both dump and drop silently (--if-exists semantics).
# SECURITY: peer-auth Unix socket ONLY (-h ${PG_SOCKET}), never a host/port + credentials, never reads/echoes a secret.
# IDEMPOTENT (absent DB → clean no-op). GRACEFUL: a missing binary or unreachable server logs a
# warning and returns 0 — never fatal, and EVERY failure path lands on the data-PRESERVING side
# (skip the drop, keep the DB). This is a DELIBERATE, user-requested path that drops the LIVE DB,
# DISTINCT from recreate_db_gate (which refuses the live DB from the installer's --recreate-db
# path); that guard is intentionally NOT reused or weakened here.
drop_databases() {
  if "${DRY_RUN}"; then
    log "dry-run: skipping DB backup + drop (${DB_NAME}, ${DB_NAME}_shadow)"
    return 0
  fi
  if ! command -v dropdb >/dev/null 2>&1; then
    log "uninstall: dropdb not found — skipping DB drop (advisory; reinstall recreates the DB)"
    return 0
  fi
  # BACKUP-BEFORE-DROP hard precondition: no pg_dump → nothing can be backed up → nothing dropped (fail-closed, data preserved, exit 0).
  if ! command -v pg_dump >/dev/null 2>&1; then
    log "uninstall: pg_dump not found — SKIPPING DB drop entirely (backup-before-drop is mandatory; data preserved)"
    return 0
  fi
  local backup_dir
  # shellcheck disable=SC2311  # the resolver returns 0 on every arm (resolved or fallback), so the masked status carries no signal
  backup_dir="$(ga_resolve_backup_dir)"
  local ts
  ts="$(date +%Y%m%d-%H%M%S)"
  # CREATION MASK (CWE-732). These pre-drop dumps are the ONLY copy of a database this
  # function is about to drop, so they must not land 0644: 077 makes a directory this
  # step creates 0700 and every dump below 0600. The same user runs pg_restore, so
  # owner-only loses nothing. SCOPED — restored after the loop so the rest of the
  # uninstall keeps the caller's mask. HONEST LIMIT: umask governs CREATION only; an
  # existing backup directory keeps the mode it has.
  local prior_umask
  prior_umask="$(umask)"
  umask 077
  if ! mkdir -p -- "${backup_dir}"; then
    umask "${prior_umask}"
    log "uninstall: cannot create backup dir ${backup_dir} — SKIPPING DB drop entirely (data preserved)"
    return 0
  fi
  local db probe dump dropped=0
  log "uninstall: backing up + dropping GA databases via peer-auth socket (${PG_SOCKET})"
  # Scope is EXACTLY the two GA databases — never a wildcard, never "drop all".
  for db in "${DB_NAME}" "${DB_NAME}_shadow"; do
    # Absent DB or a FAILED probe (server unreachable) → skip dump AND drop, data-preserving (loud warn).
    # NO `|| true`: a failed psql keeps its non-zero exit (helper's last command) → fail-closed skip-drop.
    # shellcheck disable=SC2310,SC2311
    if ! probe="$(_pg_database_exists_probe "${db}")"; then
      log "  warn: existence probe for '${db}' failed (server unreachable?) — drop skipped (data preserved)"
      continue
    fi
    if [[ "${probe}" != "1" ]]; then
      log "  skip: ${db} absent — nothing to back up or drop"
      continue
    fi
    # FAIL-CLOSED dump gate: dump must complete AND be non-empty, else THIS database's drop is skipped (pg_dump stderr flows through).
    dump="${backup_dir}/${db}-pre-uninstall-${ts}.dump"
    if ! pg_dump -h "${PG_SOCKET}" -d "${db}" -F c -f "${dump}" || [[ ! -s "${dump}" ]]; then
      log "  SKIP-DROP: pre-drop backup of '${db}' failed or empty (${dump}) — '${db}' NOT dropped (data preserved)"
      continue
    fi
    log "  backup: ${db} → ${dump}"
    # --if-exists: drop-race tolerance. --force (PG 13+): terminate residual connections (defensive; daemons already booted out).
    if dropdb -h "${PG_SOCKET}" --if-exists --force "${db}" >/dev/null 2>&1; then
      dropped=$((dropped + 1))
      log "  drop: ${db} dropped (backup: ${dump})"
    else
      log "  warn: dropdb '${db}' failed (server unreachable?) — skipped (advisory)"
    fi
  done
  # Creation-mask scope ends with the last dump.
  umask "${prior_umask}"
  log "uninstall: DB drop done (${dropped}/2 dropped — skipped DBs preserved)"
  return 0
}

# Start the built monitor directly, poll /api/health until 200 or the window expires, then stop
# it. Port via the shared atrium_monitor_port resolver (env → monitor/.env → config.toml
# [ports].monitor → 16145 — the single shell SoT). The monitor PID is stopped via kill (NEVER launchctl).
# force-quit-guard RESIDUAL RISK (deliberate): the four ROUTINE-failure `exit "${BOOTSTRAP_EXIT_HEALTH}"`
# paths below (build/exec-fail, db-not-open, wrong-listener, no-200-timeout) become exit_step so the
# TUI renders a FAIL panel. The remaining `die`s here (curl-absent, port-unresolvable,
# port-already-serving, lsof-absent) + recreate_db_gate/run_db_setup's script-missing dies stay
# whole-process exits: genuinely-unrecoverable environment/config PRECONDITIONS (missing stock-macOS
# tools, broken port config, an already-running monitor) whose `die` carries actionable remediation
# and are unlikely on a real install. The step-8 (db-setup) + step-13 (gate) force-quit paths are all
# covered above; this is the conscious scope boundary.
bootstrap_health_gate() {
  log "== bootstrap [3/3]: monitor health gate (/api/health, ${BOOTSTRAP_HEALTH_WINDOW_SECS}s window) =="
  command -v curl >/dev/null 2>&1 \
    || die "curl not found — required for the monitor health gate"

  # Single shell SoT (ADR-1): ATRIUM_MONITOR_PORT → rendered monitor/.env → config.toml
  # [ports].monitor → terminal default 16145. A CONFIGURED invalid value loud-fails in the resolver
  # (stderr + rc 1); surface it as a die (CLI-fallback contract: loud, never a silent wrong-port default).
  local port
  # shellcheck disable=SC2310,SC2311  # the `|| die` below IS the handler for the masked status; visible only since ga_resolve_backup_dir made shellcheck follow the library
  port="$(atrium_monitor_port)" \
    || die "monitor port resolution failed — check config.toml [ports].monitor / monitor/.env ATRIUM_MONITOR_PORT"

  # precondition (loud-fail): a pre-existing listener on the gate's own port (e.g. an already-loaded
  # launchd monitor) would answer curl 200 from the STALE instance, masking the freshly-built dist/ — refuse.
  # -q first and --noproxy '*' on every probe below: the health route is on this machine, so the probe
  # reads no curl config file and goes through no proxy the environment names (curl sends 127.0.0.1
  # to one unless told otherwise — a proxied shell would see "no 200" from a healthy monitor, or a
  # 200 the proxy made up).
  if curl -q --noproxy '*' -s -o /dev/null --fail --connect-timeout 2 --max-time 5 "http://127.0.0.1:${port}/api/health" 2>/dev/null; then
    die "port ${port} already serving /api/health (launchd monitor up?) — stop it (launchctl bootout gui/${UID}/com.glass-atrium.monitor) before the bootstrap gate, else the gate validates the stale instance, not the rebuilt dist/"
  fi

  # start the built server in the background; capture its PID for a clean stop. Redirect output to
  # a trap-tracked log (not the gate's stderr) so monitor noise never interleaves — tailed only on fail.
  GATE_LOG="${TMPDIR:-/tmp}/ga-bootstrap-gate.$$.log"
  local mon_pid=""
  (cd -- "${GA_ROOT}/monitor" && exec node dist/server/main.js) >"${GATE_LOG}" 2>&1 &
  mon_pid=$!

  # F10 — early-liveness probe: a backgrounded subshell whose cd/exec fails (wrong cwd,
  # missing/non-exec dist/server/main.js) dies immediately, invisible to set -e. Short-circuit the
  # poll window and point at a build/exec problem rather than burning it on a generic "no 200".
  sleep 1
  if ! kill -0 "${mon_pid}" 2>/dev/null; then
    printf 'FATAL: monitor process exited immediately (build/cwd/exec failure) — see %s\n' "${GATE_LOG}" >&2
    tail -n 20 -- "${GATE_LOG}" >&2 || true
    exit_step "${BOOTSTRAP_EXIT_HEALTH}" || return "${BOOTSTRAP_EXIT_HEALTH}"
  fi

  # poll loop — break on the first HTTP 200 (set -e safe: curl in a condition). The response BODY is
  # captured too (not -o /dev/null): /api/health ALWAYS returns 200 (degraded → db:"closed"), so the
  # db-field gate below needs the body. `-w '\n%{http_code}'` appends the code on its own trailing
  # line (health JSON is single-line), so last line = status, rest = body. --connect-timeout/--max-time
  # bound each probe so a still-booting monitor cannot wedge the poll.
  local http_code="" body="" resp="" elapsed=0
  while [[ "${elapsed}" -lt "${BOOTSTRAP_HEALTH_WINDOW_SECS}" ]]; do
    resp="$(curl -q --noproxy '*' -s --connect-timeout 2 --max-time 5 -w '\n%{http_code}' \
      "http://127.0.0.1:${port}/api/health" 2>/dev/null || true)"
    http_code="$(printf '%s\n' "${resp}" | tail -n1)"
    body="$(printf '%s\n' "${resp}" | sed '$d')"
    [[ "${http_code}" == "200" ]] && break
    sleep 1
    elapsed=$((elapsed + 1))
  done

  # db-field gate: an http-code-only PASS would FALSE-PASS a DB-down monitor (health is 200 even
  # when degraded). Require the body's db field to be "open" (tolerate an optional space after ':').
  local db_open="no"
  case "${body}" in
    *'"db":"open"'* | *'"db": "open"'*) db_open="yes" ;;
    *) db_open="no" ;;
  esac

  # bind the verdict to the freshly-built child: capture WHILE the port is still bound (before the
  # kill block frees it). lsof -ti tcp:<port> lists the listener PID(s); require mon_pid among them
  # so a stale launchd instance answering 200 isn't mistaken for the new build. lsof is
  # BSD/macOS-available — loud-fail if absent (Precondition Loud-Fail), not silent-skip.
  local listener_ok="no"
  if [[ "${http_code}" == "200" ]]; then
    command -v lsof >/dev/null 2>&1 \
      || die "lsof not found — cannot verify the gate's own build is the :${port} listener (install lsof or stop any stale monitor and re-run)"
    local listener_pids
    listener_pids="$(lsof -ti "tcp:${port}" 2>/dev/null || true)"
    # whole-line match in-shell — several pid lines piped to `grep -q` race its early exit
    if [[ $'\n'"${listener_pids}"$'\n' == *$'\n'"${mon_pid}"$'\n'* ]]; then
      listener_ok="yes"
    fi
  fi

  # stop the gate's monitor instance (kill, never launchctl). TERM→KILL escalation: a
  # SIGTERM-ignoring monitor would hang the wait, so re-check kill -0 after a short grace and
  # SIGKILL if still alive. Masked: a missing/already-exited PID must not abort the verdict.
  if [[ -n "${mon_pid}" ]] && kill -0 "${mon_pid}" 2>/dev/null; then
    kill "${mon_pid}" 2>/dev/null || true
    local grace=0
    while [[ "${grace}" -lt 5 ]] && kill -0 "${mon_pid}" 2>/dev/null; do
      sleep 1
      grace=$((grace + 1))
    done
    kill -0 "${mon_pid}" 2>/dev/null && kill -KILL "${mon_pid}" 2>/dev/null || true
    wait "${mon_pid}" 2>/dev/null || true
  fi

  if [[ "${http_code}" == "200" && "${listener_ok}" == "yes" && "${db_open}" == "yes" ]]; then
    log "== bootstrap: monitor health gate PASS (/api/health 200 + db:open in ${elapsed}s, port ${port}, listener=pid ${mon_pid}) =="
    if "${LOAD_LAUNCHD}"; then
      log "== bootstrap: health gate passed — proceeding to --load-launchd (loading the ${#LAUNCHD_JOBS[@]} launchd jobs) =="
    else
      log "== bootstrap COMPLETE — load launchd jobs manually (review-first): docs/INSTALL.md §7, or re-run with --load-launchd =="
    fi
    return 0
  fi
  # 200 from OUR freshly-built listener but the DB is unavailable (db:"closed" / degraded) — a
  # DISTINCT loud-fail (not the generic no-200 tail): the monitor is up, PostgreSQL is not.
  if [[ "${http_code}" == "200" && "${listener_ok}" == "yes" && "${db_open}" != "yes" ]]; then
    printf 'FATAL: monitor health gate FAILED — /api/health 200 on port %s but db is not "open" (monitor up, DB unavailable) — start/repair PostgreSQL, then re-run\n' \
      "${port}" >&2
    log "  monitor output (last 20 lines of ${GATE_LOG}):"
    tail -n 20 -- "${GATE_LOG}" >&2 || true
    exit_step "${BOOTSTRAP_EXIT_HEALTH}" || return "${BOOTSTRAP_EXIT_HEALTH}"
  fi
  if [[ "${http_code}" == "200" && "${listener_ok}" != "yes" ]]; then
    printf 'FATAL: /api/health returned 200 on port %s but the gate child (pid %s) was NOT the listener — a stale monitor (launchd?) answered, the freshly-built dist/ is unverified\n' \
      "${port}" "${mon_pid}" >&2
    log "  monitor output (last 20 lines of ${GATE_LOG}):"
    tail -n 20 -- "${GATE_LOG}" >&2 || true
    exit_step "${BOOTSTRAP_EXIT_HEALTH}" || return "${BOOTSTRAP_EXIT_HEALTH}"
  fi
  # surface the captured monitor log on failure — the only diagnostic for WHY the
  # gate never saw a 200 (e.g. a bind error / crash in the redirected output).
  printf 'FATAL: monitor health gate FAILED — no /api/health 200 within %ss (port %s, last=%s)\n' \
    "${BOOTSTRAP_HEALTH_WINDOW_SECS}" "${port}" "${http_code:-none}" >&2
  log "  monitor output (last 20 lines of ${GATE_LOG}):"
  tail -n 20 -- "${GATE_LOG}" >&2 || true
  exit_step "${BOOTSTRAP_EXIT_HEALTH}" || return "${BOOTSTRAP_EXIT_HEALTH}"
}
