# Changelog

All notable changes to Glass Atrium are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use
[Semantic Versioning](https://semver.org/). Each release is a `v*` tag; the
release workflow publishes its `manifest.json` and hashed bundle.

Add a line under `[Unreleased]` in any pull request with a user-facing change.
Entries for releases before this file existed are short summaries of the git
history; `git log <previous-tag>..<tag>` has the full list.

## [Unreleased]

### Added

- Queue sessions can attach images to a report or decision, shown in the viewer
  with a download control.
- Session names are compared by a confusable-safe name key; look-alike and
  reserved names are refused, and the queue page marks session-name statements
  as unverified.
- Release assets carry a signed GitHub build-provenance attestation; check one
  with `gh attestation verify` (see SECURITY.md).

### Changed

- The monitor fits a phone screen on every page, not only Queue: under 640px
  wide each page lays out at the device width, the sidebar becomes a menu in
  a top line, and wide tables scroll sideways. Desktop and tablet layouts are
  unchanged.
- Browser tests open every page through one instrumented helper that reports
  pending requests on a timeout.
- The `ci-pass` gate logs every needed job's result on each run.
- The monitor UI loads nothing from the internet: Tailwind is precompiled to a
  committed stylesheet (`npm run build:css`), and its libraries and fonts are
  served from repository copies of their npm packages (`npm run vendor:assets`).
- Monitor pages carry less text and fewer controls: counts shown twice, hint
  lines under cards and empty states, the automatic-resume record button at the
  foot of Queue's Sessions, and single-key shortcuts with their key list are
  gone. Enter on a list row, Cmd/Ctrl+Enter to send, Esc and the arrow keys
  stay. System map's open control is an icon button with an accessible label.

### Fixed

- `scripts/generate-manifest.sh` writes the manifest again on Linux once the
  tracked set outgrows a single 128 KiB command-line argument.
- Subagent budget, stall and no-progress warnings, and the untrusted tool-output
  notes, now reach the agent as hook context instead of only the debug log.
- The context, spawn-cost, spawn-budget, raw-store, egress, edit-syntax,
  worktree-lock, large-diff and output warnings now reach the agent as hook
  context too.
- The verification-gate, scope-drift, prompt-scan, secrets-file, commit-guard
  live-child and delegation envelope warnings now reach the agent as hook
  context too.
- The monitor logs an error when the database ends an idle pooled connection;
  before, it showed up only in debug output.
- The self-improvement cycle exits 9 with a named error when `daemon-config.json`
  is not valid JSON, its `cycle_max_budget_usd` is rejected, or a per-call budget
  is not an amount, instead of running without the cycle budget or stopping
  mid-cycle.
- Wiki compile timing in `wiki-metrics.sh` works with GNU `date` as well as BSD
  `date`.
- The monitor's full-screen viewer covers the whole window; a 12px band of the
  page no longer shows above it. An untagged Queue row no longer leaves an empty
  tag column, touch screens keep their native scrollbar on the sign-in page,
  phone tap targets of segmented choices reach 44px, and a cut remote-device
  label opens in full on a press.

## [1.0.5] - 2026-11-27

### Changed

- Phone views state that unmarked names are unchecked.
- Shared regex and single-pass refactors in the wiki and cost code.

### Fixed

- A drilled daemon's held runs are stamped only from a settled read.
- The release manifest check reads the runner's own temp directory.

## [1.0.4] - 2026-11-06

### Changed

- The always-loaded startup rule set is restated as 69,405 UTF-16 units.
- Report agents may write repository-owned docs.

### Fixed

- Meaning conflicts across the agent bodies were resolved.
- The document check folds case and no longer runs repository-local git config.

## [1.0.3] - 2026-11-05

### Added

- `ga-trash-purge.sh` deletes one named entry from the home Trash.

### Changed

- The orchestrator may make tiny direct edits outside delegated kinds.
- The Korean, English, Japanese and Chinese READMEs were synced.

### Fixed

- Prune, uninstall, doctor and the consent gate descend a symlinked target home.

## [1.0.2] - 2026-10-25

### Added

- A doctor check that detects missed daemon cycles.
- A reviewer catch-rate runner and corpus.

### Changed

- Quality-gate and deploy-safety detail moved into on-demand references.

## [1.0.1] - 2026-10-22

### Added

- Review and Documents rows on the Models & budgets screen, and new models in
  the pricing table.
- A naming ratchet over finding titles.

### Changed

- Many test-suite and shell-robustness fixes (617 commits since 1.0.0).

## [1.0.0] - 2026-07-03

- First public release.

[Unreleased]: https://github.com/bettep-dev/glass-atrium/compare/v1.0.5...HEAD
[1.0.5]: https://github.com/bettep-dev/glass-atrium/compare/v1.0.4...v1.0.5
[1.0.4]: https://github.com/bettep-dev/glass-atrium/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/bettep-dev/glass-atrium/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/bettep-dev/glass-atrium/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/bettep-dev/glass-atrium/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/bettep-dev/glass-atrium/releases/tag/v1.0.0
