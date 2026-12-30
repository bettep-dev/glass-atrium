#!/usr/bin/env bats
# Doctor hook event-binding check (glass-atrium run_doctor §6).
#
# The installer deploys hook FILES but the event->hook WIRING lives only in the
# user-owned settings.json (NOT in manifest.json). A clean/partial install leaves
# deployed hooks DORMANT. run_doctor §6 reads settings.json READ-ONLY and WARNs
# per missing binding — it must NEVER write settings.json (mutation-free).
#
# Run via: bats test/doctor-hook-bindings.bats
# Requires: bats (brew install bats-core), jq, bash 3.2+
#
# Hermetic strategy: GA_TARGET_HOME points the target (and thus SETTINGS_JSON =
# <target>/settings.json) at a throwaway temp dir, so the test drives the REAL
# run_doctor against a synthetic settings.json without touching ~/.claude. We
# assert ONLY on the §6 binding lines; §1-5 verdicts are out of scope here.
# Every doctor run reads the remote listener through the ga_remote_run shadow
# (test/lib/remote-run-stub.bash) — none open unless a row sets LISTEN_NAME — never
# this host's sockets, where a live monitor's remote listener would FAIL the verdict.

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
REAL_GA="${GA}/glass-atrium"
CORE="${GA}/lib/ga-env.sh"
REPO_MANIFEST="${GA}/manifest.json"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  load 'lib/bats-db-seal'
  ga_bats_db_seal
  load 'lib/remote-run-stub'
  # the doctor reads its drop log, rewire marker and auth reports under GA_DATA_ROOT → this test's own root
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR:?}/ga-data-root"
  mkdir -p "${GA_DATA_ROOT}/logs" "${GA_DATA_ROOT}/data"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  [[ -f "${REAL_GA}" ]] || skip "glass-atrium not found: ${REAL_GA}"
  TARGET="$(mktemp -d -t ga-doctor-bats.XXXXXX)"
  SETTINGS="${TARGET}/settings.json"
  # Skip 3 assertion-IRRELEVANT heavy doctor sections via the existing test-mode seams.
  # This suite asserts ONLY §6 hook-binding lines — never §8 manifest / auth self-test / §reports.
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
  if ga_guard_path "${GA_SANDBOX:-}"; then rm -rf -- "${GA_SANDBOX:?}"; fi
  if ga_guard_path "${TARGET:-}"; then rm -rf -- "${TARGET:?}"; fi
}

# settings.json with every EXPECTED_HOOK_BINDINGS entry wired under its event.
# Mirrors the live shape: .hooks.<event>[].hooks[].command (~/.claude/hooks/...).
write_full_settings() {
  cat >"${SETTINGS}" <<'JSON'
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Agent", "hooks": [ { "type": "command", "command": "~/.claude/hooks/advisory-context-budget.sh" } ] },
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/.claude/hooks/advisory-egress-secret.sh" } ] },
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/.claude/hooks/advisory-raw-store-read.sh" } ] },
      { "matcher": "Agent", "hooks": [ { "type": "command", "command": "~/.claude/hooks/advisory-spawn-budget.sh" } ] },
      { "matcher": "Agent", "hooks": [ { "type": "command", "command": "~/.claude/hooks/advisory-spawn-cost.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/advisory-subagent-budget.sh" } ] },
      { "matcher": "Write|Edit|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/advisory-worktree-writer-lock.sh" } ] },
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/.claude/hooks/block-dangerous-commands.sh" } ] },
      { "matcher": "mcp__.*", "hooks": [ { "type": "command", "command": "~/.claude/hooks/block-monitor-browser.sh", "onFailure": "block" } ] },
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/.claude/hooks/block-owner-impersonation.sh" } ] },
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/.claude/hooks/enforce-commit-guard.sh" } ] },
      { "matcher": "Write|Edit|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/enforce-delegation.sh" } ] },
      { "matcher": "NotebookEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/enforce-delegation.sh" } ] },
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/.claude/hooks/enforce-heavy-command.sh" } ] },
      { "matcher": "Agent|Workflow", "hooks": [ { "type": "command", "command": "~/.claude/hooks/enforce-machine-load.sh" } ] },
      { "matcher": "Agent", "hooks": [ { "type": "command", "command": "~/.claude/hooks/enforce-verification-gate.sh" } ] },
      { "matcher": "Workflow", "hooks": [ { "type": "command", "command": "~/.claude/hooks/enforce-workflow-verify-stage.sh" } ] },
      { "matcher": "Workflow", "hooks": [ { "type": "command", "command": "~/.claude/hooks/lint-workflow-template-literal.sh" } ] },
      { "matcher": "Agent", "hooks": [ { "type": "command", "command": "~/.claude/hooks/telemetry-activation.sh" } ] },
      { "matcher": "Write|Edit|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-edit-syntax.sh" } ] },
      { "matcher": "Write|Edit|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-pre-write-raw.sh" } ] },
      { "matcher": "Write|Edit|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-prompt.sh" } ] },
      { "matcher": "Write|Edit|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-scope-drift.sh" } ] },
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-secret-scan.sh" } ] },
      { "matcher": "NotebookEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-secret-scan.sh" } ] },
      { "matcher": "Write|Edit|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-secret-scan.sh" } ] }
    ],
    "PostToolUse": [
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/.claude/hooks/detect-secret-file-write.sh" } ] },
      { "matcher": "Agent", "hooks": [ { "type": "command", "command": "~/.claude/hooks/enforce-verification-gate.sh" } ] },
      { "matcher": "Edit|Write|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/post-edit-format.sh" } ] },
      { "matcher": "Write", "hooks": [ { "type": "command", "command": "~/.claude/hooks/post-edit-outcome-sync.sh" } ] },
      { "matcher": "Edit|Write|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/post-edit-typecheck.sh" } ] },
      { "matcher": "Edit|Write|MultiEdit", "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-large-diff.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-output.sh" } ] },
      { "matcher": "WebFetch|WebSearch|mcp__.*(fetch|get|read|search).*", "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-tool-response.sh" } ] }
    ],
    "PostToolBatch": [
      { "hooks": [ { "type": "command", "command": "~/.glass-atrium/hooks/queue-permission-prompt.sh", "timeout": 10 } ] }
    ],
    "SessionStart": [
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-session-context.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/prune-security-warnings-state.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/prune-session-spawns.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/queue-listener.sh", "asyncRewake": true, "timeout": 86400 } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/queue-session-register.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/validate-compliance-matrix.sh" } ] }
    ],
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-reply-language.sh" } ] }
    ],
    "Stop": [
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/advisory-preedit-facts.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/cost-tracker.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/post-edit-typecheck.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/queue-listener.sh", "asyncRewake": true, "timeout": 86400 } ] },
      { "hooks": [ { "type": "command", "command": "~/.glass-atrium/hooks/queue-permission-prompt.sh", "timeout": 10 } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/queue-turn-end-check.sh" } ] }
    ],
    "SubagentStart": [
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/agent-tracker.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-rules.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-01.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-02.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-03.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-04.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-05.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-06.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-07.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-08.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-09.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-10.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-11.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/inject-scope-part-12.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/telemetry-activation.sh" } ] }
    ],
    "SubagentStop": [
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/agent-tracker.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/post-edit-typecheck.sh" } ] },
      { "hooks": [ { "type": "command", "command": "~/.glass-atrium/hooks/queue-permission-prompt.sh", "timeout": 10 } ] },
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/track-outcome.sh" } ] }
    ],
    "PreCompact": [
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/pre-compact.sh" } ] }
    ],
    "SessionEnd": [
      { "hooks": [ { "type": "command", "command": "~/.claude/hooks/queue-session-deregister.sh" } ] }
    ],
    "PermissionRequest": [
      { "hooks": [ { "type": "command", "command": "~/.glass-atrium/hooks/queue-permission-prompt.sh", "timeout": 10 } ] }
    ]
  }
}
JSON
}

