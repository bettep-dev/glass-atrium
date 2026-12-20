#!/usr/bin/env bats
# The field snapshot: hooks/lib/hook-dispatch.sh (hook_dispatch_write_snapshot) writes it from one
# parse of the payload, and the extractors in hooks/hook-utils.sh answer from it with shell builtins.
#
# Pins three contracts:
#   * PARITY: for every payload below, every extractor prints the same bytes with the snapshot as
#     without it — hook_get_field, hook_get_tool_input, hook_probe_tool_input, hook_get_fields,
#     hook_get_input_fields (NUL-separated records included) and the two envelope predicates
#     hook_is_subagent and hook_input_parses. Each payload runs in the C locale and in a Unicode
#     locale, with the snapshot written by either loader (the C scanner, the json package).
#   * NO INTERPRETER: for a key the snapshot holds, or that the payload does not have, the
#     extractors start no python3.
#   * FALLBACK: a snapshot that is not for this payload, not complete, not this user's, written in
#     another locale, or asked for a key it cannot represent is not used — every call parses for
#     itself, exactly as with no snapshot at all.
# The last group counts interpreter starts for one tool call through the dispatcher against the
# same hooks started one by one.
#
# Requires: bats 1.5+, python3, jq.
# Run via: bats hooks/test/hook-field-snapshot.bats

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
HOOKS="${GA}/hooks"
SOT="${GA}/lib/ga-env.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  WORK="$(mktemp -d -t ga-hook-field-snapshot.XXXXXX)"
  STARTS="${WORK}/python3-starts"
  : >"${STARTS}"
  mkdir -p "${WORK}/bin"
  # python3 on PATH is a shim that records each start
  printf '#!/usr/bin/env bash\nprintf "x\\n" >>%q\nexec %q "$@"\n' "${STARTS}" "$(command -v python3)" >"${WORK}/bin/python3"
  chmod +x "${WORK}/bin/python3"
  # en_US first: there the interpreter's stdout is strict, while C.UTF-8 (like C) passes undecodable
  # bytes through, so the pair covers both stdout error modes where both locales are installed
  UTF8_LOCALE="$(locale -a 2>/dev/null | grep -iE '^en_US\.utf-?8$' | head -n 1 || true)"
  [[ -n "${UTF8_LOCALE}" ]] || UTF8_LOCALE="$(locale -a 2>/dev/null | grep -iE '^C\.utf-?8$' | head -n 1 || true)"
  write_runner
  CASE=0
}

# The run asked for sudo: GA_TEST_ALLOW_SUDO=1, or a GitHub Actions job, whose runner is thrown
# away afterwards.
is_sudo_opted_in() {
  [[ "${GA_TEST_ALLOW_SUDO:-}" == "1" || "${GITHUB_ACTIONS:-}" == "true" ]]
}

teardown() {
  # a directory a test handed to root comes back first, or its entries cannot be removed
  if [[ -n "${HANDED_OFF:-}" && -d "${HANDED_OFF}" ]]; then
    sudo -n chown "$(id -u)" "${HANDED_OFF}"
  fi
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# ---------------------------------------------------------------- the extractor runner

# ${WORK}/run.sh <mode> <payload file> <out dir> [--any-predicate] <key>... [--any <key>...]
#   mode ref          no snapshot: every extractor parses for itself
#        snap         write a snapshot for the payload first (C scanner loader), then extract
#        snap-stdlib  the same with the json-package loader
#        given        extract with whatever GA_HOOK_FIELD_SNAPSHOT the caller exported
# Every key is read as a top-level field and as a tool_input field through each extractor, and the
# two predicates are asked once; outputs land in <out dir>, one file per call, raw bytes.
# <out dir>.fast-starts holds the python3 starts of the predicates and the keys before --any (with
# --any-predicate first, the predicates run last and are not in it), <out dir>.starts those of the
# whole run, <out dir>.snapshot says yes or no.
# Runs under errexit, nounset, pipefail and an ERR trap, the strictest setting a hook uses.
write_runner() {
  cat >"${WORK}/run.sh" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
mode="\$1" file="\$2" OUT="\$3"
shift 3
trap 'printf "ERR trap at line %s\n" "\${LINENO}" >>"\${OUT}.err-trap"' ERR
source "${HOOKS}/hook-utils.sh"
source "${HOOKS}/lib/hook-dispatch.sh"
STARTS="${STARTS}"
EOF
  cat >>"${WORK}/run.sh" <<'EOF'
text="$(cat -- "${file}")"
mkdir -p "${OUT}"
snapshot=no
case "${mode}" in
  ref) unset GA_HOOK_FIELD_SNAPSHOT ;;
  snap | snap-stdlib)
    unset GA_HOOK_FIELD_SNAPSHOT
    loader=""
    [[ "${mode}" == "snap" ]] || loader="stdlib"
    if hook_dispatch_write_snapshot "${OUT}.fields" "${text}" "${loader}"; then
      export GA_HOOK_FIELD_SNAPSHOT="${OUT}.fields"
      snapshot=yes
    fi
    ;;
  given) [[ -n "${GA_HOOK_FIELD_SNAPSHOT:-}" ]] && snapshot=given ;;
esac
printf '%s\n' "${snapshot}" >"${OUT}.snapshot"
# nothing was exported, so the extractors below would run exactly as in mode ref
[[ "${snapshot}" != "no" || "${mode}" == "ref" || "${RUNNER_NEEDS_SNAPSHOT:-0}" != "1" ]] || exit 0
[[ "${RUNNER_NOCASEMATCH:-0}" != "1" ]] || shopt -s nocasematch
: >"${STARTS}"

