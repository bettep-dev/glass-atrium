#!/usr/bin/env bats
# track-outcome-spool-circuit-breaker.bats — pins T10 (outcome dead-letter spool) + T9 (recovery-loop
# circuit-breaker) in track-outcome.sh.
#
# T10: the DB dual-write formerly ran under `| python3 helper || true`, so a non-zero helper exit (DB
# unreachable / write-failed) was swallowed and the outcome was permanently, silently lost. The fix
# captures the exit code: non-zero → spool the envelope to a bounded on-disk dir; a later success →
# drain it. T9: a per-agent consecutive-fail counter records a spawn-readable suspension signal at the
# threshold and resets on any non-fail — the Failure Recovery Loop's circuit-breaker had no backing code.
#
# The DB helper is stubbed by a PATH python3 shim that exits as the test asks (setup), so a write outage
# or a refused envelope is simulated deterministically without a live Postgres. The hook is invoked
# DIRECTLY as a command (via its shebang), never interpreter-prefixed. TRACK_OUTCOME_SH lets a
# fail-at-HEAD run point the same suite at the pre-fix hook copy.

HOOK_SH="${TRACK_OUTCOME_SH:-${BATS_TEST_DIRNAME}/../track-outcome.sh}"
PG_HELPER_SRC="${BATS_TEST_DIRNAME}/../_pg_outcome_dualwrite.py"

# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "track-outcome.sh not found: ${HOOK_SH}"
  [[ -x "${PG_HELPER_SRC}" ]] || skip "_pg_outcome_dualwrite.py not executable: ${PG_HELPER_SRC}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"

  REAL_PY3="$(command -v python3)"
  SCB_TMP="$(mktemp -d -t track-scb.XXXXXX)"
  UNIQUE_AGENT="scb-$$-${RANDOM}"
  AGENT_ID="scbaid${$}x${RANDOM}"
  SESSION_ID="sess-scb-$$-${RANDOM}"

  SANDBOX_HOME="${SCB_TMP}/home"
  PROJ_SLUG="${SANDBOX_HOME//\//-}"
  TRANSCRIPT_DIR="${SANDBOX_HOME}/.claude/projects/${PROJ_SLUG}/${SESSION_ID}/subagents"
  mkdir -p "${TRANSCRIPT_DIR}" "${SANDBOX_HOME}/.claude/logs"
  TRANSCRIPT="${TRANSCRIPT_DIR}/agent-${AGENT_ID}.jsonl"
  PAYLOAD_FILE="${SCB_TMP}/payload.json"

  # Explicit sandbox state dirs (the hook's own defaults already resolve under the sandboxed HOME,
  # but pinning them keeps assertions self-documenting).
  SPOOL_DIR="${SANDBOX_HOME}/.claude/data/outcome-spool"
  CB_DIR="${SANDBOX_HOME}/.claude/data/agent-circuit-breaker"

  # PATH python3 shim — stubs ONLY the dual-write helper, passes all other python3 calls (timestamp,
  # transcript parse) through to the real interpreter. An empty envelope exits as unparseable, one
  # marked stub-exit-<code> exits with that code, any other with STUB_PG_EXIT; a written one is logged.
  SHIM_DIR="${SCB_TMP}/bin"
  WRITTEN="${SCB_TMP}/written.jsonl"
  mkdir -p "${SHIM_DIR}"
  cat >"${SHIM_DIR}/python3" <<SHIM
#!/usr/bin/env bash
for _a in "\$@"; do
  case "\${_a}" in
    *_pg_outcome_dualwrite.py)
      body="\$(cat)"
      [[ -n "\${body}" ]] || exit $(writer_exit EXIT_BAD_ENVELOPE)
      if [[ "\${body}" =~ stub-exit-([0-9]+) ]]; then exit "\${BASH_REMATCH[1]}"; fi
      if ((\${STUB_PG_EXIT:-0} == 0)); then printf '%s\n' "\${body}" >>"${WRITTEN}"; fi
      exit "\${STUB_PG_EXIT:-0}"
      ;;
  esac
