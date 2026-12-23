#!/usr/bin/env bats
# daemon-apply.sh parked-pattern guard wiring — a selected proposal whose covering pattern rows are
# all terminal never lands, and a guard that cannot answer applies nothing.
#
# Hermetic: a whole-PATH mirror without psql, a psql stub answering from fixture files, and the
# daemon_cycle.py seam (AUTOAGENT_DAEMON_CYCLE_PY) pointed at a recording Python stub whose guard
# replies are scripted per call. No PG, no live agents dir, no ~/.glass-atrium state.
#
# Run via: bats autoagent/test/daemon-apply-parked-guard.bats

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_SCRIPT="${GA}/autoagent/daemon-apply.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=approve-token.bash
source "${GA}/autoagent/test/approve-token.bash"
# shellcheck source-path=SCRIPTDIR source=graduation-expectation.bash
source "${GA}/autoagent/test/graduation-expectation.bash"

NO_GUARD='{"guarded": [], "rejected": []}'

# mirror_path — symlink every PATH executable into $1 except psql, so the stub dir's psql is the only one.
mirror_path() {
  local dest="$1" d f name old_ifs="${IFS}"
  mkdir -p -- "${dest}"
  IFS=:
  for d in ${PATH}; do
    [[ -d "${d}" ]] || continue
    for f in "${d}"/*; do
      [[ -x "${f}" && ! -d "${f}" ]] || continue
      name="${f##*/}"
      [[ "${name}" != "psql" ]] || continue
      [[ -e "${dest}/${name}" ]] || ln -sf "${f}" "${dest}/${name}"
    done
  done
  IFS="${old_ifs}"
}

setup_file() {
  MIRROR="${BATS_FILE_TMPDIR}/bin"
  [[ -f "${REAL_SCRIPT}" ]] && mirror_path "${MIRROR}"
  export MIRROR
}

setup() {
  [[ -f "${REAL_SCRIPT}" ]] || skip "daemon-apply.sh not found: ${REAL_SCRIPT}"
  # pwd -P resolves /var -> /private/var so the daemon's realpath containment check passes.
  WORK="$(ga_mktemp_dir_resolved -t daemon-apply-parked-guard.XXXXXX)"
  AGENTS="${WORK}/agents"
  REPORTS="${WORK}/reports"
  STUB="${WORK}/bin"
  GUARD_DIR="${WORK}/guard-answers"
  CALLS="${WORK}/cycle-calls.jsonl"
  PSQL_LOG="${WORK}/psql.log"
  mkdir -p -- "${AGENTS}" "${REPORTS}" "${STUB}" "${GUARD_DIR}" "${WORK}/home"
  APPLIED_LOG="${REPORTS}/autoagent-applied-$(date -u +%Y-%m-%d).jsonl"
  install_psql_stub
  install_cycle_stub
  write_probe probe-a
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# install_psql_stub — the status flip logs its bindings AND its statement text (the provenance rows
# below read both) and returns one id; the record-table probe answers present and the record
# INSERT returns one id. The Nth single lookup answers from single.rows.N when scripted (a
# single.rows.N.rc file scripts a query failure instead), else from single.rows. The live-trial read
# answers STUB_TRIAL: a won trial's state line, or none.
install_psql_stub() {
  cat >"${STUB}/psql" <<'STUB'
#!/usr/bin/env bash
sql="$(cat)"
case "${sql}" in
  # live-trial decision-state read: a won trial names the row — the machine actor applies no
  # other auto row. STUB_TRIAL=none: no trial names it, the operator's row.
  *"json_agg"*) printf '%s\n' "${STUB_EVIDENCE:-[]}" ;;
  *"core.autoagent_trial_ledger"*)
    [[ "${STUB_TRIAL:?}" == none ]] || printf '%s\n' "${STUB_TRIAL}"
    ;;
  *"'applied'::core"*)
    printf 'flip: %s\n' "$*" >>"${STUB_PSQL_LOG:?}"
    printf 'flip-sql<<<\n%s\n>>>\n' "${sql}" >>"${STUB_PSQL_LOG}"
    printf '1\n'
    ;;
  *"to_regclass('core.autoagent_apply_records')"*) printf 't\n' ;;
  *"INSERT INTO core.autoagent_apply_records"*) printf '1\n' ;;
  *stale_attempt_count*) printf 'incremented\n' ;;
  *"id::text = :'pid'"*)
    calls="${STUB_SINGLE_ROW:?}.calls"
    n=1
    [[ -f "${calls}" ]] && n=$(($(cat -- "${calls}") + 1))
    printf '%s\n' "${n}" >"${calls}"
    if [[ -f "${STUB_SINGLE_ROW}.${n}.rc" ]]; then
      printf 'psql: error: connection to server failed (stub)\n' >&2
      exit "$(cat -- "${STUB_SINGLE_ROW}.${n}.rc")"
    fi
    if [[ -f "${STUB_SINGLE_ROW}.${n}" ]]; then
      cat -- "${STUB_SINGLE_ROW}.${n}"
    else
      cat -- "${STUB_SINGLE_ROW}"
    fi
    ;;
  *) : ;;
