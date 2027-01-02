#!/usr/bin/env bash
# PreToolUse hook: block dangerous git commands from the Bash tool
# exit code 2 = block the tool call
set -Eeuo pipefail
IFS=$'\n\t'

# shellcheck source-path=SCRIPTDIR source=hook-utils.sh
source "${BASH_SOURCE%/*}/hook-utils.sh"
if [[ -r "${BASH_SOURCE%/*}/lib/pipe-drain.sh" ]]; then
  # shellcheck source-path=SCRIPTDIR source=lib/pipe-drain.sh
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

# Payload names: an inherited export would carry them into every child's environment, capped per string on Linux.
export -n INPUT COMMAND JOINED SHELL_LINES context ctx input rest spelled subject
INPUT=$(hook_read_input)

# Fail closed: without python3, or on an envelope that is not a JSON object, the command would read
# as empty and match no rule (a silent allow). Empty stdin stays "nothing to guard".
hook_require_python3_unless_empty "${INPUT}" "GIT-000" \
  "Commit guard unavailable: python3 is required to parse hook input"
# shellcheck disable=SC2310  # predicate calls
if ! hook_input_is_empty "${INPUT}" && ! hook_input_parses "${INPUT}"; then
  emit_error "GIT-000" "block" "Commit guard: hook input is not a readable JSON object" \
    "Retry the command; a malformed hook envelope is refused rather than read as an empty command" "{}"
  exit 2
fi
COMMAND=$(hook_get_tool_input "${INPUT}" "command")

