#!/usr/bin/env bats
# enforce-delegation.bats — Bats suite for the PreToolUse(Write|Edit) delegation
#   gate: an orchestrator write passes unless it targets a sensitive file. A subagent, an
#   allowed basename and a */memory/*
#   session-state path pass first; a "memory/" nested directly under a protected dir name
#   (agents/, rules/, hooks/, skills/, autoagent/, monitor/, scripts/) gets no session-state
#   exemption, so the later checks decide it.
#
# Decision channel = exit code only (PreToolUse): exit 0 PASS / exit 2 BLOCK.
# Isolation: no agent_id → evaluated as the main session (orchestrator). Synthetic JSON is fed on stdin;
#   no dependency on live hook input.

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
HOOK_SH="${HOOKS_DIR}/enforce-delegation.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "enforce-delegation.sh not found: ${HOOK_SH}"
  source "${BATS_TEST_DIRNAME}/lib/no-python3.bash"
  # A fixed HOME keeps the /Users/x/... rows below independent of the runner's home.
  export HOME="/Users/x"
  # Every test sandboxes HOME, so the hook's logs/data land on a per-test root, never the run-wide one.
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data-root"
}

# Drive the hook as the orchestrator (no agent_id) with a synthetic Write input.
# Args: $1 = file_path. Captures the exit status via Bats `run`.
write_as_orchestrator() {
  run bash -c '
    printf "%s" "{\"tool_input\":{\"file_path\":\"$1\"}}" | bash "$2"
  ' _ "${1}" "${HOOK_SH}"
}

# PASS: legitimate session-state memory roots stay allowed

@test "personal-dir memory/MEMORY.md → PASS (session-state root)" {
  write_as_orchestrator "/Users/x/.claude-alt/projects/-Users-x/memory/MEMORY.md"
  [[ "${status}" -eq 0 ]]
}

@test "project-level memory/progress.md → PASS (session-state root)" {
  write_as_orchestrator "/Users/x/some-project/memory/progress.md"
  [[ "${status}" -eq 0 ]]
}

@test "memory/ nested under a non-protected dir → PASS (e.g. src/memory/cache.md)" {
  write_as_orchestrator "/Users/x/some-project/src/memory/cache.md"
  [[ "${status}" -eq 0 ]]
}

# PASS: allowed basenames + subagent context (orthogonal guards intact)

@test "CLAUDE.md basename → PASS regardless of harness dir" {
  write_as_orchestrator "/Users/x/.claude/agents/CLAUDE.md"
  [[ "${status}" -eq 0 ]]
}

@test "subagent (agent_id present) → PASS on a protected memory path" {
  run bash -c '
    printf "%s" "{\"agent_id\":\"a1\",\"tool_input\":{\"file_path\":\"/Users/x/.claude/agents/memory/x.md\"}}" | bash "$1"
  ' _ "${HOOK_SH}"
  [[ "${status}" -eq 0 ]]
}

# python3-absent fail-closed (extraction degrades to EMPTY)
# Without python3, hook_get_tool_input returns empty → an empty-path allow would pass an
# orchestrator sensitive-file write unjudged. Non-empty input blocks; genuinely-empty input passes.

# Shared fixture: lib/no-python3.bash (sourced in setup). Args: $1 = raw JSON stdin.
run_with_no_python3() { run_hook_with_no_python3 "${HOOK_SH}" "${1}"; }

@test "python3 absent + a non-empty orchestrator write blocks before any path is judged" {
  run_with_no_python3 '{"tool_input":{"file_path":"/Users/x/project/.env"}}'
  [[ "${status}" -eq 2 && "${output}" == *"DEL-002"* ]] || { echo "exit ${status}: ${output}"; return 1; }
}

@test "python3 absent + empty stdin → PASS (no over-block of empty input)" {
  run_with_no_python3 ''
  [[ "${status}" -eq 0 ]]
}

@test "python3 absent + '{}' input → PASS (no over-block of empty object)" {
  run_with_no_python3 '{}'
  [[ "${status}" -eq 0 ]]
}

# T4: fail-closed on an UNRECOGNIZED tool_input envelope (host schema drift).
# The value-only extractor collapsed a legitimately-empty field AND a drifted envelope
# (renamed / dropped / non-object tool_input) into a shared empty → the gate read
# empty=ALLOW and disarmed silently + permanently. T4 consumes T3's three-state probe:
# legit-empty keeps today's allow; a real drift emits a distinctly-coded (DEL-003),
# aggregation-visible error and STILL allows (ADR-2 emit-and-allow, not block). These
# rows REQUIRE python3 (the probe classifier) — without it hook_require_python3_unless_empty
# blocks non-empty input at exit 2 upstream, so a drift envelope never reaches the probe.

# Drive the hook with a RAW JSON envelope (renamed keys, non-object, malformed …), merging
# stderr into $output so the emit_error JSON (DEL-003 / DEL-004) is assertable. Multi-assertion
# rows gate via `|| return 1` per line so a mid-body failure fails the test (a bare mid-body
# `[[ ]]` is not aborted by errexit under bash 3.2 on macOS, though bash 5.3 on CI does abort —
# measured, bats 1.13.0 on both legs). Args: $1 = raw JSON stdin.
run_raw_envelope() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required for envelope classification"
  # SC2016: inner $1/$2 are the child bash's OWN positionals — no expansion here.
  # shellcheck disable=SC2016
  run bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ "${1}" "${HOOK_SH}"
}

