#!/usr/bin/env bash
# wiki-lock.sh — advisory lock helper for wiki write operations.
#
# Why: concurrent wiki-curator writes (manual vs cron 04:00, or parallel batches)
# can corrupt master-index.md + notes. Portable lock primitive for shell scripts.
#
# Strategy: atomic `mkdir` advisory lock — POSIX-portable + race-free (mkdir of an
# existing dir fails atomically). Stock macOS has no flock(1), so this is the only path.
#
# Owner model (exclusion-critical): the lock records the REAL holder's PID and start time; a
# stale lock is reaped only when that holder is gone: its PID answers to no process, or to one
# that started at another time. Full rationale at acquire_lock().
#
# Interface:
#   wiki-lock.sh acquire <name> [timeout_sec]   # exit 0 on success, 2 on timeout
#   wiki-lock.sh release <name>                 # exit 0 once loaded (idempotent)
#   wiki-lock.sh with <name> [timeout_sec] -- <command...>
#     Runs <command> while holding the lock. Releases on EXIT/INT/TERM.
#     Exits with <command>'s own status, or 2 on timeout.
#   Every subcommand: exit 3 when lib/path-guard.sh cannot be loaded (no lock touched, never
#   contention) · exit 64 on a usage error.
#
# Lock dir: <data root>/run/locks/wiki-lock-<name>.lock (the directory itself is the
# token), data root = ${GA_DATA_ROOT:-$HOME/.glass-atrium}. Contains the holder PID, its start
# time + an acquire timestamp for debugging.
#
# Why not /tmp: /tmp is shared with every local account, so another user could pre-create
# the lock dir with a live pid (a standing denial of the wiki jobs) or own it outright.
# The parent is created owner-only (0700). A lock an older install left at
# /tmp/wiki-lock-<name>.lock is still honoured during an upgrade, but only when this user
# owns it: a live holder makes us wait, a dead one is reaped. A foreign-owned legacy dir
# is ignored, never trusted and never removed.

set -Eeuo pipefail
IFS=$'\n\t'

# ga_guard_path gates both lock-dir removals; scripts/ runs in place, so lib/ sits beside this file.
# Readability checked first: bash 3.2 under set -e exits on a failed source before any message.
SELF_DIR="$(dirname -- "${BASH_SOURCE[0]}")"
readonly PATH_GUARD="${SELF_DIR}/lib/path-guard.sh"
if [[ ! -r "${PATH_GUARD}" ]]; then
  printf 'wiki-lock: FATAL: cannot source the shared path guard %s\n' "${PATH_GUARD}" >&2
  exit 3
fi
# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "${PATH_GUARD}" || exit 3

LOCK_ROOT="${WIKI_LOCK_ROOT:-${GA_DATA_ROOT:-${HOME}/.glass-atrium}/run/locks}"
readonly LOCK_ROOT
# Pre-upgrade location, read only for the backward-compatible check described above.
# REMOVAL CONDITION: the check matters only while a job started by the version before the move can
# still hold the /tmp lock, which is during the upgrade to the first release that carries the move
# (CHANGELOG: "the wiki lock moved out of `/tmp`"). In the release after that one, delete
# LEGACY_LOCK_ROOT, legacy_lock_path, legacy_lock_held, the paragraph on /tmp in the header and the
# pre-upgrade cases in scripts/test/wiki-lock.bats. That suite reads CHANGELOG.md and fails once the
# move sits under an older release than the newest, so the deletion cannot be forgotten.
readonly LEGACY_LOCK_ROOT="${WIKI_LOCK_LEGACY_ROOT:-/tmp}"
readonly DEFAULT_TIMEOUT=30

usage() {
  cat >&2 <<'EOF'
Usage:
  wiki-lock.sh acquire <name> [timeout_sec]
  wiki-lock.sh release <name>
  wiki-lock.sh with <name> [timeout_sec] -- <command...>
EOF
  exit 64
}

