#!/usr/bin/env bats
# ga-agent-note.bats — which notes scripts/ga-agent-note.sh accepts and how it keeps them: only for an agent that runs and
# that the caller's session started, only as a text of bounded length, and closed to other accounts. That the agent then
# sees the note, once and alone, is hooks/test/advisory-subagent-budget-note.bats.
#
# Hermetic: HOME and the data root point into BATS_TEST_TMPDIR; the live-child markers come from agent-tracker.sh, whose
# database write targets a socket that cannot exist.
# shellcheck disable=SC2154,SC2312  # bats assigns BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output · jq builds a fixed fixture

bats_require_minimum_version 1.5.0

# shellcheck source-path=SCRIPTDIR source=../../hooks/test/lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/../../hooks/test/lib/machine-stand-in.bash"

NOTE_SH="${BATS_TEST_DIRNAME}/../ga-agent-note.sh"
TRACKER_SH="${BATS_TEST_DIRNAME}/../../hooks/agent-tracker.sh"
AGENT=a1f2e3d4c5b6a7980
SESSION=11111111-2222-4333-8444-555555555555

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  NOTES="${BATS_TEST_TMPDIR}/root/data/agent-notes"
  mkdir -p "${BATS_TEST_TMPDIR}/home"
  jq -nc --arg a "${AGENT}" --arg s "${SESSION}" \
    '{hook_event_name: "SubagentStart", agent_id: $a, session_id: $s, agent_type: "glass-atrium-dev-shell"}' \
    | in_sandbox bash "${TRACKER_SH}" >/dev/null 2>&1
}

# [NAME=value]... <command>... → it runs in the sandbox, in the session that started AGENT unless told otherwise
in_sandbox() {
  env -u GA_ROOT HOME="${BATS_TEST_TMPDIR}/home" \
    CLAUDE_CONFIG_DIR="${BATS_TEST_TMPDIR}/home/.claude" GA_DATA_ROOT="${BATS_TEST_TMPDIR}/root" \
    CLAUDE_CODE_SESSION_ID="${SESSION}" PGHOST=/nonexistent-socket-xyzzy "$@"
}

# <minutes> → the marker of AGENT was last written that long ago
set_marker_age() {
  python3 -c 'import os, sys, time; t = time.time() - int(sys.argv[2]) * 60; os.utime(sys.argv[1], (t, t))' \
    "${NOTES%/*}/live-children/${AGENT}" "$1"
}

# <expected status> <name> → the last run ended with it, said why and left no file
assert_no_note() {
  [[ "${status}" -eq "$1" && "${output}" == *"ga-agent-note: "* ]] || {
    printf '%s: status %s, %s\n' "$2" "${status}" "${output}"
    return 1
  }
  [[ -z "$(ls -A "${NOTES}" 2>/dev/null)" ]] || {
    printf '%s: a file was left\n' "$2"
    return 1
  }
}

@test "a note is refused for an agent that does not run, that another session started, or that no hook would show it to" {
  run in_sandbox bash "${NOTE_SH}" a0000000000000000 "Stop."
  assert_no_note 77 "an agent that does not run"
  run in_sandbox CLAUDE_CODE_SESSION_ID= bash "${NOTE_SH}" a0000000000000000 "Stop."
  assert_no_note 77 "neither an agent nor a session"
  run in_sandbox CLAUDE_CODE_SESSION_ID=99999999-2222-4333-8444-555555555555 bash "${NOTE_SH}" "${AGENT}" "Stop."
  assert_no_note 77 "another session"
  run in_sandbox CLAUDE_CODE_SESSION_ID= bash "${NOTE_SH}" "${AGENT}" "Stop."
  assert_no_note 77 "no session"
  run in_sandbox SUBAGENT_TOOL_BUDGET_OFF=1 bash "${NOTE_SH}" "${AGENT}" "Stop."
  assert_no_note 77 "the hook is off"
  # shellcheck disable=SC2016  # expanded by the inner shell
  in_sandbox bash -c 'source "$1" && hook_set_live_child_marker "$2"' _ "${TRACKER_SH%/*}/hook-utils.sh" a0000000000000000
  run in_sandbox CLAUDE_CODE_SESSION_ID= bash "${NOTE_SH}" a0000000000000000 "Stop."
  assert_no_note 77 "a marker that names no session, and no session"
  set_marker_age 361
  run in_sandbox bash "${NOTE_SH}" "${AGENT}" "Stop."
  assert_no_note 77 "a marker older than an agent counts as running"
}

