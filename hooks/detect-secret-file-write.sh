#!/usr/bin/env bash
# detect-secret-file-write.sh — PostToolUse(Bash) credential-content tripwire.
#
# DEFENSE-IN-DEPTH companion to PreToolUse validate-secret-scan.sh (SoT): that hook
# scans the COMMAND STRING, so it cannot see a value not literal in the command.
# This scans the WRITTEN FILE CONTENT post-write, catching 3 residual channels:
#   - variable-indirected value:  echo "$SECRET" > .env
#   - base64/hex-decoded value:   echo <b64> | base64 -d > .env
#   - copy of a pre-staged file:  cp prestaged.env .env
#
# DETECTOR, NOT PREVENTER: PostToolUse runs AFTER the write (secret already on disk,
# no block channel) → ALWAYS exits 0; value is the incident-response signal.
#
# Flow (3 stages, fail-fast):
#   1. Scope gate: require a WRITE CHANNEL to a .env-class target (redirect/heredoc/
#      tee/dd of=/cp/mv/sed -i/install/ed dest, or inline open(...,'w'|'a')), NOT a
#      bare path mention — a read-only cat/source/grep/--env-file exits 0 (no scan,
#      no warn). MIRRORS validate-secret-scan.sh SECRET_TARGET (the SoT). Read on the
#      command as written, on the same with its continued lines joined, and on the words of
#      both, without the quote or `)` glued to a name; quoted text that reads as such a write
#      (`git commit -m "cp a .env"`) counts as one.
#   2. Content scan: for each .env-class path token that now exists + is readable,
#      scan its CONTENT for credential-VALUE patterns. A token is read without the operator,
#      quote or `of=` glued to it; a leading ~/ is the home folder; a relative path is looked for
#      in the folder that is current at its place in the command, and in the hook's own folder
#      where that is not the payload's. Where the text does not settle that folder, or does not
#      show that the command writes the path there, or no such file is in it: also in the payload
#      folder and the newest 32 folders the literal `cd` steps before it may have entered.
#   3. Alert (never the value): on a match emit a SEC-017 stderr WARNING with FILE
#      PATH + pattern-TYPE label ONLY — NEVER the value (core-security: secrets
#      must never be logged). Exit 0.
#
# DOCUMENTED RESIDUAL (coverage boundary): a path or a `cd` folder that holds a
# variable (`> "$F"`, `> $DIR/.env`, `cd "$DIR"`) is known only at runtime and is NOT
# looked for; neither is a path with a space or a quoted shell operator in it, nor a
# folder entered by anything but `cd`. A cp, mv, sed -i, install or ed can be missed when its
# secrets file is not its last word (`cp x .env 2>/dev/null`) or an argument before that file
# holds a quoted operator (`sed -i 's|a|b|' .env`). Bounded: a DETECTOR (post-write), not a preventer.
#
# Fail-safe: any parse error / no command / unreadable file / ERR trap → exit 0
# silently. Never blocks, never crashes a tool.
#
# Trigger: PostToolUse, Bash tool only. Read hook input JSON from stdin.
set -Eeuo pipefail
IFS=$'\n\t'

# ~ names the account's home folder while HOME is unset; hook-utils.sh ends the shell on an unset one.
HOME=~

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

# fail-open ERR trap — a tripwire internal error must not perturb the session.
trap 'exit 0' ERR
# Each alert also goes to the model as additionalContext (stderr at exit 0 never reaches it), path and
# pattern type only, never the value. The trap prints the collected notes once, on exit 0.
trap '_hook_flush_advisory_on_exit PostToolUse' EXIT

# Pattern sources — MIRRORED from validate-secret-scan.sh (that hook is the SoT).
# Keep in sync with its SECRETS_FILE (~L141) + CRED_VALUE (~L143): no shared lib to
# source today, so this is a deliberate mirror, not a silent fork — update both on
# a pattern change.
#
# SECRETS_FILE — basename fragment for a .env-class target (.env/.env.<ext>/.envrc/
# secrets[.ext]/credentials[.ext]). Adds id_rsa + *.pem|*.key as explicit secrets-
# file names (validate-secret-scan gates those via content PEM patterns) so a
# key-file write is in scope for the content scan.
readonly SECRETS_FILE='[^ ]*(\.env(\.[a-zA-Z0-9]+)?|\.envrc|secrets?(\.[a-zA-Z0-9]+)?|credentials?(\.[a-zA-Z0-9]+)?|id_rsa|[^ ]*\.pem|[^ ]*\.key)'

