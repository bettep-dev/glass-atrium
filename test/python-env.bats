#!/usr/bin/env bats
# shellcheck disable=SC2016  # stub bodies and child snippets are literal on purpose
# The harness's pinned python environment (<runtime root>/venv): the interpreter resolver every
# psycopg / PyYAML start goes through, the python-libs step that builds the environment and
# installs the pins with its own pip, the user-site fallback, the doctor row, the uninstall step
# and the update re-sync.
#
# Hermetic: every case runs in a child bash whose HOME is a throwaway directory (its runtime root
# derived from that HOME, never the run-wide one) and whose PATH puts a recording `python3` stub
# first, so no real pip runs and nothing is fetched; no postgres client is reachable. The stub
# models one machine in ${STATE}:
#   venv_supported      python3 can build an environment (venv + ensurepip import)
#   user_<module>       <module> imports under the plain python3
#   userver_<package>   the version the plain python3 reports for <package>
#   venv_fails          `python3 -I -m venv` fails (after leaving a partial directory)
#   pip_fails           the environment's `pip install` fails
#   pip_other           the environment's pip installs PyYAML at another version than asked
# `python3 -I -m venv` "builds" an environment by planting a second stub as its bin/python3; that one
# answers `-I -m pip --version`, records `-I -m pip install` into <env>/versions and reports them.
# Two cases use the real python3 (network-free, --without-pip) and skip where it has no venv.
#
# Run via: bats test/python-env.bats

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  load 'lib/bats-db-seal'
  load 'lib/doctor-warning-total'
  ga_bats_db_seal
  SANDBOX="$(mktemp -d -t ga-python-env.XXXXXX)"
  STUB_BIN="${SANDBOX}/bin"
  STATE="${SANDBOX}/state"
  CALLS="${SANDBOX}/calls.log"
  HOME_DIR="${SANDBOX}/home"
  VENV="${HOME_DIR}/.glass-atrium/venv"
  mkdir -p "${STUB_BIN}" "${STATE}" "${HOME_DIR}"
  # Both roots the updater's retire step reads stay inside this sandbox: recorded_update runs the real
  # update_run, and the updater-suite guard in scripts/test/glass-atrium-update.bats reads this seam.
  WORK="${SANDBOX}"
  export GA_DATA_ROOT="${WORK}/home/.glass-atrium"
  export GA_TARGET_HOME="${WORK}/home"
  : >"${CALLS}"
  REAL_PYTHON3="$(command -v python3 || true)"
  # the pins, as requirements.txt declares them (python-deps-parity.bats keeps the step equal)
  PINS="$(grep -E '^[A-Za-z0-9_.-]+==' "${GA}/requirements.txt" | tr '\n' ' ')"
  PINS="${PINS% }"
  # what the step hands pip for those pins: each pin's hashed file under lib/python-pins
  PIN_DIR="$(cd -P -- "${GA}/lib" && pwd -P)/python-pins"
  PIN_ARGS="--require-hashes --only-binary=:all:"
  local pin
  for pin in ${PINS}; do
    PIN_ARGS="${PIN_ARGS} -r ${PIN_DIR}/${pin%%==*}.txt"
  done

  cat >"${STATE}/envpy" <<STUB
#!/bin/bash
STATE=$(printf '%q' "${STATE}") CALLS=$(printf '%q' "${CALLS}")
STUB
  cat >>"${STATE}/envpy" <<'STUB'
