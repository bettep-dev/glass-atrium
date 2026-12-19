"""The path defaults daemon_cycle takes from the home directory: the home itself, the legacy
learning log, the agents directory, the rules directory with the compliance matrix, and the
global rules file.

Each is read from the environment once, when this module is first imported. daemon_cycle.py
imports the names its own code reads and reads them through its own bindings, so a test's patch
of `daemon_cycle.X` reaches the code that stays there; a part that reads one imports it from
here, and a test replaces it on that part. A test that needs these values under another HOME
loads this module fresh as well as daemon_cycle
(test_py_consumer_data_seam.py → _load_daemon_cycle).

Split out of daemon_cycle.py. Stdlib only, so it imports on an install's python3 3.9.
"""

from __future__ import annotations

import os
from pathlib import Path

HOME = Path(os.environ.get("HOME", str(Path.home())))
# Legacy MD learning log — NOT the intake. Pattern intake reads PG
# core.learning_log (the aggregator's UPSERT target — see
# read_user_pending_patterns); the file stays on disk untouched and the
# constant survives only for run_cycle/--log-path call compatibility.
# Intentionally kept LEGACY (~/.claude): learning-log.md was NOT part of the
# Tier-A data migration (only the data/learning/ DIR moved), and the daemon
# neither reads nor writes it — repointing would strand a stray empty file.
DEFAULT_LEARNING_LOG = HOME / ".claude" / "data" / "learning-log.md"
# agents/ is the harness agent farm, not a migrated data store — stays legacy.
DEFAULT_AGENTS_DIR = HOME / ".claude" / "agents"

# Compliance source files — the verifier reads excerpts and must check
# the patch against all 4 axes independently.
DEFAULT_RULES_DIR = HOME / ".claude" / "rules" / "glass-atrium"
COMPLIANCE_MATRIX_FILE = DEFAULT_RULES_DIR / "core-compliance-matrix.md"
GLOBAL_RULES_FILE = HOME / ".claude" / "agents" / "GLASS_ATRIUM_GLOBAL_RULES.md"
