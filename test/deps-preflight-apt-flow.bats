#!/usr/bin/env bats
# shellcheck disable=SC2016,SC2030,SC2031  # stub and driver bodies are literal on purpose; ${output} is the bats run result
# The dependency preflight ON the apt backend, driven through the launcher's own orchestrator code:
# what the consent summary shows, where the one apt step sits (after consent, unframed, once), that
# no Homebrew-shaped step runs beside it, and that a host the selected package manager cannot finish
# is stopped with a named list before anything is asked or installed.
#
# DRIVEN, hermetic: each row sources ./glass-atrium as a library (the main-guard skips main — the
# deps-preflight-exec-harness.sh idiom), scripts every detect verdict, and replaces the apt worker
# itself with a recorder. Nothing here can reach a package manager: the worker is a stub, and
# apt-get / sudo / systemctl / service / runuser are additionally shadowed by shell functions that
# record a LEAK, which every row asserts is absent.
#
# Run via: bats test/deps-preflight-apt-flow.bats

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
LAUNCHER="${GA}/glass-atrium"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  SANDBOX="$(mktemp -d -t ga-apt-flow.XXXXXX)"
  mkdir -p "${SANDBOX}/sock" "${SANDBOX}/home"
  # the scaffold every driver sources right after the launcher.
  cat >"${SANDBOX}/scaffold.sh" <<'SCAFFOLD'
# match run_gate_quiet's runtime: the real preflight executes with -e off and no ERR trap.
set +e
trap - ERR EXIT INT TERM

REC_FILE="$(mktemp "${SANDBOX}/rec.XXXXXX")"
_r() { printf '%s\n' "$1" >>"${REC_FILE}"; }

# --- nothing real may be reached: a LEAK row fails the test ---
apt-get() { _r "LEAK:apt-get $*"; return 97; }
sudo() { _r "LEAK:sudo $*"; return 97; }
systemctl() { _r "LEAK:systemctl $*"; return 97; }
service() { _r "LEAK:service $*"; return 97; }
runuser() { _r "LEAK:runuser $*"; return 97; }

# --- the scripted host (rows overwrite these before driving) ---
SC_PG="present-but-down"
SC_ROLE="present-but-down"
SC_APT_SET="postgresql
postgresql-contrib
tmux"
SC_MANUAL=""
SC_CONSENT_RC=0
SC_APT_RC=0

ga_detect_xcode_clt() { printf 'present\n'; }
ga_detect_node() { printf 'present\n'; }
ga_detect_bun() { printf 'present\n'; }
ga_detect_cli_tool() { printf 'present\n'; }
ga_detect_sqlite_fts5() { printf 'present\n'; }
ga_detect_postgres() { printf '%s\n' "${SC_PG}"; }
ga_detect_postgres_role() { printf '%s\n' "${SC_ROLE}"; }
ga_detect_postgres_utc() { printf 'down\n'; }
ga_pg_data_dir_initialized() { printf 'yes\n'; }
ga_detect_claude_cli() { printf 'present\n'; }
ga_detect_claude_auth() { printf 'present\n'; }
ga_detect_fakechat() { printf 'present\n'; }
ga_marketplace_present() { printf 'yes\n'; }
ga_detect_python_libs() { printf 'present\n'; }
ga_python_missing_set() { :; }
ga_warn_postgres_version() { :; }
ga_apt_missing_set() { printf '%s' "${SC_APT_SET}"; }
ga_manual_missing_set() { printf '%s' "${SC_MANUAL}"; }
ga_root_prefix() { printf 'sudo '; }

# --- the apt worker: a recorder that leaves the host provisioned, never the real one ---
ga_apt_bootstrap() {
  _r 'apt_step'
  [[ "${SC_APT_RC}" -eq 0 ]] || return "${SC_APT_RC}"
  SC_PG="present"
  SC_ROLE="present"
  SC_APT_SET=""
  return 0
}

# --- step runners: record HOW a step was run; only the unframed runner executes its token ---
preflight_run_or_bail() {
  _r "unframed:$1"
  "$2"
}
preflight_run_or_bail_framed() { _r "framed:$1"; }
preflight_panel_step_or_bail() { _r "panel:$1"; }
preflight_bracket() { "$@"; }
preflight_grouped_consent() {
  local line
  _r 'consent'
  for line in "$@"; do _r "consent-line:${line}"; done
  return "${SC_CONSENT_RC}"
}

