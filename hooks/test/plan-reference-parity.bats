#!/usr/bin/env bats
# plan-reference-parity.bats — the one rule three hooks share for "does this text name a plan":
#   hooks/enforce-verification-gate.sh     → references_plan  (the prompt of an Agent spawn)
#   hooks/enforce-workflow-verify-stage.sh → has_plan_ref     (the script of a Workflow)
#   hooks/validate-scope-drift.sh          → PLAN_REF_ERE     (the delegation behind an edit)
# Two are grep patterns, one is a one-pass reader, so they cannot be compared by eye. One table drives
# all three through their hooks. In the gates a DEV spawn whose only entry signal is the row's text
# passes the entry check when the text is a reference, and draws the entry-miss warning when it only
# looks like one. A shape added to one hook needs its row here, and the row fails until all have it.
#
# Hermetic: a refused loopback port for the monitor, data and trace files in the test's temp dir.

bats_require_minimum_version 1.5.0

HOOKS_DIR="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  export HOOK_DATA_DIR="${BATS_TEST_TMPDIR}/data"
  mkdir -p "${HOOK_DATA_DIR}"
  export VGATE_MONITOR_URL="http://127.0.0.1:9/api/clauded-docs"
  export VGATE_FIRED_LOG="${BATS_TEST_TMPDIR}/verification-gate-fired.log"
  export WORKTREE_LOCK_DIR="${BATS_TEST_TMPDIR}/worktree-locks"
  export WORKFLOW_GATE_MONITOR_URL="http://127.0.0.1:9/api/clauded-docs"
  export WORKFLOW_GATE_FIRED_LOG="${BATS_TEST_TMPDIR}/workflow-gate-fired.log"
  export SCOPE_DRIFT_MONITOR_URL="http://127.0.0.1:9/api/clauded-docs"
  export SCOPE_DRIFT_CACHE_DIR="${BATS_TEST_TMPDIR}/scope-drift-cache"
  SCOPE_DRIFT_HOME="${BATS_TEST_TMPDIR}/home"
  SCOPE_DRIFT_TRANSCRIPTS="${SCOPE_DRIFT_HOME}/.claude/projects/p1/sess-test-001/subagents"
  mkdir -p "${SCOPE_DRIFT_CACHE_DIR}" "${SCOPE_DRIFT_TRANSCRIPTS}"
}

# Rows: "<ref|miss>|<text>".
ROWS=(
  'ref|see clauded-docs/12 for the plan'
  'ref|open my-plan-v2.html'
  'ref|open plan.html'
  'ref|open docs/plan_x.html'
  'ref|open a/b/c.d/the-plan.html'
  'ref|open documents/a/b.html'
  'ref|open documents/x.html.html'
  'ref|open x.html.plan.html'
  'ref|open x.html/plan.html'
  'ref|open workplan-plan.html'
  'ref|open 계획plan.html'
  'ref|open plan.html_old'
  'ref|per plan-42'
  'ref|per docs/plan-42.'
  'ref|per plan-42_b'
  'ref|per 계획plan-42번'
  'ref|per 2026-plan'
  'ref|per v.2026-plan_b'
  'miss|advance the workplan-2026 milestone note'
  'miss|per plan-42b'
  'miss|per Plan-42'
  'miss|per my_plan-42'
  'miss|per q2026-plan'
  'miss|per 2026-planning'
  'miss|per cross-plan'
  'miss|open planning/x.html'
  'miss|open plan.v2.html'
  'miss|open plan/x.html'
  'miss|open Plan.html'
  'miss|open workplan.html'
  'miss|open my_plan.html'
  'miss|open plan계획.html'
  'miss|open documents/.html'
  'miss|open x.html'
  'miss|open plan.x.html.html'
  'miss|open the plan and the page.html'
  'miss|clauded-docs/ twelve'
)

# The Agent gate's verdict on $1: a reference moves the spawn on to the reviewer check, which warns
# too, so a run that judged nothing is neither: it is silent.
agent_gate_verdict() {
  local out rc=0
  out="$(jq -n --arg p "$1 [SIZE-EST] bundles=1 tool_uses~=10 — small" \
    '{tool_name:"Agent",session_id:"sess-test-001",tool_input:{subagent_type:"glass-atrium-dev-nestjs",prompt:$p}}' \
    | bash "${HOOKS_DIR}/enforce-verification-gate.sh" 2>&1)" || rc=$?
  case "${rc}:${out}" in
    0:*entry-miss*) printf 'miss' ;;
    0:*reviewer-miss*) printf 'ref' ;;
    0:) printf 'silent' ;;
    *) printf 'status %s, no verdict' "${rc}" ;;
  esac
}

# The verdict tag of the trace line the Workflow gate writes for script $1, empty when it evaluated
# nothing. The status is the gate's own.
get_workflow_trace_verdict() {
  local rc=0
  : >"${WORKFLOW_GATE_FIRED_LOG}"
  jq -n --arg s "$1" '{tool_name:"Workflow",tool_input:{script:$s}}' \
    | bash "${HOOKS_DIR}/enforce-workflow-verify-stage.sh" >/dev/null 2>&1 || rc=$?
  tr '\t' '\n' <"${WORKFLOW_GATE_FIRED_LOG}" | sed -n 's/^verdict=//p'
  return "${rc}"
}

