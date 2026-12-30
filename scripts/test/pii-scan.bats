#!/usr/bin/env bats
# pii-scan.sh release-gate scanner tests (T10 AC).
#
# AC pinned: intentional-violation fixtures are caught (exit 1), a clean tree is
#   0 hits (exit 0), unmet preconditions are exit 2. Patterns are derived from
#   the running machine ($HOME · $USER ...), so all fixture content is also
#   synthesized at runtime — hardcoding a personal string in the test file would
#   itself become tracked PII, so that is forbidden. Single exception: the
#   approved-disclosure identifiers (APPROVED_MAINTAINER_IDS — disclosure
#   decision 2026-07-20) are exact-match hardcoded constants, so verification
#   must use the same literal (fragment assembly cannot exercise the allowlist).
#
# Run via: bats scripts/test/pii-scan.bats
# Requires: bats (brew install bats-core), bash 3.2+

SCANNER="${BATS_TEST_DIRNAME}/../pii-scan.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../lib/path-guard.sh"

setup() {
  [[ -f "${SCANNER}" ]] || skip "pii-scan.sh not found: ${SCANNER}"
  # Host-independent synthetic USER (P0 Wave 3): the scanner derives PII pattern
  #   #3 from $USER (word-boundary). If the CI host's username is a token that
  #   appears in tracked sources (ci.yml/docs), it causes a worktree-clean
  #   false-positive FAIL. Injecting a fixed synthetic token makes the derived
  #   pattern deterministic and guarantees no match against real repo content on
  #   any host (CI/dev machine). The fixtures below synthesize dirty content from
  #   the same $USER, so the dir-mode word-boundary tests stay aligned. The
  #   expanded value is assembled from fragments so it never appears as a
  #   contiguous literal in this tracked file — otherwise the tracked-mode scan
  #   would self-match the fixture name and re-trigger the FAIL it was meant to
  #   remove.
  local u_head="ga-fixture" u_tail="user"
  export USER="${u_head}-${u_tail}"
  # Host-independent synthetic HOME (T1 allowlist): the maintainer machine's real
  #   HOME matches the approved-disclosure identifier (/Users/bettep) and is
  #   excluded at collection time, which would neutralize the HOME fixture tests
  #   on that host. As with USER, inject a synthetic value to make the derived
  #   pattern deterministic, with the same fragment assembly to avoid a
  #   contiguous literal (prevents tracked-mode self-match). Global git config
  #   missing under this HOME is harmless — every isolated-repo test commits
  #   with a repo-local user.email.
  local h_tail="home"
  export HOME="/Users/ga-fixture-${h_tail}"
  export GA_DATA_ROOT="${HOME}/.glass-atrium"
  local host_tail="host"
  set_host_names "ga-fixture-${host_tail}" "ga-fixture-${host_tail}"
  WORK="$(mktemp -d -t pii-scan-bats.XXXXXX)"
}

# hostname answers $1 and scutil $2: the machine's own name can be a word of the tracked tree
set_host_names() {
  local bin="${BATS_TEST_TMPDIR}/bin"
  mkdir -p "${bin}"
  printf '#!/bin/sh\necho "%s"\n' "$1" >"${bin}/hostname"
  printf '#!/bin/sh\necho "%s"\n' "$2" >"${bin}/scutil"
  chmod 755 "${bin}/hostname" "${bin}/scutil"
  [[ ":${PATH}:" == *":${bin}:"* ]] || export PATH="${bin}:${PATH}"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# GA_ROOT is anchored to the script location (dirname/..), so an isolated repo
#   gets its own copy under scripts/ — plus the path guard the scanner sources.
install_scanner_copy() {
  mkdir -p "$1/scripts/lib"
  cp "${SCANNER}" "$1/scripts/pii-scan.sh"
  cp "${BATS_TEST_DIRNAME}/../lib/path-guard.sh" "$1/scripts/lib/path-guard.sh"
}

# A repository at $1 with an identity of its own and a copy of the scanner.
create_repo() {
  mkdir -p "$1"
  git -C "$1" init -q
  git -C "$1" config user.email "test@example.invalid"
  git -C "$1" config user.name "Test"
  install_scanner_copy "$1"
}

# Puts a stand-in for tool $1 (real path $2) first on PATH: a call holding the word $3 prints the message $5 and
#   exits $4, every other call reaches the real tool.
set_failing_tool() {
  cat >"${BATS_TEST_TMPDIR}/bin/$1" <<EOF
#!/bin/sh
case " \$* " in *" $3 "*) echo "$5" >&2; exit $4 ;; esac
exec "$2" "\$@"
EOF
  chmod 755 "${BATS_TEST_TMPDIR}/bin/$1"
}

# Runs the command after $1 from folder $1; the test's own process stays where it is, outside the folder teardown deletes.
run_from() (
  cd -- "$1" || return 1
  shift
  "$@"
)

# Credential-shaped fixtures are assembled at runtime from split fragments, so no
#   contiguous token shape sits in this tracked file (the tracked-mode tests scan it).
fake_body() { printf "%${1}s" "" | tr ' ' "${2:-a}"; }
fake_sk_token() { printf '%s-%s' "s""k" "$(fake_body 32 Q)"; }
fake_github_token() { printf '%s_%s' "gh""p" "$(fake_body 36 Z)"; }
fake_key_header() { printf -- '-----BEGIN %s %s-----' "OPENSSH" "PRIVATE KEY"; }

