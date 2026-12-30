#!/usr/bin/env bats
# pg-backup.sh rotation — keep-forever pre-uninstall dumps must NOT consume slots
# in the 14-dump rolling-backup window. The rotation candidate set is the dated
# nightly form only (glass_atrium-<digits>-...), so a kept-forever pre-uninstall
# dump (glass_atrium-pre-uninstall-..., written by lib/ga-db.sh drop_databases)
# never shrinks the rolling depth.
#
# Run via: bats test/pg-backup-rotation.bats
# Requires: bats (brew install bats-core), bash 3.2+
#
# It also pins the resolver wiring: the script resolves its directory through
# the shared resolver, so a configured relocation must carry BOTH the dump and its
# rotation, and an unreachable resolver library must still produce a dump — the job
# runs unattended from launchd, where dying because a library moved is the worst
# available outcome.
#
# Hermetic strategy: HOME is redirected to a mktemp sandbox (so the script's
# BACKUP_DIR + TRASH_DIR resolve inside it), and a fake pg_dump on PATH writes a
# non-empty payload — the real glass_atrium database and the real ~/.glass-atrium
# backups are never touched (SECURITY: no real pg_dump ever runs).
#
# BATS GATING NOTE (measured on bash 3.2.57 / 4.4.23 / 5.0.18 / 5.3.15 — bash is the variable, not
# bats): @test bodies run under errexit, but a bare non-final `[[ ]]` / `(( ))` does NOT gate on macOS
# bash 3.2.57 and DOES gate from bash 4.4 onward, CI's bash 5.3.9 included — whereas `[ ]`, `let`, a
# plain command and any final command gate on EVERY version.
# Every assertion below `return 1`s with its own message, so each fails independently on every version.

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
REAL_SCRIPT="${GA}/scripts/pg-backup.sh"
RETAIN_COUNT=14
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${REAL_SCRIPT}" ]] || skip "script not found: ${REAL_SCRIPT}"
  SANDBOX="$(mktemp -d -t ga-pgbackup-bats.XXXXXX)"
  FAKE_HOME="${SANDBOX}/home"
  BACKUP_DIR="${FAKE_HOME}/.glass-atrium/backups/postgres"
  TRASH_DIR="${FAKE_HOME}/.Trash"
  # The trash folder decides where an old dump goes; a test without one removes it.
  #
  # Created under a PINNED 022 mask, in a subshell so the pin cannot leak into the
  # rest of the test: the owner-only row reads 0755 back off this fixture to prove the script's own
  # 077 mask never chmods a directory an operator already made. Left to the caller's
  # mask, a runner at 027/077 creates it 0750/0700 and reds that assertion with a
  # "was re-moded" message naming a chmod that never happened.
  (
    umask 022
    mkdir -p -- "${BACKUP_DIR}" "${TRASH_DIR}"
  )
  FAKE_BIN="${SANDBOX}/bin"
  mkdir -p -- "${FAKE_BIN}"
  # Stub pg_dump: write a small non-empty payload to the -f target so the
  # script's non-empty gate passes without ever contacting a real database.
  cat >"${FAKE_BIN}/pg_dump" <<'STUB'
#!/usr/bin/env bash
out=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -f) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[[ -n "${out}" ]] && printf 'FAKE-DUMP-PAYLOAD\n' >"${out}"
exit 0
STUB
  chmod +x "${FAKE_BIN}/pg_dump"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# seed_nightly_in <dir> <count> — create <count> dated nightly dumps (ascending dates), each file
# time equal to its name's stamp, as a real dump's is.
seed_nightly_in() {
  local dir="$1" n="$2" i day
  mkdir -p -- "${dir}"
  for ((i = 1; i <= n; i++)); do
    day="$(printf '202601%02d' "${i}")"
    printf 'SEED\n' >"${dir}/glass_atrium-${day}-000000.dump"
    touch -t "${day}0000" "${dir}/glass_atrium-${day}-000000.dump"
  done
}

# seed_nightly <count> — the same, at the default location.
seed_nightly() {
  seed_nightly_in "${BACKUP_DIR}" "$1"
}

