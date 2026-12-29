#!/usr/bin/env bats
# render-launchd-plists.sh: rendering plists for a TARGET user must
# produce ONLY target-user paths (zero authoring-user path hits), with valid
# plist XML and config-driven schedules. The renderer is file-write only — it
# must never invoke launchctl (the --repoint-launchd guard owns that).
#
# Run via: bats test/render-launchd-plists.bats
# Requires: bats (brew install bats-core), bash 3.2+
#
# Hermetic strategy: a fake-user config is rendered from config.toml.example
# (the exact render_config sed), and GA_CONFIG_TOML + GA_PLIST_OUT point the
# REAL renderer at a mktemp sandbox — the real config.toml and rendered/ dir
# are never touched.

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
REAL_RENDERER="${GA}/scripts/render-launchd-plists.sh"
REAL_GA="${GA}/glass-atrium"
TEMPLATE="${GA}/config.toml.example"
FAKE_HOME="/Users/ga-fake-user"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

# Print a lib/ga-env.sh roster array (LAUNCHD_JOBS / LAUNCHD_RETIRED_JOBS), one job per line;
# non-zero when the array is undefined.
get_roster() {
  bash -c 'set -u; source "$1/lib/ga-env.sh" && ga_init_env "$1" >/dev/null 2>&1 \
    && list="$2[@]" && printf "%s\n" "${!list}"' _ "${GA}" "$1"
}

