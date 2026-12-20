#!/usr/bin/env python3
"""reply_language.py — bounded backward transcript reads, by record structure alone.

`transcript`: the user's newest own message, for the reply-language hooks, which quote its start so the model
judges the reply language; nothing here reads or names a language. Only origin kind `human` is the user's
message, and an entry left whitespace-empty once wrappers, pastes and code are removed has no prose of its own.
`turn`: the current turn's start entry, its time, and the turn's tool calls, for the queue turn-end check.
Contract: `--help`.
"""

import argparse
import json
import os
import re
import sys
from types import SimpleNamespace

# -I drops the script dir from sys.path → the shared reader is loaded from it explicitly
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from transcript_tail import ReversedLines, get_env_bytes  # noqa: E402

# Backward read in fixed blocks up to the cap — human entry lags ~2.3 MB, transcripts reach ~145 MB
DEFAULT_WINDOW_BYTES = 256 * 1024
DEFAULT_MAX_BYTES = 8 * 1024 * 1024
# Needles that admit a line to the JSON parse
MARKER = SimpleNamespace(
    HUMAN='"kind":"human"',
    # a turn's start entry, whatever its origin, carries a turnPosition object; tool results, assistant and Stop
    # feedback entries carry none (shared-hook-capability-contract.md → Stop row); a compaction summary carries the
    # position of the turn start it follows
    TURN='"turnPosition":{',
    TOOL_USE='"tool_use"',
    # a tool result the host marks as an error: the call made nothing (measured on refused queue posts)
    ERROR='"is_error":true',
)
# Bounds the output only; the hook cleans and caps the quote the model sees.
PROSE_EXCERPT_CHARS = 500

# What is not the person's own prose, taken out in this order:
#   1. a host block:  <(pasted_content|command-message|command-name)\b[^>]*>.*?</\1[^>]*>   (any character)
#   2. a code fence, closed or running to the end of the text
#   3. inline code on one line
#   4. an address:    \b[a-zA-Z][a-zA-Z0-9+.-]*://\S+
#   5. a tag
# 2, 3 and 5 are patterns that read each character once. 1 and 4 are not written as patterns: as
# patterns they retried from every opening tag that had no closing one, and from every word start of
# a long run of scheme characters, so a 160 KB message of such text took over fifteen seconds on
# every prompt. _strip_host_blocks and _strip_addresses take out the same text in one pass.
_HOST_BLOCK_OPEN = re.compile(r"<(pasted_content|command-message|command-name)\b")
_SCHEME_CHARS = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+.-")
_SCHEME_MARK = "://"
_NOT_SPACE = re.compile(r"\S+")
_NON_PROSE = (
    re.compile(r"```.*?(?:```|\Z)", re.S),
    re.compile(r"`[^`\n]*`"),
)
_TAG = re.compile(r"</?[A-Za-z][\w:.-]*(?:\s[^<>]*)?>")


def main(argv=None):
    args = _build_parser().parse_args(argv)
    window = get_env_bytes("REPLY_LANG_WINDOW_BYTES", DEFAULT_WINDOW_BYTES)
    cap = get_env_bytes("REPLY_LANG_MAX_BYTES", DEFAULT_MAX_BYTES)
    find = find_current_turn if args.command == "turn" else find_newest_human_prose
    json.dump(find(args.path, window, cap), sys.stdout)
    sys.stdout.write("\n")
    return 0


def _build_parser():
    parser = argparse.ArgumentParser(
        prog="reply_language.py",
        description="Print one JSON object: status (found|none), bytes_read and truncated, plus "
        "reason=unreadable when the transcript cannot be opened; transcript adds entry (user|queued_command) and "
        "prose, turn adds turn (the turn-start entry's uuid), started (its timestamp), tools (the turn called a tool) "
        "and last_tool (the newest call's name, Bash command and last-act flag, whether its message held no other "
        "call, and how many calls of its name the turn made whose result is no error).",
    )
    commands = parser.add_subparsers(dest="command")
    commands.required = True
    transcript = commands.add_parser("transcript", help="the newest human message with prose of its own")
    transcript.add_argument("path")
    turn = commands.add_parser("turn", help="the current turn's start entry and whether it called a tool")
    turn.add_argument("path")
    return parser


def find_newest_human_prose(path, window, cap):
    """Status `none` with truncated=true means the cap was reached before any human prose."""
    def visit(line, result):
        found = _get_line_prose(line)
        if found:
            result.update(found)
        return bool(found)

    return _scan_backward(path, window, cap, {"status": "none", "entry": None, "prose": None}, visit)


