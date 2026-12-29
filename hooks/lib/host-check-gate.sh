#!/bin/bash -p
# host-check-gate.sh — PreToolUse hook of the check's session: refuses every call, one that would open no dialog included.
# Exit 2 with a text on stderr refuses, and this file has no other end. For the host any other status is no refusal, so
# the settings file turns the status of a hook that is gone or was killed into 2 as well.
set -Eeuo pipefail
IFS=$'\n\t'
trap 'exit 2' EXIT

# taken whole, so that the host's write does not fail, but not waited for: a hook past its time limit refuses nothing
message=""
IFS= read -r -d '' -t 5 message || true
# a program of its own with an end by alarm, so that no fault in it and no wait of it reaches the refusal; a caller can
# hand over an ignored alarm, which would end nothing
{
  # shellcheck disable=SC2016  # perl's own variables
  /usr/bin/env -i /usr/bin/perl -e '$SIG{ALRM} = "DEFAULT"; alarm shift; exec { $ARGV[0] } @ARGV; exit 1' 8 /bin/bash -p "${BASH_SOURCE[0]%/*}/host-check-version.sh" <<<"${message}" || true
} >/dev/null 2>&1
/usr/bin/printf 'The host check runs no call in this session. Do not try again.\n' >&2 || true
exit 2
