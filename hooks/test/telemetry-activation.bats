#!/usr/bin/env bats
# telemetry-activation.bats — proves the DETACHED fire-and-forget POST in
# telemetry-activation.sh:
#   1. NON-BLOCKING — a slow/hanging curl shim does NOT delay the hook's exit. The
#      detached worker's fds are severed from the hook's inherited stdout/stderr, so
#      the harness reading the hook's stdout sees EOF the instant the hook exits and
#      never waits on curl (nor its --max-time window). Proven timing-robustly by the
#      worker-completion marker being ABSENT when the hook returns, plus a wall-time
#      bound.
#   2. BOTH SOURCE RECORDS — PreToolUse(Agent) (source=orchestrator) and SubagentStart
#      (source=subagent) each still emit a distinct POST; they are NOT deduped/collapsed.
#   3. DIAGNOSTIC PRESERVED — the http_code outcome (formerly a stderr line, gone once
#      detached) lands in the log sink: 201 -> ok, real failure code preserved, empty ->
#      monitor unreachable.
#
# Isolation: curl is PATH-shimmed (real loopback POST fully mocked — no live monitor);
# ATRIUM_MONITOR_PORT short-circuits the port resolver; TELEMETRY_ACTIVATION_LOG_DIR
# redirects the log sink into a per-test tmp dir (production ~/.glass-atrium/logs untouched).
# jq / base64 / date stay real.

# BATS_TEST_DIRNAME is assigned by the bats runtime (SC2154 false positive).
# shellcheck disable=SC2154
HOOK_SH="${BATS_TEST_DIRNAME}/../telemetry-activation.sh"

# Stdin fixtures — one Task-tool orchestrator spawn, one subagent start.
PRE_JSON='{"hook_event_name":"PreToolUse","tool_name":"Agent","tool_input":{"subagent_type":"glass-atrium-dev-shell","prompt":"CID: 2026-07-11T0145_x_ab12 go"}}'
SUB_JSON='{"hook_event_name":"SubagentStart","agent_type":"glass-atrium-dev-shell","agent_id":"deadbeefhash"}'

# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  TEST_TMP="$(mktemp -d "${TMPDIR:-/tmp}/telem-bats.XXXXXX")"
  SHIM_DIR="${TEST_TMP}/bin"
  LOG_DIR="${TEST_TMP}/logs"
  LOG_FILE="${LOG_DIR}/telemetry-activation.log"
  PAYLOAD_LOG="${TEST_TMP}/curl-payloads.txt"
  mkdir -p "${SHIM_DIR}"
  # The registry the hook reads and the type records it writes are the sandbox's.
  export HOME="${TEST_TMP}/home" GA_DATA_ROOT="${TEST_TMP}/ga"
  unset CLAUDE_CONFIG_DIR
  mkdir -p "${HOME}/.glass-atrium"
  printf '%s\n' '{"agents": {"glass-atrium-dev-shell": {}}}' >"${HOME}/.glass-atrium/agent-registry.json"

  # curl shim: record the -d payload, optionally stall / mark done, then emit the
  # http_code the worker captures via -w. CURL_SHIM_HTTP_CODE uses ${VAR-default} so an
  # explicit empty value models an unreachable monitor while unset defaults to 201.
  cat >"${SHIM_DIR}/curl" <<'SHIM'
#!/usr/bin/env bash
payload=""
prev=""
for a in "$@"; do
  [ "${prev}" = "-d" ] && payload="${a}"
  prev="${a}"
done
[ -n "${CURL_PAYLOAD_LOG:-}" ] && printf '%s\n' "${payload}" >>"${CURL_PAYLOAD_LOG}"
[ -n "${CURL_SHIM_SLEEP:-}" ] && sleep "${CURL_SHIM_SLEEP}"
[ -n "${CURL_SHIM_DONE_MARKER:-}" ] && : >"${CURL_SHIM_DONE_MARKER}"
printf '%s' "${CURL_SHIM_HTTP_CODE-201}"
SHIM
  chmod +x "${SHIM_DIR}/curl"
}

teardown() {
  if ga_guard_path "${TEST_TMP:-}"; then rm -rf -- "${TEST_TMP:?}"; fi
}

# Fire the hook once with stdin JSON $1; any extra NAME=VALUE args become env for the
# hook process (per-test shim controls). Sets $status / $output via bats `run`.
_fire() {
  local stdin_json="${1}"
  shift
  run env "PATH=${SHIM_DIR}:${PATH}" \
    ATRIUM_MONITOR_PORT="19999" \
    "TELEMETRY_ACTIVATION_LOG_DIR=${LOG_DIR}" \
    "CURL_PAYLOAD_LOG=${PAYLOAD_LOG}" \
    "$@" \
    bash -c 'printf "%s" "$1" | bash "$2"' _ "${stdin_json}" "${HOOK_SH}"
}

