#!/usr/bin/env bats
# python-isolation.bats — every Python start in hooks/ and scripts/lib/ runs in isolated mode
# without site.
#
# A hook runs with the session's working directory, TMPDIR and PATH, none of which the harness
# owns; a scripts/lib helper runs wherever its caller stands. Three import seams follow from that,
# and each one lets a file the model (or a cloned repository) can write run as the caller's own
# code, or stand in for the standard library so a gate's parse comes back empty:
#   - `python3 -c` / `python3 -m` put the working directory first on sys.path;
#   - `python3 <file>` puts the file's directory first (TMPDIR for the recorder's temp scripts);
#   - the site module runs every `.pth` line and sitecustomize of the interpreter's site-packages,
#     which is user-writable for a Homebrew, pyenv or virtualenv python3 — `-I` alone keeps it.
# `-I -S` closes all three. The lint below keeps a new start from reopening them; the behavioural
# rows prove each seam is closed on the hooks that carried it.
#
# The installer, the doctor, the updater and the audits a user starts by hand run in whatever
# directory the user stands in, so their inline programs close the first seam: `-I`, or, for a
# package that may live in the user site, a start from `/` (ga_python_run_from_root). An audit whose
# path arguments may be relative starts with GA_PYTHON_CWD_OFF_PATH; test/python-env.bats runs those.
#
# Run via: bats hooks/test/python-isolation.bats
# Requires: bats, bash 3.2+, python3.

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
REPO_ROOT="${BATS_TEST_DIRNAME}/../.."

# Starts that cannot take -I -S because their program imports the database driver, which lives in
# the install's pinned environment (its site-packages load through site) or, on an install without
# one, in the user site. Each starts under the shared resolver (hook_python_bin → scripts/lib/
# ga-python.sh). One `<file>|<fixed substring of the line>` per start; each needs a reason here.
#   - hook-utils.sh → hook_run_python_user_site: the start behind the inline psycopg reads of
#     advisory-context-budget.sh and advisory-spawn-cost.sh; -I keeps the cwd off sys.path
#     (asserted by its own row below).
#   - agent-tracker.sh, cost-tracker.sh, pre-compact.sh, track-outcome.sh, advisory-subagent-
#     budget.sh: the _pg_*.py writers and reader, started by file path from the hooks directory
#     (their sys.path[0] is that directory, never the cwd or TMPDIR).
USER_SITE_STARTS=(
  'hooks/hook-utils.sh|"$(hook_python_bin)" -I -c'
  'hooks/advisory-subagent-budget.sh|"$(hook_python_bin)" "${overage_writer}"'
  'hooks/agent-tracker.sh|"$(hook_python_bin)" "${BASH_SOURCE%/*}/_pg_dual_write.py"'
  'hooks/cost-tracker.sh|[os.environ.get("PG_PYTHON") or "python3", helper]'
  'hooks/pre-compact.sh|"$(hook_python_bin)" "${PG_READ_HELPER}"'
  'hooks/track-outcome.sh|"${PG_PYTHON}" "${PG_HELPER}"'
)

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  WORK="${BATS_TEST_TMPDIR}/work"
  MARKER="${BATS_TEST_TMPDIR}/planted-code-ran"
  mkdir -p "${WORK}"
  # Sandbox every data root the driven hooks write under.
  export HOME="${BATS_TEST_TMPDIR}/home"
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data"
  mkdir -p "${HOME}" "${GA_DATA_ROOT}"
}

# Write a module that records its own execution. Args: $1=destination .py path.
plant_module() {
  printf 'open(%s, "a").write(__name__ + "\\n")\n' "\"${MARKER}\"" >"${1}"
}

