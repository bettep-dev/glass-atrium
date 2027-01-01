#!/usr/bin/env bash
# ga-tests.sh — lists the tests that belong to a change read from git and prints the call that runs them, or runs them,
# but for those that passed before on the same content. usage() below is the contract. It goes by names and references
# alone, so each answer also names what it left out or could not judge.
# shellcheck disable=SC2310  # a function called in a condition answers by its status
set -Eeuo pipefail
IFS=$'\n\t'
# paths and lines are bytes; the tests get the caller's own locale back
readonly CALLER_LOCALE="${LC_ALL:-}"
export LC_ALL=C

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly LIMIT=20
readonly EXIT_FAILED=1 EXIT_USAGE=64 EXIT_NO_ANSWER=69
readonly ENDINGS='sh|bash|bats|py'
readonly SETTING_FILE=.ga-tests
readonly NO_STORE="the store of passes cannot be used"

# list, run, or run-in-slot: the run form as ga-wait.sh starts it, refused outside of a heavy slot.
FORM=list
# The commits a change lies between, an empty NEW for the working tree, and git's own list of the change.
OLD="" NEW="" CHANGED=""
PICKED=() OMITTED=() UNCOVERED=() UNJUDGED=()

# What the run form knows of each test file in PICKED: relate's facts, the digest of its run, why it has none to keep, and
# when it passed before.
FACTS=() DIGESTS=() REASONS=() FOUND=()
VERSIONS=""
LEFT=0 PASSED=0 FAILED=0
# For the record of the run: when the script began, how many test files there are, and what open_record knows ahead.
STARTED="${SECONDS}" TOTAL=0 RECORD=""
# A caller's variable of a name used here would reach the tests with the value it has here. So one of these names does not
# reach them, and a local that is set while a test runs or its digest is taken has the prefix _ga_.
export -n CALLER_LOCALE SCRIPT_DIR LIMIT EXIT_FAILED EXIT_USAGE EXIT_NO_ANSWER ENDINGS SETTING_FILE NO_STORE FORM OLD NEW \
  CHANGED PICKED OMITTED UNCOVERED UNJUDGED FACTS DIGESTS REASONS FOUND VERSIONS LEFT PASSED FAILED STARTED TOTAL RECORD

usage() {
  local endings=".${ENDINGS//|/, .}"
  endings="${endings%, *} or ${endings##*, }"
  cat <<TEXT
Usage, inside a repository: ga-tests.sh [<base> [<head>]] or ga-tests.sh run [<base>]

Lists the tests that belong to a change and prints the call that runs them in a heavy slot of ga-wait.sh. Without "run"
it runs nothing. With "run" it runs them, except a test that passed before on the same content. GA_TESTS_REUSE=off in
front of the command runs all of them, as any value but "on" or an empty one does. Without a base it reads the working
tree, with one the branch since that base. The branch ends with what is not committed yet; with a head it ends there,
and only commits are read.

These tests belong to a changed shell or Python file, the nearest first:
  the file itself, where it is a test, and the tests of the same name
  the tests that name, load or import it; an import counts through other Python modules too
  the tests that do so with a script that names it
Over ${LIMIT} files the farthest are left out and named; a changed test and a test of the same name always stay.

A shell or Python file ends in ${endings}, or it has no ending and a first line that names a shell or
Python. A test is a .bats file, or a Python file named test_*.py or *_test.py.

Names are all it goes by: it does not see a test that reaches a file in another way, and it lists a changed file of any
other kind without judging it.

"The same content" goes by names too: the test, the files it reaches as above and those of any other kind it names, with
the call, the versions of the tools and the variables that the test and its helpers name. Its helpers are the shell and
Python files among the tests that it names, loads or imports, itself or through another helper. A change the test meets
in another way is not seen, so a pass counts for some days at most, and only in a project whose ${SETTING_FILE} says at
which step the whole suite runs: whole_suite = "<step>". With GA_WIDE_TESTS set, the word of that step, every test runs.

"run" starts each test file by itself, ${LIMIT} at most, all of them in one heavy slot of ga-wait.sh. It takes none if
nothing is left to run. A test gets the caller's variables, except one with a name in capitals that this command uses
itself, such as LIMIT or OLD.

Each run adds a line to logs/test-runs.log in the data folder of the install: when it ended, how many seconds it took
without the wait for the slot, how many test files passed, failed or had passed before (reused), how many were selected
of how many there are, the machine's load average at its start, and the project. Where the first three do not add up to
the selected ones the run was cut off; one that kill -9 ends leaves no line. The line holds no command and no value of a
variable.

Exit status: 0 an answer, also when no test was found · ${EXIT_USAGE} usage · ${EXIT_NO_ANSWER} no change, or one git cannot read ·
with "run" also ${EXIT_FAILED} a test failed, ${EXIT_NO_ANSWER} more files than it runs, and what ga-wait.sh ends with if it starts nothing
TEXT
}

fail() {
  (printf 'ga-tests: %s\n' "$2") >&2 || true
  exit "$1"
}

fail_unanswered() { fail "${EXIT_NO_ANSWER}" "$1"; }

main() {
  set_form "$@"
  [[ "${FORM}" == list ]] || shift
  enter_top
  load_change "$@"
  load_answer
  if [[ "${FORM}" == list ]]; then
    print_picked "$@"
    print_limits
    return
  fi
  can_run || fail_unanswered "more than ${LIMIT} test files, or one with a name git puts in quotes: nothing was run; \
without \"run\" the calls are printed, each as a command of its own"
  run_picked "$@"
  print_limits
  printf 'Result: %s passed now, %s passed before, %s failed.\n' "${PASSED}" \
    "$((${#PICKED[@]} - PASSED - FAILED))" "${FAILED}"
  ((FAILED == 0)) || exit "${EXIT_FAILED}"
}

