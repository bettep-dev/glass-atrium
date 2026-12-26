#!/usr/bin/env bats
# machine-state.bats — hooks/lib/machine-state.sh: what each platform's raw text reads as, how the processor
# share is averaged, which settings count, and which state given readings lead to. Every reading comes from
# files (lib/machine-stand-in.bash), so no test measures or loads the machine it runs on.
# Mid-body `[[ ]]` is inert on bash 3.2 and gates on bash 5 → every assertion carries its own `return 1`.

# shellcheck source-path=SCRIPTDIR source=lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/lib/machine-stand-in.bash"

DEFAULTS="memory_full=90 cpu_full=90 cpu_free=60 signs=pressure,swap,heat longest_look=300"
CALM="cpu=30 memory=50 pressure=1 swapouts=100 swapouts_stored=100 heat=0"

setup() {
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/ga"
  export ATRIUM_CONFIG_TOML="${BATS_TEST_TMPDIR}/config.toml"
  # shellcheck source-path=SCRIPTDIR source=../hook-utils.sh
  source "${BATS_TEST_DIRNAME}/../hook-utils.sh"
  # shellcheck source-path=SCRIPTDIR source=../lib/machine-state.sh
  source "${BATS_TEST_DIRNAME}/../lib/machine-state.sh"
  eval "$(stand_in_reader)"
}

# <settings> <reading words> → the state word alone
state_of() {
  local state
  IFS=' ' read -r state _ <<<"$(machine_get_state "$1" <<<"$2")"
  printf '%s\n' "${state}"
}

# <name> <wanted> <got>
same() {
  [[ "$2" == "$3" ]] || {
    printf '%s: wanted [%s], got [%s]\n' "$1" "$2" "$3"
    return 1
  }
}

# <record> <word>... — the record holds every word
holds() {
  local record=" $1 " word
  shift
  for word in "$@"; do
    [[ "${record}" == *" ${word} "* ]] || {
      printf 'no %s in:%s\n' "${word}" "${record}"
      return 1
    }
  done
}

@test "macOS output gives every reading, and one vm_stat output gives all three shares of memory in use" {
  stand_in_macos
  holds "$(machine_get_signs)" cores=10 load=9.57 boot=1798006776 memory=72 memory_fixed=41 memory_touched=89 \
    pressure=1 swapouts=17268190 heat=0 disk_free_mb=408156 || return 1
}

@test "Linux files give every reading, with stalls on memory as the pressure level and heat as absent" {
  local row name psi level
  stand_in_linux
  holds "$(machine_get_signs)" cores=4 load=0.52 boot=1798006776 memory=50 memory_fixed=25 memory_touched=87 \
    pressure=1 swapouts=77 heat=absent disk_free_mb=20 || return 1
  for row in "some tasks stall|some avg10=10.00 x\nfull avg10=9.99 x\n|2" "all tasks stall|some avg10=40.00 x\nfull avg10=10.00 x\n|4"; do
    IFS='|' read -r name psi level <<<"${row}"
    printf '%b' "${psi}" >"${STAND_IN}/psi"
    holds "$(machine_get_signs)" "pressure=${level}" || {
      echo "${name}"
      return 1
    }
  done
  mv "${STAND_IN}/psi" "${STAND_IN}/psi.absent"
  holds "$(machine_get_signs)" pressure=absent || return 1
}

@test "a source that fails or prints no number reads as failed and is no sign of strain" {
  local row name source text words signs
  local -a wanted
  for row in "sysctl gone|sysctl||cores=failed load=failed boot=failed pressure=failed" \
    "sysctl garbled|sysctl|kern.memorystatus_vm_pressure_level: high|cores=failed pressure=failed" \
    "vm_stat gone|vm_stat||memory=failed memory_fixed=failed memory_touched=failed swapouts=failed" \
    "vm_stat cut short|vm_stat|Pages free: 99.|memory=failed swapouts=failed" \
    "heat garbled|heat|com.apple.system.thermalpressurelevel error|heat=failed" \
    "disk gone|disk||disk_free_mb=failed" \
    "unknown system|platform|Plan9|cores=failed memory=failed pressure=failed swapouts=failed heat=failed"; do
    IFS='|' read -r name source text words <<<"${row}"
    stand_in_macos
    mv "${STAND_IN}/${source}" "${STAND_IN}/gone"
    [[ -z "${text}" ]] || printf '%s\n' "${text}" >"${STAND_IN}/${source}"
    signs="$(machine_get_signs)"
    IFS=' ' read -r -a wanted <<<"${words}"
    holds "${signs}" "${wanted[@]}" || {
      echo "${name}"
      return 1
    }
    same "${name}" free "$(state_of "${DEFAULTS}" "cpu=30 swapouts_stored=17268190 ${signs}")" || return 1
  done
}

