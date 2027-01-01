#!/usr/bin/env bash
# PreToolUse(Bash, NotebookEdit, Write|Edit|MultiEdit) — block on secret-pattern detection. The bindings are the
# rows lib/ga-env.sh lists for this hook.
#   Write|Edit channel: scan tool_input.content + tool_input.new_string through scripts/lib/secret-scan.sh, plus a
#   NotebookEdit's new_source and a MultiEdit-shaped edits[].new_string, each on a line of its own; an Edit of
#     a readable file is scanned as the whole lines it leaves on disk (SCANNED_FIELD_PY).
#   Bash channel: scan tool_input.command for a HIGH-SIGNAL credential value
#     redirected/heredoc'd into a dotenv/secrets file (a secret can otherwise be
#     written via `echo KEY=... > .env`, fully bypassing the Write|Edit channel).
# One coherent secret-scan surface — branches on tool_name. Both invocations
# block with exit 2 on match. Bind this hook to the write matchers AND Bash.
# A Write|Edit whose every match is SEC-013 passes once on the owner's queue approval of exactly those lines
# (the monitor's consume); otherwise it is refused, plus one line: the request id, or why none was checked.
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

# python3 reads every payload value → its absence is named here; a payload it cannot read is refused below, never
# scanned as empty
hook_require_python3 "SEC-017" \
  "Secret scan unavailable: python3 is required to parse hook input"

# Payload names: an inherited export would carry them into every child's environment, capped per string on Linux.
export -n INPUT CMD CONTENT MARKED SCAN_TEXT input blob marked shell_lines joined bodies
INPUT=$(hook_read_input)

# The content patterns and their scan live in the shared scanner, found through this file's real path — a symlinked
# copy has no scripts/ beside it; exit contract: the scanner's header.
self="${BASH_SOURCE[0]}"
if [[ -L "${self}" ]]; then self="$(readlink -f -- "${self}")" || self=""; fi
readonly SCANNER="${self%/*}/../scripts/lib/secret-scan.sh"
readonly SCAN_CLEAN=0
readonly SCAN_MATCH=3
readonly SCAN_LIST_FLAG=--list-all
readonly SCAN_MARKED_FLAG=--kept-marked
readonly HOOK_LIB_DIR="${self%/*}/lib"
readonly SCRIPTS_LIB_DIR="${self%/*}/../scripts/lib"
# the one rule an owner may approve and the monitor routes that bind the approval
readonly APPROVABLE_RULE=SEC-013
readonly CONSUME_ROUTE=/api/queue/scan-approvals/consume
readonly REGISTER_ROUTE=/api/queue/scan-approvals
# whole approval step (list, build, consume, register); each monitor call also carries queue_send's own deadlines
readonly APPROVAL_DEADLINE_S=6
readonly APPROVAL_PREFIX="${APPROVABLE_RULE} approval:"
readonly HASH_LIST_SHAPE='^[0-9a-f]{64}(,[0-9a-f]{64})*$'
readonly REPLY_CODE_SHAPE='^[a-z_]{1,64}$'
# the text the scanner sees → an approval binds the same lines; a lone surrogate → U+FFFD, the character a UTF-8
# write of the text puts on disk; a field that is not text raises
# An Edit is scanned as it will sit on disk: every line of the rebuilt file that holds a replacement, whole → a secret
# put together from the edit and the text already on that line (a key finished by a second edit, a value given a
# credential name) is seen. The file is read once here; when it cannot be rebuilt (no such file, not a regular file,
# over the cap, not UTF-8, old_string absent or empty) the scan is of new_string alone. Every pattern is an
# unanchored per-line match and each new_string line lies inside a rebuilt line → the rebuilt lines match whatever
# new_string alone matches. A line is followed at most EDIT_LINE_REACH_CHARS to each side of a replacement → one edit
# of a minified file never puts megabytes through the scanner.
# The same lines are also given marked (get_edited_lines, second value): which characters the edit writes and which
# it leaves as they are on disk. What old_string and new_string share at their start and at their end is left as it
# is, so only the part between counts as written. The scanner reports a match only when a character of it is
# written, or when it runs across a point where text was taken out (scripts/lib/secret-scan.sh, the kept-marked
# flag) → a key-shaped string the edit writes no part of does not refuse it. A text that holds the mark character
# itself has no marked form; its lines are scanned whole.
readonly EDIT_READ_CAP_BYTES=33554432
readonly EDIT_LINE_REACH_CHARS=65536
readonly SCANNED_FIELD_PY='import os, re, stat
def get_written_text(text):
    return re.sub("[\ud800-\udfff]", "�", text)
