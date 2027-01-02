// A register whose folder the usage store cannot take: the same answer as ever, and a log line that never names the folder.
// Runner: npx tsx --test test/usage.folder-note.unit.test.ts (no connection is ever given out → no database is needed)

import test, { type TestContext, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import Fastify, { type FastifyInstance } from "fastify";
import pg from "pg";

import { disconnectPrisma } from "../src/server/db.js";
import { registerQueueRoutes } from "../src/server/routes/queue.js";
import { deleteDirectory } from "./lib/remove-dir.js";

const PORT = 16145;

const fixtureRoot = mkdtempSync(path.join(tmpdir(), "usage-folder-note-"));
const dir = { home: path.join(fixtureRoot, "home"), unusual: path.join(fixtureRoot, "Claude profiles", "클로드 설정 (2)") };

after(async () => {
  await disconnectPrisma();
  deleteDirectory(fixtureRoot);
});

async function buildApp(t: TestContext, logLines: string[]): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: "trace", stream: { write: (line: string) => { logLines.push(line); } } } });
  t.after(() => app.close());
  await registerQueueRoutes(app, { port: PORT, homeDir: dir.home, cliPath: "/opt/atrium-test/scripts/atrium-queue.sh", imageDir: path.join(fixtureRoot, "images"), scannerPath: "/opt/atrium-test/scripts/lib/secret-scan.sh", hostProgramPath: null });
  await app.ready();
  return app;
}

/** The warnings, once one is there → the route lists the folder unawaited. */
async function getWarnings(logLines: string[]): Promise<Array<Record<string, unknown>>> {
  const read = () => logLines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.level === 40);
  for (let attempt = 0; attempt < 80 && read().length === 0; attempt += 1) await delay(25);
  return read();
}

test("a register whose folder the store cannot take is answered by the folder check alone, and one warning tells of it without the folder", async (t) => {
  for (const folder of Object.values(dir)) mkdirSync(folder, { recursive: true });
  t.mock.method(pg.Pool.prototype, "connect", async () => {
    throw new Error(`no connection for ${dir.unusual}`);
  });
  const logLines: string[] = [];
  const app = await buildApp(t, logLines);

  const response = await app.inject({
    method: "POST",
    url: "/api/queue/sessions/register",
    headers: { host: `127.0.0.1:${PORT}` },
    payload: { sessionId: randomUUID(), pid: process.pid, cwd: fixtureRoot, configDir: dir.unusual },
  });

  const warnings = await getWarnings(logLines);
  assert.deepEqual([response.statusCode, response.json().error], [400, "invalid_config_dir"]);
  assert.deepEqual(warnings.map((line) => "err" in line), [false]);
  assert.deepEqual(logLines.filter((line) => line.includes(path.basename(dir.unusual))), []);
});
