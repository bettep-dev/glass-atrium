#!/usr/bin/env python3
"""lib/spawn_type.py — the one derivation of a spawn's registered agent type.

    python3 -m unittest discover -s hooks/test -p 'test_spawn_type.py' -v
"""

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock
from pathlib import Path

LIB = Path(__file__).resolve().parent.parent / "lib"
sys.path.insert(0, str(LIB))
import cut_teammates  # noqa: E402
import spawn_type  # noqa: E402

REGISTERED = "glass-atrium-dev-shell"
OTHER = "glass-atrium-qa-code-reviewer"
TEAMMATE = "seat-one"
AGENT_ID = "a1b2c3d4e5f60718"
SESSION = "sess-0001"


class SpawnTypeCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / "home"
        self.data = Path(tmp.name) / "ga"
        self.subagents = self.home / ".claude" / "projects" / "proj" / SESSION / "subagents"
        self.subagents.mkdir(parents=True)
        self.registry = Path(tmp.name) / "agent-registry.json"
        self.write_registry({REGISTERED: {}, OTHER: {}})
        env = unittest.mock.patch.dict(
            os.environ, {"HOME": str(self.home), "GA_DATA_ROOT": str(self.data)}
        )
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("CLAUDE_CONFIG_DIR", None)

    def write_registry(self, agents):
        self.registry.write_text(json.dumps({"agents": agents}), encoding="utf-8")

    def write_sidecar(self, meta, agent_id=AGENT_ID, raw=None, folder=None):
        path = (folder or self.subagents) / ("agent-%s.meta.json" % agent_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(raw if raw is not None else json.dumps(meta), encoding="utf-8")
        return path

    def resolve(self, envelope=TEAMMATE, agent_id=AGENT_ID, session=SESSION, transcript=""):
        return spawn_type.resolve(envelope, agent_id, session, transcript, str(self.registry))

    def bind(self, envelope=TEAMMATE, agent_id=AGENT_ID, session=SESSION):
        return spawn_type.bind_at_start(envelope, agent_id, session, "", str(self.registry))

    def record(self, agent_id=AGENT_ID):
        return self.data / "data" / "agent-tool-budget" / (agent_id + ".type")

    def set_age(self, path, seconds):
        then = time.time() - seconds
        os.utime(path, (then, then))

    def get_call_text(self, name=TEAMMATE, asked=OTHER, session=SESSION, call_id="toolu_01", **changes):
        """The envelope a hook gets before an Agent call; None leaves a field out."""
        call = {"description": "d", "prompt": "p", "name": name, "subagent_type": asked}
        envelope = {
            "hook_event_name": "PreToolUse",
            "tool_name": "Agent",
            "session_id": session,
            "tool_use_id": call_id,
            "tool_input": {key: value for key, value in call.items() if value is not None},
        }
        return json.dumps({**envelope, **changes})

    def call_agent(self, *args, **changes):
        return spawn_type.create_call_record(self.get_call_text(*args, **changes))

    def get_call_files(self):
        return sorted((self.data / "data" / "agent-tool-budget").glob("*.call"))


class ResolveTest(SpawnTypeCase):
    def write_profile_sidecar(self, name, *layout, raw=None):
        """A sidecar in a session of a config directory other than ~/.claude; returns that directory
        and the path of the session's transcript."""
        profile = self.home / ("%s [x]" % name)
        session = profile / "projects" / "proj" / SESSION
        meta = {"agentType": TEAMMATE, "customAgentType": OTHER}
        self.write_sidecar(meta, raw=raw, folder=session.joinpath("subagents", *layout))
        return profile, "%s.jsonl" % session

    def test_registered_envelope_type_is_used_without_a_sidecar_read(self):
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
        found = self.resolve(envelope=REGISTERED)
        self.assertEqual((found.agent_type, found.source, found.verified), (REGISTERED, "envelope", True))

    def test_teammate_name_resolves_to_the_registered_type_of_its_sidecar(self):
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
        found = self.resolve()
        self.assertEqual((found.agent_type, found.source, found.verified), (OTHER, "sidecar", True))
        self.assertEqual(found.name, TEAMMATE)

    def test_null_custom_type_falls_to_the_sidecar_agent_type(self):
        self.write_sidecar({"agentType": REGISTERED, "customAgentType": None})
        self.assertEqual(self.resolve(envelope="").agent_type, REGISTERED)

    def test_sidecar_beside_the_transcript_path_is_read_first(self):
        other_dir = self.home / "elsewhere"
        other_dir.mkdir()
        (other_dir / ("agent-%s.meta.json" % AGENT_ID)).write_text(
            json.dumps({"customAgentType": OTHER}), encoding="utf-8"
        )
        found = self.resolve(session="", transcript=str(other_dir / "agent.jsonl"))
        self.assertEqual(found.agent_type, OTHER)

    def test_parent_transcript_path_leads_to_the_sidecar_under_any_config_directory(self):
        for name, layout in (("flat", ()), ("workflow", ("workflows", "wf_01"))):
            with self.subTest(layout=name):
                _, parent = self.write_profile_sidecar(name, *layout)
                self.assertEqual(self.resolve(transcript=parent).agent_type, OTHER)

    def test_unreadable_sidecar_of_the_parent_session_keeps_its_reason(self):
        _, parent = self.write_profile_sidecar("flat", raw="{not json")
        self.assertEqual(self.resolve(transcript=parent).reason, "parse_error")

    def test_session_search_starts_at_the_absolute_config_directory_else_at_the_home_one(self):
        profile, _ = self.write_profile_sidecar("profile")
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": REGISTERED})
        rows = [(str(profile), OTHER), ("profile [x]", REGISTERED), ("", REGISTERED)]
        for value, expected in rows:
            with self.subTest(config_dir=value):
                with unittest.mock.patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": value}):
                    self.assertEqual(self.resolve().agent_type, expected)

    def test_unknown_type_in_the_sidecar_is_not_used(self):
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": "not-in-the-registry"})
        found = self.resolve()
        self.assertEqual((found.agent_type, found.reason), ("", "unregistered"))
        self.assertEqual(found.discarded, "not-in-the-registry")

    def test_teammate_name_is_never_reduced_to_a_registry_key(self):
        # Trimmed of its extra characters each of these names would spell a registry key.
        for name in ("../" + REGISTERED, REGISTERED + " ", REGISTERED.upper(), REGISTERED + "/x"):
            with self.subTest(name=name):
                self.assertEqual(self.resolve(envelope=name).agent_type, "")
                self.write_sidecar({"agentType": name, "customAgentType": name})
                self.assertEqual(self.resolve(envelope=name).agent_type, "")

    def test_type_with_path_characters_is_refused_even_when_the_registry_lists_it(self):
        for name in ("../../etc/passwd", "a/b", ".hidden", "x y", "-rf"):
            with self.subTest(name=name):
                self.write_registry({REGISTERED: {}, name: {}})
                self.write_sidecar({"agentType": TEAMMATE, "customAgentType": name})
                found = self.resolve()
                self.assertEqual((found.agent_type, found.reason), ("", "unsafe_type"))

    def test_missing_and_malformed_sidecars_give_a_reason_and_no_type(self):
        self.assertEqual(self.resolve().reason, "enoent")
        rows = [
            ("{not json", "parse_error"),
            ("[1, 2]", "parse_error"),
            ('{"description": "no type keys"}', "missing_field"),
            ('{"customAgentType": 7, "agentType": ["x"]}', "missing_field"),
            ('{"pad": "%s"}' % ("x" * spawn_type.SIDECAR_MAX_BYTES), "oversize"),
        ]
        for raw, reason in rows:
            with self.subTest(reason=reason, raw=raw[:20]):
                self.write_sidecar(None, raw=raw)
                found = self.resolve()
                self.assertEqual((found.agent_type, found.reason), ("", reason))

    def test_ids_cannot_select_a_sidecar_outside_the_session_directories(self):
        outside = self.home / ".claude" / "projects" / "agent-x.meta.json"
        outside.write_text(json.dumps({"customAgentType": OTHER}), encoding="utf-8")
        self.write_sidecar({"customAgentType": OTHER})
        rows = [
            ("../../../x", SESSION, "unsafe_id"),
            ("*", SESSION, "enoent"),
            (AGENT_ID, "../" + SESSION, "enoent"),
            (AGENT_ID, "*", "enoent"),
            (AGENT_ID, "sess-000?", "enoent"),
        ]
        for agent_id, session, reason in rows:
            with self.subTest(agent_id=agent_id, session=session):
                found = self.resolve(agent_id=agent_id, session=session)
                self.assertEqual((found.agent_type, found.reason), ("", reason))

    def test_unreadable_registry_passes_the_envelope_on_and_verifies_nothing(self):
        self.registry.write_text("{not json", encoding="utf-8")
        found = self.resolve()
        self.assertEqual((found.agent_type, found.source, found.verified), (TEAMMATE, "envelope", False))
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
        found = self.resolve(envelope="")
        self.assertEqual((found.agent_type, found.source, found.verified), (OTHER, "sidecar", False))


class IsTeammateTest(SpawnTypeCase):
    def is_teammate(self, agent_id=AGENT_ID, session=SESSION, transcript=""):
        return spawn_type.is_teammate(transcript, session, agent_id)

    def test_only_the_teammate_task_kind_of_the_sidecar_is_a_teammate(self):
        self.assertFalse(self.is_teammate(), "no sidecar")
        rows = [
            ({"agentType": TEAMMATE, "taskKind": "in_process_teammate"}, True),
            ({"agentType": TEAMMATE, "customAgentType": OTHER, "taskKind": "in_process_teammate"}, True),
            ({"agentType": REGISTERED, "customAgentType": None, "taskKind": "subagent"}, False),
            ({"agentType": TEAMMATE, "customAgentType": OTHER}, False),
            ({"agentType": TEAMMATE, "taskKind": ["in_process_teammate"]}, False),
            ({"agentType": TEAMMATE, "taskKind": "IN_PROCESS_TEAMMATE "}, False),
        ]
        for meta, expected in rows:
            with self.subTest(meta=meta):
                self.write_sidecar(meta)
                self.assertIs(self.is_teammate(), expected)

    def test_an_unreadable_sidecar_or_an_id_outside_the_session_is_no_teammate(self):
        self.write_sidecar(None, raw="{not json")
        self.assertFalse(self.is_teammate())
        self.write_sidecar({"taskKind": "in_process_teammate"})
        for agent_id, session in (("../../../x", SESSION), ("*", SESSION), (AGENT_ID, "*")):
            with self.subTest(agent_id=agent_id, session=session):
                self.assertFalse(self.is_teammate(agent_id=agent_id, session=session))

    def test_the_sidecar_beside_the_transcript_path_is_read_first(self):
        self.write_sidecar({"taskKind": "subagent"})
        other_dir = self.home / "elsewhere"
        other_dir.mkdir()
        (other_dir / ("agent-%s.meta.json" % AGENT_ID)).write_text(
            json.dumps({"taskKind": "in_process_teammate"}), encoding="utf-8"
        )
        self.assertTrue(self.is_teammate(transcript=str(other_dir / "agent.jsonl")))

    def find_cut_names(self):
        """The names the resume listing gives this session, its one transcript ending on an open call."""
        call = {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "toolu_1"}]}}
        transcript = self.subagents / ("agent-%s.jsonl" % AGENT_ID)
        transcript.write_text(json.dumps(call) + "\n", encoding="utf-8")
        session = str(self.subagents.parent) + ".jsonl"
        return cut_teammates.find_cut_teammates({"source": "resume", "transcript_path": session})[0]

    def test_the_resume_listing_names_exactly_the_spawns_that_are_teammates(self):
        teammate = b'{"taskKind": "in_process_teammate", "name": "seat-one"}'
        padding = b" " * spawn_type.SIDECAR_MAX_BYTES
        rows = [
            ("teammate", teammate, "in_process_teammate", True),
            ("one-shot subagent", b'{"taskKind": "subagent", "name": "seat-one"}', "in_process_teammate", False),
            ("invalid UTF-8 in a value", teammate.replace(b"one", b"\xff"), "in_process_teammate", False),
            ("over the size bound", teammate + padding, "in_process_teammate", False),
            ("task kind the host renamed", teammate.replace(b"in_process", b"local"), "local_teammate", True),
        ]
        sidecar = self.write_sidecar({})
        for label, raw, kind, expected in rows:
            with self.subTest(label), unittest.mock.patch.object(spawn_type, "TEAMMATE_TASK_KIND", kind):
                sidecar.write_bytes(raw)
                self.assertIs(self.is_teammate(), expected)
                self.assertEqual(self.find_cut_names(), [TEAMMATE] if expected else [])


