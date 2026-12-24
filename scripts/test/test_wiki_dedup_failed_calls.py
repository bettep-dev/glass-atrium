"""What the duplicate check does with a model call that fails.

A pair of notes the heuristic cannot settle needs a model verdict. A call that fails gives none,
and three things must hold then:

* the failure is visible: the report counts it by error class (``llm_errors``), names the class in
  its error list, and counts the pair as still unverified;
* no verdict is stored for it, so the pair is tried again in a later cycle;
* a call that cannot log in stops the calls of that cycle: every later call would fail the same
  way, so none is spent on it. Other error classes are handled call by call.

Runs under either runner:
    python3 -m pytest scripts/test/test_wiki_dedup_failed_calls.py -v
    python3 -m unittest scripts.test.test_wiki_dedup_failed_calls -v
"""

from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

_SCRIPTS_ROOT = Path(__file__).resolve().parent.parent
if str(_SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_ROOT))

import wiki_dedup as wd  # noqa: E402

_LOGIN_REFUSED = "Failed to authenticate. API Error: 401 fixture"
_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN"


class _TmpCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.notes = self.tmp / "notes"
        self.notes.mkdir()
        self.verified = self.tmp / "verified.json"

    def _write_notes(self, *names: str) -> None:
        for name in names:
            (self.notes / f"{name}.md").write_text(
                f"---\ntitle: {name}\n---\nThe {name} note has one sentence of its own here.\n",
                encoding="utf-8",
            )

    def _write_stub(self, body: str) -> str:
        stub = self.tmp / "claude-stub"
        stub.write_text(body, encoding="utf-8")
        stub.chmod(0o755)
        return str(stub)


class CallOutcomeTest(_TmpCase):
    """One call through a stand-in CLI: which verdict a failure becomes."""

    def _call(self, stub_body: str) -> tuple[str, str, str]:
        with mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(self.tmp / "ga-root")}):
            return wd._call_haiku_dedup(
                "note-a", "body a", "note-b", "body b", claude_bin=self._write_stub(stub_body)
            )

    def test_a_refused_login_is_its_own_error_class(self) -> None:
        verdict, rationale, _ = self._call(f"#!/bin/sh\necho '{_LOGIN_REFUSED}' >&2\nexit 1\n")
        self.assertEqual(verdict, wd.AUTH_ERROR_VERDICT)
        # The CLI's own text can repeat the credential it refused; none of it is passed on.
        self.assertNotIn("fixture", rationale)

    def test_a_refused_login_reported_with_exit_zero_is_the_same_class(self) -> None:
        verdict, _, _ = self._call(f"#!/bin/sh\necho '{_LOGIN_REFUSED}'\nexit 0\n")
        self.assertEqual(verdict, wd.AUTH_ERROR_VERDICT)

    def test_another_failed_exit_keeps_its_exit_code_class(self) -> None:
        verdict, _, _ = self._call("#!/bin/sh\necho 'upstream unavailable' >&2\nexit 3\n")
        self.assertEqual(verdict, "error:haiku-exit-3")

    def test_an_answer_that_mentions_a_login_error_is_still_a_verdict(self) -> None:
        verdict, _, _ = self._call(
            "#!/bin/sh\nprintf 'VERDICT: duplicate\\nRATIONALE: both cover HTTP 401\\n'\n"
        )
        self.assertEqual(verdict, "duplicate")

    def test_a_malformed_answer_that_mentions_a_login_error_is_no_verdict(self) -> None:
        # The answer's text follows the two notes, so a login error in it is their subject.
        answers = {
            "bold verdict line": "**VERDICT:** duplicate\\nRATIONALE: both cover HTTP 401\\n",
            "preamble": "Both notes explain API Error: 401.\\n",
        }
        for name, answer in answers.items():
            with self.subTest(name):
                verdict, _, _ = self._call(f"#!/bin/sh\nprintf '{answer}'\n")
                self.assertEqual(verdict, "error:no-verdict")


