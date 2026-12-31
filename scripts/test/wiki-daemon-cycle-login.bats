#!/usr/bin/env bats
# wiki-daemon-cycle-login.bats — the second step of the nightly wiki job loads the headless login
# token and hands it to the one stage that calls the model.
#
# The job runs two scripts. The compile script loads the token; this one has to load it too, or the
# duplicate check's model calls fall back to the stored desktop login, which a scheduled session
# cannot refresh. The token is a secret: it is held unexported, reaches the duplicate check and its
# model call alone, and is never printed or written to the report. A run with no token says so
# before any call is made, stops the duplicate check's calls at the first one that cannot log in,
# and still runs the stages that need no model. The switches it accepts without effect, and what a
# signal does to a run, belong to the same script, so their cases are here too.
#
# Hermetic: the scripts run from a copy under the test's own directory, with stand-ins for the
# claude binary, the lock helper, the index sync and the database writer. Each stand-in records
# whether the token was in its environment. HOME, the data root and the wiki root point into the
# test directory.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"

setup() {
  WORK="${BATS_TEST_TMPDIR}/work"
  export HOME="${WORK}/home"
  export GA_DATA_ROOT="${HOME}/.glass-atrium"
  export WIKI_ROOT="${WORK}/wiki"
  export TOKEN_TRACE="${WORK}/token-trace"
  # the call sandbox passes on only allowlisted names; the stand-in needs these two
  export GA_CLAUDE_CALL_ENV_KEEP="TOKEN_TRACE,STUB_CLAUDE_"
  SCRIPTS="${WORK}/store/scripts"
  REPORT="${WORK}/report.json"
  SECRETS_FILE="${HOME}/.glass-atrium/secrets/claude-auth.env"
  # put together at run time, so the tracked file holds no token-shaped text
  FIXTURE_TOKEN="$(printf '%s-ant-oat01-bats-cycle-fixture' sk)"
  mkdir -p "${HOME}/.glass-atrium/secrets" "${SCRIPTS}/lib" "${WORK}/store/hooks" "${WORK}/bin" \
    "${WIKI_ROOT}/notes" "${WIKI_ROOT}/raw"
  cp "${GA}/scripts/wiki-daemon-cycle.sh" "${GA}/scripts/wiki_daemon_cycle.py" \
    "${GA}/scripts/wiki-dedup.sh" "${GA}/scripts/wiki_dedup.py" \
    "${GA}/scripts/wiki-deadlinks.sh" "${GA}/scripts/wiki_deadlinks.py" \
    "${GA}/scripts/_pg_push_wiki_cycle.py" "${SCRIPTS}/"
  cp "${GA}/scripts/lib/ga-python.sh" "${GA}/scripts/lib/wiki-compile-lock.sh" \
    "${GA}/scripts/lib/claude-auth-env.sh" "${SCRIPTS}/lib/"
  cp "${GA}/hooks/daemon_config.py" "${GA}/hooks/ga_paths.py" "${GA}/hooks/claude_call_sandbox.py" \
    "${GA}/hooks/claude_auth_failure.py" \
    "${WORK}/store/hooks/"

  # Three notes whose names share two of four words: every pair is a candidate the heuristic
  # cannot settle, so each one needs a model verdict.
  local name
  for name in red green blue; do
    printf -- '---\ntitle: Fixture %s\n---\nThe %s note has one sentence of its own here.\n' \
      "${name}" "${name}" >"${WIKI_ROOT}/notes/fixture-pair-${name}.md"
  done
  printf -- '---\ntitle: Waiting source\nsource_url: https://example.com/waiting\n---\nBody.\n' \
    >"${WIKI_ROOT}/raw/waiting-source.md"

  install_trace_stub "${SCRIPTS}/wiki-lock.sh" wiki-lock.sh
  install_trace_stub "${SCRIPTS}/wiki-sync.sh" wiki-sync.sh
  # The interpreter stand-in names the module it was started for, then runs it.
  cat >"${WORK}/bin/python-traced" <<'SH'
#!/bin/sh
printf '%s=%s\n' "$(basename "$1")" "${CLAUDE_CODE_OAUTH_TOKEN:+set}" >>"${TOKEN_TRACE}"
exec python3 "$@"
SH
  # A date stand-in first on PATH: both wrappers call date, the duplicate check's after it took
  # the token out of its own environment.
  cat >"${WORK}/bin/date" <<SH
#!/bin/sh
printf 'date=%s\n' "\${CLAUDE_CODE_OAUTH_TOKEN:+set}" >>"\${TOKEN_TRACE}"
exec "$(command -v date)" "\$@"
SH
  cat >"${SCRIPTS}/_pg_dual_write_daemon.py" <<'PY'
import os

with open(os.environ["TOKEN_TRACE"], "a", encoding="utf-8") as trace:
    trace.write("pg-helper=%s\n" % ("set" if os.environ.get("CLAUDE_CODE_OAUTH_TOKEN") else ""))
PY
  install_claude_stub answer
  chmod +x "${WORK}/bin/python-traced" "${WORK}/bin/date"
  export WIKI_DAEMON_PYTHON_BIN="${WORK}/bin/python-traced"
  export WIKI_DAEMON_CLAUDE_BIN="${WORK}/bin/claude-stub"
  export PATH="${WORK}/bin:${PATH}"
  cd "${WORK}"
}

