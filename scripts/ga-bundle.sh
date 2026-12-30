#!/usr/bin/env bash
# ga-bundle.sh — shows which finished branches join a target without a conflict and, on request, joins them in a new
# worktree. usage() below is the contract. A look leaves nothing in the repository but objects that no name points to.
# SC2310: the functions called in conditions answer by their status, and end the script where git has no answer.
# shellcheck disable=SC2310
set -Eeufo pipefail
IFS=$'\n\t'

readonly SETTING=.ga-bundle
readonly EXIT_NONE=1 EXIT_USAGE=64 EXIT_NO_ANSWER=69 EXIT_STUCK=70 EXIT_REFUSED=77
# a path with the word test, tests, spec or specs in it, FooTest.kt too, latest.txt not
readonly TEST_PATH='((^|[^[:alpha:]])(tests?|specs?)|Tests?|Specs?)([^[:lower:]]|$)'

# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/lib/path-guard.sh"

# Number 0 is the target, the others are the branches in the given order; ALL and TAKEN list numbers, a line each.
NAMES=() SHAS=() BASES=() REASONS=() ALL="" TAKEN=""
# The files and the suites the setting names, a line each.
BOTH_SIDES="" MADE_ANEW="" SUITES=""
FOLDER="" BUNDLE="" SCRATCH="" MESSAGE='Merge {branch} into {new-branch}'

usage() {
  cat <<TEXT
Usage, inside the repository of the branches:
  ga-bundle.sh look <target> <branch>...
  ga-bundle.sh join [--message <text>] <folder> <new-branch> <target> <branch>...

look shows whether each branch joins the target and each other one, names the files that conflict, and proposes the set
that fits, taken in the given order. It changes no branch, no index and no file. join does the same, then makes a
worktree of the target in the new folder, on the new branch, and joins the set there, one merge commit per branch. The
project's hooks run: a merge one refuses is taken back and its branch left out, and a branch that only fits without it
is joined. The text is the message of each merge, with {branch} and {new-branch} for the names; without it, the message
is "${MESSAGE}".

A conflict keeps its branch out, except in a file that ${SETTING} in the target's own commit names, one per line:
  both-sides <file>   the lines of both sides are kept; one that both add may stand twice
  made-anew <file>    the side of the bundle so far is kept, and the file is to be made anew after the join
Where one side deletes such a file, or the project's .gitattributes gives it a merge of its own, git may still conflict.

Both forms end with what has to be checked on the joined set, and run none of it: the changed files, the tests among
them (test, tests, spec or specs is a word of the path), and the suites that the same setting names, one per line:
  suite <text>        a suite to run on every bundle, by its file or its call

Exit status: 0 done, each branch left out is named · ${EXIT_NONE} join: no branch was joined · ${EXIT_USAGE} usage ·
${EXIT_NO_ANSWER} a branch, the setting or git gives no answer · ${EXIT_STUCK} the new worktree stands as git left it ·
${EXIT_REFUSED} the folder exists already, or a branch stands in the place of the new one.
It never pushes, opens or merges a pull request, or deletes a branch or a worktree.
TEXT
}

end() {
  (printf 'ga-bundle: %s\n' "$2") >&2 || true
  exit "$1"
}

fail_unanswered() { end "${EXIT_NO_ANSWER}" "$1"; }

# Ends a join whose new worktree stays: $1 says why, $2 what to do before it is taken away.
fail_stuck() {
  local remedy="take away the worktree ${FOLDER} (git worktree remove) and, if it is there, the branch ${BUNDLE}"
  end "${EXIT_STUCK}" "$1: before the next call ${2:-}${remedy}"
}

cleanup() {
  if ga_guard_path "${SCRATCH}"; then rm -rf -- "${SCRATCH:?}"; fi
}

main() {
  clear_caller_repository
  case "${1:-}" in
    look) shift ;;
    join)
      shift
      if [[ "${1:-}" == --message && -n "${2:-}" ]]; then
        MESSAGE="$2"
        shift 2
      fi
      FOLDER="${1:-}" BUNDLE="${2:-}"
      require_free_place
      shift 2
      ;;
    -h | --help) usage && return ;;
    *) end "${EXIT_USAGE}" "unknown form (see --help)" ;;
  esac
  run_form "$@"
}

# Only the folder of the call decides the repository: a git hook hands its own on in the variables git names here. The
# two that carry settings for one run stay, because a runner can name a safe directory in them.
clear_caller_repository() {
  local names name
  names="$(git rev-parse --local-env-vars)" || fail_unanswered "git does not name its own variables"
  for name in ${names}; do
    [[ "${name}" == GIT_CONFIG_PARAMETERS || "${name}" == GIT_CONFIG_COUNT ]] || unset -v "${name}"
  done
}

