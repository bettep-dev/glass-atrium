#!/usr/bin/env bats
# Digest records of the installed release and monitor (lib/ga-doctor.sh → set_digest_record, get_digest_drift): who writes
# one, what reads as a difference, and that no agent can write one.
#
# Hermetic: the account's home folder is a scratch one. _get_account_home is replaced after the library is loaded; no
# environment variable can do the same, and one test asks the real function.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  load 'lib/bats-db-seal'
  ga_bats_db_seal
  SANDBOX="$(mktemp -d)"
  ACCOUNT="${SANDBOX}/account"
  ROOT="${ACCOUNT}/.glass-atrium"
  RECORDS="${ROOT}/data/integrity"
  mkdir -p "${ROOT}/hooks" "${ROOT}/monitor/src/server" "${ROOT}/monitor/dist/server" "${ROOT}/monitor/public/dist" \
    "${SANDBOX}/home/.claude" "${SANDBOX}/state"
  printf '%s\n' '#!/usr/bin/env bash' 'exit 0' >"${ROOT}/hooks/hook-a.sh"
  printf '%s\n' 'start();' >"${ROOT}/monitor/src/server/main.ts"
  printf '%s\n' 'start();' >"${ROOT}/monitor/dist/server/main.js"
  printf '%s\n' 'draw();' >"${ROOT}/monitor/public/dist/app.js"
  ln -s main.js "${ROOT}/monitor/dist/server/entry.js"
  write_manifest
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

get_hex() {
  python3 -I -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$1"
}

# manifest.json over the files the scratch release ships, as they are now.
write_manifest() {
  local rel rows=""
  while IFS= read -r rel; do
    rows+="${rel}"$'\t'"$(get_hex "${ROOT}/${rel}")"$'\n'
  done <<<"$(get_shipped_paths)"
  printf '%s' "${rows}" | jq -R 'split("\t") | {(.[0]): .[1]}' \
    | jq -s 'add | {version: "1.0.0", files: keys, hashes: .}' >"${ROOT}/manifest.json"
}

get_shipped_paths() {
  printf '%s\n' hooks/hook-a.sh monitor/src/server/main.ts
}

# One library function against the scratch install, under the launcher's strict mode and error trap.
# ACCOUNT empty = an account the database does not hold.
run_lib() {
  run --separate-stderr env GA_LIB_DIR="${GA}/scripts/lib" HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/data" \
    ATRIUM_UPDATE_STATE_DIR="${SANDBOX}/state" GA_TARGET_HOME="${SANDBOX}/home/.claude" ACCOUNT="${ACCOUNT}" \
    bash -c 'set -Eeuo pipefail; trap '\''echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2'\'' ERR
      source "$1/lib/ga-core.sh"; ga_init_env "$2"
      _get_account_home() { [[ -z "${ACCOUNT}" ]] || printf "%s\n" "${ACCOUNT}"; }
      shift 2; "$@"' _ "${GA}" "${ROOT}" "$@"
  [[ "${stderr}" != *"ERROR: line"* ]] || { echo "$*: ${stderr}"; return 1; }
}

record_all() {
  local kind
  for kind in "${KINDS[@]}"; do
    run_lib set_digest_record "${kind}" || return 1
    [[ "${status}" -eq 0 && -z "${stderr}" ]] || { echo "record ${kind}: status ${status}: ${stderr}"; return 1; }
  done
}

# $1 = what was done · $2 = the count expected · $3 = a part of the report expected (optional).
assert_drift() {
  run_lib get_digest_drift || return 1
  [[ "${status}" -eq 0 && "${output}" == "$2" && "${stderr}" == *"${3:-}"* ]] \
    || { echo "$1: status ${status}, count '${output}', expected $2: ${stderr}"; return 1; }
}

KINDS=(release-files monitor-build)

