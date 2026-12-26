#!/usr/bin/env bats
# enforce-commit-guard-live-child-advisory.bats — pins the C1-H/C2-H commit-time live-child note.
#
# ADVISORY ONLY: the note is emitted on stderr with exit 0. The decisive assertion in every case
# below is therefore `status -eq 0` alongside the presence/absence of GIT-ADV-001 — a future change
# that promoted this observation to a block would fail here, which is the point (the plan forbids
# describing or implementing it as enforcement while the marker carries no worktree).
#
# Branches: fires for a main-session `git commit` with a fresh marker · silent with no marker ·
# silent when the caller is itself a subagent · silent when the only marker is past its TTL ·
# silent for a non-commit git command.
#
# GA_DATA_ROOT sandboxes the marker dir into BATS_TEST_TMPDIR.
# BATS GATING NOTE (measured, bats 1.13.0 both legs): a mid-body `[[ ]]` gates on Linux bash 5 but
# not on macOS bash 3.2 — every assertion carries `|| return 1`, which gates on both.

# shellcheck source-path=SCRIPTDIR source=lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/lib/machine-stand-in.bash"

# The guard runs in a linked tree with a set last boot, ten days ago unless a test says otherwise: whether a
# marker is older than it must not depend on when this machine was started.
setup() {
  stand_in_macos "$(($(date +%s) - 864000))"
  stand_in_tree
  HOOK_SH="${STAND_IN_TREE}/hooks/enforce-commit-guard.sh"
  [[ -f "${HOOK_SH}" ]] || skip "enforce-commit-guard.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  GA_DATA="${BATS_TEST_TMPDIR}/ga"
  MARKER_DIR="${GA_DATA}/data/live-children"
  mkdir -p "${MARKER_DIR}"
}

# <hours> <file>... → files last written that many hours ago
set_age() {
  local hours="$1"
  shift
  touch -t "$(date -v "-${hours}H" +%Y%m%d%H%M 2>/dev/null || date -d "${hours} hours ago" +%Y%m%d%H%M)" "$@"
}

# $1=command $2=agent_id (empty → main-session origin); the command travels on stdin, never as an argument.
run_guard() {
  local payload
  payload="$(printf '%s' "${1}" | jq -Rs --arg a "${2:-}" \
    '{tool_name:"Bash", tool_input:{command:.}}
     + (if $a == "" then {} else {agent_id:$a} end)')"
  run env GA_DATA_ROOT="${GA_DATA}" bash "${HOOK_SH}" <<<"${payload}"
}

@test "main-session git commit with a live child raises GIT-ADV-001 (advisory, exit 0)" {
  : >"${MARKER_DIR}/child-001"
  run_guard 'git commit -m "wip"'
  [[ "${status}" -eq 0 ]] || { echo "advisory must never block (status ${status})" >&2; return 1; }
  [[ "${output}" == *'GIT-ADV-001'* ]] || { echo "no advisory in: ${output}" >&2; return 1; }
}

@test "git commit behind a global option with an argument of its own raises the live-child advisory" {
  : >"${MARKER_DIR}/child-001"
  local cmd
  for cmd in 'git -C sub commit -m wip' 'git -c user.name="a b" commit -m wip'; do
    run_guard "${cmd}"
    [[ "${status}" -eq 0 && "${output}" == *'GIT-ADV-001'* ]] || { echo "${cmd} → ${status}: ${output}" >&2; return 1; }
  done
}

@test "no live-child marker → silent" {
  run_guard 'git commit -m "wip"'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *'GIT-ADV-001'* ]] || { echo "false advisory: ${output}" >&2; return 1; }
}

@test "a subagent caller committing its own work is silent" {
  : >"${MARKER_DIR}/child-001"
  run_guard 'git commit -m "wip"' "agent-abc-123"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *'GIT-ADV-001'* ]] || { echo "fired for a subagent caller: ${output}" >&2; return 1; }
}

@test "a marker past its TTL is swept and does not raise" {
  local stale="${MARKER_DIR}/child-stale"
  : >"${stale}"
  # 7h old — past the 360-minute TTL (a truncated subagent never fires SubagentStop).
  set_age 7 "${stale}"
  run_guard 'git commit -m "wip"'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *'GIT-ADV-001'* ]] || { echo "stale marker raised: ${output}" >&2; return 1; }
  [[ ! -e "${stale}" ]] || { echo "stale marker not swept" >&2; return 1; }
}

@test "a marker from before the last boot is not counted, and the clean-up keeps it for a week" {
  stand_in_macos "$(($(date +%s) - 3600))"
  : >"${MARKER_DIR}/cut-recent"
  : >"${MARKER_DIR}/cut-yesterday"
  : >"${MARKER_DIR}/cut-last-week"
  set_age 2 "${MARKER_DIR}/cut-recent"
  set_age 30 "${MARKER_DIR}/cut-yesterday"
  set_age 170 "${MARKER_DIR}/cut-last-week"
  run_guard 'git commit -m "wip"'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *'GIT-ADV-001'* ]] || { echo "an agent the restart cut off counts as live: ${output}" >&2; return 1; }
  [[ "$(ls "${MARKER_DIR}" | paste -s -d ' ' -)" == "cut-recent cut-yesterday" ]] || { echo "after the sweep: $(ls "${MARKER_DIR}")" >&2; return 1; }
}

@test "with the last boot unread, a marker counts and is swept by its age alone" {
  rm "${STAND_IN}/sysctl"
  : >"${MARKER_DIR}/child-001"
  : >"${MARKER_DIR}/child-stale"
  set_age 7 "${MARKER_DIR}/child-stale"
  run_guard 'git commit -m "wip"'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *'GIT-ADV-001'* ]] || { echo "no advisory in: ${output}" >&2; return 1; }
  [[ "$(ls "${MARKER_DIR}")" == "child-001" ]] || { echo "after the sweep: $(ls "${MARKER_DIR}")" >&2; return 1; }
}

@test "the sweep of stale markers also removes every open-stop file past the TTL and keeps a fresh one" {
  local marks="${GA_DATA}/data/open-stops"
  mkdir -p "${marks}"
  : >"${marks}/mate-stale"
  : >"${marks}/mate-stale.sent"
  : >"${marks}/mate-stale.commands"
  : >"${marks}/mate-fresh"
  set_age 7 "${marks}"/mate-stale*
  run_guard 'git commit -m "wip"'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(ls "${marks}")" == "mate-fresh" ]] || { echo "after the sweep: $(ls "${marks}")" >&2; return 1; }
}

@test "git commit on line 1 of a command larger than the pipe buffer still raises the live-child advisory" {
  : >"${MARKER_DIR}/child-001"
  local padding
  padding="$(seq -f 'padding line %05g of an ordinary build log' 1 4000)"
  run_guard "git commit -m wip
${padding}"
  [[ "${status}" -eq 0 ]] || { echo "advisory must never block (status ${status}): ${output:0:400}" >&2; return 1; }
  [[ "${output}" == *'GIT-ADV-001'* ]] || { echo "no advisory in: ${output:0:400}" >&2; return 1; }
}

@test "a non-commit git command is silent even with a live child" {
  : >"${MARKER_DIR}/child-001"
  run_guard 'git status --short'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *'GIT-ADV-001'* ]] || { echo "fired on a non-commit command: ${output}" >&2; return 1; }
}