# $1 = path, $2 = name in the trace. Records whether the token was in the environment; exits 0.
install_trace_stub() {
  printf '#!/bin/sh\nprintf "%%s=%%s\\n" "%s" "${CLAUDE_CODE_OAUTH_TOKEN:+set}" >>"${TOKEN_TRACE}"\n' \
    "$2" >"$1"
  chmod +x "$1"
}

# $1 = answer (a verdict, exit 0) | refuse (an authentication error, exit 1)
install_claude_stub() {
  {
    printf '#!/bin/sh\nprintf "claude-stub=%%s\\n" "${CLAUDE_CODE_OAUTH_TOKEN:+set}" >>"${TOKEN_TRACE}"\n'
    if [[ "$1" == answer ]]; then
      printf 'printf "VERDICT: not-duplicate\\nRATIONALE: stand-in\\nMERGE_TARGET: either\\n"\n'
    else
      printf 'echo "Failed to authenticate. API Error: 401 fixture" >&2\nexit 1\n'
    fi
  } >"${WORK}/bin/claude-stub"
  chmod +x "${WORK}/bin/claude-stub"
}

write_secrets_file() {
  printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "${FIXTURE_TOKEN}" >"${SECRETS_FILE}"
  chmod 600 "${SECRETS_FILE}"
}

run_cycle() {
  run env -u GA_ROOT "$@" bash "${SCRIPTS}/wiki-daemon-cycle.sh" --out "${REPORT}"
}

trace_count() {
  grep -c -x -- "$1" "${TOKEN_TRACE}" || true
}

# Every stage but the duplicate check, and every helper, ran and ran without the token.
assert_only_the_duplicate_check_saw_the_token() {
  local name
  for name in wiki-lock.sh wiki_daemon_cycle.py wiki-sync.sh wiki_deadlinks.py \
    _pg_push_wiki_cycle.py pg-helper date; do
    [[ "$(trace_count "${name}=")" -ge 1 ]] || {
      echo "${name} did not run without the token: $(cat "${TOKEN_TRACE}")"
      return 1
    }
    [[ "$(trace_count "${name}=set")" -eq 0 ]] || {
      echo "${name} saw the token: $(cat "${TOKEN_TRACE}")"
      return 1
    }
  done
}

@test "the token from the secrets file reaches the duplicate check's model calls and no other stage or helper" {
  write_secrets_file

  run_cycle -u CLAUDE_CODE_OAUTH_TOKEN
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output}"; return 1; }

  [[ "$(trace_count 'claude-stub=set')" -eq 3 && "$(trace_count 'claude-stub=')" -eq 0 ]] || {
    echo "model calls: $(cat "${TOKEN_TRACE}")"
    return 1
  }
  [[ "$(trace_count 'wiki_dedup.py=set')" -eq 1 ]] || { cat "${TOKEN_TRACE}"; return 1; }
  assert_only_the_duplicate_check_saw_the_token
  run grep -c -e '"has_headless_token": true' -e '"llm_errors": {}' "${REPORT}"
  [[ "${output}" -eq 2 ]] || { cat "${REPORT}"; return 1; }
}

@test "a token the job's environment carries is held the same way, not passed to every stage" {
  run_cycle CLAUDE_CODE_OAUTH_TOKEN="${FIXTURE_TOKEN}"
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output}"; return 1; }

  [[ "$(trace_count 'claude-stub=set')" -eq 3 ]] || { cat "${TOKEN_TRACE}"; return 1; }
  assert_only_the_duplicate_check_saw_the_token
}

