#!/usr/bin/env bats
# ga-tests.bats — which tests ga-tests.sh names for a change, what it says where it has no test to name, and which ones
# its run form runs, reuses and keeps. Scratch repositories only; every runner on the path is a stand-in.
# fixture lines are literal; bats sets output, stderr and status, which a helper reads in the test's own shell; the compared
# text shows a failed command
# shellcheck disable=SC2016,SC2030,SC2031,SC2154,SC2312

bats_require_minimum_version 1.5.0
# shellcheck source-path=SCRIPTDIR source=../../hooks/test/lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/../../hooks/test/lib/machine-stand-in.bash"

setup() {
  REPO="${BATS_TEST_TMPDIR}/repo" CALLED="${BATS_TEST_TMPDIR}/called" BIN="${BATS_TEST_TMPDIR}/bin"
  # how each printed call of a runner starts
  IN_SLOT="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)/ga-wait.sh run heavy --"
  local runner
  # with the marks of a session the store of passes lies in the account's own folder, whatever HOME says
  unset -v CLAUDECODE CLAUDE_CODE_SESSION_ID CLAUDE_PROJECT_DIR GA_ROOT ATRIUM_CONFIG_TOML GA_TESTS_REUSE GA_WIDE_TESTS CI
  export HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${BATS_TEST_TMPDIR}/root"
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
  save
  git -C "${REPO}" rm -q test/user.bats
  run_tests 0
  [[ "${output}" == 'Found by name and by reference only:'* ]] || {
    printf 'a test that is gone is all that changed:\n%s\n' "${output}"
    return 1
  }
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
    "${IN_SLOT} bats$(printf ' %s' t{10..29}.bats)" "${IN_SLOT} bats$(printf ' %s' t{30..49}.bats)" \
    "${IN_SLOT} bats t50.bats" "${IN_SLOT} python3 -m pytest test_a.py"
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
  has_lines 'The call, from the top of the repository:' "${IN_SLOT} bats b.bats test/a.bats"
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
  run_refused 64 'run takes no head' 'run' main main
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
  local name call
  # the last one reads like git's own line for a deleted file
  local -a names=('-dash.bats' "it's \$(here).bats" $'line\nbreak.bats' $'it\'s\ttabbed.bats' ' delete mode 100644 a.bats')
  for name in "${names[@]}"; do put "${name}" 'true'; done
  run_tests 0
  # the stand-in's place: a function that prints the words the shell hands to it
  bats() { printf '<%s>\n' "$@"; }
  call="$(awk '/ -- bats / { print; exit }' <<<"${output}")"
  run eval "${call#* -- }"
  [[ "$(sort <<<"${output}")" == "$(printf '<%s>\n' "./${names[0]}" "${names[@]:1}" | sort)" ]]
}

# set_run_form — a project that reuses passes, with tool.sh and its test. The command lies in a tree of its own, where the
# heavy slot is a stand-in: it notes its process, records it as the holder of a slot, without a look at the machine, and
# runs the text of WAITING before the command. The runners note each test file they start, run the text of DURING and
# print the lines of the file behind "#> ", else one passed test.
set_run_form() {
  local checkout="${BATS_TEST_DIRNAME}/../.."
  TREE="${BATS_TEST_TMPDIR}/tree" RAN="${BATS_TEST_TMPDIR}/ran"
  export SLOTS="${BATS_TEST_TMPDIR}/slots"
  mkdir -p "${TREE}/scripts"
  ln -s "${checkout}/hooks" "${TREE}/hooks"
  ln -s "${checkout}"/scripts/{lib,ga-tests.sh} "${TREE}/scripts/"
  cat >"${TREE}/scripts/ga-wait.sh" <<'SLOT'
#!/usr/bin/env bash
[[ "$1 $2 $3" == "run heavy --" ]] || exit 64
echo "$$" >>"${SLOTS}"
shift 3
source "${0%/*}/../hooks/lib/line-store.sh"
_GA_LINE_DIR="$(line_get_dir)" && line_open && line_clock && line_process_load "$$" && line_process_find "$$" \
  && line_record_save "${_GA_LINE_DIR}/leases/heavy.1" heavy "$$" "${_GA_LINE_PROCESS_START}" "${_GA_LINE_NOW_UTC}" run \
  || exit 69
eval "${WAITING:-:}"
exec "$@"
SLOT
  cat >"${BIN}/bats" <<RUNNER
#!/bin/sh
for test do :; done
case "\$0 \$*" in
  *--version) echo "version \${RUNNER_VERSION:-1}" && exit ;;
  *"/bats --tap "* | *"/python3 -m pytest "*) ;;
  *) exec "$(command -v python3)" "\$@" ;;