# CD_STEP — a `cd <folder>` with its flags; Stage 2 reads the last word.
readonly CD_STEP='(^| )cd( +-[^ ]*)* +[^ ]+'

# WRITE_TARGET — Stage-1 scope-gate discriminator. A bare .env-class PATH MENTION
# is NOT enough (fired a false SEC-017 on read-only cat/source/grep/--env-file
# whenever a legit credential-bearing .env existed); the gate requires a WRITE
# CHANNEL, MIRRORING validate-secret-scan.sh SECRET_TARGET (the SoT) scoped to this
# hook's SECRETS_FILE (keeps .pem/.key/id_rsa in scope):
#   (1) `>`/`>>` redirect  (2) heredoc redirect  (3) `tee`/`tee -a` arg
#   (4) `dd of=` target     (5) inline open('<secretsfile>','w'|'a')
#   (6-9) cp/mv/sed -i/install/ed whose terminal positional DEST is a secrets file
# tee/dd/cp/mv/sed/install/ed are word-boundary-anchored (start|space|pipe|`;`/`&`)
# so scp/mvcmd/embed/uninstall do not match; the DEST is terminal-token-anchored so
# a SOURCE that only looks like a secrets file (`cp prestaged.env .env`) does NOT
# trip the gate — only the true DESTINATION does. A read-only command matches none
# → exits before the content scan.
readonly WRITE_TARGET='(>>?[ ]*'"${SECRETS_FILE}"'|<<[-]?[ ]*[A-Za-z'"'"'"]*EOF[^ ]*[ ]*>>?[ ]*[^ ]*(\.env|\.envrc|secrets?|credentials?|id_rsa|\.pem|\.key)|(^|[ |;&])tee( +-a)?( +-[^ ]+)* +'"${SECRETS_FILE}"'|(^|[ |;&])dd( +[^ ]+)* +of='"${SECRETS_FILE}"'|open\([ ]*["'"'"'][^"'"'"']*(\.env(\.[a-zA-Z0-9]+)?|\.envrc|secrets?(\.[a-zA-Z0-9]+)?|credentials?(\.[a-zA-Z0-9]+)?|id_rsa|\.pem|\.key)["'"'"'][ ]*,[ ]*["'"'"'](w|a)["'"'"']|(^|[ |;&])(cp|mv)( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#]|$)|(^|[ |;&])sed( +[^ ;&|]+)*( +(-i[^ ]*|--in-place[^ ]*))( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#<]|$)|(^|[ |;&])install( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#<]|$)|(^|[ |;&])ed( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#<]|$))'

# CRED_VALUE — credential-VALUE patterns (structured tokens + generic assignment +
# PEM block + service-account marker). Mirrors validate-secret-scan.sh CRED_VALUE,
# extended with content-only patterns (JWT, DB/Mongo URI, PEM header,
# service_account) the SoT applies in its Write|Edit channel — apt here since we
# scan FILE CONTENT. Each pairs with a TYPE label (CRED_NAMES) for the alert; the
# VALUE is NEVER emitted.
readonly -a CRED_PATTERNS=(
  'AKIA[0-9A-Z]{16}'
  'gh[pousr]_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{22,}|glpat-[a-zA-Z0-9_-]{20,}'
  'sk-[a-zA-Z0-9]{20,}|sk-(ant|proj|svcacct|admin)-[a-zA-Z0-9_-]{20,}|[sr]k_live_[a-zA-Z0-9]{20,}'
  'AIza[0-9A-Za-z_-]{35}'
  'xox[bpoa]-[0-9a-zA-Z-]+'
  'eyJ[a-zA-Z0-9_-]*\.eyJ'
  '(postgres(ql)?|mysql|mariadb|rediss?|amqps?|mssql)://[^ ]*@'
  'mongodb(\+srv)?://[^ ]*@'
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  '"type"[ ]*:[ ]*"service_account"'
  '(password|passwd|api[_-]?key|secret|token|access[_-]?key|aws_secret_access_key)["'"'"' ]*[:=][ ]*["'"'"']?[^[:space:]"'"'"']{8,}'
)
readonly -a CRED_NAMES=(
  "AWS access key pattern"
  "GitHub token pattern"
  "API key (sk-) pattern"
  "Google API key pattern"
  "Slack token pattern"
  "JWT token pattern"
  "Postgres connection-string pattern"
  "MongoDB connection-string pattern"
  "PEM private key block"
  "Service-account JSON marker"
  "Generic credential assignment"
)

