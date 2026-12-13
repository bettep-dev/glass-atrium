#!/usr/bin/env bats
# The [hooks] dispatch switch in config.toml and the wiring it selects.
#
# Off (the default, or the key absent): every EXPECTED_HOOK_BINDINGS row is its own command and no
# dispatcher is bound. On: PreToolUse and PostToolUse each carry one dispatcher command with no
# matcher, none of their per-hook Atrium commands, and every other event is wired as before. Turning
# the switch either way rewires with the next wire-hooks run, keeps user-owned commands, never leaves a
# hook bound twice, and a repeat run writes nothing. is_hook_bound (the doctor's and the wire loop's
# lookup) reports a dispatched row bound exactly when its dispatcher is.
#
# Every assertion is gated `|| return 1` (a bare mid-body [[ ]] does not fail a test on bash 3.2).
#
# Run via: bats test/hook-dispatch-wiring.bats
# Requires: bats, jq, bash 3.2+
#
# Hermetic: GA_TARGET_HOME points SETTINGS_JSON at a temp dir and GA_CONFIG_TOML at a temp config.

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
REAL_GA="${GA}/glass-atrium"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  [[ -f "${REAL_GA}" ]] || skip "glass-atrium not found: ${REAL_GA}"
  TARGET="$(mktemp -d -t ga-dispatch-wiring-bats.XXXXXX)"
  SETTINGS="${TARGET}/settings.json"
  CONFIG="${TARGET}/config.toml"
  printf '{}\n' >"${SETTINGS}"
}

teardown() {
  if ga_guard_path "${TARGET:-}"; then rm -rf -- "${TARGET:?}"; fi
}

# $1 = true | false | absent
set_switch() {
  if [[ "$1" == "absent" ]]; then
    printf '[meta]\ntimezone = "auto"\n' >"${CONFIG}"
  else
    printf '[meta]\ntimezone = "auto"\n\n[hooks]\ndispatch = %s\n' "$1" >"${CONFIG}"
  fi
}

wire() {
  run env GA_TARGET_HOME="${TARGET}" GA_CONFIG_TOML="${CONFIG}" "${REAL_GA}" wire-hooks
}

# Atrium command basenames under event $1, one per line, sorted (dups kept, so a double bind shows).
event_hooks() {
  jq -r --arg ev "$1" '(.hooks[$ev] // [])[] | (.hooks // [])[] | .command | select(test("/\\.glass-atrium/hooks/")) | split("/") | last' \
    "${SETTINGS}" | LC_ALL=C sort
}

# Number of EXPECTED_HOOK_BINDINGS rows for event $1 (distinct basenames).
expected_count() {
  awk '/^[[:space:]]*EXPECTED_HOOK_BINDINGS=\(/{f=1;next} f&&/^[[:space:]]*\)[[:space:]]*$/{f=0} f' "${GA}/lib/ga-env.sh" \
    | sed 's/^[[:space:]]*"//; s/"[[:space:]]*$//' | awk -F'\t' -v ev="$1" '$1 == ev { print $2 }' | LC_ALL=C sort -u | wc -l | tr -d ' '
}

@test "default: with no switch every row is wired one by one and no dispatcher is bound" {
  set_switch absent
  wire
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(event_hooks PreToolUse | grep -c '^dispatch-')" -eq 0 ]] || return 1
  [[ "$(event_hooks PostToolUse | LC_ALL=C sort -u | wc -l | tr -d ' ')" -eq "$(expected_count PostToolUse)" ]] || return 1
  [[ "$(event_hooks PreToolUse | LC_ALL=C sort -u | wc -l | tr -d ' ')" -eq "$(expected_count PreToolUse)" ]] || return 1
}

@test "on: PreToolUse and PostToolUse carry one dispatcher each, with no matcher, and nothing else of Atrium's" {
  set_switch true
  wire
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(event_hooks PreToolUse)" == "dispatch-pretooluse.sh" ]] || return 1
  [[ "$(event_hooks PostToolUse)" == "dispatch-posttooluse.sh" ]] || return 1
  [[ "$(jq -r '[.hooks.PreToolUse[] | select(has("matcher"))] | length' "${SETTINGS}")" -eq 0 ]] || return 1
  # a hook shared with another event keeps that other binding
  event_hooks SubagentStart | grep -qx telemetry-activation.sh || return 1
  event_hooks Stop | grep -qx post-edit-typecheck.sh || return 1
}

