#!/usr/bin/env bats
# ga-db.sh — SQL parameterized-binding (#4) + oss-db-setup socket hand-over (#5).
#
# Two low-severity DB-safety fixes in lib/ga-db.sh:
#   #4  the setup_database + drop_databases existence probes bind DB_NAME / ${db}
#       via a psql VARIABLE (-v dbname) + the :'dbname' quoted-substitution form
#       fed over STDIN — parameterized binding, never string-concatenated into the
#       SQL literal (mirrors ga_detect_postgres_role; core-security.md).
#   #5  run_db_setup + recreate_db_gate hand oss-db-setup.sh the engine's socket directory when it
#       is not the /tmp default, so the setup script works on the SAME server the engine probed —
#       a scratch GA_PG_SOCKET reaches only the scratch directory, never the /tmp cluster.
#
# Run via: bats test/ga-db-sql-binding.bats
# Requires: bats (brew install bats-core), bash 3.2+
#
# Hermetic: sources the REAL engine and calls the domain functions directly under
# the entry point's strict mode, with a PATH-prepended stub psql that RECORDS its
# args + stdin (never a real cluster). GA_DB_NAME points every DB action at a
# throwaway name; the delegation rows stub createdb (recorded, exit 1) plus npm / npx, so the real
# oss-db-setup.sh stops at its createdb step (exit 5) on any host — never a live DB, never npm ci.

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${GA}/lib/ga-core.sh" ]] || skip "ga-core.sh not found: ${GA}/lib/ga-core.sh"
  SANDBOX="$(mktemp -d -t ga-dbbind-bats.XXXXXX)"
  STUB_BIN="${SANDBOX}/bin"
  TARGET="${SANDBOX}/target"
  REC="${SANDBOX}/rec"
  mkdir -p "${STUB_BIN}" "${TARGET}" "${REC}"
  # default psql stub: record args ($*) + the SQL (stdin) for binding assertions,
  # echo nothing (DB 'absent'). Individual tests overwrite psql per scenario.
  cat >"${STUB_BIN}/psql" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >>"${GA_REC}/psql-args"
cat >>"${GA_REC}/psql-stdin"
exit 0
STUB
  # dropdb / pg_dump: record-if-invoked so a test can assert they were NOT called.
  cat >"${STUB_BIN}/dropdb" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >>"${GA_REC}/dropdb-called"
exit 0
STUB
  cat >"${STUB_BIN}/pg_dump" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >>"${GA_REC}/pg_dump-called"
exit 0
STUB
  chmod +x "${STUB_BIN}/psql" "${STUB_BIN}/dropdb" "${STUB_BIN}/pg_dump"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# setup_database presence-probe path — DB 'present' (psql echo 1) so no delegation.
# Curated PATH: STUB_BIN + system coreutils only (real pg bindir excluded). GA_TARGET_HOME, GA_DATA_ROOT
# and AUTOAGENT_REPORTS_DIR all resolve inside the sandbox: the DB-present branch writes the backfill
# re-arm marker there, never the live data dir.
run_setup_probe() {
  run env GA_TARGET_HOME="${TARGET}" GA_DB_NAME=claude_oss_e2e \
    GA_DATA_ROOT="${SANDBOX}/data-root" AUTOAGENT_REPORTS_DIR="${SANDBOX}/reports" \
    GA_REC="${REC}" PATH="${STUB_BIN}:/usr/bin:/bin" \
    bash -c '
      set -Eeuo pipefail
      source "$1/lib/ga-core.sh"
      ga_init_env "$1"
      DRY_RUN=false
      setup_database
    ' _ "${GA}"
}

# drop_databases probe path — both DBs 'absent' (psql empty) so no dump/drop.
run_drop_probe() {
  run env GA_TARGET_HOME="${TARGET}" GA_DB_NAME=claude_oss_e2e \
    GA_DB_BACKUP_DIR="${SANDBOX}/backups" GA_REC="${REC}" \
    PATH="${STUB_BIN}:/usr/bin:/bin" \
    bash -c '
      set -Eeuo pipefail
      source "$1/lib/ga-core.sh"
      ga_init_env "$1"
      DRY_RUN=false
      drop_databases
    ' _ "${GA}"
}

