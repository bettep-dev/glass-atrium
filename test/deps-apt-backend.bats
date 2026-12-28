#!/usr/bin/env bats
# shellcheck disable=SC2016  # stub bodies are literal on purpose
# apt backend of the dependency preflight (lib/ga-deps.sh): which package manager a host gets,
# what the apt step would install, what is left for the user, the consent lines, and the step
# itself (package install → PostgreSQL service start → peer-auth role).
#
# Hermetic: the lib is sourced in a child bash whose PATH holds ONLY this suite's stubs plus a
# handful of symlinked coreutils, so no real apt-get, dpkg-query, sudo, systemctl, service, runuser
# or psql can resolve — every one of those is a recording stub. The stubs keep a tiny host model in
# ${STATE}: `pg_up` (the server accepts connections), `role` (the invoking user's role exists) and
# `role_lacks_createdb` (non-empty: that role may not create databases); the apt-get stub "installs"
# a package by copying its staged commands onto PATH.
#
# Run via: bats test/deps-apt-backend.bats

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  SANDBOX="$(mktemp -d -t ga-apt-backend.XXXXXX)"
  STUB_BIN="${SANDBOX}/bin"
  STAGED="${SANDBOX}/staged"
  STATE="${SANDBOX}/state"
  CALLS="${SANDBOX}/calls.log"
  mkdir -p "${STUB_BIN}" "${STAGED}" "${STATE}" "${SANDBOX}/home"
  : >"${CALLS}"
  printf '1000\n' >"${STATE}/uid"
  local t
  for t in bash cat sed head sleep env cp touch grep; do
    ln -sf "$(command -v "${t}")" "${STUB_BIN}/${t}"
  done
  stub id '
    case "$*" in
      -u) cat "${STATE}/uid" ;;
      -un) printf "tester\n" ;;
      *) exit 1 ;;
    esac'
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# stub NAME BODY [DIR] — an executable ${DIR:-STUB_BIN}/NAME. Every stub sees STATE, CALLS,
# STAGED and STUB_BIN.
stub() {
  local dir="${3:-${STUB_BIN}}"
  mkdir -p "${dir}"
  {
    printf '#!/bin/bash\n'
    printf 'STATE=%q CALLS=%q STAGED=%q STUB_BIN=%q\n' "${STATE}" "${CALLS}" "${STAGED}" "${STUB_BIN}"
    printf '%s\n' "$2"
  } >"${dir}/$1"
  chmod +x "${dir}/$1"
}

# present NAME... — bare presence stubs (exit 0).
present() {
  local name
  for name in "$@"; do stub "${name}" 'exit 0'; done
}

stub_uname() {
  stub uname "printf '%s\\n' '$1'"
}

# the psql model. $1 = target dir (STUB_BIN = installed now, STAGED/<pkg> = arrives with apt).
#   --version            → a PostgreSQL 16 client
#   SELECT 1 / catalog   → needs pg_up, and a role (the invoking user's, or the postgres system user)
#   CREATE ROLE (stdin)  → only as the postgres system user; creates the role, and an ALTER ROLE …
#                          CREATEDB in the same script gives an existing one that right
stub_psql() {
  stub psql '
    if [[ "$1" == "--version" ]]; then
      printf "psql (PostgreSQL) 16.4\n"
      exit 0
    fi
    who="${AS_POSTGRES:+postgres}"
    who="${who:-user}"
    sql=""
    case "$*" in
      *"-tAc"*) ;;
      *) sql="$(cat)" ;;
    esac
    printf "psql[%s] %s\n" "${who}" "$*" >>"${CALLS}"
    [[ -e "${STATE}/pg_up" ]] || exit 2
    case "${sql}" in
      *"CREATE ROLE"*)
        printf "%s\n" "${sql}" >"${STATE}/role_sql"
        [[ "${who}" == "postgres" ]] || exit 2
        [[ ! -e "${STATE}/role" || "${sql}" == *"ALTER ROLE"*" CREATEDB"* ]] && : >"${STATE}/role_lacks_createdb"
        touch "${STATE}/role"
        exit 0
        ;;
      *"FROM pg_roles"*)
        [[ "${who}" == "postgres" || -e "${STATE}/role" ]] || exit 2
        [[ -e "${STATE}/role" && ! -s "${STATE}/role_lacks_createdb" ]] && printf "1\n"
        exit 0
        ;;
      *) ;;
    esac
    [[ "${who}" == "postgres" || -e "${STATE}/role" ]] || exit 2
    exit 0' "$1"
  stub pg_isready '
    printf "pg_isready %s\n" "$*" >>"${CALLS}"
    [[ -e "${STATE}/pg_up" ]]' "$1"
}