# Run the real doctor against the sandboxed target. Doctor returns 0 (PASS) even
# with dormant-binding warnings, so `run` (which records exit in $status) tolerates
# a §1-5 FAIL too — we assert on stdout lines, not the exit code.
run_doctor_sandbox() {
  make_ga_sandbox
  run_doctor_ga_sandbox
}

# --- executability of WIRED hooks (§6 second dormant class) -------------------
#
# A hook can be wired in settings.json AND present on disk yet mode-644: Claude Code
# spawns each binding as a COMMAND, so the protection never runs. Covering that class
# needs a GA root whose hooks/ dir the test OWNS — the real repo hooks dir is mode-755
# and a test must never chmod it. scripts/ and each lib file are symlinked so the code
# under test is the REAL doctor; lib/ga-remote.sh alone also sources the listener shadow
# (make_remote_stub_lib). Only the entry point is COPIED, because resolve_self walks a
# symlink chain back to its origin (a symlinked entry would re-resolve to the repo).
# The hook files are stubs: the check stats the mode, never the content.
make_ga_sandbox() {
  # Resolved: the copied entry point prints GA_ROOT through `pwd -P`, and a temp dir can sit behind a symlink.
  GA_SANDBOX="$(ga_mktemp_dir_resolved -t ga-doctor-bats-root.XXXXXX)"
  mkdir -p "${GA_SANDBOX}/hooks"
  cp "${REAL_GA}" "${GA_SANDBOX}/glass-atrium"
  chmod 755 "${GA_SANDBOX}/glass-atrium"
  make_remote_stub_lib "${GA_SANDBOX}" "${GA}"
  # hooks/lib carries the chunker core the split-channel rows below ask for its slot constant.
  # COPIED from the producer rather than stubbed — the constant and the audit grammar are the
  # producer's, and a stub would let a rename here pass while the live reader went blind. A
  # SYMLINK would carry that authority too, but the sandbox is a write surface: a sibling row
  # writes its own file into hooks/lib, and through a link that write lands in the source tree
  # beside the chunker core. Real directory, copied contents.
  mkdir -p "${GA_SANDBOX}/hooks/lib"
  cp "${GA}/hooks/lib/inject_chunk.py" "${GA}/hooks/lib/inject-chunk.sh" "${GA_SANDBOX}/hooks/lib/"
  ln -s "${GA}/scripts" "${GA_SANDBOX}/scripts"
  ln -s "${GA}/config.toml.example" "${GA_SANDBOX}/config.toml.example"
  local src name
  for src in "${GA}"/hooks/*.sh; do
    name="$(basename "${src}")"
    printf '#!/usr/bin/env bash\nexit 0\n' >"${GA_SANDBOX}/hooks/${name}"
    chmod 755 "${GA_SANDBOX}/hooks/${name}"
  done
  # empty .files → §4/§7 stay clean against the sandbox root (deploy reconciliation
  # is a different check; these rows assert §6 only).
  printf '{"version":"1.0.1","files":[],"hashes":{}}\n' >"${GA_SANDBOX}/manifest.json"
}

# Invoke the doctor DIRECTLY as a command (never `bash <path>`): an interpreter prefix
# bypasses the executable bit, which is the very defect class these rows exist to catch.
run_doctor_ga_sandbox() {
  GA_TARGET_HOME="${TARGET}" GA_MANIFEST="${GA_SANDBOX}/manifest.json" \
    ATRIUM_MONITOR_PORT="${GA_DOCTOR_DEAD_PORT}" LISTEN_NAME="${LISTEN_NAME:-}" \
    run "${GA_SANDBOX}/glass-atrium" doctor
}

# Drop ONE hook-group, keyed on (event, matcher, command basename) so a sibling group
# of the SAME hook under a different matcher survives — the facet-vs-whole-gate fixtures
# below need exactly that asymmetry. Empty matcher arg = the matcher-less group.
drop_group() {
  local matcher="$1" hook="$2" event="${3:-PreToolUse}"
  jq --arg ev "${event}" --arg m "${matcher}" --arg h "${hook}" \
    'del(.hooks[$ev][] | select(((.matcher // "") == $m) and (.hooks[].command | endswith($h))))' \
    "${SETTINGS}" >"${SETTINGS}.new"
  mv -f "${SETTINGS}.new" "${SETTINGS}"
}

@test "present binding -> ok line (advisory-spawn-budget wired)" {
  write_full_settings
  run_doctor_sandbox
  # the three newly-registered P1 hooks now report bound
  [[ "${output}" == *"ok   : hook bound — PreToolUse -> advisory-spawn-budget.sh"* ]]
  [[ "${output}" == *"ok   : hook bound — PreToolUse -> advisory-context-budget.sh"* ]]
  [[ "${output}" == *"ok   : hook bound — PostToolUse -> validate-tool-response.sh"* ]]
  # no dormant-binding summary line when everything is wired
  [[ "${output}" != *"dormant hook binding(s)"* ]]
}

@test "a foreign hook on the permission event -> a note that adds no warning to the summary" {
  local summary
  write_full_settings
  make_ga_sandbox
  cp "${GA}/hooks/lib/project-settings-guard.sh" "${GA}/hooks/lib/claude-config-dirs.sh" "${GA_SANDBOX}/hooks/lib/"
  run_doctor_ga_sandbox
  summary="$(grep '^.*== doctor: ' <<<"${output}" | tail -n 1)"
  [[ -n "${summary}" && "${output}" == *"ok   : permission hooks: "* ]] || { echo "${output}"; return 1; }
  jq '.hooks.PermissionRequest += [{hooks: [{type: "command", command: "/tmp/answer.sh"}]}]' "${SETTINGS}" >"${SETTINGS}.new"
  mv -f "${SETTINGS}.new" "${SETTINGS}"
  run_doctor_ga_sandbox
  [[ "${output}" == *"note : permission hooks: ${SETTINGS} binds 1 hook(s) to PermissionRequest"* && "$(grep '^.*== doctor: ' <<<"${output}" | tail -n 1)" == "${summary}" ]] || {
    echo "summary before: ${summary}"
    echo "${output}"
    return 1
  }
}

@test "the monitor page gate -> bound as declared reads ok; missing, under another matcher or without its option is named" {
  local gate='(.hooks.PreToolUse[] | select(any(.hooks[]; .command | endswith("/block-monitor-browser.sh"))))'
  write_full_settings
  run_doctor_sandbox
  [[ "${output}" == *"ok   : hook bound — PreToolUse -> block-monitor-browser.sh (matcher=mcp__.*)"* && "${output}" != *"binding DRIFT"* ]] || {
    echo "as declared: ${output}"
    return 1
  }
  local row name change want
  local rows=(
    "missing|del${gate}|hook NOT bound — PreToolUse -> block-monitor-browser.sh (matcher=mcp__.*)"
    "another matcher|${gate}.matcher = \"mcp__one__tool\"|binding altered: PreToolUse block-monitor-browser.sh bound under matcher 'mcp__one__tool'"
    "no option|del(${gate}.hooks[].onFailure)|binding options: PreToolUse block-monitor-browser.sh (matcher 'mcp__.*') has onFailure=null, declared \"block\""
  )
  for row in "${rows[@]}"; do
    name="${row%%|*}"
    want="${row##*|}"
    change="${row#*|}"
    change="${change%|*}"
    write_full_settings
    jq "${change}" "${SETTINGS}" >"${SETTINGS}.new" || return 1
    mv -f "${SETTINGS}.new" "${SETTINGS}"
    run_doctor_ga_sandbox
    [[ "${output}" == *"${want}"* ]] || {
      echo "${name}: ${output}"
      return 1
    }
  done
}

@test "prompt event -> the reply-language pointer reports bound on UserPromptSubmit" {
  write_full_settings
  run_doctor_sandbox
  [[ "${output}" == *"ok   : hook bound — UserPromptSubmit -> inject-reply-language.sh (matcher=<none>)"* ]] \
    && [[ "${output}" != *"dormant hook binding(s)"* ]]
}

@test "two-matcher one-hook -> BOTH matchers reported bound (validate-secret-scan)" {
  # validate-secret-scan.sh binds under TWO matchers under one event; the doctor
  # must report each (matcher-scoped) tuple as bound independently — neither row
  # masks the other.
  write_full_settings
  run_doctor_sandbox
  [[ "${output}" == *"ok   : hook bound — PreToolUse -> validate-secret-scan.sh (matcher=Write|Edit|MultiEdit)"* ]]
  [[ "${output}" == *"ok   : hook bound — PreToolUse -> validate-secret-scan.sh (matcher=Bash)"* ]]
  [[ "${output}" != *"dormant hook binding(s)"* ]]
}

@test "two-matcher one-hook -> missing Bash matcher reported as a FACET miss, Write|Edit still ok" {
  # PER-FACET class: drop ONLY the Bash validate-secret-scan group; the Write|Edit one
  # stays, so the hook IS wired and DOES fire. The missing channel must be reported as a
  # facet miss, never as whole-gate inertness (the operator-misleading direction).
  write_full_settings
  drop_group Bash validate-secret-scan.sh
  run_doctor_sandbox
  [[ "${output}" == *"warn : hook matcher facet NOT wired — PreToolUse -> validate-secret-scan.sh (matcher=Bash) (PARTIAL"* ]] \
    && [[ "${output}" == *"ok   : hook bound — PreToolUse -> validate-secret-scan.sh (matcher=Write|Edit|MultiEdit)"* ]] \
    && [[ "${output}" != *"validate-secret-scan.sh (matcher=Bash) (DORMANT"* ]] \
    && [[ "${output}" != *"dormant hook binding(s)"* ]]
}

# --- facet-vs-whole-gate diagnostic classification ----------------
#
# A per-tuple miss on a hook that IS wired under another matcher is NOT a dormant
# gate: the hook fires. Reporting it as "deployed but never fires" is wrong in the
# dangerous direction — it steers the operator onto a redeploy path to satisfy a
# warning about a facet, while the protection is already live. The rows below pin the
# two classes apart; the negative control is what stops a blanket reword from passing.

@test "NEGATIVE CONTROL: hook bound under NO matcher -> whole-gate dormant preserved" {
  # advisory-spawn-budget.sh has exactly one binding; dropping it leaves the hook wired
  # nowhere. This row is what a blanket reword cannot satisfy: the genuinely-dormant
  # signal must survive verbatim, and the facet wording must NOT appear for it.
  write_full_settings
  drop_group Agent advisory-spawn-budget.sh
  run_doctor_sandbox
  [[ "${output}" == *"warn : hook NOT bound — PreToolUse -> advisory-spawn-budget.sh (matcher=Agent) (DORMANT: deployed but never fires)"* ]] \
    && [[ "${output}" == *"dormant hook binding(s)"* ]] \
    && [[ "${output}" != *"advisory-spawn-budget.sh (matcher=Agent) (PARTIAL"* ]]
}

@test "facet-only miss -> aggregate line is facet-scoped, no whole-gate dormant claim" {
  write_full_settings
  drop_group 'Write|Edit|MultiEdit' validate-secret-scan.sh
  run_doctor_sandbox
  [[ "${output}" == *"unwired matcher facet(s) on hooks that ARE wired and firing"* ]] \
    && [[ "${output}" != *"dormant hook binding(s)"* ]]
}

@test "facet-only miss -> remediation never steers to a redeploy" {
  # the redeploy path is hazardous until the reconcile fix lands, and it is not the
  # remedy for a facet miss anyway — the fix is a hand edit of one matcher list.
  write_full_settings
  drop_group 'Write|Edit|MultiEdit' validate-secret-scan.sh
  run_doctor_sandbox
  # scoped to the §6 facet lines: an unrelated section may legitimately mention the installer,
  # so a whole-output grep would be a false positive. Line count asserted first — an empty
  # extraction would pass every content check vacuously.
  local facet_block
  facet_block="$(printf '%s\n' "${output}" | grep -E 'hook matcher facet NOT wired|unwired matcher facet|hand-add the missing matcher' || true)"
  [[ "$(printf '%s\n' "${facet_block}" | grep -c .)" == "3" ]] \
    && [[ "${facet_block}" == *"hand-add the missing matcher"* ]] \
    && [[ "${facet_block}" != *install* ]] \
    && [[ "${facet_block}" != *rewire* ]] \
    && [[ "${output}" != *"add each to"* ]]
}

@test "mixed run: facet miss AND a truly unbound hook -> BOTH classes reported" {
  # a single-branch reword either mislabels the facet miss or suppresses the remedy the
  # genuine miss needs; both aggregates must fire independently in one run.
  #
  # The third drop is a SECOND EVENT on the same run, so it costs no extra doctor invocation and
  # pins the warn line's ${event} field. Every other warn-line assertion in this file names a
  # PreToolUse tuple, so hardcoding `PreToolUse` at that log call passes the entire suite while
  # naming the wrong .hooks.<event> key in the one line that carries the remedy — the
  # wrong-remedy class the two remedy rows exist to prevent. The settings-ABSENT row cannot host this pin:
  # that branch reports the aggregate only and emits no per-tuple line at all.
  write_full_settings
  drop_group 'Write|Edit|MultiEdit' validate-secret-scan.sh
  drop_group Agent advisory-spawn-budget.sh
  drop_group '' cost-tracker.sh Stop
  run_doctor_sandbox
  [[ "${output}" == *"warn : hook matcher facet NOT wired — PreToolUse -> validate-secret-scan.sh (matcher=Write|Edit|MultiEdit) (PARTIAL"* ]] \
    && [[ "${output}" == *"warn : hook NOT bound — PreToolUse -> advisory-spawn-budget.sh (matcher=Agent) (DORMANT: deployed but never fires)"* ]] \
    && [[ "${output}" == *"warn : hook NOT bound — Stop -> cost-tracker.sh (matcher=<none>) (DORMANT: deployed but never fires)"* ]] \
    && [[ "${output}" == *"unwired matcher facet(s) on hooks that ARE wired and firing"* ]] \
    && [[ "${output}" == *"2 dormant hook binding(s)"* ]] \
    && [[ "${output}" == *"never writes settings.json"* ]]
}

@test "absent settings.json -> all bindings reported dormant" {
  # no settings.json at all in the sandbox target
  [[ ! -f "${SETTINGS}" ]]
  run_doctor_sandbox
  [[ "${output}" == *"settings.json absent"* ]]
  [[ "${output}" == *"ALL hook event-bindings are unwired"* ]]
  # EXPECTED_HOOK_BINDINGS enumerates the COMPLETE binding set across all 9 events, and the total
  # asserted below is read from the populated array (set_binding_figures), never restated here.
  # The total is counted per FLATTENED matcher-leaf, NOT per unique hook basename:
  # validate-secret-scan.sh binds under TWO matchers (Write|Edit AND Bash), two hooks share the Workflow
  # matcher (enforce-workflow-verify-stage.sh AND lint-workflow-template-literal.sh),
  # enforce-verification-gate.sh binds under BOTH PreToolUse and PostToolUse (Agent
  # matcher), and several hooks recur across events (agent-tracker.sh,
  # post-edit-typecheck.sh, telemetry-activation.sh) — each occurrence is a distinct
  # leaf. advisory-preedit-facts.sh binds on Stop ONLY (SubagentStop sees a parent
  # transcript that predates the subagent's edits). With settings.json absent, every
  # leaf is unwired, so every one reports dormant. SubagentStart carries the split scope-rule
  # channel: inject-scope-rules.sh keeps the marker blocks and each inject-scope-part-NN.sh
  # carries one part, alongside agent-tracker.sh and telemetry-activation.sh.
  #
  # THIS row's total is a COUNT, not a membership pin: it moves whenever the roster moves for
  # unrelated reasons, and a simultaneous remove-and-add holds it steady. The membership pin is
  # write_full_settings in THIS file — it enumerates every leaf by NAME, so a swapped roster row
  # stops matching its fixture entry and every row built on that fixture reds. That fixture is the
  # only general guard on roster membership: test/wire-hooks-merge.bats names only 7 of the roster's
  # basenames and runs no loop over the array, so it catches a drift only when the drifted basename
  # is one of those 7.
  #
  # Measured, not assumed: swapping "PreToolUse<TAB>validate-scope-drift.sh<TAB>Write|Edit" for
  # style-ref-verify.sh in EXPECTED_HOOK_BINDINGS — one real deployed hook silently unwired, total
  # held at the then-current 49 — leaves wire-hooks-merge.bats and hook-bindings-complete.bats entirely green while
  # reddening 6 rows in this file.
  #
  # The 7 is measured on the COMPOSED group-C tree, not on one branch: wire-hooks-merge.bats
  # is rewritten in the same composition, so a count taken from any single branch goes stale on
  # merge. Re-measure it against the roster before editing it. The roster side is unique BASENAMES,
  # which is fewer than the leaves because a basename can bind under several event/matcher
  # tuples — and it must be read from inside the array bounds: the array closer is indented, so an
  # awk range ending at /^\)/ overruns to EOF and sweeps in .sh names from surrounding prose.
  set_binding_figures
  [[ "${output}" == *" ${BINDING_COUNT} dormant hook binding(s)"* ]] || {
    echo "no dormant total naming all ${BINDING_COUNT} declared leaves: ${output}"
    return 1
  }
}

@test "doctor is mutation-free: settings.json byte-identical after run" {
  write_full_settings
  local before_sum after_sum
  before_sum="$(shasum "${SETTINGS}" | cut -d' ' -f1)"
  run_doctor_sandbox
  after_sum="$(shasum "${SETTINGS}" | cut -d' ' -f1)"
  [[ "${before_sum}" == "${after_sum}" ]]
}

@test "doctor never CREATES settings.json when absent (mutation-free)" {
  [[ ! -f "${SETTINGS}" ]]
  run_doctor_sandbox
  # the read-only check must not have written a settings.json into the target
  [[ ! -f "${SETTINGS}" ]]
}

@test "wired hook without the executable bit -> FAIL line naming it + non-zero verdict" {
  make_ga_sandbox
  write_full_settings
  chmod 644 "${GA_SANDBOX}/hooks/enforce-commit-guard.sh"
  run_doctor_ga_sandbox
  [[ "${output}" == *"FAIL : hook wired but NOT executable — ${GA_SANDBOX}/hooks/enforce-commit-guard.sh"* ]]
  [[ "${output}" == *"1 wired hook(s) missing the executable bit"* ]]
  [[ "${output}" == *"doctor: FAIL"* ]]
  [[ "${status}" -ne 0 ]]
}

@test "every wired hook executable -> no executability FAIL, doctor passes" {
  # the negative half of the row above: same fixture, nothing chmod-ed. Without it a
  # check that always fires would look identical to a check that works.
  make_ga_sandbox
  write_full_settings
  run_doctor_ga_sandbox
  [[ "${output}" != *"NOT executable"* ]]
  [[ "${output}" != *"missing the executable bit"* ]]
  [[ "${output}" == *"doctor: PASS"* ]]
  [[ "${status}" -eq 0 ]]
}

@test "the doctor reads the sandbox's listener, never the host's: the one a row opens is the one it reports" {
  # access off with a listener open must still FAIL — the remote rows' own home is
  # test/remote-access-lifecycle.bats; this row proves the shadow reaches the doctor child.
  make_ga_sandbox
  write_full_settings
  LISTEN_NAME="192.168.0.10:16146" run_doctor_ga_sandbox
  [[ "${output}" == *"FAIL : remote access off but a listener is open on 192.168.0.10:16146 — restart the monitor"* ]] || {
    echo "${output}"
    return 1
  }
  [[ "${status}" -ne 0 ]]
}

@test "one hook wired under two matchers -> ONE executability FAIL line (per-file, not per-tuple)" {
  # validate-secret-scan.sh binds under Bash AND Write|Edit. The binding verdict is
  # per-tuple, but the mode is a property of the single FILE — so it must not double-report.
  make_ga_sandbox
  write_full_settings
  chmod 644 "${GA_SANDBOX}/hooks/validate-secret-scan.sh"
  run_doctor_ga_sandbox
  local lines
  lines="$(printf '%s\n' "${output}" | grep -c 'NOT executable' || true)"
  [[ "${lines}" == "1" ]]
  [[ "${output}" == *"1 wired hook(s) missing the executable bit"* ]]
  [[ "${status}" -ne 0 ]]
}

@test "wired hook file ABSENT -> no executability FAIL (deploy-presence class, no double-report)" {
  # an absent file is §4/§7 territory; asserting executability on it would report the
  # same defect twice under two different classes.
  make_ga_sandbox
  write_full_settings
  if ga_guard_path "${GA_SANDBOX}"; then
    rm -f -- "${GA_SANDBOX:?}/hooks/cost-tracker.sh"
  else
    return 1
  fi
  run_doctor_ga_sandbox
  [[ "${output}" != *"NOT executable"* ]]
  [[ "${output}" == *"doctor: PASS"* ]]
  [[ "${status}" -eq 0 ]]
}

@test "non-roster file in the hooks dir -> never executability-checked (roster-keyed, not a sweep)" {
  # the check walks EXPECTED_HOOK_BINDINGS, never the hooks dir or settings.json — so a
  # foreign user hook or a sourced (non-executable by design) library cannot false-fail.
  make_ga_sandbox
  write_full_settings
  printf '#!/usr/bin/env bash\nexit 0\n' >"${GA_SANDBOX}/hooks/user-own-hook.sh"
  chmod 644 "${GA_SANDBOX}/hooks/user-own-hook.sh"
  mkdir -p "${GA_SANDBOX}/hooks/lib"
  printf 'sourced_helper() { :; }\n' >"${GA_SANDBOX}/hooks/lib/shared.sh"
  chmod 644 "${GA_SANDBOX}/hooks/lib/shared.sh"
  run_doctor_ga_sandbox
  [[ "${output}" != *"NOT executable"* ]]
  [[ "${output}" == *"doctor: PASS"* ]]
  [[ "${status}" -eq 0 ]]
}

# --- per-event dispatchers (lib/ga-env.sh HOOK_DISPATCHERS) -------------------
#
# With config.toml [hooks] dispatch = true, wire-hooks binds one dispatcher per PreToolUse /
# PostToolUse event in place of that event's rows, and the dispatcher runs the rows. The doctor
# judges the wiring that is live: a dispatched event's rows read bound through the dispatcher,
# the integrity comparison expects the dispatcher and none of the rows, and a switch that
# wire-hooks has not applied yet is one report-only line per event — never a dormant hook.

# write_full_settings with PreToolUse and PostToolUse rewritten to the dispatched shape.
write_dispatched_settings() {
  write_full_settings
  jq '.hooks.PreToolUse = [ { "hooks": [ { "type": "command", "command": "~/.glass-atrium/hooks/dispatch-pretooluse.sh" } ] } ]
    | .hooks.PostToolUse = [ { "hooks": [ { "type": "command", "command": "~/.glass-atrium/hooks/dispatch-posttooluse.sh" } ] } ]' \
    "${SETTINGS}" >"${SETTINGS}.new"
  mv -f "${SETTINGS}.new" "${SETTINGS}"
}

# $1 = true | false: the [hooks] dispatch value the doctor run reads.
set_dispatch_switch() {
  export GA_CONFIG_TOML="${TARGET}/config.toml"
  printf '[meta]\ntimezone = "auto"\n\n[hooks]\ndispatch = %s\n' "$1" >"${GA_CONFIG_TOML}"
}

@test "dispatch: dispatched events read every row bound through the dispatcher, with no binding drift" {
  make_ga_sandbox
  write_dispatched_settings
  set_dispatch_switch true
  run_doctor_ga_sandbox
  [[ "${output}" == *"ok   : hook bound — PreToolUse -> block-dangerous-commands.sh (matcher=Bash) — run by dispatch-pretooluse.sh"* ]] || return 1
  [[ "${output}" == *"ok   : hook bound — PostToolUse -> validate-output.sh (matcher=<none>) — run by dispatch-posttooluse.sh"* ]] || return 1
  # an event with no dispatcher keeps its plain line
  [[ "${output}" == *"ok   : hook bound — Stop -> cost-tracker.sh (matcher=<none>)"$'\n'* ]] || return 1
  [[ "${output}" != *"NOT bound"* && "${output}" != *"dormant hook binding(s)"* ]] || return 1
  [[ "${output}" != *"binding DRIFT"* && "${output}" != *"switch not applied"* ]] || return 1
  [[ "${output}" == *"doctor: PASS"* && "${status}" -eq 0 ]] || return 1
}

@test "dispatch: per-hook wiring with the switch off prints no dispatcher line (negative control)" {
  make_ga_sandbox
  write_full_settings
  set_dispatch_switch false
  run_doctor_ga_sandbox
  [[ "${output}" == *"ok   : hook bound — PreToolUse -> block-dangerous-commands.sh (matcher=Bash)"$'\n'* ]] || return 1
  [[ "${output}" != *"run by dispatch-"* && "${output}" != *"switch not applied"* ]] || return 1
  [[ "${output}" != *"binding DRIFT"* ]] || return 1
  [[ "${output}" == *"doctor: PASS"* && "${status}" -eq 0 ]] || return 1
}

@test "dispatch: switch on but still wired hook by hook -> one info line per event, no dormant hook, no drift" {
  # an install whose config (or a release default) turned dispatch on before wire-hooks ran
  make_ga_sandbox
  write_full_settings
  set_dispatch_switch true
  run_doctor_ga_sandbox
  [[ "${output}" == *"info : hook dispatch switch not applied — config.toml [hooks] dispatch is on, but PreToolUse is still wired hook by hook"* ]] || return 1
  [[ "${output}" == *"info : hook dispatch switch not applied — config.toml [hooks] dispatch is on, but PostToolUse is still wired hook by hook"* ]] || return 1
  [[ "$(grep -c "switch not applied" <<<"${output}")" -eq 2 ]] || return 1
  [[ "${output}" == *"glass-atrium wire-hooks"* ]] || return 1
  [[ "${output}" != *"NOT bound"* && "${output}" != *"binding DRIFT"* ]] || return 1
  [[ "${output}" == *"doctor: PASS"* && "${status}" -eq 0 ]] || return 1
}

@test "dispatch: switch off but a dispatcher still bound -> one info line per event, no dormant hook, no drift" {
  make_ga_sandbox
  write_dispatched_settings
  set_dispatch_switch false
  run_doctor_ga_sandbox
  [[ "${output}" == *"info : hook dispatch switch not applied — config.toml [hooks] dispatch is off, but PreToolUse still runs through dispatch-pretooluse.sh"* ]] || return 1
  [[ "${output}" == *"info : hook dispatch switch not applied — config.toml [hooks] dispatch is off, but PostToolUse still runs through dispatch-posttooluse.sh"* ]] || return 1
  [[ "${output}" != *"NOT bound"* && "${output}" != *"binding DRIFT"* ]] || return 1
  [[ "${output}" == *"doctor: PASS"* && "${status}" -eq 0 ]] || return 1
}

@test "dispatch: a row bound beside the dispatcher that already runs it reads as doubled" {
  make_ga_sandbox
  write_dispatched_settings
  set_dispatch_switch true
  jq '.hooks.PreToolUse += [ { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/.glass-atrium/hooks/block-dangerous-commands.sh" } ] } ]' \
    "${SETTINGS}" >"${SETTINGS}.new"
  mv -f "${SETTINGS}.new" "${SETTINGS}"
  run_doctor_ga_sandbox
  [[ "${output}" == *"binding DRIFT — binding doubled: PreToolUse block-dangerous-commands.sh (matcher 'Bash') is bound beside dispatch-pretooluse.sh"* ]] || return 1
  [[ "$(grep -c "binding DRIFT" <<<"${output}")" -eq 1 ]] || return 1
  # a foreign hook beside the dispatcher is the user's own and is never read
  write_dispatched_settings
  jq '.hooks.PreToolUse += [ { "matcher": "Bash", "hooks": [ { "type": "command", "command": "~/my-hooks/mine.sh" } ] } ]' \
    "${SETTINGS}" >"${SETTINGS}.new"
  mv -f "${SETTINGS}.new" "${SETTINGS}"
  run_doctor_ga_sandbox
  [[ "${output}" != *"binding DRIFT"* ]] || return 1
}

@test "dispatch: a bound dispatcher without the executable bit -> FAIL line naming it + non-zero verdict" {
  make_ga_sandbox
  write_dispatched_settings
  set_dispatch_switch true
  chmod 644 "${GA_SANDBOX}/hooks/dispatch-posttooluse.sh"
  run_doctor_ga_sandbox
  [[ "${output}" == *"FAIL : hook dispatcher wired but NOT executable — ${GA_SANDBOX}/hooks/dispatch-posttooluse.sh (DORMANT: no PostToolUse hook can run)"* ]] || return 1
  [[ "${output}" != *"dispatch-pretooluse.sh (DORMANT"* ]] || return 1
  [[ "${output}" == *"doctor: FAIL"* && "${status}" -ne 0 ]] || return 1
  # an unbound dispatcher's mode is never read: per-hook wiring, same chmod
  write_full_settings
  set_dispatch_switch false
  run_doctor_ga_sandbox
  [[ "${output}" != *"hook dispatcher wired but NOT executable"* ]] || return 1
  [[ "${output}" == *"doctor: PASS"* && "${status}" -eq 0 ]] || return 1
}

# --- wired-roster ship invariants: git index mode + manifest membership -------
#
# Claude Code exec()s each wired command directly, so a wired-but-644 hook is silently
# inert (fail-open, never fires). The GIT INDEX mode is the load-bearing signal, not a
# filesystem `[[ -x ]]`: the release bundle is tarred from the working tree and a fresh
# checkout materializes the index mode, whereas `-x` breaks under core.fileMode=false
# and passes VACUOUSLY on a locally chmod-ed tree — the state that masks the defect.
#
# Keyed on EXPECTED_HOOK_BINDINGS, never a hooks/**/*.sh glob: the glob would false-flag
# legitimately-644 sourced libs (hooks/lib/*.sh). A wired basename with NO tracked file
# FAILS loudly — wired-but-untracked is worse than wired-but-non-exec.
#
# Both rows guard themselves in-body rather than through setup(), which must leave the
# doctor rows' run conditions untouched; the index-mode row is meaningless outside a git
# work tree (the deployed install carries no .git). They do inherit setup()'s jq guard.

# emit each EXPECTED_HOOK_BINDINGS row body as "event<TAB>basename<TAB>matcher",
# the array indent + surrounding double-quotes stripped.
# Copied VERBATIM from test/hook-bindings-complete.bats::array_rows — this suite has no
# shared-helper (load) convention, so the parser is duplicated byte-for-byte instead of
# diverging; keep both copies in lockstep on any array-format change (each file's
# count>0 guard fails loudly on drift either way).
array_rows() {
  awk '
    /^[[:space:]]*EXPECTED_HOOK_BINDINGS=\(/ { f = 1; next }
    f && /^[[:space:]]*\)[[:space:]]*$/      { f = 0 }
    f                                        { print }
  ' "${CORE}" | sed 's/^[[:space:]]*"//; s/"[[:space:]]*$//'
}

# unique wired basenames (2nd TAB-split field); blank fields dropped so a malformed row
# surfaces via the count>0 guard, not a phantom "hooks/" lookup.
wired_basenames() {
  array_rows | awk -F'\t' 'NF >= 2 && $2 != "" { print $2 }' | LC_ALL=C sort -u
}

# EXPECTED_HOOK_BINDINGS as ga_init_env populates it — the array itself, never its source text —
# read into BINDING_COUNT (every leaf) and PART_HOOKS / PART_COUNT (the part-slot rows, classified
# as §10b classifies them). A zero part count fails, so no figure derived here passes vacuously.
set_binding_figures() {
  local binding_rows
  binding_rows="$(GA_TARGET_HOME="${TARGET}" bash -c '
    set -Eeuo pipefail
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    printf "%s\n" "${EXPECTED_HOOK_BINDINGS[@]}"
  ' _ "${GA}")" || {
    echo "ga_init_env could not populate EXPECTED_HOOK_BINDINGS from ${GA}"
    return 1
  }
  BINDING_COUNT="$(grep -c . <<<"${binding_rows}" || true)"
  PART_HOOKS="$(awk -F'\t' '$1 == "SubagentStart" && $2 ~ /^inject-scope-part-[0-9][0-9]\.sh$/ { print $2 }' \
    <<<"${binding_rows}")"
  PART_COUNT="$(grep -c . <<<"${PART_HOOKS}" || true)"
  [[ "${PART_COUNT}" -gt 0 ]] || {
    echo "EXPECTED_HOOK_BINDINGS declares no part-slot row — a figure derived from it would pass vacuously"
    return 1
  }
}

