#!/usr/bin/env bats
# shellcheck disable=SC2030,SC2031,SC2154,SC2312  # BATS_* and run results are set by bats, a helper reads the run it follows; a masked status fails its comparison
# validate-secret-scan.sh — envelope-driven smoke (plan clauded-docs/284 T5).
#
# PreToolUse(Write|Edit|Bash) security gate, one surface with two channels:
#   Write|Edit → scan tool_input.content + tool_input.new_string for secret
#     patterns → SEC-00x emit_error + exit 2 BLOCK.
#   Bash → dual-condition gate (secrets-file write target AND credential value
#     on the command) → SEC-016 + exit 2 BLOCK; either alone → pass.
# Benign envelopes → exit 0 pass.
#
# Run via: bats hooks/test/validate-secret-scan.bats
# Requires: bats (brew install bats-core), bash 3.2+, python3 (fail-closed
# precondition — the hook itself exits 2 without python3).
#
# Hermetic strategy: the hook reads stdin, plus for an Edit the file it names
# (to scan the lines the edit leaves on disk) — it writes no file; content/
# command strings are pattern-scanned in place. Credential fixtures are
# SYNTHETIC and RUNTIME-ASSEMBLED from split fragments so no secret-shaped
# literal ever sits in this file (it would trip the very gate under test on
# the test file's own write). The generic-assignment fixture is assembled in
# TWO statements — its pattern tolerates quote chars between name and "=", so
# an adjacent-string split alone would not defuse it.

HOOK_SH="${BATS_TEST_DIRNAME}/../validate-secret-scan.sh"
SCANNER="${BATS_TEST_DIRNAME}/../../scripts/lib/secret-scan.sh"
# the scanner's exit contract: clean · match (stdout "<code>\t<name>", or "<line index>\t<code>" rows under the
# list-all flag); every other status is a refusal
SCAN_CLEAN=0
SCAN_MATCH=3
SCAN_LIST_FLAG="--list-all"
# the line-hash vectors the monitor's getLineHash is pinned by → the hook must hash every one the same way
VECTORS="${BATS_TEST_DIRNAME}/fixtures/scan-approval-vectors.json"
APPROVAL_LIB="${BATS_TEST_DIRNAME}/../lib/scan-approval.sh"
# shellcheck source-path=SCRIPTDIR source=lib/queue-monitor-stub.bash
source "${BATS_TEST_DIRNAME}/lib/queue-monitor-stub.bash"
SESSION_ID="5b2e8c41-9d3a-4f6e-8a1b-2c7d9e0f4a63"
REQUEST_ID="0c9d8e7f-6a5b-4c3d-9e2f-1a0b9c8d7e6f"
CONSUME_ROUTE=/api/queue/scan-approvals/consume
REGISTER_ROUTE=/api/queue/scan-approvals

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  # Runtime-assembled synthetic fixtures (see header): AKIA + 16 [0-9A-Z] /
  # ghp_ + 36 alnum / a generic name=value credential assignment.
  AWS_FIXTURE="AKIA""ABCDEFGHIJKLMNOP"
  GHP_FIXTURE="ghp_""aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  CRED_FIXTURE="password"
  CRED_FIXTURE="${CRED_FIXTURE}=supersecret123"
  set_pattern_rows
}

teardown() {
  stop_stub
}

# One row per pattern and per top-level alternative of one, each a text no other matches: row name · expected code · expected pattern name · synthetic text.
set_pattern_rows() {
  local upper="PASS""WORD"
  upper="${upper}: hunter2hunter2"
  ROW_NAMES=() ROW_CODES=() ROW_LABELS=() ROW_TEXTS=()
  add_row "AWS access key" SEC-001 "AWS Access Key" "const k = ${AWS_FIXTURE}"
  add_row "GitHub token" SEC-002 "GitHub Token" "const t = ${GHP_FIXTURE}"
  add_row "GitHub fine-grained token" SEC-002 "GitHub Token" "const t = github_""pat_0123456789abcdefghijkl"
  add_row "GitLab token" SEC-002 "GitHub Token" "const t = glp""at-0123456789abcdefghij"
  add_row "sk- API key" SEC-003 "API Key (sk-)" "key sk-""abcdefghijklmnopqrstu"
  add_row "sk- API key with a vendor part" SEC-003 "API Key (sk-)" "key sk-""ant-0123456789-abcdefghi"
  add_row "live payment key" SEC-003 "API Key (sk-)" "key rk_""live_0123456789abcdefghij"
  add_row "JWT" SEC-004 "JWT Token" "Bearer eyJhbGciOiJIUzI1NiJ9"".""eyJzdWIiOiIxIn0"
  add_row "postgres URL with user" SEC-005 "DB connection string" "url postgres:""//app:pw@db.internal/app"
  add_row "mongodb+srv URL with user" SEC-006 "MongoDB connection string" "url mongodb+srv:""//app:pw@cluster.example"
  add_row "Google API key" SEC-007 "Google API Key" "k AIza""SyA0123456789abcdefghijklmnopqrstuv"
  add_row "Slack token" SEC-008 "Slack Token" "t xox""b-1234-abcd"
  add_row "lower-case credential assignment" SEC-013 "Generic credential assignment" "${CRED_FIXTURE}"
  add_row "upper-case credential assignment" SEC-013 "Generic credential assignment" "${upper}"
  add_row "PEM private key header" SEC-014 "PEM private key" "-----BEGIN RSA PRIVATE"" KEY-----"
  add_row "mixed-case PEM private key header" SEC-014 "PEM private key" "-----Begin Rsa Private"" Key-----"
  add_row "service-account private key field" SEC-015 "Service-account private key" '{"private_key": "-----''BEGIN'
  add_row "service-account type marker" SEC-015 "Service-account JSON marker" '{"type": "service''_account"}'
}

add_row() {
  ROW_NAMES+=("${1}") ROW_CODES+=("${2}") ROW_LABELS+=("${3}") ROW_TEXTS+=("${4}")
}

# Run the hook with an envelope on stdin. Args: $1=input JSON.
run_hook() {
  run bash "${HOOK_SH}" <<<"${1}"
}

# A Write envelope carrying $1 as content, JSON-escaped.
get_write_envelope() {
  jq -cn --arg c "${1}" '{tool_name:"Write",tool_input:{file_path:"/tmp/x.ts",content:$c}}'
}

@test "Write channel: every pattern class blocks with its own code (exit 2)" {
  local i
  for i in "${!ROW_NAMES[@]}"; do
    run_hook "$(get_write_envelope "${ROW_TEXTS[${i}]}")"
    [[ "${status}" -eq 2 && "${output}" == *"\"${ROW_CODES[${i}]}\""* ]] \
      || { echo "${ROW_NAMES[${i}]}: ${output}"; return 1; }
  done
}

@test "Edit channel: GitHub-token-shaped new_string → SEC-002 block (exit 2)" {
  run_hook "{\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"/tmp/x.ts\",\"new_string\":\"const t = ${GHP_FIXTURE}\"}}"
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${output}" == *"SEC-002"* ]] || return 1
}

@test "Bash channel: credential value redirected into .env → SEC-016 block (exit 2)" {
  run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo ${CRED_FIXTURE} > .env\"}}"
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${output}" == *"SEC-016"* ]] || return 1
}

# A Bash envelope carrying $1 as the command, JSON-escaped.
get_bash_envelope() {
  jq -cn --arg c "${1}" '{tool_name:"Bash",tool_input:{command:$c}}'
}

@test "Bash channel: a credential value is refused behind every redirect into .env, glued, spaced or on the next line" {
  local operator gap command
  local commands=(
    "cat <<EOF >| .env"$'\n'"${CRED_FIXTURE}"$'\n'"EOF"
    "cat <<EOF > \\"$'\n'".env"$'\n'"${CRED_FIXTURE}"$'\n'"EOF"
    "# a comment that ends in a backslash\\"$'\n'"tee .env <<<${CRED_FIXTURE}"
  )
  for operator in '>' '>|' '1>|' '>&' '1>&' '&>>' '>!'; do
    for gap in '' ' ' $'\t ' $' \\\n'; do
      commands+=("echo ${CRED_FIXTURE} ${operator}${gap}.env")
    done
  done
  for command in "${commands[@]}"; do
    run_hook "$(get_bash_envelope "${command}")"
    [[ "${status}" -eq 2 && "${output}" == *'"SEC-016"'* ]] \
      || { echo "${command}: status ${status}, output: ${output}"; return 1; }
  done
}

@test "Bash channel: a command continued over two lines is judged as typed when awk fails" {
  local bin="${BATS_TEST_TMPDIR}/bin"
  mkdir -p "${bin}"
  printf '#!/bin/sh\nexit 2\n' >"${bin}/awk"
  chmod +x "${bin}/awk"
  PATH="${bin}:${PATH}" run_hook "$(get_bash_envelope "echo ${CRED_FIXTURE} > .env && \\"$'\n'"  ls")"
  [[ "${status}" -eq 2 && "${output}" == *'"SEC-016"'* ]] || { echo "status ${status}, output: ${output}"; return 1; }
}

@test "Bash benign: a credential value and streams sent into each other beside a read of .env → pass" {
  run_hook "$(get_bash_envelope "echo ${CRED_FIXTURE} >&2; cat .env 2>&1 | wc -l; ls .env 2>&-")"
  [[ "${status}" -eq 0 && -z "${output}" ]] || { echo "status ${status}, output: ${output}"; return 1; }
}

@test "Bash benign: dual-condition gate — write target without credential value → pass" {
  run_hook '{"tool_name":"Bash","tool_input":{"command":"echo PLACEHOLDER= > .env"}}'
  [[ "${status}" -eq 0 ]] || return 1
}

@test "Bash benign: credential value without a secrets-file target → pass" {
  # Dual-condition gate, other half: the value alone (no .env-class write
  # target — a log file) must NOT block.
  run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo ${CRED_FIXTURE} > out.log\"}}"
  [[ "${status}" -eq 0 ]] || return 1
}

