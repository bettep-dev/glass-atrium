#!/usr/bin/env bats
# Update-state engine coverage. Three parts of the engine are covered here:
#   - capture_install_baseline — the base@install hash baseline AND the NEW
#        base-content STORE (the region TEXT a real 3-way merge needs; the hash
#        manifest alone cannot supply it). Asserts the store is seeded basename-keyed
#        under <state-dir>/base-agents/ (the editable_merge.base_store_dir layout that
#        load_base_text CONSUMES), and that re-capturing after a body change re-seeds
#        it (hash changes — never a stale base anchor). The roster files get their
#        entries under <state-dir>/base-roster/, keyed by manifest path.
#   - teardown_update_state — the baseline (recovery state) is KEPT unless
#        --purge-config, and no other file under the state dir is touched.
#   - doctor section-9 — the update-system advisory carries no daemon-pause line;
#        writer serialization is the apply-lock alone, so there is no flag to report.
#
# Isolation strategy (two seams, both hermetic):
#   * the capture and teardown rows drive SOURCED engine functions (capture_install_baseline /
#     teardown_update_state are NOT passthrough subcommands). To keep the lib's
#     `readonly GA_ROOT` from leaking between tests, each call runs in a CLEAN
#     subprocess (run-engine.sh) that sources + ga_init_env's fresh — the same
#     subprocess-isolation philosophy as install-prune.bats, and it keeps the
#     strict-mode ERR trap OUT of the Bats shell (sourced only inside the child).
#   * the doctor row drives the real `glass-atrium doctor` passthrough (run_doctor IS reachable
#     there), sandboxed via the GA_* / ATRIUM_* env overrides.
# Every path uses mktemp -d + teardown rm -rf — NEVER the live ~/.claude or the real
# ~/.glass-atrium/.update-state.
#
# Run via: bats test/install-update-state.bats
# Requires: bats >= 1.5.0, jq, python3 (doctor mtime probes), bash 3.2+

bats_require_minimum_version 1.5.0

REAL_GA_DIR="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
REAL_GA="${REAL_GA_DIR}/glass-atrium"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${REAL_GA_DIR}/scripts/lib/path-guard.sh"

setup() {
  load 'lib/bats-db-seal'
  ga_bats_db_seal
  # the doctor reads its drop log, rewire marker and auth reports under GA_DATA_ROOT → this test's own root
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR:?}/ga-data-root"
  mkdir -p "${GA_DATA_ROOT}/logs" "${GA_DATA_ROOT}/data"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v python3 >/dev/null 2>&1 || skip "python3 required (doctor mtime probes)"
  command -v shasum >/dev/null 2>&1 || skip "shasum required"
  [[ -f "${REAL_GA_DIR}/lib/ga-core.sh" ]] || skip "ga-core.sh not found: ${REAL_GA_DIR}"
  [[ -f "${REAL_GA}" ]] || skip "glass-atrium entry not found: ${REAL_GA}"

  SANDBOX="$(mktemp -d -t install-update-state-bats.XXXXXX)"
  GA_SANDBOX="${SANDBOX}/ga" # sandbox GA_ROOT — the agent SOURCE bodies live here
  TARGET="${SANDBOX}/target" # throwaway install target
  STATE="${SANDBOX}/state"   # update-state dir (baseline + base-agents)
  MANIFEST="${SANDBOX}/manifest.json"
  ENGINE_RUNNER="${SANDBOX}/run-engine.sh"
  mkdir -p "${GA_SANDBOX}/agents" "${TARGET}" "${STATE}"

  # Sandbox overrides consumed by ga_init_env + the update-system libs. GA_LIB_DIR points
  # their source at the REAL scripts/lib while GA_ROOT stays the sandbox; the
  # ATRIUM_* dir pins the baseline/base-content store into the sandbox.
  export REAL_GA_DIR GA_SANDBOX
  export GA_LIB_DIR="${REAL_GA_DIR}/scripts/lib"
  export GA_TARGET_HOME="${TARGET}"
  export GA_MANIFEST="${MANIFEST}"
  export ATRIUM_UPDATE_STATE_DIR="${STATE}"
  export EBATS_DRY="false"   # per-test override for DRY_RUN
  export EBATS_PURGE="false" # per-test override for PURGE_CONFIG

  # Skip 3 assertion-IRRELEVANT heavy doctor sections via the existing test-mode seams.
  # the doctor row asserts ONLY §9 advisory lines — never §8 manifest / auth self-test / §reports.
  mkdir -p "${SANDBOX}/bin" "${SANDBOX}/empty-reports"
  cat >"${SANDBOX}/bin/claude" <<'SH'
