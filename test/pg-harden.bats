#!/usr/bin/env bats
# lib/ga-deps.sh restricts GA's PostgreSQL cluster to its owner: ga_detect_pg_exposure names a
# password-less login another local user can reach, ga_pg_harden fixes GA's own cluster (and only that),
# ga_pg_initdb makes a fresh cluster already restricted. Runs against a throwaway cluster on a private
# socket dir and port; skips where no initdb is on hand or the suite runs as root (initdb refuses root).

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

@test "no server on the socket reads as down and harden is a no-op" {
  [[ "$(ga_detect_pg_exposure)" == "down" ]] || return 1
  run ga_pg_harden
  [[ "${status}" -eq 0 && -z "${output}" ]]
}
