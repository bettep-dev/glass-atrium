#!/usr/bin/env bats
# wiki-lock.bats — pins the helper's two lock-dir removals (reap of a holder that is gone, owner
# release) and its load-time dependency on the shared path guard.
#
# Each test points the lock root and the pre-upgrade /tmp root at its own temp dirs
# (WIKI_LOCK_ROOT / WIKI_LOCK_LEGACY_ROOT), so no test touches the real /tmp.

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
SCRIPT="${GA}/scripts/wiki-lock.sh"
# Above every platform pid ceiling, so kill -0 can never find it alive.
DEAD_PID=99999999

setup() {
  # shellcheck source=../lib/path-guard.sh
  source "${GA}/scripts/lib/path-guard.sh"
  export WIKI_LOCK_ROOT="${BATS_TEST_TMPDIR}/data/run/locks"
  export WIKI_LOCK_LEGACY_ROOT="${BATS_TEST_TMPDIR}/legacy-tmp"
  mkdir -p -- "${WIKI_LOCK_LEGACY_ROOT}"
  LOCK_NAME="bats-${BATS_TEST_NUMBER}"
  LOCK_DIR="${WIKI_LOCK_ROOT}/wiki-lock-${LOCK_NAME}.lock"
  LEGACY_DIR="${WIKI_LOCK_LEGACY_ROOT}/wiki-lock-${LOCK_NAME}.lock"
}

seed_dead_holder_lock() {
  mkdir -p -- "${WIKI_LOCK_ROOT}"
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

@test "a lock whose recorded number now belongs to another process is reaped and taken over" {
  mkdir -p -- "${LOCK_DIR}"
  printf '%s\n' "$$" >"${LOCK_DIR}/pid"
  printf '%s Thu Jan  1 00:00:00 1970\n' "$$" >"${LOCK_DIR}/holder"
  run bash "${SCRIPT}" with "${LOCK_NAME}" 0 -- test -d "${LOCK_DIR}"
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"reaped stale lock (pid=$$ now belongs to another process)"* ]]
}

@test "a running holder keeps the lock for a caller in another zone or locale" {
  local row name caller_tz caller_locale
  # A POSIX zone string: it needs no zone files.
  for row in "zone|EST5|C" "locale|JST-9|de_DE.UTF-8"; do
    IFS='|' read -r name caller_tz caller_locale <<<"${row}"
    # The command run under the lock is the other caller, so the holder is alive while it is judged.
    run env TZ=JST-9 LC_ALL=C bash "${SCRIPT}" with "${LOCK_NAME}" 0 -- \
      env TZ="${caller_tz}" LC_ALL="${caller_locale}" bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
    [[ "${status}" -eq 2 && "${output}" != *reaped* ]] || {
      echo "${name}: ${output}"
      return 1
    }
  done
}

@test "a running holder without a start time of its own on record is judged by its number and keeps the lock" {
  local name
  mkdir -p -- "${LOCK_DIR}"
  printf '%s\n' "$$" >"${LOCK_DIR}/pid"
  for name in "a lock from a version that recorded none" "the start time of another number"; do
    [[ "${name}" != *"another number" ]] || printf '%s Thu Jan  1 00:00:00 1970\n' "${DEAD_PID}" >"${LOCK_DIR}/holder"
    run bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
    [[ "${status}" -eq 2 && "$(cat "${LOCK_DIR}/pid")" == "$$" ]] || {
      echo "${name}: ${output}"
      return 1
    }
  done
}

@test "the lock root is tightened by a chmod that takes every word after the mode as a file" {
  load '../../test/lib/stat-mode'
  load '../../test/lib/bsd-chmod-stub'
  make_bsd_chmod "${BATS_TEST_TMPDIR}/bin"
  mkdir -p -- "${WIKI_LOCK_ROOT}"
  chmod -- 755 "${WIKI_LOCK_ROOT}"
  run env PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" bash "${SCRIPT}" with "${LOCK_NAME}" 0 -- true
  [ "${status}" -eq 0 ]
  [ "$(mode_of "${WIKI_LOCK_ROOT}")" = "700" ]
  [ "$(sort -u "${BSD_CHMOD_OPERANDS}")" = "${WIKI_LOCK_ROOT}" ]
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

@test "a lock that passes to a running holder while the one before it is judged is not reaped" {
  local taken="${BATS_TEST_TMPDIR}/taken" stub_dir="${BATS_TEST_TMPDIR}/bin"
  seed_dead_holder_lock
  # The first read of the pid still answers with the dead holder; the running one stands there right after it.
  mkdir -- "${stub_dir}"
  cat >"${stub_dir}/cat" <<STUB
#!/bin/bash
/bin/cat "\$@"
if [[ "\$*" == "${LOCK_DIR}/pid" ]] && mkdir -- "${taken}" 2>/dev/null; then
  printf '%s\n' "$$" >"${LOCK_DIR}/pid"
fi
STUB
  chmod +x "${stub_dir}/cat"
  run env PATH="${stub_dir}:${PATH}" bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
  [ "${status}" -eq 2 ] || {
    echo "${output}"
    return 1
  }
  [ -d "${taken}" ]
  [ "$(cat "${LOCK_DIR}/pid")" = "$$" ]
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
  mkdir -p -- "${LOCK_DIR}"
  run bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
  [ "${status}" -eq 2 ]
  [ -d "${LOCK_DIR}" ]
  [ ! -e "${LOCK_DIR}/pid" ]
}

@test "a pid-less lock older than the cutoff (holder killed mid-acquire) is reaped" {
  mkdir -p -- "${LOCK_DIR}"
  touch -t 202001010000 "${LOCK_DIR}"
  run bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"reaped stale lock (no pid file"* ]] || return 1
  [ -s "${LOCK_DIR}/pid" ]
}

