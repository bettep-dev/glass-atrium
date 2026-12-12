#!/usr/bin/env bash
# claude-auth-env.sh — read the 0600 headless-auth secrets file so a
# launchd-spawned `claude` inherits CLAUDE_CODE_OAUTH_TOKEN and bypasses the
# GUI-session macOS Keychain OAuth item (unusable from a non-GUI launchd session
# → 401). Sourced, not executable; no side effects beyond the export. Rendered by
# render-claude-auth.sh. Call `claude_auth_load_env` BEFORE any `claude` call;
# absent file → loud WARN + return 0 (keychain fallback), never crash.
# Caller contract: never load in a shell that later STARTS a long-lived server —
# a tmux client that starts the server seeds the server's global env from its own.

# Resolve the secrets file the same way render-claude-auth.sh writes it
# (GA_ROOT-anchored), so the read path and the write path agree on ONE location.
claude_auth_secrets_file() {
  printf '%s\n' "${GA_ROOT:-${HOME}/.glass-atrium}/secrets/claude-auth.env"
}

# Read the secrets file (exporting CLAUDE_CODE_OAUTH_TOKEN) when present; loud WARN to stderr and
# return 0 when absent so the caller continues to the keychain fallback. Idempotent.
# The file is PARSED, never sourced: a dot-source would run any command a planted or hand-edited line
# carried ($(...), backticks, a second statement after ;) in every daemon that loads auth. Only
# KEY=value lines whose key is on the allowlist and whose value is in the token alphabet are
# exported; every other non-blank, non-comment line is skipped with a WARN that names the line number,
# never its text. A file another user owns is not read at all.
# The key list and value alphabet are function locals, not file-scope readonly globals: the lib is
# sourced more than once in one shell (update.sh, preflight), and a second readonly assignment is fatal.
claude_auth_load_env() {
  local secrets_file line key val n=0
  local keys=" CLAUDE_CODE_OAUTH_TOKEN " value_re='^[A-Za-z0-9._~+/=-]+$'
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
      export "${key}=${val}"
    done <"${secrets_file}"
    return 0
  fi
  echo "[claude-auth-env] WARN: secrets file absent (${secrets_file}) — falling back to keychain auth; run the install CLI auth step to enable headless token" >&2
  return 0
}