done
exec "${REAL_PY3}" "\$@"
SHIM
  chmod +x "${SHIM_DIR}/python3"
}

teardown() {
  if ga_guard_path "${SCB_TMP:-}"; then rm -rf -- "${SCB_TMP:?}"; fi
}

# The writer's own value of a named exit code → a renumbered code fails here instead of drifting from the hook.
writer_exit() {
  sed -n "s/^${1} = \([0-9][0-9]*\).*/\1/p" "${PG_HELPER_SRC}"
}

# The next run_hook calls are stops of agent number $1 of the same type, with its own id and result $2.
use_agent() {
  AGENT_ID="scbaid${$}n${1}"
  TRANSCRIPT="${TRANSCRIPT_DIR}/agent-${AGENT_ID}.jsonl"
  PAYLOAD_FILE="${SCB_TMP}/payload-${1}.json"
  write_transcript "${2}"
  write_payload
}

# From here on a read of the fail counter hands its value over only two seconds after the read, and leaves
# ${SCB_TMP}/counter-read when it has read → another stop falls between the read and the write.
slow_counter_reads() {
  local real_cat
  real_cat="$(type -P cat)"
  "${real_cat}" >"${SHIM_DIR}/cat" <<SHIM
#!/usr/bin/env bash
[[ "\${*: -1}" == *.fails ]] || exec "${real_cat}" "\$@"
"${real_cat}" "\$@"
: >"${SCB_TMP}/counter-read"
sleep 2
SHIM
  chmod +x "${SHIM_DIR}/cat"
}

# Synthetic subagent transcript ending in a terminal [COMPLETION] with the given result, preceded by a
# tool_use so the turn is deliverable-producing (not conversation-only).
write_transcript() {
  local result="${1:-done}"
  "${REAL_PY3}" - "${TRANSCRIPT}" "${UNIQUE_AGENT}" "${result}" <<'PY'
import json, sys
path, agent, result = sys.argv[1], sys.argv[2], sys.argv[3]
completion = (
    "[COMPLETION]\n"
    f"result: {result}\n"
    "task_type: review\n"
    "metric_pass: false\n"
    "confidence: low\n"
    f"summary: spool/circuit-breaker outcome for {agent}\n"
    "[/COMPLETION]"
)
rows = [
    {"type": "user", "message": {"role": "user", "content": "run the review"}},
    {"type": "assistant", "message": {"role": "assistant",
        "content": [{"type": "tool_use", "name": "Read", "input": {}}]}},
    {"type": "user", "message": {"role": "user",
        "content": [{"type": "tool_result", "content": "ok"}]}},
    {"type": "assistant", "message": {"role": "assistant",
        "content": [{"type": "text", "text": completion}]}},
]
with open(path, "w", encoding="utf-8") as f:
    for r in rows:
        f.write(json.dumps(r) + "\n")
PY
}

write_payload() {
  jq -nc \
    --arg aid "${AGENT_ID}" \
    --arg sess "${SESSION_ID}" \
    --arg agent "${UNIQUE_AGENT}" \
    --arg cwd "${SANDBOX_HOME}" \
    '{
      hook_event_name: "SubagentStop",
      agent_type: $agent,
      agent_id: $aid,
      session_id: $sess,
      cwd: $cwd,
      transcript_path: "/nonexistent/parent.jsonl"
    }' >"${PAYLOAD_FILE}"
}

