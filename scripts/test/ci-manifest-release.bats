#!/usr/bin/env bats
# ci-manifest-release.bats — the committed manifest.json must be current, and a release ships one
# built from the tagged tree. Runs the real `run:` bodies of the workflow steps that carry that
# policy against a sandbox repo holding a copy of the generator: gate-doctor fails on drift, and
# the release's build job regenerates the manifest carrying forward the last published asset, then
# verifies it. A release needs the tagged commit on main, the newest run of CI's required check on it
# green, and a tag that names the manifest's version.
# The release rows also hold the asset set together: what the build stages and drafts, what the
# attestation job signs and what gets published are the same three files, install.sh among them, and
# the READMEs point the one-line install at that asset. Only the attestation job may sign.
# Repo-only, like the other ci-*.bats suites; `gh` is a stub, nothing reaches the network.
#
# Run via: bats scripts/test/ci-manifest-release.bats
# Requires: bats >= 1.5.0, bash 3.2+, git, jq

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
RELEASE_YML="${GA}/.github/workflows/release.yml"
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/workflows is a manifest non-member, absent from a consumer install"
  [[ -f "${CI_YML}" && -f "${RELEASE_YML}" ]] || skip "workflow files absent"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  WORK="$(ga_mktemp_dir_resolved -t ci-manifest-release.XXXXXX)"
  REPO="${WORK}/repo"
  mkdir -p "${REPO}/scripts/lib" "${REPO}/agents" "${REPO}/rules" "${WORK}/bin" "${WORK}/runner"
  cp "${GA}/scripts/generate-manifest.sh" "${REPO}/scripts/"
  local lib
  for lib in apply-spine.sh path-guard.sh tracked-paths.sh; do
    cp "${GA}/scripts/lib/${lib}" "${REPO}/scripts/lib/"
  done
  printf '# agent alpha\n' >"${REPO}/agents/alpha.md"
  printf '# rule beta\n' >"${REPO}/rules/beta.md"
  printf '{"files":[],"hashes":{}}\n' >"${REPO}/manifest.json"
  git -C "${REPO}" init -q
  git -C "${REPO}" config user.email bats@test.local
  git -C "${REPO}" config user.name bats
  git -C "${REPO}" add -A
  git -C "${REPO}" commit -qm init
  "${REPO}/scripts/generate-manifest.sh" >/dev/null
  git -C "${REPO}" commit -qam manifest
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Run the dedented body of step <id or name> of <workflow> in the sandbox repo under the runner's
# default `bash -e`, with the Actions variables the release steps read.
run_step() {
  local body="${WORK}/step.sh"
  get_step_run_body "$1" "$2" >"${body}" || return 1
  run exec_step_body "${body}"
}

exec_step_body() {
  local sha
  sha="$(git -C "${REPO}" rev-parse HEAD)"
  cd -- "${REPO}" || return 1
  env PATH="${WORK}/bin:${PATH}" \
    RUNNER_TEMP="${WORK}/runner" GITHUB_ENV="${WORK}/github.env" \
    GITHUB_OUTPUT="${WORK}/github.output" \
    GITHUB_REPOSITORY="owner/repo" GITHUB_SHA="${sha}" GITHUB_REF_NAME="v${VERSION:-}" \
    LAST_RELEASE_MANIFEST="${LAST_RELEASE_MANIFEST:-}" \
    bash -e "$1"
}

# Edit a shipped file without regenerating — the committed manifest now lags the tree.
make_manifest_lag() {
  printf '# agent alpha, edited\n' >"${REPO}/agents/alpha.md"
  git -C "${REPO}" commit -qam edit-alpha
}

