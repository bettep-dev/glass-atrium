#!/usr/bin/env bats
# deps-preflight-noninteractive.bats — falsifiable coverage for the bare-Mac dependency
# preflight, spanning the NON-INTERACTIVE fix (three defects, below) AND the boxed-panel UX
# restructure (the Install preflight now mirrors the Uninstall/Token/Monitor work-box
# pattern in the interactive menu, while the passthrough/CLI path keeps scrolling).
#
# ORIGINAL non-interactive defects:
#   -   Homebrew 6.x DEFAULT ASK MODE (`brew install` [Y/n]) hangs against the raw-mode
#       TUI. Fix = export HOMEBREW_NO_ASK=1 (NOT NONINTERACTIVE, which does not govern ask
#       mode) in the consented preflight block; ga_cmd_brew_batch stays a clean formula
#       list (no --no-ask flag threaded into the builder).
#   -   ga_cmd_homebrew_install emitted a `/bin/bash -c "$(curl …)"` STRING that the entry
#       point's word-split argv runner cannot expand — the installer never ran. Fix = emit
#       the single function token `ga_homebrew_install`, run in-process (curl|bash lives in
#       the function), mirroring ga_claude_install.
#   -   The Homebrew installer step has a LIVE sudo prompt that must stay visible, so it is
#       EXCLUDED from any framed/panel capture path.
#
# BOXED-PANEL restructure contract (the NEW surface this suite pins):
#   * DUAL call-context dispatch: run_dependency_preflight branches into
#     _run_dependency_preflight_boxed (menu: non-owned TTY == /dev/fd/3, work-box render)
#     vs _run_dependency_preflight_scroll (passthrough/CLI: owned fd4, scrolling render).
#   * Interactive gates (Xcode CLT, grouped consent, claude auth) run in a
#     cooked-scrollback alt-screen bracket (preflight_bracket, mirroring _confirm_pregate).
#   * The two contiguous NON-interactive install groups render INSIDE the work box as framed
#     panel steps via preflight_panel_step[_or_bail] (function-local RENDER_MODE=panel), each
#     advancing a SHARED clamped i/STEP_TOTAL counter fixed ONCE up-front by
#     preflight_count_and_gate (unified step counter); an all-present group skips its enter_run_state engage so
#     no empty dimmed work box flashes (blank-work-box hang fix). fakechat/marketplace install via in-process
#     function tokens with a background+poll+kill hang guard (install-hang fix).
#   * The passthrough path RETAINS the framed runner (preflight_run_or_bail_framed,
#     function-local RENDER_MODE=install) + scrolling preflight_line/preflight_run_cmd.
#   * preflight_panel_step derives STEP_LABEL_ACTIVE_CUR from its ACTIVE arg, else the resolved label; the fakechat group drives the boxed fakechat setup live: marketplace add (slow-clone ACTIVE label) + plugin install both run as panel steps, never through the scroll runner.
#   * the python group's pip --user stays framed; on a PEP-668 failure the --break-system-packages retry
#     AUTO-runs (no typed consent, no bracket) with a VISIBLE override log, non-fatal on retry-fail.
#   * the sqlite group is gated on FTS5 capability (brew sqlite added only when system sqlite3 lacks
#     the FTS5 module), NOT bare-presence-gated.
#
# Run via: bats test/deps-preflight-noninteractive.bats
# Requires: bats (brew install bats-core), bash 3.2+
#
# Hermetic: ga-deps.sh is a pure sourceable lib (no strict mode, no main guard, no side
# effects) — sourced directly; detect probes are stubbed so no real machine state is read.
# No TUI / TTY / real brew/pip/claude is ever driven. The one env-delivery test uses a
# PATH-stubbed brew.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
DEPS_SH="${GA}/lib/ga-deps.sh"
LAUNCHER="${GA}/glass-atrium"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${DEPS_SH}" ]] || skip "lib not found: ${DEPS_SH}"
  [[ -f "${LAUNCHER}" ]] || skip "launcher not found: ${LAUNCHER}"
  # the lib is not strict-mode, but suspend any inherited ERR trap defensively.
  trap - ERR
  # shellcheck source=/dev/null
  source "${DEPS_SH}"
  SANDBOX="$(mktemp -d -t ga-deps-bats.XXXXXX)"
  # PG_SOCKET redirect (GA_PG_SOCKET test seam) — INERT under the current form: this file sources
  # only ga-deps.sh, so ga_init_env never runs and neither pg-orphan function enters scope. Kept so a
  # later conversion to launcher-sourcing inherits the scratch redirect instead of the live /tmp.
  export GA_PG_SOCKET="${SANDBOX}"
  # Package-manager backend pinned to Homebrew: the rows below pin the brew-shaped detect + command
  # contract with brew stubs, and a Debian/Ubuntu runner (apt-get on PATH) would otherwise select apt.
  export GA_PKG_MANAGER=brew
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# === ga_cmd_homebrew_install emits the in-process function token ======================

@test "ga_cmd_homebrew_install emits exactly the function token ga_homebrew_install" {
  run ga_cmd_homebrew_install
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "ga_homebrew_install" ]]
}

@test "ga_homebrew_install is a defined function after sourcing (run in-process)" {
  declare -F ga_homebrew_install
}

@test "ga_homebrew_install body runs the official curl|bash Homebrew installer" {
  local body
  body="$(declare -f ga_homebrew_install)"
  # real in-process execution: the script is fetched in THIS shell, then run with /bin/bash -c.
  [[ "${body}" == *'/bin/bash -c'* ]] || return 1
  [[ "${body}" == *'curl -fsSL "${GA_HOMEBREW_INSTALL_URL}"'* ]] || return 1
}

@test "the Homebrew installer source is one commit of Homebrew/install and its sha256, not the moving HEAD" {
  # The host, the repository and the pin are asserted here as the one place repo-wide —
  # swapping any of them in ga-deps.sh must red here.
  [[ "${GA_HOMEBREW_INSTALL_COMMIT}" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "${GA_HOMEBREW_INSTALL_SHA256}" =~ ^[0-9a-f]{64}$ ]] || return 1
  [[ "${GA_HOMEBREW_INSTALL_URL}" == "https://raw.githubusercontent.com/Homebrew/install/${GA_HOMEBREW_INSTALL_COMMIT}/install.sh" ]] || return 1
  [[ "${GA_HOMEBREW_INSTALL_URL}" != *'/HEAD/'* ]] || return 1
}

@test "installer sources: a value from the environment is overwritten, and nothing moves them afterwards" {
  local name out
  out="$(env GA_HOMEBREW_INSTALL_URL=https://example.invalid/a GA_HOMEBREW_INSTALL_SHA256=0 \
    GA_HOMEBREW_INSTALL_COMMIT=0 GA_CLAUDE_INSTALL_URL=https://example.invalid/b GA_CLAUDE_INSTALL_SHA256=0 \
    bash -c 'source "$1"; source "$1"
      printf "%s\n" "${GA_HOMEBREW_INSTALL_URL}" "${GA_HOMEBREW_INSTALL_SHA256}" "${GA_HOMEBREW_INSTALL_COMMIT}" "${GA_CLAUDE_INSTALL_URL}" "${GA_CLAUDE_INSTALL_SHA256}"' _ "${DEPS_SH}")"
  [[ "${out}" == "${GA_HOMEBREW_INSTALL_URL}"$'\n'"${GA_HOMEBREW_INSTALL_SHA256}"$'\n'"${GA_HOMEBREW_INSTALL_COMMIT}"$'\n'"${GA_CLAUDE_INSTALL_URL}"$'\n'"${GA_CLAUDE_INSTALL_SHA256}" ]] || {
    printf 'after two sources with the names set in the environment:\n%s\n' "${out}" >&2
    return 1
  }
  for name in GA_HOMEBREW_INSTALL_URL GA_HOMEBREW_INSTALL_SHA256 GA_HOMEBREW_INSTALL_COMMIT GA_CLAUDE_INSTALL_URL GA_CLAUDE_INSTALL_SHA256; do
    run bash -c 'source "$1"; eval "$2=moved" 2>/dev/null; printf "%s\n" "${!2}"' _ "${DEPS_SH}" "${name}"
    [[ "${output}" != *moved* ]] || { printf '%s was moved after the source\n' "${name}" >&2; return 1; }
  done
}

# A PATH-stub directory with a recording curl/npm; each appends its argv to CALLS.
# STUB_NPM_RC sets npm's exit status; curl writes the file STUB_CURL_FILE names, else a tiny
# script unless STUB_CURL_EMPTY is set, to its -o file or stdout, and exits STUB_CURL_RC.
installer_stubs() {
  local bin="${SANDBOX}/bin"
  mkdir -p "${bin}"
  CALLS="${SANDBOX}/calls.log"
  : >"${CALLS}"
  cat >"${bin}/npm" <<STUB
#!/bin/bash
printf 'npm %s\\n' "\$*" >>"${CALLS}"
exit "\${STUB_NPM_RC:-0}"
STUB
  cat >"${bin}/curl" <<STUB
#!/bin/bash
printf 'curl %s\\n' "\$*" >>"${CALLS}"
for arg in "\$@"; do
  if [[ "\${prev:-}" == "-o" ]]; then exec >"\${arg}"; fi
  prev="\${arg}"
done
if [[ -n "\${STUB_CURL_FILE:-}" ]]; then
  cat -- "\${STUB_CURL_FILE}"
elif [[ -z "\${STUB_CURL_EMPTY:-}" ]]; then
  printf 'echo ran-installer\\n'
fi
exit "\${STUB_CURL_RC:-0}"
STUB
  chmod +x "${bin}/npm" "${bin}/curl"
  PATH="${bin}:${PATH}"
}

@test "ga_homebrew_install names its source first and fails when the download fails" {
  installer_stubs
  local rc=0
  STUB_CURL_RC=22 ga_homebrew_install 2>"${SANDBOX}/err" || rc=$?
  [[ "${rc}" -eq 1 ]] || return 1
  grep -qF "Fetching the Homebrew installer script from ${GA_HOMEBREW_INSTALL_URL}" "${SANDBOX}/err" || return 1
  grep -qF 'download failed' "${SANDBOX}/err" || return 1
}

@test "ga_homebrew_install fails on an empty download instead of running an empty script" {
  installer_stubs
  local rc=0
  STUB_CURL_EMPTY=1 ga_homebrew_install 2>"${SANDBOX}/err" || rc=$?
  [[ "${rc}" -eq 1 ]] || return 1
  grep -qF 'download was empty' "${SANDBOX}/err" || return 1
}

# served_installer TEXT… — write a script for the curl stub to serve; it leaves a mark when run.
served_installer() {
  SERVED="${SANDBOX}/served-install.sh"
  RAN_MARK="${SANDBOX}/installer-ran"
  printf '%s\n' "$@" >"${SERVED}"
}

# digest_of FILE — the sha256 of a file, by the tool this machine has (the test's own reading,
# not the function under test).
digest_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1; else sha256sum "$1" | cut -d' ' -f1; fi
}

# run_install_with_pin FUNCTION CONSTANT SHA256 — the installer FUNCTION in a fresh shell whose
# recorded digest CONSTANT is SHA256. The constant is readonly and set where the file is sourced, so
# the row sources a copy of the lib in which that one assignment carries the row's value (and the
# libs it loads from beside itself). PIN_ROW_PATH, when set, is the PATH of that shell alone.
run_install_with_pin() {
  local root="${SANDBOX}/pinned-root" repo="${DEPS_SH%/lib/*}" changed
  mkdir -p "${root}/lib" "${root}/scripts/lib"
  cp "${repo}/scripts/lib/ga-python.sh" "${repo}/scripts/lib/path-guard.sh" "${root}/scripts/lib/"
  sed "s/^  $2=.*/  $2=\"$3\"/" "${DEPS_SH}" >"${root}/lib/ga-deps.sh"
  changed="$(diff "${DEPS_SH}" "${root}/lib/ga-deps.sh" | grep -c '^>' || true)"
  [[ "${changed}" -le 1 ]] || { echo "the copy differs from the lib by more than the one assignment" >&2; return 1; }
  STUB_CURL_FILE="${SERVED}" run --separate-stderr env PATH="${PIN_ROW_PATH:-${PATH}}" /bin/bash -c '
    source "$1"
    [[ "${!3}" == "$4" ]] || { echo "the pin was not set for this row" >&2; exit 97; }
    "$2"
  ' _ "${root}/lib/ga-deps.sh" "$1" "$2" "$3"
}

@test "ga_homebrew_install runs a download whose sha256 is the recorded one, last newline included" {
  installer_stubs
  served_installer ": >'${SANDBOX}/installer-ran'" '' ''
  run_install_with_pin ga_homebrew_install GA_HOMEBREW_INSTALL_SHA256 "$(digest_of "${SERVED}")"
  [[ "${status}" -eq 0 ]] || { printf 'status=%s stderr=%s\n' "${status}" "${stderr}" >&2; return 1; }
  [[ -e "${RAN_MARK}" ]] || { echo "the checked installer did not run" >&2; return 1; }
}

@test "ga_homebrew_install does not run a download with another sha256, and names both digests" {
  installer_stubs
  served_installer ": >'${SANDBOX}/installer-ran'"
  local recorded="${GA_HOMEBREW_INSTALL_SHA256}" served
  served="$(digest_of "${SERVED}")"
  [[ "${served}" != "${recorded}" ]] || return 1
  run_install_with_pin ga_homebrew_install GA_HOMEBREW_INSTALL_SHA256 "${recorded}"
  [[ "${status}" -eq 1 ]] || { printf 'status=%s stderr=%s\n' "${status}" "${stderr}" >&2; return 1; }
  [[ ! -e "${RAN_MARK}" ]] || { echo "an installer with another digest ran" >&2; return 1; }
  [[ "${stderr}" == *"Homebrew installer not run"*"${served}"*"${recorded}"* ]] || { printf '%s\n' "${stderr}" >&2; return 1; }
}

@test "ga_homebrew_install does not run a download that differs from the recorded one by its last newline alone" {
  installer_stubs
  served_installer ": >'${SANDBOX}/installer-ran'"
  local recorded
  recorded="$(digest_of "${SERVED}")"
  printf '\n' >>"${SERVED}"
  run_install_with_pin ga_homebrew_install GA_HOMEBREW_INSTALL_SHA256 "${recorded}"
  [[ "${status}" -eq 1 ]] || { printf 'status=%s stderr=%s\n' "${status}" "${stderr}" >&2; return 1; }
  [[ ! -e "${RAN_MARK}" ]] || { echo "an installer with another digest ran" >&2; return 1; }
}

@test "ga_homebrew_install does not run the download on a machine with no sha256 tool" {
  installer_stubs
  served_installer ": >'${SANDBOX}/installer-ran'"
  local recorded tool
  recorded="$(digest_of "${SERVED}")"
  # a PATH with the stubs and the few tools the function and the stubs need, and neither sha256 tool
  mkdir -p "${SANDBOX}/nosha"
  for tool in bash cat sed; do ln -s "$(command -v "${tool}")" "${SANDBOX}/nosha/${tool}"; done
  cp "${SANDBOX}/bin/curl" "${SANDBOX}/nosha/curl"
  PIN_ROW_PATH="${SANDBOX}/nosha" run_install_with_pin ga_homebrew_install GA_HOMEBREW_INSTALL_SHA256 "${recorded}"
  [[ "${status}" -eq 1 ]] || { printf 'status=%s stderr=%s\n' "${status}" "${stderr}" >&2; return 1; }
  [[ ! -e "${RAN_MARK}" ]] || { echo "an unchecked installer ran" >&2; return 1; }
  [[ "${stderr}" == *"no shasum or sha256sum"* ]] || { printf '%s\n' "${stderr}" >&2; return 1; }
}

