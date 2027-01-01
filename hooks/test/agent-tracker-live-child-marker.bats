#!/usr/bin/env bats
# agent-tracker-live-child-marker.bats — pins the C1-H/C2-H live-child marker written by
# agent-tracker.sh on SubagentStart and removed on SubagentStop.
#
# The marker is ADVISORY OBSERVABILITY ONLY — it does not enforce worktree isolation, and these
# tests assert its file-level contract, never an enforcement claim.
# Four branches: created on Start · removed on Stop · a write malfunction and a delete malfunction
# or refusal are each LOUD (named warn code on stderr: DATA-074, DATA-075) rather than silently
# absorbed, with the hook staying non-blocking (exit 0).
#
# The hook's real dual-write runs on every fire, and `|| true` only tolerates a failed write, so fire()
# points it at a socket that cannot exist; agent-tracker.bats owns the write-contract coverage.
# GA_DATA_ROOT sandboxes HOOK_DATA_DIR into BATS_TEST_TMPDIR so no live runtime path is touched.
#
# BATS GATING NOTE: @test bodies run under errexit; a mid-body bare `[[ ]]` / `(( ))` is inert on
# bash 3.2.57 but GATES on CI's bash 5.3.9 — `[ ]` and plain commands gate on BOTH (measured, bats
# 1.13.0 on both legs, so bash is the variable, not bats). Every assertion carries `|| return 1`.

HOOK_SH="${BATS_TEST_DIRNAME}/../agent-tracker.sh"
# shellcheck source-path=SCRIPTDIR source=lib/ephemeral-pg.bash
source "${BATS_TEST_DIRNAME}/lib/ephemeral-pg.bash"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "agent-tracker.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  GA_DATA="${BATS_TEST_TMPDIR}/ga"
  MARKER_DIR="${GA_DATA}/data/live-children"
  AID="bats-live-child-aid-001"
}

teardown() {
  eph_pg_stop "${EPH_DATADIR:-}"
}

# $1=payload · HOME is a sandbox: the hook looks agent types up in the registry below it
fire_payload() {
  run bash -c 'printf "%s" "$1" | HOME="$2" GA_DATA_ROOT="$3" PGHOST="/nonexistent-socket-xyzzy" bash "$4" 2>&1' \
    _ "${1}" "${BATS_TEST_TMPDIR}/home" "${GA_DATA}" "${HOOK_SH}"
}

# $1=hook_event_name $2=agent_id $3=agent_type (default: a plain spawn's) $4=session_id (default: none)
fire() {
  fire_payload "$(jq -n --arg e "${1}" --arg a "${2}" --arg t "${3:-glass-atrium-dev-shell}" --arg s "${4:-}" \
    '{hook_event_name:$e, agent_id:$a, agent_type:$t, session_id:$s}')"
}

# Two registered agent types in the sandbox registry.
write_registry() {
  mkdir -p "${BATS_TEST_TMPDIR}/home/.glass-atrium"
  printf '%s\n' '{"agents": {"glass-atrium-dev-shell": {}, "glass-atrium-qa-debugger": {}}}' \
    >"${BATS_TEST_TMPDIR}/home/.glass-atrium/agent-registry.json"
}

# $1=hook_event_name $2=agent_id — the hook's psycopg connections go through the sandbox recorder,
# which logs each target and refuses any outside the cluster's socket dir before it dials.
fire_on_sandbox() {
  local payload
  payload="$(jq -n --arg e "${1}" --arg a "${2}" --arg t "glass-atrium-dev-shell" \
    '{hook_event_name:$e, agent_id:$a, agent_type:$t}')"
  printf '%s' "${payload}" | env GA_DATA_ROOT="${GA_DATA}" PGHOST="${EPH_SOCKDIR}" PGPORT="${EPH_PORT}" \
    PYTHONPATH="${EPH_PG_RECORDER_DIR}:${EPH_USER_SITE}" bash "${HOOK_SH}" >/dev/null 2>&1
}

@test "SubagentStart creates a live-child marker named after the agent id" {
  fire "SubagentStart" "${AID}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ -f "${MARKER_DIR}/${AID}" ]] || { echo "marker absent: ${MARKER_DIR}/${AID}" >&2; return 1; }
}