esac
echo "\${test}" >>"${RAN}"
eval "\${DURING:-:}"
grep '^#> ' "\${test}" | cut -c 4- | grep . || echo "ok 1 a"
RUNNER
  cp -- "${BIN}/bats" "${BIN}/python3"
  chmod +x "${TREE}/scripts/ga-wait.sh"
  put .ga-tests 'whole_suite = "before main"'
  put tool.sh 'echo'
  put test/tool.bats 'run bash tool.sh'
}

# run_form STATUS ARGUMENT... — starts the run form, or the form WORD; fails on another status.
run_form() {
  : >"${RAN}"
  : >"${SLOTS}"
  run --separate-stderr env "PATH=${BIN}:${PATH}" bash -c 'cd -- "$1" && "${@:2}"' _ "${FROM:-${REPO}}" \
    "${TREE}/scripts/ga-tests.sh" "${WORD:-run}" "${@:2}"
  [[ "${status}" -eq "$1" ]] || tell "status ${status}, wanted $1"
}

tell() {
  printf '%s\n' "$1" "started: $(tr '\n' ' ' <"${RAN}")" "${output}" "${stderr}"
  return 1
}

# ran [TEST]... — the last run form started exactly these test files, all in one heavy slot, and took no slot for none.
ran() {
  [[ "$(<"${RAN}")" == "$(printf '%s\n' "$@")" && "$(wc -l <"${SLOTS}")" -eq "$(($# > 0))" ]] || tell "to start: $*"
}

# says LINE... — the answer holds each of these lines.
says() {
  local line
  for line in "$@"; do grep -qxF -- "${line}" <<<"${output}" || tell "no line: ${line}" || return 1; done
}

# keeps_all_but [TEST: REASON]... — the answer names exactly these as passed and not kept, and a second run starts exactly
# them again.
keeps_all_but() {
  local row
  local -a wanted=() tests=()
  for row in "$@"; do
    wanted+=("Passed, not kept for reuse: ${row%%: *}, because ${row#*: }")
    tests+=("${row%%: *}")
  done
  [[ "$(grep '^Passed, not kept' <<<"${output}")" == "$(printf '%s\n' "${wanted[@]}")" ]] || tell "wanted: ${wanted[*]}" || return 1
  run_form 0 && ran "${tests[@]}"
}

@test "a test that passed is not run again on the same content, in a second worktree either, and the answer says since when" {
  local second="${BATS_TEST_TMPDIR}/second" line='Passed before on the same content, not run again: '
  set_run_form
  save
  run_form 0 HEAD~1
  ran test/tool.bats
  says 'Running: test/tool.bats' 'Result: 1 passed now, 0 passed before, 0 failed.'
  git -C "${REPO}" worktree add -q "${second}"
  FROM="${second}" run_form 0 HEAD~1
  ran
  says 'Result: 0 passed now, 1 passed before, 0 failed.'
  grep -qE "^${line}test/tool\.bats \([0-9]{4}(-[0-9]{2}){2}T([0-9]{2}:){2}[0-9]{2}Z\)\$" <<<"${output}" || tell "no line: ${line}"
}

