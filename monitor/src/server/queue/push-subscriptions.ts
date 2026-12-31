// Browser push subscriptions: which address and keys a row may hold, the limit of this computer's browsers, and the last
// queue item announced to each.
// SECURITY: a push address and a browser's two keys are secrets → only findSubscriptions and findSubscription return them, for the sender alone;
// a refusal is a fixed code, and a database error leaves this file as its class and code.

import { ECDH, createHash } from "node:crypto";

import type { Prisma } from "../../generated/prisma/client.js";
import { type TransactionOpener, runWithPoolLimits } from "../db.js";
import { getErrorFacts } from "../errno.js";
import { buildRemoteAuditWriter } from "../middleware/audit-log.js";

export const PUSH = {
  /** This computer's browsers alone; a registered device holds at most one row of its own and is not among them. */
  BROWSERS_MAX: 10,
  ADDRESS_LENGTH_MAX: 1024,
  KEY_BYTES: { p256dh: 65, auth: 16 },
  /**
   * The exact push host each kind of row may name: one a browser of that kind has reported itself, on the owner's own device.
   * SECURITY: fixed here → never read from a request, a config file or the environment. One list for both kinds would let an untried browser in.
   */
  HOST: { computer: "fcm.googleapis.com", device: "fcm.googleapis.com" },
  /** The curve and the first byte of every public key a push message needs: the browser's, the monitor's and the one-time one. */
  POINT: { CURVE: "prime256v1", UNCOMPRESSED: 4 },
} as const;

type PushDb = Prisma.TransactionClient;

/** What a subscribe and a new key pair need of their client: each opens its own transaction. */
export type PushTransactions = TransactionOpener;

