"""Loader test for the daemon per-call budget-cap SoT (hooks/daemon_config.py).

The consumer end was previously untested: the autoagent loop and the wiki loop
both read the per-call ``--max-budget-usd`` ceiling + worker model id via
``load_daemon_config`` and pass the values VERBATIM to ``claude -p
--max-budget-usd <value>``. A regression in the fallback policy (raising on a
missing/corrupt file, dropping a key, or float-coercing the decimal string)
would either break import for the ~7 test modules that import daemon_cycle.py
at collection time, or silently mis-budget every worker call. Protected
invariants:

(1) the live config read yields exactly the contract keys, all str — the 3
    model/budget keys non-empty, the 4 tier knobs possibly "" (unset);
(2) every degradation branch (missing file / corrupt JSON / non-dict payload /
    missing key / non-string value / empty-string value) falls back per-key
    WITHOUT raising — a partially-valid file still contributes its good keys;
(3) the ``_comment`` documentation key is ignored (never leaks into output);
(4) the values are STRINGS in 2-decimal form ('10.00', not 10 or 10.0) — the
    CLI consumes the decimal as-is, so a float re-serialize would drift;
(5) the module-level constants (WORKER_MAX_BUDGET_USD / PRE_VERIFY_MAX_BUDGET_USD
    / WORKER_MODEL / TIER_KNOBS) — the names the daemon binds to — equal the
    loaded values;
(6) a tier knob resolves to its value only when accepted; any other set value
    resolves to unset AND is named in KNOB_ERRORS, so the daemon can fail loud
    instead of silently running at the default tier;
(7) the monitor (model-config-consts.ts) accepts exactly the effort levels and
    output-cap shape this loader accepts — the monitor writes the file read here.
(8) a file that exists but cannot be used (invalid JSON, not an object) is named
    in CONFIG_FILE_ERROR so the daemon can fail the cycle; a missing file is not.

No database needed. Each error-branch case writes a throwaway config into a
TemporaryDirectory and passes it via the ``path`` injection arg.

Run with either runner:
    uv run --with pytest pytest hooks/test/test_daemon_config_loader.py -v
    python3 -m unittest hooks.test.test_daemon_config_loader -v

CID: 2026-06-13T0500_session-test-audit_e9b4
"""

from __future__ import annotations

import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path

_HOOKS_ROOT = Path(__file__).resolve().parent.parent
# monitor module that writes daemon-config.json + words its rejected values
_MONITOR_CONSTS_PATH = _HOOKS_ROOT.parent / "monitor" / "src" / "server" / "model-config-consts.ts"

# daemon_config lives in the hooks dir under a plain (non-dashed) name — direct
# import once the hooks dir is on sys.path, matching the daemon's own insert.
if str(_HOOKS_ROOT) not in sys.path:
    sys.path.insert(0, str(_HOOKS_ROOT))

import daemon_config as dc  # noqa: E402 — sys.path insert immediately above

# all: every key the loader returns · non_empty: the keys whose fallback is never ""
# (hand-written oracle, deliberately not derived from _FALLBACK)
_CONTRACT_KEYS = {
    "all": (
        "worker_max_budget_usd",
        "pre_verify_max_budget_usd",
        "worker_model",
        "worker_effort",
        "pre_verify_effort",
        "worker_max_output_tokens",
        "pre_verify_max_output_tokens",
        "cycle_max_budget_usd",
        "cycle_max_agents",
    ),
    "non_empty": (
        "worker_max_budget_usd",
        "pre_verify_max_budget_usd",
        "worker_model",
        "cycle_max_agents",
    ),
}

_ABSENT = object()

_scratch_root: Path | None = None


def setUpModule() -> None:
    global _scratch_root
    scratch = tempfile.TemporaryDirectory(prefix="ga-daemon-config-loader-")
    unittest.addModuleCleanup(scratch.cleanup)
    _scratch_root = Path(scratch.name)


def _create_scratch_dir() -> Path:
    # One dir per call → no two cases share a config path; the module cleanup removes them all.
    return Path(tempfile.mkdtemp(dir=_scratch_root))


def _write_config(payload: object) -> Path:
    """Serialize ``payload`` to a throwaway config file, returning its path.

    Non-dict / non-JSON payloads are passed through json.dumps so the loader's
    own json.loads sees a valid-JSON-but-wrong-shape document; a raw corrupt
    string is written verbatim via the ``raw_text`` escape hatch below.
    """
    tmp = _create_scratch_dir() / "daemon-config.json"
    tmp.write_text(json.dumps(payload), encoding="utf-8")
    return tmp


def _write_raw(raw_text: str) -> Path:
    tmp = _create_scratch_dir() / "daemon-config.json"
    tmp.write_text(raw_text, encoding="utf-8")
    return tmp


