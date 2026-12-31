#!/usr/bin/env python3
"""reading_command.py — whether a shell command only reads, so that the same call again is a second look and no stuck loop.

Every simple command of the text has to read, or to wait or go along with one that does; one at least reads. A form that
is not plainly such a one is none: a tool that is not listed or stands behind a path of its own, an argument by which a
listed one writes, runs or opens something or that a variable helps to spell, a redirect that writes, a here-document, a
substitution, a function, arithmetic, an assignment that can reach a program, a text that is too long or cannot be read.
A heuristic over the text alone, read with process_listing.py → Scanner: the value of a variable is seen only where an
assignment or a loop of the text sets it, not where a number does (zsh: printf %d 'X=5'), and what the settings of a tool
start is not seen.
"""

import os
import re
import sys

# -I drops the script dir from sys.path → the sibling module is loaded from it explicitly
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from process_listing import MARK, SCAN, WORD, Scanner, Word  # noqa: E402

# TUNE: a longer text is not judged: the scanner's time grows faster than the text, and a hook that the host cuts off
# counts nothing. 4000 characters take a few milliseconds.
MAX_LENGTH = 4000
# a substitution or old arithmetic wherever it stands; a $ whose line goes on, which the scanner takes for text; a
# carriage return, which the scanner takes for a blank and the shells for a part of the word
UNREAD = re.compile(r"\$(\(|\[|\\\n)|[`\r]")

# go along with a command that reads, and look at nothing that can change
COMPANIONS = frozenset("sleep cd pwd true echo printf basename dirname".split())
# readers beside the caller's list
READERS = frozenset("[[ ps pgrep top uptime df du sort".split())

