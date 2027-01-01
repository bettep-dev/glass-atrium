#!/usr/bin/env bats
# glass-atrium-update suite — pins the E3 T09 update-skill adapter contract:
# resolution helpers (GA_ROOT / reports-dir / .apply-lock / release slug); .apply-lock
# serialize — a mid-apply daemon is signalled by .apply-lock CONTENTION (the retired
# update_head_is_wip / [WIP-AUTO]-HEAD detector is gone): a stale/dead lock is
# reclaimed, a live one blocks; the changed-file set — no path-pattern refusal holds a
# row back from it; update_serialize_begin / update_cleanup — lock acquired,
# contention loud-fails, stale lock reclaimed, trap releases it; end-to-end
# run via the ATRIUM_UPDATE_SRC_DIR seam (verify → deterministic non-agent sync →
# baseline — every changed file applies, the run asks nothing); boundary asserts — NOT a merge engine
# (agent md excluded), and core.autoagent_proposals reachable through the single
# sanctioned resolved-gap envelope channel only (no raw SQL, one emitter, one pipe).
# git is deliberately NOT required — the flow is git-free end to end, proving it runs
# on a git-less no-.git consumer host.
# Hermetic: every test runs in a per-test mktemp sandbox with GA_ROOT /
# AUTOAGENT_REPORTS_DIR / ATRIUM_UPDATE_STATE_DIR redirected
# into it; libs are sourced from the REAL install (REAL_LIB_ROOT). The download is
# bypassed via ATRIUM_UPDATE_SRC_DIR — /dev/tty and gh are never touched, and
# AUTOAGENT_CLAUDE_BIN points the arbiter's model seam at a failing stub.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"

# Exported so the `declare -f load_skill`-injected helper resolves them inside the
# fresh `bash -c` children that tests 4-6 spawn: a non-exported var is unbound
# under the strict-mode `set -u` load_skill enables → spurious rc1.
export SKILL="${GA}/scripts/update.sh"
export REAL_LIB_ROOT="${GA}"
export GEN_MANIFEST="${GA}/scripts/generate-manifest.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${SKILL}" ]] || skip "update.sh not found: ${SKILL}"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v diff >/dev/null 2>&1 || skip "diff required"
  WORK="$(ga_mktemp_dir_resolved -t ga-update-bats.XXXXXX)"
  INSTALL="${WORK}/install" # sandbox GA_ROOT (the live install under test)
  NEWSRC="${WORK}/newsrc"   # the staged new-release tree (test seam source)
  STATE="${WORK}/state"     # reports / baseline sandbox
  mkdir -p "${INSTALL}" "${NEWSRC}" "${STATE}"
  # Model seam, stubbed suite-wide: the arbiter falls back to a PATH `claude`.
  # A failing invocation is the unavailable arm — contested gaps land locally.
  CLAUDE_STUB="${WORK}/claude-stub"
  printf '#!/bin/sh\necho "arbiter model seam stubbed in bats" >&2\nexit 1\n' >"${CLAUDE_STUB}"
  chmod +x "${CLAUDE_STUB}"
  export AUTOAGENT_CLAUDE_BIN="${CLAUDE_STUB}"
  # Both roots the finalize retire step reads → sandboxed, so no run reaches a live store.
  export GA_DATA_ROOT="${WORK}/data-root"
  export GA_TARGET_HOME="${WORK}/target-home"
}

teardown() {
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Write file $2 (relative) with content $3 under root $1, creating parent dirs.
seed_file() {
  local root="$1" rel="$2" content="$3"
  mkdir -p -- "$(dirname -- "${root}/${rel}")"
  printf '%s' "${content}" >"${root}/${rel}"
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | awk '{print $1}'
  else
    sha256sum -- "$1" | awk '{print $1}'
  fi
}

# Octal permission of a file — BSD stat (macOS) first, GNU coreutils fallback.
# Output-validated, never an exit-code-only `||` chain between the two SPELLINGS: GNU
# `stat -f` is FILESYSTEM status, so '%Lp' reads as a missing operand while the statfs
# block of the real path still lands on stdout and the fallback APPENDS the mode.
mode_of() {
  local m
  m="$(stat -f '%Lp' "$1" 2>/dev/null || true)"
  [[ "${m}" =~ ^[0-7]{3,4}$ ]] || m="$(stat -c '%a' "$1" 2>/dev/null || true)"
  [[ "${m}" =~ ^[0-7]{3,4}$ ]] || return 1
  printf '%s\n' "${m}"
}

# Build a manifest.json at $1 listing relative paths $2.. rooted at the NEWSRC tree.
write_manifest() {
  local out="$1"
  shift
  local p hashes="" files=""
  for p in "$@"; do
    files="${files}$(printf '%s' "${p}" | jq -R .),"
    hashes="${hashes}$(printf '%s' "${p}" | jq -R .):$(sha256_of "${NEWSRC}/${p}" | jq -R .),"
  done
  # RETIRED_JSON is opt-in: a manifest with NO retired key is the shape every other
  # fixture needs, and it is also the shape AC1b.3 drives, so the key appears only
  # where a test sets the variable.
  if [[ -n "${RETIRED_JSON:-}" ]]; then
    printf '{"version":"1.0.0","files":[%s],"hashes":{%s},"retired":%s}\n' \
      "${files%,}" "${hashes%,}" "${RETIRED_JSON}" >"${out}"
  else
    printf '{"version":"1.0.0","files":[%s],"hashes":{%s}}\n' \
      "${files%,}" "${hashes%,}" >"${out}"
  fi
}

# Give the sandbox install the lib functions the render step calls for the job log dir (update.sh →
# update_launchd_log_dir), naming a dir under WORK so no run makes one in the real HOME.
# test/launchd-log-dir.bats runs the real functions.
seed_log_dir_lib() {
  mkdir -p -- "${INSTALL}/lib"
  cat >"${INSTALL}/lib/ga-core.sh" <<STUB
ga_init_env() { :; }
get_launchd_log_dir() { printf '%s\\n' "${WORK}/logs"; }
ensure_launchd_log_dir() { mkdir -p -- "${WORK}/logs"; }
STUB
}

# Seed the charter pair as the live tree carries it: a real file plus the link row
# pointing at it. Args: $1 = root · $2 = charter content.
seed_charter_pair() {
  local root="$1" content="$2"
  seed_file "${root}" "agents/GLASS_ATRIUM_GLOBAL_RULES.md" "${content}"
  mkdir -p -- "${root}/rules/glass-atrium"
  ln -sfn "../../agents/GLASS_ATRIUM_GLOBAL_RULES.md" \
    "${root}/rules/glass-atrium/GLASS_ATRIUM_GLOBAL_RULES.md"
}

# write_manifest plus a modes map (644 per row, as the shipped manifest records a
# link row too) — the mode reconciler's symlink arm needs a row to skip.
write_manifest_with_modes() {
  local out="$1"
  shift
  local p hashes="" files="" modes=""
  for p in "$@"; do
    files="${files}$(printf '%s' "${p}" | jq -R .),"
    hashes="${hashes}$(printf '%s' "${p}" | jq -R .):$(sha256_of "${NEWSRC}/${p}" | jq -R .),"
    modes="${modes}$(printf '%s' "${p}" | jq -R .):\"644\","
  done
  printf '{"version":"1.0.0","files":[%s],"hashes":{%s},"modes":{%s}}\n' \
    "${files%,}" "${hashes%,}" "${modes%,}" >"${out}"
}

# Source the skill (functions only — the `if BASH_SOURCE==$0` guard prevents
# update_main from running) then source its libs, under full strict mode.
load_skill() {
  set -Eeuo pipefail
  IFS=$'\n\t'
  export GA_ROOT="${INSTALL}"
  export AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports"
  export ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state"
  # shellcheck source=/dev/null
  source "${SKILL}"
  # shellcheck source=/dev/null
  source "${REAL_LIB_ROOT}/scripts/lib/atrium-config.sh"
  # shellcheck source=/dev/null
  source "${REAL_LIB_ROOT}/scripts/lib/apply-spine.sh"
  # The git-free serialize path (update_serialize_begin / update_cleanup) resolves
  # apply_lock_acquire / apply_lock_release from this lib; update_main sources it at
  # runtime, so the function-only test seam must source it here too.
  # shellcheck source=/dev/null
  source "${REAL_LIB_ROOT}/scripts/lib/apply-lock.sh"
}

# resolution helpers

@test "resolution helpers anchor on GA_ROOT" {
  run bash -c '
    source "'"${SKILL}"'"
    GA_ROOT="/x" update_ga_root
  '
  [ "$status" -eq 0 ]
  [[ "${lines[0]}" == "/x" ]]
}

@test "release slug prefers ATRIUM_RELEASE_REPO over config" {
  run bash -c '
    source "'"${SKILL}"'"
    source "'"${REAL_LIB_ROOT}"'/scripts/lib/atrium-config.sh"
    ATRIUM_RELEASE_REPO="owner/repo" update_release_slug
  '
  [ "$status" -eq 0 ]
  [[ "$output" == "owner/repo" ]]
}

# changed-file set — no path-pattern refusal holds a row back

@test "a release changing every formerly-refused harness row lands all of them" {
  # The rows the changed-file partition used to hold back: a credential example, a
  # launchd plist, the charter and three rule files. Each is seeded old in the
  # install and new in the release, and each must carry the release bytes after a
  # driven run — an empty held-back set, observed through the apply rather than
  # through a predicate.
  local rel
  local -a rows=(
    "monitor/.env.example"
    "launchd/com.glass-atrium.autoagent-cycle.plist"
    "agents/GLASS_ATRIUM_GLOBAL_RULES.md"
    "scoped/scope-security.md"
    "rules/glass-atrium/core-security.md"
    "rules/glass-atrium/core-learning-log.md"
  )
  for rel in "${rows[@]}"; do
    seed_file "${INSTALL}" "${rel}" "old ${rel}"
    seed_file "${NEWSRC}" "${rel}" "new ${rel}"
  done
  write_manifest "${WORK}/manifest.json" "${rows[@]}"
  # The monitor/ row makes the CLI apply rebuild the monitor: seam npm so no real build runs.
  write_mock_npm "${WORK}/npm"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_NPM="${WORK}/npm" \
    bash "${SKILL}"
  [ "$status" -eq 0 ]
  for rel in "${rows[@]}"; do
    [ "$(cat "${INSTALL}/${rel}")" = "new ${rel}" ] || return 1
  done
  [[ "$output" != *"REFUSED to auto-sync"* ]] || return 1
}

@test "a full run syncs the charter and leaves the link row a link (preservation, not exemption)" {
  # The charter ships as a real file plus a link row pointing at it. Both rows are
  # replaced like any other; the link survives because staging and the swap
  # reproduce a link as a link, so syncing the real file clears BOTH manifest rows.
  seed_charter_pair "${INSTALL}" "old charter"
  seed_charter_pair "${NEWSRC}" "new charter"
  write_manifest_with_modes "${WORK}/manifest.json" \
    "agents/GLASS_ATRIUM_GLOBAL_RULES.md" "rules/glass-atrium/GLASS_ATRIUM_GLOBAL_RULES.md"

  [ -L "${INSTALL}/rules/glass-atrium/GLASS_ATRIUM_GLOBAL_RULES.md" ]

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"
  [ "$status" -eq 0 ]

  [ "$(cat "${INSTALL}/agents/GLASS_ATRIUM_GLOBAL_RULES.md")" = "new charter" ] || return 1
  [ -L "${INSTALL}/rules/glass-atrium/GLASS_ATRIUM_GLOBAL_RULES.md" ]
  [ "$(cat "${INSTALL}/rules/glass-atrium/GLASS_ATRIUM_GLOBAL_RULES.md")" = "new charter" ] || return 1
  # both manifest rows reconcile: the link resolves through the real file
  [ "$(sha256_of "${INSTALL}/agents/GLASS_ATRIUM_GLOBAL_RULES.md")" \
    = "$(jq -r '.hashes["agents/GLASS_ATRIUM_GLOBAL_RULES.md"]' "${WORK}/manifest.json")" ] || return 1
  [ "$(sha256_of "${INSTALL}/rules/glass-atrium/GLASS_ATRIUM_GLOBAL_RULES.md")" \
    = "$(jq -r '.hashes["rules/glass-atrium/GLASS_ATRIUM_GLOBAL_RULES.md"]' "${WORK}/manifest.json")" ] || return 1
}

# One update over a fresh install whose only difference is the rule file $3. The notice on what a
# running session keeps must be the run's last line ($1 = shown) or nowhere in it ($1 = hidden).
# Args: $2 = row name · $4 = installed text, empty when the release adds $3 · $5 = released text,
# empty when the release retires $3.
check_session_notice() {
  local expected="$1" name="$2" rel="$3" old="$4" new="$5" row seen=hidden
  local same="rules/glass-atrium/core-same.md" notice="keeps the rule text it loaded"
  row="$(mktemp -d "${WORK}/row.XXXXXX")"
  local INSTALL="${row}/install" NEWSRC="${row}/newsrc" STATE="${row}/state"
  seed_file "${INSTALL}" "${same}" "same"
  seed_file "${NEWSRC}" "${same}" "same"
  [[ -z "${old}" ]] || seed_file "${INSTALL}" "${rel}" "${old}"
  if [[ -n "${new}" ]]; then
    seed_file "${NEWSRC}" "${rel}" "${new}"
    write_manifest "${WORK}/manifest.json" "${same}" "${rel}"
  else
    RETIRED_JSON="$(retired_live_map "${rel}")" write_manifest "${WORK}/manifest.json" "${same}"
  fi

  run_update_sweep

  [[ "${output}" != *"${notice}"* ]] || seen=misplaced
  [[ "${lines[${#lines[@]} - 1]}" != *"${notice}"* ]] || seen=shown
  [[ "${status}" -eq 0 ]] && [[ "${seen}" == "${expected}" ]] \
    && [[ "$(cat "${INSTALL}/${rel}" 2>/dev/null)" == "${new}" ]] || {
    printf '%s: notice %s, want %s (status %s)\n%s\n' \
      "${name}" "${seen}" "${expected}" "${status}" "${output}"
    return 1
  }
}

@test "an update ends by naming what a running session keeps exactly when a rule file loaded at session start changed" {
  local by_path=$'---\npaths:\n  - "**/agents/*.md"\n---\n' in_text=$'# Rule\n\npaths: see below\n---\npaths: '
  sweep_sandbox
  check_session_notice shown "the charter" \
    agents/GLASS_ATRIUM_GLOBAL_RULES.md "old" "new" || return 1
  check_session_notice shown "a rule file with paths: in its text alone" \
    rules/glass-atrium/core-rule.md "${in_text}old" "${in_text}new" || return 1
  check_session_notice shown "a rule file that stops loading at session start" \
    rules/glass-atrium/core-rule.md "old" "${by_path}new" || return 1
  check_session_notice shown "a retired rule file" \
    rules/glass-atrium/core-rule.md "old" "" || return 1
  check_session_notice hidden "a rule file that loads by path" \
    rules/glass-atrium/core-rule.md "${by_path}old" "${by_path}new" || return 1
  check_session_notice hidden "a retired rule file that loads by path" \
    rules/glass-atrium/core-rule.md "${by_path}old" "" || return 1
  check_session_notice hidden "an added rule file that loads by path" \
    rules/glass-atrium/core-rule.md "" "${by_path}new" || return 1
  check_session_notice hidden "a file outside the set loaded at session start" \
    scoped/scope-security.md "old" "new" || return 1
}

@test "a run under a caller's umask 077 lands new files 644 and new dirs 755, while a mapped 600 stays 600" {
  # The updater's own mask decides what it creates; the modes map still decides every row it lists.
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new"
  seed_file "${NEWSRC}" "scripts/fresh/private.sh" "private"
  jq -n \
    --arg tool "$(sha256_of "${NEWSRC}/scripts/tool.sh")" \
    --arg private "$(sha256_of "${NEWSRC}/scripts/fresh/private.sh")" \
    '{version: "1.0.0", files: ["scripts/tool.sh", "scripts/fresh/private.sh"],
      hashes: {"scripts/tool.sh": $tool, "scripts/fresh/private.sh": $private},
      modes: {"scripts/tool.sh": "644", "scripts/fresh/private.sh": "600"}}' >"${WORK}/manifest.json"

  run bash -c 'umask 077 && exec env \
    GA_ROOT="$1" AUTOAGENT_REPORTS_DIR="$2/daemon-reports" ATRIUM_UPDATE_STATE_DIR="$2/update-state" \
    ATRIUM_UPDATE_SRC_DIR="$3" ATRIUM_UPDATE_SRC_MANIFEST="$4" bash "$5"' \
    _ "${INSTALL}" "${STATE}" "${NEWSRC}" "${WORK}/manifest.json" "${SKILL}"

  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }
  local row name rel want
  local rows=(
    "a new file the updater writes|manifest.json|644"
    "a new release directory|scripts/fresh|755"
    "a row the modes map sets to 600|scripts/fresh/private.sh|600"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name rel want <<<"${row}"
    [ "$(mode_of "${INSTALL}/${rel}")" = "${want}" ] || {
      echo "${name}: ${rel} is $(mode_of "${INSTALL}/${rel}"), want ${want}"
      return 1
    }
  done
}

# serialize begin + cleanup unwind

@test "serialize_begin acquires the apply-lock; cleanup releases it" {
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    update_serialize_begin
    lock="$(apply_lock_get_dir)"
    [[ -d "${lock}" ]] && echo "LOCK_HELD"
    update_cleanup
    [[ ! -d "${lock}" ]] && echo "LOCK_RELEASED"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"LOCK_HELD"* ]] && [[ "$output" == *"LOCK_RELEASED"* ]]
}

@test "serialize_begin loud-fails when the .apply-lock is already held" {
  mkdir -p "${STATE}/daemon-reports/.apply-lock" # pre-existing held lock
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    update_serialize_begin
  '
  [ "$status" -eq 1 ]
  [[ "$output" == *"another apply is in progress"* ]]
}

@test "serialize_begin RECLAIMS a stale dead .apply-lock (retired [WIP-AUTO] mid-apply detector)" {
  # The OLD mid-apply-daemon signal (update_head_is_wip / a [WIP-AUTO] HEAD) is
  # DELETED; a mid-apply daemon is now signalled by .apply-lock CONTENTION. A daemon
  # that was SIGKILLed leaves a stranded lock (no EXIT trap) — the shared stale-reclaim
  # acquire must let the updater PROCEED (reclaim) rather than loud-fail forever, so
  # this is the git-free replacement for the retired WIP-HEAD detector.
  mkdir -p "${STATE}/daemon-reports/.apply-lock" # stranded lock, no pid = not-live
  # Backdate the lock dir mtime well past the (tiny) TTL so it reads as crashed
  # residue, not a fresh mid-acquire racer (mtime via python3 os.utime — the portable
  # idiom, never BSD/GNU-divergent stat -f / stat -c).
  python3 -c 'import os,sys,time; t=time.time()-3600; os.utime(sys.argv[1], (t, t))' \
    "${STATE}/daemon-reports/.apply-lock"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    export ATRIUM_APPLY_LOCK_TTL_SECS=1
    load_skill
    update_serialize_begin && echo "ACQUIRED"
    update_cleanup && echo "RELEASED"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"ACQUIRED"* ]]                  # reclaimed the stale lock (no permanent wedge)
  [[ "$output" == *"RELEASED"* ]]
  [[ ! -d "${STATE}/daemon-reports/.apply-lock" ]] # cleanup released the reclaimed lock
}

# end-to-end apply via the test seam

@test "full run applies a non-agent change and captures a baseline" {
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ]
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "new content" ]]
  # baseline anchor captured under the update-state dir
  [[ -f "${STATE}/update-state/baseline-manifest.json" ]]
  # lock cleaned up by the trap
  [[ ! -d "${STATE}/daemon-reports/.apply-lock" ]]
}

@test "full run is a clean no-op (rc0, trap unwound) when nothing changed" {
  # install == new release (identical content + matching manifest hashes) → the
  # spine selects zero changed files → update_run returns 0 BEFORE the apply step,
  # and the trap still releases the flag + lock. Pins the "already up to date"
  # orchestration branch (previously untested).
  seed_file "${INSTALL}" "scripts/tool.sh" "same content"
  seed_file "${NEWSRC}" "scripts/tool.sh" "same content"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ]
  [[ "$output" == *"already up to date"* ]]
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "same content" ]]
  [[ ! -d "${STATE}/daemon-reports/.apply-lock" ]]
}

@test "boundary: an agents/**/*.md change is EXCLUDED from the deterministic sync" {
  seed_file "${INSTALL}" "agents/foo.md" "old agent"
  seed_file "${NEWSRC}" "agents/foo.md" "new agent"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new tool"
  seed_file "${INSTALL}" "scripts/tool.sh" "old tool"
  write_manifest "${WORK}/manifest.json" "agents/foo.md" "scripts/tool.sh"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ]
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "new tool" ]] # non-agent → deterministic sync
  # agents/*.md is EXCLUDED from the deterministic sync (spine_is_excluded_path); it
  # flows through the SEPARATE git-free E4 merge instead, which take-releases this
  # region-less vendor file. The distinct "agent merged + applied" log line proves it
  # went through the E4 path, not the tar sync (whose diff lists only scripts/tool.sh).
  [[ "$output" == *"agent merged + applied: agents/foo.md"* ]]
  [[ "$(cat "${INSTALL}/agents/foo.md")" == "new agent" ]]
}

# post-apply hook-binding reconciliation (wire-hooks)
#
# ROOT FIX: update_run applied the new FILES + refreshed the ~/.claude farm but never
# ran wire_hooks, so a release adding/changing a hook binding left settings.json on the
# OLD set (the new hook shipped DORMANT until the next full install). update_run now
# shells out to `glass-atrium wire-hooks` AFTER the verified apply + farm refresh (the
# SAME idempotent timestamped-backup MERGE install uses). Tests pin (1) post-apply
# invocation + install-parity ordering, (2) loud-fail exit 12 with NO rollback of the
# applied files, (3) end-to-end: a settings.json missing the bindings gains them.

# Install a stub glass-atrium launcher at <root> that appends each invocation's
# argv (one line per call) to <calls> and exits 0 — lets a full update_run prove
# WHICH post-apply subcommands it shelled out to (agents-only + wire-hooks)
# without the real 209KB launcher's side effects. The `wire-hooks` line is the
# one under test; `agents-only` (farm) proves the ordering.
seed_stub_launcher() {
  local root="$1" calls="$2"
  cat >"${root}/glass-atrium" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"${calls}"
exit 0
STUB
  chmod +x "${root}/glass-atrium"
}

@test "post-apply: update_run invokes 'glass-atrium wire-hooks' AFTER the apply + farm refresh (install parity)" {
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"
  mkdir -p "${WORK}/facade" # a present facade home so the farm actually shells out
  seed_stub_launcher "${INSTALL}" "${WORK}/launcher-calls.log"

  run env \
    GA_ROOT="${INSTALL}" \
    GA_TARGET_HOME="${WORK}/facade" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ]
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "new content" ]] # apply happened first
  [[ -f "${WORK}/launcher-calls.log" ]]
  # wire-hooks was invoked, and it ran AFTER the farm's agents-only (install
  # ordering: run_symlink_farm -> wire_hooks): no agents-only call follows the first wire-hooks.
  [[ "$(grep -c '^wire-hooks$' "${WORK}/launcher-calls.log")" -ge 1 ]]
  [[ "$(grep -c '^agents-only$' "${WORK}/launcher-calls.log")" -ge 1 ]]
  local after_wire
  after_wire="$(sed -n '/^wire-hooks$/,$p' "${WORK}/launcher-calls.log")"
  [[ "${after_wire}" != *agents-only* ]]
}

@test "post-apply: a FAILING wire-hooks loud-fails exit 12 and does NOT roll back the applied files" {
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"
  mkdir -p "${WORK}/facade"
  # stub that succeeds for the farm (agents-only / prune) but FAILS on wire-hooks
  cat >"${INSTALL}/glass-atrium" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *wire-hooks*) exit 3 ;;
  *) exit 0 ;;
esac
STUB
  chmod +x "${INSTALL}/glass-atrium"

  run env \
    GA_ROOT="${INSTALL}" \
    GA_TARGET_HOME="${WORK}/facade" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 12 ]                                          # named loud-fail code
  [[ "$output" == *"hook-binding wiring failed"* ]]
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "new content" ]]  # files APPLIED, not rolled back
  # the trap still released the writer-serialization state on the failure path
  [[ ! -d "${STATE}/daemon-reports/.apply-lock" ]]
}

@test "post-apply: the wire step MERGES the new bindings into a settings.json that lacks them (real launcher)" {
  # Real glass-atrium launcher at the sandbox GA_ROOT; GA_TARGET_HOME points
  # SETTINGS_JSON at a throwaway target. update_wire_hooks_post_apply shells out to
  # the canonical `wire-hooks`, so a settings.json MISSING the Atrium bindings gains
  # them through the update path — the end-to-end proof of the root fix.
  [[ -f "${GA}/glass-atrium" ]] || skip "real glass-atrium launcher not found"
  cp "${GA}/glass-atrium" "${INSTALL}/glass-atrium"
  chmod +x "${INSTALL}/glass-atrium"
  # The launcher's `wire-hooks` passthrough is a fresh subprocess that self-resolves
  # its own dir (INSTALL) and sources its engine libs from beside itself + scripts/lib
  # (ga-core.sh -> the E5 libs). A real update applies that whole tree into GA_ROOT, so
  # the sandbox must mirror it or the launcher dies before ever reaching wire_hooks.
  mkdir -p "${INSTALL}/scripts"
  ln -s "${GA}/lib" "${INSTALL}/lib"
  ln -s "${GA}/scripts/lib" "${INSTALL}/scripts/lib"
  mkdir -p "${WORK}/target"
  printf '%s\n' '{ "hooks": {} }' >"${WORK}/target/settings.json"

  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    export GA_TARGET_HOME="'"${WORK}"'/target"
    load_skill
    update_wire_hooks_post_apply
  '
  [ "$status" -eq 0 ]
  # settings.json is still valid JSON and now carries a known Atrium binding it lacked
  jq -e . "${WORK}/target/settings.json" >/dev/null
  run jq '[ .hooks // {} | to_entries[] | .value[]? | .hooks[]? | .command
           | select(endswith("/advisory-spawn-budget.sh")) ] | length' \
    "${WORK}/target/settings.json"
  [ "$status" -eq 0 ]
  [[ "$output" -ge 1 ]]
}

# roster-migration gate (T20 / gate G8)

# Seed a minimal agent-registry.json at $1 listing the agent keys $2.. so the
# roster comparison has a registry signal alongside the file-set signal.
seed_registry() {
  local root="$1"
  shift
  local k objs=""
  for k in "$@"; do
    objs="${objs}$(printf '%s' "${k}" | jq -R .):{},"
  done
  mkdir -p -- "${root}"
  printf '{"version":"1.0.0","agents":{%s}}\n' "${objs%,}" >"${root}/agent-registry.json"
}

# Seed a prior-vendor baseline manifest at <state-dir>/baseline-manifest.json
# (what spine_get_baseline reads) listing the file paths $2.. in `.files[]`. This
# is the PRIOR-VENDOR roster provenance the T20 fix scopes removals against: only
# an agent in THIS baseline that the new release drops is a vendor removal — a
# user-local agent never recorded here is not. $1 = update-state dir.
seed_baseline() {
  local statedir="$1"
  shift
  local p files=""
  for p in "$@"; do
    files="${files}$(printf '%s' "${p}" | jq -R .),"
  done
  mkdir -p -- "${statedir}"
  printf '{"version":"1.0.0","files":[%s],"hashes":{}}\n' \
    "${files%,}" >"${statedir}/baseline-manifest.json"
}

# Seed a prior-vendor baseline manifest with REAL hashes computed from the LIVE
# install tree, so a dropped file reads as still pristine (unmodified vs the vendor
# body) to anything that hash-checks it. Unlike seed_baseline (empty hashes;
# agent-only roster tests), this is for NON-agent drops. $1 = update-state dir, $2
# = install root, $3.. = relative paths (hashed from ${install}/<path>).
seed_baseline_hashed() {
  local statedir="$1" install_root="$2"
  shift 2
  local p files="" hashes=""
  for p in "$@"; do
    files="${files}$(printf '%s' "${p}" | jq -R .),"
    hashes="${hashes}$(printf '%s' "${p}" | jq -R .):$(sha256_of "${install_root}/${p}" | jq -R .),"
  done
  mkdir -p -- "${statedir}"
  printf '{"version":"1.0.0","files":[%s],"hashes":{%s}}\n' \
    "${files%,}" "${hashes%,}" >"${statedir}/baseline-manifest.json"
}

