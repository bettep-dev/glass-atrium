#!/usr/bin/env bash
# pii-scan.sh — PII release-gate scanner (personal paths · emails · hostnames · credentials).
#
# Blocks the publisher's personal identifying strings from leaking into release
#   artifacts. Called by the release-gate (T62) PII stage; the artifact-tree
#   check (T01) reuses directory mode.
# Patterns are derived at runtime from machine-identifying info ($HOME · $USER ·
#   git user.email · hostname) — hardcoding them would itself become tracked
#   PII, so that is forbidden. Single exception: the approved-disclosure
#   identifier constants (APPROVED_MAINTAINER_IDS — not PII per the maintainer
#   disclosure decision, see below).
# A fixed set of credential shapes (private key headers · GitHub · sk- style ·
#   AWS · Slack tokens) is scanned on every run, machine patterns or not. A line
#   carrying the marker "pii-scan: allow" is exempt from the credential shapes
#   only (test fixtures holding fake tokens).
# A worktree hit of either kind prints path:line, never the line: one line can hold
#   a machine pattern and a live secret.
# Every candidate file is read as text (grep -a). A file is skipped as binary only
#   when it holds a NUL byte, so neither its extension, a .gitattributes binary
#   mark nor grep's own guess can hide a text file from the scan.
# tracked mode reports two separate checks: worktree-clean (git grep, and the text
#   of each tracked link) · history-clean (git log -S pickaxe). A clean worktree can
#   still leave PII in history, so the two checks report via independent exit bits.
#
# Usage:
#   pii-scan.sh                  scan the git TRACKED set (worktree + history, release-gate)
#   pii-scan.sh --worktree-only  skip the history check (worktree only)
#   pii-scan.sh --no-machine-ids skip the machine-derived patterns (a CI runner's
#                                own HOME/USER/hostname are not the publisher's);
#                                the credential shapes still run
#   pii-scan.sh <dir>...         recursive scan of arbitrary trees (artifact mode, .git/node_modules excluded)
#   The two flags combine and come before any directory argument.
#
# Exit (bitwise-OR composition — separates the two checks in tracked mode):
#   0 = all clean
#   1 = worktree hit (worktree PII or a credential shape — gate FAIL, fix immediately)
#   2 = the scan did not finish: a precondition is unmet (no git / not a git repo / bad arguments / a name
#       that is not ASCII and a missing or failing python3), or a file, a folder or the history could not be read —
#       what the rest of the scan finds is named all the same, and no check passes
#   4 = history hit (history PII — a non-approved identifier persists in commit history, reported separately)
#   5 = worktree(1) + history(4) both hit · dir mode uses 0/1/2 only.
# shellcheck disable=SC2310  # a function called in a condition reports every failure by its status
set -Eeuo pipefail
IFS=$'\n\t'
# Paths and hit lines are bytes: in a UTF-8 locale grep drops a hit beside an invalid byte or a non-ASCII
#   letter, and read joins two entries when the first ends in an invalid byte.
export LC_ALL=C

# CDPATH emptied: a relative start would let the caller's list decide which folder cd enters
GA_ROOT="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
readonly GA_ROOT
# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "${GA_ROOT}/scripts/lib/path-guard.sh"

log() { printf '[pii-scan] %s\n' "$*"; }
fail() {
  print_read_errors
  printf '[pii-scan] ERROR: %s\n' "$*" >&2
  exit 2
}

# The first step that could not read or search everything, empty while none failed. The scan goes on past it, so that
#   what the rest finds is named; then no check passes and main ends with exit 2.
UNREAD_STEP=""
set_unread_step() { UNREAD_STEP="${UNREAD_STEP:-$1}"; }

# Messages of the tools that read, kept to the end: every search meets the same unreadable file again
READ_ERRORS=""
print_read_errors() {
  if [[ -s "${READ_ERRORS}" ]]; then
    sort -u -- "${READ_ERRORS}" >&2 || true # GA-ABSORB[handled@main]: UNREAD_STEP and fail set the exit status
  fi
}

