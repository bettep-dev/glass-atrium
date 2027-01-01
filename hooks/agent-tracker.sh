#!/usr/bin/env bash
# SubagentStart/SubagentStop — per-agent tracking: agent ID, type, start/end time, duration.
set -Eeuo pipefail
IFS=$'\n\t'

# shellcheck source-path=SCRIPTDIR source=hook-utils.sh
source "${BASH_SOURCE%/*}/hook-utils.sh"
# shellcheck source-path=SCRIPTDIR source=lib/worktree-lock.sh
source "${BASH_SOURCE%/*}/lib/worktree-lock.sh"
# shellcheck source-path=SCRIPTDIR source=lib/open-stop.sh
source "${BASH_SOURCE%/*}/lib/open-stop.sh"

INPUT=$(hook_read_input)
[[ "${INPUT}" == "{}" ]] && exit 0

TIMESTAMP=$(date +%Y-%m-%dT%H:%M:%S%z)

# ONE interpreter pass parses the lifecycle fields, applies the agent_type
# disambiguation, and prints a TAB-joined
# "<event>\t<agent_type>\t<agent_id>\t<stop_hook_active>" log tuple (consumed by
# emit_error and the live-child marker below), then the marker's body, then, as the last line, the
# core.agent_events envelope handed straight to _pg_dual_write.py's single-row path: 2 python3 per fire,
# this pass and that writer. A parse failure loud-fails to stderr and exits nonzero; the `|| exit 0` keeps
# the hook non-blocking without swallowing the signal. Values cross via os.environ, never shell expansion
# (SC2016 pattern).
# shellcheck disable=SC2016
PARSED=$(TIMESTAMP="${TIMESTAMP}" SPAWN_TYPE_LIB="${BASH_SOURCE%/*}/lib/spawn_type.py" python3 -I -S -c '
import importlib.util, json, os, sys, time

owner_lib_path = os.environ.get("SPAWN_TYPE_LIB", "")

try:
    envelope_text = sys.stdin.read()
    d = json.loads(envelope_text)
    if not isinstance(d, dict):
        raise ValueError("hook input is not a JSON object")
except Exception as exc:
    sys.stderr.write(json.dumps({
        "hook": "agent-tracker",
        "error_kind": "parse_error",
        "message": str(exc),
    }) + "\n")
    sys.exit(1)

hook_event = d.get("hook_event_name") or d.get("hook_event") or "unknown"
agent_id = d.get("agent_id") or "unknown"


# The type this event is stored under: the registered one lib/spawn_type.py knows, a start sharing the decision
# of the start hooks beside it; else the stand-in the owner has for the name the event gives, else that name.
# A fault in the owner costs the type, never the event.
def get_agent_type(name):
    try:
        spec = importlib.util.spec_from_file_location("spawn_type", owner_lib_path)
        owner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(owner)
        ask = owner.bind_at_start if hook_event == "SubagentStart" else owner.resolve
        found = ask(*owner.get_envelope_values(envelope_text))
        return found.agent_type or owner.get_stand_in(name) or name
    except Exception as exc:
        sys.stderr.write(json.dumps({
            "hook": "agent-tracker",
            "error_kind": "spawn_type_error",
            "message": str(exc),
        }) + "\n")
        return name


agent_type = d.get("agent_type") or ""
if hook_event in ("SubagentStart", "SubagentStop"):
    agent_type = get_agent_type(agent_type)
marker_type = agent_type
# Disambiguate a missing agent_type by event: main-session events (Stop/PreCompact/
# SessionStart) legitimately lack it -> orchestrator; a SubagentStart/Stop gap ->
# unknown (a genuine subagent metadata gap, not the main session).
if not agent_type:
    agent_type = "unknown" if hook_event in ("SubagentStart", "SubagentStop") else "orchestrator"

envelope = {
    "hook_name": "agent-tracker",
    "target_table": "core.agent_events",
    "payload_ref": agent_id[:128],
    "row": {
        "event_ts": os.environ["TIMESTAMP"],
        "event_name": hook_event[:64],
        "agent_id": agent_id,
        "agent_type": agent_type[:64],
    },
}
# Line 1: TAB-joined log tuple for the bash emit_error (single-token controlled
# values; strip stray tab/newline so the parameter-expansion split stays aligned).
log_event = hook_event.replace("\t", " ").replace("\n", " ")
log_type = agent_type.replace("\t", " ").replace("\n", " ")
log_aid = agent_id.replace("\t", " ").replace("\n", " ")
log_active = "true" if d.get("stop_hook_active") is True else "false"
sys.stdout.write(log_event + "\t" + log_type + "\t" + log_aid + "\t" + log_active + "\n")
# The live-child marker, one key=value line each: values are cut and hold no control character, so none
# can add a line. The name is the agent type the event gives, a teammate its own name; the project is the start
# directory the event names.
def get_line(value):
    text = value if isinstance(value, str) else ""
    return "".join(ch if ch.isprintable() else " " for ch in text)[:1024]

for key, value in (("type", marker_type), ("name", d.get("agent_type")), ("session", d.get("session_id")),
                   ("project", d.get("cwd")), ("transcript", d.get("transcript_path")),
                   ("started", str(int(time.time())))):
    sys.stdout.write(key + "=" + get_line(value) + "\n")
# Last line: the single-row envelope handed straight to the writer below.
sys.stdout.write(json.dumps(envelope) + "\n")
' <<<"${INPUT}") || exit 0

# Split the parse-pass output with pure parameter expansion (set -e safe, no
# subprocess): first line = the log tuple, last line = the PG envelope, between them the marker's body.
LOG_TUPLE="${PARSED%%$'\n'*}"
ENVELOPE="${PARSED##*$'\n'}"
MARKER_BODY="${PARSED#*$'\n'}"
MARKER_BODY="${MARKER_BODY%$'\n'*}"
IFS=$'\t' read -r HOOK_EVENT AGENT_TYPE AGENT_ID STOP_ACTIVE <<<"${LOG_TUPLE}"

# --- C1-H/C2-H live-child marker (ADVISORY OBSERVABILITY ONLY) -----------------
# One file per live subagent: created on SubagentStart, removed on SubagentStop.
# enforce-commit-guard.sh reads the directory to note that a child MAY still be
# running when the orchestrator commits.
# HONEST BACKING: this marker does NOT enforce the worktree-isolation rule and must
# never be described as doing so. SubagentStart's payload carries a cwd
# (shared-hook-capability-contract.md), but whether it is the child's own worktree is
# unmeasured, so the marker's `project` is no proof of one — it answers "is a child live", never
# "is a child live in THIS worktree", and it therefore false-positives on exactly the
# correctly-isolated configuration the rule encourages. Pure bash by design: the
# hook's 2-python3-per-fire perf invariant is pinned by agent-tracker.bats.
marker_key="$(hook_path_safe_key "${AGENT_ID}")"

# Keeps what the marker says past its delete, for a send-back that comes after it (hook_set_live_child_marker).
# Best effort: without it the agent works on as an unknown one.
keep_live_child_body() {
  mkdir -p "${ENDED_CHILD_DIR}" 2>/dev/null || return 0
  cp -- "${1}" "${ENDED_CHILD_DIR}/" 2>/dev/null || true
}

# Drops what was kept of agents that ended more than ENDED_CHILD_KEEP_MIN ago. Best effort: the next stop tries again.
delete_old_child_bodies() {
  [[ -d "${ENDED_CHILD_DIR}" ]] || return 0
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${ENDED_CHILD_DIR}"; then
    find "${ENDED_CHILD_DIR:?}" -type f -mmin "+${ENDED_CHILD_KEEP_MIN}" -delete 2>/dev/null
  fi || true
}

# Status 0 once the marker is gone; a refused path or a failed delete counts as kept (DATA-075).
delete_live_child_marker() {
  local marker="${1:-}"
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${marker}"; then
    rm -f -- "${marker:?}"
    return
  fi
  return 1
}

readonly ORPHAN_LIST_MAX=10

# ORPHAN-ADV-001 — listing only: nothing is signalled or removed, and the close-out it points to stops no
# process either (scripts/prune-worktrees.sh). The stopped agent's worktrees are the writer locks it held;
# an agent that held none (Bash-only writes, read-only work, a lock past its TTL) gets no listing rather
# than a machine-wide scan.
# Args: $1=agent id, then the worktree roots its locks named · stderr only, exit status ignored by the caller.
list_orphan_processes() {
  local agent_id="${1}" script
  shift
  get_orphan_roots "$@"
  ((${#orphan_roots[@]} > 0)) || return 0
  # shellcheck disable=SC2310  # no cwd listing → no advisory
  worktree_get_processes "${orphan_roots[@]}" || return 0
  build_orphan_lines
  ((orphan_total > 0)) || return 0
  script="$(cd -P -- "${BASH_SOURCE%/*}/.." && pwd -P)/scripts/prune-worktrees.sh"
  (printf '%s\n' \
    "[agent-tracker] ORPHAN-ADV-001 ADVISORY ONLY — ${orphan_total} process(es) still run inside the worktree of stopped agent ${agent_id}; nothing was stopped; a listed process may belong to a live agent that holds no lock, and the close-out script stops none:${orphan_lines}" \
    "  close-out (dry run; --apply keeps the worktree while a process is inside): ${script} ${orphan_roots[*]}") >&2 || true
}

# Sets orphan_roots: the canonical spelling (the one lsof reports) of each LINKED worktree among $@ —
# a main checkout also holds the session's own processes, which are no orphans.
get_orphan_roots() {
  local root canonical
  orphan_roots=()
  for root in "$@"; do
    [[ -f "${root}/.git" ]] || continue
    canonical="$(cd -P -- "${root}" 2>/dev/null && pwd -P)" || continue
    orphan_roots+=("${canonical}")
  done
}

# Sets orphan_lines (one "  pid= cmd= cwd=" line each, at most ORPHAN_LIST_MAX, then "and N more") and
# orphan_total from worktree_processes_out. This hook's own chain ($$, its parent, the session) is skipped.
build_orphan_lines() {
  local entry pid cwd cmd
  orphan_lines=""
  orphan_total=0
  for entry in "${worktree_processes_out[@]+"${worktree_processes_out[@]}"}"; do
    IFS=$'\x1f' read -r pid cwd cmd <<<"${entry}"
    case " $$ ${PPID} ${CLAUDE_PID:-} " in
      *" ${pid} "*) continue ;;
      *) ;;
    esac
    orphan_total=$((orphan_total + 1))
    ((orphan_total <= ORPHAN_LIST_MAX)) || continue
    orphan_lines+=$'\n'"  pid=${pid} cmd=${cmd} cwd=${cwd}"
  done
  ((orphan_total <= ORPHAN_LIST_MAX)) || orphan_lines+=$'\n'"  and $((orphan_total - ORPHAN_LIST_MAX)) more"
}

# This stop does not end the agent: track-outcome.sh, on the same event, sent it back to work
# (lib/open-stop.sh). A start removes that state, so at a first stop it can only be this stop's own.
is_continued_stop() {
  # shellcheck disable=SC2310  # a predicate — its status 1 is the ended branch
  [[ "${HOOK_EVENT}" == SubagentStop && "${STOP_ACTIVE}" != true ]] && is_sent_back "${marker_key}"
}

# shellcheck disable=SC2310  # a predicate — its status 1 is the branch that ends the agent
if [[ -n "${marker_key}" ]] && ! is_continued_stop; then
  case "${HOOK_EVENT}" in
    SubagentStart)
      # shellcheck disable=SC2310  # the write's status IS the DATA-074 branch
      if ! hook_set_live_child_marker "${marker_key}" "${MARKER_BODY}"; then
        emit_error "DATA-074" "warn" \
          "live-child marker write failed — the commit-time live-child advisory will under-report" \
          "Check permissions/free space on ${LIVE_CHILD_DIR}" \
          "{\"event\":\"${HOOK_EVENT}\",\"marker\":\"${marker_key}\"}"
      fi
      # The agent runs again, a resume included: its open stop (lib/open-stop.sh) no longer holds.
      delete_open_stop_mark "${marker_key}"
      delete_send_back "${marker_key}"
      ;;
    SubagentStop)
      [[ ! -s "${LIVE_CHILD_DIR}/${marker_key}" ]] || keep_live_child_body "${LIVE_CHILD_DIR}/${marker_key}"
      delete_old_child_bodies
      # shellcheck disable=SC2310  # the delete's status IS the DATA-075 branch — set -e disable intended
      if [[ -e "${LIVE_CHILD_DIR}/${marker_key}" ]] && ! delete_live_child_marker "${LIVE_CHILD_DIR}/${marker_key}"; then
        emit_error "DATA-075" "warn" \
          "live-child marker delete failed — a stale marker will over-report until its TTL expires" \
          "Remove ${LIVE_CHILD_DIR}/${marker_key} manually" \
          "{\"event\":\"${HOOK_EVENT}\",\"marker\":\"${marker_key}\"}"
      fi
      # Sent back between the check above and the delete → the agent works on, so its marker comes back.
      # ponytail: the writer lock is not taken back here or when this hook ran first; the agent's next
      # Write/Edit takes it again (advisory-worktree-writer-lock.sh), Bash-only work goes on without it.
      # shellcheck disable=SC2310  # a predicate — its status 1 is the ended branch
      if is_continued_stop; then hook_set_live_child_marker "${marker_key}" 2>/dev/null || true; fi
      # Release arm of the per-worktree writer lock (lib/worktree-lock.sh; the acquire arm is
      # advisory-worktree-writer-lock.sh). Keyed on the agent_id, which is the holder record — never
      # marker_key, whose sanitizer is lossy and would miss the lock it means to free.
      # worktree_lock_holder_id is what makes the two arms agree: AGENT_ID is already this hook's
      # `unknown` sentinel when the envelope carried no id, and the acquire arm stamped that same
      # case as "orchestrator" — releasing the raw sentinel simply never matched, leaving an id-less
      # lock to its 6h TTL. The PG row above deliberately keeps the raw `unknown`; only the LOCK
      # identity folds.
      # Pure bash + one rm per match: this hook's 2-python3-per-fire budget is pinned by
      # agent-tracker.bats, which is also why the lock's TTL is evaluated at acquire, not here.
      # SC2310: the release is a predicate whose rc 1 IS the loud-warn branch — set -e disable intended.
      worktree_lock_holder_id "${AGENT_ID}"
      # shellcheck disable=SC2310
      if ! worktree_lock_release_by_holder "${worktree_lock_holder_id_out}"; then
        emit_error "DATA-076" "warn" \
          "worktree writer-lock release failed — the stale lock will over-warn until its TTL expires" \
          "Remove the holder-matching lock dir under ${WORKTREE_LOCK_ROOT} manually" \
          "{\"event\":\"${HOOK_EVENT}\",\"agent_key\":\"${marker_key}\"}"
      fi
      # shellcheck disable=SC2310  # advisory only: a failed listing prints nothing and never costs the lifecycle row
      list_orphan_processes "${AGENT_ID}" \
        "${worktree_lock_released_roots[@]+"${worktree_lock_released_roots[@]}"}" || true
      ;;
    *) ;; # main-session events (Stop/PreCompact/SessionStart) hold no live-child marker
  esac
fi

emit_error "DATA-073" "info" \
  "Agent lifecycle event recorded" \
  "N/A (automatic)" \
  "{\"event\":\"${HOOK_EVENT}\",\"agent_type\":\"${AGENT_TYPE}\"}"

# PHASE1-DUALWRITE-BEGIN
# Hand the single row straight to _pg_dual_write.py's single-row ("row") path. A PG
# failure loud-fails inside the helper (structured stderr + best-effort
# hook_failures) and is tolerated non-blocking here. psycopg connects via the
# Unix socket only — never -h/-p (see _pg_dual_write.py header).
printf '%s' "${ENVELOPE}" | "$(hook_python_bin)" "${BASH_SOURCE%/*}/_pg_dual_write.py" >&2 || true
# PHASE1-DUALWRITE-END

exit 0
