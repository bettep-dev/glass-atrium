#!/usr/bin/env python3
"""lib/transcript_tail.py — ReversedLines line results and the read-cap setting.

    python3 -m unittest discover -s hooks/test -p 'test_transcript_tail.py' -v
"""

import os
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "lib"))
import transcript_tail  # noqa: E402


class ReversedLinesTest(unittest.TestCase):
    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)

    def tearDown(self):
        os.unlink(self.path)

    def write(self, data):
        with open(self.path, "wb") as fh:
            fh.write(data)

    def read_all(self, cap, block):
        reader = transcript_tail.ReversedLines(self.path, cap, block)
        return list(reader), reader

    def test_uncapped_read_is_the_file_lines_reversed_for_every_block_size(self):
        rows = [
            ("multi-byte text across block edges", "한글 줄\n{\"a\": \"é😀\"}\n끝".encode()),
            ("CRLF line ends", b"one\r\ntwo\r\nthree\r\n"),
            ("no trailing newline", b"first\nsecond"),
            ("blank lines kept", b"a\n\n\nb\n"),
        ]
        for name, data in rows:
            self.write(data)
            expected = [line.rstrip("\r") for line in data.decode().split("\n")][::-1]
            for block in (1, 2, 3, 5, 7, 64 * 1024):
                lines, reader = self.read_all(len(data), block)
                self.assertEqual(lines, expected, "%s, block %d" % (name, block))
                self.assertFalse(reader.capped, name)

    def test_cap_reads_at_most_cap_bytes_and_drops_the_line_cut_by_the_window(self):
        lines = ["line-%04d" % i for i in range(2000)]
        data = ("\n".join(lines) + "\n").encode()
        self.write(data)
        cap = 1004  # 10-byte lines → the window starts mid-line
        got, reader = self.read_all(cap, 64)
        self.assertLessEqual(reader.bytes_read, cap)
        self.assertTrue(reader.capped)
        window = data[-cap:].decode()
        whole = window.split("\n")[1:]
        self.assertEqual(got, whole[::-1])
        self.assertTrue(all(line == "" or len(line) == 9 for line in got))

    def test_window_starting_on_a_line_start_keeps_that_line(self):
        data = b"aaaa\nbbbb\ncccc\n"
        self.write(data)
        got, reader = self.read_all(10, 3)
        self.assertEqual(got, ["", "cccc", "bbbb"])
        self.assertTrue(reader.capped)

    def test_line_longer_than_the_cap_yields_nothing_and_reports_capped(self):
        self.write(b"x" * 5000 + b"\n")
        got, reader = self.read_all(1000, 64)
        self.assertEqual(got, [""])
        self.assertTrue(reader.capped)
        self.assertLessEqual(reader.bytes_read, 1000)

    def test_invalid_utf8_decodes_as_replacement_and_keeps_its_neighbours(self):
        self.write(b"good\nbad\xff\xfe\nalso good")
        got, _ = self.read_all(100, 4)
        self.assertEqual(got, ["also good", "bad��", "good"])

    def test_empty_file_yields_no_lines(self):
        self.write(b"")
        got, reader = self.read_all(100, 64)
        self.assertEqual(got, [])
        self.assertFalse(reader.capped)
        self.assertEqual(reader.size, 0)

    def test_bytes_appended_during_the_read_are_not_seen(self):
        self.write(b"old-1\nold-2\n")
        reader = transcript_tail.ReversedLines(self.path, 100, 4)
        got = []
        for line in reader:
            if not got:
                with open(self.path, "ab") as fh:
                    fh.write(b"new-3\n")
            got.append(line)
        self.assertEqual(got, ["", "old-2", "old-1"])

    def test_stopping_on_a_line_inside_the_window_leaves_capped_false(self):
        rows = [
            ("the newest line", b"a\nb\nc\n" * 100, 10, "c"),
            ("the line starting at the window floor", b"aaaa\nbbbb\ncccc\n", 10, "bbbb"),
        ]
        for name, data, cap, stop_at in rows:
            self.write(data)
            reader = transcript_tail.ReversedLines(self.path, cap, 4)
            for line in reader:
                if line == stop_at:
                    break
            self.assertEqual(line, stop_at, name)
            self.assertFalse(reader.capped, name)


class GetEnvBytesTest(unittest.TestCase):
    def test_only_a_positive_integer_overrides_the_default(self):
        rows = [
            ("unset", None, 77),
            ("empty", "", 77),
            ("zero", "0", 77),
            ("negative", "-5", 77),
            ("not an integer", "16M", 77),
            ("positive integer", "4096", 4096),
        ]
        name = "TRANSCRIPT_TAIL_TEST_BYTES"
        for label, value, expected in rows:
            env = {} if value is None else {name: value}
            with unittest.mock.patch.dict(os.environ, env, clear=False):
                if value is None:
                    os.environ.pop(name, None)
                self.assertEqual(transcript_tail.get_env_bytes(name, 77), expected, label)

if __name__ == "__main__":
    unittest.main()
