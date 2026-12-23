#!/usr/bin/env bash
# validate-edit-syntax.sh — PreToolUse(Write|Edit) syntax advisory. Runs a language-native parse-only check
# (bash -n / node --check / py_compile, by extension allowlist) on the post-write content, flagging a
# malformed edit BEFORE it lands rather than at the next run.
#
# Advisory only: an invalid-syntax write WARNS on stderr and allows (exit 0); it never blocks.
# Instant kill switch: SYNTAX_GATE_OFF (non-empty) → exit 0.
#
# Extension allowlist (anything else → allow): .sh/.bash → bash -n · .js/.mjs/.cjs → node --check ·
# .py → py_compile. Templates are EXEMPT (a path under templates/ or a template-suffixed basename holds
# placeholder syntax that is not valid source) — the SWE-agent ACI edit-lint precedent lints real source,
# not scaffolds.
#
# Content source: Write → the full new content; Edit → the file reconstructed with the old→new substitution
# applied, so a fragment is never checked in isolation (a partial fragment is not a complete program).
# Un-reconstructable Edit (file absent / old_string not found) → allow (fail-open, no false positive).
#
# An Edit's file is read only when it is a regular file no larger than MAX_SOURCE_BYTES, opened without
# waiting: a pipe, a device or a larger file is left unchecked (allow), so the check cannot hang on
# one or grow without bound.
#
# What reaches the model: the note carries the file's name and the checker's first line. Both can hold
# text the file's author chose (a name, the word a shell syntax error quotes), so both are cut to a
# fixed length with control characters taken out, and the checker's line is given in quotes as the
# checker's own output.
#
# Fail-open on EVERYTHING (absent python3/node, unreadable file, parse/internal error) → exit 0. A gate
# that walls off every edit on its own bug has system-wide blast radius; the worst default case is a
# missing or spurious advisory line.

set -Eeuo pipefail
IFS=$'\n\t'

# shellcheck source=hook-utils.sh
source "${BASH_SOURCE%/*}/hook-utils.sh"

# Diagnostic ERR trap — fail-open. An internal error must never block an edit.
trap 'printf "[edit-syntax] internal error at line %d: %s — fail-open (exit 0)\n" "${LINENO}" "${BASH_COMMAND}" >&2; exit 0' ERR

# Instant kill switch.
[[ -n "${SYNTAX_GATE_OFF:-}" ]] && exit 0

# The largest file an Edit is rebuilt from, and the lengths the note's two quoted parts are cut to.
readonly MAX_SOURCE_BYTES=2097152
readonly MAX_NAME_CHARS=120
readonly MAX_CHECKER_LINE_CHARS=200

