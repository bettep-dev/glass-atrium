#!/usr/bin/env bats
# ci-rerun-unassigned.bats — the re-run workflow re-runs a job of ci or macos-suites only when
# GitHub's own annotation says no hosted runner took it, within a fixed number of attempts, and does
# nothing whenever it cannot tell. Runs the workflow's real step body against a stub gh; job shapes
# and annotation texts are those GitHub returned for this repository's runs.
#
# Run via: bats scripts/test/ci-rerun-unassigned.bats
# Requires: bats >= 1.5.0, bash 3.2+, jq

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
MACOS_YML="${GA}/.github/workflows/macos-suites.yml"
RERUN_YML="${GA}/.github/workflows/rerun-unassigned-jobs.yml"
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"

LOST_NOTE='The job was not acquired by Runner of type hosted even after multiple attempts'
SUPERSEDED_NOTE='Canceling since a higher priority waiting request for ci-refs/heads/develop exists'

setup() {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/ is absent from a consumer install"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  BODY="${BATS_TEST_TMPDIR:?}/step.sh"
  STUB_BIN="${BATS_TEST_TMPDIR}/bin"
  STATE="${BATS_TEST_TMPDIR}/state.json"
  POSTS="${BATS_TEST_TMPDIR}/posts.log"
  GATE_NAME="$(get_job_name "${CI_YML}" ci-pass)"
  get_step_run_body "${RERUN_YML}" rerun-unassigned >"${BODY}"
  _create_gh_stub
}

# gh api over STATE: a GET answers from it, or fails when its value is null; a POST is logged.
_create_gh_stub() {
  mkdir -p "${STUB_BIN}"
  cat >"${STUB_BIN}/gh" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == api ]] || exit 64
if [[ "$2" == --method ]]; then
  printf '%s %s\n' "$3" "$4" >>"${POSTS:?}"
  exit "${POST_EXIT:-0}"
fi
path="${2%%\?*}"
case "${path#repos/acme/widget/}" in
  actions/runs/77) key='.run' ;;
  actions/workflows/ci.yml/runs) key='.runs' ;;
  actions/workflows/macos-suites.yml/runs) key='.macos_runs' ;;
  actions/runs/77/attempts/*/jobs) key='.jobs' ;;
  check-runs/*/annotations) id="${path%/annotations}"; key=".notes[\"${id##*/}\"]" ;;
  *) echo "unexpected GET $2" >&2; exit 64 ;;
esac
jq -e "${key}" "${STATE:?}" || { echo 'gh: Not Found (HTTP 404)' >&2; exit 1; }
STUB
  chmod +x "${STUB_BIN}/gh"
}

