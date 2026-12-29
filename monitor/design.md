# Atrium Monitor — Design System SoT

- **Scope**: the rule SoT for the visual language of Atrium Monitor (`monitor/public`) — the rules the shipped tokens, component classes and `window.UI` atoms follow.
- **Source of values**: `public/styles/tokens.css` (tokens) · `public/styles/base.css` (classes) · `public/src/ui.jsx` (atoms). The value blocks in this document mirror them → when they drift, fix both in the same change.
- **Fixed numbering**: code comments and tests cite `design.md §N` → never change a section or subsection number.
- **Admin-console system**: §12 (movement "Quiet Instrument") supersedes the clauses §12.11 lists; a class still on a retired look is marked deprecated in `base.css` and leaves with its last caller.
- **Stack**:
  - React 18 + JSX → esbuild precompile (`npm run build:jsx` → `public/dist/` · screens in `public/dist/screens/`). Each file is an ES module and takes shared names by `import`; `window` carries only the names listed in `eslint.config.mjs` → `WINDOW_GLOBALS`.
  - Tailwind 3.4 static build (`npm run build:css` → the committed `public/styles/tailwind.css`) · the theme is the `window.TAILWIND_CONFIG` object in `public/tailwind-config.js` · the `rgb(var(--ink) / <alpha>)` convention.
  - Icons: Lucide 0.469, only through the `Icon` atom (default size 16 · stroke 1.6). No hand-copied SVG paths.
  - One theme, dark — the values are one set in `tokens.css` `:root` (§3).
  - System map: mermaid 11 + svg-pan-zoom.
- Terms keep their original English token/CSS form; the prose is English.

**Movement — "Daylight Atrium"**

- The glass roof makes the central void the brightest surface, and the galleries recede without covering the void → the visual principle for a data-dense dashboard.
- "Glass" = not a blur applied to every surface but **an ethos of light, openness and structural clarity**. Transparency goes only on transient surfaces, together with a legibility, performance and contrast rationale.

**Referent — "Quiet Ledger"**

- Payload 3 admin list view · Strapi 5 content manager: 14–16px body, a one-line panel header, thin borders, no resting shadow.
- The closest 5-Direction = `tech-utility` (dense table · hairline border · tabular numerics). The palette, Pretendard/JetBrains Mono and the radius roles are the monitor's own values.
- One signature move: a type scale one step larger + short copy. The rest is alignment.

---

## 1. Design Philosophy

- Atrium Monitor = an **operations instrument panel** that reads a self-improving multi-agent harness in real time. "What is at risk right now" is read within one second → the top value = **reading speed**; aesthetics are subordinate.

1) **A clear central area** — the body data surface (card grid · charts · tables) is the brightest and sharpest plane in the viewport. The sidebar and page-header chrome recede to `--dim`/`--faint` (`aside` = `bg-elev` · `border-r`).
2) **Depth that does not cover** — depth = **luminance difference + border**, not blur. Sidebar and cards = raised · drawer/dialog/popover = overlay (§6.1).
   - Every product surface is opaque, the drawer and dialog scrim included (§12.9); blur stays only in the dev-only tweaks panel (§3.5).
3) **Flat surfaces** — a card is one hairline on the page ground: no shadow, no inset highlight; the fill step alone raises it (§6.2 · §7.1 · §12.9).
4) **Room to breathe** — one spacing set: the `--gap-*` role tokens (§12.1). When the type grows, the padding gets **narrower**.
   - Primary focal elements per zone ≤ 5. Density comes from sparklines and progressive disclosure, not from whitespace:
     - `Disclosure` fold: `kind="status"` starts open · `kind="detail"` starts collapsed · it opens by itself on warn/crit and is not forced shut on recovery (`getDisclosureOpen`).
     - `CardInfo` ⓘ → `DetailSurface` drawer (an explanation over its cap, §5.3) · `Popover` (non-modal, under the card-head, §6.5) · row click → the record-detail `DetailSurface`.
5) **Structural transparency** — placement, type hierarchy and colour coding make the hierarchy readable at first glance (top-left = most important · weight grades · severity symbol + colour). This comes before any glass effect.
6) **Match the size of the content, not the empty space** — peer cards in one row match heights (`SplitRow layout="equal"`).
   - **Stretch is valid only when the shorter card's natural body is ≥ 75% of the taller card's** (`improvement.instrumentation-rows.e2e` → `STRETCH_FLOOR`).
   - Below that, in order: (a) row budget — cap both lists at the same visible row count + a `Show all N` foot → (b) condensed — drop the short card to S and put it in one `SplitColumn` with another short card → (c) re-pair — move it beside a card of similar height.
   - Never fill with filler (invented content). Mechanism: §7.11.

---

## 2. Design Principles

Each principle comes with a verifiable criterion. Research sources are at the end of the document.

1. **Data-density first** — remove decoration that lowers the clarity of the data surface (Smashing: primary focal elements per zone ≤ ~5).
2. **Legibility is non-negotiable** — WCAG AA against the actual rendered background (body 4.5:1 · large-text 3:1, measured table §4.1) · rendered text ≥ 13px (§5.2) · text on a transparent surface takes a scrim (§6.4 · §9).
3. **Restraint** — every product surface is opaque, the overlay scrim included (§12.9); the dev-only tweaks panel is the one glass carve-out (§3.5).
4. **Elevation through border and luminance, not blur** — channels: §6.1 · §6.2.
5. **Exactly four elevation levels** — `sunken → base → raised → overlay`. raised-2 is the hover/focus state of raised, not a level.
6. **Semantic tokens mediate where a state or a role is named** — where a Tier 2 alias gives a primitive a state or role name (e.g. `--surface-raised-2` · `--control-edge`), use the alias. Otherwise a primitive (`--elev` · `--overlay-surface` · `--line`) may be referenced directly. A new **colour** is added only as a primitive (§3.2a).
7. **Motion clarifies change, never decorates** — no ambient loop, no blinking status mark (§12.9). Loading marks (skeleton pulse · spinner) are a separate category that runs only while loading; the `prefers-reduced-motion` gate is required (§8).
8. **Colour-blind safe (dual-encoding)** — severity = symbol + colour + word, never colour alone (`TONE_GLYPH` ✓/⚠/✕/ℹ). Tone goes on the leading glyph only — not on the shell, a stripe, the card fill or a tone border (§4.2).
   - "DESIGN.md §8" in the `ui.jsx` → `Badge` comment points to this principle 8.
9. **No product backdrop-filter** — overlay scrims are solid (§12.9); the dev-only tweaks panel keeps the §9.2 budget.

---

## 3. Token System (Token Architecture — 3-Tier)

### 3.0 Structure

- **Tier 1 — primitive**: `tokens.css` `:root`. Colours are raw `R G B` triplets (kind A); lengths, scalars, shadows and z are complete literals (kind B).
- **Tier 2 — semantic / material**: surface elevation aliases · composite shadow tokens.
- **Tier 3 — component**: `base.css` class + `window.UI` atom (§3.3).
- **One theme, dark**: one set of values; `:root` declares `color-scheme: dark` first, so native widgets (option lists, scrollbars, bare form controls) draw dark whatever the OS setting; the page reads no OS colour setting.

### 3.1 Tier 1 — PRIMITIVE (kind A colours · all)

- Convention: every colour value is a space-separated `R G B` triplet (no commas). Alpha is not stored; it is composed at the point of use as `rgb(var(--ink) / α)`.

```css
:root {
  color-scheme: dark;
  /* neutral (warm-stone) */
  --surface: 12 10 9;  --elev: 28 25 23;  --sunken: 24 20 17;  --line: 41 37 36;
  --ink: 250 250 249;  --dim: 214 211 209;  --faint: 160 154 150;
  /* interaction */
  --accent: 96 165 250;       /* the only source — no script writes it (§4.4) */
  --focus-ring: 96 165 250;   /* fixed colour, separate from accent */
  --selected-fill: 214 211 209;  --selected-ink: 12 10 9;
  --pip-empty: 120 113 108;
  /* severity */
  --crit: 248 113 113;  --warn: 251 191 36;  --ok: 52 211 153;  --info: 34 211 238;
  /* categorical — chart fill only */
  --cat-1: 167 139 250;  --cat-2: 45 212 191;  --cat-3: 96 165 250;  --cat-4: 244 114 182;
  /* chart data — a series mark that carries a quantity (§4.3); the --faint value as its own token */
  --data: 160 154 150;
  /* elevation primitives */
  --elev-2: 36 32 30;  --overlay-surface: 28 25 23;
  /* document viewer grounds (§6) */
  --doc-canvas: 9 9 11;  --doc-side: 13 13 16;  --doc-code: 24 24 27;  --doc-line: 39 39 42;  --doc-ink: 228 228 231;
}
```

### 3.2 Tier 2 — SEMANTIC / MATERIAL

```css
:root {
  /* surface elevation aliases */
  --surface-raised-2: var(--elev-2);          /* luminance step (36 > 28) */
  --surface-overlay:  var(--overlay-surface);
  --control-edge:     var(--pip-empty);       /* resting toggle and field edge — ≥3:1 on every opaque surface, under the --faint hover edge (§4.1) */
  --tint-select: rgb(var(--ink) / 0.08);      /* here, or mine — a selected or scoped row, a picked option (§12.4) */
  --tint-fill:   rgb(var(--ink) / 0.10);      /* a filled shell — the tag badge, the owner's order bubble (§7.3) */
  --tint-warn:   rgb(var(--warn) / 0.16);     /* did not arrive — the amber badge, always with ⚠ and a word (§4.2) */
  --tint-row-1: rgb(var(--ink) / 0.02);       /* row-state ladder: opened row (§7.5) */
  --tint-row-2: rgb(var(--ink) / 0.055);      /* checked row */
  --tint-row-3: rgb(var(--ink) / 0.066);      /* opened and checked — the ceiling (§4.1) */
  --heat-1: rgb(var(--ink) / 0.36);  --heat-2: rgb(var(--ink) / 0.50);  --heat-3: rgb(var(--ink) / 0.65);  --heat-4: rgb(var(--ink) / 0.80);   /* hour-grid ramp */
  /* shadow (kind B box-shadow list) */
  --shadow-raised-2: 0 3px 10px rgba(0,0,0,0.4), 0 1px 3px rgba(0,0,0,0.25);
  --shadow-overlay:  0 10px 40px rgba(0,0,0,0.5), 0 2px 8px rgba(0,0,0,0.3);
}
```

- **Luminance order**: `base(--surface 12) < sunken(24) < raised(--elev 28) < raised-2(--elev-2 36)` → the R value rises monotonically as z rises, so the luminance step alone establishes elevation.
- **Tints**: an existing colour at a fixed alpha; text on a tint is always ink.
  - `--tint-select` · `--tint-fill` · `--tint-warn` — the three shell and selection tints.
  - `--tint-row-1` … `--tint-row-3` — the row-state ladder; contrast §4.1.
  - `--heat-1` … `--heat-4` — the hour-grid ramp, ink at four steps.
- `--data` is the one colour primitive added after the base set: the `--faint` value held as its own token, so the chart data colour can move without moving metadata text.
- The `rgba()` density inside a shadow is deliberately not alpha-composed — a box-shadow is not subject to `<alpha-value>` interpolation, so it is baked into the value.

### 3.2a Two token kinds (Dual Token Convention)

| Kind | Format | Scope | Consumption |
|------|------|------|------|
| **A — RGB-triplet** | `R G B` (no alpha) | every colour and surface in §3.1 (28). Of those, 12 are mapped in Tailwind `theme.extend.colors` (surface · elev · sunken · line · ink · dim · faint · accent · crit · warn · ok · info) | `rgb(var(--ink) / α)` · Tailwind `bg-elev` etc. |
| **B — complete literal** | length · scalar · box-shadow · z-index | the block below + the shadows in §3.2 | `var(--fs-meta)` as is (no alpha composition) |

```css
:root {
  /* type steps — the only scale source, whole px, 13px floor (§5.2) */
  --fs-display: 24px;  --fs-stat: 20px;  --fs-title: 16px;
  --fs-body: 15px;  --fs-control: 14px;  --fs-meta: 13px;
  --fs-micro: var(--fs-meta);   /* retired step — kept only as an alias so nothing drops below the floor */
  /* radius by role — inline < control < tile < card/overlay */
  --radius-inline: 4px;  --radius-control: 6px;  --radius-tile: 8px;  --radius-card: 12px;
  /* hit height · card anatomy */
  --ctl-min-h: 32px;
  --card-head-h: 48px;  --card-pad: var(--space-4);  --row-h: 40px;  --row-h-2: 56px;  --row-h-compact: 32px;
  /* spacing ladder — every padding · margin · gap is a step, a token or a token-derived calc() */
  --space-0_5: 2px;  --space-1: 4px;  --space-1_5: 6px;  --space-2: 8px;  --space-3: 12px;  --space-4: 16px;  --space-6: 24px;  --space-8: 32px;
  /* spacing roles — screens consume these, never a ladder step (§12.1); --gap-page drops to --space-4 at ≤ 640px */
  --gap-page: var(--space-6);  --gap-header: var(--space-4);  --gap-section: var(--space-4);  --gap-block: var(--space-4);
  --gap-group-above: var(--space-8);  --gap-group-below: var(--space-3);  --gap-label: var(--space-2);  --gap-label-inline: var(--space-1);
  --gap-stack: var(--space-1);  --gap-list: var(--space-2);  --gap-control: var(--space-2);  --gap-control-group: var(--space-4);
  --gap-chart-cell: var(--space-0_5);
  /* line boxes — a bordered control lands on --ctl-min-h, a table row on --row-h */
  --lh-ctl: calc(var(--ctl-min-h) - 2 * var(--space-1_5) - 2px);  --lh-row: 20px;
  /* focus */
  --focus-ring-width: 2px;  --focus-ring-offset: 2px;
  /* z stack */
  --z-overlay: 100;  --z-confirm: 150;  --z-toast: 200;
  /* form-control box (base.css) */
  --ctl-pad-y: var(--space-1_5);  --ctl-pad-x: var(--space-2);  --ctl-font: var(--fs-control);  --ctl-line: var(--lh-ctl);
  --ctl-radius: var(--radius-control);  --ctl-h: var(--ctl-min-h);
}
```

- A new **colour/surface** token is added only as kind A. Kind B is limited to length · scalar · shadow · z.
- line-height: control and table rows take `--lh-ctl` · `--lh-row`; text classes keep literals (§5.2).
- **Tailwind role keys** (`public/tailwind-config.js` → `window.TAILWIND_CONFIG`): padding `page` and `card-pad`; gap, margin and space take every other `--gap-*` role by name — no `page`, no `card`. Tests read the config as a syntax tree through `test/lib/role-keys.ts`.

### 3.3 Tier 3 — COMPONENT (`window.UI` atom + `base.css` class)

- A screen composes `window.UI` atoms. A role that has an atom is never rebuilt in screen-local JSX/CSS.
- Atom inventory (`ui.jsx`):

| Role | atom | styling class |
|------|------|---------------|
| Card | `Card` · `CardHead` · `CardInfo` | `.card*` · `.sub-card` |
| Layout | `SplitRow` · `SplitColumn` | `.split-row*` · `.split-col*` |
| overlay | `DetailSurface` · `ConfirmDialog` (= its confirm variant) · `Popover` | `.detail-*` · `.popover-*` |
| Disclosure | `Disclosure` · `DisclosureButton` | `.disclosure` (also on a `summary`) · `.card.is-collapsed` |
| Badge · status | `Badge` · `StatusDot` | `.pill*` |
| Agent name | `AgentName` | caller `className` (text only) |
| Numbers | `StatRow` · `StatNotes` · `ToneGlyph` · `HeadStatus` · `Sparkline` · `MiniBars` · `TrendChart` · `Bar` · `BulletBar` | `.stat-row` · `.stat*` · `.tone-glyph` · `.one-line-box` |
| Table | `Table` · `TableHead` | `.tbl` |
| Page | `PageHeader` · `SectionLabel` · `EmptyState` | `.section-label` · `.placeholder` + `-icon` · `-title` · `-action` (the atom's own, §7.10) |
| Freshness | `FreshnessStamp` · `RefreshButton` | `.fs-meta` sans tnum `--faint` (§12.2) · `.btn.ghost.sm` |
| Loading | `LoadingPlaceholder` · `SkeletonRows` | `role="status"` `.fs-meta` `--dim` · inline bar |
| Error · region | `RegionFailure`(→ `RegionUnavailable` / `RegionCovered`) · `PageErrorBanner`(→ `AlertCard`) · `AlertCard` · `AlarmRow` · `RetryButton` | `.stack` · `.fs-meta` · `.alert-card*` · `.alarm-row*` · `.btn.sm` |
| Other | `Icon` · `DetailField` | `.seg` |
| control row · inline target | — (class only) | `.control-row` · `.inline-target` (§7.15 · §7.16) |
| Body text | `ProseText` · parser `getProseBlocks` | `.prose-text` · `.prose-text--compact` · `.prose-pre` · `.prose-fold` · `.prose-table-frame` · `.prose-table` · `a.prose-link` (§7.13) |

- **Taxonomy** (§12.3): every interactive or informational thing takes one row's look there. The atoms it names that `ui.jsx` lacks — `Segmented`, `Tab`, filter trigger, bar search, `Select`, quiet button, `Link`, `Stack`, `Cluster`, the machine-string atom — join this table in the change that ships each.

- **`AgentName`**: the short name with the `glass-atrium-` prefix removed + the full name as sr-only text and `title`. An agent is identified by this text only (no avatar — §4.3).
- **`MiniBars`**: SVG bars at the same 60×22 as `Sparkline` · with a `label` it is `role="img"`, without one aria-hidden.
- **Freshness**:
  - `FreshnessStamp` = "as of HH:MM" · `--fs-meta` sans tnum `--faint` (§12.2) · nowrap. Only the leading glyph is coloured — Fresh ✓ `--ok` · Stale / Partial ⚠ `--warn` · Not read ✕ `--crit`. The word is sr-only, the full time is the `title`. No stamp while the first read is in flight (the Refresh label `Loading…` is the only busy cue) · during a refresh the previous stamp and its settled glyph stay + `aria-busy`. `Last known` shows only while a failed region still holds data (otherwise `read just now · 1 of 7 failed`).
  - `RefreshButton` = an icon button `.btn.ghost.icon` (§7.4), its 32 square on the content column's right edge · refresh icon `motion-safe:animate-spin` · while a read is in flight the word "Refreshing…" (a prior read exists) / "Loading…" (the first read) is drawn under the square (`.refresh-busy`: `--fs-meta` `--dim`, one line of the header → content gap, end-aligned on the square, out of flow → no state moves the header's line) and is the tooltip; the name stays the act.
