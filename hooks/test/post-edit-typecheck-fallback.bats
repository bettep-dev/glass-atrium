#!/usr/bin/env bats
# post-edit-typecheck.sh — with no local tsc in the project, the hook runs `npx --no-install tsc`
# with split arguments.
#
# Run via: bats hooks/test/post-edit-typecheck-fallback.bats

HOOK_SH="${BATS_TEST_DIRNAME}/../post-edit-typecheck.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  SANDBOX="$(mktemp -d -t ga-typecheck-bats.XXXXXX)"
  # the hook prints git's physical project root, and macOS reaches its temp directory through a symlink
  SANDBOX="$(cd -- "${SANDBOX}" && pwd -P)"
  PROJ="${SANDBOX}/proj"
  STUB_BIN="${SANDBOX}/bin"
  NPX_LOG="${SANDBOX}/npx-args"
  mkdir -p "${PROJ}/src" "${STUB_BIN}" "${SANDBOX}/markers"
  git -C "${PROJ}" init -q
  printf '{"compilerOptions":{}}\n' >"${PROJ}/tsconfig.json"
  printf 'export const a = 1;\n' >"${PROJ}/src/a.ts"
  # Stub npx: one argument per line, so a split argv is visible.
  printf '#!/bin/bash\nprintf "%%s\\n" "$@" >"%s"\n' "${NPX_LOG}" >"${STUB_BIN}/npx"
  chmod +x "${STUB_BIN}/npx"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

run_event() {
  # GA_HOOK_PROJECT_TOOLS=1: these cases exercise how the checker is started, so the project is a trusted one
  printf '%s' "$1" | env PATH="${STUB_BIN}:${PATH}" TYPECHECK_MARKER_DIR="${SANDBOX}/markers" \
    GA_HOOK_PROJECT_TOOLS=1 TYPECHECK_DRY_RUN="${2:-}" bash "${HOOK_SH}"
}

record_edit() {
  run_event "{\"hook_event_name\":\"PostToolUse\",\"session_id\":\"s1\",\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"${PROJ}/src/a.ts\"}}"
}

@test "no local tsc: Stop runs npx with split arguments" {
  record_edit
  run run_event '{"hook_event_name":"Stop","session_id":"s1"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ -f "${NPX_LOG}" ]] || { echo "npx was never invoked: ${output}" >&2; return 1; }
  [[ "$(sed -n 1p "${NPX_LOG}")" == "--no-install" ]] || return 1
  [[ "$(sed -n 2p "${NPX_LOG}")" == "tsc" ]] || return 1
  [[ "$(sed -n 3p "${NPX_LOG}")" == "--noEmit" ]] || return 1
  [[ "${output}" != *"command not found"* ]]
}

@test "local tsc present: the project binary runs, not npx" {
  mkdir -p "${PROJ}/node_modules/.bin"
  printf '#!/bin/bash\nprintf "local %%s\\n" "$*"\n' >"${PROJ}/node_modules/.bin/tsc"
  chmod +x "${PROJ}/node_modules/.bin/tsc"
  record_edit
  run run_event '{"hook_event_name":"Stop","session_id":"s1"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"local --noEmit -p ${PROJ}/tsconfig.json"* ]] || return 1
  [[ ! -f "${NPX_LOG}" ]]
}

@test "dry run names the npx fallback" {
  record_edit
  run run_event '{"hook_event_name":"Stop","session_id":"s1"}' 1
  [[ "${output}" == *"DRY-RUN: npx --no-install tsc --noEmit -p tsconfig.json"* ]]
}
