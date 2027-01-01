#!/usr/bin/env python3
"""wide_tests.py — how wide the test run is that a command starts, and whether it may start.

Reads the command on stdin. Arguments: the list of test calls, separated by commas; how many named test files are not yet
wide; "refuse" or "advise"; the folder the command starts in. Prints one line, and nothing for a command without a test
call:
  verdict=<passed|advised|refused> kind=<shell|python|node> width=<whole|unknown|files> word=<none|empty|reason> project=<name|-|?>
The project is the folder name of the repository: - for none, ? where the text does not tell where the tests stand.
Wide is a call that names no test file, a folder or a pattern, with a filter or without, and more named files than the cap,
those of all calls taken together. A call with WIDE_WORD and a reason in front of it is let through at any width.
A wide run is refused where its tests stand in a repository with SETTING_FILE and are of a kind that scripts/ga-tests.sh
lists; elsewhere it is advised against.
A heuristic over the text alone, read with process_listing.py. Without a verdict: tests inside a script, and a word that
ends in a variable, in a substitution or in the input of xargs. Advised against at most: tests in a folder that a
variable or a substitution leads to; below one, a last name without an ending counts as a folder's.
"""

import itertools
import os
import re
import sys
from collections import namedtuple
from types import SimpleNamespace

# -I drops the script dir from sys.path → the sibling modules are loaded from it explicitly
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from heavy_command import get_call_length, get_entries  # noqa: E402
from process_listing import (  # noqa: E402
    MARK,
    PREFIXES,
    WORD,
    Prefix,
    Scanner,
    Word,
    get_call_words,
    get_child,
    get_commands,
    get_program,
    is_value_apart,
)

SETTING_FILE = ".ga-tests"
WIDE_WORD = "GA_WIDE_TESTS="
# the verb with which unittest looks for its modules itself, and the options that name the folder it looks in
DISCOVER = "discover"
START_OPTIONS = ("-s", "--start-directory")
FOLDER = SimpleNamespace(
    # the starters that can change the folder of what they start, with the options that name it
    OPTIONS={"env": ("-C", "--chdir"), "sudo": ("-D", "--chdir")},
    # a last name that the text gives whole, without an ending
    NAME=re.compile(r"/[\w-]+$"),
)
BRACE_LIST = re.compile(r"\{.*(,|\.\.).*\}")
# the list of test calls names the interpreter without a version
PYTHON = re.compile(r"^python[\d.]+$")

# the kind of a test program and whether ga-tests.sh lists it, how a word that names a test file looks, the options that
# take the next word as their value, and those with which no test runs
Runner = namedtuple("Runner", "kind is_listed file options idle")
RUNNERS = {
    "bats": Runner(
        "shell",
        True,
        re.compile(r"\.bats$"),
        Prefix(
            "fFjo",
            frozenset(
                "--filter --negative-filter --filter-status --filter-tags --formatter --report-formatter --jobs --output "
                "--code-quote-style --line-reference-format --gather-test-outputs-in --parallel-binary-name".split()
            ),
        ),
        frozenset("-c --count -h --help -v --version".split()),
    ),
    "pytest": Runner(
        "python",
        True,
        re.compile(r"\.py$"),
        Prefix(
            "kmcpnoWr",
            frozenset(
                "--ignore --ignore-glob --deselect --rootdir --confcutdir --basetemp --junitxml --junit-xml --cov "
                "--cov-report --cov-config --maxfail --tb --durations --log-level --log-cli-level --log-file --color "
                "--import-mode --timeout --dist --numprocesses --reruns".split()
            ),
        ),
        frozenset("-h --help -V --version --co --collect-only --fixtures --markers".split()),
    ),
    # any word can be a module's name
    "unittest": Runner(
        "python",
        True,
        re.compile(r"."),
        Prefix("kspt", frozenset("--start-directory --pattern --top-level-directory --durations".split())),
        frozenset("-h --help".split()),
    ),
}
NODE = Runner(
    "node",
    False,
    re.compile(r"\.[cm]?[jt]sx?(:\d+)*$"),
    Prefix(
        "rtgcw",
        frozenset(
            "--import --require --loader --env-file --test-name-pattern --test-reporter --test-reporter-destination "
            "--config --project --reporter --grep --testNamePattern --workspace --prefix".split()
        ),
    ),
    frozenset("-h --help --version --list --listTests".split()),
)

# where a command stands: its folder, empty where the text does not tell it; the state of WIDE_WORD; how deep its text is
Place = namedtuple("Place", "folder word depth")
# one test call: a path in folders for each word that makes it wide, in files for each test file it names
Call = namedtuple("Call", "runner word folder folders files")


