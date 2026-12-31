# shellcheck shell=bash
# shellcheck disable=SC2034  # ga_init_env assigns the shared readonly globals (GA_ROOT/TARGET_HOME/MANIFEST/EXPECTED_HOOK_BINDINGS/...) consumed by sibling ga-*.sh domains after sourcing — unused within this producer file when linted standalone
# Glass Atrium — environment init, logging, and OS-portable stat/util primitives (foundation domain). Sourced in-process by lib/ga-core.sh; no file-scope strict mode / traps (owned by the entry point).

# The shared path guard every engine delete site gates on; scripts/lib holds the one copy for all trees.
# Loud-fail guard: printf (log is defined below) + `return 1`, so the loader's own source guard fires too.
# shellcheck source=scripts/lib/path-guard.sh
source "${BASH_SOURCE[0]%/*}/../scripts/lib/path-guard.sh" || {
  printf "%s\n" "FATAL: cannot source the shared path guard: ${BASH_SOURCE[0]%/*}/../scripts/lib/path-guard.sh" >&2
  return 1
}

# The interpreter resolver for the starts that import psycopg or PyYAML (ga_python_bin); the same one
# copy the hooks, the daemons and lib/ga-deps.sh read.
# shellcheck source=scripts/lib/ga-python.sh
source "${BASH_SOURCE[0]%/*}/../scripts/lib/ga-python.sh" || {
  printf "%s\n" "FATAL: cannot source the interpreter resolver: ${BASH_SOURCE[0]%/*}/../scripts/lib/ga-python.sh" >&2
  return 1
}

