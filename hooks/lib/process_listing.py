#!/usr/bin/env python3
"""process_listing.py — names the row of a command that can print environments, or the arguments of processes nobody picked by number.

Reads the command on stdin. Exit 0 → judged: stdout is one name of ROW, empty for a pass, never a part of the command; a
command that takes longer than JUDGE_SECS is unreadable. Any other exit → no verdict.
A heuristic over the text alone, so these pass:
- a program without a rule of its own, container programs included, and a verb that the rule of its program does
  not name (docker top)
- a program name or flags from a variable or a glob, an alias, an encoded text
- a listing inside a script, a language runtime or a program's own language (awk ENVIRON, jq env, osascript)
- a program behind a starter that PREFIXES does not hold, unless a shell or the starter itself gets it as a text
  (get_started), and the text of a trap
- a text that a shell, eval or source gets from a pipe or a substitution, a text that zsh expands twice by its
  flag e, and options that xargs adds from its input
- a substitution in braces instead of parentheses, and the zsh process substitution =(…) inside a ${…}
- the value of a secret-named variable in a here-string or here-document, in the trace of set -x, by an indirect
  name, or behind the options -f and -F of a declaration
- the variables that local prints
- a secret-named variable printed at or behind a place that the judge cannot read (a case branch ended by the zsh ;|)
- a relative read behind a change into a process's folder, and a recursive read of that folder
Refused although it prints no value: a test inside another expansion of whether a secret-named variable is set.

With the argument shell-lines it names no row: stdout is the lines that the command hands to a shell, those inside such
a line included, each with an empty line behind it. A variable's name behind that argument leaves out the lines whose
shell is given a value for it.
Exit 0 → each of these texts was read to its end. 65 → one of them cannot be split, and what stands behind that place is
not read. Any other → it failed or ran out of time. stdout holds the lines read until then.
"""

import fnmatch
import itertools
import os
import re
import signal
import sys
from collections import Counter, namedtuple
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
# the argument that asks for the lines and not for a row; TUNE: the seconds their reading may take; the exit status where a
# text cannot be split
SHELL_LINES = SimpleNamespace(ARGUMENT="shell-lines", SECS=10, UNSPLIT=65)
# TUNE: the seconds the row of a command may take, a slower one counts as unreadable; fewer than LISTING_JUDGE_SECS of
# block-dangerous-commands.sh, past which the guard has no answer and lets pass what names no listing program
JUDGE_SECS = 5
# TUNE: levels of substitutions and inner shells that are followed; a deeper text counts as unreadable
MAX_DEPTH = 24
# stands for the output of a substitution in a word's text; no command text holds a NUL
MARK = "\0"

SCAN = SimpleNamespace(
    BLANK=re.compile(r"(?:[ \t\r]|\\\n)*(?:#[^\n]*)?"),
    # a comment starts behind a blank, a ( or a separator; inside a pattern no # starts one
    SPACE=re.compile(r"(?:[ \t\r\n]|\\\n|(?<![^\s(;&])#[^\n]*)*"),
    PATTERN_SPACE=re.compile(r"(?:[ \t\r\n]|\\\n)*"),
    REDIRECT=re.compile(r"[0-9]*(<<<|<<-?|<>|<&|>&|>>|>\||<(?!\()|>(?!\())|&>>?"),
    SEPARATOR=re.compile(r";;&|;;|;&|\|&|&&|\|\||[;|&\n]"),
    PROCESS=re.compile(r"[<>]\("),
    NO_ARGUMENTS=re.compile(r"\([ \t]*\)"),
    PARENTHESIS=re.compile(r"[()]"),
    RUN=re.compile(r"[^ \t\r\n'\"\\$`();<>|&]+"),
    QUOTED_RUN=re.compile(r'[^"\\$`]+|"'),
    # zsh takes = ~ ^ ahead of a name, and flags in parentheses ahead of those
    VARIABLE=re.compile(r"\$(?:[=~^]*([A-Za-z_]\w*)|[0-9@*#?$!-])", re.A),
    # the flags, a ) in the text of one included; the length or indirection sign; the name
    # a $ ahead of (, { or a name is no name: it opens an expansion inside this one
    PARAMETER=re.compile(
        r"\$\{(?:\([^)]*\)(?:[^\w$`\"'\\(){}]*\))*)?[=~^]*([!#]?)([A-Za-z_]\w*|[0-9]+|[@*#?!-]|\$(?![\w({]))?", re.A
    ),
    # the name of a variable whose value a text uses
    USED_NAME=re.compile(r"\$(?:\{(?:\([^)]*\))?)?[=~^!]*([A-Za-z_]\w*)", re.A),
    BACKTICKS=re.compile(r"`([^`\\]*(?:\\.[^`\\]*)*)`", re.S),
    ANSI=re.compile(r"\$'([^'\\]*(?:\\.[^'\\]*)*)'", re.S),
)
KEYWORDS = frozenset("if then elif else fi while until do done { } ! coproc".split())
# heads that a do can follow at once: for name, select name, repeat count
LOOPS = frozenset(("for", "select", "repeat"))

