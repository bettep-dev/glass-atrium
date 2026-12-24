#!/usr/bin/env bats
# daemon-apply-backfill-log.bats — pins where the status-backfill post-step writes its log:
# an owner-only dir under the data root, never a shared /tmp path, and never through a
# symlink planted at the log path. The post-step block is cut out of daemon-apply.sh and
# run alone with a stub backfill script, so no database or apply cycle is needed.

SCRIPT="${BATS_TEST_DIRNAME}/../daemon-apply.sh"

setup() {
  FAKE_HOME="${BATS_TEST_TMPDIR}/home"
  mkdir -p "${FAKE_HOME}/.glass-atrium/scripts"
  printf '#!/usr/bin/env python3\nprint("backfill ran")\n' \
    >"${FAKE_HOME}/.glass-atrium/scripts/autoagent-status-backfill.py"
  chmod +x "${FAKE_HOME}/.glass-atrium/scripts/autoagent-status-backfill.py"
  BLOCK="${BATS_TEST_TMPDIR}/block.sh"
  {
    printf 'ts_now() { date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ; }\n'
    printf 'DRY_RUN=0\nCYCLE_DATE=2026-01-01\n'
    # the script's top sets PKG_PYTHON (ga_autoagent_python_bin); the block is cut out below it
    printf 'PKG_PYTHON=python3\n'
    sed -n '/^# -- Post-step: status backfill reconciliation/,/^fi$/p' "${SCRIPT}"
  } >"${BLOCK}"
}

# get_file_state PATH — "absent", or the file's size and modification time.
get_file_state() {
  if [[ ! -e "$1" && ! -L "$1" ]]; then
    printf 'absent\n'
  else
    stat -c '%s %Y' "$1" 2>/dev/null || stat -f '%z %m' "$1"
  fi
}

@test "the backfill log lands in an owner-only data-root log dir, and the shared /tmp path is left as it was" {
  local shared="/tmp/autoagent-status-backfill.log" before
  before="$(get_file_state "${shared}")"
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/ga-data" bash "${BLOCK}"
  [ "${status}" -eq 0 ]
  local dir="${FAKE_HOME}/ga-data/logs"
  grep -q 'backfill ran' "${dir}/autoagent-status-backfill.log"
  perms="$(stat -c '%a' "${dir}" 2>/dev/null || stat -f '%Lp' "${dir}")"
  [ "${perms}" = "700" ]
  # the run wrote its line (asserted above), so a write to the old shared path would show here
  [ "$(get_file_state "${shared}")" = "${before}" ]
}

@test "a log dir that is already there is tightened by a chmod that takes every word after the mode as a file" {
  load '../../test/lib/stat-mode'
  load '../../test/lib/bsd-chmod-stub'
  make_bsd_chmod "${BATS_TEST_TMPDIR}/bin"
  local dir="${FAKE_HOME}/ga-data/logs"
  mkdir -p "${dir}"
  chmod -- 755 "${dir}"
  run env PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/ga-data" bash "${BLOCK}"
  [ "${status}" -eq 0 ]
  [ "$(mode_of "${dir}")" = "700" ]
  [ "$(cat "${BSD_CHMOD_OPERANDS}")" = "${dir}" ]
}

@test "a symlink planted at the backfill log path is not written through" {
  local dir="${FAKE_HOME}/ga-data/logs"
  mkdir -p "${dir}"
  printf 'victim\n' >"${BATS_TEST_TMPDIR}/victim.txt"
  ln -s "${BATS_TEST_TMPDIR}/victim.txt" "${dir}/autoagent-status-backfill.log"
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/ga-data" bash "${BLOCK}"
  [ "${status}" -eq 0 ]
  [ "$(cat "${BATS_TEST_TMPDIR}/victim.txt")" = "victim" ]
  [[ "${output}" == *"is a symlink"* ]]
}
