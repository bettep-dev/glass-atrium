#!/usr/bin/env bats
# oss-db-setup.sh — GA_DB_NAME throwaway-DB override pin: every DB action keys
# on the override name, a preserved .env pointing at a DIFFERENT db loud-fails
# (exit 7) BEFORE any DB action, and a fresh-rendered .env targets the override
# db. Default (GA_DB_NAME unset) stays byte-compatible with the glass_atrium path.
#
# Run via: bats test/oss-db-setup.bats
# Requires: bats (brew install bats-core), bash 3.2+
#
# Hermetic strategy: a fake monitor root (prisma.config.ts + prisma/migrations/
# + .env.example) satisfies the cwd precondition, and PATH-prepended stub CLIs
# (psql -> "db exists", createdb -> abort marker, npm/npx -> no-op) keep every
# test off the machine-global PostgreSQL entirely.

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
SETUP_SH="${GA}/monitor/scripts/oss-db-setup.sh"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${SETUP_SH}" ]] || skip "script not found: ${SETUP_SH}"
  SANDBOX="$(mktemp -d -t ga-dbsetup-bats.XXXXXX)"
  FAKE_ROOT="${SANDBOX}/monitor"
  STUB_BIN="${SANDBOX}/bin"
  mkdir -p "${FAKE_ROOT}/prisma/migrations" "${STUB_BIN}"
  touch "${FAKE_ROOT}/prisma.config.ts"
  cp "${GA}/monitor/.env.example" "${FAKE_ROOT}/.env.example"
  # psql existence probe -> "1" (db exists) so the createdb branch is skipped
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; *) echo 1 ;; esac\n' >"${STUB_BIN}/psql"
  # createdb must never be reached here -> abort marker + non-zero exit
  printf '#!/bin/bash\ntouch "%s/createdb-called"\nexit 1\n' "${SANDBOX}" >"${STUB_BIN}/createdb"
  printf '#!/bin/bash\nexit 0\n' >"${STUB_BIN}/npm"
  printf '#!/bin/bash\nexit 0\n' >"${STUB_BIN}/npx"
  # uname answers Darwin unless a row sets FAKE_UNAME: the rows below pin the macOS socket contract
  # (host=/tmp), and a Linux runner's real uname would resolve the Linux default instead.
  printf '#!/bin/bash\necho "${FAKE_UNAME:-Darwin}"\n' >"${STUB_BIN}/uname"
  chmod +x "${STUB_BIN}/psql" "${STUB_BIN}/createdb" "${STUB_BIN}/npm" "${STUB_BIN}/npx" "${STUB_BIN}/uname"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# run the real script from the fake monitor root with stubbed CLIs.
# $1 = GA_DB_NAME value ("" = unset, the default path). GA_PG_SOCKET never leaks in from the caller.
run_setup() {
  local db_override="$1"
  if [[ -n "${db_override}" ]]; then
    run env -u GA_PG_SOCKET GA_DB_NAME="${db_override}" PATH="${STUB_BIN}:${PATH}" \
      bash -c "cd \"${FAKE_ROOT}\" && exec bash \"${SETUP_SH}\""
  else
    run env -u GA_DB_NAME -u GA_PG_SOCKET PATH="${STUB_BIN}:${PATH}" \
      bash -c "cd \"${FAKE_ROOT}\" && exec bash \"${SETUP_SH}\""
  fi
}

# run_setup_socket NAME=VALUE… — the default-DB path with extra environment (GA_PG_SOCKET, FAKE_UNAME,
# ATRIUM_PG_SOCKET_CANDIDATES); createdb records its args so a row can read the socket it was given.
run_setup_socket() {
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; esac\nexit 0\n' >"${STUB_BIN}/psql"
  printf '#!/bin/bash\nprintf "%%s\\n" "$*" >>"%s/createdb-args"\nexit 0\n' \
    "${SANDBOX}" >"${STUB_BIN}/createdb"
  run env -u GA_DB_NAME -u GA_PG_SOCKET "$@" PATH="${STUB_BIN}:${PATH}" \
    bash -c "cd \"${FAKE_ROOT}\" && exec bash \"${SETUP_SH}\""
}

# make_pg_socket DIR — a real Unix socket named like a server's, so the Linux detection has one to find.
make_pg_socket() {
  mkdir -p "$1"
  # bound by a relative name from inside the directory: a long temp path would overflow sun_path.
  (cd -- "$1" && python3 -c 'import socket; socket.socket(socket.AF_UNIX).bind(".s.PGSQL.5432")')
}