- **Loading**:
  - `LoadingPlaceholder` = `role="status"` · `--fs-meta` `--dim` · refresh icon `motion-safe:animate-spin` + "Loading <label>…" · `minHeight` reserves the settled height → layout shift 0.
  - `SkeletonRows` = aria-hidden rows inside the real `tbody`, under the real header, at the real row height. A static bar in each cell (height 10 · width 70% · `--radius-inline` · `--faint` 0.3), no pulse.
- **Error · region states**:
  - A failed region is drawn only through `RegionFailure` — `RegionCovered` when a banner or a sibling region already states the same source, otherwise `RegionUnavailable`. Both sit in the region card's body with no tile and keep the grid slot through `minHeight`.
    - `RegionUnavailable`: the `AlarmRow` geometry (`.alarm-row.region-unavailable`) — the crit glyph on the card column · the cause sentence `--fs-body` + the next step `--fs-meta` `--dim` + a collapsed Details (the raw response) on the content column after the glyph · `RetryButton` at the row end (the right card column) · one hairline when content follows. The inline padding rule is the same as `.placeholder` (§7.10).
    - `RegionCovered`: a one-line pointer `--fs-meta` `--dim` — `Not loaded — see the notice above.` (page banner) · `Not loaded — see the <source> notice.` (sibling region). No region name, sentence or Retry (the card title already says the name). `getNoticePointer` owns the pointer wording.
  - Two or more regions share one failure → `PageErrorBanner` = `AlertCard tone="crit"` + one `RetryButton` (§7.9). On recovery, focus moves to the first covered region card.
  - `RetryButton` · `RefreshButton`: never the native `disabled`, even while busy — `aria-disabled` + `aria-busy` + a click guard keep keyboard focus. Label "Retrying…".

### 3.4 Consumption paths · shadow rule

- **Tailwind utilities**: the 12 mapped colours only (`bg-elev` · `text-dim` · `border-line` …). Every other token goes through `var()` inside a class or an inline style.
- **Static build + run-time for document bodies only**: screen utilities enter the static CSS through a scan of `public/src` — after adding a class, run `npm run build:css` (`test/tailwind.static-css.unit.test.ts` goes red when it is stale). A class assembled only from a variable (`text-${tone}`) is invisible to the scan, so it goes in the `tailwind.config.cjs` safelist. The classes of a stored HTML document body exist in no source, so the viewer loads the vendored run-time for that document only (`tailwind-runtime-loader.js`).
- **Shadows are `--shadow-*` only**:
  - A floating surface (Recharts tooltip `tooltipStyle` · `.doc-stage-menu` · `.doc-toast`) = `--overlay-surface` + 1px `--line` + `--shadow-overlay`.
  - Hardcoded-shadow finder (both the comma and the space syntax, excluding token-routed `rgb(var(--…))` rings): `grep -rnE "(boxShadow|box-shadow)[^;]*rgba?\([0-9]" public/src public/styles` → the only allowed hits are `tweaks-panel.jsx` ×5 (§3.5).

### 3.5 tweaks-panel glass — dev-only carve-out

- `.twk-panel` in `tweaks-panel.jsx` → `__TWEAKS_STYLE` = the floating development panel, the only persistent chrome with glass.
  - `backdrop-filter: blur(24px) saturate(160%)` — over the 12px cap; `saturate` is outside the budget's vocabulary.
  - Hardcoded colours (`rgba(250,249,247,.78)` · `#29261b` · `rgba(255,255,255,.6)`) — not driven by `--glass-*` tokens.
  - `@media (prefers-reduced-transparency: reduce)` → blur removed + opaque `rgba(250,249,247,1)`.
  - Text `--fs-control` / `--fs-meta` (meets the 13px floor) · z-index 2147483646 (outside the §6.5 stack).
- **Classification**: not a user-facing screen, so it is excluded from the 12px cap and the ≤ 2 budget. The reduced-transparency fallback duty also applies to dev tools (met).

---

## 4. Color — Semantic · Severity vs Categorical

- Base = **warm-stone** neutral (≈ Tailwind stone). Never invent a new hue. Triplet values: §3.1.

### 4.1 Semantic tokens (name · role)

| Token | Role |
|-------|------|
| `--surface` | page ground (the darkest) |
| `--elev` | card · panel · sidebar surface (raised) |
| `--elev-2` | raised-2 fill |
| `--overlay-surface` | opaque surface of the drawer · dialog · popover |
| `--sunken` | sunken well · `th` · badge shell |
| `--line` | 1px border line · ring |
| `--ink` | body text (not pure white) |
| `--dim` | captions that are read · secondary text · card meta |
| `--faint` | true metadata only, such as a timestamp · ID · chart tick (`base.css` → `.card-sub` comment) |
| `--accent` | interaction (§4.4) — ≥ 4.5:1 on every opaque surface |
| `--focus-ring` | focus outline — fixed colour, separate from accent |
| `--selected-fill` / `--selected-ink` | checkbox checked / mixed fill only (`.ctl-checkbox`); toggles mark selection by thumb or edge (§7.6) |
| `--pip-empty` | empty stage pip — ≥ 3:1 on the opaque surfaces (surface · elev · sunken · elev-2) |
| `--data` | chart data colour — every series mark that carries a quantity, not a severity (§4.3); ≥ 3:1 on elev · surface · sunken |
| `--heat-1` … `--heat-4` | hour-grid density ramp — ink at four steps; step 1 ≥ 3:1 on `--elev`, each step ≥ 1.4:1 over the one below |
| `--tint-row-1` / `-2` / `-3` | ledger row states on `--elev` — opened · checked · both; every row mark on them keeps its floor (table below) |
| `--control-edge` | alias of `--pip-empty` — the resting edge of the secondary `.btn`, of the selected `.seg` thumb and of the form-field family (`.field`, `.field-select`, the `.field-affix` wrapper; never a bar search, §12.3), ≥ 3:1 on every opaque surface (WCAG 1.4.11) and one step under the `--faint` hover edge |

- **Computed contrast ratios** (WCAG 2.2 relative luminance):

| fg | elev / surface / sunken / elev-2 |
|----|----------------------------------|
| `--ink` | 16.74 / 18.92 / 17.53 / 15.46 |
| `--dim` | 11.74 / 13.26 / 12.29 / 10.84 |
| `--faint` | 6.29 / 7.11 / 6.59 / 5.81 |
| `--focus-ring` (≥3:1 UI) | 6.88 / 7.77 / 7.20 / 6.35 |
| `--pip-empty` (≥3:1 UI) | 3.65 / 4.12 / 3.82 / 3.37 |
| `--control-edge` → `--pip-empty` (≥3:1 UI, resting toggle and field edge) | 3.65 / 4.12 / 3.82 / 3.37 |
| `--data` (≥3:1 UI) | 6.29 / 7.11 / 6.59 / 5.81 |
| `--selected-ink` on `--selected-fill` | 13.26 |
| `--crit` (text ≥4.5 — the only tone that carries a word) | 6.32 / 7.14 / 6.62 / 5.84 |
| `--warn` (glyph ≥3:1) | 10.48 / 11.83 / 10.97 / 9.67 |
| `--ok` (glyph ≥3:1) | 9.10 / 10.28 / 9.52 / 8.40 |
| `--info` (glyph ≥3:1) | 9.68 / 10.93 / 10.13 / 8.94 |

- Every text pair ≥ 4.5 (AA), every UI pair ≥ 3.0 — measured on the opaque token surfaces.
- **Heat ramp** (composited on `--elev`, ≥ 3:1 UI at step 1, ≥ 1.4:1 per step):

| Pair | Ratio |
|---|---|
| `--heat-1` on `--elev` | 3.25 |
| step 2 / 3 / 4 over the step below | 1.55 / 1.52 / 1.44 |
| `--heat-4` on `--elev` | 11.01 |

- **Row-state ladder** (composited on `--elev`; text ≥ 4.5, glyph and pip ≥ 3.0):

| Fill | ink | dim | faint | crit glyph | warn glyph | empty pip |
|---|---|---|---|---|---|---|
| `--tint-row-1` | 15.96 | 11.19 | 6.00 | 6.03 | 9.99 | 3.47 |
| `--tint-row-2` | 14.52 | 10.18 | 5.46 | 5.48 | 9.08 | 3.16 |
| `--tint-row-3` | 14.05 | 9.85 | 5.28 | 5.31 | 8.79 | 3.06 |

  - Ceiling: `--tint-row-3` stays at or under 0.066 — the empty pip reaches 3.0 at 0.072. `--tint-select` (0.08) is no row state: the empty pip on it is 2.93.
- Regression test: `test/tokens.contrast.unit.test.ts` — parses the one `:root` block and pins `--crit` ≥ 4.5 and every tone ≥ 3.0 (elev · surface · sunken · elev-2). For `--control-edge` it resolves the alias to its target and pins ≥ 3.0 on elev · surface · sunken · elev-2, and that the `--faint` hover edge is one step above it. The rendered values are pinned by `test/ui.control-state.e2e.test.ts` — a toggle on the card, the field family on elev · surface · sunken, ≥ 3.0. `test/tokens.contrast.unit.test.ts` also pins `--data` on elev · surface · sunken, the heat ramp's step-1 and per-step floors, and every row-state ladder pair above.

### 4.2 Severity (crit / warn / info / ok) — never colour alone

| Token | Meaning | `TONE_GLYPH` |
|-------|------|--------------|
| `--crit` | failure · danger | ✕ |
| `--warn` | warning · caution | ⚠ |
| `--ok` | normal · success | ✓ |
| `--info` | information · blocked (neutral) | ℹ |
| neutral | no tone | ℹ |

- **Encoding = glyph + colour + word, on a neutral shell.**
  - Tone is `text-<tone>` on the leading glyph only (or on an `Icon`, `TONE_ICON` check/warn/x/info). The label is `--dim`/`--ink`.
  - Never paint it on a shell (badge background · card fill · row background), a left stripe or a tone border — the allowed exceptions below are the only exceptions.
  - `StatusDot`: glyph + sr-only word (`STATUS_DOT_WORD` OK/Warning/Critical/Info) · an unknown status is `–` + "Unknown" (`--faint`).
- **Allowed exceptions** — only where a tone border/stroke is paired with a glyph or a word:
  - **Form error** (`.field.is-error` · `.field-affix.is-error`, §7.13): a full-opacity `--crit` border (kept during hover and focus) + the message `fs-meta text-crit` `role="alert"` = the word.
    - The message's crit is ≥ 4.5 on every opaque surface: lowest 5.84 (`--elev-2`; `--sunken` 6.62 — a hovered `.tbl` row included · `--elev` 6.32 · `--surface` 7.14).
  - **System map state ring** (`architecture.jsx` → `LIVE_RING_CLASS` / `ZONE_RING_CLASS`, §7.14): warn and crit nodes and zones.
    - The ring = a separate `rect.arch-ring-state` outside the node shape, a 2.5px full-opacity tone stroke. The node's own border is the category border (the map border key) → no tone on the shell.
    - Its pair: a corner badge (`rect.arch-ring-glyph-pill` `--surface` fill · 1.5px tone stroke + `text.arch-ring-glyph` mark `!` warn · `!!` crit, label size, 700) + the health word in the node's accessible name (`HEALTH_WORD_AR`).
    - ok has no ring · unverified = a `--faint` dashed ring · focus = `rect.arch-ring-focus` `--focus-ring` outside it.
    - Contrast (on `--surface` · `--elev`): warn ≥ 10.48 · crit ≥ 6.32 (UI 3:1).
  - **System map legend swatch** (`base.css` → `.arch-legend-swatch-warn` / `-crit` / `-count`, the map-legend mark) = the key to the ring: 2px tone border + mark (`!` · `!!` · `!!×N`) + a `--dim` label ("Needs attention" · "Critical" · "N parts in this box need attention"). On the page `--surface` → warn 11.83 · crit 7.14.
  - **Amber badge** (`.pill--warn`, §7.3): `--tint-warn` shell + `⚠` + word, both in ink — the tint alone is 1.43 on `--elev`, so the glyph shape and the word carry it; ink on it ≥ 9.33.
- **Out of scope — destructive action** (an action role, not a severity; the word = the button label): `.btn.danger` · the red-outline buttons (`DELETE_OUTLINE_STYLE` · `DESTRUCTIVE_OUTLINE_STYLE`) — §7.4.
- **Badge 3 role** (`ui.jsx` → `Badge`):
  - `status` — a lifecycle/health state that needs a response. The leading glyph carries the tone, the label is `--dim`. With `glyph` false there is no tone (the label is neutral too).
  - `metadata` — a descriptive attribute (agent-only · md · model id): neutral · no glyph · lowercase.
  - `count` — a pure quantity: neutral · no glyph · sans tabular (§12.2, look → §12.3 Count); a count in prose or a row retires to a plain sans tnum number (§12.3).
  - Variants: `absent` (no border · no background · `--faint`) · `interactive` (`<button>`).