def get_edited_lines(ti, new):
    path, old = ti.get("file_path"), ti.get("old_string")
    if not isinstance(path, str) or not os.path.isabs(path) or not isinstance(old, str) or not old:
        return None
    try:
        info = os.stat(path)
        if not stat.S_ISREG(info.st_mode) or info.st_size > '"${EDIT_READ_CAP_BYTES}"':
            return None
        with open(path, "rb") as f:
            current = f.read('"${EDIT_READ_CAP_BYTES}"' + 1)
        if len(current) > '"${EDIT_READ_CAP_BYTES}"':
            return None
        current = current.decode("utf-8").replace("\r\n", "\n")
    except (OSError, ValueError):
        return None
    left = -1 if ti.get("replace_all") is True else 1
    head = 0
    while head < min(len(old), len(new)) and old[head] == new[head]:
        head += 1
    tail = 0
    while tail < min(len(old), len(new)) - head and old[len(old) - 1 - tail] == new[len(new) - 1 - tail]:
        tail += 1
    parts, spans, written, pos, size = [], [], [], 0, 0
    while left != 0:
        at = current.find(old, pos)
        if at < 0:
            break
        parts.append(current[pos:at])
        size += at - pos
        spans.append((size, size + len(new)))
        written.append((size + head, size + len(new) - tail))
        parts.append(new)
        size += len(new)
        pos = at + len(old)
        left -= 1
    if not spans:
        return None
    parts.append(current[pos:])
    rebuilt = "".join(parts)
    ranges = []
    for start, end in spans:
        first = max(0, start - '"${EDIT_LINE_REACH_CHARS}"')
        first = max(rebuilt.rfind("\n", first, start) + 1, first)
        last = rebuilt.find("\n", end, end + '"${EDIT_LINE_REACH_CHARS}"')
        if last < 0:
            last = min(len(rebuilt), end + '"${EDIT_LINE_REACH_CHARS}"')
        if ranges and first <= ranges[-1][1]:
            ranges[-1][1] = max(ranges[-1][1], last)
        else:
            ranges.append([first, last])
    plain = "\n".join(rebuilt[first:last] for first, last in ranges)
    return plain, get_marked_lines(rebuilt, ranges, written)
def get_marked_lines(rebuilt, ranges, written):
    # lines and written stretches both run in file order → at_line: the first stretch that does not end before the line
    marked, at_line = [], 0
    for first, last in ranges:
        line_start = first
        while True:
            line_end = rebuilt.find("\n", line_start, last)
            if line_end < 0:
                line_end = last
            pieces, at = [], line_start
            while at_line < len(written) and written[at_line][1] < line_start:
                at_line += 1
            place = at_line
            while place < len(written) and written[place][0] <= line_end:
                start, end = written[place]
                place += 1
                # the part of a written stretch on this line; a point where text was only taken out counts when
                # it lies on the line
                if start < end and (end <= at or start >= line_end):
                    continue
                start, end = max(start, at), min(end, line_end)
                pieces += [rebuilt[at:start], rebuilt[start:end]]
                at = end
            pieces.append(rebuilt[at:line_end])
            # written, kept, written, …: a line opens on an empty written piece
            marked.append("\x1f".join([""] + pieces))
            if line_end >= last:
                break
            line_start = line_end + 1
    return "\n".join(marked)
def get_scanned_fields(d):
    ti = d.get("tool_input", {})
    content, new = ti.get("content", ""), ti.get("new_string", "")
    edited = get_edited_lines(ti, new) if d.get("tool_name") == "Edit" else None
    if edited is None:
        text, marked = content + new, None
    else:
        text = content + "\n" + edited[0] if content else edited[0]
        marked = content + "\n" + edited[1] if content else edited[1]
    extras = [ti.get("new_source", "")]
    edits = ti.get("edits", [])
    if not isinstance(edits, list):
        raise TypeError("edits")
    extras += [edit.get("new_string", "") for edit in edits]
    for extra in extras:
        if extra:
            text += "\n" + extra
            marked = None if marked is None else marked + "\n" + extra
    # the mark character in the text itself would read as a mark → no marked form, the text is scanned whole
    if marked is not None and "\x1f" in text:
        marked = None
    return get_written_text(text), None if marked is None else get_written_text(marked)
