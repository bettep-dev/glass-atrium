#!/usr/bin/env python3
"""reading_command.py — whether a shell command only reads, so that the same call again is a second look and no stuck loop.

Every simple command of the text has to read, or to wait or go along with one that does; one at least reads. A form that
is not plainly such a one is none: a tool that is not listed or stands behind a path of its own, an argument by which a
listed one writes, runs or opens something, a redirect that writes, a here-document, a substitution, an assignment that
can reach a program, a text that cannot be read.
A heuristic over the text alone, read with process_listing.py → Scanner: the value of a variable is seen only where the
text sets it, and what the settings of a tool start is not seen.
"""

import os
import re
import sys

# -I drops the script dir from sys.path → the sibling module is loaded from it explicitly
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from process_listing import MARK, WORD, Scanner  # noqa: E402

# go along with a command that reads, and look at nothing that can change
COMPANIONS = frozenset("sleep cd pwd true echo printf basename dirname".split())
# readers beside the caller's list
READERS = frozenset("[[ ps pgrep top uptime df du sort".split())

# The arguments of a call are judged as one text: each behind a MARK, the $ of an expansion written as VALUE.
VALUE = "\1"
# the arguments by which a listed tool writes, runs or opens something
ACTS = {
    "find": re.compile(r"\0-(delete|exec|ok|fprint|fls)"),
    "rg": re.compile(r"\0--(pre|hostname-bin)(=|\0|$)"),
    "sort": re.compile(r"\0-(\w*o|-o|-co)"),
    "file": re.compile(r"\0-(\w*C|-co)"),
    "printf": re.compile(r"\0-v"),
}
ADDRESS = r"(\d+|\$|/(\\.|[^\\/\0\1])*/)"
# the whole arguments with which a tool of many uses reads
FORMS = {
    "kill": re.compile(r"\0-0(\0[^\0]+)+"),
    "date": re.compile(r"(\0\+[^\0\1]*|\0-[uR]|\0-I\w*|\0-[rdv]\0?[^\0\1]+)*"),
    # a second file is the one it writes
    "uniq": re.compile(r"(\0-[^\0\1]+)*(\0[^\0\1]+)?"),
    # a script of line numbers or patterns with p, q or =
    "sed": re.compile(rf"(\0-[nEr]+)+(\0-e)?\0({ADDRESS}(,{ADDRESS})?!?[pq=];?)+(\0[^-\0][^\0]*)*"),
    # a -w text can name a file to write, one that starts with @ is read from a file
    "curl": re.compile(
        r"(\0-[sSfLIk]+|\0(-m|--max-time)\0\d+|\0-o\0/dev/null|\0-w\0(?!@|[^\0]*%output)[^\0\1]+|\0https?://[^\0]+)+"
    ),
    "git": re.compile(r"(\0--no-pager|\0-C\0[^\0]+)*\0(status|log|diff|show)(?!.*\0--(ou|ext-))(\0.*)?", re.S),
    # -w and --web open a browser, but -w of run list names a workflow
    "gh": re.compile(
        r"\0(pr\0(checks|view|list)|run\0view)(?!.*\0-(\w*w|-web))(\0.*)?|\0run\0(list|watch)(\0.*)?"
        r"|\0api(?!.*\0-(\w*[XfF]|-(method|field|raw-field|input)))(\0.*)?",
        re.S,
    ),
    "ga-wait.sh": re.compile(r"\0(pid|ask|wait|list)(\0.*)?", re.S),
}

# a path anywhere but in a system folder names a program of the project; the wait helper is called by its path
TOOL = re.compile(r"(?:(?:/usr)?/bin/)?([^/$]+)")
WAIT_HELPER = re.compile(r"(?:(?:\$HOME|\$\{HOME\})?[^$]*/)?(ga-wait\.sh)")
# set for one call, these change what it prints and nothing that it starts
DISPLAY = re.compile(r"LC_\w+|LANG|TZ|COLUMNS|NO_COLOR")
# names with a meaning to the shell itself; zsh ties path to PATH
OWN_NAME = re.compile(r"IFS|\w*PATH", re.I)
OPTION = re.compile(r"(^|\s)-")
# in $'…': a character by its number, which the scanner leaves as digits
NUMBERED = re.compile(r"\\[^nrt\\']")


