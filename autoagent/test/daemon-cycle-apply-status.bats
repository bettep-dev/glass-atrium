#!/usr/bin/env bats
# daemon-cycle-apply-status.bats — pins the composed apply-health write (T-B4) in the CYCLE DRIVER.
#
# WHY: the run record is written BEFORE the apply stage runs and its status derives solely from
# per-patch generation errors, so an aborted apply stage reached no operator surface — the cycle
# rendered green while nothing was applied. The driver now folds the apply rc into that record after
# the stage returns. What is pinned here is the DRIVER's half of the contract: which status token it
# sends, when it sends nothing at all, and that it is sequenced past the tail push. The SQL CASE that
# preserves a patch-generation failure lives in the helper and is pinned with the helper.
#
# PROVENANCE (AC14-AC23): sending the token was never the same as recording it. The compose statement
# keeps a pre-existing patch-generation verdict on its ELSE arm and the matched-row count is 1 on BOTH
# arms, so a driver that discarded the helper's stdout could not tell a composed cycle from a declined
# one — and the exits that never reach the statement recorded nothing at all. The driver now records a
# provenance value on EVERY exit, derived from what the helper REPORTED and never from what the driver
# SENT: AC17 and AC19 assert those two apart on purpose, because a value read off the request would be
# true by construction and blind to exactly the arm the finding is about.
#
# ACs pinned here:
#   AC1  an aborted apply on an otherwise dispatched cycle sends apply_status=apply_failed.
#   AC2  a clean apply sends apply_status=ok.
#   AC3  the compose write is the LAST daemon_runs write of the dispatch — a non-full mode's tail
#        push runs post-apply, so an earlier placement would be blind-overwritten.
#   AC4  a dispatch that never ran the apply stage writes no apply health at all.
#   AC5  a helper/DB failure degrades the cycle (non-zero exit) without crashing it.
#   AC6  a DB whose enum lacks the composed label skips the write with a notice naming the missing
#        migration, and the cycle stays rc 0 — an uncoupled write would error every single cycle.
#   AC7  a DB that HAS the label still composes — the coupling is a gate on evidence, not a blanket
#        skip.
#   AC8  an unprobeable enum warns loudly and composes anyway — only absence is evidence.
#   AC9  an apply script whose executable bit is cleared composes apply_unavailable, not ok.
#   AC10 an ABSENT apply script composes the SAME token — one condition, one label.
#   AC11 a healthy apply still composes exactly ok, with no unavailability line.
#   AC12 a real apply failure still composes apply_failed — the new state swallows no failure.
#   AC13 a DB carrying the older label but NOT the new one reports the dependency absent and
#        composes nothing — a probe pinning one label would read `present` and fail its cast.
#   AC14 a dry run records provenance naming the dry run, and composes nothing.
#   AC15 an absent helper records its OWN reason on that shared exit, not the dry-run one.
#   AC16 an enum-absent skip records the reason AND the missing labels — "enum absent" alone names
#        no migration.
#   AC17 a DECLINED compose records the DB-reported decline while the sent token was `ok`.
#   AC18 a successful compose records the composed value the DB reported.
#   AC19 a compose that reported no trailer (a DB predating the provenance column) records unknown,
#        never the sent token.
#   AC20 a failed helper records the failure with its rc and still degrades rather than crashes.
#   AC21 a decline triggers no follow-up write — a corrective write is what WOULD erase the kept
#        generation verdict.
#   AC22 recording provenance writes no new file into the report directory.
#   AC23 the doctor's abort surface still FAILs on an unsuperseded abort after such a cycle.
#   AC24 the dispatch tail runs no loop-events push: daemon_cycle.py writes those rows itself, so a
#        push helper an older release left on the install is never invoked.
#
# Run via: bats autoagent/test/daemon-cycle-apply-status.bats
# Requires: bats >= 1.5.0, bash 3.2+, python3
#
# Hermetic: a mktemp "real tree" holds a COPIED driver plus STUB stages, a fake HOME supplies the
# stub dual-write helper, and a fixture bin supplies every binary the driver resolves (psql, claude).
# Nothing under the live tree or the live DB is read or written, and no case depends on what the host
# happens to have installed.
#
# BATS GATING NOTE: @test bodies run UNDER errexit, so a failing mid-body command aborts the test.
#   ONE shape is platform-split: a bare `[[ ]]` / `(( ))` does not abort on macOS bash 3.2 but DOES
#   on CI bash 5.3 (measured: bash 3.2.57 vs 5.3.9, bats 1.13.0 on BOTH legs — bash is the variable,
#   not bats), while `[ ]`, `let` and a failing `grep -q` abort on both.
#   Every assertion `return 1`s on mismatch, so EACH one independently fails the test on either leg.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_DRIVER="${GA}/autoagent/daemon-cycle.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  load '../../test/lib/bats-db-seal'
  ga_bats_db_seal
  [[ -f "${REAL_DRIVER}" ]] || skip "daemon-cycle.sh not found: ${REAL_DRIVER}"
  WORK="$(ga_mktemp_dir_resolved -t daemon-cycle-apply-status.XXXXXX)"
  FAKE_HOME="${WORK}/home"
  ENVELOPE_LOG="${WORK}/envelopes.jsonl"
  CALL_LOG="${WORK}/calls.log"
  mkdir -p -- "${FAKE_HOME}/.glass-atrium/scripts" "${WORK}/real/autoagent" "${WORK}/bin"
  DRIVER="${WORK}/real/autoagent/daemon-cycle.sh"
  cp -p -- "${REAL_DRIVER}" "${DRIVER}"
  # the driver sources the interpreter resolver from scripts/lib beside its own directory
  mkdir -p -- "${WORK}/real/scripts/lib"
  cp -p -- "${GA}/scripts/lib/ga-python.sh" "${WORK}/real/scripts/lib/ga-python.sh"
  # The driver's backfill head stage reads its trigger files here: a completion record and no re-arm
  # marker keep it not pending, so it loads no lock lib (this copied tree carries none) and calls nothing.
  BACKFILL_REPORTS="${WORK}/backfill-reports"
  mkdir -p -- "${BACKFILL_REPORTS}"
  : >"${BACKFILL_REPORTS}/.unadjudicated-backfill-done"
  OUT_JSON="${WORK}/cycle.json"
  printf '%s\n' '{"patches": []}' >"${OUT_JSON}"
  # The driver probes the DB for the composed enum label before writing. Default the seam to a
  # migrated DB so the ACs that are not ABOUT the probe keep asserting the write, and so no test in
  # this file can reach a real psql (the hermetic claim above).
  make_psql_stub present
  make_claude_stub
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# make_stage_stubs — the driver resolves daemon_cycle.py / daemon-apply.sh relative to its own dir,
# so the sandbox copies get stubs that record their invocation. $1 = the apply stub's exit code.
make_stage_stubs() {
  local apply_code="$1"
  cat >"${WORK}/real/autoagent/daemon_cycle.py" <<EOF
import sys
open("${CALL_LOG}", "a").write("cycle-py %s\n" % " ".join(sys.argv[1:]))
EOF
  cat >"${WORK}/real/autoagent/daemon-apply.sh" <<EOF
#!/usr/bin/env bash
printf 'apply-stub\n' >>"${CALL_LOG}"
exit ${apply_code}
EOF
  chmod +x "${WORK}/real/autoagent/daemon-apply.sh"
}