@test "roster gate PROCEEDS on an add-only release and the create path installs the body" {
  # The release introduces a brand-new agent file (dev-new) absent locally — a
  # roster ADD. The add direction no longer aborts: the change is
  # still reported, and the body lands in-band through the updater's create path.
  seed_file "${INSTALL}" "agents/dev-existing.md" "x"
  seed_file "${NEWSRC}" "agents/dev-existing.md" "x"
  seed_file "${NEWSRC}" "agents/dev-new.md" "new agent body"
  write_manifest "${WORK}/manifest.json" "agents/dev-existing.md" "agents/dev-new.md"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [[ "$output" == *"ROSTER CHANGE DETECTED"* ]]      # still reported, never silent
  [[ "$output" == *"add dev-new"* ]]
  [[ "$output" == *"roster ADD only"* ]]
  [[ "$(cat "${INSTALL}/agents/dev-new.md")" == "new agent body" ]]
  [[ ! -d "${STATE}/daemon-reports/.apply-lock" ]]
}

@test "the ADD side splits on provenance: a locally deleted agent is NOT re-created" {
  # Both directions of the split in ONE run. dev-gone is in the PRIOR-VENDOR
  # baseline and absent from disk — this install deleted it through the
  # agent_lifecycle ceremony, and the release still ships it, so re-creating it
  # would reverse that deletion on every update. dev-new is in no baseline, so it
  # is a genuine vendor ADD and must still land. Keyed on the same baseline the
  # remove side reads, which is what makes the two sides answer one question.
  seed_baseline "${STATE}/update-state" "agents/dev-keep.md" "agents/dev-gone.md"
  seed_file "${INSTALL}" "agents/dev-keep.md" "x"
  seed_file "${NEWSRC}" "agents/dev-keep.md" "x"
  seed_file "${NEWSRC}" "agents/dev-gone.md" "the body this install removed"
  seed_file "${NEWSRC}" "agents/dev-new.md" "new agent body"
  write_manifest "${WORK}/manifest.json" \
    "agents/dev-keep.md" "agents/dev-gone.md" "agents/dev-new.md"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  # The delta names the two by DIRECTION, never both as adds.
  [[ "$output" == *"deleted-locally dev-gone"* ]] || return 1
  [[ "$output" != *"add dev-gone"* ]] || return 1
  [[ "$output" == *"add dev-new"* ]] || return 1
  # The gate reports the split, and the create is where it is actually withheld.
  [[ "$output" == *"roster deleted-locally"* ]] || return 1
  [[ "$output" == *"roster ADD only"* ]] || return 1
  [[ "$output" == *"NOT re-created"* ]] || return 1
  [[ ! -f "${INSTALL}/agents/dev-gone.md" ]] || return 1
  [[ "$(cat "${INSTALL}/agents/dev-new.md")" == "new agent body" ]] || return 1
}

@test "roster gate reports both add-side directions when the change list runs past one pipe buffer" {
  # both directions first, then ~1 MB of adds: an early-exit prefix match leaves its writer mid-write
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    update_detect_roster_changes() {
      printf "add dev-new\ndeleted-locally dev-gone\n"
      awk "BEGIN { for (i = 0; i < 60000; i++) print \"add dev-filler-\" i }"
    }
    update_log() { case "$1" in roster*) printf "%s\n" "$1" ;; esac; }
    update_roster_gate unused-manifest unused-registry "${INSTALL}"
  '
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"roster ADD only"* ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"roster deleted-locally"* ]] || {
    echo "${output}"
    return 1
  }
}

@test "roster gate still DIES on the remove of a release that both adds and removes" {
  # The split is by DIRECTION, not by presence of an add: a release carrying any
  # vendor removal dies on that removal even when it also ships a new agent, and
  # the add it carried is not installed by the run that refused.
  seed_baseline "${STATE}/update-state" "agents/dev-a.md" "agents/dev-b.md"
  seed_registry "${INSTALL}" "dev-a" "dev-b"
  seed_registry "${NEWSRC}" "dev-a" "dev-new"
  seed_file "${NEWSRC}" "agents/dev-new.md" "new agent body"
  write_manifest "${WORK}/manifest.json" "agent-registry.json" "agents/dev-new.md"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -ne 0 ]
  [[ "$output" == *"add dev-new"* ]]
  [[ "$output" == *"remove dev-b"* ]]
  [[ "$output" == *"agent_lifecycle"* ]]
  [[ "$output" != *"roster ADD only"* ]]
  [[ ! -f "${INSTALL}/agents/dev-new.md" ]]
}

@test "a release-only body whose create verify FAILS leaves no body and reports the rollback" {
  # The created file carries an updater-authored conflict marker, which the verify
  # callback's tripwire backstop rejects. The create's rollback is a DELETE — the
  # inverse a restore-from-before-image cannot express, there being no before-image.
  seed_file "${INSTALL}" "agents/dev-existing.md" "x"
  seed_file "${NEWSRC}" "agents/dev-existing.md" "x"
  seed_file "${NEWSRC}" "agents/dev-new.md" "# dev-new
>>>>>>> RELEASE (vendor)"
  write_manifest "${WORK}/manifest.json" "agents/dev-existing.md" "agents/dev-new.md"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [[ "$output" == *"agent create verify FAILED"* ]]
  [[ "$output" == *"agents/dev-new.md"* ]]
  [[ ! -f "${INSTALL}/agents/dev-new.md" ]]
  # and no temp file was left behind by the rolled-back write
  [ "$(find "${INSTALL}/agents" -name 'dev-new.md.create.*' | wc -l | tr -d ' ')" -eq 0 ]
}

@test "a create verify failure whose rollback delete is refused reports the body as not removed" {
  # A relative install root makes the created target relative, which the path guard
  # refuses to delete: the verify-failed body stays live, so the log must say so.
  seed_file "${WORK}/rel" "agents/dev-existing.md" "x"
  seed_file "${NEWSRC}" "agents/dev-existing.md" "x"
  seed_file "${NEWSRC}" "agents/dev-new.md" "# dev-new
>>>>>>> RELEASE (vendor)"
  write_manifest "${WORK}/manifest.json" "agents/dev-existing.md" "agents/dev-new.md"

  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export ATRIUM_UPDATE_MERGE_LIB_DIR="${REAL_LIB_ROOT}/autoagent/lib"
    cd "'"${WORK}"'"
    update_merge_agent_editable_regions "'"${NEWSRC}"'" "'"${WORK}/manifest.json"'" rel
  '
  [[ "$output" == *"refusing a non-absolute delete target"* ]] || { echo "$output"; return 1; }
  [[ "$output" != *"ModuleNotFoundError"* ]] || { echo "$output"; return 1; }
  [[ "$output" != *"the created body was DELETED"* ]] || { echo "$output"; return 1; }
  [[ "$output" == *"agent create verify FAILED for agents/dev-new.md — the created body was NOT removed"* ]] \
    || { echo "$output"; return 1; }
  [ -f "${WORK}/rel/agents/dev-new.md" ]
}

# Targeting of the agent stage: the release manifest's own agent rows, whatever the
# install's registry and agents directory say about the name.

@test "a registry key whose body is absent keeps the release's body a target" {
  # dev-keyed is a live registry row with no body on disk.
  seed_file "${INSTALL}" "agents/dev-existing.md" "x"
  seed_registry "${INSTALL}" "dev-existing" "dev-keyed"
  seed_file "${NEWSRC}" "agents/dev-existing.md" "x"
  seed_file "${NEWSRC}" "agents/dev-keyed.md" "keyed body"
  write_manifest "${WORK}/manifest.json" "agents/dev-existing.md" "agents/dev-keyed.md"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [[ "$output" == *"agent create: installed release-only agents/dev-keyed.md"* ]]
  [[ "$(cat "${INSTALL}/agents/dev-keyed.md")" == "keyed body" ]]
}

@test "a body whose registry key is absent stays a target (the surviving objection)" {
  # dev-loose is a live body the registry never names, the half-registered shape a
  # pure registry scope would freeze forever. It must still merge.
  seed_file "${INSTALL}" "agents/dev-loose.md" "old agent"
  seed_registry "${INSTALL}" "dev-other"
  seed_file "${NEWSRC}" "agents/dev-loose.md" "new agent"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new tool"
  write_manifest "${WORK}/manifest.json" "agents/dev-loose.md" "scripts/tool.sh"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [[ "$output" == *"agent merged + applied: agents/dev-loose.md"* ]]
  [[ "$(cat "${INSTALL}/agents/dev-loose.md")" == "new agent" ]]
}

@test "an agent file the release manifest does not list is neither merged nor created" {
  # dev-loose is known here by its body, dev-keyed by its registry key, dev-stray not at all.
  seed_file "${INSTALL}" "agents/dev-a.md" "old agent"
  seed_file "${INSTALL}" "agents/dev-loose.md" "old loose"
  seed_registry "${INSTALL}" "dev-a" "dev-keyed"
  seed_file "${NEWSRC}" "agents/dev-a.md" "new agent"
  seed_file "${NEWSRC}" "agents/dev-loose.md" "unlisted body"
  seed_file "${NEWSRC}" "agents/dev-keyed.md" "unlisted body"
  seed_file "${NEWSRC}" "agents/dev-stray.md" "unlisted body"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

  run_update

  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [ "$(cat "${INSTALL}/agents/dev-a.md")" = "new agent" ] || { echo "$output"; return 1; }
  [ "$(cat "${INSTALL}/agents/dev-loose.md")" = "old loose" ] || { echo "$output"; return 1; }
  local leaked
  leaked="$(grep -rl 'unlisted body' "${INSTALL}" "${STATE}" || true)"
  [ -z "${leaked}" ] || { echo "unlisted body written to: ${leaked}"; return 1; }
}

@test "roster gate REFUSES an update that REMOVES a VENDOR agent (registry signal)" {
  # GENUINE vendor removal: dev-b was a PRIOR-VENDOR agent (recorded in the
  # base@install baseline) that the new release drops. Local registry carries
  # dev-a + dev-b; the release registry drops dev-b. The T20 fix scopes removals
  # against the prior-vendor baseline (not the full local set), so seeding the
  # baseline with dev-b is what makes this a vendor removal that MUST gate.
  seed_baseline "${STATE}/update-state" "agents/dev-a.md" "agents/dev-b.md"
  seed_registry "${INSTALL}" "dev-a" "dev-b"
  seed_registry "${NEWSRC}" "dev-a"
  write_manifest "${WORK}/manifest.json" "agent-registry.json"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -ne 0 ]
  [[ "$output" == *"ROSTER CHANGE DETECTED"* ]]
  [[ "$output" == *"remove dev-b"* ]]
  # registry NOT silently swapped — local still carries dev-b
  run jq -r '.agents | keys[]' "${INSTALL}/agent-registry.json"
  [[ "$output" == *"dev-b"* ]]
}

@test "roster gate PASSES a content update on a CUSTOMIZED install (T20 fix: user-local agent does NOT block)" {
  # THE T20 FALSE-POSITIVE REGRESSION GUARD. The prior-vendor baseline holds only
  # dev-a. The user added dev-custom via agent_lifecycle (present locally — file +
  # registry — but in NO vendor release). The new release is a pure content change
  # (dev-a edited, a non-agent file changed) and its registry still lists only the
  # vendor roster {dev-a}. Before the fix the remove side compared release-vs-local
  # and flagged `remove dev-custom`, killing EVERY update on a customized install.
  # The provenance fix scopes removals to prior-vendor\release, so dev-custom — a
  # user-local agent never in the baseline — is NOT a vendor removal and the
  # content update flows through, and the roster merge keeps the user's dev-custom
  # registry entry.
  seed_baseline "${STATE}/update-state" "agents/dev-a.md"
  seed_file "${INSTALL}" "agents/dev-a.md" "old agent body"
  seed_file "${INSTALL}" "agents/dev-custom.md" "user added via agent_lifecycle"
  seed_registry "${INSTALL}" "dev-a" "dev-custom"
  seed_file "${INSTALL}" "scripts/tool.sh" "old tool"
  seed_file "${NEWSRC}" "agents/dev-a.md" "new agent body"
  seed_registry "${NEWSRC}" "dev-a"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new tool"
  write_manifest "${WORK}/manifest.json" "agent-registry.json" "agents/dev-a.md" "scripts/tool.sh"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ]
  [[ "$output" != *"ROSTER CHANGE DETECTED"* ]]               # gate stayed silent
  [[ "$output" != *"remove dev-custom"* ]]                    # no false removal
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "new tool" ]]   # content update applied
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == "new agent body" ]] # agent md merged via the git-free E4 path
  # the user's local-only agent is preserved on every layer
  [[ -f "${INSTALL}/agents/dev-custom.md" ]]
  run jq -r '.agents | keys[]' "${INSTALL}/agent-registry.json"
  [[ "$output" == *"dev-custom"* ]]
}

@test "roster gate REFUSES a genuine vendor remove even on a customized install (file-set signal)" {
  # Provenance still gates a REAL vendor drop alongside a user-local agent. Baseline
  # (prior vendor) = {dev-a, dev-b}; the new release ships only dev-a (dev-b dropped
  # by the vendor). dev-custom is user-local. The gate must flag `remove dev-b`
  # (vendor drop) while NEVER flagging dev-custom.
  seed_baseline "${STATE}/update-state" "agents/dev-a.md" "agents/dev-b.md"
  seed_file "${INSTALL}" "agents/dev-a.md" "a"
  seed_file "${INSTALL}" "agents/dev-b.md" "b"
  seed_file "${INSTALL}" "agents/dev-custom.md" "user added"
  seed_file "${NEWSRC}" "agents/dev-a.md" "a"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -ne 0 ]                                  # genuine vendor remove gates
  [[ "$output" == *"ROSTER CHANGE DETECTED"* ]]
  [[ "$output" == *"remove dev-b"* ]]                  # vendor-dropped agent flagged
  [[ "$output" != *"remove dev-custom"* ]]             # user-local agent NOT flagged
}

@test "T24: a successful apply captures the new-release agent bodies into the base-content store" {
  # After a confirmed apply the new (= base@install) agent *.md bodies are persisted
  # BASENAME-keyed under <state>/base-agents, exactly where editable_merge.load_base_text
  # reads them, so the NEXT update can do a true 3-way merge instead of the gated
  # 2-way fallback. dev-a is present on both sides (content edit, no roster gate).
  seed_baseline "${STATE}/update-state" "agents/dev-a.md"
  seed_file "${INSTALL}" "agents/dev-a.md" "old local body"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "agents/dev-a.md" "new vendor body"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md" "scripts/tool.sh"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"

  [ "$status" -eq 0 ]
  # base-content store populated with the NEW (base@install) body, basename-keyed
  [[ -f "${STATE}/update-state/base-agents/dev-a.md" ]]
  [[ "$(cat "${STATE}/update-state/base-agents/dev-a.md")" == "new vendor body" ]]

  # cross-check the store path/key the Python reader resolves matches what we wrote
  run python3 -c '
import sys
sys.path.insert(0, "'"${REAL_LIB_ROOT}"'/autoagent/lib")
import editable_merge as em
print(em.load_base_text("agents/dev-a.md", state_dir="'"${STATE}/update-state"'"))
'
  [ "$status" -eq 0 ]
  [[ "$output" == *"new vendor body"* ]]
}

@test "roster gate OVERRIDE means NOTHING on the add direction (the add no longer dies)" {
  # The override is now scoped to the remove direction: on an add-only release the
  # gate returns before reading it, so the run neither announces the opt-in nor
  # depends on it, and the outcome equals the un-set run's — the body installs.
  seed_file "${INSTALL}" "agents/dev-existing.md" "x"
  seed_file "${NEWSRC}" "agents/dev-existing.md" "x"
  seed_file "${NEWSRC}" "agents/dev-new.md" "new agent body"
  seed_file "${INSTALL}" "scripts/tool.sh" "old tool"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new tool"
  write_manifest "${WORK}/manifest.json" \
    "agents/dev-existing.md" "agents/dev-new.md" "scripts/tool.sh"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_ALLOW_ROSTER="1" \
    bash "${SKILL}"

  [ "$status" -eq 0 ]
  [[ "$output" != *"ATRIUM_UPDATE_ALLOW_ROSTER set"* ]]      # the add never reaches it
  [[ "$output" == *"roster ADD only"* ]]
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "new tool" ]]  # non-agent synced
  [[ "$(cat "${INSTALL}/agents/dev-new.md")" == "new agent body" ]]
}

