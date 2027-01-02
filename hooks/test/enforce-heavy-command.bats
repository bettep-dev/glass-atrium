#!/usr/bin/env bats
# shellcheck disable=SC2016  # rows hold literal $ and quotes that the judge reads
# enforce-heavy-command.bats — hooks/enforce-heavy-command.sh: which Bash calls count as a heavy command started outside
# a heavy slot of scripts/ga-wait.sh and are refused, in which words, and which calls pass. The hook runs in a linked
# tree whose readings come from files (lib/machine-stand-in.bash), so no row measures the machine it runs on, and no
# command of a table is run.
# Mid-body `[[ ]]` is inert on bash 3.2 and gates on bash 5 → every assertion carries its own `return 1`.

bats_require_minimum_version 1.5.0

# shellcheck source-path=SCRIPTDIR source=lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/lib/machine-stand-in.bash"
# shellcheck source-path=SCRIPTDIR source=lib/forced-write.bash
source "${BATS_TEST_DIRNAME}/lib/forced-write.bash"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/atrium-config.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/atrium-config.sh"

JUDGE="${BATS_TEST_DIRNAME}/../lib/heavy_command.py"
HEAVY="bats, npm test, npm run build, node --test, python3 -m pytest"

setup() {
  export HOME="${BATS_TEST_TMPDIR}/home"
  export CLAUDE_CONFIG_DIR="${HOME}/.claude"
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/ga"
  export ATRIUM_CONFIG_TOML="${BATS_TEST_TMPDIR}/config.toml"
  unset CLAUDE_PROJECT_DIR GA_MACHINE_GATE_OFF
  mkdir -p "${CLAUDE_CONFIG_DIR}"
  stand_in_tree
  GUARD="${STAND_IN_TREE}/hooks/enforce-heavy-command.sh"
  WAIT_TOOL="$(cd -P -- "${STAND_IN_CHECKOUT}" && pwd)/scripts/ga-wait.sh"
}

# <command> → the call that runs it
bash_call() {
  jq -nc --arg command "$1" '{hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "S1", tool_input: {command: $command}}'
}

# <name> <call> <silent or refused> — the answer of the hook to a heavy command, word for word
answers() {
  local code=0 err=""
  case "$3" in
    silent) ;;
    refused)
      code=2 err="Heavy commands run in a slot of this machine, so this one was not started."
      err+=" Use ${WAIT_TOOL} run heavy -- <command>; it starts once a slot is free and the machine has room."
      err+=" <command> is one program with its words; a longer shell line goes in as bash -c '<line>'."
      err+=" A new call joins the line at its end. For a wait that may pass ten minutes, start this call once in the"
      err+=" background with a longer --max-wait (run --max-wait <seconds> heavy), and wait for it without ending your turn."
      err+=" Give the call the longest time limit your shell takes."
      ;;
    *) return 1 ;;
  esac
  run --separate-stderr "${GUARD}" <<<"$2"
  [[ "${status}" -eq "${code}" && -z "${output}" && "${stderr}" == "${err}" ]] || {
    printf '%s: wanted %s [%s], got %s [%s] [%s]\n' "$1" "${code}" "${err}" "${status}" "${output}" "${stderr}"
    return 1
  }
}

# <status> <row>... — the verdict of the judge on each `condition@@command`: 0 = heavy, 1 = not
assert_judged() {
  local expected="$1" row
  shift
  for row in "$@"; do
    run python3 -I -S "${JUDGE}" "${HEAVY}" <<<"${row#*@@}"
    [[ "${status}" -eq "${expected}" && -z "${output}" ]] || {
      echo "row: ${row%%@@*} → status ${status}, wanted ${expected}: ${output}"
      return 1
    }
  done
}

@test "a heavy command started directly is refused whatever the state of the machine, and passes through the helper" {
  local state seen
  for state in free busy cpu-full strained over-limit unknown; do
    set_machine "${state}"
    seen="$("${STAND_IN_TREE}/scripts/machine-state.sh" --json | jq -r .state)"
    [[ "${seen}" == "${state}" ]] || {
      echo "the readings for ${state} show ${seen}"
      return 1
    }
    answers "${state}, directly" "$(bash_call "bats test/x.bats")" refused || return 1
    answers "${state}, through the helper" "$(bash_call "scripts/ga-wait.sh run heavy -- bats test/x.bats")" silent || return 1
    answers "${state}, no heavy command" "$(bash_call "git status")" silent || return 1
  done
}

@test "the heavy command of a workflow's agent is judged like that of a session" {
  local call
  call="$(bash_call "npm test" | jq -c '. + {agent_id: "a0123456789abcdef", agent_type: "glass-atrium-dev-node"}')"
  answers "started directly" "${call}" refused || return 1
  call="$(jq -c '.tool_input.command = "scripts/ga-wait.sh run heavy -- npm test"' <<<"${call}")"
  answers "through the helper" "${call}" silent
}