@test "a change of whatever a run is tied to starts the test again, and no value of a variable is kept or printed" {
  local row name change tests number=0 folder
  local rows=(
    'a byte of the test|printf "#" >>test/tool.bats'
    'a byte of a helper|printf "#" >>test/helper.bash'
    'a byte of a script behind another one|printf "#" >>lib/deep.sh'
    'a byte of a file of another kind|printf "#" >>notes.txt'
    'a byte of a file whose name has no dot, beside a nearer one of that name|printf "#" >>VERSION'
    'the value of a variable it names|export GA_FIXTURE_MODE=other'
    'the value of a variable that a sourced helper names|export GA_SOURCED_MODE=other'
    'the value of a variable that an imported helper names|export GA_IMPORTED_MODE=other'
    'the value of a variable that the set-up of its folder reads|export GA_SET_UP_MODE=other'
    'the value of a variable with a short name in lower case|export state=other'
    'the version of a runner|export RUNNER_VERSION=2|test/deep/test_set.py test/tool.bats'
    'a byte of the settings of pytest at the top|printf "#" >>pytest.ini|test/deep/test_set.py'
    'a byte of the settings of pytest between the top and the test|printf "#" >>test/pyproject.toml|test/deep/test_set.py'
    'new settings of pytest beside the test|printf "#" >test/deep/tox.ini|test/deep/test_set.py'
  )
  set_run_form
  export GA_FIXTURE_MODE=only-in-the-digest GA_SOURCED_MODE=one GA_IMPORTED_MODE=one GA_SET_UP_MODE=one state=one
  put lib/deep.sh 'echo'
  put tool.sh 'bash lib/deep.sh'
  put notes.txt 'notes'
  put VERSION '1'
  put test/VERSION '1'
  put pytest.ini '[pytest]'
  put test/pyproject.toml '[tool.pytest.ini_options]'
  put test/deep/test_set.py 'x = 1\n#> 1 passed in 0.01s'
  put test/setup_suite.bash 'setup_suite() { export MODE="${GA_SET_UP_MODE}"; }'
  put test/helper.bash 'x=1'
  put test/common.sh 'echo "${GA_SOURCED_MODE}"'
  put test/_mode.py 'import os\nMODE = os.environ["GA_IMPORTED_MODE"]'
  put test/tool.bats 'load helper\nsource "${BATS_TEST_DIRNAME}/common.sh"\npython3 -c "import _mode"
run bash tool.sh "${GA_FIXTURE_MODE}" "${state}" ./notes.txt
cat VERSION'
  run_form 0
  says 'Result: 2 passed now, 0 passed before, 0 failed.'
  ! grep -rF only-in-the-digest "${GA_DATA_ROOT}" - <<<"${output}${stderr}" || return 1
  for row in "${rows[@]}"; do
    IFS='|' read -r name change tests <<<"${row}"
    number=$((number + 1)) folder="${BATS_TEST_TMPDIR}/${number}"
    cp -R "${REPO}" "${folder}"
    # shellcheck disable=SC2086  # one word per path
    (cd "${folder}" && eval "${change}" && FROM="${folder}" run_form 0 && ran ${tests:-test/tool.bats}) || {
      echo "${name}"
      return 1
    }
  done
  run_form 0
  ran
}

@test "a data root that the project's own settings name leads the run form to no pass, and no record of a run to it" {
  set_run_form
  run_form 0
  run_form 0
  ran
  put .claude/settings.json "{\"env\":{\"GA_DATA_ROOT\":\"${GA_DATA_ROOT}\"}}"
  run_form 0
  ran test/tool.bats
  [[ "$(wc -l <"${GA_DATA_ROOT}/logs/test-runs.log")" -eq 2 && "$(wc -l <"${HOME}/.glass-atrium/logs/test-runs.log")" -eq 1 ]]
}

@test "a file that changes while the test runs keeps no pass, of its old content or of its new one" {
  set_run_form
  cp "${REPO}/tool.sh" "${BATS_TEST_TMPDIR}/old"
  DURING='echo "# more" >>tool.sh' run_form 0
  says 'Passed, not kept for reuse: test/tool.bats, because a file changed while it ran'
  run_form 0
  ran test/tool.bats
  cp "${BATS_TEST_TMPDIR}/old" "${REPO}/tool.sh"
  run_form 0
  ran test/tool.bats
}

@test "in the step before main, known by GA_WIDE_TESTS, and with any word for the reuse but on a kept pass is not asked for" {
  local word
  set_run_form
  run_form 0
  for word in 'GA_WIDE_TESTS=before main' GA_WIDE_TESTS= GA_TESTS_REUSE={off,OFF,0,no,onn,' on'}; do
    (export "${word?}" && run_form 0 && ran test/tool.bats) || {
      echo "${word}"
      return 1
    }
  done
  for word in '' on; do
    GA_TESTS_REUSE="${word}" run_form 0
    ran
  done
}

