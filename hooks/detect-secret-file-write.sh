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
#      in the payload folder and the newest 32 folders the literal `cd` steps before it may
#      have entered from there; after a `cd` with no folder, in the home folder and the
#      newest 32 entered from it too.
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

# No variable from a project's settings env reaches this hook: dropped before anything is read.
# shellcheck source-path=SCRIPTDIR source=lib/project-env-drop.sh
[[ ! -r "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh" ]] || source "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh"

# ~ names the account's home folder when no HOME is set.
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
# Keep in sync with its SECRETS_FILE, REDIRECT + CRED_VALUE: no shared lib to
# source today, so this is a deliberate mirror, not a silent fork — update both on
# a pattern change.
#
# SECRETS_FILE — basename fragment for a .env-class target (.env/.env.<ext>/.envrc/
# secrets[.ext]/credentials[.ext]). Adds id_rsa + *.pem|*.key as explicit secrets-
# file names (validate-secret-scan gates those via content PEM patterns) so a
# key-file write is in scope for the content scan.
readonly SECRETS_FILE='[^ ]*(\.env(\.[a-zA-Z0-9]+)?|\.envrc|secrets?(\.[a-zA-Z0-9]+)?|credentials?(\.[a-zA-Z0-9]+)?|id_rsa|[^ ]*\.pem|[^ ]*\.key)'

# REDIRECT — every operator bash and zsh write a file with, and the blanks behind it.
readonly REDIRECT='>>?&?[|!]?[[:blank:]]*'

# CD_STEP — a `cd <folder>` with its flags, or a `cd` that ends its line; Stage 2 reads the last word.
readonly CD_STEP='(^| )cd(( +-[^ ]*)* +[^ ]+| *$)'
# CD_HOME — a step with no folder: nothing, a flag of cd, the stream number of a redirect or a comment behind it.
# Goes to the home folder.
readonly CD_HOME='^ ?cd(( +-[LPeqs@-]+)*( +(#[^ ]*|[0-9]+))?) *$'

# WRITE_TARGET — Stage-1 scope-gate discriminator. A bare .env-class PATH MENTION
# is NOT enough (fired a false SEC-017 on read-only cat/source/grep/--env-file
# whenever a legit credential-bearing .env existed); the gate requires a WRITE
# CHANNEL, MIRRORING validate-secret-scan.sh SECRET_TARGET (the SoT) scoped to this
# hook's SECRETS_FILE (keeps .pem/.key/id_rsa in scope):
#   (1) redirect (REDIRECT) (2) heredoc redirect  (3) `tee`/`tee -a` arg
#   (4) `dd of=` target     (5) inline open('<secretsfile>','w'|'a')
#   (6-9) cp/mv/sed -i/install/ed whose terminal positional DEST is a secrets file
# tee/dd/cp/mv/sed/install/ed are word-boundary-anchored (start|space|pipe|`;`/`&`)
# so scp/mvcmd/embed/uninstall do not match; the DEST is terminal-token-anchored so
# a SOURCE that only looks like a secrets file (`cp prestaged.env .env`) does NOT
# trip the gate — only the true DESTINATION does. A read-only command matches none
# → exits before the content scan.
readonly WRITE_TARGET='('"${REDIRECT}${SECRETS_FILE}"'|<<[-]?[ ]*[A-Za-z'"'"'"]*EOF[^ ]*[ ]*'"${REDIRECT}"'[^ ]*(\.env|\.envrc|secrets?|credentials?|id_rsa|\.pem|\.key)|(^|[ |;&])tee( +-a)?( +-[^ ]+)* +'"${SECRETS_FILE}"'|(^|[ |;&])dd( +[^ ]+)* +of='"${SECRETS_FILE}"'|open\([ ]*["'"'"'][^"'"'"']*(\.env(\.[a-zA-Z0-9]+)?|\.envrc|secrets?(\.[a-zA-Z0-9]+)?|credentials?(\.[a-zA-Z0-9]+)?|id_rsa|\.pem|\.key)["'"'"'][ ]*,[ ]*["'"'"'](w|a)["'"'"']|(^|[ |;&])(cp|mv)( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#]|$)|(^|[ |;&])sed( +[^ ;&|]+)*( +(-i[^ ]*|--in-place[^ ]*))( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#<]|$)|(^|[ |;&])install( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#<]|$)|(^|[ |;&])ed( +[^ ;&|]+)* +'"${SECRETS_FILE}"'[ ]*([;&|#<]|$))'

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

# Command text without quotes, every operator a line end, so nothing stays glued to a path.
# Args: $1 = command text
get_command_words() {
  printf '%s\n' "${1}" | LC_ALL=C tr '<>|&;()`\t' '[\n*]' | LC_ALL=C tr -d "\"'"
}