env_dir="$(cd -- "${0%/*}/.." && pwd)"
printf 'envpy %s\n' "$*" >>"${CALLS}"
# import name → package name of the three pins, for the import probe
module_package() {
  case "$1" in
    psycopg2) echo psycopg2-binary ;;
    yaml) echo PyYAML ;;
    *) echo "$1" ;;
  esac
}
[[ ! -e "${env_dir}/dead" ]] || exit 127
case "$1 ${2:-} ${3:-} ${4:-}" in
  "-I -m pip --version") [[ -e "${env_dir}/pip_ok" ]] ;;
  "-I -m pip install")
    printf 'envpy sees PIP_USER=%s\n' "${PIP_USER:-unset}" >>"${CALLS}"
    [[ ! -e "${STATE}/pip_fails" ]] || exit 1
    shift 4
    : >"${env_dir}/versions"
    # like pip under --require-hashes: a requirement comes from a -r file, a bare one is refused.
    # Of a file, the requirements with no marker are installed (a python where the markers of the
    # pins' own needs do not hold).
    is_hashed=0
    while [[ "$#" -gt 0 ]]; do
      case "$1" in
        --require-hashes) is_hashed=1 ;;
        -r)
          [[ "${is_hashed}" -eq 1 && -f "$2" ]] || exit 1
          while IFS= read -r req; do
            case "${req}" in
              PyYAML==*) if [[ -e "${STATE}/pip_other" ]]; then echo "PyYAML==5.0"; else echo "${req}"; fi ;;
              *) echo "${req}" ;;
            esac >>"${env_dir}/versions"
          done < <(sed -n 's/^\([A-Za-z0-9][A-Za-z0-9._-]*==[A-Za-z0-9.+!-]*\) \\$/\1/p' "$2")
          shift
          ;;
        -*) ;;
        *) exit 1 ;;
      esac
      shift
    done
    ;;
  "-I -c "*)
    shift 3
    for name in "$@"; do
      printf '%s==%s\n' "${name}" "$(sed -n "s/^${name}==//p" "${env_dir}/versions" 2>/dev/null)"
    done
    ;;
  "-c import "*) grep -q "^$(module_package "${2#import }")==" "${env_dir}/versions" 2>/dev/null ;;
  *) exit 0 ;;
esac
STUB
  chmod +x "${STATE}/envpy"

  cat >"${STUB_BIN}/python3" <<STUB
#!/bin/bash
STATE=$(printf '%q' "${STATE}") CALLS=$(printf '%q' "${CALLS}")
STUB
  cat >>"${STUB_BIN}/python3" <<'STUB'
printf 'python3 %s\n' "$*" >>"${CALLS}"
case "$1 ${2:-}" in
  "-I -c") [[ "$3" == "import venv, ensurepip" && -e "${STATE}/venv_supported" ]] ;;
  "-c import "*) [[ -e "${STATE}/user_${2#import }" ]] ;;
  "-c "*)
    shift 2
    for name in "$@"; do
      printf '%s==%s\n' "${name}" "$(cat "${STATE}/userver_${name}" 2>/dev/null)"
    done
    ;;
  "-m pip")
    # one more line with the argument count: a path with a space must arrive as one argument
    printf 'python3 pip argc=%s\n' "$#" >>"${CALLS}"
    [[ ! -e "${STATE}/user_pip_fails" ]] || exit 1
    ;;
  "-I -m")
    [[ "$3" == "venv" ]] || exit 1
    dir="${*: -1}"
    mkdir -p "${dir}/bin"
    [[ ! -e "${STATE}/venv_fails" ]] || exit 1
    cp "${STATE}/envpy" "${dir}/bin/python3"
    : >"${dir}/pip_ok"
    ;;
  *) exit 0 ;;
esac
STUB
  chmod +x "${STUB_BIN}/python3"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# --- the machine model ---------------------------------------------------------------------------

can_build_env() { : >"${STATE}/venv_supported"; }

# every module imports under the plain python3, at versions that are not the pins
user_site_install() {
  : >"${STATE}/user_psycopg"
  : >"${STATE}/user_psycopg2"
  : >"${STATE}/user_yaml"
  printf '3.2.0\n' >"${STATE}/userver_psycopg"
  printf '2.9.9\n' >"${STATE}/userver_psycopg2-binary"
  printf '6.0.1\n' >"${STATE}/userver_PyYAML"
}

# plant_env [VERSIONS] — an environment with a working pip holding VERSIONS (default: the pins)
plant_env() {
  mkdir -p "${VENV}/bin"
  cp "${STATE}/envpy" "${VENV}/bin/python3"
  : >"${VENV}/pip_ok"
  # shellcheck disable=SC2086  # one `name==version` word per line
  printf '%s\n' ${1:-${PINS}} >"${VENV}/versions"
}

# plant_stray DIR NAME... — a directory holding a NAME.py for each name, each of which records its
# own import in ${SANDBOX}/imported.
plant_stray() {
  local dir="$1" name
  shift
  mkdir -p "${dir}"
  for name in "$@"; do
    printf 'open(%s, "a").write("%s\\n")\n' "'${SANDBOX}/imported'" "${name}" >"${dir}/${name}.py"
  done
}

# deps SNIPPET — run SNIPPET with lib/ga-deps.sh sourced, HOME the sandbox, the stub python3 first.
deps() {
  run --separate-stderr env -i -u GA_DATA_ROOT PATH="${STUB_BIN}:/usr/bin:/bin" HOME="${HOME_DIR}" \
    GA_PKG_MANAGER="${PKG_MANAGER:-brew}" \
    bash -c 'source "$1/lib/ga-deps.sh"; eval "$2"' _ "${GA}" "$1" </dev/null
}

# engine SNIPPET — the same, with the engine loaded and initialised (log, DRY_RUN, the doctor).
engine() {
  run --separate-stderr env -i -u GA_DATA_ROOT PATH="${STUB_BIN}:${PATH}" HOME="${HOME_DIR}" \
    GA_PKG_MANAGER="${PKG_MANAGER:-brew}" GA_TARGET_HOME="${SANDBOX}/target" \
    EBATS_DRY="${EBATS_DRY:-false}" \
    bash -c '
      set -Eeuo pipefail
      source "$1/lib/ga-core.sh"
      source "$1/lib/ga-deps.sh"
      ga_init_env "$1"
      DRY_RUN="${EBATS_DRY}"
      eval "$2"
    ' _ "${GA}" "$1" </dev/null
}

calls() { cat "${CALLS}"; }

# discard PATH — delete one file or directory this suite made.
discard() {
  local target="$1"
  if ga_guard_path "${target:-}"; then rm -rf -- "${target:?}"; fi
}

fail_with() {
  printf '%s\n' "$@"
  printf 'status=%s\noutput=%s\nstderr=%s\ncalls:\n%s\n' "${status:-}" "${output:-}" "${stderr:-}" "$(calls)"
  return 1
}

# --- the resolver --------------------------------------------------------------------------------

# resolve [ENV...] — ga_python_bin's answer from the resolver file alone.
resolve() {
  run env -i -u GA_DATA_ROOT PATH="/usr/bin:/bin" HOME="${HOME_DIR}" "$@" \
    bash -c 'source "$1/scripts/lib/ga-python.sh"; ga_python_bin' _ "${GA}"
}

@test "resolver: python3 when there is no environment" {
  resolve
  [[ "${status}" -eq 0 && "${output}" == "python3" ]] || fail_with "expected python3"
}

@test "resolver: the environment's python3 when it is an executable file" {
  plant_env
  resolve
  [[ "${status}" -eq 0 && "${output}" == "${VENV}/bin/python3" ]] || fail_with "expected the environment's interpreter"
}

@test "resolver: python3 when the environment's interpreter is not executable, not a file, or a dangling link" {
  plant_env
  chmod -x "${VENV}/bin/python3"
  resolve
  [[ "${output}" == "python3" ]] || fail_with "a non-executable interpreter was named"
  discard "${VENV}/bin/python3"
  mkdir "${VENV}/bin/python3"
  resolve
  [[ "${output}" == "python3" ]] || fail_with "a directory was named"
  rmdir "${VENV}/bin/python3"
  ln -s "${SANDBOX}/gone/python3.12" "${VENV}/bin/python3"
  resolve
  [[ "${output}" == "python3" ]] || fail_with "a dangling link was named"
}

@test "resolver: the runtime-root variable moves the environment with the rest of the runtime data" {
  local other="${SANDBOX}/other-root"
  mkdir -p "${other}/venv/bin"
  cp "${STATE}/envpy" "${other}/venv/bin/python3"
  resolve GA_DATA_ROOT="${other}"
  [[ "${output}" == "${other}/venv/bin/python3" ]] || fail_with "GA_DATA_ROOT was not honoured"
  run env -i PATH="/usr/bin:/bin" HOME="${HOME_DIR}" GA_DATA_ROOT="${other}" \
    bash -c 'source "$1/scripts/lib/ga-python.sh"; ga_python_venv_dir' _ "${GA}"
  [[ "${output}" == "${other}/venv" ]] || fail_with "condition not met: ${BATS_TEST_DESCRIPTION}"
}

@test "resolver: one definition — no other file builds the environment's interpreter path" {
  # every consumer asks ga_python_bin (or the hooks' lazy wrapper); a second copy of the path
  # could drift from the resolver's executable-file test
  run grep -rlE 'venv/bin/python3?"' "${GA}/hooks" "${GA}/scripts" "${GA}/lib" "${GA}/autoagent" \
    "${GA}/skills" "${GA}/glass-atrium" --include='*.sh' --include='*.py' --include='glass-atrium' \
    --exclude-dir=test --exclude-dir=node_modules
  local extra
  extra="$(grep -vxF -e "${GA}/scripts/lib/ga-python.sh" -e "${GA}/lib/ga-deps.sh" <<<"${output}" || true)"
  [[ -z "${extra}" ]] || fail_with "interpreter path built outside the resolver: ${extra}"
}

# --- where the packages come from ----------------------------------------------------------------

@test "state: no environment — user-site when every module imports, absent when one does not" {
  user_site_install
  deps ga_python_env_state
  [[ "${output}" == "user-site" ]] || fail_with "expected user-site"
  discard "${STATE}/user_yaml"
  deps ga_python_env_state
  [[ "${output}" == "absent" ]] || fail_with "expected absent"
}

@test "state: an environment holding every pin is venv, whatever the user site holds" {
  user_site_install
  plant_env
  deps ga_python_env_state
  [[ "${output}" == "venv" ]] || fail_with "expected venv"
}

@test "state: an environment at another version, or lacking a package, is venv-stale" {
  plant_env "${PINS/PyYAML==6.0.3/PyYAML==5.0}"
  deps ga_python_env_state
  [[ "${output}" == "venv-stale" ]] || fail_with "another version: expected venv-stale"
  plant_env "${PINS/ PyYAML==6.0.3/}"
  deps ga_python_env_state
  [[ "${output}" == "venv-stale" ]] || fail_with "a missing package: expected venv-stale"
}

@test "state: an environment directory with no interpreter that runs is venv-broken" {
  mkdir -p "${VENV}"
  deps ga_python_env_state
  [[ "${output}" == "venv-broken" ]] || fail_with "no interpreter: expected venv-broken"
  plant_env
  : >"${VENV}/dead"
  deps ga_python_env_state
  [[ "${output}" == "venv-broken" ]] || fail_with "an interpreter that does not run: expected venv-broken"
}

# name | environment | user site | python3 can build one | package manager | step verdict
STEP_ROWS=(
  'the environment holds the pins|pins|no|yes|brew|present'
  'the environment is at other versions|other|no|yes|brew|absent'
  'user site works and an environment can be built|none|yes|yes|brew|absent'
  'user site works and apt can add the venv module|none|yes|no|apt|absent'
  'user site works and no environment can be built here|none|yes|no|brew|present'
  'nothing is installed|none|no|yes|brew|absent'
)

@test "step verdict: a working user-site install still has work wherever an environment can be built" {
  local row name env user buildable manager want
  for row in "${STEP_ROWS[@]}"; do
    IFS='|' read -r name env user buildable manager want <<<"${row}"
    discard "${STATE}/user_psycopg"
    discard "${STATE}/user_psycopg2"
    discard "${STATE}/user_yaml"
    discard "${STATE}/venv_supported"
    discard "${VENV}"
    [[ "${env}" != "pins" ]] || plant_env
    [[ "${env}" != "other" ]] || plant_env "${PINS/psycopg==3.3.4/psycopg==3.1.0}"
    [[ "${user}" != "yes" ]] || user_site_install
    [[ "${buildable}" != "yes" ]] || can_build_env
    PKG_MANAGER="${manager}" deps ga_detect_python_libs
    [[ "${output}" == "${want}" ]] || fail_with "${name}: got ${output}, expected ${want}"
  done
}

@test "runtime probe: asks the interpreter the harness starts, so other versions still count as working" {
  plant_env "${PINS/PyYAML==6.0.3/PyYAML==5.0}"
  deps ga_python_runtime_ready
  [[ "${output}" == "yes" ]] || fail_with "an environment at another version imports"
  plant_env "${PINS/ PyYAML==6.0.3/}"
  user_site_install
  deps ga_python_runtime_ready
  [[ "${output}" == "no" ]] || fail_with "the user site must not stand in for a package the environment lacks"
}

@test "probes: a module file or package record in the current directory answers no probe" {
  [[ -n "${REAL_PYTHON3}" ]] || fail_with "this case runs the real python3"
  local stray="${SANDBOX}/stray" marker="${SANDBOX}/imported"
  plant_stray "${stray}" venv ensurepip psycopg psycopg2 yaml
  mkdir -p "${stray}/PyYAML-0.0.1.dist-info"
  printf 'Metadata-Version: 2.1\nName: PyYAML\nVersion: 0.0.1\n' >"${stray}/PyYAML-0.0.1.dist-info/METADATA"
  run --separate-stderr env -i -u GA_DATA_ROOT PATH="${REAL_PYTHON3%/*}:/usr/bin:/bin" HOME="${HOME_DIR}" \
    bash -c '
      source "$1/lib/ga-deps.sh"
      cd "$2"
      ga_python_venv_supported
      ga_python_runtime_ready
      ga_python_import_present yaml
      ga_python_pkg_versions python3
    ' _ "${GA}" "${stray}" </dev/null
  [[ "${status}" -eq 0 ]] || fail_with "the probes failed: ${stderr}"
  [[ ! -e "${marker}" ]] || fail_with "a probe imported from the current directory: $(sort -u "${marker}" | tr '\n' ' ')"
  [[ "${output}" != *"PyYAML==0.0.1"* ]] || fail_with "the version probe read the directory's package record: ${output}"
  [[ "${output}" == *"PyYAML=="* ]] || fail_with "the version probe did not run: ${output}"
}

@test "step: a module file in the current directory is run by no build, pip or user-site start" {
  "${REAL_PYTHON3:-false}" -I -c 'import venv, ensurepip' 2>/dev/null || skip "python3 cannot build an environment"
  plant_stray "${SANDBOX}/stray" venv ensurepip pip
  # pip gets --help for the pins, so each start runs the real pip and fetches nothing
  run --separate-stderr env -i -u GA_DATA_ROOT PATH="${REAL_PYTHON3%/*}:/usr/bin:/bin" HOME="${HOME_DIR}" \
    GA_PKG_MANAGER=apt bash -c '
      source "$1/lib/ga-deps.sh"
      cd "$2"
      ga_python_pin_args() { GA_PYTHON_PIN_ARGS=(--help); }
      ga_python_missing_set() { printf "PyYAML==6.0.3\n"; }
      ga_apt_missing_set >/dev/null
      printf "[environment]\n"
      ga_python_env_install
      printf "[user site]\n"
      ga_python_libs_user_install
    ' _ "${GA}" "${SANDBOX}/stray" </dev/null
  [[ ! -e "${SANDBOX}/imported" ]] \
    || fail_with "a start ran a file of the current directory: $(sort -u "${SANDBOX}/imported" | tr '\n' ' ')"
  [[ "${output}" == *"[environment]"*"pip install"*"[user site]"* ]] || fail_with "the environment's pip did not run"
}

# assert_stray_not_imported NAME WORDS SNIPPET — SNIPPET ($1 the checkout, $2 the sandbox), run from
# the planted directory, prints WORDS and imports nothing that directory holds.
assert_stray_not_imported() {
  local name="$1" ran="$2" snippet="$3" user_base
  # the sandbox HOME would hide a PyYAML that lives in the user site
  user_base="$("${REAL_PYTHON3}" -I -c 'import site; print(site.getuserbase())')"
  run env -i -u GA_DATA_ROOT PATH="${STUB_BIN}:${REAL_PYTHON3%/*}:/opt/homebrew/bin:/usr/bin:/bin" HOME="${HOME_DIR}" \
    HTTPS_PROXY=http://127.0.0.1:9 PGHOST="${SANDBOX}/no-pg-socket" PYTHONUSERBASE="${user_base}" ATRIUM_UPDATE_DB=off ATRIUM_UPDATE_STATE_DIR="${SANDBOX}/update-state" \
    bash -c 'cd "$2/stray"; eval "$3"' _ "${GA}" "${SANDBOX}" "${snippet}" </dev/null
  [[ ! -e "${SANDBOX}/imported" ]] \
    || fail_with "${name}: ran a file of the current directory: $(sort -u "${SANDBOX}/imported" | tr '\n' ' ')" || return 1
  [[ "${output}" == *"${ran}"* ]] || fail_with "${name}: the program did not run"
}

@test "hand-run programs: a module file in the current directory is not imported" {
  "${REAL_PYTHON3:-false}" -c 'import yaml' 2>/dev/null || skip "python3 with PyYAML absent"
  local row name="" snippet ran preflight_site
  plant_stray "${SANDBOX}/stray" json re yaml datetime pathlib statistics psycopg
  mkdir -p "${SANDBOX}/ga/agents" "${HOME_DIR}/.claude/skills/glass-atrium-ops-token-audit"
  printf -- '---\nname: dev-alpha\ntools: [Read]\n---\n' >"${SANDBOX}/ga/agents/dev-alpha.md"
  printf '{"version":"1.0.0","agents":{"dev-alpha":{"tools":["Read"]}}}\n' >"${SANDBOX}/ga/agent-registry.json"
  mkdir -p "${HOME_DIR}/.claude/agents" "${HOME_DIR}/.claude/rules/glass-atrium"
  cp "${SANDBOX}/ga/agents/dev-alpha.md" "${HOME_DIR}/.claude/agents/"
  printf '# Rule\n' >"${HOME_DIR}/.claude/rules/glass-atrium/rule.md"
  printf -- '---\nname: audit\n---\n' >"${HOME_DIR}/.claude/skills/glass-atrium-ops-token-audit/SKILL.md"
  cp "${GA}/skills/glass-atrium-ops-token-audit/thresholds.yaml" "${HOME_DIR}/.claude/skills/glass-atrium-ops-token-audit/"
  printf '#!/bin/sh\necho "alpha: https://alpha.example.test - Connected"\n' >"${STUB_BIN}/claude"
  chmod +x "${STUB_BIN}/claude"
  discard "${STUB_BIN}/python3"
  printf '{"dropped":["one"],"added_count":2}\n' >"${SANDBOX}/candidate.reset.json"
  printf '# Design\n' >"${SANDBOX}/DESIGN.md"
  # a user-site driver that answers one spend figure, so the cost read needs no database
  preflight_site="$(PYTHONUSERBASE="${SANDBOX}/preflight" "${REAL_PYTHON3}" -c 'import site; print(site.getusersitepackages())')"
  mkdir -p "${preflight_site}"
  cat >"${preflight_site}/psycopg.py" <<'PY'
from unittest.mock import MagicMock

connect = MagicMock()
cursor = connect.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
cursor.fetchone.return_value = (1.23,)
PY
  # the apply script's log and report reads, which its closed batch mode never reaches
  awk '/^(already_applied|extract_body_auto_patches|is_haiku_skip_override_set)[(][)] [{]/,/^}/' \
    "${GA}/autoagent/daemon-apply.sh" >"${SANDBOX}/apply-reads.sh"
  printf '{"status":"applied","pattern_label":"probe","target_file":"a.md","cycle_date":"","proposal_id":"1"}\n' >"${SANDBOX}/applied.jsonl"
  printf '{"patches":[{"classification":"body-auto","approval_tier":"auto","pre_verify_passed":true,"haiku_status":"ok","pattern_label":"probe"}]}\n' \
    >"${SANDBOX}/report.json"
  # name | words the program prints once it ran | snippet
  local rows=(
    'registry sync|synced=1|bash "$1/scripts/sync-registry-tools.sh" --check --root "$2/ga"'
    'context audit|Verdict:|bash "$1/scripts/audit-context.sh" --out audit.json'
    'mcp audit|Verdict (mcp|bash "$1/skills/glass-atrium-ops-token-audit/mcp-scan.sh" --out mcp.json'
    'design lint|DESIGN.md|bash "$1/skills/glass-atrium-design-md-lint/lint.sh" "$2/DESIGN.md"'
    'updater reset record|drops 1 EDITABLE-region line(s) (request r1), adds 2|source "$1/scripts/update.sh"; trap - ERR; update_record_sanctioned_reset "$2" agents/a.md "$2/DESIGN.md" "$2/candidate" r1'
    'cost preflight|cost_today=$1.23|PYTHONUSERBASE="$2/preflight" bash "$1/scripts/llm-preflight.sh" 10'
    'patch apply dry run|zero-eligible post-gate row recorded|AUTOAGENT_REPORTS_DIR="$2/reports" bash "$1/autoagent/daemon-apply.sh" --dry-run'
    'patch apply reads|"pattern_label": "probe"|source "$2/apply-reads.sh"; APPLIED_LOG="$2/applied.jsonl"; already_applied probe a.md "" 1 && extract_body_auto_patches "$2/report.json"'
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name ran snippet <<<"${row}"
    assert_stray_not_imported "${name}" "${ran}" "${snippet}" || return 1
  done
}

@test "hand-run programs: the installer's manifest parser does not import a module file in the current directory" {
  [[ -f "${GA}/install.sh" ]] || skip "install.sh absent (consumer install — repo-only bootstrap)"
  [[ -n "${REAL_PYTHON3}" ]] || skip "python3 absent"
  plant_stray "${SANDBOX}/stray" json re
  discard "${STUB_BIN}/python3"
  printf '{"version":"1.0.0"}\n' >"${SANDBOX}/manifest.json"
  # install.sh runs its main when sourced, so the one function is taken out of it
  awk '/^manifest_get[(][)]/ { p = 1 } p; p && /^}/ { exit }' "${GA}/install.sh" >"${SANDBOX}/manifest-get.sh"
  assert_stray_not_imported 'manifest parser' '1.0.0' \
    'source "$2/manifest-get.sh"; _ga_manifest_parser=python3; manifest_get version-or-empty "$2/manifest.json"'
}

# --- the step ------------------------------------------------------------------------------------

@test "step: builds the environment and installs the exact pins with its own pip" {
  can_build_env
  deps 'ga_python_env_install && ga_python_env_state && ga_python_bin'
  [[ "${status}" -eq 0 ]] || fail_with "the step failed"
  [[ "${lines[0]}" == "venv" && "${lines[1]}" == "${VENV}/bin/python3" ]] || fail_with "not running from the environment afterwards"
  grep -qxF "python3 -I -m venv --clear ${VENV}" "${CALLS}" || fail_with "the environment was not built with python3 -m venv"
  grep -qxF "envpy -I -m pip install --disable-pip-version-check --no-input ${PIN_ARGS}" "${CALLS}" \
    || fail_with "the pins were not installed with the environment's pip"
  [[ "$(tr '\n' ' ' <"${VENV}/versions")" == "${PINS} " ]] || fail_with "the environment does not hold the pins"
  # the build names its source before it fetches
  [[ "${stderr}" == *"Fetching the pinned python packages"*"PyPI"* ]] || fail_with "no fetch note"
}

@test "step: never --user, never --break-system-packages, never the machine's site packages" {
  can_build_env
  user_site_install
  deps ga_python_env_install
  [[ "${status}" -eq 0 ]] || fail_with "the step failed"
  run grep -E -- '--user|--break-system-packages|--system-site-packages' "${CALLS}"
  [[ "${status}" -ne 0 ]] || fail_with "a user-site or site-inheriting flag reached the environment path: ${output}"
  # and the plain python3's pip was never asked to install anything
  run grep -E '^python3 -m pip' "${CALLS}"
  [[ "${status}" -ne 0 ]] || fail_with "the plain python3's pip ran: ${output}"
}

@test "step: a caller's pip setting that turns --user on does not reach the environment's pip" {
  can_build_env
  run --separate-stderr env -i -u GA_DATA_ROOT PATH="${STUB_BIN}:/usr/bin:/bin" HOME="${HOME_DIR}" PIP_USER=1 \
    bash -c 'source "$1/lib/ga-deps.sh"; ga_python_env_install' _ "${GA}" </dev/null
  [[ "${status}" -eq 0 ]] || fail_with "the step failed"
  grep -qxF 'envpy sees PIP_USER=0' "${CALLS}" || fail_with "the environment's pip saw the caller's setting"
}

@test "step: a real environment built this way does not see the machine's or the user's packages" {
  [[ -n "${REAL_PYTHON3}" ]] && "${REAL_PYTHON3}" -c 'import venv' 2>/dev/null || skip "python3 has no venv module"
  "${REAL_PYTHON3}" -I -m venv --clear --without-pip "${VENV}"
  grep -qiE '^include-system-site-packages *= *false' "${VENV}/pyvenv.cfg"
  run "${VENV}/bin/python3" -I -c 'import site, sys; print(site.ENABLE_USER_SITE, sys.prefix != sys.base_prefix)'
  [[ "${output}" == "False True" ]] || fail_with "the environment reads a site outside itself"
}

@test "step: reads the real environment's installed versions and tells pins from other versions" {
  [[ -n "${REAL_PYTHON3}" ]] && "${REAL_PYTHON3}" -c 'import venv' 2>/dev/null || skip "python3 has no venv module"
  "${REAL_PYTHON3}" -I -m venv --clear --without-pip "${VENV}"
  local site pin info
  site="$("${VENV}/bin/python3" -I -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')"
  # what pip leaves behind for each pin: <name with - as _>-<version>.dist-info/METADATA
  for pin in ${PINS}; do
    info="${pin%%==*}"
    info="${site}/${info//-/_}-${pin##*==}.dist-info"
    mkdir -p "${info}"
    printf 'Metadata-Version: 2.1\nName: %s\nVersion: %s\n' "${pin%%==*}" "${pin##*==}" >"${info}/METADATA"
  done
  run --separate-stderr env -i -u GA_DATA_ROOT PATH="/usr/bin:/bin:${REAL_PYTHON3%/*}" HOME="${HOME_DIR}" \
    bash -c 'source "$1/lib/ga-deps.sh"; ga_python_venv_versions | tr "\n" " "; ga_python_env_state' _ "${GA}"
  [[ "${output}" == "${PINS} venv" ]] || fail_with "the pins were not read back from the environment"
  printf 'Metadata-Version: 2.1\nName: PyYAML\nVersion: 5.0\n' >"${site}/PyYAML-6.0.3.dist-info/METADATA"
  run --separate-stderr env -i -u GA_DATA_ROOT PATH="/usr/bin:/bin:${REAL_PYTHON3%/*}" HOME="${HOME_DIR}" \
    bash -c 'source "$1/lib/ga-deps.sh"; ga_python_env_state' _ "${GA}"
  [[ "${output}" == "venv-stale" ]] || fail_with "another version was not told apart"
}

# name | the state file that makes the first build fail
STEP_FAILURE_ROWS=(
  'python3 -m venv fails|venv_fails'
  'the first pip install fails|pip_fails'
  'the first install lands another version|pip_other'
)

@test "step: a first build that fails leaves no half-built environment, so the resolver names python3" {
  local row name flag
  for row in "${STEP_FAILURE_ROWS[@]}"; do
    IFS='|' read -r name flag <<<"${row}"
    discard "${STATE}/venv_fails"
    discard "${STATE}/pip_fails"
    discard "${STATE}/pip_other"
    can_build_env
    : >"${STATE}/${flag}"
    deps 'rc=0; ga_python_env_install || rc=$?; ga_python_bin; exit "${rc}"'
    [[ "${status}" -ne 0 ]] || fail_with "${name}: the step reported success"
    [[ ! -e "${VENV}" ]] || fail_with "${name}: a half-built environment was left behind"
    [[ "${output}" == "python3" ]] || fail_with "${name}: the resolver names ${output}"
    [[ "${flag}" != "pip_fails" || "${stderr}" == *"no prebuilt wheel for this python3"* ]] \
      || fail_with "${name}: the wheel-only rule was not named"
  done
}

@test "step: an existing environment is re-synced in place, not rebuilt" {
  can_build_env
  plant_env "${PINS/PyYAML==6.0.3/PyYAML==5.0}"
  deps 'ga_python_env_install && ga_python_env_state'
  [[ "${status}" -eq 0 && "${output}" == "venv" ]] || fail_with "the re-sync did not land the pins"
  run grep -F -- '-m venv' "${CALLS}"
  [[ "${status}" -ne 0 ]] || fail_with "a working environment was rebuilt"
}

@test "step: a re-sync that fails leaves the environment as it was" {
  can_build_env
  plant_env "${PINS/PyYAML==6.0.3/PyYAML==5.0}"
  : >"${STATE}/pip_fails"
  deps 'rc=0; ga_python_env_install || rc=$?; ga_python_env_state; exit "${rc}"'
  [[ "${status}" -ne 0 && "${output}" == "venv-stale" ]] || fail_with "expected a failed re-sync and the old environment"
  grep -qxF 'PyYAML==5.0' "${VENV}/versions" || fail_with "the old versions were not kept"
}

@test "step: an environment whose pip no longer runs is rebuilt" {
  can_build_env
  plant_env
  discard "${VENV}/pip_ok"
  deps 'ga_python_env_install && ga_python_env_state'
  [[ "${status}" -eq 0 && "${output}" == "venv" ]] || fail_with "the rebuild did not land the pins"
  grep -qxF "python3 -I -m venv --clear ${VENV}" "${CALLS}" || fail_with "the environment was not rebuilt"
}

@test "fallback: a python3 that cannot build an environment gets no build attempt and the user-site line" {
  user_site_install
  discard "${STATE}/user_psycopg"
  deps 'rc=0; ga_python_env_install || rc=$?; printf "token=[%s]\n" "$(ga_cmd_python_env)"; ga_label_python_env; exit "${rc}"'
  [[ "${status}" -eq 1 ]] || fail_with "the worker must refuse"
  [[ "${stderr}" == *"cannot build a virtual environment"* ]] || fail_with "the reason was not said"
  [[ "${lines[0]}" == "token=[]" ]] || fail_with "a build step was offered"
  [[ "${lines[1]}" == "python3 -m pip install --user --require-hashes psycopg==3.3.4" ]] || fail_with "the consent line is not the hashed --user line"
  run grep -F -- '-m venv' "${CALLS}"
  [[ "${status}" -ne 0 ]] || fail_with "a build was attempted"
  [[ ! -e "${VENV}" ]] || fail_with "condition not met: ${BATS_TEST_DESCRIPTION}"
}

@test "fallback: the user-site install hands pip the hashed file of each pin that does not import, and no other" {
  user_site_install
  discard "${STATE}/user_psycopg"
  discard "${STATE}/user_yaml"
  deps 'printf "token=[%s]\n" "$(ga_cmd_python_libs_user)"; ga_python_libs_user_install'
  [[ "${status}" -eq 0 ]] || fail_with "the install failed"
  [[ "${lines[0]}" == "token=[ga_python_libs_user_install]" ]] || fail_with "the step's command is not the worker"
  grep -qxF "python3 -m pip install --user --require-hashes --only-binary=:all: -r ${PIN_DIR}/psycopg.txt -r ${PIN_DIR}/PyYAML.txt" "${CALLS}" \
    || fail_with "pip was not given the two missing pins' hashed files"
  run grep -cE '^python3 -m pip ' "${CALLS}"
  [[ "${output}" == "1" ]] || fail_with "pip ran ${output} times"
}

@test "fallback: the retry after an externally-managed refusal installs the same hashed files into the user site" {
  user_site_install
  discard "${STATE}/user_psycopg2"
  deps 'printf "token=[%s]\n" "$(ga_cmd_python_libs_break_system)"; ga_python_libs_break_system_install'
  [[ "${status}" -eq 0 ]] || fail_with "the install failed"
  [[ "${lines[0]}" == "token=[ga_python_libs_break_system_install]" ]] || fail_with "the retry's command is not the worker"
  grep -qxF "python3 -m pip install --user --break-system-packages --require-hashes --only-binary=:all: -r ${PIN_DIR}/psycopg2-binary.txt" "${CALLS}" \
    || fail_with "the retry did not install the missing pin's hashed file into the user site"
}

@test "fallback: with every module importing there is no command and the workers run no pip" {
  user_site_install
  deps 'printf "[%s][%s]\n" "$(ga_cmd_python_libs_user)" "$(ga_cmd_python_libs_break_system)"; ga_python_libs_user_install && ga_python_libs_break_system_install'
  [[ "${status}" -eq 0 && "${lines[0]}" == "[][]" ]] || fail_with "a command was offered for a finished step"
  run grep -E '^python3 -m pip ' "${CALLS}"
  [[ "${status}" -ne 0 ]] || fail_with "pip ran with nothing missing: ${output}"
}

@test "fallback: a failing pip is the worker's failure, and the wheel-only rule is named as a reason" {
  user_site_install
  discard "${STATE}/user_psycopg"
  : >"${STATE}/user_pip_fails"
  deps ga_python_libs_user_install
  [[ "${status}" -eq 1 ]] || fail_with "pip failed and the worker did not"
  [[ "${stderr}" == *"no prebuilt wheel for this python3"* ]] || fail_with "the wheel-only rule was not named"
}

@test "hashed files: an install root whose path holds a space reaches pip as whole arguments" {
  user_site_install
  discard "${STATE}/user_psycopg"
  mkdir -p "${SANDBOX}/an install/lib"
  cp -R "${PIN_DIR}" "${SANDBOX}/an install/lib/python-pins"
  deps 'GA_PYTHON_PIN_DIR="$HOME/../an install/lib/python-pins"; ga_python_libs_user_install'
  [[ "${status}" -eq 0 ]] || fail_with "the install failed"
  # -m pip install --user --require-hashes --only-binary=:all: -r FILE
  grep -qxF 'python3 pip argc=8' "${CALLS}" || fail_with "the file's path was split on its space"
}

@test "hashed files: a pin with no file stops the step before anything is built or installed" {
  can_build_env
  mkdir -p "${SANDBOX}/pins"
  cp "${PIN_DIR}/psycopg.txt" "${PIN_DIR}/PyYAML.txt" "${SANDBOX}/pins/"
  deps 'GA_PYTHON_PIN_DIR="$HOME/../pins"; ga_python_env_install'
  [[ "${status}" -eq 1 ]] || fail_with "the step went on without a hashed file"
  [[ "${stderr}" == *"no hashed requirements file for psycopg2-binary=="* ]] || fail_with "the missing file was not named"
  run grep -E -- '-m venv|-m pip install' "${CALLS}"
  [[ "${status}" -ne 0 ]] || fail_with "something was built or installed: ${output}"
  [[ ! -e "${VENV}" ]] || fail_with "an environment was left behind"
  # and the user-site fallback stops the same way: no install without hashes
  : >"${CALLS}"
  deps 'GA_PYTHON_PIN_DIR="$HOME/../pins"; ga_python_libs_user_install'
  [[ "${status}" -eq 1 ]] || fail_with "the fallback went on without a hashed file"
  run grep -E '^python3 -m pip ' "${CALLS}"
  [[ "${status}" -ne 0 ]] || fail_with "the fallback's pip ran: ${output}"
}

@test "hashed files: a file that names another version than the pin is refused" {
  can_build_env
  mkdir -p "${SANDBOX}/pins"
  cp "${PIN_DIR}"/*.txt "${SANDBOX}/pins/"
  sed 's/^psycopg==[^ ]*/psycopg==0.0.1/' "${PIN_DIR}/psycopg.txt" >"${SANDBOX}/pins/psycopg.txt"
  deps 'GA_PYTHON_PIN_DIR="$HOME/../pins"; ga_python_env_install'
  [[ "${status}" -eq 1 ]] || fail_with "a file for another version was used"
  [[ "${stderr}" == *"does not name psycopg=="* ]] || fail_with "the stale file was not named"
  run grep -E -- '-m venv|-m pip install' "${CALLS}"
  [[ "${status}" -ne 0 ]] || fail_with "something was built or installed: ${output}"
}