# Invoke the hook DIRECTLY (shebang), never `bash <hook>`. STUB_PG_EXIT + the spool/breaker knobs are
# read from the calling test's shell vars.
run_hook() {
  run env \
    HOME="${SANDBOX_HOME}" GA_DATA_ROOT="${SANDBOX_HOME}/.glass-atrium" \
    PATH="${SHIM_DIR}:${PATH}" \
    CLAUDE_GATE_INFLIGHT="" \
    T9_CORRECTION_DETECTION="false" \
    STUB_PG_EXIT="${STUB_PG_EXIT:-0}" \
    OUTCOME_SPOOL_DIR="${SPOOL_DIR}" \
    OUTCOME_SPOOL_MAX_ENTRIES="${SPOOL_MAX:-100}" \
    OUTCOME_SPOOL_MAX_AGE_DAYS="${SPOOL_MAX_AGE:-7}" \
    OUTCOME_SPOOL_DRAIN_BATCH="${SPOOL_BATCH:-25}" \
    OUTCOME_SPOOL_REFUSED_BATCH="${SPOOL_REFUSED_BATCH:-5}" \
    CIRCUIT_BREAKER_DIR="${CB_DIR}" \
    CIRCUIT_BREAKER_THRESHOLD="${CB_THRESHOLD:-3}" \
    bash -c '"$1" < "$2" 2>&1' _ "${HOOK_SH}" "${PAYLOAD_FILE}"
}

spool_count() {
  find "${SPOOL_DIR}" -type f 2>/dev/null | wc -l | tr -d ' '
}

# Entries still up for replay, the set-aside ones left out.
replayable_count() {
  find "${SPOOL_DIR}" -maxdepth 1 -type f 2>/dev/null | wc -l | tr -d ' '
}

refused_count() {
  find "${SPOOL_DIR}/refused" -type f 2>/dev/null | wc -l | tr -d ' '
}

# One spooled envelope. Args: $1 = epoch second it was spooled · $2 = its summary and name suffix.
seed_spooled() {
  mkdir -p "${SPOOL_DIR}"
  jq -nc --arg summary "${2}" '{outcome: {agent: "seeded", summary: $summary}, signals: []}' \
    >"${SPOOL_DIR}/${1}-${2}"
}

# ---------------------------------------------------------------------------
# T10 — dead-letter spool
# ---------------------------------------------------------------------------

@test "T10 AC1: a failed DB write spools the envelope and the hook still exits 0" {
  write_transcript done
  write_payload
  STUB_PG_EXIT=6
  run_hook
  [ "${status}" -eq 0 ] || { echo "hook exit ${status}: ${output}"; return 1; }

  local n; n="$(spool_count)"
  [ "${n}" = "1" ] || { echo "expected 1 spool entry, got ${n}"; find "${SPOOL_DIR}" -type f; return 1; }

  # The spooled file is the valid outcome envelope for THIS run (recoverable, not opaque bytes).
  local sf got
  sf="$(find "${SPOOL_DIR}" -type f | head -1)"
  got="$("${REAL_PY3}" -c 'import json,sys; print(json.load(open(sys.argv[1]))["outcome"]["agent"])' "${sf}" 2>/dev/null)" || {
    echo "spool file is not a valid envelope: ${sf}"; return 1;
  }
  [ "${got}" = "${UNIQUE_AGENT}" ] || { echo "spool agent '${got}' != '${UNIQUE_AGENT}'"; return 1; }
}

@test "T10 AC2: a successful write drains a non-empty spool (each entry removed on confirmed write)" {
  write_transcript done
  write_payload

  # Phase 1 — two induced failures populate the spool.
  STUB_PG_EXIT=6
  run_hook
  [ "${status}" -eq 0 ] || { echo "fail-run-1 exit ${status}: ${output}"; return 1; }
  run_hook
  [ "${status}" -eq 0 ] || { echo "fail-run-2 exit ${status}: ${output}"; return 1; }
  local n1; n1="$(spool_count)"
  [ "${n1}" = "2" ] || { echo "expected 2 spooled entries, got ${n1}"; return 1; }

  # Phase 2 — a successful write drains the spool.
  STUB_PG_EXIT=0
  run_hook
  [ "${status}" -eq 0 ] || { echo "drain-run exit ${status}: ${output}"; return 1; }
  local n2; n2="$(spool_count)"
  [ "${n2}" = "0" ] || { echo "spool not drained, ${n2} entries remain"; find "${SPOOL_DIR}" -type f; return 1; }
}

