# shellcheck shell=bash
# Glass Atrium — bare-machine dependency-bootstrap DETECTION + command-string layer (Homebrew on macOS, apt on Debian/Ubuntu).
# SOURCED ONLY by the entry point (glass-atrium) after ga_init_env; pure — each fn is a
# read-only DETECT (stdout token, always exit 0) or an install-COMMAND-string BUILDER. No TUI
# (prompts/run_step/consent live in the entry point).
# Detect contract (mirrors ga-core.sh is_never_touch): ONE status token, ALWAYS exit 0, so the
# entry point's ERR trap never fires on 'absent' + no set +e bracketing is needed. Tokens:
#   present          — installed + usable as-is (SKIP it)
#   absent           — not installed (install candidate)
#   wrong-version    — installed but fails the version gate (e.g. node major < 24)
#   present-but-down — installed but a required runtime is not live (e.g. pg server)
# FAIL-SAFE-SKIP: uncertain detection → 'present' (never auto-install over a likely-present dep);
# non-present verdicts fire only on a POSITIVE absence/mismatch signal.
# HARD CONSTRAINT: bash 3.2 (macOS 3.2.57) — no assoc arrays/mapfile/fractional read -t/${var^^}; BSD stat/date only.
# SC2312 disabled file-wide (mirrors entry point + ga-core.sh): the always-exit-0 detect contract
# makes consuming as `[[ "$(ga_detect_x)" == "absent" ]]` mask the return on purpose.
# shellcheck disable=SC2312

# PG_SOCKET — the peer-auth Unix-socket dir, single SoT in ga-core.sh (the engine's
# setup_database probes the same value, so detect + setup never diverge). Always set at
# call time (sourced after ga_init_env); the /tmp default only matters when this file is
# sourced standalone (keeps it independently sourceable + linter-clean).
: "${PG_SOCKET:=/tmp}"

# External installer sources — one place, so the consent summary, the step notes and the
# installers below always name the same thing. Homebrew's installer has no versioned
# releases, so it is pinned to one commit of the Homebrew/install repository and to the
# sha256 of install.sh at that commit: ga_homebrew_install runs the download only when its
# digest is the one recorded here. To move the pin, pick a commit of that repository, read
# install.sh at it, and set both values together:
#   curl -fsSL https://raw.githubusercontent.com/Homebrew/install/<commit>/install.sh | shasum -a 256
# The claude CLI is pinned to a release (GA_CLAUDE_CLI_VERSION overrides;
# bump the default deliberately); both the native installer and the npm fallback install
# that exact version. The native installer's address names no version, so its script is pinned by
# sha256 alone (checked in ga_claude_native_install). When the vendor changes the script, installs
# take the npm fallback until the new script is read and its digest recorded here:
#   curl -fsSL https://claude.ai/install.sh | shasum -a 256
# The plugin marketplace is a GitHub repository added by `claude plugin`.
#
# The sources are plain assignments, so a value inherited from the environment is overwritten
# here, and readonly, so nothing sourced or run in this shell later moves them. The subshell
# `unset` fails only for a name that is already readonly: a second source of this file in one
# shell keeps the first source's constants and does not stop on the assignment.
if (unset -v GA_HOMEBREW_INSTALL_URL) 2>/dev/null; then
  GA_HOMEBREW_INSTALL_COMMIT="6e00322e1cb8d4a9f048a35857771ab8a3f4eb00"
  GA_HOMEBREW_INSTALL_SHA256="1a3e980f037257256f665a6dd3a67091d6f760e62459ea73c1bbd2e454c6530b"
  GA_HOMEBREW_INSTALL_URL="https://raw.githubusercontent.com/Homebrew/install/${GA_HOMEBREW_INSTALL_COMMIT}/install.sh"
  readonly GA_HOMEBREW_INSTALL_COMMIT GA_HOMEBREW_INSTALL_SHA256 GA_HOMEBREW_INSTALL_URL
fi
if (unset -v GA_CLAUDE_INSTALL_URL) 2>/dev/null; then
  GA_CLAUDE_INSTALL_URL="https://claude.ai/install.sh"
  GA_CLAUDE_INSTALL_SHA256="2c5506d110560bf618bbe88f678f2c2a0047c86a9c6585fc84976120b1de0b44"
  readonly GA_CLAUDE_INSTALL_URL GA_CLAUDE_INSTALL_SHA256
fi
GA_CLAUDE_NPM_PACKAGE="@anthropic-ai/claude-code"
: "${GA_CLAUDE_CLI_VERSION:=2.1.332}"
GA_PLUGIN_MARKETPLACE_REPO="anthropics/claude-plugins-official"
GA_FAKECHAT_PLUGIN="fakechat@claude-plugins-official"

# ga_fetch_note <what> <source> — one stderr line naming what is about to be fetched and from
# where, printed by each installer below before it runs anything it downloads.
ga_fetch_note() {
  printf 'Fetching %s from %s\n' "$1" "$2" >&2
}

# [1] generic binary / version primitives

# ga_major_version — echo the major component of the first integer in a version string
# on stdin (e.g. "v24.3.1" -> 24, "psql (PostgreSQL) 14.11" -> 14), empty when none.
# Feeds the version-gated detects (node major >= 24 floor, postgres major >= 14 floor).
ga_major_version() {
  local raw major
  raw="$(cat)"
  # first numeric token anywhere in the line
  major="$(printf '%s' "${raw}" | sed -n 's/[^0-9]*\([0-9][0-9]*\).*/\1/p' | head -n1)"
  printf '%s' "${major}"
}

# ga_join_lines — read a newline-separated list on stdin, echo it space-joined (blanks
# skipped, no trailing space). The single bash-3.2-safe join idiom (no mapfile/arrays)
# shared by every missing-set command builder, so the semantics live in one place.
ga_join_lines() {
  local line joined=""
  while IFS= read -r line; do
    [[ -n "${line}" ]] || continue
    joined="${joined:+${joined} }${line}"
  done
  printf '%s' "${joined}"
}

# [2] Xcode Command Line Tools (GUIDE-USER)

# ga_detect_xcode_clt — 'present' when the active developer dir is set + exists.
# FAIL-SAFE-SKIP: emit 'absent' ONLY on the clear not-installed signal (xcode-select -p
# exits 2 with the "unable to get active developer directory" / "not found" marker, OR
# the resolved path is missing); any other/ambiguous failure → 'present' so the installer
# never auto-triggers over a likely-present toolchain. No version gate (CLT is binary).
# macOS-only dependency: off macOS, with no xcode-select on PATH, there is nothing to install
# and nothing to guide — 'present', so the gate never opens on a Linux host.
ga_detect_xcode_clt() {
  local devdir status stderr
  if [[ "$(uname -s 2>/dev/null)" != "Darwin" ]] && ! command -v xcode-select >/dev/null 2>&1; then
    printf 'present\n'
    return 0
  fi
  # capture stderr (not-installed marker) separately from stdout (the path) + status.
  stderr="$(xcode-select -p 2>&1 1>/dev/null)" || true
  devdir="$(xcode-select -p 2>/dev/null)" && status=0 || status=$?
  if [[ "${status}" -eq 0 && -n "${devdir}" && -d "${devdir}" ]]; then
    # real, existing developer directory — definitively present.
    printf 'present\n'
  elif [[ "${devdir}" != "" && ! -d "${devdir}" ]]; then
    # path reported but missing on disk — stale/absent CLT.
    printf 'absent\n'
  elif [[ "${stderr}" == *"unable to get active developer directory"* ||
    "${stderr}" == *"not found"* || "${status}" -eq 2 ]]; then
    # canonical bare-Mac not-installed signal (error 2 + the marker line).
    printf 'absent\n'
  else
    # ambiguous → present (fail-safe-skip).
    printf 'present\n'
  fi
}

# ga_cmd_xcode_clt — opens the macOS CLT install dialog. GUIDE-USER dep: it starts a
# GUI installer the user clicks through, so the entry point prints this then polls
# ga_detect_xcode_clt until 'present'.
ga_cmd_xcode_clt() {
  printf 'xcode-select --install\n'
}

# [3] Homebrew (AUTO-WITH-CONSENT, dual-prefix probe)

# ga_brew_prefix — echo the active Homebrew prefix, probing both /opt/homebrew (Apple
# Silicon) and /usr/local (Intel). Prefers a brew on PATH (its --prefix is authoritative),
# then falls back to the two well-known prefixes via bin/brew; empty when none. Separate
# from the detect so the entry point can `eval "$(brew shellenv)"` after a fresh install.
ga_brew_prefix() {
  local p
  if command -v brew >/dev/null 2>&1; then
    p="$(brew --prefix 2>/dev/null || true)"
    if [[ -n "${p}" && -x "${p}/bin/brew" ]]; then
      printf '%s' "${p}"
      return 0
    fi
  fi
  for p in /opt/homebrew /usr/local; do
    if [[ -x "${p}/bin/brew" ]]; then
      printf '%s' "${p}"
      return 0
    fi
  done
  printf ''
}

# ga_pkg_manager — which package manager installs the missing set: 'brew', 'apt' or 'none'.
#   GA_PKG_MANAGER (brew|apt|none) pins the answer; any other value is ignored.
#   macOS  → brew, always (the flow this file grew up with — unchanged).
#   Linux  → apt when apt-get AND dpkg-query are on PATH (Debian/Ubuntu); otherwise none: the
#            preflight then lists what to install by hand and installs nothing. No other package
#            manager is guessed, and Homebrew on Linux is used only when pinned.
ga_pkg_manager() {
  case "${GA_PKG_MANAGER:-}" in
    brew | apt | none)
      printf '%s\n' "${GA_PKG_MANAGER}"
      return 0
      ;;
    *) ;; # unset or unrecognized → detect
  esac
  if [[ "$(uname -s 2>/dev/null)" != "Linux" ]]; then
    printf 'brew\n'
  elif command -v apt-get >/dev/null 2>&1 && command -v dpkg-query >/dev/null 2>&1; then
    printf 'apt\n'
  else
    printf 'none\n'
  fi
}

# ga_detect_homebrew — 'present' when a brew binary is discoverable (PATH or either
# prefix), else 'absent'. FAIL-SAFE-SKIP: any discoverable brew counts as present.
# Off the Homebrew backend (ga_pkg_manager) Homebrew is not a dependency at all — 'present',
# so nothing ever offers to install it there.
ga_detect_homebrew() {
  local prefix
  if [[ "$(ga_pkg_manager)" != "brew" ]]; then
    printf 'present\n'
    return 0
  fi
  prefix="$(ga_brew_prefix)"
  if [[ -n "${prefix}" ]]; then
    printf 'present\n'
  else
    printf 'absent\n'
  fi
}

# ga_sha256_stdin — print the sha256 hex digest of stdin (shasum, else sha256sum; the order
# scripts/generate-manifest.sh uses). Returns 1, printing nothing, when neither tool is here or
# the tool fails: the caller then has no digest and must not go on as if it matched.
ga_sha256_stdin() {
  local out
  if command -v shasum >/dev/null 2>&1; then
    out="$(shasum -a 256)" || return 1
  elif command -v sha256sum >/dev/null 2>&1; then
    out="$(sha256sum)" || return 1
  else
    return 1
  fi
  [[ -n "${out%% *}" ]] || return 1
  printf '%s\n' "${out%% *}"
}