# The one end of every failure no condition judged: what was not read never counts as clean.
# $1 = line · $2 = command. A subshell only passes the failure on, so the message comes once.
# shellcheck disable=SC2329  # invoked through the ERR trap below
stop_scan() {
  ((BASH_SUBSHELL == 0)) || exit 2
  fail "the scan stopped before its end, so nothing counts as clean — line $1: $2"
}
trap 'stop_scan "${LINENO}" "${BASH_COMMAND}"' ERR

# Only this repository and the scan's own arguments decide what grep and git read, not the caller's grep options
#   and git variables. git names the variables that tie it to a repository; the two that carry settings for one
#   run stay, because a runner can name a safe directory in them.
clear_caller_environment() {
  local names name
  unset GREP_OPTIONS GIT_LITERAL_PATHSPECS GIT_GLOB_PATHSPECS GIT_ICASE_PATHSPECS
  names="$(git rev-parse --local-env-vars)"
  while IFS= read -r name; do
    case "${name}" in
      GIT_CONFIG_PARAMETERS | GIT_CONFIG_COUNT) ;;
      *) unset "${name}" ;;
    esac
  done <<<"${names}"
}

# Approved-disclosure identifier allowlist — maintainer disclosure decision
#   (user-approved 2026-07-20).
# The maintainer identifiers (bettep username · /Users/bettep home path ·
#   hongdaesik88 email) are cleared for public-repo exposure — the
#   "hardcoding = tracked PII" principle inverts for approved identifiers (not
#   PII per the disclosure decision). The list excludes a derived pattern at
#   collection time ONLY on an EXACT full-string match against an entry —
#   partial/regex matching forbidden. The one other exclusion is a host name
#   under HOST_NAME_MIN_CHARS; everything else (longer host names · future
#   contributor emails/usernames) stays scanned.
APPROVED_MAINTAINER_IDS=(
  "bettep"
  "/Users/bettep"
  "hongdaesik88@gmail.com"
)
readonly APPROVED_MAINTAINER_IDS

# Pattern derivation
# Two parallel arrays (bash 3.2 — no associative arrays): PATTERNS[i] = fixed string,
# WORD_FLAGS[i] = "w" (word-boundary match — suppresses short-token partial-match false positives) or "".
PATTERNS=()
WORD_FLAGS=()

add_pattern() {
  # $1 = fixed string · $2 = "w" | "" — empty/duplicate/approved-disclosure identifiers are ignored (each pattern scanned once)
  local pat="$1" flag="${2:-}" existing approved
  [[ -n "${pat}" ]] || return 0 # GA-ABSORB[benign]: an empty pattern is a normal skip, not a failure
  for approved in "${APPROVED_MAINTAINER_IDS[@]}"; do
    if [[ "${pat}" == "${approved}" ]]; then
      # The pattern value itself keeps the existing masking convention (log length only)
      log "note: approved-disclosure identifier skipped (${#pat} chars)"
      return 0
    fi
  done
  for existing in "${PATTERNS[@]+"${PATTERNS[@]}"}"; do
    [[ "${existing}" == "${pat}" ]] && return 0
  done
  PATTERNS+=("${pat}")
  WORD_FLAGS+=("${flag}")
}

collect_patterns() {
  local email host local_host user
  # Prevents a set -u abort where USER is unset (root containers/cron/launchd/bash -lc) —
  #   prefer USER, else derive once via id -un and apply the same value to both patterns.
  user="${USER:-$(id -un)}"
  add_pattern "${HOME}" ""
  add_pattern "/Users/${user}" ""
  add_pattern "${user}" "w"
  # GA-ABSORB[handled@unset-email-else-branch]: unset email -> logged note below
  email="$(git -C "${GA_ROOT}" config user.email 2>/dev/null || true)"
  if [[ -n "${email}" ]]; then
    add_pattern "${email}" ""
  else
    log "note: git user.email unset — email pattern skipped"
  fi
  host="$(hostname -s 2>/dev/null || true)" # GA-ABSORB[handled@add_pattern-empty-guard]: empty host skipped there
  add_host_pattern "${host}"
  if command -v scutil >/dev/null 2>&1; then
    # GA-ABSORB[handled@add_pattern-empty-guard]: empty LocalHostName skipped there
    local_host="$(scutil --get LocalHostName 2>/dev/null || true)"
    [[ "${local_host}" == "${host}" ]] || add_host_pattern "${local_host}"
  fi
  add_unicode_forms
}

