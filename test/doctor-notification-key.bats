#!/usr/bin/env bats
# shellcheck disable=SC2016,SC2154,SC2312  # the engine body expands in its own shell; run results are set by bats; a failed helper fails the row it builds
# The doctor's lines on the key file the monitor signs its notifications with. Protects: a file the monitor refuses is
# never called owner-only, a good one never unusable, no chmod is advised on a path that is to be moved away, and the
# doctor prints nothing of the file and changes nothing.
# The file's place and size limit are read from the monitor's declaration: a file moved there fails here, where the
# doctor alone would fall silent.
#
# Hermetic: every key is made at run time below a temp root; tmutil, a missing tool and a run as root are the test's.
#
# Run via: bats test/doctor-notification-key.bats
# Requires: bats >= 1.5.0, bash 3.2+, openssl, perl

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd -P)"

setup() {
  local source="${GA}/monitor/src/server/queue/push-key.ts"
  load 'lib/bats-db-seal'
  ga_bats_db_seal
  TMP="$(cd -- "${BATS_TEST_TMPDIR}" && pwd -P)"
  KEY_FOLDER="$(sed -n 's/^  DIR: .*"\.\.", "\([a-z-]*\)", "\([a-z-]*\)"),$/\1\/\2/p' "${source}")"
  KEY_NAME="$(sed -n 's/^  FILE: "\([a-z.]*\)",$/\1/p' "${source}")"
  KEY_BYTES_MAX="$(sed -n 's/^const FORM = .* FILE_BYTES_MAX: \([0-9]*\) .*$/\1/p' "${source}")"
  [[ -n "${KEY_FOLDER}" && -n "${KEY_NAME}" && -n "${KEY_BYTES_MAX}" ]] || {
    echo "the monitor's declaration of its key file was not read: '${KEY_FOLDER}' '${KEY_NAME}' '${KEY_BYTES_MAX}'"
    return 1
  }
}

# <install root> → a key as the monitor makes it, and the paths the rows change
make_key() {
  ROOT="$1"
  KEY_DIR="${ROOT}/monitor/${KEY_FOLDER}"
  KEY="${KEY_DIR}/${KEY_NAME}"
  ASIDE="${ROOT}/aside"
  OTHERS_PATH=""
  mkdir -p "${KEY_DIR%/*}" "${ASIDE}"
  mkdir -m 700 "${KEY_DIR}"
  (umask 077 && write_pair prime256v1 PEM >"${KEY}")
}

# <curve> <form>
write_pair() {
  /usr/bin/openssl ecparam -name "$1" -genkey -noout | /usr/bin/openssl pkcs8 -topk8 -nocrypt -outform "$2"
}

# the public point ends the DER text: 65 bytes → the rest of one key before the point of another
write_mixed_pair() {
  head -n 1 "${KEY}"
  {
    write_pair prime256v1 DER | perl -0777 -ne 'print substr $_, 0, -65'
    write_pair prime256v1 DER | tail -c 65
  } | /usr/bin/openssl base64
  tail -n 1 "${KEY}"
}

# <bytes> → the key's text and as many line ends after it as the length asks for
set_key_length() {
  local length
  length="$(wc -c <"${KEY}")"
  perl -e 'print "\n" x ($ARGV[0] - $ARGV[1])' "$1" "${length}" >>"${KEY}"
}

change_folder() {
  case "$1" in
    absent) mv "${KEY_DIR}" "${ASIDE}/" ;;
    link) mv "${KEY_DIR}" "${ASIDE}/" && ln -s "${ASIDE}/${KEY_DIR##*/}" "${KEY_DIR}" ;;
    dead-link) mv "${KEY_DIR}" "${ASIDE}/" && ln -s "${ASIDE}/gone" "${KEY_DIR}" ;;
    file) mv "${KEY_DIR}" "${ASIDE}/" && (umask 077 && : >"${KEY_DIR}") ;;
    others) OTHERS_PATH="${KEY_DIR}" ;;
    *) chmod "$1" "${KEY_DIR}" ;;
  esac
}

