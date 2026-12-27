#!/bin/bash -p
# host-check-watch.sh — stands outside the run, in a session of its own, and ends every process of it: when the starter
# asks for it, when the starter is gone, and at the latest at the limit. A starter that asked reports by itself; for any
# other the watcher keeps the end of the run.
set -Eeuo pipefail
IFS=$'\n\t'
umask 077
trap '' HUP INT TERM
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
# shellcheck source-path=SCRIPTDIR source=host-check-lib.sh
source "${BASH_SOURCE[0]%/*}/host-check-lib.sh"

set_card
started="${CARD_START%% *}"
IFS= read -r starter <"${CHECK_RUN}/roots"
printf '%s\n' "$$" >"${CHECK_RUN}/watcher"
# shellcheck disable=SC2310  # a failed look is followed by the next
while [[ ! -e "${CHECK_RUN}/asked" ]] && is_time_left "${CHECK_LIMIT_S}"; do
  if set_living && [[ $'\n'"${CHECK_LIVING}"$'\n' != *$'\n'"${starter}"$'\n'* ]]; then break; fi
  sleep 1 || true
done
if [[ -e "${CHECK_RUN}/asked" ]]; then
  end_run "${starter%% *}"
else
  reason='the check was stopped before it could report'
  # shellcheck disable=SC2310  # what lives on is part of the report
  end_run || reason="${reason}; something of the run is still there"
  put_end "${started}" none "${reason}"
fi
