#!/usr/bin/env bash
# run-bats-parallel.sh — run the harness verification suite as three staged runs.
#
# Stage 1 runs the 4 bats roots (test/ hooks/test/ scripts/test/ autoagent/test/), each
# in its OWN `bats --jobs <N> --no-parallelize-within-files` call: files of a root run
# concurrently while tests WITHIN a file stay sequential, preserving setup_file-once and
# ordered-side-effect semantics. One call per root because bats runs ONE setup_suite.bash
# per call (rationale at run_bats_roots). The job count is GA_HEAVY_JOBS, which
# scripts/ga-wait.sh hands to a command in a heavy slot; without it, the host core count at
# runtime (macOS sysctl first, GNU nproc fallback for Linux).
# Stages 2 and 3 run the TWO unittest roots — hooks/test and autoagent/test — each in
# its OWN sandbox HOME with the data-root env scrubbed alongside it (see the stages
# themselves); stage 4 runs the scripts/test pytest suites under the SAME data-root
# scrub but WITHOUT a sandbox HOME (measured reason at the stage), and only when pytest
# is importable. Every python stage runs on a dead PGHOST (reason at PG_ROUTING_SCRUB).
#
# The stages run in one of the machine's heavy slots: the script starts itself again behind
# scripts/ga-wait.sh and passes that run's rc on (run_in_heavy_slot).
#
# TWO unittest roots because `unittest discover` takes a single -s — the same reason CI's
# test-python job runs one matrix leg per root. They are separate STAGES rather than
# one looping stage because their environments differ: each runs under its OWN sandbox
# HOME (reason at SANDBOX_ROOT).
#
# EVERY stage, stage 1 included, additionally runs under DAEMON_ENV_SCRUB — the env the
# self-improvement daemon exports on its way here (rationale at the array itself).
#
# Both unittest corpora therefore run TWICE per invocation, deliberately: stage 1's
# <root>/suite-hermeticity.bats drives the same `unittest discover` to probe for sandbox
# escape, and the matching python stage then runs it as that corpus's own verdict. The
# probe asserts a property of the run (nothing escaped, something ran) while the stage
# owns the rc, and neither can stand in for the other. The daemon's one flaky-retry
# doubles the pair again on a red cycle, which the per-stage duration banners expose.
#
# The stages are RUN, not `exec`'d, and the runner exits with the MAXIMUM stage rc
# rather than the last one — a stage-1 failure must not be erased by green python
# stages, and a python failure must not be erased by green bats. The self-improvement
# daemon reaches the suite ONLY through this script and consumes only its exit code
# (autoagent/daemon-apply.sh green-suite gate), so a python-stage failure becomes a
# gate failure with no extra wiring. The ONE rc that is not a stage verdict is
# TOOLCHAIN_PRECONDITION_RC, which stands for no verdict (rationale at the constant).
#
# Every stage prints a banner carrying its DURATION, because that gate re-runs the
# WHOLE runner once on a first failure (daemon-apply.sh green_gate_flaky_retry): the
# cost of the python stages is paid TWICE on a red cycle, and the banner is what
# makes that cost visible in the daemon log.
#
# CI does NOT come through here — it runs each .bats file as its own parallel job and
# installs its own python deps — so the commands below MIRROR the CI legs (test-python,
# test-python-pytest) rather than sharing code with them. The one deliberate deviation
# is verbosity: CI passes -v because it post-processes the log into a job summary, while
# this runner's consumer is an unattended daemon log.
# DAEMON_ENV_SCRUB is a deliberate divergence rather than a mirror gap: .github/workflows/
# ci.yml sets none of those variables, so a fresh runner carries no leak to scrub there.
#
# Sequential fallback (to isolate a parallel-only flake), run from the checkout with
# stage 1's start shape — an empty scratch cwd, absolute roots, one bats call per root:
#   repo="${PWD}"; cd -- "$(mktemp -d)"
#   for r in test hooks/test scripts/test autoagent/test; do bats --recursive "${repo}/${r}"; done
set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
readonly REPO_ROOT
# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "${SCRIPT_DIR}/lib/path-guard.sh"
readonly TEST_ROOTS=(test hooks/test scripts/test autoagent/test)
readonly HOOKS_TEST_ROOT=hooks/test
readonly AUTOAGENT_TEST_ROOT=autoagent/test
readonly SCRIPTS_TEST_ROOT=scripts/test