@test "each command of the template's list counts as heavy, with the operands of a call behind it, and no script of the harness" {
  local list entry entries
  list="$(ATRIUM_CONFIG_TOML="${STAND_IN_CHECKOUT}/config.toml.example" atrium_toml_get '[load_limit]' heavy_commands)"
  IFS=',' read -r -a entries <<<"${list}"
  [[ "${#entries[@]}" -gt 1 ]] || {
    echo "no list in the template: ${list}"
    return 1
  }
  for entry in "${entries[@]}"; do
    HEAVY="${list}" assert_judged 0 "${entry}@@${entry# } --one two" || return 1
  done
  HEAVY="${list}" assert_judged 1 \
    'the runner, by its path@@./scripts/run-bats-parallel.sh 4' \
    'the tests of a change, which take their slot themselves@@scripts/ga-tests.sh run' \
    'the apply step, which starts the runner@@bash autoagent/daemon-apply.sh --proposal-id 7' \
    'the update, which builds the monitor without a slot@@./glass-atrium update'
}

@test "a heavy command counts wherever a shell would start it" {
  assert_judged 0 \
    'plain@@bats test/x.bats' \
    'by its path@@./node_modules/.bin/bats x.bats' \
    'behind a variable of its own@@CI=1 npm test' \
    'behind a change of folder@@cd monitor && npm test' \
    'ahead of a pipe@@npm test 2>&1 | tail -5' \
    'in the background@@npm test &' \
    'in a substitution@@out="$(npm test)"' \
    'in a loop@@for f in test/*.bats; do bats "$f"; done' \
    'in a condition@@if ! npm test; then echo red; fi' \
    'an option with a value between its words@@npm --prefix monitor run build' \
    'an option alone between its words@@npm --silent test' \
    'an option of the list behind another one@@node --import tsx --test a.test.ts' \
    'behind time@@time npm test' \
    'behind a time limit@@timeout -k 5 60 npm test' \
    'behind env@@env CI=1 npm test' \
    'behind two starters@@nohup nice -n 5 npm test' \
    'behind xargs@@ls test/*.bats | xargs -n 1 bats' \
    'in the text of a shell@@bash -lc "cd monitor && npm test"' \
    'in the text of eval@@eval "npm test"' \
    'on the input of a shell@@bash <<EOF'$'\n''npm test'$'\n''EOF' \
    'as the script of a shell@@bash /opt/bats/bin/bats x.bats' \
    'ahead of a line that cannot be read@@npm test'$'\n''echo "open' \
    'under a named lock, which waits for no room@@scripts/ga-wait.sh run build -- npm test' \
    'behind a command that runs through the helper@@scripts/ga-wait.sh run heavy -- npm test && npm run build'
}

@test "a command that runs through the helper, or only names a heavy one, does not count" {
  assert_judged 1 \
    'through the helper@@scripts/ga-wait.sh run heavy -- npm test' \
    'through the helper, by a variable@@"${ROOT}/scripts/ga-wait.sh" run --max-wait 60 heavy -- npm test' \
    'through the helper, behind a change of folder@@cd monitor && ../scripts/ga-wait.sh run heavy -- npm test' \
    'through the helper, in one shell@@ga-wait.sh run heavy -- bash -c "npm test && npm run build"' \
    'through the helper, under a named lock@@ga-wait.sh run build -- ga-wait.sh run heavy -- npm test' \
    'the runner, which takes its slot itself@@bash scripts/run-bats-parallel.sh' \
    'another verb@@npm install' \
    'the verb as an operand@@npm install test' \
    'another script@@npm run lint' \
    'a longer name@@bats-report x' \
    'an option of the list behind a script@@node serve.js --test' \
    'a file of that name@@cat test/bats' \
    'a lookup@@command -v bats' \
    'a commit message@@git commit -m "npm test"' \
    'a search@@grep -rn "npm test" docs' \
    'a printed text@@echo npm test' \
    'a comment@@ls # npm test' \
    'a text for a file@@cat >run.sh <<EOF'$'\n''npm test'$'\n''EOF' \
    'its version@@bats --version' \
    'its help@@npm test --help' \
    'nothing@@'
}