class BindAtStartTest(SpawnTypeCase):
    def test_registered_envelope_type_writes_no_record(self):
        found = self.bind(envelope=REGISTERED)
        self.assertEqual((found.agent_type, found.source), (REGISTERED, "envelope"))
        self.assertFalse(self.record().exists())

    def test_sidecar_type_is_bound_and_later_start_hooks_follow_the_record(self):
        sidecar = self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
        self.assertEqual(self.bind().agent_type, OTHER)
        sidecar.unlink()
        found = self.bind()
        self.assertEqual((found.agent_type, found.source, found.verified), (OTHER, "record", True))

    def test_a_miss_holds_for_the_hooks_of_its_start_and_a_later_start_decides_again(self):
        self.assertEqual(self.bind().reason, "enoent")
        sidecar = self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
        beside = self.bind()
        self.assertEqual((beside.agent_type, beside.reason), ("", "enoent"), "same start")
        self.set_age(self.record(), spawn_type.MISS_HOLD_S + 1)
        later = self.bind()
        self.assertEqual((later.agent_type, later.source), (OTHER, "sidecar"), "later start")
        sidecar.unlink()
        self.assertEqual(self.bind().agent_type, OTHER, "beside the later start")

    def test_a_later_start_hook_that_waited_follows_the_decision_made_meanwhile(self):
        self.bind()
        self.set_age(self.record(), spawn_type.MISS_HOLD_S + 1)
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})

        def write_rival_while_waiting(_handle, _operation):
            rival = self.record().with_name("rival")
            rival.write_text(REGISTERED + "\t\n", encoding="utf-8")
            rival.replace(self.record())

        with unittest.mock.patch.object(spawn_type.fcntl, "flock", write_rival_while_waiting):
            found = self.bind()
        self.assertEqual((found.agent_type, found.source), (REGISTERED, "record"))

    def test_a_start_hook_that_finds_a_rival_record_at_its_write_follows_that_record(self):
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
        write_once = spawn_type._write_record_once

        def write_after_rival(path, bound, reason):
            write_once(path, REGISTERED, "")
            return write_once(path, bound, reason)

        with unittest.mock.patch.object(spawn_type, "_write_record_once", write_after_rival):
            found = self.bind()
        self.assertEqual((found.agent_type, found.source, found.verified), (REGISTERED, "record", True))

    def test_a_record_naming_an_unregistered_or_unsafe_type_is_not_followed(self):
        self.record().parent.mkdir(parents=True)
        for raw in ("not-in-the-registry\t\n", "../x\t\n", REGISTERED + "\n", "", "x" * 600):
            with self.subTest(raw=raw[:24]):
                self.record().write_text(raw, encoding="utf-8")
                self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
                self.assertEqual(self.bind().agent_type, "")

    def test_no_type_is_bound_without_a_readable_registry_or_a_plain_agent_id(self):
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER}, agent_id="a.b")
        self.assertEqual(self.bind(agent_id="a.b").reason, "unsafe_id")
        self.assertFalse(self.record("ab").exists())
        self.registry.unlink()
        self.assertEqual(self.bind(envelope="").reason, "registry_unreadable")
        found = self.bind()
        self.assertEqual((found.agent_type, found.source, found.verified), (TEAMMATE, "envelope", False))

    def test_an_unwritable_record_directory_binds_nothing(self):
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
        (self.data / "data").mkdir(parents=True)
        (self.data / "data" / "agent-tool-budget").write_text("a file, not a directory")
        found = self.bind()
        self.assertEqual((found.agent_type, found.reason), ("", "record_unwritable"))


