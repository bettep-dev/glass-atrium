#!/usr/bin/env bats
# workflow-gate-input-bounds.bats — the workflow gate reads a script of any size in bounded time.
#
# The gate's helpers read whatever script the model writes. A check that goes back over a long input
# from many of its positions takes the square of its size, and past the host's own hook timeout a
# hook is ended with nothing said.
#
# SAME ANSWERS (a): what each one-pass check accepts and refuses. The tables below go through the
# hook, one row per shape.
# BOUNDED TIME (b): each of the large inputs is evaluated within seconds.
# THE LIMIT (c): a helper that does run past its limit is ended by its own timer, and the hook says
# which pass was not evaluated; a setting that is not a usable number keeps the default.
# THE RECORD (d): a firing the gate could not evaluate is traced as unevaluated, never as a pass,
# and the compliance rate leaves it out.
#
# Hermetic: a refused loopback port for the monitor, a trace log in the test's temp dir. The rows
# that must not wait are bounded by the hooks' own run_with_deadline (stock macOS ships no timeout
# binary).

bats_require_minimum_version 1.5.0

HOOK_SH="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)/enforce-workflow-verify-stage.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/bounded-wait.sh
source "${BATS_TEST_DIRNAME}/../lib/bounded-wait.sh"

readonly DECL_TEAM="/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */"
readonly DEV_BODY="parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})"
readonly SIZE_EST="[SIZE-EST] bundles=1 tool_uses~=10 — small."

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "enforce-workflow-verify-stage.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  TRACE_LOG="${BATS_TEST_TMPDIR}/workflow-gate-fired.log"
  export WORKFLOW_GATE_MONITOR_URL="http://127.0.0.1:9/api/clauded-docs"
  export WORKFLOW_GATE_FIRED_LOG="${TRACE_LOG}"
}

# The hook over a Workflow envelope wrapping $1; extra KEY=VALUE args become its environment.
run_hook() {
  local script="$1"
  shift
  run env "$@" bash -c '
    payload="$(jq -n --arg s "$1" '\''{tool_name:"Workflow",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | bash "$2" 2>&1
  ' _ "${script}" "${HOOK_SH}"
}

# Writes ${BATS_TEST_TMPDIR}/big.js: $1 = text before, $2 = the unit repeated to $4 characters
# (200,000 when not given), $3 = text after.
write_big_script() {
  python3 -I -S -c '
import sys
head, unit, tail, out = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
size = int(sys.argv[5])
body = (unit * (size // len(unit) + 1))[:size]
open(out, "w", encoding="utf-8").write(head + body + tail)
' "$1" "$2" "$3" "${BATS_TEST_TMPDIR}/big.js" "${4:-200000}"
}

# The offline preview of big.js, bounded at 40 seconds.
run_big_script() {
  run run_with_deadline 40 bash -c 'bash "$1" --lint "$2" 2>&1' _ \
    "${HOOK_SH}" "${BATS_TEST_TMPDIR}/big.js"
}

assert_evaluated_in_time() {
  [[ "${status}" -ne 124 ]] || { echo "$1: still running after 40 s" >&2; return 1; }
  [[ "${output}" != *"WFG-VERDICT-FAILOPEN"* ]] || {
    echo "$1: the helper produced no verdict: ${output:0:300}" >&2
    return 1
  }
}

# --- SAME ANSWERS (a) -------------------------------------------------------------

@test "plan reference: each accepted shape is a reference and each look-alike is not" {
  # A DEV workflow whose only entry signal is the row's text: a reference passes the entry check, a
  # look-alike draws the entry-miss warning.
  local -a rows=(
    "ref|see clauded-docs/12 for the plan"
    "ref|open my-plan-v2.html"
    "ref|open plan.html"
    "ref|open docs/plan_x.html"
    "ref|open a/b/c.d/the-plan.html"
    "ref|open documents/a/b.html"
    "ref|open documents/x.html.html"
    "ref|open x.html.plan.html"
    "ref|open x.html/plan.html"
    "ref|per plan-42"
    "ref|per 2026-plan"
    "miss|advance the workplan-2026 milestone note"
    "miss|open planning/x.html"
    "miss|open plan.v2.html"
    "miss|open plan/x.html"
    "miss|open documents/.html"
    "miss|open x.html"
    "miss|open plan.x.html.html"
    "miss|open the plan and the page.html"
    "miss|clauded-docs/ twelve"
  )
  local row want text
  for row in "${rows[@]}"; do
    want="${row%%|*}"
    text="${row#*|}"
    run_hook "${DECL_TEAM}
log('${SIZE_EST}')
log('${text}')
${DEV_BODY}"
    [[ "${status}" -eq 0 ]] || { echo "${text}: status ${status}" >&2; return 1; }
    case "${want}" in
      ref) [[ "${output}" != *"entry-miss"* ]] || { echo "not read as a reference: ${text}" >&2; return 1; } ;;
      miss) [[ "${output}" == *"entry-miss"* ]] || { echo "read as a reference: ${text}" >&2; return 1; } ;;
    esac
  done
}

