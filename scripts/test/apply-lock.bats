#!/usr/bin/env bats
# apply-lock.sh suite (P1-T7) — pins the shared stale-reclaim guard for the
# mkdir-directory .apply-lock held by BOTH writers (daemon-apply.sh apply stage +
# update.sh update_serialize_begin). Permanent replacement for the retired mid-apply
# signals (update_head_is_wip / [WIP-AUTO] HEAD): a mid-apply daemon is now a LIVE
# holder; a SIGKILLed daemon leaves a stale/dead lock the guard reclaims instead of
# wedging future runs. Core contract = two-signal reclaim (not-live AND stale); a
# live / fresh / verified-fingerprint holder always blocks. Cases 9-19 pin the
# incident #58325 mutual-exclusion hardenings (pid-less locks, recycled pids,
# single-winner TOCTOU reclaim, loud-fail owner-record write with rc still 0).
#
# Hermetic: per-test mktemp sandbox; the lib is sourced under set -Eeuo pipefail in
# disposable `bash -c` children (proving strict-mode — apply-lock.sh installs no ERR
# trap, so none leaks into the bats shell). The live ~/.glass-atrium/data/daemon-reports/
# .apply-lock is NEVER touched. TTL is steered via ATRIUM_APPLY_LOCK_TTL_SECS and
# mtime via python3 os.utime — never BSD/GNU-divergent `touch -d` / `stat -f` / `stat -c`.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
export LIB="${GA}/scripts/lib/apply-lock.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${LIB}" ]] || skip "apply-lock.sh not found: ${LIB}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  WORK="$(ga_mktemp_dir_resolved -t apply-lock-bats.XXXXXX)"
  REPORTS="${WORK}/reports" # the .apply-lock parent (mirrors daemon-reports)
  LOCK="${REPORTS}/.apply-lock"
  mkdir -p "${REPORTS}" # parent exists; the lock dir itself is created by acquire
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Spawn a subshell, reap it, and echo its now-dead pid. Callers additionally re-check
# kill -0 and skip on the (astronomically rare) pid-reuse flake, so a reused pid never
# turns into a false failure.
spawn_dead_pid() {
  local p
  (exit 0) &
  p=$!
  wait "${p}" 2>/dev/null || true
  printf '%s' "${p}"
}

# Backdate a path's mtime by $2 seconds via python3 os.utime — the SAME portable idiom
# apply_lock_age_secs uses, never a BSD/GNU-divergent `touch -d` / `stat`.
backdate_secs() {
  python3 -c 'import os,sys,time; d=float(sys.argv[2]); t=time.time()-d; os.utime(sys.argv[1],(t,t))' "$1" "$2"
}

# 1. uncontended acquire

@test "the shared lock dir sits in AUTOAGENT_REPORTS_DIR, else GA_DATA_ROOT's daemon reports, else HOME's" {
  local row name reports data want got
  local rows=("reports dir set|/r/reports|/d|/r/reports/.apply-lock"
    "data root only||/d|/d/data/daemon-reports/.apply-lock"
    "neither|||/h/.glass-atrium/data/daemon-reports/.apply-lock")
  for row in "${rows[@]}"; do
    IFS='|' read -r name reports data want <<<"${row}"
    got="$(env -u AUTOAGENT_REPORTS_DIR -u GA_DATA_ROOT HOME=/h ${reports:+AUTOAGENT_REPORTS_DIR="${reports}"} \
      ${data:+GA_DATA_ROOT="${data}"} bash -c 'set -Eeuo pipefail; source "$1"; apply_lock_get_dir' _ "${LIB}")" || got="(failed)"
    [[ "${got}" == "${want}" ]] || { echo "${name}: ${got}"; return 1; }
  done
}

@test "uncontended acquire creates the lock dir and sets apply_lock_acquired=true" {
  run bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=true"* ]]
  [[ -d "${LOCK}" ]] # the lock is a real directory (the mutual-exclusion primitive)
}

# 2. LIVE holder blocks (no reclaim)

@test "a LIVE holder blocks acquire (apply_lock_acquired=false) and is NOT reclaimed" {
  mkdir -p "${LOCK}"
  printf '%s\n' "$$" >"${LOCK}/pid" # $$ = this bats shell, a genuinely LIVE pid
  run bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=false"* ]] # live holder -> mutual exclusion preserved
  [[ "$(cat "${LOCK}/pid")" == "$$" ]]  # original live holder untouched (not reclaimed)
}

# 3. DEAD + STALE holder reclaimed