esac
exit 0
STUB
  chmod +x "${STUB}/psql"
  : >"${WORK}/single.rows"
}

# install_cycle_stub — records every seam call; the Nth guard call replies with GUARD_DIR/N.{out,rc}
# and an unscripted call fails, so an unexpected extra guard call cannot pass silently.
install_cycle_stub() {
  CYCLE_STUB="${WORK}/daemon_cycle_stub.py"
  cat >"${CYCLE_STUB}" <<'PY'
import json
import os
import sys

args = sys.argv[1:]
record = {"argv": args}
if "--parked-pattern-guard" in args:
    rows = [json.loads(line) for line in sys.stdin.read().splitlines() if line.strip()]
    record["stdin_ids"] = ",".join(str(row.get("proposal_id")) for row in rows)
elif "--removal-evidence" in args:
    sys.stdin.read()
calls_path = os.environ["STUB_CYCLE_CALLS"]
with open(calls_path, "a") as fh:
    fh.write(json.dumps(record) + "\n")

if "--parked-pattern-guard" in args:
    with open(calls_path) as fh:
        call_no = sum(1 for line in fh if "--parked-pattern-guard" in json.loads(line)["argv"])
    answer = os.path.join(os.environ["STUB_GUARD_DIR"], str(call_no))
    if not os.path.exists(answer + ".rc"):
        sys.exit("stub: no guard answer scripted for call %d" % call_no)
    with open(answer + ".out") as fh:
        sys.stdout.write(fh.read())
    with open(answer + ".rc") as fh:
        sys.exit(int(fh.read().strip()))
if "--removal-evidence" in args:
    sys.stdout.write("no_removal\t0\t0\n")
    sys.exit(0)
if "--regenerate-stale" in args:
    pid = int(args[args.index("--proposal-id") + 1])
    verdict = {"proposal_id": pid, "action": "regenerated", "preverify_passed": True,
               "preverify_axes": {}, "reason": "stub"}
    sys.stdout.write(json.dumps(verdict) + "\n")
    sys.exit(0)
sys.exit("stub: unexpected daemon_cycle mode %s" % args)
PY
}

# write_probe NAME — an agent body with one editable region.
write_probe() {
  printf '%s\n' '---' "name: $1" '---' "# Probe $1" '' '## Goal' \
    '<!-- EDITABLE:BEGIN -->' 'goal line one' 'goal line two' '<!-- EDITABLE:END -->' \
    >"${AGENTS}/$1.md"
  cp -p -- "${AGENTS}/$1.md" "${WORK}/$1.original"
}

# landing_diff NAME — an in-region addition that lands. stale_diff NAME — same hunk with its context
# out of order, so it passes the landing-zone guard but git apply rejects it (needs_regen).
landing_diff() {
  printf '%s\n' "--- a/$1.md" "+++ b/$1.md" '@@ -8,2 +8,3 @@' \
    ' goal line one' "+goal line added to $1" ' goal line two'
}

