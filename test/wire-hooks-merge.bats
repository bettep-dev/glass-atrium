#!/usr/bin/env bats
# wire_hooks idempotent settings.json MERGE (glass-atrium `wire-hooks` subcommand).
#
# wire_hooks UPSERTS each EXPECTED_HOOK_BINDINGS entry into the user-owned
# settings.json under its event, attaching the declared matcher + the
# "$HOME/.glass-atrium/hooks/<basename>" command (repointed from ~/.claude/hooks).
# It MUST:
#   * MERGE (preserve every other key byte-for-byte) — never overwrite.
#   * be IDEMPOTENT — an already-present command is a no-op (no duplicate).
#   * be ATOMIC + BACKED UP — temp-file + mv, timestamped backup before mutating.
#   * LOUD-FAIL on a malformed settings.json; create a minimal {} when absent.
#
# Run via: bats test/wire-hooks-merge.bats
# Requires: bats (brew install bats-core), jq, bash 3.2+
#
# Hermetic strategy: GA_TARGET_HOME points the target (and thus SETTINGS_JSON =
# <target>/settings.json) at a throwaway temp dir, so the test drives the REAL
# wire_hooks against a synthetic settings.json WITHOUT touching ~/.claude.

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"
REAL_GA="${GA}/glass-atrium"

setup() {
  load 'lib/bats-db-seal'
  ga_bats_db_seal
  command -v jq >/dev/null 2>&1 || skip "jq required"
  [[ -f "${REAL_GA}" ]] || skip "glass-atrium not found: ${REAL_GA}"
  TARGET="$(mktemp -d -t ga-wire-bats.XXXXXX)"
  SETTINGS="${TARGET}/settings.json"
  # Skip 3 assertion-IRRELEVANT heavy doctor sections via the existing test-mode seams.
  # The doctor test asserts ONLY §6 dormant-count — never §8 manifest / auth self-test / §reports.
  mkdir -p "${TARGET}/bin" "${TARGET}/empty-reports"
  cat >"${TARGET}/bin/claude" <<'SH'
#!/bin/bash
echo OK
exit 0
SH
  chmod +x "${TARGET}/bin/claude"
  export GA_GENERATE_MANIFEST="${TARGET}/no-such-manifest-gen" # nonexistent → §8 SHA hashing skipped
  export GA_AUTH_CLAUDE_BIN="${TARGET}/bin/claude"             # echo-OK stub → no live claude -p network call
  export DOCTOR_AUTH_REPORTS_DIR="${TARGET}/empty-reports"     # empty dir → trivial daemon-reports scan
}

teardown() {
  if ga_guard_path "${TARGET:-}"; then rm -rf -- "${TARGET:?}"; fi
}

# Run the real wire-hooks subcommand against the sandboxed target.
run_wire_sandbox() {
  GA_TARGET_HOME="${TARGET}" run "${REAL_GA}" wire-hooks
}

# Count how many command entries (any event) reference the given basename.
count_bound() {
  local base="$1"
  jq --arg b "${base}" '
    [ .hooks // {} | to_entries[] | .value[]? | .hooks[]? | .command
      | select(endswith("/" + $b)) ] | length
  ' "${SETTINGS}"
}

@test "absent settings.json -> minimal skeleton created + all bindings wired" {
  [[ ! -f "${SETTINGS}" ]]
  run_wire_sandbox
  [[ "${status}" -eq 0 ]]
  # the merged file is valid JSON and now contains the 3 P1 advisory hooks
  jq -e . "${SETTINGS}" >/dev/null
  [[ "$(count_bound advisory-spawn-budget.sh)" -eq 1 ]]
  [[ "$(count_bound advisory-context-budget.sh)" -eq 1 ]]
  [[ "$(count_bound validate-tool-response.sh)" -eq 1 ]]
}

