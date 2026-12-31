#!/usr/bin/env bash
# AutoAgent daemon — auto-apply stage.
#
# Patch source — backlog-draining selection (batch mode CLOSED until live trials):
#   PRIMARY: query the cross-cycle PG backlog
#       (core.autoagent_proposals WHERE approval_tier='auto'
#        AND classification='apply' AND pre_verify_passed=true
#        AND status='pending'), ORDER BY cycle_date ASC, id ASC
#       — oldest-first so stale rows drain before fresh ones.
#   FALLBACK: when psql is absent (dry-run / test isolation / no-DB host),
#       read today's JSON report and filter classification=="body-auto"
#       AND approval_tier=="auto" (the legacy today-only path).
# Each selected patch is applied to its agent file in `~/.claude/agents/`.
#
# Why backlog-drain over today-only: a today-only fixed-order slice broke after
# the apply cap — tail candidates were never reached, and the today-only dedup
# re-stranded the same tail rows every cycle → permanent tail starvation.
#
# Cap semantics: the per-run --limit safety throttle caps an OLDEST-FIRST PG
# selection. Each applied row transitions pending→applied and leaves the next
# cycle's pending set, so the cap rotates through the backlog across cycles —
# no row is permanently starved (idempotent status gate guarantees drainage).
#
# Approval tiers (auto + safety). Branch contract for this script:
#   - approval_tier == "auto"   → auto-applied here (single path below)
#   - approval_tier == "safety" → NOT auto-applied; marked status='pending' →
#                                 monitor surfaces under the #improvement safety
#                                 queue for explicit user approval (high-impact
#                                 actions: file deletion / chmod / TCC /
#                                 launchctl / git force-push / DROP TABLE /
#                                 frontmatter identity / GLOBAL_RULES weakening)
#   - approval_tier == ""       → reject (auto-rejected upstream, no row reaches
#                                 the apply stage)
#
# Each apply runs as a git-FREE file-copy transaction (lib/git-txn.sh): a
# before-image copy of the single target is captured into a per-proposal
# agents-bak backup dir BEFORE apply, and a verify failure atomically restores
# the target from that before-image. The persistent before-image is the
# post-hoc rollback anchor (one before-image = one patch); no VCS commit/revert.
#
# A JSONL log of applied patches is appended, under the data root that
# AUTOAGENT_REPORTS_DIR → GA_DATA_ROOT → $HOME resolves, to:
#     ~/.glass-atrium/data/daemon-reports/autoagent-applied-YYYY-MM-DD.jsonl
# A --dry-run writes its rows to the `.dryrun.jsonl` sibling in that same
# directory — a suffix every real applied-log reader's filename filter rejects.
#
# Idempotency: re-running on the same JSON skips patches whose
# (pattern_label, target_file) tuple already appears in today's applied log.
#
# Concurrency: a directory-based lock at
#     ~/.glass-atrium/data/daemon-reports/.apply-lock
# prevents two concurrent applies. The lock is auto-released on script exit
# via trap, even on SIGINT/SIGTERM.
#
# Usage:
#     daemon-apply.sh                 # batch mode: CLOSED until live trials —
#                                     # selects nothing, lands one closed row
#     daemon-apply.sh --dry-run       # simulate; log to the data root's
#                                     # .dryrun.jsonl, no agent file writes
#     daemon-apply.sh --limit 5       # OPTIONAL manual cap for ad-hoc operator
#                                     # use; 0 (default) = unbounded process-all
#     daemon-apply.sh --report PATH   # explicit JSON path (fallback / testing)
#     daemon-apply.sh --agents-dir P  # explicit agents repo (testing)
#     daemon-apply.sh --actor TOKEN   # who to record as the mover of the rows
#                                     # this run flips (default: the machine
#                                     # token); the operator approve route
#                                     # passes its own, with the one-use record
#                                     # that backs it. See "Review actor" below.
#     daemon-apply.sh --proposal-id N # apply EXACTLY proposal N (single mode);
#                                     # see "Single-proposal mode" below
#     daemon-apply.sh --proposal-id N --auto-regen
#                                     # single mode + regen-on-accept: if the
#                                     # apply hits the stale/needs_regen path,
#                                     # regenerate the diff via daemon_cycle.py,
#                                     # re-validate, and re-apply if valid (see
#                                     # "Auto-regen mode" below). No-op without
#                                     # --proposal-id (batch path never auto-regens).
#
# Single-proposal mode (operator approval and graduation):
#   --proposal-id N applies EXACTLY one proposal (id=N) instead of the batch
#   backlog. Two callers: a user button-click in the monitor #improvement UI
#   (POST /api/improvement/:id/approve shells out to this as monitor-user), and
#   the cycle's graduation of a won live trial (the machine actor).
#   The click IS the human-in-the-loop decision, so for monitor-user alone this
#   path BYPASSES the auto-tier gate; it bypasses the pre_verify_passed gate for
#   every actor. Any other actor (the machine default, graduation) applies an
#   `auto` row only; a non-auto row is refused (exit 28), so a safety/user-tier
#   proposal lands only through the click. A proposal a live trial pre-registered
#   is not the click's to apply: its trial's decision state picks the actor (exit 27).
#   An `auto` row no live trial pre-registered is the click's alone: any other
#   actor is refused (exit 27), so the machine actor applies a won trial's row only.
#   Selection: id=N only; the shell then branches on the row's status, the record
#   table, its live trial's decision state, its approval tier and its generation
#   outcome (exits 21/19/23/8/25/27/28/20 below).
#   Reuses the SAME apply_diff + update_db_status path.
#
# Review actor — the reviewed_at/reviewed_by contract and the closed token set are
# declared at monitor/prisma/schema.prisma -> AutoagentProposal:
#   This script stamps two tokens of that set, one per arm. The apply flip IS a
#   verdict, so it writes the actor AND the instant; the stale drain terminates a
#   fossil nobody adjudicated, so it writes the actor alone. --actor overrides the
#   flip token only (the operator approve route passes `monitor-user`) and is
#   checked against the flip-eligible set HERE, in the shell: the psql binding
#   makes a wrong token injection-safe, not correct.
#
# Auto-regen mode (regen-on-accept path):
#   --auto-regen modifies --proposal-id N ONLY when the normal single-mode apply
#   would otherwise exit 9 (the stale/needs_regen path: apply_diff rc 3 left the
#   row pending because the stored diff no longer lands on the current file —
#   the user-reported "nothing happened" symptom). Instead of exit 9, the script:
#     1. runs `python3 daemon_cycle.py --regenerate-stale --proposal-id N`
#        (--dry-run is passed through), parsing the ONE stdout JSON object
#        {proposal_id, action, preverify_passed, preverify_axes:{C1..C4}, reason}.
#     2. branches on action:
#        - regenerated     → daemon_cycle UPDATEd proposed_diff with a fresh
#                            validity-gated landable diff; the row is still
#                            pending → RE-SELECT from PG + RE-ATTEMPT the apply
#                            (apply_patch_rows). lands → exit 10 · still won't
#                            land → exit 11.
#        - already_applied → the change is already in the file (no diff); mark
#                            the row applied via the existing PG status-flip path
#                            (no bytes to land) → exit 12.
#        - invalid         → re-derived but 4-axis pre-verify FAILED; leave
#                            pending, surface failing axes (loud-fail) → exit 13.
#        - unrecoverable   → no landable diff (or daemon_cycle error); leave
#                            pending → exit 14.
#   WITHOUT --auto-regen (default / every batch path) the stale path is UNCHANGED
#   (exit 9, row pending). --auto-regen is a no-op without --proposal-id (an
#   explicit FATAL: the batch backlog NEVER auto-regens, by design).
#
# Exit codes:
#     0 — success (batch: drained/empty-backlog/absent report · single: proposal applied)
#     2 — argument / config error
#     3 — required tool missing (a PATH tool, or the interpreter resolver scripts/lib/ga-python.sh)
#     4 — lock contention (another apply already running)
#     5 — apply-lock lib missing / source failed (FATAL: the shared
#         stale-reclaim helper is absent — writers cannot be serialized), or
#         lib/git-txn.sh failed to load (its shared path guard is absent)
#     6 — DB status transition failed on a backlog/single-sourced patch
#         (loud-fail: an apply counts only once its status is updated). One abort row
#         lands (reason status_update_failed); the next run undoes the apply (see 31),
#         but text that was already in the file (--auto-regen, already_applied) stays
#     7 — backlog anomaly: eligible-pending count exceeds ANOMALY_THRESHOLD
#         (loud-fail tripwire — a proposal-generation bug must NOT trigger a
#         runaway mass-apply; nothing is applied, operator must investigate)
#     8 — --proposal-id: already TERMINAL (status applied/rejected/approved/
#         reverted/unadjudicated). No-op, idempotent: nothing changed. Scriptable "nothing
#         to do" signal.
#     9 — --proposal-id: apply FAILED (diff rejected by git apply --recount →
#         needs_regen; row left pending). Scriptable "could not apply".
#
# --auto-regen exit codes (regen-on-accept; --proposal-id + --auto-regen
# ONLY — orchestration of daemon_cycle.py --regenerate-stale on the stale path).
# Without --auto-regen the stale/needs_regen path keeps emitting exit 9 above;
# WITH it, the exit-9 case is replaced by one of these per the regen verdict.
# Codes 10-14 do NOT collide with the 0/2/3/4/5/6/7/8/9 map above:
#     10 — regenerated + RE-APPLIED: daemon_cycle regenerated a fresh validity-
#          gated diff (action=regenerated, preverify PASS) AND the re-attempt
#          landed it → row flipped applied (git-free before-image transaction).
#     11 — regenerated but STILL won't land: fresh diff produced + re-attempt
#          again hit needs_regen/error → row left pending (regen-still-failed).
#     12 — already_applied: the change is already present in the file (no diff
#          to land) → row marked applied via the PG status-flip path, no bytes
#          written (the change landed on an earlier cycle). Scriptable "already there".
#     13 — invalid: daemon_cycle re-derived a diff but the 4-axis pre-verify
#          FAILED (action=invalid) → row left pending, failing axes logged.
#     14 — unrecoverable: no landable diff after re-derive (action=unrecoverable)
#          OR daemon_cycle itself errored → row left pending.
#
# Stale-drain exit code (bounded-retry → terminal-drain of a stale/
# needs_regen fossil; see mark_stale_attempt + STALE_DRAIN_THRESHOLD):
#     15 — backlog/single stale-drain counter UPDATE failed (psql error on the
#          enforce=1 path). Loud-fail rather than swallow, since a swallowed
#          counter failure keeps the fossil re-selecting every cycle (the exact
#          condition the stale-drain fixes). Does NOT collide with 0/2-14.
#
# Test-suite preflight exit code (verify_test_harness — loud-fail BEFORE the
# lock, so the daemon never mutates a harness it cannot verify):
#     16 — test-suite preflight failed. ONE abort semantic for four causes,
#          named distinctly on stderr: (a) a test root is absent (the
#          install carries no executable tests); (b) a suite prerequisite
#          (bats / GNU parallel) is absent; (c) the suite ran and exited
#          non-zero (a RED suite, distinct from absence); (d) the runner
#          gave no verdict (it exited the reserved BATS_RUNNER_TOOLCHAIN_RC:
#          an unusable toolchain, no heavy slot in time, or a run whose own
#          status was lost; distinct from the RED suite of (c)). Bypassed by
#          AUTOAGENT_ALLOW_UNVERIFIED=1 (operator override, logged), exempted
#          under --dry-run, and skipped when AUTOAGENT_PREFLIGHT_ACTIVE=1 (the
#          re-entry sentinel the green-suite run exports so nested daemon-apply
#          calls do not recurse). Root presence (a) runs on BOTH the batch and
#          single-proposal paths; the heavy green-suite run (b/c/d) runs on every
#          path that can write an agent file with no human watching — the unattended
#          single-proposal graduation (--proposal-id under the default actor), and
#          the batch/cron drain once batch mode reopens. Closed batch mode selects
#          nothing and writes nothing, so it leaves before the run (is_batch_closed).
#          The operator approve (--proposal-id --actor monitor-user) is exempt.
#          Does NOT collide with 0/2-15.
#
# Parked-pattern guard exit codes (set_parked_verdict — daemon_cycle.py
# --parked-pattern-guard judges the selected backlog/single rows at the head of
# EVERY drain, the --auto-regen re-attempt included; report rows carry no
# proposal id, so that source is announced on stderr, never guarded):
#     17 — the guard gave no verdict: the mode exited non-zero, printed nothing
#          (e.g. the update-pause gate's clean exit), or printed anything but one
#          verdict line. Nothing is applied; stderr names the python3 interpreter
#          and an abort row lands in the applied log. Not the bats runner's
#          reserved toolchain rc (also 17), which this script maps to 16.
#     18 — --proposal-id: REFUSED — every pattern row covering the proposal is
#          terminal (rejected/applied). Nothing applied and the row is left as it
#          was (a refusal is not a human rejection); stderr names the parked rows.
#          Batch rows in that state are skipped instead, and the live batch has
#          the guard transition them to rejected. Does NOT collide with 0/2-16.
#
# Patch-source read exit codes. Single path: select_single_proposal, then
# assert_generation_outcome after the parked guard, checked in the order
# 21 → 19 → 23 → 8 → 25 → 27 → 28 → 17/18 → 20 so the most specific answer wins. Batch path: the
# source read itself (21 backlog · 23 backlog row · 22 report), before any row is
# judged — a source that could not be read never lands the zero-eligible heartbeat:
#     19 — --proposal-id: no proposal with that id. No-op.
#     20 — --proposal-id: REFUSED — the stored generation outcome (haiku_status)
#          is not ok-prefixed (skipped / error / NULL), so the diff was never
#          quality-screened. Nothing applied, row left as it was; Reject is the
#          way out, AUTOAGENT_ALLOW_HAIKU_SKIP=1 the operator override (loud WARN).
#     21 — the proposal query FAILED. --proposal-id: the lookup errored. Batch: the
#          backlog query errored, and one abort row lands (reason
#          proposal_query_failed); only reachable with psql present and no
#          --dry-run. Infra failure, never read as not-found, an empty backlog or a
#          no-op; nothing applied.
#     22 — report source: the report exists but is unreadable — not JSON, not an
#          object, its patches field is not a list of objects, nested too deeply to
#          decode, a path that cannot be opened or read, or a non-regular path
#          (directory, dangling link, FIFO) — so it is never read as zero patches.
#          Nothing applied; one abort row lands (reason report_unreadable). Only a
#          report ABSENT from the filesystem stays exit 0. Only reachable on the
#          report fallback (psql absent, or --dry-run). Does NOT collide with 0/2-21.
#     23 — a proposal ROW is unreadable: the query answered, but a row did not
#          reassemble (wrong field count, a field that is not base64 UTF-8, or —
#          --proposal-id — a row carrying another id). Stored data or a
#          producer/reader grammar mismatch, not a DB outage, so a retry changes
#          nothing. Checked before the status branch, so an unreadable row is never
#          judged terminal. Nothing applied; batch lands one abort row (reason
#          proposal_row_unreadable). Does NOT collide with 0/2-22.
#
# Review-actor exit code (assert_review_actor — see "Review actor" above):
#     24 — --actor named a token outside the flip-eligible set. Refused BEFORE
#          the lock and before any statement, so nothing is applied and no row is
#          stamped: a row filed under the wrong mover is worse than one filed
#          under none, and a silent fall back to the machine default would file
#          an operator's approval as the daemon's. Does NOT collide with 0/2-23.
#
# Apply-record exit codes (core.autoagent_apply_records — the queryable copy of the landed record the
# applied JSONL row carries; backlog and single sources only, never a dry run or the report fallback):
#     25 — the record table could not be confirmed present: the probe answered anything but `t` (the
#          monitor migration has not run) or the probe itself failed. Checked BEFORE the first apply,
#          so nothing is applied and no row moves; one abort row lands (reason
#          apply_record_table_unconfirmed). --proposal-id: checked ahead of the live-trial read (27),
#          whose table migrates after this one, so an un-migrated install answers 25.
#          Does NOT collide with 0/2-24.
#     26 — a landed apply's database record was NOT written: the INSERT failed, or a whole-file digest
#          or the landed diff could not be computed. Raised AFTER the bytes landed and the row flipped
#          applied, so the row cannot be re-applied, and its JSONL applied row holds the record. The
#          drain stops at that row; one abort row lands (reason apply_record_failed).
#          Does NOT collide with 0/2-25.
#
# Live-trial exit code (assert_trial_decision_state — every --proposal-id selection, a dry run and the
# --auto-regen re-select included):
#     27 — --proposal-id: REFUSED on the decision state of the live trial that pre-registered the
#          proposal, the leg named on stderr. open (no decision row) and decided without a win refuse
#          every actor; won refuses every actor but the machine one, the cycle's graduation, whose
#          call has to name the row it verified (29). No live
#          pre-registration at all: an `auto` row is refused to every actor but monitor-user (the
#          machine actor applies a won trial's row only); monitor-user applies it as its click, and
#          a non-auto row is left to the tier gate (28). A state read that fails or answers anything
#          but one state line exits 27 too, never read as "no trial". Nothing applied, row left as
#          it was. Does NOT collide with 0/2-26.
#
# Approval-tier exit code (assert_approval_tier — every --proposal-id selection, a dry run and the
# --auto-regen re-select included):
#     28 — --proposal-id: REFUSED on the row's approval tier. A non-auto tier applies for monitor-user
#          alone (the click is the safety gate's human decision); every other actor, the machine
#          default and graduation included, is refused. An empty tier field (an unreadable lookup)
#          refuses every actor. Checked after the live-trial read (a non-auto row is never
#          pre-registered, and the no-trial leg of 27 judges `auto` rows only, so 27 and 28 never
#          compete on a real row) and ahead of the parked guard,
#          so a refused leg makes no psycopg connect. Nothing applied, row left as it was.
#          Does NOT collide with 0/2-27.
#
# Graduation-expectation exit code (--expect-diff-sha256 / --expect-text-sha256, which the cycle's
# graduation passes after verifying the trial's sealed rows):
#     29 — --proposal-id: REFUSED because the row read here is not the one graduation verified: its
#          stored diff hashes to another value, its trial's canary text hash differs, or no live trial
#          names it now. A machine-actor call on a won trial that passes no expectation is refused
#          here too: a won answer alone lands nothing. And the won trial's own rows have to verify
#          here (assert_won_trial_seal): its pre-registration and its win under the daemon key
#          (autoagent/lib/daemon_signing.py verify-win), the trial key the proposal's own, the
#          sealed diff and text hashes the ones this call names, and the sealed agent and target
#          the ones this row holds (assert_sealed_row). The expectation flags are the caller's
#          word; the seals are what this check rests on, and they verify under the key of the data
#          root this call runs under. So it refuses rows rewritten or forged without that key; it
#          is no boundary against a process that runs as the owner and chooses this script's
#          environment, the data root included.
#          Nothing applied, row left as it was. Does NOT collide with 0/2-28.
#
# Approve-token exit code (assert_approve_token — every run as monitor-user, a dry run included):
#     30 — --actor monitor-user: REFUSED because the run is not backed by the monitor's one-use
#          approve record for this proposal: no --proposal-id, no value in AUTOAGENT_APPROVE_TOKEN, no
#          record under the data root for that value, a record older than its window, one that names
#          another proposal, or one already taken. Checked BEFORE the lock and before any statement.
#          Nothing applied, row left as it was. Does NOT collide with 0/2-29.
#
# Unfinished-apply exit code (repair_or_exit — at the start of every run but a dry run, the closed batch
# run included, and once more when a failed write left the target changed):
#     31 — an apply that was cut off could not be settled: its journal does not read, the status of
#          its proposal cannot be read, the target was changed after it, its before-image is missing
#          or changed, putting the before-image back failed (now, or in the run that wrote it), the
#          row of an apply that had landed could not be added to the applied log, or the journal could
#          not be removed. Nothing is applied; stderr names the cause and what to do, and one abort row
#          lands (reason apply_unfinished). An apply that can be undone is, with one stderr line, and the
#          run goes on. Does NOT collide with 0/2-30.

set -Eeuo pipefail
IFS=$'\n\t'

# -- Required tooling ------------------------------------------------------
# Hoisted ABOVE the self-path resolution below: ga_realpath's first call is the
# SCRIPT_DIR assignment, so a missing python3 must die as the friendly exit-3
# FATAL here, not as a raw set -e command-substitution error mid-assignment.

for tool in git python3 jq; do
    # jq is preferred for robust JSON; fall back to python if missing.
    if ! command -v "${tool}" >/dev/null 2>&1; then
        if [[ "${tool}" == "jq" ]]; then
            continue # jq optional — python fallback below
        fi
        printf '[daemon-apply] FATAL: %s not found on PATH\n' "${tool}" >&2
        exit 3
    fi
done

# ga_realpath — resolve a (possibly facade-symlink) path to its real GA path.
# Three consumers: (a) PG stores facade paths (~/.claude/agents/X.md → symlink);
# the git-free transaction captures the before-image of, and atomically restores,
# the REAL file (~/.glass-atrium/agents/X.md), so the loop resolves the symlink
# first. (b) SELF-path resolution (SCRIPT_DIR below). (c) AGENTS_DIR, after the
# CLI parse. In a standalone repo (no symlink) realpath is an identity, so this
# is a no-op there. python3 os.path.realpath is the portable idiom —
# realpath(1)/readlink -f are not on the stock-macOS baseline.
ga_realpath() {
    python3 -I -S -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1"
}

# -- Self-path resolution (symlink-safe) ------------------------------------
# launchd now invokes this script at its store path
# (~/.glass-atrium/autoagent/daemon-apply.sh) — autoagent/ is consumed in place,
# the ~/.claude/autoagent farm is gone. The realpath stays defensive: bash never
# dereferences a file-level symlink in BASH_SOURCE, so if the script ever arrives
# through a symlink, dirname(BASH_SOURCE) would be the link dir, not the real
# siblings. Realpath the FILE first, then dirname, so every sibling resource
# (lib/git-txn.sh, daemon_cycle.py, ../scripts/lib/apply-lock.sh) resolves into
# the REAL tree regardless of how the script was invoked.
SCRIPT_DIR="$(dirname -- "$(ga_realpath "${BASH_SOURCE[0]}")")"

# -- Reusable git-free transaction (shared with the glass-atrium-update E4 path) --
# The before-image -> apply -> verify -> (leave | atomic restore) scaffold is
# factored into lib/git-txn.sh so the update skill's agent EDITABLE-region merge
# path can reuse the SAME hardened machinery instead of a parallel
# merge engine. apply_patch_rows below is its first caller; it injects
# apply_journaled_diff + verify_patched as the apply/verify callbacks and maps the
# structured GIT_TXN_RC outcome back to its own counter buckets + emit_log.
# shellcheck source-path=SCRIPTDIR
# shellcheck source=lib/git-txn.sh
source "${SCRIPT_DIR}/lib/git-txn.sh" || {
    printf '[daemon-apply] FATAL: git-txn lib failed to load (%s)\n' "${SCRIPT_DIR}/lib/git-txn.sh" >&2
    exit 5
}

# -- Constants -------------------------------------------------------------

REPORTS_DIR="${AUTOAGENT_REPORTS_DIR:-${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data/daemon-reports}"
# Glass Atrium (GA) single-monorepo target:
#   ~/.claude/{agents,rules,...} are facade dirs whose FILES are symlinks →
#   ~/.glass-atrium/<dir>/<file>. The transaction is git-FREE (before-image copy
#   + atomic restore), so the loop needs no git worktree. The ONLY
#   git call is `git apply --recount`, which lands the unified diff and works
#   OUTSIDE a git repo. It needs a working dir + a pathspec, both derived as
#   PLAIN PATHS from AGENTS_DIR (dirname/basename) after CLI parse — NO rev-parse.
#   - AGENTS_DIR   = patch-target + verify root (real GA agents/ dir).
#   - GIT_ROOT     = plain `git apply -C` working dir = dirname(AGENTS_DIR).
#   - GIT_PATHSPEC = `git apply --directory` subdir = basename(AGENTS_DIR)/, so a
#                    bare-basename diff header resolves to AGENTS_DIR/<file>.md.
#                    <GIT_ROOT>/<GIT_PATHSPEC> == AGENTS_DIR by construction.
AGENTS_DIR_DEFAULT="${AUTOAGENT_AGENTS_DIR:-${HOME}/.glass-atrium/agents}"
LOCK_DIR="${REPORTS_DIR}/.apply-lock"
# Processing cap: 0 = UNBOUNDED (drain the entire auto-tier pending backlog every
# cycle). --limit N (N>0) is an OPTIONAL manual override for ad-hoc operator use;
# the normal cron path uses the unbounded default.
DEFAULT_LIMIT=0
# Anomaly tripwire (NOT a processing cap — core-security.md LLM10 unbounded-
# consumption guard). Steady state is ~4-5 new proposals/day; even months of
# accumulated backlog stays well under 100. An eligible-pending count above
# this is not a real backlog — it signals a proposal-generation bug flooding
# core.autoagent_proposals. Above the threshold → loud-fail (exit 7), apply
# NOTHING, force operator investigation rather than a runaway mass-apply.
# Override via AUTOAGENT_ANOMALY_THRESHOLD for exceptional one-off drains.
ANOMALY_THRESHOLD="${AUTOAGENT_ANOMALY_THRESHOLD:-100}"
# Stale-drain threshold (fossilization guard). The batch path NEVER auto-
# regens by design (regen is human-gated via --proposal-id only), so a
# stale/needs_regen backlog row (apply_diff rc 3) stays pending and RE-SELECTS
# every cycle forever — a low-grade fossil. After this many CONSECUTIVE stale
# selections of the SAME row, mark_stale_attempt terminally drains it to 'snoozed'
# (an EXISTING ProposalStatus the batch SELECT excludes — NO new enum value, so no
# enum migration), which STOPS the re-selection WITHOUT forcing a batch auto-regen.
# The row stays recoverable via the explicit --proposal-id path (which still selects
# snoozed). Override via AUTOAGENT_STALE_DRAIN_THRESHOLD.
STALE_DRAIN_THRESHOLD="${AUTOAGENT_STALE_DRAIN_THRESHOLD:-3}"
# Applied-log description prefix (carried as the applied-JSONL "commit_message"
# field for backward-compat with existing report consumers — no commit exists).
APPLY_PREFIX="[AUTO]"

# Review-actor tokens this script may stamp, from the closed set declared at
# monitor/prisma/schema.prisma -> AutoagentProposal. One per arm: a shared default
# would file the drain's terminations under the apply flip.
REVIEW_ACTOR_FLIP='daemon-apply-flip'
REVIEW_ACTOR_DRAIN='daemon-apply-drain'
readonly REVIEW_ACTOR_FLIP REVIEW_ACTOR_DRAIN

# assert_review_actor TOKEN CONTEXT — die (exit 24) on a token outside the
# FLIP-eligible subset. The drain token is deliberately absent: it is a real member
# of the schema's set but names no verdict, so routing it to the flip would file a
# machine drain as an apply.
assert_review_actor() {
    case "$1" in
        "${REVIEW_ACTOR_FLIP}" | monitor-user) return 0 ;;
        *) ;;
    esac
    printf '[daemon-apply] FATAL: unknown review actor %s (%s) — the flip-eligible set is %s, monitor-user\n' \
        "$1" "$2" "${REVIEW_ACTOR_FLIP}" >&2
    exit 24
}

