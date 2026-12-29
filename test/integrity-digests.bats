#!/usr/bin/env bats
# Digest records of the installed release and monitor (hooks/lib/install-digests.sh, and lib/ga-doctor.sh →
# set_digest_record, get_digest_drift): who writes
# one, what reads as a difference, and that no file tool and no plain shell write of an agent reaches one. The commands
# that record one: hooks/test/block-owner-impersonation.bats.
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
  printf '%s\n' '{}' | tee "${ROOT}/monitor/package.json" >"${ROOT}/monitor/package-lock.json"
  put_packages "${ROOT}/monitor"
  write_manifest
}

# What a clean install leaves in monitor folder $1.
put_packages() {
  mkdir -p "$1/node_modules/.bin" "$1/node_modules/fastify"
  printf '%s\n' 'module.exports = 1;' >"$1/node_modules/fastify/fastify.js"
  printf '%s\n' '#!/usr/bin/env node' >"$1/node_modules/fastify/cli.js"
  chmod 755 "$1/node_modules/fastify/cli.js"
  ln -sfn ../fastify/cli.js "$1/node_modules/.bin/tsc"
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
  printf '%s\n' hooks/hook-a.sh monitor/package.json monitor/package-lock.json monitor/src/server/main.ts
}

# One library function against the scratch install, under the launcher's strict mode and error trap.
# ACCOUNT empty = an account the database does not hold.
run_lib() {
  run --separate-stderr env GA_LIB_DIR="${GA}/scripts/lib" HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/data" \
    ATRIUM_UPDATE_STATE_DIR="${SANDBOX}/state" GA_TARGET_HOME="${SANDBOX}/home/.claude" ACCOUNT="${ACCOUNT}" \
    bash -c 'set -Eeuo pipefail; trap '\''echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2'\'' ERR
      source "$1/lib/ga-core.sh"; ga_init_env "$2"; source "$1/hooks/lib/install-digests.sh"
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

KINDS=(release-files monitor-build monitor-packages)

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
    "monitor-packages|printf 'x' >>monitor/node_modules/fastify/fastify.js"
    "monitor-packages|mkdir monitor/node_modules/added && : >monitor/node_modules/added/index.js"
    "monitor-packages|ln -sfn ../added/index.js monitor/node_modules/.bin/tsc"
    "monitor-packages|mkdir monitor/node_modules/fastify/.cache && : >monitor/node_modules/fastify/.cache/x.js"
  )
  record_all || return 1
  assert_drift "before the first change" 0 || return 1
  for row in "${rows[@]}"; do
    IFS='|' read -r kind edit <<<"${row}"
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

@test "an install without the comparison's library counts one difference and records nothing" {
  put_stubbed_lib
  mv "${ROOT}/hooks/lib/install-digests.sh" "${SANDBOX}/library"
  run --separate-stderr env HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/data" GA_TARGET_HOME="${SANDBOX}/home/.claude" \
    bash -c 'set -Eeuo pipefail; source "$1/lib/ga-core.sh"; ga_init_env "$1"; set_digest_record release-files; get_digest_drift' _ "${ROOT}"
  [[ "${status}" -eq 0 && "${output}" == 1 && "${stderr}" == *"not recorded"*"install-digests.sh is missing"* && ! -e "${RECORDS}" ]] \
    || { echo "status ${status}, count '${output}': ${stderr}"; return 1; }
}

@test "the home folder comes from the account database, whatever HOME and the data root name" {
  local wanted answer
  wanted="$(python3 -I -c 'import os, pwd; print(pwd.getpwuid(os.getuid()).pw_dir)')"
  answer="$(HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/data" bash -c 'source "$1/hooks/lib/install-digests.sh"; _get_account_home' _ "${GA}")"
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
  mv "${ROOT}" "${SANDBOX}/source-tree"
  ROOT="${SANDBOX}/source-tree"
  record_all || return 1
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
  printf '%s\n' '_get_account_home() { printf "%s\n" "${ACCOUNT}"; }' >>"${ROOT}/hooks/lib/install-digests.sh"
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

