#!/usr/bin/env bats
# test-passes.bats — the store of passed test runs (scripts/lib/test-passes.sh): which run a digest names, what is found
# again, what takes a pass away and what a damaged store answers.
#
# SC2016: a row's last column is code, run when the row's turn comes.
# SC2154: bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output.
# shellcheck disable=SC2016,SC2154

bats_require_minimum_version 1.5.0

LIB="${BATS_TEST_DIRNAME}/../lib/test-passes.sh"
TIME='[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z'

setup() {
  export HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${BATS_TEST_TMPDIR}/root"
  STORE="${GA_DATA_ROOT}/data/test-passes"
  printf -v ONE '%040d' 1
  printf -v TWO '%040d' 2
  # shellcheck source-path=SCRIPTDIR source=../lib/test-passes.sh
  source "${LIB}"
}

# Sets the time of files $2... to $1 seconds ago.
backdate() {
  python3 -I -c 'import os, sys, time
then = time.time() - int(sys.argv[1])
for path in sys.argv[2:]: os.utime(path, (then, then))' "$@"
}

# Prints the digest of a small test with one tied file, in the new folder $1, after the change $2.
print_digest() (
  mkdir -p "$1" && cd "$1" || exit 1
  printf 'source b.sh\n' >a.bats
  printf 'echo b\n' >b.sh
  chmod 755 b.sh
  CALL='bats a.bats' VERSIONS='bash 3.2' SECONDS_ALLOWED=60 TIED=b.sh
  export GA_MODE=on
  eval "$2"
  passes_get_digest "${CALL}" "${VERSIONS}" "${SECONDS_ALLOWED}" GA_MODE -- a.bats "${TIED}"
)

