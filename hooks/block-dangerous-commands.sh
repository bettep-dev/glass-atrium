#!/usr/bin/env bash
# PreToolUse(Bash) — destructive-deletion heuristic filter, NOT a security boundary.
# Bar-raising text match only: raises the cost of an obvious mistake, does not confine a determined caller.
#
# Known bypass classes (OUT of scope — each defeats a literal text match; extending the list is an unwinnable arms race):
#   - variable indirection          — X=rm; "$X" -rf /
#   - aliasing / indirect naming     — a renamed or shadowed binary
#   - encoding / obfuscation         — base64 -d <<<… | sh
#   - redirect / inline interpreter  — writes outside the matched forms
#
# Trash exception (rm-wipe row only): a command whose every rm deletes only single named entries directly in the
# home Trash passes; the judge (lib/trash_rm.py) reads the text alone, and any parse doubt keeps the block.
#
# Confinement belongs to the tool-grant layer, not here. See plan clauded-docs/290 UD-1 (the blanket shell grant makes the config path-allowlists decorative).
#
# Constraints:
#   - Non-reliance (UD-1): nothing in the harness may cite this hook as a capability control, mitigation, or compensating factor. It is a heuristic backstop, never a control.
set -Eeuo pipefail
IFS=$'\n\t'

source "${BASH_SOURCE%/*}/hook-utils.sh"
if [[ -r "${BASH_SOURCE%/*}/lib/pipe-drain.sh" ]]; then
  # shellcheck source=lib/pipe-drain.sh
  source "${BASH_SOURCE%/*}/lib/pipe-drain.sh"
else
  # Library missing or unreadable → the same drain_after in place, so the hook keeps its verdict.
  # A test, not a failed source: bash 3.2 exits on a missing sourced file even inside a condition.
  drain_after() {
    local rc=0
    "$@" || rc=$?
    cat >/dev/null || true
    return "${rc}"
  }
fi

# Payload names: an inherited export would carry them into every child's environment, capped per string on Linux.
export -n INPUT CMD JOINED input spelled
INPUT=$(hook_read_input)

# Fail-closed on a python3-less PATH, but ONLY when there is real input to guard.
# WHY: without python3, hook_get_tool_input degrades to EMPTY → zero pattern matches →
# a dangerous command silently ALLOWED; a security gate MUST refuse instead.
hook_require_python3_unless_empty "${INPUT}" "SEC-010" \
  "Dangerous-command gate unavailable: python3 is required to parse hook input"

# An envelope that is not a JSON object would read as an empty command (a silent allow): refuse it.
# shellcheck disable=SC2310  # predicate calls
if ! hook_input_is_empty "${INPUT}" && ! hook_input_parses "${INPUT}"; then
  emit_error "SEC-010" "block" "Dangerous-command gate: hook input is not a readable JSON object" \
    "Retry the command; a malformed hook envelope is refused rather than read as an empty command" "{}"
  exit 2
fi
CMD=$(hook_get_tool_input "${INPUT}" "command")

# Wipe-target set consumed by the order-robust rm flag-run row:
# root · /* · dot-dot (each optionally quoted) · tilde · $HOME / ${HOME} (optionally double-quoted) · cwd dot
# (optionally quoted, any trailing slashes) as the command's last word.
# Not targets, as the shell expands neither: a quoted tilde, a single-quoted $HOME.
readonly QUOTE="[\"']"
# What ends that command: the line's end or a ; & | < > at once or after a space; a comment or a numbered redirection
# only after a space, as .# and .2 are path names.
readonly DOT_END='(\s*([;&|<>]|$)|\s+(#|[0-9]+[<>]))'
# shellcheck disable=SC2016  # literal \$ in an ERE — matches the $HOME text, never expands
readonly RM_TARGETS='('"${QUOTE}"'?(/($|[^a-zA-Z])|/\*|\.\.)|~|"?\$\{?HOME\}?|(\.|'"${QUOTE}"'\./*'"${QUOTE}"')/*'"${DOT_END}"')'
# Order-robust rm flag-run: any flag order/split, ≥1 r/R flag (or --recursive), long options such as
# --no-preserve-root anywhere in the run, optional -- end-of-options marker before the target, RM_TARGETS
# target set. Subsumes the fixed `rm -rf <target>` spellings (verified: the general row alone matches every
# wipe target above, including the -- form).
readonly RM_FLAG='(-[a-zA-Z]+\s+|--[a-zA-Z][a-zA-Z-]*\s+)'
readonly RM_WIPE_PATTERN='rm\s+'"${RM_FLAG}"'*(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\s+'"${RM_FLAG}"'*(--\s+)?'"${RM_TARGETS}"

