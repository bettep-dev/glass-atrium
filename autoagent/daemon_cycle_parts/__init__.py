"""The parts of autoagent/daemon_cycle.py, the entry point, one area per module.

daemon_cycle.py takes each name it uses from a part in one of two ways: imported by name, or read
as an attribute of the part at call time, which a test patches on the part. The way is set per
name, not per part; the part's own header says which.
"""
