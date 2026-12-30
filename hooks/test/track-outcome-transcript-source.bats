#!/usr/bin/env bats
# track-outcome-transcript-source.bats — T3 regression/smoke test for the transcript-source
# [COMPLETION] parse (track-outcome.sh).
#
# Root cause pinned: recent Claude Code (2.1.199+) dropped `last_assistant_message` from the
# SubagentStop payload. track-outcome.sh previously sourced the [COMPLETION] block ONLY from
# that field, so every completion fell through to parse_tier=3 → conversation-only skip → 0
# core.outcomes rows. The fix sources the block + the tool_use count from the subagent's OWN
# transcript (agent-<id>.jsonl) via _resolve_subagent_transcript().
#
# This suite drives the REAL hook with a synthetic SubagentStop whose payload LACKS
# last_assistant_message but whose subagent transcript ends with a real [COMPLETION] block,
# and asserts EXACTLY ONE core.outcomes row is written — proving the transcript-source path and
# catching future payload-contract drift.
#
# Isolation: HOME is sandboxed so the transcript resolution (~/.claude/projects/...) and the
# diag log are redirected into the test temp dir. The PG helper is resolved by the hook as a
# SIBLING of the script (setup skips when absent). psycopg lives in the
# user site-packages (HOME-dependent), so PYTHONPATH is pinned to the real install and passed
# into the sandboxed hook env, behind the sandbox recorder. Every connection — the hook's and this
# file's own — reaches only a throwaway socket-only cluster carrying the real migration chain
# (lib/ephemeral-pg.bash); the live database is never contacted. A UNIQUE per-run agent name
# scopes the count assertion + the teardown DELETE.
#
# The turn table needs no database: lib/open-stop.bash points the hook at a socket that cannot exist,
# and each row is read back from the hook's spool.

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
# _pg_seal.get_connection: the bounded connect retry this file's row reads and writes share
SEAL_DIR="${BATS_TEST_DIRNAME}/../../autoagent/test"
HOOK_SH="${HOOKS_DIR}/track-outcome.sh"
PG_HELPER_SRC="${HOOKS_DIR}/_pg_outcome_dualwrite.py"

# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=lib/ephemeral-pg.bash
source "${BATS_TEST_DIRNAME}/lib/ephemeral-pg.bash"
# shellcheck source-path=SCRIPTDIR source=lib/open-stop.bash
source "${BATS_TEST_DIRNAME}/lib/open-stop.bash"

# One cluster per file; PGHOST/PGPORT route every host-less "dbname=glass_atrium" connection to it.
setup_file() {
  local bin
  for bin in initdb pg_ctl createdb psql; do
    if ! command -v "${bin}" >/dev/null 2>&1; then
      export EPH_SKIP="missing required tool: ${bin} (PostgreSQL client/server)"
      return 0
    fi
  done
  export EPH_DB="glass_atrium" EPH_DATADIR="${BATS_FILE_TMPDIR}/pgdata" \
    EPH_SOCKDIR="${BATS_FILE_TMPDIR}/sock" EPH_PORT="55465"
  # eph_pg_start's hand DDL lands on the bootstrap DB; the hook's DB gets the real migrations.
  eph_pg_start "${EPH_DATADIR}" "${EPH_SOCKDIR}" "${EPH_PORT}" "eph_boot" || return 1
  eph_pg_create_migrated_db "${EPH_SOCKDIR}" "${EPH_PORT}" "${EPH_DB}" || return 1
  export PGHOST="${EPH_SOCKDIR}" PGPORT="${EPH_PORT}"
}

teardown_file() {
  if [[ -n "${EPH_SKIP:-}" ]]; then
    return 0
  fi
  eph_pg_stop "${EPH_DATADIR}"
}

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "track-outcome.sh not found: ${HOOK_SH}"
  [[ -f "${PG_HELPER_SRC}" ]] || skip "_pg_outcome_dualwrite.py not found: ${PG_HELPER_SRC}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
}

