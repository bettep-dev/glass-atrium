"""Base-aware three-way merge for the roster files that mix vendor and live rows.

Takes the release skeleton everywhere outside the member-bearing slots and
resolves each slot's member set from three anchors — base@install, live,
release — keyed on member identity. Three shapes share that one contract
through per-shape slot adapters: the registry key map, the markdown
brace-delimited loading list, and the space-padded shell arrays.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_VOCABULARY = 3
EXIT_SHAPE = 4

SHAPE_REGISTRY = "registry"
SHAPE_MARKDOWN = "markdown"
SHAPE_SHELL = "shell"


class RosterMergeError(Exception):
    """Base for every loud refusal this module raises."""


class ShapeError(RosterMergeError):
    """A roster file did not parse in the shape its suffix declares."""


class VocabularyError(RosterMergeError):
    """A resolved member lies outside the closed vocabulary.

    ``notices`` holds what the declined merge had to say: no candidate carries it.
    """

    def __init__(self, message: str, notices: tuple[str, ...]) -> None:
        super().__init__(message)
        self.notices = notices


# -- shape selection ---------------------------------------------------------


_SHAPE_BY_SUFFIX = {
    ".json": SHAPE_REGISTRY,
    ".md": SHAPE_MARKDOWN,
    ".sh": SHAPE_SHELL,
}


def get_shape(roster_path: str) -> str:
    """Echo the slot shape a roster path's suffix declares."""
    shape = _SHAPE_BY_SUFFIX.get(Path(roster_path).suffix)
    if shape is None:
        raise ShapeError(f"no roster slot shape for {roster_path}")
    return shape


# -- base@install content store (the roster namespace) -----------------------


def roster_base_store_dir(state_dir: str | None = None) -> Path:
    """Echo the roster base-content store dir, the agent base store's sibling."""
    if not state_dir:
        # deferred: loads the daemon, which a caller naming its state dir never needs
        import editable_merge

        state_dir = editable_merge.state_root()
    return Path(state_dir) / "base-roster"


def load_roster_base_text(roster_path: str, state_dir: str | None = None) -> str | None:
    """Read one roster path's base entry, or ``None`` on first sight of the path.

    The key is the manifest-relative path the caller already holds, so no
    namespace predicate and no second declaration of the roster path set enters
    this module.
    """
    candidate = roster_base_store_dir(state_dir) / roster_path
    if candidate.is_file():
        return candidate.read_text(encoding="utf-8")
    return None


def set_roster_base_text(
    roster_path: str, text: str, state_dir: str | None = None
) -> Path:
    """Write one roster path's base entry, creating the key's leading dirs."""
    target = roster_base_store_dir(state_dir) / roster_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")
    return target


# -- registry adapter (no per-field policy is authored; OD-2) ----------------


_REGISTRY_SLOT = "agents"
_REGISTRY_INDENT = 2


def _load_registry(text: str) -> dict[str, object]:
    try:
        doc = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ShapeError(f"registry is not valid JSON: {exc}") from exc
    if not isinstance(doc, dict):
        raise ShapeError("registry root is not an object")
    return doc


def _get_registry_slots(text: str) -> dict[str, dict[str, object]]:
    agents = _load_registry(text).get(_REGISTRY_SLOT)
    if not isinstance(agents, dict):
        raise ShapeError(f"registry carries no '{_REGISTRY_SLOT}' object")
    return {_REGISTRY_SLOT: dict(agents)}


def _set_registry_slots(release_text: str, slots: dict[str, dict[str, object]]) -> str:
    doc = _load_registry(release_text)
    doc[_REGISTRY_SLOT] = dict(slots[_REGISTRY_SLOT])
    return json.dumps(doc, indent=_REGISTRY_INDENT, ensure_ascii=False) + "\n"


# -- markdown brace-list adapter ---------------------------------------------


_MARKDOWN_SLOT = "agent_scope"
_MARKDOWN_LIST_RE = re.compile(r"(?P<open>∈\s*\{)(?P<body>[^{}]*)(?P<close>\})")


