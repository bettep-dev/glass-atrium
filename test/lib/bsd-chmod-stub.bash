# shellcheck shell=bash
# make_bsd_chmod DIR — put a chmod in DIR that reads its words as BSD chmod does: options end at the
# first word that is not one, that word is the mode, and every word after it is a file, `--` included.
# GNU chmod accepts `--` after the mode, so a call written `chmod MODE -- FILE` passes on Linux and
# fails on macOS with "chmod: --: No such file or directory" after it has changed FILE.
# Put DIR first on PATH; each file word a call names is appended to ${BSD_CHMOD_OPERANDS}.

make_bsd_chmod() {
  local dir="$1" real
  real="$(command -v chmod)"
  mkdir -p -- "${dir}"
  # shellcheck disable=SC2034  # read by the suites that source this file
  BSD_CHMOD_OPERANDS="${dir}/chmod-operands.log"
  : >"${BSD_CHMOD_OPERANDS}"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'real=%q\nlog=%q\n' "${real}" "${BSD_CHMOD_OPERANDS}"
    cat <<'STUB'
flags=()
while [[ $# -gt 0 && "$1" == -* && "$1" != "--" ]]; do
  flags+=("$1")
  shift
done
if [[ "${1:-}" == "--" ]]; then shift; fi
mode="${1:-}"
shift
status=0
for file in "$@"; do
  printf '%s\n' "${file}" >>"${log}"
  if [[ -e "${file}" ]]; then
    "${real}" ${flags[@]+"${flags[@]}"} -- "${mode}" "${file}" || status=1
  else
    printf 'chmod: %s: No such file or directory\n' "${file}" >&2
    status=1
  fi
done
exit "${status}"
STUB
  } >"${dir}/chmod"
  "${real}" -- 755 "${dir}/chmod"
}
