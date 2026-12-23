// Agents, Task results, Documents and Learning print agent names through the shared AgentName atom.
//
// Runner: npx tsx --test test/screens.agent-name.client.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  collectText,
  createReactStub,
  findNodes,
  loadScreenModule,
  renderScreen,
  type RenderedNode,
} from "./lib/render-screen.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const AGENTS_SRC = resolve(__dirname, "../public/src/screens/agents.jsx");
const OUTCOMES_SRC = resolve(__dirname, "../public/src/screens/outcomes.jsx");
const DOCS_SRC = resolve(__dirname, "../public/src/screens/clauded-docs.jsx");
const LEARNING_SRC = resolve(__dirname, "../public/src/screens/improvement.jsx");
const LEARNING_SHARED_SRC = resolve(__dirname, "../public/src/screens/improvement-shared.jsx");

type Component = (props: Record<string, unknown>) => unknown;

const FULL = "glass-atrium-dev-react";

const UI_SCALARS: Record<string, unknown> = {
  LOW_N_MIN: 5,
  TONE_ICON: new Proxy({}, { get: () => "dot" }),
  resolveBadge: () => ({ label: "badge", tone: "warn" }),
  resolveResultMeta: () => ({ label: "done", tone: "ok", icon: "check" }),
  formatPctWithDenominator: (pct: number) => `${pct}%`,
  formatKstFull: (iso: string) => iso,
  formatKstDateTime: (iso: string) => iso,
  outcomeShareTone: () => null,
  OUTCOME_BREAKAGE_CRIT_SHARE: 0.05,
  // Table rows contract: each body's rows are a node or `(view) => rows` → a wide view renders them
  Table: ({ bodies, children }: { bodies?: { rows: unknown }[]; children?: unknown }) => ({
    __element: true, type: "ui-atom", props: { atom: "Table", children: (bodies ?? [{ rows: children }])
      .map((body) => (typeof body.rows === "function" ? body.rows({ isStacked: false, columnCount: 0 }) : body.rows)) },
  }),
};

// every other UI member → a transparent host element tagged with its atom name
function uiStub(): unknown {
  return new Proxy(
    {},
    {
      get: (_target, name: string) =>
        name in UI_SCALARS
          ? UI_SCALARS[name]
          : Object.defineProperty(
              (props: Record<string, unknown>) => ({ __element: true, type: "ui-atom", props: { ...props, atom: name } }),
              "name",
              { value: name },
            ),
      has: () => true,
    },
  );
}

async function loadScreen(src: string, neighbours: string[] = []): Promise<Record<string, unknown>> {
  return loadScreenModule(src, { UI: uiStub(), Recharts: uiStub(), React: createReactStub() }, neighbours);
}

const agentsMod = await loadScreen(AGENTS_SRC);
const outcomesMod = await loadScreen(OUTCOMES_SRC);
const docsMod = await loadScreen(DOCS_SRC);
const learningMod = await loadScreen(LEARNING_SRC, [LEARNING_SHARED_SRC]);

function render(mod: Record<string, unknown>, name: string, props: Record<string, unknown>): RenderedNode | string | null {
  const React = mod.React as { createElement: (t: unknown, p: unknown) => unknown };
  return renderScreen(React.createElement(mod[name] as Component, props));
}

const NAME_SITES: Array<[string, Record<string, unknown>, string, Record<string, unknown>]> = [
  ["Agents alarm lane", agentsMod, "AgentAlarmRow", { alarm: { agent: FULL, consecutive_fails: 3 } }],
  ["Agents ledger row", agentsMod, "AgentSummaryRow", {
    agent: { agent_id: FULL, agent_name: FULL, status: "active", success_pct: 90, runs: 10 },
    days: 30, isSelected: false, onSelect: () => {}, trend: null, failure: null, overage: null,
  }],
  ["Agents latency bars", agentsMod, "LatencyBars", { agents: [{ agent_id: FULL, agent_name: FULL, p50_ms: 1, p95_ms: 2, p99_ms: 3 }] }],
  ["Agents success matrix", agentsMod, "SuccessRateMatrixRow", { agent: FULL, cells: {} }],
  ["Agents off-target list", agentsMod, "SuccessRateOffTargetRow", { agent: FULL, pairs: [] }],
  ["Agents failing pairs", agentsMod, "TopNFailingAgentsTable", {
    pairs: [{ agent: FULL, task_type: "feature", failed: 3, rateDenominator: 10 }], failureByAgent: new Map(), days: 30,
  }],
  ["Task results budget-kill list", outcomesMod, "AttributionBudgetKillListO", { rows: [{ agent: FULL, count: 2 }] }],
  ["Task results failure row", outcomesMod, "AgentFailureRowO", {
    row: { agent: FULL, failed: 2, blocked: 0, openCaveats: null, total: 4, rate: 0.5, isLowSample: true }, view: { isStacked: false, columnCount: 6 },
  }],
  ["Task results run event row", outcomesMod, "LoopEventRowO", {
    event: { agent: FULL, event_ts: "2026-01-01T00:00:00Z" }, view: { isStacked: false, columnCount: 4 },
  }],
  ["Task results record row", outcomesMod, "ResultTableRow", {
    row: { agent: FULL, task_type: "feature", result: "done", record_ts: "2026-01-01T00:00:00Z" }, onRowClick: () => {}, closure: null,
  }],
  ["Documents author cell", docsMod, "DocAuthorCellCD", { author: FULL }],
  ["Documents meta panel", docsMod, "DocMetaPanelCD", {
    doc: { id: 1, author: FULL, created_at: "2026-01-01T00:00:00Z", doc_status: "draft" },
    onPickStage: () => {}, togglingIds: new Set(), optimisticStatusOverrides: new Map(), onNavigate: () => {},
  }],
  ["Learning suggestion card", learningMod, "ProposalCardI", {
    row: { id: 7, target_agent: FULL, created_at: "2026-01-01T00:00:00Z" }, onClick: () => {}, onAction: () => {}, pendingActionId: null,
  }],
  ["Learning ledger rows", learningMod, "LedgerPlainRowsI", {
    rows: [{ id: 1, agent: FULL, pattern_signature: "sig", discovered_date: "2026-01-01" }],
  }],
  ["Learning candidate row", learningMod, "CandidateRowI", {
    rank: 1, pattern: { agent: FULL, pattern_signature: "sig", status: "open", frequency: 3 }, maxFreq: 3, onClick: () => {},
  }],
];

test("every agent-name site renders the shared atom with the full name, never the bare prefixed string", () => {
  for (const [label, mod, component, props] of NAME_SITES) {
    const tree = render(mod, component, props);
    const atoms = findNodes(tree, (n) => n.props.atom === "AgentName");
    assert.ok(atoms.some((n) => n.props.name === FULL), `${label}: no AgentName atom for the full name`);
    assert.ok(!collectText(tree).includes(FULL), `${label}: the prefixed name still prints as bare text`);
  }
});