@test "boundary: the only core.autoagent_proposals write is the sanctioned resolved-gap envelope" {
  # The boundary MOVED. It used to read "never writes that table"; the updater now
  # records one apply-INELIGIBLE accountability row per body whose conflicting
  # EDITABLE gaps took the release side, in every entry mode. What is pinned here is
  # the CHANNEL SET, not SQL syntax: the predecessor grepped for a SQL keyword next
  # to the table name and therefore could never see this write, which leaves as a
  # JSON envelope piped to _pg_dual_write_daemon.py.
  #
  # Fixtures/helpers used below (seed_base_store, run_update, write_mock_psql) are
  # defined further down the file — bats defines every top-level function before the
  # first test runs.

  # Leg 1 — no raw SQL. Anchored on the table NAME alone, so it does not depend on a
  # preceding keyword: every mention must be prose (a # comment) or a log string,
  # which a raw statement would not be.
  run grep -n 'autoagent_proposals' "${SKILL}"
  [ "$status" -eq 0 ] # the boundary note names it; zero hits means the note moved
  local line text
  while IFS= read -r line; do
    [[ -n "${line}" ]] || continue
    text="${line#*:}"
    if [[ ! "${text}" =~ ^[[:space:]]*# ]] && [[ "${text}" != *update_log* ]]; then
      echo "core.autoagent_proposals named outside a comment/log line: ${line}"
      return 1
    fi
  done <<<"${output}"

  # Leg 2 — one envelope op, one emitter, one helper pipe. A SECOND write site added
  # anywhere trips this while emitting no SQL at all.
  local op_line py_line emit_line
  op_line="$(grep -n 'write_autoagent_proposal' "${SKILL}" | grep -vE ':[[:space:]]*#' | cut -d: -f1)"
  py_line="$(grep -n "^_UPDATE_PROPOSAL_PY='" "${SKILL}" | cut -d: -f1)"
  emit_line="$(grep -n '^update_emit_resolved_records() {' "${SKILL}" | cut -d: -f1)"
  [ "$(printf '%s\n' "${op_line}" | grep -c .)" -eq 1 ]
  [ "${op_line}" -gt "${py_line}" ]  # the op literal sits INSIDE the envelope composer
  [ "${op_line}" -lt "${emit_line}" ]
  # Non-comment occurrences only: the header seam list names the env var in prose.
  [ "$(grep -n 'ATRIUM_UPDATE_PG_HELPER' "${SKILL}" | grep -cvE ':[[:space:]]*#')" -eq 1 ]
  # the pipe starts under the resolved interpreter (the pinned environment, else python3)
  [ "$(grep -cF '"$(update_get_pkg_python)" "${helper}"' "${SKILL}")" -eq 1 ]

  # Leg 3 — observe the write channels on a real INTERACTIVE run. All three anchors
  # of the EDITABLE region differ, so the gap is contested; the dual-write CLI is
  # replaced by a spy that records what it was piped. This is the leg a source grep
  # structurally cannot supply.
  #
  # The observation is of SILENCE. The queue that feeds the emitter is gated on the
  # verdict merge-arbiter-resolved (grepped for below, so the gate cannot move
  # without this leg noticing), and an UNANSWERED contested gap emits
  # merge-pending-arbitration instead, which the routing declines. So this run
  # composes no envelope, and the leg pins that neither channel carries anything a
  # declined body did not earn.
  #
  # The arbiter seam is stubbed to reach no answer, which is what makes the decline
  # the leg observes a property of the code rather than of whether a model happened
  # to be reachable from this machine.
  local gap_base gap_local gap_release
  gap_base='# dev-a
## Goal
<!-- EDITABLE:BEGIN -->
base goal
<!-- EDITABLE:END -->
## Rules
vendor rules'
  gap_local='# dev-a
## Goal
<!-- EDITABLE:BEGIN -->
local learned goal
<!-- EDITABLE:END -->
## Rules
vendor rules'
  gap_release='# dev-a
## Goal
<!-- EDITABLE:BEGIN -->
release rewritten goal
<!-- EDITABLE:END -->
## Rules
vendor rules'
  seed_file "${INSTALL}" "agents/dev-a.md" "${gap_local}"
  seed_base_store "dev-a.md" "${gap_base}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${gap_release}"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"
  cat >"${WORK}/spy-helper.py" <<'PY'
import os, sys
with open(os.environ["ENVELOPE_LOG"], "a", encoding="utf-8") as fh:
    fh.write(sys.stdin.read())
PY
  write_mock_psql "${WORK}/psql"
  cat >"${WORK}/arbiter-stub" <<'SH'
#!/bin/sh
printf 'unparsable\n'
SH
  chmod +x "${WORK}/arbiter-stub"
  export AUTOAGENT_CLAUDE_BIN="${WORK}/arbiter-stub"
  export ENVELOPE_LOG="${WORK}/envelopes.jsonl"
  export ATRIUM_UPDATE_PG_HELPER="${WORK}/spy-helper.py"
  export ATRIUM_UPDATE_PSQL="${WORK}/psql"
  export PSQL_LOG="${WORK}/psql.log"

  run_update
  [ "$status" -eq 0 ]
  # Explicit `return 1` rather than a bare `[[ ]]`: a mid-body `[[ ]]` does not fail a
  # test on macOS bash 3.2.57 (it does on Linux bash 5.3.9 in CI — measured, bats 1.13.0
  # both legs), so bare it would assert nothing here locally.
  if [[ "$output" != *"CONFLICT (merge-pending-arbitration)"* ]]; then
    echo "the contested body did not decline: ${output}"
    return 1
  fi

  # The gate this leg's silence rests on, read from the source rather than assumed:
  # the queue writes the resolved-record row only for merge-arbiter-resolved.
  run grep -cF "== 'merge-arbiter-resolved' ]]" "${SKILL}"
  [ "$status" -eq 0 ]
  [ "$output" = "1" ]

  # Neither channel carried anything. Absence of the FILE, not an empty one, keeps
  # "the spy was never piped" distinguishable from "the spy ran and wrote nothing".
  [ ! -e "${ENVELOPE_LOG}" ]
  [ ! -s "${PSQL_LOG}" ]

  # Leg 4 — every DML statement in the file targets core.update_job. Extended to the
  # `UPDATE <table>` form the predecessor's own comment claimed but its grep omitted;
  # line-anchored so the WARN strings that merely contain the word are not scanned.
  run grep -nE '^[[:space:]]*(INSERT[[:space:]]+INTO|DELETE[[:space:]]+FROM|UPDATE)[[:space:]]+(core\.)?[a-z_]+' "${SKILL}"
  [ "$status" -eq 0 ]
  while IFS= read -r line; do
    [[ -n "${line}" ]] || continue
    if [[ "${line}" != *"core.update_job"* ]]; then
      echo "unexpected DML target: ${line}"
      return 1
    fi
  done <<<"${output}"
}

@test "an unrecognised resolver verdict declines fail-closed and writes zero bytes" {
  # The routing arm that has no fixture in the resolver: the verdicts that REACH
  # the case are all named in it, so the only way to reach the final arm is to
  # inject one. A library verdict absent from the arms is one the loop has already
  # disposed of before the case is reached, so its absence is not a hole.
  # ATRIUM_UPDATE_MERGE_LIB_DIR points the updater at a shim that
  # delegates every subcommand to the real module and rewrites just the verdict
  # token on the plan line, so the candidate, the diff and the exit code are the
  # real ones and the verdict is the only injected thing.
  #
  # The fixture is the shape that LANDS — base region == release region, so the
  # region keeps local and the body takes the new vendor structure (T19 above
  # drives that landing on the same three anchors). Byte-identity is therefore the
  # assertion with teeth here: a verdict the routing lets past reaches a queue that
  # applies this candidate, so an unchanged body means it was never queued.
  seed_file "${INSTALL}" "agents/dev-a.md" "${GOAL_LOCAL}"
  seed_base_store "dev-a.md" "${GOAL_BASE}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${GOAL_RELEASE}"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

  # The dir is the updater's whole merge-library seam — it also sources git-txn.sh
  # from here — so it is a symlink farm over the real one with a single file
  # replaced.
  mkdir -p "${WORK}/shimlib"
  ln -s "${GA}"/autoagent/lib/* "${WORK}/shimlib/"
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${WORK}"; then rm -f -- "${WORK:?}/shimlib/editable_merge.py"; fi
  cat >"${WORK}/shimlib/editable_merge.py" <<PY
import io, runpy, sys, contextlib

real = "${GA}/autoagent/lib/editable_merge.py"
if sys.argv[1:2] != ["plan"]:
    runpy.run_path(real, run_name="__main__")
    raise SystemExit(0)
buf = io.StringIO()
rc = 0
try:
    with contextlib.redirect_stdout(buf):
        runpy.run_path(real, run_name="__main__")
except SystemExit as exc:
    rc = exc.code or 0
line = buf.getvalue()
head, _, rest = line.partition(" ")
sys.stdout.write("verdict=verdict-this-routing-never-named " + rest)
raise SystemExit(rc)
PY

  export ATRIUM_UPDATE_MERGE_LIB_DIR="${WORK}/shimlib"
  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"DECLINED unrecognised resolver verdict (verdict-this-routing-never-named)"* ]]

  # Zero bytes: not merely "no markers" but the same body the run found.
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == "${GOAL_LOCAL}" ]]
  # The decline is durable rather than a line that scrolled past.
  [[ "$(cat "${INSTALL}/update-declines/conflict-declines.log")" == *"verdict-this-routing-never-named"* ]]
}

# agent EDITABLE-region merge (E4 / T19)
#
# These pin the LIVE merge integration: each changed agents/<name>.md flows through
# editable_merge `plan` → git_txn_apply. The transaction is
# git-FREE (before-image copy → apply → verify → atomic restore on fail; no git repo, no
# rev-parse — proven by autoagent/test/git-txn-gitfree.bats), so these fixtures run in a
# NON-git INSTALL sandbox and the merge PROCEEDS whether or not a .git repo is present.

# Seed the base@install body for agents/<name>.md into the base-content store
# (basename-keyed at <state>/base-agents/<name>.md) — the provenance the resolver
# reads via editable_merge.load_base_text for a true 3-way merge. $1 = name, $2 = body.
seed_base_store() {
  mkdir -p -- "${STATE}/update-state/base-agents"
  printf '%s' "$2" >"${STATE}/update-state/base-agents/$1"
}

# Standard three-anchor agent fixture for dev-a: a Goal region the user learned
# locally + a Rules section the vendor owns. base region == release region (vendor
# never touched the protected region) so the resolver KEEPS the local learned
# region while TAKING the new vendor structure.
GOAL_BASE='# dev-a
## Goal
<!-- EDITABLE:BEGIN -->
base goal
<!-- EDITABLE:END -->
## Rules
old vendor rules'
GOAL_LOCAL='# dev-a
## Goal
<!-- EDITABLE:BEGIN -->
local learned goal
<!-- EDITABLE:END -->
## Rules
old vendor rules'
GOAL_RELEASE='# dev-a
## Goal
<!-- EDITABLE:BEGIN -->
base goal
<!-- EDITABLE:END -->
## Rules
NEW vendor rules'

# An agent body: $1 = the frontmatter lines after tools (%b form, may be empty) · $2 = goal · $3 = vendor rule.
build_agent_body() {
  printf -- '---\nname: dev-a\ntools: Read, Write\n%b---\n\n# dev-a\n## Goal\n<!-- EDITABLE:BEGIN -->\n%s\n<!-- EDITABLE:END -->\n## Rules\n%s' \
    "$1" "$2" "$3"
}

# Pre-verify-policy fixture: local and release each edit a DIFFERENT, non-adjacent
# line of the SAME EDITABLE region, so the region merges CLEANLY at line level and
# lands verdict merge-clean with needs_llm=True. That is the one arm reaching the
# LLM gate in the transaction verify — and it reaches it without any contested gap,
# so the arbiter's model seam stays untouched and a recorded model call can only be
# the pre-verify.
LLMGATE_BASE='# dev-a
## Goal
<!-- EDITABLE:BEGIN -->
alpha base line
shared line one
shared line two
shared line three
omega base line
<!-- EDITABLE:END -->
## Rules
old vendor rules'
LLMGATE_LOCAL='# dev-a
## Goal
<!-- EDITABLE:BEGIN -->
alpha LOCAL line
shared line one
shared line two
shared line three
omega base line
<!-- EDITABLE:END -->
## Rules
old vendor rules'
LLMGATE_RELEASE='# dev-a
## Goal
<!-- EDITABLE:BEGIN -->
alpha base line
shared line one
shared line two
shared line three
omega RELEASE line
<!-- EDITABLE:END -->
## Rules
NEW vendor rules'

run_update() {
  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"
}

@test "T19: keep-local region preserved + release structure applied through git_txn (agent-only change)" {
  # Pure agent change (no non-agent file) → update_run hits the early-return branch
  # but STILL runs the merge. base==release region → keep-local; vendor structure
  # changed → take-release structure. needs_llm=False → no Haiku call in verify.
  seed_file "${INSTALL}" "agents/dev-a.md" "${GOAL_LOCAL}"
  seed_base_store "dev-a.md" "${GOAL_BASE}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${GOAL_RELEASE}"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

  run_update
  [ "$status" -eq 0 ]
  # local learned region kept, vendor Rules structure taken
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == *"local learned goal"* ]]
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == *"NEW vendor rules"* ]]
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" != *"base goal"* ]]
  # git-free transaction: git_txn_apply applies via a before-image copy + verify and
  # runs NO git op, so the on-disk content above IS the applied-state proof. The merge
  # created no repo — a plain non-git INSTALL sandbox stays git-free end to end.
  [[ ! -d "${INSTALL}/.git" ]]
}

@test "updater path: a both-changed EDITABLE region applies with ZERO daemon pre-verify calls" {
  # The defect this pins: the updater transaction verify ran the DAEMON's LLM
  # pre-verify (axes C1-C4, built to judge daemon self-improvement PROPOSALS) over
  # RELEASE content, and a rejection restored the before-image behind a bare WARN —
  # leaving the live body silently frozen at an older vendor revision. Release
  # content is already reviewed and CI-gated, and the local-region protection is the
  # 3-way merge itself (regions kept local), not the judge.
  #
  # The stub RECORDS every model-seam invocation and still exits non-zero (the
  # unavailable arm): pre-fix, the gate fails closed and rolls the merge back, so a
  # non-empty call log and a reverted vendor line are the same defect seen twice.
  local calllog="${WORK}/preverify-calls"
  local rec_stub="${WORK}/claude-recording-stub"
  printf '#!/bin/sh\nprintf "called\\n" >>"%s"\nexit 1\n' "${calllog}" >"${rec_stub}"
  chmod +x "${rec_stub}"
  export AUTOAGENT_CLAUDE_BIN="${rec_stub}"

  seed_file "${INSTALL}" "agents/dev-a.md" "${LLMGATE_LOCAL}"
  seed_base_store "dev-a.md" "${LLMGATE_BASE}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${LLMGATE_RELEASE}"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

  run_update
  local body
  body="$(cat "${INSTALL}/agents/dev-a.md")"
  # ONE &&-chain, deliberately: on macOS bash 3.2.57 a failing mid-body bare [[ ]] does
  # not gate, so it is overwritten by any later passing one (it DOES gate on Linux bash
  # 5.3.9 in CI — measured, bats 1.13.0 both legs) — this very test read a false green
  # that way before the chain went in.
  # (a) ZERO pre-verify calls: the updater path never reaches the model seam.
  # (b) the vendor line change LANDS, region content and structure alike.
  # (c) the local region edit survives byte-for-byte.
  # (d) the policy is stated LOUDLY, once per merged body.
  [ "${status}" -eq 0 ] &&
    [[ ! -s "${calllog}" ]] &&
    [[ "${body}" == *"omega RELEASE line"* ]] &&
    [[ "${body}" == *"NEW vendor rules"* ]] &&
    [[ "${body}" == *"alpha LOCAL line"* ]] &&
    [[ "${body}" != *"alpha base line"* ]] &&
    [[ "${output}" == *"release content applied without the daemon pre-verify"* ]]
}

@test "an update keeps an operator's model or effort line, and an agent file without one takes the release's" {
  # the frontmatter comes from the release, so a merge that carries no line over loses the operator's
  local row name base live release want body got
  # frontmatter lines per column: base@install | live | new release | live after the update
  local -a rows=(
    "operator model line, the release ships none||model: claude-opus-4-8\n||model: claude-opus-4-8\n"
    "operator effort line, the release ships none||effort: xhigh\n||effort: xhigh\n"
    "operator effort line, the release starts shipping one||effort: xhigh\n|effort: high\n|effort: xhigh\n"
    "operator effort line, the release moves its own|effort: high\n|effort: xhigh\n|effort: max\n|effort: xhigh\n"
    "operator model and effort lines together|effort: high\n|model: opus\neffort: xhigh\n|effort: max\n|model: opus\neffort: xhigh\n"
    "no operator effort line, the release moves its own|effort: high\n|effort: high\n|effort: max\n|effort: max\n"
    "no effort line at all, the release starts shipping one|||effort: high\n|effort: high\n"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name base live release want <<<"${row}"
    seed_file "${INSTALL}" "agents/dev-a.md" "$(build_agent_body "${live}" "local learned goal" "old vendor rules")"
    seed_base_store "dev-a.md" "$(build_agent_body "${base}" "base goal" "old vendor rules")"
    seed_file "${NEWSRC}" "agents/dev-a.md" "$(build_agent_body "${release}" "base goal" "NEW vendor rules")"
    write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

    run_update

    body="$(cat "${INSTALL}/agents/dev-a.md")"
    got="$(grep -E '^(model|effort):' <<<"${body}" | sort)"
    want="$(printf '%b' "${want}" | sort)"
    [[ "${status}" -eq 0 && "${got}" == "${want}" && "${body}" == *"local learned goal"*"NEW vendor rules"* ]] || {
      printf '%s: status %s, body after the update:\n%s\n%s\n' "${name}" "${status}" "${body}" "${output}"
      return 1
    }
  done
}

@test "a release that would change only an operator's own line writes nothing to the agent file" {
  local row name own base release goal live body
  # own = the live frontmatter line · base, release = the same line there · goal = the release's region text
  local -a rows=(
    "a model line the release does not ship|model: claude-opus-4-8\n|||local learned goal"
    "an effort line the release moves|effort: xhigh\n|effort: high\n|effort: max\n|base goal"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name own base release goal <<<"${row}"
    live="$(build_agent_body "${own}" "local learned goal" "old vendor rules")"
    seed_file "${INSTALL}" "agents/dev-a.md" "${live}"
    seed_base_store "dev-a.md" "$(build_agent_body "${base}" "base goal" "old vendor rules")"
    seed_file "${NEWSRC}" "agents/dev-a.md" "$(build_agent_body "${release}" "${goal}" "old vendor rules")"
    write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

    run_update

    body="$(cat "${INSTALL}/agents/dev-a.md")"
    [[ "${status}" -eq 0 && "${body}" == "${live}" && "${output}" == *"agents/dev-a.md resolves with no net change"* ]] || {
      printf '%s: status %s, body after the update:\n%s\n%s\n' "${name}" "${status}" "${body}" "${output}"
      return 1
    }
  done
}

@test "T19: STRUCTURAL region-count mismatch routes to the agent_lifecycle ceremony (not applied)" {
  # local has TWO EDITABLE regions, the release ONE → region-count mismatch. The
  # resolver returns structural-change; the skill must NOT auto-apply it.
  local two_region='# dev-a
<!-- EDITABLE:BEGIN -->
region one
<!-- EDITABLE:END -->
<!-- EDITABLE:BEGIN -->
region two
<!-- EDITABLE:END -->'
  local one_region='# dev-a
<!-- EDITABLE:BEGIN -->
region one vendor
<!-- EDITABLE:END -->'
  seed_file "${INSTALL}" "agents/dev-a.md" "${two_region}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${one_region}"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"STRUCTURAL"* ]]
  [[ "$output" == *"agent_lifecycle"* ]]
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == "${two_region}" ]] # local kept verbatim
}

@test "T19: a sensitive diff in an agent merge is REFUSED (not applied)" {
  # The release introduces an irreversible command (rm -rf) inside the region. The
  # candidate diff matches the compiled sensitive-diff source → plan rc 3 → the
  # skill refuses the file and writes nothing.
  local local_body='# dev-a
<!-- EDITABLE:BEGIN -->
safe local line
<!-- EDITABLE:END -->'
  # GA-RM[not-executed]: agent-body fixture text the updater only pattern-matches, never runs
  local danger_body=$'# dev-a\n<!-- EDITABLE:BEGIN -->\nrm -rf /tmp/everything\n<!-- EDITABLE:END -->'
  seed_file "${INSTALL}" "agents/dev-a.md" "${local_body}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${danger_body}"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

  run_update
  [ "$status" -eq 0 ]
  [[ "$output" == *"REFUSED sensitive"* ]]
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == "${local_body}" ]] # untouched
}

@test "T19/P2-T2: the pre-merge local body lands in the PERSISTENT agents-bak (single authoritative before-image)" {
  # The transaction's before-image is the SAME per-run agents-bak copy that
  # --restore-agents reads AND that the merge verify anchors on — no ephemeral
  # merge-dir localbak duplicate exists anymore (P2-T2 AC3).
  seed_file "${INSTALL}" "agents/dev-a.md" "${GOAL_LOCAL}"
  seed_base_store "dev-a.md" "${GOAL_BASE}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${GOAL_RELEASE}"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

  run_update
  [ "$status" -eq 0 ]
  # the merge applied — proof the verify PASSED while anchored on the agents-bak copy
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == *"local learned goal"* ]]
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == *"NEW vendor rules"* ]]
  # the persistent per-run before-image holds the pre-merge local body byte-for-byte
  # (glob over the per-run cycle dir — date and run suffix computed in the child)
  local bak
  bak="$(printf '%s\n' "${INSTALL}/agents-bak/"*"_update-1.0.0_"*"/dev-a.md.bak" | head -1)"
  [[ -f "${bak}" ]]
  [[ "$(cat "${bak}")" == "${GOAL_LOCAL}" ]]
}

@test "the driven merge records each before-image against the target it belongs to" {
  # The cycle's restore index is written from the path the transaction publishes, so a
  # later --restore-agents rebuilds each file where the merge held it instead of where
  # the agents/ convention guesses.
  seed_file "${INSTALL}" "agents/dev-a.md" "${GOAL_LOCAL}"
  seed_base_store "dev-a.md" "${GOAL_BASE}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${GOAL_RELEASE}"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"

  run_update
  [ "$status" -eq 0 ] || return 1
  local index
  index="$(printf '%s\n' "${INSTALL}/agents-bak/"*"_update-1.0.0_"*"/restore-index.tsv" | head -1)"
  [[ -f "${index}" ]] || return 1
  grep -qF "$(printf 'dev-a.md.bak\tagents/dev-a.md')" "${index}" || return 1
}

@test "T19: a failed per-file transaction summarizes as rolled-back/unapplied" {
  # A run whose single agent transaction fails (read-only target → the apply cp
  # cannot write → GIT_TXN_APPLY_FAIL) must reach the rolled-back summary branch
  # rather than reporting the merge as applied.
  seed_file "${INSTALL}" "agents/dev-a.md" "${GOAL_LOCAL}"
  seed_base_store "dev-a.md" "${GOAL_BASE}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${GOAL_RELEASE}"
  write_manifest "${WORK}/manifest.json" "agents/dev-a.md"
  chmod a-w "${INSTALL}/agents/dev-a.md" # plan/diff still read it; the apply cp loud-fails

  run_update
  [ "$status" -eq 0 ] # the agent merge stays best-effort / non-fatal
  [[ "$output" == *"rolled-back or unapplied file(s)"* ]]
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == "${GOAL_LOCAL}" ]] # untouched
}

# P3-T2: headless / web-triggered orchestration
#
# These pin the P3 headless layer added ON TOP of the E3 interactive flow:
#   * core.update_job DB status tracking (in-progress → heartbeat → completed/failed)
#     via the ATRIUM_UPDATE_PSQL seam — a mock psql that logs argv+SQL and returns a
#     RETURNING id, so NO live Postgres is touched
#   * single-active enforcement (partial unique index violation → loud-fail exit 8)
#   * the DB heartbeat on a long-stage tick
#   * the EXIT-trap in-progress→failed marking (abort/crash recovery) + WHERE-guarded
#     terminal writes (a stale-swept row is never resurrected)
#   * install-parity post-step (mock npm build + launchctl kickstart/bootstrap probe)
#   * the decoupled one-shot launchd plist render
#   * the claude -p precondition (resolve ok / unresolvable → exit 7 / plist PATH miss)
#   * agents-bak restore mode (--restore-agents) + 14-day retention prune
#
# All external effects are seamed to mocks (ATRIUM_UPDATE_PSQL / _NPM / _LAUNCHCTL /
# _CLAUDE_BIN / _MONITOR_DIR / _RENDER_*): no real build, launchctl, claude, or DB.

# A mock psql: logs "$*" + the stdin SQL to $PSQL_LOG, returns a fake RETURNING id,
# and (when $PSQL_FAIL=unique|dberr) simulates a unique-violation / connection error.
write_mock_psql() {
  cat >"$1" <<'MOCK'
#!/usr/bin/env bash
sql="$(cat)"
{ printf 'ARGS:%s\n' "$*"; printf 'SQL:%s\n' "${sql}"; } >>"${PSQL_LOG:-/dev/null}"
case "${PSQL_FAIL:-}" in
  unique) printf 'ERROR: duplicate key value violates unique constraint "update_job_single_active_uniq"\n' >&2; exit 1 ;;
  dberr) printf 'ERROR: could not connect to server\n' >&2; exit 2 ;;
esac
[[ "${sql}" == *"RETURNING id"* ]] && printf '42\n'
exit 0
MOCK
  chmod +x "$1"
}

# A mock npm: logs "$*" to $NPM_LOG and exits $NPM_RC_<sub> for its subcommand (`ci`, or
# the script name after `run`), else $NPM_RC (default 0). NPM_BUILD_EMIT=1 makes `run build`
# rewrite dist/server/app.js before its exit, the way tsc emits even on a type error.
# STDIN_LOG set → appends "<sub> stdin=open|closed": open when a line could be read from stdin.
write_mock_npm() {
  cat >"$1" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${NPM_LOG:-/dev/null}"
sub="$1"
[[ "$1" == run ]] && sub="$2"
if [[ -n "${STDIN_LOG:-}" ]]; then
  stdin=closed
  IFS= read -r -t 1 _ && stdin=open
  printf '%s stdin=%s\n' "${sub}" "${stdin}" >>"${STDIN_LOG}"
fi
if [[ "${sub}" == build && -n "${NPM_BUILD_EMIT:-}" ]]; then
  mkdir -p dist/server && printf 'rebuilt\n' >dist/server/app.js
fi
rc_var="NPM_RC_${sub}"
exit "${!rc_var:-${NPM_RC:-0}}"
MOCK
  chmod +x "$1"
}

# A mock prisma CLI: logs "prisma $*" to $PRISMA_LOG, exits $PRISMA_RC_<subcommand> (default 0).
# STDIN_LOG set → appends "prisma <subcommand> stdin=open|closed", as the mock npm does.
write_mock_prisma() {
  cat >"$1" <<'MOCK'
#!/usr/bin/env bash
printf 'prisma %s\n' "$*" >>"${PRISMA_LOG:-/dev/null}"
if [[ -n "${STDIN_LOG:-}" ]]; then
  stdin=closed
  IFS= read -r -t 1 _ && stdin=open
  printf 'prisma %s stdin=%s\n' "$1" "${stdin}" >>"${STDIN_LOG}"
fi
rc_var="PRISMA_RC_$1"
exit "${!rc_var:-0}"
MOCK
  chmod +x "$1"
}

# A mock launchctl: logs "$*" to $LAUNCHCTL_LOG. `print` returns 0 when
# $LAUNCHCTL_LOADED=1 (loaded) else non-zero — driving the kickstart-vs-bootstrap probe.
write_mock_launchctl() {
  cat >"$1" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${LAUNCHCTL_LOG:-/dev/null}"
if [[ "$1" == "print" ]]; then
  [[ "${LAUNCHCTL_LOADED:-1}" == "1" ]] && exit 0 || exit 1
fi
exit 0
MOCK
  chmod +x "$1"
}

# A mock claude binary — presence + executability is all the precondition checks.
write_mock_claude() {
  cat >"$1" <<'MOCK'
#!/usr/bin/env bash
exit 0
MOCK
  chmod +x "$1"
}

# A minimal, plutil-parseable launchd plist whose EnvironmentVariables.PATH = $2.
write_plist_path() {
  cat >"$1" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>$2</string>
	</dict>
</dict>
</plist>
PLIST
}

@test "P3 headless: update_job transitions in-progress INSERT → heartbeat → completed (psql seam)" {
  write_mock_psql "${WORK}/psql"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export PSQL_LOG="'"${WORK}"'/psql.log"
    export ATRIUM_UPDATE_PSQL="'"${WORK}"'/psql"
    _update_headless=1
    update_job_begin
    echo "ID=${_update_job_id}"
    update_job_heartbeat
    update_job_complete
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"ID=42"* ]] # RETURNING id captured from the INSERT
  grep -q "INSERT INTO core.update_job" "${WORK}/psql.log"
  grep -q "status = 'completed'" "${WORK}/psql.log"
  grep -q "heartbeat_at = now()" "${WORK}/psql.log"
  # heartbeat + completion are WHERE-guarded on the in-progress row
  grep -q "status = 'in-progress'" "${WORK}/psql.log"
}

@test "P3 headless: update_job_fail records status='failed' + failure_reason (WHERE-guarded)" {
  write_mock_psql "${WORK}/psql"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export PSQL_LOG="'"${WORK}"'/psql.log"
    export ATRIUM_UPDATE_PSQL="'"${WORK}"'/psql"
    _update_headless=1
    _update_job_id=42
    update_job_fail "boom reason"
  '
  [ "$status" -eq 0 ]
  grep -q "status = 'failed'" "${WORK}/psql.log"
  grep -q "failure_reason = :'fr'" "${WORK}/psql.log" # bound, not concatenated (injection-safe)
  grep -q "fr=boom reason" "${WORK}/psql.log"         # the reason rides a psql -v bind
  grep -q "status = 'in-progress'" "${WORK}/psql.log" # WHERE-guard (never clobber a swept row)
}

@test "P3 headless: a 2nd concurrent in-progress INSERT (partial unique index violation) loud-fails exit 8" {
  write_mock_psql "${WORK}/psql"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export ATRIUM_UPDATE_PSQL="'"${WORK}"'/psql"
    export PSQL_FAIL=unique
    _update_headless=1
    update_job_begin
  '
  [ "$status" -eq 8 ] # single-active DB guard → named exit 8
  [[ "$output" == *"another update is already in-progress"* ]]
}

@test "headless: a unique-violation error past one pipe buffer still loud-fails exit 8" {
  # the violation first, then ~1 MB of detail: an early-exit match leaves its writer mid-write
  cat >"${WORK}/psql" <<'MOCK'
#!/usr/bin/env bash
cat >/dev/null
printf 'ERROR: duplicate key value violates unique constraint "update_job_single_active_uniq"\n' >&2
awk 'BEGIN { for (i = 0; i < 60000; i++) print "DETAIL: conflicting in-progress row " i }' >&2
exit 1
MOCK
  chmod +x "${WORK}/psql"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export ATRIUM_UPDATE_PSQL="'"${WORK}"'/psql"
    _update_headless=1
    update_job_begin
  '
  [[ "${status}" -eq 8 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"another update is already in-progress"* ]] || {
    echo "${output}"
    return 1
  }
}

@test "P3 headless: ATRIUM_UPDATE_JOB_ID adopts the route-created row (no INSERT, heartbeat only)" {
  write_mock_psql "${WORK}/psql"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export PSQL_LOG="'"${WORK}"'/psql.log"
    export ATRIUM_UPDATE_PSQL="'"${WORK}"'/psql"
    export ATRIUM_UPDATE_JOB_ID=777
    _update_headless=1
    update_job_begin
    echo "ID=${_update_job_id}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"ID=777"* ]]                                          # adopted the pre-created row id
  ! grep -q "INSERT INTO core.update_job" "${WORK}/psql.log" || return 1 # adopted, never re-INSERTed
  grep -q "heartbeat_at = now()" "${WORK}/psql.log"                      # heartbeated the adopted row
}

@test "P3: ATRIUM_UPDATE_DB=off (and interactive mode) performs ZERO psql calls" {
  write_mock_psql "${WORK}/psql"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export PSQL_LOG="'"${WORK}"'/psql.log"
    export ATRIUM_UPDATE_PSQL="'"${WORK}"'/psql"
    export ATRIUM_UPDATE_DB=off
    _update_headless=1
    update_job_begin; update_job_heartbeat; update_job_complete
    _update_headless=0
    update_job_begin # interactive path never touches the DB
  '
  [ "$status" -eq 0 ]
  [[ ! -s "${WORK}/psql.log" ]] # no psql process was ever invoked
}

@test "P3 headless: update_heartbeat fires the DB heartbeat at a long-stage boundary" {
  write_mock_psql "${WORK}/psql"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export PSQL_LOG="'"${WORK}"'/psql.log"
    export ATRIUM_UPDATE_PSQL="'"${WORK}"'/psql"
    _update_headless=1
    update_serialize_begin
    _update_job_id=42
    update_heartbeat
    update_cleanup
  '
  [ "$status" -eq 0 ]
  grep -q "heartbeat_at = now()" "${WORK}/psql.log"
}

@test "P3 headless: the merge-span ticker heartbeats on a timer and outlives no run" {
  # Stage boundaries cannot cover the merge span: one contested gap can spend more than
  # the stale cutoff, and a row frozen past it is reclaimed under a LIVE updater. The
  # interval is compressed here; what is pinned is that the timer ticks more than once
  # without a stage boundary, and that the stop leaves no ticker behind.
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    update_job_heartbeat() { printf "tick\n" >>"'"${WORK}"'/ticks"; }
    _update_headless=1
    _UPDATE_TICKER_INTERVAL=1
    update_ticker_start
    ticker_pid="${_update_ticker_pid}"
    [[ -n "${ticker_pid}" ]] || exit 3
    sleep 3
    update_ticker_stop
    [[ -z "${_update_ticker_pid}" ]] || exit 4
    kill -0 "${ticker_pid}" 2>/dev/null && exit 5
    update_ticker_stop  # idempotent: a second stop is a clean no-op
  '
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [[ "$(grep -c . "${WORK}/ticks")" -ge 2 ]] || return 1

  # "outlives no run", GATED — the half the pid probe above cannot see. The interval
  # sleep is a GRANDCHILD of this shell, so a stop that signals only the subshell pid
  # leaves it orphaned onto init for the REST of the interval, still holding the run's
  # stdout. bats captures `run` through a command substitution, which cannot return
  # until every holder of that pipe closes it, so a survivor turns a finished test into
  # an interval-long block — 300s at the production interval, past the CI per-file
  # timeout. The fractional interval only separates this sleep from the OTHER intervals
  # in the suite files running concurrently; pgrep -xf matches a command line, so any
  # foreign `sleep 13.7` — a second concurrent run, another worktree, a stale orphan —
  # satisfies the poll and fails the gate at exit 6. --no-parallelize-within-files
  # bounds in-run self-collision only.
  local t0 t1
  t0="$(date +%s)"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    _update_headless=1
    _UPDATE_TICKER_INTERVAL=13.7
    update_ticker_start
    [[ -n "${_update_ticker_pid}" ]] || exit 3
    sleep 1 # let the ticker reach its interval sleep — stopping it before the fork proves nothing
    update_ticker_stop
    command -v pgrep >/dev/null 2>&1 || exit 0
    # Bounded poll to zero. The wait bounds a REGRESSION, it does not grant the stop
    # time to finish: a stop that has returned owes no further teardown.
    waited=0
    while pgrep -xf "sleep 13.7" >/dev/null 2>&1; do
      [[ "${waited}" -lt 30 ]] || exit 6
      sleep 0.1
      waited=$((waited + 1))
    done
  '
  t1="$(date +%s)"
  [ "$status" -eq 0 ] || { echo "survivor gate: status=${status} ${output}"; return 1; }
  # The capture itself is the second, pgrep-free reading of the same property: it
  # closes only once no descendant holds the pipe, so it must come back far inside
  # the 13.7s interval it would otherwise have to sit out.
  [[ "$((t1 - t0))" -lt 5 ]] || { echo "capture blocked $((t1 - t0))s — a ticker descendant outlived the stop"; return 1; }
}

@test "P3 headless: the interactive path starts no ticker" {
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    _update_headless=0
    update_ticker_start
    [[ -z "${_update_ticker_pid}" ]] || exit 3
  '
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
}

@test "an interrupted run dies of its signal instead of walking on over torn-down state" {
  # A handler that merely RETURNS resumes the script at the next statement — with the
  # lock released, the workdir deleted and the row already marked failed. The re-raise is
  # what makes the process die of the signal, so the parent reads 128+signum, and the
  # disarm is what keeps the cleanup to exactly one run.
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    update_cleanup() { printf "cleaned\n" >>"'"${WORK}"'/signal.log"; }
    trap update_cleanup EXIT
    trap "update_on_signal TERM 15" TERM
    kill -s TERM $$
    printf "CONTINUED\n" >>"'"${WORK}"'/signal.log"
  '
  [ "$status" -eq 143 ] || { echo "status=${status} $output"; return 1; }
  [[ "$(grep -c . "${WORK}/signal.log")" -eq 1 ]] || return 1
  grep -q "cleaned" "${WORK}/signal.log" || return 1
  ! grep -q "CONTINUED" "${WORK}/signal.log" || return 1
}

@test "P3 headless: the EXIT trap marks an unfinalized in-progress row 'failed' (abort/crash recovery)" {
  # A headless run that dies mid-flight (update_die, a declined gate, a crash caught by
  # the trap) leaves an in-progress row → update_cleanup marks it 'failed' with the exit
  # code so the P3-T3 stale sweep + the web UI never see a phantom-active job.
  write_mock_psql "${WORK}/psql"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export PSQL_LOG="'"${WORK}"'/psql.log"
    export ATRIUM_UPDATE_PSQL="'"${WORK}"'/psql"
    _update_headless=1
    _update_job_id=42
    _update_job_final=0 # not yet completed → the trap must fail it
    update_cleanup      # simulates the EXIT trap firing on an abnormal exit
  '
  [ "$status" -eq 0 ]
  grep -q "status = 'failed'" "${WORK}/psql.log"
  grep -q "fr=aborted (exit=" "${WORK}/psql.log" # failure_reason carries the exit code
}

@test "headless: a stop ahead of the release download leaves one job row, closed failed" {
  # The release seam names an absent manifest, so a run that walks past its stop ends there
  # and reaches no network.
  local row label path_dirs lib_dir lock tool
  local -a rows=(
    "a required tool is missing|${WORK}/bin|${REAL_LIB_ROOT}/scripts/lib|"
    "the libraries do not load|${PATH}|${WORK}/no-libs|"
    "another writer holds the apply lock|${PATH}|${REAL_LIB_ROOT}/scripts/lib|held"
  )
  write_mock_psql "${WORK}/psql"
  mkdir -p "${WORK}/bin"
  for tool in bash cat awk dirname; do
    ln -s "$(command -v "${tool}")" "${WORK}/bin/${tool}"
  done
  for row in "${rows[@]}"; do
    IFS='|' read -r label path_dirs lib_dir lock <<<"${row}"
    : >"${WORK}/psql.log"
    [[ -z "${lock}" ]] || mkdir -p "${STATE}/daemon-reports/.apply-lock"
    run env \
      PATH="${path_dirs}" \
      GA_ROOT="${INSTALL}" \
      AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
      ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
      ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
      ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/absent-manifest.json" \
      ATRIUM_UPDATE_LIB_DIR="${lib_dir}" \
      ATRIUM_UPDATE_PSQL="${WORK}/psql" \
      PSQL_LOG="${WORK}/psql.log" \
      bash "${SKILL}" --headless
    [[ "${status}" -eq 1 && "${output}" != *"test seam"* ]] || {
      echo "${label}: status ${status}: ${output}"
      return 1
    }
    [[ "$(grep -c "INSERT INTO core.update_job" "${WORK}/psql.log")" -eq 1 ]] \
      && [[ "$(grep -c "SET status = 'failed'" "${WORK}/psql.log")" -eq 1 ]] \
      && grep -qF -- "-v id=42 -v fr=aborted (exit=1)" "${WORK}/psql.log" || {
      echo "${label}: no single failed row: ${output}"
      cat "${WORK}/psql.log"
      return 1
    }
  done
}

@test "P3 headless: terminal writes are WHERE-guarded (a stale-swept row is never resurrected)" {
  # complete + fail both carry `WHERE ... status = 'in-progress'`, so a P3-T3 stale
  # sweep that already flipped the row to 'failed' can never be clobbered back by a
  # late terminal write from the (crashed) running process.
  write_mock_psql "${WORK}/psql"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export PSQL_LOG="'"${WORK}"'/psql.log"
    export ATRIUM_UPDATE_PSQL="'"${WORK}"'/psql"
    _update_headless=1
    _update_job_id=42
    update_job_complete
    _update_job_final=0
    update_job_fail "late"
  '
  [ "$status" -eq 0 ]
  run grep -c "AND status = 'in-progress'" "${WORK}/psql.log"
  [ "$output" -ge 2 ] # both terminal writes name the in-progress guard
}

@test "P3 headless: a confirmed apply drives in-progress→completed and runs the install-parity post-step" {
  # Full headless success e2e with every external effect seamed to a mock: psql (DB
  # tracking), claude (precondition), npm (monitor rebuild), launchctl (launchd refresh).
  # No real build/restart/claude/DB is touched; the monitor stays live.
  local claude="${WORK}/claude"
  write_mock_claude "${claude}"
  write_mock_psql "${WORK}/psql"
  write_mock_npm "${WORK}/npm"
  write_mock_launchctl "${WORK}/launchctl"
  mkdir -p "${WORK}/monitor" # a monitor dir so the build step runs
  seed_log_dir_lib
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_PSQL="${WORK}/psql" \
    PSQL_LOG="${WORK}/psql.log" \
    ATRIUM_UPDATE_CLAUDE_BIN="${claude}" \
    ATRIUM_UPDATE_MONITOR_PLIST="${WORK}/nonexistent-monitor.plist" \
    ATRIUM_UPDATE_ONESHOT_PLIST="${WORK}/oneshot.plist" \
    ATRIUM_UPDATE_MONITOR_DIR="${WORK}/monitor" \
    ATRIUM_UPDATE_NPM="${WORK}/npm" \
    NPM_LOG="${WORK}/npm.log" \
    ATRIUM_UPDATE_LAUNCHCTL="${WORK}/launchctl" \
    LAUNCHCTL_LOG="${WORK}/launchctl.log" \
    LAUNCHCTL_LOADED=1 \
    ATRIUM_UPDATE_RENDER_LAUNCHD="${WORK}/nonexistent-render-launchd.sh" \
    ATRIUM_UPDATE_RENDER_MONITOR_ENV="${WORK}/nonexistent-render-env.sh" \
    bash "${SKILL}" --headless

  [ "$status" -eq 0 ]
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "new content" ]]       # applied
  grep -q "INSERT INTO core.update_job" "${WORK}/psql.log"           # opened in-progress
  grep -q "status = 'completed'" "${WORK}/psql.log"                  # closed completed
  grep -q "run build" "${WORK}/npm.log"                              # monitor rebuilt (npm run build)
  grep -q "kickstart -k" "${WORK}/launchctl.log"                     # loaded → kickstart -k
  [[ -f "${WORK}/oneshot.plist" ]]                                   # one-shot plist rendered
  grep -q "com.glass-atrium.update-oneshot" "${WORK}/oneshot.plist"  # correct decoupled label
}

@test "P3: install-parity post-step is idempotent (loaded→kickstart -k, unloaded→bootstrap; mock npm/launchctl)" {
  write_mock_npm "${WORK}/npm"
  write_mock_launchctl "${WORK}/launchctl"
  mkdir -p "${WORK}/monitor"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export NPM_LOG="'"${WORK}"'/npm.log" LAUNCHCTL_LOG="'"${WORK}"'/lc.log"
    export ATRIUM_UPDATE_NPM="'"${WORK}"'/npm" ATRIUM_UPDATE_LAUNCHCTL="'"${WORK}"'/launchctl"
    export ATRIUM_UPDATE_MONITOR_DIR="'"${WORK}"'/monitor"
    export ATRIUM_UPDATE_MONITOR_PLIST="'"${WORK}"'/mon.plist"
    # loaded: the print probe returns 0 → kickstart -k, run twice (idempotent verb)
    export LAUNCHCTL_LOADED=1
    update_build_monitor && echo "BUILD_OK"
    update_refresh_monitor_launchd
    update_refresh_monitor_launchd
    # unloaded: the print probe returns non-zero → bootstrap (kickstart -k is
    # non-idempotent when unloaded, so the probe picks the correct verb)
    export LAUNCHCTL_LOADED=0
    update_refresh_monitor_launchd
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"BUILD_OK"* ]]
  grep -q "run build" "${WORK}/npm.log"                            # build ran through the npm seam
  [[ "$(grep -c 'kickstart -k' "${WORK}/lc.log")" -eq 2 ]]         # loaded → kickstart -k, both times
  grep -q "bootstrap" "${WORK}/lc.log"                            # unloaded → bootstrap
}

# CLI (non-headless) apply of the release files "$@", npm + prisma + launchctl seamed, both
# CLIs logging in call order to ${WORK}/calls.log. NPM_RC_<sub> / PRISMA_RC_<sub> pick a
# sub-step's exit. The install's monitor dir exists in every case, so a build skipped for
# an absent dir can never pass for a build the apply set did not ask for. The updater's
# stdin is $CLI_STDIN (default /dev/null), and STDIN_LOG passes through to both mocks.
run_cli_apply() {
  local rel
  write_mock_npm "${WORK}/npm"
  write_mock_prisma "${WORK}/prisma"
  write_mock_launchctl "${WORK}/launchctl"
  mkdir -p "${INSTALL}/monitor"
  for rel in "$@"; do
    seed_file "${INSTALL}" "${rel}" "old"
    seed_file "${NEWSRC}" "${rel}" "new content"
  done
  write_manifest "${WORK}/manifest.json" "$@"
  run env -u GA_SKIP_DB_SETUP -u DATABASE_URL -u ATRIUM_UPDATE_DB_NAME \
    GA_SKIP_DB_SETUP="${CLI_SKIP_DB_SETUP:-}" \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_BACKFILL_PY="${WORK}/absent-backfill.py" \
    ATRIUM_UPDATE_NPM="${WORK}/npm" \
    NPM_LOG="${WORK}/calls.log" \
    NPM_RC_ci="${NPM_RC_ci:-}" \
    NPM_RC_typecheck="${NPM_RC_typecheck:-}" \
    NPM_RC_build="${NPM_RC_build:-}" \
    NPM_BUILD_EMIT="${NPM_BUILD_EMIT:-}" \
    ATRIUM_UPDATE_PRISMA="${WORK}/prisma" \
    PRISMA_LOG="${WORK}/calls.log" \
    PRISMA_RC_generate="${PRISMA_RC_generate:-}" \
    PRISMA_RC_migrate="${PRISMA_RC_migrate:-}" \
    ATRIUM_UPDATE_LAUNCHCTL="${WORK}/launchctl" \
    LAUNCHCTL_LOG="${WORK}/launchctl.log" \
    STDIN_LOG="${STDIN_LOG:-}" \
    bash "${SKILL}" <"${CLI_STDIN:-/dev/null}"
}

# The call log with the npm ci flags folded to a bare `ci`, so a row states the call order.
# Sets CALLS rather than printing, so an assertion reads it without a masked substitution.
read_calls() {
  CALLS="$(sed 's/^ci .*/ci/' "${WORK}/calls.log" | tr '\n' ' ')"
}

@test "CLI apply touching monitor/ rebuilds the monitor and names the restart it does not do" {
  run_cli_apply "monitor/src/server/app.ts"

  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(<"${INSTALL}/monitor/src/server/app.ts")" == "new content" ]] || return 1
  read_calls
  [[ "${CALLS}" == "run typecheck run build " ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"restart the monitor to load a server-side change"* ]] || { echo "${output}"; return 1; }
  [[ ! -e "${WORK}/launchctl.log" ]] || { echo "CLI apply reached launchd"; return 1; }
}

@test "CLI apply whose monitor typecheck fails exits 9 with the files applied and the old dist untouched" {
  mkdir -p "${INSTALL}/monitor/dist/server"
  printf 'compiled before the update\n' >"${INSTALL}/monitor/dist/server/app.js"
  NPM_RC_typecheck=1 NPM_RC_build=1 NPM_BUILD_EMIT=1 run_cli_apply "monitor/src/server/app.ts"

  [[ "${status}" -eq 9 ]] || { echo "${output}"; return 1; }
  [[ "$(<"${INSTALL}/monitor/src/server/app.ts")" == "new content" ]] || return 1
  [[ "$(<"${INSTALL}/monitor/dist/server/app.js")" == "compiled before the update" ]] || { echo "dist rewritten"; return 1; }
  read_calls
  [[ "${CALLS}" == "run typecheck " ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"monitor build failed"*"npm run build"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *"restart the monitor to load a server-side change"* ]] || { echo "${output}"; return 1; }
}

@test "CLI apply whose monitor build fails after a passing typecheck exits 9" {
  NPM_RC_build=1 run_cli_apply "monitor/public/src/ui.jsx"

  [[ "${status}" -eq 9 ]] || { echo "${output}"; return 1; }
  [[ "$(<"${INSTALL}/monitor/public/src/ui.jsx")" == "new content" ]] || return 1
  read_calls
  [[ "${CALLS}" == "run typecheck run build " ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *"update complete"* ]] || { echo "${output}"; return 1; }
}

@test "an exit-9 recovery names the dependency install exactly when the monitor's node_modules are absent" {
  local row label state want_install client_dir modules="${INSTALL}/monitor/node_modules"
  local -a rows=(
    "dependencies never installed|absent|1"
    "dependencies installed|present|0"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label state want_install <<<"${row}"
    if ga_guard_path "${modules}"; then rm -rf -- "${modules:?}"; fi
    if [[ "${state}" == present ]]; then
      client_dir="$(get_schema_client_dir "${INSTALL}/monitor")"
      mkdir -p "${modules}/.bin" "${client_dir}"
      printf '#!/bin/sh\n' | tee "${modules}/.bin/tsc" >"${modules}/.bin/prisma"
      chmod +x "${modules}/.bin/tsc" "${modules}/.bin/prisma"
    fi
    NPM_RC_typecheck=1 run_cli_apply "monitor/src/server/app.ts"
    [[ "${status}" -eq 9 ]] || { echo "${label}: ${output}"; return 1; }
    if [[ "${want_install}" -eq 1 ]]; then
      [[ "${output}" == *"node_modules absent"*"glass-atrium db-setup"*"npm run build"* ]] || { echo "${label}: ${output}"; return 1; }
    else
      [[ "${output}" != *"glass-atrium db-setup"* ]] || { echo "${label}: ${output}"; return 1; }
    fi
  done
}

@test "CLI apply re-resolves the config binaries, then re-renders the launchd plists and the monitor env, without restarting anything" {
  local render
  for render in env launchd; do
    printf '#!/usr/bin/env bash\nprintf "render-%s\\n" >>"%s"\n' "${render}" "${WORK}/renders.log" >"${WORK}/render-${render}.sh"
    chmod +x "${WORK}/render-${render}.sh"
  done
  # the applied install's launcher, listing the subcommand in its usage; only its repair-config-binaries call belongs to this ordering
  printf '#!/usr/bin/env bash\n[[ "$1" != --help ]] || echo "  glass-atrium repair-config-binaries"\n[[ "$1" != repair-config-binaries ]] || printf "repair-config-binaries\\n" >>"%s"\n' "${WORK}/renders.log" >"${INSTALL}/glass-atrium"
  chmod +x "${INSTALL}/glass-atrium"
  export ATRIUM_UPDATE_RENDER_MONITOR_ENV="${WORK}/render-env.sh" ATRIUM_UPDATE_RENDER_LAUNCHD="${WORK}/render-launchd.sh"
  export ATRIUM_UPDATE_ONESHOT_PLIST="${WORK}/oneshot.plist"
  run_cli_apply "scripts/tool.sh"

  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(<"${WORK}/renders.log")" == $'repair-config-binaries\nrender-launchd\nrender-env' ]] || { echo "${output}"; cat "${WORK}/renders.log"; return 1; }
  [[ ! -e "${WORK}/launchctl.log" ]] || { echo "CLI apply reached launchd"; return 1; }
}

@test "the update moves only a Cellar binary path of an existing config, names the move in its log, and WARNs on a failed repair" {
  [[ -f "${GA}/glass-atrium" ]] || skip "real glass-atrium launcher not found"
  cp "${GA}/glass-atrium" "${INSTALL}/glass-atrium"
  chmod +x "${INSTALL}/glass-atrium"
  mkdir -p "${INSTALL}/scripts"
  ln -s "${GA}/lib" "${INSTALL}/lib"
  ln -s "${GA}/hooks" "${INSTALL}/hooks"
  ln -s "${GA}/scripts/lib" "${INSTALL}/scripts/lib"
  # the template a re-render would copy over the hand-tuned values below
  ln -s "${GA}/config.toml.example" "${INSTALL}/config.toml.example"
  local cellar="${WORK}/brew/Cellar/node@22/22.11.0/bin/node" opt="${WORK}/brew/opt/node@22/bin/node" claude="${WORK}/bin/claude"
  mkdir -p "$(dirname -- "${cellar}")" "${WORK}/brew/opt" "${WORK}/bin"
  printf '#!/bin/sh\n' | tee "${cellar}" >"${claude}"
  chmod +x "${cellar}" "${claude}"
  ln -s ../Cellar/node@22/22.11.0 "${WORK}/brew/opt/node@22"
  printf '#!/usr/bin/env bash\n' >"${WORK}/render-noop.sh"
  chmod +x "${WORK}/render-noop.sh"
  # a ${HOME} token in a comment, and values no template carries
  # shellcheck disable=SC2016
  local before
  before="$(printf '# hand note: the old tree lived under ${HOME}/old-atrium\n[paths]\nnode_bin = "%s"\nclaude_bin = "%s"\nmonitor_docs_html_root = "%s/docs"\n\n[remote_access]\nenabled = true\nport = 17001\n' \
    "${cellar}" "${claude}" "${WORK}")"
  printf '%s\n' "${before}" >"${INSTALL}/config.toml"

  run --separate-stderr bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export HOME="'"${WORK}"'" PATH="'"${WORK}"'/bin:/usr/bin:/bin"
    export ATRIUM_UPDATE_RENDER_MONITOR_ENV="'"${WORK}"'/render-noop.sh" ATRIUM_UPDATE_RENDER_LAUNCHD="'"${WORK}"'/render-noop.sh"
    export ATRIUM_UPDATE_ONESHOT_PLIST="'"${WORK}"'/oneshot.plist"
    update_render_parity
  '
  [[ "${status}" -eq 0 ]] || {
    echo "${output} ${stderr}"
    return 1
  }
  local want="${before//"${cellar}"/${opt}}"
  [[ "$(<"${INSTALL}/config.toml")" == "${want}" ]] || {
    diff <(printf '%s\n' "${want}") "${INSTALL}/config.toml"
    return 1
  }
  [[ "${stderr}" == *"node_bin ${cellar} -> ${opt}"* && "${stderr}" != *"claude_bin "*" -> "* ]] || {
    echo "${stderr}"
    return 1
  }

  printf '#!/usr/bin/env bash\n[[ "$1" != --help ]] || { echo "  glass-atrium repair-config-binaries"; exit 0; }\nprintf "FATAL: config unreadable\\n" >&2\nexit 1\n' >"${INSTALL}/glass-atrium"
  run --separate-stderr bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export ATRIUM_UPDATE_RENDER_MONITOR_ENV="'"${WORK}"'/render-noop.sh" ATRIUM_UPDATE_RENDER_LAUNCHD="'"${WORK}"'/render-noop.sh"
    export ATRIUM_UPDATE_ONESHOT_PLIST="'"${WORK}"'/oneshot.plist"
    update_render_parity
  '
  [[ "${status}" -eq 0 && "${stderr}" == *"FATAL: config unreadable"*"WARN: "*"[paths] binaries not re-resolved"* ]] || {
    echo "status ${status}: ${stderr}"
    return 1
  }
}

@test "the update leaves the config binaries to a launcher without the repair subcommand, with a note rather than a failed-repair WARN, and still renders" {
  local render
  for render in env launchd; do
    printf '#!/usr/bin/env bash\nprintf "render-%s\\n" >>"%s"\n' "${render}" "${WORK}/renders.log" >"${WORK}/render-${render}.sh"
    chmod +x "${WORK}/render-${render}.sh"
  done
  # a launcher older than repair-config-binaries: its usage omits it and its passthrough refuses it as unknown
  cat >"${INSTALL}/glass-atrium" <<'STUB'
#!/usr/bin/env bash
if [[ "$1" == --help ]]; then
  printf '  glass-atrium reload-launchd  re-render the launchd jobs and reload them\n'
  exit 0
fi
printf 'glass-atrium: unknown internal subcommand: %s\n' "$1" >&2
exit 2
STUB
  chmod +x "${INSTALL}/glass-atrium"
  seed_log_dir_lib
  run --separate-stderr bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export ATRIUM_UPDATE_RENDER_MONITOR_ENV="'"${WORK}"'/render-env.sh" ATRIUM_UPDATE_RENDER_LAUNCHD="'"${WORK}"'/render-launchd.sh"
    export ATRIUM_UPDATE_ONESHOT_PLIST="'"${WORK}"'/oneshot.plist"
    update_render_parity
  '
  [[ "${status}" -eq 0 ]] || {
    echo "status ${status}: ${stderr}"
    return 1
  }
  [[ "${stderr}" == *"has no repair-config-binaries subcommand"* && "${stderr}" != *"WARN: "* && "${stderr}" != *"unknown internal subcommand"* ]] || {
    echo "${stderr}"
    return 1
  }
  [[ "$(<"${WORK}/renders.log")" == $'render-launchd\nrender-env' ]] || {
    cat "${WORK}/renders.log"
    return 1
  }
}

@test "CLI apply reissues a due remote leaf only while remote access is on" {
  local row label enabled want key_dir="${INSTALL}/monitor/data/remote-access"
  local -a rows=(
    "access on|true|${key_dir}"
    "access off|false|"
  )
  printf '#!/usr/bin/env bash\n' >"${WORK}/render-noop.sh"
  chmod +x "${WORK}/render-noop.sh"
  export ATRIUM_UPDATE_RENDER_MONITOR_ENV="${WORK}/render-noop.sh" ATRIUM_UPDATE_RENDER_LAUNCHD="${WORK}/render-noop.sh"
  export ATRIUM_UPDATE_ONESHOT_PLIST="${WORK}/oneshot.plist"
  # the real key-dir and due rules; a CA key with no leaf is due → only the signing is stubbed
  # shellcheck source-path=SCRIPTDIR source=../../lib/ga-remote.sh
  source "${GA}/lib/ga-remote.sh"
  ga_remote_issue_leaf() { printf '%s\n' "$1" >>"${LEAF_LOG}"; }
  export -f ga_remote_get_key_dir ga_remote_is_leaf_due ga_remote_issue_leaf
  export LEAF_LOG="${WORK}/leaf.log"
  mkdir -p "${key_dir}"
  : >"${key_dir}/ca.key"
  for row in "${rows[@]}"; do
    IFS='|' read -r label enabled want <<<"${row}"
    printf '[remote_access]\nenabled = %s\n' "${enabled}" >"${INSTALL}/config.toml"
    : >"${LEAF_LOG}"
    run_cli_apply "scripts/tool.sh"
    [[ "${status}" -eq 0 ]] || { echo "${label}: ${output}"; return 1; }
    [[ "$(<"${LEAF_LOG}")" == "${want}" ]] || { echo "${label}: reissued '$(<"${LEAF_LOG}")'"; return 1; }
  done
}

@test "CLI apply that touches no monitor/ path never reaches the monitor build" {
  run_cli_apply "scripts/tool.sh"

  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(<"${INSTALL}/scripts/tool.sh")" == "new content" ]] || return 1
  [[ ! -e "${WORK}/calls.log" ]] || { echo "${output}"; return 1; }
}

@test "the dependency step installs on a dependency-manifest change and regenerates on a schema change, before migrate and build" {
  local row label rel want
  local -a rows=(
    "lockfile|monitor/package-lock.json|ci prisma generate prisma migrate deploy run typecheck run build "
    "package manifest|monitor/package.json|ci prisma generate prisma migrate deploy run typecheck run build "
    "prisma schema|monitor/prisma/schema.prisma|prisma generate prisma migrate deploy run typecheck run build "
    "prisma config|monitor/prisma.config.ts|prisma generate prisma migrate deploy run typecheck run build "
    "server source only|monitor/src/server/app.ts|prisma migrate deploy run typecheck run build "
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label rel want <<<"${row}"
    : >"${WORK}/calls.log"
    mkdir -p "${INSTALL}/monitor/prisma/migrations/20260101000000_probe"
    run_cli_apply "${rel}"
    [[ "${status}" -eq 0 ]] || { echo "${label}: ${output}"; return 1; }
    read_calls
    [[ "${CALLS}" == "${want}" ]] || { echo "${label}: got '${CALLS}'"; return 1; }
  done
}

# Generated-client dir under $1 (a monitor dir), from the release schema's generator `output`
# → a heal row seeded here fails when update_get_monitor_heal checks another path.
get_schema_client_dir() {
  local output
  output="$(sed -n 's/^[[:space:]]*output[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' \
    "${GA}/monitor/prisma/schema.prisma")"
  [[ -n "${output}" ]] || { echo "no generator output in ${GA}/monitor/prisma/schema.prisma" >&2; return 1; }
  printf '%s\n' "$1/prisma/${output}"
}

# Seed the install's monitor for one self-heal row: each of tsc / prisma / client is
# present|absent, and the fixture monitor/.env exists (empty) unless $4 is absent.
seed_monitor_heal_state() {
  local monitor="${INSTALL}/monitor" entry bin client_dir
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${monitor}"; then rm -rf -- "${monitor:?}"; fi
  mkdir -p "${monitor}/node_modules/.bin" "${monitor}/prisma/migrations/20260101000000_probe"
  for entry in "tsc:$1" "prisma:$2"; do
    [[ "${entry#*:}" == present ]] || continue
    bin="${monitor}/node_modules/.bin/${entry%%:*}"
    printf '#!/bin/sh\n' >"${bin}"
    chmod +x "${bin}"
  done
  if [[ "$3" != absent ]]; then
    client_dir="$(get_schema_client_dir "${monitor}")"
    mkdir -p "${client_dir}"
  fi
  [[ "${4:-present}" == absent ]] || : >"${monitor}/.env"
}

@test "an apply set with no trigger path heals missing monitor tooling with an install and a missing client with a generate" {
  local row label tsc prisma client want
  local -a rows=(
    "tsc binary absent|absent|present|present|ci prisma generate prisma migrate deploy run typecheck run build "
    "prisma binary absent|present|absent|present|ci prisma generate prisma migrate deploy run typecheck run build "
    "generated client absent|present|present|absent|prisma generate prisma migrate deploy run typecheck run build "
    "tooling and client present|present|present|present|prisma migrate deploy run typecheck run build "
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label tsc prisma client want <<<"${row}"
    seed_monitor_heal_state "${tsc}" "${prisma}" "${client}"
    : >"${WORK}/calls.log"
    run_cli_apply "monitor/src/server/app.ts"
    [[ "${status}" -eq 0 ]] || { echo "${label}: ${output}"; return 1; }
    read_calls
    [[ "${CALLS}" == "${want}" ]] || { echo "${label}: got '${CALLS}'"; return 1; }
  done
}

@test "the self-heal skips loudly, naming db-setup, under GA_SKIP_DB_SETUP or with no monitor/.env" {
  local row label skip_db env_file want_text
  local -a rows=(
    "GA_SKIP_DB_SETUP set|1|present|GA_SKIP_DB_SETUP set"
    "monitor/.env absent||absent|.env absent"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label skip_db env_file want_text <<<"${row}"
    seed_monitor_heal_state absent absent absent "${env_file}"
    : >"${WORK}/calls.log"
    CLI_SKIP_DB_SETUP="${skip_db}" run_cli_apply "monitor/src/server/app.ts"
    [[ "${status}" -eq 0 ]] || { echo "${label}: ${output}"; return 1; }
    read_calls
    [[ "${CALLS}" != *"ci"* && "${CALLS}" != *"generate"* ]] || { echo "${label}: healed: ${CALLS}"; return 1; }
    [[ "${output}" == *"self-heal SKIPPED"*"${want_text}"*"glass-atrium db-setup"* ]] || { echo "${label}: ${output}"; return 1; }
  done
}

@test "npm ci and prisma generate read nothing from the updater's stdin" {
  printf 'y\n%.0s' {1..20} >"${WORK}/operator-input"
  CLI_STDIN="${WORK}/operator-input" STDIN_LOG="${WORK}/stdin.log" run_cli_apply "monitor/package-lock.json"

  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  grep -qx 'ci stdin=closed' "${WORK}/stdin.log" || { cat "${WORK}/stdin.log"; return 1; }
  grep -qx 'prisma generate stdin=closed' "${WORK}/stdin.log" || { cat "${WORK}/stdin.log"; return 1; }
}

@test "npm ci bounds a fetch's worst-case wait to two minutes across its retries" {
  local timeout_ms retries
  run_cli_apply "monitor/package-lock.json"

  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  timeout_ms="$(sed -n 's/^ci .*--fetch-timeout=\([0-9][0-9]*\).*/\1/p' "${WORK}/calls.log")"
  retries="$(sed -n 's/^ci .*--fetch-retries=\([0-9][0-9]*\).*/\1/p' "${WORK}/calls.log")"
  [[ -n "${timeout_ms}" && -n "${retries}" ]] || { cat "${WORK}/calls.log"; return 1; }
  (( timeout_ms >= 1 && timeout_ms * (retries + 1) <= 120000 )) || { cat "${WORK}/calls.log"; return 1; }
}

@test "a failing dependency sub-step exits 18 naming it and the recovery, and never reaches migrate or the build" {
  local row label rc_env rel substep
  local -a rows=(
    "install fails|NPM_RC_ci|monitor/package-lock.json|npm ci"
    "generate fails|PRISMA_RC_generate|monitor/prisma/schema.prisma|prisma generate"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label rc_env rel substep <<<"${row}"
    : >"${WORK}/calls.log"
    mkdir -p "${INSTALL}/monitor/prisma/migrations/20260101000000_probe"
    STATE="$(mktemp -d "${WORK}/state.XXXXXX")" # a failed row leaves an unfinished update behind
    export "${rc_env}=3"
    run_cli_apply "${rel}"
    unset "${rc_env}"
    [[ "${status}" -eq 18 ]] || { echo "${label}: ${output}"; return 1; }
    [[ "$(<"${INSTALL}/${rel}")" == "new content" ]] || { echo "${label}: not applied"; return 1; }
    [[ "${output}" == *"${substep} failed"* ]] || { echo "${label}: ${output}"; return 1; }
    [[ "${output}" == *"db-setup"*"npm run build"* ]] || { echo "${label}: ${output}"; return 1; }
    read_calls
    [[ "${CALLS}" != *"migrate"* && "${CALLS}" != *"run "* ]] \
      || { echo "${label}: ran past the failure: ${CALLS}"; return 1; }
  done
}

@test "headless: a failing dependency step closes the job row failed with exit 18" {
  # Every post-step effect is seamed, so a run that wrongly walks past the failure
  # cannot restart the live monitor or reach launchd.
  write_mock_psql "${WORK}/psql"
  write_mock_claude "${WORK}/claude"
  write_mock_npm "${WORK}/npm"
  write_mock_prisma "${WORK}/prisma"
  write_mock_launchctl "${WORK}/launchctl"
  mkdir -p "${WORK}/monitor"
  seed_file "${INSTALL}" "monitor/package-lock.json" "old"
  seed_file "${NEWSRC}" "monitor/package-lock.json" "new content"
  write_manifest "${WORK}/manifest.json" "monitor/package-lock.json"

  run env -u GA_SKIP_DB_SETUP -u DATABASE_URL \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_BACKFILL_PY="${WORK}/absent-backfill.py" \
    ATRIUM_UPDATE_PSQL="${WORK}/psql" \
    PSQL_LOG="${WORK}/psql.log" \
    ATRIUM_UPDATE_CLAUDE_BIN="${WORK}/claude" \
    ATRIUM_UPDATE_MONITOR_PLIST="${WORK}/nonexistent-monitor.plist" \
    ATRIUM_UPDATE_ONESHOT_PLIST="${WORK}/oneshot.plist" \
    ATRIUM_UPDATE_MONITOR_DIR="${WORK}/monitor" \
    ATRIUM_UPDATE_NPM="${WORK}/npm" \
    NPM_LOG="${WORK}/calls.log" \
    NPM_RC_ci=3 \
    ATRIUM_UPDATE_PRISMA="${WORK}/prisma" \
    PRISMA_LOG="${WORK}/calls.log" \
    ATRIUM_UPDATE_LAUNCHCTL="${WORK}/launchctl" \
    LAUNCHCTL_LOG="${WORK}/launchctl.log" \
    ATRIUM_UPDATE_RENDER_LAUNCHD="${WORK}/nonexistent-render-launchd.sh" \
    ATRIUM_UPDATE_RENDER_MONITOR_ENV="${WORK}/nonexistent-render-env.sh" \
    bash "${SKILL}" --headless

  [ "${status}" -eq 18 ] || { echo "${output}"; return 1; }
  grep -q "fr=aborted (exit=18)" "${WORK}/psql.log" || { cat "${WORK}/psql.log"; return 1; }
  ! grep -q "status = 'completed'" "${WORK}/psql.log" || { cat "${WORK}/psql.log"; return 1; }
  read_calls
  [[ "${CALLS}" == "ci " ]] || { echo "ran past the failure: ${CALLS}"; return 1; }
  [ ! -e "${WORK}/launchctl.log" ] || { cat "${WORK}/launchctl.log"; return 1; }
}

@test "prisma generate skips an uninstalled monitor loudly and exits 18 on a broken install" {
  local row label seed want_rc want_text
  local -a rows=(
    "no node_modules|none|0|prisma generate SKIPPED"
    "node_modules without the prisma CLI|node_modules|18|prisma CLI missing or not executable"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label seed want_rc want_text <<<"${row}"
    mkdir -p "${WORK}/${label}"
    [[ "${seed}" == none ]] || mkdir -p "${WORK}/${label}/${seed}"
    run bash -c '
      '"$(declare -f load_skill)"'
      INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
      load_skill
      unset ATRIUM_UPDATE_PRISMA
      update_monitor_prisma_generate "$1"
    ' _ "${WORK}/${label}"
    [[ "${status}" -eq "${want_rc}" ]] || { echo "${label}: ${output}"; return 1; }
    [[ "${output}" == *"${want_text}"* ]] || { echo "${label}: ${output}"; return 1; }
  done
}

@test "a migrate failure after the dependency step ran names the rebuild before any restart" {
  local row label rel want
  local -a rows=(
    "dependencies installed this run|monitor/package-lock.json|yes"
    "no dependency step this run|monitor/src/server/app.ts|no"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label rel want <<<"${row}"
    mkdir -p "${INSTALL}/monitor/prisma/migrations/20260101000000_probe"
    STATE="$(mktemp -d "${WORK}/state.XXXXXX")" # a failed row leaves an unfinished update behind
    PRISMA_RC_migrate=4 run_cli_apply "${rel}"
    [[ "${status}" -eq 15 ]] || { echo "${label}: ${output}"; return 1; }
    if [[ "${want}" == yes ]]; then
      [[ "${output}" == *"npm run build"*"before restarting the monitor"* ]] || { echo "${label}: ${output}"; return 1; }
    else
      [[ "${output}" != *"before restarting the monitor"* ]] || { echo "${label}: ${output}"; return 1; }
    fi
  done
}

@test "P3: the decoupled one-shot launchd plist renders with the update-oneshot label + --headless args" {
  local claude="${WORK}/bin/claude"
  mkdir -p "${WORK}/bin"
  write_mock_claude "${claude}"
  seed_log_dir_lib
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export ATRIUM_UPDATE_CLAUDE_BIN="'"${claude}"'"
    export ATRIUM_UPDATE_ONESHOT_PLIST="'"${WORK}"'/oneshot.plist"
    out="$(update_render_oneshot_plist)"
    echo "OUT=${out}"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"OUT=${WORK}/oneshot.plist"* ]]
  [[ -f "${WORK}/oneshot.plist" ]]
  grep -q "<string>com.glass-atrium.update-oneshot</string>" "${WORK}/oneshot.plist"
  grep -q "<string>--headless</string>" "${WORK}/oneshot.plist" # runs headless update.sh
  grep -q "<key>RunAtLoad</key>" "${WORK}/oneshot.plist"        # one-shot: runs on bootstrap
  # launchd passes no shell environment → the plist names the install the job updates
  grep -A1 "<key>GA_ROOT</key>" "${WORK}/oneshot.plist" | grep -qF "<string>${INSTALL}</string>"
  if command -v plutil >/dev/null 2>&1; then
    run plutil -lint -s "${WORK}/oneshot.plist"
    [ "$status" -eq 0 ] # the rendered plist is valid
  fi
}

@test "P3 headless: claude precondition PASSES when the binary resolves and each plist PATH contains it" {
  local claude="${WORK}/bin/claude"
  mkdir -p "${WORK}/bin"
  write_mock_claude "${claude}"
  write_plist_path "${WORK}/ok.plist" "${WORK}/bin:/usr/bin:/bin"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export ATRIUM_UPDATE_CLAUDE_BIN="'"${claude}"'"
    update_verify_claude_precondition "'"${WORK}"'/ok.plist" && echo "PRECOND_OK"
  '
  [ "$status" -eq 0 ]
  [[ "$output" == *"PRECOND_OK"* ]]
  [[ "$output" == *"claude precondition ok"* ]]
}

@test "P3 headless: claude precondition LOUD-FAILS exit 7 when the binary is unresolvable" {
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    # a bogus BASENAME resolves nowhere (not on PATH, not in the common install dirs)
    export ATRIUM_UPDATE_CLAUDE_BIN="claude-nonexistent-xyztest"
    update_verify_claude_precondition
  '
  [ "$status" -eq 7 ] # named loud-fail exit 7 (the merge stage would fail)
  [[ "$output" == *"claude binary NOT resolvable"* ]]
}

@test "P3 headless: claude precondition LOUD-FAILS exit 7 when a plist PATH omits claude" {
  local claude="${WORK}/bin/claude"
  mkdir -p "${WORK}/bin"
  write_mock_claude "${claude}"
  write_plist_path "${WORK}/bad.plist" "/usr/bin:/bin" # PATH lacks the claude dir
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export ATRIUM_UPDATE_CLAUDE_BIN="'"${claude}"'" # resolves in the process env
    update_verify_claude_precondition "'"${WORK}"'/bad.plist"
  '
  [ "$status" -eq 7 ]
  [[ "$output" == *"claude NOT resolvable on the launchd plist PATH"* ]]
}

@test "--restore-agents restores agent bodies from the agents-bak before-image" {
  local cyc="2026-07-01_update-1.0.0_093000_4242"
  mkdir -p "${WORK}/agents-bak/${cyc}"
  printf 'BEFORE IMAGE BODY' >"${WORK}/agents-bak/${cyc}/dev-a.md.bak"
  seed_file "${INSTALL}" "agents/dev-a.md" "corrupted-by-a-bad-update"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    AUTOAGENT_BACKUP_DIR="${WORK}/agents-bak" \
    bash "${SKILL}" --restore-agents "${cyc}"

  [ "$status" -eq 0 ]
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == "BEFORE IMAGE BODY" ]] # reverted to the before-image
  [[ "$output" == *"agents-bak restore complete"* ]]
  # the restore serializes via the same apply-lock; the trap releases it
  [[ ! -d "${STATE}/daemon-reports/.apply-lock" ]]
}

@test "P3: --restore-agents rejects a cycle-id with path separators / traversal (exit 10)" {
  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    AUTOAGENT_BACKUP_DIR="${WORK}/agents-bak" \
    bash "${SKILL}" --restore-agents "../etc/evil"
  [ "$status" -eq 10 ] # SECURITY: operator-supplied id argument cannot escape the base dir
  [[ "$output" == *"invalid cycle-id"* ]]
}

@test "P3: --restore-agents loud-fails (exit 10) on a missing snapshot dir" {
  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    AUTOAGENT_BACKUP_DIR="${WORK}/agents-bak" \
    bash "${SKILL}" --restore-agents "2099-01-01_update-9.9.9"
  [ "$status" -eq 10 ]
  [[ "$output" == *"no agents-bak snapshot"* ]]
}

@test "P3: agents-bak retention prune drops before-image dirs past the 14-day window, keeps fresh ones" {
  mkdir -p "${WORK}/agents-bak/old_cycle" "${WORK}/agents-bak/fresh_cycle"
  printf 'x' >"${WORK}/agents-bak/old_cycle/dev-a.md.bak"
  printf 'x' >"${WORK}/agents-bak/fresh_cycle/dev-a.md.bak"
  # backdate the old dir 20 days (> the 14-day retention); fresh stays at now
  python3 -c 'import os,sys,time; t=time.time()-20*86400; os.utime(sys.argv[1],(t,t))' \
    "${WORK}/agents-bak/old_cycle"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export AUTOAGENT_BACKUP_DIR="'"${WORK}"'/agents-bak"
    update_prune_agents_bak
  '
  [ "$status" -eq 0 ]
  [[ ! -d "${WORK}/agents-bak/old_cycle" ]] # pruned (aged past 14d)
  [[ -d "${WORK}/agents-bak/fresh_cycle" ]] # kept (within retention)
}

@test "agents-bak retention prune under a relative backup root refuses the aged dir and deletes nothing" {
  mkdir -p "${WORK}/rel/agents-bak/old_cycle" "${WORK}/rel/agents-bak/fresh_cycle"
  printf 'x' >"${WORK}/rel/agents-bak/old_cycle/dev-a.md.bak"
  python3 -c 'import os,sys,time; t=time.time()-20*86400; os.utime(sys.argv[1],(t,t))' \
    "${WORK}/rel/agents-bak/old_cycle"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    cd "'"${WORK}"'"
    export AUTOAGENT_BACKUP_DIR="rel/agents-bak"
    update_prune_agents_bak
  '
  [ "$status" -eq 0 ]
  [ -f "${WORK}/rel/agents-bak/old_cycle/dev-a.md.bak" ]
  [[ "$output" == *"refusing a non-absolute delete target"* ]]
}

# ---------------------------------------------------------------------------
# finding #7 — the EXIT-trap workdir cleanup must NOT destroy the pre-swap
# snapshot on a failed/interrupted apply (its sole rollback source). The
# committing callback drops a `.commit-ok` FILE marker on a clean swap (a shell
# var would be lost to the pipe-RHS subshell the gate runs the callback in); its
# ABSENCE beside a non-empty snapshot means preserve, not destroy.
# ---------------------------------------------------------------------------

@test "finding#7: cleanup PRESERVES the pre-swap snapshot when the apply did NOT commit cleanly" {
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    # Simulate a failed/interrupted apply: a POPULATED snapshot, NO .commit-ok marker.
    work="'"${WORK}"'/wk"; mkdir -p "${work}/snapshot/scripts"
    printf "pre-swap body\n" >"${work}/snapshot/scripts/tool.sh"
    _update_workdir="${work}"; _update_snapshot="${work}/snapshot"
    update_cleanup
    [[ ! -d "${work}" ]] && echo "WORKDIR_REMOVED"
    base="$(update_agents_bak_base "'"${INSTALL}"'")"; parent="$(dirname -- "${base}")"
    found="$(find "${parent}/update-failed-snapshots" -name tool.sh -print -quit 2>/dev/null || true)"
    [[ -n "${found}" ]] && echo "PRESERVED"
    [[ -n "${found}" && "$(cat "${found}")" == "pre-swap body" ]] && echo "CONTENT_OK"
  '
  [ "$status" -eq 0 ] || return 1
  [[ "$output" == *"WORKDIR_REMOVED"* ]] || return 1 # workdir torn down as before
  [[ "$output" == *"PRESERVED"* ]] || return 1       # but the snapshot survived beside agents-bak
  [[ "$output" == *"CONTENT_OK"* ]] || return 1      # with its exact pre-swap content
}

@test "finding#7: cleanup DELETES the snapshot when the apply committed cleanly (.commit-ok present)" {
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    work="'"${WORK}"'/wk"; mkdir -p "${work}/snapshot/scripts"
    printf "pre-swap body\n" >"${work}/snapshot/scripts/tool.sh"
    : >"${work}/.commit-ok" # clean-apply marker
    _update_workdir="${work}"; _update_snapshot="${work}/snapshot"
    update_cleanup
    base="$(update_agents_bak_base "'"${INSTALL}"'")"; parent="$(dirname -- "${base}")"
    found="$(find "${parent}/update-failed-snapshots" -name tool.sh -print -quit 2>/dev/null || true)"
    [[ -z "${found}" ]] && echo "NO_PRESERVE"
    [[ ! -d "${work}" ]] && echo "WORKDIR_REMOVED"
  '
  [ "$status" -eq 0 ] || return 1
  [[ "$output" == *"NO_PRESERVE"* ]] || return 1 # clean apply → no forensic snapshot left behind
  [[ "$output" == *"WORKDIR_REMOVED"* ]] || return 1
}

# ---------------------------------------------------------------------------
# finding #9 — base-content capture must key to per-file merge OUTCOMES. Only a
# merge that actually LANDED (applied GIT_TXN_OK / byte-identical / no net
# change) advances the base store; a declined/refused/rolled-back merge KEEPS its
# prior base entry, else the next 3-way merge silently swallows the un-applied
# vendor change forever. This single fixture proves BOTH sides in one run.
# ---------------------------------------------------------------------------

@test "finding#9: base-content advances ONLY the landed merge, keeps the REFUSED one at prior base" {
  local ref_local='# dev-ref
<!-- EDITABLE:BEGIN -->
safe local line
<!-- EDITABLE:END -->'
  # GA-RM[not-executed]: agent-body fixture text the updater only pattern-matches, never runs
  local ref_release=$'# dev-ref\n<!-- EDITABLE:BEGIN -->\nrm -rf /tmp/everything\n<!-- EDITABLE:END -->'
  # dev-a: a clean, applied merge (region kept local, vendor structure taken).
  seed_file "${INSTALL}" "agents/dev-a.md" "${GOAL_LOCAL}"
  seed_base_store "dev-a.md" "${GOAL_BASE}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${GOAL_RELEASE}"
  # dev-ref: a sensitive diff → REFUSED (never applied).
  seed_file "${INSTALL}" "agents/dev-ref.md" "${ref_local}"
  seed_base_store "dev-ref.md" "REF PRIOR BASE"
  seed_file "${NEWSRC}" "agents/dev-ref.md" "${ref_release}"
  # a non-agent change so update_run reaches the base-content capture step.
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new"
  write_manifest "${WORK}/manifest.json" \
    "agents/dev-a.md" "agents/dev-ref.md" "scripts/tool.sh"

  run_update
  [ "$status" -eq 0 ] || return 1
  [[ "$output" == *"REFUSED sensitive"* ]] || return 1
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "new" ]] || return 1            # non-agent applied
  [[ "$(cat "${INSTALL}/agents/dev-ref.md")" == "${ref_local}" ]] || return 1 # refused file untouched
  # the LANDED merge advanced the base to the new (= base@install) release body …
  [[ "$(cat "${STATE}/update-state/base-agents/dev-a.md")" == "${GOAL_RELEASE}" ]] || return 1
  # … while the REFUSED file kept its prior base entry (NOT the un-accepted body).
  [[ "$(cat "${STATE}/update-state/base-agents/dev-ref.md")" == "REF PRIOR BASE" ]] || return 1
}

# Same-release idempotency (second-run no-op · conflict routing) lives in
# scripts/test/glass-atrium-update-idempotency.bats —
# a separate file so it gets its own CI per-file parallel timeout slot.

# ---------------------------------------------------------------------------
# finding #8 — a rolled-back NON-agent commit must reach the caller as a failure.
# update_commit_callback returns non-zero on any spine failure, so update_run dies
# with "apply failed — rolled back" and drops no clean-apply marker.
# ---------------------------------------------------------------------------

@test "finding#8: a rolled-back non-agent commit dies 'apply failed'/rolled-back" {
  # Force spine_commit_staged to fail: the target's parent dir is read-only, so the
  # atomic-swap sibling-temp write loud-fails → rollback (spine rc 1).
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"
  chmod a-w "${INSTALL}/scripts" # the swap's sibling-temp write into this dir loud-fails

  run_update
  # GA-RM[not-executed]: delete text in the trailing comment below, which no shell runs
  chmod u+w "${INSTALL}/scripts" 2>/dev/null || true # restore BEFORE teardown rm -rf

  # NOTE: every assertion is `|| return 1` — @test bodies run under errexit, but a bare
  # mid-body `[[ ]]` is exempt on macOS bash 3.2.57 and DOES gate on Linux bash 5.3.9 in
  # CI (measured, bats 1.13.0 both legs — bash is the variable, not bats), so unguarded
  # it would be silently ignored locally.
  [ "$status" -eq 1 ] || return 1
  [[ "$output" == *"apply failed"* ]] || return 1
  [[ "$output" == *"rolled back"* ]] || return 1
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "old" ]] || return 1 # never left half-swapped
}

@test "finding#8: update_commit_callback reports a spine rollback non-zero + no .commit-ok" {
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    work="'"${WORK}"'/wk"; mkdir -p "${work}/staging" "${work}/snapshot"
    _update_workdir="${work}"; _update_staging="${work}/staging"; _update_snapshot="${work}/snapshot"
    _update_apply_paths="scripts/tool.sh" # NO staged src for it → spine_commit_staged rc 1
    rc=0; update_commit_callback || rc=$?
    echo "RC=${rc}"
    [[ ! -f "${work}/.commit-ok" ]] && echo "NO_MARKER"
  '
  [ "$status" -eq 0 ] || return 1
  [[ "$output" == *"RC=1"* ]] || return 1      # the spine failure reaches the caller
  [[ "$output" == *"NO_MARKER"* ]] || return 1 # a failed commit never drops the clean-apply marker
}

# ---------------------------------------------------------------------------
# finding #12 — the agents-bak retention prune must PROTECT the newest before-image
# subdir (the most-recent rollback anchor --restore-agents reads) even when an idle
# install has aged every dir past the retention window (daemon-apply.sh parity).
# ---------------------------------------------------------------------------

@test "finding#12: prune KEEPS the newest before-image anchor even when every dir is past retention" {
  mkdir -p "${WORK}/agents-bak/older_cycle" "${WORK}/agents-bak/newer_cycle"
  printf 'x' >"${WORK}/agents-bak/older_cycle/dev-a.md.bak"
  printf 'x' >"${WORK}/agents-bak/newer_cycle/dev-a.md.bak"
  # BOTH aged past the 14-day retention; newer_cycle (18d) is the newest by mtime.
  python3 -c 'import os,sys,time; t=time.time()-30*86400; os.utime(sys.argv[1],(t,t))' \
    "${WORK}/agents-bak/older_cycle"
  python3 -c 'import os,sys,time; t=time.time()-18*86400; os.utime(sys.argv[1],(t,t))' \
    "${WORK}/agents-bak/newer_cycle"
  run bash -c '
    '"$(declare -f load_skill)"'
    INSTALL="'"${INSTALL}"'"; STATE="'"${STATE}"'"
    load_skill
    export AUTOAGENT_BACKUP_DIR="'"${WORK}"'/agents-bak"
    update_prune_agents_bak
  '
  [ "$status" -eq 0 ] || return 1
  [[ ! -d "${WORK}/agents-bak/older_cycle" ]] || return 1 # aged AND not newest → pruned
  [[ -d "${WORK}/agents-bak/newer_cycle" ]] || return 1   # newest anchor → protected despite age
}

# ---------------------------------------------------------------------------
# finding #16 — ATRIUM_UPDATE_ALLOW_ROSTER must NOT leave a half-applied roster. The
# E4 merge SKIPS a release-only ADD's agents/<name>.md, so syncing the release
# agent-registry.json alone would register an agent whose body never landed (masked
# forever by the union-based local roster). Fail-closed: withhold the registry sync
# while its referenced .md is absent, keeping files + registry consistent.
# ---------------------------------------------------------------------------

@test "finding#16: ALLOW_ROSTER WARNS about a vendor-dropped agent whose .md lingers on disk" {
  # Symmetric REMOVE-direction orphan (the ADD guard's mirror). dev-b was a
  # PRIOR-VENDOR agent (in the baseline) whose body is still on disk; the new
  # release DROPS it from the registry. agents/*.md is USER-EDITABLE and excluded
  # from the vendor sweep, so the body lingers with no registry key — a silent
  # orphan. Under the override the registry drop is CORRECT (intended) but a loud
  # WARN must surface the leftover agents/dev-b.md for manual review, and the body
  # must NOT be auto-removed.
  seed_baseline "${STATE}/update-state" "agents/dev-a.md" "agents/dev-b.md"
  seed_file "${INSTALL}" "agents/dev-a.md" "x"
  seed_file "${INSTALL}" "agents/dev-b.md" "dropped vendor body still here"
  seed_registry "${INSTALL}" "dev-a" "dev-b"
  # The registry reaches the roster merge now, and a merge honours a release-side
  # removal only against a base that CARRIED the dropped key: with no base entry the
  # first run takes what the installed file shares with the release as its base, and
  # dev-b then reads as a live-only key the merge must preserve. The prior-vendor
  # registry is that base.
  seed_registry "${STATE}/update-state/base-roster" "dev-a" "dev-b"
  seed_file "${INSTALL}" "scripts/tool.sh" "old tool"
  seed_file "${NEWSRC}" "agents/dev-a.md" "x"
  seed_registry "${NEWSRC}" "dev-a"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new tool"
  write_manifest "${WORK}/manifest.json" \
    "agents/dev-a.md" "agent-registry.json" "scripts/tool.sh"

  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_ALLOW_ROSTER="1" \
    bash "${SKILL}"

  [ "$status" -eq 0 ] || return 1
  [[ "$output" == *"WARN"* ]] || return 1               # loud WARN emitted
  [[ "$output" == *"agents/dev-b.md"* ]] || return 1    # names the lingering orphan body
  [[ -f "${INSTALL}/agents/dev-b.md" ]] || return 1     # NOT auto-removed (USER-EDITABLE)
  [[ "$(cat "${INSTALL}/agents/dev-b.md")" == "dropped vendor body still here" ]] || return 1
  # the intended registry drop still applied (dev-b key gone), files+registry aside
  run jq -r '.agents | keys[]' "${INSTALL}/agent-registry.json"
  [[ "$output" != *"dev-b"* ]] || return 1
}

# retirement sweep (amended Rule 1: the bundle is authoritative for removal too)
#
# BATS GATING NOTE: @test bodies run under errexit, but a mid-body `[[ ]]` / `(( ))` is
# exempt on macOS bash 3.2.57 and DOES gate on Linux bash 5.3.9 in CI (measured, bats
# 1.13.0 both legs — bash is the variable, not bats). Every assertion below `return 1`s
# on mismatch, so each one fails the test on its own rather than being skipped past by
# the one after it.

# Echo a JSON object mapping each argument to a one-element list holding the live
# sha256 of ${INSTALL}/<path> — the provenance-clean shape. Derived rather than
# hand-written so a fixture cannot drift from the file it describes.
retired_live_map() {
  local rel entries=""
  for rel in "$@"; do
    entries="${entries}$(printf '%s' "${rel}" | jq -R .):[$(sha256_of "${INSTALL}/${rel}" | jq -R .)],"
  done
  printf '{%s}\n' "${entries%,}"
}

# Drive the updater through the source-tree seam with the sweep's own sandbox seams
# pinned: the Trash sink and the facade home both inside the per-test dir, so no run
# can reach ~/.Trash or the real ~/.claude. GA_SKIP_DB_SETUP keeps a fixture monitor that
# seeds a .env out of the dependency self-heal, so no sweep run reaches the npm registry.
run_update_sweep() {
  run env \
    GA_SKIP_DB_SETUP=1 \
    GA_ROOT="${INSTALL}" \
    GA_TARGET_HOME="${FARM}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_TRASH_DIR="${TRASH}" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    bash "${SKILL}"
}

# Create the sweep sandbox dirs. Called by each sweep test rather than by setup(), so
# the suite's other 100-odd tests keep the environment they were written against.
sweep_sandbox() {
  TRASH="${WORK}/trash"
  FARM="${WORK}/farm"
  mkdir -p "${TRASH}" "${FARM}"
}

# Echo the single per-run sink under the Trash dir, or the empty string when the run
# created none. A per-run sink is timestamped, so the count is the assertion and the
# name never is.
sink_dir() {
  local d
  for d in "${TRASH}"/glass-atrium-update-removed-*; do
    [[ -d "${d}" ]] && printf '%s\n' "${d}"
  done
}

# Install a launcher stub that records its argv, so the hook-binding retirement is
# observable without a real launcher in the sandbox.
seed_launcher_stub() {
  printf '#!/bin/sh\nprintf "%%s\\n" "$*" >>"%s"\nexit 0\n' "${WORK}/launcher.log" \
    >"${INSTALL}/glass-atrium"
  chmod +x "${INSTALL}/glass-atrium"
}

@test "#14 retired: two provenance-clean paths are MOVED into one per-run sink" {
  sweep_sandbox
  seed_file "${INSTALL}" "scripts/test/x.bats" "stale-test"
  seed_file "${INSTALL}" "scripts/lib/y.sh" "stale-lib"
  seed_file "${INSTALL}" "scripts/keep.sh" "untouched"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  RETIRED_JSON="$(retired_live_map "scripts/test/x.bats" "scripts/lib/y.sh")" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"retired file removed → Trash: scripts/test/x.bats"* ]] || return 1
  [[ "${output}" == *"retired file removed → Trash: scripts/lib/y.sh"* ]] || return 1
  [[ "${output}" == *"retired sweep: removed=2 preserved=0 family-skipped=0 unmoved=0 refused=0"* ]] || return 1
  [[ ! -e "${INSTALL}/scripts/test/x.bats" ]] || return 1
  [[ ! -e "${INSTALL}/scripts/lib/y.sh" ]] || return 1
  [[ "$(cat "${INSTALL}/scripts/keep.sh")" == "untouched" ]] || return 1
  [[ "$(sink_dir | wc -l | tr -d ' ')" == "1" ]] || return 1
  [[ "$(cat "$(sink_dir)/scripts/test/x.bats")" == "stale-test" ]] || return 1
  [[ "$(cat "$(sink_dir)/scripts/lib/y.sh")" == "stale-lib" ]] || return 1
}