setup() {
  [[ -f "${REAL_RENDERER}" ]] || skip "renderer not found: ${REAL_RENDERER}"
  [[ -f "${TEMPLATE}" ]] || skip "config template not found: ${TEMPLATE}"
  [[ "${HOME}" != "${FAKE_HOME}" ]] || skip "real HOME collides with fixture home"
  local active
  active="$(get_roster LAUNCHD_JOBS)" || active=""
  ACTIVE_COUNT="$(grep -c . <<<"${active}")" || ACTIVE_COUNT=0
  SANDBOX="$(mktemp -d -t ga-plist-bats.XXXXXX)"
  FAKE_CONFIG="${SANDBOX}/config.toml"
  OUT="${SANDBOX}/launchd"
  # same substitution glass-atrium render_config performs, against the fake home.
  # Pin [meta].timezone to an EXPLICIT zone (template default is 'auto', which
  # resolves via the host — Asia/Seoul on a KST dev box but Etc/UTC on CI). An
  # explicit value round-trips verbatim through atrium_resolve_timezone, so the
  # TZ assertion below is deterministic on any host.
  sed -e "s|\${HOME}|${FAKE_HOME}|g" \
    -e 's|^timezone = .*|timezone = "Asia/Seoul"|' \
    "${TEMPLATE}" >"${FAKE_CONFIG}"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

run_render() {
  GA_CONFIG_TOML="${FAKE_CONFIG}" GA_PLIST_OUT="${OUT}" run "${REAL_RENDERER}"
}

@test "fake-user render -> one plist per active job, zero authoring-user paths, target paths present" {
  run_render
  [[ "${status}" -eq 0 ]]
  # one plist per active-roster job
  run find "${OUT}" -name 'com.glass-atrium.*.plist'
  [[ "${ACTIVE_COUNT}" -gt 0 && "${#lines[@]}" -eq "${ACTIVE_COUNT}" ]]
  # zero authoring-user path hits (grep -F exits 1 = no match)
  run grep -RF "${HOME}" "${OUT}"
  [[ "${status}" -eq 1 ]]
  # every plist carries the fake target home (positive control)
  run grep -RlF "${FAKE_HOME}" "${OUT}"
  [[ "${#lines[@]}" -eq "${ACTIVE_COUNT}" ]]
}

@test "rendered plists pass plutil -lint" {
  command -v plutil >/dev/null 2>&1 || skip "plutil not available"
  run_render
  [[ "${status}" -eq 0 ]]
  local f
  for f in "${OUT}"/com.glass-atrium.*.plist; do
    plutil -lint -s "${f}"
  done
}

@test "schedules + lifecycle come from config ([daemon.*] stanzas)" {
  run_render
  [[ "${status}" -eq 0 ]]
  # pg-backup: time = "02:30" -> Hour 2 / Minute 30
  run grep -A1 '<key>Hour</key>' "${OUT}/com.glass-atrium.pg-backup.plist"
  [[ "${output}" == *"<integer>2</integer>"* ]]
  run grep -A1 '<key>Minute</key>' "${OUT}/com.glass-atrium.pg-backup.plist"
  [[ "${output}" == *"<integer>30</integer>"* ]]
  # monitor: mode = "keepalive" -> KeepAlive dict + RunAtLoad true
  grep -q '<key>SuccessfulExit</key>' "${OUT}/com.glass-atrium.monitor.plist"
  grep -qF '<true/>' "${OUT}/com.glass-atrium.monitor.plist"
  # autoagent-cycle: TZ = [meta].timezone
  grep -qF '<string>Asia/Seoul</string>' "${OUT}/com.glass-atrium.autoagent-cycle.plist"
}

@test "the monitor's plist starts Node with its debugger shut, for the signal and for an option from outside" {
  run_render
  [[ "${status}" -eq 0 ]] || { printf '%s\n' "${output}"; return 1; }
  # Node reads an option only in front of the file it runs
  run grep -B1 -A2 '<string>--disable-sigusr1</string>' "${OUT}/com.glass-atrium.monitor.plist"
  [[ "${lines[0]:-}" == *"/node</string>" && "${lines[2]:-}" == *"<string>--no-inspect</string>" \
    && "${lines[3]:-}" == *"/dist/server/main.js</string>" ]] || { echo "${output}"; return 1; }
}

# The names of a plist's EnvironmentVariables, sorted: NAME= for an empty value, NAME=given for any other.
get_plist_environment() {
  awk '/<key>EnvironmentVariables<\/key>/ { inside = 1; next }
       inside && /<\/dict>/ { exit }
       inside && /<key>/ { gsub(/^[[:space:]]*<key>|<\/key>[[:space:]]*$/, ""); name = $0; getline
         print name "=" (/<string><\/string>/ ? "" : "given") }' "$1" | sort
}

@test "the monitor's plist holds its own variables alone, with an empty one for each of the loader's, Node's and OpenSSL's that it has no use for" {
  local name expected found outside=() given=(HOME NODE_ENV PATH PGTZ TZ)
  local empty=(
    DYLD_FALLBACK_FRAMEWORK_PATH DYLD_FALLBACK_LIBRARY_PATH DYLD_FRAMEWORK_PATH DYLD_IMAGE_SUFFIX
    DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH DYLD_VERSIONED_FRAMEWORK_PATH DYLD_VERSIONED_LIBRARY_PATH
    NODE_COMPILE_CACHE NODE_DEBUG NODE_DEBUG_NATIVE NODE_ICU_DATA NODE_NO_WARNINGS NODE_OPTIONS NODE_PATH
    NODE_PENDING_DEPRECATION NODE_PRESERVE_SYMLINKS NODE_PRESERVE_SYMLINKS_MAIN NODE_REDIRECT_WARNINGS
    NODE_SKIP_PLATFORM_CHECK NODE_TLS_REJECT_UNAUTHORIZED NODE_V8_COVERAGE
    OPENSSL_CONF OPENSSL_CONF_INCLUDE OPENSSL_ENGINES OPENSSL_MODULES SSLKEYLOGFILE
  )
  for name in "${empty[@]}" LD_PRELOAD; do outside+=("${name}=/srv/outside"); done
  # The system's loader ends a process whose inserted library is not there, so this one is given a library that is.
  outside+=(DYLD_INSERT_LIBRARIES=/usr/lib/libSystem.B.dylib)
  run env "${outside[@]}" GA_CONFIG_TOML="${FAKE_CONFIG}" GA_PLIST_OUT="${OUT}" "${REAL_RENDERER}"
  [[ "${status}" -eq 0 ]] || { printf '%s\n' "${output}"; return 1; }
  expected="$({ printf '%s=given\n' "${given[@]}"; printf '%s=\n' "${empty[@]}"; } | sort)"
  found="$(get_plist_environment "${OUT}/com.glass-atrium.monitor.plist")"
  [[ "${found}" == "${expected}" ]] || { diff <(echo "${expected}") <(echo "${found}"); return 1; }
}

@test "the renderer writes exactly the active roster's plists" {
  # load_launchd_jobs FATALs on any LAUNCHD_JOBS label the renderer did not write
  run_render
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  local plist job rendered="" active
  for plist in "${OUT}"/com.glass-atrium.*.plist; do
    job="${plist##*/com.glass-atrium.}"
    rendered+="${job%.plist}"$'\n'
  done
  rendered="$(sort <<<"${rendered%$'\n'}")"
  active="$(get_roster LAUNCHD_JOBS)" || active=""
  active="$(sort <<<"${active}")"
  [[ -n "${active}" && "${rendered}" == "${active}" ]] \
    || { echo "rendered: ${rendered} | active roster: ${active}"; return 1; }
}

@test "the retired roster holds the three daemon labels and shares none with the active roster" {
  local active retired job
  active="$(get_roster LAUNCHD_JOBS)"
  retired="$(get_roster LAUNCHD_RETIRED_JOBS)" || { echo "lib/ga-env.sh defines no LAUNCHD_RETIRED_JOBS"; return 1; }
  for job in autoagent-daemon wiki-daemon daemon-daily-restart; do
    grep -qx -- "${job}" <<<"${retired}" || { echo "${job}: missing from the retired roster"; return 1; }
  done
  while IFS= read -r job; do
    ! grep -qx -- "${job}" <<<"${active}" || { echo "${job}: in both rosters"; return 1; }
  done <<<"${retired}"
}

@test "shell redirection in wiki-compile command is XML-escaped" {
  run_render
  [[ "${status}" -eq 0 ]]
  grep -qF "&gt;&gt; '${FAKE_HOME}/.glass-atrium/logs/wiki-daemon-loop.log' 2&gt;&amp;1" \
    "${OUT}/com.glass-atrium.wiki-compile.plist"
  # raw unescaped redirect chars must NOT survive inside the <string> value
  run grep -F ">> '${FAKE_HOME}/.glass-atrium/logs/wiki-daemon-loop.log'" "${OUT}/com.glass-atrium.wiki-compile.plist"
  [[ "${status}" -eq 1 ]]
}

@test "the wiki daemon-cycle log goes to the owner-only data-root log dir, not /tmp" {
  run_render
  [[ "${status}" -eq 0 ]]
  local plist="${OUT}/com.glass-atrium.wiki-compile.plist"
  grep -qF "(umask 077 &amp;&amp; mkdir -p '${FAKE_HOME}/.glass-atrium/logs')" "${plist}"
  run grep -F '/tmp/wiki-daemon-loop.log' "${plist}"
  [[ "${status}" -eq 1 ]]
}

@test "every StandardOutPath and StandardErrorPath sits in the owner-only data-root log dir, none in /tmp" {
  run_render
  [[ "${status}" -eq 0 ]]
  local plist path n=0
  for plist in "${OUT}"/com.glass-atrium.*.plist; do
    [[ "${plist}" == *com.glass-atrium.monitor.plist ]] && continue # the monitor logs to [paths].log_root
    while IFS= read -r path; do
      n=$((n + 1))
      [[ "${path}" == "${FAKE_HOME}/.glass-atrium/logs/"* ]] || { echo "${plist##*/}: ${path}"; return 1; }
    done < <(awk '/<key>Standard(Out|Error)Path<\/key>/ { getline; gsub(/^[[:space:]]*<string>|<\/string>[[:space:]]*$/, ""); print }' "${plist}")
  done
  [[ "${n}" -ge 8 ]] || { echo "read ${n} log paths"; return 1; }
  run grep -l '<string>/tmp/' "${OUT}"/com.glass-atrium.*.plist
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
}

@test "missing config -> named exit 3" {
  GA_CONFIG_TOML="${SANDBOX}/no-such-config.toml" GA_PLIST_OUT="${OUT}" run "${REAL_RENDERER}"
  [[ "${status}" -eq 3 ]]
  [[ "${output}" == *"config not found"* ]]
}

@test "authoring-user path in a foreign-user config -> leak gate exit 6" {
  # corrupt one path key with the REAL home while target_home stays fake —
  # the foreign-render leak gate must refuse the mixed output
  sed "s|^log_root = .*|log_root = \"${HOME}/.claude/logs\"|" \
    "${FAKE_CONFIG}" >"${FAKE_CONFIG}.mixed"
  mv -f "${FAKE_CONFIG}.mixed" "${FAKE_CONFIG}"
  run_render
  [[ "${status}" -eq 6 ]]
  [[ "${output}" == *"leaked into foreign render"* ]]
}

@test "renderer never invokes launchctl (render-only contract)" {
  # static pin: the render path must stay file-write only; loading is manual.
  # launchctl may appear ONLY in comment lines — code lines must have zero hits
  run grep -v '^[[:space:]]*#' "${REAL_RENDERER}"
  [[ "${output}" != *"launchctl"* ]]
}

# An intermediate `[[ ]]` is non-gating under bash 3.2 (the macOS default) while CI's
# bash 5.3 gates it (measured: 3.2.57 vs 5.3.9, bats 1.13.0 on both legs) — the tests
# below carry `|| return 1` on every gating assertion.

@test "rendered PATH carries the Homebrew bin dir (config-derived from claude_bin)" {
  # Point node_bin at a NON-Homebrew dir so NODE_DIR alone cannot supply
  # /opt/homebrew/bin — the fix must derive it from [paths].claude_bin's dirname.
  # RED before the fix: PATH_VALUE had only NODE_DIR + /usr/local/bin + system dirs,
  # so tmux/claude/bun/lsof could not resolve under launchd (daily restarts died).
  sed -e 's|^node_bin = .*|node_bin = "/opt/ga-nonbrew/bin/node"|' \
    -e 's|^claude_bin = .*|claude_bin = "/opt/homebrew/bin/claude"|' \
    "${FAKE_CONFIG}" >"${FAKE_CONFIG}.brew"
  mv -f "${FAKE_CONFIG}.brew" "${FAKE_CONFIG}"
  GA_SKIP_DEP_PROBE=1 GA_CONFIG_TOML="${FAKE_CONFIG}" GA_PLIST_OUT="${OUT}" run "${REAL_RENDERER}"
  [[ "${status}" -eq 0 ]] || return 1
  # every plist's PATH must carry the Homebrew bin dir (from claude_bin's dirname)
  run grep -RlF '/opt/homebrew/bin' "${OUT}"
  [[ "${#lines[@]}" -eq "${ACTIVE_COUNT}" ]] || return 1
  # inside the monitor plist's PATH string specifically (positive control), and the
  # configured non-brew node dir still leads the PATH (the strongest discriminator)
  run grep -A1 '<key>PATH</key>' "${OUT}/com.glass-atrium.monitor.plist"
  [[ "${output}" == *'/opt/ga-nonbrew/bin:/opt/homebrew/bin:'* ]] || return 1
}

@test "claude_bin absent -> PATH falls back to /opt/homebrew/bin (inert on Intel)" {
  # Drop the claude_bin key entirely; the fallback must still list the canonical
  # Homebrew bin dir (a non-existent dir is simply ignored by launchd).
  sed -e '/^claude_bin = /d' \
    -e 's|^node_bin = .*|node_bin = "/opt/ga-nonbrew/bin/node"|' \
    "${FAKE_CONFIG}" >"${FAKE_CONFIG}.nobrew"
  mv -f "${FAKE_CONFIG}.nobrew" "${FAKE_CONFIG}"
  GA_SKIP_DEP_PROBE=1 GA_CONFIG_TOML="${FAKE_CONFIG}" GA_PLIST_OUT="${OUT}" run "${REAL_RENDERER}"
  [[ "${status}" -eq 0 ]] || return 1
  run grep -RlF '/opt/homebrew/bin' "${OUT}"
  [[ "${#lines[@]}" -eq "${ACTIVE_COUNT}" ]] || return 1
}

@test "dependency probe is WARN-only + honors same-host gate and GA_SKIP_DEP_PROBE" {
  # Build a SAME-HOST config (target_home under the REAL $HOME) so the probe's
  # same-host gate is active, then assert the render still SUCCEEDS (never die) and
  # that GA_SKIP_DEP_PROBE=1 fully silences the probe (no WARN, no probe log).
  local same_host_cfg="${SANDBOX}/config.samehost.toml"
  sed -e "s|\${HOME}|${HOME}|g" \
    -e 's|^timezone = .*|timezone = "Asia/Seoul"|' \
    "${TEMPLATE}" >"${same_host_cfg}"
  GA_SKIP_DEP_PROBE=1 GA_CONFIG_TOML="${same_host_cfg}" GA_PLIST_OUT="${OUT}" run "${REAL_RENDERER}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"WARN:"* ]] || return 1
  [[ "${output}" != *"dependency probe:"* ]] || return 1
}

@test "same-host render runs the probe (WARN-only positive path, still exit 0)" {
  # The silence-only tests above cover the two SKIP branches (kill-switch + foreign
  # gate) but never let the probe body RUN — a regression making it die would go
  # uncaught. Here a SAME-HOST render (RENDER_HOME == real $HOME) WITHOUT the
  # kill-switch opens the probe, so it executes and must still exit 0.
  # Machine-independent: with the probe running, EXACTLY one branch logs — a 'WARN:'
  # on any unresolved tool, or the all-resolve 'dependency probe:' line — so the OR
  # holds on any host regardless of which of tmux/claude/bun/lsof are installed.
  local same_host_cfg="${SANDBOX}/config.samehost.toml"
  sed -e "s|\${HOME}|${HOME}|g" \
    -e 's|^timezone = .*|timezone = "Asia/Seoul"|' \
    "${TEMPLATE}" >"${same_host_cfg}"
  GA_CONFIG_TOML="${same_host_cfg}" GA_PLIST_OUT="${OUT}" run "${REAL_RENDERER}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"WARN:"* || "${output}" == *"dependency probe:"* ]] || return 1
}

@test "foreign-user render never triggers the dependency probe (the render-only path stays intact)" {
  # The default fake-user render is FOREIGN (FAKE_HOME != real $HOME); the probe must
  # self-skip there regardless of the kill-switch, so no probe output ever appears.
  run_render
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"WARN:"* ]] || return 1
  [[ "${output}" != *"dependency probe:"* ]] || return 1
}