# -- Approve token (monitor-user) --------------------------------------------
# --actor monitor-user says the owner clicked Approve on the monitor page, and that click is what
# lets a non-auto row land. The flag alone is a word any caller can pass, so the monitor backs it:
# before it starts this script it writes <data root>/data/approve-tokens/<sha256 of a random value>
# holding the proposal id, and hands the value in AUTOAGENT_APPROVE_TOKEN. A run as monitor-user
# takes that record (reads it and removes it) or exits 30.
APPROVE_TOKEN_DIR="${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data/approve-tokens"
# The monitor writes the record and starts this script in one step; the window only bounds a record
# left behind by a monitor that stopped in between.
APPROVE_TOKEN_MAX_AGE_SECONDS=120
readonly APPROVE_TOKEN_DIR APPROVE_TOKEN_MAX_AGE_SECONDS

# take_approve_token PROPOSAL_ID — prints nothing and returns 0 once the record for the value in
# AUTOAGENT_APPROVE_TOKEN is removed and names PROPOSAL_ID; otherwise prints the reason and returns 1.
# The record is removed before its content is judged, so one value is good for one run whatever it
# names. The value is read from the environment, never an argument, so it is not in the process list.
take_approve_token() {
    python3 -I -S - "${APPROVE_TOKEN_DIR}" "$1" "${APPROVE_TOKEN_MAX_AGE_SECONDS}" <<'PY'
import hashlib
import os
import re
import stat
import sys
import time

directory, proposal_id, max_age = sys.argv[1], sys.argv[2], int(sys.argv[3])
token = os.environ.get("AUTOAGENT_APPROVE_TOKEN", "")


def refuse(reason):
    print(reason)
    sys.exit(1)


if not re.fullmatch(r"[0-9a-f]{64}", token):
    refuse("AUTOAGENT_APPROVE_TOKEN holds no approve value")
try:
    holder = os.lstat(directory)
except OSError:
    refuse("no approve record exists for the value handed over")
if not stat.S_ISDIR(holder.st_mode) or holder.st_uid != os.geteuid() or holder.st_mode & 0o022:
    refuse("the approve-record folder is not this user's own private folder")
path = os.path.join(directory, hashlib.sha256(token.encode("ascii")).hexdigest())
try:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
except OSError:
    refuse("no approve record exists for the value handed over")
with os.fdopen(fd, "rb") as record:
    facts = os.fstat(record.fileno())
    named = record.read(64)
try:
    os.unlink(path)
except OSError:
    refuse("the approve record was already taken")
if not stat.S_ISREG(facts.st_mode) or facts.st_uid != os.geteuid() or facts.st_mode & 0o077:
    refuse("the approve record is not this user's own private file")
if time.time() - facts.st_mtime > max_age:
    refuse("the approve record is older than %d s" % max_age)
if named.strip() != proposal_id.encode("ascii"):
    refuse("the approve record names another proposal")
PY
}

# assert_approve_token — exit 30 unless this run is not monitor-user's, or it is and the monitor's
# one-use record for PROPOSAL_ID was taken. Runs once, after the arguments are validated.
assert_approve_token() {
    if [[ "${REVIEW_ACTOR}" != monitor-user ]]; then
        return 0
    fi
    local reason
    if [[ -z "${PROPOSAL_ID}" ]]; then
        reason='the approve click names one proposal, and no --proposal-id was given'
    elif [[ -n "${GA_DATA_ROOT:-}" && "${GA_DATA_ROOT}" != /* ]]; then
        # the monitor refuses the same value in the same words (monitor/src/server/approve-token.ts)
        reason='GA_DATA_ROOT is not an absolute path, so the monitor and the apply script look for the approve record in different folders'
    elif reason="$(take_approve_token "${PROPOSAL_ID}")"; then
        # taken → nothing this run starts (git, the regen call) needs the spent value
        unset AUTOAGENT_APPROVE_TOKEN
        return 0
    fi
    (printf '[daemon-apply] REFUSED proposal id=%s actor=%s — %s; nothing applied, row left as it was\n' \
        "${PROPOSAL_ID:-none}" "${REVIEW_ACTOR}" "${reason:-the approve record could not be read}") >&2 || true # GA-ABSORB[handled@exit 30]: the exit is the verdict
    exit 30
}

# -- CLI parse -------------------------------------------------------------

DRY_RUN=0
LIMIT="${DEFAULT_LIMIT}"
REPORT_PATH=""
AGENTS_DIR="${AGENTS_DIR_DEFAULT}"
# GIT_ROOT (git-apply working dir), GIT_PATHSPEC (git-apply --directory subdir),
# and BACKUP_DIR (before-image root) are all DERIVED from AGENTS_DIR as plain
# paths after CLI parse (so an explicit --agents-dir resolves its own dirname/
# basename). See the post-parse plain-path derivation below.
# Single-proposal mode: empty = batch backlog (default); a numeric id selects
# exactly that one proposal (explicit user-approval path — see header).
PROPOSAL_ID=""
# Auto-regen: 0 = off (default — stale path keeps exit 9); 1 = on (regen +
# re-apply on the stale/needs_regen path). Only meaningful with --proposal-id.
AUTO_REGEN=0
# Who this run records as the mover of the rows it flips. The machine token is the
# default because the batch cycle has no operator; the approve route passes its own.
REVIEW_ACTOR="${REVIEW_ACTOR_FLIP}"
# daemon_cycle.py path for the regen call (env-overridable for test isolation).
# Default is facade-safe: SCRIPT_DIR is the realpathed self dir (real tree).
DAEMON_CYCLE_PY="${AUTOAGENT_DAEMON_CYCLE_PY:-${SCRIPT_DIR}/daemon_cycle.py}"
# Interpreter for the daemon_cycle.py and status-backfill starts below, which import psycopg: the
# one the cycle driver that starts this script runs the same module under (ga_autoagent_python_bin
# in scripts/lib/ga-python.sh: AUTOAGENT_PYTHON_BIN when set, else the install's pinned environment
# when it has one, else python3). Every other start in this file is standard library only and runs
# under python3, the gate files (diff_shape.py, landing_zone_guard.py) in every form included.
# An inline start carries -I -S: run by hand, the script stands in any directory, whose files must
# not be imported.
# The resolver ships with every install; readability checked first so its absence is a named line,
# not a bare failed source.
if [[ ! -r "${SCRIPT_DIR}/../scripts/lib/ga-python.sh" ]]; then
    printf '[daemon-apply] FATAL: cannot source the interpreter resolver %s\n' "${SCRIPT_DIR}/../scripts/lib/ga-python.sh" >&2
    exit 3
fi
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/ga-python.sh
. "${SCRIPT_DIR}/../scripts/lib/ga-python.sh"
PKG_PYTHON="$(ga_autoagent_python_bin)"
# Graduation's verified expectations (daemon_cycle._get_graduation_expectations): the sha256 of
# the diff the trial's sealed pre-registration names and that pre-registration's canary text hash.
# Set → the single proposal is applied only when the row read here still holds that diff and its
# trial that hash (exit 29 otherwise), so a row rewritten after the cycle verified it never lands.
# Unset → the machine actor applies no won trial's row (exit 29): the operator's click sets neither.
EXPECT_DIFF_SHA256=""
EXPECT_TEXT_SHA256=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --expect-diff-sha256)
            EXPECT_DIFF_SHA256="${2:?--expect-diff-sha256 requires a value}"
            shift 2
            ;;
        --expect-text-sha256)
            EXPECT_TEXT_SHA256="${2:?--expect-text-sha256 requires a value}"
            shift 2
            ;;
        --dry-run)
            DRY_RUN=1
            shift
            ;;
        --auto-regen)
            AUTO_REGEN=1
            shift
            ;;
        --proposal-id)
            PROPOSAL_ID="${2:?--proposal-id requires a value}"
            shift 2
            ;;
        --proposal-id=*)
            PROPOSAL_ID="${1#--proposal-id=}"
            shift
            ;;
        --limit)
            LIMIT="${2:?--limit requires a value}"
            shift 2
            ;;
        --limit=*)
            LIMIT="${1#--limit=}"
            shift
            ;;
        --report)
            REPORT_PATH="${2:?--report requires a value}"
            shift 2
            ;;
        --report=*)
            REPORT_PATH="${1#--report=}"
            shift
            ;;
        --agents-dir)
            AGENTS_DIR="${2:?--agents-dir requires a value}"
            shift 2
            ;;
        --actor)
            REVIEW_ACTOR="${2:?--actor requires a value}"
            shift 2
            ;;
        --actor=*)
            REVIEW_ACTOR="${1#--actor=}"
            shift
            ;;
        --agents-dir=*)
            AGENTS_DIR="${1#--agents-dir=}"
            shift
            ;;
        -h|--help)
            sed -n '2,38p' "${BASH_SOURCE[0]}"
            exit 0
            ;;
        *)
            printf '[daemon-apply] FATAL: unknown arg: %s\n' "$1" >&2
            exit 2
            ;;
    esac
done

# Checked once, here, then frozen: a readonly value carries its verdict to the stamp
# site, so the flip needs no second check to know what it is binding.
assert_review_actor "${REVIEW_ACTOR}" '--actor'
readonly REVIEW_ACTOR

if ! [[ "${LIMIT}" =~ ^[0-9]+$ ]]; then
    printf '[daemon-apply] FATAL: --limit must be a non-negative integer, 0=unbounded (got %s)\n' \
        "${LIMIT}" >&2
    exit 2
fi

# --proposal-id, when set, MUST be a positive integer (PG bigint id).
if [[ -n "${PROPOSAL_ID}" ]] && ! [[ "${PROPOSAL_ID}" =~ ^[1-9][0-9]*$ ]]; then
    printf '[daemon-apply] FATAL: --proposal-id must be a positive integer (got %s)\n' \
        "${PROPOSAL_ID}" >&2
    exit 2
fi

# The expectations are graduation's: both or neither, each 64 lowercase hex, single mode only.
if [[ -n "${EXPECT_DIFF_SHA256}${EXPECT_TEXT_SHA256}" ]]; then
    if ! [[ "${EXPECT_DIFF_SHA256}" =~ ^[0-9a-f]{64}$ && "${EXPECT_TEXT_SHA256}" =~ ^[0-9a-f]{64}$ ]] \
        || [[ -z "${PROPOSAL_ID}" ]]; then
        printf '[daemon-apply] FATAL: --expect-diff-sha256 and --expect-text-sha256 go together, each 64 lowercase hex digits, with --proposal-id\n' >&2
        exit 2
    fi
fi

# --auto-regen is single-mode ONLY (the batch backlog NEVER auto-regens, by
# design — a runaway regen sweep across the whole backlog is out of scope here).
if [[ "${AUTO_REGEN}" -eq 1 ]] && [[ -z "${PROPOSAL_ID}" ]]; then
    printf '[daemon-apply] FATAL: --auto-regen requires --proposal-id (batch path never auto-regens)\n' >&2
    exit 2
fi

# ANOMALY_THRESHOLD is env-overridable → validate it is a positive integer.
if ! [[ "${ANOMALY_THRESHOLD}" =~ ^[1-9][0-9]*$ ]]; then
    printf '[daemon-apply] FATAL: AUTOAGENT_ANOMALY_THRESHOLD must be a positive integer (got %s)\n' \
        "${ANOMALY_THRESHOLD}" >&2
    exit 2
fi

# Every argument is valid here, and nothing has been read or locked yet.
assert_approve_token

# -- Git-apply target resolution (plain-path, git-FREE) --------------------
# The transaction is git-free (lib/git-txn.sh: before-image copy + atomic
# restore); the ONLY surviving git call is `git apply --recount`, which lands
# the unified diff and works OUTSIDE a git repo. NO rev-parse, NO worktree
# precondition. Both apply args are PLAIN PATHS derived from AGENTS_DIR:
#   GIT_ROOT     = `git apply -C` working dir = dirname(AGENTS_DIR).
#   GIT_PATHSPEC = `git apply --directory` subdir = basename(AGENTS_DIR)/, so a
#                  bare-basename diff header ('--- a/<file>.md') resolves to
#                  <GIT_ROOT>/<GIT_PATHSPEC>/<file>.md.
# <GIT_ROOT>/<GIT_PATHSPEC> == AGENTS_DIR by construction, so the apply targets
# the agents dir whether or not it lives inside a git repo. dirname/basename
# handle a trailing slash correctly (parameter expansion would not).
#
# AGENTS_DIR is resolved first: verify_target_in_agents holds a resolved target
# against it, and `git apply` refuses a --directory that is itself a symlink.
AGENTS_DIR="$(ga_realpath "${AGENTS_DIR}")"
GIT_ROOT="$(dirname -- "${AGENTS_DIR}")"
GIT_PATHSPEC="$(basename -- "${AGENTS_DIR}")/"

# _APPLY_DIR_ARGS — `--directory=<subdir>` for `git apply`. GIT_PATHSPEC is
# always non-empty (basename of a real dir), but keep the bash 3.2 array-guard
# idiom (`${arr[@]+"${arr[@]}"}`) at the call site so an empty array never
# raises "unbound variable" under set -u.
_APPLY_DIR_ARGS=("--directory=${GIT_PATHSPEC%/}")

# -- Before-image backup dir (git-free rollback anchor) --------------------
# Per-proposal before-images live under a ROOT-SIBLING agents-bak dir (NOT
# inside agents/, NOT under ~/.claude). install-safe: gitignored (*.bak +
# /agents-bak/) so `git ls-files` never lists it, and tar merge-extract never
# clobbers it. Retention/prune (below) is the daemon's responsibility; git-txn.sh
# only writes into the per-proposal subdir the loop hands it.
BACKUP_DIR="${AUTOAGENT_BACKUP_DIR:-${GIT_ROOT}/agents-bak}"
# TTL for the retention prune, in days (env-overridable). Doubles as the post-hoc
# rollback window (a before-image older than this is pruned). Invalid → 14 + WARN.
BACKUP_TTL_DAYS="${AUTOAGENT_BACKUP_TTL_DAYS:-14}"
if ! [[ "${BACKUP_TTL_DAYS}" =~ ^[1-9][0-9]*$ ]]; then
    printf '[daemon-apply] WARN: AUTOAGENT_BACKUP_TTL_DAYS must be a positive integer (got %s) — using 14\n' \
        "${BACKUP_TTL_DAYS}" >&2
    BACKUP_TTL_DAYS=14
fi

# prune_backup_retention — housekeeping: drop whole <cycle-id> before-image
# subdirs older than BACKUP_TTL_DAYS, but NEVER the newest one (protects the
# most-recent rollback anchor even if the daemon has been idle past the TTL and
# every dir is technically stale). Best-effort + loud on error — a prune failure
# is a WARN, never a daemon abort (housekeeping, not a precondition). rm is
# permitted here: a before-image is a regenerable, path-validated snapshot.
prune_backup_retention() {
    # SECURITY: hard path guard BEFORE any rm — refuse unless BACKUP_DIR is
    # non-empty AND ends in /agents-bak (blocks an env-override mishap from
    # rm-rf'ing an unrelated tree).
    if [[ -z "${BACKUP_DIR}" || "${BACKUP_DIR}" != */agents-bak ]]; then
        printf '[daemon-apply] WARN: backup retention prune SKIPPED — BACKUP_DIR failed path guard (%s)\n' \
            "${BACKUP_DIR}" >&2
        return 0
    fi
    [[ -d "${BACKUP_DIR}" ]] || return 0 # GA-ABSORB[benign]: no backup dir means nothing to prune — housekeeping no-op, not a precondition
    # Find the newest cycle subdir by mtime (bash `-nt`, no external stat/ls) so
    # it can be excluded from the prune.
    local newest="" d
    while IFS= read -r -d '' d; do
        if [[ -z "${newest}" || "${d}" -nt "${newest}" ]]; then
            newest="${d}"
        fi
    done < <(find "${BACKUP_DIR}" -mindepth 1 -maxdepth 1 -type d -print0)
    [[ -n "${newest}" ]] || return 0 # GA-ABSORB[benign]: no cycle subdir found means nothing to prune — housekeeping no-op, not a precondition
    # shellcheck disable=SC2310  # the helper's status IS the WARN signal — it counts its own failures
    if ! find "${BACKUP_DIR}" -mindepth 1 -maxdepth 1 -type d \
        -mtime +"${BACKUP_TTL_DAYS}" ! -path "${newest}" -print0 | delete_expired_backups; then
        printf '[daemon-apply] WARN: backup retention prune hit errors (BACKUP_DIR=%s)\n' \
            "${BACKUP_DIR}" >&2
    fi
}

# delete_expired_backups — delete each NUL-delimited cycle dir read from stdin; 1 when any
# removal failed or was refused by the shared path guard, so the caller's WARN still fires.
delete_expired_backups() {
    local victim failed=0
    while IFS= read -r -d '' victim; do
        # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
        if ga_guard_path "${victim}"; then
            rm -rf -- "${victim:?}"
        else
            false
        fi || failed=1
    done
    [[ "${failed}" -eq 0 ]]
}

# delete_scratch_files — RETURN-trap teardown of a function's mktemp scratch files, each path
# baked into the trap string at set time and passed through the shared path guard.
delete_scratch_files() {
    local scratch
    for scratch in "$@"; do
        # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
        if ga_guard_path "${scratch}"; then rm -f -- "${scratch:?}"; fi
    done
}

# NOTE: ga_realpath + the required-tooling check formerly lived here; both are
# HOISTED to the top of the script (above the lib/git-txn.sh source) because the
# facade-safe SCRIPT_DIR resolution needs them before the first sibling source.

# -- Regen-JSON parsers (python3 fallback when jq absent) ------------------
# Captured as literal source constants (NOT inline `<<'PY'` inside $(...) — that
# form fights stdin and is SC2259-fragile). run_regen_for_single feeds the
# daemon_cycle JSON on stdin via a pipe; these read it and print one field.
# Both fail-safe to a benign value (action→"unrecoverable", axes→"") on any
# parse error so a malformed daemon_cycle payload never crashes the apply path.
REGEN_PARSE_ACTION_PY='
import json, sys
try:
    print(json.load(sys.stdin).get("action") or "unrecoverable")
except Exception:
    print("unrecoverable")
'
REGEN_PARSE_AXES_PY='
import json, sys
try:
    ax = json.load(sys.stdin).get("preverify_axes") or {}
    print(",".join(f"{k}={v}" for k, v in ax.items()))
except Exception:
    print("")
'

# -- Landing-zone guard (lib/landing_zone_guard.py) -------------------------
# Run by assert_diff_in_editable_region below; daemon_cycle imports the same file
# for its trial gate → one copy, so the trial and the apply never diverge.
LANDING_ZONE_GUARD_PY="${SCRIPT_DIR}/lib/landing_zone_guard.py"
# The diff shape gate's one copy (see diff_shape_violation).
DIFF_SHAPE_PY="${SCRIPT_DIR}/daemon_cycle_parts/diff_shape.py"
readonly LANDING_ZONE_GUARD_PY DIFF_SHAPE_PY

# -- Resolve report path ---------------------------------------------------
# NOTE: report-existence is NOT checked here. The PG backlog is the PRIMARY
# patch source (main-loop source selection below) and does not require a
# today-dated report file; an absent report only matters on the JSON-report
# FALLBACK branch (psql absent / dry-run), where the "nothing to apply"
# early-exit lives. Checking existence here would short-circuit before the
# backlog path and strand pending rows on the real cron host (no today report).

CYCLE_DATE="$(date -u +%Y-%m-%d)"
REPORT_PATH="${REPORT_PATH:-${REPORTS_DIR}/autoagent-${CYCLE_DATE}.json}"

# -- Output destinations ---------------------------------------------------

# Both sinks derive from REPORTS_DIR, so the override every caller already sets
# (AUTOAGENT_REPORTS_DIR → GA_DATA_ROOT → $HOME) reaches the dry-run too. The SOLE
# creation site: it serves the dry-run (which skips the apply lock) and LOCK_DIR's
# parent, since the lib's acquire mkdir is atomic — no -p, so no parent creation.
mkdir -p "${REPORTS_DIR}"
if [[ "${DRY_RUN}" -eq 1 ]]; then
    APPLIED_LOG="${REPORTS_DIR}/autoagent-applied-${CYCLE_DATE}.dryrun.jsonl"
else
    APPLIED_LOG="${REPORTS_DIR}/autoagent-applied-${CYCLE_DATE}.jsonl"
fi

# -- JSONL sink primitives -------------------------------------------------
# Defined HERE — directly under APPLIED_LOG and ABOVE the preflight gate —
# because the preflight abort path is the earliest writer of a row: a definition
# further down would leave preflight_fatal calling an undefined function, which
# is why a red gate had no durable record at all (Precondition Loud-Fail's third
# leg). Pure append/format helpers with no dependency on anything between here
# and their former position, so the earlier definition changes position only.

# emit_log — append one JSON object (already serialised) as a JSONL row.
emit_log() {
    local payload="$1"
    printf '%s\n' "${payload}" >>"${APPLIED_LOG}"
}

# json_escape — minimal escaping for embedding strings in our JSONL payload.
# We rely on python3 for correctness rather than hand-rolling sed.
json_escape() {
    python3 -I -S -c '
import json, sys
sys.stdout.write(json.dumps(sys.stdin.read()))
'
}

# ts_now — current UTC timestamp in our JSONL millisecond-zero format. Single
# source of the format string so a clock/format change touches one place.
ts_now() {
    date -u +%Y-%m-%dT%H:%M:%S.000Z
}

# ts_now_json — ts_now() pre-escaped for direct embedding in a JSONL payload.
ts_now_json() {
    printf '%s' "$(ts_now)" | json_escape
}

# -- Test-suite preflight (loud-fail: verify the harness before mutating it) --
# The daemon mutates agent files it can trust only if the test suite that
# certifies them is BOTH present and green — root PRESENCE alone is theater, a
# red or never-run suite passes every structural check. Two staged checks share
# ONE abort semantic (exit 16, named distinctly on stderr). Runs AFTER arg-parse
# (so --help stays 0) and BEFORE the lock is acquired, so nothing is applied and
# no target file is written when it aborts (Precondition Loud-Fail).
#   GA root = the realpathed script dir's PARENT (SCRIPT_DIR = <ga>/autoagent).
#   NOT $HOME — the $HOME-anchored paths in this file are a facade that would
#   resolve the roots wrongly.
GA_ROOT="$(dirname -- "${SCRIPT_DIR}")"
# The bats parallel runner (env-overridable so a test can point it at a stub and
# never shell the real suite recursively).
BATS_RUNNER="${AUTOAGENT_BATS_RUNNER:-${GA_ROOT}/scripts/run-bats-parallel.sh}"
# The rc scripts/run-bats-parallel.sh RESERVES for a run that gives no verdict — a tool
# present but unusable (an unaccepted Xcode licence leaving every `git init` broken), no
# heavy slot in time, or a run whose own status was lost — which says nothing about the
# harness itself.
# MIRRORED rather than read from the runner, which is env-overridable to a stub;
# autoagent/test/daemon-apply-preflight.bats pins the two copies equal.
readonly BATS_RUNNER_TOOLCHAIN_RC=17

# preflight_abort_row — serialise ONE abort row for the JSONL sink. Every field
# is built and checked separately: a nested `$(… | json_escape)` inside the
# printf would swallow a python3-absent failure and emit a MALFORMED row, which
# is a worse outcome than no row at all (the reader cannot tell it from a parse
# bug). Returns non-zero instead, so the caller reports the miss out loud.
preflight_abort_row() {
    local clause="$1" ts_json clause_json runner_json
    ts_json="$(ts_now_json)" || return 1
    clause_json="$(printf '%s' "${clause}" | json_escape)" || return 1
    runner_json="$(printf '%s' "${BATS_RUNNER}" | json_escape)" || return 1
    [[ -n "${ts_json}" && -n "${clause_json}" && -n "${runner_json}" ]] || return 1
    printf '{"ts":%s,"status":"abort","reason":"preflight_fatal","exit_code":16,"clause":%s,"suite_runner":%s}' \
        "${ts_json}" "${clause_json}" "${runner_json}"
}

# preflight_fatal — the verify_test_harness abort sites share one framing
# ([daemon-apply] FATAL: <clause> Override: AUTOAGENT_ALLOW_UNVERIFIED=1.); pass
# only the distinct clause so the shared prefix/suffix live in one place.
# The abort also lands ONE row in the JSONL sink: stderr scrolls past on the
# launchd path with no reader, so a gate that only prints degrades to silence
# once the cycle ends. Emitting from the SHARED helper covers EVERY site at once —
# a per-site emit would have to be remembered again each time a cause is added.
# The emit can NEVER change the exit: exit 16 is what the callers' tests assert,
# so a failed row is a loud WARN and the named code is preserved.
# The gate fires BEFORE the apply lock, so this is the sink's one unlocked write.
# Safe: a single O_APPEND line cannot interleave with the locked writer's rows.
preflight_fatal() {
    local clause="$1"
    printf '[daemon-apply] FATAL: %s Override: AUTOAGENT_ALLOW_UNVERIFIED=1.\n' "${clause}" >&2
    local row=""
    # GA-ABSORB[handled@preflight_fatal-else-WARN]: the rc IS the branch — a
    # failed build or append falls to the named WARN below, never a silent skip.
    if row="$(preflight_abort_row "${clause}")" && emit_log "${row}"; then
        printf '[daemon-apply] preflight abort recorded → %s\n' "${APPLIED_LOG}" >&2
    else
        printf '[daemon-apply] WARN: preflight abort row NOT persisted (%s) — this abort is stderr-only\n' \
            "${APPLIED_LOG}" >&2
    fi
    exit 16
}

# GATE_OUTCOME — what verify_test_harness actually did, carried onto the post-gate
# heartbeat row. `cleared` means the gate RAN and passed; `skipped` means one of the
# three escape hatches short-circuited it, or closed batch mode left before the
# green-suite run, so the cycle verified nothing and the doctor must not read it as
# a recovery.
# SCOPE — the heartbeat row ONLY, deliberately: every other post-gate row, an
# `applied` cycle above all, carries no gate field, and absence DEFAULTS to
# superseding, so an operator-override cycle that finds work and applies still
# clears an in-window abort (asserted by the abort-rows suite). This narrows the
# mis-read to the row that is the sole evidence a cycle ran; it does not close it
# on every row a cycle can write.
# A FIELD rather than a new status literal, because the literal-set pin under the
# preflight test root would redden on a new literal and abort the next gated run.
GATE_OUTCOME="cleared"

# is_batch_closed — true on a batch run (no --proposal-id) while batch mode is closed until live
# trials, which today is every batch run: no flag, env or data-root input reopens it. The ONE
# statement of the closure, read at two sites: verify_test_harness leaves before the green-suite run
# on it, and the patch-source selection ends the run on it without selecting anything. A reopening
# edits this predicate alone, so the suite gate comes back on the batch path with the same edit
# that lets the batch select again.
is_batch_closed() {
    [[ -z "${PROPOSAL_ID}" ]]
}