@test "consent line: names the environment and every pin where one can be built, nothing when the step is done" {
  can_build_env
  deps 'printf "token=[%s]\n" "$(ga_cmd_python_env)"; ga_label_python_env'
  [[ "${lines[0]}" == "token=[ga_python_env_install]" ]] || fail_with "no build step"
  [[ "${lines[1]}" == "python3 -m venv ${VENV}, then its pip install --require-hashes ${PINS}" ]] || fail_with "unexpected consent line"
  plant_env
  deps ga_label_python_env
  [[ -z "${output}" ]] || fail_with "a finished step still asks for consent"
}

# --- doctor --------------------------------------------------------------------------------------

# doctor_row — the doctor's python row: ${stderr} is the row (bats drops its leading indent),
# ${output} its warning count.
doctor_row() { engine _doctor_report_python_env; }

@test "doctor: an environment holding the pins is ok, with the interpreter and every version named" {
  plant_env
  doctor_row
  [[ "${status}" -eq 0 && "${output}" == "0" ]] || fail_with "expected no warning"
  [[ "${stderr}" == *"ok   : python packages — pinned environment ${VENV}/bin/python3 holds every pin: psycopg 3.3.4, psycopg2-binary 2.9.12, PyYAML 6.0.3"* ]] \
    || fail_with "unexpected row"
}