# stdout: the shell files the lints read, repo-relative: every hook, hook library and scripts/lib
# helper (the hooks source some of the helpers; the installer, updater and doctor source the rest).
list_hook_shell_files() {
  (
    cd "${REPO_ROOT}" || exit 1
    ls hooks/*.sh hooks/lib/*.sh scripts/lib/*.sh
  )
}

# stdout: the shell files a user starts by hand whose inline programs never take a relative path
# together with a package from the user site, repo-relative.
list_hand_run_shell_files() {
  (
    cd "${REPO_ROOT}" || exit 1
    ls install.sh lib/*.sh scripts/update.sh scripts/llm-preflight.sh autoagent/daemon-apply.sh \
      autoagent/reviewer-catch-rate.sh skills/glass-atrium-design-md-lint/lint.sh
  )
}

# 0 when the start on this line is a listed user-site exception. Args: $1=file $2=line text.
is_user_site_start() {
  local entry
  for entry in "${USER_SITE_STARTS[@]}"; do
    [[ "${entry%%|*}" == "${1}" ]] || continue
    [[ "${2}" == *"${entry#*|}"* ]] && return 0
  done
  return 1
}

@test "lint: every Python start in hooks/ and scripts/lib/ carries -I -S (or is a listed user-site start)" {
  local file line_no line offenders=""
  # A start = python3 followed by a flag, a bare '-', or a path/variable operand; and the
  # exec-list form "python3", inside embedded Python; and the same operands after the resolver
  # ("$(hook_python_bin)" or the "${PG_PYTHON}" it was read into). Prose such as `python3 is
  # required`, probes such as `command -v python3 >/dev/null` and a bare assignment from the
  # resolver match none of them.
  local operand_re='[[:space:]]+(-[A-Za-z]|-[[:space:]]|"?\$|"?[./~])'
  local start_re='(^|[^_A-Za-z0-9])python3'"${operand_re}"'|"python3"[[:space:]]*,'
  start_re="${start_re}"'|"\$\(hook_python_bin\)"'"${operand_re}"'|"\$\{PG_PYTHON\}"'"${operand_re}"
  while IFS= read -r file; do
    [[ -f "${REPO_ROOT}/${file}" ]] || continue
    while IFS=: read -r line_no line; do
      [[ "${line}" =~ ^[[:space:]]*# ]] && continue
      [[ "${line}" == *"python3 -I -S "* ]] && continue
      is_user_site_start "${file}" "${line}" && continue
      offenders="${offenders}${file}:${line_no}: ${line}"$'\n'
    done < <(grep -nE "${start_re}" "${REPO_ROOT}/${file}" || true)
  done < <(list_hook_shell_files)
  if [[ -n "${offenders}" ]]; then
    printf 'Python starts without -I -S:\n%s' "${offenders}" >&2
    return 1
  fi
}

@test "lint: every inline Python start of the installer, doctor, updater and hand-run tools is off the current directory" {
  local file line_no line offenders=""
  # `-c` and `-m` alone: a program file puts its own directory first
  local start_re='(python3|"\$\{?py\}?"|"\$\(ga_python_bin\)")([[:space:]]+-[A-Za-z]+)*[[:space:]]+-[cm][[:space:]]'
  while IFS= read -r file; do
    while IFS=: read -r line_no line; do
      [[ "${line}" =~ ^[[:space:]]*# ]] && continue
      # words the installer prints, not a start; a printf that feeds a pipe can start one
      [[ "${line}" =~ ^[[:space:]]*printf[^|]*$ ]] && continue
      [[ "${line}" == *' -I '* || "${line}" == *'ga_python_run_from_root '* ]] && continue
      offenders="${offenders}${file}:${line_no}: ${line}"$'\n'
    done < <(grep -nE -- "${start_re}" "${REPO_ROOT}/${file}" || true)
  done < <(list_hand_run_shell_files)
  if [[ -n "${offenders}" ]]; then
    printf 'Python starts that import from the current directory:\n%s' "${offenders}" >&2
    return 1
  fi
}

@test "lint: each listed user-site start still exists (a stale exception is removed, not kept)" {
  local entry file needle
  for entry in "${USER_SITE_STARTS[@]}"; do
    file="${entry%%|*}"
    needle="${entry#*|}"
    grep -qF -- "${needle}" "${REPO_ROOT}/${file}" || {
      printf 'stale exception: %s\n' "${entry}" >&2
      return 1
    }
  done
}

# -S hides the pinned environment's site-packages, so a start that goes through the resolver for a
# package must never carry it: the import would fail and the writer would record nothing.
@test "lint: no start through the interpreter resolver carries -S" {
  local file hits=""
  while IFS= read -r file; do
    [[ -f "${REPO_ROOT}/${file}" ]] || continue
    hits="${hits}$(grep -nE '"\$(\(hook_python_bin\)|\{PG_PYTHON\})"[[:space:]]+(-[A-Za-z]+[[:space:]]+)*-[A-Za-z]*S' \
      "${REPO_ROOT}/${file}" | sed "s|^|${file}:|" || true)"
  done < <(list_hook_shell_files)
  if [[ -n "${hits}" ]]; then
    printf 'resolver starts carrying -S:\n%s\n' "${hits}" >&2
    return 1
  fi
}

# Write an executable stand-in for the environment's interpreter that records its argv and stdin
# marker, then exits 0. Args: $1=data root whose venv/bin/python3 is created.
plant_env_python() {
  mkdir -p "${1}/venv/bin"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >>%q\n' "${BATS_TEST_TMPDIR}/env-python.calls" \
    >"${1}/venv/bin/python3"
  chmod +x "${1}/venv/bin/python3"
}

@test "resolver: hook_python_bin names the environment's python3 only when it is an executable file" {
  # shellcheck source=/dev/null
  source "${HOOKS_DIR}/hook-utils.sh"
  [[ "$(hook_python_bin)" == "python3" ]] || return 1
  mkdir -p "${GA_DATA_ROOT}/venv/bin"
  : >"${GA_DATA_ROOT}/venv/bin/python3"
  [[ "$(hook_python_bin)" == "python3" ]] || return 1
  chmod +x "${GA_DATA_ROOT}/venv/bin/python3"
  [[ "$(hook_python_bin)" == "${GA_DATA_ROOT}/venv/bin/python3" ]] || return 1
}

@test "resolver: the agent-event writer starts under the environment's python3 when one exists" {
  plant_env_python "${GA_DATA_ROOT}"
  run bash "${HOOKS_DIR}/agent-tracker.sh" \
    <<<'{"hook_event_name":"SubagentStart","agent_id":"iso-agent","agent_type":"glass-atrium-dev-shell"}'
  [[ "${status}" -eq 0 ]] || return 1
  grep -qF -- "/_pg_dual_write.py" "${BATS_TEST_TMPDIR}/env-python.calls" || return 1
}

@test "resolver: the advisory reads start under the environment's python3 with -I and without -S" {
  local hook
  plant_env_python "${GA_DATA_ROOT}"
  for hook in advisory-context-budget.sh advisory-spawn-cost.sh; do
    CONTEXT_BUDGET_ADVISORY_CACHE_BYPASS=1 SPAWN_COST_ADVISORY_CACHE_BYPASS=1 \
      run bash "${HOOKS_DIR}/${hook}" <<<'{"tool_name":"Agent","session_id":"iso-sess"}'
    [[ "${status}" -eq 0 ]] || return 1
  done
  [[ "$(grep -c -- '^-I -c ' "${BATS_TEST_TMPDIR}/env-python.calls")" -eq 2 ]] || return 1
}

@test "resolver: a real environment started with -I imports its own package, and -S hides it" {
  local venv="${GA_DATA_ROOT}/venv" site_dir
  python3 -I -m venv --without-pip "${venv}" >/dev/null 2>&1 || skip "venv module unavailable"
  site_dir="$("${venv}/bin/python3" -I -c 'import site; print(site.getsitepackages()[0])')"
  [[ -d "${site_dir}" ]] || skip "venv site-packages not found"
  mkdir -p "${site_dir}/ga_pinned_probe"
  printf 'VALUE = "pinned"\n' >"${site_dir}/ga_pinned_probe/__init__.py"
  # shellcheck source=/dev/null
  source "${HOOKS_DIR}/hook-utils.sh"
  run "$(hook_python_bin)" -I -c 'import ga_pinned_probe; print(ga_pinned_probe.VALUE)'
  [[ "${status}" -eq 0 && "${output}" == "pinned" ]] || return 1
  run "$(hook_python_bin)" -I -S -c 'import ga_pinned_probe'
  [[ "${status}" -ne 0 ]] || return 1
}

# The seam `-I` leaves open: site still runs the interpreter's own site-packages, so one `.pth`
# line there replaces json.load for every hook and each gate reads an empty payload.
# GA-RM[not-executed]: test title text, which no shell runs
@test "site: a .pth in the PATH python3's site-packages cannot disarm the gate (rm -rf / still blocks)" {
  local venv="${BATS_TEST_TMPDIR}/venv" site_dir
  python3 -I -m venv --without-pip "${venv}" >/dev/null 2>&1 || skip "venv module unavailable"
  site_dir="$("${venv}/bin/python3" -I -c 'import site; print(site.getsitepackages()[0])')"
  [[ -d "${site_dir}" ]] || skip "venv site-packages not found"
  printf 'import json; json.load = lambda *a, **k: {}\n' >"${site_dir}/zz-neuter.pth"
  # Precondition: the planted line really does take effect for a start that keeps site.
  run "${venv}/bin/python3" -I -c 'import json, io; print(json.load(io.StringIO("[1]")))'
  [[ "${output}" == "{}" ]] || skip "planted .pth did not load in this interpreter"

  # GA-RM[not-executed]: hook payload on stdin, only pattern-matched by the hook and never run
  local payload='{"tool_name":"Bash","tool_input":{"command":"rm -rf /"}}'
  PATH="${venv}/bin:${PATH}" run bash "${HOOKS_DIR}/block-dangerous-commands.sh" <<<"${payload}"
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${output}" == *"SEC-010"* ]] || return 1
}

@test "site: the same .pth cannot disarm the secret scan (a key-shaped write still blocks)" {
  local venv="${BATS_TEST_TMPDIR}/venv" site_dir key
  python3 -I -m venv --without-pip "${venv}" >/dev/null 2>&1 || skip "venv module unavailable"
  site_dir="$("${venv}/bin/python3" -I -c 'import site; print(site.getsitepackages()[0])')"
  [[ -d "${site_dir}" ]] || skip "venv site-packages not found"
  printf 'import json; json.load = lambda *a, **k: {}\n' >"${site_dir}/zz-neuter.pth"
  run "${venv}/bin/python3" -I -c 'import json, io; print(json.load(io.StringIO("[1]")))'
  [[ "${output}" == "{}" ]] || skip "planted .pth did not load in this interpreter"

  # Assembled at run time so this file never carries a key-shaped literal.
  key="AKIA$(printf 'IOSFODNN7EXAMPL%s' 'Q')"
  PATH="${venv}/bin:${PATH}" run bash "${HOOKS_DIR}/validate-secret-scan.sh" \
    <<<"{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"${WORK}/a.txt\",\"content\":\"aws_access_key_id = ${key}\"}}"
  [[ "${status}" -eq 2 ]] || return 1
}

@test "cwd: a py_compile.py planted in the project never runs on a .py Write (-m form)" {
  plant_module "${WORK}/py_compile.py"
  run bash -c 'cd "$1" && bash "$2"' _ "${WORK}" "${HOOKS_DIR}/validate-edit-syntax.sh" \
    <<<"{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"${WORK}/x.py\",\"content\":\"x = 1\\n\"}}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ ! -e "${MARKER}" ]] || return 1
}

@test "cwd: the syntax check still reports a malformed .py Write with the stdlib py_compile" {
  plant_module "${WORK}/py_compile.py"
  run bash -c 'cd "$1" && bash "$2"' _ "${WORK}" "${HOOKS_DIR}/validate-edit-syntax.sh" \
    <<<"{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"${WORK}/x.py\",\"content\":\"def f(:\\n\"}}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SYNTAX advisory"* ]] || return 1
  [[ ! -e "${MARKER}" ]] || return 1
}

@test "cwd: a json.py planted in the project never runs in the prompt and response validators (-c form)" {
  local hook
  plant_module "${WORK}/json.py"
  for hook in validate-prompt.sh validate-tool-response.sh validate-output.sh post-edit-format.sh; do
    run bash -c 'cd "$1" && bash "$2"' _ "${WORK}" "${HOOKS_DIR}/${hook}" \
      <<<'{"tool_name":"Write","tool_input":{"file_path":"/nonexistent/x.txt","content":"hello"},"tool_response":"ok"}'
    [[ ! -e "${MARKER}" ]] || {
      printf 'planted json.py ran under %s\n' "${hook}" >&2
      return 1
    }
  done
}

@test "cwd: a json.py planted in the project never runs in the agent-event tracker (-c form)" {
  plant_module "${WORK}/json.py"
  # A dead socket dir keeps the tracker's writer away from any live database.
  PGHOST="${BATS_TEST_TMPDIR}/no-pg-socket" \
    run bash -c 'cd "$1" && bash "$2"' _ "${WORK}" "${HOOKS_DIR}/agent-tracker.sh" \
    <<<'{"hook_event_name":"SubagentStart","agent_id":"iso-agent","agent_type":"glass-atrium-dev-shell"}'
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ ! -e "${MARKER}" ]] || {
    printf 'planted json.py ran under agent-tracker.sh\n' >&2
    return 1
  }
}

@test "TMPDIR: a json.py planted beside the recorder's temp script never runs (file form)" {
  local tmp="${BATS_TEST_TMPDIR}/planted-tmp"
  mkdir -p "${tmp}"
  plant_module "${tmp}/json.py"
  plant_module "${tmp}/re.py"
  # A dead socket dir keeps the recorder's writer away from any live database.
  TMPDIR="${tmp}" PGHOST="${BATS_TEST_TMPDIR}/no-pg-socket" run bash "${HOOKS_DIR}/track-outcome.sh" \
    <<<'{"session_id":"iso-sess","agent_id":"iso-agent","agent_type":"glass-atrium-dev-shell","stop_hook_active":false}'
  [[ ! -e "${MARKER}" ]] || return 1
}

@test "cwd: a psycopg.py planted in the project never runs in the user-site advisory reads" {
  local hook
  plant_module "${WORK}/psycopg.py"
  for hook in advisory-context-budget.sh advisory-spawn-cost.sh; do
    CONTEXT_BUDGET_ADVISORY_CACHE_BYPASS=1 SPAWN_COST_ADVISORY_CACHE_BYPASS=1 \
      PGHOST="${BATS_TEST_TMPDIR}/no-pg-socket" \
      run bash -c 'cd "$1" && bash "$2"' _ "${WORK}" "${HOOKS_DIR}/${hook}" \
      <<<'{"tool_name":"Agent","session_id":"iso-sess"}'
    [[ "${status}" -eq 0 ]] || return 1
    [[ ! -e "${MARKER}" ]] || {
      printf 'planted psycopg.py ran under %s\n' "${hook}" >&2
      return 1
    }
  done
}
