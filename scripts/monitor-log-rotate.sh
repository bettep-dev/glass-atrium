#!/usr/bin/env bash
# monitor-log-rotate.sh — size-triggered, fd-preserving rotation for monitor logs
# Usage: monitor-log-rotate.sh
#
# Behavior: (1) iterate the canonical monitor logs (out + err), the named /tmp
#   launchd sink members (every rendered plist log, this rotator's own two included)
#   and the named data-root logs (retiring any pre-move /tmp copy of those first);
#   (2) rotate a log
#   only when size exceeds the threshold (default 50 MiB), else skip silently;
#   (3) copy to a new timestamped file, add what the log gained meanwhile and truncate the
#      original in place, then gzip the copy. The copy sits beside its log, a /tmp member's in the
#      data-root log dir; a name that exists is refused, and so is a folder of another account. A folder that
#      group or others can write to is set to owner-only first. A log that is a link or has a second name stays as
#      it is. A log has one unfinished copy at most: the next run goes on with it before it makes another.
#      Truncation (NOT unlink + recreate) is mandatory: launchd
#      opens the StandardOutPath/StandardErrorPath fds at launch and never reopens
#      them — replacing the inode orphans the daemon's fd, silently swallowing log
#      output until restart.
#   (4) prune this script's own .gz archives older than 30 days via `find -delete`;
#      glob-bounded in a known dir, build-artifact exception. Any other .gz stays.
#
# Rationale: monitor.out.log can accumulate 4 MiB+ in 3 days, masking the err.log
# stale-mtime diagnostic. Daily size-triggered rotation keeps the active log small
# for grep + tail while preserving compressed history.
#
# Idempotency: safe to re-invoke. Below-threshold = no-op; of two runs at once the later one
# finds the copy of the earlier one and leaves that log to it.
#
# Invoked by: launchd (com.glass-atrium.monitor-log-rotate.plist) daily at 02:30 on the system clock.
# Manual invocation: bash monitor-log-rotate.sh
#
# Exit codes:
#   0 = success (zero or more rotations completed)
#   1 = at least one log could not be rotated (every other log still was), or an
#       unrecoverable error (handled by set -e + trap)
#
# shellcheck disable=SC2310  # a function whose status a caller tests checks each of its steps itself
set -Eeuo pipefail
IFS=$'\n\t'

# The shared path guard gates the forced deletes here (create_snapshot, retire_legacy_tmp_log).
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
# than globbed, the archive prune is keyed to each member's own name, and a member's snapshot is
# made in the data-root log dir, where no other account can plant a link. Overridable for test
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
# nothing holds these open, so removing them orphans no fd.
DATA_LOG_ROOT="$(atrium_daemon_log_dir)"
readonly DATA_LOG_ROOT
readonly DATA_LOG_NAMES="wiki-daemon-loop.log
autoagent-status-backfill.log
autoagents-eval.log"
# The launchd sinks' current home (render-launchd-plists.sh -> DATA_LOG_DIR, update.sh's one-shot):
# the same names as the legacy /tmp members, rotated in the data-root dir.
readonly DATA_SINK_NAMES="${TMP_LOG_NAMES}"
# 50 MiB threshold — keeps the active log under a single grep buffer, batching
# rotations to ~weekly cadence at observed write rates.
readonly MAX_SIZE_BYTES=$((50 * 1024 * 1024))
# 30 days — compressed archive retention. Adjust only if regulatory retention requirements change.
readonly ARCHIVE_RETENTION_DAYS=30
# The stamp every archive name carries, and the glob the prune knows it by.
readonly STAMP_FORMAT="%Y-%m-%d_%H%M%S"
readonly STAMP_GLOB="[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]_[0-9][0-9][0-9][0-9][0-9][0-9]"
# A snapshot written to within this time may be another run's work in progress.
readonly SNAPSHOT_BUSY_MINUTES=60

trap 'echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2' ERR

# ensure_own_folder <folder> — made owner-only when missing. An existing one must be this user's, and one that
# group or others can write to is set to owner-only → no other account can plant or swap a name in it.
ensure_own_folder() {
  local writable_by_others
  (umask 077 && mkdir -p -- "$1") || return 1
  if [[ ! -O "$1" ]]; then
    printf 'monitor-log-rotate: %s belongs to another account, no log is copied there\n' "$1" >&2
    return 1
  fi
  writable_by_others="$(find -H "$1" -maxdepth 0 \( -perm -020 -o -perm -002 \))" || return 1
  [[ -z "${writable_by_others}" ]] || chmod -- 700 "$1"
}

# create_private_file <path> — an empty owner-only file in a folder of this user's own. The call that
# creates it refuses a name that exists, a link included → nothing is written through a planted name.
create_private_file() {
  ensure_own_folder "${1%/*}" \
    && perl -MFcntl -e 'sysopen(my $file, $ARGV[0], O_WRONLY | O_CREAT | O_EXCL, 0600) or die "create $ARGV[0]: $!\n"' -- "$1"
}

