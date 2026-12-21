#!/usr/bin/env bats
# validate-large-diff.bats — verdict + perf suite for the PostToolUse(Edit|Write) large-diff
# advisory after folding its repo-detection into the first diff:
#   old: git rev-parse --is-inside-work-tree  +  git diff --numstat  +  git diff --cached --numstat
#        = 3 git subprocesses per edit.
#   new: git diff --numstat (its non-zero exit outside a work tree replaces rev-parse) +
#        git diff --cached --numstat = 2 git subprocesses per edit (1 on the non-repo path).
#
# VERDICT PARITY (a): TOTAL = unstaged-churn + staged-churn (a SUM, not a HEAD net), and the
# strict `>400` threshold, are unchanged — proven at the boundary (400 → no advisory, 401 →
# SCOPE-080), on the staged+unstaged split (300+150=450 → advisory), and on binary dashes (0).
# PERF INVARIANT (b): the no-op/repo path now runs 2 git subprocesses (was 3), the non-repo path
# 1 — counted with a mock `git` on PATH. No live repo state is read.
# WHICH REPOSITORY (c): git is started only for the repository the session was opened in, or one on
# the project-tools trust list; a repository met further down the tree, and a directory with no
# `.git` entry above it, start no git at all. Both calls carry the settings that keep a background
# read from writing the index and from starting a diff program.
#
# Hermetic: a mock `git` on PATH returns scripted numstat / repo-presence and logs every call.
# Every run happens in ${WORK}/proj, a directory holding its own `.git` entry, named as the
# session's project directory.

bats_require_minimum_version 1.5.0

HOOK_SH="${BATS_TEST_DIRNAME}/../validate-large-diff.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "validate-large-diff.sh not found: ${HOOK_SH}"
  command -v awk >/dev/null 2>&1 || skip "awk required"
  WORK="$(mktemp -d -t validate-large-diff-bats.XXXXXX)"
  WORK="$(cd -P -- "${WORK}" && pwd -P)"
  mkdir -p "${WORK}/bin" "${WORK}/proj/.git" "${WORK}/data/data"
  RUN_DIR="${WORK}/proj"
  SESSION_DIR="${WORK}/proj"
  install_mock_git
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Mock git: logs each invocation (one line) then answers from env —
#   FAKE_NONREPO=1        → every git call exits 128 (outside a work tree)
#   FAKE_UNSTAGED / FAKE_STAGED → numstat body for the unstaged / the --cached numstat call
#     (printf %b, so \t and \n in the fixture are real tabs/newlines). rev-parse is still answered
#     so a regression that reintroduces it does not silently break this mock.
# The log line also carries the directory the call ran in and the GIT_OPTIONAL_LOCKS it saw.
install_mock_git() {
  {
    printf '#!/usr/bin/env bash\n'
    printf 'printf "git %%s | cwd=%%s | locks=%%s\\n" "$*" "${PWD}" "${GIT_OPTIONAL_LOCKS:-unset}" >>%q\n' "${WORK}/gitlog"
    printf '[[ "${FAKE_NONREPO:-}" == 1 ]] && exit 128\n'
    printf 'case "$*" in\n'
    printf '  "rev-parse --is-inside-work-tree") printf "true\\n" ;;\n'
    printf '  *" diff "*"--cached --numstat") printf "%%b" "${FAKE_STAGED:-}" ;;\n'
    printf '  *" diff "*"--numstat") printf "%%b" "${FAKE_UNSTAGED:-}" ;;\n'
    printf '  *) exit 0 ;;\n'
    printf 'esac\n'
  } >"${WORK}/bin/git"
  chmod +x "${WORK}/bin/git"
}

# Drive the hook with the mock git first on PATH, in RUN_DIR, with SESSION_DIR as the session's
# project directory (empty = the variable is not set at all); stderr merged so the SCOPE-080
# advisory lands in $output. Extra args (env assignments) pass through to `env`. GIT_DIR and the
# trust-everything switch never leak in from the caller's own environment.
run_hook() {
  local -a session=()
  : >"${WORK}/gitlog"
  [[ -z "${SESSION_DIR}" ]] || session=("CLAUDE_PROJECT_DIR=${SESSION_DIR}")
  run env -u GIT_DIR -u GA_HOOK_PROJECT_TOOLS -u CLAUDE_PROJECT_DIR \
    GA_DATA_ROOT="${WORK}/data" "${session[@]}" "$@" PATH="${WORK}/bin:${PATH}" \
    bash -c 'cd -- "$2" && printf "" | bash "$1" 2>&1' _ "${HOOK_SH}" "${RUN_DIR}"
}

# A second repository below the session's project: ${WORK}/proj/vendor/kit with its own `.git` entry.
make_nested_repo() {
  mkdir -p "${WORK}/proj/vendor/kit/.git" "${WORK}/proj/vendor/kit/src"
}

