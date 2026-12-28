"""The daemon key and the records it seals: canary files, pre-registrations, wins and approvals.

Covers autoagent/lib/daemon_signing.py (the key's safety checks, the seals, the hook's
verify-canary command), daemon_cycle's provenance helpers and graduation verdict, the owner's
--approve-trial step, the held OAuth token and the cycle report's run nonce. No database.

Run:
    python3 -m unittest autoagent.test.test_daemon_signing -v
"""

from __future__ import annotations

import ast
import hashlib
import io
import json
import os
import re
import resource
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, UTC
from pathlib import Path
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
for _anchor in (_REPO_ROOT / "hooks", _REPO_ROOT / "autoagent", _REPO_ROOT / "autoagent" / "lib"):
    if str(_anchor) not in sys.path:
        sys.path.insert(0, str(_anchor))

import daemon_cycle as dc  # noqa: E402 — paths pinned above
import daemon_signing  # noqa: E402
import ga_paths  # noqa: E402

_SIGNING_PY = _REPO_ROOT / "autoagent" / "lib" / "daemon_signing.py"
_SCOPE_RULES_HOOK = _REPO_ROOT / "hooks" / "inject-scope-rules.sh"
_AGENT = "glass-atrium-dev-python"
_TRIAL_KEY = "a" * 64
_TEXT = "- probe rule\n"
_TEXT_SHA256 = hashlib.sha256(_TEXT.encode("utf-8")).hexdigest()
_DIFF = f"--- a/{_AGENT}.md\n+++ b/{_AGENT}.md\n@@ -1,1 +1,2 @@\n # body\n+- probe rule\n"


