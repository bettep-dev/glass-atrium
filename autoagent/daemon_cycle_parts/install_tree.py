"""The install tree's root: the directory that holds `autoagent/`. The stages hash it for the A/A
fingerprint, check it for install identity, and run `autoagent/daemon-apply.sh` from it.

daemon_cycle.py reads it as an attribute of this module, at call time
(`install_tree._INSTALL_ROOT`), and does not re-export it. So a test patches
`install_tree._INSTALL_ROOT`, and that one patch reaches every reader, in daemon_cycle.py or in a
part.

The value is taken from this file's own location, two levels above this directory. Stdlib only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global.
"""

from __future__ import annotations

from pathlib import Path

_INSTALL_ROOT = Path(__file__).resolve().parents[2]
