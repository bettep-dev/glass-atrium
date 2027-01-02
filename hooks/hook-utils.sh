#!/usr/bin/env bash
# hook-utils.sh — Shared utility library for Claude Code hooks.
# Usage: source "${BASH_SOURCE%/*}/hook-utils.sh"
# Dependencies: python3 (macOS system default) · Compatibility: Bash 3.2+ (macOS stock).

# An inherited _HOOK_UTILS_LOADED is not this shell's mark: it is not readonly, so the unset removes it.
unset -v _HOOK_UTILS_LOADED 2>/dev/null || true
# Guard against double-sourcing
if [[ -n "${_HOOK_UTILS_LOADED:-}" ]]; then
  # shellcheck disable=SC2317  # reached only when the file is executed, not sourced
  return 0 2>/dev/null || true
fi
readonly _HOOK_UTILS_LOADED=1

# A repository's own .claude/settings*.json may set env for the session and its hooks. No hook takes a
# variable from there: every name such a file sets is unset here (lib/project-settings-guard.sh), so the
# harness's switches, the roots its hooks read code and trust files from and the programs they run come
# from the user's environment or the defaults. The exception is the kept names of that library — the
# shell and interpreter search paths and start-up files among them — which are in effect before this
# line runs: they are reported (the session-start line, `glass-atrium doctor`), never undone here.
# Runs before this library sets a variable of its own or derives a root: the drop would unset either.
# A missing lib leaves the environment as it is.
if [[ -r "${BASH_SOURCE[0]%/*}/lib/project-settings-guard.sh" ]]; then
  # shellcheck source-path=SCRIPTDIR source=lib/project-settings-guard.sh
  source "${BASH_SOURCE[0]%/*}/lib/project-settings-guard.sh"
  hook_drop_project_env_overrides
fi

