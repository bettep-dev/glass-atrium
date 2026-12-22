#!/usr/bin/env bats
# scope-match-decl-parse.bats — unit pins for `scope_decl_files`, the `[SCOPE] files=` field parser
# shared by the drift advisory (PreToolUse) and the recorder's scope-excess leg (SubagentStop).
#
# What this suite exists to prevent: a mis-SPLIT field is not a cosmetic parse bug. The separator-less
# form parsed as ONE entry whose basename was `out=none`, so the correctly-declared path failed to
# match and the caller fired a FALSE excess — an advisory accusing compliant work, which is strictly
# worse than emitting no signal at all. The rows below pin both directions: a declared path matches in
# EITHER separator form, and an undeclared path still misses in either (the tolerance defangs nothing) —
# including when a separator-less field carries prose in a sibling out=, the shape that made the
# second half of that claim false.
#
# BATS GATING NOTE: @test bodies run under errexit; a mid-body bare `[[ ]]` / `(( ))` is inert on
# bash 3.2.57 but GATES on CI's bash 5.3.9 — `[ ]` and plain commands gate on BOTH (measured, bats
# 1.13.0 on both legs, so bash is the variable, not bats). Every assertion here `return 1`s on
# mismatch.

bats_require_minimum_version 1.5.0

LIB_SH="${BATS_TEST_DIRNAME}/../lib/scope-match.sh"

setup() {
  [[ -f "${LIB_SH}" ]] || skip "scope-match.sh not found: ${LIB_SH}"
  # shellcheck source=../lib/scope-match.sh
  source "${LIB_SH}"
}

# $1=[SCOPE] line, $2=expected newline-joined entry list ('' = no entries at all).
assert_entries() {
  local got
  got="$(scope_decl_files "${1}")"
  [[ "${got}" == "${2}" ]] || {
    echo "line: ${1}" >&2
    echo "expected entries [${2}], got [${got}]" >&2
    return 1
  }
}

# $1=candidate path, $2=[SCOPE] line — the path is inside the declaration (no excess).
assert_declared() {
  match_file_against_allowed "${1}" "$(scope_decl_files "${2}")" || {
    echo "expected [${1}] to match declaration [${2}]" >&2
    return 1
  }
}

# $1=candidate path, $2=[SCOPE] line — the path is outside the declaration (excess stays detectable).
refute_declared() {
  ! match_file_against_allowed "${1}" "$(scope_decl_files "${2}")" || {
    echo "expected [${1}] NOT to match declaration [${2}]" >&2
    return 1
  }
}

@test "canonical ' · ' form parses to the declared paths" {
  assert_entries '[SCOPE] files=hooks/a.sh, hooks/b.sh · deliverable=bug-fix · out=none' \
    'hooks/a.sh
hooks/b.sh'
}

@test "separator-less form parses identically (the false-excess regression)" {
  assert_entries '[SCOPE] files=hooks/a.sh hooks/b.sh deliverable=bug-fix out=none' \
    'hooks/a.sh
hooks/b.sh'
}

@test "mixed comma list with a missing final separator keeps every declared path" {
  assert_entries '[SCOPE] files=hooks/a.sh, hooks/b.sh deliverable=fix out=none' \
    'hooks/a.sh
hooks/b.sh'
}

@test "a declared path matches in BOTH separator forms" {
  assert_declared 'hooks/X.sh' '[SCOPE] files=hooks/X.sh · deliverable=bug-fix · out=none' \
    && assert_declared 'hooks/X.sh' '[SCOPE] files=hooks/X.sh deliverable=bug-fix out=none'
}

@test "an undeclared path still misses in BOTH forms (tolerance defangs nothing)" {
  refute_declared 'hooks/undeclared.sh' '[SCOPE] files=hooks/a.sh · deliverable=fix · out=none' \
    && refute_declared 'hooks/undeclared.sh' '[SCOPE] files=hooks/a.sh deliverable=fix out=none'
}