# ga_homebrew_install — install Homebrew IN-PROCESS via the official installer. The download
# MUST expand in THIS shell (so the installer RUNS): the entry point's word-split
# argv runner (preflight_run_cmd word-splits WITHOUT eval, execs "$@") cannot express a command
# substitution — an emitted `/bin/bash -c "$(curl …)"` STRING splits into a broken argv, so housing
# it in a real fn is the only word-split-safe form (same pattern as ga_claude_install / ga_pg_ensure_role).
# NONINTERACTIVE=1 (consented preflight) drops the installer's RETURN pause; its LIVE sudo prompt is
# kept OFF the framed install-capture path so it stays visible.
# Source: install.sh of the Homebrew/install repository at one commit (GA_HOMEBREW_INSTALL_URL).
# The script is downloaded first and run only when the download succeeded, is non-empty and has
# the sha256 recorded for that commit (GA_HOMEBREW_INSTALL_SHA256). A failed fetch, another
# script under the same address and a machine with no sha256 tool all fail the step; nothing
# that was not checked is run.
ga_homebrew_install() {
  local script digest
  ga_fetch_note "the Homebrew installer script" "${GA_HOMEBREW_INSTALL_URL}"
  # real execution: the $(curl ...) is expanded in THIS shell, not emitted as text. The trailing
  # x keeps the download's own last newline through the substitution (which drops trailing
  # newlines), so the digest below is the digest of the file as served.
  script="$(curl -fsSL "${GA_HOMEBREW_INSTALL_URL}" && printf x)" || {
    printf 'Homebrew installer download failed: %s\n' "${GA_HOMEBREW_INSTALL_URL}" >&2
    return 1
  }
  script="${script%x}"
  [[ -n "${script}" ]] || {
    printf 'Homebrew installer download was empty: %s\n' "${GA_HOMEBREW_INSTALL_URL}" >&2
    return 1
  }
  digest="$(printf '%s' "${script}" | ga_sha256_stdin)" || {
    printf 'Homebrew installer not run: no shasum or sha256sum here to check it against its recorded sha256\n' >&2
    return 1
  }
  if [[ "${digest}" != "${GA_HOMEBREW_INSTALL_SHA256}" ]]; then
    printf 'Homebrew installer not run: the download from %s has sha256 %s, not the %s recorded for that commit\n' \
      "${GA_HOMEBREW_INSTALL_URL}" "${digest}" "${GA_HOMEBREW_INSTALL_SHA256}" >&2
    return 1
  fi
  /bin/bash -c "${script}"
}

# ga_label_homebrew_install / ga_label_claude_cli_install — the human-readable consent-summary
# lines for the two in-process installers, naming what is fetched and from where.
ga_label_homebrew_install() {
  printf 'Homebrew (installer script from %s, run only when its sha256 is the one recorded for that commit)\n' \
    "${GA_HOMEBREW_INSTALL_URL}"
}
ga_label_claude_cli_install() {
  printf 'claude CLI %s (native installer from %s, run only when its sha256 is the one recorded; npm fallback %s@%s)\n' \
    "${GA_CLAUDE_CLI_VERSION}" "${GA_CLAUDE_INSTALL_URL}" "${GA_CLAUDE_NPM_PACKAGE}" "${GA_CLAUDE_CLI_VERSION}"
}

# ga_cmd_homebrew_install — emit the one-word function token ga_homebrew_install for in-process
# run_step (worker above; the consent/summary print substitutes a human-readable label, not this token).
ga_cmd_homebrew_install() {
  printf 'ga_homebrew_install\n'
}

# ga_cmd_brew_shellenv — the eval line that puts a freshly-installed brew on PATH for the
# rest of the bootstrap (Apple Silicon installs to /opt/homebrew, NOT on a stock PATH).
# The entry point runs `eval "$(...)"` after install.
ga_cmd_brew_shellenv() {
  local prefix
  prefix="$(ga_brew_prefix)"
  # default to the Apple-Silicon prefix when none discovered yet (bare post-install hint).
  [[ -z "${prefix}" ]] && prefix="/opt/homebrew"
  printf '%s/bin/brew shellenv\n' "${prefix}"
}

# [4] brew formula detection + batch builder

# ga_brew_formula_present — 'yes' if a brew formula is installed (brew list --versions is
# the cheap idempotent probe), 'no' when brew itself is absent (caller then treats the
# formula as a brew-batch candidate once brew exists).
ga_brew_formula_present() {
  local formula="$1"
  if ! command -v brew >/dev/null 2>&1; then
    printf 'no\n'
    return 0
  fi
  if brew list --versions "${formula}" >/dev/null 2>&1; then
    printf 'yes\n'
  else
    printf 'no\n'
  fi
}

# GA_PG14_EOL_WARNED — module-global one-shot guard (PG14 EOL note at most once). Dedupes ONLY
# because it fires from the DIRECT main-shell ga_warn_postgres_version, never the subshelled
# ga_detect_postgres (a $(...) copy could not persist the flag).
GA_PG14_EOL_WARNED=""

# ga_warn_pg14_eol — emit the PG14 EOL advisory ONCE to STDERR. PG14 stays PRESENT (no
# block/reinstall/new daemon); pure note → stderr only, never the stdout status token.
ga_warn_pg14_eol() {
  [[ -n "${GA_PG14_EOL_WARNED}" ]] && return 0
  GA_PG14_EOL_WARNED=1
  printf 'NOTE: PostgreSQL 14 reached end-of-life on 2026-11-12 and gets no more security fixes — migrate to PostgreSQL 15+ (pg_dumpall | psql, or pg_upgrade).\n' >&2
}

# GA_PG_TOO_OLD_WARNED — module-global one-shot guard for the too-old-PG upgrade GUIDE (same
# direct-main-shell persistence rationale as GA_PG14_EOL_WARNED).
GA_PG_TOO_OLD_WARNED=""

# ga_warn_pg_too_old — emit the unsupported (major < 14) PostgreSQL UPGRADE GUIDE once to STDERR.
# major<14 'wrong-version' is GUIDE-only (postgres add is absent-only) → GA never stacks a second
# postgresql@18 daemon over it (port 5432 collision); user upgrades first. Stderr only, no missing-set add.
ga_warn_pg_too_old() {
  [[ -n "${GA_PG_TOO_OLD_WARNED}" ]] && return 0
  GA_PG_TOO_OLD_WARNED=1
  printf 'GUIDE: PostgreSQL <14 detected (unsupported) — upgrade to 18 before continuing.\n' >&2
  printf '       GA will not auto-install a second daemon over it (port 5432 collision);\n' >&2
  printf '       migrate the existing cluster first (pg_dumpall | psql, or pg_upgrade), then re-run.\n' >&2
}

# ga_warn_postgres_version — ONE-SHOT PG version advisory for the installed psql, dispatching on
# numeric major: <14 → too-old UPGRADE guide, ==14 → EOL note, >=15 → nothing. MUST be called
# DIRECTLY in the main shell (preflight_build_summary), NEVER via $(...): the ga_warn_* once-guards
# are module globals a subshell could not persist. Stderr-only; the verdict token stays ga_detect_postgres'.
ga_warn_postgres_version() {
  command -v psql >/dev/null 2>&1 || return 0
  local major
  major="$(psql --version 2>/dev/null | ga_major_version)"
  if [[ -z "${major}" ]]; then
    return 0
  fi
  # NUMERIC compare (octal-safe), mirroring ga_detect_postgres's floor (single-SoT dispatch boundary).
  if [[ "${major}" -lt 14 ]]; then
    ga_warn_pg_too_old
  elif [[ "${major}" -eq 14 ]]; then
    ga_warn_pg14_eol
  fi
  return 0
}

# ga_detect_postgres — PostgreSQL presence verdict with a NUMERIC major FLOOR (>= 14):
#   absent           — no psql binary
#   wrong-version    — psql present but major < 14 (truly-old → GUIDE-only, never auto-reinstalled)
#   present-but-down — psql (>= 14) present but the server is not answering
#   present          — psql (>= 14) present AND the live-server probe passes
# PURE verdict (stdout-token only, NO warning side-effect): the < 14 upgrade guide + the
# == 14 EOL note fire ONCE from the main-shell layer (ga_warn_postgres_version), because
# this detect is always $(...)-invoked where an in-detect once-guard could not persist.
# Probe order: binary -> major floor -> live server on ${PG_SOCKET} (the engine's
# setup_database probes the same SoT, so detect + setup agree).
ga_detect_postgres() {
  # PGCONNECT_TIMEOUT-bounded detect connect: bound the CONNECT phase so a starting/half-dead cluster never blocks the render loop unbounded.
  # local -x reaches the $(...) psql child + auto-unsets on return; covers every psql connect in this fn; ~2s (libpq floors <2 at 2); bash-3.2 clean.
  # 2nd-tier hardening (out of scope here): lib/ga-db.sh db_exists probes (setup_database ~111, uninstall ~180) are also untimed.
  local -x PGCONNECT_TIMEOUT=2
  if ! command -v psql >/dev/null 2>&1; then
    printf 'absent\n'
    return 0
  fi
  local major
  major="$(psql --version 2>/dev/null | ga_major_version)"
  if [[ -z "${major}" ]]; then
    # unparseable version — FAIL-SAFE-SKIP: assume present rather than reinstall over a
    # working psql we just could not version-string.
    printf 'present\n'
    return 0
  fi
  if [[ "${major}" -lt 14 ]]; then
    # only truly-old majors (< 14) fail the gate, and the verdict is GUIDE-only (postgres
    # add is absent-only) — the user upgrades the existing cluster, GA never stacks a
    # second daemon. The upgrade GUIDE is emitted from the main-shell layer, not here.
    printf 'wrong-version\n'
    return 0
  fi
  # major >= 14 (incl. 14) is PRESENT — no reinstall/new daemon (a second pg collides on
  # port 5432). PG14's one-time EOL advisory fires from the main-shell layer, not here.
  # Fall through to the live-server probe.
  if ! psql -h "${PG_SOCKET}" -d postgres -tAc 'SELECT 1' >/dev/null 2>&1; then
    printf 'present-but-down\n'
    return 0
  fi
  printf 'present\n'
}

# ga_detect_postgres_role — peer-auth ROLE verdict, a SEPARATE probe from the
# server one (a live server can still lack the OS-user role the monitor's
# createdb path needs):
#   present          — a login role named `id -un` that can create databases exists
#   absent           — server live but that OS-user role is missing, may not log in or may not create databases
#   present-but-down — server not answering (cannot evaluate the role yet)
# Gated on a live server; reads catalog membership only, never credentials.
ga_detect_postgres_role() {
  # PGCONNECT_TIMEOUT-bounded connects: bound both connects on the role path (rolname query + the SELECT-1 re-probe) — see ga_detect_postgres.
  local -x PGCONNECT_TIMEOUT=2
  if ! command -v psql >/dev/null 2>&1; then
    printf 'present-but-down\n'
    return 0
  fi
  local osuser exists
  osuser="$(id -un)"
  # a login role that can create databases (superuser not required); rolname must equal the OS
  # user for peer auth.
  # SECURITY: bind the name via a psql VARIABLE (-v) + the :'rolename' quoted-substitution
  # form (safely single-quotes the value, so an apostrophe in the name never breaks out of
  # the SQL literal — parameterized binding, never concatenation; core-security.md).
  # Fed via STDIN (heredoc), NOT -c: psql does :'var' substitution only for SQL from
  # stdin/-f. A -c string is sent verbatim → literal ':' → syntax error → swallowed → a
  # false 'absent' for an existing role. Stdin keeps the parameterized binding executing.
  exists="$(
    psql -h "${PG_SOCKET}" -d postgres -v rolename="${osuser}" -tA 2>/dev/null <<'SQL' || true
SELECT 1 FROM pg_roles WHERE rolname=:'rolename' AND rolcanlogin AND (rolsuper OR rolcreatedb)
SQL
  )"
  if [[ -z "${exists}" ]]; then
    # distinguish "server down" from "role absent" via a trivial re-probe.
    if psql -h "${PG_SOCKET}" -d postgres -tAc 'SELECT 1' >/dev/null 2>&1; then
      printf 'absent\n'
    else
      printf 'present-but-down\n'
    fi
    return 0
  fi
  printf 'present\n'
}

# ga_detect_node — node verdict (MAJOR >= 24 floor; engines >=24):
#   absent        — no node binary
#   wrong-version — node present but major < 24 (the entry point offers node@24)
#   present       — node major >= 24 (24 is the CI-pinned default in monitor/.nvmrc; newer
#                   majors such as the current LTS are accepted rather than forcing a second,
#                   older node install alongside the user's own)
ga_detect_node() {
  if ! command -v node >/dev/null 2>&1; then
    printf 'absent\n'
    return 0
  fi
  local major
  major="$(node --version 2>/dev/null | ga_major_version)"
  if [[ -z "${major}" ]]; then
    # unparseable version — FAIL-SAFE-SKIP rather than reinstall over a working node.
    printf 'present\n'
    return 0
  fi
  if ((major < 24)); then
    printf 'wrong-version\n'
    return 0
  fi
  printf 'present\n'
}

