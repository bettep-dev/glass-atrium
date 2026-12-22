#!/usr/bin/env python3
"""cut_teammates.py — this session's teammates whose transcript ends on an open tool call.

For inject-session-context.sh on a resume start: in-process teammates end with the session process
and the host sends no notice for them. stdin: the SessionStart envelope. stdout: nothing, or one line
`<cut count>\t<unchecked count>\t<names>` — names newest transcript first, joined by ", ", each a
bounded token of [A-Za-z0-9._@-]; unchecked counts transcripts the scan bounds left unread. Always exit 0.

Where and what (skills/glass-atrium-ops-delegation-contracts/references/completion-signals.md → Signal (ii)):
  - this session's agents sit in `<transcript_path minus .jsonl>/subagents/`, the directory rule of
    advisory-subagent-budget.sh → list_stalled_agents; workflow agents sit one level down and are not read
  - spawn_type.py owns which sidecar is a teammate's and the bounded read of it
  - open tool call: walking back over assistant and user records, the newest model step holds a tool_use
    with no tool_result after it. Other record types are skipped, a last line cut mid-write is dropped,
    and a user record that is no tool result means the transcript has moved on
Anything unreadable or unparsable is not named. Compatibility: Python 3.9 stdlib only.
"""

import json
import os
import re
import sys
import time

# -I drops the script dir from sys.path → the sibling modules are loaded from it explicitly
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import spawn_type  # noqa: E402
from transcript_tail import ReversedLines  # noqa: E402

RESUME_SOURCE = "resume"
# Scan bounds of one start: bytes read from the end of one transcript, transcripts read (newest first),
# and the time after which the rest are left unread. Measured on 200 transcripts: about 0.04 s when the
# last record decides, 0.2 to 0.35 s when every tail window is parsed whole — the hook's budget is ~1 s.
TAIL_BYTES = 256 * 1024
MAX_TRANSCRIPTS = 200
SCAN_SECONDS = 0.3
# Names shown: at most MAX_NAMES, each cut to NAME_CHARS, the joined list within NAMES_CHARS.
MAX_NAMES = 8
NAME_CHARS = 40
NAMES_CHARS = 220
_NOT_TOKEN = re.compile(r"[^A-Za-z0-9._@-]+")


def main():
    try:
        cut, unchecked = find_cut_teammates(json.load(sys.stdin))
    except Exception:  # fail open: the session context is printed with or without this line
        return 0
    if not cut:
        return 0
    names = []
    for name in cut[:MAX_NAMES]:
        if len(", ".join([*names, name])) > NAMES_CHARS:
            break
        names.append(name)
    sys.stdout.write(f"{len(cut)}\t{unchecked}\t{', '.join(names)}\n")
    return 0


def find_cut_teammates(envelope):
    """Returns (names of cut teammates newest first, transcripts left unread)."""
    subagents = _get_subagents_dir(envelope)
    if subagents is None:
        return [], 0
    transcripts = _get_transcripts(subagents)
    cut = []
    read = 0
    deadline = time.monotonic() + SCAN_SECONDS
    for transcript in transcripts[:MAX_TRANSCRIPTS]:
        if time.monotonic() > deadline:
            break
        read += 1
        try:
            teammate = _get_cut_teammate(subagents, transcript)
        except Exception:  # one unreadable or misshapen transcript or sidecar never costs the others
            continue
        if teammate:
            cut.append(teammate)
    return cut, len(transcripts) - read


def _get_subagents_dir(envelope):
    if not isinstance(envelope, dict) or envelope.get("source") != RESUME_SOURCE:
        return None
    transcript = envelope.get("transcript_path")
    if not isinstance(transcript, str) or not transcript.endswith(".jsonl"):
        return None
    return os.path.join(transcript[: -len(".jsonl")], "subagents")


def _get_transcripts(subagents):
    """File names of the agent transcripts in `subagents`, newest first."""
    found = []
    with os.scandir(subagents) as entries:
        for entry in entries:
            name = entry.name
            if not (name.startswith("agent-") and name.endswith(".jsonl")):
                continue
            try:
                if entry.is_file(follow_symlinks=False):
                    found.append((-entry.stat(follow_symlinks=False).st_mtime, name))
            except OSError:
                continue
    return [name for _, name in sorted(found)]


def _get_cut_teammate(subagents, transcript):
    """The teammate's name, or None when the transcript is not cut or not a teammate's."""
    if not ends_on_open_tool_call(os.path.join(subagents, transcript)):
        return None
    agent_id = transcript[len("agent-") : -len(".jsonl")]
    return get_teammate_name(os.path.join(subagents, f"agent-{agent_id}.meta.json"), agent_id)


def ends_on_open_tool_call(path):
    answered = set()
    in_model_step = False
    for kind, blocks in _iter_turn_records(path):
        if kind == "assistant":
            in_model_step = True
            if any(call not in answered for call in _get_block_values(blocks, "tool_use", "id")):
                return True
            continue
        results = _get_block_values(blocks, "tool_result", "tool_use_id")
        if in_model_step or not results:
            return False
        answered.update(r for r in results if isinstance(r, str))
    return False


def _iter_turn_records(path):
    """(kind, blocks) of each assistant and user record, newest first; an unparsable one ends the
    walk unless it is the last line."""
    newest = True
    for line in ReversedLines(path, cap_bytes=TAIL_BYTES):
        if not line.strip():
            continue
        is_last_line, newest = newest, False
        if '"assistant"' not in line and '"user"' not in line:
            continue  # no record of either type: skipped unparsed
        try:
            record = json.loads(line)
        except ValueError:
            if is_last_line:
                continue
            return
        if isinstance(record, dict) and record.get("type") in ("assistant", "user"):
            yield record["type"], _get_blocks(record)


def _get_blocks(record):
    message = record.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    return [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []


def _get_block_values(blocks, block_type, key):
    return [b.get(key) for b in blocks if b.get("type") == block_type]


def get_teammate_name(sidecar, agent_id):
    """The teammate's name as one token, or None when the sidecar is not a teammate's."""
    meta = spawn_type.get_teammate_sidecar(sidecar)
    if meta is None:
        return None
    for value in (meta.get("name"), meta.get("agentType"), agent_id):
        token = _NOT_TOKEN.sub("_", value).strip("_")[:NAME_CHARS] if isinstance(value, str) else ""
        if token:
            return token
    return None


if __name__ == "__main__":
    sys.exit(main())
