#!/usr/bin/env bats
# doctor-apply-abort-supersession.bats — pins run_doctor §14's SUPERSESSION POLARITY against the
# zero-eligible heartbeat row daemon-apply.sh writes.
#
# WHY A SECOND §14 SUITE. doctor-apply-abort-rows.bats pins the classifier's row vocabulary (which
# literal is abort-class, which set is not). This one pins the three-way VERDICT the operator reads,
# across the file boundary the heartbeat row introduced: an abort in one daily log, the superseding
# row in a LATER one. The two failure shapes it guards are opposite and both silent —
#   * a recovered-but-idle daemon held red forever (nothing ever superseded its abort), and
#   * an idle install told its abort was superseded when it never aborted at all.
#
# FIXTURE PROVENANCE. The abort row is PRODUCER-AUTHORED: the real daemon-apply.sh is driven into its
# root-absence preflight abort, so a producer-side rename fails these tests instead of degrading the
# check. The heartbeat is the post-gate zero-eligible row daemon-apply.sh writes INSTEAD of entering
# the apply loop, and producing it needs the heavier producer harness (PATH mirror, psql shim, report
# fixture — that is autoagent/test/daemon-apply-zero-eligible-row.bats' job), so it is hand-written
# here AND its field sequence is pinned against the producer source by the field-sequence row.
#
#   - an in-window abort + a LATER file whose only content is the heartbeat row → superseded, ok
#   - non-abort rows with NO abort anywhere in the window → the no-aborts ok line, never a
#        supersession claim
#   - the heartbeat fixture's field sequence is the one daemon-apply.sh writes
#
# Hermetic: GA_TARGET_HOME + GA_DATA_ROOT point at throwaway temp dirs and DOCTOR_AUTH_REPORTS_DIR
# points the daemon-reports seam at the fixture dir. A nonexistent manifest-gen skips §8 hashing and
# an echo-OK claude stub — written into a plain mkdir'd dir, never a symlink mirror — neutralises the
# auth advisory's live probe. No ~/.claude or ~/.glass-atrium state is read or written.
#
# BATS GATING NOTE: @test bodies run UNDER errexit, so a failing mid-body command aborts the test.
#   ONE shape is platform-split: a bare `[[ ]]` / `(( ))` does not abort on macOS bash 3.2 but DOES
#   on CI bash 5.3 (measured: bash 3.2.57 vs 5.3.9, bats 1.13.0 on BOTH legs — bash is the variable,
#   not bats), while `[ ]`, `let` and a failing `grep -q` abort on both.
#   Every assertion `return 1`s on mismatch, so EACH one independently fails the test on either leg.
#
# Run via: bats test/doctor-apply-abort-supersession.bats
# Requires: bats >= 1.5.0, bash 3.2+, python3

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
  TARGET="$(mktemp -d -t ga-doctor-supersede-target.XXXXXX)"
  DATA_ROOT="$(mktemp -d -t ga-doctor-supersede-data.XXXXXX)"
  WORK="$(ga_mktemp_dir_resolved -t ga-doctor-supersede-work.XXXXXX)"
  REPORTS="${DATA_ROOT}/data/daemon-reports"
  mkdir -p "${TARGET}/bin" "${REPORTS}" "${WORK}/agents" "${WORK}/home" "${WORK}/ga-root"
  make_remote_stub_root "${WORK}/ga-root" "${GA}"
  # A fresh file in a plain dir: a `cat >` onto an inherited symlink would follow it and truncate the
  # REAL claude binary at the far end.
  if ga_guard_path "${TARGET}"; then rm -f -- "${TARGET:?}/bin/claude"; fi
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
run_doctor_seam() {
  GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${DATA_ROOT}" \
    ATRIUM_MONITOR_PORT="${GA_DOCTOR_DEAD_PORT}" \
    DOCTOR_AUTH_REPORTS_DIR="${REPORTS}" run "${WORK}/ga-root/glass-atrium" doctor
}

# Empty the daemon-reports dir between loop passes, so each emit_abort_row starts from no rows.
reset_reports() {
  if ga_guard_path "${REPORTS}"; then
    rm -rf -- "${REPORTS:?}"
  else
    return 1
  fi
  mkdir -p -- "${REPORTS}"
}

# Drive the REAL daemon into its root-absence preflight abort, so the abort row under test carries
# the producer's own grammar (precedent: test/doctor-apply-abort-rows.bats emit_abort_row). TODAY
# becomes the date the daemon's own clock named the log by, so a run crossing UTC midnight finds it.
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

