// Unit tests for clauded-docs/search-sql SQL builder.
// Runner: node:test (built-in) via tsx — npx tsx --test test/clauded-docs.*.test.ts
//
// Scope (DB-free unit tests):
//   - the tsvector weight expression (title=A, author=B, body=D) appears in the SQL text
//   - textual correctness of the pg_bigm OR-branch enabled/disabled branches
//   - user input (q · limit · offset) all serialized as parameter bindings (placeholders) — checked
//   - WHERE clause consistency between rows/count SQL — both kept in sync when bigmEnabled changes
//   - q values such as special characters / Korean / empty string are not inlined into the SQL text (escape-by-bind check)
//
// Note: real DB execution checks are split out into a manual smoke probe (no route-handler integration test
// infrastructure) — this file is limited to the builder pure function's responsibility. When handleSearch is called,
// loadSearchPage (clauded-docs/search-reads.ts) serializes it via prisma.$queryRaw(rowsSql) and the placeholders are replaced with real
// bindings.

import test from "node:test";
import assert from "node:assert/strict";

import { BIGM_PROBE_SQL, buildSearchSql } from "../src/server/clauded-docs/search-sql.js";

// Shared ctx — each test partially changes it via overrides.
// Keeps the excludeArchived=false default — preserves the exact-match invariant of the existing SQL
// (explicit false so the new clause does not appear).
function baseCtx(overrides: Partial<Parameters<typeof buildSearchSql>[0]> = {}) {
  return {
    q: "검색",
    limit: 20,
    offset: 0,
    bigmEnabled: false,
    excludeArchived: false,
    ...overrides,
  };
}

test("buildSearchSql: tsvector weight expression — title=A · author=B · body=D appear explicitly", () => {
  const { rowsSql } = buildSearchSql(baseCtx());
  const sqlText = rowsSql.sql;
  // Weight mapping check — each column must carry the exact weight letter.
  assert.match(sqlText, /setweight\(to_tsvector\('simple', coalesce\(title,\s*''\)\),\s*'A'\)/);
  assert.match(sqlText, /setweight\(to_tsvector\('simple', coalesce\(author,\s*''\)\),\s*'B'\)/);
  assert.match(sqlText, /setweight\(to_tsvector\('simple', coalesce\(indexable_text,''\)\),\s*'D'\)/);
});

test("buildSearchSql: normalization mode 32 explicit — length-normalized rank (high-freq term suppression)", () => {
  const { rowsSql } = buildSearchSql(baseCtx());
  // ts_rank_cd's 3rd argument is the normalization bitmask — 32 = divide by 1 + log(length)
  // (plain 0 means no length correction → body multi-match dominance returns).
  assert.match(rowsSql.sql, /ts_rank_cd\([\s\S]+?websearch_to_tsquery\('simple', \?\),\s*32\s*\)/);
});

test("buildSearchSql: bigmEnabled=false — no bigm_similarity · 0::float8 fallback", () => {
  const { rowsSql, countSql } = buildSearchSql(baseCtx({ bigmEnabled: false }));
  // Checks the bigm_rank fallback in the SELECT clause.
  assert.match(rowsSql.sql, /0::float8 AS bigm_rank/);
  // The bigm_similarity call must appear nowhere in the SQL.
  assert.ok(!/bigm_similarity/.test(rowsSql.sql), "bigm_similarity must not appear when disabled");
  assert.ok(!/bigm_similarity/.test(countSql.sql), "bigm_similarity must not appear in count when disabled");
  // Checks the OR-branch `=%` operator is unused.
  assert.ok(!/=%/.test(rowsSql.sql), "=% operator must not appear when bigm disabled");
  assert.ok(!/=%/.test(countSql.sql), "=% operator must not appear in count when bigm disabled");
});

test("buildSearchSql: bigmEnabled=true — bigm_similarity call + OR-branch (=%) enabled", () => {
  const { rowsSql, countSql } = buildSearchSql(baseCtx({ bigmEnabled: true }));
  // bigm_similarity appears in both rows / ORDER BY.
  assert.match(rowsSql.sql, /monitor\.bigm_similarity\(indexable_text,\s*\?\)::float8/);
  // OR-branch — the Korean substring matching path.
  assert.match(rowsSql.sql, /ts @@ websearch_to_tsquery\('simple', \?\) OR indexable_text =% \?/);
  // The count SQL has the same WHERE clause — rows/count in sync (a mismatch breaks total vs rows.length agreement).
  assert.match(countSql.sql, /ts @@ websearch_to_tsquery\('simple', \?\) OR indexable_text =% \?/);
});