change_file() {
  case "$1" in
    absent) mv "${KEY}" "${ASIDE}/" ;;
    link) mv "${KEY}" "${ASIDE}/" && ln -s "${ASIDE}/${KEY_NAME}" "${KEY}" ;;
    dead-link) mv "${KEY}" "${ASIDE}/" && ln -s "${ASIDE}/gone" "${KEY}" ;;
    folder) mv "${KEY}" "${ASIDE}/" && mkdir -m 700 "${KEY}" ;;
    pipe) mv "${KEY}" "${ASIDE}/" && mkfifo -m 600 "${KEY}" ;;
    others) OTHERS_PATH="${KEY}" ;;
    second-name) ln "${KEY}" "${ASIDE}/" ;;
    longest) set_key_length "${KEY_BYTES_MAX}" ;;
    too-long) set_key_length "$((KEY_BYTES_MAX + 1))" ;;
    *) chmod "$1" "${KEY}" ;;
  esac
}

change_text() {
  local text="${ASIDE}/text"
  case "$1" in
    empty) : >"${text}" ;;
    cut-short) head -c 100 "${KEY}" >"${text}" ;;
    mixed-pair) write_mixed_pair >"${text}" ;;
    other-curve) write_pair secp384r1 PEM >"${text}" ;;
    other-kind) /usr/bin/openssl genrsa 1024 2>/dev/null | /usr/bin/openssl pkcs8 -topk8 -nocrypt >"${text}" ;;
    # the two forms a passphrase locks a key in, each with the passphrase after the dash
    pkcs8-*) /usr/bin/openssl pkcs8 -topk8 -in "${KEY}" -passout "pass:${1#*-}" >"${text}" ;;
    sec1-*) /usr/bin/openssl ec -in "${KEY}" -aes128 -passout "pass:${1#*-}" >"${text}" 2>/dev/null ;;
    *) return 1 ;;
  esac
  cat "${text}" >"${KEY}"
}