def get_scanned_field(d):
    return get_scanned_fields(d)[0]'
# payload on stdin, tool_name · command · scanned · marked as the argument → that value's UTF-8 bytes; exit 1 for a
# payload it cannot read (not JSON, not an object, the value not text). marked → the scanned text in the scanner's
# kept-marked form, nothing when there is none (no Edit of a readable file, or the mark character in the text).
readonly PAYLOAD_TEXT_PY='import json, sys
d = json.load(sys.stdin)
if sys.argv[1] == "tool_name":
    text = get_written_text(d.get("tool_name", ""))
elif sys.argv[1] == "command":
    text = get_written_text(d.get("tool_input", {}).get("command", ""))
elif sys.argv[1] == "marked":
    text = get_scanned_fields(d)[1] or ""
else:
    text = get_scanned_field(d)
sys.stdout.buffer.write(text.encode("utf-8"))'
# payload, a separator line, then the scanned text on stdin; rule then the 1-based lines to approve as arguments → the
# consume body, the register body, the hashes joined by commas; exit 65 no session_id, 66 a target path with no real
# parent directory, 67 a line that is not one of the text's (an index not a decimal from 1 to the line count →
# lines[-1] would bind another line). The lines are those of the text the scanner was given, never a second reading
# of the payload or the edited file → an approval binds exactly the lines that were scanned.
readonly APPROVAL_BODIES_PY='import json, os, sys
payload, separator, scanned = sys.stdin.buffer.read().partition(b"\n\x1e\n")
if not separator:
    sys.exit(1)
d = json.loads(payload.decode(sys.stdin.encoding, sys.stdin.errors))
session = d.get("session_id")
if not isinstance(session, str) or not session:
    sys.exit(65)
path = d.get("tool_input", {}).get("file_path") or d.get("tool_input", {}).get("notebook_path")
if not isinstance(path, str) or not os.path.isabs(path) or not os.path.isdir(os.path.dirname(path)):
    sys.exit(66)
path = os.path.realpath(path)
lines = get_lines(scanned[:-1] if scanned.endswith(b"\n") else scanned)
indexes = sys.argv[2:]
if not all(index.isascii() and index.isdigit() and 1 <= int(index) <= len(lines) for index in indexes):
    sys.exit(67)
picked = [lines[int(index) - 1] for index in indexes]
hashes = [get_line_hash(line) for line in picked]
agent = {key: d.get(field) if isinstance(d.get(field), str) else "" for key, field in (("id", "agent_id"), ("type", "agent_type"))}
target = {"sessionId": session, "path": path, "rule": sys.argv[1]}
print(json.dumps(dict(target, hashes=hashes)))
texts = [{"text": line.decode("utf-8"), "hash": digest} for line, digest in zip(picked, hashes)]
print(json.dumps(dict(target, agent=agent, lines=texts)))
print(",".join(hashes))'
# reply body on stdin → the string value of the key named by the argument; exit 1 for any other shape, a line break
# included → the caller's $( ) cannot strip "pass\n" into "pass"
readonly REPLY_VALUE_PY='import json, sys
d = json.load(sys.stdin)
value = d.get(sys.argv[1]) if isinstance(d, dict) else None
if not isinstance(value, str) or "\n" in value:
    sys.exit(1)
print(value)'