# Plan 3631 §7 step 1's literal — the row above pinned that generalization while exercising only
# `out=none`, and it was false here. TWO conditions are needed together: files= unterminated by a
# middot AND a prose out=. The bare word `helper` used to survive the `=`-token drop into the
# allow-list, where the lenient matcher swallowed hooks/lib/helper.sh and the excess went silent.
@test "prose in a separator-less out= leaks no bare word into the allow-list" {
  local lit='[SCOPE] files=hooks/X.sh,hooks/test/X.bats deliverable=bug-fix out=인접 helper, 신규 테스트 3종'
  assert_entries "${lit}" 'hooks/X.sh
hooks/test/X.bats' \
    && refute_declared 'hooks/lib/helper.sh' "${lit}" \
    && assert_declared 'hooks/X.sh' "${lit}"
}

# The bare-word drop is GATED on a preceding `=` token precisely so an extensionless path — no `/`
# and no `.` — survives inside the files= list itself. Ungating it would make Makefile a FALSE
# excess, the one outcome this parser must never produce.
@test "an extensionless declared path survives the bare-word drop" {
  assert_entries '[SCOPE] files=Makefile, scripts/build.sh deliverable=fix out=none' 'Makefile
scripts/build.sh' \
    && assert_declared 'Makefile' '[SCOPE] files=Makefile, scripts/build.sh deliverable=fix out=none'
}

@test "a literally-copied <placeholder> template yields NO entries (callers skip, never accuse)" {
  assert_entries '[SCOPE] files=<comma-separated allowed paths> · deliverable=<type> · out=none' ''
}

@test "without separators, an angle bracket refuses the list only from inside the files= value" {
  assert_entries '[SCOPE] files=hooks/a.sh deliverable=fix out=rename of a -> b' 'hooks/a.sh' \
    && assert_entries '[SCOPE] files=hooks/a.sh deliverable=<deliverable type> out=none' 'hooks/a.sh' \
    && assert_entries '[SCOPE] files=rename of hooks/a.sh -> hooks/b.sh deliverable=fix out=none' '' \
    && assert_entries '[SCOPE] files=hooks/a.sh, <more paths> deliverable=fix out=none' ''
}

@test "a pipe inside a later field cannot truncate the file list" {
  assert_entries '[SCOPE] files=hooks/a.sh deliverable=fix out=<exclusions|none>' 'hooks/a.sh'
}

@test "backtick-wrapped paths and a pipe-terminated field keep their existing shapes" {
  assert_entries '[SCOPE] files=`hooks/a.sh` | deliverable=fix' 'hooks/a.sh'
}

# --- opening-`files=` anchoring -------------------------------------------------------------
# The bind used to be greedy and unanchored, so the LAST `files=` in the line won. Both shapes
# below replaced the declared list wholesale, which turned the declared path into a FALSE excess.

@test "a later files= inside another field cannot rebind the file list" {
  local lit='[SCOPE] files=hooks/a.sh · deliverable=fix · out=legacy files=none'
  assert_entries "${lit}" 'hooks/a.sh' \
    && assert_declared 'hooks/a.sh' "${lit}" \
    && refute_declared 'hooks/zzz.sh' "${lit}"
}

@test "a mid-word files= match cannot rebind the file list" {
  local lit='[SCOPE] files=hooks/a.sh profiles=data · out=none'
  assert_declared 'hooks/a.sh' "${lit}" \
    && refute_declared 'hooks/zzz.sh' "${lit}"
}

@test "a bare files= at the start of the line still binds" {
  assert_entries 'files=hooks/a.sh · out=none' 'hooks/a.sh'
}

@test "a line with no files= field at all yields no entries" {
  assert_entries '[SCOPE] deliverable=fix · out=none' ''
}

# --- `=`-bearing declared paths -------------------------------------------------------------
# The sibling-field drop is keyed on the grammar's OWN three field names. Dropping every
# `=`-bearing token also dropped a genuine declared path, and an edit to it then read as excess.

@test "a declared path containing = survives alongside its siblings" {
  local lit='[SCOPE] files=docs/a=b.md, hooks/x.sh · deliverable=fix · out=none'
  assert_entries "${lit}" 'docs/a=b.md
hooks/x.sh' \
    && assert_declared 'docs/a=b.md' "${lit}" \
    && assert_declared 'hooks/x.sh' "${lit}" \
    && refute_declared 'hooks/zzz.sh' "${lit}"
}

