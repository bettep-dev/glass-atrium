#!/usr/bin/env bats
# agent-tracker.bats — characterization safety-net pinning the write contract of
# the agent-tracker.sh -> _pg_dual_write.py SINGLE-ROW path, so an interpreter-
# consolidation refactor (drop the redundant outer `python3 -c` envelope wrapper +
# collapse the 4x hook_get_field field-extract spawns into ONE parse pass) can be
# proven behavior-equivalent against CURRENT (double-interpreter) code:
#
#   1. WRITE-CONTRACT — a SubagentStart and a SubagentStop fire each land exactly
#      one core.agent_events row carrying the correct (event_name, agent_id,
#      agent_type) key. This is the row shape the refactor must keep byte-identical.
#   2. UPSERT idempotency — re-firing the SAME event with a FIXED event_ts hits the
#      agent_events_dedup UNIQUE(event_ts, agent_id, event_name) arbiter (ON
#      CONFLICT DO NOTHING), never doubling the row. event_ts is pinned via a `date`
#      shim on PATH — the hook sources its timestamp from `date +%Y-%m-%dT%H:%M:%S%z`,
#      so without the shim two fires crossing a wall-clock second would land two
#      rows and mask the arbiter.
#   3. PERF-INVARIANT — the consolidated hook fires exactly 2 python3 subprocesses
#      per event (1 parse pass + 1 writer helper), down from 5 in the pre-refactor
#      double-interpreter path (3x hook_get_field + 1 envelope wrapper + 1 writer).
#
# ISOLATION (non-negotiable): _pg_dual_write.py connects host/port-less via
# psycopg.connect("dbname=glass_atrium"), so PGHOST/PGPORT redirect every write in
# the hook chain to an EPHEMERAL single-file cluster (private Unix socket, no TCP) —
# never the production /tmp glass_atrium. eph_assert_isolated (lib/ephemeral-pg.bash)
# proves it without reading production: every psycopg connection the recorder logged
# targeted this cluster, as many as the fires opened.
#
# HOME override: agent-tracker writes no artifact under HOME, but HOME is repointed
# to a temp dir for parity + safety, and PYTHONPATH carries the REAL PEP 370 user
# site-packages (captured before the override) to keep the psycopg import alive.

# shellcheck source=SCRIPTDIR/lib/ephemeral-pg.bash disable=SC2154
source "${BATS_TEST_DIRNAME}/lib/ephemeral-pg.bash"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

# BATS_TEST_DIRNAME is assigned by the bats runtime (SC2154 false positive).
# shellcheck disable=SC2154
setup_file() {
  # Every test here shares the one per-file database → no parallel tests within this file.
  export BATS_NO_PARALLELIZE_WITHIN_FILE=true
  # Required tooling — absent → skip the whole file gracefully (portable), set
  # via a marker each test's setup() reads (setup_file cannot skip directly).
  local bin
  for bin in initdb pg_ctl createdb psql python3; do
    if ! command -v "${bin}" >/dev/null 2>&1; then
      export EPH_SKIP="missing required tool: ${bin} (PostgreSQL client/server + python3)"
      return 0
    fi
  done

  export EPH_DB="glass_atrium"
  # Distinctive fixture agent id — production agent_ids are opaque hashes, so this
  # literal can never collide with a live row.
  export EPH_AID="bats-eph-agtracker-fixture-aid"
  export EPH_ATYPE="glass-atrium-dev-shell"

  export EPH_DATADIR="${BATS_FILE_TMPDIR}/pgdata"
  export EPH_SOCKDIR="${BATS_FILE_TMPDIR}/sock"
  # A distinct port from cost-tracker-dualwrite.bats (55432) — listen_addresses=''
  # means the port only names the socket file, so a distinct value avoids any
  # confusion if both suites run against sockets in a shared parent tmp.
  export EPH_PORT="55433"
  export EPH_HOME="${BATS_FILE_TMPDIR}/home"
  mkdir -p "${EPH_HOME}"

  # Fixed-timestamp `date` shim dir — pins the hook's event_ts so the UPSERT
  # arbiter is stable across re-fires (see file header rationale). Prepended to
  # PATH only inside _fire_agent, so it shadows `date` for the hook alone.
  export EPH_SHIMDIR="${BATS_FILE_TMPDIR}/shim"
  mkdir -p "${EPH_SHIMDIR}"
  # Mirrors the real `date +%Y-%m-%dT%H:%M:%S%z` output format (+HHMM offset, no
  # colon) so the text -> timestamptz(6) cast path is exercised faithfully.
  cat >"${EPH_SHIMDIR}/date" <<'SH'
#!/usr/bin/env bash
printf '%s\n' '2026-07-12T00:00:00+0000'
SH
  chmod +x "${EPH_SHIMDIR}/date"

  # Real user site-packages (psycopg, PEP 370) — captured BEFORE the HOME override
  # so the import survives under the temp HOME.
  export EPH_USER_SITE
  EPH_USER_SITE="$(python3 -m site --user-site)"

  export EPH_HOOK_SH
  EPH_HOOK_SH="$(cd "${BATS_TEST_DIRNAME}/.." && pwd)/agent-tracker.sh"

  eph_pg_start "${EPH_DATADIR}" "${EPH_SOCKDIR}" "${EPH_PORT}" "${EPH_DB}" || return 1
}

