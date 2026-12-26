import type { ChildProcess } from "node:child_process";

import { logger } from "../logger.js";

/**
 * Kills a child spawned `detached` with its whole process group, so its own children die with it.
 * @param goneMessage - the debug line when the group is already gone
 */
export function killChildGroup(child: ChildProcess, goneMessage: string): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    logger.debug({ err: error, pid: child.pid }, goneMessage);
  }
}
