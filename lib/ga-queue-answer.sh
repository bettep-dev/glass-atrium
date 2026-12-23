# shellcheck shell=bash
# ga-queue-answer.sh — `glass-atrium queue-answer`: the owner switches answering a waiting permission prompt from the
# Queue page on and off, and lets the settings follow the monitor's port. It writes the file and the halves whose form
# hooks/lib/permission-answer.sh states; it answers no prompt.
#
# Sourced library: sets no shell options. System programs by absolute path; no place it writes comes from the environment.
# Exit codes: 0 done, or nothing to do · 2 usage · 3 not macOS · 4 refused, nothing written · 5 a write failed, or the
# readers do not answer what was asked. final-off: its plain off is done before a 4 or 5 of the lowering.

# without the reader its constants would be whatever the environment says → nothing of this file is defined either
# shellcheck source=hooks/lib/permission-answer.sh
source "${BASH_SOURCE[0]%/*}/../hooks/lib/permission-answer.sh" || {
  printf '%s\n' 'FATAL: cannot source hooks/lib/permission-answer.sh' >&2
  return 1
}
# the owners of ga_is_agent_session and ga_remote_is_terminal, loaded here whatever the caller has loaded: a function
# exported into the environment never answers for them
# shellcheck source=lib/ga-daemons.sh
source "${BASH_SOURCE[0]%/*}/ga-daemons.sh" || {
  printf '%s\n' 'FATAL: cannot source lib/ga-daemons.sh' >&2
  return 1
}
# shellcheck source=lib/ga-remote.sh
source "${BASH_SOURCE[0]%/*}/ga-remote.sh" || {
  printf '%s\n' 'FATAL: cannot source lib/ga-remote.sh' >&2
  return 1
}

GA_QUEUE_ANSWER_USAGE=2
GA_QUEUE_ANSWER_UNSUPPORTED=3
GA_QUEUE_ANSWER_REFUSED=4
GA_QUEUE_ANSWER_FAILED=5

GA_QUEUE_ANSWER_NOT_FINAL="This off is not final: the readers do not accept the system file as it stands now, and once they do again, a copy of your half made before this can bring the old level back. Repair the file or its folder, or replace the file with 'glass-atrium queue-answer port', then run 'glass-atrium queue-answer final-off'"

# The whole of what runs with administrator rights, handed over as text: system programs by absolute path, nothing read
# from a file. Arguments: <uid it must run as> <file name> <the file's text> <folder>..., the last folder being the file's.
# The owner is set by creation, the mode before the rename, so the file is never visible with another one.
# shellcheck disable=SC2016  # expanded by the administrator's shell
GA_QUEUE_ANSWER_ADMINISTRATOR_STEP='
set -eu
umask 022
[ "$(/usr/bin/id -u)" = "$1" ]
name=$2 text=$3
shift 3
for folder; do
  [ ! -L "$folder" ]
  [ -d "$folder" ] || /bin/mkdir -m 755 "$folder"
