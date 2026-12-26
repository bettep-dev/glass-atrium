#!/usr/bin/env bats
# render-monitor-env.sh suite. Two contracts:
#   1. Upsert line-boundary hardening — a monitor/.env whose last line lacks a
#      trailing newline must not swallow an appended key onto that line (dotenv
#      loses BOTH keys); the S-1 cases pin metachar-safe in-place rewrites.
#   2. ATRIUM_TIMEZONE resolution — the rendered value is the RESOLVED
#      [meta].timezone: a 'auto' default (or an absent key) must become a
#      CONCRETE host IANA name via the shared atrium_resolve_timezone helper
#      (the literal 'auto' must never reach the .env), while an explicit IANA
#      value round-trips verbatim. Host detection is injected (readlink shadow)
#      so the auto/host path never depends on the runner's ambient tz.
#
# Hermetic: sandbox GA_ROOT + minimal config.toml.
# Run via: bats scripts/test/render-monitor-env.bats

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
RENDER_SH="${GA}/scripts/render-monitor-env.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

# Injected host zone for the auto-resolution cascade — deliberately != this
# repo's real host (Asia/Seoul) so a passing auto/host test proves the injection
# works, not that it coincidentally matched the ambient tz.
HOST_TZ="America/New_York"

setup() {
  [[ -f "${RENDER_SH}" ]] || skip "script not found: ${RENDER_SH}"
  SANDBOX="$(mktemp -d -t ga-renderenv-bats.XXXXXX)"
  STUB_BIN="${SANDBOX}/bin"
  mkdir -p "${SANDBOX}/monitor/data/documents"
  stub_host_tz "${HOST_TZ}"
  write_config "auto"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# Write a minimal config.toml into the sandbox.
# Args: $1 = [meta].timezone value ('' → omit the key entirely) ·
#       $2 = monitor_docs_html_root (default: the standard sandbox docs dir) ·
#       $3 = [daemon.autoagent-cycle].time      (default 04:30) ·
#       $4 = [daemon.wiki-compile].time         (default 04:50 — the corrected value) ·
#       $5 = retired [daemon.daemon-daily-restart].time (default '__ABSENT__' → no stanza).
# The active schedule defaults mirror config.toml.example so the tz/upsert tests
# render cleanly (the script loud-fails without both active [daemon.*].time keys).
# A schedule arg of the literal sentinel '__OMIT__' drops that section's `time`
# line (section header kept) to drive the missing-key loud-fail; any other value
# (incl. a malformed one like '0430' or '25:00') is written verbatim to exercise
# the malformed-time loud-fail.
write_config() {
  local tz="$1" docs="${2:-${SANDBOX}/monitor/data/documents}"
  local autoagent="${3:-04:30}" wiki="${4:-04:50}" retired_daily="${5:-__ABSENT__}"
  {
    printf '[ports]\nmonitor = 17842\n\n[paths]\nmonitor_docs_html_root = "%s"\n' "${docs}"
    if [[ -n "${tz}" ]]; then
      printf '\n[meta]\ntimezone = "%s"\n' "${tz}"
    fi
    emit_daemon_section "daemon.autoagent-cycle" "${autoagent}"
    emit_daemon_section "daemon.wiki-compile" "${wiki}"
    if [[ "${retired_daily}" != "__ABSENT__" ]]; then
      emit_daemon_section "daemon.daemon-daily-restart" "${retired_daily}"
    fi
  } >"${SANDBOX}/config.toml"
}

# Emit a [<header>] daemon block with a quoted `time` line, unless the value is
# the '__OMIT__' sentinel (header kept, `time` line dropped → missing-key path).
# Args: $1 = section header body (no brackets) · $2 = time value | '__OMIT__'.
emit_daemon_section() {
  local header="$1" sched_time="$2"
  printf '\n[%s]\n' "${header}"
  [[ "${sched_time}" == "__OMIT__" ]] || printf 'time = "%s"\n' "${sched_time}"
}

# Deterministic host-tz injection. The auto-resolution cascade's TZ-immune
# primary (lib/atrium-config.sh atrium_get_host_timezone) reads the
# /etc/localtime symlink target; shadow `readlink` so it resolves to a FIXED
# IANA zone regardless of the runner host. Non-/etc/localtime reads fall through
# to the real readlink (so the script's other readlink callers are untouched).
stub_host_tz() {
  local zone="$1"
  mkdir -p "${STUB_BIN}"
  cat >"${STUB_BIN}/readlink" <<STUB
#!/usr/bin/env bash
if [[ "\$1" == "/etc/localtime" ]]; then
  printf '/var/db/timezone/zoneinfo/${zone}\n'
  exit 0
fi
exec /usr/bin/readlink "\$@"
STUB
  chmod +x "${STUB_BIN}/readlink"
}

run_render() {
  run env -u ATRIUM_CONFIG_TOML -u GA_DATA_ROOT GA_ROOT="${SANDBOX}" PATH="${STUB_BIN}:${PATH}" bash "${RENDER_SH}"
}

@test "append onto a newline-less .env keeps each key on its own line" {
  printf 'SHADOW_DATABASE_URL=postgresql:///glass_atrium_shadow?host=/tmp' >"${SANDBOX}/monitor/.env"
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  grep -q '^ATRIUM_MONITOR_PORT=17842$' "${SANDBOX}/monitor/.env"
  grep -q '^SHADOW_DATABASE_URL=postgresql:///glass_atrium_shadow?host=/tmp$' "${SANDBOX}/monitor/.env"
}

@test "fresh .env (absent) renders all three keys on own lines" {
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  grep -q '^ATRIUM_MONITOR_PORT=17842$' "${SANDBOX}/monitor/.env"
  grep -q "^CLAUDED_DOCS_HTML_ROOT=${SANDBOX}/monitor/data/documents$" "${SANDBOX}/monitor/.env"
  # tz key present + a CONCRETE resolved zone (the injected host), never 'auto'.
  grep -q "^ATRIUM_TIMEZONE=${HOST_TZ}$" "${SANDBOX}/monitor/.env"
  ! grep -q '^ATRIUM_TIMEZONE=auto$' "${SANDBOX}/monitor/.env"
}

@test "re-run upserts in place (idempotent, no duplicate keys)" {
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(grep -c '^ATRIUM_MONITOR_PORT=' "${SANDBOX}/monitor/.env")" -eq 1 ]]
}

@test "an in-place rewrite lands by rename and leaves no temp copy of .env behind" {
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  local tmpdir="${SANDBOX}/tmpdir"
  mkdir -p "${tmpdir}"
  run env -u ATRIUM_CONFIG_TOML GA_ROOT="${SANDBOX}" TMPDIR="${tmpdir}" PATH="${STUB_BIN}:${PATH}" bash "${RENDER_SH}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ -z "$(ls -A "${tmpdir}")" ]] || { ls -la "${tmpdir}"; return 1; }
  [[ "$(find "${SANDBOX}/monitor" -maxdepth 1 -name '.env.*' | wc -l)" -eq 0 ]] || return 1
  [[ "$(grep -c '^ATRIUM_MONITOR_PORT=17842$' "${SANDBOX}/monitor/.env")" -eq 1 ]]
}

@test "a failed rewrite keeps the old .env whole, removes its temp file and exits 19" {
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  cp "${SANDBOX}/monitor/.env" "${SANDBOX}/env.before"
  mkdir -p "${STUB_BIN}"
  printf '#!/usr/bin/env bash\nexit 1\n' >"${STUB_BIN}/mv"
  chmod +x "${STUB_BIN}/mv"
  run_render
  [[ "${status}" -eq 19 ]] || { echo "status=${status} ${output}"; return 1; }
  cmp -s "${SANDBOX}/env.before" "${SANDBOX}/monitor/.env"
  [[ "$(find "${SANDBOX}/monitor" -maxdepth 1 -name '.env.*' | wc -l)" -eq 0 ]]
}

# ---------------------------------------------------------------------------
# ATRIUM_TIMEZONE resolution (atrium_resolve_timezone wiring)
# ---------------------------------------------------------------------------

@test "'auto' default resolves to a concrete host IANA name (literal 'auto' never rendered)" {
  # setup() wrote timezone='auto' + injected host=${HOST_TZ}.
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  grep -q "^ATRIUM_TIMEZONE=${HOST_TZ}$" "${SANDBOX}/monitor/.env"
  ! grep -q '^ATRIUM_TIMEZONE=auto$' "${SANDBOX}/monitor/.env"
}

@test "absent [meta].timezone defaults to auto → resolves to the host IANA name" {
  write_config "" # omit the [meta].timezone key entirely
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  grep -q "^ATRIUM_TIMEZONE=${HOST_TZ}$" "${SANDBOX}/monitor/.env"
  ! grep -q '^ATRIUM_TIMEZONE=auto$' "${SANDBOX}/monitor/.env"
}

@test "explicit IANA [meta].timezone round-trips verbatim (host stub does not override)" {
  # Injected host is ${HOST_TZ}; an explicit, DIFFERENT zone must win unchanged.
  write_config "Europe/Berlin"
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  grep -q '^ATRIUM_TIMEZONE=Europe/Berlin$' "${SANDBOX}/monitor/.env"
}

# S-1 (sed replacement-metachar injection): a docs-root path containing `&` (a
# legal macOS path char) was placed verbatim into a sed replacement string, where
# `&` is the whole-match backreference — corrupting/duplicating the line on the
# update-in-place branch. The fix uses an awk literal -v variable. Drive the
# update branch by pre-seeding the key.
@test "update-in-place with '&' in docs path renders the exact path (S-1)" {
  local docs="${SANDBOX}/a&b/documents"
  mkdir -p "${docs}"
  write_config "auto" "${docs}"
  # Pre-seed the key so render hits the update-in-place (awk) branch.
  printf 'CLAUDED_DOCS_HTML_ROOT=/stale/path\n' >"${SANDBOX}/monitor/.env"
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  # Exact-line match: no `&` expansion, no duplication.
  grep -qxF "CLAUDED_DOCS_HTML_ROOT=${docs}" "${SANDBOX}/monitor/.env"
  [[ "$(grep -c '^CLAUDED_DOCS_HTML_ROOT=' "${SANDBOX}/monitor/.env")" -eq 1 ]]
}

@test "update-in-place with backslash in docs path renders the exact path (S-1)" {
  local docs="${SANDBOX}/a\\b/documents"
  mkdir -p "${docs}"
  write_config "auto" "${docs}"
  printf 'CLAUDED_DOCS_HTML_ROOT=/stale/path\n' >"${SANDBOX}/monitor/.env"
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  grep -qxF "CLAUDED_DOCS_HTML_ROOT=${docs}" "${SANDBOX}/monitor/.env"
  [[ "$(grep -c '^CLAUDED_DOCS_HTML_ROOT=' "${SANDBOX}/monitor/.env")" -eq 1 ]]
}

# ---------------------------------------------------------------------------
# T4 — ATRIUM_SCHEDULE_* rendering ([daemon.*].time → two flat .env scalars)
#
# The shell owns the config-job-name → monitor-logical-env-key transform
# (autoagent-cycle→_AUTOAGENT, wiki-compile→_WIKI). Both active [daemon.*].time
# keys are read + validated BEFORE any upsert, so a missing/malformed time
# loud-fails non-zero with ZERO partial keys. The retired daemon-daily-restart
# stanza, still present in existing installs' config.toml, is never read.
# ---------------------------------------------------------------------------

@test "fresh render writes both active ATRIUM_SCHEDULE_* keys from the config times" {
  # Distinctive non-default times prove the values are read from config, not
  # hardcoded in the script.
  write_config "auto" "" "01:05" "12:45"
  run_render
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  grep -q '^ATRIUM_SCHEDULE_AUTOAGENT=01:05$' "${SANDBOX}/monitor/.env"
  grep -q '^ATRIUM_SCHEDULE_WIKI=12:45$' "${SANDBOX}/monitor/.env"
}

@test "a retired [daemon.daemon-daily-restart] stanza neither gates the render nor reaches .env" {
  # Rows: label|retired stanza time arg (__ABSENT__ → no stanza, __OMIT__ → no time line).
  local rows=(
    "stanza absent|__ABSENT__"
    "stanza without a time line|__OMIT__"
    "stanza with a valid time|05:30"
    "stanza with an out-of-range time|25:00"
  )
  local row label retired_time env_file="${SANDBOX}/monitor/.env"
  for row in "${rows[@]}"; do
    label="${row%%|*}"
    retired_time="${row#*|}"
    : >"${env_file}"
    write_config "auto" "" "04:30" "04:50" "${retired_time}"
    run_render
    [[ "${status}" -eq 0 ]] || {
      echo "${label}: status ${status}: ${output}"
      return 1
    }
    grep -q '^ATRIUM_SCHEDULE_AUTOAGENT=04:30$' "${env_file}" || {
      echo "${label}: active autoagent key missing"
      return 1
    }
    ! grep -q '^ATRIUM_SCHEDULE_DAILY_RESTART=' "${env_file}" || {
      echo "${label}: retired daily-restart key rendered"
      return 1
    }
  done
}

@test "missing [daemon.wiki-compile].time → non-zero exit, no .env (no partial keys)" {
  write_config "auto" "" "04:30" "__OMIT__"
  run_render
  [[ "${status}" -ne 0 && "${output}" == *"wiki-compile"* ]] || {
    echo "status ${status}: ${output}"
    return 1
  }
  # Loud-fail fires before ANY upsert → .env is never created (zero partial keys,
  # not even the non-schedule port/html-root/tz keys).
  [[ ! -f "${SANDBOX}/monitor/.env" ]]
}

@test "malformed [daemon.autoagent-cycle].time (no colon) → non-zero exit, no .env" {
  write_config "auto" "" "0430" "04:50"
  run_render
  [[ "${status}" -ne 0 && "${output}" == *"autoagent-cycle"* ]] || {
    echo "status ${status}: ${output}"
    return 1
  }
  [[ ! -f "${SANDBOX}/monitor/.env" ]]
}

@test "out-of-range [daemon.wiki-compile].time (hour 25) → non-zero exit, no .env" {
  write_config "auto" "" "04:30" "25:00"
  run_render
  [[ "${status}" -ne 0 && "${output}" == *"wiki-compile"*"out of range"* ]] || {
    echo "status ${status}: ${output}"
    return 1
  }
  [[ ! -f "${SANDBOX}/monitor/.env" ]]
}

# ---------------------------------------------------------------------------
# T5 — config.toml.example template-drift guard
#
# Reuse the production parser (atrium_toml_get) against the REAL example so a
# future template edit that drops an active [daemon.*].time key fails this guard.
# render-monitor-env.sh loud-fails without these keys, so a fresh install must
# ship them — this pins fresh-install render readiness.
# ---------------------------------------------------------------------------

# Read a [daemon.<job>].time from the real config.toml.example via the shared lib.
# Args: $1 = table header literal (e.g. "[daemon.wiki-compile]").
example_time() {
  run env ATRIUM_CONFIG_TOML="${GA}/config.toml.example" bash -c '
    source "$1"
    atrium_toml_get "$2" time
  ' _ "${GA}/scripts/lib/atrium-config.sh" "$1"
}

@test "config.toml.example carries an HH:MM time for both active [daemon.*] jobs (wiki = 04:50)" {
  local section
  for section in "[daemon.autoagent-cycle]" "[daemon.wiki-compile]"; do
    example_time "${section}"
    [[ "${status}" -eq 0 ]] || {
      echo "no ${section}.time in config.toml.example (status=${status})"
      return 1
    }
    [[ "${output}" =~ ^[0-9]{1,2}:[0-9]{2}$ ]] || {
      echo "malformed ${section}.time='${output}'"
      return 1
    }
  done
  # The 04:30→04:50 wiki-compile correction is pinned in the template NOWHERE else
  # (the monitor's 04:50 is its own hardcoded dev fallback, not this SoT).
  example_time "[daemon.wiki-compile]"
  [[ "${output}" == "04:50" ]]
}

@test "teardown succeeds silently when setup skipped before creating the temp dir" {
  local saved="${SANDBOX}"
  unset SANDBOX
  run teardown
  SANDBOX="${saved}"
  [[ "${status}" -eq 0 ]] || {
    echo "teardown without a temp dir failed (status ${status}): ${output}" >&2
    return 1
  }
  [[ -z "${output}" ]] || {
    echo "teardown without a temp dir wrote: ${output}" >&2
    return 1
  }
}

# ---------------------------------------------------------------------------
# ATRIUM_REMOTE_* ← [remote_access] — every key on every render, off unless exactly on
# ---------------------------------------------------------------------------

# Append a [remote_access] table to the sandbox config. Args: the table's body lines.
write_remote_table() {
  {
    printf '\n[remote_access]\n'
    printf '%s\n' "$@"
  } >>"${SANDBOX}/config.toml"
}

remote_env_line() {
  grep -E "^$1=" "${SANDBOX}/monitor/.env" || true
}

@test "remote keys render on only for enabled = true with a valid port, and off for every other table" {
  local rows=(
    'absent table|__NONE__|off||'
    'enabled with port and two networks|enabled = true;port = 16146;trusted_networks = "192.168.0.1@0a:1b:2c:3d:4e:5f, 10.0.0.1@aa:bb:cc:dd:ee:ff"|on|16146|192.168.0.1@0a:1b:2c:3d:4e:5f,10.0.0.1@aa:bb:cc:dd:ee:ff'
    'enabled false|enabled = false;port = 16146|off|16146|'
    'enabled as a near-miss string|enabled = "yes";port = 16146|off|16146|'
    'enabled without a port|enabled = true|off||'
  )
  local row name body access port trusted line
  for row in "${rows[@]}"; do
    IFS='|' read -r name body access port trusted <<<"${row}"
    write_config "auto"
    if [[ "${body}" != "__NONE__" ]]; then
      IFS=';' read -r -a lines <<<"${body}"
      write_remote_table "${lines[@]}"
    fi
    run_render
    [[ "${status}" -eq 0 ]] || { echo "${name}: ${output}"; return 1; }
    line="$(remote_env_line ATRIUM_REMOTE_ACCESS)"
    [[ "${line}" == "ATRIUM_REMOTE_ACCESS=${access}" ]] || { echo "${name}: ${line}"; return 1; }
    line="$(remote_env_line ATRIUM_REMOTE_PORT)"
    [[ "${line}" == "ATRIUM_REMOTE_PORT=${port}" ]] || { echo "${name}: ${line}"; return 1; }
    line="$(remote_env_line ATRIUM_REMOTE_TRUSTED_NETWORKS)"
    [[ "${line}" == "ATRIUM_REMOTE_TRUSTED_NETWORKS=${trusted}" ]] || { echo "${name}: ${line}"; return 1; }
  done
}

@test "removing the [remote_access] table after it was on renders the feature off" {
  write_remote_table 'enabled = true' 'port = 16146'
  run_render
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  grep -q '^ATRIUM_REMOTE_ACCESS=on$' "${SANDBOX}/monitor/.env"
  write_config "auto"
  run_render
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  grep -q '^ATRIUM_REMOTE_ACCESS=off$' "${SANDBOX}/monitor/.env"
}

@test "an invalid remote port or trusted entry fails the render and writes no key" {
  local rows=(
    'port below 1024|port = 80'
    'port equal to the monitor port|port = 17842'
    'port not a number|port = "16146a"'
    'public gateway|trusted_networks = "8.8.8.8@aa:bb:cc:dd:ee:ff"'
    'short hardware address|trusted_networks = "192.168.0.1@aa:bb:cc:dd:ee"'
    'unpadded hardware address|trusted_networks = "192.168.0.1@a:bb:cc:dd:ee:ff"'
    'octet out of range|trusted_networks = "192.168.0.256@aa:bb:cc:dd:ee:ff"'
  )
  local row name body env_file="${SANDBOX}/monitor/.env"
  for row in "${rows[@]}"; do
    IFS='|' read -r name body <<<"${row}"
    write_config "auto"
    write_remote_table 'enabled = true' "${body}"
    if ga_guard_path "${env_file}"; then rm -f -- "${env_file:?}"; fi
    run_render
    [[ "${status}" -ne 0 ]] || { echo "${name}: rendered"; return 1; }
    [[ ! -f "${SANDBOX}/monitor/.env" ]] || { echo "${name}: .env written"; return 1; }
  done
}

# stub_env_mode_probe — a grep shadow logging the .env mode at each key lookup, the read right before each key's write.
stub_env_mode_probe() {
  local real_grep
  real_grep="$(command -v grep)"
  cat >"${STUB_BIN}/grep" <<STUB
#!/usr/bin/env bash
if [[ "\${!#}" == "${SANDBOX}/monitor/.env" ]]; then
  perl -e 'printf "%o\n", (stat \$ARGV[0])[2] & 07777' -- "\${!#}" >>"${SANDBOX}/env-modes.log"
fi
exec "${real_grep}" "\$@"
STUB
  chmod +x "${STUB_BIN}/grep"
}

@test "every key lands in a pre-existing 644 .env only while it is owner-only" {
  printf 'DATABASE_URL=postgresql:///x?host=/tmp\n' >"${SANDBOX}/monitor/.env"
  chmod 644 "${SANDBOX}/monitor/.env"
  stub_env_mode_probe
  run_render
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ -s "${SANDBOX}/env-modes.log" ]] || { echo "no key write observed"; return 1; }
  [[ "$(sort -u "${SANDBOX}/env-modes.log")" == "600" ]] || { cat "${SANDBOX}/env-modes.log"; return 1; }
  [[ "$(perl -e 'printf "%o", (stat $ARGV[0])[2] & 07777' -- "${SANDBOX}/monitor/.env")" == "600" ]]
}