# [1] idempotency sentinel + ga_init_env
# The ONLY function that runs `readonly`. Assigns ALL shared constants + run-mode flag DEFAULTS (flags stay
# plain/non-readonly so the caller's parse_args can set them). Idempotent: a second call (re-source /
# double-init) is a clean no-op so a `set -e` `readonly` re-assign can never fire twice.
# GA_ROOT contract: ga_init_env "<resolved_ga_root>" [<target_home_override>]. $1 is the authoritative
# GA_ROOT (the entry point's resolved location); no BASH_SOURCE fallback, no $GA_ROOT env read (the env
# var is scrubbed/repurposed by sibling renderers).
ga_init_env() {
  # idempotent: a second call is a clean no-op (set -e `readonly` never re-fires).
  if [[ -n "${GA_CORE_INITED:-}" ]]; then return 0; fi

  local ga_root="${1:?ga_init_env requires the resolved GA_ROOT as \$1}"

  # GA_ROOT is the entry point's resolved location — a copied GA tree is
  # self-isolating + not pinned to one user path (OSS portability).
  readonly GA_ROOT="${ga_root}"
  # sandbox override — throwaway target dir when GA_TARGET_HOME is set
  readonly TARGET_HOME="${GA_TARGET_HOME:-${HOME}/.claude}"

  # GA_DATA_ROOT — HOME-anchored runtime data/log root, DECOUPLED from the install-tree GA_ROOT (which is
  # unset in the CLI-fired-hook + launchd-daemon contexts). Exported so launcher-spawned children inherit
  # the resolved value; hook-utils.sh + ga_paths.py mirror the same default for contexts that never source
  # this lib. GA_DATA_ROOT override preserved (default-only). Two-step global idiom (plain assign, then
  # export + `readonly` WITHOUT -a) so a cross-function expansion stays defined under set -u.
  GA_DATA_ROOT="${GA_DATA_ROOT:-${HOME}/.glass-atrium}"
  export GA_DATA_ROOT
  readonly GA_DATA_ROOT
  # MANIFEST overridable (GA_MANIFEST) so a sandbox/CI run drives the installer against a tree-matched
  # manifest without editing the tracked one (GA_* override pattern). Default = the tracked manifest in the GA root.
  readonly MANIFEST="${GA_MANIFEST:-${GA_ROOT}/manifest.json}"
  readonly LAUNCH_AGENTS="${HOME}/Library/LaunchAgents"

  # config.toml render: tracked ${HOME}-placeholder template -> git-ignored render
  # output. CONFIG_TOML target is overridable (GA_CONFIG_TOML) so a sandbox test
  # renders to a throwaway path instead of the real GA root — the default is the
  # real render-output location consumed by render-monitor-env.sh (GA_ROOT/config.toml).
  readonly CONFIG_TOML_EXAMPLE="${GA_ROOT}/config.toml.example"
  readonly CONFIG_TOML="${GA_CONFIG_TOML:-${GA_ROOT}/config.toml}"

  # DB bootstrap — fresh-machine path delegates to the monitor's own setup script (createdb + .env + npm ci
  # + prisma generate/deploy, each idempotent). DB_NAME mirrors the script's constant. GA_DB_NAME points the
  # presence probe AND the delegated setup at a throwaway DB (sandbox/CI), flowing through to
  # oss-db-setup.sh unchanged (GA_* override pattern).
  readonly DB_SETUP_SCRIPT="${GA_ROOT}/monitor/scripts/oss-db-setup.sh"
  readonly DB_NAME="${GA_DB_NAME:-glass_atrium}"
  # PG_SOCKET (the peer-auth socket directory) is resolved after the shared libs load, further down.

  # launchd plist render — file-write ONLY (never launchctl). Output dir is the
  # renderer's GA_PLIST_OUT default (<GA root>/rendered/launchd, git-ignored) or
  # its env override — mirrors the GA_* sandbox pattern.
  readonly PLIST_RENDERER="${GA_ROOT}/scripts/render-launchd-plists.sh"
  # rendered-plist source dir — mirrors render-launchd-plists.sh GA_PLIST_OUT
  # (default <GA root>/rendered/launchd). --load-launchd reads the rendered plists
  # from here, copies them into ~/Library/LaunchAgents, then launchctl bootstraps.
  readonly RENDERED_PLIST_DIR="${GA_PLIST_OUT:-${GA_ROOT}/rendered/launchd}"
  readonly LAUNCHD_LABEL_PREFIX="com.glass-atrium"
  # systemd user units — the Linux form of the same roster (lib/ga-systemd.sh). Render-only output dir is the
  # renderer's GA_SYSTEMD_OUT default (<GA root>/rendered/systemd); loading copies the units into the user's
  # systemd unit dir (${XDG_CONFIG_HOME:-~/.config}/systemd/user).
  readonly SYSTEMD_RENDERER="${GA_ROOT}/scripts/render-systemd-units.sh"
  readonly RENDERED_SYSTEMD_DIR="${GA_SYSTEMD_OUT:-${GA_ROOT}/rendered/systemd}"
  readonly SYSTEMD_USER_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"
  readonly SYSTEMD_UNIT_PREFIX="glass-atrium"
  # LAUNCHD_JOBS = the active roster; render-launchd-plists.sh JOBS mirrors it 1:1 (drift vs the renderer =
  # a load gap). bash 3.2 + set -u: an in-function `readonly -a ARR=(...)` is function-local for nounset, so
  # a cross-function `${ARR[@]}` aborts "unbound" — use the two-step idiom (plain global assign, then
  # `readonly` WITHOUT -a) so every caller can expand it.
  LAUNCHD_JOBS=(
    monitor
    monitor-log-rotate
    pg-backup
    autoagent-cycle
    wiki-compile
  )
  readonly LAUNCHD_JOBS
  # LAUNCHD_TOGGLEABLE_JOBS — the subset of LAUNCHD_JOBS that calls Claude (spends tokens) on its schedule, and so
  # the only jobs a user may switch off (`[daemon.<job>] enabled = false`, `glass-atrium daemons off <job>`). The
  # monitor, its log rotation and the DB backup are the harness's core and always load. Same two-step idiom.
  LAUNCHD_TOGGLEABLE_JOBS=(
    autoagent-cycle
    wiki-compile
  )
  readonly LAUNCHD_TOGGLEABLE_JOBS
  # LAUNCHD_RETIRED_JOBS — labels no longer rendered or loaded, disjoint from LAUNCHD_JOBS; teardown still
  # covers them, so an install that skipped the retiring update is cleaned up.
  LAUNCHD_RETIRED_JOBS=(
    autoagent-daemon
    wiki-daemon
    daemon-daily-restart
  )
  readonly LAUNCHD_RETIRED_JOBS

  # GA_DAEMON_SESSIONS — SoT for the retired detached daemon tmux sessions; the standalone
  # scripts/migrate-claude-to-ga-data.sh keeps a mirror → edit both. They SURVIVE `launchctl bootout`
  # (reparented to PID 1) + `claude plugin uninstall`, so the retirement routine and uninstall kill
  # them explicitly. Same two-step idiom as LAUNCHD_JOBS (set -u, cross-function reads).
  GA_DAEMON_SESSIONS=(
    claude-wiki-daemon
    claude-autoagent-daemon
  )
  readonly GA_DAEMON_SESSIONS

  # manifest drift gate (doctor preflight §8) — the --check verifier that fails
  # loud on a source-vs-manifest divergence before install. Override (GA_GENERATE_MANIFEST)
  # mirrors the GA_* sandbox pattern.
  readonly GENERATE_MANIFEST="${GA_GENERATE_MANIFEST:-${GA_ROOT}/scripts/generate-manifest.sh}"

  # collision-detection scope — only agents/ and skills/ entries are collision-
  # checked (the components the dropped plugin layer would have auto-namespaced).
  # A DIFFERENT same-named non-symlink user file under these dirs is WARN+skip
  # (or prompt with --collision-prompt), never overwritten.
  COLLISION_SCOPE_PREFIXES=(
    "agents/"
    "skills/"
  )
  readonly COLLISION_SCOPE_PREFIXES

  # symlink-farm exclusion — INSTALL-INTERNAL manifest entries that are BUNDLED + per-file hash-verified
  # (they ship + doctor §4 checks their presence) yet are NEVER symlinked into ~/.claude, because they are
  # consumed IN PLACE from ~/.glass-atrium: lib/ga-core.sh + lib/ga-deps.sh are SOURCED by the launcher from
  # its own dir; config.toml.example is the render_config template; requirements.txt is a shipped
  # declaration set with no runtime consumer; monitor/ is the dashboard the bootstrap BUILDS
  # (`cd monitor && npm run build`) + RUNS in place
  # (`node dist/server/main.js`, launchd-repointed to ${GA_ROOT}/monitor) — a ~/.claude/monitor or
  # ~/.claude/lib link would be wrong (nothing there sources them). Prefix globs + exact basenames,
  # TARGET_HOME-relative (mirrors the COLLISION_SCOPE_PREFIXES / NEVER_TOUCH shapes).
  #
  # ESSENTIAL-SYMLINKS-ONLY drop-set: only the NATIVELY-DISCOVERED surfaces (agents/, skills/, rules/) stay
  # farmed into ~/.claude; the INDIRECTED / non-native-discovery surfaces are consumed in place from
  # ~/.glass-atrium and joined the exclude set — each per-surface reason is load-bearing:
  #   * hooks/  — settings.json binds ABSOLUTE command paths (repointed to ~/.glass-atrium/hooks), so no
  #     ~/.claude/hooks symlink is needed for the client to fire them.
  #   * scoped/ — NOT natively auto-loaded (native rule auto-load is ~/.claude/rules/*.md only); scoped/*.md
  #     is hook-INJECTED per-agent from ~/.glass-atrium/scoped, so a ~/.claude/scoped link is dead weight.
  #   * agent-registry.json — the monitor + agent_lifecycle resolve it from ~/.glass-atrium (env-independent
  #     default), so the ~/.claude link is a runtime dangling reference once dropped.
  #   * glass-atrium (the launcher) — invoked via the PATH-exported ~/.glass-atrium copy, never a ~/.claude alias.
  #   * scripts/ — Atrium-internal consumables (no native Claude Code discovery); every shipped runtime +
  #     prose reference is repointed to the ~/.glass-atrium/scripts copy, so a ~/.claude/scripts link is dead weight.
  #   * autoagent/ — the self-improvement daemon tree, invoked via ~/.glass-atrium/autoagent (launchd
  #     ProgramArguments + sibling resolution), never a ~/.claude alias.
  #   * test/  — the root executable-suite dir; bundled + hash-verified so the daemon-apply preflight runs it
  #     in place from ~/.glass-atrium, never natively discovered by Claude Code, so a ~/.claude/test link is
  #     dead weight (the hooks/test, scripts/test, autoagent/test sub-roots ride their parent prefixes above).
  # RUNTIME-ACTIVATION SEQUENCING (cross-unit): the effective drop of these surfaces MUST NOT take runtime
  # effect before their long-running consumers are repointed (settings.json hook command path; monitor
  # registry.ts default; inject-scope-rules/validate-compliance-matrix SCOPED source) — else a live install
  # orphans them (hook blackout / dangling registry / empty scope injection). This array edit is the
  # farm-side mechanic only; those consumer repoints land in their own units.
  SYMLINK_EXCLUDE_PREFIXES=(
    "lib/"
    "monitor/"
    "hooks/"
    "scoped/"
    "scripts/"
    "autoagent/"
    "test/"
  )
  readonly SYMLINK_EXCLUDE_PREFIXES
  SYMLINK_EXCLUDE_EXACT=(
    "config.toml.example"
    "requirements.txt"
    "agent-registry.json"
    "glass-atrium"
    # The shipped bulldog art asset — the launcher reads it in place from
    # ~/.glass-atrium/docs/assets/bulldog-braille.txt (GA_ROOT-anchored), so a
    # ~/.claude symlink would be dead weight (Claude Code never discovers docs/).
    "docs/assets/bulldog-braille.txt"
    # Root artifacts — bundled but install-internal. A ~/.claude/settings.template.json
    # would sit beside the real settings.json as a confusion surface, and Claude Code
    # discovers no licence file, so both links would be dead weight.
    "LICENSE"
    "LICENSES-THIRD-PARTY.md"
    "settings.template.json"
  )
  readonly SYMLINK_EXCLUDE_EXACT

  # never-touch user-owned paths (relative to TARGET_HOME) — exact basenames +
  # prefix globs. These are NEVER read/moved/symlinked-over/deleted (spec §6-1).
  NEVER_TOUCH_EXACT=(
    ".credentials.json"
    "projects"
    "history.jsonl"
    "ide"
    "shell-snapshots"
    "todos"
  )
  readonly NEVER_TOUCH_EXACT
  # prefix-matched never-touch (e.g. vercel-plugin-device-id, -id.lock, ...)
  readonly NEVER_TOUCH_PREFIX="vercel-plugin-device-id"

  # settings.json — the EVENT->HOOK wiring lives ONLY here and is NOT in the manifest (user-owned config
  # the installer must never overwrite — see the never-touch guard + D-5 doctor binding check). The
  # installer deploys the hook FILES; the user wires them via these bindings. The doctor check (run_doctor
  # §6) reads settings.json read-only + WARNS per missing binding (a deployed-but-unwired hook is dormant).
  readonly SETTINGS_JSON="${TARGET_HOME}/settings.json"
  # the owner queue's MCP adapter as installed; every profile's user-scope entry runs it (put_queue_mcp_registration)
  readonly QUEUE_MCP_ADAPTER="${GA_ROOT}/scripts/atrium-queue-mcp.sh"
  # latest harness integrity verdict (lib/ga-doctor.sh → set_integrity_verdict); hooks/inject-session-context.sh
  # reads the same path, pinned by hooks/test/inject-session-context.bats
  readonly INTEGRITY_VERDICT="${GA_DATA_ROOT}/data/integrity/last-verdict"

  # expected hook->event bindings the user MUST register in settings.json for the deployed hooks to fire.
  # Each entry = "<event>\t<hook-basename>\t<matcher>" (events: PreToolUse / PostToolUse / PostToolBatch / SessionStart /
  # UserPromptSubmit / Stop / SubagentStart / SubagentStop / PreCompact / SessionEnd / PermissionRequest). Matched against the live
  # settings.json .hooks[<event>][].hooks[].command by basename, SCOPED to its matcher
  # (command-WITHIN-matcher — the doctor binding check + wire_hooks idempotency key). The 3rd column
  # (matcher) is BOTH the UPSERT selector AND the bound/dormant scoping key; an empty 3rd column = "no
  # matcher key" (SessionStart/SessionEnd/Stop/UserPromptSubmit/PermissionRequest/PostToolBatch are unmatched). Per-matcher, so the SAME hook may
  # appear in TWO rows under one event with different matchers
  # (e.g. validate-secret-scan.sh on Write|Edit AND Bash) — each wired + tracked independently.
  # Add a row here when a new hook is deployed. SINGLE SoT — wire_hooks/run_doctor AND unwire_hooks/verify_clean
  # all read this one array (the prior per-script duplication collapsed here).
  # COMMENT LINES INSIDE THE ARRAY ARE FORBIDDEN: array_rows in test/hook-bindings-complete.bats — and its
  # byte-verbatim copy in test/doctor-hook-bindings.bats — print EVERY line between the `(` and the `)`, so a
  # comment enters the row stream. Measured: a tab-free comment is inert in every parser, but a TAB-BEARING one
  # adds a junk basename to doctor-hook-bindings.bats::wired_basenames, failing its exec-bit and
  # manifest-membership rows, and adds one to test/install-acceptance.sh's derived EXPECTED_BINDING_COUNT, which
  # then exceeds the bindings actually wired. test/hook-matcher-shape-invariant.bats::binding_matchers is the
  # one parser that skips comments. Any note about a row belongs in THIS block, above the array.
  # MATCHER CONVENTION — a Write/Edit-family row is "Write|Edit|MultiEdit" (PostToolUse: "Edit|Write|MultiEdit").
  # The recorded host registers no MultiEdit, but Claude Code releases that do ship it write files with it, and a
  # write gate whose matcher leaves it out is skipped whole for that tool. The token costs nothing where the tool
  # is absent, so every write-judging row carries it. The gates read its file_path and edits[] (the syntax advisory skips it).
  # NotebookEdit also writes files (tool_input.notebook_path + new_source), so the two security gates that judge a
  # write (enforce-delegation.sh, validate-secret-scan.sh) carry a separate NotebookEdit row each; a separate row
  # keeps their Write|Edit rows unchanged for the stale-matcher reconcile.
  EXPECTED_HOOK_BINDINGS=(
    "PreToolUse	advisory-context-budget.sh	Agent"
    "PreToolUse	advisory-egress-secret.sh	Bash"
    "PreToolUse	advisory-raw-store-read.sh	Bash"
    "PreToolUse	advisory-spawn-budget.sh	Agent"
    "PreToolUse	advisory-spawn-cost.sh	Agent"
    "PreToolUse	advisory-subagent-budget.sh	"
    "PreToolUse	advisory-worktree-writer-lock.sh	Write|Edit|MultiEdit"
    "PreToolUse	block-dangerous-commands.sh	Bash"
    "PreToolUse	block-monitor-browser.sh	mcp__.*"
    "PreToolUse	block-owner-impersonation.sh	Bash"
    "PreToolUse	enforce-commit-guard.sh	Bash"
    "PreToolUse	enforce-delegation.sh	NotebookEdit"
    "PreToolUse	enforce-delegation.sh	Write|Edit|MultiEdit"
    "PreToolUse	enforce-heavy-command.sh	Bash"
    "PreToolUse	enforce-machine-load.sh	Agent|Workflow"
    "PreToolUse	enforce-verification-gate.sh	Agent"
    "PreToolUse	enforce-workflow-verify-stage.sh	Workflow"
    "PreToolUse	lint-workflow-template-literal.sh	Workflow"
    "PreToolUse	telemetry-activation.sh	Agent"
    "PreToolUse	validate-edit-syntax.sh	Write|Edit|MultiEdit"
    "PreToolUse	validate-pre-write-raw.sh	Write|Edit|MultiEdit"
    "PreToolUse	validate-prompt.sh	Write|Edit|MultiEdit"
    "PreToolUse	validate-scope-drift.sh	Write|Edit|MultiEdit"
    "PreToolUse	validate-secret-scan.sh	Bash"
    "PreToolUse	validate-secret-scan.sh	NotebookEdit"
    "PreToolUse	validate-secret-scan.sh	Write|Edit|MultiEdit"
    "PostToolUse	detect-secret-file-write.sh	Bash"
    "PostToolUse	enforce-verification-gate.sh	Agent"
    "PostToolUse	post-edit-format.sh	Edit|Write|MultiEdit"
    "PostToolUse	post-edit-outcome-sync.sh	Write"
    "PostToolUse	post-edit-typecheck.sh	Edit|Write|MultiEdit"
    "PostToolUse	validate-large-diff.sh	Edit|Write|MultiEdit"
    "PostToolUse	validate-output.sh	"
    "PostToolUse	validate-tool-response.sh	WebFetch|WebSearch|mcp__.*(fetch|get|read|search).*"
    "PostToolBatch	queue-permission-prompt.sh	"
    "SessionStart	inject-session-context.sh	"
    "SessionStart	prune-security-warnings-state.sh	"
    "SessionStart	prune-session-spawns.sh	"
    "SessionStart	queue-listener.sh	"
    "SessionStart	queue-session-register.sh	"
    "SessionStart	validate-compliance-matrix.sh	"
    "UserPromptSubmit	inject-reply-language.sh	"
    "Stop	advisory-preedit-facts.sh	"
    "Stop	cost-tracker.sh	"
    "Stop	post-edit-typecheck.sh	"
    "Stop	queue-listener.sh	"
    "Stop	queue-permission-prompt.sh	"
    "Stop	queue-turn-end-check.sh	"
    "SubagentStart	agent-tracker.sh	"
    "SubagentStart	inject-scope-rules.sh	"
    "SubagentStart	inject-scope-part-01.sh	"
    "SubagentStart	inject-scope-part-02.sh	"
    "SubagentStart	inject-scope-part-03.sh	"
    "SubagentStart	inject-scope-part-04.sh	"
    "SubagentStart	inject-scope-part-05.sh	"
    "SubagentStart	inject-scope-part-06.sh	"
    "SubagentStart	inject-scope-part-07.sh	"
    "SubagentStart	inject-scope-part-08.sh	"
    "SubagentStart	inject-scope-part-09.sh	"
    "SubagentStart	inject-scope-part-10.sh	"
    "SubagentStart	inject-scope-part-11.sh	"
    "SubagentStart	inject-scope-part-12.sh	"
    "SubagentStart	telemetry-activation.sh	"
    "SubagentStop	agent-tracker.sh	"
    "SubagentStop	post-edit-typecheck.sh	"
    "SubagentStop	queue-permission-prompt.sh	"
    "SubagentStop	track-outcome.sh	"
    "PreCompact	pre-compact.sh	"
    "SessionEnd	queue-session-deregister.sh	"
    "PermissionRequest	queue-permission-prompt.sh	"
  )
  readonly EXPECTED_HOOK_BINDINGS

  # per-binding command options: "<event>\t<hook-basename>\t<options JSON object>", applied to every command
  # of that (event, basename) under any matcher. A separate table, never a 4th EXPECTED_HOOK_BINDINGS column:
  # tab is IFS whitespace, so an empty matcher collapses and every `read -r event hook matcher` reader would
  # take the options as the matcher. Managed keys = the keys a row declares (asyncRewake, onFailure, timeout —
  # test/hook-bindings-complete.bats holds the allowlist); every other command key stays the user's own.
  # Read through get_expected_binding_option_rows (lib/ga-config-hooks.sh), never directly.
  # queue-listener.sh: the host SIGTERMs an asyncRewake hook at its timeout → one hour above the listener's own lifetime
  # (scripts/atrium-queue.sh → LISTEN_LIFETIME_S); measured runs: scoped/shared-hook-capability-contract.md → 1c
  # queue-permission-prompt.sh: the dialog, and the agent's next step, may wait for the hook → a short timeout, above the
  # hook's own REPORT_DEADLINE_S
  # block-monitor-browser.sh: a crashed or timed-out run refuses the call (the hook's header); it takes the host's own time
  # limit. Under a dispatcher: HOOK_FAIL_CLOSED_GATES
  EXPECTED_HOOK_BINDING_OPTIONS=(
    "PreToolUse	block-monitor-browser.sh	{\"onFailure\":\"block\"}"
    "SessionStart	queue-listener.sh	{\"asyncRewake\":true,\"timeout\":86400}"
    "Stop	queue-listener.sh	{\"asyncRewake\":true,\"timeout\":86400}"
    "PermissionRequest	queue-permission-prompt.sh	{\"timeout\":10}"
    "PostToolBatch	queue-permission-prompt.sh	{\"timeout\":10}"
    "Stop	queue-permission-prompt.sh	{\"timeout\":10}"
    "SubagentStop	queue-permission-prompt.sh	{\"timeout\":10}"
  )
  readonly EXPECTED_HOOK_BINDING_OPTIONS

  # per-event hook dispatchers: "<event>\t<dispatcher basename>". With config.toml [hooks] dispatch = true,
  # wire_hooks binds each dispatcher once (no matcher) in place of that event's EXPECTED_HOOK_BINDINGS rows,
  # and the dispatcher runs those rows itself from one host process (hooks/lib/hook-dispatch.sh). Off (the
  # default, or the key absent) → the rows are wired one by one and no dispatcher is bound.
  # Read through get_hook_dispatcher (lib/ga-config-hooks.sh), never directly.
  HOOK_DISPATCHERS=(
    "PreToolUse	dispatch-pretooluse.sh"
    "PostToolUse	dispatch-posttooluse.sh"
  )
  readonly HOOK_DISPATCHERS

  # The PreToolUse gates a tool call must not go without, by basename. Each gives its verdict by exit
  # status: 0 lets the call through, 2 blocks it. Under the dispatcher (hooks/lib/hook-dispatch.sh), one
  # of these that ends any other way — stopped at the time limit, killed, unable to start, any other
  # exit status — has given no verdict, and the call is blocked, the way the dispatcher already ends a
  # call whose hooks it cannot pick. The host itself lets such a call through, and so does the
  # dispatcher for every hook not listed here.
  # Listed: the gates that keep a secret, the owner's voice, the owner's page, a protected file or history from the call.
  # Not listed, though they can block: advisory-subagent-budget.sh (a stuck-loop brake), enforce-heavy-command.sh and
  # enforce-machine-load.sh (heavy commands start in a slot alone, and a full machine takes no new builder) and
  # lint-workflow-template-literal.sh (a lint) — a fault in one of those must not stop every call.
  # hooks/test/hook-dispatch.bats fails for a bound PreToolUse hook that can block and is in neither set.
  HOOK_FAIL_CLOSED_GATES=(
    "block-dangerous-commands.sh"
    "block-monitor-browser.sh"
    "block-owner-impersonation.sh"
    "enforce-commit-guard.sh"
    "enforce-delegation.sh"
    "validate-pre-write-raw.sh"
    "validate-secret-scan.sh"
  )
  readonly HOOK_FAIL_CLOSED_GATES

  # prune named exit codes (loud-fail, distinct from die's generic 1): 2 = no
  # target dir, 3 = manifest absent/unparseable, 4 = an orphan survived its unlink.
  # Inside the sentinel-guarded block (not file-scope) so a re-source never re-runs
  # `readonly` → fatal under set -e.
  readonly PRUNE_EXIT_NO_TARGET=2
  readonly PRUNE_EXIT_NO_MANIFEST=3
  readonly PRUNE_EXIT_UNLINK_SURVIVED=4
  # manifest files[] key escapes the install root (empty · absolute · `..` segment) or is unreadable —
  # refused before any manifest loop by install / agents-only / uninstall / prune.
  readonly MANIFEST_EXIT_ESCAPING_KEY=25
  # reload-launchd: an update or an autoagent apply holds the shared .apply-lock — nothing re-rendered or reloaded.
  readonly RELOAD_EXIT_LOCKED=26

  # bootstrap exit-code semantics (distinct from die's generic 1):
  #   20 = monitor build failed   21 = monitor health gate failed (no 200 in window)
  #   22 = --load-launchd: rendered plists absent   23 = --load-launchd: a bootstrap failed
  # Inside the guarded block (not file-scope) for the same re-source safety.
  readonly BOOTSTRAP_EXIT_BUILD=20
  readonly BOOTSTRAP_EXIT_HEALTH=21
  readonly BOOTSTRAP_EXIT_LOAD_NORENDER=22
  readonly BOOTSTRAP_EXIT_LOAD_FAILED=23
  # health-gate window — the monitor is expected up well within this many seconds.
  readonly BOOTSTRAP_HEALTH_WINDOW_SECS=30

  # E5 update-system libs — sourced HERE (after GA_ROOT is readonly) so the install/uninstall/doctor flows
  # can call the update-system helpers:
  #   * atrium-config.sh    — atrium_toml_get (doctor §9 [release].repo read)
  #   * apply-spine.sh       — spine_set_baseline / spine_get_baseline / spine_* (T24 capture · §9 probe)
  #   * apply-lock.sh        — apply_lock_acquire / apply_lock_release (reload-launchd's writer serialization)
  #   * claude-auth-env.sh   — claude_auth_secrets_file (the headless token file's one path: Token Setup,
  #                            doctor advisory, uninstall)
  # All are PURE (function-only, no side effects / strict-mode mutation), so sourcing here defines the
  # functions without any file-scope action. Resolved under GA_ROOT/scripts/lib (GA_LIB_DIR overrides for
  # sandbox/CI). Loud-fail (die) on an absent lib — a missing E5 lib is a broken install, never a silent
  # skip (shared-self-improve-hygiene Precondition Loud-Fail Principle).
  readonly LIB_DIR="${GA_LIB_DIR:-${GA_ROOT}/scripts/lib}"
  local _e5_lib
  for _e5_lib in atrium-config.sh apply-spine.sh apply-lock.sh claude-auth-env.sh; do
    [[ -f "${LIB_DIR}/${_e5_lib}" ]] \
      || die "E5 lib missing: ${LIB_DIR}/${_e5_lib} (broken install — scripts/lib is incomplete)"
    # shellcheck source=/dev/null
    source "${LIB_DIR}/${_e5_lib}"
  done

  # PG_SOCKET — the PostgreSQL peer-auth socket directory, from the one resolver every shell consumer shares
  # (atrium_pg_socket_dir): GA_PG_SOCKET when set, else /tmp on macOS and the detected directory (default
  # /var/run/postgresql) on Linux. The DB setup this engine delegates to receives the same value. A suite
  # sets GA_PG_SOCKET to a scratch directory so clear_unmanaged_pg_orphan can never reach a live socket.
  # Resolved into a local first, then bound by the readonly builtin itself: a caller that already holds a
  # readonly PG_SOCKET (the E2E bootstrap sources this engine in a subshell) gets a reported, non-fatal
  # refusal from the builtin, where a plain assignment to that name would abort ga_init_env.
  local _pg_socket_dir
  _pg_socket_dir="$(atrium_pg_socket_dir)"
  readonly PG_SOCKET="${_pg_socket_dir}"

  # fakechat port-cleanup lib — the shared, STRICTLY PORT-SCOPED fakechat_free_port
  # helper consumed by kill_daemon_tmux_sessions (retirement routine + uninstall teardown) to reap
  # the orphan bun squatting a daemon fakechat port. Loud-fail (die) on an absent lib
  # like the E5 libs — a missing lib is a broken install, never a silent skip
  # (shared-self-improve-hygiene Precondition Loud-Fail Principle).
  [[ -f "${LIB_DIR}/fakechat-cleanup.sh" ]] \
    || die "fakechat-cleanup lib missing: ${LIB_DIR}/fakechat-cleanup.sh (broken install — scripts/lib is incomplete)"
  # shellcheck source=/dev/null
  source "${LIB_DIR}/fakechat-cleanup.sh"

  # run-mode flag DEFAULTS — plain (NON-readonly) vars so the caller's parse_args
  # can still set them. The lib defines the defaults; the entry point parses argv.
  # shellcheck disable=SC2034  # consumed by the entry points + the fns below
  DRY_RUN=false
  # shellcheck disable=SC2034
  REPOINT_LAUNCHD=false
  # shellcheck disable=SC2034
  RE_RENDER=false
  # shellcheck disable=SC2034
  COLLISION_PROMPT=false
  # shellcheck disable=SC2034
  LOAD_LAUNCHD=false
  # CHANGE 1 opt-out: the interactive menu Install now auto-loads launchd (the 11th step,
  # menu_load_launchd_jobs in glass-atrium). --no-load-launchd / GA_NO_LOAD_LAUNCHD=1 keep
  # the historical render-only behavior for CI / non-interactive runs. Inert on the
  # passthrough engine path (which only loads behind --load-launchd anyway).
  # shellcheck disable=SC2034
  NO_LOAD_LAUNCHD=false
  # shellcheck disable=SC2034
  RECREATE_DB=false
  # shellcheck disable=SC2034
  RECREATE_YES=false
  # shellcheck disable=SC2034
  SCAN_ONLY=false
  # shellcheck disable=SC2034
  PURGE_CONFIG=false
  # the owner's explicit approval of the profile-level writes (put_queue_mcp_registration)
  # shellcheck disable=SC2034
  APPROVE_PROFILE_WRITES=false
  # shellcheck disable=SC2034
  VERIFY_CLEAN=false
  # shellcheck disable=SC2034  # consumed by the uninstall full-removal CLI gate (glass-atrium)
  ASSUME_YES=false
  # shellcheck disable=SC2034
  SUBCOMMAND="install"

  # set LAST so a mid-init failure does not wrongly mark inited (loud-fail friendly).
  readonly GA_CORE_INITED=1
}