@test "a digest is the same in every folder, and another one for whatever can change the result" {
  local row name number=0 base got seen
  local rows=(
    'a byte of the test|printf "#" >>a.bats'
    'a byte of a tied file|printf "#" >>b.sh'
    'a tied file that cannot be run any more|chmod 644 b.sh'
    'a tied file of another name|mv b.sh c.sh; TIED=c.sh'
    'the call|CALL="bats --tap a.bats"'
    'the versions|VERSIONS="bash 5.3"'
    'a word of the call moved to the versions|CALL=bats VERSIONS="a.bats bash 3.2"'
    'the time limit|SECONDS_ALLOWED=61'
    'the value of a variable|GA_MODE=off'
    'an empty variable|GA_MODE=""'
    'a variable that is not set|unset -v GA_MODE'
    'a runner of CI|export CI=true'
  )
  unset -v CI
  base="$(print_digest "${BATS_TEST_TMPDIR}/base" :)"
  got="$(print_digest "${BATS_TEST_TMPDIR}/same" :)"
  [[ "${base}" =~ ^[0-9a-f]{40,64}$ && "${got}" == "${base}" ]] || { echo "same content: ${base} ${got}"; return 1; }
  # a test gets exported variables alone
  got="$(print_digest "${BATS_TEST_TMPDIR}/unset" 'unset -v GA_MODE')"
  [[ "${got}" == "$(print_digest "${BATS_TEST_TMPDIR}/kept" 'export -n GA_MODE')" ]] || { echo "not set: ${got}"; return 1; }
  seen=" ${base} "
  for row in "${rows[@]}"; do
    name="${row%%|*}" number=$((number + 1))
    got="$(print_digest "${BATS_TEST_TMPDIR}/${number}" "${row#*|}")" || { echo "${name}: no digest"; return 1; }
    [[ "${seen}" != *" ${got} "* ]] || { echo "${name}: the digest of another run"; return 1; }
    seen+="${got} "
  done
  # the value of a variable is read here and nowhere kept
  [[ ! -e "${GA_DATA_ROOT}" ]] || { echo "a digest wrote to the data root"; return 1; }
}

@test "a run with a secret-named variable, or with something that cannot be read, has no digest" {
  local row name want got away="${BATS_TEST_TMPDIR}/away/scripts/lib"
  local rows=(
    'a public variable|0|GA_MODE -- a.bats'
    'a secret-named variable|2|GA_MODE DEPLOY_TOKEN -- a.bats'
    'a name with a command in it|1|GA_MODE[$(touch${IFS}ran)] -- a.bats'
    'a file that is not there|1|-- a.bats gone.sh'
    'a folder for a file|1|-- a.bats folder'
    'no file|1|GA_MODE --'
  )
  cd "${BATS_TEST_TMPDIR}"
  mkdir folder
  : >a.bats
  for row in "${rows[@]}"; do
    IFS='|' read -r name want row <<<"${row}"
    IFS=' ' read -r -a row <<<"${row}"
    got=0
    GA_MODE=on passes_get_digest call versions 60 "${row[@]}" >out 2>&1 || got=$?
    [[ "${got}" == "${want}" && ! -e ran ]] || { echo "${name}: status ${got}, $(ls)"; cat out; return 1; }
    [[ "${want}" == 0 || ! "$(<out)" =~ [0-9a-f]{40} ]] || { echo "${name}: printed $(<out)"; return 1; }
  done

  mkdir -p "${away}"
  cp "${LIB%/*}"/*.sh "${away}/"
  got=0
  bash -c 'source "$1"; passes_get_digest call versions 60 GA_MODE -- a.bats' _ "${away}/test-passes.sh" 2>/dev/null || got=$?
  [[ "${got}" == 2 ]] || { echo "without the judge of names: status ${got}"; return 1; }
}

@test "a saved pass is found by its digest alone, and only the user can read it" {
  local record open want long
  mkdir -p "${STORE}"
  chmod 755 "${STORE}"
  run bash -c 'set -Eeuo pipefail
    umask 022
    source "$1"
    if passes_find "$2"; then echo "before it was saved"; fi
    passes_save "$2" "scripts/test/a b.bats" 12
    if passes_find "$3"; then echo "for another digest"; fi
    passes_find "$2"' _ "${LIB}" "${ONE}" "${TWO}"
  want="^${TIME} 12\$"
  [[ "${status}" -eq 0 && "${output}" =~ ${want} ]] || { echo "status ${status}: ${output}"; return 1; }
  record="$(cat "${STORE}/${ONE}")"
  want="^${ONE}"$'\t[0-9]+\t'"${TIME}"$'\t12\tscripts/test/a b\\.bats$'
  [[ "${record}" =~ ${want} ]] || { echo "record: ${record}"; return 1; }
  # a digest has 64 characters in a repository of git's sha256 format
  printf -v long '%064d' 1
  passes_save "${long}" a.bats 3 && passes_find "${long}" || { echo "a digest of 64 characters: not found"; return 1; }
  open="$(find "${STORE}" \( -type d ! -perm 700 \) -o \( -type f ! -perm 600 \))"
  [[ -z "${open}" ]] || { echo "open to others: ${open}"; return 1; }
}

@test "a failure takes the pass of its own content away and no other" {
  # a first run that fails finds no store yet
  run passes_delete "${ONE}"
  [[ "${status}" -eq 0 && -z "${output}" ]] || { echo "without a store: status ${status}: ${output}"; return 1; }
  passes_save "${ONE}" a.bats 1
  passes_save "${TWO}" b.bats 2
  passes_delete "${ONE}"
  ! passes_find "${ONE}" || { echo "still found"; return 1; }
  passes_find "${TWO}"
  # with nothing left to take away it is no trouble
  passes_delete "${ONE}"
}

@test "a pass is found for seven days, and not by a clock that stands before it" {
  local row name offset want got epoch
  local rows=('one second before the end|604799|0' 'at the end|604800|1' 'a clock set back|-1|1')
  passes_save "${ONE}" a.bats 1
  epoch="$(cut -f 2 "${STORE}/${ONE}")"
  mkdir "${BATS_TEST_TMPDIR}/bin"
  printf '#!/bin/sh\necho "${CLOCK}"\n' >"${BATS_TEST_TMPDIR}/bin/date"
  chmod 755 "${BATS_TEST_TMPDIR}/bin/date"
  for row in "${rows[@]}"; do
    IFS='|' read -r name offset want <<<"${row}"
    got=0
    CLOCK=$((epoch + offset)) PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" passes_find "${ONE}" || got=$?
    [[ "${got}" == "${want}" ]] || { echo "${name}: status ${got}"; return 1; }
  done
}

@test "a save clears the passes and drafts that are too old, and nothing else" {
  local want
  passes_save "${ONE}" a.bats 1
  # files of others: two begin like a digest, one does not
  touch "${STORE}"/{.draft.killed,"${ONE}.bak",archive.txt,notes}
  backdate 700000 "${STORE}"/{"${ONE}",.draft.killed,"${ONE}.bak",archive.txt,notes}
  : >"${STORE}/.draft.at-work"
  passes_save "${TWO}" b.bats 2
  want="$(printf '%s\n' .draft.at-work "${ONE}.bak" "${TWO}" archive.txt notes)"
  [[ "$(LC_ALL=C ls -A "${STORE}")" == "${want}" ]] || { ls -A "${STORE}"; return 1; }
}

@test "a save over the limit of 5000 clears the oldest pass, and files of others count for nothing" {
  local new="${ONE/%1/f}" count
  passes_save "${ONE}" a.bats 1
  touch "${STORE}"/{archive,notes}.txt
  backdate 7200 "${STORE}/${ONE}"
  (cd "${STORE}" && printf '%040d\n' {2..5000} | xargs touch)
  backdate 3600 "${STORE}/${TWO}"
  passes_save "${new}" b.bats 2
  count="$(find "${STORE}" -type f ! -name '*.txt' | wc -l)"
  [[ "${count}" -eq 5000 && ! -e "${STORE}/${ONE}" && -e "${STORE}/${TWO}" && -e "${STORE}/${new}" ]] || {
    echo "${count} files"
    ls -l "${STORE}/${ONE}" "${STORE}/${TWO}" "${STORE}/${new}"
    return 1
  }
}

@test "writers at the same time leave whole records and no drafts" {
  local number digest pid pids=()
  for number in {2..9}; do
    printf -v digest '%040d' "${number}"
    passes_save "${ONE}" "a${number}.bats" "${number}" 3>&- &
    pids+=("$!")
    passes_save "${digest}" b.bats "${number}" 3>&- &
    pids+=("$!")
  done
  for pid in "${pids[@]}"; do wait "${pid}" || { echo "a writer failed"; return 1; }; done
  for number in {1..9}; do
    printf -v digest '%040d' "${number}"
    passes_find "${digest}" || { echo "${number}: not found"; return 1; }
  done
  [[ "$(find "${STORE}" -type f | wc -l)" -eq 9 ]] || { ls -A "${STORE}"; return 1; }
}

@test "a record that is not whole or not a file of its own counts as none, and the next save replaces it" {
  local row name saved change got file="${STORE}/${ONE}" whole
  local rows=(
    'cut short|0|printf %s "${whole}" >"${file}"'
    'empty|0|: >"${file}"'
    'with a second line|0|echo more >>"${file}"'
    'a command in the epoch|0|printf "%s\ta[\$(touch ran)]\t2027-01-01T00:00:00Z\t1\ta.bats\n" "${ONE}" >"${file}"'
    'a time of another shape|0|printf "%s\t%s\t2027-01-01 00:00:00\t1\ta.bats\n" "${ONE}" "$(date +%s)" >"${file}"'
    'a word for the duration|0|printf "%s\t%s\t2027-01-01T00:00:00Z\tone\ta.bats\n" "${ONE}" "$(date +%s)" >"${file}"'
    'of another digest|0|cp "${STORE}/${TWO}" "${file}"'
    'a link to a whole record|0|mv "${file}" kept; ln -s "${PWD}/kept" "${file}"'
    'a link to nothing|0|ln -sf /nowhere/at/all "${file}"'
    'a folder|1|mv "${file}" gone; mkdir "${file}"'
  )
  cd "${BATS_TEST_TMPDIR}"
  passes_save "${TWO}" b.bats 1
  for row in "${rows[@]}"; do
    IFS='|' read -r name saved change <<<"${row}"
    passes_save "${ONE}" a.bats 1 && passes_find "${ONE}" || { echo "${name}: not found while whole"; return 1; }
    # shellcheck disable=SC2034  # read by a row's code
    whole="$(<"${file}")"
    eval "${change}"
    ! passes_find "${ONE}" || { echo "${name}: found"; cat "${file}"; return 1; }
    # arithmetic evaluates a subscript, and with it a command inside one
    [[ ! -e ran ]] || { echo "${name}: its command ran"; return 1; }
    got=0
    passes_save "${ONE}" c.bats 1 || got=$?
    [[ "${got}" == "${saved}" ]] || { echo "${name}: saved with status ${got}"; return 1; }
  done
  # the link was replaced, not followed, and the folder stayed empty
  [[ "$(<kept)" == *a.bats && -z "$(ls -A "${file}")" ]] || { cat kept; ls -A "${file}"; return 1; }
}

@test "a pass whose record would not read back is not kept" {
  local row name test_file seconds
  local rows=('no test name||1' 'no duration|a.bats|' 'a duration that is no number|a.bats|1.5')
  passes_save "${TWO}" a.bats 1
  for row in "${rows[@]}"; do
    IFS='|' read -r name test_file seconds <<<"${row}"
    ! passes_save "${ONE}" "${test_file}" "${seconds}" || { echo "${name}: kept"; return 1; }
  done
  ! passes_save "${ONE}" $'a\nb.bats' 1 || { echo "two lines: kept"; return 1; }
  ! passes_save ../outside a.bats 1 || { echo "a path for a digest: kept"; return 1; }
  [[ "$(find "${GA_DATA_ROOT}" -type f)" == "${STORE}/${TWO}" ]] || { find "${GA_DATA_ROOT}"; return 1; }
}

@test "a store behind a link is not used, and a pass that cannot be taken away is named" {
  local elsewhere="${BATS_TEST_TMPDIR}/elsewhere"
  passes_save "${ONE}" a.bats 1
  mv "${STORE}" "${elsewhere}"
  ln -s "${elsewhere}" "${STORE}"
  ! passes_find "${ONE}" || { echo "found behind the link"; return 1; }
  ! passes_save "${TWO}" b.bats 2 || { echo "saved behind the link"; return 1; }
  run passes_delete "${ONE}"
  [[ "${status}" -eq 1 && "${output}" == *"${STORE}/${ONE}" ]] || { echo "status ${status}: ${output}"; return 1; }
  [[ "$(ls -A "${elsewhere}")" == "${ONE}" ]] || { ls -A "${elsewhere}"; return 1; }
}

@test "the store lies in the data root, else in the home folder, and nowhere without an absolute one" {
  local row name root home want got
  local rows=(
    'a data root|/r|/h|/r/data/test-passes'
    'no data root||/h|/h/.glass-atrium/data/test-passes'
    'a relative data root|r|/h|'
    'neither||||'
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name root home want <<<"${row}"
    got="$(GA_DATA_ROOT="${root}" HOME="${home}" passes_get_dir)" || got=""
    [[ "${got}" == "${want}" ]] || { echo "${name}: ${got}"; return 1; }
  done
}