lock_path() {
  local name="$1"
  printf '%s/wiki-lock-%s.lock' "${LOCK_ROOT}" "${name}"
}

legacy_lock_path() {
  local name="$1"
  printf '%s/wiki-lock-%s.lock' "${LEGACY_LOCK_ROOT}" "${name}"
}

# Create the lock root owner-only. A root that exists but is not ours, or is a symlink,
# is refused (exit 3) rather than written into.
ensure_lock_root() {
  if [[ -L "${LOCK_ROOT}" ]]; then
    printf 'wiki-lock: FATAL: lock root %s is a symlink\n' "${LOCK_ROOT}" >&2
    exit 3
  fi
  if [[ ! -d "${LOCK_ROOT}" ]]; then
    (umask 077 && mkdir -p -- "${LOCK_ROOT}") || {
      printf 'wiki-lock: FATAL: cannot create lock root %s\n' "${LOCK_ROOT}" >&2
      exit 3
    }
  fi
  if [[ ! -O "${LOCK_ROOT}" ]]; then
    printf 'wiki-lock: FATAL: lock root %s is not owned by this user\n' "${LOCK_ROOT}" >&2
    exit 3
  fi
  chmod -- 700 "${LOCK_ROOT}" 2>/dev/null || true
}

# 0 when a legacy /tmp lock owned by this user is held by a live pid (keep waiting).
# A dead legacy holder is reaped here; a foreign-owned or symlinked legacy dir is ignored.
legacy_lock_held() {
  local legacy_dir="$1"
  [[ -d "${legacy_dir}" && ! -L "${legacy_dir}" && -O "${legacy_dir}" ]] || return 1
  local owner_pid
  owner_pid="$(cat "${legacy_dir}/pid" 2>/dev/null || echo '')"
  [[ -n "${owner_pid}" ]] || return 1
  if kill -0 "${owner_pid}" 2>/dev/null; then
    return 0
  fi
  reap_if_stale "${legacy_dir}"
  return 1
}

# TUNE: a lock dir with no pid file is normally a few microseconds old (acquire writes the pid right
# after mkdir). One that is still pid-less after this many minutes was left by a holder killed
# between the two steps, and is reaped like a dead holder's.
readonly PIDLESS_STALE_MIN=2
# TUNE: the reap token is held for a few file operations; one older than this was left by a reaper
# that was killed mid-reap, and is cleared.
readonly REAP_TOKEN_STALE_MIN=1

# is_older_than_min <path> <minutes> — the path's mtime is more than <minutes> minutes ago.
# find -mmin with a whole number behaves the same on BSD (macOS) and GNU find.
is_older_than_min() {
  [[ -n "$(find "$1" -maxdepth 0 -mmin "+$2" 2>/dev/null || true)" ]]
}

# get_process_start <pid> — when the process started, empty when that cannot be read. One zone and
# one locale for ps, so every caller reads the same text. Linux: the kernel's own count since the
# boot, with the boot's id, because ps works the time out of the clock there and two readings of one
# process can lie a second apart.
get_process_start() {
  local stat_line boot_id fields
  if [[ ! -r /proc/self/stat || ! -r /proc/sys/kernel/random/boot_id ]]; then
    LC_ALL=C TZ=UTC0 ps -p "$1" -o lstart= 2>/dev/null || true
    return 0
  fi
  { stat_line="$(<"/proc/$1/stat")" && boot_id="$(</proc/sys/kernel/random/boot_id)"; } 2>/dev/null || return 0
  # The program's name stands in parentheses and may hold anything; the start is the 20th field behind it.
  IFS=' ' read -r -a fields <<<"${stat_line##*) }"
  [[ -z "${fields[19]:-}" ]] || printf '%s@%s\n' "${fields[19]}" "${boot_id}"
}

