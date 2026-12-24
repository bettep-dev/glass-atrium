#!/usr/bin/env bats
# post-edit-format.bats — behavior suite for the PostToolUse(Edit|Write) formatter
# hook's binary-resolution change (doc#4 T5): prefer the project-local
# node_modules/.bin binary (direct exec) over `npx <pkg>` (wrapper spawn).
#
# Core proof (the fix): on the hot path (local binary present) the per-edit npx
# WRAPPER spawn count drops from 1 (old npx-always hook) to 0, while the SAME file
# is formatted with the SAME result — outcome preserved. The npx fallback (local
# binary absent) is verified to still run so nothing regresses.
#
# TDD note: the "ZERO npx wrapper spawn" assertions are RED against the pre-fix
# npx-always hook (which always spawned npx → count 1) and GREEN after. The
# fallback + outcome cases are GREEN before AND after.
#
# Hermetic: a throwaway git repo under mktemp is the PROJECT_ROOT; mock formatter
# binaries (node_modules/.bin) + a mock npx (on PATH) record every invocation to a
# calls log and perform a deterministic format, so no real Biome/Prettier/npm is
# needed. Each invocation appends its identity tag; spawn counts read the log.

HOOK_SH="${BATS_TEST_DIRNAME}/../post-edit-format.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "post-edit-format.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v git >/dev/null 2>&1 || skip "git required"
  WORK="$(mktemp -d -t post-edit-format-bats.XXXXXX)"
  # Physical path so git's realpath toplevel matches the dir we create files under.
  WORK="$(cd -- "${WORK}" && pwd -P)"
  # A throwaway repo shadows any ancestor repo → PROJECT_ROOT is deterministically WORK.
  git init -q "${WORK}"
  mkdir -p "${WORK}/mockbin" "${WORK}/node_modules/.bin" "${WORK}/src"
  : >"${WORK}/calls.log"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Create a mock binary that records one identity line per invocation and formats
# its last argument (the target file) deterministically — the SAME transform for
# both the local-binary and npx paths, so "outcome preserved" holds either way.
# It leaves its working directory in shim-cwd and its target in shim-target, and exits with $3 (default 0).
make_shim() {
  local dest="${1}" tag="${2}" code="${3:-0}"
  cat >"${dest}" <<SHIM
#!/usr/bin/env bash
printf '%s\n' "${tag}" >>"${WORK}/calls.log"
pwd -P >"${WORK}/shim-cwd"
target=""
for a in "\$@"; do target="\$a"; done
printf '%s\n' "\$target" >"${WORK}/shim-target"
[[ -n "\$target" && -f "\$target" ]] && printf 'const x = 1;\n' >"\$target"
exit ${code}
SHIM
  chmod +x "${dest}"
}

# A project folder with a Prettier config, one unformatted src/app.js and a formatter that records tag $2.
make_project() {
  mkdir -p "${1}/src" "${1}/node_modules/.bin"
  printf '{}\n' >"${1}/.prettierrc"
  printf 'const x=1;\n' >"${1}/src/app.js"
  make_shim "${1}/node_modules/.bin/prettier" "${2}"
}

make_repo() {
  make_project "$@"
  git init -q "${1}"
}

set_trust_list() {
  mkdir -p "${WORK}/data/data"
  printf '%s\n' "$@" >"${WORK}/data/data/trusted-project-tools"
}

# Drive the hook: CWD=HOOK_CWD (default WORK), mock npx first on PATH, JSON on stdin.
run_hook() {
  local fp="${1}" payload
  payload="$(jq -n --arg f "${fp}" '{tool_input:{file_path:$f}}')"
  run env PATH="${WORK}/mockbin:${PATH}" GA_DATA_ROOT="${WORK}/data" \
    GA_HOOK_PROJECT_TOOLS="${PROJECT_TOOLS:-1}" \
    bash -c 'cd -- "$1" && printf "%s" "$2" | bash "$3"' _ "${HOOK_CWD:-${WORK}}" "${payload}" "${HOOK_SH}"
}

# Exact-line count of an identity tag in the calls log (grep -c zero-match safe form).
count_tag() {
  local n
  n="$(grep -cx "${1}" "${WORK}/calls.log" || true)"
  [[ -z "${n}" ]] && n=0
  printf '%s\n' "${n}"
}

# --- Core proof: hot path eliminates the per-edit npx wrapper spawn -----------