# STATE for a run whose job 11 no runner took and whose gate job failed on it, then <override>
# (a jq update) applied. macos_suites turns it into a run of macos-suites.yml whose only job no
# runner took; the ci run of the same push, which has a higher run number, stays listed.
_write_state() {
  jq -n --arg gate "${GATE_NAME}" --arg lost "${LOST_NOTE}" --arg superseded "${SUPERSEDED_NOTE}" "
    def job(\$id; \$name; \$conclusion; \$runner; \$steps): {id: \$id, name: \$name,
      status: \"completed\", conclusion: \$conclusion, runner_id: \$runner,
      runner_name: (if \$runner == 0 then \"\" else \"GitHub Actions \(\$runner)\" end),
      steps: [range(\$steps) | {number: .}]};
    def note(\$text): [{annotation_level: \"failure\", message: \$text},
      {annotation_level: \"notice\", message: \"Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.\"}];
    def add_job(\$job): .jobs.jobs += [\$job] | .jobs.total_count += 1;
    def add_unassigned(\$id; \$notes): add_job(job(\$id; \"unassigned \(\$id)\"; \"cancelled\"; 0; 0))
      | .notes[\"\(\$id)\"] = \$notes;
    def add_failed: add_job(job(21; \"test: bats\"; \"failure\"; 1000025893; 19));
    def drop_lost: .jobs.jobs |= map(select(.id != 11)) | .jobs.total_count -= 1;
    def macos_suites: .run += {path: \".github/workflows/macos-suites.yml\", run_number: 412}
      | .macos_runs = {workflow_runs: [.run]}
      | .jobs = {total_count: 0, jobs: []} | add_unassigned(11; note(\$lost));
    {run: {id: 77, path: \".github/workflows/ci.yml\", event: \"pull_request\", run_number: 1585,
        run_attempt: 1, status: \"completed\", conclusion: \"failure\",
        head_branch: \"fix/one\", head_repository: {id: 5}},
     jobs: {total_count: 0, jobs: []}, notes: {}}
    | .runs = {workflow_runs: [.run]} | .macos_runs = {workflow_runs: []}
    | add_job(job(1; \"gate: lint\"; \"success\"; 1000025890; 9))
    | add_job(job(2; \"test: skipped by filter\"; \"skipped\"; 0; 0))
    | add_unassigned(11; note(\$lost))
    | add_job(job(99; \$gate; \"failure\"; 1000025893; 3))
    | $1" >"${STATE}"
}

# Runs the step for event attempt <attempt>; POSTED = what it asked GitHub to re-run, or `none`.
_run_step() {
  : >"${POSTS}"
  run env PATH="${STUB_BIN}:${PATH}" STATE="${STATE}" POSTS="${POSTS}" POST_EXIT="${2:-0}" \
    GITHUB_REPOSITORY=acme/widget RUN_ID=77 RUN_ATTEMPT="$1" \
    bash --noprofile --norc -e "${BODY}" </dev/null
  POSTED="$(sed 's,^POST repos/acme/widget/actions/,,' "${POSTS}")"
  POSTED="${POSTED:-none}"
}

# Rows `<condition>;<state override>;<re-run asked for>;<text the log must hold>`.
_assert_rows() {
  local name override want text
  while IFS=';' read -r name override want text; do
    _write_state "${override//@/;}"
    _run_step 1
    [[ "${status}" -eq 0 && "${POSTED}" == "${want}" && "${output}" == *"${text}"* ]] || {
      printf '%s: exit %s, asked for %s, want %s and the text "%s"\n%s\n' \
        "${name}" "${status}" "${POSTED}" "${want}" "${text}" "${output}"
      return 1
    }
  done
}

@test "re-run: only jobs GitHub says no runner took are re-run, and never a job that failed otherwise" {
  # @ stands for the ; inside a jq call
  _assert_rows <<'ROWS'
one job had no runner;.;runs/77/rerun-failed-jobs;1 job(s)
two jobs had no runner;add_unassigned(12@ note($lost));runs/77/rerun-failed-jobs;2 job(s)
one had no runner and a test failed;add_failed;jobs/11/rerun;1 job(s)
one had no runner and one was superseded;add_unassigned(12@ note($superseded));jobs/11/rerun;1 job(s)
two had no runner and a test failed;add_unassigned(12@ note($lost)) | add_failed;none;no call re-runs only those
only a test failed;drop_lost | add_failed;none;no job is proven
a running job hit its time limit;drop_lost | add_job(job(22@ "slow"@ "cancelled"@ 1000025893@ 7)) | .notes["22"] = note($lost);none;no job is proven
a queued job was superseded by a newer push;.notes["11"] = note($superseded);none;no job is proven
an unassigned job carries no annotation;.notes["11"] = [];none;no job is proven
the run was cancelled;.run.conclusion = "cancelled";none;did not fail
the run is of another workflow file;.run.path = ".github/workflows/other.yml";none;not a run of ci.yml or macos-suites.yml
someone already started the next attempt;.run.run_attempt = 2 | .run.status = "queued";none;a later attempt exists
a newer run of the branch exists;.runs.workflow_runs += [.run | .run_number += 1];none;a newer run
a newer run of another branch exists;.runs.workflow_runs += [.run | .run_number += 1 | .head_branch = "fix/two"];runs/77/rerun-failed-jobs;1 job(s)
a newer run of a fork's branch of that name exists;.runs.workflow_runs += [.run | .run_number += 1 | .head_repository.id = 6];runs/77/rerun-failed-jobs;1 job(s)
the macOS suites had no runner;macos_suites;runs/77/rerun-failed-jobs;1 job(s)
a newer macOS suites run of the branch exists;macos_suites | .macos_runs.workflow_runs += [.run | .run_number += 1];none;a newer run
ROWS
}

@test "re-run: whatever it cannot read or parse, it re-runs nothing and says so in a warning" {
  _assert_rows <<'ROWS'
the run is unreadable;.run = null;none;::warning::
the run is not an object;.run = [1];none;::warning::
the list of runs is unreadable;.runs = null;none;::warning::
the list of runs has no runs key;.runs = {};none;::warning::
the jobs are unreadable;.jobs = null;none;::warning::
the job list is one page of several;.jobs.total_count = 101;none;::warning::
the annotations are unreadable;.notes["11"] = null;none;::warning::
the annotations are not a list of notes;.notes["11"] = [1];none;::warning::
ROWS
}

@test "re-run: a run is re-run at most three times, four attempts in all, read from its own attempt number" {
  local run_kind attempt want text
  # . = the ci run _write_state builds
  for run_kind in . macos_suites; do
    for attempt in 1 2 3 4 5 10; do
      want=none
      text="the last allowed attempt is used"
      if [[ "${attempt}" -le 3 ]]; then
        want=runs/77/rerun-failed-jobs
        text="re-run started for 1 job(s)"
      fi
      _write_state "${run_kind} | .run.run_attempt = ${attempt}"
      _run_step "${attempt}"
      [[ "${status}" -eq 0 && "${POSTED}" == "${want}" && "${output}" == *"${text}"* ]] || {
        echo "${run_kind}, attempt ${attempt}: exit ${status}, asked for ${POSTED}, want ${want} and the text \"${text}\""
        echo "${output}"
        return 1
      }
    done
  done
}

@test "re-run: a re-run call GitHub refuses fails the step" {
  _write_state .
  _run_step 1 1
  [[ "${status}" -ne 0 && "${output}" != *"re-run started"* ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
}

# The parts of the workflow file that decide what may start it and what its token may do, one
# `<part>|<value>` line each.
_get_workflow_surface() {
  awk '
    function add(part, text) { sub(/^ +/, "", text); found[part] = found[part] (found[part] == "" ? "" : ",") text }
    /^[^ ]/ { in_on = 0 }
    /^"on":$/ { in_on = 1; next }
    in_on && NF { add("trigger", $0) }
    /^permissions:/ { add("workflow token", $0) }
    in_grants && !/^      / { in_grants = 0 }
    /^    permissions:$/ { in_grants = 1; next }
    in_grants { add("job grants", $0) }
    /^ *(- )?uses:/ { add("actions", $0) }
    { rest = $0
      while (match(rest, /[$][{][{][^}]*[}][}]/)) {
        add("expressions", substr(rest, RSTART + 4, RLENGTH - 7)); rest = substr(rest, RSTART + RLENGTH)
      } }
    END {
      n = split("trigger;workflow token;job grants;actions;expressions", parts, ";")
      for (i = 1; i <= n; i++) print parts[i] "|" found[parts[i]]
    }
  ' "${RERUN_YML}"
}

@test "re-run: the workflow starts only when ci or macos-suites completes, may only write actions, and runs nothing of the run" {
  local names want actual
  names="$(sed -n 's/^name: //p' "${CI_YML}"), $(sed -n 's/^name: //p' "${MACOS_YML}")"
  # no action at all → no checkout and no artifact download
  want="trigger|workflow_run:,workflows: [${names}],types: [completed]
workflow token|permissions: {}
job grants|actions: write
actions|
expressions|github.token,github.event.workflow_run.id,github.event.workflow_run.run_attempt"
  actual="$(_get_workflow_surface)"
  [[ "${actual}" == "${want}" ]] || {
    printf 'got:\n%s\nwant:\n%s\n' "${actual}" "${want}"
    return 1
  }
  # shellcheck disable=SC2016  # the literal opening of a workflow expression
  run grep -nF '${{' "${BODY}"
  [[ "${status}" -eq 1 ]] || {
    echo "an expression is spliced into the script: ${output}"
    return 1
  }
}
