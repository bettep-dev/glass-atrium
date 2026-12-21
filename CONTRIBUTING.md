# Contributing to Glass Atrium

Thanks for contributing. This document covers local setup, the test suites,
and the commit/PR contract. Keep changes small and focused — one concern per PR.

## Language policy

**All contributions must be in English**: code comments, commit messages, PR
titles and bodies, and documentation. The agent rule corpus states the same
default — see `agents/GLASS_ATRIUM_GLOBAL_RULES.md` → Absolute Rules → Output
Language, the canonical rule that everything the agents author is written in
English. A handful of narrow carve-outs are named there (user-facing replies,
detector literals, and quoted source material, which is reproduced rather than
authored); for anything contributed to this repository, English wins.

## Development setup

macOS is the primary platform. The installer also runs on Linux (apt on
Debian/Ubuntu, systemd user units in place of launchd), and CI runs the bats
suites and the install path on `ubuntu-latest` with the same hermetic
sandboxes. A change to the install path can only be exercised on one of the
two from a single machine — say in the PR which one you ran.

Shell/test tooling:

```sh
brew install bats-core jq shellcheck          # macOS
sudo apt-get install bats jq shellcheck       # Debian/Ubuntu
```

The monitor additionally needs:

- **Node 24 or newer** (CI default pinned in `monitor/.nvmrc`)
- **A local PostgreSQL (14+)** with peer authentication, listening on the
  `/tmp` Unix socket (the `host=/tmp` contract baked into
  `monitor/.env.example`). No passwords — peer auth only. On Linux the
  default socket directory is `/var/run/postgresql` (where Debian/Ubuntu
  packages listen); `GA_PG_SOCKET` names any other directory, and the setup
  script writes it into `monitor/.env`.

Bootstrap the monitor in one step (runs `npm ci`, renders `monitor/.env`,
creates the main + shadow databases, runs `prisma generate` and
`prisma migrate deploy`; idempotent):

```sh
cd monitor && bash scripts/oss-db-setup.sh
```

## Running the test suites

Bats suites (hermetic — they stub `psql`/`launchctl`/`claude` etc., so they
need neither Postgres nor launchd):

```sh
bats test/            # installer + release-gate suites
bats hooks/test/      # hook suites
bats scripts/test/    # operational-script suites
```

AutoAgent Python suites (pure stdlib, no third-party deps). The Python test
modules need **Python 3.11 or newer**, here and under `hooks/test` and
`scripts/test`; the daemon and the hooks themselves run on 3.9, which CI
checks by importing them there. `scripts/run-bats-parallel.sh` stops with a
named line when `python3` is older:

```sh
python3 -m unittest discover -s autoagent/test -p 'test_*.py' -v
```

Python lint and type check (CI pins the versions in the `gate-lint` job; the rule set is
`ruff.toml`, the type-checked modules and settings are `mypy.ini`; `mypy` reads the DB modules
against `psycopg`, so it needs that package installed beside it, as in that job):

```sh
ruff check .
mypy
```

Monitor typecheck + tests (Playwright chromium; run `oss-db-setup.sh` first,
see above). The suite refuses to run against the live database, so point
`MONITOR_TEST_DATABASE_URL` at a test-only one — create it once, migrate it,
then reuse it:

```sh
createdb -h /tmp glass_atrium_test
DATABASE_URL="postgresql://$(id -un)@localhost/glass_atrium_test?host=/tmp" \
  npm --prefix monitor exec prisma migrate deploy

npm --prefix monitor run typecheck
MONITOR_TEST_DATABASE_URL="postgresql://$(id -un)@localhost/glass_atrium_test?host=/tmp" \
  npm --prefix monitor test
```

The refusal compares the two connection strings by resolved identity, not by
text, so re-spelling the live URL (`127.0.0.1` for `localhost`, a different
socket path for the same socket, an extra query parameter) does not get past it.

Typecheck without a database is possible:

- Run `npm --prefix monitor run db:generate:offline`, then `npm --prefix monitor run typecheck` — the `gate-typecheck` CI job runs the same script.
- The script sets placeholder connection values itself, since Prisma's config resolves `env()` eagerly even though `prisma generate` never connects — export nothing, and put no credential on the command line.
- In a fresh checkout or git worktree, run the script rather than copying `monitor/src/generated` from another worktree.
- The client scripts (`monitor/public/src`) have their own check, which needs no database either: `npm --prefix monitor run lint` — ESLint with `monitor/eslint.config.mjs`, the last step of the same CI job.

## Testing changes against a live install

The bats suites are hermetic, so a hook or script change can pass them all and
still misbehave on a real install. The updater has a seam for exercising your
own tree against one: it can take a local source directory instead of a
published release.

