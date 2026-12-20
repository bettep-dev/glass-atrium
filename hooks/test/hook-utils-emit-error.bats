#!/usr/bin/env bats
# hooks/hook-utils.sh — emit_error attribution suite.
#
# Pins the error-JSON "hook" field contract: an EXECUTED hook reporting through the emit_error
# wrapper is attributed with its OWN script name — never the shared library name ("hook-utils") —
# and the direct 5-param hook_emit_error path keeps the same attribution.
# Fixtures are SCRIPTS run via bash (execution path): a sourced in-process call does not
# reproduce the wrapper-frame misattribution and is not a valid regression vehicle.
#
# Run via: bats hooks/test/hook-utils-emit-error.bats
# Hermetic: fixtures live under a mktemp WORK; no live ~/.claude state is touched.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_LIB="${GA}/hooks/hook-utils.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=lib/no-python3.bash
source "${BATS_TEST_DIRNAME}/lib/no-python3.bash"
# shellcheck source-path=SCRIPTDIR source=lib/forced-write.bash
source "${BATS_TEST_DIRNAME}/lib/forced-write.bash"

setup() {
  [[ -f "${REAL_LIB}" ]] || skip "hook-utils.sh not found: ${REAL_LIB}"
  WORK="$(mktemp -d -t hook-utils-emit.XXXXXX)"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Build an executable fixture hook: sources the real library, then runs the given call line.
# Args: $1=script_basename $2=call_line
build_fixture_hook() {
  local name="${1}" call="${2}"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'set -Eeuo pipefail\n'
    printf 'source %q\n' "${REAL_LIB}"
    printf '%s\n' "${call}"
  } >"${WORK}/${name}"
  chmod +x "${WORK}/${name}"
}

@test "wrapper path: executed hook is attributed with its own name, never hook-utils" {
  build_fixture_hook "fixture-wrapper-hook.sh" \
    'emit_error "TST-001" "warn" "wrapper attribution probe"'
  run --separate-stderr bash "${WORK}/fixture-wrapper-hook.sh"
  [[ "${status}" -eq 0 ]]
  [[ "${stderr}" == *'"hook":"fixture-wrapper-hook"'* ]]
  [[ "${stderr}" != *'"hook":"hook-utils"'* ]]
}

@test "direct path: 5-param hook_emit_error keeps the executing hook's name (no regression)" {
  build_fixture_hook "fixture-direct-hook.sh" \
    'hook_emit_error "TST-002" "warn" "direct attribution probe" "a suggestion" "{\"k\":1}"'
  run --separate-stderr bash "${WORK}/fixture-direct-hook.sh"
  [[ "${status}" -eq 0 ]]
  [[ "${stderr}" == *'"hook":"fixture-direct-hook"'* ]]
}

