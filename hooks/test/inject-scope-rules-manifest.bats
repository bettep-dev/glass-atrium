#!/usr/bin/env bats
# inject-scope-rules-manifest.bats — C03: the bounded per-spawn injection manifest and its reader.
#
#   The drop sink records only what was SHED, so "did this agent actually see that rule at that spawn"
#   was an assumption. C03 emits one bounded manifest line per injection-attempted spawn naming the
#   kept block labels with their source paths, the assembled byte size and an optional digest. Its
#   reader (`--manifest-coverage`) is a required co-deliverable: the writer alone is an orphaned signal.
#
#   ACs pinned here:
#     AC1  an injection-attempted spawn emits EXACTLY one manifest line naming the kept block labels
#          and the assembled byte size (which equals the bytes actually delivered to the child).
#     AC2  an operator introspection mode (--drop-rate / --manifest-coverage) emits NO manifest line.
#     AC3  the manifest writes to its OWN sink: the drop-rate numerator and denominator are identical
#          with manifest emission enabled.
#     AC4  an unwritable manifest sink leaves the injection and the exit status unchanged (fail-open).
#     AC5  an absent digest tool still writes the line, without a digest field, exit status unchanged.
#     AC7  the reader reports per-agent block coverage matching the fixture sink.
#
#   Session field, backstop and spool window pinned here:
#     - every line carries the envelope's session_id as a path-safe key (`unknown` when absent),
#       ahead of the line-final `blocks=`.
#     - every line carries the canary exposure fields arm, salt_id, delivered and delivered_hash, in that
#       order, after ctx_bytes (and digest) and ahead of the line-final `blocks=`.
#     - the spawn-path delete is a backstop: a log at 64 MiB survives a spawn, one above it is deleted.
#     - the reader counts the live log plus every spool named by the rotation contract
#       `<live log>.<UTC %Y%m%dT%H%M%SZ>.<pid>.spool`, and no other file beside it.
#
#   FAIL-AT-HEAD: 9 of the 11 C03 rows fail against the pre-C03 hook, which writes no manifest sink at all
#   and treats the reader flag as an ordinary no-arg hook invocation. Every row that could pass VACUOUSLY
#   on an absent sink (the one that asserts a field is NOT present) is anchored by an accompanying
#   line-count assertion, so absence of the whole sink fails it. AC3 and AC4 are the two deliberate
#   exceptions — preserved invariants guarding that the new sink never corrupts the drop-rate signal and
#   that its append can never trip the ERR trap into a spawn-suppressing exit.
#
# BATS GATING NOTE: @test bodies run under errexit; a mid-body bare `[[ ]]` / `(( ))` is inert on
#   bash 3.2.57 but GATES on CI's bash 5.3.9 — `[ ]` and plain commands gate on BOTH (measured,
#   bats 1.13.0 on both legs, so bash is the variable, not bats). Every assertion `return 1`s on
#   mismatch, so EACH one independently fails the test.

HOOK_SH="${BATS_TEST_DIRNAME}/../inject-scope-rules.sh"

setup() {
  [[ -x "${HOOK_SH}" ]] || skip "hook not executable: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"

  MANIFEST="${BATS_TEST_TMPDIR}/manifest.log"
  DROPLOG="${BATS_TEST_TMPDIR}/drop.log"
  COUNTER="${BATS_TEST_TMPDIR}/spawns.count"

  # A BUDGET-DEV fixture whose one small block sits well under the ceiling → a no-drop spawn.
  BUDGET_FIT="${BATS_TEST_TMPDIR}/budget-fit.md"
  printf '%s\n' \
    'preamble (must not reach the child)' \
    '<!-- AGENT-INJECT:BUDGET-DEV:START -->' \
    '**Budget sizing (test block)**' \
    'body line' \
    '<!-- AGENT-INJECT:BUDGET-DEV:END -->' \
    'trailer (must not reach the child)' >"${BUDGET_FIT}"

  # An oversized (~11 KB) BUDGET-DEV fixture whose block alone exceeds the ceiling → forces a drop.
  BUDGET_BIG="${BATS_TEST_TMPDIR}/budget-big.md"
  {
    printf '%s\n' 'preamble' '<!-- AGENT-INJECT:BUDGET-DEV:START -->' '**Budget sizing (test block)**'
    head -c 11000 /dev/zero | tr '\0' 'x'
    printf '\n%s\n%s\n' '<!-- AGENT-INJECT:BUDGET-DEV:END -->' 'trailer'
  } >"${BUDGET_BIG}"
}

