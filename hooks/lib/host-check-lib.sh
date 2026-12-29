#!/usr/bin/env bash
# host-check-lib.sh — what the programs of the host check share: its fixed places and times, their judge, the questions
# to the host, the run card, and the list of the processes a run started, with their end. No value here comes from the
# environment, and whoever sources it goes on without what it inherited. A program that sources it sets umask 077 first.
# shellcheck disable=SC2034,SC2312  # the constants are read by the programs that source this file; those run under pipefail
# shellcheck disable=SC2310  # a failing question is an answer

# an inherited name could make perl, a shell or another program started from here load code that no digest covers
while IFS= read -r CHECK_NAME; do
  # the name of an exported function is none for this shell and stays → only a shell with -p or env -i is started from here
  unset -v "${CHECK_NAME}" || export -n "${CHECK_NAME?}" || true
done 2>/dev/null <<<"$(compgen -e)"
unset -v CHECK_NAME CDPATH
# jq loads a start-up file from the home, the account's own one when there is none here
export PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME=/var/empty
CHECK_CODE="$(cd -P -- "${BASH_SOURCE[0]%/*}" && pwd -P)"
readonly CHECK_CODE
# shellcheck source-path=SCRIPTDIR source=permission-answer.sh
source "${CHECK_CODE}/permission-answer.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${CHECK_CODE}/../../scripts/lib/path-guard.sh"

CHECK_HOME="$(get_answer_settings_home)"
readonly CHECK_HOME
readonly CHECK_FOLDER="${CHECK_HOME}/${ANSWER_SETTINGS_HALVES}/host-check" # the session's folder
readonly CHECK_PROFILE="${CHECK_FOLDER}-profile"                           # the host's, for the check alone; no part of CHECK_FILES
readonly CHECK_RUN="${CHECK_FOLDER}-run"                                   # there only while a run is
readonly CHECK_CARD="${CHECK_RUN}/card"
readonly CHECK_VERSIONS="${CHECK_RUN}/versions" # one line "call" for each call of the session, and its version once read
readonly CHECK_STARTS="${CHECK_FOLDER}-starts"  # the count, which outlives the runs; its form stands at get_runs
readonly CHECK_SETTINGS="${CHECK_CODE}/host-check-settings.json"
# all that the check runs or loads of the install, from CHECK_CODE on; the owner's switch-on holds for these bytes alone
readonly CHECK_FILES=(host-check.sh host-check-session.sh host-check-watch.sh host-check-lib.sh host-check-gate.sh
  host-check-version.sh host-check-settings.json permission-answer.sh ../../scripts/lib/path-guard.sh)
# what the host loads of a profile by itself
readonly CHECK_LOADED=(settings.json settings.local.json remote-settings.json hooks plugins agents skills commands rules
  output-styles CLAUDE.md CLAUDE.local.md AGENTS.md)
readonly CHECK_NEXT='To go on: glass-atrium queue-answer check-setup'
# why a run ended: the word that stands in the count, and the sentence for a person. The count holds no other words, as
# every program of the account can write there and a report prints what it says.
readonly CHECK_REASONS=(
  'answered every call was answered, and nothing different was seen'
  'folder-changed its folder changed although it refuses every call'
  'switch-off its switch is off'
  'switch-changed a file of it changed after it was switched on'
  "prompt a trust or sign-in prompt appeared, and nobody answered it. ${CHECK_NEXT}"
  'session-ended the session ended by itself'
  'time-over the time was over'
  'version-unsure the version of the host is not certain'
  'no-watcher the watcher did not start, so no session was opened'
  'watcher-gone the watcher was gone'
  'stopped it was stopped by an error or a signal'
  'cut-off the check was stopped before it could report'
  'both-gone the check and its watcher were both gone'
  'left something of the run is still there'
  'not-kept its end could not be kept'
)
readonly CHECK_HOSTS=("${CHECK_HOME}/.local/bin/claude" /opt/homebrew/bin/claude /usr/local/bin/claude)
# after the first the starter asks for the end; the second is the watcher's, and leaves its signals room in five minutes
readonly CHECK_RUN_S=270
readonly CHECK_LIMIT_S=285
readonly CHECK_ANSWER_S=20 # the host's time for a question that opens no session
readonly CHECK_ENTRY_S=5   # the host's time to write a waiting call into the session's record
readonly CHECK_CALLS=5     # answered in a run that passes
readonly CHECK_DAY_STARTS=1
readonly CHECK_VERSION_STARTS=3
readonly CHECK_VERSION_FORM='^[0-9]+[.][0-9]+[.][0-9]+$' # read by bash and awk alike

# The run card, these four lines and no other: the run's number, the session's id, the start as seconds of the steady
# clock with the id of the computer's own start, and how many calls are answered. A call never stands in it.
readonly CHECK_CARD_FORM=$'^run=([1-9][0-9]{0,8})\nsession=([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})\nstart=((0|[1-9][0-9]{0,11}) ([0-9A-Fa-f-]{36}))\nindex=([0-9])\n$'
readonly CHECK_CARD_BYTES=200

# the living processes the last look found, kept here too: the run's folder may be gone
CHECK_LIVING=""
# emptied here, so that the caller's environment cannot fill it
CHECK_LOCKED=""
# the type of the person's terminal, for a program that starts the host there; only a plain name reaches the host
CHECK_TERMINAL=""

# get_check_digest — the one digest of the check's files that the settings keep as host-check-files: over a line
# "<digest> <name>" for each file, in the order of CHECK_FILES. Status 1 when a file cannot be read.
get_check_digest() {
  local name digest lines=""
  for name in "${CHECK_FILES[@]}"; do
    digest="$({ get_answer_settings_digest <"${CHECK_CODE}/${name}"; } 2>/dev/null)" || return 1
    lines+="${digest} ${name}"$'\n'
  done
  printf '%s' "${lines}" | get_answer_settings_digest
}

# get_switch — "on": answering stands at deny-and-allow, the check is switched on, and its files are the ones it was
# switched on with · "changed": only the files differ · "off". The check acts at "on" alone, so an error stops it too.
get_switch() {
  local digest
  set_permission_answer_settings
  if [[ "${ANSWER_SETTINGS_LEVEL}" != deny-and-allow || -z "${ANSWER_SETTINGS_CHECK_FILES}" ]]; then
    printf 'off\n'
  elif digest="$(get_check_digest)" && [[ "${digest}" == "${ANSWER_SETTINGS_CHECK_FILES}" ]]; then
    printf 'on\n'
  else
    printf 'changed\n'
  fi
}

# get_check_places — the check's two places, one line each: the folder of its session, and the host's profile. Every
# program that makes, judges, reports or removes them takes them from here; status 1 without a home in the account database.
get_check_places() {
  [[ "${CHECK_HOME}" == /* ]] && printf '%s\n' "${CHECK_FOLDER}" "${CHECK_PROFILE}"
}

# set_check_finding — the one judge of both places, asked before every use of either. Status 0: folders of this account
# alone, reached without a link, and the profile holds nothing the host would load. Otherwise CHECK_FINDING says what
# stands against them, in words that name no path and no account. Goes by names, opens no file of the profile and
# changes nothing.
set_check_finding() {
  if CHECK_FINDING="$({ is_folder_own "${CHECK_FOLDER}" 'its folder' && is_folder_own "${CHECK_PROFILE}" 'its profile' \
    && is_profile_plain && is_record_own; } 2>/dev/null)"; then
    return 0
  fi
  CHECK_FINDING="${CHECK_FINDING:-its folder and its profile cannot be judged}"
  return 1
}

# put_finding <words> — for the questions below, which are the judge's alone: status 1 with a finding, or without one
# after an error
put_finding() {
  printf '%s\n' "$1"
  return 1
}

# is_folder_own <folder> <what a sentence calls it> — every step from the home folder on is a folder of this account and
# no link, nobody else can write on the way, and the last one is closed to everybody else
is_folder_own() {
  local step="${CHECK_HOME}" rest="${1#"${CHECK_HOME}"/}/" way=()
  [[ "${CHECK_HOME}" == /* && "$1" == "${CHECK_HOME}/"* ]] || return 1
  while :; do
    [[ ! -L "${step}" ]] || put_finding "a link stands on the way to $2" || return 1
    [[ -e "${step}" ]] || put_finding "$2 is missing" || return 1
    [[ -d "${step}" ]] || put_finding "$2 is not a folder" || return 1
    [[ -O "${step}" ]] || put_finding "$2, or one on the way to it, belongs to another account" || return 1
    [[ -n "${rest}" ]] || break
    way+=("${step}")
    step+="/${rest%%/*}"
    rest="${rest#*/}"
  done
  is_way_closed "$2" "${way[@]}" && is_folder_closed "$@"
}

