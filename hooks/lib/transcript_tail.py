# transcript_tail.py — newest-first line reader over a JSONL transcript.
#
# Memory holds one block plus the line being assembled, never the file; the bytes
# read from the end are bounded by a cap, so a hook's cost does not grow with the
# transcript. Loaded by sys.path insert of hooks/lib (cost-tracker.sh, reply_language.py)
# or by file path (track-outcome.sh → TRANSCRIPT_TAIL_LIB).
#
# Compatibility: Python 3 stdlib only.

import os

BLOCK_BYTES = 64 * 1024

# Default total read bound — measured on generated 60 MB transcripts (2.7 MB lines
# included): a 16 MiB scan with json.loads per line ran in under 0.05 s at under
# 25 MB peak RSS; one line as long as the cap peaked at 66 MB → the cap bounds the
# worst single line too.
CAP_BYTES = 16 * 1024 * 1024


class ReversedLines:
    """Iterate a file's lines newest first, reading at most `cap_bytes` from its end.

    Line results:
    - split on LF only → a block edge never splits a multi-byte character inside a line
    - one trailing CR stripped (CRLF), invalid UTF-8 decoded as U+FFFD
    - size fixed at the first read → bytes appended during iteration are not seen
    - empty file → no lines
    - the cap reached before the file start → the line cut by the window start
      (a line longer than the cap included) is dropped, and `capped` turns True once
      the iteration passes the window start

    `capped` stays False when the caller stops early or the start of the file is reached.
    `bytes_read` counts the bytes taken from the file.
    """

    def __init__(self, path, cap_bytes=CAP_BYTES, block_bytes=BLOCK_BYTES):
        self.path = path
        self.cap_bytes = cap_bytes
        self.block_bytes = block_bytes
        self.capped = False
        self.bytes_read = 0
        self.size = None

    def __iter__(self):
        with open(self.path, "rb") as fh:
            pos = fh.seek(0, os.SEEK_END)
            self.size = pos
            floor = max(0, pos - self.cap_bytes)
            pending = []  # chunks of the unfinished line, newest first
            while pos > floor:
                start = max(floor, pos - self.block_bytes)
                fh.seek(start)
                block = fh.read(pos - start)
                self.bytes_read += len(block)
                pos = start
                parts = block.split(b"\n")
                if len(parts) == 1:
                    pending.append(block)
                    continue
                pending.append(parts[-1])
                yield _decode(b"".join(reversed(pending)))
                for raw in reversed(parts[1:-1]):
                    yield _decode(raw)
                pending = [parts[0]]
            if self.size == 0:
                return
            if floor > 0:
                fh.seek(floor - 1)
                if fh.read(1) != b"\n":
                    self.capped = True
                    return
            yield _decode(b"".join(reversed(pending)))
            # after the yield → a caller stopping on the floor line saw no cut
            self.capped = floor > 0


def get_env_bytes(name, default=CAP_BYTES):
    """Byte setting from env var `name` → a positive integer, else `default`."""
    try:
        value = int(os.environ.get(name, ""))
    except ValueError:
        return default
    return value if value > 0 else default


def _decode(raw):
    if raw.endswith(b"\r"):
        raw = raw[:-1]
    return raw.decode("utf-8", "replace")