# Scan a file's CONTENT for credential-value patterns; emit a SEC-017 alert
# (path + pattern-TYPE label only, NEVER the value) on the first match, exit 0.
# Args: $1 = file path (already confirmed to exist + be readable by caller)
scan_file_content() {
  local file="${1}" i
  for i in "${!CRED_PATTERNS[@]}"; do
    # `-i` case-insensitive for credential keys · `--` so a dash-leading PEM
    # pattern is not parsed by BSD grep as an option flag · `-q` so the matched
    # LINE (which contains the value) is never printed — only our label is.
    if grep -qiE -- "${CRED_PATTERNS[${i}]}" "${file}" 2>/dev/null; then
      # SECURITY: emit path + pattern-TYPE label + remediation ONLY. The
      # credential VALUE MUST NEVER be read out, echoed, or logged.
      emit_error "SEC-017" "warn" \
        "Credential content detected in a secrets file (post-write tripwire): ${CRED_NAMES[${i}]} in ${file}" \
        "Rotate the exposed credential immediately and remove it from the file; use env vars or a secret manager. This is a post-write alert — the value already landed on disk." \
        "{\"file\":\"${file}\",\"pattern_type\":\"${CRED_NAMES[${i}]}\"}"
      hook_add_advisory "[detect-secret-file-write] SEC-017: ${file} now holds credential-shaped content (${CRED_NAMES[${i}]}) after this command. The value is already on disk: rotate the credential and move it to an environment variable or a secret manager. Non-blocking."
      return 0
    fi
  done
  return 0
}

# PLACES_AWK — a command text with its continued lines joined and marks on the current folder, each on a line of its own
# behind \037, the record separator → no text of a command reads as a mark.
#   step         the next `cd` sets the folder
#   open, close  a subshell starts, ends
#   lost         folder not settled from here on; no mark follows
#   \037= glued to a word → placed: a file written in the current folder, as the target of an unquoted redirect or the last
#                word of a command that writes it; any other word may be run, moved or copied in another folder
# Settled: a plain `cd <folder>` in a list of ; and &&, subshells included. Anything else that may move the folder, hide a
# `cd` that failed or carry a file it does not name → lost: a false alert is better than a missing one.
# shellcheck disable=SC2016  # awk source, not shell expansion
readonly PLACES_AWK='
function mark(name) { if (!is_lost) printf "\n\037%s\n", name }
function lose() { mark("lost"); is_lost = 1 }

