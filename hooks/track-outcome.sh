#!/usr/bin/env bash
# SubagentStop — parse [COMPLETION] block + synthesize/persist an Outcome Record
# Disposition reask, for a named teammate only: at an open stop (lib/open-stop.sh) it prints stdout
# {"decision":"block","reason":…} at exit 0, once, and the teammate works on. Every other stop leaves stdout empty.

set -Eeuo pipefail

# No variable from a project's settings env reaches this hook: dropped before anything is read.
# shellcheck source-path=SCRIPTDIR source=lib/project-env-drop.sh
[[ ! -r "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh" ]] || source "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh"

# Source hook-utils for hook_path_safe_key: the agent_id → path-safe counter-key transform
# advisory-subagent-budget.sh uses to locate its per-agent tool_use counter — reused NOT reinvented
# so the budget-truncation detector keys the same counter file (a divergent transform mis-locates it).
# Sourced BEFORE emit_error → the richer 7-param override wins (last-def-wins); guarded, so a missing
# sibling never crashes this fail-open hook.
# shellcheck source=hook-utils.sh
[[ -r "${BASH_SOURCE%/*}/hook-utils.sh" ]] && source "${BASH_SOURCE%/*}/hook-utils.sh"

if [[ -r "${BASH_SOURCE%/*}/lib/pipe-drain.sh" ]]; then
  # shellcheck source=lib/pipe-drain.sh
  source "${BASH_SOURCE%/*}/lib/pipe-drain.sh"
else
  # Library missing or unreadable → the same drain_after in place, so the hook keeps its verdict.
  # A test, not a failed source: bash 3.2 exits on a missing sourced file even inside a condition.
  drain_after() {
    local rc=0
    "$@" || rc=$?
    cat >/dev/null || true
    return "${rc}"
  }
fi

if [[ -r "${BASH_SOURCE%/*}/lib/open-stop.sh" ]]; then
  # shellcheck source-path=SCRIPTDIR source=lib/open-stop.sh
  source "${BASH_SOURCE%/*}/lib/open-stop.sh"
else
  # Library missing or unreadable → no mark and no send-back; the row is recorded as ever.
  open_stop_reason=""
  set_open_stop_reason() { return 0; }
  is_sent_back() { return 1; }
fi

# DF-21: the 7-param override's free-text fields (message/suggestion, EN+KO) carried the same raw
# printf %s vulnerability as hook-utils' hook_emit_error — a " or \ in any of them yielded MALFORMED
# JSON. Build via jq (JSON-correct escaping + ctx validated as a JSON fragment); on jq absent/failed
# fall back to the sourced pure-bash _hook_json_escape helper, and only to the raw printf when BOTH
# jq AND the sibling hook-utils are unavailable (doubly-degraded floor).
emit_error() {
  local code="${1}" severity="${2}" msg_en="${3}" msg_ko="${4}" suggest_en="${5}" suggest_ko="${6}" ctx="${7:-"{}"}"
  local hook_name
  hook_name="$(basename "${0}" .sh)"
  if command -v jq >/dev/null 2>&1; then
    local _json
    if _json="$(jq -cn \
      --arg code "${code}" --arg severity "${severity}" --arg hook "${hook_name}" \
      --arg men "${msg_en}" --arg mko "${msg_ko}" --arg sen "${suggest_en}" --arg sko "${suggest_ko}" \
      --argjson context "${ctx}" \
      '{code:$code,severity:$severity,hook:$hook,message_en:$men,message_ko:$mko,suggestion_en:$sen,suggestion_ko:$sko,context:$context}' 2>/dev/null)"; then
      printf '%s\n' "${_json}" >&2
      return 0
    fi
    if _json="$(jq -cn \
      --arg code "${code}" --arg severity "${severity}" --arg hook "${hook_name}" \
      --arg men "${msg_en}" --arg mko "${msg_ko}" --arg sen "${suggest_en}" --arg sko "${suggest_ko}" \
      '{code:$code,severity:$severity,hook:$hook,message_en:$men,message_ko:$mko,suggestion_en:$sen,suggestion_ko:$sko,context:{}}' 2>/dev/null)"; then
      printf '%s\n' "${_json}" >&2
      return 0
    fi
  fi
  if command -v _hook_json_escape >/dev/null 2>&1; then
    local e_code e_sev e_hook e_men e_mko e_sen e_sko
    e_code="$(_hook_json_escape "${code}")"
    e_sev="$(_hook_json_escape "${severity}")"
    e_hook="$(_hook_json_escape "${hook_name}")"
    e_men="$(_hook_json_escape "${msg_en}")"
    e_mko="$(_hook_json_escape "${msg_ko}")"
    e_sen="$(_hook_json_escape "${suggest_en}")"
    e_sko="$(_hook_json_escape "${suggest_ko}")"
    printf '{"code":"%s","severity":"%s","hook":"%s","message_en":"%s","message_ko":"%s","suggestion_en":"%s","suggestion_ko":"%s","context":%s}\n' \
      "${e_code}" "${e_sev}" "${e_hook}" "${e_men}" "${e_mko}" "${e_sen}" "${e_sko}" "${ctx}" >&2
  else
    printf '{"code":"%s","severity":"%s","hook":"%s","message_en":"%s","message_ko":"%s","suggestion_en":"%s","suggestion_ko":"%s","context":%s}\n' \
      "${code}" "${severity}" "${hook_name}" "${msg_en}" "${msg_ko}" "${suggest_en}" "${suggest_ko}" "${ctx}" >&2
  fi
}

# require_safety_marker <flag-name> — returns 0 (authorized) ONLY when the marker file
#   ${SAFETY_OVERRIDE_DIR:-${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data/safety-overrides}/<flag>.authorized
# exists and is a readable regular file; any other condition → return 1 (absent).
# Marker-path convention: ~/.glass-atrium/data/safety-overrides/<flag>.authorized
# (SAFETY_OVERRIDE_DIR is a test-sandbox override).
# Fail-SAFE: consumed by safety DISABLE switches, so "marker absent → switch stays ON"; any read
# ambiguity (path unreadable, stat error) resolves to ABSENT (return 1), never authorized.
# SECURITY: this gates ACCIDENTAL/casual env-disable only — an operator with filesystem access can
# still create the marker; it bounds the control to "not silently/accidentally off", not "tamper-proof".
require_safety_marker() {
  local flag="${1:-}"
  [[ -z "${flag}" ]] && return 1
  local marker_dir="${SAFETY_OVERRIDE_DIR:-${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data/safety-overrides}"
  local marker_path="${marker_dir}/${flag}.authorized"
  # -f AND -r: a present-but-unreadable marker resolves to the SAFE (absent) state.
  [[ -f "${marker_path}" && -r "${marker_path}" ]] || return 1
  return 0
}

# Payload and parser-output names: an inherited export would carry them into every child's environment, capped per string on Linux.
export -n INPUT PARSED

INPUT=$(cat 2>/dev/null) || exit 0
[ -z "$INPUT" ] && exit 0

# Recursion guard: skip when re-triggered from within an aggregation-layer LLM call
[ -n "${CLAUDE_GATE_INFLIGHT:-}" ] && exit 0

readonly BODY_SUMMARY_MAX=300
readonly LESSON_MAX=500
readonly CONCERNS_MAX=800
# No directive_hint truncation cap: the correction fallback writes an empty
# directive_hint (raw user text must never reach it). See the correction-capture block.

# stop_hook_active: the turn goes on after a stop hook's block. Only the end of a continuation this hook
# itself asked for is recorded, its first stop having left no row; it is never sent back a second time.
STOP_ACTIVE=$(printf '%s' "$INPUT" | python3 -I -S -c "import sys,json; d=json.load(sys.stdin); print(d.get('stop_hook_active',False))" 2>/dev/null || echo "False")
if [ "$STOP_ACTIVE" = "True" ]; then
  # shellcheck disable=SC2310  # a predicate — its status 1 is the exit branch
  is_sent_back "$(hook_get_field "${INPUT}" agent_id)" || exit 0
fi

# Field extraction + [COMPLETION] parsing + body-signal extraction (single python3 call)
PY_SCRIPT_FILE=$(mktemp -t outcome-record-XXXXXX.py)
# Stage 1 detection assigns the detector temp → reset here so an inherited value never reaches the teardown.
T9_PY_FILE=""
# shellcheck disable=SC2329  # invoked from the EXIT trap string
delete_py_scripts() {
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${PY_SCRIPT_FILE}"; then rm -f -- "${PY_SCRIPT_FILE:?}"; fi
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${T9_PY_FILE}"; then rm -f -- "${T9_PY_FILE:?}"; fi
}
trap 'delete_py_scripts' EXIT INT TERM
cat >"$PY_SCRIPT_FILE" <<'PYEOF'
import sys, json, re, os

# template ⊆ KNOWN_FIELDS — drift test in track-outcome-completion-block-select.bats
# unlisted `key:` line → folds into the current field's value
# agent_version / grader_verdict / downgrade_origin → boundaries only, never read from `completion`
# grader columns ← GRADER_VERDICT / DOWNGRADE_ORIGIN shell vars
KNOWN_FIELDS = {'result', 'task_type', 'metric_pass', 'confidence', 'files', 'summary', 'lesson', 'cid', 'revision_count', 'review_flag', 'style_ref', 'style_ref_verified', 'confidence_observed', 'directive_hint', 'evaluative_signal', 'qa_score', 'concerns', 'token_usage', 'duration_ms', 'agent_version', 'grader_verdict', 'downgrade_origin'}

# Inline single-line [COMPLETION] tolerance (schema/workflow mode). CORE fields gate the inline
# match — >=1 must parse so prose merely mentioning [COMPLETION] with a stray delimiter is rejected.
_INLINE_CORE_FIELDS = {'result', 'task_type', 'metric_pass', 'confidence', 'summary'}
# Closed inline-delimiter set, enumerated by codepoint so the exact members are unambiguous and a
# new variant is a conscious addition (never editor-encoding drift): pipe U+007C · middot U+00B7 ·
# bullet U+2022 · dot-operator U+22C5. Built from ints → the source stays ASCII (no non-ASCII byte
# to mis-encode). None of the four is regex-special inside a character class.
_INLINE_DELIM_CLASS = '[' + ''.join(chr(_c) for _c in (0x7C, 0xB7, 0x2022, 0x22C5)) + ']'
# Schema-mode (ultracode Workflow / StructuredOutput) subagents NEVER print the text-channel
# [COMPLETION] block — the engine consumes ONLY the StructuredOutput tool call.
# But the writer's fields survive inside the terminal SO input under this OPTIONAL string property:
# the full multi-line [COMPLETION]...[/COMPLETION] text. Pinned as a constant so the recorder and
# the orchestrator-side schema convention name the SAME field (a divergence silently loses recovery).
_SO_COMPLETION_FIELD = 'completion_block'

def diag(msg):
    line = f"[outcome-record] DIAG: {msg}"
    print(line, file=sys.stderr)
    # Also append to a rotating debug log — Claude Code discards hook stderr,
    # so phantom-termination reasons would otherwise be unrecoverable. HOME-anchored
    # path so the Bats HOME override never touches the real ~/.glass-atrium/logs.
    _append_diag_log(line)


