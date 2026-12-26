#!/usr/bin/env python3
"""process_listing.py — names the row of a command that can print environments, or the arguments of processes nobody picked by number.

Reads the command on stdin. Exit 0 → judged: stdout is one name of ROW, empty for a pass, never a part of the command.
Any other exit → no verdict. A heuristic over the text alone: a listing inside a script or a language runtime, a
program name or flags from a variable, an alias and an encoded text pass.
"""

import fnmatch
import os
import re
import sys
from collections import namedtuple
from types import SimpleNamespace

# -I drops the script dir from sys.path → the sibling module is loaded from it explicitly
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from trash_rm import CHARS  # noqa: E402

ROW = SimpleNamespace(
    ENVIRONMENT="process-environment",
    ARGUMENTS="process-arguments",
    DUMP="environment-dump",
    UNREADABLE="unreadable-listing",
)
# TUNE: levels of substitutions and inner shells that are followed; a deeper text counts as unreadable
MAX_DEPTH = 24
# stands for the output of a substitution in a word's text; no command text holds a NUL
MARK = "\0"

SCAN = SimpleNamespace(
    BLANK=re.compile(r"(?:[ \t\r]|\\\n)*(?:#[^\n]*)?"),
    SPACE=re.compile(r"(?:[ \t\r\n]|\\\n|#[^\n]*)*"),
    REDIRECT=re.compile(r"[0-9]*(<<<|<<-?|<>|<&|>&|>>|>\||<(?!\()|>(?!\())|&>>?"),
    SEPARATOR=re.compile(r";;&|;;|;&|\|&|&&|\|\||[;|&\n]"),
    PROCESS=re.compile(r"[<>]\("),
    NO_ARGUMENTS=re.compile(r"\([ \t]*\)"),
    PARENTHESIS=re.compile(r"[()]"),
    RUN=re.compile(r"[^ \t\r\n'\"\\$`();<>|&]+"),
    QUOTED_RUN=re.compile(r'[^"\\$`]+|"'),
    VARIABLE=re.compile(r"\$(?:([A-Za-z_]\w*)|[0-9@*#?$!-])", re.A),
    # zsh flags, the length or indirection sign, the name
    PARAMETER=re.compile(r"\$\{(?:\([^)]*\))?([!#]?)([A-Za-z_]\w*|[0-9]+|[@*#?$!-])?", re.A),
    BACKTICKS=re.compile(r"`([^`\\]*(?:\\.[^`\\]*)*)`", re.S),
    ANSI=re.compile(r"\$'([^'\\]*(?:\\.[^'\\]*)*)'", re.S),
    ARRAY=re.compile(r"[A-Za-z_]\w*(?:\[[^]]*\])?\+?=", re.A),
)
KEYWORDS = frozenset("if then elif else fi while until do done { } ! coproc".split())

WORD = SimpleNamespace(
    ASSIGNMENT=re.compile(r"[A-Za-z_]\w*(?:\[[^]]*\])?\+?=", re.A),
    NUMBER=re.compile(r"[0-9]+"),
    NUMBERS=re.compile(r"[0-9][0-9, ]*"),
    # one name, a positional parameter, the shell itself or its last background process
    ONE_VARIABLE=re.compile(r"\$(?:\w+|[$!])|\$\{\w+\}", re.A),
    CAMEL=re.compile(r"([a-z0-9])([A-Z])"),
    # the names whose value counts as secret, read in upper case with camelCase split
    CLASS=re.compile(
        r"TOKEN(?!IZ)|SECRET|PASSW(?:OR)?D|PASSPHRASE|CREDENTIAL"
        r"|(?:(?<!MON)KEY|PASS)S?[0-9]*(?:_|$)|(?:^|_)(?:PAT|AUTH|DSN|PWD)(?:_|$)"
    ),
    # a working directory, a socket path, a number about such a thing
    HARMLESS=re.compile(
        r"(?:OLD)?PWD|SSH_AUTH_SOCK|.*_(?:COUNT|LIMIT|BUDGET|TOTAL)|(?:.*_)?(?:MAX|MIN|NUM)_(?:.*_)?TOKENS"
    ),
    PROC=re.compile(r"(?:^|[=@])/proc/(self|thread-self|[0-9]+|[^/]*[$*?[{\0][^/]*)/(?:task/[^/]+/)?([^/]+)$"),
    SLASHES=re.compile(r"/(?:\.?/)+"),
)
# loop and counter names of a shell script; an exported secret has a qualifier or stands in upper case
LOCAL_NAMES = frozenset(("key", "keys", "pass"))

