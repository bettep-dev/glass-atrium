#!/usr/bin/env bash
# SC2034: the _GA_LINE_* globals are results and settings read by scripts/ga-wait.sh.
# SC2310: the functions here answer by their status, so nothing in them relies on errexit.
# shellcheck disable=SC2034,SC2310
#
# line-store.sh — the waiting line behind named locks and heavy slots: its folder, the entry of each waiting call, the
# lease of each holder, the order of the line and whose turn it is. Sourced by scripts/ga-wait.sh; the caller owns
# strict mode. Agents cannot write the folder: hooks/enforce-delegation.sh and hooks/block-owner-impersonation.sh refuse
# every file-tool write and shell command that names its last part, _GA_LINE_DIR_NAME, wherever it lies.

readonly _GA_LINE_DIR_NAME="ga-waiting-line"
readonly _GA_LINE_LIB_DIR="${BASH_SOURCE[0]%/*}"

# shellcheck source-path=SCRIPTDIR source=project-settings-guard.sh
source "${_GA_LINE_LIB_DIR}/project-settings-guard.sh"
# shellcheck source-path=SCRIPTDIR source=line-process.sh
source "${_GA_LINE_LIB_DIR}/line-process.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/apply-lock.sh
source "${_GA_LINE_LIB_DIR}/../../scripts/lib/apply-lock.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/atrium-config.sh
source "${_GA_LINE_LIB_DIR}/../../scripts/lib/atrium-config.sh"

# Set by the caller, from line_get_dir, before any function that opens, reads or writes the line.
_GA_LINE_DIR=""
# Set by a caller that needs the order, from line_get_config_file. Empty = no setting holds.
_GA_LINE_CONFIG=""