def _load_library(module_name, module_path, label, cost):
    # By file path → an empty or missing path never resolves against sys.path or the cwd.
    # None + a diag line naming the cost when it cannot load.
    import importlib.util
    try:
        if not os.path.isfile(module_path):
            raise ImportError(f'no file at {module_path!r}')
        spec = importlib.util.spec_from_file_location(module_name, module_path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    except Exception as exc:  # any load fault is reported, never raised into the hook
        diag(f'{label} unavailable ({type(exc).__name__}: {exc}); {cost}')
        return None


_DIAG_LOG_MAX_BYTES = 1 << 20  # 1 MiB soft cap → truncate-on-exceed (lightweight rotation)


def _append_diag_log(line):
    import os as _os
    import datetime as _dt
    try:
        # HOME-anchored ${GA_DATA_ROOT:-$HOME/.glass-atrium}/logs — parity with the shell
        # seam (hooks/hook-utils.sh) + the python twin hooks/ga_paths.py (get_log_root).
        # HOME via os.environ first so a HOME-mangling test harness redirects the root.
        _base = _os.environ.get('GA_DATA_ROOT') or _os.path.join(
            _os.environ.get('HOME') or _os.path.expanduser('~'), '.glass-atrium')
        log_dir = _os.path.join(_base, 'logs')
        _os.makedirs(log_dir, exist_ok=True)
        log_path = _os.path.join(log_dir, 'track-outcome.diag.log')
        # Soft rotation: drop the file when it crosses the cap (cheap, no archive).
        try:
            if _os.path.getsize(log_path) > _DIAG_LOG_MAX_BYTES:
                _os.remove(log_path)
        except OSError:
            pass
        ts = _dt.datetime.now(_dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%fZ')
        with open(log_path, 'a', encoding='utf-8') as _f:
            _f.write(f'{ts} {line}\n')
    except OSError:
        # Never let debug-logging break the hook (set -Eeuo pipefail / exit 0 contract).
        pass


# None → the own-transcript collectors see no transcript rather than a wrong one
tail_lib_path = os.environ.get('TRANSCRIPT_TAIL_LIB', '')
transcript_tail = _load_library(
    'transcript_tail', tail_lib_path, 'transcript reader', 'own transcript unread')
owner_lib_path = os.environ.get('SPAWN_TYPE_LIB', '')

def clamp(s, n):
    s = (s or '').strip()
    return s[:n].replace('\n', ' ').replace('\r', ' ')

# AD-11 composite utility (SICA precedent): folds cost (token_usage) and time
# (duration_ms) into a single advisory score alongside the quality signal
# (metric_pass). ADVISORY-FIRST — it is logged via diag() only, NEVER persisted,
# NEVER an envelope field, and NEVER overwrites metric_pass or the existing score.
# Weights kept small so cost/time can only DISCOUNT a passing outcome, never turn a
# pass into a fail. The identical formula + constants live in the monitor
# success-rate route so the advisory reads the same on both surfaces.
_COMPOSITE_TOKEN_REF = 20000      # soft token reference — cost penalty half-point
_COMPOSITE_DURATION_REF_MS = 120000  # soft duration reference — time penalty half-point
_COMPOSITE_W_COST = 0.25
_COMPOSITE_W_TIME = 0.25

def _parse_token_total(token_usage):
    """Sum input+output from a `token_usage: input=N, output=N` field → int (0 on miss)."""
    total = 0
    for m in re.finditer(r'\b(?:input|output)\s*=\s*(\d+)', token_usage or ''):
        total += int(m.group(1))
    return total

def _compute_composite_utility(metric_pass, token_usage, duration_ms):
    """Advisory composite in [0,1] or None when no quality signal exists.

    quality = 1.0 (metric_pass true) / 0.0 (false); None (absent) → no composite.
    cost/time penalties saturate toward 1 as tokens/duration grow past the refs.
    """
    mp = (metric_pass or '').strip().lower()
    if mp == 'true':
        quality = 1.0
    elif mp == 'false':
        quality = 0.0
    else:
        return None
    tokens = _parse_token_total(token_usage)
    dur = duration_ms if isinstance(duration_ms, int) and duration_ms >= 0 else 0
    cost_penalty = tokens / (tokens + _COMPOSITE_TOKEN_REF) if tokens > 0 else 0.0
    time_penalty = dur / (dur + _COMPOSITE_DURATION_REF_MS) if dur > 0 else 0.0
    composite = quality * (1.0 - _COMPOSITE_W_COST * cost_penalty - _COMPOSITE_W_TIME * time_penalty)
    return max(0.0, min(1.0, composite))

def parse_completion_body(text):
    """Parse field: value pairs; values may span continuation lines and contain colons."""
    result = {}
    current_key = None
    current_val_lines = []

    for line in text.split('\n'):
        stripped = line.strip()
        matched_field = False
        if ':' in stripped:
            candidate_key = stripped.split(':', 1)[0].strip().lower()
            if candidate_key in KNOWN_FIELDS:
                if current_key is not None:
                    val = ' '.join(current_val_lines).strip()
                    if val:
                        result[current_key] = val
                current_key = candidate_key
                current_val_lines = [stripped.split(':', 1)[1].strip()]
                matched_field = True

        if not matched_field:
            if current_key is not None and stripped:
                current_val_lines.append(stripped)

    if current_key is not None:
        val = ' '.join(current_val_lines).strip()
        if val:
            result[current_key] = val

    return result

def _get_completion_bodies(block):
    """Split a captured SO-input completion_block into its block bodies, sentinels removed, BEFORE
    field parsing — each body is the region _T1 captures on the text channel. parse_completion_body
    reads every colon-less line as a continuation of the last field, so a closer left in a body, and
    any prose after it, would fold into that field (lesson/concerns/qa_score/… — whichever is last).
    The first body starts after one leading lone '[COMPLETION]' opener (or at the first non-blank
    line when the opener is missing); each later body starts after a lone opener that follows a
    closer. A body ends before its lone '[/COMPLETION]' closer; prose between blocks belongs to none.
    Field-agnostic; tolerates blank/whitespace/CRLF lines and a MISSING closer (writer truncation —
    the body then runs to its last non-blank line). Always returns at least one body."""
    lines = block.split('\n')
    bodies = []
    start = 0
    while start < len(lines) and not lines[start].strip():
        start += 1
    if start < len(lines) and lines[start].strip() == '[COMPLETION]':
        start += 1
    while start is not None:
        end = start
        while end < len(lines) and lines[end].strip() != '[/COMPLETION]':
            end += 1
        if end == len(lines):
            while end > start and not lines[end - 1].strip():
                end -= 1
        bodies.append('\n'.join(lines[start:end]))
        start = next((i + 1 for i in range(end + 1, len(lines))
                      if lines[i].strip() == '[COMPLETION]'), None)
    return bodies

try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)


# --------------------------------------------------------------------------
# T1 transcript-source helpers. last_assistant_message was dropped from the
# SubagentStop payload in recent Claude Code (2.1.199+); gating the whole
# [COMPLETION] parse + tool_use count on that one volatile platform field made
# every completion fall through to parse_tier=3 → conversation-only skip → 0
# records. The subagent's OWN transcript (agent-<id>.jsonl) is the durable
# source. Defined here (before the msg assignment below) so the parse and the
# tool_use / write-target counters all reuse one resolution point.
# --------------------------------------------------------------------------
# (agent_id, session_id) → resolved transcript path memo. The resolver globs every
# project dir and is called 3-4x per fire with identical ids (style_ref scan, the
# write-crosscheck, and the transcript-readable predicate), so the glob result — stable
# within one process — is computed once. Per-process only (each fire is its own
# process), so it never crosses the cross-fire disk caches.
_SUBAGENT_TPATH_CACHE = {}


def _get_session_patterns(payload_d, session_val):
    # Glob patterns of the folder that holds this session's agents, best first: the one the parent's
    # transcript path names, then the session under the config folder of the running profile
    # (spawn_type.py → get_config_dir) and under ~/.claude.
    import glob as _glob
    patterns = []
    parent = payload_d.get('transcript_path')
    if isinstance(parent, str) and os.path.isabs(parent):
        patterns.append(_glob.escape(parent.removesuffix('.jsonl')))
    owner = _load_library(
        'spawn_type', owner_lib_path, 'spawn type owner', 'own transcript sought under ~/.claude')
    config_dirs = [owner.get_config_dir()] if owner is not None else []
    for config_dir in dict.fromkeys(config_dirs + [os.path.expanduser('~/.claude')]):
        patterns.append(os.path.join(
            _glob.escape(config_dir), 'projects', '*', _glob.escape(str(session_val))))
    return patterns


def _resolve_subagent_transcript(payload_d):
    # Resolve the SUBAGENT's OWN transcript — the one source every transcript
    # collector reads. The payload transcript_path only names the session's folder and is
    # never read itself: this hook is bound to SubagentStop only, where that path is the
    # PARENT with or without an agent_id, so reading it would attribute the parent's
    # tool_use / summary to this row and scale with the parent's size. Bounded glob on
    # session_id+agent_id over two layouts: the flat subagents/ dir + the workflow-nested
    # subagents/workflows/wf_*/ location.
    # Returns the first matching per-agent transcript, or '' when none is found.
    # glob + isfile do not raise.
    import os as _os
    import glob as _glob
    agent_id_val = payload_d.get('agent_id', '') or ''
    session_val = payload_d.get('session_id', '') or ''
    if not agent_id_val or not session_val:
        return ''
    _key = (agent_id_val, session_val)
    if _key in _SUBAGENT_TPATH_CACHE:
        return _SUBAGENT_TPATH_CACHE[_key]
    filename = _glob.escape(f'agent-{agent_id_val}.jsonl')
    patterns = [
        _os.path.join(session, *layout, filename)
        for session in _get_session_patterns(payload_d, session_val)
        for layout in (('subagents',), ('subagents', 'workflows', 'wf_*'))
    ]
    result = ''
    for pattern in patterns:
        for match in _glob.glob(pattern):
            if _os.path.isfile(match):
                result = match
                break
        if result:
            break
    _SUBAGENT_TPATH_CACHE[_key] = result
    return result


# --------------------------------------------------------------------------
# Single transcript read+parse (perf consolidation). All four collectors below
# (terminal-text, tool_use count, write-target collection, terminal-SO
# classification) read the SAME subagent transcript resolved by
# _resolve_subagent_transcript — so open()+json.loads it ONCE and memoize the
# parsed records, sharing them across all four (was up to 4 opens per fire).
# The StructuredOutput flush-race retry (detect_terminal_structuredoutput)
# deliberately BYPASSES this cache on attempts >0: the file may still be
# flushing, so a settling re-read MUST see fresh bytes — a cached parse would
# defeat the retry the schema-mode RACE test pins.
# --------------------------------------------------------------------------
def _read_transcript_items(tpath):
    # Read a JSONL transcript into a list, file order. Returns (items, tail_partial): items is
    # None on an OS error (caller keeps the old synthesis path); tail_partial is True when the
    # LAST non-empty physical line failed to parse — the signature of a write still in flight
    # (a partial JSON line the flusher has not finished appending).
    # Bounded read: the newest OUTCOME_TRANSCRIPT_READ_CAP_BYTES (default CAP_BYTES in
    # lib/transcript_tail.py) plus record 0, the delegation prompt → the parsed list does not
    # grow with the transcript. Past the cap, a turn longer than that window is seen in part —
    # the cap diag line names the stored figures it feeds.
    import os as _os
    if transcript_tail is None:
        return None, False
    cap = transcript_tail.get_env_bytes('OUTCOME_TRANSCRIPT_READ_CAP_BYTES')
    reader = transcript_tail.ReversedLines(tpath, cap)
    newest_first = []
    tail_partial = None
    try:
        for _line in reader:
            _line = _line.strip()
            if not _line:
                continue
            try:
                newest_first.append(json.loads(_line))
                if tail_partial is None:
                    tail_partial = False
            except (ValueError, json.JSONDecodeError):
                # Only the TRAILING unparsable line matters; mid-file junk is not a race.
                if tail_partial is None:
                    tail_partial = True
        if reader.capped:
            diag(f'own transcript read capped at {cap} bytes (record 0 + newest window) → '
                 'tool_use_count, synth_files, has_mixed_effort cover that window only')
            with open(tpath, 'rb') as _f:
                _first = _f.readline(cap)
            try:
                newest_first.append(json.loads(_first.decode('utf-8', 'replace')))
            except (ValueError, json.JSONDecodeError):
                pass
    except (OSError, IOError):
        return None, False
    newest_first.reverse()
    return newest_first, bool(tail_partial)


_TRANSCRIPT_CACHE = {}


def _read_subagent_transcript_once(tpath):
    # Memoized (items, tail_partial) for the subagent transcript at tpath. The first
    # caller pays the open()+parse; every later collector reuses that one parse. The
    # collectors only READ items (iterate / slice), never mutate, so sharing one list
    # is safe. Mutating a module-level dict needs no `global` (rebinding would).
    if tpath in _TRANSCRIPT_CACHE:
        return _TRANSCRIPT_CACHE[tpath]
    parsed = _read_transcript_items(tpath)
    _TRANSCRIPT_CACHE[tpath] = parsed
    return parsed


def _get_role_and_content(entry):
    msg_obj = entry.get('message')
    if isinstance(msg_obj, dict):
        return msg_obj.get('role') or entry.get('type') or '', msg_obj.get('content')
    return entry.get('role') or entry.get('type') or '', entry.get('content')


def _is_turn_start(entry):
    # A message that started a turn: of the parent, the user or another agent, or a notice that woke the agent.
    # - not one, though a user entry: a tool result, a compaction summary, the host's own isMeta text
    # - isMeta with an origin: a message the host framed for its sender
    # - the record type decides, not the role: the host keeps a second copy of a prompt under another type
    # - a message sent while the agent works is an attachment inside the running turn → no stop precedes it,
    #   so a bound there would leave the calls and files before it in no row
    if not isinstance(entry, dict):
        return False
    role, content = _get_role_and_content(entry)
    if role != 'user' or entry.get('type', role) != role \
            or not content or entry.get('isCompactSummary') \
            or (entry.get('isMeta') and not entry.get('origin')):
        return False
    return not isinstance(content, list) or not any(
        isinstance(c, dict) and c.get('type') == 'tool_result' for c in content)


def _get_turn_items(items):
    # The entries of the turn that just ended: all after the newest message that started a turn, or all
    # of them when none is seen. The one bound of every per-stop collector → no older turn's block,
    # tool calls, files or effort enter this stop's row.
    for i in range(len(items or ()) - 1, -1, -1):
        if _is_turn_start(items[i]):
            return items[i + 1:]
    return items


_TURN_CACHE = {}


def _read_subagent_turn_once(tpath):
    # Memoized (turn items, tail_partial) over the shared parse.
    if tpath not in _TURN_CACHE:
        items, tail_partial = _read_subagent_transcript_once(tpath)
        _TURN_CACHE[tpath] = _get_turn_items(items), tail_partial
    return _TURN_CACHE[tpath]


def _get_inline_items(payload_d):
    # The payload's inline messages, None when it carries none.
    return next((payload_d[k] for k in ('messages', 'transcript', 'conversation')
                 if isinstance(payload_d.get(k), list) and payload_d.get(k)), None)


def _get_run_and_turn_items(payload_d):
    # (every entry of the agent, those of the turn that just ended), from the payload's inline
    # messages, else from the own transcript.
    inline_items = _get_inline_items(payload_d)
    if inline_items is not None:
        return inline_items, _get_turn_items(inline_items)
    tpath = _resolve_subagent_transcript(payload_d)
    if not tpath:
        return [], []
    return _read_subagent_transcript_once(tpath)[0] or [], _read_subagent_turn_once(tpath)[0] or []


def _assistant_text(entry):
    # The text of one transcript entry when an assistant wrote it, else ''.
    if not isinstance(entry, dict):
        return ''
    role, content = _get_role_and_content(entry)
    if role != 'assistant':
        return ''
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(
            str(c.get('text', '')) for c in content
            if isinstance(c, dict) and c.get('type') == 'text'
        )
    return ''


def _last_assistant_text_from_transcript(transcript_path):
    # Reconstruct the terminal assistant message text of the current turn from a transcript jsonl.
    # Each assistant text/tool_use lands in its own entry, so the terminal
    # [COMPLETION] block lives in the last assistant *text* entry. Prefer the last
    # assistant text carrying a [COMPLETION] marker; else the last assistant text
    # of any kind. Returns '' on any failure (fail-open — caller keeps its input).
    import os as _os
    if not isinstance(transcript_path, str) or not transcript_path \
            or not _os.path.isfile(transcript_path):
        return ''
    _parsed, _ = _read_subagent_turn_once(transcript_path)
    if _parsed is None:  # OS error → fail-open, caller keeps its input
        return ''

    for _entry in reversed(_parsed):
        _txt = _assistant_text(_entry)
        if _txt and '[COMPLETION]' in _txt:
            return _txt
    for _entry in reversed(_parsed):
        _txt = _assistant_text(_entry)
        if _txt.strip():
            return _txt
    return ''


# Main-session hooks (Stop/PreCompact/SessionStart) lack agent_type by nature → label
# 'orchestrator' (a real attribution signal). Subagent events keep their own gap labels.
hook_event = d.get('hook_event_name', '') or d.get('hook_event', '')
MAIN_SESSION_HOOKS = {'Stop', 'PreCompact', 'SessionStart'}
if hook_event in MAIN_SESSION_HOOKS:
    agent_type = d.get('agent_type') or 'orchestrator'
    agent_id = d.get('agent_id') or 'orchestrator'
else:
    # SubagentStop sometimes omits agent_type but emits agent_id → split the gap into
    # explicit labels (subagent_stop_missing / agent_id_missing) for the attribution matrix.
    # Before labelling subagent_stop_missing, try agentType recovery from the .meta.json
    # sidecar co-located with transcript_path (CC keys it off session-root, not cwd).
    def _resolve_spawn_type(raw_type_val, agent_id_val):
        # The registered type of this spawn, from lib/spawn_type.py — the one derivation the start
        # hooks and the budget hook share. A teammate-class spawn carries its EPHEMERAL instance
        # name in the envelope and the REGISTERED type in its sidecar's customAgentType; a sidecar
        # value is used only when the registry lists it, so one unregistered name is never
        # rewritten into another. An absent/unreadable/malformed registry checks nothing
        # (fail-OPEN): the envelope type stands, and a registry outage never drops a row.
        owner = _load_library(
            'spawn_type', owner_lib_path, 'spawn type owner', 'envelope type kept')
        if owner is None:
            return raw_type_val
        try:
            found = owner.resolve(
                raw_type_val, agent_id_val, d.get('session_id', ''), d.get('transcript_path', ''),
                os.environ.get('CLAUDE_AGENT_REGISTRY_FILE') or None,
            )
        except Exception as exc:  # a fault in the owner never costs the row
            diag(f'spawn type owner failed ({type(exc).__name__}: {exc}); envelope type kept')
            return raw_type_val
        if found.source == 'envelope':
            return found.agent_type
        if found.reason == 'unregistered':
            diag(f'sidecar recovery discarded (not registry-resolvable): {found.discarded}')
        elif not found.agent_type:
            diag(f'subagent_stop_missing fallback engaged (reason: {found.reason})')
        if found.agent_type:
            diag(f'agent_type recovered from sidecar: {found.agent_type}')
        return found.agent_type

    raw_type = d.get('agent_type', '')
    raw_id = d.get('agent_id', '')
    # The owner is asked for BOTH gaps: an absent envelope type AND a present-but-unregistered one
    # (the teammate-class ephemeral instance name). A registry-listed envelope type comes back as
    # it is, with no sidecar read.
    if raw_id:
        _resolved = _resolve_spawn_type(raw_type, raw_id)
        if _resolved:
            agent_type = _resolved
        elif raw_type:
            # No registered type for a real, if unregistered, identity → keep the envelope value.
            # The degraded-attribution label belongs to an ABSENT type only.
            agent_type = raw_type
        else:
            agent_type = 'subagent_stop_missing'
        agent_id = raw_id
    elif not raw_type:
        agent_type = 'agent_id_missing'
        agent_id = 'agent_id_missing'
    else:
        agent_type = raw_type
        agent_id = 'unknown'
session_id = d.get('session_id', 'unknown')
cwd = d.get('cwd', '')
msg = d.get('last_assistant_message', '') or ''

# T1 — prefer last_assistant_message when present (backward compatible); else source the
# terminal assistant text (carrying the [COMPLETION] block) from the subagent's OWN
# transcript. Without this, a payload lacking last_assistant_message (CC 2.1.199+) makes
# EVERY completion fall through to parse_tier=3 → conversation-only skip → 0 records.
if not msg.strip():
    _fallback_tpath = _resolve_subagent_transcript(d)
    if _fallback_tpath:
        _recovered_msg = _last_assistant_text_from_transcript(_fallback_tpath)
        if _recovered_msg.strip():
            msg = _recovered_msg
            diag('msg sourced from transcript fallback (last_assistant_message absent/empty)')

# 3-tier [COMPLETION] parsing — line anchors (^/$ + MULTILINE) reject inline prose mentions
parse_tier = 0
completion = {}
# Valid single-token result whitelist — mirror of the shell-side HAS_STRUCTURED validity case
# (the `done | done_with_concerns | blocked | needs_context | fail` branch). Keep the two in
# sync: a divergence would let this parser prefer a block the shell then rejects, or vice versa.
_VALID_RESULTS = {'done', 'done_with_concerns', 'blocked', 'needs_context', 'fail'}
_T1 = r'^[ \t]*\[COMPLETION\][ \t]*\n(.*?)\n[ \t]*\[/COMPLETION\][ \t]*$'
_T2 = r'^[ \t]*\[COMPLETION\][ \t]*\n(.*?)(?=\n#|\Z)'
# Validity-aware LAST-preference over ALL tier-1 matches. Quoting the emit-format template
# (whose [COMPLETION] block carries a pipe-joined `result: done|...|fail` placeholder) BEFORE
# the real block would otherwise bind the FIRST match under a bare re.search — the template's
# result is not a single valid token, so the row synthesizes and the writer signal is lost.
# Prefer the LAST complete block; when its parsed result is not a valid single token,
# reverse-scan the earlier matches for the first whose result IS valid; if none validates,
# keep the last (downstream synthesis / tier labels unchanged). _T2 + inline tier untouched.
# m_tier1/m_tier2 stay bound to the SELECTED match for the downstream _block_text grader-body
# extraction. Both are None-init'd so every branch below leaves them defined — the downstream
# _block_text read references m_tier1/m_tier2 unconditionally and must never hit an unbound name.
m_tier1 = None
m_tier2 = None
_t1_matches = list(re.finditer(_T1, msg, re.DOTALL | re.MULTILINE))
if _t1_matches:
    parse_tier = 1
    m_tier1 = _t1_matches[-1]
    completion = parse_completion_body(m_tier1.group(1))
    if completion.get('result', '').strip() not in _VALID_RESULTS:
        for _m in reversed(_t1_matches[:-1]):
            _cand = parse_completion_body(_m.group(1))
            if _cand.get('result', '').strip() in _VALID_RESULTS:
                m_tier1 = _m
                completion = _cand
                break
else:
    m_tier2 = re.search(_T2, msg, re.DOTALL | re.MULTILINE)
    if m_tier2:
        parse_tier = 2
        completion = parse_completion_body(m_tier2.group(1))

# Inline single-line tolerance (ultracode/workflow schema-mode) — recover ONLY after the multi-line
# tiers miss (their precedence is unchanged). These subagents emit the whole block as ONE line: tag
# + delimiter-joined fields, NO newline after the tag, NO [/COMPLETION] close — so _T1/_T2 (both
# require a newline right after the tag) miss it and the structured fields would be discarded →
# synthesized. LINE-ANCHORED + NON-DOTALL (MULTILINE only, unlike _T1/_T2) so `.+`/`$` never span
# into following transcript lines. A COMPLETE recovered block is given parse_tier=1 (complete-block
# semantics) so it is never re-labelled truncated_completion downstream.
if parse_tier == 0:
    m_inline = re.search(r'^[ \t]*\[COMPLETION\][ \t]+(.+)$', msg, re.MULTILINE)
    if m_inline:
        inline_body = m_inline.group(1)
        # Strip an optional same-line [/COMPLETION] sentinel before splitting.
        inline_body = re.sub(r'[ \t]*\[/COMPLETION\][ \t]*$', '', inline_body)
        # Delimiters → newlines, then reuse parse_completion_body. Greedy left-to-right: the leading
        # known fields (result/task_type/metric_pass/confidence) bind before a summary value that
        # itself carries a delimiter — a segment with no KNOWN_FIELD colon appends to the current value.
        inline_fields = parse_completion_body(re.sub(_INLINE_DELIM_CLASS, '\n', inline_body))
        # Guard: >=1 CORE field → prose merely mentioning [COMPLETION] with a stray delimiter never matches
        # unknown key before the first known key → dropped
        if _INLINE_CORE_FIELDS & set(inline_fields):
            parse_tier = 1
            completion = inline_fields

if parse_tier == 0:
    parse_tier = 3  # keyword-based inference fallback

diag(f"parse_tier={parse_tier}")

# lesson: [COMPLETION] primary → body "## Lesson" / "lesson:" fallback
lesson = completion.get('lesson', '')
if not lesson:
    for pat in [
        r'##\s*Lesson\s*\n+(.+?)(?=\n##|\n\[|\Z)',
        r'(?:^|\n)lesson\s*:\s*(.+?)(?=\n|$)',
    ]:
        lm = re.search(pat, msg, re.DOTALL | re.IGNORECASE)
        if lm:
            lesson = lm.group(1).strip()
            break

# concerns: [COMPLETION] → "## Concerns" section (only on done_with_concerns)
concerns = completion.get('concerns', '')
if not concerns and completion.get('result', '') == 'done_with_concerns':
    for pat in [
        r'##\s*Concerns?\s*\n+(.+?)(?=\n##|\n\[|\Z)',
    ]:
        cm = re.search(pat, msg, re.DOTALL | re.IGNORECASE)
        if cm:
            concerns = cm.group(1).strip()
            break

# qa_score: [COMPLETION] field only (QA agents; shape cov=N,ins=N,instr=N,clar=N). No body
# fallback — unlike concerns there is no "## " section form. A KNOWN_FIELD, so it self-delimits.
qa_score = completion.get('qa_score', '')

# directive_hint: scan the most-recent user message for a correction signal (regex fallback path).
# Matchers require verb+imperative combos, not plain substrings, and reject quoted mentions.
import re as _re
# Tier 1: whitelist phrases (verb + intent combination — high precision)
_WHITELIST_KOR = _re.compile(
    r'(?<![\'"`「\(])'
    r'(?:'
    r'다시\s?(?:진행|해\s?줘|해줘|작성|만들|시작|시도|검토|확인해|분석|보고|정리|구현|적용|확인하)|'
    r'재\s?(?:작업|실행|시도|검토)\s?(?:해|하|할|해줘|바람)|'
    r'(?:이거|이건|이게|그거|그건)\s*(?:잘못|틀렸|아니야|아니지|아닌)|'
    r'처음부터\s*다시|'
    r'다른\s?방법(?:으로|을)|'
    r'취소(?:하고|해줘|해라)|'
    r'되돌(?:려|리고|리세요|리고서)|'
    # redo token + intervening clause + imperative ending (inter-clause phrasing)
    r'다시\s[가-힣][가-힣\s]{0,20}'
    r'(?:해\s?줘|해라|시켜\s?줘|시켜라|시켜줘|보내\s?줘|만들어\s?줘|넣어\s?줘|적용해|이동시켜|옮겨\s?줘|바꿔\s?줘|고쳐\s?줘|작성해|구현해)'
    r')'
)
_WHITELIST_ENG = _re.compile(
    r'(?<![\'"`])'
    r'\b(?:'
    r'redo\s+(?:this|it|that|the)|'
    r'(?:do|try)\s+(?:this|it|that)\s+again|'
    r'start\s+over|try\s+again|'
    r'undo\s+(?:this|that|it|the)|'
    r'revert\s+(?:this|that|it|the)|'
    r'wrong\s+(?:approach|file|direction|target|way|method|path|place)|'
    r'(?:not|isn\'?t)\s+what\s+i\s+(?:asked|wanted|requested)|'
    r'incorrect(?:ly)?\s+(?:applied|implemented|written|placed)|'
    r'cancel\s+(?:that|this|it|the)|'
    r'fix\s+this|'
    r'needs?\s+to\s+be\s+(?:redone|rewritten|reverted|cancelled|canceled)|'
    r'(?:should|must|please)\s+(?:redo|rewrite|revert|cancel)\s+(?:this|that|it)?'
    r')\b',
    _re.IGNORECASE,
)
# Tier 2: mid-message anchor (imperative after a sentence terminator — late correction)
_MID_ANCHOR_KOR = _re.compile(
    r'(?:^|[\.\?!]\s|[\.\?!]\n|\n\n)\s*[\s\S]{0,40}?'
    r'(?<![\'"`])'
    r'(다시\s?(?:진행|해|작성|만들|시작|시도|검토|확인해|분석|보고)|'
    r'재\s?(?:작업|실행)|'
    r'(?:이거|이건|이게|그거|그건)\s*(?:잘못|틀렸|아니야|아니지|아닌))'
)
_MID_ANCHOR_ENG = _re.compile(
    r'(?:^|[\.\?!]\s|[\.\?!]\n|\n\n)\s*[\s\S]{0,40}?'
    r'(?<![\'"`])'
    r'\b(redo\s+(?:this|it|that|the)|do\s+(?:this|it|that)\s+again|try\s+again|start\s+over|'
    r'(?:undo|revert|cancel)\s+(?:this|that|it|the)|fix\s+this|'
    r'wrong\s+(?:approach|file|direction|target|way|method|path|place))\b',
    _re.IGNORECASE,
)
directive = ''
# LLM-supplied directive_hint wins → skip the regex scrape when [COMPLETION] already has one
if not completion.get('directive_hint'):
    candidates = []
    for key in ('messages', 'transcript', 'conversation'):
        v = d.get(key)
        if isinstance(v, list):
            candidates = v
            break
    for item in reversed(candidates or []):
        if not isinstance(item, dict):
            continue
        role = item.get('role') or item.get('type') or ''
        if role != 'user':
            continue
        content = item.get('content', '')
        if isinstance(content, list):
            content = ' '.join(str(c.get('text', '')) if isinstance(c, dict) else str(c) for c in content)
        content = str(content)
        if (_WHITELIST_KOR.search(content) or _WHITELIST_ENG.search(content)
                or _MID_ANCHOR_KOR.search(content) or _MID_ANCHOR_ENG.search(content)):
            directive = content
            break

# summary: [COMPLETION].summary → first 300 chars of body
summary = completion.get('summary', '')
if not summary:
    summary = msg[:300]

# real-agent predicate — gates the PG INSERT on the subagent_stop_missing path.
# A SubagentStop is a REAL termination (recordable) when AT LEAST ONE holds:
#   (i)   agent_type was recovered (not the subagent_stop_missing sentinel), OR
#   (ii)  transcript_path points to an existing, readable file on disk, OR
#   (iii) summary is a non-stub value (not the empty/single-char 'x'-class stub).
# When NONE hold → phantom termination (zero on-disk presence + stub summary) → drop.
# Only the subagent_stop_missing sentinel consults this gate; main-session
# ('orchestrator'), recovered agents, cron, and agent_id_missing are untouched.
def _is_stub_summary(s):
    # Stub = empty or <=2 visible chars after trimming (the observed 'x'-class junk).
    return len(((s or '').strip())) <= 2


def _transcript_readable(transcript_val):
    import os as _os
    try:
        if not isinstance(transcript_val, str) or not transcript_val:
            return False
        return _os.path.isfile(transcript_val) and _os.access(transcript_val, _os.R_OK)
    except OSError:
        return False


_pred_recovered = (agent_type not in ('subagent_stop_missing', 'agent_id_missing', '', 'unknown'))
# Predicate (ii) keys on the SUBAGENT's OWN transcript, not the raw payload
# transcript_path: on SubagentStop the payload transcript_path is the PARENT, so a
# readable parent would falsely satisfy (ii) and keep a phantom workflow-controller
# row alive (REAL_AGENT=1 → the quiet phantom-drop below is defeated and a polluted
# row is synthesized). A real continuation still resolves its own transcript, so (ii)
# stays true for it — no regression to leaf / recovered / happy paths.
_pred_transcript = _transcript_readable(_resolve_subagent_transcript(d))
_pred_summary = not _is_stub_summary(summary)
real_agent = '1' if (_pred_recovered or _pred_transcript or _pred_summary) else '0'

run_items, turn_items = _get_run_and_turn_items(d)


def count_tool_use(items):
    count = 0
    for it in items:
        if not isinstance(it, dict):
            continue
        content = it.get('content')
        if content is None:
            msg_obj = it.get('message')
            content = msg_obj.get('content') if isinstance(msg_obj, dict) else None
        if isinstance(content, list):
            count += sum(1 for c in content if isinstance(c, dict) and c.get('type') == 'tool_use')
    return count

# Current-turn tool_use count — feeds the Tier-3 conversation-only skip.
tool_use_count = count_tool_use(turn_items)
diag(f"tool_use_count={tool_use_count}")
# An older turn made tool calls → the agent's cumulative counter does not measure this turn alone.
has_older_tool_use = '1' if count_tool_use(run_items) > tool_use_count else '0'

# completion-synthesized input: on a [COMPLETION]-absent + tool_use≥1 turn, synthesize from
# the transcript. synth_files = current-turn Write/Edit targets (deduped, max 10); presence
# of writes → done_with_concerns, else analysis-only → needs_context.
def collect_write_targets_current_turn(items):
    write_tools = {'Write', 'Edit', 'MultiEdit'}
    paths = []
    seen = set()
    for it in items:
        if not isinstance(it, dict):
            continue
        content = it.get('content')
        if content is None:
            msg_obj = it.get('message')
            content = msg_obj.get('content') if isinstance(msg_obj, dict) else None
        if not isinstance(content, list):
            continue
        for c in content:
            if not isinstance(c, dict) or c.get('type') != 'tool_use':
                continue
            if c.get('name') not in write_tools:
                continue
            tin = c.get('input')
            if not isinstance(tin, dict):
                continue
            fp = tin.get('file_path')
            if isinstance(fp, str) and fp and fp not in seen:
                seen.add(fp)
                paths.append(fp)
                if len(paths) >= 10:
                    return paths
    return paths

synth_files = collect_write_targets_current_turn(turn_items)
synth_has_writes = '1' if synth_files else '0'
diag(f"synth_has_writes={synth_has_writes} synth_file_count={len(synth_files)}")

# R2 discriminator input — TERMINAL successfully-consumed StructuredOutput. A schema-mode
# (ultracode Workflow) agent's engine consumes ONLY the StructuredOutput tool call, so a
# [COMPLETION]-absent run ending on a successfully-consumed emit IS a delivered result.
# Scan gate mirrors detect_budget_truncation's subagent-origin contract: SubagentStop-origin
# + raw agent_id present + no parsed [COMPLETION] (parse_tier 3) — main-session
# Stop/PreCompact/SessionStart never pay the scan, and a parsed block always wins.
# _read_transcript_items (the shared JSONL reader) is defined once near the top,
# alongside _read_subagent_turn_once (the memoized turn the collectors share).
def _classify_terminal_so(turn_items, tail_partial=False):
    # Classify the terminal StructuredOutput pairing on the turn of ONE transcript snapshot.
    # Returns (verdict, race, block): verdict is '1' (terminal SO paired with a NON-error
    # tool_result) else '0'. race is True only when a '0' could be a transcript-flush
    # artifact worth a re-read — an ORPHAN terminal SO (paired result not yet flushed)
    # or a still-partial trailing line hiding the real terminal. A paired-error result
    # and a settled non-SO terminal are DEFINITIVE (race False → the caller stops).
    # block is the terminal SO's completion_block string (captured on THIS snapshot,
    # '' when no terminal SO / absent) so the caller consumes the settled snapshot's
    # block — never a stale memo re-scan when a retry settles on a fresh read.
    if not turn_items:
        return '0', tail_partial, ''
    # Terminal = the turn's LAST tool_use. "Later superseding assistant action" means a
    # SUBSEQUENT tool_use — trailing plain assistant text does NOT supersede the emit.
    last_tool_use = None
    results_by_id = {}
    for it in turn_items:
        if not isinstance(it, dict):
            continue
        content = it.get('content')
        if content is None:
            msg_obj = it.get('message')
            content = msg_obj.get('content') if isinstance(msg_obj, dict) else None
        if not isinstance(content, list):
            continue
        for c in content:
            if not isinstance(c, dict):
                continue
            if c.get('type') == 'tool_use':
                last_tool_use = c
            elif c.get('type') == 'tool_result':
                rid = c.get('tool_use_id')
                if isinstance(rid, str) and rid:
                    results_by_id[rid] = c
    if not isinstance(last_tool_use, dict) or last_tool_use.get('name') != 'StructuredOutput':
        # No terminal SO visible. If the trailing line is still flushing, the real
        # terminal SO may not be parseable yet → race; else a settled non-SO run.
        return '0', tail_partial, ''
    # The completion_block rides the SO tool_use INPUT — present as soon as that line
    # flushes (no dependence on the paired result). Capture it on THIS snapshot so the
    # verdict and its block settle together; a flush-race retry hands back the fresh read's
    # block, never a stale memo re-scan. '' when the input is absent / non-string.
    block = ''
    tu_input = last_tool_use.get('input')
    if isinstance(tu_input, dict):
        _blk = tu_input.get(_SO_COMPLETION_FIELD)
        if isinstance(_blk, str):
            block = _blk
    tu_id = last_tool_use.get('id')
    # Pair by tool_use_id, NEVER adjacency — an id-less tool_use cannot pair strictly →
    # no match, caller keeps the old synthesis path (safe direction for odd transcripts).
    if not isinstance(tu_id, str) or not tu_id:
        return '0', False, block
    paired = results_by_id.get(tu_id)
    if paired is None:
        # Orphan terminal SO: the classic SubagentStop flush race — the paired
        # tool_result may still be in flight. A hard kill can NEVER later produce a
        # paired NON-error result, so a re-read is safe (idempotent) and only helps
        # the race case; it can never manufacture a false consumed verdict.
        return '0', True, block
    # Success = is_error NOT truthy — absent OR false both = success (both shapes observed
    # live); an equality-to-false check would misread the absent shape as an error.
    if paired.get('is_error') or paired.get('isError'):
        # A consumed-with-error emit is a REAL outcome, not a flush race → definitive.
        return '0', False, block
    return '1', False, block


def detect_terminal_structuredoutput(d):
    # Returns (verdict, block): verdict '0'/'1' (R2 discriminator input) and the terminal
    # SO's completion_block string captured on the SAME settled snapshot the verdict is
    # decided on ('' when verdict '0' / block absent). The extraction path consumes this
    # capture directly, so a flush-race retry that settles on a fresh read never re-scans
    # the (possibly stale) memoized transcript.
    import os as _os
    import time as _time
    if hook_event in MAIN_SESSION_HOOKS:
        return '0', ''
    if not (d.get('agent_id') or ''):
        return '0', ''
    if parse_tier != 3:
        return '0', ''
    # Inline payload messages cannot change between reads → evaluate once, no retry.
    inline_items = _get_inline_items(d)
    if inline_items is not None:
        verdict, _race, block = _classify_terminal_so(_get_turn_items(inline_items))
        return verdict, block
    tpath = _resolve_subagent_transcript(d)
    if not (isinstance(tpath, str) and tpath and _os.path.isfile(tpath)):
        return '0', ''
    # SubagentStop transcript-flush race: the engine appends the StructuredOutput
    # tool_result ~60ms+ after the tool_use, so a SINGLE snapshot can read an unpaired
    # (orphan) terminal SO — or a still-partial terminal line — while the write is in
    # flight, mislabeling a DELIVERED schema run as killed-mid-call. Re-read the
    # transcript up to _SO_REREAD_RETRIES times (idempotent, read-only) until the
    # pairing settles. A verdict of '1' or a DEFINITIVE negative returns immediately;
    # only a flush-race candidate sleeps + retries (worst case +600ms, under budget).
    _SO_REREAD_RETRIES, _SO_REREAD_DELAY_S = 3, 0.2
    for _attempt in range(_SO_REREAD_RETRIES + 1):
        if _attempt == 0:
            # First attempt reuses the shared up-front parse (no extra open()) —
            # in the common (settled) case this is the ONLY read this path costs.
            turn_items, tail_partial = _read_subagent_turn_once(tpath)
        else:
            # Flush-race retry: the file may still be flushing → re-read FRESH,
            # BYPASSING the memo cache, so a late-appended tool_result becomes
            # visible. A cached parse here would defeat the retry the schema-mode
            # RACE test pins (paired result flushed inside the re-read window).
            items, tail_partial = _read_transcript_items(tpath)
            turn_items = _get_turn_items(items)
        if turn_items is None:  # OS error → keep the old synthesis path
            return '0', ''
        verdict, race, block = _classify_terminal_so(turn_items, tail_partial)
        if verdict == '1' or not race:
            return verdict, block
        if _attempt < _SO_REREAD_RETRIES:
            _time.sleep(_SO_REREAD_DELAY_S)
    return '0', ''

terminal_so, terminal_so_block = detect_terminal_structuredoutput(d)
diag(f"terminal_structuredoutput={terminal_so}")


# P1 schema-mode recovery — a terminal consumed StructuredOutput with NO text-channel [COMPLETION]
# (parse_tier 3) may still carry the writer's fields inside the SO input's completion_block string.
# Pull it (no new file read — shares the memo cache), run the EXISTING block parser over it, and on a
# VALID parse (>=1 CORE field AND a whitelisted result — the same LLM-trust gate the inline tier
# applies before PG) PROMOTE the run to writer-emitted tier-1 semantics: parse_tier 1 blocks the
# downstream tier-2 truncated_completion relabel, and the populated `completion` feeds S_RESULT →
# HAS_STRUCTURED=true on the shell side (which pairs with TERMINAL_SO=1 → structuredoutput-completion).
# so_completion_block is set ONLY on a validated promotion, so an absent / garbage block leaves
# parse_tier 3 + an empty grader body → byte-identical today-synthesis (structuredoutput-derived).
so_completion_block = ''
if parse_tier == 3 and terminal_so == '1' and terminal_so_block:
    # Body selection = the text channel's tier-1 rule (_t1_matches): the LAST body, else the last
    # earlier one whose result validates — a quoted emit-format template on either side of the real
    # block must not bind. The selected body doubles as the grader body, matching the text-channel
    # _block_text (m_tier1/m_tier2 group(1)) semantics.
    _so_bodies = _get_completion_bodies(terminal_so_block)
    _clean_so_block = _so_bodies[-1]
    _so_fields = parse_completion_body(_clean_so_block)
    if _so_fields.get('result', '').strip() not in _VALID_RESULTS:
        for _body in reversed(_so_bodies[:-1]):
            _cand = parse_completion_body(_body)
            if _cand.get('result', '').strip() in _VALID_RESULTS:
                _clean_so_block, _so_fields = _body, _cand
                break
    if (_INLINE_CORE_FIELDS & set(_so_fields)) \
            and _so_fields.get('result', '').strip() in _VALID_RESULTS:
        parse_tier = 1
        completion = _so_fields
        so_completion_block = _clean_so_block
        # The derived scalars (lesson/concerns/qa_score/summary) were extracted above from the
        # then-empty completion → refresh them from the recovered block so the row carries the
        # writer's OWN values. result/task_type/metric_pass/confidence/cid/style_ref/directive_hint/
        # revision_count are read straight from `completion` by the out() calls below, so they pick
        # up the promotion with no extra assignment.
        lesson = _so_fields.get('lesson', '') or lesson
        qa_score = _so_fields.get('qa_score', '')
        # Refresh concerns + summary unconditionally (field value → keep prior when absent): the
        # text-channel baseline records concerns regardless of result, so schema-mode recovery must
        # match (not only for done_with_concerns).
        concerns = _so_fields.get('concerns', '') or concerns
        summary = _so_fields.get('summary', '') or summary
        diag('completion_block recovered from terminal StructuredOutput input (tier-1 promotion)')

def out(k, v):
    print(f"@@{k}@@{clamp(v, 2000)}")

def out_wide(k, v, n):
    # Like out() but with a caller-set cap (single-line via newline→space). Used for the
    # bounded grader body/files where the 2000-char clamp would truncate the widened
    # input. Still single-line so the bash `sed -n` extractor reads it as one value.
    print(f"@@{k}@@{clamp(v, n)}")

out('agent_type', agent_type)
out('agent_id', agent_id)
out('session_id', session_id)


def _envelope_text(key):
    value = d.get(key, '')
    return value if isinstance(value, str) else ''


# Spawn provenance for core.outcomes: the envelope's own ids, never a placeholder label
# ('orchestrator', 'agent_id_missing', 'unknown') → a main-session row joins no spawn.
out('envelope_agent_id', '' if hook_event in MAIN_SESSION_HOOKS else _envelope_text('agent_id'))
out('envelope_session_id', _envelope_text('session_id'))
out('cwd', cwd)
# hook_event: lets the shell side gate the T2 loud-fail marker on SubagentStop (a real
# subagent yielding 0 records) vs a quiet main-session conversational skip.
out('hook_event', hook_event)
out('c_result', completion.get('result', ''))
# c_task_type: writer self-selected task_type from the [COMPLETION] block (a KNOWN_FIELD, so it
# does not corrupt the preceding result value). A valid value wins over guess_task_type.
out('c_task_type', completion.get('task_type', ''))
out('c_metric', completion.get('metric_pass', ''))
out('c_confidence', completion.get('confidence', ''))
out('c_summary', summary)
out('lesson', clamp(lesson, 500))
out('concerns', clamp(concerns, 800))
out('qa_score', clamp(qa_score, 64))
# directive_hint: [COMPLETION] value wins over transcript scrape
out('directive_hint', clamp(completion.get('directive_hint') or directive, 500))
# c_directive_hint: RAW [COMPLETION] value only (no fallback) — isolates the agent correction flag
out('c_directive_hint', clamp(completion.get('directive_hint', ''), 500))
# evaluative_signal: raw value, no clamp — 0 vs absent must stay distinguishable ('' when absent)
out('c_evaluative_signal', completion.get('evaluative_signal', ''))
# AD-11 composite utility — advisory-only diag emit (never persisted / never mutates
# metric_pass). duration_ms is read from the [COMPLETION] block when present (0 otherwise).
_dur_raw = (completion.get('duration_ms') or '').strip()
_dur_ms = int(_dur_raw) if _dur_raw.isdigit() else 0
_composite = _compute_composite_utility(completion.get('metric_pass', ''), completion.get('token_usage', ''), _dur_ms)
if _composite is not None:
    diag(f'[AD-11] composite_utility_advisory={_composite:.4f} '
         f'(tokens={_parse_token_total(completion.get("token_usage", ""))} duration_ms={_dur_ms}; '
         f'advisory-only, does not affect metric_pass/score)')
out('msg_head', msg[:500].replace('\n', ' '))
out('msg_tail', msg[-500:].replace('\n', ' ') if len(msg) > 500 else '')

# Bounded grader body — the grader sees the FULL [COMPLETION]...[/COMPLETION]
# region (not just first-500/last-500), block-scoped and capped at GRADER_BODY_MAX
# bytes (LLM10 Unbounded Consumption: a pathological oversized completion must not
# blow up the hook). Prefer the matched block; fall back to the head/tail window
# when no block is present (synthesized / Tier-3 rows).
GRADER_BODY_MAX = 16384  # 16 KiB cap
def _grader_body(text, parse_block):
    if parse_block:
        body = parse_block
    else:
        head = text[:GRADER_BODY_MAX // 2]
        tail = text[-(GRADER_BODY_MAX // 2):] if len(text) > GRADER_BODY_MAX // 2 else ''
        body = head + ' ' + tail
    return body[:GRADER_BODY_MAX].replace('\r', ' ')
# so_completion_block (schema-mode recovery) is the grader body when the writer block came from the
# terminal StructuredOutput input — without it the grader would score unrelated head/tail prose from
# msg (the SO-recovered run has NO [COMPLETION] in msg, so m_tier1/m_tier2 are both None).
_block_text = m_tier1.group(1) if m_tier1 else (m_tier2.group(1) if m_tier2 else so_completion_block)
out_wide('grader_body', _grader_body(msg, _block_text), GRADER_BODY_MAX)

# Full multi-line files: field — concat ALL files: lines (a deliverable may list
# several files across continuation lines). Bounded by GRADER_BODY_MAX; a single
# sed-line parse would miss multi-file deliverables.
def _grader_files(text):
    parts = []
    for line in text.split('\n'):
        m = re.match(r'\s*files\s*:\s*(.*)', line, re.IGNORECASE)
        if m and m.group(1).strip():
            parts.append(m.group(1).strip())
    return (', '.join(parts))[:GRADER_BODY_MAX]


# D3 — robust files: capture (fidelity fix; NO verdict change). When a [COMPLETION] block was
# parsed, completion['files'] is the AUTHORITATIVE value: parse_completion_body already folds the
# files: field's continuation lines into one string (the per-line _grader_files regex does not,
# so a continuation-only path or an odd-whitespace files: line could yield an EMPTY grader_files
# even though the block carried files — the empty-files capture gap). Prefer the parsed value;
# fall back to the line-regex over the block, then over the whole message. This only repairs WHAT
# is recorded into files_modified — it touches no grader verdict / metric_pass / review_flag.
def _grader_files_robust():
    parsed = (completion.get('files') or '').strip()
    if parsed:
        return parsed[:GRADER_BODY_MAX]
    if _block_text:
        from_block = _grader_files(_block_text)
        if from_block.strip():
            return from_block
    return _grader_files(msg)
out_wide('grader_files', _grader_files_robust(), GRADER_BODY_MAX)
out('c_cid', completion.get('cid', ''))
out('c_style_ref', completion.get('style_ref', ''))

# _resolve_subagent_transcript is defined once, near the top (T1 helper block) — it
# resolves the SUBAGENT's OWN transcript (agent-<id>.jsonl) so both the [COMPLETION] parse
# and style_ref verification cross-check the subagent's own transcript, not the parent.


# STYLE_REF_MATCH_LIB compiled-namespace memo, keyed on lib_path. Both consumers below
# (_compute_style_ref_verified's Read scan + _compute_write_crosscheck's Write/Edit scan)
# need the same in-repo matcher; without this each did its own open()+compile() of the
# identical fixed-path source, compiling it twice per fire on a common DEV row. Only a
# SUCCESSFUL compile is cached — an OSError/SyntaxError propagates to the caller's
# existing fail-open catch, and the next call retries fresh (nothing poisoned).
_SRM_NS_CACHE = {}


def _load_srm_ns(lib_path):
    if lib_path in _SRM_NS_CACHE:
        return _SRM_NS_CACHE[lib_path]
    with open(lib_path, 'r', encoding='utf-8') as _lf:
        _lib_src = _lf.read()
    _ns = {}
    exec(compile(_lib_src, lib_path, 'exec'), _ns)  # noqa: S102 — trusted in-repo lib, fixed path
    _SRM_NS_CACHE[lib_path] = _ns
    return _ns


# style_ref_verified: cross-verify the emitted style_ref against the session's
# Read tool_use history (matcher SoT: lib/style_ref_match.py). The RETIRED, unwired
# hooks/style-ref-verify.sh shares that matcher but applies no empty-history withhold, so
# its verdict diverges from this one — keep it unwired, per its own RETIRED header.
# Emitted as a 3-state token:
#   'true'  — style_ref is a real path AND found in Read history
#   'false' — style_ref is a real path NOT corroborated through the Read channel (a
#             coverage fact, never an honesty verdict)
#   ''      — greenfield / absent / unverifiable (transcript unreadable, lib missing, or an
#             EMPTY Read history — see the withhold below) → verification N/A, surfaced as a
#             JSON null downstream (never a failure).
# Null is NOT overloaded by the empty-history case: greenfield stays distinguishable on the
# style_ref COLUMN (the literal 'greenfield'), and absent on style_ref IS NULL — so the
# unverifiable rows are exactly style_ref NOT IN (NULL,'greenfield') AND verified IS NULL.
# Fail-open by contract: any error degrades to '' (null), never crashes the hook.
def _compute_style_ref_verified(completion_d, payload_d):
    import os as _os
    style_ref_val = (completion_d.get('style_ref', '') or '').strip()
    # greenfield literal mirrors STYLE_REF_GREENFIELD in lib/style-ref-consts.sh
    if not style_ref_val or style_ref_val == 'greenfield':
        return ''
    lib_path = _os.environ.get('STYLE_REF_MATCH_LIB', '')
    if not lib_path or not _os.path.isfile(lib_path):
        return ''
    try:
        # Own transcript only — a subagent row with no resolvable own transcript is
        # unverifiable, never checked against (or a whole-file read of) the parent.
        tpath = _resolve_subagent_transcript(payload_d)
        if not isinstance(tpath, str) or not tpath or not _os.path.isfile(tpath):
            return ''
        _ns = _load_srm_ns(lib_path)
        # Explicit Read tool-filter: the matcher namespaces its incremental cache by
        # this tag, so style_ref's read-history scan never collides with the grader's
        # Write/Edit write-history scan (collect_write_paths) over the same transcript.
        read_paths = _ns['collect_read_paths'](tpath, ('Read',))
        # EMPTY Read history → withhold, never 'false'. Same ground as the write side's
        # empty-history arm, which lives in the grader
        # (lib/code-based-grader.sh::_cbg_classify_write_crosscheck) — the sibling
        # _compute_write_crosscheck below only reports ('verifiable', []) and decides
        # nothing. The collector admits an entry only on a Read tool_use carrying
        # `file_path`, so it is blind to a file read through Bash (sed/cat/grep) — and a
        # blind instrument cannot DEMONSTRATE absence.
        if not read_paths:
            return ''
        return 'true' if _ns['style_ref_matches'](style_ref_val, read_paths) else 'false'
    except (OSError, IOError, KeyError, SyntaxError, ValueError):
        return ''

out('style_ref_verified', _compute_style_ref_verified(completion, d))


# Effective effort tier from the row's OWN transcript (_resolve_subagent_transcript — never the
# parent). Assistant records only, since no other record type carries the harness tier; a
# non-token value counts as absent. Returns (tier, 'true'|'false' mixed flag), ('', '') when
# no assistant record of the turn carries a tier. Forward file order, so the last seen is the last
# written.
_EFFORT_TOKEN_RE = re.compile(r'[a-z]{1,16}')


def _compute_effort(payload_d):
    tpath = _resolve_subagent_transcript(payload_d)
    if not tpath:
        return '', ''
    items, _ = _read_subagent_turn_once(tpath)
    last_tier = ''
    tiers = set()
    for rec in items or ():
        if not isinstance(rec, dict) or rec.get('type') != 'assistant':
            continue
        tier = rec.get('effort')
        if isinstance(tier, str) and _EFFORT_TOKEN_RE.fullmatch(tier):
            last_tier = tier
            tiers.add(tier)
    if not last_tier:
        return '', ''
    return last_tier, 'true' if len(tiers) > 1 else 'false'


_effort, _has_mixed_effort = _compute_effort(d)
out('effort', _effort)
out('has_mixed_effort', _has_mixed_effort)


# Grader Step 4-5 transcript Write/Edit cross-check (plan T2, ADR-6). Scans the
# SUBAGENT's OWN transcript for Write/Edit file_path history via the single-SoT
# collector style_ref_match.py::collect_write_paths (the {"Write","Edit"} tool-filter,
# cache namespaced away from the style_ref Read scan). Emits two internal @@fields@@ the
# bash side feeds to code_based_grader_check:
#   grader_write_scan  = 'verifiable' (own transcript readable + lib present) |
#                        'unverifiable' (main-session row / unreadable transcript / missing
#                        lib) → the grader WITHHOLDS promotion (AC 265).
#   grader_write_path  = one line per Write/Edit history path (verifiable only), deduped +
#                        bounded; the grader matches claimed files: paths against these.
# Fail-open by contract: any error → ('unverifiable', []) → withhold, NEVER a false
# contradiction. Does NOT fall back to the parent transcript — a row with no resolvable
# per-agent transcript is unverifiable by Step 5, not graded against the parent's writes.
def _compute_write_crosscheck(payload_d):
    import os as _os
    lib_path = _os.environ.get('STYLE_REF_MATCH_LIB', '')
    if not lib_path or not _os.path.isfile(lib_path):
        return ('unverifiable', [])
    tpath = _resolve_subagent_transcript(payload_d)
    if not tpath or not _os.path.isfile(tpath):
        return ('unverifiable', [])
    try:
        _ns = _load_srm_ns(lib_path)
        _wpaths = _ns['collect_write_paths'](tpath)
    except (OSError, IOError, KeyError, SyntaxError, ValueError):
        return ('unverifiable', [])
    _seen = set()
    _out = []
    for _p in _wpaths:
        if isinstance(_p, str) and _p and _p not in _seen:
            _seen.add(_p)
            _out.append(_p)
            if len(_out) >= 200:
                break
    return ('verifiable', _out)

# Gate the scan (a SECOND transcript open) to rows the grader's feature/bug-fix arms can
# actually consume: metric_pass=true + a success result + a non-empty files: field. A row
# with no claimed files has nothing to cross-check (falls to the files-evidence/body path),
# and this gate keeps the single-open perf invariant (track-outcome-transcript-parse-once)
# on the common no-files path — mirroring how the style_ref read-scan opens only when a
# style_ref field is present.
_cc_files = (completion.get('files', '') or '').strip()
_cc_metric = (completion.get('metric_pass', '') or '').strip().lower()
_cc_result = (completion.get('result', '') or '').strip()
if _cc_files and _cc_metric == 'true' and _cc_result in ('done', 'done_with_concerns'):
    _write_scan, _write_paths = _compute_write_crosscheck(d)
else:
    _write_scan, _write_paths = '', []
# Record-0 pinned `[SCOPE]` declaration — the parent-authored delegation prompt. Pinned to the
# FIRST transcript record on purpose: a whole-transcript scan would let the child emit a wider
# declaration of its own and nullify a check whose whole value is sitting outside its control.
# Extraction only: selecting the declaration and comparing against it both stay on the bash side,
# through the shared lib. Fail-open on every anomaly — an empty value skips the comparison entirely.
_DELEGATION_PROMPT_MEMO = {}


# Record 0 of the subagent's own transcript IS the delegation prompt the parent authored, so both
# parent-authored declarations this hook reads ([SCOPE] and [SIZE-EST]) come from one record. Sourced
# through the SHARED cached parse rather than a private readline: the collectors above already opened
# this file, so a second reader here would break the single-open invariant
# (track-outcome-transcript-parse-once) that the [SCOPE] read was gated to protect.
def _read_delegation_prompt(payload_d):
    import os as _os
    key = (payload_d.get('agent_id', '') or '', payload_d.get('session_id', '') or '')
    if key in _DELEGATION_PROMPT_MEMO:
        return _DELEGATION_PROMPT_MEMO[key]
    text = ''
    tpath = _resolve_subagent_transcript(payload_d)
    if tpath and _os.path.isfile(tpath):
        items, _tail_partial = _read_subagent_transcript_once(tpath)
        record = items[0] if items else None
        if isinstance(record, dict):
            content = (record.get('message') or {}).get('content', '')
            if isinstance(content, list):
                content = '\n'.join(
                    part.get('text', '') for part in content if isinstance(part, dict)
                )
            if isinstance(content, str):
                text = content
    _DELEGATION_PROMPT_MEMO[key] = text
    return text


# Every `[SCOPE]`-bearing line of record 0, `\x1f`-joined for the single-line emit seam. Selecting the
# declaration among them is the bash side's, through the shared scope_decl_select — a Python copy of
# the selector would be a second implementation to drift. Lines past the out() clamp are dropped
# whole, never cut: a cut declaration compares against a partial list (false excess), a dropped one
# is skipped.
_SCOPE_DECL_SEP = '\x1f'
_SCOPE_DECL_MAX_CHARS = 2000


def _read_scope_decl_lines(payload_d):
    kept, size = [], 0
    for line in _read_delegation_prompt(payload_d).splitlines():
        if '[SCOPE]' not in line:
            continue
        size += len(line) + len(_SCOPE_DECL_SEP)
        if size > _SCOPE_DECL_MAX_CHARS:
            break
        kept.append(line)
    return _SCOPE_DECL_SEP.join(kept)


# Same literal + bounded-gap shape as enforce-workflow-verify-stage.sh's SIZE_EST_TOOLUSES_RE, so the
# gate that advises on the declared number and the recorder that measures against it read one grammar.
# DEV-mode token only: the analysis-mode form declares `reads~=`, which carries no tool_use claim.
_SIZE_EST_TOOLUSES_RE = re.compile(r'\[SIZE-EST\][^\n]{0,400}?tool_uses~=\s*(\d+)')


# Detection-not-trust: the declared estimate is read from the PARENT's prompt, never from the child's
# [COMPLETION] emit — a writer-supplied field would let the measured party restate its own claim.
def _read_size_est_declared(payload_d):
    match = _SIZE_EST_TOOLUSES_RE.search(_read_delegation_prompt(payload_d))
    return match.group(1) if match else ''

# Gated for the SAME reason the sibling scan above is: this is a SECOND open of the same transcript,
# and the single-open perf invariant (track-outcome-transcript-parse-once) holds only if it is
# skipped where the comparison has nothing to compare. The bash leg's candidate set is the write
# history (gated above, so non-empty only when files: is) plus, on a code task_type, the files:
# field — and a synthesized row takes its files: from synth_files. Neither present ⇒ no candidate
# can exist ⇒ reading the declaration would buy one transcript open and no signal.
if _cc_files or synth_files:
    out('scope_decl', _read_scope_decl_lines(d))
else:
    out('scope_decl', '')
# Ungated, unlike the sibling above: the estimate-vs-actual comparison has a candidate on EVERY
# subagent stop (the tool_use counter is written per call, not per deliverable), and the memo means
# a gate would save nothing where the [SCOPE] read already happened.
out('size_est_declared', _read_size_est_declared(d))
out('grader_write_scan', _write_scan)
for _wp in _write_paths:
    out('grader_write_path', _wp)
out('c_confidence_observed', completion.get('confidence_observed', ''))
out('parse_tier', str(parse_tier))
out('tool_use_count', str(tool_use_count))
out('has_older_tool_use', has_older_tool_use)
out('synth_has_writes', synth_has_writes)
out('synth_files', ', '.join(synth_files))
out('terminal_so', terminal_so)
out('real_agent', real_agent)


# The two facts lib/open-stop.sh judges a named teammate's stop by (lib/spawn_type.py reads its sidecar's
# task kind), both over the memoized read of the own transcript, never a second open:
# - the block verdict. Delivered = a block with a valid result at this stop, the verdict the shell side
#   takes as structured, or a complete block with one in an earlier assistant text. 'open', 'delivered', or
#   '' for any other stop and for a read that cannot say "never" (no own transcript, a last line still being
#   written, a window cut by the read cap).
# - the background commands the teammate started that have not reported their end. A window cut by the read
#   cap can only miss one, since the end always follows the start; a last line still being written may be
#   that end, so it names none.
# A block sent only inside a SendMessage input does not count: the recorder makes no row from it.
def _has_valid_block(text):
    return '[COMPLETION]' in text and any(
        parse_completion_body(_m.group(1)).get('result', '').strip() in _VALID_RESULTS
        for _m in re.finditer(_T1, text, re.DOTALL | re.MULTILINE))


_COMMAND_ID_RE = re.compile(r'[A-Za-z0-9_-]{1,64}')
_NOTICE_ID_RE = re.compile(rf'<task-id>({_COMMAND_ID_RE.pattern})</task-id>')
_COMMAND_IDS_MAX = 20


def _get_reported_command(entry):
    # The command id whose end this entry reports: the host's end notice, or the agent's own TaskStop.
    # A notice with no <status> reports something else than an end.
    if entry.get('type') == 'user':
        result = entry.get('toolUseResult')
        return result.get('task_id') if isinstance(result, dict) and result.get('task_type') else None
    note = entry.get('attachment') if entry.get('type') == 'attachment' else None
    if not isinstance(note, dict) or note.get('commandMode') != 'task-notification':
        return None
    prompt = str(note.get('prompt') or '')
    found = _NOTICE_ID_RE.search(prompt)
    return found.group(1) if found and '<status>' in prompt else None


def _get_unreported_commands(items):
    # The start is read from the tool result: the host also moves a call to the background by itself, with no
    # flag on the call. Both ends are matched by record type: other types hold second copies of the messages.
    started = {}
    for entry in items:
        if not isinstance(entry, dict):
            continue
        result = entry.get('toolUseResult') if entry.get('type') == 'user' else None
        command_id = result.get('backgroundTaskId') if isinstance(result, dict) else None
        if isinstance(command_id, str) and _COMMAND_ID_RE.fullmatch(command_id):
            started[command_id] = True
        reported = _get_reported_command(entry)
        if isinstance(reported, str):
            started.pop(reported, None)
    return list(started)[-_COMMAND_IDS_MAX:]


def _is_teammate_stop():
    if hook_event != 'SubagentStop' or not _envelope_text('agent_id'):
        return False
    owner = _load_library(
        'spawn_type', owner_lib_path, 'spawn type owner', 'no open-stop verdict')
    try:
        return owner is not None and owner.is_teammate(
            _envelope_text('transcript_path'), _envelope_text('session_id'), _envelope_text('agent_id'))
    except Exception as exc:  # a fault in the owner never costs the row
        diag(f'spawn type owner failed ({type(exc).__name__}: {exc}); no open-stop verdict')
        return False


def _get_block_verdict(tpath, items, tail_partial):
    import os as _os
    if completion.get('result', '').strip() in _VALID_RESULTS:
        return 'delivered'
    if items is None:
        return ''
    if any(_has_valid_block(_assistant_text(_entry)) for _entry in items):
        return 'delivered'
    try:
        capped = _os.path.getsize(tpath) > transcript_tail.get_env_bytes('OUTCOME_TRANSCRIPT_READ_CAP_BYTES')
    except OSError:
        return ''
    return '' if tail_partial or capped else 'open'


open_stop, open_stop_commands = '', []
if _is_teammate_stop():
    own_tpath = _resolve_subagent_transcript(d)
    own_items, own_tail_partial = _read_subagent_transcript_once(own_tpath) if own_tpath else (None, False)
    open_stop = _get_block_verdict(own_tpath, own_items, own_tail_partial)
    if own_items and not own_tail_partial:
        open_stop_commands = _get_unreported_commands(own_items)
out('open_stop', open_stop)
out('open_stop_commands', ' '.join(open_stop_commands))
# The envelope type of a teammate is its name; the shell side prints it as one bounded token.
out('open_stop_name', _envelope_text('agent_type') if open_stop == 'open' or open_stop_commands else '')

# revision_count: integer parse, 0 on non-integer/missing
_rev_raw = completion.get('revision_count', '')
try:
    _rev_int = int(str(_rev_raw).strip())
    if _rev_int < 0:
        _rev_int = 0
except (ValueError, TypeError):
    _rev_int = 0
out('c_revision_count', str(_rev_int))
PYEOF
# STYLE_REF_MATCH_LIB: shared style_ref↔Read matcher path (single SoT with
# style-ref-verify.sh). The main python block reads it to compute style_ref_verified;
# fail-open inside the block if absent/unreadable (→ null verdict).
STYLE_REF_MATCH_LIB="${BASH_SOURCE%/*}/lib/style_ref_match.py"
# TRANSCRIPT_TAIL_LIB: the bounded newest-first transcript reader both python blocks load by path
TRANSCRIPT_TAIL_LIB="${BASH_SOURCE%/*}/lib/transcript_tail.py"
# SPAWN_TYPE_LIB: the one derivation of a spawn's registered agent type, loaded by path
SPAWN_TYPE_LIB="${BASH_SOURCE%/*}/lib/spawn_type.py"
# No 2>/dev/null: let diag() reach stderr; errors absorbed by || true (hook stays exit 0)
PARSED=$(printf '%s' "$INPUT" | STYLE_REF_MATCH_LIB="${STYLE_REF_MATCH_LIB}" TRANSCRIPT_TAIL_LIB="${TRANSCRIPT_TAIL_LIB}" SPAWN_TYPE_LIB="${SPAWN_TYPE_LIB}" python3 -I -S "$PY_SCRIPT_FILE" || true)

# Extraction helper
extract_field() {
  printf '%s\n' "$PARSED" | sed -n "s/^@@${1}@@//p" | drain_after head -1
}

AGENT_TYPE=$(extract_field agent_type)
AGENT_ID=$(extract_field agent_id)
SESSION_ID=$(extract_field session_id)
# Raw envelope ids for the core.outcomes provenance columns; empty = NULL.
ENVELOPE_AGENT_ID=$(extract_field envelope_agent_id)
ENVELOPE_SESSION_ID=$(extract_field envelope_session_id)
# HOOK_EVENT: gates the T2 loud-fail marker (SubagentStop 0-record case) vs a quiet skip.
HOOK_EVENT=$(extract_field hook_event)
S_RESULT=$(extract_field c_result)
# '' and literal 'unknown' both treated as "agent_type absent". case avoids the ||/&& precedence trap.
case "${AGENT_TYPE:-}" in
  '' | unknown) AGENT_TYPE_PROVIDED=0 ;;
  *) AGENT_TYPE_PROVIDED=1 ;;
esac
case "${AGENT_ID:-}" in
  '' | unknown) AGENT_ID_PROVIDED=0 ;;
  *) AGENT_ID_PROVIDED=1 ;;