PS = SimpleNamespace(
    # the flags of an option word, the first letter that takes a value, the value attached to it
    DASHED=re.compile(r"-([^CGgnOopqstU]*)(.?)(.*)", re.S),
    BARE=re.compile(r"([^OopqtUk]*)(.?)(.*)", re.S),
    # letters that add columns of their own, the command among them
    DASHED_COLUMNS=frozenset("fFjlv"),
    BARE_COLUMNS=frozenset("fjlsuvX"),
    # letters that pick processes by something else than a number
    DASHED_WIDE=frozenset("aAdeNTuUxXCGgst"),
    BARE_WIDE=frozenset("aAegNTxtU"),
    LONG_WIDE=frozenset(("--ppid", "--sid", "--tty", "--user", "--User", "--group", "--Group")),
    LONG_VALUE=frozenset(("--sort", "--cols", "--columns", "--width", "--rows", "--lines")),
    ARGUMENT_FIELD=re.compile(r"(?:^|[\s,])(?:args|command|cmd)(?:$|[\s,=:])|%a"),
)
SEARCH_FLAGS = re.compile(r"-([^dFgGPtuU]*)")

# option letters and long options that take the next word as their value, and the operands ahead of the command
Prefix = namedtuple("Prefix", "letters longs operands", defaults=("", frozenset(), 0))
PREFIXES = {
    "sudo": Prefix(
        "CDghpRrTtUu",
        frozenset(
            "--user --group --host --prompt --close-from --chdir --chroot --role --type --other-user "
            "--command-timeout".split()
        ),
    ),
    "doas": Prefix("Cu"),
    "command": Prefix(),
    "builtin": Prefix(),
    "exec": Prefix("a"),
    "noglob": Prefix(),
    "time": Prefix("fo", frozenset(("--format", "--output"))),
    "nohup": Prefix(),
    "nice": Prefix("n", frozenset(("--adjustment",))),
    "timeout": Prefix("ks", frozenset(("--signal", "--kill-after")), 1),
    "xargs": Prefix(
        "adEIJLnPRSs",
        frozenset("--arg-file --delimiter --max-procs --max-args --max-chars --process-slot-var".split()),
    ),
    "env": Prefix("aCPSu", frozenset(("--unset", "--chdir", "--argv0", "--split-string"))),
    "watch": Prefix("nq", frozenset(("--interval", "--equexit"))),
    "eval": Prefix(),
}
PREFIXES["gtimeout"] = PREFIXES["timeout"]
SPLIT_OPTION = re.compile(r"-[0iv]*S|--split-string")

SHELLS = frozenset(("sh", "bash", "zsh", "dash", "ksh"))
CONTAINER = SimpleNamespace(
    OPTIONS=Prefix(
        "Hclfpns",
        frozenset(
            "--host --context --config --log-level --file --project-name --profile --env-file --project-directory "
            "--ansi --progress --parallel --namespace --kubeconfig --cluster --user --server".split()
        ),
    ),
    # programs that can be started inside, so no shell builtin
    INSIDE=SHELLS | {"ps", "pgrep", "pkill", "env", "printenv"},
)
# programs that take a path as text or list only its name
MENTIONS = frozenset(("echo", "printf", "print", "git", "gh", "ls", "stat", "test", "["))
SEARCHES = frozenset(("grep", "egrep", "fgrep", "zgrep", "rg"))

# a listing program where a command can stand, for a text that no scan can split
NAMED = re.compile(
    r"(?:^|[;&|(){}`\n\"'!]|\b(?:then|do|else|elif|if|while|until|sudo|doas|command|builtin|exec|env|time|nohup|nice"
    r"|timeout|xargs|watch|eval|--)[ \t](?:[^;&|\n]{0,200}[ \t])?)"
    r"[ \t]*(?:[A-Za-z_]\w*=[^\s;&|]*[ \t]+)*[\"'\\]*(?:[^\s;&|()\"'`]*/)?"
    r"(?:(?:ps|pgrep|pkill|printenv|env|launchctl)(?![\w./=-])"
    r"|(?:export|set|declare|typeset|readonly)(?:[ \t]+-[px]+)?[ \t]*(?:$|[;&|)}\n]))",
    re.A,
)

