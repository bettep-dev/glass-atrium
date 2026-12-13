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
# The switch is read as: true = on, anything else = what config.toml.example states for the key (the
# default). The existing-install rows start from a wired settings.json that carries the user's own
# keys and hooks and turn the switch each way: one copy of the file as it was, the same Atrium
# bindings a fresh wiring gives, a repeat run that writes nothing, and a doctor with nothing to report.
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
  load 'lib/bats-db-seal'
  ga_bats_db_seal
  command -v jq >/dev/null 2>&1 || skip "jq required"
  [[ -f "${REAL_GA}" ]] || skip "glass-atrium not found: ${REAL_GA}"
  TARGET="$(mktemp -d -t ga-dispatch-wiring-bats.XXXXXX)"
  SETTINGS="${TARGET}/settings.json"
  CONFIG="${TARGET}/config.toml"
  printf '{}\n' >"${SETTINGS}"
  # the doctor rows read only the hook-binding and integrity lines: skip the manifest hashing, the
  # live auth self-test and the daemon-report scan through their test seams
  mkdir -p "${TARGET}/bin" "${TARGET}/empty-reports" "${TARGET}/data/logs" "${TARGET}/data/data"
  printf '#!/bin/bash\necho OK\n' >"${TARGET}/bin/claude"
  chmod +x "${TARGET}/bin/claude"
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

doctor() {
  run env GA_TARGET_HOME="${TARGET}" GA_CONFIG_TOML="${CONFIG}" GA_DATA_ROOT="${TARGET}/data" \
    GA_GENERATE_MANIFEST="${TARGET}/no-such-manifest-gen" GA_AUTH_CLAUDE_BIN="${TARGET}/bin/claude" \
    DOCTOR_AUTH_REPORTS_DIR="${TARGET}/empty-reports" "${REAL_GA}" doctor
}

# The copies of settings.json wire-hooks has left beside it, one per line, sorted.
backups() {
  find "${TARGET}" -name 'settings.json.ga-*' | LC_ALL=C sort
}

# Every Atrium binding as "event<TAB>matcher<TAB>basename<TAB>options", sorted: what a wiring is,
# whatever order its groups were written in.
atrium_bindings() {
  jq -r '.hooks // {} | to_entries[] | .key as $ev | .value[] | (.matcher // "") as $m | (.hooks // [])[]
    | select(.command | test("/\\.glass-atrium/hooks/"))
    | [$ev, $m, (.command | split("/") | last), (del(.type, .command) | tojson)] | @tsv' "${SETTINGS}" | LC_ALL=C sort
}

# A settings.json wired with switch $1 from nothing; its Atrium bindings go to file $2.
fresh_bindings() {
  printf '{}\n' >"${SETTINGS}"
  set_switch "$1"
  wire
  [[ "${status}" -eq 0 ]] || return 1
  atrium_bindings >"$2"
}

# The user's own additions to a wired settings.json: a top-level key, a hook inside the first group
# of each dispatchable event, and a group of their own.
add_user_content() {
  jq '.model = "user-pinned"
    | .hooks.PreToolUse[0].hooks += [{"type":"command","command":"~/my-hooks/mine.sh"}]
    | .hooks.PostToolUse += [{"matcher":"Bash","hooks":[{"type":"command","command":"~/my-hooks/post.sh"}]}]' \
    "${SETTINGS}" >"${SETTINGS}.t"
  mv -f -- "${SETTINGS}.t" "${SETTINGS}"
}