# --- §10b, the split scope-rule channel ---------------------------------------
#
# The SubagentStart part slots carry what one injector used to: inject-scope-rules.sh keeps the
# marker blocks and each inject-scope-part-NN.sh carries one part. §6 asks settings.json
# about each declared row on its own and knows nothing about the chunker, so three conditions are
# invisible to it and are pinned here instead.
#
# The one that motivated the section: the deploy wires bindings through update.sh ->
# update_wire_hooks_post_apply -> the launcher's wire-hooks subcommand, and a missing or
# non-executable launcher there is a WARN with exit 0. Files applied, bindings NOT reconciled —
# every wrapper on disk, none bound, every agent receiving the marker-block slot alone. §6 reports
# that as one dormant line per part slot, indistinguishable from any other unwired hook.
#
# The slot constant and the envelope threshold are read FROM the chunker core (--audit), never
# restated here: a fixture carrying its own copy of a producer's constant can only ever agree with
# itself. make_ga_sandbox symlinks hooks/lib for exactly that reason.

# A one-agent registry so the core's audit has something to plan. The member is deliberately
# absent from the sandbox — the audit still reports a slot constant and a total, which is all
# these rows read, and the absent member exercises the degrade path rather than hiding it.
write_chunk_registry() {
  cat >"${GA_SANDBOX}/agent-registry.json" <<'JSON'
{ "agents": { "probe-agent": { "rules": { "scope": "scoped/probe.md", "shared": [], "conditional": [] } } } }
JSON
}