done
file=$folder/$name
[ ! -L "$file" ]
[ ! -e "$file" ] || [ -f "$file" ]
new=$(/usr/bin/mktemp "$folder/.$name.XXXXXX")
trap '\''[ ! -e "$new" ] || /bin/rm -- "$new"'\'' EXIT
trap "exit 1" HUP INT TERM
printf "%s\n" "$text" >"$new"
/bin/chmod 644 "$new"
[ "$(/bin/cat "$new" && echo .)" = "$text
." ]
/bin/mv -f -- "$new" "$file"
'

ga_queue_answer_main() {
  local home uid
  case "$#:${1:-}:${2:-}" in
    2:on:deny | 2:on:deny-and-allow | 1:port: | 1:off: | 1:final-off:) ;;
    *)
      printf '%s\n' 'usage: glass-atrium queue-answer on <deny | deny-and-allow> | port | off | final-off' >&2
      return "${GA_QUEUE_ANSWER_USAGE}"
      ;;
  esac
  if [[ "${ANSWER_SETTINGS_SYSTEM}" != Darwin ]]; then
    _ga_queue_answer_say 'a permission prompt can be answered from the Queue page only on macOS — here it is always off, and nothing was changed'
    return "${GA_QUEUE_ANSWER_UNSUPPORTED}"
  fi
  uid="$(/usr/bin/env -i /usr/bin/id -u 2>/dev/null)" || uid=""
  home="$(get_answer_settings_home)"
  if ! [[ "${uid}" =~ ^[1-9][0-9]*$ && "${home}" == /* ]]; then
    _ga_queue_answer_refuse 'run it from your own account, without sudo; it asks for the password itself'
    return
  fi
  _ga_queue_answer_run "$1" "${2:-}" 0 "${uid}" "${home}/${ANSWER_SETTINGS_HALVES}" "${ANSWER_SETTINGS_FILE}" "${ANSWER_SETTINGS_FOLDERS[@]}"
}

# _ga_queue_answer_run <act> <level> <system uid> <account uid> <folder of the halves> <settings file> <folder>... —
# the act on the places it is given. For ga_queue_answer_main and the suite alone.
_ga_queue_answer_run() {
  # a trace would print the half the reader compares
  { set +x; } 2>/dev/null
  local act="$1" level="$2" system_uid="$3" account_uid="$4" halves="$5" file="$6" folders off_status=0
  shift 6
  folders=("$@")
  if [[ "${act}" == on || "${act}" == port ]]; then
    _ga_queue_answer_raise
    return
  fi
  _ga_queue_answer_off || off_status=$?
  if [[ "${act}" == final-off ]] || _ga_queue_answer_is_final_wanted; then
    # the lowering closes what a failed plain off left open
    _ga_queue_answer_lower
    return
  fi
  return "${off_status}"
}

# --- the seams: a suite redefines these after sourcing; the definitions here replace any the environment brought -------

# sudo with a cached right ignored and none kept; it asks on the terminal itself, in an environment that names no helper
_ga_queue_answer_sudo() { /usr/bin/env -i /usr/bin/sudo -k "$@"; }

# <account uid> → the one loopback port the monitor's own service listens on, asked from the system alone; status 1 when
# there is none or more than one
_ga_queue_answer_get_port() {
  local text pid port
  local pid_line=$'\n\tpid = ([0-9]+)\n' port_line='^n127\.0\.0\.1:([0-9]+)$'
  text="$(/usr/bin/env -i /bin/launchctl print "gui/$1/com.glass-atrium.monitor" 2>/dev/null)" || return 1
  [[ "${text}" =~ ${pid_line} ]] || return 1
  pid="${BASH_REMATCH[1]}"
  text="$(/usr/bin/env -i /usr/sbin/lsof -nP -a -p "${pid}" -iTCP -sTCP:LISTEN -Fn 2>/dev/null)" || return 1
  port=""
  while IFS= read -r text; do
    [[ "${text}" =~ ${port_line} ]] || continue
    [[ -z "${port}" ]] || return 1
    port="${BASH_REMATCH[1]}"
  done <<<"${text}"
  [[ -n "${port}" ]] && printf '%s\n' "${port}"
}

# --- switching on, and following the port ----------------------------------------------------------------------------

# Every write that ends in "on" makes a new value: the account's half first, so that the old digest no longer matches,
# the system file last. Whatever stops the run in between leaves the switch off.
_ga_queue_answer_raise() {
  local port="" check_digest="" check_date="" check_files="" keys="" is_file_stated=false stored_port=""
  _ga_queue_answer_can_ask_owner && _ga_queue_answer_is_place_usable && _ga_queue_answer_is_install_whole || return
  port="$(_ga_queue_answer_get_port "${account_uid}")" || {
    _ga_queue_answer_refuse 'the monitor'"'"'s own service does not listen on exactly one local port — start or restart the monitor first'
    return
  }
  _ga_queue_answer_set_present
  if [[ "${act}" == port && "${stored_port}" == "${port}" ]]; then
    _ga_queue_answer_say "the settings already name port ${port}; nothing was changed"
    _ga_queue_answer_report
    return 0
  fi
  [[ "${level}" == off ]] || _ga_queue_answer_is_password_asked || return
  _ga_queue_answer_describe
  _ga_queue_answer_is_typed "${act}" || {
    _ga_queue_answer_refuse 'not confirmed'
    return
  }
  _ga_queue_answer_write
}

# Sets the caller's picture of what stands now: the keys and the port the file states, the level for `port`, and, only
# while the readers answer on, the host check. What reads as off is not brought back by a later write.
_ga_queue_answer_set_present() {
  local switch_digest=""
  _ga_queue_answer_read
  [[ "${act}" != port ]] || level="${ANSWER_SETTINGS_LEVEL}"
  if [[ "${ANSWER_SETTINGS_LEVEL}" != off ]]; then
    check_date="${ANSWER_SETTINGS_CHECK_DATE}"
    check_files="${ANSWER_SETTINGS_CHECK_FILES}"
  fi
  if set_answer_settings_stored "${system_uid}" "${file}" "${folders[@]}"; then
    is_file_stated=true
    stored_port="${ANSWER_SETTINGS_PORT}"
    keys="${ANSWER_SETTINGS_KEYS}"
  fi
}

_ga_queue_answer_describe() {
  local check=off
  [[ -z "${check_date}" ]] || check="on since ${check_date} and stays on"
  printf 'This changes how a waiting permission prompt can be answered.\n\n'
  _ga_queue_answer_describe_level
  printf '  Port    %s, held by the monitor'"'"'s own service. Only answers from there count.\n' "${port}"
  printf '  Check   the check after a host update is %s.\n' "${check}"
  _ga_queue_answer_describe_keys
  if [[ ! -e "${file}" ]]; then
    printf '\nThe file %s is new.\n' "${file}"
  elif ! "${is_file_stated}"; then
    printf '\nThe file at %s is not one the readers accept: it is replaced, and nothing is taken over from it.\n' "${file}"
  fi
  printf '\nAny program of your account can switch this off again. Until the last step is done, answering is off.\n'
}

_ga_queue_answer_describe_level() {
  case "${level}" in
    deny) printf '  Level   deny: from the Queue page you can refuse a waiting permission prompt with one press, and allow nothing.\n' ;;
    deny-and-allow)
      printf '%s\n' '  Level   deny-and-allow: from the Queue page you can refuse a waiting permission prompt with one press, and' \
        '          allow one on this Mac; each allow also needs your unlock with an active key of the list below.'
      ;;
    *) printf '  Level   off: only the port changes. Answering stays off, and a copy of the old half no longer brings it back.\n' ;;
  esac
}

_ga_queue_answer_describe_keys() {
  local state id
  if [[ -z "${keys}" ]]; then
    printf '  Keys    none\n'
    return
  fi
  printf '  Keys    all that the file will hold; a pending one counts for nothing yet:\n'
  while IFS=' ' read -r state id _; do
    [[ -z "${id}" ]] || printf '          %s %s\n' "${state}" "${id}"
  done <<<"${keys}"
}

# The half, then the system file, then the readers' own answer
_ga_queue_answer_write() {
  local digest=""
  if [[ "${level}" != off ]] && ! digest="$(_ga_queue_answer_create_half "${halves}/switch")"; then
    _ga_queue_answer_delete_half "${halves}/switch" || true
    _ga_queue_answer_fail "the half in ${halves} could not be written; the system file was not touched"
    return
  fi
  if ! _ga_queue_answer_put_file; then
    [[ "${level}" == off ]] || _ga_queue_answer_delete_half "${halves}/switch" || true
    _ga_queue_answer_report
    _ga_queue_answer_fail "the system file was not written; it still holds what it held before"
    return
  fi
  _ga_queue_answer_report
  if [[ "${ANSWER_SETTINGS_LEVEL}" != "${level}" ]]; then
    _ga_queue_answer_fail "the readers do not answer ${level} after the write"
  elif [[ "${level}" == off ]] && ! _ga_queue_answer_is_final; then
    # with the halves gone the readers answer off whatever the file says
    _ga_queue_answer_fail "the system file does not verifiably say off after the write: a copy of the old half may still bring the level back"
  fi
}

# <file> → a new half there and its digest on standard output. The value goes from the system's random source into the
# file through pipes alone: no argument, trace or message ever holds it.
_ga_queue_answer_create_half() {
  local half="$1" digest
  _ga_queue_answer_delete_half "${half}" || return 1
  (
    umask 077
    set -o noclobber
    /bin/mkdir -p -- "${half%/*}"
    { /usr/bin/env -i /usr/bin/od -An -v -N32 -tx1 /dev/urandom | /usr/bin/tr -d ' \n' && printf '\n'; } >"${half}"
  ) 2>/dev/null || return 1
  digest="$(/usr/bin/tr -d '\n' <"${half}" | get_answer_settings_digest)" || return 1
  # a short or empty read from the source fails here, on the form
  is_answer_settings_half "${account_uid}" "${half}" "${digest}" || return 1
  printf '%s\n' "${digest}"
}

# Shows the text, then hands that same text to the administrator step; status 1 when the file is not in place
_ga_queue_answer_put_file() {
  local text
  text="$(_ga_queue_answer_get_text)"
  ((${#text} < ANSWER_SETTINGS_MAX_BYTES)) || {
    _ga_queue_answer_say "with these keys the file would be larger than the ${ANSWER_SETTINGS_MAX_BYTES} bytes the readers accept"
    return 1
  }
  printf '\nThe administrator step writes exactly this to %s, and nothing else:\n\n' "${file}"
  printf '%s\n' "${text}" | /usr/bin/sed 's/^/  | /'
  printf '\nmacOS now asks for the administrator password itself; this command never sees it.\n'
  _ga_queue_answer_sudo -- /bin/sh -c "${GA_QUEUE_ANSWER_ADMINISTRATOR_STEP}" queue-answer \
    "${system_uid}" "${file##*/}" "${text}" "${folders[@]}"
}

