#!/usr/bin/env bats
# machine-state.bats — scripts/machine-state.sh: the state with its reason, every reading and the live agents,
# as text and as JSON, and the log that ends by itself. The command runs in a linked tree whose readings come
# from files (hooks/test/lib/machine-stand-in.bash); the agents' markers are written by hooks/agent-tracker.sh.
# Mid-body `[[ ]]` is inert on bash 3.2 and gates on bash 5 → every assertion carries its own `return 1`.

# shellcheck source-path=SCRIPTDIR source=../../hooks/test/lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/../../hooks/test/lib/machine-stand-in.bash"

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  export HOME="${BATS_TEST_TMPDIR}/home"
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/ga"
  export ATRIUM_CONFIG_TOML="${BATS_TEST_TMPDIR}/config.toml"
  export CLAUDE_CONFIG_DIR="${HOME}/.claude"
  unset CLAUDE_PROJECT_DIR
  MARKERS="${GA_DATA_ROOT}/data/live-children"
  mkdir -p "${HOME}/.glass-atrium" "${CLAUDE_CONFIG_DIR}"
  printf '%s' '{"agents": {"builder-a": {"rules": {"scope": "scoped/scope-dev.md"}}, "reviewer-b": {"rules": {"scope": "scoped/scope-qa.md"}}}}' \
    >"${HOME}/.glass-atrium/agent-registry.json"
  stand_in_macos "$(($(date +%s) - 864000))"
  stand_in_tree
  STATE_SH="${STAND_IN_TREE}/scripts/machine-state.sh"
}

# <agent id> <type field> <session> <config dir> — the agent starts, as the tracker sees it
start_agent() {
  jq -nc --arg a "$1" --arg t "$2" --arg s "$3" --arg d "$4" \
    '{hook_event_name: "SubagentStart", agent_id: $a, agent_type: $t, session_id: $s, cwd: "/work/shop", transcript_path: "\($d)/projects/p/\($s).jsonl"}' \
    | PGHOST="/nonexistent-socket-xyzzy" bash "${STAND_IN_TREE}/hooks/agent-tracker.sh" >/dev/null 2>&1
}

# <agent id> <session> <config dir> <registered type, or null> <own name> — the sidecar the host writes for it
write_sidecar() {
  mkdir -p "$3/projects/p/$2/subagents"
  jq -nc --argjson c "$4" --arg n "$5" '{agentType: $n, customAgentType: $c}' >"$3/projects/p/$2/subagents/agent-$1.meta.json"
}

# <jq filter> <wanted> — what --json answers now
answers() {
  local got
  got="$(bash "${STATE_SH}" --json | jq -c "$1")" || return 1
  [[ "${got}" == "$2" ]] || {
    printf '%s: wanted %s, got %s\n' "$1" "$2" "${got}"
    return 1
  }
}

@test "the text names the state with its reason, every reading and the live agents" {
  local part
  start_agent a1 builder-a S1 "${CLAUDE_CONFIG_DIR}"
  run bash "${STATE_SH}"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  for part in "free: processor 40 % in use" "memory     72 % in use" "41 % fixed and compressed, 89 % not unused" "pressure   1" \
    "swap-outs  17268190" "heat       0" "398 GB" "load       9.57 on 10 cores" "1 live, 1 of them builders" "builder-a · /work/shop · session S1"; do
    [[ "${output}" == *"${part}"* ]] || {
      printf 'no [%s] in:\n%s\n' "${part}" "${output}"
      return 1
    }
  done
}

@test "the script-readable form holds the state, the reason, each reading, the settings in use and a failed reading as failed" {
  rm "${STAND_IN}/heat"
  printf '[load_limit]\nmemory_full_percent = 72\n' >"${ATRIUM_CONFIG_TOML}"
  answers '[.state, .reason]' '["over-limit","memory in use 72 %, full from 72 %; not read: heat"]' || return 1
  answers '[.readings | .cpu, .cpu_seconds, .memory, .heat, .load, .disk_free_mb]' '[40,1,72,"failed",9.57,408156]' || return 1
  answers '[.settings | .memory_full, .cpu_full, .signs]' '[72,90,"pressure,swap,heat"]'
}

@test "two sessions of two profiles, one below a folder named projects, get the same answer from the same readings and see each other's agents" {
  local other="${HOME}/projects/claude-two" mine theirs
  start_agent a1 builder-a S1 "${CLAUDE_CONFIG_DIR}"
  start_agent b1 reviewer-b S2 "${other}"
  start_agent b2 builder-a S2 "${other}"
  mine="$(CLAUDE_CODE_SESSION_ID=S1 bash "${STATE_SH}" --json)" || return 1
  theirs="$(CLAUDE_CODE_SESSION_ID=S2 CLAUDE_CONFIG_DIR="${other}" bash "${STATE_SH}" --json)" || return 1
  local shared='{state, reason, settings, readings: (.readings | del(.time)), agents: [.agents.list[] | del(.is_here)]}'
  [[ "$(jq -S "${shared}" <<<"${mine}")" == "$(jq -S "${shared}" <<<"${theirs}")" ]] || {
    diff <(jq -S . <<<"${mine}") <(jq -S . <<<"${theirs}")
    return 1
  }
  [[ "$(jq -c '.agents | [.live, .builders, .here, .elsewhere]' <<<"${mine}")" == "[3,2,1,2]" ]] || {
    jq .agents <<<"${mine}"
    return 1
  }
  [[ "$(jq -c '.agents | [.live, .builders, .here, .elsewhere]' <<<"${theirs}")" == "[3,2,2,1]" ]] || {
    jq .agents <<<"${theirs}"
    return 1
  }
}

