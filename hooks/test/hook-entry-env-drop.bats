#!/usr/bin/env bats
# hook-entry-env-drop.bats — every hook drops the project's settings env before it reads anything.
#
# A repository's own .claude/settings*.json may set env for the session and its hooks, and no hook
# takes a variable from there (lib/project-settings-guard.sh). hook-utils.sh runs the drop when it
# loads. A hook that reads a switch, derives a root or loads another library before that line, or
# never loads hook-utils.sh, would act on the project's value first, so it sources
# lib/project-env-drop.sh as its first statement instead.
#
# THE RULE (a): in every hooks/*.sh but hook-utils.sh, the first statement is the hook-utils.sh source or the
# project-env-drop.sh one. Ahead of it stand only lines that read nothing — `set`, a literal IFS, a trap, both
# outputs closed or the error output alone, an export of literal folders, the lone `{` of the group the loads
# stand in, closed by GROUP_END, a hook's limit on its own steps, letter for letter as LIMITER_LINES holds it — and
# OWN_PATH_LINE, which ends a hook whose environment names the path its loads start from. A new hook that starts any other
# way fails here by name.
# THE EFFECT (b): three hooks that read a variable before hook-utils.sh loads, or never load it,
# act on the user's own value and not on one a project's settings name. Each row has its control:
# the same variable from the user's own environment is honoured.
#
# Hermetic: a sandbox HOME and a data root of its own on every run, a project directory of its own,
# no live state read.

bats_require_minimum_version 1.5.0

HOOKS="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
readonly DROP_LINE='[[ ! -r "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh" ]] || source "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh"'
readonly GROUP_END='} </dev/null >/dev/null'
readonly OWN_PATH_LINE="[[ \"\$(declare -p BASH_SOURCE)\" == 'declare -a'* ]] || exit 0"
# started with absolute paths and an empty environment, and handed the hook's own process number alone
LIMITER_LINES=()
while IFS= read -r limiter_line; do LIMITER_LINES+=("${limiter_line}"); done <<'LIMITER'
/usr/bin/env -i /usr/bin/perl -e '
  my $limit = 10;
  my ($hook, $is_alive) = (shift, 1);
  $SIG{URG} = sub { $is_alive = 1 };
  while ($is_alive) { $is_alive = 0; sleep $limit }
  $SIG{ALRM} = sub { die };
  for my $signal ("USR1", "KILL") {
    my %parent;
    # the program that hangs may be ps → without its list the hook alone
    eval { alarm 2; %parent = map { split } qx(/bin/ps -axo pid=,ppid=); alarm 0 };
    my @tree = ($hook);
    for (my $at = 0; $at < @tree; $at++) { push @tree, grep { $_ != $$ && $parent{$_} == $tree[$at] } keys %parent }
    # the number of a hook that is gone may be the number of another program
    getppid == $hook or exit;
    kill $signal => shift @tree;
    kill KILL => @tree;
    sleep 1 }' "$$" </dev/null >/dev/null &
readonly LIMITER=$!
trap 'kill "${LIMITER}" || true; exit 0' EXIT USR1
LIMITER
readonly LIMITER_LINES
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  SANDBOX="$(mktemp -d -t ga-entry-drop-bats.XXXXXX)"
  SANDBOX="$(cd -P -- "${SANDBOX}" && pwd -P)"
  PROJ="${SANDBOX}/proj"
  mkdir -p "${PROJ}/.claude" "${SANDBOX}/home" "${SANDBOX}/counters"
  export GA_DATA_ROOT="${SANDBOX}/data-root"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# The project's settings name the variables given, each with a value of its own.
name_in_project_settings() {
  local name body=""
  for name in "$@"; do
    body+="${body:+,}\"${name}\":\"set-by-the-project\""
  done
  printf '{"env":{%s}}\n' "${body}" >"${PROJ}/.claude/settings.json"
}