@test "a DEAD holder aged past the TTL is reclaimed (crashed-holder residue)" {
  local dead
  dead="$(spawn_dead_pid)"
  kill -0 "${dead}" 2>/dev/null && skip "flake: dead pid ${dead} was reused"
  mkdir -p "${LOCK}"
  printf '%s\n' "${dead}" >"${LOCK}/pid" # a dead pid: kill -0 fails -> not-live
  backdate_secs "${LOCK}" 3600           # aged well past the tiny TTL below
  run env ATRIUM_APPLY_LOCK_TTL_SECS=1 bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=true"* ]] # not-live AND stale -> reclaimed
  [[ -d "${LOCK}" ]]
  [[ "$(cat "${LOCK}/pid")" != "${dead}" ]] # pid replaced by the reclaimer's own
}

# 4. DEAD + FRESH holder held

@test "a DEAD holder within the TTL is still held (fresh lock, not reclaimed)" {
  local dead
  dead="$(spawn_dead_pid)"
  kill -0 "${dead}" 2>/dev/null && skip "flake: dead pid ${dead} was reused"
  mkdir -p "${LOCK}"
  printf '%s\n' "${dead}" >"${LOCK}/pid" # not-live...
  # ...but freshly mkdir'd (age ~0) under a generous TTL -> a mid-acquire racer, held.
  run env ATRIUM_APPLY_LOCK_TTL_SECS=1800 bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=false"* ]] # two-signal gate: not-live alone is insufficient
  [[ -d "${LOCK}" ]]
  [[ "$(cat "${LOCK}/pid")" == "${dead}" ]] # untouched
}

# 5. path-guard refuses a non-.apply-lock dir

@test "path-guard: a mis-derived non-.apply-lock dir is NEVER rm'd (reclaim + release refuse)" {
  local notlock="${REPORTS}/notlock" # deliberately does NOT end in .apply-lock
  local dead
  dead="$(spawn_dead_pid)"
  kill -0 "${dead}" 2>/dev/null && skip "flake: dead pid ${dead} was reused"
  mkdir -p "${notlock}"
  printf '%s\n' "${dead}" >"${notlock}/pid"
  backdate_secs "${notlock}" 3600 # dead + stale would normally reclaim...
  # ...but the SECURITY path-guard blocks the reclaim removal for a non-.apply-lock path.
  run env ATRIUM_APPLY_LOCK_TTL_SECS=1 bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${notlock}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=false"* ]] # never acquired (the guard blocked the reclaim)
  # GA-RM[not-executed]: the trailing comment below names the delete it asserts never ran; no shell runs it
  [[ -d "${notlock}" ]]     # SECURITY: dir preserved, never rm -rf'd
  [[ -f "${notlock}/pid" ]] # contents intact
  # release is likewise path-guarded — it must not touch a non-.apply-lock dir either
  run bash -c 'set -Eeuo pipefail; source "'"${LIB}"'"; apply_lock_release "'"${notlock}"'"'
  [ "$status" -eq 0 ]
  [[ -d "${notlock}" ]]
}

# 6. ownership-gated release

@test "release is ownership-gated: removes our own lock, refuses a foreign live holder's" {
  # positive: acquire + release in the SAME shell removes the lock
  run bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    apply_lock_release "'"${LOCK}"'"
    [[ -d "'"${LOCK}"'" ]] && printf "STILL\n" || printf "GONE\n"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"GONE"* ]] || return 1 # our own lock released

  # negative: a lock owned by a DIFFERENT (live) pid is NOT released by us — a
  # reclaimer may have taken over, and destroying its lock would break exclusion.
  mkdir -p "${LOCK}"
  printf '%s\n' "$$" >"${LOCK}/pid" # owned by the bats shell (live, != the child)
  run bash -c 'set -Eeuo pipefail; source "'"${LIB}"'"; apply_lock_release "'"${LOCK}"'"'
  [ "$status" -eq 0 ]
  [[ -d "${LOCK}" ]]                   # foreign-owned lock preserved
  [[ "$(cat "${LOCK}/pid")" == "$$" ]] # holder pid untouched
}

# 7. mkdir-directory primitive, NO symlink

@test "mkdir-directory primitive: an acquired lock is a real dir (not a symlink), no ln -s" {
  run bash -c 'set -Eeuo pipefail; source "'"${LIB}"'"; apply_lock_acquire "'"${LOCK}"'"'
  [ "$status" -eq 0 ]
  [[ -d "${LOCK}" ]]   # a directory (mkdir is atomic on POSIX)
  [[ ! -L "${LOCK}" ]] # NOT a symlink
  # static: the primitive is mkdir; there is NO `ln -s` symlink lock anywhere in the lib
  run grep -nE '(^|[^[:alnum:]_])mkdir([^[:alnum:]_]|$)' "${LIB}"
  [ "$status" -eq 0 ] # mkdir primitive present
  run grep -nE 'ln[[:space:]]+-s' "${LIB}"
  [ "$status" -ne 0 ] # no symlink primitive
  [[ -z "${output}" ]]
}