def find_current_turn(path, window, cap):
    """Status `none` with truncated=true means the cap was reached before the turn's start entry.

    A compaction summary is passed over, so tool calls before a mid-turn compaction stay the turn's and the turn keeps
    one id; a transcript that opens on summaries, its turn start left in an earlier file, starts at the oldest."""
    oldest_summary = None
    # (name, message key, call id) per call, newest first; the host writes each call of one message as its own entry
    turn_calls = []
    error_ids = set()

    def visit(line, result):
        nonlocal oldest_summary
        if MARKER.ERROR in line:
            error_ids.update(_get_error_result_ids(_get_json_object(line)))
        call_entry = _get_json_object(line) if MARKER.TOOL_USE in line else {}
        calls = _get_tool_calls(call_entry)
        message_key = _get_message_id(call_entry) or object()
        turn_calls.extend((call.get("name"), message_key, call.get("id")) for call in reversed(calls))
        if calls and not result["tools"]:
            result.update(tools=True, last_tool=_get_tool_call_view(calls[-1]))
        entry = _get_json_object(line) if MARKER.TURN in line else {}
        turn = _get_turn_position_id(entry)
        if turn and entry.get("isCompactSummary") is True:
            oldest_summary, turn = (turn, entry.get("timestamp")), None
        if turn:
            result.update(status="found", turn=turn, started=entry.get("timestamp"))
        return bool(turn)

    initial = {"status": "none", "turn": None, "started": None, "tools": False, "last_tool": None}
    result = _scan_backward(path, window, cap, dict(initial), visit)
    if result["status"] == "none" and oldest_summary and not result["truncated"]:
        result.update(status="found", turn=oldest_summary[0], started=oldest_summary[1])
    if result["status"] == "none":
        result.update(tools=False, last_tool=None)
    elif result["tools"]:
        name, message_key, _ = turn_calls[0]
        result["last_tool"].update(alone=sum(key == message_key for _, key, _ in turn_calls) == 1,
                                   name_calls=sum(other == name and call_id not in error_ids
                                                  for other, _, call_id in turn_calls))
    if not isinstance(result["started"], str):
        result["started"] = None
    return result


def _scan_backward(path, window, cap, result, visit):
    """Lines newest first → `visit(line, result)` until true; adds bytes_read + truncated, reason=unreadable on an
    unreadable transcript."""
    lines = ReversedLines(path, cap_bytes=cap, block_bytes=window)
    try:
        for line in lines:
            if visit(line, result):
                break
    except OSError:
        result["reason"] = "unreadable"
    result.update(bytes_read=lines.bytes_read, truncated=lines.capped)
    return result


def _get_tool_calls(entry):
    content = _get_message_content(entry) if entry.get("type") == "assistant" else None
    if not isinstance(content, list):
        return []
    return [b for b in content if isinstance(b, dict) and b.get("type") == "tool_use"]


def _get_error_result_ids(entry):
    content = _get_message_content(entry) if entry.get("type") == "user" else None
    if not isinstance(content, list):
        return []
    return [b.get("tool_use_id") for b in content
            if isinstance(b, dict) and b.get("type") == "tool_result" and b.get("is_error") is True]


def _get_tool_call_view(call):
    """{name, command, last_act}: command is the Bash input's command, None for any other call; last_act is whether
    the input flags the call as its turn's last act."""
    name = call.get("name") if isinstance(call.get("name"), str) else None
    tool_input = call.get("input") if isinstance(call.get("input"), dict) else {}
    command = tool_input.get("command") if name == "Bash" else None
    return {"name": name, "command": command if isinstance(command, str) else None,
            "last_act": tool_input.get("lastAct") is True}


def _get_message_id(entry):
    message = entry.get("message")
    message_id = message.get("id") if isinstance(message, dict) else None
    return message_id if isinstance(message_id, str) and message_id else None


def _get_turn_position_id(entry):
    uuid = entry.get("uuid")
    return uuid if isinstance(entry.get("turnPosition"), dict) and isinstance(uuid, str) and uuid else None


def _get_message_content(entry):
    """None when the entry's message is no object."""
    message = entry.get("message")
    return message.get("content") if isinstance(message, dict) else None


def _get_line_prose(line):
    if MARKER.HUMAN not in line:
        return None
    text, entry_kind = _get_human_text(_get_json_object(line))
    return _get_text_prose(text, entry_kind)