# Dangerous command patterns — data-driven loop.
# Field delimiter is US (Unit Separator, 0x1F) — a control byte that can never
# appear inside a regex or a human-readable message, so the force-push pattern's
# '|' alternation stays intact (a '|' delimiter would truncate it mid-regex).
# Format: regex<US>code<US>message<US>suggestion[<US>exempt]
# exempt (optional): a regex whose matched spans are cut from the command before the rule's regex is
# tried again; the command passes only when nothing matches what is left. A non-compiling exempt blocks.
readonly US=$'\x1f'
# GIT-006 pieces. IDX_VERB: the subcommand that writes the index — a checkout, or a restore --staged.
# IDX_EXEMPT: a non-empty GIT_INDEX_FILE= set in the same statement as that verb, or exported in an
# earlier statement; its span runs through the verb, so a later statement without one still blocks.
# Spellings that pass this fixed-spelling guard and still write the shared index:
#   - git --git-dir=<repo>/.git checkout <ref> -- . run from a foreign cwd (no work tree is spelled);
#   - a GIT_WORK_TREE assigned and exported in separate statements (GIT_WORK_TREE=<dir>; export GIT_WORK_TREE).
readonly IDX_VERB="[[:space:]](checkout([[:space:]]|\$)|restore[[:space:]]([^;&|]*[[:space:]])?(--staged|-[A-Za-z]*S[A-Za-z]*)([[:space:]=]|\$))"
readonly IDX_VALUE="[\"']?[^[:space:];&|'\"]"
readonly IDX_EXEMPT="(^|[[:space:];&|(])(GIT_INDEX_FILE=${IDX_VALUE}[^;&|]*|export[[:space:]]+([^;&|]*[[:space:]])?GIT_INDEX_FILE=${IDX_VALUE}.*)${IDX_VERB}"
# GIT_OPTS pieces: git's global options ahead of the subcommand (-C <dir>, -c <k=v>, --git-dir=<dir>,
# --no-pager and the like), their arguments read in four ways.
#   - GIT_OPTS_WORD: as shell words — quoted in part or whole, a backslash before a space, or a $(…) or
#     `…` with no parenthesis or backtick inside.
#   - GIT_OPTS_NEST: the same, plus a $(…) or ${…} with one more level of its kind inside, and a `…` with
#     escaped backticks inside; the $ is not part of the piece, as it is escaped in another command's quotes.
#   - GIT_OPTS_QUOTED: as NEST, plus a "…" whose $(…) holds double quotes of its own, "$(a "b c")".
#   - GIT_OPTS_RUN: as runs of non-space characters, for a command nested in another one's quotes, whose
#     own quotes do not pair up in this text.
# A wider reading never replaces a narrower one: its cut of a whole $(…) takes a blocked command inside it too.
# Spellings that pass:
#   - an argument with a space in it that nests one level deeper, $(a $(b $(c))), that holds an unpaired
#     parenthesis or brace, $(a ")"), or that has double quotes inside a quoted ${…} or `…`, "${A:-"b c"}";
#   - a `…` with double quotes around escaped backticks, `a "\`b\`"`, when quoted text follows the subcommand;
#   - most blocked commands inside the argument whose own option argument has a space in it, quoted or not:
#     git -C $(git -C "a b" <blocked subcommand>) status, git -C "$(git -C ${A:-b c} <blocked subcommand>)" status;
#   - inside the double quotes of a command that hook_get_shell_lines does not read, an argument whose space is in
#     escaped quotes, after a backslash or in backticks;
#   - a quoted command or option name, "git" -C a or git "-C" a.
# get_git_opts PIECE — the option list; PIECE matches one piece of an argument.
get_git_opts() {
  printf '%s' "([[:space:]]+((-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env)[[:space:]]+${1}+|-[^[:space:]-][^[:space:]]*|--[A-Za-z]${1}*))+"
}
readonly WORD_PIECE="(\"([^\"\\\\]|\\\\.)*\"|'[^']*'|\\\$\\([^()]*\\)|\`[^\`]*\`|\\\\.|[^[:space:]\"'\`\\\\])"
readonly NEST_PIECE="(${WORD_PIECE}|\\(([^()]|\\([^()]*\\))*\\)|\\{([^{}]|\\{[^{}]*\\})*\\}|\`([^\`\\\\]|\\\\.)*\`)"
GIT_OPTS_WORD="$(get_git_opts "${WORD_PIECE}")"
GIT_OPTS_NEST="$(get_git_opts "${NEST_PIECE}")"
GIT_OPTS_QUOTED="$(get_git_opts "(${NEST_PIECE}|\"([^\"\\\\]|\\\\.|\\\$\\(([^()]|\\([^()]*\\))*\\))*\")")"
GIT_OPTS_RUN="$(get_git_opts '[^[:space:]]')"
readonly GIT_OPTS_WORD GIT_OPTS_NEST GIT_OPTS_QUOTED GIT_OPTS_RUN
readonly GIT_OPTS="(${GIT_OPTS_QUOTED}|${GIT_OPTS_RUN})"
# GIT-007 pieces: a config key that defines an alias, given by an option or by git's environment
# variables. git reads the section name in any case.
# Spellings that pass and still run an alias: one kept in a config file, git's own (git config alias.<name>)
# or another the command points git at (GIT_CONFIG_GLOBAL=<file>, -c include.path=<file>).
readonly ALIAS_KEY="[Aa][Ll][Ii][Aa][Ss]\."
readonly ALIAS_OPTION="git${GIT_OPTS}?[[:space:]]+(-c[[:space:]]+|--config-env[=[:space:]][[:space:]]*)[\"']?${ALIAS_KEY}"
readonly ALIAS_ENV="GIT_CONFIG_(KEY_[0-9]+=[\"']?|PARAMETERS=[^;&|]*)${ALIAS_KEY}"
# GIT-001 counts any --force behind a push on its line, another command's included: with a wrapper, a stored command or
# nested quotes in between, whose option it is cannot be read from the text.
# Spellings of GIT-004 and GIT-005 that pass, as a message that names the command is written the same way: the dot
# before a closing parenthesis, backtick or quote, the quotes of a line that hook_get_shell_lines reads left out.
RULES=(
  "git\s+push\s+.*--force|git\s+push\s+-f\b|git\s+push\s+([^;&|]*\s)?-[a-zA-Z]*f|git\s+push\s+([^;&|]*\s)?\+[^[:space:]]${US}GIT-001${US}Force push blocked${US}This hook blocks force push whatever the approval; if the user confirms it, ask them to run it themselves"
  "git\s+reset\s+--hard|git\s+reset\s+([^;&|]*\s)?--hard${US}GIT-002${US}Hard reset blocked${US}This hook blocks git reset --hard whatever the approval; if the user confirms it, ask them to run it themselves"
  "git\s+clean\s+-fd|git\s+clean\s+([^;&|]*\s)?(-[a-zA-Z]*f|--force)${US}GIT-003${US}Clean force-delete blocked${US}This hook blocks a forced git clean (-f, -fd, -xfd) whatever the approval; if the user confirms it, ask them to run it themselves"
  "git\s+checkout\s+\.${HOOK_DOT_END_ERE}${US}GIT-004${US}Discard-all blocked${US}This hook blocks git checkout . whatever the approval; if the user confirms it, ask them to run it themselves"
  "git\s+restore\s+\.${HOOK_DOT_END_ERE}${US}GIT-005${US}Restore-all blocked${US}This hook blocks git restore . whatever the approval; if the user confirms it, ask them to run it themselves"
  "${ALIAS_OPTION}|${ALIAS_ENV}${US}GIT-007${US}Inline git alias blocked${US}An alias defined in the command (-c alias.<name>=..., GIT_CONFIG_KEY_<n>=alias.<name>) hides the subcommand it runs from this guard; run the git subcommand itself, spelled out"
  "(--work-tree|GIT_WORK_TREE)[=[:space:]][^;&|]*${IDX_VERB}|export[[:space:]]+([^;&|]*[[:space:]])?GIT_WORK_TREE=[^;&|]*[;&|].*${IDX_VERB}${US}GIT-006${US}Checkout into another work tree blocked${US}A checkout, or a restore --staged, under --work-tree or GIT_WORK_TREE (an exported one included) writes this repository's index (a --git-dir naming it included), so the other tree gets staged here; read a tree read-only with git archive <ref> | tar -x -C <dir>, or git worktree add <dir> <ref>, or give the command its own index with GIT_INDEX_FILE=<scratch file>${US}${IDX_EXEMPT}"
)

