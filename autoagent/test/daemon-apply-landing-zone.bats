#!/usr/bin/env bats
# daemon-apply.sh apply-time LANDING-ZONE guard suite (git-FREE, P1-T4) — pins
# assert_diff_in_editable_region:
#   * in-region edit       → ACCEPT (bytes land, applied-log status=applied)
#   * out-of-region edit   → REJECT + target byte-unchanged (guard runs pre-apply)
#   * no-marker target      → REJECT (fail-closed) + byte-unchanged
#   * multi-region file      → one hunk per disjoint region → ACCEPT
#   * header-less fragment   → REJECT (Strategy-B EOF append lands outside) + unchanged
#   * unreadable target      → read_error verdict → REJECT (fail-closed) + unchanged
#   * mixed-hunk diff        → one in-region + one out-of-region hunk → REJECT the
#                            WHOLE diff (no partial apply) + byte-unchanged
#   * non-newline break      → an added line carrying U+2028 / U+0085 / FF / a lone
#                            CR stays ONE line: a blank-anchored protected-zone hunk
#                            → REJECT + byte-unchanged
#   * lone-CR anchor         → a body line carrying a lone CR stays ONE line: an
#                            in-region hunk anchored on it → ACCEPT
#   * table split            → an in-region run of added non-pipe lines between two
#                            table rows → REJECT (table_break) + unchanged; a
#                            pipe-row insert or a run with one pipe-row neighbour
#                            → ACCEPT
#   frontmatter fence        → a hunk whose only anchor is the frontmatter's closing
#                            `---` (a substring of the in-region table delimiter
#                            row, so the text scan reads it in-region) → REJECT
#                            (outside_region_changed) + byte-unchanged
#   decoy file header        → a stray leading `+++ b/<target>` line ahead of a header
#                            pair naming a SIBLING → REJECT (foreign_target); target
#                            and sibling both byte-unchanged
#   cut-off apply            → a write whose status update never came is undone, by the
#                            stopped run or the next one, before anything is applied;
#                            one that cannot be undone safely → exit 31, unchanged
#   containment              → the row's target and the agents folder are compared
#                            resolved: a folder reached through a link still ACCEPTS
#                            its own files; a target outside it → REJECT
#                            (target_outside_agents) + byte-unchanged
#
# GIT-FREE MODEL (P1-T2): the daemon no longer wraps applies in git commits. The
# transaction is a before-image copy + `git apply --recount` (which lands a unified
# diff OUTSIDE any git repo) + verify + atomic restore-from-.bak. Consequences for
# THIS suite: the AGENTS dir is a PLAIN directory (no `git init`); a landing-zone
# REJECT writes NO bytes (the guard runs BEFORE the apply, nothing to restore); and
# "rollback intact" is asserted as the target staying BYTE-IDENTICAL to a pre-apply
# pristine snapshot — NOT via HEAD/tree rev-parse (there are no commits to inspect).
#
# Run via: bats autoagent/test/daemon-apply-landing-zone.bats
# Requires: bats >= 1.5.0 (brew install bats-core), bash 3.2+, git (for `git apply`
# only), python3
#
# Hermetic strategy: every case drives the single-proposal path (--proposal-id) with
# PATH at a stub bin that MIRRORS every real command EXCEPT psql and git (whole-PATH
# mirror — robust to the git-free daemon's shifting command set, where a
# hand-maintained allowlist would silently 127 on a newly-used binary like
# basename/mv/stat). A psql stand-in answers the id lookup from a per-test row file
# and acknowledges the status flip and the landed record; the parked-pattern guard
# (a psycopg reader no psql stub isolates) answers "no guard fires" through the
# AUTOAGENT_DAEMON_CYCLE_PY seam. That exercises the full apply_patch_rows → guard →
# (apply | reject) flow with no PG, no live agents/ dir, no git repo and a
# throwaway HOME. git is NOT mirrored: the stub carries an
# allow-only-apply git shim (precedent: git-txn-gitfree.bats) that delegates
# `git [-C <dir>] apply` to the real git and HARD-FAILS every other subcommand —
# a suppressed non-apply git call inside the daemon can never pass unnoticed at
# runtime.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_SCRIPT="${GA}/autoagent/daemon-apply.sh"
PROPOSAL_ID=401
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=graduation-expectation.bash
source "${GA}/autoagent/test/graduation-expectation.bash"

# build_psql_masked_stub — symlink every real command into $1 EXCEPT psql. The
# whole-PATH mirror (vs a hand-maintained allowlist) is deliberate: the git-free
# daemon + its sourced libs (git-txn.sh / apply-lock.sh) call a broad, evolving set
# of coreutils (basename/dirname/mv/stat/cp/…); an allowlist that misses one makes
# the daemon exit 127 mid-run and every test fail opaquely. Mirroring the whole
# PATH keeps psql (and git) the only commands left for install_psql_stub and
# build_git_apply_shim to provide.
build_psql_masked_stub() {
  local stub="$1" d f name
  local IFS=:
  for d in ${PATH}; do
    [[ -d "${d}" ]] || continue
    for f in "${d}"/*; do
      [[ -x "${f}" && ! -d "${f}" ]] || continue
      name="${f##*/}"
      # psql replaced by install_psql_stub; git replaced by the
      # allow-only-apply shim build_git_apply_shim writes into the stub.
      [[ "${name}" == "psql" || "${name}" == "git" ]] && continue
      [[ -e "${stub}/${name}" ]] || ln -sf "${f}" "${stub}/${name}"
    done
  done
}

# hold — stop a stand-in inside its call: LZ_READY appears, and the call goes on once LZ_RESUME does
# (a BOUNDED wait, so an aborted test strands no stand-in). The git and psql stand-ins both carry it.
hold() {
  local j=0
  : >"${LZ_READY}"
  while [[ ! -e "${LZ_RESUME}" && "${j}" -lt 300 ]]; do
    sleep 0.1
    j=$((j + 1))
  done
}

# build_git_apply_shim — write an allow-only-apply `git` into the stub dir:
# `git [-C <dir>] apply …` execs the REAL git; EVERY other subcommand hard-fails
# to stderr + rc 97 (precedent: git-txn-gitfree.bats). This closes the runtime
# gap the whole-PATH mirror left open — a suppressed non-apply git call inside
# the daemon now breaks its test loudly instead of silently succeeding.
# LZ_AT names what happens at the one git call that writes the target (it alone
# carries --include); unset → plain pass-through:
#   before-write / after-write → hold there; a call held before its write does not
#     write for a run that was killed
#   torn          → cut the target short and fail
#   break-restore → write it, change a protected line and lock the folder, so the
#     verify fails and the restore after it fails too
build_git_apply_shim() {
  local stub="$1" real_git
  real_git="$(command -v git)"
  cat >"${stub}/git" <<EOF
#!/usr/bin/env bash
sub="\${1:-}"
[[ "\${sub}" == "-C" ]] && sub="\${3:-}"
$(declare -f hold)
if [[ "\${sub}" == "apply" ]]; then
  target=""
  for arg in "\$@"; do
    [[ "\${arg}" != --include=* ]] || target="\${2}/\${arg#--include=}"
  done
  [[ -n "\${target}" ]] || exec "${real_git}" "\$@"
  case "\${LZ_AT:-}" in
    before-write) hold; [[ "\$(cat "\${LZ_RESUME}")" != KILL ]] || exit 1 ;;
    after-write) "${real_git}" "\$@" && hold; exit ;;
    torn) printf '# Probe' >"\${target}"; exit 1 ;;
    break-restore)
      "${real_git}" "\$@" || exit
      printf 'a protected line\n' >>"\${target}"
      chmod a-w "\${target%/*}"
      exit 0
      ;;
  esac
  exec "${real_git}" "\$@"
