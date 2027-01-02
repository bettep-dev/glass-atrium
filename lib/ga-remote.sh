# shellcheck shell=bash
# ga-remote.sh — monitor access from other devices on a trusted Wi-Fi:
# the value rules shared by the env renderer and the CLI, the key material, and the `glass-atrium remote` CLI.
# Sourced library: sets no shell options. Every system tool runs by absolute path with a fixed argv.

GA_REMOTE_PORT_DEFAULT=16146 # config.toml.example → [remote_access].port

# Write-step exit codes, shared with scripts/remote-access-set.sh; the monitor maps each (start.ts → ACCESS_STEP_OUTCOME)
GA_REMOTE_NETWORK_UNREADABLE=6
GA_REMOTE_KEYS_NOT_CREATED=7
# shellcheck disable=SC2034  # read by scripts/remote-access-set.sh after sourcing
GA_REMOTE_ENV_NOT_RENDERED=8
GA_REMOTE_ALREADY_TRUSTED=9 # nothing written
# shellcheck disable=SC2034  # read by scripts/remote-access-set.sh after sourcing
GA_REMOTE_NETWORK_NOT_SHOWN=10 # nothing written
GA_REMOTE_CONFIG_MALFORMED=11  # config.toml's trusted list; nothing written

# --- value rules (one owner: the renderer and every CLI write validate through these) -------------

# Remote port: 1024-65535 and never the monitor's own port (monitor/src/server/remote/settings.ts → getPort).
# Args: $1 = candidate · $2 = monitor port.
ga_remote_is_port() {
  [[ "$1" =~ ^[0-9]{1,5}$ ]] || return 1
  local port=$((10#$1))
  ((port >= 1024 && port <= 65535 && port != $2))
}

# RFC 1918 IPv4 only — the CA's name constraints permit exactly these three ranges.
ga_remote_is_private_ipv4() {
  local address="$1" a b c d
  [[ "${address}" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  a=$((10#${BASH_REMATCH[1]})) b=$((10#${BASH_REMATCH[2]})) c=$((10#${BASH_REMATCH[3]})) d=$((10#${BASH_REMATCH[4]}))
  ((a <= 255 && b <= 255 && c <= 255 && d <= 255)) || return 1
  ((a == 10)) || ((a == 172 && b >= 16 && b <= 31)) || ((a == 192 && b == 168))
}

# Hardware address as the monitor normalizes it (network.ts → getNormalizedHardwareAddress): lower-case,
# each octet zero-padded, six octets. Prints it; returns 1 on anything else.
ga_remote_get_hardware_address() {
  local text octet out=""
  text="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  [[ "${text}" =~ ^[0-9a-f]{1,2}(:[0-9a-f]{1,2}){5}$ ]] || return 1
  local IFS=':'
  for octet in ${text}; do
    ((${#octet} == 2)) || octet="0${octet}"
    out="${out:+${out}:}${octet}"
  done
  printf '%s\n' "${out}"
}

# One stored trusted entry, `<private gateway IPv4>@<normalized hardware address>`, already normalized.
ga_remote_is_trusted_entry() {
  local entry="$1" normalized
  [[ "${entry}" == *@* && "${entry#*@}" != *@* ]] || return 1
  ga_remote_is_private_ipv4 "${entry%@*}" || return 1
  normalized="$(ga_remote_get_hardware_address "${entry#*@}")" || return 1
  [[ "${normalized}" == "${entry#*@}" ]]
}

# Comma-separated trusted list → the same list trimmed and joined by `,`; returns 1 on any invalid entry.
ga_remote_get_trusted_list() {
  local list="$1" entry out=""
  local IFS=','
  for entry in ${list}; do
    entry="${entry//[[:space:]]/}"
    [[ -n "${entry}" ]] || continue
    ga_remote_is_trusted_entry "${entry}" || return 1
    out="${out:+${out},}${entry}"
  done
  printf '%s\n' "${out}"
}

# --- system tools (the one seam: tests redefine this function after sourcing; nothing reads it from env) --

ga_remote_run() {
  local tool="$1"
  shift
  case "${tool}" in
    openssl) /usr/bin/openssl "$@" ;;
    route) /sbin/route "$@" ;;
    arp) /usr/sbin/arp "$@" ;;
    scutil) /usr/sbin/scutil "$@" ;;
    ipconfig) /usr/sbin/ipconfig "$@" ;;
    tmutil) /usr/bin/tmutil "$@" ;;
    curl) /usr/bin/curl "$@" ;;
    launchctl) /bin/launchctl "$@" ;;
    lsof) /usr/sbin/lsof "$@" ;;
    socketfilterfw) /usr/libexec/ApplicationFirewall/socketfilterfw "$@" ;;
    *) return 127 ;;
  esac
}

# --- network facts ------------------------------------------------------------------------------------

# `route -n get default` → "<gateway> <interface>"; returns 1 when either is unreadable.
ga_remote_get_default_route() {
  local route gateway network_interface
  route="$(ga_remote_run route -n get default)" || return 1
  gateway="$(printf '%s\n' "${route}" | awk '$1 == "gateway:" { print $2; exit }')"
  network_interface="$(printf '%s\n' "${route}" | awk '$1 == "interface:" { print $2; exit }')"
  [[ "${gateway}" =~ ^[0-9.]+$ && "${network_interface}" =~ ^[a-z0-9]+$ ]] || return 1
  printf '%s %s\n' "${gateway}" "${network_interface}"
}