# verify_test_harness — abort (exit 16) unless the four test roots are present
# and, on a path that can write with no human watching, the suite's prerequisites
# are installed and the suite exits 0. "verify" is a domain verb: none of the
# canonical get/set/find set expresses "assert the harness is verifiable, else loud-fail".
verify_test_harness() {
    # Escape hatches — any ONE short-circuits the whole gate:
    #   AUTOAGENT_ALLOW_UNVERIFIED=1 → operator override (apply unverified, logged).
    #   --dry-run                    → nothing is applied, so nothing to verify.
    #   AUTOAGENT_PREFLIGHT_ACTIVE=1 → re-entry sentinel: the green-suite run below
    #     shells the bats suite, several rows of which invoke THIS script; the
    #     sentinel makes a nested call skip the gate so the run terminates
    #     (bounded), never recursing (LLM10 unbounded-consumption guard).
    #     Not nonce-narrowed: the WARN-logged AUTOAGENT_ALLOW_UNVERIFIED=1 override is an equivalent env-setter bypass — a nonce adds zero threat-model delta.
    if [[ "${AUTOAGENT_ALLOW_UNVERIFIED:-0}" == "1" ]]; then
        printf '[daemon-apply] WARN: AUTOAGENT_ALLOW_UNVERIFIED=1 — applying UNVERIFIED (test-suite preflight skipped)\n' >&2
        GATE_OUTCOME="skipped"
        return 0
    fi
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        GATE_OUTCOME="skipped"
        return 0
    fi
    if [[ "${AUTOAGENT_PREFLIGHT_ACTIVE:-0}" == "1" ]]; then
        GATE_OUTCOME="skipped"
        return 0
    fi

    # The four test roots must be present under the GA root. Applies to
    # BOTH the batch and single-proposal paths (a human single-approve mutating
    # an unverifiable install is the same hazard as the autonomous cron).
    local root
    for root in test hooks/test scripts/test autoagent/test; do
        if [[ ! -d "${GA_ROOT}/${root}" ]]; then
            preflight_fatal "test root absent: ${root} (under ${GA_ROOT}) — the install carries no executable tests; refusing to apply onto an unverifiable harness."
        fi
    done

    # Green-suite gate: a full-suite run is HEAVY, but every apply no human
    # watches needs it — the single-proposal graduation the cycle drives under the
    # machine actor, and the batch/cron drain once batch mode reopens. Two runs
    # leave before it. The operator approve (--proposal-id as monitor-user): the
    # click is the human-in-the-loop decision, the row stays recoverable, and the
    # route's bounded wait has no room for a full-suite run (root presence above
    # already ran on it). Closed batch mode: the reason sits on its return below.
    if [[ -n "${PROPOSAL_ID}" ]] && [[ "${REVIEW_ACTOR}" == monitor-user ]]; then
        return 0
    fi
    # Closed batch mode selects nothing, so this run can write no agent file and a suite run would
    # guard nothing, while costing the nightly cycle a full run (two on a failure) and aborting the
    # stage on a test that fails under load. `skipped`, never `cleared`: the suite did not run, so
    # the heartbeat row this run lands must not supersede an earlier abort.
    if is_batch_closed; then
        GATE_OUTCOME="skipped"
        return 0
    fi
    verify_green_suite
}

# The green-suite run: toolchain presence, the full suite with one flaky retry,
# then a fatal clause picked by the runner's exit VALUE.
verify_green_suite() {
    # bats and GNU parallel are probed HERE rather than read off the runner's rc, so
    # their ABSENCE aborts on its own stderr line. The runner separately reports what
    # only it can see — an unusable tool, no heavy slot in time, a lost status — through
    # the reserved BATS_RUNNER_TOOLCHAIN_RC, so a non-zero runner exit is disambiguated
    # BY VALUE below rather than assumed to mean a RED suite.
    local tool
    for tool in bats parallel; do
        if ! command -v "${tool}" >/dev/null 2>&1; then
            preflight_fatal "test-suite prerequisite absent: ${tool} — the green-suite gate cannot run."
        fi
    done
    if [[ ! -x "${BATS_RUNNER}" ]]; then
        preflight_fatal "test-suite prerequisite absent: bats runner not executable (${BATS_RUNNER}) — the green-suite gate cannot run."
    fi

    # Run the full suite with the re-entry sentinel exported (bats rows that
    # shell THIS script then skip the gate). stdout → stderr so the runner's TAP
    # never pollutes the daemon's stdout JSON. ONE flaky retry: a transient
    # flake would otherwise kill the whole 1-day cron cycle, so a first failure
    # re-runs the FULL suite once (loud, named token) — a deterministic red
    # fails BOTH runs and ends in preflight_fatal. Full-suite re-run
    # (not scoped): no target→suite mapping exists and a scoped run would weaken
    # the harness-green invariant.
    # The rc is CAPTURED rather than tested, because the clause below is chosen by its
    # VALUE: a boolean test collapses a run without a verdict into the red-suite clause.
    # That VALUE is judged before the retry, which is for a suite that ran red: a run
    # without a verdict ends the gate, and behind a red first run the red one is the reason.
    local suite_rc=0
    AUTOAGENT_PREFLIGHT_ACTIVE=1 "${BATS_RUNNER}" >&2 || suite_rc=$?
    if [[ "${suite_rc}" -eq "${BATS_RUNNER_TOOLCHAIN_RC}" ]]; then
        preflight_fatal "test-suite toolchain precondition FAILED, no heavy slot came free in time or the run's status was lost (runner exit ${suite_rc}) — there is no verdict; the runner's stderr line names the cause; refusing to apply onto an unverified harness."
    fi
    if [[ "${suite_rc}" -ne 0 ]]; then
        printf '[daemon-apply] WARN: green_gate_flaky_retry — test suite failed once; re-running the full suite once to rule out a flake\n' >&2
        suite_rc=0
        AUTOAGENT_PREFLIGHT_ACTIVE=1 "${BATS_RUNNER}" >&2 || suite_rc=$?
    fi
    if [[ "${suite_rc}" -ne 0 ]]; then
        preflight_fatal "test suite FAILED — refusing to apply onto an unverified harness (green-suite gate)."
    fi
    return 0
}

verify_test_harness

# -- Unfinished-apply journal ----------------------------------------------
# One file beside the before-image, in place from before the first byte is written until the proposal's
# status is updated. A run cut off in between leaves it there, and the next run puts the before-image
# back before it does anything else, so a half-done apply is never read as a finished one.
# Six lines: proposal id · target (real path) · before-image · sha256 of the target before the write ·
# sha256 after it, empty until the write is known to be complete · the applied-log row, empty until the
# status update is next.
# ponytail: holds against a stopped process, not a power cut → fsync the journal and the target when that matters
APPLY_JOURNAL_NAME='apply.journal'
# In the after-write line once a restore failed: a person recovers it (Apply-Side Rollback Contract), no later run.
JOURNAL_BY_HAND='by-hand'
readonly APPLY_JOURNAL_NAME JOURNAL_BY_HAND
# The journal of the apply in flight, and its target's digest before it; empty when none is in flight.
APPLY_JOURNAL=""
APPLY_BEFORE_SHA=""

# get_file_digest FILE — sha256 of FILE, or nothing when it cannot be read. By python3, which this script
# cannot run without: a repair decides on this value, where get_body_hash is a record-only sample.
get_file_digest() {
    python3 -I -S -c '
import hashlib, sys
try:
    with open(sys.argv[1], "rb") as fh:
        sys.stdout.write(hashlib.sha256(fh.read()).hexdigest())
except OSError as exc:
    sys.stderr.write(f"[daemon-apply] WARN apply journal: no digest: {exc}\n")
' "$1"
}

# put_apply_journal JOURNAL LINE... — write JOURNAL whole (temp + rename); 1 = not written.
put_apply_journal() {
    local journal="$1"
    shift
    (printf '%s\n' "$@") >"${journal}.tmp.$$" && mv -f -- "${journal}.tmp.$$" "${journal}"
}

# update_apply_journal AFTER_SHA [APPLIED_ROW] — the journal of the apply in flight; 1 = not written.
update_apply_journal() {
    # shellcheck disable=SC2310  # the rc IS the branch
    put_apply_journal "${APPLY_JOURNAL}" "${patch_id}" "${GIT_TARGET}" "${GIT_TXN_BEFORE_IMAGE}" \
        "${APPLY_BEFORE_SHA}" "$1" "${2:-}" && return 0
    printf '[daemon-apply] WARN: the apply journal %s could not be written\n' "${APPLY_JOURNAL}" >&2
    return 1
}

# delete_apply_journal — the apply in flight is settled.
delete_apply_journal() {
    delete_scratch_files "${APPLY_JOURNAL}"
    APPLY_JOURNAL=""
}

# apply_journaled_diff — git_txn_apply's apply callback: apply_diff, with its journal in place first.
# No journal → nothing is applied (rc 1, no bytes written).
# shellcheck disable=SC2329
#   Invoked INDIRECTLY as the apply callback injected into git_txn_apply.
apply_journaled_diff() {
    local apply_rc=0 after_sha
    APPLY_JOURNAL="${GIT_TXN_BEFORE_IMAGE%/*}/${APPLY_JOURNAL_NAME}"
    APPLY_BEFORE_SHA="$(get_file_digest "${GIT_TARGET}")"
    # The path guard first: a journal delete_apply_journal could not remove would undo a later landing.
    # shellcheck disable=SC2310  # the rc IS the branch
    if ! ga_guard_path "${APPLY_JOURNAL}" || [[ -z "${APPLY_BEFORE_SHA}" ]] || ! update_apply_journal ''; then
        printf '[daemon-apply] ERROR: no apply journal for %s — NOT applied\n' "${GIT_TARGET}" >&2
        return 1
    fi
    # shellcheck disable=SC2310  # the rc is captured, git_txn_apply's own calling form
    apply_diff "$@" || apply_rc=$?
    if [[ "${apply_rc}" -eq 0 ]]; then
        after_sha="$(get_file_digest "${GIT_TARGET}")"
        # shellcheck disable=SC2310  # reported by the helper; without the digest a repair keeps a copy of what it replaces
        update_apply_journal "${after_sha}" || true # GA-ABSORB[handled@update_apply_journal]: named WARN there; the bytes are in place either way
    fi
    return "${apply_rc}"
}

# settle_apply_journal — after the transaction: a landing keeps its journal until its status is updated,
# and a failed restore is left to a person. Every other outcome means an untouched target, which is
# checked: a write that failed part-way is repaired here (exit 31 when it cannot be).
settle_apply_journal() {
    local current
    if [[ -z "${APPLY_JOURNAL}" || "${GIT_TXN_RC}" -eq "${GIT_TXN_OK}" ]]; then
        return 0
    fi
    if [[ "${GIT_TXN_RC}" -eq "${GIT_TXN_RESTORE_FAIL}" ]]; then
        # shellcheck disable=SC2310  # reported by the helper
        update_apply_journal "${JOURNAL_BY_HAND}" || true # GA-ABSORB[handled@update_apply_journal]: named WARN there; the restore_failed row follows
        APPLY_JOURNAL=""
        return 0
    fi
    current="$(get_file_digest "${GIT_TARGET}")"
    if [[ "${current}" != "${APPLY_BEFORE_SHA}" ]]; then
        repair_or_exit "${APPLY_JOURNAL}"
    fi
    delete_apply_journal
}

# get_proposal_status ID — the proposal's status, empty when no row has that id; non-zero when it cannot
# be read. FOR SHARE waits for a status update still running for a client that is gone, so its commit
# is never missed. Bounded: the signal handler waits for it.
get_proposal_status() {
    PGCONNECT_TIMEOUT=5 PGOPTIONS='-c statement_timeout=5000' \
        psql -d glass_atrium -v ON_ERROR_STOP=1 -tAq -v "pid=$1" <<'PSQL'
SELECT status FROM core.autoagent_proposals WHERE id::text = :'pid' FOR SHARE;
PSQL
}

# report_unrepaired JOURNAL CAUSE [REMEDY] — the refusal line; the verdict is the caller's return code, so
# an interrupted write must not decide it. REMEDY goes on from the journal's name; the default suits a
# target still to be settled, never one that is, or whose status could not be read: putting the
# before-image back would undo a landing.
report_unrepaired() {
    local remedy="${3:-names the target (line 2) and the before-image (line 3): put the before-image back or, to keep the target as it is, move the journal to the Trash}"
    (printf '[daemon-apply] ERROR: an unfinished apply was NOT repaired: %s. Nothing is applied until it is settled. Its journal %s %s.\n' \
        "$2" "$1" "${remedy}") >&2 || true # GA-ABSORB[handled@repair_unfinished_apply-return-1]: see the header
}

# read_apply_journal — fill id, target, before_image, before_sha, after_sha and applied_row, the caller's
# locals, from ${journal}; 1 = it does not read, or names no agent file.
read_apply_journal() {
    { IFS= read -r id && IFS= read -r target && IFS= read -r before_image && IFS= read -r before_sha \
        && IFS= read -r after_sha && IFS= read -r applied_row; } <"${journal}" || return 1
    [[ "${id}" =~ ^[0-9]*$ && "${before_sha}" =~ ^[0-9a-f]{64}$ ]] || return 1
    # Confined to the journal's own directory, however the backup root was spelled when it was written.
    before_image="${journal%/*}/${before_image##*/}"
    verify_target_in_agents "${target}"
}

# assert_restorable — 0 = the before-image may go back over the target, both the caller's locals as
# read_apply_journal fills them; 1 = it may not, reported. Only a check that passed gives leave: a digest
# that could not be taken refuses. The target is read here and last: the wait for the status is time for
# an edit.
assert_restorable() {
    local refusal image_sha target_sha
    image_sha="$(get_file_digest "${before_image}")"
    target_sha="$(get_file_digest "${target}")"
    if [[ "${after_sha}" == "${JOURNAL_BY_HAND}" ]]; then
        refusal='an earlier try to put its before-image back failed'
    elif [[ -n "${after_sha}" && "${target_sha}" != "${after_sha}" ]]; then
        refusal='the target was changed after it'
    elif [[ "${image_sha}" != "${before_sha}" ]]; then
        refusal='its before-image is missing or is not the text the target held'
    else
        return 0
    fi
    report_unrepaired "${journal}" "${refusal}"
    return 1
}

# restore_unfinished_target — put the before-image back over the target, both the caller's locals as
# read_apply_journal fills them, and set outcome; 1 = reported, target and journal kept.
restore_unfinished_target() {
    local kept
    # shellcheck disable=SC2310  # the rc IS the branch
    if ! assert_restorable; then
        return 1
    fi
    outcome='repaired, the before-image is back in place'
    # Without the after-write digest the bytes may be a later edit → a copy is kept.
    if [[ -z "${after_sha}" && -e "${target}" ]]; then
        kept="${before_image}.interrupted.$$"
        outcome="${outcome}; the text it replaced is kept at ${kept}"
        if ! cp -p -- "${target}" "${kept}"; then
            report_unrepaired "${journal}" 'no copy of the target could be kept'
            return 1
        fi
    fi
    # shellcheck disable=SC2310  # the rc IS the branch; both helpers report their own failure
    if ! git_txn_restore "${target}" "${before_image}" "${GIT_ROOT}"; then
        put_apply_journal "${journal}" "${id}" "${target}" "${before_image}" "${before_sha}" "${JOURNAL_BY_HAND}" '' || true # GA-ABSORB[handled@report_unrepaired]: the journal then still stands as it was, and the ERROR line follows
        report_unrepaired "${journal}" 'putting its before-image back failed'
        return 1
    fi
}

# repair_unfinished_apply JOURNAL — settle the apply JOURNAL names, say how in one line, drop the journal.
# 0 = settled: the target was untouched, or the landing has its status and its log row, or the before-image is
# back · 1 = not settled, the journal kept. The status is read before the bytes are judged: past its
# update the file is no longer this apply's to undo.
repair_unfinished_apply() {
    local journal="$1" id target before_image before_sha after_sha applied_row current status="" outcome
    # shellcheck disable=SC2310  # the rc IS the branch
    if ! read_apply_journal; then
        report_unrepaired "${journal}" 'the journal cannot be read, or names no agent file'
        return 1
    fi
    current="$(get_file_digest "${target}")"
    # shellcheck disable=SC2310  # the rc IS the branch
    if [[ "${current}" == "${before_sha}" ]]; then
        outcome='the target was not changed, nothing to repair'
    elif [[ -n "${id}" ]] && ! status="$(get_proposal_status "${id}")"; then
        report_unrepaired "${journal}" 'the status of its proposal cannot be read' \
            'is still needed: leave it and the target as they are, and the next run settles the apply once the status can be read'
        return 1
    elif [[ "${status}" == applied || "${status}" == reverted ]]; then
        outcome="it had landed and its status is ${status}, nothing to repair"
        put_applied_row || return 1
    elif ! restore_unfinished_target; then
        return 1
    fi
    # Left behind, it would undo a later landing.
    # shellcheck disable=SC2310  # the rc IS the branch
    if ! delete_scratch_files "${journal}"; then
        report_unrepaired "${journal}" 'its journal could not be removed' \
            'is all that is left of it: leave the target as it is and move the journal to the Trash'
        return 1
    fi
    printf '[daemon-apply] unfinished apply of proposal id=%s on %s: %s\n' "${id}" "${target}" "${outcome}" >&2
}

# put_applied_row — append applied_row, the caller's local, unless a log holds it: a run can be cut off
# between its row and the removal of its journal. 1 = reported: the journal then holds the only copy.
put_applied_row() {
    local last_char
    if [[ -z "${applied_row}" ]] || grep -qsxF -e "${applied_row}" -- "${REPORTS_DIR}"/autoagent-applied-*.jsonl; then
        return 0
    fi
    # A row a full disk cut short has no line end → end it, so this one is a line of its own.
    if [[ -s "${APPLIED_LOG}" ]]; then
        last_char="$(tail -c 1 -- "${APPLIED_LOG}")"
        [[ -z "${last_char}" ]] || emit_log ''
    fi
    # shellcheck disable=SC2310  # the rc IS the branch
    if ! emit_log "${applied_row}"; then
        report_unrepaired "${journal}" "it had landed, but its applied row could not be added to ${APPLIED_LOG}" \
            'holds that row (line 6), and the next run adds it once the log can be written'
        return 1
    fi
}

# repair_or_exit JOURNAL — settle JOURNAL, or end the run: nothing may be applied beside a half-done apply.
repair_or_exit() {
    # shellcheck disable=SC2310  # the rc IS the branch
    if ! repair_unfinished_apply "$1"; then
        emit_abort_row 'unfinished apply' source_read_abort_row apply_unfinished 31
        exit 31
    fi
}

# stop_on_signal CODE — the INT/TERM handler: undo the apply in flight, release the lock and end the run
# with CODE (128 + signal). It has to end it: bash resumes the script when a handler returns, which would
# write agent files with no lock. Further signals are ignored, so none cuts the repair short; the EXIT
# trap is cleared so the lock is released once. An apply that cannot be undone here keeps its journal.
stop_on_signal() {
    trap '' INT TERM
    if [[ -e "${APPLY_JOURNAL}" ]]; then
        # shellcheck disable=SC2310  # the helper reports; the next run settles what is left
        repair_unfinished_apply "${APPLY_JOURNAL}" || true # GA-ABSORB[handled@report_unrepaired]: named ERROR there, and the journal stays for the next run
    fi
    apply_lock_release "${LOCK_DIR}"
    trap - EXIT
    exit "$1"
}

# -- Shared apply-lock helper (stale-reclaim guard) ------------------------
# The .apply-lock stale-reclaim logic is SHARED with the updater (update.sh) via
# ONE lib so the two writers cannot drift a divergent reclaim (a race hazard).
# Load-bearing: a missing lock lib is FATAL — this lock is the ONLY guard
# serializing the two writers (Precondition Loud-Fail).
# Facade-safe default: SCRIPT_DIR is the realpathed self dir, so the lib resolves
# to <real-tree>/scripts/lib/apply-lock.sh even when invoked via the ~/.claude
# facade (which has NO apply-lock.sh mirror).
APPLY_LOCK_LIB="${ATRIUM_APPLY_LOCK_LIB:-${SCRIPT_DIR}/../scripts/lib/apply-lock.sh}"
if [[ ! -f "${APPLY_LOCK_LIB}" ]]; then
    printf '[daemon-apply] FATAL: apply-lock lib missing (%s)\n' "${APPLY_LOCK_LIB}" >&2
    exit 5
fi
# A static source directive (resolved relative to this script's own dir) lets
# ShellCheck follow the lib under --external-sources and SEE apply_lock_acquired
# assigned (silences SC2154 the way the git-txn source below does).
# shellcheck source-path=SCRIPTDIR
# shellcheck source=../scripts/lib/apply-lock.sh
if ! . "${APPLY_LOCK_LIB}"; then
    printf '[daemon-apply] FATAL: apply-lock lib failed to load (%s)\n' "${APPLY_LOCK_LIB}" >&2
    exit 5
fi

# -- Lock acquisition (mkdir is atomic on POSIX; stale-reclaim via the lib) -
# Skip lock entirely in dry-run so parallel test runs don't collide.

if [[ "${DRY_RUN}" -eq 0 ]]; then
    # A crashed/SIGKILLed prior holder (no EXIT trap) left a stranded lock; the
    # lib reclaims it only when the holder is BOTH not-live AND aged past the TTL.
    # A genuinely LIVE holder still blocks here (mutual exclusion preserved).
    apply_lock_acquire "${LOCK_DIR}"
    if [[ "${apply_lock_acquired}" != true ]]; then
        printf '[daemon-apply] FATAL: another apply in progress (%s)\n' \
            "${LOCK_DIR}" >&2
        exit 4
    fi
    # Exit trap: release the lock dir (only if we STILL own it — a reclaimer may
    # have taken over). The transaction is git-free (before-image copy + atomic
    # restore), so there is no stash to pop on exit — only the lock dir to
    # reclaim. rm -rf (via the lib), not rmdir, because the dir now holds the
    # holder pid file.
    # shellcheck disable=SC2064
    trap "apply_lock_release '${LOCK_DIR}'" EXIT
    trap 'stop_on_signal 130' INT
    trap 'stop_on_signal 143' TERM
fi

# -- Helpers ---------------------------------------------------------------

# already_applied — return 0 (true) if a matching applied row already exists in
# today's applied log.
#
# The dedup key is the 4-tuple (pattern_label, target_file, cycle_date,
# proposal_id), NOT just (pattern_label, target_file): backlog proposals can
# share one pattern_label across targets, so keying on label+target alone
# collapses genuinely-distinct improvements after the first per-agent apply.
# Adding cycle_date+id lets distinct-cycle proposals drain while still skipping a
# true re-attempt of the SAME (cycle_date,id) proposal (real idempotency).
#
# Backward-compat: report-path patches carry empty cycle/id; an applied row
# written without those fields (legacy) compares equal only when the caller also
# passes empty cycle/id — preserving the original label+target behavior there.
already_applied() {
    local label="$1"
    local target="$2"
    local cycle="$3"
    local proposal_id="$4"
    [[ -f "${APPLIED_LOG}" ]] || return 1
    python3 -I -S - "${APPLIED_LOG}" "${label}" "${target}" "${cycle}" "${proposal_id}" <<'PY'
import json, sys
log_path = sys.argv[1]
want_label, want_target, want_cycle, want_id = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
try:
    with open(log_path, "r", encoding="utf-8") as fh:
        for raw in fh:
            raw = raw.strip()
            if not raw:
                continue
            try:
                row = json.loads(raw)
            except ValueError:
                continue
            if row.get("status") != "applied":
                continue
            if row.get("pattern_label") != want_label:
                continue
            if row.get("target_file") != want_target:
                continue
            # cycle_date + proposal_id complete the key. Missing fields on the
            # logged row coerce to "" so a legacy (label,target)-only applied row
            # still matches a current (label,target,"","") lookup.
            if str(row.get("cycle_date", "")) != want_cycle:
                continue
            if str(row.get("proposal_id", "")) != want_id:
                continue
            sys.exit(0)
except OSError:
    pass
sys.exit(1)
PY
}

# extract_body_auto_patches — emit one JSON object per body-auto patch on stdout.
# Delegates to python3 to avoid jq-dependence (jq is optional).
#
# Requires classification == "body-auto" AND approval_tier == "auto" AND a
# haiku_status of 'ok*' (the JSON-side mirror of the single path's generation-
# outcome check, assert_generation_outcome), so only patches that BOTH passed pre-verify
# (4-axis verification in daemon_cycle.py) AND were Haiku quality-screened reach
# auto-apply. "auto" tier routes other values upstream:
#   - "safety"  → monitor #improvement safety queue (explicit user approval)
#   - ""        → upstream auto-reject (recoverable quality issues already
#                 absorbed by the retry; non-safety pre-verify failures do NOT
#                 generate a user-approval row)
#
# haiku_status gate: without it a non-ok haiku_status body-auto patch would
# auto-apply in psql-absent (degraded) mode. It mirrors
# assert_generation_outcome: a 'ok*' haiku_status (ok / ok:retried /
# ok:fuzzy-parsed) is required, fail-CLOSED on skipped:*/error:/empty/missing
# (NULL → ineligible, never an implicit pass). Operator carve-out: an operator
# who sets AUTOAGENT_ALLOW_HAIKU_SKIP=1 may force-admit haiku-skipped patches
# (LOUD non-silent WARN), identical to the single path's escape hatch. Logic is
# equivalent to daemon_cycle.is_apply_eligible_patch_dict (the SoT predicate this
# heredoc is the runtime enforcer for).
extract_body_auto_patches() {
    local report="$1"
    local allow_haiku_skip=0
    if is_haiku_skip_override_set "body-auto patches in ${report}"; then
        allow_haiku_skip=1
    fi

    python3 -I -S - "${report}" "${allow_haiku_skip}" <<'PY'
import json, os, stat, sys
report_path = sys.argv[1]
allow_haiku_skip = sys.argv[2] == "1"
# Every unreadable shape exits with ONE named line (exit 22 upstream), never an uncaught traceback.
# Classes enumerated by exception hierarchy, not by content shape: OSError (open/read, a dangling
# link included), ValueError (decode), RecursionError (decoder depth).
try:
    # Refused BEFORE open, on link-following stat: a FIFO names a cause instead of blocking on a
    # writer that never comes, while a symlink to a real report stays readable.
    if not stat.S_ISREG(os.stat(report_path).st_mode):
        sys.exit("[daemon-apply] report %s: not a regular file" % report_path)
    with open(report_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
except OSError as exc:
    sys.exit("[daemon-apply] report %s: cannot be opened or read (%s)" % (report_path, exc))
except ValueError as exc:  # JSONDecodeError and UnicodeDecodeError both subclass it
    sys.exit("[daemon-apply] report %s: not UTF-8 JSON (%s)" % (report_path, exc))
except RecursionError as exc:
    sys.exit("[daemon-apply] report %s: nested too deeply to decode (%s)" % (report_path, exc))
# `{}` as patches would otherwise iterate as zero patches.
patches = data.get("patches", []) if isinstance(data, dict) else None
if not isinstance(patches, list) or not all(isinstance(patch, dict) for patch in patches):
    sys.exit("[daemon-apply] report %s: not a JSON object with a patches list of objects" % report_path)
for patch in patches:
    if patch.get("classification") != "body-auto":
        continue
    if patch.get("approval_tier") != "auto":
        continue
    # Pre-verify gate (fail-CLOSED): the 4-axis pre-verify MUST have
    # passed. Strict True match (NULL/False/absent excluded) mirrors the backlog
    # SELECT `pre_verify_passed = true` so the psql-absent JSON fallback cannot
    # auto-apply a report row that skipped/failed pre-verify. Not covered by the
    # operator haiku-skip carve-out — pre-verify is a hard gate on both paths.
    if patch.get("pre_verify_passed") is not True:
        continue
    # Haiku-skip gate (fail-CLOSED): the diff's Haiku generation outcome MUST
    # be an 'ok*' verdict. A missing/empty/None/skipped:*/error: status is
    # excluded UNLESS the operator carve-out is engaged. `or ""` coerces an
    # explicit JSON null so str(None) -> "None" can never slip past startswith.
    # Mirrors daemon_cycle.is_apply_eligible_haiku_status + assert_generation_outcome.
    haiku_status = str(patch.get("haiku_status", "") or "")
    if not allow_haiku_skip and not haiku_status.startswith("ok"):
        continue
    sys.stdout.write(json.dumps(patch, ensure_ascii=False) + "\n")
PY
}

# is_haiku_skip_override_set SUBJECT — 0 when the operator carve-out is truthy (default off = fail-closed),
# WARNing that SUBJECT bypasses the haiku-skip guard so the bypass is never silent. Both patch sources call it.
is_haiku_skip_override_set() {
    case "${AUTOAGENT_ALLOW_HAIKU_SKIP:-0}" in
        1 | true | TRUE | yes | YES) ;;
        *) return 1 ;;
    esac
    printf '[daemon-apply] WARN haiku-skip guard BYPASSED by operator (AUTOAGENT_ALLOW_HAIKU_SKIP set) — %s may apply with a non-ok haiku_status (generation outcome skipped/failed)\n' \
        "$1" >&2
}

