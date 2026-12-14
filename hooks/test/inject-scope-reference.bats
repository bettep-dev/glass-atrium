#!/usr/bin/env bats
# inject-scope-reference.bats — the two delivery modes of the split SubagentStart scope-rule channel.
#
#   `inline` prints every member document. `reference` lists each large member on one index line
#   (path, purpose, the action it must be read before, its section names) and prints only its core
#   sections; a small member is printed whole in both. The mode is `[hooks] scope_rules` in
#   config.toml, read by the core on every run: `reference` when nothing sets it, `inline` when a
#   setting is not a mode.
#
#   What each group pins, in file order:
#     the mode's source   where the mode comes from, in what order, and what an invalid value does
#     a reference part    what it carries and what it leaves out
#     the fallbacks       the cases that keep the printed delivery or degrade loudly in reference mode
#     the shipped tree    the shipped index and corpus agree with what the core reads from them
#
#   inject-scope-chunker.bats owns the packer, the cap and the seam; inject-scope-single-delivery.bats
#   owns the assembled printed delivery. Nothing here re-asserts either.
#
# BATS GATING NOTE: @test bodies run under errexit; a mid-body bare `[[ ]]` is inert on bash
#   3.2.57 but GATES on CI's bash 5.3.9. Every assertion below is a helper that `return 1`s
#   on mismatch, so each one independently fails on both legs.

bats_require_minimum_version 1.5.0

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
REPO_ROOT="${BATS_TEST_DIRNAME}/../.."
CORE="${HOOKS_DIR}/lib/inject_chunk.py"
INDEX_BAND_NEEDLE="Rule documents listed, not printed"

setup() {
  [[ -f "${CORE}" ]] || {
    printf 'chunker core absent: %s — the repository always ships it\n' "${CORE}" >&2
    return 1
  }
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  ROOT="${BATS_TEST_TMPDIR}/root"
  SINK="${BATS_TEST_TMPDIR}/chunk.diag.log"
  mkdir -p "${ROOT}/scoped"
  mk_corpus
}

# Run the core against the fixture root with every mode input of the caller's environment removed,
# so only what a test sets decides the mode. Leading NAME=value arguments are passed to env.
run_core() {
  run --separate-stderr env -u GA_CHUNK_SLOTS -u GA_CHUNK_MAX_UNITS -u GA_CHUNK_RESERVE \
    -u GA_CHUNK_SCOPE_RULES -u ATRIUM_CONFIG_TOML -u GA_CHUNK_INDEX -u GA_CHUNK_REFERENCE_WHOLE_UNITS \
    -u GA_CHUNK_REGISTRY GA_CHUNK_RULES_ROOT="${ROOT}" GA_CHUNK_SINK="${SINK}" \
    "$@"
}

core() {
  run_core python3 "${CORE}" "$@"
}

ctx_of() {
  python3 -c 'import sys,json;print(json.load(sys.stdin)["hookSpecificOutput"]["additionalContext"])'
}

# Run part $1 for agent `ag` (extra core flags after it) and leave its context in CTX, empty when
# the part is not emitted. Called directly, never in a command substitution: `stderr` is asserted
# by the caller, and a subshell would keep it.
get_part() {
  local part="${1}"
  shift
  core --agent ag --part "${part}" "$@"
  [[ "${status}" -eq 0 ]] || {
    printf 'core exited %s: %s\n' "${status}" "${stderr}" >&2
    return 1
  }
  CTX=""
  if [[ -n "${output}" ]]; then
    CTX="$(ctx_of <<<"${output}")"
  fi
}

assert_has() {
  [[ "${1}" == *"${2}"* ]] || {
    printf 'expected to find: %s\nIN: %s\n' "${2}" "${1:0:900}" >&2
    return 1
  }
}

assert_lacks() {
  [[ "${1}" != *"${2}"* ]] || {
    printf 'expected NOT to find: %s\n' "${2}" >&2
    return 1
  }
}

assert_eq() {
  [[ "${1}" == "${2}" ]] || {
    printf 'expected %s, got %s (%s)\n' "${2}" "${1}" "${3:-}" >&2
    return 1
  }
}

sink_rows() {
  if [[ -f "${SINK}" ]]; then
    grep -c -- "${1}" "${SINK}" || true
  else
    printf '0\n'
  fi
}

