#!/usr/bin/env bash
# PreToolUse(Bash) — refuse an agent shell call that speaks as the owner.
#
# The owner acts through two doors an agent must not open for itself:
#   1. the monitor's owner routes (queue owner reads and answers, improvement approve/reject, model-config
#      writes, agent delete, dashboard update, outcome close, doc grouping and multi-export), which the
#      monitor's own page calls for the owner;
#   2. autoagent/daemon-apply.sh run with the operator actor (`--actor monitor-user`), which bypasses the
#      auto-tier gate because it is meant to be the owner's click.
# The human owner path never passes through this hook: the browser page calls the monitor itself and the
# monitor server starts daemon-apply.sh as its own child. An agent session has no owner business on either
# door, so its Bash call is refused before it runs.
#
# Rows (each a case-insensitive ERE over the command text; the row name is the only datum the block echoes):
#   page-header   — the command writes a Sec-Fetch-Site header, or an Origin/Referer naming a loopback host:
#                   headers the monitor's page sends, written by a command
#   owner-route   — a path that only the monitor page calls
#   page-mutation — PUT/DELETE on /api/model-config or /api/agents (their reads stay open)
#   owner-trust   — the install-time monitor port pin the secret-scan approval lookup trusts, the
#                   integrity verdict the session-start [INTEGRITY] line compares with, and the
#                   project-tools trust list the formatter and typecheck hooks read
#   owner-actor   — daemon-apply given --actor together with the operator actor token
# The page-header, owner-route and page-mutation rows apply only to a command that can speak HTTP (HTTP_CLIENT below).
#
# Heuristic, like block-dangerous-commands.sh: a script written to a file and run, or a value built in a
# variable, is not read here. It keeps the plain spellings out of an agent's reach.
# The owner-trust rows also read a name written with quotes or backslashes inside it (the text is
# matched a second time with those characters removed) and a name whose end or start is a glob. That
# is still spelling: a glob too wide to name the file, a name assembled from parts, and a copy that
# carries such a file inside a directory are not read. These three files are checked again where
# they are used (owner, mode and shape of the file), and nothing here makes them unwritable.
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
OWNER_ROWS=(
  'page-header=sec-fetch-site'
  "page-header=(origin|referer)[\"']?[[:space:]]*[:=,][[:space:]]*[\"']?https?://${LOOPBACK}"
  'owner-route=/api/queue/owner(/|[^a-z0-9_-]|$)'
  'owner-route=/api/improvement/[^/[:space:]]+/(approve|reject)'
  'owner-route=/api/dashboard/update'
  'owner-route=/api/outcomes/[^/[:space:]]+/close'
  'owner-route=/api/clauded-docs/(group([^s]|$)|ungroup|html-export([^/]|$))'
  'page-mutation=(-X|--request|method)[[:space:]=:"'"'"']*(put|delete)([^a-z].*)?/api/(model-config|agents)'
  'page-mutation=/api/(model-config|agents)([^[:space:]]*)[[:space:]].*(-X|--request|method)[[:space:]=:"'"'"']*(put|delete)'
  'owner-trust=monitor-port\.pin'
  'owner-trust=(data/integrity|last-verdict)'
  'owner-trust=trusted-project-tools'
  # the same three names with a glob for their end or their start
  'owner-trust=(monitor-p[a-z.-]*|trusted-[a-z-]*|last-v[a-z-]*|data/integ[a-z]*)[*?[]'
  'owner-trust=[]*?][a-z.-]*(-port\.pin|-project-tools|-verdict)([^a-z0-9_-]|$)'
  'owner-actor=daemon-apply.*--actor.*monitor-user'
  'owner-actor=monitor-user.*daemon-apply.*--actor'
)

# The route and header rows count only in a command that can speak HTTP (a client, a URL, a socket), so
# reading or grepping the monitor's own source for these strings stays open.
readonly HTTP_CLIENT='(^|[^a-z0-9_-])(curl|wget|https?:|xh|httpie|nc|ncat|socat|telnet|fetch|requests|urllib|http\.client|httpx|aiohttp|axios|undici|/dev/tcp)([^a-z0-9_]|$)'

# The text is matched as one line: a payload split across lines (a heredoc, a backslash continuation)
# keeps its parts on the same match line.
FLAT="$(printf '%s' "${CMD}" | tr '\n\r' '  ')"
# The same line without quotes and backslashes, as the shell joins a name written in quoted pieces.
FLAT_BARE="$(printf '%s' "${FLAT}" | tr -d "\"'\\\\")"

# Match one pattern against the flattened command. rc 0 = match, 1 = no match. Any other status is a
# check that did not run (a grep that cannot start, a pattern it refuses): it blocks, because reading
# it as "no match" would let the call through.
# Args: $1 = pattern, $2 = the text (default: the flattened command).
matches_flat() {
  local rc=0
  printf '%s\n' "${2-${FLAT}}" | drain_after grep -qiE -- "${1}" || rc=$?
  if [[ "${rc}" -gt 1 ]]; then block_on_internal_error; fi
  return "${rc}"
}

SPEAKS_HTTP=0
# shellcheck disable=SC2310  # predicate call; a failed check exits inside matches_flat
if matches_flat "${HTTP_CLIENT}"; then SPEAKS_HTTP=1; fi
for row in "${OWNER_ROWS[@]}"; do
  case "${row%%=*}" in owner-actor | owner-trust) ;; *) if [[ "${SPEAKS_HTTP}" -eq 0 ]]; then continue; fi ;; esac
  is_match=0
  # shellcheck disable=SC2310  # predicate call; a failed check exits inside matches_flat
  if matches_flat "${row#*=}"; then is_match=1; fi
  # shellcheck disable=SC2310  # predicate call; a failed check exits inside matches_flat
  if [[ "${is_match}" -eq 0 && "${row%%=*}" == owner-trust ]] && matches_flat "${row#*=}" "${FLAT_BARE}"; then is_match=1; fi
  if [[ "${is_match}" -eq 1 ]]; then
    emit_error "SEC-020" "block" \
      "Owner-only action blocked: an agent may not call the monitor's owner routes or apply as the owner" \
      "Post a decision to the owner instead; the owner acts from the monitor page, and this hook refuses the call whatever the approval" \
      "{\"row\":\"${row%%=*}\"}"
    exit 2
  fi
done
exit 0