# Scan a blob through the shared scanner; exit 2 on a match and on any outcome but clean (fail-closed).
# With the blob's kept-marked form the scanner reads that form: a match wholly in text the edit leaves as it is on
# disk is not one. The approval step binds lines of the blob itself; both forms hold the same lines in the same order.
# Args: $1=blob to scan · $2=its kept-marked form, empty when there is none
scan_content() {
  local blob="${1}" marked="${2:-}" reply="" rc=0
  [[ -z "${blob}" ]] && return 0
  [[ -f "${SCANNER}" ]] || block_scan_unavailable
  # shellcheck disable=SC2310  # the scanner's status is the verdict, read below
  reply="$(get_marked_scan_reply "${blob}" "${marked}")" || rc=$?
  [[ "${rc}" -eq "${SCAN_CLEAN}" ]] && return 0
  if [[ "${rc}" -ne "${SCAN_MATCH}" || ! "${reply}" =~ ^(SEC-[0-9]{3})$'\t'(.+)$ ]]; then
    block_scan_unavailable
  fi
  local code="${BASH_REMATCH[1]}" name="${BASH_REMATCH[2]}"
  APPROVAL_NOTE=""
  # shellcheck disable=SC2310  # the approval's verdict is its status; every failure inside refuses
  if [[ "${code}" == "${APPROVABLE_RULE}" ]] && is_approved_write "${blob}" "${marked}"; then return 0; fi
  emit_error "${code}" "block" \
    "Secret pattern detected: ${name}" \
    "Replace the hardcoded secret with an environment-variable reference (core-security.md -> Secret Management)" \
    "{\"pattern\":\"${code}\"}"
  [[ -z "${APPROVAL_NOTE}" ]] || _hook_emit_line "${APPROVAL_NOTE}"
  exit 2
}

# The scanner's reply over the text, fed by a pipe: a here-string spills to a temp file (bash 3.2 always, newer bash
# past the pipe buffer); the scanner reads to EOF before it exits → the feed never dies of SIGPIPE.
# Args: $1=blob · $2…=scanner flags, optional
get_scan_reply() {
  local blob="${1}"
  # shifted, not "${@:2}": with no space in IFS bash 3.2 joins that slice into one argument
  shift
  printf '%s\n' "${blob}" | "${BASH}" "${SCANNER}" "$@"
}

# The scanner's reply over a blob: over its kept-marked form under that flag when there is one, else over the blob.
# Args: $1=blob · $2=its kept-marked form or empty · $3=one more scanner flag, optional
get_marked_scan_reply() {
  if [[ -n "${2}" ]]; then
    get_scan_reply "${2}" "${SCAN_MARKED_FLAG}" ${3:+"${3}"}
  else
    get_scan_reply "${1}" ${3:+"${3}"}
  fi
}

# Asks the monitor to consume the owner's approval of this write's SEC-013 lines, within APPROVAL_DEADLINE_S.
# Returns 0 only on the monitor's pass, with a hash-free log line; else 1 with APPROVAL_NOTE the refusal's added line.
# Args: $1=scanned blob · $2=its kept-marked form or empty
is_approved_write() {
  local outcome status=0
  APPROVAL_NOTE="${APPROVAL_PREFIX} the approval check could not run; this write stays refused"
  # shellcheck disable=SC2310  # a library that cannot load is a refusal, never an errexit
  set_approval_libs || return 1
  # shellcheck disable=SC2310  # the step's own status is read below; a missed deadline is DEADLINE_STATUS
  outcome="$(run_with_deadline "${APPROVAL_DEADLINE_S}" get_approval_outcome "${1}" "${2:-}" </dev/null)" || status=$?
  if ((status == DEADLINE_STATUS)); then
    APPROVAL_NOTE="${APPROVAL_PREFIX} the approval check passed its ${APPROVAL_DEADLINE_S} s deadline; this write stays refused"
    return 1
  fi
  is_pass_outcome "${outcome}"
}

# Reads the step's outcome line → 0 only on a well-formed pass, logged; else 1 with APPROVAL_NOTE naming what failed.
# Args: $1=outcome line
is_pass_outcome() {
  local kind="${1%%$'\t'*}" value="${1#*$'\t'}" hashes
  case "${kind}" in
    cause) APPROVAL_NOTE="${APPROVAL_PREFIX} ${value}; this write stays refused" ;;
    request)
      APPROVAL_NOTE="${APPROVAL_PREFIX} the monitor's register reply was malformed; this write stays refused"
      [[ ! "${value}" =~ ${QUEUE_UUID_SHAPE} ]] || APPROVAL_NOTE="$(get_request_note "${value}")"
      ;;
    pass)
      hashes="${value#*$'\t'}" value="${value%%$'\t'*}"
      if [[ "${value}" =~ ${QUEUE_UUID_SHAPE} && "${hashes}" =~ ${HASH_LIST_SHAPE} ]]; then
        put_pass_log "${value}" "${hashes}"
        return 0
      fi
      APPROVAL_NOTE="${APPROVAL_PREFIX} the monitor's consume reply was malformed; this write stays refused"
      ;;
    *) ;;
  esac
  return 1
}

