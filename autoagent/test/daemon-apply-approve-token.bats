#!/usr/bin/env bats
# daemon-apply-approve-token.bats — a run as monitor-user is the monitor's approve click only when it
# takes the one-use record the monitor wrote for that proposal; every other run as monitor-user exits
# 30 before the lock and before any statement.
#
# Hermetic: a temp HOME and data root, a psql stub that records each call and fails, and the re-entry
# sentinel so no run shells the suite. The script is the real one, run directly.
#
# Run via: bats autoagent/test/daemon-apply-approve-token.bats
# Requires: bats >= 1.5.0, bash 3.2+, git, python3

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_SCRIPT="${GA}/autoagent/daemon-apply.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=approve-token.bash
source "${GA}/autoagent/test/approve-token.bash"

ROW_ID=4242

setup() {
  [[ -f "${REAL_SCRIPT}" ]] || skip "daemon-apply.sh not found: ${REAL_SCRIPT}"
  # pwd -P resolves /var -> /private/var so the script's realpath checks see one spelling.
  WORK="$(ga_mktemp_dir_resolved -t daemon-apply-approve-token.XXXXXX)"
  FAKE_HOME="${WORK}/home"
  DATA_ROOT="${FAKE_HOME}/.glass-atrium"
  TOKENS="${DATA_ROOT}/data/approve-tokens"
  AGENTS="${WORK}/agents"
  REPORTS="${WORK}/reports"
  STUB="${WORK}/bin"
  PSQL_CALLS="${WORK}/psql.calls"
  mkdir -p -- "${FAKE_HOME}" "${AGENTS}" "${REPORTS}" "${STUB}"
  cat >"${STUB}/psql" <<'STUB_EOF'
#!/usr/bin/env bash
printf 'call\n' >>"${STUB_PSQL_CALLS}"
exit 1
STUB_EOF
  chmod +x "${STUB}/psql"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
  return 0
}

# run_apply [ARGS...] — the real script with the stub psql first, a temp HOME and data root.
# AUTOAGENT_APPROVE_TOKEN reaches it only when the caller sets it.
run_apply() {
  run env PATH="${STUB}:${PATH}" \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${DATA_ROOT}" \
    AUTOAGENT_REPORTS_DIR="${REPORTS}" AUTOAGENT_PREFLIGHT_ACTIVE=1 \
    STUB_PSQL_CALLS="${PSQL_CALLS}" \
    bash "${REAL_SCRIPT}" --agents-dir "${AGENTS}" "$@"
}

# record_path VALUE — where the monitor's record for VALUE lives.
record_path() {
  printf '%s/%s\n' "${TOKENS}" \
    "$(python3 -c 'import hashlib, sys; print(hashlib.sha256(sys.argv[1].encode()).hexdigest())' "$1")"
}

psql_calls() {
  [[ -f "${PSQL_CALLS}" ]] || {
    printf '0\n'
    return 0
  }
  grep -c . "${PSQL_CALLS}" || true
}

# refused NAME REASON — the last run stopped at the approve record: exit 30, the one refusal line
# with REASON, and no statement issued.
refused() {
  [[ "${status}" -eq 30 ]] || {
    echo "$1: exit ${status}: ${output}"
    return 1
  }
  [[ "${output}" == *"REFUSED proposal id="*" actor=monitor-user — "*"$2"*"; nothing applied, row left as it was"* ]] || {
    echo "$1: refusal line: ${output}"
    return 1
  }
  [[ "$(psql_calls)" -eq 0 ]] || {
    echo "$1: $(psql_calls) statement(s) issued"
    return 1
  }
}

