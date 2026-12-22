#!/usr/bin/env python3
"""cut_teammates.py — this session's teammates whose transcript ends on an open tool call.

For inject-session-context.sh on a resume start: in-process teammates end with the session process
and the host sends no notice for them. stdin: the SessionStart envelope. stdout: nothing, or one line
`<cut count>\t<unchecked count>\t<names>` — names newest transcript first, joined by ", ", each a
bounded token of [A-Za-z0-9._@-]; unchecked counts transcripts the scan bounds left unread. Always exit 0.

Where and what (skills/glass-atrium-ops-delegation-contracts/references/completion-signals.md → Signal (ii)):
  - this session's agents sit in `<transcript_path minus .jsonl>/subagents/`, the directory rule of
    advisory-subagent-budget.sh → list_stalled_agents; workflow agents sit one level down and are not read
  - a teammate is a sidecar with taskKind in_process_teammate (track-outcome.sh reads the same sidecar)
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

# -I drops the script dir from sys.path → the shared reader is loaded from it explicitly
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from transcript_tail import ReversedLines  # noqa: E402

RESUME_SOURCE = "resume"
TEAMMATE_TASK_KIND = "in_process_teammate"
# Scan bounds of one start: bytes read from the end of one transcript, transcripts read (newest first),
# and the time after which the rest are left unread. Measured on 200 transcripts: about 0.04 s when the
# last record decides, 0.2 to 0.35 s when every tail window is parsed whole — the hook's budget is ~1 s.
TAIL_BYTES = 256 * 1024
MAX_TRANSCRIPTS = 200
SCAN_SECONDS = 0.3
SIDECAR_BYTES = 64 * 1024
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
    if not isinstance(envelope, dict) or envelope.get("source") != RESUME_SOURCE:
        return [], 0
    transcript = envelope.get("transcript_path")
    if not isinstance(transcript, str) or not transcript.endswith(".jsonl"):
        return [], 0
    subagents = os.path.join(transcript[: -len(".jsonl")], "subagents")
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
    found.sort()
    cut = []
    read = 0
    deadline = time.monotonic() + SCAN_SECONDS
    for _, name in found[:MAX_TRANSCRIPTS]:
        if time.monotonic() > deadline:
            break
        read += 1
        agent_id = name[len("agent-") : -len(".jsonl")]
        try:
            if not ends_on_open_tool_call(os.path.join(subagents, name)):
                continue
            teammate = get_teammate_name(os.path.join(subagents, f"agent-{agent_id}.meta.json"), agent_id)
        except Exception:  # one unreadable or misshapen transcript or sidecar never costs the others
            continue
        if teammate:
            cut.append(teammate)
    return cut, len(found) - read


def ends_on_open_tool_call(path):
    answered = set()
    in_model_step = False
    newest = True
    for line in ReversedLines(path, cap_bytes=TAIL_BYTES):
        if not line.strip():
            continue
        if not newest and '"assistant"' not in line and '"user"' not in line:
            continue  # no record of either type: skipped unparsed
        try:
            record = json.loads(line)
        except ValueError:
            if newest:
                newest = False
                continue
            return False
        newest = False
        kind = record.get("type") if isinstance(record, dict) else None
        if kind not in ("assistant", "user"):
            continue
        blocks = _get_blocks(record)
        if kind == "assistant":
            in_model_step = True
            if any(b.get("type") == "tool_use" and b.get("id") not in answered for b in blocks):
                return True
            continue
        results = [b.get("tool_use_id") for b in blocks if b.get("type") == "tool_result"]
        if in_model_step or not results:
            return False
        answered.update(r for r in results if isinstance(r, str))
    return False


def _get_blocks(record):
    message = record.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    return [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []


def get_teammate_name(sidecar, agent_id):
    """The teammate's name as one token, or None when the sidecar is not a teammate's."""
    with open(sidecar, "rb") as fh:
        meta = json.loads(fh.read(SIDECAR_BYTES).decode("utf-8", "replace"))
    if not isinstance(meta, dict) or meta.get("taskKind") != TEAMMATE_TASK_KIND:
        return None
    for value in (meta.get("name"), meta.get("agentType"), agent_id):
        token = _NOT_TOKEN.sub("_", value).strip("_")[:NAME_CHARS] if isinstance(value, str) else ""
        if token:
            return token
    return None


if __name__ == "__main__":
    sys.exit(main())