# ---------------------------------------------------------------------------
# dir mode (artifact-tree scan)
# ---------------------------------------------------------------------------

@test "dir mode: clean tree -> exit 0" {
  printf 'port = 16145\npath = "/usr/local/share"\n' >"${WORK}/clean.toml"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 0 && "${output}" == *"worktree-clean: PASS"* ]] || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "dir mode: HOME path literal in a file -> exit 1 + hit line names the file" {
  printf 'log_root = "%s/logs"\n' "${HOME}" >"${WORK}/pii-fixture.txt"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 1 && "${output}" == *"pii-fixture.txt"* && "${output}" == *"FAIL"* ]] || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "dir mode: bare USER token -> exit 1 (word-boundary match)" {
  printf 'owner: %s\n' "${USER}" >"${WORK}/owner.md"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 1 && "${output}" == *"owner.md"* ]] || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "dir mode: USER embedded inside a longer token -> no false positive" {
  # Verifies the word-boundary flag — a partial match of the short token must not be a hit.
  printf 'token: x%sx\n' "${USER}" >"${WORK}/embedded.txt"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 0 ]]
}

@test "host name: a name under six characters gives one note and no finding, a longer one is found" {
  # row = hostname | LocalHostName | exit status | note lines
  local row host local_host want notes
  for row in "lab|lab|0|1" "labor|labor|0|1" "lab|labor|0|2" "labhos|labhos|1|0" "labhosts|labhosts|1|0" "lab|labhosts|1|1"; do
    IFS='|' read -r host local_host want notes <<<"${row}"
    set_host_names "${host}" "${local_host}"
    printf 'the %s and the %s are open\n' "${host}" "${local_host}" >"${WORK}/words.txt"
    run bash "${SCANNER}" "${WORK}"
    [[ "${status}" -eq "${want}" && "$(grep -c 'note: host name' <<<"${output}")" -eq "${notes}" ]] \
      || { echo "${row}: status ${status}"; echo "${output}"; return 1; }
  done
}

@test "dir mode: PII under node_modules/ is excluded -> exit 0" {
  mkdir -p "${WORK}/node_modules/pkg"
  printf 'home = "%s"\n' "${HOME}" >"${WORK}/node_modules/pkg/cfg.txt"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 0 ]]
}

@test "dir mode: missing directory argument -> exit 2 (precondition loud-fail)" {
  run bash "${SCANNER}" "${WORK}/does-not-exist"
  [[ "${status}" -eq 2 ]]
}

# ---------------------------------------------------------------------------
# credential shapes
# ---------------------------------------------------------------------------

@test "credential: private key header -> exit 1, hit names file:line, line content withheld" {
  printf 'notes\n%s\nAAAAsecretbody\n' "$(fake_key_header)" >"${WORK}/deploy.txt"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 1 && "${output}" == *"private key header"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"deploy.txt:2"* && "${output}" != *"OPENSSH"* ]] || { echo "${output}"; return 1; }
}

@test "credential: GitHub token and sk- style key in odd-extension files -> both reported" {
  printf 'token: %s\n' "$(fake_github_token)" >"${WORK}/ci.conf.bak"
  printf 'export KEY=%s\n' "$(fake_sk_token)" >"${WORK}/env.local"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"GitHub token"* && "${output}" == *"ci.conf.bak:1"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"sk- style API key"* && "${output}" == *"env.local:1"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *"$(fake_body 32 Q)"* ]] || { echo "token body leaked into the log"; return 1; }
}

@test "credential: tracked mode prints path:line only, the line itself reaches neither stream" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/cred-repo" text
  mkdir -p "${repo}"
  git -C "${repo}" init -q
  printf 'notes\n2027_deploy_key = %s # rotate-monthly\n' "$(fake_sk_token)" >"${repo}/app.conf"
  git -C "${repo}" add app.conf
  install_scanner_copy "${repo}"
  # run merges stdout and stderr, so ${output} is both streams
  run bash "${repo}/scripts/pii-scan.sh" --worktree-only --no-machine-ids
  for text in "$(fake_body 32 Q)" "2027_deploy_key" "rotate-monthly"; do
    [[ "${output}" != *"${text}"* ]] || { echo "text of the hit line was printed"; return 1; }
  done
  [[ "${status}" -eq 1 && $'\n'"${output}"$'\n' == *$'\n'"app.conf:2"$'\n'* ]] || { echo "${output}"; return 1; }
}