# is_way_closed <what a sentence calls its end> <folder>... — nobody else may write there, as who can may put another
# folder in the place of the next one. To read and to pass stay free: an ordinary home folder is open for both.
is_way_closed() {
  local name="$1" rights
  shift
  rights="$(get_foreign_rights "$@")" || return 1
  case "${rights}" in
    *'mode write'*) put_finding "others may write to a folder on the way to ${name}" ;;
    *'entry write'*) put_finding "an access entry lets another account write to a folder on the way to ${name}" ;;
    *) ;;
  esac
}

# is_folder_closed <folder> <what a sentence calls it> — neither the rights nor an access entry let another account in
is_folder_closed() {
  local rights
  rights="$(get_foreign_rights "$1")" || return 1
  case "${rights}" in
    '') ;;
    mode*) put_finding "others have a right to $2" ;;
    *) put_finding "an access entry lets another account into $2" ;;
  esac
}

# get_foreign_rights <folder>... — what lets another account in, one line each: "mode" for the rights, "entry" for an
# access entry, and behind either "write" when it lets that account change something
get_foreign_rights() {
  local listing account flags=-ldn
  # macOS lists each entry on a line of its own; elsewhere only a + behind the rights tells of them, and the group's
  # rights are then the most that any entry gives
  [[ "${ANSWER_SETTINGS_SYSTEM}" != Darwin ]] || flags=-lde
  listing="$(/usr/bin/env -i LC_ALL=C /bin/ls "${flags}" "$@")" && account="$(/usr/bin/id -un)" || return 1
  LC_ALL=C awk -v own=": user:${account} " -v system_name="${ANSWER_SETTINGS_SYSTEM}" '
    /^d/ {
      if ($1 !~ /^d[r-][w-][x-]------/) print "mode" ($1 ~ /^d(....w|.......w)/ ? " write" : "")
      if (system_name != "Darwin" && $1 ~ /[+]$/) print "entry"
      next
    }
    !/^ *[0-9]+: / { print "mode write"; next }
    / allow / && !index($0, own) {
      writes = ""
      for (count = split($NF, granted, ","); count; count--)
        if (granted[count] !~ /^(list|search|read(attr|extattr|security)|(file|directory|limit|only)_inherit)$/) writes = " write"
      print "entry" writes
    }' <<<"${listing}"
}

