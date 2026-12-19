#!/usr/bin/env bash
# claude-memory-dir.sh — where Claude Code keeps the memory of the project whose working directory
# is $HOME. Sourced, not executable. One derivation for every script that writes or reads there
# (progress-tracker.sh, wiki-daily-compile.sh, wiki-metrics.sh), so a writer and its reader cannot
# name two roots.
#
# Bash 3.2+ (macOS stock). No strict mode, no side effects at source time.

# ga_get_claude_memory_dir — the directory, without a trailing slash. The config directory is
# Claude Code's own CLAUDE_CONFIG_DIR when set, else ~/.claude. The project directory is Claude
# Code's encoding of the working directory: $HOME with every '/' as '-' (so it starts with '-').
# A job and a shell that should meet in one directory need the same CLAUDE_CONFIG_DIR.
ga_get_claude_memory_dir() {
  local project="-${HOME#/}"
  project="${project//\//-}"
  printf '%s/projects/%s/memory\n' "${CLAUDE_CONFIG_DIR:-${HOME}/.claude}" "${project}"
}
