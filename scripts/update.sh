#!/usr/bin/env bash
# File-wide: SC2310 (a function in an `if`/`||`/`!` condition disables set -e) and
# SC2312 (command substitution masks a return value) are both --enable=all INFO
# checks that flag the DELIBERATE strict-mode guard idioms this file uses
# throughout (best-effort DB guards `func || return 0`, precondition probes
# `if ! func`, and `"$(resolver)"` argument capture). set -e already propagates a
# command-substitution failure, so SC2312 carries no real signal here; the
# `func || …` guards are intentional. Scoped to these two info codes only — every
# warning/error-severity finding is still surfaced (matches the sibling idiom
# source autoagent/daemon-apply.sh, whose SC2329 callbacks are likewise disabled
# per-site below).
# shellcheck disable=SC2310,SC2312
# glass-atrium-update — the user-triggered Glass Atrium updater (plan E3 / design
# C, task T09). This is the ADAPTER that ORCHESTRATES the already-built E3 spine
# libs; it is deliberately NOT a new merge engine. The binary subcommand
# `glass-atrium update` (T08) dispatches here.
#
# core.autoagent_proposals boundary — NARROWED, it previously read "never writes
# it". That table belongs to the autoagent self-improvement loop, so the updater
# reaches it through exactly ONE channel: update_emit_resolved_records, via the
# write_autoagent_proposal envelope piped to scripts/_pg_dual_write_daemon.py,
# always carrying pattern_label=editable-region-arbiter-resolved and a structurally
# apply-INELIGIBLE row (terminal status, a haiku_status that no LIKE ok% gate
# matches, approval_tier=auto). Raw SQL against that table is FORBIDDEN from every
# path. The write runs in EVERY entry mode, interactive included: the row is the
# ONLY trace that daemon-authored content was discarded, and interactive is the mode
# a human actually runs — gating it headless-only would route the accountability
# record to the mode least likely to produce it. Pinned by the boundary test in
# scripts/test/glass-atrium-update.bats, which asserts the CHANNELS (no raw SQL, one
# emitter, one envelope op, one helper pipe) rather than SQL syntax.
#
# What it does, in order (each step builds on the previous):
#   1. WRITER-SERIALIZATION: acquire the daemon .apply-lock — its mkdir contention
#      refuses to start while a daemon apply is mid-flight, and a daemon reaching
#      for the same lock while this run holds it skips loudly with a named reason.
#   2. DOWNLOAD + STAGE (T04 transport): fetch the latest GitHub Release assets
#      (manifest.json + the hashed bundle) for config [release].repo and extract.
#   3. VERIFY: per-file SHA-256 of every changed file, and of every release file the
#      agent merge or the roster dispatch reads, == manifest hashes[path]
#      (spine_stage_and_verify — loud-fail leaves the install untouched).
#   4. DETERMINISTIC NON-AGENT SYNC (T13): snapshot + swap + rollback via the
#      apply-spine (spine_commit_staged). Agent EDITABLE-region merge is EXCLUDED
#      here and left as a documented CALL SEAM for E4 (T17-T19).
#   4a. RESOLVED-GAP RECORD: one core.autoagent_proposals row per agent body whose
#      contested EDITABLE gaps the arbiter answered (the boundary note above) —
#      emitted from the merge step in every entry mode, best-effort.
#   4b. IN-FLIGHT MARKER: written before step 4's first swap, removed after the last
#      post-apply step; a run that finds it runs those steps even when no file differs
#      (update_get_inflight_marker_path).
#   5. BASELINE (T14 fns; T24 wiring seam): capture the applied manifest as the
#      base@install anchor for the next update's 3-anchor merge.
#   6. CLEANUP: a trap releases the lock on EVERY exit path (success, failure,
#      SIGINT/SIGTERM).
#
# Deletion pass, provenance-gated: the bundle is authoritative for REPLACEMENT and
# for REMOVAL. A path carried by the manifest's `retired` map is moved to a per-run
# Trash sink when the live file's sha256 is one the vendor shipped for that path; a
# hash outside that set is a user edit and the file stays where it is. A move that
# fails is a named WARN and never fatal — the un-moved path is recorded for doctor
# and the run completes its remaining finalize steps.
#
# Replacement scope: the path-pattern refusal that used to partition the changed set
# is gone and nothing in this file replaces it. Two mechanisms still route a row away
# from the byte-swap, both drivable: spine_is_excluded_path (an agents/*.md the
# EDITABLE-region merge claims — delivered by that merge, not withheld), and the
# roster merge claim over the four declared roster paths, whose own withhold
# backstop drops a failed create's name from each candidate rather than the row.
# The refusal governing the DAEMON's own writes is untouched and lives outside this
# file: daemon_cycle.classify_safety_tier routes an approval, and the agent-body merge
# refuses at editable_merge.build_merge_candidate (plan rc 3, handled at the merge step
# below). Neither reads the changed-file set, so a rule file the daemon may not
# self-edit is still delivered by a release.
#
# Strict mode: this is an executable ENTRY POINT (unlike the sourced libs), so it
# sets strict mode itself. The sourced libs are written to be safe under it.
#
# Test seam: ATRIUM_UPDATE_SRC_DIR + ATRIUM_UPDATE_SRC_MANIFEST, when both set,
# bypass the network download/extract (the new-release tree + manifest are supplied
# directly) so the apply pipeline is exercisable hermetically.
#
# ---------------------------------------------------------------------------
# P3 — headless / web-triggered orchestration (layered ON TOP of the CLI flow
# above; the CLI path is behavior-unchanged).
# ---------------------------------------------------------------------------
# Entry-point invariance: the SAME script backs both `glass-atrium update` (CLI)
# and the web Update button (headless), the latter run by a DECOUPLED one-shot
# launchd job so the install-parity post-step's monitor `kickstart -k` cannot kill
# the update runner. No mode asks a question: the release bundle is authoritative
# and every changed file is applied. Subflags select the mode:
#   (default)            CLI apply — E3 behavior, NO DB tracking; an applied set
#                        touching monitor/ rebuilds the monitor (no restart).
#   --headless           apply with core.update_job status tracking
#                        (in-progress→completed/failed) + heartbeat + the
#                        install-parity post-step (monitor rebuild + launchd
#                        refresh).
#   --restore-agents ID  restore agents/*.md from the agents-bak <ID> before-image
#                        (run by an operator from a shell).
#   --render-oneshot     render the DECOUPLED one-shot launchd plist and print its
#                        path to stdout (ZERO writes elsewhere; no lock/DB). The
#                        on-demand entry point P3-T3's route calls BEFORE
#                        `launchctl bootstrap`-ing the job (the plist is otherwise
#                        only (re)rendered by the post-step — chicken-and-egg on the
#                        first enqueue).
#   --record-editable-reset --reason TEXT AGENT...
#                        record an operator request that the NEXT apply run resets
#                        the named bodies' EDITABLE regions to the release.
#   --show-editable-reset    preview the pending request (no writes).
#   --cancel-editable-reset  move the pending request to cancelled/ (never deleted).
#   --restore-editable-reset ID [--allow-live-moved]
#                        restore the bodies request ID reset, and their base entries,
#                        from that request's durable before-images.
#   --allow-downgrade    apply a release older than the installed one (also
#                        GA_ALLOW_DOWNGRADE=1). A headless run never holds this opt-in:
#                        the flag is refused (exit 2) and the variable is not read.
#   The four reset modes are operator-only: each takes the apply-lock and is refused
#   with --headless (exit 2), so the web Update button can never stage a reset.
#
# Named exit codes (headless loud-fail — Precondition Loud-Fail): 1 generic fatal ·
# 2 usage · 7 claude binary unresolvable in the job/monitor plist env (the merge
# stage would fail) · 8 another update already in-progress (single-active DB guard)
# · 9 monitor build failed (headless: inside the install-parity post-step; files
# APPLIED, monitor NOT restarted) · 10 agents-bak restore failed · 11
# mirror-farm refresh failed (files APPLIED, but the ~/.claude facade mirror was
# not refreshed — run `glass-atrium agents-only`; no rollback of applied files) ·
# 12 hook-binding wiring failed (files APPLIED + mirror refreshed, but the
# settings.json event->hook bindings were NOT reconciled to the new release — run
# `glass-atrium wire-hooks`; no rollback of applied files) · 14 release asset
# fetch/derivation failed BEFORE apply (manifest or bundle HTTP download failed,
# or the manifest carries no .version to derive the bundle name — nothing was
# applied) · 15 post-apply `prisma migrate deploy` failed (files APPLIED but the
# database schema was NOT migrated — run `glass-atrium db-setup`; no rollback of
# applied files) · 16 operator EDITABLE-reset request invalid (malformed, or its
# request id already consumed) — caught before the roster gate, nothing applied;
# a stale body inside a valid request is refused per body instead, never exit 16 ·
# 17 release manifest names a files[] entry or modes key that escapes the install
# root (empty, absolute, or a `..` segment), or its keys are unreadable — caught
# right after the fetch, before the roster gate and any staging, nothing applied ·
# 18 monitor dependency step failed — `npm ci` or `prisma generate` (files APPLIED,
# migrations NOT applied, monitor NOT rebuilt or restarted — run `glass-atrium
# db-setup`, then `npm run build` in the monitor, then restart it) · 19 the release's
# hooks/pricing.json has no row for a model id this install ran in the last 30 days or holds
# in its model config (update_check_pricing_roster) — caught after verify, before the swap,
# nothing applied; ATRIUM_UPDATE_ALLOW_UNPRICED=1 applies past it with a WARN · 20 an arriving
# migration drops or renames what the running monitor reads and is not the contract half of an
# expand → contract pair whose expand half is installed (update_check_migration_contract) — caught
# after verify, before the swap, nothing applied; ATRIUM_UPDATE_ALLOW_DESTRUCTIVE_MIGRATION=1 applies
# past it with a WARN · 21 the release is older than the installed version and the run holds no downgrade
# opt-in (update_refuse_downgrade) — caught right after the fetch, before any merge or staging, nothing
# applied; the installer's exit 21 names the same refusal.
# After an exit that leaves the files APPLIED (9, 11, 12, 15, 18) the next update repeats every
# post-apply step (step 4b).
# The record subcommand also exits 16, writing nothing, for a pending request, an
# invalid or non-merge-claimed name, an absent body, or a body without EDITABLE
# regions; the reset restore exits 10 (the restore code) on any missing, refused or
# failed body. The reset consume step never changes the exit status — the bodies have
# landed either way — and its helper's codes select the durable editable-resets.log row
# instead: 3 outcome record not written (outcome=record-failed) · 4 request move or
# rewrite failed · 5 unexpected exception (both outcome=consume-failed, carrying the rc
# and reason).
# A commit callback returns a plain non-zero on failure and its
# caller maps that to the named code above. Code 13 is RETIRED (it belonged to
# the deleted vendor-removal sweep) and is deliberately not reused, so an old log
# line reading `exit=13` never resolves to a live cause.
#
# Post-apply schema parity: the file apply ships the new prisma/migrations
# directories but applies none of them, so an install that only ever ran
# `glass-atrium update` sat on "new code + old schema" until somebody ran
# `glass-atrium db-setup` by hand. update_migrate_deploy_post_apply now applies
# PENDING migrations between the apply and the monitor restart (named exit 15 on
# failure, never a silent skip, never a rollback of the applied files). It no-ops —
# loudly, naming the remedy — under GA_SKIP_DB_SETUP, with no migrations directory,
# and on a monitor whose node_modules are still absent when it runs.
# `glass-atrium doctor` §21 reports any migration left pending.
# Before it, update_install_monitor_deps runs `npm ci` and/or `prisma generate` on an
# apply-set trigger path or a self-heal need; when the heal runs, skips or fails, and why
# the node_modules-absent no-op is defensive: update_get_monitor_heal.
#
# core.update_job tracking is HEADLESS-ONLY — the interactive/CLI path opens no
# update_job row. That is scoped to update_job and is NOT a whole-path no-DB claim:
# the resolved-gap accountability row (boundary note at the top) is written in EVERY
# mode, so an interactive run does reach Postgres whenever a body's contested gaps
# were answered. update_job rows are written via psql reusing the
# daemon-apply.sh idiom; single-active is the migration's partial UNIQUE INDEX
# (update_job_single_active_uniq WHERE status='in-progress'). Seams (all default to
# production): ATRIUM_UPDATE_PSQL (psql) · ATRIUM_UPDATE_DB_NAME (glass_atrium) ·
# ATRIUM_UPDATE_DB=off (disable update_job tracking only — the resolved-gap record
# rides its own ATRIUM_UPDATE_PG_HELPER seam, not psql) ·
# ATRIUM_UPDATE_PG_HELPER (resolved-gap dual-write CLI) · ATRIUM_UPDATE_BACKFILL_PY (the
# unadjudicated backfill mode, autoagent/daemon_cycle.py) · ATRIUM_UPDATE_JOB_ID (adopt a row the
# web route pre-created instead of INSERTing) · ATRIUM_UPDATE_NPM (npm) ·
# ATRIUM_UPDATE_LAUNCHCTL (launchctl) · ATRIUM_UPDATE_LAUNCH_AGENTS_DIR
# (~/Library/LaunchAgents) · ATRIUM_UPDATE_RENDERED_LAUNCHD_DIR
# (<GA root>/rendered/launchd) · ATRIUM_UPDATE_MONITOR_DIR ·
# ATRIUM_UPDATE_MONITOR_PLIST · ATRIUM_UPDATE_ONESHOT_PLIST ·
# ATRIUM_UPDATE_RENDER_LAUNCHD · ATRIUM_UPDATE_RENDER_MONITOR_ENV ·
# ATRIUM_UPDATE_CLAUDE_BIN · ATRIUM_UPDATE_PRISMA (the monitor's prisma CLI) ·
# ATRIUM_UPDATE_PRICING_CHECK (scripts/check-pricing-roster.sh beside the running updater) ·
# ATRIUM_UPDATE_MIGRATION_CHECK (scripts/check-migration-contract.py beside the running updater) ·
# AUTOAGENT_BACKUP_DIR (agents-bak base). GA_SKIP_DB_SETUP (the shared install /
# doctor DB opt-out) additionally skips the post-apply migrate step.

set -Eeuo pipefail
IFS=$'\n\t'
# own mask → a caller's 077 never lands created install files 600 / dirs 700; the modes map still re-modes its rows
umask 022

# bash 5.2+ turns patsub_replacement ON by default, making a bare '&' in a
# ${var//pat/repl} REPLACEMENT expand to the matched text — that would corrupt the
# XML-entity replacements in update_xml_escape (the one-shot plist render). Disable
# it so '&' is a literal replacement char on every bash. Guarded so bash 3.2 (macOS
# stock, which lacks the option) is a harmless no-op.
shopt -u patsub_replacement 2>/dev/null || true

# ---------------------------------------------------------------------------
# Resolution helpers (GA_ROOT-anchored, env-overridable for tests/sandboxes)
# ---------------------------------------------------------------------------

# Live install root. The same precedence as the sourced libs.
update_ga_root() {
  printf '%s\n' "${GA_ROOT:-${HOME}/.glass-atrium}"
}

# The monitor checkout the dependency, migrate and build steps act on.
update_get_monitor_dir() {
  printf '%s\n' "${ATRIUM_UPDATE_MONITOR_DIR:-$(update_ga_root)/monitor}"
}

# Resolve the GitHub release repo slug: ATRIUM_RELEASE_REPO env → config.toml
# [release].repo. Empty when unconfigured (the caller loud-fails).
update_release_slug() {
  if [[ -n "${ATRIUM_RELEASE_REPO:-}" ]]; then
    printf '%s\n' "${ATRIUM_RELEASE_REPO}"
    return 0
  fi
  atrium_config_get '[release]' 'repo' ''
}

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

update_log() { printf '[glass-atrium-update] %s\n' "$*" >&2; }
update_die() {
  printf '[glass-atrium-update] FATAL: %s\n' "$*" >&2
  exit 1
}

# Loud-fail with an explicit NAMED exit code (Precondition Loud-Fail). Distinct
# from update_die (exit 1): the headless orchestration must surface a
# machine-readable cause to the decoupled job's log + the enqueuing route. Code
# namespace is documented in the file header.
update_die_code() {
  local code="$1"
  shift
  printf '[glass-atrium-update] FATAL: %s\n' "$*" >&2
  exit "${code}"
}

# Delete each file operand through the shared path guard, attempting every one. rc 1 when
# any operand is refused or its removal fails, so a refusal reads as not deleted.
update_delete_files() {
  local path rc=0
  for path in "$@"; do
    if ga_guard_path "${path}"; then
      rm -f -- "${path:?}"
    else
      false
    fi || rc=1
  done
  return "${rc}"
}

# ---------------------------------------------------------------------------
# Preconditions
# ---------------------------------------------------------------------------

# Loud-fail when a required external tool is absent (Precondition Loud-Fail).
update_require_tools() {
  local tool missing=0
  for tool in "$@"; do
    if ! command -v "${tool}" >/dev/null 2>&1; then
      update_log "required tool not found: ${tool}"
      missing=1
    fi
  done
  [[ "${missing}" -eq 0 ]] || update_die "missing required tool(s) — install and retry"
}

# Interpreter for the updater's starts that import psycopg (the dual-write helper, the daemon
# cycle's backfill mode): the install's pinned environment when it has one, else python3 — the
# shared resolver beside the running updater (lib/ga-python.sh). The updater's own
# standard-library starts keep python3.
update_get_pkg_python() {
  local resolver="${_update_script_dir}/lib/ga-python.sh"
  if [[ -n "${_update_script_dir}" && -r "${resolver}" ]]; then
    # shellcheck source-path=SCRIPTDIR source=lib/ga-python.sh
    source "${resolver}"
    ga_python_bin
  else
    printf 'python3\n'
  fi
}

# Refuse the WHOLE run when a files[] entry or modes key escapes the install root.
# Per-key skip is wrong here, unlike the retired sweep: a skipped files[] row leaves a
# partial install and a skipped modes row a wrong mode. Keys travel NUL-delimited so a
# newline-bearing key is judged and named whole, exactly as the manifest spells it.
update_require_contained_manifest_keys() {
  local manifest="$1" keys_file key offenders=0
  keys_file="${manifest%/*}/manifest-keys.nul"
  jq -j '[(.files // [])[], ((.modes // {}) | keys_unsorted[])][] | tostring + "\u0000"' \
    -- "${manifest}" >"${keys_file}" \
    || update_die_code 17 "release manifest files[]/modes keys unreadable (${manifest}) — nothing applied"
  while IFS= read -r -d '' key; do
    # shellcheck disable=SC2310  # predicate in a condition by design — verdict branched on
    if spine_is_escaping_key "${key}"; then
      update_log "manifest key escapes the install root: $(printf '%q' "${key}")"
      offenders=$((offenders + 1))
    fi
  done <"${keys_file}"
  [[ "${offenders}" -eq 0 ]] \
    || update_die_code 17 "release manifest carries ${offenders} escaping files[]/modes key(s) (listed above) — nothing applied"
}

# ---------------------------------------------------------------------------
# Writer-serialization (apply lock) — state tracked for trap cleanup
# ---------------------------------------------------------------------------

# Mutable run state (globals — set across functions, consumed in the commit
# callbacks + the trap cleanup; declared here so strict mode + shellcheck see a
# defined origin).
_update_lock_acquired=0
_update_workdir=""
_update_apply_paths=""
_update_staging=""
_update_snapshot=""
# 1 once the monitor dependency step has started on node_modules / the generated client
# this run → a later failure's recovery must rebuild before any restart.
_update_has_refreshed_deps=0

# P3 headless / web-triggered orchestration run state (see the file header). Mode
# flag + DB update_job tracking state + the resolved running-script dir (for the
# fixed-path render-parity resolution). All default to the interactive no-DB path.
_update_headless=0
_update_job_id=""
_update_job_final=0
_update_target_version=""
_update_script_dir=""
# 1 → an older release may replace the installed one (update_set_downgrade_opt_in).
_update_allow_downgrade=0

# Agent EDITABLE-region merge (E4 / T19) run state. The merge lib dir + update
# state dir are resolved once (update_main / the merge fn); the per-candidate
# verify context globals are SET right before each git_txn_apply call and READ by
# the injected verify callback (git_txn_apply hands the verify_fn only the target,
# so the remaining anchors travel through these globals — the same sourced-lib
# caller-scope contract git-txn.sh documents).
_update_merge_lib_dir=""
_update_state_dir=""
_update_agent_install_root=""
_update_agent_backup_dir=""
_update_agent_records_file=""
# New-release manifest carrying the modes map (FB-2) — read by _update_agent_apply
# for its post-copy mode re-apply; empty/absent map degrades to a plain copy.
_update_modes_manifest=""
# Per-run merge OUTCOME ledger (finding #9): one MANIFEST-RELATIVE PATH per line =
# the base-content store MAY advance for that file (its merge actually landed —
# applied GIT_TXN_OK, byte-identical, or resolved with no net change). Every other
# outcome (rolled-back / refused / structural / plan-failed) is ABSENT, so the
# capture keeps its prior base entry. File-backed (not a shell var) so an append
# survives any subshell the callback is invoked from.
#
# The path key is what every producer writes and every consumer reads, so one line
# names one file to both — including the consumer across a process boundary, whose
# default on a key it cannot find is to record the content as not landed. A
# basename could not carry that: the claim widens to paths at distinct depths, and
# any two of them sharing a basename would collapse onto one line.
_update_agent_outcomes_file=""
_update_agent_verify_local=""
_update_agent_verify_release=""
_update_agent_verify_agent=""
_update_agent_verify_target=""
_update_roster_verify_target=""
# Restore-index rows for THIS cycle, from both merge iteration sites. One sink and
# one write: the index write truncates, so a second producer writing its own rows
# would drop the first producer's.
_update_restore_index_rows=""
# The agent stage's create-outcome handle: one name per line for every release-only
# body whose create did not land. A variable rather than a log line only, so the
# withhold backstop can read the set between the roster candidates being generated
# and being applied. Reset per run with the outcome ledger.
_update_agent_create_failures=""
# The background heartbeat ticker's pid while the merge span holds the run (empty
# when none is live). One at a time — the start is a no-op while it is set.
_update_ticker_pid=""
# The interval sleep's pid, set INSIDE the ticker subshell only (the parent's copy
# stays empty). The subshell's TERM handler reads it to reap the sleep it owns.
_update_ticker_sleep_pid=""
# The prior-vendor agent roster (newline-wrapped) resolved once per run beside the
# roster gate. The agent stage reads it to tell a release-shipped NEW agent from one
# this install deleted through the ceremony, which the release still ships.
_update_prior_vendor_roster=$'\n'
# Operator EDITABLE-reset state, set by update_validate_editable_reset. The id is
# empty when no request is pending, which turns every reset site into a no-op. The
# three sets are newline-wrapped agents/<name>.md targets; the run dir outlives the
# merge dir so the consume step can still read the copied sidecars.
_update_reset_id=""
_update_reset_marked=$'\n'
_update_reset_refused=$'\n'
_update_reset_queued=$'\n'
_update_reset_run_dir=""

# Preserve a failed/interrupted apply's pre-swap snapshot so the operator keeps a
# rollback source after the workdir is torn down (finding #7). No-op when the
# snapshot is unset, missing, or EMPTY (the swap never mutated a live file, so
# there is nothing to recover). Copies — never moves — the snapshot into a
# persistent, timestamped dir BESIDE the agents-bak rollback store (cross-FS-safe:
# the workdir lives under $TMPDIR while agents-bak sits in the install area) and
# prints the path. Best-effort + fully guarded so a cleanup trap never aborts on it.
update_preserve_snapshot() {
  local snap="${_update_snapshot}" root base parent dest ts probe
  [[ -n "${snap}" && -d "${snap}" ]] || return 0
  # Empty snapshot → nothing was swapped → nothing worth preserving.
  probe="$(find "${snap}" -mindepth 1 -print -quit 2>/dev/null || true)"
  [[ -n "${probe}" ]] || return 0
  root="$(update_ga_root)"
  base="$(update_agents_bak_base "${root}")"
  parent="$(dirname -- "${base}")"
  ts="$(date +%Y%m%d-%H%M%S)"
  dest="${parent}/update-failed-snapshots/${ts}_$$"
  if mkdir -p -- "${dest}" 2>/dev/null && cp -Rp -- "${snap}/." "${dest}/" 2>/dev/null; then
    update_log "PRESERVED pre-swap snapshot from a failed/interrupted apply → ${dest}"
    update_log "  recover by restoring those files back under ${root}"
  else
    update_log "WARN: could not preserve the pre-swap snapshot (${snap}) — inspect it before it is removed"
  fi
}

# Both run ledgers live BESIDE the agents-bak rollback store — one derivation, so every
# post-mortem artifact of a run resolves into the same directory.
# $1 = install root.
update_declines_dir() {
  local base parent
  base="$(update_agents_bak_base "$1")"
  parent="$(dirname -- "${base}")"
  printf '%s\n' "${parent}/update-declines"
}

# Compose the write_autoagent_proposal envelope for one resolved body. Values
# arrive through the environment (never argv interpolation) so no rationale or
# diff text can reach a shell or JSON quoting seam. Reads GA_REC_* + the diff
# file; prints one JSON line.
_UPDATE_PROPOSAL_PY='
import json, os, pathlib, sys

DIFF_CAP = 20000
EXCERPT_CAP = 120

def env(key, default=""):
    return os.environ.get(key, default)

diff_path = env("GA_REC_DIFF")
diff_text = ""
if diff_path and pathlib.Path(diff_path).is_file():
    diff_text = pathlib.Path(diff_path).read_text(encoding="utf-8", errors="replace")
if len(diff_text) > DIFF_CAP:
    diff_text = diff_text[:DIFF_CAP] + "\n[truncated]\n"

# Two excerpts bound the rationale; the full text stays in proposed_diff. The
# sidecar the resolver writes holds ONLY lines a conflicting gap discarded, so
# the excerpt is daemon-authored text and nothing else. Without it (an older
# resolver, an unreadable file) the excerpt falls back to the diff, where a
# removed line may equally be vendor prose the release restructured — hence the
# weaker wording on that path.
excerpts, attribution = [], "Dropped daemon-authored excerpt"
dropped_path = env("GA_REC_DROPPED_TEXT")
source_lines = []
if dropped_path and pathlib.Path(dropped_path).is_file():
    source_lines = pathlib.Path(dropped_path).read_text(
        encoding="utf-8", errors="replace"
    ).splitlines()
else:
    attribution = "Excerpt of lines the candidate drops"
    source_lines = [
        line[1:]
        for line in diff_text.splitlines()
        if line.startswith("-") and not line.startswith("---")
    ]
for line in source_lines:
    body = line.strip()
    if body:
        excerpts.append(body[:EXCERPT_CAP])
    if len(excerpts) == 2:
        break

landed = env("GA_REC_LANDED") == "1"
# Every arbiter-resolved verdict sits in the model-required set of the resolver, so
# a LANDED candidate is one the improvement-verify gate read and passed — a gate
# outage rolls the transaction back instead. A candidate that did not land carries
# no such verdict, so the screening half is written per outcome rather than
# unconditionally. The plan line is still read: one contradicting the resolver is a
# disagreement between two processes, reported rather than absorbed into a quieter
# provenance token.
if env("GA_REC_NEEDS_LLM") != "True":
    sys.stderr.write(
        "update: WARN resolved-record needs_llm={0} for {1} — the arbiter-resolved "
        "verdict is model-gated, so the plan line disagrees with the resolver\n".format(
            env("GA_REC_NEEDS_LLM", "(unset)"), env("GA_REC_TARGET", "(unnamed)")
        )
    )
rationale = (
    "contested-gap resolution judged by the arbiter "
    "({screening}): "
    "{hunks} gap(s) in EDITABLE region(s) {regions}; "
    "dropped {dropped} daemon-authored line(s), added {added} release line(s); "
    "verdict=merge-arbiter-resolved, outcome={outcome}."
).format(
    screening=(
        "the improvement-verify gate ran over the candidate and passed"
        if landed
        else "the candidate did not land, so no gate verdict stands behind it"
    ),
    hunks=env("GA_REC_HUNKS", "0"),
    regions=env("GA_REC_REGIONS", "none"),
    dropped=env("GA_REC_DROPPED", "0"),
    added=env("GA_REC_ADDED", "0"),
    outcome="applied" if landed else "not applied (declined or rolled back)",
)
if excerpts:
    rationale += f" {attribution}: " + " | ".join(repr(e) for e in excerpts)

source = env("GA_REC_SOURCE")
try:
    mtime = int(pathlib.Path(source).stat().st_mtime)
except OSError:
    mtime = 0

print(json.dumps({
    "op": "write_autoagent_proposal",
    "args": {
        "cycle_date": env("GA_REC_CYCLE_DATE"),
        "pattern_label": "editable-region-arbiter-resolved",
        "target_file": env("GA_REC_TARGET"),
        "target_agent": env("GA_REC_AGENT"),
        # The dispatcher coerces an UNKNOWN classification label to
        # (reject, auto) — "apply" is not a label it knows, so the landed row
        # must carry the daemon body label that maps to the apply enum.
        "classification": "body-auto" if landed else "reject",
        "rationale": rationale,
        # The token names the gate the candidate passed, and carries no ok
        # prefix — an updater row must never satisfy the apply-eligibility gate,
        # which reads a LIKE ok% prefix.
        "haiku_status": "verified:improvement-gate",
        # The legacy llm tier folds into the safety bucket in both the tier
        # count fold and the query builder, so an llm-tiered row would inflate
        # the operator awaiting-decision count for a row awaiting nothing.
        "approval_tier": "auto",
        # Unlanded → no gate verdict, never rejected; a label-absent schema stores rejected
        "status": "applied" if landed else "unadjudicated",
        # Born terminal, so no later transition stamps it: the actor arrives with
        # the insert. Its own token — this row is an updater accountability
        # record, never a daemon push.
        "reviewed_by": "updater-resolved-gap",
        "proposed_diff": diff_text,
        # No cost guard runs on the updater path — there is no model spend to
        # guard. "ok" is the non-warning state of the same VARCHAR(16) vocabulary.
        "cost_guard_state": "ok",
        "source_file": source,
        "source_file_mtime": mtime,
    },
}))
'

# Record ONE self-improvement-history row per body whose contested gaps the
# arbiter answered. This is the only trace that daemon-authored content was
# displaced: a model chose between the two sides with no per-file operator
# judgment, so the recorded row IS the accountability surface the human reviews
# afterwards. Every such candidate also passed the improvement-verify gate, which
# is why the row's provenance fields state that gate unconditionally.
#
# This is the SINGLE sanctioned exception to the file-header core.autoagent_proposals
# boundary, and it is deliberately NOT headless-gated: the caller chain (merge →
# update_finalize_merge_and_anchors → update_run) carries no mode test, so an
# interactive `glass-atrium update` records too.
#
# Equally deliberate: the emit does not read whether the body actually landed. A run
# that offered the discard and did not apply it is itself the accountability event, so
# it still records — as status=unadjudicated, since the outcome ledger below supplies
# the landed split.
#
# Best-effort with a loud warning, following the conflict-decline precedent — a
# database write failure must NEVER abort a deploy.
# $1 = install root · $2 = resolved-record TSV (base, target, release, hunks,
# dropped, added, regions, diff path, dropped-text sidecar, needs_llm) · $3 =
# per-run outcome ledger path, read for
# the landed/not-landed split. The ledger travels as a PARAMETER rather than through
# the file-scope global so the landed verdict is a function of the arguments alone.
update_emit_resolved_records() {
  local root="$1" tsv="$2" ledger="$3"
  [[ -s "${tsv}" ]] || return 0
  local helper landed base target release hunks dropped added regions diff_file dropped_text needs_llm
  local ledger_lines="" cycle_date
  helper="${ATRIUM_UPDATE_PG_HELPER:-${root}/scripts/_pg_dual_write_daemon.py}"
  if [[ ! -f "${helper}" ]]; then
    update_log "WARN: resolved-gap recording skipped — no dual-write helper at ${helper}; the discard is stderr-only"
    return 0
  fi
  # Both are run-level constants, so they are resolved ONCE: loading the ledger or
  # forking `date` per TSV row costs O(rows) subprocesses, and a per-row date would
  # additionally split one run's rows across two days on a midnight crossing.
  # Each carries its own failure edge because errexit is active down the whole merge
  # chain: an unreadable ledger or a failed fork here would abort AFTER the merge
  # landed and BEFORE update_capture_base_content, stranding the merge at the old
  # base — so the read rides an if-condition and the fork an or-fallback, and both
  # degrade to the empty default (every row records as not-landed) instead.
  if [[ -n "${ledger}" && -f "${ledger}" ]] && ledger_lines="$(<"${ledger}")"; then
    ledger_lines=$'\n'"${ledger_lines}"$'\n'
  fi
  cycle_date="$(date +%Y-%m-%d)" || cycle_date=""
  # needs_llm rides LAST because tab is IFS whitespace: an empty field collapses
  # and shifts every later column, and this one is the only always-non-empty
  # addition available (the merge lib prints True/False on every plan line).
  while IFS=$'\t' read -r base target release hunks dropped added regions diff_file dropped_text needs_llm; do
    [[ -n "${base}" ]] || continue
    # Landed == the commit callback appended this row's manifest-relative path to
    # the per-run outcome ledger on GIT_TXN_OK. The lookup takes the row's target
    # field, which is already that path, rather than recomposing one from the
    # basename field — a recomposition here would be a second statement of the key
    # form, on the far side of the process boundary from the writers.
    # With NO ledger every row records as not-applied: a run
    # that never reached the callback writes no entries at all, and a row that
    # falsely read applied would claim daemon content was discarded when none was.
    # That default is the
    # OPPOSITE of update_capture_base_content's blanket advance, which is why the
    # shared matcher below carries no default of its own.
    landed=0
    if update_agent_outcome_landed "${target}" "${ledger_lines}"; then
      landed=1
    fi
    if GA_REC_CYCLE_DATE="${cycle_date}" GA_REC_TARGET="${target}" \
      GA_REC_AGENT="${base%.md}" GA_REC_SOURCE="${release}" \
      GA_REC_HUNKS="${hunks}" GA_REC_DROPPED="${dropped}" GA_REC_ADDED="${added}" \
      GA_REC_REGIONS="${regions}" GA_REC_DIFF="${diff_file}" GA_REC_LANDED="${landed}" \
      GA_REC_DROPPED_TEXT="${dropped_text}" GA_REC_NEEDS_LLM="${needs_llm}" \
      python3 -I -c "${_UPDATE_PROPOSAL_PY}" | "$(update_get_pkg_python)" "${helper}" >/dev/null 2>&1; then
      update_log "  resolved-gap discard recorded → core.autoagent_proposals (${target}, landed=${landed})"
    else
      update_log "WARN: could not record the resolved-gap discard for ${target} — this discard is stderr-only (deploy continues)"
    fi
  done <"${tsv}"
}

# Persist ONE entry per conflict-declined agent body. A decline is a CORRECT outcome
# (the tripwire working), so it gets no named failure code — but announcing it through
# a single stderr line means an operator not watching the deploy scroll by has no later
# way to learn that a body was declined and the local copy kept. The record is durable
# in the install area, beside the agents-bak rollback store and the preserved failed
# snapshots above, and append-only so a re-run adds rather than replaces. Best-effort with
# a loud WARN: a decline must never abort the rest of the deploy.
# $1 = install root, $2 = repo-relative path of the declined body, $3 = resolver verdict.
# The root is passed rather than re-derived: the merge caller already holds the install
# root it is merging into, and the backup dir it computes must resolve to the same base.
update_record_conflict_decline() {
  local root="$1" rel="$2" verdict="$3" dest
  dest="$(update_declines_dir "${root}")"
  if mkdir -p -- "${dest}" \
    && printf '%s\t%s\t%s\tlocal-body-kept\trepair=live-body-edit+base-store-sync\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${verdict}" "${rel}" \
      >>"${dest}/conflict-declines.log"; then
    update_log "  decline recorded → ${dest}/conflict-declines.log"
  else
    update_log "WARN: could not persist the conflict decline for ${rel} (${dest}) — this decline is stderr-only"
  fi
}

# Count the lines living INSIDE EDITABLE regions of $1 (markers excluded). The plan line
# carries no per-region resolution list and no line delta, so the shape is measured here
# rather than by widening the merge lib's contract.
update_editable_region_lines() {
  awk '
    /<!-- EDITABLE:BEGIN -->/ { inside = 1; next }
    /<!-- EDITABLE:END -->/   { inside = 0; next }
    inside                    { n++ }
    END                       { print n + 0 }
  ' "$1"
}