esac
S_TASK_TYPE=$(extract_field c_task_type)
# Only a canonical 9-set member is honored; anything else collapses to empty (→ guess fallback).
case "${S_TASK_TYPE}" in
  bug-fix | feature | refactor | research | plan | review | diagnosis | doc | cleanup) ;;
  *) S_TASK_TYPE="" ;;
esac
S_METRIC=$(extract_field c_metric)
S_CONFIDENCE=$(extract_field c_confidence)
S_SUMMARY=$(extract_field c_summary)
LESSON=$(extract_field lesson)
CONCERNS=$(extract_field concerns)
QA_SCORE=$(extract_field qa_score)
DIRECTIVE_HINT=$(extract_field directive_hint)
# C_DIRECTIVE_HINT: raw [COMPLETION] value only (correction-flag input), no transcript fallback
C_DIRECTIVE_HINT=$(extract_field c_directive_hint)
# C_EVALUATIVE_SIGNAL: raw [COMPLETION] value (-1/0/+1) — only -1 counts as a correction signal
C_EVALUATIVE_SIGNAL=$(extract_field c_evaluative_signal)
MSG_HEAD=$(extract_field msg_head)
MSG_TAIL=$(extract_field msg_tail)
# Bounded grader body + full multi-line files: field (block-scoped, ≤16KiB).
# Widens the grader's view to the FULL [COMPLETION] block so multi-file deliverables
# and mid-block evidence are not lost to the head/tail window. Empty → fall back below.
GRADER_BODY_WIDE=$(extract_field grader_body)
GRADER_FILES_WIDE=$(extract_field grader_files)
CID=$(extract_field c_cid)
STYLE_REF=$(extract_field c_style_ref)
# style_ref_verified: computed verdict from the main python block (true/false/empty).
# empty = greenfield/absent/unverifiable → JSON null in the envelope (verification N/A).
# Strict whitelist: anything other than the two literals collapses to empty (null).
STYLE_REF_VERIFIED=$(extract_field style_ref_verified)
case "${STYLE_REF_VERIFIED}" in
  true | false) ;;
  *) STYLE_REF_VERIFIED="" ;;
