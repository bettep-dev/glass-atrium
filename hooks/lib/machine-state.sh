#!/usr/bin/env bash
# machine-state.sh — how loaded this machine is: fresh readings of it, the one decision that turns readings
# into a state with its reason, and the one view of the agents that run on it. The decision sees readings and
# settings only, never who asks.
# A record is one line of key=value words, the last word of a key counting. A reading is a number, `failed`
# (not read, or no number) or `absent` (this system has no such sign); percents are whole, rounded down.
# Declaration-only. The sourcing script loads hook-utils.sh first (its data folder, its scripts/lib path and
# the live-agent markers). Bash 3.2+ (macOS stock).
# shellcheck disable=SC2154  # hook-utils.sh sets HOOK_DATA_DIR
# shellcheck disable=SC2312  # a command that fails here is a reading that failed: its empty text is the answer

# An inherited _MACHINE_STATE_LOADED is not this shell's mark: it is not readonly, so the unset removes it.
unset -v _MACHINE_STATE_LOADED 2>/dev/null || true
# shellcheck disable=SC2317  # source-context-unaware false positive on this double-source guard
if [[ -n "${_MACHINE_STATE_LOADED:-}" ]]; then
  return 0 2>/dev/null || true
fi
readonly _MACHINE_STATE_LOADED=1
readonly _MACHINE_STATE_DIR="${BASH_SOURCE[0]%/*}"

# Prints the raw text of one source: the only place that asks the system. Named by full path where the path is
# fixed, so a caller's search path cannot put another program there. Args: $1=source, $2=seconds (sampled
# sources). Status 2 = this system does not have the source; any other non-zero status = it failed.
machine_read_source() {
  local -x LC_ALL=C
  case "$1" in
    platform)
      if [[ -r /proc/meminfo ]]; then printf 'Linux\n'; else [[ -x /usr/bin/vm_stat ]] && printf 'Darwin\n'; fi
      ;;
    sysctl) /usr/sbin/sysctl hw.ncpu vm.loadavg kern.boottime kern.memorystatus_vm_pressure_level ;;
    vm_stat) /usr/bin/vm_stat ;;
    heat)
      [[ -x /usr/bin/notifyutil ]] || return 2
      /usr/bin/notifyutil -g com.apple.system.thermalpressurelevel
      ;;
    iostat) /usr/sbin/iostat -C -n 0 -w 1 -c "$(($2 + 1))" ;;
    cores) nproc ;;
    loadavg | stat | meminfo | vmstat) cat "/proc/$1" ;;
    psi)
      [[ -e /proc/pressure/memory ]] || return 2
      cat /proc/pressure/memory
      ;;
    cpu_ticks) _machine_read_cpu_ticks "$2" ;;
    disk) df -Pk -- "${HOME}" ;;
    *) return 1 ;;
  esac 2>/dev/null
}

# The kernel's processor counters at the start and after each of $1 seconds.
_machine_read_cpu_ticks() {
  local second line
  for ((second = 0; second <= $1; second++)); do
    ((second == 0)) || sleep 1
    IFS= read -r line </proc/stat || return 1
    printf '%s\n' "${line}"
  done
}

