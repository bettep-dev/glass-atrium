#!/usr/bin/env bats
# wiki-query.bats — pins how wiki-query.sh treats the words its search tables cannot match.
#
# A query with a non-ASCII character goes to the trigram table, which matches text of three
# characters or more. A shorter word is matched as a literal substring of title, tags and text
# and ANDed with the rest. In either table a word with no letter or digit is not searched: it
# leaves the result as it is and is named on a trailing note line.
#
# Every index is built under BATS_TEST_TMPDIR from the shipped schema with Python's sqlite3
# module, the module wiki-query.sh itself queries with, so the suite needs no sqlite3 binary and
# the live wiki store is neither read nor written.

setup() {
  SCRIPT="${BATS_TEST_DIRNAME}/../wiki-query.sh"
  SCHEMA="${BATS_TEST_DIRNAME}/../wiki-schema.sql"
  export WIKI_ROOT="${BATS_TEST_TMPDIR}/wiki"
  mkdir -p "${WIKI_ROOT}/index"
}

# Builds the index from `path|type|title|tags|mtime|content` rows on stdin.
seed_index() {
  python3 -c '
import sqlite3
import sys

schema, db = sys.argv[1], sys.argv[2]
conn = sqlite3.connect(db)
with open(schema, encoding="utf-8") as handle:
    conn.executescript(handle.read())
for line in sys.stdin.buffer.read().decode("utf-8").splitlines():
    path, type_, title, tags, mtime, content = line.split("|", 5)
    conn.execute(
        "INSERT INTO notes(path, type, title, tags, mtime, content) VALUES (?, ?, ?, ?, ?, ?)",
        (path, type_, title, tags, int(mtime), content),
    )
conn.commit()
conn.close()
' "${SCHEMA}" "${WIKI_ROOT}/index/wiki.sqlite"
}

seed_topics() {
  seed_index <<'ROWS'
notes/query-rewriting.md|concept|쿼리 재작성 기법|rag 검색|300|쿼리 재작성은 검색 품질을 높인다.
notes/vector-store.md|concept|벡터 데이터베이스|db 색인|200|벡터 인덱스 구조와 검색 지연 시간을 다룬다.
notes/prompt-caching.md|concept|프롬프트 캐싱|llm 비용|100|프롬프트 캐싱으로 비용을 줄인다.
raw/vector-article.md|raw|벡터 인덱스 기사|db|50|벡터 인덱스 검색 기사 원문.
ROWS
}

# Each note holds one of the characters a LIKE pattern or an SQL string would treat specially.
seed_special_characters() {
  seed_index <<'ROWS'
notes/percent.md|concept|할인 안내|aa|100|가% 표기 참고자료.
notes/underscore.md|concept|이름 규칙|aa|100|가_나 표기 참고자료.
notes/backslash.md|concept|경로 표기|aa|100|가\나 표기 참고자료.
notes/apostrophe.md|concept|인용 표기|aa|100|가'나 표기 참고자료.
notes/plain.md|concept|일반 문서|aa|100|가나다 표기 참고자료.
ROWS
}

# Runs the script and fails the test on a non-zero exit. Every assertion below is a guarded
# helper or carries `|| return 1`: bash 3.2 does not stop a test on a bare failing `[[ ]]`.
query() {
  run "${SCRIPT}" "$@"
  [[ "${status}" -eq 0 ]] || { printf 'query [%s] exited %s:\n%s\n' "$*" "${status}" "${output}"; return 1; }
}

# Paths of the numbered result lines, in output order, joined with one space.
result_paths() {
  sed -n 's/^  [0-9][0-9]*\. \[[^]]*\] .* (\([^()]*\)) — .*$/\1/p' <<<"${output}" | paste -sd' ' -
}

assert_paths() {
  local got
  got="$(result_paths)"
  [[ "${got}" == "${1}" ]] || { printf 'expected paths [%s], got [%s] in:\n%s\n' "${1}" "${got}" "${output}"; return 1; }
}