# Drive the hook's SubagentStart injection path. All scope sources except the BUDGET-DEV block are
# sandboxed to /nonexistent and the meter is off, so for a BUDGET_DEV_AGENTS member the assembly is
# emit + budget-dev. HOME is the per-test sandbox, so the default log root never reaches the real one.
# $1=agent $2=budget source $3=extra env assignment (may be empty) · SESSION_FIELD=optional JSON
# fragment appended to the envelope (e.g. `,"session_id":"s1"`).
run_inject() {
  local agent="${1}" budget_src="${2}" extra="${3:-IGNORED_BY_HOOK=1}"
  run bash -c '
    agent="$1"; hook="$2"; budget="$3"; extra="$4"
    manifest="$5"; droplog="$6"; counter="$7"; ceiling="$8"; session_field="$9"; home="${10}"
    printf "%s" "{\"agent_type\":\"${agent}\",\"agent_id\":\"sess-A1\"${session_field}}" | env \
      -u GA_DATA_ROOT \
      HOME="${home}" \
      INJECT_SCOPE_RULES_MANIFEST_LOG="${manifest}" \
      INJECT_SCOPE_RULES_DROP_LOG="${droplog}" \
      INJECT_SCOPE_RULES_SPAWN_COUNTER="${counter}" \
      INJECT_SCOPE_RULES_CTX_MAX_BYTES="${ceiling}" \
      SUBAGENT_BUDGET_METER_OFF=1 \
      INJECT_SCOPE_RULES_AGENTS_DIR=/nonexistent \
      INJECT_SCOPE_RULES_BUDGET_SRC="${budget}" \
      INJECT_SCOPE_RULES_WIKI_UNTRUSTED_SRC=/nonexistent \
      "${extra}" \
      "${hook}"
  ' _ "${agent}" "${HOOK_SH}" "${budget_src}" "${extra}" \
    "${MANIFEST}" "${DROPLOG}" "${COUNTER}" "${CEILING_OVERRIDE:-9984}" "${SESSION_FIELD:-}" \
    "${BATS_TEST_TMPDIR}/home"
}

# Drive an operator introspection mode. stdin is /dev/null so a pre-C03 hook (no dispatch for the new
# mode → hook_read_input's blocking cat) cannot hang the suite. $1=mode flag.
run_query() {
  run bash -c '
    hook="$1"; mode="$2"; manifest="$3"; droplog="$4"; counter="$5"; home="$6"
    env -u GA_DATA_ROOT HOME="${home}" \
      INJECT_SCOPE_RULES_MANIFEST_LOG="${manifest}" \
      INJECT_SCOPE_RULES_DROP_LOG="${droplog}" \
      INJECT_SCOPE_RULES_SPAWN_COUNTER="${counter}" \
      "${hook}" "${mode}" </dev/null
  ' _ "${HOOK_SH}" "${1}" "${MANIFEST}" "${DROPLOG}" "${COUNTER}" "${BATS_TEST_TMPDIR}/home"
}

manifest_lines() {
  if [[ -f "${MANIFEST}" ]]; then
    grep -c ' MANIFEST ' "${MANIFEST}" || true
  else
    printf '0'
  fi
}

assert_status() {
  [[ "${status}" -eq "${1}" ]] || {
    echo "expected status ${1}, got ${status} (output: ${output})" >&2
    return 1
  }
}

assert_contains() {
  printf '%s' "${output}" | grep -qF "${1}" || {
    echo "output missing '${1}' (output: ${output})" >&2
    return 1
  }
}

assert_manifest_has() {
  grep -qF "${1}" "${MANIFEST}" || {
    echo "manifest missing '${1}' (log: $(cat "${MANIFEST}" 2>/dev/null))" >&2
    return 1
  }
}

# Append $3 hand-written MANIFEST lines for agent $2 to file $1 — a spool or decoy the hook never writes.
write_manifest_lines() {
  local file="${1}" agent="${2}" count="${3}" i
  for ((i = 0; i < count; i++)); do
    printf '2026-10-05T12:00:00Z [inject-scope-rules] MANIFEST agent_id=a%s session_id=s1 agent=%s ctx_bytes=10 blocks=emit:/e\n' \
      "${i}" "${agent}" >>"${file}"
  done
}