# Append the zero-eligible heartbeat row under the date $1, in daemon-apply.sh zero_eligible_row's
# field sequence ($2 = the drained source, default report). The field-sequence row pins the sequence against the source.
# $3 = the gate outcome; EMPTY (the default) writes the LEGACY field-less shape every row already in
# the window carries, which is the polarity the field-less row exists to keep passing.
append_zero_eligible_row() {
  local date_key="$1" source="${2:-report}" gate="${3:-}" gate_field=""
  [[ -z "${gate}" ]] || gate_field="\"gate\":\"${gate}\","
  printf '{"ts":"%sT04:35:00.000Z","status":"skip","reason":"zero_eligible","patch_source":"%s",%s"cycle_date":"%s"}\n' \
    "${date_key}" "${source}" "${gate_field}" "${date_key}" \
    >>"${REPORTS}/autoagent-applied-${date_key}.jsonl"
}

# Rename TODAY's applied log to a date $1 days before TODAY, so a LATER file can hold the superseding row.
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

# ── the heartbeat row supersedes an abort recorded in an EARLIER file ────────────────────

@test "a later file holding only the zero-eligible row supersedes an in-window abort" {
  emit_abort_row || {
    echo "producer wrote no abort row" >&2
    return 1
  }
  # The abort moves to yesterday's log (still in-window) so the heartbeat lands in a strictly LATER
  # file — the cross-file ordering the scan has to read.
  local aborted_on
  aborted_on="$(age_applied_log 1)"
  append_zero_eligible_row "${TODAY}" backlog
  [[ -s "${REPORTS}/autoagent-applied-${aborted_on}.jsonl" ]] || return 1
  run_doctor_seam
  assert_output_has 'abort superseded by a later non-abort row not marked "gate":"skipped"' || return 1
  assert_output_lacks "FAIL : autoagent apply aborted"
}

# ── non-abort rows alone are not a supersession ─────────────────────────────────────────

@test "non-abort rows with no abort in the window report no aborts, not a supersession" {
  # The steady state of every healthy install now that the producer writes it: a heartbeat row every cycle and no
  # abort anywhere. Claiming a supersession here reports a recovery from a condition that never
  # happened — a daily false line on an install that has never aborted.
  append_zero_eligible_row "${TODAY}" backlog
  append_zero_eligible_row "${TODAY}" report
  run_doctor_seam
  assert_output_has "ok   : no autoagent apply aborts in the last" || return 1
  assert_output_lacks 'abort superseded by a later non-abort row not marked "gate":"skipped"' || return 1
  assert_output_lacks "FAIL : autoagent apply aborted"
}

# ── the hand-written heartbeat fixture matches the producer ──────────────────────────────

@test "the heartbeat row's field sequence is the one daemon-apply.sh writes" {
  grep -qF '"status":"skip","reason":"zero_eligible","patch_source":' "${APPLY_SH}" || {
    echo "producer heartbeat row shape changed — this suite's fixture no longer matches it" >&2
    grep -n 'zero_eligible' "${APPLY_SH}" >&2
    return 1
  }
  # The gate field sits AFTER patch_source, which is what keeps the status-literal pin intact. The
  # producer side is pinned per polarity: `skipped` in autoagent/test/daemon-apply-zero-eligible-row.bats,
  # `cleared` in autoagent/test/daemon-apply-preflight.bats (the reopened batch copy). This row only
  # pins that append_zero_eligible_row spells the field where the producer does.
  grep -qF '"patch_source":%s,"gate":"%s"' "${APPLY_SH}" || {
    echo "producer gate-field position changed — the gate-field fixtures of this suite no longer match it" >&2
    grep -n 'zero_eligible' "${APPLY_SH}" >&2
    return 1
  }
}

# ── a skipped-gate heartbeat is NOT a recovery ──────────────────────────────────────────

@test "an abort followed only by a skipped-gate heartbeat stays a live condition" {
  emit_abort_row || {
    echo "producer wrote no abort row" >&2
    return 1
  }
  append_zero_eligible_row "${TODAY}" backlog skipped
  run_doctor_seam
  assert_output_has "FAIL : autoagent apply aborted in the last" || return 1
  assert_output_has "abort row:" || return 1
  assert_output_lacks 'abort superseded by a later non-abort row not marked "gate":"skipped"' || return 1
  # The exclusion is the clause two prior rewordings dropped, so the FAIL line has to keep stating it.
  assert_output_has 'does not supersede' || return 1
  [[ "${status}" -ne 0 ]] || {
    echo "doctor exited 0 despite the §14 FAIL line — output:" >&2
    echo "${output}" >&2
    return 1
  }
}

# ── a cleared-gate heartbeat still supersedes ───────────────────────────────────────────

@test "an abort followed by a cleared-gate heartbeat is superseded" {
  emit_abort_row || {
    echo "producer wrote no abort row" >&2
    return 1
  }
  append_zero_eligible_row "${TODAY}" backlog cleared
  run_doctor_seam
  assert_output_has 'abort superseded by a later non-abort row not marked "gate":"skipped"' || return 1
  assert_output_lacks "FAIL : autoagent apply aborted"
}

