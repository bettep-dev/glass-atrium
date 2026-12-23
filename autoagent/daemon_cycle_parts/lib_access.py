"""The guarded import of autoagent/lib/trial_design.py, the sizing and boundary engine of a live
trial, with its captured import exception.

daemon_cycle.py and the parts read both names as attributes of this module, at call time
(`lib_access.trial_design.get_boundaries()`, `lib_access._TRIAL_DESIGN_IMPORT_EXC`), and
re-export neither. So a test patches or removes the name here, and that one change reaches every
reader. A failed import leaves `trial_design` unbound here and the exception captured, not
written: check_pattern_power and the shadow stage report it once per cycle, by name, and every
other reader runs only behind their refusal.

Nothing here reads a daemon_cycle global or the environment. The module pins autoagent/lib on
sys.path itself, from its own location, so it binds the same module whichever part imports it
first; daemon_cycle.py makes the same pin for the lib modules it still imports directly. No module
name exists in both autoagent/lib and the hooks or scripts directories, so where the pin lands
among them changes no import.
"""

from __future__ import annotations

import sys
from pathlib import Path

# Both names, bound or not on a given leg: `_pg_seal.get_seam_owner` routes a by-name patch here by this list.
__all__ = ["_TRIAL_DESIGN_IMPORT_EXC", "trial_design"]

_AUTOAGENT_LIB_DIR = Path(__file__).resolve().parent.parent / "lib"
if str(_AUTOAGENT_LIB_DIR) not in sys.path:
    sys.path.insert(0, str(_AUTOAGENT_LIB_DIR))

_TRIAL_DESIGN_IMPORT_EXC: Exception | None = None
try:
    import trial_design
except Exception as _trial_design_import_exc:  # noqa: BLE001 — lib missing → unchecked, loudly
    _TRIAL_DESIGN_IMPORT_EXC = _trial_design_import_exc