@test "T10 AC3: spool over the count bound evicts oldest-first and records the count" {
  write_transcript done
  write_payload
  mkdir -p "${SPOOL_DIR}"

  # Pre-seed 3 recent-but-ordered entries (distinct epoch prefixes within the age window).
  local now; now="$(date +%s)"
  : >"${SPOOL_DIR}/$((now - 30))-seedA"
  : >"${SPOOL_DIR}/$((now - 20))-seedB"
  : >"${SPOOL_DIR}/$((now - 10))-seedC"

  # A failed write adds a 4th (newest) entry; MAX=2 → evict the 2 oldest.
  STUB_PG_EXIT=6
  SPOOL_MAX=2
  run_hook
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  local n; n="$(spool_count)"
  [ "${n}" = "2" ] || { echo "expected 2 survivors, got ${n}"; find "${SPOOL_DIR}" -type f; return 1; }

  # Oldest-first: seedA + seedB evicted, seedC survives.
  [ ! -e "${SPOOL_DIR}/$((now - 30))-seedA" ] || { echo "oldest seedA not evicted"; return 1; }
  [ ! -e "${SPOOL_DIR}/$((now - 20))-seedB" ] || { echo "2nd-oldest seedB not evicted"; return 1; }
  [ -e "${SPOOL_DIR}/$((now - 10))-seedC" ] || { echo "seedC wrongly evicted"; return 1; }

  # The removed count is recorded (T10 AC3).
  printf '%s\n' "${output}" | grep -q 'DATA-072' || { echo "no DATA-072 eviction record"; return 1; }
}

@test "T10 AC3: entries older than the max age are pruned" {
  write_transcript done
  write_payload
  mkdir -p "${SPOOL_DIR}"

  # An ancient entry (epoch 10^9 = 2001) — far beyond any max-age window.
  : >"${SPOOL_DIR}/1000000000-ancient"

  STUB_PG_EXIT=6
  SPOOL_MAX=100
  run_hook
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [ ! -e "${SPOOL_DIR}/1000000000-ancient" ] || { echo "ancient entry not age-pruned"; return 1; }
  printf '%s\n' "${output}" | grep -q 'DATA-072' || { echo "no DATA-072 record for the aged prune"; return 1; }
}

@test "T10 AC4: an uncreatable spool dir drops the write with a named code and exits 0" {
  write_transcript done
  write_payload

  # A regular file where a parent dir must be → mkdir -p fails (ENOTDIR).
  : >"${SANDBOX_HOME}/blocker"
  SPOOL_DIR="${SANDBOX_HOME}/blocker/spool"
  STUB_PG_EXIT=6
  run_hook
  [ "${status}" -eq 0 ] || { echo "hook must exit 0 on uncreatable spool: ${status} ${output}"; return 1; }

  printf '%s\n' "${output}" | grep -q 'DATA-071' || { echo "no DATA-071 uncreatable-dir record"; return 1; }
}

@test "T12 Site C: a present-but-unwritable spool dir emits DATA-080 (distinct from DATA-071), drops the write, exits 0" {
  write_transcript done
  write_payload

  # The spool DIR exists (spool_dir_ensure's `-d` test passes → not the DATA-071 uncreatable path), but
  # is not writable, so the per-entry mktemp inside spool_write fails — the distinct write-failure branch.
  mkdir -p "${SPOOL_DIR}"
  chmod 0555 "${SPOOL_DIR}"
  STUB_PG_EXIT=6
  run_hook
  chmod 0755 "${SPOOL_DIR}" 2>/dev/null || true
  [ "${status}" -eq 0 ] || { echo "hook must exit 0 on a failed spool write: ${status} ${output}"; return 1; }

  local n; n="$(spool_count)"
  [ "${n}" = "0" ] || { echo "expected the write to be dropped (0 entries), got ${n}"; return 1; }

  printf '%s\n' "${output}" | grep -q 'DATA-080' || { echo "no DATA-080 spool-write-failure record"; return 1; }
  # It must NOT be misreported as the uncreatable-dir case.
  ! printf '%s\n' "${output}" | grep -q 'DATA-071' || { echo "wrongly emitted DATA-071 for a present dir"; return 1; }
}

