#!/usr/bin/env bash
# PreToolUse(Write|Edit|MultiEdit|NotebookEdit) — orchestrator sensitive-file write gate. A subagent (agent_id present), an
# allowed basename (CLAUDE/MEMORY/GLASS_ATRIUM_GLOBAL_RULES.md, judged on its physical target too) or
# a */memory/* session-state path passes. Any other orchestrator write passes unless its target is a sensitive file:
#   DEL-004 sensitive file — .env-class, secrets/credentials, private keys, or an .ssh/.aws/.gnupg dir,
#           judged on the path as written AND on its physical path, every symlink hop followed (a link
#           chain cannot launder it) — both with its `..` segments collapsed and as the kernel reads
#           them; a relative path is judged joined to the payload cwd, and one outside memory/ and
#           the allowed names, one with no payload cwd to anchor it, or a chain that cannot be
#           resolved or passes 40 hops cannot be judged and blocks under DEL-004 too; so does an
#           internal error from step 2 on, for every caller
#   DEL-005 harness control — blocked for every caller: the control files (Claude Code settings, the trust
#           files, the waiting line's folder), the answer settings and the live harness code; blocked for a
#           direct orchestrator write: the harness's own rules/scoped/scripts trees (a subagent may
#           maintain them). Which path is in which class: step 3b.
#           GA_ALLOW_HARNESS_WRITES=1 lifts every one
# Block channel = stderr emit_error + exit 2 (non-substitutable with the stdout decision channel — see shared-hook-capability-contract.md)
#
# memory/* path-prefix exception: the orchestrator MAY directly Write/Edit session-state files under
# any */memory/* segment — low-risk transient state, not a delegation surface. A memory/ nested under a
# protected dir name (agents/, rules/, hooks/, skills/, autoagent/, monitor/, scripts/) stays gated.
# SCOPE NOTE: this hook governs tool-call PERMISSION only — the user-facing one-line judgment before a
# direct edit is a behavioral gate it does not check.
set -Eeuo pipefail
IFS=$'\n\t'

source "${BASH_SOURCE%/*}/hook-utils.sh"
# shellcheck source=lib/hook-utils.sh
source "${BASH_SOURCE%/*}/lib/hook-utils.sh"

INPUT=$(hook_read_input)

# Fail-closed on a python3-less PATH, but ONLY when there is real input to guard.
# WHY: without python3 the tool_input probe fail-opens to `empty` (T3 AC4) — which the
# empty-state ALLOW below would misread as "nothing to guard" → ALLOW an orchestrator
# sensitive-file write. Blocking non-empty input here keeps that fail-open from disarming the
# gate; a genuinely-empty stdin ("" / "{}" / "{ }") still passes (nothing to guard).
hook_require_python3_unless_empty "${INPUT}" "DEL-002" \
  "Delegation gate unavailable: python3 is required to parse hook input"

# 1. Consume T3's three-state tool_input probe (present · empty · unrecognized).
#    The old `empty path → ALLOW` conflated a legitimately-empty field with a DRIFTED
#    envelope (host renamed/dropped tool_input) — the drift silently, permanently
#    DISARMED the gate (empty misread as "no file"). The probe tells the two apart.
STATE=""
FILE_PATH=""
# SC2312: the probe's own exit is deliberately unread — the in-band NUL-framed state
# record, not the pipeline exit, is what this gate consumes (the probe always fail-opens to 0).
# shellcheck disable=SC2312
{
  IFS= read -r -d '' STATE || true
  IFS= read -r -d '' FILE_PATH || true
} < <(hook_probe_tool_input "${INPUT}" "file_path")
# NotebookEdit names its target notebook_path, not file_path: judge that path the same way.
if [[ "${STATE}" == "empty" ]]; then
  # shellcheck disable=SC2312
  {
    IFS= read -r -d '' STATE || true
    IFS= read -r -d '' FILE_PATH || true
  } < <(hook_probe_tool_input "${INPUT}" "notebook_path")
fi

