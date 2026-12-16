# Work handoff (progress record)

This file is the running record of the cleanup work on `develop`: what was
merged, what is open, which rules the work follows and what comes next. Whoever
picks the work up reads this file first and updates it through a pull request,
like any other change.

Last updated: 2026-12-16 17:50 UTC.

## Working rules

- Every change is a pull request against `develop`. `main` is not touched by
  this work.
- One unit per pull request. A pull request is merged with a merge commit, and
  only after `ci-pass (required)` has passed and there is no conflict.
- No force-push, no rebase and no amended commit on a pushed branch. When a
  branch conflicts with `develop`, `develop` is merged into it.
- A test is never skipped or switched off to get a green run.
- A move keeps behavior as it is. Lines move verbatim where they can; a comment
  that would become false in the moved code gets the smallest fix, and the pull
  request names it.
- Wording outside the moved code (comments, test headers, rule texts) changes
  only after the maintainer has approved that change. Where a move would leave
  such a pointer stale, the pull request lists it under "Open questions for the
  maintainer".
- `CHANGELOG.md` gets a line only for a user-facing change. `manifest.json` is
  regenerated at release, not in these pull requests.
- Recommendations take the way without shortcuts as the baseline.

### CI notes

- `ci.yml` cancels a run in progress when a new one starts on the same ref.
  Before merging into `develop`, wait until the current run on `develop` has
  finished, or the merge cancels it.
- The job "test: install path (local bundle seam, macos-latest)" runs on a
  GitHub-hosted macOS runner. GitHub cancels it after 15 minutes in the queue
  when no runner is assigned to it (the job shows no runner and no step). That
  makes `ci-pass (required)` fail although no code ran. On 2026-12-16 each such
  cancel carried GitHub's own annotations: "The job was not acquired by Runner
  of type hosted even after multiple attempts" and a notice about capacity
  constraints for macOS arm64 runners. Up to 08:00 UTC that day none of 28
  macOS jobs was cancelled this way; from then until 13:09 UTC, 8 of 46 were,
  and 8 more waited 5 or 10 minutes. Nine more were cancelled between 13:55
  and 17:38 UTC. The 15 minutes are not a setting of this repository
  (`timeout-minutes` counts run time only).
- A monitor test shard can fail at the step "Install Playwright chromium with
  system deps" when `apt-get update` gets a 403 from a package repository that
  the runner image lists. This happened three times on 2026-12-16 and passed
  on a re-run each time.
- The practice for both: re-run the failed jobs of a run once at most, only
  after the run has completed, and only for a failure that is not the pull
  request's own. More re-runs need the maintainer's word.
- To keep the macOS queue short, a new branch is pushed only after the previous
  pull request's run has finished.

## Monitor structure cleanup

Goal: a routes file under `monitor/src/server/routes/` holds the route
registration and the HTTP handlers (parameter parsing, replies, log lines, the
mapping of a database failure to a reply, caches). The SQL, the database row
shapes, the row mapping and the calculations live in a folder per screen under
`monitor/src/server/<screen>/`.

How a unit is done:

- A loader takes the Prisma client as its first parameter
  (`PrismaClient` from `generated/prisma/client.js`).
- The shared converters come from `monitor/src/server/db-values.ts`.
- A test imports a name from the file that holds it.
- `monitor/README.md` lists every new file in its layout tree.
- Local checks before the push: `npm run typecheck`, `npm run typecheck:test`,
  `npm run lint`, the tests that need no database, and a line-by-line compare
  of the old file with the new set of files. The tests that need the test
  database run in CI.

### Merged into `develop` on 2026-12-16

| PR | What it did |
| --- | --- |
| #585 | Open the agent drawer's four hover-only definitions from an info button in its head |
| #586 | Open the review-flag notes in the Task results row drawer from an info button in its head |
| #587 | End a hook dispatcher call with its own message when a result file is gone |
| #588 | Move seven monitor hover notes into visible words and info buttons |
| #589 | Correct two rule texts on the model option and on rule delivery |
| #590 | Bring three `design.md` lines in line with the tokens and the accent rule |
| #591 | Move the markdown heading anchors out of `daemon_cycle.py` |
| #592 | Move the removal evidence rule out of `daemon_cycle.py` |
| #593 | Move the outcome-signal record types out of `daemon_cycle.py` |
| #594 | Move the spawn and window-count reads into a `daemon_cycle` part |
| #595 | Move the A/A criteria that read spawn facts into a `daemon_cycle` part |
| #596 | Move the guardrail baseline reads and three trial reads into `daemon_cycle` parts |
| #597 | Move the exit codes, the skipped proposal and the model family into `daemon_cycle` parts |
| #598 | Gather the guarded PostgreSQL helper imports of `daemon_cycle.py` in one part |
| #599 | Move the agent lifecycle CLI and delete-request code out of the agents routes file |
| #600 | Move the outcomes-side queries of the agents screen out of the routes file |
| #601 | Move the remaining queries of the agents screen out of the routes file |
| #602 | Move the attribution and channel-liveness queries out of the outcomes routes file |
| #603 | Move the heatmap query out of the outcomes routes file |
| #604 | Move the apply and restore script runners out of the improvement routes file |
| #605 | Move the shared filters and the cross-analysis queries out of the outcomes routes file |
| #606 | Move search, detail and the close writes out of the outcomes routes file |
| #607 | Move the loop-events, corpus-audits and correction-signals reads out of the improvement routes file |
| #608 | Move the learning-log read and the suppression vocabulary out of the improvement routes file |
| #609 | Move the stats read and the tier fold out of the improvement routes file |
| #610 | Move the main view read out of the improvement routes file |
| #611 | Move the reject and restore queries out of the improvement routes file |
| #612 | Move the format and audience helpers out of the documents routes file |
| #613 | Move the document row shape and the by-id reads out of the documents routes file |
| #614 | Move the group statements out of the documents routes file |
| #615 | Move the content-hash probes and the row delete out of the documents routes file |
| #616 | Move the stage vocabulary out of the documents routes file |
| #617 | Move the two list reads out of the documents routes file |
| #618 | Move the row writes out of the documents routes file |
| #619 | Move the six cost reads out of the cost routes file |
| #620 | Add the work handoff record under docs |
| #621 | Move the two telemetry statements out of the telemetry routes file |

