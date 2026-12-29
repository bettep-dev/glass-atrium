#!/usr/bin/env python3
"""heavy_command.py — whether a command starts a heavy program outside a heavy slot of scripts/ga-wait.sh.

Reads the command on stdin; its one argument is the list of heavy commands, separated by commas, each a program with the
words it is called with. Exit 0 → it starts one. Exit 1 → it does not, or there is no verdict.
A heuristic over the text alone, split by the reader of process_listing.py: a program from a variable, an alias, inside a
script or a container, or behind a starter that PREFIXES does not hold passes here too.
"""

import os
import re
import sys

# -I drops the script dir from sys.path → the sibling module is loaded from it explicitly
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from process_listing import (  # noqa: E402
    KEYWORDS,
    MARK,
    PREFIXES,
    SHELLS,
    WORD,
    Scanner,
    get_operands,
    get_program,
    get_shell_options,
)

# asked for as the last word, a program prints a text about itself and runs nothing
ABOUT = ("--help", "--version")


def get_entries(text):
    """The words of each entry of the list, its program by the bare name."""
    entries = [entry.split() for entry in text.split(",")]
    return [[entry[0].rsplit("/", 1)[-1], *entry[1:]] for entry in entries if entry]


def is_text_heavy(text, entries, depth=0):
    """Whether a shell that runs the text starts a heavy command."""
    scanner = Scanner(text, depth)
    try:
        scanner.read_list()
    except (ValueError, RecursionError):
        pass  # a shell runs the commands ahead of the place that it cannot read
    return any(is_command_heavy(command.words, command.bodies, entries, depth) for command in scanner.commands)


def is_command_heavy(words, bodies, entries, depth):
    """Whether one simple command is heavy itself, or what it starts is."""
    index = 0
    while index < len(words) and (WORD.ASSIGNMENT.match(words[index].text) or words[index].text in KEYWORDS):
        index += 1
    if index == len(words):
        return False
    program, operands = get_program(words[index]), words[index + 1 :]
    texts = [program, *(word.text for word in operands)]
    if any(is_call_of(entry, texts) for entry in entries):
        return True
    started, inner = get_started(program, operands, bodies)
    return is_command_heavy(started, bodies, entries, depth) or any(
        is_text_heavy(text, entries, depth + 1) for text in inner
    )


def is_call_of(entry, texts):
    """Whether a call begins with the words of an entry; options, each with one value at most, may stand between them."""
    if texts[-1] in ABOUT and "--" not in texts:
        return False
    left, is_value = list(entry), False
    for text in texts:
        if text == left[0]:
            left.pop(0)
            if not left:
                return True
            is_value = False
        elif text.startswith("-"):
            is_value = True
        elif is_value:
            is_value = False
        else:
            return False
    return False


def get_started(program, words, bodies):
    """What a program starts: the words of one command, and the texts it runs as commands of their own."""
    if program in ("ga-wait.sh", "ga-wait"):
        return get_behind_lock(words), []
    if program in SHELLS:
        letters, rest = get_shell_options(words)
        if "c" in letters:
            return [], [word.text for word in rest[:1]]
        return (rest, []) if rest and "s" not in letters else ([], bodies)
    is_lookup = program == "command" and words and re.match(r"-p*[vV]", words[0].text)
    if program not in PREFIXES or is_lookup:
        return [], []
    operands = get_operands(words, PREFIXES[program])[PREFIXES[program].operands :]
    if program in ("eval", "watch"):
        return [], [" ".join(word.text for word in operands)]
    return operands, []


def get_behind_lock(words):
    """The command of `ga-wait.sh run [options] <lock> -- <command>`; none for heavy, since that one waits for room."""
    texts = [word.text for word in words]
    if texts[:1] != ["run"] or "--" not in texts:
        return []
    end = texts.index("--")
    return [] if texts[end - 1] == "heavy" else words[end + 1 :]


def main():
    text = sys.stdin.buffer.read().decode("utf-8", "surrogateescape").replace(MARK, "")
    return 0 if is_text_heavy(text, get_entries(sys.argv[1])) else 1


if __name__ == "__main__":
    sys.exit(main())
