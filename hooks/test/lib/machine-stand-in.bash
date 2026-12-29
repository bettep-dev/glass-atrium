#!/usr/bin/env bash
# machine-stand-in.bash — readings from files for the suites that load hooks/lib/machine-state.sh: the raw
# text of a source is the file of its name in STAND_IN (captured output), never this machine's own.
# A suite redefines the reader in its own shell or runs a linked tree; the library offers no switch for it.
# shellcheck disable=SC2154  # bats assigns BATS_TEST_DIRNAME and BATS_TEST_TMPDIR

STAND_IN_CHECKOUT="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
STAND_IN="${BATS_TEST_TMPDIR}/readings"

# The library's reader with files behind it: <name>, or <name>.<seconds> for a sampled source; a file
# <name>.absent is a source this system does not have, no file is a source that fails.
stand_in_reader() {
  cat <<STAND_IN_READER
machine_read_source() {
  [[ ! -e "${STAND_IN}/\${1}.absent" ]] || return 2
  cat -- "${STAND_IN}/\${1}\${2:+.\${2}}" 2>/dev/null
}
STAND_IN_READER
}

# <last boot, epoch seconds> → a calm Mac, as its commands print it
stand_in_macos() {
  mkdir -p "${STAND_IN}"
  printf 'Darwin\n' >"${STAND_IN}/platform"
  cat >"${STAND_IN}/sysctl" <<SYSCTL
hw.ncpu: 10
vm.loadavg: { 9.57 13.90 14.29 }
kern.boottime: { sec = ${1:-1798006776}, usec = 224731 } Wed Dec 23 15:19:36 2026
kern.memorystatus_vm_pressure_level: 1
SYSCTL
  cat >"${STAND_IN}/vm_stat" <<'VM_STAT'
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   160713.
Pages active:                                 366527.
Pages inactive:                               360871.
Pages speculative:                              4946.
Pages throttled:                                   0.
Pages wired down:                             203819.
Pages purgeable:                                 582.
"Translation faults":                    47584572103.
File-backed pages:                            265378.
Anonymous pages:                              466966.
Pages stored in compressor:                   702160.
Pages occupied by compressor:                 442526.
Swapins:                                    14856444.
Swapouts:                                   17268190.
VM_STAT
  printf 'com.apple.system.thermalpressurelevel 0\n' >"${STAND_IN}/heat"
  cat >"${STAND_IN}/disk" <<'DISK'
Filesystem   1024-blocks     Used Available Capacity  Mounted on
/dev/disk3s5   971350180 81759708 417951788    17%    /System/Volumes/Data
DISK
  stand_in_iostat 1 40
}

# <seconds> <CPU share>... → iostat's rows for that many seconds, after its first row, the average since boot
stand_in_iostat() {
  local seconds="$1" share
  shift
  {
    printf '      cpu    load average\n us sy id   1m   5m   15m\n 77 22  1  9.57 13.90 14.29\n'
    for share in "$@"; do printf ' %s  0 %s  9.57 13.90 14.29\n' "${share}" "$((100 - share))"; done
  } >"${STAND_IN}/iostat.${seconds}"
}

# <state> — the readings of a Mac in that state (machine_get_state)
set_machine() {
  local source
  stand_in_macos
  case "$1" in
    free) ;;
    busy) stand_in_iostat 1 70 && stand_in_iostat 9 70 70 70 70 70 70 70 70 70 ;;
    cpu-full) stand_in_iostat 1 99 && stand_in_iostat 9 99 99 99 99 99 99 99 99 99 ;;
    strained) printf 'com.apple.system.thermalpressurelevel 1\n' >"${STAND_IN}/heat" ;;
    over-limit) printf 'com.apple.system.thermalpressurelevel 2\n' >"${STAND_IN}/heat" ;;
    unknown) for source in sysctl vm_stat heat disk iostat.1; do : >"${STAND_IN}/${source}"; done ;;
    *) return 1 ;;
  esac
}

# A calm Linux machine, as its kernel files read
stand_in_linux() {
  mkdir -p "${STAND_IN}"
  printf 'Linux\n' >"${STAND_IN}/platform"
  printf '4\n' >"${STAND_IN}/cores"
  printf '0.52 0.58 0.59 1/467 12345\n' >"${STAND_IN}/loadavg"
  printf 'cpu  100 0 100 800 0 0 0 0 0 0\nintr 1 2 3\nbtime 1798006776\n' >"${STAND_IN}/stat"
  printf 'MemTotal:       16000000 kB\nMemFree:         2000000 kB\nMemAvailable:    8000000 kB\nActive:          5000000 kB\nInactive:        5000000 kB\n' \
    >"${STAND_IN}/meminfo"
  printf 'pswpin 5\npswpout 77\n' >"${STAND_IN}/vmstat"
  printf 'some avg10=0.00 avg60=0.10 avg300=0.00 total=5\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n' \
    >"${STAND_IN}/psi"
  printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100000 50000 20480 72%% /\n' >"${STAND_IN}/disk"
  : >"${STAND_IN}/heat.absent"
}

# Sets STAND_IN_TREE: the checkout's hooks/ and scripts/ as links, with the reader above put behind the library
stand_in_tree() {
  STAND_IN_TREE="${BATS_TEST_TMPDIR}/tree"
  mkdir -p "${STAND_IN_TREE}/hooks/lib" "${STAND_IN_TREE}/scripts"
  ln -s "${STAND_IN_CHECKOUT}"/hooks/*.{sh,py} "${STAND_IN_TREE}/hooks/"
  ln -s "${STAND_IN_CHECKOUT}"/hooks/lib/* "${STAND_IN_TREE}/hooks/lib/"
  ln -s "${STAND_IN_CHECKOUT}"/scripts/{lib,*.sh} "${STAND_IN_TREE}/scripts/"
  mv -- "${STAND_IN_TREE}/hooks/lib/machine-state.sh" "${STAND_IN_TREE}/hooks/lib/machine-state-real.sh"
  {
    printf 'source "%s/hooks/lib/machine-state-real.sh"\n' "${STAND_IN_TREE}"
    stand_in_reader
  } >"${STAND_IN_TREE}/hooks/lib/machine-state.sh"
}
