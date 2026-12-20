#!/usr/bin/env bats
# atrium-config.sh unit suite — pins the shared config.toml accessor contract:
# fresh-clone default safety (missing file/key → default), table-scoped extraction
# (same key in another section never collides), quote + trailing-comment stripping,
# port guard (non-integer / out-of-range → rc 1 loud), ATRIUM_CONFIG_TOML override,
# atrium_ere_escape (metachar value embeds literally under grep -E).
# Hermetic: fixtures live under mktemp WORK; the lib is sourced read-only.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_LIB="${GA}/scripts/lib/atrium-config.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${REAL_LIB}" ]] || skip "atrium-config.sh not found: ${REAL_LIB}"
  # CANONICAL fixture root. macOS `mktemp -d` hands back /var/folders/..., a symlink
  # to /private/var/folders/..., and the ADR-6 resolver now resolves the value it
  # adopts (CWE-59). Without this the adoption tests would compare a resolved path
  # against an unresolved fixture and fail on the platform rather than on the rule.
  # It hides no behaviour: the symlink resolution has its own test below, which builds
  # its link deliberately instead of inheriting one from the temp directory.
  WORK="$(cd -P -- "$(mktemp -d -t atrium-config-bats.XXXXXX)" && pwd -P)"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

write_fixture() {
  cat >"${WORK}/config.toml" <<'TOML'
[meta]
timezone = "America/New_York" # trailing comment
[ports]
monitor = 16145
wiki_fakechat = 18788
[paths]
monitor = "/some/path"
TOML
}

# Runs one lib function in a fresh bash with ATRIUM_CONFIG_TOML pinned.
# Args: $1 = config path · $2... = function + args.
lib_call() {
  local cfg="$1"
  shift
  run env ATRIUM_CONFIG_TOML="${cfg}" bash -c '
    source "$1"
    shift
    "$@"
  ' _ "${REAL_LIB}" "$@"
}

@test "missing config file: default echoed, rc 0" {
  lib_call "${WORK}/nonexistent.toml" atrium_config_get '[meta]' timezone Asia/Seoul
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "Asia/Seoul" ]]
}

@test "present key: configured value wins (quotes + trailing comment stripped)" {
  write_fixture
  lib_call "${WORK}/config.toml" atrium_config_get '[meta]' timezone Asia/Seoul
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "America/New_York" ]]
}

@test "table-scoped: [paths].monitor never collides with [ports].monitor" {
  write_fixture
  lib_call "${WORK}/config.toml" atrium_toml_get '[ports]' monitor
  [[ "${output}" == "16145" ]] || return 1
  lib_call "${WORK}/config.toml" atrium_toml_get '[paths]' monitor
  [[ "${output}" == "/some/path" ]]
}

@test "absent key: atrium_config_port passes the default through" {
  write_fixture
  lib_call "${WORK}/config.toml" atrium_config_port '[ports]' autoagent_fakechat 8787
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "8787" ]]
}

@test "configured port honored; non-integer / out-of-range port: rc 1 + stderr" {
  write_fixture
  lib_call "${WORK}/config.toml" atrium_config_port '[ports]' wiki_fakechat 8788
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "18788" ]] || return 1
  printf '[ports]\nwiki_fakechat = "oops"\n' >"${WORK}/bad.toml"
  lib_call "${WORK}/bad.toml" atrium_config_port '[ports]' wiki_fakechat 8788
  [[ "${status}" -eq 1 ]] || return 1
  [[ "${output}" == *"invalid [ports].wiki_fakechat"* ]] || return 1
  printf '[ports]\nwiki_fakechat = 70000\n' >"${WORK}/bad.toml"
  lib_call "${WORK}/bad.toml" atrium_config_port '[ports]' wiki_fakechat 8788
  [[ "${status}" -eq 1 ]]
}

@test "atrium_ere_escape: metachar tz embeds literally in grep -E" {
  run bash -c '
    source "$1"
    esc="$(atrium_ere_escape "Etc/GMT+9")"
    printf "resets June 12 at 11pm (Etc/GMT+9)\n" | grep -qE "resets .* \(${esc}\)"
  ' _ "${REAL_LIB}"
  [[ "${status}" -eq 0 ]]
}

# atrium_resolve_timezone (explicit value > host detection > UTC)

# Runs atrium_resolve_timezone with both host detectors shadowed: `readlink` answers
# $1 for /etc/localtime (empty → no link) and `node` prints $2 (empty → no zone).
# Args: $1 = link target · $2 = node zone · $3 = configured [meta].timezone value.
zone_call() {
  local bin="${WORK}/zone-bin"
  mkdir -p -- "${bin}"
  cat >"${bin}/readlink" <<STUB
#!/usr/bin/env bash
[[ "\$1" == "/etc/localtime" && -n "$1" ]] || exit 1
printf '%s\n' "$1"
STUB
  cat >"${bin}/node" <<STUB
#!/usr/bin/env bash
printf '%s' "$2"
STUB
  chmod +x "${bin}/readlink" "${bin}/node"
  run --separate-stderr env PATH="${bin}:${PATH}" bash -c 'source "$1"; atrium_resolve_timezone "$2"' _ "${REAL_LIB}" "$3"
}

@test "timezone 'auto': a host whose zone cannot be read resolves to UTC" {
  zone_call "" "" auto
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "UTC" ]] || return 1
  zone_call "/some/unanchored/path" "" ""
  [[ "${output}" == "UTC" ]]
}

@test "timezone 'auto': the /etc/localtime zone wins, then the node zone" {
  zone_call "/usr/share/zoneinfo/Asia/Seoul" "Europe/Paris" auto
  [[ "${output}" == "Asia/Seoul" ]] || return 1
  zone_call "" "Europe/Paris" auto
  [[ "${output}" == "Europe/Paris" ]]
}

