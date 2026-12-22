#!/usr/bin/env bash
# wiki-query.sh — SQLite FTS5 backend for wiki knowledge search.
#
# Queries wiki.sqlite, ranks a title match over a tag match over a content match
# (BM25 field weights) and returns the top-5 results.
#
# Dispatch strategy:
#   * Query is pure ASCII printable  -> notes_fts (unicode61 tokenizer)
#   * Query contains any non-ASCII   -> notes_tri (trigram tokenizer, CJK)
#     The trigram table matches 3+ characters only: a shorter word is matched
#     as a literal substring of title / tags / content and ANDed with the rest.
#     Short words alone: title match first, then tags, then content; newest first.
#
# Usage:
#   wiki-query.sh "keyword phrase"           # full-text match
#   wiki-query.sh --tag <tag>                # filter by tag (exact, space-token)
#   wiki-query.sh --type concept             # filter by note type
#   wiki-query.sh --tag android --type concept
#
# Exit codes:
#   0  success (including "no results")
#   1  query error / DB error
#
# Output: one result per line
#   <n>. [<type>] <title> (<path>) — <snippet>
# A word with no letter or digit is not searched; it is named on one last line:
#   [wiki-query] note: not searched (no searchable characters): <words>

set -Eeuo pipefail
IFS=$'\n\t'

# WIKI_ROOT: single source of truth for the wiki data root. Default = the
# glass-atrium store; WIKI_ROOT env overrides for tests / alternate roots.
WIKI_ROOT="${WIKI_ROOT:-${HOME}/.glass-atrium/wiki}"
readonly WIKI_ROOT
readonly WIKI_BASE="${WIKI_ROOT}"
readonly INDEX_DIR="${WIKI_BASE}/index"
readonly DB_PATH="${INDEX_DIR}/wiki.sqlite"
readonly TOP_K=5

log_err() { printf '[wiki-query] %s\n' "$*" >&2; }

# Parse args
QUERY=""
FILTER_TAG=""
FILTER_TYPE=""

while (( $# > 0 )); do
  case "$1" in
    --tag)
      [[ -n "${2:-}" ]] || { log_err "--tag requires value"; exit 1; }
      FILTER_TAG="$2"
      shift 2
      ;;
    --type)
      [[ -n "${2:-}" ]] || { log_err "--type requires value"; exit 1; }
      FILTER_TYPE="$2"
      shift 2
      ;;
    -h|--help)
      # BASH_SOURCE[0] points at this script regardless of $0 (symlink / PATH /
      # `sh -c` invocation can leave $0 non-readable). Lines 3-27 = the header
      # usage block, kept as the single source of truth.
      sed -n '3,27p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      if [[ -z "${QUERY}" ]]; then
        QUERY="$1"
      else
        QUERY="${QUERY} $1"
      fi
      shift
      ;;
  esac
done

if [[ -z "${QUERY}" && -z "${FILTER_TAG}" && -z "${FILTER_TYPE}" ]]; then
  echo '[wiki-query] usage: wiki-query.sh "keywords" | --tag <tag> | --type <type>'
  exit 0
fi

# DB presence check
# Loud-Fail: index/ present but .sqlite absent = relocation-miss (DB went
# missing) → exit 1, not a silent "empty". index/ itself absent = never
# initialized → legitimately empty, exit 0.
if [[ ! -f "${DB_PATH}" ]]; then
  if [[ -d "${INDEX_DIR}" ]]; then
    log_err "index dir exists but DB is absent: ${DB_PATH}"
    log_err "WIKI_ROOT=${WIKI_ROOT} — possible relocation-miss; verify the configured wiki root"
    exit 1
  fi
  echo "[wiki-query] wiki is empty (DB not initialized: ${DB_PATH})"
  exit 0
fi

command -v python3 >/dev/null 2>&1 || { log_err "python3 not in PATH"; exit 1; }

# TTY color detection (passed to Python via env)
if [[ -t 1 ]]; then
  export WIKI_QUERY_TTY=1
else
  export WIKI_QUERY_TTY=0
fi