def get_named_id(name, tail="1f2e3d4c5b6a7980"):
    """The agent id the host gives a teammate started under `name`."""
    return "a%s-%s" % (name, tail)


class NamedStartTest(SpawnTypeCase):
    """Starts of named teammates in the host's order: the Agent call, the start hooks, the sidecar."""

    def start(self, name=TEAMMATE, tail="1f2e3d4c5b6a7980", session=SESSION):
        return self.bind(envelope=name, agent_id=get_named_id(name, tail), session=session)

    def test_every_hook_of_a_first_start_gets_the_type_of_its_call_before_the_sidecar_exists(self):
        self.call_agent()
        first = self.start()
        self.assertEqual((first.agent_type, first.source, first.verified), (OTHER, "call", True))
        self.assertEqual(first.name, TEAMMATE)
        beside = self.start()
        self.assertEqual((beside.agent_type, beside.source), (OTHER, "record"))
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER}, agent_id=get_named_id(TEAMMATE))
        self.assertEqual(self.start().agent_type, OTHER)

    def test_the_recorded_type_wins_over_a_name_that_is_another_type(self):
        self.call_agent(name=REGISTERED, asked=OTHER)
        self.assertEqual(self.start(REGISTERED).agent_type, OTHER, "type of the call")
        named = get_named_id(REGISTERED)
        self.write_sidecar({"agentType": REGISTERED, "customAgentType": OTHER}, agent_id=named)
        found = self.resolve(envelope=REGISTERED, agent_id=named)
        self.assertEqual((found.agent_type, found.source), (OTHER, "sidecar"), "type of the sidecar")

    def test_a_name_is_no_type_when_the_record_says_the_spawn_has_another_or_none(self):
        rows = [
            ("call without a type", None, "untyped"),
            ("call of an unlisted type", "general-purpose", "unregistered"),
            ("call of a type that is no plain name", "../" + REGISTERED, "unsafe_type"),
        ]
        for number, (label, asked, reason) in enumerate(rows):
            with self.subTest(label):
                self.call_agent(name=REGISTERED, asked=asked)
                found = self.start(REGISTERED, tail="%016x" % number)
                self.assertEqual((found.agent_type, found.reason), ("", reason))

    def test_a_teammate_sidecar_without_a_type_gives_its_agent_type_only_when_that_is_not_its_name(self):
        named = get_named_id(REGISTERED)
        teammate = {"agentType": REGISTERED, "taskKind": "in_process_teammate"}
        rows = [("its name", {"name": REGISTERED}, ("", "untyped")), ("another name", {"name": "seat"}, (REGISTERED, ""))]
        for label, own_name, expected in rows:
            with self.subTest(label):
                self.write_sidecar({**teammate, **own_name}, agent_id=named)
                found = self.resolve(envelope=REGISTERED, agent_id=named)
                self.assertEqual((found.agent_type, found.reason), expected)

    def test_a_listed_name_stands_while_nothing_is_recorded_and_is_not_kept_past_it(self):
        named = get_named_id(REGISTERED)
        found = self.start(REGISTERED)
        self.assertEqual((found.agent_type, found.source, found.verified), (REGISTERED, "envelope", True))
        self.assertEqual(self.start(REGISTERED).agent_type, REGISTERED, "beside the first hook")
        self.assertEqual(self.resolve(envelope=REGISTERED, agent_id=named).agent_type, REGISTERED)
        self.write_sidecar({"agentType": REGISTERED, "customAgentType": OTHER}, agent_id=named)
        self.set_age(self.record(named), spawn_type.MISS_HOLD_S + 1)
        self.assertEqual(self.start(REGISTERED).agent_type, OTHER)

    def test_a_spawn_whose_id_holds_no_name_never_takes_the_type_of_a_call(self):
        self.call_agent(name=REGISTERED, asked=OTHER)
        self.assertEqual(self.bind(envelope=REGISTERED).agent_type, REGISTERED)
        self.call_agent(name="Explore", asked=OTHER)
        self.assertEqual(self.bind(envelope="Explore").agent_type, "")
        self.assertEqual(len(self.get_call_files()), 2)

    def test_open_calls_of_one_name_with_two_types_give_no_type(self):
        self.call_agent(asked=OTHER, call_id="toolu_01")
        self.call_agent(asked=REGISTERED, call_id="toolu_02")
        found = self.start()
        self.assertEqual((found.agent_type, found.reason), ("", "call_ambiguous"))

    def test_each_start_uses_up_one_call(self):
        self.call_agent(call_id="toolu_01")
        self.call_agent(call_id="toolu_02")
        self.assertEqual([self.start(tail=tail).agent_type for tail in ("a1", "a2", "a3")], [OTHER, OTHER, ""])
        self.call_agent(asked=REGISTERED, call_id="toolu_03")
        self.assertEqual(self.start(tail="a4").agent_type, REGISTERED)
        self.assertEqual(self.get_call_files(), [])

    def test_a_call_of_another_session_or_name_or_an_old_one_is_not_this_starts(self):
        self.call_agent(session="sess-0002")
        self.call_agent(name="seat-two")
        self.call_agent()
        for path in self.get_call_files():
            self.set_age(path, spawn_type.CALL_MAX_AGE_S + 1)
        self.assertEqual(self.start().reason, "enoent", "all old")
        self.call_agent(session="sess-0002", call_id="toolu_02")
        self.call_agent(name="seat-two", call_id="toolu_02")
        self.assertEqual(self.start(tail="a2").reason, "enoent", "fresh ones of others")

    def test_only_an_agent_call_that_names_a_teammate_is_recorded(self):
        rows = [
            ("no name", self.get_call_text(name=None)),
            ("no session", self.get_call_text(session="")),
            ("after the call", self.get_call_text(hook_event_name="PostToolUse")),
            ("another tool", self.get_call_text(tool_name="Bash")),
            ("input that is no object", self.get_call_text(tool_input="x")),
            ("not JSON", "{not json"),
            ("not an object", "[1]"),
        ]
        for label, text in rows:
            with self.subTest(label):
                self.assertFalse(spawn_type.create_call_record(text))
        self.assertEqual(self.get_call_files(), [])