# Deletion-shape tripwire. A base anchor contaminated to equal the local body resolves EVERY
# vendor-differing region take-release, so daemon-evolved lines are trimmed by a candidate
# that carries no conflict and lands unremarked. That shape is all-take-release WITH a
# net-negative EDITABLE-region line delta. merge-arbiter-resolved is deletion-capable for the
# same reason by a different route — an answered gap may emit lines the local side did not
# have — so it is covered here rather than left outside the one guard built for deletion.
# ADVISORY only: the candidate is still queued and the merge is untouched, but the operator
# gets a loud per-file warning plus a durable record beside the conflict-decline ledger.
# reset-to-release is the one DELIBERATE deletion: carrying a request id it is routed to the
# sanctioned ledger instead, so deletion-shape-warnings.log stays defect-only. Without an id
# it is reported as a defect — defense-in-depth, since the merge routing already declines a
# reset verdict that no validated request marked.
# $1 = install root, $2 = repo-relative path, $3 = plan verdict, $4 = local body, $5 = candidate,
# $6 = the plan line's reset request id (optional; `none` or empty = no request).
# Returns 0, except 1 when a sanctioned reset's ledger row could not be written.
update_check_deletion_shape() {
  local root="$1" rel="$2" verdict="$3" local_file="$4" candidate="$5" reset_id="${6:-}"
  local defect_note=''
  if [[ "${verdict}" == 'reset-to-release' ]]; then
    if [[ -n "${reset_id}" && "${reset_id}" != 'none' ]]; then
      update_record_sanctioned_reset "${root}" "${rel}" "${local_file}" "${candidate}" "${reset_id}"
      return
    fi
    defect_note=' (reset verdict without a request — defect)'
  fi
  case "${verdict}" in
    'take-release' | 'merge-arbiter-resolved' | 'reset-to-release') ;;
    *) return 0 ;; # GA-ABSORB[benign]: any other verdict is not a deletion-capable shape — the tripwire has no advisory to emit and the merge is unaffected.
  esac
  local before after delta dest
  before="$(update_editable_region_lines "${local_file}")" || return 0 # GA-ABSORB[benign]: an unreadable body means there is no shape to measure — the advisory simply has nothing to say and the merge is unaffected.
  after="$(update_editable_region_lines "${candidate}")" || return 0   # GA-ABSORB[benign]: as above for the candidate — an unmeasurable pair yields no advisory, never a blocked merge.
  delta=$((before - after))
  [[ "${delta}" -gt 0 ]] || return 0 # GA-ABSORB[benign]: a zero-or-positive line delta is not a deletion — the tripwire stays silent by design, never blocking the merge.
  update_log "WARN: deletion-shape tripwire — ${rel} resolves ${verdict} and drops ${delta} EDITABLE-region line(s); review ${rel} after the run (advisory — the candidate still lands)${defect_note}"
  dest="$(update_declines_dir "${root}")"
  # Three columns only: the row shape predates the second covered verdict and stays
  # unchanged, since the file and the line delta are what an operator inspects — the
  # verdict is recoverable from the same run's log and the advisory-only nature is invariant.
  if mkdir -p -- "${dest}" \
    && printf '%s\t%s\tdeleted_lines=%s\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${rel}" "${delta}" \
      >>"${dest}/deletion-shape-warnings.log"; then
    update_log "  deletion-shape warning recorded → ${dest}/deletion-shape-warnings.log"
  else
    update_log "WARN: could not persist the deletion-shape warning for ${rel} (${dest}) — this warning is stderr-only"
  fi
}

# ---------------------------------------------------------------------------
# Operator EDITABLE reset — landing path
# ---------------------------------------------------------------------------
# A drop is sanctioned iff editable-resets.log carries a request=<id> row for it; that
# ledger is what separates an intended reset from an accidental trim of the kind a
# contaminated base produces. Rows: utc · rel · outcome=<x> · detail · request=<id>.

# Append one editable-resets.log row. Returns 1 (after a WARN) when it cannot be written,
# so a caller that must not land an unrecorded drop can retain the body instead.
# $1 = install root, $2 = rel, $3 = outcome=<x>, $4 = detail, $5 = request id.
update_reset_ledger_row() {
  local dest
  dest="$(update_declines_dir "$1")"
  if mkdir -p -- "${dest}" \
    && printf '%s\t%s\t%s\t%s\trequest=%s\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" "$3" "$4" "$5" >>"${dest}/editable-resets.log"; then
    return 0
  fi
  update_log "WARN: could not write the editable-resets.log row for $2 (${dest}, $3 $4, request $5)"
  return 1
}

# The sanctioned arm of the tripwire. The row is written whatever the counts, and with
# `unmeasured` when they cannot be taken: the id, not the shape, is what makes the drop
# sanctioned, so a measurement failure must not skip the record. Deleted and added lines
# come from the plan's <candidate>.reset.json, the source the landed row quotes; without
# one, the net EDITABLE-region delta is split by sign.
# $1 = install root, $2 = rel, $3 = local body, $4 = candidate, $5 = request id.
update_record_sanctioned_reset() {
  local root="$1" rel="$2" local_file="$3" candidate="$4" reset_id="$5" before after counts
  local deleted='unmeasured' added='unmeasured'
  if [[ -f "${candidate}.reset.json" ]]; then
    if counts="$(python3 -I -c 'import json, sys; s = json.load(open(sys.argv[1], encoding="utf-8")); print(len(s["dropped"]), int(s["added_count"]), sep="\t")' \
      "${candidate}.reset.json")"; then
      IFS=$'\t' read -r deleted added <<<"${counts}"
    fi
  elif before="$(update_editable_region_lines "${local_file}")" \
    && after="$(update_editable_region_lines "${candidate}")"; then
    deleted=$((before > after ? before - after : 0))
    added=$((after > before ? after - before : 0))
  fi
  update_log "sanctioned editable reset — ${rel} drops ${deleted} EDITABLE-region line(s) (request ${reset_id}), adds ${added}"
  update_reset_ledger_row "${root}" "${rel}" 'outcome=queued' "deleted_lines=${deleted} added_lines=${added}" "${reset_id}"
}

# Reads the pending request through its validating reader. Exit 0 with no output = none
# pending · 4 = malformed (reason on stderr). Output: `id<TAB>pending<TAB>reason`, then
# one `target<TAB>live_sha256<TAB>base_sha256|-` row per body. argv: merge_lib state_dir.
_UPDATE_RESET_READ_PY='
import json, sys
merge_lib, state_dir = sys.argv[1:3]
sys.path.insert(0, merge_lib)
import editable_reset as er
pending = er.get_pending_path(state_dir or None)
if not pending.exists():
    sys.exit(0)
try:
    # the reader validates the whole request whatever target it is asked about
    er.get_pending_request("agents/.validate.md", state_dir or None)
except er.ResetRequestError as exc:
    sys.stderr.write(f"{exc}\n")
    sys.exit(4)
request = json.loads(pending.read_text(encoding="utf-8"))
reason = " ".join(str(request.get("reason", "")).split()) or "-"
print("\t".join([request["request_id"], str(pending), reason]))
for body in request["bodies"]:
    print("\t".join([body["target"], body["live_sha256"], body.get("base_sha256") or "-"]))
'

# Is a moved body already at its reset target — the reset of its live text against the
# new release, or against its base entry (the release it last landed at)? A body a
# landed reset left behind a surviving request matches one of the two. Exit 0 at target,
# printing the anchor that matched (`release`, else `base`) · 3 not at target · 4 check
# failed (reason on stderr). argv: merge_lib state_dir target live_body release_body.
_UPDATE_RESET_AT_TARGET_PY='
import sys
EXIT_AT_TARGET, EXIT_NOT_AT_TARGET, EXIT_CHECK_FAILED = 0, 3, 4
merge_lib, state_dir, target, live, release = sys.argv[1:6]
try:
    sys.path.insert(0, merge_lib)
    import editable_merge as em
    live_text = open(live, encoding="utf-8").read()
    base_text = em.load_base_text(target, state_dir)
    anchors = [("release", open(release, encoding="utf-8").read())]
    if base_text is not None:
        anchors.append(("base", base_text))
    matched = None
    for label, anchor in anchors:
        resolution = em.resolve_file(target, live_text, anchor, base_text, reset_to_release=True)
        if resolution.verdict != em.STRUCTURAL and resolution.candidate_text == live_text:
            matched = label
            break
except Exception as exc:
    sys.stderr.write(f"[glass-atrium-update] editable reset: reset-target check failed for {target}: {type(exc).__name__}: {exc}\n")
    sys.exit(EXIT_CHECK_FAILED)
if matched is None:
    sys.exit(EXIT_NOT_AT_TARGET)
print(matched)
sys.exit(EXIT_AT_TARGET)
'

# Run validation, before the roster gate and any swap. A malformed request or an already
# consumed id is exit 16 — nothing has been applied. A body whose live hash moved but
# whose content already equals its reset target is recorded already-at-release and
# consumed. Any other stale BODY never blocks the update: it is refused (WARN +
# outcome=refused row), retained in the request, and skipped by the merge loop, because
# python still marks it from pending.json and a reset of content the operator did not
# review must not land. $1 = install root, $2 = new-release tree.
update_validate_editable_reset() {
  local root="$1" new_dir="$2" state_dir rows rc=0 header id pending reason
  local target live_sha base_sha actual refusal names='' n=0 base_entry check_rc anchor
  state_dir="$(spine_baseline_dir)"
  # No request is the normal state: no reader fork on every update.
  [[ -e "${state_dir}/editable-reset/pending.json" ]] || return 0 # GA-ABSORB[benign]: no pending request — every reset site stays a no-op.
  rows="$(python3 -I -c "${_UPDATE_RESET_READ_PY}" "${_update_merge_lib_dir}" "${state_dir}")" || rc=$?
  case "${rc}" in
    0) ;;
    4) update_die_code 16 "editable reset request invalid (reason=malformed) under ${state_dir}/editable-reset — nothing applied; cancel and re-record the request" ;;
    *) update_die "editable reset request reader failed (rc ${rc}) under ${state_dir}/editable-reset — nothing applied" ;;
  esac
  [[ -n "${rows}" ]] || return 0 # GA-ABSORB[benign]: the request vanished between the check and the read — nothing pending to validate.
  header="${rows%%$'\n'*}"
  IFS=$'\t' read -r id pending reason <<<"${header}"
  if [[ -e "${state_dir}/editable-reset/consumed/${id}.json" ]]; then
    update_die_code 16 "editable reset request ${id} was already consumed (reason=already-consumed, ${state_dir}/editable-reset/consumed/${id}.json) — nothing applied; remove the stale ${pending} and re-record"
  fi
  _update_reset_id="${id}"
  _update_reset_run_dir="${_update_workdir:-$(mktemp -d -t glass-atrium-reset.XXXXXX)}/editable-reset"
  mkdir -p -- "${_update_reset_run_dir}" \
    || update_die "editable reset: cannot create the run record dir ${_update_reset_run_dir} — nothing applied"
  : >"${_update_reset_run_dir}/outcomes.tsv"
  : >"${_update_reset_run_dir}/base-drift.list"
  while IFS=$'\t' read -r target live_sha base_sha; do
    [[ -n "${target}" ]] || continue
    n=$((n + 1))
    names="${names:+${names}, }${target}"
    refusal=''
    if ! spine_is_merge_claimed_path "${target}"; then
      refusal='not-merge-claimed'
    elif [[ ! -f "${root}/${target}" ]]; then
      refusal='body-absent'
    elif [[ ! -f "${new_dir}/${target}" ]]; then
      refusal='body-not-in-release'
    else
      actual="$(spine_sha256_of "${root}/${target}")" || actual='unreadable'
      if [[ "${actual}" != "${live_sha}" ]]; then
        check_rc=0
        anchor="$(python3 -I -c "${_UPDATE_RESET_AT_TARGET_PY}" "${_update_merge_lib_dir}" "${state_dir}" \
          "${target}" "${root}/${target}" "${new_dir}/${target}")" || check_rc=$?
        case "${check_rc}" in
          0)
            if [[ "${anchor}" == 'base' ]]; then
              update_log "editable reset: ${target} moved since request ${id} was recorded but already equals its reset target against its base entry — marked again, so it re-lands as a reset against this release"
            else
              update_log "editable reset: ${target} moved since request ${id} was recorded but already equals its reset target — recorded already-at-release"
            fi
            _update_reset_marked="${_update_reset_marked}${target}"$'\n'
            update_reset_record_outcome "${target}" already-at-release
            continue
            ;;
          3) refusal='live-moved' ;;
          *) refusal="reset-target-check-failed-rc${check_rc}" ;;
        esac
      fi
    fi
    if [[ -n "${refusal}" ]]; then
      update_log "WARN: editable reset: ${target} REFUSED (reason=${refusal}) — not reset this run and retained in request ${id}; cancel and re-record after reviewing the body"
      _update_reset_refused="${_update_reset_refused}${target}"$'\n'
      update_reset_ledger_row "${root}" "${target}" 'outcome=refused' "reason=${refusal}" "${id}" || true # GA-ABSORB[handled@update_reset_ledger_row]: the helper already WARNed, and the outcome JSON below records the refusal again
      printf '%s\trefused\t%s\n' "${target}" "${refusal}" >>"${_update_reset_run_dir}/outcomes.tsv"
      continue
    fi
    _update_reset_marked="${_update_reset_marked}${target}"$'\n'
    base_entry="$(update_base_store_dir)/${target#agents/}"
    if [[ "${base_sha}" != '-' ]] \
      && [[ ! -f "${base_entry}" || "$(spine_sha256_of "${base_entry}")" != "${base_sha}" ]]; then
      update_log "WARN: editable reset: the base entry for ${target} moved since request ${id} was reviewed — an effort pin equal to the new base can be overwritten by the reset; review ${base_entry}"
      printf '%s\n' "${target}" >>"${_update_reset_run_dir}/base-drift.list"
    fi
  done <<<"${rows#*$'\n'}"
  update_log "editable reset: request ${id} pending for ${n} body(ies): ${names} — reason: ${reason} (state dir ${state_dir})"
}

# Append one run outcome row: target · outcome · reason|- · sidecar|- · post-reset sha|-.
# The consume step takes the LAST row per target. $1..$5 as named.
update_reset_record_outcome() {
  printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "${3:--}" "${4:--}" "${5:--}" >>"${_update_reset_run_dir}/outcomes.tsv"
}

# After the commit callback: a queued reset body landed iff the merge's outcome ledger
# lists it. Anything else stays in the request for the next run.
update_reset_resolve_queued() {
  local ledger_lines='' target sha
  [[ -n "${_update_reset_id}" && "${_update_reset_queued}" != $'\n' ]] || return 0 # GA-ABSORB[benign]: no queued reset body — nothing to resolve.
  [[ -f "${_update_agent_outcomes_file}" ]] && ledger_lines=$'\n'"$(<"${_update_agent_outcomes_file}")"$'\n'
  while IFS= read -r target; do
    [[ -n "${target}" ]] || continue
    if update_agent_outcome_landed "${target}" "${ledger_lines}"; then
      sha="$(spine_sha256_of "${_update_agent_install_root}/${target}")" || sha='unreadable'
      update_reset_record_outcome "${target}" landed - "${_update_reset_run_dir}/${target#agents/}.reset.json" "${sha}"
    else
      update_reset_record_outcome "${target}" retained apply-not-landed
    fi
  done <<<"${_update_reset_queued}"
}

# Consume step. Writes the per-run outcome JSON, prints the final ledger rows and the
# tally, then moves a fully-served request to consumed/<id>.json or rewrites it to the
# retained bodies, and prints a summary on success. The consumed_utc stamp after the
# move is best-effort: its failure prints a WARN summary and a stamp-failed row and
# keeps the exit code. Exit 0 ok · 3 outcome JSON not written (consume still ran) · 4 the
# request move or rewrite failed (not consumed) · 5 unexpected exception (consume
# aborted). argv: pending consumed_dir outcomes_tsv base_drift_list out_json.
_UPDATE_RESET_CONSUME_PY='
import datetime, json, os, sys
EXIT_OK, EXIT_RECORD_FAILED, EXIT_REQUEST_WRITE_FAILED, EXIT_CONSUME_FAILED = 0, 3, 4, 5

def consume(pending, consumed_dir, tsv, drift_list, out_json):
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    request = json.loads(open(pending, encoding="utf-8").read())
    rid = request["request_id"]
    final = {}
    for line in open(tsv, encoding="utf-8"):
        cols = line.rstrip("\n").split("\t")
        if len(cols) >= 2:
            final[cols[0]] = (cols + ["-"] * 5)[:5]
    drift = {t.strip() for t in open(drift_list, encoding="utf-8") if t.strip()}
    bodies, retained, counts, rc = [], [], {}, EXIT_OK
    for body in request["bodies"]:
        target = body["target"]
        _, outcome, reason, sidecar, sha = final.get(target, [target, "retained", "not-reached", "-", "-"])
        entry = {"target": target, "outcome": outcome, "reason": None if reason == "-" else reason,
                 "base_drift": target in drift, "post_reset_sha256": None if sha == "-" else sha,
                 "deleted_lines": 0, "added_lines": 0, "dropped_text": []}
        if sidecar != "-" and os.path.exists(sidecar):
            side = json.loads(open(sidecar, encoding="utf-8").read())
            entry.update(deleted_lines=len(side["dropped"]), added_lines=side["added_count"],
                         dropped_text=side["dropped"], regions=side["regions"])
        counts[outcome] = counts.get(outcome, 0) + 1
        bodies.append(entry)
        if outcome not in ("landed", "already-at-release"):
            retained.append(body)
        if outcome != "refused":  # refused rows were written at validation
            detail = "deleted_lines=%d added_lines=%d" % (entry["deleted_lines"], entry["added_lines"])
            if entry["reason"]:
                detail += " reason=" + entry["reason"]
            print(f"row\t{target}\toutcome={outcome}\t{detail}")
    try:
        os.makedirs(os.path.dirname(out_json), exist_ok=True)
        tmp = f"{out_json}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"request": request, "run_utc": now, "bodies": bodies}, fh, indent=2)
        os.replace(tmp, out_json)
    except OSError as exc:
        sys.stderr.write(f"outcome record not written ({out_json}): {exc}\n")
        rc = EXIT_RECORD_FAILED
    tally = " ".join(f"{k}={v}" for k, v in sorted(counts.items()))
    print(f"tally\t{tally}", flush=True)
    dest = os.path.join(consumed_dir, f"{rid}.json")
    try:
        if retained:
            request["bodies"] = retained
            tmp = f"{pending}.tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(request, fh, indent=2)
            os.replace(tmp, pending)
        else:
            os.makedirs(consumed_dir, exist_ok=True)
            os.replace(pending, dest)
    except OSError as exc:
        sys.stderr.write(f"consume failed for request {rid}: {exc}\n")
        return EXIT_REQUEST_WRITE_FAILED
    if retained:
        names = ", ".join(b["target"] for b in retained)
        print(f"summary\tWARN: editable reset: request {rid} RETAINED for {names} ({tally})")
        return rc
    print(f"summary\teditable reset: request {rid} CONSUMED ({tally})")
    # The move alone consumes, so a failed stamp leaves rc unchanged; any exception
    # is caught because a consumed request must never reach the NOT-consumed exits.
    try:
        request["consumed_utc"] = now
        with open(f"{dest}.tmp", "w", encoding="utf-8") as fh:
            json.dump(request, fh, indent=2)
        os.replace(f"{dest}.tmp", dest)
    except Exception as exc:
        print(f"summary\tWARN: editable reset: request {rid} is consumed but its consumed_utc stamp was not written ({dest}): {type(exc).__name__}: {exc}")
        print(f"row\t-\toutcome=stamp-failed\tpath={dest}")
    return rc

try:
    sys.exit(consume(*sys.argv[1:6]))
except Exception as exc:
    sys.stderr.write(f"consume aborted by an unexpected {type(exc).__name__}: {exc}\n")
    sys.exit(EXIT_CONSUME_FAILED)
'

# Runs after update_capture_base_content, so a landed body's base already equals the
# release when its request is consumed. Never fatal: the bodies have landed either way.
# A request that survives a failed consume is resolved by the next run's validation,
# which records a body already at its reset target as already-at-release and refuses
# one that moved otherwise. $1 = install root.
update_consume_editable_reset() {
  local root="$1" state_dir out rc=0 kind rel outcome detail reason record tally='tally unknown'
  [[ -n "${_update_reset_id}" ]] || return 0 # GA-ABSORB[benign]: no request was pending this run — nothing to consume.
  state_dir="$(spine_baseline_dir)"
  out="$(update_declines_dir "${root}")/editable-resets/${_update_reset_id}/outcome-$(date -u +%Y%m%dT%H%M%SZ).json"
  local lines
  lines="$(python3 -I -c "${_UPDATE_RESET_CONSUME_PY}" \
    "${state_dir}/editable-reset/pending.json" "${state_dir}/editable-reset/consumed" \
    "${_update_reset_run_dir}/outcomes.tsv" "${_update_reset_run_dir}/base-drift.list" "${out}")" || rc=$?
  while IFS=$'\t' read -r kind rel outcome detail; do
    case "${kind}" in
      row) update_reset_ledger_row "${root}" "${rel}" "${outcome}" "${detail}" "${_update_reset_id}" || true ;; # GA-ABSORB[handled@update_reset_ledger_row]: the helper WARNed, and the outcome JSON carries the same row
      summary) update_log "${rel}" ;;
      tally) tally="${rel}" ;;
      *) ;;
    esac
  done <<<"${lines}"
  case "${rc}" in
    0) update_log "editable reset: outcome recorded → ${out}" ;;
    3)
      update_log "WARN: editable reset: the per-run outcome record was NOT written (${out}); editable-resets.log rows are the only record of this run"
      update_reset_ledger_row "${root}" '-' 'outcome=record-failed' "path=${out}" "${_update_reset_id}" || true # GA-ABSORB[handled@update_reset_ledger_row]: the WARN above already names the failure
      ;;
    *)
      case "${rc}" in
        4) reason='request-write-failed' ;;
        5) reason='unexpected-exception' ;;
        *) reason='helper-failed' ;;
      esac
      record='missing'
      [[ ! -f "${out}" ]] || record="${out}"
      update_log "WARN: editable reset: request ${_update_reset_id} NOT consumed (${tally}) — the next run records a body already at its reset target as already-at-release and refuses one that moved otherwise"
      update_log "WARN: editable reset: request ${_update_reset_id} consume failed (rc ${rc}, reason=${reason}) under ${state_dir}/editable-reset — outcome record: ${record}"
      update_reset_ledger_row "${root}" '-' 'outcome=consume-failed' "rc=${rc} reason=${reason} outcome_record=${record}" "${_update_reset_id}" || true # GA-ABSORB[handled@update_reset_ledger_row]: the WARN above already names the failure
      ;;
  esac
  return 0
}

# ---------------------------------------------------------------------------
# Operator EDITABLE reset — operator surface
# ---------------------------------------------------------------------------
# record / show / cancel / restore. Each runs under the apply-lock, so a request can
# never appear between the plan and the verify process of a running update.

# Copy one file from its resolved real path, so a symlinked source yields a regular file
# holding its bytes rather than a link to a file the run overwrites. rc 1 unless the copy
# is a regular file equal to the source. $1 = source, $2 = copy.
update_copy_image() {
  local real
  real="$(update_realpath "$1")" \
    && [[ -f "${real}" && ! -L "${real}" ]] \
    && spine_atomic_swap "${real}" "$2" \
    && [[ -f "$2" && ! -L "$2" ]] \
    && cmp -s -- "${real}" "$2"
}

# Copy the live body and its base entry into the request's image dir before the
# transaction. agents-bak cannot back a per-request restore: every same-day run of one
# version shares its cycle dir, and it is pruned. Captured once per request: a regular
# <name>.bak means the set is complete, and a leftover request landing again must not
# replace its pre-reset images with the body it already reset. A failed capture removes
# both images, so a lone <name>.bak never reads as a complete set. rc 1 (after a WARN) on
# any failed, mismatched or non-regular image. $1 = install root, $2 = rel, $3 = live body.
update_reset_capture_images() {
  local root="$1" rel="$2" live="$3" dir name base_entry image
  dir="$(update_declines_dir "${root}")/editable-resets/${_update_reset_id}"
  name="${rel#agents/}"
  base_entry="$(update_base_store_dir)/${name}"
  image="${dir}/${name}.bak"
  if [[ -f "${image}" && ! -L "${image}" ]]; then
    update_log "editable reset: keeping the restore images request ${_update_reset_id} already holds for ${rel}"
    return 0
  fi
  if mkdir -p -- "${dir}" \
    && update_copy_image "${live}" "${image}" \
    && { [[ ! -f "${base_entry}" ]] \
      || update_copy_image "${base_entry}" "${dir}/${name}.base.bak"; }; then
    return 0
  fi
  update_delete_files "${image}" "${dir}/${name}.base.bak" \
    || update_log "WARN: editable reset: could not remove the partial restore images of ${rel} from ${dir}"
  update_log "WARN: editable reset: could not write the restore images of ${rel} to ${dir}"
  return 1
}

# Modes record · show need the merge libs; cancel · landed read plain JSON, so a broken
# merge lib can never block withdrawing a request or restoring from one.
# argv: mode merge_lib state_dir root, then per mode — record: reason target... ·
# cancel: pending cancelled_dir · landed: request image dir.
# Exit 0 ok · 4 refused or malformed (reason on stderr) · 5 unreadable outcome record.
_UPDATE_RESET_OPERATOR_PY='
import datetime, hashlib, json, os, re, secrets, sys
mode, merge_lib, state_dir, root = sys.argv[1:5]
now = datetime.datetime.now(datetime.timezone.utc)
stamp = now.strftime("%Y%m%dT%H%M%SZ")

def digest(path):
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()

def refuse(message):
    sys.stderr.write(f"[glass-atrium-update] editable reset: {message}\n")
    sys.exit(4)

if mode in ("record", "show"):
    sys.path.insert(0, merge_lib)
    import editable_merge as em
    import editable_reset as er

def print_preview(target, live_text):
    base_text = em.load_base_text(target, state_dir)
    if base_text is None:
        print(f"  {target}: no base entry, so no preview; the run drops whatever the release does not carry")
        return
    resolution = em.resolve_file(target, live_text, base_text, base_text, reset_to_release=True)
    if resolution.verdict == em.STRUCTURAL:
        print(f"  {target}: EDITABLE region count differs from the base entry; the run routes it to the agent_lifecycle ceremony")
        return
    _, dropped, added = em.reset_region_changes(resolution)
    print(f"  {target}: drops {len(dropped)} line(s), adds {added} line(s) against the base entry (the last deployed release)")
    for line in dropped:
        print(f"    - {line.rstrip(chr(10))}")