class FolderScanner(Scanner):
    """The scanner, with the folder each command runs in; those of a here-document or of backticks have none."""

    def __init__(self, text, place):
        super().__init__(text, place.depth)
        self.folder, self.folders = place.folder, {}

    def read_list(self, closer=""):
        """A change of folder in a subshell or a substitution ends with it."""
        outer = self.folder
        super().read_list(closer)
        self.set_folder(self.commands[-1])
        self.folder = outer

    def end_command(self, separator=""):
        outer = self.folder
        self.set_folder(self.command)
        if separator in ("&", "|", "|&"):
            # a job in the background and a part of a pipe change the folder of a shell of their own
            self.folder = outer
        super().end_command(separator)

    def set_folder(self, command):
        self.folders[id(command)] = self.folder
        words = get_call_words(command.words)
        while words and words[0].text in ("builtin", "command"):
            words = get_child(words[0].text, words[1:], ()).words
        program = get_program(words[0]) if words else ""
        if program in ("cd", "pushd"):
            self.folder = get_changed_folder(words[1:], self.folder)
        elif program == "popd":
            self.folder = ""


def get_changed_folder(words, folder):
    texts = [word.text for word in words if word.text not in ("-L", "-P", "-e", "-@", "--")]
    if len(texts) > 1 or texts == ["-"]:
        return ""
    return get_path(texts[0] if texts else "~", folder)


def get_started_folder(program, words, child, folder):
    """The folder of what a starter starts, given the words behind the starter's name."""
    if program not in FOLDER.OPTIONS:
        return folder
    options, _ = split_words(words[: len(words) - len(child.words)], PREFIXES[program])
    return get_option_folder(options, FOLDER.OPTIONS[program], folder)


def get_option_folder(options, names, folder):
    """The folder that one of the named options gives, else the folder of the call."""
    return get_path(next((options[name] for name in names if name in options), ""), folder)


def get_path(text, folder):
    """Where a word points to; no absolute path where the text does not tell it: a variable or a substitution anywhere in
    it can lead into another repository."""
    if "$" in text or MARK in text:
        return ""
    return os.path.normpath(os.path.join(folder, os.path.expanduser(text)))


def get_text_calls(text, entries, place):
    """The test calls of a text that a shell runs."""
    scanner, calls = FolderScanner(text, place), []
    for command in get_commands(scanner):
        inner = place._replace(folder=scanner.folders.get(id(command), ""))
        calls += get_command_calls(command.words, command.bodies, entries, inner)
    return calls


def get_command_calls(words, bodies, entries, place):
    """The test calls of one simple command: itself, or what it starts."""
    place = place._replace(word=get_word_state(words, place.word))
    words = get_call_words(words)
    if not words:
        return []
    program, operands = PYTHON.sub("python", get_program(words[0])), words[1:]
    texts = [program, *(word.text for word in operands)]
    for entry in entries:
        length = get_call_length(entry, texts)
        if length:
            return get_run(RUNNERS.get(entry[-1], NODE), words[length:], place)
    child = get_child(program, operands, bodies)
    place = place._replace(folder=get_started_folder(program, operands, child, place.folder))
    # xargs adds words that only the run knows
    started = [*child.words, Word(MARK, "x")] if program == "xargs" else child.words
    calls = get_command_calls(started, bodies, entries, place)
    for text in child.texts:
        calls += get_text_calls(text, entries, place._replace(depth=place.depth + 1))
    return calls


def get_word_state(words, outer):
    """none, empty or reason: a reason holds a letter that the text itself gives, not a variable."""
    for word in itertools.takewhile(lambda word: WORD.ASSIGNMENT.match(word.text), words):
        if word.text.startswith(WIDE_WORD):
            value = word.get_tail(len(word.text) - len(WIDE_WORD))
            has_reason = any(char.isalpha() and kind != "x" for char, kind in zip(value.text, value.kinds))
            outer = "reason" if has_reason else "empty"
    return outer


def get_run(runner, words, place):
    """The call as a list of one; empty for one that runs no test."""
    options, operands = split_words(words, runner.options)
    if not runner.idle.isdisjoint(options):
        return []
    if operands and operands[0].text == DISCOVER:
        # wide with one file's name as its pattern too: it names a folder to look in
        folders, files = [get_discover_folder(options, operands[1:], place.folder)], []
    else:
        folders, files = get_named_paths(runner, operands, place.folder)
    return [Call(runner, place.word, place.folder, folders, files)]


def get_discover_folder(options, operands, folder):
    if operands:
        return get_path(operands[0].text, folder)
    return get_option_folder(options, START_OPTIONS, folder)