# ---------------------------------------------------------------------------
# install's env step — the engine renders the env of the root it installs
# ---------------------------------------------------------------------------

# run_install_env_step <dry_run> — the engine's env step against the sandbox root and its config.
run_install_env_step() {
  run env -u ATRIUM_CONFIG_TOML GA_LIB_DIR="${GA}/scripts/lib" GA_CONFIG_TOML="${SANDBOX}/config.toml" \
    GA_TARGET_HOME="${SANDBOX}/claude" GA_DATA_ROOT="${SANDBOX}/data" GA_PG_SOCKET="${SANDBOX}" \
    PATH="${STUB_BIN}:${PATH}" bash -c '
      set -Eeuo pipefail
      trap - ERR
      source "$1/lib/ga-core.sh"
      ga_init_env "$2"
      trap - ERR
      DRY_RUN="$3"
      render_monitor_env
    ' _ "${GA}" "${SANDBOX}" "$1"
}

@test "the install's env step renders monitor/.env from the install's config, creating the docs root it names" {
  local docs="${SANDBOX}/monitor/data/documents"
  if ga_guard_path "${docs}"; then rm -rf -- "${docs:?}"; fi
  run_install_env_step false
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  grep -q "^CLAUDED_DOCS_HTML_ROOT=${docs}$" "${SANDBOX}/monitor/.env" \
    && grep -q "^ATRIUM_TIMEZONE=${HOST_TZ}$" "${SANDBOX}/monitor/.env"
}

