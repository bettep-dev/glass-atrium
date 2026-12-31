#!/usr/bin/env bash
# ga-tests.sh — lists the tests that belong to a change read from git and prints the call that runs them. usage() below
# is the contract. It goes by names and references alone, so each answer also names what it left out or could not judge.
# shellcheck disable=SC2310  # a function called in a condition answers by its status
set -Eeuo pipefail
IFS=$'\n\t'
# paths and lines are bytes
export LC_ALL=C

readonly LIMIT=20
readonly EXIT_USAGE=64 EXIT_NO_ANSWER=69
readonly ENDINGS='sh|bash|bats|py'

# The commits a change lies between, an empty NEW for the working tree, and git's own list of the change.
OLD="" NEW="" CHANGED=""
PICKED=() OMITTED=() UNCOVERED=() UNJUDGED=()

usage() {
  local endings=".${ENDINGS//|/, .}"
  endings="${endings%, *} or ${endings##*, }"
  cat <<TEXT
Usage, inside a repository: ga-tests.sh [<base> [<head>]]

Lists the tests that belong to a change and prints the call that runs them. It runs nothing. Without a base it reads
the working tree, with one the branch since that base. The branch ends with what is not committed yet; with a head it
ends there, and only commits are read.

These tests belong to a changed shell or Python file, the nearest first:
  the file itself, where it is a test, and the tests of the same name
  the tests that name, load or import it; an import counts through other Python modules too
  the tests that do so with a script that names it
Over ${LIMIT} files the farthest are left out and named; a changed test and a test of the same name always stay.

A shell or Python file ends in ${endings}, or it has no ending and a first line that names a shell or
Python. A test is a .bats file, or a Python file named test_*.py or *_test.py.

Names are all it goes by: it does not see a test that reaches a file in another way, and it lists a changed file of any
other kind without judging it.

Exit status: 0 an answer, also when no test was found · ${EXIT_USAGE} usage · ${EXIT_NO_ANSWER} no change, or one git cannot read
TEXT
}

fail() {
  (printf 'ga-tests: %s\n' "$2") >&2 || true
  exit "$1"
}

fail_unanswered() { fail "${EXIT_NO_ANSWER}" "$1"; }