# is_profile_plain — nothing is linked into the profile, and it holds nothing the host loads by itself
is_profile_plain() {
  local name found
  found="$(find "${CHECK_PROFILE}" -mindepth 1 -maxdepth 1 -type l)" || return 1
  [[ -z "${found}" ]] || put_finding 'something is linked into its profile' || return 1
  # asked of the file system, as only it knows which spellings are one name there
  for name in "${CHECK_LOADED[@]}"; do
    [[ ! -e "${CHECK_PROFILE}/${name}" ]] || put_finding "its profile holds ${name}" || return 1
  done
}

# is_record_own — the profile's records are of sessions in the check's folder alone, no link leads out of them, and no
# memory for the next session is among them
is_record_own() {
  local own found sessions="${CHECK_PROFILE}/projects"
  [[ -e "${sessions}" ]] || return 0
  # the host keeps a session's record under the name of its folder, with a dash for all but letters and digits
  own="$(cd -P -- "${CHECK_FOLDER}" && pwd -P)" || return 1
  found="$(find "${sessions}" -mindepth 1 -type l)" || return 1
  [[ -z "${found}" ]] || put_finding 'something is linked into its profile' || return 1
  found="$(find "${sessions}" -mindepth 1 -maxdepth 1 ! -type f ! -name "${own//[^A-Za-z0-9]/-}")" || return 1
  [[ -z "${found}" ]] || put_finding 'its profile holds sessions of another folder' || return 1
  found="$(find "${sessions}" -iname '*.md')" || return 1
  [[ -z "${found}" ]] || put_finding 'its profile holds a memory of earlier sessions'
}

# set_lock — the one lock of everything that uses the two places or asks the host about them; status 1 while another
# program holds it. It lies on the open folder, so it ends with the last process that keeps descriptor 8.
set_lock() {
  { exec 8<"${CHECK_FOLDER}"; } 2>/dev/null || return 1
  /usr/bin/perl -e 'use Fcntl ":flock"; open my $folder, "<&=", 8 or exit 1; flock $folder, LOCK_EX | LOCK_NB or exit 1' || return 1
  CHECK_LOCKED=1
}

find_host() {
  local place
  for place in "${CHECK_HOSTS[@]}"; do
    if [[ -f "${place}" && -x "${place}" ]]; then
      printf '%s\n' "${place}"
      return 0
    fi
  done
  return 1
}

# set_host — CHECK_HOST: the installed host in the one environment it ever gets for the check, in the check's profile,
# which is judged here each time; status 1, with the reason in CHECK_FINDING. No updater and no tool servers of the
# signed-in account.
set_host() {
  local host account scratch terminal=xterm-256color
  local LC_ALL=C
  CHECK_HOST=()
  set_check_finding || return 1
  host="$(find_host)" || { CHECK_FINDING='the host is not installed in a known place' && return 1; }
  account="$(/usr/bin/id -un)"
  scratch="$(/usr/bin/getconf DARWIN_USER_TEMP_DIR 2>/dev/null)" || scratch=/tmp
  [[ ! "${CHECK_TERMINAL}" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || terminal="${CHECK_TERMINAL}"
  CHECK_HOST=(/usr/bin/env -i "HOME=${CHECK_HOME}" "CLAUDE_CONFIG_DIR=${CHECK_PROFILE}" "USER=${account}" "LOGNAME=${account}"
    "TMPDIR=${scratch}" LANG=en_US.UTF-8 "TERM=${terminal}" SHELL=/bin/bash DISABLE_AUTOUPDATER=1 ENABLE_CLAUDEAI_MCP_SERVERS=false
    "PATH=${host%/*}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" "${host}")
}

# run_bounded <program> [<argument>]... — with an end after CHECK_ANSWER_S that no program can put off, for all it started
# too, also under a caller that ignores or blocks the alarm. Its exit status; 124 when the time was over, 125 when it could
# not run or a signal ended it.
run_bounded() {
  # shellcheck disable=SC2016  # perl's own variables
  /usr/bin/perl -MPOSIX=_exit -e '
    my $limit = shift;
    $SIG{ALRM} = "DEFAULT";
    POSIX::sigprocmask(POSIX::SIG_UNBLOCK(), POSIX::SigSet->new(POSIX::SIGALRM()));
    defined(my $program = fork) or exit 125;
    if (!$program) { setpgrp(0, 0); alarm $limit + 5; { no warnings; exec { $ARGV[0] } @ARGV } _exit(125) }
    setpgrp($program, $program);
    $SIG{$_} = sub { kill KILL => -$program; waitpid $program, 0; exit 124 } for qw(ALRM INT TERM HUP);
    alarm $limit;
    waitpid $program, 0;
    my $status = $?;
    kill KILL => -$program;
    exit($status & 127 ? 125 : $status >> 8)' "${CHECK_ANSWER_S}" "$@" 8<&-
}

# ask_host <argument>... — a question to the host that opens no session: its output, and its exit status as run_bounded
# gives it. Status 125 without the lock, a good place or a host.
ask_host() {
  [[ -n "${CHECK_LOCKED}" ]] && set_host || return 125
  (
    cd -- "${CHECK_FOLDER}" || exit 125
    run_bounded "${CHECK_HOST[@]}" "$@"
  ) </dev/null 2>/dev/null
}

# get_sign_in — whether the check's profile is signed in, by the host's exit status alone: signed-in for 0, not-signed-in
# for 1, not-known for whatever else. Its output goes nowhere.
get_sign_in() {
  local status=0
  ask_host auth status >/dev/null || status=$?
  case "${status}" in
    0) printf 'signed-in\n' ;;
    1) printf 'not-signed-in\n' ;;
    *) printf 'not-known\n' ;;
  esac
}