@test "a run as monitor-user with the monitor's record takes it and goes on to the row" {
  local token record
  token="$(issue_approve_token "${DATA_ROOT}" "${ROW_ID}")"
  record="$(record_path "${token}")"
  [[ -f "${record}" ]] || return 1
  AUTOAGENT_APPROVE_TOKEN="${token}" run_apply --proposal-id "${ROW_ID}" --actor monitor-user
  [[ "${status}" -ne 30 && "${output}" != *"approve record"* && "${output}" != *"AUTOAGENT_APPROVE_TOKEN"* ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  [[ ! -e "${record}" ]] || return 1
  # past the gate: the row read reached psql
  [[ "$(psql_calls)" -ge 1 ]] || return 1
}

@test "one record backs one run: the same value a second time is refused" {
  local token
  token="$(issue_approve_token "${DATA_ROOT}" "${ROW_ID}")"
  AUTOAGENT_APPROVE_TOKEN="${token}" run_apply --proposal-id "${ROW_ID}" --actor monitor-user
  [[ "${status}" -ne 30 ]] || return 1
  : >"${PSQL_CALLS}"
  AUTOAGENT_APPROVE_TOKEN="${token}" run_apply --proposal-id "${ROW_ID}" --actor monitor-user
  refused "second use" "no approve record exists for the value handed over" || return 1
}

@test "a run as monitor-user without a value that names a record is refused" {
  # name | the value handed over | the refusal names
  local rows=(
    "no value||AUTOAGENT_APPROVE_TOKEN holds no approve value"
    "a value that is not 64 hex digits|../../etc/hostname|AUTOAGENT_APPROVE_TOKEN holds no approve value"
    "an upper-case value|$(printf 'A%.0s' $(seq 1 64))|AUTOAGENT_APPROVE_TOKEN holds no approve value"
    "a well-formed value no record was written for|$(printf 'a%.0s' $(seq 1 64))|no approve record exists for the value handed over"
  )
  local row name value reason kept
  # another proposal's live record is never spent by a run that does not hold its value
  kept="$(record_path "$(issue_approve_token "${DATA_ROOT}" "${ROW_ID}")")"
  for row in "${rows[@]}"; do
    IFS='|' read -r name value reason <<<"${row}"
    AUTOAGENT_APPROVE_TOKEN="${value}" run_apply --proposal-id "${ROW_ID}" --actor monitor-user
    refused "${name}" "${reason}" || return 1
    [[ -f "${kept}" ]] || {
      echo "${name}: the unrelated record is gone"
      return 1
    }
  done
  # the variable absent altogether
  run env -u AUTOAGENT_APPROVE_TOKEN PATH="${STUB}:${PATH}" \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${DATA_ROOT}" \
    AUTOAGENT_REPORTS_DIR="${REPORTS}" AUTOAGENT_PREFLIGHT_ACTIVE=1 STUB_PSQL_CALLS="${PSQL_CALLS}" \
    bash "${REAL_SCRIPT}" --agents-dir "${AGENTS}" --proposal-id "${ROW_ID}" --actor monitor-user
  [[ "${status}" -eq 30 ]] || return 1
  refused "the variable unset" "AUTOAGENT_APPROVE_TOKEN holds no approve value" || return 1
}

@test "a record that does not fit the run is refused and spent" {
  # name | what is done to the record before the run | the refusal names
  local rows=(
    "it names another proposal|other-proposal|the approve record names another proposal"
    "it is older than its window|aged|the approve record is older than 120 s"
    "its group can read it|group-readable|the approve record is not this user's own private file"
  )
  local row name change reason token record
  for row in "${rows[@]}"; do
    IFS='|' read -r name change reason <<<"${row}"
    token="$(issue_approve_token "${DATA_ROOT}" "${ROW_ID}")"
    record="$(record_path "${token}")"
    case "${change}" in
      other-proposal) printf '%s\n' "$((ROW_ID + 1))" >"${record}" ;;
      aged) python3 -c 'import os, sys, time; t = time.time() - 600; os.utime(sys.argv[1], (t, t))' "${record}" ;;
      group-readable) chmod 640 "${record}" ;;
      *) return 1 ;;
    esac
    AUTOAGENT_APPROVE_TOKEN="${token}" run_apply --proposal-id "${ROW_ID}" --actor monitor-user
    refused "${name}" "${reason}" || return 1
    [[ ! -e "${record}" ]] || {
      echo "${name}: the record is still there"
      return 1
    }
  done
}