# backlog_source_available — 0 (true) when PG backlog selection is usable.
# Requires psql on PATH AND not dry-run (dry-run must stay DB-side-effect-free
# AND deterministic against a report fixture). When false, the caller falls
# back to the today-only JSON report path (extract_body_auto_patches).
backlog_source_available() {
    [[ "${DRY_RUN}" -eq 0 ]] || return 1
    command -v psql >/dev/null 2>&1
}

# reassemble_proposal_rows — shared transform for BOTH the batch backlog SELECT
# and the single-proposal SELECT: reads pipe-separated psql rows on stdin
# (6 fields: id|cycle_date|label_b64|agent_b64|target_b64|diff_b64) and
# emits one canonical patch JSON object per row on stdout. The two selectors
# differ only in their WHERE clause; the row shape + reassembly is identical, so
# this lives once (DRY) and both call it.
# Every free-text column arrives as un-wrapped base64 (SELECT-side translate strips PG's 76-char
# wrap), so no '|' or newline in stored text can shift a field. Returns non-zero on a row that does
# not decode — skipping it would read as a smaller backlog, blanking it would apply garbage.
# SC2259: python source captured in a var, psql rows passed via here-string.
reassemble_proposal_rows() {
    local rows_in="$1"
    local _py_reassemble
    _py_reassemble="$(cat <<'PY'
import base64, json, sys

def decode(name, value, row_id):
    try:
        return base64.b64decode(value, validate=True).decode("utf-8")
    except ValueError as exc:  # binascii.Error and UnicodeDecodeError both subclass it
        sys.exit("[daemon-apply] ERROR proposal row unreadable id=%r: %s is not base64 UTF-8 (%s)"
                 % (row_id[:20], name, exc))

for raw in sys.stdin:
    raw = raw.rstrip("\n")
    if not raw:
        continue
    parts = raw.split("|")
    if len(parts) != 6:
        sys.exit("[daemon-apply] ERROR proposal row unreadable id=%r: %d fields, expected 6"
                 % (parts[0][:20], len(parts)))
    row_id, cycle_date = parts[0], parts[1]
    pattern_label, target_agent, target_file, proposed_diff = (
        decode(name, value, row_id)
        for name, value in zip(
            ("pattern_label", "target_agent", "target_file", "proposed_diff"), parts[2:]
        )
    )
    sys.stdout.write(
        json.dumps(
            {
                "pattern_label": pattern_label,
                "pattern_agent": target_agent,
                "target_file": target_file,
                "proposed_diff": proposed_diff,
                # Per-row cycle_date drives the status UPDATE; backlog rows span
                # several cycles so we must keep each row own date (not today).
                "cycle_date": cycle_date,
                # id is part of the dedup key (pattern_label,target_file,
                # cycle_date,id) so distinct-cycle proposals for one agent are
                # NOT collapsed by already_applied.
                "proposal_id": row_id,
            },
            ensure_ascii=False,
        )
        + "\n"
    )
PY
)"
    python3 -I -S -c "${_py_reassemble}" <<<"${rows_in}"
}

# extract_backlog_patches — emit one JSON object per eligible auto-apply patch
# from the cross-cycle PG backlog, OLDEST-FIRST, on stdout (same shape as
# extract_body_auto_patches so the main loop is source-agnostic).
#
# Selection contract (auto-apply gate — safety-tier rows excluded by design):
#   approval_tier   = 'auto'    (safety tier stays pending for user approval —
#                                hard boundary, core-security.md High-impact actions)
#   classification  = 'apply'   (PG enum; 'body-auto' is the JSON-side label)
#   pre_verify_passed = true    (4-axis pre-verify gate)
#   status          = 'pending' (idempotency gate — applied rows self-exclude)
#   ORDER BY cycle_date ASC, id ASC  → stale backlog drains before fresh rows
#   NO SQL LIMIT                → return the ENTIRE eligible pending backlog so
#                                 the caller can (a) anomaly-check the TRUE total
#                                 against ANOMALY_THRESHOLD and (b) drain all of
#                                 it. The optional --limit manual override is an
#                                 in-loop processing throttle, NOT a SQL cap, so
#                                 the anomaly detector always sees the full count.
#
# psql emits one pipe-separated row per patch; every free-text column is base64-encoded
# to survive embedded newlines/pipes across the psql→shell→python boundary.
# python re-assembles each row into the canonical patch JSON object.
# Returns 1 when the query fails, 2 when a row is unreadable (exit 21 vs 23 upstream).
# Unix socket auth via -d glass_atrium (no -h, no host=).
extract_backlog_patches() {
    local psql_out psql_err psql_rc
    psql_err="$(mktemp -t autoagent-backlog.XXXXXX)"
    # shellcheck disable=SC2064
    trap "delete_scratch_files '${psql_err}'" RETURN

    if psql_out="$(
        psql -d glass_atrium -v ON_ERROR_STOP=1 -tAq -F'|' \
            2>"${psql_err}" <<'PSQL'
SELECT id,
       cycle_date,
       translate(encode(convert_to(pattern_label, 'UTF8'), 'base64'), E'\n', ''),
       translate(encode(convert_to(coalesce(target_agent, ''), 'UTF8'), 'base64'), E'\n', ''),
       translate(encode(convert_to(target_file, 'UTF8'), 'base64'), E'\n', ''),
       translate(encode(convert_to(coalesce(proposed_diff, ''), 'UTF8'), 'base64'), E'\n', '')
FROM core.autoagent_proposals
WHERE approval_tier      = 'auto'::core."ApprovalTier"
  AND classification     = 'apply'::core."ProposalClassification"
  AND pre_verify_passed  = true
  AND status             = 'pending'::core."ProposalStatus"
  -- Confidence floor: EXPLICIT positive allowlist of apply-eligible
  -- promotion tiers — the QUALITY GATE on unattended auto-apply. Unattended
  -- candidate-tier apply is live by explicit user approval; this floor (not a
  -- blanket brake) is what keeps it safe. Widening the allowlist (adding
  -- 'mention') requires explicit user approval.
  -- The floor token 'mention' (the label run_cycle stamps on every row + the
  -- fail-CLOSED floor state of the loop) is deliberately ABSENT, so
  -- it is excluded. NULL (legacy/pre-feature rows) + '' (explicit BYPASS,
  -- floorless) + the four above-floor labels (candidate / proposal /
  -- instruction-edit / skill-candidate) all PASS. Behaviorally identical to a plain
  -- `IS DISTINCT FROM 'mention'` on current data, but stating the intent
  -- POSITIVELY makes a future column-default flip ('' -> 'mention') unable to
  -- silently INVERT flag-OFF behavior: an eligible row must MATCH the allowlist,
  -- never merely differ from one excluded token. promotion_tier is text
  -- (String?), so no enum cast needed.
  AND (
        promotion_tier IS NULL
     OR promotion_tier IN (
            '',                  -- BYPASS (operator OFF, floorless)
            'candidate',         -- above floor (label only)
            'proposal',          -- above floor (label only)
            'instruction-edit',  -- terminal: Tier-1 Auto (non-frontmatter)
            'skill-candidate'    -- terminal: Tier-2 user_pending (frontmatter)
        )
      )
ORDER BY cycle_date ASC, id ASC;
PSQL
    )"; then
        psql_rc=0
    else
        psql_rc=$?
    fi

    if [[ "${psql_rc}" -ne 0 ]]; then
        local err_msg
        err_msg="$(tr '\n' ' ' <"${psql_err}" | cut -c1-200)"
        printf '[daemon-apply] ERROR backlog_query failed rc=%d err=%s\n' \
            "${psql_rc}" "${err_msg}" >&2
        return 1
    fi

    # Reassemble pipe-separated rows into canonical patch JSON (shared transform).
    reassemble_proposal_rows "${psql_out}" || return 2
}

# extract_single_proposal — single-proposal lookup. Print the psql row for id=PROPOSAL_ID on stdout
# (nothing when the id is absent); return 1 when the query fails. Row grammar: the backlog's 6 fields,
# then status, approval_tier and haiku_status (NULL → ''), which select_single_proposal branches on,
# then generator_input_version, which the landing-zone guard reads ('' when NULL, or when the column
# is absent: read through to_jsonb, so a missing migration keeps its own exit instead of failing here).
#
# Selection contract (DELIBERATELY different from the batch backlog):
#   id = :'pid' ONLY          → no status / approval_tier / haiku_status predicate: a not-found, a
#                               terminal row, a non-auto tier and a non-ok generation outcome each keep
#                               their own exit instead of all reading as zero rows.
#   approval_tier selected    → assert_approval_tier refuses a non-auto row to every actor but
#                               monitor-user (exit 28): only the user's click substitutes for the safety
#                               gate; graduation and the machine default reach this path too.
#   NO pre_verify_passed filter → user judgment takes priority over the 4-axis pre-verify gate.
# The generation outcome is NOT bypassed — assert_generation_outcome enforces it. Every field before
# haiku_status is a psql scalar, base64 or an enum, so none can hold a '|'; one inside haiku_status can
# only widen the last field, and the guard reads an input version it cannot parse as none.
# Unix socket auth via -d glass_atrium.
extract_single_proposal() {
    local psql_out psql_err psql_rc
    psql_err="$(mktemp -t autoagent-single.XXXXXX)"
    # shellcheck disable=SC2064
    trap "delete_scratch_files '${psql_err}'" RETURN

    if psql_out="$(
        psql -d glass_atrium -v ON_ERROR_STOP=1 -tAq -F'|' \
            -v "pid=${PROPOSAL_ID}" \
            2>"${psql_err}" <<'PSQL'
SELECT id,
       cycle_date,
       translate(encode(convert_to(pattern_label, 'UTF8'), 'base64'), E'\n', ''),
       translate(encode(convert_to(coalesce(target_agent, ''), 'UTF8'), 'base64'), E'\n', ''),
       translate(encode(convert_to(target_file, 'UTF8'), 'base64'), E'\n', ''),
       translate(encode(convert_to(coalesce(proposed_diff, ''), 'UTF8'), 'base64'), E'\n', ''),
       status,
       approval_tier,
       coalesce(haiku_status, ''),
       coalesce(to_jsonb(proposal) ->> 'generator_input_version', '')
FROM core.autoagent_proposals AS proposal
WHERE id::text = :'pid';
PSQL
    )"; then
        psql_rc=0
    else
        psql_rc=$?
    fi

    if [[ "${psql_rc}" -ne 0 ]]; then
        local err_msg
        err_msg="$(tr '\n' ' ' <"${psql_err}" | cut -c1-200)"
        printf '[daemon-apply] ERROR single_proposal_query failed rc=%d id=%s err=%s\n' \
            "${psql_rc}" "${PROPOSAL_ID}" "${err_msg}" >&2
        return 1
    fi
    printf '%s' "${psql_out}"
}

# select_single_proposal — set PATCH_ROWS to proposal PROPOSAL_ID, SINGLE_HAIKU_STATUS to its
# generation outcome and SINGLE_INPUT_VERSION to its generator input version, or exit:
# 21 lookup failed · 19 not found · 23 row unreadable · 8 already
# terminal · 25 record table unconfirmed (not on a dry run) · 27 refused on its live trial's decision
# state · 28 refused on its approval tier — both ahead of the parked guard and the outcome refusal,
# whose remedy (Reject) is wrong for a row a trial or the tier gate holds.
# The outcome refusal (20) waits for the parked guard, whose exit 18 is the better remedy
# for a row tripping both. The lookup is captured, not read through `< <(…)`, which would drop its
# return code. The row is reassembled before its status is trusted: a row that does not decode, or
# answers for another id, has no status worth branching on.
select_single_proposal() {
    local lookup_out patch_row row_id cycle_date label agent target diff_b64 status approval_tier haiku_status input_version
    if ! lookup_out="$(extract_single_proposal)"; then
        printf '[daemon-apply] FATAL: proposal id=%s lookup failed — nothing applied (DB query error, not a no-op)\n' \
            "${PROPOSAL_ID}" >&2
        exit 21
    fi
    if [[ -z "${lookup_out}" ]]; then
        printf '[daemon-apply] proposal id=%s not found — no-op\n' "${PROPOSAL_ID}" >&2
        exit 19
    fi
    IFS='|' read -r row_id cycle_date label agent target diff_b64 status approval_tier haiku_status input_version <<<"${lookup_out}"
    if [[ "${row_id}" != "${PROPOSAL_ID}" ]] \
        || ! patch_row="$(reassemble_proposal_rows "${row_id}|${cycle_date}|${label}|${agent}|${target}|${diff_b64}")"; then
        printf '[daemon-apply] FATAL: proposal id=%s row is unreadable — nothing applied (stored row data, not a DB outage)\n' \
            "${PROPOSAL_ID}" >&2
        exit 23
    fi
    case "${status}" in
        applied | rejected | approved | reverted | unadjudicated)
            printf '[daemon-apply] proposal id=%s already terminal (status=%s) — no-op\n' \
                "${PROPOSAL_ID}" "${status}" >&2
            exit 8
            ;;
        *) ;;
    esac
    # record table first: its migration precedes the ledger's → an un-migrated install answers 25 + its remedy
    if [[ "${DRY_RUN}" -eq 0 ]]; then
        assert_apply_record_table
    fi
    assert_trial_decision_state "${approval_tier}"
    assert_expected_diff "${diff_b64}"
    assert_sealed_row "${agent}" "${target}"
    assert_approval_tier "${approval_tier}"
    PATCH_ROWS=("${patch_row}")
    SINGLE_HAIKU_STATUS="${haiku_status}"
    SINGLE_INPUT_VERSION="${input_version}"
}

# assert_trial_decision_state TIER — exit 27 unless the live trial that pre-registered PROPOSAL_ID lets
# REVIEW_ACTOR apply it: won → the machine actor alone, the cycle's graduation, carrying the
# pre-registered hash its landing must match (TRIAL_TEXT_SHA256) and refused with exit 29 unless
# the call names the row graduation verified (EXPECT_TEXT_SHA256) · open or decided without a win →
# nobody · no such trial, TIER auto → monitor-user alone · no such trial, any other TIER → not
# judged here, the tier gate's (assert_approval_tier, exit 28).
# Why the machine actor needs the trial: the cycle stores an `auto` row pending only with its
# pre-registration, and graduation of a win is the machine actor's one apply call, so a
# machine-actor call on an `auto` row no trial names is not the cycle's.
# The row's status adds no leg: a won row drained to snoozed is still the machine actor's alone.
# A read that fails or answers anything but one state line is refused too — a trial that cannot
# be read is never "no trial".
# Both lines from a subshell, for assert_approval_tier's reason: an EINTR'd in-shell printf would exit 1.
assert_trial_decision_state() {
    local answer leg grammar='^(open|won|decided)\|[0-9a-f]*$'
    if ! answer="$(get_trial_decision_state)"; then
        answer='unread'
    fi
    if [[ -n "${answer}" ]] && ! [[ "${answer}" =~ ${grammar} ]]; then
        (printf '[daemon-apply] FATAL: proposal id=%s live-trial decision state could not be read — nothing applied (never read as no trial)\n' \
            "${PROPOSAL_ID}") >&2 || true # GA-ABSORB[handled@exit 27]: the exit is the verdict
        exit 27
    fi
    case "${answer%%|*}" in
        '')
            # graduation verified a trial: a proposal no trial names now is not the one it verified
            if [[ -n "${EXPECT_TEXT_SHA256}" ]]; then
                refuse_unexpected_row 'no live trial names it now'
            fi
            if [[ "${REVIEW_ACTOR}" == monitor-user || "$1" != auto ]]; then
                return 0
            fi
            leg="no live trial pre-registered it — actor ${REVIEW_ACTOR} applies a won trial's proposal only, and a row without a trial is monitor-user's to apply"
            ;;
        won)
            if [[ "${REVIEW_ACTOR}" == "${REVIEW_ACTOR_FLIP}" ]]; then
                # graduation names the row it verified: a machine-actor call without it is not graduation's
                if [[ -z "${EXPECT_TEXT_SHA256}" ]]; then
                    refuse_unexpected_row 'its live trial is won and the call names no verified row (--expect-diff-sha256 with --expect-text-sha256)'
                fi
                TRIAL_TEXT_SHA256="${answer#*|}"
                if [[ "${TRIAL_TEXT_SHA256}" != "${EXPECT_TEXT_SHA256}" ]]; then
                    refuse_unexpected_row "its trial's canary text hash is not the verified ${EXPECT_TEXT_SHA256}"
                fi
                assert_won_trial_seal
                return 0
            fi
            leg="its live trial is won — only the graduation actor ${REVIEW_ACTOR_FLIP} applies it"
            ;;
        open) leg='its live trial is open — no decision yet, no actor applies it' ;;
        *) leg='its live trial is decided without a win — no actor applies it' ;;
    esac
    (printf '[daemon-apply] REFUSED proposal id=%s actor=%s — %s; nothing applied, row left as it was\n' \
        "${PROPOSAL_ID}" "${REVIEW_ACTOR}" "${leg}") >&2 || true # GA-ABSORB[handled@exit 27]: the exit is the verdict
    exit 27
}

# assert_won_trial_seal — exit 29 unless the won trial's rows are the daemon's own. The expectation
# flags are the caller's word; this reads the pre-registration and the decision as stored and has
# autoagent/lib/daemon_signing.py verify both seals under the daemon key, for this proposal's own
# trial key. The sealed diff and text hashes have to be the ones the call names (assert_expected_diff
# then holds the stored diff to that same hash), and the sealed agent and target are kept for
# assert_sealed_row. A read that fails, a verifier that cannot run and a key that cannot be read
# all refuse: a trial that cannot be verified is not a verified one.
# What the check does not stop: exit code 29 in the header.
assert_won_trial_seal() {
    local evidence sealed reason sealed_diff sealed_text sealed_target sealed_agent
    local grammar='^[0-9a-f]{64}\|[0-9a-f]{64}\|[^|/]+\|[^|]+$'
    if ! evidence="$(get_trial_seal_evidence)"; then
        refuse_unexpected_row "its won trial's rows could not be read for verification"
    fi
    # stderr joins the capture: a refusal's one reason line is all the verifier prints then
    if ! sealed="$(printf '%s' "${evidence}" \
        | python3 -I -S "${SCRIPT_DIR}/lib/daemon_signing.py" verify-win "${PROPOSAL_ID}" 2>&1)"; then
        reason="${sealed%%$'\n'*}"
        refuse_unexpected_row "its won trial does not verify under the daemon key: ${reason:-the verifier gave no reason}"
    fi
    if ! [[ "${sealed}" =~ ${grammar} ]]; then
        refuse_unexpected_row "its won trial's verification answered no sealed values"
    fi
    IFS='|' read -r sealed_diff sealed_text sealed_target sealed_agent <<<"${sealed}"
    if [[ "${sealed_text}" != "${EXPECT_TEXT_SHA256}" || "${sealed_diff}" != "${EXPECT_DIFF_SHA256}" ]]; then
        refuse_unexpected_row "its trial sealed another diff or canary text than the call names"
    fi
    TRIAL_SEALED_TARGET="${sealed_target}"
    TRIAL_SEALED_AGENT="${sealed_agent}"
}

# assert_sealed_row AGENT_B64 TARGET_B64 — exit 29 unless the stored row (both fields base64 of their
# UTF-8 bytes, as the lookup encodes them) names the agent the won trial sealed and a target with
# the file name it sealed, read the way graduation reads it; no won trial was verified in this run
# → nothing checked.
assert_sealed_row() {
    local mismatch
    [[ -n "${TRIAL_SEALED_TARGET}" ]] || return 0 # GA-ABSORB[benign]: no won trial was verified, so there is no sealed row
    # GA-ABSORB[handled@refuse_unexpected_row]: a python3 that cannot run leaves the generic reason, and the row is refused
    if ! mismatch="$(python3 -I -S -c '
import base64, pathlib, sys

def get_text(encoded):
    return base64.b64decode(encoded, validate=True).decode("utf-8")

try:
    agent, target = get_text(sys.argv[1]), pathlib.PurePath(get_text(sys.argv[2])).name
except ValueError:
    sys.exit("its stored agent or target does not decode")
if agent != sys.argv[3]:
    sys.exit(f"its agent is not the agent its trial sealed ({sys.argv[3]})")
if target != sys.argv[4]:
    sys.exit(f"its target is not the target its trial sealed ({sys.argv[4]})")
' "$1" "$2" "${TRIAL_SEALED_AGENT}" "${TRIAL_SEALED_TARGET}" 2>&1)"; then
        refuse_unexpected_row "${mismatch:-its agent and target could not be compared with the sealed ones}"
    fi
}

# get_trial_seal_evidence — print, as one JSON list, every live pre-registration that names
# PROPOSAL_ID and has a decision: trial_key, agent, the pre-registration payload, the decision
# payload. Non-zero when the read fails. The verifier takes a list of exactly one.
get_trial_seal_evidence() {
    psql -d glass_atrium -v ON_ERROR_STOP=1 -tAq -v "pid=${PROPOSAL_ID}" <<'PSQL'
SELECT coalesce(json_agg(json_build_object(
         'trial_key', p.trial_key, 'agent', p.agent,
         'preregistration', p.payload, 'decision', d.payload) ORDER BY p.id), '[]'::json)
FROM core.autoagent_trial_ledger p
JOIN core.autoagent_trial_ledger d ON d.dedupe_key = p.trial_key || ':decision'
WHERE p.event = 'live-preregistration'
  AND p.payload->>'proposal_id' = :'pid';
PSQL
}

# refuse_unexpected_row REASON — exit 29: the row read here is not the one graduation verified.
refuse_unexpected_row() {
    (printf '[daemon-apply] REFUSED proposal id=%s actor=%s — %s; nothing applied, row left as it was\n' \
        "${PROPOSAL_ID}" "${REVIEW_ACTOR}" "$1") >&2 || true # GA-ABSORB[handled@exit 29]: the exit is the verdict
    exit 29
}

# assert_expected_diff DIFF_B64 — exit 29 unless the stored diff (base64 of its UTF-8 bytes, as the
# lookup encodes it) hashes to EXPECT_DIFF_SHA256; no expectation → nothing checked.
assert_expected_diff() {
    local actual
    [[ -n "${EXPECT_DIFF_SHA256}" ]] || return 0 # GA-ABSORB[benign]: no expectation was passed, so there is nothing to check
    # GA-ABSORB[handled@refuse_unexpected_row]: a stored diff that does not decode leaves actual empty, which the comparison below refuses
    if ! actual="$(python3 -I -S -c 'import base64, hashlib, sys; print(hashlib.sha256(base64.b64decode(sys.argv[1], validate=True)).hexdigest())' "$1" 2>/dev/null)"; then
        actual=''
    fi
    if [[ "${actual}" != "${EXPECT_DIFF_SHA256}" ]]; then
        refuse_unexpected_row "its stored diff is not the verified diff (sha256 ${EXPECT_DIFF_SHA256})"
    fi
}

# get_trial_decision_state — print `state|text_sha256` for the live pre-registration naming
# PROPOSAL_ID, nothing when none does; non-zero when the read fails (psql's own stderr names why).
# state: open = no <trial key>:decision row · won = that row holds a win · decided = any other
# decision. text_sha256 is the pre-registered canary text's hash ('' when the payload holds none).
get_trial_decision_state() {
    psql -d glass_atrium -v ON_ERROR_STOP=1 -tAq -F'|' -v "pid=${PROPOSAL_ID}" <<'PSQL'
SELECT CASE WHEN d.id IS NULL THEN 'open'
            WHEN d.payload->'win' IS NOT NULL THEN 'won'
            ELSE 'decided' END,
       coalesce(p.payload->'canary'->>'text_sha256', '')
FROM core.autoagent_trial_ledger p
LEFT JOIN core.autoagent_trial_ledger d ON d.dedupe_key = p.trial_key || ':decision'
WHERE p.event = 'live-preregistration'
  AND p.payload->>'proposal_id' = :'pid';
PSQL
}

# assert_approval_tier TIER — exit 28 unless TIER is auto, or REVIEW_ACTOR is monitor-user and TIER was read.
# Refusal line from a subshell: prune_backup_retention's `< <(find …)` → an un-waited child by the
# --auto-regen re-select → an EINTR'd in-shell printf would decide the exit under errexit.
assert_approval_tier() {
    local leg
    case "$1" in
        auto) return 0 ;;
        '') leg='approval tier could not be read — no actor applies it' ;;
        *)
            if [[ "${REVIEW_ACTOR}" == monitor-user ]]; then
                return 0
            fi
            leg="approval tier is $1, not auto; only monitor-user applies it"
            ;;
    esac
    (printf '[daemon-apply] REFUSED proposal id=%s actor=%s — its %s; nothing applied, row left as it was\n' \
        "${PROPOSAL_ID}" "${REVIEW_ACTOR}" "${leg}") >&2 || true # GA-ABSORB[handled@exit 28]: the exit is the verdict
    exit 28
}