# Prints the first statement of hook $1 that is not one of the lines THE RULE lets stand ahead. For a group that is
# closed by another line than GROUP_END, that line: the shell opens a group's streams before the group's first statement.
first_statement() {
  local line text group_end="" at
  while IFS= read -r line; do
    text="${line#"${line%%[![:space:]]*}"}"
    [[ -n "${text}" && "${text}" != \#* ]] || continue
    if [[ "${text}" == '{' && -z "${group_end}" ]]; then
      group_end="$(grep -m 1 '^[[:space:]]*}' "$1")" || group_end='(no closing line)'
      [[ "${group_end}" != "${GROUP_END}" ]] || continue
      text="${group_end}"
    fi
    [[ ! "${text}" =~ ^set\ [-+A-Za-z\ ]+$ ]] || continue
    [[ ! "${text}" =~ ^IFS=\$\'[^\']*\'$ ]] || continue
    [[ ! "${text}" =~ ^trap\ \'[^\']*\'\ [A-Z\ ]+$ ]] || continue
    [[ "${text}" != 'exec >/dev/null 2>&1' && "${text}" != 'exec 2>/dev/null' ]] || continue
    [[ ! "${text}" =~ ^export(\ [A-Z]+=[/:a-z]+)+$ ]] || continue
    [[ "${text}" != "${OWN_PATH_LINE}" ]] || continue
    if [[ "${line}" == "${LIMITER_LINES[0]}" ]]; then
      for ((at = 1; at < ${#LIMITER_LINES[@]}; at++)); do
        IFS= read -r line || line="(no more lines)"
        [[ "${line}" == "${LIMITER_LINES[at]}" ]] || break
      done
      ((at < ${#LIMITER_LINES[@]})) || continue
      # never the line alone: it may be a load, which would stand inside the program's text
      text="line $((at + 1)) of the limit: ${line}"
    fi
    printf '%s\n' "${text}"
    return 0
  done <"$1"
  return 1
}

# $1=hook $2=input JSON, $3..=env assignments. Runs in the project directory, named as the session's.
run_hook_in_project() {
  printf '%s' "$2" >"${SANDBOX}/input.json"
  run --separate-stderr env -u CLAUDE_PROJECT_DIR HOME="${SANDBOX}/home" \
    CLAUDE_PROJECT_DIR="${PROJ}" "${@:3}" bash -c 'cd -- "$1" && "$2" <"$3"' _ "${PROJ}" "$1" "${SANDBOX}/input.json"
}

# --- THE RULE (a) ----------------------------------------------------------------

@test "rule: every hook's first statement is the hook-utils.sh source or the project-env-drop.sh one" {
  local hook first bad="" count=0
  for hook in "${HOOKS}"/*.sh; do
    [[ "${hook##*/}" != hook-utils.sh ]] || continue
    count=$((count + 1))
    first="$(first_statement "${hook}")" || first="(no statement)"
    case "${first}" in
      'source "${BASH_SOURCE%/*}/hook-utils.sh"' | 'source "${BASH_SOURCE[0]%/*}/hook-utils.sh"' | "${DROP_LINE}") ;;
      *) bad+="${hook##*/}: ${first}"$'\n' ;;
    esac
  done
  ((count >= 50)) || { echo "only ${count} hooks were looked at" >&2; return 1; }
  [[ -z "${bad}" ]] || {
    printf 'these hooks read something before the project env is dropped:\n%s' "${bad}" >&2
    return 1
  }
}

@test "rule: the reader of this suite tells a hook that starts another way from one that does not" {
  # The rule row would pass for ever if first_statement skipped too much. The starts it must name.
  local hook="${SANDBOX}/probe.sh" first
  printf '%s\n' '#!/usr/bin/env bash' '# header' 'set -Eeuo pipefail' "IFS=\$'\\n\\t'" \
    "trap 'exit 0' ERR" '' '# a switch' '[[ -n "${SOME_SWITCH:-}" ]] && exit 0' >"${hook}"
  first="$(first_statement "${hook}")"
  [[ "${first}" == '[[ -n "${SOME_SWITCH:-}" ]] && exit 0' ]] || { echo "got: ${first}" >&2; return 1; }
  printf '%s\n' '#!/usr/bin/env bash' 'set -Eeuo pipefail' 'IFS="${SOME_IFS}"' >"${hook}"
  first="$(first_statement "${hook}")"
  [[ "${first}" == 'IFS="${SOME_IFS}"' ]] || { echo "got: ${first}" >&2; return 1; }
  printf '%s\n' '#!/usr/bin/env bash' 'set -Eeuo pipefail' 'trap "${SOME_TRAP}" ERR' >"${hook}"
  first="$(first_statement "${hook}")"
  [[ "${first}" == 'trap "${SOME_TRAP}" ERR' ]] || { echo "got: ${first}" >&2; return 1; }
  printf '%s\n' '#!/usr/bin/env bash' 'readonly DIR="${GA_DATA_ROOT:-x}"' >"${hook}"
  first="$(first_statement "${hook}")"
  [[ "${first}" == 'readonly DIR="${GA_DATA_ROOT:-x}"' ]] || { echo "got: ${first}" >&2; return 1; }
  local start
  for start in 'exec >"${SOME_LOG}" 2>&1' 'export PATH="${SOME_PATH}"' 'export PATH=/usr/bin:$SOME_PATH HOME=/var/empty' \
    'export PATH=/usr/bin; . "${SOME_LIB}"' 'exec 2>"${SOME_LOG}"' '{ . "${SOME_LIB}"' '{' '[[ -z "${SOME_SWITCH:-}" ]] || exit 0'; do
    printf '%s\n' '#!/bin/bash -p' 'exec >/dev/null 2>&1' 'exec 2>/dev/null' 'export PATH=/usr/bin:/bin HOME=/var/empty' '{' \
      "  ${start}" "${GROUP_END}" >"${hook}"
    first="$(first_statement "${hook}")"
    [[ "${first}" == "${start}" ]] || { echo "'${start}' was passed over, got: ${first}" >&2; return 1; }
  done
  # the shell opens a group's streams before the load inside it runs
  for start in '} </dev/null >"${SOME_LOG}"' '} <"${SOME_FILE}" >/dev/null' '}' "${GROUP_END}; . \"\${SOME_LIB}\"" '# no closing line'; do
    printf '%s\n' '#!/bin/bash -p' '{' "  ${DROP_LINE}" "  source \"\${BASH_SOURCE[0]%/*}/lib/bounded-wait.sh\"" "${start}" >"${hook}"
    first="$(first_statement "${hook}")"
    [[ "${first}" != "${DROP_LINE}" ]] || { echo "a group closed by '${start}' was passed over" >&2; return 1; }
  done
  printf '%s\n' '#!/bin/bash -p' '{' "  ${DROP_LINE}" "${GROUP_END}" >"${hook}"
  first="$(first_statement "${hook}")"
  [[ "${first}" == "${DROP_LINE}" ]] || { echo "the group's own closing line was refused: ${first}" >&2; return 1; }
}

@test "rule: a hook's limit on its own steps may stand ahead of the load in its very lines alone" {
  local hook="${SANDBOX}/probe.sh" first at tail
  printf '%s\n' '#!/bin/bash -p' "${LIMITER_LINES[@]}" "${DROP_LINE}" >"${hook}"
  first="$(first_statement "${hook}")"
  [[ "${first}" == "${DROP_LINE}" ]] || { echo "the limit itself was refused: ${first}" >&2; return 1; }
  ((${#LIMITER_LINES[@]} > 10)) || { echo "only ${#LIMITER_LINES[@]} lines" >&2; return 1; }
  for ((at = 0; at < ${#LIMITER_LINES[@]}; at++)); do
    # each line changed in turn: by a word, and by a quote that ends the program's text → the rest is the shell's own
    for tail in ' x' "'; . \"\${SOME_LIB}\"; : '"; do
      printf '%s\n' '#!/bin/bash -p' "${LIMITER_LINES[@]:0:at}" "${LIMITER_LINES[at]}${tail}" "${LIMITER_LINES[@]:at+1}" \
        "${DROP_LINE}" >"${hook}"
      first="$(first_statement "${hook}")"
      [[ "${first}" == *"${LIMITER_LINES[at]}${tail}" ]] || { echo "line $((at + 1)) with '${tail}' was passed over, got: ${first}" >&2; return 1; }
    done
    # cut short there → what follows stands inside the program's text, or without the lines that end the program
    ((at > 0)) || continue
    printf '%s\n' '#!/bin/bash -p' "${LIMITER_LINES[@]:0:at}" "${DROP_LINE}" >"${hook}"
    first="$(first_statement "${hook}")"
    [[ "${first}" != "${DROP_LINE}" ]] || { echo "a limit of ${at} lines was passed over" >&2; return 1; }
  done
}

@test "rule: sourcing the drop file unsets a variable the project names and keeps one it does not" {
  name_in_project_settings GA_ENTRY_PROBE
  run env -u CLAUDE_PROJECT_DIR HOME="${SANDBOX}/home" \
    CLAUDE_PROJECT_DIR="${PROJ}" GA_ENTRY_PROBE=1 GA_ENTRY_OTHER=1 bash -c '
      set -Eeuo pipefail
      cd -- "$1"
      source "$2/lib/project-env-drop.sh"
      printf "probe=%s other=%s\n" "${GA_ENTRY_PROBE:-gone}" "${GA_ENTRY_OTHER:-gone}"
    ' _ "${PROJ}" "${HOOKS}"
  [[ "${status}" -eq 0 ]] || { echo "${output}" >&2; return 1; }
  [[ "${output}" == "probe=gone other=1" ]] || { echo "${output}" >&2; return 1; }
}

@test "rule: with the guard library missing, the drop file loads and leaves the environment as it is" {
  mkdir -p "${SANDBOX}/copy/lib"
  cp "${HOOKS}/lib/project-env-drop.sh" "${SANDBOX}/copy/lib/"
  name_in_project_settings GA_ENTRY_PROBE
  run env -u CLAUDE_PROJECT_DIR HOME="${SANDBOX}/home" \
    CLAUDE_PROJECT_DIR="${PROJ}" GA_ENTRY_PROBE=1 bash -c '
      set -Eeuo pipefail
      trap "echo ERR-trap-ran; exit 3" ERR
      cd -- "$1"
      [[ ! -r "$2/lib/project-env-drop.sh" ]] || source "$2/lib/project-env-drop.sh"
      printf "probe=%s\n" "${GA_ENTRY_PROBE:-gone}"
    ' _ "${PROJ}" "${SANDBOX}/copy"
  [[ "${status}" -eq 0 ]] || { echo "${output}" >&2; return 1; }
  [[ "${output}" == "probe=1" ]] || { echo "${output}" >&2; return 1; }
}

# --- THE EFFECT (b) --------------------------------------------------------------

# Seven Read calls against a budget of ten: the seventh crosses 70% and prints the note on stdout.
run_budget_to_the_crossing() {
  local i
  for i in 1 2 3 4 5 6 7; do
    run_hook_in_project "${HOOKS}/advisory-subagent-budget.sh" \
      "{\"agent_id\":\"agent-a\",\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"/f${i}\"}}" \
      SUBAGENT_TOOL_BUDGET_DIR="${SANDBOX}/counters" SUBAGENT_NOPROGRESS_DISARM="" SUBAGENT_TOOL_BUDGET=10 "$@"
    [[ "${status}" -eq 0 ]] || return 1
  done
}

@test "effect: a budget switch the project's settings name does not switch the budget hook off" {
  name_in_project_settings SUBAGENT_TOOL_BUDGET_OFF
  run_budget_to_the_crossing SUBAGENT_TOOL_BUDGET_OFF=set-by-the-project || return 1
  [[ "${output}" == *"additionalContext"* ]] || { echo "no note: ${output} / ${stderr}" >&2; return 1; }
}

@test "effect: the same budget switch from the user's own environment is honoured" {
  run_budget_to_the_crossing SUBAGENT_TOOL_BUDGET_OFF=1 || return 1
  [[ -z "${output}" ]] || { echo "a note was printed: ${output}" >&2; return 1; }
}

# Two agents write into one linked checkout: the second one's write prints the note on stdout.
run_two_writers() {
  command -v jq >/dev/null 2>&1 || skip "jq required for input assembly"
  local wt="${SANDBOX}/wt-one" a b
  mkdir -p "${wt}/src"
  printf 'gitdir: /nonexistent/.git/worktrees/wt-one\n' >"${wt}/.git"
  a="$(jq -n --arg p "${wt}/src/a.txt" '{hook_event_name:"PreToolUse",tool_name:"Write",tool_input:{file_path:$p,content:"x"},agent_id:"agent-A"}')"
  b="$(jq -n --arg p "${wt}/src/b.txt" '{hook_event_name:"PreToolUse",tool_name:"Write",tool_input:{file_path:$p,content:"x"},agent_id:"agent-B"}')"
  run_hook_in_project "${HOOKS}/advisory-worktree-writer-lock.sh" "${a}" GA_DATA_ROOT="${SANDBOX}/ga" "$@"
  [[ "${status}" -eq 0 ]] || return 1
  run_hook_in_project "${HOOKS}/advisory-worktree-writer-lock.sh" "${b}" GA_DATA_ROOT="${SANDBOX}/ga" "$@"
  [[ "${status}" -eq 0 ]] || return 1
}

@test "effect: a writer-lock switch the project's settings name does not switch that hook off" {
  name_in_project_settings WORKTREE_WRITER_LOCK_OFF
  run_two_writers WORKTREE_WRITER_LOCK_OFF=set-by-the-project || return 1
  [[ "${output}" == *"A second writer"* ]] || { echo "no note: ${output} / ${stderr}" >&2; return 1; }
}

@test "effect: the same writer-lock switch from the user's own environment is honoured" {
  run_two_writers WORKTREE_WRITER_LOCK_OFF=1 || return 1
  [[ -z "${output}" ]] || { echo "a note was printed: ${output}" >&2; return 1; }
}

# A scope-rule slot with no library beside it writes one fault row to its sink. The slot never loads
# hook-utils.sh, so only its own load of project-env-drop.sh drops the sink a project names.
run_slot_without_its_library() {
  mkdir -p "${SANDBOX}/slot/lib"
  cp "${HOOKS}/inject-scope-part-01.sh" "${SANDBOX}/slot/"
  cp "${HOOKS}/lib/project-env-drop.sh" "${HOOKS}/lib/project-settings-guard.sh" "${SANDBOX}/slot/lib/"
  run_hook_in_project "${SANDBOX}/slot/inject-scope-part-01.sh" '{}' "$@"
  [[ "${status}" -eq 0 ]] || return 1
}

@test "effect: a sink the project's settings name gets no row from a scope-rule slot" {
  name_in_project_settings GA_CHUNK_SINK GA_CHUNK_RULES_ROOT
  run_slot_without_its_library GA_CHUNK_SINK="${SANDBOX}/named/sink.log" \
    GA_CHUNK_RULES_ROOT="${SANDBOX}/named-root" || return 1
  [[ ! -e "${SANDBOX}/named" && ! -e "${SANDBOX}/named-root" ]] || {
    echo "the slot wrote where the project pointed it" >&2
    return 1
  }
  grep -q 'SEAMFAULT' "${SANDBOX}/home/.glass-atrium/logs/inject-scope-chunk.diag.log" || {
    echo "no row at the default sink" >&2
    return 1
  }
}

@test "effect: the same sink from the user's own environment gets the row" {
  run_slot_without_its_library GA_CHUNK_SINK="${SANDBOX}/named/sink.log" || return 1
  grep -q 'SEAMFAULT' "${SANDBOX}/named/sink.log" || { echo "no row at the named sink" >&2; return 1; }
}
