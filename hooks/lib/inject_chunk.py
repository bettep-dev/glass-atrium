#!/usr/bin/env python3
"""Membership selector and UTF-16 chunker for the split SubagentStart scope-rule channel.

One process per bound slot: select the agent's scoped/ member files from the registry,
split them at headings, pack them into capped parts, and render the part this slot owns.
Packing is a pure function of (registry order, file bytes, the delivery mode, the constants
below), so the slots that run concurrently agree on the boundary set without sharing state.

Two delivery modes share that one packer (see resolve_mode). `reference`, the default, prints
an index line for each large member in place of its text, and keeps only the member's own core
sections and the small members in print. `inline` prints every member whole.
"""

import argparse
import json
import os
import re
import sys
import time

# Engine cap on one hook's additionalContext, in UTF-16 code units, INCLUSIVE.
# PROVENANCE: measured by the W1 channel probe on a SINGLE host build. No producer-side
# check can detect a real cap lower than this — a short cap makes the engine persist the
# chunk to file and hand the agent a preview, which is observable only at the consumer.
# The detector for that is W9(b), which spawns one agent per scope and asserts the
# transcript carries the member chunks in full.
#
# W9 OPERATOR NOTE — START WITH THE dev-* AGENTS WHOSE scope-dev.md SET IS LARGEST. Across the 161
# inline-mode parts of the 24 agents (measured 2026-12-12, after the part envelope was shortened)
# six agents have a largest part over 10,000 BYTES: dev-animator 10,015, dev-angular and dev-android
# 10,014, dev-front and dev-react 10,012, dev-gsap 10,011, each at 9,917 to 9,921 units; every other
# agent stays at or under 9,985 bytes. Those six are the agents for which the cap's unit-ness is
# load-bearing — every other agent would still fit if the cap turned out to count bytes. Since the
# cap rests on ONE host build's probe, they are where a byte-counting cap would first show up as a
# truncated part, and they are the first the live check must cover.
#
# WHY THIS CHANNEL COUNTS UNITS, AND WHAT THAT DID NOT FIX (read before hunting a bug):
# counting units here is a CAPACITY decision, not an overflow repair. For the UTF-8 source /
# UTF-16 cap pair the corpus uses, a text's byte count is never FEWER than its unit count —
# ASCII is 1:1, and every multibyte character costs more bytes than units (Korean: 3 bytes,
# 1 unit). So a byte budget can only UNDER-spend the channel, never overflow it, and slot 1's
# byte-budgeted assembly sits well under the unit cap: its current byte total for
# glass-atrium-dev-front is 2275 bytes.
# There is no multibyte overflow to find in the byte-budgeted path; on a Korean-heavy member
# a byte budget would waste roughly two thirds of the channel, and that waste is the whole
# reason this path measures units instead.
CHUNK_MAX_UNITS = 10000

# Defensive slack against a later wrapper edit growing the envelope the engine counts.
CHUNK_RESERVE = 64

CHUNK_BUDGET = CHUNK_MAX_UNITS - CHUNK_RESERVE

# Chunk-carrying slots, one part each, bound to hooks/inject-scope-part-NN.sh with NN running from
# 01 to this constant. The channel's slot 1 is inject-scope-rules.sh, which carries the kept marker
# blocks and no chunk, so it is not counted here. A wrapper reaches a live install only through its
# release-manifest row.
#
# This is the count of slots the channel is BUILT for, and two other declarations must agree with
# it: the wrapper files on disk and the SubagentStart rows of EXPECTED_HOOK_BINDINGS (lib/ga-env.sh).
# Nothing here can see the other two, so the comparison is the doctor's (lib/ga-doctor.sh 10b, which reads this
# constant through --audit) and inject-scope-chunker.bats T-SLOT-1's.
CHUNK_SLOTS = 12

# Warning-token SoT. Both the chunker that writes these tokens and any scanner that looks
# for them read this one definition (`--print-events`); a scanner with its own copy can
# only ever report clean once the two drift.
EVENT_OVERSIZE = "OVERSIZE"
EVENT_OVERFLOW = "OVERFLOW"
EVENT_MISSINGSOURCE = "MISSINGSOURCE"
EVENT_NOMEMBERSHIP = "NOMEMBERSHIP"
# Raised by the shell seam (lib/inject-chunk.sh), never by this module: the seam aborts before this
# module can run — a missing python3 is exactly the case — so it mirrors the literal and the row
# format rather than importing them. The token lives HERE so the set still has one definition, and
# inject-scope-chunker.bats cross-reads the seam's copy against `--print-events`.
EVENT_SEAMFAULT = "SEAMFAULT"
# An unhandled exception in this module. It is its OWN token rather than a reuse of SEAMFAULT:
# the seam raises that one in states where this module never ran at all, and an operator reading
# the sink has to be able to tell "the interpreter was missing" from "the code faulted".
EVENT_INTERNAL = "INTERNAL"
# A delivery mode that is set and is not one of SCOPE_RULE_MODES. The spawn still receives every
# member, inline; the row is how an operator learns the setting they wrote is not in force.
EVENT_BADMODE = "BADMODE"
# Reference mode only: a member with no descriptor in the rule index, or an index that cannot be
# read. The member still gets its index line, built from its title, so nothing goes undelivered;
# the row names the entry to write.
EVENT_INDEXGAP = "INDEXGAP"
CHUNK_EVENTS = (
    EVENT_OVERSIZE,
    EVENT_OVERFLOW,
    EVENT_MISSINGSOURCE,
    EVENT_NOMEMBERSHIP,
    EVENT_SEAMFAULT,
    EVENT_INTERNAL,
    EVENT_BADMODE,
    EVENT_INDEXGAP,
)

