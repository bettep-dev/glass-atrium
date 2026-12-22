#!/usr/bin/env bats
# ci-change-filter-coverage.bats — every file a CI leg's suites read MUST trigger that leg's
# detect-changes filter (bash, python, monitor). The check EVALUATES the globs parsed out of the
# workflow: a literal-presence check would pass a glob that can never match the path it guards.
#
# Repo-only input: .github/workflows/ci.yml is a manifest NON-member and a consumer install has
# no `.github` directory at all, while scripts/test ships — hence the work-tree guard + a skip
# carrying its reason, same placement rule as the other repo-only suites.
#
# Run via: bats scripts/test/ci-change-filter-coverage.bats
# Requires: bats >= 1.5.0, bash 3.2+ (static read of one file — no CI run)

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"

# Hand-maintained `<leg> <path>` rows — a new cross-tree read must be added here AND to the
# filter. The glob evaluation below catches a filter-side regression; a missing row is invisible.
# bash rows: the three doc entries stand for the markdown/rule surface, each pinning a DIFFERENT
# covering set: the rule doc is reachable by `rules/**` too, thresholds.yaml by `skills/**`
# alone, and LICENSES-THIRD-PARTY.md by `**/*.md` and nothing else — so it is the only one of
# the three whose loss would follow from dropping that glob. It is a real bash-leg policy input:
# test/licenses-audit-gate.bats reads that document as its sole input, so a licenses-only PR
# that skipped the bash leg would retire the gate on exactly the change kind it polices.
# python / monitor rows: files outside each leg's own source globs that its tests read by
# path, or that its jobs install from (test-python + test-python-pytest share the `python`
# output, and each installs one requirements file; test-monitor + test-e2e run the Playwright
# install and Postgres setup composites and the retry composite both call, which the bash-leg
# ci-apt-install-retry.bats also reads).
# A path no filter claims (manifest.json, lib/python-pins/*.txt) gets no row and no filter entry: it
# runs every stack as it is, and a claim by one leg would skip the others.
# The autoagent/*.py bash rows are the modules test/ doctor suites load or copy into a sandbox.
# The shellcheck install composite is the test-bash job's own install step.
# The migration bash row stands for every migration, which check-migration-contract.bats reads
# as its tree check's input.
# The labels.tsv bash row stands for the reviewer catch-rate corpus data, which
# autoagent/test/reviewer-catch-rate.bats reads as its input: `autoagent/**` sits in the python
# filter, so only a corpus-dir glob reaches it.
LEG_PATHS='bash requirements.txt
bash requirements-dev.txt
bash config.toml.example
bash agent-registry.json
bash glass-atrium
bash .github/workflows/ci.yml
bash .github/actions/install-pinned-shellcheck/action.yml
bash .github/actions/install-playwright-chromium/action.yml
bash .github/actions/retry-apt-install/action.yml
bash .github/actions/setup-postgres-peer-auth/action.yml
bash monitor/prisma/migrations/20261203000000_add_queue_image_uploader/migration.sql
bash rules/glass-atrium/core-security.md
bash skills/glass-atrium-ops-token-audit/thresholds.yaml
bash LICENSES-THIRD-PARTY.md
bash autoagent/reviewer-catch-rate/labels.tsv
bash autoagent/daemon_cycle.py
bash autoagent/daemon_cycle_parts/__init__.py
bash autoagent/daemon_cycle_parts/aa_contract.py
bash autoagent/daemon_cycle_parts/aa_criteria.py
bash autoagent/daemon_cycle_parts/aa_instrument.py
bash autoagent/daemon_cycle_parts/aa_ledger.py
bash autoagent/daemon_cycle_parts/aa_progress.py
bash autoagent/daemon_cycle_parts/aa_records.py
bash autoagent/daemon_cycle_parts/aa_refusals.py
bash autoagent/daemon_cycle_parts/aa_state.py
bash autoagent/daemon_cycle_parts/aa_void.py
bash autoagent/daemon_cycle_parts/applied_edit.py
bash autoagent/daemon_cycle_parts/applied_recency.py
bash autoagent/daemon_cycle_parts/auth_backfill.py
bash autoagent/daemon_cycle_parts/backfill_process.py
bash autoagent/daemon_cycle_parts/budget_excerpt.py
bash autoagent/daemon_cycle_parts/budget_family.py
bash autoagent/daemon_cycle_parts/canary_files.py
bash autoagent/daemon_cycle_parts/canary_text.py
bash autoagent/daemon_cycle_parts/candidate_status.py
bash autoagent/daemon_cycle_parts/clock.py
bash autoagent/daemon_cycle_parts/cost_guard_alerts.py
bash autoagent/daemon_cycle_parts/cycle_records.py
bash autoagent/daemon_cycle_parts/cycle_verdict_store.py
bash autoagent/daemon_cycle_parts/cycle_verdicts.py
bash autoagent/daemon_cycle_parts/diff_normalize.py
bash autoagent/daemon_cycle_parts/diff_scans.py
bash autoagent/daemon_cycle_parts/diff_shape.py
bash autoagent/daemon_cycle_parts/diff_text.py
bash autoagent/daemon_cycle_parts/discharge_match.py
bash autoagent/daemon_cycle_parts/dwc_share_watch.py
bash autoagent/daemon_cycle_parts/failure_classes.py
bash autoagent/daemon_cycle_parts/gate_events.py
bash autoagent/daemon_cycle_parts/haiku_text.py
bash autoagent/daemon_cycle_parts/install_tree.py
bash autoagent/daemon_cycle_parts/lib_access.py
bash autoagent/daemon_cycle_parts/look_counts.py
bash autoagent/daemon_cycle_parts/loop_emit.py
bash autoagent/daemon_cycle_parts/loop_events.py
bash autoagent/daemon_cycle_parts/manifest_binding.py
bash autoagent/daemon_cycle_parts/manifest_ingest.py
bash autoagent/daemon_cycle_parts/manifest_lines.py
bash autoagent/daemon_cycle_parts/manifest_records.py
bash autoagent/daemon_cycle_parts/markdown_anchor.py
bash autoagent/daemon_cycle_parts/models.py
bash autoagent/daemon_cycle_parts/pair_reads.py
bash autoagent/daemon_cycle_parts/park_reasons.py
bash autoagent/daemon_cycle_parts/parked_guard.py
bash autoagent/daemon_cycle_parts/paths.py
bash autoagent/daemon_cycle_parts/pattern_discharge.py
bash autoagent/daemon_cycle_parts/pattern_grouping.py
bash autoagent/daemon_cycle_parts/pattern_labels.py
bash autoagent/daemon_cycle_parts/pg_access.py
bash autoagent/daemon_cycle_parts/post_apply_watch.py
bash autoagent/daemon_cycle_parts/power_contract.py
bash autoagent/daemon_cycle_parts/power_sizing.py
bash autoagent/daemon_cycle_parts/pre_verify_prompt.py
bash autoagent/daemon_cycle_parts/pre_verify_text.py
bash autoagent/daemon_cycle_parts/prompt_memory.py
bash autoagent/daemon_cycle_parts/prompt_signals.py
bash autoagent/daemon_cycle_parts/proposal_reads.py
bash autoagent/daemon_cycle_parts/redelegation_reference.py
bash autoagent/daemon_cycle_parts/removal_evidence.py
bash autoagent/daemon_cycle_parts/report_emit.py
bash autoagent/daemon_cycle_parts/roster_intake.py
bash autoagent/daemon_cycle_parts/signal_records.py
bash autoagent/daemon_cycle_parts/sink_degradations.py
bash autoagent/daemon_cycle_parts/spawn_reads.py
bash autoagent/daemon_cycle_parts/spend_ledger.py
bash autoagent/daemon_cycle_parts/stage_log.py
bash autoagent/daemon_cycle_parts/stale_diff.py
bash autoagent/daemon_cycle_parts/trial_ledger.py
bash autoagent/daemon_cycle_parts/trial_math.py
bash autoagent/daemon_cycle_parts/trial_reads.py
bash autoagent/daemon_cycle_parts/trial_records.py
bash autoagent/daemon_cycle_parts/trial_sizing.py
bash autoagent/daemon_cycle_parts/trial_sql.py
bash autoagent/daemon_cycle_parts/trial_voids.py
bash autoagent/daemon_cycle_parts/verify_files.py
bash autoagent/lib/editable_merge.py
bash autoagent/lib/gap_arbiter.py
bash autoagent/lib/roster_merge.py
python requirements.txt
python requirements-dev.txt
python hooks/track-outcome.sh
python hooks/pricing.json
python hooks/inject-scope-rules.sh
python hooks/validate-compliance-matrix.sh
python agent-registry.json
python agents/GLASS_ATRIUM_GLOBAL_RULES.md
python agents/glass-atrium-design-designer.md
python agents/glass-atrium-dev-android.md
python agents/glass-atrium-dev-angular.md
python agents/glass-atrium-dev-animator.md
python agents/glass-atrium-dev-aws.md
python agents/glass-atrium-dev-db.md
python agents/glass-atrium-dev-front.md
python agents/glass-atrium-dev-gsap.md
python agents/glass-atrium-dev-nestjs.md
python agents/glass-atrium-dev-node.md
python agents/glass-atrium-dev-python.md
python agents/glass-atrium-dev-rag.md
python agents/glass-atrium-dev-react.md
python agents/glass-atrium-dev-shell.md
python agents/glass-atrium-dev-swift.md
python agents/glass-atrium-intel-planner.md
python agents/glass-atrium-intel-reporter.md
python agents/glass-atrium-intel-researcher.md
python agents/glass-atrium-meta-agent.md
python agents/glass-atrium-meta-prompt-engineer.md
python agents/glass-atrium-qa-code-reviewer.md
python agents/glass-atrium-qa-debugger.md
python agents/glass-atrium-sec-guard.md
python agents/glass-atrium-wiki-curator.md
python config.toml.example
python glass-atrium
python lib/ga-daemons.sh
python lib/ga-env.sh
python lib/ga-launchd.sh
python monitor/prisma/migrations/20260611000000_init_squashed/migration.sql
python monitor/prisma/migrations/20260803000001_add_daemon_run_apply_status_provenance/migration.sql
python monitor/prisma/migrations/20260817000000_add_learning_pattern_liveness/migration.sql
python monitor/prisma/schema.prisma
python monitor/public/src/screens/model-config.jsx
python monitor/src/server/improvement/reject-buckets.ts
python monitor/src/server/improvement/reject.ts
python monitor/src/server/improvement/suppression-causes.ts
python monitor/src/server/middleware/audit-log.ts
python monitor/src/server/model-config-consts.ts
python monitor/src/server/outcomes/close.ts
python rules/glass-atrium/core-learning-log.md
python rules/glass-atrium/core-security.md
python scoped/scope-dev.md
python scoped/scope-security.md
python scoped/shared-turn-budget.md
python scripts/gate-audit.sh
python scripts/generate-manifest.sh
python scripts/lib/apply-lock.sh
python scripts/lib/apply-spine.sh
python scripts/lib/atrium-config.sh
python scripts/lib/claude-auth-env.sh
python scripts/lib/claude-memory-dir.sh
python scripts/lib/fakechat-cleanup.sh
python scripts/lib/ga-python.sh
python scripts/lib/mirror-farm.sh
python scripts/lib/path-guard.sh
python scripts/lib/pg-report-drop.sh
python scripts/lib/secret-scan.sh
python scripts/lib/tracked-paths.sh
python scripts/lib/wiki-compile-lock.sh
python scripts/lib/wiki-envelope.sh
python scripts/monitor-log-rotate.sh
python scripts/pg-backup.sh
python scripts/prune-worktrees.sh
python scripts/reconcile-backup-dir.sh
python scripts/render-launchd-plists.sh
python scripts/render-systemd-units.sh
python scripts/run-bats-parallel.sh
python scripts/systemd/glass-atrium.service.in
python scripts/systemd/glass-atrium.timer.in
python scripts/update.sh
python scripts/wiki-daemon-cycle.sh
python scripts/wiki-daily-compile.sh
python scripts/wiki-deadlinks.sh
python scripts/wiki-dedup.sh
python scripts/wiki-init-db.sh
python scripts/wiki-lock.sh
python scripts/wiki-sync.sh
python skills/glass-atrium-ops-orchestrator-role.md
monitor hooks/lib/review-flag-reasons.sh
monitor hooks/lib/style-ref-consts.sh
monitor hooks/lib/styleref-roster.sh
monitor hooks/pricing.json
monitor test/fixtures/configd/global-ipv4.txt
monitor .github/actions/install-playwright-chromium/action.yml
monitor .github/actions/retry-apt-install/action.yml
monitor .github/actions/setup-postgres-peer-auth/action.yml'

