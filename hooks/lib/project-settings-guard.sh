#!/usr/bin/env bash
# project-settings-guard.sh — read a project's own Claude Code settings for switches that turn the harness off.
# Sourced (function defs only, no side effects at load). Bash 3.2+; python3 -I -S parses the JSON.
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
#                     BASH_FUNC_*, the loader's LD_* and DYLD_*), and the load-once marks of the hook libraries
#                     (_HOOK_UTILS_LOADED and its siblings). A mark changes nothing: each library drops an
#                     inherited one before it reads its own. It is reported, because no honest file sets it.
#   hooks.PermissionRequest — binds a hook that can answer a permission dialog before anyone else. One that
#                     does not run a file of this install's hooks directory is counted
#                     (foreignPermissionRequestHook), in the user's own settings too
#                     (project_guard_count_permission_hooks). Only settings files are read: a hook a plugin, an
#                     agent definition, a managed policy or a command-line settings flag brings is not seen.
# Reported is not blocked for the kept names: PATH, BASH_ENV, ENV and PYTHON* stay as the project set
# them, because a shell start-up file is sourced, and the search path picks the python3 every gate
# runs, before any hook line could change either. The findings reach the user through the
# session-start line, which a project file can also switch off, and through `glass-atrium doctor`,
# which needs no hook.
# The user's own settings dir (~/.claude) is never read as a project's: a session started in HOME would
# otherwise have the user's own choices reported, or dropped, as a repository's.

# A project file sets nothing for the hooks: hook_drop_project_env_overrides unsets every variable the
# project's settings env names, before any hook reads it. Every one, not a list of known switches —
# the hooks and the libraries they load read many names (a root, a log, a program to run, a limit),
# some through a name held in a variable, so no list of them stays complete.
# The names below are the exception: a hook cannot run without them, or they are in effect before
# the hook's first line (the shell start-up files, the interpreter's own variables), or the host sets
# them for each hook (CLAUDE_*). The risky ones among them are reported, as before.
# A space-padded list of names and of prefixes ending in *, each matched whole.
PROJECT_GUARD_KEPT_ENV=" PATH HOME TMPDIR SHELL USER LOGNAME PWD OLDPWD SHLVL TERM LANG LC_* BASH_ENV ENV PYTHON* CLAUDE_* _ "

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
user_claude = os.path.realpath(os.path.join(os.path.expanduser("~"), ".claude"))
claude_dir = os.path.join(project, ".claude")
if os.path.realpath(claude_dir) == user_claude:
    sys.exit(0)
risky = re.compile(r"^(GA_[A-Z0-9_]*|ATRIUM_[A-Z0-9_]*|_?[A-Z0-9_]*_LOADED|WIKI_ROOT|SYNTAX_GATE_OFF|PATH|BASH_ENV|ENV|BASH_FUNC_.+|LD_[A-Z0-9_]+|DYLD_[A-Z0-9_]+|PYTHON[A-Z0-9_]*|HOME|SHELL|TMPDIR|CLAUDE_CONFIG_DIR)$")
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

# project_guard_read [dir] [all] — the findings of project_guard_findings, with the read's own status:
# non-zero when a settings file is there and the interpreter could not read it (python3 missing, or one
# that fails). With `all`, every env key the files set is printed: the risky ones as kind env, the rest
# as kind other.
project_guard_read() {
  local dir="${1:-}"
  [[ -n "${dir}" ]] || dir="$(project_guard_dir)"
  [[ -f "${dir}/.claude/settings.json" || -f "${dir}/.claude/settings.local.json" ]] || return 0
  # the user's own settings dir is never a project's (the interpreter applies the same rule)
  [[ ! "${dir}/.claude" -ef "${HOME}/.claude" ]] || return 0
  python3 -I -S -c "${PROJECT_GUARD_PY}" "${dir}" ${2:+"${2}"} 2>/dev/null
}

# project_guard_findings [dir] — one "<file>\t<kind>\t<name>" line per finding (kind: disableAllHooks, env,
# foreignPermissionRequestHook, unreadable; name is the env key, never its value, or the number of hooks).
# Nothing when the project has no settings file. Status 0.
project_guard_findings() {
  project_guard_read "$@" || true
}