if mode == "record":
    reason, targets = sys.argv[5], sys.argv[6:]
    pending = er.get_pending_path(state_dir)
    bodies = []
    for target in targets:
        live = os.path.join(root, target)
        text = open(live, encoding="utf-8").read()
        if not em.resolve_file(target, text, text, None, reset_to_release=True).regions:
            refuse(f"{target} has no EDITABLE regions (reason=no-editable-regions) - nothing recorded")
        entry = {"target": target, "live_sha256": digest(live)}
        base_text = em.load_base_text(target, state_dir)
        if base_text is not None:
            if em.resolve_file(target, text, base_text, base_text, reset_to_release=True).verdict == em.STRUCTURAL:
                refuse(f"{target} EDITABLE region count differs from its base entry (reason=region-count-mismatch) - route it to the agent_lifecycle ceremony; nothing recorded")
            entry["base_sha256"] = digest(em.base_store_dir(state_dir) / os.path.basename(target))
        bodies.append((entry, text))
    rid = f"{stamp}-{secrets.token_hex(3)}"
    request = {"request_id": rid, "recorded_utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
               "reason": reason, "bodies": [entry for entry, _ in bodies]}
    pending.parent.mkdir(parents=True, exist_ok=True)
    tmp = pending.with_name(f"{pending.name}.tmp")
    tmp.write_text(json.dumps(request, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, pending)
    try:
        for entry, _ in bodies:
            target = entry["target"]
            if er.get_pending_request(target, state_dir) != rid:
                raise er.ResetRequestError(f"{pending}: {target} is not marked on read-back")
    except er.ResetRequestError as exc:
        aside = pending.with_name(f"pending.invalid-{rid}.json")
        os.replace(pending, aside)
        refuse(f"the written request failed its own format check ({exc}; reason=malformed) - moved aside to {aside}")
    print(rid)
    print(f"editable reset request {rid} recorded - reason: {reason}")
    for entry, text in bodies:
        print_preview(entry["target"], text)
elif mode == "show":
    pending = er.get_pending_path(state_dir)
    if not pending.exists():
        print(f"editable reset: none pending ({pending.parent})")
        sys.exit(0)
    try:
        er.get_pending_request("agents/.validate.md", state_dir)
    except er.ResetRequestError as exc:
        refuse(f"{exc} (reason=malformed) - cancel it with --cancel-editable-reset")
    request = json.loads(pending.read_text(encoding="utf-8"))
    rid, recorded, reason = request["request_id"], request.get("recorded_utc", "-"), request.get("reason", "-")
    print(f"editable reset request {rid} - recorded {recorded} - reason: {reason}")
    print(f"  pending: {pending}")
    for body in request["bodies"]:
        target = body["target"]
        live = os.path.join(root, target)
        if not os.path.isfile(live):
            print(f"  {target}: body absent; the run refuses it (reason=body-absent)")
            continue
        if digest(live) != body["live_sha256"]:
            print(f"  {target}: live body changed since it was recorded; the run refuses it (reason=live-moved) - cancel and re-record")
        print_preview(target, open(live, encoding="utf-8").read())
elif mode == "cancel":
    pending, cancelled_dir = sys.argv[5:7]
    try:
        request = json.loads(open(pending, encoding="utf-8").read())
    except (OSError, UnicodeDecodeError, ValueError):
        request = {}
    if not isinstance(request, dict):
        request = {}
    rid = request.get("request_id")
    if not isinstance(rid, str) or not re.match(r"^[A-Za-z0-9_.-]+$", rid):
        rid = f"malformed-{stamp}"
    os.makedirs(cancelled_dir, exist_ok=True)
    dest = os.path.join(cancelled_dir, f"{rid}.json")
    if os.path.exists(dest):
        dest = os.path.join(cancelled_dir, f"{rid}-{stamp}.json")
    os.replace(pending, dest)
    print(f"{rid}\t{dest}")
    bodies = request.get("bodies")
    for body in bodies if isinstance(bodies, list) else []:
        if isinstance(body, dict) and isinstance(body.get("target"), str):
            print(body["target"])
elif mode == "landed":
    image_dir = sys.argv[5]
    landed = {}
    for name in sorted(os.listdir(image_dir)):
        if not (name.startswith("outcome-") and name.endswith(".json")):
            continue
        try:
            record = json.loads(open(os.path.join(image_dir, name), encoding="utf-8").read())
        except (OSError, UnicodeDecodeError, ValueError) as exc:
            sys.stderr.write(f"[glass-atrium-update] editable reset restore: unreadable outcome record {name}: {exc}\n")
            sys.exit(5)
        for body in record.get("bodies", []):
            if body.get("outcome") == "landed" and body.get("post_reset_sha256"):
                landed[body["target"]] = body["post_reset_sha256"]
    for target, sha in sorted(landed.items()):
        print(f"{target}\t{sha}")
'

# Record a reset request for the named agents. The charter and existence checks run here
# in shell, against the same predicate the apply stage uses, before any python reads a
# body. $1 = reason, $2 = newline-separated agent names.
update_record_editable_reset() {
  local reason="$1" names="$2" root state_dir pending name rel out rc=0 rid seen=$'\n'
  local -a targets=()
  root="$(update_ga_root)"
  update_require_tools python3
  update_serialize_begin
  state_dir="$(spine_baseline_dir)"
  pending="${state_dir}/editable-reset/pending.json"
  [[ ! -e "${pending}" ]] \
    || update_die_code 16 "editable reset: a request is already pending (reason=pending-exists, ${pending}) — review it with --show-editable-reset or withdraw it with --cancel-editable-reset; nothing recorded"
  while IFS= read -r name; do
    [[ -n "${name}" ]] || continue
    rel="${name#agents/}"
    rel="agents/${rel%.md}.md"
    case "${rel#agents/}" in
      */* | *'..'* | .*) update_die_code 16 "editable reset: invalid agent name '${name}' (reason=invalid-name) — nothing recorded" ;;
      *) ;;
    esac
    spine_is_merge_claimed_path "${rel}" \
      || update_die_code 16 "editable reset: ${rel} is not a merge-claimed agent body (reason=not-merge-claimed) — nothing recorded"
    [[ -f "${root}/${rel}" ]] \
      || update_die_code 16 "editable reset: ${rel} does not exist in ${root} (reason=body-absent) — nothing recorded"
    [[ "${seen}" == *$'\n'"${rel}"$'\n'* ]] && continue
    seen="${seen}${rel}"$'\n'
    targets+=("${rel}")
  done <<<"${names}"
  out="$(python3 -I -c "${_UPDATE_RESET_OPERATOR_PY}" record "${_update_merge_lib_dir}" "${state_dir}" "${root}" \
    "${reason}" "${targets[@]}")" || rc=$?
  case "${rc}" in
    0) ;;
    4) update_die_code 16 "editable reset: request refused (reason on the line above) — nothing recorded" ;;
    *) update_die "editable reset: the request writer failed (rc ${rc}) under ${state_dir}/editable-reset — check it left no pending.json behind" ;;
  esac
  rid="${out%%$'\n'*}"
  printf '%s\n' "${out#*$'\n'}"
  for rel in "${targets[@]}"; do
    update_reset_ledger_row "${root}" "${rel}" 'outcome=recorded' '-' "${rid}" || true # GA-ABSORB[handled@update_reset_ledger_row]: the helper WARNed, and pending.json is itself the durable record
  done
  update_log "editable reset: request ${rid} recorded for ${#targets[@]} body(ies) — ${pending}"
  printf 'The next update applies it only when it resolves this install root and state dir:\n'
  printf '  GA_ROOT=%q ATRIUM_UPDATE_STATE_DIR=%q glass-atrium update\n' "${root}" "${state_dir}"
}

# Preview the pending request; writes nothing.
update_show_editable_reset() {
  local root state_dir rc=0
  root="$(update_ga_root)"
  update_require_tools python3
  update_serialize_begin
  state_dir="$(spine_baseline_dir)"
  python3 -I -c "${_UPDATE_RESET_OPERATOR_PY}" show "${_update_merge_lib_dir}" "${state_dir}" "${root}" || rc=$?
  case "${rc}" in
    0) ;;
    4) update_die_code 16 "editable reset: the pending request is invalid (reason on the line above)" ;;
    *) update_die "editable reset: the preview failed (rc ${rc}) under ${state_dir}/editable-reset" ;;
  esac
}

# Withdraw the pending request: moved to cancelled/, never deleted. A malformed request
# can be withdrawn too — that is the remedy exit 16 names.
update_cancel_editable_reset() {
  local root state_dir pending out rc=0 rid dest rel
  root="$(update_ga_root)"
  update_require_tools python3
  update_serialize_begin
  state_dir="$(spine_baseline_dir)"
  pending="${state_dir}/editable-reset/pending.json"
  if [[ ! -e "${pending}" ]]; then
    update_log "editable reset: none pending (${state_dir}/editable-reset) — nothing to cancel"
    return 0
  fi
  out="$(python3 -I -c "${_UPDATE_RESET_OPERATOR_PY}" cancel "${_update_merge_lib_dir}" "${state_dir}" "${root}" \
    "${pending}" "${state_dir}/editable-reset/cancelled")" || rc=$?
  [[ "${rc}" -eq 0 ]] \
    || update_die "editable reset: cancel failed (rc ${rc}) — ${pending} may still be pending; check it with --show-editable-reset"
  IFS=$'\t' read -r rid dest <<<"${out%%$'\n'*}"
  if [[ "${out}" == *$'\n'* ]]; then
    while IFS= read -r rel; do
      [[ -n "${rel}" ]] || continue
      update_reset_ledger_row "${root}" "${rel}" 'outcome=cancelled' "moved_to=${dest}" "${rid}" || true # GA-ABSORB[handled@update_reset_ledger_row]: the helper WARNed, and the cancelled request file is itself the durable record
    done <<<"${out#*$'\n'}"
  fi
  update_log "editable reset: request ${rid} CANCELLED — moved to ${dest}; no body was touched"
}

# Restore every body request $1 landed, and its base entry, from the request's durable
# images. A body whose live hash differs from its recorded post-reset hash is refused,
# because the restore would discard edits made after the reset — unless $2 = 1. Exit 10
# on a missing record or any refused or failed body.
update_restore_editable_reset() {
  local rid="${1:-}" allow_moved="${2:-0}" root dir store rows rc=0 target post_sha image live real actual
  local count=0 fail=0
  [[ -n "${rid}" ]] || update_die_code 10 "--restore-editable-reset requires a <request-id>"
  # SECURITY: the id is joined to the declines dir — no separators or traversal.
  case "${rid}" in
    */* | *'..'* | .*) update_die_code 10 "invalid request id (no path separators): ${rid}" ;;
    *) ;;
  esac
  root="$(update_ga_root)"
  update_require_tools python3
  dir="$(update_declines_dir "${root}")/editable-resets/${rid}"
  [[ -d "${dir}" ]] || update_die_code 10 "no editable reset record for request '${rid}' (${dir})"
  store="$(update_base_store_dir)"
  update_serialize_begin
  rows="$(python3 -I -c "${_UPDATE_RESET_OPERATOR_PY}" landed "${_update_merge_lib_dir}" '' "${root}" "${dir}")" || rc=$?
  [[ "${rc}" -eq 0 ]] \
    || update_die_code 10 "editable reset restore: the outcome records under ${dir} could not be read (rc ${rc}) — nothing restored"
  [[ -n "${rows}" ]] || update_die_code 10 "editable reset restore: request ${rid} landed no body (${dir}) — nothing to restore"
  while IFS=$'\t' read -r target post_sha; do
    [[ -n "${target}" ]] || continue
    case "${target#agents/}" in
      "${target}" | */* | *'..'* | .*)
        update_log "WARN: editable reset restore: the outcome record names a target outside agents/ — skipping: ${target}"
        fail=1
        continue
        ;;
      *) ;;
    esac
    image="${dir}/${target#agents/}.bak"
    live="${root}/${target}"
    # A link image would land the link itself over the body or base entry (the swap copies links as links).
    if [[ -L "${image}" || -L "${dir}/${target#agents/}.base.bak" ]]; then
      update_log "WARN: editable reset restore: ${target} REFUSED (reason=image-symlink) — a restore image under ${dir} is a symlink, not the captured copy"
      update_reset_ledger_row "${root}" "${target}" 'outcome=restore-failed' 'reason=image-symlink' "${rid}" || true # GA-ABSORB[handled@update_reset_ledger_row]: the WARN above names the refusal and the run exits 10
      fail=1
      continue
    fi
    if [[ ! -f "${image}" ]]; then
      update_log "WARN: editable reset restore: no before-image for ${target} (${image})"
      update_reset_ledger_row "${root}" "${target}" 'outcome=restore-failed' 'reason=image-absent' "${rid}" || true # GA-ABSORB[handled@update_reset_ledger_row]: the WARN above names the failure and the run exits 10
      fail=1
      continue
    fi
    actual='absent'
    [[ ! -f "${live}" ]] || actual="$(spine_sha256_of "${live}")" || actual='unreadable'
    if [[ "${actual}" != "${post_sha}" ]]; then
      if [[ "${allow_moved}" -ne 1 ]]; then
        update_log "WARN: editable reset restore: ${target} REFUSED (reason=live-moved) — it changed after the reset landed, so a restore would discard those edits; rerun with --allow-live-moved to overwrite them"
        update_reset_ledger_row "${root}" "${target}" 'outcome=restore-refused' 'reason=live-moved' "${rid}" || true # GA-ABSORB[handled@update_reset_ledger_row]: the WARN above names the refusal and the run exits 10
        fail=1
        continue
      fi
      update_log "WARN: editable reset restore: ${target} changed after the reset landed — overwriting it (--allow-live-moved)"
    fi
    real="$(update_realpath "${live}" 2>/dev/null || printf '%s\n' "${live}")" # GA-ABSORB[benign]: an unresolvable path is restored at its literal location
    if ! spine_atomic_swap "${image}" "${real}"; then
      update_log "WARN: editable reset restore FAILED for ${target}"
      update_reset_ledger_row "${root}" "${target}" 'outcome=restore-failed' 'reason=swap-failed' "${rid}" || true # GA-ABSORB[handled@update_reset_ledger_row]: the WARN above names the failure and the run exits 10
      fail=1
      continue
    fi
    update_log "restored ${target} from editable reset ${rid} before-image"
    count=$((count + 1))
    # base after live, so the next merge never anchors on a base whose body was not reverted
    update_restore_base_entry "${target#agents/}" "${dir}" "${store}" || fail=1
    update_reset_ledger_row "${root}" "${target}" 'outcome=restored' "allow_live_moved=${allow_moved}" "${rid}" || true # GA-ABSORB[handled@update_reset_ledger_row]: the helper WARNed, and the restore log line above records the restore
  done <<<"${rows}"
  update_log "editable reset restore complete: ${count} body(ies) from request ${rid}"
  [[ "${fail}" -eq 0 ]] \
    || update_die_code 10 "one or more editable reset restores failed or were refused (see WARN lines) — request ${rid}"
}

# Live-only frontmatter advisory. The candidate's frontmatter comes verbatim from the
# release skeleton and only the merge lib's narrow allowlist is re-attached, so a live
# key that is neither allowlisted nor release-carried is dropped by design. That is the
# intended policy — inverting it would retain keys the vendor removed on purpose — but
# the drop must be ANNOUNCED, so the next unallowlisted key surfaces in the run log
# rather than only in the resulting file. ADVISORY only: exactly one line, never a blocked merge.
# $1 = repo-relative path, $2 = the editable_merge plan line.
update_warn_dropped_frontmatter() {
  local rel="$1" keys
  keys="$(update_plan_field fm_unallowlisted "$2")"
  # `none` = nothing to announce; empty = a plan line that carries no such field at all.
  [[ -n "${keys}" && "${keys}" != 'none' ]] || return 0 # GA-ABSORB[benign]: no dropped key (or a plan line without the field) leaves the advisory with nothing to say; the merge is unaffected either way.
  update_log "WARN: live-only frontmatter — ${rel} carries frontmatter key(s) the release does not and the merge allowlist does not preserve: ${keys}; the merged body DROPS them, so port the value into the release body or add the key to the allowlist (advisory — the candidate is still offered)"
}

# Single idempotent cleanup: remove ONLY what this run created. Registered on
# EXIT INT TERM so the apply lock is released on every exit path and the next
# writer — daemon or updater — can take it.
update_cleanup() {
  local exit_code=$?
  # First, so no ticker outlives the run it was heartbeating for.
  update_ticker_stop
  # Headless DB-job finalization: any exit that did NOT already mark the row
  # 'completed' (update_die, a crash caught by the trap)
  # leaves an in-progress row → mark it 'failed' with the exit code so the P3-T3
  # stale sweep + the web UI never observe a phantom-active job. Best-effort +
  # WHERE-guarded on status='in-progress' (a stale-sweep 'failed' is never
  # clobbered). No-op in the interactive path (no job row opened).
  if [[ "${_update_headless}" -eq 1 && -n "${_update_job_id}" && "${_update_job_final}" -ne 1 ]]; then
    update_job_fail "aborted (exit=${exit_code})"
  fi
  if [[ "${_update_lock_acquired}" -eq 1 ]]; then
    # Path-guarded rm -rf (via the shared lib) — the lock dir now holds a pid
    # file, so a bare rmdir would fail; the lib releases ONLY a lock we still own.
    apply_lock_release "$(apply_lock_get_dir)"
    _update_lock_acquired=0
  fi
  if [[ -n "${_update_workdir}" && -d "${_update_workdir}" ]]; then
    # Snapshot preservation (finding #7): a swap that BEGAN but did NOT commit
    # cleanly leaves the pre-swap snapshot as the ONLY rollback source, yet the
    # workdir rm below would destroy it. The committing callback drops a
    # `.commit-ok` marker on a clean apply; its ABSENCE beside a non-empty snapshot
    # means a failed/interrupted apply — preserve that snapshot BESIDE agents-bak
    # before tearing the workdir down (no-op when the snapshot is empty = nothing
    # was swapped).
    if [[ ! -f "${_update_workdir}/.commit-ok" ]]; then
      update_preserve_snapshot
    fi
    if ga_guard_path "${_update_workdir}"; then
      rm -rf -- "${_update_workdir:?}"
    fi
    _update_workdir=""
  fi
}

# Signal disposition. A handler that merely RETURNS resumes the interrupted script
# at the next statement — with the apply-lock released, the workdir (and the merge
# outcome ledger inside it) deleted and the headless row already marked failed, so
# the rest of the run walks on over torn-down state. Clean up once, disarm both the
# EXIT trap and this one, then re-raise under the default disposition so the process
# dies of the signal and the parent reads 128+signum. The subshell exit seeds `$?`
# for update_cleanup, whose failed-row message records that same status.
# Args: $1 = signal name · $2 = its number.
update_on_signal() {
  local sig="$1" num="$2"
  (exit $((128 + num)))
  update_cleanup
  trap - EXIT "${sig}"
  kill -s "${sig}" "$$"
}

# Acquire the daemon .apply-lock — the single atomic guard serializing this run
# against the daemon's own writer. A daemon apply already holding it makes the
# mkdir loud-fail and we abort; a daemon reaching for it while we hold it fails
# the same way and skips with a named reason.
update_serialize_begin() {
  local lock_dir
  # Ensure the reports dir exists (same as daemon-apply.sh) so the lock mkdir
  # fails ONLY on genuine contention, not a missing parent.
  mkdir -p -- "$(apply_lock_get_reports_dir)"
  lock_dir="$(apply_lock_get_dir)"
  # Shared stale-reclaim acquire: a crashed daemon (SIGKILL, no EXIT trap) leaves
  # a stranded lock that the lib reclaims once the holder is not-live AND aged
  # past the TTL — so the updater no longer loud-fails forever on a dead lock. A
  # LIVE daemon apply still blocks here (writer mutual exclusion preserved).
  apply_lock_acquire "${lock_dir}"
  if [[ "${apply_lock_acquired}" != true ]]; then
    update_die "another apply is in progress (lock held): ${lock_dir}"
  fi
  _update_lock_acquired=1
}

# ---------------------------------------------------------------------------
# Download + stage the latest GitHub Release asset
# ---------------------------------------------------------------------------

# Fetch the latest release's manifest.json + hashed bundle into $1 (download dir)
# and extract the bundle into $2 (new-release tree). Echoes nothing; on success
# $2 holds the new tree and $1/manifest.json the new manifest. Honors the
# ATRIUM_UPDATE_SRC_DIR / ATRIUM_UPDATE_SRC_MANIFEST test seam (both set → skip
# the network entirely, the supplied tree + manifest are used verbatim).
update_fetch_release() {
  local dl_dir="$1" new_dir="$2" slug bundle
  mkdir -p -- "${dl_dir}" "${new_dir}"

  if [[ -n "${ATRIUM_UPDATE_SRC_DIR:-}" && -n "${ATRIUM_UPDATE_SRC_MANIFEST:-}" ]]; then
    update_log "test seam: using local source tree ${ATRIUM_UPDATE_SRC_DIR}"
    cp -- "${ATRIUM_UPDATE_SRC_MANIFEST}" "${dl_dir}/manifest.json"
    cp -Rp -- "${ATRIUM_UPDATE_SRC_DIR}/." "${new_dir}/"
    return 0
  fi

  slug="$(update_release_slug)"
  [[ -n "${slug}" ]] \
    || update_die "release repo NOT configured — set ATRIUM_RELEASE_REPO=<owner/repo> or [release].repo in config.toml"
  update_require_tools curl tar
  update_log "downloading latest release from ${slug}"
  # PARITY: install.sh::fetch_release MIRRORS this fixed-URL curl fetch by
  # documented design (a fresh curl|bash install has nothing on disk to source) —
  # keep the two in lockstep. MANIFEST-FIRST: curl cannot glob an asset name, so
  # the manifest is fetched from the latest-form URL first and the bundle name
  # derived from its .version, then the bundle fetched from the version-pinned
  # tag URL (releases/download/v<version>/…, the publish-release
  # v<manifest.version> tag contract) — no gh, no auth, no GitHub API, and no
  # two-request "latest" race. -f is load-bearing: plain curl exits 0 on a 404
  # HTML body, which would poison the download.
  local base manifest_url
  base="https://github.com/${slug}/releases"
  manifest_url="${base}/latest/download/manifest.json"
  curl -fSL --retry 3 -o "${dl_dir}/manifest.json" "${manifest_url}" \
    || update_die_code 14 "manifest download failed: ${manifest_url}"

  # Derive the bundle name from the downloaded manifest's version (the release
  # this update targets) — the bundle is named glass-atrium-bundle-<version>.tar.gz
  # by publish-release.sh from the SAME manifest version, and the version-pinned
  # tag URL makes any other asset structurally unreachable (no glob to disambiguate).
  local version expected bundle_url
  version="$(jq -r '.version // empty' "${dl_dir}/manifest.json")"
  [[ -n "${version}" ]] \
    || update_die_code 14 "release manifest.json carries no .version — cannot derive the expected bundle name"
  expected="glass-atrium-bundle-${version}.tar.gz"
  bundle_url="${base}/download/v${version}/${expected}"
  bundle="${dl_dir}/${expected}"
  curl -fSL --retry 3 -o "${bundle}" "${bundle_url}" \
    || update_die_code 14 "bundle download failed: ${bundle_url}"

  tar -xzf "${bundle}" -C "${new_dir}" \
    || update_die "bundle extraction failed: ${bundle}"
}

# Refuse a release older than the install (exit 21) unless the run holds the downgrade opt-in. A version
# without an order passes with a note, as in the installer; an install root without a manifest is one, never
# a fresh install. Both versions are quoted for the log: a suffix the order ignores can hold any character.
# $1 = the release's version · $2 = install root.
update_refuse_downgrade() {
  local release="$1" root="$2" installed refusal rc=0
  installed="$(jq -r '.version // "unknown"' -- "${root}/manifest.json" 2>/dev/null || printf 'unknown')"
  spine_is_older_version "${release}" "${installed}" || rc=$?
  [[ "${rc}" -ne 1 ]] || return 0
  printf -v release '%q' "${release}"
  printf -v installed '%q' "${installed}"
  if [[ "${rc}" -ne 0 ]]; then
    update_log "Cannot order versions '${installed}' and '${release}' — downgrade check skipped."
  elif [[ "${_update_allow_downgrade}" -eq 1 ]]; then
    update_log "Downgrading ${root}: ${installed} -> ${release} (--allow-downgrade)."
  else
    refusal="The release (${release}) is older than the installed version (${installed}). No installed file was changed. To install it anyway, run \"glass-atrium update --allow-downgrade\" in a terminal."
    update_job_fail "${refusal}"
    update_die_code 21 "${refusal}"
  fi
}

# ---------------------------------------------------------------------------
# Roster-migration gate (T20 / gate G8) — fail-closed
# ---------------------------------------------------------------------------
#
# A release that ADDS or REMOVES an agent is a ROSTER change, NOT a content edit.
# It MUST NOT be auto-applied by the silent deterministic sync: a top-level
# agents/<name>.md is excluded by the spine (E4 merge path), but agent-registry.json
# is a NON-agent file that WOULD flow through the deterministic sync and silently swap
# an agent into / out of the roster. Roster changes belong to the agent_lifecycle
# human-pause ceremony (create/delete passes its gate + the two HITL pauses), so
# this gate refuses/defers them. A pure CONTENT edit to an already-present agent
# (same name on both sides) is NOT a roster change and passes through to E4.
#
# The roster is the UNION of two signals so a half-applied release (file present
# but registry stale, or vice-versa) is still caught:
#   * the agents/<name>.md file set (top-level only; references/ +
#     GLASS_ATRIUM_GLOBAL_RULES.md excluded — they are not agents)
#   * the agent-registry.json `.agents` object keys (the authoritative roster)

# Emit (one per line) the agent NAMES a manifest declares via its files[] — the
# top-level agents/<name>.md entries, with the references/ subtree and the
# non-agent GLASS_ATRIUM_GLOBAL_RULES.md charter excluded. Empty when the manifest is absent
# or unparseable (the comparison degrades to the other signal, never errors).
update_roster_names_from_manifest() {
  local manifest="$1"
  [[ -f "${manifest}" ]] || return 0
  jq -r '
    .files[]
    | select(type == "string")
    | select(test("^agents/[^/]+\\.md$"))
    | sub("^agents/"; "") | sub("\\.md$"; "")
    | select(. != "GLASS_ATRIUM_GLOBAL_RULES")
  ' -- "${manifest}" 2>/dev/null || true
}

# Emit (one per line) the agent NAMES present as top-level agents/<name>.md files
# under an install root (filesystem glob, non-recursive so references/ is skipped),
# with GLASS_ATRIUM_GLOBAL_RULES.md excluded. Empty when the agents dir is absent.
update_roster_names_from_dir() {
  local root="$1" file base
  # No `nullglob` (unsafe to set in a sourced lib) — guard each match instead so
  # an empty agents/ dir yields the literal glob, which the -e test rejects.
  for file in "${root}"/agents/*.md; do
    [[ -e "${file}" ]] || continue
    base="${file##*/}"
    base="${base%.md}"
    [[ "${base}" == 'GLASS_ATRIUM_GLOBAL_RULES' ]] && continue
    printf '%s\n' "${base}"
  done
}

# Emit (one per line) the registry agent KEYS from an agent-registry.json — the
# `.agents` object keys (the authoritative roster). Empty when the file is absent
# or unparseable, so a registry-less release falls back to the file-set signal.
update_roster_keys_from_registry() {
  local registry="$1"
  [[ -f "${registry}" ]] || return 0
  jq -r '(.agents // {}) | keys[]' -- "${registry}" 2>/dev/null || true
}

# Emit the sorted-unique roster of the incoming RELEASE: the manifest agent-file
# set ∪ the new-tree registry keys. Args: $1 = new manifest · $2 = new registry.
update_roster_new() {
  local manifest="$1" registry="$2"
  {
    update_roster_names_from_manifest "${manifest}"
    update_roster_keys_from_registry "${registry}"
  } | LC_ALL=C sort -u
}

# Emit the sorted-unique roster of the LIVE install: the filesystem agent-file set
# ∪ the local registry keys. Arg: $1 = install root.
update_roster_local() {
  local root="$1"
  {
    update_roster_names_from_dir "${root}"
    update_roster_keys_from_registry "${root}/agent-registry.json"
  } | LC_ALL=C sort -u
}

# Emit the sorted-unique PRIOR-VENDOR roster — the agent names the prior installed
# release declared, read from the stored base@install baseline manifest (the
# `spine_set_baseline` anchor; agent-file `.files[]` entries only — the baseline
# carries no registry). This is the provenance signal that lets the gate tell a
# VENDOR-dropped agent apart from a USER-added local-only agent. Empty when no
# baseline exists (first-ever update / relocated install) → the caller then flags
# NO removes, so a missing baseline degrades to "never false-block a removal".
# Arg: $1 = baseline manifest path (may be empty/absent).
update_roster_prior_vendor() {
  local baseline_manifest="${1:-}"
  [[ -n "${baseline_manifest}" && -f "${baseline_manifest}" ]] || return 0
  update_roster_names_from_manifest "${baseline_manifest}" | LC_ALL=C sort -u
}

# Emit the roster DELTA between the release and the live install, one change per
# line: `add <name>` or `remove <name>`. Empty output ⇒ no roster change (pure
# content / non-agent change) which the caller passes straight through.
#
# Provenance asymmetry (the T20 false-positive FIX):
#   * ADD    = present in the release roster, absent LOCALLY → an agent the install
#              does not yet have. Keyed on the local set: a user-added agent already
#              present locally is NOT re-flagged, and it can never appear here (it is
#              absent from the release), so adds carry no user-local false positive.
#   * REMOVE = present in the PRIOR-VENDOR baseline, absent in the NEW RELEASE → the
#              vendor dropped one of ITS OWN agents. Keyed on the prior-vendor
#              baseline (NOT the full local set): an agent the USER added via
#              agent_lifecycle — present locally but never in any vendor release — is
#              NOT a vendor removal and therefore does NOT gate. Before this fix the
#              remove side compared release-vs-local, so every customized install
#              (the common case) false-blocked on its user-local agents.
# A missing baseline yields an empty prior-vendor roster → no removes flagged
# (degrade-safe: never false-block a removal). Args: $1 = new manifest · $2 = new
# registry · $3 = install root · $4 = prior-vendor baseline manifest (optional).
update_detect_roster_changes() {
  local new_manifest="$1" new_registry="$2" install_root="$3" baseline_manifest="${4:-}"
  local new_list local_list prior_vendor name
  new_list="$(update_roster_new "${new_manifest}" "${new_registry}")"
  local_list="$(update_roster_local "${install_root}")"
  prior_vendor="$(update_roster_prior_vendor "${baseline_manifest}")"
  # `comm` requires sorted input (every list is already `sort -u`-ed). The empty
  # line a bare "" produces sorts first and is filtered by the -n guard below.
  # The add side splits on PROVENANCE the way the remove side does. A name the
  # release ships and this install lacks is a vendor ADD only when no prior vendor
  # release shipped it too: a name the prior baseline carries and disk no longer
  # does was deleted here — through the very ceremony this gate defers to — and
  # installing it again would undo that deletion on every update.
  while IFS= read -r name; do
    [[ -n "${name}" ]] || continue
    if [[ $'\n'"${prior_vendor}"$'\n' == *$'\n'"${name}"$'\n'* ]]; then
      printf 'deleted-locally %s\n' "${name}"
    else
      printf 'add %s\n' "${name}"
    fi
  done < <(LC_ALL=C comm -23 <(printf '%s\n' "${new_list}") <(printf '%s\n' "${local_list}"))
  # remove = prior-vendor baseline MINUS the new release (vendor-dropped only).
  while IFS= read -r name; do
    [[ -n "${name}" ]] && printf 'remove %s\n' "${name}"
  done < <(LC_ALL=C comm -23 <(printf '%s\n' "${prior_vendor}") <(printf '%s\n' "${new_list}"))
  # Always succeed: this function only EMITS the roster diff to stdout — its exit
  # status carries no meaning. An empty prior_vendor makes `comm` surface a spurious
  # blank line that the loop's `[[ -n ]]` guard rejects (returning 1), so without
  # this the final loop's status would propagate 1 and fail the caller's `set -e`
  # command substitution. (The original relied on both comm operands being
  # non-empty; the provenance fix introduces an empty-operand case.)
  return 0
}

# The gate proper (T20 / gate G8). Reports every detected add/remove, then decides
# BY DIRECTION: the ADD direction proceeds — a release-shipped new agent
# lands as a vendor row through the create path of the agent stage — while the REMOVE
# direction keeps today's behaviour, refusing and directing the user to the
# agent_lifecycle ceremony unless ATRIUM_UPDATE_ALLOW_ROSTER is set. One combined
# change string is detected across both directions, so the decision is a SPLIT of that
# string rather than a branch that already existed: a release that adds one agent and
# drops another still dies on the drop. The override is thereby scoped to the remove
# direction — on an add-only release the gate returns before reading it. No roster
# change → a silent pass-through (return 0). Args mirror update_detect_roster_changes.
update_roster_gate() {
  local new_manifest="$1" new_registry="$2" install_root="$3" baseline_manifest="${4:-}" changes line removes
  changes="$(update_detect_roster_changes "${new_manifest}" "${new_registry}" "${install_root}" "${baseline_manifest}")"
  if [[ -z "${changes}" ]]; then
    return 0
  fi
  update_log "ROSTER CHANGE DETECTED — this release adds or removes an agent:"
  while IFS= read -r line; do
    [[ -n "${line}" ]] && update_log "  ${line}"
  done <<<"${changes}"
  # No match is data, not an error: an add-only release has an empty remove half.
  removes="$(printf '%s\n' "${changes}" | grep '^remove ' || true)"
  if [[ -z "${removes}" ]]; then
    # Line-prefix matches in-shell — an early-exit reader would race the multi-line writer and lose the match.
    if [[ $'\n'"${changes}" == *$'\n''add '* ]]; then
      update_log "roster ADD only — the release-shipped agent installs in-band through the updater's create path"
    fi
    if [[ $'\n'"${changes}" == *$'\n''deleted-locally '* ]]; then
      update_log "roster deleted-locally — the release still ships an agent this install removed; its body is NOT re-created (re-add through python -m agent_lifecycle add)"
    fi
    return 0
  fi
  if [[ -n "${ATRIUM_UPDATE_ALLOW_ROSTER:-}" ]]; then
    update_log "ATRIUM_UPDATE_ALLOW_ROSTER set — proceeding past the roster gate on explicit confirmation"
    return 0
  fi
  update_die "roster changes are NOT auto-applied — run the agent_lifecycle human-pause ceremony (python -m agent_lifecycle add|extend|delete) to add or remove an agent, then re-run the update (override for an explicit, non-silent apply: ATRIUM_UPDATE_ALLOW_ROSTER=1)"
}

# The REMOVE-direction orphan report, whose ADD-direction counterpart is the roster
# dispatch's withhold backstop (finding #16). Under ATRIUM_UPDATE_ALLOW_ROSTER a release that DROPS a vendor
# agent correctly swaps in the new (agent-less) registry — but no step of this flow
# removes a file the release stopped shipping, so the USER-EDITABLE agents/<name>.md
# LINGERS on disk with no registry key: a silent orphan the roster gate never
# re-detects (it keys removals on the prior-vendor baseline, which the just-advanced
# baseline no longer carries). Emit (one per line) each prior-vendor agent NAME the
# new release dropped whose agents/<name>.md is still present — the leftover bodies to surface
# for MANUAL review (NOT auto-removed; the registry is NOT withheld — the drop is
# intended). Provenance-scoped like the gate's remove side: a USER-added local-only
# agent (never in the baseline) is not a vendor drop and never appears here. Empty
# when no vendor drop has a lingering body. Args: $1 = new manifest · $2 = new
# registry · $3 = install root · $4 = prior-vendor baseline manifest.
update_roster_orphan_registry_removes() {
  local new_manifest="$1" new_registry="$2" install_root="$3" baseline_manifest="${4:-}"
  local new_list prior_vendor name
  new_list="$(update_roster_new "${new_manifest}" "${new_registry}")"
  prior_vendor="$(update_roster_prior_vendor "${baseline_manifest}")"
  while IFS= read -r name; do
    [[ -n "${name}" ]] || continue
    [[ -e "${install_root}/agents/${name}.md" ]] || continue
    printf '%s\n' "${name}"
  done < <(LC_ALL=C comm -23 <(printf '%s\n' "${prior_vendor}") <(printf '%s\n' "${new_list}"))
}

# ---------------------------------------------------------------------------
# Agent EDITABLE-region merge — E4 (T17-T19), the live integration
# ---------------------------------------------------------------------------
#
# This is the agent-file counterpart to the deterministic sync: spine_is_excluded_path
# claims exactly the top-level agents/<name>.md other than the charter, so each such
# changed body flows through the three-anchor (base@install / vendor / local) resolver
# in autoagent/lib/editable_merge.py instead of being byte-swapped. Nested agent
# markdown (agents/references/, agents/templates/) and the charter are NOT claimed
# here — the spine selects them and they travel the byte-swap like any other manifest
# row, so nothing below reaches them. The merged
# candidate is applied through the shared git-free git_txn_apply transaction
# (before-image → apply → verify → leave|restore). Reuse only — no merge logic is
# re-implemented here; this is the wiring.
#
# Per-file verdicts (from editable_merge `plan`) route as follows:
#   * REFUSED (sensitive path/diff, plan rc 3)  -> skipped, reported (never written)
#   * structural-change (region-count mismatch) -> routed to the agent_lifecycle
#                                                  ceremony (NOT auto-applied)
#   * gated-2way-present-both                   -> the base-less region reached the
#                                                  arbiter and it answered nothing ->
#                                                  marker-bearing REPORT, never
#                                                  landable -> local body kept, decline
#                                                  recorded, repaired by hand (below)
#   * merge-pending-arbitration                 -> the contested gap emitted neither
#                                                  side -> the same decline, local
#                                                  body kept, decline recorded
#   * merge-arbiter-resolved (changed)          -> the arbiter answered every
#                                                  contested gap, marker-free ->
#                                                  collected -> txn, and the
#                                                  improvement-verify gate reads it
#   * a verdict named in NONE of the arms       -> fail-closed decline, recorded,
#                                                  zero bytes written
#   * keep-local / no-op (changed=False)         -> no write
#   * keep-local|take-release|merge-clean (changed) -> collected -> txn
# A release-only agent file (an ADD: present in the release, absent locally) has no
# local anchor and so nothing to merge; it lands through update_create_agent_body,
# the create path that sits beside the shared transaction rather than in this loop's
# candidate set.
#
# CONFLICT REPAIR — the ceremony is NOT the route for a conflicted region. Its six
# subcommands (add / extend / delete / orphan-scan / sync-inject / sync-gate-roster)
# express no in-region reconcile, and `extend` is additive-only: it HALTS on exactly
# the value mutation a conflicted region requires. The pair below is the repair that
# works, and the image capture is a REQUIRED step, not an optional one — without it
# the resolution can be neither verified nor reversed:
#   1. capture a pre-change image of BOTH the live body and its base-store entry
#   2. edit the LIVE body to resolve the region by hand (vendor lines transplanted in)
#   3. sync the base store to the release the conflict was reported against
#   4. re-run the resolver against the captured images — the verdict transitions from
#      the contested decline to no-op, which is what proves closure (asserting it does not)
# The steps above say "the base store" and mean the FLAT, basename-keyed one, which
# is where an agent body's entry lives. A DECLINED roster path's entry is in the
# sibling roster store instead, keyed by the manifest-relative path — the two are
# composed at the one site that knows the difference (update_base_entry_path), and a
# repair that reaches for the flat path finds nothing there for a roster file.

# Resolve a (possibly facade-symlink) path to its real location so the before-image
# capture + copy-apply act on the REAL file rather than a symlink (mirrors the
# daemon's ga_realpath — a facade ~/.claude/agents/X.md follows to its real GA
# body). python3 is already a required tool (update_run).
update_realpath() {
  python3 -I -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1"
}

# Extract a `key=value` token's value from an editable_merge plan line (values
# are space-free, so up-to-next-space is exact). An ABSENT key yields empty: the
# strip below is a no-op on a line without the token, which would otherwise
# return the line's whole first field as if it were the value. Args: $1 = key ·
# $2 = plan line.
update_plan_field() {
  local rest
  if [[ "$2" == *"$1="* ]]; then
    rest="${2#*"$1"=}"
    printf '%s\n' "${rest%% *}"
  fi
}

# Python verify shell-out (SC2259-safe: a plain assigned string constant, NOT a
# `<<'PY'` heredoc inside $()). Reconstructs the MergeCandidate from the SAME
# anchors `plan` used, then runs its git_txn verify callback.
#
# skip_pre_verify=True — the daemon's Haiku improvement-verify gate is OFF on this
# path, and only on this path. The two callers differ in what they feed the merge:
#   daemon (daemon-apply.sh / daemon_cycle.py) — a self-authored improvement PROPOSAL
#     nothing has reviewed, so the C1-C4 gate is the last check before a live body,
#     and it KEEPS verifying.
#   updater (here) — a RELEASE tree human review and CI already passed, whose local
#     half the 3-way merge protects by construction (EDITABLE regions are resolved,
#     never overwritten), so a judge built to score proposals adds no protection and
#     costs a real one: it rejected a user-approved rule change three times on axis
#     C4, and each rejection restored the before-image behind a WARN, silently
#     freezing that body at an older vendor revision.
# Every DETERMINISTIC check still runs on BOTH paths — the sensitive re-scan of the
# on-disk patched file, the conflict-marker tripwire and the candidate-bytes identity
# check. Only the model call is skipped. argv:
#   1 merge_lib  2 target(logical)  3 local(the pre-apply before-image in
#   agents-bak — the single authoritative original-local copy)  4 release
#   5 base(or "")  6 agent  7 state_dir  8 on_disk(the patched target)
_UPDATE_VERIFY_PY='
import sys
merge_lib, target, local_p, release_p, base_p, agent, state_dir, on_disk = sys.argv[1:9]
sys.path.insert(0, merge_lib)
import editable_merge as em
with open(local_p, encoding="utf-8") as fh:
    local_text = fh.read()
with open(release_p, encoding="utf-8") as fh:
    release_text = fh.read()
if base_p:
    with open(base_p, encoding="utf-8") as fh:
        base_text = fh.read()
else:
    base_text = em.load_base_text(target, state_dir=state_dir or None)
cand = em.build_merge_candidate(
    target, local_text, release_text,
    base_text=base_text, agent=agent, skip_pre_verify=True,
    state_dir=state_dir or None,
)
sys.exit(0 if cand.verify(on_disk) == 0 else 1)
'

# git_txn_apply APPLY callback — write the resolved candidate to the target. The
# candidate file path arrives in git_txn's `diff` slot ($2). Contract (mirrors
# apply_diff): 0 = applied · 2 = malformed/unwritable (git_txn rolls back). The
# candidate is already verdict-filtered (non-refused, non-structural, changed), so
# this is a straight content swap; a failed copy is the only malformed case.
#
# shellcheck disable=SC2329
#   Invoked INDIRECTLY as the apply callback NAME injected into git_txn_apply —
#   never called by `()` syntax here, so ShellCheck's reachability pass misses it.
_update_agent_apply() {
  local target="$1" candidate="$2" root_norm rel mode
  cp -- "${candidate}" "${target}" || return 2
  # The candidate is a scratch merge output (mktemp-class 600 & umask), so a
  # plain cp DROPS the manifest mode on a fresh target and inherits whatever an
  # existing target carried (the FB-2 plain-copy hole). Re-apply the mapped mode
  # post-copy; a map-less manifest (pre-modes release) leaves the copy result
  # untouched — the post-landing enforcement pass owns the one skip notice.
  root_norm="${_update_agent_install_root%/}"
  rel="${target#"${root_norm}"/}"
  mode="$(jq -r --arg p "${rel}" '(.modes // {})[$p] // empty' \
    -- "${_update_modes_manifest:-/dev/null}" 2>/dev/null || true)"
  if [[ "${mode}" =~ ^[0-7]{3,4}$ ]]; then
    chmod "${mode}" "${target}" || return 2
  fi
  return 0
}

# git_txn_apply VERIFY callback — 0 ok / non-0 fail. Shells out to the merge
# module's MergeCandidate.verify against the just-written file, reading the
# per-candidate anchors from the verify-context globals (git_txn hands a verify
# callback only the target path). A non-zero rc makes git_txn restore the file
# from the before-image in agents-bak and roll back.
#
# shellcheck disable=SC2329
#   Invoked INDIRECTLY as the verify callback NAME injected into git_txn_apply.
_update_agent_verify() {
  local on_disk="$1"
  python3 -I -c "${_UPDATE_VERIFY_PY}" \
    "${_update_merge_lib_dir}" "${_update_agent_verify_target}" \
    "${_update_agent_verify_local}" "${_update_agent_verify_release}" \
    "" "${_update_agent_verify_agent}" "${_update_state_dir}" "${on_disk}" >&2 || return 1
  return 0
}

# Record a base-content ADVANCE for one MANIFEST-RELATIVE PATH in the per-run
# outcome ledger (finding #9). Append-only; a no-op when no ledger is active (a
# caller that ran no merge). Called from BOTH the parent merge loop (no-write
# advances) and the commit callback — the file append is the shared-state carrier
# across any subshell.
update_agent_outcome_advance() {
  [[ -n "${_update_agent_outcomes_file}" ]] || return 0
  printf '%s\n' "$1" >>"${_update_agent_outcomes_file}"
}

# Whole-line membership test for ONE manifest-relative path against the ledger, mirroring
# `grep -qxF` through the newline anchors the caller wrapped the text in. Takes the
# PRE-LOADED text rather than a path so a per-row call costs no fork and no re-read,
# and answers only "is it listed" — the two readers disagree on what an ABSENT
# ledger means (the capture side advances everything, the emit side records nothing
# as landed), so that default stays with each caller.
# $1 = manifest-relative path · $2 = newline-wrapped ledger text.
update_agent_outcome_landed() {
  [[ "$2" == *$'\n'"$1"$'\n'* ]]
}

