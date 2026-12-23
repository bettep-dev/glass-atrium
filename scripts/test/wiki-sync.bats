#!/usr/bin/env bats
# wiki-sync.bats — runs the real wiki-sync.sh to its end, under the real wiki-lock.sh, alone and as
# the forced index sync of the nightly cycle (wiki_daemon_cycle.py), and the wiki-init-db.sh that
# creates its index.
#
# The sync does its work in a second process that the lock helper starts. That process has to find
# the interpreter and the database helper by itself: a value it only inherits is empty the day the
# set of exported names and the set of names it reads drift apart. So each test checks the result
# on disk (the indexed row, the master index) and what the database helper was called with.
#
# Hermetic: the scripts run from a copy under the test's own directory, with a stand-in for the
# database helper beside them (the real one needs psycopg and a server). HOME, the data root, the
# wiki root and both lock roots point into the test directory. The sync starts from a directory
# that is not the scripts folder, because an empty import path means the current directory and a
# run from inside scripts/ would find the helper by accident.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# The sync's own exit status for "indexed locally, nothing mirrored to the database".
MIRROR_SKIPPED=5

setup() {
  WORK="${BATS_TEST_TMPDIR}/work"
  export HOME="${WORK}/home"
  export GA_DATA_ROOT="${HOME}/.glass-atrium"
  export WIKI_ROOT="${WORK}/wiki"
  export WIKI_LOCK_ROOT="${WORK}/locks"
  export WIKI_LOCK_LEGACY_ROOT="${WORK}/legacy-tmp"
  export STUB_CALLS="${WORK}/writer-calls.tsv"
  export STUB_LOCK_DIR="${WIKI_LOCK_ROOT}/wiki-lock-wiki-sync.lock"
  SCRIPTS="${WORK}/scripts"
  DB="${WIKI_ROOT}/index/wiki.sqlite"
  MASTER_INDEX="${WIKI_ROOT}/index/master-index.md"
  mkdir -p "${HOME}" "${SCRIPTS}/lib" "${WIKI_ROOT}/notes" "${WIKI_ROOT}/raw" \
    "${WIKI_LOCK_LEGACY_ROOT}"
  cp "${GA}/scripts/wiki-sync.sh" "${GA}/scripts/wiki-lock.sh" "${GA}/scripts/wiki-init-db.sh" \
    "${GA}/scripts/wiki-schema.sql" "${SCRIPTS}/"
  cp "${GA}/scripts/lib/ga-python.sh" "${GA}/scripts/lib/path-guard.sh" "${SCRIPTS}/lib/"
  printf -- '---\ntitle: Alpha note\ntags: [first, second]\n---\nAlpha body.\n' \
    >"${WIKI_ROOT}/notes/alpha.md"
  printf -- '---\ntitle: Beta source\nsource_url: https://example.com/beta\n---\nBeta body.\n' \
    >"${WIKI_ROOT}/raw/beta.md"
  cd "${WORK}"
}

teardown() {
  # a sync still waiting inside the stand-in ends once its gate is open
  [[ -z "${STUB_GATE:-}" ]] || : >"${STUB_GATE}"
}

# Stand-in for _pg_dual_write_daemon.py: one line per call — the operation, whether the wiki-sync
# lock directory existed at that moment, and the note path. With STUB_GATE set, the first note
# written says so in <gate>.entered and waits for the gate file; the bound ends an abandoned run.
# clear_wiki_dirty also saves the environment it was called with, NUL-separated, in <STUB_CALLS>.env.
install_stub_writer() {
  cat >"${SCRIPTS}/_pg_dual_write_daemon.py" <<'PY'
import os
import time


def _wait_for_gate():
    gate = os.environ.get("STUB_GATE", "")
    if not gate or os.path.exists(gate):
        return
    open(gate + ".entered", "w").close()
    for _ in range(1200):
        if os.path.exists(gate):
            return
        time.sleep(0.05)


def _record(op, path=""):
    held = "held" if os.path.isdir(os.environ["STUB_LOCK_DIR"]) else "free"
    with open(os.environ["STUB_CALLS"], "a", encoding="utf-8") as calls:
        calls.write("%s\t%s\t%s\n" % (op, held, path))
    return 0


def write_wiki_note(**args):
    _wait_for_gate()
    return _record("write_wiki_note", args["path"])


def bump_wiki_dirty():
    return _record("bump_wiki_dirty")


def clear_wiki_dirty():
    with open(os.environ["STUB_CALLS"] + ".env", "wb") as seen:
        seen.writelines(k + b"=" + v + b"\0" for k, v in os.environb.items())
    return _record("clear_wiki_dirty")
PY
}