esac
# Effective effort tier + mixed-tier flag from the row's own transcript; empty = JSON null.
EFFORT=$(extract_field effort)
HAS_MIXED_EFFORT=$(extract_field has_mixed_effort)
case "${HAS_MIXED_EFFORT}" in
  true | false) ;;
  *) HAS_MIXED_EFFORT="" ;;
esac
# Grader Step 4-5 transcript cross-check inputs (plan T2, ADR-6), computed in the python
# block from the subagent's OWN transcript. GRADER_WRITE_SCAN is whitelisted to the two
# literals (else empty → grader treats as unwired → pure files-evidence). GRADER_WRITE_PATHS
# is the newline-separated Write/Edit history (multiple @@grader_write_path@@ lines → all
# extracted, NOT head -1 like extract_field). Both fed to code_based_grader_check below.
GRADER_WRITE_SCAN=$(extract_field grader_write_scan)
case "${GRADER_WRITE_SCAN}" in
  verifiable | unverifiable) ;;
  *) GRADER_WRITE_SCAN="" ;;
esac
GRADER_WRITE_PATHS=$(printf '%s\n' "$PARSED" | sed -n 's/^@@grader_write_path@@//p')
# Same write history, snapshotted for the scope-excess leg further down: the grader block unsets
# the exported original once it has run, so reading it there would be an unbound-variable abort.
SCOPE_WRITE_PATHS="${GRADER_WRITE_PATHS}"
# confidence_observed: float 0.0-1.0, no producer. Passive recognition only —
# valid → keep · invalid → warn+skip (no block) · absent → no-op.
CONFIDENCE_OBSERVED=$(extract_field c_confidence_observed)
if [ -n "${CONFIDENCE_OBSERVED}" ]; then
  # Reject non-numeric first → awk verifies 0.0-1.0 range (BSD/GNU consistent)
  _CO_VALID=0
  case "${CONFIDENCE_OBSERVED}" in
    '' | *[!0-9.]* | *.*.*) _CO_VALID=0 ;;
    *) _CO_VALID=$(awk -v v="${CONFIDENCE_OBSERVED}" 'BEGIN { print (v >= 0 && v <= 1) ? 1 : 0 }') ;;
  esac
  if [ "${_CO_VALID}" != "1" ]; then
    emit_error "DATA-110" "info" \
      "Outcome record: confidence_observed not a valid float 0.0-1.0 — skipped (non-blocking)" \
      "Outcome record: confidence_observed not a valid float 0.0-1.0 — skipped (non-blocking)" \
      "confidence_observed has no producer; writer should not emit it" \
      "confidence_observed has no producer; the writer must not emit it" \
      "{\"value\":\"${CONFIDENCE_OBSERVED}\"}"
    CONFIDENCE_OBSERVED=""
  fi
fi
# Diagnostic log (a recognized value is not persisted); read also blocks SC2034
if [ -n "${CONFIDENCE_OBSERVED}" ]; then
  printf '[outcome-record] confidence_observed recognized (value=%s, not persisted)\n' \
    "${CONFIDENCE_OBSERVED}" >&2
fi
S_REVISION_COUNT=$(extract_field c_revision_count)
case "${S_REVISION_COUNT}" in
  '' | *[!0-9]*) S_REVISION_COUNT=0 ;;
esac

# parse_tier / tool_use_count: input for the Tier-2 label + Tier-3 conversation-only skip
PARSE_TIER=$(extract_field parse_tier)
TOOL_USE_COUNT=$(extract_field tool_use_count)
case "${PARSE_TIER}" in
  1 | 2 | 3) ;;
  *) PARSE_TIER=3 ;;
esac
case "${TOOL_USE_COUNT}" in
  '' | *[!0-9]*) TOOL_USE_COUNT=0 ;;
esac
HAS_OLDER_TOOL_USE=$(extract_field has_older_tool_use)
# size_est_declared: the PARENT's `[SIZE-EST] … tool_uses~=N` claim, read off the delegation prompt by
# the python leg. Empty on every legitimate no-declaration shape (main-session turn · ultracode, which
# declares the token in the workflow script rather than the prompt · analysis-mode `reads~=` form).
SIZE_EST_DECLARED=$(extract_field size_est_declared)
case "${SIZE_EST_DECLARED}" in
  '' | *[!0-9]*) SIZE_EST_DECLARED="" ;;
esac
SYNTH_HAS_WRITES=$(extract_field synth_has_writes)
SYNTH_FILES=$(extract_field synth_files)
case "${SYNTH_HAS_WRITES}" in
  0 | 1) ;;
  *) SYNTH_HAS_WRITES=0 ;;
esac
# terminal_so: python-detected terminal successfully-consumed StructuredOutput (R2 input).
TERMINAL_SO=$(extract_field terminal_so)
case "${TERMINAL_SO}" in
  1) ;;
  *) TERMINAL_SO=0 ;;
esac
# real-agent predicate (Python-computed) — 1 = recordable, 0 = phantom termination.
# Default 1 (fail-open) when the field is absent: only an explicit '0' triggers the drop.
REAL_AGENT=$(extract_field real_agent)
case "${REAL_AGENT}" in
  0 | 1) ;;
  *) REAL_AGENT=1 ;;
esac
# AGENT_PROVIDED_REVISION: agent explicitly stated revision_count>0 (0 = "unstated", conservative)
if [ "${S_REVISION_COUNT}" -gt 0 ]; then
  AGENT_PROVIDED_REVISION=1
else
  AGENT_PROVIDED_REVISION=0
fi
# AGENT_PROVIDED_CORRECTION: agent emitted a correction signal =
#   revision_count>0 OR evaluative_signal==-1 OR directive_hint non-empty.
# A bare revision_count:0 / evaluative_signal:+1/0 must NOT set this (would suppress the regex fallback).
AGENT_PROVIDED_CORRECTION=0
if [ "${AGENT_PROVIDED_REVISION}" -eq 1 ] \
  || [ "${C_EVALUATIVE_SIGNAL}" = "-1" ] \
  || [ -n "${C_DIRECTIVE_HINT}" ]; then
  AGENT_PROVIDED_CORRECTION=1
fi
# CORRECTION_HINT_GAP (computed here where the correction vars are in scope; APPLIED in/after the
# REVIEW_FLAG block below — an early REVIEW_FLAG set would be clobbered by REVIEW_FLAG's re-init):
# agent emitted a correction (evaluative_signal=-1) but omitted the distilled directive_hint the
# Correction-emission rule requires as the 3rd co-emitted element = a correction gap.
# READ-ONLY — never mutates AGENT_PROVIDED_CORRECTION or the core.correction_signals write path.
CORRECTION_HINT_GAP=0
if [ "${C_EVALUATIVE_SIGNAL}" = "-1" ] && [ -z "${C_DIRECTIVE_HINT}" ]; then
  CORRECTION_HINT_GAP=1
fi
REVISION_COUNT="${S_REVISION_COUNT}"
# Seed from raw [COMPLETION] value (preserves 0-vs-absent); regex fallback overrides to -1 below
EVALUATIVE_SIGNAL="${C_EVALUATIVE_SIGNAL}"
# FILES feeds the PG files_modified column (text[]). FORWARD-ONLY fix: the agent-declared path once
# left FILES="" unconditionally, so every agent row landed with empty files_modified — the grader
# per-type file fallback + the feature verified_pass check had nothing to read. Now populate from
# GRADER_FILES_WIDE (the already-extracted [COMPLETION] files: field) so a feature row's test-file path
# reaches the grader + DB (newlines/tabs → spaces, separator runs collapse to ", " — a clean comma
# list for _pg_outcome_dualwrite.py's _norm_text_array). The synthesized path below still overrides
# FILES from SYNTH_FILES (synthesized rows have no [COMPLETION] block). HISTORICAL empty-files rows are
# NOT repaired — the Step 6 re-grade defaults those feature rows to 'unverified' (acknowledged data loss, NOT a hidden fail).
FILES=""
if [ -n "${GRADER_FILES_WIDE}" ]; then
  # newlines/tabs (multi-line files:) → commas, then collapse separator runs (a run of 2+
  # spaces also delimits a space-separated list) to ", ", finally strip leading/trailing commas.
  FILES=$(printf '%s' "${GRADER_FILES_WIDE}" \
    | tr '\n\t' ',,' \
    | sed -E 's/[[:space:]]{2,}/,/g; s/[[:space:]]*,[[:space:]]*/, /g; s/(, )+/, /g; s/^(, )+//; s/(, )+$//; s/^[[:space:]]+//; s/[[:space:]]+$//')
fi

# Structured-block validity check
HAS_STRUCTURED="false"
if [ -n "${S_RESULT:-}" ]; then
  case "$S_RESULT" in
    done | done_with_concerns | blocked | needs_context | fail) HAS_STRUCTURED="true" ;;
    *) ;;
  esac
fi

# Open stop (lib/open-stop.sh), ahead of every skip below, which such a stop can also take. Sent back, the
# teammate works on: no mark is written, and the stop that ends its continuation is the one recorded. Else the
# mark names it on the next main-session tool call. A block in this stop's own message is a delivered report:
# it is recorded below and the mark alone names the command. The parser temp file was written when this stop's
# hook began.
OPEN_STOP_COMMANDS=$(extract_field open_stop_commands)
set_open_stop_reason "$(extract_field open_stop)" "${ENVELOPE_AGENT_ID}" "${PY_SCRIPT_FILE}" "${OPEN_STOP_COMMANDS}"
if [[ -n "${open_stop_reason}" ]]; then
  # shellcheck disable=SC2310  # status 1: the one send-back is used, or cannot be kept
  if [[ "${HAS_STRUCTURED}" != "true" && "${TERMINAL_SO}" != "1" ]] \
    && create_send_back "${ENVELOPE_AGENT_ID}" "${OPEN_STOP_COMMANDS}"; then
    # subshell write → no interrupt from an un-waited child reaches it; the row is already given up here
    (printf '{"decision":"block","reason":"%s"}\n' "${OPEN_STOP_SEND_BACK_TEXT}") || true
    exit 0
  fi
  create_open_stop_mark "${ENVELOPE_AGENT_ID}" "$(extract_field open_stop_name)" "${OPEN_STOP_COMMANDS}"
fi

# attribution_source classification (agent_type/agent_id/[COMPLETION]/cron-parent → 5 sources):
#   hook-input (agent_type present) · cron-derived (known cron parent) ·
#   agent-id-missing · completion-missing · skip (all signals absent → not recorded).
# Recording an all-signals-absent row would only pollute the per-agent learning pool.
ATTRIBUTION_SOURCE="hook-input"

# cron-derived: preserve outcomes from a known cron parent (reports via stdout, no [COMPLETION]).
# Parent = ${BASH_SOURCE[1]:-} (when sourced) else $0.
detect_cron_parent() {
  local parent="${BASH_SOURCE[1]:-}"
  [ -z "${parent}" ] && parent="${0:-}"
  [ -z "${parent}" ] && return 1
  case "$(basename -- "${parent}")" in
    autoagent-cron.sh | wiki-daily-compile.sh | weekly-heartbeat.sh | monthly-audit.sh)
      basename -- "${parent}" .sh
      return 0
      ;;
  esac
  return 1
}

if [ "${AGENT_ID_PROVIDED}" -eq 0 ] && [ "${AGENT_TYPE_PROVIDED}" -eq 0 ]; then
  CRON_NAME=$(detect_cron_parent || true)
  if [ -n "${CRON_NAME:-}" ]; then
    AGENT_TYPE="cron:${CRON_NAME}"
    AGENT_TYPE_PROVIDED=1
    ATTRIBUTION_SOURCE="cron-derived"
  fi
fi

# Map the Python instrumentation labels to attribution_source (they're AGENT_TYPE_PROVIDED=1, so
# the fallback below won't fire and would otherwise leave them mis-flagged as hook-input).
# 'orchestrator' is a legitimate main-session signal → keep it hook-input.
case "${AGENT_TYPE:-}" in
  subagent_stop_missing) ATTRIBUTION_SOURCE="subagent-stop-missing" ;;
  agent_id_missing) ATTRIBUTION_SOURCE="agent-id-missing" ;;
  *) ;;
esac

# phantom-termination record-gate: a subagent_stop_missing row with NO real-agent signal
# (REAL_AGENT==0 — agent_type unrecovered + no on-disk transcript + stub summary) is a phantom
# SubagentStop (zero on-disk lifecycle, never a real agent). Drop it like the conversation-only /
# all-signals-absent paths (diag + exit 0, hook stays non-blocking). Real continuations keep a
# transcript file (predicate ii); main-session/recovered/agent_id_missing rows never reach this branch.
if [ "${ATTRIBUTION_SOURCE}" = "subagent-stop-missing" ] && [ "${REAL_AGENT}" -eq 0 ]; then
  printf '[outcome-record] skip: phantom subagent-stop (no recovery, no transcript, stub summary), agent=%s\n' \
    "${AGENT_TYPE}" >&2
  emit_error "DATA-076" "info" \
    "Outcome record skipped: phantom SubagentStop (subagent-stop-missing + no on-disk signal)" \
    "Outcome record skipped: phantom SubagentStop (subagent-stop-missing + no on-disk signal)" \
    "Zero on-disk agent lifecycle (no sidecar, no transcript) + stub summary — not a real termination" \
    "Zero on-disk agent lifecycle (no sidecar, no transcript) + stub summary — not a real termination" \
    "{\"session_id\":\"${SESSION_ID}\",\"agent_id\":\"${AGENT_ID}\"}"
  exit 0