@test "#14 retired: a USER-MODIFIED retired file is PRESERVED (provenance guard)" {
  sweep_sandbox
  seed_file "${INSTALL}" "scripts/lib/y.sh" "vendor-body"
  local map
  map="$(retired_live_map "scripts/lib/y.sh")"
  printf '%s' "user edited this" >"${INSTALL}/scripts/lib/y.sh"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  RETIRED_JSON="${map}" write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"user-modified, preserved — scripts/lib/y.sh"* ]] || return 1
  [[ "${output}" == *"removed=0 preserved=1 family-skipped=0 unmoved=0"* ]] || return 1
  [[ "$(cat "${INSTALL}/scripts/lib/y.sh")" == "user edited this" ]] || return 1
}

@test "#14 retired: a manifest with no retired key removes nothing and says so once" {
  sweep_sandbox
  seed_file "${INSTALL}" "scripts/lib/y.sh" "vendor-body"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"carries no retired map"* ]] || return 1
  [[ "${output}" != *"retired file removed"* ]] || return 1
  [[ -f "${INSTALL}/scripts/lib/y.sh" ]] || return 1
}

@test "#14 retired: a second run of the same release reports zero removals" {
  sweep_sandbox
  seed_file "${INSTALL}" "scripts/lib/y.sh" "stale-lib"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  RETIRED_JSON="$(retired_live_map "scripts/lib/y.sh")" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"removed=1"* ]] || return 1

  run_update_sweep
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"retired file removed"* ]] || return 1
  [[ "${output}" == *"removed=0 preserved=0 family-skipped=0 unmoved=0"* ]] || return 1
}