# The file in its form, from the caller's level, port, digest, check and keys
_ga_queue_answer_get_text() {
  local key
  printf 'version=1\nport=%s\nlevel=%s\n' "${port}" "${level}"
  [[ "${level}" == off ]] || printf 'switch=%s\n' "${digest}"
  if [[ "${level}" != off && -n "${check_date}" ]]; then
    printf 'host-check-date=%s\nhost-check-files=%s\nhost-check-switch=%s\n' "${check_date}" "${check_files}" "${check_digest}"
  fi
  while IFS= read -r key; do
    [[ -z "${key}" ]] || printf 'key=%s\n' "${key}"
  done <<<"${keys}"
  printf 'end\n'
}

# --- switching off ---------------------------------------------------------------------------------------------------

# Plain off: both halves go, before anything that could be refused. Needs no password, no terminal and no whole install.
_ga_queue_answer_off() {
  local name is_done=true
  for name in switch host-check-switch; do
    _ga_queue_answer_delete_half "${halves}/${name}" || is_done=false
  done
  _ga_queue_answer_report
  if ! "${is_done}"; then
    _ga_queue_answer_fail 'switching off is not complete, see above'
    return
  fi
  if _ga_queue_answer_is_final; then return 0; fi
  if _ga_queue_answer_is_lowerable; then
    printf '%s\n' "A copy of your half made before this can bring the level in the system file back, until you switch on again." \
      "The final form closes that way, with the administrator password: glass-atrium queue-answer final-off"
  elif [[ "${act}" != final-off ]]; then
    printf '%s\n' "${GA_QUEUE_ANSWER_NOT_FINAL}"
  fi
}