@test "setup_database probe binds DB_NAME via psql -v (parameterized, not concatenated)" {
  # DB 'present' → the existence probe is exercised, no delegation to oss-db-setup.sh.
  cat >"${STUB_BIN}/psql" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >>"${GA_REC}/psql-args"
cat >>"${GA_REC}/psql-stdin"
echo 1
exit 0
STUB
  chmod +x "${STUB_BIN}/psql"
  run_setup_probe
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  # the DB-present branch re-arms the backfill marker inside the sandbox reports dir.
  [[ -f "${SANDBOX}/reports/.unadjudicated-backfill-pending" ]] || {
    echo "${output}"
    return 1
  }
  # DB_NAME bound as a psql variable; the SQL travels over STDIN with a :'dbname' placeholder.
  grep -qF -- '-v dbname=claude_oss_e2e' "${REC}/psql-args" || return 1
  grep -qF -- "datname=:'dbname'" "${REC}/psql-stdin" || return 1
  # the vulnerable concatenated literal must appear in NEITHER the args nor the SQL.
  ! grep -qF -- "datname='claude_oss_e2e'" "${REC}/psql-args" || return 1
  ! grep -qF -- "datname='claude_oss_e2e'" "${REC}/psql-stdin" || return 1
  # the old inline -c form is gone (SQL is fed via stdin now).
  ! grep -qF -- '-tAc' "${REC}/psql-args" || return 1
}

@test "drop_databases probe binds \${db} via psql -v for BOTH DBs, no drop on absent" {
  # default stub echoes nothing → both GA DBs 'absent' → dump+drop skipped, exit 0.
  run_drop_probe
  [[ "${status}" -eq 0 ]] || return 1
  # both GA databases probed with the parameterized -v binding (primary + shadow).
  grep -qF -- '-v dbname=claude_oss_e2e' "${REC}/psql-args" || return 1
  grep -qF -- '-v dbname=claude_oss_e2e_shadow' "${REC}/psql-args" || return 1
  grep -qF -- "datname=:'dbname'" "${REC}/psql-stdin" || return 1
  # no concatenated literal, no -c form.
  ! grep -qF -- "datname='claude_oss_e2e'" "${REC}/psql-args" || return 1
  ! grep -qF -- '-tAc' "${REC}/psql-args" || return 1
  # absent DBs → pg_dump/dropdb never invoked (fail-closed, data-preserving).
  [[ ! -e "${REC}/pg_dump-called" ]] || return 1
  [[ ! -e "${REC}/dropdb-called" ]] || return 1
}

# Delegation rows: the engine resolves its socket directory WITHOUT GA_PG_SOCKET in the environment
# (uname stub → Linux, candidate list → a sandbox directory), so the only way the setup script can
# learn that directory is the engine's hand-over. createdb is the first thing the script does there.
stub_delegation_clis() {
  cat >"${STUB_BIN}/createdb" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >>"${GA_REC}/createdb-args"
exit 1
STUB
  printf '#!/bin/bash\nexit 0\n' >"${STUB_BIN}/npm"
  printf '#!/bin/bash\nexit 0\n' >"${STUB_BIN}/npx"
  printf '#!/bin/bash\necho Linux\n' >"${STUB_BIN}/uname"
  chmod +x "${STUB_BIN}/createdb" "${STUB_BIN}/npm" "${STUB_BIN}/npx" "${STUB_BIN}/uname"
}

