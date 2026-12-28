"""Daemon-held HMAC key: seals what the self-improvement daemon writes where an agent can also write.

The daemon writes three kinds of record that a later reader acts on: a per-agent canary file the
SubagentStart hook injects into real subagents, a live trial's pre-registration and decision rows
in the trial ledger, and the owner's approval of a trial's canary text. Each of those locations is
reachable by any process running as the user (the data root, the database). A record is trusted
only when it carries an HMAC made with this key, which lives under the secrets directory — the
directory the delegation gate and the secret-file write hook refuse to agent writes, beside the
headless auth token.

Stdlib only, no import of the hooks tree: the hook can run it as `python3 -I -S` (verify-canary),
and a shell caller can check a won trial the same way (verify-win).

Key file: `${GA_DATA_ROOT:-$HOME/.glass-atrium}/secrets/autoagent-signing.key`, 64 hex characters,
mode 0600 in a 0700 directory, owned by the user. Anything else (a symlink, a group- or
world-readable file, another owner) is refused, never repaired: a key that may have been read is not
a key.
"""

from __future__ import annotations

import contextlib
import errno
import hashlib
import hmac
import json
import os
import re
import stat
import sys
from collections.abc import Iterator, Mapping
from pathlib import Path
from typing import NamedTuple

SECRETS_DIR_NAME = "secrets"
KEY_FILE_NAME = "autoagent-signing.key"
APPROVALS_DIR_NAME = "trial-approvals"
KEY_HEX_LENGTH = 64
_KEY_RE = re.compile(r"^[0-9a-f]{64}$")
_TRIAL_KEY_RE = re.compile(r"^[0-9a-f]{64}$")
_SAFE_AGENT_RE = re.compile(r"^[A-Za-z0-9_-]+$")
# a canary file is at most the hook's CANARY_FILE_MAX_BYTES; an approval record is far smaller
_MAX_RECORD_BYTES = 16384


class PURPOSE:
    """Domain separation: a tag made for one record kind never verifies as another."""

    CANARY_FILE = "canary-file/v1"
    PREREGISTRATION = "live-preregistration/v1"
    LIVE_DECISION = "live-decision/v1"
    TRIAL_APPROVAL = "trial-approval/v1"


class SigningKeyUnavailable(OSError):
    """The key is absent (and not created), or its file or directory is not safe to trust."""


def get_base_root() -> Path:
    """`${GA_DATA_ROOT:-$HOME/.glass-atrium}` — the ga_paths.get_base_root rule, restated stdlib-only."""
    override = os.environ.get("GA_DATA_ROOT")
    if override:
        return Path(override)
    return Path(os.environ.get("HOME") or str(Path.home())) / ".glass-atrium"


def get_secrets_dir() -> Path:
    return get_base_root() / SECRETS_DIR_NAME


def get_key_path() -> Path:
    return get_secrets_dir() / KEY_FILE_NAME


@contextlib.contextmanager
def _open_secrets_dir(*, should_create: bool) -> Iterator[int]:
    """A descriptor on the secrets directory, opened without following a symlink; owner-only."""
    root = get_base_root()
    if should_create:
        root.mkdir(parents=True, exist_ok=True)
    parent = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        if should_create:
            with contextlib.suppress(FileExistsError):
                os.mkdir(SECRETS_DIR_NAME, 0o700, dir_fd=parent)
        try:
            fd = os.open(
                SECRETS_DIR_NAME, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent
            )
        except FileNotFoundError as exc:
            raise SigningKeyUnavailable(f"{get_secrets_dir()}: absent") from exc
        except OSError as exc:
            if exc.errno in (errno.ENOTDIR, errno.ELOOP):
                raise SigningKeyUnavailable(
                    f"{get_secrets_dir()}: a symlink or not a directory"
                ) from exc
            raise
    finally:
        os.close(parent)
    try:
        _check_owner_only(os.fstat(fd), get_secrets_dir(), is_dir=True)
        yield fd
    finally:
        os.close(fd)


