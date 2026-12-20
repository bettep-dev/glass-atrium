// agent-registry default path resolution regression test — invariants after the ~/.claude drop.
// Core invariant — with AGENT_REGISTRY_PATH unset, both the registry JSON and the agents/ .md directory
// resolve under ~/.glass-atrium · the legacy ~/.claude must not be referenced by any path.
// Hermetic setup: POSIX os.homedir() prefers the $HOME env, so HOME is redirected to a tmpdir
// to run the default path branch without touching the real home directory.

import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadAgentRegistry,
  loadCanonicalAgentKeys,
  resetAgentRegistryCache,
} from "../src/server/agents/registry.js";
import { deleteTempDirectory } from "./lib/remove-dir.js";

const REGISTRY_DROP_TEST_DIR_PREFIX = "registry-drop-test-";

let tmpHome: string;
let savedHome: string | undefined;
let savedRegistryPath: string | undefined;

// Canonical fixture — under ~/.glass-atrium (the location the default path must reach).
const FIXTURE_ATRIUM_REGISTRY = {
  $schema: "agent-registry",
  version: "1.1",
  agents: {
    "glass-atrium-dev-node": {
      domains: ["nodejs", "esm"],
      phase: "implementation",
      dual_phase: true,
    },
    "glass-atrium-qa-code-reviewer": {
      domains: ["review"],
      phase: "review",
      dual_phase: false,
    },
  },
};

// Decoy fixture — under the legacy ~/.claude. No agent name overlaps the canonical one, so
// if such a name appears in the load result it can be judged a legacy path reference (regression).
const FIXTURE_LEGACY_DECOY_REGISTRY = {
  $schema: "agent-registry",
  version: "1.1",
  agents: {
    "legacy-decoy-agent": {
      domains: ["decoy"],
      phase: "implementation",
      dual_phase: false,
    },
  },
};

// H6 dedupe collision fixture — a prefixed key and its bare alias ("dev-node") coexist in the registry
// + a non-prefixed user-origin key ("custom-helper") that must have no derived alias.
// With flatMap alone and no Set dedupe, "dev-node" appears twice (bare key passthrough +
// alias derived from the prefixed key), so this fixture really catches a dedupe-removal regression.
const FIXTURE_DUAL_MATCH_COLLISION_REGISTRY = {
  $schema: "agent-registry",
  version: "1.1",
  agents: {
    "glass-atrium-dev-node": {
      domains: ["nodejs"],
      phase: "implementation",
      dual_phase: false,
    },
    "dev-node": {
      domains: ["legacy"],
      phase: "implementation",
      dual_phase: false,
    },
    "custom-helper": {
      domains: ["user"],
      phase: "implementation",
      dual_phase: false,
      origin: "user",
    },
  },
};

const ATRIUM_DEV_NODE_MD = `---
description: Node.js ESM CLI and MCP server specialist. Use when building Node tooling.
---

# glass-atrium-dev-node
`;

// Decoy .md — with a description differing from the canonical one; if the value comes from here, agents-dir leaked to legacy.
const LEGACY_DEV_NODE_MD = `---
description: LEGACY DECOY description that must never surface.
---

# glass-atrium-dev-node (legacy decoy)
`;

async function writeAtriumFixtures(home: string): Promise<void> {
  const atriumRoot = join(home, ".glass-atrium");
  await mkdir(join(atriumRoot, "agents"), { recursive: true });
  await writeFile(
    join(atriumRoot, "agent-registry.json"),
    JSON.stringify(FIXTURE_ATRIUM_REGISTRY),
    "utf8",
  );
  await writeFile(
    join(atriumRoot, "agents", "glass-atrium-dev-node.md"),
    ATRIUM_DEV_NODE_MD,
    "utf8",
  );
}

async function writeDualMatchCollisionFixtures(home: string): Promise<void> {
  const atriumRoot = join(home, ".glass-atrium");
  // Places only the registry JSON without agents/ .md — description enrichment tolerates absence
  // (Promise.allSettled → null), so it isn't needed for the key computation check.
  await mkdir(atriumRoot, { recursive: true });
  await writeFile(
    join(atriumRoot, "agent-registry.json"),
    JSON.stringify(FIXTURE_DUAL_MATCH_COLLISION_REGISTRY),
    "utf8",
  );
}

async function writeLegacyDecoyFixtures(home: string): Promise<void> {
  const legacyRoot = join(home, ".claude");
  await mkdir(join(legacyRoot, "agents"), { recursive: true });
  await writeFile(
    join(legacyRoot, "agent-registry.json"),
    JSON.stringify(FIXTURE_LEGACY_DECOY_REGISTRY),
    "utf8",
  );
  await writeFile(
    join(legacyRoot, "agents", "glass-atrium-dev-node.md"),
    LEGACY_DEV_NODE_MD,
    "utf8",
  );
}