@test "doctor: an environment at another version is a counted warning naming the version and its pin" {
  plant_env "${PINS/PyYAML==6.0.3/PyYAML==5.0}"
  doctor_row
  [[ "${output}" == "1" ]] || fail_with "expected one warning"
  [[ "${stderr}" == *"warn : python environment ${VENV} differs from the pins"*"psycopg 3.3.4"*"PyYAML 5.0 (pin 6.0.3)"* ]] \
    || fail_with "unexpected row"
  plant_env "${PINS/ PyYAML==6.0.3/}"
  doctor_row
  [[ "${output}" == "1" && "${stderr}" == *"PyYAML not installed (pin 6.0.3)"* ]] || fail_with "a missing package was not named"
}

@test "doctor: an environment with no interpreter that runs is a counted warning that says python3 is in use" {
  mkdir -p "${VENV}"
  doctor_row
  [[ "${output}" == "1" ]] || fail_with "expected one warning"
  [[ "${stderr}" == *"warn : python environment ${VENV} has no interpreter that runs"*"running 'python3' instead"* ]] \
    || fail_with "unexpected row"
}

@test "doctor: a user-site install is a note with its own versions and the way to build the environment" {
  user_site_install
  can_build_env
  doctor_row
  [[ "${output}" == "0" ]] || fail_with "a note must not count"
  [[ "${stderr}" == *"note : python packages — no pinned environment; running 'python3'"*"psycopg 3.2.0 (pin 3.3.4)"*"PyYAML 6.0.1 (pin 6.0.3)"*"bootstrap"* ]] \
    || fail_with "unexpected row"
}