# Raw text of the sources, each under its @name line → one record of every reading below, in that order.
# Memory in use, three ways: what programs hold plus the fixed and the compressed part (the one the decision
# reads) · the fixed and the compressed part alone · everything that is not unused, file caches included.
# ponytail: 10 % of stalled time stands for the warning and the critical level on Linux, unmeasured — both only slow.
# shellcheck disable=SC2016  # awk program text
readonly _MACHINE_READINGS_AWK='
function is_number(v) { return v ~ /^[0-9]+([.][0-9]+)?$/ }
function get_share(part, whole) { return whole > 0 ? int(100 * (part > 0 ? part : 0) / whole) : "failed" }
function has_pages(names,   list, count, i) {
  count = split(names, list, "|")
  for (i = 1; i <= count; i++) if (!is_number(page[list[i]])) return 0
  return 1
}
function set_memory(total, held, idle, unused) {
  value["memory"] = get_share(held, total)
  value["memory_fixed"] = get_share(total - idle, total)
  value["memory_touched"] = get_share(total - unused, total)
}
function set_macos_memory(   unused, idle, fixed) {
  unused = page["Pages free"] + page["Pages speculative"]
  idle = unused + page["Pages active"] + page["Pages inactive"]
  fixed = page["Pages wired down"] + page["Pages occupied by compressor"]
  set_memory(idle + page["Pages throttled"] + fixed, page["Anonymous pages"] - page["Pages purgeable"] + fixed, idle, unused)
}
/^@/ { source = substr($0, 2); next }
$0 == "absent" { value[source == "psi" ? "pressure" : source] = "absent"; next }
$1 == "hw.ncpu:" { value["cores"] = $2 }
$1 == "vm.loadavg:" { value["load"] = $3 }
$1 == "kern.boottime:" { sub(/,$/, "", $5); value["boot"] = $5 }
$1 == "kern.memorystatus_vm_pressure_level:" { value["pressure"] = $2 }
source == "vm_stat" || source == "meminfo" { split($0, part, ":"); gsub(/[^0-9]/, "", part[2]); page[part[1]] = part[2] }
source == "cores" { value["cores"] = $1 }
source == "loadavg" { value["load"] = $1 }
source == "stat" && $1 == "btime" { value["boot"] = $2 }
source == "vmstat" && $1 == "pswpout" { value["swapouts"] = $2 }
source == "psi" { split($2, part, "="); stalled[$1] = part[2] }
source == "heat" { value["heat"] = $NF }
source == "disk" { for (i = 2; i <= NF; i++) if ($i ~ /^[0-9]+%$/) { if (is_number($(i - 1))) value["disk_free_mb"] = int($(i - 1) / 1024); break } }
END {
  if (has_pages("Swapouts")) value["swapouts"] = page["Swapouts"]
  if (has_pages("Pages free|Pages active|Pages inactive|Pages speculative|Pages throttled|Pages wired down|Pages purgeable|Anonymous pages|Pages occupied by compressor")) set_macos_memory()
  else if (has_pages("MemTotal|MemFree|MemAvailable|Active|Inactive"))
    set_memory(page["MemTotal"], page["MemTotal"] - page["MemAvailable"], page["MemFree"] + page["Active"] + page["Inactive"], page["MemFree"])
  if (is_number(stalled["some"]) && is_number(stalled["full"])) value["pressure"] = stalled["full"] + 0 >= 10 ? 4 : (stalled["some"] + 0 >= 10 ? 2 : 1)
  count = split("cores load boot memory memory_fixed memory_touched pressure swapouts heat disk_free_mb", key, " ")
  for (i = 1; i <= count; i++) {
    reading = value[key[i]]
    printf "%s%s=%s", (i > 1 ? " " : ""), key[i], (is_number(reading) || reading == "absent" ? reading : "failed")
  }
  print ""
}'

# The record of every reading the given sources hold; the others read as failed. Args: source names
_machine_get_record() {
  local source text rc
  for source in "$@"; do
    rc=0
    text="$(machine_read_source "${source}")" || rc=$?
    ((rc != 2)) || text=absent
    printf '@%s\n%s\n' "${source}" "${text}"
  done | LC_ALL=C awk "${_MACHINE_READINGS_AWK}"
}

# The value of one word of a record, nothing when it has none. Args: $1=record, $2=key
machine_get_word() {
  local rest=" $1"
  [[ "${rest}" == *" $2="* ]] || return 0
  rest="${rest##* "$2"=}"
  printf '%s\n' "${rest%% *}"
}

# Every reading but the processor share, as one record.
machine_get_signs() {
  local platform
  platform="$(machine_read_source platform)" || platform=""
  case "${platform}" in
    Darwin) _machine_get_record sysctl vm_stat heat disk ;;
    Linux) _machine_get_record cores loadavg stat meminfo vmstat psi heat disk ;;
    *) _machine_get_record ;;
  esac
}

# The last boot in epoch seconds, nothing when it cannot be read.
machine_get_boot() {
  local platform source=stat boot
  platform="$(machine_read_source platform)" || platform=""
  [[ "${platform}" != Darwin ]] || source=sysctl
  boot="$(machine_get_word "$(_machine_get_record "${source}")" boot)"
  [[ "${boot}" == failed ]] || printf '%s\n' "${boot}"
}

