#!/usr/bin/env bats
# doctor-apply-abort-rows.bats — pins run_doctor §14 (autoagent apply-abort surface).
#
# WHY THIS SECTION EXISTS: daemon-apply.sh loud-fails exit 16 when the green-suite gate cannot
# certify the harness, and its stderr reaches only a rotated /tmp launchd log. The abort row in the daily
# applied-log JSONL is the only durable trace, and until §14 nothing ever read it — doctor reported
# a healthy install while the daemon had applied nothing for days.
#
# GRAMMAR: §14 classifies on row tokens owned by another file. `"status":"abort"` is the sole
# abort-class literal — written by the pre-gate preflight abort AND by the post-gate backlog
# anomaly tripwire, which is why the axis is the literal rather than the gate stage; every other
# literal is a non-abort literal the classifier treats alike. The abort fixture is therefore
# PRODUCER-AUTHORED (the real daemon-apply.sh is driven into its root-absence abort against the
# fixture reports dir), so a producer-side rename fails these tests instead of degrading the check.
# Superseding rows need the heavier producer harness (PATH mirror, psql shim, report fixture), so
# they are hand-written AND the producer's whole literal set is pinned by the two producer rows below (row literals, status-literal set).
#
# ACs pinned here:
#   - an in-window abort row with no later non-abort row FAILs and names the clause.
#   - a later landed-patch row supersedes the abort → ok.
#   - no rows at all → ok, never an error.
#   - an abort row older than the window is history → ok.
#   - the producer literals §14 classifies on are the ones daemon-apply.sh writes.
#   - a later NON-landing non-abort row (skip/reject/needs_regen/dryrun/error) also supersedes —
#        a recovered daemon with nothing eligible to apply never lands a patch, so keying only on
#        `applied` would hold the verdict red for the rest of the window.
#   - the producer's full status-literal set is the one the abort/non-abort split assumes, so a
#        NEW unclassified literal fails loudly instead of being read as recovery.
#   reason → remedy  each abort reason with a dedicated clause (backlog anomaly · apply-record table
#        unconfirmed · apply record not written) is classified as an abort (not as recovery) and its
#        FAIL line names ITS remedy, never the generic "not reached the apply loop" one.
#
# Run via: bats test/doctor-apply-abort-rows.bats
# Requires: bats, bash 3.2+, python3
#
# Hermetic: GA_TARGET_HOME + GA_DATA_ROOT point at throwaway temp dirs and DOCTOR_AUTH_REPORTS_DIR
# points the daemon-reports seam at the fixture dir (the SAME seam var the headless-auth advisory
# already honours — one dir, never two). A nonexistent manifest-gen skips §8 hashing and an echo-OK
# claude stub neutralises the auth advisory's live probe. No ~/.claude or ~/.glass-atrium state is
# read or written.
#
# BATS GATING NOTE: @test bodies run UNDER errexit, so a failing mid-body command aborts the test.
#   ONE shape is platform-split: a bare `[[ ]]` / `(( ))` does not abort on macOS bash 3.2 but DOES
#   on CI bash 5.3 (measured: bash 3.2.57 vs 5.3.9, bats 1.13.0 on BOTH legs — bash is the variable,
#   not bats), while `[ ]`, `let` and a failing `grep -q` abort on both.
#   Every assertion `return 1`s on mismatch, so EACH one independently fails the test on either leg.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
REAL_GA="${GA}/glass-atrium"
APPLY_SH="${GA}/autoagent/daemon-apply.sh"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  load 'lib/bats-db-seal'
  load 'lib/remote-run-stub'
  ga_bats_db_seal
  [[ -f "${REAL_GA}" ]] || skip "glass-atrium not found: ${REAL_GA}"
  [[ -f "${APPLY_SH}" ]] || skip "daemon-apply.sh not found: ${APPLY_SH}"
  TARGET="$(mktemp -d -t ga-doctor-abort-target.XXXXXX)"
  DATA_ROOT="$(mktemp -d -t ga-doctor-abort-data.XXXXXX)"
  WORK="$(ga_mktemp_dir_resolved -t ga-doctor-abort-work.XXXXXX)"
  REPORTS="${DATA_ROOT}/data/daemon-reports"
  mkdir -p "${TARGET}/bin" "${REPORTS}" "${WORK}/agents" "${WORK}/home" "${WORK}/ga-root"
  make_remote_stub_root "${WORK}/ga-root" "${GA}"
  cat >"${TARGET}/bin/claude" <<'SH'
