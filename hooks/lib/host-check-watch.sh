#!/bin/bash -p
# host-check-watch.sh — stands outside the run, in a session of its own, and ends every process of it: when the starter
# asks for it, when the starter is gone, and at the latest at the limit.
set -Eeuo pipefail
IFS=$'\n\t'
umask 077
trap '' HUP INT TERM
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
# shellcheck source-path=SCRIPTDIR source=host-check-lib.sh
source "${BASH_SOURCE[0]%/*}/host-check-lib.sh"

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
  end_run
fi
