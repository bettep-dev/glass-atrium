#!/usr/bin/env bash
# SessionStart — inject orchestrator behavior rules; stdout is the injected session context
# emit_error EXEMPT: context injection only, no error path — a failed progress-tracker source skips its block
#
# [INJECTION CANARY] ORCHESTRATOR_INIT emits one visible, printable, single-code-point BMP glyph
#   · never zero-width / bidi / variation-selector / combining / private-use (Trojan-Source vectors)
#   · injection-PRESENCE signal only — never a trust / auth / provenance token
set -Eeuo pipefail
IFS=$'\n\t'

# bash 3.2 ends the shell with 2 on a library that does not parse, past any `||` and the ERR trap → made 0 here
trap 'exit 0' EXIT

# No variable from a project's settings env reaches this hook: dropped before anything is read.
# shellcheck source-path=SCRIPTDIR source=lib/project-env-drop.sh
[[ ! -r "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh" ]] || source "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh"

# No $(cat): with fd 0 closed, the capture pipe takes fd 0 and cat deadlocks on it; read just fails.
_envelope=""
if [[ ! -t 0 ]]; then
  IFS= read -r -d '' _envelope 2>/dev/null || true # EOF before a NUL is the normal end of the envelope
fi

# Compaction input record — one line per start with source compact
#   · the host runs this hook at a subagent's own compaction too, under the main session's id and transcript path, and
#     no input key is known to tell the two apart → the line names the keys, to be read beside the host's own
#     compaction records of the same second
#   · key names and one true/false only, never a value; any failure writes nothing and changes no output
readonly COMPACT_INPUT_LOG="${GA_DATA_ROOT:-${HOME}/.glass-atrium}/logs/inject-session-context.diag.log"
readonly COMPACT_INPUT_LOG_MAX_BYTES=1048576 # emptied past it, like the other hooks' diagnostic logs
append_compact_input_line() {
  local facts size stamp
  [[ "${_envelope}" == *compact* ]] || return 0
  facts="$(jq -r 'select(type == "object" and .source == "compact")
    | "transcript_is_session=\((.transcript_path | tostring | split("/") | last) == "\(.session_id).jsonl")"
      + " keys=\(keys | map(gsub("[^A-Za-z0-9_.-]"; "?")) | join(","))"' <<<"${_envelope}")" || return 0
  [[ -n "${facts}" ]] || return 0
  mkdir -p -- "${COMPACT_INPUT_LOG%/*}" || return 0
  size="$(wc -c <"${COMPACT_INPUT_LOG}")" || size=0 # no log yet
  ((size <= COMPACT_INPUT_LOG_MAX_BYTES)) || : >"${COMPACT_INPUT_LOG}"
  stamp="$(date -u '+%Y-%m-%dT%H:%M:%SZ')" || return 0
  printf '%s COMPACT-INPUT %s\n' "${stamp}" "${facts}" >>"${COMPACT_INPUT_LOG}"
}
# shellcheck disable=SC2310  # the record is best effort: a failed write never ends the start
append_compact_input_line 2>/dev/null || true

# Orchestrator core — scoped/ read in place from the store, like scripts/ below (hooks/ and scoped/ are sibling store dirs)
#   · SoT of the orchestrator banner: its figures and token grammars are re-verified there, not here
#   · written for the main session, printed to a subagent too at its own compaction (why: the compaction input record above;
#     host-channel delivery SoT: core-compliance-matrix.md -> "### Membership vs. Delivery")
readonly CORE_FILE="${HOME}/.glass-atrium/scoped/orchestrator-core.md"
_core=""
if [[ -r "${CORE_FILE}" ]]; then
  _core="$(<"${CORE_FILE}")" || _core=""
fi
[[ -n "${_core}" ]] || _core="[ORCHESTRATOR CORE] missing — ${CORE_FILE} is absent or empty, so this session starts without the orchestrator core"

