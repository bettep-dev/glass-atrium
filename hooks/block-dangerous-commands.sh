#!/usr/bin/env bash
# PreToolUse(Bash) — heuristic filter for destructive deletions and for commands that print environments or the arguments
# of processes nobody picked by number, NOT a security boundary.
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
# Listing and dump rows: lib/process_listing.py reads the command as a shell splits it and names the row, so a mere
# mention of a form passes; the head of that file lists the forms it does not see, and which pass.
#
# Confinement belongs to the tool-grant layer, not here. See plan clauded-docs/290 UD-1 (the blanket shell grant makes the config path-allowlists decorative).
#
# Constraints:
#   - Non-reliance (UD-1): nothing in the harness may cite this hook as a capability control, mitigation, or compensating factor. It is a heuristic backstop, never a control.
set -Eeuo pipefail
IFS=$'\n\t'

# shellcheck source-path=SCRIPTDIR source=hook-utils.sh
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

if [[ -r "${BASH_SOURCE%/*}/lib/bounded-wait.sh" ]]; then
  # Unreadable → no verdict of the listing judge (get_listing_row), never an unbounded run of it.
  # shellcheck source-path=SCRIPTDIR source=lib/bounded-wait.sh
  source "${BASH_SOURCE%/*}/lib/bounded-wait.sh"
fi

# Payload names: an inherited export would carry them into every child's environment, capped per string on Linux.
export -n INPUT CMD JOINED SHELL_LINES input spelled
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
# shellcheck disable=SC2016  # literal \$ in an ERE — matches the $HOME text, never expands
readonly RM_TARGETS='('"${QUOTE}"'?(/($|[^a-zA-Z])|/\*|\.\.)|~|"?\$\{?HOME\}?|(\.|'"${QUOTE}"'\./*'"${QUOTE}"')/*'"${HOOK_DOT_END_ERE}"')'
# Order-robust rm flag-run: any flag order/split, ≥1 r/R flag (or --recursive), long options such as
# --no-preserve-root anywhere in the run, optional -- end-of-options marker before the target, RM_TARGETS
# target set. Subsumes the fixed `rm -rf <target>` spellings (verified: the general row alone matches every
# wipe target above, including the -- form).
readonly RM_FLAG='(-[a-zA-Z]+\s+|--[a-zA-Z][a-zA-Z-]*\s+)'
readonly RM_WIPE_PATTERN='rm\s+'"${RM_FLAG}"'*(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\s+'"${RM_FLAG}"'*(--\s+)?'"${RM_TARGETS}"

# One `name=pattern` row per deletion heuristic, folded into a single ERE alternation below;
# the name is the only command-derived datum the block output carries.
# A pattern matches anywhere in the text, a quoted mention included → no listing row here (get_listing_row).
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

# TUNE: seconds the listing judge may take, more than its own JUDGE_SECS; a longer run counts as no verdict
readonly LISTING_JUDGE_SECS=10
# The match without a verdict: the programs the listing judge knows to list something (its LISTERS and BUILTINS), and the
# process folder. echo, printf and print, which it judges too, are left out: a refusal by name would stop most scripts.
readonly LISTING_PROGRAMS='ps|pgrep|pkill|env|printenv|export|declare|typeset|readonly|set|launchctl|systemctl|docker|docker-compose|podman|kubectl'
readonly LISTING_NAMED='(^|[^a-zA-Z0-9_.-])('"${LISTING_PROGRAMS}"')($|[^a-zA-Z0-9_.-])|/proc/'
readonly LISTING_HINT='Keep the number of a process when you start it: scripts/ga-wait.sh pid <number> says whether it still runs, or waits for its end. Without a number, pgrep -f <text> prints numbers only; it may find other processes too'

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

# Row name of a listing or a dump, empty for a pass. Args: $1=command text
# No verdict (judge or bounded wait missing, a failure, the time limit, an answer that is no row) → a text that names a
# listing program is refused, any other passes: a broken judge opens no listing and stops no other command. The echo of a
# secret-named variable is such another one (LISTING_PROGRAMS).
get_listing_row() {
  local answer
  # shellcheck disable=SC2310  # the status says whether the answer is a verdict
  if answer="$(printf '%s' "${1}" | run_with_deadline "${LISTING_JUDGE_SECS}" \
    python3 -I -S "${BASH_SOURCE%/*}/lib/process_listing.py" 2>/dev/null)"; then
    case "${answer}" in
      "" | process-environment | process-arguments | environment-dump | unreadable-listing)
        printf '%s' "${answer}"
        return 0
        ;;
      *) ;;
    esac
  fi
  # shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
  if printf '%s' "${1}" | drain_after grep -qE "${LISTING_NAMED}"; then
    printf 'unjudged-listing'
  fi
}

# Refuse under a listing row, with the row's own message and hint. Args: $1=row name
block_listing() {
  local message hint=""
  case "${1}" in
    process-environment)
      message='Process listing blocked: this form can print the environment of other processes, secrets included'
      hint="${LISTING_HINT}"
      ;;
    process-arguments)
      message='Process listing blocked: this form prints the full arguments of processes you did not pick by number'
      hint="${LISTING_HINT}"
      ;;
    environment-dump)
      message='Environment dump blocked: this command prints variables of the shell or of a container, secrets included'
      hint='Test one name and print only whether it is set, never its value'
      ;;
    *) message='Command blocked: it names a program that lists processes or environments, and its form could not be judged. Write it in a plain form' ;;
  esac
  emit_error "SEC-010" "block" "${message}" "${hint}" "{\"row\":\"${1}\"}"
  exit 2
}

# Refuse a text that a deletion row matches, as it stands or with its continued lines joined; a failed join leaves the text
# as it stands. Args: $1=command text
block_deletion() {
  local spelled row
  local -a spellings=("${1}")
  # shellcheck disable=SC2310  # the join's status is the verdict; errexit has nothing else to catch
  if [[ "${1}" == *\\$'\n'* ]] && JOINED=$(hook_join_continued_lines "${1}"); then
    spellings+=("${JOINED}")
  fi
  # One grep per spelling on the pass path; the per-row lookup runs only once a match is certain.
  for spelled in "${spellings[@]}"; do
    # shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
    if printf '%s' "${spelled}" | drain_after grep -qE "${PATTERN}"; then
      row="$(get_matched_row "${spelled}")"
      if [[ -n "${row}" ]]; then
        # Row names are script literals → the hand-built context stays valid JSON on the jq-less fallback.
        emit_error "SEC-010" "block" \
          "Dangerous system command blocked" \
          "This hook blocks the command whatever the approval; if the user wants it run, ask them to run it themselves" \
          "{\"row\":\"${row}\"}"
        exit 2
      fi
    fi
  done
}

block_deletion "${CMD}"
# The judge joins continued lines and reads the lines of a shell itself → the typed copy alone.
if [[ -n "${CMD}" ]]; then
  LISTING_ROW="$(get_listing_row "${CMD}")"
  [[ -z "${LISTING_ROW}" ]] || block_listing "${LISTING_ROW}"
fi
# shellcheck disable=SC2310  # a failed reading leaves its record and the lines read so far
SHELL_LINES=$(hook_get_shell_lines "${CMD}") || true
[[ -z "${SHELL_LINES}" ]] || block_deletion "${SHELL_LINES}"
exit 0