# how deep the text stands in other texts, and whether its programs are Linux ones
Place = namedtuple("Place", "depth is_linux")


class Word:
    """One shell word: its text without quotes, a kind per character, and the variables whose value it prints.

    Kinds: u(nquoted) · q(uoted or escaped) · x (an expansion, or the MARK of a substitution).
    """

    def __init__(self, text="", kinds="", names=()):
        self.text, self.kinds, self.names = text, kinds, list(names)

    def add(self, text, kind):
        self.text += text
        self.kinds += kind * len(text)

    def get_tail(self, start):
        return Word(self.text[start:], self.kinds[start:], self.names)

    def is_plain(self):
        return set(self.kinds) == {"u"}

    def has_expansion(self):
        return "x" in self.kinds


class Command:
    """One simple command: its words, the targets of its redirects, and the texts it reads on stdin."""

    def __init__(self):
        self.words, self.targets, self.bodies = [], [], []


class Scanner:
    """Splits a command text into the simple commands a shell would run, those inside substitutions included."""

    def __init__(self, text, depth, commands=None):
        self.text, self.index, self.depth = text, 0, depth
        self.commands = [] if commands is None else commands
        self.command = Command()
        self.heredocs, self.open_cases = [], 0

    def peek(self, length=1):
        return self.text[self.index : self.index + length]

    def skip(self, pattern):
        self.index = pattern.match(self.text, self.index).end()

    def read_list(self, closer=""):
        """Reads commands up to the closer: an unquoted ) or the end of the text."""
        if self.depth > MAX_DEPTH:
            raise ValueError("nested too deep")
        self.depth += 1
        outer, self.command = self.command, Command()
        self.skip(SCAN.BLANK)
        while self.peek() not in ("", ")"):
            self.read_part()
            self.skip(SCAN.BLANK)
        if self.peek() != closer:
            raise ValueError("unbalanced parenthesis")
        self.index += len(closer)
        self.commands.append(self.command)
        self.command = outer
        self.depth -= 1

    def read_part(self):
        """Reads one redirect, separator, parenthesis or word."""
        redirect = SCAN.REDIRECT.match(self.text, self.index)
        separator = SCAN.SEPARATOR.match(self.text, self.index)
        if redirect:
            self.index = redirect.end()
            self.read_redirect(redirect.group(1) or ">")
        elif separator:
            self.index = separator.end()
            self.end_command(separator.group())
        elif self.peek() == "(":
            self.read_parenthesis()
        else:
            self.read_command_word()

    def end_command(self, separator):
        self.commands.append(self.command)
        self.command = Command()
        if separator == "\n":
            self.read_heredocs()
        elif self.open_cases and separator in (";;", ";&", ";;&"):
            self.read_pattern()

    def read_redirect(self, operator):
        self.skip(SCAN.BLANK)
        start = self.index
        word = self.read_word()
        if operator in ("<<", "<<-"):
            is_literal = bool(set("'\"\\") & set(self.text[start : self.index]))
            self.heredocs.append((self.command, word.text, is_literal, operator == "<<-"))
        elif operator == "<<<":
            self.command.bodies.append(word.text)
        else:
            self.command.targets.append(word)

    def read_heredocs(self):
        """Hands each open here-document to its command; one with a bare delimiter is expanded like quoted text."""
        for command, delimiter, is_literal, has_tabs in self.heredocs:
            lines = []
            while self.index < len(self.text):
                end = self.text.find("\n", self.index)
                end = len(self.text) if end < 0 else end
                line, self.index = self.text[self.index : end], end + 1
                line = line.lstrip("\t") if has_tabs else line
                if line == delimiter:
                    break
                lines.append(line)
            body = Word("\n".join(lines))
            if not is_literal:
                scanner, body = Scanner(body.text, self.depth, self.commands), Word()
                scanner.read_text(body)
            command.bodies.append(body.text)
        self.heredocs = []

    def read_parenthesis(self):
        """Reads the () of a function's name, an arithmetic command or a subshell."""
        no_arguments = SCAN.NO_ARGUMENTS.match(self.text, self.index)
        arithmetic_end = self.get_arithmetic_end(self.index)
        if no_arguments:
            self.index = no_arguments.end()
            self.command = Command()
        elif arithmetic_end:
            self.read_arithmetic(arithmetic_end)
        else:
            self.index += 1
            self.commands.append(self.command)
            self.command = Command()
            self.read_list(")")

    def get_arithmetic_end(self, start):
        """Index behind the )) that closes a (( at start; None where the text there opens subshells instead."""
        if not self.text.startswith("((", start):
            return None
        depth = 0
        for match in SCAN.PARENTHESIS.finditer(self.text, start):
            depth += 1 if match.group() == "(" else -1
            if depth == 1 and match.group() == ")" and self.text.startswith(")", match.end()):
                return match.end() + 1
            if depth == 0:
                return None
        return None

    def read_arithmetic(self, end):
        """Reads up to end; only the expansions in it can run a command."""
        while self.index < end:
            if self.peek() in ("$", "`"):
                self.read_expansion(Word())
            else:
                self.index += 2 if self.peek() == "\\" else 1
        self.index = end

    def read_command_word(self):
        word = self.read_word()
        keyword = word.text if word.is_plain() and not self.command.words else ""
        if keyword in KEYWORDS:
            return
        if keyword == "case":
            self.read_case()
        elif keyword == "esac":
            self.open_cases = max(0, self.open_cases - 1)
        elif keyword == "function":
            self.skip(SCAN.BLANK)
            self.read_word()
        else:
            self.command.words.append(word)
            if keyword == "[[":
                self.read_group("]]")

    def read_case(self):
        for _ in ("subject", "in"):
            self.skip(SCAN.SPACE)
            self.read_word()
        self.open_cases += 1
        self.read_pattern()

    def read_pattern(self):
        """Reads a case pattern up to its ), or the esac that stands in its place."""
        self.skip(SCAN.SPACE)
        self.index += self.peek() == "("
        is_first = True
        while self.peek() != ")":
            if not self.peek():
                raise ValueError("unclosed case")
            word = self.read_word()
            if is_first and word.text == "esac":
                self.open_cases -= 1
                return
            is_first = False
            self.skip(SCAN.SPACE)
            self.index += self.peek() not in ("", ")") and self.peek() in CHARS.OPERATOR
        self.index += 1

    def read_group(self, closer):
        """Reads the words of an array, a glob group or a [[ ]] test: no command stands there but in a substitution."""
        while True:
            self.skip(SCAN.SPACE)
            char = self.peek()
            if not char:
                raise ValueError("unclosed group")
            if char == ")" == closer:
                self.index += 1
                return
            if char == "(":
                self.index += 1
                self.read_group(")")
            elif char in CHARS.OPERATOR and not SCAN.PROCESS.match(self.text, self.index):
                self.index += 1
            elif self.read_word().text == closer:
                return

    def read_word(self):
        word = Word()
        while True:
            char, run = self.peek(), SCAN.RUN.match(self.text, self.index)
            if run:
                word.add(run.group(), "u")
                self.index = run.end()
            elif char in ("'", '"', "\\"):
                self.read_quote(word, char)
            elif char in ("$", "`"):
                self.read_expansion(word)
            elif not self.read_adjacent(word):
                return word

    def read_quote(self, word, char):
        """Adds the text of single or double quotes, or an escaped character, to the word."""
        if char == "'":
            end = self.text.index("'", self.index + 1)
            word.add(self.text[self.index + 1 : end], "q")
            self.index = end + 1
        elif char == '"':
            self.index += 1
            self.read_text(word, '"')
            self.index += 1
        else:
            word.add(self.peek(2)[1:].replace("\n", ""), "q")
            self.index += 2

    def read_adjacent(self, word):
        """Reads a process substitution, an array or a glob group that belongs to the word; False where the word ends."""
        is_process = bool(SCAN.PROCESS.match(self.text, self.index))
        is_group = self.peek() == "(" and word.text != ""
        is_function = self.peek(2) == "()" and not SCAN.ARRAY.fullmatch(word.text)
        if not is_process and (not is_group or is_function):
            return False
        self.index += 2 if is_process else 1
        # zsh: =(command) is a process substitution
        if is_process or word.text == "=":
            self.read_list(")")
        else:
            self.read_group(")")
        word.add(MARK, "x")
        return True

    def read_text(self, word, closer=""):
        """Adds the text of double quotes, or of a here-document, to the word up to the closer."""
        while self.peek() != closer:
            char = self.peek()
            if not char:
                raise ValueError("unclosed quote")
            if char == "\\":
                escaped = self.peek(2)[1:]
                is_escape = escaped in ("$", "`", '"', "\\", "\n")
                word.add(escaped.replace("\n", "") if is_escape else "\\" + escaped, "q")
                self.index += 2
            elif char in ("$", "`"):
                self.read_expansion(word, is_quoted=True)
            else:
                run = SCAN.QUOTED_RUN.match(self.text, self.index)
                word.add(run.group(), "q")
                self.index = run.end()

    def read_expansion(self, word, is_quoted=False):
        """Reads what a $ or a backtick opens: the word keeps a variable as written, a substitution as a MARK."""
        variable = SCAN.VARIABLE.match(self.text, self.index)
        arithmetic_end = self.get_arithmetic_end(self.index + 1) if self.peek() == "$" else None
        if self.peek() == "`":
            self.read_backticks(word)
        elif arithmetic_end:
            self.read_arithmetic_value(word, arithmetic_end)
        elif self.peek(2) == "$(":
            self.index += 2
            self.read_list(")")
            word.add(MARK, "x")
        elif self.peek(2) == "${":
            self.read_parameter(word, is_quoted)
        elif variable:
            self.read_variable(word, variable)
        elif not is_quoted and self.peek(2) == "$'":
            self.read_ansi(word)
        else:
            self.read_dollar(word, is_quoted)

    def read_variable(self, word, variable):
        word.add(variable.group(), "x")
        word.names.extend(filter(None, variable.groups()))
        self.index = variable.end()

    def read_arithmetic_value(self, word, end):
        self.index += 1
        self.read_arithmetic(end)
        word.add(MARK, "x")

    def read_dollar(self, word, is_quoted):
        """A $ that opens nothing is text; the one of $"…" is dropped."""
        if is_quoted or self.peek(2) != '$"':
            word.add("$", "q")
        self.index += 1

    def read_backticks(self, word):
        match = SCAN.BACKTICKS.match(self.text, self.index)
        if not match:
            raise ValueError("unclosed backtick")
        inner = re.sub(r"\\([`$\\])", r"\1", match.group(1))
        Scanner(inner, self.depth, self.commands).read_list()
        self.index = match.end()
        word.add(MARK, "x")

    def read_ansi(self, word):
        match = SCAN.ANSI.match(self.text, self.index)
        if not match:
            raise ValueError("unclosed quote")
        breaks = {"n": "\n", "t": "\t"}
        word.add(re.sub(r"\\(.)", lambda m: breaks.get(m[1], m[1]), match.group(1), flags=re.S), "q")
        self.index = match.end()

    def read_parameter(self, word, is_quoted):
        """Reads a ${…}; one that is more than a name leaves a MARK and the names whose value it can print."""
        start, head = self.index, SCAN.PARAMETER.match(self.text, self.index)
        self.index = head.end()
        inner = Word()
        # ${#name}, ${name+text} and ${name:+text} do not print the value
        if head.group(2) and head.group(1) != "#" and self.peek() != "+" and self.peek(2) != ":+":
            inner.names.append(head.group(2))
        while self.peek() != "}":
            self.read_parameter_part(inner, is_quoted)
        self.index += 1
        source = self.text[start : self.index]
        is_name = WORD.ONE_VARIABLE.fullmatch(source)
        word.add(source if is_name else MARK + "".join("${%s:-}" % name for name in inner.names), "x")
        word.names.extend(inner.names)

    def read_parameter_part(self, inner, is_quoted):
        char = self.peek()
        if not char:
            raise ValueError("unclosed parameter")
        if char in ("$", "`"):
            self.read_expansion(inner, is_quoted)
        elif char == '"':
            self.index += 1
            self.read_text(inner, '"')
            self.index += 1
        elif char == "'" and not is_quoted:
            self.index = self.text.index("'", self.index + 1) + 1
        else:
            self.index += 2 if char == "\\" else 1