#!/bin/bash
echo OK
exit 0
SH
  chmod +x "${SANDBOX}/bin/claude"
  export GA_GENERATE_MANIFEST="${SANDBOX}/no-such-manifest-gen" # nonexistent → §8 SHA hashing skipped
  export GA_AUTH_CLAUDE_BIN="${SANDBOX}/bin/claude"             # echo-OK stub → no live claude -p network call
  export DOCTOR_AUTH_REPORTS_DIR="${SANDBOX}/empty-reports"     # empty dir → trivial daemon-reports scan

  # Clean-subprocess engine runner: a FRESH source + ga_init_env each invocation so
  # the lib's `readonly GA_ROOT` can never leak between tests, and the strict-mode
  # source stays isolated to this child (never the Bats shell). Reads its sandbox env
  # from the exported vars above. `"$@"` = the engine function + args to drive.
  cat >"${ENGINE_RUNNER}" <<'RUNNER'
#!/usr/bin/env bash
set -Eeuo pipefail
IFS=$'\n\t'
# shellcheck source=/dev/null
source "${REAL_GA_DIR}/lib/ga-core.sh"
ga_init_env "${GA_SANDBOX}"
DRY_RUN="${EBATS_DRY:-false}"
PURGE_CONFIG="${EBATS_PURGE:-false}"
"$@"
RUNNER
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# write a v1.0.0 manifest whose .files is the given relative-path list, with a
# placeholder hash per path (the store/teardown paths never verify the hash value).
write_manifest() {
  printf '%s\n' "$@" \
    | jq -R . \
    | jq -s '{version: "1.0.0", files: ., hashes: (reduce .[] as $p ({}; . + {($p): "hash-of-\($p)"}))}' \
      >"${MANIFEST}"
}

# drive a SOURCED engine function in a clean isolated subprocess (sets $status/$output).
run_engine() {
  run bash "${ENGINE_RUNNER}" "$@"
}

# lowercase 64-hex sha256 of a file (BSD/macOS shasum), first whitespace field only.
file_hash() {
  local out
  out="$(shasum -a 256 -- "$1")"
  printf '%s\n' "${out%% *}"
}

# === capture_install_baseline base-content store ======================

@test "capture_install_baseline seeds the hash baseline AND the base-content store" {
  printf 'AGENT BODY dev-x v1\n' >"${GA_SANDBOX}/agents/dev-x.md"
  mkdir -p "${GA_SANDBOX}/agents/sub"
  printf 'AGENT BODY nested v1\n' >"${GA_SANDBOX}/agents/sub/dev-z.md"
  write_manifest "agents/dev-x.md" "agents/sub/dev-z.md" "rules/glass-atrium/r.md"

  run_engine capture_install_baseline
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"base-content store seeded"* ]]

  # the hash-only baseline manifest (the spine anchor) is captured
  [[ -f "${STATE}/baseline-manifest.json" ]]
  # the NEW base-content store is seeded basename-keyed (flat AND nested agent files)
  [[ -f "${STATE}/base-agents/dev-x.md" ]]
  [[ -f "${STATE}/base-agents/dev-z.md" ]]
  # a NON-agent manifest entry is excluded from the store (rules/glass-atrium/*.md → not stored)
  [[ ! -e "${STATE}/base-agents/r.md" ]]
  # the stored body is the REAL base@install text (a true 3-way anchor, not a hash)
  [[ "$(cat "${STATE}/base-agents/dev-x.md")" == "AGENT BODY dev-x v1" ]]
  [[ "$(cat "${STATE}/base-agents/dev-z.md")" == "AGENT BODY nested v1" ]]
}