@test "release leaves a lock with no pid file alone (another process mid-acquire)" {
  mkdir -p -- "${LOCK_DIR}"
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

@test "the lock root is created owner-only under the data root, not in /tmp" {
  run bash "${SCRIPT}" with "${LOCK_NAME}" 0 -- test -d "${LOCK_DIR}"
  [ "${status}" -eq 0 ]
  [ -d "${WIKI_LOCK_ROOT}" ]
  perms="$(stat -c '%a' "${WIKI_LOCK_ROOT}" 2>/dev/null || stat -f '%Lp' "${WIKI_LOCK_ROOT}")"
  [ "${perms}" = "700" ]
  [ ! -e "${LEGACY_DIR}" ]
}

@test "the default lock root sits under GA_DATA_ROOT" {
  unset WIKI_LOCK_ROOT
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/ga-data"
  run bash "${SCRIPT}" with "${LOCK_NAME}" 0 -- test -d "${GA_DATA_ROOT}/run/locks/wiki-lock-${LOCK_NAME}.lock"
  [ "${status}" -eq 0 ]
}

# get_lock_move_release CHANGELOG — where the changelog files the move of the wiki lock out of /tmp:
# `unreleased`, `newest` (the newest released version) or `older`; empty when the line is not found.
get_lock_move_release() {
  awk '
    /^## \[/ {
      unreleased = ($0 ~ /^## \[Unreleased\]/)
      if (!unreleased) released++
      next
    }
    /the wiki lock moved out of `\/tmp`/ {
      if (unreleased) print "unreleased"
      else if (released == 1) print "newest"
      else print "older"
      exit
    }
  ' "$1"
}

@test "the pre-upgrade /tmp check is still inside its one-release window" {
  [[ -f "${GA}/CHANGELOG.md" ]] || skip "CHANGELOG.md absent (consumer install — the window is judged in the repository)"
  local where
  where="$(get_lock_move_release "${GA}/CHANGELOG.md")"
  [[ -n "${where}" ]] || {
    echo "CHANGELOG.md no longer holds the line on the wiki lock leaving /tmp; restore its wording or update this reader"
    return 1
  }
  [[ "${where}" != older ]] || {
    echo "the release that moved the wiki lock out of /tmp is no longer the newest: delete LEGACY_LOCK_ROOT,"
    echo "legacy_lock_path and legacy_lock_held from scripts/wiki-lock.sh, and the pre-upgrade cases here"
    return 1
  }
}

@test "the window reader tells an unreleased move, the newest release and an older one apart" {
  local log="${BATS_TEST_TMPDIR}/CHANGELOG.md" row want
  local move='- The launchd job logs and the wiki lock moved out of `/tmp` into the'
  for row in "unreleased" "newest" "older" "absent"; do
    {
      printf '# Changelog\n\n## [Unreleased]\n\n- something else\n'
      [[ "${row}" != unreleased ]] || printf '%s\n' "${move}"
      printf '\n## [2.0.0] - 2027-01-01\n\n- a line\n'
      [[ "${row}" != newest ]] || printf '%s\n' "${move}"
      printf '\n## [1.9.0] - 2026-12-01\n\n- a line\n'
      [[ "${row}" != older ]] || printf '%s\n' "${move}"
    } >"${log}"
    want="${row}"
    [[ "${row}" != absent ]] || want=""
    [[ "$(get_lock_move_release "${log}")" == "${want}" ]] || {
      echo "${row}: read as '$(get_lock_move_release "${log}")'"
      return 1
    }
  done
}

@test "a live pre-upgrade lock in /tmp owned by this user still excludes a new holder" {
  sleep 30 &
  live_pid=$!
  mkdir -- "${LEGACY_DIR}"
  printf '%s\n' "${live_pid}" >"${LEGACY_DIR}/pid"
  run bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
  kill "${live_pid}" 2>/dev/null || true
  [ "${status}" -eq 2 ]
  [ ! -e "${LOCK_DIR}" ]
}

@test "a dead pre-upgrade lock in /tmp owned by this user is reaped" {
  mkdir -- "${LEGACY_DIR}"
  printf '%s\n' "${DEAD_PID}" >"${LEGACY_DIR}/pid"
  run bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
  [ "${status}" -eq 0 ]
  [ ! -e "${LEGACY_DIR}" ]
  [ -d "${LOCK_DIR}" ]
}

@test "a symlinked lock root is refused with exit 3" {
  mkdir -p -- "${BATS_TEST_TMPDIR}/elsewhere" "${BATS_TEST_TMPDIR}/data/run"
  ln -s "${BATS_TEST_TMPDIR}/elsewhere" "${WIKI_LOCK_ROOT}"
  run bash "${SCRIPT}" acquire "${LOCK_NAME}" 0
  [ "${status}" -eq 3 ]
  [[ "${output}" == *"is a symlink"* ]] || return 1
  [ -z "$(ls -A "${BATS_TEST_TMPDIR}/elsewhere")" ]
}
