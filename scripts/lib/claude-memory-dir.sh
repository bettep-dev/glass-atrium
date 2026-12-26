#!/usr/bin/env bash
# claude-memory-dir.sh — where Claude Code keeps the memory of the project whose working directory
# is $HOME, and where the progress files go. Sourced, not executable. One derivation for everything
# that writes, reads or names a path there, so no two of them can name two roots.
#
# Bash 3.2+ (macOS stock). No strict mode, no side effects at source time.

# ga_get_claude_memory_dir — the directory, without a trailing slash. The config directory is
# Claude Code's own CLAUDE_CONFIG_DIR when set, else ~/.claude. The project directory is Claude
# Code's encoding of the working directory: $HOME with every '/' as '-' (so it starts with '-').
# A job and a shell that should meet in one directory need the same CLAUDE_CONFIG_DIR.
# Args, for a text that must not spell the home path: $1 = what stands for $HOME, $2 = what stands
# for its encoding.
ga_get_claude_memory_dir() {
  local home="${1:-${HOME}}" project="${2:-}" config
  if [[ -z "${project}" ]]; then
    project="-${HOME#/}"
    project="${project//\//-}"
  fi
  config="${CLAUDE_CONFIG_DIR:-${home}/.claude}"
  printf '%s/projects/%s/memory\n' "${config%/}" "${project}"
}

# ga_get_progress_dir — where the progress-*.md files go: GA_PROGRESS_DIR whole when set, else the
# memory directory. Args as above.
ga_get_progress_dir() {
  if [[ -n "${GA_PROGRESS_DIR:-}" ]]; then
    printf '%s\n' "${GA_PROGRESS_DIR}"
  else
    ga_get_claude_memory_dir "$@"
  fi
}