n=0
keys=()
one_key() {
  n=$((n + 1))
  hook_get_field "${text}" "$1" >"${OUT}/${n}.field"
  hook_get_tool_input "${text}" "$1" >"${OUT}/${n}.tool-input"
  hook_probe_tool_input "${text}" "$1" >"${OUT}/${n}.probe"
  hook_get_fields "${text}" "$1" >"${OUT}/${n}.fields"
  hook_get_input_fields "${text}" "$1" "tool_input.$1" >"${OUT}/${n}.input-fields"
}
group_calls() {
  local -a sub=()
  local k
  ((${#keys[@]} > 0)) || return 0
  for k in "${keys[@]}"; do sub+=("tool_input.${k}"); done
  hook_get_fields "${text}" "${keys[@]}" >"${OUT}/${n}.all-fields"
  hook_get_input_fields "${text}" "${keys[@]}" "${sub[@]}" >"${OUT}/${n}.all-input-fields"
  keys=()
}
predicates() {
  if hook_is_subagent "${text}"; then echo subagent; else echo main; fi >"${OUT}/0.subagent"
  if hook_input_parses "${text}"; then echo object; else echo unreadable; fi >"${OUT}/0.parses"
}
[[ "${1:-}" == "--any-predicate" ]] || predicates
for arg in "$@"; do
  case "${arg}" in
    --fast | --any-predicate) continue ;;
    --any)
      group_calls
      wc -l <"${STARTS}" | tr -d ' ' >"${OUT}.fast-starts"
      continue
      ;;
  esac
  one_key "${arg}"
  keys+=("${arg}")
done
group_calls
[[ "${1:-}" != "--any-predicate" ]] || predicates
[[ -e "${OUT}.fast-starts" ]] || wc -l <"${STARTS}" | tr -d ' ' >"${OUT}.fast-starts"
wc -l <"${STARTS}" | tr -d ' ' >"${OUT}.starts"
EOF
  chmod +x "${WORK}/run.sh"
}

# run_mode <locale> <mode> <payload file> <out dir> <keys...>
run_mode() {
  local loc="$1"
  shift
  env PATH="${WORK}/bin:${PATH}" LC_ALL="${loc}" "${WORK}/run.sh" "$@" || {
    echo "runner failed: locale=${loc} $1 $3"
    cat "$3.err-trap" 2>/dev/null
    return 1
  }
  [[ ! -e "$3.err-trap" ]] || {
    echo "ERR trap fired: locale=${loc} $1"
    cat "$3.err-trap"
    return 1
  }
}

# parity <yes|no|any> <keys and group markers...> — the payload is ${WORK}/payload (see payload).
# Runs the extractors without a snapshot and with one, in the C locale (both loaders) and in a
# UTF-8 locale (PARITY_LOCALES=C: the C locale only, for payloads whose reading no locale changes),
# and requires identical output files. <yes|no> is whether a snapshot must exist. With one, the
# predicates and the keys before --any must have started no interpreter. Where none is written the
# extractors are not run again: nothing is exported, so they are the reference run.
parity() {
  local expect="$1" loc mode base ref
  local -a locales=(C)
  shift
  [[ -z "${UTF8_LOCALE}" || "${PARITY_LOCALES:-both}" == "C" ]] || locales+=("${UTF8_LOCALE}")
  CASE=$((CASE + 1))
  for loc in "${locales[@]}"; do
    base="${WORK}/case${CASE}.${loc}"
    ref="${base}.ref"
    [[ "${expect}" == "no" ]] || run_mode "${loc}" ref "${WORK}/payload" "${ref}" "$@" || return 1
    for mode in snap snap-stdlib; do
      # the json-package loader differs from the C scanner in the parse alone, which no locale changes
      [[ "${mode}" == "snap" || "${loc}" == "C" ]] || continue
      RUNNER_NEEDS_SNAPSHOT=1 run_mode "${loc}" "${mode}" "${WORK}/payload" "${base}.${mode}" "$@" || return 1
      if [[ "${expect}" != "any" && "$(<"${base}.${mode}.snapshot")" != "${expect}" ]]; then
        echo "snapshot expected ${expect}, got $(<"${base}.${mode}.snapshot"): locale=${loc} mode=${mode} payload=$(head -c 300 "${WORK}/payload")"
        return 1
      fi
      # without a snapshot nothing is exported and the extractors run as in the reference
      [[ "$(<"${base}.${mode}.snapshot")" == "yes" ]] || continue
      diff -r "${ref}" "${base}.${mode}" >"${base}.${mode}.diff" 2>&1 || {
        echo "output differs: locale=${loc} mode=${mode} payload=$(head -c 300 "${WORK}/payload")"
        head -n 20 "${base}.${mode}.diff"
        return 1
      }
      [[ "$(<"${base}.${mode}.fast-starts")" == "0" ]] || {
        echo "python3 started $(<"${base}.${mode}.fast-starts") time(s) for snapshot keys: locale=${loc} mode=${mode}"
        return 1
      }
    done
  done
}

# payload <text> — the next case's payload, written byte for byte.
payload() { printf '%s' "$1" >"${WORK}/payload"; }

# ---------------------------------------------------------------- parity: ordinary payloads

@test "parity: a plain tool call is answered from the snapshot, byte for byte, with no interpreter" {
  payload '{"session_id":"s-1","hook_event_name":"PreToolUse","tool_name":"Bash","cwd":"/w d","agent_id":"a1","tool_input":{"command":"ls -la | wc","description":"List"}}'
  parity yes tool_name session_id agent_id cwd command description missing tool_input hook_event_name
  # the reference run did parse: the comparison above is not empty on both sides
  [[ "$(<"${WORK}/case1.C.ref.starts")" -gt 40 ]] || return 1
  [[ "$(<"${WORK}/case1.C.snap.starts")" == "0" ]]
}

