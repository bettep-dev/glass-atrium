#!/usr/bin/env bats
# monitor-log-rotate-size.bats — pins the OS-portable byte-size read in monitor-log-rotate.sh. The
# pre-fix code sized the log with a bare BSD `stat -f "%z"`; on GNU/Linux `-f` means --file-system, so
# '%z' becomes a bad file operand and the `set -Eeuo pipefail` ERR trap kills the run (exit 1). The fix
# uses POSIX `wc -c` (identical on BSD+GNU), mirroring scripts/pg-backup.sh.
#
# The rotation threshold is a large fixed 50 MiB (not env-overridable), so these tests exercise the
# below-threshold branch — which still runs the size read + the `((size <= MAX))` arithmetic under
# strict mode. Reaching exit 0 with the log untouched PROVES the size read yields a valid integer
# (the old Linux code would have died in the ERR trap before ever comparing).

ROTATE_SH="${BATS_TEST_DIRNAME}/../monitor-log-rotate.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../lib/path-guard.sh"
load '../../test/lib/stat-mode'

setup() {
  [[ -f "${ROTATE_SH}" ]] || skip "monitor-log-rotate.sh not found"
  MR_TMP="$(mktemp -d -t monitor-log-rotate.XXXXXX)"
  mkdir -p "${MR_TMP}/.claude/logs" "${MR_TMP}/tmpsink"
  # Hermetic second sink: without the override the run would reach the real /tmp
  # launchd sink the script now covers.
  export GA_TMP_LOG_ROOT="${MR_TMP}/tmpsink"
}

teardown() {
  if ga_guard_path "${MR_TMP:-}"; then rm -rf -- "${MR_TMP:?}"; fi
}

# stub_clock <bin dir> — a date that always prints STAMP, so a test can take an archive's name beforehand.
STAMP="2026-01-31_023000"
stub_clock() {
  mkdir -p "$1"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" %q\n' "${STAMP}" >"$1/date"
  chmod +x "$1/date"
}

# write_oversized <file> — a log past the fixed 50 MiB threshold that ends in a line of its own.
write_oversized() {
  { head -c $((51 * 1024 * 1024)) /dev/zero; printf '\nlast line before\n'; } >"$1"
}

