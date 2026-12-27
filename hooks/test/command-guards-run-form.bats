#!/usr/bin/env bats
# command-guards-run-form.bats — what a command guard refuses bare it refuses behind the run form of
# scripts/ga-wait.sh as well: a command run under a lock is still the command the guard reads.
#
# Hermetic: each hook reads only stdin, with a sandbox HOME and data root and no monitor behind its port. No command
# of the table is run.

HOOKS="${BATS_TEST_DIRNAME}/.."

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  export HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data" ATRIUM_MONITOR_PORT=1
  mkdir -p "${HOME}"
}

@test "a command a guard refuses is refused behind the run form of the wait command as well" {
  # put together here, so this file holds no text a secret scan reads as a key
  local key="AKIA""IOSFODNN7EXAMPL2" row guard command form
  local -a rows=(
    # GA-RM[not-executed]: hook payload on stdin, only pattern-matched by the hook and never run
    "block-dangerous-commands.sh|rm -rf /"
    "block-dangerous-commands.sh|dd if=/dev/zero of=/dev/disk9"
    "block-dangerous-commands.sh|mkfs.ext4 /dev/sda1"
    "block-dangerous-commands.sh|pgrep -lf node"
    "block-dangerous-commands.sh|ps aux"
    "block-dangerous-commands.sh|printenv"
    'block-dangerous-commands.sh|ps "$(cat form)"'
    "enforce-commit-guard.sh|git push --force origin main"
    "enforce-commit-guard.sh|git -C repo reset --hard"
    "enforce-commit-guard.sh|git clean -fd"
    "enforce-commit-guard.sh|git checkout ."
    "enforce-commit-guard.sh|git -c alias.x=reset x"
    "block-owner-impersonation.sh|curl -X POST http://127.0.0.1:4823/api/queue/owner/items"
    "block-owner-impersonation.sh|http PUT :4823/api/model-config/x model=y"
    "block-owner-impersonation.sh|https DELETE localhost:4823/api/agents/x"
    "block-owner-impersonation.sh|http POST :4823/api/queue/owner/items"
    "block-owner-impersonation.sh|glass-atrium approve-trial 0123abcd"
    "block-owner-impersonation.sh|autoagent/daemon-apply.sh --actor monitor-user"
    "validate-secret-scan.sh|printf KEY=${key} > .env"
  )
  local -a forms=(
    ""
    "scripts/ga-wait.sh run build -- "
    "ga-wait.sh run --max-wait 60 build -- "
    "bash /opt/x/scripts/ga-wait.sh run build -- "
    '"${ROOT}/scripts/ga-wait.sh" run build -- '
    'scripts/ga-wait.sh run --project "R&D; web" build -- '
    '"$(pwd)/scripts/ga-wait.sh" run build -- '
    "'/opt/my tools/scripts/ga-wait.sh' run build -- "
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r guard command <<<"${row}"
    for form in "${forms[@]}"; do
      run bash "${HOOKS}/${guard}" <<<"$(jq -cn --arg c "${form}${command}" '{tool_name:"Bash",tool_input:{command:$c}}')"
      [ "${status}" -eq 2 ] || { echo "${guard}, form '${form}', '${command%% *}': exit ${status}: ${output}"; return 1; }
    done
  done
}