def _get_markdown_slots(text: str) -> dict[str, dict[str, object]]:
    matches = list(_MARKDOWN_LIST_RE.finditer(text))
    if len(matches) != 1:
        raise ShapeError(
            f"expected exactly one brace-delimited loading list, found {len(matches)}"
        )
    members = [name.strip() for name in matches[0].group("body").split(",")]
    return {_MARKDOWN_SLOT: {name: name for name in members if name}}


def _get_anchor_slots(
    text: str, shape: str, anchor: str
) -> dict[str, dict[str, object]]:
    """Read one anchor's slots, naming the anchor and its remedy on a refusal.

    A bare shape complaint says what is wrong with some text and nothing about
    which of the three texts it was, so the operator cannot tell a malformed
    release from a malformed live file from a poisoned base entry — and the three
    are repaired in three different places.
    """
    remedies = {
        "base": "delete the recorded base entry so the next run re-seeds it",
        "live": "repair the installed file, then re-run the update",
        "release": "the release itself ships this shape — report it upstream",
    }
    try:
        return get_slot_members(text, shape)
    except ShapeError as exc:
        raise ShapeError(
            f"the {anchor} anchor does not parse: {exc} — {remedies[anchor]}"
        ) from exc


def _set_markdown_slots(release_text: str, slots: dict[str, dict[str, object]]) -> str:
    members = ", ".join(slots[_MARKDOWN_SLOT])
    return _MARKDOWN_LIST_RE.sub(
        lambda m: m.group("open") + members + m.group("close"),
        release_text,
        count=1,
    )


# -- shell array adapter ------------------------------------------------------


# A slot is a space-padded single-string readonly declaration. The padding is
# what selects it: in both live roster shell files every roster array carries the
# padding and no other readonly declaration does, so no list of array names is
# restated here.
_SHELL_ARRAY_RE = re.compile(
    r'^(?P<open>readonly[ \t]+(?P<name>[A-Za-z_][A-Za-z0-9_]*)=")'
    r'(?P<body> [^"\n]* )'
    r'(?P<close>"[ \t]*)$',
    re.M,
)


def _get_shell_slots(text: str) -> dict[str, dict[str, object]]:
    slots: dict[str, dict[str, object]] = {}
    for match in _SHELL_ARRAY_RE.finditer(text):
        members = match.group("body").split()
        slots[match.group("name")] = {name: name for name in members}
    if not slots:
        raise ShapeError("no space-padded roster array declared")
    return slots


def _set_shell_slots(release_text: str, slots: dict[str, dict[str, object]]) -> str:
    def _rewrite(match: re.Match[str]) -> str:
        members = slots.get(match.group("name"))
        if members is None:
            return match.group(0)
        # The replacement carries no newline, so the array stays one physical
        # line however many members it resolved to.
        return match.group("open") + " " + " ".join(members) + " " + match.group("close")

    return _SHELL_ARRAY_RE.sub(_rewrite, release_text)


# -- the per-shape reader and writer ------------------------------------------


_ADAPTERS = {
    SHAPE_REGISTRY: (_get_registry_slots, _set_registry_slots),
    SHAPE_MARKDOWN: (_get_markdown_slots, _set_markdown_slots),
    SHAPE_SHELL: (_get_shell_slots, _set_shell_slots),
}


def get_slot_members(text: str, shape: str) -> dict[str, dict[str, object]]:
    """Echo every slot of one roster shape as member identity -> member payload.

    A name-only shape carries the name as its own payload; the registry carries
    the agent's row, which the resolver then decides field by field through the
    same rule the slot uses.
    """
    return _get_adapter(shape)[0](text)


def set_slot_members(
    release_text: str, slots: dict[str, dict[str, object]], shape: str
) -> str:
    """Rebuild the release skeleton with each slot's resolved members substituted."""
    return _get_adapter(shape)[1](release_text, slots)


