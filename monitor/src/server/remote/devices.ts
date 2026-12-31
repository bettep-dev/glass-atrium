// Registered remote devices: issue a device's cookie value, look it up per request, revoke.
// A device's push subscription ends in the transaction that revokes it → every way of removing a device covers it from here.
// No server-side expiry and no rotation → a device stays registered until revoked.

import { createHash, randomBytes } from "node:crypto";

import type { Prisma } from "../../generated/prisma/client.js";
import { deleteDeviceSubscriptions } from "../queue/push-subscriptions.js";

export const DEVICE = {
  MAX_ACTIVE: 10,
  // letters (any script), digits, space, hyphen, underscore, period → no markup or quote can reach the page
  LABEL_PATTERN: /^[\p{L}\p{N} ._-]{1,32}$/u,
  // 256 bits from the system CSPRNG
  TOKEN_BYTES: 32,
} as const;

/**
 * How long a removal may wait for a connection and then run: what one statement of the pool has (db.ts → connectionTimeoutMillis,
 * STATEMENT_TIMEOUT_MS). The client's defaults, 2 s and 5 s, would give up earlier on a busy pool and leave the device registered.
 */
const REMOVAL = { CONNECTION_WAIT_MS: 5_000, TIMEOUT_MS: 30_000 } as const;

type DeviceDb = Prisma.TransactionClient;

export interface DeviceSummary {
  readonly id: bigint;
  readonly label: string;
}

export interface DeviceListing extends DeviceSummary {
  readonly createdAt: Date;
  readonly lastSeenAt: Date;
}

/** `token` is returned once, for the Set-Cookie only — never log or store it. */
export type DeviceCreation =
  | { readonly outcome: "created"; readonly device: DeviceSummary; readonly token: string }
  | { readonly outcome: "label_invalid" }
  | { readonly outcome: "cap_reached" };

/**
 * Registers a device after an accepted registration code, usable at once — no Mac confirmation step:
 * entering a code shown only on the Mac's own page is the owner's act; the new device appears in the Mac's devices list.
 * Cap check and insert are two statements → the single-use code keeps registrations from racing past the cap.
 */
export async function createDevice(db: DeviceDb, label: string): Promise<DeviceCreation> {
  if (!DEVICE.LABEL_PATTERN.test(label)) return { outcome: "label_invalid" };
  if ((await db.remoteDevice.count({ where: { revokedAt: null } })) >= DEVICE.MAX_ACTIVE) {
    return { outcome: "cap_reached" };
  }
  const issued = randomBytes(DEVICE.TOKEN_BYTES).toString("base64url");
  const device = await db.remoteDevice.create({
    data: { label, tokenHash: getTokenHash(issued) },
    select: { id: true, label: true },
  });
  return { outcome: "created", device, token: issued };
}

/** Active device holding this cookie value, its last-seen time moved to now; revocation is read fresh every call. */
export async function findActiveDevice(db: DeviceDb, presented: string): Promise<DeviceSummary | null> {
  if (presented.length === 0) return null;
  const [device] = await db.remoteDevice.updateManyAndReturn({
    where: { tokenHash: getTokenHash(presented), revokedAt: null },
    data: { lastSeenAt: new Date() },
    select: { id: true, label: true },
  });
  return device ?? null;
}

/**
 * Two statements in one transaction, the device's row locked first: a subscription stored while the first one waited for that row is
 * seen by the second, never by one combined statement. A deletion that fails fails the revoke.
 * @param db - the shared client, or a transaction's → its own commit is then the caller's
 * @returns false when the device was unknown or already revoked
 */
export function revokeDevice(db: DeviceDb, id: bigint): Promise<boolean> {
  return runRemoval(db, async (tx) => {
    const { count } = await tx.remoteDevice.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (count > 0) await deleteDeviceSubscriptions(tx, [id]);
    return count > 0;
  });
}

/**
 * Every active device, as revokeDevice does one; this computer's subscriptions stay.
 * @returns the ids revoked by this call → the caller closes their open connections
 */
export function revokeAllDevices(db: DeviceDb): Promise<bigint[]> {
  return runRemoval(db, async (tx) => {
    const revoked = await tx.remoteDevice.updateManyAndReturn({
      where: { revokedAt: null },
      data: { revokedAt: new Date() },
      select: { id: true },
    });
    const ids = revoked.map((device) => device.id).sort((left, right) => (left < right ? -1 : 1));
    await deleteDeviceSubscriptions(tx, ids);
    return ids;
  });
}

function runRemoval<R>(db: DeviceDb, work: (tx: DeviceDb) => Promise<R>): Promise<R> {
  // built per call → the client writes the outer transaction's id into the object it is handed
  return db.$transaction(work, { maxWait: REMOVAL.CONNECTION_WAIT_MS, timeout: REMOVAL.TIMEOUT_MS });
}

export function listActiveDevices(db: DeviceDb): Promise<DeviceListing[]> {
  return db.remoteDevice.findMany({
    where: { revokedAt: null },
    orderBy: { id: "asc" },
    select: { id: true, label: true, createdAt: true, lastSeenAt: true },
  });
}

/** SHA-256 → a fast hash suffices for a 256-bit random value; the stored digest cannot be replayed as a cookie. */
function getTokenHash(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(createHash("sha256").update(value, "utf8").digest());
}