# The database, the sandbox and the names of the test that reads its row back from core.outcomes
set_pg_sandbox() {
  # psycopg site-packages dir (HOME-dependent user install) — pin it for the sandboxed hook.
  PSYCOPG_PP="$(python3 -c 'import psycopg,os;print(os.path.dirname(os.path.dirname(psycopg.__file__)))' 2>/dev/null || true)"
  [[ -n "${PSYCOPG_PP}" ]] || skip "psycopg module not importable"
  if [[ -n "${EPH_SKIP:-}" ]]; then
    skip "${EPH_SKIP}"
  fi
  export GA_BATS_PG_RECORD="${BATS_TEST_TMPDIR:?}/pg-connect.log"

  TS_TMP="$(mktemp -d)"
  # Unique per-run agent + agent_id — scopes both the row-count assertion and the DELETE.
  UNIQUE_AGENT="smoke-ts-$$-${RANDOM}"
  AGENT_ID="tsagent${$}x${RANDOM}"
  SESSION_ID="sess-ts-$$-${RANDOM}"

  SANDBOX_HOME="${TS_TMP}/home"
  # Subagent transcript at the exact path _resolve_subagent_transcript() globs.
  # Project-dir slug derived from the runtime HOME (the resolver globs projects/*/,
  # so any slug works) — a hardcoded literal would be PII in the tracked tree (pii-scan gate).
  PROJ_SLUG="${HOME//\//-}"
  TRANSCRIPT_DIR="${SANDBOX_HOME}/.claude/projects/${PROJ_SLUG}/${SESSION_ID}/subagents"
  mkdir -p "${TRANSCRIPT_DIR}" "${SANDBOX_HOME}/.glass-atrium/logs"
  TRANSCRIPT="${TRANSCRIPT_DIR}/agent-${AGENT_ID}.jsonl"

  PAYLOAD_FILE="${TS_TMP}/payload.json"
}

teardown() {
  # Delete the test row(s) + any FK signals for the unique agent, then drop the temp dir.
  if [[ -n "${UNIQUE_AGENT:-}" && -n "${PSYCOPG_PP:-}" ]]; then
    TS_AGENT="${UNIQUE_AGENT}" PYTHONPATH="${PSYCOPG_PP}:${SEAL_DIR}" python3 - <<'PY' >/dev/null 2>&1 || true
import os
from _pg_seal import get_connection
agent = os.environ.get("TS_AGENT", "")
if agent:
    with get_connection("glass_atrium") as conn:
        with conn.cursor() as cur:
            cur.execute(
                "DELETE FROM core.correction_signals WHERE outcome_id IN "
                "(SELECT id FROM core.outcomes WHERE agent=%s)", (agent,))
            cur.execute("DELETE FROM core.outcomes WHERE agent=%s", (agent,))
        conn.commit()
PY
  fi
  # `if` (not `[[ ]] && cmd`) so a false guard returns 0 — otherwise a setup-skip
  # (TS_TMP unset) makes this final statement teardown's non-zero exit → bats turns
  # the clean skip into `not ok`.
  if ga_guard_path "${TS_TMP:-}"; then rm -rf -- "${TS_TMP:?}"; fi
}

