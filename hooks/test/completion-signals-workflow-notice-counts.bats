#!/usr/bin/env bats
# completion-signals-workflow-notice-counts.bats — a workflow run that lost agents still reads
# `completed`, so the rule line naming the notice's two counts is what shows the loss; for a lost
# review or security stage it points to **Missing gate verdict** instead of restating that rule.
#
# Not pinned: the field names a notice gives the two counts, which the repository does not name.
#
# Run via: bats hooks/test/completion-signals-workflow-notice-counts.bats
# Requires: bats, awk, grep.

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

# Fails unless the workflow-notice line holds every given token.
assert_notice_line_names() {
  local token
  run print_notice_lines
  [[ "${status}" -eq 0 ]] || {
    printf 'reading the %s line ended with status %s:\n%s\n' "${NOTICE_TOKEN}" "${status}" "${output}" >&2
    return 1
  }
  for token in "$@"; do
    [[ "${output}" == *"${token}"* ]] || {
      printf 'the %s line does not name %s:\n%s\n' "${NOTICE_TOKEN}" "${token}" "${output}" >&2
      return 1
    }
  done
}

@test "the completion-signal section exists and is not empty" {
  run print_completion_signals_section
  [[ "${status}" -eq 0 ]] || {
    printf 'reading the section ended with status %s:\n%s\n' "${status}" "${output}" >&2
    return 1
  }
  [[ "${lines[0]}" == "${SECTION_HEADING}" ]] || {
    printf 'the section does not open with %s:\n%s\n' "${SECTION_HEADING}" "${output}" >&2
    return 1
  }
  [[ "${#lines[@]}" -gt 1 ]] || {
    printf 'nothing stands under %s\n' "${SECTION_HEADING}" >&2
    return 1
  }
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
  assert_notice_line_names 'failed-agent' 'empty-result' 'count'
}

@test "that line names the run's journal as the place to find the lost agent" {
  assert_notice_line_names "${JOURNAL_TOKEN}"
}

@test "that line points to the missing-verdict rule in the role file" {
  assert_notice_line_names "${POINTER_FILE}" "${POINTER_RULE}"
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
  [[ "${status}" -eq 0 && "${output}" == "1" ]] || {
    printf 'expected one %s rule in %s, found %s (status %s)\n' \
      "${POINTER_RULE}" "${ROLE}" "${output}" "${status}" >&2
    return 1
  }
}
