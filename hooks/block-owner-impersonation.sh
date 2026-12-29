#!/usr/bin/env bash
# PreToolUse(Bash) — refuse an agent shell call that speaks as the owner.
#
# The owner acts through four doors an agent must not open for itself:
#   1. the monitor's owner routes (queue owner reads and answers, improvement approve/reject, model-config
#      writes, agent delete, dashboard update, outcome close, doc grouping and multi-export), which the
#      monitor's own page calls for the owner;
#   2. autoagent/daemon-apply.sh run with the operator actor (`--actor monitor-user`), which bypasses the
#      auto-tier gate because it is meant to be the owner's click;
#   3. the approval of a live trial's canary text (`glass-atrium approve-trial <key>`), which the owner
#      types into a terminal after reading the text;
#   4. `glass-atrium queue-answer`, which decides whether the Queue page may answer a permission prompt.
# The human owner path never passes through this hook: the browser page calls the monitor itself and the
# monitor server starts daemon-apply.sh as its own child, and the owner's own terminal is no agent
# session. An agent session has no owner business on any of the four, so its Bash call is refused
# before it runs. So is a call that could change what the fourth door rests on: the answer settings, and the
# live files of the permission hook, of its guards and of the glass-atrium command.
#
# Rows (each a case-insensitive ERE over the command text; the row name is the only datum the block echoes):
#   page-header   — the command writes a Sec-Fetch-Site header, or an Origin/Referer naming a loopback host
#                   (a client's own Referer flag included): headers the monitor's page sends, written by a command
#   owner-route   — a path that only the monitor page calls
#   page-mutation — PUT/DELETE on /api/model-config or /api/agents, as a flag, a method word, a line of curl's
#                   config or a client library's call (their reads stay open)
#   owner-trust   — the install-time monitor port pin the secret-scan approval lookup trusts, the
#                   integrity verdict the session-start [INTEGRITY] line compares with, the
#                   project-tools trust list the formatter and typecheck hooks read, and the folder that
#                   records who holds a named lock (lib/line-store.sh → _GA_LINE_DIR_NAME), named by a glob
#                   (names_line_by_glob below) or by a call that starts inside it (starts_in_line) as
#                   well; a command that only reads (is_plain_read below) may name them. Also a call that writes a
#                   digest record or the verdict by itself: the monitor's record:digest script, or a function of the
#                   steps that do so. A build, a database setup and an update, which run those steps, pass
#   owner-actor   — daemon-apply given --actor together with the operator actor token
#   owner-approval — the trial approval as a command runs it: the CLI verb after the CLI's name or
#                   before a key, the shell function behind it, the cycle's --approve-trial flag, and
#                   a call of the two Python functions that take and record it. A command that only
#                   reads may name them, and so may a test file's name (test/approve-trial-cli.bats)
#   answer-command — a run of `glass-atrium queue-answer`: the verb behind the CLI's name or a variable, or one of the
#                   two shell functions behind it
#   answer-settings — the switch and keys that hooks/lib/permission-answer.sh reads: the folder below /etc and the
#                   account's half below the data folder, one glob in a folder's name included
#   live-code     — a file of LIVE_FILES by its path in the install. A load of such a file and a run of the command file
#                   with a verb are taken out of the line before it is judged (names_live_code below): what stands
#                   beside them still counts, and so does every other row
# A command that only reads passes the three answer and live-code rows too.
# The page-header, owner-route and page-mutation rows apply only to a command that can speak HTTP (speaks_http below);
# those of SENDER_ROWS not to one that only reads, so a search for such a spelling stays open.
# speaks_http judges words, not calls, so these send nothing and are refused when they also name an owner route:
#   · a search or a message that names a client or a URL of HTTP_CLIENT: grep -rn "fetch('/api/queue/owner/" src ·
#     git commit -m "curl on /api/queue/owner/items is refused"
#   · a message, or a search made by git, with Node's module line and the word get or request (NODE_HTTP, NODE_SEND):
#     git log -S "import http from 'http'; get /api/queue/owner/items"
#
# Heuristic, like block-dangerous-commands.sh: it keeps the plain spellings out of an agent's reach. Not read here:
#   · a script or a curl config written to a file and run
#   · a value the shell or the script builds: a variable, a joined or formatted string, a $(...) inside it, an escape
#   · a library call through a variable or a bare imported name: s = requests.Session(); s.delete(u) · delete(u)
#   · a flag that a brace list or xargs supplies, a one-letter option inside a curl config, and a curl flag after an
#     unquoted $(a; b)
#   · a client that speaks_http does not name
#   · httpie's http with a scheme-less address behind a word that runs a command and is not in RUNS_COMMAND (stdbuf,
#     caffeinate), behind a keyword with an option of its own (time -p, command -p, exec -a x), or on the line of its
#     case pattern: case $a in b) http :4823/… ;; esac
# Every row but owner-actor also reads a name written with quotes or backslashes inside it (the text is matched a
# second time with those characters removed), and the owner-trust rows a name whose end or start is a glob. That
# is still spelling: a glob too wide to name the file, a name assembled from parts, and a copy that
# carries such a file inside a directory are not read, and nothing here makes the three files
# unwritable. Nor is the lock folder below a folder the command names alone (a find with -delete or a
# move of the whole data folder).
# Any project may have a folder called data, leases or entries, so where a glob for the lock folder stands in its path
# decides whether it is refused. The path is read as written, a .. as a part like any other. The glob counts
#   · anywhere, when it starts with ga-waiti or ends in -waiting-line
#   · right ahead of leases or entries, right behind data/ or a value and at the start of a path, when it starts with
#     ga-w
#   · right ahead of leases or entries and right behind data/, when it starts otherwise, and that in two cases only:
#       - the part two ahead of it is a hidden glob that fits the install's name (~/.*/data/*/leases/x), or a value with
#         data/ in between ("${ROOT}"/data/g*); there one of wildcards alone counts only right ahead of leases or entries
#       - the command, or the folder the call starts in, names the install or its data root. These name it, the path of
#         ga-wait.sh left out (names_harness says where): .glass anywhere; .g, .gl, .gla or .glas behind a slash or a
#         blank, with a wildcard right behind it; a word that starts with GA_ROOT or GA_DATA_ROOT; the data root's
#         absolute path, letter for letter as set or with every link in it resolved
# Every other glob passes, though it leads there:
#   · behind a cd into the data folder, or in a call that starts there, one that does not start with ga-w and has no
#     leases or entries right behind it: cd ~/.glass-atrium/data && mv g* /tmp/x
#   · one with a .. where data/ or the value would have to stand: mv ~/.glass-atrium/data/logs/../ga-w* /tmp/x ·
#     rm "${ROOT}"/x/../data/*/leases/x
#   · one of wildcards alone behind a value and data/, with no leases or entries right behind it:
#     mv "${ROOT}"/data/* /tmp/x
#   · one behind a ${...} with a brace inside it, which is not read as a value: rm "${A:-${B}}"/data/*/leases/x
#   · with ~/atrium-data as the data root, one in that path behind ~/ or $HOME/ or from the home folder:
#     rm ~/atrium-data/data/*/leases/x
#   · one behind a cd to another glob (cd ~/.*/data && rm */leases/x), to a variable or to a link to the install
# Where the three files are used, the port pin and the trust list count only as a regular file of the
# user's own that no one else can write (hook_owner_only_file). The verdict gets no such check: its
# reader looks at the shape of its line and at its stamp, and `glass-atrium doctor` is the
# authoritative check.
# Of the answer settings and the live files, these spellings pass:
#   · a file named by its folder alone: cp /tmp/ga-core.sh ~/.glass-atrium/lib/
#   · a path that a cd or the call's working directory begins: cd ~/.glass-atrium/lib && cp /tmp/x ga-core.sh. Behind a cd
#     into the data folder the account's half of the settings does count
#   · a glob in a live file's path; for a folder of the settings, one of wildcards alone and one at both ends of its name
#   · a path through a .. or a brace list
# hooks/enforce-delegation.sh closes both to the file tools.
set -Eeuo pipefail
IFS=$'\n\t'

