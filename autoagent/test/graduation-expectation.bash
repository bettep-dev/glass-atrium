# Shared by the daemon-apply bats files that run the script as the machine actor: what the cycle's
# graduation verifies in a won trial's sealed rows and passes with its apply call.

# set_graduation_expectation DIFF_B64 — for the stored diff (base64 of its UTF-8 bytes, as the single
# lookup encodes it), set GRADUATION_TRIAL to the decision-state answer of a won trial that
# pre-registered it and GRADUATION_ARGS to the two expectation flags. The hashes come from the
# cycle's own functions, so a call here names what graduation would name.
# shellcheck disable=SC2034  # read by the suites that source this file
set_graduation_expectation() {
  local hashes diff_sha text_sha
  hashes="$(PYTHONPATH="${BASH_SOURCE[0]%/*}/.." python3 -c '
import base64, sys
from daemon_cycle_parts.canary_text import _get_text_sha256, get_canary_text
diff = base64.b64decode(sys.argv[1], validate=True).decode("utf-8")
print(_get_text_sha256(diff), _get_text_sha256(get_canary_text(diff)))' "$1")"
  read -r diff_sha text_sha <<<"${hashes}"
  GRADUATION_TRIAL="won|${text_sha}"
  GRADUATION_ARGS=(--expect-diff-sha256 "${diff_sha}" --expect-text-sha256 "${text_sha}")
}