teardown_file() {
  if [[ -n "${EPH_SKIP:-}" ]]; then
    return 0
  fi
  eph_pg_stop "${EPH_DATADIR}"
}

setup() {
  # Explicit if — a trailing `[[ ... ]] && skip` returns the failing test's exit
  # when EPH_SKIP is empty (bats reads setup()'s status), spuriously failing.
  if [[ -n "${EPH_SKIP:-}" ]]; then
    skip "${EPH_SKIP}"
  fi
  export GA_BATS_PG_RECORD="${BATS_TEST_TMPDIR:?}/pg-connect.log"
  STARTED_PIDS=()
}

teardown() {
  local pid
  for pid in "${STARTED_PIDS[@]:-}"; do
    [[ -n "${pid}" ]] && kill -KILL "${pid}" 2>/dev/null
  done
  true
}

# Scratch repo with one linked worktree, both under the test tmpdir; sets REPO and WT (canonical
# spelling, the one lsof reports) and sandboxes the writer-lock store the hook reads.
_make_worktree() {
  local tmp
  tmp="$(cd -P -- "${BATS_TEST_TMPDIR}" && pwd -P)"
  REPO="${tmp}/repo"
  WT="${tmp}/wt"
  export WORKTREE_LOCK_DIR="${tmp}/locks"
  git init -q -b main "${REPO}"
  git -C "${REPO}" -c user.email=t@example.invalid -c user.name=t commit -q --allow-empty -m init
  git -C "${REPO}" worktree add -q -b feat "${WT}"
  mkdir -p "${WT}/sub"
}

# The writer lock on worktree root $1 for holder $2, taken by the PreToolUse arm's own acquire.
_hold_lock() {
  (
    # shellcheck source=/dev/null
    source "${BATS_TEST_DIRNAME}/../lib/worktree-lock.sh"
    worktree_lock_dir_for "${1}"
    worktree_lock_acquire "${worktree_lock_dir_out}" "${2}"
    [[ "${worktree_lock_state}" == "acquired" ]]
  )
}

# Starts `sleep` with its cwd at $1; returns once lsof sees that cwd.
_start_inside() {
  local dir="${1}" pid tries=0
  (cd -- "${dir}" && exec sleep 300) </dev/null >/dev/null 2>&1 3>&- &
  pid=$!
  STARTED_PIDS+=("${pid}")
  until [[ "$(lsof -a -p "${pid}" -d cwd -Fn 2>/dev/null)" == *"n${dir}"* ]]; do
    tries=$((tries + 1))
    ((tries < 50)) || { echo "process ${pid} never reached ${dir}"; return 1; }
    sleep 0.1
  done
  INSIDE_PID="${pid}"
}

# Fires SubagentStop for $1 and prints the hook's stderr only.
_stop_agent_stderr() {
  local stdin_json
  stdin_json="$(printf '{"hook_event_name":"SubagentStop","agent_id":"%s","agent_type":"%s"}' \
    "${1}" "${EPH_ATYPE}")"
  # shellcheck disable=SC2016  # $1/$2 expand in the child shell
  env PATH="${EPH_SHIMDIR}:${PATH}" HOME="${EPH_HOME}" GA_DATA_ROOT="${EPH_HOME}/.glass-atrium" PYTHONPATH="${EPH_PG_RECORDER_DIR}:${EPH_USER_SITE}" \
    PGHOST="${EPH_SOCKDIR}" PGPORT="${EPH_PORT}" \
    bash -c 'printf "%s" "$1" | "$2" 2>&1 >/dev/null' _ "${stdin_json}" "${EPH_HOOK_SH}"
}