# [2] leaf logging
# Prose-prefix coupling: the launcher's classify_step_log (glass-atrium) keys severity
# classes (LOUD/DIM/SUPPRESS) on these `log` message prefixes — keep them in sync.
# Write in a childless subshell → no SIGCHLD can interrupt it (bash 3.2 EINTR).
# Write status ignored → the caller's code path, never the write, decides the exit.
log() { (printf '%s\n' "$*") >&2 || true; }

# The queue MCP server as its adapter announces it → line 1 the server name, then one tool name per line; the single
# source the installer, updater and doctor read — the name's owner is scripts/lib/queue-session.sh, the tools' the
# adapter. Non-zero when the adapter answers no name or no tool. Call it only inside `$( )`: bash 3.2 fires an
# inherited ERR trap in a substitution even under `if !`, so the trap cleared here must be that subshell's.
get_queue_mcp_identity() {
  local identity
  trap - ERR
  [[ -r "${GA_ROOT}/hooks/lib/session-entrypoint.sh" && -r "${QUEUE_MCP_ADAPTER}" ]] || return 1
  identity="$(
    # shellcheck source=hooks/lib/session-entrypoint.sh
    source "${GA_ROOT}/hooks/lib/session-entrypoint.sh"
    # shellcheck disable=SC2312  # pipefail carries the adapter status to the || below
    printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
      | CLAUDE_CODE_ENTRYPOINT="${OWNER_FACING_ENTRYPOINT}" /bin/bash "${QUEUE_MCP_ADAPTER}" \
      | jq -rs '(.[] | select(.id == 1) | .result.serverInfo.name), (.[] | select(.id == 2) | .result.tools[].name)'
  )" || return 1
  [[ "${identity}" == *$'\n'* ]] || return 1
  printf '%s\n' "${identity}"
}

