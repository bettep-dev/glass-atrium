#!/usr/bin/env bats
# inject-session-context.sh — envelope-driven smoke (plan clauded-docs/284 T5).
#
# SessionStart hook — NO blocking semantics (the block/pass envelope ACs do not
# apply): stdout IS the additionalContext injected into the session. The smoke
# asserts EMISSION — the [ORCHESTRATOR SESSION] + [WIKI] context blocks on a
# session-start envelope, the [CONTINUITY] header contract (present with open
# progress files, absent without), and the injection-presence canary glyph
# (emitted exactly once, unconditionally).
#
# Run via: bats hooks/test/inject-session-context.bats
# Requires: bats (brew install bats-core), bash 3.2+.
#
# Hermetic strategy: HOME is pointed at a mktemp sandbox, so the progress-
# tracker source path (${HOME}/.glass-atrium/scripts/progress-tracker.sh)
# resolves inside the sandbox — absent by default (silent-fallback branch), or
# a stub defining progress_list_open when a test seeds one. The live user HOME
# is never read.

HOOK_SH="${BATS_TEST_DIRNAME}/../inject-session-context.sh"
CORPUS="${BATS_TEST_DIRNAME}/corpus/reply-language"
# Names a resolver-derived language value would carry into the pointer line's fixed part.
LANGUAGE_NAMES='english|korean|japanese|chinese|hangul|latin|kana|한국어|영어|일본어|중국어'
# Fixed phrase the pointer line carries after the quote.
REPLY_TARGET='the final message of each turn, your report to the user'
# Closed loopback port → the open-plan GET is refused, so no run reaches the live monitor.
DEAD_MONITOR_URL='http://127.0.0.1:9/api/clauded-docs'
OPEN_STAGES_FILTER='"filter":{"doc_status":["implementing","impl_review","impl_done"],"limit":200,"offset":0}'
CORE_SRC="${BATS_TEST_DIRNAME}/../../scoped/orchestrator-core.md"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  SANDBOX="$(mktemp -d -t ga-sessctx-bats.XXXXXX)"
  FAKE_HOME="${SANDBOX}/home"
  CORE_SEED="${FAKE_HOME}/.glass-atrium/scoped/orchestrator-core.md"
  mkdir -p "${FAKE_HOME}/.glass-atrium/scoped"
  [[ -f "${CORE_SRC}" ]] || skip "orchestrator core not found: ${CORE_SRC}"
  cp -- "${CORE_SRC}" "${CORE_SEED}"
  export SESSION_CONTEXT_MONITOR_URL="${DEAD_MONITOR_URL}"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# The canary glyph is DEFINED only by the hook — derive it from the emitted
# marker line so this file carries no second definition of it.
canary_glyph() {
  printf '%s\n' "${output}" | awk '/^\[INJECTION CANARY\] /{print $3; exit}'
}

# Occurrences (not lines) of the derived canary glyph in ${output}.
glyph_count() {
  local g
  g="$(canary_glyph)"
  if [[ -z "${g}" ]]; then
    printf '0\n'
    return 0
  fi
  printf '%s\n' "${output}" | grep -Fo -- "${g}" | wc -l | tr -d ' '
}

# Seed a progress-tracker stub whose progress_list_open prints the given lines.
# Args: $@=open progress file paths (zero or more).
seed_tracker() {
  local dir="${FAKE_HOME}/.glass-atrium/scripts"
  mkdir -p "${dir}"
  {
    printf 'progress_list_open() {\n'
    local p
    for p in "$@"; do
      printf '  printf "%%s\\n" "%s"\n' "${p}"
    done
    printf '  return 0\n}\n'
  } >"${dir}/progress-tracker.sh"
}

# Serves the open-plan list from a file:// fixture — curl ignores the query string on file://.
# Args: $1=list response body.
seed_open_plans() {
  printf '%s\n' "${1}" >"${SANDBOX}/open-plans.json"
  SESSION_CONTEXT_MONITOR_URL="file://${SANDBOX}/open-plans.json"
}

# Step number of the one turn-0 flow line containing $1, empty without one.
get_step_number() {
  printf '%s\n' "${output}" | awk -v needle="${1}" '/^[0-9]+\. / && index($0, needle) { print $1 + 0; exit }'
}

# Run the hook with a session-start envelope on stdin under the sandbox HOME.
run_hook() {
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" bash "${HOOK_SH}" <<<'{"hook_event_name":"SessionStart","session_id":"sess-smoke"}'
}

# Runs the hook on a SessionStart envelope naming a corpus transcript.
# Args: $1=source $2=corpus transcript $3=entrypoint
run_session_source() {
  local envelope
  envelope="$(jq -cn --arg source "${1}" --arg transcript "${CORPUS}/${2}.jsonl" \
    '{hook_event_name: "SessionStart", session_id: "sess-smoke", source: $source, transcript_path: $transcript}')"
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" CLAUDE_CODE_ENTRYPOINT="${3}" bash "${HOOK_SH}" <<<"${envelope}"
}