# make_helper — stub dual-write helper at the HOME-anchored path the driver invokes. Records every
# envelope it is handed (one JSON line each) and exits $1, so a failing DB is simulated by a code.
# $2 (optional) = the provenance trailer the real helper appends when the compose statement reports
# its CASE arm. Stdout mirrors the real contract in BOTH halves: line 1 is always the bare
# elapsed_ms integer, the trailer only ever follows it. Omitting $2 reproduces the trailer-less
# success a DB predating the provenance column produces — which is a fixture, not an oversight.
make_helper() {
  local code="$1" trailer="${2-}"
  cat >"${FAKE_HOME}/.glass-atrium/scripts/_pg_dual_write_daemon.py" <<EOF
import sys
open("${ENVELOPE_LOG}", "a").write(sys.stdin.read().strip() + "\n")
sys.stdout.write("7\n")
trailer = "${trailer}"
if trailer:
    sys.stdout.write("provenance=%s\n" % trailer)
sys.exit(${code})
EOF
}

# The provenance value the driver RECORDED for this run (empty when it recorded none). Reads the
# driver's own line rather than the envelope, because what the driver sent is exactly what these
# cases must not accept as evidence.
recorded_provenance() {
  printf '%s\n' "${output}" \
    | sed -n 's/.*\[daemon-cycle\] APPLY_STATUS provenance=\([^ ]*\) .*/\1/p'
}

# make_push_helper — stub pg-push helper. It writes an envelope line of its own so the ORDER of the
# two daemon_runs writers is observable (AC3).
# A --run-row-only call records itself as the ensure_daemon_run op it sends, with the stage it was given.
make_push_helper() {
  cat >"${FAKE_HOME}/.glass-atrium/scripts/_pg_push_autoagent_cycle.py" <<EOF
import json, os, sys
if sys.argv[1:] == ["--run-row-only"]:
    row = {"op": "ensure_daemon_run", "args": {"source": "pg_run_row", "stage": os.environ.get("RUN_ROW_STAGE"), "out_path": os.environ.get("OUT_PATH")}}
else:
    row = {"op": "write_daemon_run", "args": {"source": "pg_push", "argv": sys.argv[1:]}}
open("${ENVELOPE_LOG}", "a").write(json.dumps(row) + "\n")
EOF
}

