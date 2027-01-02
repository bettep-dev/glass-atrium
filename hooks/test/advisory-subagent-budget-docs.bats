#!/usr/bin/env bats
# advisory-subagent-budget-docs.bats — the numbers of the monitor documents an agent's task names, kept beside its
# counter by advisory-subagent-budget.sh: digits alone, in the order named, as long as the counter stays. Which spellings
# count is doc-ids.bats.
#
# The task is the first record of the agent's own transcript, as the host writes it. Hermetic: HOME and every store point
# into BATS_TEST_TMPDIR.
# shellcheck disable=SC2154,SC2312  # bats assigns BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status, output and stderr · fixed fixtures
# shellcheck disable=SC2012,SC2030,SC2031  # fixed file names · each test sets its own paths

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
AGENT=a1f2e3d4c5b6a7980
TASK=$'Build the plan in clauded-docs/205.\nIts notes are clauded-docs/101, the plan is clauded-docs/205.'
NUMBERS=$'205\n101'
DAY_AND_MORE=$((30 * 3600))

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  HOOKS="${GA}/hooks"
  STORE="${BATS_TEST_TMPDIR}/data/agent-tool-budget"
  KEPT="${STORE}/${AGENT}.docs"
  SESSION_DIR="${BATS_TEST_TMPDIR}/projects/-work/11111111-2222-4333-8444-555555555555"
  TRANSCRIPT="${SESSION_DIR}/subagents/agent-${AGENT}.jsonl"
  mkdir -p "${BATS_TEST_TMPDIR}/home" "${SESSION_DIR}/subagents"
}

# <text> → the record the host opens an agent's transcript with
get_task_record() {
  printf '%s' "$1" | jq -Rsc --arg a "${AGENT}" '{isSidechain: true, agentId: $a, type: "user", message: {role: "user", content: .}}'
}

# [command] → the agent's next tool call through the hook; sets status, output and stderr
call() {
  local envelope
  envelope="$(jq -nc --arg a "${AGENT}" --arg t "${SESSION_DIR}.jsonl" --arg c "${1:-make test}" \
    '{session_id: "s1", transcript_path: $t, agent_id: $a, tool_name: "Bash", tool_input: {command: $c}}')"
  run --separate-stderr env HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${BATS_TEST_TMPDIR}" \
    SUBAGENT_TOOL_BUDGET_DIR="${STORE}" bash "${HOOKS}/advisory-subagent-budget.sh" <<<"${envelope}"
}

# <what> → fails with it, what the last call answered and what the store holds
wrong() {
  printf '%s\nstatus: %s\nstdout: %s\nstderr: %s\nstore: %s\n' "$1" "${status}" "${output}" "${stderr}" "$(ls -A "${STORE}")"
  return 1
}

# <count> → the last call went through without a word and was counted
is_counted_silently() {
  [[ "${status}" -eq 0 && -z "${output}" && -z "${stderr}" && "$(<"${STORE}/${AGENT}")" == "$1" ]]
}