# `cd` steps and .env-class words in the order written, one per line; a line with a space is a `cd` step.
# A word with a leading `!` is printed without it too: behind a redirect, zsh reads that `!` as part of the operator.
# Args: $1 = command text
get_command_steps() {
  get_command_words "${1}" | { grep -oiE -- "${CD_STEP}|${SECRETS_FILE}" 2>/dev/null || true; } \
    | LC_ALL=C sed -n -e p -e 's/^!//p'
}

# Folders of the `cd` step just read + those entered before it → list ${1} of `entered`, each once, newest first.
# Shares the variables of get_target_paths; no program started, as one per step adds up on a long command.
# ponytail: newest 32 folders per list, so thousands of steps stay bounded; raise the cap for a longer command.
set_entered() {
  local folder kept=$'\n' count=0
  for folder in ${found}${entered[${1}]}; do
    [[ "${kept}" != *$'\n'"${folder}"$'\n'* ]] || continue
    kept+="${folder}"$'\n'
    ((++count < 32)) || break
  done
  entered[${1}]="${kept}"
}

# One step tried in each folder given: a file its word names is printed, a folder its `cd` finds goes on the list.
# Args: $1 = list of `entered`, $2... = folders
scan_step() {
  local list="${1}" base found=""
  shift
  for base in "$@"; do
    if [[ "${step}" != *' '* ]]; then
      [[ ! -f "${base}${path}" ]] || printf '%s\n' "${base}${path}"
    elif cd -- "${base}${path}" 2>/dev/null; then
      found+="${PWD%/}/"$'\n'
    fi
  done
  [[ -z "${found}" ]] || set_entered "${list}"
}

# Existing files the command's .env-class words may name, one path per line.
# Relative word or `cd` → tried in the payload folder + each folder entered so far: a subshell may have taken a `cd` back.
# The home folder of a `cd` with none starts a list of its own: what is found from there takes no place of the first.
# What reads as a flag, a number or a comment is tried as a folder too: it may be a name.
# Word splitting, never a here-string: a matched word can hold a value, and bash 3.2 spills a here-string to a file.
# Args: $1 = command text, $2 = payload folder
get_target_paths() (
  entered=("" "") home=""
  set -f
  IFS=$'\n'
  for step in $(get_command_steps "${1}"); do
    [[ "${step}" =~ ${CD_HOME} ]] && home=~/ && [[ -z "${BASH_REMATCH[1]}" ]] && continue
    path="${step##* }"
    path="${path#of=}"
    [[ "${path}" =~ ^~(/|$) ]] && path=~/"${path:2}"
    if [[ "${path}" == /* ]]; then
      scan_step 0 ""
      continue
    fi
    # shellcheck disable=SC2086  # split into one folder per line, globbing off
    scan_step 0 ${entered[0]} "${2%/}/"
    # shellcheck disable=SC2086  # as above
    [[ -z "${home}" ]] || scan_step 1 ${entered[1]} "${home}"
  done
)

# Payload names: an inherited export would carry them into every child's environment, capped per string on Linux.
export -n INPUT CMD JOINED input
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
# Continued lines joined; read beside the command as typed, as a comment's last backslash joins nothing.
JOINED=""
if [[ "${CMD}" == *\\$'\n'* ]]; then
  # shellcheck disable=SC2310  # the join's status is the verdict
  JOINED="$(hook_join_continued_lines "${CMD}")" || JOINED=""
fi
# shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
if ! {
  printf '%s\n' "${CMD}" "${JOINED}"
  get_command_words "${CMD}"$'\n'"${JOINED}"
} | drain_after grep -qiE -- "${WRITE_TARGET}"; then
  exit 0
fi

# Stage 2 — content-scan each .env-class path the command names IF it exists + is
# readable. `< <(...)` process substitution keeps the loop in the current shell
# (a pipe would subshell-scope it). The words as matched go first: the lookup after them
# reads the file in `cp cd /x/.env` as a folder to enter, and no failure in it can stop them.
CALL_DIR="$(hook_get_field "${INPUT}" "cwd")"
[[ "${CALL_DIR}" == /* ]] || CALL_DIR="${PWD}"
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
  printf '%s\n' "${CMD}" | grep -oiE -- "${SECRETS_FILE}" 2>/dev/null || true
  for spelled in "${CMD}" "${JOINED}"; do
    # shellcheck disable=SC2312  # a failure ends the lookup alone: each path printed before it is scanned
    get_target_paths "${spelled}" "${CALL_DIR}"
  done
)

# Stage 3 alerts (if any) already emitted to stderr inside scan_file_content.
# Always advisory — PostToolUse cannot block.
exit 0
