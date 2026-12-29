#!/usr/bin/env bash
# project-settings-guard.sh — read a project's own Claude Code settings for switches that turn the harness off.
# Sourced (function defs and this library's own variables, nothing else at load). Bash 3.2+; python3 -I -S
# parses the JSON.
#
# A cloned repository can ship .claude/settings.json or .claude/settings.local.json. The delegation gate stops an
# agent from writing one, but one already in the repository is read by Claude Code at session start, and three keys
# in it reach the harness:
#   disableAllHooks — may switch every hook off, the harness's gates included (whether a project file can
#                     switch off hooks the user's own settings define is not verified on a live host);
#   env             — sets variables for the session and its hooks. Every one is taken out of the hooks'
#                     environment again (hook_drop_project_env_overrides) except the names a hook cannot
#                     run without or cannot undo (PROJECT_GUARD_KEPT_ENV). The ones reported to the user
#                     are those that reach the harness: its own switches
#                     (GA_ALLOW_HARNESS_WRITES, GA_HOOK_PROJECT_TOOLS, SYNTAX_GATE_OFF), the roots the hooks read
#                     code and trust files from (GA_ROOT, GA_DATA_ROOT, WIKI_ROOT), what the scope-rule slots
#                     read, run and log to (GA_CHUNK_RULES_ROOT, GA_CHUNK_INDEX, GA_CHUNK_REGISTRY,
#                     GA_CHUNK_CORE, GA_CHUNK_SINK), the monitor port, the shell and interpreter search
#                     paths and start-up code (PATH, BASH_ENV, ENV, PYTHON*, a shell function exported as
#                     BASH_FUNC_*, the loader's LD_* and DYLD_*), the names bash itself acts on at start-up
#                     and the host's own switches (both listed below), the folders and the shell a hook is told
#                     (HOME, TMPDIR, CLAUDE_CONFIG_DIR, SHELL), and the load-once marks of the hook libraries
#                     (_HOOK_UTILS_LOADED and its siblings). A mark changes nothing: each library drops an
#                     inherited one before it reads its own. It is reported, because no honest file sets it.
#   hooks.PermissionRequest — binds a hook that can answer a permission dialog before anyone else. One that
#                     does not run a file of this install's hooks directory is counted
#                     (foreignPermissionRequestHook), in the user's own settings too
#                     (project_guard_count_foreign_permission_hooks). Only settings files are read: a hook a
#                     plugin, an agent definition, a managed policy or a command-line settings flag brings is
#                     not seen.
# Reported is not blocked for the names in effect before a hook's first line, kept or dropped after it:
#   PATH, BASH_ENV, ENV, PYTHON* — a start-up file is sourced, and the search path picks the python3 every
#                     gate runs, before any hook line could change either;
#   SHELLOPTS, BASHOPTS — read-only in bash; under SHELLOPTS=noexec a hook runs no line and exits 0;
#   PS4             — expanded, a command in it included, at each line SHELLOPTS=xtrace traces;
#   POSIXLY_CORRECT — bash starts in POSIX mode, where bash 3.2 has no process substitution;
#   BASH_SOURCE     — bash, 3.2 and 5 alike, takes an inherited one for the path a hook loads its first library by.
# The host's own switches are reported and kept, whether or not the host takes them from a project file (not verified):
#   CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, CLAUDE_CODE_SHELL_PREFIX — act on hooks: which variables the host hands one, and
#                     the command it runs one through;
#   CLAUDE_CODE_SHELL, CLAUDE_ENV_FILE — act on the agent's shell commands, not on hooks: the shell that runs one, and
#                     the script run ahead of it.
# The findings reach the user through the session-start line, which a project file can also switch off, and
# through `glass-atrium doctor`, which needs no hook.
# The user's own settings dir (~/.claude) is never read as a project's (project_guard_is_user_dir): a session started
# in HOME would otherwise have the user's own choices reported, or dropped, as a repository's.

# This library's own names, taken out of the environment: an exported one would be a candidate of the
# drop below, which works on them.
unset -v PROJECT_GUARD_KEPT_ENV PROJECT_GUARD_PY PROJECT_GUARD_TEXT PROJECT_GUARD_IS_ANY PROJECT_GUARD_CANDIDATES PROJECT_GUARD_UNSETTLED PROJECT_GUARD_DROPPED PROJECT_GUARD_DIRS