# the words behind a program's name, with what the program reads and where it stands
Call = namedtuple("Call", "program words bodies place")


def get_row(text, place):
    """The row of a command text, empty for a pass."""
    try:
        scanner = Scanner(text, place.depth)
        scanner.read_list()
        rows = (
            get_path_row(command) or get_program_row(command.words, command.bodies, place)
            for command in scanner.commands
        )
        return next(filter(None, rows), "")
    except (ValueError, RecursionError):
        return ROW.UNREADABLE if NAMED.search(text) else ""


def get_inner_row(text, place):
    """The row of a text that a program of the command runs as a command of its own."""
    return get_row(text, place._replace(depth=place.depth + 1))


def get_path_row(command):
    """The row of a command that reads a process's environment, or many processes' arguments, below /proc."""
    words, program = command.words, get_program(command.words[0]) if command.words else ""
    if program in MENTIONS or program == "[[":
        words = []
    elif program in SEARCHES:
        pattern = next((word for word in words[1:] if not word.text.startswith("-")), None)
        words = [word for word in words if word is not pattern]
    for word in words + command.targets:
        match = WORD.PROC.search(WORD.SLASHES.sub("/", word.text))
        if match and fnmatch.fnmatchcase("environ", match.group(2)):
            return ROW.DUMP
        if match and fnmatch.fnmatchcase("cmdline", match.group(2)) and is_many(match.group(1)):
            return ROW.ARGUMENTS
    return ""