class RulePartTest(SpawnTypeCase):
    """The rule-part core run for a start, with no sidecar in place."""

    RULE = "RULE-NEEDLE-dev-shell-scope-body"

    def setUp(self):
        super().setUp()
        self.root = self.home / ".glass-atrium"
        (self.root / "scoped").mkdir(parents=True)
        (self.root / "scoped" / "dev-shell.md").write_text("# dev shell\n\n## Section\n\n%s\n" % self.RULE)
        entry = {"rules": {"scope": "scoped/dev-shell.md"}, "tools": ["Read"]}
        (self.root / "agent-registry.json").write_text(json.dumps({"agents": {REGISTERED: entry, OTHER: {}}}))

    def get_part(self, name):
        envelope = {"agent_type": name, "agent_id": get_named_id(name), "session_id": SESSION, "transcript_path": ""}
        done = subprocess.run(
            [sys.executable, "-I", "-S", str(LIB / "inject_chunk.py"), "--agent", name, "--part", "1", "--spawn-envelope"],
            input=json.dumps(envelope), capture_output=True, text=True, check=True, timeout=60,
            env={
                "HOME": str(self.home), "GA_DATA_ROOT": str(self.data), "PATH": os.environ["PATH"],
                "GA_CHUNK_RULES_ROOT": str(self.root), "GA_CHUNK_SCOPE_RULES": "inline",
                "GA_CHUNK_SINK": str(self.home / "chunk.log"),
            },
        )
        return json.loads(done.stdout)["hookSpecificOutput"]["additionalContext"]

    def test_a_first_start_gets_the_rules_of_the_type_its_call_asked_for(self):
        self.call_agent(asked=REGISTERED)
        self.assertIn(self.RULE, self.get_part(TEAMMATE))

    def test_a_spawn_recorded_under_another_type_does_not_get_the_rules_its_name_spells(self):
        self.call_agent(name=REGISTERED, asked="general-purpose")
        part = self.get_part(REGISTERED)
        self.assertNotIn(self.RULE, part)
        self.assertIn("Scope rules NOT delivered", part)