main() {
  local argument facts
  for argument in "$@"; do
    case "${argument}" in
      -h | --help) usage && return ;;
      -*) fail "${EXIT_USAGE}" "unknown option (see --help)" ;;
      *) ;;
    esac
  done
  (($# < 3)) || fail "${EXIT_USAGE}" "a base and a head at most (see --help)"
  enter_top
  load_change "$@"
  # some awks end a line at a zero byte
  facts="$(print_sources | tr -d '\000' | relate | sort -t $'\t' -k1,1 -k2,2n -k3)" \
    || fail_unanswered "the files of this change cannot be read"
  load_answer "${facts}"
  print_answer
}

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
  printf '%s\n\n' "${CHANGED}"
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

# Turns the sources into the facts of the answer, a line each: test, distance and path · uncovered or unjudged, 0, path.
relate() {
  # shellcheck disable=SC2016  # the program's own fields
  awk -v old="${OLD}" -v new="${NEW}" -v endings="${ENDINGS}" '
    function get_name(path) { sub(/.*\//, "", path); return path }
    function get_folder(path) { return substr(path, 1, length(path) - length(get_name(path))) }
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

    # a line is "<added> <removed> <path>", " delete mode <mode> <path>" or, of a file git does not track, "? <path>"
    # git alone says what is gone: a file without a line to read can also be an empty one or a link
    function read_change(line) {
      if (line ~ /^ /) { if (sub(/^ delete mode [0-7]+ /, "", line)) gone[line]; return }
      if (sub(/^\? /, "", line)) delete gone[line]
      sub(/^[^\t]*\t[^\t]*\t/, "", line)
      if (!(line in changed)) changes[++change_count] = line
      changed[line]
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
      if (!is_test(path)) by_stem[get_stem(path)] = by_stem[get_stem(path)] path "\n"
    }

    function keep(way, token) {
      if ((file, way, token) in kept) return
      kept[file, way, token]
      reader[++kept_count] = file
      ways[kept_count] = way
      tokens[kept_count] = token
    }

    function read_line(line,    count, i, token, name, words, is_load) {
      if (line ~ /^[ \t]*#/) return
      if (statement != "" || line ~ /import/) read_imports(line)
      is_load = file ~ /\.(bats|bash)$/ && line ~ /(^|[ \t;{])load[ \t]/
      if (!is_load && line !~ /\.[a-z]|\//) return
      count = split(line, words, /[][ \t"\047`$(){}<>|&;,=:*?!#%^+~\\]+/)
      for (i = 1; i <= count; i++) {
        token = words[i]
        sub(/\.+$/, "", token)
        name = get_name(token)
        if (is_load && name !~ /\.(sh|bash)$/) keep("name", token ".bash")
        else if (has_ending(name) || (token ~ /\// && name in script_name)) keep("name", token)
      }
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
      for (i = 1; i < count; i++) if (paths[i] != from) users[way, paths[i]] = users[way, paths[i]] from "\n"
    }

    function join_token(way, from, token,    path) {
      if (token ~ /^=/) {
        path = substr(token, 2)
        if (path in known) join(way, from, path "\n")
        return
      }
      join(way, from, get_meant(from, by_name[get_name(token)], token, way == "import" ? split(token, path_parts, "/") : 1))
    }

    # the files a test runner loads by their place
    function join_place(test,    folder) {
      folder = get_folder(test)
      if (test ~ /\.bats$/) join_token("name", test, "=" folder "setup_suite.bash")
      while (test ~ /\.py$/) {
        join_token("name", test, "=" folder "conftest.py")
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
      count = split(users["stem", start], paths, "\n")
      for (i = 1; i < count; i++) take(paths[i], 0)
      reach(start, 0, 0)
      for (i = 1; i <= queued; i++) {
        reach_all(users["import", queue[i]], queue_names[i], queue_far[i] + 1)
        if (queue_names[i] < 2 && (i == 1 || !is_test(queue[i])))
          reach_all(users["name", queue[i]], queue_names[i] + 1, queue_far[i] + 1)
      }
    }

    # numbered lines follow a name: anything else is what git says about a file it did not read
    function stop(line) {
      if (title != "") print title > "/dev/stderr"
      if (line != "") print line > "/dev/stderr"
      is_unread = 1
      exit 1
    }

    BEGIN { is_change = 1; ending = "\\.(" endings ")\"?$" }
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
        join("stem", files[i], get_meant(files[i], by_stem[get_stem(files[i])], "", 0))
        join_place(files[i])
      }
      for (i = 1; i <= change_count; i++) {
        if (!is_code(changes[i])) { print "unjudged\t0\t" changes[i]; continue }
        walk(changes[i])
        # a test covers itself unless it is gone, and then nobody owes it a test
        if (!is_covered && !is_test(changes[i])) print "uncovered\t0\t" changes[i]
      }
      for (test in nearest) print "test\t" nearest[test] "\t" test
    }
  '
}

# Sorts the facts into the lists of the answer; they come with the nearest test first.
load_answer() {
  local kind far path
  while read -r kind far path; do
    case "${kind}" in
      uncovered) UNCOVERED+=("${path}") ;;
      unjudged) UNJUDGED+=("${path}") ;;
      *) if ((far == 0 || ${#PICKED[@]} < LIMIT)); then PICKED+=("${path}"); else OMITTED+=("${path}"); fi ;;
    esac
  done <<<"$1"
}

print_answer() {
  local title="Run these ${#PICKED[@]} test files:"
  if ((${#PICKED[@]} > 0)); then
    ((${#PICKED[@]} > 1)) || title="Run this test file:"
    print_list "${title}" "${PICKED[@]}"
    print_calls "${PICKED[@]}"
  elif ((${#UNCOVERED[@]} > 0)); then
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
# hooks/enforce-heavy-command.sh refuses a command with more files than that, those of all its calls taken together.
print_calls() {
  local test nth bats_files=0 python_files=0 title="The call, from the top of the repository:"
  local -a bats=() python=() calls
  for test in "$@"; do
    case "${test}" in
      *.bats | *.bats\")
        nth=$((bats_files++ / LIMIT))
        bats[nth]="${bats[nth]:-bats} $(print_word "${test}")"
        ;;
      *)
        nth=$((python_files++ / LIMIT))
        python[nth]="${python[nth]:-python3 -m pytest} $(print_word "${test}")"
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