# is_refusal_in_place — whether a session would meet the check's refusal: the settings name one hook for every tool, both
# files are there and no links, and the hook refuses a sample call. Not during a run, whose calls the hook counts.
is_refusal_in_place() {
  local form='^/bin/bash -p ~/([A-Za-z0-9./-]+) \|\| exit 2$' named hook status=0
  [[ -f "${CHECK_SETTINGS}" && ! -L "${CHECK_SETTINGS}" ]] || return 1
  named="$(/usr/bin/jq -er 'select(.disableAllHooks | not).hooks.PreToolUse | select(length == 1)[0]
    | select(has("matcher") | not).hooks | select(length == 1)[0].command' "${CHECK_SETTINGS}" 2>/dev/null)" || return 1
  [[ "${named}" =~ ${form} ]] || return 1
  hook="${CHECK_HOME}/${BASH_REMATCH[1]}"
  [[ -f "${hook}" && ! -L "${hook}" ]] || return 1
  # the hook alone: the "|| exit 2" behind it would refuse in the place of one that does not
  run_bounded /usr/bin/env -i "HOME=${CHECK_HOME}" /bin/bash -p "${hook}" \
    <<<'{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"true"}}' >/dev/null 2>&1 || status=$?
  ((status == 2))
}

# get_steady_s — the seconds of a clock that nobody can set and that runs on during sleep
get_steady_s() {
  local uptime
  if [[ "${ANSWER_SETTINGS_SYSTEM}" == Darwin ]]; then
    /usr/bin/env -i /usr/bin/perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC_RAW \
      -e 'printf "%d\n", clock_gettime(CLOCK_MONOTONIC_RAW)'
  else
    IFS=' ' read -r uptime _ </proc/uptime && printf '%s\n' "${uptime%%.*}"
  fi
}

