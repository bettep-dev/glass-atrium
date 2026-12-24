#!/usr/bin/env bats
# daemon FACADE-PATH smoke suite — regression pin for the symlink-facade failure
# CLASS (2026-07-02 incident): launchd invokes the daemon scripts THROUGH the
# ~/.claude per-file symlink facade; bash never dereferences a file-level
# symlink in BASH_SOURCE, so a bare dirname(BASH_SOURCE) resolved sibling
# resources into the FACADE dir, where each sibling exists only if a mirror
# symlink was hand-created. The scripts/lib/apply-lock.sh mirror was never
# created → `[daemon-apply] FATAL: apply-lock lib missing` → exit 5 every
# 04:30 cycle. Fix under pin: realpath(BASH_SOURCE)-based SCRIPT_DIR (file
# first, THEN dirname — the containing facade dir is real, so pwd -P can never
# help), landing every sibling lookup in the REAL tree.
#
# Hermetic replica: NOTHING under the real ~/.claude (or the live repo) is
# touched. The mktemp sandbox holds a COPIED script subset (the "real tree")
# plus a facade dir of per-file symlinks that DELIBERATELY omits the
# scripts/lib/apply-lock.sh mirror — the exact live incident shape. The daemon
# is invoked through the facade with --dry-run, which is DB-free by design
# (the closed batch mode selects nothing), skips the real lock acquisition,
# and logs only to /tmp.
# A fake HOME keeps the daemon's HOME-anchored paths — the reports dir, the
# agents dir and the backfill script — inside the sandbox, so no real user
# state is ever read.
#
# PRE-FIX behavior (this suite FAILS on it): dirname(BASH_SOURCE) =
# facade/autoagent → APPLY_LOCK_LIB = facade/scripts/lib/apply-lock.sh
# (absent) → exit 5. POST-FIX: realpath lands in the sandbox real tree → the
# lib sources → the closed batch mode selects nothing → exit 0.
#
# Run via: bats autoagent/test/daemon-apply-facade-smoke.bats
# Requires: bats >= 1.5.0, bash 3.2+, python3

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${GA}/autoagent/daemon-apply.sh" ]] || skip "daemon-apply.sh not found: ${GA}/autoagent/daemon-apply.sh"
  [[ -f "${GA}/scripts/lib/apply-lock.sh" ]] || skip "apply-lock.sh not found: ${GA}/scripts/lib/apply-lock.sh"
  # pwd -P resolves /var -> /private/var so realpath comparisons stay canonical.
  WORK="$(ga_mktemp_dir_resolved -t daemon-apply-facade-bats.XXXXXX)"

  # Sandbox REAL tree — copies (not symlinks) of the live repo subset, so the
  # realpath of a facade symlink terminates INSIDE the sandbox and the run can
  # never reach the live repo's siblings.
  REAL="${WORK}/real"
  mkdir -p "${REAL}/autoagent/lib" "${REAL}/scripts/lib"
  cp -p "${GA}/autoagent/daemon-apply.sh" "${REAL}/autoagent/daemon-apply.sh"
  cp -p "${GA}/autoagent/daemon-cycle.sh" "${REAL}/autoagent/daemon-cycle.sh"
  cp -p "${GA}/autoagent/daemon_cycle.py" "${REAL}/autoagent/daemon_cycle.py"
  cp -Rp "${GA}/autoagent/daemon_cycle_parts" "${REAL}/autoagent/daemon_cycle_parts"
  cp -p "${GA}/autoagent/lib/git-txn.sh" "${REAL}/autoagent/lib/git-txn.sh"
  cp -p "${GA}/scripts/lib/apply-lock.sh" "${REAL}/scripts/lib/apply-lock.sh"
  cp -p "${GA}/scripts/lib/path-guard.sh" "${REAL}/scripts/lib/path-guard.sh"
  cp -p "${GA}/scripts/lib/ga-python.sh" "${REAL}/scripts/lib/ga-python.sh"
  cp -p "${GA}/scripts/lib/claude-auth-env.sh" "${REAL}/scripts/lib/claude-auth-env.sh"

  # FACADE — per-file symlinks mirroring the ~/.claude layout. The mirrors that
  # existed at incident time (daemon scripts + the manually-added git-txn.sh)
  # are present; scripts/lib/apply-lock.sh is DELIBERATELY absent (the
  # class-defining missing mirror). daemon_cycle.py is likewise absent on the
  # daemon-cycle facade (a sibling born after the migration — same class).
  FACADE="${WORK}/facade"
  mkdir -p "${FACADE}/autoagent/lib" "${FACADE}/scripts/lib"
  ln -s "${REAL}/autoagent/daemon-apply.sh" "${FACADE}/autoagent/daemon-apply.sh"
  ln -s "${REAL}/autoagent/daemon-cycle.sh" "${FACADE}/autoagent/daemon-cycle.sh"
  ln -s "${REAL}/autoagent/lib/git-txn.sh" "${FACADE}/autoagent/lib/git-txn.sh"
  # NO ${FACADE}/scripts/lib/apply-lock.sh — the incident's missing mirror.
  # NO ${FACADE}/autoagent/daemon_cycle.py — missing-mirror class, cycle side.

  # Mutable sandbox state + fake HOME (HOME-anchored libs must MISS, not read
  # real user state; missing libs are a loud WARN + proceed by design).
  REPORTS="${WORK}/reports"
  AGENTS="${WORK}/agents"
  FAKE_HOME="${WORK}/home"
  mkdir -p "${REPORTS}" "${AGENTS}" "${FAKE_HOME}"
  printf '%s\n' '{"patches": []}' >"${WORK}/report.json"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# ---------------------------------------------------------------------------