# Parity-pin side A: the raw-SQL partial-index names the migrations create, and the schemas
# they land in. Statement-level, not line-level - a predicate wraps across lines, and the
# ClaudedDoc bigm DO $$ guard carries a WHERE that is a pg_extension test, not a predicate.
# Comments stripped -> $$ blocks opaque -> split on the statement terminator.
# DROP INDEX is replayed over the CREATEs in migration order, mirroring the python stand-in's
# _get_table_indexes: a dropped partial index left standing here would force step 7 to keep
# checking a legitimately absent index, loud-failing every fresh install.
# Emits "<schema>\t<name>"; an ON clause carrying no schema qualifier emits <unqualified>,
# which matches no script literal and so reds the schema pin rather than passing silently.
get_migration_partial_index_ddl() {
  awk '
    { line = $0; sub(/--.*/, "", line); all = all " " line }
    function emit(s,   u, rest, nm, tail, sch, q) {
      u = toupper(s)
      if (u ~ /^[ \t]*DO[ \t]*\$\$/) return
      if (match(u, /DROP[ \t]+INDEX[ \t]+(IF[ \t]+EXISTS[ \t]+)?/)) {
        rest = substr(s, RSTART + RLENGTH)
        gsub(/"/, "", rest)
        sub(/^[A-Za-z0-9_]+\./, "", rest)
        if (match(rest, /^[A-Za-z0-9_]+/)) delete live[substr(rest, RSTART, RLENGTH)]
        return
      }
      if (u !~ /WHERE/) return
      if (!match(u, /CREATE[ \t]+(UNIQUE[ \t]+)?INDEX[ \t]+(IF[ \t]+NOT[ \t]+EXISTS[ \t]+)?/)) return
      rest = substr(s, RSTART + RLENGTH)
      sub(/^"/, "", rest)
      if (!match(rest, /^[A-Za-z0-9_]+/)) return
      nm = substr(rest, RSTART, RLENGTH)
      tail = substr(rest, RSTART + RLENGTH)
      sch = "<unqualified>"
      if (match(tail, /^[ \t"]*[Oo][Nn][ \t]+"?[A-Za-z0-9_]+"?[ \t]*\./)) {
        q = substr(tail, RSTART, RLENGTH)
        gsub(/[ \t".]/, "", q)
        sch = substr(q, 3)
      }
      live[nm] = sch
    }
    END {
      n = length(all); stmt = ""; indollar = 0
      for (i = 1; i <= n; i++) {
        if (substr(all, i, 2) == "$$") { indollar = !indollar; stmt = stmt "$$"; i++; continue }
        c = substr(all, i, 1)
        if (!indollar && c == ";") { emit(stmt); stmt = ""; continue }
        stmt = stmt c
      }
      emit(stmt)
      for (k in live) print live[k] "\t" k
    }
  ' "${GA}"/monitor/prisma/migrations/*/migration.sql
}

get_migration_partial_index_names() {
  get_migration_partial_index_ddl | cut -f2 | sort
}

get_migration_partial_index_schemas() {
  get_migration_partial_index_ddl | cut -f1 | sort -u
}

# Parity-pin side B: the script's own hardcoded pg_indexes IN (...) list. It MUST stay
# hardcoded there - a runtime-derived expectation would collapse with the files it reads.
get_script_partial_index_names() {
  sed -n 's/.*indexname IN (\([^)]*\)).*/\1/p' "${SETUP_SH}" \
    | tr ',' '\n' | tr -d "'\" " | sed '/^$/d' | sort
}

# Parity-pin side B, schema half: the script's own hardcoded schemaname IN (...) allowlist.
get_script_partial_index_schemas() {
  sed -n 's/.*schemaname IN (\([^)]*\)).*/\1/p' "${SETUP_SH}" \
    | tr ',' '\n' | tr -d "'\" " | sed '/^$/d' | sort -u
}

# Every count literal step 7 keys on: the log line, the != guard, the failure text.
get_script_partial_index_counts() {
  sed -n -e 's/.*verifying \([0-9][0-9]*\) raw-SQL partial indexes.*/\1/p' \
    -e 's/.*idx_present}" != "\([0-9][0-9]*\)".*/\1/p' \
    -e 's/.*expected \([0-9][0-9]*\) raw-SQL partial indexes.*/\1/p' "${SETUP_SH}"
}

@test "wrong cwd loud-fails with exit 3 (cwd precondition unchanged)" {
  mkdir -p "${SANDBOX}/empty"
  run env PATH="${STUB_BIN}:${PATH}" \
    bash -c "cd \"${SANDBOX}/empty\" && exec bash \"${SETUP_SH}\""
  [[ "${status}" -eq 3 ]]
}

@test "GA_DB_NAME with non-identifier chars loud-fails with exit 7" {
  run_setup "claude-bad;name"
  [[ "${status}" -eq 7 ]]
  [[ ! -e "${SANDBOX}/createdb-called" ]]
}

@test "GA_DB_NAME vs preserved .env mismatch loud-fails (exit 7) before any DB action" {
  printf 'DATABASE_URL=postgresql:///glass_atrium?host=/tmp\n' >"${FAKE_ROOT}/.env"
  local before
  before="$(shasum "${FAKE_ROOT}/.env" | awk '{print $1}')"
  run_setup "claude_oss_e2e"
  [[ "${status}" -eq 7 ]]
  [[ "${output}" == *"different DB"* ]]
  # no DB action attempted, .env untouched
  [[ ! -e "${SANDBOX}/createdb-called" ]]
  [[ "$(shasum "${FAKE_ROOT}/.env" | awk '{print $1}')" == "${before}" ]]
}

@test "GA_DB_NAME fresh render targets the override db (main + shadow) with the invoking OS user qualified" {
  run_setup "claude_oss_e2e"
  [[ "${status}" -eq 0 ]]
  # user-qualified URL form — userless socket URLs make prisma migrate deploy
  # connect as a non-peer default user (P1010)
  grep -qF "DATABASE_URL=postgresql://$(id -un)@localhost/claude_oss_e2e?host=/tmp" "${FAKE_ROOT}/.env"
  # shadow tracks the override name — never the real glass_atrium_shadow
  grep -qF "SHADOW_DATABASE_URL=postgresql://$(id -un)@localhost/claude_oss_e2e_shadow?host=/tmp" "${FAKE_ROOT}/.env"
  # rendered .env must end on a line boundary (append-safety for env upserts)
  [[ -z "$(tail -c 1 "${FAKE_ROOT}/.env")" ]]
  # existence probe said "exists" -> createdb never invoked
  [[ ! -e "${SANDBOX}/createdb-called" ]]
}

@test "the packages are recorded after npm ci in the folder it ran in, and not when it failed" {
  # a record that cannot be written fails no setup
  printf '#!/bin/bash\necho "npm $* in ${PWD##*/}" >>"%s/calls"\n[[ "$1" == ci ]] || exit 1\nexit "${NPM_CI_RC:-0}"\n' \
    "${SANDBOX}" >"${STUB_BIN}/npm"
  run_setup ""
  [[ "${status}" -eq 0 && "$(cat "${SANDBOX}/calls")" == $'npm ci in monitor\nnpm run record:digest monitor-packages in monitor' ]] \
    || { echo "exit ${status}: $(cat "${SANDBOX}/calls"): ${output}"; return 1; }
  : >"${SANDBOX}/calls"
  NPM_CI_RC=1 run_setup ""
  [[ "${status}" -ne 0 && "$(cat "${SANDBOX}/calls")" == 'npm ci in monitor' ]] \
    || { echo "failed install, exit ${status}: $(cat "${SANDBOX}/calls")"; return 1; }
}

@test "default (GA_DB_NAME unset) renders all 4 keys, rest of example preserved" {
  run_setup ""
  [[ "${status}" -eq 0 ]]
  grep -qF "DATABASE_URL=postgresql://$(id -un)@localhost/glass_atrium?host=/tmp" "${FAKE_ROOT}/.env"
  grep -qF "SHADOW_DATABASE_URL=postgresql://$(id -un)@localhost/glass_atrium_shadow?host=/tmp" "${FAKE_ROOT}/.env"
  grep -q '^ATRIUM_MONITOR_PORT=16145$' "${FAKE_ROOT}/.env"
  grep -q "^CLAUDED_DOCS_HTML_ROOT=${HOME}/.glass-atrium/monitor/data/documents$" "${FAKE_ROOT}/.env"
  # additive render: exactly the 2 URL + 1 ${HOME} lines differ (3 removed + 3 added)
  [[ "$(diff "${FAKE_ROOT}/.env" "${FAKE_ROOT}/.env.example" | grep -c '^[<>]')" -eq 6 ]]
}

@test "a fresh .env is owner-only under a permissive caller umask" {
  run env -u GA_DB_NAME PATH="${STUB_BIN}:${PATH}" \
    bash -c "umask 022 && cd \"${FAKE_ROOT}\" && exec bash \"${SETUP_SH}\""
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "$(perl -e 'printf "%o", (stat $ARGV[0])[2] & 07777' -- "${FAKE_ROOT}/.env")" == "600" ]]
}

@test "post-deploy step verifies the 5 value-domain CHECK constraints via pg_constraint" {
  # record every psql invocation's args; answer the pg_constraint count probe with 5 (all
  # present) and existence probes with 1 so the createdb branch is skipped and step 6 passes.
  # The 5 CHECKs are now created by 20260718000001_db_hygiene_promote_ddl (migrate deploy),
  # so the installer VERIFIES rather than applies them.
  printf '#!/bin/bash\nprintf "%%s\\n" "$*" >>"%s/psql-args"\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; *) echo 1 ;; esac\nexit 0\n' \
    "${SANDBOX}" >"${STUB_BIN}/psql"
  chmod +x "${STUB_BIN}/psql"
  run_setup ""
  [[ "${status}" -eq 0 ]]
  # the presence guard queries pg_constraint for exactly the 5 value-domain CHECK names
  grep -q 'pg_constraint' "${SANDBOX}/psql-args"
  local n
  for n in outcomes_attribution_source_check outcomes_evaluative_signal_check \
           outcomes_revision_count_check outcomes_metric_type_check \
           correction_signals_task_type_check; do
    grep -qF "${n}" "${SANDBOX}/psql-args" || {
      echo "missing CHECK constraint name in pg_constraint verification: ${n}" >&2
      return 1
    }
  done
}

@test "post-deploy step loud-fails (exit 10) when a value-domain CHECK is absent" {
  # pg_constraint count probe returns 4 (one CHECK missing) -> verification must loud-fail.
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 4 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; *) echo 1 ;; esac\nexit 0\n' \
    >"${STUB_BIN}/psql"
  chmod +x "${STUB_BIN}/psql"
  run_setup ""
  [[ "${status}" -eq 10 ]]
  [[ "${output}" == *"db_hygiene_promote_ddl did not fully apply"* ]]
}

@test "post-deploy step verifies core.budget_overages presence via to_regclass" {
  # record every psql invocation's args; step 6 confirms the table (created by the migration,
  # previously an out-of-band CREATE here that lacked a PK) landed.
  printf '#!/bin/bash\nprintf "%%s\\n" "$*" >>"%s/psql-args"\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; *) echo 1 ;; esac\nexit 0\n' \
    "${SANDBOX}" >"${STUB_BIN}/psql"
  chmod +x "${STUB_BIN}/psql"
  run_setup ""
  [[ "${status}" -eq 0 ]]
  grep -q "to_regclass('core.budget_overages')" "${SANDBOX}/psql-args"
}

@test "post-deploy step loud-fails (exit 11) when core.budget_overages is absent" {
  # to_regclass probe returns empty (table absent) -> verification must loud-fail.
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) ;; *pg_indexes*) echo 10 ;; *) echo 1 ;; esac\nexit 0\n' \
    >"${STUB_BIN}/psql"
  chmod +x "${STUB_BIN}/psql"
  run_setup ""
  [[ "${status}" -eq 11 ]]
  [[ "${output}" == *"core.budget_overages absent"* ]]
}

