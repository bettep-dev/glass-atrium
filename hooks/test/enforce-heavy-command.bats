#!/usr/bin/env bats
# shellcheck disable=SC2016  # rows hold literal $ and quotes that the judge reads
# enforce-heavy-command.bats — hooks/enforce-heavy-command.sh: which Bash calls count as a heavy command started outside
# a heavy slot, on which machine such a call is refused and on which it is only pointed to scripts/ga-wait.sh, in which
# words. The hook runs in a linked tree whose readings come from files (lib/machine-stand-in.bash), so no row measures
# the machine it runs on, and no command of a table is run.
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
  WAIT_CALL="$(cd -P -- "${STAND_IN_CHECKOUT}" && pwd)/scripts/ga-wait.sh run heavy -- <command>"
}

# <command> → the call that runs it
bash_call() {
  jq -nc --arg command "$1" '{hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "S1", tool_input: {command: $command}}'
}

# <name> <call> <silent, pointed, or the reason of a refusal> — the answer of the hook, word for word
answers() {
  local code=0 out="" err=""
  case "$3" in
    silent) ;;
    pointed)
      out="$(jq -nc --arg text "Heavy commands wait for a place: ${WAIT_CALL}." \
        '{hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext: $text}}')"
      ;;
    *) code=2 err="This machine is full: $3. The command was not started. Use ${WAIT_CALL}; it starts when there is room." ;;
  esac
  run --separate-stderr "${GUARD}" <<<"$2"
  [[ "${status}" -eq "${code}" && "${output}" == "${out}" && "${stderr}" == "${err}" ]] || {
    printf '%s: wanted %s [%s] [%s], got %s [%s] [%s]\n' "$1" "${code}" "${out}" "${err}" "${status}" "${output}" "${stderr}"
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

@test "a heavy command is refused on a strained machine and on one over its limit, and pointed to the helper on any other" {
  local row state reason seen
  for row in "free|pointed" "busy|pointed" "cpu-full|pointed" "strained|moderate heat" "over-limit|heavy heat, level 2" "unknown|pointed"; do
    IFS='|' read -r state reason <<<"${row}"
    set_machine "${state}"
    seen="$("${STAND_IN_TREE}/scripts/machine-state.sh" --json | jq -r .state)"
    [[ "${seen}" == "${state}" ]] || {
      echo "the readings for ${state} show ${seen}"
      return 1
    }
    answers "${state}" "$(bash_call "bats test/x.bats")" "${reason}" || return 1
    answers "${state}, no heavy command" "$(bash_call "git status")" silent || return 1
  done
}

@test "a heavy command is refused on the machines the machine gate refuses a workflow on, and on no other" {
  local state code
  for state in free cpu-full strained over-limit unknown; do
    set_machine "${state}"
    run --separate-stderr "${STAND_IN_TREE}/hooks/enforce-machine-load.sh" <<<'{"tool_name":"Workflow","tool_input":{}}'
    code="${status}"
    run --separate-stderr "${GUARD}" <<<"$(bash_call "npm test")"
    [[ "${status}" -eq "${code}" ]] || {
      echo "${state}: the machine gate ended with ${code}, this one with ${status}: ${output} ${stderr}"
      return 1
    }
  done
}

@test "the heavy command of a workflow's agent is judged like that of a session" {
  local call
  call="$(bash_call "npm test" | jq -c '. + {agent_id: "a0123456789abcdef", agent_type: "glass-atrium-dev-node"}')"
  set_machine strained
  answers "started directly" "${call}" "moderate heat" || return 1
  call="$(jq -c '.tool_input.command = "scripts/ga-wait.sh run heavy -- npm test"' <<<"${call}")"
  answers "through the helper" "${call}" silent
}

@test "each command of the template's list counts as heavy, with the operands of a call behind it" {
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

@test "a heavy command counts behind the same starters as a listing judged by process_listing.py" {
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
  set_machine strained
  for row in 'on the list|"make check, scripts/slow.sh"|make -C lib check|moderate heat' \
    'on the list, by its path|"make check, scripts/slow.sh"|./scripts/slow.sh|moderate heat' \
    'only in the template|"make check, scripts/slow.sh"|bats x.bats|silent' \
    'empty places|" ,, bats ,"|bats x.bats|moderate heat' \
    'empty places, another command|" ,, bats ,"|ls|silent' \
    'none|"none"|bats x.bats|silent' \
    'an array|["make check"]|npm test|moderate heat' \
    'an array over more than one line|[|bats x.bats|moderate heat' \
    "in single quotes, first entry|'make check, scripts/slow.sh'|make check|moderate heat" \
    "in single quotes, last entry|'make check, scripts/slow.sh'|./scripts/slow.sh|moderate heat" \
    'no value|""|bats x.bats|moderate heat'; do
    IFS='|' read -r name line command answer <<<"${row}"
    printf '[load_limit]\nheavy_commands = %s\n' "${line}" >"${ATRIUM_CONFIG_TOML}"
    answers "${name}" "$(bash_call "${command}")" "${answer}" || return 1
  done
}

@test "a heavy command is refused however its words are written, though the first look sees only the text" {
  local row
  set_machine strained
  # no row holds the whole name of its program
  # shellcheck disable=SC1003  # a backslash at the end of a row's part, no quote that is meant to be escaped
  for row in 'in quotes@@b"a"t'"'s'"' x' 'behind a backslash@@b\ats x' 'behind a $ and a quote@@b$"at"$'"'s'"' x' \
    'over two lines@@ba\'$'\n''ts x' 'in the text of a text@@bash -c "eval \"b\\\"\\\"ats x\""' \
    'over two lines, behind a tab that the shell drops@@bash <<-EOF'$'\n''ba\'$'\n\t''ts x'$'\n''EOF' \
    'over two lines, the end of the first one an escape@@eval $'"'ba\\\\\\nts x'"; do
    answers "${row%%@@*}" "$(bash_call "${row#*@@}")" "moderate heat" || return 1
  done
  for row in 'an entry with a character of its own@@$RUNNER@@$RUNNER x' 'an entry with a path@@scripts/slow.sh@@../slow.sh x'; do
    printf '[load_limit]\nheavy_commands = "%s"\n' "$(cut -d@ -f3 <<<"${row}")" >"${ATRIUM_CONFIG_TOML}"
    answers "${row%%@@*}" "$(bash_call "${row##*@@}")" "moderate heat" || return 1
  done
}

@test "the judge is started only for a command that holds every word of an entry" {
  local judge="${STAND_IN_TREE}/hooks/lib/heavy_command.py"
  # a judge that finds every command heavy: a call without a refusal never reached it
  mv -- "${judge}" "${BATS_TEST_TMPDIR}/aside"
  printf 'raise SystemExit(0)\n' >"${judge}"
  set_machine strained
  answers "no word of an entry" "$(bash_call "ls -la")" silent || return 1
  answers "one word of two" "$(bash_call "npm install")" silent || return 1
  answers "every word of an entry" "$(bash_call "npm install test")" "moderate heat"
}

@test "a fault of the hook lets the call through" {
  local row name file text call library="${STAND_IN_TREE}/hooks/lib"
  call="$(bash_call "npm test")"
  set_machine over-limit
  printf '[load_limit]\nheavy_commands = "npm test"\n' >"${ATRIUM_CONFIG_TOML}"
  for row in "the shared library does not parse|${STAND_IN_TREE}/hooks/hook-utils.sh|if then" \
    "the reading library does not parse|${library}/machine-state.sh|if then" \
    "the reading library is missing|${library}/machine-state.sh|" \
    "the time limit is missing|${library}/bounded-wait.sh|" \
    "the judge is missing|${library}/heavy_command.py|" "the judge does not parse|${library}/heavy_command.py|def (" \
    "the settings cannot be read|${ATRIUM_CONFIG_TOML}|unreadable"; do
    IFS='|' read -r name file text <<<"${row}"
    answers "before: ${name}" "${call}" "heavy heat, level 2" || return 1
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

@test "an install without the helper refuses nothing, since no other way is left" {
  local tool="${STAND_IN_TREE}/scripts/ga-wait.sh"
  # a real file here, so the hook finds this tree and not the checkout behind the link
  cp -- "${STAND_IN_CHECKOUT}/hooks/hook-utils.sh" "${BATS_TEST_TMPDIR}/hook-utils.sh"
  mv -f -- "${BATS_TEST_TMPDIR}/hook-utils.sh" "${STAND_IN_TREE}/hooks/hook-utils.sh"
  cp -- "${STAND_IN_CHECKOUT}/config.toml.example" "${STAND_IN_TREE}/"
  WAIT_CALL="${tool} run heavy -- <command>"
  set_machine strained
  answers "with it" "$(bash_call "npm test")" "moderate heat" || return 1
  mv -- "${tool}" "${BATS_TEST_TMPDIR}/aside"
  answers "without it" "$(bash_call "npm test")" silent
}

@test "the switch of the person who starts the session turns the guard off, a project's settings do not" {
  export GA_MACHINE_GATE_OFF=1 CLAUDE_PROJECT_DIR="${BATS_TEST_TMPDIR}/shop"
  mkdir -p "${CLAUDE_PROJECT_DIR}/.claude"
  set_machine over-limit
  answers "the person's own" "$(bash_call "npm test")" silent || return 1
  printf '{"env":{"GA_MACHINE_GATE_OFF":"1"}}\n' >"${CLAUDE_PROJECT_DIR}/.claude/settings.json"
  answers "the project's" "$(bash_call "npm test")" "heavy heat, level 2"
}

@test "an interrupted refusal still exits 2 with its text once on stderr" {
  set_machine over-limit
  bash_call "npm test" >"${BATS_TEST_TMPDIR}/call.json"
  FORCED_CHILD_SECS=4 run_forced_hook "${GUARD}" "${BATS_TEST_TMPDIR}/call.json"
  assert_forced_block "The command was not started."
}