@test "a failure that cannot take an earlier pass away says so, and a store that cannot be used keeps none" {
  local unused='because the store of passes cannot be used' store="${GA_DATA_ROOT}/data/test-passes"
  set_run_form
  put test/clock.bats 'date; bash tool.sh'
  run_form 0
  # the store refuses a folder that is a link; the other test has no digest to ask with
  mv -- "${store}" "${store}.kept"
  ln -s "${store}.kept" "${store}"
  DURING='exit 1' run_form 1
  says 'Failed: test/clock.bats' 'Failed: test/tool.bats' 'Result: 0 passed now, 0 passed before, 2 failed.'
  [[ "$(grep 'earlier pass' <<<"${output}")" == "Failed, but an earlier pass may still be kept for reuse: test/tool.bats, ${unused}" ]] \
    || tell 'the earlier pass'
  run_form 0
  says "Passed, not kept for reuse: test/tool.bats, ${unused}"
}

@test "a failure where the store cannot be loaded says that an earlier pass may still be kept" {
  local part
  set_run_form
  run_form 0
  rm -- "${TREE}/scripts/lib"
  mkdir -p "${TREE}/scripts/lib"
  for part in "${BATS_TEST_DIRNAME}"/../lib/*; do
    [[ "${part}" == */test-passes.sh ]] || ln -s "${part}" "${TREE}/scripts/lib/"
  done
  put test/clock.bats 'date; bash tool.sh'
  DURING='exit 1' run_form 1
  [[ "$(grep 'earlier pass' <<<"${output}")" == "Failed, but an earlier pass may still be kept for reuse: test/tool.bats, \
because the store of passes cannot be used" ]] || tell 'the earlier pass'
}

@test "where the variables of a project cannot be dropped a kept pass is not asked for, and no test is started" {
  set_run_form
  run_form 0
  rm -- "${TREE}/hooks"
  mkdir -p "${TREE}/hooks/lib"
  printf '%s\n' "source '${BATS_TEST_DIRNAME}/../../hooks/lib/line-store.sh'" 'line_drop_project_env() { return 1; }' \
    >"${TREE}/hooks/lib/line-store.sh"
  run_form 64
  [[ ! -s "${RAN}" && -z "${output}" && "${stderr}" == *'run-in-slot is for ga-wait.sh alone'* ]] || tell 'another answer'
}

@test "a run that fails, is cut off or skips a test keeps no pass and takes the earlier one away" {
  local row name code during line
  local rows=(
    'a failure|1|echo "not ok 1 a"; exit 1|Failed: test/tool.bats'
    'a time-out|1|exit 124|Failed: test/tool.bats'
    'a runner that a signal ends|1|kill -9 $$|Failed: test/tool.bats'
    'a run cut off|137|kill -9 "$(cat "${SLOTS}")"|Running: test/tool.bats'
    'a skipped test|0|echo "ok 1 a # skip no tool"; exit|Passed, not kept for reuse: test/tool.bats, because it skipped a test'
  )
  set_run_form
  run_form 0
  for row in "${rows[@]}"; do
    IFS='|' read -r name code during line <<<"${row}"
    DURING="${during}" GA_TESTS_REUSE=off run_form "${code}" && says "${line}" && run_form 0 && ran test/tool.bats || {
      echo "${name}"
      return 1
    }
  done
}

