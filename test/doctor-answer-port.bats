#!/usr/bin/env bats
# shellcheck disable=SC2016,SC2030,SC2031,SC2154,SC2312  # the engine body expands in its own shell; each test is a subshell → its values are its own; run results are set by bats
# The doctor's row on two different monitor ports (lib/ga-doctor.sh → _doctor_report_answer_port): the port the install
# recorded against the one the answer settings name, and settings that cannot be vouched for.
#
# Hermetic: a scratch folder stands in for the system folder and the test account for the system account; what the row
# hands to its judgment for the real place is recorded, not judged. _get_account_home is replaced after the library is
# loaded.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd -P)"
EXAMPLES="${GA}/monitor/test/fixtures/answer-settings"

setup() {
  load 'lib/bats-db-seal'
  ga_bats_db_seal
  ACCOUNT="${BATS_TEST_TMPDIR}/account"
  ROOT="${ACCOUNT}/.glass-atrium"
  TOP="${BATS_TEST_TMPDIR}/system"
  FOLDER="${TOP}/glass-atrium"
  SETTINGS="${FOLDER}/answer-settings"
  mkdir -p "${ROOT}/hooks/lib" "${BATS_TEST_TMPDIR}/home/.claude" "${BATS_TEST_TMPDIR}/state"
  mkdir -m 755 "${TOP}"
  ln -s "${GA}/lib" "${ROOT}/lib"
  ln -s "${GA}/scripts" "${ROOT}/scripts"
  ln -s "${GA}"/hooks/lib/* "${ROOT}/hooks/lib/"
  set_recorded_port "${ROOT}" 16150
  # the data folder moved elsewhere holds another port, which is not the install's
  set_recorded_port "${BATS_TEST_TMPDIR}/moved" 17842
}

# <root> <port>
set_recorded_port() {
  mkdir -p "$1/data"
  (umask 077 && printf '%s\n' "$2" >"$1/data/monitor-port.pin")
}

# <prelude> <command> [argument...] → the command in a fresh strict engine shell on the scratch install, after the prelude.
# ACCOUNT empty = an account the database does not hold.
run_engine() {
  run env HOME="${BATS_TEST_TMPDIR}/home" GA_TARGET_HOME="${BATS_TEST_TMPDIR}/home/.claude" ACCOUNT="${ACCOUNT}" \
    GA_DATA_ROOT="${BATS_TEST_TMPDIR}/moved" ATRIUM_UPDATE_STATE_DIR="${BATS_TEST_TMPDIR}/state" \
    GA_LIB_DIR="${GA}/scripts/lib" GA_GENERATE_MANIFEST="${BATS_TEST_TMPDIR}/none" \
    GA_AUTH_CLAUDE_BIN=/usr/bin/true DOCTOR_AUTH_REPORTS_DIR="${BATS_TEST_TMPDIR}/state" ATRIUM_MONITOR_PORT=9 \
    bash -c '
      set -Eeuo pipefail
      IFS=$'\''\n\t'\''
      trap '\''echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2'\'' ERR
      source "$1/lib/ga-core.sh"
      source "$1/test/lib/remote-run-stub.bash"
      ga_init_env "$2"
      source "$1/hooks/lib/install-digests.sh"
      _get_account_home() { [[ -z "${ACCOUNT}" ]] || printf "%s\n" "${ACCOUNT}"; }
      eval "$3"
      shift 3
      "$@"
    ' _ "${GA}" "${ROOT}" "$@"
}

# <row name> <expected output> → fails naming the row
assert_row() {
  [[ "${status}" -eq 0 && "${output}" == "$2" ]] || {
    printf '%s: status %s\n%s\nexpected\n%s\n' "$1" "${status}" "${output}" "$2"
    return 1
  }
}

# <example> → that shared example in place of what the folder held, with the mode the owner command gives it
set_settings() {
  [[ ! -e "${FOLDER}" && ! -L "${FOLDER}" ]] || mv -- "${FOLDER}" "${BATS_TEST_TMPDIR}/used.$((++used))"
  mkdir -m 755 "${FOLDER}"
  cp "${EXAMPLES}/$1.txt" "${SETTINGS}"
  chmod 644 "${SETTINGS}"
}

@test "a port that differs, and settings that cannot be vouched for, get one line; settings never made and equal ports get none" {
  local row name example edit recorded want uid expected used=0
  local fix="run 'glass-atrium queue-answer port' in your own terminal"
  local gap="the answer settings name monitor port 16145, but this install recorded port 16150. While the two differ, no permission prompt can be answered from the Queue page. Once the monitor runs on port 16150, ${fix}"
  local -a rows=(
    "no folder||mv \"\${FOLDER}\" \"\${TOP}/elsewhere\"|16150|none"
    "the folder alone||mv \"\${SETTINGS}\" \"\${TOP}/moved-file\"|16150|none"
    "the same port|deny|:|16145|none"
    "another port|deny|:|16150|differs"
    "another port, switched off|deny|printf 'version=1\nport=16145\nlevel=off\nend\n' >\"\${SETTINGS}\"|16150|off"
    "no recorded port|deny|:||none"
    "cut short|end-missing|:|16145|refused"
    "cut short, no recorded port|end-missing|:||refused"
    "writable by its group|deny|chmod g+w \"\${SETTINGS}\"|16145|refused"
    "a folder writable by its group|deny|chmod g+w \"\${FOLDER}\"|16145|refused"
    "a link|deny|mv \"\${SETTINGS}\" \"\${TOP}/real\" && ln -s \"\${TOP}/real\" \"\${SETTINGS}\"|16145|refused"
    "another owner|deny|uid=\$((uid + 1))|16145|refused"
  )
  # root opens a folder no mode opens
  [[ "${EUID}" -eq 0 ]] || rows+=("a folder that does not open|deny|chmod 600 \"\${FOLDER}\"|16145|refused")
  for row in "${rows[@]}"; do
    IFS='|' read -r name example edit recorded want <<<"${row}"
    uid="$(/usr/bin/id -u)"
    set_settings "${example:-deny}"
    eval "${edit}"
    case "${want}" in
      differs) expected="  WARN : ${gap}"$'\n1' ;;
      off) expected="  note : ${gap}"$'\n0' ;;
      refused) expected="  WARN : the answer settings in ${SETTINGS} are not used, so no permission prompt can be answered from the Queue page. The file and every folder above it must belong to the system account and be writable by no one else, and the file must have the form that glass-atrium queue-answer writes. To replace the file, ${fix}; it names what stands in its way. Answering then stays off until you switch it on again"$'\n1' ;;
      *) expected=0 ;;
    esac
    run_engine 'source "${GA_ROOT}/lib/ga-queue-answer.sh"' _log_answer_port "${recorded}" "${uid}" "${SETTINGS}" "${TOP}" "${FOLDER}"
    chmod 755 "${FOLDER}" 2>/dev/null || true
    assert_row "${name}" "${expected}" || return 1
  done
}

@test "the row compares the install's own recorded port with the system's one settings file, for the account's own install alone" {
  local place='0|/private/etc/glass-atrium/answer-settings|/|/private|/private/etc|/private/etc/glass-atrium|' found=1 own="${ACCOUNT}"
  local record='_log_answer_port() { printf "%s|" "$@" >&2; printf "\n" >&2; echo 1; }'
  # every other system reads as off
  [[ "$(/usr/bin/uname -s)" == Darwin ]] || found=0
  asked() { if [[ "${found}" == 1 ]]; then printf '%s|%s\n1' "$1" "${place}"; else printf 0; fi; }
  run_engine "${record}" _doctor_report_answer_port
  assert_row "the account's install" "$(asked 16150)" || return 1
  ACCOUNT=""
  run_engine "${record}" _doctor_report_answer_port
  assert_row "an account the database does not hold" "$(asked 16150)" || return 1
  ACCOUNT="${BATS_TEST_TMPDIR}/another"
  run_engine "${record}" _doctor_report_answer_port
  assert_row "another account's install" 0 || return 1
  ACCOUNT="${own}"
  mv "${ROOT}/data" "${BATS_TEST_TMPDIR}/data-without"
  run_engine "${record}" _doctor_report_answer_port
  assert_row "no recorded port" "$(asked '')" || return 1
  mv "${ROOT}/hooks/lib/permission-answer.sh" "${BATS_TEST_TMPDIR}/reader"
  run_engine "${record}" _doctor_report_answer_port
  assert_row "no reader of the settings" 0
}

@test "both port rows count in the doctor's summary, and the preflight of an install asks for neither" {
  local both='_doctor_report_port_pin() { echo 1; }; _doctor_report_answer_port() { echo 1; }'
  printf '{"version":"1.0.1","files":[],"hashes":{}}\n' >"${ROOT}/manifest.json"
  run_engine "${both}" run_doctor standalone
  [[ "${status}" -eq 0 && "${output}" == *" 2 port-pin "* ]] || {
    echo "standalone: ${status}: ${output}"
    return 1
  }
  run_engine "${both}" run_doctor preflight
  [[ "${status}" -eq 0 && "${output}" == *"== doctor: PASS"* && "${output}" != *" 2 port-pin "* ]] \
    || {
      echo "preflight: ${status}: ${output}"
      return 1
    }
}