@test "claude CLI: the native installer and the npm fallback both install the pinned version" {
  installer_stubs
  served_installer "printf '%s\\n' \"\$*\" >'${SANDBOX}/installer-ran'" 'exit 1'
  GA_CLAUDE_CLI_VERSION=9.8.7 run_install_with_pin ga_claude_install GA_CLAUDE_INSTALL_SHA256 "$(digest_of "${SERVED}")"
  [[ "${status}" -eq 0 ]] || { printf 'status=%s stderr=%s\n' "${status}" "${stderr}" >&2; return 1; }
  [[ "$(cat "${RAN_MARK}")" == "9.8.7" ]] || { echo "the checked installer did not get the pinned version" >&2; return 1; }
  grep -qxF 'npm i -g @anthropic-ai/claude-code@9.8.7' "${CALLS}" || return 1
  [[ "${stderr}" == *"Fetching the claude CLI 9.8.7 installer from ${GA_CLAUDE_INSTALL_URL}"* ]] || return 1
  [[ "${stderr}" == *'Fetching @anthropic-ai/claude-code@9.8.7 from the npm registry'* ]] || return 1
}

@test "claude CLI: a successful native install skips the npm fallback" {
  installer_stubs
  served_installer ": >'${SANDBOX}/installer-ran'"
  run_install_with_pin ga_claude_install GA_CLAUDE_INSTALL_SHA256 "$(digest_of "${SERVED}")"
  [[ "${status}" -eq 0 ]] || { printf 'status=%s stderr=%s\n' "${status}" "${stderr}" >&2; return 1; }
  [[ -e "${RAN_MARK}" ]] || { echo "the checked installer did not run" >&2; return 1; }
  ! grep -q '^npm ' "${CALLS}" || return 1
}

@test "claude CLI: a download that is not the recorded installer never runs, and the pinned npm package is installed" {
  installer_stubs
  served_installer ": >'${SANDBOX}/installer-ran'"
  local rows row name rc path reason tool
  # a PATH with the stubs and the few tools the function and the stubs need, and neither sha256 tool
  mkdir -p "${SANDBOX}/nosha"
  for tool in bash sh cat sed mktemp rm; do ln -s "$(command -v "${tool}")" "${SANDBOX}/nosha/${tool}"; done
  cp "${SANDBOX}/bin/curl" "${SANDBOX}/bin/npm" "${SANDBOX}/nosha/"
  # name | curl's exit status | PATH | what stderr says of it
  rows=(
    "another content under the same address|0|${PATH}|$(digest_of "${SERVED}"), not the recorded ${GA_CLAUDE_INSTALL_SHA256}"
    "a download that fails part-way|22|${PATH}|download failed"
    "no sha256 tool on the machine|0|${SANDBOX}/nosha|no shasum or sha256sum"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name rc path reason <<<"${row}"
    : >"${CALLS}"
    STUB_CURL_FILE="${SERVED}" STUB_CURL_RC="${rc}" PATH="${path}" GA_CLAUDE_CLI_VERSION=9.8.7 \
      run --separate-stderr ga_claude_install
    [[ "${status}" -eq 0 ]] || { printf '%s: status=%s stderr=%s\n' "${name}" "${status}" "${stderr}" >&2; return 1; }
    [[ ! -e "${RAN_MARK}" ]] || { printf '%s: the unchecked installer ran\n' "${name}" >&2; return 1; }
    grep -qxF 'npm i -g @anthropic-ai/claude-code@9.8.7' "${CALLS}" || { printf '%s: no npm fallback\n' "${name}" >&2; return 1; }
    [[ "${stderr}" == *"${reason}"* ]] || { printf '%s: stderr=%s\n' "${name}" "${stderr}" >&2; return 1; }
  done
}

# run_shown_step MODE STEP — one run_step around STEP with the real step-log classifier and only the
# painters stubbed. MODE: install = the live row, empty = scrolling. SCREEN gets the text, STEP_RC the status.
run_shown_step() {
  local mode="$1" step="$2"
  STEP_RC=0
  SCREEN="$(
    exec 3>&1 >/dev/null
    for fn in run_step classify_step_log _is_warning_line _classify_reprint_live _dump_step_log; do extract_launcher_fn "${fn}"; done
    c() { printf '%s' "$2"; }
    start_step_spinner() { :; }
    stop_step_spinner() { :; }
    build_install_progress_body() { :; }
    redraw_install_progress() { :; }
    delete_temp_file() { :; }
    TTY=/dev/fd/3 TMPDIR="${SANDBOX}" RENDER_MODE="${mode}" GA_VERBOSE="" G_OK=ok G_FAIL=x G_DOT=.
    run_step "a step" "${step}"
  )" || STEP_RC=$?
}

# The installer steps that warn, over stub tools; each ends with the status STUB_NPM_RC holds.
# WARNING_ROWS: name | step | what the warning says
warning_steps() {
  installer_stubs
  export STUB_NPM_RC
  install_claude_without_sha256_tool() {
    command() { [[ "$2" != sha* ]] && builtin command "$@"; }
    ga_claude_install
  }
  # psql's \warn: the rest of the line on stderr, the variable filled in
  psql() {
    sed -n 's/^\\warn \(.*\):rolename /\1tester /p' >&2
    return "${STUB_NPM_RC}"
  }
  WARNING_ROWS=(
    'another content under the address|ga_claude_install|claude CLI installer not run: the download from '
    'no sha256 tool on the machine|install_claude_without_sha256_tool|claude CLI installer not run: no shasum or sha256sum'
    'a grant PostgreSQL refuses|ga_pg_ensure_role|PostgreSQL role tester still may not create databases'
  )
}

@test "installer step: the live row and the scrolling output show a refused download and a refused right as warnings, whatever the step's status" {
  warning_steps
  local row name step said mode
  for row in "${WARNING_ROWS[@]}"; do
    IFS='|' read -r name step said <<<"${row}"
    for mode in install ''; do
      for STUB_NPM_RC in 0 1; do
        run_shown_step "${mode}" "${step}"
        [[ "${STEP_RC}" -eq "${STUB_NPM_RC}" && "${SCREEN}" == *"! WARN: ${said}"* ]] || {
          printf '%s, mode "%s", status %s of %s: %s\n' "${name}" "${mode}" "${STEP_RC}" "${STUB_NPM_RC}" "${SCREEN}" >&2
          return 1
        }
      done
    done
  done
}

@test "installer step: the indented lines below a warning are shown with it, and every other routine line is counted" {
  ga_detect_pg_exposure() { printf 'exposed:socket-trust\n'; }
  warn_between_routine_lines() {
    printf '  reading package lists\n' >&2
    ga_pg_harden_guide "GA_PG_HARDEN=0 is set"
    printf 'changed 3 packages\n      audited 4 packages\n' >&2
  }
  local shown said
  run_shown_step install warn_between_routine_lines
  shown="$(sed -n 's/^.*      ! //p' <<<"${SCREEN}")"
  said="$(ga_pg_harden_guide "GA_PG_HARDEN=0 is set" 2>&1)"
  [[ "${said}" == "WARN: "* && "${shown}" == "${said}" && "${SCREEN}" == *". 3 items"* ]] || {
    printf '%s\n' "${SCREEN}" >&2
    return 1
  }
}

@test "installer step: every line a step prints as a warning is shown and counted as one, and a healthy machine's line is not" {
  # the lines as their scripts word them
  local line warnings=(
    '  warn : dangling GA symlink: /opt/target/agents/gone.md'
    'COLLISION: a different user file already exists at /opt/target/agents/mine.md (not our symlink)'
    'skip (foreign symlink): /opt/target/agents/theirs.md -> /opt/theirs.md'
    'WARNING: retired launchd residue left in place — doctor and the next autoagent-cycle retry the retirement'
    'uninstall: warn: could not fully remove /opt/ga/monitor/node_modules (continuing)'
    '[oss-db-setup] WARN: backup-dir resolver unavailable (/opt/ga/lib.sh) — using the default location'
    'atrium-config: WARNING: explicit [meta].timezone=Asia/Seoul differs from detected host tz UTC — schedules/timestamps follow the explicit value'
  ) healthy=(
    '  ok   : no dangling GA symlinks'
    '  skip (already wired): PreToolUse -> validate-secret-scan.sh (matcher=Write|Edit|MultiEdit)'
    "WARNING: The script normalizer is installed in '/opt/python/bin' which is not on PATH."
  )
  every_line() { printf '%s\n' "${healthy[@]}" "${warnings[@]}" >&2; }
  run_shown_step install every_line
  for line in "${warnings[@]}"; do
    [[ "${SCREEN}" == *"      ! ${line}"* ]] || {
      printf 'not shown as a warning: %s\n%s\n' "${line}" "${SCREEN}" >&2
      return 1
    }
  done
  [[ "$(grep -c '      ! ' <<<"${SCREEN}")" -eq "${#warnings[@]}" && "${SCREEN}" == *". ${#healthy[@]} items"* ]] || {
    printf 'a healthy line shown as a warning: %s\n' "${SCREEN}" >&2
    return 1
  }
  run_panel_steps every_line
  [[ "${SCREEN}" == *"  ${#warnings[@]} warning(s) in this step."* ]] || {
    printf 'panel: %s\n' "${SCREEN}" >&2
    return 1
  }
}

@test "installer step: an indented error right below a warning is shown as an error, with what follows it" {
  warn_then_fail() { printf 'WARN: first\n  its detail\n  FATAL: second\n    after it\n' >&2; }
  run_shown_step '' warn_then_fail
  [[ "$(grep -c '      ! ' <<<"${SCREEN}")" -eq 2 && "${SCREEN}" == *"      ! WARN: first"* \
    && "${SCREEN}" == *"      !   its detail"* && "${SCREEN}" == *"      x   FATAL: second"* ]] || {
    printf '%s\n' "${SCREEN}" >&2
    return 1
  }
}

@test "installer step: an unreachable backup folder resolver is shown as a warning" {
  extract_launcher_fn ga_resolve_backup_dir
  log() { printf '%s\n' "$*" >&2; }
  export ATRIUM_CONFIG_LIB="${SANDBOX}/no-such-lib.sh"
  run_shown_step install ga_resolve_backup_dir
  [[ "${STEP_RC}" -eq 0 && "${SCREEN}" == *"! WARN: backup-dir resolver unavailable (${ATRIUM_CONFIG_LIB})"* ]] || {
    printf 'status %s: %s\n' "${STEP_RC}" "${SCREEN}" >&2
    return 1
  }
}

# run_panel_steps STEP… — each STEP as a menu install runs it, then two returns to the menu: the real panel step,
# runner, classifier and cooked prompt; only the painters and the terminal modes are stubbed. SCREEN gets what is
# written to the terminal, STEP_RC the last failing status; LOGS is this call's own folder for the step logs.
run_panel_steps() {
  LOGS="$(mktemp -d "${SANDBOX}/logs.XXXXXX")"
  STEP_RC=0
  printf 'k' >"${SANDBOX}/tty"
  (
    for fn in preflight_panel_step preflight_run_cmd run_step classify_step_log _is_warning_line _keep_warned_log \
      delete_temp_file enter_nav_state _run_cooked _tui_ask; do extract_launcher_fn "${fn}"; done
    for fn in draw_workbox build_run_bar build_counter_str build_install_progress_body paint_workbox_body_inner redraw_frame_inplace \
      paint_workbox_body_row2_inner start_step_spinner stop_step_spinner tp stty reset_plate_geometry \
      apply_plate_geometry; do eval "${fn}() { :; }"; done
    c() { printf '%s' "$2"; }
    TTY="${SANDBOX}/tty" TMPDIR="${LOGS}" TTY_SAVED="" GA_VERBOSE="" G_OK=ok G_FAIL=x G_DOT=. C_ACCENT="" STEP_LAST_FAIL_LOG=""
    rc=0
    for step in "$@"; do preflight_panel_step "step ${step}" "" "${step}" || rc=$?; done
    enter_nav_state
    enter_nav_state
    exit "${rc}"
  ) || STEP_RC=$?
  SCREEN="$(cat "${SANDBOX}/tty")"
}

@test "installer panel: a refused download and a refused right leave their count and the log to read, mode 0600, whatever the step's status" {
  warning_steps
  local row name step text copy
  for row in "${WARNING_ROWS[@]}"; do
    IFS='|' read -r name step text <<<"${row}"
    for STUB_NPM_RC in 0 1; do
      run_panel_steps "${step}"
      copy="$(sed -n 's/^  1 warning(s) in this step\. Read them in \(.*\)\.$/\1/p' <<<"${SCREEN}")"
      [[ "${STEP_RC}" -eq "${STUB_NPM_RC}" && "${SCREEN}" == *"step ${step}"* && "${SCREEN}" != *"${text}"* ]] \
        && [[ -f "${copy}" && "$(find "${LOGS}" -type f -perm 600)" == "${copy}" && "$(find "${LOGS}" -type f)" == "${copy}" ]] \
        && grep -qF "WARN: ${text}" "${copy}" || {
        printf '%s, status %s of %s, copy "%s": %s\n' "${name}" "${STEP_RC}" "${STUB_NPM_RC}" "${copy}" "${SCREEN}" >&2
        return 1
      }
    done
  done
}

@test "installer panel: each step that warns gets its own count, a step that does not leaves neither a sentence nor a log" {
  quiet_step() { printf '  ok   : no dangling GA symlinks\nchanged 3 packages\nnpm error noise\n' >&2; }
  twice() { printf "  warn: dropdb 'glass_atrium' failed (server unreachable?) — skipped (advisory)\nWARN: first\n  its detail\n" >&2; }
  # the uninstall's own step, with a folder where the token file belongs: the delete fails, the step's status is 0
  extract_launcher_fn remove_headless_token
  log() { printf '%s\n' "$*" >&2; }
  claude_auth_secrets_file() { printf '%s\n' "${SANDBOX}/claude-auth.env"; }
  local DRY_RUN=false
  mkdir -p "${SANDBOX}/claude-auth.env"
  run_panel_steps quiet_step
  [[ "${SCREEN}" == k && -z "$(find "${LOGS}" -type f)" ]] || {
    printf 'without a warning: %s\n' "${SCREEN}" >&2
    return 1
  }
  run_panel_steps twice quiet_step remove_headless_token
  [[ "${STEP_RC}" -eq 0 && "$(grep -c 'warning(s)' <<<"${SCREEN}")" -eq 2 && "$(find "${LOGS}" -type f | wc -l)" -eq 2 \
    && "${SCREEN}" == *"step twice"$'\n'"  2 warning(s) in this step. Read them in "*"step remove_headless_token"$'\n'"  1 warning(s) in this step. Read them in "* ]] || {
    printf 'status %s: %s\n' "${STEP_RC}" "${SCREEN}" >&2
    return 1
  }
}

@test "installer panel: warnings whose log cannot be kept are still counted on the screen, and no part of the log stays" {
  extract_launcher_fn _keep_warned_log
  extract_launcher_fn delete_temp_file
  local copies="${SANDBOX}/copies" row name folder log
  mkdir -p "${copies}"
  # name | folder of the copy | the step's log
  for row in "no folder for the copy|${copies}/none|${DEPS_SH}" "a log that cannot be read|${copies}|${copies}/none"; do
    IFS='|' read -r name folder log <<<"${row}"
    STEP_LABEL_ACTIVE_CUR="a step" STEP_WARNING_NOTES=""
    TMPDIR="${folder}" _keep_warned_log "${log}" 1
    [[ "${STEP_WARNING_NOTES}" == $'a step\n  1 warning(s) in this step. Their log could not be kept.\n' && -z "$(ls -A "${copies}")" ]] || {
      printf '%s: %s; left: %s\n' "${name}" "${STEP_WARNING_NOTES}" "$(ls -A "${copies}")" >&2
      return 1
    }
  done
}

@test "consent summary labels name each installer's source and the pinned claude CLI version" {
  run ga_label_homebrew_install
  [[ "${output}" == *"${GA_HOMEBREW_INSTALL_URL}"* ]] || return 1
  [[ "${output}" == *"/${GA_HOMEBREW_INSTALL_COMMIT}/"* ]] || return 1
  [[ "${output}" == *'run only when its sha256 is the one recorded'* ]] || return 1
  [[ "${output}" != *'not version-pinned'* ]] || return 1
  GA_CLAUDE_CLI_VERSION=9.8.7 run ga_label_claude_cli_install
  [[ "${output}" == *'claude CLI 9.8.7'* ]] || return 1
  [[ "${output}" == *"${GA_CLAUDE_INSTALL_URL}"* ]] || return 1
  [[ "${output}" == *'run only when its sha256 is the one recorded'* ]] || return 1
  [[ "${output}" == *'@anthropic-ai/claude-code@9.8.7'* ]] || return 1
}