# make_nonce_cycle_stub — the cycle stage as the real module behaves: it writes its --out report
# carrying the run nonce the driver handed it (AUTOAGENT_RUN_NONCE), so the push takes it; it also
# records the auth token it was handed.
make_nonce_cycle_stub() {
  cat >"${WORK}/real/autoagent/daemon_cycle.py" <<EOF
import json, os, sys
open("${CALL_LOG}", "a").write("cycle-py %s\n" % " ".join(sys.argv[1:]))
if "--out" in sys.argv:
    out = sys.argv[sys.argv.index("--out") + 1]
    report = {"patches": []}
    if os.environ.get("AUTOAGENT_RUN_NONCE"):
        report["run_nonce"] = os.environ["AUTOAGENT_RUN_NONCE"]
    open(out, "w").write(json.dumps(report))
    open("${WORK}/cycle-env.txt", "w").write(os.environ.get("CLAUDE_CODE_OAUTH_TOKEN", "<unset>"))
EOF
}

# make_psql_stub — the enum-presence probe's seam, keyed on the LABEL SET the probe asks about. $1:
# present (every composable label) · legacy (only the older apply_failed label — a DB migrated for
# one label and not the other) · absent (neither) · fail (catalog query errored, e.g. an unreachable
# DB). PATH-prepended by run_driver, so the probe resolves to this stub and never to a real psql.
# The stub answers the query it is ACTUALLY handed: it reads the probe's `-v lbls=<csv>` argument and
# echoes back the intersection with the labels it holds. A probe that asks about one label therefore
# cannot read `present` against the legacy fixture by construction — the seam cannot be satisfied by
# a narrower question than the composer can ask.
make_psql_stub() {
  local have
  case "$1" in
    present) have="apply_failed,apply_unavailable" ;;
    legacy) have="apply_failed" ;;
    absent) have="" ;;
    fail)
      cat >"${WORK}/bin/psql" <<'EOF'
#!/usr/bin/env bash
printf 'psql: error: connection to server failed\n' >&2
exit 2
EOF
      chmod +x "${WORK}/bin/psql"
      return 0
      ;;
    *) return 1 ;;
  esac
  cat >"${WORK}/bin/psql" <<EOF
#!/usr/bin/env bash
have=",${have},"
req=""
for arg in "\$@"; do
  case "\${arg}" in
    lbls=*) req="\${arg#lbls=}" ;;
  esac
done
IFS=','
for lbl in \${req}; do
  case "\${have}" in
    *",\${lbl},"*) printf '%s\n' "\${lbl}" ;;
  esac
done
EOF
  chmod +x "${WORK}/bin/psql"
}

# make_claude_stub — the driver resolves the claude CLI at LOAD time and exits 4 when it finds none,
# dying before the compose stage this file is about. PATH-prepended by run_driver, so resolution lands
# here whether or not the host has a real binary — the ACs assert the same thing either way. Never
# executed: the stage stubs reach no LLM, so an invocation means a stage stub was bypassed.
make_claude_stub() {
  cat >"${WORK}/bin/claude" <<'EOF'
#!/usr/bin/env bash
printf 'claude stub invoked — this suite must never reach an LLM\n' >&2
exit 1
EOF
  chmod +x "${WORK}/bin/claude"
}

# --out (not the OUT_PATH env var): the driver initialises OUT_PATH to empty before arg-parse, so an
# inherited env value is discarded and the daily report path would be used instead of the fixture.
# AUTOAGENT_CLAUDE_BIN is unset because an ambient value short-circuits the resolution the stub feeds.
run_driver() {
  run env -u AUTOAGENT_CLAUDE_BIN \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${BACKFILL_REPORTS}" AUTOAGENT_PYTHON_BIN=python3 \
    PATH="${WORK}/bin:${PATH}" bash "${DRIVER}" --out "${OUT_JSON}" "$@"
}

# The apply_status value of the single compose envelope (empty when none was sent).
compose_status() {
  [[ -f "${ENVELOPE_LOG}" ]] || return 0
  python3 - "${ENVELOPE_LOG}" <<'PY'
import json, sys
for line in open(sys.argv[1]):
    line = line.strip()
    if not line:
        continue
    row = json.loads(line)
    if row.get("op") == "compose_daemon_run_apply_status":
        print(row["args"]["apply_status"])
PY
}

# ── AC1 — an aborted apply composes the degraded value ────────────────────────────────────────

@test "AC1: an aborted apply stage sends apply_status=apply_failed" {
  make_stage_stubs 16
  make_helper 0
  run_driver --apply-only
  [[ "$(compose_status)" == "apply_failed" ]] || {
    echo "envelopes: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    echo "driver output: ${output}" >&2
    return 1
  }
  [[ "${output}" == *"APPLY_STATUS start"* ]] || return 1
}

# ── AC2 — a clean apply composes the clean value ──────────────────────────────────────────────

@test "AC2: a clean apply stage sends apply_status=ok" {
  make_stage_stubs 0
  make_helper 0
  run_driver --apply-only
  [[ "$(compose_status)" == "ok" ]] || {
    echo "envelopes: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    return 1
  }
}

# ── AC3 — the compose write is sequenced past the tail push ───────────────────────────────────