# print_excerpt TEXT MAX — TEXT on one line for the note: every byte outside printable ASCII becomes
# `?`, and what is longer than MAX is cut there with a mark that says so. The cut comes first: in bash 3.2
# a replacement takes time that grows with the square of the text's length.
print_excerpt() {
  local LC_ALL=C text="${1}" max="${2}" cut_mark=""
  ((${#text} <= max)) || cut_mark="...(cut)"
  text="${text:0:max}"
  printf '%s' "${text//[^ -~]/?}${cut_mark}"
}

INPUT="$(hook_read_input)"
TOOL_NAME="$(hook_get_field "${INPUT}" "tool_name")"

# Belt-and-suspenders for the matcher scope — anything other than Write/Edit → allow.
case "${TOOL_NAME:-}" in
  Write | Edit) : ;;
  *) exit 0 ;;
esac

FILE_PATH="$(hook_get_tool_input "${INPUT}" "file_path")"
[[ -z "${FILE_PATH}" ]] && exit 0

# Template exemption — a scaffold holds placeholder syntax that is not valid source.
basename_only="${FILE_PATH##*/}"
case "${FILE_PATH}" in
  */templates/* | */template/*) exit 0 ;;
esac
case "${basename_only}" in
  *.template | *.template.* | *.tmpl | *.tpl | *.j2 | *.jinja | *.jinja2 | *.mustache | *.hbs | *.handlebars)
    exit 0
    ;;
esac

# Extension → checker. No extension (basename has no dot) or an unlisted extension → allow.
[[ "${basename_only}" == *.* ]] || exit 0
ext="${basename_only##*.}"
ext="$(printf '%s' "${ext}" | tr '[:upper:]' '[:lower:]')"

checker=()
case "${ext}" in
  sh | bash) checker=(bash -n) ;;
  js | mjs | cjs)
    command -v node >/dev/null 2>&1 || exit 0
    checker=(node --check)
    ;;
  py) checker=(python3 -I -S -m py_compile) ;;
  *) exit 0 ;;
esac

# python3 is required to extract/reconstruct the effective content (and IS the py checker). Absent → allow.
command -v python3 >/dev/null 2>&1 || {
  printf '[edit-syntax] python3 not found — fail-open (exit 0)\n' >&2
  exit 0
}

# Sandbox for the reconstructed source + any py_compile bytecode artifact; trap-cleaned.
work_dir="$(mktemp -d 2>/dev/null)" || exit 0
# shellcheck disable=SC2329  # invoked from the EXIT trap string
delete_work_dir() {
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${work_dir}"; then
    rm -rf -- "${work_dir:?}"
  fi
}
trap 'delete_work_dir || true' EXIT
# Preserve the real extension — node --check picks CJS vs ESM module mode by it, so an
# extensionless temp file false-fails a valid .mjs / type:module import/export as CJS.
src_file="${work_dir}/src.${ext}"

# Emit the effective post-write content into src_file. Exit codes: 0 = written (check it) · 3 = skip
# (un-reconstructable Edit → allow) · other = internal failure (fail-open allow). json.load reads the
# hook envelope from stdin; the PY source is captured first so the heredoc never collides with that stdin.
EFFECTIVE_PY="$(
  cat <<'PY'
import io, json, os, stat, sys

OUT = sys.argv[1]
MAX_SOURCE_BYTES = int(sys.argv[2])


def read_source(path):
    """The text of a regular file no larger than MAX_SOURCE_BYTES, else None.

    Opened without waiting, so a pipe with no writer returns at once, and judged on the open
    descriptor, so the file that is read is the file that was checked.
    """
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_SOURCE_BYTES:
            return None
        chunks = []
        left = MAX_SOURCE_BYTES + 1
        while left > 0:
            chunk = os.read(fd, min(left, 1 << 20))
            if not chunk:
                break
            chunks.append(chunk)
            left -= len(chunk)
        if left <= 0:
            return None  # grew past the bound while it was read
    finally:
        os.close(fd)
    # the same decoding and line-end handling as open(path, encoding="utf-8").read()
    return io.TextIOWrapper(io.BytesIO(b"".join(chunks)), encoding="utf-8").read()


def main():
    d = json.load(sys.stdin)
    if not isinstance(d, dict):
        return 3
    tool = str(d.get("tool_name", ""))
    ti = d.get("tool_input", {}) or {}

    if tool == "Write":
        content = ti.get("content", "")
        if not isinstance(content, str):
            return 3
        with open(OUT, "w", encoding="utf-8") as f:
            f.write(content)
        return 0

    if tool == "Edit":
        path = ti.get("file_path", "")
        old = ti.get("old_string", "")
        new = ti.get("new_string", "")
        replace_all = bool(ti.get("replace_all", False))
        if not isinstance(path, str) or not isinstance(old, str) or not isinstance(new, str):
            return 3
        try:
            current = read_source(path)
        except Exception:
            return 3  # file absent / unreadable → cannot reconstruct
        if current is None:
            return 3  # not a regular file, or larger than the bound → left unchecked
        if old == "" or old not in current:
            return 3  # nothing to anchor the substitution → skip
        rebuilt = current.replace(old, new) if replace_all else current.replace(old, new, 1)
        with open(OUT, "w", encoding="utf-8") as f:
            f.write(rebuilt)
        return 0

    return 3


try:
    sys.exit(main())
except SystemExit:
    raise
except Exception:
    sys.exit(4)  # fail-open — never block on a reconstruction bug
PY
)"

rc=0
printf '%s' "${INPUT}" | python3 -I -S -c "${EFFECTIVE_PY}" "${src_file}" "${MAX_SOURCE_BYTES}" || rc=$?
# Skip (3) or any internal failure → allow.
[[ "${rc}" -eq 0 ]] || exit 0
[[ -f "${src_file}" ]] || exit 0

# Parse-only check. Capture stderr so the checker's own diagnostic (failing line + message) can
# surface in the advisory — discarding it (>/dev/null 2>&1) left a message-less "checker failed".
# Valid syntax → allow.
err_file="${work_dir}/checker.err"
if "${checker[@]}" "${src_file}" >/dev/null 2>"${err_file}"; then
  exit 0
fi

# First non-blank stderr line = the checker's diagnostic. The path in it is the sandbox src_file
# (transient temp), not the user's file — acceptable context for a syntax advisory, no secret leak.
# A shell syntax error quotes the word it stopped at, which is the file's own text, so the line is
# cut, cleaned and quoted (print_excerpt); the file's name is treated the same way.
first_err=""
[[ -s "${err_file}" ]] && first_err="$(grep -m1 -v '^[[:space:]]*$' "${err_file}" 2>/dev/null || true)"
[[ -z "${first_err}" ]] || first_err="$(print_excerpt "${first_err}" "${MAX_CHECKER_LINE_CHARS}")"
name_shown="${basename_only}"
if [[ "${name_shown}" == *[[:cntrl:]]* ]] || ((${#name_shown} > MAX_NAME_CHARS)); then
  name_shown="$(print_excerpt "${name_shown}" "${MAX_NAME_CHARS}")"
fi

# Invalid syntax → a non-blocking advisory.
# joined with a space: under this file's IFS, ${checker[*]} would put a line end between the words
checker_shown="${checker[0]}"
for word in "${checker[@]:1}"; do checker_shown+=" ${word}"; done
checker_said=""
[[ -z "${first_err}" ]] || checker_said=" — the checker's first line: \"${first_err}\""
syntax_note="SYNTAX advisory: the ${ext} write to ${name_shown} has a syntax error (${checker_shown} failed)${checker_said}. Non-blocking."
printf '[edit-syntax] %s\n' "${syntax_note}" >&2
# stderr at exit 0 never reaches the model; the same note also goes back as additionalContext.
hook_add_advisory "[edit-syntax] ${syntax_note}"
hook_flush_advisory PreToolUse
exit 0