WORD = SimpleNamespace(
    ASSIGNMENT=re.compile(r"[A-Za-z_]\w*(?:\[[^]]*\])?\+?=", re.A),
    NUMBER=re.compile(r"[0-9]+"),
    NUMBERS=re.compile(r"[0-9][0-9, ]*"),
    # an option word of declare or typeset that sets no attribute, so the named variables are printed
    NO_ATTRIBUTE=re.compile(r"-m*|--|\+"),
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
    # from here on a file's name can be any: a brace list, a bracket, an expansion
    ANY_NAME=re.compile(r"[\[{$\0].*", re.S),
    SLASHES=re.compile(r"/(?:\.?/)+"),
)
# loop and counter names of a shell script; an exported secret has a qualifier or stands in upper case
LOCAL_NAMES = frozenset(("key", "keys", "pass"))

PS = SimpleNamespace(
    # the flags of an option word, the first letter that takes a value, the value attached to it
    DASHED=re.compile(r"-([^CGgnOopqstU]*)(.?)(.*)", re.S),
    BARE=re.compile(r"([^OopqtUk]*)(.?)(.*)", re.S),
    # letters that add columns of their own, the command among them
    COLUMNS=SimpleNamespace(DASHED=frozenset("fFjlv"), BARE=frozenset("fjlsuvX")),
    # options that pick processes by something else than a number
    WIDE=SimpleNamespace(
        DASHED=frozenset("aAdeNTuUxXCGgst"),
        BARE=frozenset("aAegNTxtU"),
        LONG=frozenset(("--ppid", "--sid", "--tty", "--user", "--User", "--group", "--Group")),
    ),
    # the short letter of a long option whose value counts
    LONG_LETTERS={"--pid": "p", "--quick-pid": "p", "--format": "o"},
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
    "repeat": Prefix(operands=1),
}
PREFIXES["gtimeout"] = PREFIXES["timeout"]
SPLIT_OPTION = re.compile(r"(?:-[0iv]*S|--split-string)=*(.*)", re.S)

SHELLS = frozenset(("sh", "bash", "zsh", "dash", "ksh"))
# programs that run a text of their call in a shell
TEXT = SimpleNamespace(
    # their operands, joined
    JOINING=frozenset(("watch", "eval")),
    # the words behind the host, joined; the options that take a value
    REMOTE="ssh",
    REMOTE_OPTIONS=Prefix("BbcDEeFIiJLlmOopQRSWw"),
    # the value of an option
    OPTION_PROGRAMS=frozenset(("su", "runuser", "flock", "script")),
    OPTION=re.compile(r"(?:-[A-Za-z]*?c|--(?:session-)?c[a-z]*(?:=|$))(.*)", re.S),
)
# only a command that names one of them hands a text to a shell; hook-utils.sh → HOOK_LINE_STARTERS holds the same names
LINE_STARTERS = SHELLS | TEXT.JOINING | TEXT.OPTION_PROGRAMS | {TEXT.REMOTE, "env"}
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
    # the option of a shell that brings its command text
    SHELL_TEXT=re.compile(r"-[A-Za-z]*c"),
)
# programs that take a path as text or list only its name
MENTIONS = frozenset(("echo", "printf", "print", "git", "gh", "ls", "stat", "test", "["))
GREP = SimpleNamespace(
    PROGRAMS=frozenset(("grep", "egrep", "fgrep", "zgrep", "rg")),
    # an option that brings the pattern or a file of patterns, and one whose pattern is the next word
    PATTERN=re.compile(r"-(?!-)[^ef]*[ef]|--(?:reg(?:e|ex|exp)?|file)(?:=|$)"),
    PATTERN_APART=re.compile(r"-(?!-)[^ef]*e|--reg(?:e|ex|exp)?"),
)

# how deep the text stands in other texts, and whether its programs are Linux ones
Place = namedtuple("Place", "depth is_linux")


