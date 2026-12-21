#!/usr/bin/env bash
# PostToolUse(Edit|Write) — detect large changes
# On a 400+ line diff, recommend qa-code-reviewer review (advisory, non-blocking)
set -Eeuo pipefail
IFS=$'\n\t'

source "${BASH_SOURCE%/*}/hook-utils.sh"

# Threshold per ~/.claude/rules/core-git-workflow.md "PR 400-line split" rule
readonly LARGE_DIFF_THRESHOLD=400

# Which repository git reads. A `git diff` over a working tree runs the programs that repository's own
# config names (a file-system monitor, a clean filter), so the hook reads only a repository somebody
# chose: the one the session was opened in, or one on the project-tools trust list
# (hook_project_tools_trusted). A repository met further down the tree — an unpacked archive, a vendored
# checkout — is left unread and gets no note. The session's own repository is read with its config as
# it stands; that config is outside what this hook can vouch for.
#
# The root is found the way git finds it for a working tree: the nearest directory, from the start
# upward, that holds a `.git` entry. Git's other discovery route, a bare repository found by its
# layout, is switched off on the call (safe.bareRepository=explicit), so the two always agree.
# Sets LARGE_DIFF_ROOT (empty when no `.git` entry is found). Args: $1=absolute physical directory.
LARGE_DIFF_ROOT=""
large_diff_set_root() {
  local dir="${1}"
  LARGE_DIFF_ROOT=""
  while [[ -n "${dir}" ]]; do
    if [[ -e "${dir}/.git" || -L "${dir}/.git" ]]; then
      LARGE_DIFF_ROOT="${dir}"
      return 0
    fi
    [[ "${dir}" == "/" ]] && return 0
    dir="${dir%/*}"
    [[ -n "${dir}" ]] || dir="/"
  done
}

# True when git may read the repository the current directory is in. A GIT_DIR in the hook's own
# environment is the user naming the repository, so nothing is looked up then.
large_diff_is_chosen_repo() {
  local here_root session_dir
  [[ -z "${GIT_DIR:-}" ]] || return 0
  cd -P . 2>/dev/null || return 1
  large_diff_set_root "${PWD}"
  here_root="${LARGE_DIFF_ROOT}"
  [[ -n "${here_root}" ]] || return 1
  session_dir="$(project_guard_dir 2>/dev/null)" || session_dir="${PWD}"
  session_dir="$(cd -P -- "${session_dir}" 2>/dev/null && pwd -P)" || session_dir=""
  if [[ -n "${session_dir}" ]]; then
    large_diff_set_root "${session_dir}"
    [[ "${LARGE_DIFF_ROOT}" != "${here_root}" ]] || return 0
  fi
  hook_project_tools_trusted "${here_root}"
}

# shellcheck disable=SC2310  # predicate: any non-zero status is the leave-unread answer
large_diff_is_chosen_repo || exit 0

# GIT_OPTIONAL_LOCKS=0: a diff run behind every edit must not take the index lock or rewrite the index
# (git's own advice for a background reader), and with no index write no index hook runs. --no-ext-diff
# and --no-textconv: a line count needs neither, so neither kind of configured program is started.
# --ignore-submodules=dirty: a repository recorded inside this one counts by its recorded commit alone;
# without the flag git starts inside it to look for edits, and runs the programs its config names.
#
# The repo-detection stays folded into the first diff: `git diff` itself exits non-zero where it
# finds no usable repository, so its exit code replaces a standalone `git rev-parse` probe —
# 2 git subprocesses per edit, 1 when the first diff fails, 0 when no `.git` entry is found.
# The unstaged + staged churn sum and the >threshold verdict are unchanged.
readonly -a LARGE_DIFF_GIT=(git -c safe.bareRepository=explicit diff --no-ext-diff --no-textconv --ignore-submodules=dirty)
LINES=$(GIT_OPTIONAL_LOCKS=0 "${LARGE_DIFF_GIT[@]}" --numstat 2>/dev/null | awk '{s+=$1+$2} END {print s+0}') || exit 0
STAGED=$(GIT_OPTIONAL_LOCKS=0 "${LARGE_DIFF_GIT[@]}" --cached --numstat 2>/dev/null | awk '{s+=$1+$2} END {print s+0}')
TOTAL=$((LINES + STAGED))

if [[ "${TOTAL}" -gt "${LARGE_DIFF_THRESHOLD}" ]]; then
  emit_error "SCOPE-080" "info" \
    "Large diff detected (>${LARGE_DIFF_THRESHOLD} lines)" \
    "Request qa-code-reviewer review before committing" \
    "{\"total_lines\":${TOTAL}}"
  # stderr at exit 0 never reaches the model; the same note also goes back as additionalContext.
  hook_add_advisory "[large-diff] Large diff detected: ${TOTAL} changed lines (over ${LARGE_DIFF_THRESHOLD}). Request qa-code-reviewer review before committing. Non-blocking."
  hook_flush_advisory PostToolUse
fi

exit 0
