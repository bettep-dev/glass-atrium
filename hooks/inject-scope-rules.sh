#!/usr/bin/env bash
# inject-scope-rules.sh — SubagentStart hook, slot 1: the [COMPLETION] emit-format contract, a budget
# meter, and the roster-gated blocks no part slot carries.
#
# Slot 1 carries only the non-droppable emit/meter pair, the wiki-untrusted clause, the two budget
# blocks and the canary block. Scope-file text (comment-logging, style_ref, minimalism, naming,
# plan-gate) is NOT extracted here: the part slots (inject-scope-part-NN.sh) deliver it by registry
# membership — an index plus each file's core sections by default, every file whole under
# `scope_rules = "inline"` — so a slot-1 copy would reach the agent twice.
# Two BUDGET-SIZING blocks (shared-turn-budget.md — injection-text SoT; policy SoT = GLOBAL_RULES
# Turn Budget & Graceful Exit) ride DISJOINT rosters: BUDGET-DEV (sizing-only — the non-droppable
# meter block already owns the 80%-ceiling half) → BUDGET_DEV_AGENTS, DEV(13) minus the four
# daemon-carrier agents whose bodies keep daemon-evolved budget bullets, AUTO-RECONCILED by
# agent_lifecycle inject_sync as a tracked array; BUDGET-ANALYSIS → BUDGET_ANALYSIS_AGENTS, 6 curated
# analysis consumers, UNTRACKED-manual (membership is a governance decision, not roster-derivable).
#
# Two NON-DROPPABLE universal blocks (ALL subagents, not DEV/QA-scoped), INDEPENDENT
# of each other and of the scope blocks:
#   * [COMPLETION] emit-format (ALWAYS-ON, assembled FIRST — the PRIMARY fix):
#     schema-mode/workflow spawns emit NO text-channel block (the engine consumes only
#     StructuredOutput); track-outcome.sh recovers the writer fields from the SO input's
#     completion_block field. This directive names that field for schema-mode + delivers the
#     strict multi-line contract to the text-channel (manual) path.
#     Delivered to EVERY agent_type, INDEPENDENT of SUBAGENT_BUDGET_METER_OFF +
#     maxTurns; FIRST so it survives the ~2KB preview.
#   * Budget-meter (subagents with a maxTurns frontmatter): a subagent has NO runtime
#     turn meter, so the "stop at ~80% of maxTurns" rule is dead text — it runs to the
#     hard-cap, dies mid-tool-use → no [COMPLETION] → orchestrator SendMessage-recover.
#     This block supplies the meter (maxTurns N + checkpoint-at-80%).
# These two are the ONLY injected blocks still authored as shell literals rather than extracted
# from a corpus marker block, and each stays that way for its OWN reason — stated in full at
# build_emit_format_block and build_meter_block. Read the relevant note before "finishing the
# job": one is a fail-open objection, the other a test-fixture blocker, and they need
# different work.
#
# fail-open: SubagentStart cannot block; every failure (file/marker/jq absent, empty
# extraction) → exit 0 + 1 stderr diagnostic, injecting whatever IS available (a
# missing block must NOT suppress the others).
#
# C03 — observability: the drop sink records only what was SHED, so "did this agent actually see that
# rule at that spawn" was an assumption. One bounded MANIFEST line per injection-attempted spawn now
# records what WAS injected (agent id/type · session id · canary arm, salt and delivery · ordered kept labels with their source paths · assembled
# bytes · an optional digest), into its OWN capped sink so the
# drop-rate numerator's rotation is untouched. `--manifest-coverage` is its required reader.
#
# T8 — membership vs. delivery (roster disclaimer): this hook injects a FIXED set of extracted
# AGENT-INJECT MARKER blocks (budget-dev · budget-analysis · wiki-untrusted) against the HARDCODED
# rosters below (BUDGET_DEV_AGENTS, BUDGET_ANALYSIS_AGENTS, WIKI_UNTRUSTED_AGENTS); wiki-untrusted goes
# to every spawn with an unresolved type too. None of their sources is a registry member, so no part
# slot carries them.
# A Tier-2 scope-file BODY does NOT arrive on the HOST project-instructions channel: what a
# spawned subagent receives there is the set the MAIN SESSION holds, whatever its own scope
# (SoT core-compliance-matrix.md → "Membership vs. Delivery (per tier)").
# So the SubagentStart channel is the only path a scope-file body can take: the part slots select
# per agent from the registry row (agent-registry.json → agents[<type>].rules) and chunk the
# selected bodies across the bound slots (by default the large ones are listed by path, not
# chunked). `rules.conditional` entries are NOT chunked — they ride as path pointers, because
# selection cannot key on a task at spawn.
# Degraded mode: a part slot needs python3 and a readable registry, this slot needs neither — so an
# install lacking either receives no scope-file text through any channel.

set -Eeuo pipefail
IFS=$'\n\t'

# shellcheck source=hook-utils.sh
source "${BASH_SOURCE%/*}/hook-utils.sh"

# fail-open ERR trap — no internal error must break subagent spawn.
trap 'printf "[inject-scope-rules] internal error at line %d: %s\n" "${LINENO}" "${BASH_COMMAND}" >&2; exit 0' ERR

# Instant kill switch for the budget-meter block ONLY (scope-rule injection unaffected):
# non-empty suppresses the meter without removing the hook — the meter is the newest,
# least-proven block, so an operator may want it off while keeping the rest live.
SUBAGENT_BUDGET_METER_OFF="${SUBAGENT_BUDGET_METER_OFF:-}"

# Agents-dir root — frontmatter source for the maxTurns lookup. Env-overridable for the Bats
# sandbox (the test points it at a fixture dir). Canonical SoT root = ~/.glass-atrium/agents.
readonly AGENTS_DIR="${INJECT_SCOPE_RULES_AGENTS_DIR:-${HOME}/.glass-atrium/agents}"

# turn-budget source rule file — BOTH budget blocks (BUDGET-DEV + BUDGET-ANALYSIS) live in this
# single scoped/ file. Env-overridable for the Bats sandbox; scoped/ is consumed IN PLACE from
# ~/.glass-atrium/scoped (not the ~/.claude farm), so the DEFAULT constant carries that path (these
# client-fired hooks have no env block).
# That file also documents the meter wording this hook still holds as a literal (build_meter_block).
readonly BUDGET_SRC_FILE="${INJECT_SCOPE_RULES_BUDGET_SRC:-${HOME}/.glass-atrium/scoped/shared-turn-budget.md}"

# wiki-untrusted source rule file — the data-not-instruction clause (plan H2 · R2 · LLM01) lives in
# rules/glass-atrium/core-wiki-reference.md, which the host delivers to a subagent only as a POINTER
# (never the clause body). Extracting the AGENT-INJECT block here delivers the body at spawn to the
# Bash-holding wiki-reader roster below. UNLIKE the scoped/ sources, rule docs live under
# ~/.glass-atrium/rules/glass-atrium; the default carries that path. Env-overridable for the Bats sandbox.
readonly WIKI_UNTRUSTED_SRC_FILE="${INJECT_SCOPE_RULES_WIKI_UNTRUSTED_SRC:-${HOME}/.glass-atrium/rules/glass-atrium/core-wiki-reference.md}"

# budget AGENT-INJECT block boundaries — two DISTINCT marker names (one per roster variant), so
# neither sed range collides with the other nor with any other block.
readonly BUDGET_DEV_MARKER_START='<!-- AGENT-INJECT:BUDGET-DEV:START -->'
readonly BUDGET_DEV_MARKER_END='<!-- AGENT-INJECT:BUDGET-DEV:END -->'
readonly BUDGET_ANALYSIS_MARKER_START='<!-- AGENT-INJECT:BUDGET-ANALYSIS:START -->'
readonly BUDGET_ANALYSIS_MARKER_END='<!-- AGENT-INJECT:BUDGET-ANALYSIS:END -->'

# wiki-untrusted AGENT-INJECT block boundaries — DISTINCT marker name (H2/R2), so its sed range
# never collides with any other block.
readonly WIKI_UNTRUSTED_MARKER_START='<!-- AGENT-INJECT:WIKI-UNTRUSTED:START -->'
readonly WIKI_UNTRUSTED_MARKER_END='<!-- AGENT-INJECT:WIKI-UNTRUSTED:END -->'

# budget-dev scope-match — DEV(13) MINUS the four daemon-carrier agents (dev-nestjs, dev-python,
# dev-react, dev-shell) whose BODIES keep daemon-evolved in-body budget bullets (the daemon
# rewrites agent bodies, never hook sources) — injecting on top would double-deliver. Space-padded.
# AUTO-RECONCILED by agent_lifecycle inject_sync as a tracked array via the predicate
# dev_roster − _BUDGET_DAEMON_CARRIERS — a new DEV agent is wired in automatically; the carrier
# constant changes ONLY when the daemon adds/removes an in-body budget bullet (a manual
# governance change).
readonly BUDGET_DEV_AGENTS=" glass-atrium-dev-front glass-atrium-dev-angular glass-atrium-dev-gsap glass-atrium-dev-android glass-atrium-dev-node glass-atrium-dev-db glass-atrium-dev-rag glass-atrium-dev-animator glass-atrium-dev-swift glass-atrium-dev-aws "

# budget-analysis scope-match — 6 curated analysis consumers. UNTRACKED-manual (no inject_sync
# reconcile): the set is not roster-derivable (meta-agent IN / meta-prompt-engineer OUT /
# intel-researcher OUT as a daemon carrier; qa-debugger + sec-guard never recipients) — a
# derivation predicate would be a second copy of the array = false confidence, so membership
# stays a curated governance decision. Space-padded.
readonly BUDGET_ANALYSIS_AGENTS=" glass-atrium-intel-planner glass-atrium-intel-reporter glass-atrium-qa-code-reviewer glass-atrium-design-designer glass-atrium-meta-agent glass-atrium-wiki-curator "