# Rule-table lint (recurrence guard): assert a pattern compiles under grep -E
# before it is used to gate a command. A future delimiter collision that truncates
# a pattern into invalid regex must NOT silently disarm the gate — a non-compiling
# pattern fails CLOSED (block) rather than passing the command through.
pattern_compiles() {
  local pat="$1" rc
  # Empty-input probe: grep exits 1 (no match) for a valid regex, 2 for invalid.
  # shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
  printf '' | drain_after grep -qE -- "${pat}" 2>/dev/null && rc=0 || rc=$?
  [[ "${rc}" -ne 2 ]]
}

SUBJECTS=()
# Adds a text to SUBJECTS as typed, and with its continued lines joined: one copy joins every line, one leaves a line with
# a comment alone. A failed join leaves the typed copy alone.
# Each of these again with git's global options cut, once per reading of their arguments, so
# `git -C x reset --hard` meets the rules as `git reset --hard`. Each rule is tried on the spellings
# and on these copies, so a rule that reads a global option (GIT-006's --work-tree) still sees it.
# Args: $1=text
add_subjects() {
  local skip_comments git_opts
  SPELLINGS=("${1}")
  if [[ "${1}" == *\\$'\n'* ]]; then
    for skip_comments in 0 1; do
      # shellcheck disable=SC2310  # the join's status is the verdict; errexit has nothing else to catch
      JOINED=$(hook_join_continued_lines "${1}" "${skip_comments}") || continue
      [[ "${JOINED}" == "${SPELLINGS[${#SPELLINGS[@]} - 1]}" ]] || SPELLINGS+=("${JOINED}")
    done
  fi
  for spelled in "${SPELLINGS[@]}"; do
    SUBJECTS+=("${spelled}")
    for git_opts in "${GIT_OPTS_WORD}" "${GIT_OPTS_NEST}" "${GIT_OPTS_QUOTED}" "${GIT_OPTS_RUN}"; do
      GIT_NORM=$(printf '%s' "${spelled}" | sed -E "s/(^|[^A-Za-z0-9_-])git${git_opts}[[:space:]]/\\1git /g" 2>/dev/null) || continue
      [[ "${GIT_NORM}" == "${SUBJECTS[${#SUBJECTS[@]} - 1]}" ]] || SUBJECTS+=("${GIT_NORM}")
    done
  done
}

