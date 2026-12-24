#!/usr/bin/env python3
"""spawn_type.py — the registered agent type of a spawn, derived in one place.

A plain spawn reports its registered type as the envelope's agent type. A spawn started as a named
teammate reports the teammate's name there, and the host keeps the registered type in the spawn's
sidecar file (agent-<agent_id>.meta.json → customAgentType). Every hook that needs the type asks
here: the injector slot (inject-scope-rules.sh), the rule-part core (inject_chunk.py), the budget
hook (advisory-subagent-budget.sh) and the outcome recorder (track-outcome.sh).

The rule (resolve): the envelope type when the registry lists it; otherwise the sidecar's
customAgentType, else its agentType, and only when the registry lists that value. A name the
registry does not list is never matched to an entry by trimming or rewriting it. An unreadable
registry checks nothing: the envelope type is passed on as it is, and a sidecar value is marked
unverified.

At a spawn's start (bind_at_start) the sidecar may not be written yet, and the start hooks of one
spawn run side by side, so two of them can read it differently. The first one to decide writes the
decision beside the spawn's tool-use counter and the others follow it; a type is taken from a
sidecar or a decision only when the registry lists it. A spawn whose type is not known at start
keeps its envelope name, and the injector slot records one UNRESOLVED line for it.

The same sidecar says whether a spawn is a named teammate: its taskKind. is_teammate asks by the
spawn's ids, get_teammate_sidecar by a sidecar path the caller already knows.

Stdlib only. Started as `python3 -I -S spawn_type.py [--bind] [--log] -- TYPE ID SESSION TRANSCRIPT`,
or with `--envelope` in place of the four values to read them from a hook envelope on stdin; loaded
as a module by the recorder, the rule-part core and cut_teammates.py.
"""

import collections
import glob
import importlib.util
import json
import os
import re
import sys
import time

# agent_type: the type to use, empty when none is known. source: envelope, sidecar or record.
# verified: the registry was read and lists agent_type. reason: why no type is known.
# name: the spawn's own name (envelope type, else the sidecar's agentType), one line.
# discarded: a sidecar value the registry does not list.
Resolution = collections.namedtuple(
    "Resolution", "agent_type source verified reason name discarded"
)

SIDECAR_MAX_BYTES = 65536
RECORD_MAX_BYTES = 512
RECORD_SUFFIX = ".type"
RECORD_DIR_NAME = "agent-tool-budget"
LOG_NAME = "spawn-type.diag.log"
LOG_MAX_BYTES = 1048576
NAME_MAX_CHARS = 200
# A type taken from a sidecar or a decision record: a plain name, so it is one path segment
# wherever a caller puts it.
TYPE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}\Z")
# An agent id a decision record is keyed by: the id itself, never a reduced form of it.
RECORD_KEY_RE = re.compile(r"[A-Za-z0-9_-]{1,200}\Z")
REASON_RE = re.compile(r"[a-z_]{1,40}\Z")
UNKNOWN_TYPE = "-"
# The sidecar's taskKind of a spawn started as a named teammate.
TEAMMATE_TASK_KIND = "in_process_teammate"
ENVELOPE_KEYS = ("agent_type", "agent_id", "session_id", "transcript_path")


def get_default_registry():
    return os.path.join(os.path.expanduser("~"), ".glass-atrium", "agent-registry.json")


def get_registry_agents(path):
    """The registry's agents object, or None when it cannot be read as one."""
    try:
        with open(path or get_default_registry(), encoding="utf-8") as handle:
            agents = json.load(handle).get("agents")
    except (OSError, ValueError, AttributeError):
        return None
    return agents if isinstance(agents, dict) else None


def get_envelope_values(text):
    """(agent type, agent id, session id, transcript path) of a hook envelope; a value that is not
    a string, or an envelope that is not one JSON object, reads as empty."""
    try:
        data = json.loads(text)
    except ValueError:
        data = None
    data = data if isinstance(data, dict) else {}
    return tuple(v if isinstance(v, str) else "" for v in (data.get(k) for k in ENVELOPE_KEYS))


def get_one_line(value):
    text = value if isinstance(value, str) else ""
    cleaned = "".join(ch if ch.isprintable() else "?" for ch in text)
    return cleaned[:NAME_MAX_CHARS]


def is_path_segment(value):
    """True when `value` can be one path segment of a sidecar path: no separator, no control
    character, not a dot name."""
    if not isinstance(value, str) or not value or len(value) > NAME_MAX_CHARS:
        return False
    if value in (".", "..") or "/" in value or "\\" in value:
        return False
    return value.isprintable()


def _read_sidecar_meta(path):
    """(the sidecar's JSON object, "") or (None, reason) when it cannot be read as one."""
    try:
        with open(path, "rb") as handle:
            raw = handle.read(SIDECAR_MAX_BYTES + 1)
    except FileNotFoundError:
        return None, "enoent"
    except OSError:
        return None, "io_error"
    if len(raw) > SIDECAR_MAX_BYTES:
        return None, "oversize"
    try:
        meta = json.loads(raw.decode("utf-8"))
    except ValueError:
        return None, "parse_error"
    if not isinstance(meta, dict):
        return None, "parse_error"
    return meta, ""