@test "T4 AC2 drift (tool_input renamed) → DEL-003 error + exit 0 (loud, not silent disarm)" {
  # A host field rename tool_input → toolInput. The old gate extracted empty and ALLOWed
  # silently (permanently disarmed); now the drift is loud (DEL-003) yet still allows (ADR-2).
  run_raw_envelope '{"tool_name":"Write","toolInput":{"file_path":"/Users/x/.claude/rules/scope-dev.md"}}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"DEL-003"* ]] || return 1
}

@test "T4 AC2 drift (tool_input non-object) → DEL-003 error + exit 0" {
  run_raw_envelope '{"tool_input":"a string, not an object"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"DEL-003"* ]] || return 1
}

@test "T4 AC2 drift (malformed JSON) → DEL-003 error + exit 0" {
  run_raw_envelope '{not valid json'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"DEL-003"* ]] || return 1
}

@test "T4 distinctness: legitimately-empty field → silent allow (exit 0, NO DEL-003)" {
  # tool_input is an object, file_path absent → keep today's allow WITHOUT the drift error.
  run_raw_envelope '{"tool_input":{"other":"x"}}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"DEL-003"* ]] || return 1
}

@test "T4 degenerate empty object '{}' (python3 present) → silent allow (nothing to guard, no drift)" {
  # "{}" is the input-empty carve-out (nothing to guard), NOT a drift → no DEL-003 noise.
  run_raw_envelope '{}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"DEL-003"* ]] || return 1
}

@test "a well-formed sensitive path still blocks beside the drift branch" {
  run_raw_envelope '{"tool_input":{"file_path":"/Users/x/project/.env"}}'
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${output}" == *"DEL-004"* ]] || return 1
}

# Orchestrator direct work: every write passes except a sensitive target.

