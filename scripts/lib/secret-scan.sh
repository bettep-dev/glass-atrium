#!/usr/bin/env bash
# secret-scan.sh — the install's one secret-pattern table and scan, shared by the PreToolUse secret hook and the
# monitor's relay check; executed, never sourced. Reads the text on stdin only; its accepted arguments are the two
# flags below, so a caller never puts the text in an argument list or the environment.
# Exit contract (fail-closed — a caller treats every status but these two as "scan unavailable"):
#   0 → clean, nothing on stdout
#   3 → match, one stdout line "<pattern code><TAB><pattern name>" for the first matching pattern; never the text
#     --list-all → instead one line "<line index><TAB><pattern code>" per matching pattern per line; the index is
#     1-based, counted by LF only (a CR stays part of its line)
#     --kept-marked → the text says which of its characters an edit leaves as they are on disk, and a match that
#     lies wholly inside such characters is not reported (it is on disk already; the edit adds no secret). Each
#     line is segments joined by U+001F, in turn written by the edit, kept, written, kept, …; a line with no
#     U+001F is written whole, so text that carries no marks is scanned as without the flag. A match is reported
#     when any character of it is written, or when it runs across a point where the edit took text out. The
#     caller sends this form only for text that holds no U+001F of its own. Line indexes are those of the text
#     with the marks taken out.
set -Eeuo pipefail
IFS=$'\n\t'
trap 'exit 1' ERR

readonly SCAN_CLEAN=0
readonly SCAN_MATCH=3
readonly SCAN_USAGE=64

# Structured-token shapes · generic credential assignments (8+ character value, so a placeholder passes) · PEM
# private-key headers · service-account JSON markers; matched case-insensitively, first match wins.
readonly -a PATTERNS=(
  'AKIA[0-9A-Z]{16}'
  'gh[pousr]_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{22,}|glpat-[a-zA-Z0-9_-]{20,}'
  'sk-[a-zA-Z0-9]{20,}|sk-(ant|proj|svcacct|admin)-[a-zA-Z0-9_-]{20,}|[sr]k_live_[a-zA-Z0-9]{20,}'
  'eyJ[a-zA-Z0-9_-]*\.eyJ'
  '(postgres(ql)?|mysql|mariadb|rediss?|amqps?|mssql)://[^ ]*@'
  'mongodb(\+srv)?://[^ ]*@'
  'AIza[0-9A-Za-z_-]{35}'
  'xox[bpoa]-[0-9a-zA-Z-]+'
  '(password|passwd|api[_-]?key|secret|token|access[_-]?key|aws_secret_access_key)["'"'"' ]*[:=][ ]*["'"'"']?[^[:space:]"'"'"']{8,}'
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  '"private_key"[ ]*:[ ]*"-----BEGIN'
  '"type"[ ]*:[ ]*"service_account"'
)
readonly -a CODES=(SEC-001 SEC-002 SEC-003 SEC-004 SEC-005 SEC-006 SEC-007 SEC-008 SEC-013 SEC-014 SEC-015 SEC-015)
readonly -a NAMES=(
  "AWS Access Key"
  "GitHub Token"
  "API Key (sk-)"
  "JWT Token"
  "DB connection string"
  "MongoDB connection string"
  "Google API Key"
  "Slack Token"
  "Generic credential assignment"
  "PEM private key"
  "Service-account private key"
  "Service-account JSON marker"
)

readonly LIST_ALL_FLAG="--list-all"
readonly KEPT_MARKED_FLAG="--kept-marked"
readonly MARK=$'\x1f'
# How many match starts one pattern is followed through on one marked line before the line counts as holding a
# written match: a line that dense with key shapes is refused, never searched without end.
readonly MARKED_MAX_STARTS=256
# set by main under the kept-marked flag: 1, and the marked text's lines (loaded when a first row needs one)
is_kept_marked=0
marked_text=""
marked_lines=()
# set by set_written_rows: the rows of its argument that hold a written match
written_rows=""

