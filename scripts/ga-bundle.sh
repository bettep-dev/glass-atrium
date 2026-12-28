#!/usr/bin/env bash
# ga-bundle.sh — shows which finished branches join a target without a conflict and, on request, joins them in a new
# worktree. usage() below is the contract. A look leaves nothing in the repository but objects that no name points to.
# SC2310: the functions called in conditions answer by their status, and end the script where git has no answer.
# shellcheck disable=SC2310
set -Eeufo pipefail
IFS=$'\n\t'

readonly SETTING=.ga-bundle
readonly EXIT_NONE=1 EXIT_USAGE=64 EXIT_NO_ANSWER=69 EXIT_STUCK=70 EXIT_REFUSED=77

# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/lib/path-guard.sh"
# a caller inside a git hook names its own repository and index in these
unset -v GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX

# Number 0 is the target, the others are the branches in the given order; ALL and TAKEN list numbers, a line each.
NAMES=() SHAS=() BASES=() REASONS=() ALL="" TAKEN=""
# The files the setting names, a line each.
BOTH_SIDES=$'\n' MADE_ANEW=$'\n'
FOLDER="" BUNDLE="" SCRATCH=""

usage() {
  cat <<TEXT
Usage, inside the repository of the branches:
  ga-bundle.sh look <target> <branch>...
  ga-bundle.sh join <folder> <new-branch> <target> <branch>...

look shows whether each branch joins the target and each other one, names the files that conflict, and proposes the set
that fits, taken in the given order. It changes no branch, no index and no file. join does the same, then makes a
worktree of the target in the new folder, on the new branch, and joins the set there, one merge commit per branch. The
project's hooks run: a merge one refuses is taken back, and its branch is left out.

A conflict keeps its branch out, except in a file that ${SETTING} in the target's own commit names, one per line:
  both-sides <file>   the lines of both sides are kept
  made-anew <file>    the target's side is kept, and the file is to be made anew after the join

Exit status: 0 done, each branch left out is named · ${EXIT_NONE} join: no branch was joined · ${EXIT_USAGE} usage ·
${EXIT_NO_ANSWER} a branch, the setting or git gives no answer · ${EXIT_STUCK} the new worktree stands as git left it ·
${EXIT_REFUSED} the folder or the new branch exists already.
It never pushes, opens or merges a pull request, or deletes a branch or a worktree.
TEXT
}

end() {
  (printf 'ga-bundle: %s\n' "$2") >&2 || true
  exit "$1"
}

no_answer() { end "${EXIT_NO_ANSWER}" "$1"; }

cleanup() {
  if ga_guard_path "${SCRATCH}"; then rm -rf -- "${SCRATCH:?}"; fi
}

main() {
  case "${1:-}" in
    look) shift ;;
    join)
      FOLDER="${2:-}" BUNDLE="${3:-}"
      require_free_place
      shift 3
      ;;
    -h | --help) usage && return ;;
    *) end "${EXIT_USAGE}" "unknown form (see --help)" ;;
  esac
  (($# > 1)) || end "${EXIT_USAGE}" "a target and at least one branch are needed (see --help)"
  SCRATCH="$(ga_mktemp_dir_resolved -t ga-bundle.XXXXXX)" || no_answer "no scratch folder"
  trap cleanup EXIT
  load_commits "$@"
  load_setting
  print_pairs
  build_set commit_scratch "${ALL}"
  print_set "proposed set"
  [[ -z "${FOLDER}" ]] || join_set
}

require_free_place() {
  if [[ -z "${FOLDER}" || "${BUNDLE}" == -* ]] || ! git check-ref-format "refs/heads/${BUNDLE}"; then
    end "${EXIT_USAGE}" "not a folder and a new branch: '${FOLDER}' '${BUNDLE}' (see --help)"
  fi
  [[ ! -e "${FOLDER}" && ! -L "${FOLDER}" ]] || end "${EXIT_REFUSED}" "exists already: ${FOLDER}"
  ! git show-ref --verify --quiet "refs/heads/${BUNDLE}" || end "${EXIT_REFUSED}" "the branch exists already: ${BUNDLE}"
}

load_commits() {
  local name sha base
  for name in "$@"; do
    sha="$(git rev-parse --verify --quiet "${name}^{commit}")" || no_answer "cannot read ${name}"
    base="$(git merge-base "${SHAS[0]:-${sha}}" "${sha}")" || no_answer "${name} shares no history with $1"
    ALL+="${#SHAS[@]}"$'\n'
    NAMES+=("${name}") SHAS+=("${sha}") BASES+=("${base}") REASONS+=("")
  done
  git merge-tree --write-tree "${SHAS[0]}" "${SHAS[0]}" >/dev/null \
    || no_answer "this git cannot look whether branches join (merge-tree --write-tree, git 2.38 or later)"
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
      *) no_answer "cannot read line ${line} of ${SETTING} in ${NAMES[0]}" ;;
    esac
  done <"${SCRATCH}/setting"
}

