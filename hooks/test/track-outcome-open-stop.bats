#!/usr/bin/env bats
# track-outcome-open-stop.bats — which SubagentStop leaves an open-stop mark (hooks/lib/open-stop.sh).
#
# A named teammate that ends its turn goes idle and stays idle; the recorder is the hook that reads its
# transcript at that moment. It marks the stop only when the agent is a teammate (its sidecar's task kind)
# and either no [COMPLETION] block was ever delivered in its transcript or a background command it started
# has not reported its end. The first open stop sends the teammate back to work instead, and leaves no mark.
# The listing of the mark is advisory-subagent-budget-open-stop.bats.
# shellcheck disable=SC2154  # bats assigns BATS_TEST_DIRNAME; lib/open-stop.bash assigns the sandbox paths

bats_require_minimum_version 1.5.0

# shellcheck source-path=SCRIPTDIR source=lib/open-stop.bash
source "${BATS_TEST_DIRNAME}/lib/open-stop.bash"
# shellcheck source-path=SCRIPTDIR source=lib/forced-write.bash
source "${BATS_TEST_DIRNAME}/lib/forced-write.bash"

AID="amate-one-1f2e3d4c5b6a7980"

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  open_stop_sandbox one
}

@test "a stop leaves a mark only for a teammate that never delivered a completion block, once its send-back is used" {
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
    OUTCOME_TRANSCRIPT_READ_CAP_BYTES="${cap}" end_turn "${AID}" mate-one S1 "${message}"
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
  end_turn "${AID}" $'mate one\ttwo\nthree\x1b[0m $(id) '"${long// /n}" S1
  run cat "${OS_MARKS}/${AID}"
  [[ "${status}" -eq 0 && "${output}" =~ ^mate_one_two_three__0m___id__n+$ && "${#output}" -eq 64 ]] || {
    echo "mark: ${output}"
    return 1
  }
}

@test "a later stop with a completion block removes the mark of an earlier open stop" {
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text
  end_turn "${AID}" mate-one S1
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
  end_turn "${AID}" mate-one S1
  [[ ! -e "${OS_MARKS}/${AID}" ]] || {
    echo "marked an agent that runs again"
    return 1
  }
  # the marker of the start this stop ends, which the tracker has not removed yet, holds no mark back
  age "${OS_LIVE}/${AID}" 5
  end_turn "${AID}" mate-one S1
  [[ -f "${OS_MARKS}/${AID}" ]] || {
    echo "a marker older than the stop held the mark back"
    return 1
  }
}

@test "an agent id that is no plain token leaves no mark" {
  write_agent "mate one" "${TEAMMATE_KIND}" S1 work text
  end_turn "mate one" mate-one S1
  [[ ! -d "${OS_MARKS}" || -z "$(ls -A "${OS_MARKS}")" ]] || {
    echo "mark written: $(ls -A "${OS_MARKS}")"
    return 1
  }
}

# → what the last stop left: "<none, no-block or command-unreported>,<sent or kept>"
get_stop_state() {
  local reason=none sent=kept
  if [[ -f "${OS_MARKS}/${AID}" ]]; then
    reason="$(sed -n 2p "${OS_MARKS}/${AID}")"
    reason="${reason:-no-block}"
  fi
  [[ -z "$(get_send_back)" ]] || sent=sent
  printf '%s,%s' "${reason}" "${sent}"
}

