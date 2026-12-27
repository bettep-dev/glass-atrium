#!/usr/bin/env bats
# lib/ga-deps.sh restricts GA's PostgreSQL cluster to its owner: ga_detect_pg_exposure names a
# password-less login another local user can reach, ga_pg_harden fixes GA's own cluster (and only that),
# ga_pg_initdb makes a fresh cluster already restricted, ga_pg_ensure_role gives GA's role the rights the
# preflight asks for. Runs against a throwaway cluster on a private socket dir and port; skips where no
# initdb is on hand or the suite runs as root (initdb refuses root).

setup_file() {
  local bin
  for bin in "$(command -v initdb 2>/dev/null)" /usr/lib/postgresql/*/bin/initdb /opt/homebrew/opt/postgresql@*/bin/initdb /usr/local/opt/postgresql@*/bin/initdb; do
    # if, not &&: with no initdb the loop would end on a failed test and fail the whole file
    if [[ -x "${bin}" ]]; then
      export PG_BIN_DIR="${bin%/initdb}"
      break
    fi
  done
}

setup() {
  [[ -n "${PG_BIN_DIR:-}" ]] || skip "no initdb on this host"
  [[ "$(id -u)" -ne 0 ]] || skip "initdb refuses to run as root"
  export PATH="${PG_BIN_DIR}:${PATH}"
  T="$(mktemp -d "${BATS_TEST_TMPDIR}/pg.XXXXXX")"
  export PG_SOCKET="${T}/sock" DATA="${T}/data"
  export PGPORT=$((40000 + RANDOM % 20000))
  mkdir -p "${PG_SOCKET}"
  # ga-deps.sh takes ga_guard_path from the entry point's env layer; loaded here as that layer does
  # shellcheck source=../scripts/lib/path-guard.sh
  source "${BATS_TEST_DIRNAME}/../scripts/lib/path-guard.sh"
  # shellcheck source=../lib/ga-deps.sh
  source "${BATS_TEST_DIRNAME}/../lib/ga-deps.sh"
  ga_pg_keg_major() { printf '16\n'; }
  ga_pg_data_dir() { printf '%s\n' "${DATA}"; }
  brew() { return 127; }
}

teardown() {
  [[ -n "${DATA:-}" && -f "${DATA}/postmaster.pid" ]] && pg_ctl -D "${DATA}" -w -s -m immediate stop >/dev/null 2>&1
  return 0
}

# A cluster as Homebrew makes it: trust everywhere, listening on localhost.
start_trust_cluster() {
  initdb -D "${DATA}" -A trust >/dev/null 2>&1 || return 1
  printf "listen_addresses = 'localhost'\nunix_socket_directories = '%s'\nport = %s\n" "${PG_SOCKET}" "${PGPORT}" >>"${DATA}/postgresql.conf"
  pg_ctl -D "${DATA}" -l "${T}/log" -w -s start
}

q() { psql -h "${PG_SOCKET}" -d postgres -tAq -c "$1"; }

@test "a trust cluster listening on TCP is exposed, and harden restricts it to the owner's socket" {
  start_trust_cluster
  [[ "$(ga_detect_pg_exposure)" == "exposed:tcp-trust,socket-trust" ]] || return 1
  q 'CREATE DATABASE glass_atrium'
  run ga_pg_harden
  [[ "${status}" -eq 0 && "${output}" == *"PostgreSQL restricted to this user"* ]] || { echo "${output}"; return 1; }
  [[ "$(ga_detect_pg_exposure)" == "ok" ]] || return 1
  [[ "$(q 'SHOW listen_addresses')" == "" && "$(q 'SHOW unix_socket_permissions')" == "0700" ]] || return 1
  ls "${DATA}"/pg_hba.conf.ga-backup-* >/dev/null
  run env PGCONNECT_TIMEOUT=2 psql -h 127.0.0.1 -d postgres -tAc 'SELECT 1'
  [[ "${status}" -ne 0 ]] || return 1
  # idempotent: a second run over a restricted cluster changes nothing
  run ga_pg_harden
  [[ "${status}" -eq 0 && -z "${output}" ]]
}