@test "a record folder or record that is not a plain private one is refused" {
  local token record elsewhere="${WORK}/elsewhere"
  mkdir -p -- "${elsewhere}"

  # the folder lets other users write into it
  token="$(issue_approve_token "${DATA_ROOT}" "${ROW_ID}")"
  chmod 777 "${TOKENS}"
  AUTOAGENT_APPROVE_TOKEN="${token}" run_apply --proposal-id "${ROW_ID}" --actor monitor-user
  refused "a folder others can write" "the approve-record folder is not this user's own private folder" || return 1
  chmod 700 "${TOKENS}"

  # the record is a link to a file that would otherwise fit
  token="$(issue_approve_token "${DATA_ROOT}" "${ROW_ID}")"
  record="$(record_path "${token}")"
  mv -- "${record}" "${elsewhere}/record"
  ln -s "${elsewhere}/record" "${record}"
  AUTOAGENT_APPROVE_TOKEN="${token}" run_apply --proposal-id "${ROW_ID}" --actor monitor-user
  refused "a linked record" "no approve record exists for the value handed over" || return 1
  [[ -f "${elsewhere}/record" ]] || return 1

  # the folder itself is a link
  token="$(issue_approve_token "${DATA_ROOT}" "${ROW_ID}")"
  mv -- "${TOKENS}" "${elsewhere}/tokens"
  ln -s "${elsewhere}/tokens" "${TOKENS}"
  AUTOAGENT_APPROVE_TOKEN="${token}" run_apply --proposal-id "${ROW_ID}" --actor monitor-user
  refused "a linked folder" "the approve-record folder is not this user's own private folder" || return 1
}

@test "a run as monitor-user that names no proposal, and a dry run, are held to the same record" {
  local token record
  token="$(issue_approve_token "${DATA_ROOT}" "${ROW_ID}")"
  record="$(record_path "${token}")"
  AUTOAGENT_APPROVE_TOKEN="${token}" run_apply --actor monitor-user
  refused "no --proposal-id" "no --proposal-id was given" || return 1
  [[ -f "${record}" ]] || return 1

  run_apply --proposal-id "${ROW_ID}" --actor monitor-user --dry-run
  refused "a dry run with no value" "AUTOAGENT_APPROVE_TOKEN holds no approve value" || return 1
  [[ -f "${record}" ]] || return 1

  AUTOAGENT_APPROVE_TOKEN="${token}" run_apply --proposal-id "${ROW_ID}" --actor monitor-user --dry-run
  [[ "${status}" -ne 30 ]] || {
    echo "a dry run with its record: exit ${status}: ${output}"
    return 1
  }
  [[ ! -e "${record}" ]] || return 1
}

@test "a relative data root is refused with its cause, and the record is left alone" {
  local token record
  token="$(issue_approve_token "${DATA_ROOT}" "${ROW_ID}")"
  record="$(record_path "${token}")"
  # run from the home folder, where the relative name does lead to the record: the refusal is for the
  # relative root itself, not for a record that happens to be out of reach
  cd -- "${FAKE_HOME}" || return 1
  AUTOAGENT_APPROVE_TOKEN="${token}" run env PATH="${STUB}:${PATH}" \
    HOME="${FAKE_HOME}" GA_DATA_ROOT=".glass-atrium" \
    AUTOAGENT_REPORTS_DIR="${REPORTS}" AUTOAGENT_PREFLIGHT_ACTIVE=1 \
    STUB_PSQL_CALLS="${PSQL_CALLS}" \
    bash "${REAL_SCRIPT}" --agents-dir "${AGENTS}" --proposal-id "${ROW_ID}" --actor monitor-user
  # back out before teardown removes the folder
  cd -- "${BATS_TEST_DIRNAME}" || return 1
  refused "relative data root" "GA_DATA_ROOT is not an absolute path" || return 1
  [[ -f "${record}" ]] || {
    echo "the record was taken although the run was refused"
    return 1
  }
}

@test "the machine actor's runs need no record and leave one alone" {
  local token record
  token="$(issue_approve_token "${DATA_ROOT}" "${ROW_ID}")"
  record="$(record_path "${token}")"
  run_apply --proposal-id "${ROW_ID}"
  [[ "${status}" -ne 30 && "${output}" != *"approve record"* ]] || {
    echo "no --actor: exit ${status}: ${output}"
    return 1
  }
  AUTOAGENT_APPROVE_TOKEN="${token}" run_apply --proposal-id "${ROW_ID}" --actor daemon-apply-flip
  [[ "${status}" -ne 30 && "${output}" != *"approve record"* ]] || {
    echo "the machine actor: exit ${status}: ${output}"
    return 1
  }
  [[ -f "${record}" ]] || return 1
}
