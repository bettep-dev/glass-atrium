#!/usr/bin/env bats
# post-edit-typecheck.sh runs tsc only in a project the user trusts.
#
# A repository's node_modules/.bin/tsc, and the plugins its tsconfig names, are code
# that repository ships. The Stop-time typecheck therefore runs only with
# GA_HOOK_PROJECT_TOOLS=1 or the project root listed in the trust file; the npx
# fallback is split into a real argv and never downloads (--no-install).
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

@test "no local tsc: the npx fallback is one argv with --no-install" {
  record_edit
  run_stop GA_HOOK_PROJECT_TOOLS=1 TYPECHECK_DRY_RUN=1
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"DRY-RUN: npx --no-install tsc --noEmit -p tsconfig.json"* ]]
}

@test "no local tsc: the fallback really execs npx (the argv is split, not one word)" {
  mkdir -p "${WORK}/mockbin"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >"%s/npx-args"\n' "${WORK}" >"${WORK}/mockbin/npx"
  chmod +x "${WORK}/mockbin/npx"
  record_edit
  run_stop GA_HOOK_PROJECT_TOOLS=1 PATH="${WORK}/mockbin:${PATH}"
  [ -f "${WORK}/npx-args" ]
  grep -q -- '^--no-install tsc --noEmit -p ' "${WORK}/npx-args"
}