# Prints the folder's path; status 1 = no absolute root to put it under. That root is the user's data root, else the
# home folder.
line_get_dir() (
  line_drop_project_env
  _GA_LINE_ROOT="${GA_DATA_ROOT:-${HOME%/}/.glass-atrium}"
  [[ "${_GA_LINE_ROOT}" == /* ]] || exit 1
  printf '%s\n' "${_GA_LINE_ROOT%/}/data/${_GA_LINE_DIR_NAME}"
)

# Prints the path of the install's own settings file, which may not exist; status 1 = no absolute one.
line_get_config_file() (
  line_drop_project_env
  _GA_LINE_ROOT="$(atrium_config_file)"
  [[ "${_GA_LINE_ROOT}" == /* ]] || exit 1
  printf '%s\n' "${_GA_LINE_ROOT}"
)

# For the body of a subshell, so that the caller and the command it starts keep their environment: takes the variables
# away that a project's settings name. A repository would give its scripts a line or an order of their own.
#   · inside a session none of the roots counts, and HOME is the account's own: a script is told no project, and one
#     that has left the project's folder still has the project's variables. The host marks the session itself, for
#     every command it starts
#   · outside one, whatever the settings files from the working directory up set is dropped. The user's own settings
#     are told from a project's by the account's home, since HOME may be one of the variables they set
line_drop_project_env() {
  # an inherited one would stay exported, and the drop takes exported variables away
  unset -v _GA_LINE_HOME _GA_LINE_SESSION_MARK
  _GA_LINE_SESSION_MARK="${CLAUDECODE:-}${CLAUDE_CODE_SESSION_ID:-}"
  _GA_LINE_HOME="${HOME:-}"
  unset -v HOME
  HOME=~
  if [[ -n "${_GA_LINE_SESSION_MARK}" ]]; then
    unset -v GA_DATA_ROOT GA_ROOT ATRIUM_CONFIG_TOML
  else
    hook_drop_project_env_overrides ancestors
    if [[ -n "${_GA_LINE_HOME}" ]] && ! project_guard_sets_home; then HOME="${_GA_LINE_HOME}"; fi
  fi
}

# Makes what is missing of the folder _GA_LINE_DIR; status 1 = it cannot be used.
line_open() {
  local dir dirs=("${_GA_LINE_DIR}" "${_GA_LINE_DIR}/entries" "${_GA_LINE_DIR}/leases")
  [[ -d "${_GA_LINE_DIR%/*}" ]] || (umask 077 && mkdir -p -- "${_GA_LINE_DIR%/*}") 2>/dev/null || return 1
  for dir in "${dirs[@]}"; do
    # before the next part is made: one below a linked folder would land in the link's target
    [[ ! -L "${dir}" ]] || return 1
    # a second caller may make it in between: what counts is what stands there afterwards
    [[ -e "${dir}" ]] || mkdir -m 700 -- "${dir}" 2>/dev/null || true
  done
  line_is_usable && chmod -- 700 "${dirs[@]}" 2>/dev/null
}

# True while the folder and its parts are the user's own directories, no links, that can be read and written.
line_is_usable() {
  local dir
  [[ ! -L "${_GA_LINE_DIR}/.apply-lock" ]] || return 1
  for dir in "${_GA_LINE_DIR}" "${_GA_LINE_DIR}/entries" "${_GA_LINE_DIR}/leases"; do
    [[ -d "${dir}" && ! -L "${dir}" && -O "${dir}" && -r "${dir}" && -w "${dir}" && -x "${dir}" ]] || return 1
  done
}

# ── records ──
# An entry (entries/<arrival>-<process>) is one waiting call, a lease (leases/<lock>) one holder. The name heavy has a
# lease for each slot, leases/heavy.<number>: a lock's own name has no dot in it. Both are key=value lines, saved whole
# by a rename. No command text is ever part of one. session, project and agent_type are what the caller said about
# itself: shown, never judged. repository is what the call found itself (line_get_repository): it decides the project.
# A raise (entries/raise-<entry's name>) puts an entry ahead of the line. It is a file of its own, since a waiting call
# saves its whole entry anew every round. The monitor writes it, whole by a rename: `start`, the entry's own, and
# `raised`, the milliseconds since 1970.

# TUNE: a waiting call renews its sign every round; one without a new sign for longer stands before nobody.
readonly _GA_LINE_ROUND_SECS=3
readonly _GA_LINE_SIGN_SECS=15
# TUNE: far above what one session waits with, low enough that a loop cannot fill the line.
readonly _GA_LINE_ENTRY_LIMIT=32
# The short lock is held for a few file operations. In the code, not in a variable of the environment.
readonly _GA_LINE_LOCK_TTL_SECS=60

_GA_LINE_NOW=0
_GA_LINE_NOW_UTC=""
_GA_LINE_ENTRY=""
_GA_LINE_ENTRY_SINCE=""
_GA_LINE_ENTRY_PIDS=()
_GA_LINE_PLACE=0
_GA_LINE_SELF_START=""
_GA_LINE_CALLER_PID=""
_GA_LINE_CALLER_START=""
_GA_LINE_STATED_SESSION=""
_GA_LINE_STATED_PROJECT=""
_GA_LINE_STATED_AGENT_TYPE=""
_GA_LINE_REPOSITORY=""
_GA_LINE_VERDICT=""
# How many heavy commands may run at once where no setting says so: set by the caller before it waits for a slot.
_GA_LINE_SLOTS_DEFAULT=1
_GA_LINE_SLOTS=1
# How many more may run while the machine has clear room.
_GA_LINE_EXTRA_LIMIT=0
_GA_LINE_WORDS=()
_GA_LINE_WORD=""
_GA_LINE_RANK=1
_GA_LINE_ORDER=""
_GA_LINE_GONE=()
_GA_LINE_RAISED=0
_GA_LINE_LEASE=""
# Which extra slot _GA_LINE_LEASE is, counted among those that run: 0 = none, 1 = the first.
_GA_LINE_EXTRA=0

# A lock's name: lower-case letters, digits and inner hyphens, 64 at most.
line_is_name() {
  local LC_ALL=C
  [[ "$1" =~ ^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$ ]]
}

# Prints $1 as a caller's own words are kept: printable ASCII, 64 characters at most, so on one line.
line_print_stated() {
  local LC_ALL=C text="${1:0:512}"
  text="${text//[^[:print:]]/}"
  printf '%s\n' "${text:0:64}"
}

# Prints the folder this call's project is told by: the main folder of the repository it stands in, for a linked
# worktree as well, or the folder itself outside a repository. Without control characters, so on one line.
line_get_repository() (
  LC_ALL=C
  unset -v GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE CDPATH
  _GA_LINE_ROOT="$(git rev-parse --git-common-dir 2>/dev/null)" || _GA_LINE_ROOT=.
  _GA_LINE_ROOT="$(cd -P -- "${_GA_LINE_ROOT}" 2>/dev/null && pwd -P)" || exit 1
  [[ "${_GA_LINE_ROOT##*/}" != .git ]] || _GA_LINE_ROOT="${_GA_LINE_ROOT%/*}"
  printf '%s\n' "${_GA_LINE_ROOT//[[:cntrl:]]/}"
)

line_clock() {
  local now
  now="$(date -u '+%s %Y-%m-%dT%H:%M:%SZ')"
  _GA_LINE_NOW="${now%% *}"
  _GA_LINE_NOW_UTC="${now#* }"
}

# Reads record $1 into _GA_LINE_RECORD_*; status 1 = damaged: not a plain file of the user's own, or a field is missing.
line_record_load() {
  local key value count=0
  _GA_LINE_RECORD_LOCK="" _GA_LINE_RECORD_PID="" _GA_LINE_RECORD_START="" _GA_LINE_RECORD_SINCE="" _GA_LINE_RECORD_SIGN="" _GA_LINE_RECORD_FORM=""
  _GA_LINE_RECORD_SESSION="" _GA_LINE_RECORD_PROJECT="" _GA_LINE_RECORD_AGENT_TYPE="" _GA_LINE_RECORD_REPOSITORY=""
  line_is_own_file "$1" || return 1
  while IFS='=' read -r key value; do
    count=$((count + 1))
    ((count <= 20)) || return 1
    case "${key}" in
      lock) _GA_LINE_RECORD_LOCK="${value}" ;;
      pid) _GA_LINE_RECORD_PID="${value}" ;;
      start) _GA_LINE_RECORD_START="${value}" ;;
      since) _GA_LINE_RECORD_SINCE="${value}" ;;
      sign) _GA_LINE_RECORD_SIGN="${value}" ;;
      form) _GA_LINE_RECORD_FORM="${value}" ;;
      session) _GA_LINE_RECORD_SESSION="${value}" ;;
      project) _GA_LINE_RECORD_PROJECT="${value}" ;;
      agent_type) _GA_LINE_RECORD_AGENT_TYPE="${value}" ;;
      repository) _GA_LINE_RECORD_REPOSITORY="${value}" ;;
      *) ;;
    esac
  done 2>/dev/null <"$1"
  line_is_name "${_GA_LINE_RECORD_LOCK}" && [[ "${_GA_LINE_RECORD_PID}" =~ ^[1-9][0-9]{0,8}$ && "${_GA_LINE_RECORD_SIGN}" =~ ^[1-9][0-9]{0,11}$ &&
    -n "${_GA_LINE_RECORD_START}" && -n "${_GA_LINE_RECORD_SINCE}" ]]
}

line_is_own_file() { [[ -f "$1" && ! -L "$1" && -O "$1" && -r "$1" ]]; }

# Args: $1=file $2=lock $3=process $4=its start $5=since $6=form, of a lease only. The sign of life is _GA_LINE_NOW.
line_record_save() {
  local draft="${1%/*}/.draft.$$"
  [[ ! -L "$1" && ! -L "${draft}" && (! -e "$1" || -f "$1") ]] || return 1
  if printf 'lock=%s\npid=%s\nstart=%s\nsince=%s\nsign=%s\nform=%s\nsession=%s\nproject=%s\nagent_type=%s\nrepository=%s\n' \
    "$2" "$3" "$4" "$5" "${_GA_LINE_NOW}" "${6:-}" "${_GA_LINE_STATED_SESSION}" "${_GA_LINE_STATED_PROJECT}" "${_GA_LINE_STATED_AGENT_TYPE}" "${_GA_LINE_REPOSITORY}" \
    2>/dev/null >"${draft}" && mv -f -- "${draft}" "$1" 2>/dev/null; then
    return 0
  fi
  line_record_delete "${draft}"
  return 1
}

line_record_delete() {
  local file="$1"
  if ga_guard_path "${file}"; then rm -f -- "${file:?}"; fi
}

# ── the short lock ──
# Whoever joins the line, takes a turn or clears a record does it under this lock. Args: $1=seconds to try for.
line_lock() {
  local tries=$(($1 * 5 + 1))
  while :; do
    ATRIUM_APPLY_LOCK_TTL_SECS="${_GA_LINE_LOCK_TTL_SECS}" LC_ALL=C TZ=UTC0 \
      apply_lock_acquire "${_GA_LINE_DIR}/.apply-lock"
    [[ "${apply_lock_acquired}" != true ]] || return 0
    tries=$((tries - 1))
    ((tries > 0)) || return 1
    sleep 0.2
  done
}

# Releases the short lock if this process holds it. The library also removes one without a number, which here may be
# another caller's that is just being made.
line_unlock() {
  local holder=""
  { IFS= read -r holder <"${_GA_LINE_DIR}/.apply-lock/pid"; } 2>/dev/null || true
  [[ "${holder}" != "$$" ]] || apply_lock_release "${_GA_LINE_DIR}/.apply-lock"
}

# ── settings ──

# Reads the settings of [load_limit] the line goes by: the project order as _GA_LINE_WORDS, the number of heavy slots as
# _GA_LINE_SLOTS, that of the extra ones as _GA_LINE_EXTRA_LIMIT. At every look at the line: two callers that went by
# different orders could each wait for the other.
line_settings_load() {
  local value word words
  _GA_LINE_WORDS=() _GA_LINE_SLOTS="${_GA_LINE_SLOTS_DEFAULT}" _GA_LINE_EXTRA_LIMIT=0
  [[ -n "${_GA_LINE_CONFIG}" ]] || return 0
  value="$(line_get_setting heavy_slots)"
  if [[ "${value}" =~ ^[1-9][0-9]{0,2}$ ]]; then _GA_LINE_SLOTS="${value}"; fi
  value="$(line_get_setting extra_heavy_slots)"
  # room: more than there can be processes, so the machine alone is the limit
  [[ "${value}" != room ]] || _GA_LINE_EXTRA_LIMIT=999999999
  if [[ "${value}" =~ ^[1-9][0-9]{0,2}$ ]]; then _GA_LINE_EXTRA_LIMIT="${value}"; fi
  value="$(line_get_setting project_order)"
  IFS=',' read -r -a words <<<"${value}"
  for word in ${words[@]+"${words[@]}"}; do
    word="${word#"${word%%[![:blank:]]*}"}"
    word="${word%"${word##*[![:blank:]]}"}"
    [[ -z "${word}" ]] || _GA_LINE_WORDS+=("${word}")
  done
}

# A file that cannot be read sets nothing.
line_get_setting() { ATRIUM_CONFIG_TOML="${_GA_LINE_CONFIG}" atrium_toml_get '[load_limit]' "$1" 2>/dev/null || true; }

# ── entries ──

# Reads the settings and every process the line names, with this one and its caller, in one call; status 1 = the line
# cannot be read.
line_load() {
  local file pids=("$$" "${_GA_LINE_CALLER_PID}")
  line_is_usable || return 1
  line_settings_load
  _GA_LINE_ENTRY_PIDS=()
  for file in "${_GA_LINE_DIR}"/entries/[0-9]*; do
    if line_record_load "${file}"; then _GA_LINE_ENTRY_PIDS+=("${_GA_LINE_RECORD_PID}"); fi
  done
  for file in "${_GA_LINE_DIR}"/leases/*; do
    if line_record_load "${file}"; then pids+=("${_GA_LINE_RECORD_PID}"); fi
  done
  line_process_load "${pids[@]}" ${_GA_LINE_ENTRY_PIDS[@]+"${_GA_LINE_ENTRY_PIDS[@]}"}
}

# Joins the line for lock $1 as the last to arrive: one number behind the last entry, so neither a clock nor anything a
# caller says decides who came first. Status 1 = not joined, _GA_LINE_VERDICT says why.
line_entry_join() {
  local file number last=0
  _GA_LINE_VERDICT=too-many
  ((_GA_LINE_KIN_COUNT < _GA_LINE_ENTRY_LIMIT)) || return 1
  for file in "${_GA_LINE_DIR}"/entries/[0-9]*; do
    number="${file##*/}"
    number="${number%%-*}"
    if [[ "${number}" =~ ^[0-9]{10}$ ]] && ((10#${number} > last)); then last=$((10#${number})); fi
  done
  printf -v file '%s/entries/%010d-%s' "${_GA_LINE_DIR}" "$((last + 1))" "$$"
  _GA_LINE_VERDICT=unwritable
  line_record_save "${file}" "$1" "$$" "${_GA_LINE_SELF_START}" "${_GA_LINE_NOW_UTC}" || return 1
  _GA_LINE_ENTRY="${file}"
  _GA_LINE_ENTRY_SINCE="${_GA_LINE_NOW_UTC}"
}

# Renews this call's sign of life. Needs no short lock: nobody else writes the entry.
line_entry_renew() {
  [[ -z "${_GA_LINE_ENTRY}" ]] \
    || line_record_save "${_GA_LINE_ENTRY}" "$1" "$$" "${_GA_LINE_SELF_START}" "${_GA_LINE_ENTRY_SINCE}"
}

line_entry_leave() {
  if [[ -n "${_GA_LINE_ENTRY}" ]]; then
    line_record_delete "${_GA_LINE_ENTRY}"
    line_record_delete "${_GA_LINE_ENTRY%/*}/raise-${_GA_LINE_ENTRY##*/}"
  fi
  _GA_LINE_ENTRY=""
}

# Clears what ended calls left and sets _GA_LINE_PLACE, this call's place among those who want its lock. 0 = its entry
# cannot be found, which gives no turn.
line_entry_set_place() {
  local file name place _
  line_order_load
  for file in ${_GA_LINE_GONE[@]+"${_GA_LINE_GONE[@]}"}; do line_record_delete "${file}"; done
  line_raise_clear
  _GA_LINE_PLACE=0
  while IFS=' ' read -r name place _; do
    [[ "${name}" != "${_GA_LINE_ENTRY##*/}" ]] || _GA_LINE_PLACE="${place}"
  done <<<"${_GA_LINE_ORDER}"
}

# ── the order ──

# Sets _GA_LINE_ORDER to the waiting calls as they will be served, one a line: "<entry's name> <place among those who
# want its lock> <when it was raised, 0 = it was not>". A raised one first and the latest raise ahead, then by the
# project order, then by arrival. One without a fresh sign of life comes last, before nobody. An entry that cannot be
# read has no place, nor has one whose process is gone: those are in _GA_LINE_GONE.
line_order_load() {
  local file state is_silent keys=""
  _GA_LINE_GONE=()
  for file in "${_GA_LINE_DIR}"/entries/[0-9]*; do
    line_record_load "${file}" || continue
    state=0
    line_process_check "${_GA_LINE_RECORD_PID}" "${_GA_LINE_RECORD_START}" || state=$?
    if ((state == 1)); then
      _GA_LINE_GONE+=("${file}")
      continue
    fi
    is_silent=$((_GA_LINE_RECORD_SIGN + _GA_LINE_SIGN_SECS < _GA_LINE_NOW))
    line_raise_load "${file}"
    line_project_find "${_GA_LINE_RECORD_REPOSITORY}"
    keys+="${is_silent} ${_GA_LINE_RAISED} ${_GA_LINE_RANK} ${file##*/} ${_GA_LINE_RECORD_LOCK}"$'\n'
  done
  # shellcheck disable=SC2312  # pipefail passes a failed sort on
  _GA_LINE_ORDER="$(LC_ALL=C sort -k1,1n -k2,2nr -k3,3n -k4,4 <<<"${keys}" \
    | LC_ALL=C awk 'NF { print $4, ++place[$5], $2 }')" || _GA_LINE_ORDER=""
}

# Sets _GA_LINE_WORD to the first word of the project order that stands in path $1, in any case, and _GA_LINE_RANK to
# its number. Without one the word is empty and the number the one behind the last. In the C locale: a caller with
# another one must not judge otherwise.
line_project_find() {
  local LC_ALL=C word
  _GA_LINE_WORD="" _GA_LINE_RANK=1
  shopt -s nocasematch
  for word in ${_GA_LINE_WORDS[@]+"${_GA_LINE_WORDS[@]}"}; do
    if [[ "$1" == *"${word}"* ]]; then
      _GA_LINE_WORD="${word}"
      break
    fi
    _GA_LINE_RANK=$((_GA_LINE_RANK + 1))
  done
  shopt -u nocasematch
}

# Sets _GA_LINE_RAISED to when entry $1, which line_record_load has just read, was raised; 0 = it was not. A raise with
# another start was for an earlier entry of that name.
line_raise_load() {
  local key value start="" raised="" file="${1%/*}/raise-${1##*/}"
  _GA_LINE_RAISED=0
  line_is_own_file "${file}" || return 0
  # the raised call may take it away between the look and the read
  while IFS='=' read -r key value; do
    case "${key}" in
      start) start="${value}" ;;
      raised) raised="${value}" ;;
      *) ;;
    esac
  done 2>/dev/null <"${file}" || true
  if [[ "${start}" == "${_GA_LINE_RECORD_START}" && "${raised}" =~ ^[1-9][0-9]{0,15}$ ]]; then _GA_LINE_RAISED="${raised}"; fi
}