@test "parity: numbers, booleans and null print as the interpreter's str() prints them" {
  payload '{"n":5,"neg":-0,"f":1.5,"exp":1e400,"small":1E-7,"big":123456789012345678901234567890,"t":true,"fa":false,"z":null,"s":"","agent_id":0,"tool_input":{"n":7,"f":2.0,"t":false,"z":null,"s":"","big":-98765432109876543210}}'
  parity yes n neg f exp small big t fa z s agent_id
  payload '{"a":NaN,"b":Infinity,"c":-Infinity,"tool_input":{"a":NaN}}'
  parity yes a b c
}

@test "parity: nested objects and lists print as their repr, at the top level and in tool_input" {
  payload '{"obj":{"a":[1,{"b":null}],"c":"x\ny","d":"q\"u'"'"'o"},"lst":[1,"two",[3,true],{}],"tool_response":{"stdout":"x","ok":true},"tool_input":{"obj":{"k":"v"},"lst":[],"edits":[{"old_string":"a","new_string":"b"}]}}'
  parity yes obj lst tool_input tool_response edits
}

@test "parity: unicode, escapes and control characters inside values" {
  payload '{"u":"héllo ✓ 😀","j":"日本語","pair":"\ud83d\ude00","q":"a\"b\\c/d","tool_input":{"u":"ünï","cr":"a\r\nb","ls":"a\u2028b\u2029c","tab":"a\tb","esc":"\u001b[0m","nb":"a\u00a0b","bom":"\ufeffx"}}'
  parity yes u j pair q cr ls tab esc nb bom
}

@test "parity: a lone surrogate is read from the snapshot in the backslash form every extractor writes" {
  payload '{"sur":"a\ud800b","ok":"x","tool_name":"T\udfff","tool_input":{"sur":"\udc80","low":"\udc00\ud800","ok":"y"}}'
  parity yes ok sur low tool_name
}

@test "parity: an embedded NUL is left to the extractor's own parse" {
  payload '{"z":"a\u0000b","only":"\u0000","ok":"x","tool_input":{"z":"\u0000x\n","only":"\u0000\u0000","ok":"y"}}'
  parity yes ok missing --any z only
  payload '{"agent_id":"\u0000","ok":"x","tool_input":{"ok":"y"}}'
  parity yes --any-predicate ok --any agent_id
}

@test "parity: trailing newlines survive in the raw extractors and are cut in the record extractors" {
  local many
  many="$(printf '\\n%.0s' $(seq 1 70))"
  payload '{"one":"a\n","three":"a\n\n\n","only":"\n\n","crlf":"a\r\n","mid":"a\n\nb","lead":"\na","many":"x'"${many}"'","tool_input":{"one":"b\n","only":"\n","three":"\n\n\nc\n\n\n","many":"'"${many}"'"}}'
  parity yes one three only crlf mid lead --any many
}

# ---------------------------------------------------------------- parity: tool_input shapes

@test "parity: tool_input absent, null, a list, a string, a number or a boolean reads as today" {
  local PARITY_LOCALES=C
  local shape
  for shape in '' ',"tool_input":null' ',"tool_input":[{"command":"x"}]' ',"tool_input":"command"' ',"tool_input":7' \
    ',"tool_input":true' ',"tool_input":{}'; do
    payload '{"tool_name":"X","command":"top"'"${shape}"'}'
    parity yes command tool_input || return 1
  done
}

# ---------------------------------------------------------------- parity: payloads with no snapshot

@test "parity: a root that is not an object gets no snapshot" {
  local PARITY_LOCALES=C
  local root
  for root in '[1,2]' '"tool_name"' '5' 'null' 'true' '[{"tool_name":"Bash","tool_input":{"command":"x"}}]'; do
    payload "${root}"
    parity no tool_name || return 1
  done
}

@test "parity: malformed JSON gets no snapshot" {
  local PARITY_LOCALES=C
  local bad
  for bad in '{' 'not json' '{"a":1}x' '{"a":1}{"b":2}' "{'a':1}" '{"a":1,}' '{"a":01}' '{"a":"unterminated}' \
    '{"a":tru}' '{"a":1} // note' $'{"a":"raw\ttab"}' $'{"a":1}\f' $'\xef\xbb\xbf{"a":1}' '{"a":"\ud83d\ude0"}' '{"a":"\x"}'; do
    payload "${bad}"
    parity no a || return 1
  done
}

@test "parity: empty input gets no snapshot, and the empty object gets one" {
  payload ''
  parity no tool_name command
  payload '{}'
  parity yes tool_name command agent_id
  payload '{ }'
  parity yes tool_name command
}

@test "parity: JSON whitespace around the value and duplicate keys read as the json package reads them" {
  local PARITY_LOCALES=C
  payload $' \t\r\n {"a" : 1 ,\n"tool_input"\t:\r\n{ "k" : "v" } } \r\n\t '
  parity yes a k
  payload '{"a":1,"a":2,"tool_input":{"k":1},"tool_input":{"k":2,"k":3}}'
  parity yes a k
}

@test "parity: bytes that are not valid Unicode text follow the locale's decoding either way" {
  payload $'{"a":"x\xff\xfey","tool_input":{"c":"\xc3","ok":"y"},"ok":"z"}'
  parity any ok --any a c
  # the C locale passes the bytes through, so the payload parses and a snapshot exists there
  [[ "$(<"${WORK}/case1.C.snap.snapshot")" == "yes" ]]
}

