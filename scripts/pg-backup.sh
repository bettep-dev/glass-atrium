#!/usr/bin/env bash
# pg-backup.sh — nightly pg_dump of the `glass_atrium` database, with 14-dump rotation.
# Runs from launchd at 02:30 daily
# (com.glass-atrium.pg-backup). Idempotent and safe to invoke manually any time.
#
# Storage:   <atrium_backup_dir>/glass_atrium-YYYYMMDD-HHMMSS.dump (custom -F c) — the
#            directory is resolved by the shared ADR-6 resolver, never derived here.
#            A dump gets this name only once pg_dump has finished; until then it ends in .partial.
# Retention: keep the 14 newest dumps with a name of exactly the form above, by stamp and by file time,
#            and always the one this run made; older ones moved to ~/.Trash/, or deleted for good
#            on Linux when the home has no such folder.
#            A dump under any other name takes none of the 14 places and is never deleted for good.
#            The .partial file of a failed run holds no usable dump and is deleted.
# Auth:      peer authentication via Unix socket (/tmp). Socket-only absolute —
#            NEVER use -h, -p, or any TCP form. listen_addresses='' by design.
# Exit codes: 0 = new dump stored, older ones rotated · 1 = no new dump, or a new
#            dump stored beside an older one that could not be rotated.
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly TRASH_DIR="${HOME}/.Trash"
readonly RETAIN_COUNT=14
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
readonly TIMESTAMP
readonly FILENAME="glass_atrium-${TIMESTAMP}.dump"

log() {
  printf '[pg-backup] %s\n' "$*" >&2
}

die() {
  log "ERROR: $*"
  exit 1
}

trap 'die "line ${LINENO}: ${BASH_COMMAND}"' ERR

# Unattended job → a missing guard costs a leftover .partial or older dump, never the new dump.
if [[ -r "${SCRIPT_DIR}/lib/path-guard.sh" ]]; then
  # shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
  source "${SCRIPT_DIR}/lib/path-guard.sh"
fi

# Resolve the backup directory through the shared ADR-6 resolver, which is the ONE
# place that decides whether [paths].backup_dir is adopted. This script no longer
# derives the path itself, so an operator relocation reaches the nightly job.
#
# LIBRARY-ABSENT FALLBACK. This runs unattended from launchd, so a library that
# moved must not stop the dump: the default location is spelled here as the
# last-resort constant and the run continues after ONE loud WARN. That literal is
# pinned byte-equal to the resolver's own default by
# test/db-backup-path-consistency.bats — the duplication is deliberate (the SoT is
# unreachable in exactly the branch that needs it) and mechanically held equal.
#
# SEAM: ATRIUM_CONFIG_LIB is a TEST-ONLY override of the library PATH — the sandbox
# seam the bats suites pin, never an operator knob. Production always resolves the
# sibling path spelled below, the same way ATRIUM_CONFIG_TOML and GA_DB_BACKUP_DIR
# are labelled test/sandbox overrides in atrium-config.sh.
resolve_backup_dir() {
  local lib="${ATRIUM_CONFIG_LIB:-${SCRIPT_DIR}/lib/atrium-config.sh}"
  # An && chain, not `|| true`: every step's failure lands on the one fallback arm
  # below, so no status is discarded and set -e stays armed for the rest of the run.
  # shellcheck source-path=SCRIPTDIR source=lib/atrium-config.sh
  if [[ -r "${lib}" ]] && . "${lib}" && declare -F atrium_backup_dir >/dev/null; then
    atrium_backup_dir
    return 0
  fi
  log "WARN: backup-dir resolver unavailable (${lib}) — using the default location"
  printf '%s\n' "${GA_DATA_ROOT:-${HOME}/.glass-atrium}/backups/postgres"
}

BACKUP_DIR="$(resolve_backup_dir)"
readonly BACKUP_DIR
readonly DUMP_PATH="${BACKUP_DIR}/${FILENAME}"
# Outside both the rotation glob and the resolver's `*.dump` census.
readonly PARTIAL_PATH="${DUMP_PATH}.partial"

# shellcheck disable=SC2329  # invoked by the EXIT trap
delete_partial() {
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${PARTIAL_PATH}"; then rm -f -- "${PARTIAL_PATH:?}"; fi
}