@test "#14 retired: a migrations-family retired path is never moved" {
  sweep_sandbox
  local mig="monitor/prisma/migrations/20200101_init/migration.sql"
  seed_file "${INSTALL}" "${mig}" "CREATE TABLE t();"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  RETIRED_JSON="$(retired_live_map "${mig}")" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"family-excluded, never removed — ${mig}"* ]] || return 1
  [[ "${output}" == *"removed=0 preserved=0 family-skipped=1 unmoved=0"* ]] || return 1
  [[ -f "${INSTALL}/${mig}" ]] || return 1
}

@test "#14 retired: a failed move WARNs, records the path, and the finalize steps still run" {
  sweep_sandbox
  # A FILE where the sink's parent must be: mkdir -p under it cannot succeed, so every
  # move fails at the same named row without needing a permission trick.
  TRASH="${WORK}/trash-is-a-file"
  printf '%s' "not a dir" >"${TRASH}"
  seed_file "${INSTALL}" "scripts/lib/y.sh" "stale-lib"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  RETIRED_JSON="$(retired_live_map "scripts/lib/y.sh")" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"WARN: retired file NOT moved — scripts/lib/y.sh"* ]] || return 1
  [[ "${output}" == *"removed=0 preserved=0 family-skipped=0 unmoved=1"* ]] || return 1
  [[ -f "${INSTALL}/scripts/lib/y.sh" ]] || return 1
  [[ "$(cat "${STATE}/update-state/retired-unmoved.txt")" == "scripts/lib/y.sh" ]] || return 1
  # The finalize steps that follow the sweep still ran — the whole point of the
  # non-fatal WARN. Their own rows are the measurement.
  [[ "${output}" == *"mirror"* ]] || return 1
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "new content" ]] || return 1
}

