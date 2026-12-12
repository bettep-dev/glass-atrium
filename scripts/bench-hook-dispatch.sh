#!/usr/bin/env bash
# bench-hook-dispatch.sh — per-hook wiring against the per-event dispatchers, side by side.
# Usage: bench-hook-dispatch.sh [--runs N]
#
# For each sample payload it plays the host's part both ways and prints one row:
#   per-hook  — every PreToolUse/PostToolUse hook whose binding matches the tool is started the way
#               the host starts a command hook (`sh -c '<command>'`, the payload on stdin), all in
#               parallel, and waited for;
#   dispatch  — the event's dispatcher is started once the same way, and runs those hooks itself.
# Columns: hooks matched · host launches (per-hook / dispatch) · processes that ran a program
# (strace -f, when installed; "-" otherwise) · median wall time in ms over --runs runs (default 5).
# The host is played by node when it is on PATH (a spawn with a shell per hook, as the host does),
# else by sh; the header line says which. Results measure this machine only: process start cost,
# and so the saving, differs by OS.
#
# Hermetic: every run gets a fresh sandbox HOME, GA_DATA_ROOT, TMPDIR, cwd and a dead PGHOST, so no
# hook reaches the live install, its logs or its database. Reads lib/ga-env.sh and hooks/ of this tree.
# Exit codes: 0 done · 2 usage error.
set -Eeuo pipefail
IFS=$'\n\t'

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
readonly ROOT
HOOKS="${ROOT}/hooks"
readonly HOOKS
# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "${ROOT}/scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=../hooks/lib/hook-dispatch.sh
source "${HOOKS}/lib/hook-dispatch.sh"

RUNS=5
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --runs)
      [[ "${2:-}" =~ ^[1-9][0-9]*$ ]] || {
        echo "bench-hook-dispatch: --runs needs a positive integer" >&2
        exit 2
      }
      RUNS="$2"
      shift 2
      ;;
    -h | --help)
      sed -n '2,15p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      echo "bench-hook-dispatch: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

WORK="$(mktemp -d "${TMPDIR:-/tmp}/ga-bench-dispatch.XXXXXX")"
delete_work() {
  if ga_guard_path "${WORK}"; then rm -rf -- "${WORK:?}"; fi
}
trap 'delete_work || true' EXIT

# Seconds since the epoch with sub-millisecond resolution: bash 5's EPOCHREALTIME, else perl (stock
# on macOS, ~2 ms to start), else python3. Taken outside nothing: the reader's own start lands in the
# window, the same for both modes.
now() {
  if [[ -n "${EPOCHREALTIME:-}" ]]; then
    printf '%s\n' "${EPOCHREALTIME}"
  elif command -v perl >/dev/null 2>&1; then
    perl -MTime::HiRes=time -e 'printf "%.6f\n", time'
  else
    python3 -c 'import time; print("%.6f" % time.time())'
  fi
}

# A fresh sandbox dir, printed.
new_box() {
  local box
  box="$(mktemp -d "${WORK}/box.XXXXXX")"
  mkdir -p "${box}/home" "${box}/data/logs" "${box}/data/data" "${box}/tmp" "${box}/cwd"
  printf '%s\n' "${box}"
}