# Loads the bounded wait, the line hash and the monitor client; 1 when any is missing or fails to load.
set_approval_libs() {
  local wait_lib="${HOOK_LIB_DIR}/bounded-wait.sh" hash_lib="${HOOK_LIB_DIR}/scan-approval.sh"
  local queue_lib="${SCRIPTS_LIB_DIR}/queue-session.sh"
  # a test, not a failed source: bash 3.2 exits on a missing sourced file even inside a condition
  [[ -r "${wait_lib}" && -r "${hash_lib}" && -r "${queue_lib}" ]] || return 1
  # shellcheck source-path=SCRIPTDIR source=lib/bounded-wait.sh
  source "${wait_lib}" || return 1
  # shellcheck source-path=SCRIPTDIR source=lib/scan-approval.sh
  source "${hash_lib}" || return 1
  # shellcheck source-path=SCRIPTDIR source=../scripts/lib/queue-session.sh
  source "${queue_lib}" || return 1
  # The approval answer lets a held secret through, so its port comes from the install-time pin or the
  # default, never from the environment, monitor/.env or config.toml (hook-utils.sh -> hook_approval_port).
  QUEUE_PINNED_PORT="$(hook_approval_port)"
  export -n QUEUE_PINNED_PORT
}

# The refusal's line for a registered request → its id and the one sanctioned route, never the line.
# Args: $1=request id
get_request_note() {
  printf '%s request %s registered. Post the secret-approval form with this request id alone, never the line; on the owner'"'"'s approve answer repeat the identical write once, and this hook decides. A subagent returns the request id and the target path, never the line; it never posts and never retries before its parent'"'"'s approve answer.\n' \
    "${APPROVAL_PREFIX}" "${1}"
}

# One line per approved pass → which approval let how many lines through; no hash — the log lasts at 0644 and
# an unsalted hash of a short line can be guessed back.
# Args: $1=request id · $2=hashes joined by commas
put_pass_log() {
  local stamp commas="${2//[!,]/}"
  stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)" || stamp=unknown-time
  mkdir -p -- "${HOOK_LOG_DIR}" 2>/dev/null || return 0
  # GA-ABSORB[benign]: the pass is the monitor's consume; a lost log line never turns it into a refusal
  (printf '%s %s approved write passed request=%s lines=%s\n' "${stamp}" "${APPROVABLE_RULE}" "${1}" "$((${#commas} + 1))") \
    >>"${HOOK_LOG_DIR}/validate-secret-scan.log" 2>/dev/null || true
}

# The bounded step: list every match, then consume, then register on a refusal. Prints one outcome line —
# "pass<TAB><request id><TAB><hashes>", "request<TAB><request id>" or "cause<TAB><why no approval was checked>".
# Args: $1=scanned blob · $2=its kept-marked form or empty (the listed lines are then those holding a written match)
# shellcheck disable=SC2329  # invoked through run_with_deadline
get_approval_outcome() {
  local rows index code bodies rc=0 reply
  local -a indexes=()
  # shellcheck disable=SC2310  # the scanner's status is the verdict, read below
  rows="$(get_marked_scan_reply "${1}" "${2:-}" "${SCAN_LIST_FLAG}")" || rc=$?
  if ((rc != SCAN_MATCH)) || [[ -z "${rows}" ]]; then
    printf 'cause\tthe scanner could not list the matching lines\n'
    return 0
  fi
  while IFS=$'\t' read -r index code; do
    if [[ "${code}" != "${APPROVABLE_RULE}" ]]; then
      printf 'cause\tanother secret rule also matches this write, so no approval can cover it\n'
      return 0
    fi
    indexes+=("${index}")
  done <<<"${rows}"
  if ! command -v curl >/dev/null 2>&1; then
    printf 'cause\tcurl is not available, so no approval was checked\n'
    return 0
  fi
  rc=0
  # a raw U+001E is valid nowhere in a JSON payload (a raw LF is: it is whitespace between tokens) → the first
  # LF U+001E LF run is this separator
  bodies="$(printf '%s\n\036\n%s\n' "${INPUT}" "${1}" | python3 -I -S -c "${SCAN_APPROVAL_HASH_PY}"$'\n'"${APPROVAL_BODIES_PY}" \
    "${APPROVABLE_RULE}" "${indexes[@]}" 2>/dev/null)" || rc=$?
  case "${rc}" in
    0) ;;
    65) printf 'cause\tthe hook payload carries no session_id\n' && return 0 ;;
    66) printf 'cause\tthe target path has no real parent directory\n' && return 0 ;;
    67) printf 'cause\tthe scanner listed a line this write does not hold\n' && return 0 ;;
    *) printf 'cause\tthe approval request could not be built\n' && return 0 ;;
  esac
  # shellcheck disable=SC2310  # queue_send fails only with no reply at all → a cause, never an errexit
  reply="$(printf '%s\n' "${bodies%%$'\n'*}" | queue_send POST "${CONSUME_ROUTE}" -)" || {
    printf 'cause\tthe monitor did not answer, so no approval was checked\n'
    return 0
  }
  bodies="${bodies#*$'\n'}"
  put_consume_outcome "${reply}" "${bodies%%$'\n'*}" "${bodies#*$'\n'}"
}