@test "parity: an integer past the interpreter's digit limit is unreadable either way" {
  local PARITY_LOCALES=C
  local digits
  digits="$(printf '7%.0s' $(seq 1 4300))"
  payload '{"a":'"${digits}"',"tool_input":{"b":'"${digits}"'}}'
  parity yes a b
  payload '{"a":'"${digits}"'7777,"ok":1}'
  parity any a ok
}

# ---------------------------------------------------------------- parity: key shapes

@test "parity: keys that differ only in case stay apart" {
  local PARITY_LOCALES=C
  payload '{"Key":"upper","key":"lower","KEY":"all","tool_input":{"Cmd":"U","cmd":"l","filePath":"/p","file_path":"/q"}}'
  parity yes Key key KEY kEY keY Cmd cmd CMD filePath filepath file_path FILE_PATH
}

@test "parity: a key the snapshot cannot represent is parsed by the extractor, and its neighbours are not" {
  local PARITY_LOCALES=C
  local k64 k65
  k64="$(printf 'k%.0s' $(seq 1 64))"
  k65="${k64}k"
  payload '{"a b":"sp","a/b":"sl","é":"acc","":"empty","..":"dots","x-y":"dash","a.b":"dot","'"${k64}"'":"v64","'"${k65}"'":"v65","ok":"1","tool_input":{"a.b":"dot","":"e","x y":"z","ok":"2","..":"up","tool_input.ok":"nest"}}'
  parity yes ok "${k64}" --any "a b" "a/b" "é" "" ".." "x-y" "a.b" "${k65}" "tool_input.ok" '*' '[ok]' '-n' 'ok ' $'o\nk' 'ｏｋ' '../payload'
}

# ---------------------------------------------------------------- parity: size and depth limits

@test "parity: a large value is answered from the snapshot up to the size limit and parsed past it" {
  python3 -I -c 'import json, sys; json.dump({"tool_name": "Write", "tool_input": {"file_path": "/x/y.md", "content": "héllo wörld line\n" * 11000}}, sys.stdout, ensure_ascii=False)' >"${WORK}/payload"
  parity yes tool_name file_path content
  python3 -I -c 'import json, sys; json.dump({"tool_name": "Write", "tool_input": {"file_path": "/x/y.md", "content": "line of text\n" * 21000}}, sys.stdout)' >"${WORK}/payload"
  parity no tool_name file_path
}

@test "parity: nesting is answered from the snapshot to 64 levels and parsed past them" {
  local PARITY_LOCALES=C
  python3 -I -c 'import sys; sys.stdout.write("{\"a\":" + "[" * 63 + "1" + "]" * 63 + ",\"ok\":1}")' >"${WORK}/payload"
  parity yes a ok
  python3 -I -c 'import sys; sys.stdout.write("{\"a\":" + "[" * 64 + "1" + "]" * 64 + ",\"ok\":1}")' >"${WORK}/payload"
  parity no a ok
  python3 -I -c 'import sys; sys.stdout.write("{\"tool_input\":" + "{\"k\":" * 64 + "1" + "}" * 64 + ",\"ok\":1}")' >"${WORK}/payload"
  parity no k ok tool_input
}

@test "parity: nesting past the interpreter's own recursion limit is unreadable either way" {
  local PARITY_LOCALES=C
  python3 -I -c 'import sys; sys.stdout.write("{\"a\":" + "[" * 120000 + "]" * 120000 + ",\"ok\":1}")' >"${WORK}/payload"
  parity no a ok
}

# ---------------------------------------------------------------- fallback

# snapshot_of <payload file> <dir> [locale] — writes a snapshot and requires it complete. It is
# written under the runner's PATH (the shim dir first) unless SNAPSHOT_PATH names another.
snapshot_of() {
  env PATH="${SNAPSHOT_PATH:-${WORK}/bin:${PATH}}" LC_ALL="${3:-C}" bash -c '
    source "$1/hook-utils.sh"
    source "$1/lib/hook-dispatch.sh"
    hook_dispatch_write_snapshot "$3" "$(cat -- "$2")"
  ' _ "${HOOKS}" "$1" "$2"
}

# every_call_parsed <payload file> <snapshot dir> <keys...> — with the snapshot exported, the
# extractors must print what they print without it and start as many interpreters.
every_call_parsed() {
  local file="$1" dir="$2"
  shift 2
  CASE=$((CASE + 1))
  run_mode C ref "${file}" "${WORK}/fb${CASE}.ref" "$@" || return 1
  GA_HOOK_FIELD_SNAPSHOT="${dir}" run_mode C given "${file}" "${WORK}/fb${CASE}.given" "$@" || return 1
  diff -r "${WORK}/fb${CASE}.ref" "${WORK}/fb${CASE}.given" || return 1
  [[ "$(<"${WORK}/fb${CASE}.given.snapshot")" == "given" ]] || return 1
  [[ "$(<"${WORK}/fb${CASE}.ref.starts")" -gt 0 ]] || return 1
  [[ "$(<"${WORK}/fb${CASE}.given.starts")" == "$(<"${WORK}/fb${CASE}.ref.starts")" ]] || {
    echo "starts with the snapshot: $(<"${WORK}/fb${CASE}.given.starts"), without: $(<"${WORK}/fb${CASE}.ref.starts")"
    return 1
  }
}

SAFE_PAYLOAD='{"tool_name":"Bash","agent_id":"","tool_input":{"command":"echo safe"}}'