@test "the first call keeps the numbers a task names, alone and in the order named, beside the counter and like it" {
  local row name path
  local rows=(
    "an agent the session started|${TRANSCRIPT}"
    "an agent of a workflow run|${SESSION_DIR}/subagents/workflows/wf_1/agent-${AGENT}.jsonl"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    STORE="${BATS_TEST_TMPDIR}/store of ${name}"
    KEPT="${STORE}/${AGENT}.docs"
    mkdir -p "${path%/*}"
    get_task_record "${TASK}" >"${path}"
    call
    is_counted_silently 1 || wrong "${name}: the call was not let through silently"
    [[ "$(<"${KEPT}")" == "${NUMBERS}" ]] || wrong "${name}: kept '$(<"${KEPT}")'"
    [[ "$(ls -A "${STORE}")" == "${AGENT}"$'\n'"${AGENT}.docs"$'\n'"${AGENT}.sig" ]] || wrong "${name}: another file is there"
    [[ "$(ls -l "${KEPT}" | cut -c1-10)" == "$(ls -l "${STORE}/${AGENT}" | cut -c1-10)" ]] || wrong "${name}: another mode than the counter's"
    mv "${path}" "${path}.seen"
  done
}

# <case> → brings the agent's transcript into it
write_transcript() {
  case "$1" in
    "a task that names none") get_task_record "Build the plan in document 205." ;;
    "a task whose record is not whole yet") get_task_record "${TASK}" | head -c 150 ;;
    "a record that is no JSON") printf 'clauded-docs/205\n' ;;
    "a record of another shape") printf '["clauded-docs/205"]\n{"type":"user","message":"clauded-docs/205"}\n' ;;
    "a task that is no plain text") jq -nc '{type: "user", message: {role: "user", content: [{type: "text", text: "clauded-docs/205"}]}}' ;;
    "only an answer that names one") jq -nc '{type: "assistant", message: {role: "assistant", content: "clauded-docs/205"}}' ;;
    "a record longer than is read") get_task_record "clauded-docs/205 $(printf '%2097152s' x)" ;;
    "an empty transcript") : ;;
    *) return 1 ;;
  esac >"${TRANSCRIPT}"
}

@test "a task that names none, or that cannot be read, leaves no file and the call goes through" {
  local name
  for name in "no transcript" "a pipe nobody writes" "a folder" "a task that names none" "a task whose record is not whole yet" \
    "a record that is no JSON" "a record of another shape" "a task that is no plain text" "only an answer that names one" \
    "a record longer than is read" "an empty transcript"; do
    STORE="${BATS_TEST_TMPDIR}/store of ${name}"
    TRANSCRIPT="${SESSION_DIR}/subagents/agent-${AGENT}.jsonl"
    [[ ! -e "${TRANSCRIPT}" ]] || mv "${TRANSCRIPT}" "${BATS_TEST_TMPDIR}/before ${name}"
    case "${name}" in
      "no transcript") ;;
      "a pipe nobody writes") mkfifo "${TRANSCRIPT}" ;;
      "a folder") mkdir "${TRANSCRIPT}" ;;
      *) write_transcript "${name}" ;;
    esac
    call
    is_counted_silently 1 || wrong "${name}: the call was not let through silently"
    [[ ! -e "${STORE}/${AGENT}.docs" ]] || wrong "${name}: a file is there"
  done
}

# <first> <last> [digits] → a task that names these documents, each number behind the digits
get_task_naming() {
  seq "$1" "$2" | sed "s|^|clauded-docs/${3:-}|"
}

@test "a number longer than a document's is left out whole, and of many numbers the first named are kept" {
  local row name task want got
  local rows=(
    $'the longest number kept\x1fclauded-docs/9999999999999999, clauded-docs/101\x1f9999999999999999\n101'
    $'a longer one between two\x1fclauded-docs/205, clauded-docs/99999999999999999, clauded-docs/101\x1f205\n101'
    $'only a longer one\x1fclauded-docs/99999999999999999\x1f'
    "as many as are kept"$'\x1f'"$(get_task_naming 101 132)"$'\x1f'"$(seq 101 132)"
    "one more than are kept"$'\x1f'"$(get_task_naming 101 133)"$'\x1f'"$(seq 101 132)"
    "longer ones before as many as are kept"$'\x1f'"$(get_task_naming 101 140 99999999999999) $(get_task_naming 101 132)"$'\x1f'"$(seq 101 132)"
  )
  for row in "${rows[@]}"; do
    IFS=$'\x1f' read -r -d '' name task want <<<"${row}" || true
    want="${want%$'\n'}"
    STORE="${BATS_TEST_TMPDIR}/store of ${name}"
    KEPT="${STORE}/${AGENT}.docs"
    get_task_record "${task}" >"${TRANSCRIPT}"
    call
    is_counted_silently 1 || wrong "${name}: the call was not let through silently"
    got="$(cat "${KEPT}" 2>/dev/null || true)"
    [[ "${got}" == "${want}" ]] || wrong "${name}: kept '${got//$'\n'/ }'"
    [[ -n "${want}" || ! -e "${KEPT}" ]] || wrong "${name}: an empty file is there"
  done
}