**This is not an install or deploy mechanism.** A normal `glass-atrium update`
downloads the latest GitHub Release bundle and verifies every changed file
against the published manifest (`scripts/update.sh`, `update_fetch_release`).
The two variables below make it skip the network entirely and use your tree
verbatim — which bypasses the whole release-integrity story. Use it to validate
your changes on your own machine before merge. Never use it to install Glass
Atrium, and never use it to ship.

Both variables must be set; either alone is ignored:

- `ATRIUM_UPDATE_SRC_DIR` — the source tree to apply.
- `ATRIUM_UPDATE_SRC_MANIFEST` — the manifest to verify it against.

Regenerate the manifest first. The seam copies your manifest in verbatim, so a
stale one propagates: staging re-hashes each changed file and compares it to
`hashes[path]`, then aborts with `hash mismatch staging <path>` and leaves the
install untouched.

```sh
# the checkout (or git worktree) holding your change
SRC=~/src/glass-atrium
cd "$SRC" && ./scripts/generate-manifest.sh

ATRIUM_UPDATE_SRC_DIR="$SRC" \
ATRIUM_UPDATE_SRC_MANIFEST="$SRC/manifest.json" \
  glass-atrium update
```

The apply runs to completion with no prompt in front of it, so there is no step
between running that command and your install changing. Read the diff you are
about to deploy from git, and re-read `ATRIUM_UPDATE_SRC_DIR` before you press
return.

Then check that it worked:

- **Exit code.** 0 means applied. The named exit codes in the
  `scripts/update.sh` header identify which step failed
  and what to re-run — several of them mean the files landed but a post-apply
  step did not.
- **`glass-atrium doctor`**, via the *live* launcher on your `PATH`. Do not run
  the checkout's `./glass-atrium doctor`: the launcher anchors `GA_ROOT` to its
  own resolved location, so the repo copy inspects the repo tree and reports the
  manifest entries it checks as `FAIL : manifest entry mis-linked` — the
  symlinks under `~/.claude` point at the install, not at your checkout. That is
  an artifact of which launcher you ran, not a finding.

Two effects of an apply that are easy to miss:

- **Your harness config can be rewritten.** A post-apply step reconciles the
  hook bindings by running `glass-atrium wire-hooks`, which edits
  `~/.claude/settings.json`. It merges rather than replaces (bindings outside the
  Atrium hooks directories are preserved) and backs the file up once, immediately
  before its first write, to `settings.json.ga-backup.<YYYYmmdd-HHMMSS>`. A run
  with nothing to wire writes nothing and takes no backup.
- **Agent files do not simply overwrite.** Files under `agents/` are excluded
  from the deterministic file sync and go through the editable-region three-way
  merge in `autoagent/lib/editable_merge.py`, which keeps locally-evolved regions
  (see *A note on `agents/*.md`* below). So an agent-file change may correctly
  report `resolves with no net change (regions kept local) — no write` instead of
  landing, and a region-count mismatch or a merge conflict is reported and
  skipped rather than applied.

### Repairing a conflict-declined agent body

A `CONFLICT (merge-conflict)` decline is the tripwire working, not a fault: the
merged candidate carried literal conflict markers and a marker-bearing body is
corruption, so the local copy is kept and nothing is written. The decline is
recorded, one line per declined file, in `update-declines/conflict-declines.log`
beside the `agents-bak` rollback store — read it when a deploy transcript has
already scrolled past.

`agent_lifecycle` is not the repair route. Its six subcommands (`add`, `extend`,
`delete`, `orphan-scan`, `sync-inject`, `sync-gate-roster`) express no in-region
reconcile, and `extend` is additive-only — it halts on exactly the value mutation
a conflicted region requires. The pair below is the repair that works:

1. **Capture a pre-change image of both the live body and its base-store entry.**
   Required, not optional: steps 2 and 3 are hand edits to two files that must
   agree, and without the images the result can be neither verified nor reversed.
2. **Edit the live body** under `agents/` to resolve the conflicted region by
   hand, taking the vendor lines the release brought.
3. **Sync the base store** entry (`<state>/base-agents/<name>.md`) to the release
   body the conflict was reported against, so the next same-release run diffs
   against the anchor you actually resolved to rather than the stale one.
4. **Replay the resolver against the captured images.** The verdict transitions
   from `merge-conflict` to a no-op, and that transition is what proves closure —
   a green suite afterwards does not, since it cannot distinguish a resolved
   region from an untouched one.

## Database migrations

`glass-atrium update` applies pending migrations while the old monitor server is
still running, and restarts it only afterwards. A migration that drops or renames
something the old server reads (a column, a constraint, a table, a type or enum
value) leaves that server failing every such request until the restart. Ship such
a change as an **expand → contract** pair over two releases:

1. **Expand** (release N): the code stops reading and writing the thing, and any
   schema it moves to is added. Ship a migration for this half even when it changes
   no schema; its SQL can be a comment saying which reads stopped.
