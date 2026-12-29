#!/usr/bin/env bats
# ga-bundle.bats — which branches join a target, and the set that fits. Scratch repositories only; after every run the
# branches, the indexes, the files and the worktrees are as before.
# shellcheck disable=SC2016,SC2154,SC2312  # inner scripts are literal; bats sets output and stderr; no test expects a failed git

bats_require_minimum_version 1.5.0

setup() {
  REPO="${BATS_TEST_TMPDIR}/repo" OTHER="${BATS_TEST_TMPDIR}/other"
  git init -q -b main "${REPO}"
  git -C "${REPO}" config user.name t
  git -C "${REPO}" config user.email t@example.invalid
  put_commit code.txt 'one\ntwo\nthree' notes.md '# Notes\nold' made.json '0'
  git -C "${REPO}" worktree add -q -b other "${OTHER}"
}

# put_commit FILE TEXT [FILE TEXT]... — commits the files on the branch checked out.
put_commit() {
  while (($# > 0)); do
    printf '%b\n' "$2" >"${REPO}/$1"
    git -C "${REPO}" add -- "$1"
    shift 2
  done
  git -C "${REPO}" commit -q -m change
}

# add_branch NAME START FILE TEXT... — one commit on a new branch, main checked out again.
add_branch() {
  git -C "${REPO}" switch -q -c "$1" "$2"
  put_commit "${@:3}"
  git -C "${REPO}" switch -q main
}

get_state() {
  git -C "${REPO}" for-each-ref && git -C "${REPO}" worktree list
  git -C "${REPO}" status --porcelain && git -C "${REPO}" ls-files --stage
  git -C "${OTHER}" status --porcelain && git -C "${OTHER}" ls-files --stage
}

# run_bundle STATUS ARGUMENT... — runs the command in FROM, the repository's top by default; fails on another status or a
# changed state.
run_bundle() {
  local before
  before="$(get_state)"
  run --separate-stderr bash -c 'cd -- "$1" && bash "${@:2}"' _ "${FROM:-${REPO}}" \
    "${BATS_TEST_DIRNAME}/../ga-bundle.sh" "${@:2}"
  [[ "${status}" -eq "$1" && "$(get_state)" == "${before}" ]] \
    || { printf '%s\n' "status ${status}, wanted $1" "${output}" "${stderr}" "before: ${before}"; return 1; }
}

# has_lines TITLE LINE... — the indented lines below the title are exactly these.
has_lines() {
  local found
  found="$(awk -v title="$1" 'found && !/^ / { exit } found { print substr($0, 3) } index($0, title) == 1 { found = 1 }' <<<"${output}")"
  [[ "${found}" == "$(printf '%s\n' "${@:2}")" ]] || { printf 'below "%s":\n%s\n' "$1" "${found}"; return 1; }
}

@test "the set is taken in the given order, and a branch that conflicts is named with its files and left out" {
  add_branch a main code.txt 'A\ntwo\nthree'
  add_branch b main new.txt 'b'
  add_branch c main code.txt 'C\ntwo\nthree'
  add_branch late main code.txt 'one\ntwo\nLATE'
  put_commit code.txt 'one\ntwo\nTHREE'
  run_bundle 0 look main a b c late
  has_lines 'each pair' 'main + a: joins' 'main + b: joins' 'main + c: joins' 'main + late: conflicts in code.txt' \
    'a + b: joins' 'a + c: conflicts in code.txt' 'a + late: joins' 'b + c: joins' 'b + late: joins' 'c + late: joins'
  has_lines 'proposed set' main a b
  has_lines 'left out' 'c: conflicts in code.txt' 'late: conflicts in code.txt'
  run_bundle 0 look main c late b a
  has_lines 'proposed set' main c b
  has_lines 'left out' 'late: conflicts in code.txt' 'a: conflicts in code.txt'
}

@test "a branch that another one or the target holds is named with it and not joined a second time" {
  add_branch base main one.txt '1'
  add_branch top base two.txt '2'
  git -C "${REPO}" branch old main
  put_commit three.txt '3'
  run_bundle 0 look main old top base
  has_lines 'each pair' 'main + old: joins, main holds all of old' 'main + top: joins' 'main + base: joins' \
    'old + top: joins, top holds all of old' 'old + base: joins, base holds all of old' 'top + base: joins, top holds all of base'
  has_lines 'proposed set' main top
  has_lines 'left out' 'old: main holds all of it' 'base: top holds all of it'
}

@test "a look gives the same answer from every folder of a repository and from its bare clone" {
  local wanted from
  mkdir "${REPO}/sub"
  put_commit sub/notes.md 'old'
  add_branch a main sub/notes.md 'a'
  add_branch b main notes.md '# Notes\nfrom b\nold'
  add_branch c main sub/notes.md 'c'
  git clone -q --bare "${REPO}" "${BATS_TEST_TMPDIR}/bare"
  run_bundle 0 look main a b c
  has_lines 'proposed set' main a b
  has_lines 'left out' 'c: conflicts in sub/notes.md'
  wanted="${output}"
  for from in "${REPO}/sub" "${REPO}/.git" "${BATS_TEST_TMPDIR}/bare"; do
    FROM="${from}" run_bundle 0 look main a b c
    [[ "${output}" == "${wanted}" ]] || { printf 'from %s:\n%s\n' "${from}" "${output}"; return 1; }
  done
}

@test "a conflict git lists without a file keeps its branch out" {
  mkdir "${REPO}/d"
  put_commit d/1 '1' d/2 '2'
  add_branch adds main d/new 'new'
  git -C "${REPO}" switch -q -c split
  mkdir -p "${REPO}"/{e,g}
  git -C "${REPO}" mv d/1 e/1
  git -C "${REPO}" mv d/2 g/2
  put_commit notes.md 'split'
  git -C "${REPO}" switch -q main
  run_bundle 0 look main split adds
  has_lines 'proposed set' main split && [[ "${output}" == *$'\n  adds: conflicts in the folders (CONFLICT ('* ]]
}

@test "a branch or a git that gives no answer ends the look with no set" {
  local pair answer
  add_branch a main new.txt 'a'
  mkdir "${BATS_TEST_TMPDIR}/bin"
  # stands in for git: ends a call that holds UNKNOWN with the status and the text of ANSWER
  printf '#!/bin/sh\ncase " $* " in *" "${UNKNOWN:-none}" "*) set -- ${ANSWER:-129}; echo "$2"; exit "$1" ;; esac\nexec "%s" "$@"\n' \
    "$(command -v git)" >"${BATS_TEST_TMPDIR}/bin/git"
  chmod +x "${BATS_TEST_TMPDIR}/bin/git"
  run_bundle 69 look main a missing
  [[ -z "${output}" && "${stderr}" == *'cannot read missing'* ]] || return 1
  UNKNOWN=merge-tree PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" run_bundle 69 look main a
  [[ -z "${output}" && "${stderr}" == *'git 2.38 or later'* ]] || return 1
  pair="$(git -C "${REPO}" rev-parse main a | paste -s -d ' ' -)"
  for answer in 1 "129 $(git -C "${REPO}" rev-parse 'main^{tree}')"; do
    ANSWER="${answer}" UNKNOWN="merge-tree * ${pair}" PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" run_bundle 69 look main a
    [[ "${output}" != *'main + a'* && "${stderr}" == *'git has no answer for a'* ]] \
      || { printf 'git answers %s:\n%s\n%s\n' "${answer}" "${output}" "${stderr}"; return 1; }
  done
}