main() {
  local text hits i rc is_list_all=0 flag
  for flag in "$@"; do
    case "${flag}" in
      "${LIST_ALL_FLAG}") if ((is_list_all)); then exit "${SCAN_USAGE}"; fi && is_list_all=1 ;;
      "${KEPT_MARKED_FLAG}") if ((is_kept_marked)); then exit "${SCAN_USAGE}"; fi && is_kept_marked=1 ;;
      *) exit "${SCAN_USAGE}" ;;
    esac
  done
  text="$(cat)"
  if ((is_kept_marked)); then
    marked_text="${text}"
    text="${text//"${MARK}"/}"
  fi
  if [[ -z "${text}" ]]; then exit "${SCAN_CLEAN}"; fi
  if ((is_list_all)); then find_all_matches "${text}"; fi
  for i in "${!PATTERNS[@]}"; do
    rc=0
    # trap cleared → the inherited ERR trap would turn the helper's failure status into 1, read below as "no match"
    # shellcheck disable=SC2310  # grep's status is the verdict, read below
    hits="$(trap - ERR && get_match_rows "${text}" "${i}")" || rc=$?
    if ((rc == 0 && is_kept_marked)); then
      set_written_rows "${hits}" "${i}"
      if [[ -z "${written_rows}" ]]; then rc=1; fi
    fi
    case "${rc}" in
      0)
        # a subshell write owns no child, so no SIGCHLD interrupts it
        # GA-ABSORB[handled@exit-SCAN_MATCH]: a lost reply still exits with the match code, which every caller blocks on
        (printf '%s\t%s\n' "${CODES[${i}]}" "${NAMES[${i}]}") || true
        exit "${SCAN_MATCH}"
        ;;
      1) ;;
      *) exit 1 ;;
    esac
  done
  exit "${SCAN_CLEAN}"
}

# Every pattern over every line → only grep's "<index>:" prefix leaves, never the matched text.
find_all_matches() {
  local text="${1}" rows="" hits i rc
  for i in "${!PATTERNS[@]}"; do
    rc=0
    # trap cleared → the inherited ERR trap would turn the helper's failure status into 1, read below as "no match"
    # shellcheck disable=SC2310  # grep's status is the verdict, read below
    hits="$(trap - ERR && get_match_rows "${text}" "${i}")" || rc=$?
    if ((rc == 0 && is_kept_marked)); then
      set_written_rows "${hits}" "${i}"
      hits="${written_rows}"
      if [[ -z "${hits}" ]]; then rc=1; fi
    fi
    case "${rc}" in
      0) rows+="${hits}"$'\n' ;;
      1) ;;
      *) exit 1 ;;
    esac
  done
  if [[ -z "${rows}" ]]; then exit "${SCAN_CLEAN}"; fi
  # GA-ABSORB[handled@exit-SCAN_MATCH]: a lost reply still exits with the match code, which every caller blocks on
  (printf '%s' "${rows}") || true
  exit "${SCAN_MATCH}"
}

# One pattern over every line → "<line index><TAB><code>" per matching line; status grep's own (0 match · 1 none),
# 2 when the feed or the row stage failed, never "no match".
# Fed through a pipe only: a here-string spills to a temp file (bash 3.2 always, newer bash past the pipe buffer).
# grep reads to EOF (its output is a pipe, never -q) → the feed never dies of SIGPIPE.
# Args: $1=text · $2=pattern index
get_match_rows() {
  # -a → an invalid-encoding byte never collapses the rows into one "binary file matches" notice
  # `--` keeps the dash-led PEM pattern an operand
  (
    printf '%s\n' "${1}" | grep -naiE -- "${PATTERNS[${2}]}" \
      | LC_ALL=C awk -F: -v code="${CODES[${2}]}" '{ print $1 "\t" code }' \
      || exit "$((PIPESTATUS[0] || PIPESTATUS[2] ? 2 : PIPESTATUS[1]))"
  )
}