# The committing callback for the agent merge. Iterates the collected candidate
# records (TSV: logical, real, candidate, release, agent) and drives each through
# git_txn_apply. Each file is an independent transaction — a verify failure rolls
# back that file alone and is reported LOUDLY; the rest still apply. Returns
# non-zero when any file rolled back or did not apply.
_update_agent_commit_callback() {
  local logical real candidate release agent rc=0
  while IFS=$'\t' read -r logical real candidate release agent; do
    [[ -n "${logical}" ]] || continue
    _update_agent_verify_target="${logical}"
    # The verify anchor for the ORIGINAL local body is the PERSISTENT agents-bak
    # before-image git_txn_apply captures pre-apply (single authoritative copy —
    # the same one --restore-agents reads; no ephemeral duplicate). Path mirrors
    # _git_txn_capture_before_image: <backup_dir>/<real basename>.bak. The file
    # exists by the time the verify callback runs (capture precedes apply; a
    # capture failure aborts before apply and never reaches verify).
    _update_agent_verify_local="${_update_agent_backup_dir}/${real##*/}.bak"
    _update_agent_verify_release="${release}"
    _update_agent_verify_agent="${agent}"
    GIT_TXN_RC=""
    # BARE invocation (git-txn.sh header contract): it returns 0 for every handled
    # outcome and reports the structured result in GIT_TXN_RC. target == real_target
    # (real path) since GA uses no facade symlinks in the install tree; the candidate
    # file rides the diff slot to _update_agent_apply, and the run's agents-bak dir is
    # the before-image sink the git-free transaction captures + restores from.
    git_txn_apply \
      "${_update_agent_install_root}" "${real}" "${real}" "${candidate}" \
      "${_update_agent_backup_dir}" \
      _update_agent_apply _update_agent_verify "${agent}" "${logical}"
    # Record which target this before-image belongs to, from the path the
    # transaction publishes rather than from a path this callback recomposes.
    # Recorded on ANY outcome that captured an image, matching what the restore
    # can act on: the sink holds an image whenever the capture succeeded, whether
    # or not the apply that followed it landed. An empty publication means the
    # capture itself failed, and no image exists to name.
    if [[ -n "${GIT_TXN_BEFORE_IMAGE:-}" ]]; then
      _update_restore_index_rows="${_update_restore_index_rows}${GIT_TXN_BEFORE_IMAGE##*/}"$'\t'"${logical}"$'\n'
    fi
    case "${GIT_TXN_RC}" in
      "${GIT_TXN_OK}")
        update_log "agent merged + applied: ${logical}"
        # Stated per merged body rather than once per run: a reader chasing why a
        # given body changed greps the body's name, and a single run-level line is
        # not in that result. Names the policy so the skip is never inferred from
        # the ABSENCE of a pre-verify line, which is also what a broken gate looks
        # like. Keeps the WARN arms below untouched — a merge that fails still fails.
        # A queued reset body had its local regions dropped by request, so the preserved claim would be false.
        if [[ "${_update_reset_queued}" == *$'\n'"${logical}"$'\n'* ]]; then
          update_log "agent merge: release content applied without the daemon pre-verify (CI-verified vendor tree; local EDITABLE regions reset to the release (request ${_update_reset_id})): ${logical}"
        else
          update_log "agent merge: release content applied without the daemon pre-verify (CI-verified vendor tree; local EDITABLE regions preserved by the 3-way merge): ${logical}"
        fi
        # Applied cleanly → the base-content store may advance for this file
        # (finding #9). Any other GIT_TXN outcome leaves the file at its local
        # version, so it is deliberately NOT recorded (the capture keeps its prior
        # base entry).
        update_agent_outcome_advance "${logical}"
        ;;
      "${GIT_TXN_VERIFY_FAIL}")
        update_log "WARN: agent merge verify failed — ${logical} restored from its before-image (left at local version)"
        rc=1
        ;;
      "${GIT_TXN_BACKUP_CAPTURE_FAIL}")
        update_log "WARN: agent merge aborted before apply (before-image capture failed) — ${logical} untouched"
        rc=1
        ;;
      "${GIT_TXN_APPLY_REGEN}" | "${GIT_TXN_APPLY_FAIL}")
        update_log "WARN: agent merge not applied (GIT_TXN_RC=${GIT_TXN_RC}) — ${logical} left at its local version"
        rc=1
        ;;
      *)
        update_log "WARN: agent merge unexpected outcome (GIT_TXN_RC=${GIT_TXN_RC}) — ${logical} left at its local version"
        rc=1
        ;;
    esac
  done <"${_update_agent_records_file}"
  return "${rc}"
}

# Install a release-only agent body (an ADD). The create sits BESIDE the shared
# transaction and not inside it: git_txn's before-image capture
# copies the real target unconditionally and the transaction returns on a capture
# failure BEFORE the apply callback, so a create — which has no target to copy —
# could never reach its own apply there, and the transaction library is on the
# do-not-edit list. The transaction's shape is therefore restated for this one case:
# an atomic temp-plus-rename write, the agent-body verify callback, and rollback by
# DELETING the created file — the inverse of a create, which a restore-from-
# before-image cannot express. Args: $1 = release file · $2 = target path ·
# $3 = manifest-relative logical path · $4 = agent name.
# Returns 0 applied · 1 the write did not land · 2 verify failed and the file was
# removed · 3 verify failed and the file was NOT removed (delete refused or failed).
update_create_agent_body() {
  local release_file="$1" target="$2" logical="$3" agent="$4" tmp mode
  mkdir -p -- "${target%/*}" || return 1
  tmp="$(mktemp "${target}.create.XXXXXX")" || return 1
  # -p carries the release file's mode across mktemp's 0600, and a mapped manifest
  # mode then overrides it — both before the rename, so the target never exists at a
  # mode the run did not choose.
  if ! cp -p -- "${release_file}" "${tmp}"; then
    if ga_guard_path "${tmp}"; then rm -f -- "${tmp:?}"; fi
    return 1
  fi
  mode="$(jq -r --arg p "${logical}" '(.modes // {})[$p] // empty' \
    -- "${_update_modes_manifest:-/dev/null}" 2>/dev/null || true)" # GA-ABSORB[handled@the regex guard below]: a map-less release yields empty, which the guard treats as "no mapped mode"
  if [[ "${mode}" =~ ^[0-7]{3,4}$ ]] && ! chmod "${mode}" "${tmp}"; then
    if ga_guard_path "${tmp}"; then rm -f -- "${tmp:?}"; fi
    return 1
  fi
  if ! mv -f -- "${tmp}" "${target}"; then
    if ga_guard_path "${tmp}"; then rm -f -- "${tmp:?}"; fi
    return 1
  fi
  # No before-image exists, so the verify's local anchor is the release itself: the
  # candidate it reconstructs is a no-op, which still runs the sensitive re-scan of
  # the created file and reaches no LLM-required region.
  _update_agent_verify_target="${logical}"
  _update_agent_verify_local="${release_file}"
  _update_agent_verify_release="${release_file}"
  _update_agent_verify_agent="${agent}"
  if ! _update_agent_verify "${target}"; then
    update_delete_files "${target}" || return 3
    return 2
  fi
  return 0
}

# Drive the three-anchor agent merge for every changed agents/<name>.md. Args:
# $1 = new-release tree root · $2 = new manifest (its agent rows are the targets, its
# .version names the per-run agents-bak before-image dir) · $3 = live install root.
update_merge_agent_editable_regions() {
  local new_dir="$1" manifest="$2" root="$3"
  : "${manifest:?manifest}"
  local merge_dir records_file resolved_file
  local file base local_file candidate plan_err plan_line plan_rc claimed rel
  local agent_rows=()
  local verdict reason changed n_candidates=0 rc=0 create_rc=0 plan_reset is_reset
  local backup_base run_stamp cycle_date version

  _update_merge_lib_dir="${ATRIUM_UPDATE_MERGE_LIB_DIR:-${_update_merge_lib_dir}}"
  _update_state_dir="$(spine_baseline_dir)"

  merge_dir="$(mktemp -d -t glass-atrium-agent-merge.XXXXXX)"
  records_file="${merge_dir}/records.tsv"
  : >"${records_file}"
  resolved_file="${merge_dir}/resolved.tsv"
  : >"${resolved_file}"

  # Fresh per-run base-content outcome ledger (finding #9). It must OUTLIVE
  # merge_dir (rm'd below, before update_capture_base_content reads the ledger), so
  # anchor it in the run workdir (torn down by the EXIT trap — no leak); a caller
  # with no workdir (direct unit test) gets an mktemp fallback.
  if [[ -n "${_update_workdir}" && -d "${_update_workdir}" ]]; then
    _update_agent_outcomes_file="${_update_workdir}/agent-outcomes.ledger"
  else
    _update_agent_outcomes_file="$(mktemp -t glass-atrium-agent-outcomes.XXXXXX)"
  fi
  : >"${_update_agent_outcomes_file}"

  # Per-run before-image sink for the git-free transaction: a ROOT-SIBLING
  # agents-bak/<cycle_date>_update-<version>_<HHMMSS>_<pid> dir (env override
  # shares the daemon's AUTOAGENT_BACKUP_DIR base var). Root-sibling so git ls-files never lists it and
  # tar merge-extract never clobbers it; the per-run subdir groups this run's
  # <basename>.bak images for retention prune. git_txn_apply captures + restores
  # from here (never commits). The base is derived by the shared
  # update_agents_bak_base helper — the SAME computation the prune/restore paths read,
  # so this write side and that read side can never drift apart.
  #
  # Resolved BEFORE the candidate loop, and its rows reset with it: the roster
  # dispatch captures into the same cycle dir and writes the shared index, and the
  # no-candidate early return below must not leave it either unset or carrying the
  # previous run's rows.
  #
  # The _<HHMMSS>_<pid> suffix makes the dir per-RUN: a same-day re-run of one
  # version (a re-published release) would otherwise rewrite the earlier run's
  # .bak / .base.bak. Named, not mkdir-claimed — the dir stays lazily created, so a
  # run that applies nothing leaves no empty dir to become prune's newest anchor.
  backup_base="$(update_agents_bak_base "${root}")"
  run_stamp="$(date +%Y-%m-%d_%H%M%S)"
  cycle_date="${run_stamp%_*}"
  version="$(jq -r '.version // "unknown"' "${manifest}")"
  _update_agent_backup_dir="${backup_base}/${cycle_date}_update-${version}_${run_stamp#*_}_$$"
  _update_agent_install_root="${root}"
  _update_restore_index_rows=""
  _update_agent_create_failures=""

  # Rows of the list the run hash-verified, never a glob of the release tree.
  # An array rather than a piped loop — the merge below inherits the loop's stdin.
  claimed="$(spine_find_merge_claimed_files "${new_dir}" "${manifest}")"
  while IFS= read -r rel; do
    if [[ "${rel}" == agents/* ]]; then agent_rows+=("${rel}"); fi
  done <<<"${claimed}"

  # Collect a candidate per changed, mergeable agent file.
  for rel in ${agent_rows[@]+"${agent_rows[@]}"}; do
    file="${new_dir}/${rel}"
    base="${rel#agents/}"
    local_file="${root}/agents/${base}"
    if [[ ! -f "${local_file}" ]]; then
      # A body the PRIOR vendor release shipped and disk no longer holds was deleted
      # here, not newly shipped — re-creating it would resurrect it on every update
      # and silently reverse the ceremony that removed it. The gate reports the same
      # split; this is where the create it describes is actually withheld.
      if [[ "${_update_prior_vendor_roster}" == *$'\n'"${base%.md}"$'\n'* ]]; then
        update_log "agent create: agents/${base} was deleted from this install and is still shipped by the release — NOT re-created (re-add through python -m agent_lifecycle add)"
        continue
      fi
      # The create runs HERE, in the agent stage, which is what orders it before the
      # roster dispatch that later applies this name's registry key and roster rows.
      create_rc=0
      update_create_agent_body "${file}" "${local_file}" "agents/${base}" "${base%.md}" || create_rc=$?
      case "${create_rc}" in
        0)
          update_log "agent create: installed release-only agents/${base}"
          update_agent_outcome_advance "agents/${base}"
          ;;
        2)
          update_log "WARN: agent create verify FAILED for agents/${base} — the created body was DELETED (rollback)"
          _update_agent_create_failures="${_update_agent_create_failures}${base%.md}"$'\n'
          ;;
        3)
          update_log "WARN: agent create verify FAILED for agents/${base} — the created body was NOT removed (rollback delete refused or failed, see the line above); remove ${local_file} by hand"
          _update_agent_create_failures="${_update_agent_create_failures}${base%.md}"$'\n'
          ;;
        *)
          update_log "WARN: agent create failed for agents/${base} — the release body did not land"
          _update_agent_create_failures="${_update_agent_create_failures}${base%.md}"$'\n'
          ;;
      esac
      continue
    fi
    # A body refused at reset validation is skipped outright: pending.json still marks
    # it, so any plan would reset content the operator did not review.
    if [[ "${_update_reset_refused}" == *$'\n'"agents/${base}"$'\n'* ]]; then
      update_log "WARN: editable reset: agents/${base} was refused at validation — NOT merged this run (local body kept, base entry kept)"
      continue
    fi
    # Byte-identical → nothing to merge (equivalent to plan changed=False). Local
    # already equals the release, so the base-content store may advance (finding #9).
    if cmp -s -- "${local_file}" "${file}"; then
      update_agent_outcome_advance "agents/${base}"
      if [[ "${_update_reset_marked}" == *$'\n'"agents/${base}"$'\n'* ]]; then
        update_reset_record_outcome "agents/${base}" already-at-release
      fi
      continue
    fi

    candidate="${merge_dir}/${base}.candidate"
    plan_err="${merge_dir}/${base}.planerr"
    plan_rc=0
    # The per-run arbiter call ceiling is counted in a file rather than in one plan
    # process: the loop spawns a process per body, so a per-process tally bounds one
    # body and leaves the run's total at the body count times the ceiling. The file
    # lives in this run's merge dir, so it is created and torn down with the run.
    plan_line="$(GA_ARBITER_RUN_COUNTER="${merge_dir}/arbiter-calls" \
      update_run_with_claude_auth python3 "${_update_merge_lib_dir}/editable_merge.py" plan \
      --target "agents/${base}" --local "${local_file}" --release "${file}" \
      --out "${candidate}" --agent "${base%.md}" \
      --diff-out "${merge_dir}/${base}.resolved.diff" \
      --state-dir "${_update_state_dir}" 2>"${plan_err}")" || plan_rc=$?

    if [[ "${plan_rc}" -eq 3 ]]; then
      update_log "agent merge: REFUSED sensitive agent file — review manually: agents/${base}"
      continue
    fi
    if [[ "${plan_rc}" -ne 0 ]]; then
      update_log "WARN: agent merge plan failed (rc ${plan_rc}) for agents/${base} — skipping: $(cat "${plan_err}" 2>/dev/null || true)"
      continue
    fi

    verdict="$(update_plan_field verdict "${plan_line}")"
    changed="$(update_plan_field changed "${plan_line}")"
    plan_reset="$(update_plan_field reset "${plan_line}")"
    # Only a body run validation marked, resolved under that same request, is a reset.
    is_reset=0
    if [[ -n "${_update_reset_id}" && "${plan_reset}" == "${_update_reset_id}" &&
      "${_update_reset_marked}" == *$'\n'"agents/${base}"$'\n'* ]]; then
      is_reset=1
    fi
    if [[ "${verdict}" == 'structural-change' ]]; then
      update_log "agent merge: STRUCTURAL change (EDITABLE region-count mismatch) in agents/${base} — route to the agent_lifecycle ceremony, NOT auto-applied"
      continue
    fi
    # Marker-bearing verdicts are REPORTS, not files: their candidate carries literal
    # conflict markers, which in a live agent body is corruption. Skip them instead of
    # offering an un-landable candidate (the merge lib refuses the
    # write regardless), and name the repair pair that actually resolves one — see the
    # CONFLICT REPAIR block in this function's header for why the ceremony cannot.
    # The decline is also PERSISTED: this stderr line scrolls past a deploy nobody is
    # watching, which leaves an operator no later way to learn a body was declined.
    # The declines share the SAME ledger for DIFFERENT reasons, so the reason clause
    # varies per verdict while the repair instruction is shared: the two-way case has
    # no base anchor and therefore no side any policy could prefer.
    # merge-conflict is NOT an arm here. The resolver arbitrates every contested gap
    # and no updater-visible setting selects report-only, so the marker-bearing report
    # cannot arrive by this route; naming it would advertise a reachable state. A
    # merge-conflict verdict that did arrive falls to the fail-closed arm below, which
    # declines it and records the verdict verbatim.
    #
    # The final arm is FAIL-CLOSED, and the empty reason is an ALLOWLIST outcome
    # rather than a default: a verdict this routing does not name is one it cannot
    # know the write-safety of, and the arms below it queue a candidate and apply it.
    case "${verdict}" in
      gated-2way-present-both) reason='no base anchor and the arbiter answered nothing, so neither side can be preferred' ;;
      merge-pending-arbitration) reason='a contested gap emitted neither side, so nothing was resolved to land' ;;
      keep-local | take-release | merge-clean | merge-arbiter-resolved | no-op)
        reason='' # per-file reset — a leaked reason would decline a mergeable body
        ;;
      reset-to-release)
        if [[ "${is_reset}" -ne 1 ]]; then
          update_log "agent merge: DECLINED reset-to-release for agents/${base} — no validated reset request marks it (reset=${plan_reset:-absent}); no candidate queued; local body kept"
          update_record_conflict_decline "${root}" "agents/${base}" "${verdict}"
          continue
        fi
        reason=''
        ;;
      *)
        update_log "agent merge: DECLINED unrecognised resolver verdict (${verdict}) for agents/${base} — no candidate queued; local body kept"
        update_record_conflict_decline "${root}" "agents/${base}" "${verdict}"
        continue
        ;;
    esac
    if [[ -n "${reason}" ]]; then
      update_log "agent merge: CONFLICT (${verdict}) in agents/${base} — ${reason}; local body kept. Repair by hand: capture a pre-change image of the live body and its base entry, edit the live body to resolve the region, then sync the base store to this release"
      update_record_conflict_decline "${root}" "agents/${base}" "${verdict}"
      continue
    fi
    if [[ "${changed}" != 'True' ]]; then
      update_log "agent merge: agents/${base} resolves with no net change (regions kept local) — no write"
      # No net change → the resolved body is stable, so the base may advance (finding #9).
      update_agent_outcome_advance "agents/${base}"
      if [[ "${is_reset}" -eq 1 ]]; then
        update_log "editable reset: agents/${base} already at release — nothing to drop (request ${_update_reset_id})"
        update_reset_record_outcome "agents/${base}" already-at-release
      fi
      continue
    fi

    # A mergeable candidate. Queue the record. NO ephemeral local backup here:
    # the ORIGINAL local body the verify anchors on is the persistent agents-bak
    # before-image git_txn_apply captures pre-apply — the SINGLE authoritative
    # copy (P2-T2), derived per-file by the commit callback.
    if [[ "${is_reset}" -eq 1 ]] && ! update_reset_capture_images "${root}" "agents/${base}" "${local_file}"; then
      update_log "WARN: editable reset: agents/${base} RETAINED — its restore images could not be written, and a reset with no rollback image must not land"
      update_reset_record_outcome "agents/${base}" retained before-image-failed
      continue
    fi
    if ! update_check_deletion_shape "${root}" "agents/${base}" "${verdict}" "${local_file}" "${candidate}" "${plan_reset}"; then
      update_log "WARN: editable reset: agents/${base} RETAINED — its sanctioned ledger row could not be written, and an unrecorded drop must not land"
      continue
    fi
    if [[ "${is_reset}" -eq 1 ]]; then
      # The sidecar is the dropped-lines diff record the outcome JSON quotes, and
      # merge_dir is torn down before the consume step reads it.
      if [[ -f "${candidate}.reset.json" ]] \
        && ! cp -- "${candidate}.reset.json" "${_update_reset_run_dir}/${base}.reset.json"; then
        update_log "WARN: editable reset: agents/${base} RETAINED — its dropped-line record could not be kept (${_update_reset_run_dir})"
        continue
      fi
      _update_reset_queued="${_update_reset_queued}agents/${base}"$'\n'
    fi
    update_warn_dropped_frontmatter "agents/${base}" "${plan_line}"

    # Queue the self-improvement-history row for a body whose contested gaps the
    # arbiter answered. The live-to-candidate diff comes from `plan
    # --diff-out`: the merge lib already computed it (it is the text the sensitive
    # scan ran against), so re-deriving it here with a second
    # diff implementation would record a diff the merge never saw. Capturing it at
    # plan time also predates the transaction below, which overwrites the live
    # body — once it is overwritten the dropped daemon lines exist nowhere else. The
    # row itself is emitted only once the outcome is known, so it can
    # record what actually landed rather than what was offered.
    #
    # Field 2 (target_file) stays REPO-RELATIVE on purpose. The daemon writes the
    # ABSOLUTE mirror path and its back-off reader selects on target_file equality,
    # so the two namespaces being disjoint is what keeps an updater row out of that
    # read. "Normalizing" this to an absolute path would silently feed the daemon's
    # back-off state.
    if [[ "${verdict}" == 'merge-arbiter-resolved' ]]; then
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
        "${base}" "agents/${base}" "${file}" \
        "$(update_plan_field resolved_hunks "${plan_line}")" \
        "$(update_plan_field resolved_dropped_lines "${plan_line}")" \
        "$(update_plan_field resolved_added_lines "${plan_line}")" \
        "$(update_plan_field resolved_regions "${plan_line}")" \
        "${merge_dir}/${base}.resolved.diff" \
        "${candidate}.dropped" \
        "$(update_plan_field needs_llm "${plan_line}")" >>"${resolved_file}"
    fi

    printf '%s\t%s\t%s\t%s\t%s\n' \
      "agents/${base}" "$(update_realpath "${local_file}")" "${candidate}" \
      "${file}" "${base%.md}" >>"${records_file}"
    n_candidates=$((n_candidates + 1))
  done

  if [[ "${n_candidates}" -eq 0 ]]; then
    update_log "agent EDITABLE-region merge: no agent files to merge"
    if ga_guard_path "${merge_dir}"; then rm -rf -- "${merge_dir:?}"; fi
    return 0
  fi

  # The transaction is git-FREE: git_txn_apply captures a before-image copy and
  # atomically restores from it (no repo lookup, no worktree), so the merge proceeds
  # on ANY install whether or not it is a git repo.

  # The per-file git_txn transactions. The agent merge is best-effort and NON-fatal
  # to the (already-applied) non-agent sync: a failure leaves the affected agent
  # files at their local version.
  _update_agent_records_file="${records_file}"
  _update_agent_commit_callback || rc=$?
  update_reset_resolve_queued
  case "${rc}" in
    0) update_log "agent EDITABLE-region merge applied (${n_candidates} file(s))" ;;
    *) update_log "WARN: agent EDITABLE-region merge had rolled-back or unapplied file(s) — see the per-file outcome above" ;;
  esac
  # Before merge_dir (and the captured diffs inside it) is torn down.
  update_emit_resolved_records "${root}" "${resolved_file}" "${_update_agent_outcomes_file}"
  if ga_guard_path "${merge_dir}"; then rm -rf -- "${merge_dir:?}"; fi
  return 0
}

# ---------------------------------------------------------------------------
# Roster dispatch — the merge claim's second iteration site
# ---------------------------------------------------------------------------
#
# The agent merge keeps only the agents/ rows of the merge-claimed list, and no
# declared roster row lives there, so the claim reaches them and that loop does not.
# This stage is their iteration source, walking the SAME declaration the claim
# predicate reads: a path added there is claimed and dispatched by one edit rather
# than by two agreeing.

# Per-shape validity of a landed roster artifact — asked of the module that owns
# the shape rather than restated as a second set of patterns here, so the check and
# the merge cannot disagree about what the shape is. argv: 1 module dir · 2
# manifest-relative path (selects the shape) · 3 the file on disk.
_UPDATE_ROSTER_SHAPE_PY='
import sys
sys.path.insert(0, sys.argv[1])
import roster_merge as rm
try:
    rm.get_slot_members(open(sys.argv[3], encoding="utf-8").read(), rm.get_shape(sys.argv[2]))
except rm.RosterMergeError as exc:
    print("roster shape invalid: %s: %s" % (sys.argv[2], exc), file=sys.stderr)
    raise SystemExit(1)
'

# git_txn_apply VERIFY callback for a roster path — 0 ok / non-0 fail. Carries the
# AUTHOR-NEUTRAL subset of the body checks plus the per-shape validity check. Stated
# here rather than shared with the agent-body predicate: that one requires a heading
# line unconditionally, and the registry and the two shell rosters carry none, so
# sharing it would ROLL BACK every merged roster instead of refusing it — a silent
# outcome where this one is a named row.
#
# shellcheck disable=SC2329
#   Invoked INDIRECTLY as the verify callback NAME injected into git_txn_apply.
_update_roster_verify() {
  local on_disk="$1" before="${GIT_TXN_BEFORE_IMAGE:-}" before_fm after_fm dup
  [[ -s "${on_disk}" ]] || return 1
  if [[ -z "${before}" || ! -r "${before}" ]]; then
    update_log "WARN: roster verify has no readable before-image for ${_update_roster_verify_target} — failing verify"
    return 1
  fi
  # Frontmatter: present-before implies present-after, vacuous on a shape that
  # carries none. Separated substitution so head's exit is not masked (SC2312).
  before_fm="$(head -n 1 "${before}")"
  after_fm="$(head -n 1 "${on_disk}")"
  if [[ "${before_fm}" == '---' && "${after_fm}" != '---' ]]; then
    return 1
  fi
  # A shell roster declaring one array twice is valid shell whose LAST declaration
  # wins, so the shape reader — which keys on the array name — cannot see the
  # duplicate. Only a count catches it.
  if [[ "${_update_roster_verify_target}" == *.sh ]]; then
    dup="$(grep -oE '^readonly[[:space:]]+[A-Za-z_][A-Za-z0-9_]*=' "${on_disk}" | LC_ALL=C sort | uniq -d || true)"
    if [[ -n "${dup}" ]]; then
      update_log "WARN: roster verify found a repeated declaration in ${_update_roster_verify_target}: ${dup}"
      return 1
    fi
  fi
  python3 -I -c "${_UPDATE_ROSTER_SHAPE_PY}" \
    "${_update_merge_lib_dir}" "${_update_roster_verify_target}" "${on_disk}" >&2 || return 1
  return 0
}

# Withhold every agent whose body create did not land from the roster candidates
# the stage below generated, BEFORE any of them is applied. Un-gated by any
# override, and keyed on the agent stage's create-outcome handle rather than on a
# byte-swap path list: a failed create's name leaves the registry key map and the
# three other shapes in the same pass, while the paths themselves still apply.
# Rewrites the records file in place; each reduced candidate is a SIBLING file, so
# the generated one stays readable beside the artifact applied from it.
# Arg: $1 = records file (rel TAB mode TAB candidate).
update_withhold_failed_creates() {
  local records="$1" name rel mode candidate reduced tmp out stripped
  local names=()
  [[ -n "${_update_agent_create_failures}" ]] || return 0
  while IFS= read -r name; do
    [[ -n "${name}" ]] && names+=(--name "${name}")
  done <<<"${_update_agent_create_failures}"
  [[ "${#names[@]}" -gt 0 ]] || return 0

  tmp="${records}.reduced"
  : >"${tmp}"
  while IFS=$'\t' read -r rel mode candidate; do
    [[ -n "${rel}" ]] || continue
    reduced="${candidate%.candidate}.withheld"
    if out="$(python3 "${_update_merge_lib_dir}/roster_merge.py" withhold \
      --target "${rel}" --candidate "${candidate}" --out "${reduced}" "${names[@]}")"; then
      printf '%s\t%s\t%s\n' "${rel}" "${mode}" "${reduced}" >>"${tmp}"
      stripped="${out#withheld=}"
      stripped="${stripped%% *}"
      [[ -n "${stripped}" ]] \
        && update_log "roster withhold: dropped ${stripped} from ${rel} — that agent body's create did not land"
    else
      update_log "WARN: roster withhold could not reduce ${rel} — the path is NOT applied, so no unwithheld candidate can land"
    fi
  done <"${records}"
  mv -f -- "${tmp}" "${records}"
}

# Copy a roster path's base entry beside the before-image its transaction takes. Taken
# before the apply, so a restore finds the entry the run started from however far the run
# got: landed, rolled back or stopped. rc 1 → no usable copy. $1 = roster path.
update_capture_roster_base_image() {
  local rel="$1" entry
  entry="$(update_base_entry_path "${rel}" "$(update_base_store_dir)")"
  mkdir -p -- "${_update_agent_backup_dir}" \
    && update_copy_image "${entry}" "${_update_agent_backup_dir}/${rel##*/}.base.bak"
}

# Drive the base-aware roster merge for every declared roster path, in two stages
# with the withhold backstop between them: stage one resolves a candidate per path,
# stage two applies each candidate that survived the backstop. Each applied path is
# an independent transaction with its own before-image: a verify failure rolls that
# path back alone and is reported LOUDLY, and the rest still apply. Non-fatal
# throughout — a roster path that cannot resolve stays at its local content, which
# is the state the run started in.
# Args: $1 = new-release tree root · $2 = new manifest · $3 = live install root.
update_dispatch_roster_merge() {
  local new_dir="$1" manifest="$2" root="$3"
  local rel release_file local_file candidate merge_dir records plan_line plan_rc mode
  : "${manifest:?manifest}"
  _update_merge_lib_dir="${ATRIUM_UPDATE_MERGE_LIB_DIR:-${_update_merge_lib_dir}}"
  _update_state_dir="$(spine_baseline_dir)"
  _update_agent_install_root="${root}"
  # A caller-pinned candidate dir SURVIVES the run, which is what lets a drive read
  # a generated candidate against the artifact applied from it. Unset — every path
  # but a drive — the candidates live in a temp dir this function removes.
  merge_dir="${ATRIUM_UPDATE_ROSTER_CANDIDATE_DIR:-}"
  if [[ -n "${merge_dir}" ]]; then
    mkdir -p -- "${merge_dir}"
  else
    merge_dir="$(mktemp -d -t glass-atrium-roster-merge.XXXXXX)"
  fi
  records="${merge_dir}/records.tsv"
  : >"${records}"

  # Stage one — candidate generation.
  while IFS= read -r rel; do
    release_file="${new_dir}/${rel}"
    [[ -f "${release_file}" ]] || continue
    local_file="${root}/${rel}"
    candidate="${merge_dir}/${rel//\//_}.candidate"

    # Absent locally: the byte-swap no longer reaches a claimed row, so a plain copy
    # is what delivers it. No transaction — there is no local content to protect and
    # so nothing a rollback could restore it to. Routed through the candidate set all
    # the same, so the backstop below has one input rather than two.
    if [[ ! -f "${local_file}" ]]; then
      if cp -p -- "${release_file}" "${candidate}"; then
        printf '%s\t%s\t%s\n' "${rel}" install "${candidate}" >>"${records}"
      else
        update_log "WARN: roster install failed for ${rel} — the release copy did not land"
      fi
      continue
    fi
    # Byte-identical → nothing to merge, and the base may advance.
    if cmp -s -- "${local_file}" "${release_file}"; then
      update_agent_outcome_advance "${rel}"
      continue
    fi

    plan_rc=0
    plan_line="$(python3 "${_update_merge_lib_dir}/roster_merge.py" plan \
      --target "${rel}" --local "${local_file}" --release "${release_file}" \
      --out "${candidate}" --agents-dir "${root}/agents" \
      --state-dir "${_update_state_dir}")" || plan_rc=$?
    if [[ "${plan_rc}" -ne 0 ]]; then
      update_log "roster merge: DECLINED ${rel} (rc ${plan_rc}) — left at its local version; the release content for this row is NOT installed until the refusal above is resolved"
      continue
    fi
    # entry written by the plan itself → no copy, a restore removes it
    mode=merge
    [[ "$(update_plan_field bootstrap "${plan_line}")" != 1 ]] || mode=first-merge
    printf '%s\t%s\t%s\n' "${rel}" "${mode}" "${candidate}" >>"${records}"
  done < <(spine_get_roster_paths)

  # Between the two stages: every candidate is resolved and none is applied yet, so
  # one pass here reaches the name in all four shapes and none of them has landed.
  update_withhold_failed_creates "${records}"

  # Stage two — apply.
  while IFS=$'\t' read -r rel mode candidate; do
    [[ -n "${rel}" ]] || continue
    local_file="${root}/${rel}"
    if [[ "${mode}" == 'install' ]]; then
      if mkdir -p -- "${local_file%/*}" && cp -p -- "${candidate}" "${local_file}"; then
        update_log "roster merge: installed ${rel} (absent locally — no local content to preserve)"
        update_agent_outcome_advance "${rel}"
      else
        update_log "WARN: roster install failed for ${rel} — the release copy did not land"
      fi
      continue
    fi

    if [[ "${mode}" == 'merge' ]] && ! update_capture_roster_base_image "${rel}"; then
      update_log "WARN: roster merge aborted before apply (its recorded base could not be copied to ${_update_agent_backup_dir}) — ${rel} left at its local version"
      continue
    fi
    _update_roster_verify_target="${rel}"
    GIT_TXN_RC=""
    # BARE invocation (git-txn.sh header contract): it returns 0 for every handled
    # outcome and reports the structured result in GIT_TXN_RC.
    git_txn_apply \
      "${root}" "${local_file}" "${local_file}" "${candidate}" \
      "${_update_agent_backup_dir}" \
      _update_agent_apply _update_roster_verify "${rel}" "${rel}"
    if [[ -n "${GIT_TXN_BEFORE_IMAGE:-}" ]]; then
      _update_restore_index_rows="${_update_restore_index_rows}${GIT_TXN_BEFORE_IMAGE##*/}"$'\t'"${rel}"$'\n'
    fi
    case "${GIT_TXN_RC}" in
      "${GIT_TXN_OK}")
        update_log "roster merged + applied: ${rel}"
        update_agent_outcome_advance "${rel}"
        ;;
      "${GIT_TXN_VERIFY_FAIL}")
        update_log "WARN: roster merge verify failed — ${rel} restored from its before-image (left at local version)"
        ;;
      "${GIT_TXN_BACKUP_CAPTURE_FAIL}")
        update_log "WARN: roster merge aborted before apply (before-image capture failed) — ${rel} untouched"
        ;;
      *)
        update_log "WARN: roster merge not applied (GIT_TXN_RC=${GIT_TXN_RC}) — ${rel} left at its local version"
        ;;
    esac
  done <"${records}"

  # A caller-supplied candidate dir is the caller's to keep; only the mktemp dir is removed.
  if [[ -z "${ATRIUM_UPDATE_ROSTER_CANDIDATE_DIR:-}" ]]; then
    if ga_guard_path "${merge_dir}"; then rm -rf -- "${merge_dir:?}"; fi
  fi
  # The cycle's ONE index write, holding both iteration sites' rows.
  update_write_restore_index "${_update_agent_backup_dir}" "${_update_restore_index_rows}"
}

# ---------------------------------------------------------------------------
# Post-apply baseline capture — T24 wiring SEAM (exposed call point)
# ---------------------------------------------------------------------------

# Capture the just-applied manifest as the base@install anchor (spine_set_baseline,
# T14). T24 (E5) owns the broader install/post-apply wiring; T09 exposes and calls
# the point so a successful sync anchors the next update's 3-anchor merge base.
# Arg: $1 = applied manifest.json.
update_capture_baseline() {
  local manifest="$1" stored
  if stored="$(spine_set_baseline "${manifest}")"; then
    update_log "baseline anchor captured: ${stored}"
  else
    update_log "WARN: baseline capture failed for ${manifest} (next update falls back to a wider merge base)"
  fi
}

# ---------------------------------------------------------------------------
# Post-apply base-content capture — T24 (the 3-way merge base TEXT store)
# ---------------------------------------------------------------------------
#
# The hash-only baseline manifest (above) proves "this file changed since base"
# but cannot reconstruct the base region TEXT a real 3-way merge needs. The
# base-content store is the SEPARATE provenance the next update's E4 resolver
# reads via editable_merge.load_base_text(target_file) — BASENAME-keyed at
# <state_dir>/base-agents/<basename> (the layout editable_merge.base_store_dir
# defines). After a successful apply we persist the just-installed (= the NEW
# base@install) agent bodies there, so the NEXT update does a true diff3 instead
# of degrading to the gated 2-way present-both fallback.

# Echo the base-content store dir, mirroring editable_merge.base_store_dir:
# <state_dir>/base-agents, where <state_dir> resolves with the SAME precedence as
# the hash baseline (spine_baseline_dir: ATRIUM_UPDATE_STATE_DIR → ~/.claude/data/update).
update_base_store_dir() {
  printf '%s\n' "$(spine_baseline_dir)/base-agents"
}

# Echo the ROSTER base-content store dir — a SIBLING of the flat agent store under
# the same state dir, mirroring each roster path as nested subdirectories. Sibling
# rather than shared because one declared roster path is a top-level manifest row
# whose path key IS its own basename: written into the flat directory its namespace
# would be told apart by a file extension rather than by structure.
update_roster_base_store_dir() {
  printf '%s\n' "$(spine_baseline_dir)/base-roster"
}

# Echo the store path holding the base entry for one capture key — the SINGLE place
# a roster key's store path is composed. The two namespaces cannot collide: an agent
# key is a bare basename ending `.md`, and no declared roster path has that shape, so
# a lookup in one namespace can never resolve an entry of the other. Args: $1 =
# capture key (an agent `<name>.md`, its manifest-relative form, or a declared roster
# path) · $2 = flat store dir.
#
# The flat namespace is keyed by BASENAME, so its key composes from the key's last
# path segment: a caller holding `agents/<name>.md` resolves the same entry as one
# holding `<name>.md`. That is what lets the restore hand this function one recorded
# path per before-image instead of discriminating the namespace at its own site.
update_base_entry_path() {
  local key="$1" flat_store="$2" rel
  while IFS= read -r rel; do
    [[ "${key}" == "${rel}" ]] || continue
    printf '%s\n' "$(update_roster_base_store_dir)/${rel}"
    return 0
  done < <(spine_get_roster_paths)
  printf '%s\n' "${flat_store}/${key##*/}"
}

