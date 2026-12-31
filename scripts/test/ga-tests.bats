#!/usr/bin/env bats
# ga-tests.bats — which tests ga-tests.sh names for a change, and what it says where it has no test to name. Scratch
# repositories only; every runner on the path is a stand-in that leaves a mark when it is called.
# shellcheck disable=SC2016,SC2154,SC2312  # fixture lines are literal; bats sets output, stderr and status; the compared text shows a failed command

bats_require_minimum_version 1.5.0

setup() {
  REPO="${BATS_TEST_TMPDIR}/repo" CALLED="${BATS_TEST_TMPDIR}/called" BIN="${BATS_TEST_TMPDIR}/bin"
  local runner
  mkdir -p "${BIN}"
  for runner in bats python3 pytest npx; do
    printf '#!/bin/sh\n: >"%s"\n' "${CALLED}" >"${BIN}/${runner}"
    chmod +x "${BIN}/${runner}"
  done
  git init -q -b main "${REPO}"
  git -C "${REPO}" config user.name t
  git -C "${REPO}" config user.email t@example.invalid
  put README.md 'notes'
  save
}

# put FILE TEXT — writes one file of the repository.
put() {
  mkdir -p "$(dirname -- "${REPO}/$1")"
  printf '%b\n' "$2" >"${REPO}/$1"
}

save() { git -C "${REPO}" add -A && git -C "${REPO}" commit -q -m change; }

get_state() {
  git --no-optional-locks -c core.fsmonitor=false -C "${REPO}" status --porcelain && cksum <"${REPO}/.git/index"
}

# run_tests STATUS ARGUMENT... — asks for the tests; fails on another status, a changed repository or a called runner.
run_tests() {
  local before after
  before="$(get_state)"
  run --separate-stderr env "PATH=${BIN}:${PATH}" bash -c 'cd -- "$1" && bash "${@:2}"' _ "${FROM:-${REPO}}" \
    "${BATS_TEST_DIRNAME}/../ga-tests.sh" "${@:2}"
  after="$(get_state)"
  [[ "${status}" -eq "$1" && "${after}" == "${before}" && ! -e "${CALLED}" ]] || {
    printf '%s\n' "status ${status}, wanted $1" "${output}" "${stderr}"
    return 1
  }
}

# run_refused STATUS TEXT ARGUMENT... — asks for the tests; fails unless the only answer is an error that holds the text.
run_refused() {
  run_tests "$1" "${@:3}" || return 1
  [[ -z "${output}" && "${stderr}" == *"$2"* ]] || {
    printf 'wanted "%s":\n%s\n%s\n' "$2" "${output}" "${stderr}"
    return 1
  }
}

# has_lines TITLE [LINE]... — the indented lines below the title are exactly these; none: the title is absent.
has_lines() {
  local found
  found="$(awk -v title="$1" 'on && !/^ / { exit } on { print substr($0, 3) } index($0, title) == 1 { on = 1 }' \
    <<<"${output}")"
  [[ "${found}" == "$(printf '%s\n' "${@:2}")" ]] || {
    printf 'below "%s":\n%s\n' "$1" "${found}"
    return 1
  }
}