# wiki-untrusted scope-match (H2/R2) — the Bash-holding roles that read the wiki raw store under the
# standing knowledge-utilization instruction: the analysis / QA / support cluster. Space-padded.
#
# The 13 code-DEV agents ALSO hold Bash but are not members: they implement rather than research, so
# they are not the primary raw-store readers, and they stay covered by the agent-independent write-side
# V6 control and by advisory-raw-store-read.sh at read time. This roster is a governance decision (like
# BUDGET_ANALYSIS_AGENTS) — NOT auto-reconciled, so a new DEV agent is not added automatically.
readonly WIKI_UNTRUSTED_AGENTS=" glass-atrium-intel-planner glass-atrium-intel-reporter glass-atrium-qa-code-reviewer glass-atrium-qa-debugger glass-atrium-design-designer glass-atrium-wiki-curator "

# Universal byte ceiling for the assembled additionalContext (byte-accurate via wc -c).
# WHY: an additionalContext over the engine cap is persisted to a file and delivered as a ~2KB
# preview — so an oversized assembly silently strips the meter (the exact failure this hook
# repairs). The cap is 10,000 UTF-16 code UNITS, INCLUSIVE, measured by the W1 channel probe on a
# SINGLE host build; no producer-side check can see a real cap lower than that, since a short cap
# is observable only at the consumer.
# UNIT NOTE (read this before hunting a multibyte overflow): this ceiling counts BYTES while the
# cap counts UTF-16 units, and bytes are never FEWER than units for UTF-8 input — so the byte
# budget is a CONSERVATIVE proxy, under-spending the channel on non-ASCII text rather than
# overflowing it. Its cost is capacity, not correctness. The margin is tight but real: an all-ASCII
# assembly at 9984 bytes is 9984 units, 16 under the 10,000 cap. That 16-unit margin belongs to the
# NO-SHED path, where no drop marker exists; on the shed path the marker is budgeted INSIDE the
# ceiling (see INJECT_MARKER_JOIN_BYTES) rather than parked in a margin above it.
# The emit and meter pair fits even the 2KB preview (METER_DIR_MAX_CHARS bounds its directory text),
# so meter delivery holds in every degradation mode. With the real sources every slot-1 assembly sits
# far under this ceiling, so only an oversized source or a synthetic fixture reaches the drop loop; the
# ceiling still guards that path. The zero-drop property is pinned by
# hooks/test/inject-scope-rules-nodrop.bats against the real repo sources. UNIVERSAL: the envelope
# carries no spawn-mode discriminator, so engine/schema-mode spawns are bounded identically to
# manual ones.
readonly INJECT_CTX_MAX_BYTES="${INJECT_SCOPE_RULES_CTX_MAX_BYTES:-9984}"

# T16 in-context drop marker budget — the marker is accounted for INSIDE the size check, never
# parked in a margin above the ceiling: the ceiling the drop loop compares against is the FULL ceiling
# minus this join and the RENDERED marker for the shed set so far, recomputed after each shed.
# WHY it cannot ride a fixed margin: the real ASCII margin under the 10,000-unit cap is 16 units (see
# INJECT_CTX_MAX_BYTES), while the marker measures 226B at two sheds and 487B at nine — so from FOUR
# sheds it alone exceeds any margin the ceiling leaves, and an over-cap emit does not degrade
# gracefully: the whole additionalContext collapses to the ~2KB preview, taking the emit directive's
# tail and the meter with it. The accounting converges because each named shed frees a whole block
# (hundreds of bytes) while its name+path costs ~40-60B. When even the non-droppable blocks plus the
# marker exceed the ceiling, the MARKER is dropped and the fact logged: a lost marker is recoverable,
# a collapsed preview is not.
readonly INJECT_MARKER_JOIN_BYTES=2 # append_ctx_block's blank-line separator ahead of the marker

# Persisted drop marker — a dropped block is a SILENT regression: Claude Code DISCARDS
# SubagentStart hook stderr, so the drop-loop diagnostic below never reaches an operator. Mirror
# track-outcome.sh's _append_diag_log — a bounded append (1 MiB truncate-on-exceed soft rotation)
# under HOOK_LOG_DIR = ~/.glass-atrium/logs (the Bats HOME override redirects it clear of the real
# logs). `glass-atrium doctor` (§10) surfaces the count. Env-overridable for the Bats sandbox.
readonly INJECT_DROP_LOG="${INJECT_SCOPE_RULES_DROP_LOG:-${HOOK_LOG_DIR}/inject-scope-rules.diag.log}"
readonly INJECT_DROP_LOG_MAX_BYTES=1048576 # 1 MiB soft cap → truncate-on-exceed

# Injection-attempted spawn counter — the DENOMINATOR of the drop-rate aggregation (rate = drops /
# spawns-with-injection-attempted). A SEPARATE artifact from the drop sink so a no-drop spawn writes
# NO drop record yet the denominator still advances; the drop sink stays numerator-only. A monotonic
# integer (not an append log), so it never grows in size and never needs rotation. Lives on the same
# HOOK_LOG_DIR data-separation seam as the drop sink. Env-overridable for the Bats sandbox. An absent
# counter reads as 0 (first run), NOT as missing data.
readonly INJECT_SPAWN_COUNTER="${INJECT_SCOPE_RULES_SPAWN_COUNTER:-${HOOK_LOG_DIR}/inject-scope-rules.spawns.count}"

# C03 positive-injection manifest — one bounded line per injection-attempted spawn recording what WAS
# injected (the drop sink records only what was NOT). A SEPARATE sink with its OWN cap, never the drop
# log: that log is soft-rotated by truncate-on-exceed while the spawn counter feeding the drop-rate
# DENOMINATOR is monotonic and never resets, so ~1 manifest line per spawn would accelerate the
# truncation and silently shrink the drop numerator against an un-reset denominator — corrupting an
# existing signal. Env-overridable for the Bats sandbox (a sink without its constant cannot be
# isolated per test). The daemon's rename-then-ingest bounds the log; the spawn-path delete is only a
# backstop for an install whose cycle never runs, sized to months of peak per-spawn volume.
readonly INJECT_MANIFEST_LOG="${INJECT_SCOPE_RULES_MANIFEST_LOG:-${HOOK_LOG_DIR}/inject-scope-rules.manifest.log}"
readonly INJECT_MANIFEST_LOG_MAX_BYTES=67108864 # 64 MiB backstop → delete-on-exceed

# Rotation spool name contract, shared with the daemon ingest that renames the live log:
# `<live log>.<UTC %Y%m%dT%H%M%SZ>.<pid>.spool`, beside the live log. Matched on the suffix only.
readonly INJECT_MANIFEST_SPOOL_SUFFIX_RE='^[0-9]{8}T[0-9]{6}Z\.[0-9]+\.spool$'

# Manifest digest tool — empty (default) probes shasum then sha256sum; a non-empty override names the
# tool exactly. OPTIONAL BY CONTRACT: an absent tool degrades to a manifest line with NO digest field,
# never an unguarded call that would trip the fail-open ERR trap. The same tool hashes the canary text
# and the canary arm: an absent tool matches no stored hash and assigns no arm, so no canary is delivered. The Bats sandbox points this at an
# absent command to exercise that degradation without PATH surgery.
readonly INJECT_MANIFEST_DIGEST_CMD="${INJECT_SCOPE_RULES_DIGEST_CMD:-}"

# Per-agent canary file — daemon-written (temp file + rename), one per agent type, read under the file
# contract at set_canary_block only when the directory lists its exact name. No env override: the read follows the data-root seam alone, so no
# session env can aim it elsewhere. No write guard covers the directory, so a file is delivered only
# when the daemon's HMAC seal verifies (is_canary_sealed); a foreign text that still reached a child is
# caught after delivery, when autoagent/daemon_cycle_parts/manifest_binding.py → _void_foreign_rows finds a
# logged delivered_hash that is not the trial's pre-registered hash and voids the trial (foreign-canary-hash).
readonly CANARY_DIR="${HOOK_DATA_DIR}/learning/canary"
# Rendered-block cap — over it the block is refused whole, never truncated.
readonly CANARY_MAX_BYTES=1200
# Bounded spawn-path read: the capped text at worst-case JSON escaping (\u00XX, 6 B per text byte →
# 7200 B) plus the other fields.
readonly CANARY_FILE_MAX_BYTES=16384
# Maximum lease, minutes (60 h) — bounds both the file age and the embedded expiry's distance from now,
# so no writer-set expiry or mtime extends delivery past it. The daemon renews each daily cycle with a
# 52 h lease (autoagent/daemon_cycle_parts/canary_files.py → CANARY.LEASE: 2 intervals and a 4 h start slack, so one
# skipped cycle keeps delivery); the extra 8 h keeps the age check from binding before a daemon-written
# expiry, so it bites only on a file no renewal rewrote.
readonly CANARY_MAX_LEASE_MINUTES=3600
# The daemon's signing module (autoagent/lib/daemon_signing.py, stdlib only), resolved from this hook's
# own real location — never from the environment, so no session env can aim the check at another
# script. Its `verify-canary - <agent key>` checks the HMAC the daemon seals each canary file with,
# under the key in ${GA_DATA_ROOT}/secrets, over the exact bytes this hook read and delivers from.
readonly CANARY_VERIFY_MODULE_REL="autoagent/lib/daemon_signing.py"
# Tolerance for a canary mtime ahead of now: a small backward clock step after the write. A file further
# ahead is refused, so a future mtime stretches the age bound by at most this.
readonly CANARY_MTIME_SKEW_SECONDS=300

