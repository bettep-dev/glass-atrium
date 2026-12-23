#!/usr/bin/env bats
# style-ref-readcache.bats — per-session INCREMENTAL Read-path cache for the shared
# style_ref matcher (hooks/lib/style_ref_match.py collect_read_paths).
#
# collect_read_paths formerly full-read the WHOLE session transcript on every fire. It
# now reuses a per-session on-disk cache of the Read-path set accumulated from earlier
# bytes, re-scanning only the [consumed, EOF) tail. A bounded TAIL-read accessor was
# deliberately NOT used — it would drop early-session Reads and raise FALSE
# Gaming-the-Judge WARNs. This suite pins the correctness + optimization contract:
#   (1) the resolved Read-path list + the style_ref match verdict are byte-IDENTICAL
#       to the full-scan baseline — INCLUDING an early read placed beyond any 64KB
#       tail window (a tail-read would miss it; the cache does not).
#   (2) cross-fire accumulation: append a new Read, re-fire → the set grows to the
#       new full-scan baseline while the early read stays counted.
#   (3) cache-hit reuse is genuinely tail-only: a repeat fire on an unchanged
#       transcript reads only the fingerprint header, NOT the whole file (byte tally).
#   (4) a corrupt cache falls OPEN to a full scan (no false miss).
#   (5) the STYLE_REF_READCACHE_OFF kill switch forces a full scan, identical result.
#   (6) the cache is used only in a directory of this user's own that no one else can
#       write: a link, a dir others can write, or another user's dir means a full scan
#       with the same result, and nothing is written there.
#   (7) a cache file is written through a new file of its own: a name already standing
#       there as a link is not written through.
#   (8) what the cache or the transcript holds that the scanner never wrote (a path that
#       is not a string, a line that is not an object, a name that is not a string, a
#       line nested past the parser's depth) is passed over, not raised.
#
# Hermetic: a fixture transcript + a driver.py (exec's the lib exactly as the two
# consumers do) live under mktemp; the cache dir is redirected via
# STYLE_REF_READCACHE_DIR, so no ~/.claude write. Byte-count observability is via an
# `open` shim injected into the lib's exec namespace (counts transcript reads only).

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
LIB="${GA}/hooks/lib/style_ref_match.py"

# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${LIB}" ]] || skip "lib not found: ${LIB}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"

  WORK="$(mktemp -d -t style-ref-readcache.XXXXXX)"
  export STYLE_REF_MATCH_LIB="${LIB}"
  export TPATH="${WORK}/agent-x.jsonl"
  CACHE_DIR="${WORK}/cache"
  DRIVER="${WORK}/driver.py"

  cat >"${DRIVER}" <<'PY'
import json
import os
import sys

LIB = os.environ["STYLE_REF_MATCH_LIB"]
TPATH = os.environ["TPATH"]


def read_line(name):
    return json.dumps(
        {"content": [{"type": "tool_use", "name": "Read", "input": {"file_path": name}}]}
    ) + "\n"


def noise_line(i):
    return json.dumps({"content": [{"type": "text", "text": "x" * 4000, "i": i}]}) + "\n"


def load_ns():
    ns = {}
    with open(LIB, "r", encoding="utf-8") as fh:
        code = fh.read()
    exec(compile(code, LIB, "exec"), ns)  # noqa: S102 — in-repo lib, same as the two consumers
    return ns


def counting_open_factory(counter):
    real_open = open

    def counting_open(path, mode="r", *a, **k):
        fh = real_open(path, mode, *a, **k)
        try:
            same = os.path.samefile(path, TPATH)
        except OSError:
            same = os.path.abspath(path) == os.path.abspath(TPATH)
        if not same:
            return fh

        class _Proxy:
            def __init__(self, f):
                self._f = f

            def read(self, *ra):
                data = self._f.read(*ra)
                counter[0] += len(data)
                return data

            def __iter__(self):
                for line in self._f:
                    counter[0] += len(line)
                    yield line

            def __enter__(self):
                self._f.__enter__()
                return self

            def __exit__(self, *exc):
                return self._f.__exit__(*exc)

            def __getattr__(self, name):
                return getattr(self._f, name)

        return _Proxy(fh)

    return counting_open


