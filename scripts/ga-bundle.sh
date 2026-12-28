#!/usr/bin/env bash
# ga-bundle.sh — shows which finished branches join a target without a conflict. usage() below is the contract. A look
# leaves nothing in the repository but objects that no name points to.
# SC2310: the functions called in conditions answer by their status, and end the script where git has no answer.
# shellcheck disable=SC2310
set -Eeufo pipefail
IFS=$'\n\t'

readonly EXIT_USAGE=64 EXIT_NO_ANSWER=69

# a caller inside a git hook names its own repository and index in these
unset -v GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX

# Number 0 is the target, the others are the branches in the given order; ALL and TAKEN list numbers, a line each.
NAMES=() SHAS=() REASONS=() ALL="" TAKEN=""

usage() {
  cat <<TEXT
Usage, inside the repository of the branches:
  ga-bundle.sh look <target> <branch>...

look shows whether each branch joins the target and each other one, names the files that conflict, and proposes the set
that fits, taken in the given order. It changes no branch, no index and no file.

Exit status: 0 done, each branch left out is named · ${EXIT_USAGE} usage ·
${EXIT_NO_ANSWER} a branch or git gives no answer.
It never pushes, opens or merges a pull request, or deletes a branch or a worktree.
TEXT
}

end() {
  (printf 'ga-bundle: %s\n' "$2") >&2 || true
  exit "$1"
}

fail_unanswered() { end "${EXIT_NO_ANSWER}" "$1"; }

main() {
  case "${1:-}" in
    look) shift ;;
    -h | --help) usage && return ;;
    *) end "${EXIT_USAGE}" "unknown form (see --help)" ;;
  esac
  run_form "$@"
}

# Looks at target $1 and the branches behind it.
run_form() {
  (($# > 1)) || end "${EXIT_USAGE}" "a target and at least one branch are needed (see --help)"
  enter_top
  load_commits "$@"
  print_pairs
  build_set commit_scratch
  print_set "proposed set"
}

# Goes to the top of the worktree: git names files in conflict from the caller's folder on.
enter_top() {
  local top
  top="$(git rev-parse --show-cdup)" || fail_unanswered "no repository here"
  [[ -z "${top}" ]] || CDPATH="" cd -- "${top}"
}

load_commits() {
  local name sha
  for name in "$@"; do
    sha="$(git rev-parse --verify --quiet "${name}^{commit}")" || fail_unanswered "cannot read ${name}"
    git merge-base "${SHAS[0]:-${sha}}" "${sha}" >/dev/null || fail_unanswered "${name} shares no history with $1"
    ALL+="${#SHAS[@]}"$'\n'
    NAMES+=("${name}") SHAS+=("${sha}")
  done
  git merge-tree --write-tree "${SHAS[0]}" "${SHAS[0]}" >/dev/null \
    || fail_unanswered "this git cannot look whether branches join (merge-tree --write-tree, git 2.38 or later)"
}

# True when commit $1 is commit $2 or in its history.
is_in() {
  local status=0
  git merge-base --is-ancestor "$1" "$2" || status=$?
  ((status <= 1)) || fail_unanswered "git cannot compare $1 and $2"
  return "${status}"
}

print_pairs() {
  local left right verdict
  printf 'each pair, %s (%s) first\n' "${NAMES[0]}" "${SHAS[0]}"
  for left in ${ALL}; do
    for right in ${ALL}; do
      ((right > left)) || continue
      if is_in "${SHAS[right]}" "${SHAS[left]}"; then
        verdict="joins, ${NAMES[left]} holds all of ${NAMES[right]}"
      elif ((left > 0)) && is_in "${SHAS[left]}" "${SHAS[right]}"; then
        verdict="joins, ${NAMES[right]} holds all of ${NAMES[left]}"
      else
        judge "${SHAS[left]}" "${right}"
        verdict="${STOP:-joins}"
      fi
      printf '  %s + %s: %s\n' "${NAMES[left]}" "${NAMES[right]}" "${verdict}"
    done
  done
}

# Looks whether commit $1 and branch number $2 join. Sets JUDGED, the joined tree, OPTIONS, those git joins them under,
# and STOP, why the branch stays out: empty = it joins.
judge() {
  # any other style keeps a line that both sides add at one place once, and cuts one of two entries short
  OPTIONS=(-c core.quotePath=false -c merge.conflictStyle=diff3)
  merge_trees "$1" "$2"
}

# Merges commit $1 and branch number $2 in git's objects alone. Sets JUDGED, FILES, those in conflict, and STOP.
merge_trees() {
  local status=0 answer
  STOP=""
  answer="$(LC_ALL=C git "${OPTIONS[@]}" merge-tree --write-tree --name-only "$1" "${SHAS[$2]}")" || status=$?
  JUDGED="${answer%%$'\n'*}"
  # git answers 1 for a conflict and for a commit it cannot read alike; only a conflict comes with a tree
  [[ "${status}" -le 1 && "${JUDGED}" =~ ^[0-9a-f]+$ ]] || fail_unanswered "git has no answer for ${NAMES[$2]}"
  ((status == 1)) || return 0
  answer=$'\n'"${answer#*$'\n'}"
  FILES="${answer%%$'\n\n'*}"
  # some kinds list no file, a directory renamed in two ways for one
  [[ -n "${FILES}" ]] || FILES=$'\n'"the folders ($(awk '/^CONFLICT/' <<<"${answer}"))"
  FILES="${FILES#$'\n'}"
  FILES="${FILES//$'\n'/, }"
  STOP="conflicts in ${FILES}"
}

# Takes the branches in their order, each where it fits TIP, the target with those taken before it; $1 is the function
# that moves TIP on, or sets STOP.
build_set() {
  local index
  TIP="${SHAS[0]}" TAKEN=$'0\n'
  for index in ${ALL}; do
    REASONS[index]=""
    ! is_in "${SHAS[index]}" "${TIP}" || continue
    judge "${TIP}" "${index}"
    [[ -n "${STOP}" ]] || "$1" "${index}"
    REASONS[index]="${STOP}"
    [[ -n "${STOP}" ]] || TAKEN+="${index}"$'\n'
  done
}

# A commit no name points to: the next branch is judged against it.
commit_scratch() {
  TIP="$(git -c user.name=ga-bundle -c user.email=ga-bundle@localhost \
    commit-tree -p "${TIP}" -p "${SHAS[$1]}" -m look "${JUDGED}")" || fail_unanswered "git cannot write a commit"
}

# Prints the target with the branches taken under title $1, then those left out.
print_set() {
  local index holder reason
  printf '%s\n' "$1"
  for index in ${TAKEN}; do printf '  %s\n' "${NAMES[index]}"; done
  printf 'left out\n'
  for index in ${ALL}; do
    [[ $'\n'"${TAKEN}" != *$'\n'"${index}"$'\n'* ]] || continue
    reason="${REASONS[index]}"
    for holder in ${TAKEN}; do
      is_in "${SHAS[index]}" "${SHAS[holder]}" || continue
      reason+="${reason:+, but }${NAMES[holder]} holds all of it"
      break
    done
    printf '  %s: %s\n' "${NAMES[index]}" "${reason}"
  done
}

main "$@"