assert_line_is() {
  [[ "${lines[${1}]:-}" == "${2}" ]] || { printf 'expected line %s to be [%s] in:\n%s\n' "${1}" "${2}" "${output}"; return 1; }
}

assert_line_count() {
  [[ "${#lines[@]}" -eq "${1}" ]] || { printf 'expected %s lines, got %s in:\n%s\n' "${1}" "${#lines[@]}" "${output}"; return 1; }
}

assert_last_line_is() {
  assert_line_is "$((${#lines[@]} - 1))" "${1}"
}

assert_no_note() {
  [[ "${output}" != *"[wiki-query] note:"* ]] || { printf 'unexpected note line in:\n%s\n' "${output}"; return 1; }
}

@test "a two-syllable word alone finds the note that holds it" {
  seed_topics
  query "쿼리"
  assert_line_is 0 '[wiki-query] "쿼리" results (top 5):'
  assert_line_is 1 '  1. [concept] 쿼리 재작성 기법 (notes/query-rewriting.md) — [쿼리] 재작성은 검색 품질을 높인다.'
  assert_line_count 2
}

@test "a two-syllable word is found in the title, in the tags and in the text" {
  seed_topics
  local row word want
  for row in "기법|notes/query-rewriting.md" "색인|notes/vector-store.md" "지연|notes/vector-store.md"; do
    word="${row%%|*}"
    want="${row#*|}"
    query "${word}"
    assert_paths "${want}"
    assert_no_note
  done
}

@test "short words alone rank a title match over a tag match over a text match, newest first on a tie" {
  seed_index <<'ROWS'
notes/in-text-old.md|concept|첫째 문서|aa|100|여기에 캐시 설명이 있다.
notes/in-text-new.md|concept|둘째 문서|aa|400|캐시 관련 내용이다.
notes/in-tags.md|concept|셋째 문서|캐시|200|다른 본문이다.
notes/in-title.md|concept|캐시 문서|aa|150|다른 본문이다.
notes/unrelated.md|concept|넷째 문서|aa|500|다른 본문이다.
ROWS
  query "캐시"
  assert_paths "notes/in-title.md notes/in-tags.md notes/in-text-new.md notes/in-text-old.md"
}

@test "a longer word ranks a title match over a tag match over a text match in both search tables" {
  seed_index <<'ROWS'
notes/in-text.md|concept|첫째 문서|aa bb|400|재작성 rewriting 설명
notes/in-tags.md|concept|둘째 문서|재작성 rewriting|300|다른 본문 설명
notes/in-title.md|concept|재작성 rewriting|aa bb|200|다른 본문 설명
notes/unrelated-a.md|concept|셋째 문서|aa bb|100|다른 본문 설명
notes/unrelated-b.md|concept|넷째 문서|aa bb|100|다른 본문 설명
notes/unrelated-c.md|concept|다섯째 문서|aa bb|100|다른 본문 설명
notes/unrelated-d.md|concept|여섯째 문서|aa bb|100|다른 본문 설명
ROWS
  local word
  for word in "재작성" "rewriting"; do
    query "${word}"
    assert_paths "notes/in-title.md notes/in-tags.md notes/in-text.md"
  done
}

@test "a short word found only in the title or tags shows the start of the text; deep in the text, its surroundings" {
  {
    printf 'notes/titled.md|concept|캐시 정책|aa|200|본문은 다른 주제를 다룬다.\n'
    printf 'notes/deep.md|concept|긴 문서|aa|100|%s 캐시 %s\n' "$(printf '가나다라마 %.0s' {1..20})" "$(printf '바사아자차 %.0s' {1..40})"
  } | seed_index
  query "캐시"
  assert_line_is 1 '  1. [concept] 캐시 정책 (notes/titled.md) — 본문은 다른 주제를 다룬다.'
  [[ "${lines[2]}" == '  2. [concept] 긴 문서 (notes/deep.md) — ... '*' [캐시] 바사아자차 '*' ...' ]] || return 1
}