#!/bin/bash
echo OK
exit 0
SH
  chmod +x "${TARGET}/bin/claude"
  export GA_GENERATE_MANIFEST="${TARGET}/no-such-manifest-gen" # nonexistent → §8 SHA hashing skipped
  export GA_AUTH_CLAUDE_BIN="${TARGET}/bin/claude"            # echo-OK stub → no live claude -p probe
  TODAY="$(date -u +%Y-%m-%d)"
}

teardown() {
  if ga_guard_path "${TARGET:-}"; then rm -rf -- "${TARGET:?}"; fi
  if ga_guard_path "${DATA_ROOT:-}"; then rm -rf -- "${DATA_ROOT:?}"; fi
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Drive the REAL doctor with the target, runtime-data and daemon-reports seams at the sandbox.
# run_doctor returns 1 on any FAIL, but a sandboxed tree fails other sections too, so the assertions
# are on the §14 verdict LINE (its `FAIL :` prefix is exactly what feeds the aggregate), not $status.
run_doctor_seam() {
  GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${DATA_ROOT}" \
    ATRIUM_MONITOR_PORT="${GA_DOCTOR_DEAD_PORT}" \
    DOCTOR_AUTH_REPORTS_DIR="${REPORTS}" run "${WORK}/ga-root/glass-atrium" doctor
}

# Drive the REAL daemon into its root-absence preflight abort so the abort row under test is
# producer-authored. TODAY becomes the date the daemon's own clock named the log by, so a run
# crossing UTC midnight still finds the file.
emit_abort_row() {
  local sandbox="${WORK}/real"
  mkdir -p -- "${sandbox}/autoagent/lib" "${sandbox}/scripts/lib"
  cp -p -- "${APPLY_SH}" "${sandbox}/autoagent/daemon-apply.sh"
  cp -p -- "${GA}/autoagent/lib/git-txn.sh" "${sandbox}/autoagent/lib/git-txn.sh"
  cp -p -- "${GA}/autoagent/daemon_cycle.py" "${sandbox}/autoagent/daemon_cycle.py"
  cp -Rp -- "${GA}/autoagent/daemon_cycle_parts" "${sandbox}/autoagent/daemon_cycle_parts"
  cp -p -- "${GA}/scripts/lib/apply-lock.sh" "${sandbox}/scripts/lib/apply-lock.sh"
  cp -p -- "${GA}/scripts/lib/path-guard.sh" "${sandbox}/scripts/lib/path-guard.sh"
  cp -p -- "${GA}/scripts/lib/ga-python.sh" "${sandbox}/scripts/lib/ga-python.sh"
  printf '%s\n' '{"patches": []}' >"${WORK}/report.json"
  # No test roots under the sandbox → the first preflight abort site fires (exit 16 + one row).
  env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${WORK}/home" GA_DATA_ROOT="${WORK}/home/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    bash "${sandbox}/autoagent/daemon-apply.sh" \
    --report "${WORK}/report.json" --agents-dir "${WORK}/agents" >/dev/null 2>&1 || true
  local -a logs=("${REPORTS}"/autoagent-applied-*.jsonl)
  [[ "${#logs[@]}" -eq 1 && -s "${logs[0]}" ]] || return 1
  TODAY="${logs[0]##*/autoagent-applied-}"
  TODAY="${TODAY%.jsonl}"
}

# Append one non-abort row ($2 = its status literal) under the date $1. Hand-written: reaching the
# producer sites needs the heavier producer harness. The literals used here are pinned against the
# producer source by the two producer rows below (row literals, status-literal set).
append_non_abort_row() {
  local date_key="$1" status="$2"
  printf '%s\n' \
    '{"ts":"'"${date_key}"'T12:00:00.000Z","status":"'"${status}"'","pattern_label":"probe","target_file":"agents/probe.md"}' \
    >>"${REPORTS}/autoagent-applied-${date_key}.jsonl"
}

# Rename TODAY's applied log to a date $1 days before TODAY, so the whole file falls outside the window.
age_applied_log() {
  local days="$1" old
  old="$(date -u -j -f %Y-%m-%d -v-"${days}"d "${TODAY}" +%Y-%m-%d 2>/dev/null || date -u -d "${TODAY} ${days} days ago" +%Y-%m-%d)"
  mv -f "${REPORTS}/autoagent-applied-${TODAY}.jsonl" "${REPORTS}/autoagent-applied-${old}.jsonl"
  printf '%s\n' "${old}"
}

assert_output_has() {
  [[ "${output}" == *"${1}"* ]] || {
    echo "doctor output missing '${1}' — output:" >&2
    echo "${output}" >&2
    return 1
  }
}

assert_output_lacks() {
  [[ "${output}" != *"${1}"* ]] || {
    echo "doctor output unexpectedly contains '${1}' — output:" >&2
    echo "${output}" >&2
    return 1
  }
}

# ── an unsuperseded in-window abort FAILs and names the clause ───────────────────────────

@test "an in-window abort row with no later non-abort row FAILs and names the clause" {
  emit_abort_row || {
    echo "producer wrote no abort row" >&2
    return 1
  }
  run_doctor_seam
  assert_output_has "FAIL : autoagent apply aborted in the last" || return 1
  # the clause the producer wrote must reach the operator, not just a count
  assert_output_has "test root absent" || return 1
  assert_output_has "abort row:" || return 1
}

# ── a later landed-patch row supersedes the abort ────────────────────────────────────────

@test "a later landed-patch (applied) row supersedes the abort → ok" {
  emit_abort_row || {
    echo "producer wrote no abort row" >&2
    return 1
  }
  append_non_abort_row "${TODAY}" "applied"
  run_doctor_seam
  assert_output_has 'abort superseded by a later non-abort row not marked "gate":"skipped"' || return 1
  assert_output_lacks "FAIL : autoagent apply aborted"
}

# ── no rows at all is a pass, never an error ─────────────────────────────────────────────

@test "an empty daemon-reports dir passes rather than erroring" {
  [[ -z "$(ls -A "${REPORTS}")" ]] || return 1
  run_doctor_seam
  assert_output_has "no autoagent apply aborts in the last" || return 1
  assert_output_lacks "FAIL : autoagent apply aborted"
}

# ── an aged-out abort is history ─────────────────────────────────────────────────────────

@test "an abort row older than the window is history, not a live condition" {
  emit_abort_row || {
    echo "producer wrote no abort row" >&2
    return 1
  }
  age_applied_log 30 >/dev/null
  run_doctor_seam
  assert_output_has "no autoagent apply aborts in the last" || return 1
  assert_output_lacks "FAIL : autoagent apply aborted"
}

# ── producer-grammar pin ─────────────────────────────────────────────────────────────────

@test "the row literals §14 classifies on are the ones daemon-apply.sh writes" {
  emit_abort_row || {
    echo "producer wrote no abort row" >&2
    return 1
  }
  local missing=""
  grep -q '"status":"abort"' "${REPORTS}/autoagent-applied-${TODAY}.jsonl" || missing="${missing} abort-token"
  # the clean-apply literal is hand-written in the fixture, so pin it against the PRODUCER source
  grep -q '"status":"applied"' "${APPLY_SH}" || missing="${missing} applied-token"
  [[ -z "${missing}" ]] || {
    echo "producer grammar changed — §14 classifier literals absent:${missing}" >&2
    return 1
  }
}

# ── a non-landing non-abort row supersedes too ──────────────────────────────────────────

@test "any non-abort row supersedes the abort, not only a landed patch" {
  local status failed=""
  for status in skip reject needs_regen dryrun error; do
    if ga_guard_path "${REPORTS}"; then
      rm -rf -- "${REPORTS:?}"
    else
      return 1
    fi
    mkdir -p -- "${REPORTS}"
    emit_abort_row || {
      echo "producer wrote no abort row (${status})" >&2
      return 1
    }
    append_non_abort_row "${TODAY}" "${status}"
    run_doctor_seam
    [[ "${output}" == *'abort superseded by a later non-abort row not marked "gate":"skipped"'* ]] || failed="${failed} ${status}(no-ok)"
    [[ "${output}" != *"FAIL : autoagent apply aborted"* ]] || failed="${failed} ${status}(fail-line)"
  done
  [[ -z "${failed}" ]] || {
    echo "non-abort literals that did not clear the abort:${failed}" >&2
    echo "last doctor output: ${output}" >&2
    return 1
  }
}

# ── producer literal-SET pin (guards the abort/non-abort split) ──────────────────────────

@test "the producer's status-literal set is the one the abort/non-abort split assumes" {
  local observed expected
  # grep -o yields one `"status":"<lit>"` per emit site; strip to the bare literal and dedupe.
  observed="$(grep -o '"status":"[a-z_]*"' "${APPLY_SH}" | sed 's/^"status":"//;s/"$//' | sort -u | tr '\n' ' ')"
  expected="abort applied dryrun error needs_regen reject skip "
  [[ "${observed}" == "${expected}" ]] || {
    echo "producer status-literal set changed — §14 treats 'abort' as the ONLY abort-class literal" >&2
    echo "(both the pre-gate preflight abort and the post-gate backlog anomaly write it) and every" >&2
    echo "other literal as non-abort. Classify the new literal before widening." >&2
    echo "observed: ${observed}" >&2
    echo "expected: ${expected}" >&2
    return 1
  }
}

# ── reason → remedy: each dedicated abort reason is remedied as itself ──────────────────────────
#
# Reaching these producers needs a psql-stubbed backlog the doctor sandbox has no mirror for, so the
# rows are hand-written here for the same reason the superseding rows above are — and every literal
# they carry is pinned against the producer source so a rename fails this test rather than degrading
# it. The producer-authored halves live in autoagent/test/daemon-apply-backlog-anomaly-row.bats and
# autoagent/test/daemon-apply-landed-record.bats.

ANOMALY_ABORT_BODY='"status":"abort","reason":"backlog_anomaly","exit_code":7,"eligible_pending":137,"threshold":100,"patch_source":"backlog"'

# Append one abort row under today's date; $1 = the row's fields after `ts`.
append_abort_row() {
  printf '{"ts":"%sT12:00:00.000Z",%s}\n' "${TODAY}" "$1" >>"${REPORTS}/autoagent-applied-${TODAY}.jsonl"
}

@test "an abort row's reason picks its own remedy, never the generic not-reached-the-loop one" {
  local missing="" row name body remedy verdict
  grep -qF '"status":"abort","reason":"backlog_anomaly"' "${APPLY_SH}" || missing="${missing} anomaly-reason"
  grep -qF '"status":"abort","reason":"%s","exit_code":%d,"patch_source":"%s"' "${APPLY_SH}" || missing="${missing} source-read-row-shape"
  grep -qF 'source_read_abort_row apply_record_table_unconfirmed 25' "${APPLY_SH}" || missing="${missing} table-unconfirmed-reason"
  grep -qF 'source_read_abort_row apply_record_failed 26' "${APPLY_SH}" || missing="${missing} record-failed-reason"
  # the exit-26 remedy sends the operator to this stderr line, so it has to stay the producer's
  grep -qF 'apply record NOT written cause=' "${APPLY_SH}" || missing="${missing} record-failed-cause-line"
  grep -qF '"reason":"preflight_fatal"' "${APPLY_SH}" || missing="${missing} preflight-reason"
  [[ -z "${missing}" ]] || {
    echo "producer grammar changed — the reason literals §14 branches on are absent:${missing}" >&2
    return 1
  }
  # name | row fields after ts | the remedy that reason alone owns
  local -a rows=(
    "backlog anomaly (exit 7)|${ANOMALY_ABORT_BODY}|core.autoagent_proposals"
    'apply-record table unconfirmed (exit 25)|"status":"abort","reason":"apply_record_table_unconfirmed","exit_code":25,"patch_source":"backlog"|glass-atrium db-setup'
    'apply record not written (exit 26)|"status":"abort","reason":"apply_record_failed","exit_code":26,"patch_source":"single"|apply record NOT written cause='
  )
  # Appending is enough: the scan reports the LAST abort row, so each iteration's row is the verdict.
  # The remedy is read off the §14 FAIL line alone — other doctor sections print some of the same commands.
  for row in "${rows[@]}"; do
    IFS='|' read -r name body remedy <<<"${row}"
    append_abort_row "${body}"
    run_doctor_seam
    assert_output_has "abort row: {\"ts\":\"${TODAY}T12:00:00.000Z\",${body}}" || {
      echo "row: ${name}"
      return 1
    }
    verdict="$(printf '%s\n' "${output}" | grep -F 'FAIL : autoagent apply aborted in the last')" || {
      echo "row: ${name} — no §14 FAIL line in: ${output}"
      return 1
    }
    [[ "${verdict}" == *"${remedy}"* && "${verdict}" != *"has not reached its apply loop"* ]] || {
      echo "row: ${name} — want '${remedy}', not the generic clause, in: ${verdict}"
      return 1
    }
  done
}

@test "a later non-abort row supersedes a backlog-anomaly abort, not only a preflight abort" {
  append_abort_row "${ANOMALY_ABORT_BODY}"
  append_non_abort_row "${TODAY}" "applied"
  run_doctor_seam
  assert_output_has 'abort superseded by a later non-abort row not marked "gate":"skipped"' || return 1
  assert_output_lacks "FAIL : autoagent apply aborted"
}