# is_only_name <file> — false for a link and for a file with a second name: emptying it would empty a file elsewhere.
is_only_name() {
  local found
  found="$(find "$1" -maxdepth 0 -type f -links 1)" || return 1
  [[ -n "${found}" ]]
}

# create_snapshot <log> <snapshot> — a copy that stops half way is deleted: the log still holds every line.
create_snapshot() {
  local log_path="$1" snapshot="$2"
  create_private_file "${snapshot}" || return 1
  if cp "${log_path}" "${snapshot}"; then return 0; fi
  if ga_guard_path "${snapshot}"; then rm -f -- "${snapshot:?}"; fi
  return 1
}

# get_left_snapshot <archive path without its stamp> — the newest uncompressed snapshot an earlier run left there.
# Lines are added to it → only a file of this user's own that no other name leads to. One whose archive stands beside
# it is not taken: gzip refuses that name, and the log was cut before gzip ran. -H: the folder may be a link.
get_left_snapshot() {
  local newest
  newest="$(find -H "${1%/*}" -maxdepth 1 -type f -links 1 -user "${EUID}" -name "${1##*/}.${STAMP_GLOB}" | sort | tail -n 1)" || return 1
  [[ -z "${newest}" || -e "${newest}.gz" ]] || printf '%s\n' "${newest}"
}

# is_start_of <snapshot> <log> — the log still begins with the whole snapshot, so it was not cut after the copy.
# ponytail: a log cut and then filled with the same bytes again passes too and loses that one repeat;
# telling them apart takes a mark set at the cut.
is_start_of() {
  local size
  size="$(wc -c <"$1" | tr -d '[:space:]')" || return 1
  head -c "${size}" "$2" | cmp -s - "$1"
}

SNAPSHOT=""
# set_snapshot <log> <archive path without its stamp> — sets SNAPSHOT to the copy to finish: the one an earlier run left
# while the log still begins with it, else a new one. A left one whose log was cut only lacks its compression.
set_snapshot() {
  local log_path="$1" archive_base="$2" busy
  SNAPSHOT="$(get_left_snapshot "${archive_base}")" || return 1
  if [[ -n "${SNAPSHOT}" ]]; then
    busy="$(find "${SNAPSHOT}" -maxdepth 0 -mmin "-${SNAPSHOT_BUSY_MINUTES}")" || return 1
    if [[ -n "${busy}" ]]; then
      printf 'monitor-log-rotate: a copy made less than %s minutes ago stands at %s, no second one is made\n' \
        "${SNAPSHOT_BUSY_MINUTES}" "${SNAPSHOT}" >&2
      return 1
    fi
    if is_start_of "${SNAPSHOT}" "${log_path}"; then
      touch -- "${SNAPSHOT}" # the archive's age counts from the cut, not from the first try
      return
    fi
    gzip "${SNAPSHOT}" || return 1
  fi
  SNAPSHOT="${archive_base}.$(date +"${STAMP_FORMAT}")" || return 1
  create_snapshot "${log_path}" "${SNAPSHOT}"
}

# rotate_one <log> [archive path without its stamp] — the default archive sits beside the log.
# Callers test its status, which switches errexit off in here → every step checks its own.
rotate_one() {
  local log_path="$1" archive_base="${2:-$1}"

  # Missing file is normal for monitor.err.log (zero stderr since the last launchd
  # reload) — skip silently rather than warn.
  if [[ ! -f "${log_path}" ]]; then
    return 0
  fi

  # POSIX byte count (identical on BSD+GNU) — NOT `stat -f`/`stat -c` (BSD/GNU-divergent:
  # GNU `-f` means --file-system, so '%z' becomes a bad file operand and the ERR trap dies).
  local size
  size="$(wc -c <"${log_path}" | tr -d '[:space:]')" || return 1

  if ((size <= MAX_SIZE_BYTES)); then
    return 0
  fi

  # 1. owner-only folder first → what the look at the log's name finds stays so
  ensure_own_folder "${archive_base%/*}" || return 1
  if ! is_only_name "${log_path}"; then
    printf 'monitor-log-rotate: %s is a link or has a second name, it is not rotated\n' "${log_path}" >&2
    return 1
  fi

  # 2. snapshot the live log
  set_snapshot "${log_path}" "${archive_base}" || return 1

  # 3. finish the snapshot and empty the original in place; preserves the daemon's open fd.
  #    A cut that fails keeps the snapshot: the log may be empty already.
  cut_log "${log_path}" "${SNAPSHOT}" || return 1

  # 4. compress the snapshot — gzip removes the source on success and refuses an archive name that exists
  gzip "${SNAPSHOT}" || return 1

  echo "rotated: ${SNAPSHOT}.gz (size=${size})"
}