@test "doc route: a local path that ends in a page suffix is a local target, and a look-alike is not" {
  # shellcheck disable=SC2016  # the rows carry a literal $HOME on purpose
  local -a rows=(
    'leak|put it at /tmp/out/report.html'
    'leak|put it at /tmp/out/report.markdown'
    'leak|put it at ~/report.html'
    'leak|put it at ~.html'
    'leak|put it at $HOME/report.HTML'
    'leak|put it at $HOMEreport.html'
    'leak|put it at ${HOME}report.Markdown'
    'leak|put it at /a.html.bak'
    'leak|put it at /a/b.html-old'
    'clean|put it at report.html'
    'clean|put it at docs.d-report.html'
    'clean|put it at /tmp/out/report.htmlx'
    'clean|put it at /tmp/out/report.html_old'
    'clean|put it at /tmp/out/report.htm'
    'clean|put it at $report.html'
    'clean|put it at HOMEreport.html'
  )
  local row want text
  for row in "${rows[@]}"; do
    want="${row%%|*}"
    text="${row#*|}"
    run_hook "pipeline(agent('glass-atrium-intel-reporter',{goal:'${text}'}))"
    [[ "${status}" -eq 0 ]] || { echo "${text}: status ${status}" >&2; return 1; }
    case "${want}" in
      leak) [[ "${output}" == *"] WARNING (doc-routing leak)"* ]] || { echo "not flagged: ${text}" >&2; return 1; } ;;
      clean) [[ "${output}" != *"doc-routing leak"* ]] || { echo "flagged: ${text}" >&2; return 1; } ;;
    esac
  done
}

@test "declaration: one block, two blocks and an opening sentinel alone are still told apart" {
  run_hook "${DECL_TEAM}
log('plan-ref: clauded-docs/1')
log('${SIZE_EST}')
${DEV_BODY}"
  [[ "${status}" -eq 0 && "${output}" != *"composition declaration)"* ]] || { echo "one block: ${output:0:300}" >&2; return 1; }
  run_hook "${DECL_TEAM}
${DECL_TEAM}
log('plan-ref: clauded-docs/1')
log('${SIZE_EST}')
${DEV_BODY}"
  [[ "${output}" == *"composition declaration)"* ]] || { echo "two blocks drew no warning: ${output:0:300}" >&2; return 1; }
  run_hook "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs */
log('plan-ref: clauded-docs/1')
log('${SIZE_EST}')
${DEV_BODY}"
  [[ "${output}" == *"composition declaration)"* ]] || { echo "an unclosed block drew no warning: ${output:0:300}" >&2; return 1; }
}

# --- BOUNDED TIME (b) -------------------------------------------------------------

@test "size: 200 KB of path characters in a string, with no plan reference, is evaluated in time" {
  write_big_script "${DECL_TEAM}
log('" "/a" "');
${DEV_BODY}
"
  run_big_script
  assert_evaluated_in_time "path run" || return 1
  [[ "${output}" == *"entry-miss"* ]] || { echo "the script was not evaluated: ${output:0:300}" >&2; return 1; }
}

@test "size: 200 KB of the word plan in a string is evaluated in time" {
  write_big_script "${DECL_TEAM}
log('" "plan" "');
${DEV_BODY}
"
  run_big_script
  assert_evaluated_in_time "plan run" || return 1
}

