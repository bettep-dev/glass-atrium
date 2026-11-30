// Graceful shutdown on SIGINT/SIGTERM: queue scheduler, remote listener, loopback app, then the database pool.

import type { FastifyInstance } from "fastify";

import { WaitTimeoutError, getWithin } from "./remote/admin-routes.js";

export interface ShutdownSteps {
  readonly stopQueue: () => Promise<void>;
  readonly stopRemote: () => Promise<void>;
  readonly disconnect: () => Promise<void>;
}

// a held connection never lets a close finish → each close step and the whole run end inside launchd's 20 s SIGKILL window
const SHUTDOWN = { STEP_TIMEOUT_MS: 5_000, TIMEOUT_MS: 12_000 } as const;

/** The first SIGINT or SIGTERM starts one shutdown; a second signal is ignored. */
export function attachShutdown(app: FastifyInstance, steps: ShutdownSteps): void {
  let shuttingDown = false;
  const handle = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    app.log.info({ signal }, "received shutdown signal");
    void shutdown(app, signal, steps);
  };
  process.once("SIGINT", handle);
  process.once("SIGTERM", handle);
}

async function shutdown(app: FastifyInstance, signal: NodeJS.Signals, steps: ShutdownSteps): Promise<void> {
  try {
    await getWithin(stopAll(app, steps), { waitTimeoutMs: SHUTDOWN.TIMEOUT_MS });
    app.log.info({ signal }, "graceful shutdown complete");
    process.exit(0);
  } catch (error) {
    app.log.error({ err: error, signal }, "graceful shutdown failed");
    process.exit(1);
  }
}

async function stopAll(app: FastifyInstance, steps: ShutdownSteps): Promise<void> {
  await steps.stopQueue();
  await stopWithin(app, "remote access stop", steps.stopRemote());
  await stopWithin(app, "loopback app close", app.close());
  await steps.disconnect();
}

// past the bound the step is left behind and the next one runs; its own failure still fails the shutdown
async function stopWithin(app: FastifyInstance, step: string, work: Promise<unknown>): Promise<void> {
  try {
    await getWithin(work, { waitTimeoutMs: SHUTDOWN.STEP_TIMEOUT_MS });
  } catch (error) {
    if (!(error instanceof WaitTimeoutError)) throw error;
    app.log.warn({ step, timeoutMs: error.timeoutMs }, "shutdown step timed out — continuing");
  }
}