@test "doctor: a user-site install on a python3 that cannot build an environment says the fallback is in use" {
  user_site_install
  doctor_row
  [[ "${output}" == "0" ]] || fail_with "a note must not count"
  [[ "${stderr}" == *"note : python packages — no pinned environment, and this python3 cannot build one"*"from the user site"* ]] \
    || fail_with "unexpected row"
}

@test "doctor: no environment and a module that does not import is a note naming the install step" {
  doctor_row
  [[ "${output}" == "0" && "${stderr}" == *"note : python packages — no pinned environment, and 'python3' cannot import every package"* ]] \
    || fail_with "unexpected row"
}

# full_doctor — the whole doctor run over the sandbox home: ${output} carries its summary line.
full_doctor() {
  mkdir -p "${SANDBOX}/ga/agents" "${SANDBOX}/target"
  printf '{"version":"1.0.1","files":[],"hashes":{}}\n' >"${SANDBOX}/manifest.json"
  printf '{"version":"1.0.0","agents":{}}\n' >"${SANDBOX}/ga/agent-registry.json"
  run env PATH="${STUB_BIN}:${PATH}" HOME="${HOME_DIR}" GA_DATA_ROOT="${HOME_DIR}/.glass-atrium" \
    GA_LIB_DIR="${GA}/scripts/lib" GA_TARGET_HOME="${SANDBOX}/target" GA_MANIFEST="${SANDBOX}/manifest.json" \
    GA_GENERATE_MANIFEST="${SANDBOX}/no-such-manifest-gen" \
    ATRIUM_UPDATE_STATE_DIR="${SANDBOX}/update-state" ATRIUM_MONITOR_PORT=9 GA_SKIP_DB_SETUP=1 \
    bash -c '
      set -Eeuo pipefail
      source "$1/lib/ga-core.sh"
      source "$1/lib/ga-deps.sh"
      source "$1/test/lib/remote-run-stub.bash"
      ga_init_env "$2"
      run_doctor
    ' _ "${GA}" "${SANDBOX}/ga" </dev/null
}

