#!/usr/bin/env bash
# ga-python.sh — which Python interpreter runs the harness code that imports psycopg, psycopg2 or
# PyYAML. Sourced, not executable. One file for every tree (hooks, autoagent, scripts, lib), like
# path-guard.sh beside it.
#
# The install's python-libs step builds a virtual environment under the runtime root and installs
# the pinned packages there (lib/ga-deps.sh ga_python_env_install). A start that needs one of the
# packages asks ga_python_bin for its interpreter; a start that needs only the standard library
# keeps its own `python3` (the hooks' `python3 -I -S` parse helpers stay as they are).
#
# Flags: the environment's packages load through the site module, so `-I` and `-E -s` keep them and
# `-S` hides them. A start that needs a package never carries `-S`.
#
# Bash 3.2+ (macOS stock). No strict mode, no side effects at source time.

# ga_python_venv_dir — the environment's directory under the HOME-anchored runtime root, the same
# root hooks/hook-utils.sh and hooks/ga_paths.py derive (GA_DATA_ROOT overrides it).
ga_python_venv_dir() {
  printf '%s\n' "${GA_DATA_ROOT:-${HOME}/.glass-atrium}/venv"
}

# ga_python_bin — print the interpreter for a start that imports one of the packages: the
# environment's python3 when that file exists and is executable, else `python3` (an install whose
# packages live in the user site, or a machine with no environment yet). A link whose target is
# gone is not executable, so an environment that lost its base interpreter reads as absent.
ga_python_bin() {
  local py
  py="$(ga_python_venv_dir)/bin/python3"
  if [[ -f "${py}" && -x "${py}" ]]; then
    printf '%s\n' "${py}"
  else
    printf 'python3\n'
  fi
}

# ga_python_run_from_root <python> <argument>… — run one `-c` or `-m` start from `/`. Both put
# the current directory first on the import path, so a module file or a `.dist-info` directory where
# the caller happens to stand would run or answer; `-I` stops that but also hides the user site,
# which some starts must see. Nothing but root writes to `/`. $1 is an absolute path or a name on
# PATH, and no argument may be a relative path. The start's own exit status.
ga_python_run_from_root() {
  (cd / && "$@")
}

# GA_PYTHON_CWD_OFF_PATH — the lines put before an inline program that imports a package and takes
# paths relative to the caller's directory, so it can start neither with `-I` nor from `/`: they take
# the current directory off the import path before the program's first import.
# shellcheck disable=SC2034  # read by the scripts that source this file
GA_PYTHON_CWD_OFF_PATH='import sys
sys.path[:] = [entry for entry in sys.path if entry]
'

# ga_autoagent_python_bin — print the interpreter every autoagent start of daemon_cycle.py and its
# psycopg helpers runs under: AUTOAGENT_PYTHON_BIN when the owner set one (non-empty), else
# ga_python_bin's answer. The cycle driver (autoagent/daemon-cycle.sh), the apply stage it starts
# (autoagent/daemon-apply.sh) and `glass-atrium approve-trial` (lib/ga-daemons.sh) all ask here, so
# one cycle never runs the same module under two interpreters.
ga_autoagent_python_bin() {
  if [[ -n "${AUTOAGENT_PYTHON_BIN:-}" ]]; then
    printf '%s\n' "${AUTOAGENT_PYTHON_BIN}"
  else
    ga_python_bin
  fi
}
