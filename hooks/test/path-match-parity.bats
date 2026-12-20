#!/usr/bin/env bats
# path-match-parity.bats — the one rule two checks share for "does this claimed path name a file in
# that tool history":
#   hooks/lib/style_ref_match.py   → style_ref_matches        (a style_ref against the Read history)
#   hooks/lib/code-based-grader.sh → _cbg_path_matches_writes (a files_changed entry against the
#                                                              Write/Edit history)
# Rule: the two paths are the same file when, written as runs of components, one is the other or
# its trailing components. A relative claim matches its absolute history entry; a bare file name
# matches that name in any directory; nothing is matched by a part of another name.
# The grader has one leg more: a claim may name a directory, and an entry under it matches. A
# style_ref never names one (a directory cannot be Read), so the matcher has no such leg.
# One table drives both implementations, so they cannot drift apart.

bats_require_minimum_version 1.5.0

PY_LIB="${BATS_TEST_DIRNAME}/../lib/style_ref_match.py"
SH_LIB="${BATS_TEST_DIRNAME}/../lib/code-based-grader.sh"

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
}

# Rows: "<matcher>|<grader>|<claimed>|<history entry>". The two verdicts differ only where the claim is
# a directory. No row uses a "~" claim: the grader receives its claim ~-expanded, the matcher drops a
# leading "~" — the two are compared on what both receive.
ROWS=(
  'yes|yes|src/a/b.ts|/repo/src/a/b.ts'
  'yes|yes|./src/a/b.ts|/repo/src/a/b.ts'
  'yes|yes|b.ts|/repo/src/a/b.ts'
  'yes|yes|a/b.ts|/repo/src/a/b.ts'
  'yes|yes|/repo/src/a/b.ts|src/a/b.ts'
  'yes|yes|/repo/src/a/b.ts|/repo/src/a/b.ts'
  'yes|yes|../a/b.ts|/repo/src/a/b.ts'
  'yes|yes|src//a/b.ts|/repo/src/a/b.ts'
  'yes|yes|src/a/dir/|/repo/src/a/dir'
  'yes|yes|hooks/한글.sh|/repo/hooks/한글.sh'
  'yes|yes|docs/a b.md|/repo/docs/a b.md'
  'no|yes|src/a|/repo/src/a/b.ts'
  'no|yes|src/a/|/repo/src/a/b.ts'
  'no|yes|repo/src|/repo/src/a/b.ts'
  'no|yes|/repo|/repo/src/a/b.ts'
  'no|no|s|/repo/src/a/b.ts'
  'no|no|b|/repo/src/a/b.ts'
  'no|no|ts|/repo/src/a/b.ts'
  'no|no|.ts|/repo/src/a/b.ts'
  'no|no|a/b|/repo/src/a/b.ts'
  'no|no|rc/a|/repo/src/a/b.ts'
  'no|no|rc/a/b.ts|/repo/src/a/b.ts'
  'no|no|src/x/index.ts|/repo/lib/y/index.ts'
  'no|no|src/x|/repo/lib/x-files/index.ts'
  'no|no|Button.tsx|/repo/src/MyButton.tsx'
  'no|no|src/a/b.ts|/repo/src/a/b.tsx'
  'no|no|src/a/b.tsx|/repo/src/a/b.ts'
  'no|no|/|/repo/src/a/b.ts'
  'no|no|.|/repo/src/a/b.ts'
  'no|no|..|/repo/src/a/b.ts'
  'no|no|SRC/a/b.ts|/repo/src/a/b.ts'
)

# The matcher's verdict for one row, as yes/no.
py_verdict() {
  python3 -I -c '
import sys
ns = {}
with open(sys.argv[1], encoding="utf-8") as fh:
    exec(compile(fh.read(), sys.argv[1], "exec"), ns)
print("yes" if ns["style_ref_matches"](sys.argv[2], [sys.argv[3]]) else "no")
' "${PY_LIB}" "$1" "$2"
}

# The grader's verdict for one row, as yes/no.
sh_verdict() {
  # shellcheck disable=SC2016  # the child shell expands its own positional parameters
  bash -c 'source "$1"; if _cbg_path_matches_writes "$2" "$3"; then printf yes; else printf no; fi' \
    _ "${SH_LIB}" "$1" "$2"
}