# === ga_cmd_brew_batch stays a clean formula list (no --no-ask threaded in) ===========

@test "ga_cmd_brew_batch emits 'brew install <formulae>' with NO --no-ask / -y flag" {
  # deterministic missing-set (override the real-machine probe).
  ga_brew_missing_set() { printf 'postgresql@18\nbun\ntmux\n'; }
  run ga_cmd_brew_batch
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "brew install postgresql@18 bun tmux" ]]
  # the builder must NOT carry non-interactivity — that is the env's job (HOMEBREW_NO_ASK).
  [[ "${output}" != *"--no-ask"* ]]
  [[ "${output}" != *"--yes"* ]]
  [[ "${output}" != *" -y"* ]]
}

@test "ga_cmd_brew_batch emits empty when the missing-set is empty (skip guard)" {
  ga_brew_missing_set() { printf ''; }
  run ga_cmd_brew_batch
  [[ "${status}" -eq 0 ]]
  [[ -z "${output}" ]]
}

@test "a stubbed brew invoked with the batch argv SEES HOMEBREW_NO_ASK=1" {
  ga_brew_missing_set() { printf 'postgresql@18\nbun\n'; }
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  # stub brew records the ask-mode env it was called with, then no-ops.
  printf '#!/bin/bash\nprintf "%%s" "${HOMEBREW_NO_ASK:-UNSET}" > "%s/brew-noask"\nexit 0\n' \
    "${SANDBOX}" >"${stub}/brew"
  chmod +x "${stub}/brew"

  local cmd argv
  cmd="$(ga_cmd_brew_batch)"
  # mirror preflight_run_cmd: split the harness-built string into argv on space (no eval).
  IFS=' ' read -ra argv <<<"${cmd}"
  # run the batch under the consented-block env with the stub brew on PATH.
  PATH="${stub}:${PATH}" HOMEBREW_NO_ASK=1 "${argv[@]}"

  [[ "$(cat "${SANDBOX}/brew-noask")" == "1" ]]
}

# === node is FLOOR-gated (major >= 24), not pinned to a single major ==================

# _node_stub — put a `node` on a stub PATH dir that reports the given version string.
_node_stub() {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  printf '#!/bin/bash\nprintf "%%s\\n" "%s"\n' "$1" >"${stub}/node"
  chmod +x "${stub}/node"
}

@test "ga_detect_node is 'present' for node 24 (the CI-pinned default)" {
  _node_stub "v24.3.1"
  [[ "$(PATH="${SANDBOX}/bin:${PATH}" ga_detect_node)" == "present" ]]
}

@test "ga_detect_node is 'present' for a NEWER major (25, 26) — no second node forced" {
  _node_stub "v26.1.0"
  [[ "$(PATH="${SANDBOX}/bin:${PATH}" ga_detect_node)" == "present" ]]
  _node_stub "v25.0.0"
  [[ "$(PATH="${SANDBOX}/bin:${PATH}" ga_detect_node)" == "present" ]]
}

@test "ga_detect_node is 'wrong-version' for an OLDER major (22)" {
  _node_stub "v22.12.0"
  [[ "$(PATH="${SANDBOX}/bin:${PATH}" ga_detect_node)" == "wrong-version" ]]
}

@test "ga_detect_node is 'absent' when no node is on PATH" {
  local empty="${SANDBOX}/emptybin"
  mkdir -p "${empty}"
  [[ "$(PATH="${empty}" ga_detect_node)" == "absent" ]]
}

# === sqlite is FTS5-CAPABILITY-gated (not bare presence) ==============================

@test "ga_detect_sqlite_fts5 is 'present' when system sqlite3 supports FTS5" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  # a sqlite3 that SUCCEEDS the in-memory FTS5 create (module compiled in).
  printf '#!/bin/bash\nexit 0\n' >"${stub}/sqlite3"
  chmod +x "${stub}/sqlite3"
  [[ "$(PATH="${stub}:${PATH}" ga_detect_sqlite_fts5)" == "present" ]]
}

@test "ga_detect_sqlite_fts5 is 'wrong-version' when sqlite3 exists but LACKS FTS5" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  # a sqlite3 present on PATH but FAILING the FTS5 create (no FTS5 module).
  printf '#!/bin/bash\nexit 1\n' >"${stub}/sqlite3"
  chmod +x "${stub}/sqlite3"
  [[ "$(PATH="${stub}:${PATH}" ga_detect_sqlite_fts5)" == "wrong-version" ]]
}

@test "ga_detect_sqlite_fts5 is 'absent' when no sqlite3 is on PATH" {
  # empty PATH dir → command -v sqlite3 fails; the detect body is pure builtins otherwise.
  local empty="${SANDBOX}/emptybin"
  mkdir -p "${empty}"
  [[ "$(PATH="${empty}" ga_detect_sqlite_fts5)" == "absent" ]]
}

@test "the FTS5 probe queries an IN-MEMORY db (:memory:), never a real file" {
  # DRIVES the probe with a RECORDING sqlite3 stub. The three verdict cases above stub sqlite3
  # arg-blind (exit 0/1 regardless of argv), so the db handle itself is otherwise unpinned:
  # repointing the probe at a real file passes all three while breaking the "cheap read-only,
  # no disk, no mutation" contract on a fresh Mac (a read-only cwd, a leftover artifact).
  local argfile="${SANDBOX}/sqlite3.argv"
  sqlite3() { printf '%s\n%s\n' "$1" "$*" >"${argfile}"; return 0; }
  local verdict db argv
  verdict="$(ga_detect_sqlite_fts5)"
  db="$(sed -n '1p' "${argfile}")"
  argv="$(sed -n '2p' "${argfile}")"
  [[ "${verdict}" == "present" ]] \
    && [[ "${db}" == ":memory:" ]] \
    && [[ "${argv}" == *"fts5"* ]]
}

@test "ga_brew_missing_set ADDS 'sqlite' when FTS5 is absent (wrong-version)" {
  # neutralize every other probe so 'sqlite' is the ONLY possible entry.
  ga_detect_sqlite_fts5() { printf 'wrong-version\n'; }
  ga_detect_postgres() { printf 'present\n'; }
  ga_detect_node() { printf 'present\n'; }
  ga_detect_bun() { printf 'present\n'; }
  ga_detect_cli_tool() { printf 'present\n'; }
  run ga_brew_missing_set
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "sqlite" ]]
}

@test "ga_brew_missing_set OMITS 'sqlite' when system sqlite3 already has FTS5" {
  ga_detect_sqlite_fts5() { printf 'present\n'; }
  ga_detect_postgres() { printf 'present\n'; }
  ga_detect_node() { printf 'present\n'; }
  ga_detect_bun() { printf 'present\n'; }
  ga_detect_cli_tool() { printf 'present\n'; }
  run ga_brew_missing_set
  [[ "${status}" -eq 0 ]]
  [[ "${output}" != *"sqlite"* ]]
}

# === python — the pip --user / --break-system-packages builder split =================

@test "python: ga_cmd_python_libs_user emits the user-site worker, the override only on the retry" {
  ga_python_missing_set() { printf 'psycopg==3.3.4\nPyYAML==6.0.3\n'; }
  run ga_cmd_python_libs_user
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "ga_python_libs_user_install" ]]
  run ga_cmd_python_libs_break_system
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "ga_python_libs_break_system_install" ]]
}

@test "python: the two workers hand pip the SAME hashed files, the override on the retry alone" {
  ga_python_missing_set() { printf 'psycopg==3.3.4\nPyYAML==6.0.3\n'; }
  python3() { printf '%s\n' "$*"; }
  local want="--require-hashes --only-binary=:all: -r ${GA_PYTHON_PIN_DIR}/psycopg.txt -r ${GA_PYTHON_PIN_DIR}/PyYAML.txt"
  run ga_python_libs_user_install
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "-m pip install --user ${want}" ]]
  run ga_python_libs_break_system_install
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "-m pip install --user --break-system-packages ${want}" ]]
}

@test "python: the consent line names --user, --require-hashes and the missing pins" {
  ga_python_missing_set() { printf 'psycopg==3.3.4\nPyYAML==6.0.3\n'; }
  run ga_label_python_libs_user
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "python3 -m pip install --user --require-hashes psycopg==3.3.4 PyYAML==6.0.3" ]]
  [[ "${output}" != *"--break-system-packages"* ]]
}

@test "python: builders, consent line and workers do nothing when nothing is missing (skip guard)" {
  ga_python_missing_set() { printf ''; }
  python3() { printf 'pip ran\n'; }
  run ga_cmd_python_libs_user
  [[ -z "${output}" ]]
  run ga_cmd_python_libs_break_system
  [[ -z "${output}" ]]
  run ga_label_python_libs_user
  [[ -z "${output}" ]]
  run ga_python_libs_user_install
  [[ "${status}" -eq 0 && -z "${output}" ]]
  run ga_python_libs_break_system_install
  [[ "${status}" -eq 0 && -z "${output}" ]]
}

# === DUAL call-context dispatch (static) — boxed(menu) vs scroll(passthrough) =========

@test "dispatch(static): run_dependency_preflight discriminates menu fd3 from passthrough" {
  # the guard: non-owned TTY that is exactly the menu's fd3 → boxed; everything else scroll.
  # Sole assertion of the /dev/fd/3 discriminator repo-wide (every other match is a prose comment),
  # so a swap to another fd would otherwise red nothing.
  local body
  body="$(awk '/^run_dependency_preflight\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  grep -qF 'if [[ "${PREFLIGHT_TTY_OWNED}" == "false" && "${TTY}" == "/dev/fd/3" ]]; then' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh \
    && grep -qE '^_run_dependency_preflight_boxed\(\) \{' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh \
    && grep -qE '^_run_dependency_preflight_scroll\(\) \{' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh \
    && [[ -n "${body}" ]] \
    && [[ "${body}" == *'_run_dependency_preflight_boxed'* ]] \
    && [[ "${body}" == *'_run_dependency_preflight_scroll'* ]]
}

# === interactive gates run in the alt-screen bracket (mirrors _confirm_pregate) =======

@test "gates(static): the grouped-consent + claude-auth gates each run in a preflight_bracket" {
  # Both non-guide interactive gates drop to the cooked-scrollback bracket. The Xcode CLT third is
  # already homed in test/run-step-fail-return.bats ("hash-r(static)"), so it is NOT re-asserted here.
  # The kept `consent:` case pins confirm_typed PRESENCE, not the bracket wrapping the gate —
  # dropping either `preflight_bracket ` prefix below reds only here.
  grep -qF 'preflight_bracket preflight_grouped_consent' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh \
    && grep -qF 'preflight_bracket preflight_guide_claude_auth' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
}

@test "bracket(live): preflight_bracket drops to cooked scrollback for the gate, restores raw + rc" {
  # The gates(static) row above pins the WIRING (each gate runs in a bracket); this pins the
  # bracket's OWN behaviour, which is what makes that wiring worth anything. Driven in-process:
  # the gate observes the state the bracket left it, and the tp trace records the drop/re-enter
  # ORDER. If the bracket stops dropping the alt-screen + releasing raw mode, every interactive
  # gate prompts into an invisible raw alt-screen and the installer reads as hung.
  TP_TRACE=""
  tp() { TP_TRACE="${TP_TRACE}$1 "; }
  stty() { :; }
  stop_idle_spinner() { :; }
  reset_plate_geometry() { :; }
  apply_plate_geometry() { :; }
  TTY="/dev/null"
  TTY_SAVED=""
  RAW_ACTIVE=true
  GATE_RAW="" GATE_TRACE=""
  _gate_probe() { GATE_RAW="${RAW_ACTIVE}"; GATE_TRACE="${TP_TRACE}"; return 7; }
  extract_launcher_fn preflight_bracket
  local rc=0
  preflight_bracket _gate_probe || rc=$?
  [[ "${GATE_TRACE}" == *"rmcup"* ]] \
    && [[ "${GATE_TRACE}" != *"smcup"* ]] \
    && [[ "${GATE_RAW}" == "false" ]] \
    && [[ "${TP_TRACE}" == *"rmcup"*"smcup"* ]] \
    && [[ "${RAW_ACTIVE}" == "true" ]] \
    && [[ "${rc}" -eq 7 ]]
}