@test "fallback: a snapshot of another payload is not used, however small the difference" {
  local other
  printf '%s' "${SAFE_PAYLOAD}" >"${WORK}/stored"
  snapshot_of "${WORK}/stored" "${WORK}/fields"
  for other in '{"tool_name":"Bash","agent_id":"","tool_input":{"command":"echo unsafe"}}' \
    '{"tool_name":"Bash","agent_id":"","tool_input":{"command":"echo safe"}} ' \
    ' {"tool_name":"Bash","agent_id":"","tool_input":{"command":"echo safe"}}' \
    '{"tool_name":"Bash","agent_id":"","tool_input":{"command":"echo Safe"}}' \
    '{"tool_name":"Bash","agent_id":"","tool_input":{"command":"echo safe"}}x' \
    '{"tool_name":"Bash","agent_id":"","tool_input":{"command":"echo saf"}}' '*' '' '{' '[1,2]' 'null'; do
    printf '%s' "${other}" >"${WORK}/passed"
    every_call_parsed "${WORK}/passed" "${WORK}/fields" command || return 1
  done
}

@test "fallback: payloads that differ only in letter case stay different under nocasematch" {
  printf '%s' "${SAFE_PAYLOAD}" >"${WORK}/stored"
  snapshot_of "${WORK}/stored" "${WORK}/fields"
  printf '%s' '{"tool_name":"BASH","agent_id":"","tool_input":{"command":"ECHO SAFE"}}' >"${WORK}/passed"
  RUNNER_NOCASEMATCH=1 every_call_parsed "${WORK}/passed" "${WORK}/fields" tool_name command
  # and with the right payload, a key in another case is still another key
  RUNNER_NOCASEMATCH=1 run_mode C ref "${WORK}/stored" "${WORK}/nc.ref" tool_name TOOL_NAME Command command
  GA_HOOK_FIELD_SNAPSHOT="${WORK}/fields" RUNNER_NOCASEMATCH=1 run_mode C given "${WORK}/stored" "${WORK}/nc.given" tool_name TOOL_NAME Command command
  diff -r "${WORK}/nc.ref" "${WORK}/nc.given"
}

@test "fallback: a snapshot without its ready marker, its meta, its env or its payload is not used" {
  local part
  printf '%s' "${SAFE_PAYLOAD}" >"${WORK}/stored"
  for part in ready meta env payload; do
    snapshot_of "${WORK}/stored" "${WORK}/fields.${part}"
    [[ -e "${WORK}/fields.${part}/${part}" ]] || return 1
    mv "${WORK}/fields.${part}/${part}" "${WORK}/moved.${part}"
    every_call_parsed "${WORK}/stored" "${WORK}/fields.${part}" tool_name command agent_id || return 1
  done
}

@test "fallback: a damaged meta line or value header is not used" {
  local meta
  printf '%s' "${SAFE_PAYLOAD}" >"${WORK}/stored"
  for meta in '' '2 d 1' '1 x 1' '1 d' '1 d 1 extra' '1 d 2'; do
    snapshot_of "${WORK}/stored" "${WORK}/fields.m${CASE}"
    printf '%s\n tool_name agent_id tool_input \n command \n' "${meta}" >"${WORK}/fields.m${CASE}/meta"
    every_call_parsed "${WORK}/stored" "${WORK}/fields.m${CASE}" command || return 1
  done
  snapshot_of "${WORK}/stored" "${WORK}/fields.v"
  printf '1 0 junk\nBash' >"${WORK}/fields.v/f.tool_name"
  printf '3 0\necho safe' >"${WORK}/fields.v/t.command"
  printf '1 x\n' >"${WORK}/fields.v/f.agent_id"
  mv "${WORK}/fields.v/f.tool_input" "${WORK}/moved.tool_input"
  # tool_name, agent_id and tool_input as top-level fields, command as a tool_input field: 4 parsed
  # reads each through 5 extractors would be the full count; here the reads of absent keys stay fast
  run_mode C ref "${WORK}/stored" "${WORK}/v.ref" tool_name command agent_id tool_input
  GA_HOOK_FIELD_SNAPSHOT="${WORK}/fields.v" run_mode C given "${WORK}/stored" "${WORK}/v.given" tool_name command agent_id tool_input
  diff -r "${WORK}/v.ref" "${WORK}/v.given"
  [[ "$(<"${WORK}/v.given.starts")" -gt 0 ]]
}

@test "fallback: a snapshot directory this user does not own is not used" {
  printf '%s' "${SAFE_PAYLOAD}" >"${WORK}/stored"
  snapshot_of "${WORK}/stored" "${WORK}/fields"
  # root can give the directory away; any other user needs sudo to, and without it there is no
  # way to stand a foreign-owned directory up. sudo is used only where the run asked for it: an
  # ordinary local run never becomes root because a sudo ticket happens to be cached, and never
  # risks a root-owned directory left behind when the ticket runs out before teardown.
  if [[ "$(id -u)" == "0" ]]; then
    chown 65534 "${WORK}/fields"
  elif ! is_sudo_opted_in; then
    skip "needs root, or sudo by opt-in: set GA_TEST_ALLOW_SUDO=1 (a GitHub Actions run opts in by itself)"
  elif sudo -n true 2>/dev/null; then
    sudo -n chown 0 "${WORK}/fields"
    HANDED_OFF="${WORK}/fields"
  else
    skip "sudo is opted in but needs a password here"
  fi
  every_call_parsed "${WORK}/stored" "${WORK}/fields" tool_name command agent_id
}