@test "credential: beside a machine pattern on the same line, both hits print path:line only, in both modes and under forced git or grep colour" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/both-repo" row git_color grep_color target number
  mkdir -p "${repo}/src"
  git -C "${repo}" init -q
  printf 'log_root = "%s/logs" # %s rotate-monthly\n' "${HOME}" "$(fake_sk_token)" >"${repo}/src/app.conf"
  printf 'owner: %s # %s rotate-monthly\n' "${USER}" "$(fake_sk_token)" >>"${repo}/src/app.conf"
  git -C "${repo}" add src/app.conf
  install_scanner_copy "${repo}"
  # row = color.ui | --color in GREP_OPTIONS (the Mac's grep reads it, GNU grep from 3.6 on does not) | scan argument
  for row in "auto|auto|--worktree-only" "always|always|--worktree-only" "auto|auto|${repo}/src" "auto|always|${repo}/src"; do
    IFS='|' read -r git_color grep_color target <<<"${row}"
    git -C "${repo}" config color.ui "${git_color}"
    GREP_OPTIONS="--color=${grep_color}" run bash "${repo}/scripts/pii-scan.sh" "${target}"
    [[ "${output}" != *"$(fake_body 32 Q)"* && "${output}" != *"rotate-monthly"* ]] \
      || { echo "${row}: text of the hit line was printed"; return 1; }
    for number in 1 2; do
      [[ "${status}" -eq 1 && "$(grep -c "src/app.conf:${number}\$" <<<"${output}")" -eq 2 ]] \
        || { echo "${row}, line ${number}: status ${status}"; echo "${output}"; return 1; }
    done
  done
}

@test "credential: the allow marker exempts a fake token on its own line only" {
  printf 'FAKE=%s # %s (fake token)\n' "$(fake_sk_token)" "pii-scan: allow" >"${WORK}/fixture.bats"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  printf 'REAL=%s\n' "$(fake_sk_token)" >>"${WORK}/fixture.bats"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 1 && "${output}" == *"fixture.bats:2"* && "${output}" != *"fixture.bats:1"* ]] || { echo "${output}"; return 1; }
}

@test "credential: the sk- prefix inside a longer word is not a hit" {
  printf 'ri%s\n' "$(fake_sk_token)" >"${WORK}/words.md"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

@test "--no-machine-ids: a HOME literal passes but a credential shape still fails" {
  printf 'log_root = "%s/logs"\n' "${HOME}" >"${WORK}/cfg.txt"
  run bash "${SCANNER}" --no-machine-ids "${WORK}"
  [[ "${status}" -eq 0 && "${output}" == *"machine-derived set skipped"* ]] || { echo "${output}"; return 1; }
  printf 'k=%s\n' "$(fake_sk_token)" >>"${WORK}/cfg.txt"
  run bash "${SCANNER}" --no-machine-ids "${WORK}"
  [[ "${status}" -eq 1 && "${output}" == *"cfg.txt:2"* ]] || { echo "${output}"; return 1; }
}

@test "unknown option -> exit 2" {
  run bash "${SCANNER}" --bogus "${WORK}"
  [[ "${status}" -eq 2 && "${output}" == *"unknown option: --bogus"* ]] || { echo "${output}"; return 1; }
}

# ---------------------------------------------------------------------------
# binary skip (content check — a NUL byte, nothing else)
# ---------------------------------------------------------------------------

@test "binary skip: a file holding a NUL byte is skipped and counted" {
  printf '%s\000\001\002' "${HOME}" >"${WORK}/blob.png"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 0 && "${output}" == *"binary files skipped (hold a NUL byte): 1"* ]] || { echo "${output}"; return 1; }
}

@test "binary skip: a file grep takes for binary past its first buffer is still read to the end" {
  # 320 kB of text first: GNU grep judges its first 96 KiB as text, then takes the file for binary at the NUL
  {
    printf 'plain text line\n%.0s' {1..20000}
    printf '\000\n\001\002\377caf\351 %s/logs\n' "${HOME}"
  } >"${WORK}/long.log"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 1 && $'\n'"${output}"$'\n' == *"/long.log:20002"$'\n'* ]] || { echo "${output}"; return 1; }
}

@test "binary skip: a .gitattributes binary mark does not hide a tracked text file" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/attr-repo"
  mkdir -p "${repo}"
  git -C "${repo}" init -q
  git -C "${repo}" config user.email "test@example.invalid"
  git -C "${repo}" config user.name "Test"
  printf '*.cfgx binary\n' >"${repo}/.gitattributes"
  printf 'k=%s\n' "$(fake_sk_token)" >"${repo}/app.cfgx"
  git -C "${repo}" add .gitattributes app.cfgx
  git -C "${repo}" commit -qm "add marked-binary text file"
  install_scanner_copy "${repo}"
  run bash "${repo}/scripts/pii-scan.sh" --worktree-only --no-machine-ids
  [[ "${status}" -eq 1 && "${output}" == *"app.cfgx:1"* ]] || { echo "${output}"; return 1; }
}

# ---------------------------------------------------------------------------
# a scan that could not read everything · settings around the scan
# ---------------------------------------------------------------------------

