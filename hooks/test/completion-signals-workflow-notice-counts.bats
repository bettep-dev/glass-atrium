#!/usr/bin/env bats
# completion-signals-workflow-notice-counts.bats — the completion-signal rules say where a lost
# workflow agent shows.
#
# WHY: a workflow run that lost agents still ends as `completed`. Its notice carries a count of
# failed agents and a count of agents with an empty result, and no rule named them, so a loss was
# seen only when the script itself reported it. The rule that stops a gated stage on a missing
# review or security verdict (**Missing gate verdict**) did not say where to see the loss either.
#
# WHAT IS PINNED: one rule line under `#### Completion signals` in the orchestrator skill, by its
# distinctive tokens only, so wording around them can change:
#   * it names the workflow notice and both counts;
#   * it names the run's journal as the place to find the lost agent;
#   * for a review or security stage it POINTS to **Missing gate verdict** in the role file and
#     does not restate that rule, and the pointer's target exists.
#
# SCOPE: document content only. No hook is invoked and nothing is executed: no hook reads these
# counts. The field names a notice gives the two counts are not pinned, because the repository
# does not name them.
#
# Run via: bats hooks/test/completion-signals-workflow-notice-counts.bats
# Requires: bats, awk, grep. No monitor/DB touched.

REPO_ROOT="${BATS_TEST_DIRNAME}/../.."
SKILL="${REPO_ROOT}/skills/glass-atrium-ops-orchestrator.md"
ROLE="${REPO_ROOT}/skills/glass-atrium-ops-orchestrator-role.md"

SECTION_HEADING='#### Completion signals'
NOTICE_TOKEN='workflow notice'
JOURNAL_TOKEN='journal.jsonl'
POINTER_FILE='skills/glass-atrium-ops-orchestrator-role.md'
POINTER_RULE='**Missing gate verdict**'
# A phrase of the missing-verdict rule's own body: its presence here would be a restatement.
RESTATEMENT_TOKEN='never an empty finding list'

setup() {
  # Both files always ship, so a missing one is drift and fails; a skip would read as a pass.
  local file
  for file in "${SKILL}" "${ROLE}"; do
    [[ -f "${file}" ]] || {
      printf 'rule file absent: %s\n' "${file}" >&2
      return 1
    }
  done
}

# Prints the body of the completion-signal section: the heading's line up to the next heading.
print_completion_signals_section() {
  awk -v heading="${SECTION_HEADING}" '
    $0 == heading { inside = 1; print; next }
    inside && /^#+ / { exit }
    inside { print }
  ' "${SKILL}"
}

# Prints the section's lines that name the workflow notice.
print_notice_lines() {
  print_completion_signals_section | grep -F -- "${NOTICE_TOKEN}"
}

@test "the completion-signal section exists and is not empty" {
  run print_completion_signals_section
  [[ "${status}" -eq 0 ]]
  [[ "${lines[0]}" == "${SECTION_HEADING}" ]]
  [[ "${#lines[@]}" -gt 1 ]]
}

@test "one line of the section names the workflow notice" {
  run print_notice_lines
  [[ "${status}" -eq 0 ]] || {
    printf 'no line under %s names a %s\n' "${SECTION_HEADING}" "${NOTICE_TOKEN}" >&2
    return 1
  }
  [[ "${#lines[@]}" -eq 1 ]] || {
    printf 'the rule is stated on %s lines, expected one:\n%s\n' "${#lines[@]}" "${output}" >&2
    return 1
  }
}

@test "that line names the failed-agent count and the empty-result count" {
  run print_notice_lines
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"failed-agent"* ]]
  [[ "${output}" == *"empty-result"* ]]
  [[ "${output}" == *"count"* ]]
}

@test "that line names the run's journal as the place to find the lost agent" {
  run print_notice_lines
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"${JOURNAL_TOKEN}"* ]]
}

@test "that line points to the missing-verdict rule in the role file" {
  run print_notice_lines
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"${POINTER_FILE}"* ]]
  [[ "${output}" == *"${POINTER_RULE}"* ]]
}

@test "the section points to the missing-verdict rule and does not restate it" {
  local section
  section="$(print_completion_signals_section)"
  run grep -F -- "${RESTATEMENT_TOKEN}" <<<"${section}"
  [[ "${status}" -eq 1 ]] || {
    printf 'the section restates the missing-verdict rule:\n%s\n' "${output}" >&2
    return 1
  }
}

@test "the pointer's target exists in the role file" {
  run grep -c -- "^${POINTER_RULE//\*/\\*}: " "${ROLE}"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "1" ]] || {
    printf 'expected one %s rule in %s, found %s\n' "${POINTER_RULE}" "${ROLE}" "${output}" >&2
    return 1
  }
}