# verify_target_in_agents — sanity check: target_file MUST live under AGENTS_DIR.
verify_target_in_agents() {
    local target_real
    target_real="$(ga_realpath "$1")"
    case "${target_real}" in
        "${AGENTS_DIR}"/*) return 0 ;;
        *) return 1 ;;
    esac
}

# assert_diff_in_editable_region — apply-time LANDING-ZONE guard. Confirm the
# proposal diff lands INSIDE an editable region of the CURRENT target file before
# git apply touches it. Pre-verify validates the diff in isolation; it does NOT
# check the landing zone, so a diff that passes pre-verify can still land in a
# protected (non-editable) rule section. This is the missing apply-time check.
#
# A TEXT-ANCHOR check against the
# agent files' `<!-- EDITABLE:BEGIN -->`/`<!-- EDITABLE:END -->` convention,
# INVERTED to an allowlist: a change is admissible ONLY when its anchor text sits
# inside SOME editable region. A file may hold N disjoint regions (dev-python has
# 5) → scan every BEGIN/END pair.
#
# Why TEXT-SUBSTRING, NOT `@@ -L,N +L,N @@` line numbers: `git apply --recount`
# recomputes the hunk line counts from the body, so the header line numbers are
# unreliable for the landing decision. We anchor on the diff body content found
# (or not) inside the file's editable regions.
#
# Verdict (single token on the python stdout, branched below):
#   ok            — every hunk positively anchors inside some editable region.
#   no_marker     — the target file has NO editable region at all → fail-closed.
#   out_of_region — a hunk anchor lands outside every region, OR a hunk has no
#                   in-region anchor at all (pure-add into a protected zone), OR an
#                   addition at a region's first or last line that git does not apply,
#                   or that a row of an earlier generator input set, or of none, holds.
#   table_break   — every hunk anchors in-region, but an added non-pipe line lands
#                   between two GFM table rows (splits a table) → fail-closed (the
#                   apply-side catch: an in-region insert that corrupts a table).
#   outside_region_changed — the diff, applied to a scratch copy with the apply's own
#                   flags, changes a byte outside the editable regions (frontmatter,
#                   a marker line, a protected section). The anchor scan reads text
#                   and is satisfiable by coincidence (`---` is a substring of every
#                   table delimiter row); this positional check is what decides.
#   marker_changed — the scratch apply adds or drops an EDITABLE marker.
#   foreign_target — the patch, as git reads it, touches a path other than the target.
#   dry_run_error — the scratch apply could not run → fail-closed (loud).
#   header_less   — the diff has no '--- '/'+++ ' headers → a Strategy-B EOF-append
#                   fragment, which by construction lands at EOF OUTSIDE any region.
#   read_error    — the target file could not be read → fail-closed (loud).
#
# Returns 0 ONLY on the 'ok' verdict; every other verdict → return 1 (fail-closed)
# AFTER a loud named emit_log. The guard's OWN read must loud-fail — NO 2>/dev/null
# absorption on the python call (a swallowed guard failure would silently pass-
# through, the exact Precondition Loud-Fail anti-pattern). The guard is
# lib/landing_zone_guard.py (LANDING_ZONE_GUARD_PY); the diff is fed on stdin.
#
# Args: target (the real, git-facing agent file) · diff (proposed_diff) ·
#       label · diff_target (for the reject log attribution).
assert_diff_in_editable_region() {
    local target="$1"
    local diff="$2"
    local label="${3:-}"
    local diff_target="${4:-}"

    # Loud read: no 2>/dev/null absorption on the guard call, so a non-zero exit
    # or empty/non-ok verdict from python3 is treated as a fail-closed reject by
    # the verdict check below. A missing guard file is such an exit; the diff is
    # fed on stdin.
    local verdict
    verdict="$(printf '%s' "${diff}" | python3 "${LANDING_ZONE_GUARD_PY}" "${target}" "${SINGLE_INPUT_VERSION:-}")"

    if [[ "${verdict}" == "ok" ]]; then
        return 0
    fi

    # Fail-closed: any non-ok verdict rejects. Loud named emit_log + WARN.
    printf '[daemon-apply] WARN landing_zone_reject verdict=%s target=%s pattern=%s (diff does not land inside an editable region; rejected, row kept pending)\n' \
        "${verdict}" "${target}" "${label}" >&2
    emit_log "$(printf '{"ts":%s,"status":"reject","reason":"landing_zone_reject","verdict":%s,"pattern_label":%s,"target_file":%s}' \
        "$(ts_now_json)" \
        "$(printf '%s' "${verdict}" | json_escape)" \
        "$(printf '%s' "${label}" | json_escape)" \
        "$(printf '%s' "${diff_target:-${target}}" | json_escape)")"
    return 1
}

# assert_removal_evidence — apply-time REMOVAL gate. The loop may only delete a
# line it can POINT AT: every declared removal must match exactly one line of the
# CURRENT target, inside an editable region, and must not be a protected line.
# The rule itself lives on the python side (daemon_cycle.py
# `verify_removal_evidence`) — this is its shell caller, and this script gains NO
# second dry-run convention: --dry-run short-circuits the whole iteration long
# before this point, so a dry-run invocation never removes regardless of the
# opt-in variable.
#
# The declared set is derived from the STORED diff about to be applied, so it
# cannot desync from what lands and it covers removals that never entered the
# repair path — which is the majority path.
#
# Outcome travels in two globals (the caller picks the counter bucket):
#   REMOVAL_VERDICT       — no_removal | dry_run | marker_guard_absent | the
#                           python verdict token (no_match, multiple_match,
#                           out_of_region, protected, ambiguous_removal_set,
#                           unreadable)
#   REMOVAL_DECLARED_FILE — set ONLY on the armed live path; verify_patched
#                           asserts the absent multiset equals its content.
#
# Returns 0 = proceed with the apply · 1 = do NOT apply (every non-ok verdict,
# and the un-armed dry-run report). Fail-CLOSED throughout: an unreadable or
# unparseable verdict refuses, because a removal defect is an absence nobody
# reads on a loop that writes live bodies unattended.
assert_removal_evidence() {
    local target="$1"
    local diff="$2"
    local label="${3:-}"
    local diff_target="${4:-}"

    REMOVAL_VERDICT=""
    REMOVAL_DECLARED_FILE=""

    # Loud read (same contract as the landing-zone guard above): no absorption on
    # the python call, so a crash aborts rather than passing through.
    local evidence
    evidence="$(printf '%s' "${diff}" | "${PKG_PYTHON}" "${DAEMON_CYCLE_PY}" \
        --removal-evidence --target "${target}")"

    local header verdict live count
    header="${evidence%%$'\n'*}"
    IFS=$'\t' read -r verdict live count <<<"${header}"
    [[ -n "${verdict}" ]] || verdict="unreadable"
    REMOVAL_VERDICT="${verdict}"

    # Dominant path: the diff declares no removal at all → nothing to gate.
    if [[ "${verdict}" == "no_removal" ]]; then
        return 0
    fi

    if [[ "${verdict}" != "ok" ]]; then
        printf '[daemon-apply] WARN removal_evidence_reject verdict=%s target=%s pattern=%s (declared removal set not evidenced; whole diff refused, row kept pending)\n' \
            "${verdict}" "${target}" "${label}" >&2
        emit_log "$(printf '{"ts":%s,"status":"reject","reason":"removal_evidence_reject","verdict":%s,"pattern_label":%s,"target_file":%s}' \
            "$(ts_now_json)" \
            "$(printf '%s' "${verdict}" | json_escape)" \
            "$(printf '%s' "${label}" | json_escape)" \
            "$(printf '%s' "${diff_target:-${target}}" | json_escape)")"
        return 1
    fi

    # Precondition, enforced by the ARTIFACT: a deletion power without the guard
    # that detects a wrong deletion is privilege escalation, not a feature. If this
    # file is ever split from the marker check, the live path refuses loudly instead
    # of removing unwatched.
    # Captured, not piped: a multi-line declare -f into an early-exit grep can read as absent.
    local verify_body
    verify_body="$(declare -f verify_patched)" || verify_body=""
    if [[ "${verify_body}" != *'EDITABLE:BEGIN'* ]]; then
        REMOVAL_VERDICT="marker_guard_absent"
        printf '[daemon-apply] FATAL removal_gate_precondition: verify_patched carries NO editable-region marker check — refusing live removal for target=%s pattern=%s (row kept pending)\n' \
            "${target}" "${label}" >&2
        emit_log "$(printf '{"ts":%s,"status":"reject","reason":"removal_gate_precondition","pattern_label":%s,"target_file":%s}' \
            "$(ts_now_json)" \
            "$(printf '%s' "${label}" | json_escape)" \
            "$(printf '%s' "${diff_target:-${target}}" | json_escape)")"
        return 1
    fi

    local declared
    declared="$(printf '%s' "${evidence}" | tail -n +2)"

    if [[ "${live}" != "1" ]]; then
        REMOVAL_VERDICT="dry_run"
        # Membership, not just a count: this line IS the promotion evidence an
        # operator reads back before arming AUTOAGENT_REMOVAL_LIVE.
        printf '[daemon-apply] removal_dry_run would-remove=%s target=%s pattern=%s members=[%s]\n' \
            "${count}" "${target}" "${label}" "$(printf '%s' "${declared}" | tr '\n' '|')" >&2
        emit_log "$(printf '{"ts":%s,"status":"skip","reason":"removal_dry_run","would_remove":%s,"pattern_label":%s,"target_file":%s,"members":%s}' \
            "$(ts_now_json)" \
            "$(printf '%s' "${count}" | json_escape)" \
            "$(printf '%s' "${label}" | json_escape)" \
            "$(printf '%s' "${diff_target:-${target}}" | json_escape)" \
            "$(printf '%s' "${declared}" | tr '\n' '|' | json_escape)")"
        return 1
    fi

    REMOVAL_DECLARED_FILE="$(mktemp -t autoagent-removal.XXXXXX)"
    printf '%s\n' "${declared}" >"${REMOVAL_DECLARED_FILE}"
    printf '[daemon-apply] removal_live armed removals=%s target=%s pattern=%s\n' \
        "${count}" "${target}" "${label}" >&2
    return 0
}

# diff_shape_violation — print why a stored diff is NOT a plain text edit of the
# one target file, and return 1; return 0 (printing nothing) when it is.
#
# The landing-zone and removal gates read only hunk bodies and '---'/'+++'
# pairs. `git apply` also honours git extended headers — a binary section
# (GIT binary patch) replaces a file wholesale, 'rename from'/'copy from'
# lands one file over another, 'new file mode' creates one — so a stored row
# carrying one legitimate hunk plus such a section would pass every gate and
# then rewrite OTHER agent bodies outside any editable region (and outside the
# before-image this transaction restores).
#
# The rules have one copy, daemon_cycle_parts/diff_shape.py (DIFF_SHAPE_PY): the
# cycle imports it for the diff it is about to store, and this function runs the
# same file for the row it is about to apply, which also covers a row written to
# the DB directly. Exit 1 with a reason is a violation. Any other non-zero exit,
# or a violation with no reason, is a check that did not run: the row is refused
# on it too, the gate never passes by failing to answer.
#
# shellcheck disable=SC2329  # called only from apply_diff, itself reached only through a callback
diff_shape_violation() {
    local target_base="$1"
    local diff_file="$2"
    local reason rc=0
    # the helper's stderr stays on the log; its exit is read below
    reason="$(python3 "${DIFF_SHAPE_PY}" shape "${target_base}" "${diff_file}")" || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
        return 0
    fi
    if [[ "${rc}" -ne 1 || -z "${reason}" ]]; then
        reason="the shape check did not run (exit ${rc})"
    fi
    printf '%s' "${reason}"
    return 1
}

# apply_diff — write proposal patch to a tempfile and apply.
# Return codes (caller branches on the specific value):
#   0 — applied. Either Strategy A (unified diff landed at its intended mid-file
#       location via `git apply --recount`) OR Strategy B (a header-LESS
#       append-only fragment, whose only valid location IS end-of-file — this is
#       intended behavior for fragment-style proposals, NOT a mis-application).
#   3 — skip: the diff HAS unified-diff headers (it declares a target
#       location) but `git apply --recount` rejected it (stale/drifted/
#       un-recountable). We do NOT silently EOF-append a located diff — a
#       wrong-location patch recorded as success is a silent mis-application.
#       No bytes written; caller leaves the row pending
#       (no applied count, no PG flip) so regen can reprocess it.
#   1 — malformed input (caller's patch_apply_failed path), no bytes written:
#       a header-less fragment with NO extractable '+' content, OR a located
#       diff git reads as anything but a content edit of this one target
#       (foreign_target — see the path pin in Strategy A).
#
# label/diff_target args (3rd/4th, optional) attribute the skip log to the patch.
# On rc 0 it sets APPLY_STRATEGY (recount | eof-append) — the landed record's strategy field.
#
# Boundary (why headers decide rc 3 vs Strategy B): a diff WITH '--- '/'+++ '
# headers asserts an exact target location; if --recount cannot land it there,
# appending at EOF would put it in the WRONG place — hence rc 3 skip. A diff
# WITHOUT headers asserts no location, so EOF is correct by construction.
# Conflating the two would EOF-append located diffs that failed to apply.
#
# Rationale for "skip + keep pending" over "append + mark applied" on the
# located-but-unappliable case: leaving the row pending AND appending at EOF
# would accumulate debris (the pending row is re-selected every cycle and
# re-appended unboundedly). Not appending keeps the target clean for a correct
# re-apply once regen produces a landable diff.
#
# shellcheck disable=SC2329  # called only from apply_journaled_diff (an indirect callback)
apply_diff() {
    local target="$1"
    local diff="$2"
    local label="${3:-}"
    local diff_target="${4:-}"
    local tmp
    tmp="$(mktemp -t autoagent-patch.XXXXXX)"
    local apply_err
    apply_err="$(mktemp -t autoagent-applyerr.XXXXXX)"
    # Single RETURN trap cleans BOTH tmps — a second `trap ... RETURN` would
    # REPLACE this one and leak the patch tmp.
    # shellcheck disable=SC2064
    trap "delete_scratch_files '${tmp}' '${apply_err}'" RETURN

    # Single-trailing-newline normalization (byte-level). PG's
    # proposed_diff already ends in '\n'; a blind `printf '%s\n'` would append a
    # SECOND newline → a phantom trailing empty line → `git apply --recount`
    # rescans the hunk body, counts that empty line as an extra trailing context
    # line, inflates the @@ old-count, and rejects ("patch does not apply") →
    # apply_diff rc 3 → needs_regen even for diffs that apply rc=0 manually.
    # Strip ALL trailing newlines then add EXACTLY one — idempotent whether the
    # diff arrives with a terminal newline (PG rows) or without one (still needs
    # one for git apply). bash 3.2: ${var%$'\n'} strips one, so loop.
    local diff_body="${diff}"
    while [[ "${diff_body}" == *$'\n' ]]; do
        diff_body="${diff_body%$'\n'}"
    done
    printf '%s\n' "${diff_body}" >"${tmp}"

    # Shape gate — a plain text edit of THIS target only (see
    # diff_shape_violation). Refused as malformed (rc 1): no bytes written.
    local shape_reason
    # shellcheck disable=SC2310  # the verdict is the tested condition
    if ! shape_reason="$(diff_shape_violation "$(basename -- "${diff_target:-${target}}")" "${tmp}")"; then
        printf '[daemon-apply] WARN diff_shape_reject target=%s pattern=%s reason=%s (NOT applied)\n' \
            "${target}" "${label}" "${shape_reason}" >&2
        emit_log "$(printf '{"ts":%s,"status":"error","reason":"diff_shape_reject","pattern_label":%s,"target_file":%s,"detail":%s}' \
            "$(ts_now_json)" \
            "$(printf '%s' "${label}" | json_escape)" \
            "$(printf '%s' "${diff_target:-${target}}" | json_escape)" \
            "$(printf '%s' "${shape_reason}" | json_escape)")"
        return 1
    fi

    # Strategy A — located unified diff (has '--- '/'+++ ' headers).
    if grep -q '^--- ' "${tmp}" && grep -q '^+++ ' "${tmp}"; then
        # --recount recomputes hunk @@ counts from the actual hunk body, so
        # LLM diffs with wrong counts still land at their intended mid-file spot.
        # GA: run against GIT_ROOT so the patch lands in the monorepo worktree.
        #
        # _APPLY_DIR_ARGS (module-level) prepends --directory=<pathspec> so a
        # bare-basename diff header ('--- a/<file>.md') resolves to its real
        # location (<GIT_ROOT>/agents/<file>.md). Path resolution ONLY — hunk
        # placement (mid-file insert vs EOF) is unaffected, so the rc-3
        # no-EOF-append safety invariant for located diffs is preserved.
        #
        # Path pin. The transaction's header guards (lib/git-txn.sh) read the
        # diff's header lines by their own rules; git reads them by ITS rules, and
        # only git's reading decides which file the bytes land on. So ask git, with
        # the apply's own --recount and --directory and nothing written: its
        # reading must be exactly ONE path, the row's own target. Anything else — a
        # sibling, two files, a quoted path, or a summary line (create, delete,
        # rename, copy, mode change: none is a content edit of the target) — is
        # malformed input (rc 1, no bytes written).
        # The question has one owner, the gate file's `pin` form (DIFF_SHAPE_PY →
        # get_pinned_target_violation), which the landing-zone guard's scratch run
        # asks too. Exit 1 with a reason is the refusal; any other non-zero exit
        # is a pin that did not run, and refuses the row as well.
        # A patch git cannot even parse passes here (exit 0) and is left to the
        # real apply below, which fails the same way and reports it on the
        # existing needs_regen route.
        local expected_path="${GIT_PATHSPEC%/}/${target##*/}"
        local pin_reason pin_rc=0
        pin_reason="$(python3 "${DIFF_SHAPE_PY}" pin "${expected_path}" \
            "${GIT_ROOT}" "${GIT_PATHSPEC%/}" "${tmp}")" || pin_rc=$?
        if [[ "${pin_rc}" -ne 0 ]]; then
            if [[ "${pin_rc}" -ne 1 || -z "${pin_reason}" ]]; then
                pin_reason="the path pin did not run (exit ${pin_rc})"
            fi
            printf '[daemon-apply] WARN foreign_target target=%s pattern=%s — %s; NOT applied\n' \
                "${target}" "${label}" "${pin_reason}" >&2
            return 1
        fi
        # --include narrows the real apply to that one path as well. git matches
        # it as a glob, and a pattern that fails to match makes the apply a silent
        # no-op (rc 0): a basename carrying a glob metacharacter gets no --include
        # and rests on the path pin above alone.
        local include_args=()
        case "${target##*/}" in
            *[\*\?\[\\]*) ;;
            *) include_args=("--include=${expected_path}") ;;
        esac
        if git -C "${GIT_ROOT}" apply --recount --whitespace=nowarn \
            ${_APPLY_DIR_ARGS[@]+"${_APPLY_DIR_ARGS[@]}"} \
            ${include_args[@]+"${include_args[@]}"} "${tmp}" 2>"${apply_err}"; then
            APPLY_STRATEGY="recount"
            return 0
        fi
        # A LOCATED diff that won't land. Do NOT EOF-append (wrong place +
        # debris), do NOT mark applied. Surface the ACTUAL git stderr and
        # distinguish a path/file-not-found failure from a genuine recount/context
        # reject: a path fault labeled a recount reject hides its own cause.
        local apply_stderr reason
        apply_stderr="$(cat "${apply_err}" 2>/dev/null || true)" # GA-ABSORB[handled@located-diff-WARN+emit_log-needs_regen-block]: a missing capture file still leaves the loud WARN and the needs_regen log row below
        if grep -qi 'No such file or directory' "${apply_err}"; then
            reason="apply_path_not_found"
        else
            reason="located_diff_rejected"
        fi
        printf '[daemon-apply] WARN %s target=%s pattern=%s (located diff NOT applied; NOT appending at EOF, NOT marking applied — row kept pending for regen) git_stderr=%s\n' \
            "${reason}" "${target}" "${label}" "${apply_stderr}" >&2
        emit_log "$(printf '{"ts":%s,"status":"needs_regen","reason":%s,"pattern_label":%s,"target_file":%s,"git_stderr":%s}' \
            "$(ts_now_json)" \
            "$(printf '%s' "${reason}" | json_escape)" \
            "$(printf '%s' "${label}" | json_escape)" \
            "$(printf '%s' "${diff_target:-${target}}" | json_escape)" \
            "$(printf '%s' "${apply_stderr}" | json_escape)")"
        return 3
    fi

    # Strategy B — header-LESS append-only fragment. No declared location, so
    # end-of-file is the correct (intended) placement. Strip leading '+' from
    # each line and append. This is NOT the mis-application case.
    # bash 3.2 compat: avoid heredoc inside `$(...)` — use python -c instead.
    local addition
    local _py_extract='
import sys
out = []
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    for line in fh:
        if line.startswith("+++") or line.startswith("---"):
            continue
        if line.startswith("+"):
            out.append(line[1:].rstrip("\n"))
sys.stdout.write("\n".join(out))
'
    addition="$(python3 -I -S -c "${_py_extract}" "${tmp}")"
    if [[ -n "${addition}" ]]; then
        # Ensure target ends with a newline before appending.
        if [[ -s "${target}" ]] && [[ "$(tail -c1 "${target}" | wc -l)" -eq 0 ]]; then
            printf '\n' >>"${target}"
        fi
        printf '%s\n' "${addition}" >>"${target}"
        APPLY_STRATEGY="eof-append"
        return 0
    fi

    return 1
}

# verify_patched — post-apply preservation-semantics check on the patched target.
# Return 0 = preserved (keep) · non-0 = fail (git_txn_apply restores from the
# before-image). This runs in the ONLY deterministic slot between a generated patch
# and the live harness — the pre-apply gates are all judgment.
#
# The before-image path travels through a global, so the callback signature stays
# ONE argument and the editable-merge caller's own one-arg verify callback is
# unaffected. Anchor precedence: GIT_TXN_BEFORE_IMAGE (published by git_txn_apply
# the moment capture succeeds — the exact captured path, no convention-coupled
# re-derivation) then VERIFY_BEFORE_IMAGE (caller-set fallback, the pattern
# scripts/update.sh uses; also feeds the restore-fail log strings). A
# missing/unreadable anchor is a caller-wiring gap and fails CLOSED (loud stderr +
# return 1 → git_txn_apply's atomic restore fires, row stays pending) — silently
# skipping the preservation layer would let a gutting patch through unchecked
# (Precondition Loud-Fail, shared-self-improve-hygiene).
#
# Preservation semantics — present-before implies present-after, NOT unconditional
# presence: a target that never had frontmatter is not penalized for its continued
# absence (the rules files and the global-rules file never carried frontmatter).
# Checks: non-empty · one heading · present-before frontmatter kept · editable-
# region marker COUNTS not reduced · every byte OUTSIDE the before-image's editable
# regions unchanged · the multiset of lines absent after the apply
# equal to the declared removal set (gate-armed patches only) · a won trial's
# landed lines equal to its pre-registered text (is_trialled_text_landed) · not
# shrunk below half the before-image line count.
#
# Why the marker check COUNTS rather than tests presence: a patch that deletes one
# END marker of several leaves markers present while silently merging two regions
# into one — the case a presence test passes and the one worth catching. Deleting
# a boundary widens the editable surface every later landing-zone check reasons
# against, so it is protected here, in the one deterministic slot before the bytes
# reach the live harness.
#
# Why the outside-region bytes are compared: the pre-apply landing-zone guard
# decides on a scratch copy, and this is the same question asked of the bytes the
# apply really wrote. The frontmatter is where an agent's tools, model and
# permission mode live, and it sits outside every region — so a patch that lands a
# line there (anchored on the closing `---` fence, say) keeps the first-line
# check, the marker counts and the size, and is caught only by position. A
# before-image with no region at all is left to the checks above (present-before
# semantics, as for the markers); the pre-apply guard already refuses to patch one.
#
# DEFECT CLASSES IT CANNOT DETECT: markdown has no compiler and a heading-bearing
# file IS structurally valid, so a SEMANTIC regression that keeps the frontmatter,
# the anchor, and the size — reworded guidance, an inverted rule, a present-but-
# gutted section — is undetectable in this deterministic slot by design; that class
# needs the judgment the pre-apply gates already own.
#
# shellcheck disable=SC2329
#   Invoked INDIRECTLY as the verify callback injected into git_txn_apply
#   (lib/git-txn.sh) — never called by `()` syntax in this file, so ShellCheck's
#   reachability pass cannot see the call site.
verify_patched() {
    local target="$1"
    # Retained base checks: non-empty, at least one heading line.
    [[ -s "${target}" ]] || return 1
    grep -q '^#' "${target}" || return 1

    # Preservation layer keys on the captured before-image. Precedence + the
    # fail-CLOSED contract are documented in the function header above.
    local before="${GIT_TXN_BEFORE_IMAGE:-${VERIFY_BEFORE_IMAGE:-}}"
    if [[ -z "${before}" || ! -r "${before}" ]]; then
        printf '[daemon-apply] ERROR: verify_patched preservation anchor missing/unreadable (target=%s anchor=%s) — caller-wiring gap, failing verify; atomic restore will fire\n' \
            "${target}" "${before}" >&2
        return 1
    fi

    # Frontmatter: present-before implies present-after (first line is '---').
    # Separated command substitution (not inside the [[ ]]) so head's exit is not
    # masked (SC2312) — before/target are readable, so head cannot fail here.
    local before_fm after_fm
    before_fm="$(head -n 1 "${before}")"
    after_fm="$(head -n 1 "${target}")"
    if [[ "${before_fm}" == "---" && "${after_fm}" != "---" ]]; then
        return 1
    fi

    # Editable-region markers: present-before implies present-after, per-marker
    # COUNT (rationale in the header). A marker-less before-image counts 0 and so
    # is never penalized, inheriting the same present-before semantics as the
    # frontmatter check above. awk (not `grep -c`) counts because it exits 0 on a
    # zero count — no `|| true` suppression to reason about under set -e, and no
    # `grep -c` no-match exit-1 trap.
    local marker before_markers after_markers
    for marker in '<!-- EDITABLE:BEGIN -->' '<!-- EDITABLE:END -->'; do
        before_markers="$(awk -v m="${marker}" 'index($0, m) { n++ } END { print n + 0 }' "${before}")"
        after_markers="$(awk -v m="${marker}" 'index($0, m) { n++ } END { print n + 0 }' "${target}")"
        if ((after_markers < before_markers)); then
            return 1
        fi
    done

    # Outside-region bytes: a before-image that carried editable regions may differ
    # from the result ONLY inside them (rationale in the header). The verdict is
    # lib/landing_zone_guard.py get_outside_region_verdict, the function that asks the
    # same question of a scratch copy before the apply: no_marker (the before-image
    # holds no region) and ok pass. Loud read like the guard call above: no 2>/dev/null,
    # and a guard that exits non-zero or prints nothing fails the verify.
    local outside_verdict=""
    if ! outside_verdict="$(python3 "${LANDING_ZONE_GUARD_PY}" --outside-region "${before}" "${target}")"; then
        outside_verdict=""
    fi
    case "${outside_verdict}" in
        ok | no_marker) ;;
        marker_changed | outside_region_changed)
            printf '[daemon-apply] WARN verify_patched outside_region_changed target=%s — the apply changed bytes outside the editable regions (frontmatter, a marker line or a protected section); failing verify\n' \
                "${target}" >&2
            return 1
            ;;
        *)
            printf '[daemon-apply] WARN verify_patched outside_region_unchecked target=%s — %s gave no verdict; failing verify\n' \
                "${target}" "${LANDING_ZONE_GUARD_PY}" >&2
            return 1
            ;;
    esac

    # Declared-removal multiset. Engaged ONLY when the removal gate armed THIS
    # patch (REMOVAL_DECLARED_FILE set on the live path), so every other patch
    # skips this check. Compared as MULTISETS, not as sets: a
    # body holding the same line twice with one instance declared removed must
    # verify, while both instances vanishing must not — a membership test passes
    # exactly the case worth catching. A line that vanished undeclared fails, and
    # the transaction's atomic restore is the revert.
    if [[ -n "${REMOVAL_DECLARED_FILE:-}" ]]; then
        if [[ ! -r "${REMOVAL_DECLARED_FILE}" ]]; then
            printf '[daemon-apply] ERROR: verify_patched declared-removal set unreadable (target=%s set=%s) — failing verify; atomic restore will fire\n' \
                "${target}" "${REMOVAL_DECLARED_FILE}" >&2
            return 1
        fi
        # awk consumes one after-image occurrence per before-image line, so what
        # it prints is the multiset difference (before minus after) in order.
        local absent_sorted declared_sorted
        absent_sorted="$(awk 'NR==FNR { seen[$0]++; next } { if (seen[$0] > 0) { seen[$0]--; next } print }' \
            "${target}" "${before}" | sort)"
        declared_sorted="$(sort "${REMOVAL_DECLARED_FILE}")"
        if [[ "${absent_sorted}" != "${declared_sorted}" ]]; then
            printf '[daemon-apply] WARN verify_patched removal_multiset_mismatch target=%s — the lines absent after apply are not exactly the declared removal set; failing verify\n' \
                "${target}" >&2
            return 1
        fi
    fi

    # A won trial's graduation lands exactly its pre-registered bytes (rationale: is_trialled_text_landed).
    if [[ -n "${TRIAL_TEXT_SHA256}" ]] && ! is_trialled_text_landed "${before}" "${target}"; then
        printf '[daemon-apply] WARN verify_patched trialled_text_mismatch target=%s — the landed lines are not the pre-registered text (sha256 %s); failing verify\n' \
            "${target}" "${TRIAL_TEXT_SHA256}" >&2
        return 1
    fi

    # Proportional shrink floor: keep at least half the before-image line count.
    # Guts a body-stripping patch while a normal edit (near-original size) passes.
    local before_lines after_lines
    before_lines="$(wc -l <"${before}")"
    after_lines="$(wc -l <"${target}")"
    if ((after_lines * 2 < before_lines)); then
        return 1
    fi

    return 0
}

