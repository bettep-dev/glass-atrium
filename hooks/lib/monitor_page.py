#!/usr/bin/env python3
"""monitor_page.py — whether a text names the monitor's page, and the judge of block-monitor-browser.sh over one call.

Arguments: the names that make a tool a browser tool (a regular expression), the name start of the owner queue's tools,
then the page's ports. Reads the call on stdin and prints one line of four words: browser or other, pass or
refused, the tool, main or subagent. Any failure ends without that line, which the hook takes for a refusal.
"""

import itertools
import json
import re
import sys
from urllib.parse import unquote

# a URL parser drops these wherever they stand in an address
LINE_BREAKS = re.compile(r"[\t\n\r]")
# what a URL parser cuts from both ends of an address
OUTER_BLANKS = "".join(map(chr, range(0x21)))
MARKS = r"(?:[^\w/\\?#]|_)*"
# The marks, schemes and slashes an address can start with, then its user part, host and port in the two readings of
# address parsers: a backslash or a blank ends them (the group), or belongs to the user part (the whole match).
ADDRESS = re.compile(
    rf"(?:{MARKS}(?:[a-z][a-z0-9+.-]*:)*[/\\]+)?(?P<authority>[^/\\?#\s]*)(?:[^/?#]*@[^/\\?#\s]*)?",
    re.IGNORECASE,
)
# behind the last character of a host: the colon and any zeros before a port
PORT_FRONT = re.compile(r"(?<=[^\s/\\?#@:\"'`<>]):0*")
# a key whose value is an address, not a text that may hold one
ADDRESS_KEY = re.compile(r"ur[il]|href|link|src|address", re.IGNORECASE)
WEB_ADDRESS = re.compile(r"https?:[/\\]", re.IGNORECASE)
# what can stand before an address and belong to it: marks, and the labels a reader of addresses takes off
ADDRESS_FRONT = re.compile(rf"{MARKS}(?:(?:url|view-source):{MARKS})*", re.IGNORECASE)


def get_port_pattern(ports):
    """One of the ports behind a host, with no digit behind it."""
    return re.compile(rf"{PORT_FRONT.pattern}(?:{'|'.join(map(re.escape, ports))})(?![0-9])")


def is_page_named(text, port_pattern):
    """Whether the text holds the page's address, whatever stands around it."""
    joined = LINE_BREAKS.sub("", text)
    # as written too: a digit of the next line is no digit of the port
    return any(port_pattern.search(form) for form in (text, joined, unquote(joined)))


def is_page_address(text, is_under_address_key, ports):
    """Whether the text is the page's address, whatever its later lines hold, or under an address key begins with it."""
    lines = re.split(r"[\n\r]+", text.strip(OUTER_BLANKS).replace("\t", ""))
    address = "".join(lines)
    if not is_under_address_key and re.search(r"\s", address):
        return False
    start = ADDRESS.match(address).start("authority")
    line_ends = list(itertools.accumulate(map(len, lines)))
    # a word on a line before a web address
    if any(
        end < start and WEB_ADDRESS.match(next_line) and not ADDRESS_FRONT.fullmatch(address, 0, end)
        for end, next_line in zip(line_ends, lines[1:])
    ):
        return False
    parts = ADDRESS.match(address, ADDRESS_FRONT.match(address).end() if is_under_address_key else 0)
    # The port ends with the authority, or at any line end inside it: a tool can take one address per line, and a line
    # of any name, a colon and the port is one, since the port decides and not the host.
    ends = {parts.end("authority"), parts.end(), *line_ends}
    if is_under_address_key:
        # a reader of addresses takes the brackets around one off
        ends.update(mark.start() for mark in re.finditer(">", address))
    # from the first character on: a label or a mark can be the host itself
    return any(
        address.startswith(port, front.end()) and front.end() + len(port) in ends
        for front in PORT_FRONT.finditer(address, 0, parts.end())
        for port in ports
    )


def get_texts(value):
    """Every string of a parsed JSON value, the keys of its objects included, and whether an address key is above it."""
    todo = [(value, False)]
    while todo:
        value, is_under_address_key = todo.pop()
        if isinstance(value, str):
            yield value, is_under_address_key
        elif isinstance(value, dict):
            for key, item in value.items():
                todo.append((key, is_under_address_key))
                todo.append((item, is_under_address_key or bool(ADDRESS_KEY.search(key))))
        elif isinstance(value, list):
            todo.extend((item, is_under_address_key) for item in value)


def get_verdict(call, browser_names, queue_tools, ports):
    tool, tool_input = call["tool_name"], call["tool_input"]
    if not isinstance(tool, str) or not isinstance(tool_input, dict):
        raise TypeError("not the shape of a tool call")
    if re.search(browser_names, tool, re.IGNORECASE):
        port_pattern = get_port_pattern(ports)
        kind, is_refused = "browser", any(is_page_named(text, port_pattern) for text, _ in get_texts(tool_input))
    else:
        kind, is_refused = "other", not tool.startswith(queue_tools) and any(
            is_page_address(text, is_under_address_key, ports) for text, is_under_address_key in get_texts(tool_input)
        )
    caller = "subagent" if call.get("agent_id") else "main"
    return " ".join((kind, "refused" if is_refused else "pass", re.sub(r"[^A-Za-z0-9_-]+", "_", tool), caller))


def main():
    browser_names, queue_tools, *ports = sys.argv[1:]
    if not ports:
        return 1
    print(get_verdict(json.loads(sys.stdin.buffer.read()), browser_names, queue_tools, ports))
    return 0


if __name__ == "__main__":
    sys.exit(main())