- **alert-card glyph** (`base.css` → `.alert-card-glyph`): bare tone glyph on the card surface — no well, fill or radius (§12.3 Icons). Contrast (raised `--elev` / inset `--sunken`): warn 10.48 / 10.97 · ok 9.10 / 9.52 · info 9.68 / 10.13 · crit 6.32 / 6.62.
- **A severity element never sits on glass/blur** — desaturation weakens the emergency signal (§6.3).
- **finder** (run on the merged tree): read every hit and put it in a class below. A hit outside the classes = a new violation.
  - finder 1 (alpha tint · inset stripe): `grep -rnE "var\((--(crit|warn|ok|info)|(--)?[$]\{[^}]+\})\) */ *0?\.[0-9]+|(bg|border)-(crit|warn|ok|info)/|inset [0-9]+px 0 0 rgb\(var\(--(crit|warn|ok|info)\)\)" public/src public/styles`.
    - It catches an interpolated tone in both forms: `var(--${…})` · `var(${…})` where the variable holds the `--`.
    - Allowed hit: over-threshold chart mark (`cost.jsx` session outlier `Cell` + its legend swatch · log-integrity `critBar` · `agents.jsx` → `LegendSwatch`, the fail-share legend) · the amber badge tint (`tokens.css` → `--tint-warn`, Amber badge above).
    - Allowed hit: categorical fill (`cost.jsx` token-type chart fill · category share bar — `--cat-*` only, §4.3).
    - Allowed hit: the bar atoms themselves (`ui.jsx` → `Bar` fill · `BulletBar` fill and zone bands) — the tone arrives from the caller through `BAR_TONE_VAR`, so each caller's tone is read at its call site under §4.3 (a severity tone only over a stated threshold).
  - finder 1b (full-opacity tone border · stroke · box-shadow): `grep -rnE "(border(-[a-z]+)?|stroke|outline|box-shadow) *: *[^;\"]*rgb\(var\(--(crit|warn|ok|info)\)\)|(border[A-Za-z]*|stroke|boxShadow) *: *[\"'][^\"']*rgb\(var\(--(crit|warn|ok|info)\)\)|stroke=\"rgb\(var\(--(crit|warn|ok|info)\)\)\"" public/src public/styles`.
    - Allowed hit: the allowed exceptions above (form error · System map ring · legend) · destructive action (`.btn.danger` · `DELETE_OUTLINE_STYLE` · `DESTRUCTIVE_OUTLINE_STYLE`). No chart stroke.
  - finder 2 (a label or a number painted with a tone): `grep -rnE "text-(crit|warn|ok|info)\b" public/src` + interpolated classes `grep -rnE 'text-\$\{' public/src`.
    - Compliant hit: the class sits on a glyph, an `Icon` or `SymI`, or it is a tone table or a helper return value that holds the class (`clauded-docs.jsx` → `TONE_TEXT_CLASS_CD`) · an alignment class (`` `text-${align}` ``) · a chart bar's `currentColor`.
    - The only allowed hits that wrap a word are form error messages (`model-config.jsx` field message · save-banner summary · `agents.jsx` name-mismatch message).
  - finder 3 (full-opacity tone **fill** — `background` · SVG `fill` · `bg-<tone>`): `grep -rnE "(background(-color)?|fill) *: *[^;\"]*rgb\(var\(--(crit|warn|ok|info|alert-tone)\)\)|(background|backgroundColor|fill) *[:=] *[\"'{][^\"'}]*rgb\(var\(--(crit|warn|ok|info)\)\)|bg-(crit|warn|ok|info)\b[^/]" public/src public/styles`.
    - Allowed hits — the complete list of full-opacity tone fills:
      - `wiki.jsx` status mix bar: a share of run states, each segment keyed by its state's glyph + word — not a quantity series.
      - destructive action `.btn.danger` (§7.4) · the System map ring badge glyph (`text.arch-ring-glyph` fill = the glyph's tone).

### 4.3 Categorical — charts · identification only

- `--cat-1..4` (values §3.1) = for category visualization only (chart fill · swatch), not for severity.
- `--data` (value §3.1) = the chart data colour: one neutral token for every series mark that carries a quantity, not a severity or a category. ≥ 3:1 on elev · surface · sunken (§4.1). A severity colour is never a series colour.
  - closed day = filled bar · today's partial day = 1px dashed `--data` outline (or dashed line segment), no fill · zero day = no mark over one 1px `--line` baseline.
  - second series over bars = straight `--ink` 1.5px polyline (no smoothing, no dots) over a 3.5px `--elev` under-stroke → its neighbour is the card ground (16.74), never a `--data` bar (2.66).
  - reference line (threshold · normal) = 1px dashed `--faint` · hovered mark + readout = `--ink` · `--accent` paints no chart mark.
  - severity colour only on a mark itself over a stated threshold, keyed by glyph + word in the legend (`cost.jsx` session outlier band · log-integrity day over threshold · `agents.jsx` success-rate matrix sparkline of a pair over the fail-share step).
  - a share-of-states stack keeps each state's tone, every segment keyed by its glyph + word — a split of one total by state, not a quantity series (`wiki.jsx` status mix · `outcomes.jsx` attribution mix · grader breakdown).
  - a bar atom asks for the data colour by `tone="data"` (`ui.jsx` → `BAR_TONE_VAR`), never `neutral` (= `--faint`, a text role).
- `--cat-1..4` on `--elev` 6.43 · 9.39 · 6.88 · 6.60 → **fill/swatch only, never a text colour** — what forbids it is the role (category visualization only, above), not the contrast.
- **An agent is identified by the `AgentName` text only** (§3.3) — no initial avatars. Every name starts with `glass-atrium-`, so every initial is G (`agents.screen-render.client.test.ts`).

### 4.4 Accent

- `--accent` is for interaction only (a focused field's border · a selection hint). ≤ 2 per screen (CTA/interaction only, never decoration). Never add a new colour to the categorical palette.
- **One source**: the page paints the `tokens.css` value; no script writes `--accent` and no control changes it → the contrast the token test measures is the one on screen.
- Selected and current marks (tab, current page, selected row, checks) never take accent — strong ink (§12.4).
- Focus uses `--focus-ring`, a token of its own (≥ 3:1 on every surface) → a change of accent never moves the ring.
- Body links (`outcomes.jsx` → `.outcome-md a`) = `--ink` text + a `currentColor` underline — accent never paints link text (it is for interaction only). The link signal is the underline (not colour alone), and ink is ≥ 15.46 on every surface (§4.1).

---

## 5. Typography

### 5.1 Family · OpenType

| Role | Family | Notes |
|------|--------|------|
| UI body · titles | `'Pretendard Variable'` → Pretendard → system-ui | global on `body` |
| machine strings (§12.2) | `'JetBrains Mono'` → ui-monospace | `ui.jsx` → `MachineString` (`.machine`) only |

- `body`: `font-feature-settings: 'tnum' 1, 'cv11' 1`. Financial/data numbers (stat value · cost · token count · latency) require tnum — met by sans (`body` tnum); a number is never mono (§12.2).
- Inter / Roboto / Arial / Fraunces is never the primary family.

### 5.2 Type scale (13px floor)

- The `--fs-*` tokens in `tokens.css` are **the only scale source**. `TypeScaleStyle` (`ui.jsx`) carries only the `.fs-*` classes.

| Token | px | Role |
|-------|----|------|
| `--fs-display` | 24 | page title (h1) |
| `--fs-stat` | 20 | stat-row value · a card's lead number |
| `--fs-title` | 16 | card title · drawer title |
| `--fs-body` | 15 | row primary · prose · toast |
| `--fs-control` | 14 | button · input (16 on a phone, §9.1) · table cell · nav label |
| `--fs-meta` | 13 | **floor** — label · `th` · caption · badge · chart tick · card meta |

- **floor**: every rendered text node ≥ 13px — the System map labels in the default view and the tweaks panel included. `--fs-micro` is an alias of `--fs-meta`. No px-literal font-size.
- **named exception (deprecated)**: `.hero-stat` 30px (`TypeScaleStyle`, one consumer, `agents.jsx`) — no big-number tiles (§12.2); it leaves with its caller.
- **line-height** (text classes take literals, control and table rows take the `--lh-ctl` · `--lh-row` tokens — §3.2): `.fs-title` 1.4 · `.fs-body` 1.45 · `.fs-meta` 1.4 · `.card-sub` 1.5 · control `--lh-ctl` 18 · table cell and `.inline-target` `--lh-row` 20 · a list row's text `fs-body leading-row` / `fs-meta leading-row` → `--lh-row` 20 (`base.css` → `.leading-row`, doubled so it outranks the `.fs-*` line-height).
- **weight (≤ 3 · signature 1)**: 400 regular · 500 medium (label · nav active · button · badge) · 600 semibold (card title · stat value §12.8 · page title). signature = 600 + sans tnum numbers. A label on a glass surface goes one step heavier (600).
- **Numbers**: value:unit — the unit sits beside its value one step down in faint ink (20 ↔ 13 · 15 ↔ 13, §12.2).
- **page header** (`PageHeader`): h1 = `--fs-display` 600 · line-height `--ctl-min-h` 32, one line box with the back link, the status pill and the header controls · no sub-line or intro sentence after the h1; a meta line carries only new facts (count, id, time) — layout §12.3.
- **chart tick**: `CHART_AXIS_TICK_STYLE` = `--fs-meta` · sans by inheritance + `tabular-nums` (§12.2) · `--faint`. Character width for the overlap test `CHART_TICK_CHAR_PX` 8 (Pretendard tnum digit 0.614em × 13 ≈ 7.98) · minimum gap between ticks `CHART_TICK_MIN_GAP_PX` 8.

### 5.3 Copy Rules

- **Labels over sentences** — no "This shows… / counts every…"; start with a number or a noun.
- **Length caps**:

| Text | cap | Test |
|--------|-----|--------|
| card title | ≤ 24 characters | `outcomes.screen-render` → `COPY_CAP.title` |
| header meta | ≤ 32 characters | `COPY_CAP.meta` · `ui.card-layout.e2e` → `CAPPED_META` |
| stat label | no character cap — it wraps, never truncates (§12.8) | `ui.display-atoms.e2e` → "a label that wraps keeps every value of its row on one line, the label shown whole" |
| stat context | one line — period or delta (§12.8) | — |
| footnote | ≤ 90 characters, at most one per card | `FOOTNOTE_CAP` (dashboard · improvement · wiki) |

- **Search placeholder**: every search or filter text field (`BarSearch`) shows a placeholder that ends with an ellipsis `…` (one character, never three dots) — `Search…`, or the fields it reads: `Search summary, lesson, concerns…`. The atom's default is `Search…`; the accessible name stays on `aria-label`, never on the placeholder. An example value in a form field (`model id (lowercase)`) is not a search prompt and takes no ellipsis.
- **An explanation over its cap** → goes in the drawer opened by the focusable ⓘ (`CardInfo`) in the card header. **Never hide a definition in a hover-only `title`.**
  - Drawer title = `infoLabel`: default "How this is counted" · the settings glossary "About settings" (`model-config.jsx` → `SETTINGS_INFO_LABEL_MC`). The ⓘ's `aria-describedby` = the card title.
  - A record drawer has no card header → its own terms go behind the same ⓘ in the drawer's head (`DetailSurface` `info`, §7.8).
  - A fold card takes the same ⓘ in its header (`Disclosure` `info`, §7.12).
- **Clamp data, never rewrite it**: a summary or a document title = one line with an ellipsis + `title` (Tailwind `truncate` or `-webkit-line-clamp: 1`) · a reason or a suggestion = two lines (`-webkit-line-clamp: 2`), the full text in the row drawer.
- **header-meta slack**: header meta that must be read whole has to fit even when its text is drawn 1.1 times wider (`improvement.loop-output.e2e` → `TEXT_SCALE`, `test/lib/painted-text.ts`).
  - The long form goes on the caller's `<span title>` — `CardHead` sets no title on node meta (e.g. `improvement.jsx` → `getLoopBasisI` = `{ text, title }`).

---

## 6. Surface · Depth · Glass Material

### 6.1 4-Level Elevation (canonical)

| Level | Token | Use | Value |
|-------|------|------|-----|
| **sunken** | `--sunken` | well · `th` · badge shell · mini-bar track | 24 fill |
| **base** | `--surface` | page ground | 12 (the darkest) |
| **raised** | `--elev` | card · sidebar | 28 fill + 1px `--line`, **no shadow or inset** |
| raised-2 (state) | `--surface-raised-2` | interactive tile hover (`.i-tile-hover`) | 36 fill + `--shadow-raised-2` |
| **overlay** | `--surface-overlay` | drawer · dialog · popover | 28 fill + `--shadow-overlay` |

- Never five or more levels. An overlay requires a shadow.
- raised = fill step + one hairline, `.card` included; shadows only on floating layers (popover · dialog · toast · scrolled table header, §12.9).

### 6.2 Lift channels — border and luminance, not blur

- A resting card = one hairline 1px `--line`, no shadow or inset (`base.css` → `.card` comment).
- A shadow is barely visible, so the luminance step is the main channel (raised 28 → raised-2 36); the shadow is secondary.
- **Top inset highlight**: retired on `.card` — one hairline (§12.9).

### 6.3 backdrop-filter — allowed / forbidden

- The single rule: **product surfaces carry no blur** — the overlay scrim is solid; the dev-only tweaks panel is the one carve-out.
- **Allowed**:
  - overlay scrim: `.detail-overlay` = solid `rgb(0 0 0 / 0.42)`, no blur (§12.9).
  - One floating chrome (dev-only `.twk-panel`, §3.5).
  - The sidebar is a separate grid column that does not overlap the body → no blur needed, opaque.
- **Forbidden**:
  - Per-row blur on a table or list (`.tbl tbody tr` · `.alarm-row`): a compositing layer per row → frame drops on scroll.
  - Blanket blur on the card grid (`.card` ×N): over the GPU budget + the cards smear into each other.
  - Blur over a severity element (`.alert-card` · `Badge`/`.pill` · `.alarm-row`): desaturation.
  - Static glass over form fields, real-time charts or log streams.

**Anti-pattern check**: AP-1 blur on every card · AP-2 text on raw glass with no scrim · AP-3 glass over dynamic content · AP-4 glass with no dark luminance compensation · AP-5 missing `prefers-reduced-transparency` fallback · AP-6 severity colour dilution · AP-7 3 or more blur layers · AP-8 glass with no border.

### 6.4 The four requirements when glass is used

1. **Scrim**: where text sits on it, a surface of `rgb(var(--elev) / 0.85)` or more behind the text — secures 4.5:1.
2. **Border**: `1px solid` `--line` — so the edge does not depend on blur alone.
3. **Dark compensation**: fill opacity ↑, secure the luminance step.
4. **Fallback**: an opaque replacement through `@media (prefers-reduced-transparency)` (§9.3).

### 6.5 Other surfaces · z stack

- **`.sub-card`** (the shell of `AlertCard` `surface="inset"`): `--radius-tile` 8 · padding `--card-pad` 16 · ring = `box-shadow 0 0 0 1px` `--line` (no effect on the box model) — one hairline, no shadow or inset. Surface = `ui.jsx` → `ALERT_CARD_SHELLS.inset`.
- **`.popover-panel`** (`Popover`, non-modal): right-aligned under the trigger (`top: calc(100% + 4px)`) · min 240 · max min(360px, 100vw − 32px) · max-h 60vh · inset `--card-pad` · rows stacked on `--gap-list` · `--overlay-surface` + 1px `--line` + `--radius-card` + `--shadow-overlay`.
  - z = overlay − 1 → an open `DetailSurface` covers it. The card releases its overflow only while it is open (`.card:has(.popover-panel)`).
- **`.save-banner`**: the sticky bottom dirty-state bar — opaque `--elev` + 1px `--line` on top + `--shadow-overlay` · z 10 · padding 12px 20px.
- **`.doc-toast`**: the only toast (consumers clauded-docs · model-config · improvement `ToastI`), an overlay surface at z 200.
  - fixed, 24px from the bottom right (model-config moves only the position, inline, to the top right) · `--radius-tile` · `--fs-body` · max-w 480 · opaque `--overlay-surface` + 1px `--line` + `--shadow-overlay` · text `--ink`.
  - A tone class (`.info` · `.ok` · `.warn` · `.crit`) only sets `--toast-tone` on the root; that colour goes only on the `.doc-toast-glyph` before the message (`TONE_GLYPH`, aria-hidden).
  - Contrast (opaque shell → the same over any surface): text 16.74 · glyph ≥ 6.32.
- **Document viewer chrome** (`clauded-docs.jsx` fullscreen viewer):
  - The viewer is a fixed canvas (`.doc-fs-container` · body `--doc-canvas` · meta aside `--doc-side` · the line between them `--doc-line`); the chrome uses the root tokens as they are.
  - chrome = head · superseded notice · meta aside · the non-ready states (idle · loading · read failed · cannot render). The rendered document body is a carve-out outside the token system.
  - Verified by: `clauded-docs.load-more.e2e` — chrome text ≥ 4.5.
- **z stack** (`tokens.css` → `--z-overlay` comment):

| z | Layer |
|---|--------|
| 1 | sticky `th` (`STICKY_TH_STYLE`) |
| 10 | `.save-banner` |
| 99 (`--z-overlay` − 1) | `.popover-panel` |
| 100 `--z-overlay` | `.detail-overlay` · `.skip-link` |
| 150 `--z-confirm` | a confirm over a drawer/fullscreen (`.detail-overlay.detail-confirm`) |
| 200 `--z-toast` | `.doc-toast` |
| 2147483646 | `.twk-panel` (dev-only, outside the stack) |

---

## 7. Component Guide

- The baseline is the `window.UI` atoms (§3.3). The rules below also hold where a class is used directly.
- A component = 7 properties (BG / Text / Padding / Radius / Shadow / Hover / Purpose). The concrete state-layer values (hover/focus/active alpha) belong to the dev-front State Layers SSoT; this document covers surface, depth and dimensions.

### 7.1 Card — `Card` · `CardHead` · `CardInfo` (`.card*`)

- **anatomy** = flex column, head (fixed) · body (the remaining height) · foot (pinned to the bottom):
  - `.card`: `--elev` fill · 1px `--line` · `--radius-card` 12 · `overflow: hidden` · no shadow or inset.
  - `.card-head`: one line · min-height `--card-head-h` 48 · padding `4px` × `--card-pad` · gap 8×12 · 1px `--line` below. It wraps only when the controls do not fit.
  - `.card-body`: padding `--card-pad` 16 · `flex: 1 1 auto` · `.flush` = padding 0. The `max-height: 70vh` inner scroll applies **only to a card standing alone that is unsized or L** — a stretched row and S and M cards grow without scrolling.
    - `.card--fill > .card-body`: the body hands its whole box to one child that sizes or pans itself (a diagram canvas) → `flex: 1` column · no `max-height` cap · no scroller of its own.
  - `.card-bar` (`Card` `bar`): between head and body · padding 8 × `--card-pad`. `.card--bar-flush > .card-bar` = padding 0 + 1px `--line` below → a bar whose content carries its own inset (a full-width strip).
  - `.card-foot`: `margin-top: auto` · min-height `--row-h` 40 · `--fs-meta` `--dim` · 1px `--line` on top. Content = one of `Show all N` · `Other` · a one-line footnote.
- **head content**:
  - title (`.card-title`, h2): `--fs-title` 600 · -0.005em · ellipsis.
    - `CardHead` `isCompact` → `.card-head--compact`: a viewer's thin header, the title one step down at `--fs-control`.
  - meta (`.card-sub`): `--fs-meta` · `--dim` · Pretendard · one line with an ellipsis · on string meta `CardHead` sets a `title` tooltip. `contain: inline-size` → the meta takes its ellipsis before the controls wrap · `.is-wrap` = the opt-out for structural/interactive meta.
  - ⓘ (`CardInfo`): `btn ghost sm icon` 32×32 · `aria-label` = `infoLabel` (default "How this is counted") · `title` = the same words (an empty state's ⓘ: its sentence, §7.10) · `aria-describedby` = the title id · `aria-haspopup="dialog"` → `DetailSurface` drawer.
  - actions: right-aligned (ⓘ, then the controls).
- **S/M/L slot** (`CARD_SLOTS`, `getSlotRows`):

| Size | visible rows | chart plot | Use |
|------|--------------|-----------|------|
| S | 5 | 160px | ≤ 5 items · a single stat + bar set |
| M | 8 | 220px | default list · chart |
| L | 12 | 300px | the screen's primary ledger |

  - Peers in one row take the same slot → their end lines match (two M lists = 8 × 40 + 40 foot).
  - `getSlotRows` cuts to the row budget and returns the hidden count → the foot's `Show all N` / `Show top N` toggles in place.

### 7.3 Badge — `Badge` (`.pill*`)

- **One neutral shell** (shared by every role and tone): `--sunken` bg · `--dim` text · no border · min-height 24 · padding 0 8px · `--radius-inline` 4 · `--fs-meta` · 500 · Pretendard · nowrap.
- Tone goes only on the inner glyph/Icon (§4.2); the label is always `--dim`.
  - Glyph contrast (on the `--sunken` shell): warn 10.97 · info 10.13 · ok 9.52 · crit 6.62.
- Variants: `.pill--absent` (transparent · `--faint` · no border) · `.pill--meta` (lowercase) · `.pill--count` (sans tabular, §12.2, look → §12.3 Count) · `.pill--ctl-h` (deprecated — a badge never height-matches a control, §12.3) · `.pill--interactive` (`<button>` · min-height `--ctl-min-h` · min-width 24 · a transparent 1px edge no state resizes).
- **fill** (`Badge fill`): `quiet` (default — the neutral shell above) · `solid` = `.pill--solid`, `--ink` shell + `--surface` text — waits for the owner · `tag` = `.pill--tag`, `--tint-fill` + ink — a fact worth a glance · `warn` = `.pill--warn`, `--tint-warn` + ink, led by an ink `⚠` the atom draws — did not arrive. Every fill is 13 / 600, line 1, 20 high, no border.
  - **Count shape** (`role="count"` with a fill; every nav count takes the tag fill (§7.7)): `.pill--num` — min-width 20, padding 0 6, radius 999, tnum, centred; above 99 it reads `99+` (`window.UI.getBadgeCount`).
  - Never two solid badges on one row; a badge always holds a word or a number. The accent never fills a badge — it is for interaction only (§4.4).
- Never placed on glass (AP-6).

### 7.4 Button — `.btn`

- base: padding 6px 12px · min-height `--ctl-min-h` 32 · `--radius-control` 6 · `--fs-control` 14 · 500 · `--elev` fill · 1px `--control-edge` · transition 120ms (the hover standard). hover: `--sunken` + border `--faint`. No glass needed.
- Tiers (§12.3): primary `.primary` = `--ink` fill + `--surface` text, the one commit action per surface · secondary = base `.btn`, elev fill + 1px `--control-edge` (fill + border is an open decision) · quiet `.ghost` = transparent · `--dim` → hover `--sunken` + `--ink`, every action inside a bar or header line.
- Queue screen (`.queue-screen`, its image viewer's bar included; a drawer's own close excluded): a word button carries a 1px edge at rest — the quiet one `--control-edge` too. Hover / pressed walk the edge control edge → `--faint` → `--ink` and the primary's fill `--ink` → `--dim` → `--faint`. Disabled = no fill · `--line` edge · `--faint` label at full opacity. In progress (`aria-busy`) = the rest look at full opacity with the `…ing…` label. Other screens keep the system word button.
- Every screen: a familiar glyph that is not a commit is an icon button `.btn.ghost.icon`: the glyph alone, 16 in a 32 square, no edge in any state · `--dim` glyph at rest · hover `--tint-select` fill (the sunken fill is 1.05:1 on the card, no shape) + `--ink` glyph · held `--tint-fill`, one step stronger · disabled `--faint` glyph, no fill · an `aria-label` with the act, a `title` with the act and its key (`Back to the list (Esc)`) · the global focus ring · in progress (`aria-busy`, the page header's Refresh) = the turning glyph at the system's half strength, the word `Refreshing…` / `Loading…` under the square and in the tooltip (a phone shows no tooltip, reduced motion no turn), the name unchanged · on a phone (≤640) the square is a 44 target on every route · a drawer's own close keeps the system look. One glyph size: every icon button draws 16; 14 is the glyph that leads a word (`Reset` on the System map, `Delete document`). The square, not the glyph, sits on the line's column edge: a header's Refresh, a card head's ⓘ and a bar's last icon button end on the content column like any other control, so the glyph stands 8 inside it — the edge a hover fill, a focus ring and the 44 target are measured from. Previous / Next (a ledger's pages: `chevron-left` / `chevron-right`; a drawer's records and the Queue's items: `chevron-up` / `chevron-down`) a filter bar's Reset filters (`filter-x`) and a selection bar's Clear selection (`x`) are icon buttons, each named and titled with the words it used to show. A commit, a re-send (`Try again` on a failed upload), `later`, `Show`, `Show more` and `Show earlier` keep their word; on a phone sheet's button row, `later` is the `clock` glyph, named and titled with its words.
- `.danger`: `--crit` fill + `--elev` knock-out text — 6.32.
- **red-outline destructive** (§4.2 destructive action): not a `.btn` variant but an inline style — crit text + crit border, no fill.
  - `agents.jsx` → `DELETE_OUTLINE_STYLE` "Delete": 6.32 on the `.btn`'s `--elev` · hover `--sunken` 6.62.
  - `ui.jsx` → `DESTRUCTIVE_OUTLINE_STYLE`, `background: transparent` → on what it stands on: the commit of a destructive `ConfirmDialog` ("Leave without saving" · "Discard changes" · "Turn off" · "Remove all devices") on the `.detail-foot`'s `--sunken`, rest and hover 6.62 · `app.jsx` → "Turn off remote access" on the remote page's banner, `--sunken`, rest and hover 6.62 · `remote-access.jsx` → "Remove" on its row's `--elev` 6.32 · a hovered row's `--sunken` 6.62.
- Learning suggestion pair (`improvement.jsx` → `ProposalActionsI`) = content-width `.btn sm` ×2 at the row end, `Reject` then `Approve`, words only, no tone.
- `.sm`: padding 6px 8px (`--space-1_5` × `--space-2`) · `--fs-meta`. `.icon`: a 32×32 square, padding 0.
- disabled: opacity 0.5 · `not-allowed`. pressed (`aria-pressed="true"`) keeps its resting fill: ink edge + ink text + a leading ✓ glyph, no `--selected-fill` inversion. Every toggle (`.btn[aria-pressed]`) holds the ✓ slot at rest, so pressing never widens it; the quiet toggle (`.btn.ghost`) pressed = ink text + ✓, no edge, no fill.

### 7.5 Table — `Table` · `TableHead` (`.tbl`)

- `.tbl`: `--fs-control` · line-height `--lh-row` 20 · `td` height `--row-h` 40 · 1px `--line` below · `.num` sans tnum (§12.2) right-aligned, nowrap.
  - cell padding: block `--tbl-pad-block` (8 less half the rule) · inline 12 interior, 16 at the edge columns · a cell holding a 32px control takes `--tbl-ctl-pad-block` (4 less half the rule).
  - `.tbl--own-face`: geometry-only routing — padding, row height and alignment from `.tbl`, body size · header face · row states from the table's own classes.
- `th`: `--fs-meta` · sentence case · 500 · `--dim` on `--sunken` · `TableHead` sets `scope="col"`.
- sticky head (`isHeadSticky` → `STICKY_TH_STYLE`): opaque `--elev`, z 1 — so that it does not obscure the body on scroll.
- row: cursor pointer · hover `--sunken` · no border on the last row. **No row blur.**
- **Row-state fills** (clauded-docs ledger, no stripe): the selector `.tbl tbody tr.doc-row` outranks the shared hover, and the fills hold during hover.
  - viewer row (`.is-selected`): `--tint-row-1` + title 600 + `aria-current="true"`.
    - It stays on the last opened row after the viewer closes — until another row is opened or the list is read again.
  - checked (`.is-multi-selected`): `--tint-row-2` · non-colour cue = the checkbox. viewer + checked = `--tint-row-3`.
  - pending delete (`.is-pending-delete`): no row opacity — title line-through + `aria-busy` + a crit glyph before the title.
  - the row-state ladder takes no stripe, border or accent; its fills, the text and glyph pairs on each and the `--tint-row-3` ceiling: §4.1 table.
- Group row (`.is-grouped`, `model-config.jsx`): no bottom border.
- caption: sr-only by default; with `isCaptionShown`, the section-label style.
- sortable column header (Task results Time): `btn ghost sm tbl-sort` inside the `th` (`aria-sort` on the `th`) · pulled back by the `.sm` inline padding + 1px edge → the label stays on the column's text axis (body cells · card head at an edge column), the 32 box overhangs into the cell padding.
- ledger pagination (card foot, Task results): Previous / Next are icon buttons `btn ghost icon` (§7.4) — `chevron-left` / `chevron-right`, named and titled `Previous page` / `Next page`, an end step `aria-disabled` and still focusable. The DetailSurface record nav (§7.8) is the same variant with `chevron-up` / `chevron-down` — one variant per pagination role.

### 7.6 Segmented — `.seg`

- `.seg` (a page-wide window such as range 7d/30d/90d — never a list filter): sunken track, no outer ring · `--radius-control` · clip. Items 14/500 `--dim` in every state · min-height 32. Selected = `--surface-raised-2` thumb + inset 1px `--control-edge` + ink text.
- **No filled selected state on toggles**: `.seg` takes the thumb; pressed `.btn` takes ink edge + ink text + ✓; `--selected-fill` stays the checkbox checked fill (§7.15). The selected rule sets no weight — each atom keeps its one resting weight (500), so selecting never widens the box (`test/ui.control-state.e2e.test.ts`).
  - A checked item of the stage menu (screen-local) = ✓ on the chosen value, as in every menu (§12.3). A block-width menu row keeps its box with or without the mark, so it is the one exemption from the no-state-glyph rule (§7.16).
- The `.seg` focus ring is inset (`outline-offset` = −ring width) — because `.seg` clips its children.

### 7.7 Sidebar — `.shell-sidebar` · `.nav-item`

- Width 220px. **A 56px icon rail at < 1200px**: labels are clipped, not removed (`.rail-hide`) → the accessible name stays. An item's counts come worst tone first → the first `.nav-count` (the item's worst tone) stacks under the icon without covering it, and the remaining `.nav-count` are clipped.
- Surface: `bg-elev` opaque · `border-r` · sticky, no glass.
- `.nav-item`: `--fs-control` · `--dim` · padding 6px 10px · `--radius-control` · Icon 14 · current = `--tint-select` + ink + 500, `aria-current="page"`; hover = `--sunken` + ink.
- Icons (`app.jsx` → `NAV`): Learning `repeat` · Wiki `book-open` · System map `network` · Task results `target`.
- `.nav-count`: every nav numeral is `Badge role="count"` in the Count shape (§7.3) — sans tnum 13, fill only, no border; `99+` cap; content = tone glyph (aria-hidden) + value + sr-only description (`title` beside it).
  - One atom: `<Badge role="count" fill="tag" className="nav-count">` → `pill pill--tag pill--num nav-count`, `--tint-fill` shell, ink numeral at 600, for every count and every severity. Severity rides on the glyph alone, always in `text-<tone>` (crit `✕` · warn `⚠` · plain none); one glyph names one number, so an item with two facts draws two counts.

### 7.8 DetailSurface — drawer · fullscreen · confirm (`.detail-*`)

- The only overlay component. `ConfirmDialog` = the question before an act on `variant="confirm"`: the way back first, the commit last · a backdrop press answers nothing · commit = red outline when destructive (§7.4), else primary.
  - Focus on entry: the panel, or the way back (`isEnteredOnCancel`, the Remote access confirms).
- **variant**:

| variant | Placement | Dimensions | Entry motion |
|---------|------|------|-----------|
| `drawer` (default) | right, full height | min(720px, 92vw) · left border only · a 100vw sheet at ≤ 640px | translateX 100%→0, 240ms `cubic-bezier(0.16,1,0.3,1)` |
| `fullscreen` | centre | 100% × 100%, max-w 980 | opacity, 180ms ease-out |
| `confirm` | centre, small | min(560px, 92vw) · max-h 86vh · `--radius-card` | opacity + scale 0.97→1, 180ms ease-out |

- Surface: `.detail-panel` = opaque `--overlay-surface` + `--shadow-overlay` + 1px `--line` (guarantees text contrast).
- Type: `.detail-panel` sets the body step (`--fs-body` / 400 / 1.5, `--ink`, §12.2) and `white-space: normal` → the line its ⓘ sits in sets none of these. The drawer is drawn inside that line, so any other inherited text property (family, letter spacing, alignment) still comes from it.
- head = card-head: min-height `--card-head-h` 48 including its 1px rule · padding-block (48 − `--ctl-min-h` − 1) / 2 = 7.5 · inline 24 · top-aligned, so a one-line head is exactly 48.
  - `.detail-title` `--fs-title` 600 on a 24 line box (1.5 × `--fs-title`) offset 4 = (32 − 24) / 2 → its first line centres on the 32 close button whether a `.detail-sub` (`--fs-meta` `--faint`) follows or the title wraps; a wrapped title keeps normal leading.
  - close = `btn ghost sm icon` 32×32, the one icon-only close class (`CardInfo` and the Documents viewer use the same).
  - ⓘ (`info`, optional): `CardInfo` before close, the card ⓘ's class, name (`infoLabel`, default "How this is counted") and drawer (§5.3) · `aria-describedby` = the head title · a `bare` surface draws no head, so no ⓘ.
- body 16px 24px · foot 12px 24px `--sunken`.
- **Interaction contract**: close X · Esc · backdrop · focus trap (focus on entry + Tab cycling + return to the trigger on close) · background `inert` + body scroll-lock · the surface opened last owns the keyboard (a confirm over a drawer) · when `nav` is given, Previous / Next icon buttons in the foot (`btn ghost icon`, `chevron-up` / `chevron-down`, `aria-label` = `title` = `Previous record` / `Next record`) + the Arrow keys.
  - `isBusy` (the owner's act is running, e.g. a delete): X, Esc and backdrop close nothing until the answer is in, and X is `aria-disabled`, still focusable.
- **scrim**: solid `rgba(0,0,0,0.42)`, no blur (§6.3 · §9.3 · §12.9). z: §6.5.
- No `.modal` class remains; every dialog is `DetailSurface`.

### 7.9 Alarm row · Alert card — `.alarm-row` · `AlertCard` (`.alert-card`)

- Both sit on an opaque surface; no blur.
- Attention placement: §12.7 — cross-page attention = the Dashboard "Needs you" list + nav badges.
- **Alarm row — one geometry** for `.alarm-row` and `.alert-card-grid` (`base.css`):
  - grid `auto minmax(0, 1fr) auto` (glyph · content · actions) · column gap `--space-3` · padding `--space-2` × `--card-pad`.
  - first line box 32 (`--ctl-min-h`): the 16 glyph (its 32 slot), the 20 title line (content offset 6) and a 32 action centre on it → a one-line row is 48, the card-head height; with a detail line ≈ 70 (8 + 6 + 20 + 4 + 18.2 + 6 + 8 — the detail keeps `--fs-meta` × 1.4).
  - glyph: `Icon` `TONE_ICON[tone]` 16 (inset `AlertCard` 14), bare, `aria-hidden`, `color: rgb(var(--<tone>))` — no well, fill or radius; tone on the glyph only (contrast §4.2).
  - title `--fs-body` 500 ink, one sentence, sr-only tone word first · detail `--fs-meta` dim, max 72ch, only a fact the title does not hold.
  - actions at the row end: one Link (ink, trailing →) when the fix is on another page, else at most two `.btn.sm` · at a container width ≤ 36rem they drop under the content.
  - between rows of a list: one hairline `--line`, none after the last.
  - states: firing · held (the title is followed by `Last known` in plain `--fs-meta` dim, the glyph keeps its tone, Retry stays) · resolved (the row is removed, no "all clear" row) · empty list (the list card is not rendered).
- **`AlarmRow({ tone, title, detail, isHeld, actions, role })`** (`ui.jsx`): the one hairline alarm row atom — a screen calls it rather than assembling `.alarm-row`; the Wiki alarms list (`wiki.jsx`) is the one hand-built caller left.
  - classes: `.alarm-row` (tone via `data-tone`: `crit` · `warn` · `info` · `ok` · `neutral`, glyph `--dim`) → `.alarm-row-glyph` slot · a `min-w-0` content cell, its detail in `.alarm-row-detail` (own block line) · `.alarm-row-actions` (a 32-tall slot → a one-line Link centres on the first line).
  - glyph size `ALARM_GLYPH_SIZE` (module-internal) — the one size for every alarm mark, a firing stat's and a head Status's included.
  - the row is its own size container → the ≤ 36rem drop reads the row's content width (the row less 2 × `--card-pad`).
  - consumers: the Dashboard alarm list (`dashboard.jsx` → `AlarmLaneRow`) · the Cost spend card (`cost.jsx` → `SpendAlarmRowsC`).
- **Dashboard alarm list** ("Needs you", §12.7): one list card (no visible head, region `aria-label="Needs you"`), one alarm row per alarm, worst first, action = Link to the owning page.
  - sources and row copy: §12.7 → Dashboard.
- **`AlertCard({ tone, surface, title, body, subjects, details, actions, hasLiveHost })`**: the only atom for a conditional notice card — never assemble `.alert-card` by hand.
  - `surface`: `raised` (default, a page-level `.card`) · `inset` (`.sub-card.bg-sunken` inside a card or panel) · `bare` (`.alert-card--bare`: no shell, fill or radius; glyph · title · actions on one line, the actions at the row end — they never drop under the content at any width).
    - The Retry of `bare` = `RetryButton isInline` (`.retry-inline`: a `--fs-meta` dim text action with no border or box, `inline-target` 24 hit area).
  - tone: `crit` · `warn` · `info` · `ok` · `neutral` (glyph `--dim`). An sr-only word before the title (Critical / Warning / Notice / Resolved).
  - role: none with `hasLiveHost`; otherwise crit = `alert` · everything else = `status`.
  - `subjects` = neutral `Badge` chips · `details` = the raw error in a collapsed Details · `actions` = at most 2 `.btn.sm`.
  - A screen's banner function is a thin wrapper over AlertCard (no screen-local tint banner):
    - `raised`: `PageErrorBanner` (§3.3) · `ParkedLoopBannerI` · `DriftBannerMC` · `ErrorBannerMC` · `SilentChannelRowO` · `BlockedBannerO` · System map alarm lane `AlarmRowAR` · Queue `QueueFailureQ`.
    - `inset`: `AgentDeleteConfirmPanel` guidance and failure · `ErrorBannerCD` · the document viewer's superseded notice · Dashboard panel `PanelFailure`.
  - A row that needs its own role wraps AlertCard: `AlarmRowAR` = a `hasLiveHost` AlertCard inside an `.arch-alarm-row` wrapper (`role="alert"` + `data-alarm` / `data-alarm-tone`, no tint, border or padding).
- **`.alert-card`**: the alarm row (above) on a card shell — the `.alert-card-grid` holds the padding, the shell none · `surface="inset"` keeps its `.sub-card.bg-sunken` shell.
  - content: gap 4 · body max 72ch · in the container query (≤ 36rem) the actions drop under the content.
  - Entry 150ms opacity (`detailFade`), stopped under reduced-motion.

### 7.10 Empty state — `EmptyState` (`.placeholder`)

- `.placeholder` (`EmptyState`'s own class, never set by a screen): borderless · no fill · padding-block `--card-pad` · `--ink` `--fs-control` · left-aligned. Two empty states: §12.5.
  - inline: the host is already on the card column (padded card body · fold body) → 0 · the direct body of a flush card (`.card-body.flush` · a `.card` that holds content with no body) → `--card-pad`. Either way, message x = card title x.
- `EmptyState` = one structure for every empty screen, list and table state, top to bottom on one column (the shape of Geist's Empty State and shadcn/ui's Empty, kept left-aligned on the card column, §12.5):
  - **icon** (`.placeholder-icon`): one bare Lucide glyph, 20, `--dim`, `aria-hidden` — `inbox` for first use, `search-x` for no results, or the caller's `icon` for the thing that is missing (`file-text`, `smartphone`, `chart-line`). Never boxed or tiled (§12.3 Icons) and never an illustration. `--gap-label` 8 below it.
  - **title** (`message`, `.placeholder-title`): what is missing, a few words with no closing period — `--fs-control` 14 / 500 `--ink`. It is the state's first `div`, so its x is the card title's x.
  - **description** (`hint`): one sentence — the window that was read, when the list fills, or the next step. Never a line on the face: it sits behind an ⓘ after the title (`CardInfo`, §5.3: `btn ghost sm icon`, named `More information`, `aria-describedby` = the title, `--gap-label-inline` after the title, a box one title line tall so the state keeps its height). Hover reads the sentence (`title`), a press opens it in the detail drawer. Optional: a call site passes one only where it adds something the title does not; a sentence that repeats the title is left out, and then no ⓘ is drawn.
  - **action** (`action` or the no-results `onReset`, `.placeholder-action`): at most one, a quiet or small button with its words, `--gap-label` 8 under the title. An empty state never holds two.
- No fake SVG illustrations or dummy data. Ask the user for real assets.

### 7.11 Layout — `SplitRow` · `SplitColumn` · spacing grid

- **`SplitRow({ ratio = '1:1', layout = 'equal' })`**:
  - ratio: `1:1` · `2:1` only (`SPLIT_ROW_RATIOS`); an unknown value is 1:1. Exception: the lg 2fr/1fr override in `cost`.
  - layout: `equal` (default, peer heights match) · `content` (opt-in — a rail column and rows that are not peers); an unknown value is equal.
  - `divided`: two in-card blocks (no `Card`) parted by one `--line` hairline, `--gap-section` clear of each — above the second block when stacked, between the two from xl.
  - < 1280px stacked vertically · ≥ 1280px side by side · gap `--gap-section` 16.
  - A card inside a wrapper inherits the stretch height too. A collapsed fold (`.is-collapsed`) keeps its header height and does not stretch.
  - The stretch validity condition and the remedies (a)→(b)→(c): §1 item 6) — `STRETCH_FLOOR` 0.75.
- **`SplitColumn({ isRail })`**: a stack of cards in one column, gap `--gap-section` 16 · `isRail` → sticky at top 24 from ≥ 1280px.
- **Spacing · radius · breakpoints** (spacing roles: §12.1):

| Item | Value |
|------|----|
| main padding | `--gap-page` 24, 16 at ≤ 640px (`<main>` role key `p-page`) |
| card gap · section gap | `--gap-section` 16 (`gap-section` · `space-y-section`); `.gap-card` · `.space-cards` · `.space-sections` deprecated |
| card interior | `--card-pad` 16 · head 48 · row 40 |
| radius role | inline 4 < control 6 < tile 8 < card 12 · badge 6 |
| SplitRow side by side | ≥ 1280px |
| sidebar rail | < 1200px |
| drawer full-width sheet | ≤ 640px |
| phone layout | screen width < 640px → every route is device width (`app.jsx` `setViewport`); instead of the sidebar, a one-line `.shell-phone-bar` at the top (a 44 menu button + the page name, opening the same nav as a drawer; the Queue uses the menu in its own header) · a wide `Table` scrolls sideways inside its wrapper · a tablet and a landscape phone get 1280 |

- Never mix radius families in one view — scale by role only.
- **Queue desk** (`.queue-screen` · `.queue-desk` · `.queue-pane`): a 3-column grid that fills the viewport height — the rail (`--queue-rail-w`, stepped by media queries at 1440 · 1728 · 2240 · 2560) · the middle pane (fixed `--queue-page-max` = one `--measure-prose` column + two 32 gutters: the list, or the sheet in its place; it shrinks only in a window where Orders cannot keep `--queue-orders-min`) · Orders (all the rest, at least `--queue-orders-min`). The page does not scroll; only each pane's `.card-body` scrolls. 641–1279 scrolls sideways (`min-width: 1012px`). ≤ 640px (a phone, device width) shows one view in one column — the list (or the sheet in its place) · Sessions · Orders (`.queue-desk[data-view]`). Why it is not a `SplitRow`: that atom has 2 ratios and stacks under 1280.
  - `.queue-row` (68 / 88 at every width; the first column is the queue number `#839` at 40 (`.queue-row-id`, `MachineString` 13/400 `--dim`, never truncated, an empty cell for a refusal), then the session-name column `--queue-name-w` 104 → after 12, the title and the meta line; with only one session ticked there is no name column; a list under 584 (1280) drops the chevron 16, and the phone's tag band drops the age 32 (the age stays in the row's name and on the sheet's date line); the sheet head puts the same number (`.queue-sheet-id`) right after back; every phone sheet, and a desk sheet under 584 (1280) only where it carries an 8-character id, has a two-line head — back · number · `N of M` · previous/next, then the letterhead at full width on the next line; `N of M` is hidden (still read) only in the one-line head of a desk under 584, and shown in a two-line head, at 1440 and on a phone) · `.queue-sheet` (`--card-pad` → `--space-8`) · `.queue-option` · `.queue-composer` — screen-only classes live in `base.css` only (§12.1 lint).
  - `.queue-rail-row` (68: a name line 20 + a status line 20; the count badge is a flex box, so it never exceeds 20; from the left: checkbox · status mark 8 (a `--ok` dot when live, otherwise a `--faint` ring) · name · count; the rail band's master box and the Ended chevron sit in the box column, the label in the name column) — the whole row is the checkbox's `label` (no button), a checked row takes `--tint-select`; the `All sessions` band is the master box's `label`.
  - list head (`.queue-list > .card-head`): one 48 line that never wraps — when the scope title is longer than the pane, only the title is cut with an ellipsis (the whole title is in `title`); `N waiting` and the shortcut-key button stay on that line, so its height equals the Orders head.
  - **Waiting line** (`.queue-line` · `.queue-line-body` · `.queue-line-list` · `.queue-line-row` · `.queue-line-note`, `screens/queue-line.jsx`): what runs on this machine and who waits for it, one folded `Disclosure` line between the page header and the desk, 16 above and below — drawn only while somebody runs or waits.
    - Opened: one 13 / 20 row per entry in the server's order, the project in `--ink`, the rest `--dim`; a row is at least 32 high and at most `--measure-prose` wide. The body holds four rows and the edge of a fifth (168; ≤ 640px 216), more scroll inside the list. A record that cannot be read is `warn`, so the fold opens itself (§1 item 4).
    - A call that waits behind another of the same lock ends in `Move to front` (`btn ghost sm`; `Moving…` until the new order shows). No question before it: a raise takes nothing away, and a later one goes before it.
    - The answer to a press stands under the list (`role="status"`, ✓ `--ok` or ✕ `--crit`), inside the body's height, until the first check after 10 s; the fold stays that long even when nobody is left. The button gone while focused → the list takes the focus.
    - While the line shows, the desk's floor is 400 instead of 560 → an opened list scrolls no page. ≤ 640px: one 44 line edge to edge, directly on the view below it.
    - A failed read shows `RegionUnavailable` in its place, never the last counts.
  - The focus ring is inset (`outline-offset` = −`--focus-ring-offset`) on rows the card clips (`.queue-row` · `.queue-order`, and a `.queue-rail-row` whose box has focus) — the same reason as `.seg`.
  - **Orders** (`.queue-orders` · `.queue-orders-card`): the always-open third column — head · thread · composer form one column from a start inset of 16, at most `--queue-thread-w` (spare width goes only to the end side). The composer button sits beside the box from a pane width of 420, and under the box below that — the pane width (container query `queue-orders`), not the label length, decides it, so a tick never changes the shape. What shrinks is the label, not the box — the button is only as wide as its visible label and the box takes the rest; the width the button may use is the spare width less the box's 220 when it is beside the box, and the whole line when it is under it; the only thing cut is one session's name (down to 3ch); `· resumes N ended` shows only when it fits whole in that width beside a 3ch name, and otherwise leaves entirely and keeps no width (no ellipsis, `getSendTailFitQ`); the full label is the button's `title` (`getSendPartsQ`). `.queue-order` is aligned to the column's end, at most `min(--measure-prose, 85%)`; `.queue-bubble` is `--tint-fill`, and over 12 lines it is `.is-clamped` (`ORDERS_Q.CLAMP_LINES` passes the line count as `--queue-clamp-lines`); 5 or more recipients are one `.queue-roll-up` line; the composer's label line names every receiving session (`.queue-order-to`).
  - **Images** (`.queue-compose-box.has-images` · `.queue-thumbs` · `.queue-bubble-images` · `.queue-viewer`): the report, decision and order composers only (a secret approval has no box at all) — an icon-only `Add images` on the last line at the box's end (32, ghost, `--space-1` from the box edge); the text leaves that 40 clear. Inside the box, above the text: thumbnails at 56 (`--radius-control`, 1px `--line`) + a 20 `--elev` remove square inside a 24 target (`--radius-inline`, always visible) + a 13/dim count line after the last one; 0.5 while uploading, a ✕ cell on failure. While a file is over it, the box takes an ink edge + `--tint-select`. Inside a bubble, under the text: 96 buttons (they stay outside the clamp); one that cannot be read is a ✕ + file-name cell. The limits, 8 images · 10 MB, are in `IMAGES_Q` (tied to the server's values by a test).
    - Viewer: one image in a `DetailSurface` fullscreen, opened and stepped to at fit (the window, never past natural size), over one foot bar: name · size · place, the zoom group, previous / next, Download, Close.
    - Zoom: from fit to the larger of natural size and 5 × fit (`ZOOM_Q`); the level is a percentage of natural size in a cell of fixed width; enlarged = the larger of natural size and 2 × fit; a picture's edge never comes inside the stage's.
    - Pointer: wheel = zoom around the pointer · double-click = fitted ↔ enlarged · drag = pan. Touch: pinch · double tap · one-finger pan; the page's own zoom stays allowed off the stage (the bar).
    - Keys: `+` · `-` · `0`; the arrows step at fit and pan while zoomed, when the previous / next titles name no key. Ctrl and Cmd stay the browser's, with a key or the wheel.
    - A zoom control at its limit is `aria-disabled`, so it keeps the focus; when the layout takes a focused one away, the viewer's panel takes the focus; the level is announced once it has rested (`role="status"`).
    - Phone (≤ 640px): one button, `Enlarge image` ↔ `Fit to window`, in place of the group and the level; the place is never cut.

### 7.12 Disclosure · Popover

- **`.disclosure`** (C32 disclosure, §7.15): inline-flex · chevron 14 + label, gap 4, on one centre line · min-height `--ctl-min-h` 32 · `--dim` → hover `--ink` · no border · global focus outline.
  - `DisclosureButton` renders on it (`aria-expanded` · `aria-controls`). A `summary` takes the same class: the UA marker drops, so the chevron is the one open-state cue.
  - In a `summary`, `DisclosureChevron` turns through `details[open]` instead of `isOpen`; the shared `ErrorDetails` fold (every RegionFailure and AlertCard) is one.
  - A fold whose summary is its full-width head row (label left, count at the far end — the Wiki folds) sets that `summary` to block flex screen-locally; the 32 height, the gap and the states stay the atom's.
  - A `.tbl` cell holding one takes the control-cell step, so the row stays 40.
  - `.disclosure-body`: what the trigger opens starts on its label — start inset 18 = chevron 14 (`DISCLOSURE_CHEVRON_PX`) + the gap 4.
- **`Disclosure({ kind, title, sub, tone, isInline, info })`**: a fold on a `.card`. header = `DisclosureButton` — title 500 `--ink` + sub `--fs-meta` `--faint`. Open rule: §1 item 4).
  - `info` → the fold's own terms behind an ⓘ (`CardInfo`, §5.3) at the header's right end, beside the trigger and never inside it; `aria-describedby` = the fold's title.
  - `isInline`: a fold nested in a card body — the trigger row and its body on the host's inset, no `.card` box; same open rule.
- **`Popover({ label, title })`** (ⓘ and info panels only — a filter axis is a trigger on the bar, §12.3): trigger = `btn ghost sm` (`aria-haspopup="dialog"` · `aria-expanded`) · panel `role="dialog"`.
  - non-modal: no inert, scroll-lock or trap. Esc or an outside press closes it and focus returns to the trigger. Dimensions §6.5.

### 7.13 Forms · other atoms

- **`.field`** (form input · select — never a bar search, §12.3): min-height `--ctl-h` 32 · padding `--ctl-pad-y` × `--ctl-pad-x` · `--ctl-font` · `--elev` · 1px `--control-edge` (resting edge, §7.16) · `--ctl-radius` · disabled opacity 0.5.
  - hover border `--faint` · focus = `--accent` border + the global focus outline · error `.is-error` = `--crit` border (error outranks hover — `--crit` during hover too) + a `--fs-meta` crit message — a §4.2 allowed exception (the message only on a surface where crit ≥ 4.5).
  - `.field--mono`: mono tnum · `.field-select`: `--faint` chevron · `.field-affix` (`$` etc.): the wrapper owns the border (`--control-edge`) and the focus, with the outline through `:has(:focus-visible)`.
- **`.stage-pip`**: an 8px circle · empty pip `--pip-empty` · filled `--ink`.
- **`.low-sample`** (`LowSampleMark`): a `--faint` `(n=N)` beside a small-sample rate, no italic.
- **`.section-label`** (`SectionLabel`): `--fs-meta` 600 sentence case `--dim`, a real h2/h3.
- **`.skip-link`**: the first Tab stop; it moves into the screen on focus.
- **`.prose-text`** (`ProseText`): agent-written Markdown (queue items and orders) — never the document viewer's markdown pipeline.
  - 15 / 400 / ink on a 24 line; `.prose-text--compact` 14 / 22 (order bubble) · `max-width: var(--measure-prose)` (66ch of its own size) · `word-break: keep-all` + `overflow-wrap: anywhere`.
  - Sets its own line height → its element never takes `.fs-body` (`TypeScaleStyle`'s later 1.45 wins at the same specificity).
  - Blocks `--space-3` apart · headings in two steps: `#` · `##` → `h4` 16 / 600 (`--space-6` above, none when it opens the text, `--space-2` below), `###`–`######` → `h5` 15 / 600 (`--space-4` above, `--space-1` below); in a bubble both 14 / 600 on 22, `--space-3` above.
  - Lists to three levels: markers disc · circle · square by level, decimal at every level (the author's number kept), `--faint`, indent `--space-4`, items `--space-1` apart — set by `.prose-text` over the preflight's marker reset.
  - Quote → dim, `--space-4` inset, no stripe or fill, inline rules only · rule → `hr` 1 px `--line`, `--space-4` above and below.
  - Table → `.prose-table` inside `.prose-table-frame` (`overflow-x: auto`, `tabindex="0"`, `role="region"`, `Table, scrolls sideways`, the global focus ring): header `th scope="col"` 14 / 600 ink, body 14 / 400 on 20 (13 in a bubble), 1 px `--line` under the header and between rows, cells `--space-2` / `--space-3` with 0 at the table's ends, alignment from the delimiter (`.prose-cell--center` · `.prose-cell--end` tnum); cells wrap at spaces but never below their longest word → only the frame scrolls, never the sheet. Over 12 columns stays text; a short row ends in empty cells.
  - Code span → `MachineString` 13 · fenced block `.prose-pre` mono 13 / 1.5, pre-wrap, inset `--space-4`, no fill or border; a long fence folds behind `Show all N lines` (`.prose-fold`) only where the caller sets `canFoldCode` · `**text**` 600 · `[label](target)` → `label (target)`, never a link or an image · addresses and tags stay literal text.
  - One container: every element sits inside `.prose-text` and takes `.prose-*` classes only (the machine string aside) — never the face of a part the page writes · each block and table cell `dir="auto"`.
  - React elements only, never HTML; the one generated href is `#clauded-docs?doc=` + an integer.
  - Document link (`a.prose-link`, §12.3 Inline link): a declared id (`linkedDocIds`) not touching a digit or Latin letter, or `clauded-docs/<id>` · `clauded-docs?doc=<id>`; a keyword + number (`monitor 16145`, `문서 120건`) stays text. `getProseBlocks` returns the declared ids it linked.

### 7.14 System map — R2 two-column layout (`architecture.jsx`)

- **Two columns, each top → bottom**:

| Column | zone (top → bottom) | Role |
|------|------------------|------|
| left `map_col_sources` | Inputs (`entry`) → Daemons (`daemon`, members stacked vertically in declaration order) | the side that starts work |
| right `map_col_pipeline` | Orchestrator → Agents → Safety (`hooks`) → Store (`data`) → Documents (`export`) | the spine where work is processed |

- **Placement** (`MAP.COL`, SVG units): gutter between columns 80 · the sources column is top-aligned with the Orchestrator · spine zone gap `GAP.SPINE` 52 · restacked member gap `GAP.MEMBER` 24 · one frame width per column (set by the widest zone).
- **edge** — 7 links in total · 0 crossings (`architecture.map-fit.e2e`):
  - spine 4 (assigns work · tool calls · saves results · renders stored content) — straight vertical.
  - bus 2: user → Orchestrator · Daemons → Orchestrator run down the centre of the gutter and enter the Orchestrator from its left.
  - bypass 1: "saves documents" (Agents → Store) takes a lane 60 to the right of the spine (`BYPASS.LANE`), its label to the right of the lane.
  - The bus 2 · bypass 1 that the screen draws (`createScreenPathAR`) = clones of a drawn `path.flowchart-link` — the same class and marker, id `L_<from>_<to>_screen`, `data-arch-edge="bus"` / `"bypass"`. The orthogonality check counts these three as canvas links too (`architecture.merged-surface.e2e`).
- **spine label**: **to the right of its own edge**, `LABEL_PAD` 16 from the edge · ≥ 16 from any other edge.
- **Size**:
  - arrowhead 2× (`ARROW_SCALE`) · default view = `DEFAULT_VIEW_SHARE` 0.9 of the contain fit, but never over the label ceiling of 16px (`MAP_LABEL.ceilingPx`) → default-view labels 13–16px (measured 13.49px at 1024 · 16px at 1440 · 1920).
  - When the ceiling applies, the pane shrinks to the drawing's height (contain frame) and System parts rises into the first screen.
  - map pane height floor 500px (`PANE.FLOOR_PX`) — it applies only in a narrow or short window: when the first screen is not tall enough, the floor wins and System parts goes below the first screen.
  - right inset for the zoom controls ≥ 48px (`CONTROLS_MIN_INSET_PX`) — 0 boxes under the controls.
  - canvas = the map card's body, flush to the hairline (`card-body flush`) — no inner band · the canvas's own radius is 0, the card clips the corners (`architecture.map-fit.e2e`).
- **Tab order**: the sources column top → bottom, then the spine top → bottom (`data-arch-rank`).
- **State ring**: a warn or crit node/zone = tone ring + a corner `!` / `!!` badge + the health word in the accessible name; the caption legend is the key — a §4.2 allowed exception.
  - A legend line = the meaning only; the swatch shows the mark (`getMapLegendItemsAR`): `Needs attention` · `Critical` · `N parts in this box need attention` · `Not verified` · `Orchestrator` · `Safety checks`.
  - The badge straddles the top border by half: the right corner on a node, the left corner on a zone — an incoming edge's label ends at the zone's top border on the right of the spine (`getCornerBadgeGeometryAR`, `architecture.render-structure.e2e`).
- **Under the h1**: one legend line, and under it `Click a box for details` (`fs-meta` `--faint`, no swatch) — no verdict line or chip, no guidance chip over the canvas. The status appears once, in the `card-sub` of the System parts card head: the worst tone glyph + the count + the legend's tone word (`1 critical · 1 needs attention` — a word true of every counted row; Down and Overdue are both critical); the glyph gap and the centring match the row status atom; a held read is followed by `Last known`; nothing shows when no part is flagged (`getPartHealthStatusAR`).
- **Map region** (`MapRegionAR`): a map that was not drawn (reading · failed · nothing to draw) = the region ends at its content height (`arch-main-undrawn`). The legend stays under the h1 whatever the map read does (§12.5).
  - Only the map failed = the screen's one failure shape: an alarm card (`PageErrorBanner`), Retry at the row end. When a page alert already names the map, a map-sized one-line pointer.
  - Empty-state sentences: `No diagrams to show.` · `This diagram has no source.`.
  - The stamp gives the read time once the map read has answered (a failure included) (`getFreshnessInputAR`).
- **Drawer Health rows**: a daemon name = `MachineString`. Every row's status = bare glyph + word, no chip (`DrawerStatusAR`). Between items = `Stack gap="block"`, no hairline.
  - Opened detail (`Recent runs`, hook configuration) = `disclosure-body`: it starts on the trigger's label. The drill chevron sits on the part name's x.
  - Hook configuration = two edges: settings path · event chevron / event name · matcher · command (18 = chevron 14 + gap 4). The matcher is dim, the command is ink.
  - pricing advisory: no all-clear sentence when the list holds a model — the head's count = the larger of the list's count and the server's count.
  - `Description` = `DetailField isStacked` (label above, value below, the same start edge). `File path` is one line.
- **One daemon verdict** (`getDaemonVerdictAR`): the worse of the schedule and the listed runs. A failed run + schedule ok or idle → `Needs attention`, cause = `N of M runs clean`. The drawer row and the System parts row read the same row.
- **System parts list** (`PartHealthBlockAR`): the card name = the Dashboard stat's noun `System parts`. One list — flagged first (worst first), then not loaded · idle. When no part is flagged, one all-clear line at the top.
  - lead line (`getAttentionEmptyAR`): `No system part needs attention` · a held read `Last known: no system part needed attention` · `Checking system parts…` · `System parts not read yet`. A failed read = no lead (the alarm row already says it).
  - One row line = name → status atom → cause (`--fs-meta` `--dim`, ellipsis); the meta line (box · last run · schedule) goes under it. The box shows only when its name differs from the part's name (no `in PostgreSQL`). Row text = `fs-body leading-row` (20 row line).
  - status atom = `HeadStatus` (`fs-meta`, gap 4) · a held verdict (`Last known`) and a row with no verdict show the word only, no glyph. Row action "Open box" = `btn ghost sm` (quiet tier).
  - Healthy parts fold into the `N system parts healthy` fold (`1 system part healthy` when it is 1) (`details` + `summary.disclosure`) — collapsed by default. A row inside the fold has no status atom (the summary already says healthy) — only a held read's `Last known` stays on the row.
- **Role borders**: Orchestrator `--cat-2` · Safety checks `--cat-1`; the legend swatch and the node border share one key (`MAP_BORDER_KEY_AR`) — the swatch is ≥ 3.0 on `--surface`; for the node border, `getMapBorderRulesAR` overrides the classDef stroke with the same `--cat-*` within the `#${ARCH_CANVAS_ID}` scope. Labels take the same scope: `--ink` on the box label `p` · `--dim` on zone titles and edge labels.

### 7.15 Control size tiers

| Tier · members | Height | Padding (block / inline) | Font (size / line / weight) | Outline mechanism |
|---|---|---|---|---|
| C32 button · `.btn` | 32 | 6 / 12 | 14 / 18 / 500 | 1px border, width constant, color swaps only; pressed = ink edge + ✓; ghost = transparent border |
| C32 small · `.btn.sm`, load-more | 32 | 6 / 8 | 13 / 18 / 500 | as C32 button |
| C32 icon-only · `.btn.icon` (close, zoom +/−, Refresh, pagination, drawer nav, Reset filters) | 32 x 32 | 0 | glyph 16 | as C32 button |
| C32 segment · `.seg` option (page-wide range) | 32 | 6 / 8 | 14 / 18 / 500 in every state | no group ring; selected = raised thumb + inset 1px control edge; focus outline inset −2 |
| C32 field · `.field`, `.field-select`, `.field-affix` (form inputs) | 32 | 6 / 8; select inline-end = chevron gutter | 14 / 18 / 400 | 1px border resting on the control edge; focus = border color plus global outline |
| C32 bar search (filter bar or card head) | 32 | 6 / 8; inline-start = icon gutter | 14 / 18 / 400 | no border: sunken fill + leading faint search icon; focus = global outline |
| C32 interactive pill · `.pill--interactive` (stage picker, lineage, file-count disclosure) | 32 | 0 / 8 | 13 / 1 / 500 | transparent 1px edge, constant |
| C32 disclosure · `.disclosure` (`DisclosureButton`, every `summary`) | 32 | 0 (inline 8 when bordered) | inherits body or meta | no border; global focus outline |
| C32 tab | 32 | 6 / 8 | 14 / 18 / 500 | label only; selected = ink + 2px ink underline, constant thickness |
| C40 button · `.btn.lg` (a composer's buttons only) | 40 (`--ctl-h-lg`) | 8 / 16 | 14 / 22 (`--lh-ctl-lg`) / 500 | as C32 button |
| C40 composer box · `.queue-compose-box` + `.queue-compose-text` | 40 at rest; the text grows to 8 lines (194), then scrolls | text 8 / 12 | 14 / 22 / 400 | the field family's 1px `--control-edge` on the box, the text borderless; hover `--faint`; focus = `--accent` edge + global outline on the box through `:has(:focus-visible)` |
| C24 static pill · `.pill`, `--meta`, `--count` (never on a button) | 24 (`.pill--ctl-h` deprecated) | 0 / 8 | 13 / 1 / 500 | no border, fill only |
| C24 inline target · `.inline-target` on links, ledger expanders, checkbox hit areas | min 24 (checkbox visual 16: `.ctl-checkbox` — `--elev` box, 1.5px `--faint` edge, `--radius-inline`; checked or mixed = `--selected-fill` with a `--selected-ink` `.ctl-checkbox-mark`; radio visual 16: `.ctl-radio` — the same box drawn round in rules of its own, checked = `--selected-fill` with an inset `--elev` ring drawing the dot) | 0 | inherits size and weight / `--lh-row` 20 | no border; global focus outline |

- Row mapping: a 40 `.tbl` row holds a 24 target (7.5 + 24 + 7.5 + 1) or a 32 control through the control-cell rule. Card-head, `.control-row` and the overlay head are min 48. A card-foot is 40. A 32 compact row holds no control and no target.
- A new 32 class joins the `.tbl` control-cell `:has` list, the 32 floor in `test/styles.shared-atoms.unit.test.ts` and the controls selectors in `test/model-config.card-ends.e2e.test.ts` in the change that creates it.
- `.inline-target` is opt-in, never a global link rule: prose links sit under WCAG 2.5.8's inline exception. It is middle-aligned, so a 24 box keeps a 40 row and its text on the line.
- A control that centres its text by flex takes a `--lh-*` token, never a type-scale ratio, including one on the same element: the engine floors the half-leading to a whole pixel, so a fractional line box (`.fs-meta` 13 × 1.4) puts an odd-height face 0.59 off the centre line.
- A checkbox label in a block group (the Task results Record scope) is `.inline-target` inside a flex row: a flex item has no line box, so the 24 target keeps the group's 4 label step.
- The 40 tier is a pane's composer only — its box and the buttons beside it, one height for both; every other control stays 32. `--lh-ctl-lg` is derived like `--lh-ctl`: 40 − 2 × 8 − 2 borders = 22.
- Regression tests: `test/ui.row-geometry.e2e.test.ts` (40 rows per control and target) · `test/ui.control-state.e2e.test.ts` (state boxes, resting edge, the control row, the 40 tier, the radio).

### 7.16 State invariance · control rows

- No state changes a control's border-box or a sibling's position (hover, focus-visible, pressed/selected/active, disabled, loading, open):
  - border width is constant across states
  - focus is an outline (offset 2, or −2 inset where the parent clips)
  - one weight per atom in every state
  - no state-conditional content inside an inline-sized box; block-width menu rows are exempt
  - hover and focus never unclamp truncated text (§5.3 clamp stands)
- **O1 law** (§12.3): a bar (search, filter, toolbar, pagination) draws no border on its controls; a border belongs only to form inputs, checkbox marks and the card edge.
- The resting edge (`--control-edge`, 3:1 or more against every surface it sits on) applies to the secondary button, the selected `.seg` thumb and the form-field family, and to nothing else:
  - a selected toggle's non-color cue is its edge, thumb or ✓ glyph — never a fill inversion
  - `.field`, `.field-select` and `.field-affix` rest on it; hover lifts it to `--faint`, and focus paints it `--accent` plus the global outline
- A control row has one tier height, every item centered on one line, and role gaps: `--gap-control` 8 between controls, `--gap-control-group` 16 between groups, `--gap-label-inline` 4 from a label to its group.
  - `.control-row` ships the card-head geometry at an 8 block inset (padding 8 / 16 · min-height 48 · gap 8 row / 12 column — the 12 is deprecated for `--gap-control-group` — no rule below): one line of 32 controls is the card-head's 48, and a wrapped row keeps 8 above its first line and below its last. Where the row is the card's head, `.card-head` is the class. Its direct children are groups.
  - A label and its group wrap as one unit; a badge never height-matches a control; a text target is 24 or taller (`.inline-target`).
  - Trailing meta whose text follows a filter (the Documents count) ends the control row on an auto start margin; every control before it has a fixed width, so its length never resizes a control; it wraps inside as one right-aligned unit, and a count of 0 prints nothing (the empty state says it).
  - Content a mode swaps inside a group (the Documents stage chips and the "All stages while searching" note) shares one cell, both always laid out and the idle one hidden, so the mode never resizes the group or reflows the row; the chips keep their last counts through a search response that carries none.
  - A trigger whose label gains a count (the Task results Filters trigger) lays its label over a hidden twin at the highest count in one cell, end-aligned, so a count appearing never moves the head; the count covers only the filters set inside its popover.
- An overlay head is 48; its title's first line centers on its 32 close button within 1px (§7.8).

---

## 8. Motion — Restrained Live Micro-interactions

- **No ambient loop** — a status mark never blinks or pulses (§12.9).
- **Loading marks** (they run only while loading; every one requires the reduced-motion gate, §8.4):
  - skeleton pulse 1.4s ease-in-out — only through a class in a screen `<style>` (an inline `animation` is forbidden because the reduce block cannot override it): `.skel-pulse-c` (cost).
  - spinner: `.ga-spin` 0.9s (dashboard) · `.doc-action-spinner` 900ms (clauded-docs) · `.i-act-spin` 0.7s (improvement) · `RefreshButton` · `LoadingPlaceholder` icon `motion-safe:animate-spin` (Tailwind 1s).
  - static skeleton: `SkeletonRows` — no animation (§3.3).
  - A new loading mark uses the `LoadingPlaceholder` (region) · `SkeletonRows` (table) atoms. Never add a screen-local skeleton keyframe.

### 8.1 Motion hierarchy

- **primary — overlay entry** (no exit motion — it closes at once):
  - drawer: `detailDrawerSlide` translateX 100%→0, 240ms `cubic-bezier(0.16, 1, 0.3, 1)`.
  - fullscreen: `detailFade` opacity, 180ms ease-out · confirm: `detailPop` opacity + scale 0.97→1, 180ms ease-out.
  - alert-card: `detailFade` 150ms `cubic-bezier(0.2, 0, 0, 1)` (effects-fast).
- **secondary — hover depth · state**: `border-color` + `box-shadow` (+ `background`) 120ms — `.btn` · `.field` · the screen rows `.doc-row` · `.outcome-row` (background) · the improvement tile `.i-tile-hover` (box-shadow, no transform lift). Tailwind utilities take `motion-safe:` + `duration-[120ms]`. The image viewer's zoom by a button, a key, a double-click or a double tap: `transform` 120ms; the wheel, a drag and a pinch follow the hand at once.
- **ambient**: none.
- **instant** (no transition): disclosure chevron rotation · checkbox toggle (`.ctl-checkbox`) · Recharts `Tooltip` following (`isAnimationActive={false}`, the same as the series).

### 8.2 Data-change signal

- A data change is never animated — the new value re-renders in place. There is no list reorder transition or sparkline draw either.

### 8.3 Timing standard

- hover/state-change 120ms · alert entry 150ms · fullscreen/confirm entry 180ms · drawer entry 240ms · skeleton 1.4s · spinner 0.7–1s.
- `animation: infinite` on an informational element is forbidden except for a loading mark.
- A toast has no entry motion. A screen banner inherits the AlertCard entry (150ms) — no screen-local entry keyframe.
- The 150ms of the dev-only `.twk-panel` thumb · toggle is outside product chrome (§3.5) and has the reduce gate.

### 8.4 prefers-reduced-motion contract (required)

- Every motion has the `@media (prefers-reduced-motion: reduce)` gate. What reduce covers:
  - `base.css` (in file order): `.queue-viewer-figure > img.is-eased` transition removed · the entry of the 3 `DetailSurface` variants (the `.detail-panel` of `.detail-drawer` · `.detail-fullscreen` · `.detail-confirm`) `animation-duration: 0.01ms !important` · `.alert-card` animation stopped · `.btn` transition removed · `.field` · `.field-affix` transition removed.
  - per-screen `<style>`: `.ga-spin` · `.skel-pulse-c` · `.outcome-row` · `.doc-action-spinner` · `.doc-row` · `.tbl.doc-ledger-busy` · `.i-act-spin` (`animation-duration: 0.01ms`) · `.i-tile-hover` · architecture nodes · dev-only `.twk-seg-thumb` · `.twk-toggle` (`__TWEAKS_STYLE`).
  - Tailwind utilities: the `motion-safe:` prefix is the gate (`animate-spin` · `transition-colors` · `transition-opacity`).
- **finder** (allowed hits only on the merged tree):
  - CSS: `grep -rnE "@keyframes|animation *:|transition *:|translateY" public/src public/styles` — every hit must have a reduce block for the same selector. Allowed hits: the rules covered by reduce above and their keyframes · static `translateY(-50%)` ×2 · comments.
  - Tailwind (a utility with no gate prefix): `grep -rnE "(^|[^:a-z_-])(transition|transition-[a-z]+|animate-[a-z]+)([^a-z_:-]|$)" public/src` — allowed hits: comments and prose strings only.
  - Outside grep: the Recharts `Tooltip` default `isAnimationActive` (wrapper `transition: transform 400ms`) — check by eye that every `<Tooltip>` carries `isAnimationActive={false}`.

---

## 9. Accessibility & Performance Guardrails

### 9.1 WCAG (verifiable items)

- Body text ≥ **4.5:1** · large-text (≥ 18.66px bold · ≥ 24px) ≥ 3:1 · UI and glyphs ≥ 3:1 · AAA (7:1) recommended. On every surface (`--elev-2` included) — §4.1 table. `cat-2` / `cat-4` are never a text colour.
- Text on a transparent surface is judged on the rendered composite (glass + the real background), measured over the least favourable background · scrim `rgb(var(--elev) / ≥0.85)`.
- **hit target**: minimum height of an interactive atom `--ctl-min-h` 32px. Absolute floor = WCAG 2.2 §2.5.8 24×24 (`.pill--interactive` min-width 24 · drawer head buttons at ≤ 640px ≥ 24).
  - **Phone (≤ 640px)**: a tap target is 44 = `--ctl-min-h` + two `--space-1_5`. Every icon button, a segmented choice, a menu's item and the navigation's rows are 44 boxes; a stat label's ⓘ keeps its one-line box and takes the 44 through its hit area, on both axes.
  - A 44 icon button never changes the height of the line that holds it: in a card head, a card bar (a bulk-action bar included), a toolbar row, a filter bar, a pagination row, a drawer head or foot and a stacked table row it overhangs the line's own padding by the 12 it grew. A plain table row with a row-menu glyph is the one line that grows (40 → 52), so the targets of two neighbouring rows never overlap.
- **Touch**: every control (`a` · `button` · `input` · `select` · `textarea` · `label` · `summary` · the control roles · a focusable `tabindex`) is `touch-action: manipulation` → a press acts at once, the page still pans and pinches. The press flash is `--tint-select` (`-webkit-tap-highlight-color` on `html`). A drawer's `.detail-body` is `overscroll-behavior: contain`. The sign-in page carries the same two rules in its own sheet.
- **Typed text on a phone (≤ 640px)**: `.field` · `.bar-search-field` · `.queue-compose-text` take `--fs-title` 16 — iOS zooms the page in on a focused field under 16 and leaves it zoomed; the line box and the 32 height stay. Sign-in page included.
  - A machine string field (a custom model id, the agent name that confirms a delete) is typed as written: `autoComplete="off"` · `autoCapitalize="none"` · `autoCorrect="off"` · `spellCheck={false}`.
  - `BarSearch`: `autoComplete="off"` · `spellCheck={false}` · `enterKeyHint="search"` (the list filters as the text changes).
- **Browser bars**: `<meta name="theme-color">` = `--surface` as hex (`#0c0a09`) on `index.html` and `sign-in.html`.
- **One focus rule**: the ring shows iff `:focus-visible` matches, operable or not = `outline` `--focus-ring-width` solid `--focus-ring` + `--focus-ring-offset`. No box-shadow ring.
  - Programmatic focus follows the input that caused it: after a keyboard action it rings, after a mouse click it does not (route h1 · Retry hand-off). No marker attribute forces a ring; no `[tabindex="-1"]:focus { outline: none }` override.
  - First load moves no focus (`app.jsx` → `focusedRoute` guard).
  - A `.seg` button takes an inset ring (`outline-offset` = −`--focus-ring-width`) · `.field-affix` outlines its wrapper through `:has(:focus-visible)` · `outline: none` only where a replacement indicator exists.
  - Panel ring: a panel over a scrim (drawer · fullscreen · confirm) rings inset, on its own fill; a floating panel with no scrim (popover) keeps the outer 2px gap ring.
    - Why: an outer ring on a scrim-backed panel lands on the scrim or off the viewport edge.
    - Pinned: `app.focus-ring.e2e` — every surface ≥3:1 against the colours under its ring.
- skip link = the first Tab stop → `#main-content`.
- An ⓘ definition is a button + `aria-describedby`, never hover-only. A tone glyph is aria-hidden, its word sr-only (`StatusDot` · nav badge).
- Keyboard: an overlay has a focus trap + return to the trigger (§7.8) · table rows and chips use the roving focus helpers (`getRovingIndex` · `getRowFocusProps`).

### 9.2 backdrop-filter performance budget

- **Product surfaces: no backdrop-filter** — the overlay scrim is solid (§12.9). The budget below binds only the dev-only tweaks panel (§3.5).
- blur radius ≤ 12px · ≤ 2 per viewport · never on a scrolling list item.
- Each backdrop-filter = a new GPU compositing layer + a repaint on every scroll → never on a persistent surface.

### 9.3 prefers-reduced-transparency contract

- Product overlays are solid only; a glass declaration (dev-only `.twk-panel`) keeps a solid reduced-transparency fallback.

```css
.detail-overlay { background: rgba(0,0,0,0.42); }   /* solid — no glass layer on product overlays */
```

---

## 10. Consistency Checklist

Every monitor design or implementation task satisfies the items below.

**Tokens**
- [ ] No new hue — a new colour is a kind A triplet derived from warm-stone, with alpha composed at the point of use. A token change updates `tokens.css` and the §3 blocks in the same change.
- [ ] Spacing uses only the `--gap-*` role tokens and role keys (§12.1) — no ladder step, numeric Tailwind spacing or px literal in a screen.
- [ ] font-size is `--fs-*` only (no px literal) · radius uses the role tokens · shadow is `--shadow-*` only (nothing hardcoded; only the allowed hits of the §3.4 finder).

**Type · copy**
- [ ] Rendered text ≥ 13px (the map default view and the tweaks panel included) · six steps (§12.2) · numbers are sans tnum, mono is for machine strings only · sentence case · no italics · a unit is one step below its value.
- [ ] copy caps: card title ≤ 24 · header meta ≤ 32 · a stat label wraps (never truncates) · stat context 1 line · footnote ≤ 90 (1 per card). An explanation over its cap goes in the ⓘ drawer — not a hover-only `title`.
- [ ] Data text is clamped, never rewritten. Header meta that must be read whole fits at 1.1 times its text too, and the long form is the `title` of the caller's span.

**Layout · cards**
- [ ] A card head is one 48px line, and a long explanation goes behind ⓘ · icons only through `Icon` (Lucide), bare (no circle or tile) · menus and tabs are label-only.
- [ ] O1–O5 (§12.3 · §12.1 · §12.6): bar controls have no border · filter trigger = dim axis + ink value, no colon · current page = sunken square, ink 500 · the same `--card-pad` inline column on every bar · the page header is one line, no sub-line.
- [ ] taxonomy (§12.3): information has no edge, control height or pointer · top-line numbers are a stat row (§12.8) · record detail opens in a drawer, a modal only for a destructive confirm.
- [ ] `SplitRow` is `1:1`/`2:1` · layout `equal` by default, `content` for a rail or non-peers.
- [ ] A peer row stretches only at ≥ 75% — otherwise row budget → condensed S → re-pair, never filler.
- [ ] A list takes the row budget of its S/M/L slot + a `Show all N` foot; no nested scroll inside a stretched row.

**Colour · severity**
- [ ] severity = glyph + colour + word. Tone goes on the glyph only — not on a shell, stripe, fill or border (the exceptions are exactly the §4.2 allowed exceptions and the finders' allowed-hit lists). The §4.2 finders 1 · 1b · 2 · 3 return allowed hits only.
- [ ] Accent never paints link text or the focus ring (§4.4): links are ink, the ring is `--focus-ring`; selected and current marks are ink (§12.4) · one fact, one place per view (§12.7).
- [ ] No severity element on glass/blur · `--cat-*` only for categories (charts), cat-2/4 never as text · focus is `--focus-ring` (not `--accent`).

**Glass · depth**
- [ ] No backdrop-filter on a product surface — scrim solid 0.42 · card = one hairline, no shadow or inset (§12.9); the dev-only tweaks panel is the only exception (§3.5).
- [ ] raised = border only; shadows start at raised-2 and overlay · lift comes from the luminance step.
- [ ] A glass surface has scrim + border + dark compensation + reduced-transparency fallback.

**Motion**
- [ ] No ambient loop (a status mark never blinks or pulses); loading marks run only while loading · timing hover 120 · alert 150 · fullscreen/confirm 180 · drawer 240ms.
- [ ] Every motion has the `prefers-reduced-motion: reduce` gate — a reduce block for CSS, `motion-safe:` for Tailwind utilities, no inline `animation`. The 2 §8.4 finders return allowed hits only · a Recharts `Tooltip` has `isAnimationActive={false}`.

**Accessibility · performance**
- [ ] Body text ≥ 4.5:1, UI and glyphs ≥ 3:1 — on every surface. For text on a glass/transparent surface, measure the composite contrast over the least favourable background and record it (not a token self-attestation).
- [ ] Interactive atom height ≥ `--ctl-min-h` 32, absolute floor 24×24 · one visible focus outline, ring iff `:focus-visible` (§9.1), `outline: none` only together with a replacement indicator.

**No slop**
- [ ] No dummy sections, invented statistics, lorem filler or fake SVG illustrations (an empty spot takes `EmptyState` or the layout).
- [ ] No aggressive gradients, beige/peach canvas defaults or pure-white (#fff) dark-theme text.

---

## 11. AI Model Guidelines (MCP / Codegen Consumption Rules)

- The rules for when Figma Make or an MCP-fed coding agent consumes this document. An auto-generated layout is reviewed against the §1 philosophy and the §10 checklist before it is merged.
- **Stack facts (required before generating code)**:
  - Tailwind 3.4 static build + the `public/tailwind-config.js` theme object. It is **not** Tailwind v4 `@theme` / Oxide / OKLCH → never assume `@theme` automatic tokens or `text-[var(…)]` colour parsing.
  - JSX is precompiled by esbuild — after editing a `.jsx` in `public/src`, run `npm run build:jsx` (`public/src/data/*.js` loads without a build).
    - A new `.jsx` file is added to both the `package.json` → `build:jsx` entry-point list and the `dist/` script tags in `index.html` — a file outside the list is neither built nor loaded.
  - Generate UI from the `window.UI` atoms (`Card` · `CardHead` · `SplitRow` · `DetailSurface` · `Badge` · `Table` · `StatRow` · `EmptyState` · `AgentName`).
  - Loading, error and freshness states come from atoms too: `LoadingPlaceholder` · `SkeletonRows` · `RegionFailure` · `PageErrorBanner` · `AlertCard` · `RetryButton` · `FreshnessStamp` · `RefreshButton` (§3.3).

**Non-negotiable**

- The warm-stone palette + the `tokens.css` tokens, no new hue, a new colour token is a kind A triplet.
- Type is `--fs-*` only · 13px floor · no px literal. Copy caps (title 24 · meta 32 · a stat label wraps · stat context 1 line · footnote 90); the excess goes in the ⓘ drawer.
- The `SplitRow` ratio is `1:1` / `2:1` only.
- spacing = `--gap-*` role tokens / role keys only (§12.1) · numbers sans tnum, mono only for machine strings, sentence case, no italics (§12.2) · one look per taxonomy row under the O1 law (§12.3).
- severity = glyph + colour + word, tone on the glyph only — never a shell, stripe, fill or border (only the §4.2 allowed exceptions).
- Focus is a `--focus-ring` outline (not `--accent`), ring iff `:focus-visible` · interactive atom height `--ctl-min-h`.
- Every product surface is opaque, the scrim solid, card = one hairline (§12.9).
- raised = border only · raised-2 = `--elev-2`.
- Every glass has a reduced-transparency fallback, every motion a reduced-motion gate.

**Flexible**

- dev-only glass blur (8–12px) · glass fill opacity 0.8–0.85.
- The card slot choice (S/M/L) · the `SplitRow layout` choice (basis: whether the cards are peers).
- The overlay entry easing (the effects family, no overshoot).

**Bad examples (anchors for what never to generate)**

- ✕ `.card { backdrop-filter: blur(16px); }` — a blanket blur on the persistent card grid (AP-1 · performance · smearing).
- ✕ `.alarm-row[data-tone="crit"] { background: rgb(var(--crit) / 0.12); backdrop-filter: blur(10px); }` — paints the tone on the row fill and blurs over a severity element (AP-6).
- ✕ `<span className="pill" style={{ background: 'rgb(var(--warn) / 0.15)' }}>` — paints the tone on the badge shell. Use `Badge role="status" tone="warn"`.
- ✕ `.card-sub { font-size: 12px; }` — a px literal under the floor.
- ✕ `<input className="field" type="search">` in a filter bar — a bordered bar search (O1); the bar search is sunken fill + icon (§12.3).
- ✕ `<h3 className="uppercase tracking-wider">` — an eyebrow label; sentence case (§12.2).
- ✕ `className="p-3 mb-4 gap-1.5"` in a screen — raw ladder steps; take a role key (§12.1).
- ✕ Filling an empty card with invented statistics ("99% faster") or a dummy chart (slop).

## 12. Admin-console system — Quiet Instrument

- Movement: **Quiet Instrument** — an operations panel that speaks only when the owner must act; everything else is at rest (a cockpit's dark-and-quiet principle, not a BI dashboard).
- Rule source: `agents/glass-atrium-design-designer.md` → `#### Admin-console tropes (data screens)`; §12.10 maps each area. §12 wins over §1–§11 for the clauses §12.11 lists — rewritten in place, or marked `retiring → §12.x (owning stream)` until that stream lands.

### 12.1 Spacing — role tokens only

- Ladder `--space-*`, 4px base: 4 · 8 · 12 · 16 · 24 · 32. Steps 2 and 6 only inside atoms (glyph ↔ label: 4 at 13px text, 6 at 14–15px); the one screen-facing 2 is the chart-cell gutter.
- Screens consume role tokens (§3.2a) through role keys, never a ladder step:

| Role token | Value | Applies to |
|---|---|---|
| `--gap-page` | 24 (16 ≤ 640px) | `<main>` padding, all four sides, every route |
| `--gap-header` | 16 | page header → first content row |
| `--gap-section` | 16 | between card rows; between cards in a row (`SplitRow`) |
| `--gap-group-above` / `--gap-group-below` | 32 / 12 | a titled page-level group heading ("Instrumentation") |
| `--card-pad` | 16 | card body padding, all sides, and the inline padding of every bar in a card |
| `--gap-block` | 16 | between sub-blocks inside one card body |
| `--gap-label` | 8 | sub-block label → its content; form field label → control |
| `--gap-label-inline` | 4 | inline label → value on one line |
| `--gap-stack` | 4 | stacked label → value (one fact) |
| `--gap-list` | 8 | stacked fact list items; button wrap gap |
| `--gap-control` / `--gap-control-group` | 8 / 16 | toolbars, header line, card-head right slot: inside a group / between groups |
| `--gap-chart-cell` | 2 | between cells of a heat grid or a swatch strip; nothing else |

- Role keys (`public/tailwind-config.js`): padding `page`, `card-pad`; gap, margin and space every other role by name (`gap-control`, `space-y-section`, `mb-label`); no key is named `card`.
- Atom-owned padding, no inset role:
  - table cells → the cell atom; indented detail lines → the span cell's detail kind;
  - toolbars and captions → the `Table` caption slot and the `Card` bar slot; tiles and boxes → `Card` body blocks, rows or the stat row;
  - in-body divider blocks → the `Card` foot when the block ends its card, else a `Stack` block on `--gap-block` with its rule dropped;
  - rendered document bodies → exempt.
- **One inline column per side** (O4):
  - Every bar in a card — card head, filter bar, toolbar, table header, pagination, card foot — uses `--card-pad` inline, equal to the table's first/last cell padding.
  - Left column: search fill, result count, header labels, cell text, page range. Right column: reset, row actions, last pagination control.
  - A control's box sits on the column, its hover box too — no negative-margin overhang; a column-header sort control has zero inline padding.
  - Block padding = the gap above and below the tallest control: a bar holding a 32 control is 48 (8 + 32 + 8); bar height is never set by hand.
- Rows: height from `--row-h` 40 / `--row-h-2` 56; rows never add margin on top. Table cells: inline 12 interior, `--card-pad` on the first and last cell — 0 on a nested table (§12.6).
- Layout primitives own spacing: `Stack({ gap })` and `Cluster({ gap })` take a role name, never a number.
- Lint (static test over `screens/*.jsx`): fails on numeric spacing utilities, px or inline spacing, a role key outside its family, the W1-T3 names, and spacing or type in a screen `<style>` (grid templates allowed).

### 12.2 Type — six steps, one family for prose and numbers

| Step | Size / weight / line-height | Element kind |
|---|---|---|
| `--fs-display` | 24 / 600 / 32px | page h1 only |
| `--fs-stat` | 20 / 600 / 1.3 | one value per stat in a stat row; the lead number of a card |
| `--fs-title` | 16 / 600 / 1.4 | card title, drawer title, drawer section title |
| `--fs-body` | 15 / 400 / 1.5 (prose 1.6) | row primary text, prose, field values |
| `--fs-control` | 14 / 500 / 18px | buttons, triggers, segments, tabs, inputs, table cells |
| `--fs-meta` | 13 / 400 (labels 500) / 1.4 | labels, `th`, captions, card sub, badges, axis ticks |

- `.hero-stat` 30 is deprecated: no big-number tiles (§12.8).
- Value:unit — the unit sits beside the value one step down in faint ink (20 ↔ 13; 15 ↔ 13).
- **Family rule**:
  - Sans (Pretendard, `tnum` on) for all prose, labels and all numbers — counts, money, percentages, durations, dates in prose, pagination ranges.
  - Mono (JetBrains Mono) only for machine strings — text a program wrote that a person copies or matches character by character: id (`#43913`) · hash (`1a251d81`) · path · config key · config pattern · command line or CLI flag · model id · version stamp.
    - Drawn only through `ui.jsx` → `MachineString`; no screen sets `font-mono`.
    - Block form (`isBlock`) for multi-line machine text (a patch, a payload): a `pre` in the `.prose-pre` face (one selector list), on `--sunken`, `--space-2` × `--space-3`, `--radius-control`, wrapping kept.
  - A label, a subtitle, a stat caption, a page range or a whole field grid is never mono.
- **Case rule**: sentence case everywhere — page title, card title, section label, `th`, field label; no uppercase + letter-spacing eyebrow labels.
- **No italics**: a low-sample rate shows `(n=12)` in faint ink; an unknown agent shows its label in dim ink. Rendered document and markdown bodies keep the author's emphasis.
- **Colour hierarchy** (three per block at most): `ink` value / title · `dim` label and secondary prose · `faint` tertiary (units, timestamps, footnotes).
- Weights 400 · 500 · 600 only; a state change never changes weight (pagination current page excepted, §12.6).
- **Density** comes from row height only: the compact toggle (`data-density`) swaps `--row-h` 40 → `--row-h-compact` 32; type sizes hold.
- **Axis precision**: every tick on one chart axis shares one precision, picked from the axis's own range — the money-column rule applied to a tick set, so `$0` never sits beside `$50.00` and `99%` never beside `99.5%`.
  - Money: whole dollars at an axis max of $100 or more, else cents (`cost.jsx` → `getUsdAxisFormatter`); tokens: one unit and 0 or 1 decimal per axis (`getTokenAxisFormatter`); percent: `formatPct(value, fixedDigits)`.
  - A lone value outside an axis — a tooltip, a readout, a stat — keeps its lone form (`formatUsdCompact`, `formatTokenCompact`, `formatPct(value)`).

### 12.3 Component taxonomy — one look each

- **Law** (O1):
  - An interactive thing shows a resting affordance: a fill, a quiet label + chevron, or link text.
  - A border belongs only to form inputs (text field, select, textarea), checkbox/radio marks and the card edge.
  - An information thing never has an edge, a control height or a pointer cursor.

| Component | Is | Look |
|---|---|---|
| Button — primary | the one commit action in a surface (Save, Approve) | ink fill, surface text, h32, radius 6, 14/500 |
| Button — secondary | any other in-page action outside a bar (Show all) | elev fill + 1px `--control-edge`, h32, radius 6, 14/500 — fill + border is an open decision |
| Button — quiet | an action inside a bar or header line whose act needs its word (Turn off, Show all) | no edge or fill at rest, dim text + icon, sunken fill on hover |
| Button — icon | a familiar act inside a bar or header line (Refresh, Previous / Next, Reset filters, Clear selection, ⓘ, close) | the glyph alone, 16 in a 32 square, no edge or fill at rest; named by `aria-label` and `title`; selection-tint fill on hover (§7.4) |
| Link | navigation to another page or document ("Task results →") | ink text, trailing →, underline on hover, no box, inline height |
| Inline link | a document reference inside body text (`ProseText`, §7.13) | `a.prose-link`: ink text, always underlined (1 px, offset 0.2em; 2 px on hover), no arrow — the underline is its non-colour cue |
| Search (bar) | free-text filter in a filter bar or card head | sunken fill + leading search icon, no border, h32, radius 6; focus ring on focus |
| Filter trigger | one filter axis on a bar (Show, Audience, Agent, Result, Sort) | quiet: axis label 14/500 dim + value ink + down chevron (never turns; the fold chevron is `DisclosureChevron`), no colon; sunken fill on hover and while open; option list = menu with ✓ on the chosen value(s) |
| Segmented control | a page-wide window (range 7d/30d/90d) — not a list filter | sunken track, no outer edge, h32, items 14/500 dim; selected = raised thumb + 1px `--control-edge` + ink text |
| Tab | switch between distinct views (Operator / Instrumentation; drawer sections) | label only, 14/500 dim; selected ink + 2px ink underline; no box, no icon; below the page header |
| Form input / select | a field in a form (model-config, doc editor) | elev fill, 1px `--control-edge`, h32, radius 6, sans 14 value; label above |
| Badge | a count on a nav item; a removable filter chip; on the Queue, what waits, a fact, what did not arrive | fill only, no border, h20 — never height-matched to a control: quiet = sunken, radius 4, 13/500 dim; filled (§7.3) = solid ink · tag tint · warn tint, 13/600, ink or surface text, a word at radius 4, a count round |
| Count | a quantity in prose or a row | plain sans tnum number in ink; never boxed |
| Status | state of a thing (Done, Down, Healthy) | glyph + word inline, tone on the glyph only, no container |
| Status pill | the state of the record a drawer or page shows | one, beside its title only — never in a table cell |
| Attribute | a non-interactive tag ("est. rate", "html", "Requires setup") | plain 13 dim text, ⓘ when it needs a reason |
| Read-only value | a setting that cannot change here ("CLI default") | plain text value — never a disabled bordered field |

- Retire: the `.pill` border, `.pill--ctl-h`, the Filters popover, `Badge role="count"` in prose, `Badge role="status"` in table cells, the `.seg` outer ring, the bordered `.field` as a bar search, the `--selected-fill` inversion on toggles.
- **Filter bar**:
  - Every filter axis is a trigger on the bar showing its value; too many axes for one line → the bar wraps, never one "Filters · N" button.
  - Reset filters is an icon button (`filter-x`, `aria-label` = `title` = `Reset filters`) at the bar's end; it shows only while a filter is applied; at defaults it is hidden with its slot kept.
- **Menu**: one surface for filter triggers and row-action overflow — inset and item gaps on role tokens, ✓ on chosen values, label-only items.
- **Card head**: title 16/600 + sub 13 dim on one baseline; right slot = ⓘ icon button + at most one action (Link or quiet); never a badge beside a button at control height.
- **Page header** (O5): one title line.
  - Left: back link (drawer / detail pages), h1, status pill when the page shows one record.
  - Right end: the page's quiet controls ([segmented range] · 16 · [Refresh quiet]) and at most one primary button.
  - The right group drops to a second line only when it cannot fit beside the back link, the title's longest word and the status pill — right-aligned there too; no screen wraps the header in a row of its own.
  - No sub-line or intro sentence; a meta line carries only new facts (count, id, time).
- **Icons**: one set (Lucide); bare, never in a circle or tile — a boxed icon reads as a button, not information.
  - Menus and tabs are label-only; icons for the sidebar, status words and icon-only actions.

### 12.4 Selection, focus and accent

- Focus: the one focus rule (§9.1) — the ring shows iff `:focus-visible` matches.
- Selection is never a box or a stripe:
  - selected row = sunken fill + checked checkbox (multi-select tables); opened row (drawer open) = sunken fill + `aria-current="true"` + the drawer itself as the cue; a ledger with both states takes the `--tint-row-*` ladder (§7.5); hover stays `--sunken`;
  - nav current item = `--tint-select` + ink + 500 (§7.7); hover `--sunken` + ink;
  - selected segment / tab / current page = §12.3 and §12.6.
- Accent never paints link text or the focus ring (§4.4): links are ink, the ring is `--focus-ring`. Selected and current marks use strong ink.
- Status by colour alone is forbidden: a tone always rides a glyph + word; a bare coloured dot is never a status.

### 12.5 States — empty, loading, error

- Every list, form and control specs empty, loading, error, invalid, disabled and in-progress.
- Two empty states, one structure (§7.10): icon 20 dim · title 14/500 ink, with an ⓘ after it that holds the optional description sentence · at most one action — stacked and left-aligned on the card column (the card title's x), no border or fill:
  - **First use**: the title says what is missing, the description behind the ⓘ when it fills or the action that creates it (`No runs yet`, ⓘ `The first wiki cycle has not started.`). A window-scoped list names the thing in its title and the window in its description (`No cost events`, ⓘ `None were recorded in the last 30 days.`).
  - **No results**: the title `No results` (+ an ⓘ with the caller's sentence when it names the filters) + Reset filters (quiet, its words kept: an empty state's one action is read, not guessed from a glyph).
  - A tile's or a chart slot's own one-line reading of nothing (`No spend recorded`, `No data in range`) is a value, not an empty state, and stays one dim line.
- Loading: skeleton rows at the real row height under the real header (loading marks: §8).
- In-card error: the alarm-row geometry (§7.9) — glyph on the card column, cause and next step on the content column after it, Retry at the row end on the right card column, one hairline under it when more follows in the card; no tint, no radius.
- A card has one head in every state: title, sub and ⓘ do not change with the data — the ⓘ says what the card measures, which still holds at zero.
- Peer lanes in one card are a CSS grid with `grid-template-rows: subgrid` (header · body · foot), so headers share height and empty bodies share height; a lane header holds one line, secondary breakdowns move into the body or behind ⓘ.
- An empty card collapses to its head + its one empty state; it never keeps a stretched blank body.

### 12.6 Tables, pagination and drawers

- **Surfaces**: hairlines between rows only — no column rules, no boxed cells, no bordered sub-boxes inside a card body. Tables inside a rendered document body keep the author's markdown look.
- `th`: sentence case, 13/500 dim.
- **Group header** (`TableCell kind="group-header"`, a `role="heading"` cell): 600, 12 above and 4 below — one kind, one look on every screen.
- **Sort**: the sorted column shows an up/down arrow + `aria-sort`; other sortable columns a two-way icon; a separate "Sort" trigger only where no column carries the key.
- **Numbers**: right-aligned, sans `tnum`; a unit attaches to its number (`148,203 runs`).
- **Cells**: a status column only where status varies; an empty cell reads `None` in faint ink, never blank.
  - Exception: a cell whose group heading fixes its value for every row in that group stays visually empty, with `None` in sr-only text; a `None` that varies by row stays faint `None`.
- **Fixtures**: test and screenshot data mix long names, empty values and 1,000+ numbers.
- **Row actions**: visible on every row, two at most, the second an overflow menu (⋯); or the whole row is the click target with no action buttons. A menu's items are one control height tall, 44 on a phone (§9.1).
- **Master–detail desk**: a screen whose rows are pending owner actions (the Queue) opens the pressed row in the list's own pane, with a way back and previous / next; record detail elsewhere still opens in the drawer.
- **One selection**: on such a desk one tick per row of its rail is the whole selection — the scope of the list, the filter of the side thread and the recipients of the next send; a row is its checkbox's label, and opening, stepping or going back changes no tick.
- **Pagination** (O3): left column = the range line, sans tnum 13 dim; right column = Previous / Next icon buttons (§7.5). Page numbers, where shown: current = sunken-fill square + ink label at 500; others dim at 400; no border on any.
- **No horizontal scroll** in drawers or cards: width overflow is solved by stacking, not scrolling.
- Stacked mode: when the measured width of the table's own wrapper falls under the table's threshold, rows become stacked two-line items (primary 15 ink + meta line 13 dim), not a scrolling grid.
- **Nested ledger** (`Table isNested`): a table inside a padded card body sits on that body's column — caption, first and last cell and stacked rows take no inset of their own; interior 12, row rule and row height stay the house ones, group and clickable rows included.
- Wide matrices (agent × task type): a per-agent row listing only off-target cells; the full matrix behind a disclosure.
- No card inside a card: a disclosure is itself the card; its content goes straight into the body.
- **Record detail** opens in a right-side drawer (or the fullscreen document view); modals only confirm destructive or irreversible actions.
- Drawer = one column:
  - Facts block: 2-column `dl` — label 13/500 dim left, value 15 ink right-aligned, row 32, `--gap-list` between; an absent fact is omitted.
  - Long machine strings (paths, file lists) = vertical list, mono 13, `overflow-wrap: anywhere`.
  - Prose blocks (Summary, Concerns, Lesson): title 16/600, `--gap-label`, body 15/1.6; `--gap-block` between blocks.

### 12.7 Status and attention policy

- **One fact, one place per view.** A fact may also appear once as a cross-page pointer (nav badge).
- Cross-page attention lives in two places only: the Dashboard "Needs you" list (one row per actionable item, each a Link to its page) and the sidebar nav badge (count + glyph).
- In-page attention: the card that owns the problem shows its status (glyph + word) in its head, once.
- **Dashboard** — the "Needs you" list (§7.9 alarm row) and the Status card:
  - list sources: every firing Status-card stat (System parts · Failed or blocked · Agents · Spend today) + the install state; a firing stat shows only its figures and tone glyph — on the value, or on the context line where a warn trips there (open caveats · a failing streak, `dashboard.jsx` → `isContextTripped`) — so its sentence is the row's.
  - Task results row: the tripped line's share in words (`10% of task results failed or blocked in the last 7 days` · `12% of task results have open caveats in the last 7 days`), its count as the detail; the alarm lines stay behind the stat's ⓘ.
  - Fleet row: `N agent(s) is/are suspended` (crit, a streak as the detail) · else `N agent(s) is/are on a failing streak` (warn).
  - Spend row: the title names the figure its multiple judges — `$842 so far today` or `…, running at $3,310/day over the last 3 hours`; the detail is that figure's multiple of the 7-day average. Cost titles its own figure (§7.9 consumers).
  - Status card: one context line per stat, at a fixed height — loading, held and failed states never grow the card.
  - held line: `Last known` alone; the failed refresh rides the line's `title` and the card's ⓘ · a partly unread harness reads `Last known` or `N not read` the same way.
  - an alarm read that could not run: its stat line takes `ToneGlyph tone="unknown"` — the screen's one statement of it beside the freshness stamp; no separate notice.
  - a stat's Retry: `RetryButton isInline` in `.one-line-box`, on the context line.
- **Dashboard week panels** (Task results · Runs by hour · Spend per day): one sub-line, `{first day} – today · {n} {noun}`; a payload with no window dates states the count alone (the Status card's labels hold the window).
  - held panel: one bare line, `AlertCard surface="bare"` `Couldn't refresh.` with its inline Retry · a panel never loaded keeps the `inset` card.
- The sidebar footer status ("1 PART DOWN") and its dot retire — they repeat the nav badge.
- Freshness stamp: hidden while fresh; shown as warn text "Stale · 12m" or crit "Not updated" only when it is.
- Agreement is silence: "Matches saved", "In sync", "Healthy" on every row disappear; only deviations render (warn glyph + "Differs from saved: Sonnet 5.5").

### 12.8 Information density

- Show what the owner acts on; demote everything else to an ⓘ popover, a drawer, or delete it.
- **Stat row** (`StatRow`, `ui.jsx`) — a card's top-line numbers, never a tile per stat:
  - One card, its stats divided by vertical hairlines, each = label 13/500 dim · value `--fs-stat` + unit · one context line (period or delta).
  - The stats share one label row, one value line and one context row: a label that wraps lowers the row's value line, never only its own value; a label wraps, never truncates.
  - A label holding its counting rule's ⓘ (`CardInfo`) stays one line tall: the trigger sits in a box one label line tall, its 24 target (44 on a phone, §9.1) a hit area that adds no height, so every label's text shares one top.
  - Only signals that change the next action; source and as-of time sit once in the card sub-line when every stat shares them, else on the stat's context line.
  - A stat that opens a drill-down is a Link-styled value, not a button tile.
  - Detail past a stat's context line goes to the card's one ⓘ, its body `StatNotes({ stats })`: one paragraph per stat with a note, 8 apart (`--gap-list`), its label in ink, then the note — a string, or a node such as `DayTokens` to keep a window token whole. Callers: Wiki Health (`wiki.jsx` → `WikiTileBand`) · Dashboard Status (`dashboard.jsx` → `StatusCard`).
- **`ToneGlyph({ tone, label, title })`** (`ui.jsx`): the alarm-size tone mark with its screen-reader word — the alarm row's glyph in `.one-line-box.tone-glyph`, a box one text line tall (`1lh`) so the glyph centres on that line; `aria-hidden`, its word (`label`, default the tone's severity word) read first as sr-only text. Callers: a firing stat's value (`dashboard.jsx` → `StatValue` · `cost.jsx` → `SpendStatValueC`) · `HeadStatus` · Learning's held-cause lead slot (`improvement.jsx` → `HeldCauseRowsI`, `tone={null}` where no human is needed); only on the value line (`.stat-value`) does it carry a trailing `--gap-label-inline`.
- **`HeadStatus({ tone, className, children })`** (`ui.jsx`): status glyph + words at meta size — card-head sub, drawer field, row verdict — `ToneGlyph` then the words, `--fs-meta` dim, `data-role="head-status"`, top-aligned so the glyph never grows its line; `className` sets the glyph-to-words flex gap (default `gap-label-inline`). Consumers: System map `System parts` head and rows (`architecture.jsx` → `PartHealthBlockAR`) · Learning board heads (`improvement.jsx` → `HeadStatusI`, inside its mounted live region).
- Rules:
  - A display name and its id never sit together: model name only (id → `title` tooltip and drawer).
  - No percentage-of-percentage or window-arithmetic prose: one delta ("+0.2 pt") with its comparison window inside ⓘ.
  - A fraction "(182/14,318)" is dropped when the count is already shown.
  - Counting method, sampling window, lane caps, glyph legends → ⓘ (`CardInfo`) — except the System map legend, the key to the canvas, which stays on the page (§7.14).
    - The same holds for a sentence that only says what a section, a column or a control's choices mean (the Pattern ledger's `Live`, `Inert` and `×N`; how the model families of the Models page differ): it is the same in every state, so it sits in the card's ⓘ as `label — sentence`, never as a line or a footnote on the face.
    - Sentences that stay on the face: a reading of this window's data (`Cycles ran on 5 of the 7 days.`), what an act will do before it is taken (a merge proposal, a turn-off, a delete), a degraded or failed state, and the steps of a setup flow. An empty state's description is not one of them: it sits behind the state's ⓘ (§7.10 · §12.5).
  - A source repeated per row ("Read from daemon-config.json" ×6) → once in the card foot.
  - One-row summary rails that re-group the table beside them are removed.
- **Charts**: only a pattern one number cannot show, typed by the question (trend, comparison, composition, distribution); a sparkline draws a real series or is removed.
  - A bar (`Bar`, `BulletBar`) marks a position and draws no number: the number is the stat's own value in the stat's own form (`91.3%`), never a second `0.91` beside the bar; its `aria-label` names the value.
  - A bar's box: `BulletBar` is one meta line tall, its track centred; `Bar` takes that box on a stat's context line (`.stat-context > .bar-line`) → two stats' bars share one centre line, while a `.tbl-bar-cell` keeps its bar band ≤ 8 (§7.5).
- **Precision**: only the digits the decision needs (`71%`, `3.1%`) — never `0.7123`.

### 12.9 Surfaces

- No blink or pulse on a status mark; loading marks follow §8.
- Surfaces are flat: no gradient, glow, glass or blur; the overlay scrim is solid `rgb(0 0 0 / 0.42)`.
- A card is one hairline border on the page ground — no shadow, no inset highlight; shadows only on floating layers (popover, dialog, toast, scrolled table header).
- Inside a master list, a category row may take the page ground: `.queue-band` — 32 (`--row-h-compact`), `--surface`, a hairline above and below edge to edge, 13 / 600 dim, its count a tag count badge 6 after the label, on the card's inset.

### 12.10 Admin-console map

| SoT area | Lands in |
|---|---|
| O1 bordered bar controls | §12.3 Law, Search, Filter trigger, Badge, Segmented |
| O2 filter name in its value | §12.3 Filter trigger |
| O3 current-page chip | §12.6 Pagination |
| O4 inline padding drift | §12.1 One inline column per side |
| O5 page actions under the title | §12.3 Page header |
| Borders and surfaces | §12.3 Law · §12.5 in-card error · §12.6 Surfaces · §12.9 |
| Filters | §12.3 Filter bar |
| Tables and pagination | §12.3 Status pill · §12.4 colour alone · §12.5 · §12.6 |
| Layout and navigation | §12.1 · §12.3 Page header, Icons (bare, label-only) · §12.6 Record detail · §12.8 Stat row |
| Type and density | §12.2 Density |
| Motion and data visualization | §12.8 Charts, Precision · §12.9 no blink or pulse |
| Color, type and decoration | §12.2 No italics, Case · §12.3 Icons (bare) · §12.4 Accent · §12.9 flat surfaces |

### 12.11 Superseded clauses (rewritten in place)

- §5.2 page header sub-line "`--fs-meta` mono `--faint` uppercase" → no sub-line (§12.3).
- §6.3 backdrop-filter allow-list (smoke glass scrim) → solid scrim (§12.9); §3.5 tweaks-panel glass stays a dev-only carve-out.
- §7.1 dark `.card` raised shadow + inset highlight → one hairline.
- §7.3 `.pill--ctl-h` height-match variant and the `.pill` border → retired.
- §7.6 segmented `--selected-fill` inversion and outer ring → thumb + edge, no ring.
- §7.10 `.placeholder` dashed empty state → §12.5 two empty states.
- §7.11 spacing grid → §12.1 role tokens.
- §7.12 Popover as a filter container → §12.3 Filter bar (Popover stays for ⓘ).
- Principle 7 and §8 `.live-dot` ambient loop + §7.7 sidebar `.live-dot` → no ambient loop.

### 12.12 Contrast (measured, WCAG 2.2)

- ink on elev-2 15.46 · ink on elev 16.74 · dim on elev 11.74 / sunken 12.29 · faint on elev 6.29 / sunken 6.59 / elev-2 5.81 · `--control-edge` on elev-2 3.37 / sunken 3.82 / elev 3.65 · accent on elev-2 6.35 · focus ring on surface 7.77.
- A sunken fill on elev is 1.05:1 — never a cue alone:
  - bar search → the faint search icon (≥ 6.59:1); filter trigger → the faint chevron (≥ 6.29:1) + dim label;
  - selected row → the checked checkbox; current page → ink label at 500 vs dim at 400.
- Every selected state also carries a non-colour cue (edge, ✓ glyph, checkbox or weight).
- Tints (composited on `--elev`): ink on `--tint-select` 13.47 · dim 9.44 · ink on `--tint-fill` 12.64 · dim 8.87 · faint 4.75 · ink on `--tint-warn` 11.74 · surface on ink (solid badge) 18.92. A tinted shell holds no faint text.
- Heat ramp and row-state ladder (composited on `--elev`): `--heat-1` 3.25, each step ≥ 1.44 over the one below · lowest row-state pairs (`--tint-row-3`) empty pip 3.06 · faint 5.28 · crit glyph 5.31 — full tables §4.1.
- Regression: `test/tokens.contrast.unit.test.ts` (base-look pairs on every surface, ring on surface, the tints and badge fills on every ground they stand on, `--data`, the heat ramp, the row-state ladder).

### 12.13 View state in the address

- **What goes in**: what the person typed or picked on that screen — filters, search text, sort, the selected tab, the time range and the page number — as a query after the screen id: `#outcomes?q=timeout&result=fail&page=3`. Never a token or server data. A record id an older link carries (`doc`, `item`, `to`) stays where it is; the helper does not write it.
- **One helper** (`window.UI.getViewState` · `setViewState` · `watchViewState` · `getViewHash`): a screen declares its keys once, each a choice from an allowed set, a whole number in a range or free text up to 200 characters.
- **Defaults are omitted**: a key at its default leaves the address, so an untouched screen stays a bare `#screen` and Reset filters clears the query.
- **Reading never fails**: an unknown key, a value outside the allowed set or range and text that does not decode all read as the default. Values are written with `encodeURIComponent`.
- **Replace, never push**: every view-state write — a keystroke in a search field, a filter, sort, tab or range pick, a page step — replaces the current history entry; none adds one. Moving to another screen drops the previous screen's query.
- **The address leads**: Back, Forward and a hand edit (`hashchange`) update the screen's state. The page number counts from 1 and returns to 1 when a filter changes.
- **Keys**: `days` (Task results, Cost, Agents, Wiki run table) · `q` (Task results, Documents) · `sort` (Task results, Agents) · `page`, `agent`, `task_type`, `result`, `confidence`, `metric_pass`, `review_flag`, `attribution_source`, `scope` (Task results) · `view` (Learning) · `show`, `audience` (Documents) · `profile` (Queue).
- Regression: `test/ui.view-state.client.unit.test.ts` · `test/screens.view-state.client.test.ts`.

---

### Research references (synthesized)

- Axess Lab — *Glassmorphism Meets Accessibility* (blur-on-dynamic-bg · 4.5:1 failure · reduced-transparency fallback).
- Microsoft Learn (Fluent) — *Materials in Windows apps* (Acrylic transient / Mica opaque / Solid persistent — the basis for §6.3).
- Create with Swift — *Legibility & contrast in visionOS*.
- Infinum — *iOS 26 Liquid Glass* (1.5:1 measured · severity desaturation warning).
- Orizon — *Glassmorphism in 2026* ("never body text on raw glass" · ≤ 2 blur layers).
- Design Systems Surf · Atlassian Elevation · Muzli (dark uses a surface color step instead of a shadow · 4-level elevation).
- Matuzo — *prefers-reduced-transparency* (fallback pattern).
- Smashing — *UX for Real-Time Dashboards* (≤ 5 focal/zone).
- Feature-Sliced Design — *Design Token Architecture* (primitive → semantic → component).
- Payload 3 admin · Strapi 5 content manager · PatternFly card sizing (Quiet Ledger referent · S/M/L slot).
- Atrium (architecture) — glass-roofed central void · diffuse top-light · layered galleries (the basis for the movement).