setup_work() {
  WORK="$(mktemp -d)"
  mkdir -p "${WORK}/src"
  : >"${WORK}/src/existing.sh"
  : >"${WORK}/notes.md"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

# Orchestrator write with stderr merged, so the emitted error code is assertable. Args: $1=file_path.
write_capturing() {
  run bash -c '
    printf "%s" "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$1\"}}" | bash "$2" 2>&1
  ' _ "${1}" "${HOOK_SH}"
}

@test "an orchestrator write that is not sensitive passes with no record, a new document included" {
  setup_work
  local rows=(
    "existing code file|${WORK}/src/existing.sh"
    "new markdown document|${WORK}/report.md"
    "new html document, upper-case extension|${WORK}/plan.HTML"
    "new document in a new dir|${WORK}/docs-new/adr.md"
  )
  local row name path
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    write_capturing "${path}"
    [[ "${status}" -eq 0 && -z "${output}" ]] || { echo "${name}: exit ${status}: ${output}"; return 1; }
  done
}

@test "an orchestrator edit to an existing markdown document passes" {
  setup_work
  write_capturing "${WORK}/notes.md"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

@test "an orchestrator write creating a new code file passes" {
  setup_work
  write_capturing "${WORK}/src/new-helper.sh"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

@test "a subagent write to a sensitive path passes" {
  setup_work
  run bash -c '
    printf "%s" "{\"agent_id\":\"a1\",\"tool_input\":{\"file_path\":\"$1\"}}" | bash "$2" 2>&1
  ' _ "${WORK}/.env" "${HOOK_SH}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

@test "a symlink to a sensitive file or into a sensitive dir stays blocked by its physical path" {
  setup_work
  mkdir -p "${WORK}/home/.ssh"
  : >"${WORK}/home/.ssh/config"
  : >"${WORK}/.env"
  ln -s "${WORK}/home/.ssh" "${WORK}/dirlink"
  ln -s "${WORK}/home/.ssh/config" "${WORK}/filelink.txt"
  ln -s "${WORK}/.env" "${WORK}/src/settings.sh"
  local rows=(
    "directory symlink into a sensitive dir|${WORK}/dirlink/config"
    "file symlink into a sensitive dir|${WORK}/filelink.txt"
    "file symlink to a dotenv file|${WORK}/src/settings.sh"
  )
  local row name path
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    write_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-004"* ]] || { echo "${name}: exit ${status}: ${output}"; return 1; }
  done
}

@test "sensitive files stay blocked for the orchestrator" {
  setup_work
  local rows=(
    "dotenv|${WORK}/.env"
    "dotenv variant|${WORK}/.env.local"
    "envrc|${WORK}/.envrc"
    "credentials file|${WORK}/credentials.json"
    "secrets file|${WORK}/secrets.yaml"
    "ssh private key|${WORK}/id_ed25519"
    "pem key|${WORK}/server.pem"
    "key file|${WORK}/tls.key"
    "ssh dir|/Users/x/.ssh/config"
    "aws dir|/Users/x/.aws/config"
  )
  local row name path
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    write_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-004"* ]] || { echo "${name}: exit ${status}: ${output}"; return 1; }
  done
}

@test "a symlink chain to a sensitive path stays blocked at every hop, an unresolvable loop included" {
  setup_work
  local home="${WORK}/home"
  mkdir -p "${home}/.ssh"
  : >"${home}/.ssh/config"
  ln -s "${home}/.ssh/config" "${WORK}/hop2"
  ln -s hop2 "${WORK}/hop1"
  ln -s "${home}/.ssh" "${WORK}/dirhop2"
  ln -s dirhop2 "${WORK}/dirhop1"
  ln -s "${home}/.aws" "${WORK}/danglehop2"
  ln -s danglehop2 "${WORK}/danglehop1"
  ln -s loopb "${WORK}/loopa"
  ln -s loopa "${WORK}/loopb"
  local rows=(
    "two file hops|${WORK}/hop1"
    "two directory hops|${WORK}/dirhop1/known_hosts"
    "dangling directory link chain|${WORK}/danglehop1/config"
    "link loop|${WORK}/loopa"
  )
  local row name path
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    write_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-004"* ]] || { echo "${name}: exit ${status}: ${output}"; return 1; }
  done
}

@test "a relative path cannot be judged against the sensitive-file rule and blocks (fail closed)" {
  setup_work
  write_capturing "src/existing.sh"
  [[ "${status}" -eq 2 && "${output}" == *"DEL-004"* && "${output}" == *"relative path"* ]] \
    || { echo "exit ${status}: ${output}"; return 1; }
}

@test "a memory/ nested under a protected dir name gets no session-state exemption, so the sensitive-file check decides it" {
  setup_work
  local rows=(
    "plain memory/ gets no exemption for a sensitive name|2|${WORK}/proj/memory/.env"
    "agents/memory|2|${WORK}/proj/agents/memory/.env"
    "rules/memory|2|${WORK}/proj/rules/memory/.env"
    "hooks/memory|2|${WORK}/proj/hooks/memory/.env"
    "skills/memory|2|${WORK}/proj/skills/memory/.env"
    "autoagent/memory|2|${WORK}/proj/autoagent/memory/.env"
    "monitor/memory|2|${WORK}/proj/monitor/memory/.env"
    "scripts/memory|2|${WORK}/proj/scripts/memory/.env"
  )
  local row name want path
  for row in "${rows[@]}"; do
    IFS='|' read -r name want path <<<"${row}"
    write_capturing "${path}"
    [[ "${status}" -eq "${want}" ]] || { echo "${name}: exit ${status}: ${output}"; return 1; }
    [[ "${want}" -eq 0 || "${output}" == *"DEL-004"* ]] || { echo "${name}: ${output}"; return 1; }
  done
}

@test "a .. traversal cannot forge a session-state memory/ segment" {
  setup_work
  write_capturing "${WORK}/proj/memory/../hooks/.env"
  [[ "${status}" -eq 2 && "${output}" == *"DEL-004"* ]] || { echo "exit ${status}: ${output}"; return 1; }
}

@test "a session-state memory/ path never exempts a sensitive target, by name or by symlink" {
  setup_work
  local home="${WORK}/home"
  mkdir -p "${home}/.ssh" "${WORK}/proj/memory"
  : >"${home}/.ssh/config"
  ln -s "${home}/.ssh" "${WORK}/proj/memory/sshlink"
  local rows=(
    "dotenv under memory|2|${WORK}/proj/memory/.env"
    "key under memory|2|${WORK}/proj/memory/id_rsa"
    "memory under .ssh|2|${home}/.ssh/memory/id_ed25519"
    "symlink from memory into .ssh|2|${WORK}/proj/memory/sshlink/config"
    "ordinary memory note still passes|0|${WORK}/proj/memory/progress.md"
  )
  local row name want path
  for row in "${rows[@]}"; do
    IFS='|' read -r name want path <<<"${row}"
    write_capturing "${path}"
    [[ "${status}" -eq "${want}" ]] || { echo "${name}: exit ${status}: ${output}"; return 1; }
    [[ "${want}" -eq 0 || "${output}" == *"DEL-004"* ]] || { echo "${name}: ${output}"; return 1; }
  done
}

@test "an allowed basename that is a symlink to a sensitive file is blocked by its physical path" {
  setup_work
  mkdir -p "${WORK}/home/.ssh" "${WORK}/repo"
  : >"${WORK}/home/.ssh/authorized_keys"
  : >"${WORK}/.env"
  ln -s "${WORK}/home/.ssh/authorized_keys" "${WORK}/repo/CLAUDE.md"
  ln -s "${WORK}/.env" "${WORK}/repo/MEMORY.md"
  local path
  for path in "${WORK}/repo/CLAUDE.md" "${WORK}/repo/MEMORY.md"; do
    write_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-004"* ]] || { echo "${path}: exit ${status}: ${output}"; return 1; }
  done
}

@test "an allowed basename that is a plain file, or a link to another allowed name, still passes" {
  setup_work
  mkdir -p "${WORK}/repo" "${WORK}/shared"
  : >"${WORK}/repo/CLAUDE.md"
  : >"${WORK}/shared/CLAUDE.md"
  ln -s "${WORK}/shared/CLAUDE.md" "${WORK}/repo/sub-CLAUDE-link"
  mkdir -p "${WORK}/repo/pkg"
  ln -s "${WORK}/shared/CLAUDE.md" "${WORK}/repo/pkg/CLAUDE.md"
  write_capturing "${WORK}/repo/CLAUDE.md"
  [[ "${status}" -eq 0 ]] || { echo "plain: ${output}"; return 1; }
  write_capturing "${WORK}/repo/pkg/CLAUDE.md"
  [[ "${status}" -eq 0 ]] || { echo "link to CLAUDE.md: ${output}"; return 1; }
}

@test "sensitive names and dirs are matched case-insensitively (macOS volumes are case-insensitive)" {
  setup_work
  local rows=(
    "uppercase dotenv|${WORK}/.ENV"
    "mixed-case dotenv variant|${WORK}/.Env.Local"
    "uppercase ssh dir|${WORK}/home/.SSH/authorized_keys"
    "mixed-case aws dir|${WORK}/home/.Aws/config"
    "capitalised credentials|${WORK}/Credentials.json"
    "uppercase key file|${WORK}/server.PEM"
  )
  local row name path
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    write_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-004"* ]] || { echo "${name}: exit ${status}: ${output}"; return 1; }
  done
}

# Drive the hook as a subagent (agent_id present). Args: $1 = file_path.
write_as_subagent_capturing() {
  run bash -c '
    printf "%s" "{\"agent_id\":\"a1\",\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$1\"}}" | bash "$2" 2>&1
  ' _ "${1}" "${HOOK_SH}"
}

@test "Claude Code settings files are blocked for every caller, subagents included" {
  setup_work
  local rows=(
    "user settings|/Users/x/.claude/settings.json"
    "user local settings|/Users/x/.claude/settings.local.json"
    "project settings|${WORK}/repo/.claude/settings.json"
    "project local settings, odd case|${WORK}/repo/.Claude/Settings.Local.json"
    "project-tools trust file|${GA_DATA_ROOT}/data/trusted-project-tools"
    "approval-lookup port pin|${GA_DATA_ROOT}/data/monitor-port.pin"
    "integrity verdict|${GA_DATA_ROOT}/data/integrity/last-verdict"
  )
  local row name path
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    write_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "orchestrator ${name}: exit ${status}: ${output}"; return 1; }
    write_as_subagent_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "subagent ${name}: exit ${status}: ${output}"; return 1; }
  done
}

# The folder's path as the wait command itself reads it outside a session, so the guard and the command cannot name two
# folders.
get_line_dir() {
  env -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID bash -c 'source "$1/lib/line-store.sh" && line_get_dir' _ "${HOOKS_DIR}"
}

@test "a file tool's write to the waiting line's folder is refused for every caller, as written and by its physical path" {
  setup_work
  local dir rows row name path
  dir="$(get_line_dir)"
  [[ "${dir}" == "${GA_DATA_ROOT}/"* ]] || { echo "no folder below the data root: ${dir}"; return 1; }
  mkdir -p "${dir}/entries" "${dir}/leases"
  ln -s "${dir}/leases" "${WORK}/notes"
  ln -s "${dir}/leases/build" "${WORK}/note.md"
  rows=(
    "a lease|${dir}/leases/build"
    "an entry|${dir}/entries/0000000001-77"
    "the folder itself|${dir}"
    "odd case|${dir%/*}/GA-Waiting-Line/leases/build"
    "back through a parent folder|${dir}/leases/../entries/x"
    "a linked folder|${WORK}/notes/build"
    "a link to a file not there yet|${WORK}/note.md"
    "another data root|/Users/x/.glass-atrium/data/ga-waiting-line/leases/build"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    write_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "lead session, ${name}: exit ${status}: ${output}"; return 1; }
    write_as_subagent_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "subagent, ${name}: exit ${status}: ${output}"; return 1; }
  done
  write_as_subagent_capturing "${WORK}/ga-waiting-line-notes.md"
  [[ "${status}" -eq 0 ]] || { echo "a name that only starts like it: exit ${status}: ${output}"; return 1; }
}

@test "an internal failure while the target is judged blocks every caller (fail closed)" {
  # A tr that cannot run fails the lowercasing in the harness-settings step. Any exit other than 2
  # there reads as allow, so the settings block would be lost for the orchestrator and a subagent.
  # bash 5 fails the array assignment and the trap answers (DEL-004). A shell that lets that
  # assignment pass compares two empty strings and reaches the settings block (DEL-005). Both block.
  local shim="${BATS_TEST_TMPDIR}/broken-tr"
  mkdir -p "${shim}"
  printf '#!/bin/sh\nexit 3\n' >"${shim}/tr"
  chmod +x "${shim}/tr"
  local rows=(
    'orchestrator|{"tool_name":"Write","tool_input":{"file_path":"/Users/x/.claude/settings.json"}}'
    'subagent|{"tool_name":"Write","agent_id":"a1","tool_input":{"file_path":"/Users/x/.claude/settings.json"}}'
  )
  local row name payload
  for row in "${rows[@]}"; do
    IFS='|' read -r name payload <<<"${row}"
    # SC2016: inner $1/$2 are the child bash's own positionals.
    # shellcheck disable=SC2016
    run env PATH="${shim}:${PATH}" bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ "${payload}" "${HOOK_SH}"
    [[ "${status}" -eq 2 ]] || { echo "${name}: exit ${status}: ${output}"; return 1; }
    [[ "${output}" == *"DEL-004"*"internal error"* || "${output}" == *"DEL-005"* ]] \
      || { echo "${name}: no block record: ${output}"; return 1; }
  done
}

@test "a symlink into the settings file is blocked by its physical path" {
  setup_work
  mkdir -p "${WORK}/home/.claude"
  : >"${WORK}/home/.claude/settings.json"
  ln -s "${WORK}/home/.claude/settings.json" "${WORK}/notes-link.md"
  write_as_subagent_capturing "${WORK}/notes-link.md"
  [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "${output}"; return 1; }
}

# Neither the orchestrator nor a subagent may write $2, and the refusal names no sub-agent to hand the edit to.
# Args: $1=row name  $2=file_path.
assert_closed_to_every_caller() {
  local caller
  for caller in write_capturing write_as_subagent_capturing; do
    "${caller}" "${2}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* && "${output}" != *"sub-agent"* ]] \
      || { echo "${caller}, ${1}: exit ${status}: ${output}"; return 1; }
  done
}

@test "the live harness code is blocked for every caller, subagents included" {
  setup_work
  local rows=(
    "a hook|/Users/x/.glass-atrium/hooks/hook-utils.sh"
    "a hook library|/Users/x/.glass-atrium/hooks/lib/permission-answer.sh"
    "a hook as the host is given it|/Users/x/.claude/hooks/enforce-delegation.sh"
    "a hook not there yet|/Users/x/.glass-atrium/hooks/new-hook.sh"
    "a shared script library|/Users/x/.glass-atrium/scripts/lib/atrium-config.sh"
    "a library of the command|/Users/x/.glass-atrium/lib/ga-core.sh"
    "the command file|/Users/x/.glass-atrium/glass-atrium"
    "a monitor source file|/Users/x/.glass-atrium/monitor/src/server/main.ts"
    "the monitor's build output|/Users/x/.glass-atrium/monitor/dist/server/main.js"
    "a package of the monitor|/Users/x/.glass-atrium/monitor/node_modules/fastify/fastify.js"
    "a name that passes elsewhere|/Users/x/.glass-atrium/monitor/CLAUDE.md"
    "a memory folder in it|/Users/x/.glass-atrium/monitor/memory/progress.md"
    "odd case|/Users/x/.GLASS-ATRIUM/Scripts/LIB/atrium-config.sh"
    "back through an open folder|/Users/x/.glass-atrium/rules/../lib/ga-core.sh"
    "the second place macOS mounts the home volume|/System/Volumes/Data/Users/x/.glass-atrium/lib/ga-core.sh"
  )
  local row name path
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    assert_closed_to_every_caller "${name}" "${path}" || return 1
  done
}

@test "a link that ends in the live harness code or the answer settings is judged by its physical path" {
  setup_work
  export HOME="${WORK}/home"
  mkdir -p "${HOME}/.glass-atrium/scripts/lib" "${HOME}/.glass-atrium/data/queue-answer" "${WORK}/docs"
  : >"${HOME}/.glass-atrium/glass-atrium"
  ln -s "${HOME}/.glass-atrium/scripts/lib" "${WORK}/notes"
  ln -s "${HOME}/.glass-atrium/glass-atrium" "${WORK}/note.md"
  ln -s "${HOME}/.glass-atrium/scripts/lib/not-there-yet.sh" "${WORK}/docs/draft.md"
  ln -s "${HOME}/.glass-atrium/data/queue-answer" "${WORK}/docs/answers"
  local rows=(
    "a linked folder|${WORK}/notes/path-guard.sh"
    "a linked file|${WORK}/note.md"
    "a link to a file not there yet|${WORK}/docs/draft.md"
    "a .. the kernel takes from the link's target|${WORK}/notes/../../glass-atrium"
    "a linked folder of the answer settings|${WORK}/docs/answers/switch"
  )
  local row name path
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    assert_closed_to_every_caller "${name}" "${path}" || return 1
  done
}

@test "the answer settings are blocked for every caller, at every path their reader reads" {
  setup_work
  local paths file halves
  # shellcheck disable=SC2016  # the child shell's own names
  paths="$(bash -c 'source "$1/lib/permission-answer.sh" && printf "%s|%s" "${ANSWER_SETTINGS_FILE}" "${ANSWER_SETTINGS_HALVES}"' _ "${HOOKS_DIR}")"
  IFS='|' read -r file halves <<<"${paths}"
  [[ "${file}" == /private/etc/?*/?* && "${halves}" == .glass-atrium/?* ]] || { echo "read: ${paths}"; return 1; }
  local rows=(
    "the system file|${file}"
    "the system file by its short path|${file#/private}"
    "another file in its folder|${file%/*}/new"
    "the account's half|${HOME}/${halves}/switch"
    "the host check's half|${HOME}/${halves}/host-check-switch"
    "the folder of the halves itself|${HOME}/${halves}"
    "odd case|${HOME}/.Glass-Atrium/Data/Queue-Answer/switch"
  )
  local row name path
  for row in "${rows[@]}"; do
    IFS='|' read -r name path <<<"${row}"
    assert_closed_to_every_caller "${name}" "${path}" || return 1
  done
}

@test "a HOME that names another folder opens nothing under the account's own home" {
  local account_home path
  account_home="$(python3 -I -c 'import os, pwd; print(pwd.getpwuid(os.getuid()).pw_dir)')"
  [[ "${account_home}" == /?* && "${account_home}" != "${HOME}" ]] || { echo "no second home to judge"; return 1; }
  for path in data/queue-answer/switch hooks/enforce-delegation.sh lib/ga-core.sh; do
    assert_closed_to_every_caller "${path}" "${account_home}/.glass-atrium/${path}" || return 1
  done
}

@test "a moved HOME or data root opens no trust file under the account's own home, nor under the HOME it names" {
  setup_work
  local account_home data_root home path
  account_home="$(python3 -I -c 'import os, pwd; print(pwd.getpwuid(os.getuid()).pw_dir)')"
  export HOME="${WORK}/moved-home"
  mkdir -p "${HOME}"
  [[ "${account_home}" == /?* && "${account_home}" != "${HOME}" ]] || { echo "no second home to judge"; return 1; }
  for data_root in "" "${WORK}/moved-data"; do
    if [[ -n "${data_root}" ]]; then export GA_DATA_ROOT="${data_root}"; else unset -v GA_DATA_ROOT; fi
    for home in "${account_home}" "${HOME}"; do
      for path in integrity/last-verdict integrity/not-there-yet Integrity/sub/x monitor-port.pin trusted-project-tools; do
        assert_closed_to_every_caller "data root '${data_root}': ${path}" "${home}/.glass-atrium/data/${path}" || return 1
      done
      write_as_subagent_capturing "${home}/.glass-atrium/data/integrity-notes.md"
      [[ "${status}" -eq 0 ]] || { echo "a name that only starts like the folder: exit ${status}: ${output}"; return 1; }
    done
  done
}

@test "a repository copy of the harness and names that only start like a closed one stay writable for every caller" {
  setup_work
  local rows=(
    "${WORK}/repo/hooks/enforce-delegation.sh"
    "${WORK}/repo/scripts/lib/atrium-config.sh"
    "${WORK}/repo/monitor/src/server/main.ts"
    "${WORK}/repo/glass-atrium"
    "/Users/x/.glass-atrium/monitor-notes.md"
    "/Users/x/.glass-atrium/libexec/x.sh"
    "/Users/x/.glass-atrium/glass-atrium.md"
    "/Users/x/.glass-atrium/data/queue-answer-notes.md"
    "/Users/x/.glass-atrium/autoagent/notes.md"
    "/etc/glass-atrium-other/x"
  )
  local path caller
  for path in "${rows[@]}"; do
    for caller in write_capturing write_as_subagent_capturing; do
      "${caller}" "${path}"
      [[ "${status}" -eq 0 ]] || { echo "${caller} ${path}: exit ${status}: ${output}"; return 1; }
    done
  done
}

@test "the harness's own rules and scripts: orchestrator blocked, subagent allowed" {
  setup_work
  local rows=(
    "/Users/x/.glass-atrium/rules/glass-atrium/core.md"
    "/Users/x/.glass-atrium/scoped/scope-x.md"
    "/Users/x/.glass-atrium/scripts/daemon-apply.sh"
    "/Users/x/.glass-atrium/scripts/library.sh"
    "/Users/x/.GLASS-ATRIUM/Rules/glass-atrium/core.md"
  )
  local path
  for path in "${rows[@]}"; do
    write_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "orchestrator ${path}: exit ${status}: ${output}"; return 1; }
    write_as_subagent_capturing "${path}"
    [[ "${status}" -eq 0 ]] || { echo "subagent ${path}: exit ${status}: ${output}"; return 1; }
  done
}