# Budget-meter maxTurns floor — below this the meter is SKIPPED. GLOBAL_RULES exempts the verdict-only
# agent from the ceiling mechanic (Turn Budget & Graceful Exit → Exempt), and this floor is how the hook
# does it: it stays above `maxTurns` in agents/glass-atrium-sec-guard.md.
readonly METER_MIN_MAX_TURNS=6

# C03: the manifest block roster, in assembly display order — single-sourced because the writer
# (build_manifest_blocks) and the reader (aggregate_manifest_coverage) previously each spelled it
# out. Nothing pinned the two copies equal, so an added block updated the writer while the reader
# silently under-reported it: an operator asking "did this agent see block X" got a false negative
# from the tool built to answer exactly that. manifest_block_kept's case still enumerates the same
# labels (a case cannot be derived from a list); the suite pins it equal to this roster.
# Kept UNPADDED: a leading space would make it a roster slot to the roster merge's shell-array parser.
# Older manifest lines naming a label outside this roster are silently absent from --manifest-coverage.
readonly MANIFEST_BLOCK_LABELS="emit meter wiki-untrusted budget-dev budget-analysis canary"

# Named aggregation query over the drop sink — reports the block-drop count (numerator, from the drop
# sink) against spawns-with-injection-attempted (denominator, from the spawn counter) plus the drop
# rate. Read-only: never writes, never touches injected content. Absent sink OR absent counter reads
# as 0 (a first run is 0 drops over 0 attempts → rate 0), NOT missing data. jq-free (awk/grep/tr only),
# so it works even where the injection path would fail-open on absent jq.
aggregate_drop_rate() {
  local drops=0 attempts=0 rate="0"
  if [[ -f "${INJECT_DROP_LOG}" ]]; then
    # grep -c prints "0" AND exits 1 on zero matches — capture with `|| true`, never `|| echo 0`
    # (the latter yields "0\n0"); the empty-guard then covers a read error.
    drops="$(grep -c ' DROP ' "${INJECT_DROP_LOG}" 2>/dev/null || true)"
    [[ -z "${drops}" ]] && drops=0
  fi
  if [[ -f "${INJECT_SPAWN_COUNTER}" ]]; then
    attempts="$(tr -cd '0-9' <"${INJECT_SPAWN_COUNTER}" 2>/dev/null || true)"
    [[ -z "${attempts}" ]] && attempts=0
  fi
  # awk float division; denominator 0 → rate 0 (absent sink counts as 0, not missing data).
  rate="$(awk -v n="${drops}" -v d="${attempts}" 'BEGIN { if (d > 0) printf "%.4f", n / d; else printf "0" }' 2>/dev/null || printf '0')"
  printf 'inject-scope-rules drop-rate: drops=%s injection_attempted=%s drop_rate=%s\n' "${drops}" "${attempts}" "${rate}"
}

# C03 reader — the manifest's required co-deliverable: per-agent block coverage over the manifest sink
# ("did this agent actually see that block at that spawn"). Read-only, jq-free (awk only), sibling to
# aggregate_drop_rate. An absent sink reports records=0, NOT missing data. Parses by FIELD NAME, so the
# optional digest field never shifts a position; `blocks=` is line-final, so a source path containing
# spaces cannot truncate it. Per-agent label order is the fixed assembly order (deterministic output).
# Window: lines not yet unlinked — every contract-named spool (oldest first) plus the live log, i.e.
# one to two daemon cycles; older lines live only in the daemon's ingest table, which a shell reader
# does not query.
aggregate_manifest_coverage() {
  local -a sinks=()
  local spool=""
  for spool in "${INJECT_MANIFEST_LOG}".*.spool; do
    if [[ -f "${spool}" && "${spool#"${INJECT_MANIFEST_LOG}".}" =~ ${INJECT_MANIFEST_SPOOL_SUFFIX_RE} ]]; then
      sinks+=("${spool}")
    fi
  done
  if [[ -f "${INJECT_MANIFEST_LOG}" ]]; then
    sinks+=("${INJECT_MANIFEST_LOG}")
  fi
  if [[ ${#sinks[@]} -eq 0 ]]; then
    printf 'inject-scope-rules manifest-coverage: records=0 agents=0\n'
    return 0
  fi
  awk '
    / MANIFEST / {
      total++
      agent = "unknown"
      if (match($0, / agent=[^ ]+/)) { agent = substr($0, RSTART + 7, RLENGTH - 7) }
      if (!(agent in spawns)) { agents[++nagents] = agent }
      spawns[agent]++
      bi = index($0, " blocks=")
      if (bi > 0) {
        n = split(substr($0, bi + 8), parts, ";")
        for (j = 1; j <= n; j++) {
          lbl = parts[j]
          ci = index(lbl, ":")
          if (ci > 0) { lbl = substr(lbl, 1, ci - 1) }
          if (lbl != "") { kept[agent SUBSEP lbl]++ }
        }
      }
    }
    END {
      printf "inject-scope-rules manifest-coverage: records=%d agents=%d\n", total, nagents
      nl = split(roster, labels, " ")
      for (i = 1; i <= nagents; i++) {
        a = agents[i]
        line = ""
        for (j = 1; j <= nl; j++) {
          key = a SUBSEP labels[j]
          if (key in kept) { line = line (line == "" ? "" : ",") labels[j] ":" kept[key] }
        }
        printf "inject-scope-rules manifest-coverage: agent=%s spawns=%d blocks=%s\n", a, spawns[a], (line == "" ? "-" : line)
      }
    }
  ' roster="${MANIFEST_BLOCK_LABELS}" "${sinks[@]}" 2>/dev/null || true
  return 0
}

# Operator/doctor aggregation-query modes — dispatched BEFORE reading the SubagentStart envelope so
# `inject-scope-rules.sh --drop-rate` / `--manifest-coverage` never blocks on hook_read_input's cat.
# The hook path is invoked with NO args, so ${1:-} is empty and this is skipped there — which is also
# why NO manifest line is ever emitted in either introspection mode (free by construction).
case "${1:-}" in
  --drop-rate)
    aggregate_drop_rate
    exit 0
    ;;
  --manifest-coverage)
    aggregate_manifest_coverage
    exit 0
    ;;
  *) : ;; # hook path (no args) — fall through to the envelope read
esac

INPUT="$(hook_read_input)"
[[ "${INPUT}" == "{}" ]] && exit 0

AGENT_TYPE="$(hook_get_field "${INPUT}" "agent_type")"
[[ -z "${AGENT_TYPE}" ]] && exit 0

# Absent jq = system misconfiguration — fail-open.
if ! command -v jq >/dev/null 2>&1; then
  printf '[inject-scope-rules] jq not found on PATH; skipping injection (agent=%s)\n' "${AGENT_TYPE}" >&2
  exit 0
fi