export WIKI_QUERY_DB="${DB_PATH}"
export WIKI_QUERY_Q="${QUERY}"
export WIKI_QUERY_TAG="${FILTER_TAG}"
export WIKI_QUERY_TYPE="${FILTER_TYPE}"
export WIKI_QUERY_TOPK="${TOP_K}"

python3 - <<'PYEOF'
import os
import re
import sqlite3
import sys

DB       = os.environ["WIKI_QUERY_DB"]
QUERY    = os.environ.get("WIKI_QUERY_Q", "")
TAG      = os.environ.get("WIKI_QUERY_TAG", "")
TYPE_    = os.environ.get("WIKI_QUERY_TYPE", "")
TOPK     = int(os.environ.get("WIKI_QUERY_TOPK", "5"))
USE_TTY  = os.environ.get("WIKI_QUERY_TTY", "0") == "1"

if USE_TTY:
    C_DIM, C_BOLD, C_CYAN, C_RESET = "\033[2m", "\033[1m", "\033[36m", "\033[0m"
else:
    C_DIM = C_BOLD = C_CYAN = C_RESET = ""


# The trigram tokenizer indexes 3-character windows; a shorter word has no token.
TRIGRAM_MIN_CHARS = 3
# Searched columns and their ranking weights, in the search tables' column order (bm25() is positional).
SEARCH_COLUMNS = (("n.title", 3), ("n.tags", 2), ("n.content", 1))
# Excerpt of a row read without snippet(): its length, and the text kept before a hit.
SNIPPET_CHARS = 140
SNIPPET_LEAD = 40


def is_cjk(text: str) -> bool:
    return any(ord(ch) > 127 for ch in text)


def split_words(raw: str, trigram: bool) -> tuple[list[str], list[str], list[str]]:
    """Sort the query words into (ranked, substring, unsearchable).

    Double quotes are stripped from every word: they would break the quoted
    FTS5 phrase. A word with no letter or digit, such as a separator, is
    unsearchable: it is reported and never narrows the result. A ranked word goes
    to MATCH. The trigram table cannot match a word under TRIGRAM_MIN_CHARS
    characters, so such a word is filtered by substring instead.
    """
    ranked: list[str] = []
    substring: list[str] = []
    unsearchable: list[str] = []
    for word in raw.split():
        token = word.replace('"', "")
        if not any(ch.isalnum() for ch in token):
            unsearchable.append(word)
        elif trigram and len(token) < TRIGRAM_MIN_CHARS:
            substring.append(token)
        else:
            ranked.append(token)
    return ranked, substring, unsearchable


def build_match_expr(tokens: list[str]) -> str:
    """Turn the ranked words into an FTS5 MATCH expression.

    Each word is quoted and joined with implicit AND.
    """
    return " ".join(f'"{t}"' for t in tokens)


def like_pattern(word: str) -> str:
    """LIKE pattern (ESCAPE '\\') that matches `word` literally anywhere in a column."""
    for ch in ("\\", "%", "_"):
        word = word.replace(ch, "\\" + ch)
    return f"%{word}%"


def substring_filter(words: list[str]) -> tuple[str, list[object]]:
    """One AND clause per word: the word is in the title, the tags or the content."""
    sql = ""
    params: list[object] = []
    for word in words:
        clause = " OR ".join(f"{col} LIKE ? ESCAPE '\\'" for col, _ in SEARCH_COLUMNS)
        sql += f" AND ({clause})\n"
        params += [like_pattern(word)] * len(SEARCH_COLUMNS)
    return sql, params


def substring_score(words: list[str]) -> tuple[str, list[object]]:
    """Field-weighted hit count: the order of a query that has no ranked word."""
    terms = ["0"]
    params: list[object] = []
    for word in words:
        terms += [f"({col} LIKE ? ESCAPE '\\') * {weight}" for col, weight in SEARCH_COLUMNS]
        params += [like_pattern(word)] * len(SEARCH_COLUMNS)
    return " + ".join(terms), params


def substring_snippet(content: str, words: list[str]) -> str:
    """Excerpt around the first substring word in the content, marked like snippet()."""
    for word in words:
        hit = re.search(re.escape(word), content, re.IGNORECASE)
        if hit:
            start = max(0, hit.start() - SNIPPET_LEAD)
            end = min(len(content), start + SNIPPET_CHARS)
            return (
                (" ... " if start else "")
                + content[start:hit.start()] + "[" + hit.group(0) + "]" + content[hit.end():end]
                + (" ... " if end < len(content) else "")
            )
    return content[:SNIPPET_CHARS]