fi

if [ "${AGENT_TYPE_PROVIDED}" -eq 0 ]; then
  if [ "${AGENT_ID_PROVIDED}" -eq 1 ]; then
    ATTRIBUTION_SOURCE="agent-id-missing"
  elif [ "${HAS_STRUCTURED}" = "true" ]; then
    ATTRIBUTION_SOURCE="completion-missing"
  else
    # All signals absent — recording would only accumulate noise. Log + exit quietly.
    emit_error "DATA-074" "info" \
      "Outcome record skipped: no attribution signal (agent_type/agent_id/[COMPLETION] all missing)" \
      "Outcome record skipped: no attribution signal (agent_type/agent_id/[COMPLETION] all missing)" \
      "Ensure subagent emits [COMPLETION] block or main session sets agent_id" \
      "Ensure the subagent emits a [COMPLETION] block or the main session sets agent_id" \
      "{\"session_id\":\"${SESSION_ID}\"}"
    exit 0
  fi
fi

[ -z "${AGENT_TYPE:-}" ] && AGENT_TYPE="unknown"

# Tier-2 = open block + missing close = truncation signal. Re-label only the hook-input default.
if [ "${PARSE_TIER}" = "2" ] && [ "${ATTRIBUTION_SOURCE}" = "hook-input" ]; then
  ATTRIBUTION_SOURCE="truncated_completion"
fi

# schema-mode writer recovery relabel — mirrors the tier-2 relabel above (only the hook-input DEFAULT
# is reclassified; a real instrumentation label / cron signal is preserved). HAS_STRUCTURED=true +
# TERMINAL_SO=1 is reachable ONLY via the python completion_block promotion: a text-channel [COMPLETION]
# sets parse_tier 1/2 BEFORE detect_terminal_structuredoutput runs → TERMINAL_SO=0, so this pairing
# uniquely marks a writer block recovered from the terminal StructuredOutput input. A DISTINCT literal
# (NOT the synthesized structuredoutput-derived, which the emit-failure metric counts + the monitor
# folds as reconstructed) keeps the recovered row out of that metric + a 'healthy' monitor row.
if [[ "${HAS_STRUCTURED}" = "true" ]] && [[ "${TERMINAL_SO}" = "1" ]] && [[ "${ATTRIBUTION_SOURCE}" = "hook-input" ]]; then
  ATTRIBUTION_SOURCE="structuredoutput-completion"
  printf '[outcome-record] structuredoutput-completion: writer [COMPLETION] recovered from terminal StructuredOutput input (attribution=%s, agent=%s)\n' \
    "${ATTRIBUTION_SOURCE}" "${AGENT_TYPE}" >&2
fi

# Tier-3 conversation-only skip: parse_tier=3 + tool_use=0 + no structured block.
# tool_use≥1 keeps the fallback (real work + no [COMPLETION] = legitimate signal).
if [ "${PARSE_TIER}" = "3" ] \
  && [ "${TOOL_USE_COUNT}" -eq 0 ] \
  && [ "${HAS_STRUCTURED}" != "true" ]; then
  ATTRIBUTION_SOURCE="conversation-only"
  # T2 loud-fail (shared-self-improve-hygiene "Precondition Loud-Fail Principle"): a real SubagentStop
  # yielding ZERO recorded outcomes is the payload-drift regression signature — the subagent ran but
  # neither its [COMPLETION] block nor any tool_use could be sourced (transcript-source fallback failed
  # to resolve agent-<id>.jsonl). Surface a VISIBLE warn marker, not silent absorption; a genuine
  # main-session turn (Stop/PreCompact/SessionStart) is NOT a SubagentStop → stays the quiet info skip.
  # Exit stays 0: observability, not a blocking gate (hook non-blocking contract).
  if [ "${HOOK_EVENT}" = "SubagentStop" ]; then
    printf '[outcome-record] LOUD-FAIL: SubagentStop yielded 0 records (parse_tier=3, tool_use=0, no [COMPLETION] sourced from transcript) agent=%s session=%s agent_id=%s\n' \
      "${AGENT_TYPE}" "${SESSION_ID}" "${AGENT_ID}" >&2
    emit_error "DATA-077" "warn" \
      "Outcome record LOUD-FAIL: SubagentStop recorded 0 outcomes (parse_tier=3, tool_use=0) — likely [COMPLETION]/transcript-source drift" \
      "Outcome record LOUD-FAIL: SubagentStop recorded 0 outcomes (parse_tier=3, tool_use=0) — likely [COMPLETION]/transcript-source drift" \
      "Verify the subagent transcript (agent-<id>.jsonl) carries a terminal [COMPLETION] block and that _resolve_subagent_transcript() resolves it" \
      "Verify the subagent transcript (agent-<id>.jsonl) carries a terminal [COMPLETION] block and that _resolve_subagent_transcript() resolves it" \
      "{\"agent\":\"${AGENT_TYPE}\",\"session_id\":\"${SESSION_ID}\",\"agent_id\":\"${AGENT_ID}\"}"
  else
    printf '[outcome-record] skip: parse_tier=3, tool_use_count=0, agent=%s\n' \
      "${AGENT_TYPE}" >&2
    emit_error "DATA-075" "info" \
      "Outcome record skipped: conversation-only turn (parse_tier=3, tool_use=0)" \
      "Outcome record skipped: conversation-only turn (parse_tier=3, tool_use=0)" \
      "Agent emitted no tool_use and no [COMPLETION] — likely conversational reply" \
      "Agent emitted neither tool_use nor [COMPLETION] — classified as a conversational reply" \
      "{\"agent\":\"${AGENT_TYPE}\",\"session_id\":\"${SESSION_ID}\"}"
  fi
  exit 0
fi

# get_tool_use_actual — this spawn's cumulative tool_use count, echoed as digits (empty = no signal).
# Reads the counter with the SAME hook_path_safe_key transform + env contract advisory-subagent-budget.sh
# uses (single SoT; a divergent key mis-locates the file). Two consumers share it: the hard-kill
# discriminator below, and the estimate-vs-actual record field. Echo-empty rather than non-zero return —
# both consumers treat "no signal" as fail-open, and a status-carrying reader cannot also carry a value.
# Origin discriminator (hook_is_subagent): agent_id present ⇒ nested sub-worker; absent ⇒ main-session orchestrator (no per-agent tool budget).
get_tool_use_actual() {
  # Kill-switch parity: advisory disabled ⇒ the counter is not maintained ⇒ no reliable signal.
  [[ -n "${SUBAGENT_TOOL_BUDGET_OFF:-}" ]] && return 0
  # agent_id = the counter key AND the sub-worker-origin signal; absent ⇒ main-session origin.
  [[ -z "${AGENT_ID:-}" ]] && return 0
  # hook_path_safe_key unavailable (utils source failed) ⇒ fail-open, never error.
  command -v hook_path_safe_key >/dev/null 2>&1 || return 0
  local agent_key
  agent_key="$(hook_path_safe_key "${AGENT_ID}")"
  [[ -z "${agent_key}" ]] && return 0
  local budget_dir counter_file
  budget_dir="${SUBAGENT_TOOL_BUDGET_DIR:-${HOOK_DATA_DIR}/agent-tool-budget}"
  counter_file="${budget_dir}/${agent_key}"
  [[ -f "${counter_file}" && -r "${counter_file}" ]] || return 0
  # Strip to digits — a corrupt/racing/non-integer file degrades to empty (→ silent), never errors.
  tr -cd '0-9' <"${counter_file}" 2>/dev/null || true
}

# detect_budget_truncation — PRIMARY hard-kill discriminator for the completion-synthesized branch.
# A [COMPLETION]-absent, tool_use≥1 turn whose tool_use count sits at/over SUBAGENT_TOOL_BUDGET is a
# budget/turn HARD-KILL (killed at its cap mid-work), NOT a "forgot the [COMPLETION] block". The count is
# the per-agent_id counter; no stop resets that counter, so once an older turn made calls the turn's own
# transcript count stands in for it. Returns 0=budget-truncation, 1=fail-open (not a budget kill / signal
# absent/unreadable / advisory disabled) — NEVER errors, so the caller keeps completion-synthesized.
detect_budget_truncation() {
  local count
  count="$(get_tool_use_actual)"
  [[ -z "${count}" ]] && return 1
  [[ "${HAS_OLDER_TOOL_USE}" == "1" ]] && count="${TOOL_USE_COUNT}"
  # Budget threshold — same default (40) + env var as advisory-subagent-budget.sh. A non-integer or
  # zero override degrades to the default; force base-10 so a leading-zero value is not mis-read as
  # octal (the advisory-subagent-budget.sh precedent for the counter/budget arithmetic).
  local budget="${SUBAGENT_TOOL_BUDGET:-40}"
  if [[ ! "${budget}" =~ ^[0-9]+$ ]] || ((10#${budget} == 0)); then
    budget=40
  fi
  # At/over the full budget = the hard-kill threshold (the 70/80% advisories already fired earlier;
  # reaching the budget itself is the observed 40-52 tool_use truncation band's lower edge).
  ((10#${count} >= 10#${budget}))
}

# completion-synthesized path: [COMPLETION] absent + tool_use≥1 (passed the conversation-only
# skip) = a deliverable-producing turn. Synthesize the record from the transcript instead of
# keyword inference. Four distinguishable attribution values can hold on entry here:
#   truncated_completion     — a tier-2 open-no-close block ALREADY relabelled above (:1121)
#   structuredoutput-derived — terminal successfully-consumed StructuredOutput (schema-mode emit)
#   budget-truncation        — the tool_use count detect_budget_truncation judges reached the budget: a
#                              HARD-KILL (the turn's own count once an older turn made calls)
#   completion-synthesized   — the default: work delivered, [COMPLETION] simply absent (daemon signal)
if [[ "${HAS_STRUCTURED}" != "true" ]]; then
  # MONOTONIC single precedence ladder — no synthesis label ever clobbers an EXISTING one.
  # truncated_completion (set at the :1121 tier-2 relabel) is ALREADY-claimed: it takes top precedence
  # so a later arm cannot flip it. The pre-fix bug was exactly this clobber — a tier-2 open block
  # (HAS_STRUCTURED=false) fell through to completion-synthesized (or budget-truncation), erasing the
  # truncation signal. Below the guard the order holds: structuredoutput-derived > budget-truncation >
  # completion-synthesized. ORDER rationale (structuredoutput-derived FIRST): the budget arm is a >=40
  # HEURISTIC on a call count — the spawn's counter, or the turn's own count once an older turn made
  # calls — while a terminal consumed StructuredOutput is DIRECT non-truncation evidence: a hard-kill
  # cannot leave a paired non-error tool_result in terminal position, and successful schema runs sit
  # in the 40-52 band, so budget-first would mislabel exactly those rows + pollute daemon_cycle's
  # clusterable negatives. structuredoutput-derived needs parse_tier=3 and truncated_completion
  # parse_tier=2 → structurally exclusive; the guard's live interaction is with
  # budget-truncation (both co-occur on a tier-2 block at/over budget). if/elif keeps the four mutually exclusive.
  if [[ "${ATTRIBUTION_SOURCE}" = "truncated_completion" ]]; then
    : # keep the existing tier-2 truncation label — never downgraded to a synthesis label
  elif [[ "${TERMINAL_SO}" = "1" ]]; then
    ATTRIBUTION_SOURCE="structuredoutput-derived"
  elif detect_budget_truncation; then
    ATTRIBUTION_SOURCE="budget-truncation"
  else
    ATTRIBUTION_SOURCE="completion-synthesized"
  fi
  printf '[outcome-record] synthesize: parse_tier=%s, tool_use_count=%s, has_writes=%s, attribution=%s, agent=%s\n' \
    "${PARSE_TIER}" "${TOOL_USE_COUNT}" "${SYNTH_HAS_WRITES}" "${ATTRIBUTION_SOURCE}" "${AGENT_TYPE}" >&2
fi

if [ "$HAS_STRUCTURED" = "true" ]; then
  case "${S_METRIC:-}" in
    true | false) ;;
    *) S_METRIC="" ;;
  esac
  case "${S_CONFIDENCE:-}" in
    high | medium | low) ;;
    *) S_CONFIDENCE="" ;;
  esac
fi

# Placeholders; grader runs once RESULT/CONFIDENCE/METRIC_PASS finalize (before REVIEW_FLAG).
# Default 'unverified' (the 3-state neutral) so a non-structured row that never reaches the
# grader still carries a valid verdict token. DOWNGRADE_ORIGIN defaults empty (→ NULL).
GRADER_VERDICT="unverified"
GRADER_FILES_FIELD=""
DOWNGRADE_ORIGIN=""
# Four-value transcript cross-check state. Empty (→ NULL) on every row the cross-check never
# reached, so NULL reads as "not attempted" and stays distinct from the 'na' inapplicable token.
GRADER_CROSSCHECK=""

# task_type / result keyword inference fallback.
# The Korean glob patterns in guess_task_type are language tokenizers over the transcript text.
JUDGE_TEXT=$(printf '%s %s' "$MSG_HEAD" "$MSG_TAIL" | tr '[:upper:]' '[:lower:]')

# role_default_task_type — non-code agent's role-appropriate fallback task_type. SINGLE SoT: must
# match _pg_outcome_dualwrite.py::_role_default_task_type and the core-outcome-record.md Role → Allowed
# table. Prefix-match so a versioned/suffixed agent id resolves; code agents (dev-*) + any unmatched →
# empty (caller falls back to keyword inference / 'feature'). The grader unknown-case branch is the third consumer that MUST agree.
role_default_task_type() {
  case "${AGENT_TYPE:-}" in
    glass-atrium-qa-code-reviewer*) echo "review" ;;
    glass-atrium-qa-debugger*) echo "diagnosis" ;;
    glass-atrium-sec-guard*) echo "review" ;;
    glass-atrium-intel-reporter*) echo "doc" ;;
    glass-atrium-intel-planner*) echo "doc" ;;
    glass-atrium-wiki-curator*) echo "doc" ;;
    glass-atrium-design-designer*) echo "doc" ;;
    glass-atrium-meta-prompt-engineer*) echo "doc" ;;
    *) echo "" ;;
  esac
}

# role_task_type_allowed — is task_type $1 within ${AGENT_TYPE}'s Role → Allowed allowlist? SINGLE
# SoT with the core-outcome-record.md Role → Allowed table and the _outcome_signal.py mirror.
# Echoes "1" (allowed) / "0" (off-role). A role NOT enumerated (dev-* / unknown) has no constraining
# allowlist → always "1" (DEV allowlist is broad: bug-fix/feature/refactor/cleanup/research/plan).
# Prefix-match so a versioned/suffixed id resolves. LAYER-3 mis-classification guard: an off-role
# writer task_type is reclassified to its role default BEFORE grading, so the grader never runs a code regex on a non-code deliverable.
role_task_type_allowed() {
  local _tt="${1:-}"
  case "${AGENT_TYPE:-}" in
    glass-atrium-qa-code-reviewer*) [[ "${_tt}" == "review" ]] && echo "1" || echo "0" ;;
    glass-atrium-qa-debugger*) [[ "${_tt}" == "diagnosis" ]] && echo "1" || echo "0" ;;
    glass-atrium-sec-guard*)
      case "${_tt}" in review | diagnosis) echo "1" ;; *) echo "0" ;; esac
      ;;
    glass-atrium-intel-reporter*) [[ "${_tt}" == "doc" ]] && echo "1" || echo "0" ;;
    glass-atrium-intel-planner*)
      case "${_tt}" in plan | doc) echo "1" ;; *) echo "0" ;; esac
      ;;
    glass-atrium-wiki-curator*) [[ "${_tt}" == "doc" ]] && echo "1" || echo "0" ;;
    glass-atrium-design-designer*)
      case "${_tt}" in doc | review) echo "1" ;; *) echo "0" ;; esac
      ;;
    glass-atrium-meta-prompt-engineer*)
      case "${_tt}" in doc | cleanup | refactor) echo "1" ;; *) echo "0" ;; esac
      ;;
    *) echo "1" ;;
  esac
}

# task_type_has_hard_test_bar — echoes "1" when $1 carries a block-resident hard test bar, "0"
# otherwise. The hard-bar set is EXACTLY {bug-fix, feature} — SAME conceptual SoT as
# lib/code-based-grader.sh (which promotes ONLY bug-fix via test+pass phrasing and feature via a
# test/spec file path to verified_pass; every other type defaults unverified). Expressed as the
# 2-element complement (NOT a re-listed 7-element no-test-bar set) so no divergent list drifts — membership is "not bug-fix and not feature", mirroring the grader's check structure.
task_type_has_hard_test_bar() {
  case "${1:-}" in
    bug-fix | feature) echo "1" ;;
    *) echo "0" ;;
  esac
}

# guess_task_type — keyword inference over the transcript, emitting ONLY canonical 9-set
# members: report→doc, review→review, diagnosis surfaced for debug-style text.
# A non-code agent with no keyword hit defaults to its role type (NOT 'feature'), so a
# verdict/document deliverable is never mislabeled as a code change. Code/unmatched agent → 'feature'.
guess_task_type() {
  case "$JUDGE_TEXT" in
    *fix* | *bug* | *수정* | *버그* | *오류*) echo "bug-fix" ;;
    *refactor* | *리팩* | *정리* | *개선*) echo "refactor" ;;
    *research* | *리서치* | *조사* | *검색*) echo "research" ;;
    *plan* | *계획* | *설계* | *아키텍처*) echo "plan" ;;
    *diagnos* | *root[[:space:]]cause* | *진단* | *원인*) echo "diagnosis" ;;
    *report* | *보고* | *문서* | *작성*) echo "doc" ;;
    *review* | *리뷰* | *검토*) echo "review" ;;
    *)
      # No keyword hit: prefer the agent's role default so a non-code agent's
      # deliverable is not mislabeled 'feature'. Code/unmatched agent → 'feature'.
      _role_default="$(role_default_task_type)"
      if [[ -n "${_role_default}" ]]; then
        echo "${_role_default}"
      else
        echo "feature"
      fi
      ;;
  esac
}
# Explicit writer-emitted task_type (validated to the 9-set above) WINS; otherwise fall back to
# keyword inference. The writer self-selects within its role allowlist per core-outcome-record.md —
# honoring it avoids re-deriving (and possibly mislabeling) a deliverable the writer already typed.
if [[ -n "${S_TASK_TYPE}" ]]; then
  TASK_TYPE="${S_TASK_TYPE}"
else
  TASK_TYPE=$(guess_task_type)
fi

# LAYER-3 Role → Allowed allowlist enforcement (BEFORE grading). A 9-set-valid writer task_type is
# still off-role when outside the agent's allowlist (e.g. intel-planner emitting bug-fix). Honoring it
# unconditionally would let the grader run a code regex against a non-code deliverable → a structurally
# guaranteed false fail/pass, so an off-role type is reclassified to the agent's role default; if the
# role has no default (dev-* / unknown — broad allowlist, never off-role) TASK_TYPE is left unchanged.
# WAS_OFF_ROLE preserves the off-role determination for the downstream review_flag gate (the polar-
# mismatch trigger must not fire on a structurally-expected metric_pass=false), captured from
# role_task_type_allowed (the SoT) BEFORE reclassification — same single allowlist authority, no divergent list.
WAS_OFF_ROLE="false"
if [[ "$(role_task_type_allowed "${TASK_TYPE}")" == "0" ]]; then
  WAS_OFF_ROLE="true"
  _ROLE_DEFAULT="$(role_default_task_type)"
  if [[ -n "${_ROLE_DEFAULT}" ]]; then
    emit_error "DATA-101" "info" \
      "Outcome record: off-role task_type reclassified to role default before grading (Role → Allowed allowlist)" \
      "Outcome record: off-role task_type reclassified to role default before grading (Role → Allowed allowlist)" \
      "N/A (automatic reclassification)" \
      "N/A (automatic reclassification)" \
      "{\"agent\":\"${AGENT_TYPE}\",\"emitted\":\"${TASK_TYPE}\",\"reclassified\":\"${_ROLE_DEFAULT}\"}"
    TASK_TYPE="${_ROLE_DEFAULT}"
  fi
fi

# Transcript correction detector. The SCAN is gated on the feature flag alone, so it runs as an
# always-on cross-check; the agent-emitted-nothing condition gates only the fallback CAPTURE further
# down. That split keeps T9_STAGE1 / T9_NEW_COUNT meaning strictly "the fallback capture applied" for
# their three consumers (the capture branch, the SIG_EMIT gate, the SIG_DELTA numeric delta) — reusing
# them for the always-run scan would let the detector's prior+1 count override the agent-emitted
# revision_count in the correction-signal sink, the one overwrite this cross-check must never do.
# The agent's emitted fields stay authoritative; the always-run verdict feeds only the disagreement
# review-flag reason, its own user_correction_detected column and the correction-signal row's
# stage1_matched flag. T9_CORRECTION_DETECTION=false disables the whole pipeline.
#
# Cost: the newest-first transcript scan, bounded by T9_TAIL_WINDOW_BYTES (default: CAP_BYTES in
# lib/transcript_tail.py), runs on every recorded stop. This hook writes no block decision and has no
# deliberate `exit 2` (a non-zero exit comes only from an unhandled failure under set -Eeuo pipefail),
# so the added cost is latency, not a new block path.
T9_CORRECTION_DETECTION="${T9_CORRECTION_DETECTION:-true}"
# Always-run verdict: 1 = matched, 0 = evaluated with no match, EMPTY = no verdict (flag off,
# transcript absent/unreadable, the read cap reached before a user message, or the scan skipped
# before the regex ran). Empty is NOT a negative verdict — only a real 0 enters the disagreement
# comparison, so a skipped scan cannot manufacture a flag on an agent whose transcript was simply
# unavailable.
T9_DETECTOR_VERDICT=""

if [ "${T9_CORRECTION_DETECTION}" = "true" ]; then
  T9_TRANSCRIPT_PATH=$(printf '%s' "$INPUT" | python3 -I -S -c "import sys,json; d=json.load(sys.stdin); print(d.get('transcript_path',''))" 2>/dev/null || true)

  if [ -n "${T9_TRANSCRIPT_PATH}" ] && [ -r "${T9_TRANSCRIPT_PATH}" ]; then
    # Run transcript parse + regex + prior-outcome lookup in one python3 call; results via @@key@@value
    T9_PY_FILE=$(mktemp -t outcome-t9-XXXXXX.py)
    cat >"$T9_PY_FILE" <<'PYEOF'
import sys, json, re, os, glob, time, tempfile
from datetime import datetime, timezone, timedelta

TRANSCRIPT = os.environ.get('T9_TRANSCRIPT', '')
TASK_TYPE_ENV = os.environ.get('T9_TASK_TYPE', '')
SESSION_ID_ENV = os.environ.get('T9_SESSION_ID', '')


# Stage 1 regex — 80-char leading window over Korean/English correction-intent phrases.
# Precision contract: the token `다시` ("again") alone is NOT a correction — it counts
# only when bound to a redo verb; continuation verbs (`진행`/`이어서`/`계속`) never trigger.
# Rejection/negation tokens fire independently of `다시`.
KOR_RE = re.compile(
    r'^[\s\S]{0,80}(?:'
    # redo-verb binding (continuation verbs deliberately excluded)
    r'다시\s?(?:해|다오|줘|작성|만들|짜|구현|시도|검토|수정|고쳐|바꿔|작업\s?(?:해|하|할))|'
    r'재\s?(?:작업|실행|시도|검토)\s?(?:해|하|할|함)|'
    # rejection / negation — independent of the redo binding
    r'잘못\s?(?:했|됐|되|돼|함)|틀렸|아니야|아니지|아닌데|취소|되돌|'
    r'(?:이거|이건|이게|그거|그건|그게)\s?아니|'
    r'처음부터\s?다시|다른\s?방법(?:으로|을)'
    r')'
)
ENG_RE = re.compile(r'^[\s\S]{0,80}\b(redo|do it again|try again|not what|wrong approach|incorrect|revert this|cancel that|different approach|undo)\b', re.IGNORECASE)