@test "the matcher and the grader give the table's verdict for every row" {
  local row want_matcher want_grader claimed entry got bad=""
  for row in "${ROWS[@]}"; do
    IFS='|' read -r want_matcher want_grader claimed entry <<<"${row}"
    got="$(py_verdict "${claimed}" "${entry}")"
    [[ "${got}" == "${want_matcher}" ]] || bad+="matcher: [${claimed}] vs [${entry}] → ${got}, expected ${want_matcher}"$'\n'
    got="$(sh_verdict "${claimed}" "${entry}")"
    [[ "${got}" == "${want_grader}" ]] || bad+="grader:  [${claimed}] vs [${entry}] → ${got}, expected ${want_grader}"$'\n'
  done
  [[ -z "${bad}" ]] || {
    printf '%s' "${bad}"
    return 1
  }
}

@test "a claim is matched by any one entry of a longer history, and by none of an unrelated one" {
  local history
  history="$(printf '%s\n' /repo/README.md /repo/lib/y/index.ts '' /repo/src/a/b.ts /repo/src/z.ts)"
  [[ "$(sh_verdict 'src/a/b.ts' "${history}")" == "yes" ]] || return 1
  [[ "$(sh_verdict 'src/x/index.ts' "${history}")" == "no" ]] || return 1
  run python3 -I -c '
import sys
ns = {}
with open(sys.argv[1], encoding="utf-8") as fh:
    exec(compile(fh.read(), sys.argv[1], "exec"), ns)
history = ["/repo/README.md", "/repo/lib/y/index.ts", "", None, 5, "/repo/src/a/b.ts"]
match = ns["style_ref_matches"]
print(match("src/a/b.ts", history), match("src/x/index.ts", history), match("", history), match(None, history), match(5, history))
' "${PY_LIB}"
  [[ "${status}" -eq 0 && "${output}" == "True False False False False" ]] || {
    printf 'status %s: %s\n' "${status}" "${output}"
    return 1
  }
}

@test "the matcher takes a style_ref as it is written by hand" {
  # quotes, backticks, surrounding blanks and a home-relative spelling name the same file
  local ref
  # shellcheck disable=SC2088  # the literal "~" is the value under test
  for ref in ' src/a/b.ts ' '`src/a/b.ts`' '"src/a/b.ts"' "'src/a/b.ts'" '~/repo/src/a/b.ts'; do
    [[ "$(py_verdict "${ref}" '/home/u/repo/src/a/b.ts')" == "yes" ]] || {
      printf 'not matched: [%s]\n' "${ref}"
      return 1
    }
  done
}

# A tool call is the assistant's own: an entry that names another author holds none.
@test "the collector counts a Read only from an assistant entry" {
  local transcript="${BATS_TEST_TMPDIR}/agent.jsonl"
  python3 -c '
import json, sys

def read_item(path):
    return {"type": "tool_use", "name": "Read", "input": {"file_path": path}}

lines = [
    {"type": "assistant", "message": {"role": "assistant", "content": [read_item("/repo/real/assistant-typed.ts")]}},
    {"message": {"role": "assistant", "content": [read_item("/repo/real/assistant-role.ts")]}},
    {"content": [read_item("/repo/real/no-author.ts")]},
    {"type": "user", "message": {"role": "user", "content": [read_item("/repo/other/user-role.ts")]}},
    {"type": "user", "content": [read_item("/repo/other/user-typed.ts")]},
    {"role": "user", "content": [read_item("/repo/other/top-role.ts")]},
    {"type": "system", "content": [read_item("/repo/other/system.ts")]},
    {"type": "tool_result", "content": [read_item("/repo/other/tool-result.ts")]},
    {"type": "assistant", "message": {"role": "user", "content": [read_item("/repo/other/role-wins.ts")]}},
]
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    for line in lines:
        fh.write(json.dumps(line) + "\n")
' "${transcript}"
  run env STYLE_REF_READCACHE_OFF=1 python3 -I -c '
import sys
ns = {}
with open(sys.argv[1], encoding="utf-8") as fh:
    exec(compile(fh.read(), sys.argv[1], "exec"), ns)
print(",".join(ns["collect_read_paths"](sys.argv[2])))
' "${PY_LIB}" "${transcript}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "/repo/real/assistant-typed.ts,/repo/real/assistant-role.ts,/repo/real/no-author.ts" ]] || {
    printf 'collected: %s\n' "${output}"
    return 1
  }
}
