#!/usr/bin/env bash
# bench-hook-parses.sh — count interpreter starts and wall time of the hooks one tool call fires.
#
# For each tool (Edit, Write, Bash, Agent by default) it runs every PreToolUse and PostToolUse hook
# that lib/ga-env.sh EXPECTED_HOOK_BINDINGS binds to that tool (the hooks the dispatcher itself picks:
# hooks/lib/hook-dispatch.sh hook_dispatch_select), once, with a small sample payload,
# inside a throwaway HOME / GA_DATA_ROOT. python3 and jq are wrapped by shims that count each start,
# so the table shows how many interpreter cold starts a single tool call costs and how long it takes.
#
# After a tool's per-hook rows come the same events run through the per-event dispatchers
# (hooks/dispatch-pretooluse.sh, hooks/dispatch-posttooluse.sh): one row per event and a DISPATCHED
# total, so the two wirings can be read side by side. The dispatcher parses the payload once and its
# hooks read their fields from that parse, so its rows count that parse, the programs the hooks run
# for their own logic, and the fold of several printing hooks.
#
# Read-only for the repo and the real home: every hook runs with HOME and GA_DATA_ROOT pointed at a
# temp dir that is removed on exit. Verdicts (exit codes) are printed so a change can be checked for
# "same verdict, fewer starts".
#
# Usage: scripts/bench-hook-parses.sh [--runs N] [TOOL...]
#   --runs N   repeat each hook N times and report the mean wall time (default 3)
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNS=3
TOOLS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --runs) RUNS="${2:?--runs needs a number}"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) TOOLS+=("$1"); shift ;;
  esac
done
[ "${#TOOLS[@]}" -eq 0 ] && TOOLS=(Edit Write Bash Agent)
case "${RUNS}" in ''|*[!0-9]*|0) echo "--runs must be a positive integer" >&2; exit 2 ;; esac

# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "${ROOT}/scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=../hooks/lib/hook-dispatch.sh
source "${ROOT}/hooks/lib/hook-dispatch.sh"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/bench-hook-parses.XXXXXX")"
cleanup() {
  # shellcheck disable=SC2310  # a refused path is a skipped delete, never an error
  if ga_guard_path "${TMP}"; then rm -rf -- "${TMP:?}"; fi
}
trap cleanup EXIT
mkdir -p "${TMP}/bin" "${TMP}/home" "${TMP}/data" "${TMP}/proj"
COUNT_LOG="${TMP}/starts.log"

for tool_bin in python3 jq; do
  real="$(command -v "${tool_bin}" || true)"
  [ -n "${real}" ] || continue
  cat >"${TMP}/bin/${tool_bin}" <<EOF
#!/usr/bin/env bash
printf '%s\n' "${tool_bin}" >>"${COUNT_LOG}"
exec "${real}" "\$@"
EOF
  chmod +x "${TMP}/bin/${tool_bin}"
done

payload_for() { # $1=event $2=tool
  local ti
  case "$2" in
    Edit)  ti='{"file_path":"'"${TMP}"'/proj/src/app.js","old_string":"a","new_string":"b"}' ;;
    Write) ti='{"file_path":"'"${TMP}"'/proj/src/app.js","content":"const a = 1;\n"}' ;;
    Bash)  ti='{"command":"ls -la","description":"List files"}' ;;
    Agent) ti='{"subagent_type":"general-purpose","description":"x","prompt":"Summarize the README."}' ;;
    *)     ti='{}' ;;
  esac
  local resp=''
  [ "$1" = PostToolUse ] && resp=',"tool_response":{"success":true}'
  printf '{"session_id":"bench","cwd":"%s","hook_event_name":"%s","tool_name":"%s","tool_input":%s%s}' \
    "${TMP}/proj" "$1" "$2" "${ti}" "${resp}"
}

now_ms() { python3 -I -c 'import time; print(int(time.time()*1000))'; }

# Runs script $1 RUNS times with payload $2 on stdin; sets py, jqn (starts per run), rc and ms (mean).
measure() {
  local script="$1" input="$2" t0 t1 ms_sum=0
  : >"${COUNT_LOG}"
  rc=0
  for _ in $(seq "${RUNS}"); do
    t0="$(now_ms)"
    ( cd "${TMP}/proj" && printf '%s' "${input}" | \
      env PATH="${TMP}/bin:${PATH}" HOME="${TMP}/home" GA_DATA_ROOT="${TMP}/data" \
          CLAUDE_PROJECT_DIR="${TMP}/proj" bash "${script}" >/dev/null 2>&1 ); rc=$?
    t1="$(now_ms)"
    ms_sum=$(( ms_sum + t1 - t0 ))
  done
  py=$(( $(grep -c '^python3$' "${COUNT_LOG}" || true) / RUNS ))
  jqn=$(( $(grep -c '^jq$' "${COUNT_LOG}" || true) / RUNS ))
  ms=$(( ms_sum / RUNS ))
}

printf '%-6s %-12s %-38s %5s %5s %4s %8s\n' TOOL EVENT HOOK py3 jq rc ms
for tool in "${TOOLS[@]}"; do
  tot_py=0; tot_jq=0; tot_ms=0; n=0
  for event in PreToolUse PostToolUse; do
    if ! hooks="$(hook_dispatch_select "${event}" "${tool}" "${ROOT}/lib/ga-env.sh")"; then
      echo "bench-hook-parses: no binding rows read from lib/ga-env.sh" >&2
      exit 1
    fi
    while IFS= read -r hook; do
      script="${ROOT}/hooks/${hook}"
      [ -n "${hook}" ] || continue
      [ -f "${script}" ] || continue
      measure "${script}" "$(payload_for "${event}" "${tool}")"
      printf '%-6s %-12s %-38s %5d %5d %4d %8d\n' "${tool}" "${event}" "${hook}" "${py}" "${jqn}" "${rc}" "${ms}"
      tot_py=$(( tot_py + py )); tot_jq=$(( tot_jq + jqn )); tot_ms=$(( tot_ms + ms )); n=$(( n + 1 ))
    done <<<"${hooks}"
  done
  printf '%-6s %-12s %-38s %5d %5d %4s %8d\n' "${tool}" TOTAL "(${n} hooks)" "${tot_py}" "${tot_jq}" '' "${tot_ms}"
  tot_py=0; tot_jq=0; tot_ms=0
  for event in PreToolUse PostToolUse; do
    hook=dispatch-pretooluse.sh
    [ "${event}" = PreToolUse ] || hook=dispatch-posttooluse.sh
    [ -f "${ROOT}/hooks/${hook}" ] || continue
    measure "${ROOT}/hooks/${hook}" "$(payload_for "${event}" "${tool}")"
    printf '%-6s %-12s %-38s %5d %5d %4d %8d\n' "${tool}" "${event}" "${hook}" "${py}" "${jqn}" "${rc}" "${ms}"
    tot_py=$(( tot_py + py )); tot_jq=$(( tot_jq + jqn )); tot_ms=$(( tot_ms + ms ))
  done
  printf '%-6s %-12s %-38s %5d %5d %4s %8d\n' "${tool}" DISPATCHED "(${n} hooks, in parallel)" "${tot_py}" "${tot_jq}" '' "${tot_ms}"
done