# The host's part, played by node when it is installed (the host is a node program: each command hook
# is a child_process.spawn with a shell, the payload written to its stdin, stdout and stderr read back,
# all hooks of the event awaited together), else by sh with the same shape.
HOST_JS='
const { spawn } = require("child_process");
const fs = require("fs");
const payload = fs.readFileSync(process.argv[1]);
const run = (cmd) => new Promise((done) => {
  const child = spawn(cmd, { shell: true, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  child.on("close", (code) => done({ code, out, err }));
  child.stdin.on("error", () => {});
  child.stdin.end(payload);
});
Promise.all(process.argv.slice(2).map(run)).then(() => process.exit(0));
'
HOST="sh"
command -v node >/dev/null 2>&1 && HOST="node"

# $1=mode (per-hook|dispatch) $2=event $3=payload file $4=box; the hook names are read from NAMES
# (one per line).
play() {
  local mode="$1" event="$2" payload="$3" box="$4" name dispatcher
  local -a cmds=()
  cd "${box}/cwd"
  export HOME="${box}/home" GA_DATA_ROOT="${box}/data" TMPDIR="${box}/tmp" PGHOST="${box}/no-pg-socket"
  if [[ "${mode}" == "dispatch" ]]; then
    if [[ "${event}" == "PreToolUse" ]]; then dispatcher=dispatch-pretooluse.sh; else dispatcher=dispatch-posttooluse.sh; fi
    cmds=("'${HOOKS}/${dispatcher}'")
  else
    local IFS=$'\n'
    for name in ${NAMES}; do
      cmds+=("'${HOOKS}/${name}'")
    done
  fi
  if [[ "${HOST}" == "node" ]]; then
    node -e "${HOST_JS}" "${payload}" "${cmds[@]}" >/dev/null 2>&1 || true
    return 0
  fi
  for name in "${cmds[@]}"; do
    sh -c "${name}" <"${payload}" >/dev/null 2>&1 &
  done
  wait || true
}

# Prints the median of the numbers on stdin.
median() {
  LC_ALL=C sort -n | awk '{ v[NR] = $1 } END { if (NR % 2) print v[(NR + 1) / 2]; else print (v[NR / 2] + v[NR / 2 + 1]) / 2 }'
}

# $1=mode $2=event $3=payload file → total processes started (strace -f distinct pids), or "-".
count_procs() {
  command -v strace >/dev/null 2>&1 || {
    printf '%s\n' "-"
    return 0
  }
  local box trace
  box="$(new_box)"
  trace="${box}/strace.out"
  env HOOKS="${HOOKS}" NAMES="${NAMES}" HOST="${HOST}" HOST_JS="${HOST_JS}" strace -f -qq -e trace=execve -o "${trace}" \
    bash -c "$(declare -f play)"'; play "$@"' _ "$1" "$2" "$3" "${box}" >/dev/null 2>&1 || true
  # processes = distinct pids that ran an execve, the node host itself and its threads excluded
  awk '/execve\(/ && / = 0$/ { print $1 }' "${trace}" | LC_ALL=C sort -u | wc -l | tr -d ' '
}

SAMPLES=(
  "PreToolUse	Bash	{\"session_id\":\"bench\",\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"Bash\",\"cwd\":\"/\",\"tool_input\":{\"command\":\"ls -la\"}}"
  "PreToolUse	Write	{\"session_id\":\"bench\",\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"Write\",\"cwd\":\"/\",\"tool_input\":{\"file_path\":\"/nonexistent-ga-bench/x.py\",\"content\":\"x = 1\\n\"}}"
  "PreToolUse	Agent	{\"session_id\":\"bench\",\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"Agent\",\"cwd\":\"/\",\"tool_input\":{\"subagent_type\":\"general-purpose\",\"description\":\"look\",\"prompt\":\"Read the README.\"}}"
  "PreToolUse	Read	{\"session_id\":\"bench\",\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"Read\",\"cwd\":\"/\",\"tool_input\":{\"file_path\":\"/etc/hosts\"}}"
  "PostToolUse	Edit	{\"session_id\":\"bench\",\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Edit\",\"cwd\":\"/\",\"tool_input\":{\"file_path\":\"/nonexistent-ga-bench/a.txt\",\"old_string\":\"a\",\"new_string\":\"b\"},\"tool_response\":{}}"
  "PostToolUse	Bash	{\"session_id\":\"bench\",\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Bash\",\"cwd\":\"/\",\"tool_input\":{\"command\":\"ls\"},\"tool_response\":{\"stdout\":\"a\"}}"
)

printf 'host played by: %s · runs per cell: %s\n' "${HOST}" "${RUNS}"
printf '%-12s %-6s %5s %13s %15s %17s\n' "event" "tool" "hooks" "launches" "processes" "wall ms (median)"
printf '%-12s %-6s %5s %13s %15s %17s\n' "" "" "" "per-hook/disp" "per-hook/disp" "per-hook/disp"
total_before=0
total_after=0
for sample in "${SAMPLES[@]}"; do
  IFS=$'\t' read -r event tool payload_json <<<"${sample}"
  payload="${WORK}/payload.json"
  printf '%s' "${payload_json}" >"${payload}"
  NAMES="$(hook_dispatch_select "${event}" "${tool}" "${ROOT}/lib/ga-env.sh")"
  hooks="$(printf '%s\n' "${NAMES}" | grep -c . || true)"
  ((hooks > 0)) || continue
  before_times=""
  after_times=""
  for ((r = 0; r < RUNS; r++)); do
    # alternate the order so neither mode always runs on a warm cache
    for mode in per-hook dispatch; do
      if ((r % 2)); then
        [[ "${mode}" == "per-hook" ]] && mode=dispatch || mode=per-hook
      fi
      box="$(new_box)"
      t0="$(now)"
      (play "${mode}" "${event}" "${payload}" "${box}")
      t1="$(now)"
      ms="$(awk -v a="${t0}" -v b="${t1}" 'BEGIN { printf "%.1f", (b - a) * 1000 }')"
      if [[ "${mode}" == "per-hook" ]]; then before_times+="${ms}"$'\n'; else after_times+="${ms}"$'\n'; fi
    done
  done
  before_ms="$(printf '%s' "${before_times}" | median)"
  after_ms="$(printf '%s' "${after_times}" | median)"
  total_before="$(awk -v a="${total_before}" -v b="${before_ms}" 'BEGIN { print a + b }')"
  total_after="$(awk -v a="${total_after}" -v b="${after_ms}" 'BEGIN { print a + b }')"
  procs_before="$(count_procs per-hook "${event}" "${payload}")"
  procs_after="$(count_procs dispatch "${event}" "${payload}")"
  printf '%-12s %-6s %5s %13s %15s %17s\n' "${event}" "${tool}" "${hooks}" "${hooks}/1" \
    "${procs_before}/${procs_after}" "${before_ms}/${after_ms}"
done
printf 'sum of medians: per-hook %s ms, dispatch %s ms (runs per cell: %s)\n' "${total_before}" "${total_after}" "${RUNS}"