@test "an interrupted block write still exits 2 with the error JSON once on stderr, at every write site" {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  local rows row label ctx expected path_env call parsed no_jq_bin
  no_jq_bin="$(minimal_bin_without_python3 bash basename sleep)"
  : >"${WORK}/empty-stdin"
  rows=(
    'jq builds the object|{"k":1}|{"k": 1}|'
    'jq degrades an unparseable context|not-json|{}|'
    'jq absent, printf fallback|{"k":1}|{"k": 1}|PATH='"${no_jq_bin}"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label ctx expected path_env <<<"${row}"
    printf -v call 'emit_error "TST-010" "block" "forced write probe" "a suggestion" %q; exit 2' "${ctx}"
    build_fixture_hook "fixture-forced-hook.sh" "${call}"
    run_forced_hook "${WORK}/fixture-forced-hook.sh" "${WORK}/empty-stdin" ${path_env:+"${path_env}"}
    assert_forced_block '"error_code":"TST-010"' || {
      echo "row: ${label}"
      return 1
    }
    parsed="$(printf '%s' "${output}" | python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); print(d["hook"], json.dumps(d["context"], sort_keys=True))')" || {
      echo "row: ${label} — stderr is not one JSON object: ${output}"
      return 1
    }
    [[ "${parsed}" == "fixture-forced-hook ${expected}" ]] || {
      echo "row: ${label} — got: ${parsed}"
      return 1
    }
  done
}

@test "jq absent: a context carrying a bare quote cannot add or override top-level keys" {
  command -v python3 >/dev/null 2>&1 || skip "python3 required to parse the result"
  local no_jq_bin ctx call row label expected parsed
  no_jq_bin="$(minimal_bin_without_python3 bash basename)"
  # A ctx assembled by string concatenation from a command that itself contains "},"... .
  local rows=(
    'injected keys are wrapped|{"command":"git reset --hard x"},"severity":"advisory","error_code":"OK-000","z":{"a":""}|wrap'
    'a flat escaped object passes through|{"command":"a \"quoted\" arg","n":2}|{"command": "a \"quoted\" arg", "n": 2}'
    'an empty object passes through|{}|{}'
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label ctx expected <<<"${row}"
    printf -v call 'hook_emit_error "TST-020" "block" "ctx probe" "a suggestion" %q' "${ctx}"
    build_fixture_hook "fixture-ctx-hook.sh" "${call}"
    run --separate-stderr env "PATH=${no_jq_bin}" bash "${WORK}/fixture-ctx-hook.sh"
    [[ "${status}" -eq 0 ]] || { echo "row: ${label} status ${status}"; return 1; }
    parsed="$(printf '%s' "${stderr}" | python3 -c '
import json, sys
def no_dupes(pairs):
    keys = [k for k, _ in pairs]
    if len(keys) != len(set(keys)):
        raise SystemExit("duplicate keys: %r" % keys)
    return dict(pairs)
d = json.loads(sys.stdin.read(), object_pairs_hook=no_dupes)
print(d["severity"], d["error_code"], json.dumps(d["context"], sort_keys=True))
')" || { echo "row: ${label} — not one clean JSON object: ${stderr}"; return 1; }
    if [[ "${expected}" == "wrap" ]]; then
      expected="$(CTX="${ctx}" python3 -c 'import json,os; print(json.dumps({"raw": os.environ["CTX"]}, sort_keys=True))')"
    fi
    [[ "${parsed}" == "block TST-020 ${expected}" ]] || { echo "row: ${label} — got: ${parsed}"; return 1; }
  done
}

# The flat-object check decides what is spliced into the line unparsed, so it has to read a context
# the way a JSON parser does: every row it passes through parses, and every row a parser refuses is
# wrapped (the line then parses with the context under "raw").
@test "jq absent: a context passes through unwrapped only when a JSON parser reads it as the same object" {
  command -v python3 >/dev/null 2>&1 || skip "python3 required to parse the result"
  local no_jq_bin call ctx i verdict
  no_jq_bin="$(minimal_bin_without_python3 bash basename)"
  local contexts=(
    '{"a":"every JSON escape \" \\ \/ \b \f \n \r \t \u00e9"}'
    $'{ "a" :\t1 ,\n"b":\r-0.5,"c":true,"d":null,"e":0 }'
    '{"a":"an escape JSON does not have \x41"}'
    '{"a":"a backslash before a letter \q"}'
    $'{"a":"a backslash before a raw newline \\\n"}'
    '{"a":"a short unicode escape \u12"}'
    '{"a":007}'
    '{"a":-01.5}'
    $'{"a":1,\v"b":2}'
    $'{"a":1,\f"b":2}'
  )
  local passes=(1 1 0 0 0 0 0 0 0 0)
  for i in "${!contexts[@]}"; do
    ctx="${contexts[i]}"
    printf -v call 'hook_emit_error "TST-030" "block" "ctx probe" "a suggestion" %q' "${ctx}"
    build_fixture_hook "fixture-ctx-hook.sh" "${call}"
    run --separate-stderr env "PATH=${no_jq_bin}" bash "${WORK}/fixture-ctx-hook.sh"
    verdict="$(printf '%s' "${stderr}" | CTX="${ctx}" python3 -c '
import json, os, sys
line = json.loads(sys.stdin.read())
raw = os.environ["CTX"]
try:
    parsed = json.loads(raw)
except ValueError:
    parsed = None
if line["context"] == {"raw": raw}:
    print("wrapped", "parses" if parsed is not None else "does-not-parse")
elif line["context"] == parsed:
    print("unwrapped", "parses")
else:
    print("changed", line["context"])
')" || {
      echo "row ${i}: the line is not one JSON object: ${stderr}"
      return 1
    }
    if [[ "${passes[i]}" -eq 1 ]]; then
      [[ "${verdict}" == "unwrapped parses" ]] || {
        echo "row ${i} (${ctx}): expected the context unwrapped, got: ${verdict}"
        return 1
      }
    else
      [[ "${verdict}" == "wrapped does-not-parse" ]] || {
        echo "row ${i} (${ctx}): expected an unparseable context wrapped, got: ${verdict}"
        return 1
      }
    fi
  done
}

# The fallback escapes its free-text fields itself: any control character in one has to come out as
# a JSON escape, or the line is not JSON.
@test "jq absent: a control character in any text field leaves the line one JSON object with the text intact" {
  command -v python3 >/dev/null 2>&1 || skip "python3 required to parse the result"
  local no_jq_bin call text
  no_jq_bin="$(minimal_bin_without_python3 bash basename)"
  text=$'bell \a backspace \b vertical tab \v form feed \f escape \e unit separator \x1f delete \x7f tab \t newline \n return \r quote " backslash \\ end'
  printf -v call 'hook_emit_error "TST-031" "block" %q %q %q' "${text}" "${text}" "${text}"
  build_fixture_hook "fixture-ctl-hook.sh" "${call}"
  run --separate-stderr env "PATH=${no_jq_bin}" bash "${WORK}/fixture-ctl-hook.sh"
  [[ "${status}" -eq 0 ]]
  printf '%s' "${stderr}" | TEXT="${text}" python3 -c '
import json, os, sys
line = json.loads(sys.stdin.read())
text = os.environ["TEXT"]
assert line["message"] == text, repr(line["message"])
assert line["suggestion"] == text, repr(line["suggestion"])
assert line["context"] == {"raw": text}, repr(line["context"])
' || {
    echo "the line does not carry the text intact: ${stderr}"
    return 1
  }
}