# the root-side stubs: apt-get, dpkg-query, sudo, runuser, systemctl, service.
stub_apt_host() {
  stub apt-get '
    printf "apt-get[frontend=%s] %s\n" "${DEBIAN_FRONTEND:-}" "$*" >>"${CALLS}"
    [[ "$1" == "update" && -e "${STATE}/apt_update_fails" ]] && exit 100
    if [[ "$1" == "install" ]]; then
      shift
      for pkg in "$@"; do
        [[ -d "${STAGED}/${pkg}" ]] && cp "${STAGED}/${pkg}/"* "${STUB_BIN}/"
      done
      # Debian starts a freshly installed cluster by itself.
      [[ -e "${STATE}/apt_starts_pg" ]] && touch "${STATE}/pg_up"
    fi
    exit 0'
  present dpkg-query
  stub sudo '
    printf "sudo %s\n" "$*" >>"${CALLS}"
    if [[ "$1" == "-u" && "$2" == "postgres" ]]; then
      shift 2
      AS_POSTGRES=1 exec "$@"
    fi
    exec "$@"'
  stub runuser '
    printf "runuser %s\n" "$*" >>"${CALLS}"
    [[ "$1" == "-u" && "$2" == "postgres" && "$3" == "--" ]] || exit 1
    shift 3
    AS_POSTGRES=1 exec "$@"'
  stub systemctl '
    printf "systemctl %s\n" "$*" >>"${CALLS}"
    [[ -e "${STATE}/systemctl_fails" ]] && exit 1
    touch "${STATE}/pg_up"'
  stub service '
    printf "service %s\n" "$*" >>"${CALLS}"
    [[ -e "${STATE}/service_fails" ]] && exit 1
    touch "${STATE}/pg_up"'
}

# everything the preflight probes, already installed and healthy.
provisioned_host() {
  stub_psql "${STUB_BIN}"
  touch "${STATE}/pg_up" "${STATE}/role"
  present sqlite3 tmux jq git curl lsof rsync bun python3
  stub node 'printf "v24.3.0\n"'
}

# deps SNIPPET — run SNIPPET with lib/ga-deps.sh sourced, on the stub-only PATH.
deps() {
  run env -i PATH="${STUB_BIN}" HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/home/.glass-atrium" \
    ${GA_PKG_MANAGER:+GA_PKG_MANAGER="${GA_PKG_MANAGER}"} \
    bash -c '
      PG_SOCKET="/var/run/postgresql"
      GA_PG_WAIT_TIMEOUT_SECS=2
      source "$1/lib/ga-deps.sh"
      eval "$2"
    ' _ "${GA}" "$1" </dev/null
}

calls() { cat "${CALLS}"; }

# --- which package manager -----------------------------------------------------------------------

@test "pkg manager: macOS is always Homebrew, even with apt-get on PATH" {
  stub_uname Darwin
  stub_apt_host
  deps ga_pkg_manager
  [[ "${status}" -eq 0 && "${output}" == "brew" ]]
}

@test "pkg manager: Linux with apt-get and dpkg-query is apt" {
  stub_uname Linux
  stub_apt_host
  deps ga_pkg_manager
  [[ "${status}" -eq 0 && "${output}" == "apt" ]]
}

@test "pkg manager: Linux without apt is none — brew on PATH is not picked up, nothing is guessed" {
  stub_uname Linux
  present brew dnf pacman zypper
  deps ga_pkg_manager
  [[ "${status}" -eq 0 && "${output}" == "none" ]]
}

@test "pkg manager: GA_PKG_MANAGER pins the answer; an unknown value is ignored" {
  stub_uname Linux
  stub_apt_host
  GA_PKG_MANAGER=brew deps ga_pkg_manager
  [[ "${output}" == "brew" ]] || return 1
  GA_PKG_MANAGER=none deps ga_pkg_manager
  [[ "${output}" == "none" ]] || return 1
  GA_PKG_MANAGER=yum deps ga_pkg_manager
  [[ "${output}" == "apt" ]]
}

