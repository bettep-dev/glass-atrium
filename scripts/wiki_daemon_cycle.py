"""Wiki daemon — backlog count and forced index sync of the nightly cycle.

Responsibilities:
    Backlog: count the raw files under ``wiki/raw/`` that have no compiled note
        (``detect_unprocessed_raw``, the same hybrid definition
        wiki-daily-compile.sh uses) and publish it as ``true_backlog``.
    Shared addresses: name each source_url clash neither nightly step has named
        (``tell_new_collisions``).
    Index sync: call ``wiki-sync.sh --force-index`` once per cycle to refresh
        the search index and ``index/master-index.md``.

This module writes nothing under wiki/notes/ and its cycle calls no model: notes
are compiled by wiki-daily-compile.sh, the first step of the same job. The
daemon-reports JSON is shared with the dedup + deadlinks modules, which add
their own keys.

The bash entry point (wiki-daemon-cycle.sh) wires CLI args, then delegates
everything below to the ``run_cycle()`` function.

No third-party dependencies — stdlib only (subprocess, json, pathlib,
dataclasses, typing). Python 3.12+ idioms (type Alias, PEP 695).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Literal

# -- Constants --------------------------------------------------------------

HOME = Path(os.environ.get("HOME", str(Path.home())))
# WIKI_ROOT env is the single source of truth for the wiki data root. Default =
# the glass-atrium store. This is the LIVE default — the bash wrappers do not pass
# --wiki-root by default, so the env read MUST live on this constant.
DEFAULT_WIKI_ROOT = Path(os.environ.get("WIKI_ROOT") or str(HOME / ".glass-atrium" / "wiki"))
# DEFAULT_REPORTS_DIR derives from the ga_paths seam — defined below, AFTER the
# hooks-dir sys.path insert that makes ga_paths importable.
# The sync script ships beside this module (scripts/ is consumed in place from the store).
DEFAULT_SYNC_SCRIPT = Path(__file__).resolve().parent / "wiki-sync.sh"
# Exit status of the command line when the forced index sync did not finish cleanly: the report
# is written first, and the stage runner (wiki-daemon-cycle.sh) logs the stage as failed and makes
# the run row partial.
EXIT_SYNC_FAILED = 4

SYNC = SimpleNamespace(
    # wiki-sync.sh → EXIT_MIRROR_SKIPPED: local index current, nothing mirrored to the database
    MIRROR_SKIPPED=5,
    # empirically <5s for typical 50-note vaults
    TIMEOUT_SEC=60,
)

# Records under the wiki root shared with wiki-daily-compile.sh
RECORD_RELPATH = SimpleNamespace(
    # Batch skip record (SKIP_RECORD) — a listed raw with no note is out of the backlog;
    # test_wiki_source_raw.py binds the two paths.
    SKIP="index/compile-skips.tsv",
    # Told source_url clashes (COLLISION_RECORD) — one line format in both scripts
    COLLISION="index/collisions-told.tsv",
)
# hooks/ is not on this module's sys.path — self-locate it from THIS file (store:
# ~/.glass-atrium/{scripts,hooks} siblings; CI checkout: repo/{scripts,hooks}).
# ~/.claude/hooks is no longer farmed, so a HOME-anchored insert breaks fresh installs.
_HOOKS_DIR = Path(__file__).resolve().parent.parent / "hooks"
if str(_HOOKS_DIR) not in sys.path:
    sys.path.insert(0, str(_HOOKS_DIR))
import ga_paths  # noqa: E402 — sys.path insert immediately above

# Cycle-report output root via the shared ga_paths seam (.glass-atrium default,
# GA_DATA_ROOT-overridable) — daemon-reports moved in the .claude→.glass-atrium
# data migration; matches the autoagent daemon_cycle.py DEFAULT_REPORTS_DIR.
DEFAULT_REPORTS_DIR = ga_paths.get_data_root() / "daemon-reports"

# Type aliases (assignment form — the PEP 695 `type` statement is 3.12+ syntax and
# the CI unittest matrix floor is Python 3.11).
SyncMode = Literal["real", "dry-run", "skipped"]


# -- Data models ------------------------------------------------------------


@dataclass
class SyncResult:
    """Outcome of the once-per-cycle ``wiki-sync.sh --force-index`` invocation."""

    mode: SyncMode              # 'real' | 'dry-run' | 'skipped' (script missing or not executable)
    exit_code: int              # -1 if not executed
    duration_sec: float
    stderr_tail: str            # last 400 chars (master-index regen log)


@dataclass
class CycleReport:
    """Top-level JSON shape written to daemon-reports/wiki-YYYY-MM-DD.json."""

    cycle_date: str             # YYYY-MM-DD (UTC)
    generated_at: str           # ISO8601 UTC ms
    # True hybrid unprocessed-raw count from detect_unprocessed_raw — the
    # authoritative backlog the monitor consumes (the FE reads this scalar; it
    # must not recompute rawCount − summaryCount).
    true_backlog: int = 0
    force_index_result: SyncResult | None = None


# -- Step 1: detect unprocessed raw files -----------------------------------

# WHY this matches wiki-daily-compile.sh's HYBRID "unprocessed" definition:
#   A raw is unprocessed only when BOTH (a) no ``wiki/notes/<basename>.md``
#   exists AND (b) the raw's ``source_url`` does not already appear in any
#   existing note. wiki-curator normalizes the slug (strips date/hash), so a
#   raw like ``raw/upstage-pricing-api-2026-05-21.md`` compiles to a note
#   like ``notes/upstage-solar-api-overview-2026.md`` — the basenames differ
#   but the frontmatter ``source_url`` is shared. A basename-only check
#   would miss that mapping and count the already-compiled raw as backlog forever
#   (the "phantom backlog"). This MUST mirror wiki-daily-compile.sh's
#   _extract_source_url + grep -qxF membership EXACTLY so the two detectors
#   agree on every raw.

# Frontmatter source_url extraction — mirrors wiki-daily-compile.sh's awk:
#   read only the FIRST ``source_url:`` line INSIDE the first ``---`` block.
# The opening ``---`` is the first line; a second ``---`` closes the block.
# ``[ \t]`` (ASCII space/tab only, not ``\s``) keeps the delimiter class
# locale-independent — ``\s`` would match nbsp/Unicode whitespace, diverging
# from the bash awk ``/^---[ \t]*$/`` under a UTF-8 locale.
_RE_FRONTMATTER_DELIM = re.compile(r"^---[ \t]*$")
_RE_SOURCE_URL = re.compile(r"^source_url:[ \t]*(.*?)[ \t]*$")
# source_raw is the collision-immune identity source_url cannot be: a raw
# basename is unique (1 URL = 1 file, immutable), so it survives a slug-rename
# that drops both the note's basename match and its source_url. Same delimiter
# class and trim discipline as _RE_SOURCE_URL — only the key differs.
_RE_SOURCE_RAW = re.compile(r"^source_raw:[ \t]*(.*?)[ \t]*$")


def _extract_source_url(file_path: Path) -> str:
    """Return the first frontmatter ``source_url`` value, or "" if absent.

    Matches the bash ``_extract_source_url`` (awk) on the canonical
    ``^---[ \\t]*$`` delimiter rule and on the ``\\r``-stripped, ASCII-trimmed
    (``[ \\t]`` only) source_url value: the value is read only while inside the
    first ``---`` … ``---`` block, and only the FIRST ``source_url:`` line within
    it is honored. The scan opens the block at the FIRST line matching the
    ``^---[ \\t]*$`` delimiter — preceding non-``---`` lines (a leading
    ``title:`` or intro paragraph) do not prevent opening it — and the next
    delimiter closes it. The function returns "" only when no such block opens
    or it holds no ``source_url:`` key; body ``source_url:`` lines after the
    closing delimiter fall outside the block and are never matched, avoiding
    HR-rule contamination.
    """
    try:
        # newline="" disables universal-newline translation so a lone \r reaches
        # the parser as a value byte, mirroring awk's \n-only record split — the
        # default translation would rewrite \r to \n and truncate the value here.
        # Path.open carries newline on the 3.11 CI floor → Path.read_text accepts
        # it only from 3.13.
        with file_path.open(encoding="utf-8", errors="replace", newline="") as fh:
            text = fh.read()
    except OSError:
        return ""

    # awk (the bash SoT) splits records on \n only, so a lone \r inside a value
    # is a value byte, not a line break. Normalize CRLF→LF and split on \n so a
    # mid-value \r does not prematurely end a line (str.splitlines() would).
    in_block = False
    for line in text.replace("\r\n", "\n").split("\n"):
        if _RE_FRONTMATTER_DELIM.match(line):
            if not in_block:
                in_block = True
                continue
            # Second delimiter closes the block — stop, mirroring awk's exit.
            break
        if in_block:
            m = _RE_SOURCE_URL.match(line)
            if m:
                # Strip every \r from the value — the parity rule shared with
                # the bash awk's gsub(/\r/,""): the extracted value holds no \r,
                # so both detectors key membership on identical strings.
                # ASCII-only trim (" \t") — no-arg .strip() also removes Unicode
                # whitespace (nbsp U+00A0), but the bash awk trims [ \t] only, so
                # a value with a leading/trailing nbsp must survive to agree.
                return m.group(1).replace("\r", "").strip(" \t")
    return ""


def _extract_source_raw(file_path: Path) -> str:
    """Return the first frontmatter ``source_raw`` value, or "" if absent.

    source_raw stores the originating raw's FULL basename (``<slug>.md``), the
    only identity that stays stable across a slug-rename: a raw basename is
    unique (1 URL = 1 file, immutable), so a note keyed by it cannot be confused
    with another raw the way a shared source_url can. Byte-parity with the bash
    ``_extract_source_raw`` (awk) and with ``_extract_source_url`` here — the
    same ``^---[ \\t]*$`` delimiter rule, the same FIRST-line-only read inside
    the first ``---`` … ``---`` block, the same ``\\r`` strip and ASCII-only
    (``[ \\t]``) trim. Body ``source_raw:`` lines after the closing delimiter
    fall outside the block and are never matched, avoiding HR-rule contamination.
    """
    try:
        # newline="" disables universal-newline translation so a lone \r reaches
        # the parser as a value byte, mirroring awk's \n-only record split.
        # Path.open carries newline on the 3.11 CI floor → Path.read_text accepts
        # it only from 3.13.
        with file_path.open(encoding="utf-8", errors="replace", newline="") as fh:
            text = fh.read()
    except OSError:
        return ""

    # CRLF→LF then split on \n only so a mid-value \r is a value byte, not a
    # line break — the awk SoT splits records on \n only.
    in_block = False
    for line in text.replace("\r\n", "\n").split("\n"):
        if _RE_FRONTMATTER_DELIM.match(line):
            if not in_block:
                in_block = True
                continue
            # Second delimiter closes the block — stop, mirroring awk's exit.
            break
        if in_block:
            m = _RE_SOURCE_RAW.match(line)
            if m:
                # \r strip + ASCII-only (" \t") trim — the parity rule shared
                # with the bash awk's gsub(/\r/,"") + [ \t] sub: a value with a
                # leading/trailing nbsp survives, so both detectors key
                # membership on byte-identical strings.
                return m.group(1).replace("\r", "").strip(" \t")
    return ""


def _collect_note_source_urls(notes_dir: Path) -> set[str]:
    """Build a one-time set of every ``source_url`` present across notes/*.md.

    O(notes) once per cycle — replaces the O(raws × notes) full re-grep the
    naive port would incur on the ~280-note corpus. Membership against this
    set is the daemon analogue of the bash ``grep -qxF`` whole-line test.
    """
    urls: set[str] = set()
    if not notes_dir.is_dir():
        return urls
    for entry in notes_dir.iterdir():
        if not entry.is_file() or not entry.name.endswith(".md"):
            continue
        if entry.name.startswith("."):
            continue
        url = _extract_source_url(entry)
        if url:
            urls.add(url)
    return urls


def _collect_note_source_raws(notes_dir: Path) -> set[str]:
    """Build a one-time set of every ``source_raw`` (a raw basename, ``.md``
    included) present across notes/*.md.

    This is the note-side set a raw's full basename is tested against for the
    collision-immune primary match. O(notes) once per cycle, the daemon analogue
    of the bash ``grep -qxF`` whole-line test against the collected source_raws.
    """
    raws: set[str] = set()
    if not notes_dir.is_dir():
        return raws
    for entry in notes_dir.iterdir():
        if not entry.is_file() or not entry.name.endswith(".md"):
            continue
        if entry.name.startswith("."):
            continue
        raw = _extract_source_raw(entry)
        if raw:
            raws.add(raw)
    return raws


def _collect_skipped_raws(wiki_root: Path) -> set[str]:
    """Raw basenames in the skip record (first tab field per line); absent record → empty set."""
    try:
        text = (wiki_root / RECORD_RELPATH.SKIP).read_text(encoding="utf-8", errors="replace")
    except FileNotFoundError:
        return set()
    return {first for line in text.splitlines() if (first := line.split("\t", 1)[0])}


def _iter_raw_md(raw_dir: Path):
    """Yield each ``raw/*.md`` file (non-hidden), the single SoT for the raw
    enumeration shared by the collision scan and the candidate loop.
    """
    if not raw_dir.is_dir():
        return
    for entry in raw_dir.iterdir():
        if not entry.is_file() or not entry.name.endswith(".md"):
            continue
        if entry.name.startswith("."):
            continue
        yield entry


def _collect_collision_source_urls(raw_dir: Path) -> dict[str, list[str]]:
    """Map each colliding ``source_url`` → the raw basenames sharing it.

    A collision is a source_url present on MORE THAN ONE raw. The source_url
    fast-path (a raw is processed when its url appears in a note) is UNSAFE for
    a colliding url: raw-alpha's compiled (slug-renamed) note carries the shared
    url, which would falsely mark raw-beta (same url, no note of its own) as
    processed → beta is never compiled = silent loss. Such raws fall back to
    the basename-only check instead.
    """
    url_to_raws: dict[str, list[str]] = {}
    for entry in _iter_raw_md(raw_dir):
        url = _extract_source_url(entry)
        if url:
            url_to_raws.setdefault(url, []).append(entry.name)
    return {url: raws for url, raws in url_to_raws.items() if len(raws) > 1}


def _collect_told_collisions(record: Path) -> list[str]:
    """Lines of the told record; absent or unreadable → none, so every clash is named again."""
    try:
        text = record.read_bytes().decode("utf-8", errors="replace")
    except OSError:
        return []
    return [line for line in text.split("\n") if line]


def tell_new_collisions(wiki_root: Path, *, is_dry_run: bool) -> None:
    """Warn about each source_url clash the told record lacks, then make the record match the raws.

    A raw that joins a told clash makes it new again; a clash that is gone leaves the record. A dry
    run warns and records nothing. A record that cannot be written costs a repeated warning, never
    the cycle.
    """
    record = wiki_root / RECORD_RELPATH.COLLISION
    told = _collect_told_collisions(record)
    clashes = _collect_collision_source_urls(wiki_root / "raw")
    url_by_pair = {f"{raw}\t{url}": url for url, raws in clashes.items() for raw in raws}
    for url in sorted({url_by_pair[pair] for pair in url_by_pair.keys() - set(told)}):
        sys.stderr.write(
            "[wiki-daemon-cycle] WARN: new source_url collision — %s shared by raws %s; "
            "these raws are matched by source_raw or basename only\n"
            % (url, ", ".join(sorted(clashes[url])))
        )
    pairs = sorted(url_by_pair)
    if is_dry_run or pairs == told:
        return
    try:
        _write_text_atomic(record, "\n".join(pairs) + "\n")
    except (OSError, UnicodeError) as exc:
        sys.stderr.write(
            "[wiki-daemon-cycle] WARN: the record of told collisions could not be written (%s) — "
            "the next run names the same collisions again: %s\n" % (record, exc)
        )


def detect_unprocessed_raw(wiki_root: Path) -> set[str]:
    """Return the slugs (basename without ``.md``) of every raw file that is
    unprocessed per the hybrid definition.

    A raw is processed when ANY of three identities matches, tried in this
    order:

    1. source_raw (PRIMARY, collision-immune): the raw's FULL basename
       (``<slug>.md``) appears as some note's ``source_raw`` value. A raw
       basename is unique, so this identity is unambiguous and needs NO
       collision guard — it is the only path that survives a slug-rename that
       drops both the note's basename match and its source_url.
    2. basename: ``notes/<slug>.md`` exists.
    3. source_url (guarded fallback for legacy notes lacking source_raw): the
       raw's non-empty ``source_url`` appears in some note's source_url set AND
       is NOT in the collision set.

    A raw matching none of them but listed in the batch skip record
    (``RECORD_RELPATH.SKIP``) is skipped, not returned.

    Collision-set guard (source_url path only): a source_url shared across MORE
    THAN ONE raw is unsafe — raw-alpha's compiled (slug-renamed) note carries
    the shared url, falsely marking raw-beta (same url, own note absent) as
    processed → beta never compiled = silent loss. A colliding raw therefore
    matches only by source_raw or basename, never by the shared url. source_raw
    needs no such guard because raw basenames never collide.
    """
    raw_dir = wiki_root / "raw"
    notes_dir = wiki_root / "notes"

    if not raw_dir.is_dir():
        return set()

    # One-time note indexes — built before the raw loop so each raw is a
    # set-membership test, not a fresh corpus scan (avoids O(raws × notes)).
    note_source_urls = _collect_note_source_urls(notes_dir)
    # Note-side basenames a raw's full basename is tested against — the
    # collision-immune primary identity (no collision guard: raw basenames are
    # unique).
    note_source_raws = _collect_note_source_raws(notes_dir)
    # source_urls shared across >1 raw — the source_url fast-path is disabled
    # for these (basename-only), preventing one raw's note from masking another.
    collision_source_urls = _collect_collision_source_urls(raw_dir)
    skipped_raws = _collect_skipped_raws(wiki_root)

    unprocessed: set[str] = set()
    for entry in _iter_raw_md(raw_dir):
        slug = entry.stem
        # Primary, collision-immune match: a note back-references this raw by its
        # FULL basename (``<slug>.md``). Raw basenames are unique, so a match here
        # is unambiguous and survives a slug-rename + source_url drop that defeats
        # both fallbacks below. No collision guard is possible or needed.
        if f"{slug}.md" in note_source_raws:
            continue
        # Fallback: compiled note with matching basename already exists.
        if (notes_dir / f"{slug}.md").exists():
            continue
        # Guarded fallback for legacy notes lacking source_raw: source_url
        # mapped to a slug-normalized note → processed. Mirrors
        # wiki-daily-compile.sh grep -qxF membership. A colliding url is excluded
        # here — a shared url cannot prove THIS raw was compiled (the note may
        # belong to a sibling raw), so it defers to the checks above and stays
        # unprocessed when those miss.
        raw_url = _extract_source_url(entry)
        if (
            raw_url
            and raw_url in note_source_urls
            and raw_url not in collision_source_urls
        ):
            continue
        # Declined by a batch run (skip record) — out of the backlog until its line is deleted.
        if f"{slug}.md" in skipped_raws:
            continue
        unprocessed.add(slug)

    return unprocessed


# -- Step 2: invoke wiki-sync.sh --force-index ------------------------------


def run_force_index_sync(
    *,
    sync_script: Path = DEFAULT_SYNC_SCRIPT,
    dry_run: bool = False,
    timeout_sec: int = SYNC.TIMEOUT_SEC,
) -> SyncResult:
    """Run ``wiki-sync.sh --force-index`` exactly once per cycle.

    In ``dry_run`` mode we record the intent without invoking the script —
    important because wiki-sync writes to the real wiki.sqlite + master-index.

    The sync runs whatever the backlog count is: it catches manual edits made
    between cycles.
    """
    started = datetime.now(timezone.utc)

    if dry_run:
        return SyncResult(
            mode="dry-run",
            exit_code=-1,
            duration_sec=0.0,
            stderr_tail="[dry-run] would invoke: wiki-sync.sh --force-index",
        )

    if not sync_script.exists() or not os.access(sync_script, os.X_OK):
        return SyncResult(
            mode="skipped",
            exit_code=-1,
            duration_sec=0.0,
            stderr_tail=f"sync script missing or not executable: {sync_script}",
        )

    try:
        completed = subprocess.run(  # noqa: S603 — list form, no shell=True
            [str(sync_script), "--force-index"],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        elapsed = (datetime.now(timezone.utc) - started).total_seconds()
        return SyncResult(
            mode="real",
            exit_code=-1,
            duration_sec=elapsed,
            stderr_tail=f"timeout after {timeout_sec}s: {exc}"[:400],
        )

    elapsed = (datetime.now(timezone.utc) - started).total_seconds()
    tail = (completed.stderr or completed.stdout or "")[-400:]
    return SyncResult(
        mode="real",
        exit_code=completed.returncode,
        duration_sec=elapsed,
        stderr_tail=tail,
    )


def describe_sync_shortfall(result: SyncResult | None) -> str:
    """Say how the forced index sync fell short, 'partial' or 'failed'; empty when it did not.

    - exited 0, or left out on request ('dry-run') → empty
    - exited SYNC.MIRROR_SKIPPED → partial: the local index is current
    - script missing or not executable ('skipped'), timed out, any other status → failed: the index
      was due and is not known to be current
    """
    if result is None or result.mode == "dry-run":
        return ""
    if result.mode == "real" and result.exit_code == 0:
        return ""
    verdict = "partial" if result.exit_code == SYNC.MIRROR_SKIPPED else "failed"
    return f"{verdict}: mode={result.mode} exit_code={result.exit_code}: {result.stderr_tail.strip()}"


# -- Report emission --------------------------------------------------------


def emit_report(report: CycleReport, out_path: Path) -> None:
    """Write the report as JSON.

    Idempotent: re-running on the same UTC day overwrites the file (latest
    cycle wins).
    """
    _write_text_atomic(out_path, render_report_json(report) + "\n")


def _write_text_atomic(out_path: Path, text: str) -> None:
    """Atomic text write — mktemp + os.replace within the same directory.

    The temp file is cleaned up on any error path.
    """
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=out_path.name + ".",
        suffix=".tmp",
        dir=str(out_path.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp_name, out_path)
    except (OSError, UnicodeError):
        try:
            os.unlink(tmp_name)
        except FileNotFoundError:
            pass
        raise


def _report_to_dict(report: CycleReport) -> dict:
    return {
        "cycle_date": report.cycle_date,
        "generated_at": report.generated_at,
        "true_backlog": report.true_backlog,
        "force_index_result": (
            asdict(report.force_index_result) if report.force_index_result else None
        ),
    }


def render_report_json(report: CycleReport) -> str:
    """Convenience: return the JSON string (used by --stdout debug mode)."""
    return json.dumps(_report_to_dict(report), ensure_ascii=False, indent=2)


# -- Top-level cycle --------------------------------------------------------


def run_cycle(
    *,
    wiki_root: Path = DEFAULT_WIKI_ROOT,
    sync_script: Path = DEFAULT_SYNC_SCRIPT,
    skip_sync: bool = False,
) -> CycleReport:
    """Full cycle — name new address clashes → count the backlog → force-index.

    Returns the in-memory ``CycleReport``. Caller decides where to persist it.
    """
    now = datetime.now(timezone.utc)
    report = CycleReport(
        cycle_date=now.strftime("%Y-%m-%d"),
        generated_at=now.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
    )

    tell_new_collisions(wiki_root, is_dry_run=skip_sync)

    # Reuse detect_unprocessed_raw (the single SoT predicate) — never re-derive
    # the hybrid test here.
    report.true_backlog = len(detect_unprocessed_raw(wiki_root))

    # Force-index runs ONCE per cycle, even with zero raws.
    report.force_index_result = run_force_index_sync(
        sync_script=sync_script,
        dry_run=skip_sync,
    )

    return report


# -- CLI entry --------------------------------------------------------------


def _main(argv: list[str]) -> int:
    """CLI shim — primarily for ``python3 -m wiki_daemon_cycle`` debugging.

    Production entry is wiki-daemon-cycle.sh which calls run_cycle() via this.
    """
    parser = argparse.ArgumentParser(prog="wiki_daemon_cycle")
    parser.add_argument("--dry-run", action="store_true",
                        help="Skip the wiki-sync invocation")
    parser.add_argument("--skip-sync", action="store_true")
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument("--wiki-root", type=Path, default=DEFAULT_WIKI_ROOT)
    parser.add_argument("--sync-script", type=Path, default=DEFAULT_SYNC_SCRIPT)
    args = parser.parse_args(argv)

    report = run_cycle(
        wiki_root=args.wiki_root,
        sync_script=args.sync_script,
        skip_sync=args.skip_sync or args.dry_run,
    )

    payload = render_report_json(report)

    if args.out is not None:
        emit_report(report, args.out)
        sys.stderr.write(f"[wiki-daemon-cycle] wrote {args.out}\n")
    else:
        sys.stdout.write(payload + "\n")

    sync_shortfall = describe_sync_shortfall(report.force_index_result)
    if sync_shortfall:
        sys.stderr.write(f"[wiki-daemon-cycle] forced index sync {sync_shortfall}\n")
        return EXIT_SYNC_FAILED
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(_main(sys.argv[1:]))