# ga_detect_cli_tool — generic single-CLI presence verdict ('present'/'absent',
# exit 0). $1 = command name. The single binary-presence probe body; every other
# no-version-gate detect (bun, claude CLI) is a named wrapper over THIS, so the
# present/absent vocabulary + probe technique live in exactly one place.
ga_detect_cli_tool() {
  if command -v "$1" >/dev/null 2>&1; then
    printf 'present\n'
  else
    printf 'absent\n'
  fi
}

# ga_detect_bun — 'present'/'absent' bun-binary probe (greppable wrapper over
# ga_detect_cli_tool). No version gate (bun is install-or-not for this harness).
ga_detect_bun() {
  ga_detect_cli_tool bun
}

# ga_detect_sqlite_fts5 — sqlite3 CAPABILITY verdict gated on the FTS5 extension (NOT bare presence):
# the wiki needs sqlite3 + FTS5, and a stock-macOS sqlite3 can ship WITHOUT the FTS5 module. Verdict:
#   absent        — no sqlite3 binary at all
#   wrong-version — sqlite3 present but the FTS5 module is not compiled in
#   present       — sqlite3 present AND FTS5 is available
# Probe = a CHEAP read-only in-memory test: create a throwaway FTS5 virtual table in a `:memory:` db
# (no file/disk/server), exit 0 only when FTS5 is compiled in. Both non-present verdicts route the brew
# `sqlite` formula (built WITH FTS5) into the missing-set; a system sqlite3 that already has FTS5 is untouched.
ga_detect_sqlite_fts5() {
  if ! command -v sqlite3 >/dev/null 2>&1; then
    printf 'absent\n'
    return 0
  fi
  # in-memory FTS5 probe — no file, no mutation; exit 0 only when FTS5 is compiled in.
  if sqlite3 :memory: 'CREATE VIRTUAL TABLE t USING fts5(x)' >/dev/null 2>&1; then
    printf 'present\n'
    return 0
  fi
  # sqlite3 exists but lacks the FTS5 module — the wiki needs it, so the FTS5-enabled
  # brew formula is the fix. GUIDE the capability failure via the same missing-set path
  # a version gate uses (add on wrong-version), never a silent 'present' that would skip.
  printf 'wrong-version\n'
}

# GA_BREW_CLI_TOOLS — the CLI-tools set the brew batch may install. Each entry maps
# a probe COMMAND to its brew FORMULA via the "cmd:formula" form (most are 1:1; the
# split lets a future cmd!=formula case stay declarative). bash 3.2: plain indexed
# array (NO associative array). postgresql@18 / node@24 / bun are version-gated and
# sqlite is FTS5-CAPABILITY-gated (ga_detect_sqlite_fts5) above — all handled
# separately; this list is the genuinely-missing bare-presence utility set.
GA_BREW_CLI_TOOLS=(
  "tmux:tmux"
  "jq:jq"
  "git:git"
  "curl:curl"
  "lsof:lsof"
  "rsync:rsync"
)

# ga_brew_missing_set — echo (newline-separated) the brew FORMULA names that are
# genuinely missing, scanning the version-gated trio + the CLI-tools set. This is
# the EXACT missing-set the single grouped-consent brew batch installs. FAIL-SAFE:
# a tool already present (command -v) is NEVER added, so the batch only ever adds
# absent formulae. A version-gated dep (postgres/node) is added on absent OR
# wrong-version (the gate failed → reinstall the pinned formula).
ga_brew_missing_set() {
  local missing="" entry cmd formula verdict
  # Homebrew backend only — the apt backend has its own set (ga_apt_missing_set).
  [[ "$(ga_pkg_manager)" == "brew" ]] || return 0

  # postgresql@18 — fresh-install pin, added ONLY when postgres is truly ABSENT. ABSENT-ONLY (not
  # absent||wrong-version): a present-but-old (<14 → 'wrong-version') or present-but-down PG must NOT
  # auto-get a second @18 daemon (port 5432 collision) — those route to the GUIDE path. Contrast node@24
  # below (absent||wrong-version: keg-only node is parallel-installable; a postgres daemon is not).
  verdict="$(ga_detect_postgres)"
  if [[ "${verdict}" == "absent" ]]; then
    missing="${missing}postgresql@18"$'\n'
  fi

  # node@24 — add on absent OR wrong-version (a present node older than 24 fails the floor).
  verdict="$(ga_detect_node)"
  if [[ "${verdict}" == "absent" || "${verdict}" == "wrong-version" ]]; then
    missing="${missing}node@24"$'\n'
  fi

  # bun — add when absent.
  if [[ "$(ga_detect_bun)" == "absent" ]]; then
    missing="${missing}bun"$'\n'
  fi

  # sqlite — FTS5-CAPABILITY gate (NOT bare presence): add the brew formula (built WITH
  # FTS5) on absent OR wrong-version (sqlite3 present but no FTS5 module). A system
  # sqlite3 that already HAS FTS5 is 'present' and NEVER added — do not silently force
  # brew sqlite over a working capability. The wiki requires sqlite3 + FTS5.
  verdict="$(ga_detect_sqlite_fts5)"
  if [[ "${verdict}" == "absent" || "${verdict}" == "wrong-version" ]]; then
    missing="${missing}sqlite"$'\n'
  fi

  # CLI-tools set — add each genuinely-missing utility by its brew formula name.
  for entry in "${GA_BREW_CLI_TOOLS[@]}"; do
    cmd="${entry%%:*}"
    formula="${entry##*:}"
    if [[ "$(ga_detect_cli_tool "${cmd}")" == "absent" ]]; then
      missing="${missing}${formula}"$'\n'
    fi
  done

  # emit trimmed (strip a trailing newline so the caller gets a clean list)
  printf '%s' "${missing}"
}

# ga_cmd_brew_batch — the single `brew install` line for the missing-set, or empty
# when nothing is missing (the entry point then skips the brew step entirely). The
# formulae are space-joined onto one install invocation = one grouped consent.
ga_cmd_brew_batch() {
  local set_list joined
  set_list="$(ga_brew_missing_set)"
  if [[ -z "${set_list}" ]]; then
    printf ''
    return 0
  fi
  # join the newline set into a space-separated formula list (shared join idiom).
  joined="$(
    ga_join_lines <<EOF
${set_list}
EOF
  )"
  [[ -z "${joined}" ]] && {
    printf ''
    return 0
  }
  printf 'brew install %s\n' "${joined}"
}

# [4b] apt backend (Debian/Ubuntu) — the same detect-first contract as the brew batch

# GA_APT_CLI_TOOLS — probe COMMAND : apt PACKAGE pairs, the apt twin of GA_BREW_CLI_TOOLS.
GA_APT_CLI_TOOLS=(
  "tmux:tmux"
  "jq:jq"
  "git:git"
  "curl:curl"
  "lsof:lsof"
  "rsync:rsync"
)

# ga_apt_missing_set — echo (newline-separated) the apt PACKAGE names that are genuinely missing;
# empty off the apt backend. FAIL-SAFE like the brew set: a tool already on PATH is never added.
#   postgresql + postgresql-contrib — ABSENT-ONLY (a present-but-old or present-but-down server
#     never gets a second one stacked over it; contrib carries the extensions the schema creates).
#   sqlite3 — absent only. Debian/Ubuntu build it WITH FTS5; a present sqlite3 lacking FTS5 is not
#     something a reinstall of the same package fixes, so that case is listed for the user instead
#     (ga_manual_missing_set).
#   python3 / python3-venv / python3-pip — python3 when absent. While the python-libs step has
#     work: python3-venv when python3 cannot build a virtual environment (the step installs the
#     pinned packages into one), and pip when `python3 -m pip` cannot run (the step's user-site
#     fallback installs through it).
# NOT here: Node.js 24+ and bun — the stock apt repositories carry neither (ga_manual_missing_set).
ga_apt_missing_set() {
  local missing="" entry cmd pkg
  [[ "$(ga_pkg_manager)" == "apt" ]] || return 0

  if [[ "$(ga_detect_postgres)" == "absent" ]]; then
    missing="${missing}postgresql"$'\n'"postgresql-contrib"$'\n'
  fi
  if [[ "$(ga_detect_sqlite_fts5)" == "absent" ]]; then
    missing="${missing}sqlite3"$'\n'
  fi
  for entry in "${GA_APT_CLI_TOOLS[@]}"; do
    cmd="${entry%%:*}"
    pkg="${entry##*:}"
    if [[ "$(ga_detect_cli_tool "${cmd}")" == "absent" ]]; then
      missing="${missing}${pkg}"$'\n'
    fi
  done
  if ! command -v python3 >/dev/null 2>&1; then
    missing="${missing}python3"$'\n'"python3-venv"$'\n'"python3-pip"$'\n'
  elif [[ "$(ga_detect_python_libs)" != "present" ]]; then
    if [[ "$(ga_python_venv_supported)" != "yes" ]]; then
      missing="${missing}python3-venv"$'\n'
    fi
    if ! ga_python_run_from_root python3 -m pip --version >/dev/null 2>&1; then
      missing="${missing}python3-pip"$'\n'
    fi
  fi
  printf '%s' "${missing}"
}

# ga_manual_missing_set — echo (newline-separated, human-readable) what the selected package
# manager CANNOT install, i.e. what the user installs by hand before the preflight can continue.
# Empty on the Homebrew backend (brew carries the whole set).
#   apt  — Node.js 24+ and bun (not in the stock repositories), a sqlite3 without FTS5.
#   none — everything missing: no package manager is guessed on an unrecognized system.
ga_manual_missing_set() {
  local pm missing="" verdict entry cmd
  pm="$(ga_pkg_manager)"
  [[ "${pm}" != "brew" ]] || return 0

  verdict="$(ga_detect_node)"
  if [[ "${verdict}" == "absent" || "${verdict}" == "wrong-version" ]]; then
    missing="${missing}Node.js 24 or newer, with npm (https://nodejs.org/en/download)"$'\n'
  fi
  if [[ "$(ga_detect_bun)" == "absent" ]]; then
    missing="${missing}bun (https://bun.sh)"$'\n'
  fi
  verdict="$(ga_detect_sqlite_fts5)"
  if [[ "${verdict}" == "wrong-version" || ("${pm}" == "none" && "${verdict}" == "absent") ]]; then
    missing="${missing}sqlite3 built with the FTS5 extension"$'\n'
  fi
  [[ "${pm}" == "none" ]] || {
    printf '%s' "${missing}"
    return 0
  }

  verdict="$(ga_detect_postgres)"
  if [[ "${verdict}" == "absent" ]]; then
    missing="${missing}PostgreSQL 14 or newer — server and client tools (psql, createdb, pg_dump, pg_isready), running, with a login role named $(id -un) that can create databases"$'\n'
  elif [[ "${verdict}" == "present-but-down" ]]; then
    missing="${missing}a running PostgreSQL server reachable through ${PG_SOCKET}, with a login role named $(id -un) that can create databases (set GA_PG_SOCKET when its socket directory is elsewhere)"$'\n'
  elif [[ "${verdict}" == "present" && "$(ga_detect_postgres_role)" == "absent" ]]; then
    missing="${missing}a PostgreSQL login role named $(id -un) that can create databases"$'\n'
  fi
  for entry in "${GA_APT_CLI_TOOLS[@]}"; do
    cmd="${entry%%:*}"
    if [[ "$(ga_detect_cli_tool "${cmd}")" == "absent" ]]; then
      missing="${missing}${cmd}"$'\n'
    fi
  done
  if ! command -v python3 >/dev/null 2>&1; then
    missing="${missing}python3 with pip"$'\n'
  fi
  printf '%s' "${missing}"
}

# ga_apt_bootstrap_needed — 'yes' when the apt step has work: a package to install, a PostgreSQL
# server to start, or the peer-auth role to create or give CREATEDB. 'no' off the apt backend.
ga_apt_bootstrap_needed() {
  if [[ "$(ga_pkg_manager)" != "apt" ]]; then
    printf 'no\n'
  elif [[ -n "$(ga_apt_missing_set)" || "$(ga_detect_postgres)" == "present-but-down" ||
    "$(ga_detect_postgres_role)" == "absent" ]]; then
    printf 'yes\n'
  else
    printf 'no\n'
  fi
}