class Word:
    """One shell word: its text without quotes, a kind per character, and the variables whose value it prints.

    Kinds: u(nquoted) · q(uoted or escaped) · x (an expansion, or the MARK of a substitution).
    """

    def __init__(self, text="", kinds=""):
        self.text, self.kinds, self.names = text, kinds, []

    def add(self, text, kind):
        self.text += text
        self.kinds += kind * len(text)

    def get_tail(self, length):
        start = len(self.text) - length
        return Word(self.text[start:], self.kinds[start:])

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
        # whether get_commands read the text to its end
        self.is_whole = True
        self.heredocs, self.open_cases = [], 0
        # index behind the opening of a process substitution → its is_cut_off
        self.cut_offs = {}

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

    def end_command(self, separator=""):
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
            self.end_command()
        else:
            self.index += 1
            self.end_command()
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
        """Reads a word of a command, or a keyword; zsh takes a brace, and both shells some do, without a separator."""
        word = self.read_word()
        keyword = word.text if word.is_plain() else ""
        if keyword in ("{", "}") or (keyword == "do" and self.is_loop_head()):
            self.end_command()
        elif self.command.words:
            self.command.words.append(word)
        elif keyword not in KEYWORDS:
            self.read_first_word(word, keyword)

    def is_loop_head(self):
        words = self.command.words
        return len(words) == 2 and words[0].text in LOOPS

    def read_first_word(self, word, keyword):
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
                self.read_group("]]", SCAN.SPACE)
                self.end_command()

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

    def read_group(self, closer, space=SCAN.PATTERN_SPACE):
        """Reads the words of an array, a [[ ]] test or a pattern's group: only a substitution there runs a command."""
        while True:
            self.skip(space)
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
        """Reads a process substitution, an array or a glob group of the word; False where the word ends."""
        is_process = bool(SCAN.PROCESS.match(self.text, self.index))
        is_array = bool(WORD.ASSIGNMENT.fullmatch(word.text))
        is_group = self.peek() == "(" and word.text != ""
        is_function = self.peek(2) == "()" and not is_array
        if not is_process and (not is_group or is_function):
            return False
        self.index += 2 if is_process else 1
        # zsh: =(command) is a process substitution
        if is_process or word.text == "=":
            self.read_list(")")
        else:
            self.read_group(")", SCAN.SPACE if is_array else SCAN.PATTERN_SPACE)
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
        # the value is an expansion itself: what its command is given can come back in its output
        if self.text[head.end()] == "$":
            inner.names.extend(SCAN.USED_NAME.findall(source))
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
        elif not is_quoted and SCAN.PROCESS.match(self.text, self.index):
            self.index += 2
            if not self.is_cut_off():
                self.read_list(")")
        else:
            self.index += 2 if char == "\\" else 1

    def is_cut_off(self):
        """Whether the } of a ${…} comes ahead of the ) of the process substitution that the index stands in.

        What opened it is text then, as in a bracket set. An answer is kept: nested ones would double the reading.
        """
        if self.index not in self.cut_offs:
            probe = Scanner(self.text, self.depth)
            probe.index, probe.cut_offs = self.index, self.cut_offs
            self.cut_offs[self.index] = probe.is_brace_first()
        return self.cut_offs[self.index]

    def is_brace_first(self):
        """Reads on behind a ( as in a ${…}: whether an unpaired } comes ahead of the paired )."""
        counts = Counter("(")
        try:
            while counts["("] > counts[")"]:
                char = self.peek()
                if char == "}" and counts["{"] == counts["}"]:
                    return True
                counts[char] += 1
                self.read_parameter_part(Word(), False)
        except ValueError:  # no end in sight: the reader of the list says what is wrong
            return False
        return False


# the words behind a program's name, with what the program reads and where it stands
Call = namedtuple("Call", "program words bodies place")