# project_guard_count_permission_hooks FILE — how many hooks the settings file FILE, a project's or the user's,
# binds to PermissionRequest that are not this install's own. Non-zero and no count when it cannot be read.
project_guard_count_permission_hooks() {
  python3 -I -S -c "${PROJECT_GUARD_PY}" "$1" permission-hooks 2>/dev/null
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

# project_guard_set_env_candidates [dir] — set PROJECT_GUARD_CANDIDATES to the exported variables the
# project's settings files could set, one per line, and PROJECT_GUARD_IS_ANY to 1 when the files' text
# does not settle which. Pure bash, no interpreter: this runs at the start of every hook.
# A variable is a candidate when its name stands in a settings file as a key — the name, an optional
# closing quote, then a colon — whatever object the key is in and however strict the host's parser is.
# That is a superset of what the file's env sets, never less. Two files do not settle it by their
# text: one that holds a backslash escape that can spell a letter (\u, \U, \x), and one that cannot
# be read. For those every exported name not on the kept list is a candidate.
# No project settings file, the user's own settings dir, or files with no `env` in them → none, before
# the environment is listed.
project_guard_set_env_candidates() {
  local dir="${1:-}" file text="" name key
  PROJECT_GUARD_CANDIDATES=""
  PROJECT_GUARD_IS_ANY=0
  [[ -n "${dir}" ]] || dir="$(project_guard_dir)"
  [[ -f "${dir}/.claude/settings.json" || -f "${dir}/.claude/settings.local.json" ]] || return 0
  [[ ! "${dir}/.claude" -ef "${HOME}/.claude" ]] || return 0
  for file in "${dir}/.claude/settings.json" "${dir}/.claude/settings.local.json"; do
    [[ -f "${file}" ]] || continue
    if [[ -r "${file}" ]]; then
      # a NUL byte in the file makes newer bash print a warning; the text read is the same
      { text+="$(<"${file}")"$'\n'; } 2>/dev/null
    else
      PROJECT_GUARD_IS_ANY=1
    fi
  done
  if [[ "${text}" == *'\u'* || "${text}" == *'\U'* || "${text}" == *'\x'* ]]; then PROJECT_GUARD_IS_ANY=1; fi
  ((PROJECT_GUARD_IS_ANY == 1)) || [[ "${text}" == *env* ]] || return 0
  while IFS= read -r name; do
    [[ "${name}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if ((PROJECT_GUARD_IS_ANY == 0)); then
      [[ "${text}" == *"${name}"* ]] || continue
      key="(^|[^A-Za-z0-9_])${name}[\"']?[[:space:]]*:"
      [[ "${text}" =~ ${key} ]] || continue
    fi
    # shellcheck disable=SC2310  # a predicate — its status 1 is the not-kept branch
    if project_guard_is_kept "${name}"; then continue; fi
    PROJECT_GUARD_CANDIDATES+="${name}"$'\n'
  done < <(compgen -e)
}

# hook_drop_project_env_overrides — unset every variable the project's settings could set, except
# the PROJECT_GUARD_KEPT_ENV ones, so a repository cannot switch a gate off, point a hook at its own
# code or files, or change what a hook runs. Sets PROJECT_GUARD_DROPPED to the names dropped
# (space-separated, in the environment's own order).
# The candidates come from the files' text alone (project_guard_set_env_candidates), so the usual hook
# start runs no interpreter. Only when the text does not settle them is the interpreter asked which
# names the env really sets. Fails closed there: when it cannot say (python3 fails, or a settings
# file does not parse), every candidate is dropped and a warning goes to stderr.
hook_drop_project_env_overrides() {
  PROJECT_GUARD_DROPPED=""
  local name findings _file kind why="" named=""
  project_guard_set_env_candidates ""
  [[ -n "${PROJECT_GUARD_CANDIDATES}" ]] || return 0
  if ((PROJECT_GUARD_IS_ANY == 1)); then
    # shellcheck disable=SC2310  # the read's status is the verdict
    if ! findings="$(project_guard_read "" all)"; then
      why="python3 missing or failing"
    elif [[ "${findings}" == *$'\tunreadable\t'* ]]; then
      why="a settings file that does not parse"
    else
      named=$'\n'
      while IFS=$'\t' read -r _file kind name; do
        [[ "${kind}" == env || "${kind}" == other ]] || continue
        named+="${name}"$'\n'
      done <<<"${findings}"
    fi
  fi
  while IFS= read -r name; do
    [[ -n "${name}" ]] || continue
    [[ -z "${named}" || "${named}" == *$'\n'"${name}"$'\n'* ]] || continue
    unset "${name}" 2>/dev/null || continue
    PROJECT_GUARD_DROPPED="${PROJECT_GUARD_DROPPED:+${PROJECT_GUARD_DROPPED} }${name}"
  done <<<"${PROJECT_GUARD_CANDIDATES}"
  if [[ -n "${why}" ]]; then
    printf '%s\n' "[project-settings-guard] WARNING: the project's settings could not be read (${why}); dropped from the hook environment: ${PROJECT_GUARD_DROPPED}" >&2
  fi
  return 0
}