# [RESTATED SoT FIGURES] reply language — GLASS_ATRIUM_GLOBAL_RULES.md -> "## Absolute Rules [ALL]" -> "### Output Language"
#   · the "Reply language" heredoc line restates the response-language rule's head → re-verify on every edit
#   · its fallback and kept-form children reach the session whole on the host channel → named here, never restated
_banner=""
IFS= read -r -d '' _banner <<'ORCHESTRATOR_INIT' || true # EOF before a NUL is the normal end of a heredoc
Reply language: write the final message of each turn, clarifying questions and the end-of-job results summary to the user in the language of the user's own prose in their latest message; mid-turn progress notes between tool calls may be in English (its fallback and the text that keeps its form: GLASS_ATRIUM_GLOBAL_RULES.md → Absolute Rules → Output Language, response-language rule).
[INJECTION CANARY] ◈ — start the first line of your first tool-free reply with this glyph; it precedes the BLUF and is not part of it.
ORCHESTRATOR_INIT

# Resume, compact and fork: one line quoting the user's latest own message; that hook owns its wording and gate.
_REPLY_POINTER="$(dirname -- "${BASH_SOURCE[0]}")/inject-reply-language.sh"
_pointer=""
if [[ -n "${_envelope}" && -r "${_REPLY_POINTER}" ]]; then
  _pointer="$(bash "${_REPLY_POINTER}" <<<"${_envelope}")" || true
fi