@test "timezone explicit: the configured zone is used as written, even with no host zone" {
  zone_call "" "" Asia/Seoul
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "Asia/Seoul" ]] || return 1
  [[ -z "${stderr}" ]] || return 1
  zone_call "/var/db/timezone/zoneinfo/America/New_York" "" Asia/Seoul
  [[ "${output}" == "Asia/Seoul" ]] || return 1
  [[ "${stderr}" == *"differs from detected host tz America/New_York"* ]]
}

# atrium_monitor_port resolver (ADR-1 precedence chain, AC-S1.1)

# Runs atrium_monitor_port in a fresh bash with the resolver inputs pinned.
# Args: $1 = ATRIUM_MONITOR_ENV path · $2 = ATRIUM_CONFIG_TOML path.
# ATRIUM_MONITOR_PORT is explicitly UNSET so only the .env/config/default
# branches are exercised (the env-prefer branch has its own tests below).
resolver_call() {
  run env -u ATRIUM_MONITOR_PORT \
    ATRIUM_MONITOR_ENV="$1" ATRIUM_CONFIG_TOML="$2" \
    bash -c 'source "$1"; atrium_monitor_port' _ "${REAL_LIB}"
}

@test "resolver: exported ATRIUM_MONITOR_PORT wins over .env and config" {
  write_fixture
  printf 'ATRIUM_MONITOR_PORT=23456\n' >"${WORK}/.env"
  run env ATRIUM_MONITOR_PORT=25000 \
    ATRIUM_MONITOR_ENV="${WORK}/.env" ATRIUM_CONFIG_TOML="${WORK}/config.toml" \
    bash -c 'source "$1"; atrium_monitor_port' _ "${REAL_LIB}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "25000" ]]
}

@test "resolver: rendered monitor/.env value wins over config.toml" {
  write_fixture
  printf 'DATABASE_URL=postgres:///x\nATRIUM_MONITOR_PORT=23456\n' >"${WORK}/.env"
  resolver_call "${WORK}/.env" "${WORK}/config.toml"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "23456" ]]
}

@test "resolver: config.toml [ports].monitor when no env and no .env" {
  printf '[ports]\nmonitor = 19999\n' >"${WORK}/config.toml"
  resolver_call "${WORK}/nonexistent.env" "${WORK}/config.toml"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "19999" ]]
}

@test "resolver: terminal default 16145 when env, .env and config all absent" {
  resolver_call "${WORK}/nonexistent.env" "${WORK}/nonexistent.toml"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "16145" ]]
}

@test "resolver: invalid exported port → rc 1 + loud stderr" {
  run env ATRIUM_MONITOR_PORT=notaport \
    ATRIUM_MONITOR_ENV="${WORK}/nonexistent.env" ATRIUM_CONFIG_TOML="${WORK}/nonexistent.toml" \
    bash -c 'source "$1"; atrium_monitor_port' _ "${REAL_LIB}"
  [[ "${status}" -eq 1 ]] || return 1
  [[ "${output}" == *"invalid ATRIUM_MONITOR_PORT=notaport"* ]]
}

@test "resolver: out-of-range .env port → rc 1 + loud stderr" {
  printf 'ATRIUM_MONITOR_PORT=70000\n' >"${WORK}/.env"
  resolver_call "${WORK}/.env" "${WORK}/nonexistent.toml"
  [[ "${status}" -eq 1 ]] || return 1
  [[ "${output}" == *"invalid ATRIUM_MONITOR_PORT=70000"* ]]
}

@test "resolver default 16145 is the sole shell terminal literal (AC-S1.3a)" {
  # SOLE-NESS, not the value — the resolver-default case above pins what the
  # resolver returns; this pins that the library has exactly ONE place to change
  # it. Counted over CODE only: full-line comments are dropped and a trailing
  # ` #...` comment is stripped, so the header prose that names 16145 is not
  # counted while ANY code-line occurrence is, in any quoting form ('16145',
  # "16145" or bare). A second literal anywhere in the library means the port
  # default has two homes and they can drift apart silently.
  run bash -c 'grep -v "^[[:space:]]*#" "$1" | sed "s/[[:space:]]#.*//" | grep -cF 16145' \
    _ "${REAL_LIB}"
  # Asserted on the count alone — "1" rejects both zero-match and multi-match.
  # A status check adds nothing: grep -c exits 1 on zero, which "1" already rejects.
  [[ "${output}" == "1" ]]
}

# --- atrium_toml_keys(): key enumeration + two-consumer round-trip ---

TEMPLATE="${GA}/config.toml.example"

# Emits the template's (section literal, key) pairs, one TAB-separated pair per line.
template_keys() {
  run bash -c 'source "$1"; atrium_toml_keys "$2"' _ "${REAL_LIB}" "${TEMPLATE}"
}

# Resolves every enumerated pair through one consumer parser and prints the
# pairs that come back empty. $1 = get|plist — "plist" reuses the extractor
# lifted verbatim from render-launchd-plists.sh (never a copy of its awk).
resolve_all() {
  local mode="$1" fn_src=""
  [[ "${mode}" == "plist" ]] \
    && fn_src="$(sed -n '/^extract_toml_value() {$/,/^}$/p' "${GA}/scripts/render-launchd-plists.sh")"
  cat >"${WORK}/resolve.sh" <<'DRIVER'
#!/usr/bin/env bash
set -Eeuo pipefail
source "${REAL_LIB}"
if [[ "${MODE}" == "plist" ]]; then
  eval "${PLIST_FN_SRC}"
  reader() { extract_toml_value "$1" "$2"; }
else
  reader() { atrium_toml_get "$1" "$2"; }
fi
count=0
tab="$(printf '\t')"
while IFS="${tab}" read -r section key; do
  count=$((count + 1))
  [[ -n "$(reader "${section}" "${key}")" ]] \
    || printf 'UNRESOLVED %s %s\n' "${section}" "${key}"
done < <(atrium_toml_keys "${TEMPLATE}")
((count > 0)) || printf 'NO_PAIRS_EMITTED\n'
DRIVER
  run env REAL_LIB="${REAL_LIB}" MODE="${mode}" PLIST_FN_SRC="${fn_src}" \
    TEMPLATE="${TEMPLATE}" CONFIG_TOML="${TEMPLATE}" ATRIUM_CONFIG_TOML="${TEMPLATE}" \
    bash "${WORK}/resolve.sh"
}