# <file> — the half is emptied, then removed: a second name for it holds nothing. A link is removed and never followed.
_ga_queue_answer_delete_half() {
  local half="$1" is_emptied=true
  [[ -e "${half}" || -L "${half}" ]] || return 0
  if [[ -f "${half}" && ! -L "${half}" ]]; then
    { /bin/chmod 600 "${half}" && printf '' >|"${half}"; } 2>/dev/null || is_emptied=false
  fi
  # shellcheck disable=SC2217  # with no terminal on standard input rm asks nothing
  /bin/rm -- "${half}" </dev/null 2>/dev/null || true
  if [[ -e "${half}" || -L "${half}" ]]; then
    if "${is_emptied}"; then
      _ga_queue_answer_say "${half} is empty but could not be removed"
    else
      _ga_queue_answer_say "${half} could not be emptied or removed and still holds the old value"
    fi
    return 1
  fi
  "${is_emptied}" || {
    _ga_queue_answer_say "${half} is removed but could not be emptied first: a second name made for it earlier still holds the value"
    return 1
  }
}

# No copied half can bring a level back: there is no system file, or the file, vouched for, says off
_ga_queue_answer_is_final() {
  local switch_digest="" check_digest=""
  if _ga_queue_answer_is_absent "${file}" || _ga_queue_answer_is_absent "${file%/*}"; then return 0; fi
  set_answer_settings_stored "${system_uid}" "${file}" "${folders[@]}" && [[ "${ANSWER_SETTINGS_LEVEL}" == off ]]
}

# <path> — its folder is a real one and lists no such entry. -e alone misses an entry this account may not look at, the
# listing alone one in another letter case, which most Macs open all the same.
_ga_queue_answer_is_absent() {
  local folder="${1%/*}" names
  [[ ! -L "${folder}" && ! -e "$1" ]] || return 1
  names="$(/usr/bin/env -i LC_ALL=C /bin/ls -a "${folder}" 2>/dev/null)" || return 1
  [[ $'\n'"${names}"$'\n' != *$'\n'"${1##*/}"$'\n'* ]]
}

# The system file, vouched for, states a level that a copied half could bring back
_ga_queue_answer_is_lowerable() {
  local switch_digest="" check_digest=""
  set_answer_settings_stored "${system_uid}" "${file}" "${folders[@]}" && [[ "${ANSWER_SETTINGS_LEVEL}" != off ]]
}