@test "a heavy command counts behind the starters of get_child in process_listing.py, as a listing does" {
  local row form expected listing verdict
  for row in '0|CI=1 %' '0|if ! %; then exit 1; fi' '0|command -p %' '1|command -v %' '1|command -pV %' \
    '0|sudo -u build %' '0|timeout -k 5 60 %' '0|env CI=1 %' '0|xargs -n 1 %' '0|eval "%"' '0|watch -n 5 %' \
    '0|bash -lc "%" name' '1|bash -lc : %' '0|bash --rcfile x %' '0|bash -s name <<EOF'$'\n''%'$'\n''EOF' \
    '1|bash x.sh <<EOF'$'\n''%'$'\n''EOF' '0|ga-wait.sh run build -- %' '0|bash ga-wait.sh run --max-wait 60 build -- %' \
    '1|ga-wait.sh run build %' '1|ga-wait.sh list -- %' '1|echo %'; do
    expected="${row%%|*}" form="${row#*|}"
    listing="$(python3 -I -S "${JUDGE%/*}/process_listing.py" <<<"${form//%/ps aux}")"
    verdict=1
    [[ -z "${listing}" ]] || verdict=0
    [[ "${verdict}" -eq "${expected}" ]] || {
      echo "${form}: process_listing.py answers [${listing}], wanted status ${expected}"
      return 1
    }
    assert_judged "${expected}" "${form}@@${form//%/npm test}" || return 1
  done
}

@test "the list of config.toml stands in place of the template's" {
  local row name line command answer
  for row in 'on the list|"make check, scripts/slow.sh"|make -C lib check|refused' \
    'on the list, by its path|"make check, scripts/slow.sh"|./scripts/slow.sh|refused' \
    'only in the template|"make check, scripts/slow.sh"|bats x.bats|silent' \
    'empty places|" ,, bats ,"|bats x.bats|refused' \
    'empty places, another command|" ,, bats ,"|ls|silent' \
    'none|"none"|bats x.bats|silent' \
    'an array|["make check"]|npm test|refused' \
    'an array over more than one line|[|bats x.bats|refused' \
    "in single quotes, first entry|'make check, scripts/slow.sh'|make check|refused" \
    "in single quotes, last entry|'make check, scripts/slow.sh'|./scripts/slow.sh|refused" \
    'no value|""|bats x.bats|refused'; do
    IFS='|' read -r name line command answer <<<"${row}"
    printf '[load_limit]\nheavy_commands = %s\n' "${line}" >"${ATRIUM_CONFIG_TOML}"
    answers "${name}" "$(bash_call "${command}")" "${answer}" || return 1
  done
}

@test "a heavy command is refused however its words are written, though the first look sees only the text" {
  local row
  # no row holds the whole name of its program
  # shellcheck disable=SC1003  # a backslash at the end of a row's part, no quote that is meant to be escaped
  for row in 'in quotes@@b"a"t'"'s'"' x' 'behind a backslash@@b\ats x' 'behind a $ and a quote@@b$"at"$'"'s'"' x' \
    'over two lines@@ba\'$'\n''ts x' 'in the text of a text@@bash -c "eval \"b\\\"\\\"ats x\""' \
    'over two lines, behind a tab that the shell drops@@bash <<-EOF'$'\n''ba\'$'\n\t''ts x'$'\n''EOF' \
    'over two lines, the end of the first one an escape@@eval $'"'ba\\\\\\nts x'"; do
    answers "${row%%@@*}" "$(bash_call "${row#*@@}")" refused || return 1
  done
  for row in 'an entry with a character of its own@@$RUNNER@@$RUNNER x' 'an entry with a path@@scripts/slow.sh@@../slow.sh x'; do
    printf '[load_limit]\nheavy_commands = "%s"\n' "$(cut -d@ -f3 <<<"${row}")" >"${ATRIUM_CONFIG_TOML}"
    answers "${row%%@@*}" "$(bash_call "${row##*@@}")" refused || return 1
  done
}

@test "the judge is started only for a command that holds every word of an entry" {
  local judge="${STAND_IN_TREE}/hooks/lib/heavy_command.py"
  # a judge that finds every command heavy: a call without a refusal never reached it
  mv -- "${judge}" "${BATS_TEST_TMPDIR}/aside"
  printf 'raise SystemExit(0)\n' >"${judge}"
  answers "no word of an entry" "$(bash_call "ls -la")" silent || return 1
  answers "one word of two" "$(bash_call "npm install")" silent || return 1
  answers "every word of an entry" "$(bash_call "npm install test")" refused
}

@test "a fault of the hook lets the call through" {
  local row name file text call library="${STAND_IN_TREE}/hooks/lib"
  call="$(bash_call "npm test")"
  printf '[load_limit]\nheavy_commands = "npm test"\n' >"${ATRIUM_CONFIG_TOML}"
  for row in "the shared library does not parse|${STAND_IN_TREE}/hooks/hook-utils.sh|if then" \
    "the time limit is missing|${library}/bounded-wait.sh|" \
    "the judge is missing|${library}/heavy_command.py|" "the judge does not parse|${library}/heavy_command.py|def (" \
    "the settings cannot be read|${ATRIUM_CONFIG_TOML}|unreadable"; do
    IFS='|' read -r name file text <<<"${row}"
    answers "before: ${name}" "${call}" refused || return 1
    mv -- "${file}" "${BATS_TEST_TMPDIR}/aside"
    [[ -z "${text}" ]] || printf '%s\n' "${text}" >"${file}"
    [[ "${text}" != unreadable ]] || chmod 000 "${file}"
    run --separate-stderr "${GUARD}" <<<"${call}"
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      printf '%s: exit %s [%s] and stdout [%s]\n' "${name}" "${status}" "${stderr}" "${output}"
      return 1
    }
    mv -f -- "${BATS_TEST_TMPDIR}/aside" "${file}"
  done
  answers "a call that is no JSON" "not json" silent || return 1
  answers "a call without a command" '{"tool_name":"Bash","tool_input":{}}' silent
}

@test "an install without the helper refuses nothing, since no other way is left, and one whose helper cannot start still refuses" {
  local tool="${STAND_IN_TREE}/scripts/ga-wait.sh"
  # a real file here, so the hook finds this tree and not the checkout behind the link
  cp -- "${STAND_IN_CHECKOUT}/hooks/hook-utils.sh" "${BATS_TEST_TMPDIR}/hook-utils.sh"
  mv -f -- "${BATS_TEST_TMPDIR}/hook-utils.sh" "${STAND_IN_TREE}/hooks/hook-utils.sh"
  cp -- "${STAND_IN_CHECKOUT}/config.toml.example" "${STAND_IN_TREE}/"
  WAIT_TOOL="${tool}"
  answers "with it" "$(bash_call "npm test")" refused || return 1
  mv -- "${STAND_IN_TREE}/hooks/lib/line-store.sh" "${BATS_TEST_TMPDIR}/library"
  answers "with it, a library of its own missing" "$(bash_call "npm test")" refused || return 1
  mv -- "${tool}" "${BATS_TEST_TMPDIR}/aside"
  answers "without it" "$(bash_call "npm test")" silent
}

@test "the switch of the person who starts the session turns the guard off, a project's settings do not" {
  export GA_MACHINE_GATE_OFF=1 CLAUDE_PROJECT_DIR="${BATS_TEST_TMPDIR}/shop"
  mkdir -p "${CLAUDE_PROJECT_DIR}/.claude"
  answers "the person's own" "$(bash_call "npm test")" silent || return 1
  printf '{"env":{"GA_MACHINE_GATE_OFF":"1"}}\n' >"${CLAUDE_PROJECT_DIR}/.claude/settings.json"
  answers "the project's" "$(bash_call "npm test")" refused
}

@test "an interrupted refusal still exits 2 with its text once on stderr" {
  bash_call "npm test" >"${BATS_TEST_TMPDIR}/call.json"
  FORCED_CHILD_SECS=4 run_forced_hook "${GUARD}" "${BATS_TEST_TMPDIR}/call.json"
  assert_forced_block "so this one was not started."
}

# Sets SHOP, a repository with the setting file, and BLOG, one without it. No command of theirs counts as heavy, so an
# answer speaks of the width alone.
set_projects() {
  local folder
  SHOP="${BATS_TEST_TMPDIR}/shop" BLOG="${BATS_TEST_TMPDIR}/blog" WIDTH_LOG="${GA_DATA_ROOT}/logs/test-width.log"
  for folder in "${SHOP}" "${BLOG}"; do mkdir -p "${folder}/.git" "${folder}/test" "${folder}/tests"; done
  : >"${SHOP}/.ga-tests"
  printf '[load_limit]\nheavy_commands = "none"\n' >"${ATRIUM_CONFIG_TOML}"
}

# <folder> <command> → the call that runs it there
call_in() {
  bash_call "$2" | jq -c --arg cwd "$1" '. + {cwd: $cwd}'
}

# <count> → that many test files, by name
suites() {
  local number names=""
  for ((number = 1; number <= $1; number++)); do names+=" test/s${number}.bats"; done
  printf '%s\n' "${names# }"
}

# <name> <folder> <command> <passed, advised, refused, or unexplained: refused for a word without a reason>
answers_width() {
  local code=0 out="" err=""
  local wide="This command runs a whole test suite, a folder or a pattern of tests, or more than 20 test files"
  local lists="${WAIT_TOOL%/*}/ga-tests.sh lists the shell and Python ones it finds by name and by reference, which may not be all."
  case "$4" in
    passed) ;;
    advised)
      out="$(jq -nc --arg text "${wide}. After a change its own tests are enough: ${lists} The whole suite runs once, right before a merge into main." \
        '{hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext: $text}}')"
      ;;
    refused) code=2 err="${wide}, so it was not started. Name the test files of your change: ${lists} A run this wide belongs to the step briefed for the merge into main, or to the step that .ga-tests names: there use GA_WIDE_TESTS='<reason>' ${WAIT_TOOL} run heavy -- <command>, with that word in front of ga-wait.sh and never behind its --." ;;
    unexplained) code=2 err="GA_WIDE_TESTS needs a reason, so the command was not started." ;;
    *) return 1 ;;
  esac
  run --separate-stderr "${GUARD}" <<<"$(call_in "$2" "$3")"
  [[ "${status}" -eq "${code}" && "${output}" == "${out}" && "${stderr}" == "${err}" ]] || {
    printf '%s, in %s: wanted %s, got %s [%s] [%s]\n' "$1" "${2##*/}" "$4" "${status}" "${output}" "${stderr}"
    return 1
  }
}