@test "the marker a Start writes holds what the event says of the agent, one line a value" {
  local before wanted
  before="$(date +%s)"
  fire_payload "$(jq -n --arg a "${AID}" '{hook_event_name:"SubagentStart", agent_id:$a, agent_type:"mate\nstarted=1",
    session_id:"S1", cwd:"/work/my project", transcript_path:"/home/u/.claude-two/projects/p/S1.jsonl"}')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  wanted=$'type=mate started=1\nname=mate started=1\nsession=S1\nproject=/work/my project\ntranscript=/home/u/.claude-two/projects/p/S1.jsonl'
  [[ "$(sed '$d' "${MARKER_DIR}/${AID}")" == "${wanted}" ]] || { cat "${MARKER_DIR}/${AID}"; return 1; }
  (($(sed -n '$s/^started=//p' "${MARKER_DIR}/${AID}") >= before)) || { cat "${MARKER_DIR}/${AID}"; return 1; }
}

# The start of a teammate as the host orders it: the Agent call's type is kept, the sidecar is not there yet.
@test "a teammate's marker and lifecycle event hold the type its call asked for, and the marker its own name" {
  local row label name asked wanted id
  local rows=(
    "an alias|seat-one|glass-atrium-dev-shell|glass-atrium-dev-shell"
    "a name that is another registered type|glass-atrium-qa-debugger|glass-atrium-dev-shell|glass-atrium-dev-shell"
    "a name that is a registered type, asked for as an unlisted one|glass-atrium-qa-debugger|not-installed|unknown"
    "an alias of an unlisted type|seat-two|not-installed|seat-two"
  )
  write_registry
  for row in "${rows[@]}"; do
    IFS='|' read -r label name asked wanted <<<"${row}"
    id="a${name}-0123456789abcdef"
    jq -nc --arg n "${name}" --arg t "${asked}" --arg s "${label}" \
      '{hook_event_name:"PreToolUse", tool_name:"Agent", tool_use_id:"toolu_01", session_id:$s, tool_input:{name:$n, subagent_type:$t}}' \
      | HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${GA_DATA}/${label}" \
        python3 -I -S "${BATS_TEST_DIRNAME}/../lib/spawn_type.py" --record-call || return 1
    GA_DATA="${GA_DATA}/${label}" fire "SubagentStart" "${id}" "${name}" "${label}"
    [[ "$(head -n 2 "${GA_DATA}/${label}/data/live-children/${id}")" == "type=${wanted}"$'\n'"name=${name}" ]] || {
      echo "${label}: $(cat "${GA_DATA}/${label}/data/live-children/${id}")"
      return 1
    }
    [[ "${output//\\/}" == *"\"agent_type\":\"${wanted}\""* ]] || {
      echo "${label}: ${output}"
      return 1
    }
  done
}

@test "a teammate's stop is recorded under the type its sidecar holds" {
  local id="aseat-one-0123456789abcdef" subagents="${BATS_TEST_TMPDIR}/home/.claude/projects/p/S1/subagents"
  write_registry
  mkdir -p "${subagents}"
  printf '%s\n' '{"agentType":"seat-one","name":"seat-one","customAgentType":"glass-atrium-dev-shell"}' \
    >"${subagents}/agent-${id}.meta.json"
  CLAUDE_CONFIG_DIR="" fire "SubagentStop" "${id}" "seat-one" "S1"
  [[ "${output//\\/}" == *'"agent_type":"glass-atrium-dev-shell"'* ]] || { echo "${output}"; return 1; }
}

@test "a marker written again with nothing said of the agent keeps what it holds and gets a new time" {
  fire "SubagentStart" "${AID}"
  touch -t 202001010000 "${MARKER_DIR}/${AID}"
  GA_DATA_ROOT="${GA_DATA}" bash -c 'source "$1" && hook_set_live_child_marker "$2" && hook_set_live_child_marker bare' \
    _ "${BATS_TEST_DIRNAME}/../hook-utils.sh" "${AID}" || return 1
  grep -qx 'type=glass-atrium-dev-shell' "${MARKER_DIR}/${AID}" || { cat "${MARKER_DIR}/${AID}"; return 1; }
  [[ -n "$(find "${MARKER_DIR}/${AID}" -mmin -5)" ]] || { echo "its time was not renewed"; return 1; }
  [[ -f "${MARKER_DIR}/bare" && ! -s "${MARKER_DIR}/bare" ]] || { echo "an unknown agent has no empty marker"; return 1; }
}

@test "SubagentStop removes the marker its Start created" {
  fire "SubagentStart" "${AID}"
  [[ -f "${MARKER_DIR}/${AID}" ]] || return 1
  fire "SubagentStop" "${AID}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ ! -e "${MARKER_DIR}/${AID}" ]] || { echo "marker survived Stop" >&2; return 1; }
}

