#!/usr/bin/env bats
# daemon-apply-landed-record.bats — the landed record every byte-landing apply writes: the unified diff
# from the transaction's own before-image to the verified target, plus both whole-file sha256 digests.
# Two copies: the applied JSONL row (durable) and core.autoagent_apply_records (queryable, written
# after the status flip). Pins the table preflight (exit 25), the record-failure exit (26), the
# live-trial refusal (27) and the approval-tier refusal (28).
#
# HERMETIC: temp agents tree, temp HOME, a stateful psql stand-in prepended to PATH, and the
# daemon_cycle.py seam pointed at a stand-in. No live PG, no live install, no live agents dir.
#
# Run via: bats autoagent/test/daemon-apply-landed-record.bats

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_SCRIPT="${GA}/autoagent/daemon-apply.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=../../hooks/test/lib/forced-write.bash
source "${GA}/hooks/test/lib/forced-write.bash"
# shellcheck source-path=SCRIPTDIR source=approve-token.bash
source "${GA}/autoagent/test/approve-token.bash"
# shellcheck source-path=SCRIPTDIR source=graduation-expectation.bash
source "${GA}/autoagent/test/graduation-expectation.bash"

BEGIN_MARK='<!-- EDITABLE:BEGIN -->'
END_MARK='<!-- EDITABLE:END -->'
ROW_ID=2763
# A quote inside the label: an inlined value would break or alter the SQL the stand-in receives.
LABEL="probe 'landed' record"
ADDED_LINE='record probe insertion'
# The pre-registered text hash the decision-state stand-in answers beside a trial's state: the
# probe insertion's own canary text (its added line, newline-ended), so a won offset_diff lands.
TRIAL_SHA="$(python3 -c 'import hashlib, sys; print(hashlib.sha256(f"{sys.argv[1]}\n".encode()).hexdigest())' "${ADDED_LINE}")"

setup() {
  [[ -x "${REAL_SCRIPT}" ]] || skip "daemon-apply.sh not executable: ${REAL_SCRIPT}"
  WORK="$(ga_mktemp_dir_resolved -t daemon-apply-record.XXXXXX)"
  STUB="${WORK}/bin"
  AGENTS="${WORK}/agents"
  REPORTS="${WORK}/reports"
  FAKE_HOME="${WORK}/home"
  PG="${WORK}/pg"
  SEAM="${WORK}/daemon_cycle_seam.py"
  mkdir -p "${STUB}" "${AGENTS}" "${REPORTS}" "${FAKE_HOME}" "${PG}"
  printf 'pending' >"${PG}/row-status"
  install_psql_stub "${STUB}"
  build_daemon_cycle_seam "${SEAM}"

  PROBE="${AGENTS}/probe.md"
  {
    printf '%s\n' '---' 'name: probe-agent' '---' '# Probe Agent' '' \
      '## Absolute Rules' '' '- MUST NOT do the dangerous thing' '' \
      '## Goal' "${BEGIN_MARK}"
    local i
    for i in $(seq -w 1 30); do printf 'editable goal line %s\n' "${i}"; done
    printf '%s\n' "${END_MARK}"
  } >"${PROBE}"
  BEFORE="${WORK}/probe.before"
  cp -p -- "${PROBE}" "${BEFORE}"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
  return 0
}

# install_psql_stub DIR — a stateful PG stand-in. Every -v binding of the flip and of the record
# INSERT lands as one file per name (byte-exact, multi-line safe) with the statement text beside it.
# STUB_PROBE answers the table probe (t | f | error); STUB_INSERT=error refuses the INSERT.
# STUB_TRIAL answers the live-trial decision-state read: none (default) = no pre-registration names
# the row, which only the operator applies · error = the read fails · any other value = the answer
# line itself.
# STUB_TIER is the looked-up row's approval tier (default auto; set but empty = an unreadable field).
install_psql_stub() {
  cat >"$1/psql" <<'STUB'
#!/usr/bin/env bash
set -u
pg="${STUB_PG:?stub needs STUB_PG}"
sql="$(cat)"
printf '=== psql\nsql<<<\n%s\n>>>\n' "${sql}" >>"${pg}/psql.log"
row_status="$(cat "${pg}/row-status")"

b64() {
  printf '%s' "$1" | base64 | tr -d '\n'
}

emit_row() {
  printf '%s|%s|%s|%s|%s|%s%s\n' \
    "${STUB_ROW_ID:?}" "${STUB_CYCLE:?}" "$(b64 "${STUB_LABEL:?}")" \
    "$(b64 "${STUB_AGENT:?}")" "$(b64 "${STUB_TARGET:?}")" "${STUB_DIFF_B64:?}" "${1:-}"
}

save_bindings() {
  local out="$1" prev="" arg
  shift
  mkdir -p "${out}"
  printf '%s' "${sql}" >"${out}/__sql"
  for arg in "$@"; do
    if [[ "${prev}" == "-v" && "${arg}" == *=* ]]; then
      printf '%s' "${arg#*=}" >"${out}/${arg%%=*}"
    fi
    prev="${arg}"
  done
}

case "${sql}" in
  *"to_regclass('core.autoagent_apply_records')"*)
    if [[ "${STUB_PROBE:-t}" == "error" ]]; then
      printf 'ERROR:  permission denied for schema core\n' >&2
      exit 2
    fi
    printf '%s\n' "${STUB_PROBE:-t}"
    ;;
  *"INSERT INTO core.autoagent_apply_records"*)
    save_bindings "${pg}/insert" "$@"
    printf 'insert\n' >>"${pg}/inserts"
    if [[ "${STUB_INSERT:-ok}" == "error" ]]; then
      printf 'ERROR:  new row violates check constraint\n' >&2
      exit 3
    fi
    printf '501\n'
    ;;
  *"'applied'::core"*)
    save_bindings "${pg}/flip" "$@"
    printf 'applied' >"${pg}/row-status"
    printf '%s\n' "${STUB_ROW_ID}"
    ;;
  *"id::text = :'pid'"*)
    emit_row "|${row_status}|${STUB_TIER-auto}|ok"
    ;;
  *stale_attempt_count*)
    printf 'incremented\n'
    ;;
  *"json_agg"*)
    # the seal-evidence read of a won trial: the rows a suite sealed, no row, or a failed read
    if [[ "${STUB_EVIDENCE:-[]}" == "error" ]]; then
      printf 'ERROR:  permission denied for table autoagent_trial_ledger\n' >&2
      exit 2
    fi
    printf '%s\n' "${STUB_EVIDENCE:-[]}"
    ;;
  *"core.autoagent_trial_ledger"*)
    case "${STUB_TRIAL:-none}" in
      none) ;;
      error)
        printf 'ERROR:  relation "core.autoagent_trial_ledger" does not exist\n' >&2
        exit 2
        ;;
      *) printf '%s\n' "${STUB_TRIAL}" ;;
    esac
    ;;
  *) : ;;