# Clears each raise that raises nothing: its entry is gone, or a later one of that name.
line_raise_clear() {
  local file entry
  for file in "${_GA_LINE_DIR}"/entries/raise-*; do
    [[ -f "${file}" || -L "${file}" ]] || continue
    entry="${file%/*}/${file##*/raise-}"
    _GA_LINE_RAISED=0
    if line_record_load "${entry}"; then line_raise_load "${entry}"; fi
    ((_GA_LINE_RAISED > 0)) || line_record_delete "${file}"
  done
}

# ── leases ──

# Status 0 = lease $1 is held, its record in _GA_LINE_RECORD_* · 1 = free: no record, or one whose holder is gone ·
# 2 = the holder's state is unknown, which counts as held · 3 = the record is damaged, which counts as held too.
line_lease_check() {
  local file="${_GA_LINE_DIR}/leases/$1" try
  _GA_LINE_RECORD_PID="" _GA_LINE_RECORD_START=""
  for try in 1 2; do
    [[ -e "${file}" || -L "${file}" ]] || return 1
    if line_record_load "${file}" && [[ "${_GA_LINE_RECORD_LOCK}" == "${1%.*}" ]]; then
      line_process_check "${_GA_LINE_RECORD_PID}" "${_GA_LINE_RECORD_START}"
      return
    fi
    # a reader without the short lock may have met the moment between two holders
  done
  return 3
}