@test "post-deploy step loud-fails (exit 11) when the budget_overages probe query crashes" {
  # psql exits non-zero on the to_regclass probe (peer-auth / privilege / DB crash) -> the
  # capture must loud-fail with a named exit + message, never absorb the psql code silently.
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) exit 3 ;; *pg_indexes*) echo 10 ;; *) echo 1 ;; esac\nexit 0\n' \
    >"${STUB_BIN}/psql"
  chmod +x "${STUB_BIN}/psql"
  run_setup ""
  [[ "${status}" -eq 11 ]]
  [[ "${output}" == *"core.budget_overages verification query failed"* ]]
}

@test "post-deploy step verifies all 10 raw-SQL partial indexes via pg_indexes" {
  # record every psql invocation's args; answer the pg_indexes count probe with 10 (all present)
  # and existence probes with 1 so the createdb branch is skipped and the run reaches step 7.
  printf '#!/bin/bash\nprintf "%%s\\n" "$*" >>"%s/psql-args"\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; *) echo 1 ;; esac\nexit 0\n' \
    "${SANDBOX}" >"${STUB_BIN}/psql"
  chmod +x "${STUB_BIN}/psql"
  run_setup ""
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  # the executed query must carry every raw-SQL partial-index name the migrations create,
  # enumerated from the DDL rather than restated here (a second hardcoded set would drift)
  grep -q 'pg_indexes' "${SANDBOX}/psql-args"
  local n
  for n in $(get_migration_partial_index_names); do
    grep -qF "${n}" "${SANDBOX}/psql-args" || {
      echo "missing partial-index name in pg_indexes verification: ${n}" >&2
      return 1
    }
  done
}

@test "post-deploy step loud-fails (exit 12) when a raw-SQL partial index is absent" {
  # pg_indexes count probe returns 9 (one of the ten missing) -> verification must loud-fail, not pass.
  # CHECK + budget_overages probes must still pass so the run reaches the step-7 index guard.
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 9 ;; *) echo 1 ;; esac\nexit 0\n' \
    >"${STUB_BIN}/psql"
  chmod +x "${STUB_BIN}/psql"
  run_setup ""
  [[ "${status}" -eq 12 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"expected 10 raw-SQL partial indexes, found 9"* ]] || { echo "${output}"; return 1; }
  # all five contributing migrations are named, so the operator knows which set to inspect
  local m
  for m in 20260611000000_init_squashed 20260718000000_restore_squash_lost_partial_indexes \
    20260921000000_split_autoagent_loop_event_identity 20261109000000_add_owner_queue \
    20261226000000_add_queue_item_prompt; do
    [[ "${output}" == *"${m}"* ]] || { echo "fail text omits ${m}: ${output}"; return 1; }
  done
}