case "${STATE}" in
  present) : ;; # real file_path in FILE_PATH — fall through to the path/basename/subagent checks
  unrecognized)
    # A degenerate empty stdin ("" / "{}" / "{ }") is nothing-to-guard, not drift →
    # keep the silent allow the DEL-002 input-empty carve-out already grants.
    # shellcheck disable=SC2310
    #   Intended predicate call in an if-condition (hook_input_is_empty returns 0/1).
    if hook_input_is_empty "${INPUT}"; then
      exit 0
    fi
    # A real drift (renamed / malformed / non-object tool_input) would disarm the gate →
    # emit a loud, aggregation-visible error, then ALLOW (ADR-2: emit-and-allow, not block).
    emit_error "DEL-003" "warn" \
      "Delegation gate disarmed: tool_input envelope unrecognized (host schema drift?)" \
      "Verify the PreToolUse tool_input schema — the gate is failing OPEN until it is fixed" \
      "{}"
    # stderr at exit 0 never reaches the model; a short factual note also goes back as additionalContext.
    hook_add_advisory "[enforce-delegation] DEL-003: PreToolUse envelope shape unrecognized; the delegation check was skipped for this call. Non-blocking."
    hook_flush_advisory PreToolUse
    exit 0
    ;;
  *) exit 0 ;; # empty (legit-empty field OR python3-absent fail-open) — today's silent allow
esac

# Any unexpected failure from here on blocks, whoever the caller is: an exit 1 would read as allow,
# and steps 3a and 3b decide the harness-settings block that holds for a subagent too.
# The trap acts in the hook's own shell only: set -E carries it into every $( ) subshell, where a
# guarded failure (an unreadable symlink hop) would emit a false internal-error record before the
# caller's real one. A subshell failure still exits that subshell, and its caller answers it.
# The record is best effort (|| true): the exit 2 is what blocks. Its suggestion is read when the
# trap fires, so step 5 can name delegation once the caller is known.
INTERNAL_ERROR_SUGGESTION="Retry the edit; if it blocks again, ask the user to check the hook environment"
block_on_internal_error() {
  emit_error "DEL-004" "block" "Delegation gate internal error — blocking (fail closed)" \
    "${INTERNAL_ERROR_SUGGESTION}" "{}" || true
  exit 2
}
trap 'if [[ "${BASH_SUBSHELL}" -eq 0 ]]; then block_on_internal_error; fi' ERR

# 2. Exact basenames (memory-index + root-rule files) are allowed, but only recorded here: the
#    allowance is honoured in step 5a, once the physical path is known, and only when that physical
#    target carries an allowed name too and is not sensitive. A CLAUDE.md that is a symlink to
#    ~/.ssh/authorized_keys (git checks symlinks out) therefore does not pass on its name alone.
is_allowed_basename() {
  case "$(basename -- "${1}")" in
    CLAUDE.md | MEMORY.md | GLASS_ATRIUM_GLOBAL_RULES.md) return 0 ;;
    *) return 1 ;;
  esac
}
ALLOWED_BASENAME=0
# shellcheck disable=SC2310  # predicate call
if is_allowed_basename "${FILE_PATH}"; then ALLOWED_BASENAME=1; fi