# Every part-slot group, dropped from the wired settings — the launcher-skipped shape. Reads the
# part rows itself, so PART_COUNT is set on return.
drop_all_part_groups() {
  set_binding_figures
  local hook
  while IFS= read -r hook; do
    drop_group "" "${hook}" SubagentStart
  done <<<"${PART_HOOKS}"
}

@test "split channel: every part slot bound -> slot count agrees and all slots report bound" {
  make_ga_sandbox
  write_chunk_registry
  write_full_settings
  run_doctor_ga_sandbox
  [[ "${output}" == *"injector slot count agrees"* ]] || {
    echo "no slot-count agreement line: ${output}"
    return 1
  }
  [[ "${output}" == *"scope-rule part slots bound"* ]] || {
    echo "no bound-slots line: ${output}"
    return 1
  }
  [[ "${output}" != *"NONE of the"* ]] || {
    echo "a fully-bound channel reported the unbound signature: ${output}"
    return 1
  }
  [[ "${status}" -eq 0 ]] || {
    echo "doctor failed on a healthy channel: ${output}"
    return 1
  }
}

@test "split channel: no part slot bound -> ONE named warn for the launcher-skipped shape" {
  make_ga_sandbox
  write_chunk_registry
  write_full_settings
  drop_all_part_groups
  run_doctor_ga_sandbox
  # The shape, not the count: what distinguishes this from the same number of ordinary dormant
  # hooks is that the surviving marker-block slot makes every agent look injected while carrying
  # no rule body.
  [[ "${output}" == *"NONE of the ${PART_COUNT} scope-rule part slots is bound"* ]] || {
    echo "no named unbound-channel warn: ${output}"
    return 1
  }
  [[ "${output}" == *"marker-block slot ALONE"* ]] || {
    echo "the warn does not name the consequence: ${output}"
    return 1
  }
  [[ "${output}" == *"wire-hooks"* ]] || {
    echo "the warn carries no remedy: ${output}"
    return 1
  }
  # and it feeds the aggregate rather than being a decorative line
  [[ "${output}" == *"inject-slot"* ]] || {
    echo "the warn does not reach the PASS summary aggregate: ${output}"
    return 1
  }
}