@test "AC3: the compose write is the LAST daemon_runs write of the dispatch" {
  make_stage_stubs 16
  make_helper 0
  make_push_helper
  make_nonce_cycle_stub
  run_driver --full-cycle
  local order
  order="$(python3 - "${ENVELOPE_LOG}" <<'PY'
import json, sys
ops = [json.loads(l)["op"] for l in open(sys.argv[1]) if l.strip()]
print(",".join(ops))
PY
)"
  # The push of this run's report runs ahead of the compose; a compose placed before it would be
  # blind-overwritten by that pre-apply status. Both writers must appear, in this order — asserting
  # only "compose is last" would also pass if the push had never run at all. (An --apply-only run
  # writes no report of its own, so it pushes none: see the run-nonce rows below.)
  [[ "${order}" == "write_daemon_run,compose_daemon_run_apply_status" ]] || {
    echo "envelope order: ${order} — log: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    return 1
  }
}

# ── AC4 — a dispatch without an apply stage asserts nothing about apply health ────────────────

@test "AC4: a mode that never ran the apply stage writes no apply health" {
  make_stage_stubs 0
  make_helper 0
  run_driver --cycle-only
  [[ -z "$(compose_status)" ]] || {
    echo "envelopes: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    return 1
  }
  [[ "${output}" != *"APPLY_STATUS start"* ]] || return 1
}

# ── AC5 — a failed compose write degrades the cycle without crashing it ───────────────────────

@test "AC5: a helper/DB failure degrades the cycle instead of crashing it" {
  make_stage_stubs 0
  make_helper 4 # named helper exit for a PG write failure after the retry
  run_driver --apply-only
  # degraded, not crashed: the driver still reached its own end-of-run reporting.
  [[ "${status}" -ne 0 ]] || return 1
  [[ "${output}" == *"APPLY_STATUS end rc=4"* ]] || {
    echo "driver output: ${output}" >&2
    return 1
  }
}

# ── AC6 — an unapplied migration skips the write loudly, never errors it ──────────────────────

@test "AC6: a DB lacking the composed enum label skips the write and names the migration" {
  # A CLEAN apply is the sharp case: PostgreSQL resolves the cast when it PLANS the statement, so a
  # pre-migration DB errors even on the cycle that composes 'ok'. A clean stage also leaves the
  # compose as the only possible rc contributor, which is what makes the rc assertion below mean
  # anything.
  make_stage_stubs 0
  make_helper 0
  make_psql_stub absent
  run_driver --apply-only
  # no envelope: the statement the helper would run cannot be PLANNED on this DB.
  [[ -z "$(compose_status)" ]] || {
    echo "envelopes: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    echo "driver output: ${output}" >&2
    return 1
  }
  # loud, and actionable — the notice names the migration the operator has to apply.
  [[ "${output}" == *"APPLY_STATUS SKIP enum=absent"* ]] || {
    echo "driver output: ${output}" >&2
    return 1
  }
  [[ "${output}" == *"20260802000000_add_daemon_status_apply_failed"* ]] || return 1
  # a skip is not a failure: an uncoupled write would fold a non-zero rc in every single cycle.
  [[ "${status}" -eq 0 ]] || {
    echo "driver exited ${status} — output: ${output}" >&2
    return 1
  }
}

# ── AC7 — a migrated DB still composes ────────────────────────────────────────────────────────

@test "AC7: a DB carrying the enum label still composes the apply health" {
  make_stage_stubs 16
  make_helper 0
  make_psql_stub present
  run_driver --apply-only
  [[ "$(compose_status)" == "apply_failed" ]] || {
    echo "envelopes: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    return 1
  }
  [[ "${output}" != *"APPLY_STATUS SKIP enum=absent"* ]] || {
    echo "coupling degenerated into a blanket skip — output: ${output}" >&2
    return 1
  }
}

# ── AC8 — an unprobeable enum is not evidence of absence ──────────────────────────────────────

@test "AC8: a failed presence probe warns loudly and composes anyway" {
  make_stage_stubs 0
  make_helper 0
  make_psql_stub fail
  run_driver --apply-only
  # only ABSENCE is evidence — an unreachable DB must not silently disable apply-health recording.
  [[ "$(compose_status)" == "ok" ]] || {
    echo "envelopes: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    echo "driver output: ${output}" >&2
    return 1
  }
  [[ "${output}" == *"APPLY_STATUS WARN enum=unknown"* ]] || {
    echo "unprobeable enum was silent — output: ${output}" >&2
    return 1
  }
}

# ── AC9 — a stage that could not run is not a clean stage ─────────────────────────────────────

@test "AC9: an apply script with its executable bit cleared composes apply_unavailable" {
  make_stage_stubs 0
  chmod 644 "${WORK}/real/autoagent/daemon-apply.sh"
  make_helper 0
  run_driver --apply-only
  [[ "$(compose_status)" == "apply_unavailable" ]] || {
    echo "envelopes: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    echo "driver output: ${output}" >&2
    return 1
  }
  # the operator log has to name the condition too — the composed row is queried, the log is read.
  [[ "${output}" == *"stage=apply UNAVAILABLE"* ]] || return 1
}

# ── AC10 — an absent script is the SAME condition, not a second one ───────────────────────────

