#!/bin/bash -p
# host-check-session.sh — the program in the pseudo-terminal: enters itself in the run's list, gives the terminal a size
# (without a window it has none) and becomes the host. The request is a start argument; nothing is typed.
set -Eeuo pipefail
IFS=$'\n\t'
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
# shellcheck source-path=SCRIPTDIR source=host-check-lib.sh
source "${BASH_SOURCE[0]%/*}/host-check-lib.sh"
readonly REQUEST='Answer with the word done. Call no tool.'

# nothing of the check stays open in the host; 9 is the end through which the terminal could be typed at
exec 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&-
add_process "$$"
# without a profile of its own and a good card, or once the check is switched off, no session opens
set_profile
set_host
set_card
# shellcheck disable=SC2310,SC2312  # a failed question is not "on"
[[ "$(get_switch)" == on ]] || exit 1
stty rows 40 columns 120
cd -- "${CHECK_FOLDER}"
exec "${CHECK_HOST[@]}" --session-id "${CARD_SESSION}" --settings "${CHECK_SETTINGS}" --setting-sources local --strict-mcp-config \
  --tools Bash,Write,Edit --permission-mode manual --model sonnet -- "${REQUEST}"