# A project file sets nothing for the hooks: hook_drop_project_env_overrides unsets every variable the
# project's settings env names, before any hook reads it. Every one, not a list of known switches —
# the hooks and the libraries they load read many names (a root, a log, a program to run, a limit),
# some through a name held in a variable, so no list of them stays complete.
# The names below are the exception: a hook cannot run without them, or they are in effect before
# the hook's first line (the shell's start-up files and options, the interpreter's own variables), or
# the host sets them for each hook (CLAUDE_*). The risky ones among them are reported.
# A space-padded list of names and of prefixes ending in *, each matched whole.
PROJECT_GUARD_KEPT_ENV=" PATH HOME TMPDIR SHELL USER LOGNAME PWD OLDPWD SHLVL TERM LANG LC_* BASH_ENV ENV SHELLOPTS BASHOPTS PYTHON* CLAUDE_* _ "

# shellcheck disable=SC2016  # Python source, not shell expansion
PROJECT_GUARD_PY='
import json, os, re, shlex, sys

def read_settings(path):
    # A byte that is not UTF-8 is replaced, not refused: a host reader that does the same still sees env.
    with open(path, encoding="utf-8", errors="replace") as f:
        return json.load(f)

own_hooks_dir = os.path.join(os.path.expanduser("~"), ".glass-atrium", "hooks")

def is_own_hook(hook):
    command = hook.get("command")
    if hook.get("type") != "command" or not isinstance(command, str):
        return False
    if command.startswith("~/"):
        command = os.path.expanduser("~") + command[1:]
    try:
        words = shlex.split(command)
    except ValueError:
        return False
    if len(words) != 1:
        return False
    folder, name = os.path.split(words[0])
    return folder == own_hooks_dir and re.fullmatch(r"[A-Za-z0-9_-]+\.sh", name) is not None

def count_foreign_permission_hooks(settings):
    events = settings.get("hooks") if isinstance(settings, dict) else None
    groups = events.get("PermissionRequest") if isinstance(events, dict) else None
    count = 0
    for group in groups if isinstance(groups, list) else []:
        hooks = group.get("hooks") if isinstance(group, dict) else None
        for hook in hooks if isinstance(hooks, list) else []:
            if isinstance(hook, dict) and not is_own_hook(hook):
                count += 1
    return count

if len(sys.argv) > 2 and sys.argv[2] == "permission-hooks":
    print(count_foreign_permission_hooks(read_settings(sys.argv[1])))
    sys.exit(0)

project = sys.argv[1]
# "all" → every env key is printed: kind env for a risky one, as without it, kind other for the rest
is_all = len(sys.argv) > 2 and sys.argv[2] == "all"
claude_dir = os.path.join(project, ".claude")
risky = re.compile(r"^(GA_[A-Z0-9_]*|ATRIUM_[A-Z0-9_]*|_?[A-Z0-9_]*_LOADED|WIKI_ROOT|SYNTAX_GATE_OFF|PATH|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|POSIXLY_CORRECT|BASH_SOURCE|BASH_FUNC_.+|LD_[A-Z0-9_]+|DYLD_[A-Z0-9_]+|PYTHON[A-Z0-9_]*|HOME|SHELL|TMPDIR|CLAUDE_CONFIG_DIR|CLAUDE_CODE_SUBPROCESS_ENV_SCRUB|CLAUDE_CODE_SHELL_PREFIX|CLAUDE_CODE_SHELL|CLAUDE_ENV_FILE)$")
for name in ("settings.json", "settings.local.json"):
    path = os.path.join(claude_dir, name)
    if not os.path.isfile(path):
        continue
    try:
        d = read_settings(path)
    except Exception:
        print(name + "\tunreadable\t-")
        continue
    if not isinstance(d, dict):
        continue
    if d.get("disableAllHooks") not in (None, False, "false", 0):
        print(name + "\tdisableAllHooks\t-")
    env = d.get("env")
    if isinstance(env, dict):
        for key in sorted(env):
            if not isinstance(key, str) or "\t" in key or "\n" in key or "\r" in key:
                continue
            if risky.match(key):
                # the name reaches the session context: one outside the plain name alphabet is shown by its family
                if key.startswith("BASH_FUNC_") and not re.fullmatch(r"BASH_FUNC_[A-Za-z0-9_]+%%", key):
                    key = "BASH_FUNC_*"
                print(name + "\tenv\t" + key)
            elif is_all:
                print(name + "\tother\t" + key)
    foreign = count_foreign_permission_hooks(d)
    if foreign:
        print(name + "\tforeignPermissionRequestHook\t" + str(foreign))
'