@test "the settings files and hooks/ of the directory CLAUDE_CONFIG_DIR names are harness controls" {
  setup_work
  # A profile's config root need not be named .claude; the host reads its settings and hooks all the same.
  local profile="${WORK}/profiles/Work"
  mkdir -p "${profile}/hooks"
  ln -s "${profile}" "${WORK}/profile-link"
  local path
  # Not the active profile: nothing marks the directory as a config root.
  write_as_subagent_capturing "${profile}/settings.json"
  [[ "${status}" -eq 0 ]] || { echo "no CLAUDE_CONFIG_DIR: exit ${status}: ${output}"; return 1; }
  # Named through a link, so the directory is known as written and by its physical path.
  export CLAUDE_CONFIG_DIR="${WORK}/profile-link"
  for path in "${profile}/settings.json" "${profile}/settings.local.json" \
    "${WORK}/profile-link/settings.json" "${WORK}/profile-link/Settings.Local.JSON"; do
    write_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "orchestrator ${path}: exit ${status}: ${output}"; return 1; }
    write_as_subagent_capturing "${path}"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "subagent ${path}: exit ${status}: ${output}"; return 1; }
  done
  for path in "${profile}/hooks/enforce-delegation.sh" "${WORK}/profile-link/hooks/new-hook.sh"; do
    assert_closed_to_every_caller "a hook of the profile" "${path}" || return 1
  done
  # Other files of the profile stay writable.
  write_capturing "${profile}/notes.md"
  [[ "${status}" -eq 0 ]] || { echo "profile notes: exit ${status}: ${output}"; return 1; }
}