# npm on the search path: `ci` leaves a clean install in the working folder and exits NPM_CI_RC, `run record:digest` is the
# monitor's own script of that name, every other command does nothing.
put_npm() {
  mkdir -p "${SANDBOX}/bin"
  {
    printf '%s\n' '#!/usr/bin/env bash'
    declare -f put_packages
    cat <<'SH'
case "$1 ${2:-}" in
  ci*) [[ "${NPM_CI_RC:-0}" -eq 0 ]] || exit "${NPM_CI_RC}"; put_packages . ;;
  "run db:generate:offline") mkdir -p src/generated/prisma; printf 'generated();\n' >src/generated/prisma/client.ts ;;
  "run record:digest") exec sh -c "$(jq -r '.scripts["record:digest"]' "${PACKAGE_JSON}") ${3:-}" ;;
  *) ;;
esac
SH
  } >"${SANDBOX}/bin/npm"
  chmod 755 "${SANDBOX}/bin/npm"
}

# One shell line in the scratch install's monitor folder, as npm and the setup run theirs.
run_in_monitor() {
  put_npm
  run env PATH="${SANDBOX}/bin:${PATH}" HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/data" ACCOUNT="${ACCOUNT}" \
    PACKAGE_JSON="${GA}/monitor/package.json" sh -c 'cd "$1/monitor" && eval "$2"' _ "${ROOT}" "$1"
  [[ "${status}" -eq 0 ]] || { echo "'$1': exit ${status}: ${output}"; return 1; }
}

# What the build script does after its last output step.
run_last_build_step() {
  run_in_monitor "$(jq -r '.scripts.build | split("scripts/prune-dist.sh && ")[1]' "${GA}/monitor/package.json")"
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
      [[ ! -e "${record}" && "${output}" == *"not known to be the release's"* ]] || { echo "${name}: a record was written: ${output}"; return 1; }
    fi
  done
}

@test "a build compiles the client its schema gives, not the one that lies there" {
  put_stubbed_lib
  record_all || return 1
  mkdir -p "${ROOT}/monitor/src/generated/prisma" "${ROOT}/monitor/scripts" "${SANDBOX}/bin"
  printf 'planted();\n' >"${ROOT}/monitor/src/generated/prisma/client.ts"
  printf '%s\n' '#!/bin/sh' 'cp src/generated/prisma/client.ts dist/server/client.js' >"${SANDBOX}/bin/tsc"
  printf '%s\n' '#!/bin/sh' >"${ROOT}/monitor/scripts/prune-dist.sh"
  chmod 755 "${SANDBOX}/bin/tsc" "${ROOT}/monitor/scripts/prune-dist.sh"
  run_in_monitor "$(jq -r '.scripts.build' "${GA}/monitor/package.json")" || return 1
  [[ "$(<"${ROOT}/monitor/dist/server/client.js")" == "generated();" ]] || { cat "${ROOT}/monitor/dist/server/client.js"; return 1; }
  assert_drift "the build" 0
}

@test "the monitor's recording script takes the two kinds that a step of the monitor makes, and no other" {
  local kind
  put_stubbed_lib
  record_all || return 1
  mv "${RECORDS}" "${SANDBOX}/earlier"
  mkdir "${RECORDS}"
  cp "${SANDBOX}/earlier/release-files.sha256" "${RECORDS}/"
  for kind in monitor-build monitor-packages; do
    run_in_monitor "npm run record:digest ${kind}" || return 1
    cmp "${RECORDS}/${kind}.sha256" "${SANDBOX}/earlier/${kind}.sha256" || return 1
  done
  mv "${RECORDS}/release-files.sha256" "${SANDBOX}/list"
  for kind in release-files other ""; do
    run_in_monitor "npm run record:digest ${kind} || echo refused" || return 1
    [[ "${output}" == *refused* && ! -e "${RECORDS}/release-files.sha256" ]] || { echo "'${kind}': ${output}"; return 1; }
  done
}

@test "what the tools keep in the packages' own cache folder is no difference" {
  record_all || return 1
  mkdir -p "${ROOT}/monitor/node_modules/.cache/jiti"
  printf 'x' >"${ROOT}/monitor/node_modules/.cache/jiti/prisma.config.mjs"
  assert_drift "a file in the cache folder" 0
}

