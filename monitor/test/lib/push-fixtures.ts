// What a browser reports when it subscribes, built from fixed bytes at run time; no push service ever issued any of it.
// And that browser's own reading of a message, written from RFC 8188 and RFC 8291 alone.

import { type ECDH, createDecipheriv, createECDH, hkdfSync } from "node:crypto";

/** The push host this computer's browser reports. */
export const COMPUTER_PUSH_HOST = "fcm.googleapis.com";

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
