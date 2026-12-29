#!/usr/bin/env bats
# One version order, two implementations: the spine helper the updater reads and install.sh's inline
# pre-verify copy (extracted verbatim, as manifest-key-rule-parity.bats does). Each must match the
# expected verdict on every pair, so a drift in either one reads red. Behaviour is compared, never text.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"

# <a>|<b>|<verdict on "a is older than b">
PAIRS=(
  "1.0.0|2.0.0|older" "1.9.9|2.0.0|older" "1.9.0|1.10.0|older" "1.2|1.2.1|older" "0.9.9-rc1|1.0.0|older" "1.0.08|1.0.9|older" "9|10.0|older"
  "2.0.0|1.0.0|not-older" "2.0.0|1.9.9|not-older" "1.10.0|1.9.0|not-older" "1.0.0|1.0.0|not-older" "1.0|1.0.0|not-older" "1.0.09|1.0.9|not-older"
  "1.0.0|1.0.0-test|not-older" "1.0.0-test|1.0.0|not-older" "1.0.0+build.7|1.0.0|not-older"
  "nightly|1.0.0|unordered" "1.0.0|unknown|unordered" "|1.0.0|unordered" "1.0.0||unordered"
  "v1.0.0|2.0.0|unordered" "1..0|2.0.0|unordered" "1.0.|2.0.0|unordered" "1.x|2.0.0|unordered" "-1|2.0.0|unordered"
)

setup() {
  # install.sh is a repo-only bootstrap, absent from a consumer install.
  [[ -f "${GA}/install.sh" ]] || skip "install.sh absent (consumer install — repo-only bootstrap)"
}

# rc 0 → older · rc 1 → not older · rc 2 → no order · anything else (127 on a missing definition) → error
verdict_of_rc() {
  case "$1" in
    0) printf 'older' ;;
    1) printf 'not-older' ;;
    2) printf 'unordered' ;;
    *) printf 'error(rc=%s)' "$1" ;;
  esac
}

# Verdict of function $2 from file $1 on versions $3 and $4. A clean env proves the extracted copy needs no
# other install.sh function or global.
get_verdict() {
  local rc=0
  env -i PATH="${PATH}" bash -c 'set -Eeuo pipefail; source "$1"; "$2" "$3" "$4"' _ "$@" || rc=$?
  verdict_of_rc "${rc}"
}

@test "parity: spine helper and install.sh inline copy agree with the version order" {
  local inline="${BATS_TEST_TMPDIR}/inline-fn.sh" row a b want got mismatches=""
  awk '$0 == "version_is_older() {" {f=1} f{print} f&&/^}/{exit}' "${GA}/install.sh" >"${inline}"
  [ -s "${inline}" ] || {
    printf 'install.sh inline version order not extracted\n'
    return 1
  }
  for row in "${PAIRS[@]}"; do
    IFS='|' read -r a b want <<<"${row}"
    got="$(get_verdict "${GA}/scripts/lib/apply-spine.sh" spine_is_older_version "${a}" "${b}")"
    [ "${got}" = "${want}" ] || mismatches+="spine '${a}' vs '${b}' want=${want} got=${got}"$'\n'
    got="$(get_verdict "${inline}" version_is_older "${a}" "${b}")"
    [ "${got}" = "${want}" ] || mismatches+="inline '${a}' vs '${b}' want=${want} got=${got}"$'\n'
  done
  [ -z "${mismatches}" ] || {
    printf '%s' "${mismatches}"
    return 1
  }
}