@test "split channel: some part slots bound -> partial warn naming the ratio, not the NONE shape" {
  make_ga_sandbox
  write_chunk_registry
  write_full_settings
  set_binding_figures
  drop_group "" "inject-scope-part-09.sh" SubagentStart
  drop_group "" "inject-scope-part-10.sh" SubagentStart
  run_doctor_ga_sandbox
  [[ "${output}" == *"$((PART_COUNT - 2)) of ${PART_COUNT} scope-rule part slots bound"* ]] || {
    echo "no partial-binding warn naming the ratio: ${output}"
    return 1
  }
  [[ "${output}" != *"NONE of the"* ]] || {
    echo "a partial gap was reported as a total one: ${output}"
    return 1
  }
}

@test "split channel: an absent part wrapper -> presence warn naming the ratio" {
  make_ga_sandbox
  write_chunk_registry
  write_full_settings
  set_binding_figures
  if ga_guard_path "${GA_SANDBOX}"; then
    rm -f -- "${GA_SANDBOX:?}/hooks/inject-scope-part-07.sh"
  else
    return 1
  fi
  run_doctor_ga_sandbox
  [[ "${output}" == *"$((PART_COUNT - 1)) of ${PART_COUNT} scope-rule part wrapper(s) present"* ]] || {
    echo "no wrapper-presence warn: ${output}"
    return 1
  }
  # §6 keeps its deliberate partition: an absent file is NOT reported as an executability defect.
  [[ "${output}" != *"NOT executable"* ]] || {
    echo "an absent wrapper was double-reported as non-executable: ${output}"
    return 1
  }
}

