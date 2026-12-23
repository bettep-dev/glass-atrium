# shellcheck shell=bash
# shellcheck disable=SC2154  # shared globals (SETTINGS_JSON/CONFIG_TOML/CONFIG_TOML_EXAMPLE/EXPECTED_HOOK_BINDINGS/DRY_RUN/RE_RENDER) set by ga_init_env in ga-env.sh — unresolvable when linted standalone
# Glass Atrium — config.toml render + settings.json hook wiring domain. Sourced in-process by lib/ga-core.sh; no file-scope strict mode / traps (owned by the entry point).

# Stored hook command forms. Claude Code runs a hook's `command` through a shell, so the string must be one shell
# word. wire_hooks writes the bare absolute path when every ASCII character of it is in the plain set below (the
# form every existing install holds, kept byte-for-byte) and the same path in single quotes otherwise, so a path
# with a space runs as one word. Readers accept four spellings of one path: bare absolute, '~/'-prefixed, and the
# whole command in single or in double quotes.
# shellcheck disable=SC2016  # a jq program, not a shell expansion
GA_HOOK_COMMAND_JQ_DEFS='
  # the whole command as one quoted word → the word, read literally (nothing inside double quotes is expanded);
  # any other value is returned as it is
  def hook_command_unquote:
    if type != "string" or length < 2 then .
    elif (.[0:1] == "\u0027") and (.[-1:] == "\u0027") and ((.[1:-1] | index("\u0027")) == null) then .[1:-1]
    elif (.[0:1] == "\"") and (.[-1:] == "\"") and ((.[1:-1] | index("\"")) == null) then .[1:-1]
    else . end;
  # the path a stored command runs: quotes dropped, else a leading ~ replaced by $home (the caller binds $home)
  def hook_command_path:
    (. // "") as $c
    | ($c | hook_command_unquote) as $u
    | if $u != $c then $u
      elif ($c | type) == "string" and ($c | startswith("~/")) then $home + $c[1:]
      else $c end;'

# "yes" when the shell reads path $1 as one word without quotes, else "no": every ASCII character is a letter,
# a digit or one of _ . / @ % + = : , - (the set Python's shlex.quote leaves bare). A non-ASCII byte is no shell
# syntax and counts as plain, so an install whose bare commands already run is never rewritten. Byte-wise in the
# C locale → the same verdict under any LANG. Always exits 0 (stdout verdict).
is_hook_path_plain() {
  local rest
  rest="$(printf '%s' "$1" | LC_ALL=C tr -d 'A-Za-z0-9_./@%+=:,\200-\377-')"
  if [[ -z "${rest}" && -n "$1" ]]; then
    printf 'yes\n'
  else
    printf 'no\n'
  fi
}

# "yes" when hook path $1 can be stored as a command, else "no". Single quotes carry every character except a
# single quote itself; a control character (newline, tab, ...) is refused with it — the readers are line-based.
# Always exits 0 (stdout verdict).
is_hook_path_storable() {
  local squote="'"
  if [[ -z "$1" || "$1" == *"${squote}"* || "$1" == *[[:cntrl:]]* ]]; then
    printf 'no\n'
  else
    printf 'yes\n'
  fi
}

# The command wire_hooks stores for absolute hook path $1: the path itself when plain, else the path in single
# quotes. The caller has checked is_hook_path_storable.
get_hook_command() {
  # shellcheck disable=SC2310,SC2311,SC2312  # stdout verdict, always exits 0
  if [[ "$(is_hook_path_plain "$1")" == "yes" ]]; then
    printf '%s\n' "$1"
  else
    printf "'%s'\n" "$1"
  fi
}

# settings.json hook-binding query (read-only, D-5) — echo "yes"/"no" for <hook-basename> under <event> (optionally <matcher>); basename compare tolerates the ~/.claude/hooks/ vs absolute prefix.
# Read-ONLY: NEVER writes settings.json (mutation-free doctor contract).
# Matcher-scoped (command-WITHIN-matcher): a non-empty 3rd arg counts only hook-groups whose matcher EQUALS it, tracking each (event, matcher, basename) tuple independently — REQUIRED so one hook binds under two matchers (validate-secret-scan.sh on Write|Edit AND Bash). Absent matcher key ≡ empty-string matcher.
# DF-28 truth-up: the empty-3rd-arg branch is NOT "matcher ignored" — it matches the basename ONLY within the empty/absent-matcher hook-group (a matcher-less registration: SessionStart/SubagentStop groups, advisory-subagent-budget.sh, validate-output.sh — each stored with no matcher key). A hook bound under a NON-empty matcher is deliberately NOT matched by an empty-arg query, mirroring the exact (event, matcher, basename) tuple scoping of the non-empty branch.
# Always exits 0 (stdout verdict, like is_never_touch) so the ERR trap is inert.
# Dispatched events: a row of an event whose dispatcher (HOOK_DISPATCHERS) is bound counts as bound,
# because the dispatcher runs every row of its event whatever config.toml says; the row's own command
# is then deliberately absent (sync_hook_dispatchers). The verdict follows the wiring that is live, not
# the [hooks] dispatch switch, so a switch `wire-hooks` has not applied yet never reads as an unbound
# hook (the doctor reports that state on its own line).
is_hook_bound() {
  # shellcheck disable=SC2310,SC2311,SC2312  # stdout verdicts, always exit 0
  if [[ "$(is_event_dispatched "$1")" == "yes" ]]; then
    printf 'yes\n'
    return 0
  fi
  is_command_bound "$@"
}

# "yes" when event $1 has a dispatcher (HOOK_DISPATCHERS) and SETTINGS_JSON binds it with no matcher,
# else "no". Read-only, always exits 0.
is_event_dispatched() {
  local dispatcher
  dispatcher="$(get_hook_dispatcher "$1")"
  if [[ -z "${dispatcher}" ]]; then
    printf 'no\n'
    return 0
  fi
  is_command_bound "$1" "${dispatcher}" ""
}

# The (event, basename, matcher) lookup behind is_hook_bound, without the dispatch-mode substitution.
is_command_bound() {
  local event="$1" hook="$2" matcher="${3:-}"
  # absent settings.json or jq → "no" (caller surfaces the gap loudly)
  command -v jq >/dev/null 2>&1 || {
    printf 'no\n'
    return 0
  }
  [[ -f "${SETTINGS_JSON}" ]] || {
    printf 'no\n'
    return 0
  }
  local found
  # collect command basenames under the event (matcher-scoped), then match the requested one; jq failure (malformed json) → empty → "no" (loud-fail).
  # hook_command_unquote first: a quoted command ends in a quote, which the basename cut would otherwise keep.
  # --arg everywhere → matcher/event never interpolated into the jq program (injection-safe).
  if [[ -n "${matcher}" ]]; then
    found="$(
      jq -r --arg ev "${event}" --arg m "${matcher}" \
        "${GA_HOOK_COMMAND_JQ_DEFS}"'(.hooks[$ev] // [])[]
           | select((.matcher // "") == $m)
           | (.hooks // [])[]? | .command | hook_command_unquote' \
        -- "${SETTINGS_JSON}" 2>/dev/null \
        | sed 's#.*/##' \
        | grep -Fxq -- "${hook}" && printf 'yes' || printf 'no'
    )"
  else
    found="$(
      # empty-matcher branch: matcher-less registration only ((.matcher // "") == "" matches both an
      # absent matcher key AND an explicit "" — NOT a wildcard over non-empty matcher groups).
      jq -r --arg ev "${event}" \
        "${GA_HOOK_COMMAND_JQ_DEFS}"'(.hooks[$ev] // [])[]
           | select((.matcher // "") == "")
           | (.hooks // [])[]? | .command | hook_command_unquote' \
        -- "${SETTINGS_JSON}" 2>/dev/null \
        | sed 's#.*/##' \
        | grep -Fxq -- "${hook}" && printf 'yes' || printf 'no'
    )"
  fi
  printf '%s\n' "${found}"
}

# Dispatcher basename for event $1 from HOOK_DISPATCHERS (lib/ga-env.sh); nothing when the event has none.
get_hook_dispatcher() {
  local row ev base
  for row in ${HOOK_DISPATCHERS[@]+"${HOOK_DISPATCHERS[@]}"}; do
    IFS=$'\t' read -r ev base <<<"${row}"
    if [[ "${ev}" == "$1" ]]; then
      printf '%s\n' "${base}"
      return 0
    fi
  done
  return 0
}

# "on" when config.toml sets [hooks] dispatch = true, else "off" (absent file, table or key included).
# Read once per process: wire_hooks and the doctor ask it for every binding row.
get_hook_dispatch_mode() {
  if [[ -z "${GA_HOOK_DISPATCH_MODE:-}" ]]; then
    local value=""
    if declare -F atrium_toml_get >/dev/null 2>&1; then
      value="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get '[hooks]' dispatch 2>/dev/null || true)"
    fi
    if [[ "${value}" == "true" ]]; then
      GA_HOOK_DISPATCH_MODE="on"
    else
      GA_HOOK_DISPATCH_MODE="off"
    fi
  fi
  printf '%s\n' "${GA_HOOK_DISPATCH_MODE}"
}

# Drop every Atrium command of event $1 whose basename is one of $2 (newline-separated), under any
# matcher, at COMMAND granularity — a sibling command (user-owned or another Atrium hook) and every
# group key survive; a group the drop emptied goes, and an event key it emptied is pruned (a
# pre-existing empty [] stays). Same contract as reconcile_stale_hook_matchers: atomic (temp + jq
# re-validate + mv, RENDER_TMP trap-swept), lazily backed up (put_dispatch_backup), values passed via
# --arg only, a no-op writes nothing.
# Dropped command count → GA_DROPPED_COMMANDS (a stdout return would put each die in a subshell).
drop_event_hook_commands() {
  local ev="$1" bases_json before after group_before group_after
  GA_DROPPED_COMMANDS=0
  [[ -f "${SETTINGS_JSON}" && -n "$2" ]] || return 0
  bases_json="$(printf '%s\n' "$2" | jq -R . | jq -sc 'map(select(length > 0))')"
  RENDER_TMP="${SETTINGS_JSON}.ga-dispatch.$$"
  jq --arg ev "${ev}" --argjson bases "${bases_json}" --arg home "${HOME}" \
    --arg d1 "${HOME}/.claude/hooks/" --arg d2 "${HOME}/.glass-atrium/hooks/" "${GA_HOOK_COMMAND_JQ_DEFS}"'
    def is_target:
      hook_command_path as $c
      | any($bases[]; ($c == ($d1 + .)) or ($c == ($d2 + .)));
    if (.hooks[$ev] | type) == "array" then
      .hooks[$ev] |= [
        .[]
        | if (type == "object") and ([ (.hooks // [])[]? | .command | is_target ] | any)
          then (
            .hooks = [ (.hooks // [])[]? | select((.command | is_target) | not) ]
            | select((.hooks | length) > 0)
          )
          else . end
      ]
    else . end
  ' -- "${SETTINGS_JSON}" >"${RENDER_TMP}"
  if ! jq -e . -- "${RENDER_TMP}" >/dev/null 2>&1; then
    delete_temp_file "${RENDER_TMP}"
    RENDER_TMP=""
    die "drop_event_hook_commands: edit produced invalid JSON for ${ev} — no mutation occurred"
  fi
  before="$(get_event_command_count "${SETTINGS_JSON}" "${ev}")"
  after="$(get_event_command_count "${RENDER_TMP}" "${ev}")"
  if [[ "${before}" -eq "${after}" ]]; then
    delete_temp_file "${RENDER_TMP}"
    RENDER_TMP=""
    return 0
  fi
  group_before="$(jq --arg ev "${ev}" '(.hooks[$ev] // []) | length' -- "${SETTINGS_JSON}")"
  group_after="$(jq --arg ev "${ev}" '(.hooks[$ev] // []) | length' -- "${RENDER_TMP}")"
  if [[ "${group_after}" -eq 0 && "${group_before}" -gt 0 ]]; then
    local pruned="${SETTINGS_JSON}.ga-dispatch-prune.$$"
    jq --arg ev "${ev}" 'del(.hooks[$ev])' -- "${RENDER_TMP}" >"${pruned}"
    if ! jq -e . -- "${pruned}" >/dev/null 2>&1; then
      delete_temp_file "${pruned}"
      delete_temp_file "${RENDER_TMP}"
      RENDER_TMP=""
      die "drop_event_hook_commands: prune produced invalid JSON for event ${ev} — no mutation occurred"
    fi
    mv -f -- "${pruned}" "${RENDER_TMP}"
  fi
  put_dispatch_backup
  mv -f -- "${RENDER_TMP}" "${SETTINGS_JSON}"
  RENDER_TMP=""
  GA_DROPPED_COMMANDS=$((before - after))
}

# Copy settings.json aside before the dispatch switch's first write of a run; later writes of the same
# run reuse that copy, so one run leaves one image of the file as it was before the switch touched it.
# Distinct suffix from wire_hooks' own backup, like the other reconcile passes. sync_hook_dispatchers
# clears GA_DISPATCH_BACKUP at its start.
put_dispatch_backup() {
  [[ -z "${GA_DISPATCH_BACKUP:-}" ]] || return 0
  GA_DISPATCH_BACKUP="${SETTINGS_JSON}.ga-dispatch-backup.$(date +%Y%m%d-%H%M%S)"
  # a copy an earlier run took within the same second is the older image: kept, never overwritten
  if [[ ! -e "${GA_DISPATCH_BACKUP}" ]]; then
    cp -p -- "${SETTINGS_JSON}" "${GA_DISPATCH_BACKUP}"
    log "sync_hook_dispatchers: backed up settings.json -> ${GA_DISPATCH_BACKUP}"
  fi
}

# Bring the PreToolUse/PostToolUse wiring in line with the dispatch switch (get_hook_dispatch_mode).
#   on  → bind each HOOK_DISPATCHERS dispatcher once, with no matcher, then drop that event's per-hook
#         Atrium commands (every basename its EXPECTED_HOOK_BINDINGS rows name), so no hook runs twice;
#   off → drop the dispatcher commands; the wire loop then binds the rows one by one.
# The dispatcher is bound BEFORE the per-hook commands are dropped, so the gates never go unbound.
# One backup per run, taken before the first write (put_dispatch_backup); a run that changes nothing
# takes none. Counts → GA_DISPATCH_ADDED / GA_DISPATCH_REMOVED (for note_hook_rewire).
sync_hook_dispatchers() {
  GA_DISPATCH_ADDED=0
  GA_DISPATCH_REMOVED=0
  GA_DISPATCH_BACKUP=""
  local mode row ev base binding b_event b_hook names cmd
  mode="$(get_hook_dispatch_mode)"
  for row in ${HOOK_DISPATCHERS[@]+"${HOOK_DISPATCHERS[@]}"}; do
    IFS=$'\t' read -r ev base <<<"${row}"
    if [[ "${mode}" != "on" ]]; then
      drop_event_hook_commands "${ev}" "${base}"
      if [[ "${GA_DROPPED_COMMANDS}" -gt 0 ]]; then
        log "  unwired dispatcher (dispatch off): ${ev} -> ${base}"
        GA_DISPATCH_REMOVED=$((GA_DISPATCH_REMOVED + GA_DROPPED_COMMANDS))
      fi
      continue
    fi
    # shellcheck disable=SC2310,SC2311,SC2312  # stdout verdict, always exits 0
    if [[ "$(is_command_bound "${ev}" "${base}" "")" != "yes" ]]; then
      cmd="$(get_hook_command "${HOME}/.glass-atrium/hooks/${base}")"
      RENDER_TMP="${SETTINGS_JSON}.ga-dispatch-add.$$"
      jq --arg ev "${ev}" --arg c "${cmd}" '
        .hooks //= {}
        | .hooks[$ev] //= []
        | .hooks[$ev] += [ { "hooks": [ { "type": "command", "command": $c } ] } ]
      ' -- "${SETTINGS_JSON}" >"${RENDER_TMP}"
      if ! jq -e . -- "${RENDER_TMP}" >/dev/null 2>&1; then
        delete_temp_file "${RENDER_TMP}"
        RENDER_TMP=""
        die "sync_hook_dispatchers: merge produced invalid JSON for ${ev} -> ${base} — no mutation occurred"
      fi
      put_dispatch_backup
      mv -f -- "${RENDER_TMP}" "${SETTINGS_JSON}"
      RENDER_TMP=""
      log "  wired dispatcher (dispatch on): ${ev} -> ${base}"
      GA_DISPATCH_ADDED=$((GA_DISPATCH_ADDED + 1))
    fi
    names=""
    for binding in "${EXPECTED_HOOK_BINDINGS[@]}"; do
      IFS=$'\t' read -r b_event b_hook _ <<<"${binding}"
      [[ "${b_event}" == "${ev}" ]] && names+="${b_hook}"$'\n'
    done
    drop_event_hook_commands "${ev}" "${names}"
    if [[ "${GA_DROPPED_COMMANDS}" -gt 0 ]]; then
      log "  dropped ${GA_DROPPED_COMMANDS} per-hook ${ev} command(s): ${base} runs them (dispatch on)"
      GA_DISPATCH_REMOVED=$((GA_DISPATCH_REMOVED + GA_DROPPED_COMMANDS))
    fi
  done
}

# config.toml render — expand ONLY the ${HOME} placeholder in config.toml.example (tracked template) into config.toml (git-ignored); every other literal stays verbatim.
# ORDERING CONTRACT (load-bearing): MUST complete BEFORE any render-monitor-env.sh call — that script reads config.toml VERBATIM and validates [paths].monitor_docs_html_root as an EXISTING ABSOLUTE dir (exit 9 on unexpanded ${HOME}), so render-before-validate is mandatory.
# IDEMPOTENT: no-op when config.toml has ZERO unexpanded ${HOME} tokens; --re-render forces a fresh render. Renders the EXAMPLE, never edits a hand-tuned config; a backup is taken first.
# BINARY-PATH RESOLUTION (E1): after expansion, [paths].node_bin/claude_bin are rewritten to the REAL host binaries (resolve_config_binaries; a hardcoded /opt/homebrew/bin/node breaks nvm/fnm), on EVERY render path INCLUDING the idempotency early-return so a re-render never leaves the template default.
# Substitution via awk (NOT sed): sed's replacement interprets `&`/`\`, so a HOME containing them (legal on macOS, e.g. /Users/a&b) would corrupt the config; awk's ENVIRON[] reads byte-for-byte, only the literal ${HOME} token touched.
render_config() {
  [[ -f "${CONFIG_TOML_EXAMPLE}" ]] || die "config template missing: ${CONFIG_TOML_EXAMPLE}"

  # idempotency: existing config with no unexpanded ${HOME} → skip (unless forced).
  # grep -c zero-match trap: `|| true` keeps set -e quiet (grep exit 1 = no match), empty-guard normalizes a blank count to 0 (`grep -c ... || echo 0` would print "0\n0").
  if [[ -f "${CONFIG_TOML}" ]] && ! "${RE_RENDER}"; then
    local unexpanded
    # single-quoted BRE: literal ${HOME} is the grep PATTERN, \$ escapes the BRE anchor — SC2016 intentional.
    # shellcheck disable=SC2016
    unexpanded="$(grep -c '\${HOME}' -- "${CONFIG_TOML}" || true)"
    [[ -z "${unexpanded}" ]] && unexpanded=0
    if [[ "${unexpanded}" -eq 0 ]]; then
      log "render_config: ${CONFIG_TOML} already fully expanded — skip \${HOME} expansion (use --re-render to force)"
      # E1: binary-path resolution MUST run on this early-return too, else a re-render leaves node_bin/claude_bin at the template default
      repair_config_binaries
      return 0
    fi
    log "render_config: ${CONFIG_TOML} has ${unexpanded} unexpanded \${HOME} line(s) — re-rendering"
  fi

  if "${DRY_RUN}"; then
    log "dry-run: would render ${CONFIG_TOML_EXAMPLE} -> ${CONFIG_TOML} (\${HOME}=${HOME})"
    return 0
  fi

  # back up an existing (possibly hand-tuned) config before overwriting it.
  if [[ -f "${CONFIG_TOML}" ]]; then
    local backup
    backup="${CONFIG_TOML}.ga-backup.$(date +%Y%m%d-%H%M%S)"
    cp -p -- "${CONFIG_TOML}" "${backup}"
    log "render_config: backed up existing config -> ${backup}"
  fi

  mkdir -p -- "$(dirname -- "${CONFIG_TOML}")"

  # atomic write: render to a temp then mv over the target (never a half file); RENDER_TMP-tracked so an INT/TERM during the awk>tmp is trap-swept (F-7).
  RENDER_TMP="${CONFIG_TOML}.ga-render.$$"
  # awk replaces the literal ${HOME} with ENVIRON["GA_RENDER_HOME"] byte-for-byte (no `&`/`\` interpretation, unlike sed); the token is a fixed internal constant → safe via -v, HOME (untrusted charset) goes through ENVIRON[] only.
  GA_RENDER_HOME="${HOME}" awk -v tok='${HOME}' '
    {
      line = $0
      out = ""
      while ((p = index(line, tok)) > 0) {
        out = out substr(line, 1, p - 1) ENVIRON["GA_RENDER_HOME"]
        line = substr(line, p + length(tok))
      }
      print out line
    }
  ' "${CONFIG_TOML_EXAMPLE}" >"${RENDER_TMP}"

  # post-render assertion: zero unexpanded ${HOME} must remain (loud-fail).
  local remain
  # single-quoted BRE (literal ${HOME} token, not a shell expansion).
  # shellcheck disable=SC2016
  remain="$(grep -c '\${HOME}' -- "${RENDER_TMP}" || true)"
  [[ -z "${remain}" ]] && remain=0
  if [[ "${remain}" -ne 0 ]]; then
    delete_temp_file "${RENDER_TMP}"
    RENDER_TMP=""
    die "render_config: ${remain} \${HOME} token(s) survived render — aborting (template malformed?)"
  fi

  mv -f -- "${RENDER_TMP}" "${CONFIG_TOML}"
  RENDER_TMP=""
  log "render_config: rendered ${CONFIG_TOML} (\${HOME} expanded)"

  # E1: resolve host-real node_bin/claude_bin into the freshly-rendered [paths] (DRY_RUN already returned above → real render only).
  resolve_config_binaries
}

# repair_config_binaries — the [paths] binary repair of an existing config and nothing else: the `repair-config-binaries`
# entry (the update's and the doctor's) and render_config's expanded-config branch; it never reaches the template render.
# Honours DRY_RUN, which resolve_config_binaries does not read.
repair_config_binaries() {
  if "${DRY_RUN}"; then
    log "dry-run: would resolve absolute node_bin/claude_bin in ${CONFIG_TOML}"
    return 0
  fi
  resolve_config_binaries existing
}

# E1 binary-path resolver helpers (Stepdown: callees of render_config).
# ga_resolve_bin — echo a binary's absolute path in its upgrade-surviving form, macOS-portable (no GNU realpath / readlink -f); the basename is never dereferenced.
# The containing dir is canonicalized physically (an fnm per-shell symlink dir dies with its shell, its target does not) — unless that lands in a Homebrew Cellar: then the given version-free dir is kept and a Cellar path moves to its opt twin (atrium_get_stable_bin). Returns 1 when the dir is absent.
ga_resolve_bin() {
  local p="$1" dir
  [[ -n "${p}" ]] || return 1
  dir="$(cd -P -- "$(dirname -- "${p}")" >/dev/null 2>&1 && pwd -P)" || return 1
  if [[ "${dir}/" == */Cellar/* ]]; then
    dir="$(cd -L -- "$(dirname -- "${p}")" >/dev/null 2>&1 && pwd -L)" || return 1
  fi
  atrium_get_stable_bin "${dir}/$(basename -- "${p}")"
}

# resolve_config_binaries [existing] — rewrite [paths].node_bin/claude_bin in CONFIG_TOML (get_config_bin picks each value; `existing` = an already-rendered config, whose working values are kept).
# Idempotent + atomic (temp + mv, RENDER_TMP-tracked for the trap sweep); an unchanged result writes nothing, a change to an existing config is backed up first; a missing claude_bin line (older configs) is INSERTED after node_bin, a present one replaced.
# No value for node_bin leaves its line untouched (loud log, never a blank value); never replaces a non-empty config with an empty file.
resolve_config_binaries() {
  local mode="${1:-template}"
  [[ -f "${CONFIG_TOML}" ]] || return 0

  local node_src claude_src node_bin claude_bin node_was claude_was
  node_was="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get '[paths]' node_bin)"
  claude_was="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get '[paths]' claude_bin)"
  node_src="$(command -v node 2>/dev/null || true)"
  claude_src="$(command -v claude 2>/dev/null || true)"
  # native-installer location when claude is not yet on PATH (~/.local/bin/claude).
  [[ -n "${claude_src}" ]] || claude_src="${HOME}/.local/bin/claude"
  # shellcheck disable=SC2311  # get_config_bin degrades every failure to a fallback value on stdout
  node_bin="$(get_config_bin node_bin "${node_src}" "${mode}")"
  [[ -n "${node_bin}" ]] || log "resolve_config_binaries: node not on PATH — leaving existing node_bin untouched"
  # shellcheck disable=SC2311  # as above
  claude_bin="$(get_config_bin claude_bin "${claude_src}" "${mode}")"

  # claude_bin line already present? older configs lack it → insert vs replace.
  # grep -c zero-match trap: `|| true` keeps set -e quiet, empty-guard normalizes to 0.
  local has_claude
  has_claude="$(grep -c '^[[:space:]]*claude_bin[[:space:]]*=' -- "${CONFIG_TOML}" || true)"
  [[ -z "${has_claude}" ]] && has_claude=0

  # RENDER_TMP-tracked so an INT/TERM during the awk>tmp is trap-swept.
  RENDER_TMP="${CONFIG_TOML}.ga-bin.$$"
  # awk rewrite, table-scoped to [paths]: only node_bin/claude_bin touched — a non-empty var replaces its line, an empty var preserves it; has_claude==0 inserts claude_bin after node_bin.
  awk -v node_bin="${node_bin}" -v claude_bin="${claude_bin}" -v has_claude="${has_claude}" '
    /^[[:space:]]*\[/ {
      hdr = $0
      gsub(/[[:space:]]/, "", hdr)
      in_paths = (hdr == "[paths]")
      print
      next
    }
    in_paths && $0 ~ /^[[:space:]]*node_bin[[:space:]]*=/ {
      if (node_bin != "") { print "node_bin = \"" node_bin "\"" } else { print }
      if (has_claude == 0 && claude_bin != "") { print "claude_bin = \"" claude_bin "\"" }
      next
    }
    in_paths && $0 ~ /^[[:space:]]*claude_bin[[:space:]]*=/ {
      if (claude_bin != "") { print "claude_bin = \"" claude_bin "\"" } else { print }
      next
    }
    { print }
  ' "${CONFIG_TOML}" >"${RENDER_TMP}"

  # guard: never replace a non-empty config with an empty file (awk catastrophe).
  if [[ ! -s "${RENDER_TMP}" ]]; then
    delete_temp_file "${RENDER_TMP}"
    RENDER_TMP=""
    die "resolve_config_binaries: rewrite produced an empty ${CONFIG_TOML} — aborting"
  fi
  if cmp -s -- "${RENDER_TMP}" "${CONFIG_TOML}"; then
    delete_temp_file "${RENDER_TMP}"
    RENDER_TMP=""
    log "resolve_config_binaries: node_bin/claude_bin already current"
    return 0
  fi
  # an existing config may be hand-tuned → safety copy before the rewrite (a fresh render already took one)
  if [[ "${mode}" == "existing" ]]; then
    local backup
    backup="${CONFIG_TOML}.ga-backup.$(date +%Y%m%d-%H%M%S)"
    cp -p -- "${CONFIG_TOML}" "${backup}"
    log "render_config: backed up existing config -> ${backup}"
  fi

  mv -f -- "${RENDER_TMP}" "${CONFIG_TOML}"
  RENDER_TMP=""
  # one line per key that moved, read back from the written file, old value to new — the update log carries these
  node_bin="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get '[paths]' node_bin)"
  claude_bin="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get '[paths]' claude_bin)"
  [[ "${node_bin}" == "${node_was}" ]] || log "resolve_config_binaries: node_bin ${node_was:-<absent>} -> ${node_bin}"
  [[ "${claude_bin}" == "${claude_was}" ]] || log "resolve_config_binaries: claude_bin ${claude_was:-<absent>} -> ${claude_bin}"
}

# get_config_bin <key> <path source> <mode> — the value resolve_config_binaries writes for one [paths] key:
# on an `existing` config an executable current value in its stable form (never swapped for a different
# PATH binary); otherwise the PATH source through ga_resolve_bin; empty = no source, leave the line as is.
# Intended: "executable" is the doctor's own test (launchd_node_bin_probe) — a regular file with the x bit, the only
# value the launchd jobs can run — so a directory, a non-executable file or a missing path is replaced from PATH.
# --re-render is the owner's explicit reset to the template (backup taken): it calls this in template mode, so no
# current value is kept and a node absent from PATH leaves the template's line.
get_config_bin() {
  local key="$1" src="$2" mode="$3" current=""
  if [[ "${mode}" == "existing" ]]; then
    current="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get '[paths]' "${key}")"
    if [[ -f "${current}" && -x "${current}" ]]; then
      atrium_get_stable_bin "${current}"
      return 0
    fi
  fi
  [[ -n "${src}" ]] || return 0
  # an unresolvable dir degrades to the PATH-absolute source instead of aborting
  # shellcheck disable=SC2310,SC2311
  ga_resolve_bin "${src}" 2>/dev/null || printf '%s\n' "${src}"
}

# monitor/.env ← config.toml (timezone, schedules, remote access) on every install; after the DB bootstrap
# that creates the file, before the monitor build. The renderer accepts only an existing docs root, and the
# monitor creates that dir on first write → created here so a fresh install renders.
render_monitor_env() {
  local docs_root
  if "${DRY_RUN}"; then
    log "dry-run: would render ${GA_ROOT}/monitor/.env from ${CONFIG_TOML}"
    return 0
  fi
  docs_root="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get '[paths]' 'monitor_docs_html_root')"
  if [[ "${docs_root}" == /* ]]; then mkdir -p -- "${docs_root}"; fi
  # shellcheck disable=SC2310  # verdict branched on — a failed render aborts the install by name
  (export GA_ROOT ATRIUM_CONFIG_TOML="${CONFIG_TOML}" && ga_remote_render_env) \
    || die "monitor env render failed (scripts/render-monitor-env.sh) — fix config.toml, then re-run install"
  log "monitor/.env rendered from ${CONFIG_TOML}"
}

# wire repoint primitive: migrate old-dir hook commands to the new dir, and quote a bare command the shell would split.
# WHY: an established install wired hooks under ${HOME}/.claude/hooks/<hook>; after the command-template repoint (wire_hooks now emits ${HOME}/.glass-atrium/hooks) is_hook_bound() still matches those stale bindings BY BASENAME, so the add-loop would treat them as already-wired and SKIP → silent no-op. This pass REWRITES every command under the OLD Atrium dir to the NEW one (basename + suffix preserved) before the idempotency check runs.
# QUOTING (same reason, same pass): a bare command under a hooks path that is not plain (is_hook_path_plain) is split or expanded by the shell — under a path with a space it never ran — yet is_hook_bound matches it by basename and the add-loop would skip it. Such a command is rewritten to the quoted form get_hook_command writes. Only a bare absolute `<new dir><plain basename>` is touched: a '~/' or already quoted command runs as it is, and a command carrying arguments is not this pass's to re-quote. Under a plain hooks path this rule never fires, so an existing install's new-dir commands stay byte-for-byte.
# DATA-SAFETY (same "only Atrium commands" property as unwire_hooks): only a command whose path (hook_command_path) startswith ${HOME}/.claude/hooks/, or is exactly the bare new-dir command above, is rewritten — a foreign user hook at any other path is preserved byte-for-byte. MERGE (every other key flows through `.`), ATOMIC (temp + jq-revalidate + mv, RENDER_TMP trap-swept), BACKED-UP (lazy, distinct suffix so it never clobbers wire_hooks' own backup), injection-safe (--arg everywhere → no path value reaches the jq program text). The count and the rewrite share one jq def, so a run with nothing to change writes nothing.
rewrite_hook_paths() {
  local old_dir="${HOME}/.claude/hooks/"
  local new_dir="${HOME}/.glass-atrium/hooks/"
  local quote="false"
  # shellcheck disable=SC2310,SC2311,SC2312  # stdout verdict, always exits 0
  [[ "$(is_hook_path_plain "${new_dir}")" == "yes" ]] || quote="true"

  # repoint: the command this pass stores for a command value; unchanged when it is not this pass's to touch.
  # A rewritten command takes the form get_hook_command writes — quoted when $quote and the part after the
  # dir is a plain basename; a suffix that is more than a basename keeps the bare form it had.
  # shellcheck disable=SC2016  # a jq program, not a shell expansion
  local repoint_defs="${GA_HOOK_COMMAND_JQ_DEFS}"'
    # a non-empty run of the plain set of is_hook_path_plain, less "/" (codepoints, no regex: a jq built without one still runs this)
    def is_plain_basename:
      ("_.@%+=:,-" | explode) as $marks
      | length > 0
        and (explode | all(.[]; . as $ch
          | ($ch >= 48 and $ch <= 57) or ($ch >= 65 and $ch <= 90) or ($ch >= 97 and $ch <= 122) or any($marks[]; . == $ch)));
    def stored($rest):
      if $quote and ($rest | is_plain_basename) then "\u0027" + $new + $rest + "\u0027" else $new + $rest end;
    def repoint:
      . as $c
      | ($c | hook_command_path) as $abs
      | if ($abs | startswith($old)) then stored($abs[($old | length):])
        elif $quote and ($c == $abs) and ($abs | startswith($new)) and ($abs[($new | length):] | is_plain_basename)
        then stored($abs[($new | length):])
        else $c end;'

  # count commands this pass would change; jq failure (malformed json already ruled out by the caller) → 0 → clean no-op.
  local pending
  pending="$(
    jq -r --arg old "${old_dir}" --arg new "${new_dir}" --arg home "${HOME}" --argjson quote "${quote}" "${repoint_defs}"'
      [ (.hooks // {}) | to_entries[] | .value[]? | (.hooks // [])[]? | .command
        | select(type == "string") | select(repoint != .) ] | length
    ' -- "${SETTINGS_JSON}" 2>/dev/null || printf '0'
  )"
  [[ -z "${pending}" ]] && pending=0
  if [[ "${pending}" -eq 0 ]]; then
    return 0
  fi

  # back up ONCE before the rewrite — distinct suffix from wire_hooks' backup so a same-second wire backup cannot overwrite this pre-rewrite image.
  local backup
  backup="${SETTINGS_JSON}.ga-repoint-backup.$(date +%Y%m%d-%H%M%S)"
  cp -p -- "${SETTINGS_JSON}" "${backup}"
  log "rewrite_hook_paths: backed up settings.json -> ${backup}"

  RENDER_TMP="${SETTINGS_JSON}.ga-repoint.$$"
  jq --arg old "${old_dir}" --arg new "${new_dir}" --arg home "${HOME}" --argjson quote "${quote}" "${repoint_defs}"'
    if (.hooks | type) == "object" then
      .hooks |= map_values(
        if type == "array" then
          map(
            if (.hooks | type) == "array" then
              .hooks |= map(
                if (.command | type) == "string" then .command |= repoint else . end
              )
            else . end
          )
        else . end
      )
    else . end
  ' -- "${SETTINGS_JSON}" >"${RENDER_TMP}"

  if ! jq -e . -- "${RENDER_TMP}" >/dev/null 2>&1; then
    delete_temp_file "${RENDER_TMP}"
    RENDER_TMP=""
    die "rewrite_hook_paths: repoint produced invalid JSON — backup preserved at ${backup}"
  fi
  mv -f -- "${RENDER_TMP}" "${SETTINGS_JSON}"
  RENDER_TMP=""
  if [[ "${quote}" == "true" ]]; then
    log "rewrite_hook_paths: rewrote ${pending} hook command(s) to the quoted '${new_dir}<hook>' form — the shell splits a bare command under this path; start a NEW session to activate them (backup: ${backup})"
  else
    log "rewrite_hook_paths: repointed ${pending} hook command(s) ${old_dir} -> ${new_dir} (backup: ${backup})"
  fi
}

# Live Atrium-owned settings.json bindings as event<US>basename<US>matcher keys, sorted unique — a command under
# either Atrium hooks dir; a foreign user hook is never listed. Basename via split("/")|last (never a regex — a $HOME
# with metachars stays byte-safe); quotes and a leading '~' normalized by hook_command_path, mirroring retire_hook_binding.
# Empty on a malformed settings.json or a jq failure (callers treat empty as "nothing bound"). Read-only.
get_live_hook_bindings() {
  # shellcheck disable=SC2312  # a jq failure yields empty output by design (see above)
  jq -r --arg home "${HOME}" \
    --arg d1 "${HOME}/.claude/hooks/" --arg d2 "${HOME}/.glass-atrium/hooks/" "${GA_HOOK_COMMAND_JQ_DEFS}"'
    (.hooks // {}) | to_entries[]
    | select((.value | type) == "array")
    | .key as $ev
    | .value[]
    | ((.matcher // "") | tostring) as $m
    | (.hooks // [])[]?
    | select((.command | type) == "string")
    | (.command | hook_command_path)
    | select(startswith($d1) or startswith($d2))
    | [ $ev, (split("/") | last), $m ] | join("\u001f")
  ' -- "${SETTINGS_JSON}" 2>/dev/null | sort -u || printf ''
}

# EXPECTED_HOOK_BINDING_OPTIONS rows, one per line; nothing for an empty table (bash 3.2 nounset-safe expansion).
get_expected_binding_option_rows() {
  local row
  for row in ${EXPECTED_HOOK_BINDING_OPTIONS[@]+"${EXPECTED_HOOK_BINDING_OPTIONS[@]}"}; do
    printf '%s\n' "${row}"
  done
}

# Declared options JSON object for ($1 event, $2 basename); `{}` when no row declares any.
get_binding_options() {
  local rows event hook options
  rows="$(get_expected_binding_option_rows)"
  while IFS=$'\t' read -r event hook options; do
    if [[ "${event}" == "$1" && "${hook}" == "$2" ]]; then
      printf '%s\n' "${options}"
      return 0
    fi
  done <<<"${rows}"
  printf '{}\n'
}

# jq defs the binding-option drift reader and its repairer share → both pick the same Atrium commands of $base, the
# command path (hook_command_path) under either Atrium hooks dir; the caller binds $home, $d1, $d2 and $base
# shellcheck disable=SC2016  # a jq program, not a shell expansion
GA_BINDING_OPTION_JQ_DEFS="${GA_HOOK_COMMAND_JQ_DEFS}"'
  def is_target:
    hook_command_path
    | (. == ($d1 + $base)) or (. == ($d2 + $base));
  def is_target_command: type == "object" and (.command | type) == "string" and (.command | is_target);'

# Declared option keys ($4) that differ on the Atrium commands of ($2 event, $3 basename) in settings file $1:
# one `matcher<US>key<US>live-JSON` line each (live `null` = absent). An undeclared key is never read. Read-only.
get_binding_option_drift() {
  jq -r --arg ev "$2" --arg base "$3" --argjson o "$4" --arg home "${HOME}" \
    --arg d1 "${HOME}/.claude/hooks/" --arg d2 "${HOME}/.glass-atrium/hooks/" "${GA_BINDING_OPTION_JQ_DEFS}"'
    (.hooks[$ev] // []) | select(type == "array") | .[] | select(type == "object")
    | ((.matcher // "") | tostring) as $m
    | (.hooks // []) | select(type == "array") | .[]
    | select(is_target_command)
    | . as $cmd
    | $o | to_entries[]
    | select($cmd[.key] != .value)
    | [ $m, .key, ($cmd[.key] | tojson) ] | join("\u001f")
  ' -- "$1"
}

# wire reconcile primitive: DROP a stale-matcher binding left behind by a matcher change.
# WHY: the wire loop is ADD-ONLY — is_hook_bound is (event, matcher, basename)-scoped, so when a hook's EXPECTED_HOOK_BINDINGS matcher CHANGES (validate-pre-write-raw.sh Write -> Write|Edit) the new row is ADDED while the OLD-matcher row survives → the hook DOUBLE-FIRES on every matching tool call. This pass removes every Atrium binding whose (event, basename) IS expected but whose matcher is NOT.
# NARROW predicate (deliberate): an (event, basename) pair with NO expected row at all is a RETIRED or hand-wired hook and is LEFT ALONE — that surface belongs to retire_hook_binding, and unwire_hooks documents that surplus Atrium bindings legitimately exist. A sibling row whose matcher IS expected survives untouched (validate-secret-scan.sh legitimately holds TWO matcher rows under PreToolUse).
# COMMAND granularity (matches is_hook_bound's (event, matcher, basename) scope): the drop unit is the COMMAND, never the hook-group OBJECT. A CONSOLIDATED group — several commands under ONE matcher, the idiomatic Claude Code shape — would otherwise lose every sibling command, so the filter assigns INTO the group's command list (matcher and every other group key survive) and removes the group only when its own drop emptied it.
# DATA-SAFETY (same "only Atrium commands" property as retire_hook_binding): a command is Atrium-owned only when its path (hook_command_path: quotes dropped, a leading '~' normalized) resolves under ${HOME}/.claude/hooks/ or ${HOME}/.glass-atrium/hooks/ — a foreign user hook at any other path is neither a match TARGET nor collateral, because a non-target command inside a matched group is preserved too. MERGE (every other key flows through `.`), ATOMIC (temp + jq-revalidate + mv, RENDER_TMP trap-swept), BACKED-UP (lazy, distinct suffix so it never clobbers wire_hooks' own backup), KEY-PRUNE symmetry, injection-safe (--arg everywhere), IDEMPOTENT (a re-run drops nothing).
reconcile_stale_hook_matchers() {
  # Caller transfer of the drop count, by NAMESPACE GLOBAL rather than a stdout return. The two
  # candidates are not equivalent here: a stdout return forces the sole caller to invoke this in a
  # command substitution, which is a SUBSHELL — and every `die` in the loop below would then kill
  # only that subshell while wire_hooks sailed on past a settings.json it had refused to write.
  # Reset on ENTRY so a return-0 short-circuit reports zero rather than the previous run's count.
  GA_REWIRE_REMOVED=0
  [[ -f "${SETTINGS_JSON}" ]] || return 0

  # expected (event, basename, matcher) key set + its (event, basename) projection.
  # US (\x1f) joined, NOT tab: tab is IFS WHITESPACE, so a trailing tab collapses and an empty matcher field would vanish on read-back.
  local expected="" expected_pair="" binding event hook matcher
  for binding in "${EXPECTED_HOOK_BINDINGS[@]}"; do
    IFS=$'\t' read -r event hook matcher <<<"${binding}"
    expected+="${event}"$'\x1f'"${hook}"$'\x1f'"${matcher}"$'\n'
    expected_pair+="${event}"$'\x1f'"${hook}"$'\n'
  done

  local live
  live="$(get_live_hook_bindings)"
  [[ -n "${live}" ]] || return 0

  # stale = the basename IS expected under this event, but THIS matcher is not.
  local key drop=""
  while IFS= read -r key; do
    [[ -n "${key}" ]] || continue
    grep -Fxq -- "${key%$'\x1f'*}" <<<"${expected_pair}" || continue
    grep -Fxq -- "${key}" <<<"${expected}" && continue
    drop+="${key}"$'\n'
  done <<<"${live}"
  [[ -n "${drop}" ]] || return 0

  local backup="" removed=0 ev base m before after group_before group_after
  while IFS= read -r key; do
    [[ -n "${key}" ]] || continue
    # US-split: a NON-whitespace IFS keeps an empty matcher a real (empty) field.
    IFS=$'\x1f' read -r ev base m <<<"${key}"

    # DROP the stale COMMAND from every hook-group under this event that BOTH carries the stale matcher AND holds the exact wire command for this basename in either Atrium dir. A sibling matcher row, a foreign path, a different basename — and every SIBLING COMMAND inside the matched group — all fail the command predicate and are preserved. The group object is removed only when this drop left its command list empty.
    RENDER_TMP="${SETTINGS_JSON}.ga-stale.$$"
    jq --arg ev "${ev}" --arg m "${m}" --arg base "${base}" --arg home "${HOME}" \
      --arg d1 "${HOME}/.claude/hooks/" --arg d2 "${HOME}/.glass-atrium/hooks/" "${GA_HOOK_COMMAND_JQ_DEFS}"'
      def is_target:
        hook_command_path
        | (. == ($d1 + $base)) or (. == ($d2 + $base));
      if (.hooks[$ev] | type) == "array" then
        .hooks[$ev] |= [
          .[]
          | if ((.matcher // "") == $m) and ([ (.hooks // [])[]? | .command | is_target ] | any)
            then (
              .hooks = [ (.hooks // [])[]? | select((.command | is_target) | not) ]
              | select((.hooks | length) > 0)
            )
            else . end
        ]
      else . end
    ' -- "${SETTINGS_JSON}" >"${RENDER_TMP}"

    if ! jq -e . -- "${RENDER_TMP}" >/dev/null 2>&1; then
      delete_temp_file "${RENDER_TMP}"
      RENDER_TMP=""
      die "reconcile_stale_hook_matchers: edit produced invalid JSON for ${ev} -> ${base} — backup: ${backup:-(none taken — no mutation occurred)}"
    fi

    # change predicate reads COMMANDS, the unit the filter drops — a group-count read is unchanged by a sibling-preserving drop and would discard this write as a no-op.
    before="$(get_event_command_count "${SETTINGS_JSON}" "${ev}")"
    after="$(get_event_command_count "${RENDER_TMP}" "${ev}")"
    # no change → discard WITHOUT a write/backup (keeps the no-op zero-write property).
    if [[ "${before}" -eq "${after}" ]]; then
      delete_temp_file "${RENDER_TMP}"
      RENDER_TMP=""
      continue
    fi

    # KEY-PRUNE symmetry (mirrors retire_hook_binding): wire_hooks CREATES an event key, so a drop that empties it MUST prune the key; a pre-existing user-owned empty [] (group_before==0) is left alone. GROUP granularity deliberately — the key is empty when no group remains, which a command count cannot express.
    group_before="$(jq --arg ev "${ev}" '(.hooks[$ev] // []) | length' -- "${SETTINGS_JSON}")"
    group_after="$(jq --arg ev "${ev}" '(.hooks[$ev] // []) | length' -- "${RENDER_TMP}")"
    if [[ "${group_after}" -eq 0 && "${group_before}" -gt 0 ]]; then
      local pruned="${SETTINGS_JSON}.ga-stale-prune.$$"
      jq --arg ev "${ev}" 'del(.hooks[$ev])' -- "${RENDER_TMP}" >"${pruned}"
      if ! jq -e . -- "${pruned}" >/dev/null 2>&1; then
        delete_temp_file "${pruned}"
        delete_temp_file "${RENDER_TMP}"
        RENDER_TMP=""
        die "reconcile_stale_hook_matchers: prune produced invalid JSON for event ${ev} — backup: ${backup:-(none taken — no mutation occurred)}"
      fi
      mv -f -- "${pruned}" "${RENDER_TMP}"
    fi

    # lazy backup: taken EXACTLY once, immediately before the first real write. Distinct suffix from wire_hooks' own so a same-second wire backup cannot overwrite this pre-reconcile image.
    if [[ -z "${backup}" ]]; then
      backup="${SETTINGS_JSON}.ga-stale-backup.$(date +%Y%m%d-%H%M%S)"
      cp -p -- "${SETTINGS_JSON}" "${backup}"
      log "reconcile_stale_hook_matchers: backed up settings.json -> ${backup}"
    fi

    mv -f -- "${RENDER_TMP}" "${SETTINGS_JSON}"
    RENDER_TMP=""
    removed=$((removed + before - after))
    # LOUD per drop: the command delta, plus the group verdict, so a consolidated group's surviving siblings are visible in the log rather than implied by a group count.
    log "  dropped stale matcher: ${ev} -> ${base} (matcher=${m:-<none>}) — $((before - after)) command(s), group(s) ${group_before} -> ${group_after}"
  done <<<"${drop}"

  GA_REWIRE_REMOVED="${removed}"
  log "reconcile_stale_hook_matchers: ${removed} stale hook command(s) dropped (backup: ${backup:-none — no mutation})"
}

# wire reconcile primitive: REPAIR declared binding options (EXPECTED_HOOK_BINDING_OPTIONS) that drifted on an
# already-wired command. WHY: the add loop skips a bound basename, so an install wired before its row declared an
# option — or a hand edit that dropped one — would keep the old command object; an asyncRewake binding that lost
# the key runs synchronously and holds the session for the hook's lifetime.
# Only the keys a row declares are compared and set; every other command, group and settings key is the user's
# own and flows through. Lazily backed up, a no-op run writes nothing. Count → GA_REWIRE_REPAIRED (the
# reconcile_stale_hook_matchers caller-transfer reason).
reconcile_hook_binding_options() {
  GA_REWIRE_REPAIRED=0
  [[ -f "${SETTINGS_JSON}" ]] || return 0
  local rows event hook options drift key keys backup="" repaired=0
  rows="$(get_expected_binding_option_rows)"
  while IFS=$'\t' read -r event hook options; do
    [[ -n "${event}" ]] || continue
    drift="$(get_binding_option_drift "${SETTINGS_JSON}" "${event}" "${hook}" "${options}")"
    [[ -n "${drift}" ]] || continue
    if [[ -z "${backup}" ]]; then
      backup="${SETTINGS_JSON}.ga-options-backup.$(date +%Y%m%d-%H%M%S)"
      cp -p -- "${SETTINGS_JSON}" "${backup}"
      log "reconcile_hook_binding_options: backed up settings.json -> ${backup}"
    fi
    put_binding_options "${event}" "${hook}" "${options}" "${backup}"
    keys=""
    while IFS=$'\x1f' read -r _ key _; do
      repaired=$((repaired + 1))
      [[ ",${keys}," == *",${key},"* ]] || keys+="${keys:+,}${key}"
    done <<<"${drift}"
    log "  repaired binding options: ${event} -> ${hook} (${keys})"
  done <<<"${rows}"
  GA_REWIRE_REPAIRED="${repaired}"
}

# Merge the declared options ($3) into every Atrium command of ($1 event, $2 basename) in SETTINGS_JSON; $4 = the
# backup named on failure. Atomic (temp + jq-revalidate + mv, RENDER_TMP trap-swept), injection-safe (--arg).
put_binding_options() {
  RENDER_TMP="${SETTINGS_JSON}.ga-options.$$"
  jq --arg ev "$1" --arg base "$2" --argjson o "$3" --arg home "${HOME}" \
    --arg d1 "${HOME}/.claude/hooks/" --arg d2 "${HOME}/.glass-atrium/hooks/" "${GA_BINDING_OPTION_JQ_DEFS}"'
    if (.hooks[$ev] | type) == "array" then
      .hooks[$ev] |= map(
        if type == "object" and (.hooks | type) == "array"
        then .hooks |= map(if is_target_command then . + $o else . end)
        else . end)
    else . end
  ' -- "${SETTINGS_JSON}" >"${RENDER_TMP}"
  if ! jq -e . -- "${RENDER_TMP}" >/dev/null 2>&1; then
    delete_temp_file "${RENDER_TMP}"
    RENDER_TMP=""
    die "put_binding_options: merge produced invalid JSON for $1 -> $2 — backup: $4"
  fi
  mv -f -- "${RENDER_TMP}" "${SETTINGS_JSON}"
  RENDER_TMP=""
}

# Restart notice + pending marker for a run that CHANGED the hook bindings ($1 added, $2 removed,
# $3 retired, $4 option keys repaired). Claude Code snapshots settings.json bindings at SESSION START, so every change here
# is inert in the sessions already running — a fact nothing in the tree stated before, which left
# the mutation half-applied until the user happened to restart for unrelated reasons.
# CONDITION is the SUM, never `added` alone: a matcher change wires nothing new (added=0) yet drops
# the old-matcher row, and that needs the same restart.
# SILENT on a zero-change run — a notice printed on every update is alarm fatigue, and a marker
# written unconditionally would stop meaning anything.
# The marker is what doctor reads; the log line alone scrolls away with the installer output.
note_hook_rewire() {
  local added="${1:-0}" removed="${2:-0}" retired="${3:-0}" repaired="${4:-0}"
  local changed=$((added + removed + retired + repaired))
  [[ "${changed}" -gt 0 ]] || return 0
  log "  RESTART REQUIRED: ${changed} hook binding change(s) (added ${added}, dropped ${removed}, retired ${retired}, options repaired ${repaired}) — Claude Code snapshots hook bindings at SESSION START, so they are INERT in every already-running session. Start a NEW session to activate them."
  local marker_dir="${GA_DATA_ROOT}/data"
  # TEST-HARNESS SANDBOX GUARD — a bats suite drives the REAL wire path against a sandboxed
  # GA_TARGET_HOME while inheriting the operator's $HOME, so GA_DATA_ROOT falls back to the LIVE
  # ~/.glass-atrium and the marker advertises a rewire of an install nobody wired — doctor then
  # reports it for the whole notice window. REDIRECTED, never skipped: the write stays exercised.
  # A suite that redirects GA_DATA_ROOT itself is already sandboxed → real path kept.
  # Production BEHAVIOUR is unchanged: no BATS_* is set outside a bats run, so the branch is inert.
  if [[ -n "${BATS_TEST_TMPDIR:-${BATS_RUN_TMPDIR:-}}" && "${marker_dir}" == "${HOME}/.glass-atrium/data" ]]; then
    marker_dir="${BATS_TEST_TMPDIR:-${BATS_RUN_TMPDIR}}/ga-rewire-marker"
    log "  rewire marker REDIRECTED to the bats sandbox (GA_DATA_ROOT left at the live default)"
  fi
  local marker="${marker_dir}/hook-rewire-pending"
  mkdir -p -- "${marker_dir}"
  local now
  now="$(date +%s)"
  printf 'epoch=%s\nadded=%s removed=%s retired=%s repaired=%s\n' "${now}" "${added}" "${removed}" "${retired}" "${repaired}" >"${marker}"
  log "  rewire marker written: ${marker} (doctor reports it until the notice window expires)"
}

# command-granularity census for ONE event ($1 = settings file, $2 = event): hook commands summed across every group under it.
# WHY a shared helper: the reconcile change predicate and its removal counter MUST read the SAME unit the filter drops. A group-array length is UNCHANGED by a sibling-preserving drop, so a group-granularity read there would discard the pass's own write and under-report the removal.
get_event_command_count() {
  jq -r --arg ev "$2" '[ (.hooks[$ev] // [])[] | (.hooks // []) | length ] | add // 0' -- "$1"
}

# settings.json hook-binding MERGE (idempotent upsert — owns ONLY the Atrium hook commands, never any other key).
# Upserts each EXPECTED_HOOK_BINDINGS entry under its event with the declared matcher + the "$HOME/.glass-atrium/hooks/<basename>" command (get_hook_command: bare when the path is plain, single-quoted otherwise).
# SAFETY CONTRACT (why this cannot clobber user config):
#   * MERGE not overwrite — the jq transform reads the FULL existing object and only APPENDS a hook-group to one .hooks.<event>; every other key (permissions, env, model, statusLine, user hook entries) flows through `.` unchanged — no key ever deleted, replaced, or reordered.
#   * IDEMPOTENT — is_hook_bound() (basename compare within the event) checked first; an already-present command is a no-op (the 8 pre-wired hooks skip).
#   * RECONCILED — the add loop alone is add-only, so a CHANGED matcher would leave the old-matcher row bound (double-fire); reconcile_stale_hook_matchers drops it after the adds. Scoped to basenames this event expects — a retired or hand-wired Atrium binding is left to retire_hook_binding/unwire_hooks.
#   * ATOMIC — each upsert writes a temp, re-validates with `jq .`, then mv over settings.json (never a half-written file).
#   * BACKED UP — settings.json copied to a timestamped backup before the FIRST mutation; the backup path is printed for rollback.
#   * LOUD-FAIL — absent settings.json → create a minimal {} skeleton (clean install still wires); a malformed (unparseable) settings.json ABORTS rather than risk corrupting user config.
wire_hooks() {
  command -v jq >/dev/null 2>&1 || die "jq required to wire hooks into ${SETTINGS_JSON}"

  # Claude Code runs the stored command through a shell. get_hook_command quotes a path the shell would split, so a
  # hooks path with a space wires and runs; the one path it cannot carry is refused here, before any write, rather
  # than stored as a command that never runs (fail closed).
  local hooks_dir="${HOME}/.glass-atrium/hooks"
  # shellcheck disable=SC2310,SC2311,SC2312  # stdout verdict, always exits 0
  if [[ "$(is_hook_path_storable "${hooks_dir}")" != "yes" ]]; then
    die "wire_hooks: the hooks path '${hooks_dir}' holds a single quote or a control character (newline, tab), which a stored hook command cannot carry, so no hook would run; install under a HOME without one"
  fi

  if "${DRY_RUN}"; then
    log "dry-run: skipping settings.json hook merge (no mutation in staging)"
    return 0
  fi

  # absent settings.json → minimal skeleton so a clean install can still wire.
  if [[ ! -f "${SETTINGS_JSON}" ]]; then
    log "wire_hooks: settings.json absent — creating minimal skeleton ${SETTINGS_JSON}"
    mkdir -p -- "$(dirname -- "${SETTINGS_JSON}")"
    printf '%s\n' '{}' >"${SETTINGS_JSON}"
  fi

  # malformed settings.json → ABORT (never silently corrupt user config).
  if ! jq -e . -- "${SETTINGS_JSON}" >/dev/null 2>&1; then
    die "wire_hooks: ${SETTINGS_JSON} is not valid JSON — refusing to merge (fix or restore it first)"
  fi

  # REPOINT existing bindings BEFORE the idempotency loop: is_hook_bound compares by BASENAME, so an established install still pointing at the OLD ${HOME}/.claude/hooks dir would look "already wired" and be SKIPPED → silent no-op. rewrite_hook_paths migrates old-dir commands to the new dir first so the repoint lands.
  rewrite_hook_paths

  # DISPATCH SWITCH before the add loop: with dispatch on, the dispatcher is bound and is_hook_bound then
  # reports that event's rows as bound (the dispatcher runs them), so the loop adds none of them; with it
  # off, any dispatcher left from an earlier run is dropped first and the loop binds the rows themselves.
  sync_hook_dispatchers

  # back up ONCE before the FIRST mutation — timestamped, user-recoverable; taken lazily (only when a binding is about to be written) so a fully-wired re-run stays a true no-op (zero writes), not an accumulating backup.
  local backup=""

  local binding event hook matcher cmd options added=0 already=0
  for binding in "${EXPECTED_HOOK_BINDINGS[@]}"; do
    IFS=$'\t' read -r event hook matcher <<<"${binding}"
    # command template → in-place ~/.glass-atrium/hooks consumer (the ~/.claude/hooks farm is dropped; hooks fire from the install root); quoted when the path is not plain (get_hook_command).
    cmd="$(get_hook_command "${hooks_dir}/${hook}")"

    # idempotency: already bound under this event+matcher (command-within-matcher compare) → no-op; matcher-scoped so the same hook wires under two matchers (validate-secret-scan.sh on Write|Edit AND Bash) without the first masking the second.
    # is_hook_bound returns 0 by contract (stdout verdict) → masking intentional (SC2311 = the sourced-lib analog of SC2310; no file-scope set -e here).
    # shellcheck disable=SC2310,SC2311,SC2312
    if [[ "$(is_hook_bound "${event}" "${hook}" "${matcher}")" == "yes" ]]; then
      if [[ "$(is_event_dispatched "${event}")" == "yes" ]]; then
        log "  skip (run by $(get_hook_dispatcher "${event}")): ${event} -> ${hook} (matcher=${matcher:-<none>})"
      else
        log "  skip (already wired): ${event} -> ${hook} (matcher=${matcher:-<none>})"
      fi
      already=$((already + 1))
      continue
    fi

    # build the new hook-group object: a matcher key when non-empty, omitted for unmatched events (SessionStart/Stop); the command carries its declared options in the same transform, so a binding is never written without them. --arg everywhere → no command/matcher value interpolated into the jq program (injection-safe). RENDER_TMP-tracked so an INT/TERM during the jq>tmp is trap-swept (F-7).
    options="$(get_binding_options "${event}" "${hook}")"
    RENDER_TMP="${SETTINGS_JSON}.ga-wire.$$"
    if [[ -n "${matcher}" ]]; then
      jq --arg ev "${event}" --arg m "${matcher}" --arg c "${cmd}" --argjson o "${options}" '
        .hooks //= {}
        | .hooks[$ev] //= []
        | .hooks[$ev] += [ { "matcher": $m, "hooks": [ ({ "type": "command", "command": $c } + $o) ] } ]
      ' -- "${SETTINGS_JSON}" >"${RENDER_TMP}"
    else
      jq --arg ev "${event}" --arg c "${cmd}" --argjson o "${options}" '
        .hooks //= {}
        | .hooks[$ev] //= []
        | .hooks[$ev] += [ { "hooks": [ ({ "type": "command", "command": $c } + $o) ] } ]
      ' -- "${SETTINGS_JSON}" >"${RENDER_TMP}"
    fi

    # re-validate the transform output before swapping it in — a malformed temp (jq partial write / disk error) must never replace the live file.
    if ! jq -e . -- "${RENDER_TMP}" >/dev/null 2>&1; then
      delete_temp_file "${RENDER_TMP}"
      RENDER_TMP=""
      die "wire_hooks: merge produced invalid JSON for ${event} -> ${hook} — backup: ${backup:-(none taken — no mutation occurred)}"
    fi

    # lazy backup: take it exactly once, immediately before the FIRST real write.
    if [[ -z "${backup}" ]]; then
      backup="${SETTINGS_JSON}.ga-backup.$(date +%Y%m%d-%H%M%S)"
      cp -p -- "${SETTINGS_JSON}" "${backup}"
      log "wire_hooks: backed up settings.json -> ${backup}"
    fi

    mv -f -- "${RENDER_TMP}" "${SETTINGS_JSON}"
    RENDER_TMP=""
    log "  wired: ${event} -> ${hook} (matcher=${matcher:-<none>})"
    added=$((added + 1))
  done

  # RECONCILE stale matchers AFTER the add loop: the correct binding is already in place, so the hook is never momentarily unbound while the old-matcher row is dropped.
  reconcile_stale_hook_matchers
  # the add loop skips a bound basename, so options declared after its first wire land only here.
  reconcile_hook_binding_options

  log "wire_hooks: ${added} binding(s) added, ${already} already wired (backup: ${backup:-none — no mutation})"
  note_hook_rewire "$((added + ${GA_DISPATCH_ADDED:-0}))" "$((${GA_REWIRE_REMOVED:-0} + ${GA_DISPATCH_REMOVED:-0}))" 0 "${GA_REWIRE_REPAIRED:-0}"
}

# settings.json un-wire (remove ALL Atrium hook bindings).
# Removes EVERY hook-group whose command resolves into EITHER Atrium hooks dir — the legacy farm (~/.claude/hooks) or the in-place consumer (~/.glass-atrium/hooks) — across ALL events. DELIBERATELY independent of EXPECTED_HOOK_BINDINGS: that array lists the install-wired set, but the deployed farm can carry bindings outside it (a user may hand-wire an Atrium hook, or the array may drift), and iterating the array would leave the surplus bound (dead links after uninstall). Both dirs are Atrium-owned (legacy farm removed on uninstall; ~/.glass-atrium/hooks is the release tree the repointed wire template binds), so ANY binding into either is dead and must go; foreign user hooks survive.
# PATH-TOLERANT match (mirrors the doctor check's tilde-vs-absolute tolerance): after hook_command_path drops whole-command quotes or normalizes a leading '~' to $HOME, a command matches on the "$HOME/.claude/hooks/" OR "$HOME/.glass-atrium/hooks/" prefix — the tilde form (what real settings.json stores), the ${HOME}-expanded absolute, and the literal absolute ALL match, while a user hook elsewhere (~/my-hooks/x.sh) is preserved. Basename-independent — keys on the hooks DIR, not the (stale/partial) expected-basename list.
# SAFETY CONTRACT (why this cannot remove user config):
#   * SCOPED removal — a hook-group is deleted ONLY when it holds a command resolving into an Atrium hooks dir; a user's own hook (ANY other path, e.g. ~/my-hooks/x.sh) is never matched, so it survives.
#   * BACKED UP — settings.json copied to a timestamped backup before the FIRST mutation; the backup path is printed for rollback.
#   * ATOMIC — each per-event edit writes a temp, re-validates with `jq .`, then mv over settings.json (never a half-written file).
#   * KEY-PRUNE symmetry — wire_hooks CREATES an event key via `.hooks[$ev] //= []`, so un-wire prunes a key IT emptied (before>0 && after==0) to restore the user's original byte-identically; a pre-existing user-owned empty array (before==0) is left untouched.
#   * INJECTION-SAFE — event/dir/home flow through --arg only; no value is ever interpolated into the jq program.
#   * LOUD-FAIL — a malformed settings.json ABORTS rather than risk corrupting user config; an absent one is a no-op.
#   * IDEMPOTENT — a re-run after a clean un-wire removes nothing.
unwire_hooks() {
  command -v jq >/dev/null 2>&1 || die "jq required to un-wire hooks from ${SETTINGS_JSON}"

  if [[ ! -f "${SETTINGS_JSON}" ]]; then
    log "unwire_hooks: settings.json absent (${SETTINGS_JSON}) — nothing to un-wire"
    return 0
  fi
  if ! jq -e . -- "${SETTINGS_JSON}" >/dev/null 2>&1; then
    die "unwire_hooks: ${SETTINGS_JSON} is not valid JSON — refusing to edit (fix or restore it first)"
  fi

  # DRY_RUN log-and-skip: skip ALL settings.json mutation including the backup cp (itself a write) — a dry-run reports intent only, no edit, no backup.
  if "${DRY_RUN}"; then
    log "dry-run: skipping settings.json un-wire (${SETTINGS_JSON})"
    return 0
  fi

  # back up ONCE before the first mutation — timestamped, user-recoverable.
  local backup
  backup="${SETTINGS_JSON}.ga-backup.$(date +%Y%m%d-%H%M%S)"
  cp -p -- "${SETTINGS_JSON}" "${backup}"
  log "unwire_hooks: backed up settings.json -> ${backup}"

  # Atrium hooks dirs (absolute, current $HOME) — DUAL: the legacy farm (${HOME}/.claude/hooks/) AND the in-place consumer (${HOME}/.glass-atrium/hooks/) the repointed wire template emits. A binding whose command resolves under EITHER is Atrium-owned (matched path-tolerantly — a leading '~' is normalized to $HOME below); foreign user hooks elsewhere survive.
  local hooks_dir="${HOME}/.claude/hooks/"
  local hooks_dir_new="${HOME}/.glass-atrium/hooks/"

  # iterate EVERY event under .hooks (SoT-INDEPENDENT — NOT EXPECTED_HOOK_BINDINGS) so all deployed + future Atrium hooks are covered. Key list is snapshotted from the pre-mutation file; we only ever DELETE keys, so it stays a valid superset as the loop mutates settings.json (a pruned key is never revisited). Non-object/absent .hooks yields no keys (safe no-op).
  local removed=0 event
  # jq output streamed via process substitution → loop stays in the current shell.
  # shellcheck disable=SC2312
  while IFS= read -r event; do
    [[ -n "${event}" ]] || continue

    local tmp
    tmp="${SETTINGS_JSON}.ga-unwire.$$"
    # DROP every hook-group under this event holding a command that resolves into EITHER Atrium dir. into_hooksdir reads the command's path via hook_command_path (whole-command quotes dropped, else a leading '~' normalized to $HOME by string slicing — NEVER regex, so a $HOME with regex/replacement metachars is byte-safe), then tests the "$HOME/.claude/hooks/" AND "$HOME/.glass-atrium/hooks/" prefixes; a user hook at any other path fails both and is preserved. --arg everywhere → injection-safe; editing over an absent/non-array .hooks[event] is a safe no-op (`else .` returns input).
    jq --arg ev "${event}" --arg dir "${hooks_dir}" --arg dir2 "${hooks_dir_new}" --arg home "${HOME}" "${GA_HOOK_COMMAND_JQ_DEFS}"'
      def into_hooksdir:
        hook_command_path
        | (startswith($dir) or startswith($dir2));
      if (.hooks[$ev] | type) == "array" then
        .hooks[$ev] |= map(
          select(
            ([ (.hooks // [])[]? | .command | into_hooksdir ] | any) | not
          )
        )
      else . end
    ' -- "${SETTINGS_JSON}" >"${tmp}"

    if ! jq -e . -- "${tmp}" >/dev/null 2>&1; then
      delete_temp_file "${tmp}"
      die "unwire_hooks: edit produced invalid JSON for event ${event} — backup preserved at ${backup}"
    fi

    # count real removals — group count before/after for this event.
    local before after
    before="$(jq --arg ev "${event}" '(.hooks[$ev] // []) | length' -- "${SETTINGS_JSON}")"
    after="$(jq --arg ev "${event}" '(.hooks[$ev] // []) | length' -- "${tmp}")"

    # symmetric-inverse: wire_hooks CREATES an event key via `.hooks[$ev] //= []`, so un-wire MUST prune the key it just emptied to restore the user's original byte-identically. Guard `before > 0` → only delete a key WE emptied; a pre-existing user-owned empty array (before == 0) is left untouched.
    if [[ "${after}" -eq 0 && "${before}" -gt 0 ]]; then
      local pruned
      pruned="${SETTINGS_JSON}.ga-prune.$$"
      jq --arg ev "${event}" 'del(.hooks[$ev])' -- "${tmp}" >"${pruned}"
      if ! jq -e . -- "${pruned}" >/dev/null 2>&1; then
        delete_temp_file "${pruned}"
        delete_temp_file "${tmp}"
        die "unwire_hooks: prune produced invalid JSON for event ${event} — backup preserved at ${backup}"
      fi
      mv -f -- "${pruned}" "${tmp}"
    fi

    mv -f -- "${tmp}" "${SETTINGS_JSON}"
    local delta=$((before - after))
    if [[ "${delta}" -gt 0 ]]; then
      log "  un-wired: ${event} — ${delta} Atrium binding-group(s) removed"
      removed=$((removed + delta))
    fi
  done < <(jq -r 'if (.hooks | type) == "object" then (.hooks | keys[]) else empty end' -- "${SETTINGS_JSON}")

  log "unwire_hooks: ${removed} Atrium binding-group(s) removed across all events (backup: ${backup})"
}

# settings.json TARGETED hook-binding retirement (#13) — retire the binding for ONE
# specific hook basename, across ALL events. A binding whose hook file is gone still
# points at an absent path, so the hook ERRORS when its event fires. wire_hooks only ADDS
# bindings and unwire_hooks removes ALL of them (too broad when one hook is being
# retired) — this retires EXACTLY that one binding. Its one in-repo caller is the launcher's
# `retire-hook-bindings` subcommand, which passes each positional basename through here; no
# automated flow reaches that subcommand, so the operator drives it. Arg: $1 = hook basename
# (e.g. "foo-hook.sh").
# SCOPE (surgical — narrower than unwire_hooks' remove-ALL): a hook-GROUP is dropped ONLY
# when it holds a command whose path (hook_command_path) EQUALS "$HOME/.claude/hooks/<basename>"
# OR "$HOME/.glass-atrium/hooks/<basename>" — the exact command wire_hooks emitted for
# that basename in EITHER Atrium dir. A same-basename hook at a FOREIGN path, and every
# OTHER Atrium binding, is preserved byte-for-byte.
# SAFETY CONTRACT (same as unwire_hooks): MERGE not overwrite (every other key flows
# through `.`) · ATOMIC (temp + jq-revalidate + mv) · BACKED-UP once, LAZILY, before the
# FIRST real write (a no-op retire stays a true zero-write) · KEY-PRUNE symmetry (prune a
# key WE emptied, leave a pre-existing user-owned empty []) · INJECTION-SAFE (--arg only)
# · LOUD-FAIL on malformed JSON · IDEMPOTENT (a re-run retires nothing) · DRY_RUN skip.
retire_hook_binding() {
  local hook="${1:-}"
  [[ -n "${hook}" ]] || die "retire_hook_binding: a hook basename argument is required"
  command -v jq >/dev/null 2>&1 || die "jq required to retire a hook binding from ${SETTINGS_JSON}"

  if [[ ! -f "${SETTINGS_JSON}" ]]; then
    log "retire_hook_binding: settings.json absent (${SETTINGS_JSON}) — nothing to retire for ${hook}"
    return 0
  fi
  if ! jq -e . -- "${SETTINGS_JSON}" >/dev/null 2>&1; then
    die "retire_hook_binding: ${SETTINGS_JSON} is not valid JSON — refusing to edit (fix or restore it first)"
  fi

  # DRY_RUN log-and-skip: no mutation, no backup (report intent only).
  if "${DRY_RUN}"; then
    log "dry-run: skipping settings.json retire of ${hook} (${SETTINGS_JSON})"
    return 0
  fi

  # Atrium hooks dirs (absolute, current $HOME) — DUAL: the legacy farm AND the in-place
  # consumer the repointed wire template emits; a binding under EITHER is Atrium-owned.
  local hooks_dir="${HOME}/.claude/hooks/"
  local hooks_dir_new="${HOME}/.glass-atrium/hooks/"

  # iterate EVERY event under .hooks; the key list is snapshotted from the pre-mutation
  # file (process sub runs ONCE) and stays a valid superset since we only ever DELETE.
  local backup="" removed=0 event
  # jq output streamed via process substitution → loop stays in the current shell.
  # shellcheck disable=SC2312
  while IFS= read -r event; do
    [[ -n "${event}" ]] || continue

    local tmp
    tmp="${SETTINGS_JSON}.ga-retire.$$"
    # DROP every hook-group under this event whose command path (hook_command_path) EQUALS the
    # exact wire_hooks command for this basename in EITHER Atrium dir. is_target drops whole-command
    # quotes or normalizes a leading '~' to $HOME via string slicing (NEVER regex — a $HOME with metachars stays
    # byte-safe), then exact-matches $dir+$base OR $dir2+$base; a foreign-path or
    # different-basename command fails both and is preserved. --arg only → injection-safe;
    # an absent/non-array .hooks[event] is a safe no-op (`else .` returns input).
    jq --arg ev "${event}" --arg dir "${hooks_dir}" --arg dir2 "${hooks_dir_new}" \
      --arg home "${HOME}" --arg base "${hook}" "${GA_HOOK_COMMAND_JQ_DEFS}"'
      def is_target:
        hook_command_path
        | (. == ($dir + $base)) or (. == ($dir2 + $base));
      if (.hooks[$ev] | type) == "array" then
        .hooks[$ev] |= map(
          select(
            ([ (.hooks // [])[]? | .command | is_target ] | any) | not
          )
        )
      else . end
    ' -- "${SETTINGS_JSON}" >"${tmp}"

    if ! jq -e . -- "${tmp}" >/dev/null 2>&1; then
      delete_temp_file "${tmp}"
      die "retire_hook_binding: edit produced invalid JSON for event ${event} — backup: ${backup:-(none taken — no mutation occurred)}"
    fi

    # group count before/after for this event — the real-removal delta.
    local before after
    before="$(jq --arg ev "${event}" '(.hooks[$ev] // []) | length' -- "${SETTINGS_JSON}")"
    after="$(jq --arg ev "${event}" '(.hooks[$ev] // []) | length' -- "${tmp}")"

    # no change under this event → discard the temp WITHOUT a write/backup (keep the
    # no-op zero-write property; a basename bound under no event leaves settings.json
    # byte-identical, no backup file).
    if [[ "${before}" -eq "${after}" ]]; then
      delete_temp_file "${tmp}"
      continue
    fi

    # KEY-PRUNE symmetry: wire_hooks CREATES an event key via `.hooks[$ev] //= []`, so a
    # retire that empties it MUST prune the key (before>0 && after==0) to restore the
    # user's original byte-identically; a pre-existing user-owned empty [] (before==0) is
    # left untouched.
    if [[ "${after}" -eq 0 && "${before}" -gt 0 ]]; then
      local pruned
      pruned="${SETTINGS_JSON}.ga-retire-prune.$$"
      jq --arg ev "${event}" 'del(.hooks[$ev])' -- "${tmp}" >"${pruned}"
      if ! jq -e . -- "${pruned}" >/dev/null 2>&1; then
        delete_temp_file "${pruned}"
        delete_temp_file "${tmp}"
        die "retire_hook_binding: prune produced invalid JSON for event ${event} — backup: ${backup:-(none taken — no mutation occurred)}"
      fi
      mv -f -- "${pruned}" "${tmp}"
    fi

    # lazy backup: taken EXACTLY once, immediately before the first real write. Every
    # prior iteration was a before==after no-op (no write), so settings.json is still
    # the pre-mutation original here → the backup captures it faithfully.
    if [[ -z "${backup}" ]]; then
      backup="${SETTINGS_JSON}.ga-backup.$(date +%Y%m%d-%H%M%S)"
      cp -p -- "${SETTINGS_JSON}" "${backup}"
      log "retire_hook_binding: backed up settings.json -> ${backup}"
    fi

    mv -f -- "${tmp}" "${SETTINGS_JSON}"
    local delta=$((before - after))
    log "  retired: ${event} — ${delta} binding-group(s) for ${hook}"
    removed=$((removed + delta))
  done < <(jq -r 'if (.hooks | type) == "object" then (.hooks | keys[]) else empty end' -- "${SETTINGS_JSON}")

  log "retire_hook_binding: ${removed} binding-group(s) retired for ${hook} (backup: ${backup:-none — no mutation})"
  # Announced HERE, not in wire_hooks: this is a separate operator-invoked entry point with no
  # caller inside this tree, so a notice centralized in the wire path would never fire for it.
  note_hook_rewire 0 0 "${removed}"
}

# config.toml purge (opt-in, mv-to-Trash — never rm a config)
purge_config() {
  if "${DRY_RUN}"; then
    log "dry-run: skipping config.toml purge (would mv ${CONFIG_TOML} -> Trash)"
    return 0
  fi
  if [[ ! -f "${CONFIG_TOML}" ]]; then
    log "purge_config: ${CONFIG_TOML} absent — nothing to purge"
    return 0
  fi
  local trash="${HOME}/.Trash"
  mkdir -p -- "${trash}"
  # timestamp the moved name to avoid clobbering a prior purge in the Trash.
  # separated decl/assign (SC2155 — `local x=$(cmd)` masks the cmd exit code).
  local dest
  dest="${trash}/config.toml.ga-purged.$(date +%Y%m%d-%H%M%S)"
  mv -f -- "${CONFIG_TOML}" "${dest}"
  log "purge_config: moved ${CONFIG_TOML} -> ${dest} (Trash; never rm'd)"
}

# The one writer of the owner queue's MCP registration: each profile's user-scope entry, by the host's own
# `claude mcp add|remove --scope user`, and the tools' allow lines in the shared settings.json. Prints every write,
# file by file, before any; outside a dry run writes on --approve-profile-writes, or on a typed yes at a terminal.
# $1 = add | remove — a removal touches only an entry that runs this install's adapter, and only the tools' own lines.
put_queue_mcp_registration() {
  local mode="$1" identity name entries lines
  # shellcheck disable=SC2311  # a failed read is the warning branch
  if ! identity="$(get_queue_mcp_identity)"; then
    log "queue MCP registration (${mode}): warn: skipped — ${QUEUE_MCP_ADAPTER} answered no server name and tool list; nothing written, the doctor reports the gap"
    return 0
  fi
  name="${identity%%$'\n'*}"
  entries="$(get_queue_mcp_entry_writes "${mode}" "${name}")"
  lines="$(get_queue_mcp_allow_writes "${mode}" "${identity}")" \
    || die "queue MCP: ${SETTINGS_JSON} is not valid JSON — refusing to edit it (fix or restore it first)"
  if [[ -z "${entries}${lines}" ]]; then
    log "queue MCP registration (${mode}): nothing to write — every profile and ${SETTINGS_JSON} already match"
    return 0
  fi
  log "queue MCP registration (${mode}): the owner approves these writes before any is made"
  print_queue_mcp_writes "${name}" "${entries}" "${lines}" "${mode}"
  # shellcheck disable=SC2310  # the question's verdict is the branch
  is_queue_mcp_write_confirmed "${mode}" "${entries}" || return 0
  put_queue_mcp_entries "${name}" "${entries}"
  put_queue_mcp_allow_lines "${mode}" "${lines}"
}

# <mode> <entry writes> → 0 outside a dry run on --approve-profile-writes or a typed y at a terminal (default No);
# every other answer prints the one line saying why nothing is written
is_queue_mcp_write_confirmed() {
  "${DRY_RUN}" || ! "${APPROVE_PROFILE_WRITES}" || return 0
  if ! "${DRY_RUN}" && [[ -n "$2" ]] && ! command -v claude >/dev/null 2>&1; then
    log "queue MCP registration: no claude CLI on PATH — skipped, nothing written (the host's own command writes each profile's entry)"
    return 1
  fi
  # shellcheck disable=SC2310  # the typed answer is the branch
  if ! "${DRY_RUN}" && ga_remote_is_terminal && is_queue_mcp_answer_yes "$1"; then return 0; fi
  if [[ "$1" == add ]]; then
    log "queue MCP registration: nothing written — '${GA_ROOT}/glass-atrium queue-mcp --approve-profile-writes' writes exactly these unasked"
    print_queue_mcp_remedy
  else
    log "queue MCP registration: nothing written — rerun the uninstall at a terminal, or with --approve-profile-writes, to remove exactly these"
  fi
  return 1
}

# [line prefix] → the one wording of the remedy for a missing registration: the doctor's note, and the line the
# unapproved add prints
print_queue_mcp_remedy() {
  log "${1:-}queue MCP: registration incomplete — '${GA_ROOT}/glass-atrium queue-mcp' at a terminal shows each write and asks before any"
}

# <mode> → 0 on a typed y or Y; an empty answer is the default No
is_queue_mcp_answer_yes() {
  [[ "$1" == add ]] || printf 'Sessions report a failed MCP server if the Glass Atrium tree is removed while these entries stay.\n' >&2
  ga_remote_is_answer_yes 'Make the queue MCP writes listed above? [y/N]: '
}

# <mode> → 0 when the mode still has a profile entry or allow line to write; any failed read answers no
is_queue_mcp_pending() {
  local identity entries lines
  identity="$(get_queue_mcp_identity)" || return 1
  entries="$(get_queue_mcp_entry_writes "$1" "${identity%%$'\n'*}" 2>/dev/null)" || return 1
  lines="$(get_queue_mcp_allow_writes "$1" "${identity}" 2>/dev/null)" || return 1
  [[ -n "${entries}${lines}" ]]
}

# <mode> <server name> → "<add|replace|remove>\x1f<profile file>\x1f<config dir>" per profile the mode changes;
# dies on a profile file that is not JSON
get_queue_mcp_entry_writes() {
  local profiles file dir state
  # shellcheck disable=SC2311  # a failed read is the die
  profiles="$(get_profile_config_files)" || die "queue MCP: the profile set is unreadable (needs hooks/lib/claude-config-dirs.sh)"
  while IFS=$'\x1f' read -r file dir; do
    [[ -n "${file}" ]] || continue
    state="$(get_queue_mcp_entry_state "${file}" "$2")"
    case "$1:${state}" in
      add:missing) printf 'add\x1f%s\x1f%s\n' "${file}" "${dir}" ;;
      add:elsewhere) printf 'replace\x1f%s\x1f%s\n' "${file}" "${dir}" ;;
      remove:ok) printf 'remove\x1f%s\x1f%s\n' "${file}" "${dir}" ;;
      *:unreadable) die "queue MCP: ${file} is not valid JSON — refusing to register (fix or restore it first)" ;;
      *) ;;
    esac
  done <<<"${profiles}"
}

# Every profile's own config file, where its user-scope MCP entries live → "<file>\x1f<config dir>": the target
# home's beside it with no config dir (the host's default), then each branch's. Non-zero without the grammar.
get_profile_config_files() {
  local grammar="${BASH_SOURCE[0]%/*}/../hooks/lib/claude-config-dirs.sh" branches branch
  [[ -r "${grammar}" ]] || return 1
  # shellcheck disable=SC2311  # the -r guard above keeps its grammar source from failing
  branches="$(get_profile_branches "${grammar}")"
  # shellcheck disable=SC2312  # a printf of a variable, nothing to mask
  printf '%s\x1f\n' "$(get_target_config_file)"
  while IFS= read -r branch; do
    [[ -z "${branch}" ]] || printf '%s\x1f%s\n' "${branch}/.claude.json" "${branch}"
  done <<<"${branches}"
}

# The target home's own config file, beside it: where the host keeps its user-scope MCP entries.
get_target_config_file() {
  printf '%s\n' "${TARGET_HOME%/*}/.claude.json"
}

# Branches: target-home siblings matching the shared config-root grammar.
# Only dirs holding a .claude.json → never-launched and backup dirs skipped.
# The target home matches the same grammar → excluded by identity.
# $1 = the grammar file (hooks/lib/claude-config-dirs.sh).
get_profile_branches() {
  # shellcheck source=SCRIPTDIR/../hooks/lib/claude-config-dirs.sh
  source "${1}"
  local candidate
  for candidate in "${TARGET_HOME%/*}"/.claude*; do
    [[ "${candidate##*/}/" =~ ^${CLAUDE_CONFIG_ROOT_RE}$ ]] || continue
    [[ -d "${candidate}" && -f "${candidate}/.claude.json" ]] || continue
    [[ ! "${candidate}" -ef "${TARGET_HOME}" ]] || continue
    printf '%s\n' "${candidate}"
  done
}

# <profile file> <server name> → ok (runs this install's adapter) · missing · elsewhere · unreadable; reads only
# that one mcpServers key
get_queue_mcp_entry_state() {
  if [[ ! -f "$1" ]]; then
    printf 'missing\n'
    return 0
  fi
  local entry
  entry="$(get_queue_mcp_entry)"
  jq -r --arg n "$2" --argjson e "${entry}" '(.mcpServers // {})[$n] // null
    | if . == null then "missing" elif .command == $e.command and .args == $e.args then "ok" else "elsewhere" end' \
    -- "$1" 2>/dev/null || printf 'unreadable\n' # GA-ABSORB[handled@the unreadable verdict]: a file jq cannot read is that verdict
}

# <mode> <identity> → the allow lines the mode changes, one per line: add → the tools' lines missing from
# SETTINGS_JSON, remove → those present; non-zero on a settings file that is not JSON
get_queue_mcp_allow_writes() {
  local settings='{}'
  if [[ -f "${SETTINGS_JSON}" ]]; then settings="$(jq -c . -- "${SETTINGS_JSON}")" || return 1; fi
  jq -r --arg mode "$1" --arg identity "$2" '($identity | split("\n") | map(select(length > 0))) as $id
    | [$id[1:][] | "mcp__" + $id[0] + "__" + .] as $want
    | ($want - (.permissions.allow // [])) as $missing
    | (if $mode == "add" then $missing else $want - $missing end)[]' <<<"${settings}"
}

# The entry `claude mcp add --scope user <name> -- <command> <args…>` leaves in a profile file: command and args are
# this install's; type and env are the keys the host's command adds to every stdio server it writes
get_queue_mcp_entry() {
  jq -nc --arg a "${QUEUE_MCP_ADAPTER}" '{type: "stdio", command: "/bin/bash", args: [$a], env: {}}'
}

# <server name> <entry writes> <allow writes> <mode> → one log line per write, naming its file, then the backup
print_queue_mcp_writes() {
  local entry argv action file dir
  entry="$(get_queue_mcp_entry)"
  argv="$(jq -r '[.command] + .args | join(" ")' <<<"${entry}")"
  while IFS=$'\x1f' read -r action file dir; do
    [[ -n "${action}" ]] || continue
    case "${action}" in
      remove) log "  ${file}: mcpServers.$1 removed — by: ${dir:+CLAUDE_CONFIG_DIR=${dir} }claude mcp remove --scope user $1" ;;
      *) log "  ${file}: mcpServers.$1 = ${entry} (${action}; type and env are the host's own keys) — by: ${dir:+CLAUDE_CONFIG_DIR=${dir} }claude mcp add --scope user $1 -- ${argv}" ;;
    esac
  done <<<"$2"
  local sign=+ line
  [[ "$4" == add ]] || sign=-
  while IFS= read -r line; do
    [[ -z "${line}" ]] || log "  ${SETTINGS_JSON}: permissions.allow ${sign} ${line}"
  done <<<"$3"
  [[ -z "$3" ]] || log "  ${SETTINGS_JSON}: backed up first to ${SETTINGS_JSON}.ga-backup.<YYYYmmdd-HHMMSS of the write>"
}

# <server name> <entry writes> → each through the host's command, run with that profile's config dir — the default
# profile's with none and HOME at the target home's parent, so a sandboxed target never reaches the real home
put_queue_mcp_entries() {
  local claude entry words arg action file dir argv=()
  [[ -n "$2" ]] || return 0 # GA-ABSORB[benign]: no entry to write
  claude="$(command -v claude)" || die "queue MCP: no claude CLI on PATH — the host's own command writes each profile's entry"
  entry="$(get_queue_mcp_entry)"
  words="$(jq -r '.command, .args[]' <<<"${entry}")"
  while IFS= read -r arg; do argv+=("${arg}"); done <<<"${words}"
  while IFS=$'\x1f' read -r action file dir; do
    [[ -n "${action}" ]] || continue
    if [[ "${action}" != add ]]; then run_claude_mcp "${claude}" "${dir}" remove --scope user "$1"; fi
    if [[ "${action}" != remove ]]; then
      run_claude_mcp "${claude}" "${dir}" add --scope user "$1" -- "${argv[@]}"
    fi
    log "  written: ${file} (${action} $1)"
  done <<<"$2"
}

# <claude> <config dir or empty> <mcp args…>
run_claude_mcp() {
  local claude="$1" dir="$2"
  shift 2
  if [[ -n "${dir}" ]]; then
    CLAUDE_CONFIG_DIR="${dir}" "${claude}" mcp "$@" >&2
  else
    env -u CLAUDE_CONFIG_DIR HOME="${TARGET_HOME%/*}" "${claude}" mcp "$@" >&2
  fi
}

# <mode> <allow lines> → SETTINGS_JSON gains (add) or loses (remove) exactly those lines; a removal that empties the
# list drops the keys an add created. Backed up, then a validated temp swapped in, as wire_hooks writes
put_queue_mcp_allow_lines() {
  local backup
  [[ -n "$2" ]] || return 0 # GA-ABSORB[benign]: no allow line to write
  if [[ ! -f "${SETTINGS_JSON}" ]]; then printf '{}\n' >"${SETTINGS_JSON}"; fi
  backup="${SETTINGS_JSON}.ga-backup.$(date +%Y%m%d-%H%M%S)"
  cp -p -- "${SETTINGS_JSON}" "${backup}"
  RENDER_TMP="${SETTINGS_JSON}.ga-allow.$$"
  jq --arg mode "$1" --arg lines "$2" '($lines | split("\n") | map(select(length > 0))) as $l
    | if $mode == "add" then .permissions.allow = ((.permissions.allow // []) + $l)
      else .permissions.allow -= $l
        | if .permissions.allow == [] then del(.permissions.allow) else . end
        | if .permissions == {} then del(.permissions) else . end end' -- "${SETTINGS_JSON}" >"${RENDER_TMP}"
  if ! jq -e . -- "${RENDER_TMP}" >/dev/null 2>&1; then
    delete_temp_file "${RENDER_TMP}"
    RENDER_TMP=""
    die "queue MCP: the allow-line edit produced invalid JSON — ${SETTINGS_JSON} unchanged (backup: ${backup})"
  fi
  mv -f -- "${RENDER_TMP}" "${SETTINGS_JSON}"
  RENDER_TMP=""
  log "  written: ${SETTINGS_JSON} (allow lines, ${1}; backup: ${backup})"
}
