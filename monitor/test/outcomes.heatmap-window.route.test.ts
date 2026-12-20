// /heatmap window: the bucket timezone's today and the days - 1 before it, cut on that timezone's day edges —
// the same day set Cost and Agents count. meta.bucket_dates names those dates, so the client never derives
// them from its own clock.
// DB: real Postgres — the edge test seeds outcomes under a suite-unique agent name and deletes them by cid.

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import "dotenv/config";

import Fastify, { type FastifyInstance } from "fastify";

// first local import → the zone is set before timezone.ts resolves it
import "./lib/pin-bucket-timezone.js";
import { resetAgentRegistryCache } from "../src/server/agents/registry.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { getHeatmapBucketDates } from "../src/server/outcomes/heatmap.js";
import { registerOutcomesRoutes } from "../src/server/routes/outcomes.js";
import { computeBucketTzToday, DAY_BUCKET_TIMEZONE, shiftIsoDay } from "../src/server/timezone.js";
import type { OutcomeHeatmapResponse } from "../src/server/types/outcomes.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const HEATMAP_WINDOW_REGISTRY_DIR_PREFIX = "heatmap-window-registry-";

const WINDOW_DAYS = 7;

describe("bucket dates are the bucket-tz today and the days - 1 dates before it", () => {
  const rows = [
    { name: "Seoul before 09:00 already counts its own today", now: "2026-09-29T20:30:00Z", days: 7, timeZone: "Asia/Seoul", first: "2026-09-24", last: "2026-09-30" },
    { name: "Seoul after 09:00", now: "2026-09-30T03:00:00Z", days: 7, timeZone: "Asia/Seoul", first: "2026-09-24", last: "2026-09-30" },
    { name: "UTC", now: "2026-09-29T20:30:00Z", days: 7, timeZone: "UTC", first: "2026-09-23", last: "2026-09-29" },
    { name: "Los Angeles evening, UTC already a day ahead", now: "2026-09-30T03:00:00Z", days: 7, timeZone: "America/Los_Angeles", first: "2026-09-23", last: "2026-09-29" },
    { name: "a one-day window is today alone", now: "2026-09-29T20:30:00Z", days: 1, timeZone: "Asia/Seoul", first: "2026-09-30", last: "2026-09-30" },
    { name: "a window crossing a month boundary counts across it", now: "2026-10-01T20:00:00Z", days: 7, timeZone: "Asia/Seoul", first: "2026-09-26", last: "2026-10-02" },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const dates = getHeatmapBucketDates(new Date(row.now), row.days, row.timeZone);
      assert.deepEqual(dates, { first: row.first, last: row.last, count: row.days });
    });
  }
});

describe("/heatmap counts the bucket-tz day window", () => {
  const SUITE_MARKER = `heatmap-window-test-${randomUUID().slice(0, 8)}`;
  const AGENT = `${SUITE_MARKER}-agent`;
  // 00:30 in Seoul, still the previous day in UTC → the bucket-tz today and the UTC date differ
  const EDGE_NOW = Date.parse("2026-07-17T15:30:00Z");
  const EDGE_TODAY = computeBucketTzToday(new Date(EDGE_NOW));
  // one outcome on each side of both window edges, at 00:10 bucket-tz wall clock
  const EDGE_OFFSETS = [-7, -6, 0, 1];
  let app: FastifyInstance;
  let registryDir: string;
  const previousRegistryEnv = process.env.AGENT_REGISTRY_PATH;

  before(async () => {
    registryDir = await mkdtemp(path.join(tmpdir(), HEATMAP_WINDOW_REGISTRY_DIR_PREFIX));
    const registryPath = path.join(registryDir, "agent-registry.json");
    const registry = {
      $schema: "agent-registry",
      version: "1.1",
      agents: { [AGENT]: { domains: ["test"], phase: "implementation", dual_phase: false } },
    };
    await writeFile(registryPath, JSON.stringify(registry), "utf8");
    process.env.AGENT_REGISTRY_PATH = registryPath;
    resetAgentRegistryCache();
    app = Fastify({ logger: false });
    await registerOutcomesRoutes(app);
    await app.ready();
    for (const offset of EDGE_OFFSETS) {
      await getPrisma().$executeRaw`
        INSERT INTO core.outcomes (record_ts, agent, task_type, result, summary, cid)
        VALUES ((${shiftIsoDay(EDGE_TODAY, offset)}::date + TIME '00:10') AT TIME ZONE ${DAY_BUCKET_TIMEZONE}::text,
                ${AGENT}, 'feature'::core."TaskType", 'done'::core."OutcomeResult",
                'heatmap window edge seed', ${`${SUITE_MARKER}${offset}`})
      `;
    }
  });

  after(async () => {
    try {
      await getPrisma().$executeRaw`DELETE FROM core.outcomes WHERE cid LIKE ${`${SUITE_MARKER}%`}`;
      await app.close();
    } finally {
      if (previousRegistryEnv === undefined) {
        delete process.env.AGENT_REGISTRY_PATH;
      } else {
        process.env.AGENT_REGISTRY_PATH = previousRegistryEnv;
      }
      resetAgentRegistryCache();
      deleteTempDirectory(registryDir, HEATMAP_WINDOW_REGISTRY_DIR_PREFIX);
      await disconnectPrisma();
    }
  });

  test("the grid holds the outcomes on both edge days and none outside them, and meta names the same dates", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: EDGE_NOW });
    const res = await app.inject({ method: "GET", url: `/api/outcomes/heatmap?days=${WINDOW_DAYS}` });
    t.mock.timers.reset();

    assert.equal(res.statusCode, 200, res.body);
    const { data, meta } = res.json() as OutcomeHeatmapResponse;
    // both inside seeds sit at 00:10 bucket-tz → hour 0 of their own weekday
    const insideDays = [shiftIsoDay(EDGE_TODAY, -6), EDGE_TODAY];
    // the registry fixture names only the seed agent → the grid counts nothing else
    assert.equal(meta.total_count, 2);
    for (const day of insideDays) {
      const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
      assert.ok((data[dow]?.[0] ?? 0) >= 1, `the ${day} seed counts on its own weekday`);
    }
    assert.deepEqual(meta.bucket_dates, { first: insideDays[0], last: EDGE_TODAY, count: WINDOW_DAYS });
    assert.equal(meta.period_start, insideDays[0]);
    assert.equal(meta.period_end, EDGE_TODAY);
  });
});
