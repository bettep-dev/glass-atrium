#!/usr/bin/env bash
# monitor-log-rotate.sh — size-triggered, fd-preserving rotation for monitor logs
# Usage: monitor-log-rotate.sh
#
# Behavior: (1) iterate the canonical monitor logs (out + err), the named /tmp
#   launchd sink members (every rendered plist log, this rotator's own two included)
#   and the named data-root logs (retiring any pre-move /tmp copy of those first);
#   (2) rotate a log
#   only when size exceeds the threshold (default 50 MiB), else skip silently;
#   (3) copy to a timestamped sibling, gzip it, then truncate the original in place
#      (`: > "${log}"`). Truncation (NOT unlink + recreate) is mandatory: launchd
#      opens the StandardOutPath/StandardErrorPath fds at launch and never reopens
#      them — replacing the inode orphans the daemon's fd, silently swallowing log
#      output until restart.
#   (4) prune .gz archives older than 30 days via `find -delete` — the one place
#      files are removed; glob-bounded in a known dir, build-artifact exception.
#
# Rationale: monitor.out.log can accumulate 4 MiB+ in 3 days, masking the err.log
# stale-mtime diagnostic. Daily size-triggered rotation keeps the active log small
# for grep + tail while preserving compressed history.
#
# Idempotency: safe to re-invoke. Below-threshold = no-op; the per-second timestamp
# suffix would collide only on same-second concurrent runs — acceptable since launchd
# dispatches this at 02:30 daily, never concurrently.
#
# Invoked by: launchd (com.glass-atrium.monitor-log-rotate.plist) daily at 02:30 on the system clock.
# Manual invocation: bash monitor-log-rotate.sh
#
# Exit codes:
#   0 = success (zero or more rotations completed)
#   1 = unrecoverable error (handled by set -e + trap)
set -Eeuo pipefail
IFS=$'\n\t'

# The shared path guard gates the one forced delete here (retire_legacy_tmp_log).
# Readability checked first: bash 3.2 under set -e exits on a failed source before any message.
SELF_DIR="$(dirname -- "${BASH_SOURCE[0]}")"
readonly PATH_GUARD="${SELF_DIR}/lib/path-guard.sh"
if [[ ! -r "${PATH_GUARD}" ]]; then
  printf 'monitor-log-rotate: FATAL: cannot source the shared path guard %s\n' "${PATH_GUARD}" >&2
  exit 1
fi
# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "${PATH_GUARD}" || exit 1
# The config accessors name the daemons' log directory (atrium_daemon_log_dir), checked the same way.
readonly ATRIUM_CONFIG_LIB="${SELF_DIR}/lib/atrium-config.sh"
if [[ ! -r "${ATRIUM_CONFIG_LIB}" ]]; then
  printf 'monitor-log-rotate: FATAL: cannot source the config accessors %s\n' "${ATRIUM_CONFIG_LIB}" >&2
  exit 1
fi
# shellcheck source-path=SCRIPTDIR source=lib/atrium-config.sh
source "${ATRIUM_CONFIG_LIB}" || exit 1

readonly LOG_ROOT="${HOME}/.claude/logs"
# Second sink (legacy): launch agents rendered before the log move wrote their
# StandardOutPath/StandardErrorPath into /tmp, this rotator's own two logs included. A job keeps
# that fd until it is reloaded, so these copies are still rotated, never removed. The sink is
# shared with every local account, so a member is touched only when it is a regular file this
# user owns (a planted symlink or a foreign file is left alone), the members are named rather
# than globbed, and the archive prune is keyed to each member's own name. Overridable for test
# seeding only.
readonly TMP_LOG_ROOT="${GA_TMP_LOG_ROOT:-/tmp}"
readonly TMP_LOG_NAMES="autoagent-daemon-loop.log
wiki-compile.log
pg-backup.log
monitor-log-rotate.out.log
monitor-log-rotate.err.log
glass-atrium-update-oneshot.log"
# Third sink: the owner-only data-root log dir that the shell-appended daemon logs moved
# to out of /tmp. A pre-move copy still sitting in /tmp is archived here once (only a
# regular file this user owns; a symlink or a foreign file is left alone) and removed —
# nothing holds those two open, so removing them orphans no fd.
DATA_LOG_ROOT="$(atrium_daemon_log_dir)"
readonly DATA_LOG_ROOT
readonly DATA_LOG_NAMES="wiki-daemon-loop.log
autoagent-status-backfill.log"
# The launchd sinks' current home (render-launchd-plists.sh -> DATA_LOG_DIR, update.sh's one-shot):
# the same names as the legacy /tmp members, rotated in the data-root dir.
readonly DATA_SINK_NAMES="${TMP_LOG_NAMES}"
# 50 MiB threshold — keeps the active log under a single grep buffer, batching
# rotations to ~weekly cadence at observed write rates.
readonly MAX_SIZE_BYTES=$((50 * 1024 * 1024))
# 30 days — compressed archive retention; older .gz files are pruned. Adjust
# only if regulatory retention requirements change.
readonly ARCHIVE_RETENTION_DAYS=30

