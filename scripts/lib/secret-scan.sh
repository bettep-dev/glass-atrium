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
#     with the marks taken out. Only this form needs python3.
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
# How many bytes one pattern's search for written matches hands to grep in all before the lines still open count as
# holding one: room for a line with the full reach of kept text on both sides and MARKED_MAX_STARTS key shapes.
readonly MARKED_MAX_BYTES=33554432
# set by main under the kept-marked flag: 1, and the text with its marks
is_kept_marked=0
marked_text=""
# an export inherited on these names, by main's locals too, would put the text in every child's environment
export -n text marked_text
# set by set_written_rows: the rows of its argument that hold a written match
written_rows=""
# Rows, a blank line and the marked text on stdin; pattern, MARKED_MAX_STARTS and MARKED_MAX_BYTES as arguments → the
# rows whose line holds a match of the pattern that is not wholly kept text; a row whose line carries no mark is
# written whole and stays. Every match start is looked at, left to right, not only the matches a single pass reports:
# a match that begins inside an earlier, wholly kept one and runs on into written text is found on a later pass. Each
# pass is one grep over what is left of every open line, so the matcher is the one that found the rows, and its
# longest match from a start decides: a start whose longest match stays inside kept text has no match that leaves it.
# A line with more starts, or a search with more bytes, than the limits counts as written. Exit 1 when grep fails or
# a row names no line.
# shellcheck disable=SC2016  # Python source, not shell expansion
readonly WRITTEN_ROWS_PY='import subprocess, sys
from bisect import bisect_right
pattern, max_starts, max_bytes = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
rows, _, marked = sys.stdin.buffer.read().partition(b"\n\n")
rows, lines = rows.split(b"\n"), marked.split(b"\n")
def get_open_line(row, line):
    segments = line.split(b"\x1f")
    if len(segments) == 1:
        return None
    starts, ends, at = [], [], 0
    for place, segment in enumerate(segments):
        if place % 2 == 0:
            starts.append(at)
            ends.append(at + len(segment))
        at += len(segment)
    return {"row": row, "plain": b"".join(segments), "starts": starts, "ends": ends, "offset": 0, "steps": 0}
def get_first_matches(windows):
    grep = subprocess.run(["grep", "-naoiE", "--", pattern], input=b"\n".join(windows) + b"\n", stdout=subprocess.PIPE)
    if grep.returncode not in (0, 1):
        sys.exit(1)
    firsts = {}
    for match in grep.stdout.split(b"\n")[:-1]:
        number, _, text = match.partition(b":")
        firsts.setdefault(int(number) - 1, text)
    return firsts
# True: a written match · False: none on the line · None: look on from the offset set here
def get_line_verdict(line, found):
    if found is None:
        return False
    # the leftmost match is the first place its own text stands: that text is a match wherever it stands
    first = line["plain"].find(found, line["offset"])
    if first < 0 or not found:
        sys.exit(1)
    # written characters inside the match, or a point where text was taken out strictly inside it
    place = bisect_right(line["ends"], first)
    if place < len(line["ends"]) and line["starts"][place] < first + len(found):
        return True
    line["steps"] += 1
    offset = first + 1
    while line["plain"][offset:offset + 1] and line["plain"][offset] & 0xC0 == 0x80:
        offset += 1
    line["offset"] = offset
    # a later start can reach written text only from before the last written point
    if offset >= line["ends"][-1]:
        return False
    return True if line["steps"] >= max_starts else None
written, open_lines = set(), []
for number, row in enumerate(rows):
    index = int(row.split(b"\t")[0])
    if not 1 <= index <= len(lines):
        sys.exit(1)
    line = get_open_line(number, lines[index - 1])
    if line is None:
        written.add(number)
    else:
        open_lines.append(line)
while open_lines:
    windows = [line["plain"][line["offset"]:] for line in open_lines]
    max_bytes -= sum(map(len, windows))
    if max_bytes < 0:
        written.update(line["row"] for line in open_lines)
        break
    firsts = get_first_matches(windows)
    verdicts = [get_line_verdict(line, firsts.get(place)) for place, line in enumerate(open_lines)]
    written.update(line["row"] for line, verdict in zip(open_lines, verdicts) if verdict)
    open_lines = [line for line, verdict in zip(open_lines, verdicts) if verdict is None]
sys.stdout.buffer.write(b"\n".join(row for number, row in enumerate(rows) if number in written))'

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
    # a pipe to tr, not a bash substitution, whose time on bash 3.2 grows with the square of the text
    text="$(printf '%s' "${marked_text}" | LC_ALL=C tr -d "${MARK}")"
  fi
  if [[ -z "${text}" ]]; then exit "${SCAN_CLEAN}"; fi
  exit_if_clean "${text}"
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

# Exits clean when no line matches any pattern, on one search over all of them → only a hit pays for a search per
# pattern. Returns on a hit; any outcome that is neither a hit nor grep's own "no line matched" ends the scan unclean.
# Args: $1=text
exit_if_clean() {
  local count rc=0
  # trap cleared → the inherited ERR trap would turn the helper's failure status into 1, read below as "no match"
  # shellcheck disable=SC2310  # grep's status is the verdict, read below
  count="$(trap - ERR && get_match_count "${1}")" || rc=$?
  if ((rc == 0)); then return 0; fi
  if [[ "${rc}" -eq 1 && "${count}" == 0 ]]; then exit "${SCAN_CLEAN}"; fi
  exit 1
}

# How many lines match one pattern or more; status grep's own (0 match · 1 none), 2 when the feed failed.
# Each pattern is its own operand, never joined into one expression → grep reads it as get_match_rows gives it.
# -c into the caller's pipe, never -q or /dev/null: either lets grep stop early, and the feed would die of SIGPIPE.
# Args: $1=text
get_match_count() {
  local pattern
  local -a operands=()
  for pattern in "${PATTERNS[@]}"; do operands+=(-e "${pattern}"); done
  (
    printf '%s\n' "${1}" | grep -aciE "${operands[@]}" || exit "$((PIPESTATUS[0] ? 2 : PIPESTATUS[1]))"
  )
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

# The rows of one pattern that hold a written match → written_rows, in their order (WRITTEN_ROWS_PY). Runs in the
# caller's shell: a failure inside exits the scan, never reads as clean.
# Args: $1=rows "<line index><TAB><code>" · $2=pattern index
set_written_rows() {
  # a pipe, never a here-string: the text must not spill to a temp file
  written_rows="$(printf '%s\n\n%s\n' "${1}" "${marked_text}" \
    | python3 -I -S -c "${WRITTEN_ROWS_PY}" "${PATTERNS[${2}]}" "${MARKED_MAX_STARTS}" "${MARKED_MAX_BYTES}")"
}

main "$@"
