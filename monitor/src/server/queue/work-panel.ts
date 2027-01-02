// The agents that run on this machine and the machine's state, as scripts/machine-state.sh tells both to every session.
// Program, argument, folder and environment are fixed here → no value from a request reaches the call.

import { homedir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { loadAgentRegistry } from "../agents/registry.js";
import { type TtlCache, createTtlCache } from "../architecture/ttl-cache.js";
import { logger } from "../logger.js";
import { getListingTextOrThrow } from "./host-state.js";
import { getDisplayText } from "./prompt-target.js";
import { shownProject } from "./waiting-line.js";

/**
 * PATH: the system's folders, then Homebrew's for a jq or python3 the system lacks · TIMEOUT_MS: one call, start to end ·
 * KEPT_MS: how long an answer serves later reads.
 * ponytail: the script samples a busy processor for ten seconds → a look with no kept answer waits that long; if too slow, a state kept fresh beside the requests.
 */
const READ = { ARGUMENTS: ["--json"], PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", TIMEOUT_MS: 30_000, KEPT_MS: 10_000 } as const;
/** Code points of the reason → the longest one the script gives stays whole. */
const REASON_MAX = 200;

export interface MachineState {
  /** The script's own word (hooks/lib/machine-state.sh → machine_get_state). */
  readonly state: string;
  readonly reason: string;
  /** null → not read. */
  readonly usedPercent: { readonly cpu: number | null; readonly memory: number | null };
}

export interface RunningAgent {
  /** null → the registry lists no such type. */
  readonly type: string | null;
  /** The name of the folder its session started in. */
  readonly project: string | null;
  readonly since: string | null;
}

/** panel_unread → nothing could be read · agents_unread → the machine's state stands, the agents or the registry of their types could not be read. */
export type WorkPanelFailure = "panel_unread" | "agents_unread";

/** What the page on this Mac is told. */
export interface WorkPanel {
  readonly machine: MachineState | null;
  /** null → not read, never the same as nobody running. */
  readonly agents: readonly RunningAgent[] | null;
  readonly failure: WorkPanelFailure | null;
}

/** What a registered device is told, and any caller not known to be the page on this Mac. */
export interface DeviceWorkPanel {
  readonly agentTypes: ReadonlyArray<{ readonly type: string | null; readonly count: number }> | null;
  readonly failure: WorkPanelFailure | null;
}

// the script writes a word such as `failed` where it has no number
const measured = z.number().nullable().catch(null);
// every other field of an agent, its id, name, session and profile folder among them, is dropped here
const agentSchema = z
  .object({ type: z.string().nullable(), project: shownProject.nullable(), started: measured })
  .transform(({ type, project, started }) => ({ type, project, since: getTime(started) }));
const reportSchema = z.object({
  state: z.string().regex(/^[a-z-]+$/),
  reason: z.string().transform((text) => getDisplayText(text, REASON_MAX)),
  readings: z.object({ cpu: measured, memory: measured }),
  agents: z.object({ list: z.array(agentSchema) }).nullable(),
});

/** The script under an install's root. */
export function getMachineScriptPath(gaRoot: string): string {
  return path.join(gaRoot, "scripts", "machine-state.sh");
}

/** Reads the machine and its agents, one call of the script at a time. */
export class WorkPanelProvider {
  private readonly kept: TtlCache<WorkPanel, []>;
  private running: Promise<WorkPanel> | null = null;

  constructor(
    private readonly scriptPath: string,
    private readonly limits: { timeoutMs?: number; keptMs?: number } = {},
  ) {
    this.kept = createTtlCache(limits.keptMs ?? READ.KEPT_MS, () => this.getSharedPanel());
  }

  /**
   * A kept answer, the one a running call brings, or that of a new call.
   * Never throws: a failed read is an answer with its code, kept like any other → a broken script is not started for every request.
   */
  async getPanel(): Promise<WorkPanel> {
    return this.kept.get();
  }

  private getSharedPanel(): Promise<WorkPanel> {
    return (this.running ??= this.readPanel().finally(() => {
      this.running = null;
    }));
  }

  private async readPanel(): Promise<WorkPanel> {
    try {
      const text = await getListingTextOrThrow({
        program: this.scriptPath,
        args: READ.ARGUMENTS,
        // without the monitor's own variables → the data folder, settings and registry the sessions use
        env: { HOME: homedir(), PATH: READ.PATH },
        cwd: "/",
        timeoutMs: this.limits.timeoutMs ?? READ.TIMEOUT_MS,
      });
      return await getParsedPanelOrThrow(text);
    } catch (error) {
      logger.warn({ err: error }, "the machine's state and its agents could not be read");
      return { machine: null, agents: null, failure: "panel_unread" };
    }
  }
}

/** Counts by type and nothing else: no project, no time, nothing of the machine. */
export function getDevicePanel({ agents, failure }: WorkPanel): DeviceWorkPanel {
  if (agents === null) return { agentTypes: null, failure };
  const counts = new Map<string | null, number>();
  for (const { type } of agents) counts.set(type, (counts.get(type) ?? 0) + 1);
  return { agentTypes: [...counts].map(([type, count]) => ({ type, count })), failure };
}

async function getParsedPanelOrThrow(text: string): Promise<WorkPanel> {
  const { state, reason, readings, agents } = getReportOrThrow(text);
  const machine = { state, reason, usedPercent: readings };
  if (agents === null) return { machine, agents, failure: "agents_unread" };
  // the script passes a teammate's own name on as its type when it cannot read the registry → only a type listed here leaves the server
  const registry = await loadAgentRegistry();
  // empty → the registry was not read, and every agent would pass for one of no registered type
  if (registry.size === 0 && agents.list.length > 0) return { machine, agents: null, failure: "agents_unread" };
  return { machine, agents: agents.list.map((agent) => ({ ...agent, type: registry.has(agent.type ?? "") ? agent.type : null })), failure: null };
}

/** @throws with a fixed cause: the parser's own error can quote the text, a project's path or a session's id in it, and the caller logs what it gets. */
function getReportOrThrow(text: string): z.infer<typeof reportSchema> {
  try {
    return reportSchema.parse(JSON.parse(text));
  } catch {
    throw new Error("the script's output is not the report expected of it");
  }
}

/** null for no time and for one no date can hold. */
function getTime(epochSeconds: number | null): string | null {
  const time = new Date((epochSeconds ?? Number.NaN) * 1000);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}