def is_many(folder):
    """Whether a folder below /proc stands for more than one process: anything but a name, a number or one variable."""
    return not (folder.replace("-", "").isalnum() or WORD.ONE_VARIABLE.fullmatch(folder))


def get_program(word):
    return word.text.rsplit("/", 1)[-1]


def get_program_row(words, bodies, place):
    """The row of one simple command, judged by the program that stands behind its assignments and keywords."""
    index = 0
    while index < len(words) and (WORD.ASSIGNMENT.match(words[index].text) or words[index].text in KEYWORDS):
        index += 1
    if index == len(words):
        return ""
    program = get_program(words[index])
    judge = JUDGES.get(program)
    return judge(Call(program, words[index + 1 :], bodies, place)) if judge else ""


def get_operands(words, prefix):
    """The words behind a program's own options and the values of those options."""
    index = 0
    while index < len(words) and words[index].text.startswith("-"):
        option = words[index].text
        index += 1
        if option == "--":
            break
        value = re.search("[%s]" % prefix.letters, option[1:]) if prefix.letters else None
        is_apart = option in prefix.longs if option.startswith("--") else value and value.end() == len(option) - 1
        index += bool(is_apart)
    return words[index:]


def get_prefix_row(call):
    """A program that runs the command behind its own options and operands."""
    prefix = PREFIXES[call.program]
    if call.program == "command" and call.words and re.match(r"-p*[vV]", call.words[0].text):
        return ""
    return get_program_row(get_operands(call.words, prefix)[prefix.operands :], call.bodies, call.place)