@test "step-7 index list stays in parity with the migrations' raw-SQL partial indexes" {
  # Both sides derived mechanically - the script's hardcoded IN (...) list vs. the migration
  # DDL - so the next raw-SQL partial index added anywhere reds this suite until step 7
  # verifies it. Deriving the list here and not in the script is deliberate: this side is
  # guarded against an empty enumeration below, a runtime-derived step 7 would not be.
  local migration_names script_names expected literals n
  migration_names="$(get_migration_partial_index_names)"
  script_names="$(get_script_partial_index_names)"
  # an empty side would make the comparison tautological -> assert both landed first
  [[ -n "${migration_names}" && -n "${script_names}" ]] || {
    echo "empty enumeration: migrations=[${migration_names}] script=[${script_names}]" >&2
    return 1
  }
  [[ "${script_names}" == "${migration_names}" ]] || {
    echo "step-7 list drifted from the migration DDL (col 1 = script-only, col 2 = migration-only):" >&2
    comm -3 <(printf '%s\n' "${script_names}") <(printf '%s\n' "${migration_names}") >&2
    return 1
  }
  expected="$(printf '%s\n' "${migration_names}" | wc -l | tr -d ' ')"
  literals="$(get_script_partial_index_counts)"
  # the log line, the != guard and the failure text all move with the list
  [[ "$(printf '%s\n' "${literals}" | wc -l | tr -d ' ')" -eq 3 ]] || {
    echo "expected 3 step-7 count literals, found: [${literals}]" >&2
    return 1
  }
  for n in ${literals}; do
    [[ "${n}" -eq "${expected}" ]] || {
      echo "step-7 count literal ${n} != enumerated ${expected}" >&2
      return 1
    }
  done
}

@test "step-7 schemaname filter stays in parity with the migrations' partial-index schemas" {
  # pg_indexes spans every schema, so the name list alone lets a same-named index elsewhere
  # count toward the 10 and mask a missing one. Both sides derived mechanically, same as the
  # name pin: a partial index landing in a third schema reds this until step 7 admits it.
  local migration_schemas script_schemas
  migration_schemas="$(get_migration_partial_index_schemas)"
  script_schemas="$(get_script_partial_index_schemas)"
  # an empty side would make the comparison tautological -> assert both landed first
  [[ -n "${migration_schemas}" && -n "${script_schemas}" ]] || {
    echo "empty enumeration: migrations=[${migration_schemas}] script=[${script_schemas}]" >&2
    return 1
  }
  [[ "${script_schemas}" == "${migration_schemas}" ]] || {
    echo "step-7 schemaname filter drifted (col 1 = script-only, col 2 = migration-only):" >&2
    comm -3 <(printf '%s\n' "${script_schemas}") <(printf '%s\n' "${migration_schemas}") >&2
    return 1
  }
}

@test "both DBs absent -> createdb invoked for main AND shadow" {
  # probe says "not exists" for every db; createdb records its args and succeeds
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; esac\nexit 0\n' >"${STUB_BIN}/psql"
  printf '#!/bin/bash\nprintf "%%s\\n" "$*" >>"%s/createdb-args"\nexit 0\n' \
    "${SANDBOX}" >"${STUB_BIN}/createdb"
  run_setup ""
  [[ "${status}" -eq 0 ]]
  grep -q '^-h /tmp glass_atrium$' "${SANDBOX}/createdb-args"
  grep -q '^-h /tmp glass_atrium_shadow$' "${SANDBOX}/createdb-args"
}

@test "main DB exists, shadow absent -> only the shadow DB is created (idempotent guard)" {
  # probe answers per-db: shadow query -> empty (absent), anything else -> exists
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; *_shadow*) ;; *) echo 1 ;; esac\nexit 0\n' \
    >"${STUB_BIN}/psql"
  printf '#!/bin/bash\nprintf "%%s\\n" "$*" >>"%s/createdb-args"\nexit 0\n' \
    "${SANDBOX}" >"${STUB_BIN}/createdb"
  run_setup ""
  [[ "${status}" -eq 0 ]]
  [[ "$(wc -l <"${SANDBOX}/createdb-args" | tr -d ' ')" -eq 1 ]]
  grep -q '^-h /tmp glass_atrium_shadow$' "${SANDBOX}/createdb-args"
}

@test "GA_DB_NAME with a preserved USER-QUALIFIED .env passes the guard" {
  printf 'DATABASE_URL=postgresql://%s@localhost/claude_oss_e2e?host=/tmp\n' "$(id -un)" \
    >"${FAKE_ROOT}/.env"
  run_setup "claude_oss_e2e"
  [[ "${status}" -eq 0 ]]
}

@test "GA_DB_NAME with a MATCHING preserved .env passes the guard and preserves it" {
  printf 'DATABASE_URL=postgresql:///claude_oss_e2e?host=/tmp\n' >"${FAKE_ROOT}/.env"
  local before
  before="$(shasum "${FAKE_ROOT}/.env" | awk '{print $1}')"
  run_setup "claude_oss_e2e"
  [[ "${status}" -eq 0 ]]
  [[ "$(shasum "${FAKE_ROOT}/.env" | awk '{print $1}')" == "${before}" ]]
}

# --- recreate path (GA_DB_RECREATE) ------------------------------------------
# Hermetic PATH for the recreate tests: STUB_BIN + system coreutils ONLY, with
# the real PostgreSQL bindir (/opt/homebrew/bin) EXCLUDED. The base setup PATH
# (STUB_BIN:${PATH}) would let an UN-stubbed pg_dump/dropdb resolve to the real
# binary and reach the live cluster — defeating the hermetic strategy. Tests
# that want pg_dump/dropdb stub them into STUB_BIN; the "missing CLI" test omits
# them and relies on this PATH to keep the real ones unreachable. Built from
# STUB_BIN at call time (not at parse time) because setup() assigns STUB_BIN.

# run the script with GA_DB_RECREATE=1 (+ GA_DB_NAME override). $1 = GA_DB_NAME.
run_recreate() {
  local db_override="$1"
  local recreate_path="${STUB_BIN}:/usr/bin:/bin"
  run env GA_DB_RECREATE=1 GA_DB_NAME="${db_override}" \
    GA_DB_BACKUP_DIR="${SANDBOX}/backups" PATH="${recreate_path}" \
    bash -c "cd \"${FAKE_ROOT}\" && exec bash \"${SETUP_SH}\""
}

