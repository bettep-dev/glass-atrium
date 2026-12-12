#!/usr/bin/env python3
# check-migration-contract.py — refuses a destructive migration that is not the contract half of an
# expand → contract pair.
#
# Why: the updater applies pending migrations while the old monitor server still runs, and
# restarts it only afterwards. A migration that drops or renames something the old server reads
# leaves it failing every such request until that restart. Shipped over two releases instead —
# expand (the code stops reading the thing; any new schema it needs is added) and, in a later
# release, contract (the migration drops it) — the old server never reads what is gone.
#
# Destructive, as read from the migration's SQL with comments and string literals removed:
#   ALTER TABLE … DROP [COLUMN] → drops a column
#   ALTER TABLE … DROP CONSTRAINT <name> → drops a constraint, unless the same file adds a constraint
#     of that name again (a replaced CHECK is not a removal)
#   ALTER TABLE … RENAME [COLUMN] <a> TO / RENAME TO → renames a column / a table
#   ALTER TYPE … RENAME VALUE / RENAME TO → renames an enum value / a type
#   DROP TABLE / DROP VIEW / DROP TYPE
# Not read: a statement built at run time inside a string (EXECUTE '…'), and a column type change.
#
# The contract half carries one marker line naming its expand half's migration directory:
#   -- contract-of: <expand migration directory>
# The expand half sorts before it and has to have shipped in an earlier release than the contract.
#
# Usage:
#   check-migration-contract.py update <release migrations dir> <installed migrations dir> <name>...
#     the updater's gate, before any file is swapped: <name>... are the migrations this update
#     brings; a marker's expand half must already be installed and must not arrive in this update
#   check-migration-contract.py tree <migrations dir>
#     the authoring check: every migration after GRANDFATHERED_THROUGH that is destructive names an
#     expand half that exists in <migrations dir> and sorts before it
#
# Exit codes:
#   0 = nothing refused
#   2 = usage error, or a named migration's SQL is unreadable
#   3 = refused — one line per migration on stdout: "<name>: <what it does> — <why it is refused>"
from __future__ import annotations

import re
import sys
from pathlib import Path
from typing import Callable, Optional

# The newest migration written before this check existed; the ones up to it shipped unpaired.
GRANDFATHERED_THROUGH = "20261203000000"

MARKER_RE = re.compile(r"^[ \t]*--[ \t]*contract-of:[ \t]*(\S+)[ \t]*$", re.MULTILINE)
IDENT = r'(?:"[^"]+"|[A-Za-z_][\w$]*)'
QUALIFIED = rf"{IDENT}(?:\s*\.\s*{IDENT})?"
ALTER_TABLE_RE = re.compile(rf"\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?{QUALIFIED}\s+(.*)$", re.I | re.S)
ALTER_TYPE_RE = re.compile(rf"\bALTER\s+TYPE\s+{QUALIFIED}\s+(.*)$", re.I | re.S)
DROP_OBJECT_RE = re.compile(r"\bDROP\s+(TABLE|VIEW|TYPE)\b", re.I)
TABLE_DROP_RE = re.compile(rf"\bDROP\s+(?:(COLUMN|CONSTRAINT)\s+)?(?:IF\s+EXISTS\s+)?({IDENT})", re.I)
TABLE_RENAME_RE = re.compile(rf"\bRENAME\s+(?:(TO)\b|(?:COLUMN\s+)?({IDENT})\s+TO\b)", re.I)
ADD_CONSTRAINT_RE = re.compile(rf"\bADD\s+CONSTRAINT\s+({IDENT})", re.I)
KEPT_DROPS = {"DEFAULT", "NOT", "IDENTITY", "EXPRESSION"}


def strip_comments_and_strings(sql: str) -> str:
    """SQL with comments removed and each '…' literal emptied; dollar-quote delimiters become spaces."""
    out: list[str] = []
    i, n = 0, len(sql)
    while i < n:
        two = sql[i : i + 2]
        if two == "--":
            end = sql.find("\n", i)
            i = n if end < 0 else end
        elif two == "/*":
            end = sql.find("*/", i + 2)
            i = n if end < 0 else end + 2
            out.append(" ")
        elif sql[i] == "'":
            i += 1
            while i < n:
                if sql[i] == "'" and sql[i + 1 : i + 2] == "'":
                    i += 2
                elif sql[i] == "'":
                    i += 1
                    break
                else:
                    i += 1
            out.append("''")
        elif sql[i] == '"':
            end = sql.find('"', i + 1)
            end = n if end < 0 else end + 1
            out.append(sql[i:end])
            i = end
        elif sql[i] == "$":
            match = re.match(r"\$[A-Za-z_]?\w*\$", sql[i:])
            if match:
                out.append(" ")
                i += match.end()
            else:
                out.append("$")
                i += 1
        else:
            out.append(sql[i])
            i += 1
    return "".join(out)


