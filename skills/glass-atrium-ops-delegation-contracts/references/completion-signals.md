# Completion signals — evidence detail behind the three signals

- **Pointer site**: `skills/glass-atrium-ops-orchestrator.md` → `#### Completion signals`.

## Signal (i) — the returned payload

- That the engine returns only after its agents terminate is observed engine behaviour, not a contract.

## Signal (ii) — the terminal on-disk record

- **Location**: the host writes a per-subagent transcript at `<projects-root>/<project-slug>/<session-uuid>/subagents/agent-<id>.jsonl`, with an `agent-<id>.meta.json` sidecar beside it.
  - The path is host-internal and may move: confirm the current location before relying on it.
- **Identification works on the manual path, never on the ultracode path**:
  - manual sidecar — directly under `subagents/`, carrying `agentType` and `description`.
    - `agentType` is often the task name, with the real type in `customAgentType`, so read both.
  - workflow sidecar — under `subagents/workflows/wf_<id>/`, carrying `agentType`, `spawnDepth` and a `description` label that can repeat within one run.
- **Read the tail, not the file**: a full read is itself a budget event.
- **Terminality is structural**: there is no sentinel record.

| Last record, skipping `attachment` entries | State |
|---|---|
| `assistant` entry, `stop_reason: end_turn`, no unmatched `tool_use` | terminated |
| `stop_reason: tool_use`, no matching result | not terminated |

## Signal (iii) — the liveness ledger

- Only (iii) supports "no other writer is live"; it answers whether a child is live, never where.
- `core.agent_events` is written by `hooks/agent-tracker.sh` on SubagentStart and SubagentStop.
- (i) and (ii) enumerate only the terminations you observed, which is why only (iii) answers absence.
- The ledger carries no cwd or worktree column.

## Why each proxy fails

- Trusting a proxy would let the two irreversible moves run while the agent is still working — committing an agent's work, and spawning an index-mutating agent into its worktree.
- File-mtime quiet: a reading or reasoning agent writes nothing for many minutes.
- An `idle` listing entry: it does not separate finished from waiting, and may list peer sessions.
- A commit appearing: an agent may finish without committing, and a commit may belong to another track.

## Idle teammates — open stops

- A named teammate that ends its turn goes idle and stays idle until a message reaches it: the end of a background command of its own does not wake it.
- **Open stop** — a teammate stop where either holds:
  - no `[COMPLETION]` block was ever delivered in its transcript;
  - a background command it started has not reported its end — a block delivered earlier does not close this case.
    - One command is named once: after its mark, the same command still unreported does not open a later stop.
- **Not an open stop**: a stop without a block that follows a delivered block, with no unreported command of its own — a finished teammate waiting for its next task.
- **Send-back**: at an open stop whose own final message carries no valid block, `hooks/track-outcome.sh` sends the teammate back to work once — to finish, to wait for its command in the foreground, or to report `needs_context` in its block.
  - The stop that ends that continuation is not sent back again.
  - A stop that ends on a StructuredOutput call is never sent back.
  - A sent-back teammate gets no open-stop mark.
- **Mark**: an open stop that is let stand gets the open-stop mark (`hooks/lib/open-stop.sh`), written by `hooks/track-outcome.sh`.
  - `hooks/advisory-subagent-budget.sh` → `list_open_stops` prints it once, on the owning main session's next tool call, as `[subagent-open-stop-advisory]` with its reason: `no-block` or `command-unreported`.
  - A stop whose own final message carries a valid block while its command is unreported is marked, not sent back.
- **What the hook cannot see**:
  - a command the teammate detached itself (a trailing `&`, `nohup`) carries no host id and no end notice, so it never makes an open stop;
  - a transcript it cannot read whole (missing, cut by the read cap, or its last line still being written) gives no verdict, so no open stop.

## Backing

- The three signals, the proxy ban and the reversible-action escape are honor-system — no hook consults the ledger at commit or spawn time.
- The idle-teammate line has two hook-backed parts: the send-back holds a teammate's stop once, and the advisory names a teammate once and blocks nothing.
- Reading each idle notice stays the orchestrator's duty.
