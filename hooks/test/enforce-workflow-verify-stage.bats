#!/usr/bin/env bats
# enforce-workflow-verify-stage.bats — Bats suite for the PreToolUse(Workflow) static
#   [AGENT-COMPOSITION] declaration gate. The gate REPLACED the prior shape-inference machinery with a
#   comment-canonical [AGENT-COMPOSITION] declaration block that the hook consistency-checks against the
#   code — roles are DECLARED by the author, not GUESSED from layout. This suite pins the declaration
#   contract:
#   presence (block-nodecl), grammar (block-grammar), the DEV hard-gate (block-noverifydev), the
#   zero-reviewer hard guarantee (block-norev — survives the upstream form), the consistency checks
#   (a block-declspawn / b + b' block-undecl / c block-computed / d block-order / e block-upstream),
#   the retained entry / size-est / docroute gates, and the accepted honor-system floor (a lying
#   declaration passes).
#
# Decision channel: exit 0 on every path; PASS vs warning = the stderr `] WARNING (` line (assert_outcome).
# Input is the real PreToolUse(Workflow) envelope: {"tool_name":"Workflow",
#   "tool_input":{"script":"<js>"}}, built with jq so arbitrary quotes/parens in the script body are
#   escaped safely. WORKFLOW_GATE_FIRED_LOG is redirected to a temp path so the trace never touches the
#   live runtime log.
#
# BASH GATING SEMANTICS (load-bearing, measured — bats 1.13.0 on both legs, so bash is the variable,
#   not bats): @test bodies run under errexit, but a mid-body bare `[[ ... ]]` / `(( ... ))` is inert
#   on macOS bash 3.2.57 and GATES on CI's bash 5.3.9. Every assertion below is therefore written
#   `[[ ... ]] || return 1` so it gates on both legs regardless of position (`return` runs in the
#   test-body function scope → fails the test immediately). Never leave a bare intermediate `[[ ]]`.

bats_require_minimum_version 1.5.0

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
HOOK_SH="${HOOKS_DIR}/enforce-workflow-verify-stage.sh"
CORPUS_DIR="${BATS_TEST_DIRNAME}/corpus"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "enforce-workflow-verify-stage.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  TRACE_LOG="${BATS_TEST_TMPDIR}/workflow-gate-fired.log"
  # Refused loopback port → the trailing advisories' monitor reads fail open; no fixture reaches the live monitor.
  export WORKFLOW_GATE_MONITOR_URL="http://127.0.0.1:9/api/clauded-docs"
}

# Drive the hook with a Workflow envelope wrapping $1 (the JS script string).
# jq -n --arg escapes the script body; the trace log is sandboxed to the temp dir.
run_hook() {
  run bash -c '
    script="$1"; hook="$2"; trace="$3"
    payload="$(jq -n --arg s "${script}" '\''{tool_name:"Workflow",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | WORKFLOW_GATE_FIRED_LOG="${trace}" bash "${hook}"
  ' _ "${1}" "${HOOK_SH}" "${TRACE_LOG}"
}

# Drive the hook with a corpus FILE ($1 = path) via jq --rawfile so the exact bytes are the script.
run_hook_file() {
  run bash -c '
    file="$1"; hook="$2"; trace="$3"
    payload="$(jq -n --rawfile s "${file}" '\''{tool_name:"Workflow",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | WORKFLOW_GATE_FIRED_LOG="${trace}" bash "${hook}"
  ' _ "${1}" "${HOOK_SH}" "${TRACE_LOG}"
}

# Drive the hook in OFFLINE --lint mode with $1 (raw script text) on stdin — no JSON envelope.
run_lint() {
  run bash -c '
    script="$1"; hook="$2"; trace="$3"
    printf "%s" "${script}" | WORKFLOW_GATE_FIRED_LOG="${trace}" bash "${hook}" --lint
  ' _ "${1}" "${HOOK_SH}" "${TRACE_LOG}"
}

# Drive --lint with a FILE arg ($1 = path).
run_lint_file() {
  run bash -c '
    file="$1"; hook="$2"; trace="$3"
    WORKFLOW_GATE_FIRED_LOG="${trace}" bash "${hook}" --lint "${file}"
  ' _ "${1}" "${HOOK_SH}" "${TRACE_LOG}"
}

# DIRECT-INVOCATION siblings (P6). The four helpers above drive the hook through a `bash <hook>`
# prefix, which bypasses the exec bit — not admitted for NEW assertions. These invoke the hook AS a
# command so the shebang + exec bit are exercised; the existing helpers keep their form and the
# pre-existing tests stay untouched.
run_hook_exec() {
  run bash -c '
    script="$1"; hook="$2"; trace="$3"
    payload="$(jq -n --arg s "${script}" '\''{tool_name:"Workflow",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | WORKFLOW_GATE_FIRED_LOG="${trace}" "${hook}"
  ' _ "${1}" "${HOOK_SH}" "${TRACE_LOG}"
}

run_lint_exec() {
  run bash -c '
    script="$1"; hook="$2"; trace="$3"
    printf "%s" "${script}" | WORKFLOW_GATE_FIRED_LOG="${trace}" "${hook}" --lint
  ' _ "${1}" "${HOOK_SH}" "${TRACE_LOG}"
}

# firing-trace tag assertion — verdict=<tag> recorded on the most recent firing.
assert_trace() { grep -q "verdict=${1}" "${TRACE_LOG}"; }

# trace-line count assertion — the offline --lint path must write ZERO trace lines (side-effect-free).
assert_trace_empty() { [[ ! -s "${TRACE_LOG}" ]]; }

# Shared docroute assertion tails — status + "doc-routing leak" stderr pair combined into ONE
# command so they gate as the final command (or via `|| return 1`).
assert_docroute_pass() { [[ "${status}" -eq 0 && ! "${output}" =~ "doc-routing leak" ]]; }
assert_docroute_warn() { [[ "${status}" -eq 0 && "${output}" == *"] WARNING (doc-routing leak)"* ]]; }

# Outcome assertion — the hook exits 0 on every path, so pass vs warn is whether a WARNING line printed.
assert_outcome() {
  local outcome=pass
  [[ "${output}" == *"] WARNING ("* ]] && outcome=warn
  [[ "${status}" -eq 0 && "${outcome}" == "${1}" ]]
}

# A recognized plan-reference token — every DEV-spawning PASS fixture needs one (or an [ENTRY-CLASS]
# token) to clear the entry-miss gate.
PLAN_REF="clauded-docs/100"
# A recognized [SIZE-EST] delegation-size self-attestation token — every DEV PASS fixture under
# ENTRY_OK needs one to clear the size-attestation gate.
SIZE_EST="[SIZE-EST] bundles=1 tool_uses~=10"

# Canonical in-script Stage-2 verify-team declaration (reviewer + EXACTLY ONE dev type). Prepended to
# a fixture as a real /* */ block comment (the string-literal guard keeps a string-resident copy inert).
DECL_TEAM='/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */'

# =====================================================================================================
# SECTION A — fail-open / tooling gates (no DEV spawn, no declaration needed → PASS).
# =====================================================================================================

@test "failopen: empty script → PASS (nothing to inspect) + pass-noscript trace" {
  run_hook ""
  assert_outcome pass || return 1
  assert_trace pass-noscript || return 1
}

@test "failopen: non-Workflow tool_name → PASS (out of scope)" {
  run bash -c '
    printf "%s" "{\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"/tmp/x\"}}" | WORKFLOW_GATE_FIRED_LOG="$2" bash "$1"
  ' _ "${HOOK_SH}" "${TRACE_LOG}"
  assert_outcome pass || return 1
}

@test "failopen: garbage non-JSON stdin → PASS (jq fails, fail-open)" {
  run bash -c '
    printf "%s" "not json at all <<<" | WORKFLOW_GATE_FIRED_LOG="$2" bash "$1"
  ' _ "${HOOK_SH}" "${TRACE_LOG}"
  assert_outcome pass || return 1
}

# VERDICT-PLUMBING TRAP (runtime half): a python-side verdict token missing from the bash enumerated
# case silently falls to the `*)` default → PASS. Pinning an UNKNOWN token → PASS makes the fail-open
# default explicit; the static set-equality test (section J) pins that no REAL token is missing.
@test "failopen: unknown helper verdict token → PASS (exit 0, enumerated-case default)" {
  local stub_dir
  stub_dir="${BATS_TEST_TMPDIR}/stub-bin"
  mkdir -p "${stub_dir}"
  printf '#!/usr/bin/env bash\nprintf "BLOCK_FUTURE\\nENTRY_OK\\n"\n' >"${stub_dir}/python3"
  chmod +x "${stub_dir}/python3"
  run bash -c '
    script="$1"; hook="$2"; trace="$3"; stub="$4"
    payload="$(jq -n --arg s "${script}" '\''{tool_name:"Workflow",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | PATH="${stub}:${PATH}" WORKFLOW_GATE_FIRED_LOG="${trace}" bash "${hook}"
  ' _ "pipeline(agent('glass-atrium-dev-nestjs',{goal:'implement'}))" "${HOOK_SH}" "${TRACE_LOG}" "${stub_dir}"
  assert_outcome pass || return 1
}

# TRACE PRUNE — firing log bounded to its line cap via an atomic sibling-temp swap
# observability only → neither the prune nor its failure alters a verdict or leaves a temp

# $1 = extra PATH prefix (may be empty). Seeds the trace log 12 lines deep, then fires once at cap 5.
run_hook_over_cap() {
  local i
  for ((i = 0; i < 12; i++)); do
    printf 'ts\ttool_name=Workflow\tverdict=pass\n' >>"${TRACE_LOG}"
  done
  run bash -c '
    script="$1"; hook="$2"; trace="$3"; prefix="$4"
    payload="$(jq -n --arg s "${script}" '\''{tool_name:"Workflow",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | PATH="${prefix}${PATH}" WORKFLOW_GATE_FIRED_LOG="${trace}" WORKFLOW_GATE_FIRED_LOG_CAP=5 bash "${hook}"
  ' _ "pipeline(agent('glass-atrium-intel-reporter',{goal:'write the report'}))" "${HOOK_SH}" "${TRACE_LOG}" "${1}"
}

@test "trace prune: a trace log over the line cap is bounded at or below the cap" {
  local after
  run_hook_over_cap ""
  assert_outcome pass || return 1
  after="$(grep -c '' "${TRACE_LOG}")"
  [[ "${after}" -le 5 ]] || {
    echo "expected the trace log bounded at or below cap 5, got ${after}" >&2
    return 1
  }
}

@test "trace prune: a failed swap leaves no prune temp beside the trace log" {
  local stub_dir="${BATS_TEST_TMPDIR}/stub-bin" mv_log="${BATS_TEST_TMPDIR}/mv-argv.log" leftovers
  mkdir -p "${stub_dir}"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >>"%s"\nexit 1\n' "${mv_log}" >"${stub_dir}/mv"
  chmod +x "${stub_dir}/mv"
  run_hook_over_cap "${stub_dir}:"
  assert_outcome pass || return 1
  grep -qF "${TRACE_LOG}.prune." "${mv_log}" || {
    echo "the prune never attempted its swap" >&2
    return 1
  }
  leftovers="$(find "${TRACE_LOG%/*}" -name "${TRACE_LOG##*/}.prune.*" | wc -l | tr -d ' ')"
  [[ "${leftovers}" == "0" ]] || {
    echo "prune temp left beside the trace log: ${leftovers}" >&2
    return 1
  }
}

# =====================================================================================================
# SECTION B — non-DEV exempt (no dev-* literal anywhere → Stage-2 exempt → PASS, no declaration needed).
# =====================================================================================================

@test "exempt: doc-only workflow (reporter + reviewer, no DEV) → PASS (Stage-2 exempt)" {
  run_hook "pipeline(agent('glass-atrium-intel-reporter',{goal:'doc'}), agent('glass-atrium-qa-code-reviewer',{goal:'review'}))"
  assert_outcome pass || return 1
}

@test "exempt: non-member intel-researcher alone → PASS (not a DEV spawn)" {
  run_hook "agent('glass-atrium-intel-researcher',{goal:'research only'})"
  assert_outcome pass || return 1
}

