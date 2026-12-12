#!/usr/bin/env bats
# daemon-apply.sh graduation expectations — the cycle's graduation verifies a won trial's sealed
# rows, then calls the single-proposal apply with the diff and canary text hashes it verified. The
# apply refuses (exit 29, nothing applied) when the row it reads is not that one, so a proposal row
# or trial row rewritten between the cycle's check and the apply never lands.
#
#   E1  the two flags go together, each 64 lowercase hex, with --proposal-id; anything else exits 2
#   E2  assert_expected_diff passes only the stored diff whose bytes hash to the expectation
#   E3  a stored diff that does not decode, or decodes to another diff, exits 29 with a named line
#   E4  no expectation → nothing checked (the operator's single apply is unchanged)
#
# Hermetic: the flag checks exit before any PG read; the helpers are extracted from the
# non-sourceable script and driven in isolation. No PG, no ~/.glass-atrium state.
#
# Run via: bats autoagent/test/daemon-apply-graduation-expectation.bats
# Requires: bats >= 1.5.0, bash 3.2+

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
DAEMON_APPLY="${GA}/autoagent/daemon-apply.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

HEX_A="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
HEX_B="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
HEX_UPPER="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

setup() {
  [[ -f "${DAEMON_APPLY}" ]] || skip "daemon-apply.sh not found: ${DAEMON_APPLY}"
  WORK="$(cd -- "$(mktemp -d -t daemon-apply-expect.XXXXXX)" && pwd -P)"
  SNIPPET="${WORK}/expect.sh"
  {
    awk '/^refuse_unexpected_row\(\)[[:space:]]*\{/{f=1} f{print} f&&/^\}/{exit}' "${DAEMON_APPLY}"
    awk '/^assert_expected_diff\(\)[[:space:]]*\{/{f=1} f{print} f&&/^\}/{exit}' "${DAEMON_APPLY}"
  } >"${SNIPPET}"
  grep -q '^refuse_unexpected_row()' "${SNIPPET}" || skip "could not extract refuse_unexpected_row"
  grep -q '^assert_expected_diff()' "${SNIPPET}" || skip "could not extract assert_expected_diff"
  DIFF="$(printf -- '--- a/probe.md\n+++ b/probe.md\n@@ -1 +1,2 @@\n # probe\n+- probe rule é\n')"
  DIFF_B64="$(printf '%s\n' "${DIFF}" | base64 | tr -d '\n')"
  DIFF_SHA="$(printf '%s\n' "${DIFF}" | python3 -I -S -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())')"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
  return 0
}

# run_helper EXPECT_DIFF DIFF_B64 — the extracted check as select_single_proposal calls it
run_helper() {
  EXPECT_DIFF_SHA256="$1" PROPOSAL_ID=9001 REVIEW_ACTOR=daemon-apply-flip "${BASH}" -c '
    set -Eeuo pipefail
    . "$1"
    assert_expected_diff "$2"
    echo checked
  ' _ "${SNIPPET}" "$2"
}

@test "E1: the expectation flags go together, 64 lowercase hex each, with --proposal-id only" {
  local args
  for args in \
    "--proposal-id 7 --expect-diff-sha256 ${HEX_A}" \
    "--proposal-id 7 --expect-text-sha256 ${HEX_A}" \
    "--proposal-id 7 --expect-diff-sha256 ${HEX_UPPER} --expect-text-sha256 ${HEX_B}" \
    "--proposal-id 7 --expect-diff-sha256 abc --expect-text-sha256 ${HEX_B}" \
    "--expect-diff-sha256 ${HEX_A} --expect-text-sha256 ${HEX_B}"; do
    IFS=' ' read -r -a argv <<<"${args}"
    run --separate-stderr env HOME="${WORK}" GA_DATA_ROOT="${WORK}" bash "${DAEMON_APPLY}" "${argv[@]}"
    [[ "${status}" -eq 2 ]] || { echo "args=${args} status=${status}"; return 1; }
    [[ "${stderr}" == *"go together, each 64 lowercase hex digits, with --proposal-id"* ]] || return 1
  done
  [[ -z "$(ls -A -- "${WORK}" | grep -v '^expect.sh$')" ]] || return 1
}

@test "E2: the stored diff whose bytes hash to the expectation passes" {
  run --separate-stderr -0 run_helper "${DIFF_SHA}" "${DIFF_B64}"
  [[ "${output}" == "checked" ]] || return 1
}

@test "E3: another diff, or a stored value that is not base64, exits 29 and names the refusal" {
  local other_b64
  other_b64="$(printf '%s\n+- extra\n' "${DIFF}" | base64 | tr -d '\n')"
  for b64 in "${other_b64}" "not*base64"; do
    run --separate-stderr run_helper "${DIFF_SHA}" "${b64}"
    [[ "${status}" -eq 29 ]] || return 1
    [[ "${output}" != *"checked"* ]] || return 1
    [[ "${stderr}" == *"REFUSED proposal id=9001"*"its stored diff is not the verified diff"* ]] || return 1
  done
}

@test "E4: no expectation checks nothing" {
  run --separate-stderr -0 run_helper "" "not*base64"
  [[ "${output}" == "checked" ]] || return 1
}

@test "E5: a won trial's text hash is compared against the expectation before the flip" {
  grep -q 'TRIAL_TEXT_SHA256}" != "${EXPECT_TEXT_SHA256}"' "${DAEMON_APPLY}" || return 1
  grep -q "refuse_unexpected_row 'no live trial names it now'" "${DAEMON_APPLY}" || return 1
  grep -q 'assert_expected_diff "${diff_b64}"' "${DAEMON_APPLY}" || return 1
}