class _DataRootCase(unittest.TestCase):
    """A private data root: the key and approvals land under its secrets directory."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        env = mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(self.root)})
        env.start()
        self.addCleanup(env.stop)

    def _canary_body(self, *, text: str = _TEXT, salt: int = 7, expires_at: int = 2_000_000_000):
        body = {
            "salt": salt,
            "text": text,
            "text_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "expires_at": expires_at,
        }
        body["mac"] = daemon_signing.sign(
            daemon_signing.PURPOSE.CANARY_FILE, daemon_signing.get_canary_fields(_AGENT, body)
        )
        return body

    def _write(self, body: object) -> Path:
        path = self.root / f"{_AGENT}.json"
        path.write_text(json.dumps(body), encoding="utf-8")
        return path


class KeyTest(_DataRootCase):
    def test_a_created_key_is_owner_only_in_an_owner_only_directory(self) -> None:
        key = daemon_signing.get_key(should_create=True)

        self.assertEqual(len(key), 32)
        self.assertEqual(daemon_signing.get_key(), key)
        self.assertEqual(daemon_signing.get_key_path().stat().st_mode & 0o777, 0o600)
        self.assertEqual(daemon_signing.get_secrets_dir().stat().st_mode & 0o777, 0o700)

    def test_a_reader_creates_no_key_and_verifies_nothing(self) -> None:
        with self.assertRaises(daemon_signing.SigningKeyUnavailable):
            daemon_signing.get_key()
        self.assertFalse(daemon_signing.verify(daemon_signing.PURPOSE.CANARY_FILE, {}, "0" * 64))
        self.assertFalse(daemon_signing.get_key_path().exists())

    def test_a_failed_write_leaves_no_key_file_and_the_next_start_makes_a_whole_key(self) -> None:
        # a file size limit under the key's length: the system stores a part, then refuses the rest
        soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
        resource.setrlimit(resource.RLIMIT_FSIZE, (10, hard))
        try:
            with self.assertRaises(OSError):
                daemon_signing.get_key(should_create=True)
        finally:
            resource.setrlimit(resource.RLIMIT_FSIZE, (soft, hard))
        self.assertEqual([entry.name for entry in daemon_signing.get_secrets_dir().iterdir()], [])

        self.assertEqual(len(daemon_signing.get_key(should_create=True)), 32)

    def test_a_key_put_in_place_during_the_write_is_kept(self) -> None:
        first = b"\xab" * 32
        sync = os.fsync

        def sync_after_the_other_writer(fd: int) -> None:
            other = daemon_signing.get_secrets_dir() / "other.tmp"
            other.write_text(first.hex() + "\n", encoding="ascii")
            other.chmod(0o600)
            other.replace(daemon_signing.get_key_path())
            sync(fd)

        with mock.patch.object(os, "fsync", sync_after_the_other_writer):
            key = daemon_signing.get_key(should_create=True)

        self.assertTrue(key == first, "the key of the first writer was replaced")
        self.assertEqual(
            [entry.name for entry in daemon_signing.get_secrets_dir().iterdir()],
            [daemon_signing.KEY_FILE_NAME],
        )

    def test_every_name_the_key_is_written_under_is_a_key_file_name_to_the_hooks(self) -> None:
        names: set[str] = set()
        sync = os.fsync

        def sync_after_noting_the_names(fd: int) -> None:
            names.update(entry.name for entry in daemon_signing.get_secrets_dir().iterdir())
            sync(fd)

        with mock.patch.object(os, "fsync", sync_after_noting_the_names):
            daemon_signing.get_key(should_create=True)
        self.assertTrue(names, "no name was seen while the key was written")
        names.add(daemon_signing.get_key_path().name)

        for hook, rule in (
            ("enforce-delegation.sh", "SENSITIVE_NAME_RE"),
            ("detect-secret-file-write.sh", "SECRETS_FILE"),
        ):
            source = (_REPO_ROOT / "hooks" / hook).read_text(encoding="utf-8")
            pattern = re.search(rf"^readonly {rule}='(.+)'$", source, re.M)
            self.assertIsNotNone(pattern, f"{rule} not found in {hook}")
            for name in sorted(names):
                with self.subTest(hook=hook, name=name):
                    self.assertIsNotNone(re.fullmatch(pattern.group(1), name))

    def test_an_unsafe_key_or_directory_is_refused_never_repaired(self) -> None:
        daemon_signing.get_key(should_create=True)
        key_path = daemon_signing.get_key_path()
        rows = (
            ("a group-readable key", lambda: key_path.chmod(0o640), lambda: key_path.chmod(0o600)),
            (
                "a world-readable directory",
                lambda: key_path.parent.chmod(0o755),
                lambda: key_path.parent.chmod(0o700),
            ),
        )
        for name, break_it, restore in rows:
            with self.subTest(name):
                break_it()
                try:
                    with self.assertRaises(daemon_signing.SigningKeyUnavailable):
                        daemon_signing.get_key()
                finally:
                    restore()
        with self.subTest("a symlinked key"):
            real = self.root / "elsewhere.key"
            real.write_bytes(key_path.read_bytes())
            real.chmod(0o600)
            key_path.unlink()
            key_path.symlink_to(real)
            with self.assertRaises(daemon_signing.SigningKeyUnavailable):
                daemon_signing.get_key()


class SealTest(_DataRootCase):
    def test_a_seal_verifies_only_its_own_purpose_and_fields(self) -> None:
        fields = {"agent": _AGENT, "salt": 1}
        mac = daemon_signing.sign(daemon_signing.PURPOSE.CANARY_FILE, fields)

        self.assertTrue(daemon_signing.verify(daemon_signing.PURPOSE.CANARY_FILE, fields, mac))
        self.assertFalse(daemon_signing.verify(daemon_signing.PURPOSE.LIVE_DECISION, fields, mac))
        self.assertFalse(
            daemon_signing.verify(daemon_signing.PURPOSE.CANARY_FILE, {**fields, "salt": 2}, mac)
        )
        self.assertFalse(daemon_signing.verify(daemon_signing.PURPOSE.CANARY_FILE, fields, None))

    def test_a_canary_file_verifies_only_as_sealed_under_its_own_name(self) -> None:
        body = self._canary_body()
        self.assertTrue(daemon_signing.verify_canary_file(self._write(body), _AGENT))
        rows = (
            ("no mac", {k: v for k, v in body.items() if k != "mac"}, _AGENT),
            ("another agent's name", body, "glass-atrium-dev-node"),
            ("a later expiry", {**body, "expires_at": body["expires_at"] + 86400}, _AGENT),
            ("another salt", {**body, "salt": 8}, _AGENT),
            (
                "another text under its own hash",
                {**body, "text": "- other\n", "text_sha256": hashlib.sha256(b"- other\n").hexdigest()},
                _AGENT,
            ),
            ("a text off its hash", {**body, "text": "- other\n"}, _AGENT),
            ("a boolean salt", {**body, "salt": True}, _AGENT),
            ("not an object", [body], _AGENT),
        )
        for name, forged, agent in rows:
            with self.subTest(name):
                self.assertFalse(daemon_signing.verify_canary_file(self._write(forged), agent))

    def test_a_symlinked_canary_file_is_refused(self) -> None:
        real = self.root / "real.json"
        real.write_text(json.dumps(self._canary_body()), encoding="utf-8")
        link = self.root / f"{_AGENT}.json"
        link.symlink_to(real)

        self.assertFalse(daemon_signing.verify_canary_file(link, _AGENT))

    def test_the_hook_command_exits_0_only_on_a_sealed_file_or_stdin(self) -> None:
        sealed = json.dumps(self._canary_body()).encode("utf-8")
        forged = json.dumps({**self._canary_body(), "expires_at": 2_100_000_000}).encode("utf-8")
        path = self.root / f"{_AGENT}.json"
        rows = (
            ("a sealed file", sealed, [str(path), _AGENT], 0),
            ("a forged file", forged, [str(path), _AGENT], 1),
            ("sealed bytes on stdin", sealed, ["-", _AGENT], 0),
            ("forged bytes on stdin", forged, ["-", _AGENT], 1),
        )
        for name, raw, args, code in rows:
            with self.subTest(name):
                path.write_bytes(raw)
                completed = subprocess.run(
                    [sys.executable, "-I", "-S", str(_SIGNING_PY), "verify-canary", *args],
                    input=raw,
                    capture_output=True,
                    env={**os.environ, "GA_DATA_ROOT": str(self.root)},
                    check=False,
                )
                self.assertEqual((completed.returncode, completed.stdout), (code, b""), name)


class ApprovalRecordTest(_DataRootCase):
    def test_an_approval_holds_only_for_its_trial_agent_and_text(self) -> None:
        daemon_signing.write_trial_approval(_TRIAL_KEY, _AGENT, _TEXT_SHA256, "2026-12-12T00:00:00")

        self.assertTrue(daemon_signing.has_trial_approval(_TRIAL_KEY, _AGENT, _TEXT_SHA256))
        self.assertFalse(daemon_signing.has_trial_approval("b" * 64, _AGENT, _TEXT_SHA256))
        self.assertFalse(daemon_signing.has_trial_approval(_TRIAL_KEY, "other-agent", _TEXT_SHA256))
        self.assertFalse(daemon_signing.has_trial_approval(_TRIAL_KEY, _AGENT, "c" * 64))

    def test_an_approval_file_written_without_the_key_is_no_approval(self) -> None:
        daemon_signing.get_key(should_create=True)
        approvals = daemon_signing.get_secrets_dir() / daemon_signing.APPROVALS_DIR_NAME
        approvals.mkdir(mode=0o700)
        fields = daemon_signing.get_approval_fields(_TRIAL_KEY, _AGENT, _TEXT_SHA256)
        (approvals / f"{_TRIAL_KEY}.json").write_text(
            json.dumps({**fields, "approved_at": "now", "mac": "0" * 64}), encoding="utf-8"
        )

        self.assertFalse(daemon_signing.has_trial_approval(_TRIAL_KEY, _AGENT, _TEXT_SHA256))

    def test_an_approval_file_nested_past_the_parser_is_no_approval(self) -> None:
        daemon_signing.get_key(should_create=True)
        approvals = daemon_signing.get_secrets_dir() / daemon_signing.APPROVALS_DIR_NAME
        approvals.mkdir(mode=0o700)
        # the longest file the reader takes, all of it opening brackets
        nested = "[" * daemon_signing._MAX_RECORD_BYTES
        (approvals / f"{_TRIAL_KEY}.json").write_text(nested, encoding="utf-8")

        self.assertFalse(daemon_signing.has_trial_approval(_TRIAL_KEY, _AGENT, _TEXT_SHA256))


def _sealed_preregistration(agent: str = _AGENT, diff: str = _DIFF) -> dict:
    payload = {
        "canary": {"text": _TEXT, "text_sha256": _TEXT_SHA256},
        "metric_key": "budget_overage",
        "detection_start": "2026-10-01T00:00:00+00:00",
        "aa_start_id": 3,
    }
    return dc.seal_preregistration_payload(
        payload, agent=agent, target_name=f"{agent}.md", diff=diff
    )


def _without_seal(preregistration: dict) -> dict:
    return {k: v for k, v in preregistration.items() if k != daemon_signing.PROVENANCE_KEY}


class ProvenanceTest(_DataRootCase):
    def _evidence(self, **changes: object) -> dc.GraduationEvidence:
        trial_key = daemon_signing.get_live_trial_key(11)
        preregistration = _sealed_preregistration()
        decision = dc._seal_live_decision(trial_key, _AGENT, {"win": {"look": 2}}, preregistration)
        evidence = dc.GraduationEvidence(
            proposal_id=11,
            trial_key=trial_key,
            agent=_AGENT,
            preregistration=preregistration,
            decision=decision,
            target_file=f"/install/agents/{_AGENT}.md",
            proposed_diff=_DIFF,
        )
        return evidence._replace(**changes)

    def test_a_sealed_trial_graduates_with_its_sealed_diff_and_text_hashes(self) -> None:
        verdict = dc.get_graduation_verdict(self._evidence())

        self.assertEqual(
            verdict,
            dc.GraduationExpectation(hashlib.sha256(_DIFF.encode("utf-8")).hexdigest(), _TEXT_SHA256),
        )

    def test_a_forged_row_refuses_graduation_by_name(self) -> None:
        evidence = self._evidence()
        unsealed = _without_seal(evidence.preregistration)
        other_win = dc._seal_live_decision("b" * 64, _AGENT, {"win": {}}, evidence.preregistration)
        rows = (
            ("an unsealed pre-registration", {"preregistration": unsealed}, "no provenance"),
            (
                "a pre-registration re-pointed at another text",
                {
                    "preregistration": {
                        **evidence.preregistration,
                        "canary": {"text": "- x\n", "text_sha256": "f" * 64},
                    }
                },
                "does not verify",
            ),
            ("another agent's row", {"agent": "glass-atrium-dev-node"}, "does not verify"),
            ("an unsealed win", {"decision": {"win": {}}}, "win carries no provenance"),
            ("another trial's win", {"decision": other_win}, "win carries no provenance"),
            ("another proposal's trial", {"proposal_id": 12}, "names another trial key"),
            ("a swapped diff", {"proposed_diff": _DIFF + "+- extra\n"}, "not the diff"),
            ("another target", {"target_file": "/install/agents/other.md"}, "not the target"),
            ("no diff", {"proposed_diff": None}, "no diff or target"),
        )
        for name, changes, refusal in rows:
            with self.subTest(name):
                verdict = dc.get_graduation_verdict(evidence._replace(**changes))
                self.assertIsInstance(verdict, str)
                self.assertIn(refusal, verdict)

    def test_the_remedy_names_what_voiding_the_start_costs(self) -> None:
        remedy = dc.get_unsealed_trial_remedy(
            daemon_signing.SEAL_REFUSAL.NO_PREREGISTRATION_SEAL, {"aa_start_id": 7}
        )

        self.assertIn("irreversible", remedy)
        self.assertIn("A/A 7's result then sizes no trial", remedy)
        self.assertIn("gets no proposal until a new A/A (`daemon_cycle.py --aa-start`) passes", remedy)

    def test_only_a_row_without_a_seal_gets_the_remedy_that_voids_its_start(self) -> None:
        evidence = self._evidence()
        unsealed = _without_seal(evidence.preregistration)
        repointed = {**evidence.preregistration, "canary": {"text": "- x\n", "text_sha256": "f" * 64}}
        command = "`daemon_cycle.py --aa-invalidate 7 --cause <defect>`"
        no_start = "names no A/A start to void"
        rows = (
            ("an unsealed pre-registration", {"preregistration": {**unsealed, "aa_start_id": 7}}, command),
            ("an unsealed win", {"decision": {"win": {}}}, None),
            ("no start named", {"preregistration": {**unsealed, "aa_start_id": None}}, no_start),
            ("a start that is no id", {"preregistration": {**unsealed, "aa_start_id": True}}, no_start),
            ("a seal that does not verify", {"preregistration": repointed}, ""),
            ("a swapped diff", {"proposed_diff": _DIFF + "+- extra\n"}, ""),
        )
        for name, changes, expected in rows:
            with self.subTest(name):
                changed = evidence._replace(**changes)
                verdict = dc.get_graduation_verdict(changed)
                self.assertIsInstance(verdict, str)

                remedy = dc.get_unsealed_trial_remedy(verdict, changed.preregistration)

                if expected is None:
                    # the seal binds aa_start_id, so this row's own start id is the sealed one
                    start_id = evidence.preregistration["aa_start_id"]
                    self.assertIn("win carries no provenance", verdict)
                    self.assertIn(f"--aa-invalidate {start_id} ", remedy)
                elif expected:
                    self.assertIn(expected, remedy)
                else:
                    self.assertEqual(remedy, "")

    def test_a_missing_signing_module_refuses_graduation_by_name_and_offers_no_remedy(self) -> None:
        evidence = self._evidence()
        with mock.patch.dict(vars(dc)):
            del dc.daemon_signing
            dc._DAEMON_SIGNING_IMPORT_EXC = ImportError("no such file")

            verdict = dc.get_graduation_verdict(evidence)
            remedy = dc.get_unsealed_trial_remedy(verdict, evidence.preregistration)

        self.assertIn("signing module unavailable: ImportError: no such file", verdict)
        self.assertEqual(remedy, "")

    def test_only_a_win_is_sealed_and_its_outcome_stays_its_one_top_level_key(self) -> None:
        preregistration = _sealed_preregistration()
        win = dc._seal_live_decision(_TRIAL_KEY, _AGENT, {"win": {"look": 1}}, preregistration)
        loss = dc._seal_live_decision(_TRIAL_KEY, _AGENT, {"loss": {"look": 1}}, preregistration)

        self.assertEqual(list(win), ["win"])
        self.assertEqual(set(win["win"][daemon_signing.PROVENANCE_KEY]), {"mac"})
        self.assertEqual(loss, {"loss": {"look": 1}})


class SealedWinTest(_DataRootCase):
    """daemon_signing.get_sealed_win and its verify-win command: the apply script's own check of a
    won trial, over the rows the cycle seals."""

    _PROPOSAL_ID = 11

    def _rows(self, proposal_id: int = _PROPOSAL_ID) -> dict:
        trial_key = daemon_signing.get_live_trial_key(proposal_id)
        preregistration = _sealed_preregistration()
        decision = dc._seal_live_decision(trial_key, _AGENT, {"win": {"look": 2}}, preregistration)
        return {
            "trial_key": trial_key,
            "agent": _AGENT,
            "preregistration": {**preregistration, "proposal_id": proposal_id},
            "decision": decision,
        }

    def test_a_sealed_win_answers_the_sealed_hashes_target_and_agent(self) -> None:
        rows = self._rows()

        sealed = daemon_signing.get_sealed_win(self._PROPOSAL_ID, rows)

        self.assertEqual(
            sealed,
            daemon_signing.SealedWin(
                hashlib.sha256(_DIFF.encode("utf-8")).hexdigest(), _TEXT_SHA256, f"{_AGENT}.md", _AGENT
            ),
        )

    def test_rows_the_daemon_did_not_seal_are_refused_by_name(self) -> None:
        rows = self._rows()
        prereg = rows["preregistration"]
        unsealed = _without_seal(prereg)
        other_win = dc._seal_live_decision("b" * 64, _AGENT, {"win": {}}, prereg)
        reasons = daemon_signing.SEAL_REFUSAL
        cases = (
            ("an unsealed pre-registration", {"preregistration": unsealed}, reasons.NO_PREREGISTRATION_SEAL),
            (
                "a re-pointed text",
                {"preregistration": {**prereg, "canary": {"text_sha256": "f" * 64}}},
                reasons.PREREGISTRATION_UNVERIFIED,
            ),
            (
                "a re-pointed metric",
                {"preregistration": {**prereg, "metric_key": "another"}},
                reasons.PREREGISTRATION_UNVERIFIED,
            ),
            ("another agent's row", {"agent": "glass-atrium-dev-node"}, reasons.PREREGISTRATION_UNVERIFIED),
            ("an unsealed win", {"decision": {"win": {}}}, reasons.NO_WIN_SEAL),
            ("another trial's win", {"decision": other_win}, reasons.NO_WIN_SEAL),
            ("a decision that is no win", {"decision": {"loss": {"look": 2}}}, reasons.NO_WIN_SEAL),
            ("no decision", {"decision": None}, reasons.NO_WIN_SEAL),
        )
        for name, change, reason in cases:
            with self.subTest(name):
                self.assertEqual(daemon_signing.get_sealed_win(self._PROPOSAL_ID, {**rows, **change}), reason)

    def test_rows_sealed_for_another_proposal_or_unreadable_rows_are_refused(self) -> None:
        rows = self._rows()
        cases = (
            ("another proposal's trial", self._rows(self._PROPOSAL_ID + 1), "names another trial key"),
            ("no trial key", {**rows, "trial_key": None}, "could not be read"),
            ("no agent", {**rows, "agent": 7}, "could not be read"),
            ("rows that are a list", [rows], "could not be read"),
        )
        for name, changed, reason in cases:
            with self.subTest(name):
                sealed = daemon_signing.get_sealed_win(self._PROPOSAL_ID, changed)

                self.assertIsInstance(sealed, str)
                self.assertIn(reason, sealed)

    def test_a_key_that_is_absent_verifies_no_row(self) -> None:
        rows = self._rows()
        daemon_signing.get_key_path().unlink()

        self.assertIn("does not verify", daemon_signing.get_sealed_win(self._PROPOSAL_ID, rows))

    def _run_verify_win(self, argument: str, stdin: bytes) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, "-I", "-S", str(_SIGNING_PY), "verify-win", argument],
            input=stdin,
            capture_output=True,
            check=False,
            env={**os.environ, "GA_DATA_ROOT": str(self.root)},
        )

    def test_the_apply_command_prints_the_sealed_values_only_for_one_verified_trial(self) -> None:
        rows = self._rows()
        sealed = daemon_signing.get_sealed_win(self._PROPOSAL_ID, rows)
        one = json.dumps([rows]).encode()
        not_one = "not exactly one pre-registration with a decision names it"
        cases = (
            ("the sealed rows", "11", one, 0, "|".join(sealed), ""),
            ("no row", "11", b"[]", 1, "", not_one),
            ("two rows", "11", json.dumps([rows, rows]).encode(), 1, "", not_one),
            ("an object, not a list", "11", json.dumps(rows).encode(), 1, "", not_one),
            ("bytes that are no JSON", "11", b"won", 1, "", not_one),
            ("nesting past the parser", "11", b"[" * 100_000, 1, "", not_one),
            ("rows past the size limit", "11", b"[" + b" " * daemon_signing._MAX_EVIDENCE_BYTES + b"]", 1, "", not_one),
            ("another proposal's id", "12", one, 1, "", "its pre-registration names another trial key"),
            ("an id that is no positive integer", "0", one, 2, "", "usage:"),
            ("an id with a sign", "-11", one, 2, "", "usage:"),
        )
        for name, argument, stdin, code, out, err in cases:
            with self.subTest(name):
                done = self._run_verify_win(argument, stdin)

                self.assertEqual(done.returncode, code, done.stderr)
                self.assertEqual(done.stdout.decode().strip(), out)
                self.assertIn(err, done.stderr.decode())

    def test_the_apply_command_prints_no_sealed_value_that_would_split_its_line(self) -> None:
        for agent in ("probe|other", "probe\nother"):
            with self.subTest(agent):
                trial_key = daemon_signing.get_live_trial_key(self._PROPOSAL_ID)
                preregistration = _sealed_preregistration(agent=agent)
                rows = {
                    "trial_key": trial_key,
                    "agent": agent,
                    "preregistration": preregistration,
                    "decision": dc._seal_live_decision(trial_key, agent, {"win": {}}, preregistration),
                }
                self.assertIsInstance(
                    daemon_signing.get_sealed_win(self._PROPOSAL_ID, rows), daemon_signing.SealedWin
                )

                done = self._run_verify_win(str(self._PROPOSAL_ID), json.dumps([rows]).encode())

                self.assertEqual((done.returncode, done.stdout), (1, b""))
                self.assertIn("cannot be printed on one line", done.stderr.decode())

    def test_the_trial_key_is_the_one_the_ledger_writer_stores(self) -> None:
        # the writer needs psycopg to import, so its one function is compiled from its source
        writer_path = _REPO_ROOT / "scripts" / "_pg_dual_write_daemon.py"
        tree = ast.parse(writer_path.read_text(encoding="utf-8"))
        definitions = [
            node
            for node in tree.body
            if isinstance(node, ast.FunctionDef) and node.name == "get_live_trial_key"
        ]
        self.assertEqual(len(definitions), 1)
        namespace: dict = {"hashlib": hashlib}
        exec(compile(ast.Module(body=definitions, type_ignores=[]), str(writer_path), "exec"), namespace)

        for proposal_id in (1, 11, 401, 10**17):
            with self.subTest(proposal_id):
                self.assertEqual(
                    daemon_signing.get_live_trial_key(proposal_id),
                    namespace["get_live_trial_key"](proposal_id),
                )


class _Tty(io.StringIO):
    def isatty(self) -> bool:
        return True


class ApproveTrialTest(_DataRootCase):
    def setUp(self) -> None:
        super().setUp()
        self.trials = [
            dc.TrialCanary(
                salt_id=5,
                agent=_AGENT,
                key=_TRIAL_KEY,
                pattern_id=1,
                payload={**_sealed_preregistration(), "proposal_id": 11},
                recorded_at=datetime(2026, 12, 1, tzinfo=UTC),
                is_started=False,
            )
        ]
        patcher = mock.patch.object(dc, "_read_trial_canaries", lambda: list(self.trials))
        patcher.start()
        self.addCleanup(patcher.stop)

    def _approve(self, answer: str, *, environ: dict | None = None, tty: bool = True):
        stdin = _Tty(answer + "\n") if tty else io.StringIO(answer + "\n")
        stdout = _Tty() if tty else io.StringIO()
        stderr = io.StringIO()
        with mock.patch.object(sys, "stderr", stderr):
            code = dc.approve_trial(
                _TRIAL_KEY, stdin=stdin, stdout=stdout, environ=environ or {}
            )
        return code, stdout.getvalue(), stderr.getvalue()

    def test_the_owner_typing_the_hash_prefix_approves_exactly_the_shown_text(self) -> None:
        code, shown, _ = self._approve(_TEXT_SHA256[: dc.APPROVAL_PROMPT_HEX])

        self.assertEqual(code, 0)
        self.assertIn(f"----- BEGIN CANARY TEXT -----\n{_TEXT}----- END CANARY TEXT -----", shown)
        self.assertTrue(daemon_signing.has_trial_approval(_TRIAL_KEY, _AGENT, _TEXT_SHA256))
        self.assertIsNone(dc.get_trial_trust_refusal(self.trials[0]))

    def test_each_refusal_writes_no_approval(self) -> None:
        good = _TEXT_SHA256[: dc.APPROVAL_PROMPT_HEX]
        rows = (
            ("an agent session", good, {"CLAUDECODE": "1"}, True),
            ("an agent session's entrypoint", good, {"CLAUDE_CODE_ENTRYPOINT": "cli"}, True),
            ("no terminal", good, {}, False),
            ("a wrong confirmation", "0" * dc.APPROVAL_PROMPT_HEX, {}, True),
        )
        for name, answer, environ, tty in rows:
            with self.subTest(name):
                code, _, stderr_text = self._approve(answer, environ=environ, tty=tty)
                self.assertEqual(code, dc.ExitCode.TRIAL_APPROVAL_REFUSED)
                self.assertIn("--approve-trial refused", stderr_text)
                self.assertFalse(daemon_signing.has_trial_approval(_TRIAL_KEY, _AGENT, _TEXT_SHA256))

    def test_an_unsealed_or_absent_trial_is_refused(self) -> None:
        unsealed = _without_seal(self.trials[0].payload)
        rows = (
            ("an unsealed pre-registration", [self.trials[0]._replace(payload=unsealed)]),
            ("no open trial", []),
        )
        for name, trials in rows:
            with self.subTest(name):
                self.trials = trials
                code, _, _ = self._approve(_TEXT_SHA256[: dc.APPROVAL_PROMPT_HEX])
                self.assertEqual(code, dc.ExitCode.TRIAL_APPROVAL_REFUSED)
        self.assertFalse(daemon_signing.has_trial_approval(_TRIAL_KEY, _AGENT, _TEXT_SHA256))

    def test_terminal_controls_in_the_text_are_shown_escaped(self) -> None:
        self.assertEqual(
            dc.get_terminal_safe_text("a\x1b[8mb\u202ec\r\n\td"), "a\\x1b[8mb\\u202ec\\x0d\n\td"
        )


class TrialTrustRefusalTest(_DataRootCase):
    def test_a_trial_needs_a_sealed_pre_registration_and_the_owners_approval(self) -> None:
        trial = dc.TrialCanary(
            5, _AGENT, _TRIAL_KEY, 1, _sealed_preregistration(), datetime.now(UTC), False
        )
        unsealed = _without_seal(trial.payload)

        self.assertIn("no provenance", dc.get_trial_trust_refusal(trial._replace(payload=unsealed)))
        refusal = dc.get_trial_trust_refusal(trial)
        self.assertIn("awaits the owner's approval", refusal)
        self.assertIn(f"glass-atrium approve-trial {trial.key}", refusal)
        daemon_signing.write_trial_approval(_TRIAL_KEY, _AGENT, _TEXT_SHA256, "now")
        self.assertIsNone(dc.get_trial_trust_refusal(trial))


class RestatedCopyParityTest(unittest.TestCase):
    """The module is stdlib-only, so it restates two rules; each copy stays equal to its source."""

    def test_the_record_size_limit_equals_the_hooks_canary_file_limit(self) -> None:
        # The hook refuses a canary file over its limit; a larger limit here would seal
        # a file the hook never delivers, a smaller one would refuse a file the hook reads.
        hook = _SCOPE_RULES_HOOK.read_text(encoding="utf-8")
        limit = re.search(r"^readonly CANARY_FILE_MAX_BYTES=([0-9]+)$", hook, re.M)
        self.assertIsNotNone(limit, "CANARY_FILE_MAX_BYTES not found in inject-scope-rules.sh")
        self.assertEqual(daemon_signing._MAX_RECORD_BYTES, int(limit.group(1)))

    def test_the_base_root_equals_the_hooks_path_rule(self) -> None:
        # The signing key lives under this root; a different answer from the hooks' rule
        # would have the daemon seal with one key file while the hook looks for another.
        for name, env in (
            ("override set", {"GA_DATA_ROOT": "/srv/atrium-state", "HOME": "/home/someone"}),
            ("override empty", {"GA_DATA_ROOT": "", "HOME": "/home/someone"}),
            ("override unset", {"HOME": "/home/someone"}),
            ("home empty", {"HOME": ""}),
            ("home unset", {}),
        ):
            with self.subTest(name), mock.patch.dict(os.environ, env, clear=True):
                self.assertEqual(daemon_signing.get_base_root(), ga_paths.get_base_root())


class HeldTokenTest(unittest.TestCase):
    def test_the_token_is_out_of_the_environment_and_only_in_the_claude_call(self) -> None:
        # A container assertion over os.environ prints every variable with its value when it fails.
        still_set = f"{dc.CLAUDE_OAUTH_TOKEN_ENV} is still set"
        with mock.patch.dict(os.environ, {dc.CLAUDE_OAUTH_TOKEN_ENV: "oauth-fixture"}):
            held = dc._hold_claude_oauth_token()
            self.assertFalse(dc.CLAUDE_OAUTH_TOKEN_ENV in os.environ, still_set)
        self.assertEqual(held, "oauth-fixture")
        with mock.patch.object(dc, "_CLAUDE_OAUTH_TOKEN", held), mock.patch.dict(
            os.environ, {}, clear=False
        ):
            os.environ.pop(dc.CLAUDE_OAUTH_TOKEN_ENV, None)
            _, env = dc._get_tier_call("worker")
            self.assertEqual(env[dc.CLAUDE_OAUTH_TOKEN_ENV], "oauth-fixture")
            self.assertFalse(dc.CLAUDE_OAUTH_TOKEN_ENV in os.environ, still_set)


class RunNonceTest(unittest.TestCase):
    def test_the_report_carries_only_a_well_formed_nonce(self) -> None:
        rows = (("a 64-hex nonce", "ab" * 32, "ab" * 32), ("malformed", "xyz", None), ("unset", None, None))
        for name, value, expected in rows:
            with self.subTest(name):
                env = {} if value is None else {dc.RUN_NONCE_ENV: value}
                with mock.patch.dict(os.environ, env):
                    if value is None:
                        os.environ.pop(dc.RUN_NONCE_ENV, None)
                    self.assertEqual(dc.get_run_nonce(), expected)


if __name__ == "__main__":
    unittest.main()