# The spawn's registered type. A registered agent started as a named teammate carries the teammate's
# name in agent_type; lib/spawn_type.py is the one derivation of the registered type (the part
# slots, the budget hook and the recorder ask it too). It answers `registered` with a type only when
# the registry lists that type: the envelope's own, or the one the spawn's Agent call or sidecar
# names. Every block below, the canary arm and the MANIFEST then go by that type. A spawn whose type
# is not known at start goes by the envelope's name, or by the stand-in the owner answers for it: the
# emit block and the wiki-untrusted clause, no arm. The owner writes one UNRESOLVED line for it to
# ${HOOK_LOG_DIR}/spawn-type.diag.log.
# No python3, no library or any other answer leaves AGENT_TYPE as the envelope gave it.
IS_TYPE_UNRESOLVED=0
set_registered_agent_type() {
  local owner="${BASH_SOURCE[0]%/*}/lib/spawn_type.py" answer="" rest="" known=""
  command -v python3 >/dev/null 2>&1 || return 0
  [[ -f "${owner}" ]] || return 0
  # Four lines: verdict, type or stand-in, own name, reason.
  answer="$(python3 -I -S "${owner}" --bind --log --envelope <<<"${INPUT}" 2>/dev/null || true)"
  case "${answer}" in
    registered$'\n'*) ;;
    unresolved$'\n'*) IS_TYPE_UNRESOLVED=1 ;;
    *) return 0 ;;
  esac
  rest="${answer#*$'\n'}"
  known="${rest%%$'\n'*}"
  [[ "${known}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || return 0
  AGENT_TYPE="${known}"
}
set_registered_agent_type

# Extract a marked block from a rule file, dropping the two marker lines (must not reach the
# child). sed range + grep -vxF (not awk flag-range) for BSD/GNU portability. Empty on any
# failure (file/markers absent) — the caller treats empty as "block unavailable", not an error.
# Args: $1=src_file $2=marker_start $3=marker_end · stdout: block text (may be empty).
extract_block() {
  local src="${1}" start="${2}" end="${3}"
  [[ -f "${src}" ]] || return 0
  sed -n "/${start}/,/${end}/p" "${src}" 2>/dev/null \
    | grep -vxF "${start}" | grep -vxF "${end}" || true
}

# Extract a droppable scope block WHEN AGENT_TYPE is in the roster, emitting one fail-open
# diagnostic on an empty extraction (markers/file absent). Consolidates the roster-gated block
# sites; blocks stay independent — an empty one self-skips (a non-matching roster yields empty
# with no diagnostic). Args: $1=roster $2=src_file $3=marker_start $4=marker_end $5=label.
extract_scope_block() {
  local roster="${1}" src="${2}" start="${3}" end="${4}" label="${5}" block=""
  if [[ "${roster}" == *" ${AGENT_TYPE} "* ]]; then
    block="$(extract_block "${src}" "${start}" "${end}")"
    if [[ -z "${block}" ]]; then
      printf '[inject-scope-rules] %s block empty or markers absent in %s (agent=%s)\n' "${label}" "${src}" "${AGENT_TYPE}" >&2
    fi
  fi
  printf '%s' "${block}"
}

# The whole maxTurns line: one integer of at most four digits, quoted or not, with at most a comment behind it.
readonly MAX_TURNS_LINE_ERE="^maxTurns:[[:space:]]*[\"']?([0-9]{1,4})[\"']?([[:space:]]+#.*)?[[:space:]]*\$"

# Read the maxTurns integer from an agent's frontmatter. fail-open: un-derivable agent_type,
# file absent, or field missing/non-integer → empty stdout (caller treats empty as "no meter").
# agent_type is sanitized to a path-safe basename before interpolation (LLM01 — the SubagentStart
# envelope is external payload; a forged agent_type must not escape AGENTS_DIR via "../").
# Args: $1=agent_type · stdout: maxTurns integer (may be empty).
read_max_turns() {
  local agent_type="${1}" safe_type frontmatter_file line
  safe_type="$(hook_path_safe_key "${agent_type}")"
  [[ -z "${safe_type}" ]] && return 0
  # A name that only spells an agent once characters are cut from it is not that agent.
  [[ "${safe_type}" == "${agent_type}" ]] || return 0
  frontmatter_file="${AGENTS_DIR}/${safe_type}.md"
  [[ -f "${frontmatter_file}" ]] || return 0
  # Between the two frontmatter fences only: a body line that starts the same way sets nothing.
  line="$(awk '/^---[[:space:]]*$/ { if (++fence == 2) exit; next } !fence { exit } /^maxTurns:/ { print; exit }' \
    "${frontmatter_file}" 2>/dev/null || true)"
  [[ "${line}" =~ ${MAX_TURNS_LINE_ERE} ]] || return 0
  printf '%s\n' "${BASH_REMATCH[1]}"
}

# The longest directory text the meter carries: with it, and a maxTurns of four digits, the emit and
# meter pair stays under the 2048B preview. METER_DIR_IN_WORDS keeps to it too.
readonly METER_DIR_MAX_CHARS=71
readonly METER_DIR_IN_WORDS="the session's own progress directory, the one progress-tracker.sh reads"

# The checkpoint directory as the meter names it: the progress tracker's own (scripts/lib/
# claude-memory-dir.sh → ga_get_progress_dir), with placeholders for the home path. The block reaches a
# subagent as harness text and is never shed, while a project's settings can set CLAUDE_CONFIG_DIR: only
# an absolute path of ASCII letters, digits and / . _ -, within METER_DIR_MAX_CHARS, is printed — no
# value can add a sentence. A configured directory that is not printed, or that no library is there to
# derive, gives METER_DIR_IN_WORDS: the charter's default path would name a place the tracker does not read.
# stdout: the directory text, a path ending in a slash or the words.
get_meter_checkpoint_dir() {
  # byte order, so the letter ranges hold ASCII letters alone
  local LC_ALL=C project='<home-encoded>' dir="" lib="${_HOOK_UTILS_SCRIPTS_LIB}/claude-memory-dir.sh"
  # shellcheck disable=SC2088  # the tilde is literal path text
  local text="~/.claude/projects/${project}/memory/"
  if [[ -n "${GA_PROGRESS_DIR:-}${CLAUDE_CONFIG_DIR:-}" ]]; then
    text="${METER_DIR_IN_WORDS}"
  fi
  if [[ -r "${lib}" ]]; then
    # shellcheck source-path=SCRIPTDIR source=../scripts/lib/claude-memory-dir.sh
    source "${lib}"
    dir="$(ga_get_progress_dir '~' "${project}")"
    dir="${dir%/}/"
  fi
  if [[ "${dir}" == /* && "${dir//${project}/}" != *[!A-Za-z0-9/._-]* ]] && ((${#dir} <= METER_DIR_MAX_CHARS)); then
    text="${dir}"
  fi
  printf '%s\n' "${text}"
}

# Build the budget-meter advisory for a known maxTurns budget. The 80%-checkpoint figure is
# the documented working-ceiling (GLOBAL_RULES Turn Budget & Graceful Exit), stated in TURNS
# (maxTurns is a turn cap, not a tool_use cap) — the meter the agent otherwise lacks at runtime.
#
# WHY THIS WORDING IS STILL A SHELL LITERAL (a marker block in shared-turn-budget.md is the right
# home, and it is a MEASURED test-harness blocker, not a design objection, that keeps it here):
# extract_block returns literal text with no substitution step, so a marker block needs two
# placeholders this function fills — mechanically fine (plain parameter expansion, no eval) and
# byte-neutral, since the substituted output is identical to these lines. What blocks it is the
# fixture shape of hooks/test/inject-scope-rules.bats: its run_hook_full driver is the only
# meter-ENABLED driver in that suite and it synthesizes BOTH the budget source AND the agents dir in
# BATS_TEST_TMPDIR, so a meter sourced from ANY markdown file — shared-turn-budget.md or
# GLASS_ATRIUM_GLOBAL_RULES.md alike — extracts empty there and reds 9 tests. Landing the move means
# writing the marker pair into that fixture writer first; doing it any other way (a source path the
# fixture cannot override) would defeat the isolation those tests exist to provide.
# The residual honestly stated: this wording is a compressed copy of GLASS_ATRIUM_GLOBAL_RULES.md →
# "### Turn Budget & Graceful Exit", and keeping the two in step is a MANUAL obligation with NO
# mechanical check. shared-turn-budget.md → "## Meter block (NOT sourced here yet)" carries the
# reciprocal pointer so the drift is at least visible from the corpus side.
# Args: $1=max_turns (integer) · stdout: the meter block text.
build_meter_block() {
  local max_turns="${1}" ceiling=0 checkpoint_dir
  checkpoint_dir="$(get_meter_checkpoint_dir)"
  # 80% working ceiling, integer floor (e.g. 40→32, 25→20, 3→2). max_turns is a non-empty
  # digit string (read_max_turns); ceiling is default-initialized
  # above so no arithmetic edge leaves it unbound under set -u. Force base-10: a leading-zero
  # value like 040 re-reads as OCTAL under a bare $(( 040 )); 10# keeps it decimal (consistency
  # with advisory-subagent-budget.sh).
  ceiling=$((10#${max_turns} * 8 / 10))
  printf '%s\n' \
    "**Turn-budget meter (auto-injected · GLOBAL_RULES Turn Budget & Graceful Exit)**" \
    "- Your maxTurns hard cap is ${max_turns} turns (a turn cap, not a tool_use cap). Hitting it ends the run mid-tool-use → no [COMPLETION] block → costly orchestrator recovery." \
    "- Working ceiling = ${ceiling} turns (80% of cap). Near ${ceiling}, wrap up as below; do not push to the hard cap." \
    "- On approach: finish the current write (no partial files), checkpoint done/remaining with Write/Edit to progress-{task}.md in ${checkpoint_dir} (Bash-only agent: put done/remaining in summary; the orchestrator writes the file), then emit a terminal [COMPLETION] block with result: needs_context and a 1-line resume point in summary. (schema-mode: block in completion_block, StructuredOutput still the LAST call.)" \
    "- Splitting > truncation: a clean needs_context handoff resumes cleanly; a hard-cap kill does not."
}

# Build the always-on [COMPLETION] emit-format directive. Static text (no args) for EVERY
# subagent, INDEPENDENT of SUBAGENT_BUDGET_METER_OFF + maxTurns (NOT folded into build_meter_block
# / read_max_turns, whose kill-switch + maxTurns coupling would leave workflow subagents
# uncovered). WHY: schema-mode spawns emit NO text-channel [COMPLETION] block (the engine consumes
# only StructuredOutput); the recorder recovers the writer fields from the SO input's completion_block
# field, so this directive names that field for schema-mode + delivers the strict multi-line contract
# to the text-channel (manual) path. The manual path keeps the print-block-then-emit discipline;
# schema-mode supersedes it with the completion_block field. stdout: block text.
#
# WHY THIS ONE STAYS A SHELL LITERAL (a DIFFERENT reason from the meter's — that one is blocked on a
# test fixture and would otherwise move; this one should not move at all as the hook stands today):
# every other injected block tolerates absence — a roster block self-skips, the meter has three
# pre-existing empty paths. This one does not. It is assembled FIRST, is never a drop candidate, and
# is the PRIMARY fix for the schema-mode non-emission class, so "never fails to build" is a property
# it is REQUIRED to have. extract_block returns EMPTY on a missing file or a renamed marker and this
# hook cannot block a spawn (fail-open by contract), so extraction would convert a guaranteed-present
# recorder-critical directive into a silently-losable one, with no runtime channel to notice.
# Keeping a literal FALLBACK behind an extraction is not the answer either — that re-creates exactly
# the un-greppable copy the extraction was meant to remove, at twice the surface.
# The residual honestly stated: this block's wording is a compressed copy of
# rules/glass-atrium/core-outcome-record.md → "Completion Report Output Obligation", and keeping the
# two in step is a MANUAL obligation with NO mechanical check — nothing greps a shell literal. That
# file carries the reciprocal pointer so an editor of the rule at least sees that this copy exists.
# Moving it needs a source seam the test harness can sandbox, which means editing the suites below.
# BYTE-BUDGET: this printf'd block is byte-budgeted — the 9984B injection ceiling (it is a term of
# the nodrop byte pin) + the EMIT+METER 2048B ~2KB-preview cap. Any
# rewording MUST re-run hooks/test/inject-scope-rules-nodrop.bats
# and hooks/test/inject-scope-rules.bats before commit.
build_emit_format_block() {
  printf '%s\n' \
    "**[COMPLETION] emit format (auto-injected · REQUIRED by the outcome recorder)**" \
    "- Print the [COMPLETION] block MULTI-LINE: the [COMPLETION] tag ALONE on its own line, EACH field (result / task_type / metric_pass / confidence / summary / …) on its OWN line, closed by a [/COMPLETION] sentinel ALONE on its own line." \
    "- The inline single-line form ([COMPLETION] k: v | k: v | …) is NOT sanctioned — multi-line stays REQUIRED — but a well-formed inline emit is salvaged (parse_tier=1 fallback), not discarded; only a truly unparseable emit is synthesized (done_with_concerns / low). Schema/workflow (ultracode) spawns MUST use multi-line." \
    "- SCHEMA-MODE / WORKFLOW (ultracode) agents: your StructuredOutput call IS the terminal deliverable — you MUST call StructuredOutput as the LAST action. When the schema has a completion_block string field, put the full multi-line [COMPLETION] block there — the recorder recovers it (the RELIABLE path; a printed text turn does NOT survive the engine). A schema-mode run that ends without calling StructuredOutput is a hard engine error (the run throws), not a graceful finish."
}

# Byte length of a string (wc -c counts bytes, locale-independent); tr strips BSD wc's leading
# whitespace to a bare integer. Used to enforce INJECT_CTX_MAX_BYTES byte-accurately.
# Args: $1=string · stdout: byte count integer.
byte_len() {
  printf '%s' "${1}" | wc -c | tr -cd '0-9'
}

# Append a persisted drop-marker line. Fail-open: EVERY statement is guarded (|| true / || return 0
# / if-then) so a logging glitch can NEVER trip set -e → the ERR trap → a spawn-suppressing exit
# (a logging failure must not cost the injection). Bounded: the log is removed once it crosses
# INJECT_DROP_LOG_MAX_BYTES (cheap soft rotation). Args: $1=dropped block label $2=pre-drop byte
# size (DF-15: the OFFENDING over-ceiling total that prompted the drop, NOT the shrunk post-drop size)
# $3=event token (optional, default DROP; MARKERLOST for an omitted marker — a DISTINCT word so the
# aggregate_drop_rate ' DROP ' grep never counts it as a full drop).
append_drop_log() {
  local block="${1}" pre_drop_bytes="${2}" event="${3:-DROP}" log_dir="${INJECT_DROP_LOG%/*}" sz="" ts="" pdb="" overage=0
  mkdir -p "${log_dir}" 2>/dev/null || return 0
  if [[ -f "${INJECT_DROP_LOG}" ]]; then
    sz="$(wc -c <"${INJECT_DROP_LOG}" 2>/dev/null | tr -cd '0-9' || true)"
    if [[ -n "${sz}" && "${sz}" -gt "${INJECT_DROP_LOG_MAX_BYTES}" ]]; then
      # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
      if ga_guard_path "${INJECT_DROP_LOG}"; then
        rm -f -- "${INJECT_DROP_LOG:?}"
      fi || true
    fi
  fi
  # Byte overage = how far the pre-drop assembly exceeded the ceiling (the record names it explicitly,
  # not only the raw sizes). Sanitize pre_drop_bytes to digits first so a non-numeric arg can never
  # trip the arithmetic → the fail-open ERR trap → a spawn-suppressing exit.
  pdb="$(printf '%s' "${pre_drop_bytes}" | tr -cd '0-9')"
  [[ -z "${pdb}" ]] && pdb=0
  overage=$((10#${pdb} - INJECT_CTX_MAX_BYTES))
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  printf '%s [inject-scope-rules] %s agent=%s block=%s pre_drop_bytes=%s ceiling=%s overage_bytes=%s\n' \
    "${ts}" "${event}" "${AGENT_TYPE}" "${block}" "${pre_drop_bytes}" "${INJECT_CTX_MAX_BYTES}" "${overage}" \
    >>"${INJECT_DROP_LOG}" 2>/dev/null || true
  return 0
}

# AM-T16: map a shed block label to its Read-resolvable rule-doc source path. Returns the SAME
# *_SRC_FILE constant the block was extracted from, so a marker path can never drift from the real
# source. Args: $1=block label · stdout: source path (empty for an unknown label).
marker_source_path() {
  case "${1}" in
    budget-dev | budget-analysis) printf '%s' "${BUDGET_SRC_FILE}" ;;
    wiki-untrusted) printf '%s' "${WIKI_UNTRUSTED_SRC_FILE}" ;;
    *) : ;; # unknown label → no path
  esac
}

# AM-T16: append one shed-block entry to the running (semicolon-joined, single-line) marker-entry
# list; each entry carries its block's resolvable source path. Args: $1=existing entries $2=block
# label · stdout: joined.
append_marker_entry() {
  local existing="${1}" label="${2}" entry="" src_path
  if [[ "${label}" == "canary" ]]; then
    # A Read of the file would hand a shed spawn the text its record marks undelivered.
    entry="canary: trial text, not recoverable by Read"
  else
    src_path="$(marker_source_path "${label}")"
    entry="${label}: ${src_path}"
  fi
  if [[ -z "${existing}" ]]; then
    printf '%s' "${entry}"
  else
    printf '%s; %s' "${existing}" "${entry}"
  fi
}

# T16: build the single-line, post-loop drop marker naming each shed block. The count field is
# fixed-width (%02d padded) so a variable count can never nudge the marker across the reserve
# boundary. AM-T16: the header states ONCE that a listed source path MAY be Read to recover the
# dropped guidance (per-rule-doc-block paths carried in the entries). Args: $1=shed count $2=entries.
build_drop_marker() {
  local count="${1}" entries="${2}" padded
  # count is shed_count — an integer accumulated only via $((shed_count + 1)) — so the width format
  # cannot fail; no error fallback needed.
  printf -v padded '%02d' "${count}"
  printf '**Injection shed %s (auto-injected — you MAY Read a listed source path to recover it):** %s.' \
    "${padded}" "${entries}"
}

# T16: was the block for a shed label ACTUALLY present (non-empty) in the assembly? Reads the
# module-level *_BLOCK variables (set before the loop). Only a present-then-shed block is a REAL
# shed the marker should name — naming an absent block would claim a phantom drop + phantom AM-T16
# path. Each branch ends on the [[ ]] so the function returns its truth value (set -e safe in an
# `if` condition). Args: $1=block label · returns: 0 if present, 1 otherwise.
block_is_present() {
  case "${1}" in
    wiki-untrusted) [[ -n "${WIKI_UNTRUSTED_BLOCK}" ]] ;;
    budget-analysis) [[ -n "${BUDGET_ANALYSIS_BLOCK}" ]] ;;
    budget-dev) [[ -n "${BUDGET_DEV_BLOCK}" ]] ;;
    canary) [[ -n "${CANARY_BLOCK}" ]] ;;
    *) return 1 ;;
  esac
}

# Increment the injection-attempted spawn counter — the drop-rate DENOMINATOR. Separate from the drop
# sink so a no-drop spawn advances the denominator WITHOUT writing a drop record. Fail-open on every
# statement (a counter glitch must never break the spawn nor alter injected content — AC4). Read-
# modify-write races are acceptable for an approximate observability rate (drops are rare).
increment_spawn_attempts() {
  local dir="${INJECT_SPAWN_COUNTER%/*}" cur="" next=0
  mkdir -p "${dir}" 2>/dev/null || return 0
  if [[ -f "${INJECT_SPAWN_COUNTER}" ]]; then
    cur="$(tr -cd '0-9' <"${INJECT_SPAWN_COUNTER}" 2>/dev/null || true)"
  fi
  [[ -z "${cur}" ]] && cur=0
  next=$((10#${cur} + 1))
  printf '%s\n' "${next}" >"${INJECT_SPAWN_COUNTER}" 2>/dev/null || return 0
  return 0
}

# sha256 hex of stdin, OPTIONAL BY CONTRACT. The tool is PROBED behind a conditional and its output
# captured with an unconditional-success fallback; absence returns empty and the caller treats that as
# no digest. An unguarded call to a missing tool would trip the ERR trap — precisely the fail-open
# violation this hook's discipline exists to prevent. stdout: hex or empty.
get_stdin_digest() {
  local cmd="${INJECT_MANIFEST_DIGEST_CMD}"
  if [[ -z "${cmd}" ]]; then
    if command -v shasum >/dev/null 2>&1; then
      cmd="shasum"
    elif command -v sha256sum >/dev/null 2>&1; then
      cmd="sha256sum"
    fi
  fi
  # No tool → drain stdin, so the writer upstream never dies of SIGPIPE under pipefail.
  if [[ -z "${cmd}" ]] || ! command -v "${cmd}" >/dev/null 2>&1; then
    cat >/dev/null 2>&1 || true
    return 0
  fi
  case "${cmd##*/}" in
    shasum) "${cmd}" -a 256 2>/dev/null | awk '{ print $1 }' || true ;;
    *) "${cmd}" 2>/dev/null | awk '{ print $1 }' || true ;;
  esac
}