# Poll until file $1 has >= $2 lines (async detached workers), up to $3 seconds.
_wait_lines() {
  local file="${1}" want="${2}" limit="${3:-5}" i=0 max n
  max=$((limit * 10))
  while [ "${i}" -lt "${max}" ]; do
    if [ -f "${file}" ]; then
      n="$(wc -l <"${file}" 2>/dev/null | tr -d ' ')"
      [ -n "${n}" ] && [ "${n}" -ge "${want}" ] && return 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}

# Poll until file $1 matches ERE pattern $2, up to $3 seconds.
_wait_grep() {
  local file="${1}" pat="${2}" limit="${3:-5}" i=0 max
  max=$((limit * 10))
  while [ "${i}" -lt "${max}" ]; do
    { [ -f "${file}" ] && grep -qE "${pat}" "${file}" 2>/dev/null; } && return 0
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}

@test "detached POST does not block the hook exit (slow curl shim)" {
  local done_marker="${TEST_TMP}/curl-done"
  local t0 t1 elapsed
  t0="$(date +%s)"
  # Shim stalls 3s before completing; a synchronous POST could not let the hook return
  # until the shim finished (done_marker would already exist).
  _fire "${PRE_JSON}" CURL_SHIM_SLEEP=3 "CURL_SHIM_DONE_MARKER=${done_marker}"
  t1="$(date +%s)"
  elapsed=$((t1 - t0))

  [ "${status}" -eq 0 ] || return 1
  # Timing-robust core proof: the worker is still stalling, so its completion marker
  # cannot exist yet — the hook returned WITHOUT waiting on curl.
  [ ! -f "${done_marker}" ] || return 1
  # Wall-time bound (shim sleeps 3s): a detached hook returns in well under 2s.
  [ "${elapsed}" -lt 2 ] || return 1
}

@test "both source records are emitted (orchestrator + subagent, not collapsed)" {
  # Fast shim (immediate 201). Each fire's detached worker appends its payload.
  _fire "${PRE_JSON}"
  [ "${status}" -eq 0 ] || return 1
  _fire "${SUB_JSON}"
  [ "${status}" -eq 0 ] || return 1

  # Wait for BOTH async POSTs to record their payload.
  _wait_lines "${PAYLOAD_LOG}" 2 5 || return 1

  grep -q '"source":"orchestrator"' "${PAYLOAD_LOG}" || return 1
  grep -q '"source":"subagent"' "${PAYLOAD_LOG}" || return 1
  # Two distinct selected records — neither deduped nor merged.
  [ "$(grep -c '"selected":true' "${PAYLOAD_LOG}")" -eq 2 ] || return 1
}

# The Agent call that starts teammate seat-one, and that teammate's start.
CALL_JSON='{"hook_event_name":"PreToolUse","tool_name":"Agent","tool_use_id":"toolu_01","session_id":"sess-1","tool_input":{"name":"seat-one","subagent_type":"glass-atrium-dev-shell","prompt":"go"}}'
MATE_JSON='{"hook_event_name":"SubagentStart","agent_type":"seat-one","agent_id":"aseat-one-0123456789abcdef","session_id":"sess-1"}'