@test "an agent whose type is not known counts as a builder until its type is found" {
  local seen='.agents | [.builders, .list[0].type]'
  start_agent m1 store-mate S1 "${HOME}/.claude-two"
  answers "${seen}" '[1,null]' || return 1
  write_sidecar m1 S1 "${HOME}/.claude-two" '"reviewer-b"' store-mate
  answers "${seen}" '[0,"reviewer-b"]' || return 1
  write_sidecar m1 S1 "${HOME}/.claude-two" '"builder-a"' store-mate
  answers "${seen}" '[1,"builder-a"]' || return 1
  write_sidecar m1 S1 "${HOME}/.claude-two" null Explore
  answers "${seen}" '[0,null]' || return 1
  write_sidecar m1 S1 "${HOME}/.claude-two" null general-purpose
  answers "${seen}" '[1,null]'
}

@test "a teammate is listed under its registered type and its own name" {
  write_sidecar m1 S1 "${HOME}/.claude-two" '"reviewer-b"' store-mate
  start_agent m1 store-mate S1 "${HOME}/.claude-two"
  answers '.agents.list[0] | [.type, .name]' '["reviewer-b","store-mate"]'
}

@test "an empty marker counts as a builder of no known session, and one from before the last boot not at all" {
  mkdir -p "${MARKERS}"
  : >"${MARKERS}/bare"
  answers '.agents | [.live, .builders, .unknown, .list[0].session]' '[1,1,1,null]' || return 1
  stand_in_macos "$(($(date +%s) + 60))"
  answers '.agents | [.live, .builders]' '[0,0]'
}

@test "the log writes one record a step, holds no command text and ends by itself after its day" {
  local shims="${BATS_TEST_TMPDIR}/shims" clock="${BATS_TEST_TMPDIR}/clock" log="${GA_DATA_ROOT}/logs/machine-state.log" lines
  start_agent a1 builder-a S1 "${CLAUDE_CONFIG_DIR}"
  stand_in_iostat 10 90 90 90 90 90 90 90 90 90 100
  mkdir -p "${shims}" "${GA_DATA_ROOT}/logs"
  printf 'an earlier day\n' >"${log}"
  touch -t 202001010000 "${log}"
  # A clock that moves on 20 minutes at every reading and fails after two days, so a log without an end fails too.
  cat >"${shims}/date" <<SHIM
#!/usr/bin/env bash
[[ "\$*" == +%s ]] || exec "$(command -v date)" "\$@"
now=\$((\$(cat "${clock}" 2>/dev/null || printf 1800000000) + 1200))
((now < 1800172800)) || exit 1
printf '%s\n' "\${now}" | tee "${clock}"
SHIM
  chmod +x "${shims}/date"
  PATH="${shims}:${PATH}" run bash "${STATE_SH}" --log
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(cat "${log}.1")" == "an earlier day" ]] || {
    echo "the log before it is gone"
    return 1
  }
  lines="$(wc -l <"${log}")"
  ((lines > 1)) || {
    cat "${log}"
    return 1
  }
  # The whole record is these words, each a number but for the state, so no other text has a place in it.
  awk -v keys="time cpu cpu_seconds cpu_1 cpu_30 cores load boot memory memory_fixed memory_touched pressure swapouts heat disk_free_mb state agents" '
    { count = split(keys, key, " "); wrong = NF != count
      for (i = 1; i <= count; i++) if ($i !~ "^" key[i] "=" (key[i] == "state" ? "cpu-full" : "[0-9.]+") "$") wrong = 1
      if (wrong || $0 !~ / cpu=91 cpu_seconds=10 cpu_1=100 cpu_30=91 / || $0 !~ / agents=1$/) bad = bad "\n" $0
      now = substr($1, 6); if (NR == 1) first = now }
    END { if (bad != "" || now - first >= 86400) { print "lines:" bad, first, now; exit 1 } }' "${log}"
}

@test "the log does not start beside a run that is writing it, before the first record of that run too" {
  local shims="${BATS_TEST_TMPDIR}/shims" log="${GA_DATA_ROOT}/logs/machine-state.log" row
  mkdir -p "${shims}"
  # A clock that fails ends a run before its first record, and a run that should not have started at once.
  printf '#!/bin/sh\nexit 1\n' >"${shims}/date"
  chmod +x "${shims}/date"
  PATH="${shims}:${PATH}" run bash "${STATE_SH}" --log
  for row in "no record yet:" "one record:time=1800000000 state=free"; do
    [[ -z "${row#*:}" ]] || printf '%s\n' "${row#*:}" >"${log}"
    PATH="${shims}:${PATH}" run bash "${STATE_SH}" --log
    [[ "${status}" -eq 3 && "${output}" == *"${log}"* ]] || {
      echo "${row%%:*}: ${status}: ${output}"
      return 1
    }
    [[ "$(cat "${log}")" == "${row#*:}" && ! -e "${log}.1" ]] || {
      echo "${row%%:*}: the running log was touched"
      return 1
    }
  done
}

@test "an option it does not know is a usage error" {
  run bash "${STATE_SH}" --watch
  [[ "${status}" -eq 2 && "${output}" == *"Usage:"* ]] || {
    echo "${status}: ${output}"
    return 1
  }
}
