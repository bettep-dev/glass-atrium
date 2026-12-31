# claude-monitor — Atrium Monitor

## Overview

Real-time monitoring dashboard for the Claude Code agent system. A single-process
app: Fastify 5 backend + React 18 UMD frontend (esbuild precompile, no bundler) on
top of the PostgreSQL `glass_atrium` DB single sink. It tracks cost/tokens, agent
activity, Outcome Records, the learning/self-improvement loop, system health, the
wiki knowledge store, managed Claude documents, and the system architecture
diagrams in one place.

## Screens (9)

The `NAV` registry in `public/src/app.jsx` is the single SoT — `id` is the hash
routing key, `label` the displayed (English UI) name.

| # | id | Label | Data source |
|---|------|------|------------|
| 01 | `dashboard` | Dashboard | `core.outcomes`, `core.cost_events`, `core.agent_events` aggregates |
| 02 | `cost` | Cost & usage | `core.cost_events` (per-model, per-agent breakdown) |
| 03 | `model-config` | Models & budgets | `monitor.model_config` (per-domain model assignments + per-call USD budget caps, `/api/model-config` GET/PUT) |
| 04 | `agents` | Agents | `core.agent_events`, `agent-registry.json` join |
| 05 | `outcomes` | Task results | `core.outcomes` (result/metric_pass/confidence) + markdown body explorer |
| 06 | `improvement` | Learning | `core.learning_log`, `core.correction_signals`, `core.autoagent_*` consolidated join (`/api/improvement`) |
| 07 | `wiki` | Wiki | `wiki.notes`, `wiki.dirty_flag`, `core.daemon_runs`, `core.daemon_run_payload` (read-only, `/api/wiki`) |
| 08 | `architecture` | System map | `src/server/architecture/diagrams-source.ts` (Mermaid SoT) + flow-extractor + live overlay |
| 09 | `clauded-docs` | Documents | `monitor.documents` (clauded-docs CRUD + doc_status + groups + 4-format viewer) |

> Learning + self-improvement are consolidated into the single `improvement`
> screen. The former alerts screen was removed along with the alert subsystem.

### How a new Queue item reaches the owner

- **Rule**: telling the owner must not depend on an open page. A page shows an
  item only by reading the monitor, and a page that does not run reads nothing.
- **Today** the open page is the only way, so each case stands as follows:

| Case | A new item |
|---|---|
| The page is in front | shows at once by the change stream, else by the page's next check |
| A hidden tab that is awake, or a window behind another one | shows by the page's next check; a hidden tab holds no change stream |
| A minimised window | as a hidden tab while the computer is awake; the browser may run its checks once a minute |
| A suspended page, such as a phone with its screen locked | nothing arrives; the page reads at once when it is shown again |
| A closed tab | nothing arrives; the next page load shows it |

- Only a web push can tell the owner in the last two cases, and the monitor
  sends none.
- **A check's read that gets no answer** ends as failed after 20 seconds, the read
  of the machine's waiting line and the page's renewal of its session included,
  and a later check reads again. A send has no such limit.
- **Tests**: a change to how the page reads keeps one test for each case a page
  can serve, never for the page in front alone
  (`test/queue.page.client.test.ts` → `a new item while the page is not in front`).

## Tech Stack

### Backend

- **Runtime**: Node.js 24 or newer (`.nvmrc` = `24` is the CI default, `engines.node` = `>=24.0.0`)
- **Web framework**: Fastify `^5.8.5` (`@fastify/static` `^9.1.3` for SPA static serving)
- **ORM**: Prisma `^7.8.0` (driver-adapter mode — `@prisma/adapter-pg` `^7.8.0` + `pg` `^8.20.0`)
- **Logger**: Fastify built-in Pino (transport configured in `logger.ts`)
- **PDF/sanitize dependencies**: `playwright` (headless PDF export) · `isomorphic-dompurify` (HTML sanitize) · `node-html-parser` (structure validation) · `js-yaml` (architecture YAML parsing)
- **Dev**: `tsx watch` (HMR) / production: `tsc` build, then `node dist/server/main.js`