# --- interactive gates + render: inert ---
preflight_guide_xcode_clt() { return 0; }
preflight_guide_claude_auth() { return 0; }
token_already_provisioned() { return 0; }
preflight_install_fakechat() { return 0; }
preflight_install_python_libs() { return 0; }
_preflight_fakechat_boxed() { return 0; }
_preflight_python_libs_boxed() { return 0; }
preflight_keg_path_inject() { :; }
preflight_keg_path_inject_pg() { :; }
preflight_eval_brew_shellenv() { :; }
preflight_path_prepend() { :; }
preflight_release_tty() { :; }
preflight_ensure_tty() { _r 'ensure_tty'; }
enter_run_state() { :; }
build_run_bar() { :; }
start_idle_spinner() { :; }
stop_idle_spinner() { :; }
redraw_frame_inplace() { :; }
draw_workbox() { :; }
c() { printf '%s' "${2:-}"; }
tp() { :; }
tty_line() { :; }
tty_out() { :; }
preflight_line() { :; }
preflight_out() { :; }
TTY="/dev/null"
PREFLIGHT_TTY_OWNED="false"
SCAFFOLD
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# drive BACKEND BODY — run BODY inside the scaffolded launcher on the named backend. The driver
# prints `rc=<n>` then the recorder; stderr is folded into ${output}.
drive() {
  local driver="${SANDBOX}/driver.sh"
  {
    printf '#!/bin/bash\n'
    printf '# shellcheck source=/dev/null\n'
    printf 'source "$1"\n'
    printf 'SANDBOX="$2"\n'
    printf 'source "$2/scaffold.sh"\n'
    printf '%s\n' "$2"
    printf 'printf "rc=%%s\\n" "${rc:-0}"\n'
    printf 'cat "${REC_FILE}"\n'
  } >"${driver}"
  run env HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/home/.glass-atrium" \
    GA_PG_SOCKET="${SANDBOX}/sock" GA_PKG_MANAGER="$1" \
    bash "${driver}" "${LAUNCHER}" "${SANDBOX}" </dev/null
}

# count of recorder rows matching an anchored pattern.
rec_count() {
  grep -c -- "$1" <<<"${output}" || true
}

no_leak() {
  [[ "${output}" != *"LEAK:"* ]] || {
    echo "a real root tool was reached: ${output}"
    return 1
  }
}

# --- consent summary -----------------------------------------------------------------------------

@test "summary(apt): shows the apt step's lines and no Homebrew service or role command" {
  drive apt '
    preflight_build_summary
    printf "%s" "${PREFLIGHT_SUMMARY}"
  '
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"sudo apt-get update && sudo apt-get install -y postgresql postgresql-contrib tmux"* ]] || return 1
  [[ "${output}" == *"start the PostgreSQL service if it is not running (sudo systemctl start postgresql)"* ]] || return 1
  [[ "${output}" == *"create the PostgreSQL role "*" if it is missing (as the postgres system user)"* ]] || return 1
  [[ "${output}" != *"brew"* ]] || return 1
  no_leak
}

@test "summary(brew): unchanged — the Homebrew service start and role lines, no apt line" {
  drive brew '
    SC_ROLE="absent"
    ga_brew_missing_set() { :; }
    ga_detect_homebrew() { printf "present\n"; }
    preflight_build_summary
    printf "%s" "${PREFLIGHT_SUMMARY}"
    printf "\nwant-start=%s\nwant-role=%s\n" "$(ga_cmd_pg_service_start)" "$(ga_cmd_pg_create_role)"
  '
  [[ "${status}" -eq 0 ]] || return 1
  local want_start want_role
  want_start="$(awk -F= '/^want-start=/{print $2}' <<<"${output}")"
  want_role="$(awk -F= '/^want-role=/{print $2}' <<<"${output}")"
  [[ -n "${want_start}" && -n "${want_role}" ]] || return 1
  # each builder's line appears twice: once in the summary, once in the want- echo.
  [[ "$(grep -c -F -- "${want_start}" <<<"${output}")" -eq 2 ]] || return 1
  [[ "$(grep -c -F -- "${want_role}" <<<"${output}")" -eq 2 ]] || return 1
  [[ "${output}" != *"apt-get"* ]]
}

# --- step counting -------------------------------------------------------------------------------

@test "count(apt): the service start and role are part of the unframed apt step, not framed steps" {
  drive apt '
    SC_ROLE="absent"
    preflight_count_and_gate
    printf "group1=%s total=%s\n" "${PREFLIGHT_GROUP1_RUNNABLE}" "${STEP_TOTAL}"
  '
  [[ "${output}" == *"group1=0 total=0"* ]] || {
    echo "${output}"
    return 1
  }
}

@test "count(brew): unchanged — a stopped server and a missing role are two framed steps" {
  drive brew '
    SC_ROLE="absent"
    ga_brew_missing_set() { :; }
    preflight_count_and_gate
    printf "group1=%s total=%s\n" "${PREFLIGHT_GROUP1_RUNNABLE}" "${STEP_TOTAL}"
  '
  [[ "${output}" == *"group1=2 total=2"* ]] || {
    echo "${output}"
    return 1
  }
}

# --- the two orchestrator paths ------------------------------------------------------------------