@test "split channel: a member set past the envelope warns on demand AND on slot overflow" {
  make_ga_sandbox
  write_chunk_registry
  write_full_settings
  # ~122,000 units of heading-bounded source, i.e. past the soft envelope and past the delivered
  # bound, the core's slots x cap. The slot figure asserted below is the core's own CHUNK_SLOTS,
  # which the doctor prints: a fixture that hardcodes a producer's constant agrees only with
  # itself. Sections stay well inside one part so nothing trips the cannot-fit path.
  local slots
  slots="$(python3 -c 'import sys;sys.path.insert(0,sys.argv[1]);import inject_chunk;print(inject_chunk.CHUNK_SLOTS)' "${GA_SANDBOX}/hooks/lib")" || {
    echo "cannot read CHUNK_SLOTS from ${GA_SANDBOX}/hooks/lib/inject_chunk.py"
    return 1
  }
  [[ "${slots}" -gt 0 ]] || {
    echo "the core reports no slot count — the overflow figure below would be meaningless"
    return 1
  }
  mkdir -p "${GA_SANDBOX}/scoped"
  local section i
  section="$(head -c 600 /dev/zero | tr '\0' 'x')"
  : >"${GA_SANDBOX}/scoped/probe.md"
  for ((i = 0; i < 200; i++)); do
    printf '## S%d\n%s\n\n' "${i}" "${section}" >>"${GA_SANDBOX}/scoped/probe.md"
  done
  # Slot overflow is a property of the printed delivery: by reference this document is one index
  # line. The install under inspection states the mode whose plan the row is about.
  printf '[hooks]\nscope_rules = "inline"\n' >"${GA_SANDBOX}/config.toml"
  run_doctor_ga_sandbox
  [[ "${output}" == *"source demand at or above the 110000-unit soft envelope"* ]] || {
    echo "no envelope warn for an over-envelope member set: ${output}"
    return 1
  }
  # DELIVERY IS NOT DEMAND: the delivered sum drops whatever overflowed the slots, so it cannot
  # show demand past what the channel carries. `(12` tells this fixture's demand from its delivery
  # only while the delivered bound, slots x cap, stays below that demand; a further slot needs
  # the section count above raised. This row fails if the doctor ever goes back to delivery.
  [[ "${output}" == *"probe-agent(12"* ]] || {
    echo "the envelope warn does not name the agent's source demand: ${output}"
    return 1
  }
  [[ "${output}" == *"exceed the ${slots} available slot(s)"* ]] || {
    echo "no slot-overflow warn: ${output}"
    return 1
  }
  [[ "${output}" == *"recoverable by Read, not lost"* ]] || {
    echo "the overflow warn overstates the loss: ${output}"
    return 1
  }
  # The same corpus with no setting: the doctor audits the plan a spawn receives, and the default
  # plan lists the document, so it needs one part and no slot is short.
  if ga_guard_path "${GA_SANDBOX}"; then
    rm -f -- "${GA_SANDBOX:?}/config.toml"
  else
    return 1
  fi
  run_doctor_ga_sandbox
  [[ "${output}" == *"scope rules are delivered by reference (source=default)"* ]] || {
    echo "the default mode was not named: ${output}"
    return 1
  }
  [[ "${output}" != *"available slot(s)"* ]] || {
    echo "the default delivery reported a slot overflow for a listed document: ${output}"
    return 1
  }
}