@test "the grammar's own field names are still dropped in the separator-less form" {
  assert_entries '[SCOPE] files=hooks/a.sh deliverable=bug-fix out=none' 'hooks/a.sh'
}

# The drop vocabulary is matched case-insensitively because the opening bind accepts `[Ff]iles=`.
# A narrower drop set let an uppercase field spelling through as an unknown key, which stopped the
# bare-word drop firing and leaked the swallowed field's prose into the allow-list — the plan-3631
# §7 leak the second refusal exists to close.
@test "an uppercase field spelling leaks no prose into the allow-list" {
  local lit='[SCOPE] files=hooks/a.sh OUT=none legacy'
  refute_declared 'monitor/legacy/x.ts' "${lit}" \
    && assert_declared 'hooks/a.sh' "${lit}"
}

@test "every field name drops in either case" {
  assert_entries '[SCOPE] Files=hooks/a.sh DELIVERABLE=bug-fix Out=none' 'hooks/a.sh'
}

# --- a value with no path list -----------------------------------------------------------------
# A value with no path-shaped entry is no list: comparing against its words would accuse authored
# files that are in scope.

@test "a prose or shorthand files= value yields NO entries (callers skip, never compare against words)" {
  assert_entries '[SCOPE] files=the file list of the plan · deliverable=fix · out=none' '' \
    && assert_entries '[SCOPE] files=as agreed, see plan 12 (section 3.2). · out=none' '' \
    && assert_entries '[SCOPE] files=none' ''
}

@test "without separators, a path in another field does not turn a prose files= value into a list" {
  assert_entries '[SCOPE] files=the file list of the plan deliverable=fix out=none, not docs/x.md' '' \
    && assert_entries '[SCOPE] files=the file list of the plan OUT=docs/x.md, lib/y.sh' '' \
    && assert_declared 'hooks/a.sh' '[SCOPE] files=hooks/a.sh deliverable=fix out=none, not docs/x.md'
}

@test "a value mixing prose words and real paths stays a list, and the paths are compared" {
  local lit='[SCOPE] files=the parser hooks/a.sh and its README.md · deliverable=fix · out=none'
  assert_declared 'hooks/a.sh' "${lit}" \
    && assert_declared 'README.md' "${lit}" \
    && refute_declared 'monitor/src/x.ts' "${lit}"
}

@test "one entry of any path shape makes the value a list: directory, glob, extension, dotfile" {
  assert_entries '[SCOPE] files=hooks/' 'hooks/' \
    && assert_entries '[SCOPE] files=*.bats' '*.bats' \
    && assert_entries '[SCOPE] files=install.sh' 'install.sh' \
    && assert_entries '[SCOPE] files=.gitignore' '.gitignore' \
    && assert_entries '[SCOPE] files=Makefile .gitignore' 'Makefile
.gitignore'
}

# --- hand-off files ----------------------------------------------------------------------------
# A closed location set: a progress checkpoint in a profile's project memory dir, or a file under a
# system temp root. Everything a write could do harm in stays outside it, wherever HOME sits.

# $1=want (exempt|flagged), $2=path, $3=home, $4=data root and $5=install root the path is judged under
# (default: a fixture home outside every temp root that holds the other two).
assert_handoff() {
  local got='flagged' home="${3:-/home/fixture}"
  # shellcheck disable=SC2310  # the predicate's status is the answer
  if HOME="${home}" GA_DATA_ROOT="${4:-${home}/.glass-atrium}" GA_ROOT="${5:-${home}/.glass-atrium}" \
    scope_path_is_handoff_file "${2}"; then
    got='exempt'
  fi
  [[ "${got}" == "${1}" ]] || {
    echo "path [${2}]: expected ${1}, got ${got}" >&2
    return 1
  }
}

@test "hand-off files: a progress checkpoint and a temp-root file are exempt, by location alone" {
  local path
  # shellcheck disable=SC2088  # the literal ~/ form is the fixture: the predicate expands it by hand
  for path in '/tmp/job-7/pr-body.md' '/private/tmp/job-7/notes.txt' '/var/folders/ab/cd/T/notes.md' \
    '/home/fixture/.claude/projects/-home-fixture/memory/progress-task.md' \
    '/home/fixture/.claude-work/projects/-home-fixture/memory/progress-task.md' \
    '~/.claude/projects/-home-fixture/memory/progress-task.md'; do
    assert_handoff exempt "${path}" || return 1
  done
}