source "${BASH_SOURCE%/*}/hook-utils.sh"
if [[ -r "${BASH_SOURCE%/*}/lib/pipe-drain.sh" ]]; then
  # shellcheck source=lib/pipe-drain.sh
  source "${BASH_SOURCE%/*}/lib/pipe-drain.sh"
else
  # Library missing or unreadable → the same drain_after in place, so the hook keeps its verdict.
  # A test, not a failed source: bash 3.2 exits on a missing sourced file even inside a condition.
  drain_after() {
    local rc=0
    "$@" || rc=$?
    cat >/dev/null || true
    return "${rc}"
  }
fi

# Any unexpected failure from here on blocks: an exit 1 would read as allow.
# The trap acts in the hook's own shell only: set -E carries it into every $( ) subshell, where a
# failure is answered by the caller. The record is best effort (|| true): the exit 2 is what blocks.
block_on_internal_error() {
  emit_error "SEC-020" "block" "Owner-route gate internal error — blocking (fail closed)" \
    "Retry the command; if it blocks again, ask the user to check the hook environment" "{}" || true
  exit 2
}
trap 'if [[ "${BASH_SUBSHELL}" -eq 0 ]]; then block_on_internal_error; fi' ERR

export -n INPUT CMD
INPUT=$(hook_read_input)

hook_require_python3_unless_empty "${INPUT}" "SEC-020" \
  "Owner-route gate unavailable: python3 is required to parse hook input"

# shellcheck disable=SC2310  # predicate calls
if ! hook_input_is_empty "${INPUT}" && ! hook_input_parses "${INPUT}"; then
  emit_error "SEC-020" "block" "Owner-route gate: hook input is not a readable JSON object" \
    "Retry the command; a malformed hook envelope is refused rather than read as an empty command" "{}"
  exit 2
fi
CMD=$(hook_get_tool_input "${INPUT}" "command")
[[ -n "${CMD}" ]] || exit 0

readonly LOOPBACK='(localhost|127\.[0-9]+\.[0-9]+\.[0-9]+|\[::1\]|::1|0\.0\.0\.0)'
readonly CHANGED_ROUTE='/api/(model-config|agents)'
OWNER_ROWS=(
  'page-header=sec-fetch-site'
  "page-header=(origin|referer)[\"']?[[:space:]]*[:=,][[:space:]]*[\"']?https?://${LOOPBACK}"
  'owner-route=/api/queue/owner(/|[^a-z0-9_-]|$)'
  'owner-route=/api/improvement/[^/[:space:]]+/(approve|reject)'
  'owner-route=/api/dashboard/update'
  'owner-route=/api/outcomes/[^/[:space:]]+/close'
  'owner-route=/api/clauded-docs/(group([^s]|$)|ungroup|html-export([^/]|$))'
  "page-mutation=(-X|--request|method)[[:space:]=:\"']*(put|delete)([^a-z].*)?${CHANGED_ROUTE}"
  "page-mutation=${CHANGED_ROUTE}([^[:space:]]*)[[:space:]].*(-X|--request|method)[[:space:]=:\"']*(put|delete)"
  'owner-trust=monitor-port\.pin'
  'owner-trust=(data/integrity|last-verdict)'
  'owner-trust=trusted-project-tools'
  'owner-trust=(^|[^a-z0-9_-])ga-waiting-line([^a-z0-9_-]|$)'
  # the same names with a glob for their end or their start
  'owner-trust=(monitor-p[a-z.-]*|trusted-[a-z-]*|last-v[a-z-]*|data/integ[a-z]*|ga-waiti[a-z-]*)[*?[]'
  'owner-trust=[]*?][a-z.-]*(-port\.pin|-project-tools|-verdict|-waiting-line)([^a-z0-9_-]|$)'
  # a call that writes a digest record or the verdict by itself: the monitor's script, and the functions of the steps
  'owner-trust=(^|[^a-z0-9_:-])record:digest([^a-z0-9_:-]|$)'
  'owner-trust=(^|[^a-z0-9_])((update_)?set_digest_record|_put_integrity_file|set_integrity_verdict|capture_install_baseline|update_persist_root_manifest)([[:space:];|&)<>`]|$)'
  'owner-actor=daemon-apply.*--actor.*monitor-user'
  'owner-actor=monitor-user.*daemon-apply.*--actor'
  'owner-approval=glass-atrium[^[:space:]]*[[:space:]]+approve-trial([[:space:]]|$)'
  'owner-approval=(^|[^a-z0-9_./-])approve-trial[[:space:]]+[^[:space:]]*[0-9a-f]{8}'
  'owner-approval=(^|[^a-z0-9_])ga_approve_trial([[:space:]]|$)'
  'owner-approval=--approve-trial([^a-z0-9_-]|$)'
  'owner-approval=(^|[^a-z0-9_])(approve_trial|write_trial_approval)[[:space:]]*\('
)