# The consume reply decides: pass, or on the monitor's refusal register the lines; any other reply is a cause.
# Args: $1=consume reply · $2=register body · $3=hashes joined by commas
# shellcheck disable=SC2329  # invoked through run_with_deadline
put_consume_outcome() {
  local code body value
  code="$(queue_get_reply_code "${1}")"
  body="$(queue_get_reply_body "${1}")"
  value="$(printf '%s\n' "${body}" | python3 -I -S -c "${REPLY_VALUE_PY}" decision 2>/dev/null)" || value=""
  if [[ "${code}" == 200 && "${value}" == pass ]]; then
    value="$(printf '%s\n' "${body}" | python3 -I -S -c "${REPLY_VALUE_PY}" requestId 2>/dev/null)" || value=""
    printf 'pass\t%s\t%s\n' "${value}" "${3}"
  elif [[ "${code}" == 409 && "${value}" == refuse ]]; then
    put_register_outcome "${2}"
  else
    printf 'cause\tthe monitor'"'"'s consume reply was neither a pass nor a refusal\n'
  fi
}

# Registers the write's SEC-013 lines (body on curl's stdin, never an argument) → the request id, or a cause.
# Args: $1=register body
# shellcheck disable=SC2329  # invoked through run_with_deadline
put_register_outcome() {
  local reply code body value
  # shellcheck disable=SC2310  # queue_send fails only with no reply at all → a cause, never an errexit
  reply="$(printf '%s\n' "${1}" | queue_send POST "${REGISTER_ROUTE}" -)" || {
    printf 'cause\tthe monitor did not answer the request registration\n'
    return 0
  }
  code="$(queue_get_reply_code "${reply}")"
  body="$(queue_get_reply_body "${reply}")"
  if [[ "${code}" == 200 ]] && value="$(printf '%s\n' "${body}" | python3 -I -S -c "${REPLY_VALUE_PY}" requestId 2>/dev/null)"; then
    printf 'request\t%s\n' "${value}"
    return 0
  fi
  value="$(printf '%s\n' "${body}" | python3 -I -S -c "${REPLY_VALUE_PY}" error 2>/dev/null)" || value=""
  [[ "${value}" =~ ${REPLY_CODE_SHAPE} ]] || value="no readable code"
  printf 'cause\tthe monitor did not register the request (HTTP %s, %s)\n' "${code}" "${value}"
}

block_scan_unavailable() {
  emit_error "SEC-017" "block" \
    "Secret scan unavailable: the shared scanner is missing or failed" \
    "Restore scripts/lib/secret-scan.sh (glass-atrium update) and retry" \
    "{\"missing\":\"secret-scan\"}"
  exit 2
}

block_payload_unreadable() {
  emit_error "SEC-017" "block" \
    "Secret scan unavailable: the hook payload could not be read as text" \
    "Repeat the call with text fields; a payload the scan cannot read is refused, never passed unscanned" \
    "{\"unreadable\":\"payload\"}"
  exit 2
}

# One payload value for the scan → its text; status 1 when the payload cannot be read.
# Args: $1=tool_name · command · scanned
get_payload_text() {
  printf '%s\n' "${INPUT}" | python3 -I -S -c "${SCANNED_FIELD_PY}"$'\n'"${PAYLOAD_TEXT_PY}" "${1}" 2>/dev/null
}