@test "a spooled outcome the database refuses is set aside and the one behind it is written" {
  write_transcript done
  write_payload
  local now name code
  now="$(date +%s)"
  for name in EXIT_BAD_ENVELOPE EXIT_WRITE_FAILED; do
    code="$(writer_exit "${name}")"
    [ -n "${code}" ] || { echo "${name}: no such writer exit code"; return 1; }
    SPOOL_DIR="${SCB_TMP}/spool-${name}"
    seed_spooled "$((now - 30))" "stub-exit-${code}"
    seed_spooled "$((now - 20))" "behind-${name}"

    run_hook
    [ "${status}" -eq 0 ] || { echo "${name}: exit ${status}: ${output}"; return 1; }

    grep -q "behind-${name}" "${WRITTEN}" || { echo "${name}: the outcome behind was not written: ${output}"; return 1; }
    [ "$(replayable_count)" = "0" ] || { echo "${name}: entries left for replay"; find "${SPOOL_DIR}"; return 1; }
    grep -rq "stub-exit-${code}" "${SPOOL_DIR}/refused" || { echo "${name}: refused outcome lost"; find "${SPOOL_DIR}"; return 1; }
    [[ "${output}" == *'"DATA-082"'* ]] || { echo "${name}: no DATA-082 record: ${output}"; return 1; }
  done
}

@test "a replay that loses the database or the writer keeps every spooled outcome for the next one" {
  write_transcript done
  write_payload
  local now row name code
  now="$(date +%s)"
  local rows=(
    "unreachable:$(writer_exit EXIT_DB_UNREACHABLE)"
    "driver missing:$(writer_exit EXIT_IMPORT_ERR)"
    "writer crashed:1"
  )
  for row in "${rows[@]}"; do
    name="${row%%:*}" code="${row##*:}"
    [ -n "${code}" ] || { echo "${name}: no such writer exit code"; return 1; }
    SPOOL_DIR="${SCB_TMP}/spool-${code}"
    seed_spooled "$((now - 30))" "stub-exit-${code}"
    seed_spooled "$((now - 20))" "behind"

    run_hook
    [ "${status}" -eq 0 ] || { echo "${name}: exit ${status}: ${output}"; return 1; }

    [ "$(replayable_count)" = "2" ] || { echo "${name}: expected both kept"; find "${SPOOL_DIR}"; return 1; }
    [ "$(refused_count)" = "0" ] || { echo "${name}: wrongly set aside"; find "${SPOOL_DIR}"; return 1; }
  done
}

@test "one replay tries no more refused outcomes than its limit and leaves the rest for the next" {
  write_transcript done
  write_payload
  local now code age
  now="$(date +%s)"
  code="$(writer_exit EXIT_WRITE_FAILED)"
  for age in 30 20 10; do seed_spooled "$((now - age))" "stub-exit-${code}"; done

  SPOOL_REFUSED_BATCH=2
  run_hook
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [ "$(refused_count)" = "2" ] || { echo "expected 2 set aside"; find "${SPOOL_DIR}"; return 1; }
  [ "$(replayable_count)" = "1" ] || { echo "expected 1 left"; find "${SPOOL_DIR}"; return 1; }
}

@test "a refused outcome that cannot be set aside stays spooled and the one behind it is still written" {
  write_transcript done
  write_payload
  local now
  now="$(date +%s)"
  seed_spooled "$((now - 30))" "stub-exit-$(writer_exit EXIT_WRITE_FAILED)"
  seed_spooled "$((now - 20))" "behind"
  mkdir -p "${SPOOL_DIR}/refused"
  chmod 0555 "${SPOOL_DIR}/refused"

  run_hook
  chmod 0755 "${SPOOL_DIR}/refused"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  grep -q '"behind"' "${WRITTEN}" || { echo "the outcome behind was not written: ${output}"; return 1; }
  [ "$(replayable_count)" = "1" ] || { echo "expected the refused one kept"; find "${SPOOL_DIR}"; return 1; }
}