class LineReader:
    """Reads the lines that a command text hands to a shell, but for those whose shell is given a value for the variable.

    follow names what a program starts: get_started, or get_child. is_whole says whether each of these texts was read to
    its end.
    """

    def __init__(self, follow, variable=""):
        self.follow, self.variable, self.is_whole = follow, variable, True

    def get_lines(self, text, depth=0, is_set=False):
        """The lines of a text, each followed by those inside it; is_set: whether the variable has a value in all of them."""
        scanner = Scanner(text, depth)
        for command in get_commands(scanner):
            for line, is_set_there in self.get_command_lines(command, is_set):
                if not is_set_there:
                    yield line
                yield from self.get_lines(line, depth + 1, is_set_there)
            is_set = is_set or self.is_exported(command)
        self.is_whole = self.is_whole and scanner.is_whole

    def get_command_lines(self, command, is_set):
        """The texts that one simple command hands to a shell, each with whether the variable has a value there."""
        words = command.words
        while call := get_call_words(words):
            started = self.follow(get_program(call[0]), call[1:], command.bodies)
            is_set = is_set or self.has_value([*words[: len(words) - len(call)], *started.ahead])
            self.is_whole = self.is_whole and not started.is_cut
            for text in started.texts:
                yield text, is_set
            words = started.words

    def is_exported(self, command):
        call = get_call_words(command.words)
        return bool(call) and get_program(call[0]) == "export" and self.has_value(call[1:])

    def has_value(self, words):
        """Whether one of the words gives the variable a value that is not empty."""
        name = self.variable + "="
        return bool(self.variable) and any(word.text.startswith(name) and word.text != name for word in words)


def get_commands(scanner):
    """The simple commands of a scanner's text, up to a place that cannot be read; its is_whole says whether there is one."""
    try:
        scanner.read_list()
    except (ValueError, RecursionError):
        scanner.is_whole = False  # a shell runs the commands ahead of the place that it cannot read
    return scanner.commands


def get_row(text, place):
    """The row of a command text, empty for a pass."""
    scanner = Scanner(text, place.depth)
    try:
        scanner.read_list()
    except ValueError:
        # a shell runs the commands ahead of the place that it cannot read
        if NAMED.search(text):
            return ROW.UNREADABLE
    return get_commands_row(scanner.commands, place)


def get_commands_row(commands, place):
    rows = (
        get_path_row(command) or get_program_row(command.words, command.bodies, place) for command in commands
    )
    return next(filter(None, rows), "")


def get_inner_row(text, place):
    """The row of a text that a program of the command runs as a command of its own."""
    return get_row(text, place._replace(depth=place.depth + 1))


def get_path_row(command):
    """The row of a command that reads a process's environment, or many processes' arguments, below /proc."""
    rows = (get_file_row(word.text) for word in get_read_words(command.words) + command.targets)
    return next(filter(None, rows), "")


def get_read_words(words):
    """The words of a command that can name a file it reads."""
    program = get_program(words[0]) if words else ""
    if program in MENTIONS:
        return []
    return get_grep_words(words) if program in GREP.PROGRAMS else words


def get_grep_words(words):
    """The words of a search but its pattern: what follows -e, or else the first operand."""
    texts = [word.text for word in words]
    options = texts[: texts.index("--")] if "--" in texts else texts
    patterns = {index + 1 for index, option in enumerate(options) if GREP.PATTERN_APART.fullmatch(option)}
    if not any(map(GREP.PATTERN.match, options)):
        patterns = {get_operand_index(texts)}
    return [word for index, word in enumerate(words) if index not in patterns]


def get_operand_index(texts):
    """Where the first operand of a call stands, 0 when it has none; behind a -- it may start with a dash."""
    is_operand = False
    for index, text in enumerate(texts[1:], 1):
        if is_operand or not text.startswith("-"):
            return index
        is_operand = text == "--"
    return 0


def get_file_row(text):
    match = WORD.PROC.search(WORD.SLASHES.sub("/", text))
    if not match:
        return ""
    folder, name = match.group(1), WORD.ANY_NAME.sub("*", match.group(2))
    if fnmatch.fnmatchcase("environ", name):
        return ROW.DUMP
    return ROW.ARGUMENTS if fnmatch.fnmatchcase("cmdline", name) and is_many(folder) else ""


def is_many(folder):
    """Whether a folder below /proc stands for more than one process: anything but a name, a number or one variable."""
    return not (folder.replace("-", "").isalnum() or WORD.ONE_VARIABLE.fullmatch(folder))


def get_program(word):
    return word.text.rsplit("/", 1)[-1]


def get_program_row(words, bodies, place):
    """The row of one simple command: that of its program, or of what the program starts."""
    words = get_call_words(words)
    if not words:
        return ""
    program = get_program(words[0])
    return JUDGES.get(program, get_child_row)(Call(program, words[1:], bodies, place))


def get_call_words(words):
    """The words of a simple command from its program on, behind its assignments and keywords."""
    return list(itertools.dropwhile(lambda word: WORD.ASSIGNMENT.match(word.text) or word.text in KEYWORDS, words))