### Database

- **PostgreSQL 14+** — migrations use PG 14 features only; the operating SoT is PG 14.19 (see Migration Notes below)
- **Authentication**: Unix-socket peer auth — `listen_addresses=''` (TCP disabled by policy)
- **Schema split**: `core` (operational data) · `wiki` (knowledge base + FTS) · `monitor` (monitoring metadata) — **21 models** total (`prisma/schema.prisma` `model` declarations: core 15 · monitor 4 · wiki 2)

#### Migration Notes (PostgreSQL version)

- **Actual running version**: PostgreSQL **14.19** (Homebrew install) — "PostgreSQL 14" in this README is the SoT
- **Migration set**: a squashed OSS baseline migration followed by incremental
  migrations (see `prisma/migrations/`) — the directory, not a hardcoded count,
  is the SoT
- **Never edit applied migrations**: Prisma migration-immutability contract —
  changing the SQL/comments of an applied migration causes a checksum mismatch,
  `prisma migrate status` drift detection, and `prisma migrate deploy` failure on
  new environments
- **Authoring rule for new migrations**: do NOT state the runtime PG version in
  migration comments. Record only the **minimum PG version** the SQL feature
  requires (e.g., "PostgreSQL 9.6+ for `ALTER TYPE ADD VALUE IF NOT EXISTS`").
  The runtime version's single authority is this README

### Frontend (no bundler · esbuild precompile)

- **React 18.3.1 UMD** (`react` / `react-dom` production builds)
- **No CDN**: every browser library, stylesheet and font is a repository copy under `public/assets/vendor/npm/<package>@<version>/`, byte for byte from the npm tarball and pinned by `vendor-assets.json` — the UI works with no internet. `npm run vendor:assets` refetches them after a version bump
- **JSX transpile**: `npm run build:jsx` pre-compiles `public/src/*.jsx` with **esbuild** to one ES module per file (`--format=esm`, `--jsx=transform`) under `public/dist/`, which `public/index.html` loads with `type="module"`. In-browser Babel-standalone transpilation is retired (see the `public/index.html` comment)
- **Module loading**: every file under `public/src` is an ES module and takes what it needs by `import` (`app` imports the screens, the screens import `ui.js` and the data files), so the import graph, not the `<script>` order in `index.html`, decides what runs first. The vendored libraries are classic scripts and run before any module. A name is shared through `window` only when `eslint.config.mjs` → `WINDOW_GLOBALS` lists it.
- **Tailwind 3.4.17, precompiled**: `public/styles/tailwind.css` is committed, built by `npm run build:css` from the classes in `public/index.html` + `public/src/` with the theme in `public/tailwind-config.js`; `test/tailwind.static-css.unit.test.ts` fails while it is stale. After adding a class to a screen, run `npm run build:css`. A class only a variable names (`text-${tone}`) needs a safelist entry in `tailwind.config.cjs`. Stored HTML documents carry their own utility classes, which no source names: the document viewer starts the vendored Tailwind runtime for those only (`public/tailwind-runtime-loader.js`)
- In-house token CSS (`public/styles/tokens.css`, `base.css`)
- **Charts**: Recharts 2.15.4 UMD (with the `prop-types` UMD peer dep)
- **Architecture diagrams**: Mermaid 11.15.0, the same bytes as the installed dependency (`mermaid.render()` to SVG, `startOnLoad:false`) + svg-pan-zoom 3.6.2 (wheel zoom + drag pan)
- **Document-viewer extras**: highlight.js 11 (agent-only YAML/JSON syntax highlight) · marked 13 (Outcome markdown parser) · DOMPurify 3 (sanitizer)
- **Fonts**: Pretendard (variable) + JetBrains Mono (variable), self-hosted through `public/styles/fonts.css`

## Directory Layout