stale_diff() {
  printf '%s\n' "--- a/$1.md" "+++ b/$1.md" '@@ -8,2 +8,3 @@' \
    ' goal line two' "+goal line added to $1" ' goal line one'
}

# b64 TEXT — un-wrapped base64, the form the producer's SELECT gives every free-text field.
b64() {
  printf '%s' "$1" | base64 | tr -d '\n'
}

# proposal_row ID NAME DIFF [LABEL] — one row in the producer's 6-field psql grammar
# (label defaults to probe-pattern-ID).
proposal_row() {
  printf '%s|2026-09-01|%s|%s|%s|%s\n' "$1" "$(b64 "${4:-probe-pattern-$1}")" "$(b64 "$2")" \
    "$(b64 "${AGENTS}/$2.md")" "$(b64 "$3")"
}

# single_row ID NAME DIFF [STATUS] [HAIKU] — the single lookup's grammar: the 6 fields, then status
# (default pending), approval_tier (auto) and haiku_status (default ok; pass '' for NULL).
single_row() {
  printf '%s|%s|auto|%s\n' "$(proposal_row "$1" "$2" "$3")" "${4:-pending}" "${5-ok}"
}

# answer_guard N RC OUT — the stub's reply to its Nth guard call.
answer_guard() {
  printf '%s\n' "$2" >"${GUARD_DIR}/$1.rc"
  printf '%s' "$3" >"${GUARD_DIR}/$1.out"
}

# guarded_verdict ID REJECTED — a verdict guarding proposal ID (covering row 5120 rejected);
# REJECTED is the JSON list of ids the mode transitioned.
guarded_verdict() {
  printf '{"guarded": [{"proposal_id": %s, "rows": [{"id": 5120, "status": "rejected"}]}], "rejected": %s}\n' \
    "$1" "$2"
}

# run_apply ARGS... — the real script over the stubbed tree. A call that names no actor is the
# machine actor's, graduation's call: the live-trial read answers the won trial that pre-registered
# the stored diff, and the call names that diff and the trial's text hash.
run_apply() {
  local trial="${STUB_TRIAL:-won|}" expect=() evidence=""
  if [[ " $* " != *" --actor "* ]]; then
    set_graduation_expectation "$(head -n 1 "${WORK}/single.rows" | cut -d'|' -f6)"
    set_graduation_evidence_from_row "$(head -n 1 "${WORK}/single.rows")" "${WORK}/home/.glass-atrium"
    trial="${GRADUATION_TRIAL}"
    expect=("${GRADUATION_ARGS[@]}")
    evidence="${GRADUATION_EVIDENCE}"
  fi
  run env -u AUTOAGENT_ALLOW_UNVERIFIED PATH="${STUB}:${MIRROR}" HOME="${WORK}/home" GA_DATA_ROOT="${WORK}/home/.glass-atrium" \
    AUTOAGENT_REPORTS_DIR="${REPORTS}" AUTOAGENT_PREFLIGHT_ACTIVE=1 \
    AUTOAGENT_DAEMON_CYCLE_PY="${CYCLE_STUB}" \
    STUB_PSQL_LOG="${PSQL_LOG}" STUB_TRIAL="${trial}" STUB_EVIDENCE="${evidence}" \
    STUB_SINGLE_ROW="${WORK}/single.rows" STUB_CYCLE_CALLS="${CALLS}" STUB_GUARD_DIR="${GUARD_DIR}" \
    bash "${REAL_SCRIPT}" --agents-dir "${AGENTS}" --report "${WORK}/report.json" "$@" ${expect[@]+"${expect[@]}"}
}

# count_calls NEEDLE... — seam calls whose record carries every needle. Needles travel through
# ENVIRON, joined on \x1f: `awk -v` would process their backslashes and a space join would split them.
count_calls() {
  [[ -f "${CALLS}" ]] || {
    printf '0'
    return 0
  }
  local IFS=$'\x1f'
  NEEDLES="$*" awk '
    BEGIN { n = split(ENVIRON["NEEDLES"], want, "\037") }
    { hit = 1; for (i = 1; i <= n; i++) if (index($0, want[i]) == 0) hit = 0; count += hit }
    END { printf "%d", count }
  ' "${CALLS}"
}