# Write the synthetic subagent transcript: delegation(user) → assistant text → assistant
# tool_use → user tool_result → terminal assistant text carrying a REAL [COMPLETION] block.
write_transcript() {
  python3 - "${TRANSCRIPT}" "${UNIQUE_AGENT}" <<'PY'
import json, sys
path, agent = sys.argv[1], sys.argv[2]
completion = (
    "[COMPLETION]\n"
    "result: done\n"
    "task_type: bug-fix\n"
    "metric_pass: true\n"
    "confidence: high\n"
    f"summary: transcript-source smoke for {agent}\n"
    "lesson: source [COMPLETION] from the subagent transcript, not last_assistant_message\n"
    "files: /tmp/x/y.sh\n"
    "[/COMPLETION]"
)
rows = [
    {"type": "user", "message": {"role": "user", "content": "do the outcome fix"}},
    {"type": "assistant", "message": {"role": "assistant",
        "content": [{"type": "text", "text": "Working on it."}]}},
    {"type": "assistant", "message": {"role": "assistant",
        "content": [{"type": "tool_use", "name": "Edit", "input": {"file_path": "/tmp/x/y.sh"}}]}},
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

# SubagentStop payload WITHOUT last_assistant_message and WITHOUT inline messages — the exact
# CC 2.1.199+ shape that regressed. transcript_path points at a (nonexistent) PARENT.
write_payload() {
  # cwd derived from the runtime HOME — a hardcoded path literal would be PII
  # in the tracked tree (pii-scan gate). The value only shapes the project-dir
  # slug the hook derives; any real absolute path is behavior-identical.
  jq -nc \
    --arg aid "${AGENT_ID}" \
    --arg sess "${SESSION_ID}" \
    --arg agent "${UNIQUE_AGENT}" \
    --arg cwd "${HOME}" \
    '{
      hook_event_name: "SubagentStop",
      agent_type: $agent,
      agent_id: $aid,
      session_id: $sess,
      cwd: $cwd,
      transcript_path: "/nonexistent/parent.jsonl"
    }' >"${PAYLOAD_FILE}"
}

# core.outcomes row count for the unique agent.
count_rows() {
  TS_AGENT="${UNIQUE_AGENT}" PYTHONPATH="${PSYCOPG_PP}:${SEAL_DIR}" python3 - <<'PY'
import os
from _pg_seal import get_connection
agent = os.environ["TS_AGENT"]
with get_connection("glass_atrium") as conn:
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM core.outcomes WHERE agent=%s", (agent,))
        print(cur.fetchone()[0])
PY
}

# Fetch a single scalar column for the (single) row of the unique agent.
fetch_col() {
  TS_AGENT="${UNIQUE_AGENT}" TS_COL="${1}" PYTHONPATH="${PSYCOPG_PP}:${SEAL_DIR}" python3 - <<'PY'
import os
from _pg_seal import get_connection
agent, col = os.environ["TS_AGENT"], os.environ["TS_COL"]
allowed = {"result", "task_type", "attribution_source", "metric_pass", "confidence"}
assert col in allowed, col
with get_connection("glass_atrium") as conn:
    with conn.cursor() as cur:
        cur.execute("SELECT %s FROM core.outcomes WHERE agent=%%s" % col, (agent,))
        row = cur.fetchone()
        print("" if row is None or row[0] is None else row[0])
PY
}

run_hook() {
  run env \
    HOME="${SANDBOX_HOME}" GA_DATA_ROOT="${SANDBOX_HOME}/.glass-atrium" \
    CLAUDE_GATE_INFLIGHT="" \
    PYTHONPATH="${EPH_PG_RECORDER_DIR}:${PSYCOPG_PP}" \
    bash -c 'bash "$1" < "$2" 2>&1' _ "${HOOK_SH}" "${PAYLOAD_FILE}"
}

@test "SubagentStop without last_assistant_message: transcript-source parse writes EXACTLY ONE core.outcomes row" {
  set_pg_sandbox
  write_transcript
  write_payload

  # Pre-condition: no pre-existing row for this unique agent.
  run count_rows
  [ "${status}" -eq 0 ]
  [ "${output}" = "0" ]

  run_hook
  [ "${status}" -eq 0 ]
  # The transcript-source fallback must have fired and the block parsed as tier 1.
  [[ "${output}" == *"msg sourced from transcript fallback"* ]]
  [[ "${output}" == *"parse_tier=1"* ]]
  # It must NOT have hit the conversation-only skip / loud-fail path.
  [[ "${output}" != *"conversation-only"* ]]
  [[ "${output}" != *"LOUD-FAIL"* ]]
  # The PG helper must report a successful insert.
  [[ "${output}" == *"pg_insert=ok"* ]]
  eph_assert_isolated 1 || return 1

  # Exactly one row landed.
  run count_rows
  [ "${status}" -eq 0 ]
  [ "${output}" = "1" ]

  # And it carries the [COMPLETION]-sourced fields (not a synthesized fallback).
  run fetch_col result
  [ "${output}" = "done" ]
  run fetch_col task_type
  [ "${output}" = "bug-fix" ]
  run fetch_col attribution_source
  [ "${output}" = "hook-input" ]
}

TURN_AGENT="aturn1f2e3d4c5b6a7980"
TURN_BLOCK=$'[COMPLETION]\nresult: done\ntask_type: cleanup\nmetric_pass: true\nconfidence: high\nsummary: tidied the first script\n[/COMPLETION]'

# <token>... → one transcript entry per token, oldest first, as the host writes them. What an agent did:
# old, new (an Edit of old.sh at effort high, of new.sh at effort xhigh) · block (a complete completion block) ·
# text (a closing message with no block) · structured (a consumed StructuredOutput call holding a block) · torn (a
# last line cut mid-write). A message of the parent or the user: prompt · parts (its text as content parts) · mate
# (from a teammate) · peer (host-framed, from another agent) · midturn (sent while the agent works, which the host
# folds into the running turn after a tool result). The host's own entries: woken (a notice that starts a turn) ·
# notice (one inside a turn) · feedback · compact · blob (its second copy of a prompt, under another record type)
write_turn_entries() {
  local token
  for token in "$@"; do
    case "${token}" in
      old) write_agent_call toolu_old Edit '{"file_path": "/repo/old.sh"}' '{}' | jq -c '.effort = "high"' ;;
      new) write_agent_call toolu_new Edit '{"file_path": "/repo/new.sh"}' '{}' | jq -c '.effort = "xhigh"' ;;
      block) write_agent_text "${TURN_BLOCK}" ;;
      text) write_agent_text "${NO_BLOCK_MESSAGE}" ;;
      structured) write_agent_call toolu_so StructuredOutput "$(jq -nc --arg b "${TURN_BLOCK}" '{completion_block: $b}')" '{}' ;;
      torn) printf '{"type": "assis' ;;
      prompt) write_user_entry "Also cover the second script" '{}' ;;
      parts) write_user_entry "Also cover the second script" '{}' | jq -c '.message.content |= [{type: "text", text: .}]' ;;
      mate) write_user_entry '<teammate-message teammate_id="team-lead">Also cover the second script</teammate-message>' '{}' ;;
      peer) write_user_entry "Another Claude session sent a message" '{"isMeta": true, "origin": {"kind": "peer"}}' ;;
      midturn) jq -nc '{type: "attachment", attachment: {type: "queued_command", commandMode: "prompt",
        origin: {kind: "peer"}, prompt: "Also cover the second script"}}' ;;
      woken) write_user_entry "<task-notification>done</task-notification>" '{"origin": {"kind": "task-notification"}}' ;;
      notice) write_agent_notice b1 '<status>completed</status>' ;;
      feedback) write_user_entry "Stop hook feedback: finish the work" '{"isMeta": true}' ;;
      compact) write_user_entry "This session is being continued from a previous conversation" '{"isCompactSummary": true}' ;;
      blob) write_user_entry "Also cover the second script" '{"type": "api-request-blob"}' ;;
      *) return 1 ;;
    esac
  done
}