# Processor share in use over each of the next $1 seconds, one line a second, oldest first; `failed` for a
# second that was not read.
machine_get_cpu_samples() {
  local source=iostat platform
  platform="$(machine_read_source platform)" || platform=""
  [[ "${platform}" != Linux ]] || source=cpu_ticks
  # iostat's first row is the average since boot, the first tick line the start of the first second.
  # shellcheck disable=SC2016  # awk program text
  { machine_read_source "${source}" "$1" || true; } | LC_ALL=C awk -v seconds="$1" '
    function put(share) { if (lines < seconds) { print share; lines++ } }
    $1 == "cpu" && NF > 5 {
      total = 0
      for (i = 2; i <= 9 && i <= NF; i++) total += $i
      idle = $5 + $6
      if (seen++) put(total > last_total ? int(100 - 100 * (idle - last_idle) / (total - last_total)) : "failed")
      last_total = total; last_idle = idle
    }
    $1 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/ && seen++ { put(100 - $3) }
    END { while (lines < seconds) put("failed") }'
}

# The average of the last $1 lines of stdin (machine_get_cpu_samples); `failed` unless more than half are numbers.
machine_get_average() {
  LC_ALL=C awk -v seconds="$1" '
    NF { line[++count] = $1 }
    END {
      first = count > seconds ? count - seconds + 1 : 1
      for (i = first; i <= count; i++) if (line[i] ~ /^[0-9]+$/) { sum += line[i]; numbers++ }
      if (2 * numbers > count - first + 1) print int(sum / numbers); else print "failed"
    }'
}

# The processor share as a call that just arrives reads it: one second at the free share ($1) or under it is
# enough; a busier second is too jumpy to judge by, so it is averaged with the nine after it.
machine_get_cpu() {
  local first share seconds=1
  first="$(machine_get_cpu_samples 1)"
  share="$(machine_get_average 1 <<<"${first}")"
  if [[ "${share}" != failed ]] && ((share > $1)); then
    seconds=10
    share="$(machine_get_average "${seconds}" <<<"${first}"$'\n'"$(machine_get_cpu_samples 9)")"
  fi
  printf 'cpu=%s cpu_seconds=%s\n' "${share}" "${seconds}"
}

# Everything the decision reads, fresh, as one record. Args: $1=settings, $2=processor words of the caller's
# own (default: read now)
machine_get_readings() {
  local cpu="${2:-}" signs now stored
  [[ -n "${cpu}" ]] || cpu="$(machine_get_cpu "$(machine_get_word "$1" cpu_free)")"
  signs="$(machine_get_signs)"
  now="$(date +%s)"
  stored="$(machine_get_stored_swapouts "${now}" "$(machine_get_word "${signs}" swapouts)" "$(machine_get_word "$1" longest_look)")"
  printf 'time=%s %s %s swapouts_stored=%s\n' "${now}" "${cpu}" "${signs}" "${stored}"
}

# One count for every caller, so two sessions judge the same moment alike.
_machine_get_swap_file() {
  printf '%s\n' "${HOOK_DATA_DIR}/machine-swapouts"
}

# The stored count of swap-outs, or `none` when nothing comparable is stored: no count, one older than the
# longest look, or one from before the system's own count began anew. Args: $1=now, $2=count now, $3=longest look
machine_get_stored_swapouts() {
  local file stored_at="" stored=""
  file="$(_machine_get_swap_file)"
  IFS=' ' read -r stored_at stored 2>/dev/null <"${file}" || true
  if [[ "${stored_at}" =~ ^[0-9]+$ && "${stored}" =~ ^[0-9]+$ && "$2" =~ ^[0-9]+$ ]] \
    && (($1 >= stored_at && $1 - stored_at <= $3 && $2 >= stored)); then
    printf '%s\n' "${stored}"
  else
    printf 'none\n'
  fi
}