# The arguments of a call are judged as one text: each behind a MARK, a run of expansions written as one VALUE.
VALUE = "\x01"
# an unquoted glob or brace: the shell can make a second word of the argument, by which a tool of FORMS writes
LIST = "\x02"
# an option that a variable helps to spell: -$X, $X-delete
BUILT_OPTION = re.compile(r"\0(\x01-|-[^\0]*\x01)")
# a test of numbers, or of a name with -v: bash reads these as arithmetic, where a substitution in a subscript runs,
# also one that quotes or a variable keep from the text. Seen in [[ ]] of bash 3.2; the other tests count by the same
# doubt.
NUMBER = r"-(eq|ne|lt|le|gt|ge|v)"
# in the text of a [[ ]], whose words the scanner does not keep; the shells take such an operator only as written
NUMBER_TEST = re.compile(rf"(?<![^\s(!]){NUMBER}(?![^\s)])")
# the arguments by which a listed tool writes, runs or opens something
ACTS = {
    "[": re.compile(rf"\0{NUMBER}(\0|$)"),
    "test": re.compile(rf"\0{NUMBER}(\0|$)"),
    "find": re.compile(r"\0-(delete|exec|ok|fprint|fls)"),
    "rg": re.compile(r"\0--(pre|hostname-bin)(=|\0|$)"),
    "sort": re.compile(r"\0-(\w*o|-o|-co)"),
    "file": re.compile(r"\0-(\w*C|-co)"),
    "printf": re.compile(r"\0-v|%[^A-Za-z%\\\0]*[hjlLtz]*n"),
}
ADDRESS = r"(\d+|\$|/(\\.|[^\\/\0\x01\x02])*/)"
# the whole arguments with which a tool of many uses reads
FORMS = {
    # bash takes a second signal by -s or -n
    "kill": re.compile(r"\0-0(\0(?!-[A-Za-z])[^\0]+)+"),
    "date": re.compile(r"(\0\+[^\0\x01]*|\0-[uR]|\0-I\w*|\0-[rdv]\0?[^\0\x01\x02]+)*"),
    # a second file is the one it writes; behind -- a file can look like an option
    "uniq": re.compile(r"(\0-(?!-(\0|$))[^\0\x01]+)*(\0[^\0\x01\x02]+)?"),
    # a script of line numbers or patterns with p, q or =
    "sed": re.compile(rf"(\0-[nEr]+)+(\0-e)?\0({ADDRESS}(,{ADDRESS})?!?[pq=];?)+(\0[^-\0][^\0]*)*"),
    # a -w text can name a file to write, one that starts with @ is read from a file
    "curl": re.compile(
        r"(\0-[sSfLIk]+|\0(-m|--max-time)\0\d+|\0-o\0/dev/null|\0-w\0(?!@|[^\0]*%output)[^\0\x01]+|\0https?://[^\0]+)+"
    ),
    # grep opens its matches in a program by -O and --open-files-in-pager and starts a filter by --textconv; git takes a
    # long option cut short, and behind e, f, A, B, C and m the rest of a bundle is a value
    "git": re.compile(
        r"(\0--no-pager|\0-C\0[^\0]+)*"
        r"\0((status|log|diff|show)(?!.*\0--(ou|ext-))|grep(?!.*\0-(-(op|textc)|[^\0efABCm]*O)))(\0.*)?",
        re.S,
    ),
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
# names with a meaning to the shell or to a tool of the lists, also where this process does not see them set: a hook drops
# what a project's settings export. zsh ties path to PATH, and starts the program of NULLCMD for a lone redirect
OWN_NAME = re.compile(
    r"IFS|\w*(PATH|PAGER)|(GIT|GH|RIPGREP|CURL|(DY)?LD|XDG)_\w*|PERL5\w*|BASH_ENV|(READ)?NULLCMD", re.I
)
# in an assigned value: an option; a blank at the end, behind which the word it is put into can go on with one; a $ or %
# that is text there, and in a number or a format opens a substitution or names a variable to write
UNSAFE = re.compile(r"(^|\s)\x01?-|\s$|[$%]")
# a $ that is text and can open an expansion where the shell takes the word as a number, as zsh does for printf %d and
# test -t; behind a , or a } the word goes on after a brace list
HIDDEN = re.compile(r"\$[({,}\x01]")
# names that the shell fills from earlier words of the text
FILLED = re.compile(r"_|MATCH|match|(BASH|ZSH)_\w+")
# zsh takes a part of a value without braces: $X[2,-1], $X:t
PART_OF_VALUE = re.compile(r"\x01(\[|:[A-Za-z&])")
# in $'…': a character by its number, which the scanner leaves as digits
NUMBERED = re.compile(r"\\[^nrt\\']")


class Reader(Scanner):
    """The scanner, with a note of what the words do not show.

    That is a redirect that can write, a text for stdin, a numbered character, arithmetic, or a function: its body can
    hand the words of its call to a tool.
    """

    def __init__(self, text):
        super().__init__(text, 0)
        self.is_plain = True

    def read_word(self):
        """Judges every word, also those the scanner does not keep: of a [[ ]], of a case, behind a redirect."""
        word = super().read_word()
        self.is_plain &= word.text == "{" or is_as_written(word)
        return word

    def read_redirect(self, operator):
        super().read_redirect(operator)
        target = "" if operator.startswith("<<") else self.command.targets[-1].text
        is_copy = operator in (">&", "<&") and (target.isdigit() or target == "-")
        self.is_plain &= operator == "<" or target == "/dev/null" or is_copy

    def read_parenthesis(self):
        self.is_plain &= not SCAN.NO_ARGUMENTS.match(self.text, self.index)
        super().read_parenthesis()

    def read_first_word(self, word, keyword):
        start = self.index
        super().read_first_word(word, keyword)
        is_number_test = keyword == "[[" and NUMBER_TEST.search(self.text, start, self.index)
        self.is_plain &= keyword != "function" and not is_number_test

    def read_arithmetic(self, end):
        self.is_plain = False
        super().read_arithmetic(end)

    def read_ansi(self, word):
        start = self.index
        super().read_ansi(word)
        self.is_plain &= not NUMBERED.search(self.text, start, self.index)


def is_reading(text, tools):
    """Whether a command only reads. tools: the caller's list of tools that read, judged by ACTS where they can do more."""
    if len(text) > MAX_LENGTH or UNREAD.search(text):
        return False
    reader = Reader(text)
    try:
        reader.read_list()
    except (ValueError, RecursionError):
        return False
    lines = [split_words(command.words) for command in reader.commands]
    if (
        not reader.is_plain
        # zsh closes a case with a } as well, and the scanner reads what follows as a pattern
        or reader.open_cases
        or not all(is_harmless(name, value, bool(words)) for assigned, words in lines for name, value in assigned)
    ):
        return False
    calls = [get_call(words) for _, words in lines if words]
    reads = [is_reader(*call, tools) for call in calls]
    return any(reads) and all(read or is_companion(*call) for read, call in zip(reads, calls))


def split_words(words):
    """The (name, value) pairs that a simple command assigns, and the words of its call; a loop assigns each value."""
    if len(words) > 2 and words[0].is_plain() and words[0].text == "for" and words[2].text == "in":
        return [(words[1].text, get_shape(word)) for word in words[2:]], []
    assigned = []
    for index, word in enumerate(words):
        match = WORD.ASSIGNMENT.match(word.text)
        # a subscript is arithmetic in bash; in zsh functions[tail]=make makes tail another program
        if not match or "[" in match.group() or set(word.kinds[: match.end()]) != {"u"}:
            return assigned, words[index:]
        value = word.get_tail(len(word.text) - match.end())
        assigned.append((re.match(r"\w+", word.text).group(), get_shape(value)))
    return assigned, []


def get_shape(word):
    """The text of a word, one VALUE in the place of a run of expansions."""
    runs = re.finditer(r"x+|[^x]+", word.kinds)
    return "".join(VALUE if run.group()[0] == "x" else word.text[run.start() : run.end()] for run in runs)


def is_as_written(word):
    """Whether the text shows what the shell makes of a word: no substitution or array, open or HIDDEN, no part of a
    value or value from earlier words, no brace list that can bring an option."""
    if MARK in word.text or any(map(FILLED.fullmatch, word.names)):
        return False
    shape = get_shape(word)
    has_brace = any(char == "{" and kind == "u" for char, kind in zip(word.text, word.kinds))
    can_bring_option = has_brace and shape.lstrip(VALUE).startswith(("-", "{"))
    return not (can_bring_option or PART_OF_VALUE.search(shape) or HIDDEN.search(shape))


def is_harmless(name, value, is_for_call):
    """Whether an assignment brings no option and changes no program that the command starts."""
    if UNSAFE.search(value):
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
    """The shape of an argument behind a MARK, each unquoted glob or brace in it written as LIST."""
    chars = (LIST if kind == "u" and char in "*?[{" else char for char, kind in zip(word.text, word.kinds))
    return MARK + get_shape(Word("".join(chars), word.kinds))


def is_reader(name, arguments, tools):
    if name in FORMS:
        return bool(FORMS[name].fullmatch(arguments)) and not BUILT_OPTION.search(arguments)
    is_listed = name in READERS or (name in tools and name not in COMPANIONS)
    return is_listed and not is_acting(name, arguments)


def is_companion(name, arguments):
    return name in COMPANIONS and not is_acting(name, arguments)


def is_acting(name, arguments):
    return name in ACTS and bool(ACTS[name].search(arguments) or BUILT_OPTION.search(arguments))