@test "atrium_toml_keys: emits sorted TAB-separated (section literal, key) pairs" {
  template_keys
  [[ "${status}" -eq 0 ]] || return 1
  [[ -n "${output}" ]] || return 1
  [[ "${output}" == "$(printf '%s\n' "${output}" | LC_ALL=C sort -u)" ]]
}

@test "atrium_toml_keys: dotted section keeps its bracket literal (no flattening)" {
  template_keys
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"[daemon.pg-backup]"$'\t'"time"* ]] || return 1
  [[ "${output}" != *"daemon.pg-backup.time"* ]]
}

@test "atrium_toml_keys: a comment line carrying '=' emits no phantom key" {
  template_keys
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"[release]"$'\t'"time"* ]] || return 1
  [[ "${output}" != *"[release]"$'\t'"mode"* ]]
}

@test "atrium_toml_keys: quoted value containing '=' does not split the key" {
  cat >"${WORK}/config.toml" <<'TOML'
[meta]
# banner = "not a key"
project = "a=b"
TOML
  run bash -c 'source "$1"; atrium_toml_keys "$2"' _ "${REAL_LIB}" "${WORK}/config.toml"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "[meta]"$'\t'"project" ]]
}

@test "round-trip: every template pair resolves non-empty via atrium_toml_get" {
  resolve_all get
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${output}" ]]
}

@test "round-trip: every template pair resolves non-empty via the plist extractor" {
  resolve_all plist
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${output}" ]]
}

# --- atrium_backup_dir: ADR-6 adoption rule (AC-C2) --------------------------
#
# The resolver adopts [paths].backup_dir on the FILESYSTEM STATE the value
# describes, so each case below differs from its neighbour in exactly one piece of
# state and no two can pass by the same code path:
#
#   case 1  value = the default          -> default,    silent
#   case 2  destination EXISTS           -> configured, silent  (dumps at the
#                                           default, so ONLY the existence arm
#                                           can adopt here)
#   case 3  absent, creatable, 0 dumps   -> configured, silent
#   case 4  absent, creatable, dumps > 0 -> default + WARN, nothing created or moved
#   case 5  relative / empty             -> default + WARN
#
# Cases 3 and 4 differ ONLY in the dump census, which is what makes the population
# check independently red-able: drop it and 4 adopts the configured value.
#
# NO LIVE PATH LITERAL: test/db-backup-path-consistency.bats greps every tracked
# file for the stale backup path string, so case 4 reproduces the live SHAPE
# (absolute, elsewhere, directory absent, dumps already at the default) out of
# sandbox paths and never spells the live value.
#
# SEAM HYGIENE: GA_DB_BACKUP_DIR is unset inside every call (except the test that
# asserts its precedence) so an exported value in the developer's shell cannot mask
# the rule under test, and GA_DATA_ROOT is pinned into WORK so "the default
# location" is a directory these tests own.
#
# BATS GATING NOTE (measured on bash 3.2.57 / 4.4.23 / 5.0.18 / 5.3.15 — bash is the variable, not
# bats): @test bodies run under errexit, but a bare non-final `[[ ]]` / `(( ))` does NOT gate on macOS
# bash 3.2.57 and DOES gate from bash 4.4 onward, CI's bash 5.3.9 included — whereas `[ ]`, `let`, a
# plain command and any final command gate on EVERY version.
# Every assertion below `return 1`s with its own message, so each fails independently on every version.

BK_CFG_ABSENT="__no_key__"

# Write a [paths] fixture. Args: $1 = backup_dir value, or BK_CFG_ABSENT to declare
# no such key at all (the fresh-clone shape, which must stay silent).
backup_fixture() {
  local value="$1"
  {
    printf '[paths]\n'
    printf 'target_home = "%s"\n' "${WORK}/facade"
    if [[ "${value}" != "${BK_CFG_ABSENT}" ]]; then
      printf 'backup_dir = "%s"\n' "${value}"
    fi
  } >"${WORK}/config.toml"
}

# The default location these tests resolve against.
backup_default_dir() {
  printf '%s\n' "${WORK}/ga/backups/postgres"
}

# Create $2 dump files in $1. The names stay inside pg-backup.sh's rotation glob
# unless a test deliberately steps outside it.
seed_dumps() {
  local dir="$1" want="$2" i=1
  mkdir -p -- "${dir}"
  while [[ "${i}" -le "${want}" ]]; do
    : >"${dir}/glass_atrium-2026010${i}-000000.dump"
    i=$((i + 1))
  done
}

# Resolve once, stdout and stderr captured separately so the WARN can be asserted
# without polluting the resolved path.
backup_resolve() {
  run --separate-stderr env -u GA_DB_BACKUP_DIR \
    ATRIUM_CONFIG_TOML="${WORK}/config.toml" GA_DATA_ROOT="${WORK}/ga" \
    bash -c 'source "$1"; atrium_backup_dir' _ "${REAL_LIB}"
}