# ga_root_prefix — 'sudo ' when a root step needs sudo (not already root), else empty. `id -u`, not
# ${EUID}: a PATH probe, so the consent summary and the workers below always agree.
ga_root_prefix() {
  if [[ "$(id -u 2>/dev/null)" == "0" ]]; then
    printf ''
  else
    printf 'sudo '
  fi
}

# ga_label_apt_bootstrap — the consent-summary lines for the apt step, one per thing it will do
# (the package install, the service start, the role); empty when it has no work.
ga_label_apt_bootstrap() {
  local set_list joined pg_verdict sudo_prefix
  [[ "$(ga_apt_bootstrap_needed)" == "yes" ]] || return 0
  sudo_prefix="$(ga_root_prefix)"
  set_list="$(ga_apt_missing_set)"
  if [[ -n "${set_list}" ]]; then
    joined="$(
      ga_join_lines <<EOF
${set_list}
EOF
    )"
    printf '%sapt-get update && %sapt-get install -y %s\n' "${sudo_prefix}" "${sudo_prefix}" "${joined}"
  fi
  pg_verdict="$(ga_detect_postgres)"
  if [[ "${pg_verdict}" == "absent" || "${pg_verdict}" == "present-but-down" ]]; then
    printf 'start the PostgreSQL service if it is not running (%ssystemctl start postgresql)\n' "${sudo_prefix}"
  elif [[ "$(ga_detect_postgres_role)" != "absent" ]]; then
    return 0
  fi
  printf 'create the PostgreSQL role %s if it is missing (as the postgres system user); give it CREATEDB if it exists without that right\n' "$(id -un)"
}

# ga_as_root / ga_as_postgres — run one command as root / as the postgres system user. sudo
# unless already root; a root caller reaches postgres through runuser (no sudo needed or assumed).
ga_as_root() {
  if [[ "$(id -u 2>/dev/null)" == "0" ]]; then
    "$@"
  else
    sudo "$@"
  fi
}
ga_as_postgres() {
  if [[ "$(id -u 2>/dev/null)" == "0" ]] && command -v runuser >/dev/null 2>&1; then
    runuser -u postgres -- "$@"
  else
    sudo -u postgres "$@"
  fi
}

# ga_apt_pg_start — start the packaged PostgreSQL service: systemd first, the SysV `service`
# wrapper second (a container or WSL host without a running systemd). A psql client with no
# server package reads present-but-down too; the server is NOT auto-installed over that verdict
# (it cannot be told apart from a stopped server GA must not double up), so the failure names it.
ga_apt_pg_start() {
  if command -v systemctl >/dev/null 2>&1 && ga_as_root systemctl start postgresql; then
    return 0
  fi
  if command -v service >/dev/null 2>&1 && ga_as_root service postgresql start; then
    return 0
  fi
  printf 'could not start the PostgreSQL service (tried systemctl and service) — start it, then re-run.\n' >&2
  printf 'when only the client tools are installed, install the server first: %sapt-get install postgresql postgresql-contrib\n' \
    "$(ga_root_prefix)" >&2
  return 1
}

# ga_apt_bootstrap — the apt backend's ONE consented step, IN-PROCESS (a guarded multi-statement
# sequence cannot be a word-split argv; same token pattern as ga_homebrew_install): install the
# missing packages, start PostgreSQL when it is not accepting connections, create the peer-auth
# role. Each part re-detects first, so a re-run does only what is still missing. sudo prompts on
# the terminal — the entry point runs this step unframed, like the Homebrew installer.
ga_apt_bootstrap() {
  local pkgs=() line set_list
  set_list="$(ga_apt_missing_set)"
  while IFS= read -r line; do
    [[ -n "${line}" ]] && pkgs+=("${line}")
  done <<EOF
${set_list}
EOF
  if [[ "${#pkgs[@]}" -gt 0 ]]; then
    ga_fetch_note "apt packages ($(
      ga_join_lines <<EOF
${set_list}
EOF
    ))" "the configured apt repositories"
    ga_as_root apt-get update || return 1
    ga_as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y "${pkgs[@]}" || return 1
    hash -r
  fi
  if [[ "$(ga_detect_postgres)" == "present-but-down" ]]; then
    ga_apt_pg_start || return 1
    # Wait only through pg_isready (needs no role): the psql fallback inside ga_pg_wait_ready
    # cannot pass on a fresh cluster before the role below exists.
    if command -v pg_isready >/dev/null 2>&1; then
      ga_pg_wait_ready || {
        printf 'PostgreSQL did not accept connections on %s — set GA_PG_SOCKET when its socket directory is elsewhere\n' "${PG_SOCKET}" >&2
        return 1
      }
    fi
  fi
  if [[ "$(ga_detect_postgres_role)" != "present" ]]; then
    # as the postgres system user: a fresh Debian/Ubuntu cluster has no other role yet, so the
    # invoking user cannot connect to create its own
    ga_pg_ensure_role ga_as_postgres || return 1
  fi
}

# ga_cmd_apt_bootstrap — emit the one-word function token ga_apt_bootstrap for in-process run_step.
ga_cmd_apt_bootstrap() {
  printf 'ga_apt_bootstrap\n'
}

# [5] PostgreSQL service + peer-auth role command strings

# ga_pg_installed_major — resolve the installed PostgreSQL major at RUNTIME so the service-start
# builder NAMES the actual formula (PG14-down → 14, fresh @18 → 18), never a hardcoded pin. psql-client
# FIRST (authoritative for a present-but-down server the detect already gated), then the HIGHEST
# brew-installed postgresql@N (covers a keg-only @N whose psql is not yet on PATH). Empty → caller pins.
ga_pg_installed_major() {
  local major brew_major
  if command -v psql >/dev/null 2>&1; then
    major="$(psql --version 2>/dev/null | ga_major_version)"
    if [[ -n "${major}" ]]; then
      printf '%s' "${major}"
      return 0
    fi
  fi
  if command -v brew >/dev/null 2>&1; then
    # highest installed postgresql@N major (newest keg wins when several coexist).
    brew_major="$(brew list --versions 2>/dev/null | sed -n 's/^postgresql@\([0-9][0-9]*\).*/\1/p' | sort -rn | head -n1 || true)"
    printf '%s' "${brew_major}"
    return 0
  fi
  printf ''
}

# ga_pg_keg_major — resolve the PostgreSQL major to KEG-PATH-inject: the HIGHEST installed brew
# postgresql@N keg. DISTINCT from ga_pg_installed_major (which is psql-client-FIRST, for NAMING the
# service to start): the keg-inject purpose is to prepend a freshly-installed keg's bin to PATH, so
# a stale lower-major psql already on PATH must NOT decide the inject — that would prepend the wrong
# (or a non-existent) keg. brew-keg-first is therefore correct HERE. Empty when no brew postgresql@N
# keg is installed (the caller then injects the fresh-install pin, whose keg-inject self-guards on
# formula presence → a no-op when even the pin is absent). Read-only (brew list), always exit 0.
ga_pg_keg_major() {
  local brew_major
  if command -v brew >/dev/null 2>&1; then
    brew_major="$(brew list --versions 2>/dev/null | sed -n 's/^postgresql@\([0-9][0-9]*\).*/\1/p' | sort -rn | head -n1 || true)"
    printf '%s' "${brew_major}"
    return 0
  fi
  printf ''
}

# ga_cmd_pg_service_start — start (idempotent) the installed postgresql@N brew service,
# N resolved at runtime (ga_pg_installed_major) — never a hardcoded @14 — so a
# present-but-down PG14 emits @14 and a freshly-installed @18 emits @18. `brew services
# start` is a no-op when already running, so it is safe to emit on present-but-down.
ga_cmd_pg_service_start() {
  local major
  major="$(ga_pg_installed_major)"
  # default to the fresh-install pin (B1) when nothing resolves — the post-consent
  # install just added postgresql@18 but its keg-only psql is not yet on PATH.
  [[ -z "${major}" ]] && major="18"
  printf 'brew services start postgresql@%s\n' "${major}"
}

# ga_cmd_pg_service_restart — RESTART (not just start) the installed postgresql@N brew
# service, N resolved at runtime (ga_pg_installed_major) — never a hardcoded pin. Used by
# the foreign/broken-pg guard: a brew-managed server that ANSWERS but REJECTS
# `SET timezone='UTC'` needs a full restart (a plain `brew services start` is a no-op on an
# already-running server, so it would NOT clear the broken state). Same runtime-major +
# default-18 resolution as ga_cmd_pg_service_start.
ga_cmd_pg_service_restart() {
  local major
  major="$(ga_pg_installed_major)"
  [[ -z "${major}" ]] && major="18"
  printf 'brew services restart postgresql@%s\n' "${major}"
}

# ga_pg_data_dir — echo the brew postgresql@N cluster DATA DIR, N resolved via
# ga_pg_keg_major (brew-keg-first — the keg just installed, NOT a stale psql on PATH),
# defaulting to the fresh-install pin @18 when none resolves. Path convention is Homebrew's
# `<prefix>/var/postgresql@N` (the same dir `brew services start postgresql@N` boots from).
# Empty when no brew prefix resolves (the caller then treats it as "nothing to initialize").
# Read-only, always exit 0.
ga_pg_data_dir() {
  local major prefix
  major="$(ga_pg_keg_major)"
  [[ -z "${major}" ]] && major="18"
  prefix="$(ga_brew_prefix)"
  [[ -z "${prefix}" ]] && {
    printf ''
    return 0
  }
  printf '%s/var/postgresql@%s' "${prefix}" "${major}"
}

# ga_pg_data_dir_initialized — 'yes'/'no' on whether the brew postgresql@N cluster data dir is ALREADY
# initialized, keyed on the PG_VERSION marker initdb writes. 'yes' (initdb SKIPPED) in two cases: (1) no
# brew postgresql@N keg — a system/non-brew cluster owns its own data dir, so GA must NOT initdb an
# unused brew path; (2) the keg's data dir already has PG_VERSION. 'no' ONLY when a brew keg exists but
# lacks the marker — the confirmed "@18 install aborted" bug (`brew install postgresql@18` pours binaries
# but post_install fails to init the data dir). Read-only, always exit 0.
ga_pg_data_dir_initialized() {
  local major dir
  major="$(ga_pg_keg_major)"
  # no brew keg to own → nothing for GA to initialize (skip the initdb step).
  if [[ -z "${major}" ]]; then
    printf 'yes\n'
    return 0
  fi
  dir="$(ga_pg_data_dir)"
  if [[ -n "${dir}" && -f "${dir}/PG_VERSION" ]]; then
    printf 'yes\n'
  else
    printf 'no\n'
  fi
}

# ga_pg_initdb — IN-PROCESS fallback init of an UNINITIALIZED brew postgresql@N cluster data dir
# (the confirmed "@18 install aborted": `brew install postgresql@18` errors post_install with "unknown
# install step: init_data_dir" on older Homebrew → binaries pour but the data dir is never made → no
# server/socket → the install hangs at the monitor health gate). Runs `initdb -D <datadir> --encoding=UTF8`.
# In-process (word-split argv can't express a guarded multi-statement command; same pattern as ga_pg_ensure_role).
# SELF-GUARDED + NON-DESTRUCTIVE: an existing PG_VERSION → already initialized, hard-skip (re-initdb over
# live data is DESTRUCTIVE); a missing brew prefix is a non-fatal no-op.
ga_pg_initdb() {
  local dir
  dir="$(ga_pg_data_dir)"
  if [[ -z "${dir}" ]]; then
    printf 'ga_pg_initdb: no brew prefix resolved — skipping initdb (nothing to initialize)\n' >&2
    return 0
  fi
  # DESTRUCTIVE-GUARD: never re-initdb over an already-initialized cluster.
  if [[ -f "${dir}/PG_VERSION" ]]; then
    printf 'ga_pg_initdb: %s already initialized (PG_VERSION present) — skipping\n' "${dir}" >&2
    return 0
  fi
  # peer for the Unix socket (the OS user reaches only its own role), scram for TCP (no role has a
  # password, so a TCP login fails), and a conf block that turns TCP off and makes the socket owner-only.
  initdb -D "${dir}" --encoding=UTF8 --auth-local=peer --auth-host=scram-sha-256 || return 1
  ga_pg_conf_block >>"${dir}/postgresql.conf"
}