@test "fallback: a missing directory, a plain file and an empty directory are not used" {
  printf '%s' "${SAFE_PAYLOAD}" >"${WORK}/stored"
  : >"${WORK}/plain-file"
  every_call_parsed "${WORK}/stored" "${WORK}/no-such-dir" tool_name command
  every_call_parsed "${WORK}/stored" "${WORK}/plain-file" tool_name command
  mkdir "${WORK}/empty-dir"
  every_call_parsed "${WORK}/stored" "${WORK}/empty-dir" tool_name command
}

@test "fallback: a key name outside [A-Za-z0-9_] or longer than 64 characters is never looked up" {
  local k65
  k65="$(printf 'k%.0s' $(seq 1 65))"
  printf '%s' '{"tool_name":"Bash","a.b":"1","tool_input":{"command":"x","../payload":"p"}}' >"${WORK}/stored"
  snapshot_of "${WORK}/stored" "${WORK}/fields"
  local -a odd=('a.b' '../payload' 'tool name' 'tool_name ' 'tool-name' 'é' '' "${k65}" '*' '/' '.' '..' 'tool_input.command')
  run_mode C ref "${WORK}/stored" "${WORK}/odd.ref" "${odd[@]}"
  GA_HOOK_FIELD_SNAPSHOT="${WORK}/fields" run_mode C given "${WORK}/stored" "${WORK}/odd.given" "${odd[@]}"
  diff -r "${WORK}/odd.ref" "${WORK}/odd.given"
  # the snapshot is this payload's, so the two predicates are answered from it; every key read parses
  [[ "$(<"${WORK}/odd.given.starts")" -eq $(($(<"${WORK}/odd.ref.starts") - 2)) ]] || {
    echo "starts with the snapshot: $(<"${WORK}/odd.given.starts"), without: $(<"${WORK}/odd.ref.starts")"
    return 1
  }
}

@test "fallback: a snapshot written under another locale or another PATH is not used" {
  printf '%s' "${SAFE_PAYLOAD}" >"${WORK}/stored"
  # the runner's PATH starts with the shim dir; this snapshot is written without it
  SNAPSHOT_PATH="${PATH}" snapshot_of "${WORK}/stored" "${WORK}/fields.path"
  every_call_parsed "${WORK}/stored" "${WORK}/fields.path" tool_name command agent_id
  [[ -n "${UTF8_LOCALE}" ]] || skip "no UTF-8 locale installed"
  snapshot_of "${WORK}/stored" "${WORK}/fields.locale" "${UTF8_LOCALE}"
  every_call_parsed "${WORK}/stored" "${WORK}/fields.locale" tool_name command agent_id
  # the same snapshot under its own locale is the one case that is used
  run_mode "${UTF8_LOCALE}" ref "${WORK}/stored" "${WORK}/loc.ref" tool_name command
  GA_HOOK_FIELD_SNAPSHOT="${WORK}/fields.locale" run_mode "${UTF8_LOCALE}" given "${WORK}/stored" "${WORK}/loc.given" tool_name command
  diff -r "${WORK}/loc.ref" "${WORK}/loc.given"
  [[ "$(<"${WORK}/loc.given.starts")" == "0" ]]
}

@test "fallback: with python3 gone the snapshot still answers, and without one the extractors degrade as before" {
  printf '%s' "${SAFE_PAYLOAD}" >"${WORK}/stored"
  snapshot_of "${WORK}/stored" "${WORK}/fields"
  printf '#!/usr/bin/env bash\nexit 127\n' >"${WORK}/bin/python3"
  run env PATH="${WORK}/bin:${PATH}" LC_ALL=C GA_HOOK_FIELD_SNAPSHOT="${WORK}/fields" bash -c '
    source "$1/hook-utils.sh"
    printf "%s|%s|" "$(hook_get_tool_input "$2" command)" "$(hook_get_field "$2" tool_name)"
    printf "%s|%s\n" "$(hook_get_tool_input "$2" "a.b")" "$(hook_get_tool_input "$2x" command)"
  ' _ "${HOOKS}" "${SAFE_PAYLOAD}"
  [[ "${status}" -eq 0 && "${output}" == "echo safe|Bash||" ]] || {
    echo "got: ${output}"
    return 1
  }
}

# ---------------------------------------------------------------- the dispatcher

# stub <basename> — stdin = the body of a stub hook that sources the real hook-utils.sh.
stub() {
  mkdir -p "${WORK}/stubs"
  {
    printf '#!/usr/bin/env bash\nsource %q\ninput="$(hook_read_input)"\n' "${HOOKS}/hook-utils.sh"
    cat
  } >"${WORK}/stubs/$1"
  chmod +x "${WORK}/stubs/$1"
}

bindings() {
  local row ev base matcher
  {
    printf '  EXPECTED_HOOK_BINDINGS=(\n'
    for row in "$@"; do
      IFS='|' read -r ev base matcher <<<"${row}"
      printf '    "%s\t%s\t%s"\n' "${ev}" "${base}" "${matcher}"
    done
    printf '  )\n'
  } >"${WORK}/bindings.sh"
}

# dispatch_stubs <payload text> [env assignments...] — runs the PreToolUse dispatcher core over the
# stubs, python3 starts recorded.
dispatch_stubs() {
  local text="$1"
  shift
  printf '%s' "${text}" >"${WORK}/call.json"
  : >"${STARTS}"
  run --separate-stderr env -u CLAUDE_PROJECT_DIR PATH="${WORK}/bin:${PATH}" TMPDIR="${WORK}" GA_DATA_ROOT="${WORK}/data" \
    GA_HOOK_DISPATCH_BINDINGS="${WORK}/bindings.sh" "$@" bash -c '
    cd "$3" || exit 1
    source "$1/hook-utils.sh"
    source "$1/lib/hook-dispatch.sh"
    hook_dispatch_main PreToolUse "$2"
  ' _ "${HOOKS}" "${WORK}/stubs" "${WORK}" <"${WORK}/call.json"
}