class LiveConfigReadTest(unittest.TestCase):
    """The default (live) read — the path the daemon actually exercises."""

    def test_live_read_yields_exactly_the_contract_keys(self) -> None:
        out = dc.load_daemon_config()
        self.assertEqual(set(out.keys()), set(_CONTRACT_KEYS["all"]))

    def test_live_values_are_strings_and_model_budget_values_non_empty(self) -> None:
        out = dc.load_daemon_config()
        for key in _CONTRACT_KEYS["all"]:
            self.assertIsInstance(out[key], str, f"{key} must be str")
        for key in _CONTRACT_KEYS["non_empty"]:
            self.assertTrue(out[key], f"{key} must be non-empty")

    def test_budget_values_are_string_decimals_not_floats(self) -> None:
        # The CLI consumes the decimal verbatim — a float-coerced value would
        # re-serialize without the trailing zero and drift from the contract.
        out = dc.load_daemon_config()
        for key in ("worker_max_budget_usd", "pre_verify_max_budget_usd"):
            self.assertIsInstance(out[key], str)
            # parseable as a float, yet retained as a string token
            float(out[key])
            self.assertNotIsInstance(out[key], float)


class FallbackBranchTest(unittest.TestCase):
    """Every degradation path returns the fallback literals without raising."""

    def test_missing_file_returns_full_fallback(self) -> None:
        missing = Path(tempfile.mkdtemp()) / "does-not-exist.json"
        out = dc.load_daemon_config(path=missing)
        self.assertEqual(out, dict(dc._FALLBACK))

    def test_corrupt_json_returns_full_fallback_and_warns(self) -> None:
        path = _write_raw("{ this is not json ")
        buf = io.StringIO()
        with redirect_stderr(buf):
            out = dc.load_daemon_config(path=path)
        self.assertEqual(out, dict(dc._FALLBACK))
        self.assertIn("daemon-config", buf.getvalue())

    def test_non_dict_payload_returns_full_fallback_and_warns(self) -> None:
        path = _write_config(["not", "a", "dict"])
        buf = io.StringIO()
        with redirect_stderr(buf):
            out = dc.load_daemon_config(path=path)
        self.assertEqual(out, dict(dc._FALLBACK))
        self.assertIn("daemon-config", buf.getvalue())

    def test_missing_key_degrades_only_that_key(self) -> None:
        # Two valid keys + one absent → the absent one falls back, others honored.
        path = _write_config(
            {
                "worker_max_budget_usd": "1.25",
                "pre_verify_max_budget_usd": "1.25",
                # worker_model intentionally absent
            }
        )
        out = dc.load_daemon_config(path=path)
        self.assertEqual(out["worker_max_budget_usd"], "1.25")
        self.assertEqual(out["pre_verify_max_budget_usd"], "1.25")
        self.assertEqual(out["worker_model"], dc._FALLBACK["worker_model"])

    def test_non_string_value_degrades_to_fallback(self) -> None:
        # A JSON number (the most likely human mistake) must NOT be accepted —
        # it would break the verbatim-string CLI contract.
        path = _write_config(
            {
                "worker_max_budget_usd": 0.5,  # number, not "0.50"
                "pre_verify_max_budget_usd": "0.75",
                "worker_model": "claude-haiku-4-5",
            }
        )
        out = dc.load_daemon_config(path=path)
        self.assertEqual(out["worker_max_budget_usd"], dc._FALLBACK["worker_max_budget_usd"])
        self.assertEqual(out["pre_verify_max_budget_usd"], "0.75")

    def test_empty_string_value_degrades_to_fallback(self) -> None:
        path = _write_config(
            {
                "worker_max_budget_usd": "",
                "pre_verify_max_budget_usd": "0.60",
                "worker_model": "claude-haiku-4-5",
            }
        )
        out = dc.load_daemon_config(path=path)
        self.assertEqual(out["worker_max_budget_usd"], dc._FALLBACK["worker_max_budget_usd"])
        self.assertEqual(out["pre_verify_max_budget_usd"], "0.60")

    def test_comment_key_is_ignored(self) -> None:
        path = _write_config(
            {
                "_comment": "documentation only",
                "worker_max_budget_usd": "0.50",
                "pre_verify_max_budget_usd": "0.50",
                "worker_model": "claude-haiku-4-5",
            }
        )
        out = dc.load_daemon_config(path=path)
        self.assertNotIn("_comment", out)
        self.assertEqual(set(out.keys()), set(_CONTRACT_KEYS["all"]))


class ConsumerBindingTest(unittest.TestCase):
    """The module constants the daemon imports must equal the loaded values."""

    def test_module_constants_match_loaded_config(self) -> None:
        loaded = dc.load_daemon_config()
        self.assertEqual(dc.WORKER_MAX_BUDGET_USD, loaded["worker_max_budget_usd"])
        self.assertEqual(dc.PRE_VERIFY_MAX_BUDGET_USD, loaded["pre_verify_max_budget_usd"])
        self.assertEqual(dc.WORKER_MODEL, loaded["worker_model"])
        for role in ("worker", "pre_verify"):
            for field in dc.TierKnobs._fields:
                with self.subTest(role=role, field=field):
                    self.assertEqual(
                        getattr(dc.TIER_KNOBS[role], field), loaded[f"{role}_{field}"]
                    )

    def test_module_constants_are_non_empty_strings(self) -> None:
        for value in (dc.WORKER_MAX_BUDGET_USD, dc.PRE_VERIFY_MAX_BUDGET_USD, dc.WORKER_MODEL):
            self.assertIsInstance(value, str)
            self.assertTrue(value)


