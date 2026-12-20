#!/usr/bin/env bats
# doctor-fail-err-trap.bats — the doctor passthrough's failing exit under the ERR trap.
#
# DEFECT (confirmed by code-trace): the launcher's `doctor` passthrough branch did
# `return "${doctor_rc}"`. Under the launcher's `set -Eeuo pipefail` + the echo-only ERR
# trap (glass-atrium:325 `trap 'echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2' ERR`),
# a NON-ZERO `return` is a "failed command" that trips the ERR trap, printing a spurious
# `ERROR: line …: return …` on top of a LEGITIMATE doctor FAIL. The sibling `update`
# passthrough branch already solved the identical problem by using `exit "${update_rc}"`
# (documented at glass-atrium:742-743). FIX: mirror it — `exit "${doctor_rc}"` (which never
# trips ERR, and cleanup()'s EXIT trap preserves $? so the returned code is unchanged).
#
# STRATEGY (launcher-as-library, mirrors test/run-step-fail-return.bats): a driver SOURCES
# the real launcher (BASH_SOURCE!=$0 → main is skipped), keeps the REAL ERR + EXIT traps
# ARMED, stubs run_doctor to return non-zero + doctor_headless_auth_advisory to a no-op,
# then calls the REAL `passthrough doctor`. PASS-AFTER: the real launcher MUST NOT emit a
# spurious `ERROR: line` and preserves the exit code; STATIC: the source pins that the preflight
# alias captures the rc and skips the doctor-only auth advisory, which the stubbed driver cannot
# observe by behavior.
#
# Machine-safe: no real doctor run (run_doctor stubbed), no TTY, no ~/.claude / ~/.glass-atrium
# mutation. bats `run` merges stderr into $output, so the ERR-trap line lands in $output.
#
# Run via: bats test/doctor-fail-err-trap.bats
# Requires: bats 1.5+, bash 3.2+

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
TUI="${GA}/glass-atrium"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  load 'lib/bats-db-seal'
  ga_bats_db_seal
  # the doctor reads its drop log, rewire marker and auth reports under GA_DATA_ROOT → this test's own root
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR:?}/ga-data-root"
  mkdir -p "${GA_DATA_ROOT}/logs" "${GA_DATA_ROOT}/data"
  [[ -f "${TUI}" ]] || skip "glass-atrium launcher not found: ${TUI}"
  [[ -f "${GA}/lib/ga-core.sh" ]] || skip "launcher lib not found: ${GA}/lib/ga-core.sh"
  SANDBOX="$(mktemp -d -t ga-doctor-errtrap.XXXXXX)"
  DRIVER="${SANDBOX}/driver.sh"

  # The driver keeps the REAL ERR+EXIT traps armed (does NOT `trap - ERR`), stubs the two
  # doctor callees, and calls the REAL passthrough branch named by SUB (doctor | preflight —
  # preflight is a doctor alias that shares the ERR-trap defect).
  cat >"${DRIVER}" <<'DRV'
#!/usr/bin/env bash
# shellcheck disable=SC1090,SC2317
source "${GA_LAUNCHER}" >/dev/null 2>&1
run_doctor() { return "${DOCTOR_RC:-3}"; }
doctor_headless_auth_advisory() { :; }
passthrough "${SUB:-doctor}"
DRV
  chmod +x "${DRIVER}"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

drive() {
  # $1 = launcher path, $2 = doctor rc (default 3), $3 = passthrough sub (doctor | preflight)
  run env GA_LAUNCHER="$1" DOCTOR_RC="${2:-3}" SUB="${3:-doctor}" bash "${DRIVER}"
}

# === PASS-AFTER — the real (fixed) launcher ==================================================

@test "item6 pass-after: a non-zero doctor FAIL emits NO spurious ERR-trap line" {
  drive "${TUI}" 3
  [[ "${output}" != *"ERROR: line"* ]] || return 1
}