# Stores the count the next calls compare with; a count that was not read is not stored. Args: $1=now, $2=count now
machine_set_stored_swapouts() {
  local file
  [[ "$2" =~ ^[0-9]+$ ]] || return 0
  file="$(_machine_get_swap_file)"
  { mkdir -p -- "${file%/*}" && printf '%s %s\n' "$1" "$2" >"${file}.$$" && mv -f -- "${file}.$$" "${file}"; } 2>/dev/null || true
}

# The settings of [load_limit] in config.toml as one record, read anew at every call. A value that is missing
# or out of range is its default.
machine_get_settings() {
  local lib="${_HOOK_UTILS_SCRIPTS_LIB:-}/atrium-config.sh"
  if ! declare -F atrium_toml_get >/dev/null && [[ -r "${lib}" ]]; then
    # shellcheck source-path=SCRIPTDIR source=../../scripts/lib/atrium-config.sh
    source "${lib}"
  fi
  printf 'memory_full=%s cpu_full=%s cpu_free=%s signs=%s longest_look=%s\n' \
    "$(_machine_get_number memory_full_percent 90 1 100)" \
    "$(_machine_get_number cpu_full_percent 90 1 100)" \
    "$(_machine_get_number cpu_free_percent 60 0 100)" \
    "$(_machine_get_counted_signs)" \
    "$(_machine_get_number longest_look_seconds 300 1 86400)"
}

_machine_get_config() {
  ! declare -F atrium_toml_get >/dev/null || atrium_toml_get '[load_limit]' "$1"
}