# Larger than its siblings: 200 KB of this run ends inside the limit on macOS even when every page
# suffix is looked back from to the start of the run, and the row would not tell. Where the C
# library searches back faster, the row may pass such a reader even at this size.
@test "size: 1 MB of page suffixes with no slash and no plan reference is evaluated in time" {
  write_big_script "${DECL_TEAM}
log('" "a.html" "');
${DEV_BODY}
" 1000000
  run_big_script
  assert_evaluated_in_time "page suffix run" || return 1
  [[ "${output}" == *"entry-miss"* ]] || { echo "the script was not evaluated: ${output:0:300}" >&2; return 1; }
}

@test "size: 200 KB of path characters in a doc agent's goal is evaluated in time" {
  write_big_script "pipeline(agent('glass-atrium-intel-reporter',{goal:'" "/a." "'}))
" ""
  run_big_script
  assert_evaluated_in_time "doc path run" || return 1
}

@test "size: 200 KB of opening sentinels with no closing one is evaluated in time" {
  write_big_script "" "[AGENT-COMPOSITION] " "
${DEV_BODY}
"
  run_big_script
  assert_evaluated_in_time "opening sentinels" || return 1
  [[ "${output}" == *"composition declaration)"* ]] || { echo "the script was not evaluated: ${output:0:300}" >&2; return 1; }
}

@test "size: 200 KB of calls that never close is evaluated in time" {
  write_big_script "${DECL_TEAM}
log('plan-ref: clauded-docs/1');
${DEV_BODY}
" "const a = b(" "
"
  run_big_script
  assert_evaluated_in_time "unclosed calls" || return 1
}

@test "size: 30,000 nested agent calls with a schema are evaluated in time" {
  python3 -I -S -c '
import sys
head, out = sys.argv[1], sys.argv[2]
depth = 30000
open(out, "w", encoding="utf-8").write(head + "agent({schema:1}," * depth + ")" * depth + "\n")
' "${DECL_TEAM}
log('plan-ref: clauded-docs/1');
${DEV_BODY}
" "${BATS_TEST_TMPDIR}/big.js"
  run_big_script
  assert_evaluated_in_time "nested calls" || return 1
}

# --- THE LIMIT (c) ----------------------------------------------------------------

# Feeds the hook a Workflow envelope whose script is the file $1 — no size limit of an argument.
# Remaining arguments are NAME=value settings for the hook.
run_hook_script_file() {
  local file="$1"
  shift
  python3 -I -S -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    script = fh.read()
with open(sys.argv[2], "w", encoding="utf-8") as fh:
    json.dump({"tool_name": "Workflow", "tool_input": {"script": script}}, fh)
' "${file}" "${BATS_TEST_TMPDIR}/payload.json"
  # shellcheck disable=SC2016  # the child shell expands its own positional parameters
  run run_with_deadline 60 env "$@" bash -c 'bash "$1" <"$2" 2>&1' _ "${HOOK_SH}" "${BATS_TEST_TMPDIR}/payload.json"
}

# The two rows below give a pass a thousandth of a second and megabytes to read. No machine reads
# two megabytes of script in that time, so the timer always ends the pass — a small script would
# leave the row to the speed of the machine it runs on.
@test "limit: a verdict pass that runs past its limit is ended and named, and the gate still exits 0" {
  python3 -I -S -c '
import sys
head, out = sys.argv[1], sys.argv[2]
line = "const step = await tool(\"read\", { path: \"src/a.ts\" }); // one more step\n"
open(out, "w", encoding="utf-8").write(head + line * (2000000 // len(line)))
' "${DECL_TEAM}
${DEV_BODY}
" "${BATS_TEST_TMPDIR}/long.js"
  run_hook_script_file "${BATS_TEST_TMPDIR}/long.js" WORKFLOW_GATE_HELPER_MAX_S=0.001
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output:0:300}" >&2; return 1; }
  [[ "${output}" == *"WFG-VERDICT-FAILOPEN: verdict helper passed its 0.001s time limit"*"verify-stage NOT evaluated"* ]] || {
    echo "the ended pass was not named: ${output:0:400}" >&2
    return 1
  }
  [[ "${output}" != *"python3 crash"* ]] || { echo "the ended pass was reported as a crash" >&2; return 1; }

  # control: the same script with the default limit is evaluated, so the row above is about the limit
  run_hook_script_file "${BATS_TEST_TMPDIR}/long.js"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"WFG-VERDICT-FAILOPEN"* ]] || { echo "not evaluated at the default limit: ${output:0:300}" >&2; return 1; }
}