# The Workflow gate's verdict on $1: a script it could not evaluate is neither a reference nor a miss.
workflow_gate_verdict() {
  local rc=0 verdict
  verdict="$(get_workflow_trace_verdict "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('[SIZE-EST] bundles=1 tool_uses~=10 — small.')
log('$1')
parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})")" || rc=$?
  case "${rc}:${verdict}" in
    0:block-entry) printf 'miss' ;;
    0:pass) printf 'ref' ;;
    *) printf 'status %s, no verdict' "${rc}" ;;
  esac
}

# The scope comparison's verdict on $1. It asks only beside a simple-task token: a reference there keeps
# the edit compared with the plan's file list (here the session's cached one), a miss drops that.
scope_drift_verdict() {
  local out rc=0
  jq -cn --arg t "[ENTRY-CLASS] simple-task: $1" '{type:"user",message:{role:"user",content:$t}}' \
    >"${SCOPE_DRIFT_TRANSCRIPTS}/agent-a1.jsonl"
  printf '%s\n' "$(date +%s)" 4242 hooks/a.sh >"${SCOPE_DRIFT_CACHE_DIR}/sess-test-001.cache"
  out="$(jq -n '{session_id:"sess-test-001",agent_id:"a1",tool_input:{file_path:"/repo/hooks/other.sh"}}' \
    | env -u PLAN_FILE HOME="${SCOPE_DRIFT_HOME}" GA_DATA_ROOT="${SCOPE_DRIFT_HOME}/.glass-atrium" \
      bash "${HOOKS_DIR}/validate-scope-drift.sh" 2>&1)" || rc=$?
  case "${rc}:${out}" in
    0:*plan-doc*) printf 'ref' ;;
    0:) printf 'miss' ;;
    *) printf 'status %s, no verdict' "${rc}" ;;
  esac
}

@test "both gates and the scope comparison give the table's verdict for every row" {
  local row want text got bad=""
  for row in "${ROWS[@]}"; do
    want="${row%%|*}"
    text="${row#*|}"
    got="$(agent_gate_verdict "${text}")"
    [[ "${got}" == "${want}" ]] || bad+="Agent gate:    [${text}] → ${got}, expected ${want}"$'\n'
    got="$(workflow_gate_verdict "${text}")"
    [[ "${got}" == "${want}" ]] || bad+="Workflow gate: [${text}] → ${got}, expected ${want}"$'\n'
    got="$(scope_drift_verdict "${text}")"
    [[ "${got}" == "${want}" ]] || bad+="Scope check:   [${text}] → ${got}, expected ${want}"$'\n'
  done
  [[ -z "${bad}" ]] || {
    printf '%s' "${bad}"
    return 1
  }
}

# A plan named beside a simple-task token takes back what the token waives. A page whose name only holds
# the word is no plan, so a small fix to it is asked for nothing. Each spawn below lacks what the waiver
# excuses: a recorded reviewer, a declaration block.
@test "beside a simple-task token only a name in which plan opens a word keeps the other checks in both gates" {
  local row page want_agent want_workflow got
  for row in \
    'docs/workplan.html|silent|pass' \
    'docs/explanation.html|silent|pass' \
    'docs/airplane.html|silent|pass' \
    'docs/floorplan-view.html|silent|pass' \
    'docs/work-plan.html|ref|block-nodecl' \
    'docs/plan-12.html|ref|block-nodecl' \
    'clauded-docs/12|ref|block-nodecl'; do
    IFS='|' read -r page want_agent want_workflow <<<"${row}"
    got="$(agent_gate_verdict "[ENTRY-CLASS] simple-task: fix a typo in ${page}")"
    [[ "${got}" == "${want_agent}" ]] || {
      echo "Agent gate, ${page}: ${got}, expected ${want_agent}"
      return 1
    }
    got="$(get_workflow_trace_verdict "log('[ENTRY-CLASS] simple-task: fix a typo in ${page}. [SIZE-EST] bundles=1 tool_uses~=5');
agent('glass-atrium-qa-code-reviewer',{goal:'judge'});agent('glass-atrium-dev-nestjs',{goal:'implement'})")"
    [[ "${got}" == "${want_workflow}" ]] || {
      echo "Workflow gate, ${page}: ${got}, expected ${want_workflow}"
      return 1
    }
  done
}

# An upstream clause names one document, so the body has to cite that id: another plan is no citation.
@test "an upstream clause names the same document whatever the letter case of its address" {
  local row clause cited want got
  for row in \
    'clauded-docs/12|clauded-docs/12|pass' \
    'Clauded-Docs/12|clauded-docs/12|pass' \
    'clauded-docs/12|clauded-docs/9|block-upstream' \
    'Clauded-Docs/12|clauded-docs/9|block-upstream'; do
    IFS='|' read -r clause cited want <<<"${row}"
    got="$(get_workflow_trace_verdict "/* [AGENT-COMPOSITION]
verify: upstream ${clause}
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */
log('[SIZE-EST] bundles=1 tool_uses~=10 — small.')
log('plan-ref: ${cited}')
agent('glass-atrium-qa-code-reviewer',{goal:'final review'});agent('glass-atrium-dev-nestjs',{goal:'implement'})")"
    [[ "${got}" == "${want}" ]] || {
      echo "clause ${clause}, body cites ${cited}: ${got}, expected ${want}"
      return 1
    }
  done
}