@test "AC-C2(1) fresh install: the value IS the default -> default location, silent" {
  backup_fixture "$(backup_default_dir)"
  backup_resolve
  [[ "${status}" -eq 0 ]] || {
    printf 'resolver failed: %s\n' "${stderr}" >&2
    return 1
  }
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'want %s, got %s\n' "$(backup_default_dir)" "${output}" >&2
    return 1
  }
  [[ -z "${stderr}" ]] || {
    printf 'a config that agrees with the default must not warn: %s\n' "${stderr}" >&2
    return 1
  }
}

@test "AC-C2(2) a customization in use: destination EXISTS -> configured value, silent" {
  # Dumps sit at the DEFAULT here, so the creatable+empty arm cannot adopt: only
  # the existence arm can, which is what makes that arm independently red-able.
  seed_dumps "$(backup_default_dir)" 2
  mkdir -p -- "${WORK}/custom-live"
  backup_fixture "${WORK}/custom-live"
  backup_resolve
  [[ "${output}" == "${WORK}/custom-live" ]] || {
    printf 'an existing destination must be adopted; got %s\n' "${output}" >&2
    return 1
  }
  [[ -z "${stderr}" ]] || {
    printf 'adopting an existing destination must not warn: %s\n' "${stderr}" >&2
    return 1
  }
}

@test "AC-C2(3) a customization not yet created, 0 dumps at the default -> configured value, silent" {
  mkdir -p -- "${WORK}/ga"
  backup_fixture "${WORK}/custom-new"
  backup_resolve
  [[ "${output}" == "${WORK}/custom-new" ]] || {
    printf 'a creatable destination with nothing left behind must be adopted; got %s\n' "${output}" >&2
    return 1
  }
  [[ -z "${stderr}" ]] || {
    printf 'case 3 must not warn: %s\n' "${stderr}" >&2
    return 1
  }
  [[ ! -e "${WORK}/custom-new" ]] || {
    printf 'the resolver created %s — resolution must never touch the filesystem\n' "${WORK}/custom-new" >&2
    return 1
  }
}

@test "AC-C2(4) live shape: absolute, elsewhere, absent, dumps at the default -> default + WARN, nothing created" {
  # The ONLY difference from case 3 is the census: the parent exists, so the
  # destination is creatable and the creatability probe cannot be what rejects it.
  mkdir -p -- "${WORK}/stale-render"
  seed_dumps "$(backup_default_dir)" 3
  backup_fixture "${WORK}/stale-render/postgres"
  backup_resolve

  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'a value nobody acted on must NOT relocate the dumps; got %s\n' "${output}" >&2
    return 1
  }
  [[ "${stderr}" == *"${WORK}/stale-render/postgres"* ]] || {
    printf 'the WARN must name the configured path: %s\n' "${stderr}" >&2
    return 1
  }
  [[ "${stderr}" == *"$(backup_default_dir)"* ]] || {
    printf 'the WARN must name the resolved path: %s\n' "${stderr}" >&2
    return 1
  }
  [[ "${stderr}" == *"configured=0"* && "${stderr}" == *"resolved=3"* ]] || {
    printf 'the WARN must carry both dump censuses: %s\n' "${stderr}" >&2
    return 1
  }
  # NON-DESTRUCTIVE PROBE: `mkdir -p` here would create the configured path, and
  # the existence arm would then adopt it on the very next run.
  [[ ! -e "${WORK}/stale-render/postgres" ]] || {
    printf 'the resolver created the configured path — the next run would adopt it\n' >&2
    return 1
  }
  # NO RELOCATION: every dump is still where it was.
  local remaining
  remaining="$(find "$(backup_default_dir)" -maxdepth 1 -name '*.dump' | wc -l | tr -d ' ')"
  [[ "${remaining}" == "3" ]] || {
    printf 'dumps moved: %s left at the default location\n' "${remaining}" >&2
    return 1
  }
}

@test "AC-C2(4b) the populated census is *.dump, wider than the rotation glob" {
  # A directory holding only hand-kept dumps — outside pg-backup.sh's
  # glass_atrium-[0-9]*.dump rotation — must still read as populated, or the
  # resolver would abandon exactly the archive nobody can regenerate.
  mkdir -p -- "${WORK}/stale-render" "$(backup_default_dir)"
  : >"$(backup_default_dir)/keep-forever.dump"
  backup_fixture "${WORK}/stale-render/postgres"
  backup_resolve
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'a non-rotation dump must still count as populated; got %s\n' "${output}" >&2
    return 1
  }
  [[ "${stderr}" == *"resolved=1"* ]] || {
    printf 'the census missed the non-rotation dump: %s\n' "${stderr}" >&2
    return 1
  }
}

@test "AC-C2(5a) a relative value -> default + WARN naming the reason" {
  mkdir -p -- "${WORK}/ga"
  backup_fixture "relative/backups"
  backup_resolve
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'a relative value must never be adopted; got %s\n' "${output}" >&2
    return 1
  }
  [[ "${stderr}" == *"not an absolute path"* ]] || {
    printf 'the WARN must name the reason: %s\n' "${stderr}" >&2
    return 1
  }
  [[ ! -e "${WORK}/relative" && ! -e "relative/backups" ]] || {
    printf 'a relative value produced a directory somewhere — resolution must not write\n' >&2
    return 1
  }
}

