#!/usr/bin/env bats
# ci-postgres-install-retry.bats — the shared Postgres setup action's package install bounds each
# attempt, retries a failed attempt 1 exactly once with a warning, and starts attempt 2 only once
# attempt 1's process tree is gone and no apt/dpkg lock is held — never by deleting a lock file.
# Runs the composite's real run body against sudo / apt-get / fuser / dpkg stubs with short bounds.
#
# Run via: bats scripts/test/ci-postgres-install-retry.bats
# Requires: bats >= 1.5.0, bash 3.2+

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
ACTION_YML="${GA}/.github/actions/setup-postgres-peer-auth/action.yml"
STEP_NAME='Set up peer-auth Postgres on \/tmp socket'
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"

setup() {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/ is absent from a consumer install"
  STATE="${BATS_TEST_TMPDIR:?}/state"
  mkdir -p "${STATE}"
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

# Stubs on one PATH dir. `apt-get update` starts an attempt and plays the behaviour named in
# APT_PLAN (comma list) for it, logging whether a lock was held as it started; `apt-get install`
# fails when that attempt's plan is install-fails. A lock counts as held while the pid in a holder
# file runs, standing for an apt-get that still has the dpkg lock open.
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
  cat >"${bin}/apt-get" <<'STUB'
#!/usr/bin/env bash
attempt=$(grep -c '^apt-get update ' "${STATE:?}/calls" || true)
if [[ "$1" == update ]]; then
  attempt=$((attempt + 1))
  lock=free
  fuser "${STATE}/lock" && lock=held
  printf 'apt-get update attempt=%s lock=%s\n' "${attempt}" "${lock}" >>"${STATE}/calls"
else
  printf 'apt-get %s attempt=%s\n' "$*" "${attempt}" >>"${STATE}/calls"
fi
plan="$(cut -d, -f"${attempt}" <<<"${APT_PLAN:?}")"
case "$1:${plan}" in
  *:ok | update:install-fails) exit 0 ;;
  install:install-fails) exit 100 ;;
  update:hang) exec sleep 20 ;;
  update:hang-holding-lock)
    bash -c 'trap "sleep 2; exit 0" TERM; echo $$ >"${STATE}/tree-holder.pid"; while :; do sleep 0.2; done' \
      >/dev/null 2>&1 &
    exec sleep 20
    ;;
  *) exit 3 ;;