@test "the last boot reads as a number, and as nothing when it cannot be read" {
  stand_in_macos 1700000000
  same macOS 1700000000 "$(machine_get_boot)" || return 1
  stand_in_linux
  same Linux 1798006776 "$(machine_get_boot)" || return 1
  mv "${STAND_IN}/stat" "${STAND_IN}/gone"
  same unread "" "$(machine_get_boot)"
}

@test "processor samples leave out what was used before the first second, and a missing second reads as failed" {
  stand_in_macos
  stand_in_iostat 3 10 20
  same macOS "10 20 failed" "$(machine_get_cpu_samples 3 | paste -s -d ' ' -)" || return 1
  stand_in_linux
  printf 'cpu  900 0 0 100 0 0 0 0 0 0\ncpu  950 0 0 150 0 0 0 0 0 0\ncpu  960 0 0 180 60 0 0 0 0 0\n' >"${STAND_IN}/cpu_ticks.2"
  same Linux "50 10" "$(machine_get_cpu_samples 2 | paste -s -d ' ' -)" || return 1
  same "no source" "failed failed" "$(
    rm "${STAND_IN}/cpu_ticks.2"
    machine_get_cpu_samples 2 | paste -s -d ' ' -
  )"
}

@test "the average covers the last one, ten or thirty seconds, and fails when half of them were not read" {
  local samples
  samples="$(
    printf '100\n%.0s' {1..20}
    printf '40\n%.0s' {1..9}
    printf '70\n'
  )"
  same "one second" 70 "$(machine_get_average 1 <<<"${samples}")" || return 1
  same "ten seconds" 43 "$(machine_get_average 10 <<<"${samples}")" || return 1
  same "thirty seconds" 81 "$(machine_get_average 30 <<<"${samples}")" || return 1
  same "fewer than asked" 50 "$(machine_get_average 30 <<<$'40\n60')" || return 1
  same "half not read" failed "$(machine_get_average 4 <<<$'95\n95\nfailed\nfailed')" || return 1
  same "nothing" failed "$(machine_get_average 10 </dev/null)"
}

@test "one second at the free share settles the processor reading, a busier one is averaged over ten seconds" {
  stand_in_macos
  stand_in_iostat 9 100 100 100 100 100 100 100 100 100
  stand_in_iostat 1 60
  same "at the free share" "cpu=60 cpu_seconds=1" "$(machine_get_cpu 60)" || return 1
  stand_in_iostat 1 61
  same "above it" "cpu=96 cpu_seconds=10" "$(machine_get_cpu 60)" || return 1
  rm "${STAND_IN}/iostat.9"
  same "the ten seconds not read" "cpu=failed cpu_seconds=10" "$(machine_get_cpu 60)" || return 1
  rm "${STAND_IN}/iostat.1"
  same "not read at all" "cpu=failed cpu_seconds=1" "$(machine_get_cpu 60)"
}

@test "the state follows the decision table, for each sign at rest, where it slows and where it stops" {
  local row name change wanted
  for row in "calm||free" "CPU at the free share|cpu=60|free" "CPU above it|cpu=61|busy" "CPU just under full|cpu=89|busy" \
    "a full CPU without a sign of strain|cpu=90|cpu-full" "memory just under full|memory=89|free" \
    "memory full|memory=90|over-limit" "pressure warning|pressure=2|strained" "pressure critical|pressure=4|strained" \
    "swap-outs since the stored count|swapouts=101|strained" \
    "much swap in use, none of it new|swapouts=17268190 swapouts_stored=17268190|free" \
    "no stored count yet|swapouts=900 swapouts_stored=none|free" "moderate heat|heat=1|strained" "heavy heat|heat=2|over-limit" \
    "strain beside a full CPU|cpu=99 heat=1|strained" "full memory beside strain|memory=95 pressure=4|over-limit" \
    "CPU not read|cpu=failed|busy" "CPU not read beside strain|cpu=failed pressure=2|strained" \
    "memory not read|memory=failed|free" "a sign not read|pressure=failed heat=failed swapouts=failed|free" \
    "a sign this system lacks|heat=absent pressure=absent|free" \
    "nothing read|cpu=failed memory=failed pressure=failed swapouts=failed heat=absent|unknown"; do
    IFS='|' read -r name change wanted <<<"${row}"
    same "${name}" "${wanted}" "$(state_of "${DEFAULTS}" "${CALM} ${change}")" || return 1
  done
}