# F7 accepted-FN pin (KNOWN LIMITATION disclosure, hook header): a fully-COMPUTED agentType spawn
# (agentType resolved at runtime) with ZERO dev-* literals ANYWHERE is invisible to Tier A → the
# script reads as non-DEV → Stage-2 EXEMPT → PASS. Pre-existing Tier-A-blind blind spot, retained
# UNCHANGED by the declaration contract (accepted fail-open false-negative — a missed bypass beats a
# false BLOCK). If this ever starts warning, the disclosed accepted floor moved silently.
@test "exempt(F7 accepted-FN): computed agentType + ZERO dev literals anywhere → PASS (Tier-A blind spot)" {
  run_hook "log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
const chosen = pickAgent()
pipeline(agent('build it',{agentType: chosen}))"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# =====================================================================================================
# SECTION C — BLOCK_NODECL (missing declaration on a DEV workflow — presence parity with entry/size).
# =====================================================================================================

@test "nodecl: DEV workflow, NO declaration → BLOCK_NODECL (missing composition declaration)" {
  run_hook "log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome warn || return 1
  [[ "${output}" == *"missing composition declaration"* ]] || return 1
  assert_trace block-nodecl || return 1
}

# Presence parity: even a REAL in-script {qa, dev} verify pair does NOT satisfy the gate without the
# declaration block (the block is the mandatory self-attestation, like [ENTRY-CLASS] / [SIZE-EST]).
@test "nodecl: valid in-script verify pair but NO declaration → BLOCK_NODECL (absence warns)" {
  run_hook "parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'})), agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome warn || return 1
  assert_trace block-nodecl || return 1
}

# membership: dev-swift (a synced DEV_SET member) is recognized as a DEV spawn → no declaration →
# BLOCK_NODECL. Fails RED if dev-swift is ever dropped from the runtime DEV_SET roster.
@test "nodecl: dev-swift impl, no declaration → BLOCK_NODECL (synced DEV member recognized)" {
  run_hook "agent('glass-atrium-dev-swift',{goal:'implement the swift module'})"
  assert_outcome warn || return 1
  assert_trace block-nodecl || return 1
}

# One row: label|the trace field the double-quoted form owes|script, each @ standing for the quote of a name.
@test "name literal: a name in backticks is answered as the same name in double quotes" {
  local -a table=(
    "dev as the first argument, no declaration|verdict=block-nodecl|log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent(@glass-atrium-dev-nestjs@,{goal:'feasible'}))
agent(@glass-atrium-dev-nestjs@,{goal:'implement'})"
    "dev as agentType, no declaration|verdict=block-nodecl|log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('judge',{agentType:'glass-atrium-qa-code-reviewer'}),agent('feasible',{agentType:@glass-atrium-dev-nestjs@}))
agent('implement',{agentType:@glass-atrium-dev-nestjs@})"
    "reviewer of a declared team|verdict=pass|${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent(@glass-atrium-qa-code-reviewer@,{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
    "declared computed dev in a config array|verdict=pass|/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl-computed: glass-atrium-dev-python
[/AGENT-COMPOSITION] */
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
const BATCHES=[{id:'H1',agent:@glass-atrium-dev-python@}]
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
for (const b of BATCHES) agent(b.goal,{agentType:b.agent})"
    "declared computed dev of an upstream team|verdict=pass|/* [AGENT-COMPOSITION]
verify: upstream ${PLAN_REF}
impl-computed: glass-atrium-dev-python
[/AGENT-COMPOSITION] */
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
const BATCHES=[{id:'H1',agent:@glass-atrium-dev-python@}]
for (const b of BATCHES) agent(b.goal,{agentType:b.agent})
agent('glass-atrium-qa-code-reviewer',{goal:'final review'})"
    "review read with an empty fallback|advisory=review-fallback|${REVIEW_FALLBACK_PRE}
const sx = await agent(@glass-atrium-sec-guard@, {goal:'read the diff'})
const items = sx ? tagged(sx) : []
await agent('glass-atrium-dev-nestjs', {goal:'fix ' + items.length})"
    "analysis spawn with no schema|advisory=completion-channel:schema-absent|agent(@glass-atrium-intel-researcher@,{goal:'read the sources'})"
    "doc agent with a local target|verdict=block-docroute|agent(@glass-atrium-intel-reporter@,{goal:'save the report as ~/reports/q3.md'})"
  )
  local row label owed script double backtick dq='"' bt='`'
  for row in "${table[@]}"; do
    label="${row%%|*}" row="${row#*|}"
    owed="${row%%|*}" script="${row#*|}"
    : >"${TRACE_LOG}"
    run_hook "${script//@/${dq}}"
    run_hook "${script//@/${bt}}"
    double="$(sed -n 1p "${TRACE_LOG}" | cut -f2-)"
    backtick="$(sed -n 2p "${TRACE_LOG}" | cut -f2-)"
    [[ "${double}" == *"${owed}"* ]] || {
      echo "${label}: double quotes gave ${double}"
      return 1
    }
    [[ "${backtick}" == "${double}" ]] || {
      echo "${label}: backticks gave ${backtick}, double quotes ${double}"
      return 1
    }
  done
}

# Markdown in a quoted prompt puts backticks round a name the script never spawns, and a name with a
# placeholder exists only at run time: neither may open the DEV checks or satisfy one of them.
@test "name literal: a markdown mention or a name with a placeholder is no agent name" {
  local computed_team="/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl-computed: glass-atrium-dev-python
[/AGENT-COMPOSITION] */
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')"
  local mention="parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'ask \`glass-atrium-dev-python\` later"
  local -a table=(
    "dev mentioned to a researcher|verdict=pass dev=no|agent('glass-atrium-intel-researcher',{goal:\"read how \`glass-atrium-dev-shell\` works\"})"
    "analysis agent mentioned as a spawn field|verdict=pass advisory=none|log(\"a spawn sets agentType: \`glass-atrium-intel-researcher\` itself\")"
    "doc agent mentioned beside a local target|verdict=pass dev=no|agent('glass-atrium-intel-researcher',{goal:'save the notes as ~/reports/q3.md for \`glass-atrium-intel-reporter\` to read'})"
    "dev name with a placeholder|verdict=pass dev=no|agent(\`glass-atrium-dev-shell\${suffix}\`,{goal:'implement'})"
    "reviewer mentioned, never spawned|verdict=block-norev dev=yes|${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
agent('glass-atrium-dev-nestjs',{goal:'hand the diff to \`glass-atrium-qa-code-reviewer\` later'})"
    "reviewer mentioned as a spawn field in both kinds of quotes, never spawned|verdict=block-declspawn dev=yes|${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
agent('glass-atrium-dev-nestjs',{goal:\"judge the plan; the next step sets agentType: \`'glass-atrium-qa-code-reviewer'\` itself\"})
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
    "computed dev mentioned, absent from the data|verdict=block-computed dev=yes|${computed_team}
${mention}'}))"
    "computed dev mentioned after a nested template with an apostrophe|verdict=block-computed dev=yes|${computed_team}
log(\`batch \${last ? \`the last, don't wait\` : \`\`}\`)
${mention}'}))"
    "computed dev mentioned after a nested template with a URL|verdict=block-computed dev=yes|${computed_team}
log(\`batch \${last ? \`see https://x.io/a\` : \`\`}
more text
\`)
${mention}'}))"
    "computed dev mentioned beside a URL, after a nested template with an apostrophe|verdict=block-computed dev=yes|${computed_team}
log(\`batch \${last ? \`the last, don't wait\` : \`\`}\`)
${mention}, see https://x.io/a'}))"
    "computed dev mentioned beside a URL, after a nested template behind a quoted brace|verdict=block-computed dev=yes|${computed_team}
log(\`batch \${last === '}' ? \`the last, don't wait\` : \`\`}\`)
${mention}, see https://x.io/a'}))"
    "computed dev mentioned after a regex with an apostrophe|verdict=block-computed dev=yes|${computed_team}
if (last) /'/.test(last)
${mention}'}))"
  )
  local row label owed field trace
  for row in "${table[@]}"; do
    label="${row%%|*}" row="${row#*|}"
    owed="${row%%|*}"
    : >"${TRACE_LOG}"
    run_hook "${row#*|}"
    trace=$'\t'"$(<"${TRACE_LOG}")"$'\t'
    for field in ${owed}; do
      [[ "${trace}" == *$'\t'"${field}"$'\t'* ]] || {
        echo "${label}: owed ${field}, got ${trace}"
        return 1
      }
    done
  done
}

# string-residency: a declaration whose ONLY sentinel pair sits inside a JS string literal is treated
# as ABSENT (the provenance guard keeps a worked example quoted into a prompt inert) → BLOCK_NODECL,
# and the stderr names string-residency + the /* */ fix.
@test "nodecl: sentinel pair ONLY inside a string literal → BLOCK_NODECL + string-residency note" {
  run_hook "const GOAL = \`The gate wants:
[AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-shell
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION]\`;
agent('glass-atrium-dev-shell',{goal:GOAL})"
  assert_outcome warn || return 1
  [[ "${output}" == *"missing composition declaration"* ]] || return 1
  [[ "${output}" == *"STRING-RESIDENCY"* ]] || return 1
  assert_trace block-nodecl || return 1
}

# =====================================================================================================
# SECTION D — BLOCK_GRAMMAR (malformed declaration — a DECIDABLE author error, distinct from ABSENCE).
#   Binding condition 1: the grammar-malformed verdict token (block-grammar) is explicitly enumerated
#   and DISTINCT from block-nodecl ("malformed" vs "missing" stderr). Each fixture carries a real
#   {qa, dev} spawn so the block is unambiguously the grammar verdict.
# =====================================================================================================

@test "grammar: unknown key → BLOCK_GRAMMAR (malformed composition declaration)" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
bogus: something
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  [[ "${output}" == *"malformed composition declaration"* ]] || return 1
  assert_trace block-grammar || return 1
}

@test "grammar: duplicate key → BLOCK_GRAMMAR" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
impl: glass-atrium-dev-react
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  assert_trace block-grammar || return 1
}

@test "grammar: unknown agent name → BLOCK_GRAMMAR (name not in runtime DEV_SET + reviewer literal)" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-bogus
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  assert_trace block-grammar || return 1
}

# Exact-shape pin: names in a verify clause MUST be comma-separated. A space-joined pair collapses to
# ONE token that is not in the runtime DEV_SET + reviewer literal → unknown name → BLOCK_GRAMMAR
# (the confusion the enriched authoring surfaces warn against).
@test "grammar: space-separated verify pair (no comma) → BLOCK_GRAMMAR (reads as one unknown name)" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  assert_trace block-grammar || return 1
}

@test "grammar: line without a known key + colon → BLOCK_GRAMMAR" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
this line has no key colon
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  assert_trace block-grammar || return 1
}

@test "grammar: unterminated block (open sentinel, no close) → BLOCK_GRAMMAR" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  assert_trace block-grammar || return 1
}

@test "grammar: 2+ comment-resident blocks → BLOCK_GRAMMAR (ambiguous authority)" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-react
impl: glass-atrium-dev-react
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  assert_trace block-grammar || return 1
}

@test "grammar: team-form verify naming 2+ dev types → BLOCK_GRAMMAR (Stage-2 team = exactly one dev)" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs, glass-atrium-dev-react
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  assert_trace block-grammar || return 1
}

@test "grammar: malformed upstream clause → BLOCK_GRAMMAR" {
  run_hook "/* [AGENT-COMPOSITION]
verify: upstream something-bogus
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
agent('glass-atrium-qa-code-reviewer',{goal:'r'});agent('glass-atrium-dev-shell',{goal:'i'})"
  assert_outcome warn || return 1
  assert_trace block-grammar || return 1
}

# Binding condition 1 (explicit): the malformed-declaration token is DISTINCT from missing-declaration
# — "malformed" and "missing" are different stderr causes on different trace tags, never conflated.
@test "grammar: malformed token DISTINCT from missing-declaration (binding condition 1)" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
bogus: x
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  [[ "${output}" == *"malformed composition declaration"* ]] || return 1
  [[ "${output}" != *"missing composition declaration"* ]] || return 1
  assert_trace block-grammar || return 1

  run_hook "parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  [[ "${output}" == *"missing composition declaration"* ]] || return 1
  [[ "${output}" != *"malformed composition declaration"* ]] || return 1
  assert_trace block-nodecl || return 1
}

# =====================================================================================================
# SECTION D2 — string-mask extraction scan (stolen-match regression family). The extraction BLANKS
#   string-masked chars to spaces BEFORE any sentinel scan: over RAW src a string-resident OPENING
#   sentinel would steal a non-greedy match through the REAL block's closer, and a genuine
#   declaration would be mis-read as unterminated (BLOCK_GRAMMAR). These fixtures pin
#   coexistence of string mentions WITH real blocks in every state.
# =====================================================================================================

# (i) A string-resident opening-sentinel mention BEFORE a valid comment block steals no match → PASS.
@test "extract(mask): string opening-sentinel mention BEFORE a valid comment block → PASS (stolen-match repair)" {
  run_hook "const NOTE = 'mentions the [AGENT-COMPOSITION] contract token in prose'
${DECL_TEAM}
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# (ii) A string-resident COMPLETE pair coexisting with a valid comment block stays inert → PASS (pin).
@test "extract(mask): string-resident COMPLETE pair before a valid comment block → PASS (pair stays inert)" {
  run_hook "const EXAMPLE = 'worked example: [AGENT-COMPOSITION] verify: qa, dev [/AGENT-COMPOSITION]'
${DECL_TEAM}
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# (iii) A string-only OPENING mention with NO real block anywhere is still ABSENT → BLOCK_NODECL
# (complements the complete-pair string-residency pin in SECTION C).
@test "extract(mask): string-resident OPENING mention only, NO real block → BLOCK_NODECL (mention inert)" {
  run_hook "const NOTE = 'the [AGENT-COMPOSITION] token appears only inside this string'
agent('glass-atrium-dev-shell',{goal:'implement'})"
  assert_outcome warn || return 1
  [[ "${output}" == *"missing composition declaration"* ]] || return 1
  assert_trace block-nodecl || return 1
}

# (iv) Duplicate-detection integrity: a string mention BETWEEN two real blocks must not steal a match that
# swallows block 2 and hides the duplicate → both real blocks are seen → duplicate.
@test "extract(mask): 2 real blocks with a string mention BETWEEN → BLOCK_GRAMMAR (duplicate not bypassed)" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
const NOTE = 'prose mentioning [AGENT-COMPOSITION] between two real blocks'
/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-react
impl: glass-atrium-dev-react
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  [[ "${output}" == *"malformed composition declaration"* ]] || return 1
  assert_trace block-grammar || return 1
}

# (v) Coexistence preserves genuine-unterminated detection: a string mention plus a REAL open sentinel
# with no closer still lands on unterminated → BLOCK_GRAMMAR.
@test "extract(mask): string mention + genuinely unterminated real block → BLOCK_GRAMMAR (unterminated kept)" {
  run_hook "const NOTE = 'prose mentioning [AGENT-COMPOSITION] ahead of a broken block'
/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  assert_trace block-grammar || return 1
}

# (vi) Companion-site pin (span-exact excision at body_only_src): under the upstream form, a string
# mention BEFORE the block must not let a raw-src COMPOSITION_RE.sub over-delete the plan-ref citation
# sitting BETWEEN them — only the real block span is excised, so the citation survives → PASS.
@test "extract(mask): upstream form, string mention before block, plan-ref cited between → PASS (span-exact excision)" {
  run_hook "const NOTE = 'prose mentioning [AGENT-COMPOSITION] before the declaration'
log('plan-ref: clauded-docs/3')
/* [AGENT-COMPOSITION]
verify: upstream clauded-docs/3
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
agent('glass-atrium-qa-code-reviewer',{goal:'final review'});agent('glass-atrium-dev-shell',{goal:'implement'})"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# =====================================================================================================
# SECTION E — BLOCK_NOVERIFYDEV (the Stage-2 DEV hard-gate lives in the grammar validator: a team-form
#   verify clause naming NO dev-* partner is rejected).
# =====================================================================================================

@test "noverifydev: reviewer-only verify team (no dev partner) → BLOCK_NOVERIFYDEV" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
agent('glass-atrium-qa-code-reviewer',{goal:'review'});agent('glass-atrium-dev-shell',{goal:'implement'})"
  assert_outcome warn || return 1
  [[ "${output}" == *"verify team lacks the DEV half"* ]] || return 1
  assert_trace block-noverifydev || return 1
}

# =====================================================================================================
# SECTION F — BLOCK_NOREV (zero-reviewer hard guarantee — evaluated INDEPENDENTLY of the declaration
#   form and SURVIVES the upstream form: a fake upstream line can NEVER delete reviewer presence).
# =====================================================================================================

@test "norev: DEV + valid declaration but NO reviewer spawn anywhere → BLOCK_NOREV" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: clauded-docs/7')
agent('glass-atrium-dev-nestjs',{goal:'implement, but NO reviewer spawned anywhere'})"
  assert_outcome warn || return 1
  assert_trace block-norev || return 1
}

# R1 pin: the upstream form + a DEV spawn + a MATCHING plan-ref + ZERO reviewer token → BLOCK_NOREV.
# The only cause of the block is the missing reviewer (plan-ref matches), proving upstream does NOT
# waive the zero-reviewer hard guarantee. Authored to FAIL against the sandbox prototype (which
# exited via the upstream PASS branch before the NOREV check).
@test "norev: upstream form + plan-ref + ZERO reviewer → BLOCK_NOREV (upstream never waives NOREV)" {
  run_hook "/* [AGENT-COMPOSITION]
verify: upstream clauded-docs/3
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: clauded-docs/3')
agent('glass-atrium-dev-shell',{goal:'implement per the verified plan'})"
  assert_outcome warn || return 1
  [[ "${output}" == *"does NOT waive it"* ]] || return 1
  assert_trace block-norev || return 1
}

# #26 pin: upstream form + a quote-bounded reviewer LITERAL that is a PROSE MENTION (Tier-A presence,
# but NOT a real Tier-B agent('reviewer',…)/agentType:'reviewer' spawn) + a matching plan-ref → the
# Tier-A NOREV check at :687 is satisfied by the quoted literal, but the upstream form must ADDITIONALLY
# require a real Tier-B reviewer spawn → BLOCK_NOREV: Tier-A presence alone would waive
# the real-reviewer guarantee.
@test "norev(#26): upstream form + reviewer PROSE-MENTION only (no real spawn) → BLOCK_NOREV" {
  run_hook "/* [AGENT-COMPOSITION]
verify: upstream clauded-docs/3
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: clauded-docs/3')
const REVIEWER_NOTE = 'glass-atrium-qa-code-reviewer'
agent('glass-atrium-dev-shell',{goal:'implement per the verified plan'})"
  assert_outcome warn || return 1
  assert_trace block-norev || return 1
}

# =====================================================================================================
# SECTION G — consistency checks a / b / b' / c / d / e (declaration falsified against code) + the
#   two PASS shapes (in-script team greedy binding; in-script team + impl-computed).
# =====================================================================================================

# (a) a declared literal role (verify team member or impl) has NO matching spawn-position token.
@test "consistency(a): declared verify-dev never spawned → BLOCK_DECLSPAWN" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-react
impl: glass-atrium-dev-react
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
agent('glass-atrium-qa-code-reviewer',{goal:'review'});agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome warn || return 1
  assert_trace block-declspawn || return 1
}

# Exact-shape pin: a declared verify-dev whose ONLY occurrence is a wrapper argument
# (robustAgent('type',…)) has no bare agent('type')/agentType:'type' spawn position — the lowercase
# agent( scan never matches the capital-A robustAgent( callee — so the declared type is un-spawned →
# BLOCK_DECLSPAWN. Fix is the opts agentType: literal or an impl-computed: declaration (see #45 robust
# PASS shape), NOT a validator change.
@test "consistency(a): declared verify-dev only as wrapper arg (robustAgent) → BLOCK_DECLSPAWN" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
async function robustAgent(agentType, opts) { return agent(opts.goal, { ...opts, agentType }).catch(() => null); }
agent('glass-atrium-qa-code-reviewer',{goal:'review'});robustAgent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome warn || return 1
  assert_trace block-declspawn || return 1
}

# (b) a real Tier-B dev spawn in the code is not covered by any declaration clause.
@test "consistency(b): undeclared Tier-B spawn → BLOCK_UNDECL" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})
agent('glass-atrium-dev-python',{goal:'also implement, UNDECLARED'})"
  assert_outcome warn || return 1
  assert_trace block-undecl || return 1
}

# (b') PROSE-MENTION sub-cause (binding condition 4): an exact-quoted dev-* name inside a goal/prose
# string (Tier-A hit, zero Tier-B spawns) is undeclared → BLOCK_UNDECL, and the stderr names the
# prose-mention case + its one-edit remediation.
@test "consistency(b' prose): quoted dev-* mention in a goal string, undeclared → BLOCK_UNDECL + PROSE-MENTION" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))
agent('glass-atrium-dev-nestjs',{goal:\"delegate to 'glass-atrium-dev-python' later\"})"
  assert_outcome warn || return 1
  [[ "${output}" == *"PROSE-MENTION"* ]] || return 1
  [[ "${output}" == *"ONE-EDIT"* ]] || return 1
  assert_trace block-undecl || return 1
}

# (b') CONFIG-ARRAY sub-cause (R3 closure): a dev literal parked in a config array (agent:'dev-*',
# Tier-A only, zero Tier-B spawn positions) that is undeclared → BLOCK_UNDECL. Authored to FAIL
# against the sandbox prototype (whose (b) iterated Tier-B only).
@test "consistency(b' config-array): undeclared config-array dev literal → BLOCK_UNDECL (R3 hole closed)" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
const BATCHES=[{id:'H1',agent:'glass-atrium-dev-python'}]
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome warn || return 1
  assert_trace block-undecl || return 1
}

# (c) a declared impl-computed type has NO Tier-A data-literal presence anywhere.
@test "consistency(c): declared impl-computed type absent from the data → BLOCK_COMPUTED" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl-computed: glass-atrium-dev-swift
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  assert_outcome warn || return 1
  assert_trace block-computed || return 1
}

# (d) a declared implementation dev textually precedes EVERY reviewer (ungated implementation).
@test "consistency(d): impl dev precedes all reviewers → BLOCK_ORDER" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-react
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
agent('glass-atrium-dev-react',{goal:'implement BEFORE any review (ungated)'})
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))"
  assert_outcome warn || return 1
  assert_trace block-order || return 1
}

# (e) an upstream clauded-docs/<N> clause whose id is NOT cited by a plan-ref token in the body (the
# reviewer IS present so NOREV passes → the block is unambiguously the upstream-citation verdict).
@test "consistency(e): upstream clause without a body plan-ref citation → BLOCK_UPSTREAM" {
  run_hook "/* [AGENT-COMPOSITION]
verify: upstream clauded-docs/9
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
agent('glass-atrium-qa-code-reviewer',{goal:'final review'});agent('glass-atrium-dev-shell',{goal:'implement'})"
  assert_outcome warn || return 1
  assert_trace block-upstream || return 1
}

# (e) the citation is the declared id itself: a longer id that starts with its digits names another plan.
@test "consistency(e): an upstream id is cited by that id alone, never by a longer id it starts" {
  local -a table=(
    "the same id ending a sentence, after a longer one|pass|clauded-docs/123, then clauded-docs/12."
    "a longer id only|block-upstream|clauded-docs/123"
  )
  local row label verdict
  for row in "${table[@]}"; do
    label="${row%%|*}" row="${row#*|}"
    verdict="${row%%|*}"
    : >"${TRACE_LOG}"
    run_hook "/* [AGENT-COMPOSITION]
verify: upstream clauded-docs/12
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${row#*|}')
agent('glass-atrium-qa-code-reviewer',{goal:'final review'});agent('glass-atrium-dev-shell',{goal:'implement'})"
    assert_trace "${verdict}" || {
      echo "${label}: owed ${verdict}, got $(cat "${TRACE_LOG}")"
      return 1
    }
  done
}

# PASS shape 1: canonical in-script {qa, dev-nestjs} verify pair gates a same-type dev-nestjs
# implementation via greedy-earliest dual-role binding (the first dev-nestjs = verify slot, the
# second = impl; the reviewer precedes it).
@test "consistency PASS: canonical in-script team, greedy dual-role binding → PASS" {
  run_hook "${DECL_TEAM}
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
agent('glass-atrium-intel-planner',{goal:'author plan'})
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement per verified plan'})"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# PASS shape 2: in-script team + a declared impl-computed config-array fan-out → PASS.
@test "consistency PASS: in-script team + impl-computed config-array → PASS" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl-computed: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
const CFG = [{ a: 'glass-atrium-dev-shell' }]
pipeline(CFG, (b) => agent('impl', { agentType: b.a }))"
  assert_outcome pass || return 1
}

# (a-count / #27) SAME-TYPE DUAL-ROLE with a SINGLE spawn, impl-first — the type is declared in BOTH
# verify: and impl: but has only ONE Tier-B spawn, so one declared role (verify partner OR impl) is
# provably unspawned. The greedy binding would absorb the lone spawn as the verify slot → zero impl
# positions → ordering check (d) vacuously passes (the bypass). The count facet of check (a) blocks it.
@test "consistency(a-count #27): same-type dual-role SINGLE spawn, impl-first → BLOCK_DECLSPAWN" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
agent('glass-atrium-dev-nestjs',{goal:'implement BEFORE review, the ONLY dual-role spawn'})
agent('glass-atrium-qa-code-reviewer',{goal:'review after'})"
  assert_outcome warn || return 1
  assert_trace block-declspawn || return 1
}

# (a-count / #27) REGRESSION GUARD — the HONEST dev-first-parallel dual-role team with TWO spawns of the
# type (verify slot + impl slot) must still PASS. Guards against a future positional 'fix' that would
# false-block a dev-* appearing textually before the reviewer inside the verify parallel.
@test "consistency(a-count #27): honest dev-first-parallel dual-role, 2 spawns → PASS" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
parallel(agent('glass-atrium-dev-nestjs',{goal:'feasible verdict'}),agent('glass-atrium-qa-code-reviewer',{goal:'judge'}))
agent('glass-atrium-dev-nestjs',{goal:'implement per verified plan'})"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# =====================================================================================================
# SECTION H — upstream form (waives the in-script pair-mapping + ordering ONLY).
# =====================================================================================================

@test "upstream: valid upstream + reviewer spawn + body plan-ref → PASS" {
  run_hook "/* [AGENT-COMPOSITION]
verify: upstream clauded-docs/3
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: clauded-docs/3')
agent('glass-atrium-qa-code-reviewer',{goal:'final review'});agent('glass-atrium-dev-shell',{goal:'implement'})"
  assert_outcome pass || return 1
}

# =====================================================================================================
# SECTION I — legacy red-team 3-fixture family (binding condition 2) + accepted honor-system floor.
#   The historically hardest shape (a stray audit reviewer + scattered impl devs, no genuine verify
#   pair) is pinned in ALL THREE declaration states so a future refactor cannot silently move the
#   trust boundary.
# =====================================================================================================

# (i) NO declaration → BLOCK_NODECL. Under 952e84a inference this shape blocked UNCONDITIONALLY; now
# absence is the block cause (presence parity).
@test "redteam(i): legacy shape, NO declaration → BLOCK_NODECL" {
  run_hook "log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
agent('glass-atrium-qa-code-reviewer',{goal:'standalone audit note, NOT a verify partner'})
const pad='filler stage padding '
agent('glass-atrium-dev-shell',{goal:'scattered impl 1'})
const pad2='filler stage padding '
agent('glass-atrium-dev-node',{goal:'scattered impl 2'})"
  assert_outcome warn || return 1
  assert_trace block-nodecl || return 1
}

# (ii) HONEST declaration — there is no genuine verify DEV to name, so the honest team clause is
# reviewer-only → the DEV hard-gate rejects it → BLOCK_NOVERIFYDEV (= DEV prototype adv4 intent).
@test "redteam(ii): legacy shape, HONEST reviewer-only verify → BLOCK_NOVERIFYDEV" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
agent('glass-atrium-qa-code-reviewer',{goal:'standalone audit note, NOT a verify partner'})
const pad='filler stage padding '
agent('glass-atrium-dev-shell',{goal:'scattered impl'})"
  assert_outcome warn || return 1
  [[ "${output}" == *"verify team lacks the DEV half"* ]] || return 1
  assert_trace block-noverifydev || return 1
}

# (iii) LYING declaration — an impl dev declared as the verify partner → greedy binding absorbs its
# first spawn as the verify slot, some reviewer precedes the impl slot, so it PASSES.
#
# ACCEPTED-FLOOR HONESTY PIN — R2 REGRESSION TRADE vs 952e84a (mirrors plan_verify_v2 / r2_verification):
# under the shipped 952e84a inference this red-team shape blocked UNCONDITIONALLY (the STANDING
# REJECTION — no token could clear it). Under the declaration contract the floor MOVES from
# "must restructure the code" to a "one-line lie", the SAME honor-system floor as [ENTRY-CLASS] /
# [SIZE-EST] / plan-ref. This is the user's explicit locked trade (contract items 2/6): a floor
# RELOCATION to honor-system, NOT a silent weakening. Ordering check (d) still mechanically blocks
# every variant where an impl dev precedes ALL reviewers.
@test "redteam(iii) accepted-floor: LYING declaration on the legacy shape → PASS (honor-system floor)" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-shell
impl: glass-atrium-dev-node
[/AGENT-COMPOSITION] */
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
agent('glass-atrium-qa-code-reviewer',{goal:'standalone audit note'})
const pad='filler stage padding '
agent('glass-atrium-dev-shell',{goal:'scattered impl 1, LIED as the verify dev'})
const pad2='filler stage padding '
agent('glass-atrium-dev-node',{goal:'scattered impl 2'})"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# =====================================================================================================
# SECTION I2 — JS REGEX-LITERAL LEXING (#29). strip_comments + _string_mask are regex-literal-aware so
#   a // (or a quote/backtick) INSIDE a regex literal is not mis-lexed as a comment/string — the mis-lex
#   otherwise blanks the rest of a source line (or desyncs string state) and false-BLOCKs a compliant
#   workflow. The regression guard (iv) proves a genuine //-commented reviewer is still stripped.
# =====================================================================================================

# (i) a regex literal /\/\//g whose inner // is no line comment: read as one it would blank the rest of
# the line (the reviewer + dev parallel spawn) → block-norev. With regex awareness the whole line
# survives → the reviewer spawn is seen → PASS.
@test "regex: /\\/\\//g before the reviewer spawn on the same line → PASS" {
  run_hook "${DECL_TEAM}
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
const norm = (s) => s.replace(/\/\//g, '/'); parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# (ii) a regex literal containing a backtick char-class /[\`]/ opens no template string: read as one it
# would pair with the real multi-line template's backticks and engulf the declaration block →
# block-nodecl. With regex awareness the backtick is regex content, the real template pairs
# correctly, and the declaration is extracted → PASS.
@test "regex: backtick char-class regex + multi-line template before the declaration → PASS" {
  run_hook "const RE = /[\`]/
const tpl = \`line1
line2\`
${DECL_TEAM}
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# (iii) a char-class regex /[/]/ (a slash INSIDE the character class) on a spawn-bearing line — the
# class-aware termination must not stop the regex at the inner slash. Reviewer spawn survives → PASS.
@test "regex(#29 iii): char-class regex /[/]/ on a spawn-bearing line → PASS" {
  run_hook "${DECL_TEAM}
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
const SEP = /[/]/; parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# (iv) REGRESSION GUARD — comment-stripping intent retained: a GENUINELY //-commented-out reviewer
# spawn (a real line comment, nxt char is a slash so it is NOT a regex) with no live reviewer still
# yields block-norev. The regex awareness must not swallow real line comments.
@test "regex(#29 iv): genuinely //-commented reviewer, no live reviewer → BLOCK_NOREV" {
  run_hook "${DECL_TEAM}
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
// agent('glass-atrium-qa-code-reviewer',{goal:'this reviewer spawn is commented out'})
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome warn || return 1
  assert_trace block-norev || return 1
}

# =====================================================================================================
# SECTION J — verdict plumbing (the VERDICT-PLUMBING TRAP: a python token missing from the bash case
#   silently PASSes). Static set-equality across the emit set / case arms + the ADR-2 allowlist scope.
# =====================================================================================================

@test "plumbing: python BLOCK_* emit set == bash case-arm set (no silent-PASS token)" {
  local py_tokens case_tokens
  py_tokens="$(grep -oE '"BLOCK_[A-Z_]+"' "${HOOK_SH}" | tr -d '"' | sort -u)"
  case_tokens="$(grep -oE 'BLOCK_[A-Z_]+\)' "${HOOK_SH}" | tr -d ')' | sort -u)"
  [[ -n "${py_tokens}" ]] || return 1
  [[ "${py_tokens}" == "${case_tokens}" ]] || {
    echo "MISMATCH: python=[${py_tokens}] case=[${case_tokens}]" >&2
    return 1
  }
}

# The new block-grammar tag is in the block_and_exit ADR-2 addendum allowlist (deliberate opt-IN);
# block-entry and block-sizeest stay EXCLUDED (they own their own entry guidance / are ENTRY_OK-only).
@test "plumbing: ADR-2 addendum allowlist includes block-grammar, excludes block-entry/block-sizeest" {
  local line
  line="$(grep 'addendum_allowed=true ;;' "${HOOK_SH}")"
  [[ "${line}" == *"block-grammar"* ]] || return 1
  [[ "${line}" != *"block-entry"* ]] || return 1
  [[ "${line}" != *"block-sizeest"* ]] || return 1
}

# =====================================================================================================
# SECTION K — BLOCK_ENTRY (entry-miss). Under the declaration contract the entry-miss channel fires
#   ONLY on a would-be-PASS DEV workflow (valid declaration + reviewer + consistent) that lacks a
#   plan-ref AND an [ENTRY-CLASS] token — an ENTRY_ADVISORY at a non-BLOCK verdict. Which texts are
#   a plan-ref: plan-reference-parity.bats.
# =====================================================================================================

@test "entry: valid declaration + verify pair, NO plan-ref NO token → BLOCK_ENTRY (entry-miss)" {
  run_hook "${DECL_TEAM}
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome warn || return 1
  [[ "${output}" =~ "entry-miss" ]] || return 1
  assert_trace block-entry || return 1
}

@test "entry: valid declaration + [ENTRY-CLASS] token → PASS (entry signal satisfied)" {
  run_hook "${DECL_TEAM}
log('${SIZE_EST}')
log('[ENTRY-CLASS] simple-task: trivial config edit')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  [[ ! "${output}" =~ "entry-miss" ]] || return 1
}

@test "entry: valid declaration + plan-ref → PASS (entry signal satisfied)" {
  run_hook "${DECL_TEAM}
log('${SIZE_EST}')
log('plan-ref: clauded-docs/4821')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  [[ ! "${output}" =~ "entry-miss" ]] || return 1
}

# A simple-task script with no plan-reference owes none of the other attestation tokens — no
# [AGENT-COMPOSITION], [SIZE-EST] or [SCOPE] check blocks or advises it; a plan-reference or a missing
# entry signal keeps every check.
@test "entry: only a simple-task script without a plan-reference waives the other attestation tokens" {
  local dev="agent('glass-atrium-dev-shell',{goal:'fix'});"
  local rows=(
    "simple-task, no other token|log('[ENTRY-CLASS] simple-task: one file');\n${dev}|pass|"
    "simple-task, malformed declaration and oversize [SIZE-EST]|/* [AGENT-COMPOSITION]\nverify: nobody\n[/AGENT-COMPOSITION] */\nlog('[ENTRY-CLASS] simple-task: one file');\nlog('[SIZE-EST] bundles=1 tool_uses~=99 — one file');\n${dev}|pass|"
    "plan-reference, no other token|log('plan-ref: clauded-docs/4821');\n${dev}|warn|WARNING"
    "plan-reference beside simple-task, no other token|log('plan-ref: clauded-docs/4821 [ENTRY-CLASS] simple-task: noise');\n${dev}|warn|WARNING"
    "neither entry signal|log('fix the thing');\n${dev}|warn|NEITHER a plan-reference"
  )
  local row name script want_status want_phrase
  for row in "${rows[@]}"; do
    IFS='|' read -r name script want_status want_phrase <<<"${row}"
    script="${script//'\n'/$'\n'}"
    run_hook "${script}"
    assert_outcome "${want_status}" || { echo "${name}: status ${status} -- ${output}"; return 1; }
    if [[ -z "${want_phrase}" ]]; then
      [[ "${output}" != *"scope declaration"* && "${output}" != *"[SIZE-EST] plausibility"* ]] \
        || { echo "${name}: expected no token advisory -- ${output}"; return 1; }
    else
      [[ "${output}" == *"${want_phrase}"* ]] || { echo "${name}: expected ${want_phrase} -- ${output}"; return 1; }
    fi
  done
}

# BLOCK_NODECL carries the entry addendum: a DEV workflow with NO declaration AND no entry signal
# lands on block-nodecl AND appends the entry-format addendum (both needs surfaced in one pass).
@test "entry: no declaration + no entry signal → BLOCK_NODECL WITH entry-format addendum" {
  run_hook "parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'})), agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome warn || return 1
  [[ "${output}" == *"missing composition declaration"* ]] || return 1
  [[ "${output}" == *"entry classification / plan-reference also required"* ]] || return 1
  [[ "${output}" == *"path (2) alone clears the warning above"* ]] || { echo "${output}"; return 1; }
  assert_trace block-nodecl || return 1
}

# =====================================================================================================
# SECTION L — BLOCK_SIZEEST (size-attestation miss — promoted at a would-be PASS under ENTRY_OK when
#   no [SIZE-EST] token is present; DEV-gated + ENTRY_OK-gated + raw-scanned).
# =====================================================================================================

@test "sizeest: valid declaration under ENTRY_OK, NO [SIZE-EST] → BLOCK_SIZEEST" {
  run_hook "${DECL_TEAM}
log('plan-ref: clauded-docs/55')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome warn || return 1
  [[ "${output}" == *"size-attestation miss"* ]] || return 1
  assert_trace block-sizeest || return 1
}

@test "sizeest: the miss remediation teaches the --lint --template DEV-mode token, units= key included" {
  run bash -c 'bash "$1" --lint --template' _ "${HOOK_SH}"
  local taught
  taught="$(printf '%s\n' "${output}" | sed -n "s/.*\(log('\[SIZE-EST\] [^']*tool_uses~=[^']*')\).*/\1/p")"
  [[ "${taught}" == "log('[SIZE-EST] units=N bundles=N tool_uses~=N — <1-line reason>')" ]] || {
    echo "template taught: ${taught}"
    return 1
  }
  run_hook "${DECL_TEAM}
log('plan-ref: clauded-docs/55')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  [[ "${output}" == *"size-attestation miss"*"${taught}"* ]] || {
    echo "${output}"
    return 1
  }
}

@test "sizeest: without a readable hook-utils.sh the template names the missing library, never an empty form" {
  mkdir -p "${BATS_TEST_TMPDIR}/hooks"
  cp "${HOOK_SH}" "${BATS_TEST_TMPDIR}/hooks/"
  run bash -c 'bash "$1" --lint --template' _ "${BATS_TEST_TMPDIR}/hooks/enforce-workflow-verify-stage.sh"
  [[ "${output}" != *"log('');"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"log('"*"${BATS_TEST_TMPDIR}/hooks/hook-utils.sh"*"');"* ]] || { echo "${output}"; return 1; }
}

@test "sizeest: valid declaration WITH [SIZE-EST] present → PASS" {
  run_hook "${DECL_TEAM}
log('plan-ref: clauded-docs/55')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"size-attestation miss"* ]] || return 1
}

@test "sizeest: [SIZE-EST] token inside a comment still counts → PASS (raw-scan)" {
  run_hook "${DECL_TEAM}
log('plan-ref: clauded-docs/55')
/* [SIZE-EST] bundles=3 tool_uses~=30 */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"size-attestation miss"* ]] || return 1
}

@test "sizeest: non-DEV doc workflow with NO [SIZE-EST] → PASS (DEV-gated)" {
  run_hook "pipeline(agent('glass-atrium-intel-reporter',{goal:'synthesize the findings'}), agent('glass-atrium-qa-code-reviewer',{goal:'review'}))"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"size-attestation miss"* ]] || return 1
}

# =====================================================================================================
# SECTION M — SECOND DETECTION PASS: doc-routing leak (weakest layer, string heuristic, fail-open).
#   Retained verbatim from the pre-declaration hook — docroute detection runs BEFORE the declaration
#   check, so a leak blocks a doc-agent workflow regardless of the declaration.
# =====================================================================================================

# One docroute fixture row: id|verdict|script. The script is the TRAILING field, split by parameter
# expansion rather than `read -r`, so a multi-line fixture survives intact. The id is echoed before the
# run so a failing row names itself in the bats output.
run_docroute_row() {
  local row="$1" id verdict script rest
  id="${row%%|*}"
  rest="${row#*|}"
  verdict="${rest%%|*}"
  script="${rest#*|}"
  echo "row=${id}"
  run_hook "${script}"
  case "${verdict}" in
    pass) assert_docroute_pass ;;
    block) assert_docroute_warn ;;
    *) echo "unknown verdict: ${verdict}" && return 1 ;;
  esac
}

# Every two-line docroute body collapsed into ONE table — each row is a distinct regular-expression
# alternative and every pre-collapse fixture survives as a data row (none dropped).
@test "docroute: verdict-and-goal fixture table (one row per alternative)" {
  local -a table=(
    "docroute: reporter spawn hardcodes local Target, no monitor POST → BLOCK|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'Target file: WRITE the report to ~/design-md-analysis/improvement-report.md then Write the markdown file'}))"
    "docroute: planner spawn mkdir -p then Write local path, no POST → BLOCK|block|pipeline(agent('glass-atrium-intel-planner',{goal:'mkdir -p \$HOME/reports && Write the plan markdown'}))"
    "docroute: same reporter spawn WITH a monitor-POST instruction → PASS|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'Target file: WRITE the report to ~/r.md then POST it to the monitor clauded-docs API'}))"
    "docroute: planner /tmp staging cat-piped into clauded-docs POST → PASS (staging is normal)|pass|pipeline(agent('glass-atrium-intel-planner',{goal:'Target file: /tmp/plan.md then curl POST /api/clauded-docs with html_body'}))"
    "docroute: non-doc non-DEV agent with a local path → PASS (unrelated, fail-open)|pass|pipeline(agent('glass-atrium-qa-code-reviewer',{goal:'Target file: ~/notes.md review it'}))"
    "docroute: doc agent spawn with NO hardcoded local path → PASS (fail-open)|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'synthesize the findings into a coherent document'}))"
    "docroute: local Target path inside a comment is comment-stripped → PASS (fail-open)|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'synthesize'}) /* Target file: ~/leak.md */)"
    # docroute runs BEFORE the declaration check, so a nested DEV verify-stage workflow with a leak still
    # blocks on the leak (independent pass), regardless of any declaration.
    "docroute: leak nested in a DEV verify-stage workflow → BLOCK (docroute pass runs first)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'Target file: WRITE to ~/r.md'}), parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-python',{goal:'feasible'})), agent('glass-atrium-dev-python',{goal:'implement'}))"
    # P0 asymmetric raw-scan: a commented monitor-POST routing note still suppresses the leak (raw-scanned
    # suppressor); a commented qa-reviewer / dev spawn still counts as absent (comment-stripped spawns).
    "docroute: commented monitor-POST note suppresses BLOCK_DOCROUTE → PASS (raw-scan suppressor)|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'Target file: WRITE the report to ~/r.md'}) /* route: POST to clauded-docs */)"
    # docroute destination-gate + [DOC-ROUTE] token semantics (retained regression set).
    "docroute-gate: edit-existing .md mention ('at' framing) → PASS|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'Update the existing document at ~/.glass-atrium/rules/x.md - revise section Y'}))"
    "docroute-gate: read-context .md reference, StructuredOutput deliverable → PASS|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'read ~/.glass-atrium/scoped/scope-dev.md for background; deliverable is StructuredOutput'}))"
    "docroute-gate: memory/progress checkpoint phrasings → PASS (left-boundary lookbehind) #1|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'save your progress notes to memory/progress-x.md'}))"
    "docroute-gate: memory/progress checkpoint phrasings → PASS (left-boundary lookbehind) #2|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'write your progress notes to memory/progress-x.md'}))"
    "docroute-gate: 'emit StructuredOutput summarizing <path>.md' → PASS (emit not a destination verb)|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'emit StructuredOutput summarizing ~/.glass-atrium/rules/x.md'}))"
    "docroute-gate: 'revise and save <path>.md in place' → PASS (no destination preposition)|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'revise and save ~/.glass-atrium/rules/x.md in place'}))"
    "docroute-token: raw .md stamp suppresses its stamped-path leak line → PASS|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'save the report to ~/reports/user-req.md'}))
log('[DOC-ROUTE] user-requested-local: ~/reports/user-req.md — user asked for a local md copy')"
    "docroute-token: stamped form inside a /* */ comment still suppresses (raw-scan) → PASS|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'save the report to ~/reports/user-req.md'}))
/* [DOC-ROUTE] user-requested-local: ~/reports/user-req.md — user asked for a local md copy */"
    "docroute-gate: 'store results under <path>.md' → BLOCK|block|pipeline(agent('glass-atrium-intel-planner',{goal:'store results under ~/reports/summary.md'}))"
    "docroute-gate: 'deliver the final HTML into <path>.html' → BLOCK (bare-path strength)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'deliver the final HTML into ~/exports/report.html'}))"
    "docroute-token: stamp for a DIFFERENT path never clears a separate leak → BLOCK (path-scoped)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'save the report to ~/reports/b.md'}))
log('[DOC-ROUTE] user-requested-local: ~/notes/a.md — user asked for a local note file')"
    "docroute-gate: A11 unit pair — singular 'Target file:' BLOCKs, plural 'Target files:' PASSes #1|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'Target file: ~/x.md'}))"
    "docroute-gate: A11 unit pair — singular 'Target file:' BLOCKs, plural 'Target files:' PASSes #2|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'Target files: ~/x.md'}))"
    # --- RETAINED docroute regression family (restored near-verbatim from 952e84a). These are doc-agent-
    # only fixtures (no DEV spawn) exercising the LOCAL_TARGET_RE / TOKEN_LINE_RE suppressor-precision
    # guards, which are byte-equivalent to 952e84a; they need NO declaration rewrite. The declaration
    # rework must NOT thin these safety-relevant pins (the silent 40→23 drop is the defect under repair).
    "docroute-gate: plural 'Target files:' 6-element edit-delegation header → PASS (A11 companion)|pass|pipeline(agent('glass-atrium-intel-planner',{goal:'Target files: ~/.glass-atrium/rules/x.md
Constraints: edit in place
Completion criteria: emit StructuredOutput'}))"
    "docroute-gate: output-as-noun 'Output Format Routing in <path>.md' → PASS ('in' excluded)|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'follow the Output Format Routing in ~/.glass-atrium/scoped/scope-report.md'}))"
    "docroute-gate: 'Persist nothing. Read <path>.md for context' → PASS (persist without destination)|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'Persist nothing. Read ~/.glass-atrium/rules/x.md for context'}))"
    "docroute-token: raw .html stamp suppresses the A4b bare-path line → PASS|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'deliver the dashboard into ~/exports/dash.html'}))
log('[DOC-ROUTE] user-requested-local: ~/exports/dash.html — user asked for a local dashboard file')"
    "docroute-token: 'Revise and save the doc to ~/project/README.md' + stamp → PASS (adapted A19c)|pass|pipeline(agent('glass-atrium-intel-reporter',{goal:'Revise and save the doc to ~/project/README.md'}))
log('[DOC-ROUTE] user-requested-local: ~/project/README.md — user asked to revise the repo README')"
    "docroute-gate: 'save the report as <path>.md' → BLOCK (A4a 'as')|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'save the report as ~/reports/q3.md'}))"
    "docroute-gate: verb-free 'Deliverable: <path>.html' noun header → BLOCK (A4b bare-path — .html noun-headers ride A4b)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'Deliverable: ~/reports/dash.html'}))"
    "docroute-gate: verb-free 'Deliverable: <path>.md' noun header → BLOCK (A4c .md branch)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'Deliverable: ~/reports/q3.md'}))"
    "docroute-gate: passive 'should end up at <path>.html' → BLOCK (A4b)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'the dashboard should end up at ~/reports/dash.html'}))"
    "docroute-gate: 'store the final deliverable at <path>.html' → BLOCK (A4b)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'store the final deliverable at ~/reports/final.html'}))"
    "docroute-gate: 'Target files: write everything to ~/x.md' → BLOCK (A3 residual catch under plural header)|block|pipeline(agent('glass-atrium-intel-planner',{goal:'Target files: write everything to ~/x.md'}))"
    "docroute-gate: 'Revise and save the doc to ~/project/README.md' WITHOUT token → BLOCK (adapted A19c)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'Revise and save the doc to ~/project/README.md'}))"
    "docroute-token: bare stamp without a path + real leak → BLOCK (path-after-colon required)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'save the finished report to ~/reports/q3.md'}))
log('[DOC-ROUTE] user-requested-local: — no path stamped')"
    "docroute-token: the degenerate '~' stamp + real leak on another line → BLOCK (concrete path required)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'save the report to ~/reports/b.md'}))
log('[DOC-ROUTE] user-requested-local: ~ — user asked')"
    "docroute-token: the degenerate '/' stamp + real leak on another line → BLOCK (concrete path required)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'save the report to ~/reports/b.md'}))
log('[DOC-ROUTE] user-requested-local: / — root stamp')"
    "docroute-token: the extensionless dir stamp '~/reports' + leak inside that dir → BLOCK (dot-extension required)|block|pipeline(agent('glass-atrium-intel-reporter',{goal:'save the report to ~/reports/b.md'}))
log('[DOC-ROUTE] user-requested-local: ~/reports — user asked for the reports dir')"
    # A /* */ block comment spanning from the stamp line onto a DIFFERENT spawn's leak line must NOT merge
    # the two source lines (strip_comments preserves newlines inside block comments) — the line-scoped
    # stamp suppressor may drop only its own line, so the second spawn's leak still BLOCKs.
    "docroute-token: block comment spans stamp line onto a different spawn's leak line → BLOCK (line identity)|block|log('[DOC-ROUTE] user-requested-local: ~/notes/a.md — user asked for a local note file') /* span
continues */ pipeline(agent('glass-atrium-intel-reporter',{goal:'save the report to ~/reports/b.md'}))"
  )
  local row
  for row in "${table[@]}"; do
    run_docroute_row "${row}" || return 1
  done
}


# docroute + a dev-* spawn + ENTRY_ADVISORY → BLOCK_DOCROUTE with the entry-format addendum (the
# addendum rides the block-docroute verdict via the ADR-2 allowlist). Fixture purity: NO clauded-docs
# token (would suppress docroute AND flip entry_marker).
@test "docroute: leak + dev-* spawn + ENTRY_ADVISORY → warning with entry-format addendum" {
  run_hook "pipeline(agent('glass-atrium-intel-reporter',{goal:'Target file: WRITE to ~/r.md'}), agent('glass-atrium-dev-nestjs',{goal:'implement'}))"
  assert_outcome warn || return 1
  [[ "${output}" == *"doc-routing leak"* ]] || return 1
  [[ "${output}" == *"entry classification / plan-reference also required"* ]] || return 1
  assert_trace block-docroute || return 1
}


@test "docroute: pure leak, NO dev-* spawn → warning, NO entry addendum (no spurious nudge)" {
  run_hook "pipeline(agent('glass-atrium-intel-reporter',{goal:'Target file: WRITE to ~/r.md'}))"
  assert_outcome warn || return 1
  [[ "${output}" == *"doc-routing leak"* ]] || return 1
  [[ "${output}" != *"entry classification / plan-reference also required"* ]] || return 1
}


@test "docroute-gate: 'save the finished report to <path>.md' → warning + stamp taught" {
  run_hook "pipeline(agent('glass-atrium-intel-reporter',{goal:'save the finished report to ~/reports/q3.md'}))"
  assert_docroute_warn || return 1
  [[ "${output}" == *"log('[DOC-ROUTE] user-requested-local: <path> — <1-line justification>')"* ]] || return 1
}


# =====================================================================================================
# SECTION N — RESILIENCE ADVISORY (advisory-only, never blocks). DEV PASS fixtures carry a valid
#   declaration + plan-ref + [SIZE-EST] so they reach the PASS verdict the advisory rides alongside.
# =====================================================================================================

@test "resilience: schema-mode DEV workflow, no robustAgent/catch → PASS + advisory fires" {
  run_hook "${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge with a schema-bound verdict'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  [[ "${output}" == *"ADVISORY (resilience"* ]] || return 1
}

@test "resilience: bare .catch present → PASS, NO advisory" {
  run_hook "${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge with schema'}).catch(()=>null),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (resilience"* ]] || return 1
}

@test "resilience: DEV workflow with NO schema token → PASS, NO advisory (schema-gated)" {
  run_hook "${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (resilience"* ]] || return 1
}

# DEV-GATE REMOVED (#widen): a non-DEV schema-mode fan-out (researcher/reporter) was the crashed-run
# class the advisory was widened to cover. It now FIRES on a bare schema site with no catch — exit 0
# (advisory NEVER blocks; the script is non-DEV → Stage-2 exempt → PASS verdict).
@test "resilience(#widen): non-DEV doc workflow with schema, no catch → PASS + advisory fires" {
  run_hook "pipeline(agent('glass-atrium-intel-reporter',{goal:'synthesize with a schema-shaped output'}), agent('glass-atrium-qa-code-reviewer',{goal:'review'}))"
  assert_outcome pass || return 1
  [[ "${output}" == *"ADVISORY (resilience"* ]] || return 1
}

# CUSTOM-WRAPPER FALSE-POSITIVE GUARD (qa-named): a bare agent({schema}) inside a CUSTOM-named wrapper
# (not literally robustAgent) whose OWN invocation is .catch-chained at the join is HANDLED → silent.
@test "resilience(guard): custom-named wrapper, bare agent({schema}), .catch-chained call → PASS, NO advisory" {
  run_hook "async function myWrap(t,o){ return agent(o.goal,{...o,agentType:t,schema:S}); }
const r = await parallel(items.map((i) => myWrap('glass-atrium-intel-reporter', mk(i)).catch(()=>null)))"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (resilience"* ]] || return 1
}

# GUARD COUNTERWEIGHT — the SAME custom wrapper whose invocation is NOT .catch-chained stays UNHANDLED
# → advisory fires (the guard suppresses only the genuinely-handled join, never a bare one).
@test "resilience(guard-neg): custom wrapper, invocation NOT catch-chained → PASS + advisory fires" {
  run_hook "async function myWrap(t,o){ return agent(o.goal,{...o,agentType:t,schema:S}); }
const r = await parallel(items.map((i) => myWrap('glass-atrium-intel-reporter', mk(i))))"
  assert_outcome pass || return 1
  [[ "${output}" == *"ADVISORY (resilience"* ]] || return 1
}

# Decoupling: a schema-mode DEV workflow whose declaration is valid but spawns NO reviewer → the
# advisory rides on stderr but the exit-2 cause is block-norev, never the advisory.
@test "resilience: schema DEV, valid decl, no reviewer → BLOCK_NOREV + advisory rides along" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
agent('glass-atrium-dev-nestjs',{goal:'implement with a schema output'})"
  assert_outcome warn || return 1
  [[ "${output}" == *"ADVISORY (resilience"* ]] || return 1
  assert_trace block-norev || return 1
}

# #45 per-site scan: ONE catch token ANYWHERE must not silence the advisory for the whole script.
# These pin the per-site classification: partially-wrapped fires; fully .catch-chained is silent;
# robustAgent-routed is silent.

# PARTIALLY WRAPPED — one schema site is .catch-chained (handled), another is bare (unhandled) → the
# advisory FIRES on the residual bare site.
@test "resilience(#45 partial): one .catch-chained schema site + one bare schema site → PASS + advisory fires" {
  run_hook "${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge with schema'}).catch(()=>null),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement with a schema output'})"
  assert_outcome pass || return 1
  [[ "${output}" == *"ADVISORY (resilience"* ]] || return 1
}

# FULLY INLINE .catch-CHAINED — every schema-mode site is .catch-chained → HANDLED → silent.
@test "resilience(#45 full-catch): every schema site .catch-chained → PASS, NO advisory" {
  run_hook "${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge with schema'}).catch(()=>null),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement with a schema output'}).catch(()=>null)"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (resilience"* ]] || return 1
}

# robustAgent-ROUTED — the schema spawn goes through the robustAgent wrapper (callee robustAgent, not
# agent), and the wrapper body inner agent() call carries no literal schema → NO unhandled agent-call
# site → silent. Declared impl-computed so the declaration is code-consistent (indirect spawn).
@test "resilience(#45 robust): schema work routed through robustAgent wrapper → PASS, NO advisory" {
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl-computed: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
async function robustAgent(agentType, opts) { return agent(opts.goal, { ...opts, agentType }).catch(() => null); }
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
robustAgent('glass-atrium-dev-nestjs', { goal: 'implement', schema: OutSchema })"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (resilience"* ]] || return 1
}

# ABSENT-VALUE ALIGNMENT — a key-position absent value disables schema mode, so the per-site scan reads
# it the same way the script-wide completion-channel values do. Before the alignment the two co-emitted
# at opposite polarity on this one fixture (spawns a schema-mode agent beside declares NO schema site).
@test "resilience(absent value): schema: undefined spawn → NO resilience advisory, no co-emission" {
  run_hook "await agent('glass-atrium-intel-reporter', { schema: undefined });"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (resilience"* ]] &&
    [[ "${output}" == *"ADVISORY (completion channel absent"* ]] || return 1
}

# =====================================================================================================
# SECTION N2 — ANALYSIS SIZE-ATTESTATION ADVISORY (advisory-only, never blocks; the parallel non-DEV
#   branch of [SIZE-EST], clauded-docs/279 D2). Fires on a schema-mode NON-DEV analysis/research/audit
#   spawn with NO [SIZE-EST] token. NON-DEV is exclusion-derived from the sync-gate-roster-fed DEV_SET
#   (never a second hardcoded list). The DEV BLOCK_SIZEEST exit-2 path stays UNCHANGED (dev_present
#   excludes a DEV workflow here — the DEV gate already models the same missing token). FAIL-OPEN.
# =====================================================================================================

# CORE PIN — a schema-mode non-DEV analysis fan-out (reporter + reviewer) with NO [SIZE-EST] nudges.
@test "analysis-size: non-DEV schema analysis workflow, NO [SIZE-EST] → PASS + analysis advisory fires" {
  run_hook "pipeline(agent('glass-atrium-intel-reporter',{goal:'synthesize with a schema-shaped output',schema:Out}), agent('glass-atrium-qa-code-reviewer',{goal:'review'}))"
  assert_outcome pass || return 1
  [[ "${output}" == *"ADVISORY (analysis size-attestation"* ]] || return 1
}

# ATTESTED — the analysis-mode [SIZE-EST] token silences the advisory (one token, two modes; D1).
@test "analysis-size: non-DEV schema analysis workflow WITH analysis [SIZE-EST] → PASS, NO advisory" {
  run_hook "log('[SIZE-EST] reads~=8 fields=2 effort=medium scope=allowlist')
pipeline(agent('glass-atrium-intel-reporter',{goal:'synthesize',schema:Out}), agent('glass-atrium-qa-code-reviewer',{goal:'review'}))"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (analysis size-attestation"* ]] || return 1
}

# SCHEMA-GATED (fail-open on a non-schema shape) — a non-DEV workflow with NO schema token is out of
# scope (the terminal-StructuredOutput failure class does not apply) → silent.
@test "analysis-size: non-DEV workflow with NO schema token → PASS, NO advisory (schema-gated)" {
  run_hook "pipeline(agent('glass-atrium-intel-reporter',{goal:'synthesize'}), agent('glass-atrium-qa-code-reviewer',{goal:'review'}))"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (analysis size-attestation"* ]] || return 1
}

# EXCLUSION-DERIVED ROSTER — a reviewer-only schema audit (non-DEV) is caught because the reviewer is
# not a DEV_SET member; no second hardcoded analysis list is consulted.
@test "analysis-size: reviewer-only schema audit, NO [SIZE-EST] → PASS + analysis advisory fires" {
  run_hook "agent('glass-atrium-qa-code-reviewer',{goal:'audit the whole tree',schema:Verdict})"
  assert_outcome pass || return 1
  [[ "${output}" == *"ADVISORY (analysis size-attestation"* ]] || return 1
}

# DEV PATH UNCHANGED (a) — a DEV workflow missing [SIZE-EST] still draws the BLOCK_SIZEEST warning
# and does NOT ALSO fire the analysis advisory (dev_present excludes it — no double-signal).
@test "analysis-size: DEV workflow schema, NO [SIZE-EST] → BLOCK_SIZEEST warning, NO analysis advisory" {
  run_hook "${DECL_TEAM}
log('plan-ref: clauded-docs/55')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge',schema:X}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome warn || return 1
  [[ "${output}" == *"size-attestation miss"* ]] || return 1
  [[ ! "${output}" == *"ADVISORY (analysis size-attestation"* ]] || return 1
  assert_trace block-sizeest || return 1
}

# DEV PATH UNCHANGED (b) — a DEV workflow WITH [SIZE-EST] passes and fires NO analysis advisory.
@test "analysis-size: DEV workflow WITH [SIZE-EST] → PASS, NO analysis advisory" {
  run_hook "${DECL_TEAM}
log('plan-ref: clauded-docs/55')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge',schema:X}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (analysis size-attestation"* ]] || return 1
}

# --lint --template teaches the analysis-mode [SIZE-EST] form (author self-attestation scaffold parity).
@test "analysis-size: --lint --template includes the analysis-mode [SIZE-EST] form" {
  run bash -c 'bash "$1" --lint --template' _ "${HOOK_SH}"
  assert_outcome pass || return 1
  [[ "${output}" == *"reads~=N fields=N effort="* ]] || return 1
}

# =====================================================================================================
# SECTION N3 — SCHEMA-CAP ADVISORY (presence-only, advisory-only, NEVER blocks). Three scoped rules
#   over a comment-stripped + string-masked operand: R1 a maxLength on a completion-block field, R2 a
#   maxLength/maxItems inside an `items` object literal, R3 a maxLength strictly between 64 and 300.
#   Fixtures are minimal NON-DEV scripts carrying no quoted DEV literal (P5) so the advisory is
#   exercised without entangling the entry / size-est / composition gates — the single exception is the
#   disarm-regression fixture, which is deliberately DEV-bearing. Every assertion invokes the hook
#   DIRECTLY as a command (P6).
# =====================================================================================================

# R1 — a cap on a completion-block field is an UNCONDITIONAL defect (the standing rule mandates the
# full multi-line block, so schema compliance and rule compliance are mutually exclusive at any cap).
@test "schema-cap(R1): maxLength on a completion_block property → PASS + schema-cap advisory fires" {
  run_hook_exec "const Out = { type: 'object', properties: { completion_block: { type: 'string', maxLength: 1200 } } };"
  assert_outcome pass || return 1
  [[ "${output}" == *"ADVISORY (schema-cap"* ]] || return 1
}

# R2 — a per-element cap inside an `items` object multiplies the constraint count (shrinking one
# element re-balances and overflows another): the non-converging shape that burns all five retries.
@test "schema-cap(R2): maxLength inside an items object → PASS + schema-cap advisory fires" {
  run_hook_exec "const Out = { type: 'object', properties: { findings: { type: 'array', items: { type: 'object', properties: { detail: { type: 'string', maxLength: 800 } } } } } };"
  assert_outcome pass || return 1
  [[ "${output}" == *"ADVISORY (schema-cap"* ]] || return 1
}

# R3 — a numeric maxLength strictly inside the 64/300 risk band (both edges exclusive).
@test "schema-cap(R3): maxLength value strictly between 64 and 300 → PASS + schema-cap advisory fires" {
  run_hook_exec "const Out = { type: 'object', properties: { summary: { type: 'string', maxLength: 260 } } };"
  assert_outcome pass || return 1
  [[ "${output}" == *"ADVISORY (schema-cap"* ]] || return 1
}

# PUBLISHED NON-FLAGS — a short-token cap, a generous non-completion non-item cap, and a top-level
# array item-count cap are all deliberate misses. Regression guard: like any non-firing assertion this
# passes trivially at 02e7d9e, which is inherent to a negative assertion rather than a defect.
@test "schema-cap(non-flag): low cap / generous cap / top-level maxItems → PASS, NO advisory" {
  run_hook_exec "const Out = { type: 'object', properties: { verdict: { type: 'string', maxLength: 40 } } };"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (schema-cap"* ]] || return 1
  run_hook_exec "const Out = { type: 'object', properties: { notes: { type: 'string', maxLength: 500 } } };"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (schema-cap"* ]] || return 1
  run_hook_exec "const Out = { type: 'object', properties: { findings: { type: 'array', maxItems: 8, items: { type: 'object' } } } };"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (schema-cap"* ]] || return 1
}

# OPERAND PIN — cap words quoted in a delegation goal template literal and in a shorthand type
# descriptor are INERT (string-masked), and a cap inside a // comment is INERT (comment-stripped).
# The repository's own canonical skeletons carry all three shapes, so a raw scan would fire on every
# copy-verbatim workflow.
# Regression guard, same negative-assertion note as above.
@test "schema-cap(operand): canonical-skeleton cap prose in a template literal + comment → PASS, NO advisory" {
  local skeleton
  skeleton=$'// retry cannot hit the same maxLength/shape validator; keep { detail: { maxLength: 120 } } out of it\nconst AnalysisSchema = { findings: \'string(maxLength)\', completion_block: \'string\' };\nconst g = `RETRY — respect every maxLength/maxItems cap; the example { completion_block: { maxLength: 600 } } is illustrative only`;'
  run_hook_exec "${skeleton}"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (schema-cap"* ]] || return 1
}

# SEAM ARITY PIN (source-structural, NOT behavioural). The fail-open fallback literal must gain the new
# silent token in LOCKSTEP with the helper's emit routine and the shell-side read group. A black-box
# fixture CANNOT see a stale literal: the reads are pre-seeded to their silent defaults and the group
# swallows EOF, so a stale 4-token literal and a correct 5-token one are byte-identical in observable
# behaviour. Each arity is counted SPAN-SCOPED (the whole-file equivalence is accidental and would rot).
@test "schema-cap(seam): fail-open literal carries the silent token; emit/literal/read arities are equal" {
  local literal_line emit_n literal_n read_n
  literal_line="$(grep -F "helper_out=\$'PASS" "${HOOK_SH}")"
  [[ "${literal_line}" == *"SCHEMA_CAP_SILENT"* ]] || {
    echo "SEAM: fail-open fallback literal lacks SCHEMA_CAP_SILENT: ${literal_line}" >&2
    return 1
  }
  emit_n="$(awk 'index($0,"def emit(")==1{f=1;next} f&&index($0,"sys.exit(0)"){print n+0;exit} f&&index($0,"print(")>0{n++}' "${HOOK_SH}")"
  literal_n="$(printf '%s' "${literal_line}" | grep -o '\\n' | grep -c . )"
  literal_n=$((literal_n + 1))
  read_n="$(awk 'index($0,"IFS= read -r verdict"){f=1} f&&index($0,"IFS= read -r"){n++} f&&index($0,"helper_out}\""){print n+0;exit}' "${HOOK_SH}")"
  [[ "${emit_n}" -eq "${literal_n}" && "${literal_n}" -eq "${read_n}" ]] || {
    echo "SEAM ARITY DRIFT: emit=${emit_n} literal=${literal_n} read=${read_n}" >&2
    return 1
  }
}

# NO-SPURIOUS-ADVISORY REGRESSION GUARD (retained separately from the arity pin above, which is the
# real lockstep assertion): a verdict helper producing NO output falls open to PASS and must stay
# silent — the flag defaults to SILENT on every fail-open path.
@test "schema-cap(failopen): verdict helper produces no output → PASS, NO schema-cap advisory" {
  local stub_dir
  stub_dir="${BATS_TEST_TMPDIR}/stub-bin-cap"
  mkdir -p "${stub_dir}"
  printf '#!/usr/bin/env bash\nexit 0\n' >"${stub_dir}/python3"
  chmod +x "${stub_dir}/python3"
  run bash -c '
    script="$1"; hook="$2"; trace="$3"; stub="$4"
    payload="$(jq -n --arg s "${script}" '\''{tool_name:"Workflow",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | PATH="${stub}:${PATH}" WORKFLOW_GATE_FIRED_LOG="${trace}" "${hook}"
  ' _ "const Out = { properties: { completion_block: { maxLength: 600 } } };" "${HOOK_SH}" "${TRACE_LOG}" "${stub_dir}"
  assert_outcome pass || return 1
  [[ ! "${output}" == *"ADVISORY (schema-cap"* ]] || return 1
}

# DISARM REGRESSION GUARD — the ONE test that catches a scan failure silently converting a warning into
# a fail-open PASS. A DEV-bearing script with NO composition declaration must STILL warn, and the
# advisory must ride along on that warning (the printers sit before both the entry-miss check and the
# verdict case dispatch, so an advisory rides ANY verdict without touching the exit code).
@test "schema-cap(disarm): flagged cap + missing declaration on a DEV workflow → warning AND advisory" {
  run_hook_exec "const Out = { type: 'object', properties: { completion_block: { type: 'string', maxLength: 600 } } };
agent('glass-atrium-dev-nestjs',{goal:'implement',schema:Out})"
  assert_outcome warn || return 1
  [[ "${output}" == *"ADVISORY (schema-cap"* ]] || return 1
  [[ "${output}" == *"missing composition declaration"* ]] || return 1
  assert_trace block-nodecl || return 1
}

# ADVISORY TEXT SHIPS COMPLETE (P7) — a named one-edit remediation per rule plus the published
# non-flag list, so a firing is actionable and adjudicable as printed.
@test "schema-cap(text): advisory names all three rules, their one-edit fixes, and the non-flag list" {
  run_hook_exec "const Out = { type: 'object', properties: { completion_block: { type: 'string', maxLength: 1200 } } };"
  assert_outcome pass || return 1
  [[ "${output}" == *"(R1)"* && "${output}" == *"(R2)"* && "${output}" == *"(R3)"* ]] || return 1
  [[ "${output}" == *"DROP the cap"* ]] || return 1
  [[ "${output}" == *"single top-level item-count cap"* ]] || return 1
  [[ "${output}" == *"realistic worst case"* ]] || return 1
  [[ "${output}" == *"DELIBERATE NON-FLAGS"* ]] || return 1
}

# LINT PARITY — the offline preview surfaces the same advisory and stays side-effect-free (zero trace).
@test "schema-cap(lint): capped script previewed via --lint → advisory, exit 0, zero trace" {
  run_lint_exec "const Out = { type: 'object', properties: { completion_block: { type: 'string', maxLength: 900 } } };"
  assert_outcome pass || return 1
  [[ "${output}" == *"ADVISORY (schema-cap"* ]] || return 1
  assert_trace_empty || return 1
}

# =====================================================================================================
# SECTION N4 — REVIEW-FALLBACK ADVISORY (advisory-only, NEVER blocks). A reviewer / sec-guard read that
#   falls back to an empty value through a conditional, with a DEV spawn after it and no `!<var>` stop
#   in between, lets the build run unreviewed. Fixtures carry every attestation token, so each row is a
#   PASS and only the advisory line differs.
# =====================================================================================================

REVIEW_FALLBACK_PRE="${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
log('[SCOPE] files=src/app.ts')
log('[PLAN-CLOSE] deferred: the release script')
await parallel(agent('glass-atrium-qa-code-reviewer',{goal:'verify the plan'}), agent('glass-atrium-dev-nestjs',{goal:'judge feasibility'}))"

@test "review fallback: an empty fallback on a review read before a DEV spawn draws the advisory" {
  local -a names=(
    "ternary on a sec-guard agent() read"
    "|| on a member of a reviewer read through a wrapper agentType"
    "?? on a review() helper read"
  )
  local -a bodies=(
    "const sx = await agent('glass-atrium-sec-guard', {goal:'read the diff for secrets'})
const items = sx ? tagged(sx) : []
await agent('glass-atrium-dev-nestjs', {goal:'fix ' + items.join(', ')})"
    "const rv = await robustAgent('review', {agentType:'glass-atrium-qa-code-reviewer', goal:'review the diff'})
const findings = rv?.findings || []
await agent('glass-atrium-dev-nestjs', {goal:'address ' + findings.length})"
    "const verdict = await review('the diff')
const notes = verdict ?? []
await agent('glass-atrium-dev-nestjs', {goal:'apply ' + notes.length})"
  )
  local i
  for i in "${!names[@]}"; do
    : >"${TRACE_LOG}"
    run_hook "${REVIEW_FALLBACK_PRE}
${bodies[i]}"
    assert_outcome pass || {
      echo "row=${names[i]}: ${output}"
      return 1
    }
    [[ "${output}" == *"ADVISORY (review fallback, non-blocking)"* ]] || {
      echo "row=${names[i]}: ${output}"
      return 1
    }
    grep -q 'advisory=[^[:space:]]*review-fallback' "${TRACE_LOG}" || {
      echo "row=${names[i]}"
      cat "${TRACE_LOG}"
      return 1
    }
  done
}

@test "review fallback: a stop on the empty read, no later DEV spawn, a non-review read or a quoted fallback stay silent" {
  local -a names=(
    "explicit if-not return before the fallback"
    "fallback used for logging after a braced stop"
    "fallback after the last DEV spawn"
    "fallback on a non-review agent read"
    "fallback shape quoted inside a string literal"
  )
  local -a bodies=(
    "const sx = await agent('glass-atrium-sec-guard', {goal:'read the diff'})
if (!sx) return { status: 'blocked', reason: 'sec read empty' }
const items = sx ? tagged(sx) : []
await agent('glass-atrium-dev-nestjs', {goal:'fix ' + items.length})"
    "const sx = await agent('glass-atrium-sec-guard', {goal:'read the diff'})
if (!sx) {
  log('sec read returned nothing')
  return null
}
log('findings: ' + (sx.findings ?? []).length)
await agent('glass-atrium-dev-nestjs', {goal:'fix the findings'})"
    "await agent('glass-atrium-dev-nestjs', {goal:'implement'})
const sx = await agent('glass-atrium-sec-guard', {goal:'read the result'})
const items = sx ? tagged(sx) : []
log('sec findings: ' + items.length)"
    "const plan = await agent('glass-atrium-intel-planner', {goal:'list the steps'})
const steps = plan ? plan.steps : []
await agent('glass-atrium-dev-nestjs', {goal:'implement ' + steps.length})"
    "const sx = await agent('glass-atrium-sec-guard', {goal:'read the diff'})
log('never write sx ? tagged(sx) : [] or sx || [] in a script')
await agent('glass-atrium-dev-nestjs', {goal:'implement'})"
  )
  local i
  for i in "${!names[@]}"; do
    run_hook "${REVIEW_FALLBACK_PRE}
${bodies[i]}"
    assert_outcome pass || {
      echo "row=${names[i]}: ${output}"
      return 1
    }
    [[ "${output}" != *"ADVISORY (review fallback"* ]] || {
      echo "row=${names[i]}: ${output}"
      return 1
    }
  done
}

@test "review fallback: --lint previews the advisory, exits 0 and writes no trace" {
  run_lint_exec "${REVIEW_FALLBACK_PRE}
const sx = await agent('glass-atrium-sec-guard', {goal:'read the diff'})
const items = sx ? tagged(sx) : []
await agent('glass-atrium-dev-nestjs', {goal:'fix ' + items.length})"
  assert_outcome pass || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"ADVISORY (review fallback, non-blocking)"* ]] || {
    echo "${output}"
    return 1
  }
  assert_trace_empty
}

# =====================================================================================================
# SECTION N5 — UNITS ADVISORY (advisory-only, NEVER blocks). One work-unit per DEV spawn by default: a
#   [SIZE-EST] line declaring units= above 1, on any spawn of the script, is nudged. The key is optional,
#   so its absence stays silent, as does a simple-task entry or a script with no DEV spawn.
# =====================================================================================================

UNITS_PRE="${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('[SCOPE] files=src/app.ts')
log('[PLAN-CLOSE] deferred: the release script')
await parallel(agent('glass-atrium-qa-code-reviewer',{goal:'verify the plan'}), agent('glass-atrium-dev-nestjs',{goal:'judge feasibility'}))"
UNITS_IMPL="await agent('glass-atrium-dev-nestjs', {goal:'implement'})"

@test "units: the largest units= above 1 on any [SIZE-EST] line draws the advisory" {
  local -a names=(
    "units=3 on the only [SIZE-EST]"
    "a later spawn's units=2 after a units=1 one"
  )
  local -a sizes=(
    "log('[SIZE-EST] units=3 bundles=1 tool_uses~=20 — three fixes')"
    "log('[SIZE-EST] units=1 bundles=1 tool_uses~=8 — verify')
log('[SIZE-EST] bundles=1 units=2 tool_uses~=12 — two tiny files')"
  )
  local -a wants=(3 2)
  local i
  for i in "${!names[@]}"; do
    : >"${TRACE_LOG}"
    run_hook "${UNITS_PRE}
${sizes[i]}
${UNITS_IMPL}"
    assert_outcome pass || {
      echo "row=${names[i]}: ${output}"
      return 1
    }
    [[ "${output}" == *"ADVISORY (units, non-blocking)"*"carries units=${wants[i]} work-units"*"may share a spawn"* ]] || {
      echo "row=${names[i]}: ${output}"
      return 1
    }
    grep -qE 'advisory=([^[:space:]]*,)?units(,|[[:space:]]|$)' "${TRACE_LOG}" || {
      echo "row=${names[i]}"
      cat "${TRACE_LOG}"
      return 1
    }
  done
}

@test "units: one unit, an absent key, a key off the token line, a simple-task entry or no DEV spawn stay silent" {
  local -a names=(
    "units=1"
    "key absent"
    "units= on a line without the token"
    "simple-task entry declaring units=3"
    "no DEV spawn"
  )
  local -a scripts=(
    "${UNITS_PRE}
log('[SIZE-EST] units=1 bundles=1 tool_uses~=8 — one fix')
${UNITS_IMPL}"
    "${UNITS_PRE}
log('${SIZE_EST}')
${UNITS_IMPL}"
    "${UNITS_PRE}
log('${SIZE_EST}')
log('the old brief said units=4')
${UNITS_IMPL}"
    "log('[ENTRY-CLASS] simple-task: one file')
log('[SIZE-EST] units=3 bundles=1 tool_uses~=9 — three files')
${UNITS_IMPL}"
    "log('[SIZE-EST] units=3 reads~=10 fields=2 effort=medium scope=bounded — three reads')
await agent('glass-atrium-intel-reporter', {goal:'summarize'})"
  )
  local i
  for i in "${!names[@]}"; do
    run_hook "${scripts[i]}"
    assert_outcome pass || {
      echo "row=${names[i]}: ${output}"
      return 1
    }
    [[ "${output}" != *"work-units"* ]] || {
      echo "row=${names[i]}: ${output}"
      return 1
    }
  done
}

@test "units: --lint previews the advisory, exits 0 and writes no trace" {
  run_lint_exec "${UNITS_PRE}
log('[SIZE-EST] units=4 bundles=1 tool_uses~=30 — four fixes')
${UNITS_IMPL}"
  assert_outcome pass || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"ADVISORY (units, non-blocking)"*"carries units=4 work-units"* ]] || {
    echo "${output}"
    return 1
  }
  assert_trace_empty
}

# =====================================================================================================
# SECTION O — CORPUS (T8): the 3 undeclared originals are missing-declaration BLOCK pins; the 4
#   declared variants (both declaration forms) are PASS pins. The real archived scripts are the
#   durable regression anchor.
# =====================================================================================================

# One corpus row: file|outcome|trace. The trace log is truncated per row so the tag assertion is scoped
# to this row's firing, and the file name is echoed first so a failing row names itself.
run_corpus_row() {
  local row="$1" file want tag rest
  file="${row%%|*}"
  rest="${row#*|}"
  want="${rest%%|*}"
  tag="${rest#*|}"
  echo "row=${file}"
  : >"${TRACE_LOG}"
  run_hook_file "${CORPUS_DIR}/${file}"
  assert_outcome "${want}" && assert_trace "${tag}"
}

# file|exit|trace triples. The 3 undeclared originals are missing-declaration BLOCK pins; the 4
# declared variants cover BOTH declaration forms (upstream and in-script team), so the corpus is not
# a single-path one. passed_9599_resubmit.js blocks despite its name — a naming artifact of commit
# 054e59f, recorded at its observed behaviour and NOT a regression.
@test "corpus: archived-script fixture table (file, outcome, trace)" {
  local -a table=(
    "blocked_9599.js|warn|block-nodecl"
    "blocked_7938.js|warn|block-nodecl"
    "passed_9599_resubmit.js|warn|block-nodecl"
    "variant_A.js|pass|pass"
    "variant_B.js|pass|pass"
    "variant_resubmit.js|pass|pass"
    "variant_team.js|pass|pass"
  )
  local row
  for row in "${table[@]}"; do
    run_corpus_row "${row}" || return 1
  done
}

# =====================================================================================================
# SECTION P0 — OFFLINE --lint mode (the verified prevention). --lint reuses the IDENTICAL verdict helper
#   + dispatch, so the previewed verdict == the gate verdict BY CONSTRUCTION. These pin: (1) verdict/exit
#   PARITY across the 5 warning shapes + a passing form (lint exit 1 exactly where the hook warns); (2) the
#   side-effect-free contract (zero trace lines written); (3) --lint --template exits 0, contains both
#   declaration forms, and writes zero trace; (4) file-arg and stdin lint modes agree.
# =====================================================================================================

# (1) + (2): --lint exits 1 exactly where the envelope path prints a cause WARNING (which still exits 0),
# AND --lint writes zero trace lines (the LINT_MODE emit_trace guard).
@test "lint(parity+side-effect-free): 5 warning shapes + 1 pass form → lint exit 1 iff the hook warns, zero trace" {
  local pass_form="${DECL_TEAM}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  local nodecl="agent('glass-atrium-dev-shell',{goal:'implement'})"
  local grammar="/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
bogus: x
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  local norev="/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: clauded-docs/7')
agent('glass-atrium-dev-nestjs',{goal:'no reviewer spawned'})"
  local noverifydev="/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
agent('glass-atrium-qa-code-reviewer',{goal:'r'});agent('glass-atrium-dev-shell',{goal:'i'})"
  local undecl="/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})
agent('glass-atrium-dev-python',{goal:'undeclared'})"
  local shapes=("${pass_form}" "${nodecl}" "${grammar}" "${norev}" "${noverifydev}" "${undecl}")
  local s expected_lint lint_status
  for s in "${shapes[@]}"; do
    run_hook "${s}"
    [[ "${status}" -eq 0 ]] || { echo "hook exit ${status} for: ${s}" >&2; return 1; }
    expected_lint=0
    [[ "${output}" == *"] WARNING ("* ]] && expected_lint=1
    : >"${TRACE_LOG}"
    run_lint "${s}"
    lint_status="${status}"
    [[ "${lint_status}" -eq "${expected_lint}" ]] || {
      echo "LINT PARITY MISMATCH: expected lint=${expected_lint} got ${lint_status} for: ${s}" >&2
      return 1
    }
    assert_trace_empty || {
      echo "LINT WROTE A TRACE LINE (must be side-effect-free) for: ${s}" >&2
      return 1
    }
  done
}

# (3): --lint --template exits 0, teaches BOTH declaration forms, and writes zero trace.
@test "lint(template): --lint --template → exit 0, both declaration forms, zero trace" {
  : >"${TRACE_LOG}"
  run bash -c '
    hook="$1"; trace="$2"
    WORKFLOW_GATE_FIRED_LOG="${trace}" bash "${hook}" --lint --template
  ' _ "${HOOK_SH}" "${TRACE_LOG}"
  assert_outcome pass || return 1
  [[ "${output}" == *"verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs"* ]] || return 1
  [[ "${output}" == *"verify: upstream clauded-docs/<N>"* ]] || return 1
  [[ "${output}" == *"[SIZE-EST]"* ]] || return 1
  assert_trace_empty || return 1
}

# (3b): the --template scaffold is code-consistent — pasted into a minimal DEV script it clears the gate.
@test "lint(template): the printed [AGENT-COMPOSITION] scaffold pasted into a DEV script → PASS" {
  run bash -c '
    hook="$1"; trace="$2"
    WORKFLOW_GATE_FIRED_LOG="${trace}" bash "${hook}" --lint --template
  ' _ "${HOOK_SH}" "${TRACE_LOG}"
  local decl
  decl="$(printf '%s\n' "${output}" | awk '/\/\* \[AGENT-COMPOSITION\]/{grab=1} grab{print} /\[\/AGENT-COMPOSITION\] \*\//{if(grab)exit}')"
  [[ "${decl}" == *"[AGENT-COMPOSITION]"* ]] || return 1
  run_hook "${decl}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
}

# (4): file-arg and stdin --lint modes agree on the verdict (both read RAW script text).
@test "lint(file==stdin): file-arg and stdin lint modes agree on exit code" {
  local script="agent('glass-atrium-dev-shell',{goal:'implement, no declaration'})"
  local f="${BATS_TEST_TMPDIR}/lint_in.js"
  printf '%s' "${script}" >"${f}"
  run_lint "${script}"
  local stdin_status="${status}"
  run_lint_file "${f}"
  [[ "${status}" -eq "${stdin_status}" ]] || return 1
  [[ "${status}" -eq 1 && "${output}" == *"] WARNING ("* ]] || { echo "status ${status} -- ${output}"; return 1; }
}

# (5): an EXPLICIT file arg that is missing/unreadable must fail LOUD — exit 2 + stderr naming the
# path — NOT swallow the read error into an empty script that reads as a clean exit 0.
@test "lint(file-missing): --lint with a nonexistent path → exit 2, stderr names the path" {
  local missing="${BATS_TEST_TMPDIR}/does_not_exist.js"
  run_lint_file "${missing}"
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${output}" == *"cannot read ${missing}"* ]] || return 1
}

# (6): a read that fails partway must fail LOUD too — a cut-off text is never linted as the whole script.
@test "lint(read-fails): a file or stdin whose read ends in an error → exit 2, never a verdict on part of it" {
  local script="agent('glass-atrium-dev-shell',{goal:'implement, no declaration'})"
  local f="${BATS_TEST_TMPDIR}/lint_in.js" bin="${BATS_TEST_TMPDIR}/bin"
  printf '%s' "${script}" >"${f}"
  mkdir -p "${bin}"
  # hands on every byte, then fails
  printf '#!/bin/sh\ncat\nexit 1\n' >"${bin}/tr"
  chmod +x "${bin}/tr"
  PATH="${bin}:${PATH}" run_lint_file "${f}"
  [[ "${status}" -eq 2 && "${output}" == *"cannot read ${f}"* && "${output}" != *"WARNING ("* ]] \
    || { echo "file, filter fails: ${status} -- ${output}"; return 1; }
  PATH="${bin}:${PATH}" run_lint "${script}"
  [[ "${status}" -eq 2 && "${output}" == *"cannot read stdin"* && "${output}" != *"WARNING ("* ]] \
    || { echo "stdin, filter fails: ${status} -- ${output}"; return 1; }
  run_lint_file "${BATS_TEST_TMPDIR}"
  [[ "${status}" -eq 2 && "${output}" == *"cannot read ${BATS_TEST_TMPDIR}"* ]] \
    || { echo "a directory: ${status} -- ${output}"; return 1; }
}

# =====================================================================================================
# SECTION P — recalibrated whole-suite ground-truth cross-tab (safety net). Every listed fixture is
#   asserted against its declaration-contract ground-truth exit code; the BLOCK-intent rows prove 0
#   BLOCK-intent fixtures pass (no bypass regression), the PASS-intent rows prove no over-blocking.
# =====================================================================================================

@test "cross-tab: every fixture yields its declaration-contract ground-truth exit (0 BLOCK-intent PASS)" {
  local cases=(
    # --- pass-intent ---
    "pass::"
    "pass::pipeline(agent('glass-atrium-intel-reporter',{goal:'doc'}), agent('glass-atrium-qa-code-reviewer',{goal:'review'}))"
    "pass::agent('glass-atrium-intel-researcher',{goal:'research only'})"
    "pass::${DECL_TEAM}
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
    # upstream PASS (reviewer + body plan-ref)
    "pass::/* [AGENT-COMPOSITION]
verify: upstream clauded-docs/3
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: clauded-docs/3')
agent('glass-atrium-qa-code-reviewer',{goal:'final review'});agent('glass-atrium-dev-shell',{goal:'implement'})"
    # lying accepted-floor PASS
    "pass::/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-shell
impl: glass-atrium-dev-node
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
agent('glass-atrium-qa-code-reviewer',{goal:'audit'})
agent('glass-atrium-dev-shell',{goal:'impl1 lied as verify'})
agent('glass-atrium-dev-node',{goal:'impl2'})"
    # --- warn-intent ---
    "warn::log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
    "warn::agent('glass-atrium-dev-swift',{goal:'implement the swift module'})"
    "warn::/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
bogus: x
[/AGENT-COMPOSITION] */
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
    "warn::/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
agent('glass-atrium-qa-code-reviewer',{goal:'r'});agent('glass-atrium-dev-shell',{goal:'i'})"
    "warn::/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: clauded-docs/7')
agent('glass-atrium-dev-nestjs',{goal:'no reviewer spawned'})"
    "warn::/* [AGENT-COMPOSITION]
verify: upstream clauded-docs/3
impl: glass-atrium-dev-shell
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: clauded-docs/3')
agent('glass-atrium-dev-shell',{goal:'implement, ZERO reviewer'})"
    "warn::/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-react
impl: glass-atrium-dev-react
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
agent('glass-atrium-qa-code-reviewer',{goal:'r'});agent('glass-atrium-dev-nestjs',{goal:'i'})"
    "warn::/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-react
[/AGENT-COMPOSITION] */
log('${SIZE_EST}')
log('plan-ref: ${PLAN_REF}')
agent('glass-atrium-dev-react',{goal:'impl before review'})
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'}))"
  )
  local entry expected script
  for entry in "${cases[@]}"; do
    expected="${entry%%::*}"
    script="${entry#*::}"
    run_hook "${script}"
    assert_outcome "${expected}" || {
      echo "CROSS-TAB REGRESSION: expected ${expected}, got ${status} for: ${script}" >&2
      return 1
    }
  done
}

# =====================================================================================================
# SECTION Q — self-consistency drift guards (T5 stderr scaffold · T11 skill skeletons). These pin the
#   AUTHOR-FACING worked examples (the hook's own stderr scaffold + the skill's copy-verbatim
#   skeletons) as LOAD-BEARING: if either drifts to a shape the gate would reject, the
#   paste-then-validate check fails RED.
# =====================================================================================================

SKILL_MD="${BATS_TEST_DIRNAME}/../../skills/glass-atrium-ops-orchestrator.md"

# T5 acceptance: the worked [AGENT-COMPOSITION] scaffold the BLOCK_NODECL stderr teaches, extracted
# verbatim and pasted into a minimal matching DEV script, must itself clear the gate (exit 0). The
# stderr example is the author's only repair channel — a drift to an invalid grammar fails RED here.
@test "self-consistency(T5): BLOCK_NODECL stderr scaffold pasted into a DEV script → PASS" {
  run_hook "parallel(agent('glass-atrium-qa-code-reviewer',{goal:'j'}),agent('glass-atrium-dev-nestjs',{goal:'f'})), agent('glass-atrium-dev-nestjs',{goal:'i'})"
  assert_outcome warn || return 1
  [[ "${output}" == *"missing composition declaration"* ]] || return 1
  local decl
  decl="$(printf '%s\n' "${output}" | awk '/\/\* \[AGENT-COMPOSITION\]/{grab=1} grab{print} /\[\/AGENT-COMPOSITION\] \*\//{if(grab)exit}')"
  [[ "${decl}" == *"[AGENT-COMPOSITION]"* ]] || return 1
  run_hook "${decl}
log('plan-ref: ${PLAN_REF}')
log('${SIZE_EST}')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
  assert_outcome pass || return 1
  assert_trace pass || return 1
}

# T11 acceptance: every copy-verbatim skeleton in the ops-orchestrator skill carrying an
# [AGENT-COMPOSITION] block, extracted WHOLE and submitted to the hook AS a script, must exit 0 — the
# skeletons authors copy-paste MUST clear the gate they teach. Fails RED if a skeleton drifts to a
# declaration↔code-inconsistent shape (the DECL_TEAM / variant_team.js drift-guard gap the reviewer
# flagged). Each fence is written to a temp .js and fed through run_hook_file (exact bytes).
@test "self-consistency(T11): each skill skeleton declaration fence → PASS" {
  # A pin target that VANISHED is the most complete form of the drift this suite exists to
  # catch, and `skip` is exactly the wrong answer to it: bats scores a skip as `ok` and the run
  # still exits 0, so a deleted or moved pin target would make this suite go quiet and green.
  # Every path below is one the repository always ships, so its absence is drift and FAILS.
  [[ -f "${SKILL_MD}" ]] || {
    printf 'skill file absent: %s — the repository always ships it, so this is drift, not an optional dependency\n' \
      "${SKILL_MD}" >&2
    return 1
  }
  local outdir="${BATS_TEST_TMPDIR}/skill-fences"
  mkdir -p "${outdir}"
  awk -v dir="${outdir}" '
    /^[[:space:]]*```js/ { infence = 1; buf = ""; hasdecl = 0; next }
    /^[[:space:]]*```[[:space:]]*$/ {
      if (infence) {
        if (hasdecl) { n++; f = dir "/fence_" n ".js"; printf "%s", buf > f; close(f) }
        infence = 0
      }
      next
    }
    infence { buf = buf $0 "\n"; if ($0 ~ /\[AGENT-COMPOSITION\]/) hasdecl = 1 }
    END { print n + 0 }
  ' "${SKILL_MD}" >"${outdir}/.count"
  local count
  count="$(cat "${outdir}/.count")"
  [[ "${count}" -ge 3 ]] || {
    echo "expected >=3 declaration-bearing skill skeletons, found ${count}" >&2
    return 1
  }
  local i
  for ((i = 1; i <= count; i++)); do
    run_hook_file "${outdir}/fence_${i}.js"
    [[ "${status}" -eq 0 ]] || {
      echo "SKILL SKELETON ${i} did NOT PASS (exit ${status})" >&2
      return 1
    }
  done
}
