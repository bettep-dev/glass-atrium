#!/usr/bin/env bash
# inject-chunk.sh — the shared library every chunk slot of the split SubagentStart
# scope-rule channel sources. It is a LIBRARY: sourcing it defines functions and runs
# nothing.
#
# Slot 1 of the channel is inject-scope-rules.sh, which carries the kept marker blocks and no chunk;
# each inject-scope-part-NN.sh carries part NN, with NN running from 01 to the core's CHUNK_SLOTS.
# A wrapper reaches a live install only through its release-manifest row. A binding carries no
# argument, so a wrapper names its part in its own basename — the same string wire_hooks puts in
# the bound command, which is why the two cannot drift. GA_CHUNK_PART overrides the derivation for
# a sandbox that binds no wrapper. The wrappers are byte-identical stubs: each one sources this
# file, calls ga_chunk_inject, and keeps only the sink row for the state where this file does not
# load.
#
# Selection, packing, counting and the warning-token set all live in the python core
# (lib/inject_chunk.py): bash cannot count UTF-16 code units and jq counts code points.
# This file is the envelope seam only — read agent_type, resolve the part, pass the core's
# stdout through. The delivery mode (config.toml `[hooks] scope_rules`, `reference` when unset) is
# the core's as well, resolved on every run: this seam and the bound slots are the same in both
# modes, and a slot above the plan's part count prints nothing in either.
#
# fail-open, like every SubagentStart hook: a missing core, a missing python3, an empty
# envelope or any internal error yields exit 0. A spawn with no scope rules is survivable; a
# spawn killed by its own hook is not. Fail-open is not fail-silent, though: each abort that
# costs the agent its parts is recorded on the core's own sink as well as stderr (see
# ga_chunk_warn), because the engine discards this channel's stderr.

# An inherited _GA_CHUNK_LIB_LOADED is not this shell's mark: it is not readonly, so the unset removes it.
unset -v _GA_CHUNK_LIB_LOADED 2>/dev/null || true
# Double-source guard.
# shellcheck disable=SC2317
#   SC2317-unreachable is a source-context-unaware false-positive on this return-after-||-true guard.
if [[ -n "${_GA_CHUNK_LIB_LOADED:-}" ]]; then
  return 0 2>/dev/null || true
fi
readonly _GA_CHUNK_LIB_LOADED=1

# shellcheck source-path=SCRIPTDIR source=../hook-utils.sh
source "${BASH_SOURCE[0]%/*}/../hook-utils.sh"

readonly GA_CHUNK_CORE="${GA_CHUNK_CORE:-${BASH_SOURCE[0]%/*}/inject_chunk.py}"

# Seam fault token and limits, MIRRORED from the core's SoT (lib/inject_chunk.py: EVENT_SEAMFAULT,
# SEAM_LIMITS). A mirror rather than a read because the seam aborts in states where the core cannot
# run at all — a missing python3 is exactly one — so reading the constants is unavailable precisely
# when they are needed. inject-scope-chunker.bats compares them with the core's `--print-events` and
# `--print-limits` output, so the two cannot drift silently.
readonly GA_CHUNK_SEAM_EVENT="SEAMFAULT"
# Longest agent type taken, then the longest agent type and detail a sink row holds.
readonly GA_CHUNK_AGENT_MAX_CHARS=200
readonly GA_CHUNK_SINK_AGENT_CHARS=120
readonly GA_CHUNK_SINK_DETAIL_CHARS=600
readonly GA_CHUNK_SINK_MAX_BYTES=1048576

# Resolve the sink the core writes, honouring the same two overrides in the same order.
ga_chunk_sink_path() {
  local root="${GA_CHUNK_RULES_ROOT:-${HOME}/.glass-atrium}"
  printf '%s' "${GA_CHUNK_SINK:-${root}/logs/inject-scope-chunk.diag.log}"
}

# Record a seam abort on BOTH durable channels. WHY the sink and not stderr alone: Claude Code
# DISCARDS SubagentStart hook stderr, so a stderr-only abort leaves no trace anywhere — a missing
# python3 on an install would hand every agent zero scope-rule bodies with nothing to find
# afterwards, which is the silent-failure class this channel exists to close. The sink append is the
# log-aggregator leg of the Precondition Loud-Fail remedy triad; every failure in it is swallowed,
# because a hook that breaks a spawn is worse than a lost log line.
# Args: $1=detail · $2=agent type (optional; the early aborts run before the envelope is read).
# Both are written as one line each (ga_chunk_one_line): a row is one event, whatever a value holds.
ga_chunk_warn() {
  local detail agent sink stamp size
  detail="$(ga_chunk_one_line "${1}" "${GA_CHUNK_SINK_DETAIL_CHARS}")"
  agent="$(ga_chunk_one_line "${2:-unknown}" "${GA_CHUNK_SINK_AGENT_CHARS}")"
  printf '[inject-scope-chunk] %s agent=%s %s\n' "${GA_CHUNK_SEAM_EVENT}" "${agent}" "${detail}" >&2
  sink="$(ga_chunk_sink_path)"
  # Only shell out for the directory when it is genuinely absent: the append itself is a bash
  # redirect, so a seam abort caused by a broken PATH (the python3-missing case) still records.
  [[ -d "${sink%/*}" ]] || mkdir -p "${sink%/*}" 2>/dev/null || return 0
  if [[ -f "${sink}" ]]; then
    size="$(wc -c <"${sink}" 2>/dev/null | tr -cd '0-9' || true)"
    if [[ -n "${size}" && "${size}" -gt "${GA_CHUNK_SINK_MAX_BYTES}" ]]; then
      if ga_guard_path "${sink}"; then
        rm -f -- "${sink:?}"
      fi || true
    fi
  fi
  stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  printf '%s [inject-scope-chunk] %s agent=%s %s\n' \
    "${stamp}" "${GA_CHUNK_SEAM_EVENT}" "${agent}" "${detail}" >>"${sink}" 2>/dev/null || true
  return 0
}