# Loads ga_guard_path from the install tree's scripts/lib, found through this file's real path — a
# symlinked copy has no scripts/ beside it. No tree → guard undefined → a gated delete is refused.
_hook_utils_source_path_guard() {
  local self="${BASH_SOURCE[0]}" guard=""
  # readlink -f only on a symlink (macOS 12.3+, as cost-tracker.sh) → a direct load forks nothing.
  if [[ -L "${self}" ]]; then
    self="$(readlink -f -- "${self}")" || return 0
  fi
  if [[ "${self}" == */* ]]; then guard="${self%/*}"; else guard="."; fi
  _HOOK_UTILS_SCRIPTS_LIB="${guard}/../scripts/lib"
  guard="${_HOOK_UTILS_SCRIPTS_LIB}/path-guard.sh"
  if [[ -f "${guard}" ]]; then
    # shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
    source "${guard}"
  fi
}
_HOOK_UTILS_SCRIPTS_LIB=""
_hook_utils_source_path_guard

# Interpreter for a hook start that imports psycopg, psycopg2 or PyYAML: the install's pinned
# environment when the shared resolver finds one, else python3 (scripts/lib/ga-python.sh, loaded on
# first use so a hook that starts no such helper reads no extra file). Never for the `python3 -I -S`
# parse helpers below: they need no package, and -S would hide the environment's packages anyway.
hook_python_bin() {
  if ! declare -F ga_python_bin >/dev/null && [[ -f "${_HOOK_UTILS_SCRIPTS_LIB}/ga-python.sh" ]]; then
    # shellcheck source-path=SCRIPTDIR source=../scripts/lib/ga-python.sh
    source "${_HOOK_UTILS_SCRIPTS_LIB}/ga-python.sh"
  fi
  if declare -F ga_python_bin >/dev/null; then
    ga_python_bin
  else
    printf 'python3\n'
  fi
}

# Run a Python program that imports the database driver. Args: $1 = the program text; it reads its
# inputs from the environment, and its output and exit status are the call's.
hook_run_python_user_site() {
  "$(hook_python_bin)" -I -c '
import os, site, sys
# -I drops the user site-packages and PYTHONPATH. The pinned environment carries psycopg in its own
# site-packages, which -I keeps; an install without one has psycopg in the user site (pip --user), so
# that is added back only there. PYTHONPATH comes back as its absolute entries only. The cwd stays off
# sys.path, which is the point of -I.
if sys.prefix == sys.base_prefix:
    site.addsitedir(site.getusersitepackages())
sys.path[:0] = [p for p in os.environ.get("PYTHONPATH", "").split(os.pathsep) if os.path.isabs(p)]
exec(compile(sys.argv[1], "<hook-python>", "exec"), {"__name__": "__main__"})
' "$1"
}

# Read hook JSON from stdin; empty read → empty JSON object.
hook_read_input() {
  local input
  input="$(cat 2>/dev/null)" || true
  if [[ -z "${input}" ]]; then
    printf '%s\n' '{}'
  else
    printf '%s\n' "${input}"
  fi
}

# Field snapshot — the per-event dispatcher (hooks/lib/hook-dispatch.sh → hook_dispatch_write_snapshot)
# parses the payload once and leaves, in a private directory named by GA_HOOK_FIELD_SNAPSHOT, what the
# extractors below would print for it. A hook the dispatcher started then gets its fields with shell
# builtins, no interpreter start. Directory layout:
#   payload   the payload text the dispatcher parsed (what `$(cat)` yields: no NUL, no trailing newline)
#   env       LC_ALL, LC_CTYPE, LANG and PATH of the parse: the locale sets the interpreter's stdio
#             encoding and error mode, PATH says which python3 it is (_hook_snapshot_env)
#   meta      "1 <d|n> <0|1>": layout version · tool_input is an object (d) or not (n) · tool_name is a
#             string or absent (1); then the top-level and the tool_input key lists, space-padded
#   f.<key>   one top-level value; t.<key> one tool_input value. Line 1 is "<flag> <count>": flag 1 or
#             2 = every extractor prints these bytes (2 marks a character a plain stdout cannot
#             encode, stored in its backslash form), 0 = the value is not stored (a NUL inside,
#             or str() failed); count = trailing newlines cut from the value, which follows as written
#             with errors="backslashreplace". An upper-case letter in <key> is stored as "-<letter>",
#             so two keys that differ only in case stay two files on a case-insensitive file system.
#   ready     empty; written last
# Only keys of 1-64 characters from [A-Za-z0-9_] are stored or looked up, and no snapshot exists for
# a payload that is not a JSON object. Anything the snapshot cannot answer exactly — an unset variable,
# a directory that is missing, not this user's or not ready, another locale or PATH, a payload that
# differs by one byte, another key shape, a flag-0 value — is answered by the extractor's own parse.

# Sets _HOOK_SNAP_ENV to the settings an extractor's own interpreter run depends on, one per line.
_hook_snapshot_env() {
  _HOOK_SNAP_ENV="${LC_ALL:-}"$'\n'"${LC_CTYPE:-}"$'\n'"${LANG:-}"$'\n'"${PATH:-}"
}

# Returns 0 when the snapshot answers for payload text $1, with _HOOK_SNAP_DIR, _HOOK_SNAP_TI (d|n),
# _HOOK_SNAP_TOOL (0|1) and the two key lists set. `[ = ]`, not `[[ == ]]`: the caller's nocasematch
# must not make two payloads equal.
_hook_snapshot_open() {
  local dir="${GA_HOOK_FIELD_SNAPSHOT:-}" ver="" kind="" tool="" rest="" top="" sub="" sig="" stored=""
  [[ -n "${dir}" && -d "${dir}" && -O "${dir}" && -f "${dir}/ready" ]] || return 1
  [[ -r "${dir}/meta" && -r "${dir}/env" && -r "${dir}/payload" ]] || return 1
  {
    IFS=' ' read -r ver kind tool rest || return 1
    IFS= read -r top || return 1
    IFS= read -r sub || return 1
  } 2>/dev/null <"${dir}/meta"
  [[ "${ver}" == "1" && -z "${rest}" ]] || return 1
  [[ "${kind}" == "d" || "${kind}" == "n" ]] || return 1
  [[ "${tool}" == "0" || "${tool}" == "1" ]] || return 1
  IFS= read -r -d '' sig 2>/dev/null <"${dir}/env" || true
  _hook_snapshot_env
  # shellcheck disable=SC2292  # byte-exact on purpose, see above
  [ "${sig}" = "${_HOOK_SNAP_ENV}" ] || return 1
  IFS= read -r -d '' stored 2>/dev/null <"${dir}/payload" || true
  # shellcheck disable=SC2292
  [ "${stored}" = "${1}" ] || return 1
  _HOOK_SNAP_DIR="${dir}"
  _HOOK_SNAP_TI="${kind}"
  _HOOK_SNAP_TOOL="${tool}"
  _HOOK_SNAP_TOP="${top}"
  _HOOK_SNAP_SUB="${sub}"
  return 0
}

# Looks key $2 up in scope $1 (f = top level, t = tool_input) of the snapshot _hook_snapshot_open
# accepted. Returns 0 with _HOOK_SNAP_FLAG (1, 2, or "-" for a key the payload does not hold),
# _HOOK_SNAP_VAL (the value without its trailing newlines) and _HOOK_SNAP_NL (how many were cut);
# 1 when the snapshot cannot answer for this key. Characters are checked by code point, so neither
# the locale's collation nor nocasematch widens the accepted set.
_hook_snapshot_lookup() {
  local scope="${1}" key="${2}" name="" c="" n=0 i keys flag="" nl="" rest="" val=""
  ((${#key} >= 1 && ${#key} <= 64)) || return 1
  for ((i = 0; i < ${#key}; i++)); do
    c="${key:i:1}"
    printf -v n '%d' "'${c}" 2>/dev/null || return 1
    if ((n >= 97 && n <= 122)) || ((n >= 48 && n <= 57)) || ((n == 95)); then
      name+="${c}"
    elif ((n >= 65 && n <= 90)); then
      name+="-${c}"
    else
      return 1
    fi
  done
  _HOOK_SNAP_FLAG="-"
  _HOOK_SNAP_VAL=""
  _HOOK_SNAP_NL=0
  if [[ "${scope}" == "t" ]]; then
    [[ "${_HOOK_SNAP_TI}" == "d" ]] || return 0
    keys="${_HOOK_SNAP_SUB}"
  else
    keys="${_HOOK_SNAP_TOP}"
  fi
  # not listed (under nocasematch: not listed in any case) → the payload has no such key
  [[ "${keys}" == *" ${key} "* ]] || return 0
  {
    IFS=' ' read -r flag nl rest || return 1
    IFS= read -r -d '' val || true
  } 2>/dev/null <"${_HOOK_SNAP_DIR}/${scope}.${name}"
  [[ "${flag}" == "1" || "${flag}" == "2" ]] || return 1
  [[ "${nl}" =~ ^[0-9]{1,2}$ && -z "${rest}" ]] || return 1
  _HOOK_SNAP_FLAG="${flag}"
  _HOOK_SNAP_VAL="${val}"
  _HOOK_SNAP_NL="${nl}"
  return 0
}

# Prints the looked-up value the way print() wrote it: its trailing newlines back, then one more.
_hook_snapshot_print_line() {
  local out="${_HOOK_SNAP_VAL}" i
  for ((i = 0; i <= 10#${_HOOK_SNAP_NL}; i++)); do
    out+=$'\n'
  done
  printf '%s' "${out}"
}

# Extract a top-level field from JSON input.
# Args: $1=json_input $2=field_name
hook_get_field() {
  local input="${1}" field="${2}"
  # shellcheck disable=SC2310  # predicates: status 1 is the parse-it-here branch
  if _hook_snapshot_open "${input}" && _hook_snapshot_lookup f "${field}"; then
    _hook_snapshot_print_line
    return 0
  fi
  printf '%s\n' "${input}" \
    | python3 -I -S -c "
import sys, json
sys.stdout.reconfigure(errors='backslashreplace')
d = json.load(sys.stdin)
print(d.get(sys.argv[1], ''))
" "${field}" 2>/dev/null || printf '%s\n' ""
}

# Extract a field from the tool_input sub-object.
# Every extractor here writes with errors="backslashreplace": a lone surrogate (JSON "\ud800") would
# otherwise raise on print and turn the whole value into "", which a pattern gate reads as allow.
# Args: $1=json_input $2=field_name
hook_get_tool_input() {
  local input="${1}" field="${2}"
  # shellcheck disable=SC2310  # predicates: status 1 is the parse-it-here branch
  if _hook_snapshot_open "${input}" && _hook_snapshot_lookup t "${field}"; then
    _hook_snapshot_print_line
    return 0
  fi
  printf '%s\n' "${input}" \
    | python3 -I -S -c "
import sys, json
sys.stdout.reconfigure(errors='backslashreplace')
d = json.load(sys.stdin)
print(d.get('tool_input', {}).get(sys.argv[1], ''))
" "${field}" 2>/dev/null || printf '%s\n' ""
}

# Three-state companion probe for hook_get_tool_input — resolves the ambiguity the value-only
# extractor cannot: an empty return conflates "field legitimately empty" with "the host renamed
# the envelope and the field is gone", so a fail-open security gate reading empty=allow disarms
# silently and permanently on a schema drift. This reports WHICH of three conditions produced the
# value so a consumer can keep allow on a real empty yet fail LOUD on drift.
# Emits TWO NUL-terminated records — <state>\0<value>\0 — where state is one of:
#   present       tool_input is an object AND the extracted value is non-empty
#   empty         tool_input is an object AND the field is absent or extracts to empty
#   unrecognized  root non-object · malformed JSON · tool_input absent · tool_input non-object
# The value is byte-identical to $(hook_get_tool_input ...) on the present path: str() of the
# value, trailing newlines AND embedded NULs stripped to mirror the $() command-substitution
# capture (bash drops NUL bytes). State keys on the FINAL extracted value, so present ⇔ non-empty
# value — an all-newline value that rstrips to empty reports `empty`, matching the extractor.
# Fail-open (AC4): python3 absent / hard failure → `empty\0\0`, NOT `unrecognized` — preserving
# today's silent allow rather than raising a drift error the missing interpreter cannot justify.
# Args: $1=json_input $2=field_name.
# Consume with two reads:
#   { IFS= read -r -d '' state; IFS= read -r -d '' value; } < <(hook_probe_tool_input "${in}" f)
hook_probe_tool_input() {
  local input="${1}" field="${2}"
  # shellcheck disable=SC2310  # predicates: status 1 is the parse-it-here branch
  if _hook_snapshot_open "${input}" && _hook_snapshot_lookup t "${field}"; then
    if [[ "${_HOOK_SNAP_TI}" != "d" ]]; then
      printf 'unrecognized\0\0'
    elif [[ -n "${_HOOK_SNAP_VAL}" ]]; then
      printf 'present\0%s\0' "${_HOOK_SNAP_VAL}"
    else
      printf 'empty\0\0'
    fi
    return 0
  fi
  printf '%s\n' "${input}" \
    | python3 -I -S -c '
import sys, json
sys.stdout.reconfigure(errors="backslashreplace")
field = sys.argv[1]
state = "unrecognized"
value = ""
try:
    d = json.load(sys.stdin)
except Exception:
    d = None
if isinstance(d, dict) and isinstance(d.get("tool_input"), dict):
    value = str(d["tool_input"].get(field, "")).rstrip("\n").replace("\x00", "")
    state = "present" if value != "" else "empty"
out = sys.stdout
out.write(state)
out.write("\0")
out.write(value)
out.write("\0")
' "${field}" 2>/dev/null || printf 'empty\0\0'
}

# Single-pass multi-field extractor for TOP-LEVEL fields — parses the hook JSON input ONCE and
# emits each requested field's value in ONE python3 invocation (one interpreter cold-start instead
# of N). Per-field output is byte-identical to hook_get_field for the same key: str() of the value,
# missing key → empty, trailing newlines AND NUL bytes stripped to mirror the $() command-substitution
# capture (bash drops NUL bytes), then NUL-terminated in argument order. The replace('\x00','') is
# required: json PERMITS \u0000 in a string (json.load decodes it to a real NUL) - a NUL is NOT a
# delimiter a JSON string cannot contain — and an un-stripped embedded NUL would truncate the
# `read -r -d ''` consumer mid-value, diverging from hook_get_field's $()-capture. Fail-open: python3
# absent / malformed JSON / non-object root → every field degrades to empty, matching N sequential
# hook_get_field calls.
# Args: $1=json_input; $2..=top-level field names.
# Consume with one `IFS= read -r -d '' var` per field, e.g.:
#   { IFS= read -r -d '' a; IFS= read -r -d '' b; } < <(hook_get_fields "${input}" a b)
hook_get_fields() {
  local input="${1}" _f
  local -a _vals=()
  shift
  if [[ "$#" -eq 0 ]]; then
    return 0
  fi
  # all fields from the snapshot or none: a partial answer would misalign the records
  # shellcheck disable=SC2310  # predicates: status 1 is the parse-it-here branch
  if _hook_snapshot_open "${input}"; then
    for _f in "$@"; do
      _hook_snapshot_lookup f "${_f}" || break
      _vals+=("${_HOOK_SNAP_VAL}")
    done
    if [[ "${#_vals[@]}" -eq "$#" ]]; then
      printf '%s\0' "${_vals[@]}"
      return 0
    fi
  fi
  printf '%s\n' "${input}" \
    | python3 -I -S -c '
import sys, json
sys.stdout.reconfigure(errors="backslashreplace")
try:
    d = json.load(sys.stdin)
    if not isinstance(d, dict):
        d = {}
except Exception:
    d = {}
out = sys.stdout
for f in sys.argv[1:]:
    out.write(str(d.get(f, "")).rstrip("\n").replace("\x00", ""))
    out.write("\0")
' "$@" 2>/dev/null || {
    # python3 absent / hard failure → N empty NUL-terminated values (parity with N× hook_get_field).
    for _f in "$@"; do
      printf '\0'
    done
  }
}

# Single-pass extractor for top-level AND tool_input fields — one python3 start for what would
# otherwise be a mix of hook_get_field and hook_get_tool_input calls. A name of the form
# `tool_input.<key>` reads <key> from the tool_input object; any other name reads a top-level key.
# Per-field output is byte-identical to the separate call it replaces:
#   top-level  → hook_get_field:       str(value), missing → empty
#   tool_input → hook_get_tool_input:  str(value), missing key or tool_input absent → empty,
#                                      tool_input present but not an object → empty
# Trailing newlines and NUL bytes are stripped (mirrors the $() capture), then each value is
# NUL-terminated in argument order. stdout writes with errors="backslashreplace", like the separate
# calls: a character it cannot encode (a lone surrogate) keeps its backslash form instead of turning
# the value into "", which a pattern gate would read as allow. Each field is read under its own try,
# so one value that cannot be read is empty for THAT field only and the remaining fields keep their
# values and alignment. Fail-open: python3 absent / malformed JSON / non-object root → every field empty.
# Args: $1=json_input; $2..=field names.
# Consume with one `IFS= read -r -d '' var` per field, e.g.:
#   { IFS= read -r -d '' tool; IFS= read -r -d '' cmd; } < <(hook_get_input_fields "${in}" tool_name tool_input.command)
hook_get_input_fields() {
  local input="${1}" _f
  local -a _vals=()
  shift
  if [[ "$#" -eq 0 ]]; then
    return 0
  fi
  # all fields from the snapshot or none
  # shellcheck disable=SC2310  # predicates: status 1 is the parse-it-here branch
  if _hook_snapshot_open "${input}"; then
    for _f in "$@"; do
      # shellcheck disable=SC2292  # byte-exact prefix test, whatever nocasematch says
      if [ "${_f:0:11}" = "tool_input." ]; then
        _hook_snapshot_lookup t "${_f:11}" || break
      else
        _hook_snapshot_lookup f "${_f}" || break
      fi
      _vals+=("${_HOOK_SNAP_VAL}")
    done
    if [[ "${#_vals[@]}" -eq "$#" ]]; then
      printf '%s\0' "${_vals[@]}"
      return 0
    fi
  fi
  printf '%s\n' "${input}" \
    | python3 -I -S -c '
import sys, json
try:
    d = json.load(sys.stdin)
    if not isinstance(d, dict):
        d = {}
except Exception:
    d = {}
out = sys.stdout
out.reconfigure(errors="backslashreplace")
for f in sys.argv[1:]:
    try:
        if f.startswith("tool_input."):
            ti = d.get("tool_input", {})
            v = ti.get(f[len("tool_input."):], "") if isinstance(ti, dict) else ""
        else:
            v = d.get(f, "")
        s = str(v).rstrip("\n").replace("\x00", "")
    except Exception:
        s = ""
    out.write(s)
    out.write("\0")
' "$@" 2>/dev/null || {
    # python3 absent / hard failure → N empty NUL-terminated values.
    for _f in "$@"; do
      printf '\0'
    done
  }
}

# Escape a raw string for safe embedding as a JSON string value — pure-bash (Bash 3.2 ${//}),
# no jq/python dependency, so it is safe even in the python3-absent path (hook_require_python3
# emits an error PRECISELY when python3 is missing). Order matters: backslash FIRST, then the
# double-quote, then the control chars — every one of U+0001..U+001F, which JSON allows in a string
# only escaped. Args: $1=raw · stdout: escaped body (no quotes).
_hook_json_escape() {
  local s="${1}" code hex char
  # backslash FIRST (must precede the quote pass), then the double-quote, then common control chars.
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  # the rest of the control range, only when one is present ([:cntrl:] also holds DEL, which JSON
  # takes raw: the loop leaves it)
  if [[ "${s}" == *[[:cntrl:]]* ]]; then
    for ((code = 1; code < 32; code++)); do
      printf -v hex '%02x' "${code}"
      printf -v char '%b' "\\x${hex}"
      s="${s//${char}/\\u00${hex}}"
    done
  fi
  printf '%s' "${s}"
}

# True when $1 is a flat JSON object as a JSON parser reads one — {} or "key":value pairs whose
# values are numbers, true, false, null or strings. A string holds no raw quote, backslash or control
# character, and a backslash opens only a JSON escape (\" \\ \/ \b \f \n \r \t \uXXXX); a number has no
# leading zero; the space between tokens is JSON's own four characters. Exponent numbers and nested
# values are valid JSON this refuses: the caller wraps what it cannot check.
# Pure bash (the jq-absent fallback uses it).
_hook_ctx_is_flat_object() {
  local ws=$'[ \t\n\r]*'
  local str='"([^"\\[:cntrl:]]|\\(["\\/bfnrt]|u[0-9a-fA-F]{4}))*"'
  local val="(${str}|-?(0|[1-9][0-9]*)(\.[0-9]+)?|true|false|null)"
  local pair="${str}${ws}:${ws}${val}"
  local re="^\{${ws}(${pair}(${ws},${ws}${pair})*)?${ws}\}$"
  [[ "${1}" =~ ${re} ]]
}

# Emit a structured JSON error object to stderr.
# Args: $1=error_code $2=severity $3=message
#       $4=suggestion (optional) $5=context_json (optional, default "{}")
# DF-21: message/suggestion are free text — a raw printf %s embed of a value carrying a " or \
# produced MALFORMED JSON. Build via jq (full JSON-correct escaping); on jq absent, or a jq that
# cannot build the line (too old for --args, an argument past the exec limit), fall back to the
# pure-bash escaper so the object stays valid.
# The context is checked here, at run time, for every caller: it is carried as given only when it is
# a JSON object. A fifth argument that is anything else is kept as text under context.raw, and a
# call with more than five arguments (one written for another signature, whose fields are then
# shifted) keeps its fifth under context.raw and the rest under context.extra_arguments — nothing a
# caller passed is dropped, and a shifted call shows in its own error line.
# Returns 0 whatever the write did: the caller's exit code comes from its path (_hook_emit_line).
hook_emit_error() {
  local hook_name code="${1}" severity="${2}" message="${3}"
  local suggestion="${4:-}" ctx="${5:-"{}"}"
  local -a extra=()
  if (($# > 5)); then
    extra=("${@:6}")
  fi
  # ${0} = executed-hook identity at any call depth (hooks are executed, never sourced).
  # A fixed BASH_SOURCE index misnames wrapper-path callers (emit_error / hook_require_python3) as the library; bash 3.2 has no negative index.
  hook_name="$(basename "${0}" .sh)"
  if command -v jq >/dev/null 2>&1; then
    local _json
    if _json="$(jq -cn \
      --arg hook "${hook_name}" --arg code "${code}" --arg severity "${severity}" \
      --arg message "${message}" --arg suggestion "${suggestion}" --arg raw "${ctx}" \
      '($raw | try fromjson catch null) as $parsed
       | ($ARGS.positional | length) as $extra
       | (if $extra == 0 and ($parsed | type) == "object" then $parsed
          elif $extra == 0 then {raw: $raw}
          else {raw: $raw, extra_arguments: $ARGS.positional} end) as $context
       | {hook:$hook,error_code:$code,severity:$severity,message:$message,suggestion:$suggestion,context:$context}' \
      --args ${extra[@]+"${extra[@]}"} 2>/dev/null)"; then
      _hook_emit_line "${_json}"
      return 0
    fi
  fi
  local e_hook e_code e_sev e_msg e_sug e_ctx line item
  e_hook="$(_hook_json_escape "${hook_name}")"
  e_code="$(_hook_json_escape "${code}")"
  e_sev="$(_hook_json_escape "${severity}")"
  e_msg="$(_hook_json_escape "${message}")"
  e_sug="$(_hook_json_escape "${suggestion}")"
  # Without jq, ctx cannot be fully parsed, so it is spliced in only when it is a flat object whose
  # string values are properly escaped (_hook_ctx_is_flat_object). Anything else, e.g. a ctx built
  # from a value with a bare quote in it, would close the object early and add or override top-level
  # keys (a later duplicate "severity" wins in most readers); it is kept as an escaped string under
  # context.raw instead, so the line is always valid JSON with one set of top-level keys.
  local is_flat=0
  # shellcheck disable=SC2310  # a predicate — its status 1 is the wrap branch
  if _hook_ctx_is_flat_object "${ctx}"; then
    is_flat=1
  fi
  e_ctx="${ctx}"
  if ((${#extra[@]} > 0)); then
    e_ctx="{\"raw\":\"$(_hook_json_escape "${ctx}")\",\"extra_arguments\":["
    for item in "${extra[@]}"; do
      e_ctx+="\"$(_hook_json_escape "${item}")\","
    done
    e_ctx="${e_ctx%,}]}"
  elif ((is_flat == 0)); then
    e_ctx="{\"raw\":\"$(_hook_json_escape "${ctx}")\"}"
  fi
  printf -v line '{"hook":"%s","error_code":"%s","severity":"%s","message":"%s","suggestion":"%s","context":%s}' \
    "${e_hook}" "${e_code}" "${e_sev}" "${e_msg}" "${e_sug}" "${e_ctx}"
  _hook_emit_line "${line}"
}

# Write one line to stderr in a subshell, status ignored. The subshell owns no child → no SIGCHLD
# can interrupt the write (bash 3.2 EINTR) → a blocked write still lands once and never decides
# the caller's exit. Retry is wrong: a held short write is flushed later and prints twice.
_hook_emit_line() {
  (printf '%s\n' "${1}") >&2 || true
}

# Log a diagnostic message to stderr with the caller's hook name.
# Args: $1=message
hook_log() {
  local hook_name
  hook_name="$(basename "${BASH_SOURCE[1]:-${0}}" .sh)"
  printf '%s\n' "[${hook_name}] ${1}" >&2
}

# Check whether the hook is running in a subagent context.
# An unreadable envelope (python3 absent or failing, malformed JSON, non-object root) is not an absent
# agent_id: hook_get_field's empty would read it as main session → a main-session-only block on a misread.
# Args: $1=json_input
# Returns: 1 only when a readable object's agent_id is absent or empty (main session), else 0
hook_is_subagent() {
  local origin
  # shellcheck disable=SC2310  # predicates: status 1 is the parse-it-here branch
  if _hook_snapshot_open "${1}" && _hook_snapshot_lookup f agent_id; then
    [[ -n "${_HOOK_SNAP_VAL}" ]]
    return
  fi
  # `|| true` inside the $() → a failed read never reaches a caller's inherited ERR trap (set -E).
  origin="$(printf '%s\n' "${1}" | python3 -I -S -c '
import sys, json
sys.stdout.reconfigure(errors="backslashreplace")
d = json.load(sys.stdin)
print("subagent" if str(d.get("agent_id", "")).rstrip("\n").replace("\x00", "") else "main")
' 2>/dev/null || true)"
  [[ "${origin}" != "main" ]]
}

# Readable-envelope predicate for the fail-closed gates: 0 when $1 parses as a JSON object, 1 for
# malformed JSON, a non-object root or a missing python3. The extractors above turn any parse failure
# into an empty value, which a pattern gate would read as "no command" and allow.
# Args: $1=json_input
hook_input_parses() {
  # a snapshot is written only for a payload that parsed as an object
  # shellcheck disable=SC2310  # predicate: status 1 is the parse-it-here branch
  if _hook_snapshot_open "${1}"; then
    return 0
  fi
  printf '%s\n' "${1}" | python3 -I -S -c '
import sys, json
try:
    sys.exit(0 if isinstance(json.load(sys.stdin), dict) else 1)
except Exception:
    sys.exit(1)
' 2>/dev/null
}

# Fail-closed python3 precondition guard — SECURITY hooks ONLY.
# WHY: hook_get_field/hook_get_tool_input degrade to empty when python3 is absent
# (trailing `2>/dev/null || printf ""`) → silently disarms a fail-open security gate
# (empty CONTENT = no match = allow); a security hook MUST fail CLOSED. Opt-in is
# per-hook — the caller set is derivable via
# `grep -l hook_require_python3 hooks/*.sh | grep -v hook-utils.sh`; the -v excludes THIS
# file, which the grep would otherwise self-match as a "caller" for defining the function;
# fail-soft extraction for every other hook is unchanged.
# Args: $1=block_code · $2=message. On python3 absent → emit_error(block) + exit 2.
hook_require_python3() {
  local code="${1}" message="${2}"
  command -v python3 >/dev/null 2>&1 && return 0
  emit_error "${code}" "block" "${message}" \
    "Install python3 (required for hook input parsing) and retry" \
    "{\"missing\":\"python3\"}"
  exit 2
}

# Degenerate-empty hook envelope predicate — the canonical "nothing to guard" set, owned once
# so every hook classifies the same literals. Args: $1=raw stdin · returns 0 when empty
# ("" / "{}" / "{ }"), 1 otherwise.
hook_input_is_empty() {
  case "${1}" in
    "" | "{}" | "{ }") return 0 ;;
    *) return 1 ;;
  esac
}

# Fail-closed python3 precondition, gated on there being real input to guard: empty
# stdin ("" / "{}" / "{ }") keeps the fail-open exit-0 contract (nothing to guard),
# any other input delegates to hook_require_python3 (block + exit 2 on absence).
# Args: $1=hook_input · $2=block_code · $3=message.
hook_require_python3_unless_empty() {
  local input="${1}" code="${2}" message="${3}"
  if hook_input_is_empty "${input}"; then
    return 0
  fi
  hook_require_python3 "${code}" "${message}"
}

# Normalize a POSIX path by collapsing "." and ".." segments without touching the
# filesystem (the target may not exist yet). Traversal-safety: "hooks/../x" resolves
# to "x", so a protected prefix cannot be dodged — and a protected segment cannot be
# forged — via "..". A leading "~" / "~/" expands to ${HOME} at entry — envelope paths
# arrive verbatim (never shell-expanded), so a tilde form would dodge callers'
# ${HOME}-anchored match arms. "~user" stays literal (no portable resolution on stock
# Bash 3.2); a post-collapse "~" segment is NOT re-expanded. Args: $1 = path.
# Echoes the normalized path.
hook_normalize_path() {
  local path="${1}" seg
  # SC2088 false positive: the '~/'* pattern DETECTS a literal leading ~/ to expand it
  # ourselves — not a tilde meant for shell expansion (precedent: _cbg_classify_entry).
  # shellcheck disable=SC2088
  if [[ "${path}" == '~' && -n "${HOME:-}" ]]; then
    path="${HOME}"
  elif [[ "${path}" == '~/'* && -n "${HOME:-}" ]]; then
    path="${HOME}/${path#\~/}"
  fi
  local -a out=()
  local lead=""
  [[ "${path}" == /* ]] && lead="/"
  local saved_ifs="${IFS}" glob_was_off=0
  [[ $- == *f* ]] && glob_was_off=1
  # Word-split on "/" intentionally to walk each segment, with globbing OFF: a segment such as
  # "*" or "[mz]*" must stay literal, never expand against the hook's working directory (which
  # could forge a "memory" segment or drop a ".."). `local -` is bash 4.4+, so restore by hand.
  set -f
  IFS='/'
  # shellcheck disable=SC2206
  local -a parts=(${path})
  IFS="${saved_ifs}"
  [[ "${glob_was_off}" -eq 1 ]] || set +f
  # ${arr[@]+"${arr[@]}"} guards empty-array expansion under set -u on bash 3.2.
  for seg in ${parts[@]+"${parts[@]}"}; do
    case "${seg}" in
      "" | ".") : ;;
      "..")
        # Pop the last real segment (do not pop past root / a leading "..").
        if [[ ${#out[@]} -gt 0 && "${out[${#out[@]} - 1]}" != ".." ]]; then
          unset 'out[${#out[@]}-1]'
          out=(${out[@]+"${out[@]}"})
        elif [[ -z "${lead}" ]]; then
          out+=("..")
        fi
        ;;
      *) out+=("${seg}") ;;
    esac
  done
  local joined=""
  if [[ ${#out[@]} -gt 0 ]]; then
    local saved_ifs2="${IFS}"
    IFS='/'
    joined="${out[*]}"
    IFS="${saved_ifs2}"
  fi
  printf '%s\n' "${lead}${joined}"
}

# Allowlist-transform an external identifier to a path-safe single segment.
# WHY: LLM01 path-traversal defense — external payload (agent_id / agent_type) interpolated into a
# filesystem path must be reduced to [A-Za-z0-9_-] so "../" and other traversal bytes cannot escape.
# Callers keep their own empty-result fail-open guard (a fully-stripped value returns empty here).
# Args: $1=raw_identifier · stdout: sanitized segment (may be empty).
hook_path_safe_key() { printf '%s' "${1}" | tr -cd 'A-Za-z0-9_-'; }

# Join all arguments into a single `|`-separated string — used to fold a pattern array into one ERE
# alternation (top-level `|` is lowest precedence, so each pattern's internal groups stay intact).
# Args: $@=strings · stdout: the joined string (no trailing newline).
hook_join_alt() {
  local IFS='|'
  printf '%s' "$*"
}

# A command text with each backslash line break joined as the shell joins it: grep and sed read line by line, so
# no pattern sees both halves of a split command. The shell joins no comment's line to the command below it, and not
# every # opens a comment (one may stand in quotes) → a caller judges the typed text beside the joined one.
# awk, not ${1//…}: bash 3.2 takes minutes to replace a thousand line breaks.
# Args: $1=command text, $2=1 leaves a line with a word-initial # alone (default 0) · stdout: the joined text ·
# non-zero when the join failed.
hook_join_continued_lines() {
  printf '%s' "${1}" | LC_ALL=C awk -v skip="${2:-0}" \
    '{ ORS = !(skip && /(^|[[:space:];&|()])#/) && sub(/\\$/, "") ? "" : RS } 1' 2>/dev/null
}

# The lines a command hands to a shell, to eval or to watch, those inside such a line included: a guard that matches
# text reads a command there with its own quotes and its own start and end, as it reads a bare one.
# Read by lib/process_listing.py, whose head names what its reading does not see and what its status says. A variable the
# outer shell fills in stays as written, a substitution stands as $().
# Args: $1=command text, $2=name of a variable, optional: leaves out the lines whose shell is given a value for it ·
# stdout: the lines, each once it is read, with an empty line behind it, so that a last backslash draws no other line onto
# its own; nothing where the command shows them as its shell reads them, or has none.
# Non-zero when they were not all read to their end; those read until then stand on stdout, and the status in
# shell-lines.log → a caller judges the command as typed first, so that no reading can take from that verdict.
hook_get_shell_lines() {
  local rc=0
  # no quote and no backslash → every such line stands in the command as it is, and no interpreter is started
  [[ "${1}" == *[\"\'\\]* ]] || return 0
  # shellcheck disable=SC2310  # a predicate
  _hook_names_line_starter "${1}" || return 0
  # the group's own 2>: a reader stopped by its time limit is reported by the shell, not by python3
  {
    printf '%s' "${1}" | python3 -I -S "${BASH_SOURCE[0]%/*}/lib/process_listing.py" shell-lines ${2:+"${2}"}
  } 2>/dev/null || rc=$?
  ((rc == 0)) || _hook_put_unread_record "${rc}"
  return "${rc}"
}

# lib/process_listing.py → LINE_STARTERS, which a test holds equal to this list.
HOOK_LINE_STARTERS='sh bash zsh dash ksh watch eval ssh su runuser flock script env'

# Whether a command text can hold the name of a program that hands a line to a shell, as a word or the last part of a
# path. Looser than the reader: quotes, backslashes, line breaks and a $ inside a name do not hide it.
# The C locale: in any other one a byte that is no character ends the search without a match. Args: $1=command text
_hook_names_line_starter() {
  # no \' in the $'…': the scope walk of autoagent/test/test_aa_scope_coverage.py would end the quote there
  local LC_ALL=C IFS=' ' cut="['\"\\\$"$'\n'"]*" name names="" letters i
  for name in ${HOOK_LINE_STARTERS}; do
    letters="${name:0:1}"
    for ((i = 1; i < ${#name}; i++)); do letters+="${cut}${name:i:1}"; done
    names+="${names:+|}${letters}"
  done
  [[ "${1}" =~ (^|[^A-Za-z0-9_.-])(${names})([^A-Za-z0-9_.-]|$) ]]
}

# One line per incomplete reading of hook_get_shell_lines: time, guard and the reader's status, no part of the command.
# A record that cannot be written changes no verdict. Args: $1=exit status of the reader
# ponytail: grows while a reader stays broken, and by a line per guard (status 65) for a command with a text that
# cannot be split; rotate it once something reads it
_hook_put_unread_record() {
  local guard="${0##*/}" stamp
  stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)" || stamp=unknown-time
  mkdir -p -- "${HOOK_LOG_DIR}" 2>/dev/null || return 0
  (printf '%s guard=%s status=%s\n' "${stamp}" "${guard%.sh}" "${1}") 2>/dev/null >>"${HOOK_LOG_DIR}/shell-lines.log" || true
}

