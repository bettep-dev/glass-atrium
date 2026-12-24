#!/usr/bin/env bash
# SubagentStart part slot of the split scope-rule channel — a stub. Slot 1 of the channel is
# inject-scope-rules.sh, which carries the kept marker blocks and no part.
#
# Every inject-scope-part-NN.sh is this file byte for byte: nothing in it names a part. The part a
# slot carries is the digits of its own basename, read at run time by lib/inject-chunk.sh →
# ga_chunk_part. A binding row is event/basename/matcher (lib/ga-env.sh → EXPECTED_HOOK_BINDINGS)
# and carries no argument field, so the basename wire_hooks binds is the only seam an index can
# travel through, and a rename yields no digits and is reported as a seam fault, never a silently
# wrong part. Selection, packing, counting and every constant live in lib/inject-chunk.sh and
# lib/inject_chunk.py. To change a slot, edit this file and copy it over its siblings;
# hooks/test/inject-scope-chunker.bats fails while any two differ.
set -Eeuo pipefail
IFS=$'\n\t'
# Installed BEFORE the source: a spawn that loses its scope rules is survivable, a spawn its own
# hook kills is not.
trap 'exit 0' ERR
# Off while files load: a sourced file that does not parse ends an errexit shell non-zero before the
# trap runs, under bash 3.2 even as an `if` condition. The trap still stops where errexit would.
set +e

# No variable from a project's settings env reaches this hook: dropped before anything is read.
# shellcheck source-path=SCRIPTDIR source=lib/project-env-drop.sh
[[ ! -r "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh" ]] || source "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh"

_ga_chunk_lib="${BASH_SOURCE[0]%/*}/lib/inject-chunk.sh"
_ga_chunk_fault="library unreadable"
if [[ -r "${_ga_chunk_lib}" ]]; then
  _ga_chunk_fault="library source failed"
  # bash 3.2 runs the trap on a failure inside a file sourced as an `if` condition: armed, it would
  # end the slot with no row.
  trap - ERR
  # shellcheck source-path=SCRIPTDIR source=lib/inject-chunk.sh
  if source "${_ga_chunk_lib}"; then
    trap 'exit 0' ERR
    set -e
    ga_chunk_inject
    exit 0
  fi
fi

# The library did not load, so its logger did not either: this row is the one thing a slot keeps
# for itself. Claude Code DISCARDS SubagentStart hook stderr, so a stderr-only abort leaves no
# trace of a slot that ran and delivered nothing; the sink is the one the library and the core
# share. Externals stay behind guards: on a broken PATH this must still append.
_ga_chunk_part="${BASH_SOURCE[0]##*-}"
_ga_chunk_row="[inject-scope-chunk] SEAMFAULT agent=unknown ${_ga_chunk_fault}: ${_ga_chunk_lib}; slot skipped (part=${_ga_chunk_part%.sh})"
_ga_chunk_sink="${GA_CHUNK_SINK:-${GA_CHUNK_RULES_ROOT:-${HOME}/.glass-atrium}/logs/inject-scope-chunk.diag.log}"
printf '%s\n' "${_ga_chunk_row}" >&2
[[ -d "${_ga_chunk_sink%/*}" ]] || mkdir -p "${_ga_chunk_sink%/*}" 2>/dev/null || exit 0
printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)" "${_ga_chunk_row}" >>"${_ga_chunk_sink}" 2>/dev/null || true
exit 0
