#!/usr/bin/env bats
# autoagents-eval.sh verdict, FAIL report and run log: the first line of the eval answer alone decides, and
# an answer larger than one pipe buffer is judged and reported whole — an early-exit reader (grep -q, head)
# stops while its writer still holds data, which under pipefail is SIGPIPE 141.
#
# Hermetic: a per-test fake HOME supplies the agents dir, the shared libraries and a preflight
# stub, a stub claude prints the eval output, and the run log lands below a per-test data root.
#
# Run via: bats autoagent/test/autoagents-eval-verdict.bats

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_SCRIPT="${GA}/autoagent/autoagents-eval.sh"

setup() {
  [[ -f "${REAL_SCRIPT}" ]] || skip "autoagents-eval.sh absent"
  FAKE_HOME="${BATS_TEST_TMPDIR}/home"
  AGENTS="${FAKE_HOME}/.claude/agents"
  DATA_ROOT="${BATS_TEST_TMPDIR}/data-root"
  mkdir -p "${AGENTS}" "${FAKE_HOME}/.glass-atrium/scripts/lib"
  cp -p -- "${GA}/scripts/lib/path-guard.sh" "${GA}/scripts/lib/atrium-config.sh" "${FAKE_HOME}/.glass-atrium/scripts/lib/"
  printf '%s\n' 'llm_preflight() { echo "stub preflight ok"; }' \
    >"${FAKE_HOME}/.glass-atrium/scripts/llm-preflight.sh"
  EVAL_OUTPUT="${BATS_TEST_TMPDIR}/eval-output.txt"
  CLAUDE_STUB="${FAKE_HOME}/claude-stub"
  printf '%s\n' '#!/bin/sh' "cat \"${EVAL_OUTPUT}\"" >"${CLAUDE_STUB}"
  chmod +x "${CLAUDE_STUB}"
  git -C "${AGENTS}" init -q
  printf 'x\n' >"${AGENTS}/probe.md"
}

# write_eval_output VERDICT LEAD SHAPE — the prompt's line layout with LEAD as the first ISSUES
# line, then about 1 MB more ISSUES text: SHAPE=lines (many short lines) or SHAPE=wide (two long
# lines, keeping the section under the report's 15- and 20-line caps).
write_eval_output() {
  awk -v verdict="${1}" -v lead="${2}" -v shape="${3}" 'BEGIN {
    print "RESULT: " verdict
    print "FILES_CHECKED: probe.md"
    print "ISSUES:"
    print lead
    if (shape == "lines") {
      for (i = 1; i <= 20000; i++) printf "- probe.md: note %d, the wording could be tighter\n", i
    } else {
      wide = "x"
      while (length(wide) < 500000) wide = wide wide
      for (i = 1; i <= 2; i++) print "- probe.md: detail " wide
    }
    print "SUMMARY: probe run"
  }' >"${EVAL_OUTPUT}"
}

# run_eval MODE — the whole script against the sandbox; MODE=unstaged (runner flow) or default.
run_eval() {
  local mode="${1}"
  if [[ "${mode}" == "unstaged" ]]; then
    set -- --unstaged probe.md
  else
    set --
  fi
  run --separate-stderr env HOME="${FAKE_HOME}" GA_DATA_ROOT="${DATA_ROOT}" \
    GIT_CEILING_DIRECTORIES="${BATS_TEST_TMPDIR}" AUTOAGENTS_EVAL_CLAUDE_BIN="${CLAUDE_STUB}" \
    bash "${REAL_SCRIPT}" "$@"
}

# find_shared_logs MARK — evaluator logs that hold MARK in the temp folder all accounts share; a file
# another account keeps to itself cannot be this run's.
find_shared_logs() {
  find /tmp/ -maxdepth 1 -type f -name 'autoagents-eval*' -exec grep -lF -- "${1}" {} + 2>/dev/null || true
}