@test "what an ended agent's marker said is kept word for word, outside the live markers" {
  local said
  fire "SubagentStart" "${AID}"
  said="$(cat "${MARKER_DIR}/${AID}")"
  fire "SubagentStop" "${AID}"
  [[ -n "${said}" && "$(cat "${GA_DATA}/data/ended-children/${AID}")" == "${said}" && -z "$(ls "${MARKER_DIR}")" ]] \
    || { ls -R "${GA_DATA}/data" >&2; return 1; }
}

@test "a stop drops what was kept of agents that ended over an hour ago, and only that" {
  local kept="${GA_DATA}/data/ended-children" agent
  for agent in ended-early ended-lately; do
    fire "SubagentStart" "${agent}"
    fire "SubagentStop" "${agent}"
  done
  python3 -c 'import os, sys, time
for path, minutes in ((sys.argv[1], 65), (sys.argv[2], 55)):
    os.utime(path, (time.time() - minutes * 60,) * 2)' "${kept}/ended-early" "${kept}/ended-lately" || return 1
  fire "SubagentStart" "${AID}"
  fire "SubagentStop" "${AID}"
  [[ ! -e "${kept}/ended-early" && -e "${kept}/ended-lately" ]] || { ls -l "${kept}" >&2; return 1; }
}

@test "a main-session event (Stop) writes no marker" {
  fire "Stop" ""
  [[ "${status}" -eq 0 ]] || return 1
  [[ ! -d "${MARKER_DIR}" ]] || { echo "marker dir created for a main-session event" >&2; return 1; }
}

@test "an unwritable marker dir is LOUD (DATA-074 warn) and still non-blocking" {
  mkdir -p "${MARKER_DIR}"
  chmod 500 "${MARKER_DIR}"
  fire "SubagentStart" "${AID}"
  chmod 700 "${MARKER_DIR}"
  [[ "${status}" -eq 0 ]] || { echo "hook must stay non-blocking" >&2; return 1; }
  [[ "${output}" == *'DATA-074'* ]] || { echo "silent absorption — no DATA-074 in: ${output}" >&2; return 1; }
}

@test "a marker the Stop cannot delete survives and is LOUD (DATA-075)" {
  local row name root lockdown marker
  local rows=("unwritable marker dir|${GA_DATA}|yes" "relative data root|ga-rel|no")
  cd "${BATS_TEST_TMPDIR}" || return 1
  for row in "${rows[@]}"; do
    IFS='|' read -r name root lockdown <<<"${row}"
    GA_DATA="${root}"
    marker="${root}/data/live-children/${AID}"
    fire "SubagentStart" "${AID}"
    [[ -f "${marker}" ]] || {
      echo "${name}: Start wrote no marker" >&2
      return 1
    }
    if [[ "${lockdown}" == yes ]]; then chmod 500 "${marker%/*}"; fi
    fire "SubagentStop" "${AID}"
    chmod 700 "${marker%/*}"
    [[ "${status}" -eq 0 ]] || {
      echo "${name}: hook must stay non-blocking" >&2
      return 1
    }
    [[ "${output}" == *'DATA-075'* ]] || {
      echo "${name}: silent — no DATA-075 in: ${output}" >&2
      return 1
    }
    [[ -f "${marker}" ]] || {
      echo "${name}: the marker was deleted" >&2
      return 1
    }
  done
}

@test "the tracker's event write reaches only the sandbox cluster, never the invoking shell's database" {
  python3 -c 'import psycopg' 2>/dev/null || skip "psycopg not importable — the recorder sees psycopg connections only"
  export EPH_DATADIR="${BATS_TEST_TMPDIR}/pgdata" EPH_SOCKDIR="${BATS_TEST_TMPDIR}/sock" \
    EPH_PORT="55471" EPH_DB="glass_atrium"
  export GA_BATS_PG_RECORD="${BATS_TEST_TMPDIR}/pg-connect.log"
  EPH_USER_SITE="$(python3 -m site --user-site)"
  eph_pg_start "${EPH_DATADIR}" "${EPH_SOCKDIR}" "${EPH_PORT}" "${EPH_DB}" || return 1
  fire_on_sandbox "SubagentStart" "${AID}"
  fire_on_sandbox "SubagentStop" "${AID}"
  eph_assert_isolated 2 || return 1
}