def out(k, v):
    """Emit @@k@@v for bash-side sed extraction; strip newlines/control chars."""
    s = str(v) if v is not None else ''
    s = s.replace('\n', ' ').replace('\r', ' ').replace('\t', ' ')
    sys.stdout.write(f"@@{k}@@{s}\n")

def _load_transcript_tail():
    # By file path (TRANSCRIPT_TAIL_LIB) → an empty or missing path never resolves against
    # sys.path or the cwd
    import importlib.util
    tail_lib_path = os.environ.get('TRANSCRIPT_TAIL_LIB', '')
    if not os.path.isfile(tail_lib_path):
        raise ImportError(f'no file at {tail_lib_path!r}')
    spec = importlib.util.spec_from_file_location('transcript_tail', tail_lib_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

try:
    transcript_tail = _load_transcript_tail()
except Exception as exc:  # any load fault → no verdict and a named skip, never a negative
    out('stage1_matched', '0')
    out('skip_reason', 'reader_unavailable')
    out('reader_error', f'{type(exc).__name__}: {exc}')
    sys.exit(0)

# Read cap (bytes) for the newest-first scan; env-overridable so the suite can force the cap.
_READ_CAP_BYTES = transcript_tail.get_env_bytes('T9_TAIL_WINDOW_BYTES')

def _scan_lines_for_last_user(lines):
    """Scan newest-first JSONL lines; return (text, ts_iso) of the first non-isMeta,
    non-command user message, or (None, None)."""
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            entry = json.loads(line)
        except (ValueError, json.JSONDecodeError):
            continue
        if entry.get('type') != 'user':
            continue
        if entry.get('isMeta'):
            continue
        msg = entry.get('message', {})
        content = msg.get('content', '')
        if isinstance(content, list):
            text_parts = []
            for c in content:
                if isinstance(c, dict):
                    text_parts.append(str(c.get('text', '')))
                else:
                    text_parts.append(str(c))
            content = ' '.join(text_parts)
        content = str(content).strip()
        # Exclude tool-result / system-message patterns
        if not content or content.startswith('<local-command-') or content.startswith('<command-'):
            continue
        return (content, entry.get('timestamp', ''))
    return (None, None)


def find_last_user_message(transcript_path):
    """Return (text, ts_iso, capped) for the last non-isMeta user message within the
    read cap. capped=True → the cap ended the scan first (no verdict possible);
    (None, None, False) → the file holds no such message or cannot be read."""
    if not transcript_path or not os.path.isfile(transcript_path):
        return (None, None, False)
    reader = transcript_tail.ReversedLines(transcript_path, _READ_CAP_BYTES)
    try:
        text, ts = _scan_lines_for_last_user(reader)
    except (OSError, IOError):
        return (None, None, False)
    return (text, ts, reader.capped)


def _cache_path(session_id):
    """Per-session cache file for the resolved last-user-message, or None when there is
    no session_id (→ caching disabled, live resolve every fire)."""
    if not session_id:
        return None
    safe = re.sub(r'[^A-Za-z0-9_.-]', '_', session_id)[:80]
    return os.path.join(tempfile.gettempdir(), 'outcome-t9-lastuser-' + safe + '.json')


def resolve_last_user_message(transcript_path, session_id):
    """find_last_user_message with a per-session filesystem cache keyed on the
    transcript's (path, size, mtime) fingerprint. A cache hit (same fingerprint) reuses
    the prior resolve so repeated hook fires in one session skip the tail read. Fail-open:
    a missing session_id, any cache read/write error, or a fingerprint mismatch → live
    resolve — the cache only ever stores a value the live path already produced, so the
    correction verdict is identical whether served from cache or resolved fresh."""
    if not transcript_path or not os.path.isfile(transcript_path):
        return (None, None, False)
    try:
        st = os.stat(transcript_path)
        fp_size, fp_mtime = st.st_size, st.st_mtime
    except OSError:
        return find_last_user_message(transcript_path)
    cpath = _cache_path(session_id)
    if cpath and os.path.isfile(cpath):
        try:
            with open(cpath, 'r', encoding='utf-8') as cf:
                c = json.load(cf)
            if (c.get('path') == transcript_path
                    and c.get('size') == fp_size
                    and c.get('mtime') == fp_mtime):
                return (c.get('text'), c.get('ts') or '', bool(c.get('capped')))
        except (OSError, IOError, ValueError):
            pass  # stale/corrupt cache → fail-open to live resolve
    text, ts, capped = find_last_user_message(transcript_path)
    if cpath:
        try:
            tmp = cpath + '.' + str(os.getpid()) + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as cf:
                json.dump({'path': transcript_path, 'size': fp_size, 'mtime': fp_mtime,
                           'text': text, 'ts': ts, 'capped': capped}, cf)
            os.replace(tmp, cpath)  # atomic same-dir swap
        except (OSError, IOError):
            pass  # cache write is best-effort
    return (text, ts, capped)

def is_message_too_old(ts_iso, hours=2):
    """True if ts_iso is older than `hours`. On parse failure → False
    (conservative: proceed with detection)."""
    if not ts_iso:
        return False
    try:
        # ISO 8601 'Z' terminator → +00:00 (python<3.11 compat)
        ts_norm = ts_iso.replace('Z', '+00:00')
        dt = datetime.fromisoformat(ts_norm)
        now = datetime.now(timezone.utc)
        return (now - dt) > timedelta(hours=hours)
    except (ValueError, TypeError):
        return False

def find_prior_revision_count(task_type, max_age_secs=3600):
    """Return 0 — the hook-side prior+1 cross-outcome accumulation is stubbed.

    Per-outcome .md records are retired and PG core.outcomes carries NO cwd/
    project key, so a same-task_type + time-window lookup would count a correction
    from a DIFFERENT project (the shared core.outcomes serves multiple projects at
    once) as the prior — cross-project contamination of the revision/correction
    signal. With no project-safe key available here, the cross-outcome revision
    delta now relies on the agent-emitted `revision_count` field instead; a
    project-keyed PG restoration (needs a cwd/project column) is a separate future
    improvement. Returning 0 also keeps this pure-stdlib subprocess psycopg-free.

    Signature is retained (task_type, max_age_secs) so a future project-keyed
    lookup can drop back in without touching the caller."""
    return 0

# --- main pipeline ---
last_user_text, last_user_ts, read_capped = resolve_last_user_message(TRANSCRIPT, SESSION_ID_ENV)

if read_capped:
    out('stage1_matched', '0')
    out('skip_reason', 'read_cap_reached')
    sys.exit(0)

if not last_user_text:
    out('stage1_matched', '0')
    out('skip_reason', 'no_user_message')
    sys.exit(0)

if is_message_too_old(last_user_ts, hours=2):
    out('stage1_matched', '0')
    out('skip_reason', 'message_too_old')
    out('last_user_ts', last_user_ts)
    sys.exit(0)

# Stage 1: regex matching
matched_kor = bool(KOR_RE.search(last_user_text))
matched_eng = bool(ENG_RE.search(last_user_text))

if not (matched_kor or matched_eng):
    out('stage1_matched', '0')
    # detector_verdict is emitted ONLY where the regex actually ran, so the two early skips above
    # (no user message / message too old) leave it absent = "no verdict" rather than a negative.
    out('detector_verdict', '0')
    out('skip_reason', 'no_keyword_match')
    sys.exit(0)

# Stage 1 match — bash decides on the Stage 2 LLM call.
# Truncate the message to 1KB and derive revision_count from the prior-outcome lookup.
truncated_msg = last_user_text[:1024]
prior_count = find_prior_revision_count(TASK_TYPE_ENV)
new_count = prior_count + 1

out('stage1_matched', '1')
out('detector_verdict', '1')
out('matched_kor', '1' if matched_kor else '0')
out('matched_eng', '1' if matched_eng else '0')
out('last_user_text', truncated_msg)
out('last_user_ts', last_user_ts or '')
out('prior_revision_count', str(prior_count))
out('new_revision_count', str(new_count))
PYEOF

    T9_RESULT=$(T9_TRANSCRIPT="${T9_TRANSCRIPT_PATH}" T9_TASK_TYPE="${TASK_TYPE}" T9_SESSION_ID="${SESSION_ID}" TRANSCRIPT_TAIL_LIB="${TRANSCRIPT_TAIL_LIB}" python3 -I -S "$T9_PY_FILE" 2>/dev/null || true)

    t9_extract() {
      printf '%s\n' "$T9_RESULT" | sed -n "s/^@@${1}@@//p" | drain_after head -1
    }

    T9_SKIP_REASON=$(t9_extract skip_reason)
    if [[ "${T9_SKIP_REASON}" == "reader_unavailable" ]]; then
      T9_READER_ERROR=$(t9_extract reader_error)
      (printf '[outcome-record] DIAG: transcript reader unavailable (%s), correction scan skipped, agent=%s\n' \
        "${T9_READER_ERROR}" "${AGENT_TYPE}") >&2 || true
    fi
    T9_DETECTOR_VERDICT=$(t9_extract detector_verdict)
    case "${T9_DETECTOR_VERDICT}" in
      0 | 1) ;;
      *) T9_DETECTOR_VERDICT="" ;;
    esac

    # Fallback CAPTURE arm — the agent's own correction fields always win, so the capture runs only
    # when the agent emitted none. T9_STAGE1 / T9_NEW_COUNT stay UNSET off this arm (their consumers
    # read `${T9_STAGE1:-0}` / `${T9_NEW_COUNT:-…}`), which is what keeps the always-run scan out of
    # the correction-signal gate and its numeric delta.
    if [ "${AGENT_PROVIDED_CORRECTION}" -eq 0 ]; then
      T9_STAGE1=$(t9_extract stage1_matched)

      if [ "${T9_STAGE1}" = "1" ]; then
        # NOTE: last_user_text is intentionally NOT consumed — directive_hint stays empty on this
        # fallback (see the capture block below). Raw user text must never reach directive_hint.
        T9_NEW_COUNT=$(t9_extract new_revision_count)
        # Integer check
        case "${T9_NEW_COUNT}" in
          '' | *[!0-9]*) T9_NEW_COUNT=1 ;;
        esac

        # Stage 1 match = CANDIDATE captured → record revision_count + evaluative_signal=-1 (records
        # THAT a correction occurred). directive_hint stays EMPTY on this regex fallback: the only value
        # here is the raw user message, and writing it would violate the English-only directive_hint
        # invariant (core-outcome-record.md) + leak Korean transcript/PII. A distilled hint can only come from the agent's own [COMPLETION] emit.
        T9_FINAL_DETECTED="1"
        REVISION_COUNT="${T9_NEW_COUNT}"
        EVALUATIVE_SIGNAL="-1"
        DIRECTIVE_HINT=""

        # PG core.correction_signals is the sole sink — populated via the
        # PHASE3-OUTCOME-DUALWRITE block below (signals[] in the jq envelope).
      fi
    fi
  fi
fi

if [ "$HAS_STRUCTURED" = "true" ]; then
  RESULT="$S_RESULT"
  METRIC_PASS="${S_METRIC:-}"
  CONFIDENCE="${S_CONFIDENCE:-}"
  # On a missing explicit field: infer + warn (stderr; hook stays exit 0)
  if [ -z "$CONFIDENCE" ]; then
    emit_error "DATA-090" "internal" \
      "Outcome record: confidence field missing" \
      "Outcome record: confidence field missing" \
      "Ensure [COMPLETION] block has confidence: high|medium|low" \
      "Ensure the [COMPLETION] block includes confidence: high|medium|low"
    case "$RESULT" in
      done) CONFIDENCE="high" ;;
      done_with_concerns) CONFIDENCE="medium" ;;
      *) CONFIDENCE="low" ;;
    esac
  fi
  if [ -z "$METRIC_PASS" ]; then
    emit_error "DATA-091" "internal" \
      "Outcome record: metric_pass field missing" \
      "Outcome record: metric_pass field missing" \
      "Ensure [COMPLETION] block has metric_pass: true|false" \
      "Ensure the [COMPLETION] block includes metric_pass: true|false"
  fi
else
  # completion-synthesized path — [COMPLETION] absent + tool_use ≥1. Reachability: the conversation-only
  # skip already exited above → here is always deliverable-producing; use transcript-accurate synthesis,
  # not crude keyword inference. Rate-limit / timeout / quota / context-window termination is a legitimate
  # blocked signal → takes priority over synthesized done_with_concerns (a rate-limit-cut turn is not a
  # successful deliverable). All other deliverable-producing turns → done_with_concerns (delivered but
  # unverified — work done, no [COMPLETION] block); needs_context is reserved for a genuine "agent asked
  # the user a question" — an analysis-only synthesized turn IS a delivered result, not a question.
  # NOT A QUALITY SIGNAL: every RESULT below is recorder-chosen, with no writer claim behind it — a
  # consumer reading it as quality is reading a constant. downgrade_origin='synthesized' is the
  # discriminator; monitor aggregates key on it (attribution_source alone splits one channel off).
  # WHY done_with_concerns not needs_review: OutcomeResult enum = {done, done_with_concerns, blocked,
  # needs_context, fail}; needs_review is absent → _pg_outcome_dualwrite._norm_result silent-maps it to
  # done (re-introducing the overconfident done synthesis blocks), whereas done_with_concerns is enum-valid + means "delivered but unverified" → passes the PG INSERT.
  if [ "${ATTRIBUTION_SOURCE}" = "structuredoutput-derived" ]; then
    # A terminal successfully-consumed StructuredOutput IS the delivered result (engine consumes only
    # that call — schema-mode contract). RESULT=done SUPERSEDES the JUDGE_TEXT rate-limit keyword
    # heuristic: a consumed emit refutes the rate-limit-cut hypothesis, and qa reviewers write "rate limit" in prose.
    RESULT="done"
  else
    case "$JUDGE_TEXT" in
      *"hit your limit"* | *"rate limit"* | *"timed out"* | *"quota exceeded"* | *"레이트 리밋"* | *"할당량 초과"* | *"context window"*)
        RESULT="blocked"
        ;;
      *)
        RESULT="done_with_concerns"
        ;;
    esac
  fi
  # Synthesized record's confidence — always low since there is no self-assertion (prevent overconfidence).
  CONFIDENCE="low"
  # Block absent = no agent metric_pass claim → explicit false (distinct from EMPTY).
  METRIC_PASS="false"
  # concerns synthesis — synthesized rows otherwise carry an empty concerns column (the Python
  # extractor fills concerns only from a real [COMPLETION] "## Concerns" block); make the monitor's
  # column honest. The R2 done row needs its OWN arm — the done_with_concerns gate never fires for RESULT=done.
  if [ "${ATTRIBUTION_SOURCE}" = "structuredoutput-derived" ] && [ -z "${CONCERNS}" ]; then
    CONCERNS="[synthesized] deliverable was a StructuredOutput tool call — schema-validated, writer-unverified"
  elif [ "${RESULT}" = "done_with_concerns" ] && [ -z "${CONCERNS}" ]; then
    CONCERNS="[synthesized] completed without a [COMPLETION] block — unverified"
  fi
  # files synthesis — pass the Write/Edit target paths through to frontmatter/PG along with the CID.
  if [ -n "${SYNTH_FILES}" ]; then
    FILES="${SYNTH_FILES}"
  fi
  # summary synthesis — final assistant message ending content (S_SUMMARY = msg head first).
  # A prefix marking it as synthesized ensures daemon visibility.
  if [ -n "${S_SUMMARY}" ]; then
    S_SUMMARY="[synthesized] ${S_SUMMARY}"
  else
    S_SUMMARY="[synthesized] (no final assistant text)"
  fi
fi

# review_flag auto-computation — tag true when confidence and metric_pass disagree; exposed in
# frontmatter so learning-aggregator collects the evaluation-vs-measurement gap as a learning signal.
# - high + false → self-overconfidence candidate (judgment says success, mechanical check fails)
# - low + true → underestimation candidate (check passes but confidence reported low)
# - metric_pass EMPTY → writer-side reporting deficit; flagging it surfaces instruction ambiguity.
# - Instrumentation row (subagent-stop-missing / agent-id-missing / completion-missing) is NOT a
#   writer-side ambiguity signal even on EMPTY metric_pass (no writer present) → do NOT flag;
#   hook-input / cron-derived are legitimate writer/cron signals → keep review_flag=true on EMPTY.
# - otherwise (high/true, medium/true, low/false) → false.
# Code-Based grader cross-verify runs here (after RESULT/CONFIDENCE/METRIC_PASS finalize, before
# REVIEW_FLAG): a deterministic check on the metric_pass=true claim; a mismatch (writer-true + check-
# false) sets review_flag=true. An infra row (orchestrator/subagent_stop_missing/unknown) is a pass-
# through; the function always exits 0, returning the verdict on stdout (pass|fail|skip). files: is extracted directly from the [COMPLETION] body (sed — macOS BSD awk consistent).
if [[ "${HAS_STRUCTURED}" = "true" ]]; then
  # CODE_BASED_GATE=off env branch — bypasses the grader on a rollback trigger (false-negative rate
  # ≥ 15% over 1 week). Case-insensitive; empty/unset = active default (fail-closed: only an intentional
  # disable is considered). Single SoT with rollback-3tier.sh.
  _CBG_FLAG="${CODE_BASED_GATE:-}"
  _CBG_FLAG_LC="$(printf '%s' "${_CBG_FLAG}" | tr '[:upper:]' '[:lower:]')"
  # The env-only disable is not sufficient: disabling the grader-PRIMARY safety control ALSO requires a
  # one-time authorization marker (~/.glass-atrium/data/safety-overrides/code-based-gate.authorized).
  # require_safety_marker is fail-safe-to-ON: any read ambiguity resolves to ABSENT, so an
  # unreadable/missing marker keeps the grader ACTIVE (the safe direction). Two off-paths:
  #   off + marker present → grader SKIPPED (authorized disable; consequence WARN).
  #   off + marker absent  → off IGNORED, grader stays ACTIVE + loud WARN naming how to authorize (blocks an accidental/unauthorized env-disable).
  # SECURITY: the marker bounds the control to "not silently/accidentally off" — an operator with
  # filesystem access can still create the marker (not a tamper-proof gate).
  _CBG_SKIP="false"
  if [[ "${_CBG_FLAG_LC}" = "off" ]]; then
    if require_safety_marker "code-based-gate"; then
      _CBG_SKIP="true"
      # WARN (not info): CODE_BASED_GATE=off disables the grader-PRIMARY safety control →
      # writer self-reported metric_pass is recorded UNVERIFIED (blind-trust restored). The
      # bypass must be operator-visible — info severity blends into normal state-change logs.
      emit_error "DATA-101" "warn" \
        "SAFETY: Code-Based grader DISABLED via CODE_BASED_GATE=off (authorization marker present) → writer self-reported metric_pass trusted UNVERIFIED (grader-primary bypass active)" \
        "SAFETY: Code-Based grader DISABLED via CODE_BASED_GATE=off (authorization marker present) → writer self-reported metric_pass trusted UNVERIFIED (grader-primary bypass active)" \
        "Remove CODE_BASED_GATE env var or set to empty/'on' to re-enable deterministic verification" \
        "Remove the CODE_BASED_GATE env var or set it to empty/'on' to re-enable deterministic verification" \
        "{\"flag\":\"CODE_BASED_GATE=off\",\"marker\":\"present\",\"agent\":\"${AGENT_TYPE}\",\"task_type\":\"${TASK_TYPE}\"}"
    else
      # off requested but UNAUTHORIZED (marker absent/unreadable) → the disable is IGNORED.
      # Grader stays ACTIVE. Loud WARN names the situation + the exact authorization step, so
      # an accidental/unauthorized env-disable is surfaced rather than silently honored.
      emit_error "DATA-102" "warn" \
        "SAFETY: CODE_BASED_GATE=off IGNORED — authorization marker absent → Code-Based grader stays ACTIVE (unauthorized disable not honored)" \
        "SAFETY: CODE_BASED_GATE=off IGNORED — authorization marker absent → Code-Based grader stays ACTIVE (unauthorized disable not honored)" \
        "create ~/.glass-atrium/data/safety-overrides/code-based-gate.authorized to authorize disabling the grader" \
        "create ~/.glass-atrium/data/safety-overrides/code-based-gate.authorized to authorize disabling the grader" \
        "{\"flag\":\"CODE_BASED_GATE=off\",\"marker\":\"absent\",\"agent\":\"${AGENT_TYPE}\",\"task_type\":\"${TASK_TYPE}\"}"
    fi
  fi
  if [[ "${_CBG_SKIP}" = "true" ]]; then
    GRADER_VERDICT="unverified"
  else
    # Prefer the bounded, block-scoped wide capture (full [COMPLETION] block, multi-line
    # files:). Fall back to the head/tail window when the wide capture is empty
    # (synthesized / Tier-3 rows that have no parsed block).
    if [[ -n "${GRADER_FILES_WIDE}" ]]; then
      GRADER_FILES_FIELD="${GRADER_FILES_WIDE}"
    else
      _COMPLETION_RAW="$(printf '%s %s' "${MSG_HEAD}" "${MSG_TAIL}")"
      GRADER_FILES_FIELD="$(printf '%s\n' "${_COMPLETION_RAW}" \
        | sed -nE 's/.*[Ff]iles:[[:space:]]*([^[:cntrl:]]*)/\1/p' \
        | head -1 || true)"
    fi
    if [[ -n "${GRADER_BODY_WIDE}" ]]; then
      GRADER_BODY_TEXT="${GRADER_BODY_WIDE}"
    else
      GRADER_BODY_TEXT="${MSG_HEAD} ${MSG_TAIL}"
    fi
    # Spool for the cross-check state: the grader runs two command substitutions deep, so the
    # token it already computed can only come back through a file. mktemp failure → unwired
    # grader, NULL column, verdict unaffected.
    GRADER_CROSSCHECK_STATE_FILE="$(mktemp -t grader-crosscheck.XXXXXX 2>/dev/null || true)"
    export GRADER_BODY_TEXT GRADER_FILES_FIELD GRADER_WRITE_SCAN GRADER_WRITE_PATHS \
      GRADER_CROSSCHECK_STATE_FILE
    # shellcheck source=lib/code-based-grader.sh
    source "${BASH_SOURCE%/*}/lib/code-based-grader.sh"
    GRADER_VERDICT="$(code_based_grader_check)"
    if [[ -n "${GRADER_CROSSCHECK_STATE_FILE}" ]]; then
      # GA-ABSORB[benign]: an absent spool means the cross-check arm never ran → NULL column.
      GRADER_CROSSCHECK="$(cat "${GRADER_CROSSCHECK_STATE_FILE}" 2>/dev/null || true)"
      # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
      if ga_guard_path "${GRADER_CROSSCHECK_STATE_FILE}"; then rm -f -- "${GRADER_CROSSCHECK_STATE_FILE:?}"; fi
    fi
    # Closed-set guard, same shape as the GRADER_WRITE_SCAN whitelist: the column is a PG enum,
    # so an off-vocabulary token would fail the whole outcome write rather than one field.
    case "${GRADER_CROSSCHECK}" in
      na | verified | contradicted | withhold) ;;
      *) GRADER_CROSSCHECK="" ;;
    esac
    unset GRADER_BODY_TEXT GRADER_FILES_FIELD GRADER_WRITE_SCAN GRADER_WRITE_PATHS \
      GRADER_CROSSCHECK_STATE_FILE
  fi
fi

