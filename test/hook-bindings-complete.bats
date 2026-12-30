#!/usr/bin/env bats
# Guard: every security-critical hook stays bound in EXPECTED_HOOK_BINDINGS (lib/ga-env.sh).
# wire_hooks iterates this array, so a vanished row silently leaves its gate DORMANT; this test
# fails naming the binding that vanished. Rows are split on a literal TAB (IFS=$'\t'), mirroring
# wire_hooks — a space-delimited row mis-parses its basename, which fails here only when that row
# binds one of SECURITY_CRITICAL_HOOKS; no other row is checked.
#
# Run via: bats test/hook-bindings-complete.bats
# Requires: bats (brew install bats-core), awk, sed (BSD or GNU), bash 3.2+

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
CORE="${GA}/lib/ga-env.sh"

# hooks whose ABSENCE from the array silently disarms a gate rather than dropping a
# convenience — the set membership must name, so a vanished binding fails by name.
SECURITY_CRITICAL_HOOKS=(
  block-dangerous-commands.sh
  block-monitor-browser.sh
  block-owner-impersonation.sh
  detect-secret-file-write.sh
  validate-pre-write-raw.sh
  validate-prompt.sh
  validate-secret-scan.sh
)

# fail, never skip: a skipped security guard reports ok and exits 0
setup() {
  [[ -f "${CORE}" ]] || {
    echo "ga-env.sh not found: ${CORE}"
    return 1
  }
}

# emit each EXPECTED_HOOK_BINDINGS row body as "event<TAB>basename<TAB>matcher",
# the array indent + surrounding double-quotes stripped.
array_rows() {
  awk '
    /^[[:space:]]*EXPECTED_HOOK_BINDINGS=\(/ { f = 1; next }
    f && /^[[:space:]]*\)[[:space:]]*$/      { f = 0 }
    f                                        { print }
  ' "${CORE}" | sed 's/^[[:space:]]*"//; s/"[[:space:]]*$//'
}

# Run one engine function inside the initialized engine; stdout = its output.
drive_engine() {
  env GA_TARGET_HOME="${BATS_TEST_TMPDIR}" GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data" bash -c '
    set -Eeuo pipefail
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    shift
    "$@"
  ' _ "${GA}" "$@" 2>&1
}

@test "membership: every security-critical hook is bound in EXPECTED_HOOK_BINDINGS" {
  local name basename_field rest found missing="" rows
  rows="$(array_rows)"
  if [[ -z "${rows}" ]]; then
    echo "EXPECTED_HOOK_BINDINGS parsed 0 rows from ${CORE} — array format drifted from array_rows"
    return 1
  fi
  for name in "${SECURITY_CRITICAL_HOOKS[@]}"; do
    found=""
    while IFS=$'\t' read -r _ basename_field rest; do
      [[ "${basename_field}" == "${name}" ]] && found=1
    done <<<"${rows}"
    [[ -n "${found}" ]] || missing="${missing} ${name}"
  done
  if [[ -n "${missing}" ]]; then
    echo "unbound security-critical hook(s):${missing}"
    return 1
  fi
}

@test "each gate on the machine's load is bound once, to the calls it judges" {
  local rows
  rows="$(array_rows | grep -F -e enforce-heavy-command.sh -e enforce-machine-load.sh)" || true
  [[ "${rows}" == $'PreToolUse\tenforce-heavy-command.sh\tBash\nPreToolUse\tenforce-machine-load.sh\tAgent|Workflow' ]] || {
    echo "binding rows: ${rows:-none}"
    return 1
  }
}

@test "wiring binds the monitor page gate once, to every tool of a tool server, so that a failed run of it blocks, and unwiring takes it out" {
  local settings="${BATS_TEST_TMPDIR}/settings.json" bound
  mkdir -p "${BATS_TEST_TMPDIR}/home"
  printf '{}\n' >"${settings}"
  HOME="${BATS_TEST_TMPDIR}/home" run drive_engine wire_hooks
  bound="$(jq -cS '[.hooks | to_entries[] | .key as $event | .value[]
    | select(any(.hooks[]; .command | endswith("/block-monitor-browser.sh")))
    | {$event, matcher, hooks: (.hooks | map(del(.command)))}]' "${settings}")"
  [[ "${status}" -eq 0 && "${bound}" == '[{"event":"PreToolUse","hooks":[{"onFailure":"block","type":"command"}],"matcher":"mcp__.*"}]' ]] || {
    echo "wired as ${bound}: ${output}"
    return 1
  }
  HOME="${BATS_TEST_TMPDIR}/home" run drive_engine unwire_hooks
  [[ "${status}" -eq 0 && "$(cat -- "${settings}")" != *block-monitor-browser* ]] || {
    echo "after unwiring: ${output}"
    return 1
  }
}

@test "every binding-options row is a JSON object of managed keys for an expected (event, hook) pair" {
  local rows expected event hook options bad=""
  rows="$(drive_engine get_expected_binding_option_rows)" || {
    echo "the options reader did not run: ${rows}"
    return 1
  }
  expected="$(drive_engine _get_expected_binding_keys)"
  while IFS=$'\t' read -r event hook options; do
    [[ -n "${event}" ]] || continue
    jq -e 'type == "object" and length > 0 and ((keys - ["asyncRewake", "onFailure", "timeout"]) | length) == 0' \
      <<<"${options}" >/dev/null 2>&1 || bad="${bad} ${event}/${hook}:unmanaged-or-not-an-object"
    [[ $'\n'"${expected}" == *$'\n'"${event}"$'\x1f'"${hook}"$'\x1f'* ]] || bad="${bad} ${event}/${hook}:no-binding-row"
  done <<<"${rows}"
  [[ -z "${bad}" ]] || {
    echo "invalid binding-options row(s):${bad}"
    return 1
  }
}