```
monitor/
├── prisma/                     # PostgreSQL schema + migrations
│   ├── schema.prisma           # 3 schemas (core/wiki/monitor), 21 models
│   └── migrations/             # squashed OSS baseline + incremental migrations
├── src/server/                 # Fastify backend
│   ├── main.ts                 # entry point (port via ATRIUM_MONITOR_PORT, default 16145, 127.0.0.1)
│   ├── db.ts                   # Prisma client + driver adapter
│   ├── db-values.ts            # bigint / Decimal / DATE converters shared by the query modules
│   ├── exec-failure.ts         # the one reader of a failed child process: exit code, stdout, stderr
│   ├── install-root.ts         # the install root (ATRIUM_ROOT, else GA_ROOT), its scripts/update.sh and that script's env
│   ├── logger.ts               # Pino config
│   ├── routes/                 # API routes
│   │   ├── index.ts            # route barrel — registerRoutes (12 registrations)
│   │   ├── health.ts / health-detail.ts
│   │   ├── dashboard.ts
│   │   ├── architecture.ts     # architecture screen (Mermaid source delivery)
│   │   ├── cost.ts
│   │   ├── agents.ts
│   │   ├── outcomes.ts
│   │   ├── wiki.ts             # wiki screen (read-only PG sources)
│   │   ├── clauded-docs.ts     # managed-docs CRUD + doc_status + groups
│   │   ├── telemetry.ts        # skill/agent activation telemetry INSERT
│   │   └── improvement.ts      # learning + self-improvement single join view
│   ├── clauded-docs/           # document body storage + pre-emit validation
│   │   ├── html-validator.ts   # multi-stage pre-emit gate
│   │   ├── d8-thresholds.json  # numeric thresholds single SoT
│   │   ├── sanitize.ts         # DOMPurify HTML sanitize
│   │   ├── storage.ts          # HTML primary FS storage
│   │   ├── pdf-export.ts       # Playwright headless PDF
│   │   ├── format.ts           # body format tokens + file-extension mapping
│   │   ├── audience.ts         # exposure bit: allowed values, per-format default, stored-value normalization
│   │   ├── stages.ts           # work-stage vocabulary: stage list, write/read sets, stage SQL fragments, move + cascade predicates
│   │   ├── row.ts              # monitor.documents row shape + the one selected column list
│   │   ├── row-reads.ts        # reads keyed by id or content hash: one row, a batch, existence probe, content-hash probes, newest successor, revision-chain walk
│   │   ├── row-writes.ts       # row writes: insert (closes the superseded row), compare-and-set update, status write for a row or its group, delete (returns the row as it was)
│   │   ├── list-reads.ts       # the two list reads: flat page (or one group's members), page of groups with its counts, row → response-row mapping
│   │   ├── group-statements.ts # group (folder) statements: member lookups, group/ungroup/move, display order, lone-member probe
│   │   ├── search-reads.ts     # the search reads: pg_bigm probe, page of hits with its count, hit → response-row mapping
│   │   └── search-sql.ts / indexable-text.ts
│   ├── architecture/           # architecture screen backend
│   │   ├── diagrams-source.ts  # Mermaid diagram SoT
│   │   ├── parser.ts           # SystemFlowGraph parser
│   │   ├── flow-extractor.ts
│   │   └── live-overlay.ts
│   ├── agents/                 # agents screen backend
│   │   ├── registry.ts         # agent-registry join + canonical-membership gate
│   │   ├── circuit-breaker.ts  # per-agent circuit-breaker snapshot
│   │   ├── outcome-stats.ts    # core.outcomes aggregations (queries + row mapping)
│   │   ├── event-stats.ts      # agent_events lifecycle / latency + budget-overage rollups
│   │   ├── summary.ts          # summary list: queries, status buckets, sort + limit
│   │   ├── failure-reasons.ts  # breakage rows + keyword classification
│   │   ├── lifecycle-cli.ts    # agent_lifecycle CLI runner + exit codes
│   │   └── delete-request.ts   # DELETE validation, argv, dry-run report parser
│   ├── outcomes/               # outcomes screen backend
│   │   ├── attribution-daily.ts # attribution_source daily series: category map, queries, pivots
│   │   ├── channel-liveness.ts # recording-channel watchdog: thresholds, query, verdict
│   │   ├── close.ts            # the two close mutations (closed_at only)
│   │   ├── cross-analysis.ts   # cross-analysis aggregates: queries, row shapes, pivots
│   │   ├── detail.ts           # single-row query + response mapping
│   │   ├── filters.ts          # shared filter set: WHERE builder, row count, prior-window bounds
│   │   ├── heatmap.ts          # DOW × Hour activity grid: query, grid fill, window dates
│   │   ├── literals.ts         # closed literal sets of core.outcomes columns + normalizers
│   │   ├── search.ts           # /search rows + total + prior window, row mapping, sort
│   │   └── ratio.ts            # shared rate helper
│   ├── improvement/            # improvement screen backend
│   │   ├── apply-script.ts     # daemon-apply.sh runner, exit codes, stderr readers
│   │   ├── confidence-distribution.ts # main view: confidence_observed per promotion lane
│   │   ├── corpus-audits.ts    # /corpus-audits: series rows + count + newest cycle date
│   │   ├── correction-signals.ts # /correction-signals: agreement counts + recent rows
│   │   ├── filters.ts          # WHERE builders: proposal window, actionable feed, outcome window, daemon provenance
│   │   ├── grader-crosscheck.ts # main view: grader cross-check state distribution
│   │   ├── join-meta.ts        # main view: outcome agents linked to proposals, orphan count
│   │   ├── learning-log.ts     # /learning-log: patterns, parked + dormant rows, suppression buckets
│   │   ├── loop-events.ts      # /loop-events: recent events + result distribution
│   │   ├── membership-where.ts # WHERE wrapper for the registry-membership fragment
│   │   ├── outcome-summary.ts  # main view: outcome aggregate scan + fold
│   │   ├── overview.ts         # main view loader: query batches, optional-metric fallback, folds
│   │   ├── proposals.ts        # main view: proposal list, actionable feed, row mapper
│   │   ├── prose-only-add.ts   # main view: prose-only-add count per agent
│   │   ├── reject-buckets.ts   # main view: reject lifecycle / infra / quality split
│   │   ├── reject.ts           # reject write: pending / snoozed proposal → rejected
│   │   ├── stats.ts            # /stats: tier distribution, apply / reject counts, cycle counts
│   │   ├── style-ref.ts        # main view: style_ref telemetry population, counts, summary
│   │   ├── suppression-causes.ts # suppression reason openers, event tokens, operator copy
│   │   ├── tier-breakdown.ts   # main view: 3-Tier baseline cohort split
│   │   └── tier-distribution.ts # DB approval tiers folded into the two public tiers
│   ├── cost/                   # cost screen backend
│   │   ├── by-model.ts         # per-model token + cost totals
│   │   ├── cache-hit.ts        # daily cache-hit rate (gap-filled days)
│   │   ├── session-distribution.ts # top sessions by cost + session counts
│   │   ├── parse-errors.ts     # daily turn-parse error ratio (gap-filled days)
│   │   ├── turn-stats.ts       # stop_reason distribution + num_turns aggregates
│   │   └── kpi.ts              # top KPI band figures
│   ├── telemetry/              # activation telemetry backend
│   │   ├── activation-insert.ts # the INSERT of one core.skill_activations row
│   │   ├── activation-list.ts  # list read: page of rows, summary counts, false-positive distribution
│   │   └── values.ts           # the two converters of these rows (not the shared db-values ones)
│   ├── middleware/             # Fastify middleware
│   └── types/                  # per-screen response types
└── public/                     # frontend (no bundler)
    ├── index.html              # same-origin script tags + dist/* load order
    ├── tailwind-config.js      # Tailwind theme (static build + the viewer's runtime)
    ├── assets/vendor/npm/      # browser libraries + fonts, copied from npm tarballs (vendor:assets)
    ├── dist/                   # esbuild output (build:jsx) — *.js ES modules
    ├── styles/                 # tokens.css + base.css + tailwind.css (build:css, committed) + fonts.css
    └── src/
        ├── app.jsx             # NAV registry + screen dispatcher
        ├── ui.jsx              # shared UI helpers
        ├── tweaks-panel.jsx    # density tweaks panel
        ├── data/               # pricing.js (TOKEN_RATES static catalog)
        └── screens/            # 9 screens (dashboard/cost/model-config/agents/outcomes/improvement/wiki/architecture/clauded-docs)
```

