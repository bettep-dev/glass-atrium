"""The areas of autoagent/daemon_cycle.py, one module each. daemon_cycle.py stays the entry point
and the module tests and scripts import.

It takes a name it uses from a part in one of two ways, set per name, not per part: imported by
name, or read as an attribute of the part at call time, which a test patches on the part; the
part's own header names the ones read that way. It re-binds a further name only where a test or
script reads it as `daemon_cycle.X`. Any other name is read from its own part.
"""