def _get_text_prose(text, entry_kind):
    prose = " ".join(_strip_non_prose(text or "").split())
    if not prose:  # no prose of its own (bare paste, argless command)
        return None
    return {"status": "found", "entry": entry_kind, "prose": prose[:PROSE_EXCERPT_CHARS]}


def _get_human_text(entry):
    """Human prose sits on user entries and, for prompts queued mid-turn, on the attachment."""
    if entry.get("type") == "user" and _get_origin_kind(entry) == "human":
        return _get_text_content(_get_message_content(entry)), "user"
    attachment = entry.get("attachment")
    if (
        entry.get("type") == "attachment"
        and isinstance(attachment, dict)
        and attachment.get("type") == "queued_command"
        and _get_origin_kind(attachment) == "human"
    ):
        return _get_text_content(attachment.get("prompt")), "queued_command"
    return None, None


def _get_origin_kind(holder):
    origin = holder.get("origin")
    return origin.get("kind") if isinstance(origin, dict) else None


def _get_text_content(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(
            str(block.get("text", "")) for block in content if isinstance(block, dict) and block.get("type") == "text"
        )
    return ""


def _get_json_object(line):
    """{} for a line that is no JSON object, and for one nested deeper than the parser goes (RecursionError is not a
    ValueError): such a line is passed over like any other unreadable one, and the scan goes on."""
    try:
        entry = json.loads(line)
    except (ValueError, RecursionError):
        return {}
    return entry if isinstance(entry, dict) else {}


def _strip_non_prose(text):
    text = _strip_host_blocks(text)
    for pattern in _NON_PROSE:
        text = pattern.sub(" ", text)
    text = _strip_addresses(text)
    return _TAG.sub(" ", text)


def _strip_host_blocks(text):
    """Each host block replaced by a space: an opening tag of one of the three names, through the
    first closing tag of the same name after it. A closing tag that is not there is looked for once
    per name, not once per opening tag."""
    out = []
    kept_from = 0
    names_without_close = set()
    pos = 0
    while True:
        opened = _HOST_BLOCK_OPEN.search(text, pos)
        if opened is None:
            break
        open_end = text.find(">", opened.end())
        if open_end < 0:
            break  # no opening tag after this one can end either
        name = opened.group(1)
        pos = opened.start() + 1
        if name in names_without_close:
            continue
        close_start = text.find("</" + name, open_end + 1)
        if close_start < 0:
            names_without_close.add(name)
            continue
        close_end = text.find(">", close_start + len(name) + 2)
        if close_end < 0:
            names_without_close.add(name)
            continue
        out.append(text[kept_from:opened.start()])
        out.append(" ")
        kept_from = pos = close_end + 1
    out.append(text[kept_from:])
    return "".join(out)


def _is_word_char(char):
    return char == "_" or char.isalnum()


def _strip_addresses(text):
    """Each address replaced by a space: a scheme that starts with a letter at a word start, the
    scheme mark, and what follows up to the next white space. The scheme is looked for backward
    from each mark, inside the run of scheme characters that ends there, so no run is read twice."""
    out = []
    kept_from = 0
    mark = text.find(_SCHEME_MARK)
    while mark >= 0:
        # the scheme first: the tail is read only for a mark that has one, so it is read once
        start = _get_scheme_start(text, kept_from, mark)
        rest = _NOT_SPACE.match(text, mark + len(_SCHEME_MARK)) if start >= 0 else None
        if rest is None:
            mark = text.find(_SCHEME_MARK, mark + 1)
            continue
        out.append(text[kept_from:start])
        out.append(" ")
        kept_from = rest.end()
        mark = text.find(_SCHEME_MARK, kept_from)
    out.append(text[kept_from:])
    return "".join(out)


def _get_scheme_start(text, floor, mark):
    """Leftmost index at or after floor where a scheme that ends at mark can start, or -1: a letter
    that follows no word character, with nothing but scheme characters from there to the mark."""
    run_start = mark
    while run_start > floor and text[run_start - 1] in _SCHEME_CHARS:
        run_start -= 1
    for index in range(run_start, mark):
        char = text[index]
        if not ("a" <= char <= "z" or "A" <= char <= "Z"):
            continue
        if index == 0 or not _is_word_char(text[index - 1]):
            return index
    return -1


if __name__ == "__main__":
    sys.exit(main())