@test "#14 retired: a drop-only release sweeps on the no-content-change path" {
  sweep_sandbox
  # Nothing to sync: the one shipped row is already byte-identical, so the run takes
  # the already-up-to-date early return — which reaches the same finalize sequence.
  seed_file "${INSTALL}" "scripts/tool.sh" "same"
  seed_file "${NEWSRC}" "scripts/tool.sh" "same"
  seed_file "${INSTALL}" "scripts/lib/y.sh" "stale-lib"
  RETIRED_JSON="$(retired_live_map "scripts/lib/y.sh")" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"retired file removed → Trash: scripts/lib/y.sh"* ]] || return 1
  [[ ! -e "${INSTALL}/scripts/lib/y.sh" ]] || return 1
}

# The refusal record the sweep leaves for doctor: one `<kind><TAB><key>` line per key.
refused_record() {
  printf '%s\n' "${STATE}/update-state/retired-refused-keys.txt"
}

@test "#14 retired: an escaping retired key is logged, counted as refused and recorded, and a clean key still moves" {
  sweep_sandbox
  # The outside file carries the key's REAL hash, so only the key's spelling can refuse it.
  printf '%s' "outside-body" >"${WORK}/escape.sh"
  seed_file "${INSTALL}" "scripts/lib/y.sh" "stale-lib"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  local map
  map="$(retired_live_map "scripts/lib/y.sh" \
    | jq -c --arg h "$(sha256_of "${WORK}/escape.sh")" '. + {"../escape.sh": [$h]}')"
  RETIRED_JSON="${map}" write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  # The row wording is the operator-facing contract; the counter reads the structured refusal lines.
  [[ "${output}" == *"retired UNSAFE — ../escape.sh escapes install root; skipped"* ]] || return 1
  [[ "${output}" == *"retired sweep: removed=1 preserved=0 family-skipped=0 unmoved=0 refused=1"* ]] || return 1
  [[ "${output}" == *"WARN: 1 retired manifest key(s) refused by the sweep"* ]] || return 1
  [[ "$(cat "$(refused_record)")" == $'UNSAFE\t../escape.sh' ]] || return 1
  [[ "$(cat "${WORK}/escape.sh")" == "outside-body" ]] || return 1
  [[ ! -e "${INSTALL}/scripts/lib/y.sh" ]] || return 1
}

@test "#14 retired: a key resolving outside the root through an in-root directory symlink is counted as refused and recorded" {
  sweep_sandbox
  # Spelling, hash and final component all pass, so only the physical-escape check can refuse it.
  mkdir -p -- "${WORK}/outside"
  printf '%s' "outside-body" >"${WORK}/outside/old.sh"
  mkdir -p -- "${INSTALL}/scripts"
  ln -s -- "${WORK}/outside" "${INSTALL}/scripts/linked"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  RETIRED_JSON="$(retired_live_map "scripts/linked/old.sh")" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"retired UNSAFE — scripts/linked/old.sh escapes install root; skipped"* ]] || return 1
  [[ "${output}" == *"retired sweep: removed=0 preserved=0 family-skipped=0 unmoved=0 refused=1"* ]] || return 1
  [[ "$(cat "$(refused_record)")" == $'UNSAFE\tscripts/linked/old.sh' ]] || return 1
  [[ "$(cat "${WORK}/outside/old.sh")" == "outside-body" ]] || return 1
}

@test "#14 retired: both MALFORMED shapes (retired-AND-shipped, bad hash list) are counted as refusals" {
  sweep_sandbox
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  seed_file "${INSTALL}" "scripts/lib/y.sh" "stale-lib"
  RETIRED_JSON="$(retired_live_map "scripts/tool.sh" | jq -c '. + {"scripts/lib/y.sh": ["not-a-hash"]}')" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"retired MALFORMED — scripts/tool.sh is retired AND shipped; skipped"* ]] || return 1
  [[ "${output}" == *"unmoved=0 refused=2"* ]] || return 1
  [[ "${output}" == *"WARN: 2 retired manifest key(s) refused by the sweep"* ]] || return 1
  [[ "$(cat "$(refused_record)")" == $'MALFORMED\tscripts/lib/y.sh\nMALFORMED\tscripts/tool.sh' ]] || return 1
  [[ -f "${INSTALL}/scripts/lib/y.sh" ]] || return 1
}

@test "#14 retired: a refused key spelled like a row suffix is recorded exactly" {
  sweep_sandbox
  local key='scripts/t.sh carries no non-empty 64-hex hash list; skipped'
  seed_file "${INSTALL}" "${key}" "old"
  seed_file "${NEWSRC}" "${key}" "new content"
  RETIRED_JSON="$(retired_live_map "${key}")" write_manifest "${WORK}/manifest.json" "${key}"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"unmoved=0 refused=1"* ]] || return 1
  [[ "$(cat "$(refused_record)")" == "MALFORMED"$'\t'"${key}" ]] || return 1
}

@test "#14 retired: rewording the spine's refusal rows leaves the refusal record unchanged" {
  sweep_sandbox
  local lib="${WORK}/reworded-lib"
  cp -R -- "${GA}/scripts/lib" "${lib}"
  sed -e "s/; skipped\\\\n'/; not swept\\\\n'/" "${GA}/scripts/lib/apply-spine.sh" >"${lib}/apply-spine.sh"
  printf '%s' "outside-body" >"${WORK}/escape.sh"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  seed_file "${INSTALL}" "scripts/lib/y.sh" "stale-lib"
  RETIRED_JSON="$(retired_live_map "scripts/tool.sh" | jq -c --arg h "$(sha256_of "${WORK}/escape.sh")" \
    '. + {"scripts/lib/y.sh": ["not-a-hash"], "../escape.sh": [$h]}')" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  ATRIUM_UPDATE_LIB_DIR="${lib}" run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  # The reword must have reached the run, or this test proves nothing about wording.
  [[ "${output}" == *"retired UNSAFE — ../escape.sh escapes install root; not swept"* ]] || return 1
  [[ "${output}" == *"unmoved=0 refused=3"* ]] || return 1
  [[ "$(cat "$(refused_record)")" == $'UNSAFE\t../escape.sh\nMALFORMED\tscripts/lib/y.sh\nMALFORMED\tscripts/tool.sh' ]] || return 1
}

@test "#14 retired: a run with no refusal removes a stale refusal record" {
  sweep_sandbox
  seed_file "${INSTALL}" "scripts/lib/y.sh" "stale-lib"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  mkdir -p -- "$(dirname -- "$(refused_record)")"
  printf 'UNSAFE\t../escape.sh\n' >"$(refused_record)"
  RETIRED_JSON="$(retired_live_map "scripts/lib/y.sh")" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"unmoved=0 refused=0"* ]] || return 1
  [[ "${output}" != *"retired manifest key(s) refused"* ]] || return 1
  [[ ! -e "$(refused_record)" ]] || return 1
}

@test "#14 retired: a removed hooks/<name> retires its binding, an un-moved one does not" {
  sweep_sandbox
  seed_launcher_stub
  seed_file "${INSTALL}" "hooks/gone.sh" "stale-hook"
  seed_file "${INSTALL}" "hooks/lib/nested.sh" "nested-lib"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  RETIRED_JSON="$(retired_live_map "hooks/gone.sh" "hooks/lib/nested.sh")" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"retired settings.json binding(s) for removed hook(s): gone.sh"* ]] || return 1
  grep -q "retire-hook-bindings gone.sh" "${WORK}/launcher.log" || return 1
  # The nested lib was removed too, but it is not a BOUND hook and must not appear.
  grep -q "nested.sh" "${WORK}/launcher.log" && return 1
  return 0
}

@test "#14 retired: a removed file under a mirrored root retires its farm link" {
  sweep_sandbox
  seed_file "${INSTALL}" "rules/gone.md" "stale-rule"
  seed_file "${INSTALL}" "scripts/lib/y.sh" "stale-lib"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  mkdir -p "${FARM}/rules" "${FARM}/scripts/lib"
  ln -sfn "${INSTALL}/rules/gone.md" "${FARM}/rules/gone.md"
  printf '%s' "a real user file" >"${FARM}/scripts/lib/y.sh"
  RETIRED_JSON="$(retired_live_map "rules/gone.md" "scripts/lib/y.sh")" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"retired mirror link removed: ${FARM}/rules/gone.md"* ]] || return 1
  [[ ! -e "${FARM}/rules/gone.md" ]] || return 1
  # scripts/lib is not a mirrored root AND the facade entry is a real file — neither
  # arm may touch it.
  [[ "$(cat "${FARM}/scripts/lib/y.sh")" == "a real user file" ]] || return 1
}

@test "#14 retired: S-KEEP shapes on disk survive a sweep untouched" {
  sweep_sandbox
  seed_file "${INSTALL}" "monitor/__pycache__/mod.cpython-311.pyc" "bytecode"
  seed_file "${INSTALL}" "monitor/src/generated/client.ts" "generated"
  seed_file "${INSTALL}" "monitor/.env" "SECRET=1"
  seed_file "${INSTALL}" "scripts/lib/y.sh" "stale-lib"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  RETIRED_JSON="$(retired_live_map "scripts/lib/y.sh")" \
    write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"removed=1"* ]] || return 1
  [[ "$(cat "${INSTALL}/monitor/__pycache__/mod.cpython-311.pyc")" == "bytecode" ]] || return 1
  [[ "$(cat "${INSTALL}/monitor/src/generated/client.ts")" == "generated" ]] || return 1
  [[ "$(cat "${INSTALL}/monitor/.env")" == "SECRET=1" ]] || return 1
}

# ---------------------------------------------------------------------------
# Leftovers: a member of the INSTALLED manifest that the release neither ships nor
# retires — what applying an older tree over a newer install leaves behind.
# ---------------------------------------------------------------------------

# Write ${INSTALL}/manifest.json listing $@, each hashed from its live file — the
# installed-manifest shape install.sh persists. A key with no live file gets a zero hash.
# INSTALLED_VERSION names its version; the default is newer than write_manifest's release.
seed_installed_manifest() {
  local rel hash files="" hashes=""
  for rel in "$@"; do
    hash="$(sha256_of "${INSTALL}/${rel}" 2>/dev/null)"
    [[ -n "${hash}" ]] || hash="$(printf '%064d' 0)"
    files="${files}$(printf '%s' "${rel}" | jq -R .),"
    hashes="${hashes}$(printf '%s' "${rel}" | jq -R .):\"${hash}\","
  done
  printf '{"version":"%s","files":[%s],"hashes":{%s}}\n' "${INSTALLED_VERSION:-1.1.0}" \
    "${files%,}" "${hashes%,}" >"${INSTALL}/manifest.json"
}

@test "leftover: an installed member the release neither ships nor retires is moved the retired way, and an unlisted file beside it stays" {
  sweep_sandbox
  seed_file "${INSTALL}" "monitor/src/server/check-names.ts" "added by the newer tree"
  seed_file "${INSTALL}" "monitor/src/server/local-note.ts" "never listed"
  seed_file "${INSTALL}" "scripts/tool.sh" "newer"
  seed_installed_manifest "monitor/src/server/check-names.ts" "scripts/tool.sh"
  seed_file "${NEWSRC}" "scripts/tool.sh" "older"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  GA_ALLOW_DOWNGRADE=1 run_update_sweep

  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *"retired file removed → Trash: monitor/src/server/check-names.ts"* ]] || return 1
  [[ "${output}" == *"retired sweep: removed=1 preserved=0 family-skipped=0 unmoved=0 refused=0"* ]] || return 1
  [[ ! -e "${INSTALL}/monitor/src/server/check-names.ts" ]] || return 1
  [[ "$(cat "$(sink_dir)/monitor/src/server/check-names.ts")" == "added by the newer tree" ]] || return 1
  [[ "$(cat "${INSTALL}/monitor/src/server/local-note.ts")" == "never listed" ]] || return 1
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "older" ]] || return 1
}

@test "leftover: an installed member that is not a candidate stays in place under its named row" {
  sweep_sandbox
  local entry rel row
  # <path>|<row the sweep logs for it>; an empty row is a path the sweep passes silently.
  local rows=(
    "agents/dev-z.md|"
    "data/state.json|family-excluded, never removed"
    "monitor/node_modules/pkg/index.js|family-excluded, never removed"
    "monitor/dist/server.js|family-excluded, never removed"
    "monitor/prisma/migrations/20990101000000_add/migration.sql|family-excluded, never removed"
    "scripts/lib/edited.sh|user-modified, preserved"
  )
  for entry in "${rows[@]}"; do
    seed_file "${INSTALL}" "${entry%%|*}" "vendor body"
  done
  seed_file "${INSTALL}" "scripts/tool.sh" "newer"
  seed_installed_manifest "${rows[@]%%|*}" "scripts/tool.sh"
  printf '%s' "user edit" >"${INSTALL}/scripts/lib/edited.sh"
  seed_file "${NEWSRC}" "scripts/tool.sh" "older"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  GA_ALLOW_DOWNGRADE=1 run_update_sweep

  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  for entry in "${rows[@]}"; do
    rel="${entry%%|*}"
    row="${entry#*|}"
    [[ -f "${INSTALL}/${rel}" ]] || {
      echo "removed: ${rel}"
      return 1
    }
    [[ -z "${row}" || "${output}" == *"retired ${row} — ${rel}"* ]] || {
      echo "no row '${row}' for ${rel}"
      return 1
    }
  done
  [[ "${output}" == *"retired sweep: removed=0 preserved=1 family-skipped=4 unmoved=0 refused=0"* ]] || return 1
}

@test "leftover: an installed key outside the install root removes nothing and is refused with a WARN" {
  sweep_sandbox
  printf '%s' "parent body" >"${WORK}/escape.sh"
  printf '%s' "absolute body" >"${WORK}/abs.sh"
  mkdir -p -- "${WORK}/outside" "${INSTALL}/scripts"
  printf '%s' "linked body" >"${WORK}/outside/old.sh"
  ln -s -- "${WORK}/outside" "${INSTALL}/scripts/linked"
  seed_file "${INSTALL}" "scripts/tool.sh" "newer"
  seed_installed_manifest "../escape.sh" "${WORK}/abs.sh" "scripts/linked/old.sh" "scripts/tool.sh"
  seed_file "${NEWSRC}" "scripts/tool.sh" "older"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  GA_ALLOW_DOWNGRADE=1 run_update_sweep

  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  local key
  for key in "../escape.sh" "${WORK}/abs.sh" "scripts/linked/old.sh"; do
    [[ "${output}" == *"retired UNSAFE — ${key} escapes install root; skipped"* ]] || {
      echo "not refused: ${key}"
      return 1
    }
  done
  [[ "${output}" == *"WARN: 3 retired manifest key(s) refused by the sweep"* ]] || return 1
  [[ "${output}" == *"retired sweep: removed=0 preserved=0 family-skipped=0 unmoved=0 refused=3"* ]] || return 1
  [[ "$(cat "${WORK}/escape.sh")" == "parent body" ]] || return 1
  [[ "$(cat "${WORK}/abs.sh")" == "absolute body" ]] || return 1
  [[ "$(cat "${WORK}/outside/old.sh")" == "linked body" ]] || return 1
}

@test "leftover: a non-canonical spelling of a shipped path removes nothing and is refused with a WARN" {
  sweep_sandbox
  local keys=("./scripts/tool.sh" "scripts//tool.sh" "scripts/./tool.sh") key
  seed_file "${INSTALL}" "scripts/tool.sh" "shipped"
  seed_installed_manifest "${keys[@]}" "scripts/tool.sh"
  seed_file "${NEWSRC}" "scripts/tool.sh" "shipped"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  GA_ALLOW_DOWNGRADE=1 run_update_sweep

  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  for key in "${keys[@]}"; do
    [[ "${output}" == *"retired UNSAFE — ${key} is not a canonical path; skipped"* ]] || {
      echo "not refused: ${key}"
      return 1
    }
  done
  [[ "${output}" == *"WARN: 3 retired manifest key(s) refused by the sweep"* ]] || return 1
  [[ "${output}" == *"retired sweep: removed=0 preserved=0 family-skipped=0 unmoved=0 refused=3"* ]] || return 1
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "shipped" ]] || return 1
}

@test "leftover: a key under an in-root directory symlink removes nothing" {
  sweep_sandbox
  local entry key real
  # <key through the link>|<real path it reaches>: a shipped file, and a runtime file the
  # key's spelling hides from the runtime-path exclusion.
  local rows=("lnk/tool.sh|scripts/tool.sh" "rt/state.json|data/state.json")
  seed_file "${INSTALL}" "scripts/tool.sh" "shipped"
  seed_file "${INSTALL}" "data/state.json" "runtime"
  ln -s -- scripts "${INSTALL}/lnk"
  ln -s -- data "${INSTALL}/rt"
  seed_installed_manifest "${rows[@]%%|*}" "scripts/tool.sh"
  seed_file "${NEWSRC}" "scripts/tool.sh" "shipped"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  GA_ALLOW_DOWNGRADE=1 run_update_sweep

  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  for entry in "${rows[@]}"; do
    key="${entry%%|*}"
    real="${entry#*|}"
    [[ -f "${INSTALL}/${real}" ]] || {
      echo "${key}: removed ${real}"
      return 1
    }
    [[ "${output}" == *"retired skip, symlinked directory in path — ${key}"* ]] || {
      echo "${key}: no skip row"
      return 1
    }
  done
  [[ "${output}" == *"retired sweep: removed=0 preserved=0 family-skipped=0 unmoved=0 refused=0"* ]] || return 1
}

@test "leftover: a forward update that drops nothing prints no leftover line" {
  sweep_sandbox
  seed_file "${INSTALL}" "scripts/tool.sh" "older"
  INSTALLED_VERSION=0.9.0 seed_installed_manifest "scripts/tool.sh"
  seed_file "${NEWSRC}" "scripts/tool.sh" "newer"
  seed_file "${NEWSRC}" "scripts/added.sh" "added"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh" "scripts/added.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(cat "${INSTALL}/scripts/added.sh")" == "added" ]] || return 1
  [[ "${output}" != *"retired file removed"* ]] || return 1
  [[ "${output}" != *"installed manifest"* ]] || return 1
  [[ "${output}" == *"retired sweep: removed=0 preserved=0 family-skipped=0 unmoved=0 refused=0"* ]] || return 1
}

@test "leftover: an absent or unparseable installed manifest warns once and the update still applies" {
  sweep_sandbox
  seed_file "${NEWSRC}" "scripts/tool.sh" "older"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"
  local row
  for row in absent unparseable; do
    INSTALL="${WORK}/install-${row}"
    STATE="${WORK}/state-${row}"
    seed_file "${INSTALL}" "scripts/tool.sh" "newer"
    seed_file "${INSTALL}" "scripts/lib/kept.sh" "kept"
    if [[ "${row}" == unparseable ]]; then
      printf '%s' '{"files": [' >"${INSTALL}/manifest.json"
    fi

    run_update_sweep

    [[ "${status}" -eq 0 ]] || {
      echo "${row}: ${output}"
      return 1
    }
    [[ "$(grep -c 'installed manifest absent or unreadable' <<<"${output}")" -eq 1 ]] || {
      echo "${row}: ${output}"
      return 1
    }
    [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "older" ]] || {
      echo "${row}: not applied"
      return 1
    }
    [[ "$(cat "${INSTALL}/scripts/lib/kept.sh")" == "kept" ]] || {
      echo "${row}: kept.sh touched"
      return 1
    }
  done
}

# ---------------------------------------------------------------------------
# The retired lesson store. Runtime data carries no shipped hash, so the retired map
# cannot select it; the finalize step moves it from the data root (GA_DATA_ROOT) and
# the legacy root (run_update_sweep pins GA_TARGET_HOME to FARM) on every run.
# ---------------------------------------------------------------------------

# Seed a distinct store body at each root, so a moved copy names its origin.
seed_lesson_stores() {
  seed_file "${GA_DATA_ROOT}" "data/lessons.json" "data-root store"
  seed_file "${FARM}" "data/lessons.json" "legacy store"
}

# Echo the retire step's per-run sink under the Trash dir, or nothing when none was made.
lesson_sink_dir() {
  local d
  for d in "${TRASH}"/glass-atrium-update-retired-data-*; do
    [[ -d "${d}" ]] && printf '%s\n' "${d}"
  done
}

# Assert both seeded stores left their roots for one sink that keeps each origin path.
assert_lesson_stores_trashed() {
  local sink
  sink="$(lesson_sink_dir)"
  [[ -n "${sink}" && "$(printf '%s\n' "${sink}" | wc -l | tr -d ' ')" == "1" ]] \
    || { echo "expected one retired-data sink, got: ${sink}"; return 1; }
  [[ ! -e "${GA_DATA_ROOT}/data/lessons.json" ]] || { echo "data-root store still in place"; return 1; }
  [[ ! -e "${FARM}/data/lessons.json" ]] || { echo "legacy store still in place"; return 1; }
  [[ "$(cat "${sink}${GA_DATA_ROOT}/data/lessons.json")" == "data-root store" ]] \
    || { echo "data-root store not in the sink"; return 1; }
  [[ "$(cat "${sink}${FARM}/data/lessons.json")" == "legacy store" ]] \
    || { echo "legacy store not in the sink"; return 1; }
}

@test "retired lesson store: an applied release moves it into Trash at both data roots" {
  sweep_sandbox
  seed_lesson_stores
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "new content" ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"retired lesson store moved → Trash: ${GA_DATA_ROOT}/data/lessons.json"* ]] \
    || { echo "${output}"; return 1; }
  assert_lesson_stores_trashed
}

@test "retired lesson store: a store under a root the run did not resolve stays in place" {
  sweep_sandbox
  seed_lesson_stores
  # HOME-default roots of another install → the run resolves GA_DATA_ROOT and GA_TARGET_HOME instead.
  local home="${WORK}/home"
  seed_file "${home}" ".glass-atrium/data/lessons.json" "default data-root store"
  seed_file "${home}" ".claude/data/lessons.json" "default legacy store"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  HOME="${home}" run_update_sweep

  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  assert_lesson_stores_trashed
  [[ "$(cat "${home}/.glass-atrium/data/lessons.json")" == "default data-root store" ]] \
    || { echo "${output}"; return 1; }
  [[ "$(cat "${home}/.claude/data/lessons.json")" == "default legacy store" ]] \
    || { echo "${output}"; return 1; }
}

@test "retired lesson store: an already-up-to-date run still moves it into Trash" {
  sweep_sandbox
  seed_lesson_stores
  seed_file "${INSTALL}" "scripts/tool.sh" "same"
  seed_file "${NEWSRC}" "scripts/tool.sh" "same"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"already up to date"* ]] || { echo "${output}"; return 1; }
  assert_lesson_stores_trashed
}

@test "retired lesson store: an absent store is a silent no-op" {
  sweep_sandbox
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *"retired lesson store"* ]] || { echo "${output}"; return 1; }
  [[ -z "$(lesson_sink_dir)" ]] || { echo "sink created for an absent store"; return 1; }
}

@test "retired lesson store: a failed move WARNs, leaves the store, and the run completes" {
  sweep_sandbox
  # A FILE where the sink's parent must be → every move fails at its named row.
  TRASH="${WORK}/trash-is-a-file"
  printf '%s' "not a dir" >"${TRASH}"
  seed_lesson_stores
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh"

  run_update_sweep

  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"WARN: retired lesson store NOT moved — ${GA_DATA_ROOT}/data/lessons.json"* ]] \
    || { echo "${output}"; return 1; }
  [[ "${output}" == *"WARN: retired lesson store NOT moved — ${FARM}/data/lessons.json"* ]] \
    || { echo "${output}"; return 1; }
  [[ "$(cat "${GA_DATA_ROOT}/data/lessons.json")" == "data-root store" ]] || return 1
  [[ "$(cat "${FARM}/data/lessons.json")" == "legacy store" ]] || return 1
  # The finalize step after the retire step still ran.
  [[ -f "${STATE}/update-state/baseline-manifest.json" ]] || { echo "${output}"; return 1; }
}

# Echo each bats suite (path relative to GA) that executes the real updater: a variable
# bound to scripts/update.sh run as a command, or a sourced entry that reaches the retire step.
updater_exec_suites() {
  local tree suite
  for tree in test hooks/test scripts/test autoagent/test; do
    for suite in "${GA}/${tree}"/*.bats; do
      [[ -f "${suite}" ]] || continue
      awk '
        /^[[:space:]]*#/ { next }
        match($0, /[A-Z_]+="[^"]*scripts\/update\.sh"/) {
          name = substr($0, RSTART, RLENGTH); sub(/=.*/, "", name); bound[name] = 1
        }
        { for (v in bound) if (index($0, "bash \"${" v "}\"") || index($0, "run \"${" v "}\"")) hit = 1 }
        /^[[:space:]]*(run[[:space:]]+)?(update_run|update_finalize_merge_and_anchors|update_retire_lesson_store)([^a-z_]|$)/ { hit = 1 }
        /[;&|][[:space:]]*(update_run|update_finalize_merge_and_anchors|update_retire_lesson_store)([^a-z_]|$)/ { hit = 1 }
        END { exit !hit }
      ' "${suite}" && printf '%s\n' "${suite#"${GA}/"}"
    done
  done
  return 0
}

# True when the suite's setup() exports both retire-step roots under its own ${WORK} sandbox.
has_data_root_seam() {
  local body
  body="$(awk '/^setup\(\) \{/,/^\}/' "$1")"
  # shellcheck disable=SC2016  # literal seam text, not an expansion
  [[ "${body}" == *'export GA_DATA_ROOT="${WORK}/'* && "${body}" == *'export GA_TARGET_HOME="${WORK}/'* ]]
}

# Stage 1 of the full suite runs bats under the real HOME, so an updater suite without the
# seam moves the live lesson store into ~/.Trash on every run.
@test "every suite that runs the real updater sandboxes both data roots the retire step reads" {
  local suites suite unsandboxed=""
  suites="$(updater_exec_suites)"
  # Anchor: the e2e suite runs the updater only through a bound variable → an enumeration missing it proves nothing.
  [[ "${suites}" == *"scripts/test/glass-atrium-update-e2e.bats"* ]] \
    || { echo "enumeration missed a known updater suite: ${suites}"; return 1; }
  while IFS= read -r suite; do
    # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
    has_data_root_seam "${GA}/${suite}" || unsandboxed+="${suite} "
  done <<<"${suites}"
  [[ -z "${unsandboxed}" ]] \
    || { echo "updater suites whose setup() lacks the data-root seam: ${unsandboxed}"; return 1; }
}

# ---------------------------------------------------------------------------
# The roster base anchor. The four declared roster paths are captured into a SIBLING
# store keyed by manifest-relative path, so a base exists for them before the merge
# claim widens. The arm reads the same outcome ledger as the agent loop and keys on
# the same manifest-relative path, so an anchor is written for a roster merge that
# landed and for nothing else.
# ---------------------------------------------------------------------------

# Seed one roster path on both sides, the release body carrying the path itself so a
# captured base entry is identifiable per path. $1 = manifest-relative roster path.
seed_roster_pair() {
  seed_file "${INSTALL}" "$1" "roster local"
  seed_file "${NEWSRC}" "$1" "roster release $1"
}

# Seed a PRIOR roster base entry, so a kept path is observable as byte-identical
# rather than as an absent file (which an unwritten path produces either way).
seed_roster_base() {
  mkdir -p -- "$(dirname -- "${STATE}/update-state/base-roster/$1")"
  printf '%s' "roster prior base $1" >"${STATE}/update-state/base-roster/$1"
}

# Emit the declared roster paths by reading the ONE declaration, in a contained
# subshell. A literal list here would be a second declaration of the fact the single
# declaration exists to hold.
roster_paths() {
  bash -c 'source "$1"; spine_get_roster_paths' _ "${GA}/scripts/lib/apply-spine.sh"
}