install_cycle_module() {
  mkdir -p "${WORK}/hooks"
  cp "${GA}/scripts/wiki_daemon_cycle.py" "${SCRIPTS}/"
  # what the module imports from the hooks folder beside scripts/
  cp "${GA}/hooks/daemon_config.py" "${GA}/hooks/ga_paths.py" "${GA}/hooks/claude_call_sandbox.py" \
    "${WORK}/hooks/"
}

# The health check of wiki-metrics.sh, run on the copies; the crontab it reads is a stand-in.
install_health_check() {
  unset CLAUDE_CONFIG_DIR
  cp "${GA}/scripts/wiki-metrics.sh" "${SCRIPTS}/"
  cp "${GA}/scripts/lib/claude-memory-dir.sh" "${SCRIPTS}/lib/"
  mkdir -p "${WORK}/bin"
  printf '#!/bin/sh\nexit 1\n' >"${WORK}/bin/crontab"
  chmod +x "${WORK}/bin/crontab"
}

run_health_check() {
  PATH="${WORK}/bin:${PATH}" run --separate-stderr bash "${SCRIPTS}/wiki-metrics.sh" --health
}

# wait_until <seconds> <command...> — 0 as soon as the command succeeds, 1 when the time is up.
wait_until() {
  local deadline=$((SECONDS + $1))
  shift
  until "$@"; do
    ((SECONDS < deadline)) || return 1
    sleep 0.1
  done
}

indexed_title() {
  sqlite3 "${DB}" "SELECT title FROM notes WHERE path = '$1';"
}

# Stand-in in $1 for a sqlite3 built without the full-text module: like the real one it opens
# (creates) the database file, then refuses SQL, given as an argument or on stdin, that names it.
install_sqlite_without_fts5() {
  mkdir -p "$1"
  cat >"$1/sqlite3" <<'SH'
#!/bin/sh
[ "$1" != "-bail" ] || shift
[ "$1" = ":memory:" ] || : >>"$1"
case "$* $(cat)" in
  *fts5*)
    echo "Runtime error near line 50: no such module: fts5" >&2
    exit 1
    ;;
esac
SH
  chmod -- 755 "$1/sqlite3"
}

@test "a sync under the lock helper indexes the files and hands each one to the database helper" {
  install_stub_writer
  run --separate-stderr bash "${SCRIPTS}/wiki-sync.sh"
  [[ "${status}" -eq 0 ]] || {
    printf 'exit %s\n%s\n' "${status}" "${stderr}"
    return 1
  }
  [[ "$(indexed_title notes/alpha.md)" == "Alpha note" ]] || return 1
  [[ "$(indexed_title raw/beta.md)" == "Beta source" ]] || return 1
  run grep -F -- '- [Alpha note](notes/alpha.md)' "${MASTER_INDEX}"
  [[ "${status}" -eq 0 ]] || return 1
  run grep -Fx -- "write_wiki_note	held	notes/alpha.md" "${STUB_CALLS}"
  [[ "${status}" -eq 0 ]] || return 1
  run grep -Fx -- "write_wiki_note	held	raw/beta.md" "${STUB_CALLS}"
  [[ "${status}" -eq 0 ]] || return 1
  run grep -Fx -- "clear_wiki_dirty	held	" "${STUB_CALLS}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ ! -e "${STUB_LOCK_DIR}" ]] || return 1
}

@test "--force-index reaches the run under the lock: a clean index is written again" {
  install_stub_writer
  run --separate-stderr bash "${SCRIPTS}/wiki-sync.sh"
  [[ "${status}" -eq 0 ]] || return 1
  : >"${MASTER_INDEX}"
  run --separate-stderr bash "${SCRIPTS}/wiki-sync.sh"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${stderr}" == *"master_index=skipped (clean)"* ]] || return 1
  [[ ! -s "${MASTER_INDEX}" ]] || return 1
  run --separate-stderr bash "${SCRIPTS}/wiki-sync.sh" --force-index
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${stderr}" == *"master_index=regenerated"* ]] || return 1
  run grep -F -- '- [Alpha note](notes/alpha.md)' "${MASTER_INDEX}"
  [[ "${status}" -eq 0 ]] || return 1
}