# is_trialled_text_landed BEFORE TARGET — 0 when TARGET is BEFORE with the stored diff's added lines
# inserted, in order, as git apply wrote them, and those bytes hash to TRIAL_TEXT_SHA256.
# - written bytes, not get_canary_text → it drops an added line's CR git apply keeps → untrialled bytes, hash equal
# - whole image, not the added lines alone → git apply's write can convert other lines (core.autocrlf, eol attribute)
# - interleave, not a line diff → a diff aligns an added line equal to its neighbour either way (landing misread)
_PY_TRIALLED_TEXT_LANDED='
import hashlib, sys

def get_lines(data):
    lines = data.split(b"\n")
    tail = lines.pop()
    return [line + b"\n" for line in lines] + ([tail] if tail else [])

before, after = (get_lines(open(path, "rb").read()) for path in sys.argv[1:3])
written, kind = [], ""
for line in get_lines(sys.stdin.buffer.read().rstrip(b"\n") + b"\n"):
    if line.startswith(b"@@"):
        kind = "hunk"
    elif kind and line.startswith(b"+"):
        written.append(line[1:])
        kind = "added"
    elif line.startswith(b"\\") and kind == "added":
        written[-1] = written[-1].removesuffix(b"\n")
    elif kind:
        kind = "hunk"
reach = {0} if len(after) == len(before) + len(written) else set()
for k, line in enumerate(after):
    reach = {i + 1 for i in reach if i < len(before) and before[i] == line} | {
        i for i in reach if k - i < len(written) and written[k - i] == line}
landed = len(before) in reach and hashlib.sha256(b"".join(written)).hexdigest() == sys.argv[3]
sys.exit(0 if landed else 1)
'
# shellcheck disable=SC2329
#   Called only from verify_patched, itself invoked indirectly as git_txn_apply's verify callback.
is_trialled_text_landed() {
    printf '%s' "${PATCH_DIFF}" | python3 -I -S -c "${_PY_TRIALLED_TEXT_LANDED}" "$1" "$2" "${TRIAL_TEXT_SHA256}"
}

# short_label — first 40 chars of pattern label, sanitised for commit message.
short_label() {
    local label="$1"
    printf '%s' "${label}" | tr '\n' ' ' | cut -c1-40
}

# get_body_hash — sha256 of the target agent body as it landed, or EMPTY.
# Record-only sample, so the contract is fail-open: an absent hasher, a read
# error, or anything but a whole 64-hex digest yields empty + a loud stderr
# line. A truncated digest is worse than none — it reads as a real sample and
# compares unequal against every other apply of the same body.
get_body_hash() {
    local file="$1" raw=''
    if [[ ! -r "${file}" ]]; then
        printf '[daemon-apply] WARN provenance body_hash unreadable target=%s\n' "${file}" >&2
        return 0
    fi
    if command -v shasum >/dev/null 2>&1; then
        raw="$(shasum -a 256 -- "${file}" 2>/dev/null)" || raw='' # GA-ABSORB[handled@the 64-hex guard below]: hasher stderr is noise; its status is captured and the digest shape is validated
    elif command -v sha256sum >/dev/null 2>&1; then
        raw="$(sha256sum -- "${file}" 2>/dev/null)" || raw='' # GA-ABSORB[handled@the 64-hex guard below]: same capture-and-validate path as the shasum arm
    fi
    raw="${raw%% *}"
    if [[ ! "${raw}" =~ ^[0-9a-f]{64}$ ]]; then
        printf '[daemon-apply] WARN provenance body_hash failed target=%s\n' "${file}" >&2
        return 0
    fi
    printf '%s' "${raw}"
}

# get_model_id — the daemon's cheap-model id from the shared config helper, or
# EMPTY. The lib is sourced lazily and fail-open: unlike the apply-lock lib
# (absent → FATAL, it guards concurrency), this value gates nothing, so a
# missing lib must never fail an apply.
get_model_id() {
    local lib="${ATRIUM_CONFIG_LIB:-${SCRIPT_DIR}/../scripts/lib/atrium-config.sh}"
    if [[ ! -r "${lib}" ]]; then
        printf '[daemon-apply] WARN provenance model_id unresolved lib_missing=%s\n' "${lib}" >&2
        return 0
    fi
    # shellcheck source=../scripts/lib/atrium-config.sh
    if ! . "${lib}"; then
        printf '[daemon-apply] WARN provenance model_id unresolved lib_source_failed=%s\n' "${lib}" >&2
        return 0
    fi
    atrium_resolve_worker_model
}

# update_db_status — transition core.autoagent_proposals.status
# pending/snoozed → 'applied' (+ reviewed_at = now(), + reviewed_by = the run's
# REVIEW_ACTOR) for the (pattern_label, target_file, cycle_date) tuple of the
# just-committed patch. The flip IS a review verdict — it accepts the proposal — so
# it stamps both provenance columns.
# (snoozed is included so a user-approved snoozed proposal also lands; the
# backlog/report paths only ever select pending rows, so this is a no-op widen
# for them.)
#
# This UPDATE is the cross-cycle idempotency gate: once a row flips to
# 'applied' it leaves the next cycle's pending-backlog selection, so a patch
# can never be applied twice. The transition therefore MUST be reliable when
# the patch was sourced from the PG backlog.
#
# Two contracts, selected by the 4th arg `enforce`:
#   enforce=0 (default — JSON-report fallback path): best-effort.
#       - File commit + JSONL log are canonical truth for "applied".
#       - DB UPDATE failure / psql-absent / 0 rows → log + return 0
#         (NEVER roll back the commit, NEVER exit). Preserves legacy behavior
#         for no-DB hosts and the today-only fallback.
#   enforce=1 (backlog path): loud-fail (Precondition Loud-Fail,
#       shared-self-improve-hygiene.md). A backlog-sourced patch whose status UPDATE
#       fails (psql error OR 0 rows affected) is not counted as applied → exit 6
#       with a named stderr message and an abort row instead of swallowing. An
#       apply in flight keeps its journal then, so the next run undoes it; text that
#       was already in the file has no journal and stays.
#
# Safety:
#   - Korean label binding via psql `\set` heredoc preprocessor (-v "k=value" +
#     :'k' substitution) — no shell-level SQL string concat → no injection vector.
#   - ON_ERROR_STOP=1 surfaces per-statement failures (no silent swallow).
#   - psql stderr → captured to ${psql_err}; both rowcount and error path log.
#   - Skipped entirely in dry-run (no DB side effect from simulation).
update_db_status() {
    local label="$1"
    local target="$2"
    local cycle="$3"
    local enforce="${4:-0}"
    local proposal_id="${5:-}"

    # Dry-run = simulate-only; do NOT touch DB.
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        return 0
    fi

    # psql absent → DB sync disabled but apply still succeeds.
    # (enforce=1 is unreachable here: backlog selection requires psql, so the
    #  backlog path never reaches update_db_status without psql on PATH.)
    if ! command -v psql >/dev/null 2>&1; then
        printf '[daemon-apply] WARN db_status_update psql_not_found target=%s pattern=%s\n' \
            "${target}" "${label}" >&2
        return 0
    fi

    # What becomes of the text whose status did not change, as both exit-6 lines say it.
    local aftermath='the change was already in the file and stays there, only its status update is missing'
    if [[ -n "${APPLY_JOURNAL}" ]]; then
        aftermath='the apply is not counted, and the next run undoes it unless its row says applied or reverted by then'
    fi
    local psql_out psql_err psql_rc
    # Capture stderr separately so warnings can surface in the daemon log.
    psql_err="$(mktemp -t autoagent-dbsync.XXXXXX)"
    # shellcheck disable=SC2064
    trap "delete_scratch_files '${psql_err}'" RETURN

    # psql `-c` does NOT expand `:'var'` substitutions (per psql docs) — those
    # only work via `-f` / interactive / stdin heredoc. We pass SQL via stdin so
    # `\set`-style `:'k'` substitution happens in psql's preprocessor (NOT the
    # shell), making the binding immune to Korean strings, embedded apostrophes,
    # or shell metachars.
    # Flags:
    #   -t  = tuples-only (suppress header + row-count footer)
    #   -A  = unaligned (no padding; one field per line)
    #   -q  = quiet — suppresses the `UPDATE N` command-completion tag that
    #         heredoc-mode emits on stdout (which would otherwise be misread
    #         as a returning-id row by the awk counter below). Verified
    #         empirically: -tA alone leaves the tag visible; -tAq strips it.
    # Unix socket auth via -d glass_atrium (no -h, no host=).
    # Bind proposal_id and add a cast-safe id predicate so the UPDATE
    # flips EXACTLY the one proposal being applied — not every pending row that
    # shares (label,target,cycle_date). Two distinct proposals can collide on
    # that 3-tuple; without the id filter the first apply would flip both, and
    # the second apply would hit the enforce=1 "0 rows" loud-fail (exit 6).
    # `id::text = :'pid'` (string compare) avoids a ::bigint cast on the empty
    # report-path id; an empty :'pid' short-circuits to "no id filter" (the
    # report path keeps its (label,target,cycle) behavior).
    # Apply-time provenance, record-only: WHAT body landed and WHICH model the
    # daemon ran, sampled at the status flip. No gate, no branch, no consumer —
    # a point sample makes two applies comparable, it says nothing about the
    # window between them, so it is not a regression guard.
    # Bound as two more psql variables, never interpolated into the quoted
    # heredoc: the preprocessor substitution is the injection-free path the four
    # existing bindings already use.
    local body_hash model_id
    body_hash="$(get_body_hash "${target}")"
    model_id="$(get_model_id)"

    if psql_out="$(
        psql -d glass_atrium -v ON_ERROR_STOP=1 -tAq \
            -v "lbl=${label}" -v "tgt=${target}" -v "cd=${cycle}" -v "pid=${proposal_id}" \
            -v "bh=${body_hash}" -v "mid=${model_id}" -v "actor=${REVIEW_ACTOR}" \
            2>"${psql_err}" <<'PSQL'
UPDATE core.autoagent_proposals
SET status              = 'applied'::core."ProposalStatus",
    reviewed_at         = now(),
    reviewed_by         = :'actor',
    applied_body_sha256 = nullif(:'bh', ''),
    applied_model_id    = nullif(:'mid', '')
WHERE pattern_label = :'lbl'
  AND target_file   = :'tgt'
  AND status        IN ('pending'::core."ProposalStatus", 'snoozed'::core."ProposalStatus")
  AND cycle_date    = :'cd'::date
  AND (:'pid' = '' OR id::text = :'pid')
RETURNING id;
PSQL
    )"; then
        psql_rc=0
    else
        psql_rc=$?
    fi

    if [[ "${psql_rc}" -ne 0 ]]; then
        local err_msg
        err_msg="$(tr '\n' ' ' <"${psql_err}" | cut -c1-200)"
        printf '[daemon-apply] ERROR db_status_update failed rc=%d target=%s pattern=%s err=%s\n' \
            "${psql_rc}" "${target}" "${label}" "${err_msg}" >&2
        if [[ "${enforce}" == "1" ]]; then
            # The patch is in the agent file and its row still pending → loud-fail exit 6,
            # the journal of an apply in flight kept for the next run.
            printf '[daemon-apply] FATAL status UPDATE failed: %s target=%s pattern=%s\n' \
                "${aftermath}" "${target}" "${label}" >&2
            emit_abort_row 'status update' source_read_abort_row status_update_failed 6
            exit 6
        fi
        return 0 # best-effort: SQL failure ≠ apply failure (fallback path)
    fi

    # psql -tAc returns one id per row on stdout; count non-empty lines.
    local rows
    rows="$(printf '%s' "${psql_out}" | awk 'NF>0{n++} END{print n+0}')"

    if [[ "${rows}" -eq 0 ]]; then
        if [[ "${enforce}" == "1" ]]; then
            # The row MUST exist as pending (we just selected it). 0 rows = a concurrent
            # mutation or schema drift broke the idempotency gate → loud-fail exit 6, the
            # journal of an apply in flight kept for the next run.
            printf '[daemon-apply] FATAL status UPDATE affected 0 rows (idempotency gate broken): %s target=%s pattern=%s cycle=%s\n' \
                "${aftermath}" "${target}" "${label}" "${cycle}" >&2
            emit_abort_row 'status update' source_read_abort_row status_update_failed 6
            exit 6
        fi
        # Fallback path benign: idempotent re-run, or row already
        # approved/applied/snoozed, or cycle_date mismatch — no destructive
        # effect, just visibility.
        printf '[daemon-apply] WARN db_status_update no_matching_row target=%s pattern=%s cycle=%s\n' \
            "${target}" "${label}" "${cycle}" >&2
    else
        printf '[daemon-apply] db_status_update target=%s pattern=%s rows=%d\n' \
            "${target}" "${label}" "${rows}" >&2
    fi

    return 0
}

# -- Landed record (core.autoagent_apply_records + the applied JSONL row) --
# The record is what LANDED, read from the transaction's own before-image against the verified target —
# never the proposal text, which `git apply --recount` may land at an offset. The JSONL applied row is
# the durable copy (it survives a database drop); the table is the queryable copy, written as its own
# statement AFTER the status flip, so a record failure can never leave a landed row pending.

# assert_apply_record_table — exit 25 unless the record table exists (backlog/single, non-dry-run).
# scripts/update.sh migrates AFTER its file apply, so an updated script can run before its table exists.
assert_apply_record_table() {
    local probe_out="" probe_rc=0 err_file err_msg
    err_file="$(mktemp -t autoagent-recprobe.XXXXXX)"
    if probe_out="$(psql -d glass_atrium -v ON_ERROR_STOP=1 -tAq 2>"${err_file}" <<'PSQL'
SELECT to_regclass('core.autoagent_apply_records') IS NOT NULL;
PSQL
    )"; then
        probe_rc=0
    else
        probe_rc=$?
    fi
    err_msg="$(tr '\n' ' ' <"${err_file}" | cut -c1-200)"
    delete_scratch_files "${err_file}"
    if [[ "${probe_rc}" -eq 0 && "${probe_out}" == "t" ]]; then
        return 0
    fi
    printf '[daemon-apply] FATAL: core.autoagent_apply_records not confirmed (probe rc=%d answer=%s err=%s) — nothing applied; run the pending monitor migration\n' \
        "${probe_rc}" "${probe_out}" "${err_msg}" >&2
    emit_abort_row 'apply-record table' source_read_abort_row apply_record_table_unconfirmed 25
    exit 25
}

# get_landed_diff BEFORE AFTER — unified diff of the bytes that landed, or non-zero + a loud stderr line.
# diff exits 1 whenever the files differ — every landing — so only rc 1 with output is a diff:
# rc 0 (no byte changed) and rc >= 2 (diff error) are both failures.
get_landed_diff() {
    local before="$1" after="$2" name="${2##*/}" landed="" rc=0
    if landed="$(diff -u -L "a/${name}" -L "b/${name}" -- "${before}" "${after}")"; then
        rc=0
    else
        rc=$?
    fi
    if [[ "${rc}" -ne 1 || -z "${landed}" ]]; then
        printf '[daemon-apply] WARN apply_record landed_diff failed rc=%d target=%s\n' "${rc}" "${after}" >&2
        return 1
    fi
    printf '%s\n' "${landed}"
}

# insert_apply_record — ONE INSERT of the landed record from the loop's row globals, every value a psql
# -v binding on the quoted heredoc. Non-zero (detail on stderr) unless psql succeeds AND returns one id:
# a zero-row INSERT is a record that silently did not land. Plain INSERT — the append-only trigger
# rejects the UPDATE an ON CONFLICT clause would fire.
insert_apply_record() {
    local out="" rc=0 err_file err_msg
    err_file="$(mktemp -t autoagent-record.XXXXXX)"
    if out="$(
        psql -d glass_atrium -v ON_ERROR_STOP=1 -tAq \
            -v "pid=${patch_id}" -v "cd=${patch_cycle}" -v "lbl=${PATCH_LABEL}" -v "tgt=${PATCH_TARGET}" \
            -v "agent=${PATCH_AGENT}" -v "at=${timestamp}" -v "strategy=${APPLY_STRATEGY}" \
            -v "bsha=${record_before_sha}" -v "asha=${record_after_sha}" -v "diff=${record_diff}" \
            -v "mid=${record_model_id}" \
            2>"${err_file}" <<'PSQL'
INSERT INTO core.autoagent_apply_records
    (proposal_id, cycle_date, pattern_label, target_file, target_agent, applied_at,
     strategy, before_sha256, after_sha256, landed_diff, model_id)
VALUES
    (:'pid'::bigint, :'cd'::date, :'lbl', :'tgt', nullif(:'agent', ''), :'at'::timestamptz,
     :'strategy', nullif(:'bsha', ''), nullif(:'asha', ''), nullif(:'diff', ''), nullif(:'mid', ''))
RETURNING id;
PSQL
    )"; then
        rc=0
    else
        rc=$?
    fi
    err_msg="$(tr '\n' ' ' <"${err_file}" | cut -c1-200)"
    delete_scratch_files "${err_file}"
    if [[ "${rc}" -ne 0 || ! "${out}" =~ ^[0-9]+$ ]]; then
        printf '[daemon-apply] ERROR apply_record insert failed rc=%d returned=%s err=%s\n' "${rc}" "${out}" "${err_msg}" >&2
        return 1
    fi
    printf '[daemon-apply] apply_record id=%s target=%s\n' "${out}" "${PATCH_TARGET}" >&2
}

# create_apply_record ENFORCE — the table copy of the landed record, run after the status flip. ENFORCE
# mirrors update_db_status: 1 (backlog/single) → exit 26 · 0 (report fallback, which applies only with
# psql absent) → WARN. A missing digest or diff never blocks the flip — it is caught here, after it.
create_apply_record() {
    local enforce="$1" cause=""
    # shellcheck disable=SC2310  # the rc IS the branch; insert_apply_record reports its own failure
    if ! command -v psql >/dev/null 2>&1; then
        cause="psql_not_found"
    elif [[ -z "${record_before_sha}" || -z "${record_after_sha}" || -z "${record_diff}" ]]; then
        cause="digest_or_diff_missing"
    elif ! insert_apply_record; then
        cause="insert_failed"
    else
        return 0
    fi
    if [[ "${enforce}" != "1" ]]; then
        printf '[daemon-apply] WARN apply record NOT written cause=%s target=%s (report source: best-effort, the JSONL applied row is the record)\n' \
            "${cause}" "${PATCH_TARGET}" >&2
        return 0
    fi
    printf '[daemon-apply] FATAL: apply record NOT written cause=%s target=%s pattern=%s — the row is applied and its JSONL applied row holds the record\n' \
        "${cause}" "${PATCH_TARGET}" "${PATCH_LABEL}" >&2
    emit_abort_row 'apply-record' source_read_abort_row apply_record_failed 26
    exit 26
}

# mark_stale_attempt — bounded-retry → terminal-drain for the batch
# stale/needs_regen path (apply_diff rc 3). The batch backlog NEVER auto-regens by
# design, so a row whose stored diff no longer lands just re-selects every
# cycle forever. This counts CONSECUTIVE stale selections of the EXACT row and,
# at STALE_DRAIN_THRESHOLD, terminally drains it to 'snoozed' so it STOPS
# re-selecting — WITHOUT forcing a batch auto-regen (the deliberate design holds)
# and WITHOUT a new enum value ('snoozed' already exists; the batch SELECT keys
# status='pending' and so excludes it; the explicit --proposal-id path still
# recovers it).
#
# Schema dependency (FLAGGED, NOT faked): the per-row cross-cycle counter needs a
# durable column `core.autoagent_proposals.stale_attempt_count int NOT NULL
# DEFAULT 0`. The daily JSONL log cannot count cross-day, so a DB column is the
# only durable home. This function is COLUMN-PRESENCE-TOLERANT: a single SQL guards
# the increment behind an information_schema check, so when the migration has NOT
# yet been applied the statement NEVER errors — it returns sentinel 'no_column' and
# the caller degrades to the column-absent behavior (row left pending) with a loud WARN
# naming the missing column. Once the column exists the drain activates with no
# further code change.
#
# Verdict (single token on stdout, for the caller to branch on):
#   no_column   — counter column absent (migration pending) → left pending + WARN.
#   incremented — counter < threshold → still pending (bounded-retry window).
#   drained     — counter reached threshold → status flipped to 'snoozed' (terminal
#                 for the batch path).
#
# enforce arg mirrors update_db_status: 1 = backlog/single (loud-fail on psql
# error — a swallowed counter bug would silently re-fossilize); 0 = report path.
# Skipped entirely in dry-run (no DB side effect from simulation).
mark_stale_attempt() {
    local label="$1"
    local target="$2"
    local cycle="$3"
    local enforce="${4:-0}"
    local proposal_id="${5:-}"

    if [[ "${DRY_RUN}" -eq 1 ]]; then
        printf 'incremented'
        return 0
    fi

    # psql absent → batch path is unreachable here (backlog needs psql), but guard
    # anyway so a report-path stale never crashes.
    if ! command -v psql >/dev/null 2>&1; then
        printf '[daemon-apply] WARN stale_drain psql_not_found target=%s pattern=%s\n' \
            "${target}" "${label}" >&2
        printf 'no_column'
        return 0
    fi

    local psql_out psql_err psql_rc
    psql_err="$(mktemp -t autoagent-staledrain.XXXXXX)"
    # shellcheck disable=SC2064
    trap "delete_scratch_files '${psql_err}'" RETURN

    # Single round-trip. A guarded CTE:
    #   col   — does stale_attempt_count exist? (information_schema, never errors)
    #   bumped— increment + conditional terminal flip, ONLY when the column exists.
    #           The increment lands first; the same statement flips status to
    #           'snoozed' once the NEW count >= threshold (so attempt N is the one
    #           that drains). The terminal arm stamps the actor ALONE — a bounded-retry
    #           drain terminates a fossil and adjudicates nothing, so it may not stamp
    #           the verdict instant. An increment stamps neither: the status did not move.
    # The final SELECT emits exactly one verdict token. When the column is absent
    # `bumped` is empty (the UPDATE is gated on `col`), so the SELECT returns
    # 'no_column' and NOTHING is mutated — the row stays pending (column-absent path).
    # Bindings mirror update_db_status (psql `:'k'` preprocessor — no shell concat,
    # injection-safe for Korean labels / apostrophes / metachars).
    if psql_out="$(
        psql -d glass_atrium -v ON_ERROR_STOP=1 -tAq \
            -v "lbl=${label}" -v "tgt=${target}" -v "cd=${cycle}" \
            -v "pid=${proposal_id}" -v "thr=${STALE_DRAIN_THRESHOLD}" \
            -v "actor=${REVIEW_ACTOR_DRAIN}" \
            2>"${psql_err}" <<'PSQL'
WITH col AS (
    SELECT count(*) > 0 AS present
    FROM information_schema.columns
    WHERE table_schema = 'core'
      AND table_name   = 'autoagent_proposals'
      AND column_name  = 'stale_attempt_count'
),
bumped AS (
    UPDATE core.autoagent_proposals p
    SET stale_attempt_count = coalesce(p.stale_attempt_count, 0) + 1,
        status = CASE
            WHEN coalesce(p.stale_attempt_count, 0) + 1 >= :'thr'::int
            THEN 'snoozed'::core."ProposalStatus"
            ELSE p.status
        END,
        reviewed_by = CASE
            WHEN coalesce(p.stale_attempt_count, 0) + 1 >= :'thr'::int
            THEN :'actor'
            ELSE p.reviewed_by
        END
    FROM col
    WHERE col.present
      AND p.pattern_label = :'lbl'
      AND p.target_file   = :'tgt'
      AND p.status        IN ('pending'::core."ProposalStatus", 'snoozed'::core."ProposalStatus")
      AND p.cycle_date    = :'cd'::date
      AND (:'pid' = '' OR p.id::text = :'pid')
    RETURNING p.stale_attempt_count AS new_count, p.status AS new_status
)
SELECT CASE
    WHEN NOT (SELECT present FROM col) THEN 'no_column'
    WHEN NOT EXISTS (SELECT 1 FROM bumped) THEN 'no_row'
    WHEN (SELECT new_status FROM bumped) = 'snoozed' THEN 'drained'
    ELSE 'incremented'
END;
PSQL
    )"; then
        psql_rc=0
    else
        psql_rc=$?
    fi

    if [[ "${psql_rc}" -ne 0 ]]; then
        local err_msg
        err_msg="$(tr '\n' ' ' <"${psql_err}" | cut -c1-200)"
        printf '[daemon-apply] ERROR stale_drain failed rc=%d target=%s pattern=%s err=%s\n' \
            "${psql_rc}" "${target}" "${label}" "${err_msg}" >&2
        if [[ "${enforce}" == "1" ]]; then
            # Counter UPDATE failed on a backlog/single row → loud-fail. A swallowed
            # failure would keep the fossil re-selecting (the very thing the drain fixes).
            printf '[daemon-apply] FATAL stale-drain counter UPDATE failed (fossil would persist) target=%s pattern=%s\n' \
                "${target}" "${label}" >&2
            exit 15
        fi
        printf 'no_column'
        return 0
    fi

    # psql -tAq emits exactly one verdict line; strip whitespace.
    local verdict
    verdict="$(printf '%s' "${psql_out}" | tr -d '[:space:]')"
    [[ -n "${verdict}" ]] || verdict="no_column"
    printf '%s' "${verdict}"
    return 0
}

# emit_stale_drain LABEL TARGET CYCLE ID TIMESTAMP — shared bounded-retry stale-drain
# emit for the two needs_regen sites (landing-zone reject + apply_rc==3). Self-gated on
# the no-auto-regen re-selectable contract (AUTO_REGEN -ne 1 AND backlog|single — a
# report-path stale has no backlog re-selection to fossilize, so it is skipped). Runs
# the bounded counter (mark_stale_attempt, enforce=1 → loud-fail on the UPDATE), emits
# the needs_regen JSON with the reason pre-composed as stale_drain_<verdict> and escaped
# ONCE (never a nested already-encoded token), and reports the terminal drained /
# column-absent no_column verdicts on stderr. Always returns 0 so a set -e call site
# stays on its own control flow — each caller owns its surrounding reset/pop/continue.
emit_stale_drain() {
    local label="$1"
    local target="$2"
    local cycle="$3"
    local id="$4"
    local ts="$5"

    if [[ "${AUTO_REGEN}" -ne 1 ]] \
        && { [[ "${PATCH_SOURCE}" == "backlog" ]] || [[ "${PATCH_SOURCE}" == "single" ]]; }; then
        local stale_verdict
        stale_verdict="$(mark_stale_attempt "${label}" "${target}" "${cycle}" 1 "${id}")"
        emit_log "$(printf '{"ts":%s,"status":"needs_regen","reason":%s,"pattern_label":%s,"target_file":%s,"cycle_date":%s,"proposal_id":%s}' \
            "$(printf '%s' "${ts}" | json_escape)" \
            "$(printf '%s' "stale_drain_${stale_verdict}" | json_escape)" \
            "$(printf '%s' "${label}" | json_escape)" \
            "$(printf '%s' "${target}" | json_escape)" \
            "$(printf '%s' "${cycle}" | json_escape)" \
            "$(printf '%s' "${id}" | json_escape)")"
        if [[ "${stale_verdict}" == "drained" ]]; then
            printf '[daemon-apply] stale-drain: id=%s pattern=%s reached %d stale attempts — drained to snoozed (no batch auto-regen by design)\n' \
                "${id}" "${label}" "${STALE_DRAIN_THRESHOLD}" >&2
        elif [[ "${stale_verdict}" == "no_column" ]]; then
            printf '[daemon-apply] WARN stale-drain: stale_attempt_count column absent (migration pending) — id=%s left pending, fossil NOT drained\n' \
                "${id}" >&2
        fi
    fi
    return 0
}