# Looks at target $1 and the branches behind it, and joins them where a folder is given.
run_form() {
  (($# > 1)) || end "${EXIT_USAGE}" "a target and at least one branch are needed (see --help)"
  enter_top
  SCRATCH="$(ga_mktemp_dir_resolved -t ga-bundle.XXXXXX)" || fail_unanswered "no scratch folder"
  trap cleanup EXIT
  load_commits "$@"
  load_setting
  print_pairs
  build_set commit_scratch
  print_set "proposed set"
  [[ -z "${FOLDER}" ]] || join_set
  print_checks
}

require_free_place() {
  local name branch
  # git prints the branch that a form like @{-1} stands for
  name="$(git check-ref-format --branch "${BUNDLE}")" || name=""
  if [[ -z "${FOLDER}" || -z "${name}" || "${name}" != "${BUNDLE}" ]]; then
    end "${EXIT_USAGE}" "not a folder and a new branch: '${FOLDER}' '${BUNDLE}' (see --help)"
  fi
  [[ ! -e "${FOLDER}" && ! -L "${FOLDER}" ]] || end "${EXIT_REFUSED}" "exists already: ${FOLDER}"
  ! git show-ref --verify --quiet "refs/heads/${BUNDLE}" || end "${EXIT_REFUSED}" "the branch exists already: ${BUNDLE}"
  for branch in $(git for-each-ref --format='%(refname:strip=2)' refs/heads); do
    [[ "${branch}" != "${BUNDLE}"/* && "${BUNDLE}" != "${branch}"/* ]] \
      || end "${EXIT_REFUSED}" "git keeps no branch ${BUNDLE} beside the branch ${branch}"
  done
}

# Goes to the top of the worktree: git names files in conflict from the caller's folder on, the setting from the top on.
enter_top() {
  local top
  top="$(git rev-parse --show-cdup)" || fail_unanswered "no repository here"
  [[ -z "${FOLDER}" || "${FOLDER}" == /* ]] || FOLDER="${PWD}/${FOLDER}"
  [[ -z "${top}" ]] || CDPATH="" cd -- "${top}"
}

load_commits() {
  local name sha base
  for name in "$@"; do
    sha="$(git rev-parse --verify --quiet "${name}^{commit}")" || fail_unanswered "cannot read ${name}"
    base="$(git merge-base "${SHAS[0]:-${sha}}" "${sha}")" || fail_unanswered "${name} shares no history with $1"
    ALL+="${#SHAS[@]}"$'\n'
    NAMES+=("${name}") SHAS+=("${sha}") BASES+=("${base}")
  done
  git merge-tree --write-tree "${SHAS[0]}" "${SHAS[0]}" >/dev/null \
    || fail_unanswered "this git cannot look whether branches join (merge-tree --write-tree, git 2.38 or later)"
}

load_setting() {
  local kind file line=0
  write_file "${SHAS[0]}" "${SETTING}" setting
  while IFS=' ' read -r kind file || [[ -n "${kind}" ]]; do
    line=$((line + 1))
    [[ -n "${kind}" && "${kind}" != '#'* ]] || continue
    [[ -n "${file}" && "${file}" != *[[:cntrl:]]* ]] || kind=""
    case "${kind}" in
      both-sides) BOTH_SIDES+="${file}"$'\n' ;;
      made-anew) MADE_ANEW+="${file}"$'\n' ;;
      suite) SUITES+="${file}"$'\n' ;;
      *) fail_unanswered "cannot read line ${line} of ${SETTING} in ${NAMES[0]}" ;;
    esac
  done <"${SCRATCH}/setting"
  [[ -z "${BOTH_SIDES}${MADE_ANEW}" ]] || write_attributes
}

# Writes file $2 of commit or tree $1 to scratch file $3, empty where it has none.
write_file() {
  local entry
  entry="$(git --literal-pathspecs ls-tree --full-tree "$1" "$2")" || fail_unanswered "cannot read $2 in $1"
  { [[ -z "${entry}" ]] || git cat-file blob "$1:$2"; } >"${SCRATCH}/$3" || fail_unanswered "cannot read $2 in $1"
}

# Writes the attributes under which git itself settles the files of the setting, below the user's own, whose file they
# stand in for.
write_attributes() {
  local own status=0
  # a name is escaped as a pattern, then as a quoted string; the slash ties it to the top
  local -a escape=(-e 's/[\\*?[]/\\&/g' -e 's/[\\"]/\\&/g')
  own="$(git var GIT_ATTR_GLOBAL)" || status=$?
  ((status <= 1)) || fail_unanswered "this git cannot settle the files ${SETTING} names (git 2.42 or later)"
  {
    [[ ! -r "${own}" ]] || cat -- "${own}"
    LC_ALL=C sed "${escape[@]}" -e 's|..*|"/&" merge=union|' <<<$'\n'"${BOTH_SIDES}"
    LC_ALL=C sed "${escape[@]}" -e 's|..*|"/&" merge=ga-bundle-so-far|' <<<"${MADE_ANEW}"
  } >"${SCRATCH}/attributes"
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
        TAKEN="${left}"
        judge "${SHAS[left]}" "${right}"
        verdict="${STOP:-joins${SETTLED:+, settled in ${SETTLED}}}"
      fi
      printf '  %s + %s: %s\n' "${NAMES[left]}" "${NAMES[right]}" "${verdict}"
    done
  done
}

# Looks whether commit $1, made of the numbers in TAKEN, and branch number $2 join. Sets JUDGED, the joined tree,
# OPTIONS, those git joins them under, SETTLED, the files the setting settled, and STOP, why the branch stays out:
# empty = it joins.
judge() {
  # any other style keeps a line that both sides add at one place once, and cuts one of two entries short
  SETTLED="" OPTIONS=(-c core.quotePath=false -c merge.conflictStyle=diff3)
  merge_trees "$1" "$2"
  if [[ -n "${STOP}" && -e "${SCRATCH}/attributes" ]]; then
    SETTLED="${FILES}"
    OPTIONS+=(-c "core.attributesFile=${SCRATCH}/attributes" -c merge.ga-bundle-so-far.driver=true)
    merge_trees "$1" "$2"
  fi
  [[ -n "${STOP}" ]] || find_lost_line "$1" "$2"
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

# Sets STOP where a both-sides file in JUDGED lacks a line that branch number $2 added, or one that commit $1 holds
# from a number in TAKEN.
find_lost_line() {
  local file index before line
  for file in ${BOTH_SIDES}; do
    write_file "${JUDGED}" "${file}" joined
    for index in "$2" ${TAKEN}; do
      # a branch built on another one may change that one's lines
      [[ "${index}" == "$2" ]] || ! is_in "${SHAS[index]}" "${SHAS[$2]}" || continue
      before="$1"
      [[ "${index}" != "$2" ]] || before="${SHAS[index]}"
      write_file "${before}" "${file}" before
      write_file "${BASES[index]}" "${file}" base
      write_file "${SHAS[index]}" "${file}" branch
      line="$(LC_ALL=C awk 'FILENAME == ARGV[1] { before[$0]; next } FILENAME != ARGV[4] { held[$0]; next }
        NF && ($0 in before) && !($0 in held) { print; exit }' "${SCRATCH}"/{before,base,joined,branch})"
      [[ -z "${line}" ]] || STOP="${file} would lose a line of ${NAMES[index]}: ${line}"
    done
  done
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

# Prints the target with the branches taken under title $1, then those left out and the files to make anew.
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
  print_list "to make anew after the join" "${MADE_ANEW}" "none is named in ${SETTING}"
}

# Prints the lines of $2 under title $1, or $3 where there are none.
print_list() {
  local line
  printf '%s\n' "$1"
  for line in ${2:-$3}; do printf '  %s\n' "${line}"; done
}

join_set() {
  local stands="git ended with an error, and what it made stands"
  [[ "${TAKEN}" != $'0\n' ]] || end "${EXIT_NONE}" "no branch fits, nothing was made"
  # detached first: a worktree git cannot make would leave its new branch behind
  if ! git worktree add --quiet --detach -- "${FOLDER}" "${SHAS[0]}"; then
    # the error of the project's post-checkout hook is git's own, with the worktree made
    [[ ! -e "${FOLDER}" ]] || fail_stuck "${stands}"
    fail_unanswered "git cannot make ${FOLDER}"
  fi
  CDPATH="" cd -- "${FOLDER}"
  git switch --quiet --no-track -c "${BUNDLE}" || fail_stuck "${stands}"
  build_set merge_branch
  print_set "joined in ${PWD} on ${BUNDLE}"
  [[ "${TAKEN}" != $'0\n' ]] || exit "${EXIT_NONE}"
}

# Merges branch number $1 into the new worktree, or takes the merge back and sets STOP.
merge_branch() {
  local message="${MESSAGE}" said state
  message=${message//\{new-branch\}/"${BUNDLE}"}
  message=${message//\{branch\}/"${NAMES[$1]}"}
  if ! said="$(git "${OPTIONS[@]}" merge --no-ff -m "${message}" "${SHAS[$1]}" 2>&1)"; then
    said="${said//$'\n'/; }"
    STOP="the merge was refused: ${said}"
    ! git rev-parse --verify --quiet MERGE_HEAD >/dev/null || git merge --abort || true
    state="$(git rev-parse HEAD && git status --porcelain --untracked-files=no)" || state=""
    [[ "${state}" == "${TIP}" ]] \
      || fail_stuck "the merge of ${NAMES[$1]} was refused and cannot be taken back (git said: ${said})" \
        "settle the reason or leave ${NAMES[$1]} out, undo the changes git status shows in the worktree, and "
  fi
  TIP="$(git rev-parse HEAD)"
}

# Prints what has to be checked on TIP, the set as joined.
print_checks() {
  local -a list=(git -c core.quotePath=false diff-tree -r --name-only)
  local files tests
  files="$("${list[@]}" "${SHAS[0]}" "${TIP}")" || fail_unanswered "git does not list the changed files"
  # a deleted test leaves nothing to run
  tests="$("${list[@]}" --diff-filter=d "${SHAS[0]}" "${TIP}")" || fail_unanswered "git does not list the changed files"
  tests="$(LC_ALL=C grep -E -e "${TEST_PATH}" <<<"${tests}")" || tests=""
  print_list "changed files" "${files}" none
  print_list "tests among them" "${tests}" none
  print_list "suites to run beside them" "${SUITES}" "none is named in ${SETTING}"
}

main "$@"
