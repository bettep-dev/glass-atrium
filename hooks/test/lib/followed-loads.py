"""Lists what a shell file of the install rests on, itself included: one path below the install's root on each line.

Usage: followed-loads.py <root> loads|runs <first file> [<file>:<program> ...]
  loads: every file that `source` or `.` names, directly or through another file
  runs:  also every program whose path a file holds, whatever it does with it; a path that is only printed is left out
         by a <file>:<program> pair
The code is read, never run. Exit 1 with one reason a line on stderr when a load or a run has no name that can be told,
or names no file of the tree; under `runs` also for a program that is no shell file and for one below monitor/.
Not seen: a load in a text the code puts together (eval, a shell's -c), a program that a variable alone names where a
command starts, one without an extension that no interpreter is given, and a load by a bare word inside a "$( )".
"""

import os
import re
import sys

HERE, ROOT = "@HERE@", "@ROOT@"
OWN_FOLDER = re.compile(r'\$\{BASH_SOURCE(?:\[0\])?%/\*\}|\$\(dirname (?:-- )?"\$\{BASH_SOURCE\[0\]\}"\)')
# the two names the code has for the folder the install stands in, and the call by which a library looks it up
ROOT_NAMES = {"GA_DIR", "GA_ROOT"}
ROOT_LOOKUP = "$(_hook_utils_ga_root)"

WORD = r"""(?:"[^"]*"|'[^']*'|\\.|[^\s;&|()<>"'`])+"""
KEYWORD = r"\b(?:then|do|else|if|elif|while|until|time|eval|exec|builtin|command)\b"
LOAD = re.compile(rf"""(?:^|[;&|({{!"'`]|{KEYWORD})\s*(source|\.)[ \t]+({WORD})""")
# jq's own dot, with the words that may follow it there
JQ_WORDS = {"as", "end", "and", "or", "then", "else", "//", "+", "-", "*", "/", "%", "==", "!="}
INTERPRETER = re.compile(
    rf"(?:^|[\s/;&|(])(?:bash|sh|zsh|dash|ksh|python3?|node|perl|ruby|osascript)((?:[ \t]+-[^\s;&|()]+)*)[ \t]+({WORD})"
)
TEXT_OPTION = re.compile(r"\s-[a-zA-Z]*[ce](?:\s|$)")
PROGRAM = re.compile(r"[\w./@%{}$~-]+\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|pl|rb|awk)(?![\w-])")
EXPANSION = re.compile(r"\$\{(\w+)(?::?-([^${}]*))?\}|\$(\w+)")
# how a printed or a home-based path begins ahead of the install's own folders
INSTALL = re.compile(r"^.*(?:%s|\.glass-atrium)\}?(?=/)")
FUNCTION = re.compile(r"^\s*[\w:-]+\s*\(\)\s*[{(]")
DIRECTIVE = re.compile(r"^\s*# shellcheck .*\bsource=(\S+)")
SHELL_FILE = re.compile(r"^#!.*\b(?:ba|z|da|k)?sh\b")


class Unnamed(Exception):
    """A load or a run whose file cannot be told from the code."""