# ── a row carrying NO gate field supersedes, which is the correctness condition ─────────

@test "every field-less non-abort row still supersedes an in-window abort" {
  # Every row already in the fourteen-day window predates the field, and five of the six producer
  # statuses will never carry one. Keying as "supersede only when it says cleared" would report
  # every recovered daemon as still-aborted — a wider false-red than the one this task closes.
  local st failed=""
  for st in applied reject needs_regen dryrun error; do
    reset_reports || return 1
    emit_abort_row || {
      echo "producer wrote no abort row (${st})" >&2
      return 1
    }
    printf '{"ts":"%sT12:00:00.000Z","status":"%s","pattern_label":"probe","target_file":"agents/probe.md"}\n' \
      "${TODAY}" "${st}" >>"${REPORTS}/autoagent-applied-${TODAY}.jsonl"
    run_doctor_seam
    [[ "${output}" == *'abort superseded by a later non-abort row not marked "gate":"skipped"'* ]] || failed="${failed} ${st}(no-ok)"
    [[ "${output}" != *"FAIL : autoagent apply aborted"* ]] || failed="${failed} ${st}(fail-line)"
  done
  # The legacy heartbeat shape: skip + zero_eligible, written before the gate field existed.
  reset_reports || return 1
  emit_abort_row || {
    echo "producer wrote no abort row (legacy heartbeat)" >&2
    return 1
  }
  append_zero_eligible_row "${TODAY}" backlog
  run_doctor_seam
  [[ "${output}" == *'abort superseded by a later non-abort row not marked "gate":"skipped"'* ]] || failed="${failed} legacy-heartbeat(no-ok)"
  [[ "${output}" != *"FAIL : autoagent apply aborted"* ]] || failed="${failed} legacy-heartbeat(fail-line)"
  [[ -z "${failed}" ]] || {
    echo "field-less rows that did NOT supersede:${failed}" >&2
    echo "last doctor output: ${output}" >&2
    return 1
  }
}

# ── the classifier reads the field identically under both awk implementations ──────────

@test "the gate-keyed classifier gives identical verdicts under BSD and GNU awk" {
  # CI is ubuntu-only and the deployment host is BSD userland, so a GNU-only construct passes CI and
  # fails on the only machine that matters. The shim is a plain wrapper script in a fresh dir on a
  # PREPENDED PATH — never a symlink-populated mirror of a real bin dir.
  # HONEST COVERAGE SPLIT. On a macOS host with no gawk/mawk installed this row SKIPS, and the BSD
  # side is still covered — every other row here resolves `awk` to the BSD one-true-awk. The GNU side
  # is covered by CI, which runs these same rows on ubuntu where `awk` IS gawk or mawk. This row is
  # what closes the gap on a host carrying both, and it is a skip rather than a silent pass so the
  # difference is visible rather than assumed.
  local gnu bsd shimdir verdicts=""
  gnu="$(command -v gawk 2>/dev/null || command -v mawk 2>/dev/null || true)"
  bsd="/usr/bin/awk"
  [[ -n "${gnu}" ]] || skip "no gawk/mawk on this host — BSD side covered by the rows above, GNU side by CI"
  [[ -x "${bsd}" ]] || skip "BSD awk not present at ${bsd}"
  local impl fixture
  for fixture in skipped cleared; do
    for impl in "${bsd}" "${gnu}"; do
      shimdir="${WORK}/awkshim-$(basename "${impl}")"
      mkdir -p -- "${shimdir}"
      printf '#!/bin/bash\nexec %s "$@"\n' "${impl}" >"${shimdir}/awk"
      chmod +x "${shimdir}/awk"
      reset_reports || return 1
      emit_abort_row || {
        echo "producer wrote no abort row (${fixture}/${impl})" >&2
        return 1
      }
      append_zero_eligible_row "${TODAY}" backlog "${fixture}"
      GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${DATA_ROOT}" \
        DOCTOR_AUTH_REPORTS_DIR="${REPORTS}" PATH="${shimdir}:${PATH}" \
        run "${REAL_GA}" doctor
      if [[ "${output}" == *'abort superseded by a later non-abort row not marked "gate":"skipped"'* ]]; then
        verdicts="${verdicts} ${fixture}:superseded"
      elif [[ "${output}" == *"FAIL : autoagent apply aborted"* ]]; then
        verdicts="${verdicts} ${fixture}:aborted"
      else
        verdicts="${verdicts} ${fixture}:unrecognised"
      fi
    done
  done
  [[ "${verdicts}" == " skipped:aborted skipped:aborted cleared:superseded cleared:superseded" ]] || {
    echo "awk implementations disagree (or a verdict was unrecognised): ${verdicts}" >&2
    return 1
  }
}