# get_gone_reason <lock dir> <pid> — why the recorded holder is gone, empty while it may still hold
# the lock. Without a start time for that very pid (a lock from a version that recorded none, or one
# being taken right now) the pid alone decides: a running process keeps the lock.
get_gone_reason() {
  local lock_dir="$1" owner_pid="$2" recorded start
  if ! kill -0 "${owner_pid}" 2>/dev/null; then
    printf 'dead pid=%s\n' "${owner_pid}"
    return 0
  fi
  recorded="$(cat "${lock_dir}/holder" 2>/dev/null || true)"
  start="$(get_process_start "${owner_pid}")"
  if [[ -n "${start}" && "${recorded}" == "${owner_pid} "* && "${recorded}" != "${owner_pid} ${start}" ]]; then
    printf 'pid=%s now belongs to another process\n' "${owner_pid}"
  fi
}

# Reap a stale lock: its recorded holder is gone, or it has no pid file and is older than
# PIDLESS_STALE_MIN. The decision and the removal run under a second mkdir token
# (<lock>.reap), and the holder is re-read inside it. Without that, two waiters that both saw the
# same dead pid could each reap: the first reaps and acquires, then the second deletes the first
# one's fresh lock and acquires too, so two holders run at once.
reap_if_stale() {
  local lock_dir="$1"
  local pid_file="${lock_dir}/pid"
  local reap_token="${lock_dir}.reap"

  [[ -d "${lock_dir}" ]] || return 0

  if ! mkdir -- "${reap_token}" 2>/dev/null; then
    # Another waiter is reaping right now. A token left by a killed reaper is cleared so the
    # next round can reap; this round just waits.
    # shellcheck disable=SC2310  # a predicate — its status 1 is the keep-waiting branch
    if is_older_than_min "${reap_token}" "${REAP_TOKEN_STALE_MIN}"; then
      rmdir -- "${reap_token}" 2>/dev/null || true
    fi
    return 0
  fi

  local owner_pid="" reason=""
  if [[ -d "${lock_dir}" ]]; then
    if [[ -f "${pid_file}" ]]; then
      owner_pid="$(cat "${pid_file}" 2>/dev/null || echo '')"
    fi
    if [[ -n "${owner_pid}" ]]; then
      reason="$(get_gone_reason "${lock_dir}" "${owner_pid}")"
      # Read again: a holder can release and end while it is judged, and the lock is then the next one's.
      [[ "$(cat "${pid_file}" 2>/dev/null || true)" == "${owner_pid}" ]] || reason=""
    elif is_older_than_min "${lock_dir}" "${PIDLESS_STALE_MIN}"; then
      reason="no pid file for over ${PIDLESS_STALE_MIN} min"
    fi
  fi

  if [[ -n "${reason}" ]]; then
    # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
    if ga_guard_path "${lock_dir}"; then
      rm -rf -- "${lock_dir:?}"
    fi || true
    printf 'wiki-lock: reaped stale lock (%s) at %s\n' "${reason}" "${lock_dir}" >&2
  fi
  rmdir -- "${reap_token}" 2>/dev/null || true
}

# set_holder <lock dir> <pid> <start> — record who holds a lock just made. temp + rename: a reader
# sees either no file or the whole one, never a part. `holder` repeats the pid and lands before it,
# so a reader never compares one holder's pid with another's start time.
set_holder() {
  local lock_dir="$1" owner_pid="$2" owner_start="$3"
  if [[ -n "${owner_start}" ]]; then
    printf '%s %s\n' "${owner_pid}" "${owner_start}" >"${lock_dir}/holder.tmp"
    mv -f -- "${lock_dir}/holder.tmp" "${lock_dir}/holder"
  fi
  printf '%s\n' "${owner_pid}" >"${lock_dir}/pid.tmp"
  mv -f -- "${lock_dir}/pid.tmp" "${lock_dir}/pid"
}