def get_named_paths(runner, operands, folder):
    """The folders and the files that a call names, its own folder where it names no test; both empty where a word that
    the text does not tell may name one."""
    folders, files, is_unknown = [], [], False
    for word in operands:
        text = word.text.split("::")[0]
        path = get_path(text, folder)
        if is_pattern(text, word.kinds) or is_folder(text, path):
            folders.append(path)
        elif runner.file.search(text) or (os.path.isabs(path) and os.path.isfile(path)):
            files.append(path or text)
        elif word.has_expansion():
            is_unknown = True
            folders += [""] if FOLDER.NAME.search(text) else []
    if not (folders or files or is_unknown):
        folders = [folder]
    return folders, files


def split_words(words, prefix):
    """The options by name, each with the text of its value, and the words that are neither one nor the value of one."""
    options, operands, rest = {}, [], iter(words)
    for word in rest:
        if not word.text.startswith("-"):
            operands.append(word)
            continue
        names, value = split_option(word.text, prefix)
        if is_value_apart(word.text, prefix):
            value = next(rest, Word()).text
        options.update(dict.fromkeys(names, value))
    return options, operands


def split_option(text, prefix):
    """The names in an option word, letters in one word included, and the value written to the last of them."""
    if text.startswith("--"):
        name, _, value = text.partition("=")
        return [name], value
    flags = list(itertools.takewhile(lambda letter: letter not in prefix.letters, text[1:]))
    end = len(flags) + 2
    return ["-" + letter for letter in text[1:end]], text[end:]


def is_pattern(text, kinds):
    """A * or ? counts in quotes too: some test programs read a pattern themselves."""
    pairs = zip(text, kinds)
    has_wildcard = any((char in "*?" and kind != "x") or (char == "[" and kind == "u") for char, kind in pairs)
    return has_wildcard or bool(BRACE_LIST.search(text))


def is_folder(text, path):
    return os.path.basename(text) in ("", ".", "..") or (os.path.isabs(path) and os.path.isdir(path))


def get_causes(calls, cap):
    """What makes a run wide: pairs of a call and the path that does, none for a narrow run."""
    folders = [(call, path) for call in calls for path in call.folders]
    files = {path: call for call in calls for path in call.files}
    return folders + [(call, path) for path, call in files.items() if len(files) > cap]


def get_width(calls):
    if any(call.folders for call in calls):
        return "whole"
    return str(len({path for call in calls for path in call.files}) or "unknown")


def get_line(calls, cap, mode):
    judged = [call for call in calls if call.word != "reason"]
    causes = get_causes(judged, cap)
    refused = [cause for cause in causes if mode == "refuse" and is_refused(*cause)]
    verdict = "refused" if refused else "advised" if causes else "passed"
    if causes:
        call, path = (refused or causes)[0]
    else:
        call = next((call for call in calls if call.word == "reason"), calls[0])
        path = next(iter(call.folders + call.files), call.folder)
    width = get_width(judged if causes else calls)
    # get_project_name leaves no ? in a name, so no folder can pass for this mark
    project = get_project_name(get_repository(path)) if os.path.isabs(path) else "?"
    return f"verdict={verdict} kind={call.runner.kind} width={width} word={call.word} project={project}\n"


def is_refused(call, path):
    repository = get_repository(path)
    return call.runner.is_listed and repository != "" and os.path.isfile(os.path.join(repository, SETTING_FILE))


def get_repository(path):
    """The top of the repository around a path, empty for none and for a path that the text does not tell."""
    if not os.path.isabs(path):
        return ""
    path = os.path.realpath(path)
    while not os.path.lexists(os.path.join(path, ".git")):
        if path == os.path.dirname(path):
            return ""
        path = os.path.dirname(path)
    return path


def get_project_name(repository):
    """The folder name of the repository, of the main one for a linked worktree, as one word; - for none and for one whose
    link cannot be read: the verdict stands without the name."""
    link = os.path.join(repository, ".git")
    if repository and os.path.isfile(link):
        try:
            with open(link, encoding="utf-8", errors="replace") as file:
                main_folder, is_linked, _ = file.read().partition("/.git/worktrees/")
        except OSError:
            return "-"
        repository = main_folder if is_linked else repository
    return re.sub(r"[^\w.-]", "_", os.path.basename(repository)) or "-"


def main():
    test_calls, cap, mode, folder = sys.argv[1:]
    text = sys.stdin.buffer.read().decode("utf-8", "surrogateescape")
    calls = get_text_calls(text, get_entries(test_calls), Place(folder, "none", 0))
    if calls:
        sys.stdout.buffer.write(get_line(calls, int(cap), mode).encode("utf-8"))


if __name__ == "__main__":
    main()