@test "GA_DB_RECREATE refuses the live DB 'glass_atrium' (exit 8, no drop)" {
  # default name = glass_atrium; recreate guard must reject before any DB action.
  # .env matching is not relevant — refusal precedes the override .env guard path.
  printf '#!/bin/bash\ntouch "%s/dropdb-called"\nexit 0\n' "${SANDBOX}" >"${STUB_BIN}/dropdb"
  printf '#!/bin/bash\nexit 0\n' >"${STUB_BIN}/pg_dump"
  chmod +x "${STUB_BIN}/dropdb" "${STUB_BIN}/pg_dump"
  # GA_DB_RECREATE set but GA_DB_NAME unset -> DB_NAME defaults to 'glass_atrium'.
  # `env -u` options MUST precede the NAME=value assignments (else env treats
  # `-u` as the command and exits 127).
  local recreate_path="${STUB_BIN}:/usr/bin:/bin"
  run env -u GA_DB_NAME GA_DB_RECREATE=1 \
    GA_DB_BACKUP_DIR="${SANDBOX}/backups" PATH="${recreate_path}" \
    bash -c "cd \"${FAKE_ROOT}\" && exec bash \"${SETUP_SH}\""
  [[ "${status}" -eq 8 ]]
  [[ "${output}" == *"live DB 'glass_atrium'"* ]]
  [[ ! -e "${SANDBOX}/dropdb-called" ]]
}

@test "GA_DB_RECREATE missing pg_dump/dropdb loud-fails (exit 4) before any drop" {
  # recreate requires pg_dump + dropdb; absence is a named CLI failure. Curated PATH
  # of STUB_BIN ONLY (no /usr/bin:/bin) so pg_dump/dropdb are unresolvable on EVERY
  # host — a usrmerged Linux /bin→/usr/bin would otherwise re-expose the real pg_dump
  # and skip the exit-4 branch (the run_recreate helper's STUB_BIN:/usr/bin:/bin PATH
  # only kept them unreachable on macOS, where they live in /opt/homebrew/bin).
  # bash + id must resolve under the curated PATH: bash execs the script, id backs
  # DB_USER="$(id -un)" at script top (before the exit-4 CLI check). The real id
  # yields a username passing the script's user charset guard (^[A-Za-z0-9._-]+$).
  ln -s "$(command -v bash)" "${STUB_BIN}/bash"
  ln -s "$(command -v id)" "${STUB_BIN}/id"
  # remove the dropdb/pg_dump stubs from the stub bin (createdb/psql remain).
  if ga_guard_path "${STUB_BIN}"; then rm -f -- "${STUB_BIN:?}/pg_dump"; fi
  if ga_guard_path "${STUB_BIN}"; then rm -f -- "${STUB_BIN:?}/dropdb"; fi
  run env GA_DB_RECREATE=1 GA_DB_NAME=claude_oss_e2e \
    GA_DB_BACKUP_DIR="${SANDBOX}/backups" PATH="${STUB_BIN}" \
    bash -c "cd \"${FAKE_ROOT}\" && exec bash \"${SETUP_SH}\""
  [[ "${status}" -eq 4 ]]
  [[ "${output}" == *"required CLI for recreate"* ]]
}

@test "GA_DB_RECREATE backs up BEFORE dropping (order proven by call markers)" {
  # State-aware probe: the main target db reports 'exists' UNTIL dropdb clears its
  # sentinel, so recreate engages (exists) and the post-drop create_db_if_absent
  # probe then sees 'absent' and legitimately invokes createdb (the `create`
  # marker). The shadow db is never dropped, so its probe always reports 'exists'
  # (skipped — no shadow create). pg_dump writes a non-empty file + records order;
  # dropdb records order + clears the main sentinel; createdb records the re-create.
  : >"${SANDBOX}/main-present"
  printf '#!/bin/bash\ncase "$*" in\n  *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;;\n  *pg_database*_shadow*) echo 1 ;;\n  *pg_database*) [[ -e "%s/main-present" ]] && echo 1 ;;\nesac\nexit 0\n' \
    "${SANDBOX}" >"${STUB_BIN}/psql"
  printf '#!/bin/bash\nprintf "dump\\n" >>"%s/order"\n# emit a non-empty dump at the -f path arg\nout=""; while [[ $# -gt 0 ]]; do [[ "$1" == "-f" ]] && { out="$2"; shift; }; shift; done\nprintf "PGDMP" >"${out}"\nexit 0\n' \
    "${SANDBOX}" >"${STUB_BIN}/pg_dump"
  cat >"${STUB_BIN}/dropdb" <<STUB
#!/bin/bash
source "${GA}/scripts/lib/path-guard.sh"
printf "drop\n" >>"${SANDBOX}/order"
if ga_guard_path "${SANDBOX}"; then rm -f -- "${SANDBOX:?}/main-present"; fi
exit 0
STUB
  printf '#!/bin/bash\nprintf "create\\n" >>"%s/order"\nexit 0\n' "${SANDBOX}" >"${STUB_BIN}/createdb"
  chmod +x "${STUB_BIN}/psql" "${STUB_BIN}/pg_dump" "${STUB_BIN}/dropdb" "${STUB_BIN}/createdb"
  run_recreate "claude_oss_e2e"
  [[ "${status}" -eq 0 ]]
  # dump MUST precede drop MUST precede create (backup-before-drop invariant)
  [[ "$(sed -n '1p' "${SANDBOX}/order")" == "dump" ]]
  [[ "$(sed -n '2p' "${SANDBOX}/order")" == "drop" ]]
  [[ "$(grep -c '^create$' "${SANDBOX}/order")" -ge 1 ]]
  # a non-empty backup file landed under the backup dir
  [[ -n "$(find "${SANDBOX}/backups" -name 'claude_oss_e2e-recreate-*.dump' -size +0c 2>/dev/null)" ]]
}