class Reader(Scanner):
    """The scanner, with a note of what the words do not show: a redirect that can write, a stdin text, a numbered character."""

    def __init__(self, text):
        super().__init__(text, 0)
        self.is_plain = True

    def read_redirect(self, operator):
        super().read_redirect(operator)
        target = "" if operator.startswith("<<") else self.command.targets[-1].text
        is_copy = operator in (">&", "<&") and (target.isdigit() or target == "-")
        self.is_plain &= operator == "<" or target == "/dev/null" or is_copy

    def read_ansi(self, word):
        start = self.index
        super().read_ansi(word)
        self.is_plain &= not NUMBERED.search(self.text, start, self.index)


def is_reading(text, tools):
    """Whether a command only reads. tools: the caller's list of tools that read, judged by ACTS where they can do more."""
    if "$(" in text or "`" in text:
        return False
    reader = Reader(text)
    try:
        reader.read_list()
    except (ValueError, RecursionError):
        return False
    lines = [split_words(command.words) for command in reader.commands]
    if (
        not reader.is_plain
        or not all(is_as_written(word) for command in reader.commands for word in command.words)
        or not all(is_harmless(name, value, bool(words)) for assigned, words in lines for name, value in assigned)
    ):
        return False
    calls = [get_call(words) for _, words in lines if words]
    reads = [is_reader(*call, tools) for call in calls]
    return any(reads) and all(read or is_companion(*call) for read, call in zip(reads, calls))


def split_words(words):
    """The (name, value) pairs that a simple command assigns, and the words of its call; a loop assigns each value."""
    if words and words[0].is_plain() and words[0].text == "for":
        return [(words[1].text, word.text) for word in words[2:]], []
    assigned = []
    for index, word in enumerate(words):
        match = WORD.ASSIGNMENT.match(word.text)
        if not match or set(word.kinds[: match.end()]) != {"u"}:
            return assigned, words[index:]
        assigned.append((re.match(r"\w+", word.text).group(), word.text[match.end() :]))
    return assigned, []


def is_as_written(word):
    """Whether the text shows what the shell makes of a word: no substitution, array or brace list that can bring an option."""
    bare = "".join(char for char, kind in zip(word.text, word.kinds) if kind == "u")
    return MARK not in word.text and not (bare.startswith(("-", "{")) and "{" in bare)


def is_harmless(name, value, is_for_call):
    """Whether an assignment brings no option and changes no program that the command starts."""
    if OPTION.search(value):
        return False
    # a name of the environment reaches every program, a new one none
    is_new = not is_for_call and name not in os.environ and not OWN_NAME.fullmatch(name)
    return is_new or bool(DISPLAY.fullmatch(name))


def get_call(words):
    """The name of the tool that a call starts, empty for a program of the project, and its arguments as one text."""
    if len(words) > 1 and words[0].text in ("bash", "/bin/bash") and WAIT_HELPER.fullmatch(words[1].text):
        words = words[1:]
    match = WAIT_HELPER.fullmatch(words[0].text) or TOOL.fullmatch(words[0].text)
    return match.group(1) if match else "", "".join(map(get_argument, words[1:]))


def get_argument(word):
    pairs = zip(word.text, word.kinds)
    return MARK + "".join(VALUE if char == "$" and kind == "x" else char for char, kind in pairs)


def is_reader(name, arguments, tools):
    if name in FORMS:
        return bool(FORMS[name].fullmatch(arguments))
    is_listed = name in READERS or (name in tools and name not in COMPANIONS)
    return is_listed and not is_acting(name, arguments)


def is_companion(name, arguments):
    return name in COMPANIONS and not is_acting(name, arguments)


def is_acting(name, arguments):
    return name in ACTS and bool(ACTS[name].search(arguments))