@test "harden keeps an owner-only pg_hba.conf backup under a chmod that takes every word after the mode as a file" {
  load 'lib/stat-mode'
  load 'lib/bsd-chmod-stub'
  start_trust_cluster
  q 'CREATE DATABASE glass_atrium'
  make_bsd_chmod "${T}/bin"
  local PATH="${T}/bin:${PATH}" backup
  run ga_pg_harden
  [[ "${status}" -eq 0 && "${output}" == *"PostgreSQL restricted to this user"* ]] || { echo "${output}"; return 1; }
  backup="$(ls "${DATA}"/pg_hba.conf.ga-backup-*)"
  [[ "$(mode_of "${backup}")" == "600" ]] || { echo "backup mode: $(mode_of "${backup}")"; return 1; }
  [[ "$(cat "${BSD_CHMOD_OPERANDS}")" == "${backup}" ]]
}

# A trust cluster whose user has set both access settings and one unrelated setting; copies of the
# settings file and pg_hba.conf go to T, for access_files_are_back.
start_customized_cluster() {
  start_trust_cluster || return 1
  q "ALTER SYSTEM SET listen_addresses = '127.0.0.1'"
  q "ALTER SYSTEM SET unix_socket_permissions = '0770'"
  q "ALTER SYSTEM SET work_mem = '7MB'"
  pg_ctl -D "${DATA}" -l "${T}/log" -w -s restart
  cp "${DATA}/postgresql.auto.conf" "${T}/auto.before"
  cp "${DATA}/pg_hba.conf" "${T}/hba.before"
}

access_files_are_back() {
  diff "${T}/auto.before" "${DATA}/postgresql.auto.conf" && diff "${T}/hba.before" "${DATA}/pg_hba.conf"
}

# after a failed harden run: the old rules admit other local users again, and the run said so
open_access_is_named() {
  [[ "$(ga_detect_pg_exposure)" == exposed:* && "${output}" == *"other local users can log in to PostgreSQL without a password"* ]] \
    || { echo "${output}"; return 1; }
}

# wrap TOOL BODY — a TOOL ahead of the real one on PATH; BODY sees the real one as REAL.
wrap() {
  mkdir -p "${T}/wrap"
  printf '#!/usr/bin/env bash\nREAL=%q\nT=%q\n%s\n' "$(command -v "$1")" "${T}" "$2" >"${T}/wrap/$1"
  chmod +x "${T}/wrap/$1"
  PATH="${T}/wrap:${PATH}"
}

@test "a settings change the server refuses half-way gives the user's own settings and pg_hba.conf back" {
  start_customized_cluster
  # -q marks the ALTER SYSTEM call: its first statement goes through, the second does not
  wrap psql 'if [[ " $* " != *" -q "* ]]; then exec "${REAL}" "$@"; fi
head -n 1 | "${REAL}" "$@"
exit 3'
  run ga_pg_harden
  [[ "${status}" -eq 1 && "${output}" == *"ALTER SYSTEM failed"* ]] || { echo "${output}"; return 1; }
  open_access_is_named
  access_files_are_back
}

@test "a server that does not come back after the restart gets the user's own settings and pg_hba.conf back" {
  start_customized_cluster
  # the first restart ends with the server down, the next one is real
  wrap pg_ctl 'if [[ " $* " != *" restart "* || -e "${T}/restart-failed" ]]; then exec "${REAL}" "$@"; fi
: >"${T}/restart-failed"
"${REAL}" -D "$2" -w -s -m fast stop
exit 1'
  run ga_pg_harden
  [[ "${status}" -eq 1 && "${output}" == *"did not come back after the restart"* ]] || { echo "${output}"; return 1; }
  open_access_is_named
  access_files_are_back
  [[ "$(q 'SHOW listen_addresses')" == "127.0.0.1" && "$(q 'SHOW unix_socket_permissions')" == "0770" ]]
}

@test "an access file that cannot be put back is named with the copy to use, and the other one still goes back" {
  printf 'old\n' >"${T}/copy"
  printf 'new\n' >"${T}/file"
  run ga_pg_access_restore "${T}/no-such-dir/file" "${T}/copy" "${T}/file" "${T}/copy"
  [[ "${output}" == *"${T}/no-such-dir/file NOT restored — copy ${T}/copy over it"* ]] || { echo "${output}"; return 1; }
  [[ "$(cat "${T}/file")" == "old" ]]
}

@test "a cluster that also holds another program's database is left as it is, with the steps printed" {
  start_trust_cluster
  q 'CREATE DATABASE otherapp'
  cp "${DATA}/pg_hba.conf" "${T}/hba.before"
  run ga_pg_harden
  [[ "${status}" -eq 0 && "${output}" == *"other databases (otherapp)"* ]] || { echo "${output}"; return 1; }
  cmp -s "${DATA}/pg_hba.conf" "${T}/hba.before"
  [[ "$(ga_detect_pg_exposure)" == exposed:* ]]
}