# (a) daemon-apply.sh via facade → apply-lock lib resolves to the REAL tree
# ---------------------------------------------------------------------------

@test "facade-invoked daemon-apply resolves the apply-lock lib (no exit-5 FATAL)" {
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    bash "${FACADE}/autoagent/daemon-apply.sh" --dry-run \
    --report "${WORK}/report.json" --agents-dir "${AGENTS}"

  # Class pin: the lib default must never resolve into the facade.
  [[ "${output}" != *"FATAL: apply-lock lib missing"* && "${status}" -ne 5 ]] || {
    echo "status=${status} output: ${output}"
    return 1
  }
  # End-to-end: the lib sourced and the run reached the closed batch branch, clean 0.
  [[ "${status}" -eq 0 && "${output}" == *"batch auto-apply closed until live trials"* ]] || {
    echo "status=${status} output: ${output}"
    return 1
  }
}

# ---------------------------------------------------------------------------
# (b) daemon-apply.sh via facade honors the ATRIUM_APPLY_LOCK_LIB env override
# ---------------------------------------------------------------------------

@test "facade-invoked daemon-apply keeps the ATRIUM_APPLY_LOCK_LIB override intact" {
  # Point the override at a bogus path: the realpath default MUST NOT shadow the
  # documented env contract, so the run has to FATAL exit 5 on the bogus lib.
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    ATRIUM_APPLY_LOCK_LIB="${WORK}/nonexistent-apply-lock.sh" \
    bash "${FACADE}/autoagent/daemon-apply.sh" --dry-run \
    --report "${WORK}/report.json" --agents-dir "${AGENTS}"

  [[ "${status}" -eq 5 ]]
  [[ "${output}" == *"FATAL: apply-lock lib missing"* ]]
  [[ "${output}" == *"${WORK}/nonexistent-apply-lock.sh"* ]]
}

@test "facade-invoked daemon-apply maps an apply-lock lib that fails to load to exit 5" {
  # Present but guard-less: the lib's own source-time guard fails, which must
  # surface as the documented lock-lib code rather than the bare errexit status.
  mkdir -p "${WORK}/noguard"
  cp -p "${GA}/scripts/lib/apply-lock.sh" "${WORK}/noguard/apply-lock.sh"
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    ATRIUM_APPLY_LOCK_LIB="${WORK}/noguard/apply-lock.sh" \
    bash "${FACADE}/autoagent/daemon-apply.sh" --dry-run \
    --report "${WORK}/report.json" --agents-dir "${AGENTS}"

  [[ "${status}" -eq 5 ]] || return 1
  [[ "${output}" == *"cannot source the shared path guard"* ]] || return 1
  [[ "${output}" == *"FATAL: apply-lock lib failed to load (${WORK}/noguard/apply-lock.sh)"* ]]
}

@test "facade-invoked daemon-apply maps a missing path guard to exit 5 before any lock" {
  # git-txn.sh loads the guard at the top of the run, so its failure must still surface as the
  # documented lib code rather than the bare errexit status.
  mv -- "${REAL}/scripts/lib/path-guard.sh" "${WORK}/path-guard.sh.moved"
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    bash "${FACADE}/autoagent/daemon-apply.sh" --dry-run \
    --report "${WORK}/report.json" --agents-dir "${AGENTS}"

  [[ "${status}" -eq 5 ]] || return 1
  [[ "${output}" == *"cannot source the shared path guard"* ]] || return 1
  [[ ! -e "${REPORTS}/.apply-lock" ]] || return 1
}

# ---------------------------------------------------------------------------
# (c) daemon-cycle.sh via facade → sibling daemon_cycle.py resolves to the
#     REAL tree even though the facade has NO daemon_cycle.py mirror
# ---------------------------------------------------------------------------

@test "facade-invoked daemon-cycle resolves daemon_cycle.py (no missing-module FATAL)" {
  # --help is the earliest clean bail AFTER the PY_MODULE existence check:
  # pre-fix the facade SCRIPT_DIR made that check FATAL (exit 2, "missing");
  # post-fix the module resolves into the real tree and --help exits 0.
  # AUTOAGENT_CLAUDE_BIN skips the claude-binary detection (hermetic).
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_CLAUDE_BIN=/usr/bin/true \
    bash "${FACADE}/autoagent/daemon-cycle.sh" --help

  [[ "${output}" != *"FATAL: missing"* ]]
  [[ "${status}" -eq 0 ]]
}