@test "apt backend: Homebrew is not a dependency and the brew batch is empty" {
  stub_uname Linux
  stub_apt_host
  deps 'ga_detect_homebrew; printf "batch=[%s]\n" "$(ga_cmd_brew_batch)"; printf "set=[%s]\n" "$(ga_brew_missing_set)"'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${lines[0]}" == "present" && "${lines[1]}" == "batch=[]" && "${lines[2]}" == "set=[]" ]] || {
    echo "${output}"
    return 1
  }
}

# --- what apt installs, what stays manual --------------------------------------------------------

@test "apt set: a bare host lists the server, sqlite3, the CLI tools and python" {
  stub_uname Linux
  stub_apt_host
  deps ga_apt_missing_set
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == $'postgresql\npostgresql-contrib\nsqlite3\ntmux\njq\ngit\ncurl\nlsof\nrsync\npython3\npython3-venv\npython3-pip' ]] || {
    echo "${output}"
    return 1
  }
}

@test "apt set: a provisioned host is empty and the step has no work" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  deps 'printf "set=[%s]\n" "$(ga_apt_missing_set)"; ga_apt_bootstrap_needed; printf "label=[%s]\n" "$(ga_label_apt_bootstrap)"'
  [[ "${lines[0]}" == "set=[]" && "${lines[1]}" == "no" && "${lines[2]}" == "label=[]" ]] || {
    echo "${output}"
    return 1
  }
}

@test "apt set: a stopped server is never given a second server package" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  rm "${STATE}/pg_up"
  deps 'printf "set=[%s]\n" "$(ga_apt_missing_set)"; ga_apt_bootstrap_needed'
  [[ "${lines[0]}" == "set=[]" && "${lines[1]}" == "yes" ]] || {
    echo "${output}"
    return 1
  }
}

@test "apt set: python3-venv and pip are added only while the python step has work and lacks them" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  # python3 with no importable library; the words in STATE/python_has switch the two capabilities on.
  stub python3 '
    case "$*" in
      "-m pip --version") grep -qw pip "${STATE}/python_has" ;;
      "-I -c import venv, ensurepip") grep -qw venv_module "${STATE}/python_has" ;;
      -c*) exit 1 ;;
      *) exit 0 ;;
    esac'
  # name | capabilities present | expected set (space-joined)
  local rows=(
    'no venv module, no pip||python3-venv python3-pip'
    'pip only|pip|python3-venv'
    'venv module only|venv_module|python3-pip'
    'both|venv_module pip|'
  )
  local row name have want
  for row in "${rows[@]}"; do
    IFS='|' read -r name have want <<<"${row}"
    printf '%s\n' "${have}" >"${STATE}/python_has"
    deps ga_apt_missing_set
    [[ "$(printf '%s' "${output}" | tr '\n' ' ' | sed 's/ $//')" == "${want}" ]] || {
      echo "${name}: got [${output}], expected [${want}]"
      return 1
    }
  done
}

@test "apt set: a working user-site install on a python3 without the venv module asks for python3-venv" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  # every library imports, pip runs, but no environment can be built yet
  stub python3 '
    case "$*" in
      "-I -c import venv, ensurepip") exit 1 ;;
      *) exit 0 ;;
    esac'
  deps ga_apt_missing_set
  [[ "${output}" == "python3-venv" ]] || {
    echo "${output}"
    return 1
  }
}

@test "manual set: apt leaves only Node.js 24+ and bun to the user" {
  stub_uname Linux
  stub_apt_host
  stub node 'printf "v22.11.0\n"'
  deps ga_manual_missing_set
  [[ "${status}" -eq 0 && "${#lines[@]}" -eq 2 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${lines[0]}" == "Node.js 24 or newer"* && "${lines[1]}" == "bun "* ]]
}

@test "manual set: apt names a sqlite3 that lacks FTS5 (a reinstall would not add it)" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  stub sqlite3 'exit 1'
  deps 'ga_manual_missing_set; printf "\napt=[%s]\n" "$(ga_apt_missing_set)"'
  [[ "${lines[0]}" == "sqlite3 built with the FTS5 extension" && "${lines[1]}" == "apt=[]" ]] || {
    echo "${output}"
    return 1
  }
}

@test "manual set: no package manager lists everything missing, by name" {
  stub_uname Linux
  deps ga_manual_missing_set
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"Node.js 24 or newer"* && "${output}" == *"bun "* ]] || return 1
  [[ "${output}" == *"sqlite3 built with the FTS5 extension"* ]] || return 1
  [[ "${output}" == *"PostgreSQL 14 or newer"*"login role named tester that can create databases"* ]] || return 1
  [[ "${output}" == *$'\ntmux\njq\ngit\ncurl\nlsof\nrsync\n'* ]] || return 1
  [[ "${output}" == *"python3 with pip"* ]]
}