@test "unread input: a file or folder without read permission ends the scan with exit 2 and no verdict, in both modes" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  [[ "$(id -u)" -ne 0 ]] || skip "root reads every file"
  local repo="${WORK}/locked-repo" row target locked
  create_repo "${repo}"
  mkdir -p "${repo}/src/inner" "${repo}/src/links/deep"
  printf 'port = 16145\n' | tee "${repo}/src/open.conf" "${repo}/src/locked.conf" >"${repo}/src/inner/app.conf"
  ln -s ../../open.conf "${repo}/src/links/deep/entry"
  git -C "${repo}" add src
  # row = scan argument | path without permission
  for row in "--worktree-only|src/locked.conf" "--worktree-only|src/inner" "--worktree-only|src/links" \
    "${repo}/src|src/locked.conf" "${repo}/src|src/inner"; do
    IFS='|' read -r target locked <<<"${row}"
    chmod 000 "${repo}/${locked}"
    run bash "${repo}/scripts/pii-scan.sh" "${target}"
    chmod 755 "${repo}/${locked}"
    [[ "${status}" -eq 2 && "${output}" == *"nothing counts as clean"* && "${output}" != *"PASS"* && "${output}" != *"ALL CLEAN"* ]] \
      || { echo "${row}: status ${status}"; echo "${output}"; return 1; }
  done
}

@test "unread input: what the rest of the scan finds is named beside the error, each error once, in both modes" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  [[ "$(id -u)" -ne 0 ]] || skip "root reads every file"
  local repo="${WORK}/locked-finding-repo" commit row target locked commits denied
  create_repo "${repo}"
  mkdir -p "${repo}/src/inner"
  printf 'port = 16145\n' | tee "${repo}/src/locked.conf" >"${repo}/src/inner/app.conf"
  printf 'log_root = "%s/logs"\nk=%s\n' "${HOME}" "$(fake_sk_token)" >"${repo}/src/open.conf"
  git -C "${repo}" add src
  git -C "${repo}" commit -qm "add files"
  commit="$(git -C "${repo}" rev-parse --short HEAD)"
  # row = scan argument, none = the full tracked scan | path without permission | commit lines
  for row in "|src/locked.conf|1" "|src/inner|1" "${repo}/src|src/locked.conf|0" "${repo}/src|src/inner|0"; do
    IFS='|' read -r target locked commits <<<"${row}"
    chmod 000 "${repo}/${locked}"
    run bash "${repo}/scripts/pii-scan.sh" ${target:+"${target}"}
    chmod 755 "${repo}/${locked}"
    denied="$(grep 'Permission denied' <<<"${output}")"
    [[ "${status}" -eq 2 && "${output}" == *"nothing counts as clean"* && "${output}" != *"PASS"* && "${output}" != *"GATE RESULT"* \
      && "${output}" == *"src/open.conf:1"$'\n'* && "${output}" == *"src/open.conf:2"$'\n'* \
      && "$(grep -c -x "${commit}" <<<"${output}")" -eq "${commits}" \
      && "${denied}" == *"${locked}"* && "${denied}" == "$(LC_ALL=C sort -u <<<"${denied}")" ]] \
      || { echo "${row}: status ${status}"; echo "${output}"; return 1; }
  done
}

@test "unread input: a tool that fails at any step ends the scan with exit 2 and no clean result, and what the other steps found is named" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/failing-repo" row step tool word code level target named passed real
  # The forms of a name are read only for one that is not ASCII
  HOME="/Users/ga-fixture-$(printf 'cafe\314\201')"
  export HOME
  create_repo "${repo}"
  mkdir -p "${repo}/src"
  printf 'owner: %s\n' "${USER}" >"${repo}/src/owner.md"
  : >"${repo}/src/empty.txt"
  ln -s owner.md "${repo}/src/entry"
  git -C "${repo}" add src
  git -C "${repo}" commit -qm "add owner"
  # row = step | tool | word of the failing call | its exit status | first word of its message | scan argument, none =
  #   the full tracked scan | text of a finding of the other steps, none where no other step searches
  #   | the one PASS line, of a check that ends before the failing step
  for row in "caller's variables|git|--local-env-vars|128|fatal||" "forms of a name|python3|-I|1|fatal||" \
    "file list|git|ls-files|128|fatal||HISTORY HIT" "text guess|grep|-I|2|fatal||src/owner.md:1" \
    "NUL byte count|tr|-dc|1|fatal||src/owner.md:1" \
    "tracked search, failing status|git|grep|128|fatal||HISTORY HIT" \
    "tracked search, error line with the no-match status|git|grep|1|error||HISTORY HIT" \
    "list of links|git|-s|128|fatal||src/owner.md:1" "text of a link|readlink|--|1|fatal||src/owner.md:1" \
    "link search|grep|-H|2|fatal||src/owner.md:1" \
    "directory search|grep|-n|2|fatal|${repo}/src|" "public name filter|grep|-q|2|fatal||HISTORY HIT" \
    "allow marker filter|grep|-v|2|fatal||src/owner.md:1" "history search|git|log|128|fatal||src/owner.md:1" \
    "history search, clean tree|git|log|128|fatal||history-clean: UNDECIDED|[pii-scan] worktree-clean: PASS"; do
    IFS='|' read -r step tool word code level target named passed <<<"${row}"
    [[ "${step}" != *"clean tree" ]] || printf 'port = 16145\n' >"${repo}/src/owner.md"
    real="$(command -v "${tool}")"
    set_failing_tool "${tool}" "${real}" "${word}" "${code}" "${level}: made-up read failure"
    run bash "${repo}/scripts/pii-scan.sh" ${target:+"${target}"}
    rm -- "${BATS_TEST_TMPDIR}/bin/${tool}"
    [[ "${status}" -eq 2 && "${output}" == *"nothing counts as clean"* && "${output}" != *"GATE RESULT"* \
      && "${output}" != *"ALL CLEAN"* && "$(grep -o '.*PASS' <<<"${output}")" == "${passed}" \
      && "${output}" != *"${USER}"* && "${output}" == *"${named}"* ]] \
      || { echo "${step}: status ${status}"; echo "${output}"; return 1; }
  done
}