class WorkerModelFallbackTest(unittest.TestCase):
    """The absent-config worker-model fallback.

    SUPERSEDES the former T13 alias-de-scope assertions, which required an
    UNPINNED family alias with no digit in it. The replacement requirement — an
    id the pricing SoT can actually price — is strictly stronger; the rationale
    for retiring the alias policy is at ``daemon_config._FALLBACK``.
    """

    def test_absent_config_falls_back_to_a_concrete_priceable_id(self) -> None:
        missing = Path(tempfile.mkdtemp()) / "does-not-exist.json"
        model = dc.load_daemon_config(path=missing)["worker_model"]
        self.assertNotIn(
            model,
            {"haiku", "sonnet", "opus"},
            "fallback must not be a bare alias — the monitor rejects those and "
            "pricing.json cannot price them",
        )
        pricing = json.loads(
            (Path(dc.__file__).parent / "pricing.json").read_text(encoding="utf-8")
        )
        models = pricing.get("models", pricing)
        self.assertIn(
            model,
            models,
            f"fallback {model!r} has no hooks/pricing.json row — the loop's spend "
            f"would be uncosted",
        )

    def test_absent_config_fallback_is_not_a_retired_haiku_id(self) -> None:
        # The point of the retirement: a fresh install must not land on haiku.
        missing = Path(tempfile.mkdtemp()) / "does-not-exist.json"
        model = dc.load_daemon_config(path=missing)["worker_model"]
        self.assertNotIn("haiku", model, "haiku is retired for the daemon loops")

    def test_shell_seam_fallback_matches_the_python_fallback(self) -> None:
        # The two seams read the SAME daemon-config.json, so a divergent literal
        # means the shell and Python halves of one cycle run different models —
        # the drift this pair actually carried before the retirement
        # (python 'haiku' vs shell 'claude-haiku-4-5').
        shell = (
            Path(dc.__file__).resolve().parents[1] / "scripts" / "lib" / "atrium-config.sh"
        ).read_text(encoding="utf-8")
        body = shell.split("atrium_resolve_worker_model() {", 1)[1].split("\n}", 1)[0]
        self.assertIn(
            f'local model="{dc._FALLBACK["worker_model"]}"',
            body,
            "shell resolver fallback literal must equal _FALLBACK['worker_model']",
        )

    def test_config_present_model_is_honored(self) -> None:
        # The config lookup still wins when present — the daemon reads from config.
        path = _write_config(
            {
                "worker_max_budget_usd": "0.50",
                "pre_verify_max_budget_usd": "0.50",
                "worker_model": "claude-opus-4-8",
            }
        )
        self.assertEqual(dc.load_daemon_config(path=path)["worker_model"], "claude-opus-4-8")


class BudgetFloorTest(unittest.TestCase):
    """The absent-config budget floor.

    The rest of this module asserts degradation branches AGAINST ``_FALLBACK``,
    which means the floor VALUE itself was pinned by nothing — it could drift to
    any string and every other test here would stay green. These pin it.
    """

    _EXPECTED_FLOOR = "10.00"
    _BUDGET_KEYS = ("worker_max_budget_usd", "pre_verify_max_budget_usd")

    def test_floor_is_the_expected_value(self) -> None:
        for key in self._BUDGET_KEYS:
            self.assertEqual(dc._FALLBACK[key], self._EXPECTED_FLOOR, key)

    def test_floor_is_two_decimal_string_form(self) -> None:
        # Passed verbatim to `claude -p --max-budget-usd`; the monitor validates
        # the same shape (BUDGET_VALUE_PATTERN). '10' or a float 10.0 would drift.
        for key in self._BUDGET_KEYS:
            value = dc._FALLBACK[key]
            self.assertIsInstance(value, str, key)
            self.assertRegex(value, r"^\d+\.\d{2}$", key)

    def test_floor_clears_the_cli_exit_1_threshold(self) -> None:
        # Below ~0.05 the CLI exits 1 immediately, whatever the model.
        for key in self._BUDGET_KEYS:
            self.assertGreaterEqual(float(dc._FALLBACK[key]), 0.05, key)

    # The monitor.model_config domains this floor actually pins — the rows whose
    # values daemon-config.json renders into _BUDGET_KEYS. Scoped deliberately: a
    # future migration seeding some OTHER budget domain at its own legitimate value
    # is none of this test's business, and asserting over every budget.* literal in
    # every migration would red this test for that unrelated change.
    _PINNED_SEED_DOMAINS = ("budget.worker_max_usd", "budget.pre_verify_max_usd")

    def test_floor_matches_the_shipped_db_seed(self) -> None:
        # The floor's stated rationale is PARITY WITH THE DB SEED, so check it
        # against the seed rather than restating the number in prose. Raising one
        # side without the other re-opens the pre-Save/post-Save split this closes.
        migrations = (
            Path(dc.__file__).resolve().parents[1] / "monitor" / "prisma" / "migrations"
        )
        seeded: dict[str, set[str]] = {}
        for sql in migrations.glob("*/migration.sql"):
            for key, value in re.findall(
                r"\('(budget\.[a-z_]+)',\s*'([0-9]+\.[0-9]{2})'", sql.read_text(encoding="utf-8")
            ):
                seeded.setdefault(key, set()).add(value)
        for domain in self._PINNED_SEED_DOMAINS:
            # Absence FAILS rather than passing vacuously: a renamed or dropped seed
            # would otherwise silently retire the parity check it is meant to hold.
            self.assertIn(domain, seeded, f"no migration seeds {domain}")
            self.assertEqual(
                seeded[domain],
                {self._EXPECTED_FLOOR},
                f"DB seed for {domain} is {sorted(seeded[domain])}, in-code floor is "
                f"{self._EXPECTED_FLOOR} — the two must move together",
            )