@test "manual set: no package manager, server installed but unreachable, names the socket setting" {
  stub_uname Linux
  provisioned_host
  rm "${STATE}/pg_up"
  deps ga_manual_missing_set
  [[ "${#lines[@]}" -eq 1 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"reachable through /var/run/postgresql"*"GA_PG_SOCKET"* ]]
}

@test "manual set: always empty on the Homebrew backend" {
  stub_uname Darwin
  deps ga_manual_missing_set
  [[ "${status}" -eq 0 && -z "${output}" ]]
}

# --- consent lines -------------------------------------------------------------------------------

@test "label: a bare host shows the exact sudo commands, the service start and the role" {
  stub_uname Linux
  stub_apt_host
  deps ga_label_apt_bootstrap
  [[ "${#lines[@]}" -eq 3 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${lines[0]}" == "sudo apt-get update && sudo apt-get install -y postgresql postgresql-contrib sqlite3 tmux jq git curl lsof rsync python3 python3-venv python3-pip" ]] || return 1
  [[ "${lines[1]}" == *"(sudo systemctl start postgresql)" ]] || return 1
  [[ "${lines[2]}" == "create the PostgreSQL role tester if it is missing (as the postgres system user); give it CREATEDB if it exists without that right" ]]
}

@test "label: root gets no sudo prefix" {
  stub_uname Linux
  stub_apt_host
  printf '0\n' >"${STATE}/uid"
  deps ga_label_apt_bootstrap
  [[ "${lines[0]}" == "apt-get update && apt-get install -y "* ]] || return 1
  [[ "${output}" != *"sudo"* ]]
}

@test "label: a live server that only lacks the role shows the role line alone" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  rm "${STATE}/role"
  # the invoking user cannot connect without a role, so the server probe is run as a user who can.
  deps 'ga_detect_postgres() { printf "present\n"; }; ga_detect_postgres_role() { printf "absent\n"; }; ga_label_apt_bootstrap'
  [[ "${output}" == "create the PostgreSQL role tester if it is missing (as the postgres system user); give it CREATEDB if it exists without that right" ]] || {
    echo "${output}"
    return 1
  }
}

# --- the step ------------------------------------------------------------------------------------

# stage what `apt-get install postgresql` brings: the client tools.
stage_postgresql() {
  stub_psql "${STAGED}/postgresql"
}

@test "step: bare host — update, one non-interactive install, then the role as the postgres user" {
  stub_uname Linux
  stub_apt_host
  stage_postgresql
  touch "${STATE}/apt_starts_pg"
  deps ga_apt_bootstrap
  [[ "${status}" -eq 0 ]] || {
    echo "status=${status}: ${output}"
    calls
    return 1
  }
  run calls
  [[ "${lines[0]}" == "sudo apt-get update" ]] || return 1
  [[ "${lines[1]}" == "apt-get[frontend=] update" ]] || return 1
  [[ "${lines[2]}" == "sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y postgresql postgresql-contrib sqlite3 tmux jq git curl lsof rsync python3 python3-venv python3-pip" ]] || return 1
  [[ "${lines[3]}" == "apt-get[frontend=noninteractive] install -y postgresql postgresql-contrib sqlite3 tmux jq git curl lsof rsync python3 python3-venv python3-pip" ]] || return 1
  [[ "${output}" == *"sudo systemctl start postgresql"* ]] || return 1
  [[ "${output}" == *"sudo -u postgres psql -h /var/run/postgresql -d postgres -v ON_ERROR_STOP=1 -v rolename=tester -q"* ]] || return 1
  [[ -e "${STATE}/role" ]] || return 1
  grep -q "CREATE ROLE %I LOGIN CREATEDB NOSUPERUSER" "${STATE}/role_sql"
  if grep -q "LOGIN SUPERUSER" "${STATE}/role_sql"; then return 1; fi
  grep -q "WHERE NOT EXISTS" "${STATE}/role_sql"
}

@test "step: the role statement run with no runner is the same one, as the invoking user" {
  stub_uname Linux
  stub_apt_host
  stub_psql "${STUB_BIN}"
  touch "${STATE}/pg_up"
  deps ga_pg_ensure_role
  # the host model lets only the postgres user create a role, so this call is refused after it is recorded
  [[ "${status}" -eq 2 ]] || { echo "status=${status}: ${output}"; return 1; }
  run calls
  [[ "${output}" == "psql[user] -h /var/run/postgresql -d postgres -v ON_ERROR_STOP=1 -v rolename=tester -q" ]] || { echo "${output}"; return 1; }
  grep -q "CREATE ROLE %I LOGIN CREATEDB NOSUPERUSER" "${STATE}/role_sql"
  [[ ! -e "${STATE}/role" ]]
}

@test "step: a failed apt-get update stops before any install" {
  stub_uname Linux
  stub_apt_host
  touch "${STATE}/apt_update_fails"
  deps ga_apt_bootstrap
  [[ "${status}" -eq 1 ]] || return 1
  run calls
  [[ "${output}" != *"install"* && "${output}" != *"systemctl"* && "${output}" != *"psql"* ]] || {
    echo "${output}"
    return 1
  }
}

@test "step: a stopped server is started, waited for, and nothing is installed" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  rm "${STATE}/pg_up"
  deps ga_apt_bootstrap
  [[ "${status}" -eq 0 ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
  run calls
  [[ "${output}" != *"apt-get"* ]] || return 1
  [[ "${output}" == *"sudo systemctl start postgresql"* && "${output}" == *"pg_isready -h /var/run/postgresql"* ]] || return 1
  # the role already exists — no create.
  [[ "${output}" != *"sudo -u postgres"* ]]
}

@test "step: without a working systemd the service wrapper starts the server" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  rm "${STATE}/pg_up"
  touch "${STATE}/systemctl_fails"
  deps ga_apt_bootstrap
  [[ "${status}" -eq 0 ]] || return 1
  run calls
  [[ "${output}" == *"sudo systemctl start postgresql"*"sudo service postgresql start"* ]] || {
    echo "${output}"
    return 1
  }
}

@test "step: a server that cannot be started fails and names the client-only case" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  rm "${STATE}/pg_up"
  touch "${STATE}/systemctl_fails" "${STATE}/service_fails"
  deps ga_apt_bootstrap
  [[ "${status}" -eq 1 ]] || return 1
  [[ "${output}" == *"could not start the PostgreSQL service"* ]] || return 1
  [[ "${output}" == *"sudo apt-get install postgresql postgresql-contrib"* ]] || return 1
  run calls
  [[ "${output}" != *"sudo -u postgres"* ]]
}