@test "an own background command with no end reported makes a teammate's stop open, and sends it back, whatever block came earlier" {
  local row name kind tokens message cap expect state entries
  local block=$'[COMPLETION]\nresult: needs_context\ntask_type: cleanup\nmetric_pass: false\nconfidence: low\nsummary: waiting\n[/COMPLETION]'
  local rows=(
    "earlier block, own command unreported|${TEAMMATE_KIND}|block command:b1 text|||none,sent"
    "no block, own command unreported|${TEAMMATE_KIND}|command:b1 text|||none,sent"
    "no block, no command|${TEAMMATE_KIND}|work text|||none,sent"
    "command the host moved to the background|${TEAMMATE_KIND}|block moved:b1 text|||none,sent"
    "command reported|${TEAMMATE_KIND}|block command:b1 work notice:b1 text|||none,kept"
    "command reported as failed|${TEAMMATE_KIND}|block command:b1 work failed:b1 text|||none,kept"
    "command the teammate stopped itself|${TEAMMATE_KIND}|block command:b1 stopped:b1 text|||none,kept"
    "one of two commands reported|${TEAMMATE_KIND}|block command:b1 command:b2 notice:b1 text|||none,sent"
    "a notice that reports no end|${TEAMMATE_KIND}|block command:b1 progress:b1 text|||none,sent"
    "only the host's second copy of the notice|${TEAMMATE_KIND}|block command:b1 blob:b1 text|||none,sent"
    "the notice text only inside a tool result|${TEAMMATE_KIND}|block command:b1 quoted:b1 text|||none,sent"
    "earlier block, no command|${TEAMMATE_KIND}|work block work text|||none,kept"
    "block in the stop's own message, command unreported|${TEAMMATE_KIND}|command:b1|${block}||command-unreported,kept"
    "transcript cut before its start, command inside the window|${TEAMMATE_KIND}|pad command:b1 text||2500|none,sent"
    "entries of no known shape around the command|${TEAMMATE_KIND}|block odd command:b1 odd text|||none,sent"
    "last line still being written|${TEAMMATE_KIND}|block command:b1 torn|||none,kept"
    "one-shot subagent|subagent|command:b1 text|||none,kept"
    "agent with no sidecar|none|command:b1 text|||none,kept"
    "schema-mode agent|${TEAMMATE_KIND}|command:b1 structured|||command-unreported,kept"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r -d '' name kind tokens message cap expect <<<"${row}" || true
    expect="${expect%$'\n'}"
    IFS=' ' read -r -a entries <<<"${tokens}"
    open_stop_sandbox "${name//[^a-z]/-}"
    write_agent "${AID}" "${kind}" S1 "${entries[@]}"
    OUTCOME_TRANSCRIPT_READ_CAP_BYTES="${cap}" stop_agent "${AID}" mate-one S1 "${message:-${NO_BLOCK_MESSAGE}}"
    state="$(get_stop_state)"
    [[ "${state}" == "${expect}" ]] || {
      echo "${name}: ${state}, want ${expect}"
      return 1
    }
  done
}

@test "a sent-back teammate is told its three ways on, and is not sent back again until it starts again" {
  local reason
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text
  stop_agent "${AID}" mate-one S1
  reason="$(get_send_back)"
  [[ "${reason}" == *"inish the work"*"foreground"*"needs_context"*"[COMPLETION]"* && "${reason}" != *$'\n'* ]] || {
    echo "reason: ${reason}"
    return 1
  }
  stop_agent "${AID}" mate-one S1 "" true
  [[ "$(get_stop_state)" == "no-block,kept" ]] || {
    echo "continued stop: $(get_stop_state)"
    return 1
  }
  stop_agent "${AID}" mate-one S1
  [[ "$(get_stop_state)" == "no-block,kept" ]] || {
    echo "stop with no start in between: $(get_stop_state)"
    return 1
  }
  track_agent SubagentStart "${AID}"
  stop_agent "${AID}" mate-one S1
  [[ "$(get_stop_state)" == "none,sent" ]] || {
    echo "stop after a new start: $(get_stop_state)"
    return 1
  }
}

@test "a sent-back stop writes no mark, not even for a moment" {
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text
  # any write to the mark lands in the link's target, and stays there when the mark itself is removed
  mkdir -p "${OS_MARKS}"
  ln -s "${SANDBOX}/written-mark" "${OS_MARKS}/${AID}"
  stop_agent "${AID}" mate-one S1
  [[ -n "$(get_send_back)" && ! -e "${SANDBOX}/written-mark" ]] || {
    echo "sent back: $(get_send_back) / mark written: $(cat "${SANDBOX}/written-mark")"
    return 1
  }
}

@test "one unreported command opens one stop only, and a further one opens the next" {
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 block command:b1 text
  stop_agent "${AID}" mate-one S1 "${NO_BLOCK_MESSAGE}"
  stop_agent "${AID}" mate-one S1 "${NO_BLOCK_MESSAGE}" true
  [[ "$(get_stop_state)" == "command-unreported,kept" ]] || {
    echo "continued stop: $(get_stop_state)"
    return 1
  }
  track_agent SubagentStart "${AID}"
  stop_agent "${AID}" mate-one S1 "${NO_BLOCK_MESSAGE}"
  [[ "$(get_stop_state)" == "none,kept" ]] || {
    echo "same command after a new start: $(get_stop_state)"
    return 1
  }
  track_agent SubagentStart "${AID}"
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 block command:b1 text command:b2 text
  stop_agent "${AID}" mate-one S1 "${NO_BLOCK_MESSAGE}"
  [[ "$(get_stop_state)" == "none,sent" ]] || {
    echo "further command: $(get_stop_state)"
    return 1
  }
}

@test "a sent-back stop records no outcome row, and the stop that ends its continuation records one" {
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text
  stop_agent "${AID}" mate-one S1
  [[ -n "$(get_send_back)" && "$(get_row_count)" -eq 0 ]] || {
    echo "sent-back stop: $(get_row_count) row(s)"
    return 1
  }
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text work block
  stop_agent "${AID}" mate-one S1 "" true
  [[ "$(get_stop_state)" == "none,kept" && "$(get_row_count)" -eq 1 ]] || {
    echo "continued stop: $(get_stop_state), $(get_row_count) row(s)"
    return 1
  }
}

@test "a continued stop this hook did not cause records nothing" {
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work block
  stop_agent "${AID}" mate-one S1 "" true
  [[ "$(get_stop_state)" == "none,kept" && "$(get_row_count)" -eq 0 ]] || {
    echo "$(get_stop_state), $(get_row_count) row(s)"
    return 1
  }
}

@test "neither a workflow agent nor the main session is marked or sent back" {
  local dir="${OS_PROJECT}/S1/subagents" envelope
  write_agent "${AID}" workflow S1 command:b1 text
  mkdir -p "${dir}/workflows/wf_1"
  mv -- "${dir}/agent-${AID}.jsonl" "${dir}/agent-${AID}.meta.json" "${dir}/workflows/wf_1/"
  stop_agent "${AID}" worker S1 "${NO_BLOCK_MESSAGE}"
  [[ "$(get_stop_state)" == "none,kept" && "$(get_row_count)" -eq 1 ]] || {
    echo "workflow agent: $(get_stop_state), $(get_row_count) row(s)"
    return 1
  }
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 command:b1 text
  envelope="$(get_stop_envelope "${AID}" mate-one S1 "${NO_BLOCK_MESSAGE}" | jq -c '.hook_event_name = "Stop"')"
  get_stop_envelope() { printf '%s' "${envelope}"; }
  stop_agent
  [[ "$(get_stop_state)" == "none,kept" ]] || {
    echo "main session: $(get_stop_state)"
    return 1
  }
}

@test "a stop with no readable transcript is let through with no mark" {
  local row dir="${OS_PROJECT}/S1/subagents"
  for row in missing malformed; do
    write_agent "${AID}" "${TEAMMATE_KIND}" S1 command:b1 text
    mv -- "${dir}/agent-${AID}.jsonl" "${SANDBOX}/unread.jsonl"
    [[ "${row}" == missing ]] || printf 'not json\n[1]\n"x"\n{"type": "user", "toolUseResult": 3}\n{"type": "attachment"}\n{' >"${dir}/agent-${AID}.jsonl"
    stop_agent "${AID}" mate-one S1 "${NO_BLOCK_MESSAGE}" || {
      echo "${row}: hook status $?"
      return 1
    }
    [[ "$(get_stop_state)" == "none,kept" ]] || {
      echo "${row}: $(get_stop_state)"
      return 1
    }
  done
}

@test "no send-back happens when its once-only state cannot be kept" {
  mkdir -p "${OS_DATA}/data"
  : >"${OS_MARKS}"
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text
  stop_agent "${AID}" mate-one S1
  [[ -z "$(get_send_back)" && "$(get_row_count)" -eq 1 ]] || {
    echo "sent: $(get_send_back), $(get_row_count) row(s)"
    return 1
  }
}

@test "a sent-back teammate keeps its live-child marker and what it says whichever hook of the stop runs first, and loses it at its real end" {
  local order started said shims="${BATS_TEST_TMPDIR}/shims"
  mkdir -p "${shims}"
  # recorder-between: the send-back is taken after the tracker looked for it and before its delete
  cat >"${shims}/rm" <<SHIM
#!/usr/bin/env bash
(source "${OPEN_STOP_HOOKS}/hook-utils.sh" && source "${OPEN_STOP_HOOKS}/lib/open-stop.sh" && create_send_back "${AID}" "")
exec "$(command -v rm)" "\$@"
SHIM
  chmod +x "${shims}/rm"
  for order in tracker-first recorder-first recorder-between; do
    open_stop_sandbox "${order}"
    write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text
    track_agent SubagentStart "${AID}"
    started="$(sed -n 's/^started=//p' "${OS_LIVE}/${AID}")"
    said="$(sed "s/^started=.*/started=$((started - 300))/" "${OS_LIVE}/${AID}")"
    printf '%s\n' "${said}" >"${OS_LIVE}/${AID}"
    age "${OS_LIVE}/${AID}" 5
    case "${order}" in
      tracker-first)
        track_agent SubagentStop "${AID}"
        stop_agent "${AID}" mate-one S1
        ;;
      recorder-first)
        stop_agent "${AID}" mate-one S1
        track_agent SubagentStop "${AID}"
        ;;
      recorder-between) PATH="${shims}:${PATH}" track_agent SubagentStop "${AID}" ;;
    esac
    [[ -e "${OS_MARKS}/${AID}.sent" && "$(cat "${OS_LIVE}/${AID}")" == "${said}" ]] || {
      printf '%s: wanted\n%s\ngot\n%s\n' "${order}" "${said}" "$(cat "${OS_LIVE}/${AID}")"
      return 1
    }
    [[ -n "$(find "${OS_LIVE}/${AID}" -mmin -4)" ]] || {
      echo "${order}: its time was not renewed"
      return 1
    }
    track_agent SubagentStop "${AID}" true
    [[ ! -e "${OS_LIVE}/${AID}" ]] || {
      echo "${order}: marker kept after the real end"
      return 1
    }
  done
}

@test "the send-back survives an interrupted write" {
  write_agent "${AID}" "${TEAMMATE_KIND}" S1 work text
  get_stop_envelope "${AID}" mate-one S1 >"${SANDBOX}/stop.json"
  # 6 s: the transcript parse comes before the write
  FORCED_CHANNEL=stdout FORCED_CHILD_SECS=6 run_forced_hook "${OPEN_STOP_HOOKS}/track-outcome.sh" "${SANDBOX}/stop.json" \
    HOME="${OS_HOME}" GA_DATA_ROOT="${OS_DATA}" PGHOST="/nonexistent-socket-xyzzy" CLAUDE_GATE_INFLIGHT="" \
    OUTCOME_SPOOL_DIR="${SANDBOX}/spool" CLAUDE_AGENT_REGISTRY_FILE="${SANDBOX}/no-registry.json"
  [[ "${status}" -eq 0 && "$(jq -r .decision <<<"${output}")" == block ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
  run ! grep -F 'write error' "${FORCED_DIR}/other"
}