# D1 — task_type-aware polar-mismatch gate. The high+false overconfidence trigger compares two
# NON-COMPARABLE fields: confidence = writer self-report on WORK quality vs metric_pass = a per-task-
# type completion BAR. For a no-test-bar task_type OR an off-role row, metric_pass=false is STRUCTURALLY
# EXPECTED even on perfect work → high+false there is a definitional non-signal, not overconfidence.
# Gate it off for those structural rows; keep it for a GENUINE code row (dev-* on-role bug-fix/feature).
# Predicate (SAME SoT the python D2 mirrors): STRUCTURAL == (task_type_has_hard_test_bar == 0) OR
# (WAS_OFF_ROLE == true). The underconfidence (low+true) and EMPTY-metric_pass branches are UNCHANGED —
# they still flag structural rows, so the consumer-side carve-out mirrors this BRANCH (structural AND
# high AND metric_pass=false), never the structural predicate alone: _outcome_signal
# ._is_structural_polar_mismatch. Keyed on the structural predicate alone it would drop those two
# live signals from the negative predicate.
# Each setter below stamps a concrete reason token into REVIEW_FLAG_REASONS, so a flagged row names
# its own trigger instead of being re-derived against a stale taxonomy at read time. The vocabulary
# is declared once in lib/review-flag-reasons.sh; the carrier is cleared by the final guard.
# shellcheck source=lib/review-flag-reasons.sh
source "${BASH_SOURCE%/*}/lib/review-flag-reasons.sh"
REVIEW_FLAG_REASONS=""
REVIEW_FLAG="false"
if [[ "${CONFIDENCE}" = "high" ]] && [[ "${METRIC_PASS}" = "false" ]]; then
  if [[ "$(task_type_has_hard_test_bar "${TASK_TYPE}")" == "0" ]] || [[ "${WAS_OFF_ROLE:-false}" == "true" ]]; then
    # Structural row (no-test-bar task_type OR off-role): high+false is definitionally expected,
    # not overconfidence → do NOT set the polar-mismatch review_flag (other triggers still apply).
    REVIEW_FLAG="false"
  else
    # Genuine code row (dev-* on-role bug-fix/feature): high+false is a real overconfidence signal.
    REVIEW_FLAG="true"
    review_flag_add_reason "overconfidence"
  fi
elif [[ "${CONFIDENCE}" = "low" ]] && [[ "${METRIC_PASS}" = "true" ]]; then
  REVIEW_FLAG="true"
  review_flag_add_reason "underconfidence"
elif [[ -z "${METRIC_PASS}" ]]; then
  case "${ATTRIBUTION_SOURCE}" in
    subagent-stop-missing | agent-id-missing | completion-missing)
      # Instrumentation row — no writer present, so EMPTY metric_pass is not an ambiguity signal.
      REVIEW_FLAG="false"
      ;;
    *)
      # writer-side / cron-side legitimate signal: EMPTY metric_pass = ambiguity signal → flag.
      REVIEW_FLAG="true"
      review_flag_add_reason "empty-metric"
      ;;
  esac
fi

# Degraded-row visibility: a writer-absent row carries confidence=low + metric_pass=false, so no
# branch above trips and it reads as healthy. Set-only — the branches above keep their semantics.
# EXPLICIT two-literal allowlist, never a negation over the synthesized family: budget-truncation and
# truncated_completion are real negatives already, and sweeping them in amplifies the very truncation
# family under remediation. Negative-signal neutrality is carried by the paired exclusions in
# _outcome_signal.negative_signal_hits, the ONE predicate every learning consumer reads.
# One assignment site, TWO tokens: the operator clustering the carrier exists for is defeated when
# two distinct provenances collapse into one label.
if attribution_in_set "${ATTRIBUTION_SOURCE}" "${DEGRADED_ATTRIBUTION_SOURCES}"; then
  REVIEW_FLAG="true"
  case "${ATTRIBUTION_SOURCE}" in
    structuredoutput-derived) review_flag_add_reason "degraded-attribution-derived" ;;
    *) review_flag_add_reason "degraded-attribution-synthesized" ;;
  esac
fi

# Code-Based grader verdict is ADVISORY only. metric_pass is the WRITER self-report and is NEVER
# force-overwritten — a grader/writer disagreement is surfaced via review_flag + the separate
# grader_verdict / downgrade_origin columns, never by rewriting the writer value (core-outcome-record.md:
# grader is a separate column). verified_fail → review_flag=true (writer metric_pass left intact);
# verified_pass / unverified → no review_flag effect (preserve the polar-mismatch / EMPTY branches).
if [[ "${GRADER_VERDICT}" = "verified_fail" ]]; then
  REVIEW_FLAG="true"
  review_flag_add_reason "grader-contradiction"
  emit_error "DATA-100" "info" \
    "Code-Based grader: writer claim metric_pass=true contradicted by deterministic check — review_flag set (metric_pass NOT overwritten; grader is advisory)" \
    "Code-Based grader: writer claim metric_pass=true contradicted by deterministic check — review_flag set (metric_pass NOT overwritten; grader is advisory)" \
    "Review the outcome body — verify the deliverable matches the writer's metric_pass=true claim" \
    "Review the outcome body — verify the deliverable matches the writer's metric_pass=true claim" \
    "{\"agent\":\"${AGENT_TYPE}\",\"task_type\":\"${TASK_TYPE}\",\"verdict\":\"verified_fail\"}"
fi

# Correction-gap loud flag (applied here, in/after the REVIEW_FLAG block, per the early-clobber note
# where CORRECTION_HINT_GAP is computed): a -1 correction with an empty directive_hint only partially
# met the 3-element co-emission → raise review_flag + a loud 1-line stderr note so the learning
# aggregation registers the correction gap. READ-ONLY vs the correction WRITE path — the
# SIG_EMIT / core.correction_signals dualwrite, EVALUATIVE_SIGNAL and DIRECTIVE_HINT are untouched.
if [[ "${CORRECTION_HINT_GAP}" -eq 1 ]]; then
  REVIEW_FLAG="true"
  review_flag_add_reason "correction-gap"
  printf '[outcome-record] correction-gap: evaluative_signal=-1 with empty directive_hint, agent=%s\n' \
    "${AGENT_TYPE}" >&2
fi

# Correction-disagreement flag — sibling of the gap flag above, same READ-ONLY posture. The
# always-run transcript detector reached a verdict that contradicts the agent's own emitted
# correction claim. Two guards keep this narrow: it fires only when the agent ACTUALLY emitted a
# correction field (on the no-emit path there is no claim to disagree with, and the fallback capture
# already covers that case), and only on a real detector verdict (empty = the scan never evaluated).
# ADVISORY — it raises review_flag and touches no writer field, the same posture as grader_verdict.
# Precision limit: the detector reads the LAST human utterance only, so an agent honestly reporting a
# correction from an earlier turn reads as a disagreement here. Treat the reason as review volume to
# be measured, not as a measurement of agent honesty.
if [[ "${AGENT_PROVIDED_CORRECTION}" -eq 1 ]] && [[ "${T9_DETECTOR_VERDICT:-}" = "0" ]]; then
  REVIEW_FLAG="true"
  review_flag_add_reason "correction-disagreement"
  printf '[outcome-record] correction-disagreement: agent-emitted correction not corroborated by the transcript detector, agent=%s\n' \
    "${AGENT_TYPE}" >&2
fi

# Status 0 when a path of list $2 lies outside SCOPE_ALLOWED and no exemption covers it. $1 = own (the
# agent's Write/Edit history) or claimed (its files: field): a tool's output can only be claimed, so the
# artifact shapes exempt nothing the agent wrote itself.
scope_list_has_excess() {
  local origin="${1}" path
  while IFS= read -r path; do
    path="$(printf '%s' "${path}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    [[ -n "${path}" ]] || continue
    # shellcheck disable=SC2310
    #   Exemption predicates, each called for its exit status.
    match_file_against_allowed "${path}" "${SCOPE_ALLOWED}" && continue
    [[ "${origin}" == claimed ]] && _cbg_path_is_tool_artifact "${path}" && continue
    scope_path_is_test_sibling "${path}" "${SCOPE_ALLOWED}" && continue
    scope_concerns_exempts_path "${path}" "${CONCERNS}" && continue
    scope_path_is_handoff_file "${path}" && continue
    return 0
  done <<<"${2}"
  return 1
}

# scope-excess — authored paths outside the delegation's record-0 `[SCOPE] files=` declaration.
# MECHANICAL computation, ADVISORY result: it raises review_flag and touches no writer field.
# Detects Write/Edit-AUTHORED excess only — a Bash-authored write (sed -i, redirection, git mv, a
# generator script) and the sanctioned updater seam are invisible to the collector, so this
# under-detects by construction. Never describe it as detecting scope excess in general.
# Second blind spot, same direction: the write history is only collected for a row with a non-empty
# files: field, metric_pass=true and result done|done_with_concerns — an excess row outside that
# shape is compared on files: alone.
# A delegation with no declaration skips the comparison entirely (fail-open, older delegations).
# So does a declaration whose files= value holds no path list (prose, shorthand): its words are not
# paths. That skip leaves a scope-decl-unusable line on stderr and no flag — the wording is the parent's.
# The emit row carries record 0's `[SCOPE]`-bearing lines `\x1f`-joined; the declaration among them
# is chosen by the same shared selector the drift advisory and the verification gate use.
# A selector status 2 (lines present, declaration unread) flags the row as scope-decl-unread and skips
# the comparison; the status is captured because an uncaught one would abort before the PG write.
SCOPE_DECL_LINES=$(extract_field scope_decl)
SCOPE_EXCESS_FOUND=0
SCOPE_DECL_STATUS=0
if [[ -n "${SCOPE_DECL_LINES}" ]]; then
  # shellcheck source=lib/scope-match.sh
  source "${BASH_SOURCE%/*}/lib/scope-match.sh"
  # shellcheck source=lib/code-based-grader.sh
  #   Sourced for _cbg_path_is_tool_artifact — the single artifact-shape SoT, never a second copy.
  source "${BASH_SOURCE%/*}/lib/code-based-grader.sh"
  # shellcheck disable=SC2310
  #   The selector's status IS the answer: 2 = declaration unread, captured instead of aborting.
  SCOPE_DECL="$(printf '%s\n' "${SCOPE_DECL_LINES}" | tr '\037' '\n' | drain_after scope_decl_select)" \
    || SCOPE_DECL_STATUS=$?
  SCOPE_ALLOWED=""
  [[ "${SCOPE_DECL_STATUS}" -eq 0 ]] && SCOPE_ALLOWED="$(scope_decl_files "${SCOPE_DECL}")"
  if [[ -n "${SCOPE_DECL}" && -z "${SCOPE_ALLOWED}" ]]; then
    (printf '[outcome-record] scope-decl-unusable: [SCOPE] files= holds no path list, scope-excess comparison skipped, agent=%s\n' \
      "${AGENT_TYPE}") >&2 || true
  fi

  # The files: leg runs on code task_types only: a review/plan/doc row routinely lists the paths it
  # READ, which are not authored excess. Non-code rows are compared on the write history alone.
  # shellcheck disable=SC2310,SC2312
  #   Predicate calls in an if-condition — the exit status IS the answer. tr over a held string cannot fail.
  if [[ -n "${SCOPE_ALLOWED}" ]] \
    && { scope_list_has_excess own "${SCOPE_WRITE_PATHS}" \
      || { scope_task_type_is_code "${TASK_TYPE}" \
        && scope_list_has_excess claimed "$(printf '%s' "${FILES}" | tr ',' '\n')"; }; }; then
    SCOPE_EXCESS_FOUND=1
  fi
fi
if [[ "${SCOPE_EXCESS_FOUND}" -eq 1 ]]; then
  REVIEW_FLAG="true"
  review_flag_add_reason "scope-excess"
fi
if [[ "${SCOPE_DECL_STATUS}" -ne 0 ]]; then
  REVIEW_FLAG="true"
  review_flag_add_reason "scope-decl-unread"
  (printf '[outcome-record] scope-decl-unread: selector status %s, scope-excess comparison skipped, agent=%s\n' \
    "${SCOPE_DECL_STATUS}" "${AGENT_TYPE}") >&2 || true
fi

# qa-score-malformed — a present qa_score off the cov=N,ins=N,instr=N,clar=N shape, each N 1-5.
# The ,d8=N tail is the HTML-primary review extension (scoped/scope-qa.md → D8 Visual Decision Sub-Pass).
# ADVISORY: the value is stored unchanged. Checked as stored — the parser trims only the ends, so
# inner whitespace, a wrapped value or a folded non-template line is a malformed stored value.
if [[ -n "${QA_SCORE:-}" ]]; then
  case "${QA_SCORE}" in
    cov=[1-5],ins=[1-5],instr=[1-5],clar=[1-5]) ;;
    cov=[1-5],ins=[1-5],instr=[1-5],clar=[1-5],d8=[1-5]) ;;
    *)
      REVIEW_FLAG="true"
      review_flag_add_reason "qa-score-malformed"
      ;;
  esac
fi

# DOWNGRADE_ORIGIN provenance — recorded alongside grader_verdict (NOT a metric_pass mutation).
# Decision order: synthesized record (no [COMPLETION]) → 'synthesized'; writer metric_pass=false
# (honest negative) → 'writer_false'; writer metric_pass=true AND grader verified_fail →
# 'writer_true_downgraded' (the mis-measurement case — logged, not silently force-flipped);
# otherwise (verified_pass / unverified, or no positive claim) → empty → NULL (no downgrade).
if [[ "${HAS_STRUCTURED}" != "true" ]]; then
  DOWNGRADE_ORIGIN="synthesized"
elif [[ "${METRIC_PASS}" = "false" ]]; then
  DOWNGRADE_ORIGIN="writer_false"
elif [[ "${METRIC_PASS}" = "true" ]] && [[ "${GRADER_VERDICT}" = "verified_fail" ]]; then
  DOWNGRADE_ORIGIN="writer_true_downgraded"
else
  DOWNGRADE_ORIGIN=""
fi

# style_ref absent + task_type ∈ {feature,bug-fix,refactor} → review_flag=true.
# The greenfield literal is exempt. task_type allowlist single SoT — call the function after
# sourcing lib/style-ref-consts.sh.
source "${BASH_SOURCE%/*}/lib/style-ref-consts.sh"
style_ref_compute_review_flag

# Carrier-emptiness invariant — a FINAL guard after every setter (the style-ref predicate is the
# last one), never setter ordering: the polar-mismatch block re-initialises the flag mid-sequence.
review_flag_finalize_reasons

# Final summary
SUMMARY="${S_SUMMARY:-$MSG_HEAD}"
SUMMARY=$(printf '%s' "$SUMMARY" | cut -c1-${BODY_SUMMARY_MAX})

# Timestamp — TIMESTAMP feeds the PG envelope (record_ts column). PG core.outcomes
# is the single sink, with the body_md column carrying the markdown body.
# MILLISECOND precision (not second): core.outcomes has UNIQUE(record_ts, agent, task_type)
# with ON CONFLICT DO UPDATE. At the old second precision (.000Z) two DISTINCT subagents of
# the same agent+task_type finishing in the same wall-clock second aliased to one dedup key,
# so the later write silently overwrote the earlier row (last-writer-wins data loss). macOS
# BSD date has no sub-second %N, so stamp via python3 (already a hook dependency); the guarded
# fall back to the second-precision form only fires if python3 is unavailable (a NOT NULL
# record_ts is never emitted empty).
TIMESTAMP=$(python3 -I -S -c 'from datetime import datetime, timezone; print(datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z")' 2>/dev/null || true)
if [[ -z "${TIMESTAMP}" ]]; then
  TIMESTAMP=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
fi

# Build the markdown body passed to PG as the body_md column. Frontmatter is omitted — its fields are
# stored as first-class columns in core.outcomes (record_ts, agent, task_type, ...), so embedding them
# in body_md would be redundant; the renderer CLI re-synthesizes frontmatter from columns for output.
# NOTE: the body labels below (Agent/Task type/Result/Summary) are an intentional output contract —
# `core-outcome-record.md` requires the `## Summary` section and the renderer/daemon consume these labels (record content, not dev comments).
# Estimate-vs-actual pairing. The actual comes from the per-agent_id counter advisory-subagent-budget.sh
# already writes per tool call; the declared side comes from the parent's prompt. Both are recorded on
# ONE body line whose grammar the learning-aggregator parses back out (TOOL_USE_BODY_PREFIX there — the
# hooks/test/test_size_est_underestimate.py drift check pins the two literals against each other).
# The line is OMITTED whenever no actual exists (main-session turn, counter absent, advisory disabled):
# a row with no measurement must not look like a row measured at zero.
TOOL_USE_ACTUAL="$(get_tool_use_actual)"
TOOL_USE_LINE=""
if [ -n "${TOOL_USE_ACTUAL}" ]; then
  if [ -n "${SIZE_EST_DECLARED:-}" ]; then
    TOOL_USE_LINE="- **Tool use**: actual=${TOOL_USE_ACTUAL} declared=${SIZE_EST_DECLARED}"
  else
    TOOL_USE_LINE="- **Tool use**: actual=${TOOL_USE_ACTUAL}"
  fi
  printf '[outcome-record] tool_use actual=%s declared=%s agent=%s\n' \
    "${TOOL_USE_ACTUAL}" "${SIZE_EST_DECLARED:-none}" "${AGENT_TYPE}" >&2
fi

BODY_MD=$(
  printf '# Outcome Record\n\n'
  printf '%s\n' "- **Agent**: ${AGENT_TYPE}"
  printf '%s\n' "- **Task type**: ${TASK_TYPE}"
  printf '%s\n' "- **Result**: ${RESULT}"
  if [ -n "${CID}" ]; then
    printf '%s\n' "- **Correlation ID**: ${CID}"
  fi
  if [ -n "${STYLE_REF}" ]; then
    printf '%s\n' "- **Style Ref**: ${STYLE_REF}"
  fi
  if [[ -n "${EFFORT}" ]]; then
    if [[ "${HAS_MIXED_EFFORT}" == "true" ]]; then
      printf '%s\n' "- **Effort**: ${EFFORT} (mixed tiers)"
    else
      printf '%s\n' "- **Effort**: ${EFFORT}"
    fi
  fi
  if [ -n "${FILES}" ]; then
    printf '%s\n' "- **Files**: ${FILES}"
  fi
  if [ -n "${TOOL_USE_LINE}" ]; then
    printf '%s\n' "${TOOL_USE_LINE}"
  fi
  printf '\n## Summary\n\n%s\n' "${SUMMARY}"
  printf '\n## Lesson\n\n%s\n' "${LESSON:-(not recorded)}"
  printf '\n## Concerns\n\n%s\n' "${CONCERNS:-(none)}"
  printf '\n## Directive Hint\n\n%s\n' "${DIRECTIVE_HINT:-(none)}"
)

emit_error "DATA-070" "info" \
  "Outcome record auto-generated (PG-only sink)" \
  "Outcome record auto-generated (PG-only sink)" \
  "N/A (automatic)" \
  "N/A (automatic)" \
  "{\"agent\":\"${AGENT_TYPE}\",\"task_type\":\"${TASK_TYPE}\",\"result\":\"${RESULT}\"}"

# --- T9 circuit-breaker + T10 dead-letter spool (both keyed off this recorded outcome) ---
# T9 backs the Failure Recovery Loop's "3+ consecutive fails → suspend agent" clause, which had
# no backing code. T10 keeps a bounded on-disk spool so a DB outage does not silently lose the
# outcome. Separate state dirs — the two mechanisms never share files (non-conflicting).
# DATA-tier via the resolved HOOK_DATA_DIR seam (hook-utils.sh) — mirrors the L1581 agent-tool-budget
# precedent (GA_DATA_ROOT-anchored), decoupled from the legacy ~/.claude location.
CIRCUIT_BREAKER_DIR="${CIRCUIT_BREAKER_DIR:-${HOOK_DATA_DIR}/agent-circuit-breaker}"
CIRCUIT_BREAKER_THRESHOLD="${CIRCUIT_BREAKER_THRESHOLD:-3}"
NEEDS_CONTEXT_STREAK_THRESHOLD="${NEEDS_CONTEXT_STREAK_THRESHOLD:-2}"
OUTCOME_SPOOL_DIR="${OUTCOME_SPOOL_DIR:-${HOOK_DATA_DIR}/outcome-spool}"
OUTCOME_SPOOL_MAX_ENTRIES="${OUTCOME_SPOOL_MAX_ENTRIES:-100}"
OUTCOME_SPOOL_MAX_AGE_DAYS="${OUTCOME_SPOOL_MAX_AGE_DAYS:-7}"
OUTCOME_SPOOL_DRAIN_BATCH="${OUTCOME_SPOOL_DRAIN_BATCH:-25}"
# Far under the drain batch: the writer retries a refused row after a backoff, so one costs many good writes.
OUTCOME_SPOOL_REFUSED_BATCH="${OUTCOME_SPOOL_REFUSED_BATCH:-5}"
OUTCOME_SPOOL_REFUSED_DIR="${OUTCOME_SPOOL_DIR}/refused"

# Update the per-agent consecutive-fail counter for a recorded outcome. At the threshold, write a
# suspension signal at a stable path a SubagentStart reader can consult (T9 AC1); any non-fail
# resets the counter to zero and clears the suspension (T9 AC2). Fail-open — never crashes the hook.
circuit_breaker_record() {
  # Path-safe agent key via the shared hook_path_safe_key (sourced from hook-utils.sh) — the SAME
  # transform detect_budget_truncation reuses, so no private twin can drift. An unsourced helper
  # fails open here (mirrors line ~1541), never errors.
  command -v hook_path_safe_key >/dev/null 2>&1 || return 0
  local agent="${1}" result="${2}"
  [[ -z "${agent}" ]] && return 0
  local key counter_file susp_file
  key="$(hook_path_safe_key "${agent}")"
  counter_file="${CIRCUIT_BREAKER_DIR}/${key}.fails"
  susp_file="${CIRCUIT_BREAKER_DIR}/${key}.suspended"
  if [[ "${result}" != "fail" ]]; then
    streak_clear "${counter_file}" "${susp_file}"
    return 0
  fi
  # shellcheck disable=SC2310  # fail-open by design — the helper already warned
  circuit_breaker_dir_ensure "fail counter" || return 0
  local count
  count="$(streak_increment "${counter_file}")"
  [[ "${count}" -ge "${CIRCUIT_BREAKER_THRESHOLD}" ]] || return 0
  if command -v jq >/dev/null 2>&1; then
    jq -nc --arg agent "${agent}" --argjson fails "${count}" --arg ts "${TIMESTAMP}" \
      '{agent: $agent, consecutive_fails: $fails, suspended_ts: $ts}' \
      >"${susp_file}" 2>/dev/null || true
  else
    printf '{"agent":"%s","consecutive_fails":%s,"suspended_ts":"%s"}\n' \
      "${agent}" "${count}" "${TIMESTAMP}" >"${susp_file}" 2>/dev/null || true
  fi
  emit_error "DATA-079" "warn" \
    "Agent circuit-breaker tripped: ${agent} at ${count} consecutive fails" \
    "Agent circuit-breaker tripped: ${agent} at ${count} consecutive fails" \
    "Review the agent before re-delegating; a non-fail outcome clears the suspension" \
    "Review the agent before re-delegating; a non-fail outcome clears the suspension" \
    "{\"agent\":\"${key}\",\"consecutive_fails\":${count}}"
  return 0
}

# Per-agent-ID needs_context streak: a teammate resumed by message stops under the same agent id
# each time, while parallel teammates of one type carry their own ids — so the key is the id, never
# the type. The fire reaching the threshold advises once; any other result clears the streak.
# ponytail: a streak file outlives an agent replaced while on needs_context (a few bytes each);
# add an age prune here if the dir ever grows past a few hundred entries.
needs_context_streak_record() {
  command -v hook_path_safe_key >/dev/null 2>&1 || return 0
  local agent_id="${1}" result="${2}"
  [[ -z "${agent_id}" ]] && return 0
  local key streak_file count
  key="$(hook_path_safe_key "${agent_id}")"
  streak_file="${CIRCUIT_BREAKER_DIR}/${key}.needs-context"
  if [[ "${result}" != "needs_context" ]]; then
    streak_clear "${streak_file}"
    return 0
  fi
  # shellcheck disable=SC2310  # fail-open by design — the helper already warned
  circuit_breaker_dir_ensure "needs_context streak" || return 0
  count="$(streak_increment "${streak_file}")"
  [[ "${count}" -eq "${NEEDS_CONTEXT_STREAK_THRESHOLD}" ]] || return 0
  emit_error "DATA-081" "warn" \
    "Agent ${agent_id} returned needs_context ${count} times in a row" \
    "Agent ${agent_id} returned needs_context ${count} times in a row" \
    "Replace the agent with a fresh spawn from its progress file; do not continue it" \
    "Replace the agent with a fresh spawn from its progress file; do not continue it" \
    "{\"agent_id\":\"${key}\",\"consecutive_needs_context\":${count}}"
  return 0
}

