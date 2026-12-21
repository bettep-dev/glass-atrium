#!/usr/bin/env bats
# shell-parse.bats — every tracked shell file parses under this host's /bin/bash. On macOS that is
# bash 3.2, whose parser refuses text newer versions take, and a hook that does not parse ends with
# status 2, which the host reads as a block.

ROOT="${BATS_TEST_DIRNAME}/.."

# Tracked files that are shell by name or by first line, repository-relative, one per line.
list_shell_files() {
  git -C "${ROOT}" ls-files -- '*.sh' '*.bash'
  git -C "${ROOT}" grep -lIE '^#!.*[/ ](ba)?sh$' -- ':!*.sh' ':!*.bash' ':!*.*'
}

@test "every tracked shell file parses under /bin/bash" {
  git -C "${ROOT}" rev-parse --is-inside-work-tree >/dev/null 2>&1 || skip "not a git work tree"
  local file count=0 refused=""
  while IFS= read -r file; do
    [[ -f "${ROOT}/${file}" ]] || continue
    count=$((count + 1))
    /bin/bash -n "${ROOT}/${file}" || refused+="${file} "
  done < <(list_shell_files)
  [[ "${count}" -gt 0 ]] || { echo "no shell file was listed"; return 1; }
  [[ -z "${refused}" ]] || { echo "does not parse under $(/bin/bash --version | head -1): ${refused}"; return 1; }
}