# One `name=pattern` row per deletion heuristic, folded into a single ERE alternation below;
# the name is the only command-derived datum the block output carries.
# Deletion rows only: a wipe, a raw-device overwrite, a filesystem format.
DANGEROUS_PATTERNS=(
  "rm-wipe=${RM_WIPE_PATTERN}"
  'dd-if=dd\s+if='
  'dd-of=dd\s+([^;&|]*\s)?of=/dev/'
  'mkfs=mkfs\.|mkfs\s+(-|/dev/)'
)

# Top-level `|` is the lowest ERE precedence, so each row's internal groups stay intact.
PATTERN=""
for row in "${DANGEROUS_PATTERNS[@]}"; do
  PATTERN="${PATTERN:+${PATTERN}|}${row#*=}"
done

# Status 0 → every rm deletes only home-Trash entries and the rest of the command carries no rm-wipe text.
# A judge failure of any kind, an unreadable judge file included, is status 1. Args: $1=command text
is_trash_only_rm() {
  local residual
  residual="$(python3 -I -S "${BASH_SOURCE%/*}/lib/trash_rm.py" <<<"${1}")" || return 1
  # shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
  if printf '%s' "${residual}" | drain_after grep -qE "${RM_WIPE_PATTERN}"; then
    return 1
  fi
}

# First matching row name, empty when only a Trash-entry rm matched. Args: $1=command text
get_matched_row() {
  local row
  for row in "${DANGEROUS_PATTERNS[@]}"; do
    # shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
    if printf '%s' "${1}" | drain_after grep -qE "${row#*=}"; then
      # shellcheck disable=SC2310  # the judge's status is the verdict
      if [[ "${row%%=*}" == "rm-wipe" ]] && is_trash_only_rm "${1}"; then
        continue
      fi
      printf '%s' "${row%%=*}"
      return 0
    fi
  done
}

# The command as typed, and with each backslash line break joined as the shell joins it: grep reads line by line,
# so no row sees both halves of a split command. The typed copy stays, as the shell joins no comment's line to the
# command below it.
# awk, not ${CMD//…}: bash 3.2 takes minutes to replace a thousand line breaks. A failed join leaves the typed
# copy alone.
SPELLINGS=("${CMD}")
if [[ "${CMD}" == *\\$'\n'* ]] \
  && JOINED=$(printf '%s' "${CMD}" | LC_ALL=C awk '{ ORS = sub(/\\$/, "") ? "" : RS } 1' 2>/dev/null); then
  SPELLINGS+=("${JOINED}")
fi

# One grep per spelling on the pass path; the per-row lookup runs only once a match is certain.
for spelled in "${SPELLINGS[@]}"; do
  # shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
  if printf '%s' "${spelled}" | drain_after grep -qE "${PATTERN}"; then
    MATCHED_ROW="$(get_matched_row "${spelled}")"
    if [[ -n "${MATCHED_ROW}" ]]; then
      # Row names are script literals → the hand-built context stays valid JSON on the jq-less fallback.
      emit_error "SEC-010" "block" \
        "Dangerous system command blocked" \
        "This hook blocks the command whatever the approval; if the user wants it run, ask them to run it themselves" \
        "{\"row\":\"${MATCHED_ROW}\"}"
      exit 2
    fi
  fi
done
exit 0