# Query the EPHEMERAL cluster (explicit -h/-p override any ambient env).
_eph_q() {
  psql -h "${EPH_SOCKDIR}" -p "${EPH_PORT}" -d "${EPH_DB}" -tAqc "${1}"
}

# Ordered projection of the full row identity — a stable snapshot for the
# idempotency equality check (independent of the auto-assigned id).
_eph_snapshot() {
  _eph_q "SELECT string_agg(
            event_ts::text || '|' || event_name || '|' || agent_id || '|' || agent_type,
            ',' ORDER BY event_ts, event_name)
          FROM core.agent_events;"
}

# Fire the agent-tracker hook once, redirected to the ephemeral cluster with the
# fixed-timestamp date shim on PATH. Args: $1=event_name $2=agent_id $3=agent_type.
# Positional args into `bash -c` avoid any interpolation injection.
_fire_agent() {
  local event_name="${1}" agent_id="${2}" agent_type="${3}"
  local stdin_json
  stdin_json="$(printf '{"hook_event_name":"%s","agent_id":"%s","agent_type":"%s"}' \
    "${event_name}" "${agent_id}" "${agent_type}")"
  env PATH="${EPH_SHIMDIR}:${PATH}" HOME="${EPH_HOME}" GA_DATA_ROOT="${EPH_HOME}/.glass-atrium" PYTHONPATH="${EPH_PG_RECORDER_DIR}:${EPH_USER_SITE}" \
    PGHOST="${EPH_SOCKDIR}" PGPORT="${EPH_PORT}" \
    bash -c 'printf "%s" "$1" | "$2" 2>/dev/null' _ "${stdin_json}" "${EPH_HOOK_SH}"
}

@test "write-contract: SubagentStart + SubagentStop each land one agent_events row with correct keys" {
  _eph_q "TRUNCATE core.agent_events;" || return 1

  _fire_agent "SubagentStart" "${EPH_AID}" "${EPH_ATYPE}" || return 1
  _fire_agent "SubagentStop" "${EPH_AID}" "${EPH_ATYPE}" || return 1

  local rows starts stops keyed
  rows="$(_eph_q "SELECT count(*) FROM core.agent_events;")" || return 1
  starts="$(_eph_q "SELECT count(*) FROM core.agent_events WHERE event_name = 'SubagentStart';")" || return 1
  stops="$(_eph_q "SELECT count(*) FROM core.agent_events WHERE event_name = 'SubagentStop';")" || return 1
  keyed="$(_eph_q "SELECT count(*) FROM core.agent_events WHERE agent_id = '${EPH_AID}' AND agent_type = '${EPH_ATYPE}';")" || return 1

  # Distinct event_name → distinct arbiter → two rows for the one agent id.
  [[ "${rows}" -eq 2 ]] || { echo "row count ${rows} != 2" >&2; return 1; }
  [[ "${starts}" -eq 1 ]] || { echo "SubagentStart rows ${starts} != 1" >&2; return 1; }
  [[ "${stops}" -eq 1 ]] || { echo "SubagentStop rows ${stops} != 1" >&2; return 1; }
  [[ "${keyed}" -eq 2 ]] || { echo "agent_id/agent_type mismatch: ${keyed} != 2" >&2; return 1; }

  eph_assert_isolated 2 || return 1
}

@test "UPSERT idempotency: re-firing SubagentStart with a fixed event_ts never doubles the row" {
  _eph_q "TRUNCATE core.agent_events;" || return 1

  _fire_agent "SubagentStart" "${EPH_AID}" "${EPH_ATYPE}" || return 1
  local snap1
  snap1="$(_eph_snapshot)" || return 1

  _fire_agent "SubagentStart" "${EPH_AID}" "${EPH_ATYPE}" || return 1
  local snap2
  snap2="$(_eph_snapshot)" || return 1

  # Same (event_ts, agent_id, event_name) row, unchanged payload — DO NOTHING.
  [[ "${snap1}" == "${snap2}" ]] || { echo "snapshot changed: fire1=[${snap1}] fire2=[${snap2}]" >&2; return 1; }

  local rows
  rows="$(_eph_q "SELECT count(*) FROM core.agent_events;")" || return 1
  [[ "${rows}" -eq 1 ]] || { echo "rows doubled: ${rows} != 1 (arbiter DO NOTHING failed)" >&2; return 1; }

  eph_assert_isolated 2 || return 1
}