@test "off to on: per-hook commands go, a user-owned command in the same group stays" {
  set_switch false
  wire
  [[ "${status}" -eq 0 ]] || return 1
  # a user's own hook consolidated into an Atrium group
  jq '.hooks.PreToolUse[0].hooks += [{"type":"command","command":"~/my-hooks/mine.sh"}]' "${SETTINGS}" >"${SETTINGS}.t"
  mv -f -- "${SETTINGS}.t" "${SETTINGS}"
  set_switch true
  wire
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(event_hooks PreToolUse)" == "dispatch-pretooluse.sh" ]] || return 1
  [[ "$(jq -r '[.hooks.PreToolUse[].hooks[].command | select(. == "~/my-hooks/mine.sh")] | length' "${SETTINGS}")" -eq 1 ]] || return 1
  [[ "${output}" == *"RESTART REQUIRED"* ]] || return 1
}

@test "on to off: the dispatchers go and every row is bound again, once" {
  set_switch true
  wire
  set_switch false
  wire
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(event_hooks PreToolUse | grep -c '^dispatch-')" -eq 0 ]] || return 1
  [[ "$(event_hooks PostToolUse | grep -c '^dispatch-')" -eq 0 ]] || return 1
  # the two write gates legitimately hold more than one PreToolUse row: validate-secret-scan.sh three (Bash,
  # NotebookEdit and the write tools), enforce-delegation.sh two (NotebookEdit and the write tools); every
  # other basename appears once
  [[ -z "$(event_hooks PreToolUse | grep -vx -e validate-secret-scan.sh -e enforce-delegation.sh | uniq -d)" ]] || return 1
  [[ "$(event_hooks PreToolUse | grep -cx validate-secret-scan.sh)" -eq 3 ]] || return 1
  [[ "$(event_hooks PreToolUse | grep -cx enforce-delegation.sh)" -eq 2 ]] || return 1
  [[ "$(event_hooks PreToolUse | LC_ALL=C sort -u | wc -l | tr -d ' ')" -eq "$(expected_count PreToolUse)" ]] || return 1
  [[ "$(event_hooks PostToolUse | LC_ALL=C sort -u | wc -l | tr -d ' ')" -eq "$(expected_count PostToolUse)" ]] || return 1
}

@test "on: a repeat run changes nothing and takes no backup" {
  set_switch true
  wire
  cp -p -- "${SETTINGS}" "${TARGET}/first.json"
  local backups
  backups="$(find "${TARGET}" -name 'settings.json.ga-*' | wc -l | tr -d ' ')"
  wire
  [[ "${status}" -eq 0 ]] || return 1
  cmp -s "${SETTINGS}" "${TARGET}/first.json" || return 1
  [[ "$(find "${TARGET}" -name 'settings.json.ga-*' | wc -l | tr -d ' ')" -eq "${backups}" ]] || return 1
  [[ "${output}" != *"RESTART REQUIRED"* ]] || return 1
}

@test "lookup: with dispatch on every row reads bound, and a dropped dispatcher makes its rows unbound" {
  set_switch true
  wire
  run env GA_TARGET_HOME="${TARGET}" GA_CONFIG_TOML="${CONFIG}" bash -c '
    set -Eeuo pipefail
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    for b in "${EXPECTED_HOOK_BINDINGS[@]}"; do
      IFS=$'"'"'\t'"'"' read -r e h m <<<"${b}"
      printf "%s %s %s\n" "$(is_hook_bound "${e}" "${h}" "${m}")" "${e}" "${h}"
    done
  ' _ "${GA}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"no "* ]] || {
    echo "${output}" | grep '^no '
    return 1
  }
  jq 'del(.hooks.PostToolUse)' "${SETTINGS}" >"${SETTINGS}.t"
  mv -f -- "${SETTINGS}.t" "${SETTINGS}"
  run env GA_TARGET_HOME="${TARGET}" GA_CONFIG_TOML="${CONFIG}" bash -c '
    set -Eeuo pipefail
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    is_hook_bound PostToolUse validate-output.sh ""
    is_hook_bound PreToolUse block-dangerous-commands.sh Bash
  ' _ "${GA}"
  [[ "${output}" == $'no\nyes' ]] || return 1
}