die() {
  (printf 'FATAL: %s\n' "$*") >&2 || true
  exit 1
}

# exit_step / die_step — force-quit-CLASS guard for run_plan step functions shared between
# the TUI menu path and the CLI passthrough. The TUI run_step invokes each step as a SAME-SHELL
# brace group `{ "$@"; }` under `set +e` (glass-atrium run_step) then captures `rc=$?`; an in-step
# `exit`/`die` therefore terminates the WHOLE TUI process (masked force-quit, no FAIL panel — the
# cleanup() EXIT trap restores the terminal). run_step sets GA_TUI_STEP=1 ONLY across the "$@"
# invocation, so a step's routine failure must RETURN under it (run_plan renders the FAIL panel +
# persisted see:<log>) yet still `exit` on the CLI path (the named bootstrap codes 20/21/… stay the
# CLI/dashboard contract). These two leaves centralize that branch — the engine-level subshell
# alternative was rejected (cleanup() reads parent-shell globals a step mutates, e.g. GATE_LOG).
#
# exit_step CODE — for a site whose message is ALREADY logged: CLI → `exit CODE`; TUI → return
# non-zero so the caller's `|| return CODE` fires. Idiom: `exit_step "${rc}" || return "${rc}"`.
exit_step() {
  [[ -n "${GA_TUI_STEP:-}" ]] && return 1
  exit "${1:-1}"
}

