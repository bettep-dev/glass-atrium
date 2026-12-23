#!/usr/bin/env bats
# Linux rows for the install path's platform gates: install.sh's preflight, the Xcode Command Line
# Tools gate, and the shell rc file PATH lines are persisted into (and swept from on uninstall).
#
# Hermetic: `uname` is a PATH stub naming the platform a row is about, so every row reads the same
# on a macOS and a Linux runner. install.sh rows stop at its release-slug check (exit 12, before
# any network or filesystem work) — reaching that check is the proof the platform gate passed.
# The launcher libs are sourced read-only; HOME is a per-test sandbox.
#
# Run via: bats test/linux-install-gates.bats

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
INSTALL_SH="${GA}/install.sh"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  SANDBOX="$(mktemp -d -t ga-linux-gates.XXXXXX)"
  STUB_BIN="${SANDBOX}/bin"
  mkdir -p "${STUB_BIN}" "${SANDBOX}/home"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# stub_uname OS — the platform every child of this test sees.
stub_uname() {
  printf '#!/bin/bash\nprintf "%%s\\n" "%s"\n' "$1" >"${STUB_BIN}/uname"
  chmod +x "${STUB_BIN}/uname"
}

# run install.sh with a slash-less release slug: a passed preflight ends at exit 12.
run_install_preflight() {
  run env HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/home/.glass-atrium" \
    GA_DIR="${SANDBOX}/ga-dir" TMPDIR="${SANDBOX}" \
    GA_RELEASE_REPO="no-slash-slug" PATH="${STUB_BIN}:${PATH}" /bin/bash "${INSTALL_SH}"
}

# extract one top-level function of install.sh into a driver file ($2).
extract_install_fn() {
  awk -v fn="$1" '$0 == fn "() {" {f=1} f{print} f&&/^}/{exit}' "${INSTALL_SH}" >>"$2"
  [[ -s "$2" ]]
}