@test "absent binding -> added under the correct event with the right matcher" {
  printf '%s\n' '{ "hooks": {} }' >"${SETTINGS}"
  run_wire_sandbox
  [[ "${status}" -eq 0 ]]
  # advisory-spawn-budget lands under PreToolUse with matcher "Agent"
  run jq -r '.hooks.PreToolUse[] | select(.hooks[].command | endswith("/advisory-spawn-budget.sh")) | .matcher' "${SETTINGS}"
  [[ "${output}" == "Agent" ]]
  # validate-tool-response lands under PostToolUse with the WebFetch|WebSearch matcher
  run jq -r '.hooks.PostToolUse[] | select(.hooks[].command | endswith("/validate-tool-response.sh")) | .matcher' "${SETTINGS}"
  [[ "${output}" == 'WebFetch|WebSearch|mcp__.*(fetch|get|read|search).*' ]]
  # the command path is the repointed $HOME/.glass-atrium/hooks/<name> form
  run jq -r '.hooks.PreToolUse[] | select(.hooks[].command | endswith("/advisory-spawn-budget.sh")) | .hooks[].command' "${SETTINGS}"
  [[ "${output}" == "${HOME}/.glass-atrium/hooks/advisory-spawn-budget.sh" ]]
}

@test "already-present binding -> NOT duplicated (idempotent re-run)" {
  # first run wires everything from a bare skeleton
  printf '%s\n' '{ "hooks": {} }' >"${SETTINGS}"
  run_wire_sandbox
  [[ "${status}" -eq 0 ]]
  [[ "$(count_bound validate-tool-response.sh)" -eq 1 ]]
  # second run must be a pure no-op for every binding (no duplicates)
  run_wire_sandbox
  [[ "${status}" -eq 0 ]]
  [[ "$(count_bound advisory-spawn-budget.sh)" -eq 1 ]]
  [[ "$(count_bound advisory-context-budget.sh)" -eq 1 ]]
  [[ "$(count_bound validate-tool-response.sh)" -eq 1 ]]
  [[ "${output}" == *"skip (already wired)"* ]]
}

@test "pre-wired hook (any matcher) -> recognized as bound, no duplicate added" {
  # advisory-spawn-budget pre-wired under a DIFFERENT matcher group shape than
  # wire_hooks would create — basename compare within the event must still match.
  cat >"${SETTINGS}" <<'JSON'
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Agent", "hooks": [ { "type": "command", "command": "~/.claude/hooks/advisory-spawn-budget.sh" } ] }
    ]
  }
}
JSON
  run_wire_sandbox
  [[ "${status}" -eq 0 ]]
  # still exactly one advisory-spawn-budget entry (the pre-existing one), not 2
  [[ "$(count_bound advisory-spawn-budget.sh)" -eq 1 ]]
  [[ "${output}" == *"skip (already wired): PreToolUse -> advisory-spawn-budget.sh"* ]]
}