## Running

### Prerequisites

1. Node.js 24 or newer (`nvm use` picks up `.nvmrc`, which pins the CI default 24)
2. A running PostgreSQL **14+** instance with Unix-socket peer auth (current OS
   user = DB superuser) — the `glass_atrium` DB is created by the fresh-install step
   below

> The Glass Atrium installer (`glass-atrium`) bootstraps the database
> automatically on a fresh machine by delegating to `scripts/oss-db-setup.sh`
> (it skips the step when the `glass_atrium` DB already exists). The procedures below
> are the monitor-local equivalents for running them by hand — see
> `docs/INSTALL.md` at the repo root for the full walkthrough.

### Fresh install (OSS · unattended/non-interactive)

The canonical clean-environment path. Uses `prisma migrate deploy` (NOT
`migrate dev`): deploy is non-interactive and needs no shadow DB, whereas
`db:migrate` (= `prisma migrate dev`) requires a shadow DB plus interactive
prompts — unsuitable for fresh installs. The setup script still pre-creates
the shadow DB so `db:migrate` works later without a manual `CREATE DATABASE`.

**Scripted (recommended)** — idempotent + loud-fail, run from the monitor root:

```bash
bash scripts/oss-db-setup.sh    # createdb (main+shadow) → render .env → npm ci → generate → migrate deploy
```