# Bash channel (HIGH SIGNAL ONLY).
# Block a credential VALUE written into a dotenv/secrets file via Bash.
# Anti-FP gate: require BOTH a secrets-file write target AND a credential value
# on the command — neither alone blocks (a benign `echo hello`, an `echo to
# app.log`, a `tee app.log`, a `dd of=backup.img`, or a placeholder `KEY=` →
# .env, all pass).
#   SECRET_TARGET — the secrets file (basename .env / .envrc / secrets* /
#                   credentials*) appearing as a write target across nine
#                   shell write methods, OR'd into one coherent alternation:
#                     (1) redirect (REDIRECT) (2) heredoc → secrets file
#                     (3) `tee`/`tee -a` arg  (4) `dd of=` target
#                     (5) inline python/node `open('<secretsfile>','w'|'a')`
#                     (6) `cp`/`mv` whose DESTINATION (final positional arg) is a
#                         secrets-file name — a pre-staged file copied/moved INTO
#                         a .env/secrets name.
#                     (7) `sed -i`/`sed --in-place` whose terminal positional arg
#                         is a secrets file — an in-place stream edit that injects
#                         a credential without any `>`/`tee`/`cp` token.
#                     (8) `install` whose DESTINATION (final positional arg) is a
#                         secrets file — `install` copies stdin (`/dev/stdin`) or a
#                         source file to the target.
#                     (9) `ed` whose terminal positional arg is a secrets file — a
#                         line editor in-place write (`printf '...' | ed .env`).
#                   `tee`/`dd`/`cp`/`mv`/`sed`/`install`/`ed` are word-boundary-
#                   anchored (start | space | pipe | `;`/`&`) so `systee`/`scp`/
#                   `mvcmd`/`embed`/`uninstall` substrings do not match. The
#                   `cp`/`mv`/`sed -i`/`install`/`ed` destination is terminal-token-
#                   anchored (secrets file is the LAST positional arg, followed by a
#                   command terminator `;`/`&`/`|`, a `#` shell comment, a `<`
#                   redirect [the `install /dev/stdin .env <<<` here-string idiom],
#                   or end-of-line) so a SOURCE arg that merely looks like a secrets
#                   file (e.g. `cp config.env.example dist/`) does NOT match — only a
#                   true secrets DESTINATION does. `sed` additionally requires an
#                   in-place flag (`-i`/`--in-place`), so a benign
#                   `sed -i 's/x/y/' file.txt` to a non-secrets file never matches.
#   CRED_VALUE    — a structured secret token OR a generic credential assignment
#                   with a non-trivial (≥8 char) value (placeholders excluded).
# UNGUARDED residual (coverage boundary — a static command-string scan cannot see
#   runtime-resolved values): variable-expanded redirect target
#   (`F=.env; echo cred > $F`) · variable-indirected secret (`echo "$SECRET" >
#   .env`) · base64/hex-encoded value · bare `cp`/`mv`/`install`/`ed`/`sed -i` of a
#   pre-staged secret file with NO inline credential on the command line (the dual-
#   condition gate needs a visible CRED_VALUE; the pre-staged file's CONTENT is off
#   the command string, so `cp prestaged-secret .env` alone still PASSES — this
#   residual stays open and bounded). Further uncovered in-place channels: any tool
#   that takes a secrets file as a NON-terminal arg (e.g. `sed -i ... .env extra`),
#   `ex`/`vim -c`/`perl -i`/`awk -i inplace` editor variants, and a `tee`/`install`
#   whose target arrives via process substitution — these are additional channels
#   left open by this static heuristic. A PostToolUse filesystem-scan of the WRITTEN
#   file's content would be a SEPARATE detection layer (detection-AFTER-write, NOT
#   prevention) covering the runtime-value residuals above; this PreToolUse hook is a
#   high-signal first line, not a complete exfiltration barrier.
# REDIRECT — every operator bash and zsh write a file with, and the blanks behind it: > >> >| >& &>> >! and their
#   combinations. A stream sent into a stream (2>&1) is no write: no file name follows it.
REDIRECT='>>?&?[|!]?[[:blank:]]*'
# SECRETS_FILE — reusable basename fragment shared by every method alternative.
SECRETS_FILE='[^ ]*(\.env(\.[a-z]+)?|\.envrc|secrets?(\.[a-z]+)?|credentials?(\.[a-z]+)?)'
SECRET_TARGET='('"${REDIRECT}${SECRETS_FILE}"'|<<[-]?[ ]*[A-Za-z'"'"'"]*EOF[^ ]*[ ]*'"${REDIRECT}"'[^ ]*(\.env|\.envrc|secrets?|credentials?)|(^|[ |;&])tee( +-a)?( +-[^ ]+)* +'"${SECRETS_FILE}"'|(^|[ |;&])dd( +[^ ]+)* +of='"${SECRETS_FILE}"'|open\([ ]*["'"'"'][^"'"'"']*(\.env(\.[a-z]+)?|\.envrc|secrets?(\.[a-z]+)?|credentials?(\.[a-z]+)?)["'"'"'][ ]*,[ ]*["'"'"'](w|a)["'"'"']|(^|[ |;&])(cp|mv)( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#]|$)|(^|[ |;&])sed( +[^ ;&|]+)*( +(-i[^ ]*|--in-place[^ ]*))( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#<]|$)|(^|[ |;&])install( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#<]|$)|(^|[ |;&])ed( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#<]|$))'
CRED_VALUE='(AKIA[0-9A-Z]{16}|gh[pousr]_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{22,}|glpat-[a-zA-Z0-9_-]{20,}|sk-[a-zA-Z0-9]{20,}|sk-(ant|proj|svcacct|admin)-[a-zA-Z0-9_-]{20,}|[sr]k_live_[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|xox[bpoa]-[0-9a-zA-Z-]+|(password|passwd|api[_-]?key|secret|token|access[_-]?key|aws_secret_access_key)["'"'"' ]*[:=][ ]*["'"'"']?[^[:space:]"'"'"']{8,})'