@test "perf-invariant: consolidated agent-tracker fires exactly 2 python3 subprocesses per fire (was 5)" {
  _eph_q "TRUNCATE core.agent_events;" || return 1

  # Count EVERY python3 invocation via a counting shim on PATH. The pre-refactor
  # double-interpreter path fired 5 per event (3x hook_get_field field-extract + 1
  # envelope-building `python3 -c` wrapper + 1 writer helper); the consolidated
  # single-parse path MUST collapse it to 2 (1 parse pass + 1 writer helper). The
  # shim `exec`s the real python3 so behavior is unchanged, only counted. The
  # fixed-timestamp `date` shim (EPH_SHIMDIR) rides after shimbin on PATH so the
  # landed row stays deterministic without shadowing the python3 counter.
  local shimbin="${BATS_TEST_TMPDIR}/perfshim"
  local countfile="${BATS_TEST_TMPDIR}/py3.count"
  local real_py3
  real_py3="$(command -v python3)"
  mkdir -p "${shimbin}"
  : >"${countfile}"
  cat >"${shimbin}/python3" <<EOF
#!/usr/bin/env bash
printf 'x' >>"${countfile}"
exec "${real_py3}" "\$@"
EOF
  chmod +x "${shimbin}/python3"

  local stdin_json
  stdin_json="$(printf '{"hook_event_name":"SubagentStart","agent_id":"%s","agent_type":"%s"}' \
    "${EPH_AID}" "${EPH_ATYPE}")"
  env PATH="${shimbin}:${EPH_SHIMDIR}:${PATH}" HOME="${EPH_HOME}" GA_DATA_ROOT="${EPH_HOME}/.glass-atrium" PYTHONPATH="${EPH_PG_RECORDER_DIR}:${EPH_USER_SITE}" \
    PGHOST="${EPH_SOCKDIR}" PGPORT="${EPH_PORT}" \
    bash -c 'printf "%s" "$1" | "$2" 2>/dev/null' _ "${stdin_json}" "${EPH_HOOK_SH}" || return 1

  local py3_calls
  py3_calls="$(wc -c <"${countfile}" | tr -d '[:space:]')"
  [[ "${py3_calls}" -eq 2 ]] || { echo "python3 subprocess count ${py3_calls} != 2 (was 5 pre-consolidation)" >&2; return 1; }

  # The single parse+write path still lands the one agent_events row.
  local rows
  rows="$(_eph_q "SELECT count(*) FROM core.agent_events;")" || return 1
  [[ "${rows}" -eq 1 ]] || { echo "row count ${rows} != 1 (single-row write dropped)" >&2; return 1; }

  eph_assert_isolated 1 || return 1
}

@test "the isolation check fails when the hook is pointed at the default socket" {
  _eph_q "TRUNCATE core.agent_events;" || return 1
  local stdin_json rows
  local hook_env=(PATH="${EPH_SHIMDIR}:${PATH}" HOME="${EPH_HOME}" GA_DATA_ROOT="${EPH_HOME}/.glass-atrium"
    PYTHONPATH="${EPH_PG_RECORDER_DIR}:${EPH_USER_SITE}")
  stdin_json="$(printf '{"hook_event_name":"SubagentStart","agent_id":"%s","agent_type":"%s"}' \
    "${EPH_AID}" "${EPH_ATYPE}")"

  # The break reaches no server only while the recorder refuses before connecting: prove it loads
  # under the exact environment the break fires with.
  run env -u PGHOST -u PGPORT "${hook_env[@]}" python3 -c \
    'import psycopg; raise SystemExit(0 if getattr(psycopg.connect.__func__, "ga_bats_pg_recorder", False) else 1)'
  [[ "${status}" -eq 0 ]] || {
    echo "sandbox recorder not loaded (status ${status}): ${output}"
    return 1
  }

  # deliberate break: no PGHOST/PGPORT → the hook's psycopg target is the default socket
  # shellcheck disable=SC2016  # $1/$2 expand in the child shell
  env -u PGHOST -u PGPORT "${hook_env[@]}" \
    bash -c 'printf "%s" "$1" | "$2" 2>/dev/null' _ "${stdin_json}" "${EPH_HOOK_SH}" || true

  run eph_assert_isolated 0
  [[ "${status}" -eq 1 && "${output}" == *"ISOLATION BREACH"*"refuse host= "* ]] || {
    echo "isolation check status ${status}, want 1 naming the refused default-socket target: ${output}"
    return 1
  }
  rows="$(_eph_q "SELECT count(*) FROM core.agent_events;")" || return 1
  [[ "${rows}" -eq 0 ]] || {
    echo "the refused write landed ${rows} rows in the sandbox"
    return 1
  }
}