# Persist the new-release top-level agents/<name>.md bodies into the base-content
# store (basename-keyed, full body — what load_base_text reads + _region_contents
# splits). Non-recursive (references/ excluded, same as the roster dir scan). A
# best-effort copy: a single failed body is warned and skipped, never aborting the
# already-completed apply. Arg: $1 = new-release tree root.
#
# OUTCOME-KEYED (finding #9): the base store advances ONLY for a file whose merge
# actually LANDED — recorded in the per-run ledger update_merge_agent_editable_regions
# built (applied GIT_TXN_OK, byte-identical, or no net change). A declined /
# rolled-back / refused / structural / plan-failed merge is ABSENT from the ledger, so
# its prior base entry is KEPT untouched — blindly advancing it to the un-accepted
# release body would make the NEXT 3-way merge treat that vendor change as already in
# the base and silently swallow it forever. With no ledger (a direct caller that ran
# no merge) the prior blanket advance is preserved so a legacy caller is unchanged.
update_capture_base_content() {
  local new_dir="$1" store file base count=0 kept=0 kept_names=""
  local ledger="${_update_agent_outcomes_file}"
  store="$(update_base_store_dir)"
  mkdir -p -- "${store}"
  # Load the per-run merge ledger ONCE (bash `$(<file)` — zero forks) into a
  # newline-wrapped string, then test membership per file through the shared
  # fork-free matcher. `declare -A` is NOT usable — stock macOS bash 3.2 has no
  # associative arrays. ledger_active gates the lookup HERE rather than inside the
  # matcher: with no active ledger (a direct/legacy caller that ran no merge) the
  # prior blanket advance is preserved, the OPPOSITE of the emit side's default.
  local ledger_active=0 ledger_lines=""
  if [[ -n "${ledger}" && -f "${ledger}" ]]; then
    ledger_active=1
    ledger_lines=$'\n'"$(<"${ledger}")"$'\n'
  fi
  for file in "${new_dir}"/agents/*.md; do
    [[ -e "${file}" ]] || continue
    base="${file##*/}"
    # An active ledger that does NOT list this path → the file's merge did not
    # land → keep its prior base entry (do not advance).
    if [[ "${ledger_active}" -eq 1 ]] && ! update_agent_outcome_landed "agents/${base}" "${ledger_lines}"; then
      kept=$((kept + 1))
      # Name the kept basenames in the summary: a merge-claimed-path exclusion (the charter
      # file) is kept EVERY run, so an unlabeled "N kept" reads as an unexplained anomaly.
      kept_names="${kept_names:+${kept_names}, }${base}"
      continue
    fi
    # finding #9 part 4: before overwriting a PRIOR base entry, snapshot it beside
    # this run's live before-image (<name>.md.base.bak next to <name>.md.bak) so
    # --restore-agents can reverse the base store, not just the live body. Gated on
    # the live before-image existing: ONLY a git_txn-APPLIED file is restorable, so
    # only it needs a base snapshot — a byte-identical / no-net-change advance has no
    # <name>.md.bak and is never restored. The gate also guarantees the cycle dir
    # exists (it holds that .bak). A prior base entry MUST exist to snapshot; its
    # absence is the "first base for this agent" case restore reverses by DELETING
    # the entry. Best-effort + LOUD: a failed snapshot degrades that file's restore
    # to the safe base-DELETE fallback (gated 2-way), never aborts the capture.
    if [[ -n "${_update_agent_backup_dir}" &&
      -f "${_update_agent_backup_dir}/${base}.bak" &&
      -f "${store}/${base}" ]]; then
      spine_atomic_swap "${store}/${base}" "${_update_agent_backup_dir}/${base}.base.bak" \
        || update_log "WARN: prior base snapshot failed for ${base} — --restore-agents will DELETE its base entry (safe gated 2-way fallback)"
    fi
    if cp -p -- "${file}" "${store}/${base}"; then
      count=$((count + 1))
    else
      update_log "WARN: base-content capture failed for ${base} (next update falls back to gated 2-way for it)"
    fi
  done
  update_log "base-content store updated: ${count} advanced, ${kept} kept at prior base${kept_names:+ (${kept_names})} → ${store}"
  # Roster base anchor: each declared roster path captured under its manifest-relative
  # path key in the sibling sink, whose leading directories the key requires.
  #
  # Gated on the SAME ledger and the SAME key form as the agent loop above: the
  # manifest-relative path IS the ledger line, so this arm composes no key of its
  # own and a roster line means here exactly what it means to the emit side.
  # A path an active ledger does not name did not land, so its prior base entry is
  # kept — and until the merge claim widens no producer can name a roster path,
  # every one of them writing from the agent-directory loop above. An anchor is
  # therefore written for a roster merge that landed and for nothing else, which is
  # the same rule the agent loop follows rather than a second one.
  local roster_store rel roster_src roster_target roster_count=0 roster_kept=0
  roster_store="$(update_roster_base_store_dir)"
  while IFS= read -r rel; do
    roster_src="${new_dir}/${rel}"
    [[ -f "${roster_src}" ]] || continue
    if [[ "${ledger_active}" -eq 1 ]] && ! update_agent_outcome_landed "${rel}" "${ledger_lines}"; then
      roster_kept=$((roster_kept + 1))
      continue
    fi
    roster_target="$(update_base_entry_path "${rel}" "${store}")"
    if mkdir -p -- "${roster_target%/*}" && update_copy_image "${roster_src}" "${roster_target}"; then
      roster_count=$((roster_count + 1))
    else
      update_log "WARN: roster base-content capture failed for ${rel} (the next update merges it from the entry it had, or from the installed file)"
    fi
  done < <(spine_get_roster_paths)
  update_log "roster base-content store updated: ${roster_count} advanced, ${roster_kept} kept at prior base → ${roster_store}"
  # One-shot ledger: reset so a later capture in the same process never reads a
  # stale set (the workdir teardown removes the file itself).
  _update_agent_outcomes_file=""
}

# ---------------------------------------------------------------------------
# Facade mirror-farm refresh — incident #58325 systemic fix
# ---------------------------------------------------------------------------
#
# After a successful apply, every NEWLY-shipped manifest file must gain its
# ~/.claude facade mirror — pre-wiring, nothing re-ran the symlink farm after
# install time, so each new release file shipped WITHOUT its mirror (incident
# #58325: scripts/lib/apply-lock.sh). Runs in EVERY entry mode (interactive
# TTY, headless launchd, web button) — deliberately NOT gated behind the
# headless-only post-step. Two steps, order load-bearing:
#   1. PERSIST the downloaded manifest to ${root}/manifest.json (install-parity
#      — install.sh::install_tree does the same; manifest.json is a release
#      asset, not a .files member, so the spine sync never writes it). The farm,
#      prune, and every later `agents-only` read ${GA_ROOT}/manifest.json —
#      skipping this would silently miss exactly the newly-added files
#      (stale-root-manifest trap) and would key prune on the OLD file set.
#   2. REFRESH the farm via the canonical entrypoint (shared lib ->
#      `glass-atrium agents-only`, a subprocess — never source ga-core.sh
#      in-process: readonly GA_ROOT/TARGET_HOME + bare log()/die() collide).
#      The scope passed is the applied manifest itself, unfiltered — no filter
#      narrows it to the rows that happen to be present. A row with no source
#      under ${root} is fatal at swap_symlink and ends this step at the named
#      exit 11, with ONE exception update_enforce_manifest_modes shares: a merge-claimed
#      agents/<name>.md is reported and skipped, because the EDITABLE-region
#      merge defers a release-only ADD to the agent_lifecycle ceremony and so
#      leaves that row nothing to link. Two adjacent steps of one run cannot
#      hold opposite verdicts on the same row, and refusing here would strand
#      the install: the files are already swapped in, so the hook-binding
#      reconcile and the success finalisation below would never run, and every
#      retry would stop at the same row.

# Persist ${1} (the release manifest) as the root install manifest ${2}/manifest.json,
# atomically (temp + rename so a concurrent reader never sees a half-written file).
# The persisted copy is the release manifest verbatim — no row is dropped from it, so
# doctor §4 (manifest source-present) reads an absent source as the gap it is. WARN-not-fatal:
# a persist failure leaves the root scope stale until the next update (never aborts an
# applied update).
update_persist_root_manifest() {
  local src="$1" root="$2" dst tmp
  dst="${root}/manifest.json"
  tmp="${dst}.ga-update.$$"
  if cp -p -- "${src}" "${tmp}" && mv -f -- "${tmp}" "${dst}"; then
    update_log "root manifest persisted (install-parity): ${dst}"
  else
    update_delete_files "${tmp}" || true # GA-ABSORB[handled@the WARN below]: the removal failure is reported with the persist failure
    update_log "WARN: could not persist the release manifest to ${dst} — root scope stays stale until the next update"
  fi
  return 0
}

# Persist + refresh, then surface orphan mirrors as a --dry-run ADVISORY only
# (prune stays explicit-opt-in by ga-core.sh design). Farm failure -> named
# exit 11 with "files applied, mirror refresh failed" semantics (the exit-9
# post-step precedent); NEVER rolls back the applied files. Arg: $1 = the
# downloaded/applied manifest.json.
update_refresh_mirror_farm() {
  local manifest="$1" root rc=0
  root="$(update_ga_root)"

  # Step 1 — persist the root manifest (atomic temp+rename).
  update_persist_root_manifest "${manifest}" "${root}"

  # Step 2 — refresh via the canonical entrypoint (shared lib), scoped to the
  # applied manifest itself.
  farm_refresh "${root}" "${manifest}" || rc=$?
  case "${rc}" in
    0)
      # refreshed — orphan-mirror report only (removal stays explicit-opt-in).
      farm_prune_advisory "${root}"
      ;;
    3) : ;; # cleanly skipped (no facade home / no launcher) — logged by the lib
    *)
      update_die_code 11 "mirror-farm refresh failed (rc=${rc}) — update files applied but the facade mirror was NOT refreshed; run '${root}/glass-atrium agents-only' manually"
      ;;
  esac
}

# ---------------------------------------------------------------------------
# Post-apply hook-binding reconciliation — settings.json wire (install-parity)
# ---------------------------------------------------------------------------
#
# The file apply + mirror-farm refresh (above) deploy the new release's hook
# FILES and their ~/.claude mirrors, but the EVENT->HOOK BINDINGS live ONLY in
# settings.json — which the deterministic spine NEVER writes (settings.json is
# user-owned and carries no manifest row). Pre-wiring, an update that ADDED or
# CHANGED a hook binding shipped the new hook file yet left settings.json pinned
# to the OLD binding set, so the new hook stayed DORMANT until the next full
# install (the "update completes but the bindings stay stale" class). Install
# wires them (run_install: run_symlink_farm -> wire_hooks); update_run never did.
#
# Fix: after a VERIFIED apply + farm refresh, reconcile settings.json to the
# JUST-APPLIED hook binding set via the canonical `glass-atrium wire-hooks`
# subcommand — the SAME idempotent, timestamped-backup MERGE install uses (adds
# only MISSING Atrium bindings, preserves every user-owned key, backs up
# settings.json before mutating, LOUD-FAILS on a malformed settings.json). The
# bindings come from the just-applied launcher's embedded ga-core.sh
# EXPECTED_HOOK_BINDINGS, so a release that adds a binding gets it wired.
#
# Subprocess by design (the update_refresh_mirror_farm / mirror-farm.sh
# precedent): sourcing ga-core.sh in-process would collide with this caller on
# readonly GA_ROOT/TARGET_HOME + the bare log()/die() names. Runs in EVERY entry
# mode (interactive TTY, headless launchd, web button) — placed on the shared
# update_run path, NOT the headless-only finalize, so the DECOUPLED launchd
# update reconciles bindings too. Ordering is load-bearing: it runs ONLY after
# the apply + farm refresh SUCCEEDED, so the atomic-restore/rollback
# contract stays intact (a declined/failed apply exits before ever reaching here)
# and the hook FILES the new bindings point at already exist on disk.
#
# Precondition (loud, no silent absorption): the just-applied launcher must be
# present + executable. A missing/non-executable launcher is a WARN skip
# (mirrors farm_refresh's launcher-missing return 3 — nothing to invoke; the
# read-only doctor §6 check still surfaces the dormant bindings). A launcher that
# IS present but whose wire_hooks FAILS (malformed settings.json, unwritable
# target) is a loud NAMED exit 12 — never `2>/dev/null` / `|| true` absorbed. No
# rollback of the already-applied files (the mirror-farm exit-11 precedent:
# post-apply steps report their OWN failure; they never unwind the apply). Arg:
# none (resolves the launcher under update_ga_root, same as the farm refresh).
update_wire_hooks_post_apply() {
  local root launcher rc=0
  root="$(update_ga_root)"
  launcher="${root}/glass-atrium"
  if [[ ! -x "${launcher}" ]]; then
    update_log "WARN: launcher missing or not executable (${launcher}) — settings.json hook bindings were NOT reconciled; run '${launcher} wire-hooks' after repairing the install"
    return 0
  fi
  update_log "reconciling settings.json hook bindings (install-parity): ${launcher} wire-hooks"
  "${launcher}" wire-hooks || rc=$?
  if [[ "${rc}" -ne 0 ]]; then
    update_die_code 12 "hook-binding wiring failed (rc=${rc}) — update files applied + mirror refreshed, but the settings.json event->hook bindings were NOT reconciled to the new release; run '${launcher} wire-hooks' manually"
  fi
  update_log "settings.json hook bindings reconciled to the applied release"
}

# Post-apply `npm ci` / `prisma generate` on an apply-set trigger or a self-heal need
# (update_get_monitor_heal): a release ships a new package-lock or schema but never node_modules
# or the git-ignored generated client, and the build's tsc fails on them yet still emits dist/server.
#   * Registry reach — the updater's only npm one: this `npm ci`, stdin closed, fetch-bounded,
#     never `npx`; the bounds miss the postinstall (playwright install chromium). The python
#     environment re-sync (update_sync_python_env) is the one PyPI reach.
#   * Never-installed monitor (no node_modules) → the heal's case (update_get_monitor_heal).
#   * prisma.config.ts reads DATABASE_URL + SHADOW_DATABASE_URL through env(), which throws when
#     unset → generate needs monitor/.env, though no DB connection; GA_SKIP_DB_SETUP never skips
#     a triggered generate.
#   * `npm ci` deletes node_modules first → after a failure the running monitor survives only on
#     modules already loaded; a lazy import or a KeepAlive restart fails until recovery.
update_install_monitor_deps() {
  local paths monitor_dir need='' heal=''
  paths=$'\n'"${_update_apply_paths}"$'\n'
  monitor_dir="$(update_get_monitor_dir)"
  case "${paths}" in
    *$'\n'monitor/package-lock.json$'\n'* | *$'\n'monitor/package.json$'\n'*) need=install ;;
    *$'\n'monitor/prisma/schema.prisma$'\n'* | *$'\n'monitor/prisma.config.ts$'\n'*) need=generate ;;
    *) ;;
  esac
  if [[ ! -d "${monitor_dir}" ]]; then
    [[ -z "${need}" ]] || update_log "deps: monitor dir absent (${monitor_dir}) — skipping the dependency step"
    return 0
  fi
  [[ "${need}" == install ]] || heal="$(update_get_monitor_heal "${monitor_dir}")"
  need="${heal:-${need}}"
  if [[ -z "${need}" ]]; then return 0; fi
  _update_has_refreshed_deps=1
  if [[ "${need}" == install ]]; then
    update_monitor_npm_ci "${monitor_dir}"
  fi
  update_monitor_prisma_generate "${monitor_dir}"
}

# Self-heal need for state no apply set shows (uninstall removes node_modules; the client is
# git-ignored); nothing when none:
#   * `install` when the monitor's own tsc or prisma binary is absent, else `generate` when the
#     client dir (the schema's `output`) is absent
#   * skips loudly, naming db-setup, under GA_SKIP_DB_SETUP or with no monitor/.env, where
#     generate cannot succeed
#   * offline the heal's `npm ci` fails with exit 18 naming db-setup, files applied
#   * → migrate's node_modules-absent no-op (update_migrate_deploy_post_apply) is a defensive
#     branch, reached only where the heal skipped
update_get_monitor_heal() {
  local monitor_dir="$1" prisma_bin heal='' reason=''
  # the install's own binary, never the ATRIUM_UPDATE_PRISMA override
  prisma_bin="$(ATRIUM_UPDATE_PRISMA='' update_get_prisma_bin "${monitor_dir}")"
  if [[ ! -x "${monitor_dir}/node_modules/.bin/tsc" || ! -x "${prisma_bin}" ]]; then
    heal=install
  elif [[ ! -d "${monitor_dir}/src/generated/prisma" ]]; then
    heal=generate
  fi
  if [[ -n "${heal}" && -n "${GA_SKIP_DB_SETUP:-}" ]]; then
    reason='GA_SKIP_DB_SETUP set'
  elif [[ -n "${heal}" && ! -e "${monitor_dir}/.env" ]]; then
    reason="${monitor_dir}/.env absent, which prisma generate needs"
  fi
  if [[ -n "${reason}" ]]; then
    update_log "deps: monitor self-heal SKIPPED (${reason}) — the monitor tooling or generated Prisma client is missing; run '$(update_ga_root)/glass-atrium db-setup', then 'npm run build' in ${monitor_dir}"
    heal=''
  fi
  printf '%s\n' "${heal}"
}

# npm's default fetch timeout and retries allow minutes → offline fails in bounded time
# rather than hanging the one-shot job.
update_monitor_npm_ci() {
  local monitor_dir="$1" npm rc=0
  npm="${ATRIUM_UPDATE_NPM:-npm}"
  update_log "deps: installing monitor dependencies — npm ci from the npm registry (${monitor_dir})"
  update_ticker_start
  (cd -- "${monitor_dir}" && "${npm}" ci --no-audit --no-fund --fetch-timeout=60000 --fetch-retries=1 </dev/null) || rc=$?
  update_ticker_stop
  if [[ "${rc}" -ne 0 ]]; then
    update_die_monitor_deps "npm ci" "${rc}" "npm registry unreachable (offline?), or a dependency or its postinstall (playwright install chromium) failed — see the npm output above" "${monitor_dir}"
  fi
  update_log "deps: monitor dependencies installed"
}

# prisma generate from the monitor root, so prisma.config.ts is in scope.
update_monitor_prisma_generate() {
  local monitor_dir="$1" prisma_bin rc=0
  prisma_bin="$(update_get_prisma_bin "${monitor_dir}")"
  if [[ -z "${prisma_bin}" ]]; then
    update_log "deps: prisma generate SKIPPED — monitor dependencies not installed (${monitor_dir}/node_modules absent); run 'npm ci' in ${monitor_dir}, then '$(update_ga_root)/glass-atrium db-setup'"
    return 0
  fi
  if [[ ! -x "${prisma_bin}" ]]; then
    update_die_monitor_deps "prisma generate" 127 "prisma CLI missing or not executable (${prisma_bin})" "${monitor_dir}"
  fi
  update_log "deps: regenerating the Prisma client (${monitor_dir})"
  (cd -- "${monitor_dir}" && "${prisma_bin}" generate </dev/null) || rc=$?
  if [[ "${rc}" -ne 0 ]]; then
    update_die_monitor_deps "prisma generate" "${rc}" "monitor/.env missing or DATABASE_URL / SHADOW_DATABASE_URL unset (prisma.config.ts reads both), or the schema is invalid — see the prisma output above" "${monitor_dir}"
  fi
  update_log "deps: Prisma client regenerated"
}

# The prisma CLI the generate and migrate steps run: ATRIUM_UPDATE_PRISMA outright, else the
# monitor's own binary (`npx` would reach the registry unbounded). Empty → dependencies never installed.
update_get_prisma_bin() {
  local monitor_dir="$1"
  if [[ -z "${ATRIUM_UPDATE_PRISMA:-}" && ! -d "${monitor_dir}/node_modules" ]]; then
    return 0
  fi
  printf '%s\n' "${ATRIUM_UPDATE_PRISMA:-${monitor_dir}/node_modules/.bin/prisma}"
}

# Exit 18 naming the failed sub-step, its likely cause and the full recovery.
# Args: $1 sub-step · $2 rc · $3 cause · $4 monitor dir.
update_die_monitor_deps() {
  local root
  root="$(update_ga_root)"
  update_die_code 18 "$1 failed (rc=$2) — $3. Update files APPLIED; migrations were NOT applied and the monitor was NOT rebuilt or restarted. Do not restart the monitor before recovering: '${root}/glass-atrium db-setup' (npm ci, prisma generate, migrate deploy), then 'npm run build' in $4, then restart the monitor"
}

# Recovery suffix for a failure after the dependency step rewrote node_modules this run: the
# old dist/server may not load against them. Empty when the step did not run.
update_get_rebuild_note() {
  [[ "${_update_has_refreshed_deps}" -eq 1 ]] || return 0
  printf '%s\n' "; the monitor dependencies or Prisma client were refreshed this run, so run 'npm run build' in ${1} before restarting the monitor"
}

# ---------------------------------------------------------------------------
# Post-apply Prisma migration deploy — schema parity with the applied code
# ---------------------------------------------------------------------------
#
# The apply above ships the new server code AND the new prisma/migrations
# directories, but applied none of them: an install that only ever ran
# `glass-atrium update` sat on "new code + old schema" until somebody ran
# `glass-atrium db-setup` by hand, and nothing told them to. Observed shape (the
# monitor.model_config key rename): the Model Config screen rendered the
# daemon-cycle model as an empty "custom…", the per-call cap as a stale
# placeholder, and a sync badge reading "in sync" over nothing.
#
# Fix: apply PENDING migrations HERE — after the verified apply has landed and
# BEFORE the post-step rebuilds/restarts the monitor — so the restarted server
# never runs over a schema older than its own code.
#
# NOT db-setup: `glass-atrium db-setup` is the interactive FIRST-INSTALL path
# (createdb + .env render + prisma generate + deploy, via
# monitor/scripts/oss-db-setup.sh). This step is only its narrow tail —
# `prisma migrate deploy`, which is non-interactive, needs no shadow database,
# applies PENDING migrations only, and no-ops when none are pending, so a repeat
# run costs nothing.
#
# Resolution mirrors that script's step 5 rather than re-deriving it: run from the
# monitor root so prisma.config.ts is the config in scope, and let ITS
# `dotenv/config` + env("DATABASE_URL") supply the connection string (Prisma 7
# does not auto-load .env). The URL is never read, reconstructed, echoed or
# logged here — no credential enters this process (core-security.md). The CLI comes
# from update_get_prisma_bin.
#
# LOUD-FAIL (Precondition Loud-Fail Principle): an unresolvable prisma CLI, an
# unreachable database, or a failing migration all exit with the NAMED code 15
# carrying the cause and the recovery. No `|| true`, no `2>/dev/null` — prisma's
# own stderr IS the diagnosis and flows through untouched.
#
# It does NOT roll back the applied files (the exit-11 / exit-12 post-apply
# precedent: a post-apply step reports its OWN failure and never unwinds the
# apply). Deliberate here beyond precedent — the shipped code carries legacy read
# paths for exactly this window, so "new code + old schema" is survivable while a
# half-reverted install is not. In headless mode update_cleanup marks the
# update_job row failed with the exit code, so the post-step status reflects it.
#
# Scope: a run that swapped a file, or one that finds the in-flight marker — so a
# migration left pending by a FAILED run of this step is retried by the next update.
# The "already up to date" early return has neither: it ships no new migration, and
# gating it on a reachable database would fail a run with nothing to do.
# `glass-atrium doctor` §21 names what is still pending, and the remedy.
#
# Three documented no-ops, all loud, none an absorption:
#   * GA_SKIP_DB_SETUP — the same opt-out setup_database (lib/ga-db.sh) and doctor
#     §21 honour, so a sandbox/CI run never touches machine-global PostgreSQL.
#   * no prisma/migrations directory under the monitor root — nothing to apply.
#   * no monitor node_modules at all — the dependencies were never installed here; a
#     defensive branch (update_get_monitor_heal). That is a DEGRADED but recoverable install, not a broken one: `npm ci` is this
#     project's documented self-heal for it (lib/ga-core.sh and lib/ga-tui-run.sh both
#     run it before the monitor build) and uninstall deliberately REMOVES node_modules
#     as a regenerable artifact. Hard-failing here would brick `glass-atrium update` on
#     every machine sitting in that state — including one mid-reinstall — while the
#     migrations directory itself ships with the release, so the state is reached by
#     updating rather than by breaking anything.
# None of the three runs the unadjudicated backfill, and neither does a deploy whose
# target was overridden (the DB-target skip in update_run_unadjudicated_backfill); the
# re-arm marker written first leaves each of them to the daemon cycle head.
update_migrate_deploy_post_apply() {
  local root monitor_dir prisma_bin rc=0
  root="$(update_ga_root)"
  monitor_dir="$(update_get_monitor_dir)"
  prisma_bin="$(update_get_prisma_bin "${monitor_dir}")"

  update_rearm_unadjudicated_backfill
  if [[ -n "${GA_SKIP_DB_SETUP:-}" ]]; then
    update_log "migrate: SKIPPED (GA_SKIP_DB_SETUP set) — pending migrations stay pending; apply with '${root}/glass-atrium db-setup'"
    return 0
  fi
  if [[ ! -d "${monitor_dir}/prisma/migrations" ]]; then
    update_log "migrate: no migrations directory under ${monitor_dir} — nothing to apply"
    return 0
  fi
  if [[ -z "${prisma_bin}" ]]; then
    update_log "migrate: SKIPPED — monitor dependencies not installed (${monitor_dir}/node_modules absent); PENDING migrations stay pending. Run 'npm ci' in ${monitor_dir}, then '${root}/glass-atrium db-setup'; '${root}/glass-atrium doctor' reports what is still pending"
    return 0
  fi
  # node_modules IS present (or a binary was named outright) and the CLI still is not
  # there — that is a broken install rather than an uninstalled one, so it loud-fails.
  if [[ ! -x "${prisma_bin}" ]]; then
    update_die_code 15 "prisma CLI missing or not executable (${prisma_bin}) — update files APPLIED but PENDING migrations were NOT applied; reinstall the monitor dependencies (npm ci in ${monitor_dir}), then run '${root}/glass-atrium db-setup'$(update_get_rebuild_note "${monitor_dir}")"
  fi

  update_log "migrate: applying pending Prisma migrations (${monitor_dir})"
  # Heartbeat first: a long migration must not look like a stalled headless job.
  update_heartbeat
  (cd -- "${monitor_dir}" && "${prisma_bin}" migrate deploy) || rc=$?
  if [[ "${rc}" -ne 0 ]]; then
    update_die_code 15 "prisma migrate deploy failed (rc=${rc}) — update files APPLIED but the database schema was NOT migrated (database unreachable, or a migration errored — see the prisma output above); the monitor was NOT restarted. Recover with '${root}/glass-atrium db-setup', then '${root}/glass-atrium doctor'$(update_get_rebuild_note "${monitor_dir}")"
  fi
  update_log "migrate: pending Prisma migrations applied"
  update_run_unadjudicated_backfill "${root}"
}

# Re-arm marker the daemon cycle head reads: written on every applied update before any
# no-op or failure can return, so the backfill still runs when the hand-off below does not.
update_rearm_unadjudicated_backfill() {
  local reports
  reports="$(apply_lock_get_reports_dir)"
  if ! { mkdir -p -- "${reports}" && : >"${reports}/.unadjudicated-backfill-pending"; }; then
    update_log "WARN: could not write the unadjudicated-backfill re-arm marker under ${reports} — the update continues; the next update or '$(update_ga_root)/glass-atrium db-setup' re-arms it"
  fi
}

# Run the unadjudicated backfill over the just-migrated schema, inside the updater's own
# .apply-lock hold (the mode's lock gate reads it). Best-effort: no mode rc changes the
# update rc, and every non-zero leaves the re-arm marker for the daemon cycle.
update_run_unadjudicated_backfill() {
  local root="$1" mode reports override rc=0
  override="$(update_backfill_target_override)"
  if [[ -n "${override}" ]]; then
    update_log "migrate: unadjudicated backfill SKIPPED — ${override}; the re-arm marker leaves it to the daemon cycle"
    return 0
  fi
  mode="${ATRIUM_UPDATE_BACKFILL_PY:-${root}/autoagent/daemon_cycle.py}"
  if [[ ! -f "${mode}" ]]; then
    update_log "WARN: unadjudicated backfill skipped — no entry point at ${mode}; the re-arm marker leaves it to the daemon cycle"
    return 0
  fi
  reports="$(apply_lock_get_reports_dir)"
  update_log "migrate: running the unadjudicated backfill (${reports})"
  "$(update_get_pkg_python)" "${mode}" --backfill-unadjudicated --reports-dir "${reports}" >&2 || rc=$?
  update_log_backfill_rc "${rc}"
}

# Why the deploy's database may not be the one the backfill reaches (dbname=glass_atrium
# on libpq's default target); empty when nothing overrides it. DATABASE_URL is tested
# for set-ness only — its value is never expanded here.
update_backfill_target_override() {
  if [[ -n "${DATABASE_URL+set}" ]]; then
    printf '%s\n' "DATABASE_URL is set, so the migrated database may not be glass_atrium, the only one the backfill reaches"
  elif [[ -n "${ATRIUM_UPDATE_DB_NAME+set}" && "${ATRIUM_UPDATE_DB_NAME}" != glass_atrium ]]; then
    printf '%s\n' "ATRIUM_UPDATE_DB_NAME=${ATRIUM_UPDATE_DB_NAME} is not glass_atrium, the only database the backfill reaches"
  fi
}

# One named line per backfill exit code (autoagent/daemon_cycle_parts/cycle_records.py → ExitCode).
update_log_backfill_rc() {
  local rc="$1" retry="the re-arm marker stays and the daemon cycle retries it (update continues)"
  case "${rc}" in
    0) update_log "migrate: unadjudicated backfill done" ;;
    7) update_log "WARN: unadjudicated backfill hit a PostgreSQL fault (rc=7) — ${retry}" ;;
    10) update_log "WARN: unadjudicated backfill deferred (rc=10) — a sandbox DB target, a live daemon cycle or a schema without the 'unadjudicated' label; ${retry}" ;;
    11) update_log "WARN: unadjudicated backfill refused — apply lock not held (rc=11) — ${retry}" ;;
    *) update_log "WARN: unadjudicated backfill failed (rc=${rc}) — ${retry}" ;;
  esac
}

# ---------------------------------------------------------------------------
# P3 — headless update_job DB tracking (psql; daemon-apply.sh idiom)
# ---------------------------------------------------------------------------
#
# HEADLESS-ONLY: every function in THIS section no-ops unless _update_headless=1, so
# the interactive/CLI path opens no update_job row. Scoped to this section — NOT a
# whole-script claim: update_emit_resolved_records writes core.autoagent_proposals in
# every mode (see the boundary note at the top of the file).
# Single-active-job is the migration's partial UNIQUE INDEX
# (update_job_single_active_uniq WHERE status='in-progress'); a 2nd concurrent
# INSERT trips its unique violation, which update_job_begin catches → exit 8.

# rc 0 when DB status tracking should run: not explicitly disabled AND the psql
# client resolves. Absent psql (OSS no-DB host) degrades to best-effort — the file
# apply still succeeds, only the DB row is skipped (mirrors daemon-apply.sh).
update_db_enabled() {
  [[ "${ATRIUM_UPDATE_DB:-on}" != "off" ]] || return 1
  command -v "${ATRIUM_UPDATE_PSQL:-psql}" >/dev/null 2>&1 || return 1
  return 0
}

# psql wrapper — unix-socket auth via -d, ON_ERROR_STOP + tuples-only unaligned
# quiet output, exactly as daemon-apply.sh update_db_status. The SQL arrives on
# stdin (heredoc) so psql's `:'var'` preprocessor binds every value — NO shell SQL
# concat (injection-safe for a version string / failure reason carrying metachars).
update_db_psql() {
  "${ATRIUM_UPDATE_PSQL:-psql}" -d "${ATRIUM_UPDATE_DB_NAME:-glass_atrium}" \
    -v ON_ERROR_STOP=1 -tAq "$@"
}

# Open (or adopt) the update_job row. Headless only. Precedence:
#   * ATRIUM_UPDATE_JOB_ID set → ADOPT it (the web route pre-INSERTed the row to
#     catch the single-active unique violation synchronously in the request, then
#     handed the id to this decoupled job) — no INSERT, just heartbeat it.
#   * else INSERT status='in-progress' RETURNING id. The partial UNIQUE INDEX
#     rejects a 2nd in-progress row → a unique violation here is "another update in
#     progress" → loud-fail exit 8 (single-active). A non-unique psql error (DB
#     down) degrades to best-effort (WARN + proceed without tracking).
update_job_begin() {
  [[ "${_update_headless}" -eq 1 ]] || return 0
  if ! update_db_enabled; then
    update_log "update_job: DB tracking disabled (psql absent or ATRIUM_UPDATE_DB=off) — proceeding without a DB row"
    return 0
  fi
  if [[ -n "${ATRIUM_UPDATE_JOB_ID:-}" ]]; then
    _update_job_id="${ATRIUM_UPDATE_JOB_ID}"
    update_log "update_job: adopted route-created row id=${_update_job_id}"
    update_job_heartbeat
    return 0
  fi
  local out rc=0 tv="${_update_target_version:-pending}"
  out="$(
    update_db_psql -v "tv=${tv}" 2>&1 <<'PSQL'
INSERT INTO core.update_job (status, started_at, heartbeat_at, target_version)
VALUES ('in-progress'::core."UpdateJobStatus", now(), now(), :'tv')
RETURNING id;
PSQL
  )" || rc=$?
  if [[ "${rc}" -ne 0 ]]; then
    # In-shell match, case-folded by a subshell-scoped nocasematch — a grep -q reader would race the multi-line psql error.
    local single_active_re='unique|duplicate|update_job_single_active'
    if (shopt -s nocasematch && [[ "${out}" =~ ${single_active_re} ]]); then
      update_die_code 8 "another update is already in-progress (single-active DB guard) — refusing to start a second"
    fi
    update_log "WARN: update_job INSERT failed (rc=${rc}): $(printf '%s' "${out}" | tr '\n' ' ' | cut -c1-200) — proceeding without DB tracking"
    _update_job_id=""
    return 0
  fi
  _update_job_id="$(printf '%s' "${out}" | awk 'NF>0{print; exit}')"
  update_log "update_job: started row id=${_update_job_id} (version=${tv})"
}

# Record the resolved release version once the manifest is fetched (the INSERT used
# a 'pending' placeholder — the version is unknown pre-download).
update_job_set_version() {
  local version="${1:-unknown}"
  _update_target_version="${version}"
  [[ -n "${_update_job_id}" ]] || return 0
  update_db_enabled || return 0
  update_db_psql -v "id=${_update_job_id}" -v "tv=${version}" <<'PSQL' >/dev/null 2>&1 || update_log "WARN: update_job target_version UPDATE failed (id=${_update_job_id})"
UPDATE core.update_job SET target_version = :'tv'
WHERE id::text = :'id' AND status = 'in-progress'::core."UpdateJobStatus";
PSQL
}

# Refresh heartbeat_at=now(), WHERE-guarded on status='in-progress' (a stale-sweep
# 'failed' is never resurrected). No-op without an open job row.
update_job_heartbeat() {
  [[ -n "${_update_job_id}" ]] || return 0
  update_db_enabled || return 0
  update_db_psql -v "id=${_update_job_id}" <<'PSQL' >/dev/null 2>&1 || update_log "WARN: update_job heartbeat UPDATE failed (id=${_update_job_id})"
UPDATE core.update_job SET heartbeat_at = now()
WHERE id::text = :'id' AND status = 'in-progress'::core."UpdateJobStatus";
PSQL
}

# Terminal success write. WHERE-guarded on status='in-progress' (a running process
# must not clobber a row the sweep already flipped). Sets _update_job_final FIRST so
# the EXIT trap never re-marks a completed update failed on a best-effort DB miss.
update_job_complete() {
  _update_job_final=1
  [[ -n "${_update_job_id}" ]] || return 0
  update_db_enabled || return 0
  update_db_psql -v "id=${_update_job_id}" <<'PSQL' >/dev/null 2>&1 || update_log "WARN: update_job completion UPDATE failed (id=${_update_job_id})"
UPDATE core.update_job
SET status = 'completed'::core."UpdateJobStatus", heartbeat_at = now()
WHERE id::text = :'id' AND status = 'in-progress'::core."UpdateJobStatus";
PSQL
  update_log "update_job: completed row id=${_update_job_id}"
}

