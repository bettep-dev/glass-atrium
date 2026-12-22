#!/usr/bin/env bats
# Category-3 conversion suite (silent-fail absorption triage) — pins the
# reporting-channel family in wiki-daily-compile.sh:
# a failed PG daemon-run report must surface on stderr AND land a durable record
# on the pg-report-drops sink (AC-2), while never changing the caller's exit
# contract (AC-3). Every assertion here fails against the pre-conversion `|| true`
# shape, which exits clean and writes no marker.
# Hermetic: unit tests source the real sink lib and awk-extract the writer function
# into a shim; full-flow tests copy wiki-daily-compile.sh + its libs into a
# sandbox with a PG helper stub, HOME/GA_DATA_ROOT/WIKI_ROOT all inside the
# sandbox. No live install, PG connection, or real log is touched.
#
# Stub vs REAL helper: the stub models the helper's failure contract (exit 4 =
# pg-write failure after retry) and stays where the subject under test is the
# wrapper. The `REAL helper` cases below run the production
# _pg_dual_write_daemon.py itself against a forced precondition failure, so the
# sink contract is pinned to the shipped exit codes rather than to a fixture's
# — the exit-0-always helper this suite once paired with made every stub-based
# assertion vacuous in production.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
WIKI_SCRIPT="${GA}/scripts/wiki-daily-compile.sh"
CONFIG_LIB="${GA}/scripts/lib/atrium-config.sh"
SINK_LIB="${GA}/scripts/lib/pg-report-drop.sh"
ENVELOPE_LIB="${GA}/scripts/lib/wiki-envelope.sh"
REAL_PG_HELPER="${GA}/scripts/_pg_dual_write_daemon.py"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${WIKI_SCRIPT}" ]] || skip "wiki-daily-compile.sh not found: ${WIKI_SCRIPT}"
  WORK="$(mktemp -d -t absorption-conv-bats.XXXXXX)"
  export GA_DATA_ROOT="${WORK}/ga-data"
  DROP_LOG="${GA_DATA_ROOT}/data/pg-report-drops.log"
}

teardown() {
  if [[ -n "${WORK:-}" && -d "${WORK}" ]]; then
    chmod -R u+w "${WORK}" 2>/dev/null || true
  fi
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Extract one top-level writer function (declaration line → first column-0 brace)
# on top of the real sink lib, into a sourceable shim. The donor's own PG_DROP_TAG
# binding goes first, ahead of the source, as the sink lib requires.
extract_sink_shim() {
  local fn_name="$1" shim="$2"
  grep -m1 '^PG_DROP_TAG=' "${WIKI_SCRIPT}" >"${shim}"
  printf '. "%s"\n' "${SINK_LIB}" >>"${shim}"
  awk -v fn="${fn_name}" '
    $0 == fn "() {" { capture = 1 }
    capture { print }
    capture && /^\}/ { exit }
  ' "${WIKI_SCRIPT}" >>"${shim}"
  grep -q "^${fn_name}() {" "${shim}" || skip "function extraction failed: ${fn_name}"
}

# PG helper stub that always fails with the helper's named pg-write-failure code
# — the forced-failure fixture behind the wrapper-level AC-2/AC-3 cases.
make_failing_pg_helper() {
  local dest="$1"
  cat >"${dest}" <<'PY'
#!/usr/bin/env python3
import sys
sys.stderr.write("forced PG failure fixture\n")
sys.exit(4)
PY
  chmod +x "${dest}"
}

# The production helper itself, run against a forced precondition failure.
make_real_pg_helper() {
  cp "${REAL_PG_HELPER}" "${PG_HELPER}"
  chmod +x "${PG_HELPER}"
}

# Drive the real helper down the connect-failure path: the "dbname=glass_atrium"
# conninfo leaves host unset, so libpq consults PGHOST — a nonexistent socket dir
# fails deterministically for every user, with no DB anywhere in reach. PGHOSTADDR or PGSERVICE
# would route libpq past PGHOST, so neither may survive into the helper.
force_pg_unreachable() {
  unset PGHOSTADDR PGSERVICE
  export PGHOST="${WORK}/nonexistent-pg-socket-dir"
}

