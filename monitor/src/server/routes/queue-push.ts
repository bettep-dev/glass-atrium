// The three routes of this computer's browser notifications: what the page may know of them, turn on, turn off.
// Registered by the loopback assembly alone (buildApp), behind the Mac page's gate → the remote listener refuses each:
// 403 for a registered device, 401 for a caller without one.
// SECURITY: a push address and a browser's two keys are secrets → taken from a body only; a reply, an audit row and a log line
// hold a digest, a count, a row number or a fixed code.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { getPrisma } from "../db.js";
import { AUDIT_ACTOR, type AuditTarget, setAuditTarget } from "../middleware/audit-log.js";
import { type PushKeyState, createPushKey, getPushPublicKey } from "../queue/push-key.js";
import type { PushSender, PushTrouble } from "../queue/push-sender.js";
import {
  type DevicePushStoring,
  type PushCount,
  type PushListing,
  type PushOverview,
  type PushStoring,
  type PushSubscriptionInput,
  deleteAllSubscriptions,
  deleteBrowserSubscription,
  getSubscriptionOverview,
  putSubscription,
} from "../queue/push-subscriptions.js";
import { pushStateQuerySchema, pushSubscribeBodySchema, pushUnsubscribeBodySchema } from "../queue/schemas.js";
import { refuseUnlessMacPage } from "../remote/admin-routes.js";
import { replyOpaqueError } from "../remote/gate.js";
import { WindowLimiter, buildWindowLimitHook } from "../remote/limits.js";
import { refuseBody } from "../remote/request-body.js";
import { getPageOriginSignal } from "../request-guards.js";
import { setNoStoreHeader } from "../response-headers.js";
import { handleParsed } from "./queue-request.js";

export const PUSH_PATH = {
  STATE: "/api/queue/owner/push",
  SUBSCRIBE: "/api/queue/owner/push/subscribe",
  UNSUBSCRIBE: "/api/queue/owner/push/unsubscribe",
} as const;

/** One budget for on and off together. */
export const PUSH_SWITCH = { LIMIT: { limit: 10, windowMs: 60_000 }, BODY_BYTES_MAX: 4 * 1024 } as const;

type KeyRefusal = "key_absent" | "key_refused";

/** Every refusal of a switch, this computer's and a registered device's (remote/push-routes.ts) → one code and one status for each. */
type PushRefusal = Exclude<(PushStoring | DevicePushStoring)["outcome"], "stored"> | KeyRefusal | "not_subscribed" | "access_not_on";

const REFUSAL_STATUS: Record<PushRefusal, number> = {
  address_invalid: 400,
  host_refused: 400,
  keys_invalid: 400,
  // the gate would refuse this device's next request the same way
  device_removed: 401,
  // an unknown address and a device's own get the same answer → it tells nothing about a device
  not_subscribed: 404,
  address_conflict: 409,
  list_full: 409,
  key_absent: 409,
  key_refused: 409,
  // a device's row stored now would go with the sender's next pass
  access_not_on: 409,
};

export interface PushRouteDeps {
  readonly sender: Pick<PushSender, "requestTest" | "getTrouble">;
  readonly key: {
    readonly get: () => Promise<PushKeyState<string>>;
    /** makes the pair when none exists; every stored subscription goes first, and an audit row counts them under the actor's name */
    readonly create: (actor: string) => Promise<PushKeyState<string>>;
  };
  readonly store: {
    readonly getOverview: () => Promise<PushOverview>;
    readonly put: (input: PushSubscriptionInput) => Promise<PushStoring>;
    /** a browser of this computer alone; null when it holds no such address */
    readonly delete: (address: string) => Promise<bigint | null>;
    readonly deleteAll: () => Promise<PushCount>;
  };
  readonly now?: () => number;
}

/** @param keyDir - named by the caller, so no test makes a key in the real folder unasked */
export function getPushKeyAccess(keyDir: string): PushRouteDeps["key"] {
  return { get: () => getPushPublicKey(keyDir), create: (actor) => createPushKey(getPrisma(), keyDir, actor) };
}

/** @param keyDir - as getPushKeyAccess takes it */
export function getPushRouteDeps(sender: PushRouteDeps["sender"], keyDir: string): PushRouteDeps {
  return {
    sender,
    key: getPushKeyAccess(keyDir),
    store: {
      getOverview: () => getSubscriptionOverview(getPrisma()),
      put: (input) => putSubscription(getPrisma(), input),
      delete: (address) => deleteBrowserSubscription(getPrisma(), address),
      deleteAll: () => deleteAllSubscriptions(getPrisma()),
    },
  };
}

export async function registerPushRoutes(app: FastifyInstance, deps: PushRouteDeps): Promise<void> {
  await app.register(async (scope) => {
    scope.addHook("onRequest", refuseUnlessMacPage);
    scope.addHook("onSend", setNoStoreHeader);
    // a body that does not parse is quoted in the parser's own message
    scope.setErrorHandler(replyOpaqueError);
    scope.get(PUSH_PATH.STATE, { onRequest: refuseBody }, (request, reply) =>
      handleParsed(request, reply, {
        route: PUSH_PATH.STATE,
        schema: pushStateQuerySchema,
        input: request.query,
        work: ({ makeKey }) => getState(deps, makeKey === undefined ? deps.key.get : () => deps.key.create(AUDIT_ACTOR)),
      }),
    );
    registerSwitchRoutes(scope, deps);
  });
}