# -- Main loop -------------------------------------------------------------

PROCESSED=0
APPLIED=0
SKIPPED=0
ERRORS=0
# Count of patches Strategy A could not land (kept pending for regen) —
# distinct from ERRORS so the summary distinguishes "deferred" from "failed".
NEEDS_REGEN=0

# Before-image path for the post-apply verify predicate (verify_patched). SET
# per-iteration right before git_txn_apply (below) — the same caller-scope
# verify-context contract scripts/update.sh uses. git_txn_apply hands the verify
# callback only the target, so the anchor travels as a global; verify_patched
# PREFERS the GIT_TXN_BEFORE_IMAGE path git_txn_apply publishes on capture and
# falls back to this one, which also feeds the restore-fail log strings.
VERIFY_BEFORE_IMAGE=""

# Removal-gate context, SET per-iteration by assert_removal_evidence and read by
# verify_patched (same caller-scope contract as VERIFY_BEFORE_IMAGE above). An
# EMPTY declared-set path is the un-armed default: a patch that declares no
# removal skips the declared-removal check.
REMOVAL_DECLARED_FILE=""
REMOVAL_VERDICT=""

# Guarded proposals of the drain in progress, one `id<US>rejected<US>rows` line each (US = \x1f) —
# SET at the head of every drain by set_parked_verdict, read per row in the loop.
PARKED_VERDICT=""

# emit_abort_row LABEL BUILDER [ARG...] — land the row `BUILDER ARG...` prints, or say out loud that it
# could not be landed. The exit is NEVER the emit's to change: each caller's named exit code is what its
# tests assert, so a failed row degrades to a named WARN. The builder runs in its own `$()`, so a build
# failure takes the WARN branch too.
emit_abort_row() {
    local label="$1" row=""
    shift
    if row="$("$@")" && emit_log "${row}"; then
        printf '[daemon-apply] %s abort recorded → %s\n' "${label}" "${APPLIED_LOG}" >&2
    else
        printf '[daemon-apply] WARN: %s abort row NOT persisted (%s) — this abort is stderr-only\n' \
            "${label}" "${APPLIED_LOG}" >&2
    fi
}

# source_read_abort_row REASON EXIT_CODE — the ONE row a batch source that could not be read lands, and
# the row a failed status update (6), the apply-record refusals (25/26) and an unfinished apply (31)
# land. `abort` for the reasons at the backlog_anomaly_row header; `reason` names the failure. Every
# field is a closed producer literal, so no escaping.
# shellcheck disable=SC2329
#   Invoked INDIRECTLY as the builder emit_abort_row runs.
source_read_abort_row() {
    local ts_json
    ts_json="$(ts_now_json)" || return 1
    [[ -n "${ts_json}" ]] || return 1
    printf '{"ts":%s,"status":"abort","reason":"%s","exit_code":%d,"patch_source":"%s"}' \
        "${ts_json}" "$1" "$2" "${PATCH_SOURCE}"
}

# zero_eligible_row — serialise the ONE post-gate row a cycle with nothing to apply writes. Built
# field-by-field for the same reason preflight_abort_row is: a nested `$(… | json_escape)` inside the
# printf would swallow a python3-absent failure and emit a MALFORMED row, which reads worse than no
# row at all. Returns non-zero instead, so the caller reports the miss out loud.
# `skip` is DELIBERATELY reused rather than given a dedicated literal: the reader (doctor §14) keys on
# the pre/post-gate boundary, `skip` already sits in the post-gate set the producer emits with a
# reason field at two other sites, and a NEW literal would redden the literal-set pin under the
# preflight test root — a fatal preflight on the next gated run. The condition itself travels in
# `reason`.
# $1 = the patch source this cycle drained (backlog | report | closed).
zero_eligible_row() {
    local source="$1" ts_json source_json cycle_json
    ts_json="$(ts_now_json)" || return 1
    source_json="$(printf '%s' "${source}" | json_escape)" || return 1
    cycle_json="$(printf '%s' "${CYCLE_DATE}" | json_escape)" || return 1
    [[ -n "${ts_json}" && -n "${source_json}" && -n "${cycle_json}" ]] || return 1
    # `gate` is a producer-controlled closed literal (cleared | skipped), so it needs
    # no json_escape pass and adds no failure path to the field-by-field build above.
    # It sits AFTER patch_source deliberately: the literal-set pin extracts
    # `"status":"<lit>"` occurrences, so appending a FIELD leaves that set untouched.
    printf '{"ts":%s,"status":"skip","reason":"zero_eligible","patch_source":%s,"gate":"%s","cycle_date":%s}' \
        "${ts_json}" "${source_json}" "${GATE_OUTCOME}" "${cycle_json}"
}

# emit_zero_eligible_row — land that row, or say out loud that it could not be landed. The row is the
# ONLY durable evidence that an idle cycle ran and of what it did with the preflight gate, which its
# `gate` field states: a `skipped` row, the one closed batch mode writes, supersedes no earlier abort,
# and only a `cleared` row does. Never changes the exit — a cycle with nothing to apply is a clean
# cycle whether or not its heartbeat landed.
emit_zero_eligible_row() {
    local row=""
    if row="$(zero_eligible_row "$1")" && emit_log "${row}"; then
        printf '[daemon-apply] zero-eligible post-gate row recorded → %s\n' "${APPLIED_LOG}" >&2
    else
        printf '[daemon-apply] WARN: zero-eligible post-gate row NOT persisted (%s) — this cycle is stderr-only\n' \
            "${APPLIED_LOG}" >&2
    fi
}

# Select the patch source. Three modes:
#   SINGLE   = --proposal-id N: exactly one proposal; pre_verify gate bypassed,
#              tier gate bypassed for monitor-user alone (its click is the
#              user's approval), any other actor refused on a non-auto tier
#              (exit 28) and on an auto row no live trial pre-registered
#              (exit 27). Highest priority.
#   BACKLOG  = cross-cycle PG backlog (oldest-first) — the default cron path.
#   REPORT   = today's JSON report (when psql absent or dry-run).
# PATCH_SOURCE drives the loud-fail contract: backlog AND single sources enforce
# the status UPDATE (exit 6 on failure); report-sourced patches stay best-effort.
# bash 3.2 compat: mapfile is bash 4+, so we use IFS=$'\n' + read loop.
# Both batch extractors are captured, not read through `< <(…)`, which drops the return code and turns a
# failed read into "0 patches" plus a heartbeat that supersedes a live abort.
PATCH_ROWS=()
PATCH_SOURCE="report"
if [[ -n "${PROPOSAL_ID}" ]]; then PATCH_SOURCE="single"; fi
BATCH_PATCH_LINES=""
# Generation outcome (haiku_status) of the single proposal, set by select_single_proposal.
SINGLE_HAIKU_STATUS=""
# Generator input version of the single proposal, set by select_single_proposal, read by
# assert_diff_in_editable_region; '' = none, which backlog and report rows keep.
SINGLE_INPUT_VERSION=""
# A won trial's pre-registered text hash, set by assert_trial_decision_state, read by verify_patched.
TRIAL_TEXT_SHA256=""
# A won trial's sealed target file name and agent, set by assert_won_trial_seal, read by assert_sealed_row.
TRIAL_SEALED_TARGET=""
TRIAL_SEALED_AGENT=""

# An apply an earlier run left unfinished is settled ahead of everything else, on a closed batch run
# too: that is the nightly one. A dry run holds no lock, so a journal it sees may be a live run's.
if [[ "${DRY_RUN}" -eq 0 ]]; then
    for unfinished_journal in "${BACKUP_DIR}"/*/"${APPLY_JOURNAL_NAME}"; do
        if [[ -e "${unfinished_journal}" ]]; then
            repair_or_exit "${unfinished_journal}"
        fi
    done
fi

# Batch mode is closed until live trials: no flag, env or data-root input reopens it, so every install
# selects nothing here — no backlog SELECT, no report read. The batch sources below stay for the
# reopening (interim closure); --proposal-id is the only apply path. The condition is
# is_batch_closed, the one verify_test_harness skipped the green-suite run on.
if is_batch_closed; then
    printf '[daemon-apply] batch auto-apply closed until live trials — nothing selected, nothing applied\n' >&2
    emit_zero_eligible_row closed
    exit 0
fi

if [[ -n "${PROPOSAL_ID}" ]]; then
    # Single-proposal mode. Requires psql (the row lives in PG). enforce=1
    # via PATCH_SOURCE=single so the status flip is loud-fail like the backlog.
    if ! command -v psql >/dev/null 2>&1; then
        printf '[daemon-apply] FATAL: --proposal-id requires psql (proposal lives in PG)\n' >&2
        exit 3
    fi
    select_single_proposal
elif backlog_source_available; then
    PATCH_SOURCE="backlog"
    if BATCH_PATCH_LINES="$(extract_backlog_patches)"; then
        backlog_rc=0
    else
        backlog_rc=$?
    fi
    if [[ "${backlog_rc}" -eq 2 ]]; then
        printf '[daemon-apply] FATAL: a backlog row is unreadable — nothing applied (stored row data, not a DB outage)\n' >&2
        emit_abort_row 'backlog row' source_read_abort_row proposal_row_unreadable 23
        exit 23
    elif [[ "${backlog_rc}" -ne 0 ]]; then
        printf '[daemon-apply] FATAL: backlog query failed — nothing applied (DB query error, not an empty backlog)\n' >&2
        emit_abort_row 'backlog query' source_read_abort_row proposal_query_failed 21
        exit 21
    fi
else
    # Fallback path only: an absent report = nothing to apply. The backlog path
    # is the PRIMARY source and needs no today-dated report.
    # Absent = nothing at the path, link included — a present non-regular path is unreadable, not missing.
    if [[ ! -e "${REPORT_PATH}" && ! -L "${REPORT_PATH}" ]]; then
        printf '[daemon-apply] no report at %s — nothing to apply\n' "${REPORT_PATH}" >&2
        exit 0
    fi
    if ! BATCH_PATCH_LINES="$(extract_body_auto_patches "${REPORT_PATH}")"; then
        printf '[daemon-apply] FATAL: report %s is unreadable — nothing applied (not read as zero patches)\n' \
            "${REPORT_PATH}" >&2
        emit_abort_row 'report source' source_read_abort_row report_unreadable 22
        exit 22
    fi
fi
while IFS= read -r _row; do
    [[ -n "${_row}" ]] && PATCH_ROWS+=("${_row}")
done <<<"${BATCH_PATCH_LINES}"

# Empty here means a real empty backlog or report: a failed batch read exited 21/22/23 above, and the single
# source exits 21/19/23/8/25/27/28 in select_single_proposal instead.
if [[ ${#PATCH_ROWS[@]} -eq 0 ]]; then
    if [[ "${PATCH_SOURCE}" == "backlog" ]]; then
        printf '[daemon-apply] 0 pending backlog patches (source=PG)\n' >&2
        emit_zero_eligible_row backlog
    else
        printf '[daemon-apply] 0 body-auto patches in %s\n' "${REPORT_PATH}" >&2
        emit_zero_eligible_row report
    fi
    exit 0
fi

# -- Anomaly tripwire (core-security.md LLM10 unbounded-consumption guard) -------
# Backlog path only: the count is the TRUE eligible-pending total (no SQL LIMIT
# was applied). An abnormally large backlog is not a real backlog — it signals
# a proposal-generation bug flooding core.autoagent_proposals. Loud-fail
# (exit 7) and apply NOTHING rather than risk a runaway mass-apply. The single
# path (1 row) and the JSON-report fallback are naturally bounded, so exempt.

# backlog_anomaly_row — serialise the ONE row this tripwire lands. Field-by-field for the same reason
# preflight_abort_row is: a nested `$(… | json_escape)` inside the printf would swallow a
# python3-absent failure and emit a MALFORMED row, which reads worse than no row at all.
# The `abort` literal is load-bearing in BOTH directions. A dedicated literal would redden the
# producer literal-set pin under the preflight test root — tripping the fatal green-suite gate. And
# any POST-gate literal (skip/error) would tell doctor §14 the gate re-opened, silently clearing an
# unrelated preflight abort still live in its window: strictly worse than the silence this row fixes.
# `abort` therefore carries the shared meaning "this cycle did not complete its apply loop"; `reason`
# is what separates this post-gate refusal from the pre-gate one, and §14 reads it to pick the remedy.
# $1 = the observed eligible-pending count. Both counts are shell-side integers (an array length, and
# a threshold already regex-validated at parse time), so they add no escaping failure path.
# shellcheck disable=SC2329
#   Invoked INDIRECTLY as the builder emit_abort_row runs.
backlog_anomaly_row() {
    local eligible="$1" ts_json
    ts_json="$(ts_now_json)" || return 1
    [[ -n "${ts_json}" ]] || return 1
    printf '{"ts":%s,"status":"abort","reason":"backlog_anomaly","exit_code":7,"eligible_pending":%d,"threshold":%d,"patch_source":"backlog"}' \
        "${ts_json}" "${eligible}" "${ANOMALY_THRESHOLD}"
}

if [[ "${PATCH_SOURCE}" == "backlog" ]] && [[ ${#PATCH_ROWS[@]} -gt ${ANOMALY_THRESHOLD} ]]; then
    printf '[daemon-apply] FATAL: backlog anomaly — %d eligible-pending rows exceed ANOMALY_THRESHOLD=%d; applying nothing (likely proposal-generation runaway, investigate core.autoagent_proposals)\n' \
        "${#PATCH_ROWS[@]}" "${ANOMALY_THRESHOLD}" >&2
    # stderr alone is silence on the launchd path (Precondition Loud-Fail's third leg): this was the
    # one terminal path in the file whose FATAL left no durable trace behind the cycle.
    emit_abort_row backlog-anomaly backlog_anomaly_row "${#PATCH_ROWS[@]}"
    exit 7
fi

# -- Parked-pattern guard --------------------------------------------------
# A proposal queued before its covering pattern rows all turned terminal must not land. The verdict
# rule and the reject write live in daemon_cycle.py; this side feeds it the selected rows and acts on
# the answer.

# get_parked_guard_verdict — run the guard mode over PATCH_ROWS; print one `id<US>rejected<US>rows`
# line per guarded proposal. Non-zero on ANY answer other than exactly one verdict line, so a missing
# verdict can never read as "nothing guarded". The reject write is requested on the live batch only:
# a single-mode refusal is not a human rejection, and a dry-run writes nothing.
get_parked_guard_verdict() {
    local guard_args=(--parked-pattern-guard)
    if [[ "${PATCH_SOURCE}" == "backlog" ]] && [[ "${DRY_RUN}" -eq 0 ]]; then
        guard_args+=(--reject-parked)
    fi
    local guard_out guard_rc
    if guard_out="$(printf '%s\n' "${PATCH_ROWS[@]}" | "${PKG_PYTHON}" "${DAEMON_CYCLE_PY}" "${guard_args[@]}")"; then
        guard_rc=0
    else
        guard_rc=$?
    fi
    if [[ "${guard_rc}" -ne 0 ]]; then
        printf '[daemon-apply] parked-pattern guard mode exited rc=%d\n' "${guard_rc}" >&2
        return 1
    fi
    local _py_verdict
    _py_verdict="$(cat <<'PY'
import json, sys
try:
    lines = [line for line in sys.stdin.read().splitlines() if line.strip()]
    if len(lines) != 1:
        raise ValueError("expected one verdict line, got %d" % len(lines))
    verdict = json.loads(lines[0])
    rejected = {int(pid) for pid in verdict["rejected"]}
    out = []
    for entry in verdict["guarded"]:
        pid = int(entry["proposal_id"])
        rows = ", ".join("%s:%s" % (row["id"], row["status"]) for row in entry["rows"])
        out.append("%d\x1f%d\x1f%s\n" % (pid, pid in rejected, rows))
except (ValueError, KeyError, TypeError) as exc:
    sys.exit("[daemon-apply] parked-pattern guard output is not a verdict: %s: %s" % (type(exc).__name__, exc))
sys.stdout.write("".join(out))
PY
)"
    python3 -I -S -c "${_py_verdict}" <<<"${guard_out}"
}

# parked_guard_abort_row — the ONE row a guard failure lands. `abort` for the reasons at the
# backlog_anomaly_row header; `reason` separates it. PATCH_SOURCE is a closed literal, so no escaping.
# shellcheck disable=SC2329
#   Invoked INDIRECTLY as the builder emit_abort_row runs.
parked_guard_abort_row() {
    local ts_json
    ts_json="$(ts_now_json)" || return 1
    [[ -n "${ts_json}" ]] || return 1
    printf '{"ts":%s,"status":"abort","reason":"parked_guard_failed","exit_code":17,"patch_source":"%s","selected":%d}' \
        "${ts_json}" "${PATCH_SOURCE}" "${#PATCH_ROWS[@]}"
}

# set_parked_verdict — guard the rows about to drain into PARKED_VERDICT. No verdict → apply nothing
# (exit 17); a guarded single proposal → refuse it (exit 18). Report rows carry no proposal id, so that
# source is announced before it drains, never judged.
set_parked_verdict() {
    PARKED_VERDICT=""
    if [[ "${PATCH_SOURCE}" == "report" ]]; then
        printf '[daemon-apply] NOTICE parked-pattern guard unavailable on the report source (dry-run, or psql absent) — %d row(s) drain without the covering-pattern check\n' \
            "${#PATCH_ROWS[@]}" >&2
        return 0
    fi
    local verdict interpreter
    if ! verdict="$(get_parked_guard_verdict)"; then
        interpreter="$(command -v "${PKG_PYTHON}")"
        printf '[daemon-apply] FATAL: parked-pattern guard gave no verdict (interpreter=%s daemon_cycle=%s) — applying nothing this run\n' \
            "${interpreter}" "${DAEMON_CYCLE_PY}" >&2
        emit_abort_row 'parked-pattern guard' parked_guard_abort_row
        exit 17
    fi
    if [[ "${PATCH_SOURCE}" == "single" ]] && [[ -n "${verdict}" ]]; then
        printf '[daemon-apply] parked-pattern guard REFUSED proposal id=%s — every covering pattern row is terminal (rows %s); nothing applied, proposal left as it was. Reject it from the monitor if it should not stay queued.\n' \
            "${PROPOSAL_ID}" "${verdict##*$'\x1f'}" >&2
        exit 18
    fi
    PARKED_VERDICT="${verdict}"
}

# get_parked_verdict_line ID — `rejected<US>rows` for guarded proposal ID, or nothing.
get_parked_verdict_line() {
    local pid rejected rows
    while IFS=$'\x1f' read -r pid rejected rows; do
        if [[ -n "${pid}" ]] && [[ "${pid}" == "$1" ]]; then
            printf '%s\x1f%s\n' "${rejected}" "${rows}"
            return 0
        fi
    done <<<"${PARKED_VERDICT}"
}

# assert_generation_outcome — single source only: exit 20 unless the stored generation outcome is
# ok-prefixed (ok / ok:retried / ok:fuzzy-parsed; '' = NULL fails closed) or the operator carve-out is
# set. The click bypasses the tier and pre_verify_passed gates, never this one: a non-ok outcome means
# the diff was never quality-screened. Runs after the parked guard, so exit 18 wins for a row tripping both.
assert_generation_outcome() {
    if [[ "${PATCH_SOURCE}" != "single" ]]; then
        return 0
    fi
    if is_haiku_skip_override_set "id=${PROPOSAL_ID}"; then
        return 0
    fi
    if [[ "${SINGLE_HAIKU_STATUS}" != ok* ]]; then
        printf '[daemon-apply] use Reject — proposal id=%s generation outcome haiku_status=%s is not ok-prefixed, so its diff was never quality-screened; nothing applied, row left as it was (operator override: AUTOAGENT_ALLOW_HAIKU_SKIP=1)\n' \
            "${PROPOSAL_ID}" "${SINGLE_HAIKU_STATUS:-<none>}" >&2
        exit 20
    fi
}

# apply_patch_rows — drain the global PATCH_ROWS array, applying each patch and
# mutating the shared counters (PROCESSED/APPLIED/SKIPPED/ERRORS/NEEDS_REGEN).
# A function (not inline) so the auto-regen re-attempt can re-run the EXACT same
# apply path on a freshly-regenerated single row (zero duplication).
# The loop body is intentionally NOT re-indented: a function body needs no
# indentation in bash, and re-indenting would push the `_py_extract` heredoc's
# column-0 `PY` delimiter inward — breaking heredoc termination.
apply_patch_rows() {
local row
# Head of EVERY drain, so the auto-regen re-attempt is guarded as well as the first pass.
set_parked_verdict
assert_generation_outcome
for row in "${PATCH_ROWS[@]}"; do
    # LIMIT=0 = unbounded (drain all). LIMIT>0 = optional manual processing
    # throttle for ad-hoc operator use (NOT the anomaly guard, which already
    # fired above on the true total).
    if [[ "${LIMIT}" -gt 0 ]] && [[ "${PROCESSED}" -ge "${LIMIT}" ]]; then
        printf '[daemon-apply] reached --limit=%d, stopping (manual override)\n' "${LIMIT}" >&2
        break
    fi
    PROCESSED=$((PROCESSED + 1))

    # Extract fields with python (avoids jq dependency).
    # ROBUSTNESS: capture the Python source via a quoted heredoc (no shell
    # interpolation, no `\"` escapes) and feed the JSON row via a here-string
    # on stdin. Python uses single-quoted string literals, so bash quoting
    # and Python source remain unambiguous — a future shell-quoting refactor
    # cannot silently corrupt the field extraction.
    _py_extract="$(cat <<'PY'
import json, shlex, sys
patch = json.loads(sys.stdin.read())
print(f"PATCH_LABEL={shlex.quote(patch.get('pattern_label', ''))}")
print(f"PATCH_AGENT={shlex.quote(patch.get('pattern_agent', ''))}")
print(f"PATCH_TARGET={shlex.quote(patch.get('target_file', ''))}")
print(f"PATCH_DIFF={shlex.quote(patch.get('proposed_diff', ''))}")
# Backlog rows carry a per-row cycle_date (the status UPDATE keys on it).
# Report rows omit it (empty); the caller then defaults to today CYCLE_DATE.
print(f"PATCH_CYCLE={shlex.quote(patch.get('cycle_date', ''))}")
# proposal_id completes the dedup key. Report rows have no id (empty).
print(f"PATCH_ID={shlex.quote(str(patch.get('proposal_id', '')))}")
PY
)"
    _vars="$(python3 -I -S -c "${_py_extract}" <<<"${row}")"
    eval "${_vars}"

    # Backlog rows transition on their OWN cycle_date; report rows on today's.
    patch_cycle="${PATCH_CYCLE:-}"
    [[ -n "${patch_cycle}" ]] || patch_cycle="${CYCLE_DATE}"
    # report rows have no proposal id — empty string is a valid key
    # component (report-path dedup keeps its label+target behavior).
    patch_id="${PATCH_ID:-}"

    timestamp="$(ts_now)"

    # -- Sanity 0: parked-pattern guard verdict ----------------------------
    # Every covering pattern row is terminal. Any reject already ran inside the guard mode, so the
    # row only has to stay unapplied; `rejected` records whether that write moved it.
    parked_line=""
    if [[ -n "${PARKED_VERDICT}" ]]; then
        parked_line="$(get_parked_verdict_line "${patch_id}")"
    fi
    if [[ -n "${parked_line}" ]]; then
        SKIPPED=$((SKIPPED + 1))
        parked_rejected=false
        [[ "${parked_line%%$'\x1f'*}" != "1" ]] || parked_rejected=true
        emit_log "$(printf '{"ts":%s,"status":"skip","reason":"parked_pattern","pattern_label":%s,"target_file":%s,"proposal_id":%s,"rejected":%s,"parked_rows":%s}' \
            "$(printf '%s' "${timestamp}" | json_escape)" \
            "$(printf '%s' "${PATCH_LABEL}" | json_escape)" \
            "$(printf '%s' "${PATCH_TARGET}" | json_escape)" \
            "$(printf '%s' "${patch_id}" | json_escape)" \
            "${parked_rejected}" \
            "$(printf '%s' "${parked_line#*$'\x1f'}" | json_escape)")"
        continue
    fi

    # -- Sanity 1: target inside agents/ ----------------------------------
    if ! verify_target_in_agents "${PATCH_TARGET}"; then
        ERRORS=$((ERRORS + 1))
        emit_log "$(printf '{"ts":%s,"status":"reject","reason":"target_outside_agents","pattern_label":%s,"target_file":%s}' \
            "$(printf '%s' "${timestamp}" | json_escape)" \
            "$(printf '%s' "${PATCH_LABEL}" | json_escape)" \
            "$(printf '%s' "${PATCH_TARGET}" | json_escape)")"
        continue
    fi

    # -- Sanity 2: idempotency check (4-tuple key incl. cycle+id) ---
    if already_applied "${PATCH_LABEL}" "${PATCH_TARGET}" "${patch_cycle}" "${patch_id}"; then
        SKIPPED=$((SKIPPED + 1))
        emit_log "$(printf '{"ts":%s,"status":"skip","reason":"already_applied","pattern_label":%s,"target_file":%s}' \
            "$(printf '%s' "${timestamp}" | json_escape)" \
            "$(printf '%s' "${PATCH_LABEL}" | json_escape)" \
            "$(printf '%s' "${PATCH_TARGET}" | json_escape)")"
        continue
    fi

    # -- Resolve the real (GA) target path --------------------------------
    # PG stores facade paths (~/.claude/agents/X.md = symlink → GA). The git-free
    # transaction captures the before-image of, and atomically restores, the REAL
    # file, and `git apply --recount` lands the diff on it — so resolve the symlink
    # to the GA real file (~/.glass-atrium/agents/X.md) first. In a standalone
    # layout (no symlink) realpath is an identity, so this is a no-op there.
    GIT_TARGET="$(ga_realpath "${PATCH_TARGET}")"

    # -- Dry-run short-circuit --------------------------------------------
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        emit_log "$(printf '{"ts":%s,"status":"dryrun","pattern_label":%s,"pattern_agent":%s,"target_file":%s,"would_commit":true}' \
            "$(printf '%s' "${timestamp}" | json_escape)" \
            "$(printf '%s' "${PATCH_LABEL}" | json_escape)" \
            "$(printf '%s' "${PATCH_AGENT}" | json_escape)" \
            "$(printf '%s' "${PATCH_TARGET}" | json_escape)")"
        APPLIED=$((APPLIED + 1))
        continue
    fi

    # -- Sanity 4: landing-zone guard (pre-apply) -------------------------
    # BEFORE the apply: confirm the diff lands inside an editable region of the
    # CURRENT target file. Pre-verify checks the diff in isolation, not its landing
    # zone, so a pre-verified diff can still land in a protected rule section. Read
    # the GA real path (GIT_TARGET) — the file `git apply` touches. A READ-ONLY
    # validation (nothing on disk mutated), so it joins the pre-apply Sanity checks
    # above. Fail-closed: a non-ok verdict (no marker / out of region / header-less
    # Strategy-B fragment / read error) counts ERRORS, drives the bounded-retry
    # stale-drain (so a permanently out_of_region row cannot re-select forever), and
    # leaves the row pending. No bytes were written → nothing to restore. assert_*
    # already emitted the loud named landing_zone_reject log.
    if ! assert_diff_in_editable_region "${GIT_TARGET}" "${PATCH_DIFF}" "${PATCH_LABEL}" "${PATCH_TARGET}"; then
        # COUNTER CLASSIFICATION (EXPLICIT, DOCUMENTED decision — NOT a silent change):
        # this landing-zone reject keeps incrementing ERRORS, whereas the functionally
        # similar apply_rc==3 stale path below increments NEEDS_REGEN. The divergence is
        # DELIBERATE and retained: a landing-zone reject is a HARD refusal, reported as
        # an error — the diff is not proven to land inside an editable region, an honest
        # addition at a region's edge that the file has outgrown included; apply_rc==3 is
        # the SOFTER "stored diff no longer applies cleanly" needs-regen condition. Only the
        # bounded-retry stale-drain WIRING is mirrored here, NOT the counter bucket.
        ERRORS=$((ERRORS + 1))

        # Bounded-retry → terminal-drain via the shared emit_stale_drain helper (also
        # called from the apply_rc==3 path below). WITHOUT this call an out_of_region row
        # re-selects every cycle FOREVER — stale_attempt_count stays
        # 0 because ONLY the apply_rc==3 path drained. The helper owns the gate, the
        # enforce=1 loud-fail, and the verdict handling. This site runs BEFORE any apply
        # (no bytes written, nothing to restore) so — unlike apply_rc==3 — the single
        # trailing `continue` is the sole exit. AUTO_REGEN -ne 1 edge (gated inside the
        # helper): a single + --auto-regen + out_of_region row is neither drained nor
        # regenerated (regen owns its fate), matching the apply_rc==3 behavior.
        emit_stale_drain "${PATCH_LABEL}" "${PATCH_TARGET}" "${patch_cycle}" "${patch_id}" "${timestamp}"

        continue
    fi

    # -- Sanity 5: removal evidence gate (pre-apply) ----------------------
    # The landing-zone guard above answers "does this diff land in an editable
    # region"; this one answers "can every line it DELETES be pointed at". Both
    # are read-only, so they join the pre-apply Sanity checks. The helper owns the
    # loud named line and the emit_log for each verdict.
    if ! assert_removal_evidence "${GIT_TARGET}" "${PATCH_DIFF}" "${PATCH_LABEL}" "${PATCH_TARGET}"; then
        if [[ "${REMOVAL_VERDICT}" == "dry_run" ]]; then
            # DELIBERATE divergence from the two reject sites: the dry-run
            # deferral does NOT drain. The row is meant to be re-observed each
            # cycle — that recurring would-remove line IS the evidence the
            # promotion gate reads before arming AUTOAGENT_REMOVAL_LIVE, and
            # draining it to 'snoozed' after three cycles would delete the
            # evidence before an operator could act on it. It is bounded by the
            # operator decision, not by the counter, and it is never silent.
            SKIPPED=$((SKIPPED + 1))
            continue
        fi
        # Every other verdict is a HARD refusal (unevidenceable removal set, or
        # the marker guard missing) — ERRORS, and drained on the same bounded
        # retry the landing-zone reject uses, since a diff that can never be
        # evidenced would otherwise re-select forever.
        ERRORS=$((ERRORS + 1))
        emit_stale_drain "${PATCH_LABEL}" "${PATCH_TARGET}" "${patch_cycle}" "${patch_id}" "${timestamp}"
        continue
    fi

    # -- Transaction: capture before-image -> apply -> verify -> (keep | restore) ---
    # git_txn_apply (lib/git-txn.sh) owns the before-image capture, the apply +
    # verify steps, and the atomic restore-from-before-image on verify failure; it
    # reports the structured outcome in GIT_TXN_RC. apply_journaled_diff (apply_diff
    # behind the unfinished-apply journal) + verify_patched are injected as the
    # apply/verify callbacks, rc contract 0 / 3 / other. The counter buckets
    # (ERRORS/NEEDS_REGEN/APPLIED), emit_log reasons, emit_stale_drain, and
    # update_db_status STAY HERE: the lib is the shared mechanism, this block is the
    # daemon policy that maps each outcome to its bucket. apply_msg is built BEFORE
    # the call so it is recorded in the applied JSONL commit_message field.
    #
    # backup_subdir: a PER-PROPOSAL dir under BACKUP_DIR (agents-bak/<cycle>_p<id>)
    # so each patch's before-image is isolated and the daemon's retention prune can
    # drop whole per-cycle subdirs by age. git_txn_apply mkdir -p's it on capture.
    short="$(short_label "${PATCH_LABEL}")"
    apply_msg="${APPLY_PREFIX} T7 patch: ${PATCH_AGENT} ${short}"
    backup_subdir="${BACKUP_DIR}/${patch_cycle}_p${patch_id}"
    # verify_patched compares the post-apply target against the before-image
    # git_txn_apply captures at <backup_subdir>/<target basename>.bak
    # (_git_txn_capture_before_image). verify_patched PREFERS the
    # GIT_TXN_BEFORE_IMAGE path the transaction publishes on capture (the exact
    # captured path); this convention-derived global is the fallback anchor and
    # feeds the restore-fail log strings below.
    VERIFY_BEFORE_IMAGE="${backup_subdir}/${GIT_TARGET##*/}.bak"
    APPLY_STRATEGY=""
    # Invoked BARE (never `|| rc=$?`) — see git-txn.sh "set -e contract": bare
    # invocation keeps set -e active inside the function, so a contract violation
    # (wrong arity / bad callback) loud-fails the daemon instead of being masked.
    git_txn_apply \
        "${GIT_ROOT}" "${PATCH_TARGET}" "${GIT_TARGET}" "${PATCH_DIFF}" \
        "${backup_subdir}" \
        apply_journaled_diff verify_patched "${PATCH_LABEL}" "${PATCH_TARGET}"
    settle_apply_journal

    # The verify callback has run inside the transaction, so the declared-removal
    # set has served its purpose — drop it here, on the ONE path every outcome
    # branch below flows from, so no `continue` can leak it.
    # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
    if ga_guard_path "${REMOVAL_DECLARED_FILE}"; then
        rm -f -- "${REMOVAL_DECLARED_FILE:?}"
    fi
    REMOVAL_DECLARED_FILE=""

    if [[ "${GIT_TXN_RC}" -eq "${GIT_TXN_BACKUP_CAPTURE_FAIL}" ]]; then
        # Before-image capture failed — nothing was applied, nothing to restore.
        ERRORS=$((ERRORS + 1))
        emit_log "$(printf '{"ts":%s,"status":"error","reason":"backup_capture_failed","pattern_label":%s,"target_file":%s}' \
            "$(printf '%s' "${timestamp}" | json_escape)" \
            "$(printf '%s' "${PATCH_LABEL}" | json_escape)" \
            "$(printf '%s' "${PATCH_TARGET}" | json_escape)")"
        continue
    fi
    if [[ "${GIT_TXN_RC}" -eq "${GIT_TXN_APPLY_REGEN}" ]]; then
        # apply_diff rc 3 — a located diff that would not land. apply_diff already
        # logged the distinct needs_regen reason + wrote NO bytes, so the live file
        # is untouched (nothing to restore). Leave the PG row pending (NO
        # update_db_status), do NOT count as applied — a deferred-regen skip
        # tracked separately from errors.
        NEEDS_REGEN=$((NEEDS_REGEN + 1))

        # Bounded-retry → terminal-drain via the shared emit_stale_drain helper. The row
        # re-selects next cycle (the no-auto-regen design keeps it pending), so without a
        # bound it fossilizes; the helper counts consecutive stale selections and, at
        # STALE_DRAIN_THRESHOLD, flips it to 'snoozed' so it STOPS re-selecting — no batch
        # auto-regen, no new enum. The helper's gate SKIPs when --auto-regen is set (regen
        # owns that row's fate) and for report-path stale (no backlog re-selection to
        # fossilize).
        emit_stale_drain "${PATCH_LABEL}" "${PATCH_TARGET}" "${patch_cycle}" "${patch_id}" "${timestamp}"

        continue
    fi
    if [[ "${GIT_TXN_RC}" -eq "${GIT_TXN_APPLY_FAIL}" ]]; then
        # apply_diff malformed (rc != 0,3) — it wrote NO bytes, so the live file is
        # untouched (nothing to restore).
        ERRORS=$((ERRORS + 1))
        emit_log "$(printf '{"ts":%s,"status":"error","reason":"patch_apply_failed","pattern_label":%s,"target_file":%s}' \
            "$(printf '%s' "${timestamp}" | json_escape)" \
            "$(printf '%s' "${PATCH_LABEL}" | json_escape)" \
            "$(printf '%s' "${PATCH_TARGET}" | json_escape)")"
        continue
    fi
    if [[ "${GIT_TXN_RC}" -eq "${GIT_TXN_VERIFY_FAIL}" ]]; then
        # verify_patched failed. git_txn_apply already ATOMICALLY restored the
        # target (GIT_TARGET, the GA real path) from its before-image.
        #
        # COUNTER CLASSIFICATION (same DELIBERATE divergence the landing-zone
        # reject above documents): this branch keeps incrementing ERRORS, NOT the
        # apply_rc==3 NEEDS_REGEN bucket. A patch that lands and then guts its
        # target is a hard preservation violation, not the softer "stored diff no
        # longer applies" deferral. Only the stale-drain WIRING below is mirrored.
        ERRORS=$((ERRORS + 1))
        emit_log "$(printf '{"ts":%s,"status":"error","reason":"verify_failed","pattern_label":%s,"target_file":%s}' \
            "$(printf '%s' "${timestamp}" | json_escape)" \
            "$(printf '%s' "${PATCH_LABEL}" | json_escape)" \
            "$(printf '%s' "${PATCH_TARGET}" | json_escape)")"

        # Bounded-retry → terminal-drain via the shared emit_stale_drain helper (the
        # third call site; landing-zone reject + apply_rc==3 are the other two). The
        # restore leaves the row pending holding the SAME stored diff, so a patch
        # that can NEVER verify re-selects, re-applies and re-restores against a
        # live agent body every cycle forever — the identical fossil the other two
        # sites were wired to bound. The helper owns the AUTO_REGEN / patch-source
        # gate, the enforce=1 loud-fail and the verdict handling. The restore has
        # already run, so — as at the landing-zone site — the single trailing
        # `continue` is the sole exit.
        emit_stale_drain "${PATCH_LABEL}" "${PATCH_TARGET}" "${patch_cycle}" "${patch_id}" "${timestamp}"

        continue
    fi
    if [[ "${GIT_TXN_RC}" -eq "${GIT_TXN_RESTORE_FAIL}" ]]; then
        # verify_patched failed AND the atomic restore ALSO failed — the target may
        # still hold the applied bytes (unrecovered in place). Escalated over
        # verify_failed: this is NOT a clean rollback, so it must NEVER reach the OK
        # fall-through (APPLIED++). Count as an error, log a distinct reason, and
        # loud-fail to stderr (shared-self-improve-hygiene Loud-Fail) — the
        # before-image in the backup dir is the manual recovery anchor.
        ERRORS=$((ERRORS + 1))
        emit_log "$(printf '{"ts":%s,"status":"error","reason":"restore_failed","pattern_label":%s,"target_file":%s,"recovery_anchor":%s}' \
            "$(printf '%s' "${timestamp}" | json_escape)" \
            "$(printf '%s' "${PATCH_LABEL}" | json_escape)" \
            "$(printf '%s' "${PATCH_TARGET}" | json_escape)" \
            "$(printf '%s' "${VERIFY_BEFORE_IMAGE}" | json_escape)")"
        printf '[daemon-apply] ERROR: atomic restore FAILED for %s (%s) — target may hold applied bytes, unrecovered. Recover manually from before-image: %s\n' \
            "${PATCH_TARGET}" "${PATCH_LABEL}" "${VERIFY_BEFORE_IMAGE}" >&2
        continue
    fi

    # GIT_TXN_RC == GIT_TXN_OK: the applied bytes are in place; the before-image
    # stays in the backup dir as the post-hoc rollback anchor until retention prunes.

    APPLIED=$((APPLIED + 1))

    # The landed record, read inside the apply-lock window (see the "Landed record" helpers). A failed
    # digest or diff leaves its field empty and is routed to exit 26 AFTER the flip, never before it.
    record_before_sha="$(get_body_hash "${GIT_TXN_BEFORE_IMAGE}")"
    record_after_sha="$(get_body_hash "${GIT_TARGET}")"
    # shellcheck disable=SC2310  # the rc IS the branch; get_landed_diff reports its own failure
    if ! record_diff="$(get_landed_diff "${GIT_TXN_BEFORE_IMAGE}" "${GIT_TARGET}")"; then
        record_diff=""
    fi
    record_model_id="$(get_model_id)"

    # applied row carries cycle_date + proposal_id so a future drain's
    # already_applied can match the full 4-tuple (and skip ONLY a true re-attempt
    # of this exact proposal, not other distinct-cycle proposals for the agent).
    # It also carries the full landed record (the durable copy). Every field stays a
    # masked substitution: an assignment that could trip errexit here would stop the
    # run between the landing and the flip.
    # It is appended only once the status is updated: a row that says applied for an
    # apply the next run undoes would skip its re-attempt (already_applied) and let the
    # status backfill flip it. Until then the journal holds it.
    # shellcheck disable=SC2312  # masking is the point — see the comment above
    applied_row="$(printf '{"ts":%s,"status":"applied","pattern_label":%s,"pattern_agent":%s,"target_file":%s,"cycle_date":%s,"proposal_id":%s,"commit_message":%s,"strategy":%s,"before_sha256":%s,"after_sha256":%s,"landed_diff":%s,"model_id":%s}' \
        "$(printf '%s' "${timestamp}" | json_escape)" \
        "$(printf '%s' "${PATCH_LABEL}" | json_escape)" \
        "$(printf '%s' "${PATCH_AGENT}" | json_escape)" \
        "$(printf '%s' "${PATCH_TARGET}" | json_escape)" \
        "$(printf '%s' "${patch_cycle}" | json_escape)" \
        "$(printf '%s' "${patch_id}" | json_escape)" \
        "$(printf '%s' "${apply_msg}" | json_escape)" \
        "$(printf '%s' "${APPLY_STRATEGY}" | json_escape)" \
        "$(printf '%s' "${record_before_sha}" | json_escape)" \
        "$(printf '%s' "${record_after_sha}" | json_escape)" \
        "$(printf '%s' "${record_diff}" | json_escape)" \
        "$(printf '%s' "${record_model_id}" | json_escape)")"
    # shellcheck disable=SC2310  # reported by the helper
    update_apply_journal "$(get_file_digest "${GIT_TARGET}")" "${applied_row}" || true # GA-ABSORB[handled@update_apply_journal]: named WARN there; a landing never stops short of its flip

    # -- DB status sync (idempotency gate) --------------------------------
    # Transition core.autoagent_proposals.status: pending/snoozed → 'applied'.
    # This flip is what removes the row from the next cycle's pending-backlog
    # selection (cross-cycle idempotency), and what ends the apply: the journal goes
    # only after it, so a flip that failed is an unfinished apply for the next run.
    # Backlog AND single sources → enforce=1 (loud-fail exit 6 if the flip
    # fails, so an apply without its status is never read as a landing). Report
    # source → enforce=0 (legacy best-effort for no-DB / today-only fallback).
    # The table copy of the landed record follows the flip with the same enforce split.
    status_enforce=0
    if [[ "${PATCH_SOURCE}" == "backlog" ]] || [[ "${PATCH_SOURCE}" == "single" ]]; then
        status_enforce=1
    fi
    update_db_status "${PATCH_LABEL}" "${PATCH_TARGET}" "${patch_cycle}" "${status_enforce}" "${patch_id}"
    emit_log "${applied_row}"
    delete_apply_journal
    create_apply_record "${status_enforce}"
