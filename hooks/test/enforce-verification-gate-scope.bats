#!/usr/bin/env bats
# enforce-verification-gate-scope.bats — pins the [SCOPE] nudge (surface 4) and the Deep-review
# advisory (surface 5). Both are ADVISORY ONLY (stderr + exit 0) and follow any surface 1-3 warning.
#
# Fixtures mirror the sibling [PLAN-SUBSET] suite: a [SIZE-EST] attestation and a pre-stamped
# qa-code-reviewer marker keep the other two surfaces from preempting this one.
#
# BATS GATING NOTE (measured, bats 1.13.0 both legs): a mid-body `[[ ]]` gates on Linux bash 5 but
# not on macOS bash 3.2 — every assertion carries `|| return 1`, which gates on both.

HOOK_SH="${VGATE_SH:-${BATS_TEST_DIRNAME}/../enforce-verification-gate.sh}"
NUDGE_PHRASE='carries no [SCOPE] declaration'
NO_LIST_PHRASE='files= value holds no path list'
NONE_REMEDY_PHRASE='none (only out= takes it: for work that writes nothing, name the paths or folders it works on)'
GRAMMAR_PHRASE='[SCOPE] files=path/one, path/two · deliverable=<type> · out=none'
LINE_OPENING_PHRASE='the declaration must open its own line'
WRAPPED_TOKEN_PHRASE='neither does a [SCOPE] token wrapped in backticks or **'

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "enforce-verification-gate.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  DATA_DIR="${BATS_TEST_TMPDIR}/data"
  mkdir -p "${DATA_DIR}/session-spawns"
  # Refused loopback port — the gate's monitor read (surface 6) fails open here, never reaching the live monitor.
  export VGATE_MONITOR_URL='http://127.0.0.1:9/api/clauded-docs'
  printf '%s\n' "glass-atrium-qa-code-reviewer" >"${DATA_DIR}/session-spawns/sess-scope-001"
  SIZE_EST="[SIZE-EST] bundles=1 tool_uses~=10 — small."
  SCOPE_DECL="[SCOPE] files=hooks/a.sh · deliverable=bug-fix · out=none"
}

# $1=prompt $2=agent_id (empty → orchestrator origin)
run_gate() {
  local payload
  payload="$(jq -n --arg p "${1}" --arg a "${2:-}" --arg s "sess-scope-001" \
    '{tool_name:"Agent", session_id:$s,
      tool_input:{subagent_type:"glass-atrium-dev-shell", prompt:$p}}
     + (if $a == "" then {} else {agent_id:$a} end)')"
  run bash -c 'printf "%s" "$1" | HOOK_DATA_DIR="$2" VGATE_FIRED_LOG="$4" bash "$3" 2>&1' \
    _ "${payload}" "${DATA_DIR}" "${HOOK_SH}" "${BATS_TEST_TMPDIR}/fired.log"
}

@test "passing DEV spawn without a [SCOPE] declaration gets the nudge (exit 0)" {
  run_gate "Implement clauded-docs/3854. ${SIZE_EST}"
  [[ "${status}" -eq 0 ]] || { echo "nudge must never block, status was ${status}" >&2; return 1; }
  [[ "${output}" == *"${NUDGE_PHRASE}"* ]] || { echo "no nudge -- ${output}" >&2; return 1; }
}

