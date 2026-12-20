#!/usr/bin/env bash
# target-files.sh — the plan Target Files extractors read by the drift advisory
# (validate-scope-drift.sh, SCOPE-070). Kept out of lib/scope-match.sh, an A/A scope file
# (autoagent/daemon_cycle_parts/aa_contract.py AA.SCOPE.FILES), so a change here leaves the A/A fingerprint alone.
# Requires drain_after (lib/pipe-drain.sh) in the sourcing shell. Bash 3.2+ (macOS stock).
#
# extract_target_files_section — html `<section id="target-files">` slice → newline list.
# extract_target_files_heading — md `## Target Files` list → its lines.
#
# A plan carries exactly ONE Target Files list (agents/glass-atrium-intel-planner.md, Target-Files
# Section). A body with more than one gives no way to know which is the list, so both extractors
# print nothing and return 3 for it: never the first, the last, or the two joined.

# Extract path-like tokens from the `<section id="target-files">` slice → newline list.
# Relies on the T1 flat-leaf contract (slices to the first </section>). sed-only (no awk).
# P1 nesting guard: a nested opening <section> in the slice violates the leaf contract, so the
# slice may be a truncated list — print nothing and return 3, never a guessed list. Each reader
# picks its own answer: the drift advisory reads it as no list, the delegation gate fails closed.
# Args: $1=html body. Prints the cleaned list to stdout (empty when the section is absent).
# Returns 0 (list, or no section) · 3 (parse anomaly: a nested <section>, or more than one section
# of this id).
extract_target_files_section() {
  local body="${1}"
  # Flatten to one line, then slice between opening tag and first </section>.
  local flattened from_open sliced open_count
  flattened="$(printf '%s' "${body}" | tr '\n' ' ')"

  # More than one opening tag of this id → the parse-anomaly status. (The slice below would keep
  # what follows the LAST one and drop every earlier list without a word.)
  # shellcheck disable=SC2312  # grep -o finding nothing is the count 0, answered by the || true
  open_count="$(printf '%s' "${flattened}" \
    | { grep -o '<section[^>]*id="target-files"[^>]*>' || true; } | wc -l | tr -d ' ')"
  ((open_count <= 1)) || return 3

  # After the opening tag (close not yet applied) — source for the nesting guard.
  from_open="$(printf '%s' "${flattened}" \
    | sed -n 's/.*<section[^>]*id="target-files"[^>]*>\(.*\)/\1/p')"
  [[ -z "${from_open}" ]] && return 0

  sliced="$(printf '%s' "${from_open}" | sed 's/<\/section>.*//')"
  [[ -z "${sliced}" ]] && return 0

  # P1 guard: nested opening <section> → leaf violation → the parse-anomaly status.
  # shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
  if printf '%s' "${sliced}" | drain_after grep -q '<section[^>]*>'; then
    return 3
  fi

  # <li>/<br> → newlines (one item per line), then strip remaining tags + decode entities.
  # &amp; is decoded LAST: decoded first, `&amp;lt;` (the text "&lt;") would turn into "<".
  # shellcheck disable=SC2312  # the sourcing hook runs under pipefail, so no stage's status is masked
  printf '%s' "${sliced}" \
    | sed 's/<li[^>]*>/\n/g; s/<\/li>/\n/g; s/<br[^>]*>/\n/g' \
    | sed 's/<[^>]*>//g' \
    | sed 's/&lt;/</g; s/&gt;/>/g; s/&amp;/\&/g'
}

# Extract the md `## Target Files` list, up to the next `## ` heading (case-insensitive initials,
# English-only). One definition for the PLAN_FILE leg and the monitor leg's md plans.
# Args: $1=md body. Prints the list to stdout (empty when the heading is absent).
# Returns 0 (list, or no heading) · 3 (parse anomaly: the heading stands more than once).
extract_target_files_heading() {
  local heading_re='^##[[:space:]]+[Tt]arget [Ff]iles'
  local heading_count
  # shellcheck disable=SC2312  # grep -c prints 0 and returns 1 on no match, answered by the || true
  heading_count="$(printf '%s\n' "${1}" | { grep -cE "${heading_re}" || true; })"
  ((heading_count <= 1)) || return 3
  printf '%s\n' "${1}" | sed -E -n "/${heading_re}/,/^## /{ /${heading_re}/d; /^## /d; p; }"
}