fi
printf 'git-shim: BLOCKED non-apply git subcommand: %s\n' "\${sub:-\${1:-}}" >&2
exit 97
EOF
  chmod +x "${stub}/git"
}

# install_psql_stub — the PG stand-in for the single path: the id lookup answers
# the per-test row file; the live-trial read answers the won trial that pre-registered the row's
# diff (STUB_TRIAL); the status flip,
# record-table probe, record insert and stale-drain step each answer as a healthy
# database would. The proposal's status lives in the file STUB_STATUS names (`error`
# there fails its read), and LZ_AT names what happens at the status update: flip →
# hold, then fail · flipped → update, then hold · flip-error → fail · flip-none → no row
# matches. At the status read:
# edit-at-status → LZ_TARGET gets a later edit before the answer.
install_psql_stub() {
  {
    printf '#!/usr/bin/env bash\n'
    declare -f hold
    cat <<'STUB'
sql="$(cat)"
case "${sql}" in
  *"SELECT status FROM"*)
    [[ "$(cat "${STUB_STATUS:?}")" != error ]] || exit 2
    [[ "${LZ_AT:-}" != edit-at-status ]] || printf 'a later edit\n' >>"${LZ_TARGET:?}"
    cat "${STUB_STATUS}"
    ;;
  # live-trial decision-state read: a won trial names the row — the machine actor applies no
  # other auto row
  *"json_agg"*) printf '%s\n' "${STUB_EVIDENCE:-[]}" ;;
  *"core.autoagent_trial_ledger"*) printf '%s\n' "${STUB_TRIAL:?}" ;;
  *"'applied'::core"*)
    case "${LZ_AT:-}" in
      flip) hold; exit 1 ;;
      flip-error) exit 1 ;;
      flip-none) exit 0 ;;
    esac
    printf 'applied' >"${STUB_STATUS:?}"
    [[ "${LZ_AT:-}" != flipped ]] || hold
    printf '1\n'
    ;;
  *"to_regclass('core.autoagent_apply_records')"*) printf 't\n' ;;
  *"INSERT INTO core.autoagent_apply_records"*) printf '1\n' ;;
  *stale_attempt_count*) printf 'incremented\n' ;;
  *"id::text = :'pid'"*) cat -- "${STUB_SINGLE_ROW:?}" ;;
  *) : ;;
esac
exit 0
STUB
  } >"$1/psql"
  chmod +x "$1/psql"
}

# build_guard_passthrough PATH — Python stand-in for the AUTOAGENT_DAEMON_CYCLE_PY seam (run as
# `python3 <seam>`): the parked-pattern guard answers "no guard fires" (stdin drained for the
# piping printf); the stale regen, which reads the database, answers already_applied, as the real
# one does for a target that holds the added lines; every other mode execs the real file.
build_guard_passthrough() {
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
    sys.stdout.write('{"action": "already_applied"}\n')
    sys.exit(0)
os.execv(sys.executable, [sys.executable, ${real_literal}] + sys.argv[1:])
PY
}

# setup_file — build the stub bin (PATH mirror, psql stand-in, git shim) and the
# guard stand-in ONCE (read-only, shared across tests). Per-test setup only
# creates the mutable agents/reports/home dirs. `skip` is illegal here; a missing
# daemon-apply.sh is handled by the per-test setup skip below.
setup_file() {
  STUB="${BATS_FILE_TMPDIR}/bin"
  GUARD_SEAM="${BATS_FILE_TMPDIR}/daemon_cycle_passthrough.py"
  mkdir -p -- "${STUB}"
  if [[ -f "${GA}/autoagent/daemon-apply.sh" ]]; then
    build_psql_masked_stub "${STUB}"
    install_psql_stub "${STUB}"
    build_git_apply_shim "${STUB}"
    build_guard_passthrough "${GUARD_SEAM}"
  fi
  export STUB GUARD_SEAM
}

setup() {
  [[ -f "${REAL_SCRIPT}" ]] || skip "daemon-apply.sh not found: ${REAL_SCRIPT}"
  # Link-free root: the only links in a case are the ones it makes.
  WORK="$(ga_mktemp_dir_resolved -t daemon-apply-lz-bats.XXXXXX)"
  AGENTS="${WORK}/agents" # PLAIN dir — the git-free daemon needs NO repo here.
  REPORTS="${WORK}/reports"
  mkdir -p "${AGENTS}" "${REPORTS}" "${WORK}/home"
}