@test "without the login helper beside it each script stops before any child sees the token" {
  local script
  mv -- "${SCRIPTS}/lib/claude-auth-env.sh" "${WORK}/helper-aside"
  for script in wiki-daemon-cycle.sh wiki-dedup.sh; do
    : >"${TOKEN_TRACE}"
    run env -u GA_ROOT CLAUDE_CODE_OAUTH_TOKEN="${FIXTURE_TOKEN}" WIKI_COMPILE_LOCK_HELD=1 \
      bash "${SCRIPTS}/${script}" --out "${REPORT}"
    [[ "${status}" -eq 2 ]] || { echo "${script}: status ${status}: ${output}"; return 1; }
    [[ "${output}" == *"[${script%.sh}] FATAL: cannot source the login helper ${SCRIPTS}/lib/claude-auth-env.sh"* ]] || {
      echo "${script}: ${output}"
      return 1
    }
    [[ ! -s "${TOKEN_TRACE}" ]] || { echo "${script}: a child ran: $(cat "${TOKEN_TRACE}")"; return 1; }
  done
}

@test "the token is not printed and not written to the report" {
  write_secrets_file

  run_cycle -u CLAUDE_CODE_OAUTH_TOKEN
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output}"; return 1; }

  [[ "${output}" != *"${FIXTURE_TOKEN}"* ]] || { echo "the run printed the token"; return 1; }
  run grep -c -F -- "${FIXTURE_TOKEN}" "${REPORT}" "${TOKEN_TRACE}"
  [[ "${status}" -eq 1 ]] || { echo "the token is in a written file: ${output}"; return 1; }
}

@test "a run with no token says so before any call, stops at the first refused login and still runs the other stages" {
  install_claude_stub refuse

  run_cycle -u CLAUDE_CODE_OAUTH_TOKEN
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output}"; return 1; }

  [[ "${output}" == *"[wiki-daemon-cycle] login: no headless token is held"* ]] || {
    echo "the missing token is not named: ${output}"
    return 1
  }
  # the line comes before the duplicate check starts, so before its first call
  [[ "${output%%\[wiki-daemon-cycle\] login: no headless token*}" != *"stage=cycle"* ]] || {
    echo "the missing token is named after a stage ran: ${output}"
    return 1
  }
  # one call found out; the two other pairs were not tried
  [[ "$(trace_count 'claude-stub=')" -eq 1 && "$(trace_count 'claude-stub=set')" -eq 0 ]] || {
    echo "model calls: $(cat "${TOKEN_TRACE}")"
    return 1
  }
  run grep -c -e '"has_headless_token": false' -e '"auth": 1' -e '"not_verified": 3' \
    -e '"true_backlog": 1' -e '"mode": "real"' -e '"deadlink_fixes"' "${REPORT}"
  [[ "${output}" -eq 6 ]] || { cat "${REPORT}"; return 1; }
  [[ "$(trace_count 'wiki-sync.sh=')" -eq 1 && "$(trace_count 'wiki_deadlinks.py=')" -eq 1 ]] || {
    cat "${TOKEN_TRACE}"
    return 1
  }
  [[ ! -e "${GA_DATA_ROOT}/data/wiki-dedup-verified-hashes.json" ]] || {
    echo "a failed call was stored as a verdict"
    return 1
  }
}

@test "the duplicate check run alone holds the token and hands it to its model calls only" {
  write_secrets_file

  run env -u GA_ROOT -u CLAUDE_CODE_OAUTH_TOKEN WIKI_COMPILE_LOCK_HELD=1 \
    bash "${SCRIPTS}/wiki-dedup.sh" --out "${REPORT}"
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output}"; return 1; }

  [[ "$(trace_count 'claude-stub=set')" -eq 3 && "$(trace_count 'wiki_dedup.py=set')" -eq 1 ]] || {
    cat "${TOKEN_TRACE}"
    return 1
  }
  [[ "$(trace_count 'date=')" -ge 1 && "$(trace_count 'date=set')" -eq 0 ]] || {
    cat "${TOKEN_TRACE}"
    return 1
  }
  [[ "${output}" != *"${FIXTURE_TOKEN}"* ]] || { echo "the run printed the token"; return 1; }
}