# C03: digest of the assembled context; empty → the caller omits the field. Args: $1=assembled context.
manifest_digest() {
  printf '%s' "${1}" | get_stdin_digest
}

# Epoch-seconds mtime of $1: BSD `stat -f %m`, then GNU `stat -c %Y`. GNU reads -f as --file-system,
# so output other than one integer counts as unread. stdout: mtime or empty.
get_file_mtime() {
  local mtime=""
  mtime="$(stat -f %m "${1}" 2>/dev/null || true)"
  [[ -n "${mtime}" && "${mtime}" != *[!0-9]* ]] || mtime="$(stat -c %Y "${1}" 2>/dev/null || true)"
  if [[ -n "${mtime}" && "${mtime}" != *[!0-9]* ]]; then printf '%s' "${mtime}"; fi
}

# 0 when the canary directory lists an entry named exactly $1, compared byte for byte — one in-shell
# listing per spawn, sized by the daemon-swept directory. Opening the path alone would resolve through
# the volume's case and Unicode folding, so a variant name would deliver on one install and not another.
has_canary_entry() {
  local entry=""
  for entry in "${CANARY_DIR}"/*; do
    if [[ "${entry##*/}" == "${1}" ]]; then return 0; fi
  done
  return 1
}

# 0 when $1 is a regular file (no symlink) within the size bound.
is_canary_file_readable() {
  local size=""
  [[ -f "${1}" && ! -L "${1}" ]] || return 1
  size="$(wc -c <"${1}" 2>/dev/null | tr -cd '0-9' || true)"
  [[ -n "${size}" && "${size}" -le "${CANARY_FILE_MAX_BYTES}" ]]
}