@test "the isolation check fails when a fire bypasses the sandbox recorder" {
  _eph_q "TRUNCATE core.agent_events;" || return 1
  local stdin_json foreign="${BATS_TEST_TMPDIR:?}/foreign-sock"
  mkdir -p "${foreign}"
  _fire_agent "SubagentStart" "${EPH_AID}" "${EPH_ATYPE}" || return 1
  stdin_json="$(printf '{"hook_event_name":"SubagentStop","agent_id":"%s","agent_type":"%s"}' \
    "${EPH_AID}" "${EPH_ATYPE}")"

  # deliberate break: no recorder on PYTHONPATH and a foreign, server-less socket dir
  # shellcheck disable=SC2016  # $1/$2 expand in the child shell
  env PATH="${EPH_SHIMDIR}:${PATH}" HOME="${EPH_HOME}" GA_DATA_ROOT="${EPH_HOME}/.glass-atrium" PYTHONPATH="${EPH_USER_SITE}" PGHOST="${foreign}" \
    bash -c 'printf "%s" "$1" | "$2" 2>/dev/null' _ "${stdin_json}" "${EPH_HOOK_SH}" || true

  run eph_assert_isolated 2
  [[ "${status}" -eq 1 && "${output}" == *"ISOLATION BREACH"*"recorded 1"* ]] || {
    echo "isolation check status ${status}, want 1 for a fire the recorder never saw: ${output}"
    return 1
  }
}

@test "SubagentStop lists a process still running in the stopped agent's worktree and stops nothing" {
  _make_worktree || return 1
  _hold_lock "${WT}" "${EPH_AID}" || return 1
  _start_inside "${WT}/sub" || return 1

  run _stop_agent_stderr "${EPH_AID}"

  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output}"; return 1; }
  [[ "${output}" == *"ORPHAN-ADV-001"* ]] || { echo "no orphan advisory: ${output}"; return 1; }
  [[ "${output}" == *"pid=${INSIDE_PID} cmd=sleep cwd=${WT}/sub"* ]] || { echo "process line missing: ${output}"; return 1; }
  [[ "${output}" == *"--apply keeps the worktree while a process is inside"*"prune-worktrees.sh ${WT}"* ]] \
    || { echo "close-out pointer missing: ${output}"; return 1; }
  [[ "${output}" == *"may belong to a live agent that holds no lock"*"the close-out script stops none"* ]] \
    || { echo "live-agent caveat missing: ${output}"; return 1; }
  kill -0 "${INSIDE_PID}" || { echo "the listing stopped the process"; return 1; }
  [[ -d "${WT}/sub" ]] || { echo "the listing removed the worktree"; return 1; }
}

@test "the orphan listing shows at most ten processes and counts the rest" {
  _make_worktree || return 1
  _hold_lock "${WT}" "${EPH_AID}" || return 1
  local lines
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    _start_inside "${WT}" || return 1
  done

  run _stop_agent_stderr "${EPH_AID}"

  lines="$(grep -c '^  pid=' <<<"${output}" || true)"
  [[ "${lines}" -eq 10 ]] || { echo "${lines} process lines, want 10: ${output}"; return 1; }
  [[ "${output}" == *"and 2 more"* ]] || { echo "the remainder is not counted: ${output}"; return 1; }
}

@test "SubagentStop lists nothing when the stopped agent holds no linked-worktree lock" {
  _make_worktree || return 1
  _start_inside "${WT}" || return 1
  _start_inside "${REPO}" || return 1
  local row rows=(
    "lock held by another agent|${WT}|other-agent"
    "lock on the main checkout|${REPO}|${EPH_AID}"
    "no lock at all||"
  )
  for row in "${rows[@]}"; do
    local name root holder
    IFS='|' read -r name root holder <<<"${row}"
    if ga_guard_path "${WORKTREE_LOCK_DIR}"; then rm -rf -- "${WORKTREE_LOCK_DIR:?}"; fi
    if [[ -n "${root}" ]]; then
      _hold_lock "${root}" "${holder}" || { echo "${name}: lock not taken"; return 1; }
    fi

    run _stop_agent_stderr "${EPH_AID}"

    [[ "${status}" -eq 0 ]] || { echo "${name}: status ${status}: ${output}"; return 1; }
    [[ "${output}" != *"ORPHAN-ADV-001"* ]] || { echo "${name}: listed: ${output}"; return 1; }
  done
}
