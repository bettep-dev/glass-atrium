#!/usr/bin/env bats
# ga-bundle.bats — which branches join a target, the set that fits, and the join in a new worktree. Scratch
# repositories only; after every run the branches, the indexes, the files and the other worktrees are as before.
# shellcheck disable=SC2016,SC2154,SC2312  # inner scripts are literal; bats sets output and stderr; no test expects a failed git

bats_require_minimum_version 1.5.0

setup() {
  REPO="${BATS_TEST_TMPDIR}/repo" OTHER="${BATS_TEST_TMPDIR}/other" NEW="${BATS_TEST_TMPDIR}/new"
  git init -q -b main "${REPO}"
  git -C "${REPO}" config user.name t
  git -C "${REPO}" config user.email t@example.invalid
  put_commit code.txt 'one\ntwo\nthree' notes.md '# Notes\nold' made.json '0'
  git -C "${REPO}" worktree add -q -b other "${OTHER}"
  # the project's own hook: refuses a merge that brings bad.txt
  printf '#!/bin/sh\n[ ! -e bad.txt ] || { echo no bad file; exit 1; }\n' >"${REPO}/.git/hooks/pre-merge-commit"
  chmod +x "${REPO}/.git/hooks/pre-merge-commit"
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
  git -C "${REPO}" for-each-ref | grep -v 'refs/heads/bundle$'
  git -C "${REPO}" worktree list | grep -v '/new '
  git -C "${REPO}" status --porcelain && git -C "${REPO}" ls-files --stage
  git -C "${OTHER}" status --porcelain && git -C "${OTHER}" ls-files --stage
}