def _get_adapter(shape: str):
    try:
        return _ADAPTERS[shape]
    except KeyError as exc:
        raise ShapeError(f"unknown roster shape {shape!r}") from exc


# -- the three-anchor resolution rule -----------------------------------------


def _resolve_members(
    base: dict[str, object], live: dict[str, object], release: dict[str, object]
) -> dict[str, object]:
    """Resolve one slot to release ∪ (live − base), release ordering first.

    Identity is the member name in every shape, so the three cases fall out of
    membership alone: a member the base carried and the release dropped is
    removed, a member present live and absent from base is a live addition and
    is kept, and a member the release added arrives with the release's payload.
    """
    resolved: dict[str, object] = {}
    for name, release_value in release.items():
        if name in live:
            resolved[name] = _resolve_value(base.get(name), live[name], release_value)
        else:
            resolved[name] = release_value
    for name, live_value in live.items():
        if name not in release and name not in base:
            resolved[name] = live_value
    return resolved


def _resolve_value(
    base_value: object, live_value: object, release_value: object
) -> object:
    """Resolve one member's payload, recursing through maps and identity lists.

    No per-field rule is written anywhere: a mapping recurses into the slot
    rule, a list resolves by member identity, and a scalar takes the release
    only where the release moved it off the base.
    """
    if isinstance(release_value, dict) and isinstance(live_value, dict):
        base_map = base_value if isinstance(base_value, dict) else {}
        return _resolve_members(base_map, live_value, release_value)
    if isinstance(release_value, list) and isinstance(live_value, list):
        base_list = base_value if isinstance(base_value, list) else []
        return _resolve_list(base_list, live_value, release_value)
    if release_value != base_value:
        return release_value
    return live_value


def _resolve_list(base: list, live: list, release: list) -> list:
    base_keys = {_get_member_key(value) for value in base}
    release_keys = {_get_member_key(value) for value in release}
    resolved = list(release)
    for value in live:
        key = _get_member_key(value)
        if key not in release_keys and key not in base_keys:
            resolved.append(value)
    return resolved


def _get_member_key(value: object) -> str:
    if isinstance(value, str):
        return value
    return json.dumps(value, sort_keys=True, ensure_ascii=False)


# -- the stand-in base of a first merge ---------------------------------------


def _get_shared_members(
    live: dict[str, object], release: dict[str, object]
) -> dict[str, object]:
    """Reduce the live members to those the release carries too, at live payloads.

    With no base entry nothing tells a user's addition from a vendor row the
    release removed. Left in the base, a live-only name would be dropped as the
    second; left out, it is kept as the first.
    """
    return {
        name: _get_shared_value(live_value, release[name])
        for name, live_value in live.items()
        if name in release
    }


def _get_shared_value(live_value: object, release_value: object) -> object:
    if isinstance(live_value, dict) and isinstance(release_value, dict):
        return _get_shared_members(live_value, release_value)
    if isinstance(live_value, list) and isinstance(release_value, list):
        release_keys = {_get_member_key(value) for value in release_value}
        return [value for value in live_value if _get_member_key(value) in release_keys]
    return live_value


def _get_bootstrap_notice(
    roster_path: str,
    live_slots: dict[str, dict[str, object]],
    release_slots: dict[str, dict[str, object]],
) -> str:
    """Say what a first merge does and name each difference inside the slots.

    A slot the release retired is left out: the merge keeps none of its names.
    """
    differences = [
        difference
        for slot, members in release_slots.items()
        for difference in _find_differences(live_slots.get(slot, {}), members, slot)
    ]
    changed = ", ".join(path for path, is_live_only in differences if not is_live_only)
    live_only = ", ".join(path for path, is_live_only in differences if is_live_only)
    notice = (
        f"ROSTER BOOTSTRAP: {roster_path} had no base entry — the installed file "
        "stands in as the base: a value that differs takes the release's, and a "
        "name only the installed file carries is kept, even one the release removed."
        + (f" Values that differ: {changed}." if changed else "")
        + (f" Names only the installed file carries: {live_only}." if live_only else "")
        + " If this run declines the file, a later run merges it that way without "
        "another notice"
    )
    # the names are the installed file's own text → no line break may reach the log
    return "".join(char if char.isprintable() else "?" for char in notice)


