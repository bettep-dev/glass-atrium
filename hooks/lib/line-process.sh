#!/usr/bin/env bash
# SC2034: the _GA_LINE_* globals are results read by hooks/lib/line-store.sh and scripts/ga-wait.sh.
# shellcheck disable=SC2034
#
# line-process.sh — whether a process named by its number and start time still runs, and who started whom. Sourced.
# Not the check of scripts/lib/apply-lock.sh: that one works together with an age limit and reads the start time in the
# caller's own locale and time zone; a lease has no age limit, so a second reading of a living holder must not differ.

_GA_LINE_PROCESSES=""
_GA_LINE_PROCESS_ASKED=""
_GA_LINE_PROCESS_UID=""
_GA_LINE_PROCESS_START=""
_GA_LINE_PROCESS_NAME=""
_GA_LINE_KIN_ANCESTORS=""
_GA_LINE_KIN_COUNT=0
# The program of the process a session runs in. For bash and awk alike, so [.] and no backslash.
readonly _GA_LINE_HOST_PATTERN='^claude([.]exe)?$|^claude |/claude([.]exe)?$|/claude/versions/'

# Reads the processes $@ in one call into _GA_LINE_PROCESSES, one "<number> <user> <state> <start> <program>" line each.
# The caller's own number is among $@: its line is the proof that the table could be read (line_process_find).
line_process_load() { line_process_load_columns uid "$@"; }

# As line_process_load, for a caller that may read a process's state and start alone: the number stands in for the
# user, and the program is empty.
line_process_load_state() { line_process_load_columns pid "$@"; }

# $1 = the column in the user's place: uid, which brings the program along, or pid, which does not.
line_process_load_columns() {
  local IFS=' ' columns=(-o pid= -o "$1=" -o stat= -o lstart=)
  [[ "$1" == pid ]] || columns+=(-o comm=)
  shift
  _GA_LINE_PROCESS_ASKED=" $* "
  # shellcheck disable=SC2312  # a failed ps leaves no line of this process, which reads as unknown
  _GA_LINE_PROCESSES="$(LC_ALL=C TZ=UTC0 ps -A "${columns[@]}" 2>/dev/null \
    | LC_ALL=C awk -v asked="${_GA_LINE_PROCESS_ASKED}" 'index(asked, " " $1 " ") && NF >= 8 {
        name = $9
        for (i = 10; i <= NF; i++) name = name " " $i
        print $1, $2, $3, $4 "_" $5 "_" $6 "_" $7 "_" $8, name
      }')" || _GA_LINE_PROCESSES=""
}

# Sets _GA_LINE_PROCESS_UID, _START and _NAME for process $1. Status 0 = it runs · 1 = it is gone, or has ended and
# only waits to be collected · 2 = unknown: the table could not be read, or $1 was not asked for.
line_process_find() {
  local pid user state start name is_readable=0 is_found=0
  _GA_LINE_PROCESS_UID="" _GA_LINE_PROCESS_START="" _GA_LINE_PROCESS_NAME=""
  while IFS=' ' read -r pid user state start name; do
    if [[ "${pid}" == "$$" ]]; then is_readable=1; fi
    if [[ "${pid}" == "$1" && "${state}" != [ZX]* ]]; then
      is_found=1
      _GA_LINE_PROCESS_UID="${user}" _GA_LINE_PROCESS_START="${start}" _GA_LINE_PROCESS_NAME="${name}"
    fi
  done <<<"${_GA_LINE_PROCESSES}"
  ((is_readable == 1)) && [[ "${_GA_LINE_PROCESS_ASKED}" == *" $1 "* ]] || return 2
  ((is_found == 1)) || return 1
  line_process_set_exact_start "$1"
}

# Linux: ps works the start time out of the clock, so two readings of one process can lie a second apart. The kernel's
# own count since the boot does not move; the boot's id keeps it from meaning another process after a restart.
line_process_set_exact_start() {
  local line boot="" fields
  [[ -r /proc/self/stat && -r /proc/sys/kernel/random/boot_id ]] || return 0
  _GA_LINE_PROCESS_START=""
  { IFS= read -r line <"/proc/$1/stat" && IFS= read -r boot </proc/sys/kernel/random/boot_id; } 2>/dev/null || return 0
  # the program's name stands in parentheses and may hold anything; the start is the 20th field behind it
  IFS=' ' read -r -a fields <<<"${line##*) }"
  [[ -z "${fields[19]:-}" ]] || _GA_LINE_PROCESS_START="${fields[19]}@${boot}"
}

# Status 0 = process $1 runs and started at $2 · 1 = gone, or the number belongs to another process · 2 = unknown.
line_process_check() {
  local state=0
  line_process_find "$1" || state=$?
  ((state == 0)) || return "${state}"
  [[ -n "${_GA_LINE_PROCESS_START}" ]] || return 2
  [[ "${_GA_LINE_PROCESS_START}" == "$2" ]]
}

# True for the process a session runs in (number $1, program $2): it outlives every script an agent starts, so a lease
# of its own would never end. CLAUDE_PID names it where the program's name does not; the variable can only add a refusal.
line_process_is_host() {
  local LC_ALL=C
  [[ "$2" =~ ${_GA_LINE_HOST_PATTERN} || "$1" == "${CLAUDE_PID:-}" ]]
}

# Sets _GA_LINE_KIN_ANCESTORS to this process's ancestors (" 12 7 ") and _GA_LINE_KIN_COUNT to how many of the processes
# $@ come from the same caller: the highest session host above it, or without one the topmost process below process 1.
# A host is known by its program alone here: with CLAUDE_PID a call could name a host right above itself and so count
# nothing but its own processes. Status 1 = the table could not be read.
line_process_load_kin() {
  local IFS=' ' kin
  _GA_LINE_KIN_ANCESTORS="" _GA_LINE_KIN_COUNT=0
  # shellcheck disable=SC2312  # a failed ps leaves no line of this process, which ends the awk with status 1
  kin="$(LC_ALL=C ps -A -o pid= -o ppid= -o comm= 2>/dev/null \
    | LC_ALL=C awk -v self="$$" -v waiting="$*" -v hosts="${_GA_LINE_HOST_PATTERN}" '
      { pid = $1; parent[pid] = $2; sub(/^ *[0-9]+ +[0-9]+ +/, ""); is_host[pid] = $0 ~ hosts }
      function top(pid, steps, host) {
        for (steps = 0; steps < 500 && parent[pid] > 1; steps++) { if (is_host[pid]) host = pid; pid = parent[pid] }
        return is_host[pid] || !host ? pid : host
      }
      END {
        if (!(self in parent)) exit 1
        for (pid = self; parent[pid] > 1 && steps < 500; steps++) { pid = parent[pid]; line = line " " pid }
        count = split(waiting, waiter, " ")
        for (i = 1; i <= count; i++) if (waiter[i] in parent && top(waiter[i]) == top(self)) kin++
        print kin + 0 line " "
      }')" || return 1
  _GA_LINE_KIN_COUNT="${kin%% *}"
  _GA_LINE_KIN_ANCESTORS=" ${kin#* }"
}