# gh stub: `api .../releases/tags/<tag>` answers GH_API_MODE (count:<n> | 404 | error, one tag's
# own as <tag>=<mode>); `release download` copies GH_ASSET to --output, or the staged assets to
# --dir; `release view` finds a release when GH_RELEASE_EXISTS is 1, none when it is 0 and fails to
# connect otherwise; `api .../commits/tags/<tag>` names GH_TAG_COMMIT (`none`: no such tag), or else
# the commit of the run; `api .../check-runs` serves the pages in GH_PAGES.
# Records every call in GH_LOG.
write_gh_stub() {
  cat >"${WORK}/bin/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${GH_LOG:?}"
case "$1 $2" in
  "api repos/owner/repo/releases/tags/"*)
    mode=error
    for entry in ${GH_API_MODE:?}; do
      case "${entry}" in
        "${2##*/}="*) mode="${entry#*=}"; break ;;
        *=*) ;;
        *) mode="${entry}" ;;
      esac
    done
    case "${mode}" in
      count:*) printf '%s\n' "${mode#count:}" ;;
      404) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
      *) echo "gh: error connecting to api.github.com" >&2; exit 1 ;;
    esac
    ;;
  "api repos/owner/repo/commits/tags/${GITHUB_REF_NAME:?}")
    commit="${GH_TAG_COMMIT:-${GITHUB_SHA:?}}"
    [[ "${commit}" != none ]] || { echo "gh: No commit found for the ref (HTTP 422)" >&2; exit 1; }
    [[ "$3 $4" == "--jq .sha" ]] || { echo "unexpected gh call: $*" >&2; exit 2; }
    printf '%s\n' "${commit}"
    ;;
  "api repos/owner/repo/commits/${GITHUB_SHA:?}/check-runs")
    pages=("${GH_PAGES:?}/1.json") filter=.
    while (($#)); do
      case "$1" in
        --paginate) pages=("${GH_PAGES}"/*.json) ;;
        --jq) filter="$2" ;;
      esac
      shift
    done
    # gh filters and prints each page as it arrives, so a later failure leaves the earlier output
    for page in "${pages[@]}"; do
      [[ -s "${page}" ]] || { echo "gh: Bad Gateway (HTTP 502)" >&2; exit 1; }
      jq -r "${filter}" "${page}"
    done
    ;;
  "release download")
    while (($#)); do
      if [[ "$1" == "--output" ]]; then cp -- "${GH_ASSET:?}" "$2"; exit 0; fi
      if [[ "$1" == "--dir" ]]; then cp -R -- "${RUNNER_TEMP:?}/release/." "$2"; exit 0; fi
      shift
    done
    exit 2
    ;;
  "release view")
    case "${GH_RELEASE_EXISTS:-0}" in
      1) ;;
      0) echo "release not found" >&2; exit 1 ;;
      *) echo "error connecting to api.github.com" >&2; exit 1 ;;
    esac
    ;;
  "release create" | "release edit") exit 0 ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
STUB
  chmod +x "${WORK}/bin/gh"
  export GH_LOG="${WORK}/gh.log"
  : >"${GH_LOG}"
}

# sleep stub: logs the seconds to SLEEP_LOG and puts the pages of GH_PAGES/next in place.
write_sleep_stub() {
  cat >"${WORK}/bin/sleep" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$1" >>"${SLEEP_LOG:?}"
for page in "${GH_PAGES:?}"/next/*.json; do
  [[ ! -e "${page}" ]] || mv -f -- "${page}" "${GH_PAGES}/"
done
STUB
  chmod +x "${WORK}/bin/sleep"
  export SLEEP_LOG="${WORK}/sleep.log" GH_PAGES="${WORK}/pages"
  : >"${SLEEP_LOG}"
  mkdir -p -- "${GH_PAGES}/next"
}

# Write page <n> of the tagged commit's check runs: 29 of other checks, a red one started last among
# them, and with <run> = `<id>@<time>=<conclusion>` one of check <name>, sent by GitHub Actions or by
# the app <run> ends in as `:<slug>`. No conclusion: still running; no time either: not started yet.
# <run> `unreadable`: a page GitHub fails to serve.
write_check_run_page() {
  local page="${GH_PAGES}/$1.json"
  if [[ "$3" == unreadable ]]; then : >"${page}"; return; fi
  jq -n --arg check "$2" --arg run "$3" '
    def check_run($id; $name; $time; $conclusion; $app): {id: $id, name: $name,
      status: (if $conclusion then "completed" elif $time then "in_progress" else "queued" end),
      conclusion: $conclusion, started_at: (if $time then "2026-12-27T\($time)Z" else null end),
      app: {slug: $app}};
    def text_or_null: if . == "" then null else . end;
    [range(1; 29) | check_run(58211460000 + .; "test: bats (\(.))"; "13:40:07"; "success"; "github-actions")]
    + [check_run(58211469999; "test: monitor"; "23:10:52"; "failure"; "github-actions")]
    + [$run | capture("^(?<id>[0-9]+)@(?<time>[0-9:]*)=(?<conclusion>[a-z_]*)(:(?<app>[a-z-]+))?$")
        | check_run(.id | tonumber; $check; .time | text_or_null; .conclusion | text_or_null;
            .app // "github-actions")]
    | {check_runs: .}
  ' >"${page}"
}

# A tagged release whose published asset recorded rules/beta.md at a hash the committed copy
# never carried, then a commit that drops beta.md and edits alpha.md without regenerating.
# Sets GH_ASSET (the published manifest) and RELEASED (that beta.md hash).
make_release_history() {
  git -C "${REPO}" tag v0.0.1
  RELEASED="ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12"
  GH_ASSET="${WORK}/published-manifest.json"
  jq --arg h "${RELEASED}" '.hashes["rules/beta.md"] = $h' "${REPO}/manifest.json" >"${GH_ASSET}"
  export GH_ASSET
  git -C "${REPO}" rm -q rules/beta.md
  printf '# agent alpha, edited\n' >"${REPO}/agents/alpha.md"
  git -C "${REPO}" commit -qam drop-beta
}

# Add the release builder and a repo-root install.sh to the sandbox repo, then commit a current
# manifest, so the release job's build step runs for real. Sets VERSION (the manifest version).
add_release_builder() {
  cp "${GA}/scripts/publish-release.sh" "${REPO}/scripts/"
  cp "${GA}/scripts/lib/atrium-config.sh" "${REPO}/scripts/lib/"
  printf '#!/usr/bin/env bash\necho sandbox installer\n' >"${REPO}/install.sh"
  git -C "${REPO}" add -A
  git -C "${REPO}" commit -qm release-builder
  "${REPO}/scripts/generate-manifest.sh" >/dev/null || return 1
  git -C "${REPO}" commit -qam manifest-with-builder
  VERSION="$(jq -r '.version' "${REPO}/manifest.json")"
}

# One name per line: the files in the release staging dir.
get_staged_assets() {
  (cd -- "${WORK}/runner/release" && ls) | LC_ALL=C sort
}

# The text of the release workflow's job <id>.
get_release_job() {
  awk -v job="$1" '
    /^  [a-z][a-z-]*:$/ { in_job = in_jobs && $1 == job ":" }
    /^jobs:$/ { in_jobs = 1 }
    in_job
  ' "${RELEASE_YML}"
}

# Stage the assets and take the build job's checksums output; exports CHECKSUMS.
stage_release_assets() {
  add_release_builder || return 1
  run_step "${RELEASE_YML}" build-assets
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  run_step "${RELEASE_YML}" asset-checksums
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  CHECKSUMS="$(sed -n '/^checksums<</,/^CHECKSUMS$/p' "${WORK}/github.output" | sed '1d;$d')"
  export CHECKSUMS
}

# One name per line: the asset files the recorded `gh release create` call was given.
get_uploaded_assets() {
  grep -F "release create" "${GH_LOG}" | tr ' ' '\n' \
    | sed -n "s|^${WORK}/runner/release/||p" | LC_ALL=C sort
}

@test "gate-doctor drift step: a current manifest passes with no annotation" {
  run_step "${CI_YML}" manifest-drift
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *"::"* ]] || return 1
}

@test "gate-doctor drift step: a lagging manifest fails the step with an error annotation" {
  make_manifest_lag
  run_step "${CI_YML}" manifest-drift
  [[ "${status}" -eq 1 ]] || { echo "exit ${status}"; echo "${output}"; return 1; }
  [[ "${output}" == *"::error title=manifest.json not current::"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"HASH mismatches"* ]] || return 1
}

@test "gate-doctor drift step: a structurally invalid manifest fails the step" {
  jq 'del(.modes)' "${REPO}/manifest.json" >"${WORK}/m.json"
  mv -f "${WORK}/m.json" "${REPO}/manifest.json"
  run_step "${CI_YML}" manifest-drift
  [[ "${status}" -ne 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"FAILED structural validation"* ]] || { echo "${output}"; return 1; }
}

@test "gate-doctor drift step: a check that cannot answer fails the step as unavailable, not as drift" {
  if ga_guard_path "${REPO:-}"; then rm -rf -- "${REPO:?}/.git"; fi
  [[ ! -e "${REPO}/.git" ]] || return 1
  run_step "${CI_YML}" manifest-drift
  [[ "${status}" -eq 3 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"::error title=manifest check unavailable::"* ]] || return 1
  [[ "${output}" != *"manifest.json not current"* ]] || return 1
}

@test "release: only a commit that main already holds may ship" {
  local tagged later row name main want text
  write_gh_stub
  tagged="$(git -C "${REPO}" rev-parse HEAD)"
  later="$(git -C "${REPO}" commit-tree -p HEAD -m later 'HEAD^{tree}')"
  # <condition>|<commit origin/main points at>|<exit>|<text>
  local -a table=(
    "main has no fetched ref||1|FATAL: ${tagged} is not reachable from origin/main"
    "the tagged commit is main's tip|${tagged}|0|ok: ${tagged} is reachable from origin/main"
    "main has moved past the tagged commit|${later}|0|ok: ${tagged} is reachable from origin/main"
    "the tagged commit is one ahead of main|${tagged}^|1|FATAL: ${tagged} is not reachable from origin/main"
  )
  for row in "${table[@]}"; do
    IFS='|' read -r name main want text <<<"${row}"
    if [[ -n "${main}" ]]; then git -C "${REPO}" update-ref refs/remotes/origin/main "${main}"; fi
    run_step "${RELEASE_YML}" "Require the tagged commit on main"
    [[ "${status}" -eq "${want}" && "${output}" == *"${text}"* ]] \
      || { echo "${name}: exit ${status}, want ${want} and '${text}': ${output}"; return 1; }
  done
}

# Minutes: the job limits on the longest `needs:` path of ci.yml that ends in ci-pass, GitHub's
# default limit for a job that states none.
# Returns: 1 when the ci-pass job names no needed job.
get_longest_ci_path() {
  awk '
    function get_path(job,   i, n, needed, longest, minutes) {
      n = split(needs[job], needed, " ")
      for (i = 1; i <= n; i++) {
        minutes = get_path(needed[i])
        if (minutes > longest) longest = minutes
      }
      return (job in limit ? limit[job] : 360) + longest
    }
    /^jobs:$/ { in_jobs = 1 }
    !in_jobs { next }
    in_list && /^      - / { needs[job] = needs[job] " " $2; next }
    { in_list = 0 }
    /^  [a-z][a-z0-9-]*:$/ { job = $1; sub(/:$/, "", job) }
    /^    timeout-minutes: / { limit[job] = $2 }
    /^    needs:$/ { in_list = 1 }
    /^    needs: / { gsub(/needs:|[][,]/, " "); needs[job] = $0 }
    END { if (needs["ci-pass"] == "") exit 1; print get_path("ci-pass") }
  ' "${CI_YML}"
}

@test "release: the wait for CI's required check outlasts the job limits on its longest path" {
  local limits waited
  limits="$(get_longest_ci_path)"
  write_gh_stub
  write_sleep_stub
  write_check_run_page 1 "$(get_job_name "${CI_YML}" ci-pass)" "58211461071@14:02:11="
  run_step "${RELEASE_YML}" require-ci-green
  [[ "${status}" -eq 1 && "${output}" == *"within the poll window"* ]] || { echo "${output}"; return 1; }
  waited="$(awk '{ seconds += $1 } END { print int(seconds / 60) }' "${SLEEP_LOG}")"
  [[ "${waited}" -gt "${limits}" ]] \
    || { echo "waited ${waited} min, the job limits add up to ${limits} min"; return 1; }
}

@test "release: the newest run of CI's required check that GitHub Actions sent decides" {
  local check row name first second later want text
  check="$(get_job_name "${CI_YML}" ci-pass)"
  write_gh_stub
  write_sleep_stub
  # <condition>|<run on page 1>|<run on page 2>|<run on page 2 after the first wait>|<exit>|<text>
  local -a table=(
    "green on the second page||58211461071@14:02:11=success||0|ok: ${check} concluded success"
    "red on the second page||58211461071@14:02:11=failure||1|concluded 'failure' (not success)"
    "red on the second page, an older green on the first|58211461070@14:02:11=success|58211461071@15:20:43=failure||1|concluded 'failure' (not success)"
    "green on the first page, an older red on the second|58211461071@15:20:43=success|58211461070@14:02:11=failure||0|ok: ${check} concluded success"
    # one more digit in the later id
    "a green and a later red of one start time|99999999999@14:02:11=success|100000000000@14:02:11=failure||1|concluded 'failure' (not success)"
    "still running beside an older green, then red|58211461070@14:02:11=success|58211461071@15:20:43=|58211461071@15:20:43=failure|1|concluded 'failure' (not success)"
    "not started beside an older green, then red|58211461070@14:02:11=success|58211461071@=|58211461071@15:20:43=failure|1|concluded 'failure' (not success)"
    "not started beside an older red, then green|58211461070@14:02:11=failure|58211461071@=|58211461071@15:20:43=success|0|ok: ${check} concluded success"
    "not started beside an older green, then cancelled without a start|58211461070@14:02:11=success|58211461071@=|58211461071@=cancelled|1|concluded 'cancelled' (not success)"
    "a finished green without a start time beside a red|58211461070@14:02:11=failure|58211461071@=success||1|concluded 'failure' (not success)"
    "no run of the check on either page||||1|within the poll window"
    "green from another app alone, then red from GitHub Actions||58211461071@14:02:11=success:release-helper|58211461072@14:09:30=failure|1|concluded 'failure' (not success)"
    "green from another app beside an older red|58211461070@14:02:11=failure|58211461071@15:20:43=success:release-helper||1|concluded 'failure' (not success)"
    "red from another app beside an older green|58211461070@14:02:11=success|58211461071@15:20:43=failure:release-helper||0|ok: ${check} concluded success"
    "green on the first page, the second one unreadable|58211461071@14:02:11=success|unreadable||1|HTTP 502"
  )
  for row in "${table[@]}"; do
    IFS='|' read -r name first second later want text <<<"${row}"
    write_check_run_page 1 "${check}" "${first}"
    write_check_run_page 2 "${check}" "${second}"
    if [[ -n "${later}" ]]; then write_check_run_page next/2 "${check}" "${later}"; fi
    run_step "${RELEASE_YML}" require-ci-green
    [[ "${status}" -eq "${want}" && "${output}" == *"${text}"* ]] \
      || { echo "${name}: exit ${status}, want ${want} and '${text}': ${output}"; return 1; }
  done
}

@test "release: the last release's asset is carried forward and the regenerated manifest verifies" {
  write_gh_stub
  make_release_history
  local committed_beta
  committed_beta="$(git -C "${REPO}" show v0.0.1:manifest.json | jq -r '.hashes["rules/beta.md"]')"

  GH_API_MODE=count:1 run_step "${RELEASE_YML}" last-release-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"ok: carrying forward the v0.0.1 release asset"* ]] || { echo "${output}"; return 1; }
  grep -qF "api repos/owner/repo/releases/tags/v0.0.1" "${GH_LOG}" || return 1
  LAST_RELEASE_MANIFEST="$(sed -n 's/^LAST_RELEASE_MANIFEST=//p' "${WORK}/github.env")"
  cmp -s "${LAST_RELEASE_MANIFEST}" "${GH_ASSET}" || return 1

  run_step "${RELEASE_YML}" regenerate-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"::notice title=manifest.json regenerated::"* ]] || { echo "${output}"; return 1; }
  # the dropped rule is retired at the hash the committed copy carried AND the one consumers received
  jq -e --arg a "${committed_beta}" --arg b "${RELEASED}" \
    '.retired["rules/beta.md"] == ([$a, $b] | sort)' "${REPO}/manifest.json" >/dev/null \
    || { jq '.retired' "${REPO}/manifest.json"; return 1; }

  run_step "${RELEASE_YML}" verify-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

@test "release: a tag with no Release falls back to its committed manifest with a warning" {
  write_gh_stub
  make_release_history
  GH_API_MODE=404 run_step "${RELEASE_YML}" last-release-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"::warning title=no release manifest asset::"* ]] || { echo "${output}"; return 1; }
  ! grep -qF "release download" "${GH_LOG}" || return 1
  LAST_RELEASE_MANIFEST="$(sed -n 's/^LAST_RELEASE_MANIFEST=//p' "${WORK}/github.env")"
  cmp -s "${LAST_RELEASE_MANIFEST}" <(git -C "${REPO}" show v0.0.1:manifest.json) || return 1
}

@test "release: an unreadable Release stops the job instead of guessing the map" {
  write_gh_stub
  make_release_history
  GH_API_MODE=error run_step "${RELEASE_YML}" last-release-manifest
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"FATAL: could not read the v0.0.1 release"* ]] || return 1
  [[ ! -s "${WORK}/github.env" ]] || return 1
}

@test "release: the map comes from the last earlier version whose Release has a manifest asset" {
  local row name tags answers want text tag
  write_gh_stub
  make_release_history
  # <condition>|<earlier tags>|<GitHub's answers>|<exit>|<text>
  local -a table=(
    "a release after its own pre-release|v0.1.0 v0.1.0-rc.1|count:1|0|ok: carrying forward the v0.1.0 release asset"
    "a pre-release after an older release|v0.1.0 v0.2.0-rc.1|count:1|0|ok: carrying forward the v0.2.0-rc.1 release asset"
    "a tenth pre-release after the second|v0.1.0-rc.2 v0.1.0-rc.10|count:1|0|ok: carrying forward the v0.1.0-rc.10 release asset"
    "the nearer tag has no Release|v0.1.0 v0.2.0|v0.2.0=404 count:1|0|ok: carrying forward the v0.1.0 release asset"
    "the nearer tag's Release has no manifest asset|v0.1.0 v0.2.0|v0.2.0=count:0 count:1|0|ok: carrying forward the v0.1.0 release asset"
    "the nearer tag has no Release, the older one is unreadable|v0.1.0 v0.2.0|v0.2.0=404 error|1|FATAL: could not read the v0.1.0 release"
    "no earlier Release has a manifest asset|v0.1.0 v0.2.0|v0.2.0=count:0 404|0|carrying forward the copy committed at v0.2.0"
  )
  for row in "${table[@]}"; do
    IFS='|' read -r name tags answers want text <<<"${row}"
    git -C "${REPO}" tag --list | xargs git -C "${REPO}" tag -d >/dev/null
    for tag in ${tags}; do git -C "${REPO}" tag "${tag}" HEAD^; done
    : >"${GH_LOG}"
    GH_API_MODE="${answers}" run_step "${RELEASE_YML}" last-release-manifest
    [[ "${status}" -eq "${want}" && "${output}" == *"${text}"* ]] \
      || { echo "${name}: exit ${status}, want ${want} and '${text}': ${output}"; return 1; }
    # the asset downloaded, when there is one, is the named tag's
    tag="$(sed -n 's/^release download \([^ ]*\) .*/\1/p' "${GH_LOG}")"
    [[ -z "${tag}" && "${text}" != ok:* || "${text}" == "ok: carrying forward the ${tag} release asset" ]] \
      || { echo "${name}: downloaded the asset of '${tag}'"; return 1; }
  done
}

@test "release: a first release regenerates and verifies with nothing to carry forward" {
  write_gh_stub
  make_manifest_lag
  run_step "${RELEASE_YML}" last-release-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"first release"* ]] || return 1
  [[ ! -s "${GH_LOG}" ]] || return 1
  run_step "${RELEASE_YML}" regenerate-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  run_step "${RELEASE_YML}" verify-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