@test "a running server that is not the cluster GA manages is left as it is" {
  start_trust_cluster
  ga_pg_data_dir() { printf '%s\n' "${T}/elsewhere"; }
  mkdir -p "${T}/elsewhere"
  run ga_pg_harden
  [[ "${status}" -eq 0 && "${output}" == *"not the Homebrew postgresql@16 cluster GA manages"* ]] || { echo "${output}"; return 1; }
  [[ "$(ga_detect_pg_exposure)" == exposed:* ]]
}

@test "GA_PG_HARDEN=0 prints the steps and changes nothing" {
  start_trust_cluster
  run env GA_PG_HARDEN=0 bash -c 'source "$1"; ga_pg_keg_major() { echo 16; }; ga_pg_data_dir() { echo "$2"; }; ga_pg_harden' _ \
    "${BATS_TEST_DIRNAME}/../lib/ga-deps.sh" "${DATA}"
  [[ "${status}" -eq 0 && "${output}" == *"GA_PG_HARDEN=0 is set"* ]] || { echo "${output}"; return 1; }
  [[ "$(ga_detect_pg_exposure)" == exposed:* ]]
}

@test "a cluster ga_pg_initdb makes starts with TCP off, an owner-only socket and no trust rule" {
  run ga_pg_initdb
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  printf "unix_socket_directories = '%s'\nport = %s\n" "${PG_SOCKET}" "${PGPORT}" >>"${DATA}/postgresql.conf"
  pg_ctl -D "${DATA}" -l "${T}/log" -w -s start
  [[ "$(ga_detect_pg_exposure)" == "ok" ]] || return 1
  [[ "$(q 'SHOW listen_addresses')" == "" && "$(q 'SHOW unix_socket_permissions')" == "0700" ]] || return 1
  [[ "$(q "SELECT count(*) FROM pg_hba_file_rules WHERE auth_method = 'trust'")" == "0" ]]
}

@test "a role that may log in ends up able to create databases, said in one line when an existing one was changed" {
  start_trust_cluster
  id() { printf 'tester\n'; }
  local row name made attrs verdict said got rows
  # name | how the role is made | rolcanlogin rolcreatedb rolsuper afterwards | preflight verdict | line printed
  rows=(
    'no role yet||ttf|present|'
    'a login role without the right|CREATE ROLE tester LOGIN|ttf|present|PostgreSQL role tester may create databases now (CREATEDB was missing)'
    'a login role with the right|CREATE ROLE tester LOGIN CREATEDB|ttf|present|'
    'a superuser|CREATE ROLE tester LOGIN SUPERUSER NOCREATEDB|tft|present|'
    'a role barred from logging in|CREATE ROLE tester NOLOGIN|fff|absent|'
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name made attrs verdict said <<<"${row}"
    q 'DROP ROLE IF EXISTS tester' 2>/dev/null
    [[ -z "${made}" ]] || q "${made}"
    run ga_pg_ensure_role
    [[ "${status}" -eq 0 && "${output}" == "${said}" ]] || { printf '%s: status=%s %s\n' "${name}" "${status}" "${output}"; return 1; }
    got="$(q "SELECT rolcanlogin, rolcreatedb, rolsuper FROM pg_roles WHERE rolname = 'tester'")"
    [[ "${got//|/}" == "${attrs}" && "$(ga_detect_postgres_role)" == "${verdict}" ]] || { printf '%s: %s\n' "${name}" "${got}"; return 1; }
  done
}

@test "a role that may not give itself CREATEDB lets the step go on, with the statement that settles it for a superuser" {
  start_trust_cluster
  id() { printf 'first.last\n'; }
  q 'CREATE ROLE "first.last" LOGIN'
  PGUSER=first.last run ga_pg_ensure_role
  [[ "${status}" -eq 0 && "$(ga_detect_postgres_role)" == "absent" ]] || { echo "status=${status}: ${output}"; return 1; }
  [[ "${lines[${#lines[@]} - 1]}" == *"as a PostgreSQL superuser: ALTER ROLE "* ]] || { echo "${output}"; return 1; }
  q "${output##*superuser: }"
  [[ "$(ga_detect_postgres_role)" == "present" ]]
}

@test "no server on the socket reads as down and harden is a no-op" {
  [[ "$(ga_detect_pg_exposure)" == "down" ]] || return 1
  run ga_pg_harden
  [[ "${status}" -eq 0 && -z "${output}" ]]
}
