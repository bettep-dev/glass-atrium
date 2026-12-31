#!/usr/bin/env python3
"""heavy_command.py — whether a command starts a heavy program outside a heavy slot of scripts/ga-wait.sh.

Reads the command on stdin; its one argument is the list of heavy commands, separated by commas, each a program with the
words it is called with. Exit 0 → it starts one. Exit 1 → it does not, or there is no verdict.
A heuristic over the text alone, read with process_listing.py: a program from a variable, an alias, inside a script or a
container, or behind a starter that get_child does not know passes here too.
The hook asks only about a text that holds every word of an entry, of this list or of the test calls
(enforce-heavy-command.sh → FIRST_LOOK_AWK): a word that this reading takes from anywhere but the text itself has to be
let through there as well.
"""

import os
import sys

# -I drops the script dir from sys.path → the sibling module is loaded from it explicitly
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from process_listing import Scanner, get_call_words, get_child, get_program  # noqa: E402

# asked for as the last word, a program prints a text about itself and runs nothing
ABOUT = ("--help", "--version")


def get_entries(text):
    """The words of each entry of the list, its program by the bare name."""
    entries = [entry.split() for entry in text.split(",")]
    return [[entry[0].rsplit("/", 1)[-1], *entry[1:]] for entry in entries if entry]


def is_text_heavy(text, entries, depth=0):
    """Whether a shell that runs the text starts a heavy command."""
    commands = get_commands(Scanner(text, depth))
    return any(is_command_heavy(command.words, command.bodies, entries, depth) for command in commands)


def get_commands(scanner):
    """The simple commands of a scanner's text, up to a place that cannot be read."""
    try:
        scanner.read_list()
    except (ValueError, RecursionError):
        pass  # a shell runs the commands ahead of the place that it cannot read
    return scanner.commands


def is_command_heavy(words, bodies, entries, depth):
    """Whether one simple command is heavy itself, or what it starts outside a heavy slot is."""
    words = get_call_words(words)
    if not words:
        return False
    program, operands = get_program(words[0]), words[1:]
    texts = [program, *(word.text for word in operands)]
    if any(get_call_length(entry, texts) for entry in entries):
        return True
    child = get_child(program, operands, bodies)
    # the heavy lock alone waits for room
    if child.lock == "heavy":
        return False
    return is_command_heavy(child.words, bodies, entries, depth) or any(
        is_text_heavy(text, entries, depth + 1) for text in child.texts
    )


def get_call_length(entry, texts):
    """How many words of a call it takes to hold those of an entry, 0 where it does not begin with them; options, each with
    one value at most, may stand between them."""
    if texts[-1] in ABOUT and "--" not in texts:
        return 0
    left, is_value = list(entry), False
    for length, text in enumerate(texts, 1):
        if text == left[0]:
            left.pop(0)
            if not left:
                return length
            is_value = False
        elif text.startswith("-"):
            is_value = True
        elif is_value:
            is_value = False
        else:
            return 0
    return 0


def main():
    text = sys.stdin.buffer.read().decode("utf-8", "surrogateescape")
    return 0 if is_text_heavy(text, get_entries(sys.argv[1])) else 1


if __name__ == "__main__":
    sys.exit(main())