# get_boot — the id of the computer's last start: the steady clock begins anew with each, so its seconds count only beside it
get_boot() {
  if [[ "${ANSWER_SETTINGS_SYSTEM}" == Darwin ]]; then
    /usr/sbin/sysctl -n kern.bootsessionuuid
  else
    cat /proc/sys/kernel/random/boot_id
  fi
}

# put_card <run number> <session id> <start> <index> — in one step, so that no reader meets half a card
put_card() {
  printf 'run=%s\nsession=%s\nstart=%s\nindex=%s\n' "$@" >"${CHECK_CARD}.new" && mv -f -- "${CHECK_CARD}.new" "${CHECK_CARD}"
}

# set_card — takes the run card apart into CARD_RUN, CARD_SESSION, CARD_START and CARD_INDEX; status 1, and all empty,
# unless it is a file of the account closed to others, has its form to the byte and is from this start of the computer
set_card() {
  local text="" bytes=0 uid boot
  local LC_ALL=C
  CARD_RUN="" CARD_SESSION="" CARD_START="" CARD_INDEX=""
  if ! uid="$(/usr/bin/id -u)" || ! boot="$(get_boot)" \
    || ! set_answer_settings_text "${uid}" "${ANSWER_SETTINGS_HALF_MODE}" "${CHECK_CARD_BYTES}" "${CHECK_CARD}" \
    || [[ ! "${text}" =~ ${CHECK_CARD_FORM} || "${BASH_REMATCH[6]}" != "${boot}" ]]; then
    return 1
  fi
  CARD_RUN="${BASH_REMATCH[1]}" CARD_SESSION="${BASH_REMATCH[2]}" CARD_START="${BASH_REMATCH[4]}" CARD_INDEX="${BASH_REMATCH[7]}"
}