@test "glass-atrium render-plists subcommand renders into GA_PLIST_OUT (wiring)" {
  [[ -f "${REAL_GA}" ]] || skip "glass-atrium not found: ${REAL_GA}"
  GA_CONFIG_TOML="${FAKE_CONFIG}" GA_PLIST_OUT="${OUT}" run "${REAL_GA}" render-plists
  [[ "${status}" -eq 0 ]]
  run find "${OUT}" -name 'com.glass-atrium.*.plist'
  [[ "${#lines[@]}" -eq "${ACTIVE_COUNT}" ]]
  # the wired path inherits the leak gate: zero authoring-user paths
  run grep -RF "${HOME}" "${OUT}"
  [[ "${status}" -eq 1 ]]
}

@test "a failed render deletes its temp plist under an absolute out dir" {
  local broken="${SANDBOX}/broken.toml"
  # An out-of-range schedule fails the wiki-compile render after its temp plist exists.
  sed -e 's|^time = "04:50"|time = "99:99"|' "${FAKE_CONFIG}" >"${broken}"

  GA_CONFIG_TOML="${broken}" GA_PLIST_OUT="${OUT}" run "${REAL_RENDERER}"
  [[ "${status}" -eq 4 ]] || { echo "absolute out: rc=${status} ${output}"; return 1; }
  run find "${OUT}" -name '*.ga-render.*'
  [[ -z "${output}" ]] || { echo "absolute out: the temp outlived the failed render: ${output}"; return 1; }
}