@test "without the database helper the local index is still written and the exit status says the mirror was skipped" {
  [[ ! -e "${SCRIPTS}/_pg_dual_write_daemon.py" ]] || return 1
  run --separate-stderr bash "${SCRIPTS}/wiki-sync.sh"
  [[ "${status}" -eq "${MIRROR_SKIPPED}" ]] || {
    printf 'exit %s, expected %s\n%s\n' "${status}" "${MIRROR_SKIPPED}" "${stderr}"
    return 1
  }
  [[ "${stderr}" == *"nothing was mirrored to the database"* ]] || return 1
  [[ "$(indexed_title notes/alpha.md)" == "Alpha note" ]] || return 1
  [[ ! -e "${STUB_CALLS}" ]] || return 1
  run grep -F -- '- [Alpha note](notes/alpha.md)' "${MASTER_INDEX}"
  [[ "${status}" -eq 0 ]] || return 1
}

@test "a first sync passes over a sqlite3 without FTS5 and builds the index with the next one on PATH" {
  install_stub_writer
  install_sqlite_without_fts5 "${WORK}/no-fts5"
  run --separate-stderr env PATH="${WORK}/no-fts5:${PATH}" bash "${SCRIPTS}/wiki-sync.sh"
  [[ "${status}" -eq 0 ]] || {
    printf 'exit %s\n%s\n' "${status}" "${stderr}"
    return 1
  }
  [[ "$(indexed_title notes/alpha.md)" == "Alpha note" ]] || return 1
}

@test "with no FTS5 sqlite3 on PATH a first sync names the binary and the module and leaves no database" {
  local tool
  install_stub_writer
  install_sqlite_without_fts5 "${WORK}/no-fts5"
  # the only folder on PATH: the system folders hold a sqlite3 of their own
  for tool in bash cat dirname env mkdir python3; do
    ln -s "$(command -v "${tool}")" "${WORK}/no-fts5/${tool}"
  done
  run --separate-stderr env PATH="${WORK}/no-fts5" bash "${SCRIPTS}/wiki-sync.sh"
  [[ "${status}" -eq 1 ]] || {
    printf 'exit %s, expected 1\n%s\n' "${status}" "${stderr}"
    return 1
  }
  [[ "${stderr}" == *"FTS5"*"${WORK}/no-fts5/sqlite3: "*"no such module: fts5"* ]] || {
    printf 'the line does not name the module and the binary\n%s\n' "${stderr}"
    return 1
  }
  [[ ! -e "${DB}" ]] || return 1
}

@test "a copy with no lock helper beside it says so and still syncs" {
  install_stub_writer
  chmod -- 644 "${SCRIPTS}/wiki-lock.sh"
  # the store copy the script falls back to is absent too (HOME is the test's own)
  [[ ! -e "${HOME}/.glass-atrium/scripts/wiki-lock.sh" ]] || return 1
  run --separate-stderr bash "${SCRIPTS}/wiki-sync.sh"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${stderr}" == *"lock helper missing; running without lock"* ]] || return 1
  [[ "$(indexed_title notes/alpha.md)" == "Alpha note" ]] || return 1
  run grep -Fx -- "write_wiki_note	free	notes/alpha.md" "${STUB_CALLS}"
  [[ "${status}" -eq 0 ]] || return 1
}

@test "the nightly cycle finds the sync script beside its module and its forced sync indexes the files" {
  install_stub_writer
  install_cycle_module
  run --separate-stderr python3 "${SCRIPTS}/wiki_daemon_cycle.py" \
    --wiki-root "${WIKI_ROOT}" --out "${WORK}/report.json"
  [[ "${status}" -eq 0 ]] || {
    printf 'exit %s\n%s\n' "${status}" "${stderr}"
    return 1
  }
  [[ "$(indexed_title raw/beta.md)" == "Beta source" ]] || return 1
  run grep -Fx -- "write_wiki_note	held	notes/alpha.md" "${STUB_CALLS}"
  [[ "${status}" -eq 0 ]] || return 1
  run grep -c -e '"mode": "real"' -e '"exit_code": 0' "${WORK}/report.json"
  [[ "${output}" -eq 2 ]] || return 1
  run grep -F -- '- [Alpha note](notes/alpha.md)' "${MASTER_INDEX}"
  [[ "${status}" -eq 0 ]] || return 1
}