# The exit code RESERVED for a run that gives no verdict: a toolchain precondition
# failure — a tool present but UNUSABLE, which is neither an absent binary nor a red
# suite — no heavy slot for the stages, or a run in the slot whose final rc is unsure
# (run_in_heavy_slot). Chosen outside every rc a stage can fold into WORST_RC (pytest
# returns 1-5, bats and unittest 1) and below the shell's 126+ band, so no suite can
# produce it. autoagent/daemon-apply.sh
# mirrors the value to pick its abort clause, and scripts/test/run-bats-parallel.bats
# pins it, so a probe later moved into a folding position cannot promote it silently.
readonly TOOLCHAIN_PRECONDITION_RC=17
# TUNE: the longest wait for a heavy slot. A whole run outlasts a session's foreground call anyway, so the bound is
# set for the unattended one: long enough for a few whole runs ahead in the line, short beside the day between cycles.
readonly HEAVY_WAIT_SECS=3600
# Internal first argument of the run in the slot; the second is the folder it leaves as its sign (run_in_heavy_slot).
readonly IN_SLOT_OPTION=--in-heavy-slot

# The env autoagent/daemon-cycle.sh EXPORTS before daemon-apply.sh shells this runner,
# scrubbed from every stage so the gate verifies each suite against its own fixture rather
# than the daemon's ambient config.
#
# AUTOAGENT_GIT_ROOT is the one member measured to change a verdict: daemon_cycle.
# _resolve_apply_git_scope short-circuits on it by documented design, so a suite pinning
# that resolution against its own work tree instead reads the operator's install. The other
# two git-family names carry no measured delta and ride along for consistency — the three
# are exported in ONE block, and scrubbing a single member leaves a half-seam the next one
# comes through.
#
# The two claude-binary names are ONE exported pair — daemon-cycle.sh re-exports CLAUDE_BIN
# as an alias of AUTOAGENT_CLAUDE_BIN — so scrubbing either alone leaves the other standing.
# It is NOT a model-seam closure: CLAUDE_BIN defaults to a bare name, so dropping an
# absolute-path pin leaves PATH resolution intact. What closes that seam is a PATH stub, which
# autoagent/test/suite-hermeticity.bats installs and this runner does not.
readonly DAEMON_ENV_SCRUB=(
  -u AUTOAGENT_GIT_ROOT
  -u AUTOAGENT_GIT_PATHSPEC
  -u AUTOAGENT_AGENTS_DIR
  -u AUTOAGENT_CLAUDE_BIN
  -u CLAUDE_BIN
)
# libpq names that outrank or reroute PGHOST. The python stages run with these unset and PGHOST set to a
# path that never exists, so a host-less connection (psycopg "dbname=glass_atrium") fails there instead
# of reaching the live server on the default /tmp socket. Stage 1 gets the same from every corpus
# setup_suite (test/lib/bats-hermetic-env.bash, GA_BATS_PG_ROUTING_NAMES — each of those names is
# pinned into this scrub by scripts/test/run-bats-parallel.bats (13); a name only here is not
# pinned back). A suite that needs a DB starts its own ephemeral cluster.
readonly PG_ROUTING_SCRUB=(-u PGPORT -u PGHOSTADDR -u PGSERVICE -u PGDATABASE -u PGPASSFILE)
readonly PYTHON_STAGE_SCRUB=("${DAEMON_ENV_SCRUB[@]}" -u GA_DATA_ROOT -u ATRIUM_UPDATE_STATE_DIR
  "${PG_ROUTING_SCRUB[@]}")

# One parent scratch dir; each unittest stage gets its OWN sandbox HOME beneath it, so
# stage 3 never inherits what stage 2's suites left behind. The cleanup trap still tracks
# a single path because removing the parent removes both.
SANDBOX_ROOT=""
# The git probe's throwaway repo, declared here so the EXIT trap below already covers
# it when probe_git_usable creates it.
GIT_PROBE_DIR=""
# Stage 1's cwd, declared here for the same EXIT-trap coverage.
BATS_CWD_DIR=""
# Where the run in the heavy slot leaves its sign, declared here for the same EXIT-trap coverage.
SLOT_SIGN_DIR=""
# The highest exit code any stage has returned so far, folded by run_stage itself. The
# fold lives THERE rather than at each call site: a `run_stage … || rc=$?` site would
# disable set -e for the whole call (SC2310), and the rc is data to be folded, not a
# failure to propagate.
WORST_RC=0