# Writes file $2 of commit or tree $1 to scratch file $3 and sets its MODE and OID; all are empty where it has none.
write_file() {
  local entry _
  entry="$(git --literal-pathspecs ls-tree --full-tree "$1" "$2")" || no_answer "cannot read $2 in $1"
  IFS=$' \t' read -r MODE _ OID _ <<<"${entry}"
  : >"${SCRATCH}/$3"
  [[ -z "${OID}" ]] || git cat-file blob "${OID}" >"${SCRATCH}/$3" || no_answer "cannot read $2 in $1"
}

# True when commit $1 is commit $2 or in its history.
is_in() {
  local status=0
  git merge-base --is-ancestor "$1" "$2" || status=$?
  ((status <= 1)) || no_answer "git cannot compare $1 and $2"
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
# SETTLED, the files the setting settled, and STOP, why the branch stays out: empty = it joins.
judge() {
  local status=0 answer
  STOP="" SETTLED=""
  answer="$(LC_ALL=C git -c core.quotePath=false merge-tree --write-tree --name-only "$1" "${SHAS[$2]}")" || status=$?
  JUDGED="${answer%%$'\n'*}"
  # git answers 1 for a conflict and for a commit it cannot read alike; only a conflict comes with a tree
  [[ "${status}" -le 1 && "${JUDGED}" =~ ^[0-9a-f]+$ ]] || no_answer "git has no answer for ${NAMES[$2]}"
  ((status == 0)) || settle_conflicts "$1" "${SHAS[$2]}" "${answer#*$'\n'}"
  [[ -n "${STOP}" ]] || find_lost_line "$1" "$2"
}

# Settles the conflicts of commits $1 and $2 that $3 lists, in JUDGED, or sets STOP.
settle_conflicts() {
  local text=$'\n'"$3" file left="" info="" others
  # the kinds that need not list a file, a directory renamed in two ways for one
  others="$(awk '/^CONFLICT/ && !/^CONFLICT \((content|add\/add|modify\/delete)\)/' <<<"${text#*$'\n\n'}")"
  for file in ${text%%$'\n\n'*}; do
    if settle_file "$1" "$2" "${file}"; then
      SETTLED+="${SETTLED:+, }${file}"
      # mode 0 takes the file out, whatever object is named with it
      info+="${MODE:-0} ${OID:-${JUDGED}}"$'\t'"${file}"$'\n'
    else
      left+="${left:+, }${file}"
    fi
  done
  if [[ -n "${left}${others}" ]]; then
    STOP="conflicts in ${left:-the folders}${others:+ (${others//$'\n'/; })}"
    return
  fi
  JUDGED="$(
    export GIT_INDEX_FILE="${SCRATCH}/index"
    git read-tree "${JUDGED}" && printf '%s' "${info}" | git update-index --index-info && git write-tree
  )" || no_answer "git cannot write the joined tree"
}

# Sets MODE and OID to what the setting makes of file $3 in commits $1 and $2; status 1 = it does not settle the file,
# because it does not name it or a side has no lines to keep.
settle_file() {
  local base
  write_file "$1" "$3" ours
  [[ "${MADE_ANEW}" != *$'\n'"$3"$'\n'* ]] || return 0
  [[ "${BOTH_SIDES}" == *$'\n'"$3"$'\n'* && "${MODE}" == 100* ]] || return 1
  base="$(git merge-base "$1" "$2")" || no_answer "git cannot compare $1 and $2"
  write_file "${base}" "$3" base
  write_file "$2" "$3" theirs
  [[ "${MODE}" == 100* ]] || return 1
  git merge-file --union --quiet "${SCRATCH}"/{ours,base,theirs} || return 1
  OID="$(git hash-object -w --no-filters "${SCRATCH}/ours")" || no_answer "git cannot write $3"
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

# Takes the numbers in $2 in their order, each where it fits TIP, the target with those taken before it; $1 is the
# function that moves TIP on, or sets STOP.
build_set() {
  local index
  TIP="${SHAS[0]}" TAKEN=$'0\n'
  for index in $2; do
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
    commit-tree -p "${TIP}" -p "${SHAS[$1]}" -m look "${JUDGED}")" || no_answer "git cannot write a commit"
}

# Prints the target with the branches taken under title $1, then those left out and the files to make anew.
print_set() {
  local index holder reason file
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
  printf 'to make anew after the join\n'
  [[ "${MADE_ANEW}" != $'\n' ]] || printf '  none is named in %s\n' "${SETTING}"
  for file in ${MADE_ANEW}; do printf '  %s\n' "${file}"; done
}

join_set() {
  [[ "${TAKEN}" != $'0\n' ]] || end "${EXIT_NONE}" "no branch fits, nothing was made"
  # detached first: a worktree git cannot make would leave its new branch behind
  git worktree add --quiet --detach -- "${FOLDER}" "${SHAS[0]}" || no_answer "git cannot make ${FOLDER}"
  CDPATH="" cd -- "${FOLDER}"
  git switch --quiet --no-track -c "${BUNDLE}" || end "${EXIT_STUCK}" "git cannot make the branch in ${FOLDER}"
  build_set merge_branch "${TAKEN}"
  print_set "joined in ${FOLDER} on ${BUNDLE}"
  [[ "${TAKEN}" != $'0\n' ]] || exit "${EXIT_NONE}"
}

# Merges branch number $1 into the new worktree, or takes the merge back and sets STOP.
merge_branch() {
  local said state status=0
  said="$(git merge --no-ff -m "Merge ${NAMES[$1]} into ${BUNDLE}" "${SHAS[$1]}" 2>&1)" || status=$?
  if [[ "${status}" != 0 && -n "${SETTLED}" ]]; then
    status=0
    said="$(commit_settled "$1" 2>&1)" || status=$?
  fi
  if ((status != 0)); then
    STOP="the merge was refused: ${said//$'\n'/; }"
    ! git rev-parse --verify --quiet MERGE_HEAD >/dev/null || git merge --abort || true
    state="$(git rev-parse HEAD && git status --porcelain --untracked-files=no)" || state=""
    [[ "${state}" == "${TIP}" ]] || end "${EXIT_STUCK}" "a refused merge cannot be taken back in ${FOLDER}"
  fi
  TIP="$(git rev-parse HEAD)"
}

# Ends a merge that stopped at the files of the setting with the judged tree. git runs no pre-merge-commit hook then.
commit_settled() {
  git rev-parse --verify --quiet MERGE_HEAD >/dev/null && git read-tree --reset -u "${JUDGED}" \
    && git hook run --ignore-missing pre-merge-commit \
    && git commit --quiet -m "Merge ${NAMES[$1]} into ${BUNDLE}"
}

main "$@"