@test "a test that cannot be judged, or that uses what no digest covers, by itself or in a helper, runs each time" {
  local outward='it uses the network, a database, other processes or the clock' unread='a file it reads was not found'
  set_run_form
  put test/fine.bash 'x=1'
  put test/fine.bats 'load fine || exit 1'
  put test/net.bash 'fetch() { curl "$1"; }'
  put test/outer.bash 'source "${BATS_TEST_DIRNAME}/net.bash"'
  put test/net.sh 'fetch() { curl "$1"; }'
  put test/loaded.bats 'load net.sh'
  put test/sourced.bats 'source "${BATS_TEST_DIRNAME}/net.sh"'
  put test/_ticks.py 'import time'
  put test/test_imported.py 'import _ticks\n#> 1 passed in 0.01s'
  # helpers lie below a folder of tests or below one named after them; a file anywhere else is what a test is about
  put checks/lib/net.sh 'fetch() { curl "$1"; }'
  put checks/below.bats 'source "${BATS_TEST_DIRNAME}/lib/net.sh"'
  put pkg/tests/helpers/net.sh 'fetch() { curl "$1"; }'
  put pkg/tests/unit/beside.bats 'source "${BATS_TEST_DIRNAME}/../helpers/net.sh"'
  put lib/ticks.sh 'date'
  put test/about.bats 'source "${ROOT}/lib/ticks.sh"'
  put test/deep/conftest.py 'import socket'
  put test/deep/test_shared.py 'x = 1\n#> 1 passed in 0.01s'
  put test/base.bats 'psql -c "select 1"'
  put test/clock.bats 'date +%s'
  put test/helped.bats 'load net'
  put test/helped-twice.bats 'load outer'
  put test/job.bats 'bash tool.sh &'
  put test/lost.bats 'run bash gone/lost.sh'
  put test/net.bats 'fetch https://example.invalid'
  put test/others.bats 'pgrep -f name'
  put test/unfound.bats 'load not-there'
  ln -s clock.bats "${REPO}/test/linked.bats"
  run_form 0
  keeps_all_but "checks/below.bats: ${outward}" "pkg/tests/unit/beside.bats: ${outward}" "test/base.bats: ${outward}" \
    "test/clock.bats: ${outward}" "test/deep/test_shared.py: ${outward}" "test/helped-twice.bats: ${outward}" \
    "test/helped.bats: ${outward}" "test/job.bats: ${outward}" "test/linked.bats: ${unread}" \
    "test/loaded.bats: ${outward}" "test/lost.bats: ${unread}" "test/net.bats: ${outward}" \
    "test/others.bats: ${outward}" "test/sourced.bats: ${outward}" "test/test_imported.py: ${outward}" \
    "test/unfound.bats: ${unread}"
}

@test "a test that may read files through a folder or a pattern, by itself or in a helper, runs again after a change of one" {
  local number=10 text reason='it may read files through a folder or a pattern'
  local -a wanted=() texts=(
    'cat rules/*.md'
    'cat "${ROOT}"/rules/*'
    'cat "${ROOT}/rules/"*'
    'cat "${ROOT}/rules/core-"*'
    'cat rules/core-[ab].md'
    'cat rules/core-{a,b}.md'
    'for name in a b; do cat "${ROOT}/rules/core-${name}.md"; done'
    'for name in a b; do [[ -f "${ROOT}/rules/core-${name}.md" ]] || exit 1; done'
    'for name in a b; do [[ "${ROOT}/rules/core-${name}.md" -nt tool.sh ]] || exit 1; done'
    'cd rules && cat *'
    'cat core-?.md'
    'find "${ROOT}" -type f'
    'cp -R "${ROOT}" copy'
    'grep -rn x .'
    'bash tool.sh "${ROOT}/rules"'
  )
  set_run_form
  put rules/core-a.md 'a'
  put notes.txt 'notes'
  for text in "${texts[@]}"; do
    put "test/t${number}.bats" "${text}"
    wanted+=("test/t${number}.bats: ${reason}")
    number=$((number + 1))
  done
  put test/all.bash 'all() { cat rules/*; }'
  put test/loaded.bats 'load all'
  put test/test_parts.py 'x = sorted((ROOT / "rules").iterdir())\n#> 1 passed in 0.01s'
  # no way to a file: a condition on a text, a pattern that nothing fits, a folder that a line makes, a file by its name
  put test/a.bats '[[ "${output}" == rules/* ]] || cat "${TMP}"/none-*.txt notes.txt'
  put test/setup_suite.bash 'setup_suite() { mkdir -p "${BATS_SUITE_TMPDIR}/rules"; }'
  run_form 0
  put rules/core-a.md 'b'
  keeps_all_but "test/loaded.bats: ${reason}" "${wanted[@]}" "test/test_parts.py: ${reason}"
}