def _find_differences(
    live: object, release: object, path: str
) -> Iterator[tuple[str, bool]]:
    """Yield each difference's dotted path and whether only the live side holds it."""
    if isinstance(live, list) and isinstance(release, list):
        live = {_get_member_key(value): value for value in live}
        release = {_get_member_key(value): value for value in release}
    if not (isinstance(live, dict) and isinstance(release, dict)):
        if live != release:
            yield path, False
        return
    for name, live_value in live.items():
        if name in release:
            yield from _find_differences(live_value, release[name], f"{path}.{name}")
        else:
            yield f"{path}.{name}", True


# -- closed-vocabulary validation ---------------------------------------------


def _assert_vocabulary(
    resolved: dict[str, dict[str, object]],
    release: dict[str, dict[str, object]],
    agent_names: object,
    notices: tuple[str, ...],
) -> None:
    """Refuse a resolved member outside the release roster ∪ the on-disk bodies.

    Membership is the whole of a member's identity in every shape, so a
    fabricated or mistyped name is shaped exactly like a real one; this is the
    only site in the merge that can raise on one.
    """
    allowed = set(agent_names)
    for members in release.values():
        allowed |= set(members)
    for slot, members in resolved.items():
        for name in members:
            if name not in allowed:
                raise VocabularyError(
                    f"{slot}: resolved member {name!r} is outside the release "
                    "roster united with the on-disk agent bodies",
                    notices,
                )


# -- entry point ---------------------------------------------------------------


@dataclass(frozen=True)
class RosterCandidate:
    """One roster file's merged text, with whatever the merge had to say."""

    path: str
    text: str
    bootstrapped: bool
    notices: tuple[str, ...]


def build_roster_candidate(
    roster_path: str,
    local_text: str,
    release_text: str,
    agent_names: object,
    base_text: str | None = None,
    state_dir: str | None = None,
) -> RosterCandidate:
    """Merge one roster file from its three anchors, seeding a missing base.

    ``roster_path`` is the manifest-relative path, which selects both the shape
    and the base entry's key. ``base_text`` overrides the store lookup. A path
    with no entry takes what the installed file shares with the release as its base
    and writes that as the entry, so a run declined after this point leaves the next
    one a real base.
    """
    shape = get_shape(roster_path)
    notices: list[str] = []
    if base_text is None:
        base_text = load_roster_base_text(roster_path, state_dir)
    bootstrapped = base_text is None
    live_slots = _get_anchor_slots(local_text, shape, "live")
    release_slots = _get_anchor_slots(release_text, shape, "release")
    if base_text is not None:
        base_slots = _get_anchor_slots(base_text, shape, "base")
    else:
        base_slots = {
            slot: _get_shared_members(members, release_slots.get(slot, {}))
            for slot, members in live_slots.items()
        }
        set_roster_base_text(
            roster_path, set_slot_members(local_text, base_slots, shape), state_dir
        )
        notices.append(_get_bootstrap_notice(roster_path, live_slots, release_slots))
    resolved = {
        slot: _resolve_members(
            base_slots.get(slot, {}), live_slots.get(slot, {}), members
        )
        for slot, members in release_slots.items()
    }
    _assert_vocabulary(resolved, release_slots, agent_names, tuple(notices))
    return RosterCandidate(
        path=roster_path,
        text=set_slot_members(release_text, resolved, shape),
        bootstrapped=bootstrapped,
        notices=tuple(notices),
    )


