#!/usr/bin/env python3
"""spawn_type.py — the registered agent type of a spawn, derived in one place.

A plain spawn reports its registered type as the envelope's agent type. A spawn started as a named
teammate reports the teammate's name there, and the host keeps the registered type in the spawn's
sidecar file (agent-<agent_id>.meta.json → customAgentType). A hook that needs the type asks here.

The rule (resolve): the envelope type when the registry lists it; otherwise the sidecar's
customAgentType, else its agentType unless that is a teammate's own name, and only when the
registry lists that value. A name the registry does not list is never matched to an entry by
trimming or rewriting it. An unreadable registry checks nothing: the envelope type is passed on as
it is, and a sidecar value is marked unverified.

A teammate's name can equal a registered type. The host spells the name in the teammate's agent id
(is_named_start), so for such a spawn the recorded type is asked first and wins, and a record that
gives no listed type leaves the spawn without one. Only while nothing is recorded does a listed
name stand as the type.

The host writes the sidecar after the start hooks have ended, so at a first start the type comes
from the Agent call: a hook on that call hands its envelope to create_call_record, which keeps the
type under the session, the teammate's name and the call. The start takes it when all open calls of
that name in that session agree, and uses one of them up.

The start hooks of one spawn run side by side, so two of them can read these files differently. The
first one to decide (bind_at_start) writes the decision beside the spawn's tool-use counter and the
others follow it; a type is taken from any record only when the registry lists it. A start without
a type goes by its envelope name, or by `unknown` when the registry lists that name (get_stand_in).
The injector slot records one UNRESOLVED line for it, and one UNCONFIRMED line for a start whose name
stands as the type; a later start of the same spawn decides again.

The same sidecar says whether a spawn is a named teammate: its taskKind. is_teammate asks by the
spawn's ids, get_teammate_sidecar by a sidecar path the caller already knows.

Stdlib only. Started as `python3 -I -S spawn_type.py [--bind] [--log] -- TYPE ID SESSION TRANSCRIPT`,
or with `--envelope` in place of the four values to read them from a hook envelope on stdin, or as
`spawn_type.py --record-call` with the envelope of an Agent call on stdin; also loaded as a module.
"""

import collections
import fcntl
import glob
import hashlib
import importlib.util
import json
import os
import re
import sys
import time

# agent_type: the type to use, empty when none is known. source: envelope, sidecar, call or record.
# verified: the registry was read and lists agent_type. reason: why no type is known, or why a
# teammate's listed name stands as its type.
# name: the spawn's own name (envelope type, else the sidecar's agentType), one line.
# discarded: a recorded value the registry does not list.
Resolution = collections.namedtuple(
    "Resolution", "agent_type source verified reason name discarded"
)

SIDECAR_MAX_BYTES = 65536
RECORD_MAX_BYTES = 512
RECORD_SUFFIX = ".type"
CALL_SUFFIX = ".call"
RECORD_DIR_NAME = "agent-tool-budget"
# A start follows its Agent call within seconds (measured: 12 at most), so an older open call is one
# that never started an agent.
CALL_MAX_AGE_S = 600
# How long a decision without a type holds. The start hooks of one spawn end well within it.
# ponytail: a teammate woken sooner than this after such a start keeps that answer until its next
# start; a start id in the hook envelope would tell the two apart.
MISS_HOLD_S = 60
# Reasons that say a teammate's name is not its type; any other says only that nothing was read.
NAME_ONLY_REASONS = ("unregistered", "unsafe_type", "untyped", "call_ambiguous")
LOG_NAME = "spawn-type.diag.log"
LOG_MAX_BYTES = 1048576
NAME_MAX_CHARS = 200
# A type taken from any record: a plain name, so it is one path segment wherever a caller puts it.
TYPE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}\Z")
# An agent or call id a record is keyed by: the id itself, never a reduced form of it.
RECORD_KEY_RE = re.compile(r"[A-Za-z0-9_-]{1,200}\Z")
REASON_RE = re.compile(r"[a-z_]{1,40}\Z")
UNKNOWN_TYPE = "-"
UNKNOWN_AGENT = "unknown"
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


def _get_envelope(text):
    """The JSON object of a hook envelope; an envelope that is not one reads as an empty object."""
    try:
        data = json.loads(text)
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def get_envelope_values(text):
    """(agent type, agent id, session id, transcript path) of a hook envelope; a value that is not
    a string, or an envelope that is not one JSON object, reads as empty."""
    data = _get_envelope(text)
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
        if own and _is_teammate_meta(meta) and meta.get("name") == own:  # agentType holds the name
            return "", own, "untyped"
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


def is_named_start(envelope_type, agent_id):
    """True when the agent id spells the envelope type, which is then a teammate's name: the host
    makes a teammate's id a<name>-<hex> and any other id without a name."""
    if not isinstance(envelope_type, str) or not envelope_type or not isinstance(agent_id, str):
        return False
    return re.fullmatch("a%s-[0-9a-f]+" % re.escape(envelope_type), agent_id) is not None