@test "tracked mode: a deleted entry, a dangling link and a submodule folder are no read error, the scan stays clean" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/nothing-to-read-repo"
  create_repo "${repo}"
  printf 'port = 16145\n' | tee "${repo}/kept.conf" >"${repo}/deleted.conf"
  ln -s nowhere "${repo}/dangling"
  mkdir "${repo}/gone" "${repo}/taken"
  ln -s nowhere "${repo}/gone/entry"
  ln -s nowhere "${repo}/taken/entry"
  git -C "${repo}" add kept.conf deleted.conf dangling gone taken
  git -C "${repo}" commit -qm "add files"
  mkdir "${repo}/module"
  git -C "${repo}" update-index --add --cacheinfo "160000,$(git -C "${repo}" rev-parse HEAD),module"
  mv "${repo}/deleted.conf" "${repo}/gone" "${repo}/taken" "${WORK}"
  : >"${repo}/taken" # a file where the folder was
  run bash "${repo}/scripts/pii-scan.sh"
  [[ "${status}" -eq 0 && "${output}" == *"ALL CLEAN"* ]] || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "caller settings: a scan gives the same output and exit status with and without them" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/settings-repo" other="${WORK}/other-repo" cut="${WORK}/history-cut" decomposed row target setting plain want
  # A letter and its accent as two characters, in the home path and in a tracked name
  decomposed="$(printf 'cafe\314\201')"
  export HOME="/Users/ga-fixture-${decomposed}"
  create_repo "${repo}"
  create_repo "${other}"
  # An active submodule with a hit of its own
  create_repo "${repo}/module"
  printf 'owner: %s\n' "${USER}" >"${repo}/module/owner.md"
  git -C "${repo}/module" add owner.md
  git -C "${repo}/module" commit -qm "name the owner"
  git -C "${repo}" config -f "${repo}/.gitmodules" submodule.module.path module
  git -C "${repo}" config -f "${repo}/.gitmodules" submodule.module.url ./module
  git -C "${repo}" config submodule.active .
  git -C "${repo}" config core.precomposeUnicode false
  printf '[submodule]\n\trecurse = true\n' >"${WORK}/recurse.config"
  printf '[core]\n\tprecomposeUnicode = true\n' >"${WORK}/precompose.config"
  mkdir -p "${repo}/docs/Node_Modules"
  printf 'log_root = "%s/logs"\n' "${HOME}" >"${repo}/docs/cfg.txt"
  git -C "${repo}" add docs
  git -C "${repo}" commit -qm "add cfg"
  printf 'log_root = "/var/log/app"\n' >"${repo}/docs/cfg.txt"
  printf 'owner: %s\n' "${USER}" | tee "${repo}/docs/owner.md" "${repo}/docs/${decomposed}.md" >"${repo}/docs/Node_Modules/owner.md"
  git -C "${repo}" add docs .gitmodules module
  git -C "${repo}" commit -qm "name the owner"
  git -C "${repo}" config --unset core.precomposeUnicode
  git -C "${repo}" rev-parse HEAD >"${cut}"
  mkdir "${WORK}/python"
  printf 'def normalize(form, text):\n    return ""\n' >"${WORK}/python/unicodedata.py"
  # Every scan starts by a relative path, the one start that reads CDPATH
  # row = scan argument, none = the full tracked scan | setting (the Mac's grep reads GREP_OPTIONS, GNU grep from 3.6 on
  #   does not; core.precomposeUnicode acts on a Mac only)
  for row in "${repo}/docs|GREP_OPTIONS=--exclude=*.md" "|GIT_DIR=${other}/.git" "|GIT_COMMON_DIR=${other}/.git" \
    "|GIT_WORK_TREE=${other}" "|GIT_INDEX_FILE=${WORK}/no-index" "|GIT_GRAFT_FILE=${cut}" "|GIT_SHALLOW_FILE=${cut}" \
    "|GIT_OBJECT_DIRECTORY=${other}/.git/objects" "|GIT_CONFIG=${WORK}/no-config" \
    "|GIT_LITERAL_PATHSPECS=1" "|GIT_GLOB_PATHSPECS=1" "|GIT_ICASE_PATHSPECS=1" \
    "|GIT_CONFIG_GLOBAL=${WORK}/recurse.config" "|GIT_CONFIG_GLOBAL=${WORK}/precompose.config" \
    "|CDPATH=${repo}" "|PYTHONPATH=${WORK}/python"; do
    IFS='|' read -r target setting <<<"${row}"
    want=5
    [[ -z "${target}" ]] || want=1
    run run_from "${repo}" bash scripts/pii-scan.sh ${target:+"${target}"}
    [[ "${status}" -eq "${want}" ]] || { echo "without ${setting}: status ${status}"; echo "${output}"; return 1; }
    plain="${output}"
    run run_from "${repo}" env "${setting}" bash scripts/pii-scan.sh ${target:+"${target}"}
    [[ "${status}" -eq "${want}" && "${output}" == "${plain}" ]] \
      || { echo "with ${setting}: status ${status}"; echo "${output}"; return 1; }
  done
}