@test "AC-C2(5b) a declared-but-empty value -> default + WARN naming ITS OWN reason" {
  mkdir -p -- "${WORK}/ga"
  backup_fixture ""
  backup_resolve
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'want the default, got %s\n' "${output}" >&2
    return 1
  }
  [[ -n "${stderr}" ]] || {
    printf 'a declared-but-empty value is a misconfiguration and must warn\n' >&2
    return 1
  }
  # The reason has to name the shape the operator actually has. An empty value is not
  # "not an absolute path" — that reason sends them looking for a path to fix, and the
  # reconciler and doctor rows quote this same classification back at them.
  [[ "${stderr}" == *"declared with an empty value"* ]] || {
    printf 'the WARN must give the empty declaration its own reason: %s\n' "${stderr}" >&2
    return 1
  }
  [[ "${stderr}" != *"not an absolute path"* ]] || {
    printf 'an empty value must not be reported as a relative path: %s\n' "${stderr}" >&2
    return 1
  }
}

@test "AC-C2(5c) an UNDECLARED key -> default, silent (fresh-clone safety)" {
  mkdir -p -- "${WORK}/ga"
  backup_fixture "${BK_CFG_ABSENT}"
  backup_resolve
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'want the default, got %s\n' "${output}" >&2
    return 1
  }
  [[ -z "${stderr}" ]] || {
    printf 'an absent key is the stock shape and must stay silent: %s\n' "${stderr}" >&2
    return 1
  }
}

@test "AC-C2 the WARN is emitted once per shell, not once per resolution" {
  mkdir -p -- "${WORK}/stale-render"
  seed_dumps "$(backup_default_dir)" 1
  backup_fixture "${WORK}/stale-render/postgres"
  run --separate-stderr env -u GA_DB_BACKUP_DIR \
    ATRIUM_CONFIG_TOML="${WORK}/config.toml" GA_DATA_ROOT="${WORK}/ga" \
    bash -c 'source "$1"; atrium_backup_dir >/dev/null; atrium_backup_dir >/dev/null' \
    _ "${REAL_LIB}"
  local warns
  warns="$(printf '%s\n' "${stderr}" | grep -c 'backup_dir=' || true)"
  [[ -n "${warns}" ]] || warns=0
  [[ "${warns}" -eq 1 ]] || {
    printf 'want exactly 1 WARN across two resolutions, got %s:\n%s\n' "${warns}" "${stderr}" >&2
    return 1
  }
}

@test "AC-C2 GA_DB_BACKUP_DIR outranks the config and never warns" {
  # The seam names a destination the caller is acting on right now, which is the
  # state the adoption rule has to infer — so it is taken verbatim.
  seed_dumps "$(backup_default_dir)" 2
  backup_fixture "${WORK}/stale-render/postgres"
  run --separate-stderr env GA_DB_BACKUP_DIR="${WORK}/seam-target" \
    ATRIUM_CONFIG_TOML="${WORK}/config.toml" GA_DATA_ROOT="${WORK}/ga" \
    bash -c 'source "$1"; atrium_backup_dir' _ "${REAL_LIB}"
  [[ "${output}" == "${WORK}/seam-target" ]] || {
    printf 'the seam must win verbatim; got %s\n' "${output}" >&2
    return 1
  }
  [[ -z "${stderr}" ]] || {
    printf 'the seam path must not warn: %s\n' "${stderr}" >&2
    return 1
  }
}

# --- atrium_backup_dir: case-6 adoption guardrails (CWE-59 / CWE-377) ---------
#
# The adoption rule decides on filesystem STATE, and every probe it runs follows
# symlinks — so the value has to be RESOLVED before it is judged, and the directory
# that would actually be written has to be the operator's own. Each test below is red
# on the unguarded resolver: drop the dot-segment arm and 6a adopts, drop the
# canonicalizer and 6b reports the link instead of its target, drop the safety
# predicate and 6c/6d/6e adopt a directory a second local user can write.
#
# BATS GATING NOTE (as above — the flip is at bash 4.4, not 5.x): a bare non-final `[[ ]]` does NOT
# gate the verdict on macOS bash 3.2.57 but DOES from bash 4.4 onward, so every assertion
# `return 1`s with its own message.

@test "AC-C2(6a) a '..' or '.' segment is declined with its own reason" {
  local value
  for value in "${WORK}/real/../evil" "${WORK}/./real"; do
    backup_fixture "${value}"
    backup_resolve
    [[ "${output}" == "$(backup_default_dir)" ]] || {
      printf '%s must not be adopted; got %s\n' "${value}" "${output}" >&2
      return 1
    }
    [[ "${stderr}" == *"'.' or '..' path segment"* ]] || {
      printf 'the decline must name the dot-segment reason for %s; got %s\n' "${value}" "${stderr}" >&2
      return 1
    }
  done
}

@test "AC-C2(6b) a symlinked destination resolves to its TARGET before adoption" {
  # The consumers open what the link points at, so the resolver has to report that
  # path — reporting the link would have the WARN, doctor and the reconciler all
  # naming a location no dump is written to.
  mkdir -p -- "${WORK}/real-target"
  ln -sfn "${WORK}/real-target" "${WORK}/link-dir"
  backup_fixture "${WORK}/link-dir"
  backup_resolve
  [[ "${output}" == "${WORK}/real-target" ]] || {
    printf 'want the resolved target %s, got %s\n' "${WORK}/real-target" "${output}" >&2
    return 1
  }
  [[ -z "${stderr}" ]] || {
    printf 'a safe symlinked destination must adopt silently: %s\n' "${stderr}" >&2
    return 1
  }
}

@test "AC-C2(6c) a world-writable PARENT is declined (creatable arm)" {
  # The creatable arm is the only one that leads to a directory being created, so the
  # parent decides who could have pre-placed the dump's name there.
  mkdir -p -- "${WORK}/open-parent"
  chmod 0777 "${WORK}/open-parent"
  backup_fixture "${WORK}/open-parent/dumps"
  backup_resolve
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'a world-writable parent must not be adopted; got %s\n' "${output}" >&2
    return 1
  }
  [[ "${stderr}" == *"parent directory is world-writable"* ]] || {
    printf 'the decline must name the world-writable parent, not ownership; got %s\n' "${stderr}" >&2
    return 1
  }
  [[ ! -e "${WORK}/open-parent/dumps" ]] || {
    printf 'the probe must stay read-only — it created %s\n' "${WORK}/open-parent/dumps" >&2
    return 1
  }
}