/** A browser's subscription as its page reports it, both keys in base64url. */
export interface PushSubscriptionInput {
  readonly address: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

export type AddressRefusal = "address_invalid" | "host_refused";

interface PushStored {
  readonly outcome: "stored";
  readonly id: bigint;
}

type InputRefusal = AddressRefusal | "keys_invalid";

/** `address_conflict`: the address is stored for a device or with other keys · `list_full`: this computer's browsers are at their limit. */
export type PushStoring = PushStored | { readonly outcome: InputRefusal | "address_conflict" | "list_full" };

/** `address_conflict`: the address is stored for this computer or with other keys · `device_removed`: the device is not registered any more. */
export type DevicePushStoring = PushStored | { readonly outcome: InputRefusal | "address_conflict" | "device_removed" };

export interface BrowserKeys {
  readonly p256dh: Uint8Array<ArrayBuffer>;
  readonly auth: Uint8Array<ArrayBuffer>;
}

/** One browser to send to. SECURITY: `address`, `p256dh` and `auth` never reach a log line, a reply or an error. */
export interface PushTarget extends BrowserKeys {
  readonly id: bigint;
  /** null → a browser of this computer */
  readonly remoteDeviceId: bigint | null;
  readonly address: string;
  readonly lastAnnouncedItemId: bigint;
}

/** `device` counts the registered devices among `all`. */
export interface PushCount {
  readonly all: number;
  readonly device: number;
}

/** One stored browser for its own page: `id` finds the sender's word on it and stays in the server, `digest` is for the page. */
export interface PushListing {
  readonly id: bigint;
  readonly digest: string;
}

/** How many browsers are subscribed, and this computer's own ones. */
export interface PushOverview {
  readonly count: PushCount;
  readonly browsers: readonly PushListing[];
}

export class PushStoreError extends Error {
  constructor(cause: unknown) {
    const { errorClass, code } = getErrorFacts(cause);
    // no `cause` → a database error's text quotes the row it refused
    super(`push subscription store failed: ${errorClass} ${code ?? "without a code"}`);
    this.name = "PushStoreError";
  }
}

/**
 * Subscribes a browser of this computer. A repeat of a stored browser keeps its row and its last announced item; a new one
 * starts at the newest item of this moment → it is told about later items only.
 */
export function putSubscription(db: PushTransactions, input: PushSubscriptionInput): Promise<PushStoring> {
  return putChecked(db, { input, remoteDeviceId: null }, putBrowser);
}

/**
 * Subscribes the browser of a registered device: one row per device, the new one in place of the old. An address stored for another
 * device moves here only with the same two keys → the same browser, registered again; a row of this computer never moves.
 * @param remoteDeviceId - from the caller's session, never from its request
 */
export function putDeviceSubscription(db: PushTransactions, remoteDeviceId: bigint, input: PushSubscriptionInput): Promise<DevicePushStoring> {
  return putChecked(db, { input, remoteDeviceId }, (tx, browser) => putDeviceBrowser(tx, remoteDeviceId, browser));
}

/** Address and keys are judged before the database is asked; `put` runs in one transaction. */
async function putChecked<R>(
  db: PushTransactions,
  { input, remoteDeviceId }: { readonly input: PushSubscriptionInput; readonly remoteDeviceId: bigint | null },
  put: (tx: PushDb, browser: ReportedBrowser) => Promise<R>,
): Promise<R | { readonly outcome: InputRefusal }> {
  const refusal = getAddressRefusal(input.address, remoteDeviceId);
  if (refusal !== null) return { outcome: refusal };
  const keys = getBrowserKeys(input.keys);
  if (keys === null) return { outcome: "keys_invalid" };
  return runInStore(() => db.$transaction((tx) => put(tx, { address: input.address, ...keys })));
}

/**
 * Whether a row may hold this address, and whether the sender may call it; null → yes.
 * @param remoteDeviceId - the row's device, null for a browser of this computer → decides which host is allowed
 */
export function getAddressRefusal(address: string, remoteDeviceId: bigint | null): AddressRefusal | null {
  const url = address.length <= PUSH.ADDRESS_LENGTH_MAX ? URL.parse(address) : null;
  // the parser's own spelling only → no backslash, line break or empty user part, and one row per address whatever its case
  if (url === null || url.href !== address || !isPlainHttps(url)) return "address_invalid";
  return url.hostname === PUSH.HOST[remoteDeviceId === null ? "computer" : "device"] ? null : "host_refused";
}

function isPlainHttps(url: URL): boolean {
  const hasUserPart = url.username !== "" || url.password !== "";
  // an empty fragment shows in the full address alone
  return url.protocol === "https:" && url.port === "" && !hasUserPart && !url.href.includes("#");
}

/** Both keys as bytes, or null when one is no key a message can be encrypted for. */
function getBrowserKeys(keys: PushSubscriptionInput["keys"]): BrowserKeys | null {
  const p256dh = getExactBytes(keys.p256dh, PUSH.KEY_BYTES.p256dh);
  const auth = getExactBytes(keys.auth, PUSH.KEY_BYTES.auth);
  return p256dh !== null && auth !== null && isCurvePoint(p256dh) ? { p256dh, auth } : null;
}

function getExactBytes(text: string, length: number): Uint8Array<ArrayBuffer> | null {
  const bytes = Buffer.from(text, "base64url");
  // the decoder skips characters it does not know → only text that encodes back to itself was a key
  return bytes.length === length && bytes.toString("base64url") === text ? Uint8Array.from(bytes) : null;
}

function isCurvePoint(point: Uint8Array): boolean {
  if (point[0] !== PUSH.POINT.UNCOMPRESSED) return false;
  try {
    ECDH.convertKey(point, PUSH.POINT.CURVE);
    return true;
  } catch {
    // the platform throws on a point off the curve and offers no other test
    return false;
  }
}

/** A checked address with its two keys as bytes. */
type ReportedBrowser = BrowserKeys & Pick<PushTarget, "address">;

async function putBrowser(tx: PushDb, browser: ReportedBrowser): Promise<PushStoring> {
  await lockStoring(tx);
  const stored = await findStored(tx, browser.address);
  if (stored !== null) {
    return stored.remoteDeviceId === null && hasSameKeys(stored, browser) ? { outcome: "stored", id: stored.id } : { outcome: "address_conflict" };
  }
  if ((await tx.queuePushSubscription.count({ where: { remoteDeviceId: null } })) >= PUSH.BROWSERS_MAX) return { outcome: "list_full" };
  return createRow(tx, { ...browser, remoteDeviceId: null, lastAnnouncedItemId: await getNewestItemId(tx) });
}

/** Locks in the order a removal takes them, the device first → one under way ends before this and nothing is stored; a later one finds the row. */
async function putDeviceBrowser(tx: PushDb, remoteDeviceId: bigint, browser: ReportedBrowser): Promise<DevicePushStoring> {
  if (!(await lockDevice(tx, remoteDeviceId))) return { outcome: "device_removed" };
  await lockStoring(tx);
  const stored = await findStored(tx, browser.address);
  if (stored !== null && (stored.remoteDeviceId === null || !hasSameKeys(stored, browser))) return { outcome: "address_conflict" };
  if (stored?.remoteDeviceId === remoteDeviceId) return { outcome: "stored", id: stored.id };
  const replacedItemId = await deleteReplaced(tx, remoteDeviceId);
  if (stored === null) {
    // the replaced row's number goes on → an item that waits unannounced is not passed over; a new row's id is not the old one's
    // → an answer still under way for the old address changes nothing here
    return createRow(tx, { ...browser, remoteDeviceId, lastAnnouncedItemId: replacedItemId ?? (await getNewestItemId(tx)) });
  }
  // moved with its own number → what this browser was told already
  await tx.queuePushSubscription.update({ where: { id: stored.id }, data: { remoteDeviceId }, select: { id: true } });
  return { outcome: "stored", id: stored.id };
}

/**
 * One subscribe at a time → neither the limit nor an address is raced; a unique violation would print the address in the database's log.
 * A deletion of many rows and a removal of devices take it too, after any device's row and before any of these → no two of them hold
 * a row each and wait for the other's, which the database would end one of them for.
 */
async function lockStoring(tx: PushDb): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('monitor.queue_push_subscriptions.put', 0))`;
}

/** @returns false when the device is unknown or removed, a removal that ended while this waited included */
async function lockDevice(tx: PushDb, id: bigint): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT "id" FROM "monitor"."remote_devices" WHERE "id" = ${id} AND "revoked_at" IS NULL FOR UPDATE`;
  return rows.length > 0;
}