# 8. pid recorded INSIDE the lock dir

@test "the holder pid is recorded INSIDE the lock dir (temp+rename, single numeric pid)" {
  run bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=true"* ]]
  [[ -f "${LOCK}/pid" ]] # pid lives INSIDE the dir (not a sibling file)
  run cat "${LOCK}/pid"
  [[ "$output" =~ ^[0-9]+$ ]] # a single numeric pid (all-or-nothing rename, no half-write)
  # the temp file used for the atomic rename left no residue
  run bash -c 'ls "'"${LOCK}"'"/.pid.tmp.* 2>/dev/null'
  [ "$status" -ne 0 ]
}

# Echo the lock-lib fingerprint of pid $1 (the bats shell passes its own $$) via a
# disposable child that sources the lib — the tests below forge holder records
# with the EXACT helper the lib compares against (byte-identical trim included).
fingerprint_of() {
  bash -c 'source "'"${LIB}"'"; _apply_lock_pid_fingerprint "$1"' _ "$1"
}

# 9. pid-less FRESH lock held

@test "a pid-less FRESH lock is held (crashed-before-pid-write racer, not insta-reclaimed)" {
  mkdir -p "${LOCK}" # no pid file at all — holder crashed after mkdir, before pid write
  run env ATRIUM_APPLY_LOCK_TTL_SECS=1800 bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=false"* ]] # record-less alone is NOT reclaim grounds
  [[ -d "${LOCK}" ]]                    # untouched
}

# 10. pid-less STALE lock reclaimed

@test "a pid-less STALE lock is reclaimed (TTL bounds a record-less lock)" {
  mkdir -p "${LOCK}" # no pid file
  backdate_secs "${LOCK}" 3600
  run env ATRIUM_APPLY_LOCK_TTL_SECS=1 bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=true"* ]]
  [[ -d "${LOCK}" ]]
  run cat "${LOCK}/pid"
  [[ "$output" =~ ^[0-9]+$ ]] # the reclaimer stamped its own record
  # the mv-aside takeover left no tomb residue
  run bash -c 'ls "'"${REPORTS}"'"/.apply-lock.reclaimed.* 2>/dev/null'
  [ "$status" -ne 0 ]
}

# 11. release with absent/empty pid

@test "release treats an absent/empty pid as our own partial lock and removes it" {
  # absent pid file
  mkdir -p "${LOCK}"
  run bash -c 'set -Eeuo pipefail; source "'"${LIB}"'"; apply_lock_release "'"${LOCK}"'"'
  [ "$status" -eq 0 ]
  [[ ! -d "${LOCK}" ]]
  # empty pid file
  mkdir -p "${LOCK}"
  : >"${LOCK}/pid"
  run bash -c 'set -Eeuo pipefail; source "'"${LIB}"'"; apply_lock_release "'"${LOCK}"'"'
  [ "$status" -eq 0 ]
  [[ ! -d "${LOCK}" ]]
}

# 12. recycled pid + stale age -> reclaimed

@test "a RECYCLED pid (live pid, mismatching fingerprint) past the TTL is reclaimed" {
  mkdir -p "${LOCK}"
  printf '%s\n' "$$" >"${LOCK}/pid"                             # genuinely LIVE pid (bats shell)...
  printf '%s\n' "RECYCLED-PID-BOGUS" >"${LOCK}/fingerprint_utc" # ...but NOT the recorded holder
  backdate_secs "${LOCK}" 3600
  run env ATRIUM_APPLY_LOCK_TTL_SECS=1 bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=true"* ]] # pre-fix this wedged forever (bare kill -0)
  [[ "$(cat "${LOCK}/pid")" != "$$" ]] # record replaced by the reclaimer's own
}

# 13. recycled pid but FRESH -> held (TTL gate still applies)

@test "a RECYCLED pid on a FRESH lock is still held (TTL age gate precedes reclaim)" {
  mkdir -p "${LOCK}"
  printf '%s\n' "$$" >"${LOCK}/pid"
  printf '%s\n' "RECYCLED-PID-BOGUS" >"${LOCK}/fingerprint_utc"
  # no backdate: age ~0 under a generous TTL -> a mid-acquire racer must survive
  run env ATRIUM_APPLY_LOCK_TTL_SECS=1800 bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=false"* ]]
  [[ "$(cat "${LOCK}/pid")" == "$$" ]] # untouched
}