# 0 when the mtime of $1 lies less than the maximum lease before now ($2, epoch seconds) and at most
# CANARY_MTIME_SKEW_SECONDS after it. An unread mtime reads as not current.
is_canary_file_current() {
  local now="${2}" mtime=""
  mtime="$(get_file_mtime "${1}")"
  [[ -n "${mtime}" ]] || return 1
  ((mtime - now <= CANARY_MTIME_SKEW_SECONDS && now - mtime < CANARY_MAX_LEASE_MINUTES * 60))
}

# Decimal salt of canary JSON $1 — one top-level object whose salt is a non-negative integer, printed
# in canonical decimal (the daemon's str(salt)); a form jq prints otherwise reads as no salt.
# stdout: salt or empty.
get_canary_salt() {
  local salt=""
  salt="$(printf '%s' "${1}" | jq -ser '
    if length == 1 then .[0] else empty end
    | if type == "object" and (.salt | type == "number" and . >= 0 and . == floor)
    then .salt else empty end' 2>/dev/null || true)"
  if [[ "${salt}" =~ ^(0|[1-9][0-9]*)$ ]]; then printf '%s' "${salt}"; fi
}

# Arm of salt $1 and agent_id $2: sha256 over the bytes `printf '%s%s'` writes, mod 2 — the parity of
# the last hex digit; 1 = treatment. No digest tool → empty: the daemon's recomputation is the arm.
# stdout: 0, 1 or empty.
get_canary_arm() {
  local digest=""
  digest="$(printf '%s%s' "${1}" "${2}" | get_stdin_digest)"
  [[ "${digest}" =~ ^[0-9a-f]{64}$ ]] || return 0
  printf '%s' "$((16#${digest: -1} % 2))"
}

# Stored text hash of canary JSON $1 at now $2 (epoch seconds) when well-formed and in lease, else
# empty: exactly one top-level value (a stream of several is refused, as Python json.load refuses it),
# holding a non-negative integer salt, a NUL-free string text, a 64-hex hash and an expiry ahead of now
# by at most the maximum lease. stdout: hash or empty.
get_canary_stored_hash() {
  printf '%s' "${1}" | jq -ser --argjson now "${2}" --argjson max_lease "$((CANARY_MAX_LEASE_MINUTES * 60))" '
    if length == 1 then .[0] else empty end
    | if type == "object"
      and (.salt | type == "number" and . >= 0 and . == floor)
      and (.text | type == "string" and index("\u0000") == null)
      and (.text_sha256 | type == "string" and test("^[0-9a-f]{64}$"))
      and (.expires_at | type == "number" and . > $now and . <= $now + $max_lease)
    then .text_sha256 else empty end' 2>/dev/null || true
}

# Read this agent's canary file: its readable salt and this spawn's arm into CANARY_SALT and
# CANARY_ARM, then, for a treatment-arm spawn only, the block under the file contract. agent_id
# `unknown` is excluded — no salt, no arm. The content is read ONCE, so every check sees one snapshot
# of a file the daemon replaces by rename.
set_canary_block() {
  local safe_type="" now="" raw=""
  IS_CANARY_DELIVERABLE=0
  CANARY_BLOCK=""
  CANARY_SALT=""
  CANARY_ARM=""
  CANARY_HASH=""
  safe_type="$(hook_path_safe_key "${AGENT_TYPE}")"
  CANARY_FILE="${CANARY_DIR}/${safe_type}.json"
  now="$(date +%s 2>/dev/null || true)"
  [[ -n "${safe_type}" && -n "${now}" && "${now}" != *[!0-9]* && "${MANIFEST_AGENT_ID}" != "unknown" ]] || return 0
  # A name that only spells an agent once characters are cut from it gets no arm of that agent's.
  [[ "${safe_type}" == "${AGENT_TYPE}" ]] || return 0
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  has_canary_entry "${safe_type}.json" || return 0
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  is_canary_file_readable "${CANARY_FILE}" || return 0
  # Every capture guards its own failure inside the substitution: errtrace runs the ERR trap there.
  raw="$(cat -- "${CANARY_FILE}" 2>/dev/null || true)"
  CANARY_SALT="$(get_canary_salt "${raw}")"
  [[ -n "${CANARY_SALT}" ]] || return 0
  CANARY_ARM="$(get_canary_arm "${CANARY_SALT}" "${MANIFEST_AGENT_ID}")"
  [[ "${CANARY_ARM}" == "1" ]] || return 0
  set_canary_delivery "${raw}" "${now}"
}

# Install root of this hook: its own real directory's parent, each file-level symlink followed (bash
# 3.2 has no readlink -f), so a hook reached through a link still finds the tree it ships in. stdout:
# the root, or empty when unresolvable.
get_hook_install_root() {
  local src="${BASH_SOURCE[0]}" dir="" target=""
  while [[ -L "${src}" ]]; do
    dir="$(cd -P -- "${src%/*}" 2>/dev/null && pwd -P)" || return 0
    target="$(readlink -- "${src}" 2>/dev/null)" || return 0
    case "${target}" in
      /*) src="${target}" ;;
      *) src="${dir}/${target}" ;;
    esac
  done
  [[ "${src}" == */* ]] || src="./${src}"
  (cd -P -- "${src%/*}/.." 2>/dev/null && pwd -P) || true
}

# 0 when canary JSON $1 for agent key $2 carries the daemon's seal: the signing module's verify-canary
# on these exact bytes (stdin — no second open a writer could race) exits 0. It reads the key under the
# same data root this hook reads the canary directory from (HOOK_DATA_DIR = ${GA_DATA_ROOT}/data), the
# root the daemon wrote both under. No python3, no module, no key, an unsealed or foreign file → 1.
is_canary_sealed() {
  local root="" module=""
  command -v python3 >/dev/null 2>&1 || return 1
  root="$(get_hook_install_root)"
  [[ -n "${root}" ]] || return 1
  module="${root}/${CANARY_VERIFY_MODULE_REL}"
  [[ -f "${module}" && ! -L "${module}" ]] || return 1
  printf '%s' "${1}" | GA_DATA_ROOT="${HOOK_DATA_DIR%/data}" python3 -I -S "${module}" verify-canary - "${2}" >/dev/null 2>&1
}

# Treatment-arm delivery of canary JSON $1 at now $2: IS_CANARY_DELIVERABLE=1 only when the file is
# current, well-formed and in lease, sha256 of its exact text bytes (a trailing newline counts, as in
# the daemon's Python hashlib) equals the stored hash, the text fits CANARY_MAX_BYTES, and the daemon's
# seal verifies over the same bytes (is_canary_sealed — a file any other process wrote never does). No
# digest tool → no match. Otherwise no block.
# The text is the rendered block, delivered verbatim: no hook-side wrapper, so an empty text adds zero
# bytes and pre-registration sizes exactly what is delivered.
set_canary_delivery() {
  local raw="${1}" now="${2}" stored="" computed="" text="" text_bytes="" key=""
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  is_canary_file_current "${CANARY_FILE}" "${now}" || return 0
  stored="$(get_canary_stored_hash "${raw}" "${now}")"
  [[ -n "${stored}" ]] || return 0
  # The appended dot survives the capture, so a text ending in a newline keeps it; no dot → jq failed.
  # A stored hash implies a NUL-free text, so the captured variable holds every text byte.
  text="$({ printf '%s' "${raw}" | jq -j '.text' 2>/dev/null && printf '.'; } || true)"
  [[ "${text}" == *. ]] || return 0
  text="${text%.}"
  computed="$(printf '%s' "${text}" | get_stdin_digest)"
  [[ "${computed}" == "${stored}" ]] || return 0
  text_bytes="$(byte_len "${text}")"
  [[ "${text_bytes}" -le "${CANARY_MAX_BYTES}" ]] || return 0
  # Last, as the one check that starts an interpreter: only a file every cheaper check passed gets here.
  # The key is the file's own name, which the daemon seals each file under.
  key="${CANARY_FILE##*/}"
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  is_canary_sealed "${raw}" "${key%.json}" || return 0
  CANARY_BLOCK="${text}"
  CANARY_HASH="${stored}"
  IS_CANARY_DELIVERABLE=1
}

# C03: the Read-resolvable source a kept block came from. Delegates the rule-doc blocks to
# marker_source_path (one declaration, so a manifest path can never drift from the extraction source)
# and adds the two the drop marker never needs: emit/meter are printf'd in THIS file.
# Args: $1=block label · stdout: source path.
manifest_block_source() {
  case "${1}" in
    emit | meter) printf '%s' "${BASH_SOURCE[0]}" ;; # the two blocks still authored in shell — see build_emit_format_block
    canary) printf '%s' "${CANARY_FILE}" ;;
    *) marker_source_path "${1}" ;;
  esac
}

