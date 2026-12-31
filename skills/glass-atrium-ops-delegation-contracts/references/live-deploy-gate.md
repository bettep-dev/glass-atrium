# Live deploy + empirical verification (PRE-MERGE delivery gate — live-install bundle members only)

- **Pointer site**: `skills/glass-atrium-ops-orchestrator-role.md` → `## Document-Driven Workflow` step 6.

## Per-cycle order

`implementation → simplify → review of the modified files → local deploy of the combined unmerged tree → empirical verification on the live install → PR into main → CI → merge → sha-parity + recovery-snapshot reconcile`

- A prompt-file cycle inserts steps into this order: the pointer site, step 6's **Prompt-file tail**.
- Why pre-merge: a defect found before the merge is fixed on its branch, one found after is already in `main`; a fix delivered to the repo alone leaves live agents running the defect until a later deploy or release delivers it.

## Steps of the order

- **Deploy the combined tree** — all of the cycle's branches composed over current `main`, never one branch at a time.
  - Why: only the combined tree matches what the merge produces.
  - Route: the sanctioned updater's local-source seam; its env vars and the copy-step idiom: `references/deploy-safety-idiom.md`.
- **Verify empirically on that live install** — rule and behavior probes, live test execution, doctor and monitor state.
  - A probe run against the repo tree does not satisfy this gate.
  - A session started only as a probe declares itself to the owner queue: launch it with `ATRIUM_QUEUE_PROBE=1` in its environment (`scripts/lib/queue-session.sh` → `QUEUE_PROBE_DECLARED`).
    - Its register then marks it a probe: hidden on the Queue page, refused as a message or relay target and as a relay sender.
    - Honest backing — unmeasured: that a `claude -p` probe's SessionStart hook inherits the launcher's variable; a probe that runs the CLI's `register` under it is marked either way.
  - **Why the live suite is the threshold** (the threshold itself: the pointer site):
    - The daemon's green-suite gate (`autoagent/daemon-apply.sh` → `verify_green_suite`) runs the same runner and re-entry sentinel, so a red run here aborts a daemon cycle there after one retry.
    - The runner recurses the test roots on disk, so a stale `.bats` the repo no longer ships fails only on the live install.
- **Only on green, open the PR into main and merge it.**
  - A defect the probes surface after a green suite run is fixed on its branch and deployed again before that PR is opened; the fix's own tests, the rule and behavior probes, and the doctor and monitor state are repeated, not the whole suite; a fix to a safety control repeats the whole suite too.
  - Merging still needs the explicit per-cycle approval: `rules/glass-atrium/core-git-workflow.md` → `## Pull Requests` → **Merge authorization**.
- **After merge, reconcile sha parity** — merged `main` and the deployed tree must be content-identical.
  - A divergence means something landed that was never on the verified tree, or the deploy drifted; a follow-up deploy from merged `main` closes it.
  - The recovery-repo snapshot reconcile runs here too: `scripts/snapshot-live-repos.sh` records the deployed tree in the live per-directory repos, so a restore rolls forward, not back.

## Scope and backing

- **Live-install bundle members**: the files `manifest.json` lists.
- **Post-merge deploy — narrow cases, never the default**:
  - the release flow, which re-publishes from merged `main` — this gate does not say when a release is cut;
  - a cycle where no pre-merge deploy was possible — deploy from merged `main` and run the same empirical verification.
- **Boundary**: the deploy is delegated, never self-executed (`skills/glass-atrium-ops-orchestrator-role.md` → `## Orchestrator Identity`).
  - This gate's live write goes through the sanctioned updater alone; a manual write into the live install is forbidden.
- **Honest framing — honor-system, not mechanically enforced**: nothing blocks a PR opened ahead of the verification.
