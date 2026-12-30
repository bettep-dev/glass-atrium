#!/usr/bin/env bats
# advisory-subagent-budget.sh — no-progress mechanical brake basics (companion to the split-limit
# contract suite advisory-subagent-budget-split-limit.bats).
#
# The brake escalates a streak of consecutive exact-duplicate call signatures (same tool_name +
# tool_input = zero forward delta) over TWO independent limits: a one-shot advisory at
# SUBAGENT_NOPROGRESS_LIMIT and an exit-2 block at the higher SUBAGENT_NOPROGRESS_BLOCK_LIMIT
# (default-armed; SUBAGENT_NOPROGRESS_DISARM=1 downgrades to advisory-only). A varied loop resets
# the streak. This suite carries the coverage unique to it: which calls are a read-only poll and so never
# count, the kill switch and non-integer overrides — and the machine's state in the main session's notes.
#
# Run via: bats hooks/test/advisory-subagent-budget-noprogress.bats
# Requires: bats 1.5+ (run --separate-stderr), bash 3.2+, python3, jq
#
# Hermetic: the per-agent state dir is redirected (SUBAGENT_TOOL_BUDGET_DIR) so the streak accumulates
# in a sandbox, and the advisory limit is shrunk (SUBAGENT_NOPROGRESS_LIMIT=3) so a crossing is reached
# in 3 invocations. No live DB is touched. Every assertion gates the test via `|| return 1`.
#
# BASH GATING NOTE: @test bodies run under errexit, but a bare mid-body `[[ ]]` / `(( ))` is inert on
# macOS bash 3.2.57 and LIVE from bash 4.4 onward (CI runs 5.3.9) — `[ ]` and plain commands gate on
# every version (measured 3.2.57 / 4.4.23 / 5.0.18 / 5.3.15, bats 1.13.0 on both operational legs, so
# bash is the variable, not bats). The `|| return 1` tail returns from the @test body itself, so each
# assertion gates at any position on every version.
# shellcheck disable=SC2154,SC2312  # bats and the sourced helpers assign the names · jq builds fixed envelopes

bats_require_minimum_version 1.5.0

HOOK_SH="${BATS_TEST_DIRNAME}/../advisory-subagent-budget.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=lib/open-stop.bash
source "${BATS_TEST_DIRNAME}/lib/open-stop.bash"
# shellcheck source-path=SCRIPTDIR source=lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/lib/machine-stand-in.bash"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required for the call signature"
  command -v jq >/dev/null 2>&1 || skip "jq required for the envelopes"
  SANDBOX="$(mktemp -d -t ga-noprogress-bats.XXXXXX)"
  BUDGET_DIR="${SANDBOX}/counters"
  LIMIT=3
  mkdir -p "${BUDGET_DIR}"
  SAME='{"agent_id":"agent-a","tool_name":"Read","tool_input":{"file_path":"/x"}}'
  OTHER='{"agent_id":"agent-a","tool_name":"Read","tool_input":{"file_path":"/y"}}'
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# Run the hook once. Args: $1=input JSON; $2..=extra env assignments (e.g. SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3).
run_hook() {
  printf '%s' "$1" >"${SANDBOX}/input.json"
  # Scrub SUBAGENT_NOPROGRESS_DISARM: an ambient disarm in the runner's env silently downgrades every
  # block branch to advisory, so the arming assertions would pass vacuously. Empty == unset to the hook.
  run env \
    SUBAGENT_TOOL_BUDGET_DIR="${BUDGET_DIR}" \
    SUBAGENT_NOPROGRESS_LIMIT="${LIMIT}" \
    SUBAGENT_NOPROGRESS_DISARM="" \
    "${@:2}" \
    bash "${HOOK_SH}" <"${SANDBOX}/input.json"
}

# <agent id> <tool>:<its input> → the call's envelope
get_call() {
  local tool="${2%%:*}" key=file_path
  case "${tool}" in
    Bash) key="command" ;;
    Grep | Glob) key=pattern ;;
    *) ;;
  esac
  jq -nc --arg a "$1" --arg t "${tool}" --arg k "${key}" --arg v "${2#*:}" '{agent_id: $a, tool_name: $t, tool_input: {($k): $v}}'
}