# Count command entries for a basename SCOPED to a specific matcher (matcher-aware
# — distinguishes the same hook bound under two different matchers).
count_bound_matcher() {
  local base="$1" matcher="$2"
  jq --arg b "${base}" --arg m "${matcher}" '
    [ .hooks // {} | to_entries[] | .value[]?
      | select((.matcher // "") == $m)
      | .hooks[]? | .command
      | select(endswith("/" + $b)) ] | length
  ' "${SETTINGS}"
}

@test "Workflow matcher -> BOTH Workflow hooks EMITTED by the wire loop as independent leaves" {
  # EMISSION axis — the one property no other suite owns. Three axes are in play.
  # roster MEMBERSHIP is owned: doctor-hook-bindings.bats :: write_full_settings is the general
  # guard (it names every roster leaf), and the hook-bindings-complete.bats membership test pins
  # the security-critical subset (it splits the roster's matcher column into a field it never
  # asserts); no per-event leaf count is asserted anywhere.
  # roster MATCHER VALUE is owned only for OTHER matchers — doctor-hook-bindings.bats
  # still pins per-tuple matcher reporting for Bash / Agent / Write|Edit|MultiEdit /
  # <none>, but it carries no Workflow-matcher case, so the jq select and the
  # count_bound_matcher calls below are the corpus's ONLY assertion on the
  # settings.json matcher VALUE "Workflow" (the hooks/test Workflow hits are the
  # PreToolUse envelope tool_name, a different field). Neither owned axis can witness
  # what wire_hooks EMITS: hook-bindings-complete reads lib/ga-env.sh's roster, and
  # doctor-hook-bindings asserts against a hand-written heredoc fixture
  # (write_full_settings), never against wire output. A hook-specific `continue`
  # inside the roster-generic wire_hooks loop, roster fully intact, reds HERE and
  # nowhere else.
  # Both hooks declare the SAME matcher, so this is also the wire-side pin that
  # they land as two INDEPENDENT, non-masking leaves: is_hook_bound keys on
  # basename WITHIN the matcher, and a matcher-only key would let the first
  # Workflow row mask the second into a silent skip.
  printf '%s\n' '{ "hooks": {} }' >"${SETTINGS}"
  run_wire_sandbox
  [[ "${status}" -eq 0 ]] || return 1

  local a='enforce-workflow-verify-stage.sh' b='lint-workflow-template-literal.sh'
  # every Workflow-matcher command for the two basenames, sorted — one read that
  # pins event + matcher + repointed command path together.
  local cmds
  cmds="$(jq -r --arg a "${a}" --arg b "${b}" '
    [ .hooks.PreToolUse[]? | select((.matcher // "") == "Workflow")
      | .hooks[]?.command | select(endswith("/" + $a) or endswith("/" + $b)) ]
    | sort | join(",")' "${SETTINGS}")"

  # ONE && chain: every clause decides the test. Written as separate mid-body
  # [[ ]] lines they would be inert on macOS — bash 3.2 errexit does not fire on a
  # failing [[ ]] keyword conditional, so only the LAST line reds the test there;
  # CI's bash 5.3 does fire (measured: 3.2.57 vs 5.3.9, bats 1.13.0 on both legs).
  [[ "$(count_bound "${a}")" -eq 1 ]] &&
    [[ "$(count_bound "${b}")" -eq 1 ]] &&
    [[ "$(count_bound_matcher "${a}" 'Workflow')" -eq 1 ]] &&
    [[ "$(count_bound_matcher "${b}" 'Workflow')" -eq 1 ]] &&
    [[ "${cmds}" == "${HOME}/.glass-atrium/hooks/${a},${HOME}/.glass-atrium/hooks/${b}" ]]
}

@test "two-matcher one-hook -> Bash matcher added when Write|Edit|MultiEdit already present" {
  # validate-secret-scan.sh pre-wired ONLY under Write|Edit|MultiEdit. wire_hooks must add
  # the SECOND (Bash) matcher group — the Write|Edit|MultiEdit presence must NOT mask it
  # (command-WITHIN-matcher idempotency key, not command-within-event).
  cat >"${SETTINGS}" <<'JSON'
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Write|Edit|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-secret-scan.sh" } ] }
    ]
  }
}
JSON
  run_wire_sandbox
  [[ "${status}" -eq 0 ]]
  # exactly one Write|Edit|MultiEdit and one Bash group for validate-secret-scan (no dup)
  [[ "$(count_bound_matcher validate-secret-scan.sh 'Write|Edit|MultiEdit')" -eq 1 ]]
  [[ "$(count_bound_matcher validate-secret-scan.sh 'Bash')" -eq 1 ]]
  [[ "$(count_bound_matcher validate-secret-scan.sh 'NotebookEdit')" -eq 1 ]]
  # total across matchers = 3 (one per matcher: Write|Edit|MultiEdit, Bash, NotebookEdit), no duplicate
  [[ "$(count_bound validate-secret-scan.sh)" -eq 3 ]]
  [[ "${output}" == *"wired: PreToolUse -> validate-secret-scan.sh (matcher=Bash)"* ]]
  [[ "${output}" == *"skip (already wired): PreToolUse -> validate-secret-scan.sh (matcher=Write|Edit|MultiEdit)"* ]]
}

@test "U-B stale matcher -> a bogus matcher on a MATCHER-LESS expected hook is dropped" {
  # agent-tracker.sh is expected under SubagentStart with NO matcher. A row carrying
  # a matcher is therefore stale. This is the empty-field edge: the expected matcher
  # is "", which a tab-IFS read would silently collapse away.
  cat >"${SETTINGS}" <<'JSON'
{
  "hooks": {
    "SubagentStart": [
      { "matcher": "Bogus", "hooks": [ { "type": "command", "command": "~/.claude/hooks/agent-tracker.sh" } ] }
    ]
  }
}
JSON
  run_wire_sandbox
  [[ "${status}" -eq 0 ]]
  [[ "$(count_bound agent-tracker.sh)" -eq 2 ]] # SubagentStart + SubagentStop, both matcher-less
  [[ "$(count_bound_matcher agent-tracker.sh 'Bogus')" -eq 0 ]]
  run jq -r '[ .hooks.SubagentStart[] | select(.hooks[].command | endswith("/agent-tracker.sh")) | (.matcher // "<none>") ] | join(",")' "${SETTINGS}"
  [[ "${output}" == "<none>" ]]
}

@test "user-owned keys -> PRESERVED untouched across the merge" {
  cat >"${SETTINGS}" <<'JSON'
{
  "permissions": { "allow": ["Bash(ls:*)"], "deny": [] },
  "env": { "MY_USER_VAR": "keepme" },
  "model": "user-pinned-model",
  "statusLine": { "type": "command", "command": "my-statusline" },
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/.claude/hooks/my-own-hook.sh" } ] }
    ]
  }
}
JSON
  run_wire_sandbox
  [[ "${status}" -eq 0 ]]
  # every user-owned key is byte-equal to its pre-merge value
  [[ "$(jq -c '.permissions' "${SETTINGS}")" == '{"allow":["Bash(ls:*)"],"deny":[]}' ]]
  [[ "$(jq -r '.env.MY_USER_VAR' "${SETTINGS}")" == "keepme" ]]
  [[ "$(jq -r '.model' "${SETTINGS}")" == "user-pinned-model" ]]
  [[ "$(jq -r '.statusLine.command' "${SETTINGS}")" == "my-statusline" ]]
  # the user's OWN hook entry survives alongside the newly merged Atrium ones
  [[ "$(count_bound my-own-hook.sh)" -eq 1 ]]
  [[ "$(count_bound advisory-spawn-budget.sh)" -eq 1 ]]
}