function is_step(op) {
  return is_free && op !~ /^([&|(]|[|][|])$/ &&
    cmd ~ /^[ \t]*cd +["\047]?[^-"\047 \t\n<>|&;()`][^"\047 \t\n<>|&;()`]*["\047]?[ \t]*$/
}

function is_unsettling() {
  return cmd ~ /(cd|pushd|popd|eval|source|exec|execdir)([ \t\n"\047<>|&;()`]|$)|chdir|cwd|--directory|[ \t]-[A-Za-z]*C/ ||
    cmd ~ /(^|[^A-Za-z0-9_])(CDPATH|HOME)=/ ||
    cmd ~ /^[ \t]*((!|time)[ \t]+)*(if|for|while|until|case|select|repeat|foreach|function|coproc|[{]|[.]+)([ \t\n]|$)/
}

# Last word of cmd = a secrets file it writes → placed. A copy or a move that ends in anything else → lost.
function place_last() {
  if (cmd ~ /^[ \t]*(cp|mv|install|tee|dd|sed|ed)[ \t]/ && cmd !~ /[<>]|[ \t]-(-|[A-Za-z]*)t/ &&
    tolower(cmd) ~ /[ \t]["\047]?'"${SECRETS_FILE}"'["\047]?[ \t]*$/) {
    match(cmd, /[^ \t]+[ \t]*$/)
    cmd = substr(cmd, 1, RSTART - 1) "\037=" substr(cmd, RSTART)
  } else if (cmd ~ /(^|[ \t"\047\/\\])(cp|mv|rsync)[ \t]|^[ \t]*install[ \t]/) lose()
}

# op          what ends the simple command cmd
# is_chained  cmd ran only if the command before it did
# is_maybe    so did a `cd` of this list, or a subshell may hide its error → folder lost once the list ends
function end_command(op) {
  if (op == "\n" && is_open && cmd ~ /^[ \t]*(#|$)/) { printf "%s\n", cmd; cmd = ""; return }
  if (is_step(op)) { mark("step"); if (is_chained || depth) is_maybe = 1 }
  else if (is_unsettling()) lose()
  place_last()
  gsub(/\037=[ \t]+/, "\037=", cmd)
  printf "%s%s", cmd, op
  cmd = ""
  if (op ~ /^(&|[|][|])$/ || (op ~ /^[;\n]$/ && is_maybe) || (op == "\n" && is_here_doc)) lose()
  if (op ~ /^[;\n]$/) is_chained = 0
  if (op == "&&") is_chained = 1
  is_open = op ~ /^(&&|[|])$/
  is_free = op !~ /^[|)]$/
}

function open_level() {
  end_command("(")
  chained[++depth] = is_chained; maybe[depth] = is_maybe
  is_chained = is_maybe = 0
  mark("open")
}

function close_level() {
  end_command(")")
  if (!depth) { lose(); return }
  is_chained = chained[depth]; is_maybe = maybe[depth--]
  mark("close")
}

# Double-quoted text that ends inside a substitution → nested quotes, the rest misread.
function is_nested(text) {
  gsub(/[$]([(][^()]*[)]|[{][^{}]*[}])/, "", text)
  return text ~ /^"/ && text ~ /[$][({]|`/
}

function read_token(token) {
  if (token == "\\\n ") return
  # an empty pair → a function, its body runs in the folder of the call
  if (token == ")" && last == "(" && cmd ~ /^[ \t]*$/) lose()
  last = token
  if (token ~ /^(["\047`]|[;&|()]#)$/ || is_nested(token)) lose()
  if (token == "<<") is_here_doc = 1
  if (token == "(") open_level()
  else if (token == ")") close_level()
  else if (token == "|&") end_command("|")
  else if (token ~ /^([;&|\n]|&&|[|][|])$/) end_command(token)
  else cmd = cmd token (token ~ /^(&>|>[|])$/ ? "\037=" : "")
}

BEGIN { RS = "\037"; is_free = 1 }

# Blank before each line → a # at its start reads as a comment. Even pieces = tokens.
# Split by a pattern: told a single character, the awk of macOS splits at line ends too.
{
  if (is_wide || NR > 1) lose()
  text = " " $0
  gsub(/\n/, "\n ", text)
  gsub(/[ \t]#[^\n]*|\\\n |\\.|[$]\047([^\047\\]|\\.)*\047|\047[^\047]*\047|"([^"\\]|\\.)*"|&&|[|][|&]|[<>]&|&>|>[|]|<<<?|[;&|()]#?|[\n"\047`]/, "\037&\037", text)
  pieces = split(text, piece, /\037/)
  for (at = 1; at <= pieces; at++) {
    if (at % 2) { gsub(/>+/, "&\037=", piece[at]); cmd = cmd piece[at] }
    else read_token(piece[at])
  }
}

END { end_command("") }
'

# Text on stdin without quotes, every operator a line end, so nothing stays glued to a path.
get_command_words() {
  LC_ALL=C tr '<>|&;()`\t' '[\n*]' | LC_ALL=C tr -d "\"'"
}

# `cd` steps, .env-class words and folder marks in the order written, one per line; only a `cd` line holds a space.
# A failed awk → the whole text once more, with no folder settled.
# Args: $1 = command text, $2 = 1 when no folder is settled
get_command_steps() {
  {
    printf '%s\n' "${1}" | LC_ALL=C awk -v is_wide="${2}" "${PLACES_AWK}" || printf '\n\037lost\n%s\n' "${1}"
  } | get_command_words \
    | { grep -oiE -- $'^\037'"[a-z]+\$|${CD_STEP}|${SECRETS_FILE}" 2>/dev/null || true; }
}

# The functions below share the variables of get_target_paths. Folders end in a slash.

# Print the files `path` names in the folders given; status 1 when there is none.
put_existing() {
  local folder rc=1
  for folder in "$@"; do
    [[ -f "${folder}${path}" ]] || continue
    printf '%s\n' "${folder}${path}"
    rc=0
  done
  return "${rc}"
}

# Print the files `path` may name: a placed word in the current folder, else in every folder it may stand in.
put_files() {
  # shellcheck disable=SC2086,SC2310  # one folder per line, none when empty, globbing off; the status is the verdict
  if [[ "${path}" == /* ]]; then
    put_existing "" || true
  else
    if ((!is_placed)) || ! put_existing ${here}; then put_existing ${here} ${entered} "${call}" || true; fi
    put_existing ${own} || true
  fi
}

# Folders a `cd` to `path` may enter → `entered`, newest first: tried from each folder before it.
# ponytail: newest 32 folders only, so a command of thousands of steps stays bounded; raise the cap for a longer one.
add_entered() {
  local folder found="" kept=$'\n' count=0
  # shellcheck disable=SC2206  # split into one folder per line, globbing off
  local -a bases=(${entered} "${call}")
  [[ "${path}" != /* ]] || bases=("")
  for folder in "${bases[@]}"; do
    if cd -- "${folder}${path}" 2>/dev/null; then found+="${PWD%/}/"$'\n'; fi
  done
  [[ -n "${found}" ]] || return 0
  for folder in ${found}${entered}; do
    [[ "${kept}" != *$'\n'"${folder}"$'\n'* ]] || continue
    kept+="${folder}"$'\n'
    ((++count < 32)) || break
  done
  entered="${kept}"
}

# Folder after a settled `cd` to `path` → `here`, "" when the hook cannot enter it.
# The payload may name the folder the command ended in → a step both readings of it could take settles nothing.
set_here() {
  local name="${path%/}"
  name="${name##*/}"
  if [[ "${path}" != /* ]]; then
    if [[ "${name}" =~ ^\.{0,2}$ || "${call}" == */"${name}"/ ]]; then here=""; fi
    path="${here}${path}"
  fi
  if [[ "${path}" == /* ]] && cd -- "${path}" 2>/dev/null; then here="${PWD%/}/"; else here=""; fi
}

# A word that names a .env-class file. An argument named cd before it (`cp cd .env`) reads as a step to it.
is_file_word() {
  [[ "${step}" == *' '* ]] || return 0
  local rc=0
  shopt -s nocasematch
  [[ "${path}" =~ ${SECRETS_FILE} ]] || rc=1
  shopt -u nocasematch
  return "${rc}"
}

# A word or a `cd` step.
read_step() {
  # shellcheck disable=SC2310  # the status is the verdict
  if is_file_word; then put_files; fi
  [[ "${step}" != *' '* ]] || add_entered
  if ((is_settling)); then set_here; fi
  is_settling=0
}

# Existing files the command's .env-class words may name, one path per line.
# Word splitting, never a here-string: a matched word can hold a value, and bash 3.2 spills a here-string to a file.
# Args: $1 = command text, $2 = payload folder, $3 = 1 when no folder is settled
get_target_paths() (
  own="${PWD%/}/" call="${2%/}/" here="${2%/}/" outer="" entered="" is_settling=0
  # the hook's own folder → searched beside the others, dropped where it is the payload's by any name
  [[ ! "${own}" -ef "${call}" ]] || own=""
  set -f
  LC_ALL=C # bytes: bash 3.2 matches a long text slowly in another locale
  IFS=$'\n'
  for step in $(get_command_steps "${1}" "${3}"); do
    path="${step##* }" is_placed=0
    if [[ "${path}" == $'\037='* ]]; then path="${path:2}" is_placed=1; fi
    path="${path#of=}"
    [[ "${path}" =~ ^~(/|$) ]] && path=~/"${path:2}"
    case "${step}" in
      $'\037open') outer="${here}"$'\n'"${outer}" ;;
      $'\037close') here="${outer%%$'\n'*}" outer="${outer#*$'\n'}" ;;
      $'\037lost') here="" ;;
      $'\037step') is_settling=1 ;;
      *) read_step ;;
    esac
  done
)

# Payload names: an inherited export would carry them into every child's environment, capped per string on Linux.
export -n INPUT CMD SPELLINGS JOINED input
INPUT="$(hook_read_input)"
TOOL_NAME="$(hook_get_field "${INPUT}" "tool_name")"

# Trigger gate: Bash tool only (the residual channels are bash commands).
if [[ "${TOOL_NAME}" != "Bash" ]]; then
  exit 0
fi

CMD="$(hook_get_tool_input "${INPUT}" "command")"

# Stage 1 — scope gate (cheap, fail-fast): require a WRITE CHANNEL to a .env-class
# target (WRITE_TARGET), not a bare path mention. A read-only command that only
# NAMES a secrets file → exit immediately (no scan, no warn).
if [[ -z "${CMD}" ]]; then
  exit 0
fi
# The command as typed, and with its continued lines joined: a comment's last backslash joins nothing.
SPELLINGS="${CMD}"
# shellcheck disable=SC2310  # the join's status is the verdict; a failed one leaves the typed command alone
if [[ "${CMD}" == *\\$'\n'* ]] && JOINED="$(hook_join_continued_lines "${CMD}")"; then
  SPELLINGS+=$'\n'"${JOINED}"
fi
# shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
if ! {
  printf '%s\n' "${SPELLINGS}"
  printf '%s\n' "${SPELLINGS}" | get_command_words
} | drain_after grep -qiE -- "${WRITE_TARGET}"; then
  exit 0
fi

# Stage 2 — content-scan each .env-class path the command names IF it exists + is
# readable. `< <(...)` process substitution keeps the loop in the current shell
# (a pipe would subshell-scope it). The absolute words as matched go first: no failure in the
# lookup after them can stop them. `of=` stays: it may open a file's own name.
CALL_DIR="$(hook_get_field "${INPUT}" "cwd")"
[[ "${CALL_DIR}" == /* ]] || CALL_DIR="${PWD}"
# The shell's message of a `cd` that failed → no folder of the command is settled.
IS_WIDE=0
if [[ "${INPUT}" == *cd:* ]]; then IS_WIDE=1; fi
declare -a scanned=()
while IFS= read -r token; do
  [[ -z "${token}" ]] && continue
  # Skip if the token is not a regular, readable file (e.g. `cat .env` of a
  # non-existent path).
  [[ -f "${token}" && -r "${token}" ]] || continue
  # De-dup inline (no predicate function — avoids SC2310 set -e disabling) by file, not
  # by spelling; `dup` resets per iteration, matched entries set it and skip.
  dup=0
  for seen in "${scanned[@]:-}"; do
    if [[ "${seen}" -ef "${token}" ]]; then
      dup=1
      break
    fi
  done
  [[ "${dup}" -eq 1 ]] && continue
  scanned+=("${token}")
  scan_file_content "${token}"
done < <(
  printf '%s\n' "${CMD}" | grep -oiE -- "${SECRETS_FILE}" 2>/dev/null | grep -E '^(/|of=)' || true
  # shellcheck disable=SC2312  # last in the list: a failure here has nothing left to stop
  get_target_paths "${CMD}" "${CALL_DIR}" "${IS_WIDE}"
)

# Stage 3 alerts (if any) already emitted to stderr inside scan_file_content.
# Always advisory — PostToolUse cannot block.
exit 0