@test "item6 pass-after: the doctor FAIL exit code is preserved unchanged (3)" {
  drive "${TUI}" 3
  [[ "${status}" -eq 3 ]] || return 1
}

@test "item6 pass-after: a PASSING doctor (rc 0) stays clean + exits 0" {
  drive "${TUI}" 0
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"ERROR: line"* ]] || return 1
}

# === PREFLIGHT ALIAS — the sibling branch shares (and now is freed of) the same defect =======

@test "preflight pass-after: a non-zero doctor FAIL via 'preflight' emits NO spurious ERR-trap line" {
  drive "${TUI}" 3 preflight
  [[ "${output}" != *"ERROR: line"* ]] || return 1
}

@test "preflight pass-after: the preflight FAIL exit code is preserved unchanged (3)" {
  drive "${TUI}" 3 preflight
  [[ "${status}" -eq 3 ]] || return 1
}

@test "preflight pass-after: a PASSING preflight (rc 0) stays clean + exits 0" {
  drive "${TUI}" 0 preflight
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"ERROR: line"* ]] || return 1
}

# === STATIC — the preflight branch's advisory-free shape (unobservable behaviorally) ========

@test "preflight static: the preflight branch 'exit \${pf_rc}'s the captured rc (no bare terminal run_doctor)" {
  local branch
  branch="$(awk '/^    preflight\)/{f=1} f{print} f&&/^      ;;/{exit}' "${TUI}")"
  [[ -n "${branch}" ]] || return 1
  [[ "${branch}" == *'run_doctor || pf_rc=$?'* ]] || return 1
  [[ "${branch}" == *'exit "${pf_rc}"'* ]] || return 1
  # the defect form (run_doctor as the terminal case action) is gone.
  [[ "${branch}" != *'preflight) run_doctor ;;'* ]] || return 1
  # preflight must NOT run the auth advisory (doctor-only).
  [[ "${branch}" != *'doctor_headless_auth_advisory'* ]] || return 1
}

# === CHECK 26 — a failing tmux list-sessions under the launcher's armed ERR trap ==============

@test "check 26: a tmux list-sessions failure (no server) emits NO ERR-trap line" {
  local stub="${SANDBOX}/bin" doctor_drv="${SANDBOX}/doctor-driver.sh"
  mkdir -p -- "${stub}" "${SANDBOX}/target"
  printf '#!/usr/bin/env bash\nprintf "no server running on /private/tmp/tmux-501/default\\n" >&2\nexit 1\n' \
    >"${stub}/tmux"
  printf '{"version":"1.0.1","files":[],"hashes":{}}\n' >"${SANDBOX}/manifest.json"
  cat >"${doctor_drv}" <<'DRV'
#!/usr/bin/env bash
# shellcheck disable=SC1090
source "${GA_LAUNCHER}" >/dev/null 2>&1
source "${GA_REMOTE_STUB}"
run_doctor
DRV
  chmod +x "${stub}/tmux" "${doctor_drv}"
  run env PATH="${stub}:${PATH}" GA_LAUNCHER="${TUI}" GA_TARGET_HOME="${SANDBOX}/target" \
    GA_REMOTE_STUB="${GA}/test/lib/remote-run-stub.bash" \
    GA_MANIFEST="${SANDBOX}/manifest.json" GA_GENERATE_MANIFEST="${SANDBOX}/no-such-manifest-gen" \
    ATRIUM_UPDATE_STATE_DIR="${SANDBOX}/state" ATRIUM_MONITOR_PORT="${GA_DOCTOR_DEAD_PORT:-9}" \
    GA_DB_NAME="ga_doctor_errtrap_sandbox" GA_SKIP_DB_SETUP=1 bash "${doctor_drv}"
  # non-vacuity: the run reached check 26's no-server verdict through the stub
  [[ "${output}" == *"ok   : no default tmux server running"* ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(printf '%s\n' "${output}" | grep -F 'ERROR: line' | grep -F 'tmux' || true)" == "" ]] \
    || {
      echo "${output}"
      return 1
    }
}