is_unchanged() {
  cmp -s -- "${AGENTS}/$1.md" "${WORK}/$1.original"
}

was_flipped() {
  [[ -f "${PSQL_LOG}" ]] && grep -q -- "^flip: .*pid=$1 " "${PSQL_LOG}"
}

dump_state() {
  echo "status=${status} output: ${output}" >&2
  echo "seam calls:" >&2
  cat -- "${CALLS}" >&2 2>&1 || true
  echo "applied log:" >&2
  cat -- "${APPLIED_LOG}" >&2 2>&1 || true
}

@test "single: a guarded proposal is refused with its own exit, names the parked rows and the Reject way out, and touches nothing" {
  single_row 201 probe-a "$(landing_diff probe-a)" >"${WORK}/single.rows"
  answer_guard 1 0 "$(guarded_verdict 201 '[]')"
  run_apply --proposal-id 201

  [[ "${status}" -eq 18 ]] || {
    dump_state
    return 1
  }
  [[ "${output}" == *"5120:rejected"* && "${output}" == *"Reject"* ]] || {
    echo "the refusal names neither the parked rows nor the Reject action" >&2
    dump_state
    return 1
  }
  is_unchanged probe-a && ! was_flipped 201 || {
    dump_state
    return 1
  }
  [[ "$(count_calls --reject-parked)" -eq 0 ]] || {
    echo "single mode must never pass --reject-parked (a refusal is not a human rejection)" >&2
    dump_state
    return 1
  }
}

@test "a guard mode that exits non-zero applies nothing, exits 17, names the interpreter, and lands an abort row" {
  single_row 201 probe-a "$(landing_diff probe-a)" >"${WORK}/single.rows"
  answer_guard 1 8 ""
  run_apply --proposal-id 201

  [[ "${status}" -eq 17 ]] || {
    dump_state
    return 1
  }
  is_unchanged probe-a && ! was_flipped 201 || {
    echo "a failed guard read let a row apply" >&2
    dump_state
    return 1
  }
  [[ "${output}" == *"interpreter="* ]] || {
    dump_state
    return 1
  }
  grep '"status":"abort"' "${APPLIED_LOG}" | grep '"reason":"parked_guard_failed"' | grep -q '"exit_code":17' || {
    echo "the guard failure left no durable abort row" >&2
    dump_state
    return 1
  }
}

@test "a guard mode that exits 0 without exactly one verdict is a failure, never 'nothing guarded'" {
  single_row 201 probe-a "$(landing_diff probe-a)" >"${WORK}/single.rows"
  # empty stdout (the update-pause gate's clean exit) · not JSON · a key missing · two verdict lines
  local -a replies=("" "not a verdict" '{"guarded": []}' "${NO_GUARD}"$'\n'"${NO_GUARD}")
  local i
  for i in 0 1 2 3; do
    answer_guard "$((i + 1))" 0 "${replies[i]}"
    run_apply --proposal-id 201
    [[ "${status}" -eq 17 ]] && is_unchanged probe-a && ! was_flipped 201 || {
      echo "reply #${i} (${replies[i]}) was read as a verdict" >&2
      dump_state
      return 1
    }
  done
}

@test "no guarded rows: the selected proposal applies exactly as without the guard" {
  single_row 201 probe-a "$(landing_diff probe-a)" >"${WORK}/single.rows"
  answer_guard 1 0 "${NO_GUARD}"
  run_apply --proposal-id 201

  [[ "${status}" -eq 0 ]] || {
    dump_state
    return 1
  }
  ! is_unchanged probe-a && was_flipped 201 || {
    echo "an empty verdict changed the apply outcome" >&2
    dump_state
    return 1
  }
  ! grep -q '"reason":"parked_pattern"' "${APPLIED_LOG}" || {
    dump_state
    return 1
  }
}