# make_engine_root — an engine root for the delegation rows: every entry of the checkout as a link,
# except that monitor/ is a real directory whose entries are linked one by one and whose .env is
# left out. The setup script reads .env from the monitor directory it runs in; a developer's own
# monitor/.env would stop it at its .env checks, before the createdb the rows look at.
make_engine_root() {
  ENGINE_ROOT="${SANDBOX}/engine-root"
  mkdir -p "${ENGINE_ROOT}/monitor"
  local entry
  for entry in "${GA}"/* "${GA}"/.[!.]*; do
    [[ -e "${entry}" && "${entry##*/}" != monitor && "${entry##*/}" != .git ]] || continue
    ln -s "${entry}" "${ENGINE_ROOT}/${entry##*/}"
  done
  for entry in "${GA}"/monitor/* "${GA}"/monitor/.[!.]*; do
    [[ -e "${entry}" && "${entry##*/}" != .env ]] || continue
    ln -s "${entry}" "${ENGINE_ROOT}/monitor/${entry##*/}"
  done
}

# $1 = the engine function under test; $2 = bash statements run before it. stdin is /dev/null: the
# recording psql stub drains stdin, and the setup script calls psql without a here-doc.
run_delegation() {
  local fn="$1" pre="${2:-:}"
  make_engine_root
  run env -u GA_PG_SOCKET GA_TARGET_HOME="${TARGET}" GA_DB_NAME=claude_oss_e2e \
    ATRIUM_PG_SOCKET_CANDIDATES="${SANDBOX}/seam-sock" GA_REC="${REC}" \
    PATH="${STUB_BIN}:/usr/bin:/bin" \
    bash -c '
      set -Eeuo pipefail
      source "$1/lib/ga-core.sh"
      ga_init_env "$1"
      DRY_RUN=false
      eval "$3"
      "$2"
    ' _ "${ENGINE_ROOT}" "${fn}" "${pre}" </dev/null
}

# The setup script addressed the scratch directory, and no psql call went anywhere else. The engine
# root is make_engine_root's, whose monitor/ never holds a .env, so a developer checkout and CI both
# reach createdb.
assert_delegation_used_scratch_socket() {
  [[ "${status}" -ne 0 ]] || return 1
  grep -qF -- "-h ${SANDBOX}/seam-sock claude_oss_e2e" "${REC}/createdb-args" || return 1
  ! grep -vF -- "-h ${SANDBOX}/seam-sock " "${REC}/psql-args" || return 1
}

@test "run_db_setup hands its socket directory to oss-db-setup.sh" {
  stub_delegation_clis
  run_delegation run_db_setup
  [[ "${output}" == *"== DB bootstrap: oss-db-setup.sh"* ]] || {
    echo "${output}"
    return 1
  }
  assert_delegation_used_scratch_socket || {
    echo "${output}"
    return 1
  }
}

@test "recreate_db_gate hands its socket directory to oss-db-setup.sh" {
  stub_delegation_clis
  run_delegation recreate_db_gate 'RECREATE_YES=true'
  [[ "${output}" == *"== DB recreate: oss-db-setup.sh"* ]] || {
    echo "${output}"
    return 1
  }
  assert_delegation_used_scratch_socket || {
    echo "${output}"
    return 1
  }
  # the stubbed createdb refused, so nothing was dumped or dropped.
  [[ ! -e "${REC}/pg_dump-called" && ! -e "${REC}/dropdb-called" ]] || return 1
}

@test "on the /tmp default the engine exports no socket directory to the setup script" {
  run env -u GA_PG_SOCKET GA_TARGET_HOME="${TARGET}" PATH="${STUB_BIN}:/usr/bin:/bin" \
    bash -c '
      set -Eeuo pipefail
      printf "#!/bin/bash\necho Darwin\n" >"$2/uname" && chmod +x "$2/uname"
      source "$1/lib/ga-core.sh"
      ga_init_env "$1"
      printf "engine=%s\n" "${PG_SOCKET}"
      (_export_db_setup_socket && printf "child=%s\n" "${GA_PG_SOCKET:-unset}")
    ' _ "${GA}" "${STUB_BIN}"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"engine=/tmp"* && "${output}" == *"child=unset"* ]] || {
    echo "${output}"
    return 1
  }
}