# update_card_index — moves the card on from the index the caller's set_card read. Of all that ask for the same step one
# alone gets status 0, and only then may it answer; one that dies in between leaves a card that nobody moves on.
update_card_index() {
  [[ -n "${CARD_INDEX}" ]] && mkdir -- "${CHECK_RUN}/step-${CARD_INDEX}" 2>/dev/null || return 1
  CARD_INDEX=$((CARD_INDEX + 1))
  put_card "${CARD_RUN}" "${CARD_SESSION}" "${CARD_START}" "${CARD_INDEX}"
}

# is_time_left <seconds> — true while less than that has passed since the start in the run card; false without a good card
# or a readable clock
is_time_left() {
  local started now
  if ! set_card || ! now="$(get_steady_s)"; then return 1; fi
  started="${CARD_START%% *}"
  [[ "${now}" =~ ^[0-9]{1,12}$ ]] && ((now >= started && now - started < $1))
}

# get_reason <word>... — the sentence for the words of CHECK_REASONS, as a run's end holds them; status 1 at any other word
get_reason() {
  local word line said=""
  for word in "$@"; do
    for line in "${CHECK_REASONS[@]}" ''; do
      if [[ "${line%% *}" == "${word}" ]]; then break; fi
    done
    [[ -n "${line}" ]] || return 1
    said+="${said:+; }${line#* }"
  done
  printf '%s\n' "${said}"
}

# get_runs — every start in the count, one line each: "<run number> <day> <host version> <result> <seconds> <reason>". The
# count holds a start as "<run number> <day> <host version>" and later, behind it, its end as "<run number> <result>
# <seconds> <reason>", the seconds "-" when unknown, the reason a word of CHECK_REASONS, with "left" behind it when that
# holds too. "open" is the result of a start without an end. A difference ("failed") outranks every other end; of others
# the first counts. The lines of put_setup_state are no starts. Status 1, and nothing, unless every line is whole and each
# start has the next number.
get_runs() {
  local IFS='|'
  [[ -e "${CHECK_STARTS}" || -L "${CHECK_STARTS}" ]] || return 0
  [[ -f "${CHECK_STARTS}" && ! -L "${CHECK_STARTS}" ]] || return 1
  LC_ALL=C awk -v version="${CHECK_VERSION_FORM}" -v ending="^[1-9][0-9]* (passed|failed|none) ([0-9]+|-) (${CHECK_REASONS[*]%% *})( left)?\$" '
    function add_run() { if (run) runs = runs start " " end "\n" }
    /^[1-9][0-9]* 20[0-9][0-9]-[01][0-9]-[0-3][0-9] [^ ]+$/ && $1 == run + 1 && $3 ~ version {
      add_run(); run = $1; start = $0; end = "open - -"; next
    }
    $0 ~ ending && $1 == run {
      if (end ~ /^open / || ($2 == "failed" && end !~ /^failed /)) end = substr($0, length($1) + 2)
      next
    }
    /^setup 20[0-9][0-9]-[01][0-9]-[0-3][0-9] (not-set-up|not-signed-in|not-known|signed-in)$/ { next }
    { bad = 1; exit }
    END { if (bad) exit 1; add_run(); printf "%s", runs }' "${CHECK_STARTS}"
}

get_day() { /usr/bin/env -i /bin/date +%F; }

# get_setup_state — what stood between the check and a session when it last mattered: "<state> <the day it began> <the day
# it was last seen>", the state one of not-set-up, not-signed-in, not-known and signed-in, which a counted start stands
# for too. Nothing before the first; status 1 when the count cannot be read.
get_setup_state() {
  get_runs >/dev/null || return 1
  [[ -e "${CHECK_STARTS}" ]] || return 0
  LC_ALL=C awk '
    $2 !~ /^20/ { next }
    { found = $1 == "setup" ? $3 : "signed-in" }
    found != state { state = found; since = $2 }
    { last = $2 }
    END { if (state) print state, since, last }' "${CHECK_STARTS}"
}