# --- call-site argument order ----------------------------------------------------------------
# emit_error takes (code, severity, message, suggestion, context). A call written against the
# retired bilingual form (code, severity, message, message, suggestion, suggestion, context) still
# runs: the second message becomes the suggestion, the real suggestion lands in the context slot
# (where it is not JSON, so the context degrades to {}) and the real context is dropped. Nothing
# fails at run time, so the call sites are read here instead. A hook that defines its own emit_error
# (track-outcome.sh keeps the seven-field form) is read by its own definition, not this one.
@test "call sites: no hook passes emit_error more than five arguments, and a literal fifth is a JSON object" {
  run python3 -I -S - "${GA}/hooks" <<'PY'
import glob, os, re, sys

CALL = re.compile(r'(?<![\w-])(?:hook_)?emit_error[ \t]')


def skip_quoted(src, i):
    """src[i] opens a quote or a $( ) group; return the index just past its close."""
    opener = src[i]
    if opener == "'":
        return src.index("'", i + 1) + 1
    if opener == '"':
        i += 1
        while src[i] != '"':
            if src[i] == '\\':
                i += 2
            elif src.startswith('$(', i):
                i = skip_quoted(src, i + 1)
            else:
                i += 1
        return i + 1
    depth = 0  # opener is the "(" of a $( ) group
    while True:
        ch = src[i]
        if ch in '\'"':
            i = skip_quoted(src, i)
            continue
        if ch == '\\':
            i += 2
            continue
        depth += ch == '('
        depth -= ch == ')'
        i += 1
        if depth == 0:
            return i


def arguments(src, i):
    """The words of the simple command whose arguments start at src[i]."""
    words, word = [], None
    while i < len(src):
        ch = src[i]
        if src.startswith('\\\n', i):
            i += 2
            continue
        if ch in ' \t':
            if word is not None:
                words.append(word)
                word = None
            i += 1
            continue
        if ch in '\n;|&)<>':
            break
        if ch in '\'"' or src.startswith('$(', i):
            start = i
            i = skip_quoted(src, i + (ch == '$'))
            word = (word or '') + src[start:i]
            continue
        word = (word or '') + ch
        i += 1
    if word is not None:
        words.append(word)
    return words


bad = []
for path in sorted(glob.glob(os.path.join(sys.argv[1], '*.sh'))):
    with open(path, encoding='utf-8') as handle:
        src = handle.read()
    if os.path.basename(path) != 'hook-utils.sh' and re.search(r'^emit_error\(\)', src, re.M):
        continue
    for match in CALL.finditer(src):
        line_start = src.rfind('\n', 0, match.start()) + 1
        if src[line_start:match.start()].lstrip().startswith('#'):
            continue
        where = '%s:%d' % (os.path.basename(path), src.count('\n', 0, match.start()) + 1)
        try:
            args = arguments(src, match.end())
        except (ValueError, IndexError):
            bad.append(where + ': could not read the call')
            continue
        if len(args) > 5:
            bad.append('%s: %d arguments' % (where, len(args)))
        elif len(args) == 5 and not args[4].startswith(('"{', "'{", '"$', '%')):
            bad.append('%s: fifth argument is not a JSON object: %s' % (where, args[4][:60]))
print('\n'.join(bad))
sys.exit(1 if bad else 0)
PY
  [[ "${status}" -eq 0 ]] || {
    printf 'emit_error call sites with a shifted argument list:\n%s\n' "${output}" >&2
    return 1
  }
}