@test "a switch kept for callers that still pass it never stops the job and changes no stage" {
  local row expected_mode
  # row = the switches | the index sync mode the report must show
  for row in "--limit many|real" "--limit=many|real" "--limit|real" "--skip-haiku|real" \
    "--limit --skip-sync|dry-run"; do
    expected_mode="${row##*|}"
    : >"${TOKEN_TRACE}"
    # the row's switches are separate words
    # shellcheck disable=SC2086
    run env -u GA_ROOT bash "${SCRIPTS}/wiki-daemon-cycle.sh" --cycle-only --out "${REPORT}" ${row%|*}
    [[ "${status}" -eq 0 && "$(trace_count 'wiki_daemon_cycle.py=')" -eq 1 ]] || {
      echo "${row}: status ${status}: ${output}"
      return 1
    }
    run grep -c -e '"true_backlog": 1' -e "\"mode\": \"${expected_mode}\"" "${REPORT}"
    [[ "${output}" -eq 2 ]] || { echo "${row}: $(cat "${REPORT}")"; return 1; }
  done
}

# Start the cycle; CYCLE_PID is its own number, since each launcher here execs the next. A background
# job of this shell inherits INT ignored, and a script cannot trap a signal ignored at its start, so
# the first launcher puts the signals back to their default action.
start_cycle() {
  python3 -c '
import os, signal, sys
for number in (signal.SIGINT, signal.SIGTERM, signal.SIGPIPE):
    signal.signal(number, signal.SIG_DFL)
os.execvp(sys.argv[1], sys.argv[1:])
' env -u GA_ROOT -u CLAUDE_CODE_OAUTH_TOKEN \
    bash "${SCRIPTS}/wiki-daemon-cycle.sh" --out "${REPORT}" >"${WORK}/cycle.log" 2>&1 3>&- &
  CYCLE_PID=$!
}

# Wait up to 20 seconds for the file $1.
await_file() {
  local tries=0
  while [[ ! -e "$1" ]] && ((tries < 200)); do
    sleep 0.1
    tries=$((tries + 1))
  done
  [[ -e "$1" ]]
}

@test "a signal ends the run with its own status once the running stage has returned, starts no later stage and frees the lock" {
  local row signal expected cycle_status tries lock_dir="${GA_DATA_ROOT}/run/locks/wiki-lock-wiki-compile.lock"
  cp "${GA}/scripts/wiki-lock.sh" "${SCRIPTS}/"
  cp "${GA}/scripts/lib/path-guard.sh" "${SCRIPTS}/lib/"
  export WIKI_LOCK_LEGACY_ROOT="${WORK}/legacy-locks"
  # The first stage says that it runs, waits to be let go and ends well, so only the signal can stop
  # the run.
  cat >"${WORK}/bin/python-traced" <<'SH'
#!/bin/sh
printf '%s=\n' "$(basename "$1")" >>"${TOKEN_TRACE}"
: >"${STAGE_GATE}.running"
tries=0
while [ ! -e "${STAGE_GATE}.go" ] && [ "${tries}" -lt 200 ]; do
  sleep 0.1
  tries=$((tries + 1))
done
SH

  # row = the signal | the run's exit status
  for row in "TERM|143" "INT|130"; do
    signal="${row%%|*}"
    expected="${row##*|}"
    export STAGE_GATE="${WORK}/gate-${signal}"
    : >"${TOKEN_TRACE}"
    start_cycle
    await_file "${STAGE_GATE}.running" || { echo "${row}: no stage started: $(cat "${WORK}/cycle.log")"; return 1; }
    [[ "$(cat "${lock_dir}/pid")" == "${CYCLE_PID}" ]] || { echo "${row}: the run does not hold the lock"; return 1; }

    kill -s "${signal}" "${CYCLE_PID}"
    # the stage waits at its gate → a run that ends on the signal at once frees the lock within 2 seconds
    tries=0
    while [[ -e "${lock_dir}" ]] && ((tries < 20)); do
      sleep 0.1
      tries=$((tries + 1))
    done
    [[ -e "${lock_dir}" ]] || { echo "${row}: the lock was freed under the running stage"; return 1; }
    : >"${STAGE_GATE}.go"
    cycle_status=0
    wait "${CYCLE_PID}" || cycle_status=$?

    [[ "${cycle_status}" -eq "${expected}" ]] || {
      echo "${row}: status ${cycle_status}: $(cat "${WORK}/cycle.log")"
      return 1
    }
    # the wrapper's own date calls aside, the first stage is all that ran
    [[ "$(grep -v '^date=' "${TOKEN_TRACE}")" == "wiki_daemon_cycle.py=" ]] || {
      echo "${row}: later work ran: $(cat "${TOKEN_TRACE}")"
      return 1
    }
    [[ ! -e "${lock_dir}" ]] || { echo "${row}: the lock is still there"; return 1; }
  done
}