@test "release: a tag that does not name the manifest's version stops the job" {
  local version row name tagged want text
  write_gh_stub
  version="$(jq -r '.version' "${REPO}/manifest.json")"
  # <condition>|<version the tag names>|<exit>|<text>
  local -a table=(
    "the manifest's version|${version}|0|ok: v${version} == v${version}"
    "another version|0.0.1|1|tag v0.0.1 != manifest version tag v${version}"
    "a pre-release of the manifest's version|${version}-rc.1|1|tag v${version}-rc.1 != manifest version tag v${version}"
  )
  for row in "${table[@]}"; do
    IFS='|' read -r name tagged want text <<<"${row}"
    VERSION="${tagged}" run_step "${RELEASE_YML}" "Assert tag matches manifest version"
    [[ "${status}" -eq "${want}" && "${output}" == *"${text}"* ]] \
      || { echo "${name}: exit ${status}, want ${want} and '${text}': ${output}"; return 1; }
  done
}

@test "release: a tag written neither vN.N.N nor vN.N.N-<suffix> stops the job" {
  local row name version want text
  # <condition>|<version of the manifest and the tag>|<exit>|<text>
  local -a table=(
    "a release|1.10.0|0|ok: v1.10.0 == v1.10.0"
    "a pre-release|1.10.0-rc.1|0|ok: v1.10.0-rc.1 == v1.10.0-rc.1"
    "a suffix without its hyphen|1.10.0rc1|1|FATAL: tag v1.10.0rc1 is neither"
    "a hyphen without a suffix|1.10.0-|1|FATAL: tag v1.10.0- is neither"
    "two numbers|1.10|1|FATAL: tag v1.10 is neither"
    "four numbers|1.10.0.1|1|FATAL: tag v1.10.0.1 is neither"
  )
  for row in "${table[@]}"; do
    IFS='|' read -r name version want text <<<"${row}"
    jq -n --arg version "${version}" '{version: $version}' >"${REPO}/manifest.json"
    VERSION="${version}" run_step "${RELEASE_YML}" "Assert tag matches manifest version"
    [[ "${status}" -eq "${want}" && "${output}" == *"${text}"* ]] \
      || { echo "${name}: exit ${status}, want ${want} and '${text}': ${output}"; return 1; }
  done
}