CALL='{"session_id":"s1","hook_event_name":"PreToolUse","tool_name":"Bash","agent_id":"a7","tool_input":{"command":"ls -la\n","description":"List"}}'

# a hook that reads fields every way hook-utils.sh offers and reports them as one note
field_reader() {
  stub "$1" <<'EOF'
tool="$(hook_get_field "${input}" tool_name)"
cmd="$(hook_get_tool_input "${input}" command)"
{ IFS= read -r -d '' state; IFS= read -r -d '' probed; } < <(hook_probe_tool_input "${input}" command)
{ IFS= read -r -d '' sid; IFS= read -r -d '' aid; } < <(hook_get_fields "${input}" session_id agent_id)
{ IFS= read -r -d '' ev; IFS= read -r -d '' desc; } < <(hook_get_input_fields "${input}" hook_event_name tool_input.description)
kind=main
if hook_is_subagent "${input}"; then kind=subagent; fi
parsed=no
if hook_input_parses "${input}"; then parsed=yes; fi
hook_add_advisory "${tool}/${cmd}/${state}/${probed}/${sid}/${aid}/${ev}/${desc}/${kind}/${parsed}/${GA_HOOK_FIELD_SNAPSHOT:+snapshot}"
hook_flush_advisory PreToolUse
EOF
}

@test "dispatch: one interpreter start serves every field read of every hook the dispatcher starts" {
  local i before
  field_reader a.sh
  field_reader b.sh
  field_reader c.sh
  bindings "PreToolUse|a.sh|Bash" "PreToolUse|b.sh|" "PreToolUse|c.sh|Bash|Write"
  # one by one, as the host starts them under per-hook wiring: seven parses in each hook
  : >"${STARTS}"
  for i in a b c; do
    printf '%s' "${CALL}" | (cd "${WORK}" && env -u CLAUDE_PROJECT_DIR PATH="${WORK}/bin:${PATH}" "${WORK}/stubs/${i}.sh") >"${WORK}/${i}.direct"
  done
  before="$(wc -l <"${STARTS}" | tr -d ' ')"
  [[ "${before}" -eq 21 ]] || {
    echo "per-hook starts: ${before}"
    return 1
  }
  [[ "$(jq -r '.hookSpecificOutput.additionalContext' "${WORK}/a.direct")" == "Bash/ls -la/present/ls -la/s1/a7/PreToolUse/List/subagent/yes/" ]] || return 1
  # through the dispatcher: the one parse, plus the fold of three printing hooks
  dispatch_stubs "${CALL}"
  [[ "${status}" -eq 0 ]] || return 1
  local note="Bash/ls -la/present/ls -la/s1/a7/PreToolUse/List/subagent/yes/snapshot"
  [[ "$(jq -r '.hookSpecificOutput.additionalContext' <<<"${output}")" == "${note}"$'\n'"${note}"$'\n'"${note}" ]] || {
    echo "got: ${output}"
    return 1
  }
  [[ "$(wc -l <"${STARTS}" | tr -d ' ')" -eq 2 ]] || {
    echo "dispatched starts: $(wc -l <"${STARTS}")"
    return 1
  }
  # a lone hook needs no fold: exactly one start for the whole call
  bindings "PreToolUse|a.sh|Bash"
  dispatch_stubs "${CALL}"
  [[ "${status}" -eq 0 && "$(wc -l <"${STARTS}" | tr -d ' ')" -eq 1 ]]
}

@test "dispatch: an inherited snapshot variable is dropped, even one that names a well-formed snapshot of this payload" {
  field_reader a.sh
  bindings "PreToolUse|a.sh|Bash"
  # a snapshot of the same payload whose stored command was replaced
  printf '%s' "${CALL}" >"${WORK}/stored"
  snapshot_of "${WORK}/stored" "${WORK}/planted"
  printf '1 0\necho replaced' >"${WORK}/planted/t.command"
  # a hook started directly would read it: the payload, the owner and the marker all fit
  run bash -c 'printf "%s" "$1" | (cd "$2" && env -u CLAUDE_PROJECT_DIR PATH="$2/bin:${PATH}" LC_ALL=C GA_HOOK_FIELD_SNAPSHOT="$2/planted" "$2/stubs/a.sh")' _ "${CALL}" "${WORK}"
  [[ "$(jq -r '.hookSpecificOutput.additionalContext' <<<"${output}")" == "Bash/echo replaced/present/echo replaced/s1/a7/PreToolUse/List/subagent/yes/snapshot" ]] || {
    echo "direct: ${output}"
    return 1
  }
  dispatch_stubs "${CALL}" GA_HOOK_FIELD_SNAPSHOT="${WORK}/planted" LC_ALL=C
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(jq -r '.hookSpecificOutput.additionalContext' <<<"${output}")" == "Bash/ls -la/present/ls -la/s1/a7/PreToolUse/List/subagent/yes/snapshot" ]] || {
    echo "got: ${output}"
    return 1
  }
  # and when this call writes none (a payload past the size limit), the hooks get no variable at all
  stub a.sh <<'EOF'
hook_add_advisory "snapshot=${GA_HOOK_FIELD_SNAPSHOT:-none} tool=$(hook_get_field "${input}" tool_name)"
hook_flush_advisory PreToolUse
EOF
  local big
  big="$(python3 -I -c 'import json, sys; json.dump({"tool_name": "Bash", "tool_input": {"command": "x" * 300000}}, sys.stdout)')"
  dispatch_stubs "${big}" GA_HOOK_FIELD_SNAPSHOT="${WORK}/planted"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(jq -r '.hookSpecificOutput.additionalContext' <<<"${output}")" == "snapshot=none tool=Bash" ]] || {
    echo "got: ${output}"
    return 1
  }
}