@test "a failed render deletes its temp plist under a cwd-relative out dir" {
  local broken="${SANDBOX}/broken.toml" cwd="${SANDBOX}/cwd"
  sed -e 's|^time = "04:50"|time = "99:99"|' "${FAKE_CONFIG}" >"${broken}"
  mkdir -p "${cwd}"

  run bash -c 'cd -- "$1" && GA_CONFIG_TOML="$2" GA_PLIST_OUT=rel "$3"' _ "${cwd}" "${broken}" "${REAL_RENDERER}"
  [[ "${status}" -eq 4 ]] || { echo "relative out: rc=${status} ${output}"; return 1; }
  run find "${cwd}/rel" -name '*.ga-render.*'
  [[ -z "${output}" ]] || { echo "relative out: the temp outlived the failed render: ${output}"; return 1; }
}

# The <string> after `-c` in a rendered plist, XML-unescaped.
plist_c_command() {
  awk '/<string>-c<\/string>/ { getline; print; exit }
       /<string>-lc<\/string>/ { getline; print; exit }' "$1" \
    | sed -e 's|^[[:space:]]*<string>||' -e 's|</string>[[:space:]]*$||' \
      -e 's|&lt;|<|g' -e 's|&gt;|>|g' -e 's|&amp;|\&|g'
}