# Fails loudly (never skips) when the temp dir itself sits inside a repository, because the
# no-entry rows could not tell anything there.
require_no_git_entry_above_work() {
  local dir="${WORK}"
  while [[ "${dir}" != "/" && -n "${dir}" ]]; do
    [[ ! -e "${dir}/.git" ]] || {
      printf 'the temp dir %s lies inside a repository (%s/.git)\n' "${WORK}" "${dir}" >&2
      return 1
    }
    dir="${dir%/*}"
  done
  [[ ! -e "/.git" ]]
}

# Git subprocess count = lines in the call log (0 when absent — grep -c zero-match safe).
git_call_count() {
  [[ -f "${WORK}/gitlog" ]] || {
    printf '0\n'
    return 0
  }
  wc -l <"${WORK}/gitlog" | tr -d ' '
}

# --- VERDICT PARITY (a) --------------------------------------------------------

@test "verdict: no-op repo (no changes) → TOTAL 0 → exit 0, no SCOPE-080 advisory" {
  run_hook FAKE_UNSTAGED="" FAKE_STAGED=""
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SCOPE-080"* ]] || return 1
}

@test "verdict: small diff (8 lines) → below threshold → no advisory" {
  run_hook FAKE_UNSTAGED='5\t3\tfile.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SCOPE-080"* ]] || return 1
}

@test "verdict boundary: exactly 400 lines → strict >400 means NO advisory" {
  run_hook FAKE_UNSTAGED='400\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SCOPE-080"* ]] || return 1
}

@test "verdict boundary: 401 lines → SCOPE-080 advisory, still exit 0 (non-blocking)" {
  run_hook FAKE_UNSTAGED='401\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SCOPE-080"* ]] || return 1
  [[ "${output}" == *"Large diff detected"* ]] || return 1
}

@test "verdict: TOTAL is unstaged + staged SUM (300+150=450 > 400 → advisory)" {
  # A HEAD-net single-call substitution would net these differently; the SUM is what must hold.
  run_hook FAKE_UNSTAGED='300\t0\tu.txt\n' FAKE_STAGED='150\t0\ts.txt\n'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SCOPE-080"* ]] || return 1
}

@test "verdict: staged-only churn counts (0 unstaged + 450 staged → advisory)" {
  run_hook FAKE_UNSTAGED='' FAKE_STAGED='450\t0\ts.txt\n'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SCOPE-080"* ]] || return 1
}

@test "verdict: binary files (numstat dashes) contribute 0 lines → no advisory" {
  run_hook FAKE_UNSTAGED='-\t-\timage.png\n' FAKE_STAGED='-\t-\tblob.bin\n'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SCOPE-080"* ]] || return 1
}

@test "verdict: a .git entry git cannot use → exit 0, no advisory (short-circuit preserved)" {
  run_hook FAKE_NONREPO=1
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SCOPE-080"* ]] || return 1
}

# --- PERF INVARIANT (b): fewer git subprocesses --------------------------------

@test "perf: no-op repo path runs exactly 2 git subprocesses (was 3, rev-parse folded out)" {
  run_hook FAKE_UNSTAGED='' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(git_call_count)" -eq 2 ]] || {
    printf 'git calls=%s (expected 2)\n' "$(git_call_count)" >&2
    return 1
  }
  # No rev-parse in the new flow.
  grep -q 'rev-parse' "${WORK}/gitlog" && return 1
  return 0
}

@test "perf: large-diff repo path also runs exactly 2 git subprocesses" {
  run_hook FAKE_UNSTAGED='401\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SCOPE-080"* ]] || return 1
  [[ "$(git_call_count)" -eq 2 ]] || return 1
}

@test "perf: a .git entry git cannot use short-circuits at 1 git subprocess (the first diff's non-zero exit)" {
  run_hook FAKE_NONREPO=1
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(git_call_count)" -eq 1 ]] || {
    printf 'git calls=%s (expected 1)\n' "$(git_call_count)" >&2
    return 1
  }
}

# --- WHICH REPOSITORY (c) --------------------------------------------------------

@test "repo: both git calls carry the bare-repository switch, the no-program flags, the submodule flag and no optional locks" {
  run_hook FAKE_UNSTAGED='401\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(git_call_count)" -eq 2 ]] || return 1
  local line
  while IFS= read -r line; do
    [[ "${line}" == "git -c safe.bareRepository=explicit diff --no-ext-diff --no-textconv --ignore-submodules=dirty "*"--numstat | cwd=${WORK}/proj | locks=0" ]] || {
      printf 'unexpected git call: %s\n' "${line}" >&2
      return 1
    }
  done <"${WORK}/gitlog"
  grep -q -- ' --cached --numstat ' "${WORK}/gitlog" || return 1
}