2. **Contract** (a later release): the migration drops or renames it, and carries
   one marker line naming the expand half's migration directory:

   ```sql
   -- contract-of: 20270101000000_stop_reading_queue_item_flag
   ALTER TABLE "monitor"."queue_items" DROP COLUMN "flag";
   ```

Before any file is swapped, the updater runs `scripts/check-migration-contract.py`
over the arriving migrations and refuses (exit 20, nothing applied) a destructive
one that has no marker, or whose expand half is not installed yet or arrives in the
same update. `ATRIUM_UPDATE_ALLOW_DESTRUCTIVE_MIGRATION=1` applies past it, for an
operator who stops the monitor first. A constraint dropped and added again under
the same name in one file is a replacement and passes. `glass-atrium db-setup`, the
first-install path, runs no check: no old server is running then.
`scripts/test/check-migration-contract.bats` runs the same rule over the tree, so a
new unpaired destructive migration fails CI; the migrations written before the
rule existed are exempt.

## Before you push

- `manifest.json` does not need to be current in your PR. It is built at
  release time: the release workflow regenerates it from the tagged tree,
  verifies it, attests it and attaches it to the GitHub Release, which is the
  copy `install.sh` and `glass-atrium update` read. CI regenerates it in the
  jobs that read it and reports a stale committed copy as a warning, not a
  failure. See [The release manifest](#the-release-manifest) for what is still
  checked on every PR.
- `scripts/pii-scan.sh --worktree-only` — must pass. It also flags credential
  shapes (private key headers, GitHub / `sk-` / AWS / Slack tokens); a deliberate
  fake token in a test fixture carries `# pii-scan: allow` on its own line.
- `shellcheck` any shell files you touched.
- Run the bats suites covering the directories you changed.

## The release manifest

`manifest.json` lists every shipped file with its SHA-256 and mode, the
version, and a `retired` map of files the project used to ship (the updater
uses it to remove an old file only while it is still unmodified). It is
generated by `./scripts/generate-manifest.sh` and never edited by hand.

Who refreshes it:

- **Release workflow** (`.github/workflows/release.yml`). On a `v*` tag it
  downloads the previous release's `manifest.json` asset, regenerates the
  manifest from the tagged tree with
  `generate-manifest.sh --carry-forward <previous asset>`, checks it with
  `--check --reference <previous asset>`, then builds, attests and uploads it.
  `--carry-forward` keeps every retired entry and every hash consumers received,
  so a committed copy that lags behind loses nothing.
- **Release-prep PR**. Bumping `ATRIUM_VERSION` in `scripts/generate-manifest.sh`
  includes a regenerated, committed `manifest.json`, so the copy in git catches
  up once per release.
- **You, optionally**. Regenerating and committing it in a feature PR is
  allowed, but not required.

What a PR is still held to:

- the committed copy passes `generate-manifest.sh --validate manifest.json`
  (valid JSON, the shape a regeneration writes, the current version stamp) —
  a hand-mangled conflict resolution fails here;
- every path it lists still exists. `glass-atrium doctor` fails on a listed
  file the checkout no longer has, because a source checkout deploys from that
  list. If you delete or rename a shipped file, regenerate the manifest;
- the retired map keeps every key the target branch carries (checked against a
  regenerated copy in the macOS install job).

A stale hash or mode, or a new file not yet listed, is reported as a
`manifest.json not current` warning on the doctor job and nothing more.

When running the suites locally, regenerate first
(`./scripts/generate-manifest.sh`): several suites read the member list as the
deploy set, just as CI does after its own regeneration. You can leave the
result uncommitted. If `manifest.json` conflicts during a merge or rebase,
take the target branch's copy (`git checkout --theirs manifest.json` during a
merge) unless you deleted or renamed a shipped file, in which case regenerate
after resolving.

## Commits, branches, and PRs

The source of truth is `rules/glass-atrium/core-git-workflow.md`. The short
version:

- **Subject format**: `- [x] <English imperative description>`
  (e.g. `- [x] Fix manifest check on empty worktree`).
- **Body**: optional; when present, separated from the subject by a blank
  line, explaining *why* rather than restating the diff.
- **Never** use `--no-verify` or `--no-gpg-sign`.
- **Branch naming**: `feature/<feature-name>` for features,
  `fix/<issue-name>` for bugs. No direct pushes to `main` — everything goes
  through a PR.
- **PR contract**: title under 70 characters; body includes a **Summary** and
  a **Test Plan** section.

## A note on `agents/*.md`

The agent instruction files under `agents/` are partly machine-evolved: a
background self-improvement loop patches them from accumulated outcome
records. PRs touching these files are welcome, but please explain the intent
in the PR body so the maintainer can reconcile your change with the live
evolution stream.
