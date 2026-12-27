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
host="$(find_host)"
session="$(<"${CHECK_RUN}/session")"
account="$(/usr/bin/id -un)"
scratch="$(/usr/bin/getconf DARWIN_USER_TEMP_DIR 2>/dev/null)" || scratch=/tmp
stty rows 40 columns 120
cd -- "${CHECK_FOLDER}"
exec /usr/bin/env -i "HOME=${CHECK_HOME}" "USER=${account}" "LOGNAME=${account}" "TMPDIR=${scratch}" LANG=en_US.UTF-8 \
  TERM=xterm-256color SHELL=/bin/bash "PATH=${host%/*}:/opt/homebrew/bin:/usr/local/bin:${PATH}" \
  "${host}" --session-id "${session}" --settings "${CHECK_SETTINGS}" --setting-sources local --strict-mcp-config \
  --tools Bash,Write,Edit --permission-mode manual --model sonnet -- "${REQUEST}"
