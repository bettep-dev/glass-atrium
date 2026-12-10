#!/usr/bin/env bats
# ci-pass-gate.bats — ci-pass, the one required check on main, passes only when every job it
# needs succeeded or was skipped by its own change-filter `if:`; any other result fails it,
# a job that never ran included. Runs the gate's real step body against needs-context JSON.
#
# Run via: bats scripts/test/ci-pass-gate.bats
# Requires: bats >= 1.5.0, bash 3.2+, jq

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"

setup() {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/ is absent from a consumer install"
  GATE="${BATS_TEST_TMPDIR:?}/gate.sh"
  get_step_run_body "${CI_YML}" assert-needs >"${GATE}"
}

# Job ids listed under the ci-pass job's `needs:`.
_get_gate_needs() {
  awk '
    /^  ci-pass:/ { in_job = 1; next }
    in_job && /^  [a-z]/ { exit }
    in_job && /^    needs:/ { in_needs = 1; next }
    in_needs && /^      - / { print $2; next }
    in_needs { exit }
  ' "${CI_YML}"
}

# The detect-changes output key a job's own `if:` reads, or nothing for a job with no such if.
_get_filter_key() {
  awk -v job="$1" '
    $0 == "  " job ":" { in_job = 1; next }
    in_job && /^  [a-z]/ { exit }
    in_job && /^    if:/ && match($0, /needs\.detect-changes\.outputs\.[a-z]+ == .true./) {
      key = substr($0, RSTART + length("needs.detect-changes.outputs.")); sub(/ .*/, "", key); print key; exit
    }
  ' "${CI_YML}"
}

# Needs-context JSON with every needed job a success and every filter output at <filter>,
# then <override> (a jq update) applied.
_build_needs() {
  local filter="$1" override="$2" jobs
  jobs="$(_get_gate_needs)"
  jq -nc --arg jobs "${jobs}" --arg filter "${filter}" "
    \$jobs | split(\"\\n\") | map(select(. != \"\")
      | {key: ., value: {result: \"success\", outputs: {}}}) | from_entries
    | .[\"detect-changes\"].outputs = {bash: \$filter, python: \$filter, monitor: \$filter}
    | ${override}"
}

_run_gate() {
  run env NEEDS="$1" bash --noprofile --norc -e "${GATE}" </dev/null
}

@test "ci-pass: the gate passes only on success or a filter-skip, whatever result a job reports" {
  local name filter override expected needs
  while IFS=';' read -r name filter override expected; do
    needs="$(_build_needs "${filter}" "${override}")"
    _run_gate "${needs}"
    if [[ "${expected}" == pass ]]; then
      [[ "${status}" -eq 0 ]] || {
        echo "${name}: want pass, got exit ${status}"
        echo "${output}"
        return 1
      }
    else
      [[ "${status}" -ne 0 && "${output}" == *"${expected}"* ]] || {
        echo "${name}: want a failure naming '${expected}', got exit ${status}"
        echo "${output}"
        return 1
      }
    fi
  done <<'EOF'
every needed job green;true;.;pass
the change filter skipped a job it gates;false;.["test-monitor"].result = "skipped";pass
one job failed;true;.["test-bash"].result = "failure";test-bash
one job cancelled;true;.["test-install-macos"].result = "cancelled";test-install-macos
a never-acquired job reported as skipped;true;.["test-install-macos"].result = "skipped";test-install-macos
a never-acquired job reported with no result;true;.["test-install-macos"].result = "";test-install-macos
a filter-gated job skipped though its filter said run;true;.["test-monitor"].result = "skipped";test-monitor
detect-changes failed and every job it gates skipped;;.["detect-changes"].result = "failure" | .["test-bash"].result = "skipped";detect-changes
EOF
}

@test "ci-pass: every run logs each needed job with the result the gate judged, pass or fail" {
  local name filter override expected needs verdict listing line
  while IFS=';' read -r name filter override expected; do
    needs="$(_build_needs "${filter}" "${override}")"
    _run_gate "${needs}"
    verdict=fail
    [[ "${status}" -eq 0 ]] && verdict=pass
    [[ "${verdict}" == "${expected}" ]] || {
      echo "${name}: want ${expected}, got exit ${status}"
      echo "${output}"
      return 1
    }
    listing="$(jq -r 'to_entries[] | "  \(.key): \(.value.result)"' <<<"${needs}")"
    [[ -n "${listing}" ]] || {
      echo "${name}: no needed jobs to list"
      return 1
    }
    while IFS= read -r line; do
      grep -Fqx -- "${line}" <<<"${output}" || {
        echo "${name}: the log lacks the line '${line}'"
        echo "${output}"
        return 1
      }
    done <<<"${listing}"
  done <<'EOF'
a green run with a filter-skipped job;false;.["test-monitor"].result = "skipped";pass
a run with a failed job;true;.["test-bash"].result = "failure";fail
a never-acquired job reported with no result;true;.["test-install-macos"].result = "";fail
EOF
}

@test "ci-pass: a skipped needed job passes the gate exactly when its own if: reads a filter output the run set to false" {
  local job jobs key filter verdict want needs count=0
  jobs="$(_get_gate_needs)"
  while read -r job; do
    [[ -n "${job}" ]] || continue
    count=$((count + 1))
    key="$(_get_filter_key "${job}")"
    for filter in true false; do
      want=fail
      [[ -n "${key}" && "${filter}" == false ]] && want=pass
      needs="$(_build_needs "${filter}" ".[\"${job}\"].result = \"skipped\"")"
      _run_gate "${needs}"
      verdict=fail
      [[ "${status}" -eq 0 ]] && verdict=pass
      [[ "${verdict}" == "${want}" ]] || {
        echo "${job} skipped, filter outputs ${filter}, if-key '${key}': want ${want}, got ${verdict}"
        echo "${output}"
        return 1
      }
    done
  done <<<"${jobs}"
  [[ "${count}" -gt 0 ]] || {
    echo "no needs read from the ci-pass job"
    return 1
  }
}
