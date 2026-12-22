#!/usr/bin/env bats
# loopback-curl-options.bats — every request the install, update, doctor and queue scripts send to a
# service on this machine reads no curl config file and goes through no proxy.
#
# A proxy variable in the shell (common behind a company proxy) makes curl send 127.0.0.1 to the proxy
# unless told otherwise, and a curl config file can add any option. For a loopback request both are
# wrong: the health gate would read "no 200" from a healthy monitor, or a 200 the proxy made up. So a
# curl statement that names a loopback host carries `-q` (first) and `--noproxy '*'`. A fetch from the
# network (the bundle, the Homebrew and Claude installers) is not covered: there the user's proxy is
# how the request gets out.
#
# Structural: the rule is read off the tracked shell sources (hooks have their own suite).

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"

# Prints one line per curl statement of file $1 that names a loopback host: "<first line no>:<statement>",
# continuation lines joined. A comment line is not a statement.
list_loopback_curl_statements() {
  awk '
    function flush() {
      if (stmt != "" && stmt ~ /(^|[[:space:]"(|;&])curl[[:space:]]+(-|"\$)/ \
          && stmt ~ /127\.0\.0\.1|localhost|\[::1\]/) print start ":" stmt
      stmt = ""
    }
    /^[[:space:]]*#/ { flush(); next }
    {
      if (stmt == "") start = NR
      line = $0
      cont = (line ~ /\\$/)
      sub(/\\$/, "", line)
      stmt = stmt " " line
      if (!cont) flush()
    }
    END { flush() }
  ' "$1"
}

@test "a curl statement that names a loopback host carries -q and --noproxy" {
  local file stmt bad="" seen=0 top
  # GA's own toplevel, never BATS_TEST_DIRNAME's → an install's test/ is its own repo
  top="$(git -C "${GA}" rev-parse --show-toplevel 2>/dev/null || true)"
  [[ "${top}" -ef "${GA}" ]] \
    || skip "not a repo checkout root: ${GA} — the sources are listed from git's tracked set"
  while IFS= read -r file; do
    while IFS= read -r stmt; do
      [[ -n "${stmt}" ]] || continue
      seen=$((seen + 1))
      [[ "${stmt}" == *"curl -q "* && "${stmt}" == *"--noproxy '*'"* ]] && continue
      bad+="${file#"${GA}/"}:${stmt}"$'\n'
    done < <(list_loopback_curl_statements "${file}")
  done < <(
    cd "${GA}" && git ls-files -- '*.sh' 'ga' | grep -v -e '^hooks/' -e '/test/' -e '^test/' | sed "s|^|${GA}/|"
  )
  [[ -z "${bad}" ]] || {
    printf 'loopback curl without -q and --noproxy:\n%s' "${bad}"
    return 1
  }
  # the rule sees the statements it is about (the health gate, the doctor, the restore poll, the queue)
  [[ "${seen}" -ge 5 ]] || {
    printf 'only %s loopback curl statements seen: the pattern no longer matches the sources\n' "${seen}"
    return 1
  }
}

@test "the statement reader joins a continued line and passes over a comment" {
  local sample="${BATS_TEST_TMPDIR}/sample.sh"
  cat >"${sample}" <<'SH'
# curl -s "http://127.0.0.1:1/commented"
resp="$(curl -s --max-time 5 \
  "http://127.0.0.1:${port}/api/health")"
curl -fsSL "https://example.com/install.sh"
if curl -q --noproxy '*' -s "http://localhost:9/x"; then :; fi
SH
  run list_loopback_curl_statements "${sample}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(printf '%s\n' "${output}" | wc -l | tr -d ' ')" == "2" ]] || {
    printf '%s\n' "${output}"
    return 1
  }
  [[ "${lines[0]}" == 2:*'curl -s --max-time 5'*'/api/health'* ]] || return 1
  [[ "${lines[1]}" == 5:*"curl -q --noproxy '*'"* ]] || return 1
}