@test "a carried [SCOPE] declaration draws the nudge only for a files= value with no path list, with its own reason" {
  local row name value want got
  for row in \
    'prose value|the file list of the plan · deliverable=fix · out=none|present' \
    'prose value beside a path in out=|the file list of the plan deliverable=fix out=docs/x.md|present' \
    'bare name without a folder|Makefile · deliverable=fix · out=none|present' \
    'none on a delegation that writes nothing|none · deliverable=research · out=all edits|present' \
    'placeholder left in the list|monitor/src/a.ts, <more paths> · deliverable=fix · out=none|present' \
    'path list|monitor/src/a.ts · deliverable=fix · out=none|absent' \
    'bare name given with its folder|./Makefile · deliverable=fix · out=none|absent'; do
    IFS='|' read -r name value want <<<"${row}"
    run_gate "Implement clauded-docs/3854. ${SIZE_EST}"$'\n'"[SCOPE] files=${value}"
    got='absent'
    [[ "${output}" != *"${NO_LIST_PHRASE}"*"${NONE_REMEDY_PHRASE}"*"${GRAMMAR_PHRASE}"* ]] || got='present'
    [[ "${status}" -eq 0 && "${got}" == "${want}" && "${output}" != *"${NUDGE_PHRASE}"* ]] || {
      echo "${name}: status ${status}, expected the no-path-list reason ${want}, got ${got} -- ${output}" >&2
      return 1
    }
  done
}

@test "a simple-task spawn without a plan-reference is never nudged" {
  run_gate "[ENTRY-CLASS] simple-task: one file. ${SIZE_EST}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"${NUDGE_PHRASE}"* ]] || { echo "simple-task pass path nudged -- ${output}" >&2; return 1; }
}

@test "a nested sub-worker origin is never nudged" {
  run_gate "Implement clauded-docs/3854. ${SIZE_EST}" "agent-nested-001"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"${NUDGE_PHRASE}"* ]] || { echo "nudged a nested origin -- ${output}" >&2; return 1; }
}

@test "missing [SCOPE] alongside a real violation: the warning prints and the nudge still follows" {
  run_gate "Implement clauded-docs/3854 with no size attestation."
  [[ "${status}" -eq 0 ]] || { echo "status was ${status}" >&2; return 1; }
  [[ "${output}" == *"VGATE-SIZE-001"* && "${output}" == *'"severity":"warn"'* ]] || { echo "wrong verdict -- ${output}" >&2; return 1; }
  [[ "${output}" == *"${NUDGE_PHRASE}"* ]] || { echo "the warning swallowed the [SCOPE] nudge -- ${output}" >&2; return 1; }
}

@test "entry-miss warns unchanged when the declaration is also absent" {
  run_gate "Just do the thing. ${SIZE_EST}"
  [[ "${status}" -eq 0 ]] || { echo "status was ${status}" >&2; return 1; }
  [[ "${output}" == *"VGATE-ENTRY-001"* && "${output}" == *'"severity":"warn"'* ]] || { echo "wrong verdict -- ${output}" >&2; return 1; }
}

# A read failure is not an absent declaration: the operator is told the declaration could not be read,
# and neither the presence nudge nor the depth advisory runs on a list nobody read.
@test "an unread [SCOPE] declaration is reported as unread, never as missing or sized (exit 0)" {
  local grep_dir="${BATS_TEST_TMPDIR}/forced-grep" real_grep
  real_grep="$(type -P grep)"
  mkdir -p "${grep_dir}"
  {
    printf '%s\n' '#!/usr/bin/env bash'
    printf '%s\n' 'for _a in "$@"; do'
    printf '%s\n' "  case \"\${_a}\" in *'[[]SCOPE[]]'*) echo 'grep: forced read error' >&2; exit 2 ;; esac"
    printf '%s\n' 'done'
    printf '%s\n' "exec \"${real_grep}\" \"\$@\""
  } >"${grep_dir}/grep"
  chmod +x "${grep_dir}/grep"
  PATH="${grep_dir}:${PATH}" run_gate "Implement clauded-docs/3854. ${SIZE_EST}"$'\n'"${SCOPE_DECL}"
  [[ "${status}" -eq 0 ]] || { echo "advisory must never block, status was ${status} -- ${output}" >&2; return 1; }
  [[ "${output}" == *"declaration could not be read"* ]] || { echo "no unread advisory -- ${output}" >&2; return 1; }
  [[ "${output}" != *"${NUDGE_PHRASE}"* ]] || { echo "unread reported as missing -- ${output}" >&2; return 1; }
  [[ "${output}" != *"${DEEP_PHRASE}"* ]] || { echo "unread declaration was sized -- ${output}" >&2; return 1; }
  [[ "${output}" != *"internal error"* ]] || { echo "selector status tripped the ERR trap -- ${output}" >&2; return 1; }
}