@test "biome local binary present → direct exec, ZERO npx wrapper spawns" {
  printf '{}\n' >"${WORK}/biome.json"
  make_shim "${WORK}/node_modules/.bin/biome" "LOCAL_BIOME"
  make_shim "${WORK}/mockbin/npx" "NPX"
  printf 'const x=1;\n' >"${WORK}/src/app.ts"

  run_hook "${WORK}/src/app.ts"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(count_tag LOCAL_BIOME)" == "1" ]] || return 1
  [[ "$(count_tag NPX)" == "0" ]] || return 1
}

@test "biome local binary present → formatting outcome unchanged (same result)" {
  printf '{}\n' >"${WORK}/biome.json"
  make_shim "${WORK}/node_modules/.bin/biome" "LOCAL_BIOME"
  make_shim "${WORK}/mockbin/npx" "NPX"
  printf 'const x=1;\n' >"${WORK}/src/app.ts"

  run_hook "${WORK}/src/app.ts"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(cat "${WORK}/src/app.ts")" == "const x = 1;" ]] || return 1
}

@test "prettier local binary present → direct exec, ZERO npx wrapper spawns, outcome kept" {
  printf '{}\n' >"${WORK}/.prettierrc"
  make_shim "${WORK}/node_modules/.bin/prettier" "LOCAL_PRETTIER"
  make_shim "${WORK}/mockbin/npx" "NPX"
  printf 'const x=1;\n' >"${WORK}/src/app.tsx"

  run_hook "${WORK}/src/app.tsx"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(count_tag LOCAL_PRETTIER)" == "1" ]] || return 1
  [[ "$(count_tag NPX)" == "0" ]] || return 1
  [[ "$(cat "${WORK}/src/app.tsx")" == "const x = 1;" ]] || return 1
}

# --- Fallback preserved: local binary absent → npx still runs -----------------

@test "biome config but local binary absent → npx fallback runs (outcome kept)" {
  printf '{}\n' >"${WORK}/biome.json"
  # No node_modules/.bin/biome → must fall back to npx.
  make_shim "${WORK}/mockbin/npx" "NPX"
  printf 'const x=1;\n' >"${WORK}/src/app.ts"

  run_hook "${WORK}/src/app.ts"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(count_tag NPX)" == "1" ]] || return 1
  [[ "$(cat "${WORK}/src/app.ts")" == "const x = 1;" ]] || return 1
}

@test "prettier config but local binary absent → npx fallback runs" {
  printf '{}\n' >"${WORK}/.prettierrc"
  make_shim "${WORK}/mockbin/npx" "NPX"
  printf 'const x=1;\n' >"${WORK}/src/app.ts"

  run_hook "${WORK}/src/app.ts"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(count_tag NPX)" == "1" ]] || return 1
}

# --- Guards: no spurious spawn -------------------------------------------------

@test "non-JS/TS file (.py) → neither local binary nor npx runs" {
  printf '{}\n' >"${WORK}/biome.json"
  make_shim "${WORK}/node_modules/.bin/biome" "LOCAL_BIOME"
  make_shim "${WORK}/mockbin/npx" "NPX"
  printf 'x=1\n' >"${WORK}/src/app.py"

  run_hook "${WORK}/src/app.py"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(count_tag LOCAL_BIOME)" == "0" ]] || return 1
  [[ "$(count_tag NPX)" == "0" ]] || return 1
}

@test "no formatter config → neither local binary nor npx runs" {
  # No biome.json / .prettierrc present.
  make_shim "${WORK}/node_modules/.bin/biome" "LOCAL_BIOME"
  make_shim "${WORK}/mockbin/npx" "NPX"
  printf 'const x=1;\n' >"${WORK}/src/app.ts"

  run_hook "${WORK}/src/app.ts"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(count_tag LOCAL_BIOME)" == "0" ]] || return 1
  [[ "$(count_tag NPX)" == "0" ]] || return 1
  [[ "$(cat "${WORK}/src/app.ts")" == "const x=1;" ]] || return 1
}

# --- Trust gate: a repository's own formatter runs only in a trusted project ---

@test "untrusted project (no opt-in, no trust entry) → no formatter and no npx runs" {
  printf '{}\n' >"${WORK}/biome.json"
  make_shim "${WORK}/node_modules/.bin/biome" "LOCAL_BIOME"
  make_shim "${WORK}/mockbin/npx" "NPX"
  printf 'const x=1;\n' >"${WORK}/src/app.ts"

  PROJECT_TOOLS=0 run_hook "${WORK}/src/app.ts"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(count_tag LOCAL_BIOME)" == "0" ]] || return 1
  [[ "$(count_tag NPX)" == "0" ]] || return 1
  [[ "$(cat "${WORK}/src/app.ts")" == "const x=1;" ]] || return 1
}

