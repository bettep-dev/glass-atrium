// agent-registry cache invalidation regression — a defect where, when a DELETE commit rewrote the registry file
// out-of-process, the singleton cache didn't refresh and the deleted agent kept being exposed.
// Pins two refresh paths: (1) immediate eviction by explicit invalidateAgentRegistryCache,
// (2) mtime revalidation — automatic reload on a file mtime change alone. No DB dependency (fs fixture).
// Runner: npx tsx --test test/agents.registry-cache.unit.test.ts

import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  invalidateAgentRegistryCache,
  loadAgentRegistry,
  resetAgentRegistryCache,
} from "../src/server/agents/registry.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const REGISTRY_CACHE_TEST_DIR_PREFIX = "registry-cache-test-";

let tmpRoot: string;
let registryPath: string;
let savedRegistryPath: string | undefined;

function registryWith(...names: string[]): string {
  const agents: Record<string, unknown> = {};
  for (const name of names) {
    agents[name] = { domains: ["test"], phase: "implementation", dual_phase: false };
  }
  return JSON.stringify({ $schema: "agent-registry", version: "1.1", agents });
}

before(() => {
  savedRegistryPath = process.env.AGENT_REGISTRY_PATH;
});

after(async () => {
  if (savedRegistryPath === undefined) {
    delete process.env.AGENT_REGISTRY_PATH;
  } else {
    process.env.AGENT_REGISTRY_PATH = savedRegistryPath;
  }
  resetAgentRegistryCache();
  if (tmpRoot !== undefined) {
    deleteTempDirectory(tmpRoot, REGISTRY_CACHE_TEST_DIR_PREFIX);
  }
});

beforeEach(async () => {
  if (tmpRoot !== undefined) {
    deleteTempDirectory(tmpRoot, REGISTRY_CACHE_TEST_DIR_PREFIX);
  }
  tmpRoot = await mkdtemp(join(tmpdir(), REGISTRY_CACHE_TEST_DIR_PREFIX));
  registryPath = join(tmpRoot, "agent-registry.json");
  process.env.AGENT_REGISTRY_PATH = registryPath;
  resetAgentRegistryCache();
});

test("explicit invalidation: the next load after invalidate excludes the deleted agent", async () => {
  await writeFile(registryPath, registryWith("agent-a", "agent-b"), "utf8");
  const first = await loadAgentRegistry();
  assert.ok(first.has("agent-a"));

  // Simulates an out-of-process DELETE — rewrites the file with agent-a removed.
  await writeFile(registryPath, registryWith("agent-b"), "utf8");
  invalidateAgentRegistryCache();

  const second = await loadAgentRegistry();
  assert.strictEqual(second.has("agent-a"), false, "the deleted agent is excluded on re-query");
  assert.ok(second.has("agent-b"));
});

test("mtime revalidation: automatic reload on an mtime change alone, without explicit invalidation", async () => {
  await writeFile(registryPath, registryWith("agent-a"), "utf8");
  const first = await loadAgentRegistry();
  assert.ok(first.has("agent-a"));

  // After rewriting, push mtime clearly into the future so the stat comparison deterministically mismatches
  // (avoids a same-ms rewrite — this path is verified without explicit invalidate).
  await writeFile(registryPath, registryWith("agent-c"), "utf8");
  const future = new Date(Date.now() + 5000);
  await utimes(registryPath, future, future);

  const second = await loadAgentRegistry();
  assert.strictEqual(second.has("agent-a"), false, "mtime change → reload");
  assert.ok(second.has("agent-c"));
});

test("mtime unchanged: without a rewrite the cache instance is reused", async () => {
  await writeFile(registryPath, registryWith("agent-a"), "utf8");
  const first = await loadAgentRegistry();
  const second = await loadAgentRegistry();
  assert.strictEqual(first, second, "same file → same Map instance (avoids re-parsing)");
});