trap 'echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2' ERR

rotate_one() {
  local log_path="$1"

  # Missing file is normal for monitor.err.log (zero stderr since the last launchd
  # reload) — skip silently rather than warn.
  if [[ ! -f "${log_path}" ]]; then
    return 0
  fi

  # POSIX byte count (identical on BSD+GNU) — NOT `stat -f`/`stat -c` (BSD/GNU-divergent:
  # GNU `-f` means --file-system, so '%z' becomes a bad file operand and the ERR trap dies).
  local size
  size="$(wc -c <"${log_path}" | tr -d '[:space:]')"

  if ((size <= MAX_SIZE_BYTES)); then
    return 0
  fi

  # 1. snapshot the live log to a timestamped sibling
  local stamp
  stamp="$(date +"%Y-%m-%d_%H%M%S")"
  local rotated="${log_path}.${stamp}"

  cp "${log_path}" "${rotated}"

  # 2. compress the snapshot — gzip removes the source on success
  gzip "${rotated}"

  # 3. truncate the original in place; preserves the daemon's open fd
  : >"${log_path}"

  echo "rotated: ${rotated}.gz (size=${size})"
}

# Archive a pre-move /tmp copy of a data-root log into DATA_LOG_ROOT, then remove it.
retire_legacy_tmp_log() {
  local name="$1"
  local legacy="${TMP_LOG_ROOT}/${name}"
  [[ -f "${legacy}" && ! -L "${legacy}" && -O "${legacy}" ]] || return 0 # GA-ABSORB[benign]: no legacy copy, or a symlink or foreign file we must never read or remove — nothing to retire
  (umask 077 && mkdir -p -- "${DATA_LOG_ROOT}")
  local dest
  dest="${DATA_LOG_ROOT}/${name}.legacy-tmp.$(date +"%Y-%m-%d_%H%M%S").gz"
  gzip -c -- "${legacy}" >"${dest}"
  if ga_guard_path "${legacy}"; then rm -f -- "${legacy:?}"; fi
  echo "retired legacy /tmp log: ${legacy} -> ${dest}"
}

prune_archives() {
  local dir="$1" pattern="$2"
  # `|| true` justified: find exits non-zero on an empty dir or a concurrent-delete
  # race — a no-op here that MUST NOT fail the rotation cycle.
  # GA-ABSORB[benign]: find exits non-zero on an empty dir or a concurrent-delete race — a prune no-op, never a failure
  find "${dir}" -maxdepth 1 -name "${pattern}" -mtime +"${ARCHIVE_RETENTION_DAYS}" -delete 2>/dev/null || true
}

main() {
  local log name
  for log in "${LOG_ROOT}/monitor.out.log" "${LOG_ROOT}/monitor.err.log"; do
    rotate_one "${log}"
  done
  prune_archives "${LOG_ROOT}" "*.gz"

  # Intentional split of the newline-separated member list (IFS=$'\n\t').
  # shellcheck disable=SC2086
  for name in ${TMP_LOG_NAMES}; do
    # shared dir → only a regular file this user owns, never a symlink or someone else's file
    if [[ -f "${TMP_LOG_ROOT}/${name}" && ! -L "${TMP_LOG_ROOT}/${name}" && -O "${TMP_LOG_ROOT}/${name}" ]]; then
      rotate_one "${TMP_LOG_ROOT}/${name}"
    fi
    prune_archives "${TMP_LOG_ROOT}" "${name}.*.gz"
  done

  # shellcheck disable=SC2086
  for name in ${DATA_SINK_NAMES}; do
    rotate_one "${DATA_LOG_ROOT}/${name}"
    if [[ -d "${DATA_LOG_ROOT}" ]]; then
      prune_archives "${DATA_LOG_ROOT}" "${name}.*.gz"
    fi
  done

  # shellcheck disable=SC2086
  for name in ${DATA_LOG_NAMES}; do
    retire_legacy_tmp_log "${name}"
    rotate_one "${DATA_LOG_ROOT}/${name}"
    if [[ -d "${DATA_LOG_ROOT}" ]]; then
      prune_archives "${DATA_LOG_ROOT}" "${name}.*.gz"
    fi
  done
}

main "$@"