# run_bundle STATUS ARGUMENT... — runs the command in FROM, the repository's top by default, with the variables of CALLER;
# fails on another status or a changed state. The call is printed first: bats shows it above whatever check fails next.
run_bundle() {
  local before
  printf 'ga-bundle.sh%s\n' "$(printf ' %q' "${@:2}")"
  before="$(get_state)"
  run --separate-stderr env "${CALLER[@]}" bash -c 'cd -- "$1" && bash "${@:2}"' _ "${FROM:-${REPO}}" \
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

@test "branches that conflict only in files the target's own setting names join, and stay apart without it" {
  add_branch a main notes.md '# Notes\nfrom a\nold' made.json '1'
  add_branch b main notes.md '# Notes\nfrom b\nold' made.json '2' .ga-bundle 'both-sides notes.md\nmade-anew made.json'
  run_bundle 0 look main a b
  has_lines 'left out' 'b: conflicts in made.json, notes.md'
  has_lines 'to make anew' 'none is named in .ga-bundle'
  put_commit .ga-bundle '# kinds\nboth-sides notes.md\nmade-anew made.json'
  add_branch c main notes.md '# Notes\nfrom c\nold' made.json '3' code.txt 'C\ntwo\nthree'
  add_branch d main notes.md '# Notes\nfrom d\nold' code.txt 'D\ntwo\nthree'
  run_bundle 0 look main a c d
  has_lines 'each pair' 'main + a: joins' 'main + c: joins' 'main + d: joins' 'a + c: joins, settled in made.json, notes.md' \
    'a + d: joins, settled in notes.md' 'c + d: conflicts in code.txt'
  has_lines 'proposed set' main a c
  has_lines 'to make anew' made.json
}

@test "a look and a join end with the changed files, the tests among them and the suites the setting names, none run" {
  # either suite, run from any folder, leaves this file
  local mark="${BATS_TEST_TMPDIR}/ran"
  mkdir "${REPO}"/{lib,test}
  put_commit test/gone.sh '1' test/run.sh '1' code.txt 'old'
  add_branch a main latest-ß.txt 'a' lib/FooTest.kt 'a' code.txt 'a'
  git -C "${REPO}" switch -q -c b
  git -C "${REPO}" rm -q test/gone.sh
  put_commit test/run.sh 'b'
  git -C "${REPO}" switch -q main
  add_branch late main code.txt 'late' test/late.sh 'late'
  add_branch refused main bad.txt 'x' test/refused.sh 'x'
  run_bundle 0 look main a b late
  has_lines 'changed files' code.txt latest-ß.txt lib/FooTest.kt test/gone.sh test/run.sh
  has_lines 'tests among them' lib/FooTest.kt test/run.sh
  has_lines 'suites to run' 'none is named in .ga-bundle'
  put_commit .ga-bundle "suite test/all.sh\nsuite touch ${mark}" test/all.sh "touch ${mark}" code.txt 'target'
  run_bundle 0 look main late
  has_lines 'changed files' none
  has_lines 'tests among them' none
  has_lines 'suites to run' test/all.sh "touch ${mark}"
  run_bundle 0 join "${NEW}" bundle main refused b
  has_lines 'changed files' test/gone.sh test/run.sh
  has_lines 'tests among them' test/run.sh
  has_lines 'suites to run' test/all.sh "touch ${mark}"
  [[ ! -e "${mark}" ]]
}

@test "a look gives the same answer from every folder of a repository and from its bare clone" {
  local wanted from
  mkdir "${REPO}/sub"
  put_commit .ga-bundle 'both-sides notes.md' sub/notes.md 'old'
  add_branch a main notes.md '# Notes\nfrom a\nold' sub/notes.md 'a'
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

@test "the setting settles the very file it names, whatever characters the name holds" {
  put_commit .ga-bundle 'both-sides no[t]e*.md\nboth-sides a"\\b.md' 'no[t]e*.md' 'old' 'a"\b.md' 'old'
  add_branch a main 'no[t]e*.md' 'a' 'a"\b.md' 'a' notes.md 'a'
  add_branch b main 'no[t]e*.md' 'b' 'a"\b.md' 'b'
  add_branch c main notes.md 'c'
  run_bundle 0 look main a b c
  has_lines 'proposed set' main a b
  has_lines 'left out' 'c: conflicts in notes.md'
}

@test "the user's own git attributes hold beside the setting" {
  put_commit .ga-bundle 'both-sides notes.md'
  printf 'code.txt merge=union' >"${BATS_TEST_TMPDIR}/attributes"
  git -C "${REPO}" config core.attributesFile "${BATS_TEST_TMPDIR}/attributes"
  add_branch a main notes.md '# Notes\nfrom a\nold' code.txt 'A\ntwo\nthree'
  add_branch b main notes.md '# Notes\nfrom b\nold' code.txt 'B\ntwo\nthree'
  run_bundle 0 look main a b
  has_lines 'proposed set' main a b
}

@test "a conflict git lists without a file keeps its branch out beside a file the setting settles" {
  mkdir "${REPO}/d"
  put_commit .ga-bundle 'both-sides notes.md' d/1 '1' d/2 '2'
  add_branch adds main d/new 'new' notes.md 'adds'
  git -C "${REPO}" switch -q -c split
  mkdir -p "${REPO}"/{e,g}
  git -C "${REPO}" mv d/1 e/1
  git -C "${REPO}" mv d/2 g/2
  put_commit notes.md 'split'
  git -C "${REPO}" switch -q main
  run_bundle 0 look main split adds
  has_lines 'proposed set' main split && [[ "${output}" == *$'\n  adds: conflicts in the folders (CONFLICT ('* ]]
}

@test "a branch is left out when the join loses a line that it or a branch before it added to a both-sides file" {
  put_commit .ga-bundle 'both-sides notes.md'
  add_branch shared main notes.md '# Notes\nshared\nold'
  add_branch keeps shared one.txt '1'
  add_branch drops shared notes.md '# Notes\nold'
  run_bundle 0 look main drops keeps
  has_lines 'left out' 'keeps: notes.md would lose a line of keeps: shared'
  run_bundle 0 look main keeps drops
  has_lines 'left out' 'drops: notes.md would lose a line of keeps: shared'
}

@test "entries of two branches that share a line both stand whole in a both-sides file after the join" {
  local file whole='# Notes\n- first\n  shared\n- second\n  shared\nold'
  git -C "${REPO}" config merge.conflictStyle merge
  # own.md never conflicts: the project's own attribute joins it, not the setting
  put_commit .ga-bundle 'both-sides notes.md\nboth-sides own.md' own.md '# Notes\nold' .gitattributes 'own.md merge=union'
  add_branch a main notes.md '# Notes\n- first\n  shared\nold' own.md '# Notes\n- first\n  shared\nold'
  add_branch b main notes.md '# Notes\n- second\n  shared\nold'
  add_branch c main own.md '# Notes\n- second\n  shared\nold'
  run_bundle 0 join "${NEW}" bundle main a b c
  has_lines "joined in ${NEW} on bundle" main a b c
  for file in notes.md own.md; do
    printf '%b\n' "${whole}" | diff - "${NEW}/${file}" || { echo "${file}"; return 1; }
  done
}

@test "a branch, a setting or a git that gives no answer ends the look with no set" {
  local pair answer
  add_branch a main new.txt 'a'
  add_branch odd main .ga-bundle 'run something'
  add_branch named main .ga-bundle 'both-sides notes.md'
  mkdir "${BATS_TEST_TMPDIR}/bin"
  # stands in for git: ends a call that holds UNKNOWN with the status and the text of ANSWER
  printf '#!/bin/sh\ncase " $* " in *" "${UNKNOWN:-none}" "*) set -- ${ANSWER:-129}; echo "$2"; exit "$1" ;; esac\nexec "%s" "$@"\n' \
    "$(command -v git)" >"${BATS_TEST_TMPDIR}/bin/git"
  chmod +x "${BATS_TEST_TMPDIR}/bin/git"
  run_bundle 69 look main a missing
  [[ -z "${output}" && "${stderr}" == *'cannot read missing'* ]] || return 1
  run_bundle 69 look odd a
  [[ -z "${output}" && "${stderr}" == *'cannot read line 1 of .ga-bundle in odd'* ]] || return 1
  UNKNOWN=merge-tree PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" run_bundle 69 look main a
  [[ -z "${output}" && "${stderr}" == *'git 2.38 or later'* ]] || return 1
  UNKNOWN=var PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" run_bundle 69 look named a
  [[ -z "${output}" && "${stderr}" == *'git 2.42 or later'* ]] || return 1
  pair="$(git -C "${REPO}" rev-parse main a | paste -s -d ' ' -)"
  for answer in 1 "129 $(git -C "${REPO}" rev-parse 'main^{tree}')"; do
    ANSWER="${answer}" UNKNOWN="merge-tree * ${pair}" PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" run_bundle 69 look main a
    [[ "${output}" != *'main + a'* && "${stderr}" == *'git has no answer for a'* ]] \
      || { printf 'git answers %s:\n%s\n%s\n' "${answer}" "${output}" "${stderr}"; return 1; }
  done
}

@test "a join makes one merge commit per branch of the set, on the new branch in the new worktree" {
  mkdir "${REPO}/sub"
  add_branch d main notes.md '# Notes\nfrom d\nold' made.json '2'
  chmod +x "${REPO}/notes.md"
  put_commit .ga-bundle 'both-sides notes.md\nmade-anew made.json' notes.md '# Notes\nold'
  add_branch a main code.txt 'A\ntwo\nthree' notes.md '# Notes\nfrom a\nold' made.json '1'
  add_branch c main code.txt 'C\ntwo\nthree'
  add_branch b main code.txt 'one\ntwo\nB'
  FROM="${REPO}/sub" run_bundle 0 join --message $'- [x] Merge {branch} into {new-branch}\n\nModel: m' \
    ../../new bundle main a c b d
  has_lines "joined in ${NEW} on bundle" main a b d
  [[ "$(git -C "${NEW}" log -3 --first-parent --format=%P)" == \
    "$(git -C "${NEW}" rev-parse HEAD~1 d HEAD~2 b main a | paste -d ' ' - -)" ]] \
    && [[ "$(git -C "${NEW}" branch --show-current)" == bundle && -z "$(git -C "${NEW}" status --porcelain)" ]] \
    && [[ "$(<"${NEW}/code.txt")" == $'A\ntwo\nB' && "$(<"${NEW}/made.json")" == 1 ]] \
    && [[ "$(<"${NEW}/notes.md")" == $'# Notes\nfrom a\nfrom d\nold' && -x "${NEW}/notes.md" ]] \
    && [[ "$(git -C "${NEW}" log -1 --format=%B)" == $'- [x] Merge d into bundle\n\nModel: m' ]]
}

@test "a merge the project's hook refuses is taken back, its branch is named, and the rest is joined" {
  put_commit .ga-bundle 'both-sides notes.md'
  add_branch a main notes.md '# Notes\nfrom a\nold'
  add_branch clean main bad.txt 'x'
  add_branch settled main notes.md '# Notes\nfrom settled\nold' bad.txt 'x'
  add_branch b main notes.md '# Notes\nfrom b\nold'
  run_bundle 0 join "${NEW}" bundle main a clean settled b
  has_lines "joined in ${NEW} on bundle" main a b
  [[ "${output}" == *$'\n  clean: the merge was refused: no bad file'* ]] \
    && [[ "${output}" == *$'\n  settled: the merge was refused: Auto-merging notes.md; no bad file'* ]] \
    && [[ ! -e "${NEW}/bad.txt" && -z "$(git -C "${NEW}" status --porcelain)" ]]
}

@test "a join whose merges are all refused ends with status 1 and leaves the new branch on the target" {
  add_branch a main bad.txt 'x'
  run_bundle 1 join "${NEW}" bundle main a
  has_lines "joined in ${NEW} on bundle" main \
    && [[ "$(git -C "${NEW}" rev-parse bundle)" == "$(git -C "${REPO}" rev-parse main)" ]]
}

@test "a refused merge that leaves a changed file behind ends the join with the branch, the reason and what to do" {
  printf '#!/bin/sh\n[ ! -e new.txt ] || { echo changed >code.txt; echo no new file; exit 1; }\n' >"${REPO}/.git/hooks/pre-merge-commit"
  add_branch fits main one.txt '1'
  add_branch a main new.txt 'a'
  run_bundle 70 join "${NEW}" bundle main fits a
  [[ "${stderr}" == *'the merge of a was refused and cannot be taken back (git said: no new file'*'leave a out'* ]] \
    && [[ "${stderr}" == *"git status"*"take away the worktree ${NEW} (git worktree remove)"*'the branch bundle' ]] \
    || { echo "${stderr}"; return 1; }
  # what the message says to do makes room for the next call
  git -C "${NEW}" restore code.txt
  git -C "${REPO}" worktree remove "${NEW}"
  git -C "${REPO}" branch -q -D bundle
  run_bundle 0 join "${NEW}" bundle main fits
}

@test "a join called from a git hook leaves the hook's own worktree and index as they are" {
  local name CALLER=()
  for name in $(git rev-parse --local-env-vars); do CALLER+=("${name}=${BATS_TEST_TMPDIR}/elsewhere"); done
  CALLER+=(GIT_DIR="${REPO}/.git" GIT_WORK_TREE="${REPO}" GIT_INDEX_FILE="${REPO}/.git/index")
  # settings for one run hold in the join as well
  CALLER+=(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=runner)
  CALLER+=(GIT_CONFIG_PARAMETERS="'user.email=runner@example.invalid'")
  add_branch a main new.txt 'a'
  run_bundle 0 join "${NEW}" bundle main a
  [[ "$(git -C "${NEW}" log -1 --format='%s, %an %ae')" == 'Merge a into bundle, runner runner@example.invalid' ]] \
    && [[ -e "${NEW}/new.txt" ]]
}

@test "a join takes the branches that only a refused one kept out" {
  add_branch base main one.txt '1'
  add_branch top base bad.txt 'x' code.txt 'T\ntwo\nthree'
  add_branch c main code.txt 'C\ntwo\nthree'
  add_branch d c two.txt '2'
  run_bundle 0 join "${NEW}" bundle main top base d c
  has_lines 'proposed set' main top
  has_lines "joined in ${NEW} on bundle" main base d
  [[ "${output}" == *$'\n  c: d holds all of it\n'* ]] \
    && [[ "$(git -C "${NEW}" log -2 --first-parent --format=%s)" == $'Merge d into bundle\nMerge base into bundle' ]]
}

@test "a join makes nothing without an answer, a free place or a branch that fits" {
  local name
  add_branch a main new.txt 'a'
  add_branch late main code.txt 'LATE'
  put_commit code.txt 'EARLY'
  run_bundle 69 join "${NEW}" bundle main a missing
  run_bundle 69 join "${REPO}/code.txt/new" bundle main a
  run_bundle 77 join "${OTHER}" bundle main a
  git -C "${REPO}" branch part/one main
  # git keeps no branch part beside part/one, and no other/one beside other
  for name in other part other/one; do run_bundle 77 join "${NEW}" "${name}" main a; done
  for name in HEAD '@{-1}'; do run_bundle 64 join "${NEW}" "${name}" main a; done
  run_bundle 64 join "${NEW}" bundle main
  run_bundle 1 join "${NEW}" bundle main late
  [[ ! -e "${NEW}" && -z "$(git -C "${REPO}" branch --list bundle)" ]]
}

@test "a worktree git made although the project's hook ended with an error is named, with what to do" {
  local hook
  add_branch a main new.txt 'a'
  # the second one fails only once the branch is made
  for hook in 'exit 3' '[ "$1" != "$2" ]'; do
    printf '#!/bin/sh\n%s\n' "${hook}" >"${REPO}/.git/hooks/post-checkout"
    chmod +x "${REPO}/.git/hooks/post-checkout"
    run_bundle 70 join "${NEW}" bundle main a
    [[ -e "${NEW}/code.txt" && "${stderr}" == *"take away the worktree ${NEW}"* ]] \
      || { printf 'hook %s:\n%s\n' "${hook}" "${stderr}"; return 1; }
    git -C "${REPO}" worktree remove "${NEW}"
  done
}
