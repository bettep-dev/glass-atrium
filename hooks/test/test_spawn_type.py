#!/usr/bin/env python3
"""lib/spawn_type.py — the one derivation of a spawn's registered agent type.

    python3 -m unittest discover -s hooks/test -p 'test_spawn_type.py' -v
"""

import json
import os
import subprocess
import sys
import tempfile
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

    def test_an_unresolved_start_stays_unresolved_when_the_sidecar_appears_later(self):
        first = self.bind()
        self.assertEqual((first.agent_type, first.reason), ("", "enoent"))
        self.write_sidecar({"agentType": TEAMMATE, "customAgentType": OTHER})
        later = self.bind()
        self.assertEqual((later.agent_type, later.reason), ("", "enoent"))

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


class CommandLineTest(SpawnTypeCase):
    def run_cli(self, *args):
        done = subprocess.run(
            [sys.executable, "-I", "-S", str(LIB / "spawn_type.py"), *args],
            capture_output=True, text=True, check=False,
            env={"HOME": str(self.home), "GA_DATA_ROOT": str(self.data), "PATH": os.environ["PATH"]},
        )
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