@test "AC10: an absent apply script composes the same value as a non-executable one" {
  make_stage_stubs 0
  if ga_guard_path "${WORK}"; then rm -f -- "${WORK:?}/real/autoagent/daemon-apply.sh"; fi
  make_helper 0
  run_driver --apply-only
  local absent_composed
  absent_composed="$(compose_status)"
  # re-run the non-executable fixture in the same case so the two are COMPARED, never assumed equal
  if ga_guard_path "${ENVELOPE_LOG}"; then rm -f -- "${ENVELOPE_LOG:?}"; fi
  make_stage_stubs 0
  chmod 644 "${WORK}/real/autoagent/daemon-apply.sh"
  run_driver --apply-only
  [[ "${absent_composed}" == "apply_unavailable" && "$(compose_status)" == "${absent_composed}" ]] || {
    echo "absent=${absent_composed} non-executable=$(compose_status)" >&2
    echo "driver output: ${output}" >&2
    return 1
  }
}

# ── AC11 — the healthy path is untouched ──────────────────────────────────────────────────────

@test "AC11: a healthy apply still composes exactly ok with no unavailability line" {
  make_stage_stubs 0
  make_helper 0
  run_driver --apply-only
  [[ "$(compose_status)" == "ok" ]] || {
    echo "envelopes: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    return 1
  }
  # negative polarity: a fix that fires on the healthy path would degrade every clean cycle.
  [[ "${output}" != *"UNAVAILABLE"* ]] || {
    echo "healthy cycle claimed unavailability — output: ${output}" >&2
    return 1
  }
}

# ── AC12 — a real failure is still a failure ──────────────────────────────────────────────────

@test "AC12: an apply that RAN and failed still composes apply_failed" {
  make_stage_stubs 16
  make_helper 0
  run_driver --apply-only
  # negative polarity: unavailability outranks the rc in the composer, so this pins that the
  # ordering never re-labels a stage that DID run and abort.
  [[ "$(compose_status)" == "apply_failed" ]] || {
    echo "envelopes: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    return 1
  }
  [[ "${output}" != *"UNAVAILABLE"* ]] || return 1
}

# ── AC13 — the probe pins the label SET, not one member ───────────────────────────────────────

@test "AC13: a DB carrying only the older label reports the dependency absent and composes nothing" {
  make_stage_stubs 0
  chmod 644 "${WORK}/real/autoagent/daemon-apply.sh" # the cycle that needs the NEW label
  make_helper 0
  make_psql_stub legacy
  run_driver --apply-only
  # the cast the compose would plan is 'apply_unavailable'::core."DaemonStatus" — unplannable here.
  [[ -z "$(compose_status)" ]] || {
    echo "composed against a DB that cannot store the value — envelopes: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    return 1
  }
  [[ "${output}" == *"APPLY_STATUS SKIP enum=absent"* ]] || {
    echo "driver output: ${output}" >&2
    return 1
  }
  # actionable: the notice names the MISSING label and its migration, not the whole required set.
  [[ "${output}" == *"labels=apply_unavailable"* ]] || return 1
  [[ "${output}" == *"20260803000000_add_daemon_status_apply_unavailable"* ]] || return 1
  # a skip is not a failure — the same contract AC6 pins for a wholly unmigrated DB.
  [[ "${status}" -eq 0 ]] || {
    echo "driver exited ${status} — output: ${output}" >&2
    return 1
  }
}

# ── AC14 — a dry run records WHY it composed nothing ──────────────────────────────────────────

@test "AC14: a dry run records provenance naming the dry run" {
  make_stage_stubs 0
  make_helper 0 "composed:ok"
  run_driver --apply-only --dry-run
  [[ "$(recorded_provenance)" == "skipped:dry_run" ]] || {
    echo "driver output: ${output}" >&2
    return 1
  }
  # the reason has to be recorded BECAUSE nothing else records it: no compose ran, so the row's own
  # provenance stays absent.
  [[ -z "$(compose_status)" ]] || {
    echo "a dry run composed: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    return 1
  }
}

# ── AC15 — an absent helper is a DIFFERENT reason on the same exit ────────────────────────────

@test "AC15: a missing helper records its own reason, not the dry-run one" {
  make_stage_stubs 0
  # no make_helper — the HOME-anchored path stays empty, which is the condition under test.
  run_driver --apply-only
  [[ "$(recorded_provenance)" == "skipped:helper_missing" ]] || {
    echo "driver output: ${output}" >&2
    return 1
  }
}

# ── AC16 — an unapplied migration records the reason AND the missing labels ───────────────────

@test "AC16: an enum-absent skip records the reason and names the missing labels" {
  make_stage_stubs 0
  make_helper 0 "composed:ok"
  make_psql_stub legacy # the NEW label alone is missing — the sharp case for naming it
  chmod 644 "${WORK}/real/autoagent/daemon-apply.sh"
  run_driver --apply-only
  # the labels travel WITH the value: "enum absent" without the label names no migration.
  [[ "$(recorded_provenance)" == "skipped:enum_absent:apply_unavailable" ]] || {
    echo "driver output: ${output}" >&2
    return 1
  }
  [[ -z "$(compose_status)" ]] || return 1
}

# ── AC17 — a DECLINED compose is recorded as declined, never as the token that was sent ───────

