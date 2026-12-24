#!/usr/bin/env bats
# render-claude-auth.bats — pins render-claude-auth.sh's own exit contract; the preflight provisioning
# flow that drives it end to end is pinned in test/token-paste-provisioning.bats.

# BATS_TEST_DIRNAME / BATS_TEST_TMPDIR are assigned by the bats runtime (SC2154 false positive).
# shellcheck disable=SC2154

RENDER_SH="${BATS_TEST_DIRNAME}/../render-claude-auth.sh"
# Clears the plausible-shape guard (16+ chars, no whitespace or control chars); belongs to no account.
PLAUSIBLE_VALUE='sk-ant-oat01-bats-sandbox-value' # pii-scan: allow (fake token)
# The value a rewrite replaces.
OLD_VALUE='sk-ant-oat01-bats-replaced-value' # pii-scan: allow (fake token)

setup() {
  load '../../test/lib/stat-mode'
  [[ -f "${RENDER_SH}" ]] || skip "render-claude-auth.sh not found"
  export GA_ROOT="${BATS_TEST_TMPDIR}/ga"
  SANDBOX_DIR="${BATS_TEST_TMPDIR}/sandbox"
  RENDER_TMPDIR="${BATS_TEST_TMPDIR}/tmpdir"
  SECRETS_FILE="${GA_ROOT}/secrets/claude-auth.env"
  mkdir -p "${GA_ROOT}" "${SANDBOX_DIR}" "${RENDER_TMPDIR}"
}

# Writes an owner-only secrets file $1 holding token $2 between two other lines.
write_secrets() {
  mkdir -p "$(dirname -- "$1")"
  printf '%s\n' '# first line' "CLAUDE_CODE_OAUTH_TOKEN=$2" '# last line' >"$1"
  chmod 600 "$1"
}

# Puts a stand-in for a command into directory $1: $2 = its name, the rest = its body lines.
write_stub() {
  mkdir -p "$1"
  printf '%s\n' '#!/usr/bin/env bash' "${@:3}" >"$1/$2"
  chmod +x "$1/$2"
}

# Renders PLAUSIBLE_VALUE with stub directory $1 first on PATH. The render leads a process group of its own, so a
# stub's signal to that group never reaches bats; INT and QUIT, ignored under a background bats, get their default back.
# Output that carries the value fails the calling test here, before a check of its own can print it.
run_render() {
  local oauth_env="CLAUDE_CODE_OAUTH_TOKEN"
  export "${oauth_env}=${PLAUSIBLE_VALUE}"
  # shellcheck disable=SC2016  # perl's own variables
  run env TMPDIR="${RENDER_TMPDIR}" PATH="$1:${PATH}" \
    perl -e 'setpgrp(0, 0); $SIG{INT} = $SIG{QUIT} = "DEFAULT"; exec { $ARGV[0] } @ARGV' bash "${RENDER_SH}"
  [[ "${output}" != *"${PLAUSIBLE_VALUE}"* ]] || { echo "the output carries the value (stubs: $1)"; return 1; }
}

# Paths, never contents, of every file under the temp folder and the render's root except the secrets file.
list_other_files() {
  find "${RENDER_TMPDIR}" "${GA_ROOT}" -type f ! -path "${SECRETS_FILE}"
}

@test "a copy without the shared path guard beside it exits 4 with a named FATAL and writes nothing" {
  cp "${RENDER_SH}" "${SANDBOX_DIR}/render-claude-auth.sh"
  local oauth_env="CLAUDE_CODE_OAUTH_TOKEN"
  export "${oauth_env}=${PLAUSIBLE_VALUE}"

  run bash "${SANDBOX_DIR}/render-claude-auth.sh"
  # 4, never errexit's generic 1: the preflight render self-test shows this rc to the operator.
  [[ "${status}" -eq 4 ]] || {
    echo "expected exit 4, got ${status}: ${output}"
    return 1
  }
  [[ "${output}" == *"render-claude-auth: FATAL: cannot source the shared path guard"*"path-guard.sh"* ]] || {
    echo "no named FATAL: ${output}"
    return 1
  }
  local written
  written="$(ls -A "${GA_ROOT}")"
  [[ -z "${written}" ]] || {
    echo "a guard-less run still wrote under GA_ROOT: ${written}"
    return 1
  }
}

@test "a value carrying shell metacharacters is refused (exit 7) and nothing is written" {
  local v
  for v in 'sk-ant-oat01-aaaa$(touch /tmp/x)' 'sk-ant-oat01-aaaa`id`bbbb' "sk-ant-oat01-aaaa'bbbbbbbb" 'sk-ant-oat01-aaaa;id;bbbb' 'sk-ant-oat01-aaaa"bbbbbbbb'; do
    run bash "${RENDER_SH}" "${v}"
    [[ "${status}" -eq 7 ]] || { echo "value ${v}: expected exit 7, got ${status}: ${output}"; return 1; }
  done
  [[ ! -e "${GA_ROOT}/secrets/claude-auth.env" ]] || { echo "a refused value still created the file"; return 1; }
}