# Sets _GA_LINE_LEASE to the lease a caller who wants lock $1 would take: the lock's own, or the first free slot of
# heavy, an extra one behind every fixed one. Status as line_lease_check. With no slot free it is the one that leaves
# most to wait for: a damaged slot ends the wait only when every fixed slot is damaged.
line_lease_find() {
  local slot state least=3
  _GA_LINE_LEASE="$1" _GA_LINE_EXTRA=0
  if [[ "$1" != heavy ]]; then
    line_lease_check "$1"
    return
  fi
  for ((slot = 1; slot <= _GA_LINE_SLOTS; slot++)); do
    _GA_LINE_LEASE="heavy.${slot}" state=0
    line_lease_check "${_GA_LINE_LEASE}" || state=$?
    ((state != 1)) || return 1
    ((state >= least)) || least="${state}"
  done
  ((least == 3)) || ! line_extra_find || return 1
  return "${least}"
}

# Sets _GA_LINE_LEASE to the first free extra slot and _GA_LINE_EXTRA to which one it is; status 1 = as many extra
# commands run as the setting allows. One that runs on above a lowered number of fixed slots counts as an extra one.
line_extra_find() {
  local file slot state running=0
  for file in "${_GA_LINE_DIR}"/leases/heavy.*; do
    slot="${file##*.}" state=0
    if ! [[ "${slot}" =~ ^[1-9][0-9]{0,8}$ ]] || ((slot <= _GA_LINE_SLOTS)); then continue; fi
    line_lease_check "heavy.${slot}" || state=$?
    ((state == 1)) || running=$((running + 1))
  done
  ((running < _GA_LINE_EXTRA_LIMIT)) || return 1
  _GA_LINE_EXTRA=$((running + 1))
  # ends at a free slot: more of them than run are looked at
  for ((slot = _GA_LINE_SLOTS + 1; ; slot++)); do
    _GA_LINE_LEASE="heavy.${slot}" state=0
    line_lease_check "${_GA_LINE_LEASE}" || state=$?
    ((state != 1)) || return 0
  done
}