class ValueRangeTest(unittest.TestCase):
    """Budget and model values read from disk follow the monitor's own write-side rules."""

    def _load(self, payload: dict[str, str]) -> tuple[dict[str, str], str]:
        buf = io.StringIO()
        with redirect_stderr(buf):
            out = dc.load_daemon_config(path=_write_config(payload))
        return out, buf.getvalue()

    def test_in_range_values_are_kept(self) -> None:
        out, err = self._load(
            {
                "worker_max_budget_usd": "0.05",
                "pre_verify_max_budget_usd": "50.00",
                "worker_model": "claude-sonnet-5[1m]",
            }
        )
        self.assertEqual(out["worker_max_budget_usd"], "0.05")
        self.assertEqual(out["pre_verify_max_budget_usd"], "50.00")
        self.assertEqual(out["worker_model"], "claude-sonnet-5[1m]")
        self.assertEqual(dc.VALUE_ERRORS, {})
        self.assertEqual(err, "")

    def test_out_of_range_or_malformed_budget_falls_back(self) -> None:
        for bad in ("99999.00", "50.01", "0.04", "10", "1.5", "-1.00", "1e3", " 1.00"):
            with self.subTest(value=bad):
                out, err = self._load({"worker_max_budget_usd": bad})
                self.assertEqual(
                    out["worker_max_budget_usd"], dc._FALLBACK["worker_max_budget_usd"]
                )
                self.assertIn("worker_max_budget_usd", dc.VALUE_ERRORS)
                self.assertIn("WARN: worker_max_budget_usd=", err)

    def test_bad_model_falls_back(self) -> None:
        for bad in ("sonnet", "Claude-Sonnet", "-x", "a b", "x" * 129, "m;rm"):
            with self.subTest(value=bad):
                out, _ = self._load({"worker_model": bad})
                self.assertEqual(out["worker_model"], dc._FALLBACK["worker_model"])
                self.assertIn("worker_model", dc.VALUE_ERRORS)

    def test_legacy_key_value_is_checked_too(self) -> None:
        out, _ = self._load({"haiku_max_budget_usd": "500.00"})
        self.assertEqual(out["worker_max_budget_usd"], dc._FALLBACK["worker_max_budget_usd"])
        self.assertIn("worker_max_budget_usd", dc.VALUE_ERRORS)

    def test_silent_load_records_without_writing(self) -> None:
        buf = io.StringIO()
        with redirect_stderr(buf):
            out = dc.load_daemon_config(
                path=_write_config({"pre_verify_max_budget_usd": "75.00"}), warn=False
            )
        self.assertEqual(out["pre_verify_max_budget_usd"], dc._FALLBACK["pre_verify_max_budget_usd"])
        self.assertIn("pre_verify_max_budget_usd", dc.VALUE_ERRORS)
        self.assertEqual(buf.getvalue(), "")

    def test_next_load_clears_previous_errors(self) -> None:
        self._load({"worker_max_budget_usd": "99.99"})
        self.assertTrue(dc.VALUE_ERRORS)
        self._load({"worker_max_budget_usd": "1.00"})
        self.assertEqual(dc.VALUE_ERRORS, {})


