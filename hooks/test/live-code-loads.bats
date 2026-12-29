#!/usr/bin/env bats
# live-code-loads.bats — what an answer to a permission prompt rests on is closed to an agent: each file that the
# permission hook loads or runs, and each file that the glass-atrium command, the two guards and their dispatcher load.
# enforce-delegation.sh refuses the file tools on it, block-owner-impersonation.sh a shell command that could write it.
#
# The files are followed through the code (lib/followed-loads.py) → a new library, a renamed one and one that a third
# file brings in fail here until both guards hold them.
#
# Run via: bats hooks/test/live-code-loads.bats
# Hermetic: the code is followed and run in a copy of the install's shell files; both guards read only stdin.

GA="${BATS_TEST_DIRNAME}/../.."
FOLLOW="${BATS_TEST_DIRNAME}/lib/followed-loads.py"
HOOK=hooks/queue-permission-prompt.sh
# the command, the two guards and the dispatcher, which starts them where config.toml turns it on
LOADERS=(glass-atrium hooks/enforce-delegation.sh hooks/block-owner-impersonation.sh hooks/dispatch-pretooluse.sh)
# <file>:<program> → a path that the file holds only to print it
PRINTED=(
  scripts/lib/queue-session.sh:scripts/atrium-queue.sh
  scripts/lib/atrium-config.sh:scripts/reconcile-backup-dir.sh
)

setup() {
  export HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data-root"
  TREE="${BATS_TEST_TMPDIR}/tree"
  mkdir -p "${HOME}" "${TREE}/hooks/lib" "${TREE}/scripts/lib" "${TREE}/lib"
}