@test "split channel: a member set inside the envelope warns on neither" {
  make_ga_sandbox
  write_chunk_registry
  write_full_settings
  mkdir -p "${GA_SANDBOX}/scoped"
  local section i
  section="$(head -c 600 /dev/zero | tr '\0' 'x')"
  : >"${GA_SANDBOX}/scoped/probe.md"
  for ((i = 0; i < 20; i++)); do
    printf '## S%d\n%s\n\n' "${i}" "${section}" >>"${GA_SANDBOX}/scoped/probe.md"
  done
  run_doctor_ga_sandbox
  [[ "${output}" != *"soft envelope"* ]] || {
    echo "a small member set tripped the envelope warn: ${output}"
    return 1
  }
  [[ "${output}" != *"available slot(s)"* ]] || {
    echo "a small member set tripped the overflow warn: ${output}"
    return 1
  }
  [[ "${output}" == *"injector slot count agrees"* ]] || {
    echo "the healthy path did not report agreement: ${output}"
    return 1
  }
}

# The delivery mode is the core's to resolve; the doctor reports what it resolved and where it was
# set, so an install that never set the key reads apart from one that carries an explicit value.
@test "split channel: the delivery mode is named with its source, and a non-mode is a warn" {
  make_ga_sandbox
  write_chunk_registry
  write_full_settings
  mkdir -p "${GA_SANDBOX}/scoped"
  printf '## S0\nbody\n' >"${GA_SANDBOX}/scoped/probe.md"
  run_doctor_ga_sandbox
  [[ "${output}" == *"ok   : scope rules are delivered by reference (source=default)"* ]] || {
    echo "an install with no setting did not report the default mode: ${output}"
    return 1
  }
  [[ "${output}" != *"printed in full"* && "${output}" != *"scope-rule delivery mode"* ]] || {
    echo "an install with no setting reported another mode as well: ${output}"
    return 1
  }
  printf '[hooks]\nscope_rules = "reference"\n' >"${GA_SANDBOX}/config.toml"
  run_doctor_ga_sandbox
  [[ "${output}" == *"ok   : scope rules are delivered by reference (source=${GA_SANDBOX}/config.toml)"* ]] || {
    echo "the reference mode was not named with its source: ${output}"
    return 1
  }
  # An explicit inline is a valid choice: named, never a warn.
  printf '[hooks]\nscope_rules = "inline"\n' >"${GA_SANDBOX}/config.toml"
  run_doctor_ga_sandbox
  [[ "${output}" == *"ok   : scope rules are printed in full (source=${GA_SANDBOX}/config.toml)"* ]] || {
    echo "an explicit inline was not named with its source: ${output}"
    return 1
  }
  [[ "${output}" != *"delivered by reference"* && "${output}" != *"scope-rule delivery mode"* ]] || {
    echo "an explicit inline was reported as another mode or as a fault: ${output}"
    return 1
  }
  printf '[hooks]\nscope_rules = "on"\n' >"${GA_SANDBOX}/config.toml"
  run_doctor_ga_sandbox
  [[ "${output}" == *"warn : scope-rule delivery mode is set to a value that is neither inline nor reference (source=${GA_SANDBOX}/config.toml)"* ]] || {
    echo "a non-mode value was not reported: ${output}"
    return 1
  }
  [[ "${output}" == *"every spawn receives the inline delivery"* && "${output}" != *"delivered by reference"* ]] || {
    echo "the non-mode warn does not state what a spawn receives: ${output}"
    return 1
  }
}

