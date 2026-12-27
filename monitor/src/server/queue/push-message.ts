// One push message: kinds, counts and at most one item number, encrypted for its browser (RFC 8291, RFC 8188) and signed for
// its push service (RFC 8292) with the platform's own primitives.
// SECURITY: the content is built from numbers and kinds alone, never from an item's own fields; length and clear headers are
// the same for every kind, so the push service cannot tell an approval from a report.

import { type ECDH, createCipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";

import type { WaitingItem, WaitingKind } from "./items.js";
import type { PushSigner } from "./push-key.js";
import type { PushTarget } from "./push-subscriptions.js";

export const PUSH_MESSAGE = {
  /** A count stops here: one past the largest number a notification shows. */
  COUNT_MAX: 100,
  /** The length every content is padded to; the largest one fits. */
  CONTENT_BYTES: 256,
  /** `ttl`: a message no browser fetched lapses after a day · `topic`: a newer one takes its place at the push service. */
  HEADERS: { ttl: "86400", urgency: "normal", topic: "queue" },
} as const;

const TOKEN = { LIFE_S: 3_600, CONTACT: "https://github.com/bettep-dev/glass-atrium" } as const;
const FORM = { CURVE: "prime256v1", SALT_BYTES: 16, RECORD_BYTES: 4_096, LAST_RECORD: 2 } as const;

/** What the worker reads. `newCount` 0 → the test the owner asked for; `item` only when exactly one item is new. */
export interface PushMessage {
  readonly newCount: number;
  readonly item: { readonly id: number; readonly kind: WaitingKind } | null;
  readonly waiting: Readonly<Record<WaitingKind, number>>;
}

/** SECURITY: `address` and the signed header are secrets → never logged, never part of an error. */
export interface PushRequest {
  readonly address: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

type BrowserKeys = Pick<PushTarget, "p256dh" | "auth">;

/** What no two messages share. */
interface MessageSeed {
  readonly salt: Buffer;
  readonly pair: ECDH;
}

export function buildPushMessage(fresh: readonly WaitingItem[], waiting: readonly WaitingItem[]): PushMessage {
  const [only] = fresh;
  const getWaitingCount = (kind: WaitingKind): number => getShownCount(waiting.filter((item) => item.kind === kind));
  return {
    newCount: getShownCount(fresh),
    item: only !== undefined && fresh.length === 1 ? { id: Number(only.id), kind: only.kind } : null,
    waiting: {
      approval: getWaitingCount("approval"),
      prompt: getWaitingCount("prompt"),
      decision: getWaitingCount("decision"),
      report: getWaitingCount("report"),
    },
  };
}

function getShownCount(items: readonly WaitingItem[]): number {
  return Math.min(items.length, PUSH_MESSAGE.COUNT_MAX);
}

/** @throws when the browser's key is no point of the curve; the error quotes neither key nor address */
export function buildPushRequest(target: BrowserKeys & Pick<PushTarget, "address">, message: PushMessage, signer: PushSigner, nowMs: number): PushRequest {
  const body = encryptContent(Buffer.from(JSON.stringify(message)), target, PUSH_MESSAGE.CONTENT_BYTES);
  const headers = {
    ...PUSH_MESSAGE.HEADERS,
    authorization: `vapid t=${buildToken(new URL(target.address).origin, signer, nowMs)}, k=${signer.publicKey}`,
    "content-encoding": "aes128gcm",
    "content-type": "application/octet-stream",
    "content-length": String(body.length),
  };
  return { address: target.address, headers, body };
}

function buildToken(audience: string, signer: PushSigner, nowMs: number): string {
  const encode = (part: object): string => Buffer.from(JSON.stringify(part)).toString("base64url");
  const claims = { aud: audience, exp: Math.floor(nowMs / 1_000) + TOKEN.LIFE_S, sub: TOKEN.CONTACT };
  const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode(claims)}`;
  return `${unsigned}.${signer.sign(Buffer.from(unsigned)).toString("base64url")}`;
}

/**
 * One aes128gcm record: its header, then the content, padded to `contentBytes`, sealed for the browser alone.
 * @param seed - handed over for the standard's published example only → every real message makes its own
 * @throws RangeError when the content is longer than `contentBytes`
 */
export function encryptContent(content: Uint8Array, browser: BrowserKeys, contentBytes: number, seed: MessageSeed = buildSeed()): Buffer {
  const { salt, pair } = seed;
  const { key, nonce } = getContentKey(browser, seed);
  // a content past the length is refused by the negative size
  const padding = Buffer.alloc(contentBytes - content.length);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const sealed = [cipher.update(Buffer.concat([content, Buffer.of(FORM.LAST_RECORD), padding])), cipher.final(), cipher.getAuthTag()];
  const recordBytes = Buffer.alloc(4);
  recordBytes.writeUInt32BE(FORM.RECORD_BYTES);
  const oneTimeKey = pair.getPublicKey();
  return Buffer.concat([salt, recordBytes, Buffer.of(oneTimeKey.length), oneTimeKey, ...sealed]);
}

function buildSeed(): MessageSeed {
  const pair = createECDH(FORM.CURVE);
  pair.generateKeys();
  return { salt: randomBytes(FORM.SALT_BYTES), pair };
}

function getContentKey(browser: BrowserKeys, { salt, pair }: MessageSeed): { key: Buffer; nonce: Buffer } {
  const derive = (input: Uint8Array, from: Uint8Array, info: Uint8Array | string, length: number): Buffer => Buffer.from(hkdfSync("sha256", input, from, info, length));
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), browser.p256dh, pair.getPublicKey()]);
  const input = derive(pair.computeSecret(browser.p256dh), browser.auth, info, 32);
  return { key: derive(input, salt, "Content-Encoding: aes128gcm\0", 16), nonce: derive(input, salt, "Content-Encoding: nonce\0", 12) };
}
