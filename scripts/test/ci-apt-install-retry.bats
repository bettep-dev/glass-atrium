#!/usr/bin/env bats
# ci-apt-install-retry.bats — the shared apt install action bounds each attempt, retries a failed
# attempt 1 exactly once with a warning, and starts attempt 2 only once attempt 1's process tree is
# gone and no apt/dpkg lock is held — never by deleting a lock file. Each composite that calls it
# hands over its own command, and each CI step around it outlasts the worst case.
# Runs the action's real run body against stub commands with short bounds.
#
# Run via: bats scripts/test/ci-apt-install-retry.bats
# Requires: bats >= 1.5.0, bash 3.2+

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
RETRY_YML="${GA}/.github/actions/retry-apt-install/action.yml"
PLAYWRIGHT_YML="${GA}/.github/actions/install-playwright-chromium/action.yml"
POSTGRES_YML="${GA}/.github/actions/setup-postgres-peer-auth/action.yml"
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"

setup() {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/ is absent from a consumer install"
  STATE="${BATS_TEST_TMPDIR:?}/state"
  WORKSPACE="${BATS_TEST_TMPDIR}/workspace"
  mkdir -p "${STATE}" "${WORKSPACE}/monitor"
  : >"${STATE}/calls"
  : >"${STATE}/lock-frontend"
  : >"${STATE}/lock"
}

teardown() {
  local holder="${STATE:-}/outside-holder.pid" pid
  [[ -s "${holder}" ]] || return 0
  pid="$(cat "${holder}")"
  { kill "${pid}" && wait "${pid}"; } 2>/dev/null || true
}

# Stubs on one PATH dir. A lock counts as held while the pid in a holder file runs, standing for an
# apt-get that still has the dpkg lock open.
# install-harbor: plays the per-attempt behaviour named in INSTALL_PLAN (comma list) and logs
# whether a lock was held as the attempt started.
# npx, apt-get: log the call with the directory it ran in; the first `install` call fails.
_create_stubs() {
  local bin="${BATS_TEST_TMPDIR}/stub-bin"
  mkdir -p "${bin}"
  printf '#!/usr/bin/env bash\nexec "$@"\n' >"${bin}/sudo"
  cat >"${bin}/dpkg" <<'STUB'
#!/usr/bin/env bash
printf 'dpkg %s\n' "$*" >>"${STATE:?}/calls"
STUB
  cat >"${bin}/fuser" <<'STUB'
#!/usr/bin/env bash
for holder in "${STATE:?}/tree-holder.pid" "${STATE}/outside-holder.pid"; do
  [[ -s "${holder}" ]] && kill -0 "$(cat "${holder}")" 2>/dev/null && exit 0
done
exit 1
STUB
  cat >"${bin}/install-harbor" <<'STUB'
#!/usr/bin/env bash
attempt=$(($(grep -c '^install-harbor ' "${STATE:?}/calls" || true) + 1))
lock=free
fuser "${STATE}/lock" && lock=held
printf 'install-harbor attempt=%s lock=%s\n' "${attempt}" "${lock}" >>"${STATE}/calls"
case "$(cut -d, -f"${attempt}" <<<"${INSTALL_PLAN:?}")" in
  ok) exit 0 ;;
  hang) exec sleep 20 ;;
  hang-holding-lock)
    bash -c 'trap "sleep 2; exit 0" TERM; echo $$ >"${STATE}/tree-holder.pid"; for ((i = 0; i < 100; i++)); do sleep 0.2; done' \
      >/dev/null 2>&1 &
    exec sleep 20
    ;;
  *) exit 3 ;;
esac
STUB
  cat >"${bin}/npx" <<'STUB'