user_content_intact() {
  [[ "$(jq -r '.model' "${SETTINGS}")" == "user-pinned" ]] || return 1
  [[ "$(jq -r '[.hooks.PreToolUse[].hooks[].command | select(. == "~/my-hooks/mine.sh")] | length' "${SETTINGS}")" -eq 1 ]] || return 1
  [[ "$(jq -r '[.hooks.PostToolUse[] | select(.matcher == "Bash") | .hooks[].command | select(. == "~/my-hooks/post.sh")] | length' "${SETTINGS}")" -eq 1 ]] || return 1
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

@test "default: an absent table, an absent key and an unreadable value wire what the example config states" {
  local stated variant
  stated="$(awk '/^\[hooks\]/{f=1;next} /^\[/{f=0} f && /^dispatch[[:space:]]*=/{sub(/^[^=]*=[[:space:]]*/,""); print; exit}' "${GA}/config.toml.example")"
  [[ "${stated}" == "true" || "${stated}" == "false" ]] || {
    echo "config.toml.example [hooks] dispatch reads '${stated}'"
    return 1
  }
  fresh_bindings "${stated}" "${TARGET}/stated.tsv" || return 1
  [[ -s "${TARGET}/stated.tsv" ]] || return 1
  for variant in absent 'table' 'dispatch = "sometimes"' 'dispatch = 1' 'dispatch ='; do
    printf '{}\n' >"${SETTINGS}"
    case "${variant}" in
      absent) set_switch absent ;;
      table) printf '[meta]\ntimezone = "auto"\n\n[hooks]\n' >"${CONFIG}" ;;
      *) printf '[meta]\ntimezone = "auto"\n\n[hooks]\n%s\n' "${variant}" >"${CONFIG}" ;;
    esac
    wire
    [[ "${status}" -eq 0 ]] || return 1
    atrium_bindings >"${TARGET}/got.tsv"
    cmp -s "${TARGET}/stated.tsv" "${TARGET}/got.tsv" || {
      echo "config variant '${variant}' wires differently from dispatch = ${stated}"
      return 1
    }
  done
}

@test "existing install, switch turned on: one copy of the old file, the fresh dispatched wiring, then nothing to do" {
  fresh_bindings true "${TARGET}/fresh-on.tsv" || return 1
  # an install wired before the switch existed: per-hook rows, no [hooks] key written by anyone
  printf '{}\n' >"${SETTINGS}"
  set_switch false
  wire
  add_user_content
  cp -p -- "${SETTINGS}" "${TARGET}/before.json"
  local had new
  had="$(backups)"
  sleep 1 # backup names carry a one-second stamp
  set_switch true
  wire
  [[ "${status}" -eq 0 ]] || return 1
  new="$(comm -13 <(printf '%s\n' "${had}") <(backups))"
  [[ "$(grep -c . <<<"${new}")" -eq 1 && "${new}" == *"settings.json.ga-dispatch-backup."* ]] || {
    echo "copies taken by the switch: ${new:-none}"
    return 1
  }
  cmp -s "${new}" "${TARGET}/before.json" || return 1
  atrium_bindings >"${TARGET}/got.tsv"
  cmp -s "${TARGET}/fresh-on.tsv" "${TARGET}/got.tsv" || {
    diff "${TARGET}/fresh-on.tsv" "${TARGET}/got.tsv"
    return 1
  }
  user_content_intact || return 1
  [[ "${output}" == *"RESTART REQUIRED"* ]] || return 1
  # again: nothing written, nothing copied, nothing announced
  cp -p -- "${SETTINGS}" "${TARGET}/first.json"
  had="$(backups)"
  wire
  [[ "${status}" -eq 0 ]] || return 1
  cmp -s "${SETTINGS}" "${TARGET}/first.json" || return 1
  [[ "$(backups)" == "${had}" && "${output}" != *"RESTART REQUIRED"* ]] || return 1
}

@test "existing install, switch turned back off: every row returns as a fresh per-hook wiring has it, then nothing to do" {
  fresh_bindings false "${TARGET}/fresh-off.tsv" || return 1
  printf '{}\n' >"${SETTINGS}"
  set_switch true
  wire
  add_user_content
  cp -p -- "${SETTINGS}" "${TARGET}/before.json"
  local had new
  had="$(backups)"
  sleep 1
  set_switch false
  wire
  [[ "${status}" -eq 0 ]] || return 1
  new="$(comm -13 <(printf '%s\n' "${had}") <(backups))"
  # one copy before the dispatchers go, one before the rows are added back
  [[ "$(grep -c 'settings.json.ga-dispatch-backup\.' <<<"${new}")" -eq 1 && "$(grep -c 'settings.json.ga-backup\.' <<<"${new}")" -eq 1 &&
    "$(grep -c . <<<"${new}")" -eq 2 ]] || {
    echo "copies taken by the switch: ${new:-none}"
    return 1
  }
  cmp -s "$(grep 'ga-dispatch-backup' <<<"${new}")" "${TARGET}/before.json" || return 1
  atrium_bindings >"${TARGET}/got.tsv"
  cmp -s "${TARGET}/fresh-off.tsv" "${TARGET}/got.tsv" || {
    diff "${TARGET}/fresh-off.tsv" "${TARGET}/got.tsv"
    return 1
  }
  user_content_intact || return 1
  [[ "${output}" == *"RESTART REQUIRED"* ]] || return 1
  cp -p -- "${SETTINGS}" "${TARGET}/first.json"
  had="$(backups)"
  wire
  [[ "${status}" -eq 0 ]] || return 1
  cmp -s "${SETTINGS}" "${TARGET}/first.json" || return 1
  [[ "$(backups)" == "${had}" && "${output}" != *"RESTART REQUIRED"* ]] || return 1
}