@test "project root listed in the trust file → formatter runs without the global opt-in" {
  printf '{}\n' >"${WORK}/biome.json"
  make_shim "${WORK}/node_modules/.bin/biome" "LOCAL_BIOME"
  printf 'const x=1;\n' >"${WORK}/src/app.ts"
  set_trust_list "${WORK}"

  PROJECT_TOOLS=0 run_hook "${WORK}/src/app.ts"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(count_tag LOCAL_BIOME)" == "1" ]] || return 1
}

@test "a trust entry for another root does not trust this project" {
  printf '{}\n' >"${WORK}/biome.json"
  make_shim "${WORK}/node_modules/.bin/biome" "LOCAL_BIOME"
  printf 'const x=1;\n' >"${WORK}/src/app.ts"
  set_trust_list "${WORK}/other" "${WORK}/"

  PROJECT_TOOLS=0 run_hook "${WORK}/src/app.ts"
  [[ "$(count_tag LOCAL_BIOME)" == "0" ]] || return 1
  # a list that is read and does not name this root skips without a word
  [[ -z "${output}" ]] || {
    echo "an unlisted root printed: ${output}"
    return 1
  }
}

@test "a trust file that group can write is not read, and the skip says so" {
  printf '{}\n' >"${WORK}/biome.json"
  make_shim "${WORK}/node_modules/.bin/biome" "LOCAL_BIOME"
  printf 'const x=1;\n' >"${WORK}/src/app.ts"
  set_trust_list "${WORK}"
  chmod 664 "${WORK}/data/data/trusted-project-tools"

  PROJECT_TOOLS=0 run_hook "${WORK}/src/app.ts"
  [[ "${status}" -eq 0 && "$(count_tag LOCAL_BIOME)" == "0" ]] || {
    echo "status=${status} biome calls=$(count_tag LOCAL_BIOME) output=${output}"
    return 1
  }
  [[ "${output}" == *"trusted-project-tools is not read"* ]] || {
    echo "the skip does not say the list was passed over: ${output}"
    return 1
  }
}

# --- One root, the edited file's: the working directory decides nothing ---------