def get_text_row(call):
    """A program that joins its words to a command text of its own."""
    words = get_operands(call.words, PREFIXES[call.program])
    return get_inner_row(" ".join(word.text for word in words), call.place)


def get_env_row(call):
    words = get_operands(call.words, PREFIXES["env"])
    options = call.words[: len(call.words) - len(words)]
    if any(SPLIT_OPTION.match(option.text) for option in options):
        return ROW.UNREADABLE
    while words and WORD.ASSIGNMENT.match(words[0].text):
        words = words[1:]
    return get_program_row(words, call.bodies, call.place) if words else ROW.DUMP


def get_run_form_row(call):
    """scripts/ga-wait.sh run [options] <lock> -- <command>"""
    texts = [word.text for word in call.words]
    if texts[:1] != ["run"] or "--" not in texts:
        return ""
    return get_program_row(call.words[texts.index("--") + 1 :], call.bodies, call.place)


def get_shell_row(call):
    """A shell: the text behind -c, else the script it is given, else what it reads on stdin."""
    flags, index = "", 0
    while index < len(call.words) and call.words[index].text[:1] in ("-", "+"):
        option = call.words[index].text
        is_long = option.startswith("--")
        flags += "" if is_long else option
        index += 2 if option in ("--rcfile", "--init-file") or (not is_long and option[-1] in "oO") else 1
        if option == "--":
            break
    words = call.words[index:]
    if "c" in flags:
        return get_inner_row(words[0].text, call.place) if words else ""
    if words and "s" not in flags:
        return get_program_row(words, call.bodies, call.place)
    return next(filter(None, (get_inner_row(body, call.place) for body in call.bodies)), "")