@test "repo: a directory with no .git entry above it starts no git at all" {
  require_no_git_entry_above_work || return 1
  mkdir -p "${WORK}/plain/sub"
  RUN_DIR="${WORK}/plain/sub"
  SESSION_DIR="${WORK}/plain"
  run_hook FAKE_UNSTAGED='900\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SCOPE-080"* ]] || return 1
  [[ "$(git_call_count)" -eq 0 ]] || {
    cat "${WORK}/gitlog" >&2
    return 1
  }
}

@test "repo: a second repository below the session's project is left unread (0 git calls, no note)" {
  make_nested_repo
  local dir
  for dir in "${WORK}/proj/vendor/kit" "${WORK}/proj/vendor/kit/src"; do
    RUN_DIR="${dir}"
    run_hook FAKE_UNSTAGED='900\t0\tbig.txt\n' FAKE_STAGED='900\t0\tbig.txt\n'
    [[ "${status}" -eq 0 ]] || return 1
    [[ "${output}" != *"SCOPE-080"* ]] || {
      printf 'a note was written for %s\n' "${dir}" >&2
      return 1
    }
    [[ "$(git_call_count)" -eq 0 ]] || {
      cat "${WORK}/gitlog" >&2
      return 1
    }
  done
}

# The real git, a session repository that records a second one, and in the second one's config a
# file-system monitor that leaves a marker when it is started. Args: $1=path of the real git.
make_recorded_nested_repo() {
  local real_git="$1" nested="${WORK}/real/vendor/kit"
  local -a git_as_user=("${real_git}" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false)
  printf '#!/bin/sh\n: >%q\nexit 1\n' "${WORK}/monitor-ran" >"${WORK}/monitor.sh"
  chmod +x "${WORK}/monitor.sh"
  mkdir -p "${nested}"
  "${real_git}" init -q "${WORK}/real"
  "${real_git}" init -q "${nested}"
  printf 'one\n' | tee "${nested}/a.txt" >"${WORK}/real/top.txt"
  "${git_as_user[@]}" -C "${nested}" add a.txt
  "${git_as_user[@]}" -C "${nested}" commit -q --no-verify -m nested
  "${git_as_user[@]}" -C "${WORK}/real" add top.txt vendor/kit 2>/dev/null
  "${git_as_user[@]}" -C "${WORK}/real" commit -q --no-verify -m session
  "${real_git}" -C "${nested}" config core.fsmonitor "${WORK}/monitor.sh"
  # shellcheck disable=SC2016  # awk reads its own fields
  awk 'BEGIN { for (i = 0; i < 450; i++) print "line " i }' >>"${WORK}/real/top.txt"
}

@test "repo: a nested repository the session's own one records starts no program of its own" {
  local real_git
  real_git="$(command -v git)" || return 1
  make_recorded_nested_repo "${real_git}"
  [[ "$("${real_git}" -C "${WORK}/real" ls-files -s vendor/kit)" == 160000* ]] || {
    echo "the nested repository is not recorded as one" >&2
    return 1
  }
  # control: a plain diff of the session's repository does start the nested one's program
  "${real_git}" -C "${WORK}/real" diff --numstat >/dev/null
  [[ -e "${WORK}/monitor-ran" ]] || { echo "the fixture's program is never started" >&2; return 1; }
  mv -- "${WORK}/monitor-ran" "${WORK}/monitor-ran.control"

  ln -sf "${real_git}" "${WORK}/bin/git"
  RUN_DIR="${WORK}/real"
  SESSION_DIR="${WORK}/real"
  run_hook
  [[ "${status}" -eq 0 && "${output}" == *"SCOPE-080"* ]] || { echo "no note (status ${status}): ${output}" >&2; return 1; }
  [[ ! -e "${WORK}/monitor-ran" ]] || { echo "the nested repository's program was started" >&2; return 1; }
}

@test "repo: a .git FILE (a linked checkout's pointer) below the project counts as a second repository" {
  mkdir -p "${WORK}/proj/vendor/linked"
  printf 'gitdir: %s\n' "${WORK}/elsewhere" >"${WORK}/proj/vendor/linked/.git"
  RUN_DIR="${WORK}/proj/vendor/linked"
  run_hook FAKE_UNSTAGED='900\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SCOPE-080"* ]] || return 1
  [[ "$(git_call_count)" -eq 0 ]] || return 1
}

@test "repo: a repository reached through a link inside the project is judged by where it really is" {
  mkdir -p "${WORK}/outside/.git" "${WORK}/outside/src"
  ln -s "${WORK}/outside" "${WORK}/proj/linked-out"
  RUN_DIR="${WORK}/proj/linked-out/src"
  run_hook FAKE_UNSTAGED='900\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SCOPE-080"* ]] || return 1
  [[ "$(git_call_count)" -eq 0 ]] || return 1
}