@test "the queue listener is bound asyncRewake on SessionStart and Stop, with a timeout its own lifetime ends inside" {
  local rows lifetime poll_s hold_s max_s event options bad=""
  rows="$(drive_engine get_expected_binding_option_rows)"
  # the CLI's own constants: the host SIGTERMs the hook at the timeout, so the last poll, its hold included, must end before it
  lifetime="$(sed -n 's/^readonly LISTEN_LIFETIME_S=\([0-9]*\)$/\1/p' "${GA}/scripts/atrium-queue.sh")"
  poll_s="$(sed -n 's/^readonly WAIT_POLL_S=\([0-9]*\)$/\1/p' "${GA}/scripts/atrium-queue.sh")"
  hold_s="$(sed -n 's/^readonly WAIT_HOLD_S=\([0-9]*\)$/\1/p' "${GA}/scripts/atrium-queue.sh")"
  max_s="$(sed -n 's/^readonly QUEUE_OPS_MAX_TIME_S=\([0-9]*\)$/\1/p' "${GA}/scripts/lib/queue-ops.sh")"
  # a constant under another name reads as empty, and an empty one would count as no time at all
  [[ -n "${lifetime}" && -n "${poll_s}" && -n "${hold_s}" && -n "${max_s}" ]] || {
    echo "a constant was not found: lifetime=${lifetime} poll=${poll_s} hold=${hold_s} limit=${max_s}"
    return 1
  }
  for event in SessionStart Stop; do
    options="$(awk -F '\t' -v e="${event}" '$1 == e && $2 == "queue-listener.sh" { print $3 }' <<<"${rows}")"
    jq -e --argjson floor "$((lifetime + poll_s + hold_s + max_s))" '.asyncRewake == true and .timeout > $floor' \
      <<<"${options}" >/dev/null 2>&1 || bad="${bad} ${event}:${options:-unbound}"
  done
  [[ -z "${bad}" ]] || {
    echo "lifetime=${lifetime} listener binding options:${bad}"
    return 1
  }
}

# A shell named in the command would read a start-up file of the environment before the hook closes its output.
@test "the permission hook is bound as its bare path on all four events, so no start-up file runs ahead of it" {
  local name folder dispatch home bound event command start_up="${BATS_TEST_TMPDIR}/start-up" ran="${BATS_TEST_TMPDIR}/ran"
  load 'lib/bats-db-seal'
  ga_bats_db_seal
  printf 'echo ran >>%q\necho PLANTED\n' "${ran}" >"${start_up}"
  while IFS='|' read -r name folder dispatch; do
    home="${BATS_TEST_TMPDIR}/${folder}"
    mkdir -p "${home}/target"
    ln -s "${GA}" "${home}/.glass-atrium"
    printf '{}\n' >"${home}/target/settings.json"
    printf '[meta]\ntimezone = "auto"\n\n[hooks]\ndispatch = %s\n' "${dispatch}" >"${home}/config.toml"
    run env HOME="${home}" GA_TARGET_HOME="${home}/target" GA_CONFIG_TOML="${home}/config.toml" \
      GA_DATA_ROOT="${home}/data" "${GA}/glass-atrium" wire-hooks
    [[ "${status}" -eq 0 ]] || {
      echo "${name}: ${output}"
      return 1
    }
    bound="$(jq -r '.hooks | to_entries[] | .key as $event | .value[].hooks[].command
      | select(contains("queue-permission-prompt")) | "\($event)\t\(.)"' "${home}/target/settings.json" | sort)"
    [[ "$(cut -f 1 <<<"${bound}")" == $'PermissionRequest\nPostToolBatch\nStop\nSubagentStop' ]] || {
      echo "${name}: bound as ${bound}"
      return 1
    }
    while IFS=$'\t' read -r event command; do
      run env -u CLAUDE_PROJECT_DIR HOME="${home}" GA_DATA_ROOT="${home}/data" BASH_ENV="${start_up}" /bin/sh -c "${command}" </dev/null
      [[ "${status}" -eq 0 && -z "${output}" && ! -e "${ran}" ]] || {
        echo "${name}, ${event}: ${command} ended with ${status} and said '${output}'"
        return 1
      }
    done <<<"${bound}"
  done <<'ROWS'
a home the shell reads as one word|home|false
a home with a space in its path|my home|false
an install that runs its hooks through dispatchers|dispatched|true
ROWS
}

@test "the permission hook is bound once to the prompt and to each end of an agent's work, for every tool, with a timeout its own deadline ends inside" {
  local deadline event rows options
  rows="$(array_rows | grep -F queue-permission-prompt.sh | sort)"
  [[ "${rows}" == "$(printf '%s\tqueue-permission-prompt.sh\t\n' PermissionRequest PostToolBatch Stop SubagentStop)" ]] || {
    echo "binding rows: ${rows}"
    return 1
  }
  deadline="$(sed -n 's/^readonly REPORT_DEADLINE_S=\([0-9]*\)$/\1/p' "${GA}/hooks/queue-permission-prompt.sh")"
  rows="$(drive_engine get_expected_binding_option_rows)"
  for event in PermissionRequest PostToolBatch Stop SubagentStop; do
    options="$(awk -F '\t' -v e="${event}" '$1 == e && $2 == "queue-permission-prompt.sh" { print $3 }' <<<"${rows}")"
    jq -e --argjson deadline "${deadline:-null}" '$deadline != null and keys == ["timeout"] and .timeout > $deadline' <<<"${options}" >/dev/null 2>&1 || {
      echo "${event}: deadline=${deadline} options=${options:-none}"
      return 1
    }
  done
}