def main():
    cmd = sys.argv[1]

    if cmd == "build":
        with open(TPATH, "w", encoding="utf-8") as fh:
            fh.write(read_line("/abs/EARLY/style-early.ts"))
            for i in range(40):  # ~160KB — safely past any 64KB tail window
                fh.write(noise_line(i))
            fh.write(read_line("/abs/late/style-late.ts"))
        print("OK")
        return

    if cmd == "append":
        with open(TPATH, "a", encoding="utf-8") as fh:
            fh.write(read_line(sys.argv[2]))
        print("OK")
        return

    if cmd == "corrupt-cache":
        cdir = os.environ.get("STYLE_REF_READCACHE_DIR", "")
        for name in os.listdir(cdir):
            fp = os.path.join(cdir, name)
            if os.path.isfile(fp):
                with open(fp, "w", encoding="utf-8") as fh:
                    fh.write("}{ not valid json")
        print("OK")
        return

    if cmd == "append-odd-lines":
        # lines a transcript writer never makes: each must be passed over, not raised
        deep = "[" * 200000 + "]" * 200000
        with open(TPATH, "a", encoding="utf-8") as fh:
            fh.write("[1, 2]\n")
            fh.write('"only a string"\n')
            fh.write("7\n")
            fh.write(
                json.dumps(
                    {
                        "content": [
                            {"type": "tool_use", "name": ["Read"], "input": {"file_path": "/abs/odd/name-list.ts"}},
                            {"type": "tool_use", "name": {"n": "Read"}, "input": {"file_path": "/abs/odd/name-map.ts"}},
                        ]
                    }
                )
                + "\n"
            )
            fh.write(deep + "\n")
            fh.write(read_line("/abs/after/style-after.ts"))
        print("OK")
        return

    if cmd == "poison-cache-paths":
        cdir = os.environ.get("STYLE_REF_READCACHE_DIR", "")
        changed = 0
        for name in os.listdir(cdir):
            fp = os.path.join(cdir, name)
            if not os.path.isfile(fp):
                continue
            with open(fp, "r", encoding="utf-8") as fh:
                obj = json.load(fh)
            obj["paths"] = list(obj["paths"]) + [["not", "a", "string"], 5]
            with open(fp, "w", encoding="utf-8") as fh:
                json.dump(obj, fh)
            changed += 1
        print("CHANGED:" + str(changed))
        return

    if cmd == "collect-planted-temp":
        # A link stands where this process's temp file will be named; the collector
        # must not write through it.
        cdir = os.environ.get("STYLE_REF_READCACHE_DIR", "")
        victim = sys.argv[2]
        planted = 0
        for name in os.listdir(cdir):
            if ".tmp." in name:
                continue
            os.symlink(victim, os.path.join(cdir, "%s.tmp.%d" % (name, os.getpid())))
            planted += 1
        ns = load_ns()
        paths = ns["collect_read_paths"](TPATH)
        print("PATHS:" + ",".join(paths))
        print("PLANTED:" + str(planted))
        print("LEFT:" + str(sum(1 for n in os.listdir(cdir) if ".tmp." in n)))
        return

    if cmd in ("collect", "verdict", "collect-as-other-user"):
        ns = load_ns()
        if cmd == "collect-as-other-user":
            # the lib asks the os module who it runs as: answer with another user's id
            class _OtherUser:
                def __getattr__(self, name):
                    return getattr(os, name)

                def geteuid(self):
                    return os.geteuid() + 1

            ns["_srm_os"] = _OtherUser()
        counter = [0]
        ns["open"] = counting_open_factory(counter)
        paths = ns["collect_read_paths"](TPATH)
        if cmd in ("collect", "collect-as-other-user"):
            print("PATHS:" + ",".join(paths))
            print("BYTES:" + str(counter[0]))
        else:
            ref = sys.argv[2]
            print("VERDICT:" + ("true" if ns["style_ref_matches"](ref, paths) else "false"))
        return

    sys.stderr.write("unknown command: %s\n" % cmd)
    sys.exit(2)


main()
PY
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Extract a PREFIX:<value> line emitted by the driver from the captured $output.
field() {
  printf '%s\n' "${output}" | sed -n "s/^${1}://p" | head -1
}

