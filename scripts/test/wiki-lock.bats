#!/usr/bin/env bats
# wiki-lock.bats — pins the helper's two lock-dir removals (dead-holder reap, owner release) and
# its load-time dependency on the shared path guard.
#
# The helper's lock root is a readonly /tmp, so each test takes a lock name unique to this run and
# test, and teardown removes that one lock dir only.

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
SCRIPT="${GA}/scripts/wiki-lock.sh"
# Above every platform pid ceiling, so kill -0 can never find it alive.
DEAD_PID=99999999

setup() {
  # shellcheck source=../lib/path-guard.sh
  source "${GA}/scripts/lib/path-guard.sh"
  LOCK_NAME="bats-${BATS_RUN_TMPDIR##*/}-${BATS_TEST_NUMBER}"
  LOCK_DIR="/tmp/wiki-lock-${LOCK_NAME}.lock"
}

teardown() {
  if ga_guard_path "${LOCK_DIR:-}"; then
    rm -rf -- "${LOCK_DIR:?}"
  fi
  rmdir -- "${LOCK_DIR:-/nonexistent}.reap" 2>/dev/null || true
}

seed_dead_holder_lock() {
  mkdir -- "${LOCK_DIR}"
  printf '%s\n' "${DEAD_PID}" >"${LOCK_DIR}/pid"
}

@test "a lock whose recorded holder is dead is reaped and the acquire takes it over" {
  seed_dead_holder_lock
  run bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"reaped stale lock (dead pid=${DEAD_PID})"* ]] || return 1
  [ "$(cat "${LOCK_DIR}/pid")" != "${DEAD_PID}" ]
}

@test "the with form holds the lock for the command and removes it once the command returns" {
  run bash "${SCRIPT}" with "${LOCK_NAME}" 0 -- test -d "${LOCK_DIR}"
  [ "${status}" -eq 0 ]
  [ ! -e "${LOCK_DIR}" ]
}

@test "a copy without the shared path guard beside it exits 3 with a named FATAL and leaves the lock alone" {
  mkdir -p "${BATS_TEST_TMPDIR}/sandbox"
  cp "${SCRIPT}" "${BATS_TEST_TMPDIR}/sandbox/wiki-lock.sh"
  seed_dead_holder_lock
  run bash "${BATS_TEST_TMPDIR}/sandbox/wiki-lock.sh" acquire "${LOCK_NAME}" 0
  # 3, never the timeout's 2: a caller must not read a broken install as lock contention.
  [ "${status}" -eq 3 ]
  [[ "${output}" == *"wiki-lock: FATAL: cannot source the shared path guard"*"path-guard.sh"* ]] || return 1
  [ "$(cat "${LOCK_DIR}/pid")" = "${DEAD_PID}" ]
}

@test "a reap already in progress by another waiter is not repeated: the lock stays and the acquire times out" {
  seed_dead_holder_lock
  mkdir -- "${LOCK_DIR}.reap"
  run bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
  [ "${status}" -eq 2 ]
  [ "$(cat "${LOCK_DIR}/pid")" = "${DEAD_PID}" ]
}

@test "a reap token left by a killed reaper is cleared and the next round reaps" {
  seed_dead_holder_lock
  mkdir -- "${LOCK_DIR}.reap"
  touch -t 202001010000 "${LOCK_DIR}.reap"
  run bash "${SCRIPT}" acquire "${LOCK_NAME}" 1
  [ "${status}" -eq 0 ]
  [ "$(cat "${LOCK_DIR}/pid")" != "${DEAD_PID}" ]
  [ ! -e "${LOCK_DIR}.reap" ]
}

@test "a fresh lock with no pid file yet is another acquire in progress and is left alone" {
  mkdir -- "${LOCK_DIR}"
  run bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
  [ "${status}" -eq 2 ]
  [ -d "${LOCK_DIR}" ]
  [ ! -e "${LOCK_DIR}/pid" ]
}

@test "a pid-less lock older than the cutoff (holder killed mid-acquire) is reaped" {
  mkdir -- "${LOCK_DIR}"
  touch -t 202001010000 "${LOCK_DIR}"
  run bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"reaped stale lock (no pid file"* ]] || return 1
  [ -s "${LOCK_DIR}/pid" ]
}

@test "release leaves a lock with no pid file alone (another process mid-acquire)" {
  mkdir -- "${LOCK_DIR}"
  run bash "${SCRIPT}" release "${LOCK_NAME}"
  [ "${status}" -eq 0 ]
  [ -d "${LOCK_DIR}" ]
}

@test "parallel waiters on a dead holder's lock never hold it at the same time" {
  seed_dead_holder_lock
  local inside="${BATS_TEST_TMPDIR}/inside" clash="${BATS_TEST_TMPDIR}/clash"
  # The critical section: an atomic mkdir marker that a second concurrent holder would find taken.
  cat >"${BATS_TEST_TMPDIR}/critical.sh" <<CRIT
#!/bin/bash
mkdir "${inside}" 2>/dev/null || { : >"${clash}"; exit 0; }
sleep 0.2
rmdir "${inside}"
CRIT
  chmod +x "${BATS_TEST_TMPDIR}/critical.sh"
  for _ in 1 2 3 4 5 6; do
    bash "${SCRIPT}" with "${LOCK_NAME}" 30 -- "${BATS_TEST_TMPDIR}/critical.sh" 2>/dev/null &
  done
  wait
  [ ! -e "${clash}" ]
  [ ! -e "${LOCK_DIR}" ]
}