@test "the set-aside folder keeps the newest refusals, however long ago the outcome was spooled" {
  write_transcript done
  write_payload
  local now code
  now="$(date +%s)"
  code="$(writer_exit EXIT_WRITE_FAILED)"
  seed_spooled 1000000000 "stub-exit-${code}"
  mkdir -p "${SPOOL_DIR}/refused"
  : >"${SPOOL_DIR}/refused/$((now - 60))-earlier"

  SPOOL_MAX=1
  run_hook
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [ ! -e "${SPOOL_DIR}/refused/$((now - 60))-earlier" ] || { echo "earlier refusal not evicted"; return 1; }
  grep -rq "stub-exit-${code}" "${SPOOL_DIR}/refused" || { echo "newest refusal dropped: ${output}"; find "${SPOOL_DIR}"; return 1; }
}

@test "the set-aside folder takes no place in the spool's own count bound" {
  write_transcript done
  write_payload
  mkdir -p "${SPOOL_DIR}/refused"
  : >"${SPOOL_DIR}/refused/$(date +%s)-earlier"

  STUB_PG_EXIT="$(writer_exit EXIT_DB_UNREACHABLE)"
  SPOOL_MAX=1
  run_hook
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [ "$(replayable_count)" = "1" ] || { echo "the failed write was evicted: ${output}"; find "${SPOOL_DIR}"; return 1; }
  [ "$(refused_count)" = "1" ] || { echo "the refused outcome was evicted"; find "${SPOOL_DIR}"; return 1; }
}

