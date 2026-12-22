#!/usr/bin/env bats
# track-outcome-open-stop.bats — which SubagentStop leaves an open-stop mark (hooks/lib/open-stop.sh).
#
# A named teammate that ends its turn goes idle and stays idle; the recorder is the hook that reads its
# transcript at that moment. It marks the stop only when the agent is a teammate (its sidecar's task kind)
# and no [COMPLETION] block was ever delivered in its transcript: a stop with a block, and a stop that
# follows an earlier block, leave no mark. The listing of the mark is advisory-subagent-budget-open-stop.bats.
# shellcheck disable=SC2154  # bats assigns BATS_TEST_DIRNAME; lib/open-stop.bash assigns the sandbox paths

bats_require_minimum_version 1.5.0

# shellcheck source-path=SCRIPTDIR source=lib/open-stop.bash
source "${BATS_TEST_DIRNAME}/lib/open-stop.bash"

AID="amate-one-1f2e3d4c5b6a7980"
NO_BLOCK_MESSAGE="The run is going; I will report when it ends."

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  open_stop_sandbox one
}

@test "a stop leaves a mark only for a teammate that never delivered a completion block" {
  local row name kind tokens message cap expect marked entries
  local rows=(
    "teammate, work done, no block ever|${TEAMMATE_KIND}|work text|||yes"
    "teammate, no tool call and no block|${TEAMMATE_KIND}|text|||yes"
    "teammate, prose that only names the block|${TEAMMATE_KIND}|work mention|||yes"
    "teammate, block at this stop|${TEAMMATE_KIND}|work block|||no"
    "teammate, earlier block, none at this stop|${TEAMMATE_KIND}|work block work text|||no"
    "teammate, earlier block, the stop's own last message has none|${TEAMMATE_KIND}|work block work text|${NO_BLOCK_MESSAGE}||no"
    "teammate, no block, the stop's own last message has none|${TEAMMATE_KIND}|work text|${NO_BLOCK_MESSAGE}||yes"
    "teammate, long transcript read whole, no block|${TEAMMATE_KIND}|pad text|||yes"
    "teammate, the same transcript read cut before its start|${TEAMMATE_KIND}|pad text||2000|no"
    "one-shot subagent, no block|subagent|work text|||no"
    "agent with no sidecar, no block|none|work text|||no"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name kind tokens message cap expect <<<"${row}"
    IFS=' ' read -r -a entries <<<"${tokens}"
    open_stop_sandbox "${name//[^a-z]/-}"
    write_agent "${AID}" "${kind}" S1 "${entries[@]}"
    OUTCOME_TRANSCRIPT_READ_CAP_BYTES="${cap}" stop_agent "${AID}" mate-one S1 "${message}"
    marked=no
    [[ ! -f "${OS_MARKS}/${AID}" ]] || marked=yes
    [[ "${marked}" == "${expect}" ]] || {
      echo "${name}: marked=${marked}, want ${expect}"
      return 1
    }
  done
}

@test "the mark holds the teammate's name as one bounded token" {
  local long
  printf -v long '%200s' ''
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text
  stop_agent "${AID}" $'mate one\ttwo\nthree\x1b[0m $(id) '"${long// /n}" S1
  run cat "${OS_MARKS}/${AID}"
  [[ "${status}" -eq 0 && "${output}" =~ ^mate_one_two_three__0m___id__n+$ && "${#output}" -eq 64 ]] || {
    echo "mark: ${output}"
    return 1
  }
}

@test "a later stop with a completion block removes the mark of an earlier open stop" {
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text
  stop_agent "${AID}" mate-one S1
  [[ -f "${OS_MARKS}/${AID}" ]] || {
    echo "open stop left no mark"
    return 1
  }
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text work block
  stop_agent "${AID}" mate-one S1
  [[ ! -e "${OS_MARKS}/${AID}" ]] || {
    echo "mark kept after a delivered block"
    return 1
  }
}

@test "a stop of an agent that started again since the stop began leaves no mark" {
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text
  track_agent SubagentStart "${AID}"
  # a live-child marker dated after the recorder began: the resume's SubagentStart overtook this stop's recorder
  age "${OS_LIVE}/${AID}" -5
  stop_agent "${AID}" mate-one S1
  [[ ! -e "${OS_MARKS}/${AID}" ]] || {
    echo "marked an agent that runs again"
    return 1
  }
  # the marker of the start this stop ends, which the tracker has not removed yet, holds no mark back
  age "${OS_LIVE}/${AID}" 5
  stop_agent "${AID}" mate-one S1
  [[ -f "${OS_MARKS}/${AID}" ]] || {
    echo "a marker older than the stop held the mark back"
    return 1
  }
}

@test "an agent id that is no plain token leaves no mark" {
  write_agent "mate one" "${TEAMMATE_KIND}" S1 work text
  stop_agent "mate one" mate-one S1
  [[ ! -d "${OS_MARKS}" || -z "$(ls -A "${OS_MARKS}")" ]] || {
    echo "mark written: $(ls -A "${OS_MARKS}")"
    return 1
  }
}