def get_operands(words, prefix):
    """The words behind a program's own options and the values of those options."""
    index = 0
    while index < len(words) and words[index].text.startswith("-"):
        option = words[index].text
        index += 1
        if option == "--":
            break
        index += is_value_apart(option, prefix)
    return words[index:]


def is_value_apart(option, prefix):
    """Whether an option takes the next word as its value."""
    if option.startswith("--"):
        return option in prefix.longs
    value = re.search("[%s]" % prefix.letters, option[1:]) if prefix.letters else None
    return bool(value) and value.end() == len(option) - 1


def get_child_row(call):
    """The row of what a program starts, empty for one that starts nothing."""
    child = get_started(call.program, call.words, call.bodies)
    rows = (get_inner_row(text, call.place) for text in child.texts)
    return get_program_row(child.words, call.bodies, call.place) or next(filter(None, rows), "")


# what a program starts: the words of one command, the texts it runs as commands of their own, and the named lock
# that the command waits for; the words ahead of the first shell that gets a text, and whether a text that the program
# splits into words could not be read to its end
Child = namedtuple("Child", "words texts lock ahead is_cut", defaults=((), (), "", (), False))


def get_child(program, words, bodies):
    """What a program starts, given the words behind its name and the texts it reads on stdin."""
    if program in ("ga-wait.sh", "ga-wait"):
        return get_run_form_child(words)
    if program in SHELLS:
        return get_shell_child(words, bodies)
    is_lookup = program == "command" and words and re.match(r"-p*[vV]", words[0].text)
    if program not in PREFIXES or is_lookup:
        return Child()
    prefix = PREFIXES[program]
    operands = get_operands(words, prefix)[prefix.operands :]
    if program in TEXT.JOINING:
        return Child(texts=[" ".join(word.text for word in operands)])
    return Child(operands)


def get_started(program, words, bodies):
    """What get_child names; for a program that it does not know, the texts that this one and the shells among its words
    run. Words or texts, never both, and no text twice: two ways to one text would double the reading at each level."""
    started = Child()
    if program == "env":
        started = get_split_child(words)
    elif program == TEXT.REMOTE:
        started = get_remote_child(words, bodies)
    if not any(started):
        started = get_child(program, words, bodies)
    return started if any(started) else get_text_child(program, words, bodies)


def get_split_child(words):
    """The env call with the words it makes of the text of env -S in the place of that option; empty without one."""
    operands = get_operands(words, PREFIXES["env"])
    options, made, scanners = iter(words[: len(words) - len(operands)]), [], []
    for word in options:
        option = SPLIT_OPTION.match(word.text)
        if not option:
            made.append(word)
            continue
        scanners.append(Scanner(option.group(1) or next(options, Word()).text, 0))
        # to env no command ends at a place that the scanner cannot read → the words of the unfinished one count too
        commands = [*get_commands(scanners[-1]), scanners[-1].command]
        made += [word for command in commands for word in command.words]
    is_cut = not all(scanner.is_whole for scanner in scanners)
    return Child([Word("env"), *made, *operands], is_cut=is_cut) if scanners else Child()


def get_remote_child(words, bodies):
    """The words behind the host, which its shell gets as one text, and stdin where a shell reads it: that of the last
    host when no word stands behind it, or one among those words."""
    command = get_remote_words(words)
    hosts = [index for index, word in enumerate(command) if get_program(word) == TEXT.REMOTE]
    last = get_remote_words(command[hosts[-1] + 1 :]) if hosts else command
    is_read = not last or any(texts == bodies for _, texts in get_shell_texts(last, bodies))
    return Child(texts=[*([" ".join(word.text for word in command)] if command else []), *(bodies if is_read else [])])


def get_remote_words(words):
    """The words behind the host; options can stand on both sides of it."""
    return get_operands(get_operands(words, TEXT.REMOTE_OPTIONS)[1:], TEXT.REMOTE_OPTIONS)


def get_text_child(program, words, bodies):
    """What a program unknown to get_child starts: the texts of its option, and of every shell among its words."""
    shells = list(get_shell_texts(words, bodies))
    texts = [text for _, found in shells for text in found]
    if program in TEXT.OPTION_PROGRAMS:
        texts += get_option_texts(words)
    return Child(texts=list(dict.fromkeys(texts)), ahead=words[: shells[0][0]] if shells else ())


