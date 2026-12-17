#!/usr/bin/env bats
# launchd-log-dir.bats — the owner-only log dir the installer (lib/ga-launchd.sh →
# ensure_launchd_log_dir) and the updater (scripts/update.sh → update_launchd_log_dir) make before a
# job loads. Each function is cut out of its file and run alone under a chmod that reads its words
# as BSD chmod does (test/lib/bsd-chmod-stub.bash), so the macOS reading runs on every platform.
#
# Run via: bats test/launchd-log-dir.bats

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
load 'lib/stat-mode'
load 'lib/bsd-chmod-stub'

setup() {
  make_bsd_chmod "${BATS_TEST_TMPDIR}/bin"
  LOG_DIR="${BATS_TEST_TMPDIR}/home/.glass-atrium/logs"
  # A dir that is already there and wider than 0700: the mkdir leaves it alone, so the chmod decides.
  mkdir -p -- "${LOG_DIR}"
  chmod -- 755 "${LOG_DIR}"
}

# run_cut FILE FUNCTION ENV_NAME — run FUNCTION from FILE alone, its log dir named through ENV_NAME.
run_cut() {
  local body
  body="$(sed -n "/^$2() {\$/,/^}\$/p" "$1")"
  [[ -n "${body}" ]] || {
    echo "$2 not found in $1"
    return 1
  }
  run env PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" "$3=${LOG_DIR}" \
    bash -c 'die() { printf "%s\n" "$*" >&2; exit 1; }; eval "$1"; "$2"' _ "${body}" "$2"
}

@test "the installer tightens its log dir under a chmod that takes every word after the mode as a file" {
  run_cut "${GA}/lib/ga-launchd.sh" ensure_launchd_log_dir GA_LAUNCHD_LOG_DIR
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  [[ "$(mode_of "${LOG_DIR}")" == "700" ]]
  [[ "$(cat "${BSD_CHMOD_OPERANDS}")" == "${LOG_DIR}" ]]
}

@test "the updater tightens its log dir and names it under a chmod that takes every word after the mode as a file" {
  run_cut "${GA}/scripts/update.sh" update_launchd_log_dir ATRIUM_UPDATE_LAUNCHD_LOG_DIR
  [[ "${status}" -eq 0 && "${output}" == "${LOG_DIR}" ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  [[ "$(mode_of "${LOG_DIR}")" == "700" ]]
  [[ "$(cat "${BSD_CHMOD_OPERANDS}")" == "${LOG_DIR}" ]]
}