@test "the reason names what decided and what could not be read" {
  local answer
  answer="$(machine_get_state "${DEFAULTS}" <<<"${CALM} memory=93 pressure=2 heat=failed")"
  [[ "${answer}" == "over-limit "*"memory"*"93 %"*"pressure"*"not read: heat"* ]] || {
    echo "${answer}"
    return 1
  }
  answer="$(machine_get_state "${DEFAULTS}" <<<"${CALM} heat=absent")"
  [[ "${answer}" != *"not read"* ]] || {
    echo "a sign this system lacks counts as failed: ${answer}"
    return 1
  }
}

@test "the load never changes the state" {
  local base load
  for base in "${CALM}" "${CALM} cpu=95" "${CALM} heat=1" "${CALM} memory=91"; do
    for load in 0.01 20 400 failed; do
      same "load ${load}" "$(machine_get_state "${DEFAULTS}" <<<"${base}")" \
        "$(machine_get_state "${DEFAULTS}" <<<"${base} load=${load} cores=10")" || return 1
    done
  done
}

@test "a sign the settings leave out neither slows nor stops" {
  local row name signs change wanted
  for row in "pressure out|swap,heat|pressure=4|free" "swap out|pressure,heat|swapouts=999|free" "heat out|pressure,swap|heat=4|free" \
    "all out|none|pressure=4 swapouts=999 heat=4|free" "one left|heat|pressure=4 heat=1|strained" "memory is no such sign|none|memory=90|over-limit"; do
    IFS='|' read -r name signs change wanted <<<"${row}"
    same "${name}" "${wanted}" "$(state_of "${DEFAULTS} signs=${signs}" "${CALM} ${change}")" || return 1
  done
}

@test "a setting that is missing or out of range falls back to its default, and the template states the defaults" {
  local row name line
  same "no file" "${DEFAULTS}" "$(machine_get_settings)" || return 1
  for row in "over the range|memory_full_percent = 101" "under the range|cpu_full_percent = 0" "no number|cpu_free_percent = \"sixty\"" \
    "a fraction|cpu_free_percent = 60.5" "an unknown sign|signs = \"heat,noise\"" "an empty list|signs = \"\"" "no time|longest_look_seconds = 0"; do
    IFS='|' read -r name line <<<"${row}"
    printf '[load_limit]\n%s\n' "${line}" >"${ATRIUM_CONFIG_TOML}"
    same "${name}" "${DEFAULTS}" "$(machine_get_settings)" || return 1
  done
  ATRIUM_CONFIG_TOML="${STAND_IN_CHECKOUT}/config.toml.example"
  grep -q '^\[load_limit\]$' "${ATRIUM_CONFIG_TOML}" || {
    echo "no table in the template"
    return 1
  }
  same template "${DEFAULTS}" "$(machine_get_settings)"
}

@test "a changed setting acts on the next call" {
  same before free "$(state_of "$(machine_get_settings)" "${CALM}")" || return 1
  printf '[load_limit]\nmemory_full_percent = 50 # half\n' >"${ATRIUM_CONFIG_TOML}"
  same memory over-limit "$(state_of "$(machine_get_settings)" "${CALM}")" || return 1
  printf '[load_limit]\ncpu_full_percent = 30\nsigns = "none"\n' >"${ATRIUM_CONFIG_TOML}"
  same "processor and signs" cpu-full "$(state_of "$(machine_get_settings)" "${CALM} heat=4")"
}

@test "swap-outs are compared with one stored count until it is older than the longest look" {
  local row name now count wanted
  same "nothing stored" none "$(machine_get_stored_swapouts 1000 500 300)" || return 1
  machine_set_stored_swapouts 1000 500
  for row in "same moment|1000|500|500" "later|1300|900|500" "too old|1301|900|none" "the clock went back|999|900|none" \
    "the count began anew|1100|499|none" "count not read|1100|failed|none"; do
    IFS='|' read -r name now count wanted <<<"${row}"
    same "${name}" "${wanted}" "$(machine_get_stored_swapouts "${now}" "${count}" 300)" || return 1
  done
  machine_set_stored_swapouts 1100 failed
  same "a failed count is not stored" 500 "$(machine_get_stored_swapouts 1100 500 300)"
}