@test "merge backs up settings.json to a timestamped file before mutating" {
  printf '%s\n' '{ "hooks": {} }' >"${SETTINGS}"
  run_wire_sandbox
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"backed up settings.json -> ${SETTINGS}.ga-backup."* ]]
  # the backup exists and is valid JSON identical to the pre-merge content
  local backup
  backup="$(find "${TARGET}" -name 'settings.json.ga-backup.*' | head -1)"
  [[ -n "${backup}" ]]
  [[ "$(jq -c . "${backup}")" == '{"hooks":{}}' ]]
}

@test "malformed settings.json -> ABORT, original left intact (no corruption)" {
  printf '%s\n' '{ this is not json' >"${SETTINGS}"
  run_wire_sandbox
  [[ "${status}" -ne 0 ]]
  [[ "${output}" == *"not valid JSON"* ]]
  # the broken file is untouched (still byte-identical) — never silently rewritten
  [[ "$(cat "${SETTINGS}")" == '{ this is not json' ]]
}

@test "settings.json IS a symlink (dotfiles) -> converted to a regular file, link severed, target preserved, backup taken" {
  # RISKY EDGE (a): a dotfiles-managed settings.json is a SYMLINK into an external
  # store. wire_hooks `cp -p` FOLLOWS the symlink into the backup (backup = target
  # content), then `mv -f RENDER_TMP SETTINGS_JSON` REPLACES the symlink NAME with
  # a regular file — SEVERING the dotfiles link while leaving the original target
  # file byte-untouched. This pins all four current-behavior facts so a later
  # hook-repoint change cannot worsen the severance unnoticed.
  local store="${TARGET}/dotfiles-store"
  mkdir -p "${store}"
  local target_file="${store}/real-settings.json"
  cat >"${target_file}" <<'JSON'
{ "model": "dotfiles-pinned", "hooks": {} }
JSON
  local before_target
  before_target="$(jq -cS . "${target_file}")"
  ln -s "${target_file}" "${SETTINGS}"
  [[ -L "${SETTINGS}" ]] # precondition: settings.json starts as a symlink

  run_wire_sandbox
  [[ "${status}" -eq 0 ]]

  # FACT 1 — settings.json is now a REGULAR file (no longer a symlink)
  [[ -f "${SETTINGS}" && ! -L "${SETTINGS}" ]]
  # FACT 2 — the dotfiles link is SEVERED: the new regular file is a distinct inode
  # from the store target (mutating settings.json no longer writes through).
  [[ "$(count_bound advisory-spawn-budget.sh)" -eq 1 ]] # merge landed on the new file
  # FACT 3 — the original target file is byte-preserved (never written through)
  [[ "$(jq -cS . "${target_file}")" == "${before_target}" ]]
  [[ "$(jq -r '.hooks | has("PreToolUse")' "${target_file}")" == "false" ]]
  # FACT 4 — a timestamped backup exists, and it holds the pre-merge (followed) content
  [[ "${output}" == *"backed up settings.json -> ${SETTINGS}.ga-backup."* ]]
  local backup
  backup="$(find "${TARGET}" -name 'settings.json.ga-backup.*' | head -1)"
  [[ -n "${backup}" ]]
  [[ "$(jq -r '.model' "${backup}")" == "dotfiles-pinned" ]]
}