@test "release: the staged, drafted and attested assets are the same three, and publishing follows" {
  write_gh_stub
  stage_release_assets
  local want staged attested uploaded
  want="$(printf '%s\n' "glass-atrium-bundle-${VERSION}.tar.gz" install.sh manifest.json)"
  staged="$(get_staged_assets)"
  [[ "${staged}" == "${want}" ]] || { echo "staged: ${staged}"; return 1; }
  cmp -s "${REPO}/install.sh" "${WORK}/runner/release/install.sh" || return 1

  run_step "${RELEASE_YML}" verify-installer
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }

  run_step "${RELEASE_YML}" draft-release
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  grep -qE "^release create v${VERSION} .*--draft( |$)" "${GH_LOG}" || { cat "${GH_LOG}"; return 1; }
  uploaded="$(get_uploaded_assets)"
  [[ "${uploaded}" == "${want}" ]] || { echo "uploaded: ${uploaded}"; cat "${GH_LOG}"; return 1; }

  run_step "${RELEASE_YML}" attested-subjects
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  # shellcheck disable=SC2016  # the literal Actions expression
  get_release_job attest | grep -qF 'subject-checksums: ${{ runner.temp }}/checksums.txt' || return 1
  (cd -- "${WORK}/runner/release" && sha256sum --check "${WORK}/runner/checksums.txt") || return 1
  attested="$(sed 's/^[0-9a-f]*  //' "${WORK}/runner/checksums.txt" | LC_ALL=C sort)"
  [[ "${attested}" == "${want}" ]] || { echo "attested: ${attested}"; return 1; }

  run_step "${RELEASE_YML}" publish-release
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  grep -qE "^release edit v${VERSION} .*--draft=false( |$)" "${GH_LOG}" || { cat "${GH_LOG}"; return 1; }
}