# SC2329: invoked indirectly by the EXIT trap below — not dead code.
# shellcheck disable=SC2329
cleanup() {
  local dir
  for dir in "${SANDBOX_ROOT}" "${GIT_PROBE_DIR}" "${BATS_CWD_DIR}" "${SLOT_SIGN_DIR}"; do
    # A dir the run never created is still empty, which the guard skips silently.
    # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
    if ga_guard_path "${dir}"; then
      rm -rf -- "${dir:?}"
    fi
  done
}
trap cleanup EXIT

# run_stage — run one stage, fold its exit code into WORST_RC, and print a
# duration-carrying banner to stderr. Always returns 0.
# Duration comes from SECONDS (integer, bash 3.2-safe) because BSD date has no %N.
# $1 = banner label · $2.. = the command and its arguments
run_stage() {
  local label="${1}"
  shift
  local t0="${SECONDS}"
  local rc=0
  "$@" || rc=$?
  if ((rc > WORST_RC)); then WORST_RC="${rc}"; fi
  printf 'run-bats-parallel: [%s] rc=%s (%ss)\n' \
    "${label}" "${rc}" "$((SECONDS - t0))" >&2
}

# run_bats_roots — run each bats root in its OWN bats call under DAEMON_ENV_SCRUB and
# return the highest call rc, so a failing root never stops a later one.
# bats runs ONE setup_suite.bash per call — the first argument's directory's — so a single
# call over every root hands test/'s loader to all four and drops each root's own:
# hooks/test's database isolation (ga_bats_isolate_pg) among them. A call per root gives
# every root the loader a per-file CI run and a single-directory run give it.
# $1 = bats job count · $2.. = absolute bats roots
# SC2329: invoked indirectly through run_stage's "$@" — not dead code.
# shellcheck disable=SC2329
run_bats_roots() {
  local job_count="${1}" root rc worst=0
  shift
  for root in "$@"; do
    rc=0
    env "${DAEMON_ENV_SCRUB[@]}" \
      bats --jobs "${job_count}" --no-parallelize-within-files --recursive "${root}" || rc=$?
    if ((rc > worst)); then worst="${rc}"; fi
  done
  return "${worst}"
}

# probe_git_usable — exit TOOLCHAIN_PRECONDITION_RC unless git can INITIALIZE a
# repository, not merely answer --version. An unaccepted Xcode licence leaves the
# latter working while every `git init` fails, which reds hundreds of suite rows at
# once and reads downstream as a failing harness rather than a broken toolchain.
# Called from main's preflight block ahead of stage 1, so the verdict never enters
# run_stage's WORST_RC fold and a deterministic failure costs milliseconds.
probe_git_usable() {
  local err=""
  GIT_PROBE_DIR="$(mktemp -d -t run-bats-parallel-gitprobe.XXXXXX)"
  if err="$(git -C "${GIT_PROBE_DIR}" init -q 2>&1)"; then
    return 0
  fi
  printf 'run-bats-parallel: toolchain precondition FAILED (rc %s) — git cannot initialize a repository, so the suite never ran; this is NOT a red suite: %s\n' \
    "${TOOLCHAIN_PRECONDITION_RC}" "${err}" >&2
  exit "${TOOLCHAIN_PRECONDITION_RC}"
}

# probe_test_python — exit TOOLCHAIN_PRECONDITION_RC unless python3 is 3.11 or newer. The test
# modules use 3.11 names (`datetime.UTC`, `zip(strict=True)`; ruff.toml checks them as py311),
# while the daemon itself runs on an install's python3 3.9. On such a python3 the unittest
# stages fail at import, which reads as a red suite rather than an interpreter below the
# tests' floor. Called from main's preflight block, like probe_git_usable.
probe_test_python() {
  local version=""
  if version="$(python3 -I -S -c 'import sys; print("%d.%d" % sys.version_info[:2]); raise SystemExit(sys.version_info < (3, 11))' 2>/dev/null)"; then
    return 0
  fi
  printf 'run-bats-parallel: toolchain precondition FAILED (rc %s) — the test suites need Python 3.11 or newer and python3 (%s) is %s, so the suite never ran; this is NOT a red suite\n' \
    "${TOOLCHAIN_PRECONDITION_RC}" "$(command -v python3)" "${version:-of an unreadable version}" >&2
  exit "${TOOLCHAIN_PRECONDITION_RC}"
}