# ERE of what may follow a `.` that is a command's whole last word: the line's end or a ; & | < > at once or after a
# space; a comment or a numbered redirection only after a space, as .# and .2 are path names.
# shellcheck disable=SC2034  # read by the command guards that source this file
HOOK_DOT_END_ERE='(\s*([;&|<>]|$)|\s+(#|[0-9]+[<>]))'

# DEV-mode [SIZE-EST] form every gate remediation teaches → one spelling for authors; units= stays
# optional to the parser below (skills/glass-atrium-ops-delegation-contracts/references/delegation-size-discipline.md).
# shellcheck disable=SC2034  # read by the gates that source this file
HOOK_SIZE_EST_FORM='[SIZE-EST] units=N bundles=N tool_uses~=N — <1-line reason>'

# Largest units= value across the [SIZE-EST] lines of $1, read after the token only; nothing when no
# token line carries the key. Here-string input — no pipe, so the reader's early stop races no writer.
# Shared by the manual and workflow verification gates → one parser of the optional key.
hook_get_size_est_units() {
  awk '(i = index($0, "[SIZE-EST]")) {
    rest = substr($0, i + 10)
    if (match(rest, /(^|[ \t])units=[0-9]+/)) {
      hit = substr(rest, RSTART, RLENGTH)
      sub(/.*units=/, "", hit)
      if (!found || hit + 0 > max + 0) { max = hit; found = 1 }
    }
  }
  END { if (found) print max }' <<<"${1}" 2>/dev/null || true
}