# 14. matching fingerprint -> live holder blocks past the TTL

@test "a live holder with a MATCHING fingerprint blocks even past the TTL" {
  mkdir -p "${LOCK}"
  printf '%s\n' "$$" >"${LOCK}/pid"
  fingerprint_of "$$" >"${LOCK}/fingerprint_utc" # correct identity for the live pid
  backdate_secs "${LOCK}" 3600                   # age alone must NOT reclaim a verified holder
  run env ATRIUM_APPLY_LOCK_TTL_SECS=1 bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=false"* ]]
  [[ "$(cat "${LOCK}/pid")" == "$$" ]] # untouched
}

@test "a live holder blocks past the TTL whatever zone and locale the holder and the caller run in" {
  local row name holder_tz holder_locale caller_tz caller_locale
  # POSIX zone strings: they need no zone files
  local rows=("two zones|JST-9|C|EST5|C" "two locales|UTC0|de_DE.UTF-8|UTC0|C")
  # shellcheck disable=SC2016  # the child shell expands it
  local caller='set -Eeuo pipefail; source "$1"; apply_lock_acquire "$2"; printf "caller=%s\n" "${apply_lock_acquired}"'
  export -f backdate_secs
  for row in "${rows[@]}"; do
    IFS='|' read -r name holder_tz holder_locale caller_tz caller_locale <<<"${row}"
    # the holder waits for the caller it starts, so it is alive while it is judged
    run env ATRIUM_APPLY_LOCK_TTL_SECS=1 TZ="${holder_tz}" LC_ALL="${holder_locale}" bash -c '
      set -Eeuo pipefail
      source "$1"
      apply_lock_acquire "$2"
      printf "holder=%s\n" "${apply_lock_acquired}"
      backdate_secs "$2" 3600
      TZ="$3" LC_ALL="$4" bash -c "$5" _ "$1" "$2"
      apply_lock_release "$2"
    ' _ "${LIB}" "${LOCK}" "${caller_tz}" "${caller_locale}" "${caller}"
    [[ "${status}" -eq 0 && "${output}" == *"holder=true"*"caller=false"* ]] || { echo "${name}: ${output}"; return 1; }
  done
}

# 15. no start time in UTC -> the number alone decides

@test "a LIVE holder whose lock carries no UTC start time blocks even past the TTL (bare kill -0 fallback)" {
  local name
  mkdir -p "${LOCK}"
  printf '%s\n' "$$" >"${LOCK}/pid"
  for name in "pid file alone" "an older version's record in another zone"; do
    [[ "${name}" == "pid file alone" ]] || TZ=EST5 ps -p "$$" -o lstart= >"${LOCK}/fingerprint"
    backdate_secs "${LOCK}" 3600
    run env ATRIUM_APPLY_LOCK_TTL_SECS=1 TZ=JST-9 bash -c '
      set -Eeuo pipefail
      source "'"${LIB}"'"
      apply_lock_acquire "'"${LOCK}"'"
      printf "acquired=%s\n" "${apply_lock_acquired}"
    '
    [[ "${status}" -eq 0 && "${output}" == *"acquired=false"* && "$(cat "${LOCK}/pid")" == "$$" ]] \
      || { echo "${name}: ${output}"; return 1; }
  done
}

# 16. fingerprint recorded on acquire

@test "acquire records the holder fingerprint (temp+rename, matches ps lstart, no residue)" {
  run bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
    printf "expected=%s\n" "$(_apply_lock_pid_fingerprint "$$")"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"acquired=true"* ]]
  local expected
  expected="${output#*expected=}"
  [[ -n "${expected}" ]]                                    # ps lstart capturable on this host
  [[ -f "${LOCK}/fingerprint_utc" ]]                        # fingerprint lives INSIDE the dir
  [[ "$(cat "${LOCK}/fingerprint_utc")" == "${expected}" ]] # byte-identical to the probe helper
  # the temp file used for the atomic rename left no residue
  run bash -c 'ls "'"${LOCK}"'"/.fp.tmp.* 2>/dev/null'
  [ "$status" -ne 0 ]
}

# 17. single-winner reclaim: late loser cannot destroy the winner's lock