# C03: did this block survive into the emitted context? Mirrors assemble_ctx's per-block condition
# exactly (keep-flag AND non-empty), so the manifest can never name a block the child did not receive.
# Args: $1=block label · returns: 0 when kept, 1 otherwise.
manifest_block_kept() {
  case "${1}" in
    emit) [[ -n "${EMIT_BLOCK}" ]] ;;
    meter) [[ -n "${METER_BLOCK}" ]] ;;
    wiki-untrusted) [[ "${keep_wiki_untrusted}" -eq 1 && -n "${WIKI_UNTRUSTED_BLOCK}" ]] ;;
    budget-dev) [[ "${keep_budget_dev}" -eq 1 && -n "${BUDGET_DEV_BLOCK}" ]] ;;
    budget-analysis) [[ "${keep_budget_analysis}" -eq 1 && -n "${BUDGET_ANALYSIS_BLOCK}" ]] ;;
    # An empty text adds no bytes, so the drop loop's flag flip never sheds it: delivered stays 1.
    canary) [[ "${IS_CANARY_DELIVERABLE}" -eq 1 ]] && [[ "${keep_canary}" -eq 1 || -z "${CANARY_BLOCK}" ]] ;;
    *) return 1 ;;
  esac
}

# C03: the ordered "label:source_path" list of kept blocks, semicolon-joined. Order is the assembly
# display order, so the record reads as the child saw it. stdout: the joined list (may be empty).
build_manifest_blocks() {
  local joined="" label src
  local labels
  # Strict-mode IFS is $'\n\t', so the space-separated roster needs an explicit split.
  IFS=' ' read -r -a labels <<<"${MANIFEST_BLOCK_LABELS}"
  for label in "${labels[@]}"; do
    # Pure predicate → the if-condition disabling set -e (SC2310) is intended, as in the drop loop.
    # shellcheck disable=SC2310
    if manifest_block_kept "${label}"; then
      src="$(manifest_block_source "${label}")"
      if [[ -z "${joined}" ]]; then
        joined="${label}:${src}"
      else
        joined="${joined};${label}:${src}"
      fi
    fi
  done
  printf '%s' "${joined}"
}

# C03: append the one-line positive-injection manifest. Fail-open on EVERY statement (identical idiom
# to append_drop_log — a logging glitch must never trip the ERR trap into a spawn-suppressing exit) and
# bounded by its OWN backstop. `blocks=` is LAST so a source path containing spaces cannot truncate the
# preceding fields; agent_id / session_id / agent_type come from the external envelope, so each is
# reduced to a path-safe key before it reaches the record (LLM01 — and it keeps every other field
# space-free).
# Args: $1=assembled context $2=assembled byte size.
append_manifest_log() {
  local ctx="${1}" ctx_size="${2}" log_dir="${INJECT_MANIFEST_LOG%/*}"
  local ts="" session_id="" safe_type="" digest="" digest_field="" exposure="" blocks=""
  mkdir -p "${log_dir}" 2>/dev/null || return 0
  delete_manifest_log_past_backstop
  # Each helper is internally guarded and always exits 0 (the codebase idiom for an in-hook call — a
  # `|| true` here would only add an SC2310 set -e suppression that buys nothing).
  session_id="$(get_manifest_envelope_key "session_id")"
  safe_type="$(hook_path_safe_key "${AGENT_TYPE}")"
  [[ -z "${safe_type}" ]] && safe_type="unknown"
  digest="$(manifest_digest "${ctx}")"
  [[ -n "${digest}" ]] && digest_field=" digest=${digest}"
  exposure="$(get_canary_exposure_fields)"
  blocks="$(build_manifest_blocks)"
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  printf '%s [inject-scope-rules] MANIFEST agent_id=%s session_id=%s agent=%s ctx_bytes=%s%s%s blocks=%s\n' \
    "${ts}" "${MANIFEST_AGENT_ID}" "${session_id}" "${safe_type}" "${ctx_size}" "${digest_field}" \
    "${exposure}" "${blocks}" >>"${INJECT_MANIFEST_LOG}" 2>/dev/null || true
  return 0
}

# The canary exposure fields of this spawn, space-led: the arm and salt the hook read (`none` when
# unread), whether the canary block reached the child, and the hash of the text it delivered.
get_canary_exposure_fields() {
  local delivered=0 delivered_hash="none"
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if manifest_block_kept "canary"; then
    delivered=1
    delivered_hash="${CANARY_HASH}"
  fi
  printf ' arm=%s salt_id=%s delivered=%s delivered_hash=%s' \
    "${CANARY_ARM:-none}" "${CANARY_SALT:-none}" "${delivered}" "${delivered_hash}"
}

# Spawn-path backstop: delete the live log once it passes INJECT_MANIFEST_LOG_MAX_BYTES. Fail-open.
delete_manifest_log_past_backstop() {
  local sz=""
  [[ -f "${INJECT_MANIFEST_LOG}" ]] || return 0
  sz="$(wc -c <"${INJECT_MANIFEST_LOG}" 2>/dev/null | tr -cd '0-9' || true)"
  if [[ -n "${sz}" && "${sz}" -gt "${INJECT_MANIFEST_LOG_MAX_BYTES}" ]]; then
    # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
    if ga_guard_path "${INJECT_MANIFEST_LOG}"; then
      rm -f -- "${INJECT_MANIFEST_LOG:?}"
    fi || true
  fi
  return 0
}

# Envelope field $1 as a path-safe key; `unknown` when absent or reduced to nothing.
get_manifest_envelope_key() {
  local raw="" key=""
  raw="$(hook_get_field "${INPUT}" "${1}")"
  key="$(hook_path_safe_key "${raw}")"
  printf '%s' "${key:-unknown}"
}

# Append block $1 to CTX after a blank-line delimiter; an empty block adds nothing, and the first
# present block seeds CTX without a leading blank line. Appends in place rather than through a command
# substitution, which would strip a trailing newline the canary text carries.
append_ctx_block() {
  if [[ -z "${1}" ]]; then
    return 0
  fi
  if [[ -n "${CTX}" ]]; then
    CTX="${CTX}"$'\n\n'"${1}"
  else
    CTX="${1}"
  fi
}

# Assemble additionalContext into CTX: the two NON-DROPPABLE blocks first (EMIT-FORMAT, then METER),
# then the wiki-untrusted security clause (H2/R2 — displayed high, right after the meter, so a
# Bash-holding wiki-reader sees it prominently), the droppable budget blocks in display order
# (budget-dev, budget-analysis), and the canary block last, each gated by its keep-flag. Reads the
# module-level *_BLOCK variables.
# Emit-first/meter-second is load-bearing: both must survive the 2KB preview, so neither may sit
# behind a larger droppable block. Emit leads as the PRIMARY fix.
# Args: $1=keep_budget_dev $2=keep_budget_analysis $3=keep_wiki_untrusted $4=keep_canary (each 0/1).
# Every call site passes all four positionally — a mismatched site does not fail, it shifts the flags.
# DROP PRIORITY (distinct from display order): wiki-untrusted is the FIRST block the drop loop sheds
# under ceiling pressure (its light roster never overflows, so this is inert in practice), then the two
# budget blocks (DISJOINT rosters make their mutual order inert), then the canary — the last droppable
# block, ahead of the non-droppable emit and meter pair.
assemble_ctx() {
  local keep_budget_dev="${1}" keep_budget_analysis="${2}" keep_wiki_untrusted="${3}" keep_canary="${4}"
  CTX=""
  append_ctx_block "${EMIT_BLOCK}"
  append_ctx_block "${METER_BLOCK}"
  if [[ "${keep_wiki_untrusted}" -eq 1 ]]; then
    append_ctx_block "${WIKI_UNTRUSTED_BLOCK}"
  fi
  if [[ "${keep_budget_dev}" -eq 1 ]]; then
    append_ctx_block "${BUDGET_DEV_BLOCK}"
  fi
  if [[ "${keep_budget_analysis}" -eq 1 ]]; then
    append_ctx_block "${BUDGET_ANALYSIS_BLOCK}"
  fi
  if [[ "${keep_canary}" -eq 1 ]]; then
    append_ctx_block "${CANARY_BLOCK}"
  fi
}

# Budget blocks — each extracted only when AGENT_TYPE is in that block's roster (an empty extraction
# self-skips with a fail-open diagnostic; see extract_scope_block). budget-dev = DEV(9, minus daemon
# carriers) · budget-analysis = 6 curated analysis consumers, one shared-turn-budget.md source. Blocks
# are independent — a missing one never suppresses the others.
BUDGET_DEV_BLOCK="$(extract_scope_block "${BUDGET_DEV_AGENTS}" "${BUDGET_SRC_FILE}" "${BUDGET_DEV_MARKER_START}" "${BUDGET_DEV_MARKER_END}" "budget-dev")"
BUDGET_ANALYSIS_BLOCK="$(extract_scope_block "${BUDGET_ANALYSIS_AGENTS}" "${BUDGET_SRC_FILE}" "${BUDGET_ANALYSIS_MARKER_START}" "${BUDGET_ANALYSIS_MARKER_END}" "budget-analysis")"