@test "auto-regen: the re-attempt after a regenerate is guarded too" {
  single_row 301 probe-a "$(stale_diff probe-a)" >"${WORK}/single.rows"
  answer_guard 1 0 "${NO_GUARD}"
  answer_guard 2 0 "$(guarded_verdict 301 '[]')"
  run_apply --proposal-id 301 --auto-regen

  [[ "$(count_calls --regenerate-stale)" -eq 1 ]] || {
    echo "the first attempt never reached the regenerate path, so the re-attempt is untested" >&2
    dump_state
    return 1
  }
  [[ "${status}" -eq 18 && "$(count_calls --parked-pattern-guard)" -eq 2 ]] || {
    echo "the re-attempt ran without its own guard call" >&2
    dump_state
    return 1
  }
  is_unchanged probe-a && ! was_flipped 301 || {
    dump_state
    return 1
  }
}

@test "single: the guard answers before the generation outcome — a guarded non-ok row exits 18, an unguarded one exits 20" {
  single_row 201 probe-a "$(landing_diff probe-a)" pending 'skipped:chronic-timeout-backoff' >"${WORK}/single.rows"
  answer_guard 1 0 "$(guarded_verdict 201 '[]')"
  run_apply --proposal-id 201

  [[ "${status}" -eq 18 ]] || {
    echo "a guarded row with a non-ok outcome must take the guard's more specific refusal" >&2
    dump_state
    return 1
  }

  answer_guard 2 0 "${NO_GUARD}"
  run_apply --proposal-id 201

  [[ "${status}" -eq 20 && "$(count_calls --parked-pattern-guard)" -eq 2 ]] || {
    echo "an unguarded non-ok row must be refused (20) only after its guard call" >&2
    dump_state
    return 1
  }
  is_unchanged probe-a && ! was_flipped 201 && [[ "$(count_calls --reject-parked)" -eq 0 ]] || {
    dump_state
    return 1
  }
}

@test "single: a terminal row exits 8 before the guard is ever asked" {
  single_row 201 probe-a "$(landing_diff probe-a)" reverted >"${WORK}/single.rows"
  run_apply --proposal-id 201

  [[ "${status}" -eq 8 && "$(count_calls --parked-pattern-guard)" -eq 0 ]] || {
    dump_state
    return 1
  }
  is_unchanged probe-a && ! was_flipped 201 || {
    dump_state
    return 1
  }
}

@test "auto-regen: the re-read after a regenerate takes the same lookup branch — a failed query exits 21" {
  single_row 301 probe-a "$(stale_diff probe-a)" >"${WORK}/single.rows"
  printf '2\n' >"${WORK}/single.rows.2.rc"
  answer_guard 1 0 "${NO_GUARD}"
  run_apply --proposal-id 301 --auto-regen

  [[ "$(count_calls --regenerate-stale)" -eq 1 ]] || {
    echo "the first attempt never reached the regenerate path, so the re-read is untested" >&2
    dump_state
    return 1
  }
  [[ "${status}" -eq 21 && "$(count_calls --parked-pattern-guard)" -eq 1 ]] || {
    echo "a failed re-read must exit 21, never read as a row that still would not land" >&2
    dump_state
    return 1
  }
  is_unchanged probe-a && ! was_flipped 301 || {
    dump_state
    return 1
  }
}

@test "auto-regen: a re-read row whose generation outcome is not ok exits 20 after its own guard call" {
  single_row 301 probe-a "$(stale_diff probe-a)" >"${WORK}/single.rows"
  single_row 301 probe-a "$(landing_diff probe-a)" pending 'skipped:transient' >"${WORK}/single.rows.2"
  answer_guard 1 0 "${NO_GUARD}"
  answer_guard 2 0 "${NO_GUARD}"
  # the operator's row: a regenerate stores another diff, which no graduation call names
  AUTOAGENT_APPROVE_TOKEN="$(issue_approve_token "${WORK}/home/.glass-atrium" 301)" \
    STUB_TRIAL=none run_apply --proposal-id 301 --auto-regen --actor monitor-user

  [[ "${status}" -eq 20 && "$(count_calls --regenerate-stale)" -eq 1 \
    && "$(count_calls --parked-pattern-guard)" -eq 2 ]] || {
    dump_state
    return 1
  }
  is_unchanged probe-a && ! was_flipped 301 || {
    echo "the re-read row with a non-ok outcome landed" >&2
    dump_state
    return 1
  }
}