@test "release: a draft whose assets are not the attested ones is never published" {
  write_gh_stub
  stage_release_assets
  local attested="${CHECKSUMS}" name
  for name in changed added unattested; do
    if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}/runner/draft"; fi
    case "${name}" in
      changed) printf 'echo edited after signing\n' >>"${WORK}/runner/release/install.sh" ;;
      added) git -C "${REPO}" show HEAD:install.sh >"${WORK}/runner/release/install.sh"
        : >"${WORK}/runner/release/extra.txt" ;;
      *) attested="" ;;
    esac
    CHECKSUMS="${attested}" run_step "${RELEASE_YML}" publish-release
    [[ "${status}" -eq 1 && "${output}" == *"FATAL: the draft's assets are not the attested ones"* ]] \
      || { echo "${name}: exit ${status}: ${output}"; return 1; }
    ! grep -qF 'release edit' "${GH_LOG}" || { echo "${name}: published"; return 1; }
  done
}

@test "release: a tag that no longer names the built commit is never published" {
  write_gh_stub
  stage_release_assets
  local row name commit text
  # <condition>|<commit GitHub says the tag names>|<text>
  local -a table=(
    "the tag was moved|$(git -C "${REPO}" rev-parse HEAD^)|FATAL: v${VERSION} now points at"
    "the tag was deleted|none|HTTP 422"
  )
  for row in "${table[@]}"; do
    IFS='|' read -r name commit text <<<"${row}"
    if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}/runner/draft"; fi
    GH_TAG_COMMIT="${commit}" run_step "${RELEASE_YML}" publish-release
    [[ "${status}" -eq 1 && "${output}" == *"${text}"* ]] \
      || { echo "${name}: exit ${status}, want 1 and '${text}': ${output}"; return 1; }
    ! grep -qF 'release edit' "${GH_LOG}" || { echo "${name}: published"; return 1; }
  done
}

