#!/usr/bin/env bats
# launchd-log-dir.bats — the owner-only log dir a job's output goes to. lib/ga-launchd.sh owns it
# (get_launchd_log_dir names it, ensure_launchd_log_dir makes it); the installer calls that function
# directly and the updater (scripts/update.sh → update_launchd_log_dir) calls it from the install's
# lib/. Both run here with HOME in a temp dir and under a chmod that reads its words as BSD chmod
# does (test/lib/bsd-chmod-stub.bash), so the macOS reading runs on every platform.
#
# Run via: bats test/launchd-log-dir.bats

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
load 'lib/stat-mode'
load 'lib/bsd-chmod-stub'

setup() {
  make_bsd_chmod "${BATS_TEST_TMPDIR}/bin"
  TEST_HOME="${BATS_TEST_TMPDIR}/home"
  LOG_DIR="${TEST_HOME}/.glass-atrium/logs"
  # A dir that is already there and wider than 0700: the mkdir leaves it alone, so the chmod decides.
  mkdir -p -- "${LOG_DIR}"
  chmod -- 755 "${LOG_DIR}"
}

# run_installer [HOME] — ensure_launchd_log_dir as the installer reaches it: the lib loaded, the env set up.
run_installer() {
  local home="${1:-${TEST_HOME}}"
  run env HOME="${home}" GA_DATA_ROOT="${home}/.glass-atrium" PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" \
    bash -c 'source "$1/lib/ga-core.sh" && ga_init_env "$1" && ensure_launchd_log_dir' _ "${GA}"
}

# run_updater_at ROOT HOME — update_launchd_log_dir with ROOT as the install root, so it loads ROOT's lib/.
run_updater_at() {
  run env HOME="${2}" GA_DATA_ROOT="${2}/.glass-atrium" GA_ROOT="${1}" PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" \
    bash -c 'source "$1/scripts/update.sh" && update_launchd_log_dir' _ "${GA}"
}

# run_updater [HOME] — the updater with this tree as the install root.
run_updater() {
  run_updater_at "${GA}" "${1:-${TEST_HOME}}"
}

@test "the installer tightens its log dir under a chmod that takes every word after the mode as a file" {
  run_installer
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  [[ "$(mode_of "${LOG_DIR}")" == "700" ]] || {
    echo "log dir mode: $(mode_of "${LOG_DIR}")"
    return 1
  }
  [[ "$(cat "${BSD_CHMOD_OPERANDS}")" == "${LOG_DIR}" ]]
}

@test "the updater tightens the same log dir through the install's lib and names it" {
  run_updater
  [[ "${status}" -eq 0 && "${output}" == "${LOG_DIR}" ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  [[ "$(mode_of "${LOG_DIR}")" == "700" ]] || {
    echo "log dir mode: $(mode_of "${LOG_DIR}")"
    return 1
  }
  [[ "$(cat "${BSD_CHMOD_OPERANDS}")" == "${LOG_DIR}" ]]
}

@test "a log dir that is a symlink stops the installer with a message and the updater with exit 1 and no dir name" {
  local home="${BATS_TEST_TMPDIR}/linked-home"
  mkdir -p -- "${home}/.glass-atrium" "${BATS_TEST_TMPDIR}/elsewhere"
  ln -s "${BATS_TEST_TMPDIR}/elsewhere" "${home}/.glass-atrium/logs"
  run_installer "${home}"
  [[ "${status}" -ne 0 && "${output}" == *"is a symlink"* ]] || {
    echo "installer exit ${status}: ${output}"
    return 1
  }
  run_updater "${home}"
  [[ "${status}" -eq 1 && -z "${output}" ]] || {
    echo "updater exit ${status}: ${output}"
    return 1
  }
  [[ ! -s "${BSD_CHMOD_OPERANDS}" ]]
}

@test "an install whose lib has no log-dir function gives the updater exit 1 and no dir name" {
  local root="${BATS_TEST_TMPDIR}/older-install"
  mkdir -p -- "${root}/lib"
  printf 'ga_init_env() { :; }\n' >"${root}/lib/ga-core.sh"
  run_updater_at "${root}" "${TEST_HOME}"
  [[ "${status}" -eq 1 && -z "${output}" ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  [[ ! -s "${BSD_CHMOD_OPERANDS}" ]]
}