@test "a record matches the state it was taken from and reads as one difference once a byte of that state changes" {
  local row kind edit
  local -a rows=(
    "release-files|printf 'tampered\n' >>hooks/hook-a.sh && write_manifest"
    "monitor-build|printf 'x' >>monitor/dist/server/main.js"
    "monitor-build|printf 'x' >>monitor/public/dist/app.js"
    "monitor-build|: >monitor/dist/server/added.js"
    "monitor-build|mv monitor/dist/server/added.js monitor/dist/server/renamed.js"
    "monitor-build|mv monitor/dist/server/renamed.js \"\${SANDBOX}/removed.js\""
    "monitor-build|ln -sfn ../../public/dist/app.js monitor/dist/server/entry.js"
    "monitor-build|mv monitor/dist/server/main.js \"\${SANDBOX}/main.js\" && ln -s \"\${SANDBOX}/main.js\" monitor/dist/server/main.js"
    "monitor-build|ln -s ../src monitor/dist/linked-folder"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r kind edit <<<"${row}"
    record_all || return 1
    assert_drift "${edit}: before it" 0 || return 1
    cd "${ROOT}"
    eval "${edit}"
    cd "${BATS_TEST_DIRNAME}"
    assert_drift "${edit}" 1 "differs from its record" || return 1
    record_all || return 1
    assert_drift "${edit}: recorded again" 0 || return 1
  done
}

@test "a record that is missing, unreadable or no digest counts as a difference, one for each kind" {
  local kind row name edit
  local -a rows=(
    "missing|mv \"\${record}\" \"\${SANDBOX}/moved\""
    "a folder in its place|mv \"\${record}\" \"\${SANDBOX}/moved\"; mkdir \"\${record}\""
    "empty|: >\"\${record}\""
    "cut short|printf '%s' 0123abcd >\"\${record}\""
    "another word|printf '%s\n' unread >\"\${record}\""
  )
  # root reads a file no mode opens
  [[ "${EUID}" -eq 0 ]] || rows+=("not readable|chmod 000 \"\${record}\"")
  assert_drift "nothing recorded yet" "${#KINDS[@]}" "no readable record" || return 1
  for kind in "${KINDS[@]}"; do
    for row in "${rows[@]}"; do
      IFS='|' read -r name edit <<<"${row}"
      local record="${RECORDS}/${kind}.sha256"
      [[ ! -d "${record}" ]] || rmdir "${record}"
      record_all || return 1
      eval "${edit}"
      assert_drift "${kind}: ${name}" 1 "no readable record" || return 1
    done
    record_all || return 1
  done
}

@test "an account the database does not hold counts as a difference and records nothing" {
  record_all || return 1
  local before after
  before="$(ls -l "${RECORDS}")"
  ACCOUNT=""
  assert_drift "no home folder" 1 "the account database names no home folder" || return 1
  run_lib set_digest_record release-files || return 1
  [[ "${status}" -eq 0 && "${stderr}" == *"not recorded"* ]] || { echo "status ${status}: ${stderr}"; return 1; }
  after="$(ls -l "${RECORDS}")"
  [[ "${before}" == "${after}" ]]
}

@test "the home folder comes from the account database, whatever HOME and the data root name" {
  local wanted answer
  wanted="$(python3 -I -c 'import os, pwd; print(pwd.getpwuid(os.getuid()).pw_dir)')"
  answer="$(HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/data" bash -c 'source "$1/lib/ga-doctor.sh"; _get_account_home' _ "${GA}")"
  [[ "${wanted}" == /?* && "${answer}" == "${wanted}" ]] || { echo "'${answer}', expected '${wanted}'"; return 1; }
  # a matching record below HOME or the data root answers for nothing, and none is written there
  record_all || return 1
  mkdir -p "${SANDBOX}/home/.glass-atrium/data" "${SANDBOX}/data/data"
  mv "${RECORDS}" "${SANDBOX}/home/.glass-atrium/data/integrity"
  cp -R "${SANDBOX}/home/.glass-atrium/data/integrity" "${SANDBOX}/data/data/integrity"
  assert_drift "records in the moved places alone" "${#KINDS[@]}" "no readable record" || return 1
  mv "${SANDBOX}/home/.glass-atrium/data/integrity" "${SANDBOX}/moved-home"
  mv "${SANDBOX}/data/data/integrity" "${SANDBOX}/moved-data"
  record_all || return 1
  [[ ! -e "${SANDBOX}/home/.glass-atrium/data/integrity" && ! -e "${SANDBOX}/data/data/integrity" ]]
}

@test "a root that is not the account's install records nothing and is reported as not compared" {
  local kind
  mv "${ROOT}" "${SANDBOX}/source-tree"
  ROOT="${SANDBOX}/source-tree"
  for kind in "${KINDS[@]}"; do
    run_lib set_digest_record "${kind}" || return 1
    [[ "${status}" -eq 0 && -z "${stderr}" ]] || { echo "${kind}: status ${status}: ${stderr}"; return 1; }
  done
  assert_drift "another root" 0 "digests not compared" || return 1
  [[ ! -e "${RECORDS}" && ! -e "${ROOT}/data" ]]
}