# Prints the quote of the one [REPLY LANGUAGE] line in ${output}, `none` without one, or `malformed: <lines>`
# for several lines, one whose fixed part (everything outside the quote) names a language, or one with no REPLY_TARGET after the quote.
get_pointer_quote() {
  local lines quote
  lines="$(printf '%s\n' "${output}" | awk '/^\[REPLY LANGUAGE\] /')"
  if [[ -z "${lines}" ]]; then
    printf 'none'
    return 0
  fi
  if [[ "${lines}" == *$'\n'* ]]; then
    printf 'malformed: %s' "${lines}"
    return 0
  fi
  quote="$(jq -eRr --arg names "${LANGUAGE_NAMES}" --arg target "${REPLY_TARGET}" '
    capture("^(?<head>[^\"]*)(?<quote>\"(?:[^\"\\\\]|\\\\.)*\")(?<tail>[^\"]*)$")
    | select((.head + .tail) | test($names; "i") | not)
    | select(.tail | contains($target))
    | .quote | fromjson' <<<"${lines}" 2>/dev/null)" || quote="malformed: ${lines}"
  printf '%s' "${quote}"
}

@test "resume, compact and fork add one line quoting the user's latest own message; startup and clear add none" {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  local rows=(
    'resume|newest-human-korean|좋아, 이제 리뷰 반영해줘'
    'compact|compact-summary|이 계획대로 진행해줘'
    'fork|newest-human-english|Now apply the review comments please'
    'startup|newest-human-korean|none'
    'clear|newest-human-korean|none'
    'compact|sdk-cli|none'
  )
  local row source transcript want got
  for row in "${rows[@]}"; do
    IFS='|' read -r source transcript want <<<"${row}"
    run_session_source "${source}" "${transcript}" cli
    got="$(get_pointer_quote)"
    [[ "${status}" -eq 0 && "${output}" == *"[ORCHESTRATOR SESSION]"* && "${got}" == "${want}" ]] || {
      echo "${source}/${transcript}: exit ${status}, want ${want}, got ${got}"
      return 1
    }
  done
}

@test "a headless session start adds no pointer line" {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  local entrypoint got
  for entrypoint in cli sdk-cli; do
    run_session_source resume newest-human-korean "${entrypoint}"
    got="$(get_pointer_quote)"
    [[ "${status}" -eq 0 && "${output}" == *"[ORCHESTRATOR SESSION]"* ]] || return 1
    if [[ "${entrypoint}" == cli ]]; then
      [[ "${got}" == '좋아, 이제 리뷰 반영해줘' ]] || {
        echo "control: got ${got}"
        return 1
      }
    else
      [[ "${got}" == none ]] || {
        echo "${entrypoint}: got ${got}"
        return 1
      }
    fi
  done
}

@test "an empty or closed stdin still yields the session context, with no pointer line" {
  local got
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" CLAUDE_CODE_ENTRYPOINT=cli bash "${HOOK_SH}" </dev/null
  got="$(get_pointer_quote)"
  [[ "${status}" -eq 0 && "${output}" == *"[ORCHESTRATOR SESSION]"* && "${got}" == none ]] || {
    echo "empty stdin: exit ${status}: ${output}"
    return 1
  }
  # Closed inside the child: a `run ... <&-` lets bats reuse fd 0 for its own capture pipe.
  # shellcheck disable=SC2016  # $1 expands in the child shell, not here
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" CLAUDE_CODE_ENTRYPOINT=cli bash -c 'exec 0<&-; exec bash "$1"' _ "${HOOK_SH}"
  got="$(get_pointer_quote)"
  [[ "${status}" -eq 0 && "${output}" == *"[ORCHESTRATOR SESSION]"* && "${got}" == none ]] || {
    echo "closed stdin: exit ${status}: ${output}"
    return 1
  }
}

# Runs the hook on a SessionStart envelope whose every value starts with `val-`, but for the event and the source.
# Args: $1=source $2=transcript file name $3=extra keys as a JSON object
run_valued_source() {
  local envelope
  envelope="$(jq -cn --arg source "${1}" --arg file "${2}" --argjson extra "${3}" \
    '{session_id: "val-session", transcript_path: "/val-dir/\($file)", cwd: "/val-cwd", hook_event_name: "SessionStart",
      source: $source} + $extra')"
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" bash "${HOOK_SH}" <<<"${envelope}"
}