def _check_owner_only(info: os.stat_result, path: Path, *, is_dir: bool) -> None:
    if info.st_uid != os.getuid():
        raise SigningKeyUnavailable(f"{path}: owned by uid {info.st_uid}, not this user")
    if info.st_mode & 0o077:
        kind = "directory" if is_dir else "file"
        raise SigningKeyUnavailable(
            f"{path}: {kind} mode {stat.S_IMODE(info.st_mode):04o} grants group or other access"
        )


def get_key(*, should_create: bool = False) -> bytes:
    """The key's 32 bytes. Raises SigningKeyUnavailable when absent and not created, or unsafe.

    should_create: write a fresh key when none exists (the daemon's writing stages only — a reader
    that finds no key verifies nothing).
    """
    with _open_secrets_dir(should_create=should_create) as dir_fd:
        if should_create:
            _create_key(dir_fd)
        try:
            fd = os.open(KEY_FILE_NAME, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
        except FileNotFoundError as exc:
            raise SigningKeyUnavailable(f"{get_key_path()}: absent") from exc
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise SigningKeyUnavailable(f"{get_key_path()}: a symlink") from exc
            raise
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                raise SigningKeyUnavailable(f"{get_key_path()}: not a regular file")
            _check_owner_only(info, get_key_path(), is_dir=False)
            raw = os.read(fd, KEY_HEX_LENGTH + 2)
        finally:
            os.close(fd)
    text = raw.decode("ascii", "replace").strip()
    if not _KEY_RE.fullmatch(text):
        raise SigningKeyUnavailable(f"{get_key_path()}: not {KEY_HEX_LENGTH} lowercase hex digits")
    return bytes.fromhex(text)


def _create_key(dir_fd: int) -> None:
    """A fresh key, written whole under a temporary name and then linked to its own: a failed write
    leaves no key, and a link never replaces one → a racing writer keeps the first.
    The temporary name ends in the key's own → the hooks' key-file rules hold for both."""
    if KEY_FILE_NAME in os.listdir(dir_fd):
        return
    temp = f".{os.urandom(6).hex()}.{KEY_FILE_NAME}"
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
    try:
        with os.fdopen(fd, "w", encoding="ascii") as handle:
            handle.write(os.urandom(32).hex() + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        with contextlib.suppress(FileExistsError):
            os.link(temp, KEY_FILE_NAME, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temp, dir_fd=dir_fd)


def _get_message(purpose: str, fields: Mapping[str, object]) -> bytes:
    for name, value in fields.items():
        if value is not None and not isinstance(value, (str, int)):
            raise TypeError(f"field {name} is {type(value).__name__}; only str, int or None is sealed")
        if isinstance(value, bool):
            raise TypeError(f"field {name} is bool; only str, int or None is sealed")
    return json.dumps(
        {"purpose": purpose, "fields": dict(fields)},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    ).encode("ascii")


def sign(purpose: str, fields: Mapping[str, object], *, key: bytes | None = None) -> str:
    """HMAC-SHA256 tag (hex) over the purpose and the fields. Raises SigningKeyUnavailable."""
    secret = key if key is not None else get_key(should_create=True)
    return hmac.new(secret, _get_message(purpose, fields), hashlib.sha256).hexdigest()


def verify(purpose: str, fields: Mapping[str, object], tag: object, *, key: bytes | None = None) -> bool:
    """True only when the tag is this key's for exactly these fields; False on any fault, an
    absent or unsafe key included — an unverifiable record is an untrusted one."""
    if not isinstance(tag, str) or not re.fullmatch(r"[0-9a-f]{64}", tag):
        return False
    try:
        secret = key if key is not None else get_key()
        expected = hmac.new(secret, _get_message(purpose, fields), hashlib.sha256).hexdigest()
    except (OSError, TypeError, ValueError):
        return False
    return hmac.compare_digest(expected, tag)


# -- canary files ---------------------------------------------------------------------------------


def get_canary_fields(agent_key: str, body: Mapping[str, object]) -> dict[str, object]:
    """The sealed fields of one canary file: its own name (the agent key) and every body field
    the hook acts on. The text itself is bound through its sha256, which the hook checks."""
    return {
        "agent": agent_key,
        "salt": body.get("salt"),
        "text_sha256": body.get("text_sha256"),
        "expires_at": body.get("expires_at"),
    }


def is_canary_body_sealed(agent_key: str, body: object, *, key: bytes | None = None) -> bool:
    """A canary body is trusted when it is an object whose mac seals its fields under its name, and
    whose text hashes to the sealed text_sha256."""
    if not isinstance(body, dict) or not _SAFE_AGENT_RE.fullmatch(agent_key):
        return False
    text = body.get("text")
    if not isinstance(text, str):
        return False
    try:
        actual = hashlib.sha256(text.encode("utf-8")).hexdigest()
    except UnicodeEncodeError:
        return False
    if actual != body.get("text_sha256"):
        return False
    fields = get_canary_fields(agent_key, body)
    if any(
        isinstance(fields[name], bool) or not isinstance(fields[name], int)
        for name in ("salt", "expires_at")
    ):
        return False
    return verify(PURPOSE.CANARY_FILE, fields, body.get("mac"), key=key)


def verify_canary_file(path: Path, agent_key: str, *, key: bytes | None = None) -> bool:
    """The hook's check: a regular file (no symlink) within the size bound whose body is sealed."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        return False
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > _MAX_RECORD_BYTES:
            return False
        raw = os.read(fd, _MAX_RECORD_BYTES + 1)
    finally:
        os.close(fd)
    return verify_canary_bytes(raw, agent_key, key=key)


def verify_canary_bytes(raw: bytes, agent_key: str, *, key: bytes | None = None) -> bool:
    """The same check on bytes already read: the hook verifies exactly the bytes it delivers from."""
    if len(raw) > _MAX_RECORD_BYTES:
        return False
    try:
        body = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return False
    return is_canary_body_sealed(agent_key, body, key=key)


# -- owner approval of a trial's canary text -----------------------------------------------------


def get_approval_fields(trial_key: str, agent: str, text_sha256: str) -> dict[str, object]:
    return {"trial_key": trial_key, "agent": agent, "text_sha256": text_sha256}


@contextlib.contextmanager
def _open_approvals_dir(*, should_create: bool) -> Iterator[int]:
    with _open_secrets_dir(should_create=should_create) as secrets_fd:
        if should_create:
            with contextlib.suppress(FileExistsError):
                os.mkdir(APPROVALS_DIR_NAME, 0o700, dir_fd=secrets_fd)
        try:
            fd = os.open(
                APPROVALS_DIR_NAME,
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                dir_fd=secrets_fd,
            )
        except FileNotFoundError as exc:
            raise SigningKeyUnavailable(f"{get_secrets_dir() / APPROVALS_DIR_NAME}: absent") from exc
        except OSError as exc:
            if exc.errno in (errno.ENOTDIR, errno.ELOOP):
                raise SigningKeyUnavailable(
                    f"{get_secrets_dir() / APPROVALS_DIR_NAME}: a symlink or not a directory"
                ) from exc
            raise
    try:
        _check_owner_only(os.fstat(fd), get_secrets_dir() / APPROVALS_DIR_NAME, is_dir=True)
        yield fd
    finally:
        os.close(fd)


def write_trial_approval(trial_key: str, agent: str, text_sha256: str, approved_at: str) -> Path:
    """Seal and store the owner's approval of one trial's exact canary text; returns its path."""
    if not _TRIAL_KEY_RE.fullmatch(trial_key) or not _TRIAL_KEY_RE.fullmatch(text_sha256):
        raise ValueError("trial key and text sha256 must each be 64 lowercase hex digits")
    fields = get_approval_fields(trial_key, agent, text_sha256)
    body = {**fields, "approved_at": approved_at, "mac": sign(PURPOSE.TRIAL_APPROVAL, fields)}
    name = f"{trial_key}.json"
    temp = f".{trial_key}.{os.urandom(6).hex()}.tmp"
    with _open_approvals_dir(should_create=True) as dir_fd:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(body, handle)
            os.replace(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        except BaseException:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(temp, dir_fd=dir_fd)
            raise
    return get_secrets_dir() / APPROVALS_DIR_NAME / name


def has_trial_approval(trial_key: str, agent: str, text_sha256: object) -> bool:
    """True only for a sealed approval naming exactly this trial, agent and text hash."""
    if not _TRIAL_KEY_RE.fullmatch(trial_key) or not isinstance(text_sha256, str):
        return False
    try:
        with _open_approvals_dir(should_create=False) as dir_fd:
            fd = os.open(f"{trial_key}.json", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_size > _MAX_RECORD_BYTES:
                    return False
                raw = os.read(fd, _MAX_RECORD_BYTES + 1)
            finally:
                os.close(fd)
        body = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        return False
    if not isinstance(body, dict):
        return False
    fields = get_approval_fields(trial_key, agent, text_sha256)
    if any(body.get(name) != value for name, value in fields.items()):
        return False
    return verify(PURPOSE.TRIAL_APPROVAL, fields, body.get("mac"))


# -- a live trial's pre-registration and win ---------------------------------------------------------
#
# What each seal binds and why a row is refused are defined here, once: the cycle and verify-win,
# the apply script's check, ask the same functions.

PROVENANCE_KEY = "provenance"
_MAX_EVIDENCE_BYTES = 4 * 1024 * 1024


class SEAL_REFUSAL:
    """Why a trial's stored rows are not the daemon's own."""

    UNREADABLE = "its trial rows could not be read"
    OTHER_TRIAL_KEY = "its pre-registration names another trial key"
    NO_PREREGISTRATION_SEAL = "its pre-registration carries no provenance the daemon sealed"
    PREREGISTRATION_UNVERIFIED = "its pre-registration's provenance does not verify under the daemon key"
    NO_WIN_SEAL = "its win carries no provenance the daemon sealed"


def get_live_trial_key(proposal_id: int) -> str:
    """The ledger's trial_key of the live trial that pre-registered a proposal: 64-hex sha256 of
    the proposal id. scripts/_pg_dual_write_daemon.py → get_live_trial_key writes the same value
    (it cannot import this module); autoagent/test/test_daemon_signing.py compares the two."""
    return hashlib.sha256(f"live-trial\x1f{proposal_id}".encode()).hexdigest()


def get_preregistration_seal_fields(payload: object, agent: str) -> dict[str, object] | None:
    """The sealed fields of a pre-registration payload read back with its row's agent; None when
    the payload lacks a field the seal binds."""
    if not isinstance(payload, Mapping):
        return None
    provenance = payload.get(PROVENANCE_KEY)
    canary = payload.get("canary")
    if not isinstance(provenance, Mapping) or not isinstance(canary, Mapping):
        return None
    fields = {
        "agent": agent,
        "target": provenance.get("target"),
        "diff_sha256": provenance.get("diff_sha256"),
        "text_sha256": canary.get("text_sha256"),
        "metric_key": payload.get("metric_key"),
        "detection_start": payload.get("detection_start"),
        "aa_start_id": payload.get("aa_start_id"),
    }
    for name in ("target", "diff_sha256", "text_sha256", "metric_key", "detection_start"):
        if not isinstance(fields[name], str):
            return None
    aa_start_id = fields["aa_start_id"]
    if aa_start_id is not None and (isinstance(aa_start_id, bool) or not isinstance(aa_start_id, int)):
        return None
    return fields


def get_preregistration_refusal(payload: object, agent: str, *, key: bytes | None = None) -> str | None:
    """Why a stored pre-registration is not the daemon's own; None when its seal verifies."""
    fields = get_preregistration_seal_fields(payload, agent)
    if fields is None:
        return SEAL_REFUSAL.NO_PREREGISTRATION_SEAL
    if not verify(PURPOSE.PREREGISTRATION, fields, payload[PROVENANCE_KEY].get("mac"), key=key):
        return SEAL_REFUSAL.PREREGISTRATION_UNVERIFIED
    return None


def get_win_seal_fields(trial_key: str, agent: str, preregistration_mac: str) -> dict[str, object]:
    return {"trial_key": trial_key, "agent": agent, "outcome": "win", "preregistration": preregistration_mac}


class SealedWin(NamedTuple):
    """What a verified won trial pre-registered: the apply lands only this diff, on this target,
    for this agent."""

    diff_sha256: str
    text_sha256: str
    target: str
    agent: str


def get_sealed_win(proposal_id: int, evidence: object, *, key: bytes | None = None) -> SealedWin | str:
    """The sealed values of the won trial that pre-registered a proposal, or why its rows are not
    the daemon's own. evidence: the rows as stored — trial_key, agent, the pre-registration payload
    and the decision payload. The trial key must be the proposal's own, so one trial's sealed rows
    never stand in for another proposal's."""
    if not isinstance(evidence, Mapping):
        return SEAL_REFUSAL.UNREADABLE
    trial_key, agent = evidence.get("trial_key"), evidence.get("agent")
    preregistration, decision = evidence.get("preregistration"), evidence.get("decision")
    if not isinstance(trial_key, str) or not isinstance(agent, str):
        return SEAL_REFUSAL.UNREADABLE
    if trial_key != get_live_trial_key(proposal_id):
        return SEAL_REFUSAL.OTHER_TRIAL_KEY
    refusal = get_preregistration_refusal(preregistration, agent, key=key)
    if refusal is not None:
        return refusal
    provenance = preregistration[PROVENANCE_KEY]
    win = decision.get("win") if isinstance(decision, Mapping) else None
    win_provenance = win.get(PROVENANCE_KEY) if isinstance(win, Mapping) else None
    win_mac = win_provenance.get("mac") if isinstance(win_provenance, Mapping) else None
    win_fields = get_win_seal_fields(trial_key, agent, provenance["mac"])
    if not verify(PURPOSE.LIVE_DECISION, win_fields, win_mac, key=key):
        return SEAL_REFUSAL.NO_WIN_SEAL
    text_sha256 = preregistration["canary"]["text_sha256"]
    return SealedWin(provenance["diff_sha256"], text_sha256, provenance["target"], agent)


def _get_win_evidence(raw: bytes) -> object:
    """The one trial's rows from the bytes on stdin: a JSON list holding exactly one object. None
    for anything else — no row, more than one pre-registration naming the proposal, or bytes that
    are not such a list."""
    if len(raw) > _MAX_EVIDENCE_BYTES:
        return None
    try:
        rows = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        return None
    if not isinstance(rows, list) or len(rows) != 1:
        return None
    return rows[0]


def _main(argv: list[str]) -> int:
    """`verify-canary <path | -> <agent key>` → exit 0 when the file (or, for `-`, the bytes on
    stdin) is sealed, 1 otherwise (no output).

    The SubagentStart hook's check before it delivers a canary block; `-` lets it verify the very
    bytes it read, with no second open a writer could race.

    `verify-win <proposal id>` with the trial's rows on stdin (a JSON list of one object: trial_key,
    agent, preregistration, decision) → exit 0 and one line `diff_sha256|text_sha256|target|agent`
    when the pre-registration and the win both verify under the daemon key; exit 1 and the reason
    on stderr otherwise. A check of a won trial for a caller that cannot import this module.
    """
    if len(argv) == 3 and argv[0] == "verify-canary":
        if argv[1] == "-":
            raw = sys.stdin.buffer.read(_MAX_RECORD_BYTES + 1)
            return 0 if verify_canary_bytes(raw, argv[2]) else 1
        return 0 if verify_canary_file(Path(argv[1]), argv[2]) else 1
    if len(argv) == 2 and argv[0] == "verify-win" and re.fullmatch(r"[1-9][0-9]{0,17}", argv[1]):
        evidence = _get_win_evidence(sys.stdin.buffer.read(_MAX_EVIDENCE_BYTES + 1))
        if evidence is None:
            sys.stderr.write("not exactly one pre-registration with a decision names it\n")
            return 1
        sealed = get_sealed_win(int(argv[1]), evidence)
        if isinstance(sealed, str):
            sys.stderr.write(sealed + "\n")
            return 1
        if any("|" in value or "\n" in value for value in sealed):
            sys.stderr.write("its sealed values cannot be printed on one line\n")
            return 1
        sys.stdout.write("|".join(sealed) + "\n")
        return 0
    sys.stderr.write(
        "usage: daemon_signing.py verify-canary <path | -> <agent key>\n"
        "       daemon_signing.py verify-win <proposal id>   (the trial's rows as JSON on stdin)\n"
    )
    return 2


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