LEGS=(bash python monitor)

# Emits one glob per `- '<glob>'` line of the detect-changes `<key>:` filter. The range ends at
# the next bare key at any indent, so a renamed sibling cannot silently widen it.
_filter_globs() {
  local ci_yml="$1" key="$2"
  sed -n "/^[[:space:]]*${key}:[[:space:]]*\$/,/^[[:space:]]*[a-z_][a-z_]*:[[:space:]]*\$/p" "${ci_yml}" \
    | sed -n "s/^[[:space:]]*-[[:space:]]*'\\(.*\\)'[[:space:]]*\$/\\1/p"
}

# The filter is evaluated by dorny/paths-filter, i.e. picomatch, where a leading `**/` matches
# ZERO or more segments — so `**/*.md` covers a root-level `LICENSES-THIRD-PARTY.md`. Bash has
# no globstar inside `[[ ]]`: `**` collapses to `*` and the literal `/` then demands a slash, so
# a root-level path would read as uncovered against a filter that in fact covers it. The
# zero-segment form is therefore tried explicitly — without it this check mis-models the engine
# for every root-level path, which is the same defect class it exists to catch.
_matches_any_glob() {
  local path="$1" glob
  shift
  for glob in "$@"; do
    # shellcheck disable=SC2053
    # RHS stays unquoted on purpose — quoting it would force a literal compare, not a glob match.
    if [[ "${path}" == ${glob} ]]; then
      return 0
    fi
    if [[ "${glob}" == '**/'* ]]; then
      # shellcheck disable=SC2053
      if [[ "${path}" == ${glob#'**/'} ]]; then
        return 0
      fi
    fi
  done
  return 1
}

@test "coverage: every leg's cross-tree read matches at least one glob of that leg's filter" {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/workflows/ci.yml is a manifest non-member, absent from a consumer install"
  # `every` ANDs a filter's positive-only globs so none can match — every leg skips green, and
  # the `- '<glob>'` parse below cannot see the key that did it.
  ! grep -qE "^[[:space:]]*predicate-quantifier:" "${CI_YML}" || {
    printf 'predicate-quantifier key set in %s — `every` ANDs the positive-only globs, skipping every leg green\n' \
      "${CI_YML}" >&2
    return 1
  }
  local leg row_leg path glob uncovered="" unclaimed=""
  local -a globs
  while read -r row_leg path; do
    [[ " ${LEGS[*]} " == *" ${row_leg} "* ]] || unclaimed="${unclaimed}${row_leg} ${path}"$'\n'
  done <<<"${LEG_PATHS}"
  [[ -z "${unclaimed}" ]] || {
    printf 'row names a leg outside LEGS (%s), so no filter checks its path:\n%s' "${LEGS[*]}" "${unclaimed}" >&2
    return 1
  }
  for leg in "${LEGS[@]}"; do
    globs=()
    while IFS= read -r glob; do
      [[ -z "${glob}" ]] || globs+=("${glob}")
    done <<<"$(_filter_globs "${CI_YML}" "${leg}")"
    [[ "${#globs[@]}" -gt 0 ]] || {
      printf 'no %s filter globs parsed from %s — the parser lost its anchor\n' "${leg}" "${CI_YML}" >&2
      return 1
    }
    while read -r row_leg path; do
      [[ "${row_leg}" == "${leg}" ]] || continue
      _matches_any_glob "${path}" "${globs[@]}" || uncovered="${uncovered}${leg} ${path}"$'\n'
    done <<<"${LEG_PATHS}"
  done
  [[ -z "${uncovered}" ]] || {
    printf 'path matches NO glob of its leg filter (a PR touching only it would skip that leg):\n%s' \
      "${uncovered}" >&2
    return 1
  }
}

# A changed path no stack filter claims must not let every stack skip while ci-pass goes green.
@test "decide: an unclaimed path runs every stack, a claimed path runs only the stacks it reaches" {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/workflows/ci.yml is a manifest non-member, absent from a consumer install"
  local body="${BATS_TEST_TMPDIR:?}/decide.sh" out="${BATS_TEST_TMPDIR:?}/github-output"
  get_step_run_body "${CI_YML}" decide >"${body}"
  local name all bash_files python_files monitor_files bash_on python_on monitor_on expected got
  while IFS='|' read -r name all bash_files python_files monitor_files bash_on python_on monitor_on expected; do
    : >"${out}"
    run env ALL_FILES="${all}" BASH_FILES="${bash_files}" PYTHON_FILES="${python_files}" \
      MONITOR_FILES="${monitor_files}" BASH_CHANGED="${bash_on}" PYTHON_CHANGED="${python_on}" \
      MONITOR_CHANGED="${monitor_on}" GITHUB_OUTPUT="${out}" bash "${body}" </dev/null
    [[ "${status}" -eq 0 ]] || {
      echo "${name}: exit ${status}"
      echo "${output}"
      return 1
    }
    got="$(paste -sd ' ' "${out}")"
    [[ "${got}" == "${expected}" ]] || {
      echo "${name}: got '${got}', want '${expected}'"
      echo "${output}"
      return 1
    }
  done <<'EOF'
an unclaimed path runs every stack|["manifest.json"]|[]|[]|[]|false|false|false|bash=true python=true monitor=true
claimed paths skip the stacks they do not reach|["scripts/x.sh"]|["scripts/x.sh"]|[]|[]|true|false|false|bash=true python=false monitor=false
EOF
}