/** Deletes the row a device had. @returns its last announced item, null when it had none */
async function deleteReplaced(tx: PushDb, remoteDeviceId: bigint): Promise<bigint | null> {
  const [replaced] = await tx.$queryRaw<Array<Pick<PushTarget, "lastAnnouncedItemId">>>`
    DELETE FROM "monitor"."queue_push_subscriptions" WHERE "remote_device_id" = ${remoteDeviceId}
    RETURNING "last_announced_item_id" AS "lastAnnouncedItemId"`;
  return replaced?.lastAnnouncedItemId ?? null;
}

async function getNewestItemId(tx: PushDb): Promise<bigint> {
  const newest = await tx.queueItem.aggregate({ _max: { id: true } });
  return newest._max.id ?? 0n;
}

async function createRow(tx: PushDb, data: Omit<PushTarget, "id">): Promise<PushStored> {
  const created = await tx.queuePushSubscription.create({ data, select: { id: true } });
  return { outcome: "stored", id: created.id };
}

type StoredBrowser = BrowserKeys & Pick<PushTarget, "id" | "remoteDeviceId">;

/** Row lock → a delete under way ends first, and a repeat never answers "stored" for a row that is gone. */
async function findStored(tx: PushDb, address: string): Promise<StoredBrowser | null> {
  const [row] = await tx.$queryRaw<StoredBrowser[]>`
    SELECT "id", "remote_device_id" AS "remoteDeviceId", "p256dh", "auth"
      FROM "monitor"."queue_push_subscriptions" WHERE "address" = ${address} FOR UPDATE`;
  return row ?? null;
}

/** An address alone proves nothing: it can leak, the keys never leave the browser and this table. */
function hasSameKeys(stored: BrowserKeys, keys: BrowserKeys): boolean {
  return Buffer.compare(stored.p256dh, keys.p256dh) === 0 && Buffer.compare(stored.auth, keys.auth) === 0;
}

/** A browser to send to: one of this computer, or of a device that is not removed. */
const TARGET = {
  WHERE: { OR: [{ remoteDeviceId: null }, { remoteDevice: { revokedAt: null } }] },
  SELECT: { id: true, remoteDeviceId: true, address: true, p256dh: true, auth: true, lastAnnouncedItemId: true },
} satisfies { WHERE: Prisma.QueuePushSubscriptionWhereInput; SELECT: Prisma.QueuePushSubscriptionSelect };

/** Every browser to send to, oldest first; at most this computer's limit plus one per registered device. */
export function findSubscriptions(db: PushDb): Promise<PushTarget[]> {
  return runInStore(() => db.queuePushSubscription.findMany({ where: TARGET.WHERE, orderBy: { id: "asc" }, select: TARGET.SELECT }));
}

/** One of them, read afresh right before its send; null → turned off or its device removed meanwhile. */
export function findSubscription(db: PushDb, id: bigint): Promise<PushTarget | null> {
  return runInStore(() => db.queuePushSubscription.findFirst({ where: { ...TARGET.WHERE, id }, select: TARGET.SELECT }));
}

export async function getSubscriptionOverview(db: PushDb): Promise<PushOverview> {
  const rows = await runInStore(() =>
    db.queuePushSubscription.findMany({ orderBy: { id: "asc" }, select: { id: true, address: true, remoteDeviceId: true } }),
  );
  const own = rows.filter((row) => row.remoteDeviceId === null);
  return { count: { all: rows.length, device: rows.length - own.length }, browsers: own.map(getListing) };
}

/**
 * The subscription of one registered device, null when it has none; no other row is read.
 * @param remoteDeviceId - from the caller's session, never from its request
 */
export async function findDeviceSubscription(db: PushDb, remoteDeviceId: bigint): Promise<PushListing | null> {
  const row = await runInStore(() => db.queuePushSubscription.findUnique({ where: { remoteDeviceId }, select: { id: true, address: true } }));
  return row === null ? null : getListing(row);
}

function getListing({ id, address }: Pick<PushTarget, "id" | "address">): PushListing {
  return { id, digest: getAddressDigest(address) };
}