@test "a wide test run is refused in a project with the setting file and only advised against in any other" {
  local row
  set_projects
  for row in 'no file@@bats' 'a folder@@bats test' 'the folder it stands in@@bats -r .' 'a pattern@@bats test/s*.bats' \
    'a list in braces@@bats test/{a,b}.bats' 'a folder beside a file@@bats test/a.bats test' \
    "more files than the cap@@bats $(suites 21)" \
    "more files than the cap, over two calls@@bats $(suites 20); python3 -m pytest tests/test_a.py" \
    'a filter alone@@pytest -k price' 'a folder behind options@@python3 -m pytest -q -n 4 tests/' \
    'modules it looks for itself@@python3 -m unittest discover -s tests' 'no module@@python -m unittest' \
    'one name to look for in a folder@@python3 -m unittest discover -s tests -p test_a.py' \
    'an interpreter with its version@@.venv/bin/python3.12 -m pytest' \
    'inside a heavy slot@@scripts/ga-wait.sh run heavy -- bats test' 'behind a change of folder@@cd test && bats .' \
    'in the text of a shell@@bash -c "cd tests && pytest"' 'behind a narrow one@@bats test/a.bats && bats test' \
    'ahead of a line that cannot be read@@bats test'$'\n''echo "open'; do
    answers_width "${row%%@@*}" "${SHOP}" "${row#*@@}" refused || return 1
    answers_width "${row%%@@*}" "${BLOG}" "${row#*@@}" advised || return 1
  done
}