@test "panel/scroll(static): brew batch + claude CLI engage the BAIL-GUARDED runner in BOTH paths" {
  # FALLBACK to source text, deliberately: nothing in CI drives _run_dependency_preflight_boxed
  # or _scroll (test/deps-preflight-exec-harness.sh is their only executor and no .bats file or
  # CI job invokes it), so this wiring has no dynamic twin — the same basis the six kept
  # both-paths rows were kept on. Keyed on a STABLE label PREFIX rather than the full
  # parenthetical, so rewording a label survives while swapping or dropping the bail-guarded
  # wrapper reds. Losing the guard lets a failed brew batch cascade into the pg/claude steps
  # instead of bailing, and drops the step's output out of the frame.
  local boxed scroll
  boxed="$(awk '/^_run_dependency_preflight_boxed\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  scroll="$(awk '/^_run_dependency_preflight_scroll\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  [[ -n "${boxed}" ]] \
    && [[ -n "${scroll}" ]] \
    && [[ "${boxed}" == *'preflight_panel_step_or_bail "brew batch'* ]] \
    && [[ "${boxed}" == *'preflight_panel_step_or_bail "claude CLI'* ]] \
    && [[ "${scroll}" == *'preflight_run_or_bail_framed "brew batch'* ]] \
    && [[ "${scroll}" == *'preflight_run_or_bail_framed "claude CLI'* ]]
}

@test "scroll(static): the passthrough path never paints into a never-drawn work box" {
  # Same no-dynamic-twin fallback as the row above. A NEGATIVE token guard is where that
  # fallback costs least: no reformat introduces the token and no behaviour-preserving rewrite
  # trips it. Guards the copy-paste regression — lifting a panel step out of the boxed path
  # into the scroll path draw_workbox's into a box the passthrough never engaged.
  local body
  body="$(awk '/^_run_dependency_preflight_scroll\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  [[ -n "${body}" ]] \
    && [[ "${body}" == *'preflight_line'* ]] \
    && [[ "${body}" != *'preflight_panel_step'* ]]
}

# === the sudo installer stays UNframed + off the panel in BOTH paths ==================

@test "Homebrew(static): sudo installer stays UNframed + off the spinner panel" {
  # passthrough path: bare unframed runner (its live sudo prompt stays on the visible path).
  grep -qF 'preflight_run_or_bail "Homebrew install"' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  # boxed path: a cooked-scrollback bracket (NOT a panel step — a panel fd-capture would
  # swallow the sudo prompt; a bracket carries no TUI spinner at all → "spinner-suppressed").
  grep -qF 'preflight_bracket preflight_run_or_bail "Homebrew install"' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  # NEVER framed and NEVER a panel step for the Homebrew installer.
  run awk -v p='preflight_run_or_bail_framed "Homebrew install"' 'index($0,p){c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -eq 0 ]]
  run awk -v p='preflight_panel_step_or_bail "Homebrew install"' 'index($0,p){c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -eq 0 ]]
  run awk -v p='preflight_panel_step "Homebrew install"' 'index($0,p){c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -eq 0 ]]
}

# === the launcher exports HOMEBREW_NO_ASK before the Homebrew step ====================

@test "static: NONINTERACTIVE + HOMEBREW_NO_ASK + NO_ENV_HINTS as one local -x per path" {
  # ONE single-line three-var export in EACH render path (boxed + scroll = 2 total) — never
  # split into three separate exports, and colocated with the consented auto-work block.
  run awk '/^[[:space:]]*local -x NONINTERACTIVE=1 HOMEBREW_NO_ASK=1 HOMEBREW_NO_ENV_HINTS=1[[:space:]]*$/{c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -eq 2 ]]
}

@test "static: the HOMEBREW_NO_ASK export PRECEDES the Homebrew install call site" {
  local env_ln hb_ln
  env_ln="$(grep -nE '^\s*local -x NONINTERACTIVE=1 HOMEBREW_NO_ASK=1' "${GA}"/lib/ga-tui-preflight.sh | head -n1 | cut -d: -f1)"
  hb_ln="$(grep -nF 'preflight_run_or_bail "Homebrew install"' "${GA}"/lib/ga-tui-preflight.sh | head -n1 | cut -d: -f1)"
  [[ -n "${env_ln}" && -n "${hb_ln}" ]]
  [[ "${env_ln}" -lt "${hb_ln}" ]]
}

@test "live: the boxed PEP-668 retry AUTO-runs — no bracket, no typed consent" {
  # DRIVES _preflight_python_libs_boxed with the environment build and the pip --user step both
  # scripted to fail (the build failure, then the PEP-668 shape). A second gate here is a HANG,
  # not a cosmetic regression: the boxed render cannot show a typed prompt, so a confirm_typed
  # around a fallback stalls the installer on a question the user never sees, as Homebrew's own
  # ask-mode prompt would. confirm_typed / preflight_bracket / enter_run_state are stubbed as
  # RECORDERS, so any of them appearing reds this.
  ga_detect_python_libs() { printf 'absent\n'; }
  ga_cmd_python_env() { printf 'ENV_CMD\n'; }
  ga_cmd_python_libs_user() { printf 'USER_CMD\n'; }
  ga_cmd_python_libs_break_system() { printf 'BREAK_CMD\n'; }
  GATED="" STEPS=""
  confirm_typed() { GATED="${GATED}confirm_typed "; return 0; }
  preflight_bracket() { GATED="${GATED}bracket "; "$@"; }
  enter_run_state() { GATED="${GATED}enter_run_state "; }
  preflight_panel_step() { STEPS="${STEPS}[$1|$3]"; [[ "$3" == "BREAK_CMD" ]] && return 0; return 1; }
  extract_launcher_fn _preflight_python_libs_boxed
  local rc=0
  _preflight_python_libs_boxed || rc=$?
  [[ "${rc}" -eq 0 ]] \
    && [[ "${STEPS}" == "[python libs (pinned environment)|ENV_CMD][python libs (pip --user)|USER_CMD][python libs (--break-system-packages)|BREAK_CMD]" ]] \
    && [[ -z "${GATED}" ]]
}

# The python-libs step in both render paths, one row per outcome of the environment build:
#   name | ga_cmd_python_env output | commands that fail | expected command order | expected rc
PYTHON_STEP_ROWS=(
  'the environment builds: nothing else runs|ENV_CMD||ENV_CMD|0'
  'the build fails: the user-site line runs|ENV_CMD|ENV_CMD|ENV_CMD USER_CMD|0'
  'no environment can be built: the user-site line runs first|||USER_CMD|0'
  'build and user-site line fail: the override runs|ENV_CMD|ENV_CMD USER_CMD|ENV_CMD USER_CMD BREAK_CMD|0'
  'every line fails: the last rc is returned|ENV_CMD|ENV_CMD USER_CMD BREAK_CMD|ENV_CMD USER_CMD BREAK_CMD|7'
)

# Drive one python-libs variant over PYTHON_STEP_ROWS. Args: $1=function under test.
# The step runners are recorders: RAN gets each command in order, a listed command returns 7.
run_python_step_rows() {
  local fn="$1" row name env_out failing want_order want_rc rc
  ga_detect_python_libs() { printf 'absent\n'; }
  ga_cmd_python_env() { printf '%s' "${ENV_OUT}"; }
  ga_cmd_python_libs_user() { printf 'USER_CMD\n'; }
  ga_cmd_python_libs_break_system() { printf 'BREAK_CMD\n'; }
  C_ALERT=""
  c() { printf '%s' "$2"; }
  preflight_line() { LOGGED="${LOGGED}$1"$'\n'; }
  record_python_step() {
    RAN="${RAN:+${RAN} }$1"
    [[ " ${FAILING} " == *" $1 "* ]] && return 7
    return 0
  }
  preflight_run_cmd() { record_python_step "$2"; }
  preflight_panel_step() { LOGGED="${LOGGED}$2"$'\n'; record_python_step "$3"; }
  extract_launcher_fn "${fn}"
  for row in "${PYTHON_STEP_ROWS[@]}"; do
    IFS='|' read -r name env_out failing want_order want_rc <<<"${row}"
    ENV_OUT="${env_out}" FAILING="${failing}" RAN="" LOGGED="" rc=0
    "${fn}" || rc=$?
    [[ "${RAN}" == "${want_order}" && "${rc}" -eq "${want_rc}" ]] || {
      echo "${fn} — ${name}: ran [${RAN}] rc=${rc}, expected [${want_order}] rc=${want_rc}"
      return 1
    }
    # A run that left the environment path says so where the user sees it.
    if [[ "${want_order}" == *USER_CMD* && "${LOGGED}" != *"pip --user"* ]]; then
      echo "${fn} — ${name}: the fallback to pip --user was not surfaced: ${LOGGED}"
      return 1
    fi
  done
}

@test "python libs (scroll): the environment build runs first and every fallback is surfaced" {
  run_python_step_rows preflight_install_python_libs
}

@test "python libs (boxed): the environment build runs first and every fallback is surfaced" {
  run_python_step_rows _preflight_python_libs_boxed
}

# A run with no terminal continues instead of stopping only when the python-libs line is the whole
# consent list, every package still imports, and every guide gate is met.
#   name | consent list is only the python line | packages import | CLT | claude auth | fakechat | expected
PYTHON_PENDING_ROWS=(
  'only the environment is pending and the packages import|yes|yes|present|present|present|yes'
  'a package does not import|yes|no|present|present|present|no'
  'another install line is pending too|no|yes|present|present|present|no'
  'the developer tools guide is pending|yes|yes|absent|present|present|no'
  'the sign-in guide is pending|yes|yes|present|absent|present|no'
  'the channel plugin is pending|yes|yes|present|present|absent|no'
)

@test "python libs (no terminal): only a pending environment with importable packages lets the run continue" {
  local row name only ready clt auth fakechat want got
  extract_launcher_fn preflight_only_python_env_pending
  ga_label_python_env() { printf 'PYTHON_LINE\n'; }
  ga_python_runtime_ready() { printf '%s\n' "${READY}"; }
  ga_detect_xcode_clt() { printf '%s\n' "${CLT}"; }
  ga_detect_claude_auth() { printf '%s\n' "${AUTH}"; }
  ga_detect_fakechat() { printf '%s\n' "${FAKECHAT}"; }
  for row in "${PYTHON_PENDING_ROWS[@]}"; do
    IFS='|' read -r name only ready clt auth fakechat want <<<"${row}"
    READY="${ready}" CLT="${clt}" AUTH="${auth}" FAKECHAT="${fakechat}"
    # shellcheck disable=SC2034  # read by the extracted function
    PREFLIGHT_SUMMARY=$'PYTHON_LINE\n'
    # shellcheck disable=SC2034
    [[ "${only}" == "yes" ]] || PREFLIGHT_SUMMARY=$'brew install jq\nPYTHON_LINE\n'
    got="$(preflight_only_python_env_pending)"
    [[ "${got}" == "${want}" ]] || {
      echo "${name}: got ${got}, expected ${want}"
      return 1
    }
  done
}

@test "python libs (no terminal): a run whose one pending item is the environment continues and releases the tty; any other stops" {
  local rc err
  extract_launcher_fn run_dependency_preflight
  preflight_build_summary() { :; }
  ga_manual_missing_set() { :; }
  preflight_all_present() { printf 'no\n'; }
  # shellcheck disable=SC2034  # read by the extracted function
  preflight_ensure_tty() { PREFLIGHT_NONINTERACTIVE=true; }
  preflight_only_python_env_pending() { printf '%s\n' "${ONLY_PYTHON}"; }
  preflight_release_tty() { RELEASED=$((RELEASED + 1)); }
  log() { LOGGED="${LOGGED}$*"; }
  _run_dependency_preflight_boxed() { INSTALLS=$((INSTALLS + 1)); }
  _run_dependency_preflight_scroll() { INSTALLS=$((INSTALLS + 1)); }
  # shellcheck disable=SC2034
  PREFLIGHT_SUMMARY=$'PYTHON_LINE\n' PREFLIGHT_TTY_OWNED=true TTY=/dev/fd/4

  ONLY_PYTHON=yes RELEASED=0 INSTALLS=0 LOGGED="" rc=0
  run_dependency_preflight 2>"${BATS_TEST_TMPDIR}/err" || rc=$?
  err="$(cat "${BATS_TEST_TMPDIR}/err")"
  [[ "${rc}" -eq 0 && "${RELEASED}" -eq 1 && "${INSTALLS}" -eq 0 && -z "${err}" ]] || {
    echo "environment only: rc=${rc} released=${RELEASED} installs=${INSTALLS} stderr=${err}"
    return 1
  }
  [[ "${LOGGED}" == *"every python package imports"* ]] || {
    echo "environment only: the pending environment is not named: ${LOGGED}"
    return 1
  }

  ONLY_PYTHON=no RELEASED=0 INSTALLS=0 rc=0
  run_dependency_preflight 2>"${BATS_TEST_TMPDIR}/err" || rc=$?
  err="$(cat "${BATS_TEST_TMPDIR}/err")"
  [[ "${rc}" -eq 1 && "${INSTALLS}" -eq 0 && "${err}" == *"FATAL: dependency preflight needs to install/guide missing dependencies"* ]] || {
    echo "something else pending: rc=${rc} installs=${INSTALLS} stderr=${err}"
    return 1
  }
}

@test "live: the scroll PEP-668 retry AUTO-runs with a VISIBLE override log, no typed consent" {
  # Passthrough twin of the row above. The override must also be SURFACED, not silent: the
  # assertion is that a preflight_line names --break-system-packages, not that it carries any
  # particular sentence, so the log can be reworded but never deleted.
  ga_detect_python_libs() { printf 'absent\n'; }
  ga_cmd_python_env() { printf 'ENV_CMD\n'; }
  ga_cmd_python_libs_user() { printf 'USER_CMD\n'; }
  ga_cmd_python_libs_break_system() { printf 'BREAK_CMD\n'; }
  GATED="" CMDS="" LOGGED=""
  C_ALERT=""
  confirm_typed() { GATED="${GATED}confirm_typed "; return 0; }
  preflight_bracket() { GATED="${GATED}bracket "; "$@"; }
  c() { printf '%s' "$2"; }
  preflight_line() { LOGGED="${LOGGED}$1"$'\n'; }
  preflight_run_cmd() { CMDS="${CMDS}[$1|$2]"; [[ "$2" == "BREAK_CMD" ]] && return 0; return 1; }
  extract_launcher_fn preflight_install_python_libs
  local rc=0
  preflight_install_python_libs || rc=$?
  [[ "${rc}" -eq 0 ]] \
    && [[ "${CMDS}" == *"|USER_CMD]"* ]] \
    && [[ "${CMDS}" == *"|BREAK_CMD]"* ]] \
    && [[ -z "${GATED}" ]] \
    && [[ "${LOGGED}" == *"--break-system-packages"* ]]
}

# === fakechat + python steps stay NON-FATAL (warn-and-continue) =======================

@test "static: the boxed fakechat + python steps are non-fatal (|| true, never bail)" {
  grep -qF '_preflight_fakechat_boxed || true' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  grep -qF '_preflight_python_libs_boxed || true' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
}

# === consent gate not weakened ========================================================

@test "consent: grouped gate still fronts the batch on a typed confirmation" {
  # the fix must NOT bypass consent — the grouped gate still calls confirm_typed.
  local body
  body="$(awk '/^preflight_grouped_consent\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  [[ -n "${body}" ]]
  [[ "${body}" == *'confirm_typed'* ]]
}

# === Up-front count pass: shared STEP_TOTAL + per-group runnable counts ===========

# extract_launcher_fn — eval a single named launcher or lib function into the test shell so it can be
# DRIVEN dynamically (its detect/render deps are stubbed by each caller) without booting the TUI.
extract_launcher_fn() {
  eval "$(awk -v fn="$1" 'index($0, fn "() {") == 1 {f = 1} f {print} f && /^}/ {exit}' "${LAUNCHER}" "${GA}"/lib/ga-*.sh)"
}

@test "count(cold): cold Mac (postgresql@18 in brew missing-set) counts BOTH pg steps → 7 total" {
  extract_launcher_fn preflight_count_and_gate
  # cold bare-Mac: the brew missing-set carries postgresql@18 (a FRESH cluster) + claude absent.
  # The STALE live ga_detect_postgres reads 'absent' up-front (psql is still inside the brew batch),
  # so a live-detect count would WRONGLY zero the pg steps — the missing-set derivation must win.
  ga_brew_missing_set() { printf 'postgresql@18\nnode@24\nbun\nsqlite\n'; }
  ga_detect_postgres() { printf 'absent\n'; }            # stale — must NOT drive the pg count
  ga_detect_postgres_role() { printf 'present-but-down\n'; }
  ga_detect_claude_cli() { printf 'absent\n'; }
  ga_detect_fakechat() { printf 'present-but-down\n'; }
  ga_marketplace_present() { printf 'no\n'; }
  ga_detect_python_libs() { printf 'absent\n'; }
  STEP_TOTAL=""
  STEP_INDEX="sentinel"
  preflight_count_and_gate
  # GROUP1 = brew(1) + pg service+role(2, missing-set-derived) + claude(1) = 4
  [[ "${PREFLIGHT_GROUP1_RUNNABLE}" -eq 4 ]]
  # GROUP2 = fakechat marketplace+plugin(2, claude-absent-derived) + python(1) = 3
  [[ "${PREFLIGHT_GROUP2_RUNNABLE}" -eq 3 ]]
  # BOXED-STEPS-ONLY shared total (Homebrew + gates excluded), fixed ONCE = 7.
  [[ "${STEP_TOTAL}" -eq 7 ]]
  # STEP_INDEX reset to empty (no 0/N pre-flash before the first framed step increments it).
  [[ -z "${STEP_INDEX}" ]]
}

@test "count(warm): warm machine (pg NOT in missing-set) uses live down/role-absent fallback" {
  extract_launcher_fn preflight_count_and_gate
  ga_brew_missing_set() { printf ''; }                   # nothing brew-missing
  ga_detect_postgres() { printf 'present-but-down\n'; }  # warm: server down
  ga_detect_postgres_role() { printf 'absent\n'; }       # warm: role missing
  ga_detect_claude_cli() { printf 'present\n'; }
  ga_detect_fakechat() { printf 'present\n'; }           # fakechat present → 0 fakechat steps
  ga_marketplace_present() { printf 'yes\n'; }
  ga_detect_python_libs() { printf 'present\n'; }
  preflight_count_and_gate
  # GROUP1 = brew(0) + pg service(1)+role(1) via WARM fallback + claude(0) = 2
  [[ "${PREFLIGHT_GROUP1_RUNNABLE}" -eq 2 ]]
  # GROUP2 = 0 (fakechat present + python present) → blank-box skip-empty engage
  [[ "${PREFLIGHT_GROUP2_RUNNABLE}" -eq 0 ]]
  [[ "${STEP_TOTAL}" -eq 2 ]]
}

@test "count(plugin-only): claude present + fakechat absent + marketplace present counts plugin only" {
  extract_launcher_fn preflight_count_and_gate
  ga_brew_missing_set() { printf ''; }
  ga_detect_postgres() { printf 'present\n'; }
  ga_detect_postgres_role() { printf 'present\n'; }
  ga_detect_claude_cli() { printf 'present\n'; }
  ga_detect_fakechat() { printf 'absent\n'; }            # plugin WILL install
  ga_marketplace_present() { printf 'yes\n'; }           # marketplace-add SKIPPED (already present)
  ga_detect_python_libs() { printf 'present\n'; }
  preflight_count_and_gate
  [[ "${PREFLIGHT_GROUP1_RUNNABLE}" -eq 0 ]]
  [[ "${PREFLIGHT_GROUP2_RUNNABLE}" -eq 1 ]] # plugin only
  [[ "${STEP_TOTAL}" -eq 1 ]]
}

@test "count(all-present): all-present machine yields STEP_TOTAL=0 + both groups empty (full skip)" {
  extract_launcher_fn preflight_count_and_gate
  ga_brew_missing_set() { printf ''; }
  ga_detect_postgres() { printf 'present\n'; }
  ga_detect_postgres_role() { printf 'present\n'; }
  ga_detect_claude_cli() { printf 'present\n'; }
  ga_detect_fakechat() { printf 'present\n'; }
  ga_marketplace_present() { printf 'yes\n'; }
  ga_detect_python_libs() { printf 'present\n'; }
  preflight_count_and_gate
  [[ "${PREFLIGHT_GROUP1_RUNNABLE}" -eq 0 ]]
  [[ "${PREFLIGHT_GROUP2_RUNNABLE}" -eq 0 ]]
  [[ "${STEP_TOTAL}" -eq 0 ]]
}

@test "counter(clamp): preflight_panel_step advances a shared STEP_INDEX + CLAMPS at STEP_TOTAL" {
  # stub the heavy render/run deps so only the shared-counter arithmetic executes.
  draw_workbox() { :; }
  build_run_bar() { :; }
  preflight_run_cmd() { return 0; }
  C_ACCENT=""
  STEP_LAST_FAIL_LOG=""
  extract_launcher_fn preflight_panel_step
  # the count pass fixes the total ONCE at 5; the index starts empty.
  STEP_TOTAL=5
  STEP_INDEX=""
  local seen="" i
  for i in 1 2 3 4 5 6 7; do
    preflight_panel_step "step ${i}" "" "true"
    seen="${seen}${STEP_INDEX} "
  done
  # increments 1..5 across BOTH groups' worth of steps, then CLAMPS at 5 (never 6/5 or 7/5).
  [[ "${seen}" == "1 2 3 4 5 5 5 " ]]
  # STEP_TOTAL is NEVER reset by the writer (stays the shared 5).
  [[ "${STEP_TOTAL}" -eq 5 ]]
}

@test "panel(live): preflight_panel_step drives STEP_LABEL_ACTIVE_CUR from the active arg, falling back to resolved" {
  # The 2nd arg is the present-progressive ACTIVE label the box body shows WHILE a slow step runs — the
  # mechanism the marketplace slow-clone hint rides on. Captured INSIDE draw_workbox because the
  # step sweeps the label on return. Restores the derivation, NOT any label's wording.
  build_run_bar() { :; }
  preflight_run_cmd() { return 0; }
  C_ACCENT=""
  STEP_LAST_FAIL_LOG=""
  STEP_TOTAL=9
  STEP_INDEX=0
  extract_launcher_fn preflight_panel_step
  local with_active="" fallback=""
  draw_workbox() { with_active="${STEP_LABEL_ACTIVE_CUR}"; }
  preflight_panel_step "resolved-A" "active-A" "true"
  draw_workbox() { fallback="${STEP_LABEL_ACTIVE_CUR}"; }
  preflight_panel_step "resolved-B" "" "true"
  [[ "${with_active}" == "active-A" ]] \
    && [[ "${fallback}" == "resolved-B" ]]
}

@test "panel(live): preflight_panel_step_or_bail forwards ALL THREE args, releasing the TTY only on failure" {
  # A dropped 3rd arg would run EVERY boxed install step with an empty command — a preflight that
  # reports success having installed nothing, the loudest possible silent degradation. Driven
  # through a recording preflight_panel_step so a delegation-arity change reds regardless of how
  # the call is spelled.
  FORWARDED="" RELEASED="" STEP_RC=0
  preflight_panel_step() { FORWARDED="$#|$1|$2|$3"; return "${STEP_RC}"; }
  preflight_release_tty() { RELEASED="${RELEASED}released "; }
  extract_launcher_fn preflight_panel_step_or_bail
  local ok_rc=0 fail_rc=0 fwd="" ok_released=""
  preflight_panel_step_or_bail "resolved" "active" "the-command" || ok_rc=$?
  fwd="${FORWARDED}"
  ok_released="${RELEASED}"
  STEP_RC=3
  preflight_panel_step_or_bail "resolved" "active" "the-command" || fail_rc=$?
  [[ "${fwd}" == "3|resolved|active|the-command" ]] \
    && [[ "${ok_rc}" -eq 0 ]] \
    && [[ -z "${ok_released}" ]] \
    && [[ "${fail_rc}" -eq 3 ]] \
    && [[ "${RELEASED}" == "released " ]]
}

# === Skip-empty enter_run_state engage (no empty dimmed work box) =================

@test "blank-box(static): both enter_run_state engages are gated on their group runnable-count" {
  local body
  body="$(awk '/^_run_dependency_preflight_boxed\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  [[ -n "${body}" ]]
  # the up-front count pass runs BEFORE the engages.
  [[ "${body}" == *'preflight_count_and_gate'* ]]
  # ENGAGE1 gated on GROUP1 > 0; ENGAGE2 gated on GROUP2 > 0 (skip the empty dimmed box).
  [[ "${body}" == *'[[ "${PREFLIGHT_GROUP1_RUNNABLE}" -gt 0 ]] && enter_run_state'* ]]
  [[ "${body}" == *'[[ "${PREFLIGHT_GROUP2_RUNNABLE}" -gt 0 ]] && enter_run_state'* ]]
  # The blank-box guard's real rule is "a dimmed box must never be EMPTY". The two ENGAGE points stay group-gated
  # (above); any OTHER bare 'enter_run_state' is permitted ONLY when the very next line is
  # start_idle_spinner — the async-feel animated enter (the box is alive, never an empty dimmed
  # frame). So: assert ZERO bare enter_run_state lines that are NOT immediately idle-animated.
  run awk '
    /^[[:space:]]*enter_run_state[[:space:]]*$/ { pend=1; next }
    pend==1 { if ($0 !~ /start_idle_spinner/) { bad++ } pend=0 }
    END { print bad + 0 }
  ' <<<"${body}"
  [[ "${output}" -eq 0 ]]
}

# === run_step pins the CAPTURED exec's stdin to /dev/null =============================

@test "static: run_step redirects the captured exec stdin from /dev/null in BOTH branches" {
  local body
  body="$(awk '/^run_step\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  [[ -n "${body}" ]]
  # install/panel branch: fd1+fd2 captured AND stdin pinned to EOF.
  [[ "${body}" == *'{ "$@" </dev/null >"${STEP_LOG}" 2>&1; }'* ]]
  # else (historical fd-2-only) branch: stdin pinned to EOF too.
  [[ "${body}" == *'{ "$@" </dev/null 2>"${STEP_LOG}"; }'* ]]
  # the OLD un-pinned captures are GONE (no branch execs with an inherited terminal stdin).
  [[ "${body}" != *'{ "$@" >"${STEP_LOG}" 2>&1; }'* ]]
  [[ "${body}" != *'{ "$@" 2>"${STEP_LOG}"; }'* ]]
}

# === ga_pg_wait_ready: bounded live-server poll after an attempted start ==============

@test "ga_pg_wait_ready is defined + bounded (hard WALL-CLOCK ceiling, no unbounded until-loop)" {
  declare -F ga_pg_wait_ready || return 1
  local body
  body="$(declare -f ga_pg_wait_ready)"
  # a HARD WALL-CLOCK ceiling gates the loop (SECONDS-delta, env-overridable seam) — the mandatory
  # bound against a NEW infinite-hang path, anchored to real elapsed time so per-poll probe cost cannot
  # drift it past ~ceiling (an iteration count can reach ~3N s).
  [[ "${body}" == *'ceiling="${GA_PG_WAIT_TIMEOUT_SECS:-15}"'* ]] || return 1
  [[ "${body}" == *'started="${SECONDS}"'* ]] || return 1
  [[ "${body}" == *'"$((SECONDS - started))" -lt "${ceiling}"'* ]] || return 1
  # no iteration counter: the bound is wall-anchored.
  [[ "${body}" != *'waited='* ]] || return 1
  # probes: pg_isready primary, psql SELECT 1 fallback — both on the peer-auth socket SoT.
  [[ "${body}" == *'pg_isready -h "${PG_SOCKET}"'* ]] || return 1
  [[ "${body}" == *"psql -h \"\${PG_SOCKET}\" -d postgres -tAc 'SELECT 1'"* ]] || return 1
  # non-zero on timeout (the caller bails loudly).
  [[ "${body}" == *'return 1'* ]] || return 1
}

@test "live: ga_pg_wait_ready returns 0 as soon as pg_isready reports ready" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  # a pg_isready that reports ready immediately → the poll returns 0 on the first iteration.
  printf '#!/bin/bash\nexit 0\n' >"${stub}/pg_isready"
  chmod +x "${stub}/pg_isready"
  PG_SOCKET="/tmp"
  local rc=0
  PATH="${stub}:${PATH}" ga_pg_wait_ready || rc=$?
  [[ "${rc}" -eq 0 ]]
}

@test "live: ga_pg_wait_ready TIMES OUT non-zero on the WALL-CLOCK ceiling when the server never answers" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  # a pg_isready that NEVER reports ready + a psql that never connects → runs to the wall-clock ceiling.
  printf '#!/bin/bash\nexit 1\n' >"${stub}/pg_isready"
  printf '#!/bin/bash\nexit 1\n' >"${stub}/psql"
  chmod +x "${stub}/pg_isready" "${stub}/psql"
  # a 1s WALL-CLOCK ceiling (env seam) with the REAL `sleep 1` poll → the SECONDS-delta trips after ~1s.
  # NOT a no-op sleep stub: wall-anchoring needs real elapsed time (a stubbed sleep would busy-spin the
  # full ceiling).
  PG_SOCKET="/tmp"
  local rc=0
  GA_PG_WAIT_TIMEOUT_SECS=1 PATH="${stub}:${PATH}" ga_pg_wait_ready || rc=$?
  [[ "${rc}" -eq 1 ]] || return 1
}

