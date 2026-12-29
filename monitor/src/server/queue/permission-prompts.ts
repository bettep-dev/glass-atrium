// Permission-prompt report store: which agent of which session a local hook says waits at a permission prompt, held in this
// process's memory only. A report is an unauthenticated claim, for display only: nothing here allows, denies or answers a
// prompt. The items raised from it carry the waiting agent themselves, so a monitor restart loses no open item.

import { randomUUID } from "node:crypto";

import { QueueRequestError } from "./errors.js";
import type { CallAgent, CallCard } from "./held-calls.js";
import { type TargetDeps, getDisplayText, getShownTarget, hasShownTarget } from "./prompt-target.js";

/**
 * - AGENT_CALLS: newest calls one report lists · SESSION_AGENTS / MACHINE_AGENTS: reports held at once, and items open at once (prompt-watch.ts)
 * - KEPT_MS runs from a report's newest call · NAME_LENGTH: code units of an id, code points of a shown name
 * - AGENT_CALLS and NAME_LENGTH are also the prompt CHECK's and columns' limits → queue.schema.test.ts binds them
 */
export const PROMPT_LIMIT = {
  AGENT_CALLS: 8,
  SESSION_AGENTS: 16,
  MACHINE_AGENTS: 64,
  KEPT_MS: 24 * 60 * 60_000,
  NAME_LENGTH: 200,
} as const;

/**
 * Why the hook holds nothing for a call, so that its item has no button: words for display alone, picked by the hook's report.
 * - answering_off: the owner's settings say off · project_settings: the project's own settings reach for the harness
 * - port_unproven: the two port records differ, or the administrator's cannot be vouched for
 * - settings_unproven: a settings file cannot be read, or the account's half of the answer settings is missing or does not match
 * - foreign_hook: another hook on the same event could answer first
 * - untrusted_program: a program the hook runs lies outside the system's own folders
 * - unknown_dialog: no dialog is known to open for this kind of session, agent or permission mode
 * - background_agent: an agent in the background or a teammate, whose dialog opens only once its hook has returned
 * - other_tool: neither a shell command nor a file change
 * - unclear_call: cut off, undecodable, not matching its digest, or a name given twice outside the tool input
 * - too_large · held_calls_full: past a limit of the held-call store (held-calls.ts → HELD_CALL_LIMIT)
 */
export const UNHELD_REASONS = [
  "answering_off",
  "project_settings",
  "port_unproven",
  "settings_unproven",
  "foreign_hook",
  "untrusted_program",
  "unknown_dialog",
  "background_agent",
  "other_tool",
  "unclear_call",
  "too_large",
  "held_calls_full",
] as const;

export type UnheldReason = (typeof UNHELD_REASONS)[number];

/** The waiting agent inside a session; `type` is free text (a subagent's type, or a teammate's own name). */
export interface PromptAgent {
  readonly id: string;
  readonly type: string;
}

export interface PromptReportInput {
  /** Inside an agent this is the parent session's id. */
  readonly sessionId: string;
  /** The host's id of the turn, shared by every call in it. */
  readonly promptId: string;
  /** null → the main session. */
  readonly agent: PromptAgent | null;
  readonly tool: string;
  /** The one short field an item shows, by tool (prompt-target.ts → TARGET_FORM); absent → a tool that shows one is withheld. */
  readonly target?: string | undefined;
  /** absent → the hook holds the call, or its report gave no listed word. */
  readonly unheldReason?: UnheldReason | undefined;
}

type PromptIdentity = Pick<PromptReport, "sessionId" | "promptId" | "agent">;

/** The owner's one deny on the held call `callId`: `sent` once its press is on record, `taken` once the hook collected it. */
export interface PromptPress {
  readonly callId: string;
  /** The pressed call itself; the reported call this stands beside may be another one. */
  readonly card: CallCard;
  readonly state: "sent" | "taken";
}

/** One call the prompt asks about; `target` null with `isWithheld` false → the tool shows its name alone. */
export interface PromptCall {
  readonly id: string;
  readonly tool: string;
  readonly target: string | null;
  readonly isWithheld: boolean;
  readonly reportedAt: Date;
  /** A press made while this was the agent's newest reported call; absent → none was. */
  readonly press?: PromptPress | undefined;
  /** As reported, a claim like the rest: it holds, releases and closes nothing. */
  readonly unheldReason?: UnheldReason | undefined;
}