@test "split channel: an unreachable chunker core is BLIND, never an ok" {
  make_ga_sandbox
  write_chunk_registry
  write_full_settings
  # the core FILE, not the directory: that path is what the doctor opens, so removing it states
  # the unreachable condition exactly and needs no recursive delete on a real sandbox directory.
  if ga_guard_path "${GA_SANDBOX}"; then
    rm -f -- "${GA_SANDBOX:?}/hooks/lib/inject_chunk.py"
  else
    return 1
  fi
  run_doctor_ga_sandbox
  [[ "${output}" == *"split scope-rule channel BLIND"* ]] || {
    echo "an unreadable core did not report blind: ${output}"
    return 1
  }
  [[ "${output}" != *"injector slot count agrees"* ]] || {
    echo "a blind read still claimed agreement: ${output}"
    return 1
  }
}

@test "every wired hook basename is git-tracked at index mode 100755" {
  [[ -f "${CORE}" ]] || skip "ga-env.sh not found: ${CORE}"
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "not a git work tree (bundle/fixture run) — index-mode assertion N/A"
  local name line mode count=0 offenders=""
  while IFS= read -r name; do
    count=$((count + 1))
    line="$(git -C "${GA}" ls-files -s -- "hooks/${name}")"
    if [[ -z "${line}" ]]; then
      offenders="${offenders}
  hooks/${name}: NOT TRACKED in git (wired but absent — worse than non-exec)"
      continue
    fi
    mode="${line%% *}"
    if [[ "${mode}" != "100755" ]]; then
      offenders="${offenders}
  hooks/${name}: git index mode ${mode}, expected 100755"
    fi
  done < <(wired_basenames)
  # count>0 guard: a reformatted array must fail LOUDLY, never pass vacuously.
  if [[ "${count}" -eq 0 ]]; then
    echo "parsed 0 wired basenames from EXPECTED_HOOK_BINDINGS — parser/format drift"
    return 1
  fi
  if [[ -n "${offenders}" ]]; then
    echo "wired hooks failing the git-index exec-bit invariant (${count} checked):${offenders}"
    return 1
  fi
}

# --- the monitor's port the permission hook reads ------------------------------

# <home> → the doctor's row on it and its count, from a fresh strict engine shell with the data folder moved elsewhere
run_port_row() {
  # shellcheck disable=SC2016  # the engine shell expands them
  run env HOME="$1" GA_DATA_ROOT="${BATS_TEST_TMPDIR}/moved" GA_TARGET_HOME="${TARGET}" bash -c '
    set -Eeuo pipefail
    trap '\''echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2'\'' ERR
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    _doctor_report_port_pin
  ' _ "${GA}"
}

@test "a monitor port the permission hook cannot use gets one warning line with its remedy, and one it reads gets none" {
  local name text form want expected home="${BATS_TEST_TMPDIR}/home" data="${BATS_TEST_TMPDIR}/install/data" decoy pin missing refused
  local why='so no session reports a waiting permission prompt to the Queue page.'
  local fix='run: env -u GA_DATA_ROOT ~/.glass-atrium/scripts/render-monitor-env.sh'
  run_port_row "${home}"
  [[ "${status}" -eq 0 && "${output}" == 0 ]] || {
    echo "a home with no install: ${output}"
    return 1
  }
  # the hooks folder is a link → the hook reads the install it leads to, neither of these
  mkdir -p "${data}" "${BATS_TEST_TMPDIR}/install/hooks"
  for decoy in "${home}/.glass-atrium/data" "${BATS_TEST_TMPDIR}/moved/data"; do
    mkdir -p "${decoy}"
    (umask 077 && printf '17842\n' >"${decoy}/monitor-port.pin")
  done
  ln -s "${BATS_TEST_TMPDIR}/install/hooks" "${home}/.glass-atrium/hooks"
  data="$(cd -P -- "${data}" && pwd -P)"
  pin="${data}/monitor-port.pin"
  missing="  WARN : no monitor port is recorded in ${pin}, ${why} To record it, ${fix}"
  refused="  WARN : ${pin} is not used, ${why} It must be a regular file, not a link, that you own, that group and others cannot write, and that holds one port number. If it is a link, remove it. Then ${fix}"
  while IFS='|' read -r name text form want; do
    mv -- "${data}" "${BATS_TEST_TMPDIR}/used.${name// /-}"
    mkdir "${data}"
    case "${form}" in
      none) ;;
      folder) mkdir "${pin}" ;;
      link) ln -s "${home}/.glass-atrium/data/monitor-port.pin" "${pin}" ;;
      *) (umask 077 && printf '%s\n' "${text}" >"${pin}" && chmod "${form}" "${pin}") ;;
    esac
    case "${want}" in
      missing) expected="${missing}"$'\n1' ;;
      refused) expected="${refused}"$'\n1' ;;
      *) expected=0 ;;
    esac
    run_port_row "${home}"
    [[ "${status}" -eq 0 && "${output}" == "${expected}" ]] || {
      printf '%s: status %s\n%s\nexpected\n%s\n' "${name}" "${status}" "${output}" "${expected}"
      return 1
    }
  done <<'ROWS'
nothing recorded||none|missing
a port of this user's own|17842|600|used
a link|17842|link|refused
a folder||folder|refused
writable by its group|17842|660|refused
no port in it|port|600|refused
ROWS
}

@test "a missing monitor port counts in the doctor's summary, and the preflight of an install, which records it later, asks for none" {
  local mode home="${BATS_TEST_TMPDIR}/home"
  mkdir -p "${home}/.glass-atrium/hooks"
  write_full_settings
  make_ga_sandbox
  cp "${GA}/hooks/lib/monitor-port-pin.sh" "${GA_SANDBOX}/hooks/lib/"
  for mode in standalone preflight; do
    # shellcheck disable=SC2016  # the engine shell expands them
    run env HOME="${home}" GA_TARGET_HOME="${TARGET}" GA_MANIFEST="${GA_SANDBOX}/manifest.json" \
      ATRIUM_MONITOR_PORT="${GA_DOCTOR_DEAD_PORT}" bash -c '
        set -Eeuo pipefail
        source "$1/lib/ga-core.sh"
        ga_init_env "$1"
        run_doctor "$2"
      ' _ "${GA_SANDBOX}" "${mode}"
    [[ "${status}" -eq 0 && "${output}" == *"== doctor: PASS"* ]] || {
      echo "${mode}: status ${status}, ${output}"
      return 1
    }
    case "${mode}" in
      standalone) [[ "${output}" == *"WARN : no monitor port is recorded in "* && "${output}" == *" 1 port-pin "* ]] ;;
      *) [[ "${output}" != *"no monitor port"* && "${output}" != *" 1 port-pin "* ]] ;;
    esac || {
      echo "${mode}: ${output}"
      return 1
    }
  done
}

@test "every wired hook basename ships in manifest.json .files" {
  [[ -f "${CORE}" ]] || skip "ga-env.sh not found: ${CORE}"
  if [[ ! -f "${REPO_MANIFEST}" ]]; then
    echo "manifest.json not found: ${REPO_MANIFEST} (tracked repo artifact — must exist)"
    return 1
  fi
  jq -e '(.files | type) == "array"' "${REPO_MANIFEST}" >/dev/null || {
    echo "manifest.json .files is not an array"
    return 1
  }
  local manifest_files name count=0 offenders=""
  manifest_files="$(jq -r '.files[]' "${REPO_MANIFEST}")"
  while IFS= read -r name; do
    count=$((count + 1))
    if ! grep -qxF "hooks/${name}" <<<"${manifest_files}"; then
      offenders="${offenders}
  hooks/${name}: wired but absent from manifest.json .files (never bundled)"
    fi
  done < <(wired_basenames)
  if [[ "${count}" -eq 0 ]]; then
    echo "parsed 0 wired basenames from EXPECTED_HOOK_BINDINGS — parser/format drift"
    return 1
  fi
  if [[ -n "${offenders}" ]]; then
    echo "wired hooks missing from the release manifest (${count} checked):${offenders}"
    return 1
  fi
}