@test "re-capturing over a differing existing entry is REFUSED (live surface never re-seeds base)" {
  printf 'V1 body\n' >"${GA_SANDBOX}/agents/dev-x.md"
  write_manifest "agents/dev-x.md"

  run_engine capture_install_baseline
  [[ "${status}" -eq 0 ]]
  local h1
  h1="$(file_hash "${STATE}/base-agents/dev-x.md")"

  # post-first-install the source is the daemon-edited LIVE surface: re-seeding here
  # would set base:=live and turn live-only lines into vendor deletions.
  printf 'V2 CHANGED body\n' >"${GA_SANDBOX}/agents/dev-x.md"
  run_engine capture_install_baseline
  [[ "${status}" -eq 0 ]]
  local h2
  h2="$(file_hash "${STATE}/base-agents/dev-x.md")"

  [[ "${h1}" == "${h2}" ]] || return 1
  [[ "$(cat "${STATE}/base-agents/dev-x.md")" == "V1 body" ]] || return 1
  [[ "${output}" == *"REFUSED"* ]] && [[ "${output}" == *"1 existing entries refused"* ]]
}

@test "dry-run skips base@install capture entirely (no baseline, no store)" {
  printf 'V1\n' >"${GA_SANDBOX}/agents/dev-x.md"
  write_manifest "agents/dev-x.md"
  export EBATS_DRY="true"

  run_engine capture_install_baseline
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"dry-run"* ]]
  [[ ! -e "${STATE}/baseline-manifest.json" ]]
  [[ ! -d "${STATE}/base-agents" ]]
}

@test "a missing manifest agent source is counted + advisory, capture still succeeds" {
  printf 'present body\n' >"${GA_SANDBOX}/agents/present.md"
  # agents/ghost.md is in the manifest but has NO source file on disk
  write_manifest "agents/present.md" "agents/ghost.md"

  run_engine capture_install_baseline
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"source(s) missing"* ]]
  [[ -f "${STATE}/base-agents/present.md" ]]
  [[ ! -e "${STATE}/base-agents/ghost.md" ]] # the absent source is degraded, never faked
}

# === capture_install_baseline roster base entries =====================

# lay the shipped roster files into the sandbox install, under a manifest carrying their real hashes
install_shipped_roster() {
  local rel
  ROSTER=()
  while IFS= read -r rel; do
    ROSTER+=("${rel}")
    mkdir -p "${GA_SANDBOX}/$(dirname -- "${rel}")"
    cp -p "${REAL_GA_DIR}/${rel}" "${GA_SANDBOX}/${rel}"
  done <<<"$(bash -c 'source "$1"; spine_get_roster_paths' _ "${GA_LIB_DIR}/apply-spine.sh")"
  write_manifest "${ROSTER[@]}"
  for rel in "${ROSTER[@]}"; do set_shipped_hash "${rel}"; done
}

# record the installed file's present bytes as the release's: $1 = manifest path
set_shipped_hash() {
  jq --arg p "$1" --arg h "$(file_hash "${GA_SANDBOX}/$1")" '.hashes[$p] = $h' "${MANIFEST}" >"${MANIFEST}.next"
  mv -f "${MANIFEST}.next" "${MANIFEST}"
}

# merge one release over the edited install, through the store the install seeded: $1 = manifest path
# user edit: a name of their own in every slot + a changed value on the second member
# release: the first member removed + a changed value on the last one
merge_first_update() {
  python3 - "${REAL_GA_DIR}/autoagent/lib" "${GA_SANDBOX}" "${STATE}" "$1" <<'PY'
import sys
from pathlib import Path

lib, root, state, rel = sys.argv[1:]
sys.path.insert(0, lib)
sys.dont_write_bytecode = True
import roster_merge as rm

shape = rm.get_shape(rel)
shipped = (Path(root) / rel).read_text(encoding="utf-8")


def with_scope(value, scope):
    return {**value, "scope": scope} if isinstance(value, dict) else value


def get_own(value):  # a name-only slot carries the name as its payload
    return value if isinstance(value, dict) else "user-x"


live, release, expected, names = {}, {}, {}, {"user-x"}
for slot, members in rm.get_slot_members(shipped, shape).items():
    removed, edited, *_, changed = members
    names |= set(members)
    live[slot] = {
        **members,
        edited: with_scope(members[edited], "USER"),
        "user-x": get_own(members[edited]),
    }
    release[slot] = {**members, changed: with_scope(members[changed], "NEW")}
    del release[slot][removed]
    expected[slot] = {
        **release[slot],
        edited: live[slot][edited],
        "user-x": live[slot]["user-x"],
    }

candidate = rm.build_roster_candidate(
    rel,
    rm.set_slot_members(shipped, live, shape),
    rm.set_slot_members(shipped, release, shape),
    names,
    state_dir=state,
)
assert not candidate.bootstrapped, "merged without a base entry"
merged = rm.get_slot_members(candidate.text, shape)
assert merged == expected, f"merged {merged}\nexpected {expected}"
PY
}