@test "a compact start adds one line of input key names and no value to the diagnostic log; no other source writes one" {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  local log="${FAKE_HOME}/.glass-atrium/logs/inject-session-context.diag.log"
  local source row file extra want got
  for source in startup resume clear fork; do
    run_valued_source "${source}" val-session.jsonl '{"note": "compact"}'
    [[ "${status}" -eq 0 && ! -e "${log}" ]] || {
      echo "${source}: status ${status}, or a line was written"
      return 1
    }
  done
  local rows=(
    'val-session.jsonl|{"model":"val-model"}|transcript_is_session=true keys=cwd,hook_event_name,model,session_id,source,transcript_path'
    'val-other.jsonl|{"agent_id":"val-id","agent_type":"val-type"}|transcript_is_session=false keys=agent_id,agent_type,cwd,hook_event_name,session_id,source,transcript_path'
    'val-session.jsonl|{"odd key\nval":{"val-nested":1}}|transcript_is_session=true keys=cwd,hook_event_name,odd?key?val,session_id,source,transcript_path'
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r file extra want <<<"${row}"
    mkdir -p -- "${log%/*}"
    : >"${log}"
    run_valued_source compact "${file}" "${extra}"
    got="$(cat -- "${log}")"
    [[ "${status}" -eq 0 && "${got}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z\ COMPACT-INPUT\ (.*)$ && "${BASH_REMATCH[1]}" == "${want}" ]] || {
      printf 'status %s\nwant %s\ngot  %s\n' "${status}" "${want}" "${got}"
      return 1
    }
  done
}

@test "a diagnostic log that cannot be written changes nothing of a compact start's context" {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  local logs="${FAKE_HOME}/.glass-atrium/logs" written
  run_valued_source compact val-session.jsonl '{}'
  written="${output}"
  [[ "${status}" -eq 0 && -s "${logs}/inject-session-context.diag.log" && "${written}" == *'[WIKI]'* ]] || {
    echo "no line on a writable log, or no context"
    return 1
  }
  mv -- "${logs}" "${logs}.kept"
  printf 'a file where the folder belongs\n' >"${logs}"
  run_valued_source compact val-session.jsonl '{}'
  [[ "${status}" -eq 0 && "${output}" == "${written}" ]]
}

@test "a diagnostic log past its size cap is emptied before the next line" {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  local log="${FAKE_HOME}/.glass-atrium/logs/inject-session-context.diag.log"
  mkdir -p -- "${log%/*}"
  head -c 1048577 /dev/zero >"${log}"
  run_valued_source compact val-session.jsonl '{}'
  [[ "$(wc -c <"${log}")" -lt 1000 && "$(cat -- "${log}")" == *' COMPACT-INPUT '* ]]
}

@test "emission: session-start envelope → orchestrator + wiki context on stdout, exit 0" {
  run_hook
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"[ORCHESTRATOR SESSION]"* ]] || return 1
  [[ "${output}" == *"[WIKI] wiki search available"* ]] || return 1
}