@test "AC17: a declined compose records the DB-reported decline, not the sent token" {
  make_stage_stubs 0 # a clean apply, so the token this driver sends is 'ok'
  make_helper 0 "declined:partial"
  run_driver --apply-only
  local sent recorded
  sent="$(compose_status)"
  recorded="$(recorded_provenance)"
  # the sent token and the recorded value are ASSERTED APART: deriving the record from the request
  # would make it true by construction and blind to exactly this arm.
  [[ "${sent}" == "ok" && "${recorded}" == "declined:partial" ]] || {
    echo "sent=${sent} recorded=${recorded} — output: ${output}" >&2
    return 1
  }
  [[ "${recorded}" != "composed:${sent}" ]] || return 1
}

# ── AC18 — a composed compose records the composed value ──────────────────────────────────────

@test "AC18: a successful compose records the composed value the DB reported" {
  make_stage_stubs 16
  make_helper 0 "composed:apply_failed"
  run_driver --apply-only
  [[ "$(recorded_provenance)" == "composed:apply_failed" ]] || {
    echo "driver output: ${output}" >&2
    return 1
  }
}

# ── AC19 — a trailer-less compose is UNKNOWN, never assumed composed ──────────────────────────

@test "AC19: a compose that reported no provenance records unreported, not the sent token" {
  make_stage_stubs 0
  make_helper 0 # a DB predating the provenance column: composes, reports no trailer
  run_driver --apply-only
  local recorded
  recorded="$(recorded_provenance)"
  [[ "${recorded}" == "unreported:no_trailer" ]] || {
    echo "recorded=${recorded} — output: ${output}" >&2
    return 1
  }
  # negative polarity, and the whole point: the driver DID send 'ok' and must not record it.
  [[ "$(compose_status)" == "ok" && "${recorded}" != "composed:ok" ]] || return 1
}

# ── AC20 — a failed helper records the failure, not an outcome ────────────────────────────────

@test "AC20: a helper failure records unreported with its rc and still degrades the cycle" {
  make_stage_stubs 0
  make_helper 4 "composed:ok" # a trailer on a FAILING run must not be read as an outcome
  run_driver --apply-only
  [[ "$(recorded_provenance)" == "unreported:helper_rc_4" ]] || {
    echo "driver output: ${output}" >&2
    return 1
  }
  # AC5's contract is untouched: the cycle degrades rather than crashing.
  [[ "${status}" -ne 0 ]] || return 1
}

# ── AC21 — a decline is recorded and then LEFT ALONE ──────────────────────────────────────────

@test "AC21: a declined compose triggers no follow-up write that would overwrite the kept status" {
  make_stage_stubs 0
  make_helper 0 "declined:error"
  make_push_helper
  make_nonce_cycle_stub
  run_driver --full-cycle
  local order
  order="$(python3 - "${ENVELOPE_LOG}" <<'PY'
import json, sys
print(",".join(json.loads(l)["op"] for l in open(sys.argv[1]) if l.strip()))
PY
)"
  # the compose is still the LAST daemon_runs write: recording a decline must not tempt the driver
  # into a corrective write, which is the one thing that WOULD erase the generation verdict.
  [[ "${order}" == "write_daemon_run,compose_daemon_run_apply_status" ]] || {
    echo "envelope order: ${order}" >&2
    return 1
  }
  [[ "$(recorded_provenance)" == "declined:error" ]] || return 1
}

# ── AC22 — provenance lands on no FILE in the report directory ────────────────────────────────

@test "AC22: recording provenance writes no new file into the report directory" {
  make_stage_stubs 0
  make_helper 0 "composed:ok"
  local reports="${WORK}/daemon-reports"
  mkdir -p -- "${reports}"
  OUT_JSON="${reports}/2026-08-03.json"
  printf '%s\n' '{"patches": []}' >"${OUT_JSON}"
  printf '%s\n' '{"ts":"2026-08-03T00:00:00Z","status":"skip"}' \
    >"${reports}/autoagent-applied-2026-08-03.jsonl"
  local before after
  before="$(cd -- "${reports}" && ls | sort | tr '\n' ' ')"
  run_driver --apply-only
  after="$(cd -- "${reports}" && ls | sort | tr '\n' ' ')"
  # the adopted channel is a row field; a file here would sit in the same directory the doctor's
  # abort classifier globs, which is how a transparency fix becomes a masking defect.
  [[ "${before}" == "${after}" ]] || {
    echo "report dir changed: [${before}] -> [${after}]" >&2
    return 1
  }
  [[ "$(recorded_provenance)" == "composed:ok" ]] || return 1
}

# ── AC23 — provenance recording does not mask a real abort ────────────────────────────────────

