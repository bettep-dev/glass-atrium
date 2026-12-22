// Press record: the owner's presses on held permission calls (monitor.queue_presses, append-only).
// No record, no release → a caller releases only after createPress resolved; a stored row alone releases nothing.

import type { QueuePress } from "../../generated/prisma/client.js";
import { isUniqueViolationOn } from "../db-failure.js";
import { getPrisma } from "../db.js";
import { QueueRequestError } from "./errors.js";

const NONCE_HASH_INDEX = "queue_presses_nonce_hash_key";

/** `nonceHash` = SHA-256 of the held call's one-time value, never the value; `deviceId` is null on this Mac's own door only. */
export type Press = Omit<QueuePress, "id" | "pressedAt">;

/**
 * Records one press; resolves only once PostgreSQL has committed the row.
 * Takes no transaction client → a caller cannot act on a row that may still roll back.
 * @throws QueueRequestError 409 `held_call_pressed` — the call already has its one press · any other error — nothing may be released
 */
export async function createPress({ nonceHash, pressed, door, deviceId }: Press): Promise<void> {
  try {
    await getPrisma().queuePress.create({ data: { nonceHash, pressed, door, deviceId } });
  } catch (error) {
    if (!isUniqueViolationOn(error, NONCE_HASH_INDEX)) throw error;
    throw new QueueRequestError(409, "held_call_pressed", "this held call was already answered");
  }
}

/** The press on the call with this one-time value's hash, or null. */
export function findPress(nonceHash: Press["nonceHash"]): Promise<QueuePress | null> {
  return getPrisma().queuePress.findUnique({ where: { nonceHash } });
}