@test "identical calls below the advisory limit neither block nor advise" {
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call1 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call2 expected 0, got ${status}" >&2; return 1; }
  [[ "${output}" != *"NO-PROGRESS"* ]] || { echo "unexpected advisory below the limit: ${output}" >&2; return 1; }
}

@test "reaching the advisory limit fires a one-shot advisory (exit 0, block limit not reached)" {
  # advisory=3, block-limit default (10, not reached) → advise + exit 0 at the third identical call.
  run_hook "${SAME}"
  run_hook "${SAME}"
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call3 expected advisory + exit 0, got ${status}: ${output}" >&2; return 1; }
  [[ "${output}" == *"NO-PROGRESS"* ]] || { echo "expected a NO-PROGRESS advisory, got: ${output}" >&2; return 1; }
}

@test "reaching the block limit blocks (exit 2, default-armed)" {
  # block-limit lowered to 3 (== advisory, clamped) → the third identical call blocks.
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call1 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call2 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 2 ]] || { echo "call3 expected block exit 2, got ${status}: ${output}" >&2; return 1; }
  [[ "${output}" == *"NOPROGRESS-001"* ]] || { echo "expected NOPROGRESS-001 coded error, got: ${output}" >&2; return 1; }
  [[ "${output}" == *"3 consecutive"* ]] || { echo "expected the streak count 3 in the block error, got: ${output}" >&2; return 1; }
}

@test "a varied legitimate loop never accumulates a streak (low block limit, never blocks)" {
  # Alternating A,B,A,B,A,B resets the streak to 1 on every call, so neither the advisory nor the
  # default-armed block ever fires — even with the block limit lowered to 3.
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "SAME#1 expected 0, got ${status}" >&2; return 1; }
  run_hook "${OTHER}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "OTHER#1 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "SAME#2 expected 0, got ${status}" >&2; return 1; }
  run_hook "${OTHER}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "OTHER#2 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "SAME#3 expected 0, got ${status}" >&2; return 1; }
  run_hook "${OTHER}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "OTHER#3 expected 0, got ${status}" >&2; return 1; }
}

@test "a varied call resets the streak just before a crossing" {
  run_hook "${SAME}"
  run_hook "${SAME}"
  # The break in the streak — the next identical run is only repeat=1 again.
  run_hook "${OTHER}"
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "final SAME expected 0 (streak reset), got ${status}: ${output}" >&2; return 1; }
  [[ "${output}" != *"NO-PROGRESS"* ]] || { echo "unexpected advisory after a reset: ${output}" >&2; return 1; }
  # A read-only poll ends the streak as well: the third SAME since the reset stands at repeat=1.
  run_hook "${SAME}"
  run_hook "$(get_call agent-a "Bash:tail -5 build.log")"
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "SAME after a poll expected 0, got ${status}: ${output}" >&2; return 1; }
}

@test "thirty identical polls pass without a word, and the thirty identical real calls after them block from the tenth on" {
  local poll real i want
  poll="$(get_call agent-a "Bash:tail -5 build.log")"
  real="$(get_call agent-a "Bash:./gradlew test")"
  for ((i = 1; i <= 30; i++)); do
    run_hook "${poll}" SUBAGENT_TOOL_BUDGET=1000
    [[ "${status}" -eq 0 && -z "${output}" ]] || { echo "poll ${i}: ${status}: ${output}" >&2; return 1; }
  done
  for ((i = 1; i <= 30; i++)); do
    want=$((i < 10 ? 0 : 2))
    run_hook "${real}" SUBAGENT_TOOL_BUDGET=1000
    [[ "${status}" -eq "${want}" ]] || { echo "real call ${i}: wanted ${want}, got ${status}: ${output}" >&2; return 1; }
  done
}