# --- surface 5: Deep-review advisory on a carried [SCOPE] declaration -------------------------

DEEP_PHRASE='Deep (4-pass)'

# $1=count. Prints `files=` paths, none of them under a sensitive prefix.
plain_paths() {
  local n="${1}" i out=""
  for ((i = 1; i <= n; i++)); do
    out="${out}monitor/src/f${i}.ts, "
  done
  printf '%s' "${out%, }"
}

@test "a [SCOPE] under the file-count threshold stays silent about review depth" {
  run_gate "Implement clauded-docs/3854. ${SIZE_EST}"$'\n'"[SCOPE] files=$(plain_paths 9) · deliverable=feature · out=none"
  [[ "${status}" -eq 0 ]] || { echo "advisory must never block, status was ${status}" >&2; return 1; }
  [[ "${output}" != *"${DEEP_PHRASE}"* ]] || { echo "nudged below the threshold -- ${output}" >&2; return 1; }
}

@test "a [SCOPE] at the file-count threshold asks for a Deep review" {
  run_gate "Implement clauded-docs/3854. ${SIZE_EST}"$'\n'"[SCOPE] files=$(plain_paths 10) · deliverable=feature · out=none"
  [[ "${status}" -eq 0 ]] || { echo "advisory must never block, status was ${status}" >&2; return 1; }
  [[ "${output}" == *"${DEEP_PHRASE}"* ]] || { echo "no depth advisory -- ${output}" >&2; return 1; }
}

@test "a sensitive path asks for a Deep review however it is spelled, and one that only looks like it does not" {
  local row path want got
  # shellcheck disable=SC2088  # a declared path is prompt text, its ~ never expanded
  for row in \
    'hooks/x.sh|hooks/' \
    './hooks/x.sh|hooks/' \
    '/work/glass-atrium/hooks/x.sh|hooks/' \
    '~/.glass-atrium/hooks/x.sh|hooks/' \
    'install/hooks|hooks/' \
    'settings.json|settings*.json' \
    '.claude/settings.json|settings*.json' \
    '~/.claude/settings.json|settings*.json' \
    'settings/theme.json|none' \
    './settings/theme.json|none' \
    '/work/app/settings/theme.json|none' \
    'src/webhooks/x.ts|none'; do
    IFS='|' read -r path want <<<"${row}"
    run_gate "Implement clauded-docs/3854. ${SIZE_EST}"$'\n'"[SCOPE] files=${path} · deliverable=bug-fix · out=none"
    got='none'
    [[ "${output}" != *"${DEEP_PHRASE}"* ]] || got="${output#*under the sensitive prefix }" got="${got%% *}"
    [[ "${status}" -eq 0 && "${got}" == "${want}" ]] || {
      echo "${path}: status ${status}, sensitive prefix ${got}, expected ${want} -- ${output}" >&2
      return 1
    }
  done
}

@test "no [SCOPE] declaration leaves the depth advisory silent" {
  run_gate "Implement clauded-docs/3854. ${SIZE_EST}"
  [[ "${status}" -eq 0 ]] || { echo "advisory must never block, status was ${status}" >&2; return 1; }
  [[ "${output}" != *"${DEEP_PHRASE}"* ]] || { echo "depth advisory without a declaration -- ${output}" >&2; return 1; }
}