@test "dispatch: the snapshot lives in the dispatcher's own work dir and goes with it" {
  stub a.sh <<'EOF'
printf '%s\n' "${GA_HOOK_FIELD_SNAPSHOT:-none}" >"${GA_DATA_ROOT}/seen"
ls -ld "${GA_HOOK_FIELD_SNAPSHOT}" | cut -c1-10 >>"${GA_DATA_ROOT}/seen"
EOF
  mkdir -p "${WORK}/data"
  bindings "PreToolUse|a.sh|Bash"
  dispatch_stubs "${CALL}"
  [[ "${status}" -eq 0 ]] || return 1
  local seen
  seen="$(head -n 1 "${WORK}/data/seen")"
  [[ "${seen}" == "${WORK}/ga-hook-dispatch."*"/fields" ]] || {
    echo "seen: ${seen}"
    return 1
  }
  [[ "$(sed -n 2p "${WORK}/data/seen")" == "drwx------" ]] || return 1
  [[ ! -e "${seen}" && ! -e "${seen%/fields}" ]]
}

@test "dispatch: a tool_name that is not a plain string still selects hooks as before" {
  stub five.sh <<'EOF'
hook_add_advisory "five ran"
hook_flush_advisory PreToolUse
EOF
  stub all.sh <<'EOF'
hook_add_advisory "all ran"
hook_flush_advisory PreToolUse
EOF
  bindings "PreToolUse|five.sh|5" "PreToolUse|all.sh|"
  dispatch_stubs '{"tool_name":5,"tool_input":{}}'
  [[ "${status}" -eq 0 && "$(jq -r '.hookSpecificOutput.additionalContext' <<<"${output}")" == "five ran"$'\n'"all ran" ]] || {
    echo "number: ${output}"
    return 1
  }
  dispatch_stubs '{"tool_name":false,"tool_input":{}}'
  [[ "${status}" -eq 0 && "$(jq -r '.hookSpecificOutput.additionalContext' <<<"${output}")" == "all ran" ]] || {
    echo "false: ${output}"
    return 1
  }
  dispatch_stubs '{"tool_input":{}}'
  [[ "${status}" -eq 0 && "$(jq -r '.hookSpecificOutput.additionalContext' <<<"${output}")" == "all ran" ]] || {
    echo "absent: ${output}"
    return 1
  }
}

# starts_one_by_one <event> <payload file> / starts_dispatched <event> <payload file> — python3
# starts of every real hook bound to the call, each side in its own sandbox.
real_names() {
  bash -c 'source "$1/lib/hook-dispatch.sh"; hook_dispatch_select "$2" "$3" "$4"' _ "${HOOKS}" "$1" "$(jq -r '.tool_name' "$2")" "${SOT}"
}

in_box() {
  local box="$1"
  shift
  mkdir -p "${box}/home" "${box}/data/logs" "${box}/data/data" "${box}/tmp" "${box}/cwd"
  (cd "${box}/cwd" && env -u CLAUDE_PROJECT_DIR PATH="${WORK}/bin:${PATH}" HOME="${box}/home" GA_DATA_ROOT="${box}/data" TMPDIR="${box}/tmp" \
    PGHOST="${box}/no-pg-socket" "$@")
}

starts_one_by_one() {
  local name
  : >"${STARTS}"
  while IFS= read -r name; do
    in_box "${WORK}/one" "${HOOKS}/${name}" <"$2" >/dev/null 2>&1 || true
  done < <(real_names "$1" "$2")
  wc -l <"${STARTS}" | tr -d ' '
}

starts_dispatched() {
  local dispatcher=dispatch-pretooluse.sh
  [[ "$1" == "PreToolUse" ]] || dispatcher=dispatch-posttooluse.sh
  : >"${STARTS}"
  in_box "${WORK}/all" "${HOOKS}/${dispatcher}" <"$2" >/dev/null 2>&1 || true
  wc -l <"${STARTS}" | tr -d ' '
}

@test "real hooks: one Bash call starts python3 at most half as often through the dispatchers as one by one" {
  local pre post before after
  printf '%s' '{"session_id":"s1","hook_event_name":"PreToolUse","tool_name":"Bash","cwd":"/","tool_input":{"command":"ls -la","description":"List files"}}' >"${WORK}/pre.json"
  printf '%s' '{"session_id":"s1","hook_event_name":"PostToolUse","tool_name":"Bash","cwd":"/","tool_input":{"command":"ls -la","description":"List files"},"tool_response":{"stdout":"a"}}' >"${WORK}/post.json"
  pre="$(starts_one_by_one PreToolUse "${WORK}/pre.json")"
  post="$(starts_one_by_one PostToolUse "${WORK}/post.json")"
  before=$((pre + post))
  pre="$(starts_dispatched PreToolUse "${WORK}/pre.json")"
  post="$(starts_dispatched PostToolUse "${WORK}/post.json")"
  after=$((pre + post))
  echo "python3 starts for one Bash call: one by one ${before}, dispatched ${after}" >&3
  # what is left under the dispatchers is each one's single parse and the hooks' own programs
  # (the secret scan before the call, the output check after it); the bound is loose on purpose so
  # that a hook gaining or losing a program of its own does not fail this file
  [[ "${before}" -ge 12 ]] || return 1
  [[ "${after}" -le 6 ]] || return 1
  [[ $((after * 2)) -le "${before}" ]]
}