# ga_pg_conf_block — the postgresql.conf settings GA's apps need and nothing more: they connect only over
# the Unix socket as the OS user (monitor DATABASE_URL host=/tmp, psycopg "dbname=glass_atrium"), so TCP is
# off and the socket file admits its owner alone (the socket dir stays /tmp, where every client looks).
ga_pg_conf_block() {
  printf '%s\n' '' '# Glass Atrium: Unix socket only, and only its owner may open it.' \
    "listen_addresses = ''" 'unix_socket_permissions = 0700'
}

# ga_pg_hba_body — the pg_hba.conf ga_pg_harden writes: socket logins by peer (OS user = role name),
# TCP logins only with a password (scram), replication the same.
ga_pg_hba_body() {
  cat <<'HBA'
# Written by Glass Atrium: socket logins by peer, TCP logins only with a password.
# The previous file is kept beside this one as pg_hba.conf.ga-backup-<epoch>.
# TYPE  DATABASE     USER  ADDRESS        METHOD
local   all          all                  peer
local   replication  all                  peer
host    all          all   127.0.0.1/32   scram-sha-256
host    all          all   ::1/128        scram-sha-256
host    replication  all   127.0.0.1/32   scram-sha-256
host    replication  all   ::1/128        scram-sha-256
HBA
}

# ga_cmd_pg_initdb — emit the one-word function token ga_pg_initdb for in-process run_step (worker above).
ga_cmd_pg_initdb() {
  printf 'ga_pg_initdb\n'
}

# ga_detect_postgres_utc — DISCRIMINATING liveness verdict a plain SELECT-1 'present' misses:
#   ok     — server answers the socket AND accepts `SET timezone='UTC'`
#   broken — server ANSWERS SELECT 1 but REJECTS `SET timezone='UTC'` (pg 22023 invalid_parameter_value;
#            e.g. an orphaned postmaster from a now-deleted keg that lost its tzdata). ga_detect_postgres
#            reports 'present' for this squatter (SELECT 1 succeeds), so service/role steps would trust it —
#            then the monitor's UTC-gated pool (POOL_STARTUP_OPTIONS="-c timezone=UTC") FATALs the 30s gate.
#   down   — no server on the socket (the normal absent/present-but-down path handles it, no false 'broken').
# Read-only, single-token, exit 0. Same PG_SOCKET SoT; ON_ERROR_STOP=1 makes the UTC SET a real non-zero on rejection.
ga_detect_postgres_utc() {
  # PGCONNECT_TIMEOUT-bounded connects: bound both connects here (SELECT-1 + the SET timezone='UTC' probe) — see ga_detect_postgres.
  local -x PGCONNECT_TIMEOUT=2
  if ! command -v psql >/dev/null 2>&1; then
    printf 'down\n'
    return 0
  fi
  if ! psql -h "${PG_SOCKET}" -d postgres -tAc 'SELECT 1' >/dev/null 2>&1; then
    printf 'down\n'
    return 0
  fi
  if psql -h "${PG_SOCKET}" -d postgres -v ON_ERROR_STOP=1 -tAc "SET timezone='UTC'" >/dev/null 2>&1; then
    printf 'ok\n'
  else
    printf 'broken\n'
  fi
}

# ga_pg_wait_ready — BOUNDED in-process poll for a live PostgreSQL server on the peer-auth socket,
# run AFTER an attempted service start. `brew services start` returns BEFORE the postmaster accepts
# connections, so the role detect + setup_database would race a not-yet-ready server (spurious
# 'present-but-down' / failed first connect). Polls until the server answers or a HARD ~15s WALL-CLOCK
# ceiling (SECONDS-delta) elapses (non-zero on timeout). Wall-clock, NOT an iteration count: each poll's
# probe can itself cost up to PGCONNECT_TIMEOUT, so an N-iteration bound drifted to ~3N s worst case; the
# SECONDS anchor caps true elapsed time. The ceiling is MANDATORY — an unbounded until-loop is itself a
# NEW infinite-hang path (the class this preflight hardens against). pg_isready is the cheap probe; a
# psql SELECT 1 on ${PG_SOCKET} is the fallback for a minimal libpq without pg_isready (same verdict
# boundary as ga_detect_postgres). In-process; bash 3.2 clean (SECONDS builtin, no fractional read -t).
ga_pg_wait_ready() {
  # PGCONNECT_TIMEOUT-bounded connect: bound the psql SELECT-1 fallback connect so a single poll iteration can never block past the deadline — see ga_detect_postgres.
  local -x PGCONNECT_TIMEOUT=2
  local ceiling="${GA_PG_WAIT_TIMEOUT_SECS:-15}"
  local started="${SECONDS}"
  while [[ "$((SECONDS - started))" -lt "${ceiling}" ]]; do
    if command -v pg_isready >/dev/null 2>&1; then
      if pg_isready -h "${PG_SOCKET}" >/dev/null 2>&1; then
        return 0
      fi
    elif psql -h "${PG_SOCKET}" -d postgres -tAc 'SELECT 1' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# ga_pg_ensure_role [RUNNER…] — IDEMPOTENT create of the OS-user peer-auth role (createuser exits 1
# on an existing role — no --if-not-exists — which would block the install). An existing login role that
# may not create databases is given CREATEDB, with one line that says so; any other existing role is left
# as it is, one barred from logging in included.
# A refused grant (without a RUNNER the role itself asks) is no failure: a database an administrator made
# needs no CREATEDB. One WARN: line then carries the statement for a superuser.
# RUNNER is the command the psql call runs under: none → psql as the invoking user; ga_as_postgres →
# psql as the postgres system user. Both paths send the same statements.
# Mechanism: a stdin-fed query interpolates :'rolename' (the -c path does NOT — see ga_detect_postgres_role),
# then \gexec runs the generated CREATE ROLE only when the SELECT yields a row (role ABSENT). format('%I',…)
# server-side quote-idents the name (injection-safe; name = `id -un` for peer-auth OS-user mapping).
# ON_ERROR_STOP=1 makes a genuine psql/SQL error a real non-zero (loud-fail).
# The role it creates is LOGIN CREATEDB, never SUPERUSER — it owns the databases it creates (the
# monitor's migrations need only trusted extensions; pg_bigm is optional and skipped when refused). On a
# Homebrew cluster the OS user is already initdb's bootstrap superuser, so nothing is created there.
ga_pg_ensure_role() {
  local osuser
  osuser="$(id -un)"
  # -h ${PG_SOCKET}: the same peer-auth socket dir the detect probes (single SoT).
  ${1+"$@"} psql -h "${PG_SOCKET}" -d postgres -v ON_ERROR_STOP=1 -v rolename="${osuser}" -q <<'SQL'
SELECT format('CREATE ROLE %I LOGIN CREATEDB NOSUPERUSER', :'rolename')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'rolename')
\gexec
SELECT EXISTS (
  SELECT 1 FROM pg_roles
  WHERE rolname = :'rolename' AND rolcanlogin AND NOT rolsuper AND NOT rolcreatedb
) AS lacks_createdb
\gset
\if :lacks_createdb
\set ON_ERROR_STOP 0
ALTER ROLE :"rolename" CREATEDB;
\if :ERROR
\warn WARN: PostgreSQL role :rolename still may not create databases. To allow it, run this as a PostgreSQL superuser: ALTER ROLE :"rolename" CREATEDB;
\else
\echo PostgreSQL role :rolename may create databases now (CREATEDB was missing)
\endif
\endif
SQL
}

# ga_cmd_pg_create_role — emit the one-word function token ga_pg_ensure_role for in-process
# run_step (worker above; a stdin-fed psql cannot be a word-split one-line argv).
ga_cmd_pg_create_role() {
  printf 'ga_pg_ensure_role\n'
}

# ga_detect_pg_exposure — whether a process running as ANOTHER local user can log in without a password:
#   ok          — no trust rule is reachable by another user
#   exposed:<r> — r is tcp-trust (a trust rule for TCP while the server listens on TCP) and/or
#                 socket-trust (a trust rule for the socket while the socket file admits other users)
#   unknown     — the server answered but the rules could not be read (pg_hba_file_rules needs a superuser)
#   down        — no server on ${PG_SOCKET}
# Read-only, single token, exit 0.
ga_detect_pg_exposure() {
  local -x PGCONNECT_TIMEOUT=2
  local row listen perms host_trust local_trust reasons=""
  if ! command -v psql >/dev/null 2>&1 || ! psql -h "${PG_SOCKET}" -d postgres -tAc 'SELECT 1' >/dev/null 2>&1; then
    printf 'down\n'
    return 0
  fi
  row="$(psql -h "${PG_SOCKET}" -d postgres -v ON_ERROR_STOP=1 -tA -F '|' 2>/dev/null <<'SQL'
SELECT current_setting('listen_addresses'),
       current_setting('unix_socket_permissions'),
       (SELECT count(*) FROM pg_hba_file_rules WHERE auth_method = 'trust' AND type LIKE 'host%'),
       (SELECT count(*) FROM pg_hba_file_rules WHERE auth_method = 'trust' AND type = 'local')
SQL
  )" || row=""
  IFS='|' read -r listen perms host_trust local_trust <<<"${row}"
  if [[ ! "${host_trust}" =~ ^[0-9]+$ || ! "${local_trust}" =~ ^[0-9]+$ || ! "${perms}" =~ ^0?[0-7]{3,4}$ ]]; then
    printf 'unknown\n'
    return 0
  fi
  if [[ -n "${listen//[[:space:]]/}" && "${host_trust}" -gt 0 ]]; then reasons="tcp-trust"; fi
  # the last octal digit is "others"; the group digit too, since GA never sets a group on the socket
  if [[ "${local_trust}" -gt 0 && ! "${perms}" =~ 00$ ]]; then reasons="${reasons}${reasons:+,}socket-trust"; fi
  if [[ -n "${reasons}" ]]; then printf 'exposed:%s\n' "${reasons}"; else printf 'ok\n'; fi
}

# ga_pg_harden_guide — how to restrict a cluster GA will not change itself ($1 = why it will not).
ga_pg_harden_guide() {
  printf 'WARN: PostgreSQL lets other local users log in without a password (%s), and GA will not change\n' "$(ga_detect_pg_exposure)" >&2
  printf '      this cluster itself: %s.\n' "$1" >&2
  printf '      To restrict it: in pg_hba.conf replace every "trust" method with "peer" (local) or\n' >&2
  printf '      "scram-sha-256" (host); in postgresql.conf set listen_addresses = '"''"' (or keep\n' >&2
  printf '      localhost with passwords) and unix_socket_permissions = 0700; then restart the server.\n' >&2
}