# The fixture corpus: one large scope document with a core section, one large shared document
# with none, one small shared document. Every body line is unique to its section, so a needle
# proves which section a part printed.
mk_corpus() {
  python3 - "${ROOT}/scoped" <<'PY'
import sys
root = sys.argv[1]
def body(tag, units):
    return ("%s body line. " % tag) * (units // (len(tag) + 12))
open(root + "/scope-big.md", "w", encoding="utf-8").write("\n".join([
    "# BIG Scope Rules", "",
    "> loading note for scope-big", "",
    "## Absolute Rules [BIG]", "", body("absolute-core", 400), "",
    "## Gate One [BIG]", "", body("gate-one", 1600), "",
    "## Gate Two [BIG]", "", body("gate-two", 1600), "",
]))
open(root + "/shared-plain.md", "w", encoding="utf-8").write("\n".join([
    "# Plain Rules (Cross-Cutting Concern)", "",
    "## Principles", "", body("plain-principles", 1800), "",
    "## Rationalization Rejection", "", body("plain-rejection", 900), "",
]))
open(root + "/shared-small.md", "w", encoding="utf-8").write("\n".join([
    "# Small Rules", "",
    "## Only Section", "", body("small-only", 300), "",
]))
PY
  cat >"${ROOT}/scoped/rule-index.json" <<'JSON'
{
  "documents": {
    "scoped/scope-big.md": {
      "purpose": "BIG scope rules: gate one and gate two",
      "read_before": "your first edit"
    },
    "scoped/shared-plain.md": {
      "purpose": "Plain rules: the principles",
      "read_before": "writing new code"
    }
  }
}
JSON
  mk_registry '["Read", "Bash"]'
}

# Registry with agent `ag` (all three documents) and agent `tiny` (the small one only).
# Arg: $1 = JSON tools array of `ag`.
mk_registry() {
  cat >"${ROOT}/agent-registry.json" <<JSON
{"agents": {
  "ag": {"tools": ${1}, "rules": {"scope": "scoped/scope-big.md",
    "shared": ["scoped/shared-plain.md", "scoped/shared-small.md"],
    "conditional": [{"file": "scoped/shared-cond.md", "when": "the task touches a hook"}]}},
  "tiny": {"tools": ["Read"], "rules": {"scope": "scoped/shared-small.md", "shared": []}}
}}
JSON
}

mk_config() {
  printf '%s\n' "$@" >"${ROOT}/config.toml"
}

# --- where the mode comes from -----------------------------------------------

@test "with no setting anywhere the delivery is by reference: an index, not the printed corpus" {
  core --print-mode
  assert_eq "${output}" "mode=reference setting=valid source=default"
  local plain flagged
  get_part 1
  plain="${CTX}"
  get_part 1 --mode reference
  flagged="${CTX}"
  assert_eq "${plain}" "${flagged}" "an unset mode must equal an explicit reference"
  assert_has "${plain}" "${INDEX_BAND_NEEDLE}"
  assert_has "${plain}" "absolute-core body line."
  assert_lacks "${plain}" "gate-one body line."
  assert_lacks "${plain}" "plain-principles body line."
  assert_eq "$(sink_rows 'inject-scope-chunk')" "0" "the default delivery is no fault and writes no row"
}

# The three shapes of an install that never chose a mode: no [hooks] table, a [hooks] table with
# other keys only, and a key with nothing in it.
@test "a config.toml with no [hooks] table, no scope_rules key or an empty one is the default" {
  mk_config '[daemon.monitor]' 'mode = "keepalive"'
  core --print-mode
  assert_eq "${output}" "mode=reference setting=valid source=default" "no [hooks] table"
  mk_config '[hooks]' 'dispatch = false'
  core --print-mode
  assert_eq "${output}" "mode=reference setting=valid source=default" "no scope_rules key"
  mk_config '[hooks]' 'scope_rules = ""'
  core --print-mode
  assert_eq "${output}" "mode=reference setting=valid source=default" "an empty value"
  get_part 1
  assert_has "${CTX}" "${INDEX_BAND_NEEDLE}"
}

@test "[hooks] scope_rules = \"inline\" in config.toml keeps the full print, with no report" {
  mk_config '[hooks]' 'dispatch = false' 'scope_rules = "inline"'
  core --print-mode
  assert_eq "${output}" "mode=inline setting=valid source=${ROOT}/config.toml"
  local configured flagged
  get_part 1
  configured="${CTX}"
  assert_eq "${stderr}" "" "a valid setting is not reported"
  get_part 1 --mode inline
  flagged="${CTX}"
  assert_eq "${configured}" "${flagged}" "the configured inline must equal the flagged one"
  assert_has "${configured}" "gate-one body line."
  assert_has "${configured}" "plain-principles body line."
  assert_lacks "${configured}" "${INDEX_BAND_NEEDLE}"
  assert_eq "$(sink_rows 'inject-scope-chunk')" "0" "an explicit inline writes no sink row"
}

@test "[hooks] scope_rules = \"reference\" in config.toml selects the reference delivery" {
  mk_config '[hooks]' 'dispatch = false' 'scope_rules = "reference"  # opted in'
  core --print-mode
  assert_eq "${output}" "mode=reference setting=valid source=${ROOT}/config.toml"
  local ctx
  get_part 1
  ctx="${CTX}"
  assert_has "${ctx}" "${INDEX_BAND_NEEDLE}"
  assert_lacks "${ctx}" "gate-one body line."
}

@test "the key counts only under [hooks], and a commented key is no key" {
  mk_config '[daemon.monitor]' 'scope_rules = "inline"' '[hooks]' '# scope_rules = "inline"'
  core --print-mode
  assert_eq "${output}" "mode=reference setting=valid source=default"
  mk_config '[hooks]' 'scope_rules = "inline"'
  core --print-mode
  assert_eq "${output}" "mode=inline setting=valid source=${ROOT}/config.toml"
}

@test "the flag outranks the environment variable, which outranks config.toml" {
  mk_config '[hooks]' 'scope_rules = "reference"'
  run_core GA_CHUNK_SCOPE_RULES=inline python3 "${CORE}" --print-mode
  assert_eq "${output}" "mode=inline setting=valid source=GA_CHUNK_SCOPE_RULES"
  run_core GA_CHUNK_SCOPE_RULES=inline python3 "${CORE}" --print-mode --mode reference
  assert_eq "${output}" "mode=reference setting=valid source=--mode"
  # ATRIUM_CONFIG_TOML is the path every config.toml reader honours; the core honours it too.
  local other="${BATS_TEST_TMPDIR}/other.toml"
  printf '[hooks]\nscope_rules = "inline"\n' >"${other}"
  run_core ATRIUM_CONFIG_TOML="${other}" python3 "${CORE}" --print-mode
  assert_eq "${output}" "mode=inline setting=valid source=${other}"
}

# Not the default: nobody chose the index here, and the full print is the delivery that leaves no
# rule unread while the setting is wrong.
@test "an invalid value delivers inline and says so once, on stderr and on the sink" {
  local inline_ctx bad_ctx part
  get_part 1 --mode inline
  inline_ctx="${CTX}"
  mk_config '[hooks]' 'scope_rules = "by-reference"'
  get_part 1
  bad_ctx="${CTX}"
  assert_eq "${bad_ctx}" "${inline_ctx}" "an invalid mode must deliver exactly the inline part"
  assert_has "${bad_ctx}" "gate-one body line."
  assert_lacks "${bad_ctx}" "${INDEX_BAND_NEEDLE}"
  assert_has "${stderr}" "BADMODE agent=ag scope_rules=by-reference source=${ROOT}/config.toml"
  assert_has "${stderr}" "delivering inline"
  # Part 1 owns the warning channel: the other slots compute the same fault and stay quiet.
  for part in 2 3 12; do
    core --agent ag --part "${part}"
  done
  assert_eq "$(sink_rows ' BADMODE agent=ag ')" "1" "one row for the spawn, not one per slot"
  assert_has "$(cat "${SINK}")" "scope_rules=by-reference"
  core --print-mode
  assert_eq "${output}" "mode=inline setting=invalid source=${ROOT}/config.toml"
}

@test "an invalid higher source is not rescued by a valid lower one" {
  mk_config '[hooks]' 'scope_rules = "reference"'
  run_core GA_CHUNK_SCOPE_RULES=refrence python3 "${CORE}" --print-mode
  assert_eq "${output}" "mode=inline setting=invalid source=GA_CHUNK_SCOPE_RULES"
}

@test "the shipped wrappers deliver the configured mode with no re-wire" {
  # No config.toml at all: what an install that predates the key receives after an update.
  local ctx
  run_core bash "${HOOKS_DIR}/inject-scope-part-01.sh" <<<'{"agent_type":"ag"}'
  assert_eq "${status}" "0"
  ctx="$(ctx_of <<<"${output}")"
  assert_has "${ctx}" "${INDEX_BAND_NEEDLE}"
  # A slot above the plan's part count is the same quiet no-op it is in inline mode.
  run_core bash "${HOOKS_DIR}/inject-scope-part-12.sh" <<<'{"agent_type":"ag"}'
  assert_eq "${status}" "0"
  assert_eq "${output}" "" "slot 12 has no part in this plan"
  assert_eq "$(sink_rows 'inject-scope-chunk')" "0" "a healthy reference delivery writes no sink row"
  # The same bound wrapper, the next spawn after the key is written: the printed corpus.
  mk_config '[hooks]' 'scope_rules = "inline"'
  run_core bash "${HOOKS_DIR}/inject-scope-part-01.sh" <<<'{"agent_type":"ag"}'
  assert_eq "${status}" "0"
  ctx="$(ctx_of <<<"${output}")"
  assert_lacks "${ctx}" "${INDEX_BAND_NEEDLE}"
  assert_has "${ctx}" "gate-one body line."
  mk_config '[hooks]' 'scope_rules = "reference"'
  run_core bash "${HOOKS_DIR}/inject-scope-part-01.sh" <<<'{"agent_type":"ag"}'
  ctx="$(ctx_of <<<"${output}")"
  assert_has "${ctx}" "${INDEX_BAND_NEEDLE}"
}

# The template states the default, so a fresh render and an install with no key agree.
@test "the shipped config template declares the key, optional, with reference as its value" {
  local template="${REPO_ROOT}/config.toml.example"
  run_core ATRIUM_CONFIG_TOML="${template}" python3 "${CORE}" --print-mode
  assert_eq "${output}" "mode=reference setting=valid source=${template}"
  core --print-mode
  assert_eq "${output%% source=*}" "mode=reference setting=valid" "the template value is the default"
  grep -B1 '^scope_rules = ' "${template}" | grep -q '^# ga:optional$' || {
    printf 'scope_rules is not marked optional in the template\n' >&2
    return 1
  }
}

# --- what a reference part carries ---------------------------------------------

@test "a listed document is one line: its path, its purpose, its trigger, its sections" {
  local ctx
  get_part 1 --mode reference
  ctx="${CTX}"
  assert_has "${ctx}" "- \`${ROOT}/scoped/scope-big.md\` — BIG scope rules: gate one and gate two. Read before your first edit."
  assert_has "${ctx}" "  Sections: Gate One [BIG] · Gate Two [BIG]"
  assert_has "${ctx}" "- \`${ROOT}/scoped/shared-plain.md\` — Plain rules: the principles. Read before writing new code."
  assert_has "${ctx}" "  Sections: Principles · Rationalization Rejection"
  # The header keeps the line a transcript reader matches a delivery by, and tells the reader
  # what a listed document asks of it.
  assert_has "${ctx}" "auto-injected at spawn for ag**"
  assert_has "${ctx}" "Read it in full BEFORE the first action its entry names"
}

@test "a listed document's core section is printed verbatim, the rest is not" {
  local ctx
  get_part 1 --mode reference
  ctx="${CTX}"
  assert_has "${ctx}" "**From \`${ROOT}/scoped/scope-big.md\` (verbatim — its core sections only; Read the file for the rest):**"
  assert_has "${ctx}" "## Absolute Rules [BIG]"
  assert_has "${ctx}" "absolute-core body line."
  assert_lacks "${ctx}" "gate-two body line."
  assert_lacks "${ctx}" "plain-principles body line."
  # A printed core section is not also named as something to go and read.
  assert_lacks "${ctx}" "Sections: Absolute Rules"
}

@test "a small document is printed whole and gets no index line" {
  local ctx
  get_part 1 --mode reference
  ctx="${CTX}"
  assert_has "${ctx}" "**From \`${ROOT}/scoped/shared-small.md\` (verbatim):**"
  assert_has "${ctx}" "small-only body line."
  assert_lacks "${ctx}" "- \`${ROOT}/scoped/shared-small.md\` —"
}

@test "conditional pointers ride part 01 in both modes, unchanged" {
  local inline_ctx ref_ctx line
  get_part 1 --mode inline
  inline_ctx="${CTX}"
  get_part 1 --mode reference
  ref_ctx="${CTX}"
  line="- \`${ROOT}/scoped/shared-cond.md\` — applies when: the task touches a hook."
  assert_has "${inline_ctx}" "${line}"
  assert_has "${ref_ctx}" "${line}"
}

@test "the reference plan is smaller, and its part count is what the plan reports" {
  local inline_units ref_units ref_parts
  core --agent ag --plan --mode inline
  inline_units="$(python3 -c 'import sys,json;print(sum(json.load(sys.stdin)["units"]))' <<<"${output}")"
  core --agent ag --plan --mode reference
  ref_units="$(python3 -c 'import sys,json;print(sum(json.load(sys.stdin)["units"]))' <<<"${output}")"
  ref_parts="$(python3 -c 'import sys,json;d=json.load(sys.stdin);print(d["parts"], d["mode"], ",".join(d["events"]))' <<<"${output}")"
  assert_eq "${ref_parts}" "1 reference " "one part, no event"
  [[ "${ref_units}" -lt "$((inline_units / 2))" ]] || {
    printf 'reference=%s units is not under half of inline=%s\n' "${ref_units}" "${inline_units}" >&2
    return 1
  }
}

@test "an index line that finds no slot is named in the overflow marker by its path" {
  local cap ctx
  # Every document listed (a whole-print threshold under the smallest), then a cap that holds the
  # header and the three lines and nothing after them — measured off the core's own unconstrained
  # part, because the lines carry the fixture's path and its length is not this suite's to assume.
  run_core GA_CHUNK_REFERENCE_WHOLE_UNITS=100 python3 "${CORE}" --agent ag --part 1 --mode reference
  cap="$(ctx_of <<<"${output}" | python3 -c '
import sys
lead = sys.stdin.read().split("\n\n**From `")[0]
print(len(lead.encode("utf-16-le")) // 2 + 64 + 10)')"
  # One slot: the core section's part has nowhere to go, and making room for the marker that says
  # so displaces the last line as well.
  run_core GA_CHUNK_SLOTS=1 GA_CHUNK_MAX_UNITS="${cap}" GA_CHUNK_REFERENCE_WHOLE_UNITS=100 \
    python3 "${CORE}" --agent ag --part 1 --mode reference
  assert_eq "${status}" "0"
  assert_has "${stderr}" "OVERFLOW agent=ag chunks=2 slots=1"
  ctx="$(ctx_of <<<"${output}")"
  assert_has "${ctx}" "Scope rules NOT delivered — beyond the 1 available parts"
  assert_has "${ctx}" "\`${ROOT}/scoped/shared-small.md\`: (whole document)"
  assert_has "${ctx}" "\`${ROOT}/scoped/scope-big.md\`: ## Absolute Rules [BIG]"
  assert_has "${ctx}" "- \`${ROOT}/scoped/scope-big.md\` — BIG scope rules"
}

# --- the printed delivery inside reference mode, and loud degradation -----------

@test "an agent whose every document is small receives the inline part, byte for byte" {
  local inline_ctx ref_ctx
  core --agent tiny --part 1 --mode inline
  inline_ctx="${output}"
  core --agent tiny --part 1 --mode reference
  ref_ctx="${output}"
  assert_eq "${ref_ctx}" "${inline_ctx}" "nothing to list means nothing changes"
  assert_has "${ref_ctx}" "small-only body line."
}

@test "an agent that cannot Read keeps the printed delivery" {
  mk_registry '["Bash", "Grep"]'
  local inline_ctx ref_ctx
  get_part 1 --mode inline
  inline_ctx="${CTX}"
  get_part 1 --mode reference
  ref_ctx="${CTX}"
  assert_eq "${ref_ctx}" "${inline_ctx}" "an index is no use to an agent that cannot open a file"
  assert_has "${ref_ctx}" "gate-two body line."
}

# An index line is built only from a document the core has just read, so no line can name a path
# that is not there. A document that is gone has no text to print in either mode: it gets the
# marker and the report the printed delivery gives it, and every other document keeps its own
# delivery. The index still carries the entry — an entry alone never becomes a line.
@test "a listed document whose file is gone is named as not delivered, never listed, and reported" {
  local inline_ctx ref_ctx marker
  mv "${ROOT}/scoped/scope-big.md" "${ROOT}/scope-big.md.moved-away"
  marker="- \`${ROOT}/scoped/scope-big.md\` — membership names it; the file is not present."
  get_part 1 --mode inline
  inline_ctx="${CTX}"
  assert_has "${inline_ctx}" "${marker}"
  get_part 1
  ref_ctx="${CTX}"
  assert_has "${ref_ctx}" "Scope rules NOT delivered — member file absent on this install"
  assert_has "${ref_ctx}" "${marker}"
  assert_lacks "${ref_ctx}" "BIG scope rules: gate one and gate two"
  assert_has "${stderr}" "MISSINGSOURCE agent=ag member=scoped/scope-big.md"
  assert_eq "$(sink_rows ' MISSINGSOURCE agent=ag ')" "2" "one row per spawn, in each mode"
  # The documents that are there keep their delivery.
  assert_has "${ref_ctx}" "- \`${ROOT}/scoped/shared-plain.md\` — Plain rules: the principles. Read before writing new code."
  assert_has "${ref_ctx}" "small-only body line."
}

@test "a document the index does not know is still listed, by its title, and reported" {
  python3 - "${ROOT}/scoped/rule-index.json" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
del data["documents"]["scoped/shared-plain.md"]
json.dump(data, open(sys.argv[1], "w", encoding="utf-8"))
PY
  local ctx
  get_part 1 --mode reference
  ctx="${CTX}"
  assert_has "${ctx}" "- \`${ROOT}/scoped/shared-plain.md\` — Plain Rules (Cross-Cutting Concern). Read before your first action in the work it governs."
  assert_has "${ctx}" "  Sections: Principles · Rationalization Rejection"
  assert_has "${stderr}" "INDEXGAP agent=ag member=scoped/shared-plain.md"
  assert_eq "$(sink_rows ' INDEXGAP agent=ag ')" "1"
  # The document that does have an entry keeps it.
  assert_has "${ctx}" "BIG scope rules: gate one and gate two. Read before your first edit."
}

@test "an unreadable index degrades every line to its title under ONE report" {
  printf 'not json\n' >"${ROOT}/scoped/rule-index.json"
  local ctx
  get_part 1 --mode reference
  ctx="${CTX}"
  assert_has "${ctx}" "- \`${ROOT}/scoped/scope-big.md\` — BIG Scope Rules. Read before"
  assert_has "${ctx}" "- \`${ROOT}/scoped/shared-plain.md\` — Plain Rules (Cross-Cutting Concern). Read before"
  assert_lacks "${ctx}" "gate-one body line."
  assert_has "${stderr}" "INDEXGAP agent=ag index unreadable"
  assert_eq "$(sink_rows ' INDEXGAP agent=ag ')" "1" "one cause, one row"
}

@test "an entry missing either field counts as no entry" {
  cat >"${ROOT}/scoped/rule-index.json" <<'JSON'
{"documents": {"scoped/scope-big.md": {"purpose": "BIG scope rules", "read_before": "  "},
               "scoped/shared-plain.md": {"purpose": "Plain rules: the principles", "read_before": "writing new code"}}}
JSON
  local ctx
  get_part 1 --mode reference
  ctx="${CTX}"
  assert_has "${ctx}" "scope-big.md\` — BIG Scope Rules. Read before your first action in the work it governs."
  assert_has "${stderr}" "INDEXGAP agent=ag member=scoped/scope-big.md"
}

@test "both new tokens belong to the one event set, and neither reads as a drop" {
  core --print-events
  assert_has "${output}" "BADMODE"
  assert_has "${output}" "INDEXGAP"
  assert_lacks "${output}" "DROP"
}

@test "the audit names the mode it audited and keeps its per-agent grammar" {
  core --audit --mode reference
  assert_eq "${status}" "0"
  assert_has "${lines[0]}" " mode=reference"
  [[ "${lines[0]}" =~ ^soft=[0-9]+\ slots=[0-9]+\ cap=[0-9]+\ mode=reference$ ]] || {
    printf 'audit header grammar changed: %s\n' "${lines[0]}" >&2
    return 1
  }
  local line
  for line in "${lines[@]:1}"; do
    [[ "${line}" =~ ^agent=[^\ ]+\ parts=[0-9]+\ chunks=[0-9]+\ units=[0-9]+\ demand=[0-9]+\ largest=[0-9]+\ events=[A-Za-z,]+$ ]] || {
      printf 'audit agent line grammar changed: %s\n' "${line}" >&2
      return 1
    }
  done
  core --audit
  assert_has "${lines[0]}" " mode=reference"
  mk_config '[hooks]' 'scope_rules = "nope"'
  core --audit
  assert_has "${lines[0]}" " mode=inline"
  assert_has "${stderr}" "BADMODE scope_rules=nope"
  assert_eq "$(sink_rows 'BADMODE')" "0" "an audit is a reader's run and records no delivery fault"
}

# --- the shipped index and corpus ------------------------------------------------

# Run a check against the SHIPPED tree through the core's own functions, in reference mode.
shipped_check() {
  run env -u GA_CHUNK_SLOTS -u GA_CHUNK_MAX_UNITS -u GA_CHUNK_RESERVE -u GA_CHUNK_INDEX \
    -u GA_CHUNK_REFERENCE_WHOLE_UNITS -u GA_CHUNK_REGISTRY \
    GA_CHUNK_RULES_ROOT="${REPO_ROOT}" GA_CHUNK_SINK="${SINK}" python3 - "${CORE}" "$@"
}

@test "the shipped index covers every registry member and names no file that is gone" {
  shipped_check <<'PY'
import os, sys
sys.path.insert(0, sys.argv[1].rsplit("/", 1)[0])
import inject_chunk as core
cfg = core.Config()
index, fault = core.load_index(cfg)
bad = []
if fault:
    bad.append(fault)
wanted = set()
for agent in core.get_registry_agents(cfg) or []:
    members, _, _ = core.get_membership(cfg, agent)
    wanted.update(members)
if not wanted:
    bad.append("the registry yields no members")
for member in sorted(wanted - set(index)):
    bad.append("no usable entry for %s" % member)
for member, (purpose, read_before) in sorted(index.items()):
    if not os.path.isfile(os.path.join(cfg.root, member)):
        bad.append("entry names a missing file: %s" % member)
    if member not in wanted:
        bad.append("entry for a document no registry row names: %s" % member)
    # One line each, and short enough that an index stays an index.
    for label, text, limit in (("purpose", purpose, 260), ("read_before", read_before, 120)):
        if "\n" in text or text.endswith(".") or len(text) > limit:
            bad.append("%s of %s is multi-line, ends in a period, or exceeds %d characters" % (label, member, limit))
print("\n".join(bad))
sys.exit(1 if bad else 0)
PY
  [[ "${status}" -eq 0 ]] || {
    printf '%s\n' "${output}" >&2
    return 1
  }
}

# The default delivery as a spawn receives it: the mode is resolved from an environment with no
# setting, and the check reads the rendered parts, not the plan's inputs. Every document a
# registry row names must reach the agent as printed text or as an index line, and every path a
# part tells the agent to Read must be a file of the shipped tree.
@test "by default every registry document is printed or listed, and every named path is a shipped file" {
  run env -u GA_CHUNK_SLOTS -u GA_CHUNK_MAX_UNITS -u GA_CHUNK_RESERVE -u GA_CHUNK_INDEX \
    -u GA_CHUNK_REFERENCE_WHOLE_UNITS -u GA_CHUNK_REGISTRY -u GA_CHUNK_SCOPE_RULES \
    ATRIUM_CONFIG_TOML="${BATS_TEST_TMPDIR}/no-config.toml" \
    GA_CHUNK_RULES_ROOT="${REPO_ROOT}" GA_CHUNK_SINK="${SINK}" python3 - "${CORE}" <<'PY'
import os, re, sys
sys.path.insert(0, sys.argv[1].rsplit("/", 1)[0])
import inject_chunk as core
cfg = core.Config()
cfg.mode, source, cfg.mode_fault = core.resolve_mode(cfg)
bad = []
if (cfg.mode, source, cfg.mode_fault) != (core.MODE_REFERENCE, "default", ""):
    bad.append("the unset mode resolved to %s from %s" % (cfg.mode, source))
listed_total = 0
for agent in core.get_registry_agents(cfg) or []:
    parts, warnings, total = core.get_plan(cfg, agent)
    joined = "\n\n".join(parts)
    members, conditionals, _ = core.get_membership(cfg, agent)
    if not members:
        bad.append("%s has no members" % agent)
    for member in members:
        path = os.path.join(cfg.root, member)
        printed = ("**From `%s` (verbatim):**" % path) in joined
        listed = ("\n- `%s` — " % path) in joined
        listed_total += listed
        if printed == listed:
            state = "printed whole AND listed" if printed else "neither printed nor listed"
            bad.append("%s: %s is %s" % (agent, member, state))
    for path, _ in conditionals:
        if ("- `%s` — applies when: " % os.path.join(cfg.root, path)) not in joined:
            bad.append("%s: conditional %s is not named" % (agent, path))
    # Every backticked path under the rules root, wherever a part names it.
    named = set(re.findall("`(%s/[^`\n]+)`" % re.escape(cfg.root), joined))
    if not named:
        bad.append("%s: no part names a path" % agent)
    for path in sorted(named):
        if not os.path.isfile(path):
            bad.append("%s: a part names %s, which is not a file" % (agent, path))
if not listed_total:
    bad.append("no document was listed: the default printed everything")
print("\n".join(bad))
sys.exit(1 if bad else 0)
PY
  [[ "${status}" -eq 0 ]] || {
    printf '%s\n' "${output}" >&2
    return 1
  }
}

@test "every core heading the core prints still exists in the shipped corpus" {
  shipped_check <<'PY'
import sys
sys.path.insert(0, sys.argv[1].rsplit("/", 1)[0])
import inject_chunk as core
cfg = core.Config()
seen = set()
for agent in core.get_registry_agents(cfg) or []:
    members, _, _ = core.get_membership(cfg, agent)
    for member in members:
        text = open("%s/%s" % (cfg.root, member), encoding="utf-8").read()
        for atom in core.split_sections(text, 2):
            for prefix in core.CORE_HEADINGS:
                if atom.startswith(prefix):
                    seen.add(prefix)
gone = [prefix for prefix in core.CORE_HEADINGS if prefix not in seen]
print("\n".join("no member section starts with: %s" % prefix for prefix in gone))
sys.exit(1 if gone else 0)
PY
  [[ "${status}" -eq 0 ]] || {
    printf '%s\n' "${output}" >&2
    return 1
  }
}

@test "in reference mode every agent's every section is printed or named, within the cap" {
  shipped_check <<'PY'
import sys
sys.path.insert(0, sys.argv[1].rsplit("/", 1)[0])
import inject_chunk as core
cfg = core.Config()
cfg.mode = core.MODE_REFERENCE
bad = []
listed_agents = 0
for agent in core.get_registry_agents(cfg) or []:
    parts, warnings, total = core.get_plan(cfg, agent)
    if warnings:
        bad.append("%s raised %s" % (agent, sorted(set(event for event, _ in warnings))))
    if total != len(parts):
        bad.append("%s needs %d parts and delivers %d" % (agent, total, len(parts)))
    for number, part in enumerate(parts, start=1):
        if core.u16(part) > cfg.max_units:
            bad.append("%s part %d is %d units" % (agent, number, core.u16(part)))
    joined = "\n\n".join(parts)
    if core.INDEX_BAND in joined.split("\n"):
        listed_agents += 1
    members, _, _ = core.get_membership(cfg, agent)
    for member in members:
        path = "%s/%s" % (cfg.root, member)
        text = open(path, encoding="utf-8").read()
        entry = [line for line in joined.split("\n- ") if line.startswith("`%s` — " % path)]
        named = []
        if entry and "\n  Sections: " in entry[0]:
            named = entry[0].split("\n  Sections: ", 1)[1].split("\n")[0].split(" · ")
        for atom in core.split_sections(text, 2):
            if not atom.startswith("## "):
                continue
            heading = core.get_heading(atom)
            # Whole-atom containment, not the heading line: two documents may share a heading.
            printed = atom in joined
            if printed == (heading[3:] in named):
                state = "printed AND named" if printed else "neither printed nor named"
                bad.append("%s: `%s` of %s is %s" % (agent, heading, member, state))
            if core.is_core_section(atom) and not printed:
                bad.append("%s: core section `%s` of %s is not printed" % (agent, heading, member))
        if entry and core.u16(text) <= cfg.whole_units:
            bad.append("%s: %s is small enough to print and was listed" % (agent, member))
if not listed_agents:
    bad.append("no agent received an index: the mode changed nothing")
print("\n".join(bad))
sys.exit(1 if bad else 0)
PY
  [[ "${status}" -eq 0 ]] || {
    printf '%s\n' "${output}" >&2
    return 1
  }
}