# Network identity "<interface> <gateway> <hardware address>" — the ARP entry, else configd's record, must name
# this gateway on this interface; neither, or a public gateway, is unreadable (returns 1), so nothing is trusted.
ga_remote_get_network_identity() {
  local route gateway network_interface arp hardware
  route="$(ga_remote_get_default_route)" || return 1
  gateway="${route% *}" network_interface="${route#* }"
  ga_remote_is_private_ipv4 "${gateway}" || return 1
  arp="$(ga_remote_run arp -n "${gateway}")" || arp=""
  hardware="$(printf '%s\n' "${arp}" | awk -v gw="(${gateway})" -v nif="${network_interface}" \
    '$2 == gw && $3 == "at" && $5 == "on" && $6 == nif { print $4; exit }')"
  [[ -n "${hardware}" ]] || hardware="$(_ga_remote_get_configd_hardware_address "${gateway}" "${network_interface}")"
  hardware="$(ga_remote_get_hardware_address "${hardware}")" || return 1
  printf '%s %s %s\n' "${network_interface}" "${gateway}" "${hardware}"
}

# configd's record of the primary service's router; prints nothing unless it names this gateway on this interface.
# A child of the monitor's node gets arp "no entry" for the gateway (measured); configd answers over IPC.
_ga_remote_get_configd_hardware_address() {
  local gateway="$1" network_interface="$2" record service_id service_interface signature
  local pattern='IPv4\.Router=([^;[:space:]]+);IPv4\.RouterHardwareAddress=([0-9A-Fa-f:]+)'
  record="$(ga_remote_run scutil <<<$'show State:/Network/Global/IPv4\nquit' 2>/dev/null)" || return 0
  service_id="$(awk '$1 == "PrimaryService" && $2 == ":" { print $3; exit }' <<<"${record}")"
  [[ "${service_id}" =~ ^[0-9A-Fa-f-]{1,64}$ ]] || return 0
  record="$(ga_remote_run scutil <<<"show State:/Network/Service/${service_id}/IPv4"$'\nquit' 2>/dev/null)" || return 0
  service_interface="$(awk '$1 == "InterfaceName" { print $3; exit }' <<<"${record}")"
  [[ "${service_interface}" == "${network_interface}" ]] || return 0
  signature="$(awk '$1 == "NetworkSignature" { print $3; exit }' <<<"${record}")"
  [[ "${signature}" =~ ${pattern} && "${BASH_REMATCH[1]}" == "${gateway}" ]] || return 0
  printf '%s\n' "${BASH_REMATCH[2]}"
}