### Open pull requests (as of the time above)

None from this work, apart from the pull request that carries this update
(#469, a Dependabot bump against `main`, is not part of it). `develop` is at
the merge of #618, with all checks passed.

#611 was opened at 10:15 UTC and merged at 14:01 UTC: its macOS install-path
job was cancelled four times for lack of a runner and passed on the fifth
attempt. #612 to #618 were stacked on it and were merged after it, one at a
time, each after the run on `develop` had finished with all checks passed.
On `develop` the same job was cancelled for lack of a runner once after the
merge of #611, twice after #614, three times after #616 and twice after #618;
each time a later attempt passed.

### What is left in the routes files

Routes files that still run database statements themselves:

- `clauded-docs.ts`: the search execution and the bigm probe. Moving the search
  execution would make comments in other files stale (see the open questions),
  so it waits for an answer.
- `dashboard.ts`, `health-detail.ts`, `model-config.ts`, `wiki.ts`: not
  started. Comments and test headers elsewhere name these files as the place of
  shared helpers, so each needs the pointer question answered first.
- `health.ts`: the `SELECT 1` liveness probe only.

Done on the server side: `agents.ts`, `outcomes.ts`, `improvement.ts`,
`cost.ts` and `telemetry.ts` run no database statement themselves any more.

After the server side: the screen files under `monitor/public/src/screens/`.
How to split them is a design decision that has not been made.

## `daemon_cycle.py` cleanup

`autoagent/daemon_cycle.py` is being split into parts under
`autoagent/daemon_cycle_parts/` (#591 to #598). The agreed order for what
remains:

1. The guarded PostgreSQL helper imports in one part: done in #598.
2. A part for the constants read from the environment: waits for the
   maintainer's answer on whether such a part is wanted.
3. The stage code into parts.
4. The Tier-1 anchor test and the rule citations.

## Decisions the maintainer made on 2026-12-16

- The monitor structure cleanup runs beside the `daemon_cycle.py` cleanup.
- For the outcomes units (#605, #606), the improvement units (#610, #611) and
  the documents stage vocabulary (#616), the file paths and function names in
  the tests and comments that point at the moved code are fixed together with
  the move. In #616 this covers the path only, in the five places that name the
  stage list. Other wording stays as it is.
- This record is kept on `develop` and updated through pull requests.
- #611: the macOS install-path job may be re-run beyond the one re-run, up to
  four more times, with the workflow left as it is. This covered #611 only; the
  second of the four passed.
- Merges of #615 to #618: when the macOS install-path job of a run on
  `develop` was cancelled only for lack of a runner, it may be re-run up to
  four times per run, with the workflow left as it is. This covered those
  merges only.

## Open questions for the maintainer

- macOS install-path job: on a day with short runner capacity a run fails
  without any code having run, and someone has to re-run it by hand. One way
  to handle this in the repository is a small workflow that re-runs, a bounded
  number of times, only the jobs that were never assigned a runner. It would
  need the `actions: write` permission, and a workflow triggered by
  `workflow_run` runs from the default branch, so it would work only once it
  is on `main`. Wanted? Nothing in `ci.yml` was changed for this.
- Playwright install step: should the 403 from the runner image's package
  repository be handled in `ci.yml` (for example a retry of the step), or is a
  manual re-run enough?
- `main` has #622 (bounded transcript reads in three hooks, merged at 15:04
  UTC on 2026-12-16), which `develop` does not have. Bring it into `develop`
  now through a pull request, or leave it for the next release merge?
- Documents search: when the search execution moves out of
  `routes/clauded-docs.ts`, should the pointers be fixed in the same pull
  request? They are the header of `clauded-docs/search-sql.ts` ("execution is
  the route layer's job"), the "route-local" comment on the search hit type and
  the header of `test/clauded-docs.optimistic-lock.test.ts`.
- Should a pointer that only names a path be fixed together with a move from
  now on, without asking each time?
- #619 left two comments that name `cost.ts` as the place of a pattern
  (`types/outcomes.ts`, `agents/outcome-stats.ts`). Fix them?
- Several routes files and folders carry their own copy of `bigintToNumber`;
  the telemetry copy has no safe-integer guard. Unify them on
  `db-values.ts`?
- `routes/agents.ts` still re-exports `buildAgentMembershipFilter`, and
  `test/agents.membership-filter.unit.test.ts` imports it from there on
  purpose. Keep the re-export, or point the test at `agents/registry.ts`?
- The `_pg_*` aliases in the `daemon_cycle` parts: give them public names?
- `mypy.ini` sets `follow_imports = silent` for several modules; the findings
  it hides have not been looked at.
- Smaller items are listed in the pull request bodies under "Open questions
  for the maintainer" (#604 to #621).

## Earlier history

The record of the work before this file existed is kept by the maintainer and
has not been copied here yet. It will be added in English in a later pull
request.