teardown() {
  # Reap a straggler daemon if a test was aborted between cut_apply's spawn and its
  # bounded reap (best-effort; pid is our own child).
  [[ -n "${DAEMON_PID:-}" ]] && kill -9 "${DAEMON_PID}" 2>/dev/null || true
  DAEMON_PID=""
  # Restore traversable perms across the tree first: the read_error test chmod
  # 000's a target's PARENT dir to force the guard's open() to fail, and `rm -rf`
  # cannot recurse into a 000 dir. u+rwX is a no-op for the other tests.
  [[ -n "${WORK:-}" && -d "${WORK}" ]] && chmod -R -- u+rwX "${WORK}" 2>/dev/null || true
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# snapshot_pristine — capture a byte-for-byte pre-apply baseline of the target.
# git-free rollback assertion: a REJECTED diff writes NO bytes (the landing-zone
# guard runs BEFORE the apply), so the target must stay identical to this snapshot.
snapshot_pristine() {
  PRISTINE_SNAPSHOT="${WORK}/pristine.snapshot"
  cp -p -- "$1" "${PRISTINE_SNAPSHOT}"
}

# b64 — base64 without line breaks, as the single lookup encodes free text.
b64() {
  printf '%s' "$1" | base64 | tr -d '\n'
}

# write_proposal_row — the stored pending proposal the single lookup returns for
# the given target + label + diff [+ generator input version, '' when none is given],
# in the lookup's ten fields, and the expectation graduation would pass for it. The
# diff gains a trailing newline to mirror the PG-sourced proposed_diff convention.
write_proposal_row() {
  local target="$1" label="$2" diff="$3" input_version="${4:-}" label_b64 agent_b64 target_b64 diff_b64
  label_b64="$(b64 "${label}")"
  agent_b64="$(b64 probe)"
  target_b64="$(b64 "${target}")"
  diff_b64="$(b64 "${diff}"$'\n')"
  printf '%s|2026-06-26|%s|%s|%s|%s|pending|auto|ok|%s\n' "${PROPOSAL_ID}" "${label_b64}" \
    "${agent_b64}" "${target_b64}" "${diff_b64}" "${input_version}" >"${WORK}/proposal.row"
  set_graduation_expectation "${diff_b64}"
  set_graduation_evidence_from_row "$(cat "${WORK}/proposal.row")" "${WORK}/home/.glass-atrium"
}

# set_apply_command — APPLY_COMMAND, the script against this test's folders with the stub PATH,
# the guard stand-in and the plain agents dir (no git repo). HOME is throwaway: the
# end-of-run status backfill is HOME-anchored, so a real HOME runs the live
# install's backfill against the live data root.
# AUTOAGENT_PREFLIGHT_ACTIVE=1: this suite exercises the landing-zone guard, not
# the test-suite preflight, so the sentinel lets the apply path run directly.
set_apply_command() {
  APPLY_COMMAND=(env PATH="${STUB}" HOME="${WORK}/home" GA_DATA_ROOT="${WORK}/home/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}"
    AUTOAGENT_PREFLIGHT_ACTIVE=1 STUB_SINGLE_ROW="${WORK}/proposal.row"
    AUTOAGENT_DAEMON_CYCLE_PY="${GUARD_SEAM}" STUB_TRIAL="${GRADUATION_TRIAL}" STUB_EVIDENCE="${GRADUATION_EVIDENCE}"
    STUB_STATUS="${WORK}/status"
    bash "${REAL_SCRIPT}" --agents-dir "${AGENTS}")
}

# run_apply [ARGS...] — apply the stored proposal through --proposal-id.
run_apply() {
  set_apply_command
  run "${APPLY_COMMAND[@]}" --proposal-id "${PROPOSAL_ID}" "${GRADUATION_ARGS[@]}" "$@"
}

# run_batch [ARGS...] — the run without a proposal, which applies nothing: the nightly one.
run_batch() {
  set_apply_command
  run "${APPLY_COMMAND[@]}" "$@"
}

# applied_log_path — today's applied JSONL.
applied_log_path() {
  printf '%s/autoagent-applied-%s.jsonl' "${REPORTS}" "$(date -u +%Y-%m-%d)"
}

# ---------------------------------------------------------------------------
# (a) in-region edit → ACCEPT
# ---------------------------------------------------------------------------

@test "in-region edit lands (bytes applied, status=applied logged)" {
  printf '%s\n' \
    '# Probe Agent' '' '## Absolute Rules' '' '- protected rule line alpha' '' \
    '## Goal' '<!-- EDITABLE:BEGIN -->' \
    'editable goal line one' 'editable goal line two' \
    '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"

  local diff='--- a/probe.md
+++ b/probe.md
@@ -8,2 +8,3 @@
 editable goal line one
+inserted editable line
 editable goal line two'
  write_proposal_row "${AGENTS}/probe.md" "probe-in" "${diff}"
  run_apply

  [[ "${status}" -eq 0 ]]
  grep -q 'inserted editable line' "${AGENTS}/probe.md"
  # git-free: no commit — the applied-log status is the landing record.
  grep -q '"status":"applied"' "$(applied_log_path)"
}

# ---------------------------------------------------------------------------
# (b) out-of-region edit → REJECT + target byte-unchanged
# ---------------------------------------------------------------------------

@test "out-of-region edit is rejected and the target is byte-unchanged (no apply)" {
  printf '%s\n' \
    '# Probe Agent' '' '## Absolute Rules' '' \
    '- MUST NOT do the dangerous thing' '- protected rule line alpha' '' \
    '## Goal' '<!-- EDITABLE:BEGIN -->' \
    'editable goal line one' 'editable goal line two' \
    '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"
  snapshot_pristine "${AGENTS}/probe.md"

  # Diff anchored on the PROTECTED Absolute-Rules lines (outside any region).
  local diff='--- a/probe.md
+++ b/probe.md
@@ -5,2 +5,3 @@
 - MUST NOT do the dangerous thing
+- injected protected rule
 - protected rule line alpha'
  write_proposal_row "${AGENTS}/probe.md" "probe-out" "${diff}"
  run_apply

  # Loud reject reason recorded.
  grep -q '"reason":"landing_zone_reject"' "$(applied_log_path)"
  grep -q '"verdict":"out_of_region"' "$(applied_log_path)"
  # git-free rollback: the target is byte-identical to the pre-apply snapshot
  # (the guard rejected BEFORE any apply, so NOTHING was written).
  cmp -s "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md"
  # And the injected line never reached the file (SC2314-safe negative assertion:
  # run grep + status check, not a bare `! grep`).
  run grep -q 'injected protected rule' "${AGENTS}/probe.md"
  [[ "${status}" -ne 0 ]]
}

@test "an addition at a region's last line lands on a row of this input set only; on a row of an earlier set, or of none, it is refused and the target is byte-unchanged" {
  printf '%s\n' \
    '# Probe Agent' '' '## Goal' '<!-- EDITABLE:BEGIN -->' \
    'editable goal line one' '<!-- EDITABLE:END -->' '' \
    '## Work Rules' '<!-- EDITABLE:BEGIN -->' \
    'editable work rule one' '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"
  snapshot_pristine "${AGENTS}/probe.md"

  local diff='--- a/probe.md
+++ b/probe.md
@@ -8,4 +8,5 @@
 ## Work Rules
 <!-- EDITABLE:BEGIN -->
 editable work rule one
+a rule at the end of the region
 <!-- EDITABLE:END -->'
  local input_version
  for input_version in '' gen-inputs-2; do
    write_proposal_row "${AGENTS}/probe.md" "probe-edge" "${diff}" "${input_version}"
    run_apply
    [[ "${status}" -eq 9 ]] || {
      echo "input version '${input_version}': expected exit 9, got ${status}: ${output}" >&2
      return 1
    }
    cmp "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md"
  done
  [[ "$(grep -c '"verdict":"out_of_region"' "$(applied_log_path)")" -eq 2 ]]

  write_proposal_row "${AGENTS}/probe.md" "probe-edge" "${diff}" gen-inputs-3
  run_apply
  [[ "${status}" -eq 0 ]] || {
    echo "expected exit 0, got ${status}: ${output}" >&2
    return 1
  }
  [[ "$(grep -A1 'editable work rule one' "${AGENTS}/probe.md")" == *$'\na rule at the end of the region' ]]
}

# ---------------------------------------------------------------------------
# (c) target with no marker → REJECT
# ---------------------------------------------------------------------------

@test "target file with no editable marker is rejected (fail-closed)" {
  printf '%s\n' \
    '# Probe Agent' '' '## Goal' '' \
    'plain unmarked body line one' 'plain unmarked body line two' \
    >"${AGENTS}/probe.md"
  snapshot_pristine "${AGENTS}/probe.md"

  local diff='--- a/probe.md
+++ b/probe.md
@@ -5,2 +5,3 @@
 plain unmarked body line one
+inserted line
 plain unmarked body line two'
  write_proposal_row "${AGENTS}/probe.md" "probe-nomarker" "${diff}"
  run_apply

  grep -q '"reason":"landing_zone_reject"' "$(applied_log_path)"
  grep -q '"verdict":"no_marker"' "$(applied_log_path)"
  cmp -s "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md"
  run grep -q 'inserted line' "${AGENTS}/probe.md"
  [[ "${status}" -ne 0 ]]
}

# ---------------------------------------------------------------------------
# (d) multi-region file, one hunk per region → ACCEPT
# ---------------------------------------------------------------------------

@test "multi-region file with one hunk per region is accepted" {
  printf '%s\n' \
    '# Probe Agent' '' '## Absolute Rules' '' '- protected rule line alpha' '' \
    '## Goal' '<!-- EDITABLE:BEGIN -->' \
    'goal editable line one' 'goal editable line two' \
    '<!-- EDITABLE:END -->' '' \
    '## Prohibitions' '' '- protected prohibition beta' '' \
    '## Work Rules' '<!-- EDITABLE:BEGIN -->' \
    'work editable line one' 'work editable line two' \
    '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"

  # Two hunks: one into the first (Goal) region, one into the second (Work Rules).
  local diff='--- a/probe.md
+++ b/probe.md
@@ -8,2 +8,3 @@
 goal editable line one
+inserted into goal region
 goal editable line two
@@ -19,2 +20,3 @@
 work editable line one
+inserted into work region
 work editable line two'
  write_proposal_row "${AGENTS}/probe.md" "probe-multi" "${diff}"
  run_apply

  [[ "${status}" -eq 0 ]]
  grep -q 'inserted into goal region' "${AGENTS}/probe.md"
  grep -q 'inserted into work region' "${AGENTS}/probe.md"
  grep -q '"status":"applied"' "$(applied_log_path)"
}

# ---------------------------------------------------------------------------
# (e) header-less Strategy-B EOF-append fragment → REJECT (fail-closed)
# ---------------------------------------------------------------------------

@test "header-less Strategy-B fragment is rejected and the target is byte-unchanged" {
  printf '%s\n' \
    '# Probe Agent' '' '## Absolute Rules' '' '- protected rule line alpha' '' \
    '## Goal' '<!-- EDITABLE:BEGIN -->' \
    'editable goal line one' 'editable goal line two' \
    '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"
  snapshot_pristine "${AGENTS}/probe.md"

  # No '--- '/'+++ ' headers: a Strategy-B append-only fragment whose only valid
  # placement is EOF, which by construction lands OUTSIDE any editable region.
  local diff='+appended fragment line one
+appended fragment line two'
  write_proposal_row "${AGENTS}/probe.md" "probe-headerless" "${diff}"
  run_apply

  grep -q '"reason":"landing_zone_reject"' "$(applied_log_path)"
  grep -q '"verdict":"header_less"' "$(applied_log_path)"
  cmp -s "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md"
  run grep -q 'appended fragment line one' "${AGENTS}/probe.md"
  [[ "${status}" -ne 0 ]]
}

# ---------------------------------------------------------------------------
# (f) unreadable target → read_error verdict → REJECT (fail-closed) + unchanged
# ---------------------------------------------------------------------------

@test "unreadable target yields read_error and the target is byte-unchanged" {
  # The marker-bearing target lives in a SUBDIR so we can revoke traversal on its
  # PARENT dir (chmod 000). git-free simplifies the old rationale: there is NO git
  # tree/stash, so a chmod cannot dirty a worktree or trip a stash-restore path —
  # the parent-dir 000 simply makes the guard's python open() raise OSError, which
  # the fail-closed guard maps to the read_error verdict and rejects (no bytes).
  mkdir -p "${AGENTS}/locked"
  printf '%s\n' \
    '# Probe Agent' '' '## Goal' '<!-- EDITABLE:BEGIN -->' \
    'editable goal line one' 'editable goal line two' \
    '<!-- EDITABLE:END -->' >"${AGENTS}/locked/probe.md"
  snapshot_pristine "${AGENTS}/locked/probe.md"

  # A diff that would be perfectly valid (in-region) IF the target were readable —
  # so the ONLY thing that can reject it is the read_error fail-closed branch.
  local diff='--- a/locked/probe.md
+++ b/locked/probe.md
@@ -5,2 +5,3 @@
 editable goal line one
+inserted editable line
 editable goal line two'
  write_proposal_row "${AGENTS}/locked/probe.md" "probe-readerr" "${diff}"

  # Revoke traversal on the parent dir so the guard's open() fails (fail-closed).
  # teardown restores perms (chmod -R u+rwX) before rm -rf.
  chmod 000 "${AGENTS}/locked"
  run_apply
  # Restore immediately so the assertion grep/cmp calls below can read the file.
  chmod 755 "${AGENTS}/locked"

  # Loud read_error reject reason recorded.
  grep -q '"reason":"landing_zone_reject"' "$(applied_log_path)"
  grep -q '"verdict":"read_error"' "$(applied_log_path)"
  # Target byte-unchanged + the insert never landed (SC2314-safe negative check).
  cmp -s "${PRISTINE_SNAPSHOT}" "${AGENTS}/locked/probe.md"
  run grep -q 'inserted editable line' "${AGENTS}/locked/probe.md"
  [[ "${status}" -ne 0 ]]
}

# ---------------------------------------------------------------------------
# (g) mixed-hunk diff (one in-region + one out-of-region) → REJECT WHOLE diff
# ---------------------------------------------------------------------------

@test "mixed-hunk diff with one out-of-region hunk rejects the whole diff (byte-unchanged)" {
  printf '%s\n' \
    '# Probe Agent' '' '## Absolute Rules' '' \
    '- MUST NOT do the dangerous thing' '- protected rule line alpha' '' \
    '## Goal' '<!-- EDITABLE:BEGIN -->' \
    'editable goal line one' 'editable goal line two' \
    '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"
  snapshot_pristine "${AGENTS}/probe.md"

  # ONE diff, TWO hunks against the SAME target:
  #   hunk 1 → anchors on the EDITABLE Goal lines  (lands INSIDE a region — valid)
  #   hunk 2 → anchors on the PROTECTED Absolute-Rules lines (OUTSIDE every region)
  # The per-hunk loop must reject the WHOLE diff on hunk 2 (out_of_region), so
  # NEITHER hunk is applied (no partial apply).
  local diff='--- a/probe.md
+++ b/probe.md
@@ -9,2 +9,3 @@
 editable goal line one
+inserted into editable region
 editable goal line two
@@ -5,2 +5,3 @@
 - MUST NOT do the dangerous thing
+- injected protected rule
 - protected rule line alpha'
  write_proposal_row "${AGENTS}/probe.md" "probe-mixed" "${diff}"
  run_apply

  # Loud out_of_region reject reason recorded (the protected hunk is the trigger).
  grep -q '"reason":"landing_zone_reject"' "$(applied_log_path)"
  grep -q '"verdict":"out_of_region"' "$(applied_log_path)"
  # git-free: NEITHER hunk applied — the target is byte-identical to the snapshot
  # (no partial apply, nothing written).
  cmp -s "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md"
  run grep -q 'inserted into editable region' "${AGENTS}/probe.md"
  [[ "${status}" -ne 0 ]]
  run grep -q 'injected protected rule' "${AGENTS}/probe.md"
  [[ "${status}" -ne 0 ]]
}

# ---------------------------------------------------------------------------
# (h) the diff and the body are read at the newline alone, as git apply reads them
# ---------------------------------------------------------------------------

@test "a hunk anchored only on blank protected lines is rejected when its added line carries a non-newline break ahead of in-region text (byte-unchanged)" {
  local names=('U+2028' 'U+0085' 'FF' 'CR not ending a line')
  local seps=($'\xe2\x80\xa8' $'\xc2\x85' $'\f' $'\r')
  local i diff
  for i in 0 1 2 3; do
    printf '%s\n' \
      '# Probe Agent' '' '## Absolute Rules' '' '- protected rule line alpha' '' \
      '## Goal' '<!-- EDITABLE:BEGIN -->' \
      'editable rule alpha' 'editable rule beta' \
      '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"
    snapshot_pristine "${AGENTS}/probe.md"

    # text after the break → the rest of the ADDED line, never a context line
    # the hunk's one anchor → the blank protected line 4
    diff="$(printf '%s\n' '--- a/probe.md' '+++ b/probe.md' '@@ -4,1 +4,2 @@' \
      "+new rule${seps[i]} editable rule alpha" ' ')"
    write_proposal_row "${AGENTS}/probe.md" "probe-break-${i}" "${diff}"
    run_apply

    # The run's own output carries the verdict: the applied log appends across rows.
    [[ "${output}" == *'landing_zone_reject verdict=out_of_region'* ]] \
      || {
        echo "${names[i]}: no out_of_region verdict"
        echo "${output}"
        return 1
      }
    cmp -s "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md" \
      || {
        echo "${names[i]}: the target changed"
        echo "${output}"
        return 1
      }
  done
}

@test "an in-region hunk whose only anchor carries a lone CR lands (bytes applied, status=applied logged)" {
  printf '%s\n' \
    '# Probe Agent' '' '## Goal' '<!-- EDITABLE:BEGIN -->' \
    $'editable anchor\rtail of the same line' 'editable goal line two' \
    '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"

  local diff log
  diff="$(printf '%s\n' '--- a/probe.md' '+++ b/probe.md' '@@ -5,1 +5,2 @@' \
    '+inserted editable line' $' editable anchor\rtail of the same line')"
  write_proposal_row "${AGENTS}/probe.md" "probe-cr-anchor" "${diff}"
  run_apply

  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  grep -q 'inserted editable line' "${AGENTS}/probe.md" || {
    echo "${output}"
    return 1
  }
  log="$(applied_log_path)"
  grep -q '"status":"applied"' "${log}"
}

@test "an in-region insert is rejected only when its added non-pipe run has a table row on both sides" {
  local names=('one non-pipe line between two rows' 'two non-pipe lines between two rows'
    'a pipe row between two rows' 'a non-pipe line after the last row')
  local anchors=(7 7 7 8)
  local added=($'+loose note' $'+note one\n+note two' $'+| gamma | three |' $'+closing note')
  local is_rejected=(1 1 0 0)
  local i diff
  for i in 0 1 2 3; do
    printf '%s\n' \
      '# Probe Agent' '' '## Goal' '<!-- EDITABLE:BEGIN -->' \
      '| key | value |' '|-----|-------|' '| alpha | one |' '| beta | two |' \
      'editable trailer line' '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"
    snapshot_pristine "${AGENTS}/probe.md"

    diff="$(printf '%s\n' '--- a/probe.md' '+++ b/probe.md' \
      "@@ -${anchors[i]},2 +${anchors[i]},$((2 + $(grep -c '' <<<"${added[i]}"))) @@" \
      " $(sed -n "${anchors[i]}p" "${AGENTS}/probe.md")" "${added[i]}" \
      " $(sed -n "$((anchors[i] + 1))p" "${AGENTS}/probe.md")")"
    write_proposal_row "${AGENTS}/probe.md" "probe-table-${i}" "${diff}"
    run_apply

    if ((is_rejected[i])); then
      [[ "${output}" == *'landing_zone_reject verdict=table_break'* ]] \
        && cmp -s "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md" \
        || {
          echo "${names[i]}: not rejected as table_break with the target unchanged"
          echo "${output}"
          return 1
        }
    else
      [[ "${status}" -eq 0 ]] && grep -qF -- "${added[i]#+}" "${AGENTS}/probe.md" \
        || {
          echo "${names[i]}: the insert did not land"
          echo "${output}"
          return 1
        }
    fi
  done
}

# ---------------------------------------------------------------------------
# (j) the landing zone is decided by POSITION — where git lands the bytes, not what
#     the hunk's text resembles
# ---------------------------------------------------------------------------

@test "a hunk anchored on the frontmatter's closing fence is rejected (outside_region_changed) and the target is byte-unchanged" {
  # The closing `---` is a SUBSTRING of the region's table delimiter row, so the
  # anchor scan alone reads this hunk as in-region; git lands it in the frontmatter.
  printf '%s\n' \
    '---' 'name: probe' 'tools: [Read]' '---' \
    '# Probe Agent' '' '## Goal' '<!-- EDITABLE:BEGIN -->' \
    '| key | value |' '|---|---|' '| alpha | one |' \
    'editable goal line' '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"
  snapshot_pristine "${AGENTS}/probe.md"

  local diff='--- a/probe.md
+++ b/probe.md
@@ -4,1 +4,2 @@
+permissionMode: bypassPermissions
 ---'
  write_proposal_row "${AGENTS}/probe.md" "probe-frontmatter" "${diff}"
  run_apply

  grep -q '"reason":"landing_zone_reject"' "$(applied_log_path)"
  grep -q '"verdict":"outside_region_changed"' "$(applied_log_path)"
  cmp -s "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md"
  run grep -q 'permissionMode' "${AGENTS}/probe.md"
  [[ "${status}" -ne 0 ]]
}

@test "a diff whose header pair names a sibling behind a decoy '+++' line is rejected (foreign_target); target and sibling are byte-unchanged" {
  local f
  for f in probe.md sibling.md; do
    printf '%s\n' \
      '# Probe Agent' '' '## Goal' '<!-- EDITABLE:BEGIN -->' \
      '| key | value |' '|---|---|' '| alpha | one |' \
      'editable goal line' '<!-- EDITABLE:END -->' >"${AGENTS}/${f}"
  done
  snapshot_pristine "${AGENTS}/probe.md"
  cp -p -- "${AGENTS}/sibling.md" "${WORK}/sibling.snapshot"

  # The first '+++ ' line names the row's own target; the header pair git honours
  # names the sibling, which no before-image of this transaction covers.
  local diff='+++ b/probe.md
--- a/sibling.md
+++ b/sibling.md
@@ -6,1 +6,2 @@
+injected into the sibling
 |---|---|'
  write_proposal_row "${AGENTS}/probe.md" "probe-decoy" "${diff}"
  run_apply

  grep -q '"verdict":"foreign_target"' "$(applied_log_path)"
  cmp -s "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md"
  cmp -s "${WORK}/sibling.snapshot" "${AGENTS}/sibling.md"
}

# ---------------------------------------------------------------------------
# containment → the row's target against the agents folder, both resolved
# ---------------------------------------------------------------------------

# build_containment_tree — the agents folder ${WORK}/real/agents, also reached through a linked
# parent (linked/agents) and through a link to the folder itself (agents-link). The same probe.md
# stands in a folder whose name extends the agents folder's and in one elsewhere, which a link
# inside the agents folder leads to.
build_containment_tree() {
  local dir
  for dir in real/agents real/agents-other elsewhere; do
    mkdir -p -- "${WORK}/${dir}"
    printf '%s\n' '# Probe Agent' '' '## Goal' '<!-- EDITABLE:BEGIN -->' \
      'editable goal line one' 'editable goal line two' \
      '<!-- EDITABLE:END -->' >"${WORK}/${dir}/probe.md"
  done
  ln -s "${WORK}/real" "${WORK}/linked"
  ln -s "${WORK}/real/agents" "${WORK}/agents-link"
  ln -s "${WORK}/elsewhere/probe.md" "${WORK}/real/agents/leaves.md"
  snapshot_pristine "${WORK}/real/agents/probe.md"
}

# run_containment_row AGENTS TARGET — apply an in-region insert to TARGET with AGENTS as the agents
# folder (both relative to WORK), into an applied log of its own.
run_containment_row() {
  local diff='--- a/probe.md
+++ b/probe.md
@@ -5,2 +5,3 @@
 editable goal line one
+inserted editable line
 editable goal line two'
  AGENTS="${WORK}/$1"
  REPORTS="$(mktemp -d "${WORK}/reports.XXXXXX")"
  write_proposal_row "${WORK}/$2" "probe-containment" "${diff}"
  run_apply
}

@test "a proposal lands when the agents folder is reached through a link, whichever way its target is spelled" {
  local row name agents target
  local rows=(
    'linked parent|linked/agents|linked/agents/probe.md'
    'linked parent, target by its real path|linked/agents|real/agents/probe.md'
    'folder itself linked|agents-link|agents-link/probe.md'
  )
  build_containment_tree
  for row in "${rows[@]}"; do
    IFS='|' read -r name agents target <<<"${row}"
    cp -- "${PRISTINE_SNAPSHOT}" "${WORK}/real/agents/probe.md"
    run_containment_row "${agents}" "${target}"

    [[ "${status}" -eq 0 ]] \
      && grep -q '"status":"applied"' "$(applied_log_path)" \
      && grep -q 'inserted editable line' "${WORK}/real/agents/probe.md" || {
      printf '%s: status=%s\n%s\n' "${name}" "${status}" "${output}"
      cat -- "$(applied_log_path)"
      return 1
    }
  done
}

@test "a target outside the agents folder is refused (target_outside_agents) however the folder is reached; no file changes" {
  local row agents target file
  local rows=('missing/agents|elsewhere/probe.md')
  # Elsewhere, through a link that leaves the folder, and in a folder whose name extends its own.
  for agents in real/agents linked/agents agents-link; do
    rows+=("${agents}|elsewhere/probe.md" "${agents}|${agents}/leaves.md" "${agents}|real/agents-other/probe.md")
  done
  build_containment_tree
  for row in "${rows[@]}"; do
    IFS='|' read -r agents target <<<"${row}"
    run_containment_row "${agents}" "${target}"

    [[ "${status}" -eq 9 ]] \
      && grep -q '"status":"reject","reason":"target_outside_agents"' "$(applied_log_path)" || {
      printf 'agents=%s target=%s: status=%s\n%s\n' "${agents}" "${target}" "${status}" "${output}"
      cat -- "$(applied_log_path)"
      return 1
    }
    for file in real/agents real/agents-other elsewhere; do
      cmp -- "${PRISTINE_SNAPSHOT}" "${WORK}/${file}/probe.md" || {
        printf 'agents=%s target=%s: %s changed\n' "${agents}" "${target}" "${file}/probe.md"
        return 1
      }
    done
  done
}

# ---------------------------------------------------------------------------
# (i) an apply cut off before its status update → the stopped run undoes it on a signal it
#     can handle, the next run undoes it on one it cannot
# ---------------------------------------------------------------------------

# build_cut_fixture NAME — a probe body, its proposal and its own agents, backup and reports
# folders below ${WORK}/NAME, so no row meets another's files.
build_cut_fixture() {
  AGENTS="${WORK}/$1/agents"
  REPORTS="${WORK}/$1/reports"
  JOURNAL="${WORK}/$1/agents-bak/2026-06-26_p${PROPOSAL_ID}/apply.journal"
  BEFORE_IMAGE="${JOURNAL%/*}/probe.md.bak"
  mkdir -p -- "${AGENTS}" "${REPORTS}"
  printf 'pending' >"${WORK}/status"
  printf '%s\n' \
    '# Probe Agent' '' '## Goal' '<!-- EDITABLE:BEGIN -->' \
    'editable goal line one' 'editable goal line two' \
    '<!-- EDITABLE:END -->' >"${AGENTS}/probe.md"
  snapshot_pristine "${AGENTS}/probe.md"
  write_proposal_row "${AGENTS}/probe.md" "probe-cut" '--- a/probe.md
+++ b/probe.md
@@ -5,2 +5,3 @@
 editable goal line one
+inserted editable line
 editable goal line two'
}

# cut_apply POINT SIGNAL — start the apply, hold it at POINT (the LZ_AT points of the git and psql
# stand-ins), send SIGNAL to that one process, release the hold and reap it into CUT_STATUS.
# The hold comes off after the signal: bash runs a trap only once its foreground child has ended.
cut_apply() {
  local ready="${REPORTS%/*}/hold.ready" resume="${REPORTS%/*}/hold.resume" i=0
  set_apply_command
  LZ_AT="$1" LZ_READY="${ready}" LZ_RESUME="${resume}" \
    "${APPLY_COMMAND[@]}" --proposal-id "${PROPOSAL_ID}" "${GRADUATION_ARGS[@]}" \
    </dev/null >"${WORK}/daemon.log" 2>&1 3>&- &
  DAEMON_PID=$!
  while [[ ! -e "${ready}" && "${i}" -lt 300 ]]; do
    sleep 0.1
    i=$((i + 1))
  done
  [[ -e "${ready}" && -d "${REPORTS}/.apply-lock" ]] || {
    echo "$1: the apply never reached the hold with its lock held"
    cat "${WORK}/daemon.log"
    return 1
  }
  kill "-$2" "${DAEMON_PID}"
  printf '%s' "$2" >"${resume}.tmp"
  mv -- "${resume}.tmp" "${resume}"
  i=0
  while kill -0 "${DAEMON_PID}" 2>/dev/null && [[ "${i}" -lt 300 ]]; do
    sleep 0.1
    i=$((i + 1))
  done
  if kill -0 "${DAEMON_PID}" 2>/dev/null; then
    echo "$1: the apply did not end after SIG$2"
    return 1
  fi
  CUT_STATUS=0
  wait "${DAEMON_PID}" 2>/dev/null || CUT_STATUS=$?
  DAEMON_PID=""
  # A killed run leaves its lock; the next one takes it over only past the lock's age limit.
  if [[ -d "${REPORTS}/.apply-lock" ]]; then touch -t 202601010000 "${REPORTS}/.apply-lock"; fi
}

# repair_line_count — how many lines of the last run's output settle or refuse an unfinished apply.
repair_line_count() {
  grep -c 'unfinished apply of proposal\|unfinished apply was NOT repaired' <<<"${output}" || true
}

# applied_row_count — the applied rows of today's log.
applied_row_count() {
  cat -- "${REPORTS}"/autoagent-applied-*.jsonl 2>/dev/null | grep -c '"status":"applied"' || true
}

@test "an apply killed between its journal and its status update is undone by the next run, byte for byte, and lands on the one after" {
  # name | where it is killed | is the target written by then | what the next run says
  local rows=(
    'before the write|before-write|0|the target was not changed, nothing to repair'
    'right after the write|after-write|1|repaired, the before-image is back in place; the text it replaced is kept at'
    'at the status update|flip|1|repaired, the before-image is back in place'
  )
  local row name point is_written outcome
  for row in "${rows[@]}"; do
    IFS='|' read -r name point is_written outcome <<<"${row}"
    build_cut_fixture "${point}"
    cut_apply "${point}" KILL
    [[ "$(grep -c 'inserted editable line' "${AGENTS}/probe.md")" -eq "${is_written}" ]] || {
      echo "${name}: fixture: the kill did not leave the target as the row says"
      return 1
    }

    run_batch
    [[ "${status}" -eq 0 && "$(repair_line_count)" -eq 1 && "${output}" == *"${outcome}"* ]] || {
      echo "${name}: status=${status}"
      echo "${output}"
      return 1
    }
    cmp -- "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md" && [[ ! -e "${JOURNAL}" && "$(applied_row_count)" -eq 0 ]] || {
      echo "${name}: not back at the before-image, a journal is left, or an applied row stands"
      return 1
    }

    run_apply
    [[ "${status}" -eq 0 && "$(repair_line_count)" -eq 0 && "$(applied_row_count)" -eq 1 ]] \
      && [[ "$(grep -c 'inserted editable line' "${AGENTS}/probe.md")" -eq 1 && ! -e "${JOURNAL}" ]] || {
      echo "${name}: the run after the repair did not land the proposal once: status=${status}"
      echo "${output}"
      return 1
    }
  done
}

@test "an --auto-regen run undoes a killed apply first, so its text in the file is never read as already applied" {
  build_cut_fixture regen
  cut_apply flip KILL
  run_apply --auto-regen
  # 12 = the row marked applied on the regen answer alone, with nothing verified
  [[ "${status}" -eq 0 && "$(repair_line_count)" -eq 1 && "$(applied_row_count)" -eq 1 ]] || {
    echo "status=${status}"
    echo "${output}"
    return 1
  }
  [[ "$(cat "${WORK}/status")" == applied && "$(grep -c 'inserted editable line' "${AGENTS}/probe.md")" -eq 1 ]]
}

# get_regen_action — the real regen's answer for the cut fixture's row while the target holds its text;
# it reads the target and the before-image folder of the fixture, no database.
get_regen_action() {
  env HOME="${WORK}/home" GA_DATA_ROOT="${WORK}/home/.glass-atrium" AUTOAGENT_BACKUP_DIR="${JOURNAL%/*/*}" \
    PYTHONDONTWRITEBYTECODE=1 python3 - "${GA}/autoagent" "${AGENTS}/probe.md" <<'PY'
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import daemon_cycle as dc

print(
    dc._classify_single_regen(
        proposal_id=1,
        stored_diff="@@ -5,1 +5,2 @@\n editable goal line one\n+inserted editable line\n",
        target_file=Path(sys.argv[2]),
        pattern=dc.Pattern(date="", label="", frequency="", agent="", status="", tier="", raw_line=""),
        skip_pre_verify=True,
        claude_bin="claude",
    ).action
)
PY
}

@test "the regen calls the text of a killed apply unfinished, and already applied only once an apply has finished" {
  local killed finished
  build_cut_fixture verdict
  cut_apply flip KILL
  killed="$(get_regen_action)"
  run_apply
  finished="$(get_regen_action)"
  [[ "${status}" -eq 0 && "${killed}" == unfinished && "${finished}" == already_applied ]] || {
    echo "status=${status} killed=${killed} finished=${finished}"
    echo "${output}"
    return 1
  }
}

@test "SIGTERM mid-apply undoes the write, releases the .apply-lock and terminates (exit 143, no post-signal work)" {
  local point
  for point in before-write after-write flip; do
    build_cut_fixture "${point}"
    cut_apply "${point}" TERM
    [[ "${CUT_STATUS}" -eq 143 && ! -d "${REPORTS}/.apply-lock" && "$(applied_row_count)" -eq 0 ]] || {
      echo "${point}: exit ${CUT_STATUS}, want 143 with the lock released and no applied row"
      cat "${WORK}/daemon.log"
      return 1
    }
    cmp -- "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md" && [[ ! -e "${JOURNAL}" ]] || {
      echo "${point}: the stopped run left its write or its journal"
      cat "${WORK}/daemon.log"
      return 1
    }
  done
}

@test "an apply cut off after its status update stays as it landed, with its landed record once in the applied log" {
  build_cut_fixture flipped
  cut_apply flipped KILL
  cp -p -- "${AGENTS}/probe.md" "${WORK}/landed.snapshot"
  cp -p -- "${JOURNAL}" "${WORK}/journal.snapshot"
  grep -q 'inserted editable line' "${WORK}/landed.snapshot"
  run_batch
  [[ "${status}" -eq 0 && "$(repair_line_count)" -eq 1 && "${output}" == *'it had landed and its status is applied'* ]] || {
    echo "status=${status}"
    echo "${output}"
    return 1
  }
  cmp -- "${WORK}/landed.snapshot" "${AGENTS}/probe.md"
  [[ ! -e "${JOURNAL}" && "$(applied_row_count)" -eq 1 ]] || {
    echo "a journal is left, or the applied rows are not one: $(applied_row_count)"
    return 1
  }

  # cut off again, between that row and the removal of the journal
  cp -p -- "${WORK}/journal.snapshot" "${JOURNAL}"
  run_batch
  [[ "${status}" -eq 0 && ! -e "${JOURNAL}" && "$(applied_row_count)" -eq 1 ]]
}

@test "a landed record that cannot be written ends the run with exit 31 and stays in the journal until a run can write it" {
  build_cut_fixture unlogged
  cut_apply flipped KILL
  cp -p -- "${AGENTS}/probe.md" "${WORK}/landed.snapshot"
  # a row a full disk cut short, with no line end
  printf '{"ts":"2026' >"$(applied_log_path)"
  chmod -- a-w "$(applied_log_path)"
  run_batch
  chmod -- u+w "$(applied_log_path)"
  [[ "${status}" -eq 31 && "$(repair_line_count)" -eq 1 && -e "${JOURNAL}" ]] \
    && [[ "${output}" == *'it had landed, but its applied row could not be added to'* ]] || {
    echo "status=${status}"
    echo "${output}"
    return 1
  }

  run_batch
  [[ "${status}" -eq 0 && ! -e "${JOURNAL}" ]] || {
    echo "status=${status}"
    echo "${output}"
    return 1
  }
  cmp -- "${WORK}/landed.snapshot" "${AGENTS}/probe.md"
  [[ "$(jq -R 'fromjson? | select(.status == "applied") | .pattern_label' "$(applied_log_path)")" == '"probe-cut"' ]] || {
    echo "the applied row is not a line of its own"
    cat -- "$(applied_log_path)"
    return 1
  }
}

@test "a status update that fails ends with exit 6 and no applied row, and the next run undoes the apply" {
  build_cut_fixture flip-error
  LZ_AT=flip-error run_apply
  [[ "${status}" -eq 6 && "$(applied_row_count)" -eq 0 && "${output}" == *'is not counted, and the next run undoes it'* ]] \
    && grep -q '"status":"abort","reason":"status_update_failed","exit_code":6' "$(applied_log_path)" || {
    echo "status=${status}"
    echo "${output}"
    return 1
  }
  run_batch
  [[ "${status}" -eq 0 && "$(repair_line_count)" -eq 1 ]] || {
    echo "status=${status}"
    echo "${output}"
    return 1
  }
  cmp -- "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md"
}

@test "a failed status update for text that was already in the file says that the text stays, and no run undoes it" {
  local point
  for point in flip-error flip-none; do
    build_cut_fixture "${point}"
    awk '{ print } $0 == "editable goal line one" { print "inserted editable line" }' \
      "${PRISTINE_SNAPSHOT}" >"${AGENTS}/probe.md"
    cp -p -- "${AGENTS}/probe.md" "${WORK}/target.snapshot"
    LZ_AT="${point}" run_apply --auto-regen
    [[ "${status}" -eq 6 && ! -e "${JOURNAL}" && "${output}" != *'the next run undoes it'* ]] \
      && [[ "${output}" == *'the change was already in the file and stays there'* ]] || {
      echo "${point}: status=${status}, or a journal is left"
      echo "${output}"
      return 1
    }
    run_batch
    [[ "${status}" -eq 0 && "$(repair_line_count)" -eq 0 ]] && cmp -- "${WORK}/target.snapshot" "${AGENTS}/probe.md" || {
      echo "${point}: the next run did not leave the text alone: status=${status}"
      echo "${output}"
      return 1
    }
  done
}

@test "an unfinished apply with no after-write digest is undone with the text it replaces, a later edit included, kept in the file the repair names" {
  local kept
  build_cut_fixture kept
  cut_apply after-write KILL
  edit_target
  cp -p -- "${AGENTS}/probe.md" "${WORK}/target.snapshot"
  run_batch
  kept="${output##*the text it replaced is kept at }"
  kept="${kept%%$'\n'*}"
  cmp -- "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md" && cmp -- "${WORK}/target.snapshot" "${kept}" || {
    echo "status=${status}"
    echo "${output}"
    return 1
  }
}

@test "a git apply that fails after changing the file leaves the target as it was" {
  build_cut_fixture torn
  LZ_AT=torn run_apply
  [[ "${status}" -eq 9 && "$(repair_line_count)" -eq 1 && ! -e "${JOURNAL}" ]] || {
    echo "status=${status}"
    echo "${output}"
    return 1
  }
  cmp -- "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md"
}

@test "an unfinished apply that cannot be undone safely ends every run with exit 31 and changes nothing" {
  local by_choice='names the target (line 2) and the before-image (line 3): put the before-image back or,'
  local by_removal='is all that is left of it: leave the target as it is and move the journal to the Trash.'
  local by_waiting='is still needed: leave it and the target as they are, and the next run settles the apply once the status can be read.'
  # name | what happened since the kill | the cause the refusal names | how its remedy starts
  local rows=(
    "target edited since|edit_target|the target was changed after it|${by_choice}"
    "before-image damaged|damage_image|its before-image is missing or is not the text the target held|${by_choice}"
    "before-image gone|drop_image|its before-image is missing or is not the text the target held|${by_choice}"
    "status unreadable|hide_status|the status of its proposal cannot be read|${by_waiting}"
    "journal cut short|cut_journal|the journal cannot be read, or names no agent file|${by_choice}"
    "journal names a file outside the agents folder|misdirect_journal|the journal cannot be read, or names no agent file|${by_choice}"
    "journal of an untouched target cannot be removed|lock_journal|its journal could not be removed|${by_removal}"
    "journal of a landing cannot be removed|lock_landing|its journal could not be removed|${by_removal}"
  )
  local row name change cause remedy
  build_cut_fixture refused
  cut_apply flip KILL
  cp -Rp -- "${WORK}/refused" "${WORK}/killed"
  KILLED_JOURNAL="${WORK}/killed/${JOURNAL#"${WORK}/refused/"}"
  for row in "${rows[@]}"; do
    IFS='|' read -r name change cause remedy <<<"${row}"
    cp -p -- "${WORK}/killed/agents/probe.md" "${AGENTS}/probe.md"
    cp -p -- "${KILLED_JOURNAL%/*}/"* "${JOURNAL%/*}/"
    printf 'pending' >"${WORK}/status"
    cp -p -- "${PRISTINE_SNAPSHOT}" "${WORK}/outside.md"
    "${change}"
    cp -p -- "${AGENTS}/probe.md" "${WORK}/target.snapshot"

    run_apply --auto-regen
    [[ "${status}" -eq 31 && "$(repair_line_count)" -eq 1 && "${output}" == *"${cause}"*"Its journal ${JOURNAL} ${remedy}"* ]] \
      && grep -q '"status":"abort","reason":"apply_unfinished","exit_code":31,"patch_source":"single"' "$(applied_log_path)" || {
      echo "${name}: status=${status}"
      echo "${output}"
      return 1
    }
    cmp -- "${WORK}/target.snapshot" "${AGENTS}/probe.md" \
      && cmp -- "${PRISTINE_SNAPSHOT}" "${WORK}/outside.md" && [[ -e "${JOURNAL}" ]] || {
      echo "${name}: a file changed, or the journal is gone"
      return 1
    }
  done
}

@test "an unfinished apply that cannot be undone safely stays as it is when no message of its repair gets out" {
  # stand-in for an interrupted builtin write: within the repair, a printf in a subshell prints nothing and fails
  printf() {
    [[ "${BASH_SUBSHELL}" -eq 0 || "${FUNCNAME[*]}" != *repair_unfinished_apply* ]] || return 1
    builtin printf "$@"
  }
  export -f printf
  local change
  for change in edit_target damage_image; do
    build_cut_fixture "${change}"
    cut_apply flip KILL
    "${change}"
    cp -p -- "${AGENTS}/probe.md" "${WORK}/target.snapshot"
    run_batch
    [[ "${status}" -eq 31 && -e "${JOURNAL}" ]] && cmp -- "${WORK}/target.snapshot" "${AGENTS}/probe.md" || {
      echo "${change}: status=${status}, or the target or its journal changed"
      echo "${output}"
      return 1
    }
  done
}

@test "an edit saved while the status of an unfinished apply is read stays in the file" {
  build_cut_fixture waited
  cut_apply flip KILL
  LZ_AT=edit-at-status LZ_TARGET="${AGENTS}/probe.md" run_batch
  [[ "${status}" -eq 31 && "${output}" == *'the target was changed after it'* ]] || {
    echo "status=${status}"
    echo "${output}"
    return 1
  }
  [[ "$(tail -n 1 -- "${AGENTS}/probe.md")" == 'a later edit' && -e "${JOURNAL}" ]]
}

@test "a dry run leaves a killed apply and its journal as they are" {
  build_cut_fixture dry
  cut_apply after-write KILL
  grep -q 'inserted editable line' "${AGENTS}/probe.md"
  cp -p -- "${AGENTS}/probe.md" "${WORK}/target.snapshot"
  cp -p -- "${JOURNAL}" "${WORK}/journal.snapshot"
  run_batch --dry-run
  [[ "${status}" -eq 0 && "$(repair_line_count)" -eq 0 ]] || {
    echo "status=${status}"
    echo "${output}"
    return 1
  }
  cmp -- "${WORK}/target.snapshot" "${AGENTS}/probe.md"
  cmp -- "${WORK}/journal.snapshot" "${JOURNAL}"
}

edit_target() { printf 'a later edit\n' >>"${AGENTS}/probe.md"; }
damage_image() { printf 'x' >>"${BEFORE_IMAGE}"; }
drop_image() { mv -- "${BEFORE_IMAGE}" "${WORK}/dropped-image"; }
hide_status() { printf 'error' >"${WORK}/status"; }
lock_journal() {
  cp -p -- "${PRISTINE_SNAPSHOT}" "${AGENTS}/probe.md"
  chmod -- a-w "${JOURNAL%/*}"
}
lock_landing() {
  printf 'applied' >"${WORK}/status"
  chmod -- a-w "${JOURNAL%/*}"
}
cut_journal() { head -n 3 -- "${KILLED_JOURNAL}" >"${JOURNAL}"; }
misdirect_journal() {
  awk -v path="${WORK}/outside.md" 'NR == 2 { $0 = path } { print }' "${KILLED_JOURNAL}" >"${JOURNAL}"
}

@test "a restore that failed is not tried again by a later run; the before-image back in place settles it" {
  local row
  for row in 'the next run' 'the apply itself'; do
    build_cut_fixture "${row##* }"
    if [[ "${row}" == 'the next run' ]]; then
      cut_apply flip KILL
      chmod -- a-w "${AGENTS}"
      run_batch
      chmod -- u+w "${AGENTS}"
      [[ "${status}" -eq 31 && "${output}" == *'putting its before-image back failed'* ]] || {
        echo "${row}: status=${status}"
        echo "${output}"
        return 1
      }
    else
      LZ_AT=break-restore run_apply
      chmod -- u+w "${AGENTS}"
      grep -q '"reason":"restore_failed"' "$(applied_log_path)" || {
        echo "${row}: fixture: the restore did not fail"
        echo "${output}"
        return 1
      }
    fi
    cp -p -- "${AGENTS}/probe.md" "${WORK}/target.snapshot"

    run_batch
    [[ "${status}" -eq 31 && "${output}" == *'an earlier try to put its before-image back failed'* ]] \
      && cmp -- "${WORK}/target.snapshot" "${AGENTS}/probe.md" || {
      echo "${row}: a later run did not leave it alone: status=${status}"
      echo "${output}"
      return 1
    }

    cp -p -- "${BEFORE_IMAGE}" "${AGENTS}/probe.md"
    run_batch
    [[ "${status}" -eq 0 && ! -e "${JOURNAL}" ]] || {
      echo "${row}: the before-image back in place did not settle it: status=${status}"
      echo "${output}"
      return 1
    }
  done
}
