#!/usr/bin/env bash
# PostToolUse(Edit/Write) — auto-formatting
# Runs Biome or Prettier on the edited JS/TS file when the project configures one.
#
# Trust: a formatter run executes code the repository controls (its node_modules/.bin
# binary, and a JS formatter config such as prettier.config.js). The hook formats only a
# project the user trusts (hook_project_tools_trusted: GA_HOOK_PROJECT_TOOLS=1, or the
# project root listed in the trust file); any other project is left unformatted. One root,
# the edited file's repository wherever the hook runs, serves trust, config and binary alike,
# and is looked up from the same physical path the formatter gets.
#
# Binary resolution: prefer the project-local node_modules/.bin binary (a direct
# exec) over `npx <pkg>`, which re-resolves the package and spawns an extra wrapper
# process (~0.3-1s) on EVERY edit. npx stays as the fallback only when the local
# binary is absent, with --no-install so an edit never downloads a package.
#
# emit_error EXEMPT: this hook is a pure side-effect (formatter) and absorbs all
# tool stderr to /dev/null, and the tool's exit status, by design so it never blocks the workflow
# (non-blocking policy). No error signal exists, so emit_error adoption does not apply.
set -Eeuo pipefail
IFS=$'\n\t'

# shellcheck source=hook-utils.sh
source "${BASH_SOURCE%/*}/hook-utils.sh"

INPUT=$(cat 2>/dev/null) || exit 0
FILE_PATH=$(echo "${INPUT}" | jq -r '.tool_input.file_path // ""' 2>/dev/null \
  || echo "${INPUT}" | python3 -I -S -c "import sys,json; print(json.load(sys.stdin).get('tool_input',{}).get('file_path',''))" 2>/dev/null)
[[ -z "${FILE_PATH}" ]] && exit 0

# Target JS/TS files only
case "${FILE_PATH}" in
  *.js | *.jsx | *.ts | *.tsx | *.mjs | *.cjs) ;;
  *) exit 0 ;;
esac

# git follows links, a formatter looks for config along the path it is given → both get the physical path.
[[ "${FILE_PATH}" == /* ]] || FILE_PATH="$(pwd -P)/${FILE_PATH}"
FILE_DIR="$(cd -P -- "${FILE_PATH%/*}/" 2>/dev/null && pwd -P)" || exit 0
# `..` behind a link is one folder on disk and another as text → which file was edited is unknown → skip.
TEXT_DIR="$(cd -L -- "${FILE_PATH%/*}/" 2>/dev/null && pwd -P)" || exit 0
[[ "${TEXT_DIR}" -ef "${FILE_DIR}" ]] || exit 0
FILE_PATH="${FILE_DIR%/}/${FILE_PATH##*/}"

PROJECT_ROOT="$(hook_get_project_root "${FILE_PATH}")"
CWD_ROOT="$(hook_get_project_root "${PWD}/.")"
if [[ -z "${PROJECT_ROOT}" ]]; then
  # No repository on either side → the working directory is the project of a file below it.
  [[ -z "${CWD_ROOT}" ]] || exit 0
  PROJECT_ROOT="$(pwd -P)"
  [[ "${FILE_DIR}/" == "${PROJECT_ROOT%/}/"* ]] || exit 0
fi

# An unlisted project is the usual case and skips without a word; a list that is there but not
# read is a setup fault the user cannot see otherwise, so that skip says why.
TRUST_STATUS=0
hook_project_tools_trusted "${PROJECT_ROOT}" || TRUST_STATUS=$?
if ((TRUST_STATUS == 2)); then
  printf '[post-edit-format] skipped: %s is not read: it must be %s (or set GA_HOOK_PROJECT_TOOLS=1)\n' \
    "${HOOK_PROJECT_TOOLS_TRUST}" "${HOOK_PROJECT_TOOLS_LIST_RULE}" >&2
fi
((TRUST_STATUS == 0)) || exit 0

# npx takes its binary and npm config, and Biome its config, from the working directory
# → the formatter runs inside the edited file's project.
if [[ "${CWD_ROOT}" != "${PROJECT_ROOT}" ]]; then
  cd -- "${PROJECT_ROOT}" || exit 0
fi

# Run the project-local formatter binary directly when present, else npx.
# $1 = node_modules/.bin path · $2 = npx package spec · rest = formatter args.
# A file the formatter cannot parse is a normal state mid-edit, and its exit 2 passed on would reach
# the model as a block with no text.
run_formatter() {
  local local_bin="${1}" npx_pkg="${2}"
  shift 2
  if [[ -x "${local_bin}" ]]; then
    "${local_bin}" "$@" 2>/dev/null || true
  else
    npx --no-install "${npx_pkg}" "$@" 2>/dev/null || true
  fi
}

if [[ -f "${PROJECT_ROOT}/biome.json" ]] || [[ -f "${PROJECT_ROOT}/biome.jsonc" ]]; then
  run_formatter "${PROJECT_ROOT}/node_modules/.bin/biome" "@biomejs/biome" format --write "${FILE_PATH}"
elif [[ -f "${PROJECT_ROOT}/.prettierrc" ]] || [[ -f "${PROJECT_ROOT}/.prettierrc.json" ]] || [[ -f "${PROJECT_ROOT}/prettier.config.js" ]]; then
  run_formatter "${PROJECT_ROOT}/node_modules/.bin/prettier" "prettier" --write "${FILE_PATH}"
fi
exit 0