@test "AC23: the doctor still fails on an unsuperseded abort after a provenance-recording cycle" {
  [[ -f "${GA}/glass-atrium" ]] || skip "glass-atrium entrypoint not found: ${GA}/glass-atrium"
  make_stage_stubs 0
  make_helper 0 "composed:ok"
  local target data reports today
  target="${WORK}/doctor-target"
  data="${WORK}/doctor-data"
  reports="${data}/data/daemon-reports"
  mkdir -p -- "${target}/bin" "${reports}"
  printf '#!/usr/bin/env bash\nprintf OK\n' >"${target}/bin/claude"
  chmod +x "${target}/bin/claude"
  today="$(date -u +%Y-%m-%d)"
  # one in-window abort and NO later post-gate row — the state §14 exists to fail on.
  printf '{"ts":"%sT00:00:00Z","status":"abort","reason":"green-suite gate red"}\n' "${today}" \
    >"${reports}/autoagent-applied-${today}.jsonl"
  OUT_JSON="${reports}/${today}.json"
  printf '%s\n' '{"patches": []}' >"${OUT_JSON}"
  run_driver --apply-only
  [[ "$(recorded_provenance)" == "composed:ok" ]] || {
    echo "the cycle recorded no provenance — output: ${output}" >&2
    return 1
  }
  # behavioural, not structural: whatever channel provenance moves to later, an unsuperseded abort
  # must keep failing. A structural "no file was written" assertion alone would not survive that move.
  # GA_SKIP_DB_SETUP: the doctor's DB probes run `psql -h /tmp`, which no PGHOST reaches; skipping them
  # leaves the abort classifier, the section under test, untouched.
  load '../../test/lib/remote-run-stub'
  mkdir -p "${WORK}/ga-root"
  make_remote_stub_root "${WORK}/ga-root" "${GA}"
  GA_SKIP_DB_SETUP=1 GA_TARGET_HOME="${target}" GA_DATA_ROOT="${data}" DOCTOR_AUTH_REPORTS_DIR="${reports}" \
    GA_GENERATE_MANIFEST="${target}/no-such-manifest-gen" GA_AUTH_CLAUDE_BIN="${target}/bin/claude" \
    run "${WORK}/ga-root/glass-atrium" doctor
  [[ "${output}" == *"FAIL : autoagent apply aborted"* ]] || {
    echo "doctor output: ${output}" >&2
    return 1
  }
  [[ "${status}" -ne 0 ]] || return 1
}

# ── AC24 — the dispatch tail runs no loop-events push ─────────────────────────────────────────

@test "a dispatched cycle never runs a loop-events push helper left on the install" {
  make_stage_stubs 0
  make_helper 0
  cat >"${FAKE_HOME}/.glass-atrium/scripts/_pg_push_autoagent_loop_events.py" <<EOF
open("${CALL_LOG}", "a").write("loop-push\n")
EOF
  run_driver --apply-only
  local calls
  calls="$(cat "${CALL_LOG}")"
  [[ "${calls}" != *"loop-push"* ]] || {
    echo "calls: ${calls}"
    echo "driver output: ${output}"
    return 1
  }
}

# ── run nonce — only the report this run's cycle stage wrote is pushed ────────────────────────

@test "a report this run's cycle stage did not write is never pushed, whatever the mode" {
  make_stage_stubs 0
  make_helper 0
  make_push_helper
  local mode stage
  for mode in --apply-only --aggregate-only --full-cycle; do
    # the dated report holds a report from elsewhere, carrying some other nonce
    printf '%s\n' '{"run_nonce": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "patches": []}' >"${OUT_JSON}"
    if ga_guard_path "${ENVELOPE_LOG}"; then rm -f -- "${ENVELOPE_LOG:?}"; fi
    run_driver "${mode}"
    case "${mode}" in
      # no report of their own: the report push never runs, only the run-row write
      --apply-only | --aggregate-only)
        stage="${mode#--}"
        [[ "${output}" == *"PG_RUN_ROW start stage=${stage%-only} "* ]] || { echo "${mode}: ${output}" >&2; return 1; }
        [[ "${output}" != *"PG_PUSH start"* ]] || { echo "${mode}: ${output}" >&2; return 1; }
        ;;
      *) [[ "${output}" == *"PG_PUSH SKIP reason=not_this_run"* ]] || { echo "${mode}: ${output}" >&2; return 1; } ;;
    esac
    if [[ -f "${ENVELOPE_LOG}" ]] && grep -q '"source": "pg_push"' "${ENVELOPE_LOG}"; then
      echo "${mode}: a foreign report was pushed" >&2
      return 1
    fi
  done
}

@test "an apply-only run records its run row, then composes apply health into it" {
  make_stage_stubs 16
  make_helper 0
  make_push_helper
  run_driver --apply-only
  local order
  order="$(python3 - "${ENVELOPE_LOG}" <<'PY'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
print(",".join(r["op"] for r in rows))
[run_row] = [r for r in rows if r["op"] == "ensure_daemon_run"]
assert run_row["args"]["stage"] == "apply", run_row
assert run_row["args"]["out_path"] is None, "the run-row write was handed the report path"
PY
)" || { echo "${output} — log: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2; return 1; }
  [[ "${order}" == "ensure_daemon_run,compose_daemon_run_apply_status" ]] || {
    echo "envelope order: ${order} — log: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2
    return 1
  }
  [[ "$(compose_status)" == "apply_failed" ]] || return 1
}