@test "incremental result + verdict are byte-identical to the full-scan baseline (early read beyond a 64KB tail window is still counted)" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1

  # Baseline: caching OFF → pure full scan.
  run env STYLE_REF_READCACHE_OFF=1 python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local base_paths
  base_paths="$(field PATHS)"

  # Incremental: caching ON.
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local incr_paths
  incr_paths="$(field PATHS)"

  # Order + duplicates identical, not merely set-equal.
  [[ "${base_paths}" == "${incr_paths}" ]] || return 1
  # The early read (offset 0, ~160KB before EOF) survives — a tail-read would drop it.
  [[ "${incr_paths}" == *"style-early.ts"* ]] || return 1
  [[ "${incr_paths}" == *"style-late.ts"* ]] || return 1

  # Verdict parity on the early read (the tail-read false-negative case).
  run env STYLE_REF_READCACHE_OFF=1 python3 "${DRIVER}" verdict "style-early.ts"
  [[ "${status}" -eq 0 ]] || return 1
  local base_verdict
  base_verdict="$(field VERDICT)"
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" verdict "style-early.ts"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field VERDICT)" == "${base_verdict}" ]] || return 1
  [[ "${base_verdict}" == "true" ]] || return 1
}

@test "cross-fire accumulation: append a new read then re-fire → new full-scan baseline, early read retained" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1

  # Fire 1 populates the cache.
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1

  # Session grows.
  run python3 "${DRIVER}" append "/abs/new/style-new.ts"
  [[ "${status}" -eq 0 ]] || return 1

  # Fire 2 reuses the cached prefix + scans the new tail.
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local fire2
  fire2="$(field PATHS)"

  # Grown full-scan baseline (caching OFF) for comparison.
  run env STYLE_REF_READCACHE_OFF=1 python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local grown_base
  grown_base="$(field PATHS)"

  [[ "${fire2}" == "${grown_base}" ]] || return 1
  [[ "${fire2}" == *"style-early.ts"* ]] || return 1
  [[ "${fire2}" == *"style-new.ts"* ]] || return 1
}

@test "cache-hit reuse is tail-only: a repeat fire on an unchanged transcript does not re-read the whole file" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1

  # Fire 1: full scan → reads the whole ~160KB fixture.
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local bytes1
  bytes1="$(field BYTES)"

  # Fire 2 (separate process, unchanged file): reuses cache → reads only the header.
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local bytes2 paths2
  bytes2="$(field BYTES)"
  paths2="$(field PATHS)"

  # Fire 1 saw the full file; fire 2 the fingerprint header only (<= 1KB).
  [[ "${bytes1}" -gt 100000 ]] || return 1
  [[ "${bytes2}" -le 1024 ]] || return 1
  # Reuse did NOT drop coverage.
  [[ "${paths2}" == *"style-early.ts"* ]] || return 1
  [[ "${paths2}" == *"style-late.ts"* ]] || return 1
}

@test "corrupt cache falls open to a full scan (no false miss)" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1

  # Populate then corrupt the cache file.
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" corrupt-cache
  [[ "${status}" -eq 0 ]] || return 1

  # Baseline for comparison.
  run env STYLE_REF_READCACHE_OFF=1 python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local base_paths
  base_paths="$(field PATHS)"

  # Fire against the corrupt cache → identical full result.
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field PATHS)" == "${base_paths}" ]] || return 1
  [[ "$(field PATHS)" == *"style-early.ts"* ]] || return 1
}

@test "kill switch STYLE_REF_READCACHE_OFF forces a full scan with an identical result" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1

  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local incr_paths
  incr_paths="$(field PATHS)"

  run env STYLE_REF_READCACHE_OFF=1 STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  # Full read every time under the switch.
  [[ "$(field BYTES)" -gt 100000 ]] || return 1
  [[ "$(field PATHS)" == "${incr_paths}" ]] || return 1
}

# Count the entries of a directory (0 when it holds none).
count_entries() {
  find "$1" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' '
}

# Permission bits of a path itself (a link is not followed), as an octal string.
mode_of() {
  python3 -c 'import os, sys; print("%o" % (os.lstat(sys.argv[1]).st_mode & 0o777))' "$1"
}

@test "a new cache dir and its file are made for their owner alone" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1

  [[ "$(mode_of "${CACHE_DIR}")" == "700" ]] || return 1
  local cache_file
  cache_file="$(find "${CACHE_DIR}" -mindepth 1 -maxdepth 1 -type f | head -1)"
  [[ -n "${cache_file}" ]] || return 1
  [[ "$(mode_of "${cache_file}")" == "600" ]] || return 1
}

@test "a cache dir that is a link to another directory is not used: full scan, same result, nothing behind the link" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1
  run env STYLE_REF_READCACHE_OFF=1 python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local base_paths
  base_paths="$(field PATHS)"

  mkdir "${WORK}/elsewhere"
  chmod 700 "${WORK}/elsewhere"
  ln -s "${WORK}/elsewhere" "${CACHE_DIR}"

  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field PATHS)" == "${base_paths}" ]] || return 1
  # a repeat fire reads the whole transcript again: no cache was kept
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field PATHS)" == "${base_paths}" ]] || return 1
  [[ "$(field BYTES)" -gt 100000 ]] || return 1
  [[ "$(count_entries "${WORK}/elsewhere")" == "0" ]] || return 1
}