@test "doctor: after wire-hooks has applied the switch, each way, no hook is dormant and no binding drifts" {
  local mode
  for mode in true false true; do
    set_switch "${mode}"
    wire
    [[ "${status}" -eq 0 ]] || return 1
    doctor
    [[ "${output}" != *"NOT bound"* && "${output}" != *"dormant hook binding(s)"* && "${output}" != *"NOT wired"* ]] || {
      echo "dispatch = ${mode}: $(grep -E 'NOT bound|dormant|NOT wired' <<<"${output}" | head -5)"
      return 1
    }
    [[ "${output}" != *"binding DRIFT"* && "${output}" != *"switch not applied"* ]] || {
      echo "dispatch = ${mode}: $(grep -E 'binding DRIFT|switch not applied' <<<"${output}" | head -5)"
      return 1
    }
    if [[ "${mode}" == "true" ]]; then
      [[ "${output}" == *"ok   : hook bound — PreToolUse -> block-dangerous-commands.sh (matcher=Bash) — run by dispatch-pretooluse.sh"* ]] || return 1
    else
      [[ "${output}" != *"run by dispatch-"* ]] || return 1
      [[ "${output}" == *"ok   : hook bound — PreToolUse -> block-dangerous-commands.sh (matcher=Bash)"* ]] || return 1
    fi
  done
}

@test "doctor: a switch wire-hooks has not applied yet reads as pending, with every hook still bound" {
  local mode other
  for mode in true false; do
    if [[ "${mode}" == "true" ]]; then other=false; else other=true; fi
    printf '{}\n' >"${SETTINGS}"
    set_switch "${other}"
    wire
    set_switch "${mode}"
    doctor
    [[ "$(grep -c "hook dispatch switch not applied" <<<"${output}")" -eq 2 ]] || {
      echo "dispatch = ${mode} over a wiring made with ${other}: $(grep -c "switch not applied" <<<"${output}") pending line(s)"
      return 1
    }
    [[ "${output}" != *"NOT bound"* && "${output}" != *"binding DRIFT"* ]] || return 1
  done
}

# ---- a HOME with a space: the dispatcher and the rows it replaces are stored quoted ---------------

# Every command under event $1, raw as stored, one per line, sorted.
raw_event_commands() {
  jq -r --arg ev "$1" '(.hooks[$ev] // [])[] | (.hooks // [])[] | .command' "${SETTINGS}" | LC_ALL=C sort
}

@test "a HOME with a space: the quoted dispatcher replaces the quoted rows, and off brings them back once" {
  local spaced="${TARGET}/my home" hooks
  hooks="${spaced}/.glass-atrium/hooks"
  mkdir -p -- "${spaced}"

  set_switch false
  HOME="${spaced}" GA_DATA_ROOT="${TARGET}/data" wire
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  raw_event_commands PreToolUse >"${TARGET}/pre-off"
  grep -qxF "'${hooks}/block-dangerous-commands.sh'" "${TARGET}/pre-off" || { cat "${TARGET}/pre-off"; return 1; }

  set_switch true
  HOME="${spaced}" GA_DATA_ROOT="${TARGET}/data" wire
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(raw_event_commands PreToolUse)" == "'${hooks}/dispatch-pretooluse.sh'" ]] || { raw_event_commands PreToolUse; return 1; }
  [[ "$(raw_event_commands PostToolUse)" == "'${hooks}/dispatch-posttooluse.sh'" ]] || { raw_event_commands PostToolUse; return 1; }

  cp -p -- "${SETTINGS}" "${TARGET}/on.json"
  HOME="${spaced}" GA_DATA_ROOT="${TARGET}/data" wire
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  cmp -s "${SETTINGS}" "${TARGET}/on.json" || { echo "a repeat run with dispatch on rewrote settings.json"; return 1; }

  set_switch false
  HOME="${spaced}" GA_DATA_ROOT="${TARGET}/data" wire
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  # the dispatcher is gone and each row is bound again exactly as the first run bound it
  [[ "$(raw_event_commands PreToolUse)" == "$(cat "${TARGET}/pre-off")" ]] || { raw_event_commands PreToolUse; return 1; }
}