@test "GA_DB_RECREATE aborts (exit 8) when pg_dump yields an empty file (no drop)" {
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; *) echo 1 ;; esac\n' >"${STUB_BIN}/psql"
  # pg_dump creates an EMPTY file at the -f path -> backup verification fails
  printf '#!/bin/bash\nout=""; while [[ $# -gt 0 ]]; do [[ "$1" == "-f" ]] && { out="$2"; shift; }; shift; done\n: >"${out}"\nexit 0\n' \
    >"${STUB_BIN}/pg_dump"
  printf '#!/bin/bash\ntouch "%s/dropdb-called"\nexit 0\n' "${SANDBOX}" >"${STUB_BIN}/dropdb"
  chmod +x "${STUB_BIN}/psql" "${STUB_BIN}/pg_dump" "${STUB_BIN}/dropdb"
  run_recreate "claude_oss_e2e"
  [[ "${status}" -eq 8 ]]
  [[ "${output}" == *"empty file"* ]]
  [[ ! -e "${SANDBOX}/dropdb-called" ]]
}

@test "GA_DB_RECREATE with target absent skips recreate (fresh createdb path)" {
  # probe says target db does NOT exist -> recreate_database returns early, no
  # dropdb. The absent-target path then falls through to the fresh createdb, so the
  # setup() abort stub (touch createdb-called; exit 1) MUST be overridden with a
  # passing createdb here — otherwise the legitimate fresh-create dies EXIT_CREATEDB=5.
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; esac\nexit 0\n' >"${STUB_BIN}/psql"
  printf '#!/bin/bash\ntouch "%s/dropdb-called"\nexit 0\n' "${SANDBOX}" >"${STUB_BIN}/dropdb"
  printf '#!/bin/bash\nexit 0\n' >"${STUB_BIN}/pg_dump"
  printf '#!/bin/bash\nexit 0\n' >"${STUB_BIN}/createdb"
  chmod +x "${STUB_BIN}/psql" "${STUB_BIN}/dropdb" "${STUB_BIN}/pg_dump" "${STUB_BIN}/createdb"
  run_recreate "claude_oss_e2e"
  [[ "${status}" -eq 0 ]]
  [[ ! -e "${SANDBOX}/dropdb-called" ]]
}

# --- backup_dir default seam (Tier-A backups/postgres relocation) ------------
# recreate_database's backup dir default (GA_DB_BACKUP_DIR unset) must resolve under
# the migrated ${GA_DATA_ROOT:-$HOME/.glass-atrium}/backups/postgres seam (mirroring the
# already-converted ga-db.sh / pg-backup.sh), never the legacy ~/.claude/backups/postgres.
# The GA_DB_BACKUP_DIR override case is proven by the "backs up BEFORE dropping" test
# above (dump lands under the ${SANDBOX}/backups override); this pins the DEFAULT.

@test "GA_DB_RECREATE backup_dir DEFAULT resolves under the .glass-atrium seam (not ~/.claude)" {
  # HOME is redirected at a sandbox so the ${HOME}/.glass-atrium default resolves inside
  # it. dropdb fails (exit 1) so the run exits EXIT_RECREATE=8 right AFTER the backup dir
  # + dump file are created — isolating the default-resolution assertion from the rest of
  # the recreate flow. GA_DB_BACKUP_DIR + GA_DATA_ROOT are unset so the bare HOME default
  # is exercised.
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; *) echo 1 ;; esac\nexit 0\n' >"${STUB_BIN}/psql"
  # pg_dump writes a non-empty custom-format dump at the -f path (backup_db_to_file's
  # non-empty precondition); dropdb fails so the run stops at the drop step.
  printf '#!/bin/bash\nout=""; while [[ $# -gt 0 ]]; do [[ "$1" == "-f" ]] && { out="$2"; shift; }; shift; done\nprintf "PGDMP" >"${out}"\nexit 0\n' >"${STUB_BIN}/pg_dump"
  printf '#!/bin/bash\nexit 1\n' >"${STUB_BIN}/dropdb"
  chmod +x "${STUB_BIN}/psql" "${STUB_BIN}/pg_dump" "${STUB_BIN}/dropdb"
  local fake_home="${SANDBOX}/home"
  mkdir -p "${fake_home}"
  # env -u options MUST precede the NAME=value assignments (else env treats -u as the cmd).
  run env -u GA_DB_BACKUP_DIR -u GA_DATA_ROOT \
    GA_DB_RECREATE=1 GA_DB_NAME=claude_oss_e2e HOME="${fake_home}" \
    PATH="${STUB_BIN}:/usr/bin:/bin" \
    bash -c "cd \"${FAKE_ROOT}\" && exec bash \"${SETUP_SH}\""
  [[ "${status}" -eq 8 ]] || { echo "expected EXIT_RECREATE=8, got ${status}; out=${output}" >&2; return 1; }
  # the backup landed under the migrated .glass-atrium seam …
  local dumps=("${fake_home}"/.glass-atrium/backups/postgres/claude_oss_e2e-recreate-*.dump)
  [[ -e "${dumps[0]}" ]] || { echo "no dump under .glass-atrium seam; out=${output}" >&2; return 1; }
  # … and NOT the legacy ~/.claude root
  [[ ! -d "${fake_home}/.claude/backups/postgres" ]] \
    || { echo "legacy .claude/backups/postgres created (seam leaked)" >&2; return 1; }
}

# --- AC-C3: the recreate backup follows the ADR-6 resolver -------------------
#
# The DEFAULT case above pins where the dump goes with nothing configured. This pins
# the other half: a CONFIGURED relocation must reach the recreate backup, which it
# can only do if the site resolves through atrium_backup_dir instead of deriving the
# path itself. Case 2 of the ADR-6 table (destination EXISTS) is used so the value
# is adopted and therefore differs from the default under the sandbox HOME.
#
# NO LIVE PATH LITERAL beyond the negative assertion already present in this file:
# the fixture is built from sandbox paths.
#
# BATS GATING NOTE (measured on bash 3.2.57 / 4.4.23 / 5.0.18 / 5.3.15 — bash is the variable, not
# bats): @test bodies run under errexit, but a bare non-final `[[ ]]` / `(( ))` does NOT gate on macOS
# bash 3.2.57 and DOES gate from bash 4.4 onward, CI's bash 5.3.9 included — whereas `[ ]`, `let`, a
# plain command and any final command gate on EVERY version.
# Every assertion below `return 1`s with its own message, so each fails independently on every version.