@test "limit: the spawn-model scan that runs past its limit is ended and named" {
  python3 -I -S -c '
import sys
head, out = sys.argv[1], sys.argv[2]
line = "agent(\"glass-atrium-qa-code-reviewer\", { model: \"opus\", goal: \"judge one more\" })\n"
open(out, "w", encoding="utf-8").write(head + line * (2000000 // len(line)))
' "${DECL_TEAM}
log('plan-ref: clauded-docs/1')
parallel(agent('glass-atrium-qa-code-reviewer',{model:'opus',goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}))
agent('glass-atrium-dev-nestjs',{goal:'implement'})
" "${BATS_TEST_TMPDIR}/long.js"
  run_hook_script_file "${BATS_TEST_TMPDIR}/long.js" WORKFLOW_GATE_HELPER_MAX_S=0.001
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output:0:300}" >&2; return 1; }
  [[ "${output}" == *"WFG-HELPER-TIMEOUT: the spawn-model scan passed its 0.001s time limit"* ]] || {
    echo "the ended scan was not named: ${output:0:400}" >&2
    return 1
  }
}

# Starts the hook from a parent that both ignores and blocks the timer's signal, as some runners
# and job wrappers do; a child inherits both. $1 is the script file, the rest are settings.
run_hook_script_file_deaf_parent() {
  local file="$1"
  shift
  python3 -I -S -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    script = fh.read()
with open(sys.argv[2], "w", encoding="utf-8") as fh:
    json.dump({"tool_name": "Workflow", "tool_input": {"script": script}}, fh)
' "${file}" "${BATS_TEST_TMPDIR}/payload.json"
  # shellcheck disable=SC2016  # the child shell expands its own positional parameters
  run run_with_deadline 60 env "$@" python3 -I -S -c '
import os, signal, sys
signal.signal(signal.SIGALRM, signal.SIG_IGN)
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
os.execvp("bash", ["bash", "-c", "bash \"$1\" <\"$2\" 2>&1", "_", sys.argv[1], sys.argv[2]])
' "${HOOK_SH}" "${BATS_TEST_TMPDIR}/payload.json"
}

@test "limit: both passes are ended at their limit when the parent ignores and blocks the timer signal" {
  python3 -I -S -c '
import sys
head, out = sys.argv[1], sys.argv[2]
line = "agent(\"glass-atrium-qa-code-reviewer\", { model: \"opus\", goal: \"judge one more\" })\n"
open(out, "w", encoding="utf-8").write(head + line * (2000000 // len(line)))
' "${DECL_TEAM}
${DEV_BODY}
" "${BATS_TEST_TMPDIR}/long.js"
  run_hook_script_file_deaf_parent "${BATS_TEST_TMPDIR}/long.js" WORKFLOW_GATE_HELPER_MAX_S=0.001
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output:0:300}" >&2; return 1; }
  [[ "${output}" == *"WFG-VERDICT-FAILOPEN: verdict helper passed its 0.001s time limit"* ]] || {
    echo "the verdict pass was not ended: ${output:0:400}" >&2
    return 1
  }
  [[ "${output}" == *"WFG-HELPER-TIMEOUT: the spawn-model scan passed its 0.001s time limit"* ]] || {
    echo "the scan was not ended: ${output:0:400}" >&2
    return 1
  }
}

@test "limit: a setting that is not a usable number keeps the default, so the script is evaluated" {
  local value
  for value in banana 0 0.0 00 -1 1e3 50 99 100 7.1234 " 5" "5 " "0x10" ""; do
    run_hook "${DECL_TEAM}
${DEV_BODY}" "WORKFLOW_GATE_HELPER_MAX_S=${value}"
    [[ "${status}" -eq 0 ]] || { echo "status ${status} for [${value}]" >&2; return 1; }
    [[ "${output}" != *"WFG-VERDICT-FAILOPEN"* ]] || { echo "the helper was ended under [${value}]" >&2; return 1; }
    [[ "${output}" == *"entry-miss"* ]] || { echo "not evaluated under [${value}]: ${output:0:200}" >&2; return 1; }
  done
}

@test "limit: a helper that crashes is still reported as a crash, not as a passed limit" {
  local shim_dir="${BATS_TEST_TMPDIR}/bin"
  mkdir -p "${shim_dir}"
  printf '%s\n' '#!/usr/bin/env bash' 'exit 1' >"${shim_dir}/python3"
  chmod +x "${shim_dir}/python3"
  run_hook "pipeline(agent('glass-atrium-dev-shell'));" PATH="${shim_dir}:${PATH}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"WFG-VERDICT-FAILOPEN: verdict helper produced no output (python3 crash / interpreter failure)"* ]] || {
    echo "${output:0:400}" >&2
    return 1
  }
}

# --- THE RECORD (d) ---------------------------------------------------------------

last_verdict() {
  tail -n 1 "${TRACE_LOG}" | tr '\t' '\n' | sed -n 's/^verdict=//p'
}

@test "record: a verdict pass ended at its limit is traced as unevaluated, not as a pass" {
  run_hook "${DECL_TEAM}
${DEV_BODY}" WORKFLOW_GATE_HELPER_MAX_S=0.001
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(last_verdict)" == "unevaluated" ]] || { echo "traced as: $(last_verdict)" >&2; return 1; }
}

@test "record: a verdict helper that crashes is traced as unevaluated, not as a pass" {
  local shim_dir="${BATS_TEST_TMPDIR}/bin"
  mkdir -p "${shim_dir}"
  printf '%s\n' '#!/usr/bin/env bash' 'exit 1' >"${shim_dir}/python3"
  chmod +x "${shim_dir}/python3"
  run_hook "pipeline(agent('glass-atrium-dev-shell'));" PATH="${shim_dir}:${PATH}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(last_verdict)" == "unevaluated" ]] || { echo "traced as: $(last_verdict)" >&2; return 1; }
}