#!/usr/bin/env bash
call="${0##*/} $* (in ${PWD##*/})"
printf '%s\n' "${call}" >>"${STATE:?}/calls"
[[ " $* " == *' install '* && "$(grep -cxF -- "${call}" "${STATE}/calls")" -eq 1 ]] && exit 100
exit 0
STUB
  cp "${bin}/npx" "${bin}/apt-get"
  chmod +x "${bin}"/*
}

# Runs the shared action's step body in <workspace dir> the way a composite `shell: bash` step runs
# it, with the given NAME=value step env and short cleanup bounds.
_run_install_step() {
  local dir="$1" body="${BATS_TEST_TMPDIR}/install.sh"
  shift
  get_step_run_body "${RETRY_YML}" retry-apt-install >"${body}"
  _create_stubs
  # shellcheck disable=SC2016  # the inner script expands its own arguments
  run env "$@" PATH="${BATS_TEST_TMPDIR}/stub-bin:${PATH}" STATE="${STATE}" \
    STOP_GRACE=4 LOCK_WAIT=2 LOCK_FILES="${STATE}/lock-frontend ${STATE}/lock" \
    bash -c 'cd -- "$1" && exec bash --noprofile --norc -eo pipefail "$2"' _ \
    "${WORKSPACE}/${dir}" "${body}" </dev/null 3>&-
}

_run_install_plan() {
  _run_install_step . INSTALL_PLAN="$1" INSTALL_TITLE='Harbor install' \
    INSTALL_COMMAND=install-harbor ATTEMPT_TIMEOUT=1
}

_assert_calls() {
  local expected="$1" actual
  actual="$(cat "${STATE}/calls")"
  [[ "${actual}" == "${expected}" ]] || {
    printf 'calls:\n%s\nexpected:\n%s\noutput:\n%s\n' "${actual}" "${expected}" "${output}"
    return 1
  }
}

_assert_lock_files_kept() {
  [[ -f "${STATE}/lock-frontend" && -f "${STATE}/lock" ]] || {
    echo "a lock file was deleted"
    return 1
  }
}

@test "apt install retry: an install that hangs on both attempts fails the step after one bounded retry and a warning" {
  _run_install_plan hang,hang
  [[ "${status}" -eq 124 ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  [[ "${output}" == *'::warning title=Harbor install::attempt 1 of 2 failed'* ]] || {
    echo "${output}"
    return 1
  }
  _assert_calls 'install-harbor attempt=1 lock=free
dpkg --configure -a
install-harbor attempt=2 lock=free'
}

@test "apt install retry: attempt 2 starts after attempt 1's lock-holding child has exited, and its success passes the step with the warning" {
  _run_install_plan hang-holding-lock,ok
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *'::warning title=Harbor install::attempt 1 of 2 failed'* ]] || {
    echo "${output}"
    return 1
  }
  _assert_calls 'install-harbor attempt=1 lock=free
dpkg --configure -a
install-harbor attempt=2 lock=free'
  _assert_lock_files_kept
}

@test "apt install retry: a lock still held after the wait fails the step without attempt 2 and keeps the lock files" {
  sleep 20 >/dev/null 2>&1 3>&- &
  echo "$!" >"${STATE}/outside-holder.pid"
  _run_install_plan hang,ok
  [[ "${status}" -ne 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *'::error title=Harbor install::'*'lock is still held'* ]] || {
    echo "${output}"
    return 1
  }
  _assert_calls 'install-harbor attempt=1 lock=held'
  _assert_lock_files_kept
}

@test "apt install retry: a first attempt that succeeds runs once with no warning" {
  _run_install_plan ok
  [[ "${status}" -eq 0 && "${output}" != *'::warning'* ]] || {
    echo "${output}"
    return 1
  }
  _assert_calls 'install-harbor attempt=1 lock=free'
}

# NAME=value per `env:` entry and `working-directory:` of the shared action's step as the calling
# step <id> of <action> sets them: an input takes the caller's `with:` value, else its default.
# Returns: 1 with a stderr line per input that has neither.
_get_caller_env() {
  awk -v step_id="$2" '
    function get_value(line) {
      sub(/^[^:]*:[[:space:]]*/, "", line)
      gsub(/^"|"$/, "", line)
      return line
    }
    /^[[:space:]]*(#|$)/ { next }
    { key = $1; sub(/:$/, "", key) }
    FNR == NR {
      if (/^[[:space:]]*- /) in_step = 0
      if (in_step && NF > 1) given[key] = get_value($0)
      if ($1 == "id:" && $2 == step_id) in_step = 1
      next
    }
    /^runs:/ { in_runs = 1 }
    !in_runs && /^  [a-z]/ { input = key }
    !in_runs && key == "default" && !(input in given) { given[input] = get_value($0) }
    $1 == "run:" { exit }
    in_runs && NF > 1 && (key ~ /^[A-Z_]+$/ || key == "working-directory") {
      value = get_value($0)
      if (value ~ /^\$\{\{ inputs\./) {
        input = value
        gsub(/^\$\{\{ inputs\.| \}\}$/, "", input)
        if (!(input in given)) {
          print "no value for the input " input > "/dev/stderr"
          failed = 1
          next
        }
        value = given[input]
      }
      print key "=" value
    }
    END { exit failed }
  ' "$1" "${RETRY_YML}"
}

@test "apt install retry: each calling composite runs its own command, in its directory and under its title, on both attempts" {
  local name action step title calls caller_env line dir
  local -a step_env
  while IFS='|' read -r name action step title calls; do
    : >"${STATE}/calls"
    step_env=()
    dir=""
    caller_env="$(_get_caller_env "${action}" "${step}")"
    while IFS= read -r line; do
      step_env+=("${line}")
      [[ "${line}" != working-directory=* ]] || dir="${line#*=}"
    done <<<"${caller_env}"
    _run_install_step "${dir}" "${step_env[@]}"
    [[ "${status}" -eq 0 && "${output}" == *"::warning title=${title}::attempt 1 of 2 failed (exit 100)"* ]] || {
      printf '%s: exit %s\n%s\n' "${name}" "${status}" "${output}"
      return 1
    }
    calls="$(printf '%b' "${calls}")"
    _assert_calls "${calls}"$'\ndpkg --configure -a\n'"${calls}" || {
      echo "row: ${name}"
      return 1
    }
  done <<EOF
playwright|${PLAYWRIGHT_YML}|playwright-install|Playwright install|npx playwright install --with-deps chromium (in monitor)
postgres|${POSTGRES_YML}|postgres-install|Postgres install|apt-get update (in workspace)\napt-get install -y postgresql postgresql-contrib (in workspace)
EOF
}

# Each "<uses> <timeout-minutes>" of a ci.yml step named <name>.
_get_ci_step_bounds() {
  awk -v name="$1" '
    $0 ~ /^[[:space:]]*- / { if (in_step) print uses, minutes; in_step = 0 }
    { line = $0; sub(/^[[:space:]]*- name: /, "", line) }
    line == name { in_step = 1; uses = "-"; minutes = 0; next }
    in_step && $1 == "uses:" { uses = $2 }
    in_step && $1 == "timeout-minutes:" { minutes = $2 }
    END { if (in_step) print uses, minutes }
  ' "${CI_YML}"
}

# The default of the input <name> in <action>.
_get_input_default() {
  awk -v key="$2:" '
    $1 == key { in_input = 1; next }
    in_input && $1 == "default:" { gsub(/"/, "", $2); print $2; exit }
  ' "$1"
}

@test "apt install retry: every CI step around it outlasts two attempts, their cleanup and the composite's own readiness loop" {
  local postgres_readiness step_name action step readiness step_env attempt grace lock_wait worst bounds uses minutes count
  postgres_readiness=$(($(_get_input_default "${POSTGRES_YML}" retries) * $(_get_input_default "${POSTGRES_YML}" retry-interval)))
  ((postgres_readiness > 0)) || {
    echo "the Postgres action declares no retries / retry-interval default"
    return 1
  }
  while IFS='|' read -r step_name action step readiness; do
    step_env="$(_get_caller_env "${action}" "${step}")"
    attempt="$(sed -n 's/^ATTEMPT_TIMEOUT=//p' <<<"${step_env}")"
    grace="$(sed -n 's/^STOP_GRACE=//p' <<<"${step_env}")"
    lock_wait="$(sed -n 's/^LOCK_WAIT=//p' <<<"${step_env}")"
    [[ -n "${attempt}" && -n "${grace}" && -n "${lock_wait}" ]] || {
      printf '%s: no ATTEMPT_TIMEOUT / STOP_GRACE / LOCK_WAIT in:\n%s\n' "${step_name}" "${step_env}"
      return 1
    }
    worst=$((2 * attempt + 2 * grace + lock_wait + readiness))
    bounds="$(_get_ci_step_bounds "${step_name}")"
    count=0
    while read -r uses minutes; do
      count=$((count + 1))
      [[ "${GA}/${uses#./}/action.yml" == "${action}" ]] || {
        echo "${step_name} ${count} uses ${uses}, not ${action}"
        return 1
      }
      ((minutes * 60 > worst)) || {
        echo "${step_name} ${count}: ${minutes} min does not outlast ${worst} s"
        return 1
      }
    done <<<"${bounds}"
    [[ "${count}" -eq 2 ]] || {
      echo "${step_name}: ${count} steps found, want 2"
      return 1
    }
  done <<EOF
Install Playwright chromium with system deps|${PLAYWRIGHT_YML}|playwright-install|0
Set up peer-auth Postgres on /tmp socket|${POSTGRES_YML}|postgres-install|${postgres_readiness}
EOF
}