def get_shell_texts(words, bodies):
    """Where each shell among the words stands that gets a text, with its texts."""
    index = 0
    while index < len(words):
        start, index = index, index + 1
        if get_program(words[start]) in SHELLS:
            index = get_shell_options(words, index)[1]
            # its options and the word behind them alone name the text; all of the rest would be copied for each shell
            texts = get_shell_child(words[start + 1 : index + 1], bodies).texts
            if texts:
                yield start, texts


def get_option_texts(words):
    """The value of each option that brings a text: what is attached to it, or else the next word."""
    options = [(TEXT.OPTION.match(word.text), after.text) for word, after in zip(words, [*words[1:], Word()])]
    return [option.group(1) or after for option, after in options if option]


def get_env_row(call):
    words = get_operands(call.words, PREFIXES["env"])
    options = call.words[: len(call.words) - len(words)]
    if any(SPLIT_OPTION.match(option.text) for option in options):
        return ROW.UNREADABLE
    while words and WORD.ASSIGNMENT.match(words[0].text):
        words = words[1:]
    return get_program_row(words, call.bodies, call.place) if words else ROW.DUMP


def get_run_form_child(words):
    """scripts/ga-wait.sh run [options] <lock> -- <command>"""
    texts = [word.text for word in words]
    if texts[:1] != ["run"] or "--" not in texts:
        return Child()
    end = texts.index("--")
    return Child(words[end + 1 :], lock=texts[end - 1])


def get_shell_options(words, index=0):
    """The letters of a shell's own options, which start at the index, and the index behind them."""
    letters = ""
    while index < len(words) and words[index].text[:1] in ("-", "+"):
        option = words[index].text
        is_long = option.startswith("--")
        letters += "" if is_long else option
        index += 2 if option in ("--rcfile", "--init-file") or (not is_long and option[-1] in "oO") else 1
        if option == "--":
            break
    return letters, index


def get_shell_child(words, bodies):
    """A shell: the text behind -c, else the script it is given, else what it reads on stdin."""
    letters, end = get_shell_options(words)
    operands = words[end:]
    if "c" in letters:
        return Child(texts=[word.text for word in operands[:1]])
    if operands and "s" not in letters:
        return Child(operands)
    return Child(texts=bodies)


def get_container_words(call):
    """The group of a container program's verb, empty for none, and the words from the verb on."""
    words = get_operands(call.words, CONTAINER.OPTIONS)
    group = "compose" if call.program == "docker-compose" else ""
    if not group and words and words[0].text in ("container", "compose"):
        group, words = words[0].text, get_operands(words[1:], CONTAINER.OPTIONS)
    return group, words


def get_container_row(call):
    """A container program: what it prints of a container, or the listing it starts inside one."""
    group, words = get_container_words(call)
    verb = words[0].text if words else ""
    if verb == "inspect" or (group == "compose" and verb in ("config", "convert")):
        return ROW.DUMP
    if verb not in ("exec", "run"):
        return ""
    place = call.place._replace(is_linux=True)
    head, entry, arguments = get_entrypoint(words)
    rows = (
        get_started_row(head, call.bodies, place),
        get_inner_row(entry.text, place),
        get_started_row([entry, *arguments], call.bodies, place),
    )
    return next(filter(None, rows), "")


def get_entrypoint(words):
    """The words ahead of --entrypoint, the program it names, and what can be the arguments of that program.

    No word marks the image's name ahead of the arguments; those of a shell start at its -c.
    """
    index = next((i for i in reversed(range(len(words))) if words[i].text.split("=")[0] == "--entrypoint"), None)
    if index is None:
        return words, Word(), []
    _, sign, text = words[index].text.partition("=")
    rest = words[index + 1 :]
    entry = Word(text) if sign else next(iter(rest), Word())
    is_shell = get_program(entry) in SHELLS
    start = next((i for i, word in enumerate(rest) if is_shell and CONTAINER.SHELL_TEXT.fullmatch(word.text)), 0)
    return words[:index], entry, rest[start:]


def get_started_row(words, bodies, place):
    """The row of the first program among the words that can list something inside a container."""
    start = next((i for i, word in enumerate(words) if get_program(word) in CONTAINER.INSIDE), len(words))
    return get_program_row(words[start:], bodies, place)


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


def get_declared(words):
    """The option letters of a declaration, and the words that name its variables."""
    options = "".join(word.text for word in words if word.text[:1] in ("-", "+"))
    return set(options), [word for word in words if word.text[:1] not in ("-", "+")]