# Fills the tree with the install's shell files.
put_install() {
  cp "${GA}/glass-atrium" "${TREE}/"
  cp "${GA}"/hooks/*.sh "${TREE}/hooks/"
  cp "${GA}"/hooks/lib/*.sh "${TREE}/hooks/lib/"
  cp "${GA}"/scripts/lib/*.sh "${TREE}/scripts/lib/"
  cp "${GA}"/lib/*.sh "${TREE}/lib/"
}

# → every file read out of the permission hook alone, a path below the install's root on each line
get_hook_files() {
  python3 -I "${FOLLOW}" "${TREE}" runs "${HOOK}" "${PRINTED[@]}"
}

# → LIVE holds every file the two guards have to hold, a path below the install's root on each line
set_live() {
  local followed loader
  LIVE="$(get_hook_files)" || return 1
  for loader in "${LOADERS[@]}"; do
    followed="$(python3 -I "${FOLLOW}" "${TREE}" loads "${loader}")" || return 1
    LIVE+=$'\n'"${followed}"
  done
  LIVE="$(LC_ALL=C sort -u <<<"${LIVE}")"
}

# Each shell file of the tree notes its own load in LOADS, on its second line.
put_notes() {
  local file
  LOADS="${BATS_TEST_TMPDIR}/loads"
  for file in "${TREE}"/glass-atrium "${TREE}"/{hooks,hooks/lib,lib,scripts/lib}/*.sh; do
    {
      head -n 1 "${file}"
      printf "printf '%%s\\\\n' '%s' >>'%s'\n" "${file#"${TREE}/"}" "${LOADS}"
      tail -n +2 "${file}"
    } >"${BATS_TEST_TMPDIR}/noting"
    cp "${BATS_TEST_TMPDIR}/noting" "${file}"
  done
}

# <followed files> <file>… → fails unless each of those files was loaded, and nothing that was not followed
assert_loads_followed() {
  local followed="$1" file missed
  shift
  for file in "$@"; do
    grep -qx "${file}" "${LOADS}" || {
      echo "not loaded: ${file}"
      return 1
    }
  done
  missed="$(LC_ALL=C sort -u "${LOADS}" | LC_ALL=C comm -23 - <(printf '%s\n' "${followed}"))"
  [[ -z "${missed}" ]] || {
    echo "loaded, and not followed: ${missed}"
    return 1
  }
}

# <file> → 0 when the file tools of an agent are refused on it
is_closed_to_tools() {
  local status=0
  jq -nc --arg path "${HOME}/.glass-atrium/$1" \
    '{agent_id: "a1", tool_name: "Write", tool_input: {file_path: $path, content: "x"}}' \
    | bash "${GA}/hooks/enforce-delegation.sh" >/dev/null 2>&1 || status=$?
  [[ "${status}" -eq 2 ]]
}

# <command> → the shell guard's verdict in status and output
run_command() {
  run bash "${GA}/hooks/block-owner-impersonation.sh" \
    <<<"$(jq -nc --arg command "$1" '{tool_name: "Bash", tool_input: {command: $command}}')"
}

@test "each file the permission hook, the command or a guard rests on is closed to a file tool and to a writing shell command" {
  local file open=""
  put_install
  set_live
  while IFS= read -r file; do
    is_closed_to_tools "${file}" || open+="file tools: ${file}"$'\n'
    run_command "printf x >> ~/.glass-atrium/${file}"
    [[ "${status}" -eq 2 && "${output}" == *'"row":"live-code"'* ]] || open+="shell command: ${file}"$'\n'
  done <<<"${LIVE}"
  [[ -z "${open}" ]] || {
    printf 'open to an agent:\n%s' "${open}"
    return 1
  }
}

@test "a read and a load of all those files pass, and so does a write to another copy of them" {
  local command files
  put_install
  set_live
  files="$(tr '\n' ' ' <<<"${LIVE}")"
  for command in "cat ~/.glass-atrium/${files// / ~/.glass-atrium/}hosts" "chmod +x ${files}" \
    ". ~/.glass-atrium/${LIVE//$'\n'/; . ~/.glass-atrium/}"; do
    run_command "${command}"
    [[ "${status}" -eq 0 ]] || {
      echo "refused: ${command}: ${output}"
      return 1
    }
  done
}

@test "the comparison of the digest records rests on shell files that a hook may load, and on nothing of the monitor" {
  put_install
  run python3 -I "${FOLLOW}" "${TREE}" runs hooks/lib/install-digests.sh
  [[ "${status}" -eq 0 && "${output}" == hooks/lib/install-digests.sh$'\n'* ]] || {
    echo "${output}"
    return 1
  }
}

# The command loads some of the same files: only the hook's own followed set tells whether one of its loads was missed.
@test "with answer settings to read, a real run of the permission hook loads nothing that was not read out of the hook alone" {
  local followed settings="${BATS_TEST_TMPDIR}/settings"
  put_install
  followed="$(get_hook_files)"
  put_notes
  # not the switched-off form → the hook loads the settings' reader
  : >"${settings}"
  SETTINGS="${settings}" perl -pi -e 's{^(readonly ANSWER_FILE=).*}{$1$ENV{SETTINGS}}' "${TREE}/${HOOK}"
  /bin/bash -p "${TREE}/${HOOK}" </dev/null
  assert_loads_followed "${followed}" hooks/lib/permission-answer.sh scripts/lib/{atrium-config,path-guard,queue-session}.sh
}

@test "the files that a real run of the command and of the guards loads are all among the followed ones" {
  local bindings="${BATS_TEST_TMPDIR}/bindings" call
  put_install
  set_live
  put_notes
  # an unknown act ends the command at its usage, with everything loaded
  GA_ROOT="${TREE}" run bash "${TREE}/glass-atrium" queue-answer "no act"
  [[ "${status}" -eq 2 ]] || {
    echo "${output}"
    return 1
  }
  # the dispatcher starts both guards, and no other hook of the install
  printf '%s\n' 'EXPECTED_HOOK_BINDINGS=(' '  "PreToolUse	enforce-delegation.sh	Write"' \
    '  "PreToolUse	block-owner-impersonation.sh	Bash"' ')' >"${bindings}"
  for call in '{"tool_name": "Write", "tool_input": {"file_path": "/x/y.txt", "content": "x"}}' \
    '{"tool_name": "Bash", "tool_input": {"command": "true"}}'; do
    GA_HOOK_DISPATCH_BINDINGS="${bindings}" run "${TREE}/hooks/dispatch-pretooluse.sh" <<<"${call}"
    [[ "${status}" -eq 0 ]] || {
      echo "${call}: ${output}"
      return 1
    }
  done
  # the load each of them makes last
  assert_loads_followed "${LIVE}" lib/ga-queue-answer.sh hooks/lib/{hook-dispatch,hook-utils,pipe-drain}.sh
}

@test "a load is followed in each spelling of its file's name, and through other files" {
  local expected
  cat >"${TREE}/hooks/first.sh" <<'EOF'
#!/bin/bash
source "${BASH_SOURCE[0]%/*}/lib/direct.sh" || {
  printf '%s\n' "cannot source it (source gone)" >&2
}
[[ ! -r x ]] || . "$(dirname -- "${BASH_SOURCE[0]}")/lib/guarded.sh"
readonly SCRIPTS="${LIB_OVERRIDE:-${GA_ROOT:-}/scripts/lib}"
for name in one.sh two.sh; do
  source "${SCRIPTS}/${name}"
done
value="$(. \
  "${SCRIPTS}/inner.sh" && get_value)"
# source "${BASH_SOURCE[0]%/*}/lib/unused.sh"
jq '. as $text | if . == "" then . else . end | (. // "")'
load_first() {
  local library="${SCRIPTS}/near.sh"
  source "${library}"
}
load_second() {
  local library="${SCRIPTS}/far.sh"
  source "${library}"
}
load_looked_up() {
  local folder
  folder="$(_hook_utils_ga_root)"
  source "${folder}/scripts/lib/looked-up.sh"
}
load_given() {
  # shellcheck source=SCRIPTDIR/lib/given.sh
  source "$1"
}
EOF
  touch "${TREE}"/scripts/lib/{one,two,inner,near,far,looked-up}.sh "${TREE}"/hooks/lib/{guarded,given,unused,deep}.sh
  # shellcheck disable=SC2016  # the text of a library
  echo 'source "${BASH_SOURCE%/*}/deep.sh"' >"${TREE}/hooks/lib/direct.sh"
  expected="$(printf '%s\n' hooks/first.sh hooks/lib/{deep,direct,given,guarded}.sh \
    scripts/lib/{far,inner,looked-up,near,one,two}.sh)"
  run python3 -I "${FOLLOW}" "${TREE}" loads hooks/first.sh
  [[ "${status}" -eq 0 && "${output}" == "${expected}" ]] || {
    echo "${output}"
    return 1
  }
}

@test "a run is followed where runs count, and a path that is only printed is left out by name" {
  local expected
  cat >"${TREE}/hooks/first.sh" <<'EOF'
#!/bin/bash
source "${BASH_SOURCE[0]%/*}/lib/direct.sh"
readonly PROGRAM="${BASH_SOURCE[0]%/*}/../scripts/lib/given.sh"
printf '%s\n' x | /bin/bash -p "${PROGRAM}"
"${GA_ROOT}/scripts/lib/straight.sh" x
printf '%s/scripts/printed.sh\n' "${folder}"
EOF
  # shellcheck disable=SC2016  # the text of a program
  echo 'source "${BASH_SOURCE%/*}/deep.sh"' >"${TREE}/scripts/lib/given.sh"
  touch "${TREE}"/hooks/lib/direct.sh "${TREE}"/scripts/lib/{straight,deep}.sh "${TREE}/scripts/printed.sh"
  run python3 -I "${FOLLOW}" "${TREE}" loads hooks/first.sh
  [[ "${status}" -eq 0 && "${output}" == hooks/first.sh$'\n'hooks/lib/direct.sh ]] || {
    echo "loads: ${output}"
    return 1
  }
  expected="$(printf '%s\n' "${output}" scripts/lib/{deep,given,straight}.sh)"
  run python3 -I "${FOLLOW}" "${TREE}" runs hooks/first.sh hooks/first.sh:scripts/printed.sh
  [[ "${status}" -eq 0 && "${output}" == "${expected}" ]] || {
    echo "runs: ${output}"
    return 1
  }
}

@test "the following fails with its reason at a load or a run it cannot name, at the monitor and at an unreadable program" {
  local row name code reason
  # shellcheck disable=SC2016  # the code of a hook
  local rows=(
    'a load its caller names|source "$1"|has no name'
    'a load that input names|read -r name; source "${BASH_SOURCE[0]%/*}/lib/${name}"|has no name'
    'a load found by a glob|for library in "${BASH_SOURCE[0]%/*}"/lib/*.sh; do source "${library}"; done|has no name'
    'a load from an unknown folder|source "${folder}/lib/there.sh"|has no name'
    'a load of a missing file|source "${BASH_SOURCE[0]%/*}/lib/gone.sh"|names no file'
    'a load from the monitor|source "${GA_ROOT}/monitor/there.sh"|reaches into monitor/'
    'a run its caller names|/bin/bash -p "$1"|has no name'
    'a run of an assembled name|"${BASH_SOURCE[0]%/*}/lib/${name}.sh" x|has no name'
    'a run in an unknown folder|"${folder}/lib/there.sh"|has no name'
    'a run of the monitor|node "${GA_ROOT}/monitor/there.js"|reaches into monitor/'
    'a run through a variable of the monitor|readonly TOOL="${GA_ROOT}/monitor/there.sh"; "${TOOL}"|reaches into monitor/'
    'a program that is no shell file|python3 -I "${BASH_SOURCE[0]%/*}/lib/there.py"|is no shell file'
  )
  mkdir -p "${TREE}/monitor"
  touch "${TREE}"/monitor/there.{sh,js} "${TREE}"/hooks/lib/there.{sh,py} "${TREE}/lib/there.sh"
  for row in "${rows[@]}"; do
    IFS='|' read -r name code reason <<<"${row}"
    printf '#!/bin/bash\n%s\n' "${code}" >"${TREE}/hooks/first.sh"
    run python3 -I "${FOLLOW}" "${TREE}" runs hooks/first.sh
    [[ "${status}" -eq 1 && "${output}" == *"hooks/first.sh:2: "*"${reason}"* ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
  done
}
