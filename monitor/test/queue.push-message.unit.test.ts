// One push message: what it may hold, that no two kinds can be told apart from outside, and that its encryption and its
// signed token are the standards' own. The browser's side is test/lib/push-fixtures.ts → openPushBody.
// Runner: npx tsx --test test/queue.push-message.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createECDH, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";

import { WAITING_KINDS, type WaitingItem, type WaitingKind } from "../src/server/queue/items.js";
import type { PushSigner } from "../src/server/queue/push-key.js";
import { PUSH_MESSAGE, type PushMessage, type PushRequest, buildPushMessage, buildPushRequest, encryptContent } from "../src/server/queue/push-message.js";
import { COMPUTER_PUSH_HOST, buildBrowserKeys, buildPushAddress, openPushBody } from "./lib/push-fixtures.js";

const NOW = Date.parse("2026-12-27T09:30:15.250Z");
const SEED = 1;
const HOUR_S = 3_600;

const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const point = pair.publicKey.export({ format: "jwk" });
const signer: PushSigner = {
  publicKey: Buffer.concat([Buffer.of(4), Buffer.from(point.x ?? "", "base64url"), Buffer.from(point.y ?? "", "base64url")]).toString("base64url"),
  sign: (data) => sign("sha256", data, { key: pair.privateKey, dsaEncoding: "ieee-p1363" }),
};

function buildTarget() {
  const keys = buildBrowserKeys(SEED);
  return {
    id: 7n,
    remoteDeviceId: null,
    address: buildPushAddress(SEED),
    p256dh: Uint8Array.from(Buffer.from(keys.p256dh, "base64url")),
    auth: Uint8Array.from(Buffer.from(keys.auth, "base64url")),
    lastAnnouncedItemId: 0n,
  };
}

const buildItems = (kind: WaitingKind, count: number, from = 1): WaitingItem[] =>
  Array.from({ length: count }, (_, index) => ({ id: BigInt(from + index), kind }));

const buildRequest = (message: PushMessage): PushRequest => buildPushRequest(buildTarget(), message, signer, NOW);

describe("what a message states", () => {
  test("every waiting item by kind, approvals first, and the one new item's number and kind", () => {
    const waiting = [...buildItems("report", 3), ...buildItems("prompt", 1, 10), ...buildItems("approval", 2, 20)];
    const message = buildPushMessage([{ id: 21n, kind: "approval" }], waiting);
    assert.deepEqual(message, { newCount: 1, item: { id: 21, kind: "approval" }, waiting: { approval: 2, prompt: 1, decision: 0, report: 3 } });
    assert.equal(Object.keys(message.waiting)[0], "approval");
  });

  test("no item number unless exactly one item is new", () => {
    const items = buildItems("decision", 2);
    assert.deepEqual([buildPushMessage(items, items), buildPushMessage([], items)].map(({ newCount, item }) => ({ newCount, item })), [
      { newCount: 2, item: null },
      { newCount: 0, item: null },
    ]);
  });

  test("a count stops one past the largest number shown", () => {
    const items = buildItems("report", PUSH_MESSAGE.COUNT_MAX + 50);
    const { newCount, waiting } = buildPushMessage(items, items);
    assert.deepEqual([newCount, waiting.report], [PUSH_MESSAGE.COUNT_MAX, PUSH_MESSAGE.COUNT_MAX]);
  });

  test("nothing else an item carries reaches the message, its headers or its address", () => {
    const mark = "do-not-show-this";
    const hostile = { id: 5n, kind: "approval" as const, title: mark, body: mark, sessionName: mark, tool: mark, target: `/${mark}`, options: [{ code: mark }], isWithheld: mark };
    const request = buildRequest(buildPushMessage([hostile], [hostile]));
    const { content } = openPushBody(request.body, SEED);
    assert.deepEqual(JSON.parse(content), { newCount: 1, item: { id: 5, kind: "approval" }, waiting: { approval: 1, prompt: 0, decision: 0, report: 0 } });
    assert.ok(!JSON.stringify([content, request.headers, request.address]).includes(mark));
  });
});