esac
exit 0
STUB
  chmod +x "$1/psql"
}

# build_daemon_cycle_seam PATH — stand-in for AUTOAGENT_DAEMON_CYCLE_PY: the parked-pattern guard
# reads through psycopg (no psql stub isolates it), so it answers "nothing guarded"; the stale regen
# answers already_applied; every other mode execs the real file.
build_daemon_cycle_seam() {
  local real_literal
  real_literal="$(python3 -c 'import json, sys; print(json.dumps(sys.argv[1]))' "${GA}/autoagent/daemon_cycle.py")"
  cat >"$1" <<PY
import os
import sys

if "--parked-pattern-guard" in sys.argv[1:]:
    sys.stdin.buffer.read()
    sys.stdout.write('{"guarded": [], "rejected": []}\n')
    sys.exit(0)
if "--regenerate-stale" in sys.argv[1:]:
    sys.stdout.write('{"proposal_id": ${ROW_ID}, "action": "already_applied", "preverify_passed": true, "preverify_axes": {}, "reason": "probe"}\n')
    sys.exit(0)
os.execv(sys.executable, [sys.executable, ${real_literal}] + sys.argv[1:])
PY
}

# Pure-addition hunk whose header names line 5, while its context sits at lines 21-22:
# git apply --recount lands it at an offset, so the proposal text is not what landed.
offset_diff() {
  printf '%s\n' '--- a/probe.md' '+++ b/probe.md' '@@ -5,2 +5,3 @@' \
    ' editable goal line 10' "+${ADDED_LINE}" ' editable goal line 11'
}

# offset_diff's added line at another place: it lands, and its canary text is the same.
moved_diff() {
  printf '%s\n' '--- a/probe.md' '+++ b/probe.md' '@@ -5,2 +5,3 @@' \
    ' editable goal line 20' "+${ADDED_LINE}" ' editable goal line 21'
}

# Context lines that are not adjacent in the target: in-region, but git apply rejects the hunk.
stale_diff() {
  printf '%s\n' '--- a/probe.md' '+++ b/probe.md' '@@ -21,2 +21,3 @@' \
    ' editable goal line 10' "+${ADDED_LINE}" ' editable goal line 12'
}

# offset_diff with CR-ended hunk lines: its canary text drops the CR, git apply on a CRLF body keeps it.
cr_hunk_diff() {
  printf '%s\n' '--- a/probe.md' '+++ b/probe.md' '@@ -5,2 +5,3 @@'
  printf '%s\r\n' ' editable goal line 10' "+${ADDED_LINE}" ' editable goal line 11'
}

headerless_diff() {
  printf '%s\n' "+${ADDED_LINE}"
}

# An in-region diff that guts the body past the shrink floor: it lands, verify fails, the
# transaction restores.
gutting_diff() {
  printf '%s\n' '--- a/probe.md' '+++ b/probe.md' '@@ -12,30 +12,2 @@' ' editable goal line 01'
  local i
  for i in $(seq -w 2 29); do printf -- '-editable goal line %s\n' "${i}"; done
  printf '%s\n' ' editable goal line 30'
}

# run_apply DIFF_FN [ARGS...] — the real script, run directly with the stub PATH first, a temp HOME,
# and the re-entry sentinel so no bats-invoked run shells the full suite.
run_apply() {
  local diff_fn="$1" token=""
  shift
  # The operator's runs carry the one-use record the approve route writes; the machine actor's do not.
  [[ " $* " != *" monitor-user "* ]] || token="$(issue_approve_token "${FAKE_HOME}/.glass-atrium" "${ROW_ID}")"
  run env PATH="${STUB}:${PATH}" \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" \
    AUTOAGENT_APPROVE_TOKEN="${token}" \
    GIT_CONFIG_GLOBAL="${FAKE_HOME}/.gitconfig" \
    AUTOAGENT_REMOVAL_LIVE=1 \
    AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    AUTOAGENT_PREFLIGHT_ACTIVE=1 \
    AUTOAGENT_DAEMON_CYCLE_PY="${SEAM}" \
    STUB_PG="${PG}" \
    STUB_ROW_ID="${ROW_ID}" \
    STUB_CYCLE="2026-10-01" \
    STUB_LABEL="${LABEL}" \
    STUB_AGENT="probe" \
    STUB_TARGET="${PROBE}" \
    STUB_DIFF_B64="$("${diff_fn}" | base64 | tr -d '\n')" \
    "${REAL_SCRIPT}" --agents-dir "${AGENTS}" "$@"
}

# run_graduation DIFF_FN [ARGS...] — run_apply as the cycle's graduation calls it: the live-trial read
# answers the won trial that pre-registered the stored diff, and the call names that diff and the
# trial's text hash. The actor is the script's default, the machine actor, unless ARGS name it.
run_graduation() {
  set_graduation_expectation "$("$1" | base64 | tr -d '\n')"
  set_graduation_evidence "${ROW_ID}" probe "${PROBE}" "${FAKE_HOME}/.glass-atrium"
  STUB_TRIAL="${GRADUATION_TRIAL}" STUB_EVIDENCE="${GRADUATION_EVIDENCE}" run_apply "$@" "${GRADUATION_ARGS[@]}"
}