function registerSwitchRoutes(scope: FastifyInstance, deps: PushRouteDeps): void {
  // after the gate → a refused caller uses none of the owner's switches
  const options = { bodyLimit: PUSH_SWITCH.BODY_BYTES_MAX, onRequest: buildWindowLimitHook(new WindowLimiter(PUSH_SWITCH.LIMIT, deps.now ?? Date.now)) };
  scope.post(PUSH_PATH.SUBSCRIBE, options, (request, reply) =>
    handleParsed(request, reply, {
      route: PUSH_PATH.SUBSCRIBE,
      schema: pushSubscribeBodySchema,
      input: request.body,
      work: async (body) => sendOwnSwitched(request, reply, await subscribe(deps, body)),
    }),
  );
  scope.post(PUSH_PATH.UNSUBSCRIBE, options, (request, reply) =>
    handleParsed(request, reply, {
      route: PUSH_PATH.UNSUBSCRIBE,
      schema: pushUnsubscribeBodySchema,
      input: request.body,
      work: async (body) => sendOwnSwitched(request, reply, await unsubscribe(deps, body)),
    }),
  );
}

export type PushKeyView = { readonly state: "ready"; readonly publicKey: string } | { readonly state: "absent" | "refused" };

export interface PushBrowserView {
  readonly digest: string;
  readonly trouble: PushTrouble | null;
}

interface PushState {
  readonly key: PushKeyView;
  readonly count: PushCount;
  /** this computer's browsers → the page finds itself by the digest of the address it holds */
  readonly browsers: readonly PushBrowserView[];
}

async function getState({ sender, store }: PushRouteDeps, getKey: PushRouteDeps["key"]["get"]): Promise<PushState> {
  // first → a key made now has deleted what the overview would count
  const held = await getKey();
  const { count, browsers } = await store.getOverview();
  return { key: getKeyView(held), count, browsers: browsers.map((browser) => getBrowserView(sender, browser)) };
}

/** What a page learns of the key: the public one or that there is none to use, never why. */
export function getKeyView(held: PushKeyState<string>): PushKeyView {
  return held.state === "ready" ? { state: held.state, publicKey: held.key } : { state: held.state };
}

/** What a page learns of its own browser, never its row number. */
export function getBrowserView(sender: Pick<PushSender, "getTrouble">, { id, digest }: PushListing): PushBrowserView {
  return { digest, trouble: sender.getTrouble(id) };
}

/** What a switch did, as its audit row names it; a refusal names the subscription only when one was stored all the same. */
export type PushSwitched =
  | { readonly refusal: PushRefusal; readonly subscriptionId?: number }
  | { readonly subscriptionId: number }
  | { readonly count: PushCount };

/** Null → there is a key to subscribe with. */
export function getKeyRefusal({ state }: PushKeyState<string>): KeyRefusal | null {
  return state === "ready" ? null : `key_${state}`;
}

async function subscribe({ key, sender, store }: PushRouteDeps, input: PushSubscriptionInput): Promise<PushSwitched> {
  const refusal = getKeyRefusal(await key.get());
  if (refusal !== null) return { refusal };
  const stored = await store.put(input);
  if (stored.outcome !== "stored") return { refusal: stored.outcome };
  sender.requestTest(stored.id);
  return { subscriptionId: Number(stored.id) };
}

async function unsubscribe({ store }: PushRouteDeps, body: { readonly address: string } | { readonly all: true }): Promise<PushSwitched> {
  if ("all" in body) return { count: await store.deleteAll() };
  const id = await store.delete(body.address);
  return id === null ? { refusal: "not_subscribed" } : { subscriptionId: Number(id) };
}

/** The gate admits fetch metadata alone, so no page origin is needed to name the signal. */
function sendOwnSwitched(request: FastifyRequest, reply: FastifyReply, switched: PushSwitched): PushSwitchReply {
  return sendSwitched(request, reply, { switched, facts: { signal: getPageOriginSignal(request.headers, new Set()) } });
}

type PushSwitchReply = { readonly ok: true } | { readonly error: PushRefusal };

/**
 * The reply of one switch and what its audit row says of it.
 * @param facts - what the row holds beside the outcome; never an address or a browser's key
 */
export function sendSwitched(
  request: FastifyRequest,
  reply: FastifyReply,
  { switched, facts }: { readonly switched: PushSwitched; readonly facts?: AuditTarget },
): PushSwitchReply {
  setAuditTarget(request, { ...facts, ...switched });
  if (!("refusal" in switched)) return { ok: true };
  reply.code(REFUSAL_STATUS[switched.refusal]);
  return { error: switched.refusal };
}