# die_step CODE MSG… — die() variant: prints `FATAL: MSG`, then CLI → `exit CODE`; TUI → `return
# CODE` so the caller's `|| return CODE` fires. Idiom: `cond || die_step 1 "msg" || return 1`.
die_step() {
  local code="${1:-1}"
  shift
  (printf 'FATAL: %s\n' "$*") >&2 || true
  [[ -n "${GA_TUI_STEP:-}" ]] && return "${code}"
  exit "${code}"
}

# delete_temp_file — removes one engine or launcher temp file; an unset path or a non-regular file is left alone.
delete_temp_file() {
  local path="${1}"
  [[ -f "${path}" ]] || return 0
  # shellcheck disable=SC2310  # guard verdict branched on — a refusal is a skip, never an abort
  if ga_guard_path "${path}"; then rm -f -- "${path:?}"; fi
}

# never-touch guard
# Echo "yes" when a target-relative path is a protected user-owned path, else
# "no". Always exits 0 — a stdout verdict (not a boolean return) so the ERR
# trap never fires on an expected "no" and no set +e bracketing is needed.
is_never_touch() {
  local rel="$1"
  # top-level component only — never-touch entries are all top-level
  local top="${rel%%/*}"
  local entry
  for entry in "${NEVER_TOUCH_EXACT[@]}"; do
    if [[ "${top}" == "${entry}" ]]; then
      printf 'yes\n'
      return 0
    fi
  done
  # prefix-glob match (vercel-plugin-device-id*)
  case "${top}" in
    "${NEVER_TOUCH_PREFIX}"*) printf 'yes\n' ;;
    *) printf 'no\n' ;;
  esac
}