@test "no agent from before this machine's last boot counts as running" {
  local note_sh now
  stand_in_tree
  # a copy: the command looks for hooks/ beside its real path
  note_sh="${STAND_IN_TREE}/scripts/note.sh"
  cp -- "${NOTE_SH}" "${note_sh}"
  now="$(date +%s)"
  set_marker_age 120
  stand_in_macos "$((now - 3600))"
  run in_sandbox bash "${note_sh}" "${AGENT}" "Stop."
  assert_no_note 77 "started before the boot"
  stand_in_macos "$((now - 3 * 3600))"
  run in_sandbox bash "${note_sh}" "${AGENT}" "Stop."
  [[ "${status}" -eq 0 && -f "${NOTES}/${AGENT}" ]] || {
    echo "started after the boot: status ${status}, ${output}"
    return 1
  }
}

@test "a call that names no plain agent id or no usable text is refused" {
  local id text name
  run in_sandbox bash "${NOTE_SH}"
  assert_no_note 64 "nothing named"
  run in_sandbox bash "${NOTE_SH}" "${AGENT}" "Stop" "the build."
  assert_no_note 64 "three arguments"
  for id in "" "../live-children/${AGENT}" "${AGENT}/" "${AGENT}." $'a\nb'; do
    run in_sandbox bash "${NOTE_SH}" "${id}" "Stop."
    assert_no_note 64 "agent id '${id}'"
  done
  for text in "" $' \n\t\n' $'\e\x01' $'\xe2\x80\x8b\xe2\x80\xae'; do
    printf -v name '%q' "${text}"
    run in_sandbox bash "${NOTE_SH}" "${AGENT}" "${text}"
    assert_no_note 64 "text ${name}"
  done
}

@test "the limit counts characters, not bytes, and one more is refused whole" {
  local most
  most="$(python3 -c 'import sys; sys.stdout.buffer.write(("\uac00" * 2000).encode())')"
  run in_sandbox bash "${NOTE_SH}" "${AGENT}" "${most}x"
  assert_no_note 64 "one character over the limit"
  run in_sandbox bash "${NOTE_SH}" "${AGENT}" "x$(printf '%20000s' y)"
  assert_no_note 64 "far over the limit"
  run in_sandbox bash "${NOTE_SH}" "${AGENT}" "${most}"
  [[ "${status}" -eq 0 && "$(cat "${NOTES}/${AGENT}")" == *$'\n\n'"${most}" ]] || {
    echo "status ${status}, ${output}"
    return 1
  }
}

@test "a note is kept in one file that this account alone can open, whatever the umask and an open folder" {
  local modes
  load '../../test/lib/stat-mode'
  mkdir -m 755 "${NOTES}"
  # shellcheck disable=SC2016  # expanded by the inner shell
  run in_sandbox bash -c 'umask 000; bash "$@"' _ "${NOTE_SH}" "${AGENT}" "Stop."
  modes="$(mode_of "${NOTES}") $(mode_of "${NOTES}/${AGENT}")"
  [[ "${status}" -eq 0 && "${modes}" == "700 600" && "$(ls -A "${NOTES}")" == "${AGENT}" ]] || {
    echo "status ${status}, modes ${modes}, files $(ls -A "${NOTES}"), ${output}"
    return 1
  }
}

@test "a linked folder is not used" {
  mkdir "${BATS_TEST_TMPDIR}/elsewhere"
  ln -s "${BATS_TEST_TMPDIR}/elsewhere" "${NOTES}"
  run in_sandbox bash "${NOTE_SH}" "${AGENT}" "Stop."
  assert_no_note 73 "a linked folder"
}

@test "a new note takes the place of a waiting one and says so, and a refused one leaves it" {
  run in_sandbox bash "${NOTE_SH}" "${AGENT}" "Stop."
  [[ "${status}" -eq 0 && "${output}" != *"takes the place"* ]] || {
    echo "first: status ${status}, ${output}"
    return 1
  }
  run in_sandbox bash "${NOTE_SH}" "${AGENT}" <<<"Go on with the docs."
  [[ "${status}" -eq 0 && "${output}" == *"takes the place"* ]] || {
    echo "second, from stdin: status ${status}, ${output}"
    return 1
  }
  run in_sandbox bash "${NOTE_SH}" "${AGENT}" " "
  [[ "${status}" -eq 64 && "$(cat "${NOTES}/${AGENT}")" == *$'\n\nGo on with the docs.' ]] || {
    echo "refused: status ${status}, kept: $(cat "${NOTES}/${AGENT}")"
    return 1
  }
}