# Write one keep-forever pre-uninstall dump (matches lib/ga-db.sh naming), stamped between the two oldest
# nightly seeds: a rotation that counted it and went by age would move it out.
PREUNINSTALL_NAME="glass_atrium-pre-uninstall-20260101-120000.dump"
seed_preuninstall() {
  printf 'KEEP-FOREVER\n' >"${BACKUP_DIR}/${PREUNINSTALL_NAME}"
  touch -t 202601011200 "${BACKUP_DIR}/${PREUNINSTALL_NAME}"
}

# Count dated nightly dumps present (excludes the pre-uninstall dump, which
# begins with 'p' not a digit).
count_nightly_in() {
  find "$1" -maxdepth 1 -type f -name 'glass_atrium-[0-9]*.dump' | wc -l | tr -d '[:space:]'
}

count_nightly() {
  count_nightly_in "${BACKUP_DIR}"
}

# stub_failing <tool> <text> — the tool fails when an argument holds the text.
stub_failing() {
  printf '#!/usr/bin/env bash\n[[ "$*" == *%s* ]] && exit 1\nexec %q "$@"\n' "$2" "$(command -v "$1")" >"${FAKE_BIN}/$1"
  chmod +x "${FAKE_BIN}/$1"
}

# stub_system <name> — the system the script runs on, by the name uname gives.
stub_system() {
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" %q\n' "$1" >"${FAKE_BIN}/uname"
  chmod +x "${FAKE_BIN}/uname"
}

# stub_pg_dump <command> — a pg_dump that opens its -f target, then runs <command> as its last act.
stub_pg_dump() {
  cat >"${FAKE_BIN}/pg_dump" <<STUB
#!/usr/bin/env bash
while [[ "\$1" != "-f" ]]; do shift; done
exec 3>"\$2"
$1
STUB
}

# run_backup_with <config.toml path> <resolver library path> — drive the script with every variable that
# can move the backup dir unset or pinned: one left to the caller would rotate that caller's real dumps.
# A library path that does not exist exercises the fallback arm.
run_backup_with() {
  run env -u GA_DATA_ROOT -u GA_ROOT -u GA_DB_BACKUP_DIR \
    HOME="${FAKE_HOME}" PATH="${FAKE_BIN}:${PATH}" \
    ATRIUM_CONFIG_TOML="$1" ATRIUM_CONFIG_LIB="$2" \
    bash "${REAL_SCRIPT}"
}

# run_backup — the same with no config file: the default location under FAKE_HOME.
run_backup() {
  run_backup_with "${SANDBOX}/no-config.toml" "${GA}/scripts/lib/atrium-config.sh"
}

@test "rotation retains 14 nightly dumps despite a keep-forever pre-uninstall dump" {
  seed_nightly "${RETAIN_COUNT}" # 14 dated nightly dumps
  seed_preuninstall              # 1 keep-forever pre-uninstall dump
  run_backup                     # adds a 15th (today) nightly dump
  [[ "${status}" -eq 0 ]] || {
    echo "script exit ${status}: ${output}"
    return 1
  }
  # Pre-uninstall dump is excluded from the rotation budget, so the full 14-slot
  # window is retained for nightly dumps.
  local kept
  kept="$(count_nightly)"
  [[ "${kept}" -eq "${RETAIN_COUNT}" ]] || {
    echo "nightly retained = ${kept}, expected ${RETAIN_COUNT}"
    return 1
  }
}

@test "keep-forever pre-uninstall dump is never rotated to trash" {
  seed_nightly "${RETAIN_COUNT}"
  seed_preuninstall
  run_backup
  [[ "${status}" -eq 0 ]] || {
    echo "script exit ${status}: ${output}"
    return 1
  }
  [[ -f "${BACKUP_DIR}/${PREUNINSTALL_NAME}" ]] || {
    echo "pre-uninstall dump was rotated to trash (keep-forever violated)"
    return 1
  }
}

# --- where an old dump goes, and what a rotation that fails says ---------------