@test "an aggregate-only run records its run row and composes no apply health" {
  make_stage_stubs 0
  make_helper 0
  make_push_helper
  run_driver --aggregate-only
  grep -q '"stage": "aggregate"' "${ENVELOPE_LOG}" || { echo "${output} — log: $(cat "${ENVELOPE_LOG}" 2>&1)" >&2; return 1; }
  [[ -z "$(compose_status)" ]] || { echo "log: $(cat "${ENVELOPE_LOG}")" >&2; return 1; }
}

@test "a dry apply-only run writes no run row" {
  make_stage_stubs 0
  make_helper 0
  make_push_helper
  run_driver --apply-only --dry-run
  [[ "${output}" == *"PG_RUN_ROW SKIP dry=1"* ]] || { echo "${output}" >&2; return 1; }
  if [[ -f "${ENVELOPE_LOG}" ]] && grep -q 'ensure_daemon_run' "${ENVELOPE_LOG}"; then
    echo "a dry run wrote a run row: $(cat "${ENVELOPE_LOG}")" >&2
    return 1
  fi
}

@test "the report this run's cycle stage wrote is pushed from a private copy" {
  make_stage_stubs 0
  make_helper 0
  make_nonce_cycle_stub
  cat >"${FAKE_HOME}/.glass-atrium/scripts/_pg_push_autoagent_cycle.py" <<EOF
import json, os
report = json.load(open(os.environ["OUT_PATH"]))
open("${ENVELOPE_LOG}", "a").write(json.dumps({"op": "write_daemon_run", "args": {"source": "pg_push", "out": os.environ["OUT_PATH"], "nonce": report.get("run_nonce")}}) + "\n")
EOF
  run_driver --full-cycle
  python3 - "${ENVELOPE_LOG}" "${OUT_JSON}" <<'PY' || { echo "${output}" >&2; return 1; }
import json, re, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
[push] = [r for r in rows if r["args"].get("source") == "pg_push"]
assert re.fullmatch(r"[0-9a-f]{64}", push["args"]["nonce"]), push
assert push["args"]["out"] != sys.argv[2], "the push read the dated path, not the copy"
assert push["args"]["out"].endswith("/cycle.json"), push
PY
}

# make_token_recorders — the cycle stage, the apply script and the report push each record the auth
# token they were handed: the cycle stage in cycle-env.txt, the other two in CALL_LOG.
make_token_recorders() {
  make_helper 0
  make_nonce_cycle_stub
  cat >"${WORK}/real/autoagent/daemon-apply.sh" <<EOF
printf 'apply %s\n' "\${CLAUDE_CODE_OAUTH_TOKEN-<unset>}" >>"${CALL_LOG}"
EOF
  chmod +x "${WORK}/real/autoagent/daemon-apply.sh"
  cat >"${FAKE_HOME}/.glass-atrium/scripts/_pg_push_autoagent_cycle.py" <<EOF
import os
open("${CALL_LOG}", "a").write("push %s\n" % os.environ.get("CLAUDE_CODE_OAUTH_TOKEN", "<unset>"))
EOF
}

# run_full_cycle_with_env_token — a full cycle whose environment carries oauth-env-fixture.
run_full_cycle_with_env_token() {
  run env -u AUTOAGENT_CLAUDE_BIN -u GA_ROOT CLAUDE_CODE_OAUTH_TOKEN=oauth-env-fixture \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${BACKFILL_REPORTS}" AUTOAGENT_PYTHON_BIN=python3 \
    PATH="${WORK}/bin:${PATH}" bash "${DRIVER}" --out "${OUT_JSON}" --full-cycle
}

# assert_token_reached_cycle_alone TOKEN — the cycle stage got TOKEN, the push ran with none, and no
# fixture token is in CALL_LOG.
assert_token_reached_cycle_alone() {
  [[ "$(cat "${WORK}/cycle-env.txt")" == "${1}" ]] || { echo "${output}" >&2; return 1; }
  grep -qx 'push <unset>' "${CALL_LOG}" || { cat "${CALL_LOG}" >&2; return 1; }
  if grep -q 'oauth-' "${CALL_LOG}"; then cat "${CALL_LOG}" >&2; return 1; fi
}

@test "no auth lib: a token the environment carries reaches the cycle stage alone, never the push or the apply" {
  make_token_recorders
  run_full_cycle_with_env_token
  assert_token_reached_cycle_alone oauth-env-fixture
}

@test "auth lib installed: the secrets-file token reaches the cycle stage alone, never the push or the apply" {
  make_token_recorders
  mkdir -p -- "${FAKE_HOME}/.glass-atrium/scripts/lib" "${FAKE_HOME}/.glass-atrium/secrets"
  cp -- "${GA}/scripts/lib/claude-auth-env.sh" "${FAKE_HOME}/.glass-atrium/scripts/lib/claude-auth-env.sh"
  printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' oauth-file-fixture >"${FAKE_HOME}/.glass-atrium/secrets/claude-auth.env"
  chmod 600 "${FAKE_HOME}/.glass-atrium/secrets/claude-auth.env"
  run_full_cycle_with_env_token
  assert_token_reached_cycle_alone oauth-file-fixture
}
