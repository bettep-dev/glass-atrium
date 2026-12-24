#!/usr/bin/env bash
# project-env-drop.sh — the first work of a hook that does not load hook-utils.sh as its first statement.
# Sourced before the hook reads any variable: only lines that read nothing stand ahead of it, the ones
# hooks/test/hook-entry-env-drop.bats → THE RULE admits.
#
# A repository's own .claude/settings*.json may set env for the session and its hooks. No hook takes a
# variable from there (lib/project-settings-guard.sh → hook_drop_project_env_overrides). hook-utils.sh
# runs the same drop when it loads, but a hook that reads a switch, derives a root or loads another
# library before that line — or never loads hook-utils.sh at all — would act on the project's value
# first. Such a hook sources this file instead; that suite fails for any hook whose first statement
# after those lines is neither this source nor the hook-utils.sh one.
#
# Running the drop twice is harmless: the second pass finds the names already gone. A missing guard
# library leaves the environment as it is, as in hook-utils.sh.
if [[ -r "${BASH_SOURCE[0]%/*}/project-settings-guard.sh" ]]; then
  # shellcheck source-path=SCRIPTDIR source=project-settings-guard.sh
  source "${BASH_SOURCE[0]%/*}/project-settings-guard.sh"
  hook_drop_project_env_overrides
fi