@test "doctor: the row's warning is part of the run's total and of the PASS breakdown" {
  local healthy differing
  plant_env
  full_doctor
  healthy="$(doctor_warning_total "${output}")" || fail_with "no PASS line with every pin held"
  [[ "${output}" == *"+ 0 python-env — see above"* ]] || fail_with "the breakdown does not end on the row's count, 0 with every pin held"
  plant_env "${PINS/PyYAML==6.0.3/PyYAML==5.0}"
  full_doctor
  differing="$(doctor_warning_total "${output}")" || fail_with "no PASS line with a differing pin"
  [[ "${differing}" -eq $((healthy + 1)) ]] || fail_with "the total moved from ${healthy} to ${differing}, expected one more"
  [[ "${output}" == *"+ 1 python-env — see above"* ]] || fail_with "the breakdown does not carry the row's one warning"
}

# --- uninstall -----------------------------------------------------------------------------------

@test "uninstall: removes the environment and nothing beside it" {
  plant_env
  mkdir -p "${HOME_DIR}/.glass-atrium/data"
  : >"${HOME_DIR}/.glass-atrium/data/keep"
  engine remove_python_venv
  [[ "${status}" -eq 0 ]] || fail_with "the step failed"
  [[ ! -e "${VENV}" ]] || fail_with "the environment is still there"
  [[ -f "${HOME_DIR}/.glass-atrium/data/keep" ]] || fail_with "a sibling was removed"
  [[ "${stderr}" == *"removed the python environment (${VENV})"* ]] || fail_with "no log line"
}