_ga_queue_answer_is_final_wanted() {
  ga_remote_is_terminal && ! ga_is_agent_session && _ga_queue_answer_is_lowerable \
    && _ga_queue_answer_is_typed final
}

# Final off: level off and no digest in the system file, so no copy of a half matches anything
_ga_queue_answer_lower() {
  local level=off port keys
  if _ga_queue_answer_is_final; then
    printf 'The system file states no level that a copy could bring back: this off is final.\n'
    return "${off_status}"
  fi
  _ga_queue_answer_is_lowerable || {
    _ga_queue_answer_refuse "${GA_QUEUE_ANSWER_NOT_FINAL}"
    return
  }
  port="${ANSWER_SETTINGS_PORT}" keys="${ANSWER_SETTINGS_KEYS}"
  _ga_queue_answer_can_ask_owner && _ga_queue_answer_is_place_usable || return
  _ga_queue_answer_write || return
  printf 'This off is final: only a new switch-on with the administrator password ends it.\n'
}

# --- checks and words ------------------------------------------------------------------------------------------------

_ga_queue_answer_can_ask_owner() {
  if ga_is_agent_session; then
    _ga_queue_answer_refuse 'this part is the owner'"'"'s alone — run it in your own terminal, outside a Claude Code session'
    return
  fi
  ga_remote_is_terminal || _ga_queue_answer_refuse 'this part needs an interactive terminal'
}

# Every folder down to the file is one the readers accept, the last may be missing, and the file is no link or folder
_ga_queue_answer_is_place_usable() {
  local bytes=0 folder present=()
  # no slice: bash 3.2 makes one word of it under the entry point's IFS
  for folder in "${folders[@]}"; do
    [[ ! -e "${folder}" && ! -L "${folder}" && "${folder}" == "${file%/*}" ]] || present+=("${folder}")
  done
  if is_answer_settings_path_safe "${system_uid}" "${ANSWER_SETTINGS_FOLDER_MODE}" "${present[@]}" \
    && [[ ! -L "${file}" && (! -e "${file}" || -f "${file}") ]]; then return 0; fi
  _ga_queue_answer_refuse "a link, a folder in the file's place, another owner or a write right for others stands on the way to ${file}"
}

# The install compared with its release: a changed page or command could bring in a foreign port
_ga_queue_answer_is_install_whole() {
  local found
  found="$(get_integrity_drift)" || found=""
  [[ "${found##*$'\n'}" != 0 ]] || return 0
  _ga_queue_answer_refuse "the install differs from its release, or could not be compared — 'glass-atrium doctor' lists the findings, 'glass-atrium update' restores the files"
}

# Any rule without a password counts: the list form is granted unasked as soon as one exists, the other covers a system
# where listing always asks
_ga_queue_answer_is_password_asked() {
  if { _ga_queue_answer_sudo -n -l || _ga_queue_answer_sudo -n -- /bin/sh -c :; } </dev/null >/dev/null 2>&1; then
    _ga_queue_answer_refuse 'this account may use sudo without a password, so any program of yours could switch this on — remove that sudo rule first'
  fi
}

# <word> → 0 when exactly that word is typed
_ga_queue_answer_is_typed() {
  local answer=""
  printf "\nType '%s' to go on, anything else to stop here: " "$1"
  IFS= read -r answer || answer=""
  printf '\n'
  [[ "${answer}" == "$1" ]]
}

_ga_queue_answer_read() {
  set_answer_settings_from "${system_uid}" "${account_uid}" "${halves}" "${file}" "${folders[@]}"
}

# What the readers answer now, from the reader itself
_ga_queue_answer_report() {
  local answer check=off
  _ga_queue_answer_read
  answer="${ANSWER_SETTINGS_LEVEL}"
  [[ -z "${ANSWER_SETTINGS_CHECK_DATE}" ]] || check="on since ${ANSWER_SETTINGS_CHECK_DATE}"
  [[ "${answer}" == off ]] || answer+=", port ${ANSWER_SETTINGS_PORT}, host check ${check}"
  printf 'The readers now answer: %s.\n' "${answer}"
}

_ga_queue_answer_say() { printf 'queue-answer: %s\n' "$1" >&2; }

_ga_queue_answer_refuse() {
  _ga_queue_answer_say "$1; refused, nothing written"
  return "${GA_QUEUE_ANSWER_REFUSED}"
}

_ga_queue_answer_fail() {
  _ga_queue_answer_say "$1"
  return "${GA_QUEUE_ANSWER_FAILED}"
}