describe("what the push service can see", () => {
  test("one length and the same clear headers for every kind, the largest message and the test", () => {
    const largest = buildPushMessage([{ id: BigInt(Number.MAX_SAFE_INTEGER), kind: "approval" }], WAITING_KINDS.flatMap((kind) => buildItems(kind, 500)));
    const messages = [...WAITING_KINDS.map((kind) => buildPushMessage(buildItems(kind, 1), buildItems(kind, 1))), largest, buildPushMessage([], [])];
    const seen = messages.map((message) => {
      const { headers, body } = buildRequest(message);
      return JSON.stringify({ length: body.length, headers: { ...headers, authorization: headers.authorization?.length } });
    });
    assert.deepEqual([...new Set(seen)], [seen[0]]);
  });

  test("a waiting message lapses after a day and gives way to a newer one", () => {
    const { ttl, topic, urgency } = buildRequest(buildPushMessage([], [])).headers;
    assert.deepEqual({ ttl, topic, urgency }, { ttl: String(24 * HOUR_S), topic: "queue", urgency: "normal" });
  });

  test("the signed token names the service's origin, the public project and at most twelve hours, and the key beside it proves it", () => {
    const [, token = "", key = ""] = /^vapid t=([^,]+), k=(.+)$/.exec(buildRequest(buildPushMessage([], [])).headers.authorization ?? "") ?? [];
    const [head = "", claims = "", signature = ""] = token.split(".");
    const read = (part: string): Record<string, unknown> => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    const { exp, ...named } = read(claims);
    assert.deepEqual([read(head), named], [{ typ: "JWT", alg: "ES256" }, { aud: `https://${COMPUTER_PUSH_HOST}`, sub: "https://github.com/bettep-dev/glass-atrium" }]);
    const lifeS = Number(exp) - NOW / 1_000;
    assert.ok(lifeS > 0 && lifeS <= 12 * HOUR_S, `the token lives ${lifeS} s`);
    const [x, y] = [Buffer.from(key, "base64url").subarray(1, 33), Buffer.from(key, "base64url").subarray(33)].map((half) => half.toString("base64url"));
    const verifier = createPublicKey({ key: { kty: "EC", crv: "P-256", x, y }, format: "jwk" });
    assert.ok(verify("sha256", Buffer.from(`${head}.${claims}`), { key: verifier, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));
  });
});

describe("the encryption", () => {
  // every value below is printed in the standard, in section 5 and appendix A
  test("gives the published example of RFC 8291, byte for byte", () => {
    const read = (text: string): Buffer => Buffer.from(text, "base64url");
    const pairOfExample = createECDH("prime256v1");
    pairOfExample.setPrivateKey(read("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"));
    const browser = {
      p256dh: Uint8Array.from(read("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")),
      auth: Uint8Array.from(read("BTBZMqHH6r4Tts7J_aSIgg")),
    };
    const content = Buffer.from("When I grow up, I want to be a watermelon");
    const body = encryptContent(content, browser, content.length, { salt: read("DGv6ra1nlYgDCS1FRnbzlw"), pair: pairOfExample });
    assert.equal(
      body.toString("base64url"),
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  test("two messages of one content share neither salt nor one-time key", () => {
    const [first, second] = [1, 2].map(() => openPushBody(buildRequest(buildPushMessage([], [])).body, SEED));
    assert.equal(first?.content, second?.content);
    assert.notEqual(first?.salt, second?.salt);
    assert.notEqual(first?.oneTimeKey, second?.oneTimeKey);
  });

  test("a browser key off the curve is refused, and the error does not quote it", () => {
    const target = buildTarget();
    target.p256dh[40] = (target.p256dh[40] ?? 0) ^ 1;
    assert.throws(
      () => buildPushRequest(target, buildPushMessage([], []), signer, NOW),
      (error: Error) => !error.message.includes(Buffer.from(target.p256dh).toString("base64url")) && !error.message.includes(target.address),
    );
  });

  test("a content past the fixed length is refused, never sent longer", () => {
    assert.throws(() => encryptContent(Buffer.alloc(PUSH_MESSAGE.CONTENT_BYTES + 1), buildTarget(), PUSH_MESSAGE.CONTENT_BYTES), RangeError);
  });
});