# assert_eval_rows — loops ROWS ("mode|status|stdout glob"), one run_eval per row; prints the row
# name with a bounded head of the captured output on failure.
assert_eval_rows() {
  local row mode want_status want_glob
  for row in "${ROWS[@]}"; do
    IFS='|' read -r mode want_status want_glob <<<"${row}"
    run_eval "${mode}"
    [[ "${status}" -eq "${want_status}" ]] || {
      echo "${mode}: status ${status}, want ${want_status}; stdout head: ${output:0:300}; stderr: ${stderr}"
      return 1
    }
    # shellcheck disable=SC2053  # the row's third field is a glob by contract
    [[ "${output}" == ${want_glob} ]] || {
      echo "${mode}: stdout does not match ${want_glob}; head: ${output:0:300}"
      return 1
    }
  done
}

@test "a PASS that lists notes past one pipe buffer stays PASS in both modes" {
  write_eval_output PASS "None" lines
  ROWS=(
    'unstaged|0|RESULT: PASS*SUMMARY: probe run'
    'default|0|'
  )
  assert_eval_rows
}

@test "a FAIL whose issues run past one pipe buffer still exits 1 with its full report in both modes" {
  write_eval_output FAIL "- probe.md: the description key is missing" lines
  ROWS=(
    'unstaged|1|RESULT: FAIL*ISSUES:*description key is missing*DIAGNOSIS:*RECOMMENDATION: FIX_AND_RETRY'
    'default|1|'
  )
  assert_eval_rows
}

@test "a failed claude run is a FAIL in both modes even when its partial output reads PASS" {
  write_eval_output PASS "None" lines
  printf '%s\n' '#!/bin/sh' "cat \"${EVAL_OUTPUT}\"" 'exit 3' >"${CLAUDE_STUB}"
  ROWS=(
    'unstaged|1|RESULT: FAIL*REASON: claude -p execution failed'
    'default|1|'
  )
  assert_eval_rows
}

@test "an answer passes by its first line alone, and any other first line is a FAIL in both modes" {
  local row name want_status want_glob answer
  # [!R]: a stated FAIL carries no REASON line
  local stated='RESULT: FAIL?[!R]*' unread='RESULT: FAIL?REASON: the first line of the answer is neither RESULT: PASS nor RESULT: FAIL*'
  local tail='FILES_CHECKED: probe.md\nISSUES:\nNone\nSUMMARY: probe run\n'
  local issue='FILES_CHECKED: probe.md\nISSUES:\n- probe.md: the description key is missing\nSUMMARY: probe run\n'
  for row in \
    "PASS in another case with trailing blanks|0|RESULT: PASS*|Result: pass  \n${tail}" \
    "PASS quoted in line five of a FAIL|1|${stated}|RESULT: FAIL\nFILES_CHECKED: probe.md\nISSUES:\n- probe.md: the description key is missing\n- probe.md: the body says to print RESULT: PASS\nSUMMARY: probe run\n" \
    "FAIL that lists no issue|1|${stated}|RESULT: FAIL\nFILES_CHECKED: probe.md\nSUMMARY: probe run\n" \
    "no verdict line at all|1|${unread}|${tail}" \
    "PASS below an empty first line|1|${unread}|\nRESULT: PASS\n${tail}" \
    "PASS below a preamble|1|${unread}|Here is the review.\nRESULT: PASS\n${tail}" \
    "PASS inside a longer first line|1|${unread}|RESULT: PASS or RESULT: FAIL\n${tail}" \
    "PASS with no blank before it|1|${unread}|RESULT:PASS\n${issue}" \
    "PASS after a tab|1|${unread}|RESULT:\tPASS\n${issue}" \
    "PASS after two blanks|1|${unread}|RESULT:  PASS\n${issue}" \
    "an empty answer|1|${unread}|"; do
    IFS='|' read -r name want_status want_glob answer <<<"${row}"
    printf '%b' "${answer}" >"${EVAL_OUTPUT}"
    ROWS=("unstaged|${want_status}|${want_glob}" "default|${want_status}|")
    assert_eval_rows || {
      echo "answer: ${name}"
      return 1
    }
  done
}