# ---------------------------------------------------------------------------
# tracked mode (release gate — two independent checks)
# ---------------------------------------------------------------------------

# The live-tree tracked-mode tests scan the GA root the scanner anchors to
# (script dirname/.. → BATS_TEST_DIRNAME/../..). A consumer install has no .git
# there, where the scanner loud-fails (exit 2) — mirror its own --git-dir probe
# verbatim so skip is exactly equivalent to that loud-fail. PER-TEST (not
# setup-wide): dir-mode + isolated-fixture-repo tests build their own trees and
# must keep running. The --worktree-only arg-rejection test stays UNGUARDED —
# its loud-fail fires before the repo check, so it is repo-independent.
require_ga_repo() {
  local ga_root
  ga_root="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
  git -C "${ga_root}" rev-parse --git-dir >/dev/null 2>&1 \
    || skip "not a git repo: ${ga_root} (consumer install — tracked-set mode needs the GA repo)"
}

@test "tracked mode: worktree is clean (release-gate invariant — no PII in HEAD tree)" {
  require_ga_repo
  # The two checks are separate, so worktree cleanliness is asserted on its own — holds regardless of history state.
  run bash "${SCANNER}" --worktree-only
  [[ "${status}" -eq 0 && "${output}" == *"worktree-clean: PASS"* ]] || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "tracked mode: --worktree-only skips history and exits 0" {
  require_ga_repo
  run bash "${SCANNER}" --worktree-only
  [[ "${status}" -eq 0 && "${output}" == *"history-clean SKIPPED"* ]] || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "tracked mode: full scan of a clean repo reports both labeled checks, the clean line and exit 0" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/clean-repo" line
  mkdir -p "${repo}"
  git -C "${repo}" init -q
  git -C "${repo}" config user.email "test@example.invalid"
  git -C "${repo}" config user.name "Test"
  printf 'port = 16145\n' >"${repo}/cfg.txt"
  git -C "${repo}" add cfg.txt
  git -C "${repo}" commit -qm "add cfg"
  install_scanner_copy "${repo}"
  run bash "${repo}/scripts/pii-scan.sh"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  for line in "check 1/2: worktree-clean" "worktree-clean: PASS" "check 2/2: history-clean" "history-clean: PASS" "ALL CLEAN"; do
    [[ "${output}" == *"${line}"* ]] || { echo "missing: ${line}"; echo "${output}"; return 1; }
  done
}

@test "tracked mode: a hit in a tracked entry is found in the files and in the history, and prints path and line only" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/kinds-repo" text found
  create_repo "${repo}"
  ln -s "${HOME}/logs" "${repo}/home"
  ln -s "../${USER}/docs" "${repo}/owner"
  ln -s "/srv/$(fake_sk_token)" "${repo}/token"
  ln -s /srv/docs "${repo}/neutral"
  ln -s /srv/docs "${repo}/plain"
  ln -s /srv/docs "${repo}/-" # the first entry git lists, and for many tools the word for their input
  ln -s /srv/docs "${repo}/moved"
  printf 'port = 16145\n' >"${repo}/replaced"
  git -C "${repo}" add home owner token neutral plain - moved replaced
  git -C "${repo}" commit -qm "add entries"
  mv "${repo}/plain" "${repo}/-" "${repo}/moved" "${repo}/replaced" "${WORK}"
  printf '%s/logs' "${HOME}" | tee "${repo}/plain" >"${repo}/-" # what a checkout without links writes
  ln -s "${HOME}/logs" "${repo}/moved"
  ln -s "${HOME}/logs" "${repo}/replaced"
  run bash "${repo}/scripts/pii-scan.sh"
  for text in "${HOME}" "${USER}" "$(fake_body 32 Q)"; do
    [[ "${output}" != *"${text}"* ]] || { echo "text of a hit was printed"; return 1; }
  done
  found="$(grep -x -E '[a-z-]+:[0-9]+' <<<"${output}" | LC_ALL=C sort)"
  [[ "${status}" -eq 5 && "${found}" == $'-:1\nhome:1\nmoved:1\nowner:1\nplain:1\nreplaced:1\ntoken:1' ]] \
    || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "tracked mode: a UTF-8 locale hides no hit on a line with an invalid byte or an attached non-ASCII letter" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/locale-repo" utf8_locale file
  utf8_locale="$(locale -a | awk 'tolower($0) ~ /^(c|en_us)\.utf-?8$/ && !found { found = $0 } END { print found }')"
  [[ -n "${utf8_locale}" ]] || { echo "no UTF-8 locale on this machine"; return 1; }
  mkdir -p "${repo}"
  git -C "${repo}" init -q
  printf 'k=%s # caf\351\n' "$(fake_sk_token)" >"${repo}/a-key.conf"
  # same shape after the invalid byte: one such line must not end the search for the rest
  printf 'k=%s\n' "$(fake_sk_token)" >"${repo}/b-key.conf"
  printf 'caf\351 owner: %s\n' "${USER}" >"${repo}/c-owner.md"
  printf 'caf\303\251%s\n' "${USER}" >"${repo}/d-owner.md"
  git -C "${repo}" add a-key.conf b-key.conf c-owner.md d-owner.md
  install_scanner_copy "${repo}"
  LC_ALL="${utf8_locale}" run bash "${repo}/scripts/pii-scan.sh" --worktree-only
  for file in a-key.conf b-key.conf c-owner.md d-owner.md; do
    [[ "${status}" -eq 1 && $'\n'"${output}"$'\n' == *$'\n'"${file}:1"$'\n'* ]] \
      || { echo "${file} not reported: status ${status}"; echo "${output}"; return 1; }
  done
}