# ga_pg_harden — restrict GA's own Homebrew cluster to the owner, for fresh and existing installs:
# pg_hba.conf → ga_pg_hba_body (the old file kept as pg_hba.conf.ga-backup-<epoch>, mode 600),
# ALTER SYSTEM listen_addresses='' and unix_socket_permissions=0700, then a restart and a re-check.
# Changes only a cluster that (a) is the brew postgresql@N keg's data dir GA manages, and (b) holds no
# database but postgres, template0/1 and glass_atrium*: another program's database may rely on TCP or
# trust, so that cluster gets the guide instead. GA_PG_HARDEN=0 skips it (the guide still prints).
# postgresql.auto.conf, which ALTER SYSTEM rewrites, is kept the same way: a refused ALTER SYSTEM and a
# restart that does not come back both put the two files back whole and fail loudly.
ga_pg_harden() {
  local -x PGCONNECT_TIMEOUT=5
  local verdict major dir live_dir others hba hba_new backup settings settings_backup
  local -a psql_s
  verdict="$(ga_detect_pg_exposure)"
  case "${verdict}" in
    ok | down) return 0 ;;
    unknown)
      printf 'NOTE: PostgreSQL access rules could not be read (not a superuser?) — run '"'"'glass-atrium doctor'"'"' after checking pg_hba.conf for "trust".\n' >&2
      return 0
      ;;
    *) : ;;
  esac
  if [[ "${GA_PG_HARDEN:-1}" == "0" ]]; then
    ga_pg_harden_guide "GA_PG_HARDEN=0 is set"
    return 0
  fi
  major="$(ga_pg_keg_major)"
  dir="$(ga_pg_data_dir)"
  psql_s=(psql -h "${PG_SOCKET}" -d postgres -v ON_ERROR_STOP=1 -tA)
  live_dir="$("${psql_s[@]}" -c 'SHOW data_directory' 2>/dev/null)" || live_dir=""
  if [[ -z "${major}" || -z "${dir}" || -z "${live_dir}" ]] \
    || [[ "$(cd -P -- "${dir}" 2>/dev/null && pwd -P)" != "$(cd -P -- "${live_dir}" 2>/dev/null && pwd -P)" ]]; then
    ga_pg_harden_guide "the running server is not the Homebrew postgresql@${major:-N} cluster GA manages"
    return 0
  fi
  others="$("${psql_s[@]}" -c "SELECT string_agg(datname, ' ' ORDER BY datname) FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1') AND datname !~ '^glass_atrium(_[a-z0-9_]+)?\$'" 2>/dev/null)" || {
    ga_pg_harden_guide "its database list could not be read"
    return 0
  }
  if [[ -n "${others}" ]]; then
    ga_pg_harden_guide "it also holds other databases (${others}) that may rely on the current access rules"
    return 0
  fi
  hba="$("${psql_s[@]}" -c 'SHOW hba_file' 2>/dev/null)" || hba=""
  if [[ -z "${hba}" || ! -f "${hba}" || -L "${hba}" || ! -O "${hba}" ]]; then
    ga_pg_harden_guide "its pg_hba.conf (${hba:-unknown}) is not a regular file this user owns"
    return 0
  fi
  backup="${hba}.ga-backup-$(date +%s)"
  cp -p -- "${hba}" "${backup}" && chmod -- 600 "${backup}" || return 1
  settings="${dir}/postgresql.auto.conf"
  settings_backup="${settings}.ga-backup-${backup##*-}"
  # the server reads a missing file as an empty one
  [[ -e "${settings}" ]] || (umask 077 && : >"${settings}") || return 1
  cp -p -- "${settings}" "${settings_backup}" || return 1
  hba_new="${hba}.ga-new"
  if ! (umask 077 && ga_pg_hba_body >"${hba_new}" && mv -f -- "${hba_new}" "${hba}"); then
    if ga_guard_path "${hba_new}"; then rm -f -- "${hba_new:?}"; fi
    return 1
  fi
  if ! "${psql_s[@]}" -q >/dev/null 2>&1 <<'SQL'; then
ALTER SYSTEM SET listen_addresses = '';
ALTER SYSTEM SET unix_socket_permissions = '0700';
SQL
    printf 'ga_pg_harden: ALTER SYSTEM failed\n' >&2
    ga_pg_access_restore "${hba}" "${backup}" "${settings}" "${settings_backup}"
    return 1
  fi
  # listen_addresses and unix_socket_permissions take effect only at a restart
  if ! ga_pg_restart "${major}" "${dir}" || ! ga_pg_wait_ready; then
    ga_pg_access_restore "${hba}" "${backup}" "${settings}" "${settings_backup}"
    ga_pg_restart "${major}" "${dir}" >/dev/null 2>&1 || true
    printf 'ga_pg_harden: the server did not come back after the restart with the new access settings; start it with: brew services restart postgresql@%s\n' "${major}" >&2
    return 1
  fi
  verdict="$(ga_detect_pg_exposure)"
  if [[ "${verdict}" == exposed:* ]]; then
    printf 'ga_pg_harden: still %s after the restart — check %s by hand\n' "${verdict}" "${hba}" >&2
    return 1
  fi
  printf 'PostgreSQL restricted to this user: socket only (peer), TCP off, socket mode 0700 (old files: %s, %s)\n' "${backup}" "${settings_backup}" >&2
  return 0
}