# The names the leaf must carry: "<LocalHostName lower-case>.local <private Wi-Fi IPv4>".
ga_remote_get_leaf_names() {
  local host route address
  host="$(ga_remote_run scutil --get LocalHostName)" || return 1
  host="$(printf '%s' "${host}" | tr '[:upper:]' '[:lower:]')"
  [[ "${host}" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 1
  route="$(ga_remote_get_default_route)" || return 1
  address="$(ga_remote_run ipconfig getifaddr "${route#* }")" || return 1
  ga_remote_is_private_ipv4 "${address}" || return 1
  printf '%s.local %s\n' "${host}" "${address}"
}

# --- key material (recipe: the plan's probe record — LibreSSL, P-256, CA name constraints, path length 0) ---

GA_REMOTE_DAYS_CA=3650
GA_REMOTE_DAYS_LEAF=820 # inside the measured macOS 825-day ceiling for a custom anchor
GA_REMOTE_REISSUE_AHEAD_SECONDS=$((30 * 86400))

if ! declare -F ga_guard_path >/dev/null; then
  # shellcheck source=../scripts/lib/path-guard.sh
  source "$(dirname -- "${BASH_SOURCE[0]}")/../scripts/lib/path-guard.sh"
fi

ga_remote_get_key_dir() {
  printf '%s\n' "${GA_ROOT:-${HOME}/.glass-atrium}/monitor/data/remote-access"
}

# Owner-only scratch dir inside the key dir → each finished file is renamed into place on the same volume.
_ga_remote_create_work_dir() {
  (umask 077 && mkdir -p -- "$1" && chmod 700 "$1" && mktemp -d "$1/.work.XXXXXX")
}

_ga_remote_drop_work_dir() {
  local work="$1"
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${work}"; then rm -rf -- "${work:?}"; fi
}

# CA key + certificate, created once; an existing CA is kept (every device trusts it).
# The sticky Time Machine exclusion goes on the key dir (no elevation; the doctor re-checks it).
ga_remote_create_ca() {
  local dir="$1" work rc=0
  [[ -f "${dir}/ca.key" && -f "${dir}/ca.pem" ]] && return 0
  work="$(_ga_remote_create_work_dir "${dir}")" || return 1
  printf '%s\n' '[req]' 'distinguished_name = dn' 'x509_extensions = v3_ca' 'prompt = no' '[dn]' \
    'CN = Glass Atrium Local CA' '[v3_ca]' 'basicConstraints = critical, CA:TRUE, pathlen:0' \
    'keyUsage = critical, keyCertSign, cRLSign' 'subjectKeyIdentifier = hash' \
    'nameConstraints = critical, permitted;DNS:local, permitted;IP:10.0.0.0/255.0.0.0, permitted;IP:172.16.0.0/255.240.0.0, permitted;IP:192.168.0.0/255.255.0.0' \
    >"${work}/ca.cnf" || rc=1
  ((rc == 0)) && (umask 077 && ga_remote_run openssl ecparam -name prime256v1 -out "${work}/ec.param" \
    && ga_remote_run openssl req -x509 -newkey "ec:${work}/ec.param" -nodes -keyout "${work}/ca.key" \
      -out "${work}/ca.pem" -days "${GA_REMOTE_DAYS_CA}" -sha256 -config "${work}/ca.cnf") >/dev/null 2>&1 || rc=1
  ((rc == 0)) && mv -f -- "${work}/ca.key" "${dir}/ca.key" && mv -f -- "${work}/ca.pem" "${dir}/ca.pem" || rc=1
  _ga_remote_drop_work_dir "${work}"
  ((rc == 0)) && ga_remote_run tmutil addexclusion "${dir}" >/dev/null 2>&1 || rc=1
  return "${rc}"
}

# New leaf for the current names, signed by the CA, verified before it replaces the old one; on any failure
# the old leaf stays. Key content only ever moves file to file — never an argument or output.
ga_remote_issue_leaf() {
  local dir="$1" names work rc=0
  [[ -f "${dir}/ca.key" && -f "${dir}/ca.pem" ]] || return 1
  names="$(ga_remote_get_leaf_names)" || return 1
  work="$(_ga_remote_create_work_dir "${dir}")" || return 1
  _ga_remote_sign_leaf "${dir}" "${work}" "${names% *}" "${names#* }" \
    && ga_remote_is_leaf_for "${dir}" "${work}/leaf.pem" "${names% *}" "${names#* }" \
    && mv -f -- "${work}/leaf.key" "${dir}/leaf.key" && mv -f -- "${work}/leaf.pem" "${dir}/leaf.pem" || rc=1
  _ga_remote_drop_work_dir "${work}"
  return "${rc}"
}

_ga_remote_sign_leaf() {
  local dir="$1" work="$2" host="$3" address="$4"
  printf '%s\n' 'basicConstraints = critical, CA:FALSE' 'keyUsage = critical, digitalSignature' \
    'extendedKeyUsage = serverAuth' "subjectAltName = DNS:${host}, IP:${address}" \
    'authorityKeyIdentifier = keyid' >"${work}/leaf.ext" || return 1
  (umask 077 && ga_remote_run openssl ecparam -name prime256v1 -genkey -noout -out "${work}/leaf.key" \
    && ga_remote_run openssl req -new -key "${work}/leaf.key" -subj "/CN=${host}" -out "${work}/leaf.csr" \
    && ga_remote_run openssl x509 -req -in "${work}/leaf.csr" -CA "${dir}/ca.pem" -CAkey "${dir}/ca.key" \
      -CAserial "${work}/ca.srl" -CAcreateserial -days "${GA_REMOTE_DAYS_LEAF}" -sha256 \
      -extfile "${work}/leaf.ext" -out "${work}/leaf.pem") >/dev/null 2>&1
}

# The leaf chains to the CA and names exactly this host and address.
ga_remote_is_leaf_for() {
  local dir="$1" pem="$2" host="$3" address="$4" verdict text
  verdict="$(ga_remote_run openssl verify -CAfile "${dir}/ca.pem" "${pem}" 2>&1)" || return 1
  [[ "${verdict}" == *": OK" ]] || return 1
  text="$(ga_remote_run openssl x509 -in "${pem}" -noout -text 2>/dev/null)" || return 1
  [[ "${text}" == *"DNS:${host}, IP Address:${address}"* ]]
}

# Reissue due: the leaf is missing, expires within 30 days, or no longer names the current host and address.
ga_remote_is_leaf_due() {
  local dir="$1" names
  [[ -f "${dir}/leaf.pem" ]] || return 0
  ga_remote_run openssl x509 -checkend "${GA_REMOTE_REISSUE_AHEAD_SECONDS}" -noout -in "${dir}/leaf.pem" \
    >/dev/null 2>&1 || return 0
  names="$(ga_remote_get_leaf_names)" || return 1
  ! ga_remote_is_leaf_for "${dir}" "${dir}/leaf.pem" "${names% *}" "${names#* }"
}

# Permission bits in octal (perl: one form on BSD and GNU, where `stat` flags differ).
ga_remote_get_mode() {
  perl -e 'printf "%o\n", (stat $ARGV[0])[2] & 07777' -- "$1"
}

# Paths under the key dir that are not owner-only (dir 700, files 600), one per line.
ga_remote_get_loose_modes() {
  local dir="$1" path mode
  mode="$(ga_remote_get_mode "${dir}")"
  [[ "${mode}" == "700" ]] || printf '%s\n' "${dir}"
  for path in "${dir}"/*; do
    [[ -e "${path}" ]] || continue
    mode="$(ga_remote_get_mode "${path}")"
    [[ "${mode}" == "600" ]] || printf '%s\n' "${path}"
  done
}

# --- config (owner-only, atomic: temp file in the same dir, then rename) -----------------------------

# Set one [remote_access] key to an already-validated TOML literal; the table is appended when absent.
ga_remote_set_config() {
  local key="$1" value="$2" config tmp
  config="$(atrium_config_file)"
  [[ -f "${config}" ]] || return 1
  tmp="$(umask 077 && mktemp "$(dirname -- "${config}")/.config.toml.XXXXXX")" || return 1
  if KEY="${key}" VALUE="${value}" awk '
    function put() { if (in_table && !done) { print ENVIRON["KEY"] " = " ENVIRON["VALUE"]; done = 1 } }
    /^[[:space:]]*\[/ { h = $0; gsub(/[[:space:]]/, "", h); put(); in_table = (h == "[remote_access]"); seen = seen || in_table; print; next }
    in_table && $0 ~ "^[[:space:]]*" ENVIRON["KEY"] "[[:space:]]*=" { put(); next }
    { print }
    END { put(); if (!seen) { print ""; print "[remote_access]"; print ENVIRON["KEY"] " = " ENVIRON["VALUE"] } }
  ' "${config}" >"${tmp}"; then
    mv -f -- "${tmp}" "${config}"
  else
    _ga_remote_drop_work_dir "${tmp}"
    return 1
  fi
}

# Re-render monitor/.env from config.toml (its output holds env values → discarded); no restart.
ga_remote_render_env() {
  bash "$(dirname -- "${BASH_SOURCE[0]}")/../scripts/render-monitor-env.sh" >/dev/null
}

# The terminal channel's apply: render, then restart the monitor to pick it up.
ga_remote_apply_config() {
  ga_remote_render_env || return 1
  ga_remote_run launchctl kickstart -k "gui/${UID}/com.glass-atrium.monitor" >/dev/null
}

# --- the CLI channel: the monitor's loopback remote-cli routes ---------------------------------------

GA_REMOTE_CLI_HEADER='X-Glass-Atrium-Cli: remote-access'
GA_REMOTE_CLI_PATH='/api/remote/cli/devices'

# Loopback literal, no proxy, no curlrc, no redirect, bounded time; no Origin, Referer or Cookie is sent.
# Prints the body, a newline, then the HTTP status.
ga_remote_call_monitor() {
  local method="$1" path="$2" port
  port="$(atrium_monitor_port)" || return 1
  [[ "${port}" =~ ^[0-9]{1,5}$ ]] || return 1
  ga_remote_run curl -q -sS --noproxy '*' --proto '=http' --max-time 10 --max-redirs 0 \
    --max-filesize 1048576 -X "${method}" -H "${GA_REMOTE_CLI_HEADER}" -w '\n%{http_code}' \
    "http://127.0.0.1:${port}${path}"
}

# Revoke every device through the monitor; prints the revoked count only on the monitor's confirmation.
_ga_remote_revoke_all() {
  local reply
  reply="$(ga_remote_call_monitor POST "${GA_REMOTE_CLI_PATH}/revoke-all")" || return 1
  [[ "${reply##*$'\n'}" == "200" ]] || return 1
  printf '%s' "${reply%$'\n'*}" | jq -er '.revoked | select(type == "number")'
}

# --- subcommands -----------------------------------------------------------------------------------

ga_remote_main() {
  local sub="${1:-}"
  if (($# > 0)); then shift; fi
  case "${sub}" in
    on) ga_remote_cmd_on ;;
    off) ga_remote_cmd_off ;;
    list) ga_remote_cmd_list ;;
    revoke) ga_remote_cmd_revoke "${1:-}" ;;
    revoke-all) ga_remote_cmd_revoke_all ;;
    trust) ga_remote_cmd_trust ;;
    reissue) ga_remote_cmd_reissue ;;
    *)
      printf '%s\n' 'usage: glass-atrium remote on|off|list|revoke <id>|revoke-all|trust|reissue' \
        'Devices register only from the Mac'"'"'s monitor page; there is no CLI registration.' >&2
      return 2
      ;;
  esac
}

# Both ends of this shell a terminal: the one test for every command that asks the owner on the terminal.
ga_remote_is_terminal() { [[ -t 0 && -t 1 ]]; }

# <word> → 0 on an interactive terminal; otherwise the refusal naming <word> is printed and 1 returned.
ga_remote_require_terminal() {
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_remote_is_terminal; then return 0; fi
  printf "remote: '%s' needs an interactive terminal — refused, nothing changed\n" "$1" >&2
  return 1
}

# A typed confirmation word on an interactive terminal; there is no skip flag.
ga_remote_require_confirmation() {
  local word="$1" prompt="$2" answer
  # shellcheck disable=SC2310  # verdict branched on — the refusal is already printed
  ga_remote_require_terminal "${word}" || return 1
  printf '%s' "${prompt}"
  IFS= read -r answer || answer=""
  [[ "${answer}" == "${word}" ]] && return 0
  printf 'remote: not confirmed — nothing changed\n' >&2
  return 1
}

# <prompt> → 0 on a typed y or Y; an empty answer or a closed stdin is the default No (prompt on stderr)
ga_remote_is_answer_yes() {
  local reply=""
  printf '%s' "$1" >&2
  IFS= read -r reply || reply=""
  [[ "${reply}" == [yY] ]]
}

ga_remote_cmd_list() {
  local reply
  if ! reply="$(ga_remote_call_monitor GET "${GA_REMOTE_CLI_PATH}")" || [[ "${reply##*$'\n'}" != "200" ]]; then
    printf 'remote: the monitor did not list the devices\n' >&2
    return 5
  fi
  # labels are data → control characters stripped; only id, label, created, last seen are printed
  printf '%s' "${reply%$'\n'*}" | jq -r '.devices
    | (.[] | [.id, (.label | explode | map(select(. >= 32 and (. < 127 or . > 159))) | implode), .createdAt, (.lastSeenAt // "-")] | @tsv),
      "\(length) active device(s)"'
}

ga_remote_cmd_revoke() {
  local id="$1" reply status
  # same bound as the route's id pattern (admin-routes.ts → DEVICE_PARAMS_SCHEMA)
  if ! [[ "${id}" =~ ^[1-9][0-9]{0,17}$ ]]; then
    printf 'remote: revoke takes one device id (decimal digits)\n' >&2
    return 2
  fi
  reply="$(ga_remote_call_monitor DELETE "${GA_REMOTE_CLI_PATH}/${id}")" || status="none"
  status="${status:-${reply##*$'\n'}}"
  if [[ "${status}" == "200" ]] && printf '%s' "${reply%$'\n'*}" | jq -e '.revoked == 1' >/dev/null 2>&1; then
    printf 'remote: revoked device %s\n' "${id}"
  elif [[ "${status}" == "404" ]] && printf '%s' "${reply%$'\n'*}" | jq -e '.error == "device_not_found"' >/dev/null 2>&1; then
    printf 'remote: device %s not found (unknown or already revoked)\n' "${id}" >&2
    return 1
  else
    printf 'remote: the monitor did not confirm — device %s was NOT revoked\n' "${id}" >&2
    return 5
  fi
}

ga_remote_cmd_revoke_all() {
  local count
  if ! count="$(_ga_remote_revoke_all)"; then
    printf 'remote: the monitor did not confirm — devices were NOT revoked\n' >&2
    return 5
  fi
  printf 'remote: revoked %s device(s)\n' "${count}"
}

# off: revoke every device through the monitor, then write off and restart — the off write happens even when
# the revoke is not confirmed, and only the monitor's confirmation is reported as revoked.
ga_remote_cmd_off() {
  local count="" is_revoked=false
  if count="$(_ga_remote_revoke_all)"; then is_revoked=true; fi
  if ! ga_remote_set_config enabled false || ! ga_remote_apply_config; then
    printf 'remote: off was not applied (config.toml or the monitor restart failed)\n' >&2
    return 1
  fi
  if ! "${is_revoked}"; then
    printf 'remote: access off; devices were NOT revoked — the monitor did not confirm\n' >&2
    return 3
  fi
  printf 'remote: access off; revoked %s device(s)\n' "${count}"
}

ga_remote_cmd_on() {
  local count trusted
  ga_remote_require_confirmation on \
    "Turn on monitor access for registered devices on trusted Wi-Fi networks? Type 'on' to confirm: " || return 4
  ga_remote_enable || return
  if ! ga_remote_apply_config; then
    printf 'remote: on was not applied (the monitor restart failed)\n' >&2
    return 1
  fi
  count="$(ga_remote_cmd_list 2>/dev/null)" || count=""
  count="${count##*$'\n'}"
  printf 'remote: access on; %s\n' "${count:-active devices unknown — the monitor is not answering yet}"
  trusted="$(atrium_toml_get "[remote_access]" "trusted_networks")"
  [[ -n "${trusted}" ]] \
    || printf "remote: no trusted network yet — run 'glass-atrium remote trust' on the Wi-Fi to open on\n"
}

# Keys, the on access state, the default port and enabled = true in config.toml; no restart (the caller owns it).
ga_remote_enable() {
  local dir port
  dir="$(ga_remote_get_key_dir)"
  if ! ga_remote_create_ca "${dir}" || { ga_remote_is_leaf_due "${dir}" && ! ga_remote_issue_leaf "${dir}"; }; then
    printf 'remote: the certificates could not be created — nothing changed\n' >&2
    return "${GA_REMOTE_KEYS_NOT_CREATED}"
  fi
  port="$(atrium_toml_get "[remote_access]" "port")"
  if { [[ -z "${port}" ]] && ! ga_remote_set_config port "${GA_REMOTE_PORT_DEFAULT}"; } \
    || ! ga_remote_set_config enabled true; then
    printf 'remote: config.toml could not be written — access stays off\n' >&2
    return 1
  fi
  # last: a device's off outlives monitor restarts and holds over enabled = true until this on replaces it
  if ! _ga_remote_set_access_on "${dir}"; then
    printf 'remote: the access state could not be written — access stays off\n' >&2
    return 1
  fi
}

# access-state = on, owner-only, by temp file and rename in the same dir → a reader never sees a partial file.
_ga_remote_set_access_on() {
  local tmp
  tmp="$(umask 077 && mktemp "$1/.access-state.XXXXXX")" || return 1
  if (printf 'on\n' >"${tmp}"); then
    mv -f -- "${tmp}" "$1/access-state"
  else
    _ga_remote_drop_work_dir "${tmp}"
    return 1
  fi
}

ga_remote_cmd_trust() {
  local rc=0
  _ga_remote_trust_on_terminal || rc=$?
  ((rc == GA_REMOTE_ALREADY_TRUSTED)) && return 0
  ((rc == 0)) || return "${rc}"
  if ! ga_remote_apply_config; then
    printf 'remote: trust was not applied (the monitor restart failed)\n' >&2
    return 1
  fi
  printf 'remote: network trusted\n'
}

# The current network's identity; unreadable → the refusal is printed and GA_REMOTE_NETWORK_UNREADABLE returned.
ga_remote_get_trust_identity() {
  # shellcheck disable=SC2310  # verdict branched on — unreadable is a refusal, never an abort
  if ga_remote_get_network_identity; then return 0; fi
  printf 'remote: network identity unreadable (no default gateway, a public gateway, or no gateway hardware address) — nothing written\n' >&2
  return "${GA_REMOTE_NETWORK_UNREADABLE}"
}

# Terminal trust (CLI and install): the identity and what trusting it means, the typed word, then the write step.
_ga_remote_trust_on_terminal() {
  local identity gateway
  # the terminal first → a refusal reads no host tool, so it is the same on every host
  # shellcheck disable=SC2310  # verdict branched on — the refusal is already printed
  ga_remote_require_terminal trust || return 4
  identity="$(ga_remote_get_trust_identity)" || return
  gateway="${identity#* }"
  gateway="${gateway% *}"
  printf 'interface: %s\ngateway: %s\ngateway hardware address: %s\n' "${identity%% *}" "${gateway}" "${identity##* }"
  printf '%s\n' 'This is an accident guard against opening on another Wi-Fi, not authentication.'
  ga_remote_require_confirmation trust "Trust this network? Type 'trust' to confirm: " || return 4
  ga_remote_trust_network "${identity}"
}

# Write step shared by the terminal and the Mac page: append the network an identity read names to the trusted
# list; no confirmation, no restart (the callers own both). Returns GA_REMOTE_ALREADY_TRUSTED when the list
# already holds it (nothing written).
ga_remote_trust_network() {
  local identity="$1" entry current list
  entry="${identity#* }"
  entry="${entry% *}@${identity##* }"
  if ! ga_remote_is_trusted_entry "${entry}"; then
    printf 'remote: not a network identity — nothing written\n' >&2
    return "${GA_REMOTE_NETWORK_UNREADABLE}"
  fi
  current="$(atrium_toml_get "[remote_access]" "trusted_networks")"
  if ! list="$(ga_remote_get_trusted_list "${current}")"; then
    printf 'remote: config.toml [remote_access].trusted_networks is malformed — nothing written\n' >&2
    return "${GA_REMOTE_CONFIG_MALFORMED}"
  fi
  if [[ ",${list}," == *",${entry},"* ]]; then
    printf 'remote: this network is already trusted\n'
    return "${GA_REMOTE_ALREADY_TRUSTED}"
  fi
  if ! ga_remote_set_config trusted_networks "\"${list:+${list},}${entry}\""; then
    printf 'remote: config.toml could not be written — nothing trusted\n' >&2
    return 1
  fi
}

ga_remote_cmd_reissue() {
  local dir
  dir="$(ga_remote_get_key_dir)"
  if [[ ! -f "${dir}/ca.key" ]]; then
    printf "remote: no local CA — run 'glass-atrium remote on' first\n" >&2
    return "${GA_REMOTE_KEYS_NOT_CREATED}"
  fi
  if ! ga_remote_issue_leaf "${dir}"; then
    printf 'remote: the leaf was not reissued — the current leaf stays\n' >&2
    return "${GA_REMOTE_KEYS_NOT_CREATED}"
  fi
  printf 'remote: leaf reissued; the monitor serves it from its next network check\n'
}

# --- install lifecycle (lib/ga-core.sh → run_install · run_uninstall · lib/ga-doctor.sh → run_doctor) ---

# The screen spec's install lines (X-1 on, X-2 off): they point to the monitor page and name no command or path.
GA_REMOTE_INSTALL_ON_LINE='Remote access is on. To connect a device, open the monitor and choose Remote access.'
GA_REMOTE_INSTALL_OFF_LINE='Remote access is off. To turn it on later, open the monitor and choose Remote access.'

# Installer opt-in, default No: only a yes typed on a terminal turns access on, and trust takes its own typed
# word; no restart here (the install's own later steps render the env and start the monitor).
ga_remote_install_opt_in() {
  local enabled
  enabled="$(atrium_toml_get "[remote_access]" "enabled")" || enabled=""
  if [[ "${enabled}" == "true" ]]; then
    printf '%s\n' "${GA_REMOTE_INSTALL_ON_LINE}" >&2
    return 0
  fi
  # shellcheck disable=SC2310  # pure predicates — the typed answer is the branch
  if ! ga_remote_is_terminal \
    || ! ga_remote_is_answer_yes 'Open the monitor to your own registered devices on a trusted Wi-Fi (HTTPS, local CA)? [y/N]: '; then
    printf '%s\n' "${GA_REMOTE_INSTALL_OFF_LINE}" >&2
    return 0
  fi
  ga_remote_enable || return
  # a refused or declined trust prints its own line; the page shows the network as not trusted and offers it
  # shellcheck disable=SC2310  # verdict ignored — access stays on, untrusted, either way
  _ga_remote_trust_on_terminal >&2 || true
  printf '%s\n' "${GA_REMOTE_INSTALL_ON_LINE}" >&2
}

# Uninstall: the device rows with their subscriptions (before the pre-drop backup copies them), both key dirs,
# access off, and the owner's per-device step. Never fails the uninstall.
ga_remote_uninstall() {
  local dir push_dir enabled
  dir="$(ga_remote_get_key_dir)"
  push_dir="${dir%/*}/web-push" # monitor/src/server/queue/push-key.ts → PUSH_KEY.DIR
  if "${DRY_RUN:-false}"; then
    printf 'dry-run: remote access keys (%s), notification key (%s) and device rows left in place\n' "${dir}" "${push_dir}" >&2
    return 0
  fi
  if ! psql -h "${PG_SOCKET:-}" -d "${DB_NAME:-glass_atrium}" -v ON_ERROR_STOP=1 -qtA >/dev/null 2>&1 \
    <<<'DELETE FROM monitor.remote_devices;'; then
    printf 'uninstall: remote access device rows were not deleted (database unreachable or table absent)\n' >&2
  fi
  _ga_remote_drop_key_dir "${dir}" 'remote access key folder'
  _ga_remote_drop_key_dir "${push_dir}" 'notification key folder'
  enabled="$(atrium_toml_get "[remote_access]" "enabled")" || enabled=""
  if [[ "${enabled}" == "true" ]]; then
    ga_remote_set_config enabled false || printf 'uninstall: [remote_access].enabled could not be set to false\n' >&2
  fi
  printf '%s\n' 'uninstall: on each device that trusted it, remove the' \
    '  Glass Atrium Local CA (iPhone/iPad: Settings → General → VPN & Device Management; Android:' \
    '  Settings → Security → Encryption & credentials → User credentials).' >&2
}

# One key dir of the uninstall: gone, or named as still there. A linked dir or file loses its link, never what it
# leads to → each link gone is named with its target, which nothing else records.
_ga_remote_drop_key_dir() {
  local dir="$1" name="$2" links link target
  [[ -e "${dir}" || -L "${dir}" ]] || return 0
  links="$(_ga_remote_get_link_rows "${dir}")"
  # shellcheck disable=SC2310  # the dir still being there is the verdict, whatever kept it
  _ga_remote_drop_work_dir "${dir}" || true
  if [[ -e "${dir}" || -L "${dir}" ]]; then
    printf 'uninstall: warn: could not remove the %s (%s) — remove it by hand\n' "${name}" "${dir}" >&2
  elif [[ "${links}" != "${dir}"$'\x1f'* ]]; then
    printf 'uninstall: removed the %s (%s)\n' "${name}" "${dir}" >&2
  fi
  while IFS=$'\x1f' read -r link target; do
    [[ -z "${link}" || -L "${link}" ]] \
      || printf 'uninstall: warn: %s: only the link %s was removed, not what it led to (%s) — if a key is still there, remove it by hand\n' "${name}" "${link}" "${target}" >&2
  done <<<"${links}"
}

# "<link>\x1f<target>" per link at or below a dir; none followed, no file opened.
_ga_remote_get_link_rows() {
  local links link target
  links="$(find "$1" -type l)" || true # a dir it cannot read cannot be deleted either, and is named as such
  while IFS= read -r link; do
    [[ -n "${link}" ]] || continue
    target="$(readlink "${link}")" || target=""
    printf '%s\x1f%s\n' "${link}" "${target}"
  done <<<"${links}"
}

# Doctor rows, one "<ok|warn|FAIL>|<text>" per line; reads only, never repairs.
ga_remote_get_doctor_rows() {
  local dir enabled port listen
  enabled="$(atrium_toml_get "[remote_access]" "enabled")" || enabled=""
  port="$(atrium_toml_get "[remote_access]" "port")" || port=""
  listen="$(_ga_remote_get_listen_names "${port:-${GA_REMOTE_PORT_DEFAULT}}")"
  if [[ "${enabled}" != "true" ]]; then
    if [[ -n "${listen}" ]]; then
      printf 'FAIL|remote access off but a listener is open on %s — restart the monitor\n' "${listen}"
    else
      printf 'ok|remote access off — the monitor listens on loopback only\n'
    fi
    return 0
  fi
  dir="$(ga_remote_get_key_dir)"
  if [[ ! -f "${dir}/ca.pem" || ! -f "${dir}/leaf.pem" || ! -f "${dir}/leaf.key" ]]; then
    printf "FAIL|remote access on but its certificates are missing (%s) — run 'glass-atrium remote reissue'\n" "${dir}"
    return 0
  fi
  _ga_remote_get_key_rows "${dir}"
  _ga_remote_get_leaf_rows "${dir}"
  _ga_remote_get_network_rows "${dir}" "${listen}"
  _ga_remote_get_firewall_row
}

# Addresses listening on the TCP port, space-joined ("*:<port>" = all interfaces); empty when none.
_ga_remote_get_listen_names() {
  local out
  out="$(ga_remote_run lsof -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null)" || out=""
  printf '%s\n' "${out}" | awk 'NR > 1 && $9 != "" { print $9 }' | sort -u | paste -sd ' ' -
}

# Leaf names the current Wi-Fi address; the listener is open only on a trusted network, bound to that address.
_ga_remote_get_network_rows() {
  local dir="$1" listen="$2" names address identity entry trusted
  names="$(ga_remote_get_leaf_names 2>/dev/null)" || names=""
  address="${names#* }"
  if [[ -n "${names}" ]] && ga_remote_is_leaf_for "${dir}" "${dir}/leaf.pem" "${names% *}" "${address}"; then
    printf 'ok|remote access certificate names the current Wi-Fi address %s\n' "${address}"
  else
    printf "warn|remote access certificate does not name the current Wi-Fi address %s — run 'glass-atrium remote reissue'\n" "${address:-(unreadable)}"
  fi
  identity="$(ga_remote_get_network_identity 2>/dev/null)" || identity=""
  entry="${identity#* }"
  entry="${entry% *}@${identity##* }"
  trusted="$(atrium_toml_get "[remote_access]" "trusted_networks")" || trusted=""
  if [[ -z "${identity}" || ",${trusted//[[:space:]]/}," != *",${entry},"* ]]; then
    _ga_remote_print_untrusted_row "${listen}"
  elif [[ "${listen}" == *"*:"* ]]; then
    printf 'FAIL|remote listener bound to all interfaces (%s) — restart the monitor\n' "${listen}"
  elif [[ -n "${names}" && "${listen}" == "${address}:"* && "${listen}" != *" "* ]]; then
    printf 'ok|remote listener bound to the Wi-Fi address only (%s)\n' "${listen}"
  else
    printf 'warn|trusted network but the remote listener is not on %s (%s) — check the monitor log\n' "${address:-the Wi-Fi address}" "${listen:-closed}"
  fi
}

_ga_remote_print_untrusted_row() {
  if [[ -n "$1" ]]; then
    printf 'FAIL|current network not trusted but a remote listener is open on %s — restart the monitor\n' "$1"
  else
    printf 'ok|current network not trusted — remote listener closed\n'
  fi
}

# Read only: the doctor reports the macOS application firewall and never changes it.
_ga_remote_get_firewall_row() {
  local state
  state="$(ga_remote_run socketfilterfw --getglobalstate 2>/dev/null)" || state=""
  if [[ "${state}" == *"enabled"* ]]; then
    printf 'ok|macOS firewall on\n'
  else
    printf 'warn|macOS firewall off or unreadable — System Settings → Network → Firewall\n'
  fi
}

_ga_remote_get_key_rows() {
  local dir="$1" loose excluded
  loose="$(ga_remote_get_loose_modes "${dir}")" || loose="${dir}"
  loose="${loose//$'\n'/ }"
  if [[ -n "${loose}" ]]; then
    printf 'FAIL|remote access key files not owner-only: %s— chmod 700 the dir, 600 each file\n' "${loose}"
  else
    printf 'ok|remote access key files owner-only\n'
  fi
  excluded="$(ga_remote_run tmutil isexcluded "${dir}" 2>/dev/null)" || excluded=""
  if [[ "${excluded}" == *"[Excluded]"* ]]; then
    printf 'ok|remote access key dir excluded from Time Machine\n'
  else
    printf "warn|remote access key dir not excluded from Time Machine — run 'tmutil addexclusion %s'\n" "${dir}"
  fi
}

_ga_remote_get_leaf_rows() {
  local dir="$1" host text
  host="$(ga_remote_run scutil --get LocalHostName 2>/dev/null)" || host=""
  host="$(printf '%s' "${host}" | tr '[:upper:]' '[:lower:]')"
  text="$(ga_remote_run openssl x509 -in "${dir}/leaf.pem" -noout -text 2>/dev/null)" || text=""
  if [[ -n "${host}" && "${text}" == *"DNS:${host}.local"* ]]; then
    printf 'ok|remote access certificate names %s.local\n' "${host}"
  else
    printf "warn|remote access certificate does not name this Mac's local host name (%s.local) — run 'glass-atrium remote reissue'\n" "${host}"
  fi
  if ga_remote_run openssl x509 -checkend "${GA_REMOTE_REISSUE_AHEAD_SECONDS}" -noout -in "${dir}/leaf.pem" >/dev/null 2>&1; then
    printf 'ok|remote access certificate valid beyond %s days\n' "$((GA_REMOTE_REISSUE_AHEAD_SECONDS / 86400))"
  else
    printf "warn|remote access certificate expires within %s days — run 'glass-atrium remote reissue'\n" "$((GA_REMOTE_REISSUE_AHEAD_SECONDS / 86400))"
  fi
}
