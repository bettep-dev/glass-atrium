// agent-registry compatibility field unit tests.
// Core invariant — null when compatibility is undeclared (no throw) · a corrupt/missing registry falls back to an empty Map.

import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadAgentRegistry,
  resetAgentRegistryCache,
} from "../src/server/agents/registry.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const AGENT_REGISTRY_TEST_DIR_PREFIX = "agent-registry-test-";

let tmpRoot: string;
let registryPath: string;

// 3 agents · only some declare compatibility (react-dev undeclared = the backwards-compat check target).
const FIXTURE_PARTIAL_COMPATIBILITY = {
  $schema: "agent-registry",
  version: "1.1",
  agents: {
    "nodejs-dev": {
      domains: ["nodejs", "esm"],
      phase: "implementation",
      dual_phase: true,
      compatibility: "monitor running at 127.0.0.1:16145",
    },
    reporter: {
      domains: ["report", "html-emit"],
      phase: "report",
      dual_phase: false,
      compatibility: "monitor api /clauded-docs available",
    },
    "react-dev": {
      // compatibility deliberately omitted — for the backwards-compat check.
      domains: ["react"],
      phase: "implementation",
      dual_phase: true,
    },
  },
};

before(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), AGENT_REGISTRY_TEST_DIR_PREFIX));
  registryPath = join(tmpRoot, "agent-registry.json");
});

after(async () => {
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
  deleteTempDirectory(tmpRoot, AGENT_REGISTRY_TEST_DIR_PREFIX);
});

beforeEach(() => {
  // Each test hermetic — cache reset + env re-injected.
  resetAgentRegistryCache();
  process.env.AGENT_REGISTRY_PATH = registryPath;
});

test("loadAgentRegistry: valid JSON → parsed into entries", async () => {
  await writeFile(registryPath, JSON.stringify(FIXTURE_PARTIAL_COMPATIBILITY), "utf8");
  const entries = await loadAgentRegistry();
  // All 3 agents returned.
  assert.strictEqual(entries.size, 3);
  assert.ok(entries.has("nodejs-dev"));
  assert.ok(entries.has("reporter"));
  assert.ok(entries.has("react-dev"));
});

test("loadAgentRegistry: agent declaring compatibility → value as is", async () => {
  await writeFile(registryPath, JSON.stringify(FIXTURE_PARTIAL_COMPATIBILITY), "utf8");
  const entries = await loadAgentRegistry();
  const nodejsDev = entries.get("nodejs-dev");
  assert.ok(nodejsDev !== undefined);
  assert.strictEqual(nodejsDev.compatibility, "monitor running at 127.0.0.1:16145");
});

test("loadAgentRegistry: agent without compatibility → null (backwards-compat invariant)", async () => {
  await writeFile(registryPath, JSON.stringify(FIXTURE_PARTIAL_COMPATIBILITY), "utf8");
  const entries = await loadAgentRegistry();
  const reactDev = entries.get("react-dev");
  assert.ok(reactDev !== undefined);
  // Core invariant — omission = null (not a throw).
  assert.strictEqual(reactDev.compatibility, null);
});

test("loadAgentRegistry: ENOENT (no file) → empty Map fallback (must not block server startup)", async () => {
  // Deliberately injects a nonexistent path.
  process.env.AGENT_REGISTRY_PATH = join(tmpRoot, "does-not-exist.json");
  resetAgentRegistryCache();
  const entries = await loadAgentRegistry();
  // Empty Map — the monitor server must boot without a registry (degrade gracefully).
  assert.strictEqual(entries.size, 0);
});

test("loadAgentRegistry: invalid JSON → empty Map fallback (must not block server startup)", async () => {
  await writeFile(registryPath, "{ this is not valid json", "utf8");
  const entries = await loadAgentRegistry();
  // A corrupt registry must not take down the whole server — falls back to an empty Map.
  assert.strictEqual(entries.size, 0);
});

test("AgentRegistryEntry.compatibility: the type allows only string | null", async () => {
  // A non-string, non-null value (number 42) → coerced to null (defensive normalization).
  const malformed = {
    $schema: "agent-registry",
    version: "1.1",
    agents: {
      "bad-agent": {
        domains: ["x"],
        phase: "implementation",
        dual_phase: true,
        compatibility: 42, // deliberately wrong type.
      },
    },
  };
  await writeFile(registryPath, JSON.stringify(malformed), "utf8");
  const entries = await loadAgentRegistry();
  const bad = entries.get("bad-agent");
  assert.ok(bad !== undefined);
  // Defensive normalize — non-strings such as numbers become null (runtime guard).
  assert.strictEqual(bad.compatibility, null);
});

test("AgentRegistryEntry: empty string compatibility → normalized to null", async () => {
  // An empty string is meaningless — treated as equivalent to null.
  const fixture = {
    $schema: "agent-registry",
    version: "1.1",
    agents: {
      "empty-agent": {
        domains: ["x"],
        phase: "implementation",
        dual_phase: true,
        compatibility: "",
      },
    },
  };
  await writeFile(registryPath, JSON.stringify(fixture), "utf8");
  const entries = await loadAgentRegistry();
  const e = entries.get("empty-agent");
  assert.ok(e !== undefined);
  assert.strictEqual(e.compatibility, null);
});