def read_sidecar(path):
    """(candidate type, own name, reason) of one sidecar file; the candidate is empty on a reason."""
    meta, reason = _read_sidecar_meta(path)
    if meta is None:
        return "", "", reason
    own = meta.get("agentType")
    own = own if isinstance(own, str) else ""
    # A plain spawn's sidecar carries customAgentType with a null value, so the test is for a
    # non-empty string, never for the key.
    candidate = meta.get("customAgentType")
    if not isinstance(candidate, str) or not candidate:
        candidate = own
    return candidate, own, "" if candidate else "missing_field"


def get_config_dir():
    """The host's config directory: CLAUDE_CONFIG_DIR when it is an absolute path, else ~/.claude."""
    configured = os.environ.get("CLAUDE_CONFIG_DIR", "")
    return configured if os.path.isabs(configured) else os.path.join(os.path.expanduser("~"), ".claude")


def find_session_sidecars(session_pattern, filename):
    """Existing sidecar files under the session directories a glob pattern matches."""
    paths = []
    for tail in (("subagents",), ("subagents", "workflows", "wf_*")):
        paths.extend(sorted(glob.glob(os.path.join(session_pattern, *tail, glob.escape(filename)))))
    return paths


def _get_sidecar_paths(transcript_path, session_id, agent_id):
    """Places to read the sidecar, in order: the session directory of a parent's transcript, beside
    a transcript that is the agent's own, then the session under the config directory. The agent id
    is one path segment (is_path_segment)."""
    filename = "agent-%s.meta.json" % agent_id
    paths = []
    if isinstance(transcript_path, str) and transcript_path:
        paths += find_session_sidecars(glob.escape(transcript_path.removesuffix(".jsonl")), filename)
        paths.append(os.path.join(os.path.dirname(transcript_path), filename))
    if is_path_segment(session_id):
        base = os.path.join(glob.escape(get_config_dir()), "projects", "*", glob.escape(session_id))
        paths += find_session_sidecars(base, filename)
    return paths


def find_sidecar_type(transcript_path, session_id, agent_id):
    """(candidate type, own name, reason) from the first of the spawn's sidecar places that names
    one; a place without a file never hides the reason of a file that was there."""
    if not is_path_segment(agent_id):
        return "", "", "unsafe_id"
    own, reason = "", "enoent"
    for path in _get_sidecar_paths(transcript_path, session_id, agent_id):
        candidate, found_own, found_reason = read_sidecar(path)
        own = own or found_own
        if candidate:
            return candidate, own, ""
        if found_reason != "enoent":
            reason = found_reason
    return "", own, reason


def _is_teammate_meta(meta):
    return meta.get("taskKind") == TEAMMATE_TASK_KIND


def get_teammate_sidecar(path):
    """The JSON object of the sidecar at `path` when it is a named teammate's, else None; an
    unreadable, oversized or undecodable sidecar is None too."""
    meta, _reason = _read_sidecar_meta(path)
    return meta if meta is not None and _is_teammate_meta(meta) else None


def is_teammate(transcript_path, session_id, agent_id):
    """True when the spawn's sidecar, the first one that reads as a JSON object, names the teammate
    task kind: a named teammate, which goes idle at the end of a turn and can be woken by a message.
    No readable sidecar, or any other task kind, is False."""
    if not is_path_segment(agent_id):
        return False
    for path in _get_sidecar_paths(transcript_path, session_id, agent_id):
        meta, _reason = _read_sidecar_meta(path)
        if meta is not None:
            return _is_teammate_meta(meta)
    return False


def _resolve_in(agents, envelope_type, agent_id, session_id, transcript_path):
    envelope_type = envelope_type if isinstance(envelope_type, str) else ""
    name = get_one_line(envelope_type)
    if envelope_type and (agents is None or envelope_type in agents):
        reason = "" if agents is not None else "registry_unreadable"
        return Resolution(envelope_type, "envelope", agents is not None, reason, name, "")
    if not agent_id or (not transcript_path and not session_id):
        return Resolution("", "", False, "hook_field_missing", name, "")
    candidate, own, reason = find_sidecar_type(transcript_path, session_id, agent_id)
    name = name or get_one_line(own)
    if not candidate:
        return Resolution("", "", False, reason, name, "")
    if agents is not None and candidate not in agents:
        return Resolution("", "", False, "unregistered", name, get_one_line(candidate))
    if not TYPE_RE.match(candidate):
        return Resolution("", "", False, "unsafe_type", name, get_one_line(candidate))
    return Resolution(candidate, "sidecar", agents is not None, "", name, "")


def resolve(envelope_type, agent_id, session_id, transcript_path, registry_path=None):
    """The spawn's registered type by the rule in the module text."""
    agents = get_registry_agents(registry_path)
    return _resolve_in(agents, envelope_type, agent_id, session_id, transcript_path)