@test "a cache dir others can write is not used: full scan, same result, nothing written" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1
  run env STYLE_REF_READCACHE_OFF=1 python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local base_paths
  base_paths="$(field PATHS)"

  local bits
  for bits in 777 770 707 1777; do
    # the dir is empty here (asserted at the end of each round), so rmdir is enough
    [[ ! -d "${CACHE_DIR}" ]] || rmdir "${CACHE_DIR}"
    mkdir "${CACHE_DIR}"
    chmod "${bits}" "${CACHE_DIR}"
    run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
    [[ "${status}" -eq 0 ]] || return 1
    run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
    [[ "${status}" -eq 0 ]] || return 1
    [[ "$(field PATHS)" == "${base_paths}" ]] || return 1
    [[ "$(field BYTES)" -gt 100000 ]] || return 1
    [[ "$(count_entries "${CACHE_DIR}")" == "0" ]] || return 1
  done
}

@test "a cache dir another user owns is not used, a cache already in it included" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1
  # this user's own fire fills the cache, and a repeat fire reuses it
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local own_paths
  own_paths="$(field PATHS)"
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field BYTES)" -lt 100000 ]] || return 1

  # the same dir seen by a process of another user id: read in full, cache untouched
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect-as-other-user
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field PATHS)" == "${own_paths}" ]] || return 1
  [[ "$(field BYTES)" -gt 100000 ]] || return 1
}

@test "a link standing where the temp file will be named is not written through" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  run python3 "${DRIVER}" append "/abs/new/style-new.ts"
  [[ "${status}" -eq 0 ]] || return 1

  printf 'keep me\n' >"${WORK}/victim"
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect-planted-temp "${WORK}/victim"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field PLANTED)" -ge 1 ]] || return 1
  # the answer is still the whole set
  [[ "$(field PATHS)" == *"style-early.ts"* ]] || return 1
  [[ "$(field PATHS)" == *"style-new.ts"* ]] || return 1
  # the file the link points at is as it was, and the link is gone
  [[ "$(cat "${WORK}/victim")" == "keep me" ]] || return 1
  [[ "$(field LEFT)" == "0" ]] || return 1
  # no cache file became a link either
  [[ -z "$(find "${CACHE_DIR}" -mindepth 1 -type l)" ]] || return 1
}

@test "a cached path list holding anything but strings is not used: full scan, same result" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1
  run env STYLE_REF_READCACHE_OFF=1 python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  local base_paths
  base_paths="$(field PATHS)"

  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" poison-cache-paths
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field CHANGED)" -ge 1 ]] || return 1

  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field PATHS)" == "${base_paths}" ]] || return 1
  [[ "$(field BYTES)" -gt 100000 ]] || return 1
  # the verdict helper gets strings only
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" verdict "style-early.ts"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field VERDICT)" == "true" ]] || return 1
}

@test "transcript lines the scanner cannot read as a tool call are passed over, cache on or off" {
  run python3 "${DRIVER}" build
  [[ "${status}" -eq 0 ]] || return 1
  run python3 "${DRIVER}" append-odd-lines
  [[ "${status}" -eq 0 ]] || return 1

  local expected="/abs/EARLY/style-early.ts,/abs/late/style-late.ts,/abs/after/style-after.ts"
  run env STYLE_REF_READCACHE_OFF=1 python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field PATHS)" == "${expected}" ]] || return 1

  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field PATHS)" == "${expected}" ]] || return 1
  # the lines were read once and are not read again
  run env STYLE_REF_READCACHE_DIR="${CACHE_DIR}" python3 "${DRIVER}" collect
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(field PATHS)" == "${expected}" ]] || return 1
  [[ "$(field BYTES)" -lt 100000 ]] || return 1
}

# A setup skip leaves WORK unset — a failing teardown would report the skip as not ok.
@test "teardown succeeds silently when setup skipped before creating the work dir" {
  local saved="${WORK}"
  unset WORK
  run teardown
  WORK="${saved}"
  [[ "${status}" -eq 0 ]] || {
    echo "teardown without a work dir failed (status ${status}): ${output}" >&2
    return 1
  }
  [[ -z "${output}" ]] || {
    echo "teardown without a work dir wrote: ${output}" >&2
    return 1
  }
}