class ShellFile:
    def __init__(self, root, path):
        self.root, self.path = root, path
        with open(os.path.join(root, path), encoding="utf-8") as source:
            self.raw = source.read().split("\n")
        self.lines = self.get_statements()

    def get_statements(self):
        """The lines without comments, a continued one whole on its first line."""
        lines = ["" if line.lstrip().startswith("#") else get_placed(line) for line in self.raw]
        for index in range(len(lines) - 2, -1, -1):
            if lines[index].endswith("\\"):
                lines[index] = lines[index][:-1] + " " + lines[index + 1]
                lines[index + 1] = ""
        return lines

    def get_values(self, name, index):
        """What the code gives a variable: in the function around the line, else anywhere in the file."""
        if name in ROOT_NAMES:
            return [ROOT]
        heads = [at for at in range(index + 1) if FUNCTION.match(self.lines[at])]
        nearby = self.lines[heads[-1] if heads else 0 : index + 1]
        return self.get_assigned(name, nearby) or self.get_assigned(name, self.lines)

    @staticmethod
    def get_assigned(name, lines):
        values = []
        for line in lines:
            values += re.findall(rf"(?:^|[\s;(]){name}=({WORD})", line)
            for names in re.findall(rf"\bfor {name} in ([^;]*)", line):
                values += re.findall(WORD, names)
        return [get_bare(value) for value in values]

    def expand(self, word, index, depth=0):
        """Every reading of a word, its variables replaced by what the code gives them."""
        match = EXPANSION.search(word)
        if not match:
            return [word]
        name, default = match[1] or match[3], match[2]
        values = self.get_values(name, index)
        # the root's own default says the same folder in other words
        if default is not None and name not in ROOT_NAMES and (default or not values):
            values.append(default)
        if not values or depth > 9:
            raise Unnamed(word)
        readings = []
        for value in values:
            readings += self.expand(word[: match.start()] + value + word[match.end() :], index, depth + 1)
        return readings

    def get_path(self, reading):
        """The path below the root that a reading names; it has to start in the file's own folder or in the root."""
        for start, folder in ((HERE, os.path.dirname(self.path)), (ROOT, "")):
            if reading.startswith(start + "/") and not re.search(r"[$`*?@]", reading[len(start) :]):
                return os.path.normpath(os.path.join(folder, reading[len(start) + 1 :]))
        raise Unnamed(reading)

    def get_named(self, word, index):
        """The files a load or an interpreter is given; a source= line names one that no assignment does."""
        try:
            return [self.get_path(reading) for reading in self.expand(get_bare(word), index)]
        except Unnamed:
            stated = DIRECTIVE.match(self.raw[index - 1]) if index else None
            if not stated or stated[1] == "/dev/null":
                raise
            name = re.sub(r"^SCRIPTDIR/", "", stated[1])
            beside = os.path.normpath(os.path.join(os.path.dirname(self.path), name))
            return [beside if os.path.isfile(os.path.join(self.root, beside)) else os.path.normpath(name)]

    def get_program(self, text, index):
        """The program a path in the code names; one that starts with a plain folder counts from the root."""
        text = INSTALL.sub(ROOT, text[max(text.rfind(HERE), 0) :].lstrip("-"))
        if re.match(r"\w[\w./-]*$", text):
            text = f"{ROOT}/{text}"
        return [self.get_path(reading) for reading in self.expand(text, index)]

    def get_loads(self):
        for index, line in enumerate(self.lines):
            for match in LOAD.finditer(line):
                command, word = match.groups()
                # a plain word behind an open quote is a sentence about a source
                is_prose = word.isalpha() and line[: match.start(1)].count('"') % 2 == 1
                if not (is_prose if command == "source" else word in JQ_WORDS):
                    yield index, word, self.get_named

    def get_runs(self):
        for index, line in enumerate(self.lines):
            for options, word in INTERPRETER.findall(line):
                if not TEXT_OPTION.search(options) and re.search(r"^[^-].*[$/@]|^\$", get_bare(word)):
                    yield index, word, self.get_named
            for text in PROGRAM.findall(line):
                yield index, text, self.get_program


def get_placed(line):
    """The line with the code's own ways to say the file's folder and the root in one spelling each."""
    return OWN_FOLDER.sub(HERE, line).replace(ROOT_LOOKUP, ROOT)


def get_bare(word):
    return re.sub(r"[\"'\\]", "", word)


def get_reason(root, path, is_running):
    if is_running and path.split("/")[0] == "monitor":
        return "reaches into monitor/"
    if not os.path.isfile(os.path.join(root, path)):
        return "names no file of the install"
    with open(os.path.join(root, path), encoding="utf-8", errors="replace") as source:
        first = source.readline()
    if is_running and not path.endswith((".sh", ".bash")) and not SHELL_FILE.match(first):
        return "is no shell file, so what it rests on cannot be followed"
    return ""


def get_followed(root, first, is_running, printed):
    """Returns the files found and the reasons that end the following."""
    followed, waiting, reasons = {first}, [first], []
    while waiting:
        file = ShellFile(root, waiting.pop())
        uses = list(file.get_loads()) + (list(file.get_runs()) if is_running else [])
        for index, word, get_paths in uses:
            place = f"{file.path}:{index + 1}: {word}"
            try:
                paths = get_paths(word, index)
            except Unnamed:
                reasons.append(f"{place}: has no name that can be told from the code")
                continue
            for path in paths:
                if path in followed or f"{file.path}:{path}" in printed:
                    continue
                reason = get_reason(root, path, is_running)
                if reason:
                    reasons.append(f"{place}: {path} {reason}")
                    continue
                followed.add(path)
                waiting.append(path)
    return followed, reasons


def main():
    root, mode, first, *printed = sys.argv[1:]
    followed, reasons = get_followed(root, first, mode == "runs", set(printed))
    print("\n".join(sorted(followed)))
    if reasons:
        sys.exit("\n".join(reasons))


main()