def get_declaration_row(call):
    """export, declare, typeset and readonly: without a name they print every variable, else see is_printing."""
    letters, names = get_declared(call.words)
    if call.program == "export":
        return ROW.DUMP if not names or "p" in letters else ""
    if letters & {"f", "F"}:
        return ""
    if not names:
        return ROW.DUMP
    if not is_printing(call, letters):
        return ""
    # -m takes patterns, which can match any name
    return ROW.DUMP if "m" in letters else get_names_row([name for name in names if "=" not in name.text])


def is_printing(call, letters):
    """Whether declare, typeset or readonly counts as printing the variables it names.

    With -p all three do; in zsh declare and typeset also do without an attribute to set. An -x counts like -p.
    """
    options = itertools.takewhile(lambda word: word.text[:1] in ("-", "+"), call.words)
    has_attribute = not all(WORD.NO_ATTRIBUTE.fullmatch(option.text) for option in options)
    return bool(letters & {"p", "x"}) or (call.program != "readonly" and not has_attribute)


def get_set_row(call):
    return "" if call.words else ROW.DUMP


def get_launchctl_row(call):
    verb = call.words[0].text if call.words else ""
    if verb == "getenv":
        return get_names_row(call.words[1:])
    return ROW.DUMP if verb in ("print", "procinfo", "export") else ""


def get_systemctl_row(call):
    return ROW.DUMP if any(word.text == "show-environment" for word in call.words) else ""


def get_search_options(words):
    """The letters and the long names of the options of pgrep or pkill."""
    letters, longs = "", []
    for word in words:
        if word.text == "--":
            break
        if word.text.startswith("--"):
            longs.append(word.text.split("=")[0])
        elif word.text.startswith("-"):
            letters += SEARCH_FLAGS.match(word.text).group(1)
    return letters, longs


def get_search_row(call):
    """pgrep and pkill: -l with -f prints full command lines, on macOS environments too; pgrep -a does on Linux."""
    letters, longs = get_search_options(call.words)
    has_names = "l" in letters or has_long(longs, "--list-name")
    has_lines = "f" in letters or has_long(longs, "--full")
    if has_names and has_lines:
        return ROW.ENVIRONMENT
    if has_long(longs, "--list-full") or (call.program == "pgrep" and call.place.is_linux and "a" in letters):
        return ROW.ARGUMENTS
    return ROW.UNREADABLE if set("$" + MARK) & set(letters) else ""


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
        self.has_columns |= bool(PS.COLUMNS.DASHED & set(flags)) or "u" in flags[:-1]
        self.is_wide |= bool(PS.WIDE.DASHED & set(flags + letter))
        if letter:
            self.set_value(letter, word.get_tail(len(value)) if value else next(rest, None))
        elif flags[-1:] == "u":
            next(rest, None)

    def set_bare(self, word, rest):
        if word.has_expansion():
            self.is_unsure = True
            return
        flags, letter, value = PS.BARE.match(word.text).groups()
        self.has_environment |= bool({"e", "E"} & set(flags))
        self.has_columns |= bool(PS.COLUMNS.BARE & set(flags))
        self.is_wide |= bool(PS.WIDE.BARE & set(flags + letter))
        if letter:
            self.set_value(letter, word.get_tail(len(value)) if value else next(rest, None))

    def set_long(self, word, rest):
        name, sign, value = word.text.partition("=")
        letter = PS.LONG_LETTERS.get(name)
        is_known = letter or name in PS.WIDE.LONG | PS.LONG_VALUE
        value_word = word.get_tail(len(value)) if sign else next(rest, None) if is_known else None
        self.is_wide |= name in PS.WIDE.LONG or name == "--deselect"
        if letter:
            self.set_value(letter, value_word)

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

    def has_arguments(self):
        """Whether full arguments are printed; the default columns count, as they hold them on macOS."""
        is_default = not self.fields or self.has_columns
        return is_default or any(PS.ARGUMENT_FIELD.search(field.text) for field in self.fields)


def is_one_variable(word):
    return set(word.kinds) == {"x"} and bool(WORD.ONE_VARIABLE.fullmatch(word.text))


def get_ps_row(call):
    form = PsForm(call.words)
    if form.has_environment:
        return ROW.ENVIRONMENT
    if form.is_one_process():
        return ROW.UNREADABLE if form.is_unsure else ""
    if form.has_arguments():
        return ROW.UNREADABLE if form.is_unsure and not form.has_columns else ROW.ARGUMENTS
    return ROW.UNREADABLE if form.is_unsure or any(field.has_expansion() for field in form.fields) else ""