@test "the orchestrator core leads the session context, whole and verbatim" {
  run_hook
  local core
  core="$(<"${CORE_SEED}")"
  [[ "${status}" -eq 0 && "${output}" == "${core}"$'\n'* && "${output}" != *"[ORCHESTRATOR CORE] missing"* ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
}

@test "a missing core prints one line saying so and the rest of the session context, exit 0" {
  rm -- "${CORE_SEED}"
  run_hook
  local missing glyphs
  missing="$(printf '%s\n' "${output}" | grep -c '^\[ORCHESTRATOR CORE\] missing' || true)"
  glyphs="$(glyph_count)"
  [[ "${status}" -eq 0 && "${missing}" -eq 1 && "${output}" == *"[WIKI] wiki search available"* && "${glyphs}" -eq 1 ]] || {
    echo "exit ${status}, missing lines ${missing}: ${output}"
    return 1
  }
}

@test "a context over the hook cap keeps the core first and swaps the open-plan list for a line naming the overflow" {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  local rows
  rows="$(jq -cn '[range(200) | {id: (41000 + .), title: "Plan — a title long enough that two hundred rows overflow the cap", doc_status: "implementing", last_status_model: "claude-opus-5-5"}]')"
  seed_open_plans '{"total":200,"rows":'"${rows}"','"${OPEN_STAGES_FILTER}"'}'
  # The open-plan list is row-capped, so a core near the cap is what pushes the context over it.
  printf '%.0spadding ' {1..1300} >>"${CORE_SEED}"
  run_hook
  local core warning units over
  core="$(<"${CORE_SEED}")"
  warning="$(printf '%s\n' "${output}" | awk '/^\[OPEN PLANS\] omitted /')"
  units="$(printf '%s\n' "${warning}" | sed -n 's/.* would be \([0-9][0-9]*\) UTF-16 units, \([0-9][0-9]*\) over the 10000-unit .*/\1/p')"
  over="$(printf '%s\n' "${warning}" | sed -n 's/.* would be \([0-9][0-9]*\) UTF-16 units, \([0-9][0-9]*\) over the 10000-unit .*/\2/p')"
  [[ "${status}" -eq 0 && "${output}" == "${core}"$'\n'* && "${warning}" != *$'\n'* ]] \
    && [[ -n "${units}" && -n "${over}" ]] && ((units > 10000 && over == units - 10000)) \
    && [[ "${output}" != *"clauded-docs/41000 "* ]] || {
    echo "exit ${status}, warning '${warning}': ${output}"
    return 1
  }
}

# Seeds the longest startup context the hook can print: a dozen long-titled open plans (eight rows and the
# "+N more" line), five full progress-file paths and an integrity line with findings and a changed-since suffix.
# Args: $1=recorded integrity verdict count.
seed_full_context() {
  local rows memory
  rows="$(jq -cn '[range(12) | {id: (43800 + .), title: ("Plan — a direction plan whose title runs on past one hundred and forty characters, as the longest of the open plans do, so a whole title per row spends the budget " + (. | tostring)), doc_status: "implementing"}]')"
  seed_open_plans '{"total":12,"rows":'"${rows}"','"${OPEN_STAGES_FILTER}"'}'
  # Full tracker paths, as progress-tracker.sh lists them.
  memory=/Users/operator/.claude-alt/projects/-Users-operator/memory
  seed_tracker "${memory}/progress-release-batch-lane-h.md" "${memory}/progress-queue-batch3-layout.md" \
    "${memory}/progress-monitor-phone-layout.md" "${memory}/progress-hooks-down-diagnosis.md" \
    "${memory}/progress-wiki-deadlink-lines.md"
  record_integrity_verdict "${1}"
  touch -t 209901010000 "${SANDBOX}/ga/hooks/hook-a.sh"
}

@test "a dozen long-titled open plans fit beside the core, five progress files and a changed-since integrity line under the hook cap" {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  seed_full_context 0
  run_hook
  [[ "${status}" -eq 0 && "${output}" == *"[OPEN PLANS] 12 "* && "${output}" == *"clauded-docs/43811 "* ]] \
    && [[ "${output}" != *"[OPEN PLANS] omitted"* && "${output}" == *"[CONTINUITY] "* ]] \
    && [[ "${output}" == *"1 tracked file(s) changed since"* ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
}

@test "the longest startup context leaves at least the headroom floor under the hook cap" {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v iconv >/dev/null 2>&1 || skip "iconv required"
  # Room the next core or hook line can take before the open-plan list starts yielding to its overflow line.
  # A resume, compact or fork start adds a pointer line of up to about 420 units on top; the list yields there first.
  local floor=500 cap units headroom
  cap="$(sed -n 's/^readonly CONTEXT_CAP_UNITS=\([0-9][0-9]*\)$/\1/p' "${HOOK_SH}")"
  [[ "${cap}" =~ ^[0-9]+$ ]] || {
    echo "CONTEXT_CAP_UNITS not found in ${HOOK_SH}"
    return 1
  }
  seed_full_context 3
  run_hook
  [[ "${status}" -eq 0 && "${output}" == *"[OPEN PLANS] 12 "* && "${output}" == *"3 finding(s)"* ]] \
    && [[ "${output}" == *"changed since"* && "${output}" == *"[CONTINUITY] "* ]] || {
    echo "the longest-context fixture did not print every leg (exit ${status}): ${output}"
    return 1
  }
  units="$(printf '%s' "${output}" | iconv -f UTF-8 -t UTF-16LE | wc -c)"
  units=$((${units//[[:space:]]/} / 2))
  headroom=$((cap - units))
  ((headroom >= floor)) || {
    echo "session context headroom is ${headroom} UTF-16 units (longest startup context ${units} of the ${cap}-unit cap), under the ${floor}-unit floor"
    echo "trim scoped/orchestrator-core.md, or shorten a line inject-session-context.sh prints, before adding to either"
    return 1
  }
}

@test "the longest resume context keeps the core, the pointer line and a full cut-teammate list under the hook cap" {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v iconv >/dev/null 2>&1 || skip "iconv required"
  local cap session="${SANDBOX}/projects/-work-repo/sess-resumed" i envelope units
  cap="$(sed -n 's/^readonly CONTEXT_CAP_UNITS=\([0-9][0-9]*\)$/\1/p' "${HOOK_SH}")"
  seed_full_context 3
  # A user message longer than the pointer line's quote, and more long-named cut teammates than the line names.
  mkdir -p "${session}/subagents"
  jq -cn --arg text "$(printf 'Please continue the release work %.0s' {1..10})" \
    '{type: "user", entrypoint: "cli", origin: {kind: "human"}, message: {role: "user", content: $text}}' >"${session}.jsonl"
  for i in 01 02 03 04 05 06 07 08 09 10; do
    printf '%s\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{}}]}}' \
      >"${session}/subagents/agent-a${i}.jsonl"
    jq -cn --arg name "$(printf "mate${i}%.0s" {1..10})" '{taskKind: "in_process_teammate", name: $name}' \
      >"${session}/subagents/agent-a${i}.meta.json"
  done
  envelope="$(jq -cn --arg transcript "${session}.jsonl" \
    '{hook_event_name: "SessionStart", session_id: "sess-resumed", source: "resume", transcript_path: $transcript}')"
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" CLAUDE_CODE_ENTRYPOINT=cli bash "${HOOK_SH}" <<<"${envelope}"
  units="$(printf '%s' "${output}" | iconv -f UTF-8 -t UTF-16LE | wc -c)"
  units=$((${units//[[:space:]]/} / 2))
  # The open-plan list is what yields; the core, the pointer line and the names stay whole.
  [[ "${status}" -eq 0 && "${output}" == "$(<"${CORE_SEED}")"$'\n'* && "${output}" == *"[REPLY LANGUAGE] "* ]] \
    && [[ "${output}" == *"[OPEN PLANS] omitted "* && "${output}" == *"[CONTINUITY] "* ]] \
    && [[ "${output}" == *"[CUT TEAMMATES] 10 teammate "*", +5 more. "* ]] && ((units <= cap)) || {
    echo "the longest resume context is ${units} UTF-16 units of the ${cap}-unit cap (exit ${status}): ${output}"
    return 1
  }
}

@test "open plans past the row cap show the eight most recently updated and one line counting the rest" {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  local rows=(
    "twelve plans|12|8|- +4 more → GET /api/clauded-docs?doc_status=implementing,impl_review,impl_done&limit=200"
    "eight plans|8|8|"
  )
  local row name total shown more plans listed newest oldest
  for row in "${rows[@]}"; do
    IFS='|' read -r name total shown more <<<"${row}"
    plans="$(jq -cn --argjson n "${total}" '[range($n) | {id: (100 + .), title: "Plan", doc_status: "implementing",
      last_synced_at: ("2026-10-" + ((10 + ((. * 7) % $n)) | tostring) + "T00:00:00.000Z")}]')"
    seed_open_plans '{"total":'"${total}"',"rows":'"${plans}"','"${OPEN_STAGES_FILTER}"'}'
    newest="$(jq -r 'sort_by(.last_synced_at) | reverse | .[0:8] | map("clauded-docs/\(.id) ") | .[]' <<<"${plans}")"
    oldest="$(jq -r 'sort_by(.last_synced_at) | reverse | .[8:] | map("clauded-docs/\(.id) ") | .[]' <<<"${plans}")"
    run_hook
    listed="$(printf '%s\n' "${output}" | grep -c '^- clauded-docs/' || true)"
    [[ "${status}" -eq 0 && "${output}" == *"[OPEN PLANS] ${total} "* && "${listed}" -eq "${shown}" ]] \
      || { echo "${name}: exit ${status}, listed ${listed}: ${output}"; return 1; }
    while IFS= read -r line; do
      [[ -z "${line}" || "${output}" == *"${line}"* ]] || { echo "${name}: newest ${line} missing: ${output}"; return 1; }
    done <<<"${newest}"
    while IFS= read -r line; do
      [[ -z "${line}" || "${output}" != *"${line}"* ]] || { echo "${name}: older ${line} listed: ${output}"; return 1; }
    done <<<"${oldest}"
    if [[ -n "${more}" ]]; then
      printf '%s\n' "${output}" | grep -qxF -- "${more}" || { echo "${name}: no line '${more}': ${output}"; return 1; }
    else
      [[ "${output}" != *" more → GET "* ]] || { echo "${name}: unexpected more line: ${output}"; return 1; }
    fi
  done
}

@test "no progress tracker → no [CONTINUITY] header, exit 0" {
  run_hook
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"[CONTINUITY]"* ]] || return 1
}

@test "open progress files → [CONTINUITY] header lists them comma-joined" {
  seed_tracker "memory/progress-alpha.md" "memory/progress-beta.md"
  run_hook
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"[CONTINUITY] open progress files: memory/progress-alpha.md, memory/progress-beta.md"* ]] || return 1
}

@test "a progress tracker that does not parse skips only its own block: the rest of the context, exit 0" {
  seed_tracker "memory/progress-alpha.md"
  printf 'if then\n' >"${FAKE_HOME}/.glass-atrium/scripts/progress-tracker.sh"
  run_hook
  [[ "${status}" -eq 0 && "${output}" == *"[WIKI] wiki search available"* && "${output}" != *"[CONTINUITY]"* ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
}

@test "tracker with zero open files → no [CONTINUITY] header" {
  seed_tracker
  run_hook
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"[CONTINUITY]"* ]] || return 1
}

@test "the turn-0 flow writes implementing before delegating and reconciles and closes before reporting" {
  run_hook
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  local implementing delegate reconcile report
  # shellcheck disable=SC2016  # literal backticks of the step name
  implementing="$(get_step_number '`implementing` write')"
  delegate="$(get_step_number 'Delegate via the Agent tool')"
  reconcile="$(get_step_number 'Reconcile & Close')"
  report="$(get_step_number 'Synthesize results')"
  [[ -n "${implementing}" && -n "${delegate}" && -n "${reconcile}" && -n "${report}" ]] \
    && ((implementing < delegate && delegate < reconcile && reconcile < report)) || {
    echo "steps: implementing=${implementing} delegate=${delegate} reconcile=${reconcile} report=${report}"
    return 1
  }
}

@test "the workflow pre-flight carries both close-token forms of the grammar SoT" {
  local rules="${BATS_TEST_DIRNAME}/../../skills/glass-atrium-ops-orchestrator-role.md"
  [[ -f "${rules}" ]] || skip "grammar SoT absent: ${rules}"
  run_hook
  local preflight form count
  preflight="$(printf '%s\n' "${output}" | grep -F '[WORKFLOW PRE-FLIGHT]')"
  for form in '[PLAN-CLOSE] in-script' '[PLAN-CLOSE] deferred:'; do
    # exactly once — a second copy would keep a presence match green after the grammar line is reworded
    count="$(awk -v needle="${form}" '{ s = $0; while ((i = index(s, needle)) > 0) { n++; s = substr(s, i + length(needle)) } } END { print n + 0 }' "${rules}")"
    [[ "${preflight}" == *"${form}"* && "${count}" -eq 1 ]] || {
      echo "close-token form missing from the pre-flight line, or not exactly once in the grammar SoT (count ${count}): ${form}"
      return 1
    }
  done
}

@test "open plans are listed one per row with id, stage and a single-line title prefix" {
  seed_open_plans '{"total":5,"rows":[
    {"id":40619,"title":"Plan — reconcile and close","doc_status":"implementing","last_status_model":"claude-opus-5-5"},
    {"id":40299,"title":"Plan — reply-language pointer","doc_status":"impl_review","last_status_model":null},
    {"id":39913,"title":"Plan — effort\ntiers","doc_status":"impl_done","last_status_model":"claude-opus-5-5"},
    {"id":40100,"title":"Plan — a title that runs well past the thirty-two unit prefix","doc_status":"implementing","last_status_model":null},
    {"id":39700,"title":"Tracker — standing decisions","doc_status":"doc_review","last_status_model":null}],
    '"${OPEN_STAGES_FILTER}"'}'
  run_hook
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  local rows=(
    'short title kept whole|- clauded-docs/40619 · implementing · Plan — reconcile and close'
    'impl_review listed|- clauded-docs/40299 · impl_review · Plan — reply-language pointer'
    'embedded newline flattened|- clauded-docs/39913 · impl_done · Plan — effort tiers'
    'long title cut to a prefix|- clauded-docs/40100 · implementing · Plan — a title that runs well pa…'
  )
  local row name line
  for row in "${rows[@]}"; do
    IFS='|' read -r name line <<<"${row}"
    printf '%s\n' "${output}" | grep -qxF -- "${line}" || {
      echo "${name}: no line '${line}' in: ${output}"
      return 1
    }
  done
  printf '%s\n' "${output}" | grep -q '^\[OPEN PLANS\] 4 ' && [[ "${output}" != *"clauded-docs/39700"* ]] || {
    echo "header count or doc_review exclusion wrong: ${output}"
    return 1
  }
}

@test "a readable list with no open plan prints the none line, never the unavailable line" {
  seed_open_plans '{"total":0,"rows":[],'"${OPEN_STAGES_FILTER}"'}'
  run_hook
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  printf '%s\n' "${output}" | grep -q '^\[OPEN PLANS\] none' && [[ "${output}" != *"[OPEN PLANS] unavailable"* ]] || {
    echo "${output}"
    return 1
  }
}

@test "an unreadable open-plan list yields the unavailable line and the rest of the session context" {
  seed_tracker "memory/progress-alpha.md"
  local rows=(
    "refused port|url|${DEAD_MONITOR_URL}"
    "missing fixture|url|file://${SANDBOX}/absent.json"
    'malformed body|body|not json'
    'no rows array|body|{"total":0,'"${OPEN_STAGES_FILTER}"'}'
    'stage filter not applied|body|{"total":1,"rows":[{"id":1,"title":"t","doc_status":"implementing","last_status_model":null}],"filter":{"doc_status":null}}'
  )
  local row name kind value
  for row in "${rows[@]}"; do
    IFS='|' read -r name kind value <<<"${row}"
    if [[ "${kind}" == body ]]; then
      seed_open_plans "${value}"
    else
      SESSION_CONTEXT_MONITOR_URL="${value}"
    fi
    run_hook
    [[ "${status}" -eq 0 && "${output}" == *"[ORCHESTRATOR SESSION]"* && "${output}" == *"[WIKI] wiki search available"* ]] \
      && [[ "${output}" == *"[CONTINUITY] open progress files: memory/progress-alpha.md"* ]] \
      && printf '%s\n' "${output}" | grep -q '^\[OPEN PLANS\] unavailable' \
      && [[ "${output}" != *"clauded-docs/1 "* ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
  done
}

@test "the open-plan list is one GET for the three open stages, bounded under a second" {
  local stub="${SANDBOX}/bin" log="${SANDBOX}/curl.log"
  local url="${DEAD_MONITOR_URL}?doc_status=implementing,impl_review,impl_done&limit=200"
  mkdir -p "${stub}"
  # shellcheck disable=SC2016  # $* and CURL_LOG expand inside the stub, not here
  printf '%s\n' '#!/usr/bin/env bash' \
    'printf "%s\n" "$*" >>"${CURL_LOG}"' \
    "printf '%s\\n' '{\"total\":0,\"rows\":[],${OPEN_STAGES_FILTER}}'" >"${stub}/curl"
  chmod +x "${stub}/curl"
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" CURL_LOG="${log}" PATH="${stub}:${PATH}" bash "${HOOK_SH}" \
    <<<'{"hook_event_name":"SessionStart","session_id":"sess-smoke"}'
  [[ "${status}" -eq 0 && -f "${log}" ]] || {
    echo "exit ${status}, no curl call: ${output}"
    return 1
  }
  local calls max_time
  calls="$(awk 'END { print NR }' "${log}")"
  max_time="$(awk '{ for (i = 1; i < NF; i++) if ($i == "--max-time") print $(i + 1) }' "${log}")"
  [[ "${calls}" -eq 1 ]] \
    && awk -v url="${url}" '{ for (i = 1; i <= NF; i++) if ($i == url) found = 1 } END { exit !found }' "${log}" \
    && awk -v t="${max_time:-0}" 'BEGIN { exit !(t > 0 && t < 1) }' || {
    echo "calls=${calls} max_time=${max_time}:"
    cat -- "${log}"
    return 1
  }
}

@test "a curl config file in the home directory never diverts the open-plan list" {
  seed_open_plans '{"total":1,"rows":[
    {"id":40619,"title":"Plan — reconcile and close","doc_status":"implementing","last_status_model":null}],
    '"${OPEN_STAGES_FILTER}"'}'
  printf 'output = "%s"\n' "${SANDBOX}/diverted" >"${FAKE_HOME}/.curlrc"
  run env -u CURL_HOME -u XDG_CONFIG_HOME HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" bash "${HOOK_SH}" \
    <<<'{"hook_event_name":"SessionStart","session_id":"sess-smoke"}'
  [[ "${status}" -eq 0 && ! -e "${SANDBOX}/diverted" ]] \
    && printf '%s\n' "${output}" | grep -qxF -- '- clauded-docs/40619 · implementing · Plan — reconcile and close' || {
    echo "exit ${status}: ${output}"
    return 1
  }
}

@test "the open-plan request reads no curl config and goes through no proxy" {
  local stub="${SANDBOX}/bin" log="${SANDBOX}/curl.log"
  mkdir -p "${stub}"
  # shellcheck disable=SC2016  # $* and CURL_LOG expand inside the stub, not here
  printf '%s\n' '#!/usr/bin/env bash' \
    'printf "%s\n" "$*" >>"${CURL_LOG}"' \
    "printf '%s\\n' '{\"total\":0,\"rows\":[],${OPEN_STAGES_FILTER}}'" >"${stub}/curl"
  chmod +x "${stub}/curl"
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" CURL_LOG="${log}" PATH="${stub}:${PATH}" bash "${HOOK_SH}" \
    <<<'{"hook_event_name":"SessionStart","session_id":"sess-smoke"}'
  # curl honours -q only as its first argument
  [[ "${status}" -eq 0 && -f "${log}" && "$(head -n 1 -- "${log}")" == "-q --noproxy * "* ]] || {
    echo "exit ${status}: $(cat -- "${log}" 2>/dev/null)"
    return 1
  }
}

@test "canary: session-start envelope → canary glyph on stdout exactly once" {
  run_hook
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(glyph_count)" -eq 1 ]] || return 1
}

@test "canary: emitted glyph is a visible single BMP code point (no zero-width/bidi/VS/combining/private-use)" {
  run_hook
  [[ "${status}" -eq 0 ]] || return 1
  local g cp
  local bytes=()
  g="$(canary_glyph)"
  [[ -n "${g}" ]] || return 1
  # Decode the UTF-8 bytes; a 4-byte sequence (non-BMP) or a longer run (more
  # than one code point, e.g. a combining pair or a variation selector) fails.
  read -r -a bytes < <(printf '%s' "${g}" | od -An -tu1)
  case "${#bytes[@]}" in
    1) cp="${bytes[0]}" ;;
    2) cp=$(((bytes[0] - 192) << 6 | (bytes[1] - 128))) ;;
    3) cp=$(((bytes[0] - 224) << 12 | (bytes[1] - 128) << 6 | (bytes[2] - 128))) ;;
    *) return 1 ;;
  esac
  # printable + non-space + BMP (U+0021..U+FFFD, excluding DEL)
  [[ "${cp}" -ge 33 && "${cp}" -le 65533 && "${cp}" -ne 127 ]] || return 1
  # zero-width + bidi controls: U+200B-200F, U+202A-202E, U+2066-2069, U+FEFF
  [[ "${cp}" -lt 8203 || "${cp}" -gt 8207 ]] || return 1
  [[ "${cp}" -lt 8234 || "${cp}" -gt 8238 ]] || return 1
  [[ "${cp}" -lt 8294 || "${cp}" -gt 8297 ]] || return 1
  [[ "${cp}" -ne 65279 ]] || return 1
  # combining marks U+0300-036F / U+20D0-20FF · variation selectors U+FE00-FE0F · private use U+E000-F8FF
  [[ "${cp}" -lt 768 || "${cp}" -gt 879 ]] || return 1
  [[ "${cp}" -lt 8400 || "${cp}" -gt 8447 ]] || return 1
  [[ "${cp}" -lt 65024 || "${cp}" -gt 65039 ]] || return 1
  [[ "${cp}" -lt 57344 || "${cp}" -gt 63743 ]] || return 1
}