@test "a rewrite that is interrupted or fails keeps the old file whole and leaves no temporary copy" {
  local real_awk before="${SANDBOX_DIR}/before" bin row label command body expected leftover
  real_awk="$(command -v awk)"
  write_secrets "${before}" "${OLD_VALUE}"
  # awk is the step that writes the token into the temporary copy; its rows act once that copy is complete.
  local rows=(
    "hangup|awk|'${real_awk}' \"\$@\"; kill -s HUP 0|129"
    "interrupt|awk|'${real_awk}' \"\$@\"; kill -s INT 0|130"
    "quit|awk|'${real_awk}' \"\$@\"; kill -s QUIT 0|131"
    "termination|awk|'${real_awk}' \"\$@\"; kill -s TERM 0|143"
    "failed write|awk|'${real_awk}' \"\$@\"; exit 1|8"
    "failed rename|mv|exit 1|8"
    "no temporary file|mktemp|exit 1|8"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label command body expected <<<"${row}"
    bin="${SANDBOX_DIR}/bin ${label}"
    write_stub "${bin}" "${command}" "${body}"
    write_secrets "${SECRETS_FILE}" "${OLD_VALUE}"
    run_render "${bin}"
    leftover="$(list_other_files)"
    [[ -z "${leftover}" ]] || { echo "${label}: left behind: ${leftover}"; return 1; }
    cmp -s "${before}" "${SECRETS_FILE}" || { echo "${label}: the old file changed"; return 1; }
    [[ "${status}" -eq "${expected}" ]] || { echo "${label}: expected exit ${expected}, got ${status}: ${output}"; return 1; }
  done
}

@test "the temporary copy is one owner-only file beside the secrets file" {
  local bin="${SANDBOX_DIR}/bin" real_awk seen private
  real_awk="$(command -v awk)"
  export SEEN_FILE="${SANDBOX_DIR}/seen" PRIVATE_FILE="${SANDBOX_DIR}/private"
  # shellcheck disable=SC2016  # expanded by the stub
  write_stub "${bin}" awk \
    'find "${TMPDIR}" "${GA_ROOT}" -type f ! -name claude-auth.env >"${SEEN_FILE}"' \
    'find "${GA_ROOT}/secrets" -type f ! -name claude-auth.env -perm 600 >"${PRIVATE_FILE}"' \
    "exec '${real_awk}' \"\$@\""
  write_secrets "${SECRETS_FILE}" "${OLD_VALUE}"
  run_render "${bin}"
  [[ "${status}" -eq 0 ]] || { echo "exit ${status}: ${output}"; return 1; }
  seen="$(<"${SEEN_FILE}")"
  private="$(<"${PRIVATE_FILE}")"
  [[ -n "${private}" && "${private}" != *$'\n'* && "${seen}" == "${private}" ]] || {
    echo "while the copy was written: seen=[${seen}] owner-only beside the target=[${private}]"
    return 1
  }
}

@test "a replaced token lands whole: an open reader keeps the old file, the new one keeps its other lines and mode" {
  local before="${SANDBOX_DIR}/before" after="${SANDBOX_DIR}/after" leftover mode
  write_secrets "${before}" "${OLD_VALUE}"
  write_secrets "${after}" "${PLAUSIBLE_VALUE}"
  write_secrets "${SECRETS_FILE}" "${OLD_VALUE}"
  exec 9<"${SECRETS_FILE}"
  run_render "${SANDBOX_DIR}"
  [[ "${status}" -eq 0 ]] || { echo "exit ${status}: ${output}"; return 1; }
  cmp -s "${before}" - <&9 || { echo "a reader that held the file open lost the old content"; return 1; }
  exec 9<&-
  cmp -s "${after}" "${SECRETS_FILE}" || { echo "the new file is not the old one with its token replaced"; return 1; }
  mode="$(mode_of "${SECRETS_FILE}")"
  [[ "${mode}" == "600" ]] || { echo "mode ${mode}"; return 1; }
  leftover="$(list_other_files)"
  [[ -z "${leftover}" ]] || { echo "left behind: ${leftover}"; return 1; }
}

@test "a linked secrets file is rewritten where it lives and stays a link" {
  local store="${SANDBOX_DIR}/store" after="${SANDBOX_DIR}/after" stored
  write_secrets "${after}" "${PLAUSIBLE_VALUE}"
  write_secrets "${store}/auth.env" "${OLD_VALUE}"
  mkdir -p "${GA_ROOT}/secrets"
  ln -s "${store}/auth.env" "${SECRETS_FILE}"
  run_render "${SANDBOX_DIR}"
  [[ "${status}" -eq 0 ]] || { echo "exit ${status}: ${output}"; return 1; }
  [[ -L "${SECRETS_FILE}" ]] || { echo "the link was replaced by a file"; return 1; }
  cmp -s "${after}" "${store}/auth.env" || { echo "the linked file does not hold the new token"; return 1; }
  stored="$(ls -A "${store}")"
  [[ "${stored}" == "auth.env" ]] || { echo "left beside the linked file: ${stored}"; return 1; }
}

@test "the loader parses the file without running it: a command line or a metachar value is skipped" {
  local lib="${BATS_TEST_DIRNAME}/../lib/claude-auth-env.sh" marker="${BATS_TEST_TMPDIR}/ran"
  mkdir -p "${GA_ROOT}/secrets"
  {
    printf '%s\n' '# comment'
    printf 'touch %s\n' "${marker}"
    printf 'CLAUDE_CODE_OAUTH_TOKEN=x$(touch %s)\n' "${marker}"
    printf 'PATH=/evil\n'
    printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "${PLAUSIBLE_VALUE}"
  } >"${GA_ROOT}/secrets/claude-auth.env"
  chmod 600 "${GA_ROOT}/secrets/claude-auth.env"
  run bash -c 'set -Eeuo pipefail; source "$1"; source "$1"; unset CLAUDE_CODE_OAUTH_TOKEN; claude_auth_load_env; printf "TOKEN=%s PATH=%s\n" "${CLAUDE_CODE_OAUTH_TOKEN:-}" "${PATH}"' _ "${lib}"
  [[ "${status}" -eq 0 ]] || { echo "loader failed: ${output}"; return 1; }
  [[ ! -e "${marker}" ]] || { echo "a line of the secrets file was executed"; return 1; }
  [[ "${output}" == *"TOKEN=${PLAUSIBLE_VALUE} "* ]] || { echo "token not exported: ${output}"; return 1; }
  [[ "${output}" != *"PATH=/evil"* ]] || { echo "a non-allowlisted key was exported"; return 1; }
  [[ "${output}" != *"touch"* ]] || { echo "a WARN echoed the line text: ${output}"; return 1; }
}

@test "the non-exporting loader holds the token: only the command claude_auth_run wraps receives it" {
  local lib="${BATS_TEST_DIRNAME}/../lib/claude-auth-env.sh"
  mkdir -p "${GA_ROOT}/secrets"
  printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "${PLAUSIBLE_VALUE}" >"${GA_ROOT}/secrets/claude-auth.env"
  chmod 600 "${GA_ROOT}/secrets/claude-auth.env"
  # An inherited export is taken out of the environment too: the file's value is the one held.
  run env CLAUDE_CODE_OAUTH_TOKEN=inherited-value bash -c '
    set -Eeuo pipefail; source "$1"; source "$1"; claude_auth_load_token
    printf "child=[%s]\n" "$(sh -c "printf %s \"\${CLAUDE_CODE_OAUTH_TOKEN:-}\"")"
    printf "wrapped=[%s]\n" "$(claude_auth_run sh -c "printf %s \"\${CLAUDE_CODE_OAUTH_TOKEN:-}\"")"
    printf "after=[%s]\n" "$(sh -c "printf %s \"\${CLAUDE_CODE_OAUTH_TOKEN:-}\"")"
    if declare -p CLAUDE_AUTH_TOKEN_HELD | grep -q "^declare -x"; then echo "held=exported"; fi
  ' _ "${lib}"
  [[ "${status}" -eq 0 ]] || { echo "loader failed: ${output}"; return 1; }
  [[ "${output}" == *"child=[]"* && "${output}" == *"after=[]"* ]] || { echo "an unwrapped child saw a token: ${output}"; return 1; }
  [[ "${output}" == *"wrapped=[${PLAUSIBLE_VALUE}]"* ]] || { echo "the wrapped command did not get the file's token: ${output}"; return 1; }
  [[ "${output}" != *"held=exported"* ]] || { echo "the held token is exported: ${output}"; return 1; }
}