# Prints which kind of slot line_lease_find found and every record of a heavy slot. Two looks under the short lock that
# print the same have no start of a heavy command between them that still runs.
line_slots_print() {
  printf '%s\n' "${_GA_LINE_EXTRA}"
  cat -- "${_GA_LINE_DIR}"/leases/heavy.* 2>/dev/null || true
}

# Removes the record of lease $1 if it still names process $2 with start $3: read once more right before.
line_lease_clear() {
  local file="${_GA_LINE_DIR}/leases/$1"
  [[ -e "${file}" || -L "${file}" ]] || return 0
  line_record_load "${file}" && [[ "${_GA_LINE_RECORD_PID}" == "$2" && "${_GA_LINE_RECORD_START}" == "$3" ]] || return 1
  line_record_delete "${file}"
}

# Gives lease $1 to process $2 with start $3 in form $4 (run or take) and takes this call's entry out of the line.
line_lease_give() {
  line_record_save "${_GA_LINE_DIR}/leases/$1" "${1%.*}" "$2" "$3" "${_GA_LINE_NOW_UTC}" "$4" || return 1
  line_entry_leave
}

# Gives lock $1 back for the calling script. Status 0 = given back, or nothing to give back: it is free, or the call
# had passed inside a lease: an ancestor's, or that of the run form, which ends with its command alone · 1 = another
# process holds it · 2 = the holder or the record is unknown.
line_lease_return() {
  local state=0
  line_lease_check "$1" || state=$?
  ((state < 2)) || return 2
  if [[ "${_GA_LINE_RECORD_PID}" == "${_GA_LINE_CALLER_PID}" ]]; then
    # not held: the record names an earlier process of the caller's number
    ((state == 0)) || return 1
    [[ "${_GA_LINE_RECORD_FORM}" == take ]] || return 0
    line_lease_clear "$1" "${_GA_LINE_RECORD_PID}" "${_GA_LINE_RECORD_START}"
    return
  fi
  ((state == 1)) || [[ "${_GA_LINE_KIN_ANCESTORS}" == *" ${_GA_LINE_RECORD_PID} "* ]]
}