esac
STUB
  chmod +x "${bin}"/*
}

# Runs the composite's install step body the way a composite `shell: bash` step runs it.
_run_install_step() {
  local body="${BATS_TEST_TMPDIR}/install.sh"
  get_step_run_body "${ACTION_YML}" postgres-install >"${body}"
  _create_stubs
  run env PATH="${BATS_TEST_TMPDIR}/stub-bin:${PATH}" STATE="${STATE}" APT_PLAN="$1" \
    ATTEMPT_TIMEOUT=1 STOP_GRACE=4 LOCK_WAIT=2 LOCK_FILES="${STATE}/lock-frontend ${STATE}/lock" \
    bash --noprofile --norc -eo pipefail "${body}" </dev/null 3>&-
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

@test "postgres install: an apt fetch that hangs on both attempts fails the step after one bounded retry and a warning" {
  _run_install_step hang,hang
  [[ "${status}" -ne 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *'::warning'*'attempt 1 of 2 failed'* ]] || {
    echo "${output}"
    return 1
  }
  _assert_calls 'apt-get update attempt=1 lock=free
dpkg --configure -a
apt-get update attempt=2 lock=free'
}

@test "postgres install: attempt 2 starts after attempt 1's lock-holding child has exited, and its success passes the step with the warning" {
  _run_install_step hang-holding-lock,ok
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *'::warning'*'attempt 1 of 2 failed'* ]] || {
    echo "${output}"
    return 1
  }
  _assert_calls 'apt-get update attempt=1 lock=free
dpkg --configure -a
apt-get update attempt=2 lock=free
apt-get install -y postgresql postgresql-contrib attempt=2'
  _assert_lock_files_kept
}

@test "postgres install: a package install that fails once is retried once and its second success passes the step" {
  _run_install_step install-fails,ok
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *'::warning'*'attempt 1 of 2 failed (exit 100)'* ]] || {
    echo "${output}"
    return 1
  }
  _assert_calls 'apt-get update attempt=1 lock=free
apt-get install -y postgresql postgresql-contrib attempt=1
dpkg --configure -a
apt-get update attempt=2 lock=free
apt-get install -y postgresql postgresql-contrib attempt=2'
}

@test "postgres install: a lock still held after the wait fails the step without attempt 2 and keeps the lock files" {
  sleep 20 >/dev/null 2>&1 3>&- &
  echo "$!" >"${STATE}/outside-holder.pid"
  _run_install_step hang,ok
  [[ "${status}" -ne 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" == *'::error'*'lock is still held'* ]] || {
    echo "${output}"
    return 1
  }
  _assert_calls 'apt-get update attempt=1 lock=held'
  _assert_lock_files_kept
}

@test "postgres install: a first attempt that succeeds runs once with no warning" {
  _run_install_step ok
  [[ "${status}" -eq 0 && "${output}" != *'::warning'* ]] || {
    echo "${output}"
    return 1
  }
  _assert_calls 'apt-get update attempt=1 lock=free
apt-get install -y postgresql postgresql-contrib attempt=1'
}

# Each "<uses> <timeout-minutes>" of a ci.yml step named STEP_NAME.
_get_setup_step_bounds() {
  awk -v name="${STEP_NAME}" '
    $0 ~ /^[[:space:]]*- / { if (in_step) print uses, minutes; in_step = 0 }
    $0 ~ "^[[:space:]]*- name: " name "$" { in_step = 1; uses = "-"; minutes = 0; next }
    in_step && $1 == "uses:" { uses = $2 }
    in_step && $1 == "timeout-minutes:" { minutes = $2 }
    END { if (in_step) print uses, minutes }
  ' "${CI_YML}"
}

# The composite's step env value <key>, or its input default when <key> is an input name.
_get_action_value() {
  awk -v key="$1:" '
    $1 == key && $2 != "" { gsub(/"/, "", $2); print $2; exit }
    $1 == key { in_input = 1; next }
    in_input && $1 == "default:" { gsub(/"/, "", $2); print $2; exit }
  ' "${ACTION_YML}"
}

@test "postgres install: both CI setup steps run the shared action under a step bound that outlasts two attempts, their cleanup and the readiness loop" {
  local attempt grace lock_wait retries interval worst bounds uses minutes count=0
  attempt="$(_get_action_value ATTEMPT_TIMEOUT)"
  grace="$(_get_action_value STOP_GRACE)"
  lock_wait="$(_get_action_value LOCK_WAIT)"
  retries="$(_get_action_value retries)"
  interval="$(_get_action_value retry-interval)"
  [[ -n "${attempt}" && -n "${grace}" && -n "${lock_wait}" && -n "${retries}" && -n "${interval}" ]] || {
    echo "the action declares no ATTEMPT_TIMEOUT / STOP_GRACE / LOCK_WAIT / retries / retry-interval"
    return 1
  }
  worst=$((2 * attempt + 2 * grace + lock_wait + retries * interval))
  bounds="$(_get_setup_step_bounds)"
  while read -r uses minutes; do
    count=$((count + 1))
    [[ "${uses}" == ./.github/actions/setup-postgres-peer-auth ]] || {
      echo "step ${count} does not use the shared action: ${uses}"
      return 1
    }
    ((minutes * 60 > worst)) || {
      echo "step ${count}: ${minutes} min does not outlast ${worst} s"
      return 1
    }
  done <<<"${bounds}"
  [[ "${count}" -eq 2 ]] || {
    printf 'setup steps found: %s\n%s\n' "${count}" "${bounds}"
    return 1
  }
}