# ga_pg_access_restore FILE COPY [FILE COPY…] — put each FILE back from its COPY, one line for each; a
# failed write names the COPY to put back by hand. The last line names what the old rules allow.
ga_pg_access_restore() {
  while [[ $# -ge 2 ]]; do
    if cp -p -- "$2" "$1"; then
      printf 'ga_pg_harden: %s restored from %s\n' "$1" "$2" >&2
    else
      printf 'ga_pg_harden: %s NOT restored — copy %s over it before the server starts again\n' "$1" "$2" >&2
    fi
    shift 2
  done
  printf 'ga_pg_harden: with the old rules other local users can log in to PostgreSQL without a password — once the cause is fixed, run: glass-atrium pg-harden\n' >&2
}

# ga_pg_restart — restart the brew postgresql@$1 cluster at $2: through brew services when it manages the
# server (launchd would otherwise restart it behind pg_ctl's back), else pg_ctl.
ga_pg_restart() {
  if command -v brew >/dev/null 2>&1 && brew services list 2>/dev/null | grep -qE "^postgresql@$1[[:space:]]+started"; then
    brew services restart "postgresql@$1" >/dev/null 2>&1
  else
    pg_ctl -D "$2" restart -m fast -w -s >/dev/null 2>&1
  fi
}

# [6] claude CLI binary (AUTO-WITH-CONSENT, npm -g)

# ga_detect_claude_cli — 'present'/'absent' claude-binary probe. 'present' when claude
# is on PATH (npm-global install) OR at the native-installer location
# (~/.local/bin/claude), which a bare ga_detect_cli_tool PATH probe alone misses. No
# version gate; single-token stdout + exit-0 contract preserved.
ga_detect_claude_cli() {
  if command -v claude >/dev/null 2>&1 || [[ -x "${HOME}/.local/bin/claude" ]]; then
    printf 'present\n'
  else
    printf 'absent\n'
  fi
}

# ga_claude_native_install <version> — download the official native installer to a file and run it
# (→ ~/.local/bin/claude) only when the file has the recorded sha256 (GA_CLAUDE_INSTALL_SHA256). A
# failed fetch, another script under the same address and a machine with no sha256 tool each print one
# line and return non-zero with nothing run; otherwise the installer's own status.
# WARN: at the start of a line → classify_step_log shows it whatever the step's status (the npm fallback
# ends the step with success).
ga_claude_native_install() {
  local version="$1" script digest rc=1
  script="$(mktemp)" || return 1
  if ! curl -fsSL -o "${script}" "${GA_CLAUDE_INSTALL_URL}"; then
    printf 'claude CLI installer download failed: %s\n' "${GA_CLAUDE_INSTALL_URL}" >&2
  elif ! digest="$(ga_sha256_stdin <"${script}")"; then
    printf 'WARN: claude CLI installer not run: no shasum or sha256sum here to check it against its recorded sha256\n' >&2
  elif [[ "${digest}" != "${GA_CLAUDE_INSTALL_SHA256}" ]]; then
    printf 'WARN: claude CLI installer not run: the download from %s has sha256 %s, not the recorded %s\n' \
      "${GA_CLAUDE_INSTALL_URL}" "${digest}" "${GA_CLAUDE_INSTALL_SHA256}" >&2
  else
    # /dev/null: the program the installer starts would otherwise take over the step's terminal
    rc=0
    /bin/bash "${script}" "${version}" </dev/null || rc=$?
  fi
  if ga_guard_path "${script}"; then rm -f -- "${script:?}"; fi
  return "${rc}"
}

# ga_claude_install — install the claude CLI in-process (the same token pattern as
# ga_pg_ensure_role): PRIMARY the checked native installer, FALLBACK the global npm package when
# that did not install. Both install the pinned GA_CLAUDE_CLI_VERSION.
ga_claude_install() {
  local version="${GA_CLAUDE_CLI_VERSION}"
  ga_fetch_note "the claude CLI ${version} installer" "${GA_CLAUDE_INSTALL_URL}"
  if ga_claude_native_install "${version}"; then
    return 0
  fi
  # node@24's npm is on PATH by this point in preflight
  ga_fetch_note "${GA_CLAUDE_NPM_PACKAGE}@${version}" "the npm registry (npm i -g)"
  npm i -g "${GA_CLAUDE_NPM_PACKAGE}@${version}"
}

# ga_cmd_claude_cli_install — emit the one-word function token ga_claude_install for in-process
# run_step (worker above; a check between download and run cannot be a word-split single-line argv).
ga_cmd_claude_cli_install() {
  printf 'ga_claude_install\n'
}

# [7] claude AUTH (GUIDE-USER HARD GATE)

# ga_detect_claude_auth — authentication verdict via AUTHORITATIVE-FIRST signals, NONE reading the
# credentials file contents or retrieving a secret. The two PATH-INDEPENDENT credential signals (creds
# file, macOS Keychain) run BEFORE the command-v-claude branch, so a signed-in user is detected as
# 'present' even when claude is not on the install-shell PATH (Claude Code often lives in ~/.local/bin,
# which the TUI PATH can miss — see ga_detect_claude_cli). Signal order:
#   1. ~/.claude/.credentials.json PRESENCE only (test -e — never cat/read/parse).
#   2. macOS Keychain PRESENCE probe (Darwin only): `security find-generic-password` WITHOUT -w —
#      attributes only, no secret retrieved, no unlock GUI. The STABLE macOS signal (the OAuth token
#      lives in the Keychain, which the file check misses). PATH-independent (needs no claude binary).
#   3. command -v claude — reached ONLY when there is no creds file AND no Keychain item; a missing
#      binary here means auth cannot be evaluated at all.
#   4. corroborating non-interactive `claude auth status`, TIME-BOUNDED so a cold-start hang cannot
#      wedge the gate (exit 0 = authenticated).
# Verdict: present — creds file OR Keychain item OR the bounded probe authenticates; present-but-down —
# no credential signal AND the claude binary is missing (cannot evaluate auth); absent — claude present
# but no credential signal and the bounded probe fails.
# SECURITY: the credentials file is read-presence-only via test -e (bytes NEVER opened); `security`
# runs WITHOUT -w (no secret read/retrieved/logged); the auth-status output is DISCARDED (exit-code
# only — its JSON carries account/subscription PII, kept out of context).
ga_detect_claude_auth() {
  # AUTHORITATIVE-FIRST: the two PATH-independent credential signals decide BEFORE the command-v-claude
  # branch, so a signed-in user whose claude is off the install-shell PATH is still detected as 'present'.
  # (1) PRESENCE-ONLY probe of the NEVER-TOUCH credentials path (test -e never reads contents).
  local creds="${HOME}/.claude/.credentials.json"
  if [[ -e "${creds}" ]]; then
    printf 'present\n'
    return 0
  fi
  # (2) macOS Keychain STABLE signal — the OAuth credential lives in the login Keychain
  # (service "Claude Code-credentials"), which the file check misses. Attributes-only lookup (NO -w):
  # exit 0 = item exists, no secret retrieved, no unlock GUI. PATH-independent (needs no claude binary).
  if [[ "$(uname -s)" == "Darwin" ]]; then
    if security find-generic-password -s "Claude Code-credentials" >/dev/null 2>&1; then
      printf 'present\n'
      return 0
    fi
  fi
  # (3) no credential signal above → auth needs the claude binary to corroborate; if it is missing we
  # cannot evaluate auth at all (distinct from 'absent', which is claude-present-but-unauthenticated).
  if ! command -v claude >/dev/null 2>&1; then
    printf 'present-but-down\n'
    return 0
  fi
  # (4) corroborating non-interactive probe (fallback for non-macOS / macOS-without-Keychain):
  # 'claude auth status' exits 0 only when authenticated. Output DISCARDED (exit-code only) so no
  # account/subscription PII enters context. BOUNDED against a cold-start hang: macOS ships no
  # `timeout`/`gtimeout`, so — same idiom as ga_marketplace_add — background the probe (fds + stdin to
  # /dev/null so it can never block on a prompt) + a background WATCHDOG that SIGKILLs it after a hard
  # ceiling (kill -KILL is UNCATCHABLE, so a TERM-trapping probe can never leave the blocking `wait`
  # hung — the genuinely-hard ceiling the comment promises), then a BLOCKING wait captures the real
  # exit code. The blocking wait (not a kill -0 poll) is
  # deliberate: a poll cannot tell a running probe from an unreaped zombie and races the fork/exec. Probe
  # finishes first → watchdog killed+reaped (its rc drives the verdict); ceiling first → probe killed
  # (wait returns non-zero → unauthenticated; the stable signals above cover a genuinely authed user). Bash 3.2 clean.
  local auth_rc=1 pid watchdog ceiling
  ceiling="${GA_AUTH_PROBE_TIMEOUT_SECS:-10}"
  # fds+stdin to /dev/null so the probe can never block on a prompt nor hold a $() capture pipe.
  claude auth status </dev/null >/dev/null 2>&1 &
  pid=$!
  { sleep "${ceiling}" && kill -KILL "${pid}" 2>/dev/null; } >/dev/null 2>&1 &
  watchdog=$!
  # blocks until the probe exits naturally OR the watchdog kills it; either way we reap it.
  if wait "${pid}"; then
    auth_rc=0
  fi
  # probe done — tear down the watchdog. `kill "${watchdog}"` ends only the subshell; its `sleep`
  # child is reparented (orphaned) and lives out the full ceiling. That lingering orphan is benign
  # for the $() caller (its fds are /dev/null) but a harness that waits on ALL background
  # descendants (bats `run`) blocks on it for the whole ceiling after the verdict is already known.
  # pkill -P reaps the sleep child FIRST (while its ppid is still the live watchdog), so no orphan.
  pkill -P "${watchdog}" 2>/dev/null || true
  kill "${watchdog}" 2>/dev/null || true
  wait "${watchdog}" 2>/dev/null || true
  if [[ "${auth_rc}" -eq 0 ]]; then
    printf 'present\n'
    return 0
  fi
  printf 'absent\n'
}

# ga_cmd_claude_auth_guide — the user-facing login instruction (a GUIDE string, not
# an auto-runnable mutation). Printed at the HARD GATE; the entry point confirms
# auth is established (re-running ga_detect_claude_auth) before proceeding.
ga_cmd_claude_auth_guide() {
  # OAuth-only Atrium — the single login instruction (no token-string alternative).
  printf 'claude login\n'
}

# [8] fakechat plugin (AUTO-NO-CONSENT, post-auth)

# ga_marketplace_present — 'yes' when the official plugin marketplace is registered.
# An unauthenticated / marketplace-absent claude cannot resolve the plugin, so the
# entry point runs the marketplace-add FIRST when this returns 'no'. Output is
# classification-only (the plugin list is matched for the marketplace slug).
ga_marketplace_present() {
  if ! command -v claude >/dev/null 2>&1; then
    printf 'no\n'
    return 0
  fi
  # capture, then match in-shell — the CLI's chunked output races `grep -q`'s early exit
  # a failing CLI still reads absent, as under the pipefail pipe
  local listing
  if listing="$(claude plugin marketplace list 2>/dev/null)" \
    && [[ "${listing}" == *claude-plugins-official* ]]; then
    printf 'yes\n'
  else
    printf 'no\n'
  fi
}

# ga_detect_fakechat — 'present' when the fakechat plugin is installed, else 'absent'.
# present-but-down when claude itself is missing (cannot evaluate the plugin set).
ga_detect_fakechat() {
  if ! command -v claude >/dev/null 2>&1; then
    printf 'present-but-down\n'
    return 0
  fi
  local listing # capture-then-match: see ga_marketplace_present
  if listing="$(claude plugin list 2>/dev/null)" && [[ "${listing}" == *fakechat* ]]; then
    printf 'present\n'
  else
    printf 'absent\n'
  fi
}

# ga_marketplace_add — register the official plugin marketplace IN-PROCESS, working around a live
# hang: a COLD `claude plugin marketplace add` prints success + registers WITHOUT the process exiting,
# so a foreground run_step would block forever. Background the add with stdout/stderr → /dev/null
# (MANDATORY fd hygiene: the backgrounded claude must not write into run_step's STEP_LOG, where a
# post-kill flush could corrupt the classify read), POLL ga_marketplace_present, kill+reap on
# registration (success) or on a 120s WALL-CLOCK ceiling (SECONDS-delta, not iteration count — the poll
# probe's own cost is charged against the bound). The reap escalates SIGTERM → SIGKILL (stop_step_spinner
# idiom) so a TERM-ignoring adder can never leave `wait` blocking forever. In-process (background+poll
# can't survive the word-split argv runner). NON-FATAL; bash 3.2 clean.
ga_marketplace_add() {
  local pid started ceiling
  ceiling="${GA_PLUGIN_INSTALL_TIMEOUT_SECS:-120}"
  ga_fetch_note "the plugin marketplace ${GA_PLUGIN_MARKETPLACE_REPO}" "GitHub (claude plugin marketplace add)"
  claude plugin marketplace add "${GA_PLUGIN_MARKETPLACE_REPO}" >/dev/null 2>&1 &
  pid=$!
  started="${SECONDS}"
  while [[ "$((SECONDS - started))" -lt "${ceiling}" ]]; do
    if [[ "$(ga_marketplace_present)" == "yes" ]]; then
      kill "${pid}" 2>/dev/null || true
      kill -0 "${pid}" 2>/dev/null && kill -KILL "${pid}" 2>/dev/null || true
      wait "${pid}" 2>/dev/null || true
      return 0
    fi
    sleep 2
  done
  # timeout — reap the stuck adder and report failure (NON-FATAL to the caller).
  kill "${pid}" 2>/dev/null || true
  kill -0 "${pid}" 2>/dev/null && kill -KILL "${pid}" 2>/dev/null || true
  wait "${pid}" 2>/dev/null || true
  return 1
}

# ga_cmd_marketplace_add — emit the one-word function token ga_marketplace_add for in-process
# run_step (worker above). Emitted only when ga_marketplace_present returned 'no'.
ga_cmd_marketplace_add() {
  printf 'ga_marketplace_add\n'
}

# ga_fakechat_install — install the fakechat plugin IN-PROCESS, working around a live hang (confirmed
# on a cold Mac): `claude plugin install fakechat@claude-plugins-official` prints "Successfully
# installed" + registers but the process does NOT exit (an already-installed re-run exits fast), so a
# foreground run_step blocks forever on a fresh install. Same mechanism as ga_marketplace_add:
# background with fds → /dev/null (MANDATORY hygiene — keep the backgrounded claude out of run_step's
# STEP_LOG), POLL ga_detect_fakechat, kill+reap on registration (success) or a 120s WALL-CLOCK ceiling —
# same SECONDS-delta bound + SIGTERM→SIGKILL escalation reap as ga_marketplace_add. NON-FATAL; bash 3.2 clean.
ga_fakechat_install() {
  local pid started ceiling
  ceiling="${GA_PLUGIN_INSTALL_TIMEOUT_SECS:-120}"
  ga_fetch_note "the plugin ${GA_FAKECHAT_PLUGIN}" "the ${GA_PLUGIN_MARKETPLACE_REPO} marketplace (claude plugin install)"
  claude plugin install "${GA_FAKECHAT_PLUGIN}" >/dev/null 2>&1 &
  pid=$!
  started="${SECONDS}"
  while [[ "$((SECONDS - started))" -lt "${ceiling}" ]]; do
    if [[ "$(ga_detect_fakechat)" == "present" ]]; then
      kill "${pid}" 2>/dev/null || true
      kill -0 "${pid}" 2>/dev/null && kill -KILL "${pid}" 2>/dev/null || true
      wait "${pid}" 2>/dev/null || true
      return 0
    fi
    sleep 2
  done
  # timeout — reap the stuck installer and report failure (NON-FATAL to the caller).
  kill "${pid}" 2>/dev/null || true
  kill -0 "${pid}" 2>/dev/null && kill -KILL "${pid}" 2>/dev/null || true
  wait "${pid}" 2>/dev/null || true
  return 1
}

# ga_cmd_fakechat_install — emit the one-word function token ga_fakechat_install for in-process
# run_step (worker above). The entry point runs ga_cmd_marketplace_add FIRST when the marketplace is absent.
ga_cmd_fakechat_install() {
  printf 'ga_fakechat_install\n'
}

# [9] python libraries (AUTO-WITH-CONSENT; pinned virtual environment, user-site fallback)

# The step's two shared scripts/lib files — the interpreter resolver (ga_python_venv_dir,
# ga_python_bin, ga_python_run_from_root) and the delete guard — are loaded here when this lib is
# sourced alone (the launcher's engine has already loaded both).
if ! declare -F ga_python_bin >/dev/null && [[ -f "${BASH_SOURCE[0]%/*}/../scripts/lib/ga-python.sh" ]]; then
  # shellcheck source=scripts/lib/ga-python.sh
  source "${BASH_SOURCE[0]%/*}/../scripts/lib/ga-python.sh"
fi
if ! declare -F ga_guard_path >/dev/null && [[ -f "${BASH_SOURCE[0]%/*}/../scripts/lib/path-guard.sh" ]]; then
  # shellcheck source=scripts/lib/path-guard.sh
  source "${BASH_SOURCE[0]%/*}/../scripts/lib/path-guard.sh"
fi

# GA_PYTHON_IMPORTS — the import-NAME : pip-PACKAGE pairs the python libs step needs.
# The import name (what `python3 -c "import X"` uses) often differs from the pip
# package name, so the pair is explicit. psycopg2-binary is paired with the
# `import psycopg2` probe (hooks/_pg-write.py uses psycopg2); psycopg (v3) is paired
# with `import psycopg` (the daemons use v3); PyYAML installs the `yaml` module.
# The pip side carries the exact pin from requirements.txt; test/python-deps-parity.bats
# keeps the names and the pins equal to requirements.txt. The step installs every pin into the
# harness's own virtual environment (ga_python_env_install), so the versions in use are these and
# not whatever the machine's python3 already imports. Where no environment can be built the step
# falls back to the user site, and there a module that already imports is never reinstalled
# (ga_python_missing_set), so that install keeps its own versions.
# bash 3.2: plain indexed array (NO associative array).
GA_PYTHON_IMPORTS=(
  "psycopg:psycopg==3.3.4"
  "psycopg2:psycopg2-binary==2.9.12"
  "yaml:PyYAML==6.0.3"
)

# GA_PYTHON_PIN_DIR — one requirements file per pin above, <package>.txt, written by
# scripts/generate-python-pins.py: the pin, the packages it needs, and the sha256 of every file
# PyPI serves for each. Every pip install of the step reads these with --require-hashes, so a
# downloaded file that is not one of the listed ones is refused, and with --only-binary=:all:, so no
# source archive is built: pip resolves a build's own requirements unpinned and without hashes.
# One file per pin because the user-site fallback installs only the pins that do not import yet.
# Resolved to an absolute path now: a later step may run from another directory.
_ga_deps_lib_dir="${BASH_SOURCE[0]%/*}"
[[ "${_ga_deps_lib_dir}" != "${BASH_SOURCE[0]}" ]] || _ga_deps_lib_dir=.
GA_PYTHON_PIN_DIR="$(cd -P -- "${_ga_deps_lib_dir}" 2>/dev/null && pwd -P)/python-pins"
unset _ga_deps_lib_dir

# ga_python_pin_args <pin>… — fill GA_PYTHON_PIN_ARGS with the pip arguments that install the
# given pins from their hashed files (--require-hashes, --only-binary=:all:, then -r FILE per pin).
# Returns 1, with the reason on stderr, when a pin has no file or its file names another version:
# the step then installs nothing, it never falls back to an install without hashes.
# bash 3.2: the result is a global array (no nameref).
ga_python_pin_args() {
  local pin file
  GA_PYTHON_PIN_ARGS=(--require-hashes --only-binary=:all:)
  for pin in "$@"; do
    file="${GA_PYTHON_PIN_DIR}/${pin%%==*}.txt"
    if [[ ! -f "${file}" ]]; then
      printf 'no hashed requirements file for %s (%s)\n' "${pin}" "${file}" >&2
      return 1
    fi
    if ! grep -qxF -- "${pin} \\" "${file}"; then
      printf 'the hashed requirements file %s does not name %s — run scripts/generate-python-pins.py\n' \
        "${file}" "${pin}" >&2
      return 1
    fi
    GA_PYTHON_PIN_ARGS+=(-r "${file}")
  done
}

# ga_python_pip_failed_note — after a failed pip install, name the cause pip words poorly: a package
# with no wheel reads there as a version that does not exist.
ga_python_pip_failed_note() {
  printf 'pip did not install the pinned packages (its reason is above); a package with no prebuilt wheel for this python3 is refused, never built from source\n' >&2
}

# ga_python_import_present — 'yes' when `python3 -c "import <mod>"` succeeds, else
# 'no'. Returns 'no' when python3 itself is absent (the caller surfaces that as a
# guide note; python3 ships on stock macOS via the CLT, not assumed unmanaged).
ga_python_import_present() {
  local mod="$1"
  if ! command -v python3 >/dev/null 2>&1; then
    printf 'no\n'
    return 0
  fi
  if ga_python_run_from_root python3 -c "import ${mod}" >/dev/null 2>&1; then
    printf 'yes\n'
  else
    printf 'no\n'
  fi
}

# ga_python_missing_set — echo (newline-separated) the pip PACKAGE names whose
# import probe failed under the plain python3. This is the exact set the user-site fallback's pip
# line targets. A module already importable is NEVER reinstalled there (FAIL-SAFE-SKIP).
ga_python_missing_set() {
  local missing="" entry mod pkg
  for entry in "${GA_PYTHON_IMPORTS[@]}"; do
    mod="${entry%%:*}"
    pkg="${entry##*:}"
    if [[ "$(ga_python_import_present "${mod}")" == "no" ]]; then
      missing="${missing}${pkg}"$'\n'
    fi
  done
  printf '%s' "${missing}"
}

# ga_python_venv_supported — 'yes' when python3 can build a virtual environment that carries its
# own pip (the venv and ensurepip modules both import), else 'no'. Debian/Ubuntu ship them in the
# separate python3-venv package; a python3 without them keeps the user-site install.
ga_python_venv_supported() {
  if command -v python3 >/dev/null 2>&1 && python3 -I -c 'import venv, ensurepip' >/dev/null 2>&1; then
    printf 'yes\n'
  else
    printf 'no\n'
  fi
}

# ga_python_pkg_versions <python> [flag] — one `<pinned package name>==<installed version>` line
# per GA_PYTHON_IMPORTS entry, as the interpreter $1 reports them (an absent package prints
# `<name>==`). $2 is one optional interpreter flag. Non-zero when that interpreter does not run.
ga_python_pkg_versions() {
  local py="$1" flag="${2:-}" entry names=()
  for entry in "${GA_PYTHON_IMPORTS[@]}"; do
    entry="${entry##*:}"
    names+=("${entry%%==*}")
  done
  ga_python_run_from_root "${py}" ${flag:+"${flag}"} -c '
import sys
from importlib import metadata
for name in sys.argv[1:]:
    try:
        found = metadata.version(name)
    except Exception:
        found = ""
    print(name + "==" + found)
' "${names[@]}" 2>/dev/null
}

# ga_python_venv_versions — ga_python_pkg_versions for the environment's own interpreter. Non-zero
# with no output when the environment has no runnable interpreter.
# -I: the answer is the environment's own site-packages, never the caller's cwd or PYTHONPATH.
ga_python_venv_versions() {
  local py
  py="$(ga_python_venv_dir)/bin/python3"
  [[ -f "${py}" && -x "${py}" ]] || return 1
  ga_python_pkg_versions "${py}" -I
}

# ga_python_env_state — where the harness's python packages come from, one word:
#   venv        — the environment exists and holds every pin at exactly its version
#   venv-stale  — the environment's interpreter runs, but a pinned package is absent or at another version
#   venv-broken — the environment's directory exists, but it has no interpreter that runs
#   user-site   — no environment; every module imports under the plain python3
#   absent      — no environment, and at least one module does not import
ga_python_env_state() {
  local venv versions entry
  venv="$(ga_python_venv_dir)"
  if [[ -e "${venv}" || -L "${venv}" ]]; then
    if ! versions="$(ga_python_venv_versions)" || [[ -z "${versions}" ]]; then
      printf 'venv-broken\n'
      return 0
    fi
    for entry in "${GA_PYTHON_IMPORTS[@]}"; do
      if ! grep -qxF -- "${entry##*:}" <<<"${versions}"; then
        printf 'venv-stale\n'
        return 0
      fi
    done
    printf 'venv\n'
  elif [[ -z "$(ga_python_missing_set)" ]]; then
    printf 'user-site\n'
  else
    printf 'absent\n'
  fi
}

# ga_python_runtime_ready — 'yes' when every GA_PYTHON_IMPORTS module imports under the interpreter
# the harness starts today (ga_python_bin: the environment's, else python3), whatever its versions;
# else 'no'. The question "do the hooks and daemons work right now", apart from "is the step done".
ga_python_runtime_ready() {
  local py entry
  py="$(ga_python_bin)"
  for entry in "${GA_PYTHON_IMPORTS[@]}"; do
    if ! ga_python_run_from_root "${py}" -c "import ${entry%%:*}" >/dev/null 2>&1; then
      printf 'no\n'
      return 0
    fi
  done
  printf 'yes\n'
}

# ga_detect_python_libs — aggregate verdict for the python libs step:
#   present — the environment holds every pin; or there is none, every module imports from the
#             user site, and this machine cannot build one (no venv module, no apt to add it)
#   absent  — the step has work: build or re-sync the environment, or install missing modules
# present-but-down is N/A (no running service); python3 absence still yields
# 'absent' (its modules cannot import) and the entry point notes python3 is needed.
ga_detect_python_libs() {
  case "$(ga_python_env_state)" in
    venv) printf 'present\n' ;;
    user-site)
      # A working user-site install moves into an environment wherever one can be built — now, or
      # once the apt step has added python3-venv (ga_apt_missing_set).
      if [[ "$(ga_python_venv_supported)" == "yes" || "$(ga_pkg_manager)" == "apt" ]]; then
        printf 'absent\n'
      else
        printf 'present\n'
      fi
      ;;
    *) printf 'absent\n' ;;
  esac
}