@test "doctor reports 0 dormant after wire-hooks (reconciliation)" {
  # bare skeleton → wire → doctor must report no dormant bindings
  printf '%s\n' '{ "hooks": {} }' >"${SETTINGS}"
  run_wire_sandbox
  [[ "${status}" -eq 0 ]] || return 1
  GA_TARGET_HOME="${TARGET}" run "${REAL_GA}" doctor
  # ONE && chain so the DORMANCY claim — the whole point of this case — actually
  # decides it. As three separate mid-body [[ ]] lines the first two were inert on
  # macOS: bash 3.2 errexit does not fire on a failing [[ ]] keyword conditional, so
  # only the last line could red the case there and the reconciliation claim asserted
  # nothing (CI's bash 5.3 does fire; measured 3.2.57 vs 5.3.9, bats 1.13.0 both legs).
  [[ "${output}" != *"dormant hook binding(s)"* ]] &&
    [[ "${output}" == *"ok   : hook bound — PreToolUse -> advisory-spawn-budget.sh"* ]] &&
    [[ "${output}" == *"ok   : hook bound — PostToolUse -> validate-tool-response.sh"* ]]
}

# Drive the REAL wire_hooks with the binding-options table replaced by $1 (rows, one per line):
# the shipped table may hold no row, so the reader is the seam, never a fake hook.
run_wire_with_options() {
  run env GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${TARGET}/data" bash -c '
    set -Eeuo pipefail
    # shellcheck source=/dev/null
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    option_rows="$2"
    get_expected_binding_option_rows() { printf "%s\n" "${option_rows}"; }
    wire_hooks
  ' _ "${GA}" "$1"
}

readonly STOP_OPTIONS_ROW=$'Stop\tcost-tracker.sh\t{"asyncRewake":true,"timeout":1200}'

# the command object(s) bound for one basename under one event, compact JSON, one per line.
command_objects() {
  jq -c --arg ev "$1" --arg b "$2" '
    (.hooks[$ev] // [])[] | .hooks[]? | select(.command | endswith("/" + $b))' "${SETTINGS}"
}

@test "declared binding options land on that binding's command only; an option-less binding stays type + command" {
  run_wire_with_options "${STOP_OPTIONS_ROW}"

  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(command_objects Stop cost-tracker.sh)" == "{\"type\":\"command\",\"command\":\"${HOME}/.glass-atrium/hooks/cost-tracker.sh\",\"asyncRewake\":true,\"timeout\":1200}" ]] || {
    echo "options row: $(command_objects Stop cost-tracker.sh)"
    return 1
  }
  [[ "$(command_objects Stop advisory-preedit-facts.sh)" == "{\"type\":\"command\",\"command\":\"${HOME}/.glass-atrium/hooks/advisory-preedit-facts.sh\"}" ]] || {
    echo "plain row: $(command_objects Stop advisory-preedit-facts.sh)"
    return 1
  }
}