applied_log_path() {
  printf '%s/autoagent-applied-%s.jsonl' "${REPORTS}" "$(date -u +%Y-%m-%d)"
}

# applied_field FIELD — FIELD of the one applied row in today's log; fails unless exactly one exists.
applied_field() {
  python3 - "$(applied_log_path)" "$1" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    rows = [json.loads(line) for line in fh if line.strip()]
applied = [row for row in rows if row.get("status") == "applied"]
if len(applied) != 1:
    sys.exit(f"expected one applied row, found {len(applied)}")
sys.stdout.write(str(applied[0].get(sys.argv[2], "")))
PY
}

applied_row_count() {
  local log
  log="$(applied_log_path)"
  [[ -f "${log}" ]] || {
    printf '0'
    return 0
  }
  grep -c '"status":"applied"' "${log}" || true
}

insert_count() {
  [[ -f "${PG}/inserts" ]] || {
    printf '0'
    return 0
  }
  wc -l <"${PG}/inserts" | tr -d ' '
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | cut -d' ' -f1
  else
    sha256sum -- "$1" | cut -d' ' -f1
  fi
}

# hunks_of — a unified diff from its first @@ line on (the header lines carry names, not content).
hunks_of() {
  sed -n '/^@@/,$p'
}

# has_abort_row EXIT_CODE REASON — one abort row carries both: lib/ga-doctor.sh picks its remedy by reason.
has_abort_row() {
  local log
  log="$(applied_log_path)"
  awk -v code="\"exit_code\":$1," -v reason="\"reason\":\"$2\"" '
    index($0, "\"status\":\"abort\"") && index($0, reason) && index($0, code) { found = 1 }
    END { exit !found }' "${log}"
}

@test "a landed apply records the before-to-after diff and both whole-file digests in the applied row and the database record" {
  run_graduation offset_diff --proposal-id "${ROW_ID}"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(cat "${PG}/row-status")" == "applied" ]] || {
    echo "the status flip did not run: ${output}"
    return 1
  }

  local expected recorded
  expected="$(diff -u "${BEFORE}" "${PROBE}" | hunks_of || true)"
  [[ -n "${expected}" && "${expected}" != "$(offset_diff | hunks_of)" ]] || {
    echo "fixture: the hunk must land at an offset from the proposal text"
    return 1
  }
  recorded="$(applied_field landed_diff)"
  [[ "$(printf '%s\n' "${recorded}" | hunks_of)" == "${expected}" ]] || {
    echo "JSONL diff: ${recorded}"
    return 1
  }
  [[ "$(applied_field before_sha256)" == "$(sha256_of "${BEFORE}")" ]] || return 1
  [[ "$(applied_field after_sha256)" == "$(sha256_of "${PROBE}")" ]] || return 1
  [[ "$(applied_field strategy)" == "recount" ]] || return 1

  [[ "$(insert_count)" -eq 1 ]] || {
    echo "expected one INSERT, got $(insert_count)"
    return 1
  }
  [[ "$(cat "${PG}/insert/diff")" == "${recorded}" ]] || return 1
  [[ "$(cat "${PG}/insert/bsha")" == "$(applied_field before_sha256)" ]] || return 1
  [[ "$(cat "${PG}/insert/asha")" == "$(applied_field after_sha256)" ]] || return 1
  [[ "$(cat "${PG}/insert/at")" == "$(applied_field ts)" ]] || return 1
  [[ "$(cat "${PG}/insert/pid")" == "${ROW_ID}" ]] || return 1
  [[ "$(cat "${PG}/insert/strategy")" == "recount" ]] || return 1
  [[ "$(cat "${PG}/insert/mid")" == "$(applied_field model_id)" ]] || return 1
}

# landing_zone_guard.py imports diff_shape.py: either one started under the package interpreter would
# put one module under two interpreters in one apply.
@test "an apply starts the package interpreter for daemon_cycle.py alone, and the gate files under python3" {
  local wrapper="${WORK}/package-python" starts="${WORK}/package-python-starts"
  cat >"${wrapper}" <<WRAP
#!/usr/bin/env bash
printf '%s\n' "\${1##*/}" >>'${starts}'
exec python3 "\$@"
WRAP
  chmod +x "${wrapper}"
  AUTOAGENT_PYTHON_BIN="${wrapper}" run_apply offset_diff --proposal-id "${ROW_ID}" --actor monitor-user
  [[ "${status}" -eq 0 ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  [[ "$(sort -u "${starts}")" == "${SEAM##*/}" ]] || {
    echo "the package interpreter started: $(sort -u "${starts}")"
    return 1
  }
}

@test "the record statement carries no value: every value reaches psql as a -v binding" {
  run_graduation offset_diff --proposal-id "${ROW_ID}"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ -f "${PG}/insert/__sql" ]] || {
    echo "no record INSERT reached psql: ${output}"
    return 1
  }

  local sql
  sql="$(cat "${PG}/insert/__sql")"
  [[ "${sql}" != *"${ADDED_LINE}"* && "${sql}" != *"landed' record"* && "${sql}" != *"${PROBE}"* ]] || {
    echo "a record value was inlined into the statement: ${sql}"
    return 1
  }
  [[ "$(cat "${PG}/insert/lbl")" == "${LABEL}" && "$(cat "${PG}/insert/tgt")" == "${PROBE}" ]] || return 1
}

@test "an apply that lands no bytes writes no record in either copy" {
  local rows=(
    "header-less fragment rejected before the transaction|headerless_diff"
    "verification failure restored from the before-image|gutting_diff"
  )
  local row name diff_fn
  for row in "${rows[@]}"; do
    name="${row%%|*}"
    diff_fn="${row#*|}"
    cp -p -- "${BEFORE}" "${PROBE}"
    run_apply "${diff_fn}" --proposal-id "${ROW_ID}" --actor monitor-user
    [[ "${status}" -eq 9 ]] || {
      echo "${name}: ${output}"
      return 1
    }
    cmp -s "${PROBE}" "${BEFORE}" || {
      echo "${name}: target changed"
      return 1
    }
    [[ "$(applied_row_count)" -eq 0 && "$(insert_count)" -eq 0 ]] || {
      echo "${name}: a record was written"
      return 1
    }
  done
}