@test "an account's install reached through a link is the same install" {
  mkdir -p "${SANDBOX}/disk"
  mv "${ROOT}" "${SANDBOX}/disk/install"
  ln -s "${SANDBOX}/disk/install" "${ROOT}"
  ROOT="${SANDBOX}/disk/install"
  record_all || return 1
  assert_drift "the folder behind the link" 0 || return 1
  [[ -f "${RECORDS}/release-files.sha256" ]]
}

@test "install and update record the release's file list" {
  local release="${SANDBOX}/release.json" want
  run_lib capture_install_baseline || return 1
  want="$(get_hex "${ROOT}/manifest.json")"
  [[ "$(cat "${RECORDS}/release-files.sha256")" == "${want}" ]] || { echo "install: ${stderr}"; return 1; }

  jq '.version = "1.0.1"' "${ROOT}/manifest.json" >"${release}"
  put_stubbed_lib
  run env HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/data" ACCOUNT="${ACCOUNT}" \
    bash -c 'set -Eeuo pipefail; source "$1/scripts/update.sh"; update_persist_root_manifest "$2" "$3"' _ "${GA}" "${release}" "${ROOT}"
  want="$(get_hex "${release}")"
  [[ "${status}" -eq 0 && "$(cat "${RECORDS}/release-files.sha256")" == "${want}" ]] || { echo "update: ${output}"; return 1; }
}

# The libraries as an install holds them, with the scratch account's home as the database's answer: for the callers that
# load the install's own copy.
put_stubbed_lib() {
  mkdir -p "${ROOT}/scripts" "${ROOT}/hooks"
  cp -R "${GA}/lib" "${ROOT}/lib"
  cp -R "${GA}/scripts/lib" "${ROOT}/scripts/lib"
  cp -R "${GA}/hooks/lib" "${ROOT}/hooks/lib"
  printf '%s\n' '_get_account_home() { printf "%s\n" "${ACCOUNT}"; }' >>"${ROOT}/lib/ga-doctor.sh"
}

@test "a state that cannot be read counts as a difference and is not recorded" {
  local row name edit undo
  local -a rows=(
    "an output folder gone|mv monitor/public/dist gone|mv gone monitor/public/dist"
    "a pipe in the output|mkfifo monitor/dist/pipe|mv monitor/dist/pipe \"\${SANDBOX}/pipe\""
  )
  # root reads a file no mode opens
  [[ "${EUID}" -eq 0 ]] || rows+=("an unreadable file in the output|chmod 000 monitor/dist/server/main.js|chmod 644 monitor/dist/server/main.js")
  record_all || return 1
  for row in "${rows[@]}"; do
    IFS='|' read -r name edit undo <<<"${row}"
    cd "${ROOT}"
    eval "${edit}"
    cd "${BATS_TEST_DIRNAME}"
    assert_drift "${name}" 1 "build output" || return 1
    run_lib set_digest_record monitor-build || return 1
    [[ "${status}" -eq 0 && "${stderr}" == *"not recorded"* ]] || { echo "${name}: status ${status}: ${stderr}"; return 1; }
    cd "${ROOT}"
    eval "${undo}"
    cd "${BATS_TEST_DIRNAME}"
    assert_drift "${name}: undone" 0 || return 1
  done
}

# The build script's last command, run where npm runs it.
run_last_build_step() {
  local step
  step="$(jq -r '.scripts.build | split(" && ") | last' "${GA}/monitor/package.json")"
  mkdir -p "${ROOT}/monitor/scripts"
  cp "${GA}/monitor/scripts/record-digest.sh" "${ROOT}/monitor/scripts/"
  run env HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/data" ACCOUNT="${ACCOUNT}" \
    bash -c 'cd "$1/monitor" && eval "$2"' _ "${ROOT}" "${step}"
  [[ "${status}" -eq 0 ]] || { echo "'${step}': exit ${status}: ${output}"; return 1; }
}

