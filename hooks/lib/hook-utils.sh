#!/usr/bin/env bash
# hooks/lib/hook-utils.sh — monitor-port resolver wrapper for hook scripts.
# Usage: source "${BASH_SOURCE%/*}/lib/hook-utils.sh"; port="$(hook_monitor_port)"
#
# Env-prefer (ADR-1 R2): return an exported ATRIUM_MONITOR_PORT on the hot per-tool-use path (no
# file read); on an env miss (the COMMON case — render-monitor-env.sh writes monitor/.env but never
# `export`s it) DELEGATE to atrium_monitor_port in scripts/lib/atrium-config.sh. This wrapper carries
# NO literal port default; the single terminal default (16145) lives in the resolver.
#
# Install-root resolution (AC-S1.3b): real home is ${GA_ROOT}/hooks/lib/hook-utils.sh but hooks
# reach it via the ~/.claude/hooks symlink farm. It realpath-follows its OWN symlink to derive
# ${GA_ROOT} = ../.. then sources scripts/lib/atrium-config.sh. It MUST NOT compute a BASH_SOURCE-
# relative ../scripts from the ~/.claude/hooks symlink dir — that resolves to the non-existent
# ~/.claude/scripts. An explicit GA_ROOT env short-circuits the symlink walk (sandbox/test override).
#
# Compatibility: Bash 3.2+ (macOS stock) — no readlink -f / realpath dependency.

# An inherited _HOOK_UTILS_PORT_LOADED is not this shell's mark: it is not readonly, so the unset removes it.
unset -v _HOOK_UTILS_PORT_LOADED 2>/dev/null || true
# Double-source guard — distinct marker from the top-level hook-utils.sh so both may coexist in one source set.
if [[ -n "${_HOOK_UTILS_PORT_LOADED:-}" ]]; then
  return 0 2>/dev/null || true
fi
readonly _HOOK_UTILS_PORT_LOADED=1

# Follow a (possibly symlinked) file path to its real containing dir — portable BSD/GNU (no
# readlink -f / realpath). The readlink loop resolves a file-level symlink; the terminal `pwd -P`
# also resolves symlinked *directory* components, so a symlink at EITHER file or parent dir lands
# on the real location. Args: $1 = starting path; echoes the real directory.
_hook_utils_real_dir() {
  local src="$1" dir target
  while [[ -L "${src}" ]]; do
    dir="$(cd -- "$(dirname -- "${src}")" && pwd -P)"
    target="$(readlink "${src}")"
    case "${target}" in
      /*) src="${target}" ;;       # absolute symlink target
      *) src="${dir}/${target}" ;; # relative → resolve against the link's dir
    esac
  done
  cd -- "$(dirname -- "${src}")" && pwd -P
}

# Resolve ${GA_ROOT} from THIS file's real location (hooks/lib → ../..), honoring an explicit GA_ROOT override first.
_hook_utils_ga_root() {
  if [[ -n "${GA_ROOT:-}" ]]; then
    printf '%s\n' "${GA_ROOT}"
    return 0
  fi
  local self_dir
  self_dir="$(_hook_utils_real_dir "${BASH_SOURCE[0]}")"
  cd -- "${self_dir}/../.." && pwd -P
}

# Effective monitor port for hook scripts. Env-prefer (hot path) else delegate to the shared
# resolver. NO literal port default here; rc 1 (with the resolver's stderr) on a misconfigured
# value or an unlocatable atrium-config.sh.
hook_monitor_port() {
  if [[ -n "${ATRIUM_MONITOR_PORT:-}" ]]; then
    # The value goes into a URL right after "127.0.0.1:". Only a port number is returned from here:
    # anything else (text that would name another host, a path, an option) is the resolver's
    # "misconfigured value", with the same message and status.
    if [[ ! "${ATRIUM_MONITOR_PORT}" =~ ^[1-9][0-9]{0,4}$ ]] || ((ATRIUM_MONITOR_PORT > 65535)); then
      printf 'hook-utils: invalid ATRIUM_MONITOR_PORT (env) — must be an integer 1-65535\n' >&2
      return 1
    fi
    printf '%s\n' "${ATRIUM_MONITOR_PORT}"
    return 0
  fi
  local ga_root config_lib
  ga_root="$(_hook_utils_ga_root)"
  config_lib="${ga_root}/scripts/lib/atrium-config.sh"
  if [[ ! -f "${config_lib}" ]]; then
    printf 'hook-utils: cannot locate atrium-config.sh at %s\n' "${config_lib}" >&2
    return 1
  fi
  # shellcheck source=/dev/null
  . "${config_lib}"
  atrium_monitor_port
}

# The two shapes a full monitor-address override (a hook's own *_MONITOR_URL variable) is taken in.
# The monitor listens on this machine only, so an http override names a loopback host; a file://
# override names a directory of canned documents, which is how the suites feed a hook without a
# server. Anything else — another host, another scheme, a query, a value that starts like an option —
# is not a place a hook reads from.
readonly HOOK_MONITOR_URL_HTTP_RE='^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$'
readonly HOOK_MONITOR_URL_FILE_RE='^file:///[^[:space:][:cntrl:]?#]*$'

# hook_monitor_url_is_local URL — rc 0 when URL has one of the two shapes above.
hook_monitor_url_is_local() {
  [[ "${1:-}" =~ ${HOOK_MONITOR_URL_HTTP_RE} || "${1:-}" =~ ${HOOK_MONITOR_URL_FILE_RE} ]]
}

# hook_monitor_docs_url [OVERRIDE] — the address of the monitor's clauded-docs collection. A non-empty
# OVERRIDE (the hook's own *_MONITOR_URL value) is the address when it has one of the two shapes, and
# resolves to nothing when it has not, never to the live port. Prints nothing and returns 1 when there
# is no address. Call it only inside $( ): it clears the ERR trap there, because under bash 3.2 a
# caller's trap that ends in exit 0 also runs in that subshell and turns the 1 into a 0.
hook_monitor_docs_url() {
  local override="${1:-}" port
  trap - ERR
  if [[ -n "${override}" ]]; then
    # shellcheck disable=SC2310  # predicate call — the exit status IS the answer
    hook_monitor_url_is_local "${override}" || return 1
    printf '%s' "${override}"
    return 0
  fi
  # shellcheck disable=SC2310  # a resolver miss leaves port empty, which the integer test rejects
  port="$(hook_monitor_port || true)"
  [[ "${port}" =~ ^[0-9]+$ ]] || return 1
  printf 'http://127.0.0.1:%s/api/clauded-docs' "${port}"
}

# hook_monitor_curl ARGS… — curl for a request to the monitor on this machine. -q first: no setting
# comes from a curl config file. --noproxy: a loopback request never goes through a proxy the
# environment names (curl sends 127.0.0.1 to one unless told otherwise). --proto: only the two
# schemes an accepted address has, on a redirect too. The caller passes its own options, then `--`
# and the address, so the address is read as an address whatever it starts with.
hook_monitor_curl() {
  curl -q --noproxy '*' --proto '=http,file' "$@"
}