@test "Write benign: ordinary source content → pass (exit 0, silent)" {
  run_hook '{"tool_name":"Write","tool_input":{"file_path":"/tmp/x.ts","content":"export const answer = 42"}}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${output}" ]] || return 1
}

# ~160 KiB of JSON-escaped lines → a multi-write writer, which races a reader that stops at a line-1
# match at any size; a writer left with a write dies of SIGPIPE, which pipefail reports as "no match".
pipe_overflow_padding() {
  seq -f 'padding line %05g of ordinary source text' 1 4000 | awk '{ printf "%s\\n", $0 }'
}

@test "Write channel: a secret on line 1 of content larger than the pipe buffer still blocks, exit 2" {
  local padding
  padding="$(pipe_overflow_padding)"
  run_hook "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"/tmp/x.ts\",\"content\":\"const k = ${AWS_FIXTURE}\\n${padding}\"}}"
  [[ "${status}" -eq 2 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"SEC-001"* ]] || { echo "${output}"; return 1; }
}

# File-size limit 0 → a here-string's temp file, in the hook or the scanner, kills it with SIGXFSZ (no verdict at all).
@test "Write channel hands the scanner its text through no file: a secret still blocks with no file-size allowance" {
  local padding
  padding="$(pipe_overflow_padding)"
  run bash -c 'ulimit -f 0 && exec bash "$1"' _ "${HOOK_SH}" \
    <<<"{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"/tmp/x.ts\",\"content\":\"${padding}const k = ${AWS_FIXTURE}\"}}"
  [[ "${status}" -eq 2 && "${output}" == *"\"SEC-001\""* ]] || { echo "status ${status}: ${output}"; return 1; }
}

@test "Bash channel: a .env credential write on line 1 of a command larger than the pipe buffer still blocks, exit 2" {
  local padding
  padding="$(pipe_overflow_padding)"
  run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo ${CRED_FIXTURE} > .env\\n${padding}\"}}"
  [[ "${status}" -eq 2 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"SEC-016"* ]] || { echo "${output}"; return 1; }
}

# JSON on stdin → every "@@" inside a string value becomes a lone surrogate, the JSON escape \ud800.
get_surrogate_json() {
  python3 -I -c 'import json, sys
def get_value(v):
    if isinstance(v, str):
        return v.replace("@@", "\ud800")
    return {key: get_value(item) for key, item in v.items()} if isinstance(v, dict) else v
print(json.dumps(get_value(json.load(sys.stdin))))'
}

@test "a lone surrogate beside a secret never makes the payload read as empty: every channel still refuses the secret" {
  local names=() envelopes=() codes=() i
  names=("Write content" "Edit new_string" "Bash command")
  envelopes=(
    "$(jq -cn --arg c "@@"$'\n'"const k = ${AWS_FIXTURE}" '{tool_name:"Write",tool_input:{file_path:"/tmp/x.ts",content:$c}}')"
    "$(jq -cn --arg c "@@"$'\n'"const k = ${AWS_FIXTURE}" '{tool_name:"Edit",tool_input:{file_path:"/tmp/x.ts",old_string:"a",new_string:$c}}')"
    "$(jq -cn --arg c "echo ${CRED_FIXTURE} > .env # @@" '{tool_name:"Bash",tool_input:{command:$c}}')"
  )
  codes=(SEC-001 SEC-001 SEC-016)
  for i in "${!names[@]}"; do
    run_hook "$(get_surrogate_json <<<"${envelopes[${i}]}")"
    [[ "${status}" -eq 2 && "${output}" == *"\"${codes[${i}]}\""* ]] \
      || { echo "${names[${i}]}: status ${status}: ${output}"; return 1; }
  done
}

@test "a payload the hook cannot read is refused with one SEC-017 line, never scanned as empty" {
  local names=() envelopes=() i
  names=("JSON cut short" "a root that is not an object" "a Write content that is not text"
    "an Edit new_string that is not text" "a Bash command that is not text")
  envelopes=('{"tool_name":"Write","tool_input":{"file_path":"/tmp/x.ts","content":' '["Write"]'
    '{"tool_name":"Write","tool_input":{"file_path":"/tmp/x.ts","content":42}}'
    '{"tool_name":"Edit","tool_input":{"file_path":"/tmp/x.ts","old_string":"a","new_string":["b"]}}'
    '{"tool_name":"Bash","tool_input":{"command":{"argv":["ls"]}}}')
  for i in "${!names[@]}"; do
    run_hook "${envelopes[${i}]}"
    [[ "${status}" -eq 2 && "${#lines[@]}" -eq 1 && "$(jq -r .error_code <<<"${lines[0]}")" == SEC-017 ]] \
      || { echo "${names[${i}]}: status ${status}: ${output}"; return 1; }
  done
}

# Every clean verdict rests on the one search over all patterns, under the grep and the locale the caller has → each
# alternative is found alone in both. The monitor scans in the C locale, the hook in the user's.
@test "scanner stdin entry: every pattern alternative alone replies its code and name, never the text, in the C and a UTF-8 locale" {
  local i locale utf8_locale
  utf8_locale="$(locale -a | awk 'tolower($0) ~ /^(c|en_us)\.utf-?8$/ && !found { found = $0 } END { print found }')"
  [[ -n "${utf8_locale}" ]] || { echo "no UTF-8 locale on this machine"; return 1; }
  for locale in C "${utf8_locale}"; do
    for i in "${!ROW_NAMES[@]}"; do
      LC_ALL="${locale}" run "${SCANNER}" <<<"${ROW_TEXTS[${i}]}"
      [[ "${status}" -eq "${SCAN_MATCH}" && "${output}" == "${ROW_CODES[${i}]}"$'\t'"${ROW_LABELS[${i}]}" ]] \
        || { echo "${locale} · ${ROW_NAMES[${i}]}: status ${status}: ${output}"; return 1; }
    done
  done
}

# Each row's text on its own line after a filler line holding every line break but LF (VT, FF, NEL, U+2028, CRLF), then one line carrying two classes and an invalid
# UTF-8 byte (GNU grep's binary-file notice would replace its rows). Sets LIST_TEXT and LIST_EXPECTED, the sorted
# "<line index>\t<code>" rows the list-all entry owes.
set_list_fixture() {
  local i line=0
  LIST_TEXT="" LIST_EXPECTED=""
  for i in "${!ROW_NAMES[@]}"; do
    LIST_TEXT+="export const filler = ${i}"$'\v\f\xc2\x85\xe2\x80\xa8\r\n'"${ROW_TEXTS[${i}]}"$'\n'
    line=$((line + 2))
    LIST_EXPECTED+="${line}"$'\t'"${ROW_CODES[${i}]}"$'\n'
  done
  LIST_TEXT+="const k = ${AWS_FIXTURE} ${CRED_FIXTURE} "$'\xff'
  line=$((line + 1))
  LIST_EXPECTED+="${line}"$'\tSEC-001\n'"${line}"$'\tSEC-013'
  LIST_EXPECTED="$(sort <<<"${LIST_EXPECTED}")"
}

@test "scanner list-all entry: every matching line is listed with its LF-counted index and each code, never the text" {
  set_list_fixture
  run "${SCANNER}" "${SCAN_LIST_FLAG}" <<<"${LIST_TEXT}"
  [[ "${status}" -eq "${SCAN_MATCH}" ]] || { echo "status ${status}: ${output}"; return 1; }
  [[ "$(sort <<<"${output}")" == "${LIST_EXPECTED}" ]] || { echo "${output}"; return 1; }
}

# File-size limit 0 → any write of the text to a file (a here-string's temp file) kills the scanner with SIGXFSZ;
# text past the 64 KiB pipe buffer → newer bash also takes the temp-file path for a here-string.
@test "scanner puts the scanned text in no file: each entry replies the same with no file-size allowance" {
  local text flags=("" "${SCAN_LIST_FLAG}") replies=() i
  text="$(seq -f 'padding line %05g of ordinary source text' 1 4000)"$'\n'"const k = ${AWS_FIXTURE}"
  replies=("SEC-001"$'\t'"AWS Access Key" "4001"$'\tSEC-001')
  for i in "${!flags[@]}"; do
    run bash -c 'ulimit -f 0 && exec "$@"' _ "${SCANNER}" ${flags[${i}]:+"${flags[${i}]}"} <<<"${text}"
    [[ "${status}" -eq "${SCAN_MATCH}" && "${output}" == "${replies[${i}]}" ]] \
      || { echo "${flags[${i}]:-no flag}: status ${status}: ${output}"; return 1; }
  done
}

# Every name the hook or the scanner holds the scanned text in, exported by the caller: a bash local inherits the flag.
EXPORTED_TEXT_NAMES=(INPUT=x CMD=x CONTENT=x MARKED=x input=x blob=x marked=x cmd=x bodies=x text=x marked_text=x)

# PATH dir whose commands append their name and environment to a file, then run. Args: $1=that file · $2…=commands.
make_env_recorders() {
  local bin="${BATS_TEST_TMPDIR}/env-bin" log="${1}" tool
  shift
  mkdir -p "${bin}"
  for tool in "$@"; do
    printf '#!/bin/sh\n{ echo "child: %s"; /usr/bin/env; } >>"%s"\nexec "%s" "$@"\n' \
      "${tool}" "${log}" "$(command -v "${tool}")" >"${bin}/${tool}"
    chmod +x "${bin}/${tool}"
  done
  printf '%s\n' "${bin}"
}

# The children in record $1 whose environment holds the text $2, one name per line.
get_leaking_children() {
  awk -v text="${2}" '/^child: / { child = $2 } index($0, text) { print child }' "${1}" | sort -u
}