# Exit status for an unhandled internal fault (sysexits EX_SOFTWARE). Every other path returns 0,
# including every handled fault, so a non-zero status from this module means exactly one thing and
# the seam can record it without interpreting stdout. The slot itself still exits 0 — the seam
# converts this status into a sink row, which is what fail-open means here.
EXIT_INTERNAL = 70

# No token contains the word DROP: aggregate_drop_rate greps ' DROP ' over its own sink and
# an existing dropsink case pins that numerator.
assert all(" DROP " not in (" %s " % e) for e in CHUNK_EVENTS)

# Soft ceiling on ONE agent's source DEMAND across every slot, in UTF-16 code units.
# PROVENANCE: W1 measured the whole SubagentStart envelope at 119,911 units on the same single
# host build the per-hook cap rests on. This is ~92% of that, i.e. a margin, NOT a second measured
# limit — an agent crossing it has not overflowed anything and nothing here can tell it has. The
# number exists so a reader can say "this agent is approaching the only envelope figure anyone
# has measured" while there is still room to cut a source.
# It is compared against demand, never against delivery: the delivered sum drops whatever
# overflowed the slots, so it cannot show demand past what the channel carries — the agent
# furthest over reads as no further over than the channel's capacity. See get_demand.
# Before raising CHUNK_SLOTS: test/doctor-hook-bindings.bats → its `probe-agent(12` demand check
# tells demand from delivery only while slots x cap stays below that fixture's demand —
# past that point raise the fixture's section count, or the check passes without discriminating.
ENVELOPE_SOFT_UNITS = 110000

SINK_MAX_BYTES = 1048576

MEMBER_PREFIX = "scoped/"

DEFAULT_ROOT = os.path.join(os.path.expanduser("~"), ".glass-atrium")

# Delivery modes. `reference` is what a spawn receives when nothing sets a mode. `inline` is what
# it receives when a setting is not a mode: nobody chose the index then, and a spawn that receives
# more text than it needed is a cost, where one that receives no rules is a fault.
MODE_INLINE = "inline"
MODE_REFERENCE = "reference"
SCOPE_RULE_MODES = (MODE_INLINE, MODE_REFERENCE)
MODE_DEFAULT = MODE_REFERENCE
MODE_FALLBACK = MODE_INLINE

# Where the mode is set, in precedence order after the `--mode` flag: this variable (a sandbox, or
# one session started with it exported), then the config.toml key below.
MODE_ENV = "GA_CHUNK_SCOPE_RULES"
MODE_TABLE = "[hooks]"
MODE_KEY = "scope_rules"

# Reference mode: a member at or under this many units is printed whole. Its index line would cost
# a good part of it, and opening it costs a tool round trip on top, so listing it saves little —
# and the agents whose whole corpus is this small (a verdict-only agent with a three-turn budget
# is one) receive exactly what inline mode gives them.
REFERENCE_WHOLE_MAX_UNITS = 2000

# Reference mode: the H2 sections a member file itself sets apart as the part every member must
# hold, printed even when the rest of the file is only listed. `Absolute Rules` is each scope
# file's own heading for them; the other two are the role headings of scoped/shared-naming.md and
# scoped/shared-comment-logging.md, whose maintainer notes admit only rules an agent gets wrong
# without them. A heading renamed away from this list is not lost: it moves to its document's
# section list. Matched as a prefix, because a scope file tags the heading (`[DEV]`).
CORE_HEADINGS = (
    "## Absolute Rules",
    "## Agent Injection Core",
    "## Core rules outside the delta-core",
)

# Reference mode: purpose and read-before text per member document, relative to the rules root.
INDEX_FILE = "scoped/rule-index.json"


def u16(text):
    """UTF-16 code-unit count: an astral character counts 2, as the engine counts it."""
    return len(text.encode("utf-16-le")) // 2


def _env_int(name, fallback):
    raw = os.environ.get(name, "")
    if raw.strip().isdigit():
        return int(raw.strip())
    return fallback


class Config:
    """Resolved paths and budgets for one invocation; every field is sandbox-overridable."""

    def __init__(self):
        self.root = os.environ.get("GA_CHUNK_RULES_ROOT", "") or DEFAULT_ROOT
        self.registry = os.environ.get("GA_CHUNK_REGISTRY", "") or os.path.join(
            self.root, "agent-registry.json"
        )
        self.sink = os.environ.get("GA_CHUNK_SINK", "") or os.path.join(
            self.root, "logs", "inject-scope-chunk.diag.log"
        )
        self.max_units = _env_int("GA_CHUNK_MAX_UNITS", CHUNK_MAX_UNITS)
        self.reserve = _env_int("GA_CHUNK_RESERVE", CHUNK_RESERVE)
        self.slots = _env_int("GA_CHUNK_SLOTS", CHUNK_SLOTS)
        # ATRIUM_CONFIG_TOML is the override every config.toml reader honours
        # (scripts/lib/atrium-config.sh → atrium_config_file); the default sits under the same
        # root the member files are read from.
        self.config_toml = os.environ.get("ATRIUM_CONFIG_TOML", "") or os.path.join(
            self.root, "config.toml"
        )
        self.index = os.environ.get("GA_CHUNK_INDEX", "") or os.path.join(self.root, INDEX_FILE)
        self.whole_units = _env_int("GA_CHUNK_REFERENCE_WHOLE_UNITS", REFERENCE_WHOLE_MAX_UNITS)
        # The mode get_plan packs for. main() sets it from resolve_mode; a caller that builds a
        # Config and never resolves gets the default delivery.
        self.mode = MODE_DEFAULT
        self.mode_fault = ""
        # The name of a spawn whose registered type is unknown: a name, never looked up as a type.
        self.name_only = None

    @property
    def budget(self):
        return self.max_units - self.reserve


# --- delivery mode -----------------------------------------------------------

_TOML_BLANK = "[ \t\r\f\v]"