@test "a changed file brings the tests that belong to it, whichever way they reach it" {
  put lib/paths.sh 'x=1'
  put other/paths.sh 'x=2'
  put bin/deploy '#!/bin/sh\n. lib/paths.sh'
  put tool.sh 'echo'
  put steps/one.sh 'echo'
  put steps/two.sh 'bash steps/one.sh'
  put steps/three.sh 'bash steps/two.sh'
  put pkg/__init__.py ''
  put pkg/core.py 'x = 1'
  put pkg/mid.py 'from .core import (\n    x,\n)'
  put pkg/base.py 'x = 1'
  put pkg/sub/test_up.py 'from ..base import x'
  put lib/inline_mod.py 'x = 1'
  put lib/plug.py 'x = 1'
  put test/test_plugged.py 'import_module("lib.plug")'
  put test/tool.bats '@test "a" { true; }'
  put test/names.bats 'run bash "${ROOT}/tool.sh"'
  put test/speaks.bats 'run bats test/names.bats'
  put test/deploy-run.bats 'run "${ROOT}/bin/deploy"'
  put test/chain.bats 'run bash steps/three.sh'
  put test/inline.bats "python3 -c 'import sys;import inline_mod'"
  put test/helper.bash 'y=1'
  put test/loads.bats 'load helper'
  put test/comment.bats '# tool.sh, bin/deploy and helper.bash are only spoken of'
  put test/test_near.py 'import pkg.core'
  put test/test_far.py 'from pkg import (\n    mid,\n)'
  put place/setup_suite.bash 'z=1'
  put place/conftest.py 'z = 1'
  put place/a.bats 'true'
  put place/deep/test_b.py 'z = 1'
  save
  local row name file wanted
  local -a rows=(
    'same name, then named, not what names that test|tool.sh|test/tool.bats test/names.bats'
    'through the script that loads it|lib/paths.sh|test/deploy-run.bats'
    'a namesake that nothing loads|other/paths.sh|'
    'two scripts in between|steps/one.sh|'
    'a script without an ending|bin/deploy|test/deploy-run.bats'
    'imported directly, then through a module|pkg/core.py|test/test_near.py test/test_far.py'
    'imported from the package above|pkg/base.py|pkg/sub/test_up.py'
    'the package of an imported module|pkg/__init__.py|pkg/sub/test_up.py test/test_far.py test/test_near.py'
    'imported behind -c|lib/inline_mod.py|test/inline.bats'
    'imported by a call|lib/plug.py|test/test_plugged.py'
    'a changed test, then what names it|test/names.bats|test/names.bats test/speaks.bats'
    'a changed helper|test/helper.bash|test/loads.bats'
    'the setup of a folder|place/setup_suite.bash|place/a.bats'
    'the setup of the folders below|place/conftest.py|place/deep/test_b.py'
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name file wanted <<<"${row}"
    printf '# more\n' >>"${REPO}/${file}"
    # shellcheck disable=SC2086  # one word per path
    run_tests 0 && has_lines 'Run th' ${wanted} || {
      echo "${name}"
      return 1
    }
    git -C "${REPO}" checkout -q -- "${file}"
  done
}

# put_odd_tests — commits files that belong to tool.sh and that git takes for binary, by a rule or a zero byte, or that an
# ignore rule names.
put_odd_tests() {
  put .gitattributes 'marked.bats binary'
  put tool.sh 'echo'
  put bin/odd '#!/bin/sh\n. tool.sh\n\0'
  put test/through.bats 'run bin/odd'
  put test/hidden.bats 'run bash tool.sh'
  put test/marked.bats 'run bash tool.sh'
  put test/zero.bats 'run bash \0tool.sh'
  save
  put .gitignore 'bin\nhidden.bats'
  save
}

@test "a file that git takes for binary or ignores is read like any other" {
  local -a wanted=(test/hidden.bats test/marked.bats test/zero.bats test/through.bats)
  put_odd_tests
  put tool.sh 'echo changed'
  run_tests 0
  has_lines 'Run these 4 test files:' "${wanted[@]}"
  save
  run_tests 0 HEAD~1 HEAD
  has_lines 'Run these 4 test files:' "${wanted[@]}"
}

@test "a changed test stays in the answer, whether or not it has lines to read" {
  local name
  local -a wanted=(test/emptied.bats test/hidden.bats test/link.bats test/marked.bats test/zero.bats)
  put_odd_tests
  put test/emptied.bats 'true'
  ln -s ../README.md "${REPO}/test/link.bats"
  save
  for name in hidden marked zero; do printf '# more\n' >>"${REPO}/test/${name}.bats"; done
  : >"${REPO}/test/emptied.bats"
  ln -sf ../tool.sh "${REPO}/test/link.bats"
  run_tests 0
  has_lines 'Run these 5 test files:' "${wanted[@]}"
  save
  run_tests 0 HEAD~1 HEAD
  has_lines 'Run these 5 test files:' "${wanted[@]}"
}

@test "a deleted and a renamed file bring the tests of the old name, and only a test still there is named" {
  put gone.sh 'echo'
  put lone.sh 'echo'
  put old.sh 'echo'
  put bin/old '#!/bin/sh'
  put test/dropped.bats 'true'
  put test/gone.bats 'true'
  put test/kept.bats 'true'
  put test/plain.bats 'run "${ROOT}/bin/old"'
  put test/user.bats 'run bash old.sh'
  save
  git -C "${REPO}" rm -q gone.sh lone.sh bin/old test/dropped.bats
  git -C "${REPO}" rm -q --cached test/kept.bats
  git -C "${REPO}" mv old.sh new.sh
  run_tests 0
  has_lines 'Run these 4 test files:' test/gone.bats test/kept.bats test/plain.bats test/user.bats
  has_lines 'Changed, and no test covers it:' lone.sh new.sh
}

@test "over the limit the tests of the same name stay and the farthest are left out by name" {
  local n left='Left out, over the limit of 20 files; do not run them and give their number in one `concerns` item;'
  left+=' where the change is to a safety control, run them too:'
  put lib.sh 'echo'
  put test/z/lib.bats 'true'
  for n in {10..32}; do put "test/t${n}.bats" 'run bash lib.sh'; done
  save
  put lib.sh 'echo changed'
  run_tests 0
  has_lines 'Run these 20 test files:' test/z/lib.bats test/t{10..28}.bats
  has_lines "${left}" test/t{29..32}.bats
  for n in {10..32}; do put "test/t${n}.bats" 'run bash lib.sh changed'; done
  run_tests 0
  has_lines 'Run these 24 test files:' test/t{10..32}.bats test/z/lib.bats
  has_lines 'Left out'
}

@test "more tests of a kind than the limit come as calls of at most that many files" {
  local n
  for n in {10..50}; do put "t${n}.bats" 'true'; done
  put test_a.py 'x = 1'
  run_tests 0
  has_lines 'Run these 42 test files:' t{10..50}.bats test_a.py
  has_lines 'The calls, from the top of the repository, each as a command of its own:' \
    "bats$(printf ' %s' t{10..29}.bats)" "bats$(printf ' %s' t{30..49}.bats)" 'bats t50.bats' 'python3 -m pytest test_a.py'
}

@test "a change without a test ends as an answer, and a kind of file that is not read is never called uncovered" {
  local none='No test found by name or by reference. Look for one yourself; if there is none, say so in one `concerns` item.'
  put app.ts 'x'
  run_tests 0
  ! grep -qxF -- "${none}" <<<"${output}" || return 1
  has_lines 'Changed, and no test covers it:'
  has_lines 'Changed, and not judged' app.ts
  put lonely.sh 'echo'
  run_tests 0
  grep -qxF -- "${none}" <<<"${output}"
  has_lines 'Changed, and no test covers it:' lonely.sh
  has_lines 'Changed, and not judged' app.ts
}

@test "with a base the branch is read to its uncommitted end, with a head only its commits" {
  git -C "${REPO}" switch -q -c work
  put a.sh 'echo'
  put test/a.bats 'true'
  save
  git -C "${REPO}" switch -q main
  put later.bats 'true'
  save
  git -C "${REPO}" switch -q work
  put b.bats 'true'
  FROM="${REPO}/test" run_tests 0 main
  has_lines 'Run these 2 test files:' b.bats test/a.bats
  has_lines 'Changed'
  has_lines 'The call, from the top of the repository:' 'bats b.bats test/a.bats'
  run_tests 0 main work
  has_lines 'Run this test file:' test/a.bats
}

@test "a change that cannot be read ends with an error that says so" {
  # a new time stamp alone is no change
  touch -t 202001010000 "${REPO}/README.md"
  run_refused 69 'there is no change to read'
  run_refused 69 "cannot read the commit 'nowhere'" nowhere
  run_refused 69 "cannot read the commit ''" ''
  mkdir -p "${BATS_TEST_TMPDIR}/bare"
  FROM="${BATS_TEST_TMPDIR}/bare" run_refused 69 'no repository here'
}

@test "a call with an unknown option or a third commit is refused" {
  put lonely.sh 'echo'
  run_refused 64 'unknown option' --all
  run_refused 64 'a base and a head at most' main main main
}

# put_git FIRST LAST — git on the path from here on: a search runs FIRST, then the real git, then LAST.
put_git() {
  printf '#!/bin/sh\ncase " $* " in *" grep "*) ;; *) exec "%s" "$@" ;; esac\n%s\n"%s" "$@"\ncode=$?\n%s\nexit "${code}"\n' \
    "${REAL_GIT}" "$1" "${REAL_GIT}" "$2" >"${BIN}/git"
  chmod +x "${BIN}/git"
}

@test "a file that git reports and passes over ends the answer, whether or not git finds others" {
  local report='echo "error: x.sh: Permission denied" >&2'
  REAL_GIT="$(command -v git)"
  put app.ts 'x'
  put_git "${report}" :
  run_refused 69 'x.sh: Permission denied'
  # every search finds a file: the report stands behind its lines
  put start '#!/bin/sh'
  save
  put lonely.sh 'echo'
  put_git : "${report}"
  run_refused 69 'x.sh: Permission denied'
}

@test "a search that ends early and says nothing ends the answer, whichever search it is" {
  local searches="${BATS_TEST_TMPDIR}/searches" count nth
  REAL_GIT="$(command -v git)"
  put lonely.sh 'echo'
  put_git "echo >>'${searches}'" :
  run_tests 0
  count="$(wc -l <"${searches}")"
  [[ "${count}" -gt 1 ]] || return 1
  for ((nth = 1; nth <= count; nth++)); do
    : >"${searches}"
    put_git "echo >>'${searches}'; [ \$(wc -l <'${searches}') -ne ${nth} ] || exit 3" :
    run_refused 69 'cannot be read' || {
      echo "search ${nth} of ${count}"
      return 1
    }
  done
}

@test "what git says as it gives up a search reaches the reader" {
  REAL_GIT="$(command -v git)"
  put lonely.sh 'echo'
  put_git 'echo "fatal: out of memory" >&2; exit 128' :
  run_refused 69 'fatal: out of memory'
}

@test "a program that the repository names as its file system monitor is not started" {
  local started="${BATS_TEST_TMPDIR}/started"
  printf '#!/bin/sh\n: >"%s"\n' "${started}" >"${BIN}/monitor"
  chmod +x "${BIN}/monitor"
  git -C "${REPO}" config core.fsmonitor "${BIN}/monitor"
  put lonely.sh 'echo'
  run_tests 0
  [[ ! -e "${started}" ]]
}

@test "a pattern setting of the repository hides no script without an ending" {
  put bin/old '#!/bin/sh'
  put test/plain.bats 'run "${ROOT}/bin/old"'
  save
  git -C "${REPO}" rm -q bin/old
  git -C "${REPO}" config grep.patternType fixed
  run_tests 0
  has_lines 'Run this test file:' test/plain.bats
}

@test "the printed call holds each path as one word of the shell" {
  local name
  # the last one reads like git's own line for a deleted file
  local -a names=('-dash.bats' "it's \$(here).bats" $'line\nbreak.bats' $'it\'s\ttabbed.bats' ' delete mode 100644 a.bats')
  for name in "${names[@]}"; do put "${name}" 'true'; done
  run_tests 0
  # the stand-in's place: a function that prints the words the shell hands to it
  bats() { printf '<%s>\n' "$@"; }
  run eval "$(awk '/^  bats / { print; exit }' <<<"${output}")"
  [[ "$(sort <<<"${output}")" == "$(printf '<%s>\n' "./${names[0]}" "${names[@]:1}" | sort)" ]]
}