# $3 = owner PID to record as the holder. The bare `acquire` subcommand passes
# $PPID (the caller shell) because this helper process exits the instant acquire
# returns — recording $$ would record an already-dead PID, which reap_if_stale
# would then reap out from under the live caller, defeating exclusion. The `with`
# form passes $$ instead: that helper stays alive for the command's lifetime, so
# it IS the real holder.
acquire_lock() {
  local name="$1"
  local timeout="${2:-${DEFAULT_TIMEOUT}}"
  local owner_pid="${3:-$$}"
  local lock_dir legacy_dir owner_start
  lock_dir="$(lock_path "${name}")"
  legacy_dir="$(legacy_lock_path "${name}")"
  owner_start="$(get_process_start "${owner_pid}")"
  ensure_lock_root

  local waited=0
  while ((waited <= timeout)); do
    reap_if_stale "${lock_dir}"

    # Atomic: mkdir fails if directory exists. A live pre-upgrade holder still excludes us.
    # shellcheck disable=SC2310  # predicate in a condition by design
    if ! legacy_lock_held "${legacy_dir}" && mkdir -- "${lock_dir}" 2>/dev/null; then
      set_holder "${lock_dir}" "${owner_pid}" "${owner_start}"
      date -u +%Y-%m-%dT%H:%M:%SZ >"${lock_dir}/acquired_at"
      return 0
    fi

    sleep 1
    waited=$((waited + 1))
  done

  printf 'wiki-lock: timeout after %ss acquiring %s\n' \
    "${timeout}" "${name}" >&2
  return 2
}

# $2 = owner PID claimed by the releaser, matched against the recorded holder so
# one process cannot release another's lock. Mirrors acquire_lock's owner model:
# the bare `release` subcommand passes $PPID, the `with` form passes $$.
release_lock() {
  local name="$1"
  local owner_pid_self="${2:-$$}"
  local lock_dir
  lock_dir="$(lock_path "${name}")"

  [[ -d "${lock_dir}" ]] || return 0

  # Only release if we own it (pid match) — prevents cross-process stomping. A lock with no pid yet
  # is another process mid-acquire (the `with` trap also fires after a timed-out acquire), so it is
  # left alone too; an abandoned pid-less lock is reaped by reap_if_stale instead.
  local owner_pid
  owner_pid="$(cat "${lock_dir}/pid" 2>/dev/null || echo '')"
  if [[ "${owner_pid}" != "${owner_pid_self}" ]]; then
    return 0
  fi

  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${lock_dir}"; then
    rm -rf -- "${lock_dir:?}"
  fi || true
  return 0
}

cmd_with() {
  # Parse: with <name> [timeout] -- <command...>
  local name="$1"
  shift
  [[ -n "${name}" ]] || usage

  local timeout="${DEFAULT_TIMEOUT}"
  if [[ "${1:-}" != "--" && -n "${1:-}" ]]; then
    timeout="$1"
    shift
  fi

  [[ "${1:-}" == "--" ]] || usage
  shift
  (($# > 0)) || usage

  # This helper process stays alive for the command's lifetime, so it IS the real
  # holder — record its own $$ as owner. Register cleanup BEFORE acquiring so
  # release fires on any exit path.
  # shellcheck disable=SC2064  # expand name/pid now, not at trap time
  trap "release_lock '${name}' $$" EXIT INT TERM

  acquire_lock "${name}" "${timeout}" "$$"

  local exit_code=0
  "$@" || exit_code=$?
  return "${exit_code}"
}

main() {
  (($# >= 1)) || usage
  local subcmd="$1"
  shift

  case "${subcmd}" in
    acquire)
      (($# >= 1)) || usage
      # The caller shell ($PPID) is the real holder — this helper exits on return.
      acquire_lock "$1" "${2:-${DEFAULT_TIMEOUT}}" "${PPID}"
      ;;
    release)
      (($# >= 1)) || usage
      release_lock "$1" "${PPID}"
      ;;
    with)
      cmd_with "$@"
      ;;
    -h | --help)
      usage
      ;;
    *)
      usage
      ;;
  esac
}

main "$@"