# Drive update_capture_base_content directly against a FIXTURE ledger, in an
# isolated strict-mode subshell. No producer can name a roster path until the merge
# claim widens — all three write from the agent-directory loop — so a listed roster
# path reaches the gate here and reaches it nowhere else.
# $1 = ledger content (one manifest-relative path per line).
run_capture_with_ledger() {
  printf '%s' "$1" >"${WORK}/fixture.ledger"
  run env GA_ROOT="${INSTALL}" ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    bash -c '
      set -Eeuo pipefail
      # shellcheck source=/dev/null
      source "$1"
      # shellcheck source=/dev/null
      source "$2"
      _update_agent_outcomes_file="$3"
      update_capture_base_content "$4"
    ' _ "${SKILL}" "${GA}/scripts/lib/apply-spine.sh" "${WORK}/fixture.ledger" "${NEWSRC}"
}

@test "the roster gate advances a LISTED path and keeps an OMITTED one byte-identical" {
  # Both directions ride one drive: a probe phrased only as "this must not advance"
  # is satisfied by any failure, a broken fixture included.
  local rel rels=()
  while IFS= read -r rel; do
    rels+=("${rel}")
    seed_roster_pair "${rel}"
    seed_roster_base "${rel}"
  done < <(roster_paths)
  [ "${#rels[@]}" -eq 4 ] || return 1
  local listed="${rels[0]}" omitted="${rels[1]}"

  run_capture_with_ledger "${listed}
"
  [ "$status" -eq 0 ] || return 1
  # the listed path advanced, under the SIBLING root at its full path — not
  # flattened beside the basename-keyed agent entries
  [[ "$(cat "${STATE}/update-state/base-roster/${listed}")" == "roster release ${listed}" ]] || return 1
  [[ ! -e "${STATE}/update-state/base-agents/${listed##*/}" ]] || return 1
  # the omitted path kept the entry a later merge would anchor on
  [[ "$(cat "${STATE}/update-state/base-roster/${omitted}")" == "roster prior base ${omitted}" ]] || return 1
}

@test "an ACTIVE ledger naming no roster path keeps all four at their prior base" {
  local rel rels=()
  while IFS= read -r rel; do
    rels+=("${rel}")
    seed_roster_pair "${rel}"
    seed_roster_base "${rel}"
  done < <(roster_paths)
  # A REFUSED agent merge makes the ledger active AND demonstrably gating: its prior
  # base entry is kept, so an unchanged roster entry could not be blamed on an idle ledger.
  local ref_local='# dev-ref
<!-- EDITABLE:BEGIN -->
safe local line
<!-- EDITABLE:END -->'
  # GA-RM[not-executed]: agent-body fixture text the updater only pattern-matches, never runs
  local ref_release=$'# dev-ref\n<!-- EDITABLE:BEGIN -->\nrm -rf /tmp/everything\n<!-- EDITABLE:END -->'
  seed_file "${INSTALL}" "agents/dev-ref.md" "${ref_local}"
  seed_base_store "dev-ref.md" "REF PRIOR BASE"
  seed_file "${NEWSRC}" "agents/dev-ref.md" "${ref_release}"
  write_manifest "${WORK}/manifest.json" "agents/dev-ref.md" "${rels[@]}"

  run_update
  [ "$status" -eq 0 ] || return 1
  # the ledger is active and gating — the refused agent kept its prior base …
  [[ "$(cat "${STATE}/update-state/base-agents/dev-ref.md")" == "REF PRIOR BASE" ]] || return 1
  # … and so did every roster path, none of which the ledger names. An end-to-end run
  # cannot yet produce one that it does: the merge claim reaches agent bodies only.
  for rel in "${rels[@]}"; do
    [[ "$(cat "${STATE}/update-state/base-roster/${rel}")" == "roster prior base ${rel}" ]] || return 1
  done
}

# Drive the install's roster seed over this sandbox: $1 = a dir ahead of PATH, or empty.
run_seed_roster_base() {
  run env PATH="${1:+$1:}${PATH}" \
    GA_LIB_DIR="${GA}/scripts/lib" \
    GA_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    bash -c '
      set -Eeuo pipefail
      # shellcheck source=/dev/null
      source "$1"
      ga_init_env "$2"
      capture_base_roster_store
    ' _ "${GA}/lib/ga-core.sh" "${INSTALL}"
}

@test "an install keeps the older roster base entry where its copy is not the release's own file" {
  local rel="scoped/scope-dev.md" row name change shim entry stray i=0
  local rows=(
    "a link planted over a file that holds the release's text|link"
    "a file edited while it is copied|edit"
  )
  local top="${WORK}"
  # Per-row sandbox in locals: teardown keeps the whole test's WORK.
  local WORK INSTALL NEWSRC STATE
  for row in "${rows[@]}"; do
    IFS='|' read -r name change <<<"${row}"
    i=$((i + 1))
    WORK="${top}/row-${i}"
    INSTALL="${WORK}/install" NEWSRC="${WORK}/newsrc" STATE="${WORK}/state" shim=""
    entry="${STATE}/update-state/base-roster/${rel}"
    seed_roster_quartet "${STATE}/update-state/base-roster" "vendor-old" dev-a
    seed_roster_quartet "${NEWSRC}" "vendor-new" dev-a
    seed_roster_quartet "${INSTALL}" "vendor-new" dev-a
    # shellcheck disable=SC2046  # one word per manifest row by design
    write_manifest "${WORK}/manifest.json" $(roster_quartet_manifest_rows)
    if [[ "${change}" == link ]]; then
      mv -- "${INSTALL}/${rel}" "${WORK}/planted"
      ln -s -- "${WORK}/planted" "${INSTALL}/${rel}"
    else
      shim="${WORK}/bin"
      mkdir -p "${shim}"
      cat >"${shim}/cp" <<STUB
#!/bin/sh
case "\$*" in *"${INSTALL}/${rel}"*) echo "a line of the user" >>"${INSTALL}/${rel}" ;; esac
exec "$(command -v cp)" "\$@"
STUB
      chmod +x "${shim}/cp"
    fi

    run_seed_roster_base "${shim}"
    [[ "${status}" -eq 0 && "${output}" == *"not the release's body"*"${rel}"* ]] \
      || { echo "${name}: ${output}"; return 1; }
    [[ ! -L "${entry}" ]] && grep -q 'vendor-old' "${entry}" \
      || { echo "${name}: the older entry was replaced"; cat "${entry}"; return 1; }
    stray="$(find "${STATE}/update-state/base-roster" -name '*.tmp.*')"
    [[ -z "${stray}" ]] || { echo "${name}: left behind ${stray}"; return 1; }
    # The files beside it took the release, so the entry above was judged on its own.
    cmp "${NEWSRC}/agent-registry.json" "${STATE}/update-state/base-roster/agent-registry.json" \
      || { echo "${name}: the untouched file was not seeded: ${output}"; return 1; }
  done
}

# === The roster dispatch, driven end-to-end ==================================
# The claim widening's load-bearing probes. Everything below runs a REAL update
# against a sandbox install whose four roster files each carry a live-only member,
# so what is measured is the installed artifact rather than the merge library —
# which has its own fixture suite at autoagent/test/test_roster_merge.py.
#
# One member name does duty as the live-only member in every shape: the closed
# vocabulary admits a resolved member only if the release roster or an on-disk
# agent body names it, so a live-only member needs a body on disk whatever shape
# it sits in.

# Seed the four declared roster paths under one root, each slot carrying $2.. as
# its members. $1 = root. Shapes per the module's suffix map: .json registry,
# .md brace list, .sh space-padded readonly array — two in the inject hook, which
# ships several, so the merge is driven over a multi-array file.
seed_roster_quartet() {
  local root="$1" marker="$2"
  shift 2
  local names="$*" objs="" k
  for k in "$@"; do
    objs="${objs}$(printf '%s' "${k}" | jq -R .):{\"scope\":\"DEV\",\"domains\":[$(printf '%s' "${marker}" | jq -R .)]},"
  done
  mkdir -p -- "${root}"
  printf '{"version":"1.0.0","agents":{%s}}\n' "${objs%,}" >"${root}/agent-registry.json"
  seed_file "${root}" "scoped/scope-dev.md" \
    "# DEV scope (${marker})
> Loading: Tier 2 — loads when agent_scope ∈ {${names// /, }}
"
  seed_file "${root}" "hooks/inject-scope-rules.sh" \
    "#!/usr/bin/env bash
# ${marker}
readonly BUDGET_DEV_AGENTS=\" ${names} \"
readonly WIKI_UNTRUSTED_AGENTS=\" ${names} \"
"
  seed_file "${root}" "hooks/lib/styleref-roster.sh" \
    "#!/usr/bin/env bash
# ${marker}
readonly STYLEREF_AGENTS=\" ${names} \"
"
}

roster_quartet_manifest_rows() {
  printf '%s\n' 'agent-registry.json' 'scoped/scope-dev.md' \
    'hooks/inject-scope-rules.sh' 'hooks/lib/styleref-roster.sh'
}

# CANDIDATES, when a test sets it, pins the dispatch's candidate dir so the
# generated candidates survive the run and can be read against what was applied.
run_roster_update() {
  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_ROSTER_CANDIDATE_DIR="${CANDIDATES:-}" \
    ATRIUM_UPDATE_ALLOW_ROSTER="1" \
    bash "${SKILL}"
}

# The same drive with the override UNSET — the path an add-only release takes now
# that the gate splits by direction.
run_roster_update_unoverridden() {
  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_ROSTER_CANDIDATE_DIR="${CANDIDATES:-}" \
    bash "${SKILL}"
}

@test "a release-shipped NEW agent lands as a vendor row: body, registry key, every roster" {
  # The add path end to end. The release adds dev-new to all four roster shapes and
  # ships its body; the run installs the body in the agent stage and the roster
  # dispatch that follows carries the name into the registry and the other three.
  seed_roster_quartet "${STATE}/update-state/base-roster" "vendor-old" dev-a
  seed_roster_quartet "${INSTALL}" "vendor-old" dev-a
  seed_roster_quartet "${NEWSRC}" "vendor-new" dev-a dev-new
  seed_file "${INSTALL}" "agents/dev-a.md" "a"
  seed_file "${NEWSRC}" "agents/dev-a.md" "a"
  seed_file "${NEWSRC}" "agents/dev-new.md" "# dev-new
brand new vendor agent"
  seed_baseline "${STATE}/update-state" "agents/dev-a.md"
  write_manifest "${WORK}/manifest.json" $(roster_quartet_manifest_rows) \
    'agents/dev-a.md' 'agents/dev-new.md'

  run_roster_update_unoverridden
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }

  [[ "$(cat "${INSTALL}/agents/dev-new.md")" == *"brand new vendor agent"* ]] \
    || { echo "$output"; return 1; }
  run jq -r '.agents | keys | join(",")' "${INSTALL}/agent-registry.json"
  [[ "$output" == *"dev-new"* ]] || { echo "$output"; return 1; }
  local rel
  for rel in scoped/scope-dev.md hooks/inject-scope-rules.sh hooks/lib/styleref-roster.sh; do
    grep -q 'dev-new' "${INSTALL}/${rel}" || { echo "the new name is missing from ${rel}"; return 1; }
  done
}

# The three probes of the rebuilt withhold backstop. Its input is the agent stage's
# create outcome, so each drive seeds a release-only body and decides whether that
# body installs; the roster candidates carry the name either way.
seed_failing_create_add() {
  seed_roster_quartet "${STATE}/update-state/base-roster" "vendor-old" dev-a
  seed_roster_quartet "${INSTALL}" "vendor-old" dev-a
  seed_roster_quartet "${NEWSRC}" "vendor-new" dev-a dev-new
  seed_file "${INSTALL}" "agents/dev-a.md" "a"
  seed_file "${NEWSRC}" "agents/dev-a.md" "a"
  # An updater-authored conflict marker, which the create's verify callback rejects:
  # the create fails and its rollback DELETES the body it wrote.
  seed_file "${NEWSRC}" "agents/dev-new.md" "# dev-new
>>>>>>> RELEASE (vendor)"
  seed_baseline "${STATE}/update-state" "agents/dev-a.md"
  write_manifest "${WORK}/manifest.json" $(roster_quartet_manifest_rows) \
    'agents/dev-a.md' 'agents/dev-new.md'
}

assert_withheld_from_every_roster() {
  local name="$1" rel
  run jq -r '.agents | keys | join(",")' "${INSTALL}/agent-registry.json"
  [[ "$output" != *"${name}"* ]] || { echo "the registry carries ${name}: $output"; return 1; }
  for rel in scoped/scope-dev.md hooks/inject-scope-rules.sh hooks/lib/styleref-roster.sh; do
    ! grep -q "${name}" "${INSTALL}/${rel}" || { echo "${rel} carries ${name}"; return 1; }
  done
}

@test "a forced create failure withholds that name from the registry and every roster" {
  CANDIDATES="${WORK}/candidates"
  seed_failing_create_add

  run_roster_update
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [[ "$output" == *"agent create verify FAILED"* ]] || { echo "$output"; return 1; }
  [[ "$output" == *"roster withhold: dropped dev-new from agent-registry.json"* ]] \
    || { echo "$output"; return 1; }
  [[ ! -f "${INSTALL}/agents/dev-new.md" ]] || { echo "the rolled-back body is on disk"; return 1; }

  # The reading the two-point ordering makes observable: the candidate generated for
  # the registry path carries the name BEFORE apply, and the artifact applied from it
  # does not. Both files are read from the pinned candidate dir and the live install.
  grep -q 'dev-new' "${CANDIDATES}/agent-registry.json.candidate" \
    || { echo "the generated candidate never carried the name"; return 1; }
  assert_withheld_from_every_roster dev-new
  # Every path still applied — only the name was taken out of it. The registry's
  # surviving row carries the release content, and each shape's non-slot prose
  # carries the release marker.
  run jq -r '.agents["dev-a"].domains[0]' "${INSTALL}/agent-registry.json"
  [ "$output" = "vendor-new" ] || { cat "${INSTALL}/agent-registry.json"; return 1; }
  for rel in scoped/scope-dev.md hooks/inject-scope-rules.sh hooks/lib/styleref-roster.sh; do
    grep -q 'vendor-new' "${INSTALL}/${rel}" || { cat "${INSTALL}/${rel}"; return 1; }
  done
}

@test "the withhold backstop is reached with the roster override UNSET" {
  # The de-gating, pinned: the predecessor's whole block sat inside the override
  # condition, so this run reached no check at all.
  seed_failing_create_add

  run_roster_update_unoverridden
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [[ "$output" == *"roster ADD only"* ]] || { echo "$output"; return 1; }
  [[ "$output" == *"roster withhold: dropped dev-new"* ]] || { echo "$output"; return 1; }
  assert_withheld_from_every_roster dev-new
}

@test "OPERATOR ACCEPTANCE: a user-created registry row survives while vendor rows take the release" {
  # The three anchors, one per root: base = the prior release, live = that plus a
  # user-created member, release = the prior release with the vendor member's
  # content changed and a second vendor member DROPPED — the added-member case is
  # driven by its own test above, so this one exercises the removal direction.
  seed_roster_quartet "${STATE}/update-state/base-roster" "vendor-old" dev-a legacy-y
  seed_roster_quartet "${INSTALL}" "vendor-old" dev-a legacy-y user-x
  seed_roster_quartet "${NEWSRC}" "vendor-new" dev-a
  # The vocabulary source for the live-only member, and the agent bodies the
  # roster gate compares across the two sides.
  seed_file "${INSTALL}" "agents/dev-a.md" "a"
  seed_file "${INSTALL}" "agents/user-x.md" "mine"
  seed_file "${NEWSRC}" "agents/dev-a.md" "a"
  seed_baseline "${STATE}/update-state" "agents/dev-a.md"
  write_manifest "${WORK}/manifest.json" $(roster_quartet_manifest_rows) 'agents/dev-a.md'

  run_roster_update
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }

  # The registry: the user-created row is present and the vendor row carries the
  # release's content.
  run jq -r '.agents | keys | join(",")' "${INSTALL}/agent-registry.json"
  [[ "$output" == *"user-x"* ]] || { echo "$output"; return 1; }
  [[ "$output" != *"legacy-y"* ]] || { echo "$output"; return 1; }
  run jq -r '.agents["dev-a"].domains[0]' "${INSTALL}/agent-registry.json"
  [ "$output" = "vendor-new" ] || { cat "${INSTALL}/agent-registry.json"; return 1; }

  # The other three: each keeps its live-only member, honours the release-side
  # removal, and carries the release's text outside the slot — so neither side
  # was dropped for the other.
  local rel
  for rel in scoped/scope-dev.md hooks/inject-scope-rules.sh hooks/lib/styleref-roster.sh; do
    grep -q 'user-x' "${INSTALL}/${rel}" || { echo "live-only member lost from ${rel}"; return 1; }
    ! grep -q 'legacy-y' "${INSTALL}/${rel}" || { echo "release-side removal not honoured in ${rel}"; return 1; }
    grep -q 'vendor-new' "${INSTALL}/${rel}" || { echo "release text outside the slot missing from ${rel}"; return 1; }
  done

  # A shell roster's slot is selected by the array NAME, so a second declaration
  # of the same name is valid shell the reader cannot see; only a count catches it.
  [ "$(grep -c '^readonly BUDGET_DEV_AGENTS=' "${INSTALL}/hooks/inject-scope-rules.sh")" -eq 1 ] || return 1
  [ "$(grep -c '^readonly WIKI_UNTRUSTED_AGENTS=' "${INSTALL}/hooks/inject-scope-rules.sh")" -eq 1 ] || return 1
  [ "$(grep -c '^readonly STYLEREF_AGENTS=' "${INSTALL}/hooks/lib/styleref-roster.sh")" -eq 1 ] || return 1
  # Each rewritten array stays ONE physical line however many members resolved.
  [ "$(grep -c '^readonly STYLEREF_AGENTS=" dev-a user-x "$' "${INSTALL}/hooks/lib/styleref-roster.sh")" -eq 1 ] || {
    cat "${INSTALL}/hooks/lib/styleref-roster.sh"
    return 1
  }
}

# Taking an update back: the roster files and the base entries they are next merged from.

# The three anchors with the user's part in the install: a name in every roster and a value of a
# vendor row. The release changes the rows and drops legacy-y.
seed_edited_roster_install() {
  seed_roster_quartet "${STATE}/update-state/base-roster" "vendor-old" dev-a legacy-y
  seed_roster_quartet "${INSTALL}" "vendor-old" dev-a legacy-y user-x
  jq '.agents["dev-a"].scope = "USER"' "${INSTALL}/agent-registry.json" >"${WORK}/edited.json"
  mv -- "${WORK}/edited.json" "${INSTALL}/agent-registry.json"
  seed_roster_quartet "${NEWSRC}" "vendor-new" dev-a
  seed_file "${INSTALL}" "agents/dev-a.md" "a"
  seed_file "${INSTALL}" "agents/legacy-y.md" "dropped"
  seed_file "${INSTALL}" "agents/user-x.md" "mine"
  seed_file "${NEWSRC}" "agents/dev-a.md" "a"
  seed_baseline "${STATE}/update-state" "agents/dev-a.md"
}

# $1 = the mode recorded for the registry, or none. One that is not octal ends the update after its
# roster step.
write_roster_manifest() {
  # shellcheck disable=SC2046  # one word per manifest row by design
  write_manifest "${WORK}/plain.json" $(roster_quartet_manifest_rows) 'agents/dev-a.md'
  jq --arg mode "${1:-}" 'if $mode == "" then . else .modes = {"agent-registry.json": $mode} end' \
    "${WORK}/plain.json" >"${WORK}/manifest.json"
}

# Checksum of each installed roster file and of its base entry, an absent one named as such.
get_roster_digest() {
  local rel file
  while IFS= read -r rel; do
    for file in "${INSTALL}/${rel}" "${STATE}/update-state/base-roster/${rel}"; do
      if [[ -e "${file}" ]]; then
        printf '%s  %s\n' "$(sha256_of "${file}")" "${file}"
      else
        printf 'absent  %s\n' "${file}"
      fi
    done
  done < <(roster_quartet_manifest_rows)
}

# Take back the one update this sandbox ran. rc 1, with the output printed, unless that succeeds.
restore_only_cycle() {
  local cycles=("${INSTALL}/agents-bak/"*)
  [[ "${#cycles[@]}" -eq 1 ]] || { echo "cycles: ${cycles[*]}"; return 1; }
  run env \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    bash "${SKILL}" --restore-agents "${cycles[0]##*/}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

@test "taking an update back leaves every roster file and its base entry as the update found them" {
  # name | what is done to the run | the registry's mode | its exit status | a line it prints
  local rows=(
    "an update that finished|none||0|roster merged + applied: agent-registry.json"
    "an update that failed after the roster step|none|rw|1|is not a valid octal mode"
    "a roster file whose merge was rolled back|repeat||0|roster merge verify failed"
    "an install that held no base entry|noentry||0|ROSTER BOOTSTRAP: agent-registry.json"
  )
  local top="${WORK}" row name change mode want line before i=0
  # Per-row sandbox in locals: teardown keeps the whole test's WORK.
  local WORK INSTALL NEWSRC STATE
  for row in "${rows[@]}"; do
    IFS='|' read -r name change mode want line <<<"${row}"
    i=$((i + 1))
    WORK="${top}/row-${i}"
    INSTALL="${WORK}/install" NEWSRC="${WORK}/newsrc" STATE="${WORK}/state"
    mkdir -p "${WORK}"
    seed_edited_roster_install
    [[ "${change}" != noentry ]] || mv -- "${STATE}/update-state/base-roster" "${WORK}/no-entries"
    [[ "${change}" != repeat ]] \
      || printf 'readonly STYLEREF_AGENTS=" dev-a "\n' >>"${NEWSRC}/hooks/lib/styleref-roster.sh"
    write_roster_manifest "${mode}"
    before="$(get_roster_digest)"

    run_roster_update
    [[ "${status}" -eq "${want}" && "${output}" == *"${line}"* ]] \
      || { echo "${name}: status ${status}"; echo "${output}"; return 1; }
    [[ "$(get_roster_digest)" != "${before}" ]] || { echo "${name}: the update changed nothing"; return 1; }
    restore_only_cycle || { echo "${name}"; return 1; }
    [[ "$(get_roster_digest)" == "${before}" ]] \
      || { echo "${name}"; diff <(printf '%s\n' "${before}") <(get_roster_digest); return 1; }
  done
}

@test "the update after one that failed and was taken back keeps the user's roster lines" {
  local rel
  seed_edited_roster_install
  write_roster_manifest rw
  run_roster_update
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
  restore_only_cycle || return 1

  write_roster_manifest
  run_roster_update
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  run jq -r '.agents["dev-a"] | .scope, .domains[]' "${INSTALL}/agent-registry.json"
  [[ "${output}" == $'USER\nvendor-new' ]] || { echo "${output}"; return 1; }
  while IFS= read -r rel; do
    grep -q 'user-x' "${INSTALL}/${rel}" || { echo "the user's name is gone from ${rel}"; return 1; }
    ! grep -q 'legacy-y' "${INSTALL}/${rel}" || { echo "${rel} keeps a name the release dropped"; return 1; }
  done < <(roster_quartet_manifest_rows)
}

@test "taking an update back refuses a roster file whose base snapshot is a link and restores the others" {
  local rel="agent-registry.json" row name target snapshot entry landed others
  local rows=(
    "a link to a file|held"
    "a link to nothing|absent"
  )
  entry="${STATE}/update-state/base-roster/${rel}"
  seed_edited_roster_install
  write_roster_manifest
  others="$(get_roster_digest | grep -vF "${rel}")"
  run_roster_update
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  landed="$(get_roster_digest | grep -F "${rel}")"
  snapshot="$(printf '%s\n' "${INSTALL}/agents-bak/"*"/${rel}.base.bak")"
  mv -- "${snapshot}" "${WORK}/held"

  for row in "${rows[@]}"; do
    IFS='|' read -r name target <<<"${row}"
    ln -sfn -- "${WORK}/${target}" "${snapshot}"
    if restore_only_cycle; then echo "${name}: not refused: ${output}"; return 1; fi
    [[ "${status}" -eq 10 && "${output}" == *"${rel} REFUSED (reason=image-symlink)"* ]] \
      || { echo "${name}: status ${status}: ${output}"; return 1; }
    # Neither half moves: a restored file over the release's base entry would hide what the release changed.
    [[ ! -L "${entry}" && "$(get_roster_digest | grep -F "${rel}")" == "${landed}" ]] \
      || { echo "${name}: the refused file or its entry changed"; get_roster_digest; return 1; }
    [[ "$(get_roster_digest | grep -vF "${rel}")" == "${others}" ]] \
      || { echo "${name}: another roster file was not restored"; get_roster_digest; return 1; }
  done
}

@test "a roster file whose base entry cannot be copied aside is not merged" {
  # A cp that fails on the entry's copy alone: every other copy of the run is the real one.
  mkdir -p "${WORK}/bin"
  cat >"${WORK}/bin/cp" <<STUB
#!/bin/sh
case "\$*" in *agent-registry.json.base.bak*) exit 1 ;; esac
exec "$(command -v cp)" "\$@"
STUB
  chmod +x "${WORK}/bin/cp"
  local before sibling="hooks/lib/styleref-roster.sh"
  seed_edited_roster_install
  write_roster_manifest
  before="$(get_roster_digest | grep agent-registry.json)"

  PATH="${WORK}/bin:${PATH}" run_roster_update
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"WARN: "*"agent-registry.json"*"left at its local version"* ]] || { echo "${output}"; return 1; }
  [[ "$(get_roster_digest | grep agent-registry.json)" == "${before}" ]] || { get_roster_digest; return 1; }
  grep -q 'vendor-new' "${INSTALL}/${sibling}" || { echo "${sibling} was not merged"; return 1; }
}

@test "a roster path whose shape does not read is DECLINED, left byte-identical, and named" {
  seed_roster_quartet "${STATE}/update-state/base-roster" "vendor-old" dev-a
  seed_roster_quartet "${INSTALL}" "vendor-old" dev-a
  seed_roster_quartet "${NEWSRC}" "vendor-new" dev-a
  # A SECOND brace-delimited list makes the markdown slot ambiguous, which is the
  # reader's refusal rather than a merge outcome — the one shape failure a live
  # file can carry without being invalid markdown.
  printf '\nAlso loads when agent_scope ∈ {DEV}\n' >>"${INSTALL}/scoped/scope-dev.md"
  local before
  before="$(cat "${INSTALL}/scoped/scope-dev.md")"
  seed_file "${INSTALL}" "agents/dev-a.md" "a"
  seed_file "${NEWSRC}" "agents/dev-a.md" "a"
  seed_baseline "${STATE}/update-state" "agents/dev-a.md"
  write_manifest "${WORK}/manifest.json" $(roster_quartet_manifest_rows)

  run_roster_update
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [[ "$output" == *"DECLINED scoped/scope-dev.md"* ]] || { echo "$output"; return 1; }
  [ "$(cat "${INSTALL}/scoped/scope-dev.md")" = "${before}" ] || return 1
  # The decline is per-path: the siblings still took the release.
  grep -q 'vendor-new' "${INSTALL}/hooks/lib/styleref-roster.sh" || return 1
}

@test "a run changing none of the four roster paths touches none of them" {
  seed_roster_quartet "${STATE}/update-state/base-roster" "vendor-old" dev-a
  seed_roster_quartet "${INSTALL}" "vendor-old" dev-a
  seed_roster_quartet "${NEWSRC}" "vendor-old" dev-a
  seed_file "${INSTALL}" "agents/dev-a.md" "a"
  seed_file "${NEWSRC}" "agents/dev-a.md" "a"
  seed_file "${INSTALL}" "scripts/tool.sh" "old tool"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new tool"
  seed_baseline "${STATE}/update-state" "agents/dev-a.md"
  local rel before_all=""
  while IFS= read -r rel; do
    before_all="${before_all}${rel}:$(sha256_of "${INSTALL}/${rel}")"$'\n'
  done < <(roster_quartet_manifest_rows)
  write_manifest "${WORK}/manifest.json" $(roster_quartet_manifest_rows) 'scripts/tool.sh'

  run_roster_update
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [ "$(cat "${INSTALL}/scripts/tool.sh")" = "new tool" ] || return 1
  local after_all=""
  while IFS= read -r rel; do
    after_all="${after_all}${rel}:$(sha256_of "${INSTALL}/${rel}")"$'\n'
  done < <(roster_quartet_manifest_rows)
  [ "${before_all}" = "${after_all}" ] || { echo "a roster path moved on a no-change run"; return 1; }
  [[ "$output" != *"roster merged + applied"* ]] || return 1
  [[ "$output" != *"DECLINED"* ]] || return 1
}