@test "release: nothing is drafted unless GitHub says the tag has no release" {
  write_gh_stub
  VERSION="$(jq -r '.version' "${REPO}/manifest.json")"
  local row name found text
  # <condition>|<GH_RELEASE_EXISTS>|<text>
  local -a table=(
    "the tag has a release|1|FATAL: a release for v${VERSION} already exists"
    "GitHub cannot be reached|unknown|FATAL: could not tell whether a release for v${VERSION} exists"
  )
  for row in "${table[@]}"; do
    IFS='|' read -r name found text <<<"${row}"
    GH_RELEASE_EXISTS="${found}" run_step "${RELEASE_YML}" draft-release
    [[ "${status}" -eq 1 && "${output}" == *"${text}"* ]] \
      || { echo "${name}: exit ${status}, want 1 and '${text}': ${output}"; return 1; }
    ! grep -qF 'release create' "${GH_LOG}" || { echo "${name}: drafted"; return 1; }
  done
  # the reason gh gave reaches the log
  [[ "${output}" == *"error connecting to api.github.com"* ]] || { echo "${output}"; return 1; }
}

@test "release: every tag but a plain three-number version is drafted as a pre-release" {
  write_gh_stub
  local version want drafted
  while read -r version want; do
    : >"${GH_LOG}"
    VERSION="${version}" run_step "${RELEASE_YML}" draft-release
    [[ "${status}" -eq 0 ]] || { echo "v${version}: ${output}"; return 1; }
    drafted="$(sed -n 's/^release create .* --prerelease=\([a-z]*\) .*/\1/p' "${GH_LOG}")"
    [[ "${drafted}" == "${want}" ]] \
      || { echo "v${version}: drafted with prerelease '${drafted}', want ${want}"; return 1; }
  done <<'ROWS'
1.10.0 false
1.10.0-rc.1 true
1.10.0rc1 true
ROWS
}