@test "on Linux a home without a trash folder keeps the newest 14 dumps and deletes the older ones for good" {
  local kept
  stub_system Linux
  rmdir -- "${TRASH_DIR}"
  seed_nightly "$((RETAIN_COUNT + 2))"
  seed_preuninstall
  run_backup
  [[ "${status}" -eq 0 ]] || {
    echo "script exit ${status}: ${output}"
    return 1
  }
  # 16 seeds and today's dump → the three oldest seeds go.
  kept="$(cd -- "${BACKUP_DIR}" && ls -d glass_atrium-[0-9]*.dump)"
  [[ "$(count_nightly)" -eq "${RETAIN_COUNT}" && "${kept%%$'\n'*}" == "glass_atrium-20260104-000000.dump" ]] || {
    echo "kept: ${kept}; out=${output}"
    return 1
  }
  [[ -f "${BACKUP_DIR}/${PREUNINSTALL_NAME}" && ! -e "${TRASH_DIR}" ]] || {
    echo "the keep-forever dump is gone or a trash folder was made; out=${output}"
    return 1
  }
}

@test "a dump past the window under a name the script does not write is never deleted for good" {
  local trash name left
  # Each differs from the script's own stamp in one way: a note after it, no time, a time too short, a shifted dash.
  local -a named=(
    glass_atrium-20250101-000000-before-upgrade.dump
    glass_atrium-20250102.dump
    glass_atrium-20250103-0000.dump
    glass_atrium-2025010-4000000.dump
  )
  stub_system Linux
  for trash in missing present; do
    FAKE_HOME="${SANDBOX}/${trash}"
    BACKUP_DIR="${FAKE_HOME}/.glass-atrium/backups/postgres" TRASH_DIR="${FAKE_HOME}/.Trash"
    seed_nightly "$((RETAIN_COUNT + 2))"
    for name in "${named[@]}"; do
      printf 'NAMED BY HAND\n' >"${BACKUP_DIR}/${name}"
      touch -t 202501010000 "${BACKUP_DIR}/${name}"
    done
    [[ "${trash}" == "missing" ]] || mkdir -- "${TRASH_DIR}"
    run_backup
    [[ "${status}" -eq 0 ]] || {
      echo "trash ${trash}: exit ${status}: ${output}"
      return 1
    }
    # The script's own: 16 seeds and today's dump → the three oldest seeds go, either way.
    left="$(find "${BACKUP_DIR}" -type f -name 'glass_atrium-202601*.dump' | sort)"
    [[ "$(grep -c . <<<"${left}")" -eq "$((RETAIN_COUNT - 1))" && "${left%%$'\n'*}" == */glass_atrium-20260104-000000.dump ]] || {
      echo "trash ${trash}: seeds left: ${left}; out=${output}"
      return 1
    }
    [[ -n "$(find "${BACKUP_DIR}" -type f -name "glass_atrium-$(date +%Y%m%d)-*.dump" -size +0c)" ]] || {
      echo "trash ${trash}: today's dump is not stored: ${output}"
      return 1
    }
    for name in "${named[@]}"; do
      if [[ "${trash}" == "present" ]]; then
        [[ ! -e "${BACKUP_DIR}/${name}" && -n "$(find "${TRASH_DIR}" -type f -name "${name}.*")" ]] || {
          echo "${name} was not moved to the trash folder: ${output}"
          return 1
        }
        continue
      fi
      [[ -s "${BACKUP_DIR}/${name}" ]] || {
        echo "${name} was deleted for good: ${output}"
        return 1
      }
      [[ "$(grep -cxF "[pg-backup] no trash folder, left in place, not a name this script writes: ${name}" <<<"${output}")" -eq 1 ]] || {
        echo "${name}: not exactly one line says it stays: ${output}"
        return 1
      }
    done
  done
}