# VALUE as one line of at most MAX characters: every control character (a line break, an escape) is
# written as "?". Pure bash — it runs inside ga_chunk_warn, which must work on a broken PATH.
# Args: $1=value · $2=max length. stdout: the reduced value.
ga_chunk_one_line() {
  local value="${1}" max="${2}"
  value="${value//[[:cntrl:]]/?}"
  if ((${#value} > max)); then value="${value:0:max}[cut]"; fi
  printf '%s' "${value}"
}

# True when VALUE can be an agent type: one line with no control character, at most
# GA_CHUNK_AGENT_MAX_CHARS long. The name goes into the part's header, the registry lookup and the
# sink row, so anything else is not looked up and not printed back.
# Args: $1=value.
ga_chunk_is_agent_name() {
  [[ -n "${1}" && "${1}" != *[[:cntrl:]]* ]] && ((${#1} <= GA_CHUNK_AGENT_MAX_CHARS))
}

# Part index this slot carries: the GA_CHUNK_PART override wins (the Bats sandbox binds no
# wrapper), otherwise the trailing digits of the calling wrapper's basename.
#
# The digit strip is a shell loop rather than `tr -cd`, and that is load-bearing: this runs
# BEFORE the python3 guard, so on a broken or empty PATH an external command here fails the
# pipeline under `set -Eeuo pipefail` and aborts the wrapper with no sink row — in exactly
# the state (no interpreter reachable) whose sink row is the only evidence the spawn lost its
# scope rules. Every external call in ga_chunk_warn runs after a `|| true` for the same reason.
# Args: $1=caller path · stdout: part index, empty when underivable.
ga_chunk_part() {
  local raw="${GA_CHUNK_PART:-}" base digits="" pos char
  if [[ -z "${raw}" ]]; then
    base="${1##*/}"
    base="${base%.sh}"
    raw="${base##*-}"
  fi
  for ((pos = 0; pos < ${#raw}; pos++)); do
    char="${raw:pos:1}"
    case "${char}" in
      [0-9]) digits="${digits}${char}" ;;
      *) ;; # a non-digit is dropped, exactly as `tr -cd` dropped it
    esac
  done
  printf '%s' "${digits}"
}

# Emit this slot's part for the spawning agent. Reads the SubagentStart envelope on stdin.
ga_chunk_inject() {
  local caller="${BASH_SOURCE[1]:-${0}}" part agent input out core_status=0

  part="$(ga_chunk_part "${caller}")"
  if [[ -z "${part}" ]]; then
    ga_chunk_warn "part index underivable from caller=${caller}; slot skipped"
    return 0
  fi

  if ! command -v python3 >/dev/null 2>&1; then
    ga_chunk_warn "python3 not on PATH; slot skipped (part=${part})"
    return 0
  fi
  if [[ ! -f "${GA_CHUNK_CORE}" ]]; then
    ga_chunk_warn "core absent: ${GA_CHUNK_CORE}; slot skipped (part=${part})"
    return 0
  fi

  # hook-utils.sh is sourced above, and a stub loads this file with errexit and its ERR trap
  # off: a hook-utils.sh that is absent leaves this function defined and its two readers not. Without
  # this guard the first call below would fail into the stub's ERR trap and exit 0 with no row.
  if ! declare -F hook_read_input >/dev/null 2>&1 || ! declare -F hook_get_field >/dev/null 2>&1; then
    ga_chunk_warn "hook-utils.sh did not load; slot skipped (part=${part})"
    return 0
  fi

  input="$(hook_read_input)"
  [[ "${input}" == "{}" ]] && return 0
  agent="$(hook_get_field "${input}" "agent_type")"
  # An envelope that names no agent type, or one that is not a name, gets no part — and a row, so the
  # spawn that lost its scope rules can be found afterwards. Slot 1 writes it: every slot reads the
  # same envelope, and one fault is one row.
  if [[ -z "${agent}" ]]; then
    ((10#${part} != 1)) || ga_chunk_warn "envelope carries no agent_type; nothing delivered"
    return 0
  fi
  # shellcheck disable=SC2310  # predicate call — the exit status IS the answer
  if ! ga_chunk_is_agent_name "${agent}"; then
    ((10#${part} != 1)) || ga_chunk_warn "agent_type is not a one-line name; nothing delivered" "${agent}"
    return 0
  fi

  # The envelope goes to the core on stdin: a registered agent started as a named teammate carries
  # the teammate's name in agent_type, and the core asks lib/spawn_type.py for the registered type.
  out="$(python3 -I -S "${GA_CHUNK_CORE}" --agent "${agent}" --part "$((10#${part}))" --spawn-envelope <<<"${input}")" || core_status=$?
  # A non-zero core exit is RECORDED, never discarded. An empty stdout is also the sanctioned
  # no-op below, so a swallowed status left an internal fault indistinguishable from a healthy
  # quiet slot. The core writes its own sink row when it still can; this row is what survives the
  # case where it cannot — a signal, an interpreter-level abort, a fault inside its own handler.
  if [[ "${core_status}" -ne 0 ]]; then
    ga_chunk_warn "core exited ${core_status} (part=${part}); slot delivered nothing" "${agent}"
  fi
  # An empty core stdout is the sanctioned no-op for a slot above this agent's part count:
  # no JSON, no empty additionalContext.
  [[ -n "${out}" ]] && printf '%s\n' "${out}"
  return 0
}