# cut_log <log> <snapshot> — append what the log holds past the snapshot's end, then truncate the log.
# The open refuses a link. One process does both → no command start between the last read and the cut.
# ponytail: a line landing between that empty read and the truncate is lost, as no call reads and cuts
# at once; closing it takes a writer that reopens its log on request.
cut_log() {
  perl -e '
    use strict; use warnings; use Fcntl qw(O_RDWR O_NOFOLLOW);
    my ($log_path, $snapshot_path) = @ARGV;
    sysopen(my $log, $log_path, O_RDWR | O_NOFOLLOW) or die "open $log_path: $!\n";
    binmode($log);
    open(my $snapshot, ">>:raw", $snapshot_path) or die "open $snapshot_path: $!\n";
    sysseek($log, -s $snapshot, 0) or die "seek $log_path: $!\n";
    while (my $length = sysread($log, my $chunk, 1 << 20) // die "read $log_path: $!\n") {
      (syswrite($snapshot, $chunk) // 0) == $length or die "write $snapshot_path: $!\n";
    }
    truncate($log, 0) or die "truncate $log_path: $!\n";
  ' -- "$1" "$2"
}

# Archive a pre-move /tmp copy of a data-root log into DATA_LOG_ROOT, then remove it.
retire_legacy_tmp_log() {
  local name="$1"
  local legacy="${TMP_LOG_ROOT}/${name}"
  [[ -f "${legacy}" && ! -L "${legacy}" && -O "${legacy}" ]] || return 0 # GA-ABSORB[benign]: no legacy copy, or a symlink or foreign file we must never read or remove — nothing to retire
  local dest
  dest="${DATA_LOG_ROOT}/${name}.legacy-tmp.$(date +"${STAMP_FORMAT}").gz" || return 1
  create_private_file "${dest}" || return 1
  gzip -c -- "${legacy}" >"${dest}" || return 1
  if ga_guard_path "${legacy}"; then rm -f -- "${legacy:?}"; fi
  [[ ! -e "${legacy}" ]] || return 1
  echo "retired legacy /tmp log: ${legacy} -> ${dest}"
}

# prune_archives <dir> <log name> — the stamp keeps an archive someone else made of the same log out.
prune_archives() {
  local dir="$1" name="$2"
  # `|| true` justified: find exits non-zero on an empty dir or a concurrent-delete
  # race — a no-op here that MUST NOT fail the rotation cycle.
  # GA-ABSORB[benign]: find exits non-zero on an empty dir or a concurrent-delete race — a prune no-op, never a failure
  find "${dir}" -maxdepth 1 -name "${name}.*${STAMP_GLOB}.gz" -mtime +"${ARCHIVE_RETENTION_DAYS}" -delete 2>/dev/null || true
}

HAS_FAILED=0
# note_failure <log> — the failed step has said why; the run goes on with the other logs.
note_failure() {
  printf 'monitor-log-rotate: ERROR: could not finish rotating %s (reason above); going on with the other logs\n' "$1" >&2
  HAS_FAILED=1
}

main() {
  local name
  for name in monitor.out.log monitor.err.log; do
    rotate_one "${LOG_ROOT}/${name}" || note_failure "${LOG_ROOT}/${name}"
    prune_archives "${LOG_ROOT}" "${name}"
  done

  # Intentional split of the newline-separated member list (IFS=$'\n\t').
  # shellcheck disable=SC2086
  for name in ${TMP_LOG_NAMES}; do
    # shared dir → only a regular file this user owns, never a symlink or someone else's file
    if [[ -f "${TMP_LOG_ROOT}/${name}" && ! -L "${TMP_LOG_ROOT}/${name}" && -O "${TMP_LOG_ROOT}/${name}" ]]; then
      rotate_one "${TMP_LOG_ROOT}/${name}" "${DATA_LOG_ROOT}/${name}.legacy-tmp" || note_failure "${TMP_LOG_ROOT}/${name}"
    fi
    prune_archives "${TMP_LOG_ROOT}" "${name}"
  done

  # shellcheck disable=SC2086
  for name in ${DATA_SINK_NAMES}; do
    rotate_one "${DATA_LOG_ROOT}/${name}" || note_failure "${DATA_LOG_ROOT}/${name}"
    if [[ -d "${DATA_LOG_ROOT}" ]]; then
      prune_archives "${DATA_LOG_ROOT}" "${name}"
    fi
  done

  # shellcheck disable=SC2086
  for name in ${DATA_LOG_NAMES}; do
    retire_legacy_tmp_log "${name}" || note_failure "${TMP_LOG_ROOT}/${name}"
    rotate_one "${DATA_LOG_ROOT}/${name}" || note_failure "${DATA_LOG_ROOT}/${name}"
    if [[ -d "${DATA_LOG_ROOT}" ]]; then
      prune_archives "${DATA_LOG_ROOT}" "${name}"
    fi
  done
}

main "$@"
exit "${HAS_FAILED}"
