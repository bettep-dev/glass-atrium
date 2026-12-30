#!/usr/bin/env python3
"""monitor_page.py — whether a text names the monitor's page, and the judge of block-monitor-browser.sh over one call.

Arguments: the names that make a tool a browser tool (a regular expression), the name start of the owner queue's tools,
then the page's ports. Reads the call on stdin and prints one line of four words: browser or other, pass or
refused, the tool, main or subagent. Any failure ends without that line, which the hook takes for a refusal.
"""

import json
import re
import sys
from urllib.parse import unquote

# a URL parser drops these wherever they stand in an address
LINE_BREAKS = re.compile(r"[\t\n\r]")
# what a URL parser cuts from both ends of an address
OUTER_BLANKS = "".join(map(chr, range(0x21)))
# the marks, schemes and slashes an address can start with, then its user part, host and port
ADDRESS = re.compile(r"(?:(?:[^\w/\\?#]|_)*(?:[a-z][a-z0-9+.-]*:)*[/\\]+)?(?P<authority>[^/\\?#]*)", re.IGNORECASE)
WEB_ADDRESS = re.compile(r"https?:[/\\]", re.IGNORECASE)
# what can stand before a web address and belong to it: marks, and the labels a reader of addresses takes off
ADDRESS_FRONT = re.compile(r"[\W_]*(?:(?:url|view-source):[\W_]*)*", re.IGNORECASE)


def get_port_pattern(ports):
    """The last character of a host, the colon, any zeros and one of the ports, with no digit behind it."""
    return re.compile(rf"[^\s/\\?#@:\"'`<>]:0*(?:{'|'.join(map(re.escape, ports))})(?![0-9])")


def is_page_named(text, port_pattern):
    """Whether the text holds the page's address, whatever stands around it."""
    joined = LINE_BREAKS.sub("", text)
    # as written too: a digit of the next line is no digit of the port
    return any(port_pattern.search(form) for form in (text, joined, unquote(joined)))


def is_page_address(text, port_pattern):
    """Whether the text is the page's address and nothing else."""
    address = text.strip(OUTER_BLANKS)
    joined = LINE_BREAKS.sub("", address)
    if re.search(r"\s", joined):
        return False
    found = ADDRESS.match(joined)
    authority = found["authority"]
    # the last colon is the port's: a user part and a host can hold the same digits
    if not port_pattern.fullmatch(authority, max(authority.rfind(":") - 1, 0)):
        return False
    return not is_several_lines(re.split(r"[\n\r]+", address.replace("\t", "")), joined, found.end())


def is_several_lines(lines, joined, authority_end):
    """Whether a line end parts two lines of a text, not two pieces of the address the joined lines make."""
    end = 0
    for line, next_line in zip(lines, lines[1:]):
        end += len(line)
        # a word before a web address, or a word behind the page's
        if WEB_ADDRESS.match(next_line) and not ADDRESS_FRONT.fullmatch(joined, 0, end):
            return True
        if end > authority_end and next_line[0].isalnum():
            return True
    return False


def get_texts(value):
    """Every string of a parsed JSON value, the keys of its objects included."""
    todo = [value]
    while todo:
        value = todo.pop()
        if isinstance(value, str):
            yield value
        elif isinstance(value, dict):
            todo.extend(value.keys())
            todo.extend(value.values())
        elif isinstance(value, list):
            todo.extend(value)


def get_verdict(call, browser_names, queue_tools, port_pattern):
    tool, tool_input = call["tool_name"], call["tool_input"]
    if not isinstance(tool, str) or not isinstance(tool_input, dict):
        raise TypeError("not the shape of a tool call")
    if re.search(browser_names, tool, re.IGNORECASE):
        kind, is_refused = "browser", any(is_page_named(text, port_pattern) for text in get_texts(tool_input))
    else:
        kind, is_refused = "other", not tool.startswith(queue_tools) and any(
            is_page_address(text, port_pattern) for text in get_texts(tool_input)
        )
    caller = "subagent" if call.get("agent_id") else "main"
    return " ".join((kind, "refused" if is_refused else "pass", re.sub(r"[^A-Za-z0-9_-]+", "_", tool), caller))


def main():
    browser_names, queue_tools, *ports = sys.argv[1:]
    if not ports:
        return 1
    print(get_verdict(json.loads(sys.stdin.buffer.read()), browser_names, queue_tools, get_port_pattern(ports)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