@test "repo: a second repository on the project-tools trust list is read like the session's own" {
  make_nested_repo
  printf '%s\n' "${WORK}/proj/vendor/kit" >"${WORK}/data/data/trusted-project-tools"
  chmod 600 "${WORK}/data/data/trusted-project-tools"
  RUN_DIR="${WORK}/proj/vendor/kit/src"
  run_hook FAKE_UNSTAGED='401\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SCOPE-080"* ]] || return 1
  [[ "$(git_call_count)" -eq 2 ]] || return 1
}

@test "repo: a trust list that names another directory, or one others can write, does not open it" {
  make_nested_repo
  RUN_DIR="${WORK}/proj/vendor/kit"
  printf '%s\n' "${WORK}/proj/vendor" "${WORK}/proj/vendor/kit/src" >"${WORK}/data/data/trusted-project-tools"
  chmod 600 "${WORK}/data/data/trusted-project-tools"
  run_hook FAKE_UNSTAGED='900\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 && "${output}" != *"SCOPE-080"* && "$(git_call_count)" -eq 0 ]] || return 1
  printf '%s\n' "${WORK}/proj/vendor/kit" >"${WORK}/data/data/trusted-project-tools"
  chmod 664 "${WORK}/data/data/trusted-project-tools"
  run_hook FAKE_UNSTAGED='900\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 && "${output}" != *"SCOPE-080"* && "$(git_call_count)" -eq 0 ]] || return 1
}

@test "repo: GA_HOOK_PROJECT_TOOLS=1 opens a second repository too" {
  make_nested_repo
  RUN_DIR="${WORK}/proj/vendor/kit"
  run_hook GA_HOOK_PROJECT_TOOLS=1 FAKE_UNSTAGED='401\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SCOPE-080"* ]] || return 1
  [[ "$(git_call_count)" -eq 2 ]] || return 1
}

@test "repo: a session opened in a subdirectory of the repository still gets its note, from any depth" {
  mkdir -p "${WORK}/proj/app/src/deep"
  SESSION_DIR="${WORK}/proj/app"
  local dir
  for dir in "${WORK}/proj" "${WORK}/proj/app" "${WORK}/proj/app/src/deep"; do
    RUN_DIR="${dir}"
    run_hook FAKE_UNSTAGED='401\t0\tbig.txt\n' FAKE_STAGED=''
    [[ "${status}" -eq 0 ]] || return 1
    [[ "${output}" == *"SCOPE-080"* ]] || {
      printf 'no note from %s\n' "${dir}" >&2
      return 1
    }
    [[ "$(git_call_count)" -eq 2 ]] || return 1
  done
}

@test "repo: a session's project reached through a link is the same repository" {
  ln -s "${WORK}/proj" "${WORK}/proj-link"
  SESSION_DIR="${WORK}/proj-link"
  RUN_DIR="${WORK}/proj-link"
  run_hook FAKE_UNSTAGED='401\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SCOPE-080"* ]] || return 1
  [[ "$(git_call_count)" -eq 2 ]] || return 1
}

@test "repo: with no project directory named, the directory the hook runs in stands for it" {
  SESSION_DIR=""
  run_hook FAKE_UNSTAGED='401\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SCOPE-080"* ]] || return 1
  [[ "$(git_call_count)" -eq 2 ]] || return 1
}

@test "repo: a GIT_DIR in the hook's own environment names the repository, so nothing is looked up" {
  require_no_git_entry_above_work || return 1
  mkdir -p "${WORK}/plain"
  RUN_DIR="${WORK}/plain"
  SESSION_DIR="${WORK}/plain"
  run_hook GIT_DIR="${WORK}/proj/.git" FAKE_UNSTAGED='401\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SCOPE-080"* ]] || return 1
  [[ "$(git_call_count)" -eq 2 ]] || return 1
}

# --- ERROR RECORD FIELDS ---------------------------------------------------------

@test "record: the SCOPE-080 line carries its suggestion and the line count in the right fields" {
  run_hook FAKE_UNSTAGED='401\t0\tbig.txt\n' FAKE_STAGED=''
  [[ "${status}" -eq 0 ]] || return 1
  local record
  record="$(printf '%s\n' "${output}" | grep -F '"error_code":"SCOPE-080"')" || return 1
  printf '%s\n' "${record}" | jq -e '
    .message == "Large diff detected (>400 lines)"
    and .suggestion == "Request qa-code-reviewer review before committing"
    and .context == {"total_lines": 401}' >/dev/null || {
    printf 'unexpected record: %s\n' "${record}" >&2
    return 1
  }
}