@test "static: both run-sites wait for readiness INSIDE the present-but-down start block" {
  # scroll path: the wait step is framed AND sits inside the start branch (start attempted only).
  grep -qF 'preflight_run_or_bail_framed "postgres: wait until ready" "ga_pg_wait_ready"' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  # boxed path: the wait is a framed panel step, same placement.
  grep -qF 'preflight_panel_step_or_bail "postgres: wait until ready" "" "ga_pg_wait_ready"' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  # ordering: in EACH path the wait step immediately follows the service-start step.
  local scroll boxed
  scroll="$(awk '/^_run_dependency_preflight_scroll\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  boxed="$(awk '/^_run_dependency_preflight_boxed\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  local start_ln wait_ln
  start_ln="$(grep -nF 'postgres: start service' <<<"${scroll}" | head -n1 | cut -d: -f1)"
  wait_ln="$(grep -nF 'postgres: wait until ready' <<<"${scroll}" | head -n1 | cut -d: -f1)"
  [[ -n "${start_ln}" && -n "${wait_ln}" && "${start_ln}" -lt "${wait_ln}" ]]
  start_ln="$(grep -nF 'postgres: start service' <<<"${boxed}" | head -n1 | cut -d: -f1)"
  wait_ln="$(grep -nF 'postgres: wait until ready' <<<"${boxed}" | head -n1 | cut -d: -f1)"
  [[ -n "${start_ln}" && -n "${wait_ln}" && "${start_ln}" -lt "${wait_ln}" ]]
}

# === role-create RUN-site gate `!= present`; COUNT stays conservative `== absent` =====

@test "static: both role-create RUN-sites gate on != present (post-readiness idempotent)" {
  local scroll boxed
  scroll="$(awk '/^_run_dependency_preflight_scroll\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  boxed="$(awk '/^_run_dependency_preflight_boxed\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh)"
  # scroll keeps the inline substitution gate; boxed (idle-bracketed) captures the verdict first,
  # then gates the CAPTURED var on != present — identical != present semantics, no == absent RUN-site gate.
  [[ "${scroll}" == *'if [[ "$(ga_detect_postgres_role)" != "present" ]]; then'* ]]
  [[ "${boxed}" == *'pg_role_verdict="$(ga_detect_postgres_role)"'* ]]
  [[ "${boxed}" == *'if [[ "${pg_role_verdict}" != "present" ]]; then'* ]]
  # the OLD `== absent` RUN-site gate is gone from BOTH create call-sites.
  [[ "${scroll}" != *'ga_detect_postgres_role)" == "absent"'* ]]
  [[ "${boxed}" != *'ga_detect_postgres_role)" == "absent"'* ]]
}

@test "step count: a warm machine whose role ALREADY exists does NOT count the role step" {
  # regression guard for the stuck N-1/N bar: role present up-front → role NOT counted, only pg-service.
  extract_launcher_fn preflight_count_and_gate
  ga_brew_missing_set() { printf ''; }                   # pg NOT in the brew missing-set (warm)
  ga_detect_postgres() { printf 'present-but-down\n'; }  # service WILL start (+1)
  ga_detect_postgres_role() { printf 'present\n'; }      # role already exists → NOT counted
  ga_detect_claude_cli() { printf 'present\n'; }
  ga_detect_fakechat() { printf 'present\n'; }
  ga_marketplace_present() { printf 'yes\n'; }
  ga_detect_python_libs() { printf 'present\n'; }
  preflight_count_and_gate
  [[ "${PREFLIGHT_GROUP1_RUNNABLE}" -eq 1 ]] # pg-service only, role uncounted (conservative)
  [[ "${STEP_TOTAL}" -eq 1 ]]
}

@test "step count: a NEITHER-present-NOR-absent role verdict is NOT counted (conservative == absent)" {
  # The discriminating else-branch input no other count case reaches: a warm machine whose role probe
  # returns the real THIRD state `present-but-down` (psql off PATH, or the server unreachable on the
  # SELECT-1 re-probe). The count gate must stay `== "absent"` and NOT mirror the run-site's
  # `!= "present"` — a `!= present` count OVER-counts here (role counted up-front, then skipped at
  # the run site → bar stuck at N-1/N). Under-count + clamp is the safe direction.
  extract_launcher_fn preflight_count_and_gate
  ga_brew_missing_set() { printf ''; }                        # warm: pg NOT in the brew missing-set
  ga_detect_postgres() { printf 'present\n'; }                # service up → pg-service NOT counted
  ga_detect_postgres_role() { printf 'present-but-down\n'; }  # neither present NOR absent
  ga_detect_claude_cli() { printf 'present\n'; }
  ga_detect_fakechat() { printf 'present\n'; }
  ga_marketplace_present() { printf 'yes\n'; }
  ga_detect_python_libs() { printf 'present\n'; }
  preflight_count_and_gate
  [[ "${PREFLIGHT_GROUP1_RUNNABLE}" -eq 0 ]] \
    && [[ "${STEP_TOTAL}" -eq 0 ]]
}

# === version-agnostic keg-inject (brew-keg-first, not stale-psql-first) ===============

@test "ga_pg_keg_major prefers the highest brew keg, IGNORING a stale lower-major psql on PATH" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  # a stale psql 14 on PATH — the psql-client-first resolver would WRONGLY pick 14 for the inject.
  printf '#!/bin/bash\n[[ "$1" == "--version" ]] && echo "psql (PostgreSQL) 14.11"\nexit 0\n' >"${stub}/psql"
  # brew list --versions reports BOTH kegs installed → sort -rn must pick the highest (17).
  printf '#!/bin/bash\nif [[ "$1" == "list" ]]; then echo "postgresql@14 14.11"; echo "postgresql@17 17.2"; fi\nexit 0\n' >"${stub}/brew"
  chmod +x "${stub}/psql" "${stub}/brew"
  # keg-inject resolver is brew-keg-first → 17 (NOT the stale psql 14).
  [[ "$(PATH="${stub}:${PATH}" ga_pg_keg_major)" == "17" ]]
  # contrast (falsifiable): the service-NAMING resolver IS psql-client-first → 14 — the exact
  # pitfall ga_pg_keg_major exists to avoid for the keg-inject purpose.
  [[ "$(PATH="${stub}:${PATH}" ga_pg_installed_major)" == "14" ]]
}

@test "ga_pg_keg_major is empty when no brew keg exists (caller then defaults to the pin)" {
  local empty="${SANDBOX}/emptybin"
  mkdir -p "${empty}"
  # no brew on PATH → command -v brew fails → empty (never a spurious major).
  [[ -z "$(PATH="${empty}" ga_pg_keg_major)" ]]
}

@test "preflight_keg_path_inject_pg injects the resolved major, defaulting to @18 when none" {
  extract_launcher_fn preflight_keg_path_inject_pg
  local captured=""
  preflight_keg_path_inject() { captured="$1"; }
  # resolved major present → inject THAT keg (a present-but-down PG14 → postgresql@14).
  ga_pg_keg_major() { printf '14'; }
  preflight_keg_path_inject_pg
  [[ "${captured}" == "postgresql@14" ]]
  # empty resolver → default to the fresh-install pin @18.
  ga_pg_keg_major() { printf ''; }
  preflight_keg_path_inject_pg
  [[ "${captured}" == "postgresql@18" ]]
}

@test "static: both keg-inject sites use preflight_keg_path_inject_pg (no literal postgresql@N)" {
  # 1 definition + 2 call-sites.
  run awk -v p='preflight_keg_path_inject_pg' 'index($0,p){c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -ge 3 ]]
  # no literal postgresql@N KEG-INJECT call — the resolver owns the version (fresh-pin @18
  # references live in the missing-set / default fallbacks, NOT as a keg-inject literal).
  run awk '/preflight_keg_path_inject postgresql@[0-9]/{c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -eq 0 ]]
  # node@24 keg-inject stays literal at both sites (single pinned major, unchanged).
  run awk -v p='preflight_keg_path_inject node@24' 'index($0,p){c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -eq 2 ]]
}

# === fakechat/marketplace in-process tokens + background+poll+kill hang guard =====

@test "hang-guard: ga_cmd_fakechat_install emits the in-process function token ga_fakechat_install" {
  run ga_cmd_fakechat_install
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "ga_fakechat_install" ]]
  set -- ${output} # a single bare word survives the word-split argv runner
  [[ "$#" -eq 1 ]]
  declare -F ga_fakechat_install # the token resolves to a real in-process function
}