def _get_ga_paths():
    """hooks/ga_paths.py, loaded by path: -I keeps this file's directory off sys.path."""
    ga_paths_file = os.path.join(os.path.dirname(os.path.realpath(__file__)), os.pardir, "ga_paths.py")
    spec = importlib.util.spec_from_file_location("ga_paths", ga_paths_file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _read_record(path):
    """(type, reason) of a decision record, or None when there is none to follow."""
    try:
        with open(path, "rb") as handle:
            raw = handle.read(RECORD_MAX_BYTES + 1)
    except OSError:
        return None
    fields = raw.decode("utf-8", "replace").split("\n", 1)[0].split("\t")
    if len(raw) > RECORD_MAX_BYTES or len(fields) != 2:
        return "", "record_malformed"
    bound, reason = fields
    if bound == UNKNOWN_TYPE and REASON_RE.match(reason):
        return "", reason
    if TYPE_RE.match(bound) and not reason:
        return bound, ""
    return "", "record_malformed"


def _write_record_once(path, bound, reason):
    """True when this call created the record, False when another one already had."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    draft = "%s.%d.tmp" % (path, os.getpid())
    try:
        with open(draft, "w", encoding="utf-8") as handle:
            handle.write("%s\t%s\n" % (bound or UNKNOWN_TYPE, reason))
        os.link(draft, path)
    except FileExistsError:
        return False
    finally:
        try:
            os.unlink(draft)
        except OSError:
            pass
    return True


def bind_at_start(envelope_type, agent_id, session_id, transcript_path, registry_path=None):
    """The type a start hook delivers under: a registry-listed envelope type, else the one
    decision all start hooks of this spawn share. An unresolved spawn has an empty agent_type."""
    agents = get_registry_agents(registry_path)
    first = _resolve_in(agents, envelope_type, "", "", "")
    if first.source == "envelope":
        return first
    name = first.name
    if agents is None:
        return Resolution("", "", False, "registry_unreadable", name, "")
    if not isinstance(agent_id, str) or not RECORD_KEY_RE.match(agent_id):
        return Resolution("", "", False, "unsafe_id", name, "")
    try:
        record = str(_get_ga_paths().get_data_root() / RECORD_DIR_NAME / (agent_id + RECORD_SUFFIX))
        followed = _read_record(record)
        if followed is None:
            found = _resolve_in(agents, envelope_type, agent_id, session_id, transcript_path)
            bound, reason = found.agent_type, found.reason
            if _write_record_once(record, bound, reason):
                return found
            followed = _read_record(record) or ("", "record_unreadable")
    except Exception:  # no shared decision can be kept: nothing read here is used
        return Resolution("", "", False, "record_unwritable", name, "")
    bound, reason = followed
    if bound and bound not in agents:
        return Resolution("", "", False, "unregistered", name, bound)
    return Resolution(bound, "record" if bound else "", bool(bound), reason, name, "")


def append_start_line(found, agent_id):
    """One line per spawn whose envelope type the registry does not list; every failure is swallowed."""
    if found.source == "envelope":
        return
    try:
        path = str(_get_ga_paths().get_log_root() / LOG_NAME)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if os.path.exists(path) and os.path.getsize(path) > LOG_MAX_BYTES:
            os.remove(path)
        key = agent_id if RECORD_KEY_RE.match(agent_id or "") else "unknown"
        if found.agent_type:
            detail = "RESOLVED agent_id=%s type=%s source=%s" % (key, found.agent_type, found.source)
        else:
            detail = "UNRESOLVED agent_id=%s reason=%s" % (key, found.reason or "unknown")
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with open(path, "a", encoding="utf-8") as handle:
            # name= is last: it is the one field a spawn's caller words.
            handle.write("%s [spawn-type] %s name=%s\n" % (stamp, detail, found.name or "unknown"))
    except Exception:
        return


USAGE = "usage: spawn_type.py [--bind] [--log] (--envelope | -- TYPE AGENT_ID SESSION_ID TRANSCRIPT_PATH)\n"


def main(argv):
    """Prints four lines: verdict (registered, unverified or unresolved), type, name, reason."""
    split = argv.index("--") if "--" in argv else len(argv)
    flags, values = argv[:split], argv[split + 1 :]
    if any(flag not in ("--bind", "--log", "--envelope") for flag in flags):
        sys.stderr.write(USAGE)
        return 2
    if "--envelope" in flags and not values:
        values = list(get_envelope_values(sys.stdin.read()))
    if len(values) != 4:
        sys.stderr.write(USAGE)
        return 2
    found = bind_at_start(*values) if "--bind" in flags else resolve(*values)
    if "--log" in flags:
        append_start_line(found, values[1])
    verdict = "registered" if found.verified else ("unverified" if found.agent_type else "unresolved")
    # Only a plain name is printed as the type: a line of this output is one value.
    printed = found.agent_type if TYPE_RE.match(found.agent_type) else ""
    sys.stdout.write("%s\n%s\n%s\n%s\n" % (verdict, printed, found.name, found.reason))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
