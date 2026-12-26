#!/usr/bin/env bash
# render-monitor-env.sh — render config.toml values into monitor/.env
# Usage: render-monitor-env.sh
#
# Renders eight gitignored keys from config.toml (upper SoT — see config.toml header):
#   ATRIUM_MONITOR_PORT     ← [ports].monitor          (bindable integer 1-65535)
#   CLAUDED_DOCS_HTML_ROOT  ← [paths].monitor_docs_html_root  (absolute dir path)
#   ATRIUM_TIMEZONE         ← [meta].timezone RESOLVED  ('auto'→host IANA; explicit verbatim)
#   ATRIUM_SCHEDULE_AUTOAGENT     ← [daemon.autoagent-cycle].time      ("HH:MM" 24h)
#   ATRIUM_SCHEDULE_WIKI          ← [daemon.wiki-compile].time         ("HH:MM" 24h)
#   ATRIUM_REMOTE_ACCESS / _PORT / _TRUSTED_NETWORKS ← [remote_access] (absent → off)
#
# The two ATRIUM_SCHEDULE_* keys mirror the ATRIUM_TIMEZONE render-then-consume
# path: config.toml [daemon.*].time is SoT, the monitor reads env only, and
# schedule-next-fire.ts builds DAEMON_CRON_SCHEDULE from these at module load — so
# the monitor's "next due" can never drift from the launchd reality that
# render-launchd-plists.sh derives from the SAME config.
#
# Why .env: config.toml is the declarative SoT; the running monitor reads env only.
# dist/server/main.js loads monitor/.env via dotenv/config, and the launchd plist
# runs `node dist/server/main.js` directly (no wrapper, plist outside git) — so
# rendering into .env is the lowest-friction wiring and avoids editing the plist.
#
# CLAUDED_DOCS_MD_ROOT (Obsidian vault, legacy read-only) is deliberately NOT
# rendered — storage.ts's built-in default is correct.
#
# Idempotency: safe to re-run — upsert replaces the same key in place; env is read
# at process start, so only a monitor restart picks up new values.
set -euo pipefail
# .env holds the database URL and the remote settings → owner-only from the first byte
umask 077

readonly GA_ROOT="${GA_ROOT:-${HOME}/.glass-atrium}"
readonly ENV_FILE="${GA_ROOT}/monitor/.env"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR

# Shared table-scoped TOML extractor (single parser SoT for shell consumers).
# shellcheck source=lib/atrium-config.sh
source "${SCRIPT_DIR}/lib/atrium-config.sh"
# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "${SCRIPT_DIR}/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/ga-remote.sh
source "${SCRIPT_DIR}/../lib/ga-remote.sh"
CONFIG_TOML="$(atrium_config_file)"
readonly CONFIG_TOML

[[ -f "${CONFIG_TOML}" ]] || {
  echo "render-monitor-env: config.toml not found at ${CONFIG_TOML}" >&2
  exit 5
}

# Upsert KEY=value into monitor/.env (replace in place if present, else append).
# Args: $1 = key · $2 = value.
upsert_env() {
  local env_key="$1" env_val="$2"
  if grep -qE "^${env_key}=" "${ENV_FILE}"; then
    # Rewrite the matching line via awk, passing the value through ENVIRON (process
    # environment) not sed's replacement string. WHY: sed's replacement interprets
    # `&`/`\`/the `|` delimiter — a path with `&` (e.g. /Users/a&b/docs, legal on
    # macOS) would corrupt the line, so the monitor reads a wrong HTML root. awk's
    # ENVIRON[] is byte-for-byte with NO metachar interpretation (unlike `-v val=`,
    # which processes `\b`-style escapes — also unsafe for paths). The key is a fixed
    # internal constant → safe via -v; exact-key match (split at first `=`) cannot
    # misfire on a key prefix.
    #
    # The rewrite lands by an atomic rename: the temp file sits NEXT TO .env (same
    # filesystem, so `mv` is a rename, never a copy) and is created under the
    # script's umask 077. A full disk or a kill mid-write leaves the old .env whole
    # instead of an emptied or cut-off one, and no copy of .env is left in $TMPDIR.
    local tmp
    tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
    if UPSERT_VAL="${env_val}" awk -v key="${env_key}" '
      index($0, key "=") == 1 { print key "=" ENVIRON["UPSERT_VAL"]; next }
      { print }
    ' "${ENV_FILE}" >"${tmp}" && mv -f -- "${tmp}" "${ENV_FILE}"; then
      :
    else
      # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
      if ga_guard_path "${tmp}"; then rm -f -- "${tmp:?}"; fi
      echo "render-monitor-env: failed to rewrite ${env_key} in ${ENV_FILE} (left unchanged)" >&2
      exit 19
    fi
  else
    # If the last line ends without a newline, append glues onto that line and the existing key and the
    # new key merge into one line (both dotenv entries lost) → guarantee a line boundary before appending.
    local last_byte
    last_byte="$(tail -c 1 "${ENV_FILE}")"
    if [[ -n "${last_byte}" ]]; then
      printf '\n' >>"${ENV_FILE}"
    fi
    printf '%s=%s\n' "${env_key}" "${env_val}" >>"${ENV_FILE}"
  fi
  echo "render-monitor-env: ${env_key}=${env_val} → ${ENV_FILE}"
}

