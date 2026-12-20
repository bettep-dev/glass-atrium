#!/usr/bin/env bats
# target-files-extract.bats — the two plan Target Files extractors (hooks/lib/target-files.sh), called
# directly:
#   * one list → its lines, status 0; no list → nothing, status 0.
#   * more than one list (html: two sections of the id; md: the heading twice, apart or back to back),
#     or an html section with a section nested in it → nothing, status 3. Never the first, the last,
#     or the lists joined: a plan carries exactly one.
#   * html entities are decoded once: the text "&lt;" written as &amp;lt; stays "&lt;".
#
# Hermetic: the lib is sourced into the test shell with its pipe-end wrapper; nothing is written.

bats_require_minimum_version 1.5.0

setup() {
  # shellcheck source-path=SCRIPTDIR source=../lib/pipe-drain.sh
  source "${BATS_TEST_DIRNAME}/../lib/pipe-drain.sh"
  # shellcheck source-path=SCRIPTDIR source=../lib/target-files.sh
  source "${BATS_TEST_DIRNAME}/../lib/target-files.sh"
  # the sourcing hook runs under pipefail; so does the test
  set -o pipefail
}

# Non-blank lines of $output, whitespace-trimmed, joined by "|".
list_joined() {
  printf '%s\n' "${output}" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' | paste -sd'|' -
}

@test "html: one section gives its items, one per line" {
  run extract_target_files_section '<h1>Plan</h1>
<section id="target-files" class="x"><h2>Target Files</h2><ul>
<li><code>hooks/a.sh</code></li><li>src/b.ts</li></ul></section><section id="other"><p>z</p></section>'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(list_joined)" == "Target Files|hooks/a.sh|src/b.ts" ]] || {
    printf 'got: %s\n' "$(list_joined)"
    return 1
  }
}

@test "html: no section of the id gives nothing, status 0" {
  run extract_target_files_section '<section id="goal"><p>ship it</p></section>'
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${output}" ]] || return 1
}

@test "html: two sections of the id give nothing, status 3" {
  local first='<section id="target-files"><ul><li>src/first.ts</li></ul></section>'
  local second='<section id="target-files"><ul><li>src/second.ts</li></ul></section>'
  run extract_target_files_section "${first}<section id=\"notes\"><p>n</p></section>${second}"
  [[ "${status}" -eq 3 ]] || {
    printf 'status %s: %s\n' "${status}" "${output}"
    return 1
  }
  [[ -z "${output}" ]] || return 1

  # back to back, and on separate lines
  run extract_target_files_section "${first}
${second}"
  [[ "${status}" -eq 3 ]] || return 1
  [[ -z "${output}" ]] || return 1
}

@test "html: a section nested in the list gives nothing, status 3" {
  run extract_target_files_section '<section id="target-files"><section><h3>x</h3></section><ul><li>src/owned.sh</li></ul></section>'
  [[ "${status}" -eq 3 ]] || return 1
  [[ -z "${output}" ]] || return 1
}

@test "html: entities are decoded once" {
  run extract_target_files_section '<section id="target-files"><ul><li>src/a&amp;b.ts</li><li>gen/&lt;name&gt;.ts</li><li>doc/a&amp;lt;b.md</li><li>doc/x&amp;amp;y.md</li></ul></section>'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(list_joined)" == 'src/a&b.ts|gen/<name>.ts|doc/a&lt;b.md|doc/x&amp;y.md' ]] || {
    printf 'got: %s\n' "$(list_joined)"
    return 1
  }
}

@test "md: one heading gives the lines up to the next heading of its level" {
  run extract_target_files_heading '# Plan
## Goal
- ship it
## Target Files
- `hooks/a.sh`
- `src/b.ts`
## Open Questions
- none'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(list_joined)" == '- `hooks/a.sh`|- `src/b.ts`' ]] || {
    printf 'got: %s\n' "$(list_joined)"
    return 1
  }
}

@test "md: no heading gives nothing, status 0" {
  run extract_target_files_heading '# Plan
## Goal
- ship it
### Target Files
- not/an/h2.ts'
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${output}" ]] || return 1
}

@test "md: the heading twice gives nothing, status 3 — apart or back to back" {
  run extract_target_files_heading '## Target Files
- src/first.ts
## Notes
- n
## Target Files
- src/second.ts'
  [[ "${status}" -eq 3 ]] || {
    printf 'status %s: %s\n' "${status}" "${output}"
    return 1
  }
  [[ -z "${output}" ]] || return 1

  run extract_target_files_heading '## Target Files
- src/first.ts
## target files
- src/second.ts
## Notes'
  [[ "${status}" -eq 3 ]] || return 1
  [[ -z "${output}" ]] || return 1
}

@test "md: a list larger than a pipe buffer comes through whole" {
  local body i
  body="$(
    printf '%s\n' '# Plan' '## Target Files'
    for ((i = 0; i < 6000; i++)); do printf -- '- src/generated/file-%05d.ts\n' "${i}"; done
    printf '%s\n' '## Notes' '- n'
  )"
  run extract_target_files_heading "${body}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(printf '%s\n' "${output}" | grep -c 'src/generated/file-')" == "6000" ]] || return 1
  [[ "${output}" != *"## Notes"* ]] || return 1
}