# Drive the real helper down the psycopg-absent path: a PYTHONPATH-prepended
# package whose import always raises shadows any installed psycopg. Needs no DB
# and no psycopg, so this case pins the sink chain to the production helper on
# every machine.
force_psycopg_absent() {
  mkdir -p "${WORK}/pyshim/psycopg"
  printf 'raise ImportError("shim")\n' >"${WORK}/pyshim/psycopg/__init__.py"
  export PYTHONPATH="${WORK}/pyshim${PYTHONPATH:+:${PYTHONPATH}}"
}

require_psycopg() {
  python3 -c "import psycopg" 2>/dev/null ||
    skip "psycopg absent — the CLI takes the exit-5 branch before any DB path"
}

# PG helper stub that always succeeds and records the delivered envelope beside
# itself — a landed report is then observable without a PG connection.
make_healthy_pg_helper() {
  local dest="$1"
  cat >"${dest}" <<'PY'
#!/usr/bin/env python3
import os
import sys

record = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pg-report.jsonl")
with open(record, "a", encoding="utf-8") as fh:
    fh.write(sys.stdin.read())
PY
  chmod +x "${dest}"
}

# The skip-branch run record the compile script delivers, exported for the shim's caller.
set_report_globals() {
  export LOG_FILE="${WORK}/run.log"
  export PG_HELPER="${WORK}/_pg_dual_write_daemon.py"
  export ENVELOPE='{"op":"write_daemon_run","args":{"daemon_name":"wiki","run_date":"2026-06-10","started_at":"2026-06-10T00:00:00Z","ended_at":"2026-06-10T00:01:00Z","status":"ok","compiled_count":0,"compiled_total":0,"notes":"wiki-daily-compile skipped: no unprocessed files"}}'
  make_failing_pg_helper "${PG_HELPER}"
}

# ---- REAL helper: the sink contract pinned to the shipped exit codes ----

@test "REAL helper psycopg-absent: the chain fires and the drop record pins exit=5" {
  extract_sink_shim pg_write_report "${WORK}/shim.sh"
  set_report_globals
  make_real_pg_helper
  force_psycopg_absent
  run bash -c "set -Eeuo pipefail; source '${WORK}/shim.sh'; pg_write_report no-unprocessed-skip \"\${ENVELOPE}\"; echo REACHED"
  [ "$status" -eq 0 ] || { echo "${output}"; return 1; }
  # AC-3: the primary work still completes under set -e
  [[ "$output" == *"REACHED"* ]] || { echo "${output}"; return 1; }
  [[ "$output" == *"WARN: PG daemon-run report failed (site=no-unprocessed-skip, exit=5)"* ]] || { echo "${output}"; return 1; }
  grep -q 'PG_REPORT_DROP site=no-unprocessed-skip exit=5' "${DROP_LOG}"
  # The helper's own diagnostic lands in LOG_FILE — the WARN above is the
  # separate stderr channel, not that redirected line.
  grep -q 'import_error' "${LOG_FILE}"
}

@test "REAL helper pg-unreachable: the chain fires and the drop record pins exit=4" {
  require_psycopg
  extract_sink_shim pg_write_report "${WORK}/shim.sh"
  set_report_globals
  make_real_pg_helper
  force_pg_unreachable
  run bash -c "set -Eeuo pipefail; source '${WORK}/shim.sh'; pg_write_report no-unprocessed-skip \"\${ENVELOPE}\"; echo REACHED"
  [ "$status" -eq 0 ] || { echo "${output}"; return 1; }
  [[ "$output" == *"REACHED"* ]] || { echo "${output}"; return 1; }
  [[ "$output" == *"WARN: PG daemon-run report failed (site=no-unprocessed-skip, exit=4)"* ]] || { echo "${output}"; return 1; }
  grep -q 'PG_REPORT_DROP site=no-unprocessed-skip exit=4' "${DROP_LOG}"
  grep -q 'pg_write=fail' "${LOG_FILE}"
}