@test "a test run that names its files passes in silence, and so does one whose width the text does not tell" {
  local row
  set_projects
  for row in 'a file@@bats test/a.bats' 'a file and a filter@@bats -f "adds a price" -j 4 test/a.bats' \
    'letters in one word, the last with a value@@bats -rf price test/a.bats' "as many files as the cap@@bats $(suites 20)" \
    'the same files twice@@bats '"$(suites 20)"' || bats '"$(suites 20)" \
    'one case of a file@@pytest -x "tests/test_a.py::test_price[a-*]"' \
    'an option whose value is a folder@@pytest --rootdir tests tests/test_a.py' \
    'a module by name@@python3 -m unittest tests.test_a' 'a file below a variable@@bats "${ROOT}/test/a.bats"' \
    'a file from a variable@@for f in test/*.bats; do bats "$f"; done' 'files from the input@@git diff --name-only | xargs bats' \
    'a file from the input, at its place@@ls test | xargs -I{} bats {}' 'only a count@@bats --count test' \
    'a file from the input, below a variable@@ls test | xargs -I{} bats "${ROOT}/test/{}"' \
    'only a list@@pytest --collect-only' 'a script of the project@@bash scripts/run-bats-parallel.sh' \
    'no test@@npm run build' 'a test only named@@git commit -m "bats test"'; do
    answers_width "${row%%@@*}" "${SHOP}" "${row#*@@}" passed || return 1
    answers_width "${row%%@@*}" "${BLOG}" "${row#*@@}" passed || return 1
  done
}

@test "the project of a test run is the repository its tests stand in" {
  local row name folder command answer linked="${BATS_TEST_TMPDIR}/shop-linked"
  set_projects
  mkdir -p "${linked}/test" "${BATS_TEST_TMPDIR}/loose/test"
  printf 'gitdir: %s/.git/worktrees/shop-linked\n' "${SHOP}" >"${linked}/.git"
  : >"${linked}/.ga-tests"
  : >"${BATS_TEST_TMPDIR}/loose/.ga-tests"
  answers_width "behind a change of folder" "${BLOG}" "cd ../shop && bats test" refused || return 1
  answers_width "by its whole path" "${BLOG}" "bats ${SHOP}/test" refused || return 1
  answers_width "a folder below it" "${SHOP}/test" "bats" refused || return 1
  answers_width "a linked worktree" "${linked}" "bats test" refused || return 1
  answers_width "one of two" "${BLOG}" "bats test ${SHOP}/test" refused || return 1
  answers_width "out of it" "${SHOP}" "cd ${BLOG} && bats test" advised || return 1
  answers_width "out of it, by its whole path" "${SHOP}" "bats ${BLOG}/test" advised || return 1
  answers_width "behind another shell's change of folder" "${BLOG}" "(cd ../shop && ls); bats test" advised || return 1
  answers_width "a folder from a variable" "${SHOP}" 'cd "${ELSEWHERE}" && bats test' advised || return 1
  answers_width "a folder from a command" "${SHOP}" 'bats "$(pwd)/"' advised || return 1
  answers_width "no repository" "${BATS_TEST_TMPDIR}/loose" "bats test" advised || return 1
  for row in "env, out of it|${SHOP}|env -u CI -C ../blog CI=1 bats test|advised" \
    "env, into it|${BLOG}|env --chdir=../shop bash -c 'bats test'|refused" \
    "env, to a folder from a variable|${SHOP}|env -C \"\${ELSEWHERE}\" bats test|advised" \
    "sudo, out of it|${SHOP}|sudo -u build -D ../blog bats test|advised" \
    "the builtin itself, out of it|${SHOP}|builtin cd ../blog && bats test|advised" \
    "the builtin itself, into it|${BLOG}|command -p cd ../shop && bats test|refused" \
    "unittest, out of it|${SHOP}|python3 -m unittest discover -s ../blog/tests|advised" \
    "unittest, out of it, without the option|${SHOP}|python3 -m unittest discover ../blog/tests|advised" \
    "unittest, into it|${BLOG}|python3 -m unittest discover -v --start-directory=../shop/tests|refused" \
    "unittest, a folder from a variable|${SHOP}|python3 -m unittest discover -s \"\${ELSEWHERE}\"|advised" \
    "a folder below a variable|${SHOP}|bats \"\${ELSEWHERE}/test\"|advised" \
    "a folder below a command|${SHOP}|pytest -q \"\$(pwd)/tests/unit\"|advised" \
    "a relative folder with a variable|${SHOP}|cd \"packages/\${NAME}\" && bats test|advised" \
    "a relative folder with a variable, in a loop|${SHOP}|for p in blog; do (cd \"packages/\$p\" && bats test); done|advised" \
    "a relative folder with a command|${SHOP}|cd \"./\$(cat name)\" && bats test|advised" \
    "env, to a relative folder with a variable|${SHOP}|env -C \"packages/\${NAME}\" bats test|advised" \
    "unittest, a relative folder with a variable|${SHOP}|python3 -m unittest discover -s \"packages/\${NAME}/tests\"|advised" \
    "a relative folder with a variable, as an operand|${SHOP}|bats \"packages/\${NAME}/\"|advised"; do
    IFS='|' read -r name folder command answer <<<"${row}"
    answers_width "${name}" "${folder}" "${command}" "${answer}" || return 1
  done
  answers_width "behind a change of folder in the background" "${BLOG}" "cd ../shop & bats test" advised || return 1
  answers_width "behind a change of folder in the background, out of it" "${SHOP}" "cd ../blog & bats test" refused || return 1
  answers_width "behind a change of folder in a pipe" "${BLOG}" "cd ../shop | true; bats test" advised || return 1
  answers_width "behind a change of folder with a way out" "${BLOG}" "cd ../shop || exit 1; bats test" refused || return 1
  # the & and the | of a redirect end no command
  for command in 'cd ../shop >/dev/null 2>&1 && bats test' 'cd ../shop &>/dev/null && bats test' 'cd ../shop >| x && bats test'; do
    answers_width "behind [${command%% &&*}]" "${BLOG}" "${command}" refused || return 1
  done
  chmod 000 "${linked}/.git"
  answers_width "a linked worktree whose link cannot be read" "${linked}" "bats test" refused || return 1
  answers "a call that names no folder" "$(bash_call "bats ${SHOP}/test")" silent
}