# An accented letter is one character or a letter and its accent, and the searches compare bytes → a pattern that is
#   not ASCII is searched in both forms, beside the form it came in.
# python3 -I: no module path of the caller decides what the forms are.
add_unicode_forms() {
  local i form forms
  for i in ${PATTERNS[@]+"${!PATTERNS[@]}"}; do
    [[ "${PATTERNS[${i}]}" == *[![:ascii:]]* ]] || continue
    forms="$(python3 -I -S -X utf8 -c 'import sys, unicodedata
for form in ("NFC", "NFD"): print(unicodedata.normalize(form, sys.argv[1]))' "${PATTERNS[${i}]}")"
    while IFS= read -r form; do add_pattern "${form}" "${WORD_FLAGS[${i}]}"; done <<<"${forms}"
  done
}

# A short host name ("mac", "build") is an ordinary word too → a pattern only from this length on.
readonly HOST_NAME_MIN_CHARS=6

add_host_pattern() {
  local name="$1"
  if [[ -n "${name}" && ${#name} -lt ${HOST_NAME_MIN_CHARS} ]]; then
    log "note: host name of ${#name} chars skipped — under ${HOST_NAME_MIN_CHARS} it also matches ordinary words"
    return 0
  fi
  add_pattern "${name}" "w"
}

# Public-identifier precision filter
# "<user>-dev" = the project's public GitHub org token — an identifier
#   deliberately exposed in release URLs (README · install.sh · pricing.json
#   update endpoint). grep -w treats the hyphen as a word boundary and
#   false-positives on the username substring inside the org token.
# Narrowly scoped (not a global gate relaxation): applies only to word-boundary
#   (w) patterns, and instead of allowing the whole line, only the org token is
#   stripped before re-checking — a real username outside the org token on the
#   same line still FAILs. The token derives from the runtime $USER (hardcoding
#   it here would itself become tracked PII).
filter_public_org() {
  # $1 = pattern · stdin = hit lines → pass through only lines that still match after the allowed token is stripped
  local pat="$1" line stripped match_status
  while IFS= read -r line; do
    stripped="${line//"${pat}-dev"/}"
    match_status=0
    printf '%s\n' "${stripped}" | grep -q -w -F -e "${pat}" || match_status=$?
    [[ "${match_status}" -le 1 ]] || return "${match_status}"
    if [[ "${match_status}" -eq 0 ]]; then printf '%s\n' "${line}" || return; fi
  done
}

# Credential shapes — fixed, not machine-derived, so they are tracked as plain
#   constants. ERE under LC_ALL=C; each shape carries its own left boundary so a
#   longer word ending in the prefix ("risk-…", "xghp_…") is not a hit.
#   CRED_NAMES[i] labels CRED_PATTERNS[i] in the log.
CRED_PATTERNS=(
  '-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----'
  '(^|[^A-Za-z0-9_])(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})'
  '(^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}'
  '(^|[^A-Z0-9])(AKIA|ASIA)[A-Z0-9]{16}([^A-Z0-9]|$)'
  '(^|[^A-Za-z0-9_])xox[abposr]-[A-Za-z0-9-]{10,}'
)
CRED_NAMES=(
  "private key header"
  "GitHub token"
  "sk- style API key"
  "AWS access key id"
  "Slack token"
)
readonly CRED_PATTERNS CRED_NAMES
readonly CRED_ALLOW_MARKER="pii-scan: allow"

# Candidate files (per mode) → TEXT_LIST, one NUL-terminated path per entry.
# tracked: git ls-files (paths relative to GA_ROOT) · dir: find under each dir
#   argument, .git/ and node_modules/ pruned at any depth, regular files only (the
#   grep -R recursion it replaces followed no symlinks either).
# A candidate is dropped as binary only when it holds a NUL byte. grep -I is used
#   first, purely to narrow which files get that byte check: every file it does
#   not report as text (its binary guess, or an empty file) is re-checked here, so
#   a text file grep mis-guesses is still scanned.
# A tracked link, submodule folder or deleted file stays in the list: git grep reads none of them and raises no
#   error, while it reports a file it may not reach. set_link_texts reads the links.
WORK_DIR=""
TEXT_LIST=""
BINARY_SKIPPED=0
# Runs one search in a sh of its own, because xargs folds every failing status into one: a match (0) and no match (1)
#   pass, any other status fails.
# shellcheck disable=SC2016  # expanded by that sh
readonly SEARCH_CHECK='command "$@" || [ "$?" -eq 1 ]'

# shellcheck disable=SC2329  # invoked through the EXIT trap set in main
cleanup_work_dir() {
  # shellcheck disable=SC2310  # guard verdict branched on — empty before build_text_list runs
  if ga_guard_path "${WORK_DIR}"; then rm -rf -- "${WORK_DIR:?}"; fi
}

list_candidates() {
  local mode="$1" dir list_status=0
  shift
  if [[ "${mode}" == "tracked" ]]; then
    list_tracked || list_status=$?
  else
    for dir in "$@"; do
      find "${dir}" \( -name .git -o -name node_modules \) -prune -o -type f -print0 || list_status=$?
    done
  fi
  return "${list_status}"
}

# $@ = more ls-files options
list_tracked() {
  git -C "${GA_ROOT}" ls-files -z "$@" -- ':(exclude)node_modules' ':(exclude,glob)**/node_modules/**'
}

# LINK_TEXTS[i] = the text of the tracked link LINK_PATHS[i] as the worktree holds it: where a link points, or the
#   content of the plain file that a checkout without links writes in its place.
LINK_PATHS=()
LINK_TEXTS=()
set_link_texts() {
  local entries="${WORK_DIR}/entries" entry path text
  list_tracked -s >"${entries}" 2>>"${READ_ERRORS}" || set_unread_step "listing the tracked links"
  while IFS= read -r -d '' entry; do
    path="${entry#*$'\t'}"
    if [[ -L "${path}" ]]; then
      text="$(readlink -- "${path}")" || set_unread_step "reading a tracked link"
    elif [[ "${entry}" == "120000 "* && -f "${path}" ]]; then
      text="$(cat -- "${path}" 2>>"${READ_ERRORS}")" || set_unread_step "reading a tracked link"
    else
      [[ "${entry}" != "120000 "* ]] || check_link_missing "${path}"
      continue
    fi
    LINK_PATHS+=("${path}")
    LINK_TEXTS+=("${text}")
  done <"${entries}"
}

# A tracked link that is not there holds nothing; one behind a folder without permission was not read
check_link_missing() {
  local message
  message="$(ls -d -- "$1" 2>&1)" && return 0
  case "${message}" in
    *": No such file or directory" | *": Not a directory") ;;
    *)
      printf '%s\n' "${message}" >>"${READ_ERRORS}"
      set_unread_step "reading a tracked link"
      ;;
  esac
}

build_text_list() {
  local mode="$1" path nul_count binaries=$'\n'
  shift
  WORK_DIR="$(mktemp -d -t pii-scan.XXXXXX)"
  local all="${WORK_DIR}/candidates" regular="${WORK_DIR}/regular" guess="${WORK_DIR}/text-guess" suspects="${WORK_DIR}/suspects"
  TEXT_LIST="${WORK_DIR}/text"
  READ_ERRORS="${WORK_DIR}/read-errors"
  list_candidates "${mode}" "$@" >"${all}" 2>>"${READ_ERRORS}" || set_unread_step "listing the files"
  if [[ "${mode}" == "tracked" ]]; then set_link_texts; fi
  # Plain grep fails on a dangling link, a folder or a deleted file → it gets regular files only
  while IFS= read -r -d '' path; do
    if [[ -f "${path}" && ! -L "${path}" ]]; then printf '%s\0' "${path}"; fi
  done <"${all}" >"${regular}"
  : >"${guess}"
  if [[ -s "${regular}" ]]; then
    xargs -0 sh -c "${SEARCH_CHECK}" sh grep -I -l -e '' -- <"${regular}" >"${guess}" 2>>"${READ_ERRORS}" \
      || set_unread_step "reading the files"
  fi
  # Suspects = candidates grep did not report as text. Newline-separated: a path
  #   holding a newline splits into fragments that name no file, so it is never
  #   marked binary and stays scanned.
  LC_ALL=C tr '\000' '\n' <"${all}" | LC_ALL=C sort -u >"${WORK_DIR}/all-sorted"
  LC_ALL=C sort -u "${guess}" >"${WORK_DIR}/guess-sorted"
  LC_ALL=C comm -23 "${WORK_DIR}/all-sorted" "${WORK_DIR}/guess-sorted" >"${suspects}"
  while IFS= read -r path; do
    [[ -L "${path}" || ! -f "${path}" ]] && continue
    # tr keeps only the NUL bytes; an unreadable file stays in the list, so the searches report it too
    nul_count="$({ LC_ALL=C tr -dc '\000' <"${path}" | wc -c; } 2>>"${READ_ERRORS}")" || {
      set_unread_step "reading the files"
      continue
    }
    if [[ "${nul_count// /}" -gt 0 ]]; then
      binaries+="${path}"$'\n'
      BINARY_SKIPPED=$((BINARY_SKIPPED + 1))
    fi
  done <"${suspects}"
  while IFS= read -r -d '' path; do
    [[ "${binaries}" == *$'\n'"${path}"$'\n'* ]] && continue
    printf '%s\0' "${path}"
  done <"${all}" >"${TEXT_LIST}"
}

# Scans (per mode)
# Output = hit lines for print_hit_locations: path TAB number, then ":" from grep or
#   TAB from git grep, then the matched text → the caller gates on hit presence.
# No match is a result, any other failure is the status of the search (SEARCH_CHECK), beside the hits it did find.
#   Machine patterns are -F fixed-string, credential shapes -E; every scan reads the TEXT_LIST files as text (-a).
# $1 = mode · remaining args = grep matching options (e.g. -w -F -e <pat>).
scan_text_list() {
  local mode="$1" search_status=0
  shift
  [[ -s "${TEXT_LIST}" ]] || return 0 # GA-ABSORB[benign]: no text file to read is zero hits, not a failure
  if [[ "${mode}" == "tracked" ]]; then
    scan_tracked_files "$@" || search_status=$?
    scan_link_texts "$@" || search_status=$?
    [[ "${search_status}" -eq 0 ]]
  else
    xargs -0 sh -c "${SEARCH_CHECK}" sh grep -a -H -n --null "$@" -- <"${TEXT_LIST}" 2>>"${READ_ERRORS}"
  fi | LC_ALL=C tr '\000' '\t'
}

# git grep over TEXT_LIST, $@ = its matching options. It names a file it could not read on stderr and exits 0 or
#   1 all the same, so its status alone is no proof: an "error:" line fails the search too.
scan_tracked_files() {
  local errors="${WORK_DIR}/git-grep-errors" messages search_status=0
  # --literal-pathspecs: a path holding glob characters names exactly that file
  # core.precomposeUnicode=false: git takes each path and pattern byte for byte, as the files hold them
  # --no-recurse-submodules: a submodule is another repository, so submodule.recurse adds none of its files
  # --no-color: the callers parse the output, and color.ui can force codes into it
  xargs -0 sh -c "${SEARCH_CHECK}" sh \
    git -C "${GA_ROOT}" -c core.precomposeUnicode=false --literal-pathspecs \
    grep --no-recurse-submodules --no-color -a -n --null "$@" -- \
    <"${TEXT_LIST}" 2>"${errors}" || search_status=$?
  messages="$(<"${errors}")" || return
  if [[ -n "${messages}" ]]; then printf '%s\n' "${messages}" >>"${READ_ERRORS}" || return; fi
  [[ "${search_status}" -eq 0 && $'\n'"${messages}" != *$'\n'"error: "* ]]
}

# grep over LINK_TEXTS, $@ = its matching options; the path of the link stands where grep names a file.
# SEARCH_CHECK keeps grep's no match apart from a here-string that could not be made: both end with 1.
# ponytail: one grep per link and pattern → one file of all texts once a tree tracks links by the hundred
scan_link_texts() {
  local i search_status=0
  for i in ${LINK_PATHS[@]+"${!LINK_PATHS[@]}"}; do
    sh -c "${SEARCH_CHECK}" sh grep -a -H -n --null --label="${LINK_PATHS[${i}]}" "$@" \
      <<<"${LINK_TEXTS[${i}]}" 2>>"${READ_ERRORS}" || search_status=$?
  done
  return "${search_status}"
}

# stdin hit lines minus those carrying CRED_ALLOW_MARKER.
drop_allowed_lines() {
  grep -a -v -F -e "${CRED_ALLOW_MARKER}" || [[ $? -eq 1 ]] # grep -v exits 1 when every hit carries the marker
}

# stdin hit lines → path:line each, never the matched text (it may hold a live secret).
print_hit_locations() {
  local line path rest
  while IFS= read -r line; do
    path="${line%%$'\t'*}"
    rest="${line#*$'\t'}"
    printf '%s:%s\n' "${path}" "${rest%%[!0-9]*}" || return
  done
}

# Tracked-HISTORY pickaxe — whether the pattern ever appeared in a HEAD-reachable commit.
# Uses -S (substring): the word-boundary flag only suppresses worktree false
#   positives; in history even a partial match is a real leak, so substring is
#   the correct signal. --all omitted — scoped to the same HEAD history range
#   as the git grep worktree mode. Output = the short hash of each matching commit
#   and nothing else: a subject or a signature can hold the pattern too.
# Set here, so a caller's git config cannot narrow the search: log.showRoot keeps the first commit in,
#   core.precomposeUnicode=false takes the pattern byte for byte, --no-textconv compares the stored bytes and not
#   what a diff driver makes of them.
scan_history() {
  local pat="$1"
  git -C "${GA_ROOT}" -c log.showRoot=true -c core.precomposeUnicode=false \
    log -S "${pat}" --no-textconv --format=%h --no-show-signature -- ':!node_modules'
}

# Check functions return the hit-pattern count via the global CHECK_HITS — the
#   human-readable hit lines go to stdout, so capturing the count via command
#   substitution would mix the two streams. bash 3.2 compatible (no name-refs) +
#   the serial-daemon assumption makes a single global slot safe.
CHECK_HITS=0

# Worktree check — every machine pattern, then every credential shape, over TEXT_LIST.
# CHECK_HITS = number of patterns that hit (>0 → worktree FAIL).
scan_worktree_check() {
  local mode="$1"
  local i pat flag hits
  CHECK_HITS=0
  # bash 3.2 + set -u: expanding an empty array's indices is unbound, so --no-machine-ids skips the loop
  for i in ${PATTERNS[@]+"${!PATTERNS[@]}"}; do
    pat="${PATTERNS[${i}]}"
    flag="${WORD_FLAGS[${i}]}"
    if [[ "${flag}" == "w" ]]; then
      hits="$(scan_text_list "${mode}" -w -F -e "${pat}" | filter_public_org "${pat}" | print_hit_locations)" \
        || set_unread_step "searching the files"
    else
      hits="$(scan_text_list "${mode}" -F -e "${pat}" | print_hit_locations)" || set_unread_step "searching the files"
    fi
    if [[ -n "${hits}" ]]; then
      # The pattern itself (personal info) is masked in the log — path:line alone locates the finding
      log "WORKTREE HIT pattern #$((i + 1)) (${#pat} chars):"
      printf '%s\n' "${hits}"
      CHECK_HITS=$((CHECK_HITS + 1))
    fi
  done
  for i in "${!CRED_PATTERNS[@]}"; do
    hits="$(scan_text_list "${mode}" -E -e "${CRED_PATTERNS[${i}]}" | drop_allowed_lines | print_hit_locations)" \
      || set_unread_step "searching the files"
    if [[ -n "${hits}" ]]; then
      log "WORKTREE HIT credential shape: ${CRED_NAMES[${i}]} (line content withheld):"
      printf '%s\n' "${hits}"
      CHECK_HITS=$((CHECK_HITS + 1))
    fi
  done
}

# History check (tracked mode only) — sums pickaxe commit counts per pattern.
# CHECK_HITS = number of patterns that hit (>0 → history FAIL — a non-approved identifier persists in history).
scan_history_check() {
  local i pat hits commit_count
  CHECK_HITS=0
  for i in "${!PATTERNS[@]}"; do
    pat="${PATTERNS[${i}]}"
    hits="$(scan_history "${pat}" 2>>"${READ_ERRORS}")" || set_unread_step "searching the history"
    if [[ -n "${hits}" ]]; then
      commit_count="$(printf '%s\n' "${hits}" | grep -c '' || true)" # GA-ABSORB[handled@commit_count-empty-guard]: the empty guard on the next line normalises a countless result; CHECK_HITS is driven by the non-empty hits test, not by this count
      [[ -z "${commit_count}" ]] && commit_count=0
      log "HISTORY HIT pattern #$((i + 1)) (${#pat} chars) — ${commit_count} commit(s):"
      printf '%s\n' "${hits}"
      CHECK_HITS=$((CHECK_HITS + 1))
    fi
  done
}

main() {
  command -v git >/dev/null 2>&1 || fail "git not found"
  clear_caller_environment

  local worktree_only="" machine_ids="1"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --worktree-only) worktree_only="1" ;;
      --no-machine-ids) machine_ids="" ;;
      --) shift; break ;;
      -*) fail "unknown option: $1" ;;
      *) break ;;
    esac
    shift
  done

  local mode
  if [[ $# -eq 0 ]]; then
    mode="tracked"
    git -C "${GA_ROOT}" rev-parse --git-dir >/dev/null 2>&1 \
      || fail "not a git repo: ${GA_ROOT} (tracked-set mode needs the GA repo)"
    cd -- "${GA_ROOT}" # git lists the tracked paths relative to it
  else
    mode="dir"
    [[ -z "${worktree_only}" ]] || fail "--worktree-only is tracked-mode only (no dir args allowed)"
    local dir
    for dir in "$@"; do
      [[ -d "${dir}" ]] || fail "not a directory: ${dir}"
    done
  fi

  if [[ -n "${machine_ids}" ]]; then
    collect_patterns
    log "patterns: ${#PATTERNS[@]} (derived from HOME/USER/email/hostname) + ${#CRED_PATTERNS[@]} credential shapes"
  else
    log "patterns: machine-derived set skipped (--no-machine-ids) + ${#CRED_PATTERNS[@]} credential shapes"
  fi
  local total=$((${#PATTERNS[@]} + ${#CRED_PATTERNS[@]}))

  trap cleanup_work_dir EXIT
  build_text_list "${mode}" "$@"
  log "binary files skipped (hold a NUL byte): ${BINARY_SKIPPED}"

  # Check 1: worktree-clean
  local exit_code=0
  log "check 1/2: worktree-clean (${mode} mode)"
  scan_worktree_check "${mode}"
  if [[ "${CHECK_HITS}" -gt 0 ]]; then
    log "worktree-clean: FAIL — ${CHECK_HITS}/${total} pattern(s) hit (publication halt — fix the worktree)"
    exit_code=$((exit_code | 1))
  elif [[ -n "${UNREAD_STEP}" ]]; then
    log "worktree-clean: UNDECIDED — 0 hits in what was searched"
  else
    log "worktree-clean: PASS — 0 hits across ${total} patterns"
  fi

  # Check 2: history-clean (tracked mode + not --worktree-only + machine patterns to look for)
  if [[ "${mode}" == "tracked" && -z "${worktree_only}" && ${#PATTERNS[@]} -gt 0 ]]; then
    log "check 2/2: history-clean (tracked HISTORY via git log -S)"
    scan_history_check
    if [[ "${CHECK_HITS}" -gt 0 ]]; then
      log "history-clean: FAIL — ${CHECK_HITS}/${#PATTERNS[@]} pattern(s) present in history"
      log "  → worktree is independent of this; a non-approved identifier persists in tracked history"
      exit_code=$((exit_code | 4))
    elif [[ -n "${UNREAD_STEP}" ]]; then
      log "history-clean: UNDECIDED — 0 patterns found in what was searched"
    else
      log "history-clean: PASS — 0 patterns present in tracked history"
    fi
  else
    log "check 2/2: history-clean SKIPPED (${mode} mode, --worktree-only or no machine-derived patterns)"
  fi

  if [[ -n "${UNREAD_STEP}" ]]; then
    fail "the scan is incomplete (${UNREAD_STEP} failed), so nothing counts as clean — any finding named above stands"
  fi
  print_read_errors
  if [[ "${exit_code}" -eq 0 ]]; then
    log "ALL CLEAN — worktree + history (or scoped to worktree)"
  else
    log "GATE RESULT exit=${exit_code} (1=worktree, 4=history, 5=both)"
  fi
  exit "${exit_code}"
}

main "$@"