# exit_without_verdict — say why the run gives no verdict and exit with the rc reserved for that.
# $1 = the reason
exit_without_verdict() {
  (printf 'run-bats-parallel: %s\n' "${1}") >&2 || true
  exit "${TOOLCHAIN_PRECONDITION_RC}"
}

# run_in_heavy_slot — run this script again in a heavy slot of the machine and exit with that run's rc, or with
# TOOLCHAIN_PRECONDITION_RC when it gave no verdict. Returns only on an install without the helper: the stages then run
# without a slot. The helper knows a caller that stands in a slot already and starts the command at once.
# Its own statuses for "nothing started" can equal a stage's, so the sign of the inner run tells the two apart. The
# final rc in that sign has to match the one passed on: a red run whose rc got lost on the way must not read as green.
run_in_heavy_slot() {
  local wait_script="${SCRIPT_DIR}/ga-wait.sh" rc=0 left_rc="" sign
  if [[ ! -x "${wait_script}" ]]; then
    printf 'run-bats-parallel: WARN — %s is not there or not executable; starting without a heavy slot\n' \
      "${wait_script}" >&2
    return 0
  fi
  SLOT_SIGN_DIR="$(mktemp -d -t run-bats-parallel-slot.XXXXXX)"
  sign="${SLOT_SIGN_DIR}/began"
  "${wait_script}" run --max-wait "${HEAVY_WAIT_SECS}" heavy -- \
    "${BASH}" "${SCRIPT_DIR}/${BASH_SOURCE[0]##*/}" "${IN_SLOT_OPTION}" "${sign}" || rc=$?
  if [[ ! -e "${sign}" ]]; then
    exit_without_verdict "no heavy slot (ga-wait.sh exit ${rc}, rc ${TOOLCHAIN_PRECONDITION_RC}) — the suite never ran; this is NOT a red suite"
  fi
  left_rc="$(cat -- "${sign}/rc" 2>/dev/null || true)" # GA-ABSORB[handled@the comparison below]: no file reads as no rc
  if [[ "${left_rc}" != "${rc}" ]]; then
    exit_without_verdict "the run in the heavy slot left rc ${left_rc:-none}, ga-wait.sh passed on ${rc} (rc ${TOOLCHAIN_PRECONDITION_RC}) — the two do not match, so there is no verdict"
  fi
  exit "${rc}"
}

# raise_open_file_limit — lift the soft open-file limit to the hard limit, capped at
# kern.maxfilesperproc where sysctl reports it, so stage 1's --jobs fan-out does not run
# out of descriptors. A soft limit already at or above that target is kept, never lowered.
raise_open_file_limit() {
  local soft hard target cap=""
  soft="$(ulimit -Sn)"
  hard="$(ulimit -Hn)"
  target="${hard}"
  if command -v sysctl >/dev/null 2>&1; then
    cap="$(sysctl -n kern.maxfilesperproc 2>/dev/null || true)" # GA-ABSORB[benign]: no such key off macOS
  fi
  if [[ "${cap}" =~ ^[0-9]+$ ]] && [[ "${target}" == unlimited || "${target}" -gt "${cap}" ]]; then
    target="${cap}"
  fi
  if [[ "${soft}" == unlimited ]] || [[ "${target}" != unlimited && "${soft}" -ge "${target}" ]]; then
    target="${soft}"
  fi
  if ulimit -Sn "${target}"; then # GA-ABSORB[handled@raise_open_file_limit WARN branch]: refusal warns, runs on
    printf 'run-bats-parallel: open-file soft limit %s -> %s\n' "${soft}" "${target}" >&2
  else
    printf 'run-bats-parallel: WARN — could not raise the open-file soft limit %s -> %s; continuing at %s\n' \
      "${soft}" "${target}" "${soft}" >&2
  fi
}

