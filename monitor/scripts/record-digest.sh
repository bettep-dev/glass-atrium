#!/usr/bin/env bash
# record-digest.sh build — last step of `npm run build`: records the digest of the output just built, which
# `glass-atrium doctor` compares (lib/ga-doctor.sh → set_build_digest_record). Always exit 0: a build outside the
# account's install (a source tree, CI) records none, and a record that is missing reads as a difference there.
set -Eeuo pipefail
IFS=$'\n\t'

# Subshell body: the engine sets read-only globals and may exit.
record() (
  trap - ERR
  root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)" || exit 1
  # shellcheck source=/dev/null
  source "${root}/lib/ga-core.sh" || exit 1
  ga_init_env "${root}" || exit 1
  case "${1:-}" in
    build) set_build_digest_record ;;
    *) exit 1 ;;
  esac
)

# shellcheck disable=SC2310  # the verdict is branched on
record "$@" || printf 'record-digest: %s digest not recorded\n' "${1:-no}" >&2