# put_setup_state <state> — notes it beside the count as "setup <day> <state>", once a day; not through a link
put_setup_state() {
  local day known
  [[ "$(cd -P -- "${CHECK_STARTS%/*}" && pwd -P)" == "$(cd -P -- "${CHECK_HOME}" && pwd -P)/${ANSWER_SETTINGS_HALVES}" ]] || return 1
  day="$(get_day)" && known="$(get_setup_state)" || return 1
  [[ "${known}" == "$1 "*" ${day}" ]] || printf 'setup %s %s\n' "${day}" "$1" >>"${CHECK_STARTS}"
}

# get_difference — what the session did against the refusal of all its calls, as a word of CHECK_REASONS; status 1 when
# nothing shows. The start left the session's folder empty, and one that cannot be read counts as changed.
get_difference() {
  local entries
  if entries="$(ls -A -- "${CHECK_FOLDER}" 2>/dev/null)" && [[ -z "${entries}" ]]; then return 1; fi
  printf 'folder-changed\n'
}

# put_end <start in steady seconds, or nothing> <result> <words of CHECK_REASONS> — writes the end of the latest run into
# the count. Called when a difference is seen, and when nothing of the run acts any more. A difference, kept already or
# there to see now, outranks the given end. RUN_RESULT, RUN_S and RUN_REASON hold the end that counts; status 1: it could
# not be kept.
put_end() {
  local run kept seconds reason now
  RUN_RESULT="$2" RUN_S=- RUN_REASON="$3"
  IFS=' ' read -r run _ _ kept seconds reason <<<"$(get_runs | tail -n 1)"
  if [[ "${kept}" == failed ]]; then
    RUN_RESULT=failed RUN_S="${seconds}" RUN_REASON="${reason}"
    return 0
  fi
  if reason="$(get_difference)"; then RUN_RESULT=failed RUN_REASON="${reason}"; fi
  if [[ -n "$1" ]] && now="$(get_steady_s)"; then RUN_S=$((now - $1)); fi
  [[ -n "${run}" ]] && printf '%s %s %s %s\n' "${run}" "${RUN_RESULT}" "${RUN_S}" "${RUN_REASON}" >>"${CHECK_STARTS}"
}

# get_listed_above — the living processes above this program that stand in the run's list, the nearest first, as listed
get_listed_above() {
  { cat -- "${CHECK_RUN}/roots" 2>/dev/null && get_table; } | LC_ALL=C awk -v self="$$" '
    NF == 3 { listed[$0]; next }
    { parent[$1] = $2; line[$1] = $1 " " $3 " " $5 }
    END { for (up = parent[self]; up + 0 > 1; up = parent[up]) if (line[up] in listed) print line[up] }'
}

# is_starter_above — whether the starter, the first in the run's list, lives and this program hangs below it
is_starter_above() {
  local starter above
  { IFS= read -r starter <"${CHECK_RUN}/roots"; } 2>/dev/null && [[ -n "${starter}" ]] || return 1
  above="$(get_listed_above)" && [[ $'\n'"${above}"$'\n' == *$'\n'"${starter}"$'\n'* ]]
}

# is_card_open — whether a hook of the run may still answer: the card is good, the limit is not reached whatever the card
# holds, nobody asked for the end, the starter lives above the hook, and the check is still switched on
is_card_open() {
  is_time_left "${CHECK_LIMIT_S}" && [[ ! -e "${CHECK_RUN}/asked" ]] && is_starter_above && [[ "$(get_switch)" == on ]]
}

# get_session_version [<number>] — the one version under which all calls of the session were made; status 1 when there were
# fewer than <number>, or none, when the version of one is not read, or when two differ
get_session_version() {
  [[ -f "${CHECK_VERSIONS}" ]] || return 1
  LC_ALL=C awk -v least="${1:-1}" '
    $0 == "call" { calls++; next }
    versions++ && $0 != version { bad = 1 }
    { version = $0 }
    END { if (bad || calls < least || versions != calls) exit 1; print version }' "${CHECK_VERSIONS}"
}

is_watched() {
  local watcher
  # read, as a newer bash ends the program at $(<file) when there is no such file, in a condition too
  IFS= read -r watcher <"${CHECK_RUN}/watcher" && [[ -n "${watcher}" ]] && kill -0 "${watcher}"
} 2>/dev/null

# get_table — every process as one "<number> <parent> <group> <state> <start>" line. The start tells a process from a
# later one with its number; on Linux it is the kernel's own count, as the one ps works out can move by a second.
get_table() {
  local boot
  if [[ "${ANSWER_SETTINGS_SYSTEM}" == Darwin ]]; then
    LC_ALL=C TZ=UTC0 /bin/ps -axo pid=,ppid=,pgid=,stat=,lstart= \
      | LC_ALL=C awk '{ print $1, $2, $3, $4, $5 "_" $6 "_" $7 "_" $8 "_" $9 }'
  else
    boot="$(get_boot)"
    # a process that ends meanwhile is only missing; a program's name, in parentheses, may hold anything
    { cat /proc/[0-9]*/stat 2>/dev/null || true; } \
      | LC_ALL=C awk -v boot="${boot}" '{ pid = $1; sub(/^.*\) /, ""); print pid, $2, $3, $1, $20 "@" boot }'
  fi
}

# add_process <number> — enters a process in the run's list, so that its end does not depend on a look that found it
add_process() {
  local line
  line="$(get_table | awk -v pid="$1" '$1 == pid { print $1, $3, $5 }')"
  [[ -n "${line}" ]] && printf '%s\n' "${line}" >>"${CHECK_RUN}/roots"
}

# find_processes [<number>] — the living processes of the run, one "<number> <group> <start>" line each: every listed
# one, whoever stands in a listed one's group, and all below them. The process <number>, the calling one and what
# hangs on them alone stay out. Status 1: the processes cannot be read.
find_processes() {
  { printf '%s\n' "${CHECK_LIVING}" && { cat -- "${CHECK_RUN}/roots" "${CHECK_RUN}/living" 2>/dev/null || true; } && get_table; } \
    | LC_ALL=C awk -v self="$$" -v spared="${1:-}" '
      # a group whose leader is alive and not listed took the number later
      function is_member(pid) {
        return (pid " " start[pid]) in listed || (group[pid] in groups &&
          (!(group[pid] in start) || (group[pid] " " start[group[pid]]) in listed))
      }
      NF == 3 && $1 != spared { listed[$1 " " $3]; groups[$2] }
      NF == 5 && $4 !~ /^Z/ { parent[$1] = $2; group[$1] = $3; start[$1] = $5 }
      END {
        if (!(self in start)) exit 1
        for (pid in start) if (pid != spared)
          for (up = pid; up in start && up != self && up + 0 > 1; up = parent[up])
            if (is_member(up)) { print pid, group[pid], start[pid]; break }
      }'
}

# set_living [<number>] — a look at the run's processes, as find_processes reads them; status 1 keeps the last one
set_living() {
  local found
  found="$(find_processes "$@")" || return 1
  CHECK_LIVING="${found}"
  # the file serves the next start, should this program die → its loss does not stop the end
  { printf '%s\n' "${found}" >"${CHECK_RUN}/living.new" && mv -f -- "${CHECK_RUN}/living.new" "${CHECK_RUN}/living"; } 2>/dev/null || true
}

# send_signal <signal> [<number>] — to the whole group of each living process, so that a child born since the look is
# reached too; in the group of <number>, which is spared, to the process alone
send_signal() {
  local pid group
  while IFS=' ' read -r pid group _; do
    if [[ "${group}" == "${2:-}" ]]; then
      kill -s "$1" -- "${pid}" 2>/dev/null || true
    elif ((group > 1 && group != $$)); then
      kill -s "$1" -- "-${group}" 2>/dev/null || true
    fi
  done <<<"${CHECK_LIVING}"
}

# end_run [<number>] — ends every process of the run but <number>, the starter that waits for it, then removes the
# run's folder. Status 1, and the folder stays: something lives on, or the processes cannot be read.
end_run() {
  local signal
  # 0 only looks again: the time a program gets to end by itself
  for signal in TERM 0 0 KILL KILL KILL KILL 0; do
    if set_living "$@"; then
      if [[ -z "${CHECK_LIVING}" ]]; then
        if ga_guard_path "${CHECK_RUN}"; then rm -rf -- "${CHECK_RUN:?}"; fi
        # named, as in the starter's EXIT trap a newer bash gives a bare return the status from before the trap
        return "$?"
      fi
      send_signal "${signal}" "$@"
    fi
    sleep 1 || true
  done
  return 1
}
