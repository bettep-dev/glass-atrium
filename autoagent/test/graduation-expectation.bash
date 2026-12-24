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
  GRADUATION_DIFF_SHA="${diff_sha}"
  GRADUATION_TEXT_SHA="${text_sha}"
}

# set_graduation_evidence PROPOSAL_ID AGENT TARGET_FILE DATA_ROOT — after set_graduation_expectation:
# set GRADUATION_EVIDENCE to the answer of the apply's seal-evidence read for a won trial the daemon
# sealed — the pre-registration and the win of PROPOSAL_ID's own trial key, sealed with the key
# under DATA_ROOT (made on first use, as the daemon makes it) by the signing library's own
# functions. A suite's psql stand-in prints it for the read that selects json_agg.
# shellcheck disable=SC2034  # read by the suites that source this file
set_graduation_evidence() {
  GRADUATION_EVIDENCE="$(GA_DATA_ROOT="$4" python3 -I -S -c '
import json, sys
sys.path.insert(0, sys.argv[1])
import daemon_signing as signing

proposal_id, agent, target, diff_sha, text_sha = int(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6]
payload = {
    "proposal_id": proposal_id,
    "canary": {"text_sha256": text_sha},
    "metric_key": "probe-metric",
    "detection_start": "2026-10-01T00:00:00Z",
    "aa_start_id": 1,
    signing.PROVENANCE_KEY: {"target": target, "diff_sha256": diff_sha},
}
mac = signing.sign(signing.PURPOSE.PREREGISTRATION, signing.get_preregistration_seal_fields(payload, agent))
payload[signing.PROVENANCE_KEY]["mac"] = mac
trial_key = signing.get_live_trial_key(proposal_id)
win_mac = signing.sign(signing.PURPOSE.LIVE_DECISION, signing.get_win_seal_fields(trial_key, agent, mac))
print(json.dumps([{
    "trial_key": trial_key,
    "agent": agent,
    "preregistration": payload,
    "decision": {"win": {signing.PROVENANCE_KEY: {"mac": win_mac}}},
}]))' "${BASH_SOURCE[0]%/*}/../lib" "$1" "$2" "${3##*/}" "${GRADUATION_DIFF_SHA}" "${GRADUATION_TEXT_SHA}")"
}

# set_graduation_evidence_from_row ROW DATA_ROOT — set_graduation_evidence for a stored single-lookup
# row line (`id|cycle|label|agent|target|diff|…`, the free-text columns base64): the proposal id,
# agent and target are the row's own.
set_graduation_evidence_from_row() {
  local row_id agent_b64 target_b64 rest
  IFS='|' read -r row_id rest <<<"$1"
  agent_b64="$(cut -d'|' -f4 <<<"$1")"
  target_b64="$(cut -d'|' -f5 <<<"$1")"
  set_graduation_evidence "${row_id}" "$(base64 -d <<<"${agent_b64}")" "$(base64 -d <<<"${target_b64}")" "$2"
}