@test "a teammate's start is posted under its registered type, under no other type while that is unknown, and names the teammate" {
  local row label name asked wanted posted sent=0
  local rows=(
    "an alias|seat-one|glass-atrium-dev-shell|glass-atrium-dev-shell"
    "an alias of an unlisted type|seat-two|general-purpose|seat-two"
    "a name that is a registered type, asked for as an unlisted one|glass-atrium-dev-shell|general-purpose|unknown"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label name asked wanted <<<"${row}"
    _fire "$(jq -c --arg n "${name}" --arg t "${asked}" '.tool_input += {name: $n, subagent_type: $t}' <<<"${CALL_JSON}")"
    _fire "$(jq -c --arg n "${name}" '.agent_type = $n | .agent_id = "a\($n)-0123456789abcdef"' <<<"${MATE_JSON}")"
    sent=$((sent + 2))
    _wait_lines "${PAYLOAD_LOG}" "${sent}" 5 || {
      echo "${label}: not posted: ${output}" >&2
      return 1
    }
    posted="$(jq -r --arg n "${name}" 'select(.metadata.name == $n) | .agent_name' "${PAYLOAD_LOG}")"
    [ "${posted}" = "${wanted}" ] || {
      echo "${label}: posted ${posted}" >&2
      return 1
    }
  done
}

@test "the type of an Agent call is kept where jq and curl are missing" {
  local bare="${TEST_TMP}/bare" tool path answer
  mkdir -p "${bare}"
  for tool in bash cat python3 dirname sed grep tr head date mkdir awk uname readlink id; do
    path="$(command -v "${tool}")" && ln -s "${path}" "${bare}/${tool}"
  done
  run env PATH="${bare}" ATRIUM_MONITOR_PORT=19999 bash "${HOOK_SH}" <<<"${CALL_JSON}"
  [ "${status}" -eq 0 ] || return 1
  [[ "${output}" == *"jq not found"* ]] || {
    echo "jq was found: ${output}" >&2
    return 1
  }
  answer="$(python3 -I -S "${BATS_TEST_DIRNAME}/../lib/spawn_type.py" --bind --envelope <<<"${MATE_JSON}")"
  [[ "${answer}" == $'registered\nglass-atrium-dev-shell\n'* ]] || {
    echo "the start was answered: ${answer}" >&2
    return 1
  }
}

@test "http_code 201 diagnostic lands in the log sink" {
  _fire "${PRE_JSON}"
  [ "${status}" -eq 0 ] || return 1
  _wait_grep "${LOG_FILE}" 'ok event=PreToolUse source=orchestrator' 5 || return 1
}

@test "actual failure http_code is preserved in the log sink" {
  _fire "${PRE_JSON}" CURL_SHIM_HTTP_CODE=500
  [ "${status}" -eq 0 ] || return 1
  _wait_grep "${LOG_FILE}" 'post failed http=500' 5 || return 1
}

@test "monitor-unreachable (empty http_code) is recorded in the log sink" {
  _fire "${PRE_JSON}" CURL_SHIM_HTTP_CODE=
  [ "${status}" -eq 0 ] || return 1
  _wait_grep "${LOG_FILE}" 'monitor unreachable' 5 || return 1
}

@test "a log past 1 MiB starts anew with the next line, one at 1 MiB goes on" {
  local row label held kept size
  local rows=("past the bound|1048577|no" "at the bound|1048576|yes")
  mkdir -p "${LOG_DIR}"
  for row in "${rows[@]}"; do
    IFS='|' read -r label held kept <<<"${row}"
    head -c "${held}" /dev/zero | tr '\0' '\n' >"${LOG_FILE}"
    _fire "${PRE_JSON}"
    _wait_grep "${LOG_FILE}" 'ok event=PreToolUse' 5 || {
      echo "${label}: no line: ${output}" >&2
      return 1
    }
    size="$(wc -c <"${LOG_FILE}")"
    [ "$([ "${size}" -gt "${held}" ] && echo yes || echo no)" = "${kept}" ] || {
      echo "${label}: ${held} bytes became ${size}" >&2
      return 1
    }
  done
}

# Seam-flip AC: with TELEMETRY_ACTIVATION_LOG_DIR unset, the sink defaults to the seam root
# ${GA_DATA_ROOT:-$HOME/.glass-atrium}/logs. At HEAD this defaulted to ~/.claude/logs, so the
# diagnostic never reaches the .glass-atrium sink → this row FAILS pre-flip, PASSES post-flip.
# -u GA_DATA_ROOT forces HOME-anchoring so a leaked GA_DATA_ROOT cannot mask the default.
@test "default log sink resolves under seam root ~/.glass-atrium/logs (no TELEMETRY_ACTIVATION_LOG_DIR)" {
  local home="${TEST_TMP}/seam-home"
  mkdir -p "${home}"
  local expected="${home}/.glass-atrium/logs/telemetry-activation.log"
  run env -u GA_DATA_ROOT -u TELEMETRY_ACTIVATION_LOG_DIR \
    "PATH=${SHIM_DIR}:${PATH}" \
    HOME="${home}" \
    ATRIUM_MONITOR_PORT="19999" \
    "CURL_PAYLOAD_LOG=${PAYLOAD_LOG}" \
    bash -c 'printf "%s" "$1" | bash "$2"' _ "${PRE_JSON}" "${HOOK_SH}"
  [ "${status}" -eq 0 ] || return 1
  _wait_grep "${expected}" 'ok event=PreToolUse source=orchestrator' 5 || {
    echo "expected diagnostic at seam-default sink ${expected}" >&2
    return 1
  }
}