export interface PromptReport {
  readonly id: string;
  readonly sessionId: string;
  /** null → the main session, or with no call an agent nobody named. */
  readonly agent: PromptAgent | null;
  /** null → nobody reported the prompt: the host's listing showed it at `openedAt`. */
  readonly promptId: string | null;
  /** Oldest first; some may already be answered, as no event names an answered call. Empty → only the host's listing showed the prompt: tool and agent unknown. */
  readonly calls: readonly PromptCall[];
  readonly openedAt: Date;
  /** When another agent of the session last began or ended a wait beside this one; null → it always waited alone. */
  readonly sharedAt: Date | null;
}

export interface OpenedPrompt {
  readonly id: string;
  /** The same agent's report from an earlier turn, removed now → its item is over. */
  readonly replacedId: string | null;
}

/** In-memory store, one report per waiting agent and one per session for the agent a listing leaves unnamed; every access first removes the ones past their age limit. */
export class PermissionPromptRepository {
  private readonly reports = new Map<string, PromptReport>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  /**
   * Records one call an agent waits on. The report stands before the scan starts, its target withheld → an end that arrives
   * meanwhile still finds it, and a scan that fails leaves nothing shown.
   * - same agent, same turn → the call joins the report · a later turn → a new report replaces it (the earlier prompt is over)
   * @throws QueueRequestError 400 `prompt_report_identity` · 429 `prompt_report_cap`; neither carries report text
   */
  async open(input: PromptReportInput, targetDeps: TargetDeps): Promise<OpenedPrompt> {
    const call: PromptCall = {
      id: randomUUID(),
      tool: getDisplayText(input.tool, PROMPT_LIMIT.NAME_LENGTH),
      target: null,
      isWithheld: hasShownTarget(input.tool),
      reportedAt: this.now(),
      unheldReason: input.unheldReason,
    };
    const previous = this.findByAgent(input.sessionId, input.agent?.id ?? null);
    const opened = previous?.promptId === input.promptId ? this.putCall(previous, call) : this.putReport(input, [call], call.reportedAt, previous);
    if (call.isWithheld) this.putTarget(opened.id, call.id, await getShownTarget(input.tool, input.target, targetDeps));
    return opened;
  }

  /**
   * Records a prompt only the host's listing shows, its turn, tool and agent unknown; for a session without a report.
   * @throws QueueRequestError 429 `prompt_report_cap`
   */
  openListed(sessionId: string, listedAt: Date): void {
    this.putReport({ sessionId, promptId: null, agent: null }, [], listedAt, null);
  }

  /**
   * A deny was sent for the agent's held call. Nothing ties a report to a held call → the press stands beside the newest
   * reported call and names its own by its card, so a report that comes late or early makes it no other call's.
   */
  putPressSent({ sessionId, agentId }: CallAgent, call: Omit<PromptPress, "state">): void {
    const report = this.findByAgent(sessionId, agentId);
    const newest = report?.calls.at(-1);
    if (report === null || newest === undefined) return;
    this.reports.set(report.id, { ...report, calls: [...report.calls.slice(0, -1), { ...newest, press: { ...call, state: "sent" } }] });
  }

  /** The hook collected that deny; no call carries it → nothing changes. */
  putPressTaken(callId: string): void {
    for (const [id, report] of this.reports) {
      if (!report.calls.some((call) => call.press?.callId === callId)) continue;
      this.reports.set(id, { ...report, calls: report.calls.map((call) => (call.press?.callId === callId ? { ...call, press: { ...call.press, state: "taken" } } : call)) });
    }
  }

  /** Copies, in the order the agents began to wait. */
  findAll(): PromptReport[] {
    this.deleteExpired();
    return [...this.reports.values()].map((report) => structuredClone(report));
  }

  /** A copy of one report; null when it ended, was replaced or expired. */
  find(id: string): PromptReport | null {
    this.deleteExpired();
    return structuredClone(this.reports.get(id) ?? null);
  }

  /** Removes one report the host shows is over. */
  delete(id: string): void {
    this.reports.delete(id);
  }

