#!/usr/bin/env bash
# Stop — session token/cost tracking
#
# Stop hook stdin carries {session_id, transcript_path, cwd, permission_mode,
# hook_event_name} (Claude Code spec) but NOT token usage → this hook opens
# transcript_path and aggregates usage from the jsonl directly. Pricing resolves
# via the shared pricing_loader (lib/pricing_loader.py) over the pricing.json SoT;
# the hook owns advisory emission keyed on the loader's resolution label.
#
# Token-collection-completeness model:
#   * TURN rows — the CURRENT turn, plus every earlier turn with usage whose start
#     lies in the read window: one Stop can follow several boundaries, so a row per
#     Stop would lose turns. Boundary = REAL user: type=="user" with NO tool_result
#     block (tool_result records are also type=="user" but carry a LIST content with
#     {type:"tool_result"} → NOT boundaries). The boundary `uuid` is the stable
#     dedup_key → a turn sent again UPSERTs its own row (kind='turn').
#   * COPIED turns — the key holds within one session only, and a forked session's
#     transcript starts with its parent's turns → an earlier turn that ended before
#     the transcript file was created is not sent. Needs copied records that
#     keep their time stamps (assumed, no recorded fork checked) and a creation time
#     from the file system, else the parent's turns are stored a second time.
#   * SUBAGENT rows — agent tokens live in SEPARATE files under
#     <session_dir>/subagents/**/agent-*.jsonl. One row per file keyed by agent
#     id (kind='subagent', stop_reason NULL, num_turns 0 → no turn-stats
#     pollution). Recursive glob mandatory — a flat glob misses nested workflows.
#   * SUM-invariance: the turn rows partition one msg.id-dedup'd set → their SUM
#     is the session total, except every turn whose start was in the read window
#     at no Stop (as the current turn: parse_error note; as an earlier turn: no
#     note); subagent rows ADD on top.
set -Eeuo pipefail
IFS=$'\n\t'

source "${BASH_SOURCE%/*}/hook-utils.sh"

# Pricing loader import seam: __file__ is absent under `python3 -c`, so the
# parser locates hooks/lib via this env var (sys.path insert); the .bats
# _parser_body runner sets the same var (+ fixture PRICING_SOT_PATH + remote
# kill-switch). BASH_SOURCE MUST be canonicalized first — production invokes this
# hook through the ~/.claude/hooks/cost-tracker.sh symlink, whose unresolved
# dirname points at ~/.claude/hooks/lib (a real dir WITHOUT pricing_loader.py) →
# import crash (DATA-184 on every Stop). Realpath discipline matches the monitor.
COST_TRACKER_REAL="$(readlink -f -- "${BASH_SOURCE[0]}")"
PRICING_LIB_DIR="${COST_TRACKER_REAL%/*}/lib"
export PRICING_LIB_DIR

mkdir -p "${HOOK_LOG_DIR}"

DATE=$(date +%Y-%m-%d)
TIME=$(date +%H:%M:%S)
# Stop hook ONLY fires for the main session (orchestrator), so a missing
# session_id implies orchestrator, not "unknown subagent". CLAUDE_SESSION_ID
# (env) and stdin session_id remain higher-priority sources.
SESSION_ID="${CLAUDE_SESSION_ID:-orchestrator}"

INPUT=$(hook_read_input)

# Extract the two fields consumed here (full verified Stop stdin spec in header).
HOOK_SESSION_ID=$(hook_get_field "${INPUT}" "session_id")
TRANSCRIPT_PATH=$(hook_get_field "${INPUT}" "transcript_path")

# Prefer hook-provided session_id over the env var: env CLAUDE_SESSION_ID may
# lag behind when a session is resumed mid-shell. Fall back to env on miss.
if [[ -n "${HOOK_SESSION_ID}" ]]; then
  SESSION_ID="${HOOK_SESSION_ID}"
fi

# Creation time of the transcript in epoch seconds; empty or 0 → unknown. GNU form
# first: GNU reads the BSD -f as --file-system and prints a block for it.
TRANSCRIPT_BORN_AT="$(stat -c '%W' -- "${TRANSCRIPT_PATH}" 2>/dev/null \
  || stat -f '%B' -- "${TRANSCRIPT_PATH}" 2>/dev/null || true)"

# Per-session subagent mtime cache: agent-id → mtime of the file whose row is
# stored, so an unchanged subagent file is skipped on re-fire. A finished agent
# never changes its file again: an entry without a stored row would lose that row
# for good → only the writer driver below adds entries, after the batch. An
# absent cache only forces a harmless full re-scan (UPSERT on (session_id,
# dedup_key)). SAFE_SID strips all but the safe id charset: session_id may be a
# uuid, but guard the filename against path traversal.
SAFE_SID="${SESSION_ID//[^A-Za-z0-9._-]/_}"
MTIME_CACHE_DIR="${HOOK_LOG_DIR}/cost-subagent-mtime"
MTIME_CACHE_FILE="${MTIME_CACHE_DIR}/${SAFE_SID}.json"