# Integrity of the release files the two merges read. They never pass through the byte-swap's
# staging, so a run compares them with the manifest before it writes anything.

# One release changing a byte-swapped file, an agent body and all four roster files, and adding an
# agent; the install lacks one roster file. Every release file says "vendor-new".
seed_merge_claimed_release() {
  seed_roster_quartet "${STATE}/update-state/base-roster" "vendor-old" dev-a
  seed_roster_quartet "${INSTALL}" "vendor-old" dev-a
  mv -- "${INSTALL}/hooks/inject-scope-rules.sh" "${STATE}/withheld-hook"
  seed_roster_quartet "${NEWSRC}" "vendor-new" dev-a dev-new
  seed_file "${INSTALL}" "agents/dev-a.md" "${GOAL_LOCAL}"
  seed_base_store "dev-a.md" "${GOAL_BASE}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${GOAL_RELEASE/NEW vendor rules/vendor-new rules}"
  seed_file "${NEWSRC}" "agents/dev-new.md" "# dev-new vendor-new"
  seed_file "${INSTALL}" "scripts/tool.sh" "tool vendor-old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "tool vendor-new"
  seed_baseline "${STATE}/update-state" "agents/dev-a.md"
  # shellcheck disable=SC2046  # one word per manifest row by design
  write_manifest "${WORK}/manifest.json" $(roster_quartet_manifest_rows) \
    'agents/dev-a.md' 'agents/dev-new.md' 'scripts/tool.sh'
}

# Checksum and path of every file under the install and the updater's state.
get_written_digest() {
  find "${INSTALL}" "${STATE}" -type f -exec cksum {} + | LC_ALL=C sort
}

@test "a merge-claimed release file missing or off its manifest hash refuses the run before anything is written" {
  # name | what is done to the release after its manifest was written | path | the byte-swap has work
  local rows=(
    "control: a byte-swapped file off its hash|damage|scripts/tool.sh|1"
    "an installed agent's body off its hash|damage|agents/dev-a.md|1"
    "an agent body off its hash in a release that swaps no file|damage|agents/dev-a.md|0"
    "a release-only agent's body off its hash|damage|agents/dev-new.md|1"
    "an agent body listed without a hash|unhash|agents/dev-a.md|1"
    "an installed roster file off its hash|damage|agent-registry.json|1"
    "a roster file the install lacks off its hash|damage|hooks/inject-scope-rules.sh|1"
    "a roster file off its hash in a release that swaps no file|damage|scoped/scope-dev.md|0"
    "a roster file the manifest does not list|unlist|hooks/lib/styleref-roster.sh|1"
    "a listed release-only agent the release tree lacks|drop|agents/dev-new.md|1"
    "a listed roster file the release tree lacks in a release that swaps no file|drop|agent-registry.json|0"
    "an installed agent's body that is a link to nothing|dangle|agents/dev-a.md|1"
  )
  local top="${WORK}" row name change rel has_swap before i=0
  # Per-row sandbox in locals: teardown keeps the whole test's WORK.
  local WORK INSTALL NEWSRC STATE
  for row in "${rows[@]}"; do
    IFS='|' read -r name change rel has_swap <<<"${row}"
    i=$((i + 1))
    WORK="${top}/row-${i}"
    INSTALL="${WORK}/install" NEWSRC="${WORK}/newsrc" STATE="${WORK}/state"
    seed_merge_claimed_release
    [[ "${has_swap}" -eq 1 ]] || cp -- "${NEWSRC}/scripts/tool.sh" "${INSTALL}/scripts/tool.sh"
    case "${change}" in
      damage) printf '\n' >>"${NEWSRC}/${rel}" ;;
      unhash) jq --arg p "${rel}" 'del(.hashes[$p])' "${WORK}/manifest.json" >"${WORK}/changed" && cp -- "${WORK}/changed" "${WORK}/manifest.json" ;;
      unlist) jq --arg p "${rel}" 'del(.hashes[$p]) | .files -= [$p]' "${WORK}/manifest.json" >"${WORK}/changed" && cp -- "${WORK}/changed" "${WORK}/manifest.json" ;;
      drop) mv -- "${NEWSRC}/${rel}" "${WORK}/dropped" ;;
      dangle) mv -- "${NEWSRC}/${rel}" "${WORK}/dropped" && ln -s -- "${WORK}/absent" "${NEWSRC}/${rel}" ;;
    esac
    before="$(get_written_digest)"

    run_update

    [[ "${status}" -eq 1 && "${output}" == *"FATAL: per-file hash verification failed — corrupt download, refusing to apply"* ]] \
      || { echo "${name}: status ${status}"; echo "${output}"; return 1; }
    [[ "$(get_written_digest)" == "${before}" ]] \
      || { echo "${name}: files written by a refused run"; diff <(printf '%s\n' "${before}") <(get_written_digest); return 1; }
  done
}

@test "a release at its manifest hashes still merges its agent bodies and roster files" {
  seed_merge_claimed_release

  run_update

  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
  [[ "$(cat "${INSTALL}/agents/dev-a.md")" == *"local learned goal"*"vendor-new rules"* ]] || { echo "$output"; return 1; }
  local rel
  while IFS= read -r rel; do
    grep -q 'vendor-new' "${INSTALL}/${rel}" || { echo "${rel} did not take the release"; echo "$output"; return 1; }
  done < <(roster_quartet_manifest_rows; printf '%s\n' 'agents/dev-new.md' 'scripts/tool.sh')
}

# Containment precondition: a files[] entry or modes key resolving outside the install
# root fails the WHOLE run before any staging. The root sits one level down so an
# escaping target stays inside the per-test dir.
containment_sandbox() {
  sweep_sandbox
  INSTALL="${WORK}/nest/install"
  mkdir -p "${INSTALL}"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  seed_file "${NEWSRC}" "escaped.sh" "escaped payload"
}

# Manifest whose escaping row `lnk/../../escaped.sh` resolves to a REAL hashed source:
# the release tree ships `lnk` as a link two levels under ${WORK}/src, so the source
# read climbs to ${WORK}/src/escaped.sh while the staging and install sides climb
# through real dirs. Old code therefore stages and swaps the row instead of refusing
# it for an unrelated reason; its install target is ${WORK}/nest/escaped.sh.
write_escaping_files_manifest() {
  seed_file "${WORK}/src" "escaped.sh" "escaped payload"
  mkdir -p "${WORK}/src/a/b"
  ln -s "${WORK}/src/a/b" "${NEWSRC}/lnk"
  write_manifest "${WORK}/base.json" "scripts/tool.sh" "escaped.sh"
  jq '.files |= map(if . == "escaped.sh" then "lnk/../../escaped.sh" else . end)
      | .hashes["lnk/../../escaped.sh"] = .hashes["escaped.sh"] | del(.hashes["escaped.sh"])' \
    "${WORK}/base.json" >"${WORK}/manifest.json"
}

@test "containment: an escaping files[] entry fails the run with exit 17 and writes nothing" {
  containment_sandbox
  write_escaping_files_manifest

  run_update_sweep

  [ "${status}" -eq 17 ] || { echo "${output}"; return 1; }
  [[ "${output}" == *'manifest key escapes the install root: lnk/../../escaped.sh'* ]] || { echo "${output}"; return 1; }
  [ ! -e "${WORK}/nest/escaped.sh" ] || { echo "written outside the root"; return 1; }
  [ "$(cat "${INSTALL}/scripts/tool.sh")" = "old" ] || { echo "half-applied install"; return 1; }
}

@test "containment: an escaping modes key fails the run with exit 17 and chmods nothing" {
  containment_sandbox
  seed_file "${WORK}/nest" "escaped.sh" "outside file"
  chmod 600 "${WORK}/nest/escaped.sh"
  write_manifest_with_modes "${WORK}/base.json" "scripts/tool.sh"
  jq '.modes["../escaped.sh"] = "755"' "${WORK}/base.json" >"${WORK}/manifest.json"

  run_update_sweep

  [ "${status}" -eq 17 ] || { echo "${output}"; return 1; }
  [[ "${output}" == *'manifest key escapes the install root: ../escaped.sh'* ]] || { echo "${output}"; return 1; }
  [ "$(mode_of "${WORK}/nest/escaped.sh")" = "600" ] \
    || { echo "chmod reached outside the root"; return 1; }
  [ "$(cat "${INSTALL}/scripts/tool.sh")" = "old" ] || { echo "half-applied install"; return 1; }
}

@test "containment: a headless refusal closes the job row failed with exit 17" {
  containment_sandbox
  # Every post-step effect is seamed, so a run that is NOT refused cannot restart the
  # live monitor or reach launchd.
  write_mock_psql "${WORK}/psql"
  write_mock_claude "${WORK}/claude"
  write_mock_npm "${WORK}/npm"
  write_mock_launchctl "${WORK}/launchctl"
  write_escaping_files_manifest

  run env \
    GA_ROOT="${INSTALL}" \
    GA_TARGET_HOME="${FARM}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_TRASH_DIR="${TRASH}" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_PSQL="${WORK}/psql" \
    PSQL_LOG="${WORK}/psql.log" \
    ATRIUM_UPDATE_CLAUDE_BIN="${WORK}/claude" \
    ATRIUM_UPDATE_MONITOR_PLIST="${WORK}/nonexistent-monitor.plist" \
    ATRIUM_UPDATE_ONESHOT_PLIST="${WORK}/oneshot.plist" \
    ATRIUM_UPDATE_MONITOR_DIR="${WORK}/nonexistent-monitor" \
    ATRIUM_UPDATE_NPM="${WORK}/npm" \
    ATRIUM_UPDATE_LAUNCHCTL="${WORK}/launchctl" \
    LAUNCHCTL_LOG="${WORK}/launchctl.log" \
    ATRIUM_UPDATE_LAUNCH_AGENTS_DIR="${WORK}/LaunchAgents" \
    ATRIUM_UPDATE_RENDER_LAUNCHD="${WORK}/nonexistent-render-launchd.sh" \
    ATRIUM_UPDATE_RENDER_MONITOR_ENV="${WORK}/nonexistent-render-env.sh" \
    bash "${SKILL}" --headless

  [ "${status}" -eq 17 ] || { echo "${output}"; return 1; }
  grep -q "fr=aborted (exit=17)" "${WORK}/psql.log" || { cat "${WORK}/psql.log"; return 1; }
  [ ! -e "${WORK}/nest/escaped.sh" ] || return 1
}

# Apply of a changed scripts/tool.sh beside a shipped hooks/pricing.json, with the
# pricing-roster checker stubbed: it logs its argument to check.log in ${GATE_DIR} (set to ${WORK} when unset), prints
# $CHECK_OUT and exits $CHECK_RC. psql is the mock, so the DB-enabled arm is reachable
# without a database. PRICING_SHIPPED=0 leaves pricing.json out of the release.
run_pricing_gate_apply() {
  GATE_DIR="${GATE_DIR:-${WORK}}"
  write_mock_psql "${WORK}/psql"
  cat >"${WORK}/check-stub" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$1" >>"${CHECK_LOG}"
[[ -n "${CHECK_OUT}" ]] && printf '%s\n' "${CHECK_OUT}"
exit "${CHECK_RC}"
STUB
  chmod +x "${WORK}/check-stub"
  local rels=("scripts/tool.sh")
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  if [[ "${PRICING_SHIPPED:-1}" -eq 1 ]]; then
    seed_file "${INSTALL}" "hooks/pricing.json" '{"models":{}}'
    seed_file "${NEWSRC}" "hooks/pricing.json" '{"models":{}}'
    rels+=("hooks/pricing.json")
  fi
  write_manifest "${GATE_DIR}/manifest.json" "${rels[@]}"
  [[ -z "${PRICING_TAMPER:-}" ]] || printf 'tampered' >"${NEWSRC}/hooks/pricing.json"
  run --separate-stderr env -u GA_SKIP_DB_SETUP -u ATRIUM_UPDATE_DB -u ATRIUM_UPDATE_ALLOW_UNPRICED \
    GA_SKIP_DB_SETUP="${SKIP_DB:-}" \
    ATRIUM_UPDATE_ALLOW_UNPRICED="${ALLOW_UNPRICED:-}" \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${GATE_DIR}/manifest.json" \
    ATRIUM_UPDATE_PSQL="${WORK}/psql" \
    ATRIUM_UPDATE_PRICING_CHECK="${WORK}/check-stub" \
    CHECK_LOG="${GATE_DIR}/check.log" CHECK_RC="${CHECK_RC:-0}" CHECK_OUT="${CHECK_OUT:-}" \
    bash "${SKILL}"
}

@test "the pricing-roster gate refuses an apply only on a verdict of unpriced ids, before any file is swapped" {
  # name | checker rc | override | db opt-out | shipped | tampered | want status | applied | checked | stderr needle
  local rows=(
    "every id priced|0|||1||0|1|1|"
    "unpriced ids refuse with the named code|3|||1||19|0|1|claude-new-9-9"
    "the override applies past unpriced ids|3|1||1||0|1|1|ATRIUM_UPDATE_ALLOW_UNPRICED"
    "a database without a verdict warns and applies|4|||1||0|1|1|no verdict"
    "a check that cannot run warns and applies|127|||1||0|1|1|no verdict"
    "the DB opt-out skips the check|3||1|1||0|1|0|database opt-out"
    "a release without pricing.json skips the check|3|||0||0|1|0|ships no hooks/pricing.json"
    "a release pricing.json off its manifest hash is refused|0|||1|1|1|0|0|hash"
  )
  local row name want_status want_applied want_checked needle applied checked i=0
  for row in "${rows[@]}"; do
    IFS='|' read -r name CHECK_RC ALLOW_UNPRICED SKIP_DB PRICING_SHIPPED PRICING_TAMPER \
      want_status want_applied want_checked needle <<<"${row}"
    [[ -n "${PRICING_SHIPPED}" ]] || PRICING_SHIPPED=1
    CHECK_OUT=$'claude-new-9-9\nclaude-other-9-9'
    i=$((i + 1))
    GATE_DIR="${WORK}/gate-row-${i}"
    INSTALL="${GATE_DIR}/install" NEWSRC="${GATE_DIR}/newsrc" STATE="${GATE_DIR}/state"
    mkdir -p -- "${INSTALL}" "${NEWSRC}" "${STATE}"
    run_pricing_gate_apply
    [[ "${status}" -eq "${want_status}" ]] || {
      echo "${name}: status ${status}"
      echo "${stderr}"
      return 1
    }
    applied=0
    [[ "$(cat "${INSTALL}/scripts/tool.sh")" != "new content" ]] || applied=1
    [[ "${applied}" -eq "${want_applied}" ]] || {
      echo "${name}: applied=${applied}"
      echo "${stderr}"
      return 1
    }
    checked=0
    [[ ! -s "${GATE_DIR}/check.log" ]] || checked=1
    [[ "${checked}" -eq "${want_checked}" ]] || {
      echo "${name}: checked=${checked}"
      echo "${stderr}"
      return 1
    }
    [[ -z "${needle}" || "${stderr}" == *"${needle}"* ]] || {
      echo "${name}: stderr lacks ${needle}"
      echo "${stderr}"
      return 1
    }
  done
}

@test "the pricing-roster gate checks the release's own pricing.json and records each unpriced verdict durably" {
  CHECK_RC=3 CHECK_OUT=$'claude-new-9-9\nclaude-other-9-9'
  run_pricing_gate_apply
  [[ "${status}" -eq 19 ]] || {
    echo "${stderr}"
    return 1
  }
  [[ "$(cat "${GATE_DIR}/check.log")" == */new/hooks/pricing.json ]] || {
    cat "${GATE_DIR}/check.log"
    return 1
  }
  local ledger
  ledger="$(find "${WORK}" -name pricing-roster.log -print)"
  [[ -n "${ledger}" ]] || {
    echo "no pricing-roster.log under ${WORK}"
    return 1
  }
  grep -q 'refused.*claude-new-9-9 claude-other-9-9' "${ledger}" || {
    cat "${ledger}"
    return 1
  }
}

# Apply of a changed scripts/tool.sh beside one arriving migration (MIG_SQL) under the real migration
# contract checker. MIG_INSTALLED names a migration already on the install; MIG_SAME names a second
# migration that arrives in the same update. GA_SKIP_DB_SETUP keeps the run off any database; the
# monitor build the arriving migration triggers runs `true` in place of npm.
run_migration_gate_apply() {
  local migrations="monitor/prisma/migrations" rels=("scripts/tool.sh")
  local arriving="${migrations}/20270102000000_drop_meadow/migration.sql"
  seed_file "${INSTALL}" "scripts/tool.sh" "old"
  seed_file "${NEWSRC}" "scripts/tool.sh" "new content"
  seed_file "${INSTALL}" "${migrations}/20260101000000_init/migration.sql" "CREATE TABLE t (meadow int);"
  seed_file "${NEWSRC}" "${migrations}/20260101000000_init/migration.sql" "CREATE TABLE t (meadow int);"
  rels+=("${migrations}/20260101000000_init/migration.sql")
  if [[ -n "${MIG_INSTALLED:-}" ]]; then
    seed_file "${INSTALL}" "${migrations}/${MIG_INSTALLED}/migration.sql" "-- reads of meadow stop here"
    seed_file "${NEWSRC}" "${migrations}/${MIG_INSTALLED}/migration.sql" "-- reads of meadow stop here"
    rels+=("${migrations}/${MIG_INSTALLED}/migration.sql")
  fi
  if [[ -n "${MIG_SAME:-}" ]]; then
    seed_file "${NEWSRC}" "${migrations}/${MIG_SAME}/migration.sql" "-- reads of meadow stop here"
    rels+=("${migrations}/${MIG_SAME}/migration.sql")
  fi
  seed_file "${NEWSRC}" "${arriving}" "${MIG_SQL}"
  rels+=("${arriving}")
  write_manifest "${WORK}/manifest.json" "${rels[@]}"
  run --separate-stderr env -u ATRIUM_UPDATE_ALLOW_DESTRUCTIVE_MIGRATION -u ATRIUM_UPDATE_MIGRATION_CHECK \
    GA_SKIP_DB_SETUP=1 \
    ATRIUM_UPDATE_ALLOW_DESTRUCTIVE_MIGRATION="${ALLOW_DESTRUCTIVE:-}" \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_NPM=true \
    bash "${SKILL}"
}

@test "the migration contract gate refuses an arriving destructive migration before any file is swapped, unless its expand half is installed" {
  local drop='ALTER TABLE t DROP COLUMN meadow;'
  local marked='-- contract-of: 20270101000000_expand_meadow\nALTER TABLE t DROP COLUMN meadow;'
  # name | sql (printf %b) | installed expand | expand in the same update | override | want status | applied | stderr needle
  local rows=(
    "an additive migration applies|ALTER TABLE t ADD COLUMN harbor int;||||0|1|none drops or renames"
    "an unmarked column drop is refused with the named code|${drop}||||20|0|no '-- contract-of:' line"
    "a contract half whose expand half is installed applies|${marked}|20270101000000_expand_meadow|||0|1|none drops or renames"
    "a contract half arriving with its expand half is refused|${marked}||20270101000000_expand_meadow||20|0|arrives in this same update"
    "the override applies past an unmarked column drop|${drop}|||1|0|1|ATRIUM_UPDATE_ALLOW_DESTRUCTIVE_MIGRATION set"
  )
  local row name want_status want_applied needle applied i=0
  for row in "${rows[@]}"; do
    IFS='|' read -r name MIG_SQL MIG_INSTALLED MIG_SAME ALLOW_DESTRUCTIVE want_status want_applied needle <<<"${row}"
    MIG_SQL="$(printf '%b' "${MIG_SQL}")"
    i=$((i + 1))
    WORK="${BATS_TEST_TMPDIR:?}/gate-row-${i}"
    INSTALL="${WORK}/install" NEWSRC="${WORK}/newsrc" STATE="${WORK}/state"
    mkdir -p -- "${INSTALL}" "${NEWSRC}" "${STATE}"
    run_migration_gate_apply
    [[ "${status}" -eq "${want_status}" ]] || {
      echo "${name}: status ${status}"
      echo "${stderr}"
      return 1
    }
    applied=0
    [[ "$(cat "${INSTALL}/scripts/tool.sh")" != "new content" ]] || applied=1
    [[ "${applied}" -eq "${want_applied}" ]] || {
      echo "${name}: applied=${applied}"
      echo "${stderr}"
      return 1
    }
    [[ "${stderr}" == *"${needle}"* ]] || {
      echo "${name}: stderr lacks ${needle}"
      echo "${stderr}"
      return 1
    }
  done
}

# One release differing from the install in a byte-swapped file and an agent body, the two merge surfaces.
# $1 = installed version; empty → an install root without a manifest.
seed_downgrade_pair() {
  seed_file "${INSTALL}" "scripts/tool.sh" "installed tool"
  seed_file "${NEWSRC}" "scripts/tool.sh" "released tool"
  seed_file "${INSTALL}" "agents/dev-a.md" "${GOAL_LOCAL}"
  seed_file "${NEWSRC}" "agents/dev-a.md" "${GOAL_RELEASE}"
  seed_base_store "dev-a.md" "${GOAL_BASE}"
  seed_baseline "${STATE}/update-state" "agents/dev-a.md"
  [[ -z "$1" ]] || INSTALLED_VERSION="$1" seed_installed_manifest "scripts/tool.sh" "agents/dev-a.md"
  write_manifest "${WORK}/manifest.json" "scripts/tool.sh" "agents/dev-a.md"
}

# Run the updater with the given flags and ALLOW as GA_ALLOW_DOWNGRADE. Every effect past the file swap is
# seamed, so a headless run that is not refused reaches neither launchd nor the live monitor.
run_downgrade_update() {
  write_mock_psql "${WORK}/psql"
  write_mock_claude "${WORK}/claude"
  write_mock_npm "${WORK}/npm"
  write_mock_launchctl "${WORK}/launchctl"
  run --separate-stderr env \
    HOME="${WORK}/home" \
    GA_ALLOW_DOWNGRADE="${ALLOW:-}" \
    GA_SKIP_DB_SETUP=1 \
    GA_ROOT="${INSTALL}" \
    AUTOAGENT_REPORTS_DIR="${STATE}/daemon-reports" \
    AUTOAGENT_BACKUP_DIR="${STATE}/agents-bak" \
    ATRIUM_UPDATE_STATE_DIR="${STATE}/update-state" \
    ATRIUM_UPDATE_TRASH_DIR="${WORK}/trash" \
    ATRIUM_UPDATE_SRC_DIR="${NEWSRC}" \
    ATRIUM_UPDATE_SRC_MANIFEST="${WORK}/manifest.json" \
    ATRIUM_UPDATE_PSQL="${WORK}/psql" \
    PSQL_LOG="${WORK}/psql.log" \
    ATRIUM_UPDATE_CLAUDE_BIN="${WORK}/claude" \
    ATRIUM_UPDATE_MONITOR_PLIST="${WORK}/nonexistent-monitor.plist" \
    ATRIUM_UPDATE_ONESHOT_PLIST="${WORK}/oneshot.plist" \
    ATRIUM_UPDATE_MONITOR_DIR="${WORK}/nonexistent-monitor" \
    ATRIUM_UPDATE_NPM="${WORK}/npm" \
    ATRIUM_UPDATE_LAUNCHCTL="${WORK}/launchctl" \
    ATRIUM_UPDATE_LAUNCH_AGENTS_DIR="${WORK}/LaunchAgents" \
    ATRIUM_UPDATE_RENDER_LAUNCHD="${WORK}/nonexistent-render-launchd.sh" \
    ATRIUM_UPDATE_RENDER_MONITOR_ENV="${WORK}/nonexistent-render-env.sh" \
    bash "${SKILL}" "$@"
}

DOWNGRADE_REFUSAL='The release (1.0.0) is older than the installed version (2.0.0). No installed file was changed. To install it anyway, run "glass-atrium update --allow-downgrade" in a terminal.'

@test "a release older than the install changes no file and ends with its own status, unless the run asks for it" {
  # name | installed version | GA_ALLOW_DOWNGRADE | flag | release files differ | want status | stderr needle
  local rows=(
    "an older release is refused|2.0.0|||1|21|FATAL: ${DOWNGRADE_REFUSAL}"
    "an older release that swaps no file is refused|2.0.0|||0|21|FATAL: ${DOWNGRADE_REFUSAL}"
    "a control character in a version is printed quoted|2.0.0-\\u001b[2K|||1|21|installed version (\$'2.0.0-\\E[2K')"
    "the variable opts in at 1 alone|2.0.0|0||1|21|FATAL: ${DOWNGRADE_REFUSAL}"
    "the flag lets an older release through|2.0.0||--allow-downgrade|1|0|: 2.0.0 -> 1.0.0 (--allow-downgrade)."
    "the variable lets an older release through|2.0.0|1||1|0|: 2.0.0 -> 1.0.0 (--allow-downgrade)."
    "an equal release applies|1.0.0|||1|0|"
    "a newer release applies|0.9.0|||1|0|"
    "a version without an order applies with a note|nightly|||1|0|Cannot order versions 'nightly' and '1.0.0' — downgrade check skipped."
    "an install without a manifest applies with a note||||1|0|Cannot order versions 'unknown' and '1.0.0' — downgrade check skipped."
  )
  local top="${WORK}" row name installed ALLOW flag differs want needle before i=0
  # Per-row sandbox in locals: teardown keeps the whole test's WORK.
  local WORK INSTALL NEWSRC STATE
  for row in "${rows[@]}"; do
    IFS='|' read -r name installed ALLOW flag differs want needle <<<"${row}"
    i=$((i + 1))
    WORK="${top}/row-${i}"
    INSTALL="${WORK}/install" NEWSRC="${WORK}/newsrc" STATE="${WORK}/state"
    seed_downgrade_pair "${installed}"
    [[ "${differs}" -eq 1 ]] || cp -- "${NEWSRC}/scripts/tool.sh" "${INSTALL}/scripts/tool.sh"
    before="$(get_written_digest)"

    run_downgrade_update ${flag:+"${flag}"}

    [[ "${status}" -eq "${want}" && "${stderr}" == *"${needle}"* ]] \
      || { echo "${name}: status ${status}, want ${want} with: ${needle}"; echo "${stderr}"; return 1; }
    if [[ "${want}" -eq 21 ]]; then
      [[ "$(get_written_digest)" == "${before}" ]] \
        || { echo "${name}: files written by a refused run"; diff <(printf '%s\n' "${before}") <(get_written_digest); return 1; }
      continue
    fi
    [[ "$(cat "${INSTALL}/scripts/tool.sh")" == "released tool" && "$(jq -r '.version' "${INSTALL}/manifest.json")" == "1.0.0" ]] \
      || { echo "${name}: not applied"; echo "${stderr}"; return 1; }
    [[ -n "${needle}" || ! "${stderr}" =~ (older\ than|Downgrading|Cannot\ order) ]] \
      || { echo "${name}: a downgrade line on a forward update"; echo "${stderr}"; return 1; }
  done
}

@test "headless: an older release closes the job row with the refusal, and the environment's opt-in is not read" {
  seed_downgrade_pair 2.0.0
  local before
  before="$(get_written_digest)"

  ALLOW=1 run_downgrade_update --headless

  [[ "${status}" -eq 21 ]] || { echo "status ${status}"; echo "${stderr}"; return 1; }
  [[ "$(get_written_digest)" == "${before}" ]] || { echo "files written by a refused run"; return 1; }
  [[ "$(grep -c "SET status = 'failed'" "${WORK}/psql.log")" -eq 1 ]] \
    && grep -qF -- "-v fr=${DOWNGRADE_REFUSAL}" "${WORK}/psql.log" \
    || { echo "no single failed row with the refusal"; cat "${WORK}/psql.log"; return 1; }
}

@test "usage: --allow-downgrade is refused with --headless in either order and with a mode that applies no release" {
  seed_downgrade_pair 2.0.0
  local row before
  before="$(get_written_digest)"
  for row in "--headless --allow-downgrade" "--allow-downgrade --headless" "--allow-downgrade --render-oneshot"; do
    run_downgrade_update "${row% *}" "${row#* }"
    [[ "${status}" -eq 2 && "${stderr}" == *"] --allow-downgrade is "* ]] \
      || { echo "${row}: status ${status}"; echo "${stderr}"; return 1; }
    [[ "$(get_written_digest)" == "${before}" && ! -e "${WORK}/psql.log" ]] \
      || { echo "${row}: a refused call wrote"; return 1; }
  done
}
