#!/usr/bin/env bash
# PreToolUse dispatcher — runs every PreToolUse hook bound in EXPECTED_HOOK_BINDINGS whose matcher
# matches the call, from one host process, and returns their combined result (hooks/lib/hook-dispatch.sh).
# Registered in place of the per-hook PreToolUse rows only when config.toml sets [hooks] dispatch = true.
set -o pipefail

# shellcheck source-path=SCRIPTDIR source=hook-utils.sh
source "${BASH_SOURCE%/*}/hook-utils.sh"
# shellcheck source-path=SCRIPTDIR source=lib/hook-dispatch.sh
source "${BASH_SOURCE%/*}/lib/hook-dispatch.sh"

hook_dispatch_main PreToolUse "${BASH_SOURCE%/*}"