# OS-portable stat accessors (BSD/macOS `stat -f` vs GNU/Linux `stat -c`)
# BSD and GNU stat diverge on BOTH the flag (-f vs -c) AND the per-field specifier, so a blind -f→-c swap
# silently returns WRONG values on GNU. Detect the flavor ONCE (uname -s, memoized) + route each PURPOSE
# through its own accessor carrying the correct flag+specifier:
#   dev   (st_dev) : BSD %d  == GNU %d   (specifier matches)
#   perms (octal)  : BSD %Lp -> GNU %a   (specifier DIFFERS)
#   mtime (epoch)  : BSD %m  -> GNU %Y   (specifier DIFFERS)
# __GA_STAT_IS_BSD is set on first use (1 = BSD/Darwin stat -f, 0 = GNU stat -c).
__ga_detect_stat_os() {
  [[ -n "${__GA_STAT_IS_BSD:-}" ]] && return 0
  local os
  os="$(uname -s 2>/dev/null || printf 'unknown')"
  if [[ "${os}" == "Darwin" ]]; then
    __GA_STAT_IS_BSD=1
  else
    __GA_STAT_IS_BSD=0
  fi
}

# Warm the flavor memo at load so `__GA_STAT_IS_BSD` is set in the sourcing shell — inherited by the
# `$(...)` command-sub subshells in wrapper callers (ga-doctor.sh/ga-tui-preflight.sh), so the per-call
# `uname` fork in the stat_dev/stat_perms/stat_mtime hot paths disappears (idempotent on re-source).
__ga_detect_stat_os