@test "a task the first call cannot see yet is kept at the next one, and never read again" {
  call "make one"
  [[ ! -e "${KEPT}" ]] || wrong "numbers without a task"
  get_task_record "${TASK}" >"${TRANSCRIPT}"
  call "make two"
  [[ "$(<"${KEPT}")" == "${NUMBERS}" ]] || wrong "the second call kept nothing"
  get_task_record "Now clauded-docs/999." >"${TRANSCRIPT}"
  call "make three"
  is_counted_silently 3 || wrong "the third call was not let through silently"
  [[ "$(<"${KEPT}")" == "${NUMBERS}" ]] || wrong "the kept numbers changed"
}

# <seconds> <file>... → the files as they were last written that long ago
set_age() {
  python3 -c '
import os, sys, time
then = time.time() - int(sys.argv[1])
for path in sys.argv[2:]:
    os.utime(path, (then, then))
' "$@"
}

# → the kept numbers were written at the counter's own time
is_as_old_as_counter() {
  python3 -c '
import os, sys
sys.exit(len({os.stat(path).st_mtime_ns for path in sys.argv[1:]}) != 1)
' "${KEPT}" "${STORE}/${AGENT}"
}

# → the sweep of the store that runs at the start of a session
sweep() {
  env HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${BATS_TEST_TMPDIR}" AGENT_TOOL_BUDGET_DIR="${STORE}" \
    SESSION_SPAWNS_DIR="${BATS_TEST_TMPDIR}/spawns" PRUNE_TRASH_DIR="${BATS_TEST_TMPDIR}/trash" \
    bash "${HOOKS}/prune-session-spawns.sh" </dev/null
}

@test "the numbers stay as long as the counter and go with it" {
  get_task_record "${TASK}" >"${TRANSCRIPT}"
  call "make one"
  is_as_old_as_counter || wrong "another age than the counter's at the first call"
  set_age "${DAY_AND_MORE}" "${KEPT}"
  call "make two"
  sweep
  [[ -f "${STORE}/${AGENT}" && "$(<"${KEPT}")" == "${NUMBERS}" ]] || wrong "gone while the agent still works"
  is_as_old_as_counter || wrong "another age than the counter's at a later call"
  set_age "${DAY_AND_MORE}" "${KEPT}" "${STORE}/${AGENT}"
  sweep
  [[ ! -e "${STORE}/${AGENT}" && ! -e "${KEPT}" ]] || wrong "the numbers outlived the counter"
}

@test "a reader that is missing or does not parse keeps nothing and lets the call through" {
  local state copy="${BATS_TEST_TMPDIR}/copy"
  get_task_record "${TASK}" >"${TRANSCRIPT}"
  mkdir -p "${copy}/hooks" "${copy}/scripts"
  cp "${GA}"/hooks/*.sh "${copy}/hooks/"
  cp -R "${GA}/hooks/lib" "${copy}/hooks/lib"
  cp -R "${GA}/scripts/lib" "${copy}/scripts/lib"
  HOOKS="${copy}/hooks"
  call "make one"
  [[ "$(<"${KEPT}")" == "${NUMBERS}" ]] || wrong "the copy keeps nothing with the reader in place"
  for state in missing unparseable; do
    if [[ "${state}" == missing ]]; then mv "${HOOKS}/lib/doc-ids.sh" "${copy}/gone"; else printf 'if then\n' >"${HOOKS}/lib/doc-ids.sh"; fi
    STORE="${BATS_TEST_TMPDIR}/store, reader ${state}"
    call "make one"
    is_counted_silently 1 || wrong "${state}: the call was not let through silently"
    [[ ! -e "${STORE}/${AGENT}.docs" ]] || wrong "${state}: a file is there"
  done
}