@test "an already-wired binding whose declared options drifted is repaired, and every key the user owns survives" {
  run_wire_with_options ""
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  jq '(.hooks.Stop[].hooks[] | select(.command | endswith("/cost-tracker.sh"))) += {timeout: 30, statusMessage: "mine"}
    | (.hooks.Stop[].hooks[] | select(.command | endswith("/advisory-preedit-facts.sh"))) += {timeout: 45}' \
    "${SETTINGS}" >"${SETTINGS}.next" || return 1
  mv -f "${SETTINGS}.next" "${SETTINGS}"

  run_wire_with_options "${STOP_OPTIONS_ROW}"

  [[ "${status}" -eq 0 && "${output}" == *"repaired binding options: Stop -> cost-tracker.sh"* ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(command_objects Stop cost-tracker.sh | jq -c '{asyncRewake, timeout, statusMessage}')" == '{"asyncRewake":true,"timeout":1200,"statusMessage":"mine"}' ]] || {
    echo "repaired row: $(command_objects Stop cost-tracker.sh)"
    return 1
  }
  [[ "$(command_objects Stop advisory-preedit-facts.sh | jq -c '.timeout')" == "45" ]] || {
    echo "user-owned timeout: $(command_objects Stop advisory-preedit-facts.sh)"
    return 1
  }
}

@test "a re-wire whose declared options are already in place writes nothing" {
  run_wire_with_options "${STOP_OPTIONS_ROW}"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  local before backups_before
  before="$(cat "${SETTINGS}")"
  backups_before="$(find "${TARGET}" -name 'settings.json.ga-*backup*' | wc -l)"

  run_wire_with_options "${STOP_OPTIONS_ROW}"

  [[ "${status}" -eq 0 && "$(cat "${SETTINGS}")" == "${before}" ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(find "${TARGET}" -name 'settings.json.ga-*backup*' | wc -l)" -eq "${backups_before}" ]] || {
    echo "a no-op re-wire took a backup: ${output}"
    return 1
  }
}

# ---- hooks path the shell would split (a HOME with a space) ----------------------------------------
# Claude Code runs each stored command through a shell, so a command is only as good as `sh -c` makes it.

# wire-hooks with HOME=$1 against the sandboxed target.
run_wire_at_home() {
  run env HOME="$1" GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${TARGET}/data" "${REAL_GA}" wire-hooks
}

# is_hook_bound <event> <basename> <matcher> with HOME=$1, read from the sandboxed settings.json.
bound_at_home() {
  env HOME="$1" GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${TARGET}/data" bash -c '
    set -Eeuo pipefail
    # shellcheck source=/dev/null
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    is_hook_bound "$2" "$3" "$4"
  ' _ "${GA}" "$2" "$3" "$4"
}

# Every EXPECTED_HOOK_BINDINGS basename, one per line, sorted unique.
expected_basenames() {
  awk '/^[[:space:]]*EXPECTED_HOOK_BINDINGS=\(/{f=1;next} f&&/^[[:space:]]*\)[[:space:]]*$/{f=0} f' "${GA}/lib/ga-env.sh" \
    | sed 's/^[[:space:]]*"//; s/"[[:space:]]*$//' | awk -F'\t' '{ print $2 }' | LC_ALL=C sort -u
}

# A stub for every expected hook under <home>/.glass-atrium/hooks: each appends its own basename to ${TARGET}/ran.
write_stub_hooks() {
  local dir="$1/.glass-atrium/hooks" base
  mkdir -p -- "${dir}"
  while IFS= read -r base; do
    # shellcheck disable=SC2016  # the stub expands $0 at its own run time
    printf '#!/bin/sh\nprintf "%%s\\n" "${0##*/}" >>"%s/ran"\n' "${TARGET}" >"${dir}/${base}"
    chmod +x "${dir}/${base}"
  done < <(expected_basenames)
}

# Every stored hook command, one per line, in file order.
stored_commands() {
  jq -r '.hooks // {} | to_entries[] | .value[]? | .hooks[]? | .command' "${SETTINGS}"
}

# Run every stored command the way the client does; fail on the first that does not exit 0.
run_stored_commands() {
  local cmd
  while IFS= read -r cmd; do
    sh -c "${cmd}" </dev/null || {
      echo "did not run: ${cmd}"
      return 1
    }
  done < <(stored_commands)
}

@test "a HOME with a space wires every command quoted, and a shell runs each one" {
  local spaced="${TARGET}/my home" dir total
  dir="${spaced}/.glass-atrium/hooks"
  write_stub_hooks "${spaced}"
  printf '%s\n' '{}' >"${SETTINGS}"
  run_wire_at_home "${spaced}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }

  total="$(stored_commands | wc -l | tr -d ' ')"
  [[ "${total}" -gt 0 ]] || { cat "${SETTINGS}"; return 1; }
  # each command is the hook path in single quotes — one shell word
  [[ "$(jq -r --arg d "${dir}/" --arg q "'" '[ .hooks[][] | .hooks[] | .command
      | select((startswith($q + $d) and endswith($q)) | not) ] | length' "${SETTINGS}")" -eq 0 ]] || {
    stored_commands
    return 1
  }
  run_stored_commands || return 1
  # every command reached its own stub: one line per stored command, each expected hook among them
  [[ "$(wc -l <"${TARGET}/ran" | tr -d ' ')" -eq "${total}" ]] || { cat "${TARGET}/ran"; return 1; }
  [[ "$(LC_ALL=C sort -u "${TARGET}/ran")" == "$(expected_basenames)" ]] || { LC_ALL=C sort -u "${TARGET}/ran"; return 1; }
}

@test "under a HOME with a space each wired row reads as bound, and a second wire writes nothing" {
  local spaced="${TARGET}/my home" before backups_before
  mkdir -p -- "${spaced}"
  printf '%s\n' '{}' >"${SETTINGS}"
  run_wire_at_home "${spaced}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(bound_at_home "${spaced}" PreToolUse advisory-spawn-budget.sh Agent)" == "yes" ]] || return 1
  [[ "$(bound_at_home "${spaced}" PreToolUse validate-secret-scan.sh Bash)" == "yes" ]] || return 1
  [[ "$(bound_at_home "${spaced}" Stop cost-tracker.sh "")" == "yes" ]] || return 1
  [[ "$(bound_at_home "${spaced}" PreToolUse advisory-spawn-budget.sh Bash)" == "no" ]] || return 1

  before="$(cat "${SETTINGS}")"
  backups_before="$(find "${TARGET}" -name 'settings.json.ga-*backup*' | wc -l)"
  run_wire_at_home "${spaced}"
  [[ "${status}" -eq 0 && "$(cat "${SETTINGS}")" == "${before}" ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"wire_hooks: 0 binding(s) added"* ]] || { echo "${output}"; return 1; }
  [[ "$(find "${TARGET}" -name 'settings.json.ga-*backup*' | wc -l)" -eq "${backups_before}" ]] || {
    echo "a no-op re-wire took a backup: ${output}"
    return 1
  }
}

@test "a bare command under a HOME with a space is rewritten quoted once, with no second binding" {
  local spaced="${TARGET}/my home" dir before
  dir="${spaced}/.glass-atrium/hooks"
  write_stub_hooks "${spaced}"
  mkdir -p -- "${spaced}/my-hooks"
  printf '#!/bin/sh\nexit 0\n' >"${spaced}/my-hooks/mine.sh"
  chmod +x "${spaced}/my-hooks/mine.sh"
  # a wiring written before commands were quoted: the bare path splits at the space and never ran
  jq -n --arg d "${dir}/" --arg mine "'${spaced}/my-hooks/mine.sh'" '{
    hooks: { PreToolUse: [
      { matcher: "Agent", hooks: [ { type: "command", command: ($d + "advisory-spawn-budget.sh") } ] },
      { matcher: "Bash", hooks: [
          { type: "command", command: "~/.glass-atrium/hooks/block-dangerous-commands.sh" },
          { type: "command", command: $mine } ] }
    ] } }' >"${SETTINGS}"
  run_wire_at_home "${spaced}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }

  # the bare command became the quoted one — the same binding, not a second one beside it
  [[ "$(jq -c '[ .hooks.PreToolUse[] | .hooks[] | .command | select(contains("advisory-spawn-budget.sh")) ]' "${SETTINGS}")" \
    == "$(jq -cn --arg c "'${dir}/advisory-spawn-budget.sh'" '[$c]')" ]] || { stored_commands; return 1; }
  # a ~/ command already runs under this HOME: kept as written, and read as the binding it is
  [[ "$(jq -c '[ .hooks.PreToolUse[] | .hooks[] | .command | select(contains("block-dangerous-commands.sh")) ]' "${SETTINGS}")" \
    == '["~/.glass-atrium/hooks/block-dangerous-commands.sh"]' ]] || { stored_commands; return 1; }
  # the user's own command is untouched
  [[ "$(jq -r --arg mine "'${spaced}/my-hooks/mine.sh'" '.hooks.PreToolUse[1].hooks[1].command == $mine' "${SETTINGS}")" == "true" ]] || { stored_commands; return 1; }
  [[ -n "$(find "${TARGET}" -name 'settings.json.ga-repoint-backup.*')" ]] || { echo "no backup before the rewrite"; return 1; }
  HOME="${spaced}" GA_DATA_ROOT="${TARGET}/data" run_stored_commands || return 1

  before="$(cat "${SETTINGS}")"
  run_wire_at_home "${spaced}"
  [[ "${status}" -eq 0 && "$(cat "${SETTINGS}")" == "${before}" ]] || { echo "${output}"; return 1; }
  [[ "$(find "${TARGET}" -name 'settings.json.ga-repoint-backup.*' | wc -l)" -eq 1 ]] || { echo "the second run rewrote again"; return 1; }
}