@test "release: only the attestation job may sign, it runs no repository code, and publishing waits for it" {
  local jobs job needs grants block actual
  jobs="$(awk '/^jobs:$/ { in_jobs = 1 } in_jobs && /^  [a-z][a-z-]*:$/ { print $1 }' "${RELEASE_YML}" | paste -sd' ' -)"
  [[ "${jobs}" == "build: attest: publish:" ]] || { echo "jobs: ${jobs}"; return 1; }
  grep -qxF 'permissions: {}' "${RELEASE_YML}" || { echo "the workflow token is not deny-all"; return 1; }
  while IFS='|' read -r job needs grants; do
    block="$(get_release_job "${job}")"
    actual="$(sed -n 's/^    needs: //p' <<<"${block}")"
    [[ "${actual}" == "${needs}" ]] || { echo "${job} needs: ${actual}"; return 1; }
    actual="$(awk '
      /^    permissions:$/ { in_grants = 1; next }
      in_grants && !/^      / { exit }
      in_grants { $1 = $1; print }
    ' <<<"${block}" | LC_ALL=C sort | paste -sd, -)"
    [[ "${actual}" == "${grants}" ]] || { echo "${job} grants: ${actual}"; return 1; }
  done <<'ROWS'
build||contents: write
attest|build|attestations: write,id-token: write
publish|[build, attest]|contents: write
ROWS
  # without a checkout no repository file is there to run
  actual="$(get_release_job attest | sed -n 's/^.*uses: \([^@]*\)@.*$/\1/p')"
  [[ "${actual}" == "actions/attest-build-provenance" ]] || { echo "attest uses: ${actual}"; return 1; }
  ! get_release_job attest | grep -nE '(^|[^.])\./|scripts/|git |gh ' || return 1
}

@test "release: a staged install.sh that is not the tagged commit's stops the job" {
  add_release_builder
  run_step "${RELEASE_YML}" build-assets
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  printf 'echo edited after staging\n' >>"${WORK}/runner/release/install.sh"
  run_step "${RELEASE_YML}" verify-installer
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"FATAL: the staged install.sh differs"* ]] || { echo "${output}"; return 1; }
}

@test "the documented one-line install fetches install.sh from the latest release" {
  local slug want readme
  # The repo the installer installs from by default is the repo the command must name.
  slug="$(sed -n 's/^readonly GA_RELEASE_REPO_DEFAULT="\(.*\)"$/\1/p' "${GA}/install.sh")"
  [[ -n "${slug}" ]] || { echo "install.sh carries no GA_RELEASE_REPO_DEFAULT"; return 1; }
  want="curl -fsSL https://github.com/${slug}/releases/latest/download/install.sh | bash"
  for readme in README.md README.ko.md README.ja.md README.zh.md; do
    grep -qxF "${want}" "${GA}/${readme}" || { echo "${readme}: no line '${want}'"; return 1; }
    ! grep -qE '(raw/[^/ ]+|raw\.githubusercontent\.com/[^ ]+)/install\.sh' "${GA}/${readme}" \
      || { echo "${readme}: still names a branch copy of install.sh"; return 1; }
  done
  # The installer's own usage line and the verification instructions name the same asset.
  grep -qxF "#   ${want}" "${GA}/install.sh" || { echo "install.sh: usage line differs from '${want}'"; return 1; }
  grep -qxF "gh attestation verify install.sh --repo ${slug} \\" "${GA}/SECURITY.md" \
    || { echo "SECURITY.md: no verify command for install.sh"; return 1; }
}