@test "where the trash folder is not known to be missing, no old dump is deleted and the run fails" {
  local row name cause
  local -a rows=(
    'a Mac without the folder|mac'
    'a broken link stands in its place|link'
    'no home folder is named|unnamed'
    'the named home folder does not exist|absent'
    'the named home folder is no absolute path|relative'
    'the home folder that holds it cannot be searched|closed'
    'the named home folder belongs to someone else|foreign'
  )
  for row in "${rows[@]}"; do
    name="${row%%|*}" cause="${row##*|}"
    FAKE_HOME="${SANDBOX}/${cause}"
    # The dumps lie outside every home → a wrong home does not move them.
    BACKUP_DIR="${SANDBOX}/${cause}-dumps"
    printf '[paths]\nbackup_dir = "%s"\n' "${BACKUP_DIR}" >"${SANDBOX}/config.toml"
    mkdir -- "${FAKE_HOME}"
    stub_system Linux
    case "${cause}" in
      mac) stub_system Darwin ;;
      link) ln -s "${SANDBOX}/nowhere" "${FAKE_HOME}/.Trash" ;;
      unnamed) FAKE_HOME="" ;;
      absent) FAKE_HOME="${SANDBOX}/nowhere" ;;
      relative) FAKE_HOME="." ;;
      closed)
        [[ "$(id -u)" -ne 0 ]] || skip "root searches every folder and owns the foreign one; the rows before this passed"
        mkdir -- "${FAKE_HOME}/.Trash" && chmod 600 "${FAKE_HOME}"
        ;;
      foreign) FAKE_HOME="/usr" ;;
    esac
    seed_nightly "$((RETAIN_COUNT + 2))"
    run_backup_with "${SANDBOX}/config.toml" "${GA}/scripts/lib/atrium-config.sh"
    [[ "${cause}" != "closed" ]] || chmod 700 "${FAKE_HOME}"
    # 16 seeds and today's dump
    [[ "$(count_nightly)" -eq "$((RETAIN_COUNT + 3))" ]] || {
      echo "${name}: $(count_nightly) dumps left, expected $((RETAIN_COUNT + 3)): ${output}"
      return 1
    }
    [[ "${status}" -eq 1 ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
  done
}

@test "every dump made under a clock set back is kept while it stays so, beside the newest 14 from before" {
  local row name reach times night stamp left
  # name|what the wrong clock reaches|the pg_dump stub's last act on the file it has written
  local -a rows=(
    'wrong all through the run|both|touch -t 202501010000 "$2"'
    'right again when the dump ends|stamp|:'
  )
  stub_system Linux
  for row in "${rows[@]}"; do
    IFS='|' read -r name reach times <<<"${row}"
    FAKE_HOME="${SANDBOX}/${reach}"
    BACKUP_DIR="${FAKE_HOME}/.glass-atrium/backups/postgres"
    seed_nightly "$((RETAIN_COUNT + 2))"
    stub_pg_dump "printf PAYLOAD >&3; ${times}"
    for night in 1 2 3; do
      stamp="2025010${night}-000000"
      printf '#!/usr/bin/env bash\nprintf "%%s\\n" %q\n' "${stamp}" >"${FAKE_BIN}/date"
      chmod +x "${FAKE_BIN}/date"
      run_backup
      [[ "${status}" -eq 0 ]] || {
        echo "${name}, night ${night}: exit ${status}: ${output}"
        return 1
      }
      left="$(find "${BACKUP_DIR}" -name 'glass_atrium-2025*.dump' -size +0c | wc -l | tr -d '[:space:]')"
      [[ "${left}" -eq "${night}" && "$(count_nightly)" -eq "$((RETAIN_COUNT + night))" ]] || {
        echo "${name}, night ${night}: left: $(ls "${BACKUP_DIR}"); out=${output}"
        return 1
      }
    done
  done
}

@test "the dump written last before a run is kept when 14 dumps carry a later stamp" {
  local written_last="glass_atrium-20250101-000000.dump"
  stub_system Linux
  rmdir -- "${TRASH_DIR}"
  seed_nightly "${RETAIN_COUNT}"
  printf 'WRITTEN LAST\n' >"${BACKUP_DIR}/${written_last}"
  run_backup
  [[ "${status}" -eq 0 ]] || {
    echo "script exit ${status}: ${output}"
    return 1
  }
  [[ -s "${BACKUP_DIR}/${written_last}" ]] || {
    echo "left: $(ls "${BACKUP_DIR}"); out=${output}"
    return 1
  }
}

@test "a dump named by hand among the newest takes no place of the 14 the script named" {
  local by_hand="glass_atrium-20260120-000000-before-upgrade.dump" kept
  seed_nightly "$((RETAIN_COUNT + 2))"
  printf 'NAMED BY HAND\n' >"${BACKUP_DIR}/${by_hand}"
  touch -t 202601200000 "${BACKUP_DIR}/${by_hand}"
  run_backup
  [[ "${status}" -eq 0 ]] || {
    echo "script exit ${status}: ${output}"
    return 1
  }
  # 16 seeds and today's dump → the three oldest seeds go.
  kept="$(cd -- "${BACKUP_DIR}" && ls -d glass_atrium-[0-9]*.dump)"
  [[ -s "${BACKUP_DIR}/${by_hand}" && "$(count_nightly)" -eq "$((RETAIN_COUNT + 1))" && "${kept%%$'\n'*}" == "glass_atrium-20260104-000000.dump" ]] || {
    echo "kept: ${kept}; out=${output}"
    return 1
  }
}

@test "a rotation step that fails keeps the dumps it could not move and fails the run after the new dump is stored" {
  local row name cause
  local -a rows=(
    'one dump cannot be moved|mv'
    'no trash folder, and one dump cannot be deleted|rm'
  )
  for row in "${rows[@]}"; do
    name="${row%%|*}" cause="${row##*|}"
    FAKE_HOME="${SANDBOX}/${cause}"
    BACKUP_DIR="${FAKE_HOME}/.glass-atrium/backups/postgres" TRASH_DIR="${FAKE_HOME}/.Trash"
    FAKE_BIN="${FAKE_HOME}/bin"
    mkdir -p -- "${BACKUP_DIR}" "${FAKE_BIN}"
    cp -- "${SANDBOX}/bin/pg_dump" "${FAKE_BIN}/pg_dump"
    case "${cause}" in
      mv) mkdir -- "${TRASH_DIR}" && stub_failing mv 20260101 ;;
      rm) stub_system Linux && stub_failing rm 20260101 ;;
    esac
    seed_nightly "$((RETAIN_COUNT + 2))"
    run_backup
    [[ "${status}" -eq 1 ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    # one of the three past the window stays
    [[ "$(count_nightly)" -eq "$((RETAIN_COUNT + 1))" ]] || {
      echo "${name}: $(count_nightly) dumps left, expected $((RETAIN_COUNT + 1)): ${output}"
      return 1
    }
    [[ -n "$(find "${BACKUP_DIR}" -type f -name "glass_atrium-$(date +%Y%m%d)-*.dump" -size +0c)" ]] || {
      echo "${name}: today's dump is not stored: ${output}"
      return 1
    }
  done
}

# --- a dump counts only once it is complete ----------------------------------

@test "a failed dump leaves the backup dir as it was, so no older dump loses its slot" {
  local row name before after
  local -a rows=(
    'fails half way|printf HALF >&3; exit 1'
    'ends well but empty|exit 0'
  )
  seed_nightly "${RETAIN_COUNT}"
  before="$(ls -A "${BACKUP_DIR}")"
  for row in "${rows[@]}"; do
    name="${row%%|*}"
    stub_pg_dump "${row#*|}"
    run_backup
    [[ "${status}" -ne 0 ]] || {
      echo "${name}: the run reported success: ${output}"
      return 1
    }
    after="$(ls -A "${BACKUP_DIR}")"
    [[ "${after}" == "${before}" ]] || {
      echo "${name}: before: ${before} — after: ${after}; out=${output}"
      return 1
    }
  done
}

@test "a dump whose script is killed half way takes no dump name" {
  local before after
  seed_nightly "${RETAIN_COUNT}"
  before="$(ls "${BACKUP_DIR}"/*.dump)"
  # No cleanup runs after this kill → only the dump names are compared, not the whole dir.
  stub_pg_dump 'printf HALF >&3; kill -KILL "${PPID}"'
  run_backup
  [[ "${status}" -ne 0 ]] || {
    echo "the run reported success: ${output}"
    return 1
  }
  after="$(ls "${BACKUP_DIR}"/*.dump)"
  [[ "${after}" == "${before}" ]] || {
    echo "dumps before: ${before} — after: ${after}; out=${output}"
    return 1
  }
}

# --- the ADR-6 resolver decides where the dump lands ------------------
#
# NO LIVE PATH LITERAL: test/db-backup-path-consistency.bats greps every tracked
# file for the stale backup path, so the fixture below uses sandbox paths only.

@test "a configured backup_dir carries BOTH the nightly dump and its rotation" {
  local relocated="${SANDBOX}/relocated" kept
  # Case 2 of the ADR-6 table: the destination EXISTS, so the configured value is
  # adopted and differs from the default location under this sandbox HOME.
  mkdir -p -- "${relocated}"
  printf '[paths]\nbackup_dir = "%s"\n' "${relocated}" >"${SANDBOX}/config.toml"
  # One dump over the retention window, seeded AT the configured location, so the
  # rotation has to run there too.
  seed_nightly_in "${relocated}" "$((RETAIN_COUNT + 1))"

  run_backup_with "${SANDBOX}/config.toml" "${GA}/scripts/lib/atrium-config.sh"
  [[ "${status}" -eq 0 ]] || {
    echo "script exit ${status}: ${output}" >&2
    return 1
  }
  # the rotation ran at the configured location, leaving exactly the window …
  kept="$(count_nightly_in "${relocated}")"
  [[ "${kept}" -eq "${RETAIN_COUNT}" ]] || {
    echo "nightly retained at the configured dir = ${kept}, expected ${RETAIN_COUNT}" >&2
    return 1
  }
  # … today's dump is one of them (the script wrote where it rotated) …
  [[ -n "$(find "${relocated}" -maxdepth 1 -type f -name "glass_atrium-$(date +%Y%m%d)-*.dump")" ]] || {
    echo "today's dump did not land at the configured dir; out=${output}" >&2
    return 1
  }
  # … and the default location was never written to.
  [[ "$(count_nightly_in "${BACKUP_DIR}")" -eq 0 ]] || {
    echo "dumps leaked to the default location while a relocation was configured" >&2
    return 1
  }
}

@test "an unreachable resolver library still dumps, with exactly one WARN" {
  local warns
  # A config that WOULD relocate, paired with a library that cannot be read: the
  # fallback must ignore the unread config and use the default location rather than
  # abort the unattended job.
  mkdir -p -- "${SANDBOX}/relocated"
  printf '[paths]\nbackup_dir = "%s"\n' "${SANDBOX}/relocated" >"${SANDBOX}/config.toml"

  run_backup_with "${SANDBOX}/config.toml" "${SANDBOX}/no-such-library.sh"
  [[ "${status}" -eq 0 ]] || {
    echo "library-absent run exited ${status}: ${output}" >&2
    return 1
  }
  [[ -n "$(find "${BACKUP_DIR}" -maxdepth 1 -type f -name "glass_atrium-$(date +%Y%m%d)-*.dump" -size +0c)" ]] || {
    echo "no dump at the default location on the fallback path; out=${output}" >&2
    return 1
  }
  # Exactly one WARN: the fallback is announced once, and nothing else warns on a
  # run this small (the rotation branch is the only other WARN emitter).
  warns="$(printf '%s\n' "${output}" | grep -c 'WARN' || true)"
  [[ -z "${warns}" ]] && warns=0
  [[ "${warns}" -eq 1 ]] || {
    echo "expected exactly 1 WARN line, got ${warns}; out=${output}" >&2
    return 1
  }
}

# --- creation mask (CWE-732) --------------------------------------------------
#
# A dump is the entire database in one file. Under the caller's default mask it
# lands 0644 in a 0755 directory, readable by every local account; the script sets
# a 077 mask around the two creating steps so a directory it creates is 0700 and
# the dump inside it 0600.

# mode_of — SHARED, because that `||` chain between the two stat SPELLINGS was never a
# platform branch: on GNU it read a statfs block as a mode and reddened this assertion
# and its two siblings together. See test/lib/stat-mode.bash.
load 'lib/stat-mode'

@test "a backup dir and dump this script CREATES are owner-only (0700 / 0600)" {
  local fresh="${SANDBOX}/fresh-dumps" dump dir_mode dump_mode default_mode
  # ADR-6 case 3: the destination is absent and creatable and the default location
  # holds no dumps, so the script's own mkdir is what creates it — which is the only
  # shape where a creation mask can be observed at all.
  printf '[paths]\nbackup_dir = "%s"\n' "${fresh}" >"${SANDBOX}/config.toml"

  run_backup_with "${SANDBOX}/config.toml" "${GA}/scripts/lib/atrium-config.sh"
  [[ "${status}" -eq 0 ]] || {
    echo "script exit ${status}: ${output}" >&2
    return 1
  }
  dir_mode="$(mode_of "${fresh}")"
  [[ "${dir_mode}" == "700" ]] || {
    echo "created backup dir mode = ${dir_mode}, expected 700" >&2
    return 1
  }
  dump="$(find "${fresh}" -maxdepth 1 -type f -name 'glass_atrium-*.dump' | head -n 1)"
  [[ -n "${dump}" ]] || {
    echo "no dump landed at ${fresh}; out=${output}" >&2
    return 1
  }
  dump_mode="$(mode_of "${dump}")"
  [[ "${dump_mode}" == "600" ]] || {
    echo "dump mode = ${dump_mode}, expected 600" >&2
    return 1
  }
  # HONEST LIMIT, pinned so no reader mistakes the mask for a chmod: umask governs
  # CREATION only. The default location setup() pre-created keeps its own 0755 — the
  # script does not, and must not, silently re-mode a directory an operator made.
  default_mode="$(mode_of "${BACKUP_DIR}")"
  [[ "${default_mode}" == "755" ]] || {
    echo "the pre-existing dir was re-moded to ${default_mode}; the mask must not chmod" >&2
    return 1
  }
}

@test "the creation mask is RESTORED before rotation" {
  local trash_file mode kept
  # Nothing downstream of the 077 scope creates a file on its own — rotation only moves
  # or deletes, and a real `mv` PRESERVES the source mode, so the mask in effect there is invisible
  # and deleting the restore line keeps every suite green. A stub that RE-CREATES the
  # destination by redirection is what makes it observable, and observable is the whole
  # point: the mask is process-global, so a leaked 077 governs every later step this
  # script grows.
  {
    printf '#!/usr/bin/env bash\nset -u\nsource %q\n' "${GA}/scripts/lib/path-guard.sh"
    cat <<'STUB'
src="$1"
cat -- "${src}" >"$2" || exit 1
if ga_guard_path "${src}"; then
  rm -f -- "${src:?}"
else
  exit 1
fi
STUB
  } >"${FAKE_BIN}/mv"
  chmod +x "${FAKE_BIN}/mv"
  # No backup_dir key: the default location under this sandbox HOME, silently.
  printf '[paths]\n' >"${SANDBOX}/config.toml"
  # Exactly one over the window, so rotation runs and moves exactly one dump.
  seed_nightly "${RETAIN_COUNT}"

  run env -u GA_DATA_ROOT -u GA_ROOT -u GA_DB_BACKUP_DIR \
    HOME="${FAKE_HOME}" PATH="${FAKE_BIN}:${PATH}" \
    ATRIUM_CONFIG_TOML="${SANDBOX}/config.toml" \
    ATRIUM_CONFIG_LIB="${GA}/scripts/lib/atrium-config.sh" \
    bash -c 'umask 022; exec bash "$1"' _ "${REAL_SCRIPT}"
  [[ "${status}" -eq 0 ]] || {
    echo "script exit ${status}: ${output}" >&2
    return 1
  }
  trash_file="$(find "${TRASH_DIR}" -maxdepth 1 -type f -name 'glass_atrium-*.dump.*' | head -n 1)"
  [[ -n "${trash_file}" ]] || {
    echo "nothing was rotated, so the post-scope mask was never exercised; out=${output}" >&2
    return 1
  }
  mode="$(mode_of "${trash_file}")"
  [[ "${mode}" == "644" ]] || {
    echo "post-rotation creation mode = ${mode}, expected 644 (the caller's 022 mask)" >&2
    return 1
  }
  kept="$(count_nightly)"
  [[ "${kept}" -eq "${RETAIN_COUNT}" ]] || {
    echo "${kept} nightly dumps left in the backup dir, expected ${RETAIN_COUNT}: the mv stub kept its source" >&2
    return 1
  }
}