# both paths: consent first, then ONE unframed apt step, then no PostgreSQL / Homebrew step at all.
assert_one_apt_step() {
  [[ "${output}" == *"rc=0"* ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(rec_count '^apt_step$')" -eq 1 ]]
  [[ "$(rec_count '^unframed:system packages + PostgreSQL (apt-get)$')" -eq 1 ]]
  [[ "$(rec_count '^unframed:')" -eq 1 ]]
  [[ "$(rec_count '^framed:')" -eq 0 && "$(rec_count '^panel:')" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  # order: the consent row precedes the step row.
  local consent_ln step_ln
  consent_ln="$(grep -n '^consent$' <<<"${output}" | head -1 | cut -d: -f1)"
  step_ln="$(grep -n '^apt_step$' <<<"${output}" | head -1 | cut -d: -f1)"
  [[ -n "${consent_ln}" && -n "${step_ln}" && "${consent_ln}" -lt "${step_ln}" ]]
  # the consent the user saw named the apt command.
  [[ "${output}" == *"consent-line:sudo apt-get update && sudo apt-get install -y postgresql postgresql-contrib tmux"* ]]
  no_leak
}

@test "scroll(apt): one unframed apt step after consent, no framed PostgreSQL or Homebrew step" {
  drive apt '
    preflight_build_summary
    rc=0
    _run_dependency_preflight_scroll || rc=$?
  '
  assert_one_apt_step
}

@test "boxed(apt): one unframed apt step after consent, no framed PostgreSQL or Homebrew step" {
  drive apt '
    preflight_build_summary
    rc=0
    _run_dependency_preflight_boxed || rc=$?
  '
  assert_one_apt_step
}

@test "scroll(apt): a declined consent runs nothing" {
  drive apt '
    SC_CONSENT_RC=1
    preflight_build_summary
    rc=0
    _run_dependency_preflight_scroll || rc=$?
  '
  [[ "${output}" == *"rc=1"* ]] || return 1
  [[ "$(rec_count '^apt_step$')" -eq 0 && "$(rec_count '^unframed:')" -eq 0 ]] || return 1
  no_leak
}

@test "boxed(apt): a failed apt step aborts with its own rc and nothing runs after it" {
  drive apt '
    SC_APT_RC=42
    preflight_build_summary
    rc=0
    _run_dependency_preflight_boxed || rc=$?
  '
  [[ "${output}" == *"rc=42"* ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(rec_count '^panel:')" -eq 0 && "$(rec_count '^framed:')" -eq 0 ]] || return 1
  no_leak
}

@test "scroll(apt): a provisioned host never enters the apt step" {
  drive apt '
    SC_PG="present" SC_ROLE="present" SC_APT_SET=""
    preflight_build_summary
    printf "summary=[%s]\n" "${PREFLIGHT_SUMMARY}"
    rc=0
    _run_dependency_preflight_scroll || rc=$?
  '
  [[ "${output}" == *"summary=[]"* && "${output}" == *"rc=0"* ]] || return 1
  [[ "$(rec_count '^apt_step$')" -eq 0 && "$(rec_count '^consent$')" -eq 0 ]] || return 1
  no_leak
}

# --- what the package manager cannot install -----------------------------------------------------

@test "manual(apt): Node.js and bun are listed and the preflight stops before consent or install" {
  drive apt '
    SC_MANUAL="Node.js 24 or newer, with npm (https://nodejs.org/en/download)
bun (https://bun.sh)"
    rc=0
    run_dependency_preflight || rc=$?
  '
  [[ "${output}" == *"rc=1"* ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"FATAL: these dependencies are not in the stock apt repositories."* ]] || return 1
  [[ "${output}" == *"         - Node.js 24 or newer, with npm (https://nodejs.org/en/download)"* ]] || return 1
  [[ "${output}" == *"         - bun (https://bun.sh)"* ]] || return 1
  [[ "$(rec_count '^consent$')" -eq 0 && "$(rec_count '^apt_step$')" -eq 0 && "$(rec_count '^ensure_tty$')" -eq 0 ]] || return 1
  no_leak
}

@test "manual(none): an unrecognized system names both supported package managers and installs nothing" {
  drive none '
    SC_MANUAL="tmux
PostgreSQL 14 or newer"
    rc=0
    run_dependency_preflight || rc=$?
  '
  [[ "${output}" == *"rc=1"* ]] || return 1
  [[ "${output}" == *"FATAL: no supported package manager found (Homebrew on macOS, apt-get on Debian/Ubuntu)."* ]] || return 1
  [[ "${output}" == *"install the following by hand, then re-run"* ]] || return 1
  [[ "${output}" == *"         - tmux"* && "${output}" == *"         - PostgreSQL 14 or newer"* ]] || return 1
  [[ "$(rec_count '^consent$')" -eq 0 && "$(rec_count '^apt_step$')" -eq 0 ]] || return 1
  no_leak
}

@test "manual: an empty set does not stop a provisioned host" {
  drive apt '
    SC_PG="present" SC_ROLE="present" SC_APT_SET=""
    rc=0
    run_dependency_preflight || rc=$?
  '
  [[ "${output}" == *"rc=0"* ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"all dependencies present"* ]] || return 1
  no_leak
}