@test "a relative CLAUDE_CONFIG_DIR marks its settings files and hooks/ under any directory" {
  setup_work
  # The host anchors a relative value to the directory it was started in. The hook cannot know that
  # directory (it runs here from the test's own, where the value names nothing), so a directory whose
  # path ends with the value is taken as the config root wherever it is.
  local profile="${WORK}/profiles/Work"
  mkdir -p "${profile}/hooks" "${WORK}/other"
  local value path
  for value in "profiles/Work" "./profiles/Work/" "../../profiles/Work"; do
    export CLAUDE_CONFIG_DIR="${value}"
    for path in "${profile}/settings.json" "${WORK}/profiles/work/Settings.Local.JSON"; do
      write_capturing "${path}"
      [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "${value}: orchestrator ${path}: exit ${status}: ${output}"; return 1; }
      write_as_subagent_capturing "${path}"
      [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "${value}: subagent ${path}: exit ${status}: ${output}"; return 1; }
    done
    assert_closed_to_every_caller "${value}: hooks/" "${profile}/hooks/new-hook.sh" || return 1
    # Other files of the profile, and the same names under a directory the value does not end, stay writable.
    for path in "${profile}/notes.md" "${WORK}/other/settings.json" "${WORK}/other/hooks/use-thing.ts" \
      "${WORK}/my-profiles/Work-old/settings.json"; do
      write_capturing "${path}"
      [[ "${status}" -eq 0 ]] || { echo "${value}: ${path}: exit ${status}: ${output}"; return 1; }
    done
  done
  # Nothing left to match a directory by: every settings.json and every hooks/ counts.
  for value in "." ".." "../.."; do
    export CLAUDE_CONFIG_DIR="${value}"
    write_as_subagent_capturing "${WORK}/other/settings.json"
    [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "${value}: subagent settings.json: exit ${status}: ${output}"; return 1; }
    assert_closed_to_every_caller "${value}: hooks/" "${WORK}/other/hooks/use-thing.ts" || return 1
    write_capturing "${WORK}/notes.md"
    [[ "${status}" -eq 0 ]] || { echo "${value}: notes.md: exit ${status}: ${output}"; return 1; }
  done
}