**Manual steps (equivalent to the script)**:

```bash
createdb -h /tmp glass_atrium         # create the glass_atrium DB (Unix-socket peer auth) — first time only
createdb -h /tmp glass_atrium_shadow  # prisma migrate dev shadow DB — first time only
cp .env.example .env            # then render the placeholders by hand (user-qualified URLs + HOME path, see below)
npm ci                          # lockfile-pinned install
npm run db:generate             # Prisma client
npm run db:deploy               # apply migrations (prisma migrate deploy — non-interactive)
```

> **No seed required**: the empty schema is functional by itself (0 required
> seed rows). Do not look for a seed step — an unconfigured `prisma db seed`
> is normal.

### Dev server

```bash
npm run dev                     # tsx watch — http://127.0.0.1:16145
```

> Use `npm run db:migrate` (`prisma migrate dev`) only for local schema changes
> during development — that path requires `SHADOW_DATABASE_URL` (see
> `.env.example`). Fresh installs use the `db:deploy` path above.

### Production build

```bash
npm run build                   # tsc + build:assets (json copy) + build:client (esbuild jsx)
npm start                       # node dist/server/main.js
```

### Prisma tooling

```bash
npm run db:status               # migration status
npm run db:studio               # Prisma Studio (GUI)
npm run typecheck               # tsc --noEmit
npm run lint                    # eslint over public/src (eslint.config.mjs)
```

## Environment Variables (`.env`)

| Variable | Required | Description |
|------|------|------|
| `DATABASE_URL` | required | PostgreSQL Unix-socket URI, user-qualified peer-auth form: `postgresql://<os-user>@localhost/glass_atrium?host=/tmp`. The user segment must be present — with an empty user, Prisma's schema engine connects as a built-in default user (not the OS peer user) and `migrate deploy` fails with `P1010`. `oss-db-setup.sh` renders this form automatically |
| `SHADOW_DATABASE_URL` | required only for `db:migrate` | `prisma migrate dev` shadow DB · avoids false drift on the raw-SQL tsvector GENERATED columns + GIN/trgm indexes · a separate DB on the same PG instance (`postgresql://<os-user>@localhost/glass_atrium_shadow?host=/tmp`, created idempotently by `oss-db-setup.sh` — manual one-time: `CREATE DATABASE glass_atrium_shadow OWNER <os-user>`) |
| `ATRIUM_MONITOR_PORT` | optional | listen port (default `16145`) — rendered from `config.toml` `[ports].monitor` by `scripts/render-monitor-env.sh` |
| `CLAUDED_DOCS_HTML_ROOT` | optional | HTML-primary FS root override for new POST/PUT documents · absolute path or `~/`-prefixed · unset default = `~/.glass-atrium/monitor/data/documents/` (monitor-internal) |
| `CLAUDED_DOCS_MD_ROOT` | optional | MD companion / legacy `.md` scan root (**read-only** — new rows never write here) · unset = disabled (no legacy MD scan) · set only on environments that still have legacy `.md` artifacts |
| `CLAUDED_DOCS_ROOT` | optional (deprecated alias) | legacy alias resolved to `CLAUDED_DOCS_MD_ROOT` · logs one deprecation warning per process · new environments use `CLAUDED_DOCS_MD_ROOT` |