def read_toml_value(path, table, key):
    """One scalar from one config.toml table, or None when the file or the key is absent.

    The grammar of scripts/lib/atrium-config.sh → atrium_toml_get, line for line, so this reader
    and the shell readers of the same file can never disagree about what a line means: a table
    opens at a line starting `[` and is compared with its whitespace removed, the first matching
    key in the wanted table wins, a trailing `# comment` goes, and one pair of surrounding double
    quotes is dropped.

    autoagent/daemon_cycle_parts/aa_contract.py → _read_toml_value is the same reader for the
    daemon. The two are not one module on purpose: this file runs isolated (`python3 -I -S`) on
    every agent spawn and must not depend on a second file being there.
    autoagent/test/test_toml_reader_parity.py reads one table of config texts through both and
    through the shell reader, and fails when any two disagree.
    """
    try:
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().split("\n")
    except (OSError, ValueError):
        return None
    wanted = re.compile("^%s*%s%s*=" % (_TOML_BLANK, re.escape(key), _TOML_BLANK))
    current = ""
    for line in lines:
        if re.match("^%s*\\[" % _TOML_BLANK, line):
            current = re.sub(_TOML_BLANK, "", line)
        if current != table or not wanted.match(line):
            continue
        value = re.sub("^[^=]*=%s*" % _TOML_BLANK, "", line, count=1)
        value = re.sub("%s*(#.*)?$" % _TOML_BLANK, "", value, count=1)
        if value.startswith('"'):
            value = value[1:]
        if value.endswith('"'):
            value = value[:-1]
        return value
    return None


def resolve_mode(cfg, flag=""):
    """The delivery mode in force, where it was set, and the fault when the setting is invalid.

    Returns (mode, source, fault). The first source that is SET decides: the `--mode` flag, then
    the MODE_ENV variable, then config.toml; with none set the mode is MODE_DEFAULT. A set value
    that is not a mode does not fall through to the next source or to the default — it resolves
    to MODE_FALLBACK with a fault, because an operator who misspelt a setting must hear that
    rather than have a lower source answer in their place, and the printed delivery is the one
    that cannot leave a rule unread while they do.

    Read on every run, not at wire time: the binding rows are the same in both modes (a slot the
    plan does not reach prints nothing), so there is nothing for a re-wire to change and the
    switch takes effect at the next spawn.
    """
    candidates = (
        ("--mode", flag or ""),
        (MODE_ENV, os.environ.get(MODE_ENV, "")),
        (cfg.config_toml, read_toml_value(cfg.config_toml, MODE_TABLE, MODE_KEY) or ""),
    )
    for source, raw in candidates:
        value = raw.strip().lower()
        if not value:
            continue
        if value in SCOPE_RULE_MODES:
            return value, source, ""
        shown = re.sub("[^\x21-\x7e]", "?", raw.strip())[:40]
        fault = "%s=%s source=%s valid=%s — delivering %s" % (
            MODE_KEY,
            shown,
            source,
            "|".join(SCOPE_RULE_MODES),
            MODE_FALLBACK,
        )
        return MODE_FALLBACK, source, fault
    return MODE_DEFAULT, "default", ""