# The rows of one pattern that hold a written match → written_rows, in their order; a row whose line carries no
# mark is written whole and stays. Runs in the caller's shell: a failure inside exits the scan, never reads as clean.
# Args: $1=rows "<line index><TAB><code>" · $2=pattern index
set_written_rows() {
  local index code line
  written_rows=""
  if ((${#marked_lines[@]} == 0)); then
    # a pipe, never a here-string: the text must not spill to a temp file
    while IFS= read -r line || [[ -n "${line}" ]]; do
      marked_lines+=("${line}")
    done < <(printf '%s\n' "${marked_text}")
  fi
  while IFS=$'\t' read -r index code; do
    if [[ ! "${index}" =~ ^[1-9][0-9]*$ ]] || ((index > ${#marked_lines[@]})); then exit 1; fi
    line="${marked_lines[$((index - 1))]}"
    # shellcheck disable=SC2310  # the helper's status is the verdict; its own failures exit the scan
    if [[ "${line}" != *"${MARK}"* ]] || has_written_match "${line}" "${PATTERNS[${2}]}"; then
      written_rows+="${written_rows:+$'\n'}${index}"$'\t'"${code}"
    fi
  done < <(printf '%s\n' "${1}")
}

# Whether one marked line holds a match of the pattern that is not wholly kept text. Every match start is looked
# at, left to right, not only the matches a single pass reports: a match that begins inside an earlier, wholly
# kept one and runs on into written text is found on a later pass. The longest match from a start is the one grep
# gives, so a start whose longest match stays inside kept text has no match that leaves it.
# Returns 0 for a written match, and for a line with more match starts than MARKED_MAX_STARTS; 1 for none.
# Args: $1=marked line · $2=pattern
has_written_match() {
  local rest="${1}" plain="" segment is_written=1 has_more=1
  local -a starts=() ends=()
  while ((has_more)); do
    if [[ "${rest}" == *"${MARK}"* ]]; then
      segment="${rest%%"${MARK}"*}"
      rest="${rest#*"${MARK}"}"
    else
      segment="${rest}"
      has_more=0
    fi
    if ((is_written)); then
      starts+=("${#plain}")
      ends+=("$((${#plain} + ${#segment}))")
    fi
    plain+="${segment}"
    is_written=$((1 - is_written))
  done
  local last_end="${ends[$((${#ends[@]} - 1))]}" offset=0 window="${plain}" found rc before first last i steps=0
  while true; do
    rc=0
    # shellcheck disable=SC2310  # grep's status is the verdict, read below
    found="$(trap - ERR && get_first_match "${window}" "${2}")" || rc=$?
    if ((rc == 1)); then return 1; fi
    found="${found%%$'\n'*}"
    if ((rc != 0)) || [[ -z "${found}" ]]; then exit 1; fi
    # the leftmost match is the first place its own text stands: that text is a match wherever it stands
    before="${window%%"${found}"*}"
    first=$((offset + ${#before}))
    last=$((first + ${#found}))
    for i in "${!starts[@]}"; do
      # written characters inside the match, or a point where text was taken out strictly inside it
      if ((last > starts[i] && first < ends[i])); then return 0; fi
    done
    # a later start can reach written text only from before the last written point
    if ((first + 1 >= last_end)); then return 1; fi
    steps=$((steps + 1))
    if ((steps >= MARKED_MAX_STARTS)); then return 0; fi
    offset=$((first + 1))
    window="${plain:${offset}}"
  done
}

# The matches of one pattern on one line, leftmost first, one per output line; status 0 match · 1 none · 2 when
# the feed or grep failed, never "no match".
# Args: $1=line · $2=pattern
get_first_match() {
  (
    printf '%s\n' "${1}" | grep -oaiE -- "${2}" \
      || exit "$((PIPESTATUS[0] || PIPESTATUS[1] > 1 ? 2 : 1))"
  )
}

main "$@"