@test "a build records its output as its last step, and only while the shipped monitor files are the release's" {
  local row name edit want record="${RECORDS}/monitor-build.sha256"
  local -a rows=(
    "as released|true|recorded"
    "another shipped file changed|printf 'x' >>hooks/hook-a.sh|recorded"
    "a shipped monitor file changed|printf 'x' >>monitor/src/server/main.ts|none"
    "a shipped monitor file gone|mv monitor/src/server/main.ts \"\${SANDBOX}/main.ts\"|none"
    "a monitor file changed together with the file list|printf 'x' >>monitor/src/server/main.ts && write_manifest|none"
    "a file list without the monitor|jq 'del(.hashes[\"monitor/src/server/main.ts\"])' manifest.json >m.tmp && mv m.tmp manifest.json|none"
    "no recorded file list|mv \"\${RECORDS}/release-files.sha256\" \"\${SANDBOX}/list\"|none"
  )
  put_stubbed_lib
  for row in "${rows[@]}"; do
    IFS='|' read -r name edit want <<<"${row}"
    printf '%s\n' '#!/usr/bin/env bash' 'exit 0' >"${ROOT}/hooks/hook-a.sh"
    printf '%s\n' 'start();' >"${ROOT}/monitor/src/server/main.ts"
    write_manifest
    record_all || return 1
    mv "${record}" "${SANDBOX}/earlier"
    cd "${ROOT}"
    eval "${edit}"
    cd "${BATS_TEST_DIRNAME}"
    run_last_build_step || return 1
    if [[ "${want}" == recorded ]]; then
      cmp "${record}" "${SANDBOX}/earlier" || { echo "${name}: ${output}"; return 1; }
    else
      [[ ! -e "${record}" && "${output}" == *"was not recorded"* ]] || { echo "${name}: a record was written: ${output}"; return 1; }
    fi
  done
}

@test "a build outside the account's install ends well and records nothing" {
  put_stubbed_lib
  mv "${ROOT}" "${SANDBOX}/source-tree"
  ROOT="${SANDBOX}/source-tree"
  run_last_build_step || return 1
  [[ -z "${output}" && ! -e "${RECORDS}" && ! -e "${ROOT}/data" ]] || { echo "${output}"; return 1; }
  # a monitor folder without the rest of the install
  mv "${ROOT}/lib" "${SANDBOX}/lib"
  run_last_build_step || return 1
  [[ "${output}" == *"digest not recorded"* ]]
}

@test "neither a file tool nor a plain shell write of an agent reaches a record" {
  local kind path payload hook
  record_all || return 1
  for path in "${RECORDS}"/*; do
    for kind in write-as-written write-by-home shell-as-written shell-by-home; do
      case "${kind}" in
        write-as-written) hook=enforce-delegation.sh payload="$(jq -cn --arg p "${path}" '{agent_id: "a1", tool_name: "Write", tool_input: {file_path: $p}}')" ;;
        write-by-home) hook=enforce-delegation.sh payload="$(jq -cn --arg p "~${path#"${ACCOUNT}"}" '{tool_name: "Edit", tool_input: {file_path: $p}}')" ;;
        shell-as-written) hook=block-owner-impersonation.sh payload="$(jq -cn --arg p "${path}" '{agent_id: "a1", tool_name: "Bash", tool_input: {command: "printf 0 > \($p)"}}')" ;;
        *) hook=block-owner-impersonation.sh payload="$(jq -cn --arg p "~${path#"${ACCOUNT}"}" '{agent_id: "a1", tool_name: "Bash", tool_input: {command: "cp /tmp/x \($p)"}}')" ;;
      esac
      run env HOME="${ACCOUNT}" GA_DATA_ROOT="${SANDBOX}/data" bash "${GA}/hooks/${hook}" <<<"${payload}"
      [[ "${status}" -eq 2 ]] || { echo "${kind} ${path##*/}: exit ${status}: ${output}"; return 1; }
    done
  done
  local -a records=("${RECORDS}"/*)
  [[ "${#records[@]}" -eq "${#KINDS[@]}" ]]
}

@test "a difference counts once in the update report's verdict and once in the doctor's" {
  local report clean
  record_all || return 1
  for report in "get_integrity_drift" "_doctor_report_integrity 0 0"; do
    record_all || return 1
    # shellcheck disable=SC2086  # the function's words
    run_lib ${report} || return 1
    clean="${output}"
    printf '%064d\n' 0 >"${RECORDS}/release-files.sha256"
    # shellcheck disable=SC2086
    run_lib ${report} || return 1
    [[ "${output}" -eq $((clean + 1)) ]] || { echo "${report}: '${clean}' then '${output}': ${stderr}"; return 1; }
    IFS=$'\t' read -r _ clean _ <"${SANDBOX}/data/data/integrity/last-verdict"
    [[ "${clean}" -ge "${output}" ]] || { echo "${report}: recorded ${clean}, counted ${output}"; return 1; }
  done
}