@test "GA_DB_RECREATE backup lands under a CONFIGURED backup_dir" {
  # Same stub shape as the DEFAULT test: dropdb fails (exit 1) so the run stops at
  # EXIT_RECREATE=8 right after the backup dir + dump file are created.
  printf '#!/bin/bash\ncase "$*" in *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;; *) echo 1 ;; esac\nexit 0\n' >"${STUB_BIN}/psql"
  printf '#!/bin/bash\nout=""; while [[ $# -gt 0 ]]; do [[ "$1" == "-f" ]] && { out="$2"; shift; }; shift; done\nprintf "PGDMP" >"${out}"\nexit 0\n' >"${STUB_BIN}/pg_dump"
  printf '#!/bin/bash\nexit 1\n' >"${STUB_BIN}/dropdb"
  chmod +x "${STUB_BIN}/psql" "${STUB_BIN}/pg_dump" "${STUB_BIN}/dropdb"

  local fake_home="${SANDBOX}/home" relocated="${SANDBOX}/relocated"
  mkdir -p "${fake_home}" "${relocated}"
  printf '[paths]\nbackup_dir = "%s"\n' "${relocated}" >"${SANDBOX}/config.toml"

  # env -u options MUST precede the NAME=value assignments (else env treats -u as the cmd).
  run env -u GA_DB_BACKUP_DIR -u GA_DATA_ROOT -u GA_ROOT \
    GA_DB_RECREATE=1 GA_DB_NAME=claude_oss_e2e HOME="${fake_home}" \
    ATRIUM_CONFIG_TOML="${SANDBOX}/config.toml" \
    PATH="${STUB_BIN}:/usr/bin:/bin" \
    bash -c "cd \"${FAKE_ROOT}\" && exec bash \"${SETUP_SH}\""
  [[ "${status}" -eq 8 ]] || { echo "expected EXIT_RECREATE=8, got ${status}; out=${output}" >&2; return 1; }
  # the recreate dump landed at the CONFIGURED location …
  local dumps=("${relocated}"/claude_oss_e2e-recreate-*.dump)
  [[ -e "${dumps[0]}" ]] || { echo "no dump under the configured dir; out=${output}" >&2; return 1; }
  # … and the default location under HOME was never used.
  [[ ! -d "${fake_home}/.glass-atrium/backups/postgres" ]] \
    || { echo "dump leaked to the default location while a relocation was configured" >&2; return 1; }
}

# --- creation mask (CWE-732) --------------------------------------------------

# mode_of — SHARED, because that `||` chain between the two stat SPELLINGS was never a
# platform branch: on GNU it read a statfs block as a mode and reddened this assertion
# and its two siblings together. See test/lib/stat-mode.bash.
load 'lib/stat-mode'

@test "the recreate backup and the dir created for it are owner-only (0700 / 0600)" {
  local dump dir_mode dump_mode
  # Same stub shape as the backup-before-drop test above: the main db reports
  # 'exists' until dropdb clears its sentinel, so recreate_database engages and its
  # own mkdir creates ${SANDBOX}/backups (setup() does not pre-create it).
  : >"${SANDBOX}/main-present"
  printf '#!/bin/bash\ncase "$*" in\n  *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;;\n  *pg_database*_shadow*) echo 1 ;;\n  *pg_database*) [[ -e "%s/main-present" ]] && echo 1 ;;\nesac\nexit 0\n' \
    "${SANDBOX}" >"${STUB_BIN}/psql"
  printf '#!/bin/bash\nout=""; while [[ $# -gt 0 ]]; do [[ "$1" == "-f" ]] && { out="$2"; shift; }; shift; done\nprintf "PGDMP" >"${out}"\nexit 0\n' \
    >"${STUB_BIN}/pg_dump"
  cat >"${STUB_BIN}/dropdb" <<STUB
#!/bin/bash
source "${GA}/scripts/lib/path-guard.sh"
if ga_guard_path "${SANDBOX}"; then rm -f -- "${SANDBOX:?}/main-present"; fi
exit 0
STUB
  printf '#!/bin/bash\nexit 0\n' >"${STUB_BIN}/createdb"
  chmod +x "${STUB_BIN}/psql" "${STUB_BIN}/pg_dump" "${STUB_BIN}/dropdb" "${STUB_BIN}/createdb"

  run_recreate "claude_oss_e2e"
  [[ "${status}" -eq 0 ]] || {
    echo "recreate exit ${status}: ${output}" >&2
    return 1
  }
  dir_mode="$(mode_of "${SANDBOX}/backups")"
  [[ "${dir_mode}" == "700" ]] || {
    echo "created backup dir mode = ${dir_mode}, expected 700" >&2
    return 1
  }
  dump="$(find "${SANDBOX}/backups" -maxdepth 1 -type f -name 'claude_oss_e2e-recreate-*.dump' | head -n 1)"
  [[ -n "${dump}" ]] || {
    echo "no recreate dump landed; out=${output}" >&2
    return 1
  }
  dump_mode="$(mode_of "${dump}")"
  [[ "${dump_mode}" == "600" ]] || {
    echo "dump mode = ${dump_mode}, expected 600" >&2
    return 1
  }
}

@test "the creation mask is RESTORED for the steps after the recreate backup" {
  local mode
  # Two 077 scopes run on this path — one around recreate_database's mkdir, one inside
  # backup_db_to_file around pg_dump — and the mask is process-global, so a leaked one
  # governs every later step. The npm stub's probe file is created by the dependency step
  # after both scopes close; deleting EITHER restore line leaves the mask at 077 there
  # (the inner scope captures whatever the outer one leaked) and turns this red, while
  # every other assertion in this file stays green.
  : >"${SANDBOX}/main-present"
  printf '#!/bin/bash\ncase "$*" in\n  *pg_constraint*) echo 5 ;; *budget_overages*) echo core.budget_overages ;; *pg_indexes*) echo 10 ;;\n  *pg_database*_shadow*) echo 1 ;;\n  *pg_database*) [[ -e "%s/main-present" ]] && echo 1 ;;\nesac\nexit 0\n' \
    "${SANDBOX}" >"${STUB_BIN}/psql"
  printf '#!/bin/bash\nout=""; while [[ $# -gt 0 ]]; do [[ "$1" == "-f" ]] && { out="$2"; shift; }; shift; done\nprintf "PGDMP" >"${out}"\nexit 0\n' \
    >"${STUB_BIN}/pg_dump"
  cat >"${STUB_BIN}/dropdb" <<STUB
#!/bin/bash
source "${GA}/scripts/lib/path-guard.sh"
if ga_guard_path "${SANDBOX}"; then rm -f -- "${SANDBOX:?}/main-present"; fi
exit 0
STUB
  printf '#!/bin/bash\nexit 0\n' >"${STUB_BIN}/createdb"
  printf '#!/bin/bash\n: >"%s/npm-probe"\nexit 0\n' "${SANDBOX}" >"${STUB_BIN}/npm"
  chmod +x "${STUB_BIN}/psql" "${STUB_BIN}/pg_dump" "${STUB_BIN}/dropdb" "${STUB_BIN}/createdb" "${STUB_BIN}/npm"

  run env GA_DB_RECREATE=1 GA_DB_NAME="claude_oss_e2e" \
    GA_DB_BACKUP_DIR="${SANDBOX}/backups" PATH="${STUB_BIN}:/usr/bin:/bin" \
    bash -c "cd \"${FAKE_ROOT}\" && umask 022 && exec bash \"${SETUP_SH}\""
  [[ "${status}" -eq 0 ]] || {
    echo "recreate exit ${status}: ${output}" >&2
    return 1
  }
  [[ -f "${SANDBOX}/npm-probe" ]] || {
    echo "the dependency step never ran, so the post-scope mask was never exercised; out=${output}" >&2
    return 1
  }
  mode="$(mode_of "${SANDBOX}/npm-probe")"
  [[ "${mode}" == "644" ]] || {
    echo "post-scope creation mode = ${mode}, expected 644 (the caller's 022 mask)" >&2
    return 1
  }
}