# Terminal failure write. Same WHERE-guard; records failure_reason. Idempotent —
# invoked from the EXIT trap on any abnormal exit AND callable directly.
update_job_fail() {
  local reason="${1:-unknown failure}"
  _update_job_final=1
  [[ -n "${_update_job_id}" ]] || return 0
  update_db_enabled || return 0
  update_db_psql -v "id=${_update_job_id}" -v "fr=${reason}" <<'PSQL' >/dev/null 2>&1 || update_log "WARN: update_job failure UPDATE failed (id=${_update_job_id})"
UPDATE core.update_job
SET status = 'failed'::core."UpdateJobStatus", failure_reason = :'fr', heartbeat_at = now()
WHERE id::text = :'id' AND status = 'in-progress'::core."UpdateJobStatus";
PSQL
  update_log "update_job: marked row id=${_update_job_id} failed (${reason})"
}

# One heartbeat tick at a long-stage boundary: refresh the update_job heartbeat
# (headless). The .apply-lock needs no mtime refresh — its stale-reclaim
# additionally requires the holder to be not-live (kill -0), and this process is
# live, so the lock is liveness-protected for as long as the apply runs.
update_heartbeat() {
  update_job_heartbeat
}

# Ticker interval. The sweep reclaims an in-progress row whose heartbeat is older
# than its cutoff (30 min by default, monitor-side), so the interval has to leave
# room for a tick to be missed and the next one still land inside the window.
_UPDATE_TICKER_INTERVAL=300

# Start the background heartbeat ticker for the merge span. Stage-boundary ticks
# cannot cover that span: one contested gap costs up to a 180s call, its 300s
# escalation and a 180s strict retry, and the ceiling admits many of them between
# two boundaries — a gap wider than the sweep cutoff, which flips the row to failed
# under a live updater and lets the next enqueue boot out the running one-shot.
# Headless-only (the interactive path opens no job row) and idempotent.
update_ticker_start() {
  [[ "${_update_headless}" -eq 1 ]] || return 0
  [[ -z "${_update_ticker_pid}" ]] || return 0
  (
    # The parent's traps are not this subshell's business: it holds no lock, no
    # workdir and no job row of its own, and dies by the kill below.
    trap - EXIT INT TERM
    # The interval sleep runs in the BACKGROUND and is waited on, so this subshell
    # OWNS it. A foreground `while sleep N` makes it a GRANDCHILD instead, which the
    # parent's kill (a single pid, not a process group) never reaches: it reparents
    # onto init and lives out the rest of the interval still holding the run's
    # stdout — 300s of survivor after a stop that reported success.
    trap 'update_ticker_on_term' TERM
    while :; do
      sleep "${_UPDATE_TICKER_INTERVAL}" &
      # shellcheck disable=SC2030  # subshell-local BY DESIGN: only this subshell's own TERM handler reads it, and the parent's copy must stay empty
      _update_ticker_sleep_pid=$!
      wait "${_update_ticker_sleep_pid}" || break
      _update_ticker_sleep_pid=""
      update_job_heartbeat
    done
  ) &
  _update_ticker_pid=$!
}

# The ticker subshell's own TERM handler: reap the interval sleep it owns, THEN
# exit. Reaping before the exit is what lets the parent's `wait` mean "the whole
# ticker tree is gone" rather than "its top pid is gone".
update_ticker_on_term() {
  # shellcheck disable=SC2031  # reading the subshell's own assignment is the point: this handler only ever runs INSIDE that subshell
  if [[ -n "${_update_ticker_sleep_pid}" ]]; then
    kill -TERM "${_update_ticker_sleep_pid}" 2>/dev/null || true # GA-ABSORB[benign]: the sleep can expire between the signal landing and this line — nothing left to TERM
    wait "${_update_ticker_sleep_pid}" 2>/dev/null || true       # GA-ABSORB[benign]: the killed sleep's non-zero wait status is the expected shape here
  fi
  exit 0
}

# Stop the ticker AND reap it. Idempotent, and safe on a pid that already exited —
# the run's own cleanup calls it on every exit path so no ticker outlives the process.
# The `wait` is the contract, not hygiene: this function must not return while any
# descendant can still write, because the caller's next move is teardown (the workdir
# rm, the terminal job write) that a late writer would race. TERM lands on the
# subshell, whose handler reaps the sleep; a TERM arriving mid-heartbeat is deferred
# until that heartbeat's own child has finished, so the wait covers it too.
update_ticker_stop() {
  [[ -n "${_update_ticker_pid}" ]] || return 0
  kill -TERM "${_update_ticker_pid}" 2>/dev/null || true # GA-ABSORB[benign]: an already-exited ticker is a normal outcome, not a failure to report
  wait "${_update_ticker_pid}" 2>/dev/null || true       # GA-ABSORB[benign]: the killed child's non-zero wait status is the expected shape here
  _update_ticker_pid=""
}

# ---------------------------------------------------------------------------
# P3 — claude -p precondition (headless). The merge stage may invoke the model — the
# gap arbiter, the one model seam left on this path now that the pre-verify is off — and a
# launchd job with a broken PATH/HOME would fail cryptically mid-merge. Verify the
# 'claude' binary resolves in the running job env AND on the rendered monitor /
# one-shot plist PATH BEFORE the merge — loud-fail exit 7 if not.
# ---------------------------------------------------------------------------

# The claude binary name/path to look for (ATRIUM_UPDATE_CLAUDE_BIN seam).
update_claude_name() { printf '%s\n' "${ATRIUM_UPDATE_CLAUDE_BIN:-claude}"; }

# Resolve claude: an absolute override that is executable → config [paths].claude_bin
# → the name on PATH → the common install dirs. Echo the resolved path (rc 0) or
# rc 1 when unresolvable. Mirrors wiki-daily-compile.sh's resolution chain.
update_resolve_claude() {
  local name cfg dir
  name="$(update_claude_name)"
  if [[ "${name}" == /* && -x "${name}" ]]; then
    printf '%s\n' "${name}"
    return 0
  fi
  if declare -F atrium_config_get >/dev/null 2>&1; then
    cfg="$(atrium_config_get '[paths]' 'claude_bin' '' 2>/dev/null || true)"
    if [[ -n "${cfg}" && -x "${cfg}" ]]; then
      printf '%s\n' "${cfg}"
      return 0
    fi
  fi
  if command -v "${name##*/}" >/dev/null 2>&1; then
    command -v "${name##*/}"
    return 0
  fi
  for dir in /opt/homebrew/bin /usr/local/bin; do
    if [[ -x "${dir}/${name##*/}" ]]; then
      printf '%s\n' "${dir}/${name##*/}"
      return 0
    fi
  done
  return 1
}

# Extract EnvironmentVariables.PATH from a launchd plist. plutil when present (the
# rendered plists are macOS plists); an awk fallback reads the <string> after the
# <key>PATH</key> for non-macOS test hosts. Echoes the value; rc 1 when absent.
update_plist_env_path() {
  local plist="$1"
  [[ -f "${plist}" ]] || return 1
  if command -v plutil >/dev/null 2>&1; then
    plutil -extract EnvironmentVariables.PATH raw -o - -- "${plist}" 2>/dev/null || return 1
  else
    awk '
      matched && /<string>/ {
        line = $0
        sub(/^[^>]*<string>/, "", line)
        sub(/<\/string>.*/, "", line)
        print line
        exit
      }
      /<key>PATH<\/key>/ { matched = 1 }
    ' "${plist}"
  fi
}

# rc 0 when an executable `claude` (its basename) sits on the ':'-separated PATH $1.
update_claude_on_path() {
  local path_value="$1" name dir
  local -a dirs=()
  name="$(update_claude_name)"
  name="${name##*/}"
  IFS=':' read -r -a dirs <<<"${path_value}" || true
  [[ "${#dirs[@]}" -gt 0 ]] || return 1
  for dir in "${dirs[@]}"; do
    [[ -n "${dir}" && -x "${dir}/${name}" ]] && return 0
  done
  return 1
}

# The precondition proper. (1) claude must resolve in THIS process env (the running
# decoupled job's actual env — its own merge stage needs it). (2) each provided
# plist's EnvironmentVariables.PATH must also resolve claude (the monitor / one-shot
# plists the post-step refreshes; an absent plist is skipped, degrade-safe). Any
# miss → loud-fail exit 7. Args: $@ = plist paths to additionally verify.
update_verify_claude_precondition() {
  local plist path_value
  if ! update_resolve_claude >/dev/null; then
    update_die_code 7 "claude binary NOT resolvable in the decoupled job environment (checked ATRIUM_UPDATE_CLAUDE_BIN / [paths].claude_bin / PATH / /opt/homebrew/bin / /usr/local/bin) — the merge stage would fail; fix the launchd plist env and retry"
  fi
  for plist in "$@"; do
    [[ -f "${plist}" ]] || continue
    path_value="$(update_plist_env_path "${plist}" 2>/dev/null || true)"
    if [[ -z "${path_value}" ]] || ! update_claude_on_path "${path_value}"; then
      update_die_code 7 "claude NOT resolvable on the launchd plist PATH — the job/monitor would fail claude -p: ${plist}"
    fi
  done
  update_log "claude precondition ok (resolved in the job env)"
}

# Headless-guarded auth load: claude-auth-env.sh's non-exporting loader (a launchd job
# cannot use the GUI keychain; the 0600 token file is the headless path). Best-effort.
# The token is held in CLAUDE_AUTH_TOKEN_HELD, never exported: git, curl, tar, npm, psql
# and every other child of the update run without it, and only the merge planner — whose
# gap arbiter makes the claude call — gets it (update_run_with_claude_auth).
update_headless_load_claude_auth() {
  [[ "${_update_headless}" -eq 1 ]] || return 0
  if declare -F claude_auth_load_token >/dev/null 2>&1; then
    claude_auth_load_token || true
  fi
}

# update_run_with_claude_auth CMD... — CMD with the held token in its environment alone (none held,
# or an interactive run that loaded none → CMD as is).
update_run_with_claude_auth() {
  if declare -F claude_auth_run >/dev/null 2>&1; then
    claude_auth_run "$@"
  else
    "$@"
  fi
}

# Headless-guarded precondition: verify the monitor + one-shot plists' env resolves
# claude before the merge. Plists are resolved from FIXED locations (never
# request-derived — SECURITY).
update_headless_verify_claude() {
  [[ "${_update_headless}" -eq 1 ]] || return 0
  update_verify_claude_precondition \
    "$(update_monitor_plist_path)" "$(update_oneshot_plist_path)"
}

# ---------------------------------------------------------------------------
# P3 — decoupled one-shot launchd job. The web route enqueues THIS plist via
# `launchctl bootstrap`; it runs `update.sh --headless` in a process tree DECOUPLED
# from the monitor, so the install-parity post-step's `kickstart -k` (which restarts
# the monitor) cannot kill the update runner. Label + path + bootstrap invocation
# are documented in the P3-T2 completion notes for P3-T3.
# ---------------------------------------------------------------------------

# Fixed monitor plist path (NEVER request-derived). Override for tests.
update_monitor_plist_path() {
  printf '%s\n' "${ATRIUM_UPDATE_MONITOR_PLIST:-${HOME}/Library/LaunchAgents/com.glass-atrium.monitor.plist}"
}

# Fixed decoupled one-shot plist path (NEVER request-derived). Override for tests.
update_oneshot_plist_path() {
  printf '%s\n' "${ATRIUM_UPDATE_ONESHOT_PLIST:-$(update_ga_root)/rendered/launchd/com.glass-atrium.update-oneshot.plist}"
}

# launchd plist dirs (NEVER request-derived). Overrides for tests.
#   deployed dir  = the launchd-canonical ~/Library/LaunchAgents copies launchctl loads.
#   rendered dir  = the render-parity SoT (render_parity writes the 8 com.glass-atrium.*
#                   plists here); re-copied over the deployed copy so a repointed
#                   EnvironmentVariables/PATH/ProgramArguments takes effect on reload.
#                   Mirrors load_launchd_jobs' rendered->LaunchAgents staging.
update_launch_agents_dir() {
  printf '%s\n' "${ATRIUM_UPDATE_LAUNCH_AGENTS_DIR:-${HOME}/Library/LaunchAgents}"
}
update_rendered_launchd_dir() {
  printf '%s\n' "${ATRIUM_UPDATE_RENDERED_LAUNCHD_DIR:-$(update_ga_root)/rendered/launchd}"
}

# Minimal XML entity escape for the plist string values (patsub_replacement is
# disabled at the top of the file so '&' is a literal replacement char).
update_xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  printf '%s' "${s}"
}

# Owner-only log dir the launchd plists write StandardOutPath/StandardErrorPath into (never /tmp, which every
# local account shares). launchd creates no parent dir, so it must exist before a job loads. The install's
# lib/ga-launchd.sh owns the dir and its rules (0700, this user's, never a symlink): ensure_launchd_log_dir
# makes it, get_launchd_log_dir names it. Non-zero when the lib cannot load or the dir cannot be trusted.
# Echoes the dir.
update_launchd_log_dir() {
  local root
  root="$(update_ga_root)"
  update_run_ga_lib "${root}" ensure_launchd_log_dir >/dev/null 2>&1 || return 1
  update_run_ga_lib "${root}" get_launchd_log_dir
}

# Render the decoupled one-shot plist to update_oneshot_plist_path(). Env (HOME + a
# PATH leading with the node + claude bins) is config-derived so `claude` resolves
# for the merge stage; GA_ROOT names this install, since launchd passes no shell env
# and an unset GA_ROOT means the home install; NO secret is embedded (the OAuth token
# is loaded at runtime from the 0600 secrets file by claude_auth_load_env).
# RunAtLoad=true + no KeepAlive = a one-shot that runs on bootstrap then exits.
# Echoes the rendered path.
update_render_oneshot_plist() {
  local out root node_bin node_dir claude_bin claude_dir path_value tmp
  local e_home e_root e_script e_path log_dir e_log
  out="$(update_oneshot_plist_path)"
  log_dir="$(update_launchd_log_dir)" || {
    update_log "WARN: launchd log dir is a symlink, foreign-owned or not creatable, or the install's lib/ did not load — one-shot plist not rendered"
    return 1
  }
  e_log="$(update_xml_escape "${log_dir}/glass-atrium-update-oneshot.log")"
  root="$(update_ga_root)"
  node_bin=""
  if declare -F atrium_config_get >/dev/null 2>&1; then
    node_bin="$(atrium_config_get '[paths]' 'node_bin' '' 2>/dev/null || true)"
  fi
  [[ -n "${node_bin}" ]] || node_bin="$(command -v node 2>/dev/null || printf '/usr/local/bin/node')"
  node_dir="$(dirname -- "${node_bin}")"
  claude_bin="$(update_resolve_claude 2>/dev/null || printf '/opt/homebrew/bin/claude')"
  claude_dir="$(dirname -- "${claude_bin}")"
  path_value="${node_dir}:${claude_dir}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  e_home="$(update_xml_escape "${HOME}")"
  e_root="$(update_xml_escape "${root}")"
  e_script="$(update_xml_escape "${root}/scripts/update.sh")"
  e_path="$(update_xml_escape "${path_value}")"
  mkdir -p -- "$(dirname -- "${out}")"
  tmp="${out}.ga-render.$$"
  cat >"${tmp}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.glass-atrium.update-oneshot</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/bash</string>
		<string>${e_script}</string>
		<string>--headless</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>WorkingDirectory</key>
	<string>${e_root}</string>
	<key>StandardOutPath</key>
	<string>${e_log}</string>
	<key>StandardErrorPath</key>
	<string>${e_log}</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HOME</key>
		<string>${e_home}</string>
		<key>GA_ROOT</key>
		<string>${e_root}</string>
		<key>PATH</key>
		<string>${e_path}</string>
	</dict>
</dict>
</plist>
PLIST
  mv -f -- "${tmp}" "${out}"
  update_log "rendered decoupled one-shot plist: ${out}"
  printf '%s\n' "${out}"
}

# ---------------------------------------------------------------------------
# P3 — install-parity post-step (headless success only): rebuild the monitor then
# refresh the resident launchd jobs (monitor kickstart + re-deploy/reload every other
# already-loaded com.glass-atrium.* job whose plist drifted), mirroring install.sh, so
# a web-triggered update lands byte-identical to a fresh install. Runs INSIDE the
# decoupled one-shot job, so `kickstart -k` restarting the monitor does NOT kill this
# runner.
# ---------------------------------------------------------------------------

# Build the monitor (tsc + build:assets + build:client via `npm run build`), gated on
# `npm run typecheck`: tsc emits even on a type error, so the no-emit check first keeps
# the previous dist/server + dist/generated pair intact. Non-zero on failure → exit 9.
update_build_monitor() {
  local monitor_dir npm
  monitor_dir="$(update_get_monitor_dir)"
  npm="${ATRIUM_UPDATE_NPM:-npm}"
  if [[ ! -d "${monitor_dir}" ]]; then
    update_log "post-step: monitor dir absent (${monitor_dir}) — skipping build"
    return 0
  fi
  update_log "post-step: building monitor (${monitor_dir})"
  (cd -- "${monitor_dir}" && "${npm}" run typecheck && "${npm}" run build)
}

# Re-resolve the config.toml binaries, then re-render the launchd plists + monitor env for config parity (FIXED script paths,
# never request-derived — SECURITY), then (re)render the decoupled one-shot plist.
# Each render is best-effort + loud (a failure warns, never aborts the applied update).
update_render_parity() {
  local render_launchd render_monitor_env
  # [paths] binaries first, so the plists below render from them
  update_repair_config_binaries
  render_launchd="${ATRIUM_UPDATE_RENDER_LAUNCHD:-${_update_script_dir}/render-launchd-plists.sh}"
  render_monitor_env="${ATRIUM_UPDATE_RENDER_MONITOR_ENV:-${_update_script_dir}/render-monitor-env.sh}"
  # Loud-fail an absent/non-executable render script (Precondition Loud-Fail Principle) — a SILENT
  # skip here is exactly how the monitor boots without ATRIUM_* env → dev-fallback schedules + UTC
  # day-bucket under the launchd TZ=UTC shadow (Next-due 9h late). The WARN persists via update_log
  # (stderr → the one-shot job's StandardErrorPath log), so the skip is diagnosable, never invisible.
  # the rendered plists log into the owner-only data-root dir, which launchd needs to exist
  update_launchd_log_dir >/dev/null || update_log "WARN: launchd log dir is a symlink, foreign-owned or not creatable, or the install's lib/ did not load — the daemons' logs will not open"
  if [[ -x "${render_launchd}" ]]; then
    "${render_launchd}" >/dev/null 2>&1 || update_log "WARN: render-launchd-plists failed — launchd parity skipped"
  else
    update_log "WARN: render-launchd-plists.sh missing or non-executable (${render_launchd}) — launchd parity SKIPPED; plists not re-rendered"
  fi
  if [[ -x "${render_monitor_env}" ]]; then
    "${render_monitor_env}" >/dev/null 2>&1 || update_log "WARN: render-monitor-env failed — monitor env parity skipped"
  else
    update_log "WARN: render-monitor-env.sh missing or non-executable (${render_monitor_env}) — monitor env parity SKIPPED; ATRIUM_* env NOT rendered (monitor will fall back to dev schedules + UTC day-bucket)"
  fi
  update_render_oneshot_plist >/dev/null 2>&1 || update_log "WARN: one-shot plist render failed"
}

# The launcher's repair keeps a working value and moves a Homebrew Cellar one to its version-free twin (the fix for
# an install whose node path breaks on an upgrade); never the template render, so every other config byte stays.
# Its lines (a moved key, the backup) reach the log. Best-effort + loud like the renders.
update_repair_config_binaries() {
  local launcher usage report rc=0 line
  launcher="$(update_ga_root)/glass-atrium"
  if [[ ! -x "${launcher}" ]]; then
    update_log "WARN: launcher missing or not executable (${launcher}) — config.toml [paths] binaries not re-resolved"
    return 0
  fi
  # a launcher older than the subcommand refuses it as unknown → probe its usage, so that is never logged as a failed repair
  usage="$("${launcher}" --help 2>/dev/null)" || usage=""
  if [[ "${usage}" != *"glass-atrium repair-config-binaries"* ]]; then
    update_log "note: launcher (${launcher}) has no repair-config-binaries subcommand — config.toml [paths] binaries left as they are"
    return 0
  fi
  report="$("${launcher}" repair-config-binaries 2>&1 >/dev/null)" || rc=$?
  while IFS= read -r line; do
    [[ -z "${line}" ]] || update_log "${line}"
  done <<<"${report}"
  [[ "${rc}" -eq 0 ]] || update_log "WARN: config binary repair failed (rc=${rc}) — config.toml [paths] binaries not re-resolved; run '${launcher} repair-config-binaries'"
}

# Reissue the remote leaf while access is on and the leaf is due (expiry, address or name); never turns
# access on and never creates a CA. Best-effort + loud like the renders.
update_reissue_remote_leaf() {
  local dir
  [[ "$(atrium_toml_get "[remote_access]" "enabled")" == "true" ]] || return 0
  if ! declare -F ga_remote_issue_leaf >/dev/null; then
    # shellcheck source=/dev/null
    source "${_update_script_dir}/../lib/ga-remote.sh"
  fi
  dir="$(ga_remote_get_key_dir)"
  [[ -f "${dir}/ca.key" ]] || return 0
  # shellcheck disable=SC2310  # a failed due check or reissue is reported here, never an abort
  if ga_remote_is_leaf_due "${dir}" && ! ga_remote_issue_leaf "${dir}"; then
    update_log "WARN: remote leaf reissue failed — the current leaf stays; run 'glass-atrium remote reissue'"
  fi
  return 0
}

# Refresh the monitor's launchd job. PROBE with `launchctl print` first: loaded →
# `kickstart -k` (restart in place); NOT loaded → `bootstrap` (kickstart -k is
# non-idempotent when unloaded, so the probe picks the correct verb). Best-effort +
# loud — a launchd hiccup must not fail an already-applied update.
update_refresh_monitor_launchd() {
  local launchctl_bin uid label domain plist rendered
  launchctl_bin="${ATRIUM_UPDATE_LAUNCHCTL:-launchctl}"
  if ! command -v "${launchctl_bin}" >/dev/null 2>&1; then
    update_log "post-step: launchctl not resolvable (${launchctl_bin}) — monitor needs a manual restart"
    return 0
  fi
  uid="$(id -u)"
  label="com.glass-atrium.monitor"
  domain="gui/${uid}"
  plist="$(update_monitor_plist_path)"
  # Stage the freshly-rendered monitor plist over the deployed copy so the deployed
  # FILE tracks the current EnvironmentVariables/PATH — kickstart -k restarts the
  # service for the NEW BUILD but re-execs the ALREADY-LOADED definition (a kickstart
  # alone never picks up a plist env change), so this re-copy keeps the deployed plist
  # current for the next full definition reload (reboot / --load-launchd). Guarded on
  # the rendered SoT: a render gap warns, never aborts, and
  # an unchanged plist is a no-op — the kickstart/bootstrap probe below is unchanged.
  rendered="$(update_rendered_launchd_dir)/${label}.plist"
  # Guard the mkdir so a create failure WARNs + skips the re-copy rather than aborting —
  # the never-aborts contract must hold even called directly (not only via the caller's
  # `if ! update_post_step`, which disables set -e across the tree).
  if [[ -f "${rendered}" ]] && ! cmp -s -- "${rendered}" "${plist}"; then
    if mkdir -p -- "$(dirname -- "${plist}")"; then
      cp -f -- "${rendered}" "${plist}" \
        || update_log "WARN: failed to stage monitor plist (${rendered} -> ${plist}) — deployed plist left stale"
    else
      update_log "WARN: failed to create monitor plist dir ($(dirname -- "${plist}")) — deployed plist left stale"
    fi
  fi
  if "${launchctl_bin}" print "${domain}/${label}" >/dev/null 2>&1; then
    update_log "post-step: monitor loaded — kickstart -k ${domain}/${label}"
    "${launchctl_bin}" kickstart -k "${domain}/${label}" >/dev/null 2>&1 \
      || update_log "WARN: kickstart -k failed — monitor may need a manual restart"
  else
    update_log "post-step: monitor NOT loaded — bootstrap ${domain} ${plist}"
    "${launchctl_bin}" bootstrap "${domain}" "${plist}" >/dev/null 2>&1 \
      || update_log "WARN: bootstrap failed — monitor may need a manual load"
  fi
}

# Settle poll (mirrors lib/ga-launchd.sh load_launchd_jobs) — block until `label` is
# ABSENT from launchctl's domain, or a wall-clock ceiling elapses, closing the async
# `bootout` rc=5 race where an IMMEDIATE re-bootstrap hits a still-terminating job. bash
# 3.2-safe: a SECONDS-delta ceiling (an iteration count drifts when a probe blocks), awk
# for the TAB-delimited `launchctl list` $3 label column, sleep 0.2 keeps the poll
# responsive under the cap. A not-loaded label passes on the first iteration.
_update_launchd_settle() {
  local launchctl_bin="$1" label="$2"
  local started="${SECONDS}" ceiling="${GA_LAUNCHD_SETTLE_TIMEOUT_SECS:-10}"
  while [[ "$((SECONDS - started))" -lt "${ceiling}" ]]; do
    if ! "${launchctl_bin}" list 2>/dev/null | awk -v l="${label}" '$3 == l { found = 1 } END { exit found ? 0 : 1 }'; then
      break
    fi
    sleep 0.2
  done
}

# Emit the launchd job roster (one name per line) from the ga-env SoT (lib/ga-env.sh
# LAUNCHD_JOBS) — the SINGLE list every resident-daemon consumer must agree on (DF-31),
# not a second hardcoded copy. update.sh MUST NOT source ga-env.sh in-process: its
# readonly assignments would collide with update.sh's own globals and abort under set -e.
# So source it in an ISOLATED SUBSHELL (ga_init_env is pure assignments, no side effects)
# and print the array. The just-APPLIED ga-env.sh is read, so the roster reflects the new
# release. rc 1 (no output) when ga-env.sh is absent/unsourceable or the array is empty —
# the caller loud-WARNs and skips rather than silently reloading nothing.
update_launchd_jobs_from_ga_env() {
  local root ga_env
  root="$(update_ga_root)"
  ga_env="${root}/lib/ga-env.sh"
  [[ -f "${ga_env}" ]] || return 1
  (
    # shellcheck source=/dev/null
    source "${ga_env}" >/dev/null 2>&1 || exit 1
    ga_init_env "${root}" >/dev/null 2>&1 || exit 1
    # LAUNCHD_JOBS is assigned by ga_init_env in the dynamically-sourced ga-env.sh,
    # invisible to shellcheck's static scope.
    # shellcheck disable=SC2154
    [[ "${#LAUNCHD_JOBS[@]}" -gt 0 ]] || exit 1
    # shellcheck disable=SC2154
    printf '%s\n' "${LAUNCHD_JOBS[@]}"
  )
}

# Harness tamper report (lib/ga-doctor.sh → get_integrity_drift), logged and recorded for the
# session-start line. $1 = before (preflight: what this update is about to restore is on record) or
# after (the restored state, so the session line is current). Detection only: an unrunnable check is
# one log line and the update proceeds.
update_report_integrity() {
  local stage="$1" root report line count
  root="$(update_ga_root)"
  if [[ ! -f "${root}/lib/ga-core.sh" ]]; then
    update_log "integrity ${stage} update: skipped — ${root}/lib/ga-core.sh absent"
    return 0
  fi
  # GA-ABSORB[handled@the could-not-run line below]: a failed source or init is reported, never fatal
  report="$(update_run_ga_lib "${root}" get_integrity_drift 2>&1)" || report=""
  count="${report##*$'\n'}"
  if [[ ! "${count}" =~ ^[0-9]+$ ]]; then
    update_log "integrity ${stage} update: the check could not run — run 'glass-atrium doctor'"
    return 0
  fi
  while IFS= read -r line; do
    if [[ -n "${line}" && "${line}" != "${count}" ]]; then update_log "integrity ${stage} update: ${line#"${line%%[![:space:]]*}"}"; fi
  done <<<"${report%$'\n'*}"
  update_log "integrity ${stage} update: ${count} finding(s) (detection only — 'glass-atrium doctor' lists the current ones)"
}

# One install-lib function ($2, its arguments after it) from install root $1, rc 1 when the engine cannot
# load or the lib there has no such function. Isolated subshell for the reason
# update_launchd_jobs_from_ga_env gives: ga-env.sh's readonly globals must not reach this script.
# lib/ga-deps.sh is loaded where the root has it; lib/ga-core.sh does not source it.
update_run_ga_lib() (
  trap - ERR
  # shellcheck source=/dev/null
  source "${1}/lib/ga-core.sh" >/dev/null 2>&1 || exit 1
  if [[ -r "${1}/lib/ga-deps.sh" ]]; then
    # shellcheck source=/dev/null
    source "${1}/lib/ga-deps.sh" >/dev/null 2>&1 || exit 1
  fi
  ga_init_env "${1}" >/dev/null 2>&1 || exit 1
  declare -F "${2}" >/dev/null || exit 1
  "${@:2}"
)

# Owner-only PostgreSQL logins for existing installs: lib/ga-deps.sh ga_pg_harden restricts the brew cluster GA manages
# when it holds only GA databases (anything else gets the manual steps), keeping the old pg_hba.conf beside
# the new one. GA_SKIP_DB_SETUP or GA_PG_HARDEN=0 skips it. Never fails the update: a refusal or a failed
# restart is logged with its remedy ('glass-atrium pg-harden', 'glass-atrium doctor').
update_pg_harden() {
  local root out rc=0
  if [[ -n "${GA_SKIP_DB_SETUP:-}" || "${GA_PG_HARDEN:-1}" == "0" ]]; then
    update_log "postgres access: not checked (GA_SKIP_DB_SETUP or GA_PG_HARDEN=0 set) — 'glass-atrium doctor' reports it"
    return 0
  fi
  root="$(update_ga_root)"
  [[ -f "${root}/lib/ga-deps.sh" ]] || return 0
  out="$(update_run_ga_lib "${root}" ga_pg_harden 2>&1)" || rc=$?
  [[ -z "${out}" ]] || update_log "postgres access: ${out//$'\n'/ · }"
  if [[ "${rc}" -ne 0 ]]; then
    update_log "postgres access: WARN — the restriction did not complete (rc=${rc}); run '${root}/glass-atrium pg-harden', then '${root}/glass-atrium doctor'"
  fi
  return 0
}

# Re-sync an EXISTING pinned python environment (lib/ga-deps.sh, <runtime root>/venv) to the applied
# release's pins: a release that moves a pin leaves the environment holding the old versions, and an
# environment whose interpreter no longer runs gets rebuilt. Its own pip installs the pins from PyPI,
# stdin closed. An install with NO environment is left exactly as it is — packages in the user site
# keep working through the resolver's python3 fallback, and building an environment stays the
# install step's consented work ('glass-atrium bootstrap'). Never fails the update: the files are
# applied, and a failed re-sync is logged with its remedy while the old versions stay in use.
update_sync_python_env() {
  local root venv state rc=0
  root="$(update_ga_root)"
  [[ -f "${root}/lib/ga-deps.sh" && -r "${root}/scripts/lib/ga-python.sh" ]] || return 0
  venv="$(
    # shellcheck source=/dev/null
    source "${root}/scripts/lib/ga-python.sh" && ga_python_venv_dir
  )" || venv=""
  # no environment (the common case, and every install that predates it): nothing to load or probe
  if [[ -z "${venv}" || (! -e "${venv}" && ! -L "${venv}") ]]; then return 0; fi
  state="$(update_run_ga_lib "${root}" ga_python_env_state 2>/dev/null)" || state=""
  case "${state}" in
    venv-stale | venv-broken) ;;
    *) return 0 ;;
  esac
  update_log "python environment: does not hold the release's pinned versions (${state}) — re-syncing with its own pip from PyPI"
  update_ticker_start
  update_run_ga_lib "${root}" ga_python_env_install </dev/null || rc=$?
  update_ticker_stop
  if [[ "${rc}" -ne 0 ]]; then
    update_log "python environment: WARN — the re-sync did not complete (rc=${rc}; PyPI unreachable?); run '${root}/glass-atrium bootstrap' from a terminal, then '${root}/glass-atrium doctor'"
    return 0
  fi
  update_log "python environment: re-synced to the release's pins"
}

# Re-deploy + reload EVERY resident (already-loaded) com.glass-atrium.* launchd job whose
# deployed plist has DRIFTED from the freshly-rendered SoT, so a renderer / PATH /
# EnvironmentVariables fix from render-parity actually reaches the loaded definition.
# render-parity re-renders the plist FILES; this is the missing reload half for the
# NON-monitor daemons (the monitor is kickstart-refreshed by update_refresh_monitor_launchd).
# EVERY resident job must reload-on-drift, not just one: render-parity refreshes only the
# rendered FILES, so any job whose deployed plist is never re-copied + definition-reloaded
# runs indefinitely on stale EnvironmentVariables/PATH — a scheduled job re-execs its
# DEPLOYED plist each fire, so the rendered SoT alone never reaches it.
# Per job: probe `launchctl print` — NOT loaded → clean skip (review-first: an unloaded
# job stays the user's opt-in, never auto-bootstrapped); loaded + deployed==rendered →
# no reload (a scheduled job re-execs the current plist on its next fire; only a plist
# change needs a definition reload); loaded + drift → re-copy rendered → LaunchAgents,
# then bootout → settle-poll → bootstrap (mirrors load_launchd_jobs' rc=5 race handling).
# Best-effort + loud — a launchd hiccup WARNs the named job + remediation (never a silent
# `|| true`), but never aborts an already-applied update (the post-step contract).
update_refresh_resident_launchd() {
  local launchctl_bin uid domain rendered_dir agents_dir
  launchctl_bin="${ATRIUM_UPDATE_LAUNCHCTL:-launchctl}"
  if ! command -v "${launchctl_bin}" >/dev/null 2>&1; then
    update_log "post-step: launchctl not resolvable (${launchctl_bin}) — resident daemons need a manual reload"
    return 0
  fi
  uid="$(id -u)"
  domain="gui/${uid}"
  rendered_dir="$(update_rendered_launchd_dir)"
  agents_dir="$(update_launch_agents_dir)"

  # Resident daemon set = lib/ga-env.sh LAUNCHD_JOBS MINUS `monitor` (kickstart-
  # refreshed above), DERIVED from that SoT (DF-31) rather than re-hardcoded — a second
  # inlined list silently drifts from the ga-env roster. update.sh cannot source
  # ga-env.sh in-process (its readonly assignments collide with update.sh's own globals
  # + abort under set -e), so the roster is read in an ISOLATED SUBSHELL. A derivation
  # failure loud-WARNs + skips (best-effort post-step contract: never abort an applied
  # update). bash 3.2 + set -u: iterate a function-local array.
  local jobs=() job_raw
  while IFS= read -r job_raw; do
    [[ -n "${job_raw}" ]] || continue
    [[ "${job_raw}" == "monitor" ]] && continue
    jobs+=("${job_raw}")
  done < <(update_launchd_jobs_from_ga_env || true)
  if [[ "${#jobs[@]}" -eq 0 ]]; then
    update_log "WARN: could not derive the resident daemon roster from lib/ga-env.sh (LAUNCHD_JOBS) — resident daemons were NOT reloaded; reload them manually after this update"
    return 0
  fi

  local job label src dst
  for job in "${jobs[@]}"; do
    label="com.glass-atrium.${job}"
    src="${rendered_dir}/${label}.plist"
    dst="${agents_dir}/${label}.plist"

    # PROBE — only refresh a LOADED job; not loaded stays the user's opt-in load.
    if ! "${launchctl_bin}" print "${domain}/${label}" >/dev/null 2>&1; then
      update_log "post-step: ${label} NOT loaded — leaving user opt-in load untouched"
      continue
    fi
    # the render-parity SoT must exist to re-copy — a render gap warns, never aborts.
    if [[ ! -f "${src}" ]]; then
      update_log "WARN: rendered plist absent (${src}) — ${label} reload skipped"
      continue
    fi
    # DRIFT gate — an unchanged deployed plist needs no reload (cmp missing dst = drift).
    if cmp -s -- "${src}" "${dst}"; then
      update_log "post-step: ${label} deployed plist current — no reload"
      continue
    fi
    # STEP1 — stage the freshly-rendered plist into the launchd-canonical location. Guard
    # the mkdir so a create failure WARNs + skips the job rather than aborting — the
    # never-aborts contract must hold even called directly (not only via the caller's
    # `if ! update_post_step`, which disables set -e across the tree).
    if ! mkdir -p -- "${agents_dir}"; then
      update_log "WARN: failed to create ${agents_dir} — ${label} reload skipped"
      continue
    fi
    if ! cp -f -- "${src}" "${dst}"; then
      update_log "WARN: failed to stage ${label} plist (${src} -> ${dst}) — reload skipped"
      continue
    fi
    # STEP2 — idempotent reload: bootout, WAIT out the async unload (settle poll), then
    # bootstrap with a single transient retry. stdio hygiene — detach stdin/stdout/stderr
    # so no inherited fd reaches launchctl; the flow keys on EXIT CODE only.
    update_log "post-step: ${label} drifted — bootout + bootstrap ${domain}/${label}"
    "${launchctl_bin}" bootout "${domain}/${label}" </dev/null >/dev/null 2>&1 || true
    _update_launchd_settle "${launchctl_bin}" "${label}"
    if ! "${launchctl_bin}" bootstrap "${domain}" "${dst}" </dev/null >/dev/null 2>&1; then
      sleep 1
      "${launchctl_bin}" bootstrap "${domain}" "${dst}" </dev/null >/dev/null 2>&1 \
        || update_log "WARN: bootstrap failed — ${label} may need a manual reload"
    fi
  done
}