@test "AC-C2(6d) a world-writable EXISTING destination is declined" {
  mkdir -p -- "${WORK}/open-dir"
  chmod 0777 "${WORK}/open-dir"
  backup_fixture "${WORK}/open-dir"
  backup_resolve
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'a 0777 destination must not be adopted; got %s\n' "${output}" >&2
    return 1
  }
  [[ "${stderr}" == *"directory is world-writable"* ]] || {
    printf 'the decline must name world-writability, not ownership; got %s\n' "${stderr}" >&2
    return 1
  }
}

@test "AC-C2(6e) the sticky bit alone does not admit a FOREIGN-owned parent" {
  # A genuine owner mismatch, constructible without root: /tmp is root-owned and 1777
  # on both platforms this runs on. Both rules decline it, and the ORDER is what this
  # pins: ownership is judged first, so the operator is told the thing they cannot fix
  # by chmod. 6g covers the same 1777 mode under an owner who CAN.
  # Nothing is created here — the resolver declines, and its probes are read-only.
  [[ ! -O /tmp ]] || skip "this runner owns /tmp, so no owner mismatch is available"
  backup_fixture "/tmp/atrium-config-bats-never-created"
  backup_resolve
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'a foreign-owned sticky parent must not be adopted; got %s\n' "${output}" >&2
    return 1
  }
  [[ "${stderr}" == *"parent directory is not owned"* ]] || {
    printf 'the decline must name the parent reason; got %s\n' "${stderr}" >&2
    return 1
  }
  [[ ! -e "/tmp/atrium-config-bats-never-created" ]] || {
    printf 'the probe must stay read-only — it created a directory under /tmp\n' >&2
    return 1
  }
}

@test "AC-C2(6f) canonicalization never rescues a RELATIVE value" {
  # Ordering contract: the shape arms run BEFORE the canonicalizer, which resolves
  # against the current directory. Reverse the two and a relative value becomes an
  # absolute one under whatever cwd the nightly job happens to have.
  mkdir -p -- "${WORK}/cwd-here/relative-dumps"
  backup_fixture "relative-dumps"
  run --separate-stderr env -u GA_DB_BACKUP_DIR \
    ATRIUM_CONFIG_TOML="${WORK}/config.toml" GA_DATA_ROOT="${WORK}/ga" \
    bash -c 'cd "$2" || exit 1; source "$1"; atrium_backup_dir' \
    _ "${REAL_LIB}" "${WORK}/cwd-here"
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'a relative value must stay declined; got %s\n' "${output}" >&2
    return 1
  }
  [[ "${stderr}" == *"not an absolute path"* ]] || {
    printf 'the decline must keep the relative reason; got %s\n' "${stderr}" >&2
    return 1
  }
}

@test "AC-C2(6g) a directory the invoking user OWNS at 1777 is still declined" {
  # The gap 6d and 6e leave between them: 6d's 0777 dir and this one differ only in the
  # sticky bit, and 6e's 1777 dir differs only in its owner. Owning a directory does not
  # restrict who may CREATE an entry in it while it is o+w, and sticky only stops one
  # local user REPLACING another's — so any local account can pre-place the dump's
  # predictable name as its own 0666 file or symlink, and `pg_dump -f` O_TRUNCs it (or
  # follows the link) rather than opening exclusively. The whole database then lands
  # somewhere attacker-readable, and macOS has no protected_regular to catch it.
  mkdir -p -- "${WORK}/owned-sticky-open"
  chmod 1777 "${WORK}/owned-sticky-open"
  [[ -O "${WORK}/owned-sticky-open" ]] || skip "the fixture is not owned by this runner"
  backup_fixture "${WORK}/owned-sticky-open"
  backup_resolve
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'a user-owned 1777 destination must not be adopted; got %s\n' "${output}" >&2
    return 1
  }
  [[ "${stderr}" == *"directory is world-writable"* ]] || {
    printf 'the decline must name world-writability; got %s\n' "${stderr}" >&2
    return 1
  }
}

@test "AC-C2(6i) an unreadable MODE declines under its own reason, not ownership" {
  # The predicate's three statuses exist so the WARN names the rule that fired. This
  # directory is owned by the runner and is not o+w, so both other rules pass and the
  # only thing missing is the mode itself — reporting that as an ownership problem sends
  # the operator to check the one thing already correct. A host reaches this with a
  # stat(1) that cannot answer (a stripped image, a PATH without coreutils); the stub
  # reproduces it without needing one.
  mkdir -p -- "${WORK}/stub-bin" "${WORK}/owned-dir"
  chmod 0700 "${WORK}/owned-dir"
  printf '#!/bin/sh\nexit 1\n' >"${WORK}/stub-bin/stat"
  chmod +x "${WORK}/stub-bin/stat"
  [[ -O "${WORK}/owned-dir" ]] || skip "the fixture is not owned by this runner"
  backup_fixture "${WORK}/owned-dir"
  run --separate-stderr env -u GA_DB_BACKUP_DIR \
    ATRIUM_CONFIG_TOML="${WORK}/config.toml" GA_DATA_ROOT="${WORK}/ga" \
    PATH="${WORK}/stub-bin:${PATH}" \
    bash -c 'source "$1"; atrium_backup_dir' _ "${REAL_LIB}"
  [[ "${output}" == "$(backup_default_dir)" ]] || {
    printf 'an unreadable mode must not be adopted; got %s\n' "${output}" >&2
    return 1
  }
  [[ "${stderr}" == *"directory mode could not be read"* ]] || {
    printf 'the decline must name the unreadable mode; got %s\n' "${stderr}" >&2
    return 1
  }
  [[ "${stderr}" != *"not owned by the invoking user"* ]] || {
    printf 'the decline must not blame an ownership the operator holds; got %s\n' "${stderr}" >&2
    return 1
  }
}