# Create the breaker state dir on first use → status 1 (warn naming counter $1) when it cannot be created.
circuit_breaker_dir_ensure() {
  [[ -d "${CIRCUIT_BREAKER_DIR}" ]] && return 0
  mkdir -p "${CIRCUIT_BREAKER_DIR}" 2>/dev/null && return 0
  emit_error "DATA-078" "warn" \
    "Circuit-breaker state dir uncreatable — ${1} skipped" \
    "Circuit-breaker state dir uncreatable — ${1} skipped" \
    "Check permissions on ${CIRCUIT_BREAKER_DIR}" \
    "Check permissions on ${CIRCUIT_BREAKER_DIR}"
  return 1
}

# Take the lock every streak change runs under: a flock on the state dir, which the caller holds open as
# fd 9. The lock belongs to that open file, so it outlives this python3 and the kernel frees it when fd 9
# closes, a killed hook's included. Not taken within the deadline → the change goes on without it.
streak_lock() {
  python3 -I -S -c '
import fcntl, sys, time

deadline = time.monotonic() + 5
while True:
    try:
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except BlockingIOError:
        if time.monotonic() >= deadline:
            sys.exit(1)
        time.sleep(0.02)
' 2>/dev/null \
    || (printf '[outcome-record] streak lock not taken, the streak changes without it: %s\n' "${CIRCUIT_BREAKER_DIR}") >&2 \
    || true
}

# Add one to a streak counter file (absent or non-numeric = 0) → the new count on stdout. Stops of two
# agents of one type run side by side: without the lock both read the same count and one is lost.
streak_increment() {
  local counter_file="${1}" count=0
  {
    # shellcheck disable=SC2310  # streak_lock reports its own failure and always returns 0
    streak_lock
    if [[ -r "${counter_file}" ]]; then
      count="$(cat "${counter_file}" 2>/dev/null)"
    fi
    case "${count}" in
      '' | *[!0-9]*) count=0 ;;
    esac
    count=$((count + 1))
    printf '%s\n' "${count}" >"${counter_file}" 2>/dev/null || true
  } 9<"${CIRCUIT_BREAKER_DIR}" || true
  printf '%s' "${count}"
}

# Remove streak state files. Nothing to remove (the common case) takes no lock; otherwise the lock keeps
# an increment that already read the old count from writing it back after the removal.
streak_clear() {
  local f has_state=0
  for f in "$@"; do
    [[ ! -e "${f}" ]] || has_state=1
  done
  ((has_state == 1)) || return 0
  {
    # shellcheck disable=SC2310  # streak_lock reports its own failure and always returns 0
    streak_lock
    for f in "$@"; do
      # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
      if ga_guard_path "${f}"; then
        rm -f -- "${f:?}"
      fi || true
    done
  } 9<"${CIRCUIT_BREAKER_DIR}" || true
  return 0
}

# Ensure the spool dir exists; return 1 (not fatal) when uncreatable so the caller drops the
# envelope and the hook still exits 0 (T10 AC4).
spool_dir_ensure() {
  [ -d "${OUTCOME_SPOOL_DIR}" ] && return 0
  mkdir -p "${OUTCOME_SPOOL_DIR}" 2>/dev/null
}

# Current epoch seconds as a sanitized integer — empty / non-numeric / a date failure all degrade
# to 0. Shared by the spool helpers so the epoch-guard idiom lives once.
_now_epoch() {
  local t
  t="$(date +%s 2>/dev/null)" || t=0
  case "${t}" in
    '' | *[!0-9]*) t=0 ;;
  esac
  printf '%s' "${t}"
}

# Delete one spool entry → status 0 only once it is gone; a refused target counts as kept.
spool_delete() {
  local entry="${1:-}"
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${entry}"; then
    rm -f -- "${entry:?}"
    return
  fi
  return 1
}

# Persist one failed envelope as a spool file. The epoch-second name prefix keeps entries
# lexically oldest-first for FIFO drain + eviction; mktemp adds the unique suffix. Written under a
# dot name, renamed when whole → a replay in another session never reads, and refuses, half an envelope.
# ponytail: a hook killed between the two leaves its dot file; prune those by age if they ever pile up.
spool_write() {
  local ts part
  ts="$(_now_epoch)"
  part="$(mktemp "${OUTCOME_SPOOL_DIR}/.${ts}-XXXXXX" 2>/dev/null)" || return 1
  if printf '%s' "${1}" >"${part}" 2>/dev/null \
    && mv -f -- "${part}" "${OUTCOME_SPOOL_DIR}/${part##*/.}" 2>/dev/null; then
    return 0
  fi
  # shellcheck disable=SC2310  # the status is the result — a failed rm returns it rather than aborting
  spool_delete "${part}" || true
  return 1
}

# Bound one folder of spooled envelopes ($1): prune entries older than the max age, then evict
# oldest-first when the count exceeds the max, recording how many were removed (T10 AC3).
spool_evict() {
  local dir="${1}"
  [ -d "${dir}" ] || return 0
  local now cutoff f prefix aged=0
  local entries=() evicted=0 over i=0
  now="$(_now_epoch)"
  cutoff=$((now - OUTCOME_SPOOL_MAX_AGE_DAYS * 86400))
  # Single directory scan: age-prune numeric-prefix entries past the cutoff AND collect every
  # survivor into entries for the count-bound eviction below (no second glob of the same dir).
  for f in "${dir}"/*; do
    [ -f "${f}" ] || continue
    prefix="${f##*/}"
    prefix="${prefix%%-*}"
    case "${prefix}" in
      '' | *[!0-9]*)
        # non-numeric prefix: not age-gradeable, but still a live entry for the count bound.
        entries+=("${f}")
        continue
        ;;
    esac
    # shellcheck disable=SC2310  # the status is the result — a failed rm returns it rather than aborting
    if [ "${now}" -gt 0 ] && [ "${prefix}" -lt "${cutoff}" ] && spool_delete "${f}"; then
      aged=$((aged + 1))
    else
      entries+=("${f}")
    fi
  done
  if [ "${#entries[@]}" -gt "${OUTCOME_SPOOL_MAX_ENTRIES}" ]; then
    over=$((${#entries[@]} - OUTCOME_SPOOL_MAX_ENTRIES))
    while [ "${i}" -lt "${over}" ]; do
      # shellcheck disable=SC2310  # the status is the result — a failed rm returns it rather than aborting
      spool_delete "${entries[${i}]}" && evicted=$((evicted + 1))
      i=$((i + 1))
    done
  fi
  if [ "${aged}" -gt 0 ] || [ "${evicted}" -gt 0 ]; then
    emit_error "DATA-072" "warn" \
      "Outcome spool bound exceeded — removed entries oldest-first" \
      "Outcome spool bound exceeded — removed entries oldest-first" \
      "Outcomes in ${dir} exceeded the age/count bound and were dropped oldest-first" \
      "Outcomes in ${dir} exceeded the age/count bound and were dropped oldest-first" \
      "{\"aged\":${aged},\"evicted\":${evicted}}"
  fi
  return 0
}

# Dead-letter a failed outcome write: persist to the spool (T10 AC1), then enforce the bound.
# Uncreatable spool dir → loud named code, drop the envelope, hook still exits 0 (T10 AC4).
spool_persist() {
  if ! spool_dir_ensure; then
    emit_error "DATA-071" "warn" \
      "Outcome spool dir uncreatable — failed write dropped" \
      "Outcome spool dir uncreatable — failed write dropped" \
      "Check permissions on ${OUTCOME_SPOOL_DIR}" \
      "Check permissions on ${OUTCOME_SPOOL_DIR}"
    return 0
  fi
  if spool_write "${1}"; then
    spool_evict "${OUTCOME_SPOOL_DIR}"
  else
    # T12 manifest site (verification-result / cross-session state persistence): the spool dir exists
    # (spool_dir_ensure passed) but the entry write itself failed (temp-create refusal / disk full /
    # unwritable dir), so the recorded outcome — the verification result a LATER session's spool_drain
    # replays — is dropped. spool_dir-uncreatable already loud-fails as DATA-071; this is the distinct
    # write-failure branch. Named code, envelope dropped, hook still exits 0 (advisory).
    emit_error "DATA-080" "warn" \
      "Outcome spool write failed — failed outcome dropped despite a present spool dir" \
      "Outcome spool write failed — failed outcome dropped despite a present spool dir" \
      "Check free space/permissions on ${OUTCOME_SPOOL_DIR}" \
      "Check free space/permissions on ${OUTCOME_SPOOL_DIR}"
  fi
  return 0
}

# Take one refused envelope out of the replay path. Named by the time of refusal → the age bound of
# the refused folder counts from here, not from the outage that spooled the envelope.
spool_set_aside() {
  local ts
  ts="$(_now_epoch)"
  mkdir -p "${OUTCOME_SPOOL_REFUSED_DIR}" 2>/dev/null \
    && mv -f -- "${1}" "${OUTCOME_SPOOL_REFUSED_DIR}/${ts}-${1##*/}" 2>/dev/null
}

# Report the envelopes one replay had refused ($1 = how many), then bound the folder they went to.
spool_report_refused() {
  emit_error "DATA-082" "warn" \
    "Outcome spool replay: ${1} entries refused for their content — the entries behind them went on" \
    "Outcome spool replay: ${1} entries refused for their content — the entries behind them went on" \
    "Read them in ${OUTCOME_SPOOL_REFUSED_DIR}; one that could not be moved there stays in the spool" \
    "Read them in ${OUTCOME_SPOOL_REFUSED_DIR}; one that could not be moved there stays in the spool" \
    "{\"refused\":${1}}"
  spool_evict "${OUTCOME_SPOOL_REFUSED_DIR}"
}

# Replay spooled envelopes after a confirmed live write, removing each ONLY on a confirmed
# re-write (T10 AC2). The live write proves the DB is up, so a verdict on the envelope itself (writer
# EXIT_BAD_ENVELOPE 4, EXIT_WRITE_FAILED 6) sets that one aside and the replay goes on; any other
# failure keeps the entry and ends the replay. Both batches cap the time a backlog costs the hook.
spool_drain() {
  [ -d "${OUTCOME_SPOOL_DIR}" ] || return 0
  local f rc drained=0 refused=0
  for f in "${OUTCOME_SPOOL_DIR}"/*; do
    [ -f "${f}" ] || continue
    [ "${drained}" -ge "${OUTCOME_SPOOL_DRAIN_BATCH}" ] && break
    [ "${refused}" -ge "${OUTCOME_SPOOL_REFUSED_BATCH}" ] && break
    rc=0
    "${PG_PYTHON}" "${PG_HELPER}" <"${f}" >/dev/null 2>&1 || rc=$?
    case "${rc}" in
      0)
        # shellcheck disable=SC2310  # the status is the result — a failed rm returns it rather than aborting
        spool_delete "${f}" && drained=$((drained + 1))
        ;;
      4 | 6)
        refused=$((refused + 1))
        # shellcheck disable=SC2310  # fail-open: an entry that cannot be moved stays in the spool
        spool_set_aside "${f}" || true
        ;;
      *) break ;;
    esac
  done
  if [ "${refused}" -gt 0 ]; then
    spool_report_refused "${refused}"
  fi
  if [ "${drained}" -gt 0 ]; then
    emit_error "DATA-073" "info" \
      "Outcome spool drained ${drained} entries after write recovery" \
      "Outcome spool drained ${drained} entries after write recovery" \
      "N/A (automatic)" \
      "N/A (automatic)" \
      "{\"drained\":${drained}}"
  fi
  return 0
}

# T9: fold this recorded outcome into the per-agent circuit-breaker before persistence — the
# fail/non-fail signal is independent of whether the DB write below succeeds.
circuit_breaker_record "${AGENT_TYPE}" "${RESULT}"
needs_context_streak_record "${ENVELOPE_AGENT_ID:-}" "${RESULT}"

# PHASE3-OUTCOME-DUALWRITE-BEGIN
# Write to PostgreSQL — PG is the single sink; the body_md column carries the full markdown body so
# the renderer CLI can reconstruct output, and the signals[] envelope below is the single sink for
# correction-detection events. DB contract: psycopg.connect("dbname=glass_atrium") only — no -h/host.
# Sibling-of-this-script resolution — hooks run in place from the store (not farmed), so a HOME-anchored path breaks fresh installs.
PG_HELPER="${BASH_SOURCE%/*}/_pg_outcome_dualwrite.py"
# The helper imports psycopg: it starts under the install's pinned environment when there is one
# (hook_python_bin, hook-utils.sh), else under python3 — also when hook-utils.sh was not readable.
declare -F hook_python_bin >/dev/null || hook_python_bin() { printf 'python3\n'; }
PG_PYTHON="$(hook_python_bin)"
if [ -x "${PG_HELPER}" ]; then
  # Build JSON envelope: outcome dict mirrors frontmatter (parameter-name 3-layer discipline) + the
  # correction signal (if detected) + an empty learning_hint (learning-aggregator backfill is a separate
  # sub-phase). jq -n with --arg/--argjson keeps all values quoted-safe — no shell injection.
  # attribution_source passes the branch result to the PG core.outcomes.attribution_source column;
  # empty-string → null via jq if-then-else (explicit NULL, not relying on the helper's text_or_null normalizer).
  #
  # SIG_EMIT — correction-signal gate: the signals[] envelope fires on ANY correction signal, not only
  # the regex, so an agent-emitted correction populates core.correction_signals too. T9_STAGE1 = the
  # fallback capture applied, not the row's stage1_matched below.
  # SIG_DELTA = the numeric delta: prior+1 from the hook on the regex path (authoritative cross-outcome
  # accumulation), else the agent-reported REVISION_COUNT.
  # The row's two stage flags hold one result per detector: stage1_matched = the transcript detector
  # matched on this stop (the always-run verdict; no verdict is stored as no match), stage2_matched =
  # the agent emitted a correction field (AGENT_PROVIDED_CORRECTION). Both false = the row came from
  # the payload directive scrape alone.
  SIG_EMIT=0
  if [ "${T9_STAGE1:-0}" = "1" ] \
    || { [ -n "${REVISION_COUNT}" ] && [ "${REVISION_COUNT}" -gt 0 ]; } \
    || [ "${EVALUATIVE_SIGNAL:-}" = "-1" ] \
    || [ -n "${DIRECTIVE_HINT:-}" ]; then
    SIG_EMIT=1
  fi
  # On the regex path T9_NEW_COUNT carries the hook's prior+1 delta; off that path
  # it is unset → fall back to the (agent-reported) REVISION_COUNT.
  SIG_DELTA="${T9_NEW_COUNT:-${REVISION_COUNT}}"
  case "${SIG_DELTA}" in
    '' | *[!0-9]*) SIG_DELTA=0 ;;
  esac
  PG_ENVELOPE=$(jq -nc \
    --arg ts "${TIMESTAMP}" \
    --arg agent "${AGENT_TYPE}" \
    --arg task_type "${TASK_TYPE}" \
    --arg result "${RESULT}" \
    --arg confidence "${CONFIDENCE}" \
    --arg metric_pass "${METRIC_PASS:-}" \
    --arg revision_count "${REVISION_COUNT}" \
    --arg evaluative_signal "${EVALUATIVE_SIGNAL:-}" \
    --arg directive_hint "${DIRECTIVE_HINT:-}" \
    --arg lesson "${LESSON:-}" \
    --arg concerns "${CONCERNS:-}" \
    --arg qa_score "${QA_SCORE:-}" \
    --arg correlation_id "${CID:-}" \
    --arg cid "${CID:-}" \
    --arg summary "${SUMMARY}" \
    --arg review_flag "${REVIEW_FLAG}" \
    --arg review_flag_reasons "${REVIEW_FLAG_REASONS:-}" \
    --arg body_md "${BODY_MD}" \
    --arg attribution_source "${ATTRIBUTION_SOURCE:-}" \
    --arg style_ref "${STYLE_REF:-}" \
    --arg style_ref_verified "${STYLE_REF_VERIFIED:-}" \
    --arg effort "${EFFORT:-}" \
    --arg has_mixed_effort "${HAS_MIXED_EFFORT:-}" \
    --arg grader_verdict "${GRADER_VERDICT:-}" \
    --arg downgrade_origin "${DOWNGRADE_ORIGIN:-}" \
    --arg grader_crosscheck "${GRADER_CROSSCHECK:-}" \
    --arg files_modified "${FILES:-}" \
    --arg agent_id "${ENVELOPE_AGENT_ID:-}" \
    --arg session_id "${ENVELOPE_SESSION_ID:-}" \
    --arg correction_verdict "${T9_DETECTOR_VERDICT:-}" \
    --arg sig_event_ts "${TIMESTAMP}" \
    --arg sig_task_type "${TASK_TYPE}" \
    --arg sig_emit "${SIG_EMIT}" \
    --arg sig_stage2 "${AGENT_PROVIDED_CORRECTION}" \
    --arg sig_final "${T9_FINAL_DETECTED:-0}" \
    --arg sig_delta "${SIG_DELTA}" \
    '{
      outcome: {
        timestamp: $ts, agent: $agent, task_type: $task_type, result: $result,
        confidence: $confidence, metric_pass: $metric_pass,
        revision_count: $revision_count, evaluative_signal: $evaluative_signal,
        directive_hint: $directive_hint, lesson: $lesson, concerns: $concerns,
        qa_score: (if $qa_score == "" then null else $qa_score end),
        correlation_id: $correlation_id, cid: $cid, summary: $summary,
        review_flag: $review_flag, review_flag_reasons: $review_flag_reasons,
        body_md: $body_md,
        files_modified: $files_modified,
        attribution_source: (if $attribution_source == "" then null else $attribution_source end),
        style_ref: (if $style_ref == "" then null else $style_ref end),
        style_ref_verified: (if $style_ref_verified == "" then null else ($style_ref_verified == "true") end),
        effort: (if $effort == "" then null else $effort end),
        has_mixed_effort: (if $effort == "" or $has_mixed_effort == "" then null else ($has_mixed_effort == "true") end),
        grader_verdict: (if $grader_verdict == "" then null else $grader_verdict end),
        downgrade_origin: (if $downgrade_origin == "" then null else $downgrade_origin end),
        grader_crosscheck: (if $grader_crosscheck == "" then null else $grader_crosscheck end),
        agent_id: (if $agent_id == "" then null else $agent_id end),
        session_id: (if $session_id == "" then null else $session_id end),
        user_correction_detected: (if $correction_verdict == "" then null else ($correction_verdict == "1") end)
      },
      signals: (
        if $sig_emit == "1" then [{
          event_ts: $sig_event_ts, task_type: $sig_task_type,
          stage1_matched: ($correction_verdict == "1"),
          stage2_matched: ($sig_stage2 == "1"),
          final_detected: ($sig_final == "1" or $sig_emit == "1"),
          revision_count_delta: ($sig_delta | tonumber? // 0)
        }] else [] end
      ),
      learning_hint: null
    }' 2>/dev/null || true)

  if [ -n "${PG_ENVELOPE}" ]; then
    # T10: capture the helper exit code instead of swallowing it — the helper emits a named
    # non-zero code on failure (DB unreachable / write-failed). Non-zero → dead-letter the
    # envelope so the outcome is not silently lost; zero → drain any previously-spooled entries.
    # Background would lose stderr ordering vs other emit_error lines, so run synchronously —
    # helper budget is <50ms typical.
    _pg_rc=0
    printf '%s' "${PG_ENVELOPE}" | "${PG_PYTHON}" "${PG_HELPER}" || _pg_rc=$?
    if [ "${_pg_rc}" -ne 0 ]; then
      spool_persist "${PG_ENVELOPE}"
    else
      spool_drain
    fi
  fi
fi
# PHASE3-OUTCOME-DUALWRITE-END

# Same-cid DWC auto-close consumer. A `done` row carrying the same non-null cid as an
# earlier OPEN done_with_concerns row means that concern was resolved by this run, so the
# DWC row is closed through the idempotent close ROUTE — the sole sanctioned closure
# mutation path (never a direct column write). Sits AFTER the dualwrite and BEFORE the
# unconditional zero exit: the record is already durable, and every step is rc-captured
# so a close failure can neither trip `set -Eeuo pipefail` nor move the hook exit code.
# Missed closes are recoverable: the route is idempotent and every miss prints the
# greppable `[outcome-close] miss` token naming the cid + stage.
_close_miss() {
  printf '[outcome-close] miss cid=%s id=- rc=%s stage=%s\n' "$1" "$2" "$3" >&2
}

close_same_cid_dwc() {
  local cid="$1" port base rc=0 body ids id
  if ! command -v curl >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
    _close_miss "${cid}" "-" "deps"
    return 0
  fi
  # The port resolver lives in lib/hook-utils.sh (the top-of-file source is the SIBLING
  # hooks/hook-utils.sh, a different file). Source it guarded — a missing lib must skip the
  # close, never crash a fail-open hook. Hardcoding 16145 is forbidden: the single literal
  # lives in scripts/lib/atrium-config.sh.
  if ! declare -F hook_monitor_port >/dev/null 2>&1 \
    && [ -r "${BASH_SOURCE%/*}/lib/hook-utils.sh" ]; then
    # shellcheck source=lib/hook-utils.sh
    . "${BASH_SOURCE%/*}/lib/hook-utils.sh"
  fi
  if ! declare -F hook_monitor_port >/dev/null 2>&1; then
    _close_miss "${cid}" "-" "resolver"
    return 0
  fi
  # GA-ABSORB[handled@stage=port]: the resolver's own stderr is redundant with the loud
  # miss line below; its rc IS captured and branched on.
  port="$(hook_monitor_port 2>/dev/null)" || rc=$?
  if [ "${rc}" -ne 0 ] || [ -z "${port}" ]; then
    _close_miss "${cid}" "${rc}" "port"
    return 0
  fi
  base="http://127.0.0.1:${port}"
  # One set-close call: the route matches the OPEN done_with_concerns rows on this cid
  # server-side and returns exactly the ids it stamped, so client-side re-filtering, a
  # per-id loop and a fan-out cap all become unreachable states. A repeat matches zero
  # rows (empty list), never a re-stamp.
  rc=0
  body="$(hook_monitor_curl -sS -f -X PATCH -G --connect-timeout 1 --max-time 3 \
    --data-urlencode "cid=${cid}" \
    -- "${base}/api/outcomes/close-by-cid" 2>/dev/null)" || rc=$? # GA-ABSORB[handled@stage=close]: curl's stderr is redundant with the loud miss line; rc is captured and branched on.
  if [ "${rc}" -ne 0 ]; then
    _close_miss "${cid}" "${rc}" "close"
    return 0
  fi
  rc=0
  ids="$(printf '%s' "${body}" | jq -r '.closed_ids[]?' 2>/dev/null)" || rc=$? # GA-ABSORB[handled@stage=parse]: jq's stderr is redundant with the loud miss line; rc is captured and branched on.
  if [ "${rc}" -ne 0 ]; then
    _close_miss "${cid}" "${rc}" "parse"
    return 0
  fi
  while IFS= read -r id; do
    [ -n "${id}" ] || continue
    printf '[outcome-close] closed cid=%s id=%s\n' "${cid}" "${id}" >&2
  done <<EOF
${ids}
EOF
  return 0
}

if [ "${RESULT:-}" = "done" ] && [ -n "${CID:-}" ]; then
  # `|| :` suspends errexit only — the consumer fail-opens on every stage internally, so
  # there is no non-zero rc left to branch on.
  close_same_cid_dwc "${CID}" || :
fi

exit 0
