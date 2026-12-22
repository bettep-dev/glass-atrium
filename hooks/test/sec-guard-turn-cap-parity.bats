#!/usr/bin/env bats
# sec-guard-turn-cap-parity.bats — one turn cap for the security reviewer, stated alike everywhere.
#
# agents/glass-atrium-sec-guard.md → `maxTurns` is the only number the runtime reads; the role body,
# the brief rule, the routing rule, a maintainer note and the turn-meter floor restate it, and the
# body and the brief rule also say how the turns are spent. An agent still reading on its last turn
# is cut with no verdict, so the restatements must agree with the cap and with each other.
#
# - Cap source: READ from the frontmatter, never written here — a changed cap moves every row.
# - A site that no longer carries its statement FAILS: silence is not agreement.
# - Text parity only: no gate reads a brief, so whether a brief carries the called code is unjudged.
#
# Run via: bats hooks/test/sec-guard-turn-cap-parity.bats
# Requires: bats, bash 3.2+, awk, grep, sed.

# shellcheck disable=SC2154  # BATS_TEST_DIRNAME is assigned by the bats runner
REPO_ROOT="${BATS_TEST_DIRNAME}/../.."
AGENT_MD="${REPO_ROOT}/agents/glass-atrium-sec-guard.md"
BRIEF_MD="${REPO_ROOT}/skills/glass-atrium-ops-delegation-contracts/references/delegation-prompt.md"
BRIEF_HEAD='## Sec-guard input'
ROUTING_MD="${REPO_ROOT}/skills/glass-atrium-ops-orchestrator.md"
NOTE_MD="${REPO_ROOT}/scoped/maintainers/scope-security.md"
METER_HOOK="${REPO_ROOT}/hooks/inject-scope-rules.sh"

# The integer after `maxTurns:` inside the frontmatter fence; empty when absent or not an integer.
get_cap() {
  awk '
    NR == 1 && $0 != "---" { exit }
    NR > 1 && $0 == "---" { exit }
    /^maxTurns:[ \t]*[0-9]+[ \t]*$/ { gsub(/[^0-9]/, ""); print; exit }
  ' "${AGENT_MD}"
}

# Everything after the closing frontmatter fence.
get_body() {
  awk 'fences >= 2 { print } $0 == "---" { fences++ }' "${AGENT_MD}"
}

# Body of the brief rule, heading to the next `## ` heading.
get_brief_rule() {
  awk -v head="${BRIEF_HEAD}" '
    $0 == head { insec = 1; next }
    insec && /^## / { exit }
    insec { print }
  ' "${BRIEF_MD}"
}

# English word for a one-digit cap, as the brief rule spells it; empty past the table.
get_number_word() {
  case "${1}" in
    2) printf 'two' ;;
    3) printf 'three' ;;
    4) printf 'four' ;;
    5) printf 'five' ;;
    6) printf 'six' ;;
    7) printf 'seven' ;;
    8) printf 'eight' ;;
    9) printf 'nine' ;;
    *) ;;
  esac
}

# Fail naming each number on stdin (one per line) that differs from cap $1; an empty list fails
# too — the site then states no number. $2 names the site.
check_all_equal_cap() {
  local cap="${1}" site="${2}" found seen=0 bad=""
  while IFS= read -r found; do
    [[ -n "${found}" ]] || continue
    seen=1
    if [[ "${found}" != "${cap}" ]]; then
      bad="${bad}${site}: states ${found}, frontmatter maxTurns is ${cap}\n"
    fi
  done
  if [[ "${seen}" -eq 0 ]]; then
    bad="${site}: states no turn count — the statement this row pins is gone\n"
  fi
  [[ -z "${bad}" ]] || {
    printf '%b' "${bad}" >&2
    return 1
  }
}

setup() {
  local required
  for required in "${AGENT_MD}" "${BRIEF_MD}" "${ROUTING_MD}" "${NOTE_MD}" "${METER_HOOK}"; do
    [[ -f "${required}" ]] || {
      printf 'pin target absent: %s — the repository always ships it\n' "${required}" >&2
      return 1
    }
  done
  CAP="$(get_cap)"
  [[ -n "${CAP}" ]] || {
    printf 'no integer maxTurns in the frontmatter of %s\n' "${AGENT_MD}" >&2
    return 1
  }
}

@test "cap: at least one turn remains before the return call" {
  [[ "${CAP}" -ge 2 ]] || {
    printf 'maxTurns %s leaves no turn before the return call\n' "${CAP}" >&2
    return 1
  }
}

@test "role body: the guardrail states the frontmatter cap and that the last turn is the return call" {
  local line
  line="$(get_body | grep -E '^- Verdict MUST be completed within [0-9]+ turns' || true)"
  [[ -n "${line}" ]] || {
    printf 'guardrail line "- Verdict MUST be completed within N turns" absent from the body\n' >&2
    return 1
  }
  sed -n 's/^- Verdict MUST be completed within \([0-9]*\) turns.*/\1/p' <<<"${line}" |
    check_all_equal_cap "${CAP}" "role body guardrail" || return 1
  [[ "${line}" == *"last turn is the return call"* ]] || {
    printf 'guardrail does not say that the last turn is the return call: %s\n' "${line}" >&2
    return 1
  }
}