# <text> <further keys as JSON> → a user entry
write_user_entry() {
  jq -nc --arg t "$1" --argjson k "$2" '{type: "user", message: {role: "user", content: $t}} + $k'
}

# → the row the stop left, "<attribution>,<result>,<files>,<effort>,<mixed effort>", or none
get_turn_row() {
  local envelope
  envelope="$(find "${SANDBOX}/spool" -type f 2>/dev/null || true)"
  if [[ -z "${envelope}" ]]; then
    printf 'none'
    return 0
  fi
  jq -r '.outcome | [.attribution_source, .result, .files_modified,
    (.effort // "null"), (.has_mixed_effort | tostring)] | join(",")' "${envelope}"
}

# Each row: name | entries | the row the stop left | the agent's tool-call counter, which no turn resets (budget 2)
@test "a stop's row holds only its own turn: the newest message that started a turn ends what an older turn can lend it" {
  local row name tokens expect counter got entries
  local own="completion-synthesized,done_with_concerns,/repo/new.sh,xhigh,false" kept="hook-input,done"
  local rows=(
    "older block, then a prompt|prompt old block prompt new text|${own}"
    "older block, then a prompt in content parts|prompt old block parts new text|${own}"
    "older block, then a teammate's message|mate old block mate new text|${own}"
    "older block, then a message the host framed|prompt old block peer new text|${own}"
    "older block, then a turn the host's notice started|prompt old block woken new text|${own}"
    "older block, then a turn with no tool call and no block|prompt old block prompt text|none"
    "older StructuredOutput, then a turn with no tool call|prompt old structured prompt text|none"
    "older StructuredOutput, the last line still being written|prompt old structured prompt torn|none"
    "two older turns|prompt block prompt old block prompt new text|${own}"
    "own block after an older turn|prompt old prompt new block|${kept},,xhigh,false"
    "own block, then hook feedback|prompt new block feedback text|${kept},,xhigh,false"
    "own block, then a message queued mid-turn|prompt block new midturn text|${kept},,xhigh,false"
    "own edits around a message queued mid-turn|prompt old midturn new text|${own%%/*}/repo/old.sh, /repo/new.sh,xhigh,true"
    "own edit, then a message queued mid-turn|prompt old midturn text|${own%%/*}/repo/old.sh,high,false"
    "own block, then a compaction|prompt new block compact text|${kept},,xhigh,false"
    "own block, then a notice inside the turn|prompt new block notice text|${kept},,xhigh,false"
    "own block, then the host's second copy of the prompt|prompt new block blob text|${kept},,xhigh,false"
    "own block, then a tool call and its result|prompt new block new text|${kept},,xhigh,false"
    "older turn, then a turn below the budget|prompt old old text prompt new text|${own}|3"
    "older turn, then a turn at the budget|prompt old text prompt new new text|budget-truncation,${own#*,}|3"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name tokens expect counter <<<"${row}"
    IFS=' ' read -r -a entries <<<"${tokens}"
    open_stop_sandbox "${name//[^a-zA-Z]/-}"
    write_turn_entries "${entries[@]}" >"${OS_PROJECT}/S1/subagents/agent-${TURN_AGENT}.jsonl"
    [[ -z "${counter}" ]] || printf '%s\n' "${counter}" >"${SANDBOX}/counters/${TURN_AGENT}"
    SUBAGENT_TOOL_BUDGET_OFF="" SUBAGENT_TOOL_BUDGET=2 stop_agent "${TURN_AGENT}" glass-atrium-dev-shell S1
    got="$(get_turn_row)"
    [[ "${got}" == "${expect}" ]] || {
      echo "${name}: ${got}, want ${expect}"
      return 1
    }
  done
}

# Each row: name | the profile folder that holds the session | the parent transcript the stop names it by |
# the config folder of the running session
@test "a stop's own transcript is found in the profile folder its session ran in" {
  local row name profile parent config got
  local rows=(
    "named by the parent's transcript|profiles/second|own|"
    "named by the config folder alone|.claude-second|none|.claude-second"
    "in the home's own folder under another config folder|.claude|none|.claude-second"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name profile parent config <<<"${row}"
    open_stop_sandbox "${name//[^a-zA-Z]/-}"
    [[ -z "${config}" ]] || OS_CONFIG_DIR="${OS_HOME}/${config}"
    OS_PROJECT="${OS_HOME}/${profile}/projects/proj"
    mkdir -p "${OS_PROJECT}/S1/subagents"
    write_turn_entries prompt new block >"${OS_PROJECT}/S1/subagents/agent-${TURN_AGENT}.jsonl"
    [[ "${parent}" == own ]] || OS_PROJECT="/nonexistent"
    stop_agent "${TURN_AGENT}" glass-atrium-dev-shell S1
    got="$(get_turn_row)"
    [[ "${got}" == "hook-input,done,,xhigh,false" ]] || {
      echo "${name}: ${got}"
      return 1
    }
  done
}

# A payload may carry the agent's messages itself; no transcript of the agent exists here. Each row: name |
# entries | the row the stop left
@test "an older turn among the payload's inline messages lends a stop's row nothing" {
  local row name tokens expect messages got entries
  local rows=(
    "older edit, then a prompt|prompt old block prompt new text|completion-synthesized,done_with_concerns,/repo/new.sh,null,null"
    "older StructuredOutput, then a turn with no tool call|prompt old structured prompt text|none"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name tokens expect <<<"${row}"
    IFS=' ' read -r -a entries <<<"${tokens}"
    open_stop_sandbox "inline-${name//[^a-zA-Z]/-}"
    messages="$(write_turn_entries "${entries[@]}" | jq -sc 'map(.message)')"
    stop_agent "${TURN_AGENT}" glass-atrium-dev-shell S1 "" false "${messages}"
    got="$(get_turn_row)"
    [[ "${got}" == "${expect}" ]] || {
      echo "${name}: ${got}, want ${expect}"
      return 1
    }
  done
}