# The whole install-parity post-step, orchestrated. Heartbeats bracket the long
# build. Build failure is FATAL (returns 1 → job 'failed'); render + launchd refresh
# are best-effort. Returns 0 on success, 1 on build failure.
update_post_step() {
  update_heartbeat
  if ! update_build_monitor; then
    update_log "post-step: monitor build FAILED"
    return 1
  fi
  update_heartbeat
  update_render_parity
  update_reissue_remote_leaf
  update_refresh_monitor_launchd
  update_refresh_resident_launchd
  update_log "post-step: install-parity complete"
  return 0
}

# ---------------------------------------------------------------------------
# agents-bak restore + retention
# ---------------------------------------------------------------------------
#
# The E4 merge writes a per-run before-image copy of each touched agent md into
# <agents-bak base>/<cycle-id>/<name>.md.bak (git_txn_apply's capture). Restore
# reverses a bad update: given a <cycle-id>, copy each before-image back over the
# live agent file (atomic temp+rename). Prune drops before-image dirs older than
# 14 days at the start of every run so the sink cannot grow unbounded.

# The agents-bak BASE dir (holds the per-run <cycle-id> subdirs). The single source
# for the backup_base sink: the write side (update_merge_agent_editable_regions) and
# the read side (prune / restore) both derive the base through this one helper.
update_agents_bak_base() {
  local root="$1" real_agents
  if [[ -n "${AUTOAGENT_BACKUP_DIR:-}" ]]; then
    printf '%s\n' "${AUTOAGENT_BACKUP_DIR}"
    return 0
  fi
  real_agents="$(update_realpath "${root}/agents" 2>/dev/null || true)"
  printf '%s\n' "$(dirname -- "${real_agents:-${root}/agents}")/agents-bak"
}

# SECURITY: only ever rm a path that is clearly an agents-bak per-run subdir, so a
# mis-derived base can never let rm -rf escape onto an unrelated path.
_update_agents_bak_guard() {
  case "$1" in
    */agents-bak/*) return 0 ;;
    *) return 1 ;;
  esac
}

# Prune per-run before-image dirs older than the 14-day retention. Age via python3
# mtime (portable — NEVER the BSD/GNU-divergent stat / find -mtime). Best-effort.
update_prune_agents_bak() {
  local root base dir age_days newest="" retention="${ATRIUM_UPDATE_AGENTS_BAK_RETENTION_DAYS:-14}"
  root="$(update_ga_root)"
  base="$(update_agents_bak_base "${root}")"
  [[ -d "${base}" ]] || return 0
  # Newest-anchor protection (finding #12): find the newest per-run subdir by mtime
  # (bash `-nt`, no external stat — mirrors daemon-apply.sh prune_backup_retention)
  # and NEVER prune it, even when an idle install ages every dir past the retention.
  # It is the most-recent rollback anchor --restore-agents reads.
  for dir in "${base}"/*/; do
    [[ -d "${dir}" ]] || continue
    dir="${dir%/}"
    _update_agents_bak_guard "${dir}" || continue
    if [[ -z "${newest}" || "${dir}" -nt "${newest}" ]]; then
      newest="${dir}"
    fi
  done
  for dir in "${base}"/*/; do
    [[ -d "${dir}" ]] || continue
    dir="${dir%/}"
    _update_agents_bak_guard "${dir}" || continue
    [[ "${dir}" == "${newest}" ]] && continue # protect the newest rollback anchor
    age_days="$(
      python3 - "${dir}" <<'PY' 2>/dev/null || true
import os, sys, time
try:
    print(int((time.time() - os.stat(sys.argv[1]).st_mtime) // 86400))
except OSError:
    print(-1)
PY
    )"
    [[ "${age_days}" =~ ^[0-9]+$ ]] || continue
    [[ "${age_days}" -gt "${retention}" ]] || continue
    if ga_guard_path "${dir}"; then
      rm -rf -- "${dir:?}"
    else
      false
    fi || continue
    update_log "agents-bak: pruned aged snapshot (${age_days}d > ${retention}d): ${dir##*/}"
  done
}

# ---------------------------------------------------------------------------
# Per-cycle restore index — the target each before-image belongs to
# ---------------------------------------------------------------------------
#
# The before-image sink is ONE flat directory of <basename>.bak files, so the target
# an image belongs to is not recoverable from the sink itself: the restore rebuilt it
# from a directory convention, which holds only while every captured file sits
# directly under agents/. The index records the target the merge actually held, from
# the path the transaction publishes — so the shared transaction library needs no
# edit to supply it.

# Echo the per-cycle restore index path. Arg: $1 = cycle dir.
update_restore_index_path() {
  printf '%s\n' "$1/restore-index.tsv"
}

# Write the per-cycle restore index in ONE write. Args: $1 = cycle dir · $2 = the
# accumulated rows (<before-image basename> TAB <manifest-relative target>).
# Best-effort and LOUD: a failed write removes the partial file, leaving the cycle to
# the index-less fallback — the arm every cycle captured before this existed takes.
update_write_restore_index() {
  local cycle_dir="$1" rows="$2" index
  [[ -n "${rows}" && -d "${cycle_dir}" ]] || return 0
  index="$(update_restore_index_path "${cycle_dir}")"
  if ! printf '%s' "${rows}" >"${index}"; then
    update_log "WARN: restore index write failed for ${cycle_dir##*/} — --restore-agents falls back to the agents/ directory convention for this cycle"
    # GA-ABSORB[handled@the guard or rm stderr line]: a failed removal leaves the partial index and says so there
    update_delete_files "${index}" || true
  fi
}

# Echo the manifest-relative roster path a before-image basename belongs to, or
# nothing when no roster row owns that basename. The before-image sink is a single
# flat directory keyed by basename (git_txn captures `${target##*/}.bak`), so a
# roster image's own path is recoverable only by asking the roster declaration —
# which is what makes `scope-dev.md.bak` the roster's `scoped/scope-dev.md` rather
# than the `agents/scope-dev.md` the agents-only convention would invent. Arg: $1 =
# the image basename with its `.bak` suffix already stripped.
update_roster_path_for_image() {
  local name="$1" path
  while IFS= read -r path; do
    if [[ "${path##*/}" == "${name}" ]]; then
      printf '%s\n' "${path}"
      return 0
    fi
  done < <(spine_get_roster_paths)
  return 0
}

# Emit one `<before-image basename> TAB <manifest-relative target>` pair per
# before-image in a cycle dir, as the UNION of what the index names and what the
# directory holds: an indexed image pairs with its recorded target, every other
# image with the target its basename belongs to — a roster row for a roster
# basename, the agents/ convention for every other *.md.bak.
#
# UNION rather than index-first because the two sinks have different lifetimes: the
# cycle dir is keyed by date and version and is never cleared, while the index write
# truncates. A second run on the same day therefore leaves the earlier run's images in
# the dir named by no row, and an index-first read would restore only its own — the
# desync the reversal exists to prevent. It is also the one shape that covers a cycle
# whose index write FAILED, since that cycle keeps its images and loses its rows.
#
# An index-less cycle is the whole-directory case of the same rule, so it restores
# exactly as it did before the index existed. Arg: $1 = cycle dir.
update_restore_before_images() {
  local cycle_dir="$1" index bak name bak_name rel roster_path indexed=$'\n'
  index="$(update_restore_index_path "${cycle_dir}")"
  if [[ -f "${index}" ]]; then
    # A row missing either field names no pair, so it is dropped here and its image
    # left to the convention arm below — which reaches the image rather than losing it.
    while IFS=$'\t' read -r bak_name rel || [[ -n "${bak_name}" ]]; do
      [[ -n "${bak_name}" && -n "${rel}" ]] || continue
      printf '%s\t%s\n' "${bak_name}" "${rel}"
      indexed="${indexed}${bak_name}"$'\n'
    done <"${index}"
  fi
  # The glob is *.bak so a roster image the index lost is reached too — the three
  # non-.md roster paths (the registry, the injector, the styleref lib) leave
  # images no *.md.bak glob can see. The .base.bak siblings are skipped by suffix:
  # base snapshots are the reversal's own input, never restore targets.
  for bak in "${cycle_dir}"/*.bak; do
    [[ -e "${bak}" ]] || continue
    name="${bak##*/}"
    [[ "${name}" == *.base.bak ]] && continue
    # Whole-line membership through the newline anchors, mirroring `grep -qxF`: an
    # image the index already paired must not also take the convention target.
    [[ "${indexed}" == *$'\n'"${name}"$'\n'* ]] && continue
    roster_path="$(update_roster_path_for_image "${name%.bak}")"
    if [[ -n "${roster_path}" ]]; then
      printf '%s\t%s\n' "${name}" "${roster_path}"
    elif [[ "${name}" == *.md.bak ]]; then
      printf '%s\t%s\n' "${name}" "agents/${name%.bak}"
    fi
    # An image that is neither roster-owned nor markdown names no convention
    # target, so it is left for the index rather than guessed into agents/.
  done
}

# Reverse the base-content store entry for a just-restored agent (finding #9 part
# 4). A restore that reverts the live agent body WITHOUT reverting its base entry
# leaves the NEXT update's 3-way merge keyed on the wrong (release) base. A
# <name>.md.base.bak snapshot beside the live before-image (captured pre-advance in
# update_capture_base_content) → restore it atomically (temp+rename); its ABSENCE
# (the release created the FIRST base for this agent, or the capture-time snapshot
# failed) → DELETE the live base entry so load_base_text returns None and the next
# merge falls back to the deterministic gated 2-way present-both path (strictly
# safer than a poisoned diff3 base). A roster path's snapshot is taken in
# update_dispatch_roster_merge, which merges no path it could not snapshot: its
# absence there means the run found no entry, or an earlier updater, which took no
# roster snapshot, ran the cycle — nothing in the cycle tells the two apart.
# Args: $1 = a capture key — an agent `<name>.md` or a declared roster path · $2 =
# restore cycle dir · $3 = FLAT base-content store dir. rc 1 on a revert/delete
# failure — LOUD, never silent (the caller marks the whole restore failed).
#
# The store side resolves through update_base_entry_path, so a roster key reverses
# against its own namespace; the SNAPSHOT side stays basename-flat because the
# before-image sink is a single directory and a nested key would name a snapshot no
# writer can produce. An agent key holds no slash, so both compositions are
# unchanged for it.
update_restore_base_entry() {
  local name="$1" restore_dir="$2" store="$3" base_bak base_target next_merge
  base_bak="${restore_dir}/${name##*/}.base.bak"
  base_target="$(update_base_entry_path "${name}" "${store}")"
  if [[ -f "${base_bak}" ]]; then
    if spine_atomic_swap "${base_bak}" "${base_target}"; then
      update_log "reverted base-content store entry for ${name}"
    else
      update_log "WARN: base-content store revert FAILED for ${name}"
      return 1
    fi
  elif [[ -e "${base_target}" ]]; then
    next_merge='safe gated 2-way next merge'
    [[ "${base_target}" == "${store}/"* ]] \
      || next_merge="the next update takes the release's values and keeps every name only this install has"
    if update_delete_files "${base_target}"; then
      update_log "deleted base-content store entry for ${name} (no prior base snapshot → ${next_merge})"
    else
      update_log "WARN: base-content store delete FAILED for ${name}"
      return 1
    fi
  fi
  return 0
}

# Restore a <cycle-id> before-image set to the targets that cycle recorded, falling
# back to the agents/ convention for a cycle with no index. Serializes (writes live
# files) via the same apply-lock. Atomic per-file (temp+rename). Loud-fail (exit 10)
# on a bad cycle-id or missing snapshot dir. Prune runs first (retention). Each
# reverted live body ALSO reverses its base-content store entry (finding #9 part 4)
# so the next 3-way merge is not left keyed on the reverted-away release base.
update_restore_agents() {
  local cycle_id="${1:-}" root base restore_dir bak bak_name rel target real store count=0 fail=0
  [[ -n "${cycle_id}" ]] || update_die_code 10 "--restore-agents requires a <cycle-id>"
  # SECURITY: reject path separators / traversal in the operator-supplied cycle-id argument.
  case "${cycle_id}" in
    */* | *'..'*) update_die_code 10 "invalid cycle-id (no path separators): ${cycle_id}" ;;
    *) ;; # a plain <cycle_date>_update-<version>_<HHMMSS>_<pid> token — safe
  esac
  root="$(update_ga_root)"
  update_require_tools python3
  update_prune_agents_bak
  base="$(update_agents_bak_base "${root}")"
  restore_dir="${base}/${cycle_id}"
  [[ -d "${restore_dir}" ]] \
    || update_die_code 10 "no agents-bak snapshot for cycle-id '${cycle_id}' (${restore_dir})"
  # base-content store dir (same resolution the forward capture used) — the base
  # reversal target (finding #9 part 4).
  store="$(update_base_store_dir)"
  update_serialize_begin
  # Each pair names an image in this cycle dir and the target it belongs to — read
  # from the index, or synthesized from the agents/ convention for a cycle that
  # predates it. The base reversal takes the SAME recorded path as its capture key:
  # the store composer resolves a roster path to the roster sink and an agent path to
  # its flat basename entry, so this loop discriminates no namespace of its own.
  while IFS=$'\t' read -r bak_name rel; do
    [[ -n "${bak_name}" && -n "${rel}" ]] || continue
    # SECURITY: a recorded row is joined to the cycle dir and to the install root, so
    # a separator in the image name and traversal or an absolute form in the target
    # are rejected here — the same shape the cycle-id argument is rejected for.
    case "${bak_name}" in
      */* | *'..'*)
        update_log "WARN: restore index names an image outside the cycle dir — skipping: ${bak_name}"
        fail=1
        continue
        ;;
      *) ;;
    esac
    case "${rel}" in
      /* | *'..'*)
        update_log "WARN: restore index names a target outside the install root — skipping: ${rel}"
        fail=1
        continue
        ;;
      *) ;;
    esac
    # a link snapshot would itself land as the base entry; refused before the live write → file and entry stay a pair
    if [[ -L "${restore_dir}/${rel##*/}.base.bak" ]]; then
      update_log "WARN: agents-bak restore: ${rel} REFUSED (reason=image-symlink) — a restore image under ${restore_dir} is a symlink, not the captured copy"
      fail=1
      continue
    fi
    bak="${restore_dir}/${bak_name}"
    if [[ ! -f "${bak}" ]]; then
      update_log "WARN: restore index names a missing before-image: ${bak_name}"
      fail=1
      continue
    fi
    target="${root}/${rel}"
    real="$(update_realpath "${target}" 2>/dev/null || printf '%s\n' "${target}")"
    if cp -p -- "${bak}" "${real}.restore.$$" 2>/dev/null \
      && mv -f -- "${real}.restore.$$" "${real}" 2>/dev/null; then
      update_log "restored ${rel} from ${cycle_id} before-image"
      count=$((count + 1))
      # base reversal AFTER the live body reverted — keep base + live in lock-step
      # (a base revert without its live revert would desync the next merge anchor).
      update_restore_base_entry "${rel}" "${restore_dir}" "${store}" || fail=1
    else
      update_delete_files "${real}.restore.$$" || true # GA-ABSORB[handled@the WARN below]: the restore is already marked failed
      update_log "WARN: restore FAILED for ${rel}"
      fail=1
    fi
  done < <(update_restore_before_images "${restore_dir}")
  [[ "${count}" -gt 0 ]] \
    || update_die_code 10 "no before-images found in ${restore_dir}"
  update_log "agents-bak restore complete: ${count} file(s) from ${cycle_id}"
  [[ "${fail}" -eq 0 ]] \
    || update_die_code 10 "one or more agent restores failed (see WARN lines) — cycle-id ${cycle_id}"
}

# ---------------------------------------------------------------------------
# P3 — success finalizer
# ---------------------------------------------------------------------------

# Single success-path finalizer. On the applied or resumed path (did_apply=1) in headless mode
# run the install-parity post-step; in CLI mode run the monitor rebuild, the parity
# renders and the leaf reissue, never a restart. A build failure is exit 9 in both.
# Then mark the job completed (a CLI no-op).
# did_apply=0 (a no-op "already up to date" path) skips both (nothing was applied).
update_finalize_success() {
  local did_apply="${1:-0}"
  if [[ "${did_apply}" -eq 1 ]]; then
    if [[ "${_update_headless}" -eq 1 ]]; then
      if ! update_post_step; then
        update_die_monitor_build "install-parity post-step: monitor build failed"
      fi
    else
      update_build_monitor_cli
      update_render_parity
      update_reissue_remote_leaf
    fi
  fi
  update_job_complete
}

