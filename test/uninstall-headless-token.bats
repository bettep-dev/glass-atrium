#!/usr/bin/env bats
# Uninstall removes the headless launchd OAuth token file, and the CLI help lists the
# terminal commands the README tells users to run.
#
#   * remove_headless_token deletes <GA_ROOT>/secrets/claude-auth.env, says the token itself is
#     not revoked, leaves the rest of secrets/ alone, previews under --dry-run, and is a quiet
#     no-op when no file exists.
#   * run_uninstall and the menu's uninstall plan both carry the step (step-plan-sync.bats pins
#     their order; this file pins that the step exists).
#   * `glass-atrium --help` names doctor, update, db-setup and uninstall.
#   * each README's Uninstall section says what the uninstall deletes and what it leaves: the token
#     file goes, the token itself is not revoked, PostgreSQL and the installed packages stay.
#
# Hermetic: the engine runs in a clean child against a sandbox GA_ROOT; nothing touches the
# real ~/.glass-atrium.
# Run via: bats test/uninstall-headless-token.bats

bats_require_minimum_version 1.5.0

REAL_GA_DIR="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${REAL_GA_DIR}/scripts/lib/path-guard.sh"

setup() {
  SANDBOX="$(mktemp -d -t uninstall-headless-token-bats.XXXXXX)"
  GA_SANDBOX="${SANDBOX}/ga"
  SECRETS="${GA_SANDBOX}/secrets"
  ENGINE_RUNNER="${SANDBOX}/run-engine.sh"
  mkdir -p "${SECRETS}" "${SANDBOX}/target"
  export REAL_GA_DIR GA_SANDBOX
  export GA_LIB_DIR="${REAL_GA_DIR}/scripts/lib"
  export GA_TARGET_HOME="${SANDBOX}/target"
  export EBATS_DRY="false"
  cat >"${ENGINE_RUNNER}" <<'RUNNER'
#!/usr/bin/env bash
set -Eeuo pipefail
IFS=$'\n\t'
# shellcheck source=/dev/null
source "${REAL_GA_DIR}/lib/ga-core.sh"
ga_init_env "${GA_SANDBOX}"
DRY_RUN="${EBATS_DRY:-false}"
"$@"
RUNNER
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

run_engine() { run bash "${ENGINE_RUNNER}" "$@"; }

@test "uninstall deletes the headless token file and says the token is not revoked" {
  (umask 077 && printf 'CLAUDE_CODE_OAUTH_TOKEN=placeholder\n' >"${SECRETS}/claude-auth.env")
  printf 'keep\n' >"${SECRETS}/other.env"
  run_engine remove_headless_token
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ ! -e "${SECRETS}/claude-auth.env" ]] || return 1
  [[ -f "${SECRETS}/other.env" ]] || return 1
  [[ "${output}" == *"deleted the headless auth token file"* && "${output}" == *"does not revoke the token"* ]]
}

@test "a dry-run uninstall only previews the token deletion" {
  printf 'CLAUDE_CODE_OAUTH_TOKEN=placeholder\n' >"${SECRETS}/claude-auth.env"
  EBATS_DRY="true" run_engine remove_headless_token
  [[ "${status}" -eq 0 ]] || return 1
  [[ -f "${SECRETS}/claude-auth.env" ]] || return 1
  [[ "${output}" == *"dry-run: would delete the headless auth token file"* ]]
}

@test "no token file is a quiet no-op" {
  run_engine remove_headless_token
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"no headless auth token file to remove"* ]]
}

@test "a token path that is a dangling symlink is removed, never followed" {
  ln -s "${SANDBOX}/elsewhere" "${SECRETS}/claude-auth.env"
  run_engine remove_headless_token
  [[ "${status}" -eq 0 ]] || return 1
  [[ ! -e "${SECRETS}/claude-auth.env" && ! -L "${SECRETS}/claude-auth.env" ]]
}

@test "run_uninstall and the menu's uninstall plan both carry the token step" {
  grep -qE '^  remove_headless_token$' <(sed -n '/^run_uninstall() {/,/^}/p' "${REAL_GA_DIR}/lib/ga-core.sh")
  grep -q '"remove_headless_token"' "${REAL_GA_DIR}/lib/ga-tui-run.sh"
}

@test "--help lists the terminal commands the README tells users to run" {
  run bash "${REAL_GA_DIR}/glass-atrium" --help
  [[ "${status}" -eq 0 ]] || return 1
  local cmd
  for cmd in doctor update db-setup uninstall; do
    [[ "${output}" == *"glass-atrium ${cmd}"* ]] || { echo "missing: ${cmd}"; return 1; }
  done
}

@test "each README's Uninstall section names the token file, says the token outlives it, and says PostgreSQL stays" {
  local readme
  for readme in README.md README.ko.md README.ja.md README.zh.md; do
    grep -qF '~/.glass-atrium/secrets/claude-auth.env' "${REAL_GA_DIR}/${readme}" || { echo "${readme}: token file not named"; return 1; }
    grep -qF '`claude setup-token`' "${REAL_GA_DIR}/${readme}" || { echo "${readme}: token issuer not named"; return 1; }
    grep -qF 'sudo systemctl stop postgresql' "${REAL_GA_DIR}/${readme}" || { echo "${readme}: no way to stop PostgreSQL given"; return 1; }
  done
  # the four files stay line-parallel, so a section sits at the same lines in each
  [[ "$(wc -l <"${REAL_GA_DIR}/README.md")" -eq "$(wc -l <"${REAL_GA_DIR}/README.ko.md")" ]] || return 1
  [[ "$(wc -l <"${REAL_GA_DIR}/README.md")" -eq "$(wc -l <"${REAL_GA_DIR}/README.ja.md")" ]] || return 1
  [[ "$(wc -l <"${REAL_GA_DIR}/README.md")" -eq "$(wc -l <"${REAL_GA_DIR}/README.zh.md")" ]]
}