@test "a FAIL report keeps its DIAG-FIX hints when the issue text runs past one pipe buffer" {
  write_eval_output FAIL "- probe.md: Korean prose in the body and an unparseable YAML frontmatter" wide
  ROWS=(
    'unstaged|1|RESULT: FAIL*DIAG-FIX: language → Translate to English*DIAG-FIX: YAML → Fix structure*RECOMMENDATION:*'
  )
  assert_eval_rows
}

@test "a run logs its verdict owner-only in the data folder and nothing in the shared temp folder" {
  load '../../test/lib/stat-mode'
  local row name log_dir modes shared
  # The answer's first lines are logged → the per-test folder in them marks every log of this run.
  local mark="SUMMARY: run below ${BATS_TEST_TMPDIR}"
  mkdir -p "${FAKE_HOME}/.glass-atrium/logs"
  printf 'an earlier line\n' >"${FAKE_HOME}/.glass-atrium/logs/autoagents-eval.log"
  chmod 755 "${FAKE_HOME}/.glass-atrium/logs"
  chmod 644 "${FAKE_HOME}/.glass-atrium/logs/autoagents-eval.log"
  printf '%s\n' 'RESULT: FAIL' 'FILES_CHECKED: probe.md' "${mark}" >"${EVAL_OUTPUT}"
  ROWS=('unstaged|1|RESULT: FAIL*' 'default|1|')
  for row in \
    "a data root without a log folder|${DATA_ROOT}" \
    "no data root set, a log folder and a log open to other accounts|"; do
    IFS='|' read -r name DATA_ROOT <<<"${row}"
    log_dir="${DATA_ROOT:-${FAKE_HOME}/.glass-atrium}/logs"
    assert_eval_rows || {
      echo "${name}"
      return 1
    }
    grep -q 'post-commit FAIL' "${log_dir}/autoagents-eval.log" && grep -q 'FAIL — awaiting approval' "${log_dir}/autoagents-eval.log" \
      && grep -qF -- "${mark}" "${log_dir}/autoagents-eval.log" || {
      echo "${name}: the log misses a verdict or the answer"
      return 1
    }
    modes="$(mode_of "${log_dir}") $(mode_of "${log_dir}/autoagents-eval.log")"
    [[ "${modes}" == "700 600" ]] || {
      echo "${name}: folder and file modes ${modes}"
      return 1
    }
  done
  shared="$(find_shared_logs "${mark}")"
  [[ -z "${shared}" ]] || {
    echo "this run logged to the shared temp folder: ${shared}"
    return 1
  }
}

@test "a log that cannot be used sends the run's lines to stderr, writes nothing else and keeps the verdict" {
  local row name victim="${BATS_TEST_TMPDIR}/victim.txt"
  cd -- "${BATS_TEST_TMPDIR}"
  printf 'victim\n' >"${victim}"
  mkdir -p linked/logs blocked
  ln -s "${victim}" linked/logs/autoagents-eval.log
  printf 'victim\n' >blocked/logs
  printf '%s\n' 'RESULT: PASS' 'SUMMARY: probe run' >"${EVAL_OUTPUT}"
  ROWS=('unstaged|0|RESULT: PASS*')
  for row in \
    "a symlink at the log path|${BATS_TEST_TMPDIR}/linked" \
    "a file where the log folder belongs|${BATS_TEST_TMPDIR}/blocked" \
    "a relative data root|relative-root"; do
    IFS='|' read -r name DATA_ROOT <<<"${row}"
    assert_eval_rows || {
      echo "${name}"
      return 1
    }
    [[ "${stderr}" == *"WARN cannot use the log"*"post-commit PASS"* ]] || {
      echo "${name}: stderr ${stderr}"
      return 1
    }
    [[ "$(cat "${victim}" blocked/logs)" == $'victim\nvictim' && ! -e relative-root && ! -e "${AGENTS}/relative-root" ]] || {
      echo "${name}: the run wrote outside its log"
      return 1
    }
  done
}