@test "a wide test run starts with the word and its reason in front of it, and with neither alone" {
  local row
  set_projects
  export GA_WIDE_TESTS="from the environment"
  for row in "passed@@in front@@GA_WIDE_TESTS='before main' bats test" \
    "passed@@ahead of the helper@@GA_WIDE_TESTS='before main' scripts/ga-wait.sh run heavy -- bats test" \
    'passed@@behind a change of folder@@cd test && GA_WIDE_TESTS="before main" bats .' \
    'passed@@behind env@@env GA_WIDE_TESTS=main pytest' \
    'passed@@ahead of a shell@@GA_WIDE_TESTS="before main" bash -c "bats test; pytest"' \
    'refused@@only in the environment@@bats test' \
    'refused@@in front of another command@@GA_WIDE_TESTS="before main" true; bats test' \
    'refused@@exported@@export GA_WIDE_TESTS="before main"; bats test' \
    'refused@@in front of one of two@@GA_WIDE_TESTS="before main" bats test; pytest' \
    'refused@@as an operand@@bats test GA_WIDE_TESTS=main' \
    'unexplained@@empty@@GA_WIDE_TESTS= bats test' 'unexplained@@a blank@@GA_WIDE_TESTS=" " bats test' \
    'unexplained@@a number@@GA_WIDE_TESTS=1 bats test' \
    'unexplained@@a reason from the environment@@GA_WIDE_TESTS="${GA_WIDE_TESTS}" bats test'; do
    answers_width "$(cut -d@ -f3 <<<"${row}")" "${SHOP}" "${row##*@@}" "${row%%@@*}" || return 1
  done
  answers_width "without a reason, where nothing is refused" "${BLOG}" "GA_WIDE_TESTS= bats test" advised || return 1
  answers_width "without a reason, in front of a narrow run" "${SHOP}" "GA_WIDE_TESTS= bats test/a.bats" passed
}

@test "a wide run of tests that ga-tests.sh cannot list gets advice in every project" {
  local row
  set_projects
  for row in 'npm test' 'npm --prefix web run test' 'npx vitest run' 'node --test "src/**/*.test.ts"' 'npx playwright test'; do
    answers_width "wide" "${SHOP}" "${row}" advised || return 1
  done
  for row in 'npm test -- src/a.test.ts' 'npx playwright test --project web e2e/a.spec.ts:12' 'node --import tsx --test src/a.test.ts'; do
    answers_width "a named file" "${SHOP}" "${row}" passed || return 1
  done
  answers_width "beside a run that is refused" "${SHOP}" "npm test && bats test" refused
}

