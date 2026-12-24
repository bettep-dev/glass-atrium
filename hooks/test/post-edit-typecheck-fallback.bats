#!/usr/bin/env bats
# post-edit-typecheck.sh — the projects an edit records are the ones a Stop checks, and the tsc that
# check starts: the project's own, else `npx --no-install tsc` with split arguments.
#
# Run via: bats hooks/test/post-edit-typecheck-fallback.bats

HOOK_SH="${BATS_TEST_DIRNAME}/../post-edit-typecheck.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/ga-typecheck-bats.XXXXXX")"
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
  printf '%s' "$1" | env -u GA_DATA_ROOT HOME="${SANDBOX}" PATH="${STUB_BIN}:${PATH}" \
    TYPECHECK_MARKER_DIR="${SANDBOX}/markers" GA_HOOK_PROJECT_TOOLS=1 TYPECHECK_DRY_RUN="${2:-}" bash "${HOOK_SH}"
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

# Every path of the sandbox and the victim's text: an event that touched nothing leaves it unchanged.
get_sandbox_state() {
  (cd -- "${SANDBOX}" && find . -print | LC_ALL=C sort && cat victim/settings.json)
}

@test "a session id that is not path-safe records nothing and removes nothing" {
  # the directory a first crafted edit would create, so the crafted Stop resolves on its own
  mkdir -p "${SANDBOX}/victim" "${SANDBOX}/markers/typecheck-pending_x"
  printf 'keep me\n' >"${SANDBOX}/victim/settings.json"
  # session s1 has an edit waiting: an id cleaned down to s1 must not reach it
  record_edit
  local -a rows=(
    "parent-directory parts|x/../../victim/settings"
    "an absolute path|${SANDBOX}/victim/settings"
    "another session's id with a separator in it|s/1"
  )
  local row name id event before after
  before="$(get_sandbox_state)"
  for row in "${rows[@]}"; do
    IFS='|' read -r name id <<<"${row}"
    for event in PostToolUse Stop; do
      run run_event "{\"hook_event_name\":\"${event}\",\"session_id\":\"${id}\",\"tool_input\":{\"file_path\":\"${PROJ}/src/a.ts\"}}" 1
      [[ "${status}" -eq 0 && -z "${output}" ]] || {
        echo "${name}, ${event}: status ${status}, output: ${output}"
        return 1
      }
      after="$(get_sandbox_state)"
      [[ "${after}" == "${before}" ]] || {
        echo "${name}, ${event} changed the sandbox:"
        diff <(printf '%s\n' "${before}") <(printf '%s\n' "${after}") || true
        return 1
      }
    done
  done
}

@test "every project edited at the same time is checked by some Stop of the session" {
  local sid='3f2a9c1e-7b40-4d8e-9a11-5c6d7e8f9012' projects=12 i
  local stop="{\"hook_event_name\":\"Stop\",\"session_id\":\"${sid}\"}"
  for ((i = 1; i <= projects; i++)); do
    mkdir -p "${SANDBOX}/many/p${i}"
    git -C "${SANDBOX}/many/p${i}" init -q
    printf '{}\n' >"${SANDBOX}/many/p${i}/tsconfig.json"
  done
  local -a rows=("edits alone|" "a Stop after every fourth edit| 4 8 12 ")
  local row round name stops_after out checked left
  # unlocked events that happen not to overlap also pass → one round proves little, so each condition runs five
  for row in "${rows[@]}"; do
    for ((round = 1; round <= 5; round++)); do
      IFS='|' read -r name stops_after <<<"${row}"
      name+=", round ${round}"
      out="${SANDBOX}/stops of ${name}"
      mkdir -p "${out}"
      for ((i = 1; i <= projects; i++)); do
        run_event "{\"hook_event_name\":\"PostToolUse\",\"session_id\":\"${sid}\",\"tool_input\":{\"file_path\":\"${SANDBOX}/many/p${i}/a.ts\"}}" &
        if [[ "${stops_after}" == *" ${i} "* ]]; then
          run_event "${stop}" 1 >"${out}/${i}" &
        fi
      done
      wait
      run_event "${stop}" 1 >"${out}/last"
      checked="$(sed -n 's/.*(root=\(.*\))$/\1/p' "${out}"/* | sort -u | wc -l | tr -d ' ')"
      [[ "${checked}" -eq "${projects}" ]] || {
        echo "${name}: ${checked} of ${projects} projects checked"
        return 1
      }
      left="$(ls -A "${SANDBOX}/markers")"
      [[ -z "${left}" ]] || {
        echo "${name}: left in the marker directory: ${left}"
        return 1
      }
    done
  done
}

# Another process takes the lock on the marker directory and keeps it until the test ends that process.
lock_markers() {
  local i
  python3 -c '
import fcntl, os, sys, time

fcntl.flock(os.open(sys.argv[1], os.O_RDONLY), fcntl.LOCK_EX)
open(sys.argv[2], "w").close()
time.sleep(30)
' "${SANDBOX}/markers" "${SANDBOX}/locked" 3>&- &
  LOCK_HOLDER=$!
  for ((i = 0; i < 200; i++)); do
    [[ ! -e "${SANDBOX}/locked" ]] || return 0
    sleep 0.1
  done
  return 1
}

unlock_markers() {
  kill "${LOCK_HOLDER}" 2>/dev/null || true
  wait "${LOCK_HOLDER}" 2>/dev/null || true
}

@test "an edit is recorded while another process keeps the marker directory locked" {
  local held=0
  lock_markers
  record_edit
  # the holder still runs → the edit event ended with the lock never given up
  if kill -0 "${LOCK_HOLDER}" 2>/dev/null; then held=1; fi
  unlock_markers
  [[ "${held}" -eq 1 ]] || {
    echo "the edit event waited until the lock was free"
    return 1
  }
  run run_event '{"hook_event_name":"Stop","session_id":"s1"}' 1
  [[ "${output}" == *"(root=${PROJ})"* ]]
}

@test "a Stop takes the recorded edits only once another process has unlocked the marker directory" {
  local stop_pid deadline kept
  record_edit
  lock_markers
  run_event '{"hook_event_name":"Stop","session_id":"s1"}' 1 >"${SANDBOX}/stop-out" 3>&- &
  stop_pid=$!
  # shorter than the hook waits for the lock, longer than a Stop that ignores the lock runs
  deadline=$((SECONDS + 3))
  while ((SECONDS < deadline)) && [[ -n "$(ls -A "${SANDBOX}/markers")" ]]; do
    sleep 0.1
  done
  kept="$(ls -A "${SANDBOX}/markers")"
  unlock_markers
  wait "${stop_pid}"
  [[ -n "${kept}" ]] || {
    echo "the Stop took the marker while the lock was held"
    return 1
  }
  [[ -z "$(ls -A "${SANDBOX}/markers")" && "$(cat "${SANDBOX}/stop-out")" == *"(root=${PROJ})"* ]] || {
    echo "left: $(ls -A "${SANDBOX}/markers"); Stop printed: $(cat "${SANDBOX}/stop-out")"
    return 1
  }
}