@test "hand-off files: the checkpoint shape opens with the shared config-root grammar" {
  local root_re
  # shellcheck disable=SC2016  # $1 expands in the child bash.
  root_re="$(bash -c 'source "$1" && printf "%s" "${CLAUDE_CONFIG_ROOT_RE}"' _ \
    "${BATS_TEST_DIRNAME}/../lib/claude-config-dirs.sh")"
  [[ -n "${root_re}" && "${_SCOPE_HANDOFF_CHECKPOINT_RE}" == "/${root_re}projects/"* ]] || {
    echo "checkpoint shape [${_SCOPE_HANDOFF_CHECKPOINT_RE}] left the config-root grammar [${root_re}]" >&2
    return 1
  }
}

@test "hand-off files: settings, hooks, install and data roots, other trees and home files stay flagged" {
  local path
  for path in 'hooks/a.sh' 'notes/pr-body.md' \
    '/home/fixture/.claude/settings.json' '/home/fixture/.claude/hooks/x.sh' \
    '/home/fixture/.claude/projects/-home-fixture/memory/MEMORY.md' \
    '/home/fixture/.claude/projects/-home-fixture/memory/sub/progress-a.md' \
    '/home/fixture/.claude/projects/-home-fixture/progress-a.md' \
    '/home/fixture/.glass-atrium/hooks/x.sh' '/home/fixture/.glass-atrium/data/x.json' \
    '/home/fixture/.bashrc' '/home/fixture/notes/pr-body.md' '/srv/other-repo/src/a.ts' '/etc/hosts' \
    '/tmp/job-7/../../home/fixture/.claude/settings.json' '/tmp/proj/.claude/settings.json' \
    '/tmp/proj/.git/hooks/pre-commit' '/tmp/.profile' '/tmp' '/tmp/'; do
    assert_handoff flagged "${path}" || return 1
  done
  # A sandbox whose home or data root sits under a temp root keeps both protected.
  assert_handoff flagged '/tmp/sandbox/home/notes.md' '/tmp/sandbox/home' '/tmp/sandbox/data' \
    && assert_handoff flagged '/tmp/sandbox/data/logs/x.log' '/tmp/sandbox/home' '/tmp/sandbox/data' \
    && assert_handoff exempt '/tmp/sandbox/notes.md' '/tmp/sandbox/home' '/tmp/sandbox/data'
}

@test "hand-off files: a sandbox root protects its files in either spelling of a macOS temp root" {
  local row name want path home data install
  for row in \
    'home short, path long|flagged|/private/tmp/sb/home/notes.md|/tmp/sb/home||' \
    'home long, path short|flagged|/tmp/sb/home/notes.md|/private/tmp/sb/home||' \
    'data root short, path long|flagged|/private/var/folders/ab/sb/data/x.log||/var/folders/ab/sb/data|' \
    'data root long, path short|flagged|/var/folders/ab/sb/data/x.log||/private/var/folders/ab/sb/data|' \
    'install root short, path long|flagged|/private/var/tmp/sb/install/x.sh|||/var/tmp/sb/install' \
    'install root long, path short|flagged|/var/tmp/sb/install/x.sh|||/private/var/tmp/sb/install' \
    'beside the roots, path long|exempt|/private/tmp/sb/notes.md|/tmp/sb/home|/tmp/sb/data|/tmp/sb/install' \
    'beside the roots, path short|exempt|/tmp/sb/notes.md|/private/tmp/sb/home|/private/tmp/sb/data|/private/tmp/sb/install' \
    'checkpoint, home short|exempt|/private/tmp/sb/home/.claude/projects/-p/memory/progress-a.md|/tmp/sb/home||' \
    'checkpoint, home long|exempt|/tmp/sb/home/.claude/projects/-p/memory/progress-a.md|/private/tmp/sb/home||'; do
    IFS='|' read -r name want path home data install <<<"${row}"
    assert_handoff "${want}" "${path}" "${home}" "${data}" "${install}" || {
      echo "${name}" >&2
      return 1
    }
  done
}