# stat_dev <path> — numeric st_dev (same %d specifier on both flavors).
stat_dev() {
  __ga_detect_stat_os
  if [[ "${__GA_STAT_IS_BSD}" -eq 1 ]]; then
    stat -f '%d' -- "$1"
  else
    stat -c '%d' -- "$1"
  fi
}

# stat_perms <path> — octal permission bits (BSD %Lp vs GNU %a).
stat_perms() {
  __ga_detect_stat_os
  if [[ "${__GA_STAT_IS_BSD}" -eq 1 ]]; then
    stat -f '%Lp' -- "$1"
  else
    stat -c '%a' -- "$1"
  fi
}

# stat_mtime <path> — epoch mtime seconds (BSD %m vs GNU %Y).
stat_mtime() {
  __ga_detect_stat_os
  if [[ "${__GA_STAT_IS_BSD}" -eq 1 ]]; then
    stat -f '%m' -- "$1"
  else
    stat -c '%Y' -- "$1"
  fi
}

# device id (doctor same-device advisory helper)
# Numeric st_dev of a path via the OS-portable accessor. Caller must pass an
# existing path.
dev_of() { stat_dev "$1"; }

# sandbox-target guard (launchd domain protection)
# Echo "yes" when this run targets a NON-real home, via EITHER sandbox seam:
#   (a) GA_TARGET_HOME override — TARGET_HOME points off ${HOME}/.claude (bats/CI: HOME real, target redirected);
#   (b) fake-HOME sandbox — ${HOME} diverges from the passwd-db home (oss-e2e-bootstrap.sh: HOME=<sandbox>,
#       GA_TARGET_HOME unset, so seam (a) alone can NEVER see it).
# WHY both: launchd gui-domain labels are per-UID, NOT per-HOME — a fake-HOME run still mutates the REAL
# user's gui/${UID} domain, so teardown must key on "is this the real home", not path derivation alone.
# Passwd-db home via dscl (macOS) / getent (Linux); UNRESOLVABLE → "no" (real-home semantics preserved —
# every host where bootout runs is macOS, where dscl always resolves). Stdout-verdict (always exits 0).
is_sandbox_target() {
  if [[ "${TARGET_HOME}" != "${HOME}/.claude" ]]; then
    printf 'yes\n'
    return 0
  fi
  local un pw_home="" pw_raw=""
  un="$(id -un 2>/dev/null)" || un=""
  if [[ -n "${un}" ]]; then
    if command -v dscl >/dev/null 2>&1; then
      pw_raw="$(dscl . -read "/Users/${un}" NFSHomeDirectory 2>/dev/null)" || pw_raw=""
      # "NFSHomeDirectory: /path" → prefix-strip via expansion (pipe-free)
      if [[ "${pw_raw}" == "NFSHomeDirectory: "* ]]; then
        pw_home="${pw_raw#NFSHomeDirectory: }"
      fi
    elif command -v getent >/dev/null 2>&1; then
      pw_raw="$(getent passwd "${un}" 2>/dev/null)" || pw_raw=""
      # passwd(5) field 6 via IFS split (pipe-free)
      IFS=: read -r _ _ _ _ _ pw_home _ <<<"${pw_raw}"
    fi
  fi
  if [[ -n "${pw_home}" && "${pw_home}" != "${HOME}" ]]; then
    printf 'yes\n'
  else
    printf 'no\n'
  fi
}

# post-install claude liveness (advisory)
# Run a command under a HARD wall-clock bound, killing its whole process group on expiry. bash 3.2 /
# macOS-portable: stock macOS has NO GNU `timeout`/`gtimeout`, but `/usr/bin/perl` is always present. The
# exec'd child leads its own process group (setpgrp), so on SIGALRM we SIGKILL the entire group.
# Defense-in-depth — primary hang-immunity is full /dev/null I/O decoupling at the call site
# (see doctor_postcheck), NOT this bound alone. Exit: child rc · 124 timeout · 70/71 fork/exec fail.
run_with_timeout() {
  local bound="$1"
  shift
  perl -e '
    my $bound = shift @ARGV;
    my $pid = fork();
    if (!defined $pid) { exit 70; }
    if ($pid == 0) { setpgrp(0, 0); exec { $ARGV[0] } @ARGV or exit 71; }
    my $cpgid = $pid;
    $SIG{ALRM} = sub { kill("KILL", -$cpgid); waitpid($pid, 0); exit 124; };
    alarm($bound);
    waitpid($pid, 0);
    exit($? >> 8);
  ' "${bound}" "$@"
}