def _get_untyped(agents, envelope_type, name, reason):
    """The answer when no type was found: none, or a teammate's registry-listed name while nothing
    says that it is only a name."""
    if agents and envelope_type in agents and reason not in NAME_ONLY_REASONS:
        return Resolution(envelope_type, "envelope", True, reason, name, "")
    return Resolution("", "", False, reason, name, "")


def _get_checked(agents, candidate, source, name):
    """The answer for a recorded type, used only when the registry lists it."""
    if agents is not None and candidate not in agents:
        return Resolution("", "", False, "unregistered", name, get_one_line(candidate))
    if not TYPE_RE.match(candidate):
        return Resolution("", "", False, "unsafe_type", name, get_one_line(candidate))
    return Resolution(candidate, source, agents is not None, "", name, "")


def _resolve_in(agents, envelope_type, agent_id, session_id, transcript_path):
    envelope_type = envelope_type if isinstance(envelope_type, str) else ""
    name = get_one_line(envelope_type)
    if envelope_type and agents is None:
        return Resolution(envelope_type, "envelope", False, "registry_unreadable", name, "")
    if envelope_type and envelope_type in agents and not is_named_start(envelope_type, agent_id):
        return Resolution(envelope_type, "envelope", True, "", name, "")
    if not agent_id or (not transcript_path and not session_id):
        return _get_untyped(agents, envelope_type, name, "hook_field_missing")
    candidate, own, reason = find_sidecar_type(transcript_path, session_id, agent_id)
    name = name or get_one_line(own)
    if not candidate:
        return _get_untyped(agents, envelope_type, name, reason)
    return _get_checked(agents, candidate, "sidecar", name)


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


def _put_record(path, bound, reason, put):
    """Writes the record whole beside its place, then puts it there with `put` (os.link, which fails
    on an existing record, or os.replace)."""
    draft = "%s.%d.tmp" % (path, os.getpid())
    try:
        with open(draft, "w", encoding="utf-8") as handle:
            handle.write("%s\t%s\n" % (bound or UNKNOWN_TYPE, reason))
        put(draft, path)
    finally:
        try:
            os.unlink(draft)
        except OSError:
            pass


def _write_record_once(path, bound, reason):
    """True when this call created the record, False when another one already had."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    try:
        _put_record(path, bound, reason, os.link)
    except FileExistsError:
        return False
    return True


def _get_record_dir():
    return str(_get_ga_paths().get_data_root() / RECORD_DIR_NAME)


def _get_call_prefix(session_id, name):
    """The path every call record of one teammate name in one session starts with."""
    key = hashlib.sha256(json.dumps([session_id, name]).encode("ascii")).hexdigest()
    return os.path.join(_get_record_dir(), "call-%s-" % key[:32])


def create_call_record(envelope_text):
    """Keeps the type one Agent call asks for, for the start of the teammate the call names. True
    when a record was written; a call that names no teammate leaves none."""
    data = _get_envelope(envelope_text)
    if data.get("tool_name") != "Agent" or data.get("hook_event_name") != "PreToolUse":
        return False
    call, session_id, call_id = data.get("tool_input"), data.get("session_id"), data.get("tool_use_id")
    name = call.get("name") if isinstance(call, dict) else None
    if not all(isinstance(value, str) and value for value in (name, session_id)):
        return False
    if not isinstance(call_id, str) or not RECORD_KEY_RE.match(call_id):
        call_id = "%d-%d" % (time.time_ns(), os.getpid())
    asked, reason = call.get("subagent_type"), ""
    if not isinstance(asked, str) or not asked:
        asked, reason = "", "untyped"
    elif not TYPE_RE.match(asked):
        asked, reason = "", "unsafe_type"
    return _write_record_once(_get_call_prefix(session_id, name) + call_id + CALL_SUFFIX, asked, reason)


def _find_open_calls(session_id, name):
    """The records of calls that may have led to a start of `name` in this session, oldest first."""
    calls = []
    for path in glob.glob(glob.escape(_get_call_prefix(session_id, name)) + "*" + CALL_SUFFIX):
        try:
            written = os.path.getmtime(path)
        except OSError:
            continue
        if abs(time.time() - written) <= CALL_MAX_AGE_S:
            calls.append((written, path))
    return [path for _, path in sorted(calls)]


def _use_up_call(calls):
    """Takes the oldest of the open calls away; one that is gone went to a start beside this one."""
    for path in calls:
        try:
            os.unlink(path)
        except OSError:
            continue
        return


def _decide(agents, envelope_type, agent_id, session_id, transcript_path):
    """(the answer of this start, the open calls it rests on): the sidecar's type, else the one type
    all open calls of the teammate's name ask for."""
    found = _resolve_in(agents, envelope_type, agent_id, session_id, transcript_path)
    if found.source == "sidecar" or found.reason in NAME_ONLY_REASONS or not is_named_start(envelope_type, agent_id):
        return found, []
    calls = _find_open_calls(session_id, envelope_type)
    asked = {_read_record(path) for path in calls} - {None}
    if not asked:
        return found, []
    if len(asked) > 1:
        return _get_untyped(agents, envelope_type, found.name, "call_ambiguous"), []
    bound, reason = asked.pop()
    if not bound:
        return _get_untyped(agents, envelope_type, found.name, reason), calls
    return _get_checked(agents, bound, "call", found.name), calls