@test "REAL helper unknown-op: wiki pg_write_report records the named exit=3" {
  require_psycopg
  extract_sink_shim pg_write_report "${WORK}/shim.sh"
  set_report_globals
  make_real_pg_helper
  printf '{"op":"no_such_op"}\n' >"${WORK}/envelope.json"
  run bash -c "set -euo pipefail; source '${WORK}/shim.sh'; pg_write_report probe-unknown-op \"\$(cat '${WORK}/envelope.json')\"; echo REACHED"
  [ "$status" -eq 0 ] || { echo "${output}"; return 1; }
  [[ "$output" == *"REACHED"* ]] || { echo "${output}"; return 1; }
  [[ "$output" == *"WARN: PG daemon-run report failed (site=probe-unknown-op, exit=3)"* ]] || { echo "${output}"; return 1; }
  grep -q 'PG_REPORT_DROP site=probe-unknown-op exit=3' "${DROP_LOG}"
}

@test "sink rotation: a drop log above the byte ceiling is restarted, not appended forever" {
  extract_sink_shim pg_write_report "${WORK}/shim.sh"
  set_report_globals
  mkdir -p "${GA_DATA_ROOT}/data"
  head -c 70000 /dev/zero | tr '\0' 'x' >"${DROP_LOG}"
  run bash -c "source '${WORK}/shim.sh'; append_pg_drop probe-site 7"
  [ "$status" -eq 0 ] || { echo "${output}"; return 1; }
  [ "$(wc -c <"${DROP_LOG}" | tr -cd '0-9')" -lt 1000 ]
  grep -q 'PG_REPORT_DROP site=probe-site exit=7' "${DROP_LOG}"
}

@test "sink rotation: a drop log under a relative data root is never deleted and the refusal is loud" {
  extract_sink_shim pg_write_report "${WORK}/shim.sh"
  set_report_globals
  mkdir -p "${BATS_TEST_TMPDIR}/rel-ga/data"
  local log="${BATS_TEST_TMPDIR}/rel-ga/data/pg-report-drops.log"
  head -c 70000 /dev/zero | tr '\0' 'x' >"${log}"
  run bash -c "cd '${BATS_TEST_TMPDIR}' && GA_DATA_ROOT=rel-ga source '${WORK}/shim.sh' && append_pg_drop probe-site 7; echo REACHED"
  [ "$status" -eq 0 ] || { echo "${output}"; return 1; }
  [[ "$output" == *"REACHED"* ]] || { echo "${output}"; return 1; }
  [[ "$output" == *"refusing a non-absolute delete target"* ]] || { echo "${output}"; return 1; }
  [ "$(wc -c <"${log}" | tr -cd '0-9')" -gt 70000 ]
}

@test "sourcing the sink lib without the shared path guard beside it fails loudly" {
  mkdir -p "${WORK}/lib-only"
  cp "${SINK_LIB}" "${WORK}/lib-only/pg-report-drop.sh"
  run bash -c 'set -Eeuo pipefail; . "'"${WORK}/lib-only/pg-report-drop.sh"'"; printf "LOADED\n"'
  [ "$status" -ne 0 ]
  [[ "$output" != *"LOADED"* ]] || return 1
  [[ "$output" == *"[pg-report-drop] FATAL: cannot source the shared path guard"* ]]
}