# What ends a file's or a folder's name in a command; a dot does not, so that a copy beside the file is another name.
readonly NAME_END='([^a-z0-9_.-]|$)'
# What stands between two folders of a path: also // and /./ (and /../, which only refuses more).
readonly SLASH='/[./]*'

# The files of the install that an answer to a permission prompt rests on, below its root: the permission hook and what
# it loads or runs, the two guards, the dispatcher that can start them and the command file, each with what it loads,
# directly or through another file. hooks/test/live-code-loads.bats reads the same set out of the code.
LIVE_FILES=(
  glass-atrium
  hooks/block-owner-impersonation.sh hooks/dispatch-pretooluse.sh hooks/enforce-delegation.sh hooks/hook-utils.sh
  hooks/queue-permission-prompt.sh
  hooks/lib/bounded-wait.sh hooks/lib/claude-config-dirs.sh hooks/lib/hook-dispatch.sh hooks/lib/hook-utils.sh
  hooks/lib/install-digests.sh
  hooks/lib/monitor-port-pin.sh hooks/lib/permission-answer.sh hooks/lib/pipe-drain.sh hooks/lib/project-env-drop.sh
  hooks/lib/project-settings-guard.sh hooks/lib/session-entrypoint.sh hooks/lib/session-kind.sh
  lib/ga-config-hooks.sh lib/ga-core.sh lib/ga-daemons.sh lib/ga-db.sh lib/ga-deps.sh lib/ga-doctor.sh lib/ga-env.sh
  lib/ga-launchd.sh lib/ga-queue-answer.sh lib/ga-remote.sh lib/ga-symlink.sh lib/ga-systemd.sh
  lib/ga-tier-a-subpaths.sh lib/ga-tui-bulldog.sh lib/ga-tui-caps.sh lib/ga-tui-dispatch.sh lib/ga-tui-frame.sh
  lib/ga-tui-monitor.sh lib/ga-tui-preflight.sh lib/ga-tui-primitives.sh lib/ga-tui-run.sh lib/ga-tui-term.sh
  lib/ga-tui-workbox.sh
  scripts/lib/apply-lock.sh scripts/lib/apply-spine.sh scripts/lib/atrium-config.sh scripts/lib/claude-auth-env.sh
  scripts/lib/fakechat-cleanup.sh scripts/lib/ga-python.sh scripts/lib/path-guard.sh scripts/lib/queue-session.sh
  scripts/lib/recovery-repos.sh scripts/lib/secret-scan.sh
)
# joined first, dots escaped after: bash 3.2 makes one word of an array replaced while IFS holds no space
printf -v LIVE_FILE '|%s' "${LIVE_FILES[@]}"
LIVE_FILE="${LIVE_FILE//./[.]}"
LIVE_FILE="${LIVE_FILE//\//${SLASH}}"
readonly LIVE_FILE="(${LIVE_FILE#|})"
readonly LIVE_ROOT="\\.glass-atrium[]}\"'\\\\]*${SLASH}"
readonly LIVE_CODE="${LIVE_ROOT}${LIVE_FILE}${NAME_END}"