# Sets the form and refuses what it does not take.
set_form() {
  local argument
  if [[ "${1-}" == run || "${1-}" == run-in-slot ]]; then
    FORM="$1"
    shift
  fi
  for argument in "$@"; do
    case "${argument}" in
      -h | --help) usage && exit ;;
      -*) fail "${EXIT_USAGE}" "unknown option (see --help)" ;;
      *) ;;
    esac
  done
  (($# <= 2)) || fail "${EXIT_USAGE}" "a base and a head at most (see --help)"
  [[ "${FORM}" == list ]] || (($# <= 1)) \
    || fail "${EXIT_USAGE}" "run takes no head, since the tests run on the working tree (see --help)"
  [[ "${FORM}" != run-in-slot ]] || is_in_slot \
    || fail "${EXIT_USAGE}" "run-in-slot is for ga-wait.sh alone; run takes a heavy slot by itself (see --help)"
}

# True when this process or one above it holds a heavy slot, by the records of the waiting line: a variable could be set
# by anyone. What a project sets is dropped first, as in load_store; without that drop there is no slot.
is_in_slot() (
  load_line && line_drop_project_env && _GA_LINE_DIR="$(line_get_dir)" && line_load && line_process_load_kin || exit 1
  line_set_standing heavy
  [[ "${_GA_LINE_VERDICT}" == inside ]]
)

# Goes to the top of the worktree: git names some paths from the caller's folder on, others from the top on.
enter_top() {
  local top
  top="$(git rev-parse --show-cdup)" || fail_unanswered "no repository here"
  [[ -z "${top}" ]] || CDPATH="" cd -- "${top}"
}

# Reads git without a write and past the settings that would change the answer or start a file system monitor: no refresh
# of the index, plain patterns, and a path in quotes only where it holds a control character, a quote or a backslash.
read_git() {
  git --no-optional-locks -c core.fsmonitor=false -c core.quotePath=false -c diff.autoRefreshIndex=false \
    -c grep.patternType=basic "$@"
}

get_commit_or_fail() { git rev-parse --verify --quiet "$1^{commit}" || fail_unanswered "cannot read the commit '$1'"; }

# Reads the change since base $1, HEAD without one, up to head $2 or to the working tree.
load_change() {
  local base="${1-HEAD}" head="${2-HEAD}" added=""
  OLD="$(get_commit_or_fail "${base}")" || exit
  head="$(get_commit_or_fail "${head}")" || exit
  if (($# > 1)); then NEW="${head}"; fi
  OLD="$(git merge-base "${OLD}" "${head}")" || fail_unanswered "${base} and ${2-HEAD} share no history"
  # counted lines, not names alone: they leave out a file that only its time stamp marks as changed
  CHANGED="$(read_git diff --numstat --summary --no-renames --no-ext-diff --no-textconv --no-color --no-relative \
    "${OLD}" ${NEW:+"${NEW}"} --)" || fail_unanswered "git does not list the changed files"
  if [[ -z "${NEW}" ]]; then
    added="$(read_git ls-files -t --others --exclude-standard)" || fail_unanswered "git does not list the new files"
  fi
  CHANGED+="${CHANGED:+${added:+$'\n'}}${added}"
  [[ -n "${CHANGED}" ]] \
    || fail_unanswered "there is no change to read${1+ since $1}; name the base of a branch to read its commits (see --help)"
}

# Prints the change, then each shell and Python file with its numbered lines, an empty line before every name.
# Files without an ending come first, their first lines ahead of all: those tell which of them are scripts.
print_sources() {
  local ignored side no_ending=':(exclude,glob)**/*.*'
  local -a with_ending sides=("${NEW:---untracked}")
  IFS='|' read -r -a with_ending <<<"*.${ENDINGS//|/|*.}"
  if [[ -z "${NEW}" ]]; then
    # a search with --untracked passes over a tracked file that an ignore rule names
    ignored="$(read_git ls-files --cached --ignored --exclude-standard)" || return
    [[ -z "${ignored}" ]] || sides+=(--no-untracked)
  fi
  printf '%s\n' "${CHANGED}"
  [[ "${FORM}" == list ]] || read_git ls-files --cached --others --exclude-standard | sed 's/^/= /' || return
  echo
  # main asks for the status of the whole, so no failure in here ends the function by itself
  search '^#!' "${OLD}" -- "${no_ending}" || return
  for side in "${sides[@]}"; do search '^#!' "${side}" -- "${no_ending}" || return; done
  for side in "${sides[@]}"; do
    search '' "${side}" -- "${no_ending}" || return
    search '' "${side}" -- "${with_ending[@]}" || return
  done
}

# Prints the lines that match $1, of a file that git takes for binary too; what git reports about a file it cannot read
# goes the same way, where relate stops.
search() {
  read_git grep -a -n --heading --break --full-name --no-color --no-column --no-recurse-submodules -e "$@" 2>&1 \
    || (($? == 1)) || return
  echo
}

# Turns the sources into the facts of the answer, a line each: test, distance and path · uncovered or unjudged, 0, path ·
# total, 0 and how many test files there are.
# For the run form a test's line goes on: why its pass is not kept, the exported variables that it and its helpers name, -
# for none of either, and the files tied to it, itself first.
relate() {
  local exported=""
  [[ "${FORM}" == list ]] || exported="$(compgen -e | tr '\n' ' ')"
  # shellcheck disable=SC2016  # the program's own fields
  awk -v old="${OLD}" -v new="${NEW}" -v endings="${ENDINGS}" -v exported="${exported}" '
    function get_name(path) { sub(/.*\//, "", path); return path }
    function get_folder(path) { return substr(path, 1, length(path) - length(get_name(path))) }
    # the list under a key, empty where there is none: the gawk of Ubuntu 24.04 can crash when an entry that is not there
    # is handed to a function
    function get_list(lists, key) { return key in lists ? lists[key] : "" }
    function has_ending(path) { return path ~ ending }
    function is_code(path) { return has_ending(path) || path in script }
    function is_test(path) { return path ~ /\.bats"?$/ || path ~ /(^"?|\/)test_[^\/]*\.py"?$/ || path ~ /_test\.py"?$/ }

    # what a test and the file it is named after have in common
    function get_stem(path) {
      path = get_name(path)
      sub(/\.[a-z]+$/, "", path)
      gsub(/-/, "_", path)
      sub(/^(test)?_+/, "", path)
      sub(/_test$/, "", path)
      return path
    }

    # a line is "<added> <removed> <path>", " delete mode <mode> <path>" or, of a file git does not track, "? <path>";
    # for the run form "= <path>" of every file as well
    # git alone says what is gone: a file without a line to read can also be an empty one or a link
    function read_change(line) {
      if (sub(/^= /, "", line)) {
        add_listed(line)
        return
      }
      if (line ~ /^ /) { if (sub(/^ delete mode [0-7]+ /, "", line)) gone[line]; return }
      if (sub(/^\? /, "", line)) delete gone[line]
      sub(/^[^\t]*\t[^\t]*\t/, "", line)
      if (!(line in changed)) changes[++change_count] = line
      changed[line]
    }

    # a folder counts by every end of its path, since a variable can hold what stands in front
    function add_listed(path,    end) {
      is_listed[path]
      listed = listed "\n" path
      if (!has_ending(path)) by_other[get_name(path)] = by_other[get_name(path)] path "\n"
      while (sub(/\/[^\/]*$/, "", path) && !(path in is_folder))
        for (end = path; !(end in is_folder); sub(/^[^\/]*\//, "", end)) is_folder[end]
    }

    function start_file(heading) {
      is_old = index(heading, old ":") == 1
      if (is_old || new != "") sub(/^[^:]*:/, "", heading)
      file = heading
      statement = ""
    }

    function add_file(path) {
      known[path]
      files[++file_count] = path
      by_name[get_name(path)] = by_name[get_name(path)] path "\n"
      if (is_test(path)) test_folders[get_folder(path)]
      else by_stem[get_stem(path)] = by_stem[get_stem(path)] path "\n"
    }

    function keep(way, token) {
      if ((file, way, token) in kept) return
      kept[file, way, token]
      reader[++kept_count] = file
      ways[kept_count] = way
      tokens[kept_count] = token
    }

    function read_line(line,    count, i, words, is_load, loaded) {
      is_read[file]
      if (line ~ /^[ \t]*#/) return
      if (exported != "") { read_needs(line); read_open(line) }
      if (statement != "" || line ~ /import/) read_imports(line)
      is_load = file ~ /\.(bats|bash)$/ && line ~ /(^|[ \t;{])load[ \t]/
      if (exported == "" && !is_load && line !~ /\.[a-z]|\//) return
      loaded = is_load ? get_loaded(line) : ""
      count = split(line, words, /[][ \t"\047`$(){}<>|&;,=:*?!#%^+~\\]+/)
      for (i = 1; i <= count; i++) read_word(words[i], is_load, loaded)
    }

    # keeps a word that can name a file; on a line that loads, every word can, without an ending too
    function read_word(token, is_load, loaded,    name) {
      sub(/\.+$/, "", token)
      name = get_name(token)
      if (is_load && name !~ /\.(sh|bash)$/) {
        # any other word of the line only may be a helper
        if (token == loaded) is_named[file, token ".bash"]
        keep("name", token ".bash")
      } else if (has_ending(name) || (token ~ /\// && name in script_name)) {
        is_named[file, token]
        keep("name", token)
      }
      if (name in by_other) keep("other", token)
    }

    # the last word of what a load command of the line loads
    function get_loaded(line,    count, words) {
      if (!match(line, /(^|[;{])[ \t]*load[ \t]+[^ \t;|&]+/)) return ""
      count = split(substr(line, RSTART, RLENGTH), words, /[^A-Za-z0-9_.\/-]+/)
      return words[count] == "" ? words[count - 1] : words[count]
    }

    # what no digest covers, by its words, and the exported variables a line names
    function read_needs(line,    count, i, words) {
      if (line ~ outward) uses_outward[file]
      count = split(line, words, /[^A-Za-z0-9_]+/)
      for (i = 1; i <= count; i++) if (words[i] in is_exported) names_variable[file, words[i]]
    }

    # what can lead to more files than it names: a search, a folder, and a name that a pattern or a variable completes
    function read_open(line,    count, i, words, word, is_path) {
      if (line ~ searching) searches[file]
      if (line !~ /[*?[{\/]/) return
      count = split(get_signs(line), words, /[][ \t"\047`(){}<>|&;,=:!#%^+~\\]+/)
      for (i = 1; i <= count; i++) {
        word = words[i]
        is_path = word ~ /\//
        sub(/^.*\.\.?\//, "", word)
        sub(/^\$?\/+/, "", word)
        sub(/\/+$/, "", word)
        if (is_path && word in is_folder) names_folder[file]
        if (word ~ (is_path ? "[*?]|[$].*[A-Za-z0-9]|[A-Za-z0-9].*[$]" : "[*?].*[A-Za-z0-9]|[A-Za-z0-9].*[*?]"))
          open_names[file] = open_names[file] word "\n"
      }
    }

    # the line with $ for each variable, * for a list in braces and ? for one in brackets, and without what names no file to
    # read: a condition between [[ and ]] with no command in it and no test of a file on its line, and the folders that
    # mkdir makes
    function get_signs(line) {
      gsub(/mkdir [^;&|]*/, " ", line)
      if (line !~ /\[\[.*[ \t]-([a-hkprsuwxGLNOS]|[no]t|ef)[ \t]/) gsub(/\[\[[ \t]([^](`]|\][^](`])*\]\]/, " ", line)
      while (gsub(/\$[{][^{}]*[}]/, "$", line)) continue
      gsub(/\$[A-Za-z0-9_]+/, "$", line)
      gsub(/[{][^{} \t"\047]*(,|\.\.)[^{} \t"\047]*[}]/, "*", line)
      gsub(/\[[^][ \t"\047\/*.]*\]/, "?", line)
      # a pattern goes on with the path in quotes in front of it
      while (match(line, /\/[^ \t"\047\/]*["\047][*?]/)) line = substr(line, 1, RSTART + RLENGTH - 3) substr(line, RSTART + RLENGTH - 1)
      return line
    }

    # Python in a file of its own, in a here-document or behind -c; a bracket or a backslash carries a statement on
    function read_imports(line,    count, i, parts) {
      sub(/[ \t]#.*/, "", line)
      count = split(line, parts, /[;"\047]/)
      for (i = 1; i <= count; i++) {
        if (i > 1 && parts[i - 1] ~ /import_module\($/) keep_module(parts[i])
        if (statement == "" && parts[i] !~ /^[ \t]*(from[ \t]+[A-Za-z0-9_.]+[ \t]+import|import[ \t]+[A-Za-z_])/) continue
        statement = statement " " parts[i]
        if (statement ~ /\\$/ || (statement ~ /\(/ && statement !~ /\)/)) continue
        keep_statement(statement)
        statement = ""
      }
    }

    # a name taken from a module can be a module of its own
    function keep_statement(text,    count, i, words, origin) {
      gsub(/[(),\\]/, " ", text)
      count = split(text, words, " ")
      origin = words[1] == "from" ? words[2] : ""
      for (i = origin == "" ? 2 : 4; i <= count; i++) {
        if (words[i] == "as") { i++; continue }
        if (origin != "") keep_module(origin)
        keep_module(origin (origin ~ /[^.]$/ ? "." : "") words[i])
      }
    }

    # the files of a module and of the packages around it; = marks a path from the top on
    function keep_module(module,    path) {
      path = module
      sub(/^\.+/, "", path)
      gsub(/\./, "/", path)
      if (module ~ /^\./) path = "=" get_package(length(module) - length(path)) path
      sub(/\/$/, "", path)
      keep("import", path ".py")
      for (; path != "" && path != "="; sub(/\/?[^\/]*$/, "", path)) keep("import", path "/__init__.py")
    }

    # the folder of the file, one further up for every dot after the first
    function get_package(dots,    folder) {
      folder = get_folder(file)
      for (; dots > 1; dots--) sub(/[^\/]*\/$/, "", folder)
      return folder
    }

    function get_same_end(token, path,    a, b, n, m, same) {
      n = split(token, a, "/")
      m = split(path, b, "/")
      for (same = 0; same < n && same < m && a[n - same] == b[m - same]; same++) continue
      return same
    }

    function get_same_folders(one, other,    a, n, i, same) {
      n = split(get_folder(one), a, "/")
      for (i = 1; i < n; i++) if (index("/" get_folder(other), "/" a[i] "/")) same++
      return same + 0
    }

    # of the listed paths those that share most of the end with the token, and of these most folders with its reader
    function get_meant(from, list, token, least,    paths, count, i, end, score, best, meant) {
      count = split(list, paths, "\n")
      best = -1
      for (i = 1; i < count; i++) {
        end = get_same_end(token, paths[i])
        score = end * 1000 + get_same_folders(from, paths[i])
        if (end < least || score < best) continue
        meant = (score > best ? "" : meant) paths[i] "\n"
        best = score
      }
      return meant
    }

    function join(way, from, targets,    paths, count, i) {
      count = split(targets, paths, "\n")
      for (i = 1; i < count; i++) {
        if (paths[i] == from) continue
        users[way, paths[i]] = users[way, paths[i]] from "\n"
        used[way, from] = used[way, from] paths[i] "\n"
      }
    }

    function join_token(way, from, token,    path, list, meant) {
      if (token ~ /^=/) {
        path = substr(token, 2)
        if (way == "other" ? path in is_listed : path in known) join(way, from, path "\n")
        return
      }
      list = way == "other" ? get_list(by_other, get_name(token)) : get_list(by_name, get_name(token))
      # a word without a dot or a slash tells no folder: it can mean each file of its name
      meant = token !~ /[.\/]/ ? list : get_meant(from, list, token, way == "import" ? split(token, path_parts, "/") : 1)
      # a module that is not found is mostly one of the language
      if (meant == "" && way == "name" && (from, token) in is_named) names_unknown[from]
      join(way, from, meant)
    }

    # the files a test runner loads by their place, with those that hold its settings
    function join_place(test,    folder, i) {
      folder = get_folder(test)
      if (test ~ /\.bats$/) join_token("name", test, "=" folder "setup_suite.bash")
      while (test ~ /\.py$/) {
        join_token("name", test, "=" folder "conftest.py")
        for (i = 1; i <= setting_count; i++) join_token("other", test, "=" folder settings[i])
        if (folder == "") break
        sub(/[^\/]*\/$/, "", folder)
      }
    }

    function reach(path, names, far) {
      if (path in fewest && fewest[path] <= names) return
      fewest[path] = names
      queue[++queued] = path
      queue_names[queued] = names
      queue_far[queued] = far
      if (is_test(path) && !(path in gone)) take(path, far)
    }

    function take(test, far) {
      is_covered = 1
      if (!(test in nearest) || far < nearest[test]) nearest[test] = far
    }

    function reach_all(list, names, far,    paths, count, i) {
      count = split(list, paths, "\n")
      for (i = 1; i < count; i++) reach(paths[i], names, far)
    }

    # any number of imports and at most one script that names the file; a test that is only named leads no further
    function walk(start,    i, paths, count) {
      split("", fewest)
      queued = is_covered = 0
      count = split(get_list(users, "stem" SUBSEP start), paths, "\n")
      for (i = 1; i < count; i++) take(paths[i], 0)
      reach(start, 0, 0)
      for (i = 1; i <= queued; i++) {
        reach_all(get_list(users, "import" SUBSEP queue[i]), queue_names[i], queue_far[i] + 1)
        if (queue_names[i] < 2 && (i == 1 || !is_test(queue[i])))
          reach_all(get_list(users, "name" SUBSEP queue[i]), queue_names[i] + 1, queue_far[i] + 1)
      }
    }

    # the words and the variables that count are those of the test and of its helpers
    function get_needs(test,    i, nth, count, own, names) {
      count = get_own(test, own)
      for (nth = 1; nth <= exported_count; nth++)
        for (i = 1; i <= count; i++) if ((own[i], exported_names[nth]) in names_variable) { names = names " " exported_names[nth]; break }
      set_ties(test)
      return "\t" get_reason(own, count) "\t" (names == "" ? "-" : substr(names, 2)) ties
    }

    # why the pass of a test is not kept, by the files that count as its own; - for no reason
    function get_reason(own, count,    i, reason) {
      reason = "-"
      for (i = 1; i <= count; i++) {
        if (own[i] in uses_outward) return "it uses the network, a database, other processes or the clock"
        # a link or an empty file has no line to read
        if (own[i] in names_unknown || !(own[i] in is_read)) reason = "a file it reads was not found"
        else if (reason == "-" && leads_on(own[i])) reason = "it may read files through a folder or a pattern"
      }
      return reason
    }

    # true when a word of the file can lead to files of the repository that it does not name
    function leads_on(path,    count, i, words) {
      if (path in searches || path in names_folder) return 1
      count = split(get_list(open_names, path), words, "\n")
      for (i = 1; i < count; i++) if (is_met(words[i])) return 1
      return 0
    }

    # true when a file or a folder of the repository fits the open name
    function is_met(name,    pattern) {
      if (name in met) return met[name]
      pattern = name
      gsub(/\./, "[.]", pattern)
      gsub(/[*$]+/, "[^/\n]*", pattern)
      gsub(/\?/, "[^/\n]", pattern)
      return met[name] = listed ~ ("[/\n]" pattern "([/\n]|$)")
    }

    # lists in own the test and its helpers, those of a helper too, and returns how many they are
    function get_own(test, own,    i, nth, count, total, paths, is_own) {
      own[count = 1] = test
      is_own[test]
      for (i = 1; i <= count; i++) {
        total = split(get_list(used, "name" SUBSEP own[i]) get_list(used, "import" SUBSEP own[i]), paths, "\n")
        for (nth = 1; nth < total; nth++) {
          if (!is_helper(paths[nth]) || paths[nth] in is_own) continue
          is_own[paths[nth]]
          own[++count] = paths[nth]
        }
      }
      return count
    }

    # a file that lies elsewhere is what the test is about
    function is_helper(path) { return path ~ /(\.bash|(^|\/)conftest\.py)$/ || is_among_tests(path) }

    # below a folder that holds a test, the top for its own files alone, or below one with the name of tests
    function is_among_tests(path,    folder) {
      if (path ~ /(^|\/)tests?\//) return 1
      folder = get_folder(path)
      do {
        if (folder in test_folders) return 1
        sub(/[^\/]*\/$/, "", folder)
      } while (folder != "")
      return 0
    }

    # the files whose change brings the test, found by walk() from its other end, and those of another kind they name
    function set_ties(test,    i) {
      split("", fewest)
      split("", is_tied)
      queued = 0
      ties = ""
      tie(test, 0, 1)
      tie_all(get_list(used, "stem" SUBSEP test), 0, "never")
      for (i = 1; i <= queued; i++) {
        tie_all(get_list(used, "import" SUBSEP queue[i]), queue_names[i], "always")
        if (queue_names[i] > 1) continue
        tie_all(get_list(used, "name" SUBSEP queue[i]), queue_names[i] + 1, "no test")
        tie_all(get_list(used, "other" SUBSEP queue[i]), queue_names[i] + 1, "never")
      }
    }

    function tie(path, names, is_open) {
      if (!(path in is_tied)) ties = ties "\t" path
      is_tied[path]
      if (!is_open || (path in fewest && fewest[path] <= names)) return
      fewest[path] = names
      queue[++queued] = path
      queue_names[queued] = names
    }

    # which of the listed files lead further: always, never, or those that are no test
    function tie_all(list, names, leads,    paths, count, i) {
      count = split(list, paths, "\n")
      for (i = 1; i < count; i++) tie(paths[i], names, leads == "always" || (leads == "no test" && !is_test(paths[i])))
    }

    # numbered lines follow a name: anything else is what git says about a file it did not read
    function stop(line) {
      if (title != "") print title > "/dev/stderr"
      if (line != "") print line > "/dev/stderr"
      is_unread = 1
      exit 1
    }

    BEGIN {
      is_change = 1
      ending = "\\.(" endings ")\"?$"
      exported_count = split(exported, exported_names, " ")
      setting_count = split("pytest.ini pyproject.toml setup.cfg tox.ini", settings, " ")
      # bash sets _ anew for every command
      for (i = 1; i <= exported_count; i++) if (exported_names[i] != "_") is_exported[exported_names[i]]
      outward = "curl|wget|ssh|scp|nc|gh|http|urllib|socket|requests|localhost|psql|initdb|createdb|pg_ctl|postgres|" \
        "sqlite3?|psycopg2?|docker|ps|pgrep|pkill|kill|lsof|launchctl|sysctl|uptime|nohup|disown|wait|date|sleep|time|" \
        "datetime|mmin|mtime|newer|SECONDS|EPOCHSECONDS|EPOCHREALTIME|RANDOM|" \
        "httpx|aiohttp|asyncpg|mysql|redis(-cli)?|npm|pip3?|ping|dig|rsync|killall|" \
        "git([^A-Za-z0-9_-].*)?[^A-Za-z0-9_-](fetch|pull|clone|push|ls-remote|submodule|" \
        "remote([^A-Za-z0-9_-].*)?[^A-Za-z0-9_-]update)"
      outward = "(^|[^A-Za-z0-9_-])(" outward ")([^A-Za-z0-9_-]|$)|https?://|127\\.0\\.0\\.1|\\$!|[^&>|]&[ \t]*$"
      searching = "find|ls|ls-files|ls-tree|rg|tar|glob|rglob|iterdir|listdir|scandir|walk|copytree|" \
        "(cp|diff|grep)[^A-Za-z0-9_-]+(-[^ \t]+[ \t]+)*(-[A-Za-z]*[Rra][A-Za-z]*|--recursive)"
      searching = "(^|[^A-Za-z0-9_-])(" searching ")([^A-Za-z0-9_-]|$)|[ \t][*]([ \t;|<]|$)"
    }
    /^$/ { if (title != "") stop(""); is_change = 0; is_heading = 1; next }
    is_change { read_change($0); next }
    is_heading { is_heading = 0; title = $0; start_file(title); next }
    !/^[0-9]+:/ { stop($0) }
    { title = "" }
    /^1:#!.*(sh|bats|python[0-9.]*)([^A-Za-z0-9_.]|$)/ && file !~ /\.[^\/]*$/ { script[file]; script_name[get_name(file)] }
    is_old || !is_code(file) { next }
    !(file in known) { add_file(file) }
    { read_line(substr($0, index($0, ":") + 1)) }

    END {
      if (is_unread) exit 1
      if (title != "") stop("")
      # a changed file without a line, a gone one too, is still what a reference or a test of its name means
      for (i = 1; i <= change_count; i++) if (is_code(changes[i]) && !(changes[i] in known)) add_file(changes[i])
      for (i = 1; i <= kept_count; i++) join_token(ways[i], reader[i], tokens[i])
      for (i = 1; i <= file_count; i++) {
        if (!is_test(files[i]) || files[i] in gone) continue
        test_count++
        join("stem", files[i], get_meant(files[i], get_list(by_stem, get_stem(files[i])), "", 0))
        join_place(files[i])
      }
      for (i = 1; i <= change_count; i++) {
        if (!is_code(changes[i])) { print "unjudged\t0\t" changes[i]; continue }
        walk(changes[i])
        # a test covers itself unless it is gone, and then nobody owes it a test
        if (!is_covered && !is_test(changes[i])) print "uncovered\t0\t" changes[i]
      }
      for (test in nearest) print "test\t" nearest[test] "\t" test (exported == "" ? "" : get_needs(test))
      print "total\t0\t" test_count + 0
    }
  '
}

# Prints the facts of the change, the nearest test first.
get_facts() {
  # some awks end a line at a zero byte
  print_sources | tr -d '\000' | relate | sort -t $'\t' -k1,1 -k2,2n -k3 \
    || fail_unanswered "the files of this change cannot be read"
}

# Sorts the facts into the lists of the answer.
load_answer() {
  local answer kind far path facts
  answer="$(get_facts)" || exit
  while read -r kind far path facts; do
    case "${kind}" in
      uncovered) UNCOVERED+=("${path}") ;;
      unjudged) UNJUDGED+=("${path}") ;;
      total) TOTAL="${path}" ;;
      *)
        if ((far == 0 || ${#PICKED[@]} < LIMIT)); then
          PICKED+=("${path}")
          FACTS+=("${facts}")
        else
          OMITTED+=("${path}")
        fi
        ;;
    esac
  done <<<"${answer}"
}

# True when the run form takes the answer: the working tree, up to LIMIT files, and no name in the quotes of git.
can_run() {
  local test
  [[ -z "${NEW}" ]] && ((${#PICKED[@]} <= LIMIT)) || return 1
  for test in ${PICKED[@]+"${PICKED[@]}"}; do [[ "${test}" != \"* ]] || return 1; done
}

# True when the project says at which step its whole suite runs: that run is what catches a wrong reuse.
is_reused_here() { [[ -f "${SETTING_FILE}" ]] && grep -Eq '^whole_suite[[:space:]]*=[[:space:]]*"?[^"#[:space:]]' "${SETTING_FILE}"; }

# Prints the tests to run and their call, for the base in $1.
print_picked() {
  local call title="Run these ${#PICKED[@]} test files:"
  ((${#PICKED[@]} > 0)) || return 0
  ((${#PICKED[@]} > 1)) || title="Run this test file:"
  print_list "${title}" "${PICKED[@]}"
  if is_reused_here && can_run; then
    call="$(print_word "${SCRIPT_DIR}/ga-tests.sh") run"
    [[ -z "${1-}" ]] || call+=" $(print_word "$1")"
    print_list "The call:" "${call}"
  else
    print_calls "${PICKED[@]}"
  fi
}

# Runs the tests that have no pass to reuse. With one left to run it starts anew in a heavy slot, base in $1: what another
# session ran during the wait is not run again.
run_picked() {
  local _ga_nth
  load_passes
  if ((LEFT > 0)) && [[ "${FORM}" == run ]]; then
    exec "${SCRIPT_DIR}/ga-wait.sh" run heavy -- "${SCRIPT_DIR}/ga-tests.sh" run-in-slot "$@"
  fi
  open_record
  is_reused_here || printf 'Nothing is reused here: %s does not say at which step the whole suite runs.\n' "${SETTING_FILE}"
  for ((_ga_nth = 0; _ga_nth < ${#PICKED[@]}; _ga_nth++)); do
    if [[ -z "${FOUND[_ga_nth]}" ]]; then
      run_test "${_ga_nth}"
    else
      printf 'Passed before on the same content, not run again: %s (%s)\n' "${PICKED[_ga_nth]}" "${FOUND[_ga_nth]}"
    fi
  done
  echo
}

# Settles for each test file of the answer whether it is left to run. The locale is the caller's from here on.
load_passes() {
  local _ga_nth
  if [[ -n "${CALLER_LOCALE}" ]]; then export LC_ALL="${CALLER_LOCALE}"; else unset -v LC_ALL; fi
  VERSIONS="$(print_versions 2>&1)"
  for ((_ga_nth = 0; _ga_nth < ${#PICKED[@]}; _ga_nth++)); do
    load_pass "${_ga_nth}"
    [[ -n "${FOUND[_ga_nth]}" ]] || LEFT=$((LEFT + 1))
  done
}

print_versions() {
  set +e
  uname -srm
  bash --version
  python3 --version
  bats --version
  python3 -m pytest --version
  return 0
}

# Settles for test file $1 of the answer the digest of its run, or why it has none, and when it passed before.
load_pass() {
  local _ga_nth="$1" _ga_reason _ga_state=0
  _ga_reason="${FACTS[_ga_nth]%%$'\t'*}" DIGESTS[_ga_nth]="" FOUND[_ga_nth]=""
  if [[ "${_ga_reason}" == - ]]; then
    _ga_reason=""
    DIGESTS[_ga_nth]="$(get_digest "${_ga_nth}")" || _ga_state=$?
    ((_ga_state == 0)) || _ga_reason="a file it reads was not found"
    ((_ga_state != 2)) || _ga_reason="a variable it names can hold a secret"
    ((_ga_state != 3)) || _ga_reason="${NO_STORE}"
  fi
  REASONS[_ga_nth]="${_ga_reason}"
  [[ -n "${DIGESTS[_ga_nth]}" && "${GA_TESTS_REUSE:-on}" == on && -z "${GA_WIDE_TESTS+set}" ]] && is_reused_here || return 0
  FOUND[_ga_nth]="$(use_store passes_find "${DIGESTS[_ga_nth]}")" || return 0
  FOUND[_ga_nth]="${FOUND[_ga_nth]% *}"
}

# Calls a function of the store of passes.
use_store() (
  load_store && "$@"
)

# What a project sets in the environment is dropped before the store is loaded: a repository could lead it to passes of
# its own. Without that drop there is no store.
load_store() {
  load_line && line_drop_project_env || return
  # shellcheck source-path=SCRIPTDIR source=lib/test-passes.sh
  source "${SCRIPT_DIR}/lib/test-passes.sh"
}

load_line() {
  # shellcheck source-path=SCRIPTDIR source=../hooks/lib/line-store.sh
  source "${SCRIPT_DIR}/../hooks/lib/line-store.sh"
}

# Prints the digest of the run of test file $1 of the answer. Status as passes_get_digest, and 3 = no store. The variables
# that count are the caller's, which the test gets: their values are read before the store is loaded.
get_digest() (
  _ga_values=()
  IFS=$'\t' read -r _ga_reason _ga_names _ga_ties <<<"${FACTS[$1]}"
  IFS=$'\t' read -r -a _ga_ties <<<"${_ga_ties}"
  IFS=' ' read -r -a _ga_names <<<"PYTEST_ADDOPTS ${_ga_names#-}"
  for _ga_name in "${_ga_names[@]}"; do
    [[ -z "${!_ga_name+set}" ]] || _ga_values+=("${_ga_name}=${!_ga_name}")
  done
  _ga_call="$(get_call "${PICKED[$1]}")" _ga_limit="${BATS_TEST_TIMEOUT:-none}"
  load_store || exit 3
  ((${#_ga_values[@]} == 0)) || export "${_ga_values[@]}"
  passes_get_digest "${_ga_call}" "${VERSIONS}" "${_ga_limit}" "${_ga_names[@]}" -- "${_ga_ties[@]}"
) 2>/dev/null

# Prints the call of test file $1, a word on each line.
get_call() {
  local test="$1"
  [[ "${test}" != -* ]] || test="./${test}"
  if [[ "${test}" == *.bats ]]; then printf '%s\n' bats --tap "${test}"; else printf '%s\n' python3 -m pytest "${test}"; fi
}

# Runs test file $1 of the answer. Its pass is taken away before, since a run that is cut off does nothing after, and
# again after a failure: another session can have kept one meanwhile, and this time what the store says is true.
run_test() {
  local _ga_reason="${REASONS[$1]}" _ga_started="${SECONDS}" _ga_doubt="" _ga_state=0
  if [[ -n "${DIGESTS[$1]}" ]] && ! use_store passes_delete "${DIGESTS[$1]}" 2>/dev/null; then
    _ga_reason="${NO_STORE}"
  fi
  printf '\nRunning: %s\n' "${PICKED[$1]}"
  { _ga_doubt="$(start_test "${PICKED[$1]}" 4>&- | pass_on 3>&1 1>&4 4>&-)"; } 4>&1 || _ga_state=$?
  if ((_ga_state != 0)); then
    settle_failure "$1"
    return
  fi
  PASSED=$((PASSED + 1))
  is_reused_here || return 0
  _ga_reason="${_ga_reason:-${_ga_doubt:-$(keep_pass "$1" "$((SECONDS - _ga_started))" || true)}}"
  [[ -z "${_ga_reason}" ]] || printf 'Passed, not kept for reuse: %s, because %s\n' "${PICKED[$1]}" "${_ga_reason}"
}

# Has the record of this run saved at the end of the script, one that a signal brings too, and settles what is known of it
# before the first test starts.
open_record() {
  local load project
  load="$(get_load)" || load=failed
  project="$(get_project)" || project=-
  RECORD="reused=$((${#PICKED[@]} - LEFT)) selected=${#PICKED[@]} total=${TOTAL} load=${load} project=${project}"
  trap 'save_record || true' EXIT
}

# Prints how loaded the machine was over the last minute, or failed.
get_load() (
  # shellcheck source-path=SCRIPTDIR source=../hooks/lib/machine-state.sh
  source "${SCRIPT_DIR}/../hooks/lib/machine-state.sh" && signs="$(machine_get_signs)" || exit
  machine_get_word "${signs}" load
) 2>/dev/null

# Prints the project's name as the width guard has it in its own record, so that the two can be read together.
get_project() {
  python3 -I -S -c 'import sys
sys.path.insert(0, sys.argv[1])
from wide_tests import get_project_name, get_repository
print(get_project_name(get_repository(sys.argv[2])))' "${SCRIPT_DIR}/../hooks/lib" "${PWD}" 2>/dev/null
}

# Adds the line of this run to the record, beside the one of the width guard. A line that cannot be written changes no
# result.
# ponytail: grows without a limit, by some megabytes a year; rotate it once something reads the count
save_record() (
  load_line && logs="$(line_get_dir)" || exit
  logs="${logs%/data/*}/logs"
  mkdir -p -- "${logs}" && ended_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)" || exit
  printf '%s seconds=%s passed=%s failed=%s %s\n' "${ended_at}" "$((SECONDS - STARTED))" "${PASSED}" "${FAILED}" "${RECORD}" \
    >>"${logs}/test-runs.log"
) 2>/dev/null

# Turns the subshell it is called in into the call of test file $1.
start_test() {
  local -a _ga_call=()
  read -r -d '' -a _ga_call <<<"$(get_call "$1" || true)" || true
  exec "${_ga_call[@]}" </dev/null 2>&1
}

settle_failure() {
  FAILED=$((FAILED + 1))
  printf 'Failed: %s\n' "${PICKED[$1]}"
  if [[ "${REASONS[$1]}" == "${NO_STORE}" ]] \
    || { [[ -n "${DIGESTS[$1]}" ]] && ! use_store passes_delete "${DIGESTS[$1]}"; }; then
    printf 'Failed, but an earlier pass may still be kept for reuse: %s, because %s\n' "${PICKED[$1]}" "${NO_STORE}"
  fi
}

# Keeps the pass of test file $1 of the answer, which took $2 seconds; prints why if it cannot.
keep_pass() {
  local _ga_digest
  _ga_digest="$(get_digest "$1")" || true
  if [[ "${_ga_digest}" != "${DIGESTS[$1]}" ]]; then
    echo "a file changed while it ran"
  elif ! use_store passes_save "${_ga_digest}" "${PICKED[$1]}" "$2"; then
    echo "${NO_STORE}"
  fi
}

# Passes the output of a test file on, and prints to descriptor 3 what speaks against a pass of all its tests: a skipped
# one, or no line of its program that tells of a passed one and of nothing else. By bytes: in the caller's locale some
# awks stop at one that is no text.
pass_on() {
  # shellcheck disable=SC2016  # the program's own fields
  LC_ALL=C awk '
    { print; fflush() }
    /^ok [0-9]+ .*# skip/ || /^(=+ )?([0-9]+ [a-z]+, )*[0-9]+ skipped/ { is_skipped = 1 }
    /^ok [0-9]+ / || /^(=+ )?[0-9]+ passed(, [0-9]+ warnings?)? in / { is_passed = 1 }
    END {
      if (is_skipped) print "it skipped a test" > "/dev/fd/3"
      else if (!is_passed) print "its output does not say that every test passed" > "/dev/fd/3"
    }
  '
}

# Prints what the answer leaves out, does not cover and cannot see.
print_limits() {
  local title
  if ((${#PICKED[@]} == 0 && ${#UNCOVERED[@]} > 0)); then
    printf '%s %s\n\n' "No test found by name or by reference. Look for one yourself; if there is none, say so in one" \
      "\`concerns\` item."
  fi
  title="Left out, over the limit of ${LIMIT} files; do not run them and give their number in one \`concerns\` item; where"
  print_list "${title} the change is to a safety control, run them too:" ${OMITTED[@]+"${OMITTED[@]}"}
  print_list "Changed, and no test covers it:" ${UNCOVERED[@]+"${UNCOVERED[@]}"}
  print_list "Changed, and not judged, because only shell and Python files are read here; look for their tests yourself:" \
    ${UNJUDGED[@]+"${UNJUDGED[@]}"}
  printf '%s\n' "Found by name and by reference only: a test that reaches a changed file in another way is not named here."
}

# Prints title $1 and the paths below it, nothing without a path.
print_list() {
  (($# > 1)) || return 0
  printf '%s\n' "$1"
  # not "${@:2}": bash 3.2 makes one word of it where IFS holds no space
  shift
  printf '  %s\n' "$@"
  echo
}

# Prints the calls for the given tests, of LIMIT files at most: those for the bats files, then those for the Python files.
# Each takes a heavy slot of its own: hooks/enforce-heavy-command.sh refuses one that is started directly, and a command
# with more files than LIMIT, those of all its calls taken together.
print_calls() {
  local test nth in_slot bats_files=0 python_files=0 title="The call, from the top of the repository:"
  local -a bats=() python=() calls
  in_slot="$(print_word "${SCRIPT_DIR}/ga-wait.sh") run heavy --"
  for test in "$@"; do
    case "${test}" in
      *.bats | *.bats\")
        nth=$((bats_files++ / LIMIT))
        bats[nth]="${bats[nth]:-${in_slot} bats} $(print_word "${test}")"
        ;;
      *)
        nth=$((python_files++ / LIMIT))
        python[nth]="${python[nth]:-${in_slot} python3 -m pytest} $(print_word "${test}")"
        ;;
    esac
  done
  calls=(${bats[@]+"${bats[@]}"} ${python[@]+"${python[@]}"})
  ((${#calls[@]} == 1)) || title="The calls, from the top of the repository, each as a command of its own:"
  print_list "${title}" "${calls[@]}"
}

# Prints path $1 as one word of a shell; one that git put in quotes keeps its backslash forms.
print_word() {
  local word="$1" open="'" quote="'" joint
  if [[ "${word}" == \"* ]]; then word="${word:1:${#word}-2}" open="\$'"; fi
  [[ "${word}" != -* ]] || word="./${word}"
  if [[ "${open}" == "${quote}" && "${word}" =~ ^[[:alnum:]_./-]+$ ]]; then
    printf '%s' "${word}"
    return
  fi
  joint="'\"'\"${open}"
  printf '%s' "${open}${word//${quote}/${joint}}'"
}

main "$@"