See `.env.example` for placeholder details.

> **HTML_ROOT vs MD_ROOT** — new documents (`POST`/`PUT /api/clauded-docs`) are
> written only under `CLAUDED_DOCS_HTML_ROOT` (default
> `~/.glass-atrium/monitor/data/documents/`). That path is monitor-internal and
> independent of any external note-app path. `CLAUDED_DOCS_MD_ROOT` exists only
> for read-only scanning of residual legacy `.md` artifacts and legacy-row
> `md_copy_path` validation; leave it unset unless you need legacy MD exposure.

## Managed-Document (clauded-docs) Emit Pipeline

HTML-primary document bodies must pass the multi-stage
`validateHtmlStructure` gate (`src/server/clauded-docs/html-validator.ts`)
before `POST /api/clauded-docs` ingestion. Stages run in order; the first
failure returns a single error code.

| Stage | code | Checks |
|------|------|----------|
| 1 structure | `html_structure_invalid` | doctype · charset · html root · body · head title · semantic landmark · heading — 7-field structure |
| 2 residue | `placeholder_residue` | unsubstituted `{{…}}` placeholders |
| 3 comparison tables | `d8_p2_violation` | column cap exceeded on `<th>`-bearing comparison tables |
| 4 style | `d8_style_violation` | inline-color-literal + light-default-body style lint |

- **Numeric thresholds single SoT**: `src/server/clauded-docs/d8-thresholds.json`
  (`comparisonTable.maxColumns` · `contrast.textMinRatio`/`uiMinRatio` ·
  `typography.maxLevels`) — loaded once at module init via `JSON.parse`; never
  hardcode thresholds in prose
- **Build copy**: `npm run build:assets` copies `d8-thresholds.json` to
  `dist/server/clauded-docs/` so the `import.meta.url`-based resolve works in
  both dev and prod
- After the gate passes, `storage.ts` stores the single HTML-primary file and
  INSERTs the `monitor.documents` row (`md_copy_path` = NULL)

## Data Integrity Policy (PG-only Single Sink)

- Every outcome record / cost event / agent event / learning-log entry / wiki
  dirty flag converges on the single PostgreSQL `core.*` sink
- Legacy file sinks (e.g., the transcript-based cost-tracker.sh approach) are retired
- Ingestion pipelines INSERT into PG directly from outside this package
  (`~/.glass-atrium/hooks`, `~/.glass-atrium/scripts`)

## Security

- **Never commit `.env`** — `.gitignore` registers `.env`, `.env.*` (with `.env.example` allowed)
- **PG auth** = local Unix-socket peer auth, no TCP (`listen_addresses=''`)
- **Export browser** → runs with its sandbox on and is never started without it; Ubuntu 23.10 and later need one system setting first (the repository's `README.md` → "HTML export on Linux")
- **LLM-generated SQL/shell** → human review required (OWASP LLM05 Improper Output Handling)
- **API keys / tokens** → injected via `.env` env vars only; never exposed in code/logs/git (OWASP LLM02, LLM07)

## Contributing / Commit Conventions

- Conventional Commits — `type(scope): summary`
- Korean commit messages are accepted (project history is Korean-first)
- Never commit `.env` or secret material — the secret scanner must pass before push
- No direct pushes to main — every change merges through an MR/PR

## License

[MIT](../LICENSE) — see the repository root.