@test "a sync that outlasts the nightly cycle's time limit keeps the lock until it has finished writing" {
  install_stub_writer
  install_cycle_module
  export STUB_GATE="${WORK}/gate"
  cat >"${WORK}/short_limit.py" <<'PY'
import functools
import sys

sys.path.insert(0, sys.argv.pop(1))
import wiki_daemon_cycle as cycle

cycle.run_force_index_sync = functools.partial(cycle.run_force_index_sync, timeout_sec=5)
sys.exit(cycle._main(sys.argv[1:]))
PY
  run --separate-stderr python3 "${WORK}/short_limit.py" "${SCRIPTS}" \
    --wiki-root "${WIKI_ROOT}" --out "${WORK}/report.json"
  [[ "${status}" -eq 4 && "${stderr}" == *"timeout after 5s"* ]] || {
    printf 'exit %s\n%s\n' "${status}" "${stderr}"
    return 1
  }
  wait_until 30 test -e "${STUB_GATE}.entered" || return 1

  # the first sync is still inside its write: nobody else gets the lock
  run bash "${SCRIPTS}/wiki-lock.sh" with wiki-sync 1 -- true
  [[ "${status}" -eq 2 ]] || {
    printf 'exit %s, expected the lock time-out (2)\n%s\n' "${status}" "${output}"
    return 1
  }

  : >"${STUB_GATE}"
  wait_until 30 test ! -e "${STUB_LOCK_DIR}" || return 1
  run --separate-stderr bash "${SCRIPTS}/wiki-sync.sh"
  [[ "${status}" -eq 0 && "$(indexed_title notes/alpha.md)" == "Alpha note" ]] || {
    printf 'exit %s\n%s\n' "${status}" "${stderr}"
    return 1
  }
}

@test "a sync started with the environment of a locked sync takes the lock itself" {
  local entry
  local -a inherited=()
  install_stub_writer
  run --separate-stderr bash "${SCRIPTS}/wiki-sync.sh"
  [[ "${status}" -eq 0 ]] || {
    printf 'exit %s\n%s\n' "${status}" "${stderr}"
    return 1
  }
  while IFS= read -r -d '' entry; do
    inherited+=("${entry}")
  done <"${STUB_CALLS}.env"
  : >"${STUB_CALLS}"
  run --separate-stderr env "${inherited[@]}" bash "${SCRIPTS}/wiki-sync.sh" --force-index
  [[ "${status}" -eq 0 ]] || {
    printf 'exit %s\n%s\n' "${status}" "${stderr}"
    return 1
  }
  run cat "${STUB_CALLS}"
  [[ "${output}" == "clear_wiki_dirty	held	" ]] || {
    printf '%s\n' "${output}"
    return 1
  }
}

@test "the health check names a skipped database mirror as its own result and still runs the sync twice" {
  install_health_check
  cat >"${SCRIPTS}/_pg_dual_write_daemon.py" <<'PY'
import os

with open(os.environ["STUB_CALLS"], "a", encoding="utf-8") as calls:
    calls.write("load\n")
raise ImportError("no database driver")
PY
  run_health_check
  [[ "${status}" -eq 0 && "${output}" == *"wiki-sync idempotent: MIRROR SKIPPED (local index current)"* ]] || {
    printf 'exit %s\n%s\n%s\n' "${status}" "${output}" "${stderr}"
    return 1
  }
  run grep -c load "${STUB_CALLS}"
  [[ "${output}" -eq 2 ]] || {
    printf 'syncs started: %s\n' "${output}"
    return 1
  }
}

@test "the health check passes a sync that mirrors both times" {
  install_health_check
  install_stub_writer
  run_health_check
  [[ "${status}" -eq 0 && "${output}" == *"wiki-sync idempotent: OK"* ]] || {
    printf 'exit %s\n%s\n%s\n' "${status}" "${output}" "${stderr}"
    return 1
  }
}

@test "the health check fails a sync that cannot run" {
  install_health_check
  mv -- "${SCRIPTS}/lib/ga-python.sh" "${SCRIPTS}/lib/ga-python.sh.away"
  run_health_check
  [[ "${status}" -eq 0 && "${output}" == *"wiki-sync idempotent: FAIL"* ]] || {
    printf 'exit %s\n%s\n%s\n' "${status}" "${output}" "${stderr}"
    return 1
  }
}