@test "sink failure is terminal: an unwritable data root never aborts the caller or re-reports" {
  extract_sink_shim pg_write_report "${WORK}/shim.sh"
  set_report_globals
  # A regular file where the sink expects a parent directory: mkdir -p fails
  # with ENOTDIR for EVERY user — path resolution, not a permission check,
  # so no privilege level can bypass it.
  # Established about the predecessor chmod-555 fixture (CI run 30195910825):
  # it ABORTED the caller (status != 0), so a privileged sail-through was never
  # the cause — ci.yml runs test-bash on plain ubuntu-latest with no container:
  # key, i.e. the non-root `runner` user;
  # and its `PG_DROP_LOG=… source` prefix left PG_DROP_LOG UNSET, the same-name
  # temp-env assignment being discarded by the shim's own reassignment.
  # Inferred, not established: bash >= 4.4 nounset then made the sink's
  # `${PG_DROP_LOG%/*}` fatal, which bash 3.2 tolerates → the macOS pass.
  # The retained CI log carries no command trace, so that last step stands as
  # the only candidate consistent with the evidence, not as a confirmed one.
  printf 'blocker\n' >"${WORK}/blocked"
  run bash -c "set -Eeuo pipefail; GA_DATA_ROOT='${WORK}/blocked/ga' source '${WORK}/shim.sh'; pg_write_report no-unprocessed-skip \"\${ENVELOPE}\"; echo REACHED"
  [ "$status" -eq 0 ] || {
    echo "unexpected abort: status=${status}"
    printf '%s\n' "${output}"
    false
  }
  [[ "$output" == *"REACHED"* ]] || { echo "${output}"; return 1; }
  # Exactly one diagnostic channel fires — the sink failure itself is silent by design.
  [ "$(grep -c 'WARN: PG daemon-run report failed' <<<"$output")" -eq 1 ]
  [ ! -e "${WORK}/blocked/ga/data/pg-report-drops.log" ]
}

# ---- wiki-daily-compile.sh: full-flow, exit contract preserved ----

# Sandbox the compile script with a PG helper stub and a stub claude binary.
# $1 PG posture: `failing` (default, the AC-2/AC-3 forced-failure fixture) or
# `healthy` (records the envelope at ${PG_REPORT_RECORD}).
# $2 LOG_DIR posture: `present` (default) or `absent` — `absent` reproduces the
# first-cron-day state where the trace dir does not exist yet.
make_wiki_sandbox() {
  local pg_posture="${1:-failing}" log_dir_posture="${2:-present}"
  SANDBOX="${WORK}/sandbox"
  mkdir -p "${SANDBOX}/lib"
  cp "${WIKI_SCRIPT}" "${SANDBOX}/wiki-daily-compile.sh"
  cp "${CONFIG_LIB}" "${SANDBOX}/lib/atrium-config.sh"
  cp "${GA}/scripts/lib/path-guard.sh" "${SANDBOX}/lib/path-guard.sh"
  cp "${GA}/scripts/lib/claude-memory-dir.sh" "${SANDBOX}/lib/claude-memory-dir.sh"
  cp "${GA}/scripts/lib/ga-python.sh" "${GA}/scripts/lib/claude-auth-env.sh" "${SANDBOX}/lib/"
  cp "${SINK_LIB}" "${SANDBOX}/lib/pg-report-drop.sh"
  # The compile script sources the envelope parser unconditionally at load time, so the sandbox
  # needs it even for fixtures that abort long before the model call (pin F2).
  cp "${ENVELOPE_LIB}" "${SANDBOX}/lib/wiki-envelope.sh"
  cp "${GA}/scripts/lib/secret-scan.sh" "${SANDBOX}/lib/secret-scan.sh"
  PG_REPORT_RECORD="${SANDBOX}/pg-report.jsonl"
  if [[ "${pg_posture}" == "healthy" ]]; then
    make_healthy_pg_helper "${SANDBOX}/_pg_dual_write_daemon.py"
  else
    make_failing_pg_helper "${SANDBOX}/_pg_dual_write_daemon.py"
  fi
  printf '#!/bin/sh\nexit 0\n' >"${SANDBOX}/claude-stub"
  chmod +x "${SANDBOX}/claude-stub"
  export WIKI_COMPILE_CLAUDE_BIN="${SANDBOX}/claude-stub"
  export HOME="${WORK}/home"
  # Claude-Code project-dir cwd encoding, mirrored so the trace dir is locatable.
  local proj="-${HOME#/}"
  proj="${proj//\//-}"
  unset CLAUDE_CONFIG_DIR
  WIKI_LOG_DIR="${HOME}/.claude/projects/${proj}/memory/traces"
  if [[ "${log_dir_posture}" != "absent" ]]; then
    mkdir -p "${WIKI_LOG_DIR}"
  fi
}