def get_container_row(call):
    """A container program: what it prints of a container, or the listing it starts inside one."""
    words = get_operands(call.words, CONTAINER.OPTIONS)
    group = "compose" if call.program == "docker-compose" else ""
    if not group and words and words[0].text in ("container", "compose"):
        group, words = words[0].text, get_operands(words[1:], CONTAINER.OPTIONS)
    verb = words[0].text if words else ""
    if verb == "inspect" or (group == "compose" and verb == "config"):
        return ROW.DUMP
    if verb not in ("exec", "run"):
        return ""
    start = next((i for i, word in enumerate(words) if get_program(word) in CONTAINER.INSIDE), len(words))
    return get_program_row(words[start:], call.bodies, call.place._replace(is_linux=True))


def is_class_name(name):
    if name in LOCAL_NAMES:
        return False
    name = WORD.CAMEL.sub(r"\1_\2", name).upper()
    return bool(WORD.CLASS.search(name)) and not WORD.HARMLESS.fullmatch(name)


def get_names_row(words):
    """The row of variables named to a program that prints their values."""
    if any(is_class_name(word.text) for word in words):
        return ROW.DUMP
    return ROW.UNREADABLE if any(word.has_expansion() for word in words) else ""


def get_printenv_row(call):
    names = [word for word in call.words if not word.text.startswith("-")]
    return get_names_row(names) if names else ROW.DUMP


def get_echo_row(call):
    return ROW.DUMP if any(is_class_name(name) for word in call.words for name in word.names) else ""


def get_declaration_row(call):
    """export, declare, typeset and readonly: without a name they print every variable, with -p the named ones."""
    options = "".join(word.text for word in call.words if word.text[:1] in ("-", "+"))
    names = [word for word in call.words if word.text[:1] not in ("-", "+")]
    if call.program != "export" and set("fF") & set(options):
        return ""
    if not names or (call.program == "export" and "p" in options):
        return ROW.DUMP
    is_printed = call.program != "export" and set("px") & set(options)
    return get_names_row([name for name in names if "=" not in name.text]) if is_printed else ""


def get_set_row(call):
    return "" if call.words else ROW.DUMP


def get_launchctl_row(call):
    verb = call.words[0].text if call.words else ""
    if verb == "getenv":
        return get_names_row(call.words[1:])
    return ROW.DUMP if verb in ("print", "procinfo", "export") else ""


def get_systemctl_row(call):
    return ROW.DUMP if any(word.text == "show-environment" for word in call.words) else ""


def get_search_row(call):
    """pgrep and pkill: -l with -f prints full command lines, on macOS environments too; pgrep -a does on Linux."""
    flags, longs = "", []
    for word in call.words:
        if word.text == "--":
            break
        if word.text.startswith("--"):
            longs.append(word.text.split("=")[0])
        elif word.text.startswith("-"):
            flags += SEARCH_FLAGS.match(word.text).group(1)
    if ("l" in flags or has_long(longs, "--list-name")) and ("f" in flags or has_long(longs, "--full")):
        return ROW.ENVIRONMENT
    if has_long(longs, "--list-full") or (call.program == "pgrep" and call.place.is_linux and "a" in flags):
        return ROW.ARGUMENTS
    return ROW.UNREADABLE if set("$" + MARK) & set(flags) else ""


def has_long(options, name):
    """Whether a long option is given, a shortened spelling included."""
    return any(len(option) > 2 and name.startswith(option) for option in options)