@test "with no secrets file the non-exporting loader holds an inherited token, and nothing sets an empty one" {
  local lib="${BATS_TEST_DIRNAME}/../lib/claude-auth-env.sh"
  run env CLAUDE_CODE_OAUTH_TOKEN=inherited-value bash -c '
    set -Eeuo pipefail; source "$1"; claude_auth_load_token 2>/dev/null
    printf "child=[%s] wrapped=[%s]\n" "$(sh -c "printf %s \"\${CLAUDE_CODE_OAUTH_TOKEN-unset}\"")" \
      "$(claude_auth_run sh -c "printf %s \"\${CLAUDE_CODE_OAUTH_TOKEN-unset}\"")"
  ' _ "${lib}"
  [[ "${status}" -eq 0 && "${output}" == *"child=[unset] wrapped=[inherited-value]"* ]] || { echo "inherited token: ${output}"; return 1; }
  run env -u CLAUDE_CODE_OAUTH_TOKEN bash -c '
    set -Eeuo pipefail; source "$1"; claude_auth_load_token 2>/dev/null
    printf "wrapped=[%s]\n" "$(claude_auth_run sh -c "printf %s \"\${CLAUDE_CODE_OAUTH_TOKEN-unset}\"")"
  ' _ "${lib}"
  [[ "${status}" -eq 0 && "${output}" == *"wrapped=[unset]"* ]] || { echo "no token held, yet the wrapper set one: ${output}"; return 1; }
}