@test "below-threshold log: size read succeeds, no rotation, log untouched (portable wc -c)" {
  local logdir="${MR_TMP}/.claude/logs"
  local content="line1
line2
line3"
  printf '%s\n' "${content}" >"${logdir}/monitor.out.log"
  local before
  before="$(cat "${logdir}/monitor.out.log")"

  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" bash "${ROTATE_SH}"
  # Old Linux `stat -f "%z"` would die in the ERR trap here — exit 0 is the portability proof.
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  # Below 50 MiB → no-op: the live log is unchanged and no .gz archive was produced.
  [ -f "${logdir}/monitor.out.log" ] || { echo "log vanished"; return 1; }
  [ "$(cat "${logdir}/monitor.out.log")" == "${before}" ] || { echo "log mutated below threshold"; return 1; }
  ! ls "${logdir}"/*.gz >/dev/null 2>&1 || { echo "unexpected rotation archive"; return 1; }
  # No "rotated:" line on the no-op path.
  [[ "${output}" != *"rotated:"* ]] || { echo "unexpected rotation on below-threshold log"; return 1; }
}

@test "missing log file: skipped silently, exit 0" {
  # No monitor.out.log / monitor.err.log present — rotate_one returns early per file.
  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" bash "${ROTATE_SH}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }
  [[ "${output}" != *"rotated:"* ]] || return 1
}

@test "oversized /tmp sink: active job logs rotate in place, retired job logs and non-members stay untouched" {
  local sink="${MR_TMP}/tmpsink" data="${MR_TMP}/.glass-atrium/logs" oversize=$((51 * 1024 * 1024))
  # name|expected — the sink members are named, not globbed, so only active jobs' logs rotate.
  local -a rows=(
    "autoagent-daemon-loop.log|rotated"
    "wiki-compile.log|rotated"
    "autoagent-daemon.log|kept"
    "wiki-daemon.log|kept"
    "daemon-daily-restart.log|kept"
    "unrelated.log|kept"
  )
  local row name size
  for row in "${rows[@]}"; do
    # sparse file 1 MiB past the fixed 50 MiB threshold
    python3 -c "import sys; f = open(sys.argv[1], 'wb'); f.seek(int(sys.argv[2]) - 1); f.write(b'x')" \
      "${sink}/${row%%|*}" "${oversize}"
  done
  printf 'small\n' >"${sink}/pg-backup.log"

  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" bash "${ROTATE_SH}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  for row in "${rows[@]}"; do
    name="${row%%|*}"
    if [[ "${row##*|}" == "rotated" ]]; then
      [[ ! -s "${sink}/${name}" ]] && ls "${data}/${name}".*.gz >/dev/null 2>&1 \
        || { echo "${name}: not rotated and truncated in place: ${output}"; return 1; }
    else
      size="$(wc -c <"${sink}/${name}")"
      [[ "${size}" -eq "${oversize}" ]] \
        && ! ls "${data}/${name}".*.gz >/dev/null 2>&1 \
        || { echo "${name}: touched by the rotator: ${output}"; return 1; }
    fi
  done
  [ "$(cat "${sink}/pg-backup.log")" == "small" ] || { echo "below-threshold member mutated"; return 1; }
}

@test "a pre-move /tmp copy of a data-root log is archived under the data root and removed" {
  local sink="${MR_TMP}/tmpsink" data="${MR_TMP}/.glass-atrium/logs"
  printf 'old wiki loop line\n' >"${sink}/wiki-daemon-loop.log"
  printf 'old backfill line\n' >"${sink}/autoagent-status-backfill.log"
  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" bash "${ROTATE_SH}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }
  [ ! -e "${sink}/wiki-daemon-loop.log" ] || return 1
  [ ! -e "${sink}/autoagent-status-backfill.log" ] || return 1
  local archived
  archived="$(ls "${data}"/wiki-daemon-loop.log.legacy-tmp.*.gz)"
  [ "$(gzip -dc "${archived}")" = "old wiki loop line" ] || return 1
  perms="$(stat -c '%a' "${data}" 2>/dev/null || stat -f '%Lp' "${data}")"
  [ "${perms}" = "700" ] || { echo "data log dir mode ${perms}"; return 1; }
}

@test "a symlinked /tmp copy of a data-root log is left alone and its target untouched" {
  local sink="${MR_TMP}/tmpsink"
  printf 'victim\n' >"${MR_TMP}/victim.txt"
  ln -s "${MR_TMP}/victim.txt" "${sink}/wiki-daemon-loop.log"
  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" bash "${ROTATE_SH}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }
  [ -L "${sink}/wiki-daemon-loop.log" ] || return 1
  [ "$(cat "${MR_TMP}/victim.txt")" = "victim" ] || return 1
  ! ls "${MR_TMP}/.glass-atrium/logs"/wiki-daemon-loop.log.legacy-tmp.*.gz >/dev/null 2>&1 || return 1
}

@test "an oversized log in the data-root dir rotates in place into an owner-only archive" {
  local data="${MR_TMP}/.glass-atrium/logs" name
  local -a names=(pg-backup.log autoagents-eval.log)
  mkdir -p "${data}"
  for name in "${names[@]}"; do
    write_oversized "${data}/${name}"
    chmod 644 "${data}/${name}"
  done
  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" bash "${ROTATE_SH}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }
  for name in "${names[@]}"; do
    [ -f "${data}/${name}" ] && [ ! -s "${data}/${name}" ] || { echo "${name}: not truncated in place"; return 1; }
    ls "${data}/${name}".*.gz >/dev/null 2>&1 || { echo "${name}: no archive"; return 1; }
    [ "$(mode_of "${data}/${name}".*.gz)" = "600" ] || { echo "${name}: $(ls -l "${data}")"; return 1; }
  done
}

@test "a log folder that group or others can write to is owner-only once a log in it has rotated" {
  local row mode want home folder
  # mode before|mode after
  local -a rows=("777|700" "775|700" "757|700" "755|755")
  for row in "${rows[@]}"; do
    mode="${row%%|*}" want="${row##*|}" home="${MR_TMP}/${row%%|*}"
    mkdir -p "${home}/.claude/logs" "${home}/.glass-atrium/logs"
    write_oversized "${home}/.claude/logs/monitor.out.log"
    write_oversized "${home}/.glass-atrium/logs/pg-backup.log"
    chmod "${mode}" "${home}/.claude/logs" "${home}/.glass-atrium/logs"
    run env HOME="${home}" GA_DATA_ROOT="${home}/.glass-atrium" bash "${ROTATE_SH}"
    [ "${status}" -eq 0 ] || { echo "${mode}: exit ${status}: ${output}"; return 1; }
    for folder in "${home}/.claude/logs" "${home}/.glass-atrium/logs"; do
      [ "$(mode_of "${folder}")" = "${want}" ] || { echo "${mode}: ${folder} is $(mode_of "${folder}"), expected ${want}"; return 1; }
      ls "${folder}"/*.gz >/dev/null 2>&1 || { echo "${mode}: ${folder} holds no archive: ${output}"; return 1; }
    done
  done
}

@test "a log folder of another account gets no copy, the log stays whole and the run fails after the other logs" {
  local sink="${MR_TMP}/tmpsink" logdir="${MR_TMP}/.claude/logs"
  [ "$(id -u)" -ne 0 ] || skip "root owns the folder that stands for another account's"
  mkdir "${MR_TMP}/.glass-atrium"
  ln -s /usr "${MR_TMP}/.glass-atrium/logs"
  write_oversized "${sink}/pg-backup.log"
  cp "${sink}/pg-backup.log" "${MR_TMP}/written"
  write_oversized "${logdir}/monitor.out.log"
  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" bash "${ROTATE_SH}"
  [ "${status}" -eq 1 ] || { echo "exit ${status}: ${output}"; return 1; }
  cmp "${sink}/pg-backup.log" "${MR_TMP}/written" || { echo "the log lost lines: ${output}"; return 1; }
  ls "${logdir}"/monitor.out.log.*.gz >/dev/null 2>&1 || { echo "the other log was not rotated: ${output}"; return 1; }
  # A folder this user cannot write to fails either way → the line tells the refusal from a failed write.
  grep -qxF "monitor-log-rotate: ${MR_TMP}/.glass-atrium/logs belongs to another account, no log is copied there" <<<"${output}" \
    || { echo "not refused for its owner: ${output}"; return 1; }
}

@test "a link planted in the shared folder under an archive's name is never written through" {
  local sink="${MR_TMP}/tmpsink" data="${MR_TMP}/.glass-atrium/logs" bin="${MR_TMP}/bin"
  stub_clock "${bin}"
  write_oversized "${sink}/pg-backup.log"
  cp "${sink}/pg-backup.log" "${MR_TMP}/written"
  printf 'victim\n' >"${MR_TMP}/victim.txt"
  ln -s "${MR_TMP}/victim.txt" "${sink}/pg-backup.log.${STAMP}"
  ln -s "${MR_TMP}/victim.txt" "${sink}/pg-backup.log.legacy-tmp.${STAMP}"

  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" PATH="${bin}:${PATH}" bash "${ROTATE_SH}"
  [ "$(cat "${MR_TMP}/victim.txt")" = "victim" ] || { echo "the link's target was overwritten: ${output}"; return 1; }
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }
  [ ! -s "${sink}/pg-backup.log" ] || { echo "not truncated in place"; return 1; }
  gzip -dc "${data}"/pg-backup.log.*.gz | cmp - "${MR_TMP}/written" || { echo "the archive is not the log"; return 1; }
}

@test "a symlinked /tmp launchd sink member is never truncated through" {
  local sink="${MR_TMP}/tmpsink"
  head -c $((51 * 1024 * 1024)) /dev/zero >"${MR_TMP}/victim.bin"
  ln -s "${MR_TMP}/victim.bin" "${sink}/pg-backup.log"
  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" bash "${ROTATE_SH}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }
  [ "$(wc -c <"${MR_TMP}/victim.bin" | tr -d ' ')" -eq $((51 * 1024 * 1024)) ] || { echo "symlink target truncated"; return 1; }
}

# --- nothing the writer or another tool put there is lost --------------------

@test "an archive followed by the live log is the log as written when a line lands right after the copy or the compression" {
  local step home log real
  for step in cp gzip; do
    home="${MR_TMP}/${step}" log="${MR_TMP}/${step}/.claude/logs/monitor.out.log"
    mkdir -p "${home}/.claude/logs" "${home}/bin"
    write_oversized "${log}"
    { cat "${log}"; printf 'line during %s\n' "${step}"; } >"${home}/written"
    # The writer: one line added the moment the step's own work is done.
    real="$(command -v "${step}")"
    printf '#!/usr/bin/env bash\n%q "$@" || exit\nprintf "line during %s\\n" >>%q\n' "${real}" "${step}" "${log}" >"${home}/bin/${step}"
    chmod +x "${home}/bin/${step}"

    run env HOME="${home}" GA_DATA_ROOT="${home}/.glass-atrium" PATH="${home}/bin:${PATH}" bash "${ROTATE_SH}"
    [ "${status}" -eq 0 ] || { echo "${step}: exit ${status}: ${output}"; return 1; }
    { gzip -dc "${log}".*.gz; cat "${log}"; } | cmp - "${home}/written" \
      || { echo "${step}: a line is lost, doubled or out of order; live log: $(cat "${log}")"; return 1; }
  done
}

@test "a log that cannot be rotated keeps its lines and fails the run, and the logs after it still rotate" {
  local row name step times log home i
  # name|step that fails for monitor.out.log, the first log of a run|how many files then hold its lines
  local -a rows=(
    "a link holds the snapshot's name|link|1"
    "the copy stops half way|cp|1"
    "the compression fails|gzip|1"
    "the log can be read but not cut|cut|2"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name step times <<<"${row}"
    home="${MR_TMP}/${step}" log="${MR_TMP}/${step}/.claude/logs/monitor.out.log"
    mkdir -p "${home}/.claude/logs" "${home}/.glass-atrium/logs"
    stub_clock "${home}/bin"
    write_oversized "${log}"
    for ((i = 0; i < times; i++)); do cat "${log}"; done >"${home}/written"
    write_oversized "${home}/.glass-atrium/logs/autoagents-eval.log"
    printf 'victim\n' >"${home}/victim.txt"
    if [[ "${step}" == "link" ]]; then
      ln -s "${home}/victim.txt" "${log}.${STAMP}"
    elif [[ "${step}" == "cut" ]]; then
      [ "$(id -u)" -ne 0 ] || skip "root writes a read-only log; the rows before this passed"
      chmod 400 "${log}"
    else
      # The last argument is the file the step writes (cp) or replaces (gzip).
      printf '#!/usr/bin/env bash\n[[ "$*" == *monitor.out.log* ]] || exec %q "$@"\n[[ %q == gzip ]] || printf half >"${!#}"\nexit 1\n' \
        "$(command -v "${step}")" "${step}" >"${home}/bin/${step}"
      chmod +x "${home}/bin/${step}"
    fi

    run env HOME="${home}" GA_DATA_ROOT="${home}/.glass-atrium" PATH="${home}/bin:${PATH}" bash "${ROTATE_SH}"
    [ "${status}" -eq 1 ] || { echo "${name}: exit ${status}: ${output}"; return 1; }
    [ "$(cat "${home}/victim.txt")" = "victim" ] || { echo "${name}: written through the link"; return 1; }
    # snapshot first, live log last; the planted link is no regular file
    find "${home}/.claude/logs" -type f -name 'monitor.out.log*' | sort -r | tr '\n' '\0' | xargs -0 cat \
      | cmp - "${home}/written" || { echo "${name}: a line is lost or doubled: $(ls -l "${home}/.claude/logs")"; return 1; }
    ls "${home}/.glass-atrium/logs"/autoagents-eval.log.*.gz >/dev/null 2>&1 \
      || { echo "${name}: the last log was not rotated: ${output}"; return 1; }
  done
}

@test "a pre-move /tmp copy that cannot be archived or removed fails the run, and the next one is still archived" {
  local tool home sink data
  for tool in gzip rm; do
    home="${MR_TMP}/${tool}" sink="${MR_TMP}/${tool}/sink" data="${MR_TMP}/${tool}/.glass-atrium/logs"
    mkdir -p "${home}/bin" "${sink}"
    printf '#!/usr/bin/env bash\n[[ "$*" == *wiki-daemon-loop.log* ]] && exit 1\nexec %q "$@"\n' "$(command -v "${tool}")" >"${home}/bin/${tool}"
    chmod +x "${home}/bin/${tool}"
    printf 'old wiki loop line\n' >"${sink}/wiki-daemon-loop.log"
    printf 'old backfill line\n' >"${sink}/autoagent-status-backfill.log"
    run env HOME="${home}" GA_TMP_LOG_ROOT="${sink}" GA_DATA_ROOT="${home}/.glass-atrium" PATH="${home}/bin:${PATH}" bash "${ROTATE_SH}"
    [ "${status}" -eq 1 ] || { echo "${tool}: exit ${status}: ${output}"; return 1; }
    [ "$(cat "${sink}/wiki-daemon-loop.log")" = "old wiki loop line" ] || { echo "${tool}: the copy is gone: ${output}"; return 1; }
    [ "$(gzip -dc "${data}"/autoagent-status-backfill.log.legacy-tmp.*.gz)" = "old backfill line" ] \
      || { echo "${tool}: the next copy was not archived: ${output}"; return 1; }
  done
}

@test "the prune removes old archives of this script and keeps every other .gz" {
  local logdir="${MR_TMP}/.claude/logs" data="${MR_TMP}/.glass-atrium/logs"
  # Both archive kinds come from a real run, so their names are the script's own.
  head -c $((51 * 1024 * 1024)) /dev/zero >"${logdir}/monitor.out.log"
  printf 'old wiki loop line\n' >"${MR_TMP}/tmpsink/wiki-daemon-loop.log"
  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" bash "${ROTATE_SH}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }
  ls "${logdir}"/monitor.out.log.*.gz "${data}"/wiki-daemon-loop.log.legacy-tmp.*.gz || return 1

  local -a foreign=("${logdir}/export.gz" "${logdir}/monitor.out.log.saved.gz" "${data}/pg-backup.log.saved.gz")
  touch "${foreign[@]}"
  touch -t 202001010000 "${logdir}"/*.gz "${data}"/*.gz
  run env HOME="${MR_TMP}" GA_DATA_ROOT="${MR_TMP}/.glass-atrium" bash "${ROTATE_SH}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }
  [ "$(ls "${logdir}"/*.gz "${data}"/*.gz)" == "$(printf '%s\n' "${foreign[@]}")" ] \
    || { echo "left: $(ls "${logdir}"/*.gz "${data}"/*.gz)"; return 1; }
}