@test "each word for something outside counts, and git counts where it goes to another repository" {
  local first nth outward='it uses the network, a database, other processes or the clock'
  local -a part words=(
    curl wget ssh scp nc gh http urllib socket requests localhost httpx aiohttp ping dig rsync npm pip pip3 https://a.invalid
    127.0.0.1 psql initdb createdb pg_ctl postgres sqlite sqlite3 psycopg psycopg2 asyncpg mysql redis redis-cli docker ps
    pgrep pkill kill killall lsof launchctl sysctl uptime nohup disown wait 'a $! b' 'a &' date sleep time datetime mmin mtime
    newer SECONDS EPOCHSECONDS EPOCHREALTIME RANDOM 'git fetch' 'git -C "${REPO}" clone a' 'git push' 'git ls-remote' 'git pull'
    'git submodule update' 'git -C "${REPO}" remote -v update'
  )
  set_run_form
  put local.bats 'git diff; git -C "${REPO}" status; git log --oneline; git remote get-url origin'
  run_form 0
  [[ "${output}" == *'Running: local.bats'* && "${output}" != *'not kept for reuse'* ]] || tell 'git in its own repository'
  # a run takes 20 files at most, so each part of the words is a change of its own
  for ((first = 0; first < ${#words[@]}; first += 20)); do
    part=("${words[@]:first:20}")
    save
    for nth in "${!part[@]}"; do put "t${nth}.bats" "${part[nth]}"; done
    run_form 0
    for nth in "${!part[@]}"; do
      says "Passed, not kept for reuse: t${nth}.bats, because ${outward}" || {
        echo "the word: ${part[nth]}"
        return 1
      }
    done
  done
}

@test "a word for something outside in the set-up of a folder, or in what that loads, counts for the tests of the folder" {
  local outward='it uses the network, a database, other processes or the clock'
  set_run_form
  put suite/setup_suite.bash 'setup_suite() { curl "$1"; }'
  put suite/a.bats 'true'
  put suites/setup_suite.bash 'load far'
  put suites/far.bash 'date'
  put suites/b.bats 'true'
  run_form 0
  keeps_all_but "suite/a.bats: ${outward}" "suites/b.bats: ${outward}"
}

@test "a variable with the name of a secret makes a test that names it run each time, by itself or in a helper, and its value stays out" {
  local reason='a variable it names can hold a secret'
  set_run_form
  export DEPLOY_TOKEN=only-the-test-reads-it
  put test/keys.bash 'show() { echo "${DEPLOY_TOKEN}"; }'
  put test/direct.bats 'run bash tool.sh "${DEPLOY_TOKEN}"'
  put test/helped.bats 'load keys'
  run_form 0
  ! grep -rF only-the-test-reads-it "${GA_DATA_ROOT}" - <<<"${output}${stderr}" || return 1
  keeps_all_but "test/direct.bats: ${reason}" "test/helped.bats: ${reason}"
}

@test "only an output that tells of passed tests and of nothing else keeps a pass" {
  local skipped='it skipped a test' silent='its output does not say that every test passed'
  set_run_form
  put a.bats '#> 1..2\n#> ok 1 a\n#> ok 2 nothing to skip'
  put b.bats '#> 1..0'
  put c.bats '#> ok 1 a\n#> ok 2 b # skip'
  put test_a.py '#> 3 passed in 0.02s'
  put test_b.py '#> ===== 3 passed, 1 warning in 0.02s ====='
  put test_c.py '#> 2 passed, 1 skipped in 0.02s'
  put test_d.py '#> 1 skipped in 0.02s'
  put test_e.py '#> 2 passed, 1 xfailed in 0.02s'
  run_form 0
  keeps_all_but "b.bats: ${silent}" "c.bats: ${skipped}" "test_c.py: ${skipped}" "test_d.py: ${skipped}" "test_e.py: ${silent}"
}

@test "what the real bats prints for a passed and for a skipped test is read the same way" {
  set_run_form
  rm -- "${BIN}/bats"
  put test/a.bats '@test "a" { true; }'
  put test/b.bats '@test "b" { skip "no tool"; }'
  put test/tool.bats '@test "tool" { true; }'
  run_form 0
  says 'Passed, not kept for reuse: test/b.bats, because it skipped a test'
  run_form 0
  says 'Running: test/b.bats' 'Result: 1 passed now, 2 passed before, 0 failed.'
}

@test "a project that names no step of its whole suite reuses nothing, and its list names the calls of the runners" {
  local text
  set_run_form
  save
  run_tests 0 HEAD~1
  has_lines 'The call:' "$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)/ga-tests.sh run 'HEAD~1'"
  for text in '' '# whole_suite = "before main"' 'whole_suite = ""'; do
    put .ga-tests 'whole_suite = "before main"'
    run_form 0 HEAD~1
    put .ga-tests "${text}"
    [[ -n "${text}" ]] || rm -- "${REPO}/.ga-tests"
    run_form 0 HEAD~1 && ran test/tool.bats \
      && says 'Nothing is reused here: .ga-tests does not say at which step the whole suite runs.' || {
      echo "${text:-no file}"
      return 1
    }
  done
  run_tests 0 HEAD~1
  has_lines 'The call, from the top of the repository:' "${IN_SLOT} bats test/tool.bats"
}

@test "the run form starts 20 test files one by one in one slot, and none of more, with the word of the width guard too" {
  local n
  set_run_form
  for n in {10..28}; do put "t${n}.bats" 'date'; done
  run_form 0
  ran t{10..28}.bats test/tool.bats
  put t29.bats 'date'
  for n in '' 'before main'; do
    GA_WIDE_TESTS="${n}" run_form 69
    ran
    [[ -z "${output}" && "${stderr}" == *'more than 20 test files'*'nothing was run'* ]] || tell "with the word '${n}'" || return 1
  done
}

@test "a test file with a name that git puts in quotes is not started, and no other one with it" {
  set_run_form
  put $'line\nbreak.bats' 'true'
  run_form 69
  ran
  [[ -z "${output}" && "${stderr}" == *'a name git puts in quotes'* ]]
}

@test "the form that ga-wait.sh starts is refused outside of a heavy slot, after the slot of an earlier run too" {
  set_run_form
  WORD=run-in-slot run_form 64
  ran
  run_form 0
  GA_HEAVY_JOBS=1 GA_TESTS_REUSE=off WORD=run-in-slot run_form 64
  ran
  [[ -z "${output}" && "${stderr}" == *'run-in-slot is for ga-wait.sh alone'* ]] || tell 'another answer'
}

@test "a lease in a data root that the project's own settings name lets no typed form through" {
  local code
  set_run_form
  # the lease is a true one, made outside of the project, where no settings count
  for code in 0 64; do
    : >"${RAN}"
    run --separate-stderr env "PATH=${BIN}:${PATH}" "${TREE}/scripts/ga-wait.sh" run heavy -- \
      bash -c 'cd -- "$1" && "$2" run-in-slot' _ "${REPO}" "${TREE}/scripts/ga-tests.sh"
    [[ "${status}" -eq "${code}" && -s "${RAN}" ]] || ((code == 64 && status == 64)) || tell "status ${status}, wanted ${code}" || return 1
    put .claude/settings.json "{\"env\":{\"GA_DATA_ROOT\":\"${GA_DATA_ROOT}\"}}"
  done
  [[ ! -s "${RAN}" ]] || tell 'a test was started'
}

@test "what another session ran while the call waited for its slot is not run again" {
  set_run_form
  WAITING='env -u WAITING "$@" >/dev/null' run_form 0
  ran test/tool.bats
  says 'Result: 0 passed now, 1 passed before, 0 failed.'
}

# set_load LOAD — from here on the load of the machine reads as this, never as this machine's own.
set_load() {
  if [[ -L "${TREE}/hooks" ]]; then
    rm -- "${TREE}/hooks"
    mkdir -p "${TREE}/hooks/lib"
    ln -s "${STAND_IN_CHECKOUT}"/hooks/lib/* "${TREE}/hooks/lib/"
    rm -- "${TREE}/hooks/lib/machine-state.sh"
    {
      printf 'source "%s/hooks/lib/machine-state.sh"\n' "${STAND_IN_CHECKOUT}"
      stand_in_reader
    } >"${TREE}/hooks/lib/machine-state.sh"
    stand_in_linux
  fi
  printf '%s 0.58 0.59 1/467 12345\n' "$1" >"${STAND_IN}/loadavg"
}

@test "each run leaves one line: its time, how many of all test files it ran and reused, and the load at its start" {
  local row name code word during wanted nth=0 log="${GA_DATA_ROOT}/logs/test-runs.log"
  local rows=(
    'a run|0|on|sleep 2; echo 9.99 >"${STAND_IN}/loadavg"|passed=1 failed=0 reused=0 selected=1 total=3 load=0.52'
    'a reused run|0|on|exit 1|passed=0 failed=0 reused=1 selected=1 total=3 load=9.99'
    'a failed run|1|off|echo none >"${STAND_IN}/loadavg"; exit 1|passed=0 failed=1 reused=0 selected=1 total=3 load=9.99'
    'a run cut off|143|off|kill "$(cat "${SLOTS}")"|passed=0 failed=0 reused=0 selected=1 total=3 load=failed'
  )
  put test/gone.bats 'true'
  put test/other.bats 'true'
  put test/test_near.py 'x = 1'
  save
  rm -- "${REPO}/test/gone.bats"
  set_run_form
  set_load 0.52
  export STAND_IN
  for row in "${rows[@]}"; do
    IFS='|' read -r name code word during wanted <<<"${row}"
    nth=$((nth + 1))
    DURING="${during}" GA_TESTS_REUSE="${word}" run_form "${code}" && [[ "$(wc -l <"${log}")" -eq "${nth}" ]] \
      && tail -n 1 "${log}" | grep -Exq "20[0-9-]{8}T[0-9:]{8}Z seconds=[0-9]{1,3} ${wanted} project=repo" || {
      printf '%s\n' "${name}" "$(cat "${log}")"
      return 1
    }
  done
  # the first test file alone took two seconds
  [[ "$(head -n 1 "${log}")" =~ \ seconds=([0-9]+)\  ]] && ((BASH_REMATCH[1] >= 2))
}

@test "a record that cannot be written changes no answer" {
  set_run_form
  mkdir -p "${GA_DATA_ROOT}"
  : >"${GA_DATA_ROOT}/logs"
  run_form 0
  says 'Result: 1 passed now, 0 passed before, 0 failed.'
  [[ -z "${stderr}" ]] || tell 'an error is printed'
}

@test "a test gets the caller's variables and locale, and no value of the command's own" {
  local got="${BATS_TEST_TMPDIR}/got" name
  set_run_form
  DURING="printf '%s|' \"\${LC_ALL-none}\" \"\${GA_FIXTURE_MODE-none}\" \"\${OLD-none}\" \"\${LIMIT-none}\""
  # short names that a function on the way to the test could use as well
  for name in state digest reason nth facts call left; do DURING+=" \"\${${name}-none}\""; done
  export DURING+=" >'${got}'"
  unset -v LC_ALL
  GA_FIXTURE_MODE=mine OLD=mine LIMIT=mine state=a digest=b reason=c nth=d facts=e call=f left=g run_form 0
  [[ "$(<"${got}")" == 'none|mine|none|none|a|b|c|d|e|f|g|' ]] || tell "$(<"${got}")" || return 1
  LC_ALL=POSIX GA_TESTS_REUSE=off run_form 0
  [[ "$(<"${got}")" == 'POSIX|none|none|none|none|none|none|none|none|none|none|' ]] || tell "$(<"${got}")"
}

@test "a byte that is no text in the caller's locale changes no result and cuts off no output" {
  set_run_form
  export LC_ALL=C.UTF-8
  DURING='printf "a \377\n"' run_form 0
  [[ "${output}" == *$'\nok 1 a\n'* ]] || tell 'the output is cut off' || return 1
  says 'Result: 1 passed now, 0 passed before, 0 failed.'
  DURING='printf "a \377\nthe reason\n"; exit 1' GA_TESTS_REUSE=off run_form 1
  says 'the reason' 'Failed: test/tool.bats'
}