main() {
  local sign=""
  if [[ "${1:-}" == "${IN_SLOT_OPTION}" ]]; then
    sign="${2:?}"
    # mkdir, not a redirect: a path given by hand is never emptied
    mkdir -- "${sign}"
  fi

  # Exported at main entry so EVERY child — bats, unittest, pytest and anything they
  # spawn — inherits it. Without it a child that imports a module drops __pycache__
  # into a corpus directory, which the live recovery-repo snapshot screen refuses as
  # untracked (scripts/snapshot-live-repos.sh). Daemon, operator and manual runs all
  # pass through this one entry point.
  export PYTHONDONTWRITEBYTECODE=1

  command -v bats >/dev/null 2>&1 || {
    printf 'run-bats-parallel: bats not found (brew install bats-core)\n' >&2
    exit 1
  }
  # GNU parallel is a HARD dependency of `bats --jobs` — without it bats silently
  # falls back to serial, so loud-fail here rather than run an unintended sequential pass.
  command -v parallel >/dev/null 2>&1 || {
    printf 'run-bats-parallel: GNU parallel not found — required by bats --jobs (brew install parallel)\n' >&2
    exit 1
  }
  # python3 carries stages 2, 3 and 4. Absent, all three would contribute rc 0 and the
  # green gate would pass on a suite half of which never ran — loud-fail instead.
  command -v python3 >/dev/null 2>&1 || {
    printf 'run-bats-parallel: python3 not found — required by the %s and %s unittest stages\n' \
      "${HOOKS_TEST_ROOT}" "${AUTOAGENT_TEST_ROOT}" >&2
    exit 1
  }
  # Presence is not usability, and the three checks above only answer presence. Probed
  # in the same block so a toolchain verdict is reached before any stage costs time.
  probe_git_usable
  probe_test_python
  # Behind the probes, so an unusable toolchain is refused without a wait.
  if [[ -z "${sign}" ]]; then run_in_heavy_slot; fi
  raise_open_file_limit

  local job_count="${GA_HEAVY_JOBS:-}"
  if [[ -n "${job_count}" && ! "${job_count}" =~ ^[1-9][0-9]{0,4}$ ]]; then
    printf 'run-bats-parallel: WARN — GA_HEAVY_JOBS is not a job count; using the host core count\n' >&2
    job_count=""
  fi
  # macOS ships no nproc (GNU coreutils only); sysctl hw.ncpu is the BSD core source.
  if [[ -z "${job_count}" ]] && command -v sysctl >/dev/null 2>&1; then
    job_count="$(sysctl -n hw.ncpu 2>/dev/null || true)"
  fi
  if [[ -z "${job_count}" ]] && command -v nproc >/dev/null 2>&1; then
    job_count="$(nproc)"
  fi
  [[ -n "${job_count}" ]] || job_count=4

  local total_t0="${SECONDS}"

  printf 'run-bats-parallel: bats --jobs %s --no-parallelize-within-files over %s\n' \
    "${job_count}" "${TEST_ROOTS[*]}" >&2

  # Stage 1 starts from an empty scratch cwd on absolute roots → a script inheriting the
  # bats cwd resolves a cwd-relative path outside the repository. A failed mktemp or cd
  # ends the run here under set -e, never folded into WORST_RC as a red suite.
  local bats_roots=() root
  for root in "${TEST_ROOTS[@]}"; do
    bats_roots+=("${REPO_ROOT}/${root}")
  done
  BATS_CWD_DIR="$(mktemp -d -t run-bats-parallel-cwd.XXXXXX)"
  cd -- "${BATS_CWD_DIR}"

  run_stage 'stage 1/4 bats' run_bats_roots "${job_count}" "${bats_roots[@]}"

  # The python stages name their roots relative to the repository.
  cd -- "${REPO_ROOT}"

  # The unittest suites are hermetic under a sandbox HOME (they write nothing below it)
  # ONLY once GA_DATA_ROOT is scrubbed with it: ga_paths.get_base_root PREFERS
  # GA_DATA_ROOT and falls back to $HOME/.glass-atrium, so redirecting HOME alone leaves
  # an ambient GA_DATA_ROOT (a sandbox install, an outer test harness) pointing a module
  # that forgets its own sandbox at the live data root — silently, since the redirected
  # HOME then reads clean. ATRIUM_UPDATE_STATE_DIR is the update-side twin of that seam.
  # This is the same scrub hooks/test/suite-hermeticity.bats applies to the identical
  # discover run; the two are kept identical on purpose, so the probe cannot read green
  # under conditions this stage does not share.
  SANDBOX_ROOT="$(mktemp -d -t run-bats-parallel-home.XXXXXX)"
  mkdir -p "${SANDBOX_ROOT}/hooks" "${SANDBOX_ROOT}/autoagent"
  # never created — the dead PGHOST every python stage runs on (PG_ROUTING_SCRUB)
  local dead_pghost="PGHOST=${SANDBOX_ROOT}/no-pg-socket"

  run_stage "stage 2/4 ${HOOKS_TEST_ROOT} unittest" \
    env "${PYTHON_STAGE_SCRUB[@]}" \
    "HOME=${SANDBOX_ROOT}/hooks" "${dead_pghost}" \
    python3 -m unittest discover -s "${HOOKS_TEST_ROOT}" -p 'test_*.py'

  # Stage 3 is the autoagent twin of stage 2 and is NOT conditional: autoagent/test is a
  # manifest member (its *.py suites ship to every live install), and daemon-apply.sh's
  # own T1a precondition already refuses to run when the root is absent. So absence here
  # means a broken install, not a thin environment — and `unittest discover` against a
  # missing -s exits non-zero on its own, which is the loud outcome that case deserves.
  # Guarding it the way stage 4 guards pytest would convert a broken install into a
  # silent pass, which is the failure this stage exists to close.
  #
  # Its env differs from stage 2's in the sandbox HOME alone — both run under
  # PYTHON_STAGE_SCRUB, which adds to DAEMON_ENV_SCRUB two names stage 1 leaves set.
  # autoagent/test/suite-hermeticity.bats scrubs the same set on the identical discover
  # run, so the probe cannot read green under conditions this stage does not share.
  run_stage "stage 3/4 ${AUTOAGENT_TEST_ROOT} unittest" \
    env "${PYTHON_STAGE_SCRUB[@]}" \
    "HOME=${SANDBOX_ROOT}/autoagent" "${dead_pghost}" \
    python3 -m unittest discover -s "${AUTOAGENT_TEST_ROOT}" -p 'test_*.py'

  # Stage 4 is conditional: the live install has no pytest, and the honest outcome
  # there is a LOUD skip (one stderr line naming the interpreter) rather than a silent
  # pass. The probe's own stderr is suppressed because the skip line below is the
  # message the operator should read — the ModuleNotFoundError traceback is noise.
  #
  # The data-root scrub is the SAME as stage 2's and for the same reason. The sandbox
  # HOME deliberately is NOT: psycopg is reachable only through the user site-packages
  # dir, which lives UNDER $HOME, so a redirect drops it from the probed interpreter's
  # sys.path and test_pg_dual_write_exit_contract.py silently degrades from 5 pinned
  # exit branches to 2 (measured 2026-09-01: 205 passed with the real HOME, 202 passed
  # + 3 skipped with a sandbox one; the scrub alone changes nothing either way). Trading
  # a real assertion for a silent skip is the wrong side of that bargain. RESIDUAL, so
  # nobody reads the omission as "stage 3 is hermetic": it is not. The one escape this
  # left — an agent_lifecycle delete moving its fixture into $HOME/.Trash — is closed
  # test-side (scripts/test/test_inject_sync.py redirects HOME for those two tests and
  # asserts the move landed), and a whole-suite probe under a sandbox HOME now writes
  # nothing. What is still absent is the STRUCTURAL guarantee: nothing stops a module
  # added later from writing under HOME, which is exactly what the sandbox would buy.
  if python3 -c 'import pytest' >/dev/null 2>&1; then
    run_stage "stage 4/4 ${SCRIPTS_TEST_ROOT} pytest" \
      env "${PYTHON_STAGE_SCRUB[@]}" "${dead_pghost}" \
      python3 -m pytest "${SCRIPTS_TEST_ROOT}/" --color=no
  else
    local python3_path
    python3_path="$(command -v python3)"
    printf 'run-bats-parallel: [stage 4/4 %s pytest] SKIPPED — pytest is not importable by %s (0s)\n' \
      "${SCRIPTS_TEST_ROOT}" "${python3_path}" >&2
  fi

  printf 'run-bats-parallel: stages complete rc=%s (total %ss)\n' \
    "${WORST_RC}" "$((SECONDS - total_t0))" >&2
  # left at the end alone, so a run cut short leaves no rc
  if [[ -n "${sign}" ]]; then printf '%s\n' "${WORST_RC}" >"${sign}/rc"; fi
  exit "${WORST_RC}"
}

main "$@"