@test "step: a running server that only lacks the role gets the role and nothing else" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  rm "${STATE}/role"
  deps ga_apt_bootstrap
  [[ "${status}" -eq 0 ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
  [[ -e "${STATE}/role" ]] || return 1
  run calls
  [[ "${output}" != *"apt-get"* ]] || return 1
  [[ "${output}" == *"sudo -u postgres psql -h /var/run/postgresql"* ]]
}

@test "step: a role that may not create databases gets that right, and the step has no work left" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  printf 'yes\n' >"${STATE}/role_lacks_createdb"
  deps 'ga_apt_bootstrap_needed; ga_apt_bootstrap; ga_apt_bootstrap_needed'
  [[ "${status}" -eq 0 && "${output}" == $'yes\nno' ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
  run calls
  [[ "${output}" == *"sudo -u postgres psql -h /var/run/postgresql"* && "${output}" != *"apt-get"* ]]
}

@test "step: a provisioned host calls neither sudo nor apt-get" {
  stub_uname Linux
  stub_apt_host
  provisioned_host
  deps ga_apt_bootstrap
  [[ "${status}" -eq 0 ]] || return 1
  run calls
  [[ "${output}" != *"sudo"* && "${output}" != *"apt-get"* && "${output}" != *"systemctl"* ]] || {
    echo "${output}"
    return 1
  }
}

@test "step: root runs apt-get directly and reaches postgres through runuser, never sudo" {
  stub_uname Linux
  stub_apt_host
  stage_postgresql
  touch "${STATE}/apt_starts_pg"
  printf '0\n' >"${STATE}/uid"
  deps ga_apt_bootstrap
  [[ "${status}" -eq 0 ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
  run calls
  [[ "${output}" != *"sudo"* ]] || return 1
  [[ "${lines[0]}" == "apt-get[frontend=] update" ]] || return 1
  [[ "${output}" == *"runuser -u postgres -- psql -h /var/run/postgresql"* ]]
}

@test "step: the builder emits the in-process token" {
  stub_uname Linux
  deps ga_cmd_apt_bootstrap
  [[ "${output}" == "ga_apt_bootstrap" ]]
}