@test "a plain HOME keeps the bare command, and a command someone quoted by hand is the same binding" {
  local home="${TARGET}/home" dir
  dir="${home}/.glass-atrium/hooks"
  write_stub_hooks "${home}"
  jq -n --arg single "'${dir}/advisory-spawn-budget.sh'" --arg double "\"${dir}/validate-output.sh\"" '{
    hooks: {
      PreToolUse: [ { matcher: "Agent", hooks: [ { type: "command", command: $single } ] } ],
      PostToolUse: [ { hooks: [ { type: "command", command: $double } ] } ]
    } }' >"${SETTINGS}"
  run_wire_at_home "${home}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }

  # the two hand-quoted commands are still the only bindings of their hooks, byte-for-byte
  [[ "$(jq -c '[ .hooks[][] | .hooks[] | .command | select(contains("advisory-spawn-budget.sh")) ]' "${SETTINGS}")" \
    == "$(jq -cn --arg c "'${dir}/advisory-spawn-budget.sh'" '[$c]')" ]] || { stored_commands; return 1; }
  [[ "$(jq -c '[ .hooks[][] | .hooks[] | .command | select(contains("validate-output.sh")) ]' "${SETTINGS}")" \
    == "$(jq -cn --arg c "\"${dir}/validate-output.sh\"" '[$c]')" ]] || { stored_commands; return 1; }
  # every command this run wrote is the bare absolute path, as before
  [[ "$(jq -r --arg d "${dir}/" '[ .hooks[][] | .hooks[] | .command
      | select(contains("advisory-spawn-budget.sh") or contains("validate-output.sh") | not)
      | select(startswith($d) | not) ] | length' "${SETTINGS}")" -eq 0 ]] || { stored_commands; return 1; }
  run_stored_commands || return 1
}

@test "a HOME with a non-ASCII letter keeps the bare command, and a shell runs it" {
  local home="${TARGET}/Zoë" dir
  dir="${home}/.glass-atrium/hooks"
  write_stub_hooks "${home}"
  printf '%s\n' '{}' >"${SETTINGS}"
  run_wire_at_home "${home}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(jq -r '.hooks.PreToolUse[] | select(.matcher == "Agent") | .hooks[] | .command | select(endswith("/advisory-spawn-budget.sh"))' "${SETTINGS}")" \
    == "${dir}/advisory-spawn-budget.sh" ]] || { stored_commands; return 1; }
  run_stored_commands || return 1
}