@test "hang-guard: ga_cmd_marketplace_add emits the in-process function token ga_marketplace_add" {
  run ga_cmd_marketplace_add
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "ga_marketplace_add" ]]
  set -- ${output}
  [[ "$#" -eq 1 ]]
  declare -F ga_marketplace_add
}

@test "hang-guard(body): ga_fakechat_install backgrounds w/ fd hygiene, polls, TERM→KILL-reaps on success AND timeout" {
  local body
  body="$(awk '/^ga_fakechat_install\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${DEPS_SH}")"
  [[ -n "${body}" ]] || return 1
  # background the claude install with BOTH fds to /dev/null (STEP_LOG hygiene), capture the pid.
  [[ "${body}" == *'>/dev/null 2>&1 &'* ]] || return 1
  [[ "${body}" == *'pid=$!'* ]] || return 1
  # poll the detect verdict with a >=2s interval under a 120s WALL-CLOCK ceiling (SECONDS-delta, env seam).
  [[ "${body}" == *'ga_detect_fakechat'* ]] || return 1
  [[ "${body}" == *'sleep 2'* ]] || return 1
  [[ "${body}" == *'ceiling="${GA_PLUGIN_INSTALL_TIMEOUT_SECS:-120}"'* ]] || return 1
  [[ "${body}" == *'"$((SECONDS - started))" -lt "${ceiling}"'* ]] || return 1
  # no iteration counter: the bound is wall-anchored.
  [[ "${body}" != *'waited='* ]] || return 1
  # reap on BOTH success and timeout: a plain SIGTERM, THEN an escalation to the uncatchable SIGKILL
  # (stop_step_spinner idiom) so a TERM-ignoring claude cannot leave `wait` hung, then reap.
  [[ "$(grep -c 'kill "${pid}" 2>/dev/null || true' <<<"${body}")" -eq 2 ]] || return 1
  [[ "$(grep -c 'kill -0 "${pid}" 2>/dev/null && kill -KILL "${pid}" 2>/dev/null || true' <<<"${body}")" -eq 2 ]] || return 1
  [[ "$(grep -c 'wait "${pid}" 2>/dev/null || true' <<<"${body}")" -eq 2 ]] || return 1
  # NON-FATAL: the timeout tail returns failure (the caller ||true-s it).
  [[ "${body}" == *'return 1'* ]] || return 1
}

# A sentinel pgrep still matched → each match (pid, parent, start, command) + every live bats run, then fail.
print_sentinel_owners() {
  local matched="${output-}" matched_list pid candidate_pids
  matched_list="$(printf '%s\n' "${matched}" | paste -sd' ' -)"
  printf 'pgrep -f %s matched pids: %s\n' "$1" "${matched_list}"
  # a match can exit before ps reads it (ps exits 1) → name it and go on: errexit binds after the final ||.
  while IFS= read -r pid; do
    ps -o pid=,ppid=,lstart=,command= -p "${pid}" 2>&1 || printf '%s (exited before ps)\n' "${pid}"
  done <<<"${matched}"
  candidate_pids="$(pgrep -f 'bats-exec-suite|run-bats-parallel' | paste -sd, -)"
  # macOS pgrep skips its own ancestors (this run); procps pgrep lists them → tell apart by the bats pid.
  printf 'live bats runs (this run: bats pid %s):\n' "${BATS_ROOT_PID:-unknown}"
  if [[ -n "${candidate_pids}" ]]; then
    ps -o pid,ppid,lstart,command -p "${candidate_pids}" 2>&1 || printf 'none left by ps time\n'
  else
    printf 'none\n'
  fi
  return 1
}

@test "hang-guard(live): ga_fakechat_install exits 0 on stubbed-present, killing+reaping the hung bg pid" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  # a 'claude' that HANGS after 'success' (the live no-exit repro); exec keeps a SINGLE pid to kill
  # (matches the live repro: no surviving children). A UNIQUE sleep sentinel makes pgrep precise.
  printf '#!/bin/bash\nexec sleep 918273645\n' >"${stub}/claude"
  chmod +x "${stub}/claude"
  # detect flips to present on the FIRST poll → the loop kills the stuck pid and returns 0 fast.
  ga_detect_fakechat() { printf 'present\n'; }
  PATH="${stub}:${PATH}"
  local rc=0
  ga_fakechat_install || rc=$?
  [[ "${rc}" -eq 0 ]] || return 1
  # the backgrounded claude was killed+reaped — no leaked child survives.
  run pgrep -f '918273645'
  [[ "${status}" -ne 0 ]] || print_sentinel_owners '918273645'
}

@test "hang-guard(live): ga_fakechat_install is NON-FATAL (returns 1) + reaps the pid on the WALL-CLOCK ceiling" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  # a live-forever 'claude' (UNIQUE sentinel) so the timeout branch has a real pid to reap.
  printf '#!/bin/bash\nexec sleep 918273646\n' >"${stub}/claude"
  chmod +x "${stub}/claude"
  # detect NEVER reports present → the loop runs to the ceiling.
  ga_detect_fakechat() { printf 'absent\n'; }
  # a 1s WALL-CLOCK ceiling (env seam) + the REAL `sleep 2` poll → the SECONDS-delta trips after one real
  # poll. NO sleep stub: wall-anchoring needs real elapsed time (a no-op sleep would busy-spin the full
  # ceiling); the child 'claude' keeps its real sleep so it stays alive to be TERM→KILL-reaped at timeout.
  PATH="${stub}:${PATH}"
  local rc=0
  GA_PLUGIN_INSTALL_TIMEOUT_SECS=1 ga_fakechat_install || rc=$?
  [[ "${rc}" -eq 1 ]] || return 1 # non-fatal failure verdict
  run pgrep -f '918273646'
  [[ "${status}" -ne 0 ]] || print_sentinel_owners '918273646' # the live bg claude was killed+reaped at the ceiling
}

@test "hang-guard(body): ga_marketplace_add mirrors the wall-clock ceiling + SIGTERM→SIGKILL escalation reap" {
  # ga_marketplace_add is the co-located sibling of ga_fakechat_install; assert the SAME hardening
  # (wall-clock bound + uncatchable-SIGKILL escalation, both success + timeout).
  local body
  body="$(awk '/^ga_marketplace_add\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${DEPS_SH}")"
  [[ -n "${body}" ]] || return 1
  [[ "${body}" == *'ceiling="${GA_PLUGIN_INSTALL_TIMEOUT_SECS:-120}"'* ]] || return 1
  [[ "${body}" == *'"$((SECONDS - started))" -lt "${ceiling}"'* ]] || return 1
  [[ "${body}" != *'waited='* ]] || return 1
  # SIGTERM then the uncatchable SIGKILL escalation, twice (success + timeout reap).
  [[ "$(grep -c 'kill "${pid}" 2>/dev/null || true' <<<"${body}")" -eq 2 ]] || return 1
  [[ "$(grep -c 'kill -0 "${pid}" 2>/dev/null && kill -KILL "${pid}" 2>/dev/null || true' <<<"${body}")" -eq 2 ]] || return 1
  [[ "$(grep -c 'wait "${pid}" 2>/dev/null || true' <<<"${body}")" -eq 2 ]] || return 1
}

@test "the boxed fakechat setup routes the marketplace add and the plugin install through the panel, never the scroll runner" {
  # A scroll-runner write inside the boxed render paints over the work box; the slow marketplace
  # clone must also announce itself through the panel's ACTIVE label. One terminal && chain → decides on bash 3.2 too.
  ga_detect_fakechat() { printf 'absent\n'; }
  ga_marketplace_present() { printf 'no\n'; }
  ga_cmd_marketplace_add() { printf 'MKT_CMD\n'; }
  ga_cmd_fakechat_install() { printf 'PLUGIN_CMD\n'; }
  STEPS="" RAN=""
  preflight_panel_step() { STEPS="${STEPS}[$1|$2|$3]"; }
  preflight_run_cmd() { RAN="${RAN}[$1|$2]"; }
  extract_launcher_fn _preflight_fakechat_boxed
  local clone_step='\[[^]|]*\|[^]|]*clone[^]|]*\|MKT_CMD\]'
  _preflight_fakechat_boxed
  [[ "${STEPS}" =~ ${clone_step} ]] \
    && [[ "${STEPS}" == *"|PLUGIN_CMD]"* ]] \
    && [[ -z "${RAN}" ]] \
    || { echo "steps=${STEPS} ran=${RAN}"; return 1; }
}

# === PostgreSQL @18 fresh pin + initdb fallback (uninitialized data dir) ==============

@test "postgresql@18 is the fresh-install missing-set pin (absent PG), never @17" {
  ga_detect_postgres() { printf 'absent\n'; }
  ga_detect_node() { printf 'present\n'; }
  ga_detect_bun() { printf 'present\n'; }
  ga_detect_sqlite_fts5() { printf 'present\n'; }
  ga_detect_cli_tool() { printf 'present\n'; }
  run ga_brew_missing_set
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"postgresql@18"* ]]
  [[ "${output}" != *"postgresql@17"* ]]
}

@test "ga_cmd_pg_service_start defaults to @18 when no major resolves" {
  # neither psql on PATH nor a brew keg → the fresh-install pin default.
  command() { return 1; } # force `command -v psql/brew` to miss
  run ga_cmd_pg_service_start
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "brew services start postgresql@18" ]]
}

@test "ga_cmd_pg_service_restart emits a RESTART line, default @18" {
  command() { return 1; }
  run ga_cmd_pg_service_restart
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "brew services restart postgresql@18" ]]
}

@test "ga_cmd_pg_initdb emits the single in-process token ga_pg_initdb" {
  run ga_cmd_pg_initdb
  [[ "${status}" -eq 0 ]]
  local tok; tok="$(printf '%s' "${output}" | tr -d '[:space:]')"
  set -- ${output}
  [[ "$#" -eq 1 ]]
  [[ "${tok}" == "ga_pg_initdb" ]]
}

# NOTE: the stub var is PGSTUB_PREFIX, NOT `prefix` — ga_pg_data_dir declares a `local
# prefix`, so a same-named stub var would be shadowed under bash dynamic scope (the stub
# would read the function's empty local instead of the test's path).
@test "ga_pg_data_dir_initialized is 'no' for an UNINITIALIZED brew keg data dir" {
  PGSTUB_PREFIX="${SANDBOX}/brew"
  mkdir -p "${PGSTUB_PREFIX}/var/postgresql@18" # dir exists but NO PG_VERSION marker
  ga_pg_keg_major() { printf '18'; }
  ga_brew_prefix() { printf '%s' "${PGSTUB_PREFIX}"; }
  run ga_pg_data_dir_initialized
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "no" ]]
}

@test "ga_pg_data_dir_initialized is 'yes' once the PG_VERSION marker exists" {
  PGSTUB_PREFIX="${SANDBOX}/brew"
  mkdir -p "${PGSTUB_PREFIX}/var/postgresql@18"
  printf '18\n' >"${PGSTUB_PREFIX}/var/postgresql@18/PG_VERSION"
  ga_pg_keg_major() { printf '18'; }
  ga_brew_prefix() { printf '%s' "${PGSTUB_PREFIX}"; }
  run ga_pg_data_dir_initialized
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "yes" ]]
}

@test "ga_pg_data_dir_initialized is 'yes' when NO brew keg (non-brew cluster, skip initdb)" {
  ga_pg_keg_major() { printf ''; } # no brew postgresql@N keg installed
  run ga_pg_data_dir_initialized
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "yes" ]]
}

@test "ga_pg_initdb HARD-SKIPS an already-initialized cluster (never re-initdb)" {
  PGSTUB_PREFIX="${SANDBOX}/brew"
  mkdir -p "${PGSTUB_PREFIX}/var/postgresql@18"
  printf '18\n' >"${PGSTUB_PREFIX}/var/postgresql@18/PG_VERSION"
  ga_pg_keg_major() { printf '18'; }
  ga_brew_prefix() { printf '%s' "${PGSTUB_PREFIX}"; }
  # a poisoned initdb stub must NEVER be reached (skip on PG_VERSION present).
  local stub="${SANDBOX}/bin"; mkdir -p "${stub}"
  printf '#!/bin/bash\ntouch "%s/initdb-RAN"\nexit 0\n' "${SANDBOX}" >"${stub}/initdb"
  chmod +x "${stub}/initdb"
  PATH="${stub}:${PATH}" ga_pg_initdb
  [[ ! -e "${SANDBOX}/initdb-RAN" ]] # destructive re-init was prevented
}

@test "ga_pg_initdb runs initdb -D <dir> --encoding=UTF8 with peer/scram auth on an uninitialized dir" {
  PGSTUB_PREFIX="${SANDBOX}/brew"
  mkdir -p "${PGSTUB_PREFIX}/var/postgresql@18" # no PG_VERSION → uninitialized
  ga_pg_keg_major() { printf '18'; }
  ga_brew_prefix() { printf '%s' "${PGSTUB_PREFIX}"; }
  local stub="${SANDBOX}/bin"; mkdir -p "${stub}"
  # record the exact argv the real ga_pg_initdb passes to initdb.
  printf '#!/bin/bash\nprintf "%%s\\n" "$*" >"%s/initdb-argv"\nexit 0\n' "${SANDBOX}" >"${stub}/initdb"
  chmod +x "${stub}/initdb"
  PATH="${stub}:${PATH}" ga_pg_initdb
  [[ -e "${SANDBOX}/initdb-argv" ]]
  run cat "${SANDBOX}/initdb-argv"
  [[ "${output}" == "-D ${PGSTUB_PREFIX}/var/postgresql@18 --encoding=UTF8 --auth-local=peer --auth-host=scram-sha-256" ]]
  # the fresh cluster's conf turns TCP off and makes the socket owner-only
  grep -qx "listen_addresses = ''" "${PGSTUB_PREFIX}/var/postgresql@18/postgresql.conf"
  grep -qx 'unix_socket_permissions = 0700' "${PGSTUB_PREFIX}/var/postgresql@18/postgresql.conf"
}