# One-work-unit advice for a units= count ($1) above 1; nothing for 1 or a non-number. The caller
# prefixes its hook tag and the spawn it names.
hook_get_multi_unit_advice() {
  [[ "${1}" =~ ^[0-9]+$ ]] || return 0
  ((10#${1} > 1)) || return 0
  printf 'carries units=%s work-units — one work-unit per DEV spawn is the default, so split it unless every unit is tiny: tiny units (one file each, no test change) may share a spawn while its [SIZE-EST] stays under the split triggers (skills/glass-atrium-ops-orchestrator-role.md → Spawn Granularity). Advisory only — a prompt to check, not an error.' "${1}"
}

# Tools that read what they are given and write no file by it, for a hook that lets a command pass because it only reads:
# block-owner-impersonation.sh → is_plain_read, advisory-subagent-budget.sh → compute_signature. A tool added here passes
# in both. What makes one of them write or run something all the same (an option of find or rg) each reader judges itself.
# A blank stands on both sides of every name.
# shellcheck disable=SC2034  # read by those hooks
readonly READ_ONLY_TOOLS=' cat grep egrep fgrep rg ls head tail wc nl stat file diff cmp cut tr od strings jq sha256sum shasum md5sum md5 readlink realpath basename dirname test [ cd pwd true echo printf find '

# Runtime log/data roots — HOME-anchored (GA_DATA_ROOT override), DECOUPLED from the install-tree GA_ROOT,
# which is unset in the CLI-fired-hook + launchd-daemon contexts these consumers run in. Python twin:
# hooks/ga_paths.py. Default-only change: an exported GA_DATA_ROOT still redirects both roots.
HOOK_LOG_DIR="${GA_DATA_ROOT:-${HOME}/.glass-atrium}/logs"
HOOK_DATA_DIR="${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data"
# One file per running subagent of any session and profile (agent-tracker.sh: SubagentStart writes,
# SubagentStop removes), holding what the start event says of the agent (hook_set_live_child_marker).
# A truncated agent fires no SubagentStop → a marker older than the TTL, or from before the last boot, counts
# as dead, not running.
LIVE_CHILD_DIR="${HOOK_DATA_DIR}/live-children"
LIVE_CHILD_TTL_MIN=360
# A marker from before the last boot names an agent the restart cut off: the clean-up keeps it this long.
LIVE_CHILD_CUT_KEEP_MIN=10080
# What the marker of an ended agent said, kept this long: past the time limit of the stop's other hook, which can
# still send the agent back to work (lib/open-stop.sh → create_send_back). Never counted as live.
ENDED_CHILD_DIR="${HOOK_DATA_DIR}/ended-children"
# shellcheck disable=SC2034  # read by agent-tracker.sh
ENDED_CHILD_KEEP_MIN=60
# The open stops of teammates: marks, send-back state and named commands (lib/open-stop.sh). A mark older
# than LIVE_CHILD_TTL_MIN is no longer listed.
# shellcheck disable=SC2034  # read by the hooks that source lib/open-stop.sh
OPEN_STOP_DIR="${HOOK_DATA_DIR}/open-stops"

# The shape a trust file is read in and the reader of the recorded port. A missing lib leaves both undefined: the
# lookup below then asks the default port, and no trust list is read.
if [[ -r "${BASH_SOURCE[0]%/*}/lib/monitor-port-pin.sh" ]]; then
  # shellcheck source-path=SCRIPTDIR source=lib/monitor-port-pin.sh
  source "${BASH_SOURCE[0]%/*}/lib/monitor-port-pin.sh"
fi
# Monitor port the secret-scan approval lookup asks (validate-secret-scan.sh): the install-time pin
# (scripts/render-monitor-env.sh writes it; the delegation gate refuses agent writes to it) where
# lib/monitor-port-pin.sh reads one from it, else the shipped default port.
# Host is fixed too: queue_send only ever dials 127.0.0.1.
HOOK_MONITOR_PORT_PIN="${HOOK_DATA_DIR}/monitor-port.pin"
HOOK_DEFAULT_MONITOR_PORT=16145
# Integrity verdict dir (lib/ga-doctor.sh set_integrity_verdict writes it; inject-session-context.sh reads it).
# The delegation gate refuses agent writes into it and block-owner-impersonation.sh refuses shell commands
# that name it, so an agent cannot rewrite or re-date the reference the session-start line compares with.
HOOK_INTEGRITY_DIR="${HOOK_DATA_DIR}/integrity"
hook_approval_port() {
  # shellcheck disable=SC2310  # status 1 is the default-port branch
  hook_get_pinned_port "${HOOK_MONITOR_PORT_PIN}" 2>/dev/null || printf '%s\n' "${HOOK_DEFAULT_MONITOR_PORT}"
}

# Prints the git top-level of the file $1, looked up from the file's own directory; nothing outside a
# repository. A top-level that does not hold that directory counts as none: a repository's config
# (core.worktree) or an exported GIT_WORK_TREE can name any folder, a trusted one included.
hook_get_project_root() {
  local answer
  answer="$(git -C "$(dirname -- "${1}")" rev-parse --is-inside-work-tree --show-toplevel 2>/dev/null || true)"
  [[ "${answer}" != true$'\n'* ]] || printf '%s\n' "${answer#*$'\n'}"
}

# Project tool trust for the formatter and typecheck hooks. A repository's node_modules/.bin
# binary, and a formatter that loads the repository's own config file, both run code the
# repository ships, outside the permission layer. Off by default: GA_HOOK_PROJECT_TOOLS=1 trusts
# every project; otherwise the project's physical root must be listed, one absolute path per
# line, in HOOK_PROJECT_TOOLS_TRUST. The list is read under the port pin's conditions (a regular file
# this user owns that group and others cannot write); the delegation gate refuses agent writes to it
# and block-owner-impersonation.sh refuses shell commands that spell its name. That row reads
# spellings only (see its header for which): the agent's shell runs as this user, so a command the
# row does not read can still add a line and keep the file's owner and mode. The list keeps a
# repository the user never listed out of these hooks against an agent that is not trying to get in;
# it is not a boundary against one that is.
# Args: $1=project root · returns 0 when trusted, 1 when not (no list, or the root is not in it),
# 2 when a list is there but not read (HOOK_PROJECT_TOOLS_LIST_RULE names the shape that is read).
HOOK_PROJECT_TOOLS_TRUST="${HOOK_DATA_DIR}/trusted-project-tools"
# shellcheck disable=SC2034  # read by the post-edit hooks that source this file
HOOK_PROJECT_TOOLS_LIST_RULE="a regular file, not a link, that you own and that group and others cannot write"
hook_project_tools_trusted() {
  local root="${1:-}" phys line
  [[ -n "${root}" && -d "${root}" ]] || return 1
  [[ "${GA_HOOK_PROJECT_TOOLS:-0}" == "1" ]] && return 0
  phys="$(cd -P -- "${root}" 2>/dev/null && pwd -P)" || return 1
  [[ -e "${HOOK_PROJECT_TOOLS_TRUST}" || -L "${HOOK_PROJECT_TOOLS_TRUST}" ]] || return 1
  # shellcheck disable=SC2310  # predicate: status 1 is the list-not-read answer
  hook_owner_only_file "${HOOK_PROJECT_TOOLS_TRUST}" && [[ -r "${HOOK_PROJECT_TOOLS_TRUST}" ]] || return 2
  while IFS= read -r line || [[ -n "${line}" ]]; do
    [[ -n "${line}" && "${line}" == "${phys}" ]] && return 0
  done <"${HOOK_PROJECT_TOOLS_TRUST}"
  return 1
}

# Writes the live-child marker of one agent; a non-zero status means no marker. With no body, a marker that
# exists keeps what it holds and only its time is renewed; one that is gone takes up what agent-tracker.sh kept
# of it, its first start time included; else it is empty, an agent nothing is known of.
# Args: $1=marker key, $2=body, one key=value line each: type, name, session, project, transcript, started
# (agent-tracker.sh writes it; lib/machine-state.sh → machine_get_agents reads it).
hook_set_live_child_marker() {
  local marker="${LIVE_CHILD_DIR}/${1}"
  mkdir -p "${LIVE_CHILD_DIR}" 2>/dev/null || return
  if [[ -n "${2:-}" ]]; then
    printf '%s\n' "${2}" >"${marker}"
  else
    [[ -s "${marker}" ]] || mv -f -- "${ENDED_CHILD_DIR}/${1}" "${marker}" 2>/dev/null || true
    touch -- "${marker}"
  fi
}

# The last boot as find reads a date; for no number a date before every marker. Args: $1=epoch seconds
_hook_get_boot_date() {
  if [[ "${1:-}" =~ ^[0-9]+$ ]]; then
    date -r "${1}" '+%Y-%m-%d %H:%M:%S' 2>/dev/null && return
    date -d "@${1}" '+%Y-%m-%d %H:%M:%S' 2>/dev/null && return
  fi
  printf '2000-01-01 00:00:00\n'
}

# The three readers below take the last boot from their caller (lib/machine-state.sh → machine_get_boot), so this
# file loads no other for it. Without one no marker counts as older than the boot, and age alone decides.

# Paths of the live agents' markers, one a line: younger than LIVE_CHILD_TTL_MIN and than the last boot.
# Nothing with no store; rc 1 = the store cannot be read. Args: $1=last boot, epoch seconds
hook_find_live_children() {
  local boot
  [[ -d "${LIVE_CHILD_DIR}" ]] || return 0
  boot="$(_hook_get_boot_date "${1:-}")"
  find "${LIVE_CHILD_DIR}" -type f -mmin "-${LIVE_CHILD_TTL_MIN}" -newermt "${boot}" 2>/dev/null || return 1
}

# Paths of the markers the clean-up may remove, NUL after each: past LIVE_CHILD_TTL_MIN, and those from
# before the last boot only past LIVE_CHILD_CUT_KEEP_MIN. Args: $1=last boot, epoch seconds
hook_find_stale_live_children() {
  local boot
  boot="$(_hook_get_boot_date "${1:-}")"
  find "${LIVE_CHILD_DIR}" -type f -mmin "+${LIVE_CHILD_TTL_MIN}" \
    \( -newermt "${boot}" -o -mmin "+${LIVE_CHILD_CUT_KEEP_MIN}" \) -print0 2>/dev/null || true
}

# Live agents = markers hook_find_live_children lists; 0 with no store; rc 1 = the store cannot be read.
# Args: $1=last boot, epoch seconds
hook_get_live_child_count() {
  local listing line count=0
  # shellcheck disable=SC2310  # its status 1 is passed on
  listing="$(hook_find_live_children "${1:-}")" || return 1
  while IFS= read -r line; do
    [[ -z "${line}" ]] || count=$((count + 1))
  done <<<"${listing}"
  printf '%s\n' "${count}"
}

# Alias of hook_emit_error. Every argument is passed on, so a call with more than five reaches the
# check there.
emit_error() {
  hook_emit_error "$@"
}

# Model-facing advisory channel. Claude never sees stderr from a hook that exits 0, so an advisory that
# should reach the model is also returned as stdout hookSpecificOutput.additionalContext, which the host
# delivers next to the tool result on PreToolUse and PostToolUse (code.claude.com/docs/en/hooks → "Add
# context for Claude"). The stderr line stays for the user's debug log. Notes collect per process and
# hook_flush_advisory prints ONE object, because stdout must hold nothing but that object.
HOOK_ADVISORY_CONTEXT=""

# Args: $1=note text (factual wording; the host caps one hook's context at 10,000 characters).
hook_add_advisory() {
  if [[ -n "${HOOK_ADVISORY_CONTEXT}" ]]; then
    HOOK_ADVISORY_CONTEXT+=$'\n'
  fi
  HOOK_ADVISORY_CONTEXT+="${1}"
}

# Args: $1=hookEventName. Prints nothing when no note was added, and clears the notes once printed.
# Exit-0 paths only: at exit 2 the stderr reason is the model-visible text, and a stdout object would
# change which text the host shows.
hook_flush_advisory() {
  local event="${1}" json=""
  [[ -n "${HOOK_ADVISORY_CONTEXT}" ]] || return 0
  if command -v jq >/dev/null 2>&1; then
    json="$(jq -cn --arg e "${event}" --arg c "${HOOK_ADVISORY_CONTEXT}" \
      '{hookSpecificOutput:{hookEventName:$e,additionalContext:$c}}' 2>/dev/null || true)"
  fi
  if [[ -z "${json}" ]]; then
    printf -v json '{"hookSpecificOutput":{"hookEventName":"%s","additionalContext":"%s"}}' \
      "$(_hook_json_escape "${event}")" "$(_hook_json_escape "${HOOK_ADVISORY_CONTEXT}")"
  fi
  HOOK_ADVISORY_CONTEXT=""
  (printf '%s\n' "${json}") || true
}

# EXIT-trap form for hooks with many exit points: `trap '_hook_flush_advisory_on_exit PreToolUse' EXIT`.
# Flushes only when the hook is exiting 0. The shell keeps the status passed to `exit` after an EXIT
# trap that does not itself call exit, so this returns 0: a non-zero return would trip a caller's
# inherited ERR trap (set -E), and a fail-open ERR trap would turn an exit-2 block into exit 0.
_hook_flush_advisory_on_exit() {
  local rc=$?
  if ((rc == 0)); then
    hook_flush_advisory "${1}" || true
  fi
  return 0
}

# Short-TTL single-integer read cache for best-effort advisory hooks. Optimization ONLY — lets a hook
# skip an expensive live source (a fresh DB connect) when the same value was read within the TTL.
# Read side. On a valid, fresh hit sets the global HOOK_CACHE_VALUE (the cached integer) and returns
# 0; ANY anomaly (unreadable / non-integer epoch-or-value / expired / future epoch / bad TTL) returns
# 1 → the caller MUST fall back to the live read (a real advisory value is never suppressed by a bad
# cache). Value domain is non-negative integers (token counts) — matching the advisory sources.
# The global-var return channel (not stdout) is deliberate: the caller invokes this DIRECTLY in an
# if-condition (`if hook_cache_read ...; then`), which disables set -e inside the function so the
# internal `return 1` miss paths never trip a caller's fail-open ERR trap — the same convention as
# scope_drift_read_cache (CACHED_* globals). A `$( )` capture would re-arm ERR in the subshell.
# File layout mirrors scope_drift_read_cache: line1=epoch, line2=value. Args: $1=cache_file $2=ttl_s.
hook_cache_read() {
  local cache_file="${1}" ttl="${2}"
  [[ -r "${cache_file}" ]] || return 1
  [[ "${ttl}" =~ ^[0-9]+$ ]] || return 1

  local cached_epoch cached_value now age
  {
    IFS= read -r cached_epoch || return 1
    IFS= read -r cached_value || return 1
  } <"${cache_file}"

  # Corrupt header/value (non-integer) → live read.
  [[ "${cached_epoch}" =~ ^[0-9]+$ ]] || return 1
  [[ "${cached_value}" =~ ^[0-9]+$ ]] || return 1

  # TTL freshness. A future epoch (clock skew) is treated as stale. Non-final-in-&&-list arithmetic,
  # so set -e/ERR ignore its false-exit (identical pattern to scope_drift_read_cache).
  now="$(date +%s)"
  [[ "${now}" =~ ^[0-9]+$ ]] || return 1
  ((now < cached_epoch)) && return 1
  age=$((now - cached_epoch))
  ((age > ttl)) && return 1

  # Cross-file return channel — consumed by the caller in the true-branch. SC2034: used elsewhere.
  # shellcheck disable=SC2034
  HOOK_CACHE_VALUE="${cached_value}"
  return 0
}

# Short-TTL cache — write side. Atomic temp+rename (same-FS). Best-effort: the caller swallows a
# non-zero return, so a write failure only forces a harmless live re-read next time. Prepends the
# current epoch as line 1, then one line per value in argument order; a multi-line value (e.g. a
# path list) MUST be the LAST arg so the read side's final slurp round-trips.
# Args: $1=cache_file  $2..=values (each its own line; last may be multi-line).
hook_cache_write() {
  local cache_file="${1}"
  shift
  local cache_dir tmp now v
  cache_dir="$(dirname "${cache_file}")"
  mkdir -p "${cache_dir}" || return 1
  now="$(date +%s)"
  tmp="${cache_file}.tmp.$$"
  if ! {
    printf '%s\n' "${now}"
    for v in "$@"; do
      printf '%s\n' "${v}"
    done
  } >"${tmp}"; then
    if ga_guard_path "${tmp}"; then rm -f -- "${tmp:?}"; fi
    return 1
  fi
  mv -f "${tmp}" "${cache_file}" || {
    if ga_guard_path "${tmp}"; then rm -f -- "${tmp:?}"; fi
    return 1
  }
  return 0
}

# Cached-or-live single-integer advisory read — the shared body of the two PreToolUse(Agent) advisory
# hooks (context-budget + spawn-cost), which differ only in env prefix, cache subdir, and live reader.
# A fresh within-TTL cache hit SKIPS the caller's expensive live source (psycopg import + connect); a
# miss/stale/unreadable/bypassed/error degrades to the live read (never suppresses the advisory, never
# fabricates a value). The stored + returned value is integer-normalized (non-digit bytes stripped,
# empty → 0) so a hit is byte-identical to the live path (verdict parity). Caching is disabled when the
# session key sanitizes to empty (no shared key) or <PREFIX>_CACHE_BYPASS is set. Per-hook config is
# resolved by ${!var} indirection (Bash 3.2-safe): <PREFIX>_CACHE_TTL (unset/non-integer → 10),
# <PREFIX>_CACHE_DIR (unset → HOOK_LOG_DIR/<default_subdir>), <PREFIX>_CACHE_BYPASS.
# live_fn MUST already be defined by the caller (dependency inversion) — it is dispatched as
# `live_fn <sid>` and must print the raw integer on stdout.
# Args: $1=env_prefix $2=default_cache_subdir $3=live_fn $4=session_id · stdout: the integer.
hook_cached_int_read() {
  local env_prefix="${1}" default_subdir="${2}" live_fn="${3}" sid="${4}"
  local ttl_var="${env_prefix}_CACHE_TTL" dir_var="${env_prefix}_CACHE_DIR"
  local bypass_var="${env_prefix}_CACHE_BYPASS"
  local ttl cache_dir cache_file safe_sid value

  ttl="${!ttl_var:-10}"
  [[ "${ttl}" =~ ^[0-9]+$ ]] || ttl=10
  safe_sid="$(hook_path_safe_key "${sid}")"
  cache_dir="${!dir_var:-${HOOK_LOG_DIR}/${default_subdir}}"
  cache_file=""
  [[ -n "${safe_sid}" ]] && cache_file="${cache_dir}/${safe_sid}.cache"

  # Cache hit → reuse (skips the caller's live source). Direct call in the if-condition (NOT $( )) so
  # set -e is disabled inside hook_cache_read → its miss `return 1` never trips a caller's fail-open ERR
  # trap; the hit value comes back via the global HOOK_CACHE_VALUE. Predicate call → SC2310.
  if [[ -n "${cache_file}" ]] && [[ -z "${!bypass_var:-}" ]]; then
    # shellcheck disable=SC2310
    if hook_cache_read "${cache_file}" "${ttl}"; then
      printf '%s\n' "${HOOK_CACHE_VALUE}"
      return 0
    fi
  fi

  # Live read + integer-normalize so the cached value equals the live value exactly.
  value="$("${live_fn}" "${sid}")"
  value="$(printf '%s' "${value}" | tr -cd '0-9')"
  [[ -z "${value}" ]] && value=0

  # Persist for subsequent same-session spawns (best-effort — a write failure only forces a re-read).
  if [[ -n "${cache_file}" ]]; then
    # shellcheck disable=SC2310
    hook_cache_write "${cache_file}" "${value}" || true
  fi

  printf '%s\n' "${value}"
  return 0
}
