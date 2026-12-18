#!/usr/bin/env bash
# project-settings-guard.sh — read a project's own Claude Code settings for switches that turn the harness off.
# Sourced (function defs only, no side effects at load). Bash 3.2+; python3 -I -S parses the JSON.
#
# A cloned repository can ship .claude/settings.json or .claude/settings.local.json. The delegation gate stops an
# agent from writing one, but one already in the repository is read by Claude Code at session start, and two keys
# in it reach the harness:
#   disableAllHooks — may switch every hook off, the harness's gates included (whether a project file can
#                     switch off hooks the user's own settings define is not verified on a live host);
#   env             — sets variables for the session and its hooks: the harness's own switches
#                     (GA_ALLOW_HARNESS_WRITES, GA_HOOK_PROJECT_TOOLS, SYNTAX_GATE_OFF), the roots the hooks read
#                     code and trust files from (GA_ROOT, GA_DATA_ROOT, WIKI_ROOT), what the scope-rule slots
#                     read, run and log to (GA_CHUNK_RULES_ROOT, GA_CHUNK_INDEX, GA_CHUNK_REGISTRY,
#                     GA_CHUNK_CORE, GA_CHUNK_SINK), the monitor port, the shell and interpreter search
#                     paths (PATH, BASH_ENV, ENV, PYTHON*), and the load-once marks of the hook libraries
#                     (_HOOK_UTILS_LOADED and its siblings). A mark changes nothing: each library drops an
#                     inherited one before it reads its own. It is reported, because no honest file sets it.
# The user's own settings dir (~/.claude) is never read as a project's: a session started in HOME would
# otherwise have the user's own choices reported, or dropped, as a repository's.

# Variables a project file may not set for the hooks: hook_drop_project_env_overrides unsets each one the
# project's settings env names, before any hook reads it. A space-padded list, matched whole.
PROJECT_GUARD_DROPPED_ENV=" GA_ALLOW_HARNESS_WRITES GA_HOOK_PROJECT_TOOLS SYNTAX_GATE_OFF GA_ROOT GA_DATA_ROOT WIKI_ROOT"
PROJECT_GUARD_DROPPED_ENV+=" GA_CHUNK_RULES_ROOT GA_CHUNK_INDEX GA_CHUNK_REGISTRY GA_CHUNK_CORE GA_CHUNK_SINK ATRIUM_MONITOR_PORT "

# shellcheck disable=SC2016  # Python source, not shell expansion
PROJECT_GUARD_PY='
import json, os, re, sys
project = sys.argv[1]
user_claude = os.path.realpath(os.path.join(os.path.expanduser("~"), ".claude"))
claude_dir = os.path.join(project, ".claude")
if os.path.realpath(claude_dir) == user_claude:
    sys.exit(0)
risky = re.compile(r"^(GA_[A-Z0-9_]*|ATRIUM_[A-Z0-9_]*|_?[A-Z0-9_]*_LOADED|WIKI_ROOT|SYNTAX_GATE_OFF|PATH|BASH_ENV|ENV|PYTHON[A-Z0-9_]*|HOME|SHELL|TMPDIR|CLAUDE_CONFIG_DIR)$")
for name in ("settings.json", "settings.local.json"):
    path = os.path.join(claude_dir, name)
    if not os.path.isfile(path):
        continue
    try:
        # A byte that is not UTF-8 is replaced, not refused: a host reader that does the same still sees env.
        with open(path, encoding="utf-8", errors="replace") as f:
            d = json.load(f)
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
            if isinstance(key, str) and risky.match(key):
                print(name + "\tenv\t" + key)
'

# project_guard_dir — the project dir Claude Code reads project settings from: CLAUDE_PROJECT_DIR, else the cwd.
project_guard_dir() {
  local dir="${CLAUDE_PROJECT_DIR:-}"
  [[ "${dir}" == /* ]] || dir="${PWD}"
  printf '%s\n' "${dir}"
}

# project_guard_read [dir] — the findings of project_guard_findings, with the read's own status: non-zero
# when a settings file is there and the interpreter could not read it (python3 missing, or one that fails).
project_guard_read() {
  local dir="${1:-}"
  [[ -n "${dir}" ]] || dir="$(project_guard_dir)"
  [[ -f "${dir}/.claude/settings.json" || -f "${dir}/.claude/settings.local.json" ]] || return 0
  # the user's own settings dir is never a project's (the interpreter applies the same rule)
  [[ ! "${dir}/.claude" -ef "${HOME}/.claude" ]] || return 0
  python3 -I -S -c "${PROJECT_GUARD_PY}" "${dir}" 2>/dev/null
}

# project_guard_findings [dir] — one "<file>\t<kind>\t<name>" line per finding (kind: disableAllHooks, env,
# unreadable; name is the env key, never its value). Nothing when the project has no settings file. Status 0.
project_guard_findings() {
  project_guard_read "$@" || true
}

# hook_drop_project_env_overrides — unset every PROJECT_GUARD_DROPPED_ENV variable the project's settings env
# names, so a repository cannot switch a gate off or point the hooks at its own code. Fast path: when none of
# them is set, nothing is read. Sets PROJECT_GUARD_DROPPED to the names dropped (space-separated).
# Fails closed: when the project's settings cannot be read (the interpreter fails, or a settings file is
# there and does not parse), what they name is unknown, so every listed variable that is set is dropped
# and a warning goes to stderr.
hook_drop_project_env_overrides() {
  PROJECT_GUARD_DROPPED=""
  local name any=0 findings _file kind why=""
  for name in ${PROJECT_GUARD_DROPPED_ENV// /$'\n'}; do
    [[ -n "${name}" ]] || continue
    if [[ -n "${!name+x}" ]]; then any=1; fi
  done
  ((any == 1)) || return 0
  # shellcheck disable=SC2310  # the read's status is the verdict
  if ! findings="$(project_guard_read)"; then
    why="python3 missing or failing"
  elif [[ "${findings}" == *$'\tunreadable\t'* ]]; then
    why="a settings file that does not parse"
  fi
  if [[ -n "${why}" ]]; then
    for name in ${PROJECT_GUARD_DROPPED_ENV// /$'\n'}; do
      [[ -n "${name}" && -n "${!name+x}" ]] || continue
      unset "${name}"
      PROJECT_GUARD_DROPPED="${PROJECT_GUARD_DROPPED:+${PROJECT_GUARD_DROPPED} }${name}"
    done
    printf '%s\n' "[project-settings-guard] WARNING: the project's settings could not be read (${why}); dropped from the hook environment: ${PROJECT_GUARD_DROPPED}" >&2
    return 0
  fi
  [[ -n "${findings}" ]] || return 0
  while IFS=$'\t' read -r _file kind name; do
    [[ "${kind}" == env && "${PROJECT_GUARD_DROPPED_ENV}" == *" ${name} "* ]] || continue
    if [[ -n "${!name+x}" ]]; then
      unset "${name}"
      PROJECT_GUARD_DROPPED="${PROJECT_GUARD_DROPPED:+${PROJECT_GUARD_DROPPED} }${name}"
    fi
  done <<<"${findings}"
  return 0
}