@test "AC-2/AC-3 wiki-daily-compile: wiki-root-missing reports the drop and still exits 1" {
  make_wiki_sandbox
  export WIKI_ROOT="${WORK}/absent-wiki-root"
  run bash "${SANDBOX}/wiki-daily-compile.sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"WARN: PG daemon-run report failed (site=wiki-root-missing"* ]]
  grep -q 'PG_REPORT_DROP site=wiki-root-missing exit=' "${DROP_LOG}"
}

@test "AC-2/AC-3 wiki-daily-compile: no-unprocessed-skip reports the drop and still exits 0" {
  make_wiki_sandbox
  export WIKI_ROOT="${WORK}/wiki"
  mkdir -p "${WIKI_ROOT}/raw" "${WIKI_ROOT}/notes"
  run bash "${SANDBOX}/wiki-daily-compile.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == *"WARN: PG daemon-run report failed (site=no-unprocessed-skip"* ]]
  grep -q 'PG_REPORT_DROP site=no-unprocessed-skip exit=' "${DROP_LOG}"
  # Primary work still completed: the clean-zero-work trace line was written.
  grep -q '0 unprocessed raw sources' "${WIKI_LOG_DIR}"/wiki-compile-*.log
}

@test "wiki-daily-compile writes its trace log under CLAUDE_CONFIG_DIR when it is set" {
  make_wiki_sandbox healthy absent
  export WIKI_ROOT="${WORK}/wiki"
  mkdir -p "${WIKI_ROOT}/raw" "${WIKI_ROOT}/notes"
  local proj="-${HOME#/}"
  proj="${proj//\//-}"
  CLAUDE_CONFIG_DIR="${HOME}/.claude-alt" run bash "${SANDBOX}/wiki-daily-compile.sh"
  [ "$status" -eq 0 ] || { printf '%s\n' "$output"; return 1; }
  grep -q '0 unprocessed raw sources' "${HOME}/.claude-alt/projects/${proj}/memory/traces"/wiki-compile-*.log
  [ ! -d "${WIKI_LOG_DIR}" ]
  [ ! -e "${HOME}/.claude-work" ]
}

@test "T1 AC-1 wiki-daily-compile: an absent LOG_DIR never fakes a PG drop on the abort branch" {
  make_wiki_sandbox healthy absent
  export WIKI_ROOT="${WORK}/absent-wiki-root"
  [ ! -d "${WIKI_LOG_DIR}" ]
  run bash "${SANDBOX}/wiki-daily-compile.sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"FATAL: configured wiki root missing"* ]]
  # PG is healthy here, so a WARN or a drop record can only come from the log
  # redirect failing ahead of the helper — the ordering defect, not a real drop.
  [[ "$output" != *"WARN: PG daemon-run report failed"* ]] || {
    echo "spurious PG WARN against a healthy helper"
    printf '%s\n' "${output}"
    false
  }
  [ ! -e "${DROP_LOG}" ]
  grep -q '"status":"error"' "${PG_REPORT_RECORD}"
}

@test "T1 AC-2 wiki-daily-compile: an absent LOG_DIR never aborts the raw-absent fall-through" {
  make_wiki_sandbox healthy absent
  export WIKI_ROOT="${WORK}/wiki"
  mkdir -p "${WIKI_ROOT}"
  [ ! -d "${WIKI_LOG_DIR}" ]
  run bash "${SANDBOX}/wiki-daily-compile.sh"
  [ "$status" -eq 0 ]
  grep -q 'raw/ absent' "${WIKI_LOG_DIR}"/wiki-compile-*.log
  [ ! -e "${DROP_LOG}" ]
}

@test "drop record format: ISO8601 UTC timestamp, script basename, site slug, exit status" {
  extract_sink_shim pg_write_report "${WORK}/shim.sh"
  set_report_globals
  run bash -c "source '${WORK}/shim.sh'; append_pg_drop fmt-probe 3"
  [ "$status" -eq 0 ] || { echo "${output}"; return 1; }
  run grep -cE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z \[wiki-daily-compile\] PG_REPORT_DROP site=fmt-probe exit=3$' "${DROP_LOG}"
  [ "$output" -eq 1 ] || { cat "${DROP_LOG}"; return 1; }
}