@test "single-winner reclaim: a late reclaimer on an outdated stale decision cannot destroy the winner's fresh lock" {
  # The winner's FRESH lock: live pid + correct fingerprint (as if reclaimer A just
  # finished rebuilding). Reclaimer B decided "stale" on the OLD dir and only NOW
  # executes its takeover step — the sequenced deterministic form of the TOCTOU race.
  mkdir -p "${LOCK}"
  printf '%s\n' "$$" >"${LOCK}/pid"
  fingerprint_of "$$" >"${LOCK}/fingerprint_utc"
  run bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    _apply_lock_reclaim "'"${LOCK}"'"
  '
  [ "$status" -eq 1 ]                  # takeover refused (rc 1 -> caller holds)
  [[ -d "${LOCK}" ]]                   # winner's lock survived (atomic restore)
  [[ "$(cat "${LOCK}/pid")" == "$$" ]] # record intact
  [[ "$(cat "${LOCK}/fingerprint_utc")" == "$(fingerprint_of "$$")" ]]
  run bash -c 'ls "'"${REPORTS}"'"/.apply-lock.reclaimed.* 2>/dev/null'
  [ "$status" -ne 0 ] # restored, no tomb leaked
}

# 18. single-winner reclaim: genuinely stale dir is taken over

@test "single-winner reclaim: a genuinely stale dir is taken over and the tomb removed" {
  local dead
  dead="$(spawn_dead_pid)"
  kill -0 "${dead}" 2>/dev/null && skip "flake: dead pid ${dead} was reused"
  mkdir -p "${LOCK}"
  printf '%s\n' "${dead}" >"${LOCK}/pid"
  backdate_secs "${LOCK}" 3600
  run env ATRIUM_APPLY_LOCK_TTL_SECS=1 bash -c '
    set -Eeuo pipefail
    source "'"${LIB}"'"
    _apply_lock_reclaim "'"${LOCK}"'" && printf "TAKEOVER\n"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"TAKEOVER"* ]]
  [[ ! -e "${LOCK}" ]] # stale dir gone — the caller may mkdir fresh
  run bash -c 'ls "'"${REPORTS}"'"/.apply-lock.reclaimed.* 2>/dev/null'
  [ "$status" -ne 0 ] # tomb removed, no residue
}

# 19. owner-record write failure -> loud-fail, dir released

@test "acquire loud-fails with a named ERROR and releases the dir when the owner record cannot be written" {
  # umask 0777 makes acquire's own mkdir create the lock dir mode 000 -> the pid
  # write inside MUST fail (a real filesystem fault, no function-stub seam).
  run bash -c '
    set -Eeuo pipefail
    umask 0777
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]                                         # always-return-0 contract holds
  [[ "$output" == *"acquired=false"* ]]                       # acquire FAILED, not silently degraded
  [[ "$output" == *"[apply-lock] ERROR: pid-write failed"* ]] # named loud error on stderr
  [[ ! -e "${LOCK}" ]]                                        # partial dir released, not left owner-less
}

@test "acquire deletes the written record files and releases the dir when the fingerprint rename fails" {
  mkdir -p "${WORK}/bin"
  cat >"${WORK}/bin/mv" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"${WORK}/mv-calls.log"
case "\${*: -1}" in */fingerprint_utc) exit 1 ;; *) ;; esac
exec /bin/mv "\$@"
STUB
  chmod +x "${WORK}/bin/mv"
  run bash -c '
    set -Eeuo pipefail
    PATH="'"${WORK}/bin"':${PATH}"
    source "'"${LIB}"'"
    apply_lock_acquire "'"${LOCK}"'"
    printf "acquired=%s\n" "${apply_lock_acquired}"
  '
  [ "$status" -eq 0 ]
  grep -q '/fingerprint_utc$' "${WORK}/mv-calls.log" # the pid landed and the fingerprint rename was attempted
  [[ "$output" == *"acquired=false"* ]] || return 1
  [[ "$output" == *"[apply-lock] ERROR: fingerprint-write failed"* ]] || return 1
  [[ ! -e "${LOCK}" ]] || return 1 # pid + fingerprint temp deleted, so the rmdir released the dir
}

@test "sourcing the lib without the shared path guard beside it fails loudly" {
  mkdir -p "${WORK}/lib"
  cp "${LIB}" "${WORK}/lib/apply-lock.sh"
  run bash -c 'set -Eeuo pipefail; source "'"${WORK}/lib/apply-lock.sh"'"; printf "LOADED\n"'
  [ "$status" -ne 0 ]
  [[ "$output" != *"LOADED"* ]] || return 1
  [[ "$output" == *"[apply-lock] FATAL: cannot source the shared path guard"* ]] || return 1
}