# ── AC1 — exactly one line per attempted spawn, naming kept labels + assembled bytes ───────────────

@test "AC1: an injection-attempted spawn emits exactly one manifest line naming kept blocks and bytes" {
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  [[ "$(manifest_lines)" == "1" ]] || {
    echo "expected 1 manifest line, got $(manifest_lines) (log: $(cat "${MANIFEST}" 2>/dev/null))" >&2
    return 1
  }
  assert_manifest_has 'agent=glass-atrium-dev-front'
  assert_manifest_has 'agent_id=sess-A1'
  # Kept labels carry their source path; the budget-dev block's path is the fixture it was extracted from.
  assert_manifest_has "budget-dev:${BUDGET_FIT}"
  assert_manifest_has 'blocks=emit:'
  # The recorded size equals the bytes actually delivered to the child.
  local recorded delivered
  recorded="$(grep -o 'ctx_bytes=[0-9]*' "${MANIFEST}" | head -1 | cut -d= -f2)"
  # `run` merges stderr (the fail-open diagnostics for the /nonexistent sources) into $output — the
  # JSON envelope is the one line starting with '{'.
  delivered="$(printf '%s\n' "${output}" | grep -m1 '^{' | jq -j '.hookSpecificOutput.additionalContext' | wc -c | tr -cd '0-9')"
  [[ -n "${recorded}" && "${recorded}" == "${delivered}" ]] || {
    echo "ctx_bytes=${recorded} != delivered ${delivered}" >&2
    return 1
  }
}

@test "AC1: three attempted spawns emit exactly three manifest lines" {
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  run_inject "glass-atrium-dev-node" "${BUDGET_FIT}"
  assert_status 0
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  [[ "$(manifest_lines)" == "3" ]] || {
    echo "expected 3 manifest lines, got $(manifest_lines)" >&2
    return 1
  }
}

@test "AC1: a shed block is absent from the manifest's kept-block list" {
  run_inject "glass-atrium-dev-front" "${BUDGET_BIG}"
  assert_status 0
  assert_manifest_has 'blocks=emit:'
  ! grep -q 'budget-dev:' "${MANIFEST}" || {
    echo "manifest names a block that was shed (log: $(cat "${MANIFEST}"))" >&2
    return 1
  }
}

# ── AC2 — introspection modes emit no manifest line ────────────────────────────────────────────────

@test "AC2: the operator introspection modes emit no manifest line (delta 0)" {
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  # Anchored, not vacuous: the spawn above must have written exactly one line, and neither query may
  # add to it (an absent sink would fail the anchor rather than pass the delta).
  [[ "$(manifest_lines)" == "1" ]] || {
    echo "expected 1 manifest line before the queries, got $(manifest_lines)" >&2
    return 1
  }
  run_query --drop-rate
  assert_status 0
  run_query --manifest-coverage
  assert_status 0
  [[ "$(manifest_lines)" == "1" ]] || {
    echo "introspection changed the manifest count to $(manifest_lines)" >&2
    return 1
  }
}

# ── AC3 — the manifest has its OWN sink: drop-rate numerator and denominator are untouched ─────────

@test "AC3: with manifest emission enabled the drop-rate reports the same numerator and denominator" {
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  run_inject "glass-atrium-dev-front" "${BUDGET_BIG}"
  assert_status 0
  run_query --drop-rate
  assert_status 0
  assert_contains "drops=1"
  assert_contains "injection_attempted=3"
  # The manifest never lands in the drop sink (the two sinks are distinct files).
  ! grep -q ' MANIFEST ' "${DROPLOG}" || {
    echo "a manifest row polluted the drop sink (log: $(cat "${DROPLOG}"))" >&2
    return 1
  }
}

# ── AC4 — unwritable manifest sink → injection and exit status unchanged ───────────────────────────

@test "AC4: an unwritable manifest sink still exits 0 with the injection intact" {
  local blocker="${BATS_TEST_TMPDIR}/blocker"
  : >"${blocker}"
  MANIFEST="${blocker}/sub/manifest.log"
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  assert_contains 'additionalContext'
  assert_contains 'REQUIRED by the outcome recorder'
  assert_contains 'Budget sizing (test block)'
}