# The three steps that may install the packages, each against the scratch install. $1 = which.
run_package_step() {
  local body
  case "$1" in
    menu) body='source "$1/lib/ga-tui-run.sh"; build_monitor' ;;
    bootstrap) body='run_install() { :; }; bootstrap_health_gate() { :; }; load_launchd_jobs() { :; }; run_bootstrap' ;;
    *) body='update_monitor_npm_ci "$2/monitor"' ;;
  esac
  if [[ "$1" == update ]]; then
    body="source \"\$1/scripts/update.sh\"; update_ga_root() { printf '%s\n' \"\${ROOT}\"; }; ${body}"
  else
    body="source \"\$2/lib/ga-core.sh\"; ga_init_env \"\$2\"; ${body}"
  fi
  run env PATH="${SANDBOX}/bin:${PATH}" HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/data" ACCOUNT="${ACCOUNT}" ROOT="${ROOT}" \
    PACKAGE_JSON="${GA}/monitor/package.json" \
    ATRIUM_UPDATE_NPM="${SANDBOX}/bin/npm" NPM_CI_RC="${NPM_CI_RC:-0}" bash -c "set -Eeuo pipefail; ${body}" _ "${GA}" "${ROOT}"
}

@test "each step that installs the packages cleanly records them, and a build that finds them there does not" {
  local step record="${RECORDS}/monitor-packages.sha256"
  put_stubbed_lib
  put_npm
  for step in menu bootstrap update; do
    mv "${ROOT}/monitor/node_modules" "${SANDBOX}/packages-before-${step}"
    run_package_step "${step}"
    [[ "${status}" -eq 0 && -f "${record}" ]] || { echo "${step}: exit ${status}, no record: ${output}"; return 1; }
    mv "${record}" "${SANDBOX}/record-of-${step}"

    # a changed package is there already: the build runs with it, and it is not taken for a clean one
    [[ "${step}" == update ]] || {
      printf 'x' >>"${ROOT}/monitor/node_modules/fastify/fastify.js"
      run_package_step "${step}"
      [[ "${status}" -eq 0 && ! -e "${record}" ]] || { echo "${step}, packages there: exit ${status}: ${output}"; return 1; }
    }

    mv "${ROOT}/monitor/node_modules" "${SANDBOX}/packages-after-${step}"
    NPM_CI_RC=3 run_package_step "${step}"
    [[ "${status}" -ne 0 && ! -e "${record}" ]] || { echo "${step}, failed install: exit ${status}: ${output}"; return 1; }
    put_packages "${ROOT}/monitor"
  done
  # the database setup's own line
  run_in_monitor "$(grep '^npm run record:digest' "${GA}/monitor/scripts/oss-db-setup.sh")" || return 1
  cmp "${record}" "${SANDBOX}/record-of-menu"
}

@test "a rewritten file list is found, whatever GA_MANIFEST names" {
  record_all || return 1
  cp "${ROOT}/manifest.json" "${SANDBOX}/untouched.json"
  export GA_MANIFEST="${SANDBOX}/untouched.json"
  printf 'x' >>"${ROOT}/hooks/hook-a.sh"
  write_manifest
  assert_drift "the list rewritten, GA_MANIFEST names the old one" 1 "file list (manifest.json) differs" || return 1
  # nor does it make changed sources pass for the release's
  printf 'x' >>"${ROOT}/monitor/src/server/main.ts"
  jq --arg h "$(get_hex "${ROOT}/monitor/src/server/main.ts")" '.hashes["monitor/src/server/main.ts"] = $h' \
    "${SANDBOX}/untouched.json" >"${SANDBOX}/forged.json"
  cp "${SANDBOX}/untouched.json" "${ROOT}/manifest.json"
  export GA_MANIFEST="${SANDBOX}/forged.json"
  mv "${RECORDS}/monitor-build.sha256" "${SANDBOX}/earlier"
  run_lib set_digest_record monitor-build || return 1
  [[ "${status}" -eq 0 && ! -e "${RECORDS}/monitor-build.sha256" ]]
}

@test "packages installed from a lock file that is not the release's are not recorded" {
  local file
  for file in package.json package-lock.json; do
    printf '%s\n' '{"changed": true}' >"${ROOT}/monitor/${file}"
    run_lib set_digest_record monitor-packages || return 1
    [[ "${status}" -eq 0 && "${stderr}" == *"not known to be the release's"* && ! -e "${RECORDS}/monitor-packages.sha256" ]] \
      || { echo "${file}: status ${status}: ${stderr}"; return 1; }
    printf '%s\n' '{}' >"${ROOT}/monitor/${file}"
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
  run_last_build_step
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