@test "a dry-run install's env step writes nothing" {
  local docs="${SANDBOX}/monitor/data/documents"
  if ga_guard_path "${docs}"; then rm -rf -- "${docs:?}"; fi
  run_install_env_step true
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ ! -e "${SANDBOX}/monitor/.env" && ! -e "${docs}" ]]
}

@test "the render pins the monitor port for the approval lookup, owner-only, and never through a symlink" {
  run_render
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(cat "${SANDBOX}/data/monitor-port.pin")" == 17842 ]] || return 1
  local mode
  mode="$(stat -c '%a' "${SANDBOX}/data/monitor-port.pin" 2>/dev/null || stat -f '%Lp' "${SANDBOX}/data/monitor-port.pin")"
  [[ "${mode}" == 600 ]] || { echo "pin mode ${mode}"; return 1; }
  if ga_guard_path "${SANDBOX}"; then rm -f -- "${SANDBOX:?}/data/monitor-port.pin"; fi
  printf 'victim\n' >"${SANDBOX}/victim"
  ln -s "${SANDBOX}/victim" "${SANDBOX}/data/monitor-port.pin"
  run_render
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "$(cat "${SANDBOX}/victim")" == victim ]] || { echo "pinned through a symlink"; return 1; }
  # both hooks that read the pin change with it
  [[ "${output}" == *"not pinned"*"default port"*"permission prompts are not reported"* ]] || { echo "${output}"; return 1; }
}
