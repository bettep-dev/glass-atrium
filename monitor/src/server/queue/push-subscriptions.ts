// Browser push subscriptions: which address and keys a row may hold, the limit of this computer's browsers, and the last
// queue item announced to each.
// SECURITY: a push address and a browser's two keys are secrets → only findSubscriptions and findSubscription return them, for the sender alone;
// a refusal is a fixed code, and a database error leaves this file as its class and code.

import { ECDH, createHash } from "node:crypto";

import type { Prisma } from "../../generated/prisma/client.js";
import { getErrorFacts } from "../errno.js";
import { AUDIT_ACTOR, buildRemoteAuditWriter } from "../middleware/audit-log.js";

export const PUSH = {
  /** This computer's browsers alone; a registered device holds at most one row of its own and is not among them. */
  BROWSERS_MAX: 10,
  ADDRESS_LENGTH_MAX: 1024,
  KEY_BYTES: { p256dh: 65, auth: 16 },
  /**
   * The exact push host each kind of row may name; `null` → none, every address of that kind is refused.
   * SECURITY: fixed here → never read from a request, a config file or the environment.
   */
  HOST: { computer: "fcm.googleapis.com", device: null },
  /** The curve and the first byte of every public key a push message needs: the browser's, the monitor's and the one-time one. */
  POINT: { CURVE: "prime256v1", UNCOMPRESSED: 4 },
} as const;

type PushDb = Prisma.TransactionClient;

/** What a subscribe and a new key pair need of their client: each opens its own transaction. */
export interface PushTransactions {
  $transaction<R>(work: (tx: PushDb) => Promise<R>): Promise<R>;
}

/** A browser's subscription as its page reports it, both keys in base64url. */
export interface PushSubscriptionInput {
  readonly address: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

export type AddressRefusal = "address_invalid" | "host_refused";

/** `address_conflict`: the address is stored for a device or with other keys · `list_full`: this computer's browsers are at their limit. */
export type PushStoring =
  | { readonly outcome: "stored"; readonly id: bigint }
  | { readonly outcome: AddressRefusal | "keys_invalid" | "address_conflict" | "list_full" };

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

/** How many browsers are subscribed, and this computer's own ones: `id` finds the sender's word on one and stays in the server, `digest` is for the page. */
export interface PushOverview {
  readonly count: PushCount;
  readonly browsers: readonly { readonly id: bigint; readonly digest: string }[];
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
export async function putSubscription(db: PushTransactions, input: PushSubscriptionInput): Promise<PushStoring> {
  const refusal = getAddressRefusal(input.address, null);
  if (refusal !== null) return { outcome: refusal };
  const keys = getBrowserKeys(input.keys);
  if (keys === null) return { outcome: "keys_invalid" };
  return runInStore(() => db.$transaction((tx) => putBrowser(tx, input.address, keys)));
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

async function putBrowser(tx: PushDb, address: string, keys: BrowserKeys): Promise<PushStoring> {
  // one subscribe at a time → neither the limit nor an address is raced; a unique violation would print the address in the database's log
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('monitor.queue_push_subscriptions.put', 0))`;
  const stored = await findStored(tx, address);
  if (stored !== null) return isSameBrowser(stored, keys) ? { outcome: "stored", id: stored.id } : { outcome: "address_conflict" };
  if ((await tx.queuePushSubscription.count({ where: { remoteDeviceId: null } })) >= PUSH.BROWSERS_MAX) return { outcome: "list_full" };
  const newest = await tx.queueItem.aggregate({ _max: { id: true } });
  const created = await tx.queuePushSubscription.create({
    data: { address, ...keys, lastAnnouncedItemId: newest._max.id ?? 0n },
    select: { id: true },
  });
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
function isSameBrowser(stored: StoredBrowser, keys: BrowserKeys): boolean {
  return stored.remoteDeviceId === null && Buffer.compare(stored.p256dh, keys.p256dh) === 0 && Buffer.compare(stored.auth, keys.auth) === 0;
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
  return { count: { all: rows.length, device: rows.length - own.length }, browsers: own.map(({ id, address }) => ({ id, digest: getAddressDigest(address) })) };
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

/** @returns how many went, the registered devices' among them; their registrations stay */
export function deleteAllSubscriptions(db: PushDb): Promise<PushCount> {
  return runInStore(() => deleteEveryRow(db));
}

/**
 * The same deletion for a new key pair, with the audit row that counts it: both commit or neither does.
 * A page's read asks for the key, and the audit hook skips reads → the row is written here, before the key exists.
 */
export function deleteForNewKey(db: PushTransactions): Promise<PushCount> {
  return runInStore(() =>
    db.$transaction(async (tx) => {
      const deleted = await deleteEveryRow(tx);
      const payload = { count: deleted.all, deviceCount: deleted.device };
      await buildRemoteAuditWriter(tx).insertEvent({ actor: AUDIT_ACTOR, actionKind: "queue-push.make-key", result: "success", payload });
      return deleted;
    }),
  );
}

async function deleteEveryRow(db: PushDb): Promise<PushCount> {
  const deleted = await db.$queryRaw<Array<{ remoteDeviceId: bigint | null }>>`
    DELETE FROM "monitor"."queue_push_subscriptions" RETURNING "remote_device_id" AS "remoteDeviceId"`;
  return { all: deleted.length, device: deleted.filter((row) => row.remoteDeviceId !== null).length };
}

/** For the transaction that removes the device, after its row is written. @returns false when the device had no subscription */
export async function deleteDeviceSubscription(tx: PushDb, remoteDeviceId: bigint): Promise<boolean> {
  const { count } = await runInStore(() => tx.queuePushSubscription.deleteMany({ where: { remoteDeviceId } }));
  return count > 0;
}

async function runInStore<R>(work: () => Promise<R>): Promise<R> {
  try {
    return await work();
  } catch (error) {
    throw new PushStoreError(error);
  }
}