@test "every documented verify command names the release workflow and the tag, not the repository alone" {
  local slug workflow=".github/workflows/release.yml" commands tied
  slug="$(sed -n 's/^readonly GA_RELEASE_REPO_DEFAULT="\(.*\)"$/\1/p' "${GA}/install.sh")"
  [[ -n "${slug}" ]] || { echo "install.sh carries no GA_RELEASE_REPO_DEFAULT"; return 1; }
  # the workflow the commands name is the one that publishes, and it runs for a version tag
  [[ -f "${GA}/${workflow}" ]] || { echo "no ${workflow}"; return 1; }
  grep -qE '^ +tags: \["v\*"\]$' "${GA}/${workflow}" || { echo "${workflow} is not started by a v* tag"; return 1; }
  grep -qF 'attest-build-provenance' "${GA}/${workflow}" || { echo "${workflow} attests nothing"; return 1; }
  commands="$(grep -cE '^ *gh attestation verify ' "${GA}/SECURITY.md")"
  # shellcheck disable=SC2016  # the documented line carries the reader's own ${version}, unexpanded
  tied="$(sed -e 's/^ *//' -e 's/ &&$//' "${GA}/SECURITY.md" \
    | grep -cxF -- "--signer-workflow ${slug}/${workflow} --source-ref \"refs/tags/v"'${version}"')" || true
  [[ "${commands}" -ge 4 ]] || { echo "SECURITY.md shows ${commands} verify commands"; return 1; }
  [[ "${tied}" -eq "${commands}" ]] || { echo "${commands} verify commands, ${tied} of them name the workflow and the tag"; return 1; }
  # each command continues onto its flags line: none ends at the repository
  ! grep -qE "^ *gh attestation verify .* --repo ${slug}( &&)?\$" "${GA}/SECURITY.md" \
    || { echo "a verify command names the repository alone"; return 1; }
}

# Emits the body of the SECURITY.md code block that runs a downloaded install.sh.
get_checked_install_block() {
  awk '
    /^```/ { if (in_block && body ~ /bash install\.sh/) printf "%s", body; in_block = !in_block; body = ""; next }
    in_block { body = body $0 "\n" }
  ' "${GA}/SECURITY.md"
}

# curl serves install.sh from the published tag's own address alone; gh verifies install.sh against
# that tag alone, and GH_VERIFY_RC sets its verdict there.
write_checked_install_stubs() {
  cat >"${WORK}/bin/curl" <<'STUB'
#!/usr/bin/env bash
for arg; do url="${arg}"; done
[[ "${url}" == *"/releases/download/v${PUBLISHED:?}/install.sh" ]] || exit 22
printf 'echo INSTALLER-RAN\n' >install.sh
STUB
  cat >"${WORK}/bin/gh" <<'STUB'
#!/usr/bin/env bash
[[ "$1 $2 $3" == "attestation verify install.sh" && " $* " == *" --source-ref refs/tags/v${PUBLISHED:?} "* ]] || exit 1
exit "${GH_VERIFY_RC:?}"
STUB
  chmod +x "${WORK}/bin/curl" "${WORK}/bin/gh"
}

@test "the documented checked install reaches the installer only through a passing verify of the same release" {
  local block="${WORK}/block.sh" dir="${WORK}/download" published="9.8.7"
  local row name version_line verify_rc want ran
  get_checked_install_block >"${block}"
  [[ -s "${block}" ]] || { echo "SECURITY.md: no code block runs a downloaded install.sh"; return 1; }
  # an interactive shell skips a line it cannot parse and runs the next one
  bash -n "${block}" || { echo "the block as printed does not parse"; return 1; }
  write_checked_install_stubs
  local -a table=(
    "a passing verify|version=${published}|0|1"
    "a failing verify|version=${published}|1|0"
    # sed puts the matched line back for an &
    "a version left as printed, beside an older install.sh|&|0|0"
  )
  mkdir -p "${dir}"
  for row in "${table[@]}"; do
    IFS='|' read -r name version_line verify_rc want <<<"${row}"
    printf 'echo INSTALLER-RAN\n' >"${dir}/install.sh"
    sed "s/^version=.*/${version_line}/" "${block}" >"${WORK}/pasted.sh"
    ran="$(cd -- "${dir}" && PATH="${WORK}/bin:${PATH}" PUBLISHED="${published}" GH_VERIFY_RC="${verify_rc}" \
      bash "${WORK}/pasted.sh" 2>&1 | grep -cx INSTALLER-RAN)" || true
    [[ "${ran}" -eq "${want}" ]] || { echo "${name}: the installer ran ${ran} time(s), want ${want}"; return 1; }
  done
}