# Whether a rule matches a text, the spans of its exempt cut out. Args: $1=pattern · $2=exempt, may be empty · $3=text
matches_rule() {
  local rest
  # shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
  printf '%s' "${3}" | drain_after grep -qE "${1}" || return 1
  [[ -n "${2}" ]] || return 0
  # A failed cut (an exempt that does not compile) keeps the whole command, so the rule still blocks.
  rest=$(printf '%s' "${3}" | sed -E "s${US}${2}${US}${US}g" 2>/dev/null) || rest="${3}"
  printf '%s' "${rest}" | drain_after grep -qE "${1}"
}

# Refuses the command under the first rule that matches one of SUBJECTS.
# Args: $1=1 leaves out the rules with an exempt (default 0)
judge_subjects() {
  local rule pattern code message suggestion exempt subject context
  for rule in "${RULES[@]}"; do
    IFS="${US}" read -r pattern code message suggestion exempt <<<"${rule}"
    # SC2310: pattern_compiles is a pure predicate — set -e disable under `if !` is intended.
    # shellcheck disable=SC2310
    if ! pattern_compiles "${pattern}"; then
      emit_error "GIT-000" "block" \
        "commit-guard rule table malformed: pattern for ${code} does not compile" \
        "Fix the RULES table delimiter/escaping in enforce-commit-guard.sh" \
        "{\"rule\":\"${code}\"}"
      exit 2
    fi
    if [[ -n "${exempt}" && "${1:-0}" -eq 1 ]]; then continue; fi
    for subject in "${SUBJECTS[@]}"; do
      # shellcheck disable=SC2310  # a predicate — its status 1 is the no-match branch
      matches_rule "${pattern}" "${exempt}" "${subject}" || continue
      context="{\"command\":\"${COMMAND}\"}"
      # emit_error hands the context to jq as one argument; Linux refuses one of 131072 bytes or more.
      if (($(LC_ALL=C && printf '%s' "${#context}") >= 131072)); then context='{}'; fi
      emit_error "${code}" "block" \
        "${message}" "${suggestion}" \
        "${context}"
      exit 2
    done
  done
}

add_subjects "${COMMAND}"
judge_subjects
# shellcheck disable=SC2310  # a failed reading leaves its record and the lines read so far
SHELL_LINES=$(hook_get_shell_lines "${COMMAND}") || true
if [[ -n "${SHELL_LINES}" ]]; then
  SUBJECTS=()
  add_subjects "${SHELL_LINES}"
  # An index file set ahead of a shell holds for its lines, and they do not show it → the rules with an exempt read only the
  # lines of the other shells.
  if [[ "${COMMAND}" == *GIT_INDEX_FILE=* && "${SHELL_LINES}" != *GIT_INDEX_FILE=* ]]; then
    judge_subjects 1
    # shellcheck disable=SC2310  # a failed reading leaves its record and the lines read so far
    SHELL_LINES=$(hook_get_shell_lines "${COMMAND}" GIT_INDEX_FILE) || true
    SUBJECTS=()
    add_subjects "${SHELL_LINES}"
  fi
  judge_subjects