# Args: $1=key, $2=default, $3=least, $4=most
_machine_get_number() {
  local value
  value="$(_machine_get_config "$1")"
  if [[ "${value}" =~ ^[0-9]{1,6}$ ]] && ((10#${value} >= $3 && 10#${value} <= $4)); then
    printf '%s\n' "$((10#${value}))"
  else
    printf '%s\n' "$2"
  fi
}

# The signs that count: a comma list out of pressure, swap and heat, or `none`.
_machine_get_counted_signs() {
  local value sign='(pressure|swap|heat)'
  value="$(_machine_get_config signs)"
  value="${value// /}"
  [[ "${value}" =~ ^(none|${sign}(,${sign})*)$ ]] || value=pressure,swap,heat
  printf '%s\n' "${value}"
}

# shellcheck disable=SC2016  # awk program text
readonly _MACHINE_STATE_AWK='
function is_number(v) { return v ~ /^[0-9]+$/ }
function is_from(key, line) { return is_number(value[key]) && value[key] + 0 >= line + 0 }
function has_sign(sign) { return index("," value["signs"] ",", "," sign ",") > 0 }
function add(list, text) { return list (list == "" ? "" : "; ") text }
function get_over() {
  over = ""
  if (is_from("memory", value["memory_full"])) over = add(over, "memory in use " value["memory"] " %, full from " value["memory_full"] " %")
  if (has_sign("heat") && is_from("heat", 2)) over = add(over, "heavy heat, level " value["heat"])
  return over
}
function get_strain() {
  strain = ""
  if (has_sign("pressure") && is_from("pressure", 2)) strain = add(strain, "memory pressure " (is_from("pressure", 4) ? "critical" : "at warning"))
  if (has_sign("swap") && is_number(value["swapouts_stored"]) && is_from("swapouts", value["swapouts_stored"] + 1))
    strain = add(strain, "memory written out to disk, " (value["swapouts"] - value["swapouts_stored"]) " swap-outs since the stored count")
  if (has_sign("heat") && value["heat"] == 1) strain = add(strain, "moderate heat")
  return strain
}
function get_failed(   key, count, i, list) {
  count = split("cpu memory pressure swapouts heat", key, " ")
  numbers = 0
  for (i = 1; i <= count; i++) {
    if (is_number(value[key[i]])) numbers++
    else if (value[key[i]] != "absent") list = list (list == "" ? "; not read: " : ", ") key[i]
  }
  return list
}
function get_cpu_state() {
  if (!is_number(value["cpu"])) return "busy processor share unknown, taken as over " value["cpu_free"] " %"
  if (is_from("cpu", value["cpu_full"])) return "cpu-full processor " value["cpu"] " % in use, full from " value["cpu_full"] " %, no sign of strain"
  if (value["cpu"] + 0 > value["cpu_free"] + 0) return "busy processor " value["cpu"] " % in use, over " value["cpu_free"] " %"
  return "free processor " value["cpu"] " % in use"
}
{
  split("", value)
  count = split(settings " " $0, word, " ")
  for (i = 1; i <= count; i++) { at = index(word[i], "="); value[substr(word[i], 1, at - 1)] = substr(word[i], at + 1) }
  over = get_over(); strain = get_strain(); failed = get_failed()
  if (over != "") print "over-limit " over (strain == "" ? "" : "; " strain) failed
  else if (strain != "") print "strained " strain failed
  else if (!numbers) print "unknown no reading of this machine" failed
  else print get_cpu_state() failed
}'

# The state of the machine for each record on stdin (machine_get_readings), one line each: the state word, then
# its reason. Args: $1=settings (machine_get_settings)
#   free        processor share at the free share or under it, no sign of strain
#   busy        processor share over that, or not read
#   cpu-full    processor share at its full line, no sign of strain
#   strained    a sign of strain that counts, at any processor share
#   over-limit  memory at its full line, or heavy heat
#   unknown     nothing could be read
# The load is in the record and decides nothing. A reading that failed is named in the reason and never counts as strain.
machine_get_state() {
  LC_ALL=C awk -v settings="$1" "${_MACHINE_STATE_AWK}"
}

# Type and builder rule of each agent: the type comes from spawn_type.py when it is counted, since the file that
# names a teammate's type may not exist at its start. Until a type is known the agent counts as a builder; so does
# every built-in type but the few that never edit.
# shellcheck disable=SC2016  # python program text
readonly _MACHINE_AGENTS_PY='
import importlib.util, json, os, sys

NOT_BUILDERS = ("web-fetch", "Explore", "Plan", "claude-code-guide")

spec = importlib.util.spec_from_file_location("spawn_type", sys.argv[1])
spawn_type = importlib.util.module_from_spec(spec)
spec.loader.exec_module(spawn_type)
registry = spawn_type.get_registry_agents(None) or {}
own_profile = os.path.realpath(spawn_type.get_config_dir())


def read_marker(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            lines = handle.read(16384).split("\n")
    except OSError:
        return None
    return dict(line.split("=", 1) for line in lines if "=" in line)


def is_builder(found):
    if found.agent_type in registry:
        return registry[found.agent_type].get("rules", {}).get("scope") == "scoped/scope-dev.md"
    return found.discarded not in NOT_BUILDERS


def get_agent(path, marker):
    agent_id, session, transcript = os.path.basename(path), marker.get("session", ""), marker.get("transcript", "")
    found = spawn_type.resolve(marker.get("type", ""), agent_id, session, transcript)
    profile = transcript.partition("/projects/")[0] if "/projects/" in transcript else ""
    started = marker.get("started", "")
    return {
        "id": agent_id, "type": found.agent_type or None, "name": found.name or None,
        "is_builder": is_builder(found), "session": session or None, "project": marker.get("project") or None,
        "profile": profile or None, "is_here": os.path.realpath(profile) == own_profile if profile else None,
        "started": int(started) if started.isdigit() else None,
    }


paths = sorted(line for line in sys.stdin.read().split("\n") if line)
agents = [get_agent(path, marker) for path, marker in ((path, read_marker(path)) for path in paths) if marker is not None]
print(json.dumps({
    "live": len(agents),
    "builders": sum(agent["is_builder"] for agent in agents),
    "here": sum(agent["is_here"] is True for agent in agents),
    "elsewhere": sum(agent["is_here"] is False for agent in agents),
    "unknown": sum(agent["is_here"] is None for agent in agents),
    "list": agents,
}))'

# The live agents of every session and profile of this install as one JSON object: how many, how many of them
# builders, how many in the profile of the caller, in another one and in none that is known, then one entry
# each. rc 1 = the markers or their types cannot be read.
machine_get_agents() {
  local markers
  # shellcheck disable=SC2310  # its status 1 is passed on
  markers="$(hook_find_live_children)" || return 1
  python3 -I -S -c "${_MACHINE_AGENTS_PY}" "${_MACHINE_STATE_DIR}/spawn_type.py" <<<"${markers}" || return 1
}