# ── AC5 — absent digest tool → line still written, digest field omitted ────────────────────────────

@test "AC5: an absent digest tool writes the manifest line without a digest field" {
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}" \
    "INJECT_SCOPE_RULES_DIGEST_CMD=ga-no-such-digest-tool"
  assert_status 0
  [[ "$(manifest_lines)" == "1" ]] || {
    echo "expected 1 manifest line, got $(manifest_lines)" >&2
    return 1
  }
  ! grep -q 'digest=' "${MANIFEST}" || {
    echo "digest field present despite an absent tool (log: $(cat "${MANIFEST}"))" >&2
    return 1
  }
  assert_manifest_has 'ctx_bytes='
  assert_contains 'Budget sizing (test block)'
}

@test "AC5: a present digest tool records a digest field" {
  command -v shasum >/dev/null 2>&1 || command -v sha256sum >/dev/null 2>&1 || skip "no digest tool"
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  grep -qE 'digest=[0-9a-f]{64}' "${MANIFEST}" || {
    echo "no hex digest recorded (log: $(cat "${MANIFEST}"))" >&2
    return 1
  }
}

# ── AC7 — the reader reports per-agent block coverage over the sink ────────────────────────────────

@test "AC7: the reader reports per-agent block coverage matching the fixture" {
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  run_inject "glass-atrium-dev-node" "${BUDGET_FIT}"
  assert_status 0
  run_query --manifest-coverage
  assert_status 0
  assert_contains "records=3 agents=2"
  assert_contains "agent=glass-atrium-dev-front spawns=2 blocks=emit:2,budget-dev:2"
  assert_contains "agent=glass-atrium-dev-node spawns=1 blocks=emit:1,budget-dev:1"
}

@test "AC7: the reader reads an absent sink as zero records, not missing data" {
  run_query --manifest-coverage
  assert_status 0
  assert_contains "records=0 agents=0"
}

@test "AC7: coverage distinguishes a spawn that kept a block from one that shed it" {
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  run_inject "glass-atrium-dev-front" "${BUDGET_BIG}"
  assert_status 0
  run_query --manifest-coverage
  assert_status 0
  # Two spawns, but the budget-dev block reached the child only once.
  assert_contains "agent=glass-atrium-dev-front spawns=2 blocks=emit:2,budget-dev:1"
}

# S5: the roster is single-sourced (MANIFEST_BLOCK_LABELS drives both the writer loop and the
# reader's awk split), but manifest_block_kept's `case` still enumerates the labels — a case cannot
# be derived from a list. Pin the two equal: a new block added to the roster without a case
# arm (or the reverse) fails here instead of silently under-reporting in the coverage query.
@test "AC8: manifest_block_kept case arms equal the MANIFEST_BLOCK_LABELS roster" {
  local roster arms
  roster="$(grep -m1 '^readonly MANIFEST_BLOCK_LABELS=' "${HOOK_SH}" \
    | sed 's/.*="//; s/"$//' | tr ' ' '\n' | sort | tr '\n' ' ')"
  arms="$(awk '/^manifest_block_kept\(\)/ { on = 1; next } on && /^}/ { exit } on' "${HOOK_SH}" \
    | grep -Eo '^[[:space:]]+[a-z][a-z|* -]*\)' | tr -d ' )' | tr '|' '\n' \
    | grep -v '^\*$' | sort | tr '\n' ' ')"
  [[ -n "${roster}" ]] || { echo "roster not found in ${HOOK_SH}" >&2; return 1; }
  [[ "${roster}" == "${arms}" ]] || {
    echo "roster != case arms" >&2; echo "roster: ${roster}" >&2; echo "arms  : ${arms}" >&2; return 1
  }
}