# <variable> <folder name> → the variable holds the ERE of that name with a glob in it: a beginning of the name and a
# glob, or a glob and its ending. Nothing with a dot behind the glob, so that data/q*.csv is no folder.
set_glob_form() {
  local name="$2" starts="" ends="" i
  for ((i = 1; i < ${#name}; i++)); do
    starts+="|${name:0:i}"
    ends+="|${name:i}"
  done
  printf -v "$1" '%s' "((${starts#|})[*?[][^/.[:space:]]*|[*?[][^/.[:space:]]*(${ends#|}))"
}

# A folder at the root of the disk, or below /private, where /etc lies on macOS.
readonly ROOT_START='(^|[^]a-z0-9_./~})-]|/private)/+'
ETC_GLOB="" DATA_GLOB="" SETTINGS_GLOB="" HALVES_GLOB=""
set_glob_form ETC_GLOB etc
set_glob_form DATA_GLOB data
set_glob_form SETTINGS_GLOB glass-atrium
set_glob_form HALVES_GLOB queue-answer
ANSWER_COMMAND_FORMS=(
  "glass-atrium([^[:space:]]*[[:space:]]+|,)queue-answer${NAME_END}"
  "[\$][^[:space:]]*[[:space:]]+queue-answer${NAME_END}"
  '(^|[^a-z0-9_])(ga_queue_answer_main|_ga_queue_answer_run)([[:space:]]|$)'
)
ANSWER_SETTINGS_FORMS=(
  "etc${SLASH}glass-atrium${NAME_END}"
  "glass-atrium${SLASH}answer-settings${NAME_END}"
  "${ROOT_START}etc${SLASH}${SETTINGS_GLOB}${NAME_END}"
  "${ROOT_START}${ETC_GLOB}${SLASH}glass-atrium${NAME_END}"
  "(^|[^a-z0-9_-])(data${SLASH}queue-answer${NAME_END}|queue-answer/)"
  "/${DATA_GLOB}${SLASH}queue-answer${NAME_END}"
  # any glob below the install's own data folder; elsewhere one that keeps most of the name
  "\\.g[^/[:space:]]*${SLASH}data${SLASH}${HALVES_GLOB}${NAME_END}"
  "(^|[^a-z0-9_-])data${SLASH}(queue-a[a-z]*[*?[]|[*?[][^/.[:space:]]*-answer${NAME_END})"
  # behind a word that names that folder: a cd into it, a find below it
  "\\.g[^/[:space:]]*${SLASH}data[^a-z0-9_.-].*[[:space:]]queue-a(nswer${NAME_END}|[a-z]*[*?[])"
)
# one row each: every row costs each command two more searches
printf -v ANSWER_COMMAND '|%s' "${ANSWER_COMMAND_FORMS[@]}"
printf -v ANSWER_SETTINGS '|%s' "${ANSWER_SETTINGS_FORMS[@]}"
OWNER_ROWS+=("answer-command=(${ANSWER_COMMAND#|})" "answer-settings=(${ANSWER_SETTINGS#|})")

# What may stand between a name and its value, or between two arguments, in a shell line or a script.
readonly GAP="[]=:,\\\\\"'\`[:space:]]*"
readonly HOST_CHAR="[^/\\\\?#\"'\`[:space:]]"
# A URL the monitor's parser (new URL().origin) reads as a loopback page: besides LOOPBACK, 127/8 in fewer parts, as one
# number, in hex or octal; ::1 with its zeros written; blob:, any slashes or a user part before it. A percent sign or a
# non-ASCII byte in the host counts too: the parser maps both to plain characters, and which ones is not read here.
readonly LOOPBACK_IPV4='((127|0+177|0x0*7f)(\.(0x[0-9a-f]*|[0-9]+)){1,3}|2130706433|0+17700000001|0x0*7f000001)\.?([^a-z0-9._%-]|$)'
readonly LOOPBACK_IPV6='\[[0:]*:(0\.0\.0\.)?0*1\]'
readonly ENCODED_HOST="${HOST_CHAR}*(%|[^[:space:] -~])"
readonly LOOPBACK_URL="(blob:)?https?:[/\\\\]*(${HOST_CHAR}*@)?(${LOOPBACK}|${LOOPBACK_IPV4}|${LOOPBACK_IPV6}|${ENCODED_HOST})"
readonly METHOD_NAME='(-X|--request|--meth[a-z]*|method|request[[:space:]]*\()'
# The words of one call up to an unquoted ; | & or line end; quoted text and 2>&1 stay inside it.
readonly CALL_REST='([^;|&"'"'"']|\\.|"([^"\\]|\\.)*"|'"'"'[^'"'"']*'"'"'|[<>]&|&>)*'
# xh and httpie: options, then the method word, then the address, which may have no scheme. http and https are English
# words too, so they count only where a command name stands and with an address behind them.
readonly LINE_BREAK=$'\v'
# Words that run the command behind their own arguments. timeout counts with its duration last, so that a sentence about a
# timeout is none; a shell keyword counts in COMMAND_START only where a command could start, for the same reason. ga-wait
# takes free text in its options, so an operator inside one does not end its call; the quote that closes its path may
# still stand behind its name, since print_command_text keeps the quotes of a path with a blank or a $( ) in it.
readonly RUNS_COMMAND="(env|sudo|xargs|nohup|nice)[[:space:]]([^;|&]*[[:space:]])?|ga-wait(\\.sh)?[\"'\\\\]*[[:space:]](.*[[:space:]])?|timeout[[:space:]]([^;|&]*[[:space:]])?[\$.0-9][^[:space:];|&]*[[:space:]]|-(exec|ok)(dir)?[[:space:]]"
readonly COMMAND_START="(^|[;&|({\`!\"'${LINE_BREAK}]|=[^[:space:]]*[[:space:]]|${RUNS_COMMAND})[[:space:]]*((then|do|else|elif|if|while|until|time|exec|command)[[:space:]]+)*([^[:space:];|&(\"']*/)?"
readonly ARG_GAP="[\"'\\\\,[:space:]]+"
readonly OPTIONS="(-${CALL_REST}${ARG_GAP})?"
readonly HTTP_COMMAND="${COMMAND_START}https?[[:space:]](${ARG_GAP})?${OPTIONS}((get|head|options|post|put|patch|delete)${ARG_GAP}${OPTIONS})?[^[:space:]\"',]*(${LOOPBACK}|:[0-9]|:/|[\$]|[^[:space:]\"'/]/api/)"
SENDER_ROWS=(
  "page-header=((origin|referr?er)${GAP}[:=,]|--ref[er]*)${GAP}([bfru]+[\"'])?${LOOPBACK_URL}"
  "page-mutation=${METHOD_NAME}${GAP}(put|delete)([^a-z].*)?${CHANGED_ROUTE}"
  "page-mutation=${CHANGED_ROUTE}.*${METHOD_NAME}${GAP}(put|delete)([^a-z]|\$)"
  # a client library's call: the route in its first argument, in one named url, or in a variable set before it
  "page-mutation=\.(put|delete)[[:space:]]*\(([^),]*|([^()]|\([^()]*\))*[^a-z_]url[\"'\`]?[[:space:]]*[=:][^),]*)${CHANGED_ROUTE}"
  "page-mutation=${CHANGED_ROUTE}.*(requests|httpx|aiohttp|axios|undici|session|client)[a-z_.]*(\([^)]*\))?[[:space:]]*\.(put|delete)[[:space:]]*\("
  # the method word of xh and httpie, and of a request line written to a socket
  "page-mutation=((^|[^a-z0-9_.-])(xhs?|httpie([[:space:]]+https?)?)|${COMMAND_START}https?)${ARG_GAP}${OPTIONS}(put|delete)${ARG_GAP}${OPTIONS}[^[:space:]\"',]+${CHANGED_ROUTE}"
  "page-mutation=(put|delete)[[:space:]]+[^[:space:]\"']*${CHANGED_ROUTE}[^[:space:]]*[[:space:]]+http/[0-9]"
)

# The route and header rows count only in a command that can speak HTTP (a client, a URL, a socket), so
# reading or grepping the monitor's own source for these strings stays open.
readonly HTTP_CLIENT="(^|[^a-z0-9_-])(curl|wget|https?:|xhs?|httpie|nc|ncat|socat|telnet|fetch|requests|urllib|http\.client|httpx|aiohttp|axios|undici|/dev/tcp)([^a-z0-9_]|\$)"
# Node's own module, and the word its request is sent with: an import line alone is also what a source search looks for.
readonly NODE_HTTP="(require|import|from)[[:space:](\"'\`\\\\]+(node:)?https?[\"'\`\\\\]|https?\.(request|get)[[:space:]]*\("
readonly NODE_SEND="request([^a-z]|\$)|(^|[^a-z])get([^a-z]|\$)"

# stands in the text where a command starts, only inside print_without_uses
readonly CALL_MARK=$'\002'
readonly PATH_START="[^[:space:];|&()<>\`]*"
readonly SHELL_NAME='(ba|z|da)?sh'
# what may stand ahead of a command and leaves it one: a shell keyword · a program that runs it · a shell's -c with the
# quote that opens its text · a setting
readonly CALL_KEYWORD='(then|do|else|elif|if|while|until|time|[{!])[[:space:]]+'
readonly CALL_PREFIX="([a-z/]*/)?(nohup|exec|command|${SHELL_NAME}|env([[:blank:]]+-u[[:blank:]]+[A-Za-z0-9_]+)*)[[:blank:]]+"
readonly CALL_OF_SHELL="([a-z/]*/)?${SHELL_NAME}[[:blank:]]+([-a-z]+[[:blank:]]+)*-[a-z]*c[[:blank:]]+\\\\*[\"'][[:blank:]]*"
readonly CALL_SETTING="[A-Za-z_][A-Za-z0-9_]*=(\"[^\"]*\"|'[^']*'|[^\"'[:space:];|&()<>\`])*[[:blank:]]+"

# stdin → stdout, the command as one line, with `true` in place of each load of a live file and of the command file where
# it is run with a verb. Only one that stands where a command starts counts: behind a separator that is not escaped, a
# $( or the opening quote of the text of a shell started there. A place not seen to be one leaves the file in the text.
print_without_uses() {
  LC_ALL=C sed -E \
    -e "s#${CALL_MARK}##g" \
    -e "s#^[[:space:]]*#&${CALL_MARK}#" \
    -e "s#(^|[^\\\\<>=;&|([:space:]])([;&|([:space:]]*[;&|(${LINE_BREAK}][[:space:]]*)#\1\2${CALL_MARK}#g" \
    -e ':start' -e "s#${CALL_MARK}(${CALL_KEYWORD}|${CALL_PREFIX}|${CALL_OF_SHELL}|${CALL_SETTING})#\1${CALL_MARK}#" -e 'tstart' \
    -e "s#${CALL_MARK}(\.|source)[[:blank:]]+${PATH_START}${LIVE_ROOT}${LIVE_FILE}[\"'\\\\]*([[:space:];|&)]|\$)#true\3#g" \
    -e "s#${CALL_MARK}${PATH_START}${LIVE_ROOT}glass-atrium[\"'\\\\]*([[:blank:]]+-*[a-z][a-z-]*([[:space:];|&)<>]|\$))#true\1#g" \
    -e "s#${CALL_MARK}##g"
}

# stdin → stdout without quotes, backslashes and the $ of a $'…': a name written in quoted pieces, as the shell joins it.
print_unquoted() {
  LC_ALL=C sed -E -e "s/[\$]([\"'])/\1/g" -e "s/[\"'\\\\]//g"
}

# stdin → stdout as HTTP_COMMAND reads it, so that only a name the shell or a script would run is left at a command start:
#   · a line continuation is a blank, and a quoted single word stands without its quotes; a quote still beside a name
#     belongs to a longer text (bash -c "http …" opens one, grep -E "socket|http" ends one)
#   · a quoted http with a comma behind it is the program of an argument list, written as a command of its own
#   · behind a search tool, up to an unquoted end of its call, http is a word to search for and is left out
print_command_text() {
  LC_ALL=C sed -E \
    -e "s/(^|[^\\\\])\\\\${LINE_BREAK}/\1 /g" \
    -e "s/[\$]([\"'])/\1/g" \
    -e "s/\\\\?[\"']([^\"'\\\\;|&([:space:]]*[Hh][Tt][Tt][Pp][Ss]?)\\\\?[\"'][[:space:]]*,/;\1 /g" \
    -e "s/\\\\\"([^\"'\\\\;|&()\`[:space:]]*)\\\\\"/\1/g" \
    -e "s/\"([^\"'\\\\;|&()\`[:space:]]*)\"/\1/g" \
    -e "s/'([^\"'\\\\;|&()\`[:space:]]*)'/\1/g" \
    -e 's/\\([a-zA-Z])/\1/g' \
    -e "s/(^|[^a-z0-9_=.-])([efz]?grep|rg)[[:blank:]]([^;|&()\`${LINE_BREAK}]*[[:blank:]\"'])?https?([[:space:]\"']|\$)/\1\2 _\4/g"
}

# The text is matched as one line: a payload split across lines (a heredoc, a backslash continuation)
# keeps its parts on the same match line. A line end is a blank of its own kind there, for COMMAND_START.
FLAT="$(printf '%s' "${CMD}" | tr '\n\r' "${LINE_BREAK}${LINE_BREAK}")"
FLAT_BARE="$(printf '%s' "${FLAT}" | print_unquoted)"

# Match one pattern against the flattened command. rc 0 = match, 1 = no match. Any other status is a
# check that did not run (a grep that cannot start, a pattern it refuses): it blocks, because reading
# it as "no match" would let the call through. C locale: a non-ASCII character is plain bytes on every host.
# Args: $1 = pattern, $2 = the text (default: the flattened command).
matches_flat() {
  local rc=0
  printf '%s\n' "${2-${FLAT}}" | LC_ALL=C drain_after grep -qiE -- "${1}" || rc=$?
  if [[ "${rc}" -gt 1 ]]; then block_on_internal_error; fi
  return "${rc}"
}

# Match one pattern against the flattened command as written, then without its quotes.
matches_either() {
  # shellcheck disable=SC2310  # predicate calls; a failed check exits inside matches_flat
  matches_flat "${1}" || matches_flat "${1}" "${FLAT_BARE}"
}

# A command made only of tools that read, with no output redirection and no substitution, can name a
# trust file without being able to change it: the owner-trust rows leave it open, so a cat, grep or
# ls of the pin, the verdict or the trust list is not refused (a refused read teaches an agent to
# respell its commands). Anything this cannot see to be such a command counts as one that can write.
#   · read on the text it is given, lines kept, with quotes and backslashes removed, split at a
#     line end and at ; | & — a second line is its own part, never the tail of the first
#   · a < stands as a word of its own, because the shell ends the tool name or option before it there
#   · each part must start with a tool of READ_ONLY_TOOLS, by its bare name or a path to it
#   · `2>/dev/null`, `2>&1` and `>/dev/null` are no file write; any other `>` is one
#   · find passes without an action that writes or runs, rg without an option that names a program;
#     neither passes with an option the shell could still build: a variable, or a brace list that
#     opens a word or sits in an option (one after other text, `*.{sh,ts}`, cannot become an option)
readonly READ_ONLY_TOOLS=' cat grep egrep fgrep rg ls head tail wc nl stat file diff cmp cut tr od strings jq sha256sum shasum md5sum md5 readlink realpath basename dirname test [ cd pwd true echo printf find '
is_plain_read() {
  local text part word built_option='[$]|[[:space:]]([{]|-[^[:space:]]*[{])'
  text="$(printf '%s' "$1" | tr -d "\"'\\\\" | tr '\r' '\n')"
  text="${text//&>\/dev\/null/}"
  text="${text//2>\/dev\/null/}"
  text="${text//>\/dev\/null/}"
  text="${text//2>&1/}"
  # shellcheck disable=SC2016  # the literal characters of a substitution, matched as text
  [[ "${text}" != *'>'* && "${text}" != *'$('* && "${text}" != *'`'* && "${text}" != *'<('* && "${text}" != *'${'* ]] || return 1
  text="${text//[;|&]/$'\n'}"
  text="${text//</ < }"
  while IFS= read -r part; do
    part="${part#"${part%%[![:space:]]*}"}"
    [[ -n "${part}" ]] || continue
    word="${part%%[[:space:]]*}"
    word="${word##*/}"
    [[ "${READ_ONLY_TOOLS}" == *" ${word} "* ]] || return 1
    if [[ ("${word}" == find || "${word}" == rg) && "${part}" =~ ${built_option} ]]; then return 1; fi
    if [[ "${word}" == find && "${part}" =~ [[:space:]]-(delete|exec|execdir|ok|okdir|fprint|fprintf|fprint0|fls)([[:space:]]|$) ]]; then return 1; fi
    if [[ "${word}" == rg && ("${part}" == *--pre* || "${part}" == *--hostname-bin*) ]]; then return 1; fi
  done <<<"${text}"
  return 0
}

# Whether the call starts inside the waiting line's folder: a relative path there names the folder with no word of the
# command.
starts_in_line() {
  # shellcheck disable=SC2310  # predicate call; a failed check exits inside matches_flat
  matches_flat '/ga-waiting-line(/|$)' "${CALL_DIRS}"
}

# Whether the command or the call's working directory names the install or its data root, by one of the names the header
# lists. The wait command's own path, by which every project calls it, is left out where a blank, a line end, ; | & or
# the end of the text stands right behind it. So it still counts as a part of another path, and inside a $( ) whose
# closing parenthesis stands right behind it, $(dirname <path>); with a blank behind it, $(dirname <path> 2>/dev/null),
# it is left out there too.
names_harness() {
  local text root="${HOOK_DATA_DIR:-}"
  text="$(printf '%s\n' "${FLAT_BARE}" \
    | LC_ALL=C sed -E 's,[^[:space:];|&()<>]*/scripts/ga-wait\.sh([[:space:];|&]|$),\1,g')" || block_on_internal_error
  text+=$'\n'"${CALL_DIRS}"
  root="${root%/data}"
  # shellcheck disable=SC2312  # an empty answer is a root that is not there
  for root in "${root}" "$(cd -- "${root:-/}" 2>/dev/null && pwd -P || true)"; do
    if [[ "${root}" == /?* && "${text}" == *"${root}"* ]]; then return 0; fi
  done
  # shellcheck disable=SC2310  # predicate call; a failed check exits inside matches_flat
  matches_flat '\.glass|(^|[/[:space:]])\.g(l(as?)?)?[*?[]|(^|[^a-z0-9_])ga_(data_)?root' "${text}"
}

# Whether a glob of the command can stand for the waiting line's folder; the header lists the spellings that pass. Read
# are the paths with a glob in them that also have a wildcard or a g right behind data/, a part that starts with ga-w, or
# leases or entries as a part behind another one: a g* or a * alone is not read, whatever folder the call is in. Their
# slashes are joined and they are judged part by part, a .. never resolved; the shell's own matching says which part the
# folder's name fits. A $ is left where a ${...} or a $(...) ends ahead of a slash, so that a path behind a value is not
# read as one from the disk's root; a ${...} with a brace inside it, "${A:-${B}}"/, leaves none and is no value here.
names_line_by_glob() {
  local paths path root before i parts
  [[ "${FLAT_BARE}" == *[*?[]* ]] || return 1
  paths="$(printf '%s\n' "${FLAT_BARE}" | LC_ALL=C sed -E -e 's:([$][{][^{}]*)[}]/:\1$/:g' -e 's:[)`]/:$/:g' \
    | LC_ALL=C tr '[:upper:]' '[:lower:]' \
    | LC_ALL=C tr '[:space:];|&()<>{}=,`' '[\n*]' | LC_ALL=C sed -E -e 's:/(\.?/)+:/:g' -e 's:^\./::' \
    | LC_ALL=C awk '/[*?[]/ && /(^|\/)(data\/[g*?[]|ga-w)|\/(leases|entries)(\/|$)/')" || block_on_internal_error
  [[ -n "${paths}" ]] || return 1
  IS_HARNESS_NAMED=0
  # shellcheck disable=SC2310  # predicate call
  if names_harness; then IS_HARNESS_NAMED=1; fi
  while IFS= read -r path; do
    IFS=/ read -r -a parts <<<"${path}"
    root=""
    before=""
    for ((i = 0; i < ${#parts[@]}; i++)); do
      # shellcheck disable=SC2310  # predicate call
      if is_line_part "${root}" "${before}" "${parts[i]}" "${parts[i + 1]:-}"; then return 0; fi
      root="${before}"
      before="${parts[i]}"
    done
  done <<<"${paths}"
  return 1
}

# Whether part $3 of a path, with $1 and $2 before it and $4 behind it, is a glob for the waiting line's folder. One
# that begins with ga-w counts ahead of the folder's own parts, in a data folder and at the start of a path. Any other
# one the name fits may mean a project's own folder: it counts ahead of those parts and in a data folder where the
# harness is named. Behind a value that may be its root, only the data folder counts, and there no bare wildcard alone.
is_line_part() {
  local LC_ALL=C only_wildcards='^([*?]|\[[^]]*\])+$' is_ahead=0
  # shellcheck disable=SC2053  # the part is the pattern
  [[ "$3" == *[*?[]* && ga-waiting-line == $3 ]] || return 1
  if [[ "$4" == leases || "$4" == entries ]]; then is_ahead=1; fi
  if [[ "$3" == ga-w* ]]; then
    [[ "${is_ahead}" -eq 1 || "$2" == data || "$2" == "" || "$2" == *\$* ]]
    return
  fi
  # shellcheck disable=SC2053  # the part is the pattern
  if [[ "${IS_HARNESS_NAMED}" -eq 1 || ("$1" == .* && .glass-atrium == $1) ]]; then
    [[ "${is_ahead}" -eq 1 || "$2" == data ]]
    return
  fi
  [[ "$1" == *\$* && "$2" == data && ("${is_ahead}" -eq 1 || ! "$3" =~ ${only_wildcards}) ]]
}

# Whether the command could change a live file: its loads and its runs of the command file are taken out, and what is
# left is judged as a command of its own.
# shellcheck disable=SC2310  # predicate calls; a failed check exits inside matches_flat
names_live_code() {
  local rest bare
  matches_either "${LIVE_CODE}" || return 1
  rest="$(printf '%s\n' "${FLAT}" | print_without_uses | tr "${LINE_BREAK}" '\n')" || block_on_internal_error
  if is_plain_read "${rest}"; then return 1; fi
  bare="$(printf '%s\n' "${rest}" | print_unquoted)" || block_on_internal_error
  matches_flat "${LIVE_CODE}" "${rest}" || matches_flat "${LIVE_CODE}" "${bare}"
}

# Refuses the call; the row's name is all that is said about it.
block_row() {
  local message suggestion
  case "$1" in
    answer-command)
      message="Owner-only action blocked: an agent may not run glass-atrium queue-answer"
      suggestion="Ask the user to run it in a terminal; this hook refuses the call whatever the approval"
      ;;
    answer-settings)
      message="Command blocked: it names the settings that decide whether the Queue page may answer a permission prompt, and it does more than read"
      suggestion="Ask the user to change them in a terminal with glass-atrium queue-answer; a command made only of reading tools passes"
      ;;
    live-code)
      message="Command blocked: it names a live file of the permission hook, its guards or the glass-atrium command, and it does more than read"
      suggestion="Change the file in the repository, from where glass-atrium update installs it, or ask the user to make the change; a command made only of reading tools passes"
      ;;
    *)
      message="Owner-only action blocked: an agent may not call the monitor's owner routes, apply as the owner or approve a live trial"
      suggestion="Post a decision to the owner instead; the owner acts from the monitor page, and this hook refuses the call whatever the approval"
      ;;
  esac
  emit_error "SEC-020" "block" "${message}" "${suggestion}" "{\"row\":\"$1\"}"
  exit 2
}

# In any case: a case-insensitive file system runs CURL as curl.
readonly CURL_CALL="[Cc][Uu][Rr][Ll]${CALL_REST}"
# A short flag of curl, alone or after flags that take no value. Matched by case: -x, -t and -E are other flags.
readonly CURL_FLAG_START="([[:space:]\"',])-[#:0-46aBfgGiIjJklLMnNOpqRsSvVZ]*"
readonly CURL_CONFIG_FLAG="${CURL_FLAG_START}K|--config"

# Each curl call on a line of its own, unquoted, its -e, -X and -T written as the header or the method they send, so the
# page rows read them there. When a call reads a config, one more line holds the whole command with the config's option
# names written as flags. A failure other than "no curl call" is returned for the caller to block on.
get_curl_calls() {
  local text calls rc=0
  # tr and sed, not ${CMD//…}: on a large command bash 3.2 takes minutes over one such replacement.
  # tr leaves a line continuation as \; and the first sed expression makes it a space.
  text="$(printf '%s' "${CMD}" | tr '\n\r' ';;')" || return
  calls="$(printf '%s\n' "${text}" | grep -oE -- "${CURL_CALL}")" || rc=$?
  if [[ "${rc}" -gt 1 ]]; then return "${rc}"; fi
  # shellcheck disable=SC2310  # its status is returned, so a failed sed still blocks
  calls="$(printf '%s\n' "${calls}" | sed -e 's/\\;/ /g' | print_unquoted)" || return
  if [[ "${calls}" =~ ${CURL_CONFIG_FLAG} ]]; then
    printf '%s\n' "${FLAT}" | sed -E \
      -e 's/\\[nrt]/ /g' \
      -e 's/(^|[^a-zA-Z0-9-])upload-file[^a-zA-Z-]/\1--request put /g' \
      -e 's/(^|[^a-zA-Z0-9-])(request|referer)([^a-zA-Z-])/\1--\2\3/g' || return
  fi
  printf '%s\n' "${calls}" | sed -E \
    -e "s/${CURL_FLAG_START}e${GAP}/\1referer: /g" \
    -e "s/${CURL_FLAG_START}X${GAP}/\1--request /g" \
    -e "s/${CURL_FLAG_START}T${GAP}/\1--request put /g" \
    -e "s/--upload-file${GAP}/--request put /g"
}

# Whether the command can send a request. A command that only reads sends none, so in it httpie's name and Node's module
# are words it looks for.
# shellcheck disable=SC2310  # predicate calls; a failed check exits inside matches_flat
speaks_http() {
  local text
  if matches_either "${HTTP_CLIENT}"; then return 0; fi
  if [[ "${IS_PLAIN_READ}" -eq 1 || "${FLAT_BARE}" != *[Hh][Tt][Tt][Pp]* ]]; then return 1; fi
  text="$(printf '%s' "${FLAT}" | print_command_text)" || block_on_internal_error
  if matches_flat "${HTTP_COMMAND}" "${text}"; then return 0; fi
  matches_either "${NODE_HTTP}" && matches_either "${NODE_SEND}"
}

IS_PLAIN_READ=0
# shellcheck disable=SC2310  # a predicate — its status 1 is the can-write branch
if is_plain_read "${CMD}"; then IS_PLAIN_READ=1; fi
if [[ "${IS_PLAIN_READ}" -eq 0 ]]; then
  # the call's working directory as the host writes it and as it lies; one that is gone is judged as written
  CALL_DIRS="$(hook_get_field "${INPUT}" "cwd")"
  if [[ "${CALL_DIRS}" == /* ]]; then
    # shellcheck disable=SC2312  # an empty answer is the folder that is gone
    CALL_DIRS+=$'\n'"$(cd -- "${CALL_DIRS}" 2>/dev/null && pwd -P || true)"
  fi
  # shellcheck disable=SC2310  # predicate calls; a failed check exits inside them
  if starts_in_line || names_line_by_glob; then block_row owner-trust; fi
fi
SPEAKS_HTTP=0
# shellcheck disable=SC2310  # a predicate; a failed check exits inside it
if speaks_http; then SPEAKS_HTTP=1; fi
PAGE_TEXT=""
if [[ "${SPEAKS_HTTP}" -eq 1 && "${IS_PLAIN_READ}" -eq 0 ]]; then
  PAGE_TEXT="${FLAT_BARE}"$'\n'"$(get_curl_calls)"
  # The monitor's URL parser drops a tab wherever it stands in an address.
  if [[ "${PAGE_TEXT}" == *$'\t'* ]]; then PAGE_TEXT+=$'\n'"$(printf '%s' "${PAGE_TEXT}" | tr -d '\t')"; fi
  OWNER_ROWS+=("${SENDER_ROWS[@]}")
fi
for row in "${OWNER_ROWS[@]}"; do
  second_text="${FLAT_BARE}"
  case "${row%%=*}" in
    owner-actor) second_text="" ;;
    owner-trust | owner-approval | answer-*) if [[ "${IS_PLAIN_READ}" -eq 1 ]]; then continue; fi ;;
    *)
      if [[ "${SPEAKS_HTTP}" -eq 0 ]]; then continue; fi
      if [[ "${row}" == page-* ]]; then second_text="${PAGE_TEXT}"; fi
      ;;
  esac
  is_match=0
  # shellcheck disable=SC2310  # predicate call; a failed check exits inside matches_flat
  if matches_flat "${row#*=}"; then is_match=1; fi
  # shellcheck disable=SC2310  # predicate call; a failed check exits inside matches_flat
  if [[ "${is_match}" -eq 0 && -n "${second_text}" ]] && matches_flat "${row#*=}" "${second_text}"; then is_match=1; fi
  if [[ "${is_match}" -eq 1 ]]; then block_row "${row%%=*}"; fi
done
# shellcheck disable=SC2310  # predicate call; a failed check exits inside it
if [[ "${IS_PLAIN_READ}" -eq 0 ]] && names_live_code; then block_row live-code; fi
exit 0