# <openssl | perl | find | root> → the PATH of a host without that tool, or of a run as root; openssl is no PATH tool
set_host() {
  local tools="${TMP}/tools-$1"
  MISSING="$1"
  TOOL_PATH="${PATH}"
  [[ "$1" != "openssl" ]] || return 0
  mkdir "${tools}"
  if [[ "$1" == "root" ]]; then
    printf '#!/bin/sh\n[ "$*" != "-u" ] || { echo 0; exit; }\nexec /usr/bin/id "$@"\n' >"${tools}/id"
    chmod 755 "${tools}/id"
    TOOL_PATH="${tools}:${PATH}"
  else
    # a tool that stands in both folders is linked once
    ln -s /usr/bin/* /bin/* "${tools}/" 2>/dev/null || true
    mv "${tools}/$1" "${TMP}/$1"
    TOOL_PATH="${tools}"
  fi
}

# [what tmutil answers; empty = no such tool] → the doctor's lines, then "refused" and "copied" where it found them
run_report() {
  run env HOME="${TMP}/home" GA_DATA_ROOT="${TMP}/data" GA_TARGET_HOME="${TMP}/home/.claude" GA_LIB_DIR="${GA}/scripts/lib" \
    OTHERS_PATH="${OTHERS_PATH}" TMUTIL_ANSWER="${1-[Excluded]}" MISSING="${MISSING:-}" PATH="${TOOL_PATH:-${PATH}}" bash -c '
      set -Eeuo pipefail
      IFS=$'\''\n\t'\''
      trap '\''echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2'\'' ERR
      source "$1/lib/ga-core.sh"
      ga_init_env "$2"
      ga_remote_run() {
        local tool="$1"
        shift
        case "${tool}:${TMUTIL_ANSWER}" in
          "${MISSING}":*) return 127 ;;
          openssl:*) /usr/bin/openssl "$@" ;;
          tmutil:?*) printf "%s    %s\n" "${TMUTIL_ANSWER}" "$2" ;;
          *) return 127 ;;
        esac
      }
      # a file of another user cannot be made without its rights: the owner read for that one path is a number higher
      [[ -z "${OTHERS_PATH}" ]] || perl() {
        command perl "$@" | { [[ "${!#}" == "${OTHERS_PATH}" ]] && awk "{ \$NF++; print }" || cat; }
      }
      _doctor_report_notification_key
    ' _ "${GA}" "${ROOT}"
}

# <answer> → the lines the doctor owes, with the folder's line when a key file is there and its folder may stay
get_expected() {
  local unusable='move it to the Trash, then turn notifications on again in each browser'
  local excluded='  ok   : notification key folder excluded from Time Machine'
  case "$1" in
    none) ;;
    good) printf '%s\n' '  ok   : notification key file owner-only' "${excluded}" ;;
    loose) printf '%s\n' "  FAIL : notification key file not owner-only: ${KEY} — chmod 700 the folder, 600 the file" "${excluded}" refused ;;
    file) printf '%s\n' "  FAIL : notification key file not usable: ${KEY} — ${unusable}" "${excluded}" refused ;;
    folder) printf '%s\n' "  FAIL : notification key file not usable: ${KEY_DIR} — ${unusable}" refused ;;
    bare-loose) printf '%s\n' "  FAIL : notification key folder not owner-only: ${KEY_DIR} — chmod 700 the folder" refused ;;
    bare-folder) printf '%s\n' "  FAIL : notification key folder not usable: ${KEY_DIR} — ${unusable}" refused ;;
    skipped) printf '%s\n' '  note : notification key file: check skipped — needs openssl, perl and find, and a user other than root' ;;
    *) return 1 ;;
  esac
}

# Row: name | part changed:change, one or more | answer
@test "each state of the key file gets its own line, as the monitor judges it, and nothing else is printed or changed" {
  local rows=(
    'as the monitor made it|file:600|good'
    'the owner may only read it|file:400|good'
    'as long as the monitor reads|file:longest|good'
    'no key file|file:absent|none'
    'no folder|folder:absent|none'
    'the group may read the file|file:640|loose'
    'others may read the file|file:604|loose'
    'others may open the folder|folder:710|loose'
    'the folder is a link|folder:link|folder'
    'the folder belongs to another user|folder:others|folder'
    'the owner may not open the folder|folder:600|folder'
    'the file is a link to the key|file:link|file'
    'the file is a link that leads nowhere|file:dead-link|file'
    'the file is a folder|file:folder|file'
    'the file is a pipe nobody writes to|file:pipe|file'
    'the file belongs to another user|file:others|file'
    'the file has a second name|file:second-name|file'
    'the owner may not read the file|file:200|file'
    'the file is a byte too long|file:too-long|file'
    'the file is empty|text:empty|file'
    'the file is cut short|text:cut-short|file'
    # the LibreSSL of a Mac refuses to sign with such a pair; that the verifying half refuses it, only OpenSSL shows
    'the private half is another key'\''s|text:mixed-pair|file'
    'the key is of another curve|text:other-curve|file'
    'the key is of another kind|text:other-kind|file'
    # "none" is the passphrase the doctor itself hands to openssl
    'the file is locked with the word none|text:pkcs8-none|file'
    'the file is locked with another word|text:pkcs8-other|file'
    'the file is locked in the older form with the word none|text:sec1-none|file'
    'the file is locked in the older form with another word|text:sec1-other|file'
    'the file is a link, others may open the folder|file:link folder:710|file'
    'the file belongs to another user, others may open the folder|file:others folder:710|file'
    'the file has a second name, others may open the folder|file:second-name folder:710|file'
    'the file has a second name, others may read it|file:second-name file:604|file'
    'no key file, others may open the folder|file:absent folder:710|bare-loose'
    'others may read the folder, its owner may not open it|folder:604|bare-loose'
    'no key file, the folder is a link|file:absent folder:link|bare-folder'
    'no key file, the folder is a link that leads nowhere|folder:dead-link|bare-folder'
    'no key file, the folder is a file|folder:file|bare-folder'
    'no key file, the folder belongs to another user|file:absent folder:others|bare-folder'
  )
  local row name changes change answer before failed=0
  for row in "${rows[@]}"; do
    IFS='|' read -r name changes answer <<<"${row}"
    make_key "${TMP}/${name//[ ,]/-}"
    for change in ${changes}; do
      "change_${change%%:*}" "${change#*:}"
    done
    before="$(find "${ROOT}" -ls 2>/dev/null || true)"
    run_report
    [[ "${status}" -eq 0 && "${output}" == "$(get_expected "${answer}")" ]] || {
      printf '%s: status %s\n%s\nexpected\n%s\n' "${name}" "${status}" "${output}" "$(get_expected "${answer}")"
      failed=1
    }
    [[ "$(find "${ROOT}" -ls 2>/dev/null || true)" == "${before}" ]] || {
      echo "${name}: the doctor changed something below ${ROOT}"
      failed=1
    }
    chmod 700 "${KEY_DIR}" 2>/dev/null || true
  done
  [[ "${failed}" -eq 0 ]]
}

@test "without openssl, perl or find, and as root, a sound key gets a note in place of a verdict, and no folder no line" {
  local host failed=0
  for host in openssl perl find root; do
    set_host "${host}"
    make_key "${TMP}/without-${host}"
    run_report
    [[ "${status}" -eq 0 && "${output}" == "$(get_expected skipped)" ]] || {
      printf '%s: status %s\n%s\nexpected\n%s\n' "${host}" "${status}" "${output}" "$(get_expected skipped)"
      failed=1
    }
    change_folder absent
    run_report
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      printf '%s, no folder: status %s\n%s\nexpected no line\n' "${host}" "${status}" "${output}"
      failed=1
    }
  done
  [[ "${failed}" -eq 0 ]]
}

# <what tmutil answers> [doctor mode] → the whole doctor on the install of make_key, which holds nothing else
run_whole_doctor() {
  run env HOME="${TMP}/home" GA_DATA_ROOT="${TMP}/data" GA_TARGET_HOME="${TMP}/home/.claude" GA_LIB_DIR="${GA}/scripts/lib" \
    GA_MANIFEST="${ROOT}/manifest.json" ATRIUM_MONITOR_PORT="${GA_DOCTOR_DEAD_PORT}" GA_SKIP_DB_SETUP=1 EXCLUDED="$1" \
    PATH="${TOOL_PATH:-${PATH}}" bash -c '
      set -Eeuo pipefail
      source "$1/lib/ga-core.sh"
      source "$1/test/lib/remote-run-stub.bash"
      ga_init_env "$2"
      run_doctor "$3"
    ' _ "${GA}" "${ROOT}" "${2:-standalone}"
}

@test "a refused key fails the doctor, a folder Time Machine still copies is counted, and a skipped check stops no install" {
  local excluded_total copied_total
  load 'lib/doctor-warning-total'
  mkdir -p "${TMP}/home/.claude"
  make_key "${TMP}/install"
  printf '{"version":"1.0.0","files":[],"hashes":{}}\n' >"${ROOT}/manifest.json"
  run_whole_doctor '[Excluded]'
  excluded_total="$(doctor_warning_total "${output}")"
  [[ "${status}" -eq 0 && "${output}" == *"  ok   : notification key file owner-only"* ]] || {
    printf 'sound: status %s\n%s\n' "${status}" "${output}"
    return 1
  }
  run_whole_doctor '[Included]'
  copied_total="$(doctor_warning_total "${output}")"
  [[ "${status}" -eq 0 && "${output}" == *"  warn : notification key folder not excluded"*" 1 notification-key "* &&
    "${copied_total}" -eq $((excluded_total + 1)) ]] || {
    printf 'still copied: status %s, %s warnings against %s\n%s\n' "${status}" "${copied_total}" "${excluded_total}" "${output}"
    return 1
  }
  chmod 640 "${KEY}"
  run_whole_doctor '[Excluded]'
  [[ "${status}" -eq 1 && "${output}" == *"  FAIL : notification key file not owner-only"*"== doctor: FAIL ==" ]] || {
    printf 'refused: status %s\n%s\n' "${status}" "${output}"
    return 1
  }
  set_host root
  run_whole_doctor '[Excluded]' preflight
  [[ "${status}" -eq 0 && "${output}" == *"$(get_expected skipped)"* ]] || {
    printf 'as root: status %s\n%s\n' "${status}" "${output}"
    return 1
  }
}

@test "a key folder that Time Machine still copies gets a warning with its remedy, and a host without Time Machine no line" {
  local rows=(
    "still copied|[Included]|  warn : notification key folder not excluded from Time Machine — run 'tmutil addexclusion KEY_DIR'"
    "no such tool||"
  )
  local row name answer line expected
  make_key "${TMP}/install"
  for row in "${rows[@]}"; do
    IFS='|' read -r name answer line <<<"${row}"
    expected="  ok   : notification key file owner-only${line:+$'\n'${line/KEY_DIR/${KEY_DIR}}$'\n'copied}"
    run_report "${answer}"
    [[ "${status}" -eq 0 && "${output}" == "${expected}" ]] || {
      printf '%s: status %s\n%s\nexpected\n%s\n' "${name}" "${status}" "${output}" "${expected}"
      return 1
    }
  done
}