def _is_past_miss(path):
    """True when the record is a decision without a type that an earlier start left."""
    followed = _read_record(path)
    return followed is not None and not followed[0] and abs(time.time() - os.path.getmtime(path)) > MISS_HOLD_S


def _take_decision(record, facts):
    """The answer this call decided and recorded for the start hooks beside it, or None when theirs
    stands. A decision without a type from an earlier start is replaced under a lock on that record."""
    if not os.path.exists(record):
        found, calls = _decide(*facts)
        if not _write_record_once(record, *_get_record_fields(found)):
            return None
    elif _is_past_miss(record):
        with open(record, "rb") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            if not _is_past_miss(record):  # replaced while this call waited
                return None
            found, calls = _decide(*facts)
            _put_record(record, *_get_record_fields(found), os.replace)
    else:
        return None
    _use_up_call(calls)
    return found


def _get_record_fields(found):
    """(type, reason) as a decision record keeps them. A name that stands as the type is kept as a
    miss, so a later start asks for the recorded type again."""
    return ("" if found.source == "envelope" else found.agent_type), found.reason


def bind_at_start(envelope_type, agent_id, session_id, transcript_path, registry_path=None):
    """The type a start hook delivers under: a plain spawn's registry-listed envelope type, else the
    one decision all start hooks of this spawn share. An unresolved spawn has an empty agent_type."""
    agents = get_registry_agents(registry_path)
    if agents is None or not is_named_start(envelope_type, agent_id):
        first = _resolve_in(agents, envelope_type, "", "", "")
        if first.source == "envelope":
            return first
    name = get_one_line(envelope_type)
    if agents is None:
        return Resolution("", "", False, "registry_unreadable", name, "")
    if not isinstance(agent_id, str) or not RECORD_KEY_RE.match(agent_id):
        return Resolution("", "", False, "unsafe_id", name, "")
    try:
        record = os.path.join(_get_record_dir(), agent_id + RECORD_SUFFIX)
        found = _take_decision(record, (agents, envelope_type, agent_id, session_id, transcript_path))
        if found is not None:
            return found
        bound, reason = _read_record(record) or ("", "record_unreadable")
    except Exception:  # no shared decision can be kept: nothing read here is used
        return _get_untyped(agents, envelope_type, name, "record_unwritable")
    if not bound:
        return _get_untyped(agents, envelope_type, name, reason)
    return _get_checked(agents, bound, "record", name)


def get_stand_in(name, registry_path=None):
    """What a spawn without a known type goes by in place of its name: UNKNOWN_AGENT when the registry
    lists the name, which every lookup would take as the spawn's type; else empty, the name is used."""
    return UNKNOWN_AGENT if name in (get_registry_agents(registry_path) or {}) else ""


def append_start_line(found, agent_id):
    """One line per spawn whose envelope type is not its type beyond doubt; every failure is swallowed."""
    if found.source == "envelope" and not found.reason:
        return
    try:
        path = str(_get_ga_paths().get_log_root() / LOG_NAME)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if os.path.exists(path) and os.path.getsize(path) > LOG_MAX_BYTES:
            os.remove(path)
        key = agent_id if RECORD_KEY_RE.match(agent_id or "") else "unknown"
        if found.source == "envelope":
            detail = "UNCONFIRMED agent_id=%s reason=%s" % (key, found.reason)
        elif found.agent_type:
            detail = "RESOLVED agent_id=%s type=%s source=%s" % (key, found.agent_type, found.source)
        else:
            detail = "UNRESOLVED agent_id=%s reason=%s" % (key, found.reason or "unknown")
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with open(path, "a", encoding="utf-8") as handle:
            # name= is last: it is the one field a spawn's caller words.
            handle.write("%s [spawn-type] %s name=%s\n" % (stamp, detail, found.name or "unknown"))
    except Exception:
        return


USAGE = (
    "usage: spawn_type.py [--bind] [--log] (--envelope | -- TYPE AGENT_ID SESSION_ID TRANSCRIPT_PATH)\n"
    "       spawn_type.py --record-call\n"
)


def record_call(envelope_text):
    """Exit status of --record-call: 0 with nothing printed, 1 when the record could not be written."""
    try:
        create_call_record(envelope_text)
    except Exception as exc:
        sys.stderr.write("[spawn-type] the agent type of this Agent call was not recorded: %s\n" % exc)
        return 1
    return 0


def main(argv):
    """Prints four lines: verdict (registered, unverified or unresolved), type, name, reason. The type
    line of an unresolved spawn holds its stand-in (get_stand_in)."""
    if argv == ["--record-call"]:
        return record_call(sys.stdin.read())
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
    shown = found.agent_type or get_stand_in(found.name)
    # Only a plain name is printed as the type: a line of this output is one value.
    printed = shown if TYPE_RE.match(shown) else ""
    sys.stdout.write("%s\n%s\n%s\n%s\n" % (verdict, printed, found.name, found.reason))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