@test "GA_ALLOW_HARNESS_WRITES=1 lifts the harness-control blocks" {
  setup_work
  export GA_ALLOW_HARNESS_WRITES=1
  local rows=(
    "/Users/x/.claude/settings.json"
    "/Users/x/.glass-atrium/hooks/hook-utils.sh"
    "/Users/x/.glass-atrium/monitor/src/server/main.ts"
    "/Users/x/.glass-atrium/data/queue-answer/switch"
    "/Users/x/.glass-atrium/rules/glass-atrium/core.md"
  )
  local path caller
  for path in "${rows[@]}"; do
    for caller in write_capturing write_as_subagent_capturing; do
      "${caller}" "${path}"
      [[ "${status}" -eq 0 ]] || { echo "${caller} ${path}: exit ${status}: ${output}"; return 1; }
    done
  done
}

@test "other files under ~/.claude and ~/.glass-atrium stay writable" {
  setup_work
  local path
  for path in "/Users/x/.claude/CLAUDE.md" "/Users/x/.claude/agents/notes.md" "/Users/x/.glass-atrium/wiki/notes/a.md"; do
    write_capturing "${path}"
    [[ "${status}" -eq 0 ]] || { echo "${path}: exit ${status}: ${output}"; return 1; }
  done
}

@test "NotebookEdit: the notebook_path is judged like file_path" {
  setup_work
  run bash -c '
    printf "%s" "{\"tool_name\":\"NotebookEdit\",\"tool_input\":{\"notebook_path\":\"$1\",\"new_source\":\"x\"}}" | bash "$2" 2>&1
  ' _ "${WORK}/home/.ssh/keys.ipynb" "${HOOK_SH}"
  [[ "${status}" -eq 2 && "${output}" == *"DEL-004"* ]] || { echo "${output}"; return 1; }
  run bash -c '
    printf "%s" "{\"tool_name\":\"NotebookEdit\",\"tool_input\":{\"notebook_path\":\"$1\",\"new_source\":\"x\"}}" | bash "$2" 2>&1
  ' _ "${WORK}/analysis.ipynb" "${HOOK_SH}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

# Orchestrator write carrying the payload cwd, stderr merged. Args: $1=file_path  $2=cwd ("" → no cwd field).
write_from_cwd() {
  local payload
  if [[ -n "${2}" ]]; then
    payload="$(jq -cn --arg p "${1}" --arg c "${2}" '{tool_name:"Write",cwd:$c,tool_input:{file_path:$p}}')"
  else
    payload="$(jq -cn --arg p "${1}" '{tool_name:"Write",tool_input:{file_path:$p}}')"
  fi
  run bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ "${payload}" "${HOOK_SH}"
}

@test "a relative memory/ path is judged where it lands: resolved against the payload cwd, blocked without one" {
  command -v jq >/dev/null 2>&1 || skip "jq required for input assembly"
  setup_work
  local home="${WORK}/home"
  mkdir -p "${home}/.ssh" "${WORK}/proj/memory"
  : >"${home}/.ssh/config"
  ln -s "${home}/.ssh" "${WORK}/proj/memory/keys"
  local rows=(
    "relative link from memory into .ssh|2|memory/keys/config|${WORK}/proj"
    "relative dotenv under memory|2|memory/.env|${WORK}/proj"
    "relative memory path with no cwd to anchor it|2|memory/progress.md|"
    "relative memory path with a relative cwd|2|memory/progress.md|proj"
    "relative memory note still passes with a cwd|0|memory/progress.md|${WORK}/proj"
    "cwd with a trailing slash|0|memory/progress.md|${WORK}/proj/"
  )
  local row name want path cwd
  for row in "${rows[@]}"; do
    IFS='|' read -r name want path cwd <<<"${row}"
    write_from_cwd "${path}" "${cwd}"
    [[ "${status}" -eq "${want}" ]] || { echo "${name}: exit ${status}: ${output}"; return 1; }
    [[ "${want}" -eq 0 || "${output}" == *"DEL-004"* ]] || { echo "${name}: ${output}"; return 1; }
  done
}

@test "a relative path outside memory/ still blocks with a cwd (no new allowance), and names a sensitive file as one" {
  command -v jq >/dev/null 2>&1 || skip "jq required for input assembly"
  setup_work
  write_from_cwd "src/existing.sh" "${WORK}"
  [[ "${status}" -eq 2 && "${output}" == *"relative path"* ]] || { echo "exit ${status}: ${output}"; return 1; }
  write_from_cwd "src/.env" "${WORK}"
  [[ "${status}" -eq 2 && "${output}" == *"sensitive file"* ]] || { echo "exit ${status}: ${output}"; return 1; }
}

@test "a .. after a symlink is judged as the kernel reads it, not only as collapsed text" {
  setup_work
  local home="${WORK}/home"
  mkdir -p "${home}/.aws/sso" "${WORK}/proj/memory/sub" "${WORK}/proj/docs"
  ln -s "${home}/.aws/sso" "${WORK}/proj/memory/l"
  ln -s "${home}/.aws/sso" "${WORK}/proj/docs/l"
  local rows=(
    "memory/link/../config lands in .aws|2|${WORK}/proj/memory/l/../config"
    "the same outside memory/|2|${WORK}/proj/docs/l/../config"
    "a .. through a real directory still passes|0|${WORK}/proj/memory/sub/../progress.md"
    "a .. through a missing directory still passes|0|${WORK}/proj/memory/none/../progress.md"
  )
  local row name want path
  for row in "${rows[@]}"; do
    IFS='|' read -r name want path <<<"${row}"
    write_capturing "${path}"
    [[ "${status}" -eq "${want}" ]] || { echo "${name}: exit ${status}: ${output}"; return 1; }
    [[ "${want}" -eq 0 || "${output}" == *"DEL-004"* ]] || { echo "${name}: ${output}"; return 1; }
  done
}

@test "relative spellings get the same settings, allowed-name and .. judgments once joined to the payload cwd" {
  command -v jq >/dev/null 2>&1 || skip "jq required for input assembly"
  setup_work
  local home="${WORK}/home"
  mkdir -p "${home}/.ssh" "${WORK}/proj/.claude" "${WORK}/proj/docs"
  : >"${home}/.ssh/authorized_keys"
  ln -s "${home}/.ssh/authorized_keys" "${WORK}/proj/CLAUDE.md"
  ln -s "${WORK}/proj/.claude" "${WORK}/proj/docs/l"
  : >"${WORK}/proj/docs/MEMORY.md"
  # A subagent (agent_id present) is still refused a settings file spelled relative to its cwd.
  local payload
  payload="$(jq -cn --arg c "${WORK}/proj" '{tool_name:"Write",agent_id:"a1",cwd:$c,tool_input:{file_path:".claude/settings.json"}}')"
  run bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ "${payload}" "${HOOK_SH}"
  [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "relative settings: exit ${status}: ${output}"; return 1; }
  # The same file reached through a link and a `..` the kernel resolves physically.
  write_capturing "${WORK}/proj/docs/l/../.claude/settings.json"
  [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "dotdot settings: exit ${status}: ${output}"; return 1; }
  # An allowed name that is a link to a key file, spelled relative.
  write_from_cwd "CLAUDE.md" "${WORK}/proj"
  [[ "${status}" -eq 2 && "${output}" == *"DEL-004"* ]] || { echo "relative allowed-name link: exit ${status}: ${output}"; return 1; }
  # A plain allowed name spelled relative still passes with a cwd, and blocks without one.
  write_from_cwd "docs/MEMORY.md" "${WORK}/proj"
  [[ "${status}" -eq 0 ]] || { echo "relative allowed name: exit ${status}: ${output}"; return 1; }
  write_from_cwd "docs/MEMORY.md" ""
  [[ "${status}" -eq 2 && "${output}" == *"DEL-004"* ]] || { echo "unanchored allowed name: exit ${status}: ${output}"; return 1; }
}
