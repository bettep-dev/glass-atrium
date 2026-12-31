// What a browser reports when it subscribes, built from fixed bytes at run time; no push service ever issued any of it.
// And that browser's own reading of a message and of the monitor's public key, written from RFC 8188, 8291 and 8292 alone.

import { type ECDH, type KeyObject, createDecipheriv, createECDH, createPublicKey, hkdfSync, randomUUID } from "node:crypto";

import type { Prisma } from "../../src/generated/prisma/client.js";
import type { PushTarget, PushTransactions } from "../../src/server/queue/push-subscriptions.js";
import type { RemotePushParts } from "../../src/server/remote/push-routes.js";

/** The push host the browsers served today report: this computer's and an Android phone's. */
export const COMPUTER_PUSH_HOST = "fcm.googleapis.com";
/** The host an iPhone would report; no door takes it. */
export const APPLE_PUSH_HOST = "web.push.apple.com";

export function buildPushAddress(seed: number, host: string = COMPUTER_PUSH_HOST): string {
  return `https://${host}/fcm/send/${Buffer.alloc(12, seed).toString("hex")}`;
}

/** A real point of the curve and 16 bytes, in the browser's own text form; `seed` is 1 to 255. */
export function buildBrowserKeys(seed: number): { p256dh: string; auth: string } {
  return { p256dh: buildPair(seed).getPublicKey().toString("base64url"), auth: Buffer.alloc(16, seed).toString("base64url") };
}

function buildPair(seed: number): ECDH {
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(Buffer.alloc(32, seed));
  return pair;
}

export function buildPushInput(seed: number): { address: string; keys: { p256dh: string; auth: string } } {
  return { address: buildPushAddress(seed), keys: buildBrowserKeys(seed) };
}

/** A registered device's own notifications in a suite about something else: no key, no subscription, nothing sent. */
export const IDLE_REMOTE_PUSH: RemotePushParts = {
  sender: { requestTest: () => undefined, getTrouble: () => null },
  key: { get: async () => ({ state: "absent" }), create: async () => ({ state: "absent" }) },
  store: { find: async () => null, put: async () => ({ outcome: "device_removed" }), delete: async () => null },
};

/** The same browser as the store keeps it, on this computer and told about nothing yet. */
export function buildPushRow(seed: number): Omit<PushTarget, "id"> {
  const { p256dh, auth } = buildBrowserKeys(seed);
  const read = (text: string) => Uint8Array.from(Buffer.from(text, "base64url"));
  return { remoteDeviceId: null, address: buildPushAddress(seed), p256dh: read(p256dh), auth: read(auth), lastAnnouncedItemId: 0n };
}

/**
 * Stores one browser of this computer and one of each device, at addresses no other suite uses.
 * @returns a read of whose of them are left, this computer's as null
 */
export async function subscribeDevices(tx: Prisma.TransactionClient, deviceIds: readonly bigint[]): Promise<() => Promise<(bigint | null)[]>> {
  const ids: bigint[] = [];
  for (const remoteDeviceId of [null, ...deviceIds]) {
    const data = { ...buildPushRow(1), address: `https://${COMPUTER_PUSH_HOST}/fcm/send/${randomUUID()}`, remoteDeviceId };
    ids.push((await tx.queuePushSubscription.create({ data, select: { id: true } })).id);
  }
  return async () => {
    const left = await tx.queuePushSubscription.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" }, select: { remoteDeviceId: true } });
    return left.map((row) => row.remoteDeviceId);
  };
}

interface PushKeyDbSetup {
  /** the device of each stored subscription, null for a browser of this computer */
  readonly stored?: readonly (bigint | null)[];
  readonly onDelete?: () => unknown;
  readonly onAudit?: () => unknown;
}

type AuditFields = Pick<Prisma.AuditLogUncheckedCreateInput, "actor" | "actionKind" | "resultCode" | "payload">;

/** The database a new key pair needs. It answers inside its transaction alone → a deletion or an audit row outside one fails the case. */
export function buildPushKeyDb({ stored = [], onDelete, onAudit }: PushKeyDbSetup = {}): { db: PushTransactions; deletions: () => number; audits: readonly AuditFields[] } {
  let count = 0;
  const audits: AuditFields[] = [];
  const tx = {
    // the lock every subscribe takes
    $executeRaw: async () => 1,
    // deleting every subscription is the one raw query of a new key pair
    $queryRaw: async () => {
      count += 1;
      await onDelete?.();
      return stored.map((remoteDeviceId) => ({ remoteDeviceId }));
    },
    auditLog: {
      create: async ({ data: { actor, actionKind, resultCode, payload } }: { data: AuditFields }) => {
        await onAudit?.();
        audits.push({ actor, actionKind, resultCode, payload });
      },
    },
  };
  return { db: { $transaction: (work) => work(tx as unknown as Prisma.TransactionClient) }, deletions: () => count, audits };
}

/** Reads the monitor's public key as a browser does: 65 bytes, the mark of an uncompressed point and its two halves. */
export function buildPushVerifier(publicKey: string): KeyObject {
  const point = Buffer.from(publicKey, "base64url");
  if (point.length !== 65 || point[0] !== 4) throw new Error("the public key is no uncompressed point");
  const [x, y] = [point.subarray(1, 33), point.subarray(33)].map((half) => half.toString("base64url"));
  return createPublicKey({ key: { kty: "EC", crv: "P-256", x, y }, format: "jwk" });
}

export interface OpenedPush {
  readonly content: string;
  readonly salt: string;
  readonly oneTimeKey: string;
}

/** Opens a message as the browser of `buildBrowserKeys(seed)` does; throws on any byte that is not what it expects. */
export function openPushBody(body: Buffer, seed: number): OpenedPush {
  const salt = body.subarray(0, 16);
  const sealedAt = 21 + body.readUInt8(20);
  const oneTimeKey = body.subarray(21, sealedAt);
  const sealed = body.subarray(sealedAt);
  if (sealed.length > body.readUInt32BE(16)) throw new Error("the message is longer than its one record");
  const pair = buildPair(seed);
  const derive = (key: Buffer, from: Buffer, info: Buffer | string, length: number) => Buffer.from(hkdfSync("sha256", key, from, info, length));
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), pair.getPublicKey(), oneTimeKey]);
  const input = derive(pair.computeSecret(oneTimeKey), Buffer.alloc(16, seed), info, 32);
  const decipher = createDecipheriv("aes-128-gcm", derive(input, salt, "Content-Encoding: aes128gcm\0", 16), derive(input, salt, "Content-Encoding: nonce\0", 12));
  decipher.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  // 2 marks the last record's end, only zeros may follow it
  const end = plain.lastIndexOf(2);
  if (end === -1 || plain.subarray(end + 1).some((byte) => byte !== 0)) throw new Error("the record has no proper end");
  return { content: plain.subarray(0, end).toString("utf8"), salt: salt.toString("hex"), oneTimeKey: oneTimeKey.toString("hex") };
}