# === foreign/broken postgres UTC-rejection detect =====================================

@test "ga_detect_postgres_utc is 'broken' when the server rejects SET timezone='UTC'" {
  local stub="${SANDBOX}/bin"; mkdir -p "${stub}"
  # psql: SELECT 1 succeeds (server answers) but the SET timezone='UTC' probe FAILS (22023).
  cat >"${stub}/psql" <<'PSQL'
#!/bin/bash
for a in "$@"; do
  case "$a" in
    *"SET timezone='UTC'"*) exit 1 ;;  # broken server rejects UTC (pg 22023)
    "SELECT 1") exit 0 ;;
  esac
done
exit 0
PSQL
  chmod +x "${stub}/psql"
  run env PATH="${stub}:${PATH}" bash -c "source '${DEPS_SH}'; PG_SOCKET=/tmp ga_detect_postgres_utc"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "broken" ]]
}

@test "ga_detect_postgres_utc is 'ok' when the server accepts SET timezone='UTC'" {
  local stub="${SANDBOX}/bin"; mkdir -p "${stub}"
  printf '#!/bin/bash\nexit 0\n' >"${stub}/psql" # every probe (SELECT 1 + SET UTC) succeeds
  chmod +x "${stub}/psql"
  run env PATH="${stub}:${PATH}" bash -c "source '${DEPS_SH}'; PG_SOCKET=/tmp ga_detect_postgres_utc"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "ok" ]]
}

@test "ga_detect_postgres_utc is 'down' when no server answers the socket" {
  local stub="${SANDBOX}/bin"; mkdir -p "${stub}"
  printf '#!/bin/bash\nexit 1\n' >"${stub}/psql" # SELECT 1 fails → no live server
  chmod +x "${stub}/psql"
  run env PATH="${stub}:${PATH}" bash -c "source '${DEPS_SH}'; PG_SOCKET=/tmp ga_detect_postgres_utc"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "down" ]]
}

@test "static: preflight_pg_utc_guard is wired into BOTH preflight paths after keg-inject" {
  # Both preflight paths invoke the guard WITH a failure-bail. The scroll path uses the direct
  # `|| return $?` idiom; the boxed path captures the rc BEFORE stop_idle_spinner (so the idle
  # spinner's kill/wait/tput cannot clobber $?) then returns it — the same bail, exit-code-safe.
  run awk '/preflight_pg_utc_guard \|\|/{c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -eq 2 ]] # both paths invoke-and-check the guard
  run awk -v p='preflight_pg_utc_guard || return $?' 'index($0,p){c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -eq 1 ]] # scroll path: direct bail
  run awk -v p='preflight_pg_utc_guard || pg_guard_rc=$?' 'index($0,p){c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -eq 1 ]] # boxed path: capture-then-bail (exit-code preserved across stop_idle_spinner)
}

@test "static: the initdb step is wired into BOTH preflight paths (gated on uninitialized)" {
  run awk -v p='ga_pg_data_dir_initialized' 'index($0,p){c++} END{print c+0}' "${LAUNCHER}" "${GA}"/lib/ga-tui-*.sh
  [[ "${output}" -ge 2 ]]
}

# === AUTH-HARDENING — ga_detect_claude_auth keychain-first present + bounded probe ======
#
# DEFENSIVE hardening (NOT a repair of a valid subcommand): on macOS the OAuth credential
# lives in the login Keychain (service "Claude Code-credentials"), which the ~/.claude/
# .credentials.json PRESENCE check misses — so a Keychain-authed user previously depended on
# the UN-TIMED `claude auth status` subprocess as the sole macOS signal. A cold-start hang of
# that subprocess (run inside $() with no timeout) returned non-zero → "absent" → the hard
# gate looped. The fix: (1) a macOS Keychain PRESENT-path (uname-guarded, `security` WITHOUT
# -w — attributes only, no secret retrieved, no unlock GUI) that short-circuits BEFORE the
# subprocess, and (2) a TIME-BOUND (background+kill idiom, no macOS `timeout`) on the retained
# auth-status corroboration fallback. `auth status` is a VALID subcommand and is NOT renamed.
#
# The stubs are FAITHFUL (not green-washed): the claude stub models `auth status` SPECIFICALLY
# (a blanket rc0 would also pass `whoami`/junk tokens — modelling the exact subcommand is what
# makes the auth-status cases falsifiable), the security stub honours the no--w exit-code
# contract and emits NO secret, and the uname stub returns Darwin for the macOS cases and a
# non-Darwin value for the fall-through guard.

@test "AUTH(a): macOS + Keychain item present → 'present' (security WITHOUT -w, auth-status NOT reached)" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  export GA_STUB_SANDBOX="${SANDBOX}"
  # claude present (command -v resolves it); records IF 'auth status' is ever reached.
  cat >"${stub}/claude" <<'SH'
#!/bin/bash
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  touch "${GA_STUB_SANDBOX}/authstatus-called"
  exit "${GA_STUB_AUTH_RC:-1}"
fi
echo junk
exit 0
SH
  # uname → Darwin (macOS path).
  cat >"${stub}/uname" <<'SH'
#!/bin/bash
printf '%s\n' "${GA_STUB_UNAME:-Darwin}"
SH
  # security: records the argv (to assert no -w), Keychain item PRESENT (exit 0), emits NO secret.
  cat >"${stub}/security" <<'SH'
#!/bin/bash
printf '%s' "$*" >"${GA_STUB_SANDBOX}/security-argv"
exit "${GA_STUB_SEC_RC:-0}"
SH
  chmod +x "${stub}/claude" "${stub}/uname" "${stub}/security"
  local home="${SANDBOX}/home"
  mkdir -p "${home}/.claude" # NO creds file → creds check misses, Keychain must decide
  export GA_STUB_SEC_RC=0    # Keychain item exists
  [[ "$(HOME="${home}" GA_DATA_ROOT="${home}/.glass-atrium" PATH="${stub}:${PATH}" ga_detect_claude_auth)" == "present" ]]
  # security was invoked WITHOUT -w and WITH the exact service (attributes-only, no secret read).
  run cat "${SANDBOX}/security-argv"
  [[ "${output}" != *"-w"* ]]
  [[ "${output}" == *'-s Claude Code-credentials'* ]]
  # Keychain short-circuited BEFORE the fragile auth-status subprocess (the whole point).
  [[ ! -e "${SANDBOX}/authstatus-called" ]]
}

@test "AUTH(b): macOS + no Keychain + no creds + auth-status FAILS → 'absent'" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  export GA_STUB_SANDBOX="${SANDBOX}"
  cat >"${stub}/claude" <<'SH'
#!/bin/bash
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  touch "${GA_STUB_SANDBOX}/authstatus-called"
  exit "${GA_STUB_AUTH_RC:-1}"
fi
echo junk
exit 0
SH
  cat >"${stub}/uname" <<'SH'
#!/bin/bash
printf '%s\n' "${GA_STUB_UNAME:-Darwin}"
SH
  cat >"${stub}/security" <<'SH'
#!/bin/bash
printf '%s' "$*" >"${GA_STUB_SANDBOX}/security-argv"
exit "${GA_STUB_SEC_RC:-0}"
SH
  chmod +x "${stub}/claude" "${stub}/uname" "${stub}/security"
  local home="${SANDBOX}/home"
  mkdir -p "${home}/.claude"
  export GA_STUB_SEC_RC=44 # errSecItemNotFound — no Keychain item
  export GA_STUB_AUTH_RC=1 # auth status: unauthenticated
  # no sleep stub: the fast-exiting claude stub makes `wait` on the probe return at once;
  # the watchdog subshell's fds are redirected (>/dev/null) so its orphaned `sleep` no longer
  # holds the $() capture pipe — the verdict returns without paying the ceiling.
  [[ "$(HOME="${home}" GA_DATA_ROOT="${home}/.glass-atrium" PATH="${stub}:${PATH}" ga_detect_claude_auth)" == "absent" ]]
  # the auth-status probe WAS the deciding signal (Keychain missed) — modelled specifically.
  [[ -e "${SANDBOX}/authstatus-called" ]]
}

@test "AUTH(c): creds file present → 'present' (regression; neither Keychain nor probe reached)" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  export GA_STUB_SANDBOX="${SANDBOX}"
  cat >"${stub}/claude" <<'SH'
#!/bin/bash
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  touch "${GA_STUB_SANDBOX}/authstatus-called"
  exit 1
fi
echo junk
exit 0
SH
  # a security stub that would REGISTER if called — it must NOT be (creds short-circuits first).
  cat >"${stub}/security" <<'SH'
#!/bin/bash
printf '%s' "$*" >"${GA_STUB_SANDBOX}/security-argv"
exit 0
SH
  chmod +x "${stub}/claude" "${stub}/security"
  local home="${SANDBOX}/home"
  mkdir -p "${home}/.claude"
  printf '{}\n' >"${home}/.claude/.credentials.json" # PRESENCE only (contents never read)
  [[ "$(HOME="${home}" GA_DATA_ROOT="${home}/.glass-atrium" PATH="${stub}:${PATH}" ga_detect_claude_auth)" == "present" ]]
  # short-circuited at the creds-file check — neither Keychain nor auth-status was reached.
  [[ ! -e "${SANDBOX}/security-argv" ]]
  [[ ! -e "${SANDBOX}/authstatus-called" ]]
}

@test "AUTH(d): no creds + no Keychain + claude absent → 'present-but-down' (sandboxed HOME, clean PATH)" {
  # Post-reorder the two credential signals run BEFORE the command-v-claude guard, so this must supply
  # a creds-free sandboxed HOME (never the real machine state) and a clean PATH holding only uname(Darwin)
  # + security(no item) stubs and NO claude stub: creds(miss) → Keychain(miss) → command -v claude(fails)
  # → present-but-down. A `:${PATH}` suffix or an unsandboxed HOME would leak real state and flip the verdict.
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  export GA_STUB_SANDBOX="${SANDBOX}"
  cat >"${stub}/uname" <<'SH'
#!/bin/bash
printf '%s\n' "${GA_STUB_UNAME:-Darwin}"
SH
  cat >"${stub}/security" <<'SH'
#!/bin/bash
printf '%s' "$*" >"${GA_STUB_SANDBOX}/security-argv"
exit "${GA_STUB_SEC_RC:-0}"
SH
  chmod +x "${stub}/uname" "${stub}/security"
  local home="${SANDBOX}/home"
  mkdir -p "${home}/.claude" # empty → no creds file
  export GA_STUB_SEC_RC=44   # errSecItemNotFound — no Keychain item
  # bash 3.2.57 leaves a mid-body [[ ]] failure inert (on CI's bash 5.3.9 it gates; measured, bats
  # 1.13.0 on both legs) → re-source the lib in a clean child (also the direct subshell cross-check)
  # and assert the verdict via a terminal `run`+`[ ]`, which gates on both legs.
  export GA_TEST_HOME="${home}" GA_TEST_PATH="${stub}" GA_TEST_DEPS="${DEPS_SH}"
  run bash -c 'source "${GA_TEST_DEPS}"; HOME="${GA_TEST_HOME}" GA_DATA_ROOT="${GA_TEST_HOME}/.glass-atrium" PATH="${GA_TEST_PATH}" ga_detect_claude_auth'
  [ "${status}" -eq 0 ] && [ "${output}" = "present-but-down" ]
}

@test "AUTH(e): macOS + no Keychain + no creds + auth-status SUCCEEDS → 'present' (corroboration path)" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  export GA_STUB_SANDBOX="${SANDBOX}"
  cat >"${stub}/claude" <<'SH'
#!/bin/bash
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  touch "${GA_STUB_SANDBOX}/authstatus-called"
  exit "${GA_STUB_AUTH_RC:-1}"
fi
echo junk
exit 0
SH
  cat >"${stub}/uname" <<'SH'
#!/bin/bash
printf '%s\n' "${GA_STUB_UNAME:-Darwin}"
SH
  cat >"${stub}/security" <<'SH'
#!/bin/bash
printf '%s' "$*" >"${GA_STUB_SANDBOX}/security-argv"
exit "${GA_STUB_SEC_RC:-0}"
SH
  chmod +x "${stub}/claude" "${stub}/uname" "${stub}/security"
  local home="${SANDBOX}/home"
  mkdir -p "${home}/.claude"
  export GA_STUB_SEC_RC=44 # no Keychain item → fall through to the bounded probe
  export GA_STUB_AUTH_RC=0 # auth status: authenticated
  [[ "$(HOME="${home}" GA_DATA_ROOT="${home}/.glass-atrium" PATH="${stub}:${PATH}" ga_detect_claude_auth)" == "present" ]]
  [[ -e "${SANDBOX}/authstatus-called" ]] # the corroboration probe was exercised
}

@test "AUTH(f): non-Darwin fall-through skips the Keychain probe (uname guard), auth-status decides" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  export GA_STUB_SANDBOX="${SANDBOX}"
  cat >"${stub}/claude" <<'SH'
#!/bin/bash
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  touch "${GA_STUB_SANDBOX}/authstatus-called"
  exit "${GA_STUB_AUTH_RC:-1}"
fi
echo junk
exit 0
SH
  cat >"${stub}/uname" <<'SH'
#!/bin/bash
printf '%s\n' "${GA_STUB_UNAME:-Darwin}"
SH
  # security would exit 0 (item "present") IF called — the uname guard must prevent that.
  cat >"${stub}/security" <<'SH'
#!/bin/bash
printf '%s' "$*" >"${GA_STUB_SANDBOX}/security-argv"
exit 0
SH
  chmod +x "${stub}/claude" "${stub}/uname" "${stub}/security"
  local home="${SANDBOX}/home"
  mkdir -p "${home}/.claude"
  export GA_STUB_UNAME=Linux # non-Darwin → Keychain block skipped
  export GA_STUB_AUTH_RC=0   # auth status decides → present
  [[ "$(HOME="${home}" GA_DATA_ROOT="${home}/.glass-atrium" PATH="${stub}:${PATH}" ga_detect_claude_auth)" == "present" ]]
  # the macOS-only `security` probe was NEVER invoked on a non-Darwin host.
  [[ ! -e "${SANDBOX}/security-argv" ]]
  # the verdict came from the auth-status corroboration path instead.
  [[ -e "${SANDBOX}/authstatus-called" ]]
}

