#!/usr/bin/env bats
# post-edit-outcome-sync.sh — which open progress files a written outcome record completes.
# Hermetic: home, project folder, data root and progress folder all lie in the test's temp folder.

HOOK="${BATS_TEST_DIRNAME}/../post-edit-outcome-sync.sh"
TRACKER="${BATS_TEST_DIRNAME}/../../scripts/progress-tracker.sh"

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  SANDBOX="$(cd -- "${BATS_TEST_TMPDIR}" && pwd -P)"
  PROJ="${SANDBOX}/proj"
  RECORD="${PROJ}/memory/outcomes/record.md"
  OPEN="${SANDBOX}/open"
  mkdir -p "${SANDBOX}/home" "${PROJ}/memory/outcomes"
  export HOME="${SANDBOX}/home"
  export GA_DATA_ROOT="${SANDBOX}/data-root"
  export CLAUDE_PROJECT_DIR="${PROJ}"
  unset CLAUDE_CONFIG_DIR
  cd -- "${PROJ}" || return 1

  local task
  for task in "Auth" "Docs" "Node" "Search" "User table" "Rename the user table"; do
    GA_PROGRESS_DIR="${OPEN}" bash "${TRACKER}" progress_init "${task}" >/dev/null
  done
}

# Runs the hook on the Write of an outcome record, against a fresh copy of the open progress files.
# Args: $1 = agent · $2 = result · $3 = body, with \n for a newline
sync_outcome() {
  export GA_PROGRESS_DIR
  GA_PROGRESS_DIR="$(mktemp -d "${SANDBOX}/progress.XXXXXX")"
  cp "${OPEN}"/progress-*.md "${GA_PROGRESS_DIR}/"
  printf -- '---\nagent: %s\ntask_type: bug-fix\nresult: %s\n---\n%b' "${1}" "${2}" "${3}" >"${RECORD}"
  run bash "${HOOK}" <<<"{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"${RECORD}\"}}"
}

# Fails unless the hook left exit 0 and completed exactly the expected progress files.
# Args: $1 = case name · $2 = their slugs, in name order, joined by a space
assert_completed() {
  [ "${status}" -eq 0 ] || {
    printf '%s: exit %s\n%s\n' "${1}" "${status}" "${output}"
    return 1
  }
  local file completed=""
  for file in "${GA_PROGRESS_DIR}"/progress-*.md; do
    grep -q '^status: completed$' "${file}" || continue
    file="${file##*/progress-}"
    completed+="${completed:+ }${file%.md}"
  done
  [ "${completed}" = "${2}" ] || {
    printf '%s: completed "%s", expected "%s"\n' "${1}" "${completed}" "${2}"
    return 1
  }
}

@test "a done outcome completes the progress files whose slug it holds as a whole token, and no other" {
  # row: name | agent | body | slugs completed
  local rows=(
    'start of a longer word|glass-atrium-dev-db|Added an index on the author column and updated the docstring of the loader.|'
    'end of a longer word|glass-atrium-dev-db|Fixed the date parser. Did some research on locales first.|'
    'next to a capital letter|glass-atrium-dev-db|Moved nodeId and the docsURL.|'
    'next to a digit|glass-atrium-dev-db|Removed auth2 and 3docs.|'
    'next to a hyphen|glass-atrium-dev-db|Split the pre-auth step from docs-build.|'
    'next to an underscore|glass-atrium-dev-db|Cleared node_modules and old_docs.|'
    'part of the agent name|glass-atrium-dev-node|Fixed the date parser.|'
    'the whole agent name|node|Fixed the date parser.|'
    'between spaces|glass-atrium-dev-db|Closed the auth task.|auth'
    'between punctuation and newlines|glass-atrium-dev-db|auth\n(docs), "node".|auth docs node'
    'end of the file|glass-atrium-dev-db|Closed: search|search'
    'in the body and in the agent name|glass-atrium-dev-node|Closed the node task.|node'
    'a slug that ends in another slug|glass-atrium-dev-db|Finished rename-the-user-table.|rename-the-user-table'
  )
  local row name agent body expected
  for row in "${rows[@]}"; do
    IFS='|' read -r name agent body expected <<<"${row}"
    sync_outcome "${agent}" "done" "${body}"
    assert_completed "${name}" "${expected}" || return 1
  done
}

@test "an outcome that is not done completes no progress file, even one it names" {
  sync_outcome glass-atrium-dev-db failed 'Stopped the auth task.'
  assert_completed 'result: failed' ''
}