# is_trash_missing — true only on Linux, in a home of this user's own that can be searched.
# A failed lookup looks like a missing folder → every other case counts as not known.
is_trash_missing() {
  # shellcheck disable=SC2312  # no answer is no "Linux"
  [[ "$(uname -s)" == "Linux" ]] || return 1
  [[ "${HOME}" == /* && -d "${HOME}" && -x "${HOME}" && -O "${HOME}" ]] || return 1
  [[ ! -e "${TRASH_DIR}" && ! -L "${TRASH_DIR}" ]]
}

# is_own_name <file name> — true for a name that is this run's own but for the digits of its stamp.
is_own_name() {
  [[ "${1//[0-9]/0}" == "${FILENAME//[0-9]/0}" ]]
}

# is_past_window <dump> — RETAIN_COUNT of the script's own dumps are newer by the stamp in the name, and as many by file time.
# A stamp later than this run's own says that a clock was wrong → it takes no place of the stamps up to now.
is_past_window() {
  local dump="$1" other newer_stamps=0 newer_files=0
  for other in "${own_dumps[@]}"; do
    if [[ "${other}" > "${dump}" && ("${dump}" > "${DUMP_PATH}" || ! "${other}" > "${DUMP_PATH}") ]]; then
      ((newer_stamps += 1))
    fi
    if [[ "${other}" -nt "${dump}" ]]; then ((newer_files += 1)); fi
  done
  ((newer_stamps >= RETAIN_COUNT && newer_files >= RETAIN_COUNT))
}

# rotate_dump <dump> — deleted for good where the trash folder is known to be missing, else moved there.
# A move that fails is a failure, never a reason to delete. Under any other name than the script's own a dump
# is never deleted for good: someone put it there by hand.
rotate_dump() {
  local dump="$1" base trash_target
  base="$(basename "${dump}")"
  # shellcheck disable=SC2310  # pure predicates — nothing inside them for errexit to catch
  if is_trash_missing; then
    if ! is_own_name "${base}"; then
      log "no trash folder, left in place, not a name this script writes: ${base}"
      return 0
    fi
    if ga_guard_path "${dump}"; then rm -f -- "${dump:?}"; fi
    [[ ! -e "${dump}" ]] || return 1
    log "no trash folder, deleted for good: ${base}"
    return 0
  fi
  trash_target="${TRASH_DIR}/${base}.$(date +%s)" # suffix → no collision with an earlier Trash entry
  mv "${dump}" "${trash_target}" || return 1
  log "rotated to trash: ${base} → ${trash_target}"
}

# 1. Ensure backup directory exists. mkdir -p is idempotent.
#
#    CREATION MASK (CWE-732). A dump is the entire database in one file, so it must
#    not land 0644 under the caller's default mask: 077 makes a directory this step
#    creates 0700 and the dump written at step 3 0600. The same user runs pg_restore,
#    so owner-only loses nothing.
#
#    SCOPED, not global — restored before step 4, the rotation, moves or deletes an old
#    dump, so the rest of the run keeps whatever mask the operator's environment
#    set. A `die` between here and there exits the process, which restores it too.
#
#    HONEST LIMIT: umask governs CREATION only. An already-existing backup directory
#    keeps the mode it has, and this step does not tighten it — that is the
#    reconciler's surface, not the nightly job's.
PRIOR_UMASK="$(umask)"
readonly PRIOR_UMASK
umask 077
mkdir -p "${BACKUP_DIR}"

# 2. Verify pg_dump is on PATH. Under launchd the EnvironmentVariables PATH
#    must include /opt/homebrew/bin (Apple-Silicon Homebrew) — fail loud if
#    not found rather than silently producing zero-byte dumps.
if ! command -v pg_dump >/dev/null 2>&1; then
  die "pg_dump not on PATH (PATH=${PATH})"
fi

# 3. Run the dump. Custom format (-F c) is compressed and supports parallel
#    pg_restore + selective TOC restore. Peer auth via Unix socket — no -h.
#    The rename is last: a file under the final name is a finished dump, size > 0.
log "starting pg_dump → ${DUMP_PATH}"
trap delete_partial EXIT
if ! pg_dump -d glass_atrium -F c -f "${PARTIAL_PATH}"; then
  die "pg_dump failed (db=glass_atrium, target=${DUMP_PATH})"
fi

if [[ ! -s "${PARTIAL_PATH}" ]]; then
  die "pg_dump produced empty file: ${DUMP_PATH}"
fi
mv "${PARTIAL_PATH}" "${DUMP_PATH}"

# Creation-mask scope ends here — everything below only moves or deletes files that already
# exist, so it runs under the operator's own mask.
umask "${PRIOR_UMASK}"

# POSIX byte count (identical on BSD+GNU) — NOT `stat -f`/`stat -c` (BSD/GNU-divergent:
# GNU `-f` means --file-system, so '%z' becomes a bad file operand and the ERR trap dies).
dump_bytes="$(wc -c <"${DUMP_PATH}" | tr -d '[:space:]')"
log "dump complete: ${DUMP_PATH} (${dump_bytes} bytes)"

# 4. Rotation: is_past_window picks the dumps, rotate_dump takes them.
#    Candidate glob is the DATED nightly form `glass_atrium-[0-9]*.dump` ONLY:
#    keep-forever pre-uninstall dumps (`glass_atrium-pre-uninstall-*.dump`, set
#    by lib/ga-db.sh drop_databases) begin with `p`, so they are never rotated.
shopt -s nullglob
all_dumps=()
own_dumps=()
for dump_file in "${BACKUP_DIR}"/glass_atrium-[0-9]*.dump; do
  all_dumps+=("${dump_file}")
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if is_own_name "${dump_file##*/}"; then own_dumps+=("${dump_file}"); fi
done
shopt -u nullglob

dump_total="${#all_dumps[@]}"
log "found ${dump_total} dump(s) in ${BACKUP_DIR}"

if ((dump_total > RETAIN_COUNT)); then
  failed_count=0
  for old_path in "${all_dumps[@]}"; do
    # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
    is_past_window "${old_path}" || continue
    # shellcheck disable=SC2310  # each step inside checks its own status
    if ! rotate_dump "${old_path}"; then
      log "WARN: failed to rotate ${old_path} (continuing)"
      ((failed_count += 1))
    fi
  done
  if ((failed_count > 0)); then
    die "the new dump is stored, but ${failed_count} older dump(s) could not be rotated and stay in ${BACKUP_DIR}"
  fi
else
  log "rotation skipped: ${dump_total} ≤ ${RETAIN_COUNT}"
fi

log "done"
exit 0