  /**
   * An end event of one agent → the id of its report, or null when it has none.
   * Matched by agent id alone: the host also ends agents this store never saw, while the waiting one still waits.
   */
  deleteAgent(sessionId: string, agentId: string | null): string | null {
    const report = this.findByAgent(sessionId, agentId);
    if (report === null) return null;
    this.putSharedAt(sessionId);
    this.reports.delete(report.id);
    return report.id;
  }

  /** A session's end → every agent's report goes. */
  deleteSession(sessionId: string): void {
    for (const report of this.findBySession(sessionId)) this.reports.delete(report.id);
  }

  private findByAgent(sessionId: string, agentId: string | null): PromptReport | null {
    // no turn → a listing's report, whose agent nobody named: never taken for the main session's
    return this.findBySession(sessionId).find((report) => report.promptId !== null && (report.agent?.id ?? null) === agentId) ?? null;
  }

  private findBySession(sessionId: string): PromptReport[] {
    this.deleteExpired();
    return [...this.reports.values()].filter((report) => report.sessionId === sessionId);
  }

  /** A new report in the place of the same agent's `previous` one; the checks come first → a refused report removes nothing. */
  private putReport(input: PromptIdentity, calls: readonly PromptCall[], openedAt: Date, previous: PromptReport | null): OpenedPrompt {
    assertIdentity(input);
    const { sessionId, promptId } = input;
    if (previous === null) this.assertCapacity(sessionId);
    else this.reports.delete(previous.id);
    const agent = input.agent === null ? null : { id: input.agent.id, type: getDisplayText(input.agent.type, PROMPT_LIMIT.NAME_LENGTH) };
    const id = randomUUID();
    this.reports.set(id, { id, sessionId, agent, promptId, calls, openedAt, sharedAt: null });
    this.putSharedAt(sessionId);
    return { id, replacedId: previous?.id ?? null };
  }

  private putSharedAt(sessionId: string): void {
    const held = this.findBySession(sessionId);
    if (held.length < 2) return;
    const sharedAt = this.now();
    for (const report of held) this.reports.set(report.id, { ...report, sharedAt });
  }

  private putCall(report: PromptReport, call: PromptCall): OpenedPrompt {
    this.reports.set(report.id, { ...report, calls: [...report.calls, call].slice(-PROMPT_LIMIT.AGENT_CALLS) });
    return { id: report.id, replacedId: null };
  }

  private putTarget(reportId: string, callId: string, target: string | null): void {
    const report = this.reports.get(reportId);
    if (report === undefined || target === null) return;
    const calls = report.calls.map((call) => (call.id === callId ? { ...call, target, isWithheld: false } : call));
    this.reports.set(reportId, { ...report, calls });
  }

  private assertCapacity(sessionId: string): void {
    if (this.findBySession(sessionId).length < PROMPT_LIMIT.SESSION_AGENTS && this.reports.size < PROMPT_LIMIT.MACHINE_AGENTS) return;
    throw new QueueRequestError(429, "prompt_report_cap", "permission prompt reports are at their session or machine cap");
  }

  private deleteExpired(): void {
    const oldestKept = this.now().getTime() - PROMPT_LIMIT.KEPT_MS;
    for (const [id, report] of this.reports) {
      if (getNewestAt(report).getTime() <= oldestKept) this.reports.delete(id);
    }
  }
}

/** The monitor process's one store → the routes and the sweep share it. */
export const permissionPrompts = new PermissionPromptRepository();

/** When the agent last asked: its newest call, or the listing that showed the prompt where no call was reported. */
export function getNewestAt(report: { readonly calls: ReadonlyArray<Pick<PromptCall, "reportedAt">>; readonly openedAt: Date }): Date {
  return report.calls.at(-1)?.reportedAt ?? report.openedAt;
}

function assertIdentity(input: PromptIdentity): void {
  const ids = [input.sessionId, ...(input.promptId === null ? [] : [input.promptId]), ...(input.agent === null ? [] : [input.agent.id])];
  if (ids.some((id) => id === "" || id.length > PROMPT_LIMIT.NAME_LENGTH)) {
    throw new QueueRequestError(400, "prompt_report_identity", "a session, prompt or agent id is empty or past its length cap");
  }
}
