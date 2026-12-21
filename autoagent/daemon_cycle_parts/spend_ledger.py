"""The current cycle's spend ledger: the one `CycleSpendLedger` the worker call and the
pre-verify call charge, and the generation loop reads for the agent cap and the budget ceiling.

daemon_cycle.py reads it as an attribute of this module, at call time
(`spend_ledger._CYCLE_LEDGER`), and does not re-export it; `run_cycle` replaces it here at the
start of every cycle. So a test patches `spend_ledger._CYCLE_LEDGER`, and that one patch reaches
every reader, in daemon_cycle.py or in a part.

The ledger a fresh import holds takes its ceiling from daemon-config.json through the shared
loader (hooks/daemon_config.py), so this part is imported after the hooks directory is on
`sys.path`. Nothing here reads a daemon_cycle global.
"""

from __future__ import annotations

from daemon_config import CYCLE_MAX_BUDGET_USD

from daemon_cycle_parts.cycle_records import CycleSpendLedger, _parse_cycle_ceiling

# The current cycle's ledger — replaced at the start of every run_cycle.
_CYCLE_LEDGER = CycleSpendLedger(ceiling=_parse_cycle_ceiling(CYCLE_MAX_BUDGET_USD))