# Inspect a Bash command for a high-signal secret write; exit 2 on match.
# Judged as typed, then with the lines it hands to a shell below it: the file can stand in the one, the value in the other.
# Args: $1=command string
scan_bash_command() {
  local shell_lines
  [[ -n "${1}" ]] || return 0
  SCAN_TEXT=""
  add_scan_text "${1}"
  block_secret_write
  # shellcheck disable=SC2310  # a failed reading leaves its record and the lines read so far
  shell_lines="$(hook_get_shell_lines "${1}")" || true
  [[ -n "${shell_lines}" ]] || return 0
  add_scan_text "${shell_lines}"
  block_secret_write
}

# Adds a text to SCAN_TEXT as it stands and, below it, with its continued lines joined; a failed join adds the text alone.
# Each text is joined by itself: a backslash at its end never draws the next text onto its last line.
# Args: $1=text
add_scan_text() {
  local joined
  SCAN_TEXT+="${1}"$'\n'
  # shellcheck disable=SC2310  # the join's status is the verdict
  if [[ "${1}" == *\\$'\n'* ]] && joined="$(hook_join_continued_lines "${1}")"; then SCAN_TEXT+="${joined}"$'\n'; fi
}

# Refuses the call when SCAN_TEXT holds both a write target and a credential value.
block_secret_write() {
  # shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
  if printf '%s' "${SCAN_TEXT}" | drain_after grep -qiE -- "${SECRET_TARGET}" \
    && printf '%s' "${SCAN_TEXT}" | drain_after grep -qiE -- "${CRED_VALUE}"; then
    emit_error "SEC-016" "block" \
      "Secret written to a dotenv/secrets file via Bash" \
      "Do not write credentials into .env/secrets files (redirect/heredoc/tee/dd/open/cp/mv/sed-i/install/ed); use env vars or a secret manager" \
      "{\"channel\":\"bash\"}"
    exit 2
  fi
}

# shellcheck disable=SC2310  # an unreadable payload is a refusal, never an errexit
TOOL_NAME="$(get_payload_text tool_name)" || block_payload_unreadable
if [[ "${TOOL_NAME}" == "Bash" ]]; then
  # shellcheck disable=SC2310  # an unreadable payload is a refusal, never an errexit
  CMD="$(get_payload_text command)" || block_payload_unreadable
  scan_bash_command "${CMD}"
  exit 0
fi

# Default (Write|Edit): scan combined content + new_string.
# shellcheck disable=SC2310  # an unreadable payload is a refusal, never an errexit
CONTENT="$(get_payload_text scanned)" || block_payload_unreadable
# shellcheck disable=SC2310  # an unreadable payload is a refusal, never an errexit
MARKED="$(get_payload_text marked)" || block_payload_unreadable

scan_content "${CONTENT}" "${MARKED}"
exit 0