@test "teardown succeeds silently when setup skipped before creating the sandbox" {
  local saved="${SANDBOX:-}"
  unset SANDBOX
  run teardown
  SANDBOX="${saved}"
  [[ "${status}" -eq 0 ]] || {
    echo "teardown without a sandbox failed (status ${status}): ${output}" >&2
    return 1
  }
  [[ -z "${output}" ]] || {
    echo "teardown without a sandbox wrote: ${output}" >&2
    return 1
  }
}

# === socket directory: one setting for the probes, createdb and the rendered DATABASE_URL ===========

@test "socket: GA_PG_SOCKET reaches createdb and both rendered URLs" {
  run_setup_socket GA_PG_SOCKET="/opt/pg/run"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  grep -q '^-h /opt/pg/run glass_atrium$' "${SANDBOX}/createdb-args"
  grep -q '^-h /opt/pg/run glass_atrium_shadow$' "${SANDBOX}/createdb-args"
  grep -qF "DATABASE_URL=postgresql://$(id -un)@localhost/glass_atrium?host=/opt/pg/run" "${FAKE_ROOT}/.env"
  grep -qF "SHADOW_DATABASE_URL=postgresql://$(id -un)@localhost/glass_atrium_shadow?host=/opt/pg/run" "${FAKE_ROOT}/.env"
}

@test "socket: Linux with no server socket yet uses the first candidate directory" {
  run_setup_socket FAKE_UNAME=Linux ATRIUM_PG_SOCKET_CANDIDATES="${SANDBOX}/run-pg:${SANDBOX}/tmp-pg"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  grep -qF -- "-h ${SANDBOX}/run-pg glass_atrium" "${SANDBOX}/createdb-args"
  grep -qF "DATABASE_URL=postgresql://$(id -un)@localhost/glass_atrium?host=${SANDBOX}/run-pg" "${FAKE_ROOT}/.env"
}

@test "socket: Linux follows the candidate directory that holds a server socket" {
  make_pg_socket "${SANDBOX}/tmp-pg"
  run_setup_socket FAKE_UNAME=Linux ATRIUM_PG_SOCKET_CANDIDATES="${SANDBOX}/run-pg:${SANDBOX}/tmp-pg"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  grep -qF -- "-h ${SANDBOX}/tmp-pg glass_atrium" "${SANDBOX}/createdb-args"
  grep -qF "DATABASE_URL=postgresql://$(id -un)@localhost/glass_atrium?host=${SANDBOX}/tmp-pg" "${FAKE_ROOT}/.env"
}

@test "socket: macOS keeps /tmp even when a Linux candidate holds a socket" {
  make_pg_socket "${SANDBOX}/run-pg"
  run_setup_socket ATRIUM_PG_SOCKET_CANDIDATES="${SANDBOX}/run-pg"
  [[ "${status}" -eq 0 ]]
  grep -q '^-h /tmp glass_atrium$' "${SANDBOX}/createdb-args"
  grep -qF "DATABASE_URL=postgresql://$(id -un)@localhost/glass_atrium?host=/tmp" "${FAKE_ROOT}/.env"
}

@test "socket: a GA_PG_SOCKET that is not a plain absolute path loud-fails (exit 7) before any DB action" {
  local bad
  for bad in "relative/dir" "/tmp/a b" "/tmp/x|y" "/tmp/a&b"; do
    run_setup_socket GA_PG_SOCKET="${bad}"
    [[ "${status}" -eq 7 && "${output}" == *"GA_PG_SOCKET="* ]] || {
      echo "value=${bad} status=${status}: ${output}"
      return 1
    }
    [[ ! -e "${SANDBOX}/createdb-args" && ! -e "${FAKE_ROOT}/.env" ]] || return 1
  done
}

@test "socket: GA_PG_SOCKET vs a preserved .env on another socket loud-fails (exit 7) before any DB action" {
  printf 'DATABASE_URL=postgresql://%s@localhost/glass_atrium?host=/tmp\n' "$(id -un)" >"${FAKE_ROOT}/.env"
  local before
  before="$(shasum "${FAKE_ROOT}/.env" | awk '{print $1}')"
  run_setup_socket GA_PG_SOCKET="/var/run/postgresql"
  [[ "${status}" -eq 7 ]]
  [[ "${output}" == *"host=/tmp"* ]]
  [[ ! -e "${SANDBOX}/createdb-args" ]]
  [[ "$(shasum "${FAKE_ROOT}/.env" | awk '{print $1}')" == "${before}" ]]
}

@test "socket: GA_PG_SOCKET matching the preserved .env passes the guard" {
  printf 'DATABASE_URL=postgresql://%s@localhost/glass_atrium?host=/var/run/postgresql\n' "$(id -un)" \
    >"${FAKE_ROOT}/.env"
  run_setup_socket GA_PG_SOCKET="/var/run/postgresql"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  grep -q '^-h /var/run/postgresql glass_atrium$' "${SANDBOX}/createdb-args"
}