/** SHA-256 in lower-case hex → a page finds its own browser by hashing the address it holds. */
export function getAddressDigest(address: string): string {
  return createHash("sha256").update(address, "utf8").digest("hex");
}

/** Forward only → a send that ends late never brings announced items back. */
export async function setLastAnnouncedItem(db: PushDb, id: bigint, itemId: bigint): Promise<void> {
  await runInStore(() =>
    db.queuePushSubscription.updateMany({ where: { id, lastAnnouncedItemId: { lt: itemId } }, data: { lastAnnouncedItemId: itemId } }),
  );
}

/** @returns false when no such row was left */
export async function deleteSubscription(db: PushDb, id: bigint): Promise<boolean> {
  const { count } = await runInStore(() => db.queuePushSubscription.deleteMany({ where: { id } }));
  return count > 0;
}

/** Deletes a browser of this computer by the address its page holds; a device's row stays. @returns the row's id for the audit, null when none was stored */
export async function deleteBrowserSubscription(db: PushDb, address: string): Promise<bigint | null> {
  const [deleted] = await runInStore(
    () => db.$queryRaw<Array<{ id: bigint }>>`
      DELETE FROM "monitor"."queue_push_subscriptions" WHERE "address" = ${address} AND "remote_device_id" IS NULL RETURNING "id"`,
  );
  return deleted?.id ?? null;
}

/**
 * Turns one registered device's own subscription off; the device stays registered.
 * Under a subscribe's lock → a turning on of the same device that is under way ends first, and its row goes too.
 * @param remoteDeviceId - from the caller's session, never from its request
 * @returns the row's id for the audit, null when the device had none
 */
export function deleteOwnDeviceSubscription(db: PushDb, remoteDeviceId: bigint): Promise<bigint | null> {
  return runInStore(() =>
    runWithPoolLimits(db, async (tx) => {
      await lockStoring(tx);
      const [deleted] = await tx.$queryRaw<Array<{ id: bigint }>>`
        DELETE FROM "monitor"."queue_push_subscriptions" WHERE "remote_device_id" = ${remoteDeviceId} RETURNING "id"`;
      return deleted?.id ?? null;
    }),
  );
}

/** @returns how many went, the registered devices' among them; their registrations stay */
export function deleteAllSubscriptions(db: PushDb): Promise<PushCount> {
  return runInStore(() => runWithPoolLimits(db, deleteEveryRow));
}

/**
 * The same deletion for a new key pair, with the audit row that counts it: both commit or neither does.
 * This computer's page asks for the key with a read, and the audit hook skips reads → the row is written here, before the key exists.
 */
export function deleteForNewKey(db: PushTransactions, actor: string): Promise<PushCount> {
  return runInStore(() =>
    runWithPoolLimits(db, async (tx) => {
      const deleted = await deleteEveryRow(tx);
      const payload = { count: deleted.all, deviceCount: deleted.device };
      await buildRemoteAuditWriter(tx).insertEvent({ actor, actionKind: "queue-push.make-key", result: "success", payload });
      return deleted;
    }),
  );
}

async function deleteEveryRow(tx: PushDb): Promise<PushCount> {
  await lockStoring(tx);
  const deleted = await tx.$queryRaw<Array<{ remoteDeviceId: bigint | null }>>`
    DELETE FROM "monitor"."queue_push_subscriptions" RETURNING "remote_device_id" AS "remoteDeviceId"`;
  return { all: deleted.length, device: deleted.filter((row) => row.remoteDeviceId !== null).length };
}

/** For the transaction that removes these devices, after their rows are written → a turning on waits there, then finds its device removed. */
export async function deleteDeviceSubscriptions(tx: PushDb, remoteDeviceIds: readonly bigint[]): Promise<void> {
  await runInStore(async () => {
    // an off starts the sender's own deletion beside this one
    await lockStoring(tx);
    await tx.queuePushSubscription.deleteMany({ where: { remoteDeviceId: { in: [...remoteDeviceIds] } } });
  });
}

/**
 * While remote access is off: every registered device's, whether or not it was removed; this computer's stay.
 * @param isStillOff - asked once the lock is held → a deletion that waited past an on takes no row stored after it
 */
export async function deleteEveryDeviceSubscription(db: PushDb, isStillOff: () => boolean): Promise<void> {
  await runInStore(() =>
    runWithPoolLimits(db, async (tx) => {
      await lockStoring(tx);
      if (!isStillOff()) return;
      await tx.queuePushSubscription.deleteMany({ where: { remoteDeviceId: { not: null } } });
    }),
  );
}

async function runInStore<R>(work: () => Promise<R>): Promise<R> {
  try {
    return await work();
  } catch (error) {
    throw new PushStoreError(error);
  }
}