done
}

# run_regen_for_single — accept-path. Invoke daemon_cycle.py to regenerate
# the stale diff for PROPOSAL_ID, parse its single stdout JSON object, and emit
# `action<TAB>axes` on stdout for the caller to branch on (the caller runs this
# in a $(...) subshell, so the action + axes MUST travel on stdout, not a global).
# daemon_cycle's human/diagnostic text stays on its own stderr (passed through).
# On a daemon_cycle crash / unparseable output → "unrecoverable" (loud-fail: the
# row stays pending, nothing is silently applied). Honors --dry-run.
run_regen_for_single() {
    local dc_out dc_rc=0
    local dc_args=(--regenerate-stale --proposal-id "${PROPOSAL_ID}")
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        dc_args+=(--dry-run)
    fi
    if [[ ! -f "${DAEMON_CYCLE_PY}" ]]; then
        printf '[daemon-apply] FATAL: daemon_cycle.py not found at %s (cannot auto-regen)\n' \
            "${DAEMON_CYCLE_PY}" >&2
        printf '%s\t%s\n' "unrecoverable" ""
        return 0
    fi
    # daemon_cycle exit: 0 regenerated/already_applied · 1 invalid/unrecoverable ·
    # 2 bad args. We branch on the JSON `action` (authoritative verdict), NOT the
    # exit code; the code is captured only for the log.
    if dc_out="$("${PKG_PYTHON}" "${DAEMON_CYCLE_PY}" "${dc_args[@]}")"; then
        dc_rc=0
    else
        dc_rc=$?
    fi

    # Parse the single JSON object's `action` + `preverify_axes`. Prefer jq
    # (script already prefers jq with python fallback); else python3.
    local action axes
    if command -v jq >/dev/null 2>&1; then
        action="$(printf '%s' "${dc_out}" | jq -r '.action // "unrecoverable"' 2>/dev/null || true)" # GA-ABSORB[handled@action-unrecoverable-default+regen-log-line]: a parse failure falls through to the unrecoverable default, which is logged
        axes="$(printf '%s' "${dc_out}" | jq -r '(.preverify_axes // {}) | to_entries | map("\(.key)=\(.value)") | join(",")' 2>/dev/null || true)" # GA-ABSORB[benign]: axes is optional log decoration — an empty value prints as an empty axes list
    else
        action="$(printf '%s' "${dc_out}" | python3 -I -S -c "${REGEN_PARSE_ACTION_PY}" 2>/dev/null || true)" # GA-ABSORB[handled@action-unrecoverable-default+regen-log-line]: a parse failure falls through to the unrecoverable default, which is logged
        axes="$(printf '%s' "${dc_out}" | python3 -I -S -c "${REGEN_PARSE_AXES_PY}" 2>/dev/null || true)" # GA-ABSORB[benign]: axes is optional log decoration — an empty value prints as an empty axes list
    fi
    [[ -n "${action}" ]] || action="unrecoverable"

    printf '[daemon-apply] auto-regen: daemon_cycle id=%s action=%s rc=%d axes=[%s]\n' \
        "${PROPOSAL_ID}" "${action}" "${dc_rc}" "${axes}" >&2
    # stdout = `action<TAB>axes` (single line). The caller runs this in a $(...)
    # subshell, so a plain global REGEN_AXES assignment would NOT survive — emit
    # both fields on stdout and let the caller split on the TAB.
    printf '%s\t%s\n' "${action}" "${axes}"
    return 0
}

# -- Apply-record table preflight (exit 25) --------------------------------
# Before the first apply AND before any housekeeping write: the sources whose landing writes a table
# record must find the table, else nothing is applied. The single source was checked in
# select_single_proposal, ahead of its live-trial read. A dry run writes no record, and the report
# fallback applies only with psql absent, so neither is checked.
if [[ "${DRY_RUN}" -eq 0 ]] && [[ "${PATCH_SOURCE}" == "backlog" ]]; then
    assert_apply_record_table
fi

# -- Retention prune (once per real cycle) ---------------------------------
# Housekeeping: drop age-expired before-image subdirs under BACKUP_DIR (the newest
# anchor is always protected). Skip in dry-run — it deletes real backup dirs.
# Best-effort + loud inside the helper: a prune failure never aborts the cycle.
if [[ "${DRY_RUN}" -eq 0 ]]; then
    prune_backup_retention
fi

# -- Drain (extracted apply loop) ------------------------------------------
apply_patch_rows

# -- Auto-regen on the stale path (--proposal-id + --auto-regen) ------
# Trigger: single mode, the apply did NOT land (APPLIED=0), the failure was the
# STALE/needs_regen path (NEEDS_REGEN>=1 — apply_diff rc 3, NOT a hard error),
# AND --auto-regen is set. Anything else (hard-error path, --auto-regen off)
# falls through to the unchanged exit-9 block below.
if [[ "${PATCH_SOURCE}" == "single" ]] && [[ "${APPLIED}" -eq 0 ]] \
    && [[ "${AUTO_REGEN}" -eq 1 ]] && [[ "${NEEDS_REGEN}" -ge 1 ]]; then
    printf '[daemon-apply] auto-regen: id=%s stale (needs_regen=%d) — invoking daemon_cycle regen\n' \
        "${PROPOSAL_ID}" "${NEEDS_REGEN}" >&2
    # run_regen_for_single emits `action<TAB>axes` on stdout (subshell-safe — a
    # global var would not survive $()). Split on the TAB.
    regen_out="$(run_regen_for_single)"
    regen_action="${regen_out%%$'\t'*}"
    regen_axes="${regen_out#*$'\t'}"
    [[ "${regen_axes}" != "${regen_out}" ]] || regen_axes=""  # no TAB → empty axes

    case "${regen_action}" in
        regenerated)
            # daemon_cycle UPDATEd proposed_diff with a fresh validity-gated diff
            # (skipped in dry-run — daemon_cycle does NOT touch PG then). Re-SELECT
            # the row (now carrying the fresh diff) and RE-ATTEMPT the apply via the
            # EXACT same apply path. Reset the per-attempt counters first so the
            # second drain's verdict reads cleanly.
            printf '[daemon-apply] auto-regen: id=%s regenerated — re-attempting apply\n' \
                "${PROPOSAL_ID}" >&2
            select_single_proposal
            PROCESSED=0
            APPLIED=0
            SKIPPED=0
            ERRORS=0
            NEEDS_REGEN=0
            apply_patch_rows
            if [[ "${APPLIED}" -ge 1 ]]; then
                printf '[daemon-apply] auto-regen: id=%s RE-APPLIED after regen\n' \
                    "${PROPOSAL_ID}" >&2
                exit 10
            fi
            printf '[daemon-apply] auto-regen: id=%s regenerated but re-attempt STILL did not land (needs_regen=%d errors=%d) — left pending\n' \
                "${PROPOSAL_ID}" "${NEEDS_REGEN}" "${ERRORS}" >&2
            exit 11
            ;;
        already_applied)
            # The change is already present in the file (committed earlier) — no
            # diff to land, no new commit. Mark the row applied via the SAME PG
            # status-flip path a normal successful single apply uses (enforce=1
            # loud-fail). PATCH_* are still populated from the first drain's row.
            printf '[daemon-apply] auto-regen: id=%s already_applied — marking row applied (no diff, no commit)\n' \
                "${PROPOSAL_ID}" >&2
            if [[ "${DRY_RUN}" -eq 0 ]]; then
                update_db_status "${PATCH_LABEL}" "${PATCH_TARGET}" "${patch_cycle}" 1 "${patch_id}"
            else
                printf '[daemon-apply] auto-regen: id=%s dry-run — skipping PG status flip\n' \
                    "${PROPOSAL_ID}" >&2
            fi
            exit 12
            ;;
        invalid)
            # Re-derived a diff but the 4-axis pre-verify FAILED. Leave pending,
            # surface the failing axes loudly (self-improve-hygiene loud-fail).
            printf '[daemon-apply] auto-regen: id=%s INVALID — pre-verify failed, row left pending (axes: %s)\n' \
                "${PROPOSAL_ID}" "${regen_axes:-unknown}" >&2
            exit 13
            ;;
        unrecoverable | *)
            # No landable diff after re-derive, OR daemon_cycle errored/unparseable.
            printf '[daemon-apply] auto-regen: id=%s UNRECOVERABLE — no landable diff, row left pending\n' \
                "${PROPOSAL_ID}" >&2
            exit 14
            ;;
    esac
fi

printf '[daemon-apply] processed=%d applied=%d skipped=%d needs_regen=%d errors=%d log=%s\n' \
    "${PROCESSED}" "${APPLIED}" "${SKIPPED}" "${NEEDS_REGEN}" "${ERRORS}" "${APPLIED_LOG}" >&2

# Single-proposal apply-failure exit code. In single mode the one selected
# row either applied (APPLIED=1 → success, fall through to exit 0) or failed to
# land (needs_regen, or an error path) leaving it pending. The API must see
# a NON-zero exit to report "could not apply" to the user → exit 9 (distinct
# from exit 8 "already terminal / no-op"). Batch/report modes are unaffected.
# (--auto-regen replaces this exit-9 stale path above; this block stays the
# default for --auto-regen-off OR a non-stale single failure (hard error).)
if [[ "${PATCH_SOURCE}" == "single" ]] && [[ "${APPLIED}" -eq 0 ]]; then
    printf '[daemon-apply] proposal id=%s could not be applied (needs_regen=%d errors=%d) — left pending\n' \
        "${PROPOSAL_ID}" "${NEEDS_REGEN}" "${ERRORS}" >&2
    # backfill below is skipped (we exit before it); single-mode apply-fail wrote
    # no canonical applied row, so there is no JSONL→DB drift to reconcile.
    exit 9
fi

# -- Post-step: status backfill reconciliation -----------------------------
# Closes the JSONL→DB gap automatically on every apply cycle. Idempotent
# (WHERE status='pending' → no-op when no drift). Non-fatal: backfill failure
# does NOT propagate to daemon-apply exit code, because file commit + DB are
# already updated in-loop via update_db_status — this is reconciliation only.
# Skipped in dry-run (the script itself is read+write to DB).
BACKFILL_SCRIPT="${HOME}/.glass-atrium/scripts/autoagent-status-backfill.py"
# Owner-only log dir under the data root, never /tmp: a /tmp log is readable by every
# local account and a pre-planted symlink there would redirect these appends.
BACKFILL_LOG_DIR="${GA_DATA_ROOT:-${HOME}/.glass-atrium}/logs"
BACKFILL_LOG="${BACKFILL_LOG_DIR}/autoagent-status-backfill.log"
if [[ "${DRY_RUN}" -eq 0 ]] && [[ -x "${BACKFILL_SCRIPT}" ]]; then
    (umask 077 && mkdir -p -- "${BACKFILL_LOG_DIR}") || true # GA-ABSORB[benign]: the backfill is non-fatal reconciliation — an unwritable log dir surfaces as the WARN below, never an apply failure
    chmod -- 700 "${BACKFILL_LOG_DIR}" 2>/dev/null || true # GA-ABSORB[benign]: tightening an existing dir is best effort; a dir we cannot chmod is not ours to repair here
    if [[ -L "${BACKFILL_LOG}" ]]; then
        printf '[daemon-apply] WARN status backfill log %s is a symlink — writing to stderr instead\n' \
            "${BACKFILL_LOG}" >&2
        BACKFILL_LOG=/dev/stderr
    fi
    backfill_ts="$(ts_now)"
    printf '[%s] [autoagent-status-backfill] invoking from daemon-apply (--from-date=%s)\n' \
        "${backfill_ts}" "${CYCLE_DATE}" >>"${BACKFILL_LOG}"
    if "${PKG_PYTHON}" "${BACKFILL_SCRIPT}" --from-date "${CYCLE_DATE}" \
        >>"${BACKFILL_LOG}" 2>>"${BACKFILL_LOG}"; then
        printf '[daemon-apply] status backfill completed (log=%s)\n' \
            "${BACKFILL_LOG}" >&2
    else
        printf '[daemon-apply] WARN status backfill failed (non-fatal, log=%s)\n' \
            "${BACKFILL_LOG}" >&2
    fi
fi

exit 0