# ga_python_venv_discard — remove the environment's directory (a build that did not finish), so
# the interpreter resolver falls back to python3 instead of naming a half-built environment.
ga_python_venv_discard() {
  local venv
  venv="$(ga_python_venv_dir)"
  if ga_guard_path "${venv:-}"; then rm -rf -- "${venv:?}"; fi
}

# ga_python_env_install — the step's worker: build the environment when it has no working pip
# (absent, half-built, or left behind by a replaced base interpreter), then install every pin with
# the environment's own pip. No --user and no --break-system-packages: an environment is not the
# externally-managed interpreter PEP 668 protects. Built without --system-site-packages, so the
# versions in use are the pins and never a copy the machine already has.
# Returns 0 only when the environment then holds every pin. A build that fails is discarded; a
# re-sync that fails leaves the environment as it was. Either way the caller falls back.
ga_python_env_install() {
  local venv py entry is_new=0 pins=()
  venv="$(ga_python_venv_dir)"
  py="${venv}/bin/python3"
  for entry in "${GA_PYTHON_IMPORTS[@]}"; do
    pins+=("${entry##*:}")
  done
  if [[ "$(ga_python_venv_supported)" != "yes" ]]; then
    printf 'python3 cannot build a virtual environment here (the venv or ensurepip module is missing)\n' >&2
    return 1
  fi
  # before anything is built: a pin with no hashed file must not leave a half-made environment
  ga_python_pin_args "${pins[@]}" || return 1
  if ! "${py}" -I -m pip --version >/dev/null 2>&1; then
    is_new=1
    mkdir -p -- "${venv%/*}" || return 1
    printf 'Building the python environment at %s (python3 -m venv)\n' "${venv}" >&2
    if ! python3 -I -m venv --clear "${venv}"; then
      ga_python_venv_discard
      return 1
    fi
  fi
  ga_fetch_note "the pinned python packages (${pins[*]})" "PyPI (pip install into ${venv})"
  # PIP_USER=0: a pip config or environment that turns --user on would make the environment's pip
  # refuse the install (the user site is not visible in an environment).
  if ! PIP_USER=0 "${py}" -I -m pip install --disable-pip-version-check --no-input "${GA_PYTHON_PIN_ARGS[@]}"; then
    ga_python_pip_failed_note
    [[ "${is_new}" -eq 0 ]] || ga_python_venv_discard
    return 1
  fi
  if [[ "$(ga_python_env_state)" != "venv" ]]; then
    printf 'the python environment at %s does not hold the pinned versions after the install\n' "${venv}" >&2
    [[ "${is_new}" -eq 0 ]] || ga_python_venv_discard
    return 1
  fi
  return 0
}

# ga_cmd_python_env — emit the one-word function token ga_python_env_install for in-process
# run_step (worker above), or nothing when python3 cannot build an environment (the step then goes
# straight to the user-site lines below).
ga_cmd_python_env() {
  if [[ "$(ga_python_venv_supported)" == "yes" ]]; then
    printf 'ga_python_env_install\n'
  else
    printf ''
  fi
}

# ga_label_python_env — the consent / missing-set line for the python libs step: what the step
# will run, in words (the worker token above means nothing in a consent list). Empty when the step
# has no work. Names the environment build wherever one can be built (now, or after the apt step
# adds python3-venv), else the user-site pip line.
ga_label_python_env() {
  local entry joined=""
  [[ "$(ga_detect_python_libs)" == "present" ]] && return 0
  if [[ "$(ga_python_venv_supported)" == "yes" || "$(ga_pkg_manager)" == "apt" ]]; then
    for entry in "${GA_PYTHON_IMPORTS[@]}"; do
      joined="${joined} ${entry##*:}"
    done
    printf 'python3 -m venv %s, then its pip install --require-hashes%s\n' "$(ga_python_venv_dir)" "${joined}"
  else
    ga_label_python_libs_user
  fi
}

# ga_python_packages_joined — internal: space-join the missing pip-package set onto
# one line, or empty when nothing is missing — the pins the fallback's consent line names.
ga_python_packages_joined() {
  local set_list
  set_list="$(ga_python_missing_set)"
  [[ -z "${set_list}" ]] && {
    printf ''
    return 0
  }
  # space-join the missing pip-package set (shared bash-3.2 join idiom).
  ga_join_lines <<EOF
${set_list}
EOF
}

# ga_label_python_libs_user — the fallback's consent line: the user-site pip install of the pins
# that do not import yet, each from its hashed file. Empty when nothing is missing.
ga_label_python_libs_user() {
  local pkgs
  pkgs="$(ga_python_packages_joined)"
  [[ -z "${pkgs}" ]] && {
    printf ''
    return 0
  }
  printf 'python3 -m pip install --user --require-hashes %s\n' "${pkgs}"
}

# _ga_python_libs_user_pip [--break-system-packages] — internal: the fallback's one pip call. It
# installs only the pins that do not import yet (ga_python_missing_set), each from its hashed file
# under GA_PYTHON_PIN_DIR, into the user site. A hashed requirement cannot be given on pip's
# command line and the files' path may hold a space, so this is a function run in-process and not
# a command string for the caller to split.
_ga_python_libs_user_pip() {
  local extra="${1:-}" set_list pin pins=() args=(--user)
  set_list="$(ga_python_missing_set)"
  [[ -n "${set_list}" ]] || return 0
  while IFS= read -r pin; do
    [[ -z "${pin}" ]] || pins+=("${pin}")
  done <<EOF
${set_list}
EOF
  ga_python_pin_args "${pins[@]}" || return 1
  [[ -z "${extra}" ]] || args+=("${extra}")
  ga_python_run_from_root python3 -m pip install "${args[@]}" "${GA_PYTHON_PIN_ARGS[@]}" || {
    ga_python_pip_failed_note
    return 1
  }
}

# ga_python_libs_user_install — the FALLBACK's worker (--user, no system mutation), run when no
# environment can be built or its build failed. A re-run with nothing missing is a no-op.
ga_python_libs_user_install() {
  _ga_python_libs_user_pip
}

# ga_python_libs_break_system_install — the fallback's PEP-668 retry: the same install with
# --break-system-packages, still into the USER site. Run only after the plain --user call failed.
ga_python_libs_break_system_install() {
  _ga_python_libs_user_pip --break-system-packages
}

# ga_cmd_python_libs_user — emit the one-word function token of the fallback's worker for
# in-process run_step, or nothing when no pin is missing.
ga_cmd_python_libs_user() {
  [[ -n "$(ga_python_missing_set)" ]] || {
    printf ''
    return 0
  }
  printf 'ga_python_libs_user_install\n'
}

# ga_cmd_python_libs_break_system — emit the token of the fallback's PEP-668 retry worker, or
# nothing when no pin is missing.
ga_cmd_python_libs_break_system() {
  [[ -n "$(ga_python_missing_set)" ]] || {
    printf ''
    return 0
  }
  printf 'ga_python_libs_break_system_install\n'
}