# project_guard_dir — the project dir Claude Code reads project settings from: CLAUDE_PROJECT_DIR, else the cwd.
project_guard_dir() {
  local dir="${CLAUDE_PROJECT_DIR:-}"
  [[ "${dir}" == /* ]] || dir="${PWD}"
  printf '%s\n' "${dir}"
}

# project_guard_set_dirs [ancestors] — set PROJECT_GUARD_DIRS to the dirs whose settings count: the project dir alone,
# as a hook is told it, or with `ancestors` also the cwd and every folder above it, as written and physical. A script
# started from an agent's shell is told no project: it may stand in a subfolder, and one repository can hold several
# settings files, so every one above it counts, not the nearest.
project_guard_set_dirs() {
  local dir
  PROJECT_GUARD_DIRS=("$(project_guard_dir)")
  [[ "${1:-}" == ancestors ]] || return 0
  for dir in "${PWD}" "$(pwd -P)"; do
    while [[ "${dir}" == /?* ]]; do
      PROJECT_GUARD_DIRS+=("${dir}")
      dir="${dir%/*}"
    done
  done
}

# project_guard_get_account_home — the home folder the user database names, which no settings file can set: bash takes ~
# from there while HOME is unset.
project_guard_get_account_home() (
  unset -v HOME
  printf '%s\n' ~
)

# project_guard_is_user_dir DIR [DIR...] — true when the first DIR holds the user's own settings. HOME alone says so only
# where no settings file can have set it: it is absolute, and the text of the DIRs' files settles that none names it.
# Elsewhere the account's home must say the same.
project_guard_is_user_dir() {
  local PROJECT_GUARD_TEXT PROJECT_GUARD_IS_ANY account_home
  [[ "${1}/.claude" -ef "${HOME:-}/.claude" ]] || return 1
  account_home="$(project_guard_get_account_home)"
  [[ ! "${1}/.claude" -ef "${account_home}/.claude" ]] || return 0
  [[ "${HOME:-}" == /* ]] || return 1
  project_guard_set_text "$@"
  # shellcheck disable=SC2310  # a predicate call
  ! project_guard_sets_home
}

# project_guard_read_files DIR [all] — the findings of project_guard_findings for DIR, whoever its settings belong to,
# with the read's own status: non-zero when a settings file is there and the interpreter could not read it (python3
# missing, or one that fails). With `all`, every env key the files set is printed: the risky ones as kind env, the
# rest as kind other.
project_guard_read_files() {
  [[ -f "${1}/.claude/settings.json" || -f "${1}/.claude/settings.local.json" ]] || return 0
  _project_guard_run_reader "${1}" ${2:+"${2}"}
}

# project_guard_read DIR — project_guard_read_files, with nothing for the user's own settings dir.
project_guard_read() {
  # shellcheck disable=SC2310  # a predicate call
  ! project_guard_is_user_dir "${1}" || return 0
  project_guard_read_files "${1}"
}

# project_guard_findings [dir] — one "<file>\t<kind>\t<name>" line per finding (kind: disableAllHooks, env,
# foreignPermissionRequestHook, unreadable; name is the env key, never its value, or the number of hooks). Nothing when
# the project has no settings file. Status 0: where the interpreter could not read the files, each one there is a
# finding of kind unreadable.
project_guard_findings() {
  local dir="${1:-}" file
  [[ -n "${dir}" ]] || dir="$(project_guard_dir)"
  # shellcheck disable=SC2310  # the read's status is the verdict
  if project_guard_read "${dir}"; then return 0; fi
  for file in settings.json settings.local.json; do
    if [[ -f "${dir}/.claude/${file}" ]]; then printf '%s\tunreadable\t-\n' "${file}"; fi
  done
}

# project_guard_count_foreign_permission_hooks FILE — how many hooks the settings file FILE, a project's or the
# user's, binds to PermissionRequest that are not this install's own. Non-zero and no count when it cannot be read.
project_guard_count_foreign_permission_hooks() {
  _project_guard_run_reader "$1" permission-hooks
}

# _project_guard_run_reader ARG... — PROJECT_GUARD_PY over its arguments, with the interpreter's own status. It gets HOME
# alone: it runs before the drop, and a variable can pick the program that python3 is (macOS: DEVELOPER_DIR).
_project_guard_run_reader() {
  _project_guard_run_with_home_alone python3 -I -S -c "${PROJECT_GUARD_PY}" "$@" 2>/dev/null
}

# _project_guard_run_with_home_alone PROGRAM ARG... — PROGRAM as the search path finds it, with HOME alone in its
# environment, or nothing where HOME is unset; with PROGRAM's own status.
_project_guard_run_with_home_alone() {
  local program
  # empty when there is none, which env answers with a failure
  program="$(type -P "$1" || true)"
  shift
  set -- /usr/bin/env -i ${HOME+"HOME=${HOME}"} "${program}" "$@"
  "$@"
}

# project_guard_is_kept NAME — true when NAME is on PROJECT_GUARD_KEPT_ENV, by name or by prefix.
project_guard_is_kept() {
  local entry
  [[ "${PROJECT_GUARD_KEPT_ENV}" != *" ${1} "* ]] || return 0
  for entry in ${PROJECT_GUARD_KEPT_ENV// /$'\n'}; do
    if [[ "${entry}" == *\* && "${1}" == "${entry%\*}"* ]]; then return 0; fi
  done
  return 1
}

# project_guard_set_text [DIR...] — set PROJECT_GUARD_TEXT to the text of the DIRs' settings files, and
# PROJECT_GUARD_IS_ANY to 1 when that text does not settle which variables they set: a file that holds a backslash
# escape that can spell a letter (\u, \U, \x), or one that cannot be read.
# The text is matched as bytes (LC_ALL=C), here and in project_guard_set_env_candidates: in a UTF-8
# locale the macOS regex engine matches nothing in a text that holds a byte that is not UTF-8.
project_guard_set_text() {
  local LC_ALL=C dir file
  PROJECT_GUARD_TEXT=""
  PROJECT_GUARD_IS_ANY=0
  for dir in "$@"; do
    for file in "${dir}/.claude/settings.json" "${dir}/.claude/settings.local.json"; do
      [[ -f "${file}" ]] || continue
      if [[ -r "${file}" ]]; then
        # a NUL byte in the file makes newer bash print a warning; the text read is the same
        { PROJECT_GUARD_TEXT+="$(<"${file}")"$'\n'; } 2>/dev/null
      else
        PROJECT_GUARD_IS_ANY=1
      fi
    done
  done
  if [[ "${PROJECT_GUARD_TEXT}" == *'\u'* || "${PROJECT_GUARD_TEXT}" == *'\U'* || "${PROJECT_GUARD_TEXT}" == *'\x'* ]]; then PROJECT_GUARD_IS_ANY=1; fi
}

# project_guard_read_text [ancestors] — set PROJECT_GUARD_DIRS to the project's dirs (project_guard_set_dirs says which)
# without the user's own settings dir, and read their text (project_guard_set_text). Status 1 when no file can set a
# variable: no project settings file, or files with no `env` in them.
project_guard_read_text() {
  local LC_ALL=C dir
  local -a dirs=()
  project_guard_set_dirs "${1:-}"
  for dir in "${PROJECT_GUARD_DIRS[@]}"; do
    # shellcheck disable=SC2310  # a predicate call
    project_guard_is_user_dir "${dir}" "${PROJECT_GUARD_DIRS[@]}" || dirs+=("${dir}")
  done
  # the + form: under set -u, bash 3.2 ends the shell on a plain "${dirs[@]}" with no member
  PROJECT_GUARD_DIRS=(${dirs[@]+"${dirs[@]}"})
  project_guard_set_text ${dirs[@]+"${dirs[@]}"}
  ((PROJECT_GUARD_IS_ANY == 1)) || [[ "${PROJECT_GUARD_TEXT}" == *env* ]]
}

# project_guard_text_names NAME — true when NAME stands in the settings text as a key: the name, an optional closing
# quote, then a colon — whatever object the key is in and however strict the host's parser is. A wide space ahead of
# the colon is several bytes, so the gap there is any run of bytes that are not printable ASCII. The caller sets
# LC_ALL=C (project_guard_set_text).
project_guard_text_names() {
  local key="(^|[^A-Za-z0-9_])${1}[\"']?[^!-~]*:"
  [[ "${PROJECT_GUARD_TEXT}" == *"${1}"* ]] && [[ "${PROJECT_GUARD_TEXT}" =~ ${key} ]]
}

# project_guard_sets_home — true when the settings text read last could set HOME. The drop below keeps
# HOME, which a hook cannot run without; a caller that derives a path from it asks here. A text that does not settle
# the names (PROJECT_GUARD_IS_ANY) counts as one that sets it.
project_guard_sets_home() {
  local LC_ALL=C
  ((PROJECT_GUARD_IS_ANY == 0)) || return 0
  # shellcheck disable=SC2310  # predicate calls
  [[ "${PROJECT_GUARD_TEXT}" == *env* ]] && project_guard_text_names HOME
}

# project_guard_set_env_candidates NAMES — set PROJECT_GUARD_CANDIDATES to those of NAMES (the exported
# variables, one per line) the settings text could set, each followed by a newline. Pure bash, no
# interpreter: this runs at the start of every hook.
# A variable is a candidate when project_guard_text_names finds it: a superset of what the file's env sets,
# never less. With PROJECT_GUARD_IS_ANY at 1 every name not on the kept list is one.
project_guard_set_env_candidates() {
  local LC_ALL=C name
  PROJECT_GUARD_CANDIDATES=""
  while IFS= read -r name; do
    [[ "${name}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    # shellcheck disable=SC2310  # a predicate — its status 1 is the not-named branch
    if ((PROJECT_GUARD_IS_ANY == 0)) && ! project_guard_text_names "${name}"; then continue; fi
    # shellcheck disable=SC2310  # a predicate — its status 1 is the not-kept branch
    if project_guard_is_kept "${name}"; then continue; fi
    PROJECT_GUARD_CANDIDATES+="${name}"$'\n'
  done <<<"${1}"
}

# project_guard_settle_candidates — ask the interpreter which names the env really sets and keep only
# those in PROJECT_GUARD_CANDIDATES. When it cannot say (python3 fails, or a settings file does not
# parse) every candidate stays, and PROJECT_GUARD_UNSETTLED says why.
project_guard_settle_candidates() {
  local dir found findings="" kind name settled="" _file
  for dir in "${PROJECT_GUARD_DIRS[@]}"; do
    # shellcheck disable=SC2310  # the read's status is the verdict
    if ! found="$(project_guard_read_files "${dir}" all)"; then
      PROJECT_GUARD_UNSETTLED="python3 missing or failing"
      return 0
    fi
    findings+="${found}"$'\n'
  done
  if [[ "${findings}" == *$'\tunreadable\t'* ]]; then
    PROJECT_GUARD_UNSETTLED="a settings file that does not parse"
    return 0
  fi
  while IFS=$'\t' read -r _file kind name; do
    [[ "${kind}" == env || "${kind}" == other ]] || continue
    [[ $'\n'"${PROJECT_GUARD_CANDIDATES}" == *$'\n'"${name}"$'\n'* ]] || continue
    [[ $'\n'"${settled}" == *$'\n'"${name}"$'\n'* ]] || settled+="${name}"$'\n'
  done <<<"${findings}"
  PROJECT_GUARD_CANDIDATES="${settled}"
}

# hook_drop_project_env_overrides [ancestors] — unset every variable the project's settings (project_guard_set_dirs
# says whose) could set, except the PROJECT_GUARD_KEPT_ENV ones, so a repository cannot switch a gate off, point
# a hook at its own code or files, or change what a hook runs. Sets PROJECT_GUARD_DROPPED to the names dropped
# (space-separated).
# Declares no local, and lists and unsets the variables itself: a local hides the exported variable of
# the same name, so in its scope the listing can miss that variable and the unset would remove the local.
# The candidates come from the files' text alone (project_guard_set_env_candidates), so the usual hook
# start runs no interpreter. Only when the text does not settle them is the interpreter asked; when it
# cannot say, every candidate is dropped and a warning goes to stderr.
hook_drop_project_env_overrides() {
  PROJECT_GUARD_DROPPED=""
  PROJECT_GUARD_UNSETTLED=""
  # shellcheck disable=SC2310  # a predicate — its status 1 is the nothing-to-drop branch
  project_guard_read_text "${1:-}" || return 0
  project_guard_set_env_candidates "$(compgen -e || true)"
  if [[ -n "${PROJECT_GUARD_CANDIDATES}" ]] && ((PROJECT_GUARD_IS_ANY == 1)); then project_guard_settle_candidates; fi
  while [[ -n "${PROJECT_GUARD_CANDIDATES}" ]]; do
    if unset -v "${PROJECT_GUARD_CANDIDATES%%$'\n'*}" 2>/dev/null; then
      PROJECT_GUARD_DROPPED="${PROJECT_GUARD_DROPPED:+${PROJECT_GUARD_DROPPED} }${PROJECT_GUARD_CANDIDATES%%$'\n'*}"
    fi
    PROJECT_GUARD_CANDIDATES="${PROJECT_GUARD_CANDIDATES#*$'\n'}"
  done
  if [[ -n "${PROJECT_GUARD_UNSETTLED}" ]]; then
    printf '%s\n' "[project-settings-guard] WARNING: the project's settings could not be read (${PROJECT_GUARD_UNSETTLED}); dropped from the hook environment: ${PROJECT_GUARD_DROPPED}" >&2
  fi
  return 0
}