@test "canary: the glyph is defined in exactly one file across hooks/rules/scoped/agents/skills" {
  run_hook
  [[ "${status}" -eq 0 ]] || return 1
  local g root hits
  g="$(canary_glyph)"
  [[ -n "${g}" ]] || return 1
  root="${BATS_TEST_DIRNAME}/../.."
  [[ -d "${root}/skills" ]] || skip "search roots absent: ${root}"
  hits="$(cd "${root}" && grep -rlF -- "${g}" hooks rules scoped agents skills 2>/dev/null | sort)"
  [[ "${hits}" == 'hooks/inject-session-context.sh' ]] || {
    echo "glyph found in: ${hits}" >&2
    return 1
  }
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

# Record a verdict through the engine's own writer, so the hook and lib/ga-env.sh → INTEGRITY_VERDICT
# cannot drift apart unseen. HOME differs from the data root's parent: the writer skips a sandbox
# target writing to the default data root.
record_integrity_verdict() {
  local root="${SANDBOX}/ga"
  mkdir -p "${root}/agents" "${root}/hooks"
  printf '{"files":["hooks/hook-a.sh"],"hashes":{}}\n' >"${root}/manifest.json"
  printf 'exit 0\n' >"${root}/hooks/hook-a.sh"
  env HOME="${SANDBOX}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" GA_LIB_DIR="${BATS_TEST_DIRNAME}/../../scripts/lib" \
    GA_TARGET_HOME="${FAKE_HOME}/.claude" bash -c 'source "$1/lib/ga-core.sh"; ga_init_env "$2"; set_integrity_verdict "$3"' \
    _ "${BATS_TEST_DIRNAME}/../.." "${root}" "$1"
}

@test "the integrity line reports the last recorded verdict and any tracked change since" {
  local row name verdict touch want
  local -a rows=(
    "no verdict recorded|||[INTEGRITY] not checked yet"
    "clean verdict|0||[INTEGRITY] clean at the last check"
    "findings recorded|3||[INTEGRITY] 3 finding(s) at the last check"
    "check could not run|unread||[INTEGRITY] the last check could not run"
    "tracked file changed after the verdict|0|hooks/hook-a.sh|1 tracked file(s) changed since"
    "target settings.json changed after the verdict|0|../home/.claude/settings.json|1 tracked file(s) changed since"
  )
  mkdir -p "${FAKE_HOME}/.claude" && printf '{}\n' >"${FAKE_HOME}/.claude/settings.json"
  for row in "${rows[@]}"; do
    IFS='|' read -r name verdict touch want <<<"${row}"
    if ga_guard_path "${FAKE_HOME}"; then rm -rf -- "${FAKE_HOME:?}/.glass-atrium/data"; fi
    [[ -z "${verdict}" ]] || record_integrity_verdict "${verdict}"
    # ctime has one-second grain on some filesystems: step past the verdict's second before the change
    [[ -z "${touch}" ]] || { sleep 1; touch -t 209901010000 "${SANDBOX}/ga/${touch}"; }
    run_hook
    [[ "${status}" -eq 0 && "${output}" == *"${want}"* ]] || {
      echo "${name}: status ${status}, no '${want}' in: $(printf '%s\n' "${output}" | grep -F '[INTEGRITY]')"
      return 1
    }
  done
}

@test "an edited tracked file back-dated with touch is still named as changed since" {
  mkdir -p "${FAKE_HOME}/.claude" && printf '{}\n' >"${FAKE_HOME}/.claude/settings.json"
  record_integrity_verdict 0
  sleep 1
  printf 'exit 1\n' >"${SANDBOX}/ga/hooks/hook-a.sh"
  touch -t 200001010000 "${SANDBOX}/ga/hooks/hook-a.sh" "${SANDBOX}/ga/hooks"
  run_hook
  [[ "${status}" -eq 0 && "${output}" == *"tracked file(s) changed since"* ]] || {
    echo "status ${status}: $(printf '%s\n' "${output}" | grep -F '[INTEGRITY]')"
    return 1
  }
}

@test "a verdict re-dated past its recorded stamp reads as re-dated, never clean" {
  mkdir -p "${FAKE_HOME}/.claude" && printf '{}\n' >"${FAKE_HOME}/.claude/settings.json"
  record_integrity_verdict 0
  touch -t 209901010000 "${FAKE_HOME}/.glass-atrium/data/integrity/last-verdict"
  run_hook
  [[ "${status}" -eq 0 && "${output}" == *"[INTEGRITY] the verdict file was re-dated"* && "${output}" != *"clean at the last check"* ]] || {
    echo "status ${status}: $(printf '%s\n' "${output}" | grep -F '[INTEGRITY]')"
    return 1
  }
}