test("buildSearchSql: rows/count WHERE clause in sync — identical on both bigm branches", () => {
  for (const bigmEnabled of [true, false]) {
    const { rowsSql, countSql } = buildSearchSql(baseCtx({ bigmEnabled }));
    // Both SQLs must contain the same matching expression — the total count and page rows share one population.
    const rowsHasOr = /OR indexable_text =%/.test(rowsSql.sql);
    const countHasOr = /OR indexable_text =%/.test(countSql.sql);
    assert.equal(rowsHasOr, countHasOr, `OR branch mismatch when bigmEnabled=${bigmEnabled}`);
  }
});

test("buildSearchSql: no prefix clause generated — the prefix column doesn't exist in the schema (drift guard)", () => {
  // monitor.documents has no prefix column — generating the clause would be a runtime SQL error.
  const { rowsSql, countSql } = buildSearchSql(baseCtx());
  assert.ok(!/prefix::text =/.test(rowsSql.sql), "no prefix clause in rows SQL");
  assert.ok(!/prefix::text =/.test(countSql.sql), "no prefix clause in count SQL");
});

test("buildSearchSql: user input q is not inlined into the SQL text (parameter binding check)", () => {
  // A quote-and-statement input pattern — the Prisma.sql tagged template is responsible for escaping.
  const malicious = `'; DROP TABLE monitor.documents; --`;
  const { rowsSql, countSql } = buildSearchSql(baseCtx({ q: malicious }));
  // If that string appears in the SQL text, binding failed (immediately fatal).
  assert.ok(!rowsSql.sql.includes(malicious), `q must be bound, not inlined — got: ${rowsSql.sql.slice(0, 200)}`);
  assert.ok(!countSql.sql.includes(malicious), `q must be bound, not inlined in count — got: ${countSql.sql.slice(0, 200)}`);
  // Appears at least once (rows) / once (count) in the values array — confirms it is passed as a real binding.
  assert.ok(rowsSql.values.includes(malicious), "q must be present in bound values");
  assert.ok(countSql.values.includes(malicious), "q must be present in count bound values");
});

test("buildSearchSql: limit / offset — placeholder binding · integers only", () => {
  const { rowsSql } = buildSearchSql(baseCtx({ limit: 50, offset: 100 }));
  // LIMIT / OFFSET are bound too — no direct interpolation.
  assert.match(rowsSql.sql, /LIMIT \?/);
  assert.match(rowsSql.sql, /OFFSET \?/);
  assert.ok(rowsSql.values.includes(50), "limit must be in bound values");
  assert.ok(rowsSql.values.includes(100), "offset must be in bound values");
});

test("buildSearchSql: ORDER BY — sorted by lexical_rank + bigm_rank sum", () => {
  const { rowsSql } = buildSearchSql(baseCtx({ bigmEnabled: true }));
  // The ORDER BY clause must use the sum of ts_rank_cd and bigm_similarity as the primary sort key.
  // (Sorting only by the lexical_rank column works per the SQL standard since the SELECT expression is inlined, but the explicit expression is safer.)
  assert.match(
    rowsSql.sql,
    /ORDER BY\s*\(\s*ts_rank_cd\([\s\S]+?\)\s*\+\s*monitor\.bigm_similarity\(indexable_text,\s*\?\)::float8\s*\)\s*DESC/,
  );
  // Keeps the created_at DESC, id DESC secondary sort keys.
  assert.match(rowsSql.sql, /created_at DESC,\s*id DESC/);
});

test("buildSearchSql: ts_headline snippet — separate from the title=A weight · stays based on indexable_text", () => {
  const { rowsSql } = buildSearchSql(baseCtx());
  // The snippet is body-based — unrelated to weights (for UI display).
  assert.match(
    rowsSql.sql,
    /ts_headline\(\s*'simple',\s*indexable_text,\s*websearch_to_tsquery\('simple', \?\)/,
  );
  // Preserves the MaxFragments / MaxWords / MinWords options.
  assert.match(rowsSql.sql, /MaxFragments=2/);
  assert.match(rowsSql.sql, /MaxWords=25/);
  assert.match(rowsSql.sql, /MinWords=8/);
});

test("BIGM_PROBE_SQL: pg_extension lookup — contains only the extname='pg_bigm' literal · no user input", () => {
  // The probe SQL is startup-only — no user input binding.
  assert.equal(BIGM_PROBE_SQL.values.length, 0, "probe SQL must have zero bound values");
  assert.match(BIGM_PROBE_SQL.sql, /pg_extension/);
  assert.match(BIGM_PROBE_SQL.sql, /'pg_bigm'/);
});