@test "uninstall: a dry run only previews, and no environment is a quiet no-op" {
  plant_env
  EBATS_DRY=true engine remove_python_venv
  [[ "${status}" -eq 0 && -x "${VENV}/bin/python3" ]] || fail_with "a dry run deleted the environment"
  [[ "${stderr}" == *"dry-run: would delete the python environment"* ]] || fail_with "no preview line"
  discard "${VENV}"
  engine remove_python_venv
  [[ "${status}" -eq 0 && "${stderr}" == *"no python environment to remove"* ]] || fail_with "expected a quiet no-op"
}

# --- update --------------------------------------------------------------------------------------

# update_step — update_sync_python_env against this checkout's libraries and the sandbox HOME.
update_step() {
  run env -i -u GA_DATA_ROOT PATH="${STUB_BIN}:/usr/bin:/bin" HOME="${HOME_DIR}" GA_ROOT="${GA}" \
    GA_PKG_MANAGER=brew ATRIUM_UPDATE_DB=off \
    bash -c 'source "$1/scripts/update.sh"; trap - ERR; update_sync_python_env' _ "${GA}" </dev/null
}

@test "update: an install with no environment is left as it is — nothing probed, nothing built" {
  user_site_install
  can_build_env
  update_step
  [[ "${status}" -eq 0 ]] || fail_with "the step failed"
  [[ ! -e "${VENV}" ]] || fail_with "update built an environment nobody consented to"
  [[ ! -s "${CALLS}" ]] || fail_with "python3 was started for an install with no environment"
}