class LegacyKeyCompatTest(unittest.TestCase):
    """Read-side compatibility for a daemon-config.json written before the rename.

    Without this an existing install silently falls back to the in-code literals
    the moment its saved keys stop being read, discarding the operator's values.
    """

    def test_legacy_keys_are_read_when_current_keys_absent(self) -> None:
        path = _write_config(
            {
                "haiku_max_budget_usd": "1.25",
                "pre_verify_max_budget_usd": "0.50",
                "haiku_model": "claude-opus-4-8",
            }
        )
        out = dc.load_daemon_config(path=path)
        self.assertEqual(out["worker_model"], "claude-opus-4-8")
        self.assertEqual(out["worker_max_budget_usd"], "1.25")

    def test_current_key_wins_over_legacy_key(self) -> None:
        path = _write_config(
            {
                "worker_model": "claude-sonnet-4-6",
                "haiku_model": "claude-haiku-4-5",
                "worker_max_budget_usd": "2.00",
                "haiku_max_budget_usd": "9.99",
                "pre_verify_max_budget_usd": "0.50",
            }
        )
        out = dc.load_daemon_config(path=path)
        self.assertEqual(out["worker_model"], "claude-sonnet-4-6")
        self.assertEqual(out["worker_max_budget_usd"], "2.00")

    def test_legacy_read_warns_loudly(self) -> None:
        # Precondition Loud-Fail: a legacy read is a live misconfiguration, so it
        # must never be silent — the operator has to know to re-save.
        path = _write_config({"haiku_model": "claude-opus-4-8"})
        buf = io.StringIO()
        with redirect_stderr(buf):
            dc.load_daemon_config(path=path)
        self.assertIn("haiku_model", buf.getvalue())
        self.assertIn("WARN", buf.getvalue())

    def test_module_import_is_stderr_silent_on_a_misconfigured_file(self) -> None:
        # REGRESSION: the legacy WARN originally fired from the module-level
        # _CONFIG resolution, so merely IMPORTING this module printed to stderr.
        # That broke the sensitive-patterns guard CLI's byte-silent clean-path
        # contract (test_sensitive_patterns.CliExitContract), which imports this
        # transitively. Import must stay silent; the loud channels are the shell
        # seam (legacy keys) and the daemon_cycle gate (rejected tier knobs).
        rows = (
            ("legacy key", {"haiku_model": "claude-opus-4-8"}),
            ("rejected tier knob", {"worker_effort": "ultra"}),
        )
        for name, payload in rows:
            with self.subTest(name):
                res = subprocess.run(
                    [sys.executable, "-c", "import daemon_config"],
                    cwd=str(Path(dc.__file__).parent),
                    env={**os.environ, "DAEMON_CONFIG": str(_write_config(payload))},
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(
                    res.stderr, "", "importing daemon_config must not write to stderr"
                )

    def test_legacy_keys_in_use_is_exposed_for_callers(self) -> None:
        # The silent import still has to make the fact retrievable.
        path = _write_config({"haiku_model": "claude-opus-4-8"})
        dc.load_daemon_config(path=path, warn=False)
        self.assertIn("haiku_model", dc.LEGACY_KEYS_IN_USE)
        clean = _write_config(
            {
                "worker_model": "claude-sonnet-4-6",
                "worker_max_budget_usd": "0.50",
                "pre_verify_max_budget_usd": "0.50",
            }
        )
        dc.load_daemon_config(path=clean, warn=False)
        self.assertEqual(dc.LEGACY_KEYS_IN_USE, ())

    def test_no_warning_when_no_legacy_key_present(self) -> None:
        path = _write_config(
            {
                "worker_model": "claude-sonnet-4-6",
                "worker_max_budget_usd": "0.50",
                "pre_verify_max_budget_usd": "0.50",
            }
        )
        buf = io.StringIO()
        with redirect_stderr(buf):
            dc.load_daemon_config(path=path)
        self.assertEqual(buf.getvalue(), "")


class TierKnobTest(unittest.TestCase):
    """A tier knob resolves to its value only when it is in the accepted set.

    Every other set value resolves to unset ("") AND is named in KNOB_ERRORS —
    the CLI ignores a bad --effort / output cap with exit 0, so a value passed
    through would degrade silently.
    """

    # (row name, knob field, raw value, outcome) — run against both roles' keys
    _ROWS = (
        ("absent", "effort", _ABSENT, "unset"),
        ("json null", "effort", None, "unset"),
        ("empty string", "effort", "", "unset"),
        ("level low", "effort", "low", "accepted"),
        ("level medium", "effort", "medium", "accepted"),
        ("level high", "effort", "high", "accepted"),
        ("level xhigh", "effort", "xhigh", "accepted"),
        ("level max", "effort", "max", "accepted"),
        ("uppercase level", "effort", "HIGH", "rejected"),
        ("unknown level", "effort", "ultra", "rejected"),
        ("padded level", "effort", " high", "rejected"),
        ("json number tier", "effort", 3, "rejected"),
        ("cap absent", "max_output_tokens", _ABSENT, "unset"),
        ("cap empty string", "max_output_tokens", "", "unset"),
        ("cap typical", "max_output_tokens", "16000", "accepted"),
        ("cap lower bound", "max_output_tokens", "1", "accepted"),
        ("cap upper bound", "max_output_tokens", "999999", "accepted"),
        ("cap zero", "max_output_tokens", "0", "rejected"),
        ("cap negative", "max_output_tokens", "-1", "rejected"),
        ("cap decimal", "max_output_tokens", "1.5", "rejected"),
        ("cap leading zero", "max_output_tokens", "0123", "rejected"),
        ("cap above the digit ceiling", "max_output_tokens", "1234567", "rejected"),
        ("cap not a number", "max_output_tokens", "abc", "rejected"),
        ("cap trailing newline", "max_output_tokens", "16000\n", "rejected"),
        ("cap json number", "max_output_tokens", 16000, "rejected"),
    )

    def test_a_knob_resolves_only_to_an_accepted_value_and_names_every_rejection(
        self,
    ) -> None:
        for name, field, raw, outcome in self._ROWS:
            for role in ("worker", "pre_verify"):
                key = f"{role}_{field}"
                with self.subTest(name, key=key):
                    payload = {} if raw is _ABSENT else {key: raw}
                    out = dc.load_daemon_config(path=_write_config(payload), warn=False)
                    self.assertEqual(out[key], raw if outcome == "accepted" else "")
                    if outcome == "rejected":
                        self.assertIn(key, dc.KNOB_ERRORS)
                        quoted = json.dumps(raw, ensure_ascii=False, separators=(",", ":"))
                        self.assertIn(quoted, dc.KNOB_ERRORS[key])
                    else:
                        self.assertNotIn(key, dc.KNOB_ERRORS)

    def test_rejected_knobs_leave_the_model_and_budget_keys_intact(self) -> None:
        path = _write_config(
            {
                "worker_model": "claude-opus-4-8",
                "worker_max_budget_usd": "1.25",
                "pre_verify_max_budget_usd": "0.75",
                "worker_effort": "ultra",
                "pre_verify_max_output_tokens": 0,
            }
        )
        out = dc.load_daemon_config(path=path, warn=False)
        self.assertEqual(
            (out["worker_model"], out["worker_max_budget_usd"], out["pre_verify_max_budget_usd"]),
            ("claude-opus-4-8", "1.25", "0.75"),
        )
        self.assertEqual(set(dc.KNOB_ERRORS), {"worker_effort", "pre_verify_max_output_tokens"})

    def test_each_load_reports_only_its_own_rejections(self) -> None:
        rejected = _write_config({"pre_verify_effort": "ultra"})
        later_loads = (
            ("missing file", _create_scratch_dir() / "does-not-exist.json"),
            ("corrupt file", _write_raw("{ not json")),
            ("clean file", _write_config({"pre_verify_effort": "high"})),
        )
        for name, later in later_loads:
            with self.subTest(name):
                dc.load_daemon_config(path=rejected, warn=False)
                with redirect_stderr(io.StringIO()):
                    dc.load_daemon_config(path=later, warn=False)
                self.assertEqual(dc.KNOB_ERRORS, {})

    # (row name, knob key, raw value, JSON.stringify form of raw) — the monitor's
    # getTierFileValue quotes a rejected value with JSON.stringify: compact, non-ASCII
    # as-is, a lone surrogate escaped
    _MONITOR_QUOTED_ROWS = (
        ("ascii level", "worker_effort", "ultra", '"ultra"'),
        ("non-ascii level", "worker_effort", "é", '"é"'),
        ("lone surrogate level", "worker_effort", "\ud800", '"\\ud800"'),
        ("json list tier", "pre_verify_effort", ["a", "b"], '["a","b"]'),
        ("json object tier", "worker_effort", {"a": 1}, '{"a":1}'),
        ("cap json list", "worker_max_output_tokens", ["16000", "1"], '["16000","1"]'),
    )

    def test_a_rejection_reason_reads_exactly_as_the_monitor_row_reason(self) -> None:
        # oracle = the monitor's wording (model-config-consts.ts) → a one-sided reword fails
        consts = _MONITOR_CONSTS_PATH.read_text(encoding="utf-8")
        levels = re.search(r"export const EFFORT_LEVELS = \[([^\]]*)\] as const;", consts)
        tails = re.search(r"const TIER_FILE_REJECT_TAIL\b[^{]*\{(.*?)^\};", consts, re.M | re.S)
        infix = re.search(
            r"reason: `\$\{JSON\.stringify\(raw\)\}([^`$]*)\$\{TIER_FILE_REJECT_TAIL\[def\.kind\]\}`",
            consts,
        )
        self.assertIsNotNone(levels, "EFFORT_LEVELS literal not found in model-config-consts.ts")
        self.assertIsNotNone(tails, "TIER_FILE_REJECT_TAIL not found in model-config-consts.ts")
        self.assertIsNotNone(infix, "getTierFileValue reason template not found")
        joined = ", ".join(re.findall(r'"([^"]*)"', levels.group(1)))
        tail_of = {
            kind: (template or plain).replace('${EFFORT_LEVELS.join(", ")}', joined)
            for kind, template, plain in re.findall(
                r'^\s*"?([\w-]+)"?: (?:`([^`]*)`|"([^"]*)"),$', tails.group(1), re.M
            )
        }
        self.assertEqual(set(tail_of), {"effort", "output-cap"})
        for name, key, raw, quoted in self._MONITOR_QUOTED_ROWS:
            with self.subTest(name, key=key):
                dc.load_daemon_config(path=_write_config({key: raw}), warn=False)
                kind = "output-cap" if key.endswith("_max_output_tokens") else "effort"
                self.assertEqual(dc.KNOB_ERRORS[key], f"{quoted}{infix.group(1)}{tail_of[kind]}")

    def test_the_monitor_accepts_exactly_the_levels_and_cap_shape_the_loader_accepts(
        self,
    ) -> None:
        # The monitor writes the file this loader reads, so a value one side accepts
        # and the other rejects stops every daemon cycle (or hides a usable tier).
        consts = _MONITOR_CONSTS_PATH.read_text(encoding="utf-8")
        levels = re.search(r"export const EFFORT_LEVELS = \[([^\]]*)\] as const;", consts)
        cap = re.search(r"export const OUTPUT_CAP_PATTERN = /\^(.*)\$/;", consts)
        self.assertIsNotNone(levels, "EFFORT_LEVELS literal not found in model-config-consts.ts")
        self.assertIsNotNone(cap, "OUTPUT_CAP_PATTERN literal not found in model-config-consts.ts")
        self.assertEqual(tuple(re.findall(r'"([^"]*)"', levels.group(1))), dc.EFFORT_LEVELS)
        # JS /^…$/ without flags anchors the whole string, as the loader's fullmatch does.
        self.assertEqual(cap.group(1), dc._OUTPUT_CAP_PATTERN.pattern)


class MonitorValueRuleParityTest(unittest.TestCase):
    """The loader's budget and model copies stay equal to the monitor's write-side rules."""

    # The monitor writes daemon-config.json and this loader reads it; a value one side
    # accepts and the other rejects stops the daemon's calls or hides a usable setting.
    def setUp(self) -> None:
        self.consts = _MONITOR_CONSTS_PATH.read_text(encoding="utf-8")

    def _literal(self, pattern: str) -> str:
        found = re.search(pattern, self.consts, re.M)
        self.assertIsNotNone(found, f"{pattern!r} not found in model-config-consts.ts")
        return found.group(1)

    def test_the_budget_range_equals_the_monitors(self) -> None:
        low = self._literal(r"^export const BUDGET_MIN_USD = ([0-9.]+);$")
        high = self._literal(r"^export const BUDGET_MAX_USD = ([0-9.]+);$")
        self.assertEqual(dc._BUDGET_MIN_USD, float(low))
        self.assertEqual(dc._BUDGET_MAX_USD, float(high))

    def test_the_budget_shape_equals_the_monitors_pattern_and_digit_limit(self) -> None:
        # The monitor checks the shape and the integer-digit limit in two steps; the
        # loader's one pattern carries both, so it is rebuilt from the monitor's two values.
        shape = self._literal(r"^export const BUDGET_VALUE_PATTERN = /\^(.*)\$/;$")
        digits = self._literal(r"^export const BUDGET_MAX_INTEGER_DIGITS = ([0-9]+);$")
        self.assertEqual(shape, r"\d+\.\d{2}")
        self.assertEqual(dc._BUDGET_PATTERN.pattern, rf"[0-9]{{1,{digits}}}\.[0-9]{{2}}")

    def test_the_rejected_alias_words_equal_the_monitors(self) -> None:
        words = self._literal(
            r"^export const REJECTED_ALIAS_VALUES: ReadonlySet<string> = new Set\(\[([^\]]*)\]\);$"
        )
        self.assertEqual(frozenset(re.findall(r'"([^"]*)"', words)), dc._REJECTED_MODEL_ALIASES)

    def test_the_model_id_pattern_accepts_exactly_what_the_monitors_accepts(self) -> None:
        # JS /^…$/ without flags anchors the whole string, as the loader's fullmatch does.
        # The two sources differ only in how "[" is written inside the class, so the
        # monitor's source is compiled here and the two are compared by what they accept.
        source = self._literal(r"^export const FREE_TEXT_MODEL_PATTERN = /\^(.*)\$/;$")
        monitor_pattern = re.compile(source)
        for value in (
            "claude-opus-4-8",
            "claude-opus-4-8[1m]",
            "a",
            "0",
            "a" * 128,
            "a" * 129,
            "",
            "Claude",
            "-leading-dash",
            "[1m]",
            "claude opus",
            "claude_opus",
            "claude/opus",
            "claude-opus\n",
            "opus",
        ):
            with self.subTest(value=value):
                self.assertEqual(
                    monitor_pattern.fullmatch(value) is not None,
                    dc._MODEL_PATTERN.fullmatch(value) is not None,
                )


class CostTierRuleTextTest(unittest.TestCase):
    """T13 AC1 — the Cost-Tier rule text is labeled a judgment heuristic and cites
    the daemon's configuration-read mechanism."""

    _RULE_PATH = _HOOKS_ROOT.parent / "skills" / "glass-atrium-ops-orchestrator-role.md"

    @unittest.skipUnless(
        _RULE_PATH.exists(), "glass-atrium-ops-orchestrator-role.md not present in this tree"
    )
    def test_cost_tier_section_labeled_heuristic_and_cites_mechanism(self) -> None:
        rule = self._RULE_PATH.read_text(encoding="utf-8")
        self.assertIn("### Cost-Tier Selection", rule)
        section = rule.split("### Cost-Tier Selection", 1)[1].split("###", 1)[0]
        self.assertIn(
            "judgment heuristic", section, "table must be labeled a judgment heuristic"
        )
        self.assertIn(
            "daemon_config.py", section, "must cite the daemon config-read mechanism"
        )
        self.assertIn(
            "falls back to a pinned worker-model id",
            section,
            "must state the pinned worker-model-id fallback",
        )


class CycleBudgetTest(unittest.TestCase):
    """cycle_max_budget_usd: unset → "" (no ceiling); 2-decimal → kept; anything else → "0.00" + named."""

    def test_unset_means_no_ceiling(self) -> None:
        for payload in ({}, {"cycle_max_budget_usd": ""}):
            out = dc.load_daemon_config(_write_config(payload))
            self.assertEqual(out["cycle_max_budget_usd"], "")
            self.assertEqual(dc.CYCLE_BUDGET_ERROR, "")

    def test_a_two_decimal_string_is_kept_verbatim(self) -> None:
        out = dc.load_daemon_config(_write_config({"cycle_max_budget_usd": "40.00"}))
        self.assertEqual(out["cycle_max_budget_usd"], "40.00")
        self.assertEqual(dc.CYCLE_BUDGET_ERROR, "")

    def test_a_malformed_value_fails_closed_and_is_named(self) -> None:
        for bad in ("40", "forty", 40, 40.0, "-1.00"):
            with self.subTest(bad=bad):
                out = dc.load_daemon_config(_write_config({"cycle_max_budget_usd": bad}))
                self.assertEqual(out["cycle_max_budget_usd"], "0.00")
                self.assertIn("is not a valid cycle budget", dc.CYCLE_BUDGET_ERROR)

    def test_the_error_clears_on_the_next_load(self) -> None:
        dc.load_daemon_config(_write_config({"cycle_max_budget_usd": "x"}))
        dc.load_daemon_config(_write_config({}))
        self.assertEqual(dc.CYCLE_BUDGET_ERROR, "")


class CycleAgentCapTest(unittest.TestCase):
    """cycle_max_agents: unset → the default count; a count (string or JSON int) → its string,
    "0" = no cap; anything else → the default count + named."""

    def test_the_default_is_a_small_positive_cap(self) -> None:
        # hand-written: a changed default is a behaviour change the owner signs off on
        self.assertEqual(dc.DEFAULT_CYCLE_MAX_AGENTS, 5)
        self.assertEqual(dc._FALLBACK["cycle_max_agents"], "5")

    def test_unset_means_the_default_cap(self) -> None:
        for payload in ({}, {"cycle_max_agents": ""}, {"cycle_max_agents": None}):
            with self.subTest(payload=payload):
                out = dc.load_daemon_config(_write_config(payload))
                self.assertEqual(out["cycle_max_agents"], "5")
                self.assertEqual(dc.CYCLE_AGENTS_ERROR, "")

    def test_a_missing_file_means_the_default_cap(self) -> None:
        out = dc.load_daemon_config(_create_scratch_dir() / "does-not-exist.json")
        self.assertEqual(out["cycle_max_agents"], "5")
        self.assertEqual(dc.CYCLE_AGENTS_ERROR, "")

    def test_a_count_is_kept_as_its_string(self) -> None:
        for given, kept in (("1", "1"), ("12", "12"), ("999", "999"), (3, "3"), (999, "999")):
            with self.subTest(given=given):
                out = dc.load_daemon_config(_write_config({"cycle_max_agents": given}))
                self.assertEqual(out["cycle_max_agents"], kept)
                self.assertEqual(dc.CYCLE_AGENTS_ERROR, "")

    def test_zero_restores_no_cap(self) -> None:
        for given in ("0", 0):
            with self.subTest(given=given):
                out = dc.load_daemon_config(_write_config({"cycle_max_agents": given}))
                self.assertEqual(out["cycle_max_agents"], "0")
                self.assertEqual(dc.CYCLE_AGENTS_ERROR, "")

    def test_a_malformed_value_keeps_the_default_and_is_named(self) -> None:
        for bad in ("five", "-1", -1, "1000", 1000, "05", "3.0", 3.5, True, False, [3], {"n": 3}, " 3"):
            with self.subTest(bad=bad):
                out = dc.load_daemon_config(_write_config({"cycle_max_agents": bad}))
                self.assertEqual(out["cycle_max_agents"], "5")
                self.assertIn("is not a valid agent cap", dc.CYCLE_AGENTS_ERROR)
                self.assertIn("or 0 for no cap", dc.CYCLE_AGENTS_ERROR)

    def test_the_error_quotes_the_value_as_written(self) -> None:
        dc.load_daemon_config(_write_config({"cycle_max_agents": "five"}))
        self.assertTrue(dc.CYCLE_AGENTS_ERROR.startswith('"five" is not a valid agent cap'))
        dc.load_daemon_config(_write_config({"cycle_max_agents": True}))
        self.assertTrue(dc.CYCLE_AGENTS_ERROR.startswith("true is not a valid agent cap"))

    def test_the_error_clears_on_the_next_load(self) -> None:
        dc.load_daemon_config(_write_config({"cycle_max_agents": "x"}))
        dc.load_daemon_config(_write_config({}))
        self.assertEqual(dc.CYCLE_AGENTS_ERROR, "")

    def test_the_cap_does_not_disturb_the_budget_ceiling(self) -> None:
        out = dc.load_daemon_config(
            _write_config({"cycle_max_agents": "x", "cycle_max_budget_usd": "40.00"})
        )
        self.assertEqual(out["cycle_max_budget_usd"], "40.00")
        self.assertEqual(dc.CYCLE_BUDGET_ERROR, "")


class ConfigFileErrorTest(unittest.TestCase):
    """A file that exists but cannot be used is named in CONFIG_FILE_ERROR; a missing one is not."""

    def _load(self, path: Path) -> dict[str, str]:
        with redirect_stderr(io.StringIO()):
            return dc.load_daemon_config(path, warn=False)

    def test_a_json_syntax_error_is_named_and_drops_the_ceiling(self) -> None:
        out = self._load(_write_raw('{"cycle_max_budget_usd": "40.00" "worker_model": "x"}'))
        self.assertEqual(out, dict(dc._FALLBACK))
        self.assertEqual(out["cycle_max_budget_usd"], "")
        self.assertTrue(dc.CONFIG_FILE_ERROR.startswith("JSONDecodeError: "), dc.CONFIG_FILE_ERROR)

    def test_a_non_object_payload_is_named(self) -> None:
        self._load(_write_config(["cycle_max_budget_usd", "40.00"]))
        self.assertEqual(dc.CONFIG_FILE_ERROR, "the file is not a JSON object")

    def test_a_missing_or_valid_file_is_not_an_error(self) -> None:
        for name, path in (
            ("missing", _create_scratch_dir() / "does-not-exist.json"),
            ("valid", _write_config({"cycle_max_budget_usd": "40.00"})),
        ):
            with self.subTest(name):
                self._load(_write_raw("{ not json"))
                self._load(path)
                self.assertEqual(dc.CONFIG_FILE_ERROR, "")


if __name__ == "__main__":
    unittest.main()