def render_snippet(snip: str) -> str:
    s = snip.replace("\n", " ").replace("\r", " ")
    return re.sub(r"\s+", " ", s).strip()


def run() -> int:
    conn = sqlite3.connect(DB)
    try:
        rows: list[tuple[str, str, str, str, float]] = []
        trigram = is_cjk(QUERY)
        ranked, substring, unsearchable = split_words(QUERY, trigram)
        if QUERY and not any(word.strip('"') for word in QUERY.split()):
            print("[wiki-query] empty query after tokenization")
            return 0
        filter_sql, filter_params = substring_filter(substring)

        if ranked:
            fts_table = "notes_tri" if trigram else "notes_fts"
            weights = ", ".join(str(weight) for _, weight in SEARCH_COLUMNS)
            sql = f"""
                SELECT
                    n.type,
                    n.title,
                    n.path,
                    snippet({fts_table}, 2, '[', ']', ' ... ', 12) AS snip,
                    bm25({fts_table}, {weights}) AS score
                FROM {fts_table}
                JOIN notes n ON n.id = {fts_table}.rowid
                WHERE {fts_table} MATCH ?
            """
            sql += filter_sql
            params: list[object] = [build_match_expr(ranked), *filter_params]
            if TAG:
                sql += "  AND (' ' || n.tags || ' ') LIKE ?\n"
                params.append(f"% {TAG} %")
            if TYPE_:
                sql += "  AND n.type = ?\n"
                params.append(TYPE_)
            sql += f"ORDER BY score ASC LIMIT {TOPK}"

            try:
                cur = conn.execute(sql, params)
            except sqlite3.OperationalError as exc:
                sys.stderr.write(f"[wiki-query] FTS error: {exc}\n")
                return 1
            rows = list(cur.fetchall())
        elif substring or not QUERY:
            # No ranked word: filter `notes` directly.
            score_sql, params = substring_score(substring)
            sql = (
                "SELECT n.type, n.title, n.path, "
                f"       n.content, {score_sql} AS score "
                "FROM notes n WHERE 1=1" + filter_sql
            )
            params += filter_params
            if TAG:
                sql += " AND (' ' || n.tags || ' ') LIKE ?"
                params.append(f"% {TAG} %")
            if TYPE_:
                sql += " AND n.type = ?"
                params.append(TYPE_)
            # A plain listing has one constant score: ordering by it would bypass the mtime index.
            order = "score DESC, n.mtime DESC" if substring else "n.mtime DESC"
            sql += f" ORDER BY {order} LIMIT {TOPK}"
            rows = [
                (type_, title, path, substring_snippet(content, substring), score)
                for type_, title, path, content, score in conn.execute(sql, params)
            ]

        label_parts = []
        if QUERY:
            label_parts.append(f'"{QUERY}"')
        if TAG:
            label_parts.append(f"tag:{TAG}")
        if TYPE_:
            label_parts.append(f"type:{TYPE_}")
        label = " ".join(label_parts) or "(empty)"

        note = ""
        if unsearchable:
            note = (
                "[wiki-query] note: not searched (no searchable characters): "
                + " ".join(dict.fromkeys(unsearchable))
            )

        if not rows:
            print(f"[wiki-query] {label} — no matching wiki documents")
            if note:
                print(note)
            return 0

        print(
            f"{C_BOLD}[wiki-query] {label}{C_DIM} results "
            f"(top {TOPK}):{C_RESET}"
        )
        for idx, (type_, title, path, snip, _score) in enumerate(rows, 1):
            snippet_clean = render_snippet(snip or "")
            print(
                f"  {idx}. [{C_CYAN}{type_ or '?'}{C_RESET}] "
                f"{C_BOLD}{title}{C_RESET} ({path}) "
                f"{C_DIM}— {snippet_clean}{C_RESET}"
            )
        if note:
            print(note)
        return 0
    finally:
        conn.close()


sys.exit(run())
PYEOF