# Sets _GA_LINE_VERDICT to `inside` when this process or an ancestor of it holds lock $1, to `second` when one holds
# another lock: two callers that each wait for the other's lock would wait for good. Empty otherwise, and for a heavy
# slot beside a held lock: that is the one order the two are taken in, since a call inside a heavy slot gets no lock.
# This process holds a lease itself when it is the command of an outer run form.
line_set_standing() {
  local file lock holders=" $$ ${_GA_LINE_KIN_ANCESTORS}"
  _GA_LINE_VERDICT=""
  for file in "${_GA_LINE_DIR}"/leases/*; do
    lock="${file##*/}"
    line_record_load "${file}" && [[ "${holders}" == *" ${_GA_LINE_RECORD_PID} "* ]] || continue
    line_process_check "${_GA_LINE_RECORD_PID}" "${_GA_LINE_RECORD_START}" || continue
    if [[ "${lock%.*}" == "$1" ]]; then
      _GA_LINE_VERDICT=inside
      return 0
    fi
    [[ "$1" == heavy ]] || _GA_LINE_VERDICT=second
  done
}

# ── the turn ──

# One round for lock $1, under the short lock. Sets _GA_LINE_VERDICT: turn · inside · held · behind (these two wait on) ·
# second · too-many · damaged · unreadable · unwritable · caller-gone.
line_settle() {
  local state=0
  _GA_LINE_VERDICT=unreadable
  line_load || return 0
  line_process_check "${_GA_LINE_CALLER_PID}" "${_GA_LINE_CALLER_START}" || state=$?
  _GA_LINE_VERDICT=caller-gone
  ((state != 1)) || return 0
  # a caller, or the leases above it, that cannot be read at this look: no turn before one that can
  _GA_LINE_VERDICT=held
  ((state == 0)) || return 0
  if [[ -z "${_GA_LINE_ENTRY}" ]]; then
    line_process_load_kin ${_GA_LINE_ENTRY_PIDS[@]+"${_GA_LINE_ENTRY_PIDS[@]}"} || return 0
  fi
  line_set_standing "$1"
  [[ -z "${_GA_LINE_VERDICT}" ]] || return 0
  state=0
  line_lease_find "$1" || state=$?
  _GA_LINE_VERDICT=damaged
  ((state != 3)) || return 0
  if ((state == 1)) \
    && ! line_lease_clear "${_GA_LINE_LEASE}" "${_GA_LINE_RECORD_PID}" "${_GA_LINE_RECORD_START}"; then
    state=2
  fi
  [[ -n "${_GA_LINE_ENTRY}" ]] || line_entry_join "$1" || return 0
  line_entry_set_place
  _GA_LINE_VERDICT=held
  if ((state == 1)); then
    _GA_LINE_VERDICT=turn
    ((_GA_LINE_PLACE == 1)) || _GA_LINE_VERDICT=behind
  fi
}