fi

# --- C1-H/C2-H live-child commit advisory (ADVISORY ONLY — never exit 2) -------
# Fires when the MAIN session (no agent_id) runs `git commit` while at least one
# live-child marker written by agent-tracker.sh is fresh.
# HONEST BACKING: this is honor-system guidance made visible, NOT enforcement of the
# worktree-isolation rule or of the completion-signal rule. Two limitations, stated
# here because they are the whole shape of the signal: (1) the marker carries NO
# worktree — whether SubagentStart's cwd is the child's own is unmeasured — so a
# genuinely worktree-isolated concurrent agent raises this note even though it is the
# CORRECT configuration; (2) it observes the commit half only, and the ultracode
# spawn path fires no PreToolUse(Agent) at all, so its spawn half is uncovered.

# A truncated/killed subagent never fires SubagentStop, so its marker is never
# removed. Sweep anything older than the TTL before counting — best-effort, and a
# sweep failure only makes the note noisier, never wrong in the blocking direction. A marker from before the last
# boot is kept longer and not counted (hook_find_stale_live_children): it names an agent the restart cut off.
# The files of lib/open-stop.sh go with them: past the same TTL no open stop is listed any more.
# Args: $1=last boot, epoch seconds
sweep_stale_markers() {
  local marker
  while IFS= read -r -d '' marker; do
    # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
    if ga_guard_path "${marker}"; then
      rm -f -- "${marker:?}"
    fi || true
  done < <(
    # shellcheck disable=SC2312  # best-effort: a store it cannot read lists nothing
    hook_find_stale_live_children "${1}"
    find "${OPEN_STOP_DIR}" -type f -mmin "+${LIVE_CHILD_TTL_MIN}" -print0 2>/dev/null || true
  )
}

# The last boot in epoch seconds, nothing when it or its library cannot be read.
get_last_boot() {
  [[ -r "${BASH_SOURCE%/*}/lib/machine-state.sh" ]] || return 0
  # shellcheck source=/dev/null
  source "${BASH_SOURCE%/*}/lib/machine-state.sh"
  machine_get_boot
}

# SC2310: hook_is_subagent and the drain_after reader yield verdicts — set -e disable under `if` intended.
# shellcheck disable=SC2310
if [[ -d "${LIVE_CHILD_DIR}" ]] \
  && printf '%s' "${COMMAND}" | drain_after grep -qE "(^|[^A-Za-z0-9_-])git${GIT_OPTS}?[[:space:]]+commit([^A-Za-z0-9_-]|\$)" \
  && ! hook_is_subagent "${INPUT}"; then
  last_boot="$(get_last_boot)" || last_boot=""
  sweep_stale_markers "${last_boot}"
  live_count="$(hook_get_live_child_count "${last_boot}")" || live_count=0
  if [[ "${live_count}" -gt 0 ]]; then
    emit_error "GIT-ADV-001" "warn" \
      "Committing from the main session while ${live_count} delegated child agent(s) appear to be still live — the orchestrator does not commit another agent's work, and a commit taken before an agent's completion is established can capture a half-written tree." \
      "Establish completion from each child's terminal record first, and let the agent that authored the work commit it. ADVISORY ONLY: this note cannot tell worktrees apart (the marker carries no worktree), so a correctly worktree-isolated concurrent agent raises it too — it observes, it does not enforce." \
      "{\"live_children\":${live_count}}"
    # stderr at exit 0 never reaches the model; a short factual note also goes back as additionalContext.
    hook_add_advisory "[enforce-commit-guard] GIT-ADV-001: this commit runs from the main session while ${live_count} delegated child agent(s) appear to be still live. Establish each child's completion first and let the agent that wrote the work commit it. The live-child marker carries no worktree, so a correctly isolated concurrent agent also raises this note. Advisory only; the commit proceeds."
    hook_flush_advisory PreToolUse
  fi
fi

exit 0