class PsForm:
    """What the words of a ps call ask for."""

    def __init__(self, words):
        self.fields, self.picks = [], []
        self.has_environment = self.has_columns = self.is_wide = self.is_unsure = False
        rest = iter(words)
        for word in rest:
            if word.text.startswith("--"):
                self.set_long(word, rest)
            elif WORD.NUMBERS.fullmatch(word.text) or is_one_variable(word):
                self.picks.append(word)
            elif word.text.startswith("-"):
                self.set_dashed(word, rest)
            else:
                self.set_bare(word, rest)

    def set_dashed(self, word, rest):
        flags, letter, value = PS.DASHED.match(word.text).groups()
        # Linux reads a bundle with x as dashless letters, where e shows the environment
        self.has_environment |= "E" in flags or {"x", "e"} <= set(flags)
        if set("$" + MARK) & set(flags):
            self.is_unsure = True
            return
        # u takes a user when it ends the bundle, and stands for columns inside one
        self.has_columns |= bool(PS.DASHED_COLUMNS & set(flags)) or "u" in flags[:-1]
        self.is_wide |= bool(PS.DASHED_WIDE & set(flags + letter))
        if letter:
            self.set_value(letter, word.get_tail(len(word.text) - len(value)) if value else next(rest, None))
        elif flags[-1:] == "u":
            next(rest, None)

    def set_bare(self, word, rest):
        if word.has_expansion():
            self.is_unsure = True
            return
        flags, letter, value = PS.BARE.match(word.text).groups()
        self.has_environment |= bool({"e", "E"} & set(flags))
        self.has_columns |= bool(PS.BARE_COLUMNS & set(flags))
        self.is_wide |= bool(PS.BARE_WIDE & set(flags + letter))
        if letter:
            self.set_value(letter, word.get_tail(len(word.text) - len(value)) if value else next(rest, None))

    def set_long(self, word, rest):
        name, sign, value = word.text.partition("=")
        is_known = name in ("--pid", "--quick-pid", "--format") or name in PS.LONG_WIDE | PS.LONG_VALUE
        value_word = word.get_tail(len(word.text) - len(value)) if sign else next(rest, None) if is_known else None
        self.is_wide |= name in PS.LONG_WIDE or name == "--deselect"
        if name in ("--pid", "--quick-pid", "--format"):
            self.set_value("o" if name == "--format" else "p", value_word)

    def set_value(self, letter, value):
        self.has_columns |= letter == "O"
        if value and letter in "oO":
            self.fields.append(value)
        elif value and letter in "pq":
            self.picks.append(value)

    def is_one_process(self):
        if self.is_wide or len(self.picks) != 1:
            return False
        return bool(WORD.NUMBER.fullmatch(self.picks[0].text)) or is_one_variable(self.picks[0])


def is_one_variable(word):
    return set(word.kinds) == {"x"} and bool(WORD.ONE_VARIABLE.fullmatch(word.text))


def get_ps_row(call):
    """ps without a chosen field list counts as one with arguments: its default columns hold them on macOS."""
    form = PsForm(call.words)
    if form.has_environment:
        return ROW.ENVIRONMENT
    is_one = form.is_one_process()
    has_arguments = not form.fields or form.has_columns
    if not is_one and (has_arguments or any(PS.ARGUMENT_FIELD.search(field.text) for field in form.fields)):
        return ROW.UNREADABLE if form.is_unsure and not form.has_columns else ROW.ARGUMENTS
    is_unsure = form.is_unsure or (not is_one and any(field.has_expansion() for field in form.fields))
    return ROW.UNREADABLE if is_unsure else ""


JUDGES = {
    **dict.fromkeys(PREFIXES, get_prefix_row),
    **dict.fromkeys(("watch", "eval"), get_text_row),
    "env": get_env_row,
    **dict.fromkeys(("ga-wait.sh", "ga-wait"), get_run_form_row),
    **dict.fromkeys(SHELLS, get_shell_row),
    **dict.fromkeys(("docker", "podman", "docker-compose", "kubectl"), get_container_row),
    "printenv": get_printenv_row,
    **dict.fromkeys(("echo", "printf", "print"), get_echo_row),
    **dict.fromkeys(("export", "declare", "typeset", "readonly"), get_declaration_row),
    "set": get_set_row,
    "launchctl": get_launchctl_row,
    "systemctl": get_systemctl_row,
    **dict.fromkeys(("pgrep", "pkill"), get_search_row),
    "ps": get_ps_row,
}


def main():
    try:
        text = sys.stdin.buffer.read().decode("utf-8", "surrogateescape").replace(MARK, "")
        sys.stdout.write(get_row(text, Place(0, sys.platform != "darwin")))
    except Exception:  # no traceback: it could carry a part of the command
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