@test "the already-applied regen arm flips the row and writes no record" {
  run_apply stale_diff --proposal-id "${ROW_ID}" --auto-regen --actor monitor-user
  [[ "${status}" -eq 12 ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(cat "${PG}/row-status")" == "applied" ]] || {
    echo "the row was not flipped: ${output}"
    return 1
  }
  [[ "$(applied_row_count)" -eq 0 && "$(insert_count)" -eq 0 ]] || {
    echo "a record was written: ${output}"
    return 1
  }
}

# the record table's migration precedes the ledger's, so an install lacking the record table cannot read
# the ledger either: its single apply keeps exit 25, the abort row and the migration remedy
@test "an install whose record table cannot be confirmed stops a single apply with exit 25 ahead of the live-trial read" {
  local rows=(
    "neither table exists — the migration has not run|f|error"
    "the probe fails, and the ledger read with it|error|error"
  )
  local row name probe trial
  for row in "${rows[@]}"; do
    IFS='|' read -r name probe trial <<<"${row}"
    : >"$(applied_log_path)"
    STUB_PROBE="${probe}" STUB_TRIAL="${trial}" run_apply offset_diff --proposal-id "${ROW_ID}"
    [[ "${status}" -eq 25 ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    [[ "${output}" == *"FATAL"*"core.autoagent_apply_records"*"run the pending monitor migration"* ]] || {
      echo "${name}: ${output}"
      return 1
    }
    has_abort_row 25 apply_record_table_unconfirmed || {
      echo "${name}: no exit-25 apply_record_table_unconfirmed abort row: ${output}"
      return 1
    }
    cmp -s "${PROBE}" "${BEFORE}" || {
      echo "${name}: target changed"
      return 1
    }
    [[ "$(cat "${PG}/row-status")" == "pending" && "$(insert_count)" -eq 0 ]] || {
      echo "${name}: DB written"
      return 1
    }
  done
}

# only the gate's dry-run clause keeps the single source from the probe
@test "a dry run never probes the record table" {
  : >"${PG}/psql.log"
  # absent table → a probe that ran ends the dry run with exit 25
  STUB_PROBE=f run_graduation offset_diff --proposal-id "${ROW_ID}" --dry-run
  [[ "${status}" -eq 0 && "${output}" == *"processed=1"* ]] || {
    echo "the dry run failed or reached no row: ${output}"
    return 1
  }
  run grep -c 'to_regclass' "${PG}/psql.log"
  [[ "${output}" == "0" ]] || {
    echo "the dry run probed the record table (to_regclass lines: ${output})"
    return 1
  }
}

@test "a failed record insert keeps the row applied and the JSONL record, and exits 26" {
  STUB_INSERT=error run_graduation offset_diff --proposal-id "${ROW_ID}"
  [[ "${status}" -eq 26 ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(cat "${PG}/row-status")" == "applied" ]] || {
    echo "the flip did not run: ${output}"
    return 1
  }
  [[ -n "$(applied_field landed_diff)" ]] || return 1
  # trailing space = the token boundary the monitor route's cause parser requires
  [[ "${output}" == *"FATAL"*"apply record NOT written cause=insert_failed "* ]] || {
    echo "${output}"
    return 1
  }
  has_abort_row 26 apply_record_failed || {
    echo "no exit-26 apply_record_failed abort row: ${output}"
    return 1
  }
}

@test "a digest or diff that cannot be computed never blocks the flip, issues no insert, and exits 26" {
  local rows=("truncating hasher|shasum" "diff tool error|diff")
  local row name tool stub_tool
  for row in "${rows[@]}"; do
    name="${row%%|*}"
    tool="${row#*|}"
    stub_tool="${STUB}/${tool}"
    cp -p -- "${BEFORE}" "${PROBE}"
    printf 'pending' >"${PG}/row-status"
    : >"$(applied_log_path)"
    # shellcheck disable=SC2016  # $0 expands inside the written stub, not here
    printf '#!/usr/bin/env bash\n%s\n' 'case "$0" in *shasum) echo "deadbeef  -" ;; *) exit 2 ;; esac' >"${stub_tool}"
    chmod +x "${stub_tool}"
    run_graduation offset_diff --proposal-id "${ROW_ID}"
    if ga_guard_path "${stub_tool}"; then rm -f -- "${stub_tool:?}"; fi
    [[ "${status}" -eq 26 ]] || {
      echo "${name}: ${output}"
      return 1
    }
    [[ "${output}" == *"FATAL"*"apply record NOT written cause=digest_or_diff_missing "* ]] || {
      echo "${name}: ${output}"
      return 1
    }
    [[ "$(cat "${PG}/row-status")" == "applied" ]] || {
      echo "${name}: the flip did not run"
      return 1
    }
    [[ "$(applied_row_count)" -eq 1 && "$(insert_count)" -eq 0 ]] || {
      echo "${name}: ${output}"
      return 1
    }
  done
}

@test "a live trial's decision state picks who may apply its proposal, and a proposal no trial pre-registered applies for the operator alone" {
  # name | trial state | actor | exit | row status after | records written | the leg stderr names
  local rows=(
    "open, the machine actor|open|daemon-apply-flip|27|pending|0|live trial is open"
    "open, the operator|open|monitor-user|27|pending|0|live trial is open"
    "won, the machine actor|won|daemon-apply-flip|0|applied|1|"
    "won, the operator|won|monitor-user|27|pending|0|live trial is won"
    "decided without a win, the machine actor|decided|daemon-apply-flip|27|pending|0|live trial is decided without a win"
    "decided without a win, the operator|decided|monitor-user|27|pending|0|live trial is decided without a win"
    "no pre-registration, the machine actor|none|daemon-apply-flip|27|pending|0|no live trial pre-registered it"
    "no pre-registration, the operator|none|monitor-user|0|applied|1|"
  )
  local row name state actor code row_status records leg answer changed runner
  for row in "${rows[@]}"; do
    IFS='|' read -r name state actor code row_status records leg <<<"${row}"
    answer="none"
    [[ "${state}" == "none" ]] || answer="${state}|${TRIAL_SHA}"
    # the machine actor's call on a won trial is graduation's, which names the row it verified
    runner=run_apply
    [[ "${state}|${actor}" != "won|daemon-apply-flip" ]] || runner=run_graduation
    cp -p -- "${BEFORE}" "${PROBE}"
    printf 'pending' >"${PG}/row-status"
    : >"${PG}/inserts"
    : >"$(applied_log_path)"
    STUB_TRIAL="${answer}" "${runner}" offset_diff --proposal-id "${ROW_ID}" --actor "${actor}"
    [[ "${status}" -eq "${code}" && "${output}" == *"${leg}"* ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    changed=1
    if cmp -s "${PROBE}" "${BEFORE}"; then changed=0; fi
    [[ "${changed}" -eq "${records}" ]] || {
      echo "${name}: target changed=${changed}: ${output}"
      return 1
    }
    [[ "$(cat "${PG}/row-status")" == "${row_status}" && "$(insert_count)" -eq "${records}" ]] || {
      echo "${name}: row $(cat "${PG}/row-status"), records $(insert_count): ${output}"
      return 1
    }
  done
}

# The cycle stores an auto row pending only beside its pre-registration, and calls the apply as the
# machine actor only for a won trial: an auto row no trial names reaches the apply through the
# operator's approval alone, on every flag the single path takes.
@test "an auto proposal no live trial pre-registered is refused to the machine actor on every single-path flag, and applies for the operator" {
  # name | flags | exit | row status after | records written | target changed
  local rows=(
    "the default actor||27|pending|0|0"
    "the machine actor named|--actor daemon-apply-flip|27|pending|0|0"
    "the default actor, a dry run|--dry-run|27|pending|0|0"
    "the default actor, the regenerating path|--auto-regen|27|pending|0|0"
    "the operator|--actor monitor-user|0|applied|1|1"
    "the operator, a dry run|--actor monitor-user --dry-run|0|pending|0|0"
  )
  local row name flags code row_status records landed changed args
  for row in "${rows[@]}"; do
    IFS='|' read -r name flags code row_status records landed <<<"${row}"
    cp -p -- "${BEFORE}" "${PROBE}"
    printf 'pending' >"${PG}/row-status"
    : >"${PG}/inserts"
    : >"${PG}/psql.log"
    : >"$(applied_log_path)"
    args=()
    IFS=' ' read -r -a args <<<"${flags}"
    STUB_TRIAL=none run_apply offset_diff --proposal-id "${ROW_ID}" ${args[@]+"${args[@]}"}
    [[ "${status}" -eq "${code}" ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    if [[ "${code}" -eq 27 ]]; then
      [[ "${output}" == *"REFUSED proposal id=${ROW_ID} actor=daemon-apply-flip — no live trial pre-registered it"*"; nothing applied, row left as it was"* ]] || {
        echo "${name}: refusal line: ${output}"
        return 1
      }
      # refused at the selection: no flip, no stale count, no record statement reached the database
      if grep -q -e "'applied'::core" -e 'stale_attempt_count' -e 'INSERT INTO core.autoagent_apply_records' "${PG}/psql.log"; then
        echo "${name}: a writing statement reached psql: $(cat "${PG}/psql.log")"
        return 1
      fi
      [[ "$(applied_row_count)" -eq 0 && ! -s "$(applied_log_path)" ]] || {
        echo "${name}: the applied log holds a row: $(cat "$(applied_log_path)")"
        return 1
      }
    fi
    changed=1
    if cmp -s "${PROBE}" "${BEFORE}"; then changed=0; fi
    [[ "${changed}" -eq "${landed}" ]] || {
      echo "${name}: target changed=${changed}: ${output}"
      return 1
    }
    [[ "$(cat "${PG}/row-status")" == "${row_status}" && "$(insert_count)" -eq "${records}" ]] || {
      echo "${name}: row $(cat "${PG}/row-status"), records $(insert_count): ${output}"
      return 1
    }
  done
}

@test "a proposal whose tier is not auto applies only for the operator, and an unreadable tier for nobody" {
  # name | approval tier | actor | exit | row status after | records written | the refusal stderr names
  local rows=(
    "user tier, the machine actor|user|daemon-apply-flip|28|pending|0|its approval tier is user, not auto; only monitor-user applies it"
    "user tier, the operator|user|monitor-user|0|applied|1|"
    "llm tier, the machine actor|llm|daemon-apply-flip|28|pending|0|its approval tier is llm, not auto; only monitor-user applies it"
    "llm tier, the operator|llm|monitor-user|0|applied|1|"
    "unreadable tier, the machine actor||daemon-apply-flip|28|pending|0|its approval tier could not be read"
    "unreadable tier, the operator||monitor-user|28|pending|0|its approval tier could not be read"
  )
  local row name tier actor code row_status records leg changed stored_status stored_records
  for row in "${rows[@]}"; do
    IFS='|' read -r name tier actor code row_status records leg <<<"${row}"
    cp -p -- "${BEFORE}" "${PROBE}"
    printf 'pending' >"${PG}/row-status"
    : >"${PG}/inserts"
    : >"$(applied_log_path)"
    STUB_TIER="${tier}" run_apply offset_diff --proposal-id "${ROW_ID}" --actor "${actor}"
    [[ "${status}" -eq "${code}" && "${output}" == *"${leg}"* ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    [[ "${code}" -eq 0 || "${output}" == *"REFUSED proposal id=${ROW_ID} actor=${actor} — "*"; nothing applied, row left as it was"* ]] || {
      echo "${name}: refusal line: ${output}"
      return 1
    }
    changed=1
    if cmp -s "${PROBE}" "${BEFORE}"; then changed=0; fi
    [[ "${changed}" -eq "${records}" ]] || {
      echo "${name}: target changed=${changed}: ${output}"
      return 1
    }
    stored_status="$(cat "${PG}/row-status")"
    stored_records="$(insert_count)"
    [[ "${stored_status}" == "${row_status}" && "${stored_records}" -eq "${records}" ]] || {
      echo "${name}: row ${stored_status}, records ${stored_records}: ${output}"
      return 1
    }
  done
}

@test "a live-trial decision state that cannot be read applies nothing and exits 27, never read as no trial" {
  local rows=("the read fails|error" "the answer is no state line|held")
  local row name answer
  for row in "${rows[@]}"; do
    name="${row%%|*}"
    answer="${row#*|}"
    STUB_TRIAL="${answer}" run_apply offset_diff --proposal-id "${ROW_ID}"
    [[ "${status}" -eq 27 && "${output}" == *"FATAL"*"decision state could not be read"* ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    cmp -s "${PROBE}" "${BEFORE}" || {
      echo "${name}: target changed"
      return 1
    }
    [[ "$(cat "${PG}/row-status")" == "pending" && "$(insert_count)" -eq 0 ]] || {
      echo "${name}: DB written"
      return 1
    }
  done
}

# The approve route's own argv under the forced-interrupt harness: a late child kept through exec, the
# stderr pipe full → on bash 3.2 its SIGCHLD interrupts a blocked builtin write in the script's shell.
@test "a live-trial refusal keeps exit 27 when a child's exit interrupts its blocked stderr line" {
  # name | decision-state answer kind | the refusal text
  local rows=(
    "an open trial, the approve route|open|live trial is open"
    "a decision state that is no state line, the approve route|held|decision state could not be read"
  )
  local wrapper="${WORK}/approve-route.sh" row name kind needle answer rest
  printf 'exec /bin/bash %q --agents-dir %q --proposal-id %q --auto-regen --actor monitor-user\n' \
    "${REAL_SCRIPT}" "${AGENTS}" "${ROW_ID}" >"${wrapper}"
  for row in "${rows[@]}"; do
    IFS='|' read -r name kind needle <<<"${row}"
    answer="${kind}"
    [[ "${kind}" == "held" ]] || answer="${kind}|${TRIAL_SHA}"
    : >"${WORK}/other"
    run --separate-stderr env PATH="${STUB}:${PATH}" \
      HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" \
      AUTOAGENT_APPROVE_TOKEN="$(issue_approve_token "${FAKE_HOME}/.glass-atrium" "${ROW_ID}")" \
      GIT_CONFIG_GLOBAL="${FAKE_HOME}/.gitconfig" \
      AUTOAGENT_REMOVAL_LIVE=1 AUTOAGENT_REPORTS_DIR="${REPORTS}" AUTOAGENT_PREFLIGHT_ACTIVE=1 \
      AUTOAGENT_DAEMON_CYCLE_PY="${SEAM}" STUB_PG="${PG}" STUB_ROW_ID="${ROW_ID}" \
      STUB_CYCLE="2026-10-01" STUB_LABEL="${LABEL}" STUB_AGENT="probe" STUB_TARGET="${PROBE}" \
      STUB_DIFF_B64="$(offset_diff | base64 | tr -d '\n')" STUB_TRIAL="${answer}" \
      python3 -c "${FORCED_HARNESS_PY}" "${wrapper}" /dev/null "${WORK}/other" stderr
    rest="${output#*"${needle}"}"
    [[ "${status}" -eq 27 && "${output}" == *"${needle}"* && "${rest}" != *"${needle}"* ]] || {
      echo "${name}: exit ${status}: ${output} ${stderr}"
      return 1
    }
    cmp -s "${PROBE}" "${BEFORE}" || {
      echo "${name}: target changed"
      return 1
    }
    [[ "$(cat "${PG}/row-status")" == "pending" && "$(insert_count)" -eq 0 ]] || {
      echo "${name}: row $(cat "${PG}/row-status"), records $(insert_count)"
      return 1
    }
  done
}

@test "a graduation call on a won row still pending binds the machine actor onto the flip and writes one record" {
  run_graduation offset_diff --proposal-id "${ROW_ID}" --actor daemon-apply-flip
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(cat "${PG}/flip/actor")" == "daemon-apply-flip" && "$(insert_count)" -eq 1 ]] || {
    echo "flip actor $(cat "${PG}/flip/actor"), records $(insert_count): ${output}"
    return 1
  }
}

# Graduation names the row it verified. The decision-state read answers any ledger row, so a won
# answer alone never lands a proposal: the machine actor's call has to name the diff and text hash.
@test "a machine-actor call on a won trial that names no verified row is refused on every single-path flag" {
  # name | flags
  local rows=(
    "the default actor|"
    "the machine actor named|--actor daemon-apply-flip"
    "the default actor, a dry run|--dry-run"
    "the default actor, the regenerating path|--auto-regen"
  )
  local row name flags args
  for row in "${rows[@]}"; do
    IFS='|' read -r name flags <<<"${row}"
    : >"${PG}/psql.log"
    : >"$(applied_log_path)"
    args=()
    IFS=' ' read -r -a args <<<"${flags}"
    STUB_TRIAL="won|${TRIAL_SHA}" run_apply offset_diff --proposal-id "${ROW_ID}" ${args[@]+"${args[@]}"}
    [[ "${status}" -eq 29 && "${output}" == *"REFUSED proposal id=${ROW_ID} actor=daemon-apply-flip — its live trial is won and the call names no verified row"*"; nothing applied, row left as it was"* ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    if grep -q -e "'applied'::core" -e 'stale_attempt_count' -e 'INSERT INTO core.autoagent_apply_records' "${PG}/psql.log"; then
      echo "${name}: a writing statement reached psql: $(cat "${PG}/psql.log")"
      return 1
    fi
    cmp -s "${PROBE}" "${BEFORE}" && [[ ! -s "$(applied_log_path)" ]] || {
      echo "${name}: the target changed or the applied log holds a row: ${output}"
      return 1
    }
    [[ "$(cat "${PG}/row-status")" == "pending" && "$(insert_count)" -eq 0 ]] || {
      echo "${name}: row $(cat "${PG}/row-status"), records $(insert_count): ${output}"
      return 1
    }
  done
}

# The other legs of that refusal, on a call that does name its verified row, over the evidence the
# daemon sealed for it: the trial's text hash is another one, no live trial names the row any more,
# and the stored diff puts the same text elsewhere (every text check passes it; only its hash tells).
@test "a graduation call whose trial answers another text hash or no trial, or whose row holds another diff, is refused before any write" {
  local other_sha
  other_sha="$(printf 'another canary text\n' | python3 -I -S -c 'import hashlib, sys; print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())')"
  set_graduation_expectation "$(offset_diff | base64 | tr -d '\n')"
  set_graduation_evidence "${ROW_ID}" probe "${PROBE}" "${FAKE_HOME}/.glass-atrium"
  # name | the decision-state answer | the stored diff | the refusal
  local rows=(
    "a won trial with another text hash|won|${other_sha}|offset_diff|its trial's canary text hash is not the verified ${TRIAL_SHA}"
    "no live trial names the row|none||offset_diff|no live trial names it now"
    "the stored diff adds the same text elsewhere|won|${TRIAL_SHA}|moved_diff|its stored diff is not the verified diff (sha256 ${GRADUATION_DIFF_SHA})"
  )
  local row name state sha diff_fn refusal answer
  for row in "${rows[@]}"; do
    IFS='|' read -r name state sha diff_fn refusal <<<"${row}"
    answer="${state}"
    [[ "${state}" == "none" ]] || answer="${state}|${sha}"
    : >"${PG}/psql.log"
    : >"$(applied_log_path)"
    STUB_TRIAL="${answer}" STUB_EVIDENCE="${GRADUATION_EVIDENCE}" \
      run_apply "${diff_fn}" --proposal-id "${ROW_ID}" "${GRADUATION_ARGS[@]}"
    [[ "${status}" -eq 29 && "${output}" == *"REFUSED proposal id=${ROW_ID} actor=daemon-apply-flip — ${refusal}; nothing applied, row left as it was"* ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    if grep -q -e "'applied'::core" -e 'stale_attempt_count' -e 'INSERT INTO core.autoagent_apply_records' "${PG}/psql.log"; then
      echo "${name}: a writing statement reached psql: $(cat "${PG}/psql.log")"
      return 1
    fi
    cmp -s "${PROBE}" "${BEFORE}" && [[ ! -s "$(applied_log_path)" ]] || {
      echo "${name}: the target changed or the applied log holds a row: ${output}"
      return 1
    }
    [[ "$(cat "${PG}/row-status")" == "pending" && "$(insert_count)" -eq 0 ]] || {
      echo "${name}: row $(cat "${PG}/row-status"), records $(insert_count): ${output}"
      return 1
    }
  done
}

# get_altered_evidence KIND — GRADUATION_EVIDENCE with one thing changed after it was sealed.
get_altered_evidence() {
  python3 -I -S -c '
import json, sys
rows = json.loads(sys.argv[2])
row = rows[0]
kind = sys.argv[1]
if kind == "two":
    rows.append(row)
elif kind == "metric":
    row["preregistration"]["metric_key"] = "another-metric"
elif kind == "agent":
    row["agent"] = "another-agent"
elif kind == "win-mac":
    mac = row["decision"]["win"]["provenance"]["mac"]
    row["decision"]["win"]["provenance"]["mac"] = ("0" if mac[0] != "0" else "1") + mac[1:]
elif kind == "no-win":
    row["decision"] = {"loss": {}}
print(json.dumps(rows))' "$1" "${GRADUATION_EVIDENCE}"
}

# The expectation flags are the caller's word, so the apply verifies the won trial's rows itself:
# each row below is a call that names the stored diff and the trial's text hash correctly, over
# trial rows the daemon did not seal that way.
@test "a graduation call over trial rows the daemon key does not verify is refused before any write" {
  local diff_b64 sealed other_key_root="${FAKE_HOME}/other-root"
  diff_b64="$(offset_diff | base64 | tr -d '\n')"
  set_graduation_expectation "${diff_b64}"
  set_graduation_evidence "${ROW_ID}" probe "${PROBE}" "${FAKE_HOME}/.glass-atrium"
  sealed="${GRADUATION_EVIDENCE}"
  # name | evidence builder | the refusal
  local rows=(
    "no pre-registration with a decision|printf []|its won trial does not verify under the daemon key: not exactly one pre-registration with a decision names it"
    "two pre-registrations name the proposal|get_altered_evidence two|its won trial does not verify under the daemon key: not exactly one pre-registration with a decision names it"
    "an answer that is no JSON|printf won|its won trial does not verify under the daemon key: not exactly one pre-registration with a decision names it"
    "a pre-registration field changed after sealing|get_altered_evidence metric|its won trial does not verify under the daemon key: its pre-registration's provenance does not verify under the daemon key"
    "the row's agent changed after sealing|get_altered_evidence agent|its won trial does not verify under the daemon key: its pre-registration's provenance does not verify under the daemon key"
    "the win's seal changed|get_altered_evidence win-mac|its won trial does not verify under the daemon key: its win carries no provenance the daemon sealed"
    "a decision that holds no sealed win|get_altered_evidence no-win|its won trial does not verify under the daemon key: its win carries no provenance the daemon sealed"
    "rows sealed for another proposal's trial|seal_for_other_proposal|its won trial does not verify under the daemon key: its pre-registration names another trial key"
    "rows sealed under another key|seal_under_other_key|its won trial does not verify under the daemon key: its pre-registration's provenance does not verify under the daemon key"
    "a trial that sealed another target|seal_other_target|its target is not the target its trial sealed (elsewhere.md)"
    "a trial that sealed another agent|seal_other_agent|its agent is not the agent its trial sealed (another-agent)"
    "a trial that sealed another diff|seal_other_diff|its trial sealed another diff or canary text than the call names"
    "a seal read that fails|printf error|its won trial's rows could not be read for verification"
  )
  seal_for_other_proposal() {
    set_graduation_evidence "$((ROW_ID + 1))" probe "${PROBE}" "${FAKE_HOME}/.glass-atrium"
    printf '%s' "${GRADUATION_EVIDENCE}"
  }
  seal_under_other_key() {
    set_graduation_evidence "${ROW_ID}" probe "${PROBE}" "${other_key_root}"
    printf '%s' "${GRADUATION_EVIDENCE}"
  }
  seal_other_target() {
    set_graduation_evidence "${ROW_ID}" probe "${AGENTS}/elsewhere.md" "${FAKE_HOME}/.glass-atrium"
    printf '%s' "${GRADUATION_EVIDENCE}"
  }
  seal_other_agent() {
    set_graduation_evidence "${ROW_ID}" another-agent "${PROBE}" "${FAKE_HOME}/.glass-atrium"
    printf '%s' "${GRADUATION_EVIDENCE}"
  }
  seal_other_diff() {
    GRADUATION_DIFF_SHA="${TRIAL_SHA}" set_graduation_evidence "${ROW_ID}" probe "${PROBE}" "${FAKE_HOME}/.glass-atrium"
    printf '%s' "${GRADUATION_EVIDENCE}"
  }
  local row name builder refusal evidence args
  for row in "${rows[@]}"; do
    IFS='|' read -r name builder refusal <<<"${row}"
    GRADUATION_EVIDENCE="${sealed}"
    args=()
    IFS=' ' read -r -a args <<<"${builder}"
    evidence="$("${args[@]}")"
    : >"${PG}/psql.log"
    : >"$(applied_log_path)"
    STUB_TRIAL="${GRADUATION_TRIAL}" STUB_EVIDENCE="${evidence}" \
      run_apply offset_diff --proposal-id "${ROW_ID}" "${GRADUATION_ARGS[@]}"
    [[ "${status}" -eq 29 && "${output}" == *"REFUSED proposal id=${ROW_ID} actor=daemon-apply-flip — ${refusal}; nothing applied, row left as it was"* ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    if grep -q -e "'applied'::core" -e 'stale_attempt_count' -e 'INSERT INTO core.autoagent_apply_records' "${PG}/psql.log"; then
      echo "${name}: a writing statement reached psql: $(cat "${PG}/psql.log")"
      return 1
    fi
    cmp -s "${PROBE}" "${BEFORE}" && [[ ! -s "$(applied_log_path)" ]] || {
      echo "${name}: the target changed or the applied log holds a row: ${output}"
      return 1
    }
    [[ "$(cat "${PG}/row-status")" == "pending" && "$(insert_count)" -eq 0 ]] || {
      echo "${name}: row $(cat "${PG}/row-status"), records $(insert_count): ${output}"
      return 1
    }
  done
}

# A key that is absent verifies nothing: the same sealed rows are refused once the key is gone.
@test "a graduation call is refused when the daemon key cannot be read" {
  set_graduation_expectation "$(offset_diff | base64 | tr -d '\n')"
  set_graduation_evidence "${ROW_ID}" probe "${PROBE}" "${FAKE_HOME}/.glass-atrium"
  mv "${FAKE_HOME}/.glass-atrium/secrets/autoagent-signing.key" "${FAKE_HOME}/held.key"
  STUB_TRIAL="${GRADUATION_TRIAL}" STUB_EVIDENCE="${GRADUATION_EVIDENCE}" \
    run_apply offset_diff --proposal-id "${ROW_ID}" "${GRADUATION_ARGS[@]}"
  [[ "${status}" -eq 29 && "${output}" == *"its pre-registration's provenance does not verify under the daemon key; nothing applied, row left as it was"* ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  cmp -s "${PROBE}" "${BEFORE}" && [[ "$(cat "${PG}/row-status")" == "pending" && "$(insert_count)" -eq 0 ]] || {
    echo "the target or the row changed: ${output}"
    return 1
  }
}

@test "a graduation whose landed lines are not its pre-registered text applies nothing and counts one stale attempt" {
  # name | body builder | diff
  local rows=(
    "CR-ended hunk on a body turned CRLF mid-trial: the added line keeps a CR its text never held|build_crlf_body|cr_hunk_diff"
    "autocrlf write: the stored diff's added line hashes to the text, but every line lands rewritten CRLF, the added one included|build_autocrlf_write|offset_diff"
  )
  local row name body_fn diff_fn pristine="${WORK}/probe.pristine"
  cp -p -- "${BEFORE}" "${pristine}"
  for row in "${rows[@]}"; do
    IFS='|' read -r name body_fn diff_fn <<<"${row}"
    cp -p -- "${pristine}" "${BEFORE}"
    printf 'pending' >"${PG}/row-status"
    : >"${PG}/psql.log"
    : >"${FAKE_HOME}/.gitconfig"
    "${body_fn}"
    run_graduation "${diff_fn}" --proposal-id "${ROW_ID}" --actor daemon-apply-flip
    [[ "${status}" -eq 9 && "${output}" == *"trialled_text_mismatch"* ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    cmp -s "${PROBE}" "${BEFORE}" || {
      echo "${name}: target changed: ${output}"
      return 1
    }
    [[ "$(cat "${PG}/row-status")" == "pending" && "$(insert_count)" -eq 0 ]] \
      && grep -q 'stale_attempt_count' "${PG}/psql.log" || {
      echo "${name}: row $(cat "${PG}/row-status"), records $(insert_count), stale attempt counted: no: ${output}"
      return 1
    }
  done
}

# The probe body turned CRLF: the CR-ended hunk now lands.
build_crlf_body() {
  awk '{ printf "%s\r\n", $0 }' "${BEFORE}" >"${PROBE}"
  cp -p -- "${PROBE}" "${BEFORE}"
}

# A frontmatter-less probe body (the rules-file class, where no first-line check sees a CR) applied
# under the user's core.autocrlf: git apply's write converts every line, not only the added one.
build_autocrlf_write() {
  sed '1,3d' "${BEFORE}" >"${PROBE}"
  cp -p -- "${PROBE}" "${BEFORE}"
  printf '[core]\n\tautocrlf = true\n' >"${FAKE_HOME}/.gitconfig"
}