@test "a manifest line carries the envelope session_id as a path-safe key, unknown when absent" {
  local row name field want i=0
  local -a rows=(
    'uuid session id|,"session_id":"7c1b5a9e-3d42-4f86-b0e7-25a9c4d813f6"|7c1b5a9e-3d42-4f86-b0e7-25a9c4d813f6'
    'hostile session id|,"session_id":"../x y;z"|xyz'
    'empty session id|,"session_id":""|unknown'
    'absent session id||unknown'
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name field want <<<"${row}"
    i=$((i + 1))
    MANIFEST="${BATS_TEST_TMPDIR}/session-${i}.log"
    SESSION_FIELD="${field}"
    run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
    [[ "${status}" -eq 0 ]] || { echo "${name}: status ${status} (output: ${output})"; return 1; }
    grep -qE " MANIFEST agent_id=[^ ]+ session_id=${want} .* blocks=" "${MANIFEST}" || {
      echo "${name}: no session_id=${want} ahead of blocks= (log: $(cat "${MANIFEST}" 2>/dev/null))"
      return 1
    }
    [[ "$(grep -o ' session_id=' "${MANIFEST}" | wc -l | tr -cd '0-9')" == "1" ]] || {
      echo "${name}: expected exactly one session_id field (log: $(cat "${MANIFEST}"))"
      return 1
    }
  done
}

# Write a canary for glass-atrium-dev-front under the sandbox data root with salt $1, valid unless $2
# names one delivery-check failure (expired · aged past the lease · hash mismatch · over the cap ·
# unsealed); prints the text's Python hashlib hash, the daemon's side of the contract. Sealed as the
# daemon seals it (autoagent/lib/daemon_signing.py, key under the sandbox data root) unless unsealed.
write_front_canary() {
  local root="${BATS_TEST_TMPDIR}/home/.glass-atrium"
  local dir="${root}/data/learning/canary"
  mkdir -p "${dir}"
  GA_DATA_ROOT="${root}" python3 - "${dir}/glass-atrium-dev-front.json" "${1}" "${2:-valid}" \
    "${BATS_TEST_DIRNAME}/../../autoagent/lib" <<'PY'
import hashlib, json, os, sys, time
path, salt, variant, lib = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
sys.path.insert(0, lib)
import daemon_signing
now = int(time.time())
text = "C" * 1201 if variant == "overcap" else "CANARY_EXPOSURE_TEXT"
digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
stored = "0" * 64 if variant == "mismatch" else digest
expires_at = now - 60 if variant == "expired" else now + 3600
body = {"salt": salt, "text_sha256": stored, "expires_at": expires_at, "text": text}
if variant != "unsealed":
    body["mac"] = daemon_signing.sign(
        daemon_signing.PURPOSE.CANARY_FILE,
        daemon_signing.get_canary_fields("glass-atrium-dev-front", body),
    )
with open(path, "w", encoding="utf-8") as fh:
    json.dump(body, fh)
if variant == "aged":
    # past the hook's CANARY_MAX_LEASE_MINUTES (3600)
    aged = now - (3600 + 60) * 60
    os.utime(path, (aged, aged))
print(digest, end="")
PY
}

@test "a manifest line carries arm, salt_id, delivered and delivered_hash in order ahead of blocks=" {
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  local row name salt variant extra want hash i=0
  # name|salt (empty = no canary file, so that row runs first)|fixture variant|extra env|want — salt 2
  # puts sess-A1 in the treatment arm, salt 8 in control; with no digest tool the arm is left to the
  # daemon's recomputation. A present file failing a delivery check still records its salt and arm.
  local -a rows=(
    'no canary file||||arm=none salt_id=none delivered=0 delivered_hash=none'
    'treatment-arm canary|2|valid||arm=1 salt_id=2 delivered=1 delivered_hash=HASH'
    'control-arm canary|8|valid||arm=0 salt_id=8 delivered=0 delivered_hash=none'
    'no digest tool|2|valid|INJECT_SCOPE_RULES_DIGEST_CMD=ga-no-such-digest-tool|arm=none salt_id=2 delivered=0 delivered_hash=none'
    'expired treatment-arm canary|2|expired||arm=1 salt_id=2 delivered=0 delivered_hash=none'
    'treatment-arm canary aged past the lease|2|aged||arm=1 salt_id=2 delivered=0 delivered_hash=none'
    'treatment-arm canary with a hash mismatch|2|mismatch||arm=1 salt_id=2 delivered=0 delivered_hash=none'
    'treatment-arm canary over the cap|2|overcap||arm=1 salt_id=2 delivered=0 delivered_hash=none'
    'unsealed treatment-arm canary|2|unsealed||arm=1 salt_id=2 delivered=0 delivered_hash=none'
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name salt variant extra want <<<"${row}"
    i=$((i + 1))
    MANIFEST="${BATS_TEST_TMPDIR}/exposure-${i}.log"
    if [[ -n "${salt}" ]]; then
      hash="$(write_front_canary "${salt}" "${variant}")" || { echo "${name}: fixture failed"; return 1; }
      want="${want/HASH/${hash}}"
    fi
    run_inject "glass-atrium-dev-front" "${BUDGET_FIT}" "${extra}"
    [[ "${status}" -eq 0 ]] || { echo "${name}: status ${status} (output: ${output})"; return 1; }
    grep -qE " ctx_bytes=[0-9]+( digest=[0-9a-f]{64})? ${want} blocks=" "${MANIFEST}" || {
      echo "${name}: want [${want}] between ctx_bytes and blocks= (log: $(cat "${MANIFEST}" 2>/dev/null))"
      return 1
    }
  done
}

# Spawn-path delete is only a backstop — the daemon rotation owns the log bound.
@test "a log at the 64 MiB backstop survives a spawn and a log above it is deleted" {
  local row name size want got i=0
  local -a rows=(
    'log at the backstop|67108864|kept'
    'log one byte above the backstop|67108865|deleted'
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name size want <<<"${row}"
    i=$((i + 1))
    MANIFEST="${BATS_TEST_TMPDIR}/backstop-${i}.log"
    printf 'sentinel-head\n' >"${MANIFEST}"
    # Sparse extension to the exact size: stock macOS ships dd but no truncate.
    dd if=/dev/zero of="${MANIFEST}" bs=1 count=0 seek="${size}" 2>/dev/null
    got="$(wc -c <"${MANIFEST}" | tr -cd '0-9')"
    [[ "${got}" == "${size}" ]] || { echo "${name}: fixture is ${got} bytes, want ${size}"; return 1; }
    run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
    [[ "${status}" -eq 0 ]] || { echo "${name}: status ${status} (output: ${output})"; return 1; }
    got="$(head -n1 "${MANIFEST}")"
    if [[ "${want}" == "kept" ]]; then
      [[ "${got}" == "sentinel-head" ]] || { echo "${name}: the log was deleted (head: ${got:0:80})"; return 1; }
      tail -n1 "${MANIFEST}" | grep -aq ' MANIFEST ' || { echo "${name}: no line appended to the kept log"; return 1; }
    else
      [[ "${got}" == *" MANIFEST "* ]] || { echo "${name}: the log was not replaced (head: ${got:0:80})"; return 1; }
    fi
  done
}

@test "--manifest-coverage counts the live log and contract-named spools, never a non-matching file" {
  run_inject "glass-atrium-dev-front" "${BUDGET_FIT}"
  assert_status 0
  write_manifest_lines "${MANIFEST}.20261005T120000Z.4242.spool" "glass-atrium-dev-node" 2
  write_manifest_lines "${MANIFEST}.20261004T120000Z.17.spool" "glass-atrium-dev-node" 1
  local decoy
  for decoy in \
    "${MANIFEST}.1" \
    "${MANIFEST}.20261005T120000Z.spool" \
    "${MANIFEST}.2026-10-05T12:00:00Z.4242.spool" \
    "${MANIFEST}.20261005T120000Z.4242.spool.tmp" \
    "${MANIFEST}.20261005T120000.4242.spool" \
    "${BATS_TEST_TMPDIR}/other.log.20261005T120000Z.4242.spool"; do
    write_manifest_lines "${decoy}" "decoy" 1
  done
  run_query --manifest-coverage
  assert_status 0
  assert_contains "records=4 agents=2"
  assert_contains "agent=glass-atrium-dev-front spawns=1 blocks=emit:1,budget-dev:1"
  assert_contains "agent=glass-atrium-dev-node spawns=3 blocks=emit:3"
  ! printf '%s' "${output}" | grep -q 'agent=decoy' || {
    echo "a non-contract file was counted (output: ${output})"
    return 1
  }
}

@test "--manifest-coverage counts a pending spool when the live log was rotated away" {
  write_manifest_lines "${MANIFEST}.20261005T120000Z.4242.spool" "glass-atrium-dev-node" 2
  [[ ! -e "${MANIFEST}" ]] || { echo "live log unexpectedly present"; return 1; }
  run_query --manifest-coverage
  assert_status 0
  assert_contains "records=2 agents=1"
  assert_contains "agent=glass-atrium-dev-node spawns=2 blocks=emit:2"
}