def load_index(cfg):
    """The rule index as {member: (purpose, read_before)}, plus a fault when it cannot be read.

    An entry missing either string is dropped here, so a caller sees one shape: present and
    usable, or absent.
    """
    try:
        with open(cfg.index, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        return {}, "index unreadable: %s (%s)" % (cfg.index, exc)
    documents = data.get("documents") if isinstance(data, dict) else None
    if not isinstance(documents, dict):
        return {}, "index carries no documents table: %s" % cfg.index
    usable = {}
    for member, entry in documents.items():
        if not isinstance(entry, dict):
            continue
        purpose = entry.get("purpose")
        read_before = entry.get("read_before")
        if isinstance(purpose, str) and isinstance(read_before, str):
            if purpose.strip() and read_before.strip():
                usable[member] = (purpose.strip(), read_before.strip())
    return usable, ""


def can_read_files(cfg, agent):
    """False only when the registry lists the agent's tools and Read is not among them.

    An agent that cannot open a file cannot follow an index, so it keeps the printed delivery
    whatever the mode says.
    """
    try:
        with open(cfg.registry, encoding="utf-8") as handle:
            entry = (json.load(handle).get("agents") or {}).get(agent)
    except (OSError, ValueError, AttributeError):
        return True
    tools = entry.get("tools") if isinstance(entry, dict) else None
    return not isinstance(tools, list) or "Read" in tools


# --- selection ---------------------------------------------------------------


NO_ENTRY_FAULT = "no registry entry for agent"


def get_spawn_agent(cfg, agent, envelope_text):
    """(agent to plan for, why its registered type is unknown) for a start envelope.

    A registered agent started as a named teammate carries the teammate's name as its agent type.
    spawn_type.py is the one derivation of the registered type; it names one only when the
    registry lists it, and every start hook of a spawn gets the same answer. An unresolved spawn
    is planned under its envelope name as an agent without an entry, also when the registry lists a
    type of that name, and the reason joins its NOMEMBERSHIP row.
    """
    try:
        # -I drops the script dir from sys.path → the owner is loaded from it explicitly
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import spawn_type
    except ImportError as exc:
        return agent, "spawn_type.py did not load: %s" % exc
    _, agent_id, session_id, transcript_path = spawn_type.get_envelope_values(envelope_text)
    found = spawn_type.bind_at_start(agent, agent_id, session_id, transcript_path, cfg.registry)
    if found.source == "envelope":
        return agent, ""
    if found.agent_type:
        return found.agent_type, ""
    cfg.name_only = agent
    return agent, found.reason


def get_membership(cfg, agent):
    """Ordered scoped/ member paths plus conditional pointers, from the registry.

    Returns (members, conditionals, fault). `fault` is set when the registry cannot be
    read or the agent carries no rules block — never confused with a correctly-empty set.
    """
    try:
        with open(cfg.registry, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        return [], [], "registry unreadable: %s (%s)" % (cfg.registry, exc)

    entry = (data.get("agents") or {}).get(agent)
    if not isinstance(entry, dict) or agent == cfg.name_only:
        return [], [], NO_ENTRY_FAULT
    rules = entry.get("rules")
    if not isinstance(rules, dict) or not rules:
        return [], [], "registry entry carries no rules block"

    ordered = []
    scope = rules.get("scope")
    if scope:
        ordered.append(scope)
    ordered.extend(rules.get("shared") or [])

    # rules/glass-atrium/ members and the Tier-1 ALL column already arrive on the host
    # project-instructions channel, so selecting them would deliver them twice.
    members = [p for p in ordered if p.startswith(MEMBER_PREFIX)]

    conditionals = []
    for item in rules.get("conditional") or []:
        if not isinstance(item, dict):
            continue
        path = item.get("file") or ""
        if path.startswith(MEMBER_PREFIX):
            conditionals.append((path, item.get("when") or ""))
    return members, conditionals, ""


# --- splitting ---------------------------------------------------------------


def split_sections(text, level):
    """Split markdown at `level` headings, keeping any pre-heading lead as its own atom."""
    marker = "#" * level + " "
    atoms = []
    current = []
    for line in text.split("\n"):
        if line.startswith(marker) and current:
            atoms.append("\n".join(current).strip("\n"))
            current = [line]
        else:
            current.append(line)
    if current:
        atoms.append("\n".join(current).strip("\n"))
    return [a for a in atoms if a.strip()]


def get_atoms(text, allowance):
    """Heading-split atoms, re-split at H3 when an H2 atom exceeds one part's allowance.

    Returns (atoms, oversize) — oversize atoms are never truncated and never packed.
    """
    atoms = []
    oversize = []
    for atom in split_sections(text, 2):
        if u16(atom) <= allowance:
            atoms.append(atom)
            continue
        for sub in split_sections(atom, 3):
            if u16(sub) <= allowance:
                atoms.append(sub)
            else:
                oversize.append(sub)
    return atoms, oversize


def get_heading(atom):
    for line in atom.split("\n"):
        if line.startswith("#"):
            return line.strip()
    return atom.split("\n")[0].strip()[:60]


def is_core_section(atom):
    return atom.startswith(CORE_HEADINGS)


def get_title(text, member):
    """A document's H1 text — what an index line says about a member the index does not know."""
    for line in text.split("\n"):
        if line.startswith("# "):
            return line[2:].strip()
    return os.path.basename(member)


# --- rendering ---------------------------------------------------------------


def build_header(agent, part, total, width, listed=False):
    """Part header. Fixed-width indices keep its size independent of the packing it feeds.

    `listed` is true when this agent's plan lists at least one document instead of printing it;
    the second line then says what a listed document asks of the reader. The first line is the
    same either way — it is what a transcript reader matches a delivery by.
    """
    lead = "**Scope rules — part %s of %s · auto-injected at spawn for %s**\n" % (
        str(part).zfill(width),
        str(total).zfill(width),
        agent,
    )
    if listed:
        return lead + (
            "- Parts arrive in ANY order and each stands alone: apply THIS part now. A listed "
            "rule document is printed in no part: Read it in full BEFORE the first action its "
            "entry names."
        )
    return lead + (
        "- Parts arrive in ANY order and each stands alone: apply THIS part now. Read a band's "
        "named source in full only for a section no part carries."
    )


def build_band(cfg, member):
    """Band lead naming the absolute source path, so an unreceived sibling section is Read-able."""
    return "**From `%s` (verbatim):**" % os.path.join(cfg.root, member)


def build_core_band(cfg, member):
    """Band lead for a listed document's core sections — the only part of it that is printed."""
    return "**From `%s` (verbatim — its core sections only; Read the file for the rest):**" % (
        os.path.join(cfg.root, member)
    )


INDEX_BAND = (
    "**Rule documents listed, not printed — each binds you as if it were printed here. Read a "
    "document in full BEFORE the first action its entry names:**"
)
# What an overflow marker calls an index line that found no slot: the whole document is unread.
INDEX_HEADING = "(whole document)"


def build_index_entry(cfg, member, purpose, read_before, sections):
    """One listed document: its Read-able path, what it governs, and when it must be read."""
    entry = "- `%s` — %s. Read before %s." % (
        os.path.join(cfg.root, member),
        purpose,
        read_before,
    )
    if sections:
        entry += "\n  Sections: %s" % " · ".join(sections)
    return entry


def build_conditional_stanza(cfg, conditionals):
    if not conditionals:
        return ""
    lines = [
        (
            "**Conditional rules (not delivered) — once a condition holds, Read its file in full "
            "BEFORE your first action under that condition:**"
        )
    ]
    for path, when in conditionals:
        lines.append("- `%s` — applies when: %s." % (os.path.join(cfg.root, path), when))
    return "\n".join(lines)


def build_oversize_marker(cfg, items):
    if not items:
        return ""
    lines = ["**Scope rules NOT delivered — Read the path to recover:**"]
    for member, heading, units in items:
        lines.append(
            "- section `%s` of `%s` is %d units and exceeds one part."
            % (heading, os.path.join(cfg.root, member), units)
        )
    return "\n".join(lines)


def build_missing_marker(cfg, members):
    if not members:
        return ""
    lines = ["**Scope rules NOT delivered — member file absent on this install:**"]
    for member in members:
        lines.append("- `%s` — membership names it; the file is not present." % os.path.join(cfg.root, member))
    return "\n".join(lines)


def describe_read_fault(exc):
    """Why a member that is on disk could not be read, in words that carry no path."""
    if isinstance(exc, UnicodeDecodeError):
        return "not valid UTF-8 (first bad byte at offset %d)" % exc.start
    if isinstance(exc, OSError) and exc.strerror:
        return "could not be opened (%s)" % exc.strerror
    return "could not be read (%s)" % type(exc).__name__


def build_unreadable_marker(cfg, unreadable):
    """Names every member that is on disk and could not be read as text, with the reason."""
    if not unreadable:
        return ""
    lines = [
        "**Scope rules NOT delivered — member file present but unreadable; "
        "Read the path if the task needs its rules:**"
    ]
    for member, reason in unreadable:
        lines.append("- `%s` — %s." % (os.path.join(cfg.root, member), reason))
    return "\n".join(lines)


def build_overflow_marker(cfg, undelivered):
    """Names every section past the last slot, so an overflow is recoverable, never silent."""
    if not undelivered:
        return ""
    lines = [
        "**Scope rules NOT delivered — beyond the %d available parts; Read the paths to recover:**"
        % cfg.slots
    ]
    for member, headings in undelivered:
        lines.append("- `%s`: %s" % (os.path.join(cfg.root, member), " · ".join(headings)))
    return "\n".join(lines)


# --- packing -----------------------------------------------------------------


class Piece:
    """One renderable unit inside a part: a band lead or a whole section."""

    def __init__(self, text, member, heading, is_band):
        self.text = text
        self.member = member
        self.heading = heading
        self.is_band = is_band
        self.units = u16(text)


def pack(cfg, agent, groups, prelude, width, listed=False):
    """Greedy heading-boundary packing in declared group order.

    A group is one band lead and the atoms printed under it: `(band, [(text, member, heading)])`.
    A part that opens inside a group repeats the group's band, so every part stands alone.

    Deterministic by construction: no timestamp, no directory order, no cache. Every slot
    recomputes the same boundaries from the same inputs.
    """
    header_units = u16(build_header(agent, 1, 1, width, listed))
    prelude_units = u16(prelude) + 2 if prelude else 0

    chunks = []
    current = []
    current_units = header_units + prelude_units
    current_group = None

    for group, (band, items) in enumerate(groups):
        band_units = u16(band)
        for text, member, heading in items:
            need = 2 + u16(text)
            if current_group != group:
                need += 2 + band_units
            if current and current_units + need > cfg.budget:
                chunks.append(current)
                current = []
                current_units = header_units
                current_group = None
                need = 2 + u16(text) + 2 + band_units
            if current_group != group:
                current.append(Piece(band, member, "", True))
                current_group = group
            current.append(Piece(text, member, heading, False))
            current_units += need
    if current:
        chunks.append(current)
    if not chunks and prelude:
        chunks.append([])
    return chunks


def render(cfg, agent, chunk, part, total, width, prelude, tail, listed=False):
    body = [build_header(agent, part, total, width, listed)]
    if part == 1 and prelude:
        body.append(prelude)
    body.extend(piece.text for piece in chunk)
    if tail:
        body.append(tail)
    return "\n\n".join(body)


# --- sink --------------------------------------------------------------------


# Longest agent type taken.
AGENT_MAX_CHARS = 200
SINK_AGENT_CHARS = 120
SINK_DETAIL_CHARS = 600

# The limits the shell seam (inject-chunk.sh) also applies, as GA_CHUNK_<name>. inject-scope-chunker.bats
# compares its copies with `--print-limits`.
SEAM_LIMITS = (
    ("AGENT_MAX_CHARS", AGENT_MAX_CHARS),
    ("SINK_AGENT_CHARS", SINK_AGENT_CHARS),
    ("SINK_DETAIL_CHARS", SINK_DETAIL_CHARS),
    ("SINK_MAX_BYTES", SINK_MAX_BYTES),
)


def get_one_line(text, limit):
    """`text` as one printable line of at most `limit` characters (a row is one event)."""
    cleaned = "".join(ch if ch.isprintable() else "?" for ch in str(text))
    return cleaned if len(cleaned) <= limit else cleaned[:limit] + "[cut]"


def is_agent_name(text):
    """True when `text` can be an agent type: one printable line, at most AGENT_MAX_CHARS long.

    The name goes into the part's header, the registry lookup and the sink row, so anything
    else is not looked up and not printed back."""
    return bool(text) and len(text) <= AGENT_MAX_CHARS and text.isprintable()


def append_sink(cfg, event, agent, detail):
    """Bounded append to the chunker's own sink; every failure is swallowed (fail-open)."""
    agent = get_one_line(agent, SINK_AGENT_CHARS)
    detail = get_one_line(detail, SINK_DETAIL_CHARS)
    try:
        directory = os.path.dirname(cfg.sink)
        if directory:
            os.makedirs(directory, exist_ok=True)
        if os.path.exists(cfg.sink) and os.path.getsize(cfg.sink) > SINK_MAX_BYTES:
            os.remove(cfg.sink)
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with open(cfg.sink, "a", encoding="utf-8") as handle:
            handle.write(
                "%s [inject-scope-chunk] %s agent=%s %s\n" % (stamp, event, agent, detail)
            )
    except OSError:
        return


def warn(cfg, event, agent, detail):
    sys.stderr.write(
        "[inject-scope-chunk] %s agent=%s %s\n"
        % (event, get_one_line(agent, SINK_AGENT_CHARS), get_one_line(detail, SINK_DETAIL_CHARS))
    )
    append_sink(cfg, event, agent, detail)


# --- plan --------------------------------------------------------------------


def get_allowance(cfg, agent, members, width):
    """The printed delivery's allowance: every member under its own band. See get_band_allowance."""
    return get_band_allowance(cfg, agent, [build_band(cfg, member) for member in members], width)


def get_band_allowance(cfg, agent, bands, width, listed=False):
    """Largest atom that can still open a part, i.e. the H3 re-split threshold.

    Two terms are charged here, never left to CHUNK_RESERVE. pack() opens a part
    with the header and then charges TWO "\n\n" joins before that first atom — one ahead
    of the band lead, one ahead of the atom — so the allowance subtracts four units of
    join, not two. And the header is rendered at the width the parts will actually carry:
    zfill(3) costs two units more than zfill(2) across the two indices. CHUNK_RESERVE is
    defensive slack against a later wrapper growing the envelope the engine counts; an
    allowance that leans on it has spent that slack before the wrapper ever grows.
    """
    header_units = u16(build_header(agent, 1, 1, width, listed))
    band_units = max([u16(band) for band in bands] or [u16(build_band(cfg, MEMBER_PREFIX))])
    return cfg.budget - header_units - band_units - 4


def build_prelude(cfg, agent, fault, missing, unreadable, oversize, conditionals):
    parts = [
        build_missing_marker(cfg, missing),
        build_unreadable_marker(cfg, unreadable),
        build_oversize_marker(cfg, oversize),
        build_conditional_stanza(cfg, conditionals),
    ]
    if fault:
        parts.insert(
            0,
            "**Scope rules NOT delivered — no membership is recorded for `%s` in `%s`.**"
            % (agent, cfg.registry),
        )
    return "\n\n".join(p for p in parts if p)


# What an index line asks of the reader when the index has no entry for the document.
FALLBACK_READ_BEFORE = "your first action in the work it governs"


def get_listing(cfg, agent, sources):
    """Reference mode: the members listed instead of printed, as {member: (purpose, read_before)}.

    Returns (listing, warnings). The listing is empty in inline mode, for an agent that cannot
    Read, and for an agent whose every member is small enough to print whole — and a plan with an
    empty listing IS the inline plan, byte for byte.
    """
    if cfg.mode != MODE_REFERENCE or not can_read_files(cfg, agent):
        return {}, []
    large = [(member, text) for member, text in sources if u16(text) > cfg.whole_units]
    if not large:
        return {}, []
    index, fault = load_index(cfg)
    warnings = []
    if fault:
        warnings.append((EVENT_INDEXGAP, fault))
    listing = {}
    for member, text in large:
        if member in index:
            listing[member] = index[member]
            continue
        listing[member] = (get_title(text, member), FALLBACK_READ_BEFORE)
        if not fault:
            warnings.append((EVENT_INDEXGAP, "member=%s has no entry in %s" % (member, cfg.index)))
    return listing, warnings


def get_listed(cfg, member, text, descriptor, allowance):
    """A listed document's index line, and the core sections printed alongside it.

    Every H2 section is accounted for exactly once: printed as a core section, or named on the
    index line. A core section too large for one part is named, not dropped — the line already
    tells the reader to open the whole file.
    """
    core = []
    names = []
    for atom in split_sections(text, 2):
        if not atom.startswith("## "):
            continue
        if is_core_section(atom) and u16(atom) <= allowance:
            core.append(atom)
        else:
            names.append(get_heading(atom)[3:])
    purpose, read_before = descriptor
    entry = build_index_entry(cfg, member, purpose, read_before, names)
    if u16(entry) > allowance:
        entry = build_index_entry(cfg, member, purpose, read_before, [])
    return entry, core


# Width only ever grows (a wider index means a larger header, a smaller allowance and so at
# least as many parts), so this converges upward; four passes cover every width up to 99999
# parts, which is four orders of magnitude past the slot count.
WIDTH_PASSES = 4


def get_plan(cfg, agent):
    """Full packing result for one agent: rendered parts plus every warning it raised."""
    members, conditionals, fault = get_membership(cfg, agent)
    warnings = []

    if fault:
        warnings.append((EVENT_NOMEMBERSHIP, "%s registry=%s" % (fault, cfg.registry)))

    present = []
    missing = []
    for member in members:
        path = os.path.join(cfg.root, member)
        if os.path.isfile(path):
            present.append((member, path))
        else:
            missing.append(member)
            warnings.append((EVENT_MISSINGSOURCE, "member=%s path=%s" % (member, path)))

    # Read once, then re-pack: the allowance depends on the index width, the width depends
    # on the part count, and the part count depends on the allowance. Re-reading the sources
    # inside that fixed point would make the plan depend on the files not changing mid-run.
    # A member that cannot be read is left out and named, and the rest is delivered. That holds
    # for a file that is not valid UTF-8 too (a ValueError, not an OSError): one bad byte in one
    # member must not cost the spawn every other rule.
    sources = []
    unreadable = []
    for member, path in present:
        try:
            with open(path, encoding="utf-8") as handle:
                sources.append((member, handle.read()))
        except (OSError, ValueError) as exc:
            reason = describe_read_fault(exc)
            unreadable.append((member, reason))
            warnings.append(
                (EVENT_MISSINGSOURCE, "member=%s unreadable: %s path=%s" % (member, reason, path))
            )

    listing, listing_warnings = get_listing(cfg, agent, sources)
    warnings.extend(listing_warnings)
    listed = bool(listing)

    # The band lead names the member's ABSOLUTE path, so its size is per-member. The allowance
    # derives from the LONGEST band this selection will actually render: a fixed placeholder
    # shorter than the longest real member overstates the allowance, and an atom admitted on
    # that overstatement is packed into an empty part unconditionally (pack() has no second
    # check for the first atom of a part).
    bands = [INDEX_BAND] if listed else []
    for member, text in sources:
        if member not in listing:
            bands.append(build_band(cfg, member))
        elif any(is_core_section(atom) for atom in split_sections(text, 2)):
            bands.append(build_core_band(cfg, member))

    width = 2
    chunks = []
    oversize = []
    oversize_warnings = []
    prelude = ""
    for _ in range(WIDTH_PASSES):
        allowance = get_band_allowance(cfg, agent, bands, width, listed)
        oversize = []
        oversize_warnings = []
        groups = []
        entries = []
        for member, text in sources:
            if member in listing:
                entry, core = get_listed(cfg, member, text, listing[member], allowance)
                entries.append((entry, member, INDEX_HEADING))
                if core:
                    band = build_core_band(cfg, member)
                    groups.append((band, [(atom, member, get_heading(atom)) for atom in core]))
                continue
            atoms, too_big = get_atoms(text, allowance)
            for atom in too_big:
                heading = get_heading(atom)
                oversize.append((member, heading, u16(atom)))
                oversize_warnings.append(
                    (
                        EVENT_OVERSIZE,
                        "member=%s section=%s units=%d allowance=%d"
                        % (member, heading, u16(atom), allowance),
                    )
                )
            if atoms:
                band = build_band(cfg, member)
                groups.append((band, [(atom, member, get_heading(atom)) for atom in atoms]))
        # The index leads: a listed document's line reaches the reader ahead of any printed text,
        # and the lines are the last thing an overflow would displace.
        if entries:
            groups.insert(0, (INDEX_BAND, entries))
        prelude = build_prelude(cfg, agent, fault, missing, unreadable, oversize, conditionals)
        chunks = pack(cfg, agent, groups, prelude, width, listed)
        settled = max(2, len(str(len(chunks))))
        if settled == width:
            break
        width = settled
    warnings.extend(oversize_warnings)

    total = len(chunks)
    tails = {}
    if total > cfg.slots:
        chunks, tails = apply_overflow(cfg, agent, chunks, width, prelude, total, listed)
        warnings.append(
            (
                EVENT_OVERFLOW,
                "chunks=%d slots=%d undelivered=%d" % (total, cfg.slots, total - cfg.slots),
            )
        )

    parts = []
    for index, chunk in enumerate(chunks, start=1):
        text = render(
            cfg, agent, chunk, index, total, width, prelude, tails.get(index, ""), listed
        )
        parts.append(text)
    return parts, warnings, total


def apply_overflow(cfg, agent, chunks, width, prelude, total, listed=False):
    """Keep the first `slots` parts and let the last one name everything past them.

    The marker is budgeted INSIDE the last part: sections are displaced into the marker
    until it fits, so an overflow never produces an over-limit emit and never sheds silently.

    An observation about the header, not a defect in this function: it keeps the PRE-overflow
    total, so an overflowing agent reads "part 01 of 14" while only `slots` parts ever arrive. The
    number stays honest about content that EXISTS — 14 parts of it do — and the same header tells
    the agent never to wait for another part, so it can see the gap and do nothing about it. The
    overflow marker below is the recovery path.
    """
    kept = chunks[: cfg.slots]
    dropped = chunks[cfg.slots :]
    last = list(kept[-1]) if kept else []

    def undelivered_of(pieces_list):
        ordered = []
        index = {}
        for pieces in pieces_list:
            for piece in pieces:
                if piece.is_band:
                    continue
                if piece.member not in index:
                    index[piece.member] = []
                    ordered.append(piece.member)
                index[piece.member].append(piece.heading)
        return [(member, index[member]) for member in ordered]

    displaced = []
    while True:
        marker = build_overflow_marker(cfg, undelivered_of([displaced] + dropped))
        rendered = render(cfg, agent, last, len(kept), total, width, prelude, marker, listed)
        if u16(rendered) <= cfg.max_units:
            break
        if not [p for p in last if not p.is_band]:
            last = []
            break
        displaced.insert(0, last.pop())
    if kept:
        kept[-1] = last
    return kept, {len(kept): build_overflow_marker(cfg, undelivered_of([displaced] + dropped))}


# --- entry -------------------------------------------------------------------


def get_registry_agents(cfg):
    try:
        with open(cfg.registry, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    agents = data.get("agents")
    if not isinstance(agents, dict):
        return None
    return sorted(agents.keys())


def get_demand(cfg, agent):
    """Source units this agent's membership asks for, before any packing or overflow.

    DELIVERY IS NOT DEMAND, and only demand can cross an envelope: the delivered total drops
    whatever overflowed the slots, so a threshold read off it understates exactly the agents
    past the channel's capacity, by whatever each one lost. What a reader wants to know is how
    close the SOURCES are to filling every slot.
    """
    members, _, _ = get_membership(cfg, agent)
    units = 0
    for member in members:
        path = os.path.join(cfg.root, member)
        try:
            with open(path, encoding="utf-8") as handle:
                units += u16(handle.read())
        except (OSError, ValueError):
            continue  # absent, or not readable as text: get_plan names it; it asks for nothing here
    return units


def run_audit(cfg):
    """One line per registry agent, for a reader that wants every agent at one process cost.

    Audits the plan of the delivery mode in force (`mode=` names it), which is what a spawn
    receives; `--mode` audits the other one without changing any setting.

    Grammar: a `soft=` / `slots=` / `cap=` / `mode=` header line, then one line per agent —
    `agent=<t> parts=<delivered> chunks=<needed> units=<delivered> demand=<source>
    largest=<n> events=<TOKEN,…|none>`. `parts` and `chunks` differ exactly when an overflow
    displaced content; `units` and `demand` differ by packing overhead and that same overflow.
    Warning tokens are the module's own set, so a reader never carries a second copy of the
    vocabulary.
    """
    agents = get_registry_agents(cfg)
    if agents is None:
        sys.stderr.write("[inject-scope-chunk] audit: registry unreadable: %s\n" % cfg.registry)
        return 1
    print(
        "soft=%d slots=%d cap=%d mode=%s"
        % (ENVELOPE_SOFT_UNITS, cfg.slots, cfg.max_units, cfg.mode)
    )
    for agent in agents:
        parts, warnings, chunks = get_plan(cfg, agent)
        units = [u16(part) for part in parts]
        events = sorted(set(event for event, _ in warnings))
        print(
            "agent=%s parts=%d chunks=%d units=%d demand=%d largest=%d events=%s"
            % (
                agent,
                len(parts),
                chunks,
                sum(units),
                get_demand(cfg, agent),
                max(units or [0]),
                ",".join(events) or "none",
            )
        )
    return 0


def main(argv):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--agent", default="")
    parser.add_argument("--part", type=int, default=0)
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--print-events", action="store_true")
    parser.add_argument("--print-limits", action="store_true")
    parser.add_argument("--audit", action="store_true")
    parser.add_argument("--mode", default="")
    parser.add_argument("--print-mode", action="store_true")
    parser.add_argument("--spawn-envelope", action="store_true")
    args = parser.parse_args(argv)

    if args.print_events:
        for event in CHUNK_EVENTS:
            print(event)
        return 0

    if args.print_limits:
        for name, limit in SEAM_LIMITS:
            print("%s=%d" % (name, limit))
        return 0

    cfg = Config()
    cfg.mode, mode_source, cfg.mode_fault = resolve_mode(cfg, args.mode)

    if args.print_mode:
        # One line for a reader that reports the mode (the doctor): the mode in force, whether
        # the setting behind it was valid, and where it was set. `source` is last because it may
        # be a path with spaces in it.
        if cfg.mode_fault:
            sys.stderr.write("[inject-scope-chunk] %s %s\n" % (EVENT_BADMODE, cfg.mode_fault))
        print(
            "mode=%s setting=%s source=%s"
            % (cfg.mode, "invalid" if cfg.mode_fault else "valid", mode_source)
        )
        return 0

    if args.audit:
        # A reader's run, not a spawn: its stderr is seen, and the sink records deliveries only.
        if cfg.mode_fault:
            sys.stderr.write("[inject-scope-chunk] %s %s\n" % (EVENT_BADMODE, cfg.mode_fault))
        return run_audit(cfg)

    if not args.agent:
        return 0
    if not is_agent_name(args.agent):
        # Not a name: nothing is looked up under it and nothing is delivered. Part 1 writes the
        # row, as for every other warning.
        if args.part <= 1:
            warn(cfg, EVENT_SEAMFAULT, args.agent, "agent type is not a one-line name; nothing delivered")
        return 0

    type_fault = ""
    if args.spawn_envelope:
        args.agent, type_fault = get_spawn_agent(cfg, args.agent, sys.stdin.read())

    parts, warnings, total = get_plan(cfg, args.agent)
    if type_fault:
        unresolved = "%s; registered type unresolved (%s)" % (NO_ENTRY_FAULT, type_fault)
        warnings = [
            (event, detail.replace(NO_ENTRY_FAULT, unresolved, 1) if event == EVENT_NOMEMBERSHIP else detail)
            for event, detail in warnings
        ]
    if cfg.mode_fault:
        warnings.insert(0, (EVENT_BADMODE, cfg.mode_fault))

    # Part 1 owns the warning channel: every slot computes the same plan, so letting each
    # one warn would multiply one fault by the slot count in the sink.
    if args.part <= 1:
        for event, detail in warnings:
            warn(cfg, event, args.agent, detail)

    if args.plan:
        print(
            json.dumps(
                {
                    "agent": args.agent,
                    "parts": len(parts),
                    "chunks": total,
                    "slots": cfg.slots,
                    "max_units": cfg.max_units,
                    "mode": cfg.mode,
                    "units": [u16(p) for p in parts],
                    "events": [e for e, _ in warnings],
                }
            )
        )
        return 0

    if args.part < 1 or args.part > len(parts):
        return 0

    text = parts[args.part - 1]
    # Re-measured immediately before emit: the packer's accumulator models the renderer,
    # and this is what proves the model right for THIS agent's rendered header.
    #
    # CHANNEL EXCEPTION, stated rather than left to be discovered: every other fault this module
    # closes reaches stderr, the sink AND an in-context marker naming a Read-able path. This one
    # reaches stderr and the sink ONLY — there is no in-context channel left to use, because the
    # thing being suppressed IS the context. It is a BACKSTOP, practically unreachable: the packer's
    # accumulator models render() exactly (same header width, same "\n\n" joins), so a part that
    # measures over the cap here means that model is wrong, which is a defect to fix rather than a
    # state to recover from. The agent loses the part silently; the operator does not lose the fact.
    if u16(text) > cfg.max_units:
        warn(
            cfg,
            EVENT_OVERSIZE,
            args.agent,
            "part=%d rendered=%d cap=%d — suppressed rather than emitted over-limit"
            % (args.part, u16(text), cfg.max_units),
        )
        return 0
    print(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "SubagentStart",
                    "additionalContext": text,
                }
            }
        )
    )
    return 0