@test "a short English word in a Korean query matches whatever its letter case" {
  seed_index <<'ROWS'
notes/lower.md|concept|에이전트 설계|aa|100|ai 에이전트 설계 원칙.
notes/none.md|concept|에이전트 운영|aa|200|에이전트 운영 원칙.
ROWS
  query "AI 에이전트"
  assert_paths "notes/lower.md"
}

@test "two short words must both be in a note" {
  seed_topics
  query "검색 쿼리"
  assert_paths "notes/query-rewriting.md"

  query "쿼리 비용"
  assert_line_is 0 '[wiki-query] "쿼리 비용" — no matching wiki documents'
  assert_line_count 1
}

@test "a short word beside a longer word keeps only the notes that hold both" {
  seed_topics
  query "인덱스"
  assert_paths "raw/vector-article.md notes/vector-store.md"

  query "인덱스 지연"
  assert_paths "notes/vector-store.md"
  assert_no_note
}

@test "a short word no ranked note holds empties the result instead of being dropped" {
  seed_topics
  query "재작성"
  assert_paths "notes/query-rewriting.md"

  query "재작성 비용"
  assert_line_is 0 '[wiki-query] "재작성 비용" — no matching wiki documents'
  assert_line_count 1
}

@test "a short word filters the ranked result without reordering it" {
  seed_index <<'ROWS'
notes/a.md|concept|프롬프트 설계|aa|100|비용 절감 사례를 다룬다.
notes/b.md|concept|운영 기록|aa|200|긴 운영 기록 가운데 프롬프트 변경과 비용 변화를 적는다.
notes/c.md|concept|프롬프트 모음|aa|300|다른 내용을 다룬다.
notes/d.md|concept|프롬프트 프롬프트 사전|프롬프트|400|프롬프트 비용 프롬프트.
ROWS
  query "프롬프트"
  local ranked path expected=""
  ranked="$(result_paths)"
  for path in ${ranked// /$'\n'}; do
    [[ "${path}" == "notes/c.md" ]] || expected="${expected:+${expected} }${path}"
  done
  [[ "${ranked}" != "${expected}" && "${expected}" == *" "*" "* ]] || { printf 'fixture did not rank four notes: [%s]\n' "${ranked}"; return 1; }

  query "프롬프트 비용"
  assert_paths "${expected}"
}

@test "the type and tag filters still apply to a short word" {
  seed_topics
  query "검색" --type raw
  assert_paths "raw/vector-article.md"

  query "검색" --tag rag
  assert_paths "notes/query-rewriting.md"
}

@test "short words alone return at most five results" {
  local i
  for i in 1 2 3 4 5 6 7; do
    printf 'notes/n%s.md|concept|문서 %s|aa|%s|공통 낱말 캐시 본문.\n' "${i}" "${i}" "${i}"
  done | seed_index
  query "캐시"
  assert_line_is 0 '[wiki-query] "캐시" results (top 5):'
  assert_paths "notes/n7.md notes/n6.md notes/n5.md notes/n4.md notes/n3.md"
}

@test "a short word alone matches a percent sign, an underscore, a backslash and a quote literally" {
  seed_special_characters
  local row word want
  for row in '가%|notes/percent.md' '가_|notes/underscore.md' '가\|notes/backslash.md' "가'|notes/apostrophe.md"; do
    word="${row%%|*}"
    want="${row#*|}"
    query "${word}"
    assert_paths "${want}"
  done
}

@test "a special character standing alone beside a Korean word leaves the result as it is and is named" {
  seed_special_characters
  query "참고자료"
  local all word
  all="$(result_paths)"
  assert_line_count 6

  for word in "%" "_" "\\" "'"; do
    query "${word} 참고자료"
    assert_paths "${all}"
    assert_last_line_is "[wiki-query] note: not searched (no searchable characters): ${word}"
  done
}

@test "a separator between two words does not hide the note that holds both words" {
  seed_index <<'ROWS'
notes/korean.md|concept|쿼리 재작성 기법|rag|100|쿼리 재작성은 검색 품질을 높인다.
notes/english.md|concept|Query rewriting|rag|200|Better quality of the answers.
ROWS
  local row words separator want
  for row in '재작성 - 품질을|-|notes/korean.md' '쿼리 & 검색|&|notes/korean.md' \
    'rewriting — quality|—|notes/english.md' 'rewriting -- quality|--|notes/english.md'; do
    IFS='|' read -r words separator want <<<"${row}"
    query "${words}"
    assert_paths "${want}"
    assert_last_line_is "[wiki-query] note: not searched (no searchable characters): ${separator}"
  done
}

@test "double quotes are dropped from a short word, as they are from a longer one" {
  seed_special_characters
  query '"가나"'
  assert_paths "notes/plain.md"
  assert_no_note
}

@test "a query shaped like an SQL statement is searched as text and leaves the index intact" {
  seed_special_characters
  query "가'; DROP TABLE notes;-- 참고자료"
  assert_line_is 0 "[wiki-query] \"가'; DROP TABLE notes;-- 참고자료\" — no matching wiki documents"

  query "가나다"
  assert_paths "notes/plain.md"
}

@test "a word with no letter or digit beside a searchable word is named on a note line after the results" {
  seed_index <<'ROWS'
notes/english.md|concept|Query rewriting|rag|100|Query rewriting - plain notes.
ROWS
  query "rewriting --"
  assert_line_is 0 '[wiki-query] "rewriting --" results (top 5):'
  assert_paths "notes/english.md"
  assert_line_is 2 '[wiki-query] note: not searched (no searchable characters): --'
  assert_line_count 3
}

@test "a query of unsearchable words reports the miss and names the words" {
  seed_topics
  local words
  for words in '-- -' '— ·' '———'; do
    query "${words}"
    assert_line_is 0 "[wiki-query] \"${words}\" — no matching wiki documents"
    assert_line_is 1 "[wiki-query] note: not searched (no searchable characters): ${words}"
    assert_line_count 2
  done
}

@test "a bare quote mark beside a Korean word is named on the note line" {
  seed_topics
  query '쿼리 "'
  assert_paths "notes/query-rewriting.md"
  assert_line_is 2 '[wiki-query] note: not searched (no searchable characters): "'
}

@test "a longer Korean word and an English word keep their result lines and get no note" {
  seed_topics
  query "재작성"
  assert_line_is 0 '[wiki-query] "재작성" results (top 5):'
  [[ "${lines[1]}" == '  1. [concept] 쿼리 재작성 기법 (notes/query-rewriting.md) — '*'[재작성]'* ]] || return 1
  assert_no_note

  query "rag"
  assert_line_is 0 '[wiki-query] "rag" results (top 5):'
  [[ "${lines[1]}" == '  1. [concept] 쿼리 재작성 기법 (notes/query-rewriting.md) — '* ]] || return 1
  assert_no_note
}

@test "a tag or type filter without a query still lists the newest notes with the start of their text" {
  seed_topics
  query --tag db
  assert_line_is 0 '[wiki-query] tag:db results (top 5):'
  assert_line_is 1 '  1. [concept] 벡터 데이터베이스 (notes/vector-store.md) — 벡터 인덱스 구조와 검색 지연 시간을 다룬다.'
  assert_line_is 2 '  2. [raw] 벡터 인덱스 기사 (raw/vector-article.md) — 벡터 인덱스 검색 기사 원문.'

  query --type concept
  assert_paths "notes/query-rewriting.md notes/vector-store.md notes/prompt-caching.md"
  assert_no_note
}
