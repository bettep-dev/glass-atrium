#!/usr/bin/env bats
# daemon-interpreter.bats — the cycle driver and the apply stage it starts run daemon_cycle.py under
# one interpreter. Each script's own resolver block is cut out and run alone (the two harnesses that
# cut functions out of daemon-apply.sh do the same), so no database or cycle is needed; the answers
# of the two blocks are compared in every environment an install can be in.

CYCLE="${BATS_TEST_DIRNAME}/../daemon-cycle.sh"
APPLY="${BATS_TEST_DIRNAME}/../daemon-apply.sh"
RESOLVER="${BATS_TEST_DIRNAME}/../../scripts/lib/ga-python.sh"

setup() {
  SANDBOX="${BATS_TEST_TMPDIR}/sandbox"
  DATA_ROOT="${SANDBOX}/data"
  mkdir -p "${SANDBOX}/home" "${DATA_ROOT}"
}

# cut_block SCRIPT VARIABLE OUT — the lines from the resolver's readability check to the assignment
# of VARIABLE, with a line that prints the variable after them.
cut_block() {
  local script="$1" variable="$2" out="$3"
  # shellcheck disable=SC2016  # the sed address and the printed line are literal text of the scripts
  {
    printf 'SCRIPT_DIR=%q\n' "${BATS_TEST_DIRNAME}/.."
    sed -n '/^if \[\[ ! -r "\${SCRIPT_DIR}\/\.\.\/scripts\/lib\/ga-python\.sh" \]\]; then$/,/^'"${variable}"'=/p' "${script}"
    printf 'printf "%%s\\n" "${%s}"\n' "${variable}"
  } >"${out}"
  grep -q "^${variable}=" "${out}" || {
    printf 'could not cut the resolver block of %s\n' "${script}" >&2
    return 1
  }
}

# answer BLOCK [ENV...] — what the block prints under a clean environment plus ENV.
answer() {
  local block="$1"
  shift
  env -i PATH="/usr/bin:/bin" HOME="${SANDBOX}/home" GA_DATA_ROOT="${DATA_ROOT}" "$@" \
    bash -uo pipefail "${block}"
}

plant_environment() {
  mkdir -p "${DATA_ROOT}/venv/bin"
  printf '#!/bin/sh\nexit 0\n' >"${DATA_ROOT}/venv/bin/python3"
  chmod +x "${DATA_ROOT}/venv/bin/python3"
}

@test "the cycle driver and the apply stage name the same interpreter in every install state" {
  cut_block "${CYCLE}" PYTHON_BIN "${SANDBOX}/cycle.sh"
  cut_block "${APPLY}" PKG_PYTHON "${SANDBOX}/apply.sh"

  [ "$(answer "${SANDBOX}/cycle.sh")" = "python3" ]
  [ "$(answer "${SANDBOX}/apply.sh")" = "python3" ]

  plant_environment
  [ "$(answer "${SANDBOX}/cycle.sh")" = "${DATA_ROOT}/venv/bin/python3" ]
  [ "$(answer "${SANDBOX}/apply.sh")" = "${DATA_ROOT}/venv/bin/python3" ]

  [ "$(answer "${SANDBOX}/cycle.sh" AUTOAGENT_PYTHON_BIN="${SANDBOX}/own/python3")" = "${SANDBOX}/own/python3" ]
  [ "$(answer "${SANDBOX}/apply.sh" AUTOAGENT_PYTHON_BIN="${SANDBOX}/own/python3")" = "${SANDBOX}/own/python3" ]
}

@test "an empty interpreter override is no override" {
  plant_environment
  local answered
  # stdout alone is the answer; a line on stderr is shown with a failure, never compared
  # shellcheck disable=SC2016  # the child shell expands its own positional parameter
  answered="$(env -i PATH="/usr/bin:/bin" HOME="${SANDBOX}/home" GA_DATA_ROOT="${DATA_ROOT}" AUTOAGENT_PYTHON_BIN="" \
    bash -uc 'source "$1"; ga_autoagent_python_bin' _ "${RESOLVER}" 2>"${SANDBOX}/stderr")" || {
    printf 'the resolver failed: %s\n' "$(cat "${SANDBOX}/stderr")" >&2
    return 1
  }
  [ "${answered}" = "${DATA_ROOT}/venv/bin/python3" ] || {
    printf 'answered [%s], stderr [%s]\n' "${answered}" "$(cat "${SANDBOX}/stderr")" >&2
    return 1
  }
}

@test "the override is read in the resolver alone, and the apply stage keeps no default of its own" {
  # a second read of the variable is a second rule for which interpreter runs the module
  local root="${BATS_TEST_DIRNAME}/../.."
  run grep -rlE 'AUTOAGENT_PYTHON_BIN' "${root}/autoagent" "${root}/scripts" "${root}/lib" "${root}/hooks" \
    "${root}/glass-atrium" --include='*.sh' --include='*.py' --include='glass-atrium' \
    --exclude-dir=test --exclude-dir=node_modules
  local extra
  extra="$(grep -vxF -e "${root}/scripts/lib/ga-python.sh" -e "${root}/autoagent/daemon-apply.sh" \
    -e "${root}/autoagent/daemon-cycle.sh" -e "${root}/lib/ga-daemons.sh" <<<"${output}" || true)"
  [ -z "${extra}" ] || {
    printf 'the override is named outside the resolver and its three callers: %s\n' "${extra}" >&2
    return 1
  }
  # in the three callers the name appears in comments only
  run grep -nE '^[^#]*AUTOAGENT_PYTHON_BIN' "${APPLY}" "${CYCLE}" "${root}/lib/ga-daemons.sh"
  [ "${status}" -eq 1 ]
  run grep -nE 'PKG_PYTHON:-' "${APPLY}"
  [ "${status}" -eq 1 ]
  # five starts of the cycle's own code, and the diff gate's file twice (its shape and pin forms)
  [ "$(grep -cE '^[^#]*"\$\{PKG_PYTHON\}"' "${APPLY}")" -eq 7 ]
}