@test "scanner hands no child the text in its environment, whatever names its caller exported" {
  local log="${BATS_TEST_TMPDIR}/env.log" bin names flags texts leaks i
  names=("no flag" "list-all" "kept-marked")
  flags=("" "${SCAN_LIST_FLAG}" "--kept-marked")
  texts=("${CRED_FIXTURE}" "${CRED_FIXTURE}" $'\x1f'"kept "$'\x1f'"${CRED_FIXTURE}")
  bin="$(make_env_recorders "${log}" cat tr grep awk python3)"
  for i in "${!names[@]}"; do
    : >"${log}"
    PATH="${bin}:${PATH}" run env "${EXPORTED_TEXT_NAMES[@]}" bash "${SCANNER}" ${flags[${i}]:+"${flags[${i}]}"} <<<"${texts[${i}]}"
    leaks="$(get_leaking_children "${log}" "${CRED_FIXTURE}")"
    [[ "${status}" -eq "${SCAN_MATCH}" && -z "${leaks}" ]] && grep -q '^child: grep$' "${log}" \
      || { echo "${names[${i}]}: status ${status}: ${output}; text in the environment of: ${leaks}"; return 1; }
  done
}

@test "scanner no-argument entry replies only the first pattern in table order, wherever it sits in the text" {
  local text="" i
  for ((i = ${#ROW_TEXTS[@]} - 1; i >= 0; i--)); do text+="${ROW_TEXTS[${i}]}"$'\n'; done
  run "${SCANNER}" <<<"${text}"
  [[ "${status}" -eq "${SCAN_MATCH}" && "${output}" == "${ROW_CODES[0]}"$'\t'"${ROW_LABELS[0]}" ]] \
    || { echo "status ${status}: ${output}"; return 1; }
}

# Protects the pattern table as a reviewed security contract: a change to it is a decision, never a side effect.
@test "scanner pattern table is byte-identical to the reviewed table" {
  local digest
  digest="$(awk '/^readonly -a PATTERNS=\(/ { on = 1 } on { print } on && /^readonly -a NAMES=\(/ { names = 1 }
    names && /^\)$/ { exit }' "${SCANNER}" | shasum -a 256)"
  [[ "${digest%% *}" == "c9bfb9e508e5bd24abda861d8de67bf32106282c72970b4d918ee8e4a1499ae9" ]] \
    || { echo "${digest}"; return 1; }
}

@test "scanner stdin entry: text matching no pattern is clean, with no reply" {
  local short="password" names=() texts=() flag i
  short="${short}=short12"
  names=("ordinary source" "assignment value under eight characters" "no input")
  texts=("export const answer = 42" "${short}" "")
  for flag in "" "${SCAN_LIST_FLAG}"; do
    for i in "${!names[@]}"; do
      run "${SCANNER}" ${flag:+"${flag}"} <<<"${texts[${i}]}"
      [[ "${status}" -eq "${SCAN_CLEAN}" && -z "${output}" ]] \
        || { echo "${flag:-no flag} · ${names[${i}]}: status ${status}: ${output}"; return 1; }
    done
  done
}

# A search per pattern on every clean text costs enough process starts for a loaded machine to end the scan at its caller's limit.
@test "scanner starts one search process for a clean text, whichever flags it is given" {
  local log="${BATS_TEST_TMPDIR}/env.log" bin flags children
  bin="$(make_env_recorders "${log}" grep awk python3)"
  for flags in "" "${SCAN_LIST_FLAG}" "--kept-marked" "${SCAN_LIST_FLAG} --kept-marked"; do
    : >"${log}"
    # shellcheck disable=SC2086  # each row is zero or more flags
    PATH="${bin}:${PATH}" run "${SCANNER}" ${flags} <<<$'export const answer = 42\nexport const other = 43'
    children="$(sed -n 's/^child: //p' "${log}")"
    [[ "${status}" -eq "${SCAN_CLEAN}" && "${children}" == grep ]] \
      || { echo "${flags:-no flag}: status ${status}: ${output}; children: ${children}"; return 1; }
  done
}

@test "scanner refuses every argument but the list-all flag alone, so text is taken from stdin only" {
  local names=() rows=() args=() i
  names=("the text as an argument" "the list-all flag beside the text" "an unknown flag")
  rows=("${AWS_FIXTURE}" "${SCAN_LIST_FLAG}|${AWS_FIXTURE}" "--list")
  for i in "${!names[@]}"; do
    IFS='|' read -r -a args <<<"${rows[${i}]}"
    run "${SCANNER}" "${args[@]}" </dev/null
    [[ "${status}" -ne "${SCAN_CLEAN}" && "${status}" -ne "${SCAN_MATCH}" && "${output}" != *"${AWS_FIXTURE}"* ]] \
      || { echo "${names[${i}]}: status ${status}: ${output}"; return 1; }
  done
}

@test "scanner whose matcher cannot run refuses instead of replying clean" {
  local bin="${BATS_TEST_TMPDIR}/bin" flag
  mkdir -p "${bin}"
  ln -s "$(command -v cat)" "${bin}/cat"
  for flag in "" "${SCAN_LIST_FLAG}"; do
    PATH="${bin}" run /bin/bash "${SCANNER}" ${flag:+"${flag}"} <<<"export const answer = 42"
    [[ "${status}" -ne "${SCAN_CLEAN}" && "${status}" -ne "${SCAN_MATCH}" ]] \
      || { echo "${flag:-no flag}: status ${status}: ${output}"; return 1; }
  done
}

# A row stage exiting 1 on a line grep matched → pipefail alone would read it as grep's "no match".
@test "scanner list-all entry refuses instead of replying clean when a stage after the matcher fails" {
  local bin="${BATS_TEST_TMPDIR}/bin"
  mkdir -p "${bin}"
  ln -s "$(command -v cat)" "${bin}/cat"
  ln -s "$(command -v grep)" "${bin}/grep"
  printf '#!/bin/sh\nexit 1\n' >"${bin}/awk"
  chmod +x "${bin}/awk"
  PATH="${bin}" run /bin/bash "${SCANNER}" "${SCAN_LIST_FLAG}" <<<"const k = ${AWS_FIXTURE}"
  [[ "${status}" -ne "${SCAN_CLEAN}" && "${status}" -ne "${SCAN_MATCH}" ]] || { echo "status ${status}: ${output}"; return 1; }
}

# A hook copy and its approval libraries beside a scanner stand-in. Args: $1=layout root · $2=stand-in body, or "" for no scanner file.
make_hook_layout() {
  local root="${1}" lib
  mkdir -p "${root}/hooks/lib" "${root}/scripts/lib"
  cp "${HOOK_SH}" "${BATS_TEST_DIRNAME}/../hook-utils.sh" "${root}/hooks/"
  for lib in pipe-drain bounded-wait scan-approval monitor-port-pin; do
    cp "${BATS_TEST_DIRNAME}/../lib/${lib}.sh" "${root}/hooks/lib/"
  done
  for lib in queue-session atrium-config path-guard; do
    cp "${BATS_TEST_DIRNAME}/../../scripts/lib/${lib}.sh" "${root}/scripts/lib/"
  done
  if [[ -n "${2}" ]]; then printf '%s\n' "${2}" >"${root}/scripts/lib/secret-scan.sh"; fi
  printf '%s\n' "${root}/hooks/validate-secret-scan.sh"
}

@test "hook blocks on every scanner outcome but clean" {
  local names=() bodies=() codes=() i hook envelope
  names=("scanner missing" "scanner exits 1" "scanner killed" "match code with no reply" "scanner clean")
  # The clean stand-in reads its text to EOF as the scanner does; one that exits unread can end before the
  # hook's feed has written, and the feed's SIGPIPE then makes the pipeline, and the row, fail.
  bodies=("" "exit 1" 'kill -TERM $$' "exit ${SCAN_MATCH}" "cat >/dev/null; exit ${SCAN_CLEAN}")
  codes=(SEC-017 SEC-017 SEC-017 SEC-017 "")
  envelope="$(get_write_envelope "export const answer = 42")"
  for i in "${!names[@]}"; do
    hook="$(make_hook_layout "${BATS_TEST_TMPDIR}/install-${i}" "${bodies[${i}]}")"
    run bash "${hook}" <<<"${envelope}"
    if [[ -z "${codes[${i}]}" ]]; then
      [[ "${status}" -eq 0 && -z "${output}" ]] || { echo "${names[${i}]}: ${output}"; return 1; }
    else
      [[ "${status}" -eq 2 && "${output}" == *"\"${codes[${i}]}\""* ]] \
        || { echo "${names[${i}]}: status ${status}: ${output}"; return 1; }
    fi
  done
}

# Bytes on stdin → one hash per LF-separated line, in order, through the hook's own SCAN_APPROVAL_HASH_PY.
# Bytes, not a shell variable: a variable cannot hold a NUL, so the line hashed would differ from the line written.
get_line_hashes() {
  # shellcheck source-path=SCRIPTDIR source=../lib/scan-approval.sh
  source "${APPROVAL_LIB}"
  python3 -I -c "${SCAN_APPROVAL_HASH_PY}"$'\n''import sys
for line in get_lines(sys.stdin.buffer.read()):
    print(get_line_hash(line))'
}

@test "line hash: every shared vector hashes to the monitor's pinned sha256 digest, as one line" {
  local count i name expected actual
  count="$(jq '.lines | length' "${VECTORS}")"
  [[ "${count}" -gt 0 ]] || {
    echo "no vectors in ${VECTORS}"
    return 1
  }
  for ((i = 0; i < count; i++)); do
    name="$(jq -r --argjson i "${i}" '.lines[$i].name' "${VECTORS}")"
    expected="$(jq -r --argjson i "${i}" '.lines[$i].sha256' "${VECTORS}")"
    # shellcheck disable=SC2312  # a failed jq feeds no text → the comparison below fails
    actual="$(jq -j --argjson i "${i}" '.lines[$i].text' "${VECTORS}" | get_line_hashes)"
    [[ "${actual}" == "${expected}" ]] || {
      echo "${name}: got ${actual}"
      return 1
    }
  done
}

@test "line hash: a text of many lines yields one hash per LF-separated line, in order" {
  local expected actual
  expected="$(jq -r '.lines[].sha256' "${VECTORS}")"
  # shellcheck disable=SC2312  # a failed jq feeds no text → the comparison below fails
  actual="$(jq -j '[.lines[].text] | join("\n")' "${VECTORS}" | get_line_hashes)"
  [[ "${actual}" == "${expected}" ]] || {
    printf 'expected:\n%s\nactual:\n%s\n' "${expected}" "${actual}"
    return 1
  }
}

# A stand-in monitor of the test's own and every root under the test's tmp → never the live monitor, its port or log.
# Sets TARGET, the write's path, whose parent's real path the hook resolves.
use_monitor_stub() {
  export HOME="${BATS_TEST_TMPDIR}/home" GA_ROOT="${BATS_TEST_TMPDIR}/ga-root"
  export GA_DATA_ROOT="${HOME}/.glass-atrium"
  mkdir -p "${BATS_TEST_TMPDIR}/project" "${HOME}"
  TARGET="$(cd -P -- "${BATS_TEST_TMPDIR}/project" && pwd -P)/app.ts"
  start_stub
  pin_stub_port
}

# The approval lookup dials only the install-time pin (or the default port), never ATRIUM_MONITOR_PORT → pin the stub's.
pin_stub_port() {
  mkdir -p "${GA_DATA_ROOT}/data"
  (umask 077 && printf '%s\n' "${ATRIUM_MONITOR_PORT}" >"${GA_DATA_ROOT}/data/monitor-port.pin")
}

# A main-session Write envelope carrying $1 as content to TARGET.
get_session_envelope() {
  jq -cn --arg c "${1}" --arg p "${TARGET}" --arg s "${SESSION_ID}" \
    '{session_id:$s,tool_name:"Write",tool_input:{file_path:$p,content:$c}}'
}

# The rule's own refusal for SEC-013, the hook's first stderr line.
get_cred_refusal() {
  jq -cnS '{hook:"validate-secret-scan",error_code:"SEC-013",severity:"block",
    message:"Secret pattern detected: Generic credential assignment",
    suggestion:"Replace the hardcoded secret with an environment-variable reference (core-security.md -> Secret Management)",
    context:{pattern:"SEC-013"}}'
}

# The body the stub received on route $1 (the n-th such request with $2, default the first), sorted keys.
get_request_body() {
  jq -cs --arg r "${1}" --argjson n "${2:-1}" '[.[] | select(.path == $r)][$n - 1].body // empty' \
    "${BATS_TEST_TMPDIR}/requests.log" | jq -r 'select(. != null)' | jq -cS .
}

# The canonical line hash of $1 (the vectors pin it).
get_hash() {
  printf '%s' "${1}" | get_line_hashes
}

# The log lasts at 0644 and an unsalted line hash of a short secret can be guessed back → the log holds no hash.
@test "an approved SEC-013 write passes once: consume carries the tuple and the line hashes, the log the stamp, rule, request id and approved-line count" {
  local upper="PASS""WORD" first second expected log
  upper="${upper}: hunter2hunter2"
  use_monitor_stub
  set_reply 200 "{\"decision\":\"pass\",\"requestId\":\"${REQUEST_ID}\"}"
  first="$(get_hash "${CRED_FIXTURE}")"
  second="$(get_hash "${upper}")"
  run_hook "$(get_session_envelope "${CRED_FIXTURE}"$'\n'"const a = 1"$'\n'"${upper}")"
  [[ "${status}" -eq 0 && -z "${output}" ]] || { echo "status ${status}: ${output}"; return 1; }
  expected="$(jq -cnS --arg s "${SESSION_ID}" --arg p "${TARGET}" --arg a "${first}" --arg b "${second}" \
    '{sessionId:$s,path:$p,rule:"SEC-013",hashes:[$a,$b]}')"
  [[ "$(get_request_body "${CONSUME_ROUTE}")" == "${expected}" && "$(request_count)" -eq 1 ]] \
    || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
  log="$(cat "${GA_DATA_ROOT}/logs/validate-secret-scan.log")"
  [[ "${log}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\ SEC-013\ approved\ write\ passed\ request=${REQUEST_ID}\ lines=2$ ]] \
    || { echo "log: ${log}"; return 1; }
  [[ ! "${log}" =~ [0-9a-f]{64} && "${log}" != *"${CRED_FIXTURE}"* ]] || { echo "log: ${log}"; return 1; }
}

@test "an unapproved SEC-013 write gets the rule's own refusal, naming the registered request id and the one route, never the line" {
  local hash expected
  use_monitor_stub
  set_nth_reply 1 409 '{"error":"scan_approval_refused","decision":"refuse"}'
  set_nth_reply 2 200 "{\"requestId\":\"${REQUEST_ID}\"}"
  hash="$(get_hash "${CRED_FIXTURE}")"
  run_hook "$(get_session_envelope "${CRED_FIXTURE}")"
  [[ "${status}" -eq 2 && "${#lines[@]}" -eq 2 ]] || { echo "status ${status}: ${output}"; return 1; }
  [[ "$(jq -cS . <<<"${lines[0]}")" == "$(get_cred_refusal)" ]] || { echo "${lines[0]}"; return 1; }
  [[ "${lines[1]}" == *"${REQUEST_ID}"* && "${lines[1]}" == *"secret-approval"* && "${output}" != *"${CRED_FIXTURE}"* ]] \
    || { echo "${output}"; return 1; }
  expected="$(jq -cnS --arg s "${SESSION_ID}" --arg p "${TARGET}" --arg t "${CRED_FIXTURE}" --arg h "${hash}" \
    '{sessionId:$s,path:$p,rule:"SEC-013",agent:{id:"",type:""},lines:[{text:$t,hash:$h}]}')"
  [[ "$(get_request_body "${REGISTER_ROUTE}")" == "${expected}" ]] || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

# U+FFFD → the character a UTF-8 write puts on disk for a lone surrogate, so the scan and the approval see the file's text.
@test "a SEC-013 line holding a lone surrogate is scanned and registered with U+FFFD in the surrogate's place" {
  local text="${CRED_FIXTURE}"$'\xef\xbf\xbd' expected
  use_monitor_stub
  set_nth_reply 1 409 '{"error":"scan_approval_refused","decision":"refuse"}'
  set_nth_reply 2 200 "{\"requestId\":\"${REQUEST_ID}\"}"
  run_hook "$(get_session_envelope "${CRED_FIXTURE}@@" | get_surrogate_json)"
  check_cause_refusal "lone surrogate" "${REQUEST_ID}" || return 1
  expected="$(jq -cnS --arg t "${text}" --arg h "$(get_hash "${text}")" '[{text:$t,hash:$h}]')"
  [[ "$(get_request_body "${REGISTER_ROUTE}" | jq -c .lines)" == "${expected}" ]] \
    || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

@test "a SEC-013 write that another rule also matches gets the rule's own refusal with nothing sent to the monitor" {
  local names=() texts=() pem="-----BEGIN RSA PRIVATE"" KEY-----" marker='{"type": "service''_account"}' i
  use_monitor_stub
  names=("a PEM header on the same line" "a service-account marker on another line")
  texts=("${CRED_FIXTURE} ${pem}" "${CRED_FIXTURE}"$'\n'"${marker}")
  for i in "${!names[@]}"; do
    run_hook "$(get_session_envelope "${texts[${i}]}")"
    [[ "${status}" -eq 2 && "$(jq -cS . <<<"${lines[0]}")" == "$(get_cred_refusal)" && "$(request_count)" -eq 0 ]] \
      || { echo "${names[${i}]}: status ${status}: ${output}"; return 1; }
  done
}

@test "a write of several SEC-013 lines asks for an approval of every one, so an approval of fewer never covers it" {
  local upper="PASS""WORD" first second expected
  upper="${upper}: hunter2hunter2"
  use_monitor_stub
  set_nth_reply 1 409 '{"error":"scan_approval_refused","decision":"refuse"}'
  set_nth_reply 2 200 "{\"requestId\":\"${REQUEST_ID}\"}"
  first="$(get_hash "${CRED_FIXTURE}")"
  second="$(get_hash "${upper}")"
  run_hook "$(get_session_envelope "${CRED_FIXTURE}"$'\n'"const a = 1"$'\n'"${upper}")"
  [[ "${status}" -eq 2 ]] || { echo "status ${status}: ${output}"; return 1; }
  expected="$(jq -cn --arg a "${first}" --arg b "${second}" '[$a, $b]')"
  [[ "$(get_request_body "${CONSUME_ROUTE}" | jq -c .hashes)" == "${expected}" ]] \
    || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

@test "the repeat of a write that passed is asked about again and refused once the monitor has nothing to consume" {
  local envelope
  use_monitor_stub
  set_nth_reply 1 200 "{\"decision\":\"pass\",\"requestId\":\"${REQUEST_ID}\"}"
  set_nth_reply 2 409 '{"error":"scan_approval_refused","decision":"refuse"}'
  set_nth_reply 3 200 "{\"requestId\":\"${REQUEST_ID}\"}"
  envelope="$(get_session_envelope "${CRED_FIXTURE}")"
  run_hook "${envelope}"
  [[ "${status}" -eq 0 ]] || { echo "first: status ${status}: ${output}"; return 1; }
  run_hook "${envelope}"
  [[ "${status}" -eq 2 && "${lines[1]}" == *"${REQUEST_ID}"* ]] || { echo "repeat: status ${status}: ${output}"; return 1; }
  [[ -n "$(get_request_body "${CONSUME_ROUTE}" 2)" ]] || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

@test "with no monitor running a SEC-013 write gets exactly the rule's own refusal plus one cause line" {
  use_monitor_stub
  stop_stub
  run_hook "$(get_session_envelope "${CRED_FIXTURE}")"
  [[ "${status}" -eq 2 && "${#lines[@]}" -eq 2 ]] || { echo "status ${status}: ${output}"; return 1; }
  [[ "$(jq -cS . <<<"${lines[0]}")" == "$(get_cred_refusal)" && "${lines[1]}" == *"monitor"* ]] \
    || { echo "${output}"; return 1; }
}

# The rule's own SEC-013 refusal plus exactly one added line holding $2, never the line → else prints row $1 and fails.
check_cause_refusal() {
  [[ "${status}" -eq 2 && "${#lines[@]}" -eq 2 && "$(jq -cS . <<<"${lines[0]}")" == "$(get_cred_refusal)" ]] \
    && [[ "${lines[1]}" == "SEC-013 approval: "*"${2}"* && "${output}" != *"${CRED_FIXTURE}"* ]] \
    || { echo "${1}: status ${status}: ${output}"; return 1; }
}

# A directory linking every command on PATH but $1 → the hook runs as on a host without that command.
make_path_without() {
  local bin="${BATS_TEST_TMPDIR}/without-${1}" dir entry
  local -a dirs=()
  mkdir -p "${bin}"
  IFS=: read -r -a dirs <<<"${PATH}"
  for dir in "${dirs[@]}"; do
    for entry in "${dir}"/*; do
      if [[ "${entry##*/}" != "${1}" && -x "${entry}" && ! -e "${bin}/${entry##*/}" ]]; then
        ln -s "${entry}" "${bin}/${entry##*/}"
      fi
    done
  done
  printf '%s\n' "${bin}"
}

@test "a consume reply that is not exactly a 200 pass or a 409 refusal refuses the write with one cause line and registers nothing" {
  local names=() codes=() bodies=() pass="\"requestId\":\"${REQUEST_ID}\"" i sent=0
  use_monitor_stub
  names=("a reply that is not JSON" "a JSON reply without the decision field" "a pass under HTTP 201"
    "a pass under HTTP 500" "a decision in another case" "a decision with a trailing line break"
    "a decision that is not a string" "a 409 without the refuse decision" "a pass whose request id is not a UUID"
    "a pass whose request id has text before a UUID" "a pass whose request id has text after a UUID")
  codes=(200 200 201 500 200 200 200 409 200 200 200)
  bodies=("decision=pass" "{${pass}}" "{\"decision\":\"pass\",${pass}}" "{\"decision\":\"pass\",${pass}}"
    "{\"decision\":\"Pass\",${pass}}" "{\"decision\":\"pass\\n\",${pass}}" "{\"decision\":true,${pass}}"
    '{"error":"scan_approval_refused"}' '{"decision":"pass","requestId":"not-a-uuid"}'
    "{\"decision\":\"pass\",\"requestId\":\"id-${REQUEST_ID}\"}" "{\"decision\":\"pass\",\"requestId\":\"${REQUEST_ID}-1\"}")
  for i in "${!names[@]}"; do
    set_reply "${codes[${i}]}" "${bodies[${i}]}"
    run_hook "$(get_session_envelope "${CRED_FIXTURE}")"
    sent=$((sent + 1))
    check_cause_refusal "${names[${i}]}" "consume reply" || return 1
    [[ "$(request_count)" -eq "${sent}" ]] || { echo "${names[${i}]}: a register followed"; return 1; }
  done
}

@test "a register the monitor does not answer with a request id refuses the write with one cause line naming why" {
  local names=() codes=() bodies=() causes=() i
  use_monitor_stub
  names=("a hash the monitor computes differently" "a request over the size limit" "the session's request cap"
    "a reply that is not JSON" "a request id that is not a UUID" "a request id with text before a UUID"
    "a request id with text after a UUID")
  codes=(400 422 429 200 200 200 200)
  bodies=('{"error":"secret_line_hash_mismatch"}' '{"error":"secret_request_size"}' '{"error":"secret_request_cap"}'
    "request=${REQUEST_ID}" '{"requestId":"not-a-uuid"}' "{\"requestId\":\"id-${REQUEST_ID}\"}"
    "{\"requestId\":\"${REQUEST_ID}-1\"}")
  causes=("HTTP 400, secret_line_hash_mismatch" "HTTP 422, secret_request_size" "HTTP 429, secret_request_cap"
    "HTTP 200, no readable code" "register reply was malformed" "register reply was malformed"
    "register reply was malformed")
  for i in "${!names[@]}"; do
    set_nth_reply $((2 * i + 1)) 409 '{"error":"scan_approval_refused","decision":"refuse"}'
    set_nth_reply $((2 * i + 2)) "${codes[${i}]}" "${bodies[${i}]}"
    run_hook "$(get_session_envelope "${CRED_FIXTURE}")"
    check_cause_refusal "${names[${i}]}" "${causes[${i}]}" || return 1
  done
}

@test "a payload with no usable session id or no real target directory refuses the write with one cause line and sends nothing" {
  local names=() envelopes=() causes=() i
  use_monitor_stub
  names=("no session_id" "an empty session_id" "a session_id that is not a string"
    "a target whose parent directory does not exist" "a relative target path" "a target path holding a lone surrogate")
  envelopes=(
    "$(jq -cn --arg c "${CRED_FIXTURE}" --arg p "${TARGET}" '{tool_name:"Write",tool_input:{file_path:$p,content:$c}}')"
    "$(get_session_envelope "${CRED_FIXTURE}" | jq -c '.session_id = ""')"
    "$(get_session_envelope "${CRED_FIXTURE}" | jq -c '.session_id = 42')"
    "$(get_session_envelope "${CRED_FIXTURE}" | jq -c --arg p "${TARGET%/*}/missing/app.ts" '.tool_input.file_path = $p')"
    "$(get_session_envelope "${CRED_FIXTURE}" | jq -c '.tool_input.file_path = "project/app.ts"')"
    "$(get_session_envelope "${CRED_FIXTURE}" | jq -c --arg p "${TARGET%/*}/app@@.ts" '.tool_input.file_path = $p' \
      | get_surrogate_json)"
  )
  causes=(session_id session_id session_id "real parent directory" "real parent directory" "could not be built")
  for i in "${!names[@]}"; do
    run_hook "${envelopes[${i}]}"
    check_cause_refusal "${names[${i}]}" "${causes[${i}]}" || return 1
  done
  [[ "$(request_count)" -eq 0 ]] || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

@test "a scanner line list naming a line the write does not hold refuses the write with one cause line and sends nothing" {
  local names=() indexes=() i hook
  use_monitor_stub
  names=("index 0" "a negative index" "an index past the last line" "an index that is not a number")
  indexes=(0 -1 2 one)
  for i in "${!names[@]}"; do
    hook="$(make_hook_layout "${BATS_TEST_TMPDIR}/install-${i}" "cat >/dev/null
if [[ \"\${1:-}\" == ${SCAN_LIST_FLAG} ]]; then printf '%s\tSEC-013\n' '${indexes[${i}]}'
else printf 'SEC-013\tGeneric credential assignment\n'; fi
exit ${SCAN_MATCH}")"
    run bash "${hook}" <<<"$(get_session_envelope "${CRED_FIXTURE}")"
    check_cause_refusal "${names[${i}]}" "the scanner listed a line this write does not hold" || return 1
  done
  [[ "$(request_count)" -eq 0 ]] || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

# The bounded wait stands in as a step that wrote a well-formed pass line before its deadline came.
@test "a step that ends at the deadline refuses the write even when its output already holds a pass line" {
  local hook
  use_monitor_stub
  # the stand-in is the layout's own library file: a mark or a function from the environment replaces nothing
  hook="$(make_hook_layout "${BATS_TEST_TMPDIR}/install-deadline" "")"
  cp "${SCANNER}" "${hook%/hooks/*}/scripts/lib/"
  printf '%s\n' 'DEADLINE_STATUS=124' 'run_with_deadline() {' \
    "  printf 'pass\\t%s\\t%s\\n' '${REQUEST_ID}' '$(get_hash "${CRED_FIXTURE}")'" \
    '  return 124' '}' >"${hook%/*}/lib/bounded-wait.sh"
  run bash "${hook}" <<<"$(get_session_envelope "${CRED_FIXTURE}")"
  check_cause_refusal "a pass line printed before the deadline" "deadline" || return 1
}

# Another session's, another path's or an expired approval is the monitor's refusal (its store pins each); the hook's
# half is the tuple it asks about — the payload's session and the target's real path, never the environment's.
@test "the consume asks about the payload's session and the target's real path, so the monitor's refusal of any other approval refuses the write" {
  local expected
  use_monitor_stub
  ln -s "${TARGET%/*}" "${BATS_TEST_TMPDIR}/linked"
  set_nth_reply 1 409 '{"error":"scan_approval_refused","decision":"refuse"}'
  set_nth_reply 2 200 "{\"requestId\":\"${REQUEST_ID}\"}"
  CLAUDE_CODE_SESSION_ID="9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f" run_hook "$(get_session_envelope "${CRED_FIXTURE}" \
    | jq -c --arg p "${BATS_TEST_TMPDIR}/linked/app.ts" '.tool_input.file_path = $p | .agent_id = "a1" | .agent_type = "dev"')"
  check_cause_refusal "monitor refusal" "${REQUEST_ID}" || return 1
  expected="$(jq -cn --arg s "${SESSION_ID}" --arg p "${TARGET}" '[$s, $p]')"
  [[ "$(get_request_body "${CONSUME_ROUTE}" | jq -c '[.sessionId, .path]')" == "${expected}" \
    && "$(get_request_body "${REGISTER_ROUTE}" | jq -c '[.sessionId, .path]')" == "${expected}" ]] \
    || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

@test "a monitor that hangs refuses the write with one cause line, and a call outliving its own timeouts ends at the deadline with no child left" {
  local bin="${BATS_TEST_TMPDIR}/bin" mark="29.${RANDOM}" started
  use_monitor_stub
  set_reply hang ""
  started="${SECONDS}"
  run_hook "$(get_session_envelope "${CRED_FIXTURE}")"
  check_cause_refusal "a monitor holding the request open" "did not answer" || return 1
  mkdir -p "${bin}"
  printf '#!/bin/sh\nexec sleep %s\n' "${mark}" >"${bin}/curl"
  chmod +x "${bin}/curl"
  PATH="${bin}:${PATH}" run_hook "$(get_session_envelope "${CRED_FIXTURE}")"
  check_cause_refusal "a monitor call that never returns" "deadline" || return 1
  ((SECONDS - started < 20)) || { echo "took $((SECONDS - started)) s"; return 1; }
  run pgrep -f "sleep ${mark}"
  [[ "${status}" -eq 1 ]] || { echo "the stalled call outlived the hook: ${output}"; return 1; }
}

@test "with curl absent a SEC-013 write gets the rule's own refusal plus one cause line" {
  local bin
  use_monitor_stub
  bin="$(make_path_without curl)"
  PATH="${bin}" run_hook "$(get_session_envelope "${CRED_FIXTURE}")"
  check_cause_refusal "curl absent" "curl" || return 1
  [[ "$(request_count)" -eq 0 ]] || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

@test "with python3 absent a SEC-013 write is refused by the existing SEC-017 refusal with nothing sent" {
  local bin
  use_monitor_stub
  bin="$(make_path_without python3)"
  PATH="${bin}" run_hook "$(get_session_envelope "${CRED_FIXTURE}")"
  [[ "${status}" -eq 2 && "${output}" == *'"SEC-017"'* && "${output}" != *"${CRED_FIXTURE}"* ]] \
    || { echo "status ${status}: ${output}"; return 1; }
  [[ "$(request_count)" -eq 0 ]] || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

@test "a captured line reaches only the monitor's register: never the hook's log, its stderr, a process argument list or a data directory" {
  local bin="${BATS_TEST_TMPDIR}/bin" ps_log="${BATS_TEST_TMPDIR}/ps.log" sentinel line refused passed
  use_monitor_stub
  export TMPDIR="${BATS_TEST_TMPDIR}/tmp"
  mkdir -p "${bin}" "${TMPDIR}"
  sentinel="Qx${RANDOM}${RANDOM}sentinel"
  line="pass""word=${sentinel}"
  # every monitor call snapshots every process's argument list first
  printf '#!/bin/sh\nps -A -ww -o args= >>"%s"\nexec "%s" "$@"\n' "${ps_log}" "$(command -v curl)" >"${bin}/curl"
  chmod +x "${bin}/curl"
  set_nth_reply 1 409 '{"error":"scan_approval_refused","decision":"refuse"}'
  set_nth_reply 2 200 "{\"requestId\":\"${REQUEST_ID}\"}"
  set_nth_reply 3 200 "{\"decision\":\"pass\",\"requestId\":\"${REQUEST_ID}\"}"
  PATH="${bin}:${PATH}" run_hook "$(get_session_envelope "${line}")"
  refused="${status} ${output}"
  PATH="${bin}:${PATH}" run_hook "$(get_session_envelope "${line}")"
  passed="${status} ${output}"
  [[ "${refused}" == "2 "* && "${passed}" == "0 " && "$(get_request_body "${REGISTER_ROUTE}")" == *"${sentinel}"* ]] \
    || { printf 'refused: %s\npassed: %s\n' "${refused}" "${passed}"; return 1; }
  [[ "${refused}" != *"${sentinel}"* && "$(wc -l <"${ps_log}")" -gt 3 && -s "${GA_DATA_ROOT}/logs/validate-secret-scan.log" ]] \
    || { echo "${refused}"; return 1; }
  mkdir -p "${GA_ROOT}"
  # status 1 alone → searched and not found; 2 (an unreadable root) is no evidence
  run grep -rl -- "${sentinel}" "${ps_log}" "${HOME}" "${TMPDIR}" "${GA_ROOT}"
  [[ "${status}" -eq 1 ]] || { echo "status ${status}: ${output}"; return 1; }
}

@test "the hook hands no child the write's text in its environment, whatever names its caller exported" {
  local log="${BATS_TEST_TMPDIR}/env.log" bin hook leaks
  use_monitor_stub
  # the stand-in records the scanner's own environment, then runs the scanner
  hook="$(make_hook_layout "${BATS_TEST_TMPDIR}/install" \
    "{ echo 'child: scanner'; /usr/bin/env; } >>\"${log}\"; exec bash \"${SCANNER}\" \"\$@\"")"
  bin="$(make_env_recorders "${log}" python3 curl)"
  set_nth_reply 1 409 '{"error":"scan_approval_refused","decision":"refuse"}'
  set_nth_reply 2 200 "{\"requestId\":\"${REQUEST_ID}\"}"
  PATH="${bin}:${PATH}" run env "${EXPORTED_TEXT_NAMES[@]}" bash "${hook}" <<<"$(get_session_envelope "${CRED_FIXTURE}")"
  leaks="$(get_leaking_children "${log}" "${CRED_FIXTURE}")"
  # the registered request id → the scan, the consume and the register all ran
  [[ "${status}" -eq 2 && "${output}" == *"${REQUEST_ID}"* && -z "${leaks}" ]] \
    || { echo "status ${status}: ${output}; text in the environment of: ${leaks}"; return 1; }
  grep -q '^child: scanner$' "${log}" && grep -q '^child: curl$' "${log}"
}

@test "NotebookEdit channel: an AWS key in new_source blocks (SEC-001)" {
  run_hook "$(jq -cn --arg c "x = '${AWS_FIXTURE}'" '{tool_name:"NotebookEdit",tool_input:{notebook_path:"/tmp/n.ipynb",new_source:$c}}')"
  [[ "${status}" -eq 2 && "${output}" == *'"SEC-001"'* ]] || { echo "${output}"; return 1; }
}

@test "MultiEdit-shaped edits[]: a token in any edit's new_string blocks (SEC-002)" {
  run_hook "$(jq -cn --arg c "t = ${GHP_FIXTURE}" '{tool_name:"MultiEdit",tool_input:{file_path:"/tmp/x.ts",edits:[{old_string:"a",new_string:"b"},{old_string:"c",new_string:$c}]}}')"
  [[ "${status}" -eq 2 && "${output}" == *'"SEC-002"'* ]] || { echo "${output}"; return 1; }
}

@test "NotebookEdit with clean new_source passes" {
  run_hook "$(jq -cn '{tool_name:"NotebookEdit",tool_input:{notebook_path:"/tmp/n.ipynb",new_source:"print(1)"}}')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

# S6: token shapes the table missed. Each value is assembled at run time so no credential-shaped literal sits
# in the repository.
@test "newer provider token shapes and DB URLs are caught by the scanner" {
  local body row
  body="$(printf 'A%.0s' {1..40})"
  for row in \
    "SEC-003@@key sk-ant-api03-${body}" \
    "SEC-003@@key sk-proj-${body}" \
    "SEC-003@@key sk_live_${body}" \
    "SEC-002@@tok github_pat_11${body}" \
    "SEC-002@@tok gho_${body:0:36}" \
    "SEC-002@@tok glpat-${body:0:20}" \
    "SEC-005@@url postgresql://app:pw@db/x" \
    "SEC-005@@url mysql://root:pw@127.0.0.1/x" \
    "SEC-005@@url redis://:pw@cache:6379"; do
    run "${SCANNER}" <<<"${row#*@@}"
    [[ "${status}" -eq "${SCAN_MATCH}" ]] || { echo "${row%%@@*} → status ${status}: ${output}"; return 1; }
    [[ "${output}" == "${row%%@@*}"$'\t'* ]] || { echo "${row%%@@*} → ${output}"; return 1; }
  done
}

@test "the Python body-file scanner mirrors the new shapes" {
  local body
  body="$(printf 'A%.0s' {1..40})"
  cd "${BATS_TEST_DIRNAME}/../.." || return 1
  run python3 -I -c '
import sys
sys.path.insert(0, "scripts/agent_lifecycle")
from secret_scan import SecretDetected, scan_for_secrets
for text in sys.argv[1:4]:
    try:
        scan_for_secrets(text)
    except SecretDetected:
        continue
    sys.exit("missed: " + text[:8])
scan_for_secrets(sys.argv[4])
' "sk-ant-api03-${body}" "glpat-${body:0:20}" "mysql://u:p@h/x" "sk-learn and postgresql://localhost/x"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

# An Edit envelope for file $1 replacing $2 with $3; $4=true replaces every occurrence.
get_edit_envelope() {
  jq -cn --arg p "${1}" --arg o "${2}" --arg n "${3}" --argjson all "${4:-false}" --arg s "${SESSION_ID}" \
    '{session_id:$s,tool_name:"Edit",tool_input:{file_path:$p,old_string:$o,new_string:$n,replace_all:$all}}'
}

# The delta alone held no pattern in every row here: the secret exists only on the line the edit leaves on disk.
@test "an Edit that completes a secret from text already in the file is refused, and one that completes none passes" {
  local file="${BATS_TEST_TMPDIR}/app.ts" head="${AWS_FIXTURE:0:10}" tail="${AWS_FIXTURE:10}" i
  local names=() bodies=() olds=() news=() alls=() wants=() pad
  # longer than the reach the hook follows a line to either side of a replacement
  pad="$(printf '%*s' 70000 '' | tr ' ' 'a')"
  names+=("a key completed in the middle of one very long line") bodies+=("${pad} k = ${head}@@ ${pad}"$'\n') olds+=("@@") news+=("${tail}") alls+=(false) wants+=(2)
  names+=("a second edit appends the rest of a key") bodies+=("const k = ${head}@@"$'\n') olds+=("@@") news+=("${tail}") alls+=(false) wants+=(2)
  names+=("a removed line break joins two halves") bodies+=("k = ${head}"$'\n'"${tail}"$'\n') olds+=("${head:6}"$'\n') news+=("${head:6}") alls+=(false) wants+=(2)
  names+=("a CRLF file is rebuilt like its LF form") bodies+=("a = 1"$'\r\n'"k = ${head}@@"$'\r\n') olds+=("@@") news+=("${tail}") alls+=(false) wants+=(2)
  names+=("replace-all reaches the later occurrence") bodies+=("x = @@"$'\n'"k = ${head}@@"$'\n') olds+=("@@") news+=("${tail}") alls+=(true) wants+=(2)
  names+=("a single replace leaves the later occurrence alone") bodies+=("x = @@"$'\n'"k = ${head}@@"$'\n') olds+=("@@") news+=("${tail}") alls+=(false) wants+=(0)
  names+=("an edit elsewhere in a file that already holds a key") bodies+=("k = ${AWS_FIXTURE}"$'\n'"x = @@"$'\n') olds+=("@@") news+=("1") alls+=(false) wants+=(0)
  for i in "${!names[@]}"; do
    printf '%s' "${bodies[${i}]}" >"${file}"
    run_hook "$(get_edit_envelope "${file}" "${olds[${i}]}" "${news[${i}]}" "${alls[${i}]}")"
    [[ "${status}" -eq "${wants[${i}]}" ]] || { echo "${names[${i}]}: status ${status}: ${output}"; return 1; }
    [[ "${status}" -eq 0 || "${output}" == *'"SEC-001"'* ]] || { echo "${names[${i}]}: ${output}"; return 1; }
    [[ "${output}" != *"${AWS_FIXTURE}"* ]] || { echo "${names[${i}]}: the refusal repeats the key"; return 1; }
  done
}

# The scanner's kept-marked form: each line is segments joined by U+001F, in turn written by the edit, kept as on
# disk, written, kept, …. Row: name · marked line · expected status.
@test "under the kept-marked flag a match counts only when the edit writes part of it or takes text out inside it" {
  local mark=$'\x1f' key="${AWS_FIXTURE}" i
  # a key that holds the opening of a second key: its last ten characters and ten more make another one
  local nested="AKIA""ABCDEF""AKIA""GHIJKL" name="pass""word" value="=supersecret123"
  local names=() marked=() wants=()
  names+=("a line with no mark is written whole") marked+=("k = ${key}") wants+=("${SCAN_MATCH}")
  names+=("a key wholly in kept text") marked+=("${mark}k = ${key}") wants+=("${SCAN_CLEAN}")
  names+=("text written before and after a kept key") marked+=("x = 1; ${mark}k = ${key}; ${mark}y = 2") wants+=("${SCAN_CLEAN}")
  names+=("a key finished by written text") marked+=("${mark}k = ${key:0:10}${mark}${key:10}") wants+=("${SCAN_MATCH}")
  names+=("a key begun by written text") marked+=("${key:0:4}${mark}${key:4}") wants+=("${SCAN_MATCH}")
  names+=("one written character inside a kept key") marked+=("${mark}${key:0:8}${mark}${key:8:1}${mark}${key:9}") wants+=("${SCAN_MATCH}")
  names+=("text taken out inside what is now a key") marked+=("${mark}${key:0:12}${mark}${mark}${key:12}") wants+=("${SCAN_MATCH}")
  names+=("text taken out right after a kept key") marked+=("${mark}${key}${mark}${mark} tail") wants+=("${SCAN_CLEAN}")
  names+=("text taken out right before a kept key") marked+=("${mark}lead ${mark}${mark}${key}") wants+=("${SCAN_CLEAN}")
  names+=("a second key that starts inside a kept one and ends in written text") marked+=("${mark}${nested}${mark}MNOPQRSTUV") wants+=("${SCAN_MATCH}")
  names+=("the same kept key, written text after it that finishes nothing") marked+=("${mark}${nested}${mark} + 1") wants+=("${SCAN_CLEAN}")
  names+=("a credential name written in front of a kept value") marked+=("${mark}  ${mark}${name}${mark}${value};") wants+=("${SCAN_MATCH}")
  names+=("a kept credential value made longer") marked+=("${mark}${name}${value}${mark}45${mark};") wants+=("${SCAN_MATCH}")
  names+=("a comment written after a kept credential assignment") marked+=("${mark}${name}${value};${mark} // note") wants+=("${SCAN_CLEAN}")
  names+=("a kept connection string with a carriage return in it") marked+=("${mark}mongo""db://u"$'\r'"x@h${mark} // note") wants+=("${SCAN_CLEAN}")
  names+=("a connection string with a carriage return finished by written text") marked+=("${mark}mongo""db://u"$'\r'"x${mark}@h") wants+=("${SCAN_MATCH}")
  for i in "${!names[@]}"; do
    run "${SCANNER}" --kept-marked <<<"${marked[${i}]}"
    [[ "${status}" -eq "${wants[${i}]}" ]] || { echo "${names[${i}]}: status ${status}"; return 1; }
    [[ "${output}" != *"${key}"* && "${output}" != *"${nested}"* ]] || { echo "${names[${i}]}: the reply repeats the key"; return 1; }
  done
}

@test "the kept-marked list names only the lines that hold a written match, by their place in the text" {
  local mark=$'\x1f' text
  text="${mark}kept = ${AWS_FIXTURE}"$'\n'"plain line"$'\n'"${mark}k = ${mark}${GHP_FIXTURE}"$'\n'"${mark}also kept ${GHP_FIXTURE}"
  run "${SCANNER}" --list-all --kept-marked <<<"${text}"
  [[ "${status}" -eq "${SCAN_MATCH}" && "${output}" == "3"$'\t'"SEC-002" ]] || { echo "status ${status}: ${output}"; return 1; }
  run "${SCANNER}" --kept-marked --list-all <<<"${mark}kept = ${AWS_FIXTURE}"
  [[ "${status}" -eq "${SCAN_CLEAN}" && -z "${output}" ]] || { echo "kept alone: status ${status}: ${output}"; return 1; }
  # without the flag the mark is one more character of the text
  run "${SCANNER}" --list-all <<<"${mark}kept = ${AWS_FIXTURE}"
  [[ "${status}" -eq "${SCAN_MATCH}" && "${output}" == "1"$'\t'"SEC-001" ]] || { echo "unflagged: status ${status}: ${output}"; return 1; }
}

@test "a marked line with more key shapes than the scanner follows is refused, and a flag given twice is a usage error" {
  local mark=$'\x1f' many few
  many="$(printf "${AWS_FIXTURE} %.0s" {1..300})"
  few="$(printf "${AWS_FIXTURE} %.0s" {1..40})"
  run "${SCANNER}" --kept-marked <<<"${mark}${few}${mark}x"
  [[ "${status}" -eq "${SCAN_CLEAN}" ]] || { echo "40 kept keys: status ${status}: ${output}"; return 1; }
  run "${SCANNER}" --kept-marked <<<"${mark}${many}${mark}x"
  [[ "${status}" -eq "${SCAN_MATCH}" ]] || { echo "300 kept keys: status ${status}: ${output}"; return 1; }
  run "${SCANNER}" --kept-marked --kept-marked <<<"x"
  [[ "${status}" -eq 64 ]] || { echo "flag twice: status ${status}"; return 1; }
  run "${SCANNER}" --list-all --kept-marked --list-all <<<"x"
  [[ "${status}" -eq 64 ]] || { echo "list flag twice: status ${status}"; return 1; }
}

# The file holds a key-shaped string before the edit in every row; what differs is whether the edit writes any of it.
@test "an Edit of a line that already holds a key passes when it writes none of the key, and is refused when it does" {
  local file="${BATS_TEST_TMPDIR}/fixture.ts" key="${AWS_FIXTURE}" other i pad
  local names=() bodies=() olds=() news=() wants=()
  other="${key:0:19}Q"
  pad="$(printf '%*s' 3000 '' | tr ' ' 'a')"
  names+=("another value on the key's line") bodies+=("k = ${key}; x = @@"$'\n') olds+=("@@") news+=("1") wants+=(0)
  names+=("the whole line given again with a new ending") bodies+=("const k = \"${key}\"; // old"$'\n') olds+=("const k = \"${key}\"; // old") news+=("const k = \"${key}\"; // new") wants+=(0)
  names+=("the whole line given again with a new opening") bodies+=("let k = \"${key}\";"$'\n') olds+=("let k = \"${key}\";") news+=("const k = \"${key}\";") wants+=(0)
  names+=("one edit far from the key in a one-line file") bodies+=("var a=1;k=\"${key}\";${pad};x=@@;${pad}") olds+=("@@") news+=("2") wants+=(0)
  names+=("several lines given again, the key's line among the unchanged ones") bodies+=("a = 1"$'\n'"k = ${key}"$'\n'"b = @@"$'\n') olds+=("a = 1"$'\n'"k = ${key}"$'\n'"b = @@") news+=("a = 1"$'\n'"k = ${key}"$'\n'"b = 2") wants+=(0)
  names+=("the key given again between two changed parts") bodies+=("foo(\"${key}\", 1)"$'\n') olds+=("foo(\"${key}\", 1)") news+=("bar(\"${key}\", 2)") wants+=(2)
  names+=("the key's last character changed") bodies+=("k = ${key}"$'\n') olds+=("${key}") news+=("${other}") wants+=(2)
  names+=("a second key written beside the first") bodies+=("k = ${key}; x = @@"$'\n') olds+=("@@") news+=("${other}") wants+=(2)
  names+=("the mark character in the file: the lines are scanned whole") bodies+=("k = ${key}; x = @@ "$'\x1f\n') olds+=("@@") news+=("1") wants+=(2)
  for i in "${!names[@]}"; do
    printf '%s' "${bodies[${i}]}" >"${file}"
    run_hook "$(get_edit_envelope "${file}" "${olds[${i}]}" "${news[${i}]}" false)"
    [[ "${status}" -eq "${wants[${i}]}" ]] || { echo "${names[${i}]}: status ${status}: ${output}"; return 1; }
    [[ "${status}" -eq 0 || "${output}" == *'"SEC-001"'* ]] || { echo "${names[${i}]}: ${output}"; return 1; }
    [[ "${output}" != *"${key}"* && "${output}" != *"${other}"* ]] || { echo "${names[${i}]}: the refusal repeats the key"; return 1; }
  done
}

# The host ends a hook at its time limit and lets the call through unscanned, so the gate's time must grow
# with the text. The deadline is far above what the rows take and far below what a walk that starts from the
# front of the text at every step takes on macOS bash 3.2.
@test "an Edit at the sizes the gate allows gets its verdict well inside the host's time limit" {
  local file="${BATS_TEST_TMPDIR}/large.ts" deadline_s=40 i reach keys="" lines="" many="" envelope
  local names=() bodies=() news=() alls=() wants=()
  # shellcheck source-path=SCRIPTDIR source=../lib/bounded-wait.sh
  source "${BATS_TEST_DIRNAME}/../lib/bounded-wait.sh"
  reach="$(printf '%*s' 65500 '' | tr ' ' 'a')"
  for ((i = 0; i < 200; i++)); do keys+="k=\"${AWS_FIXTURE}\";"; done
  for ((i = 0; i < 1000; i++)); do lines+="const value${i} = compute(${i}, other);"$'\n'; done
  for ((i = 0; i < 1000; i++)); do many+="k = \"${AWS_FIXTURE}\"; x = @@;"$'\n'; done
  names+=("a thousand plain lines written") bodies+=("a = 1"$'\n'"@@") news+=("${lines}") alls+=(false) wants+=(0)
  names+=("a thousand lines written, a key on the last") bodies+=("a = 1"$'\n'"@@") news+=("${lines}k = ${AWS_FIXTURE}") alls+=(false) wants+=(2)
  names+=("a kept key in a one-line file, the full reach on both sides") bodies+=("k=\"${AWS_FIXTURE}\";${reach:40}@@${reach}${reach}") news+=("2") alls+=(false) wants+=(0)
  names+=("many kept keys on one line") bodies+=("${keys}${reach:9000}@@${reach}") news+=("2") alls+=(false) wants+=(0)
  names+=("one replacement on each of a thousand lines that hold a kept key") bodies+=("${many}") news+=("2") alls+=(true) wants+=(0)
  for i in "${!names[@]}"; do
    printf '%s' "${bodies[${i}]}" >"${file}"
    envelope="$(get_edit_envelope "${file}" "@@" "${news[${i}]}" "${alls[${i}]}")"
    run run_with_deadline "${deadline_s}" bash "${HOOK_SH}" <<<"${envelope}"
    [[ "${status}" -eq "${wants[${i}]}" ]] || { echo "${names[${i}]}: status ${status} (${DEADLINE_STATUS} is the ${deadline_s} s deadline): ${output:0:300}"; return 1; }
  done
}

# The lines given again unchanged hold a credential assignment of their own; only the written line is the owner's to approve.
@test "an approval is asked only for the line the edit writes, not for an assignment the file already held beside it" {
  local name="pass""word" kept written expected
  use_monitor_stub
  kept="  ${name}=alreadyhere12345;"
  written="  ${CRED_FIXTURE};"
  printf 'const a = 1\n%s\n  @@;\n' "${kept}" >"${TARGET}"
  set_nth_reply 1 409 '{"error":"scan_approval_refused","decision":"refuse"}'
  set_nth_reply 2 200 "{\"requestId\":\"${REQUEST_ID}\"}"
  run_hook "$(get_edit_envelope "${TARGET}" "${kept}"$'\n'"  @@;" "${kept}"$'\n'"${written}")"
  check_cause_refusal "kept beside written" "${REQUEST_ID}" || return 1
  expected="$(jq -cnS --arg s "${SESSION_ID}" --arg p "${TARGET}" --arg t "${written}" --arg h "$(get_hash "${written}")" \
    '{sessionId:$s,path:$p,rule:"SEC-013",agent:{id:"",type:""},lines:[{text:$t,hash:$h}]}')"
  [[ "$(get_request_body "${REGISTER_ROUTE}")" == "${expected}" ]] || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

@test "an Edit whose file cannot be rebuilt is judged by its new text alone: a secret there is refused, plain text passes" {
  local dir="${BATS_TEST_TMPDIR}/rebuild" i text want
  local names=() paths=()
  mkdir -p "${dir}/folder"
  printf 'x = 1\n' >"${dir}/other.ts"
  printf 'x = @@ \377\376\n' >"${dir}/latin.ts"
  names+=("no such file") paths+=("${dir}/absent.ts")
  names+=("the old text is not in the file") paths+=("${dir}/other.ts")
  names+=("the path is a directory") paths+=("${dir}/folder")
  names+=("the file is not UTF-8") paths+=("${dir}/latin.ts")
  names+=("the path is relative") paths+=("other.ts")
  for i in "${!names[@]}"; do
    for text in "const k = ${AWS_FIXTURE}" "const k = 1"; do
      want=0
      [[ "${text}" != *"${AWS_FIXTURE}"* ]] || want=2
      run_hook "$(get_edit_envelope "${paths[${i}]}" "@@" "${text}")"
      [[ "${status}" -eq "${want}" ]] || { echo "${names[${i}]} (${text%% *}…): status ${status}: ${output}"; return 1; }
    done
  done
}

# The approval binds the line as it will sit on disk, never the fragment the edit carried.
@test "an Edit that gives a value already in the file a credential name asks for approval of the whole resulting line" {
  local name="pass""word" value="=supersecret123" line expected
  use_monitor_stub
  line="  ${name}${value};"
  printf 'const a = 1\n  label%s;\n' "${value}" >"${TARGET}"
  set_nth_reply 1 409 '{"error":"scan_approval_refused","decision":"refuse"}'
  set_nth_reply 2 200 "{\"requestId\":\"${REQUEST_ID}\"}"
  run_hook "$(get_edit_envelope "${TARGET}" "label" "${name}")"
  check_cause_refusal "renamed value" "${REQUEST_ID}" || return 1
  expected="$(jq -cnS --arg s "${SESSION_ID}" --arg p "${TARGET}" --arg t "${line}" --arg h "$(get_hash "${line}")" \
    '{sessionId:$s,path:$p,rule:"SEC-013",agent:{id:"",type:""},lines:[{text:$t,hash:$h}]}')"
  [[ "$(get_request_body "${REGISTER_ROUTE}")" == "${expected}" ]] || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

@test "an approved Edit passes on the hash of the whole line it leaves on disk" {
  local line expected
  use_monitor_stub
  line="  ${CRED_FIXTURE};"
  printf 'const a = 1\n  @@;\n' >"${TARGET}"
  set_reply 200 "{\"decision\":\"pass\",\"requestId\":\"${REQUEST_ID}\"}"
  run_hook "$(get_edit_envelope "${TARGET}" "@@" "${CRED_FIXTURE}")"
  [[ "${status}" -eq 0 && -z "${output}" ]] || { echo "status ${status}: ${output}"; return 1; }
  expected="$(jq -cnS --arg s "${SESSION_ID}" --arg p "${TARGET}" --arg h "$(get_hash "${line}")" \
    '{sessionId:$s,path:$p,rule:"SEC-013",hashes:[$h]}')"
  [[ "$(get_request_body "${CONSUME_ROUTE}")" == "${expected}" && "$(request_count)" -eq 1 ]] \
    || { cat "${BATS_TEST_TMPDIR}/requests.log"; return 1; }
}

@test "the approval lookup ignores ATRIUM_MONITOR_PORT and monitor/.env: an unpinned stub answering pass is never asked" {
  use_monitor_stub
  set_reply 200 "{\"decision\":\"pass\",\"requestId\":\"${REQUEST_ID}\"}"
  # the stub stays reachable through the env and a rendered .env, but the pin now names a dead port
  mkdir -p "${GA_ROOT}/monitor"
  printf 'ATRIUM_MONITOR_PORT=%s\n' "${ATRIUM_MONITOR_PORT}" >"${GA_ROOT}/monitor/.env"
  printf '1\n' >"${GA_DATA_ROOT}/data/monitor-port.pin"
  run_hook "$(get_session_envelope "${CRED_FIXTURE}")"
  [[ "${status}" -eq 2 ]] || { echo "status ${status}: ${output}"; return 1; }
  [[ "$(request_count)" -eq 0 ]] || { echo "the fake monitor was asked: $(cat "${BATS_TEST_TMPDIR}/requests.log")"; return 1; }
}

# A stand-in curl first on PATH: logs the URL each request names, sends nothing, and answers with the monitor's
# refusal → the hook goes on to its register request. An untrusted pin sends the hook to the default port, where a real
# monitor may listen.
use_recording_curl() {
  local bin="${BATS_TEST_TMPDIR}/bin"
  CURL_LOG="${BATS_TEST_TMPDIR}/curl-urls.log"
  mkdir -p "${bin}"
  # reads the body to its end → the hook's writer never meets a closed pipe
  cat >"${bin}/curl" <<SHIM
#!/usr/bin/env bash
cat >/dev/null
printf '%s\n' "\${@: -1}" >>"${CURL_LOG}"
printf '%s\n409' '{"error":"scan_approval_refused","decision":"refuse"}'
SHIM
  chmod +x "${bin}/curl"
  export PATH="${bin}:${PATH}"
}

# Runs the hook on a credential write → 0 only when it was refused and both requests named the default port.
# Args: $1=row name
check_default_port_asked() {
  local default="http://127.0.0.1:16145" asked
  : >"${CURL_LOG}"
  run_hook "$(get_session_envelope "${CRED_FIXTURE}")"
  asked="$(cat "${CURL_LOG}")"
  [[ "${status}" -eq 2 && "${asked}" == "${default}${CONSUME_ROUTE}"$'\n'"${default}${REGISTER_ROUTE}" ]] \
    || { echo "${1}: status ${status}, asked: ${asked}; ${output}"; return 1; }
}

@test "a port pin that is missing, holds no port, is group-writable or a link sends the lookup to the default port" {
  local pin
  use_monitor_stub
  use_recording_curl
  pin="${GA_DATA_ROOT}/data/monitor-port.pin"
  mv -- "${pin}" "${BATS_TEST_TMPDIR}/good.pin"
  check_default_port_asked "no pin" || return 1
  (umask 077 && printf 'port\n' >"${pin}")
  check_default_port_asked "a pin without a port" || return 1
  mv -f -- "${BATS_TEST_TMPDIR}/good.pin" "${pin}"
  chmod 664 "${pin}"
  check_default_port_asked "group-writable pin" || return 1
  # the link's target alone would be trusted → only the link is at fault
  chmod 600 "${pin}"
  mv -- "${pin}" "${BATS_TEST_TMPDIR}/elsewhere.pin"
  ln -s "${BATS_TEST_TMPDIR}/elsewhere.pin" "${pin}"
  check_default_port_asked "symlinked pin"
}