@test "a file of an unlisted repository is not formatted from a listed working directory" {
  local listed="${WORK}/listed" row name file
  make_repo "${listed}" LISTED
  make_repo "${WORK}/beside" UNLISTED
  make_repo "${listed}/nested" UNLISTED
  make_repo "${WORK}/claiming" UNLISTED
  git -C "${WORK}/claiming" config core.worktree "${listed}"
  make_repo "${listed}/detached" UNLISTED
  git -C "${listed}/detached" config core.worktree "${WORK}/beside"
  ln -s "${WORK}/beside/src" "${listed}/link"
  ln -s "${listed}/src" "${WORK}/beside/src/link"
  set_trust_list "${listed}"
  local -a rows=(
    "beside the listed one|${WORK}/beside/src/app.js"
    "nested in the listed one|${listed}/nested/src/app.js"
    "whose config names the listed root as its work tree|${WORK}/claiming/src/app.js"
    "nested in the listed one, whose config names a folder elsewhere|${listed}/detached/src/app.js"
    "reached through a link in the listed one|${listed}/link/app.js"
    "named by a parent step behind its link into the listed one|${WORK}/beside/src/link/../app.js"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name file <<<"${row}"
    HOOK_CWD="${listed}" PROJECT_TOOLS=0 run_hook "${file}"
    [[ "${status}" -eq 0 && ! -s "${WORK}/calls.log" ]] || {
      echo "a repository ${name}: status=${status} ran=$(cat "${WORK}/calls.log") output=${output}"
      return 1
    }
  done
  GIT_DIR="${listed}/.git" GIT_WORK_TREE="${listed}" HOOK_CWD="${listed}" PROJECT_TOOLS=0 \
    run_hook "${WORK}/beside/src/app.js"
  [[ "${status}" -eq 0 && ! -s "${WORK}/calls.log" ]] || {
    echo "git variables naming the listed root: status=${status} ran=$(cat "${WORK}/calls.log") output=${output}"
    return 1
  }
}

@test "a file of a listed repository is formatted by that repository's tools, run inside it, from any working directory and by any path" {
  local listed="${WORK}/listed" other="${WORK}/other" row name cwd file tool_cwd
  make_repo "${listed}" LISTED
  make_repo "${other}" UNLISTED
  ln -s "${listed}/src" "${other}/link"
  set_trust_list "${listed}"
  local -a rows=(
    "its root|${listed}|${listed}/src/app.js|${listed}"
    "a folder inside it|${listed}/src|${listed}/src/app.js|${listed}/src"
    "an unlisted repository|${other}|${listed}/src/app.js|${listed}"
    "an unlisted repository, by a relative path|${other}/src|../../listed/src/app.js|${listed}"
    "an unlisted repository, through its link|${other}|${other}/link/app.js|${listed}"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name cwd file tool_cwd <<<"${row}"
    : >"${WORK}/calls.log"
    printf 'const x=1;\n' >"${listed}/src/app.js"
    HOOK_CWD="${cwd}" PROJECT_TOOLS=0 run_hook "${file}"
    [[ "${status}" -eq 0 && "$(cat "${WORK}/calls.log")" == "LISTED" ]] || {
      echo "from ${name}: status=${status} ran=$(cat "${WORK}/calls.log") output=${output}"
      return 1
    }
    [[ "$(cat "${listed}/src/app.js")" == "const x = 1;" && "$(cat "${WORK}/shim-cwd")" == "${tool_cwd}" ]] || {
      echo "from ${name}: file=$(cat "${listed}/src/app.js") formatter ran in $(cat "${WORK}/shim-cwd")"
      return 1
    }
    # A formatter looks for config upward from the path it gets: only the physical one stays inside the listed repository.
    [[ "$(cat "${WORK}/shim-target")" == "${listed}/src/app.js" ]] || {
      echo "from ${name}: the formatter got $(cat "${WORK}/shim-target")"
      return 1
    }
  done
}

@test "a listed folder outside git formats a file below the working directory and none beside it" {
  local folder="${WORK}/folder"
  make_project "${folder}" LISTED
  make_project "${WORK}/beside" UNLISTED
  set_trust_list "${folder}"
  # WORK is a repository → git's upward search stops below it
  export GIT_CEILING_DIRECTORIES="${WORK}"

  HOOK_CWD="${folder}" PROJECT_TOOLS=0 run_hook "${folder}/src/app.js"
  [[ "${status}" -eq 0 && "$(cat "${WORK}/calls.log")" == "LISTED" ]] || {
    echo "below it: status=${status} ran=$(cat "${WORK}/calls.log") output=${output}"
    return 1
  }
  : >"${WORK}/calls.log"
  HOOK_CWD="${folder}" PROJECT_TOOLS=0 run_hook "${WORK}/beside/src/app.js"
  [[ "${status}" -eq 0 && ! -s "${WORK}/calls.log" ]] || {
    echo "beside it: status=${status} ran=$(cat "${WORK}/calls.log") output=${output}"
    return 1
  }
}

# --- Non-blocking: the formatter's status stays inside the hook -----------------

@test "a formatter that exits 2 leaves the hook at exit 0" {
  local row name config shim
  printf 'const x=1;\n' >"${WORK}/src/app.ts"
  # biome.json outranks .prettierrc, and a local binary outranks npx → each row takes over from the one above
  local -a rows=(
    "local Prettier|.prettierrc|node_modules/.bin/prettier"
    "npx|biome.json|mockbin/npx"
    "local Biome|biome.json|node_modules/.bin/biome"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name config shim <<<"${row}"
    : >"${WORK}/calls.log"
    printf '{}\n' >"${WORK}/${config}"
    make_shim "${WORK}/${shim}" "${name}" 2
    run_hook "${WORK}/src/app.ts"
    [[ "${status}" -eq 0 && "$(cat "${WORK}/calls.log")" == "${name}" ]] || {
      echo "${name}: status=${status} ran=$(cat "${WORK}/calls.log") output=${output}"
      return 1
    }
  done
}

@test "npx fallback never downloads: it is called with --no-install" {
  printf '{}\n' >"${WORK}/biome.json"
  cat >"${WORK}/mockbin/npx" <<SHIM
#!/usr/bin/env bash
printf '%s\\n' "\$*" >>"${WORK}/npx-args.log"
SHIM
  chmod +x "${WORK}/mockbin/npx"
  printf 'const x=1;\n' >"${WORK}/src/app.ts"

  run_hook "${WORK}/src/app.ts"
  [[ "${status}" -eq 0 ]] || return 1
  grep -q -- '^--no-install @biomejs/biome format --write ' "${WORK}/npx-args.log" || return 1
}
