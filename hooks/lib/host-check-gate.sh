#!/bin/bash -p
# host-check-gate.sh — PreToolUse hook of the check's session: refuses every call, one that would open no dialog included.
# Exit 2 with a text on stderr refuses, and this file has no other end. For the host any other status is no refusal, so
# the settings file turns the status of a hook that is gone or was killed into 2 as well.
set -Eeuo pipefail
IFS=$'\n\t'
trap 'exit 2' EXIT

# taken whole, so that the host's write does not fail, but not waited for: a hook past its time limit refuses nothing
IFS= read -r -d '' -t 5 _ || true
/usr/bin/printf 'The host check runs no call in this session. Do not try again.\n' >&2 || true
exit 2