class FailedCallHandlingTest(_TmpCase):
    """run_dedup over three notes whose three pairs all need a model verdict."""

    def setUp(self) -> None:
        super().setUp()
        self._write_notes("fixture-pair-red", "fixture-pair-green", "fixture-pair-blue")

    def _run(self, verdicts: list[str], **kwargs: object) -> tuple[wd.DedupResult, mock.Mock]:
        answers = [(verdict, "stand-in", "either") for verdict in verdicts]
        with (
            mock.patch.object(wd, "_call_haiku_dedup", side_effect=answers) as call,
            redirect_stderr(io.StringIO()),
        ):
            result = wd.run_dedup(
                wiki_root=self.tmp / "absent",
                notes_dir=self.notes,
                verified_hashes_path=self.verified,
                **kwargs,
            )
        return result, call

    def test_a_refused_login_stops_the_calls_and_leaves_every_pair_unverified(self) -> None:
        result, call = self._run([wd.AUTH_ERROR_VERDICT])

        self.assertEqual(call.call_count, 1)
        self.assertEqual(result.llm_calls_used, 1)
        self.assertEqual(result.llm_errors, {"auth": 1})
        self.assertEqual(result.not_verified, 3)
        self.assertFalse(self.verified.exists())
        self.assertEqual(
            [line.split(":")[0] for line in result.errors], ["llm-call-failed", "login-failed"]
        )
        self.assertIn("auth x1", result.errors[0])
        self.assertIn("2 more pairs not tried", result.errors[1])

    def test_a_refused_login_after_a_verdict_keeps_that_verdict(self) -> None:
        result, call = self._run(["not-duplicate", wd.AUTH_ERROR_VERDICT])

        self.assertEqual(call.call_count, 2)
        self.assertEqual(result.llm_errors, {"auth": 1})
        self.assertEqual(result.not_verified, 2)
        self.assertEqual(len(wd.load_verified_hashes(self.verified)), 1)

    def test_other_failures_are_counted_by_class_and_the_next_pair_is_still_tried(self) -> None:
        result, call = self._run(["error:haiku-timeout", "error:haiku-exit-3", "not-duplicate"])

        self.assertEqual(call.call_count, 3)
        self.assertEqual(result.llm_errors, {"haiku-timeout": 1, "haiku-exit-3": 1})
        # Two pairs got no verdict; the third did and is stored.
        self.assertEqual(result.not_verified, 2)
        self.assertEqual(len(wd.load_verified_hashes(self.verified)), 1)
        self.assertEqual(
            result.errors,
            [
                "llm-call-failed: haiku-exit-3 x1 (no verdict stored)",
                "llm-call-failed: haiku-timeout x1 (no verdict stored)",
            ],
        )

    def test_a_missing_cli_is_one_class_whatever_its_path(self) -> None:
        result, _ = self._run(["error:claude-cli-missing:/opt/fixture/claude"], max_llm_calls=1)

        self.assertEqual(result.llm_errors, {"claude-cli-missing": 1})

    def test_a_failed_pair_is_tried_again_in_the_next_cycle(self) -> None:
        self._run(["error:haiku-timeout", "not-duplicate", "not-duplicate"])

        result, call = self._run(["not-duplicate"])

        self.assertEqual(call.call_count, 1)
        self.assertEqual((result.llm_errors, result.not_verified), ({}, 0))
        self.assertEqual(len(wd.load_verified_hashes(self.verified)), 3)

    def test_pairs_past_the_call_limit_keep_their_own_notice(self) -> None:
        result, _ = self._run(["error:no-verdict"], max_llm_calls=1)

        # One failed call, two pairs past the limit: three pairs without a verdict.
        self.assertEqual(result.not_verified, 3)
        self.assertEqual(
            result.errors[0],
            "cost-guard: LLM call limit 1 reached; 2 pairs not LLM-verified (drain next cycle)",
        )

    def test_a_clean_run_reports_no_failed_call(self) -> None:
        result, _ = self._run(["not-duplicate"] * 3)

        self.assertEqual((result.llm_errors, result.not_verified, result.errors), ({}, 0, []))

    def test_a_refused_login_does_not_stop_a_proposal_that_needs_no_model(self) -> None:
        # Two notes with the same words in their names: the heuristic alone settles this pair.
        self._write_notes("same-words-here", "here-same-words")

        result, _ = self._run([wd.AUTH_ERROR_VERDICT])

        self.assertEqual([p.llm_verdict for p in result.proposals], ["duplicate"])
        self.assertEqual(result.llm_errors, {"auth": 1})


class ReportShapeTest(_TmpCase):
    def test_the_report_names_the_failed_calls_and_whether_a_token_was_held(self) -> None:
        for held in (True, False):
            with self.subTest(held=held):
                env = {_TOKEN_ENV: "fixture-value"} if held else {}
                with mock.patch.dict(os.environ, env), redirect_stderr(io.StringIO()):
                    if not held:
                        os.environ.pop(_TOKEN_ENV, None)
                    result = wd.run_dedup(
                        wiki_root=self.tmp / "absent", notes_dir=self.notes, skip_llm=True
                    )
                payload = wd.dedup_result_to_dict(result)
                self.assertEqual(payload["has_headless_token"], held)
                self.assertEqual(payload["llm_errors"], {})
                self.assertNotIn("fixture-value", json.dumps(payload))

    def test_a_refused_login_names_whether_a_token_was_held(self) -> None:
        self._write_notes("fixture-pair-red", "fixture-pair-green")
        answer = [(wd.AUTH_ERROR_VERDICT, "stand-in", "either")]
        for held, expected in ((True, "a headless token was held"), (False, "no headless token")):
            with self.subTest(held=held):
                env = {_TOKEN_ENV: "fixture-value"} if held else {}
                with (
                    mock.patch.dict(os.environ, env),
                    mock.patch.object(wd, "_call_haiku_dedup", side_effect=answer),
                    redirect_stderr(io.StringIO()) as stderr,
                ):
                    if not held:
                        os.environ.pop(_TOKEN_ENV, None)
                    result = wd.run_dedup(
                        wiki_root=self.tmp / "absent",
                        notes_dir=self.notes,
                        verified_hashes_path=None,
                    )
                self.assertIn(expected, result.errors[-1])
                self.assertIn("login-failed", stderr.getvalue())
                self.assertNotIn("fixture-value", stderr.getvalue() + json.dumps(result.errors))


if __name__ == "__main__":
    unittest.main()
