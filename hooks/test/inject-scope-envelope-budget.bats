#!/usr/bin/env bats
# hooks/lib/inject_chunk.py — byte budget of the text the chunker wraps around rule sections.
#
# Every SubagentStart part carries a header, one band lead per source file it draws from, and part 1
# carries the conditional-rules stanza. That wrapper is overhead on top of the rule text and is paid
# again on every spawn (a dev agent receives about ten parts). This suite pins the wrapper's size in
# 16-bit code units (what the engine's cap counts) so a later edit cannot grow it silently, and pins the
# wording the rest of the harness relies on:
#   * the header's first line, which autoagent/reviewer-catch-rate.sh matches;
#   * the any-order / stands-alone instruction and the pointer to each band's source;
#   * the instruction to Read a conditional rule in full before acting under its condition.
#
# Run via: bats hooks/test/inject-scope-envelope-budget.bats

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CHUNKER="${GA}/hooks/lib/inject_chunk.py"

# Budgets, in UTF-16 units, measured with an empty agent name and root "/r". Raising one means
# every spawn carries more wrapper text; prefer shortening the wording.
readonly HEADER_MAX=204
readonly BAND_OVERHEAD_MAX=23
readonly STANZA_LEAD_MAX=132
readonly STANZA_LINE_OVERHEAD_MAX=26

setup() {
  [[ -r "${CHUNKER}" ]] || skip "chunker not found: ${CHUNKER}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
}

# Prints one "<name> <value>" line per measurement, from the chunker's own builders.
measure() {
  python3 -I - "${CHUNKER}" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("inject_chunk", sys.argv[1])
ic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ic)

class Cfg:
    root = "/r"

one = ic.build_conditional_stanza(Cfg, [("", "")])
two = ic.build_conditional_stanza(Cfg, [("", ""), ("", "")])
line = ic.u16(two) - ic.u16(one)
print("header", ic.u16(ic.build_header("", 1, 1, 2)))
print("band", ic.u16(ic.build_band(Cfg, "")) - ic.u16("/r/"))
print("stanza_lead", ic.u16(one) - line)
print("stanza_line", line - ic.u16("/r/"))
PY
}

value_of() { awk -v k="$1" '$1 == k { print $2 }' <<<"${MEASURED}"; }

@test "header, band lead and conditional stanza stay inside their unit budgets" {
  MEASURED="$(measure)"
  local h b l n
  h="$(value_of header)"; b="$(value_of band)"; l="$(value_of stanza_lead)"; n="$(value_of stanza_line)"
  (( h <= HEADER_MAX )) || { echo "header ${h} > ${HEADER_MAX}"; return 1; }
  (( b <= BAND_OVERHEAD_MAX )) || { echo "band lead ${b} > ${BAND_OVERHEAD_MAX}"; return 1; }
  (( l <= STANZA_LEAD_MAX )) || { echo "stanza lead ${l} > ${STANZA_LEAD_MAX}"; return 1; }
  (( n <= STANZA_LINE_OVERHEAD_MAX )) || { echo "stanza line ${n} > ${STANZA_LINE_OVERHEAD_MAX}"; return 1; }
}

@test "the wrapper keeps the wording the harness and the agent rely on" {
  run python3 -I - "${CHUNKER}" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("inject_chunk", sys.argv[1])
ic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ic)

class Cfg:
    root = "/r"

header = ic.build_header("glass-atrium-qa-code-reviewer", 1, 12, 2)
first = header.split("\n")[0]
assert first == "**Scope rules — part 01 of 12 · auto-injected at spawn for glass-atrium-qa-code-reviewer**", first
assert "Parts arrive in ANY order" in header, header
assert "apply THIS part now" in header, header
assert "named source in full" in header, header
band = ic.build_band(Cfg, "scoped/x.md")
assert "`/r/scoped/x.md`" in band and "verbatim" in band, band
stanza = ic.build_conditional_stanza(Cfg, [("scoped/c.md", "the task edits a hook")])
assert "not delivered" in stanza and "Read its file in full" in stanza, stanza
assert "BEFORE your first action under that condition" in stanza, stanza
assert "- `/r/scoped/c.md` — applies when: the task edits a hook." in stanza, stanza
print("ok")
PY
  [[ "${status}" -eq 0 && "${output}" == "ok" ]] || { echo "${output}"; return 1; }
}