@test "only a line-opening declaration counts: quoted [SCOPE] text neither silences the nudge nor sizes the review" {
  local -a names=(
    'a quoted mention alone still draws the missing-declaration nudge'
    'quoted sensitive-path text ahead of a plain declaration leaves the depth advisory silent'
    'a mid-line declaration draws a nudge naming the line-opening requirement'
    'a wrapped token with a comma list draws the missing-declaration nudge'
    'a wrapped token with a space-separated list draws a nudge naming the wrapped-token exclusion'
  )
  # shellcheck disable=SC2016  # backticks in the rows are literal prompt text, not expansions.
  local -a prompts=(
    "Implement clauded-docs/3854. ${SIZE_EST}"$'\n''> reviewer: the [SCOPE] files= list omitted hooks/test/x.bats'
    "Implement clauded-docs/3854. ${SIZE_EST}"$'\n''Earlier round: [SCOPE] files=hooks/old.sh · out=none'$'\n''[SCOPE] files=monitor/src/a.ts · deliverable=fix · out=none'
    "Implement clauded-docs/3854. ${SIZE_EST}"$'\n''Fix it. [SCOPE] files=monitor/src/a.ts · deliverable=fix · out=none'
    "Implement clauded-docs/3854. ${SIZE_EST}"$'\n''`[SCOPE]` files=hooks/a.sh, hooks/test/a.bats · deliverable=fix · out=none'
    "Implement clauded-docs/3854. ${SIZE_EST}"$'\n''`[SCOPE]` files=monitor/src/a.ts monitor/src/b.ts deliverable=fix out=none'
  )
  local -a phrases=("${NUDGE_PHRASE}" "${DEEP_PHRASE}" "${LINE_OPENING_PHRASE}" "${NUDGE_PHRASE}" "${WRAPPED_TOKEN_PHRASE}")
  local -a expected=('present' 'absent' 'present' 'present' 'present')
  local i got
  for i in "${!names[@]}"; do
    run_gate "${prompts[${i}]}"
    [[ "${status}" -eq 0 ]] || {
      echo "${names[${i}]}: advisory must never block, status ${status} -- ${output}" >&2
      return 1
    }
    got='absent'
    [[ "${output}" != *"${phrases[${i}]}"* ]] || got='present'
    [[ "${got}" == "${expected[${i}]}" ]] || {
      echo "${names[${i}]}: expected ${expected[${i}]}, got ${got} -- ${output}" >&2
      return 1
    }
  done
}

# --- drift guard: the skill's prose threshold and the hook's constant are one number -----------

@test "the skill's Deep-review file threshold matches the hook constant" {
  local skill="${BATS_TEST_DIRNAME}/../../skills/glass-atrium-ops-orchestrator.md"
  # A pin target that VANISHED is the most complete form of the drift this suite exists to
  # catch, and `skip` is exactly the wrong answer to it: bats scores a skip as `ok` and the run
  # still exits 0, so a deleted or moved pin target would make this suite go quiet and green.
  # Every path below is one the repository always ships, so its absence is drift and FAILS.
  [[ -f "${skill}" ]] || {
    printf 'skill file absent: %s — the repository always ships it, so this is drift, not an optional dependency\n' \
      "${skill}" >&2
    return 1
  }
  local from_skill from_hook
  from_skill="$(grep -o 'lists ≥ [0-9][0-9]* paths' "${skill}" | head -1 | sed 's/[^0-9]//g')"
  from_hook="$(grep -o '^readonly DEEP_REVIEW_FILE_THRESHOLD=[0-9][0-9]*' "${HOOK_SH}" | sed 's/.*=//')"
  [[ -n "${from_skill}" ]] || { echo "threshold prose not found in ${skill}" >&2; return 1; }
  [[ -n "${from_hook}" ]] || { echo "DEEP_REVIEW_FILE_THRESHOLD not found in ${HOOK_SH}" >&2; return 1; }
  [[ "${from_skill}" == "${from_hook}" ]] || { echo "drift: skill=${from_skill} hook=${from_hook}" >&2; return 1; }
}