# 3. Allow direct orchestrator writes to session-state files under any */memory/* segment.
#    Normalize first so "memory/../hooks/x.sh" cannot spoof the segment. A "memory/" nested
#    directly under a protected dir name (agents/, rules/, hooks/, skills/, autoagent/, monitor/,
#    scripts/) gets no exemption here: it falls through to the checks below like any other path.
#    It passes unless a later check blocks it.
#    The exemption is only recorded here; it is honoured after the sensitive-file predicate is
#    defined (step 5a), so a sensitive name or a symlink into a sensitive dir under memory/
#    (memory/.env, memory/id_rsa, memory/link -> ~/.ssh) is never exempted.
#
#    DUPLICATED LIST — READ BEFORE ADDING AN EIGHTH ARM. hooks/advisory-worktree-writer-lock.sh
#    mirrors these seven arms VERBATIM to keep its lock exemption from contradicting this gate, and
#    the two lists have NO shared source: each side pins its own copy, and no test compares them. So
#    adding a protected dir here and not there silently leaves the advisory exempting it, and NOTHING
#    FAILS to tell you. Extracting hook_is_session_state_path() into hook-utils.sh would make that
#    drift impossible; it is DEFERRED, not overlooked, because it rewrites the predicate of a
#    security-relevant gate and that deserves its own change with its own test. Until then: edit both.
#
#    A relative path is judged where the host will write it: joined to the payload's cwd. Without an
#    absolute cwd it stays relative, gets no exemption below and blocks at the relative-path check —
#    `memory/keys/config` with `memory/keys` linked into ~/.ssh is otherwise never resolved.
JUDGED_PATH="${FILE_PATH}"
RELATIVE_INPUT=0
if [[ "${FILE_PATH}" != /* && "${FILE_PATH}" != '~' && "${FILE_PATH}" != '~/'* ]]; then
  RELATIVE_INPUT=1
  PAYLOAD_CWD="$(hook_get_field "${INPUT}" "cwd")"
  if [[ "${PAYLOAD_CWD}" == /* ]]; then
    JUDGED_PATH="${PAYLOAD_CWD%/}/${FILE_PATH}"
  fi
fi
NORM_PATH=$(hook_normalize_path "${JUDGED_PATH}")
# Matched lowercased: on a case-insensitive volume AGENTS/memory/ is agents/memory/.
case "/$(printf '%s' "${NORM_PATH}" | tr '[:upper:]' '[:lower:]')/" in
  */agents/memory/* | */rules/memory/* | */hooks/memory/* | */skills/memory/* | \
    */autoagent/memory/* | */monitor/memory/* | */scripts/memory/*) : ;;
  */memory/*) MEMORY_SESSION_STATE=1 ;;
  *) : ;;
esac

# .env-class / secrets / credentials basenames (mirrors validate-secret-scan.sh SECRETS_FILE) + key files.
readonly SENSITIVE_NAME_RE='^(\.env(\..+)?|\.envrc|secrets?(\..+)?|credentials?(\..+)?|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx))$'

# Physical path of $1, every symlink hop followed: the nearest existing ancestor is resolved with
# cd -P (which also resolves `..` physically), then a link at the remaining tail — a final-component
# link, or a dangling directory link — is replaced by its target and the walk restarts. rc 1 when a
# hop cannot be read or the chain passes 40 hops (a loop); the caller blocks on it.
get_physical_path() {
  local path="${1}" dir base link tail target hops=0
  while :; do
    dir="$(dirname -- "${path}")"
    base="$(basename -- "${path}")"
    while [[ ! -d "${dir}" && ! -L "${dir}" ]]; do
      base="$(basename -- "${dir}")/${base}"
      dir="$(dirname -- "${dir}")"
    done
    if [[ -L "${dir}" && ! -d "${dir}" ]]; then
      link="${dir}"
      tail="/${base}"
    else
      dir="$(cd -P -- "${dir}" && pwd -P)" || return 1
      path="${dir%/}/${base}"
      if [[ ! -L "${path}" ]]; then
        printf '%s' "${path}"
        return 0
      fi
      link="${path}"
      tail=""
    fi
    hops=$((hops + 1))
    [[ "${hops}" -le 40 ]] || return 1
    target="$(readlink -- "${link}")" || return 1
    [[ "${target}" == /* ]] || target="$(dirname -- "${link}")/${target}"
    path="${target}${tail}"
  done
}

# Case-insensitive on purpose: macOS volumes (APFS, HFS+) are case-insensitive by default, so
# .ENV, .SSH/authorized_keys and Credentials.json name the same files as their lowercase forms.
lowercase() { printf '%s' "${1}" | tr '[:upper:]' '[:lower:]'; }

is_sensitive_path() {
  local lc
  lc="$(lowercase "${1}")"
  case "${lc}/" in
    */.ssh/* | */.aws/* | */.gnupg/*) return 0 ;;
    *) : ;;
  esac
  [[ "$(basename -- "${lc}")" =~ ${SENSITIVE_NAME_RE} ]]
}

# Block with one of this hook's codes. Args: $1=code  $2=message  $3=suggestion.
block_write() {
  local context
  # shellcheck disable=SC2016  # $p is a jq variable
  context="$(jq -cn --arg p "${FILE_PATH}" '{file_path:$p}' 2>/dev/null)" || context='{}'
  emit_error "${1}" "block" "${2}" "${3}" "${context}"
  exit 2
}

# 3a. Resolve the target once, for the harness controls, both exemptions and the general rule.
#     Two physical readings are judged, because the host may hand the path to the kernel as written
#     or collapse its `..` segments first: the collapsed path's physical path, and the physical path
#     of the path as written (`memory/link/../config` with `link` → ~/.aws/sso is ~/.aws/config to
#     the kernel and memory/config once collapsed). A target is sensitive when either reading is.
#     RESOLVED=1 only when both readings resolved; anything that needs a judgment blocks without it.
RESOLVED=0
PHYSICAL_PATH=""
WRITTEN_PHYSICAL=""
if [[ "${NORM_PATH}" == /* ]]; then
  WRITTEN_PATH="${JUDGED_PATH}"
  # shellcheck disable=SC2088  # literal ~ detection, expanded by hand (hook_normalize_path does the same)
  if [[ "${WRITTEN_PATH}" == '~' ]]; then
    WRITTEN_PATH="${HOME}"
  elif [[ "${WRITTEN_PATH}" == '~/'* ]]; then
    WRITTEN_PATH="${HOME}/${WRITTEN_PATH#\~/}"
  fi
  # shellcheck disable=SC2310  # an unresolvable chain leaves RESOLVED=0, which blocks below
  if PHYSICAL_PATH="$(get_physical_path "${NORM_PATH}" 2>/dev/null)"; then
    # shellcheck disable=SC2310
    if WRITTEN_PHYSICAL="$(get_physical_path "${WRITTEN_PATH}" 2>/dev/null)"; then
      # A `..` left in the written reading follows a component that does not exist, so it is lexical.
      WRITTEN_PHYSICAL="$(hook_normalize_path "${WRITTEN_PHYSICAL}")"
      RESOLVED=1
    else
      WRITTEN_PHYSICAL=""
    fi
  else
    PHYSICAL_PATH=""
  fi
fi

# 0 when any reading of the target is sensitive. Call only with RESOLVED=1.
is_sensitive_target() {
  # shellcheck disable=SC2310  # predicate calls
  is_sensitive_path "${NORM_PATH}" || is_sensitive_path "${PHYSICAL_PATH}" \
    || is_sensitive_path "${WRITTEN_PHYSICAL}"
}

# 3b. Harness controls. The settings files decide which hooks run, so a write to one is blocked for
#     every caller, subagents included: ~/.claude/settings.json, settings.local.json, a project's
#     .claude/settings*.json, and the project-tools trust file, the approval-lookup port pin and the integrity verdict
#     dir (is_trust_place).
#     The answer settings (is_answer_settings) and the live harness code (is_harness_code) are blocked for every
#     caller too. The rule trees and the scripts outside scripts/lib/ (is_delegated_tree) stay editable by a
#     subagent but not by a direct orchestrator write.
#     The directory CLAUDE_CONFIG_DIR names is the active profile's config root, whatever it is
#     called: its settings.json and settings.local.json count as settings files and its hooks/ as
#     harness code. A relative CLAUDE_CONFIG_DIR is anchored to the directory the host was started
#     in, which the hook cannot know (its own working directory and the payload cwd may both differ),
#     so every directory whose path ends with the value counts as the config root; a value with
#     nothing left after its leading `.` and `..` parts makes that every directory.
#     Judged on the path as written and on both physical readings (step 3a), lowercased. GA_ALLOW_HARNESS_WRITES=1 in
#     the environment Claude Code was started with lifts every one of these blocks for a session the user means it.
is_harness_settings() {
  case "${1}" in
    */.claude/settings.json | */.claude/settings.local.json) return 0 ;;
    *) : ;;
  esac
  local config_dir
  for config_dir in ${HARNESS_CONFIG_DIRS[@]+"${HARNESS_CONFIG_DIRS[@]}"}; do
    if [[ "${1}" == "${config_dir}/settings.json" || "${1}" == "${config_dir}/settings.local.json" ]]; then
      return 0
    fi
  done
  if [[ "${HARNESS_CONFIG_RELATIVE}" -eq 1 ]]; then
    case "/${1#/}" in
      *"${HARNESS_CONFIG_TAIL}/settings.json" | *"${HARNESS_CONFIG_TAIL}/settings.local.json") return 0 ;;
      *) : ;;
    esac
  fi
  is_trust_place "${1}"
}
# The project-tools trust file, the approval-lookup port pin and the integrity verdict dir: where this hook's data root
# has them, and below every home of HARNESS_HOMES, because a project's settings can move HOME and the data root while
# the reader of the integrity dir asks the account database. Args: $1=lowercased path.
is_trust_place() {
  local place home
  for place in "${HOOK_PROJECT_TOOLS_TRUST}" "${HOOK_MONITOR_PORT_PIN}" "${HOOK_INTEGRITY_DIR}"; do
    [[ "${1}/" == "$(lowercase "${place}")"/* ]] && return 0
    place="$(lowercase "${place#"${HOOK_DATA_DIR}/"}")"
    for home in "${HARNESS_HOMES[@]}"; do
      [[ "${1}/" == "${home}/.glass-atrium/data/${place}"/* ]] && return 0
    done
  done
  return 1
}
# The waiting line's folder (hooks/lib/line-store.sh → _GA_LINE_DIR_NAME), known by its name under any data root: the
# wait command of a script may read another root than this hook. Args: $1=lowercased path.
is_line_store() {
  [[ "${1}/" == */ga-waiting-line/* ]]
}
# The switch and keys for answering a permission prompt from the Queue page: the administrator's folder and the
# account's half, as hooks/lib/permission-answer.sh reads them. Args: $1=lowercased path.
is_answer_settings() {
  local home
  for home in "${HARNESS_HOMES[@]}"; do
    case "${1}/" in
      /etc/glass-atrium/* | /private/etc/glass-atrium/* | "${home}"/.glass-atrium/data/queue-answer/*) return 0 ;;
      *) : ;;
    esac
  done
  return 1
}
# The live harness code: the hooks, what they and the glass-atrium command load, and the monitor that shows the owner
# a waiting prompt. Whole folders, because an agent that may edit one guard opens the rest first.
# Args: $1=lowercased path.
is_harness_code() {
  local home config_dir
  for home in "${HARNESS_HOMES[@]}"; do
    case "${1}/" in
      "${home}"/.claude/hooks/* | "${home}"/.glass-atrium/hooks/* | "${home}"/.glass-atrium/lib/* | \
        "${home}"/.glass-atrium/scripts/lib/* | "${home}"/.glass-atrium/monitor/* | \
        "${home}"/.glass-atrium/glass-atrium/*) return 0 ;;
      *) : ;;
    esac
  done
  for config_dir in ${HARNESS_CONFIG_DIRS[@]+"${HARNESS_CONFIG_DIRS[@]}"}; do
    if [[ "${1}/" == "${config_dir}"/hooks/* ]]; then return 0; fi
  done
  [[ "${HARNESS_CONFIG_RELATIVE}" -eq 1 && "/${1#/}/" == *"${HARNESS_CONFIG_TAIL}"/hooks/* ]]
}
# Args: $1=lowercased path.
is_delegated_tree() {
  local home
  for home in "${HARNESS_HOMES[@]}"; do
    case "${1}/" in
      "${home}"/.glass-atrium/rules/* | "${home}"/.glass-atrium/scoped/* | "${home}"/.glass-atrium/scripts/*) return 0 ;;
      *) : ;;
    esac
  done
  return 1
}
# macOS mounts the volume of the home folders under /System/Volumes/Data as well, and no symlink says so: a path
# there is judged a second time without that prefix.
HARNESS_PATHS=()
for harness_path in "${NORM_PATH}" "${PHYSICAL_PATH}" "${WRITTEN_PHYSICAL}"; do
  [[ -n "${harness_path}" ]] || continue
  harness_path="$(lowercase "${harness_path}")"
  HARNESS_PATHS+=("${harness_path}")
  if [[ "${harness_path}" == /system/volumes/data/* ]]; then
    HARNESS_PATHS+=("${harness_path#/system/volumes/data}")
  fi
done
# The account's own home counts beside HOME: a project's settings can move HOME, and the readers of the answer settings
# and of the integrity dir ask the account database.
# shellcheck disable=SC2310  # a failed or missing lookup leaves HOME alone
if ! ACCOUNT_HOME="$(project_guard_get_account_home 2>/dev/null)"; then ACCOUNT_HOME="${HOME}"; fi
HARNESS_HOMES=()
for harness_home in "${HOME}" "${ACCOUNT_HOME}"; do
  HARNESS_HOMES+=("$(lowercase "${harness_home%/}")")
  if HARNESS_HOME_PHYSICAL="$(cd -P -- "${harness_home}" 2>/dev/null && pwd -P)"; then
    HARNESS_HOMES+=("$(lowercase "${HARNESS_HOME_PHYSICAL%/}")")
  fi
done
# Both readings of the profile's config root: as written (absolute only) and physical (when it exists).
# A relative value: HARNESS_CONFIG_TAIL is "/<value>" without its leading `..` parts, or "" when
# nothing is left, and is matched at the end of any directory path.
HARNESS_CONFIG_DIRS=()
HARNESS_CONFIG_RELATIVE=0
HARNESS_CONFIG_TAIL=""
if [[ -n "${CLAUDE_CONFIG_DIR:-}" ]]; then
  HARNESS_CONFIG_DIR="$(hook_normalize_path "${CLAUDE_CONFIG_DIR}")"
  if [[ "${HARNESS_CONFIG_DIR}" == /* ]]; then
    HARNESS_CONFIG_DIRS+=("$(lowercase "${HARNESS_CONFIG_DIR%/}")")
  else
    HARNESS_CONFIG_RELATIVE=1
    while [[ "${HARNESS_CONFIG_DIR}" == ".." || "${HARNESS_CONFIG_DIR}" == "../"* ]]; do
      HARNESS_CONFIG_DIR="${HARNESS_CONFIG_DIR#..}"
      HARNESS_CONFIG_DIR="${HARNESS_CONFIG_DIR#/}"
    done
    if [[ -n "${HARNESS_CONFIG_DIR}" ]]; then
      HARNESS_CONFIG_TAIL="/$(lowercase "${HARNESS_CONFIG_DIR}")"
    fi
  fi
  if HARNESS_CONFIG_DIR="$(cd -P -- "${CLAUDE_CONFIG_DIR}" 2>/dev/null && pwd -P)"; then
    HARNESS_CONFIG_DIRS+=("$(lowercase "${HARNESS_CONFIG_DIR%/}")")
  fi
fi
DELEGATED_TREE=0
if [[ "${GA_ALLOW_HARNESS_WRITES:-0}" != "1" ]]; then
  for harness_path in "${HARNESS_PATHS[@]}"; do
    # shellcheck disable=SC2310  # predicate calls
    if is_line_store "${harness_path}"; then
      block_write "DEL-005" \
        "Write blocked: the waiting line's folder records who holds a named lock, so no agent edits it" \
        "Take or give back a lock with scripts/ga-wait.sh"
    fi
    # shellcheck disable=SC2310  # predicate calls
    if is_harness_settings "${harness_path}"; then
      block_write "DEL-005" \
        "Write blocked: Claude Code settings decide which hooks run, so no agent edits them" \
        "Ask the user to make this settings change themselves"
    fi
    # shellcheck disable=SC2310  # predicate calls
    if is_answer_settings "${harness_path}"; then
      block_write "DEL-005" \
        "Write blocked: these settings decide whether the Queue page may answer a permission prompt, so no agent edits them" \
        "Ask the user to change them in a terminal with glass-atrium queue-answer"
    fi
    # shellcheck disable=SC2310  # predicate calls
    if is_harness_code "${harness_path}"; then
      block_write "DEL-005" \
        "Write blocked: this file is part of the installed harness code, which no agent edits in place" \
        "Change it in the repository, from where glass-atrium update installs it, or ask the user to make the change"
    fi
    # shellcheck disable=SC2310  # predicate calls
    if is_delegated_tree "${harness_path}"; then DELEGATED_TREE=1; fi
  done
fi

# 4. Extract agent_id — if present, this is a sub-agent, so pass.
#    Intended predicate call (hook_is_subagent returns 0/1) → SC2310 disabled.
# shellcheck disable=SC2310
if hook_is_subagent "${INPUT}"; then
  exit 0
fi

# 5. Orchestrator write → block a sensitive target; anything else is direct work.
#    The fail-closed trap set before step 2 keeps acting; the caller is known to be the orchestrator
#    from here, so the record's suggestion names delegation.
INTERNAL_ERROR_SUGGESTION="Delegate the edit to a sub-agent"

# 5. (cont.) Rule trees and scripts (step 3b): a subagent may maintain them, the orchestrator
#    may not write them directly.
if [[ "${DELEGATED_TREE}" -eq 1 ]]; then
  block_write "DEL-005" \
    "Orchestrator direct write blocked: the harness's own rules and scripts are never a direct edit" \
    "Delegate the change to a sub-agent (glass-atrium-dev-shell for scripts), or ask the user"
fi

# 5a. Allowed basename (recorded in step 2): pass when the target resolved, no reading of it is
#     sensitive, and both physical readings carry an allowed name too. A relative path is judged
#     joined to the payload cwd; with no cwd to anchor it, it falls through and blocks below.
if [[ "${ALLOWED_BASENAME}" -eq 1 && "${RESOLVED}" -eq 1 ]]; then
  # shellcheck disable=SC2310  # predicate calls
  if ! is_sensitive_target && is_allowed_basename "${PHYSICAL_PATH}" \
    && is_allowed_basename "${WRITTEN_PHYSICAL}"; then
    exit 0
  fi
fi

# 5b. Session-state memory/ path (recorded in step 3): pass when it resolved and no reading of it is
#     sensitive. Anything else — a sensitive name, a link into a sensitive dir, a relative path with
#     no cwd to anchor it — falls through to the general rule and blocks there.
if [[ "${MEMORY_SESSION_STATE:-0}" -eq 1 && "${RESOLVED}" -eq 1 ]]; then
  # shellcheck disable=SC2310  # predicate call
  if ! is_sensitive_target; then
    exit 0
  fi
fi

# 5c. General rule. A sensitive reading blocks first, so a relative spelling of a sensitive file is
#     named as one; then a relative path outside the exemptions fails closed, as it always has.
# shellcheck disable=SC2310  # predicate calls
if is_sensitive_path "${NORM_PATH}" || { [[ "${RESOLVED}" -eq 1 ]] && is_sensitive_target; }; then
  block_write "DEL-004" \
    "Orchestrator direct write blocked: sensitive file (.env, secrets, credentials or a key)" \
    "Never a direct edit — ask the user, or delegate the change to a sub-agent with the user's explicit approval"
fi
[[ "${RELATIVE_INPUT}" -eq 0 && "${NORM_PATH}" == /* ]] || block_write "DEL-004" \
  "Orchestrator direct write blocked: a relative path cannot be judged against the sensitive-file rule" \
  "Retry with the absolute path, or delegate the edit to a sub-agent"
[[ "${RESOLVED}" -eq 1 ]] || block_write "DEL-004" \
  "Orchestrator direct write blocked: the path's symlink chain could not be resolved (unreadable link or a loop), so it cannot be judged against the sensitive-file rule" \
  "Retry with the resolved path, or delegate the edit to a sub-agent"
exit 0