# Read + validate a [daemon.<job>].time, storing validated "HH:MM" in the
# SCHEDULE_TIME global (REPLY-style out-param). Range validation mirrors
# render-launchd-plists.sh lifecycle_xml exactly so the two renderers agree.
# MUST be called DIRECTLY (never inside "$(...)") — an `exit` in a command-sub
# subshell would terminate only the subshell, not this script. Loud-fail on
# missing/malformed (distinct named exit + stderr). Args: $1=table header,
# $2=exit for MISSING key, $3=exit for MALFORMED/out-of-range value.
require_schedule_time() {
  local section="$1" exit_missing="$2" exit_malformed="$3"
  local val hour minute
  val="$(atrium_toml_get "${section}" "time")"
  [[ -n "${val}" ]] || {
    echo "render-monitor-env: ${section}.time not found in ${CONFIG_TOML}" >&2
    exit "${exit_missing}"
  }
  [[ "${val}" =~ ^([0-9]{1,2}):([0-9]{2})$ ]] || {
    echo "render-monitor-env: invalid ${section}.time='${val}' — must be \"HH:MM\" (24h)" >&2
    exit "${exit_malformed}"
  }
  # 10# base prefix — "04"/"08" would otherwise parse as invalid octal.
  hour=$((10#${BASH_REMATCH[1]}))
  minute=$((10#${BASH_REMATCH[2]}))
  ((hour <= 23 && minute <= 59)) || {
    echo "render-monitor-env: ${section}.time='${val}' out of range (hour<=23, minute<=59)" >&2
    exit "${exit_malformed}"
  }
  SCHEDULE_TIME="${val}"
}

# 1. ATRIUM_MONITOR_PORT ← [ports].monitor
PORT="$(atrium_toml_get "[ports]" "monitor")"
[[ -n "${PORT}" ]] || {
  echo "render-monitor-env: [ports].monitor not found in ${CONFIG_TOML}" >&2
  exit 6
}

# Validate bindable integer range — fail loud, never render a wrong port.
if ! [[ "${PORT}" =~ ^[0-9]+$ ]] || ((PORT < 1 || PORT > 65535)); then
  echo "render-monitor-env: invalid [ports].monitor='${PORT}' — must be 1-65535" >&2
  exit 7
fi

# 2. CLAUDED_DOCS_HTML_ROOT ← [paths].monitor_docs_html_root
DOCS_HTML_ROOT="$(atrium_toml_get "[paths]" "monitor_docs_html_root")"
[[ -n "${DOCS_HTML_ROOT}" ]] || {
  echo "render-monitor-env: [paths].monitor_docs_html_root not found in ${CONFIG_TOML}" >&2
  exit 8
}

# Validate absolute path to an existing directory — fail loud, never render a
# path the server would reject as "path escapes root".
if [[ "${DOCS_HTML_ROOT}" != /* ]] || [[ ! -d "${DOCS_HTML_ROOT}" ]]; then
  echo "render-monitor-env: invalid [paths].monitor_docs_html_root='${DOCS_HTML_ROOT}' — must be an existing absolute directory" >&2
  exit 9
fi

# 3. ATRIUM_TIMEZONE ← [meta].timezone (RESOLVED)
# Read the configured value ('auto' default when absent) then RESOLVE to a CONCRETE
# IANA name — rendered ATRIUM_TIMEZONE must NEVER carry literal 'auto' (the monitor
# feeds env verbatim to Intl/PG, where 'auto' is invalid). Host detection runs HERE
# at build time via the resolver's TZ-immune /etc/localtime read, sidestepping the
# launchd TZ=UTC pin that shadows the monitor's runtime Intl. Authoritative IANA
# validation stays server-side (timezone.ts boot guard); here only a charset guard
# blocks values that could corrupt the .env line.
TZ_CONFIGURED="$(atrium_config_get "[meta]" "timezone" "auto")"
TZ_VALUE="$(atrium_resolve_timezone "${TZ_CONFIGURED}")"
if ! [[ "${TZ_VALUE}" =~ ^[A-Za-z0-9_+/-]+$ ]]; then
  echo "render-monitor-env: invalid resolved timezone='${TZ_VALUE}' (from [meta].timezone='${TZ_CONFIGURED}') — must be an IANA timezone name (e.g. Asia/Seoul)" >&2
  exit 10
fi

# 4. ATRIUM_SCHEDULE_* ← [daemon.*].time
# Validate both schedule times BEFORE any upsert, so a missing/malformed time
# loud-fails with ZERO keys written (no partial render). Distinct exit codes per
# (key, failure-mode) continue the 5-10 ladder; concrete values render here, the
# monitor never re-parses config.toml. The retired [daemon.daemon-daily-restart]
# stanza is never read — its codes 15/16 stay retired, never reused.
require_schedule_time "[daemon.autoagent-cycle]" 11 12
SCHED_AUTOAGENT="${SCHEDULE_TIME}"
require_schedule_time "[daemon.wiki-compile]" 13 14
SCHED_WIKI="${SCHEDULE_TIME}"

# 5. ATRIUM_REMOTE_* ← [remote_access] — every key rendered on every run, so a removed table or key
# renders off (upsert never deletes a stale key); on only for `enabled = true` with a valid port
REMOTE_ENABLED="$(atrium_toml_get "[remote_access]" "enabled")"
REMOTE_PORT="$(atrium_toml_get "[remote_access]" "port")"
REMOTE_TRUSTED_RAW="$(atrium_toml_get "[remote_access]" "trusted_networks")"
# shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
if [[ -n "${REMOTE_PORT}" ]] && ! ga_remote_is_port "${REMOTE_PORT}" "${PORT}"; then
  echo "render-monitor-env: invalid [remote_access].port='${REMOTE_PORT}' — must be 1024-65535 and not the monitor port" >&2
  exit 17
fi
# shellcheck disable=SC2310  # its status is the validation verdict, branched on here
if ! REMOTE_TRUSTED="$(ga_remote_get_trusted_list "${REMOTE_TRUSTED_RAW}")"; then
  echo "render-monitor-env: invalid [remote_access].trusted_networks — each entry must be <private gateway IPv4>@<6 two-digit hex octets>" >&2
  exit 18
fi
REMOTE_ACCESS="off"
if [[ "${REMOTE_ENABLED}" == "true" && -n "${REMOTE_PORT}" ]]; then
  REMOTE_ACCESS="on"
fi

# umask covers only a new file → an existing wider .env is narrowed before its first key lands
touch "${ENV_FILE}"
chmod 600 "${ENV_FILE}"
upsert_env "ATRIUM_MONITOR_PORT" "${PORT}"
upsert_env "CLAUDED_DOCS_HTML_ROOT" "${DOCS_HTML_ROOT}"
upsert_env "ATRIUM_TIMEZONE" "${TZ_VALUE}"
upsert_env "ATRIUM_SCHEDULE_AUTOAGENT" "${SCHED_AUTOAGENT}"
upsert_env "ATRIUM_SCHEDULE_WIKI" "${SCHED_WIKI}"
upsert_env "ATRIUM_REMOTE_ACCESS" "${REMOTE_ACCESS}"
upsert_env "ATRIUM_REMOTE_PORT" "${REMOTE_PORT}"
upsert_env "ATRIUM_REMOTE_TRUSTED_NETWORKS" "${REMOTE_TRUSTED}"

# Pin the monitor port for the hooks that must not take it from a file an agent session edits as data
# (monitor/.env, config.toml) or from the environment:
# - the secret-scan approval lookup (hooks/hook-utils.sh -> hook_approval_port) asks the monitor whether the
#   owner approved a held write, and a fake listener on another port would answer "pass"; without a usable pin
#   it asks the default port;
# - the permission hook (hooks/queue-permission-prompt.sh) reports a waiting prompt; without a usable pin it
#   reports nothing. It reads the pin of its own install, never of a data dir moved by GA_DATA_ROOT.
# The pin sits in the data dir, the delegation gate refuses every agent write to it, and both hooks read it
# only in the shape hooks/lib/monitor-port-pin.sh accepts.
# Written at render time (install, update, remote-access changes), 0600, atomic.
PORT_PIN="${GA_DATA_ROOT:-${GA_ROOT}}/data/monitor-port.pin"
readonly NO_PIN_EFFECT="the approval lookup falls back to the default port, and waiting permission prompts are not reported"
if [[ -L "${PORT_PIN}" ]]; then
  echo "render-monitor-env: ${PORT_PIN} is a symlink — not pinned; ${NO_PIN_EFFECT}" >&2
else
  (umask 077 && mkdir -p -- "${PORT_PIN%/*}" && printf '%s\n' "${PORT}" >"${PORT_PIN}.tmp.$$" && mv -f -- "${PORT_PIN}.tmp.$$" "${PORT_PIN}") \
    || echo "render-monitor-env: could not write ${PORT_PIN}; ${NO_PIN_EFFECT}" >&2
fi