@test "a replay leaves alone an outcome another hook is still spooling" {
  write_transcript done
  write_payload
  # The spool file exists and is still empty when a second stop writes its row and replays the spool.
  cat >"${SHIM_DIR}/mktemp" <<SHIM
#!/usr/bin/env bash
file="\$($(command -v mktemp) "\$@")" || exit
if [[ "\${file}" == "${SPOOL_DIR}/"* ]]; then
  STUB_PG_EXIT=0 "${HOOK_SH}" <"${PAYLOAD_FILE}" >/dev/null 2>&1
  : >"${SCB_TMP}/second-stop-ran"
fi
printf '%s\n' "\${file}"
SHIM
  chmod +x "${SHIM_DIR}/mktemp"

  STUB_PG_EXIT="$(writer_exit EXIT_DB_UNREACHABLE)"
  run_hook
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [ -e "${SCB_TMP}/second-stop-ran" ] || { echo "the second stop never ran"; return 1; }
  [ "$(refused_count)" = "0" ] || { echo "a half-spooled outcome was set aside"; find "${SPOOL_DIR}"; return 1; }
  [ "$(spool_count)" = "1" ] || { echo "expected the one spooled outcome"; find "${SPOOL_DIR}"; return 1; }
  jq -e '.outcome.agent' "${SPOOL_DIR}"/* >/dev/null || { echo "the spooled outcome is not whole"; return 1; }
}

# ---------------------------------------------------------------------------
# T9 — recovery-loop circuit-breaker
# ---------------------------------------------------------------------------

@test "T9 AC1: consecutive fails reaching the threshold write a spawn-readable suspension signal" {
  write_transcript fail
  write_payload
  CB_THRESHOLD=2

  # First fail — below threshold, no suspension yet.
  run_hook
  [ "${status}" -eq 0 ] || { echo "fail-1 exit ${status}: ${output}"; return 1; }
  local s1; s1="$(find "${CB_DIR}" -name '*.suspended' 2>/dev/null | wc -l | tr -d ' ')"
  [ "${s1}" = "0" ] || { echo "suspended before threshold"; return 1; }

  # Second fail — reaches the threshold, a suspension signal is recorded.
  run_hook
  [ "${status}" -eq 0 ] || { echo "fail-2 exit ${status}: ${output}"; return 1; }
  local sf; sf="$(find "${CB_DIR}" -name '*.suspended' 2>/dev/null | head -1)"
  { [ -n "${sf}" ] && [ -s "${sf}" ]; } || { echo "no suspension signal at threshold"; find "${CB_DIR}" -type f; return 1; }

  # The signal is a readable record naming the fail count (consumable at spawn).
  "${REAL_PY3}" -c 'import json,sys; d=json.load(open(sys.argv[1])); assert int(d["consecutive_fails"])>=2' "${sf}" || {
    echo "suspension signal missing consecutive_fails>=2"; cat "${sf}"; return 1;
  }
}

@test "T9 AC2: a non-fail outcome resets the counter and clears the suspension" {
  write_payload
  CB_THRESHOLD=2

  # Trip the breaker with two fails.
  write_transcript fail
  run_hook
  run_hook
  local sf; sf="$(find "${CB_DIR}" -name '*.suspended' 2>/dev/null | head -1)"
  [ -n "${sf}" ] || { echo "breaker did not trip during setup"; find "${CB_DIR}" -type f; return 1; }

  # A non-fail outcome clears both the counter and the suspension.
  write_transcript done
  run_hook
  [ "${status}" -eq 0 ] || { echo "reset-run exit ${status}: ${output}"; return 1; }

  local susp cnt
  susp="$(find "${CB_DIR}" -name '*.suspended' 2>/dev/null | wc -l | tr -d ' ')"
  cnt="$(find "${CB_DIR}" -name '*.fails' 2>/dev/null | wc -l | tr -d ' ')"
  [ "${susp}" = "0" ] || { echo "suspension not cleared on non-fail"; return 1; }
  [ "${cnt}" = "0" ] || { echo "fail counter not reset on non-fail"; return 1; }
}

@test "two failed stops of one agent type at the same time count as two" {
  use_agent 1 fail
  run_hook
  slow_counter_reads

  use_agent 2 fail
  run_hook 3>&- &
  use_agent 3 fail
  run_hook 3>&- &
  wait

  local counted
  counted="$(cat "${CB_DIR}/${UNIQUE_AGENT}.fails")"
  [ "${counted}" = "3" ] || { echo "counted ${counted} fails of 3"; return 1; }
}

@test "a success that lands while a failed stop is being counted leaves no count behind" {
  use_agent 1 fail
  run_hook
  slow_counter_reads

  use_agent 2 fail
  run_hook 3>&- &
  local tries=0
  while [[ ! -e "${SCB_TMP}/counter-read" ]] && ((tries < 600)); do
    sleep 0.05
    tries=$((tries + 1))
  done
  [ -e "${SCB_TMP}/counter-read" ] || { echo "the failed stop never read its counter"; return 1; }
  use_agent 3 done
  run_hook
  wait

  [ ! -e "${CB_DIR}/${UNIQUE_AGENT}.fails" ] || { echo "count after the success: $(cat "${CB_DIR}/${UNIQUE_AGENT}.fails")"; return 1; }
}

@test "a state folder that cannot be opened for the lock still counts a fail and forgets it at a success" {
  local row result expected counted
  for row in "fail:2" "done:none"; do
    result="${row%%:*}" expected="${row##*:}"
    CB_DIR="${SCB_TMP}/breaker-${result}"
    use_agent 1 fail
    run_hook

    chmod 0300 "${CB_DIR}"
    use_agent 2 "${result}"
    run_hook
    chmod 0700 "${CB_DIR}"

    [ "${status}" -eq 0 ] || { echo "${result}: exit ${status}: ${output}"; return 1; }
    counted="$(cat "${CB_DIR}/${UNIQUE_AGENT}.fails" 2>/dev/null)" || counted=none
    [ "${counted}" = "${expected}" ] || { echo "${result}: count ${counted}, expected ${expected}: ${output}"; return 1; }
    [[ "${output}" == *"streak lock not taken"*"${CB_DIR}"* ]] || { echo "${result}: no lock line: ${output}"; return 1; }
  done
}