@test "update: an environment already at the pins is not touched" {
  can_build_env
  plant_env
  update_step
  [[ "${status}" -eq 0 ]] || fail_with "the step failed"
  run grep -F -- 'pip install' "${CALLS}"
  [[ "${status}" -ne 0 ]] || fail_with "pip ran for an environment at the pins"
}

@test "update: an environment at the previous release's versions is re-synced to the pins" {
  can_build_env
  plant_env "${PINS/psycopg==3.3.4/psycopg==3.2.0}"
  update_step
  [[ "${status}" -eq 0 ]] || fail_with "the step failed"
  grep -qxF "envpy -I -m pip install --disable-pip-version-check --no-input ${PIN_ARGS}" "${CALLS}" || fail_with "the pins were not installed"
  grep -qxF 'psycopg==3.3.4' "${VENV}/versions" || fail_with "the environment does not hold the new pin"
  [[ "${output}" == *"python environment: re-synced to the release's pins"* ]] || fail_with "no result line"
}

@test "update: a re-sync that fails is reported with its remedy and never fails the update" {
  can_build_env
  plant_env "${PINS/psycopg==3.3.4/psycopg==3.2.0}"
  : >"${STATE}/pip_fails"
  update_step
  [[ "${status}" -eq 0 ]] || fail_with "a failed re-sync failed the update"
  [[ "${output}" == *"python environment: WARN — the re-sync did not complete"*"glass-atrium bootstrap"* ]] || fail_with "no remedy line"
  grep -qxF 'psycopg==3.2.0' "${VENV}/versions" || fail_with "the old versions were not kept"
}

# recorded_update — update_run with every step it calls replaced by a recorder: ${STEPS} holds the
# step names in the order the run reached them. One changed file is reported, so the apply path runs.
recorded_update() {
  STEPS="${SANDBOX}/update-steps.log"
  : >"${STEPS}"
  run env -i PATH="/usr/bin:/bin" HOME="${HOME_DIR}" GA_DATA_ROOT="${HOME_DIR}/.glass-atrium" \
    ATRIUM_UPDATE_DB=off \
    bash -c '
      set -Eeuo pipefail
      source "$1/scripts/update.sh"
      # the libraries update_main loads before it reaches update_run
      for lib in atrium-config apply-lock apply-spine; do source "$1/scripts/lib/${lib}.sh"; done
      trap - ERR EXIT
      # names update_run does not use for its own locals
      recorded_steps="$2" recorded_root="$3" recorded_sandbox="$4"
      while IFS=" " read -r _ _ fn; do
        case "${fn}" in
          update_run) continue ;;
          update_* | spine_* | apply_lock_*) eval "${fn}() { printf \"%s\\n\" ${fn} >>\"\${recorded_steps}\"; }" ;;
        esac
      done < <(declare -F)
      update_ga_root() { printf "%s\n" "${recorded_root}"; }
      # the work folder: macOS mktemp -t ignores TMPDIR, so its place is named here
      mktemp() { command mktemp -d "${recorded_sandbox}/glass-atrium-update.XXXXXX"; }
      spine_find_changed_files() { printf "%s\n" "hooks/changed.sh"; }
      update_die() { printf "update_die: %s\n" "$*" >&2; exit 1; }
      update_run
    ' _ "${GA}" "${STEPS}" "${SANDBOX}/install-root" "${SANDBOX}" </dev/null
}

# step_position NAME — the 1-based place of the first NAME in the recorded run; fails when it never ran.
step_position() {
  local at
  at="$(grep -nx -- "$1" "${STEPS}" | head -n 1 | cut -d: -f1)"
  [[ -n "${at}" ]] || return 1
  printf '%s' "${at}"
}

@test "update: the re-sync runs after the files are applied and before the daemons restart" {
  local applied resync restarted
  mkdir -p "${SANDBOX}/install-root"
  recorded_update
  [[ "${status}" -eq 0 ]] || fail_with "the recorded run stopped"
  applied="$(step_position update_commit_callback)" || fail_with "the file apply never ran"
  resync="$(step_position update_sync_python_env)" || fail_with "the re-sync never ran"
  restarted="$(step_position update_finalize_success)" || fail_with "the restart step never ran"
  ((applied < resync && resync < restarted)) \
    || fail_with "apply at ${applied}, re-sync at ${resync}, restart at ${restarted}: $(tr '\n' ' ' <"${STEPS}")"
  compgen -G "${SANDBOX}/glass-atrium-update.*" >/dev/null || fail_with "the work folder was made outside the sandbox"
}