def bare(name: str) -> str:
    return name[1:-1] if name.startswith('"') else name.lower()


def find_destructive(sql: str) -> list[str]:
    """What the SQL does that the old server could trip on, in statement order."""
    code = strip_comments_and_strings(sql)
    statements = [" ".join(part.split()) for part in code.split(";")]
    re_added = {bare(name) for name in ADD_CONSTRAINT_RE.findall(code)}
    found: list[str] = []
    for statement in statements:
        table = ALTER_TABLE_RE.search(statement)
        if table:
            for keyword, name in TABLE_DROP_RE.findall(table.group(1)):
                if keyword.upper() == "CONSTRAINT":
                    if bare(name) not in re_added:
                        found.append(f"drops constraint {bare(name)}")
                elif keyword or name.upper() not in KEPT_DROPS:
                    found.append(f"drops column {bare(name)}")
            for to_table, column in TABLE_RENAME_RE.findall(table.group(1)):
                if to_table:
                    found.append("renames a table")
                elif column.upper() != "CONSTRAINT":
                    found.append(f"renames column {bare(column)}")
            continue
        enum = ALTER_TYPE_RE.search(statement)
        if enum and re.search(r"\bRENAME\s+VALUE\b", enum.group(1), re.I):
            found.append("renames an enum value")
        elif enum and re.search(r"\bRENAME\s+TO\b", enum.group(1), re.I):
            found.append("renames a type")
        dropped = DROP_OBJECT_RE.search(statement)
        if dropped:
            found.append(f"drops a {dropped.group(1).lower()}")
    return found


class UnreadableMigrationError(Exception):
    """A named migration's SQL could not be read."""


def check_one(directory: Path, name: str, is_earlier_release: Callable[[str], Optional[str]]) -> Optional[str]:
    """The refusal line for one migration, or None when it may apply."""
    sql_path = directory / name / "migration.sql"
    try:
        sql = sql_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise UnreadableMigrationError(f"cannot read {sql_path}: {exc}") from exc
    found = find_destructive(sql)
    if not found:
        return None
    what = ", ".join(dict.fromkeys(found))
    markers = MARKER_RE.findall(sql)
    if not markers:
        return f"{name}: {what} — not marked as the contract half of an expand → contract pair (no '-- contract-of:' line)"
    if len(markers) > 1:
        return f"{name}: {what} — more than one '-- contract-of:' line"
    expand = markers[0]
    if expand >= name:
        return f"{name}: {what} — its expand half {expand} does not sort before it"
    reason = is_earlier_release(expand)
    return None if reason is None else f"{name}: {what} — its expand half {expand} {reason}"


def run_update(release_dir: Path, installed_dir: Path, names: list[str]) -> list[str]:
    arriving = set(names)

    def is_earlier_release(expand: str) -> Optional[str]:
        if expand in arriving:
            return "arrives in this same update, so the old server still reads what this drops"
        if not (installed_dir / expand / "migration.sql").is_file():
            return "is not installed, so no earlier release shipped it"
        return None

    return [line for name in sorted(names) if (line := check_one(release_dir, name, is_earlier_release))]


def run_tree(directory: Path) -> list[str]:
    names = sorted(p.parent.name for p in directory.glob("*/migration.sql"))

    def is_earlier_release(expand: str) -> Optional[str]:
        return None if expand in names else "is not in the migrations directory"

    newer = [name for name in names if name[:14] > GRANDFATHERED_THROUGH]
    return [line for name in newer if (line := check_one(directory, name, is_earlier_release))]


def main(argv: list[str]) -> int:
    try:
        if len(argv) >= 3 and argv[0] == "update":
            refused = run_update(Path(argv[1]), Path(argv[2]), argv[3:])
        elif len(argv) == 2 and argv[0] == "tree":
            refused = run_tree(Path(argv[1]))
        else:
            print(
                "usage: check-migration-contract.py update <release dir> <installed dir> <name>... | tree <dir>",
                file=sys.stderr,
            )
            return 2
    except UnreadableMigrationError as exc:
        print(f"check-migration-contract: {exc}", file=sys.stderr)
        return 2
    for line in refused:
        print(line)
    return 3 if refused else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