@test "accented name: written as one letter or as letter and accent, it is found in both forms in files and history" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/accent-repo" composed decomposed first second row form target want commits found
  composed="$(printf 'caf\303\251')"
  decomposed="$(printf 'cafe\314\201')"
  create_repo "${repo}"
  mkdir "${repo}/docs"
  # line 1 = home path, line 2 = user name, line 3 = the user name inside a longer word, which is no hit
  printf 'root = "/srv/%s/logs"\nowner: ga-%s\ntoken: xga-%sx\n' "${composed}" "${composed}" "${composed}" >"${repo}/docs/composed.txt"
  git -C "${repo}" add docs
  git -C "${repo}" commit -qm "add the first file"
  first="$(git -C "${repo}" rev-parse --short HEAD)"
  printf 'root = "/srv/%s/logs"\nowner: ga-%s\ntoken: xga-%sx\n' "${decomposed}" "${decomposed}" "${decomposed}" >"${repo}/docs/decomposed.txt"
  git -C "${repo}" add docs
  git -C "${repo}" commit -qm "add the second file"
  second="$(git -C "${repo}" rev-parse --short HEAD)"
  # row = form of the names | scan argument, none = the full tracked scan | exit status | commit lines: two names in
  #   each of the two commits
  for row in "${composed}||5|4" "${decomposed}||5|4" "${composed}|${repo}/docs|1|0" "${decomposed}|${repo}/docs|1|0"; do
    IFS='|' read -r form target want commits <<<"${row}"
    HOME="/srv/${form}" USER="ga-${form}" run bash "${repo}/scripts/pii-scan.sh" ${target:+"${target}"}
    found="$(grep -o -E '(de)?composed\.txt:[0-9]+$' <<<"${output}" | sort)"
    [[ "${status}" -eq "${want}" \
      && "${found}" == $'composed.txt:1\ncomposed.txt:2\ndecomposed.txt:1\ndecomposed.txt:2' \
      && "$(grep -c -x -e "${first}" -e "${second}" <<<"${output}")" -eq "${commits}" ]] \
      || { echo "${row}: status ${status}"; echo "${output}"; return 1; }
  done
}

@test "tracked mode: --worktree-only rejects directory arguments (exit 2 loud-fail)" {
  run bash "${SCANNER}" --worktree-only "${WORK}"
  [[ "${status}" -eq 2 && "${output}" == *"--worktree-only is tracked-mode only"* ]] || { echo "status ${status}"; echo "${output}"; return 1; }
}

# ---------------------------------------------------------------------------
# history-scan mechanism (isolated repo — GA-state-independent contract)
# ---------------------------------------------------------------------------