class CommandLineTest(SpawnTypeCase):
    def run_program(self, *args, text=""):
        return subprocess.run(
            [sys.executable, "-I", "-S", str(LIB / "spawn_type.py"), *args],
            input=text, capture_output=True, text=True, check=False, timeout=60,
            env={"HOME": str(self.home), "GA_DATA_ROOT": str(self.data), "PATH": os.environ["PATH"]},
        )

    def run_cli(self, *args):
        done = self.run_program(*args)
        return done.returncode, done.stdout.split("\n")

    def log_lines(self):
        path = self.data / "logs" / "spawn-type.diag.log"
        return path.read_text(encoding="utf-8").splitlines() if path.exists() else []

    def setUp(self):
        super().setUp()
        default = self.home / ".glass-atrium"
        default.mkdir(parents=True)
        (default / "agent-registry.json").write_text(self.registry.read_text(encoding="utf-8"))

    def test_start_call_prints_the_bound_type_and_logs_one_resolved_line(self):
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
        code, lines = self.run_cli("--bind", "--log", "--", TEAMMATE, AGENT_ID, SESSION, "")
        self.assertEqual((code, lines[:4]), (0, ["registered", OTHER, TEAMMATE, ""]))
        (line,) = self.log_lines()
        self.assertIn(" [spawn-type] RESOLVED agent_id=%s type=%s source=sidecar name=%s" % (AGENT_ID, OTHER, TEAMMATE), line)

    def test_unresolved_start_logs_one_line_with_its_reason_and_a_one_line_name(self):
        code, lines = self.run_cli("--bind", "--log", "--", "seat\nUNRESOLVED x", AGENT_ID, SESSION, "")
        self.assertEqual((code, lines[:2], lines[3]), (0, ["unresolved", ""], "enoent"))
        (line,) = self.log_lines()
        self.assertIn(" [spawn-type] UNRESOLVED agent_id=%s reason=enoent name=seat?UNRESOLVED x" % AGENT_ID, line)

    def test_a_recorded_call_is_silent_and_its_start_logs_the_type_it_gave(self):
        done = self.run_program("--record-call", text=self.get_call_text())
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, "", ""))
        named = get_named_id(TEAMMATE)
        code, lines = self.run_cli("--bind", "--log", "--", TEAMMATE, named, SESSION, "")
        self.assertEqual((code, lines[:4]), (0, ["registered", OTHER, TEAMMATE, ""]))
        (line,) = self.log_lines()
        self.assertIn(" [spawn-type] RESOLVED agent_id=%s type=%s source=call name=%s" % (named, OTHER, TEAMMATE), line)

    def test_a_call_that_cannot_be_recorded_says_so_and_fails(self):
        self.data.write_text("a file, not a directory")
        done = self.run_program("--record-call", text=self.get_call_text())
        self.assertEqual((done.returncode, done.stdout), (1, ""))
        self.assertIn("[spawn-type] the agent type of this Agent call was not recorded: ", done.stderr)

    def test_registered_envelope_and_calls_without_the_log_flag_write_no_line(self):
        self.run_cli("--bind", "--log", "--", REGISTERED, AGENT_ID, SESSION, "")
        self.run_cli("--bind", "--", TEAMMATE, AGENT_ID, SESSION, "")
        self.assertEqual(self.log_lines(), [])

    def test_a_value_that_spells_a_flag_is_a_value(self):
        code, lines = self.run_cli("--", "--bind", "--log", SESSION, "")
        self.assertEqual((code, lines[0]), (0, "unresolved"))
        self.assertFalse(self.record("--log").exists())
        self.assertEqual(self.log_lines(), [])
        self.assertEqual(self.run_cli("--bind", TEAMMATE, AGENT_ID, SESSION, "")[0], 2)


if __name__ == "__main__":
    unittest.main()