@test "AC-C2(6h) the canonicalizer TERMINATES on a relative operand" {
  # The resolver's shape arms keep a relative value away from the canonicalizer, so this
  # is about the helper's own contract rather than about that path: its walk shortens
  # `head` with \${head%/*}, a NO-OP on a value holding no slash, and a relative operand
  # therefore spun forever instead of failing. A future caller reaching it directly would
  # hang the nightly job with nothing on stderr, which is why it is pinned here and not
  # left to the callers that happen to guard it today.
  #
  # WATCHDOG, not `timeout`: macOS ships no timeout(1), so the probe runs in the
  # background and is polled — a regression fails in ~5s instead of hanging CI.
  local pid waited=0
  bash -c 'source "$1"; _atrium_path_canonicalize "relative/dir"' _ "${REAL_LIB}" \
    >"${WORK}/canon-out" 2>&1 &
  pid=$!
  while kill -0 "${pid}" 2>/dev/null && [[ "${waited}" -lt 50 ]]; do
    sleep 0.1
    waited=$((waited + 1))
  done
  if kill -0 "${pid}" 2>/dev/null; then
    kill -9 "${pid}" 2>/dev/null || true
    printf 'the canonicalizer did not terminate on a relative operand\n' >&2
    return 1
  fi
  wait "${pid}" || {
    printf 'the canonicalizer exited non-zero: %s\n' "$(cat "${WORK}/canon-out")" >&2
    return 1
  }
  # Echoed back verbatim: it is not a path this helper resolves, and resolving it
  # against the current directory is exactly the rescue AC-C2(6f) forbids.
  [[ "$(cat "${WORK}/canon-out")" == "relative/dir" ]] || {
    printf 'want the operand echoed back, got %s\n' "$(cat "${WORK}/canon-out")" >&2
    return 1
  }
}

# === atrium_pg_socket_dir — the one PostgreSQL socket-directory setting ============================
# uname is stubbed on PATH so each row names its platform; ATRIUM_PG_SOCKET_CANDIDATES keeps the
# Linux probe inside WORK (never the host's real socket directories).

# $1 = platform the uname stub answers · $2... = NAME=VALUE environment for the call.
socket_dir_call() {
  local os="$1"
  shift
  mkdir -p "${WORK}/uname-bin"
  printf '#!/bin/bash\necho %s\n' "${os}" >"${WORK}/uname-bin/uname"
  chmod +x "${WORK}/uname-bin/uname"
  run env -u GA_PG_SOCKET -u ATRIUM_PG_SOCKET_CANDIDATES "$@" PATH="${WORK}/uname-bin:${PATH}" \
    bash -c 'source "$1"; atrium_pg_socket_dir' _ "${REAL_LIB}"
}

# a real Unix socket named like a server's.
serve_pg_socket() {
  mkdir -p "$1"
  # bound by a relative name from inside the directory: a long temp path would overflow sun_path.
  (cd -- "$1" && python3 -c 'import socket; socket.socket(socket.AF_UNIX).bind(".s.PGSQL.5432")')
}

@test "pg socket dir: macOS default is /tmp" {
  socket_dir_call Darwin
  [[ "${status}" -eq 0 && "${output}" == "/tmp" ]]
}

@test "pg socket dir: macOS ignores the Linux candidates even when one holds a socket" {
  serve_pg_socket "${WORK}/run-pg"
  socket_dir_call Darwin ATRIUM_PG_SOCKET_CANDIDATES="${WORK}/run-pg"
  [[ "${status}" -eq 0 && "${output}" == "/tmp" ]]
}

@test "pg socket dir: GA_PG_SOCKET wins verbatim on every platform" {
  local os
  for os in Darwin Linux; do
    socket_dir_call "${os}" GA_PG_SOCKET="/opt/pg/run" ATRIUM_PG_SOCKET_CANDIDATES="${WORK}/run-pg"
    [[ "${status}" -eq 0 && "${output}" == "/opt/pg/run" ]] || {
      printf '%s: got %s\n' "${os}" "${output}" >&2
      return 1
    }
  done
}

@test "pg socket dir: Linux default is /var/run/postgresql ahead of /tmp" {
  # the shipped candidate order, read without probing: an empty-socket sandbox list of the same shape.
  run bash -c 'source "$1"; atrium_pg_socket_default_candidates' _ "${REAL_LIB}"
  [[ "${status}" -eq 0 && "${output}" == "/var/run/postgresql:/tmp" ]] || return 1
  socket_dir_call Linux ATRIUM_PG_SOCKET_CANDIDATES="${WORK}/run-pg:${WORK}/tmp-pg"
  [[ "${status}" -eq 0 && "${output}" == "${WORK}/run-pg" ]]
}

@test "pg socket dir: Linux follows the candidate that holds a server socket" {
  serve_pg_socket "${WORK}/tmp-pg"
  socket_dir_call Linux ATRIUM_PG_SOCKET_CANDIDATES="${WORK}/run-pg:${WORK}/tmp-pg"
  [[ "${status}" -eq 0 && "${output}" == "${WORK}/tmp-pg" ]] || return 1
  # both present → the earlier candidate wins
  serve_pg_socket "${WORK}/run-pg"
  socket_dir_call Linux ATRIUM_PG_SOCKET_CANDIDATES="${WORK}/run-pg:${WORK}/tmp-pg"
  [[ "${status}" -eq 0 && "${output}" == "${WORK}/run-pg" ]]
}