# wiki-untrusted security clause (H2/R2) — roster-gated to the Bash-holding wiki-reader cluster (an
# empty extraction self-skips for every other agent). A spawn whose type is not known gets it too: it
# may be one of that cluster.
wiki_untrusted_roster="${WIKI_UNTRUSTED_AGENTS}"
if [[ "${IS_TYPE_UNRESOLVED}" -eq 1 ]]; then wiki_untrusted_roster=" ${AGENT_TYPE} "; fi
WIKI_UNTRUSTED_BLOCK="$(extract_scope_block "${wiki_untrusted_roster}" "${WIKI_UNTRUSTED_SRC_FILE}" "${WIKI_UNTRUSTED_MARKER_START}" "${WIKI_UNTRUSTED_MARKER_END}" "wiki-untrusted")"

# The envelope agent_id the MANIFEST records — the same reduced string the canary arm hashes.
MANIFEST_AGENT_ID="$(get_manifest_envelope_key "agent_id")"

# Canary block — a treatment-arm spawn whose agent's canary file meets the contract (empty otherwise).
set_canary_block

# Emit-format block — ALL subagents (universal, ALWAYS-ON), assembled FIRST. Unconditional:
# independent of SUBAGENT_BUDGET_METER_OFF + read_max_turns (the two coupling holes that would
# leave workflow/schema subagents uncovered). Static text → never fails to build, NEVER a drop
# candidate.
EMIT_BLOCK="$(build_emit_format_block)"

# Budget-meter block — ALL subagents (universal), independent of the roster-gated blocks above.
# Kill-switch + un-derivable maxTurns → empty (no meter). A missing meter must not suppress a
# scope block, and vice-versa.
METER_BLOCK=""
if [[ -z "${SUBAGENT_BUDGET_METER_OFF}" ]]; then
  METER_MAX_TURNS="$(read_max_turns "${AGENT_TYPE}")"
  if [[ -z "${METER_MAX_TURNS}" ]]; then
    printf '[inject-scope-rules] maxTurns un-derivable for budget meter (agent=%s)\n' "${AGENT_TYPE}" >&2
  elif [[ "$((10#${METER_MAX_TURNS}))" -lt "${METER_MIN_MAX_TURNS}" ]]; then
    printf '[inject-scope-rules] maxTurns %s below meter floor %d; meter skipped (agent=%s)\n' "${METER_MAX_TURNS}" "${METER_MIN_MAX_TURNS}" "${AGENT_TYPE}" >&2
  else
    METER_BLOCK="$(build_meter_block "${METER_MAX_TURNS}")"
  fi
fi

# Combine blocks (EMIT-FORMAT first, METER second), then enforce the byte ceiling. assemble_ctx
# places the two non-droppable blocks first + appends the kept droppable blocks; the drop loop
# below removes the lowest-value blocks in the PINNED order wiki-untrusted → budget-analysis
# → budget-dev → canary until the total fits INJECT_CTX_MAX_BYTES.
# Neither emit-format nor meter is a drop candidate, so under extreme pressure only those two
# survive.
keep_budget_dev=1
keep_budget_analysis=1
keep_wiki_untrusted=1
keep_canary=1
assemble_ctx "${keep_budget_dev}" "${keep_budget_analysis}" "${keep_wiki_untrusted}" "${keep_canary}"
ctx_bytes="$(byte_len "${CTX}")"
# wiki-untrusted FIRST — its LIGHT roster (Bash-holding wiki-readers) never overflows, so this shed
# is inert in practice, but ordering it first protects the budget blocks if the roster ever grows to
# a heavier agent. Then the two budget blocks (DISJOINT rosters, mutual order inert), then the canary,
# so a trial's delivery yields only to the rule blocks. Inert with the real sources and a capped canary:
# only an oversized source reaches it.
#
# T16: the loop compares against effective_ceiling (FULL while nothing has shed, then FULL minus the
# rendered marker for the shed set, recomputed after each shed) and accumulates a marker entry for
# every ACTUALLY-PRESENT block it sheds. The post-loop marker is size-checked before it is appended.
effective_ceiling="${INJECT_CTX_MAX_BYTES}"
marker_entries=""
shed_count=0
for drop_block in wiki-untrusted budget-analysis budget-dev canary; do
  [[ "${ctx_bytes}" -le "${effective_ceiling}" ]] && break

  # DF-15: the OFFENDING size is the over-ceiling total that PROMPTED this drop — captured BEFORE the
  # block is removed. The post-drop reassembly below shrinks ctx_bytes, so logging that would under-
  # report the size that actually breached the ceiling.
  pre_drop_bytes="${ctx_bytes}"

  # T16 shed side-effects (ceiling-lower + marker record + drop-log) fire ONLY for a block ACTUALLY
  # present in the assembly. An empty/phantom block (e.g. wiki-untrusted for a non-roster DEV agent)
  # is a FULL no-op here: it does NOT lower effective_ceiling, does NOT inflate shed_count, and writes
  # NO phantom drop-log entry — which also removes the phantom drop-count inflation. Pure predicate →
  # the if-condition disabling set -e (SC2310) is intended.
  # shellcheck disable=SC2310
  if block_is_present "${drop_block}"; then
    # Every REAL shed re-renders the marker and re-derives the ceiling from it, so the budget tracks
    # the marker the emit will actually carry rather than a fixed guess at its size.
    marker_entries="$(append_marker_entry "${marker_entries}" "${drop_block}")"
    shed_count=$((shed_count + 1))
    shed_marker="$(build_drop_marker "${shed_count}" "${marker_entries}")"
    marker_bytes="$(byte_len "${shed_marker}")"
    effective_ceiling=$((INJECT_CTX_MAX_BYTES - INJECT_MARKER_JOIN_BYTES - marker_bytes))
    # One diagnostic per invocation: the ceiling now tracks the marker, but an operator needs the
    # fact once, not once per shed.
    if [[ "${shed_count}" -eq 1 ]]; then
      printf '[inject-scope-rules] injection ceiling lowered to %d bytes to reserve room for the drop marker (agent=%s)\n' "${effective_ceiling}" "${AGENT_TYPE}" >&2
    fi
    printf '[inject-scope-rules] injected context exceeded %d bytes; dropped %s block (agent=%s)\n' "${INJECT_CTX_MAX_BYTES}" "${drop_block}" "${AGENT_TYPE}" >&2
    append_drop_log "${drop_block}" "${pre_drop_bytes}"
  fi

  # Reassembly stays OUTSIDE the presence gate so keep_X=0 takes effect for a genuine shed AND a
  # phantom no-op (a phantom block's keep flag flips, but its absence makes the reassembly byte-
  # identical to before).
  case "${drop_block}" in
    wiki-untrusted) keep_wiki_untrusted=0 ;;
    budget-analysis) keep_budget_analysis=0 ;;
    budget-dev) keep_budget_dev=0 ;;
    canary) keep_canary=0 ;;
    *) ;; # unreachable — the loop iterates a fixed literal set; present only to satisfy SC2249.
  esac
  assemble_ctx "${keep_budget_dev}" "${keep_budget_analysis}" "${keep_wiki_untrusted}" "${keep_canary}"
  ctx_bytes="$(byte_len "${CTX}")"
done

# T16 in-context drop marker — appended AFTER the loop, and withdrawn when the marked total passes the
# ceiling. The loop already budgeted for it, so this check bites only where the non-droppable blocks
# alone leave no room: there the marker is omitted and the omission logged, rather than emitted over
# the cap.
if [[ "${shed_count}" -gt 0 ]]; then
  drop_marker="$(build_drop_marker "${shed_count}" "${marker_entries}")"
  unmarked_ctx="${CTX}"
  append_ctx_block "${drop_marker}"
  marked_bytes="$(byte_len "${CTX}")"
  if [[ "${marked_bytes}" -gt "${INJECT_CTX_MAX_BYTES}" ]]; then
    CTX="${unmarked_ctx}"
    printf '[inject-scope-rules] drop marker omitted: assembly+marker %sB exceeds the %d ceiling (agent=%s)\n' "${marked_bytes}" "${INJECT_CTX_MAX_BYTES}" "${AGENT_TYPE}" >&2
    append_drop_log "marker" "${marked_bytes}" "MARKERLOST"
  fi
fi

# All blocks empty → nothing to inject, fail-open exit.
if [[ -z "${CTX}" ]]; then
  printf '[inject-scope-rules] no injectable block available; skipping injection (agent=%s)\n' "${AGENT_TYPE}" >&2
  exit 0
fi

# Injection is attempted (non-empty CTX proceeding to emit) → advance the drop-rate denominator. Placed
# AFTER the empty-CTX skip so a no-inject spawn does not count. Fail-open (never alters CTX / the exit).
increment_spawn_attempts

# C03: one positive-injection manifest line per injection-attempted spawn — sited HERE, strictly after
# assembly finalization (including the post-loop marker append) and beside the spawn counter, so the
# manifest count tracks the drop-rate denominator exactly and NOTHING inside the byte-budgeted assembly
# is touched. The byte size is recomputed from the FINAL context: the marker append after the drop loop
# leaves the loop's ctx_bytes stale. Fail-open (never alters CTX / the exit).
manifest_ctx_bytes="$(byte_len "${CTX}")"
append_manifest_log "${CTX}" "${manifest_ctx_bytes}"

# Assemble JSON — jq --arg escapes the combined context. additionalContext = the child injection point.
OUTPUT_JSON=""
OUTPUT_JSON="$(jq -nc \
  --arg ctx "${CTX}" \
  '{hookSpecificOutput: {hookEventName: "SubagentStart", additionalContext: $ctx}}' 2>/dev/null)" || OUTPUT_JSON=""

# JSON assembly failure → fail-open, no injection.
if [[ -z "${OUTPUT_JSON}" ]]; then
  printf '[inject-scope-rules] JSON assembly failed; skipping injection (agent=%s)\n' "${AGENT_TYPE}" >&2
  exit 0
fi

printf '%s\n' "${OUTPUT_JSON}"
exit 0