@test "history scan: PII removed from worktree but present in history -> worktree PASS + history FAIL (exit 4)" {
  # Synthesizes a history-only leak in an isolated repo — the worktree is clean
  #   but $HOME remains in history; asserts worktree (bit 1) clear + history
  #   (bit 4) set. Patterns derive from the running machine, so the fixture is
  #   synthesized from the runtime $HOME too (hardcoding forbidden).
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/hist-repo"
  mkdir -p "${repo}"
  git -C "${repo}" init -q
  git -C "${repo}" config user.email "test@example.invalid"
  git -C "${repo}" config user.name "Test"
  # commit 1: introduce the PII into a tracked file
  printf 'log_root = "%s/logs"\n' "${HOME}" >"${repo}/cfg.txt"
  git -C "${repo}" add cfg.txt
  git -C "${repo}" commit -qm "add cfg with home path"
  # commit 2: scrub the PII from the worktree (history still retains it)
  printf 'log_root = "/var/log/app"\n' >"${repo}/cfg.txt"
  git -C "${repo}" add cfg.txt
  git -C "${repo}" commit -qm "scrub home path"

  # GA_ROOT is anchored to the script location (dirname/..), independent of cwd —
  #   to inject the isolated repo as GA_ROOT, copy the script into
  #   ${repo}/scripts/ and run it from there.
  install_scanner_copy "${repo}"
  run bash "${repo}/scripts/pii-scan.sh"
  [[ "${status}" -eq 4 && "${output}" == *"worktree-clean: PASS"* && "${output}" == *"history-clean: FAIL"* ]] || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "history scan: a hit prints the short hash of the commit and nothing of its text, a first and a signed commit included" {
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/subject-repo" text signed
  create_repo "${repo}"
  printf 'log_root = "%s/logs"\n' "${HOME}" >"${repo}/cfg.txt"
  git -C "${repo}" add cfg.txt
  git -C "${repo}" commit -qm "move logs to ${HOME}/logs"
  # The one commit gets a signature block, and a stand-in for gpg names a made-up signer for it
  signed="$(git -C "${repo}" cat-file commit HEAD \
    | awk '{ print } /^committer / { print "gpgsig -----BEGIN PGP SIGNATURE-----\n \n bWFkZSB1cA==\n -----END PGP SIGNATURE-----" }' \
    | git -C "${repo}" hash-object -t commit -w --stdin)"
  git -C "${repo}" update-ref HEAD "${signed}"
  printf '#!/bin/sh\necho "Good signature from made-up signer" >&2\necho "[GNUPG:] GOODSIG 0 made-up signer"\n' >"${WORK}/gpg"
  chmod 755 "${WORK}/gpg"
  git -C "${repo}" config gpg.program "${WORK}/gpg"
  git -C "${repo}" config log.showSignature true
  git -C "${repo}" config log.showRoot false
  # A diff driver whose text conversion prints nothing
  printf '*.txt diff=made-up\n' >"${WORK}/attributes"
  git -C "${repo}" config core.attributesFile "${WORK}/attributes"
  git -C "${repo}" config diff.made-up.textconv true
  run bash "${repo}/scripts/pii-scan.sh"
  for text in "${HOME}" "move logs" "made-up signer"; do
    [[ "${output}" != *"${text}"* ]] || { echo "text of the commit was printed: status ${status}"; return 1; }
  done
  [[ "${status}" -eq 5 && "${output}" == *" 1 commit(s):"$'\n'"$(git -C "${repo}" rev-parse --short HEAD)"$'\n'"[pii-scan] "* ]] \
    || { echo "status ${status}"; echo "${output}"; return 1; }
}

# ---------------------------------------------------------------------------
# approved-disclosure allowlist (D1-R2 — maintainer identifiers, disclosure decision 2026-07-20)
# ---------------------------------------------------------------------------

@test "approved ids: USER seam — maintainer username/home-path skipped with note (exit 0)" {
  # Uses the approved-identifier literal — the allowlist is an exact-match constant, so only the same literal can verify it.
  export USER="bettep"
  printf 'owner: bettep\nhome = "/Users/bettep"\n' >"${WORK}/approved.txt"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 0 && "${output}" == *"worktree-clean: PASS"* && "${output}" == *"approved-disclosure identifier skipped"* ]] || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "approved ids: git-config seam — maintainer email skipped in worktree AND history (exit 0)" {
  # Verifies the email seam in an isolated repo — even with the approved email in
  #   both worktree and history, the pattern is excluded at collection time, so
  #   both checks PASS.
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/approved-email-repo"
  mkdir -p "${repo}"
  git -C "${repo}" init -q
  git -C "${repo}" config user.email "hongdaesik88@gmail.com"
  git -C "${repo}" config user.name "Maintainer"
  printf 'contact = "hongdaesik88@gmail.com"\n' >"${repo}/cfg.txt"
  git -C "${repo}" add cfg.txt
  git -C "${repo}" commit -qm "add contact"
  install_scanner_copy "${repo}"
  run bash "${repo}/scripts/pii-scan.sh"
  [[ "${status}" -eq 0 && "${output}" == *"approved-disclosure identifier skipped"* \
    && "${output}" == *"worktree-clean: PASS"* && "${output}" == *"history-clean: PASS"* ]] \
    || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "foreign email via git-config seam -> worktree bit1 + history bit4 (exit 5)" {
  # A non-approved identifier still FAILs both checks as before — pins that the
  #   allowlist does not globally relax the gate.
  command -v git >/dev/null 2>&1 || skip "git not found"
  local repo="${WORK}/foreign-email-repo"
  mkdir -p "${repo}"
  git -C "${repo}" init -q
  git -C "${repo}" config user.email "contributor@example.invalid"
  git -C "${repo}" config user.name "Contributor"
  printf 'contact = "contributor@example.invalid"\n' >"${repo}/cfg.txt"
  git -C "${repo}" add cfg.txt
  git -C "${repo}" commit -qm "add contact"
  install_scanner_copy "${repo}"
  run bash "${repo}/scripts/pii-scan.sh"
  [[ "${status}" -eq 5 && "${output}" == *"worktree-clean: FAIL"* && "${output}" == *"history-clean: FAIL"* ]] || { echo "status ${status}"; echo "${output}"; return 1; }
}

@test "approved ids: exact-match only — near-miss username still flagged (exit 1)" {
  # Pins no partial/prefix matching — even one extra character on the approved literal stays scanned.
  local u_tail="2"
  export USER="bettep${u_tail}"
  printf 'owner: %s\n' "${USER}" >"${WORK}/near-miss.txt"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 1 && "${output}" == *"near-miss.txt"* ]]
}

@test "teardown succeeds silently when setup skipped before creating the temp dir" {
  local saved="${WORK}"
  unset WORK
  run teardown
  WORK="${saved}"
  [[ "${status}" -eq 0 ]] || {
    echo "teardown without a temp dir failed (status ${status}): ${output}" >&2
    return 1
  }
  [[ -z "${output}" ]] || {
    echo "teardown without a temp dir wrote: ${output}" >&2
    return 1
  }
}