@test "hand-off files: a temp-root path is exempt only as deep as the walk judges its folders" {
  local deepest='/tmp' i
  for ((i = 1; i <= 32; i++)); do
    deepest="${deepest}/d${i}"
  done
  assert_handoff exempt "${deepest}/notes.md" \
    && assert_handoff flagged "${deepest}/d33/notes.md"
}

@test "hand-off files: a file inside a git working tree or behind a link under a temp root stays flagged" {
  local base="${BATS_TEST_TMPDIR}/handoff"
  case "${base}" in
    /tmp/* | /private/tmp/* | /var/tmp/* | /private/var/tmp/* | /var/folders/* | /private/var/folders/*) ;;
    *) skip "the bats temp dir is not under a system temp root: ${base}" ;;
  esac
  mkdir -p "${base}/plain" "${base}/tree/.git" "${base}/tree/src" "${base}/elsewhere"
  ln -s "${base}/elsewhere" "${base}/linked"
  : >"${base}/elsewhere/real.md"
  ln -s "${base}/elsewhere/real.md" "${base}/plain/link.md"
  assert_handoff exempt "${base}/plain/notes.md" \
    && assert_handoff flagged "${base}/tree/src/a.ts" \
    && assert_handoff flagged "${base}/tree/notes.md" \
    && assert_handoff flagged "${base}/linked/notes.md" \
    && assert_handoff flagged "${base}/plain/link.md"
}

# --- declaration-line selection from record 0 ------------------------------------------------
# A delegation prompt routinely quotes earlier `[SCOPE]`-bearing text (a verdict, a rule excerpt)
# ahead of its own declaration. Selecting that quoted line either read a wrong file list (a FALSE
# excess on the declared path) or read nothing and skipped the comparison (a silently lost signal).

# $1 = record-0 prompt text → prints the entries scope_decl_from_record0 hands the field parser.
record0_entries() {
  # shellcheck disable=SC2154  # BATS_TEST_TMPDIR is set by bats per test.
  local tpath="${BATS_TEST_TMPDIR}/transcript.jsonl" line
  jq -cn --arg t "${1}" '{type:"user", message:{role:"user", content:$t}}' >"${tpath}"
  line="$(scope_decl_from_record0 "${tpath}")"
  scope_decl_files "${line}"
}

@test "record 0 yields the line-opening declaration whatever [SCOPE] text precedes or decorates it" {
  local real='[SCOPE] files=hooks/real.sh · deliverable=fix · out=none'
  local -a names=(
    'quoted verdict first'
    'earlier-round prose declaration first'
    'placeholder rule excerpt first'
    'mention without files= first'
    'bare mention with an empty files= value first'
    'block-quoted declaration first'
    'JSON-quoted fix prose first'
    'a later line-opening declaration does not override the first'
    'harness-indented declaration'
    'list-marker bullet declaration'
    'numbered-item declaration'
    'backtick-wrapped path value'
    'bold-wrapped path value'
    'backtick-wrapped line first'
    'bold-wrapped line first'
  )
  # shellcheck disable=SC2016  # backticks in the rows are literal prompt text, not expansions.
  local -a prompts=(
    "> reviewer: the [SCOPE] files= list omitted hooks/test/x.bats"$'\n'"${real}"
    "Earlier round: [SCOPE] files=hooks/old.sh · out=none"$'\n'"${real}"
    '  `[SCOPE] files=<comma-separated allowed paths/dirs> · deliverable=<type> · out=<excluded|none>`'$'\n'"${real}"
    '[SCOPE] — the 7th delegation element'$'\n'"${real}"
    '[SCOPE] files= must list the tests'$'\n'"${real}"
    '> [SCOPE] files=hooks/quoted.sh · out=none'$'\n'"${real}"
    '"fix": "Add hooks/y.sh to [SCOPE] files=. Rewrite the rest"'$'\n'"${real}"
    "${real}"$'\n''[SCOPE] files=hooks/later.sh · out=none'
    "Fix E1."$'\n'"  ${real}"
    "- ${real}"
    "1. ${real}"
    '[SCOPE] files=`hooks/real.sh` · deliverable=fix · out=none'
    '[SCOPE] files=**hooks/real.sh** · deliverable=fix · out=none'
    '`[SCOPE]` files=hooks/old.sh · deliverable=fix · out=none'$'\n'"${real}"
    '- **[SCOPE] files=hooks/old.sh**'$'\n'"${real}"
  )
  local i got
  for i in "${!names[@]}"; do
    got="$(record0_entries "${prompts[${i}]}")"
    [[ "${got}" == 'hooks/real.sh' ]] || {
      echo "${names[${i}]}: expected [hooks/real.sh], got [${got}]" >&2
      return 1
    }
  done
}

@test "a line-opening wrapped token or whole-line wrap is not a declaration" {
  local real='[SCOPE] files=hooks/real.sh · deliverable=fix · out=none'
  local -a names=(
    'backtick-wrapped declaration'
    'bold-wrapped token'
    'whole-line bold declaration'
    'backtick-wrapped token closed by a pipe separator'
    'bold-wrapped token closed by a grammar key'
    'bold-wrapped token with a wrapped value closed by end of line'
    'indented backtick-wrapped token with a comma list closed by a middot'
    'bold-wrapped token with a wrapped comma list closed by end of line'
    'whole-line backtick wrap with a space-separated list'
  )
  # shellcheck disable=SC2016  # backticks in the rows are literal prompt text, not expansions.
  local -a prompts=(
    "\`${real}\`"
    '**[SCOPE]** files=hooks/real.sh · deliverable=fix · out=none'
    '**[SCOPE] files=hooks/real.sh**'
    '`[SCOPE]` files=hooks/real.sh | deliverable=fix'
    '**[SCOPE]** files=hooks/real.sh deliverable=fix out=none'
    '**[SCOPE]** files=`hooks/real.sh`'
    '  `[SCOPE]` files=hooks/a.sh, hooks/test/a.bats · deliverable=fix · out=none'
    '**[SCOPE]** files=`hooks/a.sh`,`hooks/test/a.bats`'
    '`[SCOPE] files=hooks/a.sh hooks/b.sh · deliverable=fix · out=none`'
  )
  local i got
  for i in "${!names[@]}"; do
    got="$(record0_entries "${prompts[${i}]}")"
    [[ -z "${got}" ]] || {
      echo "${names[${i}]}: expected no declaration, got [${got}]" >&2
      return 1
    }
  done
}

@test "record 0 with [SCOPE] only mid-line yields no declaration (the comparison is skipped)" {
  local got
  got="$(record0_entries 'Implement it. [SCOPE] files=hooks/a.sh · out=none')"
  [[ -z "${got}" ]] || {
    echo "mid-line prose parsed as a declaration: [${got}]" >&2
    return 1
  }
}

# --- readers over the pipe buffer -------------------------------------------------------------
# Under the consumers' `set -Eeuo pipefail`, an early-exit reader whose writer still has a write to make
# reports the writer's SIGPIPE 141 instead of its own verdict — a multi-write writer races it at any size.

# $1 = first line → a ~140 KB file of that line plus filler lines; prints its path.
big_text_file() {
  local path="${BATS_TEST_TMPDIR}/big.txt"
  {
    printf '%s\n' "${1}"
    seq -f 'filler line %05g of ordinary delegation text' 1 3000
  } >"${path}"
  printf '%s' "${path}"
}

@test "record 0 over the pipe buffer yields its line-1 declaration under pipefail" {
  local real='[SCOPE] files=hooks/real.sh · deliverable=fix · out=none' text
  local tpath="${BATS_TEST_TMPDIR}/transcript.jsonl"
  text="$(big_text_file "${real}")"
  jq -Rsc '{type:"user", message:{role:"user", content:.}}' <"${text}" >"${tpath}"
  run bash -c 'set -Eeuo pipefail; source "$1"; scope_decl_from_record0 "$2"' _ "${LIB_SH}" "${tpath}"
  [[ "${status}" -eq 0 && "${output}" == "${real}" ]] || {
    echo "status ${status}: ${output}"
    return 1
  }
}

@test "a standing-rule disclosure on line 1 of concerns over the pipe buffer exempts its path under pipefail" {
  local text
  text="$(big_text_file 'shellcheck fix in hooks/side.sh')"
  run bash -c 'set -Eeuo pipefail; source "$1"; scope_concerns_exempts_path hooks/side.sh "$(cat "$2")"' \
    _ "${LIB_SH}" "${text}"
  [[ "${status}" -eq 0 ]] || {
    echo "status ${status}: ${output}"
    return 1
  }
}

# --- selector status --------------------------------------------------------------------------
# grep status 1 is "no declaration"; 2 or higher is a read that never happened. Absorbing both into
# an empty result made an unread declaration look like an absent one, so each caller reported
# "no [SCOPE]" or skipped its comparison silently on a failure it could not see.

# Prints a PATH dir whose grep fails with status 2 on the selector's pattern and is real otherwise.
forced_grep_failure_dir() {
  local dir="${BATS_TEST_TMPDIR}/forced-grep" real_grep
  real_grep="$(type -P grep)"
  mkdir -p "${dir}"
  {
    printf '%s\n' '#!/usr/bin/env bash'
    printf '%s\n' 'for _a in "$@"; do'
    printf '%s\n' "  case \"\${_a}\" in *'[[]SCOPE[]]'*) echo 'grep: forced read error' >&2; exit 2 ;; esac"
    printf '%s\n' 'done'
    printf '%s\n' "exec \"${real_grep}\" \"\$@\""
  } >"${dir}/grep"
  chmod +x "${dir}/grep"
  printf '%s' "${dir}"
}

@test "the selector separates no declaration (status 0, silent) from an unread one (status 2, reason on stderr)" {
  local real='[SCOPE] files=hooks/real.sh · deliverable=fix · out=none'
  local row name text forced want_out want_status want_err path_prefix
  for row in \
    $'no declaration\x1fplain delegation prose\x1f0\x1f\x1f0\x1f' \
    "declaration present"$'\x1f'"${real}"$'\x1f0\x1f'"${real}"$'\x1f0\x1f' \
    "grep fails on a declaration"$'\x1f'"${real}"$'\x1f1\x1f\x1f2\x1fscope_decl_select' \
    $'grep fails on prose\x1fplain delegation prose\x1f1\x1f\x1f2\x1fscope_decl_select'; do
    IFS=$'\x1f' read -r name text forced want_out want_status want_err <<<"${row}"
    path_prefix=""
    [[ "${forced}" == "1" ]] && path_prefix="$(forced_grep_failure_dir):"
    # shellcheck disable=SC2016  # $1/$2 expand in the child bash.
    run --separate-stderr env PATH="${path_prefix}${PATH}" bash -c \
      'set -Eeuo pipefail; source "$1"; printf "%s\n" "$2" | drain_after scope_decl_select' \
      _ "${LIB_SH}" "${text}"
    [[ "${status}" -eq "${want_status}" && "${output}" == "${want_out}" ]] || {
      echo "${name}: status ${status} (want ${want_status}), stdout [${output}] (want [${want_out}])"
      echo "stderr: ${stderr}"
      return 1
    }
    if [[ -z "${want_err}" ]]; then
      [[ -z "${stderr}" ]] || {
        echo "${name}: unexpected stderr [${stderr}]"
        return 1
      }
    else
      [[ "${stderr}" == *"${want_err}"* ]] || {
        echo "${name}: no reason on stderr [${stderr}]"
        return 1
      }
    fi
  done
}

@test "record 0 passes an unread declaration's status through to its caller" {
  local tpath="${BATS_TEST_TMPDIR}/transcript.jsonl" dir
  jq -cn --arg t '[SCOPE] files=hooks/real.sh · deliverable=fix · out=none' \
    '{type:"user", message:{role:"user", content:$t}}' >"${tpath}"
  dir="$(forced_grep_failure_dir)"
  # shellcheck disable=SC2016  # $1/$2 expand in the child bash.
  run --separate-stderr env PATH="${dir}:${PATH}" bash -c \
    'set -Eeuo pipefail; source "$1"; scope_decl_from_record0 "$2"' _ "${LIB_SH}" "${tpath}"
  [[ "${status}" -eq 2 && -z "${output}" && "${stderr}" == *"scope_decl_select"* ]] || {
    echo "status ${status}, stdout [${output}], stderr [${stderr}]"
    return 1
  }
}
