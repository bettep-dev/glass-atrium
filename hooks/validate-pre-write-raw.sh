#!/usr/bin/env bash
# PreToolUse(Write|Edit|MultiEdit) raw-ingestion gate for wiki/raw/*.md (1 URL = 1 immutable file), no bypass.
# Blocks (exit 2): V1 frontmatter fields · V2 single URL · V5 50KB · V6 body envelope (whole body, one marker pair,
# no marker text inside) · V7 any Edit or MultiEdit · V8 symlinked destination · V9 a source_url another stored file holds
# · SCOPE-012 a failure of the gate itself (unreadable envelope, or any unexpected error once the path is in the raw store).
# V6 is self-suppression-proof: path-keyed and agent-id-independent, it runs outside the process that fetched the content.
#
# Honest limits:
# - V6 enforces the untrusted-source LABEL, never sanitizes the content; read-side clauses are adherence-layer only.
# - V8 asserts destination state at check time, not a race control; only the destination and its immediate parent are tested.
# - Write immutability is policy only: an overwrite of an existing raw file lands silently, as does delete-then-Write.
# - V3 vacant: one-URL-per-file is enforced on the FRONTMATTER alone (V1/V2). A body pasting several pages under one
#   declared source_url is NOT mechanically enforced by anything here, so the researcher's one-URL-per-file rule
#   (agents/glass-atrium-intel-researcher.md → Raw Source Storage Pipeline) is honor-system.
# - V9 is a check-time test like V8, not a lock: two agents saving one address at the same moment both pass, and the
#   nightly collision warning stays the backstop. It folds nothing but what that scan folds (RAW_REPEAT_PY), reads
#   only the regular *.md files beside the destination, and sees an address only in a file's first 4096 bytes.
# - Every code this gate emits blocks; it carries no advisory/warn channel.
set -Eeuo pipefail
IFS=$'\n\t'

# shellcheck source=hook-utils.sh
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
export -n INPUT TARGET CONTENT FILE_PATH PARENT_DIR PHYS_FILE FM SRC_LINE BODY ENV_OPEN ENV_CLOSE input ctx
INPUT=$(hook_read_input)
[[ "${INPUT}" == "{}" ]] && exit 0

# One tool_input string on stdout, read without jq: the trigger decision and the content checks must
# not hang on a tool whose failure (a broken ~/.jq, jq off PATH) would end this script with jq's own
# status — any exit other than 2 reads as allow. Bytes are written directly, so the locale's stdout
# encoding cannot fail the read either. rc≠0 = the envelope could not be read.
# Each further argument names a top-level string, written first on a line of its own (anything that
# is not a one-line string reads as empty).
# shellcheck disable=SC2016  # Python source, not shell expansion
readonly RAW_FIELD_PY='
import json, sys
d = json.load(sys.stdin)
for key in sys.argv[2:]:
    name = d.get(key) if isinstance(d, dict) else None
    if not isinstance(name, str) or "\n" in name:
        name = ""
    sys.stdout.buffer.write((name + "\n").encode("utf-8", "replace"))
ti = d.get("tool_input") if isinstance(d, dict) else None
v = ti.get(sys.argv[1]) if isinstance(ti, dict) else None
if v is None or v is False:
    v = ""
elif not isinstance(v, str):
    v = json.dumps(v)
sys.stdout.buffer.write(v.encode("utf-8", "replace"))
'

# Args: $1=tool_input field name, $2..=top-level names to write first (optional).
get_raw_field() {
  printf '%s' "${INPUT}" | python3 -I -S -c "${RAW_FIELD_PY}" "$@" 2>/dev/null
}

# Block on a failure of the gate itself. Args: $1=what failed.
block_internal() {
  emit_error "SCOPE-012" "block" \
    "Raw-store gate internal error — blocking (fail closed): ${1}" \
    "Retry the write; if it repeats, check that python3 runs and report the hook failure" \
    "{}"
  exit 2
}