# builtins that list variables only without a name or with an option of their own
DECLARATIONS = ("export", "declare", "typeset", "readonly")
# the programs that list something themselves; a text that cannot be read is refused by these names
LISTERS = {
    "env": get_env_row,
    "printenv": get_printenv_row,
    **dict.fromkeys(("docker", "podman", "docker-compose", "kubectl"), get_container_row),
    "launchctl": get_launchctl_row,
    "systemctl": get_systemctl_row,
    **dict.fromkeys(("pgrep", "pkill"), get_search_row),
    "ps": get_ps_row,
}
BUILTINS = {**dict.fromkeys(DECLARATIONS, get_declaration_row), "set": get_set_row}
# the programs with a rule of their own; any other is judged by what it starts
JUDGES = {
    **dict.fromkeys(("echo", "printf", "print"), get_echo_row),
    **LISTERS,
    **BUILTINS,
}

# one of them where a command can stand, or the process folder, for a text that no scan can split
NAMED = re.compile(
    r"(?:^|[;&|(){}`\n\"'!]|\b(?:%s|--)[ \t](?:[^;&|\n]{0,200}[ \t])?)"
    r"[ \t]*(?:[A-Za-z_]\w*=[^\s;&|]*[ \t]+)*[\"'\\]*(?:[^\s;&|()\"'`]*/)?"
    r"(?:(?:%s)(?![\w./=-])|(?:%s)(?:[ \t]+-[px]+)?[ \t]*(?:$|[;&|)}\n]))|/proc/"
    % tuple(map("|".join, (filter(str.isalpha, KEYWORDS.union(PREFIXES)), LISTERS, BUILTINS))),
    re.A,
)


def main():
    try:
        text = sys.stdin.buffer.read().decode("utf-8", "surrogateescape").replace(MARK, "")
        if sys.argv[1:2] == [SHELL_LINES.ARGUMENT]:
            return put_shell_lines(text, *sys.argv[2:])
        put_row(text)
    except Exception:  # no traceback: it could carry a part of the command
        return 1
    return 0


def put_row(text):
    set_time_limit(JUDGE_SECS, raise_time_out)
    try:
        row = get_row(text, Place(0, sys.platform != "darwin"))
        signal.alarm(0)
    # what lies deeper than the interpreter follows, or was not reached in time, is unknown, a secret's echo included
    except (RecursionError, TimeoutError):
        row = ROW.UNREADABLE
    sys.stdout.write(row)


def put_shell_lines(text, variable=""):
    """Writes each line once it is read, so that a reading cut off later leaves it on stdout; the exit status."""
    set_time_limit(SHELL_LINES.SECS)
    printed, is_whole = set(), True
    # the lines that get_child leads to come first: no reading of the others can cost one of them or stand between two
    for follow in (get_child, get_started):
        reader, known = LineReader(follow, variable), frozenset(printed)
        lines = map(get_shown_line, reader.get_lines(text))
        for line in get_joined_lines(line for line in lines if line not in known):
            # the empty line takes the break that a last backslash escapes, so the next line stays one of its own
            put_text(line + "\n\n")
            printed.add(line)
        is_whole = is_whole and reader.is_whole
    return 0 if is_whole else SHELL_LINES.UNSPLIT


def get_shown_line(line):
    """A variable that the outer shell fills in stays as written, a substitution stands as $()."""
    return line.replace(MARK + "${", "${").replace(MARK, "$()")


def get_joined_lines(lines):
    """The lines, and behind those that end in a backslash and the next one all of these once more, as one text."""
    joined = []
    for line in lines:
        yield line
        joined.append(line)
        if line.endswith("\\"):
            continue
        if len(joined) > 1:
            yield "\n".join(joined)
        joined = []
    if len(joined) > 1:
        yield "\n".join(joined)


def put_text(text):
    sys.stdout.buffer.write(text.encode("utf-8", "surrogateescape"))
    sys.stdout.buffer.flush()


def set_time_limit(seconds, action=signal.SIG_DFL):
    """Has the alarm signal end this process, or take the action, also where the parent ignores or blocks that signal: a
    child inherits both, and the limit would do nothing."""
    signal.signal(signal.SIGALRM, action)
    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGALRM})
    signal.alarm(seconds)


def raise_time_out(*_):
    raise TimeoutError


if __name__ == "__main__":
    sys.exit(main())