@test "a call that only reads never counts, any other one blocks when it is repeated" {
  local call i=0 want=0
  local polls=(
    "Read:${BATS_TEST_FILENAME}"
    "Grep:BUILD SUCCESSFUL"
    "Glob:build/*.log"
    "Bash:cd /srv/app && git -C /srv/app status --short | wc -l"
    "Bash:sleep 30; grep -c 'a;b > c' /tmp/run.log 2>/dev/null"
    "Bash:/usr/bin/top -l 2 -n 0 -s 2 | grep \"CPU usage\" | tail -1"
    $'Bash:until ! pgrep -f nightly; do sleep 5; done\ndate'
    "Bash:until [ -f build.done ]; do sleep 5; done"
    "Bash:LOG=build.log; tail -c 2000 \"\${LOG}\" | cut -c 1-200"
    "Bash:scripts/ga-wait.sh pid 4242"
    "Bash:scripts/ga-wait.sh wait --max-wait 60 build"
    "Bash:gh pr checks 12"
    "Bash:curl -sS -m 5 -o /dev/null -w '%{http_code}' http://localhost:8080/health"
    "Bash:wc -l < out.txt"
  )
  local others=(
    "Read:${BATS_TEST_TMPDIR}/no-such-file"
    "Edit:${BATS_TEST_FILENAME}"
    "Bash:./gradlew test"
    "Bash:sleep 60"
    "Bash:tail -5 build.log > copy.log"
    "Bash:tail -5 build.log | tee copy.log"
    "Bash:tail -5 build.log; rm copy.log"
    $'Bash:tail -5 build.log\nmake'
    "Bash:cat \"\$(make)\""
    "Bash:find . -name '*.log' -delete"
    "Bash:git log --output=notes.txt"
    "Bash:JOBS=4 make"
    "Bash:scripts/ga-wait.sh run build -- make"
    "Bash:gh pr merge 12"
    "Bash:curl -s -X POST http://localhost:8080/run"
    "Bash:tail 'build.log"
  )
  LIMIT=2
  for call in "${polls[@]}" "${others[@]}"; do
    i=$((i + 1))
    ((i <= ${#polls[@]})) || want=2
    run_hook "$(get_call "agent-${i}" "${call}")" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=2
    [[ "${status}" -eq 0 ]] || { echo "${call}: first call: ${status}: ${output}" >&2; return 1; }
    run_hook "$(get_call "agent-${i}" "${call}")" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=2
    [[ "${status}" -eq "${want}" ]] || { echo "${call}: repeated: wanted ${want}, got ${status}: ${output}" >&2; return 1; }
  done
}

@test "the kill switch disables the brake even at the block limit" {
  # Without the kill switch the third identical call would block (streak 3 == block limit);
  # SUBAGENT_TOOL_BUDGET_OFF short-circuits the hook to exit 0 before the brake runs.
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call1 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call2 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3 SUBAGENT_TOOL_BUDGET_OFF=1
  [[ "${status}" -eq 0 ]] || { echo "call3 expected 0 (kill switch), got ${status}: ${output}" >&2; return 1; }
}

@test "a main-session call (no agent_id) never brakes" {
  run_hook '{}' SUBAGENT_NOPROGRESS_BLOCK_LIMIT=1
  [[ "${status}" -eq 0 ]] || { echo "main-session expected 0, got ${status}: ${output}" >&2; return 1; }
}

@test "a non-integer advisory-limit override falls back to the default (no crash)" {
  LIMIT="abc"
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "expected fail-safe exit 0, got ${status}: ${output}" >&2; return 1; }
}

@test "a non-integer block-limit override falls back to the default (no crash, no premature block)" {
  # advisory=3, block-limit non-integer → default (10). Reaching the advisory limit advises (exit 0);
  # the invalid block limit degraded to the default, NOT to a low value, so it does not block early.
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT="xyz"
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT="xyz"
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT="xyz"
  [[ "${status}" -eq 0 ]] || { echo "expected advisory + exit 0 (block degraded to default), got ${status}: ${output}" >&2; return 1; }
  [[ "${output}" == *"NO-PROGRESS"* ]] || { echo "expected a NO-PROGRESS advisory, got: ${output}" >&2; return 1; }
}

# <minutes> → the record scripts/machine-state.sh --log stores for a machine at 75 % processor share, stored that
# many minutes ago; nothing for none
get_machine_record() {
  local record stored
  [[ "$1" != none ]] || return 0
  record="$(cat "${BATS_TEST_TMPDIR}/producer/logs/machine-state.log")"
  stored="${record#time=}"
  stored="${stored%% *}"
  printf 'time=%s %s\n' "$((stored - $1 * 60))" "${record#* }"
}

@test "the stall and the open-stop note name the machine's state where a stored reading of the last minute is there" {
  local row name minutes want shims="${BATS_TEST_TMPDIR}/shims" tag line context
  local rows=(
    "a reading of this moment|0| Machine state * s ago: busy (processor 75 % in use, over 60 %; load 9.57 on 10 cores). Non-blocking."
    "a reading from two minutes ago|2| stop it. Non-blocking."
    "no reading|none| stop it. Non-blocking."
  )
  rmdir -- "${BUDGET_DIR}" "${SANDBOX}"
  export ATRIUM_CONFIG_TOML="${BATS_TEST_TMPDIR}/no-config.toml"
  stand_in_macos
  stand_in_iostat 10 75 75 75 75 75 75 75 75 75 75
  stand_in_tree
  # A clock a day ahead from its third reading on ends the producer's run after its first record.
  mkdir -p "${shims}"
  cat >"${shims}/date" <<SHIM
#!/usr/bin/env bash
printf x >>"${shims}/calls"
now="\$($(command -v date) +%s)"
((\$(wc -c <"${shims}/calls") <= 2)) || now=\$((now + 86400))
printf '%s\n' "\${now}"
SHIM
  chmod +x "${shims}/date"
  GA_DATA_ROOT="${BATS_TEST_TMPDIR}/producer" PATH="${shims}:${PATH}" run bash "${STAND_IN_TREE}/scripts/machine-state.sh" --log
  [[ "${status}" -eq 0 ]] || { echo "producer: ${status}: ${output}" >&2; return 1; }
  for row in "${rows[@]}"; do
    IFS='|' read -r name minutes want <<<"${row}"
    open_stop_sandbox "${name// /-}"
    mkdir -p "${OS_DATA}/logs"
    get_machine_record "${minutes}" >"${OS_DATA}/logs/machine-state.log"
    write_agent astalled-1f2e3d4c none S1 work
    track_agent SubagentStart astalled-1f2e3d4c
    age "${OS_LIVE}/astalled-1f2e3d4c" 30
    write_agent amate-one-5b6a7980 "${TEAMMATE_KIND}" S1 work text
    # Sent back once, then idle: the tracker removes the live marker between the two stops, as the host's hooks do.
    stop_agent amate-one-5b6a7980 mate-one S1 "${NO_BLOCK_MESSAGE}"
    track_agent SubagentStop amate-one-5b6a7980 true
    stop_agent amate-one-5b6a7980 mate-one S1 "${NO_BLOCK_MESSAGE}" true
    main_call
    context="$(get_context)"
    for tag in "[subagent-stall-advisory]" "${OPEN_STOP_TAG}"; do
      line="$(grep -F -- "${tag}" <<<"${context}" || true)"
      # shellcheck disable=SC2053  # the wanted text is a pattern: the age of the reading is not fixed
      [[ "${line}" == *${want} ]] || { echo "${name}: ${tag}: wanted [${want}], got [${line}]; stderr: ${stderr}" >&2; return 1; }
    done
  done
}

# A setup skip leaves SANDBOX unset — a failing teardown would report the skip as not ok.
@test "teardown succeeds silently when setup skipped before creating the sandbox" {
  local sandbox="${SANDBOX}"
  unset SANDBOX
  run teardown
  SANDBOX="${sandbox}"
  [[ "${status}" -eq 0 ]] || {
    echo "teardown without a sandbox failed (status ${status}): ${output}" >&2
    return 1
  }
  [[ -z "${output}" ]] || {
    echo "teardown without a sandbox wrote: ${output}" >&2
    return 1
  }
}