def withhold_members(
    roster_path: str, candidate_text: str, names: object
) -> tuple[str, tuple[str, ...]]:
    """Drop each named member from every slot of one already-merged candidate.

    The candidate is the skeleton here rather than the release, so everything
    outside the slots stays the text the merge resolved and only membership
    moves. Echoes the reduced text with the names that were actually present.
    """
    shape = get_shape(roster_path)
    withheld = set(names)
    slots = get_slot_members(candidate_text, shape)
    removed = {name for members in slots.values() for name in members} & withheld
    reduced = {
        slot: {name: value for name, value in members.items() if name not in withheld}
        for slot, members in slots.items()
    }
    return set_slot_members(candidate_text, reduced, shape), tuple(sorted(removed))


# -- thin CLI (mirrors the editable_merge invocation seam) ---------------------


def _get_agent_names(agents_dir: str | None) -> list[str]:
    if not agents_dir:
        return []
    return sorted(path.stem for path in Path(agents_dir).glob("*.md"))


def _print_notices(notices: tuple[str, ...]) -> None:
    for notice in notices:
        print(notice, file=sys.stderr)


def _cmd_plan(args: argparse.Namespace) -> int:
    try:
        candidate = build_roster_candidate(
            args.target,
            Path(args.local).read_text(encoding="utf-8"),
            Path(args.release).read_text(encoding="utf-8"),
            _get_agent_names(args.agents_dir),
            base_text=(
                Path(args.base).read_text(encoding="utf-8") if args.base else None
            ),
            state_dir=args.state_dir,
        )
    except VocabularyError as exc:
        _print_notices(exc.notices)
        print(f"ROSTER REFUSED: {args.target}: {exc}", file=sys.stderr)
        return EXIT_VOCABULARY
    except ShapeError as exc:
        print(f"ROSTER REFUSED: {args.target}: {exc}", file=sys.stderr)
        return EXIT_SHAPE
    _print_notices(candidate.notices)
    Path(args.out).write_text(candidate.text, encoding="utf-8")
    print(f"verdict=ok path={candidate.path} bootstrap={int(candidate.bootstrapped)}")
    return EXIT_OK


def _cmd_withhold(args: argparse.Namespace) -> int:
    try:
        text, removed = withhold_members(
            args.target, Path(args.candidate).read_text(encoding="utf-8"), args.name
        )
    except ShapeError as exc:
        print(f"ROSTER WITHHOLD REFUSED: {args.target}: {exc}", file=sys.stderr)
        return EXIT_SHAPE
    Path(args.out).write_text(text, encoding="utf-8")
    print(f"withheld={','.join(removed)} path={args.target}")
    return EXIT_OK


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        prog="roster_merge.py",
        description="Base-aware three-way roster merge candidate (D3).",
    )
    sub = parser.add_subparsers(dest="command", required=True)
    p_plan = sub.add_parser("plan", help="resolve anchors + write a candidate file")
    p_plan.add_argument("--target", required=True, help="manifest-relative roster path")
    p_plan.add_argument("--local", required=True, help="current local file")
    p_plan.add_argument("--release", required=True, help="incoming release file")
    p_plan.add_argument("--base", help="explicit base@install file (else base store)")
    p_plan.add_argument("--out", required=True, help="candidate output path")
    p_plan.add_argument("--agents-dir", help="live agent body dir (closed vocabulary)")
    p_plan.add_argument("--state-dir", help="update state dir override")
    p_withhold = sub.add_parser(
        "withhold", help="drop named members from a generated candidate"
    )
    p_withhold.add_argument(
        "--target", required=True, help="manifest-relative roster path"
    )
    p_withhold.add_argument("--candidate", required=True, help="generated candidate")
    p_withhold.add_argument("--out", required=True, help="reduced candidate output")
    p_withhold.add_argument(
        "--name", action="append", default=[], help="member to drop (repeatable)"
    )
    args = parser.parse_args(argv)
    if args.command == "plan":
        return _cmd_plan(args)
    if args.command == "withhold":
        return _cmd_withhold(args)
    parser.print_usage(sys.stderr)
    return EXIT_USAGE


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