@test "record: with no python3 at all the firing is traced as unevaluated, not as a pass" {
  # Every executable of PATH but python3, so the only thing missing is the interpreter.
  local farm="${BATS_TEST_TMPDIR}/farm" dir tool
  mkdir -p "${farm}"
  while IFS= read -r dir; do
    [[ -d "${dir}" ]] || continue
    for tool in "${dir}"/*; do
      [[ -f "${tool}" && -x "${tool}" ]] || continue
      [[ "${tool##*/}" != python3* ]] || continue
      [[ -e "${farm}/${tool##*/}" ]] || ln -s "${tool}" "${farm}/${tool##*/}"
    done
  done < <(printf '%s' "${PATH}" | tr ':' '\n')
  [[ ! -e "${farm}/python3" ]] || { echo "python3 leaked into the farm" >&2; return 1; }
  run_hook "pipeline(agent('glass-atrium-dev-shell'));" PATH="${farm}"
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output:0:300}" >&2; return 1; }
  [[ "$(last_verdict)" == "unevaluated" ]] || { echo "traced as: $(last_verdict)" >&2; return 1; }
}

@test "record: an evaluated script is still traced as a pass or as its block" {
  run_hook "${DECL_TEAM}
log('plan-ref: clauded-docs/1')
log('${SIZE_EST}')
${DEV_BODY}"
  [[ "$(last_verdict)" == "pass" ]] || { echo "traced as: $(last_verdict)" >&2; return 1; }
  run_hook "${DECL_TEAM}
log('${SIZE_EST}')
${DEV_BODY}"
  [[ "$(last_verdict)" == "block-entry" ]] || { echo "traced as: $(last_verdict)" >&2; return 1; }
}

@test "record: the compliance rate counts a pass and a block and leaves an unevaluated firing out" {
  printf '2026-01-01T00:00:00Z\ttool_name=Workflow\tverdict=%s\tscript_len=1\tadvisory=none\n' \
    pass unevaluated block-entry unevaluated pass-noscript >"${TRACE_LOG}"
  run python3 -c '
import sys
sys.path.insert(0, sys.argv[1])
from pathlib import Path
import compliance_telemetry as ct
counts = ct.parse_gate_log(Path(sys.argv[2]))
rate = ct.compute_compliance_rate(log_file=Path(sys.argv[2]))
print(counts["pass"], counts["trip"], counts["total"], rate["compliance_rate"])
' "${HOOK_SH%/*}" "${TRACE_LOG}"
  [[ "${status}" -eq 0 ]] || { echo "${output}" >&2; return 1; }
  [[ "${output}" == "2 1 3 0.6667" ]] || { echo "counts: ${output}" >&2; return 1; }
}