# V9 lookup: does a stored raw source other than the destination already hold the write's address?
# stdin = the write's source_url line, a line break, the destination path. Both are data from the
# write: they stay off the argument list (no per-string exec limit, nothing to expand) and are only
# ever compared as bytes — never run, never used as a pattern.
# Same address = what the nightly collision scan calls the same (scripts/wiki-daily-compile.sh →
# _extract_source_url, scripts/wiki_daemon_cycle.py → _extract_source_url): the first source_url
# line of the first --- block, ASCII space/tab trimmed, CR dropped, then byte for byte. Scheme, host
# case, trailing slash, query and fragment are not folded.
# Stored side: regular, non-hidden *.md files in the destination's own directory, opened without
# following a link and without waiting on a FIFO, first 4096 bytes only (a line the bound cuts is
# not a line). A file that cannot be opened or holds no such line has no address and never blocks.
# The destination itself is skipped, and when it already holds this address the write adds no new
# repeat and passes even beside a twin — the files that share an address today keep their re-save.
# stdout: nothing = no repeat; else line 1 the address, line 2 the files holding it (at most three
# named), both capped and stripped of non-printable characters. rc≠0 = the lookup itself failed
# (a directory that exists but cannot be listed, a python3 that cannot run).
# shellcheck disable=SC2016  # Python source, not shell expansion
readonly RAW_REPEAT_PY='
import errno, os, stat, sys
HEAD = 4096
KEY = b"source_url:"

def value(line):
    return line[len(KEY):].replace(b"\r", b"").strip(b" \t")

def stored(head):
    lines = head.split(b"\n")
    if len(head) >= HEAD:
        lines.pop()
    opened = False
    for line in lines:
        if line.endswith(b"\r"):
            line = line[:-1]
        if line.rstrip(b" \t") == b"---":
            if opened:
                break
            opened = True
        elif opened and line.startswith(KEY):
            return value(line)
    return b""

def shown(raw, cap):
    text = "".join(c if c.isprintable() else "?" for c in raw.decode("utf-8", "replace"))
    return text if len(text) <= cap else text[:cap] + "..."

line, _, dest = sys.stdin.buffer.read().partition(b"\n")
new = value(line) if line.startswith(KEY) else b""
folder, base = os.path.split(dest)
folder = folder or b"."
if not new:
    sys.exit(0)
try:
    names = os.listdir(folder)
except OSError as exc:
    if exc.errno in (errno.ENOENT, errno.ENOTDIR, errno.ENAMETOOLONG):
        sys.exit(0)
    raise
try:
    own = os.lstat(dest)
    own = (own.st_dev, own.st_ino)
except OSError:
    own = None
hits = []
for name in names:
    if not name.endswith(b".md") or name.startswith(b"."):
        continue
    try:
        fd = os.open(os.path.join(folder, name), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        continue
    try:
        st = os.fstat(fd)
        head = os.read(fd, HEAD) if stat.S_ISREG(st.st_mode) else b""
    except OSError:
        continue
    finally:
        os.close(fd)
    if stored(head) != new:
        continue
    if name == base or (st.st_dev, st.st_ino) == own:
        sys.exit(0)
    hits.append(name)
if hits:
    hits.sort()
    files = ", ".join(shown(name, 120) for name in hits[:3])
    if len(hits) > 3:
        files += " and %d more" % (len(hits) - 3)
    sys.stdout.buffer.write((shown(new, 200) + "\n" + files + "\n").encode("utf-8", "replace"))
'

# The tool name and the path come from one read whose failure is visible. This hook is registered
# for Write, Edit and MultiEdit only, so a failed read is the gate's own fault, not an absent field
# (that reads as empty): without the name and the path the raw store cannot be ruled out → block.
# shellcheck disable=SC2310  # the reader's status is the verdict
TARGET=$(get_raw_field "file_path" "tool_name") \
  || block_internal "the write's tool name and file_path could not be read"
TOOL_NAME="${TARGET%%$'\n'*}"
case "${TOOL_NAME}" in
  Write | Edit | MultiEdit) ;;
  *) exit 0 ;;