before(() => {
  savedHome = process.env.HOME;
  savedRegistryPath = process.env.AGENT_REGISTRY_PATH;
});

after(async () => {
  if (savedHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = savedHome;
  }
  if (savedRegistryPath === undefined) {
    delete process.env.AGENT_REGISTRY_PATH;
  } else {
    process.env.AGENT_REGISTRY_PATH = savedRegistryPath;
  }
  resetAgentRegistryCache();
  if (tmpHome !== undefined) {
    deleteTempDirectory(tmpHome, REGISTRY_DROP_TEST_DIR_PREFIX);
  }
});

beforeEach(async () => {
  // Each test hermetic — new HOME + cache reset + override env removed (forces the default branch).
  if (tmpHome !== undefined) {
    deleteTempDirectory(tmpHome, REGISTRY_DROP_TEST_DIR_PREFIX);
  }
  tmpHome = await mkdtemp(join(tmpdir(), REGISTRY_DROP_TEST_DIR_PREFIX));
  process.env.HOME = tmpHome;
  delete process.env.AGENT_REGISTRY_PATH;
  resetAgentRegistryCache();
});

test("default path: AGENT_REGISTRY_PATH unset → resolves ~/.glass-atrium/agent-registry.json", async () => {
  await writeAtriumFixtures(tmpHome);
  const entries = await loadAgentRegistry();
  assert.strictEqual(entries.size, 2);
  assert.ok(entries.has("glass-atrium-dev-node"));
  assert.ok(entries.has("glass-atrium-qa-code-reviewer"));
});

test("legacy drop: only the ~/.claude registry exists → empty Map (legacy path not referenced)", async () => {
  // ~/.glass-atrium is left empty and only the decoy is placed — had there been a fallback, the decoy would load.
  await writeLegacyDecoyFixtures(tmpHome);
  const entries = await loadAgentRegistry();
  assert.strictEqual(entries.size, 0);
});

test("legacy drop: when both coexist, only ~/.glass-atrium loads, decoy agent absent", async () => {
  await writeAtriumFixtures(tmpHome);
  await writeLegacyDecoyFixtures(tmpHome);
  const entries = await loadAgentRegistry();
  assert.strictEqual(entries.size, 2);
  assert.strictEqual(entries.has("legacy-decoy-agent"), false);
});

test("agents-dir default path: description enriched from ~/.glass-atrium/agents/<name>.md", async () => {
  await writeAtriumFixtures(tmpHome);
  // Decoy .md placed at the same time — a value from the decoy would be a regression where agents-dir resolution leaks to legacy.
  await writeLegacyDecoyFixtures(tmpHome);
  const entries = await loadAgentRegistry();
  const devNode = entries.get("glass-atrium-dev-node");
  assert.ok(devNode !== undefined);
  // Reflects toRoleLine's first-sentence truncation rule.
  assert.strictEqual(
    devNode.description,
    "Node.js ESM CLI and MCP server specialist",
  );
});

test("default path ENOENT: ~/.glass-atrium absent → empty Map fallback (must not block startup)", async () => {
  const entries = await loadAgentRegistry();
  assert.strictEqual(entries.size, 0);
});

test("loadCanonicalAgentKeys: returns the key array of the default-path registry (membership gate SoT)", async () => {
  await writeAtriumFixtures(tmpHome);
  const keys = await loadCanonicalAgentKeys();
  // Reflects the H6 transition-window dual-match — returns prefixed canonical keys + bare legacy aliases together.
  assert.deepStrictEqual(
    [...keys].sort(),
    [
      "dev-node",
      "glass-atrium-dev-node",
      "glass-atrium-qa-code-reviewer",
      "qa-code-reviewer",
    ],
  );
});

// H6 rename-transition-window dual-match regression test — pre-rename DB rows carry bare agent names
// (dev-node etc.), and a prefixed-only IN-list hides that entire history
// (deployment regression: /api/outcomes/search total 0). Mirror implementation:
// monitor/src/server/improvement/style-ref.ts DEV_AGENT_PREFIX dual-match —
// Removed together with the registry.ts side when the transition window ends.
test("transition dual-match: exactly once on a bare alias collision + non-prefixed key passthrough", async () => {
  await writeDualMatchCollisionFixtures(tmpHome);
  const keys = await loadCanonicalAgentKeys();
  // The exact-array assertion pins all three branches:
  // 1. prefixed key + de-prefixed alias returned together (the dual-match itself)
  // 2. the registry's bare "dev-node" and the alias-derived "dev-node" dedupe to one —
  //    removing registry.ts's Set dedupe makes "dev-node" appear twice and fail
  // 3. a non-prefixed user-origin key passes through without a derived alias (passthrough branch)
  assert.deepStrictEqual(
    [...keys].sort(),
    ["custom-helper", "dev-node", "glass-atrium-dev-node"],
  );
});