# python_socket_dir OS [NAME=VALUE…] — hooks/_pg_connect.py's answer for the same state the bash
# resolver is given: the directory, or `default` where it leaves libpq's own default in force. The
# candidate override is passed in as the function's argument (the module reads no such variable).
python_socket_dir() {
  local os="$1" platform=darwin
  shift
  [[ "${os}" != Linux ]] || platform=linux
  env -u GA_PG_SOCKET -u ATRIUM_PG_SOCKET_CANDIDATES "$@" python3 -I -c '
import os, sys
sys.path.insert(0, sys.argv[1])
import _pg_connect
override = os.environ.get("ATRIUM_PG_SOCKET_CANDIDATES", "")
candidates = tuple(part for part in override.split(":") if part) or _pg_connect.LINUX_SOCKET_CANDIDATES
print(_pg_connect.get_socket_dir(os.environ, sys.argv[2], candidates) or "default")
' "${GA}/hooks" "${platform}"
}

@test "pg socket dir: the python writers' rule gives the same directory in every state" {
  local first="${WORK}/run-pg" second="${WORK}/tmp-pg" row os served explicit want py
  local -a call
  # row: platform | which candidates hold a server socket | GA_PG_SOCKET
  for row in "Linux|none|" "Linux|second|" "Linux|first|" "Linux|both|" "Linux|second|/opt/pg/run" \
    "Darwin|none|" "Darwin|both|" "Darwin|none|/opt/pg/run"; do
    IFS='|' read -r os served explicit <<<"${row}"
    if ga_guard_path "${first}"; then rm -rf -- "${first:?}"; fi
    if ga_guard_path "${second}"; then rm -rf -- "${second:?}"; fi
    [[ "${served}" != first && "${served}" != both ]] || serve_pg_socket "${first}"
    [[ "${served}" != second && "${served}" != both ]] || serve_pg_socket "${second}"
    call=(ATRIUM_PG_SOCKET_CANDIDATES="${first}:${second}")
    [[ -z "${explicit}" ]] || call+=(GA_PG_SOCKET="${explicit}")
    socket_dir_call "${os}" "${call[@]}"
    [[ "${status}" -eq 0 ]] || return 1
    want="${output}"
    py="$(python_socket_dir "${os}" "${call[@]}")"
    if [[ "${py}" == default ]]; then
      # libpq's default stands in for the platform default the bash form names
      if [[ "${os}" == Linux ]]; then py="${first}"; else py="/tmp"; fi
      [[ -z "${explicit}" ]] && [[ "${os}" != Linux || "${served}" == none ]] || {
        printf '%s: python left the default in force where a directory is known\n' "${row}" >&2
        return 1
      }
    fi
    [[ "${py}" == "${want}" ]] || {
      printf '%s: bash %s, python %s\n' "${row}" "${want}" "${py}" >&2
      return 1
    }
  done
}

@test "pg socket dir: the python writers probe the same Linux candidates in the same order" {
  local bash_list py_list
  bash_list="$(bash -c 'source "$1"; atrium_pg_socket_default_candidates' _ "${REAL_LIB}")"
  py_list="$(python3 -I -c '
import sys
sys.path.insert(0, sys.argv[1])
import _pg_connect
print(":".join(_pg_connect.LINUX_SOCKET_CANDIDATES))
' "${GA}/hooks")"
  [[ -n "${bash_list}" && "${bash_list}" == "${py_list}" ]] || {
    printf 'bash %s, python %s\n' "${bash_list}" "${py_list}" >&2
    return 1
  }
}

@test "pg socket dir: a regular file named like the socket is not a server socket" {
  mkdir -p "${WORK}/tmp-pg"
  : >"${WORK}/tmp-pg/.s.PGSQL.5432"
  socket_dir_call Linux ATRIUM_PG_SOCKET_CANDIDATES="${WORK}/run-pg:${WORK}/tmp-pg"
  [[ "${status}" -eq 0 && "${output}" == "${WORK}/run-pg" ]]
}

# log_dir_call ROOT function [args] — a log-dir reader in a bare environment: HOME in the work dir,
# GA_DATA_ROOT set to ROOT (empty = no override).
log_dir_call() {
  local root="$1"
  shift
  run env -i PATH="/usr/bin:/bin" HOME="${WORK}/home" GA_DATA_ROOT="${root}" bash -c '
    source "$1"
    shift
    "$@"
  ' _ "${REAL_LIB}" "$@"
}

@test "daemon log dir: logs under this process's runtime root, the override honoured" {
  log_dir_call "" atrium_daemon_log_dir
  [[ "${status}" -eq 0 && "${output}" == "${WORK}/home/.glass-atrium/logs" ]] || return 1
  log_dir_call "${WORK}/state" atrium_daemon_log_dir
  [[ "${status}" -eq 0 && "${output}" == "${WORK}/state/logs" ]]
}

@test "daemon log dir of a home: that home's default runtime root, whatever the override says" {
  log_dir_call "${WORK}/state" atrium_daemon_log_dir_of_home "${WORK}/other"
  [[ "${status}" -eq 0 && "${output}" == "${WORK}/other/.glass-atrium/logs" ]]
}

@test "daemon log dir: a job with no override reads the dir its unit was rendered with" {
  # the renderers and the installer name the dir from a home; the rotation job reads its own
  # environment, which carries no override: the two readers must give one path
  local rendered
  log_dir_call "" atrium_daemon_log_dir_of_home "${WORK}/home"
  rendered="${output}"
  log_dir_call "" atrium_daemon_log_dir
  [[ "${status}" -eq 0 && -n "${rendered}" && "${output}" == "${rendered}" ]]
}