@test "the first update of a fresh install merges every roster file from the body the install laid down" {
  local rel
  install_shipped_roster
  run_engine capture_install_baseline
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${#ROSTER[@]}" -gt 0 && -n "${ROSTER[0]}" ]] || {
    echo "no roster path declared"
    return 1
  }
  for rel in "${ROSTER[@]}"; do
    run merge_first_update "${rel}"
    [[ "${status}" -eq 0 ]] || {
      echo "${rel}: ${output}"
      return 1
    }
  done
}

@test "an install never takes a roster file that is not the release's as its base" {
  local rel row condition
  install_shipped_roster
  printf '# a line of the user\n' >>"${GA_SANDBOX}/scoped/scope-dev.md"
  mv "${GA_SANDBOX}/hooks/inject-scope-rules.sh" "${SANDBOX}/gone"
  jq 'del(.hashes["hooks/lib/styleref-roster.sh"])' "${MANIFEST}" >"${MANIFEST}.next"
  mv -f "${MANIFEST}.next" "${MANIFEST}"

  run_engine capture_install_baseline
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  cmp "${REAL_GA_DIR}/agent-registry.json" "${STATE}/base-roster/agent-registry.json" || return 1
  for row in 'edited|scoped/scope-dev.md' 'absent|hooks/inject-scope-rules.sh' \
    'no recorded hash|hooks/lib/styleref-roster.sh'; do
    condition="${row%%|*}" rel="${row#*|}"
    [[ ! -e "${STATE}/base-roster/${rel}" ]] || {
      echo "${condition}: ${rel} got an entry"
      return 1
    }
    [[ "${output}" == *"not the release's"*"${rel}"* ]] || {
      echo "${condition}: ${rel} not named: ${output}"
      return 1
    }
  done
}

@test "a repeated install moves a roster base entry only to a release body" {
  local rel="agent-registry.json"
  install_shipped_roster
  run_engine capture_install_baseline
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }

  jq '.agents["user-x"] = {scope: "DEV"}' "${REAL_GA_DIR}/${rel}" >"${GA_SANDBOX}/${rel}"
  run_engine capture_install_baseline
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  cmp "${REAL_GA_DIR}/${rel}" "${STATE}/base-roster/${rel}" || {
    echo "the edited file became the base"
    return 1
  }

  jq '.version = "next release"' "${REAL_GA_DIR}/${rel}" >"${GA_SANDBOX}/${rel}"
  set_shipped_hash "${rel}"
  run_engine capture_install_baseline
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  cmp "${GA_SANDBOX}/${rel}" "${STATE}/base-roster/${rel}"
}

# === teardown_update_state (uninstall non-symlink state) ==============

@test "teardown keeps the base@install baseline by default (no --purge-config)" {
  printf '{"version":"1.0.0"}\n' >"${STATE}/baseline-manifest.json"

  run_engine teardown_update_state
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"base@install baseline kept"* ]]
  # recovery state is preserved unless --purge-config (mirrors config.toml policy)
  [[ -f "${STATE}/baseline-manifest.json" ]]
}

@test "teardown_update_state leaves every other update-state file in place" {
  printf '{"version":"1.0.0"}\n' >"${STATE}/baseline-manifest.json"
  printf 'unrelated\n' >"${STATE}/stray-runtime-state"

  run_engine teardown_update_state
  [[ "${status}" -eq 0 ]] \
    && [[ -f "${STATE}/stray-runtime-state" ]] \
    && [[ "${output}" != *"pause"* ]]
}

# === doctor section-9 carries no daemon-pause line =====================

@test "doctor section-9 reports the baseline and no daemon-pause line" {
  write_manifest "agents/dev-x.md"
  load 'lib/remote-run-stub'
  mkdir -p "${SANDBOX}/doctor-root"
  make_remote_stub_root "${SANDBOX}/doctor-root" "${REAL_GA_DIR}"

  run "${SANDBOX}/doctor-root/glass-atrium" doctor
  [[ "${output}" == *"base@install baseline"* ]] && [[ "${output}" != *"pause"* ]]
}