@test "AUTH(g): macOS + Keychain item + claude OFF PATH → 'present' (reorder: authed user, no claude on PATH)" {
  # THE reorder-proving case: an authenticated user whose claude is NOT on the install-shell PATH.
  # Under the OLD command-v-first order this returned 'present-but-down' (looping the auth gate); the
  # authoritative-first order lets the PATH-independent Keychain signal decide → 'present'. Clean PATH
  # (only uname/security stubs, NO claude stub, no `:${PATH}` suffix) so `command -v claude` genuinely
  # fails; machine-safe (stubbed security, no real Keychain/network).
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  export GA_STUB_SANDBOX="${SANDBOX}"
  cat >"${stub}/uname" <<'SH'
#!/bin/bash
printf '%s\n' "${GA_STUB_UNAME:-Darwin}"
SH
  # security: records argv (assert no -w), Keychain item PRESENT (exit 0), emits NO secret.
  cat >"${stub}/security" <<'SH'
#!/bin/bash
printf '%s' "$*" >"${GA_STUB_SANDBOX}/security-argv"
exit "${GA_STUB_SEC_RC:-0}"
SH
  chmod +x "${stub}/uname" "${stub}/security"
  local home="${SANDBOX}/home"
  mkdir -p "${home}/.claude" # NO creds file → the Keychain signal must decide
  export GA_STUB_SEC_RC=0    # Keychain item exists
  # secondary: security invoked WITHOUT -w and WITH the exact service (attributes-only, no secret read);
  # checked BEFORE the terminal verdict so the last-command status remains the authoritative assertion.
  export GA_TEST_HOME="${home}" GA_TEST_PATH="${stub}" GA_TEST_DEPS="${DEPS_SH}"
  # bash 3.2.57 leaves a mid-body [[ ]] failure inert (on CI's bash 5.3.9 it gates; measured, bats
  # 1.13.0 on both legs) → re-source the lib in a clean child (also the direct subshell cross-check)
  # with claude OFF PATH and assert the verdict via a terminal `run`+`[ ]`.
  run bash -c 'source "${GA_TEST_DEPS}"; HOME="${GA_TEST_HOME}" GA_DATA_ROOT="${GA_TEST_HOME}/.glass-atrium" PATH="${GA_TEST_PATH}" ga_detect_claude_auth'
  local argv
  argv="$(cat "${SANDBOX}/security-argv" 2>/dev/null || true)"
  [[ "${argv}" != *"-w"* ]]
  [[ "${argv}" == *'-s Claude Code-credentials'* ]]
  [ "${status}" -eq 0 ] && [ "${output}" = "present" ]
}

# === WATCHDOG — auth-probe ceiling is GENUINELY HARD via the uncatchable SIGKILL ======
#
# The auth-status corroboration probe is bounded by a background WATCHDOG (no macOS `timeout`). It sends
# `kill -KILL` (uncatchable → the BLOCKING `wait "${pid}"` is GUARANTEED to return): a probe that
# TRAPS/IGNORES SIGTERM survives a bare SIGTERM = an unbounded hang.

@test "watchdog(live): a TERM-IGNORING probe is SIGKILLed within the ceiling → bounded 'absent' (no unbounded wait)" {
  local stub="${SANDBOX}/bin"
  mkdir -p "${stub}"
  # a claude whose 'auth status' IGNORES SIGTERM then hangs — ONLY SIGKILL can end it. A `wait` that
  # hangs on it is caught by the OUTER poll+kill bound below as bounded=0.
  # The hang is a SINGLE process blocking on the writer-less FIFO open (NOT a forked `sleep`), so SIGKILL
  # leaves ZERO orphan to hold the bats harness fd — a `trap+sleep` stub would orphan its sleep child.
  local fifo="${SANDBOX}/hangfifo"
  mkfifo "${fifo}"
  cat >"${stub}/claude" <<'SH'
#!/bin/bash
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  trap '' TERM
  exec 8< "${GA_HANG_FIFO}" # blocks in open() until a (never-arriving) writer or SIGKILL — no child
  exit 0
fi
echo junk
exit 0
SH
  # creds + Keychain MISS so the bounded auth-status probe is the deciding signal.
  cat >"${stub}/uname" <<'SH'
#!/bin/bash
printf '%s\n' "${GA_STUB_UNAME:-Darwin}"
SH
  cat >"${stub}/security" <<'SH'
#!/bin/bash
exit "${GA_STUB_SEC_RC:-44}"
SH
  chmod +x "${stub}/claude" "${stub}/uname" "${stub}/security"
  local home="${SANDBOX}/home"
  mkdir -p "${home}/.claude" # no creds file → the bounded auth-status probe decides
  local out="${SANDBOX}/auth.out"
  : >"${out}"
  export GA_TEST_HOME="${home}" GA_TEST_STUB="${stub}" GA_TEST_DEPS="${DEPS_SH}" GA_HANG_FIFO="${fifo}"

  # Background a FRESH shell (mirrors the pg-detect run_bounded idiom) that sources the lib + runs the
  # detect under a 1s watchdog ceiling; poll for self-completion under an OUTER 8s bound. fd3 closed
  # (3>&-) as a belt-and-suspenders against any background-fd hold.
  bash -c '
    export GA_STUB_SEC_RC=44
    export GA_AUTH_PROBE_TIMEOUT_SECS=1
    export HOME="${GA_TEST_HOME}" GA_DATA_ROOT="${GA_TEST_HOME}/.glass-atrium"
    export PATH="${GA_TEST_STUB}:${PATH}"
    source "${GA_TEST_DEPS}"
    ga_detect_claude_auth
  ' >"${out}" 2>/dev/null 3>&- &
  local pid=$! waited=0 bounded=0
  # 40 x 0.2s = the same 8s outer bound, but a tighter poll exits ~0.8s sooner once the inner
  # 1s-ceiling probe self-completes.
  while kill -0 "${pid}" 2>/dev/null && [[ "${waited}" -lt 40 ]]; do
    sleep 0.2
    waited=$((waited + 1))
  done
  if kill -0 "${pid}" 2>/dev/null; then
    kill "${pid}" 2>/dev/null || true
  else
    bounded=1
  fi
  wait "${pid}" 2>/dev/null || true
  [[ "${bounded}" -eq 1 ]] || return 1            # self-completed (fail-before: killed at the 8s bound)
  [[ "$(cat "${out}")" == "absent" ]] || return 1 # bounded probe → unauthenticated verdict
}

# === install.sh needs no gh and no jq: preflight + manifest-parser fallback ===========
# The one-line bootstrap must pass preflight on a STOCK Mac (tar/curl/shasum ship with the
# OS; no gh, no jq) — the manifest parse falls back to a RUNNABLE python3, where runnability
# is a NON-INTERACTIVE probe (the Apple /usr/bin/python3 CLT shim pops a GUI dialog, so it is
# gated on xcode-select -p; a brew/pyenv python3 needs no CLT). Neither parser → loud exit 11
# naming both accepted parsers + the brew remedy. All dynamic runs are hermetic: an
# allowlisted TOOLBIN of symlinks (never the live PATH) or awk-extracted function drivers.

INSTALL_SH="${GA}/install.sh"

# install.sh is a REPO-ONLY bootstrap (deliberately not a manifest bundle member), so a
# consumer install has nothing to test here — skip there; in the repo these rows run in full.
require_install_sh() {
  [[ -f "${INSTALL_SH}" ]] || skip "install.sh absent (consumer install — repo-only bootstrap)"
}

# Symlink an allowlist of real tools into a fresh TOOLBIN (the ONLY PATH entry for the
# restricted runs) — jq and gh are deliberately never linked. Args: tool names.
# `uname` is written as a Darwin STUB, never a symlink: these runs exercise the
# macOS-only install contract, and the real uname would exit-10 the preflight on a
# Linux CI host BEFORE the stage under test is ever reached (platform-honest, same
# pattern as the AUTH-block uname stubs above).
build_toolbin() {
  TOOLBIN="${SANDBOX}/toolbin"
  mkdir -p "${TOOLBIN}"
  local t src
  for t in "$@"; do
    if [[ "${t}" == "uname" ]]; then
      cat >"${TOOLBIN}/uname" <<'SH'
#!/bin/bash
printf '%s\n' "Darwin"
SH
      chmod +x "${TOOLBIN}/uname"
      continue
    fi
    src="$(command -v "${t}")" || return 1
    ln -s "${src}" "${TOOLBIN}/${t}"
  done
}

# Extract a single top-level function body from install.sh into $2 (driver file).
extract_install_sh_fn() {
  awk -v fn="$1" '$0 == fn "() {" {f=1} f{print} f&&/^}/{exit}' "${INSTALL_SH}" >"$2"
  [[ -s "$2" ]]
}

@test "static: install.sh preflight requires tar+curl+sha256+manifest parser — no jq, no gh" {
  require_install_sh
  body="$(awk '/^preflight\(\) \{/{f=1} f{print} f&&/^}/{exit}' "${INSTALL_SH}")"
  [[ "${body}" == *'require_tool tar'* ]] || return 1
  [[ "${body}" == *'require_tool curl'* ]] || return 1
  [[ "${body}" == *'require_sha256'* ]] || return 1
  [[ "${body}" == *'require_manifest_parser'* ]] || return 1
  [[ "${body}" != *'require_tool jq'* ]] || return 1
  [[ "${body}" != *'require_tool gh'* ]] || return 1
}

@test "static: zero gh invocations remain in install.sh AND scripts/update.sh" {
  require_install_sh
  # comment-stripped scan: any non-comment gh invocation is a regression
  # (unauthenticated curl is the ONLY fetch path).
  run bash -c "sed 's/#.*//' '${INSTALL_SH}' '${GA}/scripts/update.sh' | grep -nE '(^|[^a-zA-Z0-9_./-])gh[[:space:]]+(release|api|auth)'"
  [[ "${status}" -ne 0 ]] || return 1
  ! grep -qE '^[[:space:]]*(require_tool|update_require_tools)[[:space:]].*\bgh\b' \
    "${INSTALL_SH}" "${GA}/scripts/update.sh" || return 1
}

@test "install.sh: stock-Mac preflight PASSES with no gh and no jq on PATH (runnable python3 fallback)" {
  require_install_sh
  # TOOLBIN carries only what a stock Mac ships (+ python3); GA_RELEASE_REPO is a
  # deliberately slash-less slug so the run exits 12 in fetch_release — PROOF that
  # preflight (and the parser resolution) already passed without gh/jq, with zero network.
  build_toolbin uname tar shasum curl python3 mktemp mkdir dirname ls cp rm mv cat || return 1
  run env -i PATH="${TOOLBIN}" HOME="${SANDBOX}" GA_DATA_ROOT="${SANDBOX}/.glass-atrium" TMPDIR="${SANDBOX}" \
    GA_DIR="${SANDBOX}/ga-dir" GA_RELEASE_REPO="no-slash-slug" \
    /bin/bash "${INSTALL_SH}"
  [[ "${status}" -eq 12 ]] || return 1
  [[ "${output}" == *"<owner>/<repo> slug"* ]] || return 1
}

@test "install.sh preflight: neither jq nor python3 usable → loud exit 11 naming BOTH parsers + the brew remedy" {
  require_install_sh
  build_toolbin uname tar shasum curl mktemp mkdir dirname ls cp rm mv cat || return 1
  run env -i PATH="${TOOLBIN}" HOME="${SANDBOX}" GA_DATA_ROOT="${SANDBOX}/.glass-atrium" TMPDIR="${SANDBOX}" \
    GA_DIR="${SANDBOX}/ga-dir" GA_RELEASE_REPO="owner/repo" \
    /bin/bash "${INSTALL_SH}"
  [[ "${status}" -eq 11 ]] || return 1
  [[ "${output}" == *"brew install jq"* ]] || return 1
  [[ "${output}" == *"python3"* ]] || return 1
  [[ "${output}" == *"xcode-select --install"* ]] || return 1
}

# --- python3_runnable: NON-INTERACTIVE CLT-gated probe (unit, via function shadows) --------

# Build a probe driver: the extracted python3_runnable + a `command` shadow resolving
# python3 to $1 (empty → not found) + an xcode-select shadow returning $2. `uname` is shadowed as
# Darwin: the CLT gate is the Apple shim's, and the probe applies it on macOS only.
build_python3_probe() {
  local py_path="$1" clt_rc="$2" driver="${SANDBOX}/probe.sh"
  extract_install_sh_fn python3_runnable "${driver}" || return 1
  cat >>"${driver}" <<PROBE
command() {
  if [[ "\$1" == "-v" && "\${2:-}" == "python3" ]]; then
    [[ -n "${py_path}" ]] || return 1
    printf '%s\n' "${py_path}"
    return 0
  fi
  builtin command "\$@"
}
xcode-select() { return ${clt_rc}; }
uname() { printf 'Darwin\n'; }
python3_runnable
PROBE
  printf '%s\n' "${driver}"
}

@test "install.sh python3 probe REJECTS the Apple /usr/bin/python3 shim when CLT is absent (GUI stub ≠ runnable)" {
  require_install_sh
  driver="$(build_python3_probe /usr/bin/python3 2)" || return 1
  run bash "${driver}"
  [[ "${status}" -eq 1 ]] || return 1
}

@test "install.sh python3 probe accepts /usr/bin/python3 when CLT is present (xcode-select -p succeeds)" {
  require_install_sh
  driver="$(build_python3_probe /usr/bin/python3 0)" || return 1
  run bash "${driver}"
  [[ "${status}" -eq 0 ]] || return 1
}

@test "install.sh python3 probe: the CLT gate applies ONLY to the Apple shim — a brew python3 passes WITHOUT CLT" {
  require_install_sh
  driver="$(build_python3_probe /opt/homebrew/bin/python3 2)" || return 1
  run bash "${driver}"
  [[ "${status}" -eq 0 ]] || return 1
}

@test "install.sh python3 probe: no python3 on PATH at all → returns 1" {
  require_install_sh
  driver="$(build_python3_probe '' 0)" || return 1
  run bash "${driver}"
  [[ "${status}" -eq 1 ]] || return 1
}

# --- manifest_get: jq-hidden backend parity (// empty · // \"unknown\" · .files[]) ----------

# Build a manifest_get driver pinned to backend $1; invoked as: bash driver <mode> <file>.
build_manifest_get() {
  local backend="$1" driver="${SANDBOX}/mg-${backend}.sh"
  extract_install_sh_fn manifest_get "${driver}" || return 1
  cat >>"${driver}" <<DRIVER
_ga_manifest_parser="${backend}"
manifest_get "\$1" "\$2"
DRIVER
  printf '%s\n' "${driver}"
}

seed_manifests() {
  printf '%s' '{}' >"${SANDBOX}/empty.json"
  printf '%s' '{"version":"1.2.3","files":["a","b/c"]}' >"${SANDBOX}/full.json"
}

@test "manifest parser: python3 backend parity — version-or-empty ≡ jq '.version // empty'" {
  require_install_sh
  seed_manifests
  driver="$(build_manifest_get python3)" || return 1
  run bash "${driver}" version-or-empty "${SANDBOX}/empty.json"
  [[ "${status}" -eq 0 && -z "${output}" ]] || return 1
  run bash "${driver}" version-or-empty "${SANDBOX}/full.json"
  [[ "${status}" -eq 0 && "${output}" == "1.2.3" ]] || return 1
}

@test "manifest parser: python3 backend parity — version-or-unknown ≡ jq '.version // \"unknown\"'" {
  require_install_sh
  seed_manifests
  driver="$(build_manifest_get python3)" || return 1
  run bash "${driver}" version-or-unknown "${SANDBOX}/empty.json"
  [[ "${status}" -eq 0 && "${output}" == "unknown" ]] || return 1
  run bash "${driver}" version-or-unknown "${SANDBOX}/full.json"
  [[ "${status}" -eq 0 && "${output}" == "1.2.3" ]] || return 1
}

@test "manifest parser: python3 backend parity — files ≡ jq '.files[]' (incl. iterate-null → exit 5)" {
  require_install_sh
  seed_manifests
  driver="$(build_manifest_get python3)" || return 1
  run bash "${driver}" files "${SANDBOX}/full.json"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "$(printf 'a\nb/c')" ]] || return 1
  run bash "${driver}" files "${SANDBOX}/empty.json"
  [[ "${status}" -eq 5 ]] || return 1
}

@test "manifest parser: jq and python3 backends emit IDENTICAL output across all three modes" {
  require_install_sh
  command -v jq >/dev/null 2>&1 || skip "jq required for the cross-backend compare"
  seed_manifests
  jq_drv="$(build_manifest_get jq)" || return 1
  py_drv="$(build_manifest_get python3)" || return 1
  local mode file
  for mode in version-or-empty version-or-unknown files; do
    for file in empty.json full.json; do
      jq_out="$(bash "${jq_drv}" "${mode}" "${SANDBOX}/${file}" 2>/dev/null)" || jq_out="RC:$?"
      py_out="$(bash "${py_drv}" "${mode}" "${SANDBOX}/${file}" 2>/dev/null)" || py_out="RC:$?"
      [[ "${jq_out}" == "${py_out}" ]] || {
        echo "backend divergence: mode=${mode} file=${file} jq='${jq_out}' py='${py_out}'"
        return 1
      }
    done
  done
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
