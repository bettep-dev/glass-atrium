#!/usr/bin/env bats
# post-edit-typecheck.sh runs tsc only in a project the user trusts.
#
# A repository's node_modules/.bin/tsc, and the plugins its tsconfig names, are code
# that repository ships. The Stop-time typecheck therefore runs only with
# GA_HOOK_PROJECT_TOOLS=1 or the project root listed in the trust file. The npx
# fallback for a project with no local tsc is covered by post-edit-typecheck-fallback.bats.
#
# Run via: bats hooks/test/post-edit-typecheck-trust.bats

HOOK_SH="${BATS_TEST_DIRNAME}/../post-edit-typecheck.sh"

setup() {
  command -v git >/dev/null 2>&1 || skip "git required"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  WORK="$(cd -- "${BATS_TEST_TMPDIR}" && pwd -P)"
  REPO="${WORK}/repo"
  MARKERS="${WORK}/markers"
  mkdir -p "${REPO}/node_modules/.bin" "${MARKERS}" "${WORK}/data/data"
  git -C "${REPO}" init -q
  printf '{}\n' >"${REPO}/tsconfig.json"
}

record_edit() {
  env TYPECHECK_MARKER_DIR="${MARKERS}" GA_DATA_ROOT="${WORK}/data" bash "${HOOK_SH}" \
    <<<"{\"hook_event_name\":\"PostToolUse\",\"session_id\":\"s1\",\"tool_input\":{\"file_path\":\"${REPO}/a.ts\"}}" >/dev/null 2>&1
}

run_stop() {
  run env TYPECHECK_MARKER_DIR="${MARKERS}" GA_DATA_ROOT="${WORK}/data" "$@" \
    bash "${HOOK_SH}" <<<'{"hook_event_name":"Stop","session_id":"s1"}'
}

make_local_tsc() {
  printf '#!/usr/bin/env bash\n: >"%s/tsc-ran"\n' "${WORK}" >"${REPO}/node_modules/.bin/tsc"
  chmod +x "${REPO}/node_modules/.bin/tsc"
}

@test "untrusted project: the repository's own tsc does not run" {
  make_local_tsc
  record_edit
  run_stop GA_HOOK_PROJECT_TOOLS=0
  [ "${status}" -eq 0 ]
  [ ! -e "${WORK}/tsc-ran" ]
  [[ "${output}" == *"not trusted"* ]]
  # no list at all → the hint is to list the root, not that a list was passed over
  [[ "${output}" == *"list the root in"* && "${output}" != *"is not read"* ]] || {
    echo "an absent list was reported as: ${output}" >&2
    return 1
  }
}

@test "trusted by the global opt-in: the repository's tsc runs" {
  make_local_tsc
  record_edit
  run_stop GA_HOOK_PROJECT_TOOLS=1
  [ "${status}" -eq 0 ]
  [ -e "${WORK}/tsc-ran" ]
}

@test "trusted by a trust-file entry for this physical root: the repository's tsc runs" {
  make_local_tsc
  printf '%s\n' "${REPO}" >"${WORK}/data/data/trusted-project-tools"
  record_edit
  run_stop GA_HOOK_PROJECT_TOOLS=0
  [ -e "${WORK}/tsc-ran" ]
}


@test "a trust file that is a link, or that group or others can write, trusts nothing" {
  local list="${WORK}/data/data/trusted-project-tools"
  make_local_tsc
  # a Stop uses up the edit record, so each Stop below gets its own
  # a link to a list that names this root
  printf '%s\n' "${REPO}" >"${WORK}/elsewhere"
  ln -s "${WORK}/elsewhere" "${list}"
  record_edit
  run_stop GA_HOOK_PROJECT_TOOLS=0
  [[ ! -e "${WORK}/tsc-ran" && "${output}" == *"not trusted"* && "${output}" == *"trusted-project-tools is not read"* ]] || {
    echo "a linked trust file was read, or the skip does not say it was passed over: ${output}" >&2
    return 1
  }
  mv "${list}" "${WORK}/old-link"
  # the same list as a real file, writable by group, then by others
  local mode
  for mode in 664 646; do
    printf '%s\n' "${REPO}" >"${list}"
    chmod "${mode}" "${list}"
    record_edit
    run_stop GA_HOOK_PROJECT_TOOLS=0
    [[ ! -e "${WORK}/tsc-ran" && "${output}" == *"not trusted"* && "${output}" == *"trusted-project-tools is not read"* ]] || {
      echo "a mode-${mode} trust file was read, or the skip does not say it was passed over: ${output}" >&2
      return 1
    }
  done
  # and with the owner as its only writer it is read
  chmod 644 "${list}"
  record_edit
  run_stop GA_HOOK_PROJECT_TOOLS=0
  [[ -e "${WORK}/tsc-ran" ]] || return 1
}