@test "bash -c command strings keep a root path with spaces as one word" {
  local home="${SANDBOX}/home with space" root job cmd
  root="${home}/.glass-atrium"
  sed -e "s|\${HOME}|${home}|g" \
    -e 's|^timezone = .*|timezone = "Asia/Seoul"|' \
    "${TEMPLATE}" >"${FAKE_CONFIG}"
  run_render
  [[ "${status}" -eq 0 ]] || { printf '%s\n' "${output}"; return 1; }
  # Stub every script the commands name; each records that it ran.
  mkdir -p "${root}/scripts" "${root}/autoagent"
  for job in scripts/pg-backup.sh autoagent/daemon-cycle.sh \
    scripts/wiki-daily-compile.sh scripts/wiki-daemon-cycle.sh; do
    printf '#!/bin/bash\nprintf "%%s\\n" "%s" >>"%s"\n' "${job}" "${SANDBOX}/ran.log" >"${root}/${job}"
    chmod +x "${root}/${job}"
  done
  # The commands write their logs under the rendered home, which is inside the sandbox.
  for job in pg-backup autoagent-cycle wiki-compile; do
    [[ -f "${OUT}/com.glass-atrium.${job}.plist" ]] || { echo "${job}: no plist was rendered"; return 1; }
    cmd="$(plist_c_command "${OUT}/com.glass-atrium.${job}.plist")"
    [[ -n "${cmd}" ]] || { echo "no -c command in ${job}"; return 1; }
    bash -c "${cmd}" || { echo "${job}: command failed: ${cmd}"; return 1; }
  done
  grep -qxF 'scripts/pg-backup.sh' "${SANDBOX}/ran.log" || return 1
  grep -qxF 'autoagent/daemon-cycle.sh' "${SANDBOX}/ran.log" || return 1
  grep -qxF 'scripts/wiki-daily-compile.sh' "${SANDBOX}/ran.log" || return 1
  grep -qxF 'scripts/wiki-daemon-cycle.sh' "${SANDBOX}/ran.log" || return 1
}
