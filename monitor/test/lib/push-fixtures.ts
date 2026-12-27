// What a browser reports when it subscribes, built from fixed bytes at run time; no push service ever issued any of it.

import { createECDH } from "node:crypto";

/** The push host this computer's browser reports. */
export const COMPUTER_PUSH_HOST = "fcm.googleapis.com";

export function buildPushAddress(seed: number, host: string = COMPUTER_PUSH_HOST): string {
  return `https://${host}/fcm/send/${Buffer.alloc(12, seed).toString("hex")}`;
}

/** A real point of the curve and 16 bytes, in the browser's own text form; `seed` is 1 to 255. */
export function buildBrowserKeys(seed: number): { p256dh: string; auth: string } {
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(Buffer.alloc(32, seed));
  return { p256dh: pair.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, seed).toString("base64url") };
}

export function buildPushInput(seed: number): { address: string; keys: { p256dh: string; auth: string } } {
  return { address: buildPushAddress(seed), keys: buildBrowserKeys(seed) };
}