def _agent_from_argv(argv):
    """Best-effort agent name for a fault raised around argument parsing.

    Scans argv directly rather than reusing the parsed namespace: the fault this serves may be
    the parse itself, so there is no namespace to read.
    """
    for index, token in enumerate(argv):
        if token == "--agent" and index + 1 < len(argv):
            return argv[index + 1]
        if token.startswith("--agent="):
            return token.split("=", 1)[1]
    return "unknown"


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception as exc:  # fail-open: a SubagentStart hook must never break a spawn
        # Through the SINK, not stderr alone. The engine DISCARDS this channel's stderr, and an
        # empty stdout is ALSO the sanctioned no-op for a slot above the agent's part count — so a
        # stderr-only handler made an unhandled fault indistinguishable from a healthy quiet slot,
        # the silent-failure class every other fault path in this module already closes.
        try:
            warn(
                Config(),
                EVENT_INTERNAL,
                _agent_from_argv(sys.argv[1:]),
                "unhandled %s: %s" % (type(exc).__name__, exc),
            )
        except Exception:  # the sink is unreachable; stderr is all that is left
            sys.stderr.write("[inject-scope-chunk] internal error: %s\n" % exc)
        # Non-zero so the seam records the fault even when the handler above could not.
        sys.exit(EXIT_INTERNAL)