@test "dry-run: the guard still answers but never receives the reject flag" {
  single_row 201 probe-a "$(landing_diff probe-a)" >"${WORK}/single.rows"
  answer_guard 1 0 "$(guarded_verdict 201 '[]')"
  run_apply --proposal-id 201 --dry-run

  [[ "${status}" -eq 18 && "$(count_calls --parked-pattern-guard)" -eq 1 ]] || {
    dump_state
    return 1
  }
  [[ "$(count_calls --reject-parked)" -eq 0 ]] || {
    echo "a dry-run passed --reject-parked" >&2
    dump_state
    return 1
  }
}

@test "provenance: the apply flip keeps its verdict instant and stamps the machine actor by default" {
  single_row 204 probe-a "$(landing_diff probe-a)" >"${WORK}/single.rows"
  answer_guard 1 0 "${NO_GUARD}"
  run_apply --proposal-id 204

  [[ "${status}" -eq 0 ]] && was_flipped 204 || {
    dump_state
    return 1
  }
  # The apply flip IS a verdict instant under H8, so it keeps stamping reviewed_at ...
  grep -qF "reviewed_at         = now()," "${PSQL_LOG}" || {
    echo "the apply flip stopped stamping its verdict instant" >&2
    dump_state
    return 1
  }
  # ... and now also names the mover, bound as a psql variable rather than concatenated.
  grep -qF "reviewed_by         = :'actor'," "${PSQL_LOG}" || {
    echo "the apply flip stamps no actor" >&2
    dump_state
    return 1
  }
  grep -q -- "^flip: .*actor=daemon-apply-flip" "${PSQL_LOG}" || {
    echo "the flip did not bind the machine-default actor" >&2
    dump_state
    return 1
  }
}

@test "provenance: --actor carries the operator token into the flip binding" {
  single_row 205 probe-a "$(landing_diff probe-a)" >"${WORK}/single.rows"
  answer_guard 1 0 "${NO_GUARD}"
  # the operator's row: no live trial names it
  AUTOAGENT_APPROVE_TOKEN="$(issue_approve_token "${WORK}/home/.glass-atrium" 205)" \
    STUB_TRIAL=none run_apply --proposal-id 205 --actor monitor-user

  [[ "${status}" -eq 0 ]] && was_flipped 205 || {
    dump_state
    return 1
  }
  grep -q -- "^flip: .*actor=monitor-user" "${PSQL_LOG}" || {
    echo "the approve seam did not carry its actor to the flip" >&2
    dump_state
    return 1
  }
  grep -q -- "^flip: .*actor=daemon-apply-flip" "${PSQL_LOG}" && {
    echo "the machine default overrode the operator token" >&2
    dump_state
    return 1
  }
  return 0
}

@test "provenance: an actor outside the closed token set is a named refusal before any statement" {
  single_row 206 probe-a "$(landing_diff probe-a)" >"${WORK}/single.rows"
  answer_guard 1 0 "${NO_GUARD}"
  run_apply --proposal-id 206 --actor daemon-apply-drain

  # The drain token is a real member of the schema's set but names no verdict, so the flip seam
  # refuses it exactly as it refuses a typo — the set is checked in the shell, never left to the
  # psql binding, which makes a wrong token safe rather than correct.
  [[ "${status}" -eq 24 ]] || {
    echo "expected the named unknown-actor exit 24, got ${status}" >&2
    dump_state
    return 1
  }
  [[ "${output}" == *"unknown review actor daemon-apply-drain"* ]] || {
    echo "the refusal does not name the rejected token: ${output}" >&2
    return 1
  }
  is_unchanged probe-a || {
    echo "the refused run still edited an agent body" >&2
    return 1
  }
  [[ ! -f "${PSQL_LOG}" ]] || {
    echo "the refused run reached psql: $(cat -- "${PSQL_LOG}")" >&2
    return 1
  }
}