@test "role body: no turn count other than the cap, and no turn named by ordinal" {
  local body
  body="$(get_body)"
  # `|| true`: grep exits 1 on no match, and an empty list is check_all_equal_cap's to report.
  { grep -oE '[0-9]+[ -]turns?' <<<"${body}" || true; } | tr -cd '0-9\n' |
    check_all_equal_cap "${CAP}" "role body" || return 1
  run grep -iE '(second|third|fourth|fifth|sixth|seventh|eighth|ninth) turn' <<<"${body}"
  [[ "${status}" -ne 0 ]] || {
    printf 'role body names a turn by ordinal, which no row can tie to maxTurns: %s\n' "${output}" >&2
    return 1
  }
}

@test "role body: the related-code search fits one turn because the brief carries the code" {
  local line
  line="$(get_body | grep -E '^- Grep the related code' || true)"
  [[ -n "${line}" ]] || {
    printf 'the "- Grep the related code" rule is absent from the body\n' >&2
    return 1
  }
  [[ "${line}" == *"one turn"* ]] || {
    printf 'the related-code search is not bounded to one turn: %s\n' "${line}" >&2
    return 1
  }
  [[ "${line}" == *"the brief carries the code under judgment and the code it calls"* ]] || {
    printf 'the search rule does not say what the brief carries: %s\n' "${line}" >&2
    return 1
  }
}

@test "brief rule: states the frontmatter cap, as a literal and as a word" {
  local rule word
  rule="$(get_brief_rule)"
  [[ -n "${rule}" ]] || {
    printf 'section "%s" absent or empty in %s\n' "${BRIEF_HEAD}" "${BRIEF_MD}" >&2
    return 1
  }
  { grep -oE 'maxTurns: [0-9]+' <<<"${rule}" || true; } | tr -cd '0-9\n' |
    check_all_equal_cap "${CAP}" "brief rule" || return 1
  word="$(get_number_word "${CAP}")"
  [[ -n "${word}" ]] || {
    printf 'maxTurns %s has no word in get_number_word — extend the table\n' "${CAP}" >&2
    return 1
  }
  [[ "${rule}" == *"${word} turns (\`maxTurns: ${CAP}\`)"* ]] || {
    # shellcheck disable=SC2016  # the backticks are the Markdown code span the rule carries
    printf 'brief rule does not read "%s turns (`maxTurns: %s`)"\n' "${word}" "${CAP}" >&2
    return 1
  }
}

@test "brief rule: says what the role body says about the return call, the search and the code" {
  local rule
  rule="$(get_brief_rule)"
  [[ "${rule}" == *"the last is its return call"* ]] || {
    printf 'brief rule does not say that the last turn is the return call\n' >&2
    return 1
  }
  [[ "${rule}" == *"search of the related code fits in one"* ]] || {
    printf 'brief rule does not bound the related-code search to one turn\n' >&2
    return 1
  }
  [[ "${rule}" == *"carries the code under judgment and the code it calls"* ]] || {
    printf 'brief rule does not say that the brief carries the called code\n' >&2
    return 1
  }
}

@test "routing rule: quotes the frontmatter cap in both of its lines" {
  # shellcheck disable=SC2016  # the backticks are literal Markdown, matched as text
  sed -n 's/.*`glass-atrium-sec-guard` (maxTurns: \([0-9]*\), verdict-only).*/\1/p' "${ROUTING_MD}" |
    check_all_equal_cap "${CAP}" "routing rule (maxTurns: N, verdict-only)" || return 1
  sed -n 's/^  - Why: its \([0-9]*\)-turn budget cannot both analyze.*/\1/p' "${ROUTING_MD}" |
    check_all_equal_cap "${CAP}" "routing rule (N-turn budget)" || return 1
}

@test "maintainer note: quotes the frontmatter cap" {
  # shellcheck disable=SC2016  # the backticks are literal Markdown, matched as text
  sed -n 's/.*`maxTurns: \([0-9]*\)` at `effort: low`.*/\1/p' "${NOTE_MD}" |
    check_all_equal_cap "${CAP}" "scope-security maintainer note" || return 1
}

@test "turn meter: the floor stays above the cap, and the hook's comments quote the cap" {
  local floor
  floor="$(sed -n 's/^readonly METER_MIN_MAX_TURNS=\([0-9]*\)$/\1/p' "${METER_HOOK}")"
  [[ -n "${floor}" ]] || {
    printf 'METER_MIN_MAX_TURNS unreadable in %s\n' "${METER_HOOK}" >&2
    return 1
  }
  [[ "${CAP}" -lt "${floor}" ]] || {
    printf 'maxTurns %s reaches the meter floor %s: the charter-exempt agent would get a turn meter\n' \
      "${CAP}" "${floor}" >&2
    return 1
  }
  sed -n "s/.*glass-atrium-sec-guard's maxTurns:\\([0-9]*\\).*/\\1/p" "${METER_HOOK}" |
    check_all_equal_cap "${CAP}" "meter floor comment" || return 1
  sed -n "s/.*below the floor (sec-guard's \\([0-9]*\\)).*/\\1/p" "${METER_HOOK}" |
    check_all_equal_cap "${CAP}" "meter skip comment" || return 1
}
