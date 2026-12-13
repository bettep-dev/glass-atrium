#!/usr/bin/env bash
# claude-auth-env.sh — read the 0600 headless-auth secrets file so a
# launchd-spawned `claude` inherits CLAUDE_CODE_OAUTH_TOKEN and bypasses the
# GUI-session macOS Keychain OAuth item (unusable from a non-GUI launchd session
# → 401). Sourced, not executable; no side effects beyond the loaders' own
# variables. The file is rendered by render-claude-auth.sh. A caller that runs
# other programs besides claude loads with `claude_auth_load_token` and wraps
# only the claude call in `claude_auth_run` (the token is never exported);
# `claude_auth_load_env` exports it, for a shell that runs nothing else.
# Absent file → loud WARN + return 0 (keychain fallback), never crash.
# Caller contract: never load in a shell that later STARTS a long-lived server —
# a tmux client that starts the server seeds the server's global env from its own.

# Resolve the secrets file the same way render-claude-auth.sh writes it
# (GA_ROOT-anchored), so the read path and the write path agree on ONE location.
claude_auth_secrets_file() {
  printf '%s\n' "${GA_ROOT:-${HOME}/.glass-atrium}/secrets/claude-auth.env"
}

# Parse the secrets file into _CLAUDE_AUTH_PARSED_TOKEN (a plain, unexported shell variable; empty
# when absent or unreadable); loud WARN to stderr and return 0 when the file is absent so the caller
# continues to the keychain fallback. Shared by both loaders below.
# The file is PARSED, never sourced: a dot-source would run any command a planted or hand-edited line
# carried ($(...), backticks, a second statement after ;) in every daemon that loads auth. Only
# KEY=value lines whose key is on the allowlist and whose value is in the token alphabet are
# taken; every other non-blank, non-comment line is skipped with a WARN that names the line number,
# never its text. A file another user owns is not read at all.
# The key list and value alphabet are function locals, not file-scope readonly globals: the lib is
# sourced more than once in one shell (update.sh, preflight), and a second readonly assignment is fatal.
_claude_auth_parse_file() {
  local secrets_file line key val n=0
  local keys=" CLAUDE_CODE_OAUTH_TOKEN " value_re='^[A-Za-z0-9._~+/=-]+$'
  _CLAUDE_AUTH_PARSED_TOKEN=""
  secrets_file="$(claude_auth_secrets_file)"
  if [[ -f "${secrets_file}" ]]; then
    if [[ ! -O "${secrets_file}" ]]; then
      echo "[claude-auth-env] WARN: secrets file ${secrets_file} is not owned by this user — not read; falling back to keychain auth" >&2
      return 0
    fi
    while IFS= read -r line || [[ -n "${line}" ]]; do
      n=$((n + 1))
      line="${line%$'\r'}"
      case "${line}" in
        '' | '#'*) continue ;;
        *=*) ;;
        *)
          echo "[claude-auth-env] WARN: ${secrets_file} line ${n} is not KEY=value — skipped" >&2
          continue
          ;;
      esac
      key="${line%%=*}"
      val="${line#*=}"
      if [[ "${keys}" != *" ${key} "* ]]; then
        echo "[claude-auth-env] WARN: ${secrets_file} line ${n} sets a key this loader does not take — skipped" >&2
        continue
      fi
      if [[ ! "${val}" =~ ${value_re} ]]; then
        echo "[claude-auth-env] WARN: ${secrets_file} line ${n} has a value outside the token alphabet — skipped; re-run the install CLI auth step" >&2
        continue
      fi
      _CLAUDE_AUTH_PARSED_TOKEN="${val}"
    done <"${secrets_file}"
    return 0
  fi
  echo "[claude-auth-env] WARN: secrets file absent (${secrets_file}) — falling back to keychain auth; run the install CLI auth step to enable headless token" >&2
  return 0
}

# Read the secrets file and EXPORT CLAUDE_CODE_OAUTH_TOKEN, so every later child of this shell inherits
# it. Only for a shell that runs nothing but the claude call, such as a probe subshell; a daemon or
# script that also runs other programs uses claude_auth_load_token + claude_auth_run instead, so the
# token reaches the claude call and nothing else. Idempotent; absent file → WARN, return 0.
claude_auth_load_env() {
  _claude_auth_parse_file
  if [[ -n "${_CLAUDE_AUTH_PARSED_TOKEN}" ]]; then
    export "CLAUDE_CODE_OAUTH_TOKEN=${_CLAUDE_AUTH_PARSED_TOKEN}"
  fi
  unset _CLAUDE_AUTH_PARSED_TOKEN
  return 0
}

# Non-exporting loader: read the secrets file into CLAUDE_AUTH_TOKEN_HELD, a plain shell variable no
# child inherits, and take CLAUDE_CODE_OAUTH_TOKEN out of the environment, so psql, git, curl and every
# other child of the caller run without it. A token the environment already carried (a launchd job's
# own, an operator's export) is held the same way when the file gives none. Pass the token to the one
# command that needs it with claude_auth_run. Absent file → WARN, return 0 (keychain fallback).
claude_auth_load_token() {
  _claude_auth_parse_file
  CLAUDE_AUTH_TOKEN_HELD="${_CLAUDE_AUTH_PARSED_TOKEN:-${CLAUDE_CODE_OAUTH_TOKEN:-}}"
  unset _CLAUDE_AUTH_PARSED_TOKEN CLAUDE_CODE_OAUTH_TOKEN
  return 0
}

# claude_auth_run CMD... — run CMD with the held token (claude_auth_load_token) in its environment
# alone; none held → CMD as is, with no empty token variable. The token stays unexported in this shell.
claude_auth_run() {
  if [[ -n "${CLAUDE_AUTH_TOKEN_HELD:-}" ]]; then
    CLAUDE_CODE_OAUTH_TOKEN="${CLAUDE_AUTH_TOKEN_HELD}" "$@"
  else
    "$@"
  fi
}