esac
# No line break left = $( ) cut it: the path is empty.
[[ "${TARGET}" == *$'\n'* ]] || exit 0
FILE_PATH="${TARGET#*$'\n'}"
[[ -z "${FILE_PATH}" ]] && exit 0

# Physical path of ${1}, which need not exist yet: canonicalize the deepest EXISTING ancestor, re-append the missing tail.
# BSD realpath fails on a missing leaf and readlink -f is absent on macOS → `cd -P` + `pwd -P` is the portable form.
# A `..` inside the missing tail stays textual → can only over-match containment (an extra trigger, never a skipped one).
canon_path() {
  local p="${1}" base rest="" dir up phys
  base="${p##*/}"
  dir="${p%/*}"
  [[ "${dir}" == "${p}" ]] && dir="."
  while [[ ! -d "${dir}" ]]; do
    rest="${dir##*/}${rest:+/}${rest}"
    up="${dir%/*}"
    [[ "${up}" == "${dir}" ]] && up="/"
    dir="${up}"
  done
  phys=$(cd -P "${dir}" 2>/dev/null && pwd -P) || return 1
  printf '%s' "${phys%/}/${rest:+${rest}/}${base}"
}

# Trigger = UNION of the WIKI_ROOT-derived path, the literal glass-atrium store, and physical containment.
# The physical arm catches dot-dot traversal and inbound symlinks; both sides are canonicalized (macOS /tmp → /private/tmp).
# Never a replacement: a store whose own raw/ is a symlink canonicalizes out of the physical arm.
WIKI_ROOT="${WIKI_ROOT:-${HOME}/.glass-atrium/wiki}"
WIKI_RAW_DIR="${WIKI_ROOT}/raw"
case "${FILE_PATH}" in
  "${WIKI_RAW_DIR}"/*.md) ;;
  */.glass-atrium/wiki/raw/*.md) ;;
  *)
    # Deferred to this arm → non-matching writes pay no subshell.
    # The `||` literal fallback disables set -e on purpose (SC2310): an unresolvable span never aborts the gate.
    # shellcheck disable=SC2310
    PHYS_FILE=$(canon_path "${FILE_PATH}" || printf '%s' "${FILE_PATH}")
    # shellcheck disable=SC2310
    PHYS_RAW_DIR=$(canon_path "${WIKI_RAW_DIR}" || printf '%s' "${WIKI_RAW_DIR}")
    case "${PHYS_FILE}" in
      "${PHYS_RAW_DIR}"/*.md) ;;
      */.glass-atrium/wiki/raw/*.md) ;;
      *) exit 0 ;;
    esac
    ;;
esac

# The destination is in the raw store: from here an unexpected failure blocks, since any exit other
# than 2 would let the write land unvalidated. The trap acts in the hook's own shell only — set -E
# carries it into every $( ) subshell, where the caller answers the failure.
trap 'if [[ "${BASH_SUBSHELL}" -eq 0 ]]; then block_internal "unexpected failure at line ${LINENO}"; fi' ERR

# V7: no sanctioned Edit flow exists (Edit-based envelope backfill included) → any Edit blocks; correction = full-content Write over the file.
if [[ "${TOOL_NAME}" = "Edit" || "${TOOL_NAME}" = "MultiEdit" ]]; then
  emit_error "SCOPE-007" "block" \
    "Raw store is immutable — Edit forbidden" \
    "Write the full corrected content over the file — a re-save, V1-V6 re-validated" \
    "{\"file\":\"${FILE_PATH}\"}"
  exit 2
fi

# V8: symlink-ness only, never existence — a new destination under a real parent falls through to the content checks.
PARENT_DIR="${FILE_PATH%/*}"
if [[ -L "${FILE_PATH}" ]] || [[ -L "${PARENT_DIR}" ]]; then
  emit_error "SCOPE-008" "block" \
    "Raw destination state rejected — destination or its parent directory is a symbolic link" \
    "Write to a real path inside the raw store: remove the link and re-save, or correct the store layout" \
    "{\"file\":\"${FILE_PATH}\",\"parent\":\"${PARENT_DIR}\"}"
  exit 2
fi

# shellcheck disable=SC2310  # the reader's status is the verdict
CONTENT=$(get_raw_field "content") || block_internal "the write's content could not be read"

VIOLATIONS=()

# V5: 50KB upper bound
BYTES=$(printf '%s' "${CONTENT}" | wc -c | tr -d ' ')
if [[ "${BYTES}" -gt 51200 ]]; then
  VIOLATIONS+=("V5: ${BYTES} bytes over the 51200-byte limit")
fi

# Frontmatter = lines between the first and second ---
FM=$(printf '%s\n' "${CONTENT}" | drain_after awk '
  BEGIN { in_fm=0; cnt=0 }
  /^---[[:space:]]*$/ { cnt++; if (cnt==1) { in_fm=1; next } else if (cnt==2) { in_fm=0; exit } }
  in_fm { print }
')

# V1: exactly 3 fields (source_url, collected, collector)
SRC_CNT=$(printf '%s\n' "${FM}" | grep -c '^source_url:' || true)
COL_CNT=$(printf '%s\n' "${FM}" | grep -c '^collected:' || true)
CTR_CNT=$(printf '%s\n' "${FM}" | grep -c '^collector:' || true)
TOTAL_FIELDS=$(printf '%s\n' "${FM}" | grep -c '^[a-zA-Z_][a-zA-Z0-9_]*:' || true)

if [[ "${SRC_CNT}" != "1" ]] || [[ "${COL_CNT}" != "1" ]] || [[ "${CTR_CNT}" != "1" ]] || [[ "${TOTAL_FIELDS}" != "3" ]]; then
  VIOLATIONS+=("V1: frontmatter needs exactly source_url, collected, collector")
fi

# V2: source_url is a single URL
SRC_LINE=$(printf '%s\n' "${FM}" | grep '^source_url:' | head -1 || true)
if [[ -n "${SRC_LINE}" ]]; then
  # shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
  if ! printf '%s' "${SRC_LINE}" | drain_after grep -Eq '^source_url:[[:space:]]+https?://[^[:space:],]+$'; then
    VIOLATIONS+=("V2: source_url is not a single URL")
  elif printf '%s' "${SRC_LINE}" | drain_after grep -Eiq 'https?://.*https?://'; then
    VIOLATIONS+=("V2: source_url carries several URLs")
  else
    # V9: one address = one stored file. Asked only for an address V2 accepts; RAW_REPEAT_PY holds the rule.
    # shellcheck disable=SC2310  # the lookup's status is the verdict
    REPEAT=$(printf '%s\n%s' "${SRC_LINE}" "${FILE_PATH}" | python3 -I -S -c "${RAW_REPEAT_PY}" 2>/dev/null) \
      || block_internal "the stored raw sources could not be searched for the write's source_url"
    if [[ -n "${REPEAT}" ]]; then
      VIOLATIONS+=("V9: source_url already stored under another file")
    fi
  fi
fi

BODY=$(printf '%s\n' "${CONTENT}" | awk '
  BEGIN { cnt=0 }
  /^---[[:space:]]*$/ { cnt++; if (cnt<=2) next }
  cnt>=2 { print }
')

# V3 vacant: V1/V2 hold only the frontmatter half of one-URL-per-file; nothing checks the body half (header, Honest limits).
# V4 vacant: no translation check — a language signal cannot tell a translated source from one written in that language.

# V6: the body IS the envelope. After the frontmatter come only blank lines, one opening marker line, the
# source text, one closing marker line, and blank lines again — nothing outside the markers, so no text can
# sit beside the quoted source unlabelled. Inside, no line may carry the marker word at all: a source that
# writes its own closing marker (marker injection) would otherwise end the envelope early and speak outside
# it. Markers are whole-line HTML comments (non-rendering); the opening one may carry a `: label`.
# The document must also open with its frontmatter, or text above the first `---` would be in neither part.
V6_VERDICT=$(printf '%s\n' "${BODY}" | drain_after awk '
  BEGIN { st = 0; bad = "" }
  bad != "" { next }
  st == 0 && /^[[:space:]]*$/ { next }
  st == 0 && /^<!--[[:space:]]*UNTRUSTED-SOURCE([[:space:]]*|[[:space:]]*:[^>]*)-->[[:space:]]*$/ { st = 1; next }
  st == 0 { bad = (toupper($0) ~ /UNTRUSTED-SOURCE/) ? "order" : "before"; next }
  st == 1 && /^<!--[[:space:]]*\/UNTRUSTED-SOURCE[[:space:]]*-->[[:space:]]*$/ { st = 2; next }
  st == 1 && toupper($0) ~ /UNTRUSTED-SOURCE/ { bad = "inject"; next }
  st == 1 { next }
  st == 2 && /^[[:space:]]*$/ { next }
  st == 2 { bad = (toupper($0) ~ /UNTRUSTED-SOURCE/) ? "inject" : "after"; next }
  END {
    if (bad != "") print bad
    else if (st == 0) print "missing"
    else if (st == 1) print "unclosed"
  }
')
# parameter expansion, not `| head -n 1`: head closing the pipe early fails it under pipefail on a large write
FIRST_LINE="${CONTENT%%$'\n'*}"
if [[ ! "${FIRST_LINE}" =~ ^---[[:space:]]*$ ]]; then
  VIOLATIONS+=("V6: text before the frontmatter")
fi
case "${V6_VERDICT}" in
  "") ;;
  missing) VIOLATIONS+=("V6: envelope marker missing") ;;
  unclosed) VIOLATIONS+=("V6: closing envelope marker missing") ;;
  order) VIOLATIONS+=("V6: opening envelope marker does not precede the closing one") ;;
  before) VIOLATIONS+=("V6: text outside the envelope, before the opening marker") ;;
  after) VIOLATIONS+=("V6: text outside the envelope, after the closing marker") ;;
  *) VIOLATIONS+=("V6: a second envelope marker inside or after the envelope (marker injection)") ;;
esac

if [[ ${#VIOLATIONS[@]} -eq 0 ]]; then
  exit 0
fi

for v in "${VIOLATIONS[@]}"; do
  case "${v}" in
    V1:*) emit_error "SCOPE-001" "block" \
      "Raw file frontmatter field mismatch" \
      "Ensure frontmatter has exactly 3 fields: source_url, collected, collector" \
      "{\"file\":\"${FILE_PATH}\"}" ;;
    V2:*) emit_error "SCOPE-002" "block" \
      "Raw file source_url format invalid" \
      "Provide a single valid URL in source_url field" \
      "{\"file\":\"${FILE_PATH}\"}" ;;
    # SCOPE-003 and SCOPE-004 are retired, never reassigned.
    V5:*) emit_error "SCOPE-005" "block" \
      "Raw file exceeds 50KB size limit" \
      "Skip the source and report it — never split or trim" \
      "{\"file\":\"${FILE_PATH}\"}" ;;
    V6:*) emit_error "SCOPE-006" "block" \
      "Raw file body-resident provenance envelope missing or malformed" \
      "Start the file with its frontmatter, then put the whole body between one '<!-- UNTRUSTED-SOURCE -->' line and one '<!-- /UNTRUSTED-SOURCE -->' line, with nothing outside them; if the source itself contains the marker text, skip the source and report it" \
      "{\"file\":\"${FILE_PATH}\"}" ;;
    # REPEAT = the address, a line break, the stored files — both already capped and printable (RAW_REPEAT_PY).
    V9:*) emit_error "SCOPE-013" "block" \
      "Raw source address already stored — source_url ${REPEAT%%$'\n'*} is held by: ${REPEAT#*$'\n'}" \
      "Do not save one address under a second file name: use the stored file, or to correct its content Write the full corrected content over that file" \
      "{\"file\":\"${FILE_PATH}\"}" ;;
    # Unreachable: VIOLATIONS only holds V1/V2/V5/V6/V9 prefixes, and the exit 2 below blocks regardless.
    *) ;;
  esac
done
exit 2