@test "a HOME with a single quote refuses to wire rather than write hooks that never run" {
  local quoted="${TARGET}/o'brien"
  mkdir -p -- "${quoted}"
  printf '%s\n' '{}' >"${SETTINGS}"
  run_wire_at_home "${quoted}"
  [[ "${status}" -ne 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"single quote or a control character"* ]] || { echo "${output}"; return 1; }
  [[ "$(jq -c . "${SETTINGS}")" == '{}' ]] || { cat "${SETTINGS}"; return 1; }
}

@test "declared options are repaired on a quoted command" {
  local spaced="${TARGET}/my home"
  mkdir -p -- "${spaced}"
  jq -n --arg c "'${spaced}/.glass-atrium/hooks/cost-tracker.sh'" \
    '{ hooks: { Stop: [ { hooks: [ { type: "command", command: $c, timeout: 5 } ] } ] } }' >"${SETTINGS}"
  run env HOME="${spaced}" GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${TARGET}/data" bash -c '
    set -Eeuo pipefail
    # shellcheck source=/dev/null
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    option_rows="$2"
    get_expected_binding_option_rows() { printf "%s\n" "${option_rows}"; }
    reconcile_hook_binding_options
  ' _ "${GA}" "${STOP_OPTIONS_ROW}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(jq -c '.hooks.Stop[0].hooks[0] | {asyncRewake, timeout}' "${SETTINGS}")" == '{"asyncRewake":true,"timeout":1200}' ]] || {
    cat "${SETTINGS}"
    return 1
  }
}

@test "doctor reads the quoted commands of a HOME with a space as bound, with no binding drift" {
  local spaced="${TARGET}/my home"
  mkdir -p -- "${spaced}"
  printf '%s\n' '{}' >"${SETTINGS}"
  run_wire_at_home "${spaced}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  run env HOME="${spaced}" GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${TARGET}/data" "${REAL_GA}" doctor
  [[ "${output}" != *"dormant hook binding(s)"* ]] &&
    [[ "${output}" == *"ok   : hook bound — PreToolUse -> advisory-spawn-budget.sh"* ]] &&
    [[ "${output}" == *"no altered or surplus Atrium binding"* ]] || {
    echo "${output}"
    return 1
  }
}