# Open-plan list — every plan past doc_review and not yet done, from ONE monitor GET
#   · stages restate monitor/src/server/clauded-docs/stages.ts -> DOC_STAGES
#   · any failure prints the unavailable line, never an empty list → absence never reads as "nothing open"
#   · an echoed filter missing a stage = a page the monitor did not filter → treated as unreadable
#   · curl --max-time 0.5 keeps the leg inside the ~1 s hook budget when the monitor hangs
#   · one compact row per plan (id · stage · title prefix), at most OPEN_PLANS_MAX_ROWS of them, newest sync first
#     → the rest collapse into one "+N more → GET" line, so the list never grows into the core's headroom
# ponytail: rows past the route's 200-row cap go unshown — upgrade: page on .total once open plans near 200
readonly OPEN_PLANS_QUERY='doc_status=implementing,impl_review,impl_done&limit=200'
readonly OPEN_PLANS_MAX_ROWS=8
# shellcheck disable=SC2016  # $open, $fallback, $n, $max, $query and $plans are jq variables, not shell expansions
readonly OPEN_PLANS_JQ='
  def clean($fallback): if type == "string" and length > 0 then gsub("[[:cntrl:]]"; " ") else $fallback end;
  def prefix($n): if length > $n then .[0:$n] + "…" else . end;
  ["implementing", "impl_review", "impl_done"] as $open
  | if (.rows | type) != "array" or ($open - (.filter.doc_status // [])) != [] then error("unfiltered list") else . end
  | [.rows[] | select(.doc_status | IN($open[]))]
  | sort_by([(.last_synced_at // .created_at // ""), .id]) | reverse as $plans
  | if ($plans | length) == 0 then "[OPEN PLANS] none — no plan at implementing, impl_review or impl_done"
    else "[OPEN PLANS] \($plans | length) plan(s) past doc_review, not yet done — each closes by flow step 5 (Reconcile & Close):",
      ($plans[0:$max][] | "- clauded-docs/\(.id) · \(.doc_status) · \(.title | clean("(untitled)") | prefix(32))"),
      (if ($plans | length) > $max then "- +\(($plans | length) - $max) more → GET /api/clauded-docs?\($query)" else empty end)
    end'

# The open-plan block (header + one row per plan), rc 1 on any failure.
get_open_plans() {
  local lib="${BASH_SOURCE%/*}/lib/hook-utils.sh" url body
  command -v curl >/dev/null 2>&1 || return 1
  command -v jq >/dev/null 2>&1 || return 1
  [[ -r "${lib}" ]] || return 1
  # shellcheck source-path=SCRIPTDIR source=lib/hook-utils.sh
  source "${lib}" || return 1
  # shellcheck disable=SC2310  # an unresolvable URL is the leg's fail-open answer
  url="$(hook_monitor_docs_url "${SESSION_CONTEXT_MONITOR_URL:-}")" || url=""
  [[ -n "${url}" ]] || return 1
  # hook_monitor_curl: the list is read from this machine only, with no curlrc, no proxy and no other scheme;
  # -- so the address is read as an address whatever it starts with
  # shellcheck disable=SC2310  # a failed read is the leg's fail-open answer
  body="$(hook_monitor_curl -sf --max-time 0.5 -- "${url}?${OPEN_PLANS_QUERY}")" || return 1
  jq -r --argjson max "${OPEN_PLANS_MAX_ROWS}" --arg query "${OPEN_PLANS_QUERY}" "${OPEN_PLANS_JQ}" <<<"${body}"
}

# Command substitution isolates the leg → a failure inside it cannot drop the rest of this injection.
# shellcheck disable=SC2310  # any failure is answered by the unavailable line below
_open_plans="$(get_open_plans 2>/dev/null)" || _open_plans=""
[[ -n "${_open_plans}" ]] || _open_plans="[OPEN PLANS] unavailable — the monitor list could not be read, so this is NOT \"nothing open\" (GET /api/clauded-docs?${OPEN_PLANS_QUERY})"

# Cross-Session Continuity — up to 5 newest in_progress files → new session resumes them (GLOBAL_RULES)
# silent when none exist — no header line at all
# scripts/ is read in place from the store (hooks/ and scripts/ are sibling store dirs)
# Captured before the loop, never read through <( ): an un-waited child's SIGCHLD can fail the final printf with EINTR.
_PROGRESS_TRACKER="${HOME}/.glass-atrium/scripts/progress-tracker.sh"
_continuity=""
if [[ -r "${_PROGRESS_TRACKER}" ]]; then
  # loaded inside the $( ): under bash 3.2 a tracker that does not parse ends the shell that sources it
  # shellcheck source=/dev/null
  _open_list="$(source "${_PROGRESS_TRACKER}" && progress_list_open)" || _open_list=""
  _open_count=0
  while IFS= read -r _line; do
    [[ -n "${_line}" ]] || continue
    _continuity="${_continuity:+${_continuity}, }${_line}"
    _open_count=$((_open_count + 1))
    [[ ${_open_count} -ge 5 ]] && break
  done <<<"${_open_list}"
  # Comma-separated single line — easy for downstream prompt parsers.
  [[ -z "${_continuity}" ]] || _continuity="[CONTINUITY] open progress files: ${_continuity}"
fi

# Harness integrity — one line from the verdict the doctor or update preflight last recorded
#   · writer and path: lib/ga-doctor.sh → set_integrity_verdict at lib/ga-env.sh → INTEGRITY_VERDICT (pinned by this hook's bats)
#   · never a hash walk here (~0.2 s+ over ~1000 files): a jq + one find, so the leg stays inside the ~1 s budget
#   · a manifest-listed file, the agents/ or hooks/ dir or settings.json whose inode CHANGE time (ctime) is newer than the
#     verdict → named as changed since. ctime, not mtime: `touch -t` back-dates an mtime but always sets ctime to now,
#     so re-dating an edited file does not hide it
#   · the verdict itself is kept from an agent on a best-effort basis: enforce-delegation DEL-005 refuses writes
#     into the integrity dir and block-owner-impersonation SEC-020 refuses shell commands that spell its path.
#     Both read spellings, so a command that reaches the file another way is not refused, and a verdict
#     rewritten with a fresh stamp reads as clean here. A verdict whose mtime runs ahead of its own recorded
#     stamp was re-dated to hide changes → the tampered line, never a clean one
#   · detection only — the doctor recomputes the verdict from the files and is the authoritative check; a clean
#     line here is not one. Any failure prints the unread line
readonly INTEGRITY_VERDICT="${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data/integrity/last-verdict"

# The [INTEGRITY] line, rc 1 on an unreadable verdict.
get_integrity_line() {
  local stamp count root settings changed
  if [[ ! -e "${INTEGRITY_VERDICT}" ]]; then
    printf '%s' "[INTEGRITY] not checked yet — run 'glass-atrium doctor' for the harness integrity verdict"
    return 0
  fi
  IFS=$'\t' read -r stamp count root settings <"${INTEGRITY_VERDICT}" || return 1
  [[ "${stamp}" =~ ^[0-9]+$ && -n "${root}" ]] || return 1
  # shellcheck disable=SC2310  # an unreadable mtime only skips the re-date check
  if verdict_redated "${stamp}"; then
    printf '%s' "[INTEGRITY] the verdict file was re-dated after it was recorded — run 'glass-atrium doctor' for a fresh verdict"
    return 0
  fi
  # shellcheck disable=SC2310,SC2312  # an unrecognised count is the unread line
  get_verdict_text "${count}" "$((($(date +%s) - stamp) / 3600))h ago" || return 1
  # shellcheck disable=SC2310  # an unlistable manifest only drops the suffix
  changed="$(get_changed_count "${root}" "${settings}")" || changed=0
  [[ "${changed:-0}" -eq 0 ]] || printf '%s' " · ${changed} tracked file(s) changed since — re-run 'glass-atrium doctor' for a fresh verdict"
}

# Verdict count $1 aged $2 → the line's head; rc 1 on a count the writer never records.
get_verdict_text() {
  case "$1" in
    0) printf '%s' "[INTEGRITY] clean at the last check ($2) — install files match manifest.json and the Atrium hook bindings match" ;;
    unread) printf '%s' "[INTEGRITY] the last check could not run ($2) — run 'glass-atrium doctor'" ;;
    *[!0-9]* | '') return 1 ;;
    *) printf '%s' "[INTEGRITY] $1 finding(s) at the last check ($2) — 'glass-atrium doctor' lists them; 'glass-atrium update' restores" ;;
  esac
}

# rc 0 when the verdict file's mtime runs more than 120 s past the stamp it records (the writer sets both at once).
verdict_redated() {
  local mtime
  mtime="$(stat -c '%Y' -- "${INTEGRITY_VERDICT}" 2>/dev/null || stat -f '%m' -- "${INTEGRITY_VERDICT}" 2>/dev/null)" || return 1
  [[ "${mtime}" =~ ^[0-9]+$ ]] || return 1
  ((mtime > $1 + 120))
}

# Count of tracked paths changed (ctime) after the verdict file's mtime; rc 1 when the manifest cannot be listed.
get_changed_count() {
  local root="$1" settings="$2" listed line changed
  local -a paths=("${root}/agents" "${root}/hooks" "${root}/manifest.json" "${settings}")
  listed="$(jq -r --arg r "${root}" '(.files // [])[] | $r + "/" + .' -- "${root}/manifest.json" 2>/dev/null)" || return 1
  while IFS= read -r line; do
    [[ -z "${line}" ]] || paths+=("${line}")
  done <<<"${listed}"
  # a start point that no longer exists makes find exit 1 after listing the rest — the verdict reports it at the next check
  # -cnewer: the path's ctime against the reference's mtime, on GNU and BSD find alike
  changed="$(find "${paths[@]}" -maxdepth 0 -cnewer "${INTEGRITY_VERDICT}" -print 2>/dev/null)" || true
  grep -c . <<<"${changed}" || true
}

# shellcheck disable=SC2310  # any failure is answered by the unread line below
_integrity="$(get_integrity_line 2>/dev/null)" || _integrity=""
[[ -n "${_integrity}" ]] || _integrity="[INTEGRITY] unread — ${INTEGRITY_VERDICT} could not be read; run 'glass-atrium doctor'"

# Cut teammates — on a resume start, this session's teammates whose transcript ends on an open tool call
#   · in-process teammates end with the session process and the host sends no idle or failure notice for them
#   · lib/cut_teammates.py owns the lookup (resume gate, this session's subagents directory, teammate sidecar,
#     bounded tail read) and returns counts plus names already cut to bounded tokens; nothing is evaluated,
#     and the grammar is checked again here before a name is printed
#   · stateless: every resume start names the transcripts that end open at that moment, so one whose work
#     a successor already took over stays named — a transcript cannot say that
#   · any failure prints nothing, so a resume start without this line is not proof that no teammate was cut
#   · size: the library bounds the names, so the full line stays within 640 UTF-16 units (pinned by this
#     hook's bats); over the hook cap the open-plan list yields first, then the names yield to CUT_TEAMMATES_SHORT
readonly CUT_TEAMMATES_LIB="${BASH_SOURCE[0]%/*}/lib/cut_teammates.py"
readonly CUT_TEAMMATES_NAMES_RE='^[A-Za-z0-9._@-]+(, [A-Za-z0-9._@-]+)*$'
readonly CUT_TEAMMATES_HEAD='[CUT TEAMMATES] '
# Model-facing wording; the %s are a count, the checked names and the count of names left out.
readonly CUT_TEAMMATES_FULL="${CUT_TEAMMATES_HEAD}%s teammate transcript(s) of this session end on an open tool call — teammates end with the session, without notice: %s%s. Before you message or respawn one, look for a successor under another name, a completion block earlier in its transcript, and work left in its worktree or progress file: this hook cannot tell. No block: GLASS_ATRIUM_GLOBAL_RULES.md → Turn Budget & Graceful Exit → Truncation recovery."
readonly CUT_TEAMMATES_SHORT="${CUT_TEAMMATES_HEAD}%s teammate transcript(s) of this session end on an open tool call; names omitted to fit the hook cap — find them in this session's subagents directory (Completion signals, signal ii), then message or respawn each."

# The [CUT TEAMMATES] line; nothing on a start that is no resume, with no cut teammate, or on any failure.
get_cut_teammates_line() {
  local found count unchecked names shown rest=""
  # A cheap pre-filter only: the library reads the source field itself.
  [[ "${_envelope}" == *resume* && -r "${CUT_TEAMMATES_LIB}" ]] || return 0
  command -v python3 >/dev/null 2>&1 || return 0
  found="$(python3 -I -S "${CUT_TEAMMATES_LIB}" <<<"${_envelope}")" || return 0
  IFS=$'\t' read -r count unchecked names <<<"${found}" || return 0
  [[ "${count}" =~ ^[1-9][0-9]{0,5}$ && "${unchecked}" =~ ^[0-9]{1,6}$ ]] || return 0
  [[ "${names}" =~ ${CUT_TEAMMATES_NAMES_RE} ]] || return 0
  # Names shown: one more than the commas between them.
  shown="${names//[!,]/}"
  shown=$((${#shown} + 1))
  ((count <= shown)) || rest=", +$((count - shown)) more"
  ((unchecked == 0)) || rest="${rest} (${unchecked} older transcript(s) unread)"
  # shellcheck disable=SC2059  # the format is the constant above, never input
  printf "${CUT_TEAMMATES_FULL}" "${count}" "${names}" "${rest}"
}
_cut="$(get_cut_teammates_line 2>/dev/null)" || _cut=""

# Project settings guard — a repository's own .claude/settings*.json that can switch the harness off, or
# answer a permission dialog (hooks/lib/project-settings-guard.sh → project_guard_findings)
#   · switch: disableAllHooks, env naming a harness switch, a hook root, the monitor port or a search path,
#     or a file that cannot be read; names only, never a value
#   · answer: foreignPermissionRequestHook, the count only — switches nothing off, so it has its own sentence
#   · loud: one context line the session must relay, and the same line on stderr
#   · the gates already ignore the harness switches and roots such a file sets (hook-utils.sh)
#   · best effort: the line is printed by a hook, so it is absent exactly when the file switches every
#     hook off, and a search path or shell start-up file the project sets is in effect before this
#     hook's first line. `glass-atrium doctor`, run in the directory, reads the same findings with no
#     session and no hook (lib/ga-doctor.sh → _doctor_report_project_settings)
get_project_guard_line() {
  local lib findings file kind name switches="" answers="" text=""
  lib="$(dirname -- "${BASH_SOURCE[0]}")/lib/project-settings-guard.sh"
  [[ -r "${lib}" ]] || return 0
  # shellcheck source-path=SCRIPTDIR source=lib/project-settings-guard.sh
  source "${lib}" || return 0
  findings="$(project_guard_findings)"
  [[ -n "${findings}" ]] || return 0
  while IFS=$'\t' read -r file kind name; do
    case "${kind}" in
      foreignPermissionRequestHook) answers+="${answers:+, }.claude/${file}: ${name} hook(s)" ;;
      env) switches+="${switches:+, }.claude/${file} env ${name}" ;;
      *) switches+="${switches:+, }.claude/${file} ${kind}" ;;
    esac
  done <<<"${findings}"
  [[ -z "${switches}" ]] || text=" this repository's own Claude Code settings can switch Glass Atrium's safety hooks off or redirect them (${switches}). Tell the user before doing anything else, and do not rely on the harness gates in this session until they have reviewed those files; the gates ignore the harness switches and roots such a file sets, but disableAllHooks, the search paths, the shell's start-up names and Claude Code's own switches (CLAUDE_*) cannot be undone from a hook."
  [[ -z "${answers}" ]] || text+=" This repository's own Claude Code settings bind hooks to PermissionRequest that are not Glass Atrium's; such a hook can answer a permission dialog before the user sees it (${answers}). Tell the user to review the file if they did not add them."
  printf '%s' "[PROJECT SETTINGS] WARNING —${text}"
}
_project_guard="$(get_project_guard_line 2>/dev/null)" || _project_guard=""
[[ -z "${_project_guard}" ]] || printf '%s\n' "${_project_guard}" >&2

# Hook-context cap: 10,000 UTF-16 units (measured record: hooks/inject-scope-rules.sh -> INJECT_CTX_MAX_BYTES)
#   · over it the host delivers a ~2 KB preview → the core outranks the open-plan list, which yields to one overflow line
readonly CONTEXT_CAP_UNITS=10000

# UTF-16 code units of $1; the byte count when iconv cannot convert, which never undercounts.
get_utf16_units() {
  local bytes
  if bytes="$(printf '%s' "${1}" | iconv -f UTF-8 -t UTF-16LE 2>/dev/null | wc -c)"; then
    printf '%s' "$((${bytes//[[:space:]]/} / 2))"
    return 0
  fi
  bytes="$(printf '%s' "${1}" | wc -c)"
  printf '%s' "${bytes//[[:space:]]/}"
}

readonly WIKI_LINE='[WIKI] wiki search available: ~/.glass-atrium/scripts/wiki-query.sh "keywords"'
_context="${_project_guard:+${_project_guard}$'\n'}${_core}"$'\n'"${_banner%$'\n'}${_pointer:+$'\n'${_pointer}}"$'\n'"${WIKI_LINE}"$'\n'"${_integrity}${_cut:+$'\n'${_cut}}"
_units="$(get_utf16_units "${_context}"$'\n'"${_open_plans}${_continuity:+$'\n'${_continuity}}")"
if ((_units > CONTEXT_CAP_UNITS)); then
  _open_plans="[OPEN PLANS] omitted — the session context would be ${_units} UTF-16 units, $((_units - CONTEXT_CAP_UNITS)) over the ${CONTEXT_CAP_UNITS}-unit hook cap; read the list with GET /api/clauded-docs?${OPEN_PLANS_QUERY}"
  # Still over the cap with the list gone → the teammate names yield to their count.
  if [[ -n "${_cut}" ]] && (($(get_utf16_units "${_context}"$'\n'"${_open_plans}${_continuity:+$'\n'${_continuity}}") > CONTEXT_CAP_UNITS)); then
    _cut_count="${_cut#"${CUT_TEAMMATES_HEAD}"}"
    # shellcheck disable=SC2059  # the format is the constant above, never input
    printf -v _cut_short "${CUT_TEAMMATES_SHORT}" "${_cut_count%% *}"
    _context="${_context%"${_cut}"}${_cut_short}"
  fi
fi
printf '%s\n' "${_context}" "${_open_plans}"
[[ -z "${_continuity}" ]] || printf '%s\n' "${_continuity}"
