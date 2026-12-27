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
  export HOME="/Users/ga-fixture-${h_tail}" GA_DATA_ROOT="/Users/ga-fixture-${h_tail}/.glass-atrium"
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
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"worktree-clean: PASS"* ]]
}

@test "dir mode: HOME path literal in a file -> exit 1 + hit line names the file" {
  printf 'log_root = "%s/logs"\n' "${HOME}" >"${WORK}/pii-fixture.txt"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 1 ]]
  [[ "${output}" == *"pii-fixture.txt"* ]]
  [[ "${output}" == *"FAIL"* ]]
}

@test "dir mode: bare USER token -> exit 1 (word-boundary match)" {
  printf 'owner: %s\n' "${USER}" >"${WORK}/owner.md"
  run bash "${SCANNER}" "${WORK}"
  [[ "${status}" -eq 1 ]]
  [[ "${output}" == *"owner.md"* ]]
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
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"worktree-clean: PASS"* ]]
}

@test "tracked mode: --worktree-only skips history and exits 0" {
  require_ga_repo
  run bash "${SCANNER}" --worktree-only
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == *"history-clean SKIPPED"* ]]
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

@test "tracked mode: --worktree-only rejects directory arguments (exit 2 loud-fail)" {
  run bash "${SCANNER}" --worktree-only "${WORK}"
  [[ "${status}" -eq 2 ]]
  [[ "${output}" == *"--worktree-only is tracked-mode only"* ]]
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
  [[ "${output}" == *"worktree-clean: PASS"* ]]
  [[ "${output}" == *"history-clean: FAIL"* ]]
  [[ $((status & 4)) -eq 4 ]]
  [[ $((status & 1)) -eq 0 ]]
}

# ---------------------------------------------------------------------------
# approved-disclosure allowlist (D1-R2 — maintainer identifiers, disclosure decision 2026-07-20)
# ---------------------------------------------------------------------------

@test "approved ids: USER seam — maintainer username/home-path skipped with note (exit 0)" {
  # Uses the approved-identifier literal — the allowlist is an exact-match constant, so only the same literal can verify it.
  export USER="bettep"
  printf 'owner: bettep\nhome = "/Users/bettep"\n' >"${WORK}/approved.txt"
  run bash "${SCANNER}" "${WORK}"
  [[ "${output}" == *"worktree-clean: PASS"* ]]
  # The last assertion is compound — a bare mid-body `[[ ]]` is inert on bash 3.2.57
  #   though CI's bash 5.3.9 gates it, so the decisive gates are combined into the
  #   single FINAL command, which gates on both.
  [[ "${status}" -eq 0 && "${output}" == *"approved-disclosure identifier skipped"* ]]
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
  [[ "${output}" == *"approved-disclosure identifier skipped"* ]]
  [[ "${output}" == *"worktree-clean: PASS"* ]]
  # Compound final assertion — a bare mid-body `[[ ]]` is inert on bash 3.2.57 (see approved USER seam)
  [[ "${status}" -eq 0 && "${output}" == *"history-clean: PASS"* ]]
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
  [[ "${output}" == *"worktree-clean: FAIL"* ]]
  # Compound final assertion — a bare mid-body `[[ ]]` is inert on bash 3.2.57 (see approved USER seam)
  [[ "${status}" -eq 5 && "${output}" == *"history-clean: FAIL"* ]]
}

@test "approved ids: exact-match only — near-miss username still flagged (exit 1)" {
  # Pins no partial/prefix matching — even one extra character on the approved literal stays scanned.
  local u_tail="2"
  export USER="bettep${u_tail}"
  printf 'owner: %s\n' "${USER}" >"${WORK}/near-miss.txt"
  run bash "${SCANNER}" "${WORK}"
  # Compound final assertion — a bare mid-body `[[ ]]` is inert on bash 3.2.57 (see approved USER seam)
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