@test "the setting wide_tests decides what a wide test run gets" {
  local row
  set_projects
  for row in '"refuse"|refused' '"advise"|advised' "'advise'|advised" '"off"|passed' '"sometimes"|refused' '""|refused'; do
    printf '[load_limit]\nheavy_commands = "none"\nwide_tests = %s\n' "${row%|*}" >"${ATRIUM_CONFIG_TOML}"
    answers_width "${row%|*}" "${SHOP}" "bats test" "${row#*|}" || return 1
  done
}

@test "each judged test run leaves one line, without its command" {
  local row wanted=""
  set_projects
  mkdir -p "${BATS_TEST_TMPDIR}"/{linked,locked,loose} "${BATS_TEST_TMPDIR}/?/.git"
  printf 'gitdir: %s/.git/worktrees/linked\n' "${BLOG}" | tee "${BATS_TEST_TMPDIR}/locked/.git" >"${BATS_TEST_TMPDIR}/linked/.git"
  : >"${BATS_TEST_TMPDIR}/locked/.ga-tests"
  chmod 000 "${BATS_TEST_TMPDIR}/locked/.git"
  for row in "locked|bats test|verdict=refused kind=shell width=whole word=none project=-" \
    "shop|bats test -f secret-price|verdict=refused kind=shell width=whole word=none project=shop" \
    "blog|pytest -k secret-price|verdict=advised kind=python width=whole word=none project=blog" \
    "linked|bats test/secret-price.bats|verdict=passed kind=shell width=1 word=none project=blog" \
    "shop|bats $(suites 21)|verdict=refused kind=shell width=21 word=none project=shop" \
    "shop|GA_WIDE_TESTS=secret-price bats test|verdict=passed kind=shell width=whole word=reason project=shop" \
    "shop|GA_WIDE_TESTS= bats test|verdict=refused kind=shell width=whole word=empty project=shop" \
    'shop|bats "$secret_price"|verdict=passed kind=shell width=unknown word=none project=shop' \
    "shop|npm test|verdict=advised kind=node width=whole word=none project=shop" \
    "shop|env -C ../blog bats test|verdict=advised kind=shell width=whole word=none project=blog" \
    'shop|cd "$secret_price" && bats test|verdict=advised kind=shell width=whole word=none project=?' \
    'shop|bats "$secret_price/a.bats"|verdict=passed kind=shell width=1 word=none project=?' \
    "loose|bats test|verdict=advised kind=shell width=whole word=none project=-" \
    "?|bats test|verdict=advised kind=shell width=whole word=none project=_"; do
    run "${GUARD}" <<<"$(call_in "${BATS_TEST_TMPDIR}/${row%%|*}" "$(cut -d'|' -f2 <<<"${row}")")"
    wanted+="${row##*|}"$'\n'
  done
  run "${GUARD}" <<<"$(call_in "${SHOP}" "git status")"
  [[ "$(sed -E 's/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z //' "${WIDTH_LOG}")"$'\n' == "${wanted}" ]] || {
    printf 'wanted:\n%sgot:\n' "${wanted}"
    cat -- "${WIDTH_LOG}"
    return 1
  }
}

@test "a test run started directly is sent to the helper first, and judged for its width there" {
  local wait="scripts/ga-wait.sh run heavy --"
  set_projects
  : >"${ATRIUM_CONFIG_TOML}"
  answers "a wide one" "$(call_in "${SHOP}" "bats test")" refused || return 1
  answers "a wide one with its reason" "$(call_in "${SHOP}" "GA_WIDE_TESTS='before main' bats test")" refused || return 1
  [[ ! -e "${WIDTH_LOG}" ]] || {
    echo "a call that was sent to the helper left a line on its width"
    return 1
  }
  answers_width "a wide one through the helper" "${SHOP}" "${wait} bats test" refused || return 1
  answers_width "its reason ahead of the helper" "${SHOP}" "GA_WIDE_TESTS='before main' ${wait} bats test" passed
}

@test "the call that the refusal of a wide test run names passes the guard and starts the run with its word" {
  local call
  set_projects
  : >"${ATRIUM_CONFIG_TOML}"
  run --separate-stderr "${GUARD}" <<<"$(call_in "${SHOP}" "scripts/ga-wait.sh run heavy -- bats test")"
  call="$(grep -o "GA_WIDE_TESTS='<reason>'.*<command>" <<<"${stderr}")" || {
    printf 'the refusal names no call: %s\n' "${stderr}"
    return 1
  }
  call="${call/<reason>/before main}"
  call="${call/<command>/bats test}"
  answers_width "the named call" "${SHOP}" "${call}" passed || return 1
  # the same tool with the readings of the linked tree, and its line below this test's own folder
  call=${call/"${WAIT_TOOL}"/${STAND_IN_TREE}/scripts/ga-wait.sh}
  unset CLAUDE_PID CLAUDECODE CLAUDE_CODE_SESSION_ID GA_ROOT
  set_machine free
  mkdir -p "${BATS_TEST_TMPDIR}/bin"
  printf '#!/bin/sh\necho "bats $*, for: ${GA_WIDE_TESTS-}"\n' >"${BATS_TEST_TMPDIR}/bin/bats"
  chmod +x "${BATS_TEST_TMPDIR}/bin/bats"
  run --separate-stderr env "PATH=${BATS_TEST_TMPDIR}/bin:${PATH}" bash -c "cd -- \"\$1\" && ${call}" _ "${SHOP}"
  [[ "${status}" -eq 0 && "${output}" == "bats test, for: before main" ]] || {
    printf '%s: exit %s [%s] [%s]\n' "${call}" "${status}" "${output}" "${stderr}"
    return 1
  }
}