# Parser stderr → temp file (not /dev/null) so the intentional advisories
# (non-sot resolution / multi-model / pricing-staleness) are RELAYED to real
# stderr below instead of discarded. Trap cleans the temp file on any exit.
PARSER_STDERR=$(mktemp "${TMPDIR:-/tmp}/cost-tracker-stderr.XXXXXX")
# shellcheck disable=SC2329  # invoked from the EXIT trap string
delete_parser_stderr() {
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${PARSER_STDERR}"; then rm -f -- "${PARSER_STDERR:?}"; fi
}
trap 'delete_parser_stderr' EXIT INT TERM

# Aggregate usage from transcript_path. Shell vars cross via os.environ — dodges
# SC2259 (heredoc + -c stdin conflict) AND neutralises injection from
# quote-bearing path strings. Parser emits ONE JSON object per line: the earlier
# turns (kind='turn', oldest first), exactly one MAIN row (the current turn, or a
# parse_error / zero row), then the SUBAGENT rows (kind='subagent', one per agent
# file); the dual-write loop below feeds each to the PG writer.
# Guarded capture `|| PARSER_STATUS=$?`: a non-zero parser exit (reachable via an
# uncaught PricingSotError on a corrupt/missing pricing.json SoT) inside a bare
# command substitution would abort under set -e BEFORE the stderr relay, and the
# EXIT trap would then delete PARSER_STDERR — destroying the loud-fail
# diagnostic. Capturing the status preserves the exact exit code + partial stdout
# so execution reaches the relay + the DATA-184 branch. The failure signal is
# PARSER_STATUS, NOT PARSED-emptiness (a late crash still leaves partial valid
# JSON — python flushes stdout at shutdown).
# SC2016: the python body is single-quoted ON PURPOSE — values cross via
# os.environ, never shell expansion (SC2259 + injection-hardening pattern).
PARSER_STATUS=0
# shellcheck disable=SC2016
PARSED=$(DATE="${DATE}" TIME="${TIME}" SESSION_ID="${SESSION_ID}" \
  TRANSCRIPT_PATH="${TRANSCRIPT_PATH}" \
  TRANSCRIPT_BORN_AT="${TRANSCRIPT_BORN_AT}" \
  MTIME_CACHE_FILE="${MTIME_CACHE_FILE}" \
  COST_TRACKER_TODAY="${COST_TRACKER_TODAY:-}" \
  PRICING_LIB_DIR="${PRICING_LIB_DIR}" \
  python3 -I -S -c '
import datetime
import json
import os
import re
import sys
import glob

# Shared pricing loader (single SoT: hooks/pricing.json). __file__ is absent
# under python3 -c, so the lib dir arrives via PRICING_LIB_DIR (set by the
# hook shell above and by the .bats runner). Loud-fail on a missing seam —
# pricing must never silently degrade (Precondition Loud-Fail).
_pricing_lib_dir = os.environ.get("PRICING_LIB_DIR", "")
if not _pricing_lib_dir:
    sys.stderr.write(
        "[cost-tracker] PRICING_LIB_DIR env missing — cannot import pricing_loader\n"
    )
    sys.exit(1)
sys.path.insert(0, _pricing_lib_dir)
import pricing_loader
import transcript_tail

date_v = os.environ["DATE"]
time_v = os.environ["TIME"]
sid_v = os.environ["SESSION_ID"]
xpath_raw = os.environ.get("TRANSCRIPT_PATH", "")
xpath = os.path.expanduser(xpath_raw) if xpath_raw else ""
mtime_cache_file = os.environ.get("MTIME_CACHE_FILE", "")


def emit(payload):
    sys.stdout.write(json.dumps(payload))
    sys.stdout.write("\n")


def fail(reason, raw_hint=""):
    """Emit a parse_error envelope. raw_hint <= 500 chars."""
    emit({
        "date": date_v,
        "time": time_v,
        "session_id": sid_v,
        "kind": "turn",
        "dedup_key": "parse_error:%s@%sT%s" % (sid_v, date_v, time_v),
        "parse_error": True,
        "raw_input": (raw_hint or reason)[:500],
    })


def warn_if_pricing_stale():
    """Emit a stderr advisory when the pricing.json SoT last_verified stamp is
    older than the SoT stale_after_days window. Advisory only — does NOT alter
    cost math. Keyed on get_today() (honors COST_TRACKER_TODAY), same date
    injection the bats suite uses for clock-independent runs. A malformed
    last_verified fails loudly at load_pricing (SoT validation), never here."""
    sot = pricing_loader.load_pricing()
    age_days = pricing_loader.staleness_days(today=get_today())
    if age_days > sot["stale_after_days"]:
        sys.stderr.write(
            "[cost-tracker] pricing baseline stale: last-verified=%s is %d days "
            "old (window=%d) — re-verify pricing.json rates against Anthropic "
            "public rates, then bump last_verified; cost figures may have drifted\n"
            % (sot["last_verified"], age_days, sot["stale_after_days"])
        )


def get_today():
    """Effective "today" for date-dependent rate selection. COST_TRACKER_TODAY
    (env, ISO YYYY-MM-DD) overrides for deterministic testing — the same
    injection warn_if_pricing_stale honors; absent or malformed falls open to
    the real wall-clock date."""
    today_raw = os.environ.get("COST_TRACKER_TODAY", "")
    if today_raw:
        try:
            return datetime.date.fromisoformat(today_raw)
        except ValueError:
            pass
    return datetime.date.today()


advised_models = set()  # one advisory per model and fire, however many rows it priced


def calc_cost(it, ot, cr, cc, model_key, effective_date=None):
    """Compute USD cost from the per-MTok rate resolved by
    pricing_loader.rate_for, keyed on effective_date, else on the effective
    "today" (get_today, honors COST_TRACKER_TODAY so the bats suite stays
    clock-independent). Windowed tiers, where the SoT row for a model carries
    one, are selected inside the loader by that date.
    Advisory contract (caller-owned): resolution label "sot" is silent; EVERY
    non-sot label (overlay / remote / family_latest / fallback) means the SoT
    lacks a row for this model — emit the stderr advisory so an operator adds
    one. "model=unknown:<id>" is the DATA-183 grep anchor (preserved verbatim,
    raw model_key); "resolution=<label>" is appended for triage. family_latest
    in particular may UNDER-price a newer model at the older family rate —
    silent family pricing is forbidden.
    Zero-cost allowlist — "<synthetic>" and empty/None are legitimate zero-cost
    events, NOT pricing failures, so they MUST stay out of the stderr advisory
    + DATA-183 signal (loud-fail pollution): "<synthetic>" is the
    harness marker on self-synthesized assistant notices (all-zero usage in the
    transcript), empty/None means a no-LLM turn or usage-less subagent file.
    They return a clean $0 without walking the resolution chain (whose remote
    step could cost a network round-trip — pointless for a known zero-cost
    row). In core.cost_events every empty-model and "<synthetic>" row
    carries 0 tokens with parse_error=false, so the $0 is value-identical to the former
    fallback-rate-times-zero math."""
    if not model_key or model_key == "<synthetic>":
        return 0.0
    record = pricing_loader.rate_for(
        model_key, effective_date=effective_date or get_today()
    )
    if record["resolution"] != "sot" and model_key not in advised_models:
        advised_models.add(model_key)
        sys.stderr.write(
            "[cost-tracker] model=unknown:%s resolution=%s — priced via %s; "
            "add a models row to pricing.json\n"
            % (model_key, record["resolution"], record["matched_model"])
        )
    return pricing_loader.cost_usd(record["rate"], it, ot, cr, cc)


def safe_int(value):
    """Return int(value) iff value is int-like; 0 otherwise. Treats null/missing
    fields as 0 per the type-safety guard requirement."""
    if isinstance(value, bool):
        # bool is an int subclass in Python — exclude explicitly.
        return 0
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    return 0


def is_real_user(record):
    """A REAL user turn boundary: type=="user" AND message.content has NO
    tool_result block. Claude Code stores tool_result records as type=="user"
    with a LIST content carrying {type:"tool_result"} — those are NOT boundaries.
    A STRING content (typed prompt) and a LIST of text-only blocks (interrupt /
    slash-command / "Continue from where you left off.") ARE boundaries. The
    discriminator is the PRESENCE of a tool_result block, NOT content being a
    string (the string-only rule misses interrupt/slash/Continue boundaries)."""
    if record.get("type") != "user":
        return False
    msg = record.get("message")
    if not isinstance(msg, dict):
        return False
    content = msg.get("content")
    if isinstance(content, str):
        return True
    if isinstance(content, list):
        for block in content:
            if isinstance(block, dict) and block.get("type") == "tool_result":
                return False
        return True
    return False


# Harness effort tier: a short lowercase token, else treated as absent (the writer column is
# VARCHAR(16)). Same token rule as the outcome recorder.
EFFORT_TOKEN_RE = re.compile(r"[a-z]{1,16}")


def build_usage():
    """Empty usage slots: [input, output, cache_read, cache_creation, count,
    first-seen model, first-seen stop_reason, distinct models (set),
    efforts (list, scan order)]."""
    return [0, 0, 0, 0, 0, None, None, set(), []]


def accumulate_usage(record, seen_ids, acc):
    """Fold one assistant record with usage into acc (slots: build_usage) using
    msg.id dedup against seen_ids. Returns True for a record with usage, an
    already seen one included. The transcript replays the same assistant message
    across tool_use round-trips (one line per round-trip, IDENTICAL usage) —
    dedup by msg.id prevents 2-5x over-counting.
    The effort tier of every assistant record appends to acc[8] in scan order,
    ahead of the message / usage / dedup gates; the caller reads the newest end."""
    if record.get("type") != "assistant":
        return False
    tier = record.get("effort")
    if isinstance(tier, str) and EFFORT_TOKEN_RE.fullmatch(tier):
        acc[8].append(tier)
    msg = record.get("message")
    if not isinstance(msg, dict):
        return False
    if msg.get("role") != "assistant":
        return False
    usage = msg.get("usage")
    if not isinstance(usage, dict):
        return False
    msg_id = msg.get("id")
    if msg_id and msg_id in seen_ids:
        return True
    if msg_id:
        seen_ids.add(msg_id)
    acc[0] += safe_int(usage.get("input_tokens"))
    acc[1] += safe_int(usage.get("output_tokens"))
    acc[2] += safe_int(usage.get("cache_read_input_tokens"))
    acc[3] += safe_int(usage.get("cache_creation_input_tokens"))
    acc[4] += 1
    model = msg.get("model")
    if model:
        # First-seen wins within the caller-controlled scan direction.
        if acc[5] is None:
            acc[5] = model
        acc[7].add(model)
    sr = msg.get("stop_reason")
    if sr and acc[6] is None:
        acc[6] = sr
    return True


def get_records(lines):
    """JSON objects of jsonl lines; a blank, broken or non-object line is skipped."""
    for line in lines:
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if isinstance(record, dict):
            yield record


def build_turn():
    return {"boundary": None, "usage": build_usage(), "ended_at": None}


def get_turns(lines):
    """Partition newest-first transcript lines into turns, newest turn first:
    boundary = the REAL-user record that opened the turn, usage = build_usage
    slots, ended_at = timestamp of its newest usage record.
    - last entry: boundary None → what stands ahead of the first boundary read
    - one msg.id set across all turns → a message replayed across a boundary
      counts once, in the newer turn
    - a tool_result record is no boundary → a multi-tool turn is summed in full"""
    turns = [build_turn()]
    seen_ids = set()
    for record in get_records(lines):
        turn = turns[-1]
        if is_real_user(record):
            turn["boundary"] = record
            turns.append(build_turn())
        elif accumulate_usage(record, seen_ids, turn["usage"]):
            turn["ended_at"] = turn["ended_at"] or record.get("timestamp")
    return turns


def get_local_time(stamp):
    """Local datetime of a record timestamp (ISO 8601, UTC as "Z"); None when it
    is absent or malformed."""
    try:
        return datetime.datetime.fromisoformat(stamp.replace("Z", "+00:00")).astimezone()
    except (AttributeError, ValueError, OverflowError):
        return None


def emit_turn(turn, ended=None):
    """Emit one turn row, dated and priced at ended (local datetime), else at
    this Stop."""
    it, ot, cr, cc, count, model, stop_reason, _, efforts = turn["usage"]
    boundary = turn["boundary"] or {}
    emit({
        "date": ended.strftime("%Y-%m-%d") if ended else date_v,
        "time": ended.strftime("%H:%M:%S") if ended else time_v,
        "session_id": sid_v,
        "kind": "turn",
        # No uuid (a session-resume preamble has no boundary) → a key every Stop
        # derives alike, so the row is overwritten, never added again.
        "dedup_key": boundary.get("uuid")
        or "turnsynthetic:%s@%s" % (sid_v, boundary.get("timestamp") or "start"),
        "input_tokens": it,
        "output_tokens": ot,
        "cache_read_tokens": cr,
        "cache_creation_tokens": cc,
        "cost_usd": calc_cost(it, ot, cr, cc, model, ended.date() if ended else None),
        "duration_ms": 0,
        "num_turns": count,
        # Literal "no_assistant_in_turn" — keeps alert thresholds meaningful when
        # stop_reason is genuinely absent (Stop multi-fire on a no-LLM turn).
        "stop_reason": stop_reason or "no_assistant_in_turn",
        "model": model,
        "effort": efforts[0] if efforts else None,  # backward scan → newest first
        "has_mixed_effort": len(set(efforts)) > 1 if efforts else None,
        "parse_error": False,
    })


# 1. transcript_path absent or non-existent → parse_error row.
if not xpath:
    fail("transcript_path missing from Stop hook input")
    sys.exit(0)
if not os.path.isfile(xpath):
    fail("transcript not found", "transcript_not_found:%s" % xpath)
    sys.exit(0)

# 2. Newest-first bounded read: memory holds one block plus the current line.
read_cap = transcript_tail.get_env_bytes("COST_TRACKER_READ_CAP_BYTES")
reader = transcript_tail.ReversedLines(xpath, read_cap)

try:
    turns = get_turns(reader)
except OSError as exc:
    fail("transcript read failed", "transcript_read_error:%s" % exc)
    sys.exit(0)

if reader.size == 0:
    fail("empty transcript", "empty transcript: %s" % xpath)
    sys.exit(0)
if reader.capped:
    # The oldest turn starts beyond the window → never a row with its partial sum.
    turns.pop()

# 3. Earlier turns with usage. Oldest first → the current turn is inserted last
# and stays the newest turn row by inserted_at.
try:
    born_at = int(os.environ.get("TRANSCRIPT_BORN_AT", ""))
except ValueError:
    born_at = 0  # unknown → no turn counts as copied
for turn in reversed(turns[1:]):
    ended = get_local_time(turn["ended_at"])
    is_copied = ended is not None and ended.timestamp() < born_at
    if turn["usage"][4] and not is_copied:
        emit_turn(turn, ended)

# 4. Current turn. No assistant usage is a legitimate "no LLM call": the zero row
# (parse_error=false) still fires for session-presence tracking. A turn start
# beyond the cap → a parse_error note; the subagent scan below still runs (whole
# files).
if not turns:
    fail("turn start beyond read cap", "turn_start_beyond_read_cap:%d" % read_cap)
else:
    current_usage = turns[0]["usage"]
    # 5. Multi-model warning. Rare but possible (model swapped mid-turn).
    if len(current_usage[7]) > 1:
        sys.stderr.write(
            "[cost-tracker] multiple models in turn: %s — using last_model=%s\n"
            % (sorted(current_usage[7]), current_usage[5])
        )
    # Staleness advisory fires only on a real priced turn, so a stale baseline is
    # surfaced exactly when the SoT rates are actually being applied.
    if current_usage[4]:
        warn_if_pricing_stale()
    emit_turn(turns[0])

# 6. SUBAGENT scan. Task/workflow agent tokens live in SEPARATE files under
# the session dir: <session_dir>/subagents/**/agent-*.jsonl. The session dir is
# the transcript path with the ".jsonl" suffix removed (a sibling of the file).
# A RECURSIVE glob is mandatory — flat agents (classic Task) sit directly in
# subagents/, ultracode workflow agents sit in subagents/workflows/wf_*/. The
# agent-*.jsonl NAME filter excludes journal.jsonl siblings (no usage). One row
# per file, keyed by the agent file id. kind subagent, stop_reason NULL,
# num_turns 0 → these rows never pollute turn-stats. Per-file try/except: one
# unreadable file must NOT zero the rest. A missing subagents/ dir is a no-op.
#
# PERFORMANCE: a session accumulates hundreds of subagent files; re-reading all
# of them every Stop is the dominant cost. The per-session mtime cache
# (MTIME_CACHE_FILE above) skips the unchanged ones. This parser only reads it:
# it runs before the database write.
session_dir = xpath[:-len(".jsonl")] if xpath.endswith(".jsonl") else xpath
sub_root = os.path.join(session_dir, "subagents")

mtime_cache = {}
if mtime_cache_file:
    try:
        with open(mtime_cache_file, "r", encoding="utf-8") as cf:
            loaded = json.load(cf)
        if isinstance(loaded, dict):
            mtime_cache = loaded
    except (OSError, ValueError):
        # Missing/corrupt cache → full re-scan (correct, just slower).
        mtime_cache = {}

if os.path.isdir(sub_root):
    agent_files = glob.glob(
        os.path.join(sub_root, "**", "agent-*.jsonl"), recursive=True
    )
    for fpath in agent_files:
        bn = os.path.basename(fpath)
        # Strip "agent-" prefix + ".jsonl" suffix → the stable agent id.
        agent_id = bn[len("agent-"):-len(".jsonl")]
        if not agent_id:
            continue
        try:
            cur_mtime = os.path.getmtime(fpath)
        except OSError:
            # Vanished between glob and stat — skip; not fatal.
            continue
        cached_mtime = mtime_cache.get(agent_id)
        # Skip only when the cache has a value that is not OLDER than the file.
        # Tolerate float jitter with a tiny epsilon. Idempotent UPSERT means an
        # over-eager skip would at worst keep a correct prior row in place.
        if cached_mtime is not None and cur_mtime <= cached_mtime + 1e-6:
            continue
        a = build_usage()
        seen = set()
        try:
            with open(fpath, "r", encoding="utf-8", errors="replace") as afh:
                for arecord in get_records(afh):
                    accumulate_usage(arecord, seen, a)
        except OSError as exc:
            sys.stderr.write(
                "[cost-tracker] subagent read failed (skipped): %s — %s\n"
                % (agent_id, exc)
            )
            continue
        # Record the row even at zero tokens — presence of the file means the
        # agent ran; a zero row is idempotent and harmless.
        # Two files with one agent id in this scan → the newer file wins.
        mtime_cache[agent_id] = cur_mtime
        sub_cost = calc_cost(a[0], a[1], a[2], a[3], a[5])
        emit({
            "date": date_v,
            "time": time_v,
            "session_id": sid_v,
            "kind": "subagent",
            "dedup_key": agent_id,
            "input_tokens": a[0],
            "output_tokens": a[1],
            "cache_read_tokens": a[2],
            "cache_creation_tokens": a[3],
            "cost_usd": sub_cost,
            "duration_ms": 0,
            # Subagent rows are NOT turns → NULL stop_reason + 0 num_turns keep
            # them out of turn-stats via the kind filter.
            "num_turns": 0,
            "stop_reason": None,
            "model": a[5],
            "effort": a[8][-1] if a[8] else None,  # forward scan → newest last
            "has_mixed_effort": len(set(a[8])) > 1 if a[8] else None,
            "parse_error": False,
            # no column: the cache entry this file gets once its row is stored
            "file_mtime": cur_mtime,
        })
' 2>"${PARSER_STDERR}") || PARSER_STATUS=$?

# Relay parser stderr (advisories: unknown-model / multi-model / staleness /
# subagent-read warnings — and, on a crash, the PricingSotError traceback) to
# real stderr for dashboard + logs. Empty file → no-op. MUST precede the crash
# branch below: the diagnostic reaches real stderr before any non-zero exit.
if [[ -s "${PARSER_STDERR}" ]]; then
  cat -- "${PARSER_STDERR}" >&2
fi

# Parser crash → loud-fail on a DISTINCT persisted class: DATA-184 = "parser
# crashed / pricing SoT invalid" (vs DATA-182 = python3-fallback empty, DATA-183
# = model=unknown), so a pricing.json typo is distinguishable on the monitor.
# Partial stdout is DISCARDED (a crashed parser's rows are untrustworthy; the
# next successful fire re-emits idempotently via the (session_id, dedup_key)
# UPSERT) and replaced by ONE synthesized parse_error row with a crash-distinct
# dedup key so the failure still reaches core.cost_events. The non-zero exit
# fires at the END of the hook (never 2 — Stop-hook exit 2 has blocking semantics).
if [[ "${PARSER_STATUS}" -ne 0 ]]; then
  emit_error "DATA-184" "warn" \
    "cost-tracker parser crashed (exit ${PARSER_STATUS}) — pricing SoT invalid/unreadable or loader import failed; PricingSotError detail relayed on stderr" \
    "Validate hooks/pricing.json (JSON syntax + schema) and PRICING_LIB_DIR, then re-fire; cost recording resumes on the next Stop" \
    "{\"date\":\"${DATE}\",\"session_id\":\"${SESSION_ID}\",\"parser_exit\":${PARSER_STATUS}}"
  PARSED="{\"date\":\"${DATE}\",\"time\":\"${TIME}\",\"session_id\":\"${SESSION_ID}\",\"kind\":\"turn\",\"dedup_key\":\"parser_crash:${SESSION_ID}@${DATE}T${TIME}\",\"parse_error\":true,\"raw_input\":\"parser_crash:exit=${PARSER_STATUS}\"}"
fi

# Unknown-model advisory → the relayed stderr line + the structured DATA-183
# signal only. No core.hook_failures row: a pricing gap is no failed write, and
# each core.cost_events row already stores the model it priced, so unpriced ids
# are derivable from there. Distinct ids joined with "," and
# allowlist-sanitized before interpolation into the literal JSON below. grep
# no-match exits 1 under pipefail → "|| true" keeps the no-unknowns path alive.
UNKNOWN_MODELS=""
if [[ -s "${PARSER_STDERR}" ]]; then
  UNKNOWN_MODELS=$(grep -oE 'model=unknown:[^[:space:]]+' "${PARSER_STDERR}" \
    | sed 's/^model=unknown://' | sort -u | paste -sd, - \
    | tr -cd 'A-Za-z0-9._<>,[]-' || true)
fi
if [[ -n "${UNKNOWN_MODELS}" ]]; then
  emit_error "DATA-183" "warn" \
    "cost-tracker model id absent from pricing SoT — priced via a non-sot resolution (see resolution= label in stderr)" \
    "Add the model to the models map in pricing.json (hooks/pricing.json), then bump last_verified" \
    "{\"date\":\"${DATE}\",\"session_id\":\"${SESSION_ID}\",\"models\":\"${UNKNOWN_MODELS}\"}"
fi

# PG core.cost_events is the single sink; emit_error calls are observability
# signals, not file sinks. The parse-error / fallback advisory keys on the FIRST
# parser line: a parse_error main row comes with no earlier turn, so it is always
# first. DATA-181/182 key on a SUCCESSFUL run's output shape — a crash is already
# classified DATA-184 above (never double-signaled here).
if [[ "${PARSER_STATUS}" -eq 0 ]]; then
  FIRST_LINE=""
  if [[ -n "${PARSED}" ]]; then
    FIRST_LINE="${PARSED%%$'\n'*}"
  fi
  if [[ -n "${FIRST_LINE}" ]]; then
    if [[ "${FIRST_LINE}" == *'"parse_error": true'* ]]; then
      emit_error "DATA-181" "warn" \
        "cost-tracker JSON parse failed; raw input recorded" \
        "Inspect core.cost_events.raw_input column for the failing payload to debug the Stop event" \
        "{\"date\":\"${DATE}\",\"session_id\":\"${SESSION_ID}\"}"
    fi
  else
    emit_error "DATA-182" "warn" \
      "cost-tracker python3 fallback used; only minimal event recorded" \
      "Verify python3 availability and the JSON shape of the Stop hook input" \
      "{\"date\":\"${DATE}\",\"session_id\":\"${SESSION_ID}\"}"
  fi
fi

# PHASE1-DUALWRITE-BEGIN
# Dual-write each parser line into core.cost_events; failure here MUST NOT block
# the hook. The PG envelope is built in python per line (avoids hand-rolled JSON
# quoting bugs); the writer (_pg_dual_write.py) UPSERTs on (session_id,
# dedup_key). Empty PARSED still emits one parse_error row so the failure signal
# is carried. Const-12 / Const-16: psycopg via Unix socket only — never -h.
if [[ -z "${PARSED}" ]]; then
  # python3 fallback path — synthesise a minimal parse_error line so the failure
  # record reaches PG with a stable dedup_key.
  PARSED="{\"date\":\"${DATE}\",\"time\":\"${TIME}\",\"session_id\":\"${SESSION_ID}\",\"kind\":\"turn\",\"dedup_key\":\"parse_error:${SESSION_ID}@${DATE}T${TIME}\",\"parse_error\":true}"
fi

# Feed the whole multi-line parser output to one python writer-driver on stdin:
# after an outage every subagent row of the session is sent again, more than an
# environment string may hold. PG_HELPER = sibling of the CANONICALIZED script
# path (realpath discipline like PRICING_LIB_DIR — a symlinked invocation's
# unresolved dirname would point at a dir without the helper). Passed via env:
# __file__ absent under -c. PG_PYTHON = the interpreter the helper starts
# under (hook_python_bin): the driver itself needs no package and keeps -I -S, which would hide the
# pinned environment's packages from the helper if it ran in the driver's interpreter.
# shellcheck disable=SC2016
printf '%s\n' "${PARSED}" \
  | SESSION_ID="${SESSION_ID}" \
    MTIME_CACHE_FILE="${MTIME_CACHE_FILE}" \
    PG_HELPER="${COST_TRACKER_REAL%/*}/_pg_dual_write.py" \
    PG_PYTHON="$(hook_python_bin)" \
    python3 -I -S -c '
import json, os, re, sys, subprocess

session_id = os.environ["SESSION_ID"]
helper = os.environ["PG_HELPER"]


def build_row(parsed):
    parse_error = bool(parsed.get("parse_error"))
    kind = parsed.get("kind") or "turn"
    dedup_key = parsed.get("dedup_key")
    if parse_error:
        # Minimal row; numeric NOT-NULL columns get 0. dedup_key MUST be present
        # so the UPSERT arbiter has a stable key even for a failure row.
        return {
            "event_date": parsed.get("date"),
            "event_time": parsed.get("time"),
            "session_id": session_id,
            "kind": kind,
            "dedup_key": dedup_key,
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_tokens": 0,
            "cache_creation_tokens": 0,
            "cost_usd": 0,
            "duration_ms": 0,
            "num_turns": 0,
            "stop_reason": None,
            "model": None,
            "parse_error": True,
            "raw_input": (parsed.get("raw_input") or "")[:500] or None,
        }
    stop_reason = parsed.get("stop_reason")
    return {
        "event_date": parsed["date"],
        "event_time": parsed["time"],
        "session_id": parsed.get("session_id", session_id),
        "kind": kind,
        "dedup_key": dedup_key,
        "input_tokens": int(parsed.get("input_tokens", 0) or 0),
        "output_tokens": int(parsed.get("output_tokens", 0) or 0),
        "cache_read_tokens": int(parsed.get("cache_read_tokens", 0) or 0),
        "cache_creation_tokens": int(parsed.get("cache_creation_tokens", 0) or 0),
        "cost_usd": float(parsed.get("cost_usd", 0) or 0),
        "duration_ms": int(parsed.get("duration_ms", 0) or 0),
        "num_turns": int(parsed.get("num_turns", 0) or 0),
        # Subagent rows carry stop_reason=None deliberately (kept NULL). Only
        # turn rows get the no_assistant_in_turn fallback marker.
        "stop_reason": (
            (stop_reason or "no_assistant_in_turn")[:64]
            if kind == "turn" and stop_reason is not None
            else (stop_reason[:64] if stop_reason else None)
        ),
        "model": parsed.get("model") or None,
        "effort": parsed.get("effort") or None,
        "has_mixed_effort": (
            parsed.get("has_mixed_effort") if parsed.get("effort") else None
        ),
        "parse_error": False,
        "raw_input": None,
    }


def get_stored_keys(report, sent_keys):
    """The sent keys the writer reports as stored, from its stderr: one line with
    a dedup_key per failed row, then a rows_failed count. Empty unless both agree,
    because a writer that never wrote (no driver) exits 0 without the count."""
    counted = re.search(r" rows_failed=(\d+)$", report, re.MULTILINE)
    failed_keys = re.findall(r"\"dedup_key\":\"([^\"]*)\"", report)
    if counted is None or int(counted.group(1)) != len(failed_keys):
        return set()
    if not sent_keys.issuperset(failed_keys):
        return set()
    return sent_keys.difference(failed_keys)


def update_mtime_cache(cache_file, mtimes):
    """Add mtimes to the session cache, by an atomic replace from the same dir.
    Best-effort: a write failure only costs a re-scan next fire."""
    try:
        with open(cache_file, "r", encoding="utf-8") as cf:
            loaded = json.load(cf)
    except (OSError, ValueError):
        loaded = None
    cache = loaded if isinstance(loaded, dict) else {}
    cache.update(mtimes)
    try:
        os.makedirs(os.path.dirname(cache_file), exist_ok=True)
        tmp = cache_file + ".tmp.%d" % os.getpid()
        with open(tmp, "w", encoding="utf-8") as cf:
            json.dump(cache, cf)
        os.replace(tmp, cache_file)
    except OSError as exc:
        sys.stderr.write("[cost-tracker] mtime cache write failed: %s\n" % exc)


batch = []
file_mtimes = {}  # subagent dedup_key → mtime of the file its row was read from
for raw_line in sys.stdin:
    raw_line = raw_line.strip()
    if not raw_line:
        continue
    try:
        parsed = json.loads(raw_line)
    except (ValueError, json.JSONDecodeError):
        continue
    row = build_row(parsed)
    if not row.get("dedup_key"):
        # A row with no stable key cannot UPSERT safely — skip rather than write
        # a NULL-key row that would violate the (session_id, dedup_key) arbiter.
        sys.stderr.write(
            "[cost-tracker] skipped row with empty dedup_key (kind=%s)\n"
            % row.get("kind")
        )
        continue
    batch.append(row)
    if parsed.get("file_mtime") is not None:
        file_mtimes[row["dedup_key"]] = parsed["file_mtime"]

# ONE writer subprocess per Stop — the whole fire ships in a single batch
# envelope so psycopg is imported + connected once, not once per row (the
# per-row fan-out was the Stop-event latency spike). An empty batch skips the
# fork entirely.
if batch:
    envelope = {
        "hook_name": "cost-tracker",
        "target_table": "core.cost_events",
        "payload_ref": session_id[:128],
        "rows": batch,
    }
    report = ""
    try:
        result = subprocess.run(
            [os.environ.get("PG_PYTHON") or "python3", helper],
            input=json.dumps(envelope),
            text=True,
            errors="replace",
            stderr=subprocess.PIPE,
            timeout=30,
        )
        report = result.stderr
        sys.stderr.write(report)
        if result.returncode != 0:
            # Named loud-fail from the batch writer (partial/total row failure).
            # Surfaced but non-blocking — the writer already logged each failed
            # row + a core.hook_failures record, and the hook block is `|| true`.
            sys.stderr.write(
                "[cost-tracker] pg batch writer exit=%d (per-row detail above)\n"
                % result.returncode
            )
    except Exception as exc:  # noqa: BLE001 — never let the write block the hook
        # a timeout carries the detail written so far, as bytes
        partial = getattr(exc, "stderr", None) or b""
        sys.stderr.write(partial.decode("utf-8", "replace"))
        sys.stderr.write(
            "[cost-tracker] pg batch write invocation failed: %s\n"
            % str(exc).replace("\n", " ")
        )
    stored_keys = get_stored_keys(report, {row["dedup_key"] for row in batch})
    stored_mtimes = {k: v for k, v in file_mtimes.items() if k in stored_keys}
    if stored_mtimes:
        update_mtime_cache(os.environ["MTIME_CACHE_FILE"], stored_mtimes)
sys.exit(0)
' >&2 || true
# PHASE1-DUALWRITE-END

# A parser crash surfaces as a non-zero, NON-2 exit (Stop-hook exit 2 has
# blocking semantics) — by this point the diagnostic is on real stderr, the
# DATA-184 signal is emitted, and the synthesized parse_error row is written.
if [[ "${PARSER_STATUS}" -ne 0 ]]; then
  exit 1
fi

exit 0
