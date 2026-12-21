"""The areas of autoagent/daemon_cycle.py, one module each. daemon_cycle.py stays the entry point
and the module tests and scripts import.

It imports the names it calls from a part and re-binds a further one only where a test or script
reads it as `daemon_cycle.X`; a part it reads by attribute (pg_access among them) it imports whole.
Any other name is read from its own part.
"""