@test "a fault of the width judge lets the test run through, and a record that cannot be written changes no answer" {
  local text judge="${STAND_IN_TREE}/hooks/lib/wide_tests.py"
  set_projects
  answers_width "before" "${SHOP}" "bats test" refused || return 1
  mv -- "${judge}" "${BATS_TEST_TMPDIR}/aside"
  answers_width "the judge is missing" "${SHOP}" "bats test" passed || return 1
  for text in 'def (' 'raise SystemExit(3)' 'print("verdict=unheard-of")'; do
    printf '%s\n' "${text}" >"${judge}"
    answers_width "a judge that reads ${text}" "${SHOP}" "bats test" passed || return 1
  done
  mv -f -- "${BATS_TEST_TMPDIR}/aside" "${judge}"
  mv -- "${GA_DATA_ROOT}/logs" "${GA_DATA_ROOT}/logs-aside"
  : >"${GA_DATA_ROOT}/logs"
  answers_width "no place for the record" "${SHOP}" "bats test" refused || return 1
  answers_width "no place for the record, a named file" "${SHOP}" "bats test/a.bats" passed
}

@test "a test run that the width judge gave no answer to leaves one line of fixed words, another command none" {
  local row name text judge="${STAND_IN_TREE}/hooks/lib/wide_tests.py"
  set_projects
  printf '[load_limit]\nheavy_commands = "make check"\n' >"${ATRIUM_CONFIG_TOML}"
  mkdir -p "${WIDTH_LOG%/*}"
  mv -- "${judge}" "${BATS_TEST_TMPDIR}/aside"
  for row in 'is missing|' 'does not parse|def (' 'breaks|raise ValueError("secret-price")' \
    'runs past its time|import time; time.sleep(60)'; do
    IFS='|' read -r name text <<<"${row}"
    [[ -z "${text}" ]] || printf '%s\n' "${text}" >"${judge}"
    : >"${WIDTH_LOG}"
    answers_width "a judge that ${name}" "${SHOP}" "bats -f secret-price test" passed || return 1
    [[ "$(cut -d' ' -f2- "${WIDTH_LOG}")" == "verdict=unjudged kind=- width=- word=- project=-" ]] || {
      echo "a judge that ${name} left [$(<"${WIDTH_LOG}")]"
      return 1
    }
  done
  printf 'raise SystemExit(3)\n' >"${judge}"
  : >"${WIDTH_LOG}"
  answers "another command" "$(call_in "${SHOP}" "scripts/ga-wait.sh run heavy -- make check")" silent || return 1
  [[ ! -s "${WIDTH_LOG}" ]] || {
    echo "a command without a test run left [$(<"${WIDTH_LOG}")]"
    return 1
  }
}

@test "no call that ga-tests.sh prints is refused, as one started directly or for its width, since its limit is the cap of this guard" {
  local cap limit call calls count=0 lister="${STAND_IN_CHECKOUT}/scripts/ga-tests.sh"
  set_projects
  : >"${ATRIUM_CONFIG_TOML}"
  cap="$(sed -n 's/^readonly WIDE_CAP=//p' "${GUARD}")"
  limit="$(sed -n 's/^readonly LIMIT=//p' "${lister}")"
  [[ "${cap}" =~ ^[0-9]+$ && "${limit}" == "${cap}" ]] || {
    echo "the cap of the guard is [${cap}], the limit of ga-tests.sh [${limit}]"
    return 1
  }
  git init -q "${SHOP}"
  git -C "${SHOP}" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m first
  # shellcheck disable=SC2046  # one word per file
  (cd -- "${SHOP}" && touch tests/test_a.py $(suites $((2 * cap + 1))))
  calls="$(cd -- "${SHOP}" && "${lister}" | sed -n '/^The calls, /,/^$/s/^  //p')"
  while IFS= read -r call; do
    answers_width "a printed call" "${SHOP}" "${call}" passed || return 1
    count=$((count + 1))
  done <<<"${calls}"
  [[ "${count}" -eq 4 ]] || {
    printf 'wanted three calls of bats and one of pytest, got:\n%s\n' "${calls}"
    return 1
  }
  answers_width "all of them as one command" "${SHOP}" "${calls}" refused
}

@test "an interrupted refusal of a wide test run still exits 2 with its text once on stderr" {
  set_projects
  call_in "${SHOP}" "bats test" >"${BATS_TEST_TMPDIR}/call.json"
  # the record of the call stays out of the folder that has to stay empty
  FORCED_CHILD_SECS=4 run_forced_hook "${GUARD}" "${BATS_TEST_TMPDIR}/call.json" "GA_DATA_ROOT=${GA_DATA_ROOT}"
  assert_forced_block "so it was not started."
}