# Name what a running session keeps, when this update changed, added or retired a rule file the
# host loads at session start: the charter, or a rules/glass-atrium/ file without a `paths:` key.
# The replaced and the retired copy count too: a running session may hold that text.
update_report_session_rules() {
  local root path dir
  root="$(update_ga_root)"
  while IFS= read -r path; do
    [[ "${path}" == agents/GLASS_ATRIUM_GLOBAL_RULES.md || "${path}" == rules/glass-atrium/*.md ]] || continue
    for dir in "${root}" "${_update_snapshot:-${root}}" "${_update_removal_dest:-${root}}"; do
      [[ -f "${dir}/${path}" ]] || continue
      [[ -z "$(awk '/^---[[:space:]]*$/ { if (++fence == 2) exit; next } !fence { exit } /^paths:/ { print; exit }' \
        "${dir}/${path}")" ]] || continue
      update_log "A session that was running during this update keeps the rule text it loaded, and gives it to the subagents it starts, until it is compacted or started anew. A changed check in a hook it already uses applies at once."
      return 0
    done
  done <<<"${_update_apply_paths}"$'\n'"${_update_removal_moved:-}"
}

# CLI apply whose set touches monitor/ → rebuild, so the served bundle is not stale.
# The restart stays headless-only.
update_build_monitor_cli() {
  [[ $'\n'"${_update_apply_paths}" == *$'\n'monitor/* ]] || return 0
  if ! update_build_monitor; then
    update_die_monitor_build "monitor build failed"
  fi
  update_log "monitor not restarted by a CLI update — restart the monitor to load a server-side change"
}

# Exit 9 with the rebuild recovery; node_modules absent → the build cannot run until db-setup
# installs them, so the recovery leads with that. Args: $1 = what failed.
update_die_monitor_build() {
  local monitor_dir recovery
  monitor_dir="$(update_get_monitor_dir)"
  recovery="Fix the cause, then 'npm run build' in ${monitor_dir}"
  if [[ ! -d "${monitor_dir}/node_modules" ]]; then
    recovery="The monitor dependencies are not installed (${monitor_dir}/node_modules absent): run '$(update_ga_root)/glass-atrium db-setup' (npm ci, prisma generate, migrate deploy), then 'npm run build' in ${monitor_dir}"
  fi
  update_die_code 9 "$1 (see the npm output above) — update files APPLIED but the monitor was NOT restarted; a type error leaves the previous dist in place. ${recovery} before restarting the monitor"
}

# ---------------------------------------------------------------------------
# Orchestration
# ---------------------------------------------------------------------------

update_usage() {
  cat <<'USAGE'
glass-atrium update — apply the latest Glass Atrium release.

Usage:
  glass-atrium update                    download, verify and apply every changed file (CLI)
  glass-atrium update --headless         apply with update_job DB tracking + heartbeat + install-parity
                                         post-step (monitor rebuild + launchd refresh).
  glass-atrium update --restore-agents ID  restore agents/*.md from the agents-bak <ID> before-image.
  glass-atrium update --record-editable-reset --reason TEXT AGENT...
                                         record a request that the next update resets the named
                                         bodies' EDITABLE regions to the release (prints a preview).
  glass-atrium update --show-editable-reset    preview the pending reset request (no writes).
  glass-atrium update --cancel-editable-reset  move the pending reset request to cancelled/.
  glass-atrium update --restore-editable-reset ID [--allow-live-moved]
                                         restore the bodies reset request ID landed, and their base
                                         entries; a body edited since is refused without the flag.
  glass-atrium update --allow-downgrade  apply the release even when it is older than the installed
                                         version (also GA_ALLOW_DOWNGRADE=1; never with --headless).
  glass-atrium update --render-oneshot   render the decoupled one-shot launchd plist, print its path (no writes elsewhere).
  glass-atrium update --help             show this help

Flow: acquire the apply-lock → download + verify the
release → deterministic non-agent sync → agent
EDITABLE-region merge (E4) → capture the baseline → refresh the ~/.claude mirror
farm → reconcile settings.json hook bindings (wire-hooks). A CLI apply touching
monitor/ rebuilds the monitor but does not restart it. Headless additionally
tracks the core.update_job row and runs the install-parity post-step. No
path-pattern refusal holds a changed row back for manual review.

An update that stopped after its first file swap is finished by the next run:
every step after the swap runs again, even when no file differs any more.
USAGE
}

# Pricing-roster gate, after verify and before the swap: a release whose hooks/pricing.json has no
# row for a model id this install ran would have the cost hook price that id at a guessed rate.
# Reads the release-tree copy, hash-checked here: staging holds only changed paths, and the
# installed copy can carry rows the loader's self-refresh added that the release lacks.
# Only a verdict of unpriced ids refuses; no verdict (database unavailable, a loader that rejects
# a newer schema, a missing checker) warns and applies, so the gate never blocks on itself.
# $1 = extracted release dir · $2 = release manifest · $3 = install root.
update_check_pricing_roster() {
  local pricing="$1/hooks/pricing.json" manifest="$2" root="$3" checker unpriced rc=0
  # shellcheck disable=SC2310  # predicate in a condition by design — it logs its own skip
  update_is_verified_release_pricing "${pricing}" "${manifest}" || return 0
  if [[ -n "${GA_SKIP_DB_SETUP:-}" ]] || ! update_db_enabled; then
    update_log "WARN: pricing-roster check skipped — database opt-out (GA_SKIP_DB_SETUP, ATRIUM_UPDATE_DB=off or no psql); the release's pricing.json is unchecked against the model ids this install ran"
    return 0
  fi
  checker="${ATRIUM_UPDATE_PRICING_CHECK:-${_update_script_dir}/check-pricing-roster.sh}"
  unpriced="$("${checker}" "${pricing}")" || rc=$? # GA-ABSORB[handled@update_check_pricing_roster]: rc selects refuse or warn below
  case "${rc}" in
    0) update_log "pricing-roster check: every model id this install ran has a pricing row" ;;
    3) update_refuse_unpriced_models "${root}" "$(printf '%s' "${unpriced}" | tr '\n' ' ')" ;;
    *) update_log "WARN: pricing-roster check gave no verdict (rc=${rc}: database unavailable or the check could not run) — applying unchecked" ;;
  esac
}

# rc 0 when the release ships hooks/pricing.json at its manifest hash. A release without the file
# skips the gate (rc 1, logged); a copy off its hash is a corrupt download and ends the run.
update_is_verified_release_pricing() {
  local pricing="$1" manifest="$2" want got
  want="$(spine_get_manifest_hash "${manifest}" "hooks/pricing.json")"
  if [[ -z "${want}" || ! -f "${pricing}" ]]; then
    update_log "WARN: the release ships no hooks/pricing.json — pricing-roster check skipped"
    return 1
  fi
  got="$(spine_sha256_of "${pricing}")" || update_die "could not hash the release's hooks/pricing.json"
  [[ "${got}" == "${want}" ]] \
    || update_die "per-file hash verification failed for hooks/pricing.json (want=${want} got=${got}) — corrupt download, refusing to apply"
}

# Record the unpriced verdict in the run ledger (Precondition Loud-Fail's third leg), then refuse
# with exit 19 unless ATRIUM_UPDATE_ALLOW_UNPRICED applies past it. $1 = install root · $2 = ids.
update_refuse_unpriced_models() {
  local root="$1" ids="$2" outcome=refused dest
  [[ -z "${ATRIUM_UPDATE_ALLOW_UNPRICED:-}" ]] || outcome=allowed-by-override
  dest="$(update_declines_dir "${root}")"
  if mkdir -p -- "${dest}" \
    && printf '%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${outcome}" "${ids}" >>"${dest}/pricing-roster.log"; then
    update_log "  pricing-roster verdict recorded → ${dest}/pricing-roster.log"
  else
    update_log "WARN: could not persist the pricing-roster verdict (${dest}) — it is stderr-only"
  fi
  if [[ "${outcome}" != refused ]]; then
    update_log "WARN: ATRIUM_UPDATE_ALLOW_UNPRICED set — applying a release whose hooks/pricing.json has no row for: ${ids}"
    return 0
  fi
  update_job_fail "pricing-roster: no pricing row for ${ids} (exit=19)"
  update_die_code 19 "the release's hooks/pricing.json has no row for model id(s) this install ran: ${ids} — the cost hook would price them at a guessed rate; update once a release adds the rows, or apply anyway with ATRIUM_UPDATE_ALLOW_UNPRICED=1"
}

# Migration contract gate. Step 9 migrates while the old monitor server still runs and restarts it only
# afterwards, so a migration that drops or renames what that server reads leaves it failing those requests
# until the restart. Such a migration ships as the contract half of an expand → contract pair, the expand
# half in an earlier release (CONTRIBUTING.md → Database migrations); scripts/check-migration-contract.py
# reads the arriving migrations against the installed ones. $1 = staging dir (the verified copies) ·
# $2 = install root · $3 = the apply set file. No arriving migration → no check.
update_check_migration_contract() {
  local staging="$1" root="$2" apply_paths="$3" checker verdict rc=0
  local -a names=()
  local path name
  while IFS= read -r path; do
    name="${path#monitor/prisma/migrations/}"
    [[ "${name}" != "${path}" && "${name}" == */migration.sql && "${name%/migration.sql}" != */* ]] || continue
    names+=("${name%/migration.sql}")
  done <"${apply_paths}"
  [[ "${#names[@]}" -gt 0 ]] || return 0
  checker="${ATRIUM_UPDATE_MIGRATION_CHECK:-${_update_script_dir}/check-migration-contract.py}"
  verdict="$(python3 "${checker}" update "${staging}/monitor/prisma/migrations" "${root}/monitor/prisma/migrations" "${names[@]}")" || rc=$? # GA-ABSORB[handled@update_check_migration_contract]: rc selects pass, refuse or no-verdict below
  case "${rc}" in
    0)
      update_log "migration contract check: ${#names[@]} arriving migration(s), none drops or renames what the running server reads"
      return 0
      ;;
    3) ;;
    *) verdict="the check gave no verdict (rc=${rc}) — see its stderr above" ;;
  esac
  if [[ -n "${ATRIUM_UPDATE_ALLOW_DESTRUCTIVE_MIGRATION:-}" ]]; then
    update_log "WARN: ATRIUM_UPDATE_ALLOW_DESTRUCTIVE_MIGRATION set — applying past the migration contract check; the running monitor fails requests that read what is dropped until its restart:"
    update_log "  ${verdict//$'\n'/$'\n'  }"
    return 0
  fi
  update_log "migration contract check refused:"
  update_log "  ${verdict//$'\n'/$'\n'  }"
  update_job_fail "migration contract: a destructive migration without its expand half installed (exit=20)"
  update_die_code 20 "the release brings a migration that drops or renames what the running monitor reads, and its expand half is not installed — nothing was applied; update to the release that ships the expand half first, or stop the monitor and apply anyway with ATRIUM_UPDATE_ALLOW_DESTRUCTIVE_MIGRATION=1"
}

# ---------------------------------------------------------------------------
# In-flight apply marker — an interrupted update's remaining steps
# ---------------------------------------------------------------------------
#
# Present from before the first swap until the last post-apply step has run. It lists every path
# the unfinished applies set out to swap: a path already swapped no longer differs, so a retry
# reading its own change set alone would skip the npm ci or monitor build that path calls for.
# The list feeds those triggers only, never a write target. A rolled-back swap keeps the marker:
# spine_rollback carries on past a failed restore, and every post-apply step is idempotent.

# Echo the marker path, beside the baseline anchor (the file need not exist).
update_get_inflight_marker_path() {
  printf '%s\n' "$(spine_baseline_dir)/apply-in-flight.txt"
}

# Echo the paths of the unfinished applies; nothing when no apply is unfinished.
update_get_inflight_paths() {
  local marker
  marker="$(update_get_inflight_marker_path)"
  [[ -f "${marker}" ]] || return 0
  cat -- "${marker}"
}

# Add the newline-separated paths in $1 to the marker. A failed write ends the run before any
# swap: an interruption after it would leave nothing for the next run to find.
update_set_inflight_marker() {
  local marker staged="${_update_workdir}/inflight.paths"
  marker="$(update_get_inflight_marker_path)"
  if ! { mkdir -p -- "${marker%/*}" \
    && { update_get_inflight_paths && printf '%s\n' "$1"; } | LC_ALL=C sort -u >"${staged}" \
    && spine_atomic_swap "${staged}" "${marker}"; }; then
    update_die "could not write the in-flight marker ${marker} — nothing applied; make its directory writable and retry"
  fi
}

update_delete_inflight_marker() {
  local marker
  marker="$(update_get_inflight_marker_path)"
  update_delete_files "${marker}" \
    || update_log "WARN: could not remove the in-flight marker ${marker} — the next update repeats the post-apply steps"
}

# The committing callback for the non-agent sync: snapshot+swap the staged change
# set via the spine. Globals carry the paths, so the callback takes no arguments.
#
# Drops a `.commit-ok` FILE marker on a clean swap (finding #7). Its presence tells
# update_cleanup the swap committed cleanly (snapshot is safe to delete); its absence
# beside a non-empty snapshot means a failed or interrupted apply whose snapshot must
# be preserved. A file rather than a return value because the EXIT trap reads it on
# ANY exit path, including a signal that ends the run with no verdict to return.
update_commit_callback() {
  local rc=0
  printf '%s\n' "${_update_apply_paths}" \
    | spine_commit_staged "${_update_staging}" "$(update_ga_root)" "${_update_snapshot}" || rc=$?
  if [[ "${rc}" -eq 0 ]]; then
    if [[ -n "${_update_workdir}" && -d "${_update_workdir}" ]]; then
      : >"${_update_workdir}/.commit-ok"
    fi
    return 0
  fi
  # spine_commit_staged failed and rolled back the partial swap (finding #8).
  return 1
}

# Deploy-coverage detection half: name every manifest path claimed by NEITHER
# consumer. An unclaimed path is never staged, so it is never hash-verified, so
# the deploy reports success without having delivered it — the failure mode this
# names out loud instead of leaving silent. Detection only: an uncovered path is
# an authoring gap for an operator to close, never a reason to abort a release,
# so this always returns 0 and a scan failure is itself reported rather than
# absorbed. Arg: $1 = new-release manifest.
update_report_uncovered_paths() {
  local manifest="$1" uncovered path
  if ! uncovered="$(spine_find_uncovered_paths "${manifest}")"; then
    update_log "WARN: deploy-coverage scan FAILED for ${manifest} — coverage NOT verified this run"
    return 0
  fi
  [[ -n "${uncovered}" ]] || return 0
  update_log "WARN: deploy coverage gap — manifest path(s) claimed by NEITHER the agent merge nor the deterministic sync (they will NOT be delivered or hash-verified):"
  while IFS= read -r path; do
    [[ -n "${path}" ]] && update_log "  (uncovered, never synced) ${path}"
  done <<<"${uncovered}"
  # Explicit: a blank trailing line would leave the loop's status at 1, and a
  # detection helper must never be the thing that aborts a deploy under set -e.
  return 0
}

# ---------------------------------------------------------------------------
# Retirement sweep — the removal half of the amended Rule 1
# ---------------------------------------------------------------------------

# The Trash dir the sweep moves retired files into. ATRIUM_UPDATE_TRASH_DIR
# overrides it for hermetic tests; default ${HOME}/.Trash. rm is FORBIDDEN for
# source and config (File Deletion Policy), so every removal below is a move.
update_trash_dir() {
  printf '%s\n' "${ATRIUM_UPDATE_TRASH_DIR:-${HOME}/.Trash}"
}

# Move each selected path into the per-run Trash sink, preserving its relative path
# so one run's removals form a single recovery bundle. Reads the removal set + sink
# from globals (the same carrier pattern as update_commit_callback) and answers on
# two more: the moved set drives the mirror-link and hook-binding retirements, the
# un-moved set drives the record doctor reads.
#
# A failed move is one named WARN and the loop continues. The alternative — abort —
# would leave the run short of its mode enforcement, farm refresh and hook wiring,
# so one immovable file would cost the whole finalize rather than one row.
_update_removal_commit_callback() {
  local path src dest
  _update_removal_moved=""
  _update_removal_unmoved=""
  while IFS= read -r path; do
    [[ -n "${path}" ]] || continue
    src="${_update_removal_root}/${path}"
    # Already gone (concurrent sweep / manual delete) → nothing to move.
    [[ -e "${src}" ]] || continue
    dest="${_update_removal_dest}/${path}"
    if mkdir -p -- "$(dirname -- "${dest}")" && mv -f -- "${src}" "${dest}"; then
      update_log "retired file removed → Trash: ${path}"
      _update_removal_moved="${_update_removal_moved}${path}"$'\n'
    else
      update_log "WARN: retired file NOT moved — ${path} (mv into ${dest} failed)"
      _update_removal_unmoved="${_update_removal_unmoved}${path}"$'\n'
    fi
  done <<<"${_update_removal_paths}"
}

# Retire the ~/.claude facade link of a path the sweep just moved. Only the three
# mirrored roots carry per-file links; every other path returns before touching the
# facade. The -L guard is the whole safety of the step: a REAL file at the facade
# path is a user's own and is never this pass's to remove, and a link left pointing
# at the moved file is the dangling row the farm's own prune is opt-in about.
# Arg: $1 = manifest-relative path.
update_retire_mirror_link() {
  local path="$1" link
  case "${path}" in
    agents/* | rules/* | skills/*) ;;
    *) return 0 ;;
  esac
  link="$(farm_target_home)/${path}"
  [[ -L "${link}" ]] || return 0
  if update_delete_files "${link}"; then
    update_log "retired mirror link removed: ${link}"
  else
    update_log "WARN: retired mirror link NOT removed — ${link}"
  fi
}

# Retire the settings.json BINDINGS of any HOOK files the sweep just moved. A
# dropped hooks/<name> whose event->hook binding LINGERS still points at the absent
# file → the hook ERRORS when its event fires. wire_hooks only ADDS bindings, so the
# launcher's targeted `retire-hook-bindings` subcommand (a jq surgical per-basename
# removal) is invoked — through the SAME launcher-subprocess model as
# update_wire_hooks_post_apply (sourcing ga-core.sh in-process collides on readonly
# GA_ROOT + bare log()/die()). Best-effort + LOUD: a retire failure WARNs (the file
# is already removed; doctor's hook-binding check surfaces a dangling binding) and
# NEVER rolls back the applied sync. Args: $1 = MOVED paths (newline-separated) ·
# $2 = live install root.
update_retire_swept_hook_bindings() {
  local removed_paths="$1" root="$2" path launcher
  local basenames=()
  while IFS= read -r path; do
    [[ -n "${path}" ]] || continue
    # a BOUND hook is a TOP-LEVEL hooks/<basename> file — bindings key on the flat
    # basename, so hooks/lib/*, hooks/test/* etc. are never bound and are skipped.
    case "${path}" in
      hooks/*/*) continue ;; # nested (lib/test/…) — not a bound hook
      hooks/*) basenames+=("${path#hooks/}") ;;
      *) continue ;; # non-hook file
    esac
  done <<<"${removed_paths}"
  [[ "${#basenames[@]}" -gt 0 ]] || return 0
  launcher="${root}/glass-atrium"
  if [[ ! -x "${launcher}" ]]; then
    update_log "WARN: launcher missing (${launcher}) — could NOT retire the settings.json binding(s) for removed hook(s): ${basenames[*]}; run '${launcher} retire-hook-bindings ${basenames[*]}' after repairing the install"
    return 0
  fi
  # if-condition suppresses set -e; a launcher die/non-zero is a plain rc here (never
  # aborts the parent) → WARN, do not roll back the already-applied sync.
  if "${launcher}" retire-hook-bindings "${basenames[@]}"; then
    update_log "retired settings.json binding(s) for removed hook(s): ${basenames[*]}"
  else
    update_log "WARN: retire of settings.json binding(s) for removed hook(s) FAILED (${basenames[*]}) — the dropped hook file(s) were removed but a dangling binding may remain; run '${launcher} retire-hook-bindings ${basenames[*]}' manually"
  fi
}

# Drive the retirement sweep for a completed apply. Selection is the spine's
# retired-map predicate; the policy is here — the move into a per-run sink, the
# facade-link retirement, the hook-binding retirement, and the record a failed move
# leaves behind for doctor.
#
# The pass returns 0 on every path, including a selection failure and a failed move:
# residue is a reportable state, not a reason to strand a landed apply before its
# remaining finalize steps.
#
# Leftovers join the same removal set: members of the installed manifest the release
# neither ships nor retires (spine_find_leftover_files), so a tree applied over a newer
# install leaves nothing it never shipped.
#
# Args: $1 = new manifest · $2 = live install root · $3 = installed manifest, read before
# the apply (optional).
update_sweep_removed_files() {
  local manifest="$1" root="$2" installed="${3:-}"
  local removed leftover rows_file refusals_file row path ts record refused_record
  local removed_n=0 preserved_n=0 family_n=0 unmoved_n=0 refused_n=0
  record="$(spine_retired_unmoved_path)"
  refused_record="$(spine_retired_refused_path)"
  rows_file="$(mktemp -t glass-atrium-retired-rows.XXXXXX)"
  refusals_file="$(mktemp -t glass-atrium-retired-refusals.XXXXXX)"
  # The spine's named rows arrive on stderr so stdout stays the path list; they are
  # replayed through update_log so ONE prefix carries the whole pass, and counted
  # here so the summary row is derived from the rows rather than recomputed.
  if ! removed="$(spine_find_removed_files "${manifest}" "${root}" "${refusals_file}" 2>"${rows_file}")"; then
    update_log "WARN: retired selection failed — the retirement pass is skipped and any residue stays in place"
    if ga_guard_path "${rows_file}"; then rm -f -- "${rows_file:?}"; fi
    if ga_guard_path "${refusals_file}"; then rm -f -- "${refusals_file:?}"; fi
    return 0
  fi
  if leftover="$(spine_find_leftover_files "${installed}" "${manifest}" "${root}" "${refusals_file}" 2>>"${rows_file}")"; then
    if [[ -n "${leftover}" && -n "${removed}" ]]; then
      removed="${removed}"$'\n'"${leftover}"
    elif [[ -n "${leftover}" ]]; then
      removed="${leftover}"
    fi
  else
    update_log "WARN: installed manifest absent or unreadable — files an older release no longer ships stay in place"
  fi
  while IFS= read -r row; do
    [[ -n "${row}" ]] || continue
    update_log "${row#apply-spine: }"
    case "${row}" in
      *'user-modified, preserved'*) preserved_n=$((preserved_n + 1)) ;;
      *'family-excluded'*) family_n=$((family_n + 1)) ;;
      *) ;;
    esac
  done <"${rows_file}"
  if ga_guard_path "${rows_file}"; then rm -f -- "${rows_file:?}"; fi

  # A logged UNSAFE / MALFORMED row alone is never surfaced — a headless run's log is read
  # by nobody — so each refused key is counted and recorded for doctor from the spine's
  # structured refusal lines, never from the row wording.
  refused_n="$(($(wc -l <"${refusals_file}")))"
  # Rewritten each run, like the un-moved record: a release that fixed its map clears it.
  if [[ "${refused_n}" -gt 0 ]]; then
    mkdir -p -- "$(dirname -- "${refused_record}")"
    cat -- "${refusals_file}" >"${refused_record}"
    update_log "WARN: ${refused_n} retired manifest key(s) refused by the sweep (UNSAFE/MALFORMED, never moved) — recorded for doctor at ${refused_record}"
  else
    if ga_guard_path "${refused_record}"; then rm -f -- "${refused_record:?}"; fi
  fi
  if ga_guard_path "${refusals_file}"; then rm -f -- "${refusals_file:?}"; fi

  if [[ -n "${removed}" ]]; then
    # Per-run sink: a timestamped subdir so one run's removals form a single recovery
    # bundle and same-basename drops never collide.
    ts="$(date +%Y%m%d-%H%M%S)"
    _update_removal_root="${root}"
    _update_removal_dest="$(update_trash_dir)/glass-atrium-update-removed-${ts}_$$"
    _update_removal_paths="${removed}"
    _update_removal_commit_callback
    # grep -c prints 0 and exits 1 on no match, so the status is dropped rather than
    # the count (the `|| echo 0` form would append a SECOND zero to grep's own).
    removed_n="$(printf '%s' "${_update_removal_moved}" | grep -c . || true)"   # GA-ABSORB[benign]: zero match exits 1
    unmoved_n="$(printf '%s' "${_update_removal_unmoved}" | grep -c . || true)" # GA-ABSORB[benign]: zero match exits 1
    [[ -n "${removed_n}" ]] || removed_n=0
    [[ -n "${unmoved_n}" ]] || unmoved_n=0
    if [[ -n "${_update_removal_moved}" ]]; then
      while IFS= read -r path; do
        [[ -n "${path}" ]] || continue
        update_retire_mirror_link "${path}"
      done <<<"${_update_removal_moved}"
      # Only the MOVED set: a binding whose hook file is still present must stay.
      update_retire_swept_hook_bindings "${_update_removal_moved}" "${root}"
    fi
  fi

  if [[ "${unmoved_n}" -gt 0 ]]; then
    mkdir -p -- "$(dirname -- "${record}")"
    printf '%s' "${_update_removal_unmoved}" >"${record}"
    update_log "WARN: ${unmoved_n} retired file(s) left in place — recorded for doctor at ${record}"
  else
    # Rewritten each run, so a stale record from a previous run's failure must go the
    # moment the retry succeeds — otherwise doctor reports a residue that is gone.
    if ga_guard_path "${record}"; then rm -f -- "${record:?}"; fi
  fi
  update_log "retired sweep: removed=${removed_n} preserved=${preserved_n} family-skipped=${family_n} unmoved=${unmoved_n} refused=${refused_n}"
}

# Move the retired lesson store into a per-run Trash sink from the data root and the
# legacy pre-migration root (resolved as doctor's Tier-A leftover scan resolves it).
# Runtime data has no shipped hash, so the retired map can never select it. Every run
# re-checks, because an aggregator run that began before the apply may write it once
# more. Absent → no-op; a failed move is one named WARN, never fatal, like the sweep.
update_retire_lesson_store() {
  local data_dir src sink
  sink="$(update_trash_dir)/glass-atrium-update-retired-data-$(date +%Y%m%d-%H%M%S)_$$"
  for data_dir in "${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data" \
    "${GA_TARGET_HOME:-${HOME}/.claude}/data"; do
    src="${data_dir}/lessons.json"
    [[ -e "${src}" || -L "${src}" ]] || continue
    # Origin path kept under the sink → the two roots' same-named stores never collide.
    if mkdir -p -- "${sink}/${data_dir#/}" && mv -f -- "${src}" "${sink}/${data_dir#/}/"; then
      update_log "retired lesson store moved → Trash: ${src}"
    else
      update_log "WARN: retired lesson store NOT moved — ${src} (mv into ${sink} failed)"
    fi
  done
  return 0
}

# The merge → base-content-capture → retirement-sweep → lesson-store retirement →
# baseline-capture finalize sequence, shared by the main post-apply path and the
# already-up-to-date early return, which is how a drop-only release still sweeps.
# Two order constraints are
# load-bearing: update_capture_base_content reads the merge's own outcome ledger to
# decide which bodies may advance, so it runs after the merge and before
# update_capture_baseline advances the hash anchor — a base left at the OLD anchor
# re-conflicts an already-merged region on the next same-release run; and the sweep
# runs BETWEEN them, so a sweep that leaves residue behind never strands the merge
# ledger at the old base on its way to the retry.
# The merge step also emits the resolved-gap core.autoagent_proposals record, so this
# shared path — not the headless-only update_job section — is why an INTERACTIVE run
# reaches Postgres (boundary note at the top of the file).
# finding #9 (anchors advance for landed agent merges even on an agent-only
# update). Args: $1 = new-release tree · $2 = manifest · $3 = install root · $4 = installed
# manifest, read before the apply (optional).
update_finalize_merge_and_anchors() {
  local new_dir="$1" manifest="$2" root="$3" installed="${4:-}"
  # The whole span below sits between two stage-boundary ticks and can outlast the
  # stale cutoff on its own, so it runs under the timer instead.
  update_ticker_start
  update_merge_agent_editable_regions "${new_dir}" "${manifest}" "${root}"
  # Between the two: the roster dispatch shares the agent merge's outcome ledger and
  # its cycle dir, so it runs after the merge opens both and before the capture reads
  # the ledger and resets it.
  update_dispatch_roster_merge "${new_dir}" "${manifest}" "${root}"
  update_capture_base_content "${new_dir}"
  update_consume_editable_reset "${root}"
  update_sweep_removed_files "${manifest}" "${root}" "${installed}"
  update_retire_lesson_store
  update_capture_baseline "${manifest}"
  update_ticker_stop
}

# post-landing mode enforcement (D6 R1: apply-then-verify)
# Copy-path surfaces converging here: tar -xzf extract (update_fetch_release —
# archive modes), the spine's cp -p staging + atomic swap (deterministic sync),
# and the agent-merge _update_agent_apply copy. None ASSERTS the landed mode, so
# a mode-stripped bundle member updates silently inert (the FB-2 shipped-inert
# class). The modes map covers EVERY files[] entry, so a regular member absent on
# disk is an apply defect and is fatal, as is an existing file that cannot converge.
# Two rows are not fatal: a symlink row is skipped (its target reconciles on its own
# row), and a merge-claimed agents/<name>.md with no file on disk warns and is
# skipped, because the EDITABLE-region merge defers a release-only ADD to the
# agent_lifecycle ceremony and so leaves that row nothing to reconcile — dying on it
# would strand the run after the swap and before the version-of-record is persisted,
# and every later run would then die at the same row.
# A manifest without a modes map (pre-modes release) skips fail-open
# with one notice. (The launchd-plist staging cp -f is a scratch-dir copy, not a
# landing surface — out of scope here.)

# Echo the octal permission mode of a single file — BSD stat (macOS) first,
# GNU coreutils fallback (Linux CI parity). Exit codes cannot select the form:
# GNU `stat -f` is FILESYSTEM status and EXITS 0 printing garbage ("?p") for
# '%Lp', so each probe's OUTPUT is validated; both probes invalid is a loud
# failure (never a silent empty that explodes downstream in $((8#...)) math).
update_file_mode_octal() {
  local m
  m="$(stat -f '%Lp' "$1" 2>/dev/null || true)"
  if [[ ! "${m}" =~ ^[0-7]{3,4}$ ]]; then
    m="$(stat -c '%a' "$1" 2>/dev/null || true)"
  fi
  [[ "${m}" =~ ^[0-7]{3,4}$ ]] \
    || update_die "cannot read a valid octal mode for $1 (BSD/GNU stat probes both invalid)"
  printf '%s\n' "${m}"
}

update_enforce_manifest_modes() {
  local manifest="$1" root="$2" rel mode actual
  if ! jq -e '(.modes // empty) | type == "object"' -- "${manifest}" >/dev/null 2>&1; then
    update_log "manifest carries no modes map (pre-modes release) — mode enforcement skipped"
    return 0
  fi
  while IFS=$'\t' read -r rel mode; do
    [[ -n "${rel}" ]] || continue
    # a malformed map entry is an APPLY failure — loud by contract (D6 R1),
    # never a silent skip (the silent-inert class one level up)
    [[ "${mode}" =~ ^[0-7]{3,4}$ ]] \
      || update_die "manifest.modes[${rel}] is not a valid octal mode: '${mode}'"
    # A SYMLINK row has nothing of its own to reconcile, and reconciling it is
    # not merely useless but impossible: the gate above and `chmod` both FOLLOW
    # the link, while update_file_mode_octal's `stat -f '%Lp'` is BSD LSTAT and
    # reads the LINK's own mode — so the re-read can never move and the verify
    # below fired on EVERY run (deterministic deploy abort). The manifest entry
    # describes the TARGET (generate-manifest.sh probes with `stat -L`, i.e.
    # FOLLOW), and that target is itself a files[] member reconciled on its own
    # row, so skipping loses no coverage. Repairing THROUGH the alias instead
    # would log the delta against the link's path while chmod'ing a different
    # file — defeating the very delta-logging that keeps auto-repair from
    # masking an upstream mode-dropping bug (D6 R1). Regular files keep the
    # loud verify untouched.
    if [[ -L "${root}/${rel}" ]]; then
      update_log "mode row is a symlink (skipped, target reconciled on its own row): ${rel}"
      continue
    fi
    # Runs after finalize, so a symlinked directory component inside the root
    # is a per-key skip, never an abort of an already-landed apply.
    # shellcheck disable=SC2310  # predicate in a condition by design — verdict branched on
    if spine_is_escaping_write_target "${root}/${rel}" "${root}"; then
      update_log "WARN: mode target escapes the install root (skipped): $(printf '%q' "${rel}")"
      continue
    fi
    # Ordered after the symlink arm so a dangling link is skipped as a link row
    # rather than read as an absent file by a dereferencing test. A merge-claimed
    # agent body reaches the install through the EDITABLE-region merge, which has a
    # documented decline for it, so its absence is a report; every other row travels
    # the byte-swap, where absence means the apply did not land it. The claim is read
    # through the shared spine predicate, the same one the merge selects on.
    if [[ ! -f "${root}/${rel}" ]]; then
      # shellcheck disable=SC2310  # predicate in a condition by design — verdict branched on
      if spine_is_merge_claimed_path "${rel}"; then
        # The claim predicate covers the four roster rows as well as the agent
        # bodies, and an absent roster file is a failed roster install that no agent
        # ceremony can repair — so the remedy is named per direction, not once.
        if [[ "${rel}" == agents/*.md ]]; then
          update_log "WARN: mode target missing on disk (the agent merge declined this body; run the agent_lifecycle ceremony to install it): ${rel}"
        else
          update_log "WARN: mode target missing on disk (a merge-claimed roster row the roster install did not land — see the roster WARN above and re-run the update): ${rel}"
        fi
        continue
      fi
      update_die "mode target missing on disk: ${rel} (the release lists it, so the apply did not land it)"
    fi
    actual="$(update_file_mode_octal "${root}/${rel}")"
    [[ -n "${actual}" ]] || update_die "cannot read the on-disk mode of ${rel}"
    if [[ "$((8#${actual}))" -ne "$((8#${mode}))" ]]; then
      # applied deltas are logged so auto-repair cannot MASK an upstream
      # mode-dropping bug (D6 R1 mitigation)
      update_log "mode applied: ${rel} ${actual} -> ${mode}"
      chmod "${mode}" "${root}/${rel}" \
        || update_die "chmod ${mode} failed for ${rel}"
      actual="$(update_file_mode_octal "${root}/${rel}")"
      [[ "$((8#${actual}))" -eq "$((8#${mode}))" ]] \
        || update_die "post-apply mode mismatch for ${rel}: applied ${mode}, observed ${actual}"
    fi
  done < <(jq -r '(.modes // {}) | to_entries[] | "\(.key)\t\(.value)"' -- "${manifest}")
}

# Refuse the run unless every release path on stdin matches its manifest hash. The
# verified copies land in $3, never in the install. Args: $1 = new-release tree root ·
# $2 = manifest.json · $3 = staging dir.
update_verify_release_files() {
  spine_stage_and_verify "$1" "$2" "$3" \
    || update_die "per-file hash verification failed — corrupt download, refusing to apply"
}

update_run() {
  local root work dl_dir new_dir manifest staging snapshot baseline_manifest installed_manifest
  local changed claimed inflight apply_paths rc=0 name
  local orphan_removes
  root="$(update_ga_root)"
  # git is NOT required — requiring it would loud-fail the
  # git-less (no-.git) release install this updater serves.
  update_require_tools jq python3

  # Retention: prune agents-bak before-image snapshots older than 14 days at the
  # start of every run so the rollback sink cannot grow unbounded.
  update_prune_agents_bak

  # Step 1 — writer-serialization (apply lock; lock contention IS the
  # mid-apply-daemon signal, with stale-dead-holder reclaim).
  update_serialize_begin

  # Headless only: hold the launchd claude auth token for the merge stage's gap
  # arbiter alone (no-op interactively).
  update_headless_load_claude_auth

  # Step 1.5 — integrity preflight: report-only tamper record before the apply.
  update_report_integrity before

  # Step 2 — download + stage the latest release.
  work="$(mktemp -d -t glass-atrium-update.XXXXXX)"
  _update_workdir="${work}"
  dl_dir="${work}/download"
  new_dir="${work}/new"
  staging="${work}/staging"
  snapshot="${work}/snapshot"
  mkdir -p -- "${staging}" "${snapshot}"
  # Copied before any swap or persist: the leftover sweep compares the release with it.
  installed_manifest="${work}/installed-manifest.json"
  if [[ -f "${root}/manifest.json" ]]; then
    cp -p -- "${root}/manifest.json" "${installed_manifest}" || true # GA-ABSORB[handled@update_sweep_removed_files]: no copy → its absent-manifest WARN
  fi
  update_heartbeat
  update_fetch_release "${dl_dir}" "${new_dir}"
  manifest="${dl_dir}/manifest.json"
  # Containment precondition — exit 17 before any step that stages or swaps.
  update_require_contained_manifest_keys "${manifest}"
  # arm the agent-merge apply callback's post-copy mode re-apply (FB-2)
  _update_modes_manifest="${manifest}"
  # Record the resolved release version on the job row (INSERT used a placeholder).
  update_job_set_version "$(jq -r '.version // "unknown"' "${manifest}" 2>/dev/null || printf 'unknown')"
  # Downgrade guard — exit 21 ahead of every merge, the roster gate and the up-to-date return.
  update_refuse_downgrade "${_update_target_version}" "${root}"
  update_heartbeat

  # Step 2.2 — hash check of the files the two merges read, which Step 4 never stages. It
  # sits ahead of the reset validation and the roster gate because both already read them,
  # and ahead of the up-to-date return because that path merges too. The copies go to their
  # own dir: staging holds the byte-swap's set alone.
  claimed="$(spine_find_merge_claimed_files "${new_dir}" "${manifest}")" \
    || update_die "merge-claimed file selection failed (release manifest unreadable) — refusing to apply"
  update_verify_release_files "${new_dir}" "${manifest}" "${work}/merge-claimed" <<<"${claimed}"

  # Resolve the prior-vendor baseline manifest (the base@install anchor) so the
  # roster gate keys REMOVALS on vendor provenance, not the full local set — a
  # user-added agent (present locally but absent from any vendor release) must
  # NEVER false-block a content update. Absent baseline → empty → no removes
  # flagged (`|| true`: absence is a normal non-error result of the `get`).
  baseline_manifest="$(spine_get_baseline || true)"
  # Resolved once here so the agent stage answers the same provenance question the
  # gate below asks, off the same baseline.
  _update_prior_vendor_roster=$'\n'"$(update_roster_prior_vendor "${baseline_manifest}")"$'\n'

  # Step 2.4 — operator EDITABLE-reset validation: a malformed or already-consumed
  # request exits 16 here, before the roster gate and any swap.
  update_validate_editable_reset "${root}" "${new_dir}"

  # Step 2.5 — roster-migration gate (T20 / gate G8). A release that ADDS or
  # REMOVES a VENDOR agent must route through the agent_lifecycle human-pause
  # ceremony, never the silent deterministic sync — so refuse/defer BEFORE any
  # staging. A pure content edit to an existing agent (and a user-local-only agent)
  # is not a vendor roster change and passes through (agent md is handled by the E4
  # EDITABLE-region merge). The new-tree registry sits at the extracted bundle root
  # beside the manifest's agent files; the prior-vendor baseline scopes removals.
  update_roster_gate "${manifest}" "${new_dir}/agent-registry.json" "${root}" "${baseline_manifest}"

  # Step 2.5b — the REMOVE-direction orphan report (finding #16). The ADD direction
  # is guarded by the roster dispatch's withhold backstop instead, which reads the
  # create's own outcome and is gated by no override.
  if [[ -n "${ATRIUM_UPDATE_ALLOW_ROSTER:-}" ]]; then
    # The release dropped a vendor agent whose
    # USER-EDITABLE body still lingers on disk (no step of this flow removes a file
    # the release stopped shipping). Do NOT withhold the registry (the drop is
    # intended) and do NOT auto-remove the body — emit a loud WARN so the leftover is not silently masked.
    orphan_removes="$(update_roster_orphan_registry_removes "${manifest}" "${new_dir}/agent-registry.json" "${root}" "${baseline_manifest}")"
    if [[ -n "${orphan_removes}" ]]; then
      update_log "ATRIUM_UPDATE_ALLOW_ROSTER: WARN — the release DROPPED an agent whose body still lingers on disk (USER-EDITABLE, not auto-removed) — review for manual removal:"
      while IFS= read -r name; do
        [[ -n "${name}" ]] && update_log "  ${root}/agents/${name}.md (registry key gone; delete via the agent_lifecycle ceremony if the removal is intended)"
      done <<<"${orphan_removes}"
    fi
  fi

  # Step 2.6 — claude -p precondition (headless): BEFORE the merge stage, verify the
  # decoupled job env + the rendered monitor/one-shot plist PATH resolve the claude
  # binary — loud-fail exit 7 if not, so the merge cannot fail cryptically mid-flight.
  update_headless_verify_claude

  # Step 3 — spine-synced selection: every manifest row the merge claim does not
  # hold — so neither a top-level agents/<name>.md nor a declared roster row (the
  # charter is unclaimed → selected here).
  # A user-owned overlay, or the rendered config file, is out of this byte-swap
  # solely by carrying no manifest row — the manifest is generated from tracked
  # files, and that render output is git-ignored with only its template tracked.
  # Give such a file a row and it is swapped: no arm on this path withholds it.
  # The coverage scan runs first so an unclaimed path is named BEFORE the run
  # reports success without having delivered it.
  update_report_uncovered_paths "${manifest}"
  changed="$(spine_find_changed_files "${manifest}" "${root}")" \
    || update_die "change selection failed (manifest hash gap) — refusing to apply"
  inflight="$(update_get_inflight_paths)"
  if [[ -z "${changed}" && -z "${inflight}" ]]; then
    update_log "already up to date — no non-agent files changed"
    # Agent-only release path (finding #9): still advance the anchors for landed
    # merges (outcome-keyed), even with no non-agent content change.
    update_finalize_merge_and_anchors "${new_dir}" "${manifest}" "${root}" "${installed_manifest}"
    # post-landing mode enforcement (D6 R1) — agent merges may still have landed
    update_enforce_manifest_modes "${manifest}" "${root}"
    # Persist the new-version manifest even with no non-agent file change, so an
    # agent-only version bump advances the installed version-of-record and clears
    # the "update available" badge (DF-10) — the full-apply path persists via
    # update_refresh_mirror_farm, which this early return never reaches.
    update_persist_root_manifest "${manifest}" "${root}"
    update_report_integrity after
    update_finalize_success 0
    update_report_session_rules
    return 0
  fi
  if [[ -n "${changed}" ]]; then
    apply_paths="${work}/apply.paths"
    printf '%s\n' "${changed}" >"${apply_paths}"

    # Step 4 (verify) — per-file SHA-256 of every changed file == manifest
    # hashes[path], staged into the work dir. Loud-fail leaves the install untouched.
    update_heartbeat
    update_verify_release_files "${new_dir}" "${manifest}" "${staging}" <"${apply_paths}"

    # Step 4.5 — pricing-roster gate: exit 19 before the swap on a model id this install ran that
    # the release's pricing.json cannot price.
    update_check_pricing_roster "${new_dir}" "${manifest}" "${root}"

    # Step 4.6 — migration contract gate: exit 20 before the swap on an arriving migration that drops
    # or renames what the still-running old server reads, unless it is the contract half of a pair.
    update_check_migration_contract "${staging}" "${root}" "${apply_paths}"

    # Step 5 — deterministic snapshot+swap of every staged change.
    _update_apply_paths="$(cat "${apply_paths}")"
    _update_staging="${staging}"
    _update_snapshot="${snapshot}"
    update_set_inflight_marker "${changed}"
    update_heartbeat
    update_commit_callback || rc=$?
    case "${rc}" in
      0) update_log "non-agent sync applied" ;;
      *) update_die "apply failed — the spine rolled back the partial swap (no files changed)" ;;
    esac
  else
    update_log "no file differs, but an earlier update stopped before its last step — running the steps after the file swap"
  fi
  # The dependency and build steps judge by every unfinished path, not by this run's changes alone.
  _update_apply_paths="$(update_get_inflight_paths)"

  # Steps 5b/6 — agent EDITABLE-region merge (E4), then capture the applied manifest
  # as the base@install anchor + persist the new-release agent bodies into the
  # base-content store (T24 — real base TEXT for the next 3-way merge).
  update_finalize_merge_and_anchors "${new_dir}" "${manifest}" "${root}" "${installed_manifest}"

  # Step 6.5 — post-landing mode enforcement (D6 R1): every landing surface of
  # this run (spine sync, agent merges) has completed — converge on manifest.modes.
  update_enforce_manifest_modes "${manifest}" "${root}"

  # Step 7 — facade mirror-farm refresh (incident #58325): persist the new
  # manifest, then re-run the per-file symlink farm so every newly-shipped file
  # gains its ~/.claude mirror — in EVERY entry mode (interactive TTY, headless
  # launchd, web button), NOT only the headless post-step.
  update_refresh_mirror_farm "${manifest}"

  # Step 8 — reconcile settings.json hook BINDINGS to the just-applied release
  # (install-parity: run_install wires them via wire_hooks; the spine never
  # touches user-owned settings.json). Idempotent MERGE via the canonical
  # `glass-atrium wire-hooks` subcommand; a release that adds/changes a binding
  # gets it wired here instead of staying dormant until the next full install.
  # Runs AFTER the verified apply + farm refresh so the atomic-restore/rollback
  # contract is intact and the hook files the bindings point at already exist.
  update_wire_hooks_post_apply

  # Step 8.5 — refresh the monitor dependencies / Prisma client BEFORE migrate (so it runs
  # the CLI the release pins) and before the build — see update_install_monitor_deps.
  update_install_monitor_deps

  # Step 8.6 — re-sync an existing pinned python environment to the release's pins, before the
  # daemons restart onto it — see update_sync_python_env. Report-only on failure.
  update_sync_python_env

  # Step 9 — apply PENDING Prisma migrations. Position is load-bearing: AFTER the
  # verified file apply (so the new migration directories are on disk) and BEFORE
  # update_finalize_success rebuilds/restarts the monitor (so the restarted server
  # never runs over an older schema). Loud-fails with the named code 15 and leaves
  # the applied files in place — see update_migrate_deploy_post_apply.
  update_migrate_deploy_post_apply

  # Step 9.2 — restrict an existing install's PostgreSQL cluster to this user (peer socket only,
  # TCP off, socket 0700). Report-only on failure: the files are applied and the database works as before.
  update_pg_harden

  # Step 9.5 — record the restored state, so the session-start line stops showing the preflight count.
  update_report_integrity after

  # Headless success finalize: install-parity post-step (monitor rebuild + launchd
  # refresh) then mark the update_job row completed. Interactive mode rebuilds a
  # changed monitor and re-renders the env and plists, with no restart.
  update_finalize_success 1
  update_delete_inflight_marker
  update_log "update complete"
  update_report_session_rules
}

# Usage checks for the operator reset flags, once every argument is read (flag order is
# free). rc 1 after naming the violation; the caller prints usage and exits 2.
# $1 = mode, $2 = reason, $3 = reason given (0|1), $4 = agent names, $5 = allow-live-moved.
update_check_reset_argv() {
  local mode="$1" reason="$2" reason_given="$3" agent_names="$4" allow_moved="$5"
  if [[ -n "${agent_names}" && "${mode}" != 'record-editable-reset' ]]; then
    update_log "unknown argument: ${agent_names%%$'\n'*}"
    return 1
  fi
  if [[ "${reason_given}" -eq 1 && "${mode}" != 'record-editable-reset' ]]; then
    update_log "--reason is only valid with --record-editable-reset"
    return 1
  fi
  if [[ "${allow_moved}" -eq 1 && "${mode}" != 'restore-editable-reset' ]]; then
    update_log "--allow-live-moved is only valid with --restore-editable-reset"
    return 1
  fi
  case "${mode}" in
    *-editable-reset) ;;
    *) return 0 ;;
  esac
  if [[ "${_update_headless}" -eq 1 ]]; then
    update_log "--${mode} is operator-only and refused with --headless — nothing recorded or restored"
    return 1
  fi
  if [[ "${mode}" == 'record-editable-reset' ]]; then
    if [[ -z "${reason//[[:space:]]/}" ]]; then
      update_log "--record-editable-reset requires a non-empty --reason <text>"
      return 1
    fi
    if [[ -z "${agent_names}" ]]; then
      update_log "--record-editable-reset requires at least one <agent>"
      return 1
    fi
  fi
  return 0
}

# Settle the run's downgrade opt-in; the web Update button's run is headless and never holds it. rc 1 after
# naming a misplaced flag; the caller prints usage and exits 2. $1 = mode · $2 = flag given (0|1).
update_set_downgrade_opt_in() {
  local mode="$1" flag="$2"
  if [[ "${flag}" -eq 1 && "${mode}" != 'run' ]]; then
    update_log "--allow-downgrade is only valid with an update that applies a release"
    return 1
  fi
  if [[ "${_update_headless}" -eq 1 ]]; then
    [[ "${flag}" -eq 1 ]] || return 0
    update_log "--allow-downgrade is refused with --headless — nothing was changed"
    return 1
  fi
  if [[ "${flag}" -eq 1 || "${GA_ALLOW_DOWNGRADE:-}" == 1 ]]; then
    _update_allow_downgrade=1
  fi
}

update_main() {
  # Mode selection (entry-point invariance — CLI + web button both land here).
  # Default = the CLI apply; subflags select headless / restore / render-oneshot.
  local mode="run" restore_cycle="" arg
  local reset_reason="" reset_reason_given=0 reset_names="" reset_restore_id="" allow_live_moved=0
  local allow_downgrade=0
  while [[ $# -gt 0 ]]; do
    arg="$1"
    case "${arg}" in
      --record-editable-reset | --show-editable-reset | --cancel-editable-reset | --restore-editable-reset | --render-oneshot | --restore-agents)
        if [[ "${mode}" != 'run' ]]; then
          update_log "only one mode flag per run: ${arg} after --${mode}"
          update_usage >&2
          return 2
        fi
        ;;
      *) ;;
    esac
    case "${arg}" in
      -h | --help)
        update_usage
        return 0
        ;;
      --headless)
        _update_headless=1
        shift
        ;;
      --render-oneshot)
        mode="render-oneshot"
        shift
        ;;
      --restore-agents)
        mode="restore"
        if [[ $# -lt 2 ]]; then
          update_log "--restore-agents requires a <cycle-id>"
          update_usage >&2
          return 2
        fi
        restore_cycle="$2"
        shift 2
        ;;
      --record-editable-reset | --show-editable-reset | --cancel-editable-reset)
        mode="${arg#--}"
        shift
        ;;
      --restore-editable-reset)
        mode="${arg#--}"
        if [[ $# -lt 2 ]]; then
          update_log "--restore-editable-reset requires a <request-id>"
          update_usage >&2
          return 2
        fi
        reset_restore_id="$2"
        shift 2
        ;;
      --reason)
        if [[ $# -lt 2 ]]; then
          update_log "--reason requires a <text>"
          update_usage >&2
          return 2
        fi
        reset_reason="$2"
        reset_reason_given=1
        shift 2
        ;;
      --allow-live-moved)
        allow_live_moved=1
        shift
        ;;
      --allow-downgrade)
        allow_downgrade=1
        shift
        ;;
      --)
        shift
        break
        ;;
      -*)
        update_log "unknown argument: ${arg}"
        update_usage >&2
        return 2
        ;;
      *)
        reset_names="${reset_names}${arg}"$'\n'
        shift
        ;;
    esac
  done
  if ! update_check_reset_argv "${mode}" "${reset_reason}" "${reset_reason_given}" "${reset_names}" "${allow_live_moved}" \
    || ! update_set_downgrade_opt_in "${mode}" "${allow_downgrade}"; then
    update_usage >&2
    return 2
  fi

  # Register cleanup BEFORE any state is created so an early failure still unwinds.
  # A signal takes the re-raising handler rather than the bare cleanup (update_on_signal).
  trap update_cleanup EXIT
  trap 'update_on_signal INT 2' INT
  trap 'update_on_signal TERM 15' TERM
  # Headless only: open the update_job row (single-active enforced by the partial unique
  # index → exit 8 on a 2nd active). Ahead of the library load, the tool check and the lock,
  # so a stop at any of them closes the row failed.
  [[ "${mode}" != 'run' ]] || update_job_begin

  # Source the E3 spine libs (function-only, no side effects). Resolved relative
  # to THIS script's own location (scripts/ → repo scripts/lib), NOT GA_ROOT —
  # GA_ROOT names the install being UPDATED, which the test seam can redirect to a
  # sandbox, whereas the running updater's libs always sit beside it.
  # ATRIUM_UPDATE_LIB_DIR overrides for non-standard layouts.
  local script_dir lib_dir merge_lib_dir
  script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
  # Resolved running-script dir — the FIXED, request-independent anchor the headless
  # render-parity post-step resolves render-launchd-plists.sh / render-monitor-env.sh
  # from (SECURITY: never request-derived).
  _update_script_dir="${script_dir}"
  lib_dir="${ATRIUM_UPDATE_LIB_DIR:-${script_dir}/lib}"
  # The agent-merge module + the shared git_txn transaction live under autoagent/lib
  # (a sibling tree to scripts/lib), resolved beside the running updater the same
  # way; ATRIUM_UPDATE_MERGE_LIB_DIR overrides for non-standard layouts.
  merge_lib_dir="${ATRIUM_UPDATE_MERGE_LIB_DIR:-${script_dir}/../autoagent/lib}"
  _update_merge_lib_dir="${merge_lib_dir}"
  # bash 3.2 hands the EXIT trap status 0 when `source` finds no file: `false` seeds the
  # failure, so a broken install never ends in success.
  trap 'false || update_cleanup; exit 1' EXIT
  # shellcheck source=/dev/null
  source "${lib_dir}/atrium-config.sh"
  # The shared .apply-lock stale-reclaim guard — the SAME lib daemon-apply.sh
  # sources, so updater and daemon reclaim a crashed holder's lock identically
  # (a divergent reclaim between the two writers would be a race hazard). A static
  # source directive lets ShellCheck follow it and SEE apply_lock_acquired
  # assigned (silences SC2154, the same way the git-txn source below does).
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=./lib/apply-lock.sh
  source "${lib_dir}/apply-lock.sh"
  # shellcheck source=/dev/null
  source "${lib_dir}/apply-spine.sh"
  # Headless claude auth: a launchd job cannot use the GUI keychain, so the merge
  # stage's gap arbiter needs the 0600 token file's loader. Function-only source.
  # shellcheck source=/dev/null
  source "${lib_dir}/claude-auth-env.sh"
  # The facade mirror-farm refresh wrapper (incident #58325) — farm_refresh /
  # farm_prune_advisory, consumed post-apply by update_refresh_mirror_farm. Function-only source (static directive so
  # ShellCheck follows it under --external-sources, the apply-lock.sh idiom).
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=./lib/mirror-farm.sh
  source "${lib_dir}/mirror-farm.sh"
  # The agent-merge transaction lib. A static source directive (resolved relative
  # to this script's own dir) lets ShellCheck follow it under --external-sources
  # and SEE the GIT_TXN_* constants (silences SC2154 the way daemon-apply.sh does).
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=../autoagent/lib/git-txn.sh
  source "${merge_lib_dir}/git-txn.sh"
  # ga_guard_path, the gate on every delete in this file, arrives with the three libs above.
  trap update_cleanup EXIT

  case "${mode}" in
    restore) update_restore_agents "${restore_cycle}" ;;
    record-editable-reset) update_record_editable_reset "${reset_reason}" "${reset_names}" ;;
    show-editable-reset) update_show_editable_reset ;;
    cancel-editable-reset) update_cancel_editable_reset ;;
    restore-editable-reset) update_restore_editable_reset "${reset_restore_id}" "${allow_live_moved}" ;;
    render-oneshot) update_render_oneshot_plist ;;
    *) update_run ;;
  esac
}

# Execute only when run directly — sourcing (the bats suite) exposes the functions
# without running the orchestration.
if [[ "${BASH_SOURCE[0]:-}" == "${0}" ]]; then
  update_main "$@"
fi