@test "install.sh preflight passes on Linux" {
  [[ -f "${INSTALL_SH}" ]] || skip "install.sh absent (consumer install — repo-only bootstrap)"
  stub_uname Linux
  run_install_preflight
  [[ "${status}" -eq 12 ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
  [[ "${output}" == *"<owner>/<repo> slug"* ]] || return 1
  [[ "${output}" != *"requires macOS"* ]]
}

@test "install.sh preflight still passes on macOS" {
  [[ -f "${INSTALL_SH}" ]] || skip "install.sh absent (consumer install — repo-only bootstrap)"
  stub_uname Darwin
  run_install_preflight
  [[ "${status}" -eq 12 ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
}

@test "install.sh preflight refuses any other platform with exit 10 and names it" {
  [[ -f "${INSTALL_SH}" ]] || skip "install.sh absent (consumer install — repo-only bootstrap)"
  stub_uname FreeBSD
  run_install_preflight
  [[ "${status}" -eq 10 ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
  [[ "${output}" == *"requires macOS or Linux (detected: FreeBSD)"* ]] || return 1
  [[ ! -e "${SANDBOX}/ga-dir" ]]
}

# python3_runnable driver: `command -v python3` answers /usr/bin/python3 and xcode-select fails,
# i.e. a host without the Command Line Tools. $1 = platform.
run_python3_probe() {
  [[ -f "${INSTALL_SH}" ]] || skip "install.sh absent (consumer install — repo-only bootstrap)"
  local driver="${SANDBOX}/probe.sh"
  extract_install_fn python3_runnable "${driver}" || return 1
  cat >>"${driver}" <<'PROBE'
command() {
  if [[ "$1" == "-v" && "${2:-}" == "python3" ]]; then
    printf '/usr/bin/python3\n'
    return 0
  fi
  builtin command "$@"
}
xcode-select() { return 2; }
python3_runnable
PROBE
  stub_uname "$1"
  run env PATH="${STUB_BIN}:${PATH}" bash "${driver}"
}

@test "install.sh accepts /usr/bin/python3 on Linux without the Command Line Tools" {
  run_python3_probe Linux
  [[ "${status}" -eq 0 ]]
}

@test "install.sh still rejects the /usr/bin/python3 shim on macOS without the Command Line Tools" {
  run_python3_probe Darwin
  [[ "${status}" -eq 1 ]]
}

# require_manifest_parser with neither parser usable. $1 = platform.
run_no_parser() {
  [[ -f "${INSTALL_SH}" ]] || skip "install.sh absent (consumer install — repo-only bootstrap)"
  local driver="${SANDBOX}/parser.sh"
  printf 'readonly EXIT_MISSING_TOOL=11\ndie() { printf "FATAL: %%s\\n" "$2" >&2; exit "$1"; }\n' >"${driver}"
  extract_install_fn python3_runnable "${driver}" || return 1
  extract_install_fn require_manifest_parser "${driver}" || return 1
  cat >>"${driver}" <<'PROBE'
command() {
  if [[ "$1" == "-v" && ( "${2:-}" == "jq" || "${2:-}" == "python3" ) ]]; then
    return 1
  fi
  builtin command "$@"
}
require_manifest_parser
PROBE
  stub_uname "$1"
  run env PATH="${STUB_BIN}:${PATH}" bash "${driver}"
}

@test "install.sh names the package manager remedy, not Homebrew, when Linux has no JSON parser" {
  run_no_parser Linux
  [[ "${status}" -eq 11 ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
  [[ "${output}" == *"apt-get install jq"* ]] || return 1
  [[ "${output}" != *"brew install"* && "${output}" != *"xcode-select"* ]]
}

@test "install.sh keeps the Homebrew and Command Line Tools remedy on macOS" {
  run_no_parser Darwin
  [[ "${status}" -eq 11 ]] || return 1
  [[ "${output}" == *"brew install jq"* && "${output}" == *"xcode-select --install"* ]]
}

# --- Xcode Command Line Tools gate -------------------------------------------------------------

# detect verdict with a PATH holding ONLY the stubs plus the few tools the lib needs — so no
# xcode-select resolves unless a row stubs one. $1 = platform.
run_clt_detect() {
  stub_uname "$1"
  local t
  for t in bash cat sed head; do
    ln -sf "$(command -v "${t}")" "${STUB_BIN}/${t}"
  done
  run env -i PATH="${STUB_BIN}" HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/home/.glass-atrium" bash -c '
    source "$1/lib/ga-deps.sh"
    ga_detect_xcode_clt
  ' _ "${GA}"
}

@test "CLT gate: a Linux host without xcode-select reads present (nothing to install or guide)" {
  run_clt_detect Linux
  [[ "${status}" -eq 0 && "${output}" == "present" ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
}

@test "CLT gate: a macOS host without the tools still reads absent" {
  printf '#!/bin/bash\necho "xcode-select: error: unable to get active developer directory" >&2\nexit 2\n' \
    >"${STUB_BIN}/xcode-select"
  chmod +x "${STUB_BIN}/xcode-select"
  run_clt_detect Darwin
  [[ "${status}" -eq 0 && "${output}" == "absent" ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
}

# --- shell rc file ------------------------------------------------------------------------------

# $1 = platform · $2 = SHELL value ("" = unset).
run_shell_rc() {
  stub_uname "$1"
  run env HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/home/.glass-atrium" SHELL="$2" \
    PATH="${STUB_BIN}:${PATH}" bash -c '
    source "$1/lib/ga-tui-preflight.sh"
    preflight_shell_rc
  ' _ "${GA}"
}

@test "rc file: Linux bash persists into ~/.bashrc, zsh into ~/.zshrc, anything else into ~/.profile" {
  run_shell_rc Linux /bin/bash
  [[ "${output}" == "${SANDBOX}/home/.bashrc" ]] || {
    echo "bash: ${output}"
    return 1
  }
  run_shell_rc Linux /usr/bin/zsh
  [[ "${output}" == "${SANDBOX}/home/.zshrc" ]] || return 1
  run_shell_rc Linux /usr/bin/fish
  [[ "${output}" == "${SANDBOX}/home/.profile" ]] || return 1
  run_shell_rc Linux ""
  [[ "${output}" == "${SANDBOX}/home/.profile" ]]
}

@test "rc file: macOS keeps ~/.bash_profile for bash and ~/.zshrc otherwise" {
  run_shell_rc Darwin /bin/bash
  [[ "${output}" == "${SANDBOX}/home/.bash_profile" ]] || {
    echo "bash: ${output}"
    return 1
  }
  run_shell_rc Darwin /bin/zsh
  [[ "${output}" == "${SANDBOX}/home/.zshrc" ]] || return 1
  run_shell_rc Darwin ""
  [[ "${output}" == "${SANDBOX}/home/.zshrc" ]]
}

@test "rc file: uninstall sweeps the marked line from every file the installer can pick" {
  local rc
  for rc in .zshrc .bash_profile .bashrc .profile; do
    printf 'export EDITOR=vi\nexport PATH="/opt/tool/bin:$PATH" # glass-atrium\n' >"${SANDBOX}/home/${rc}"
  done
  run env HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/home/.glass-atrium" bash -c '
    log() { :; }
    DRY_RUN=false
    source "$1/lib/ga-core.sh"
    remove_rc_lines
  ' _ "${GA}"
  [[ "${status}" -eq 0 ]] || {
    echo "status=${status}: ${output}"
    return 1
  }
  for rc in .zshrc .bash_profile .bashrc .profile; do
    [[ "$(cat "${SANDBOX}/home/${rc}")" == "export EDITOR=vi" ]] || {
      echo "${rc}: $(cat "${SANDBOX}/home/${rc}")"
      return 1
    }
  done
}
