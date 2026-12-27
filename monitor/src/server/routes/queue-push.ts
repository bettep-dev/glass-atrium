// The three routes of this computer's browser notifications: what the page may know of them, turn on, turn off.
// Registered by the loopback assembly alone (buildApp), behind the Mac page's gate → the remote listener answers each with 403.
// SECURITY: a push address and a browser's two keys are secrets → taken from a body only; a reply, an audit row and a log line
// hold a digest, a count, a row number or a fixed code.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { PrismaClient } from "../../generated/prisma/client.js";
import { getPrisma } from "../db.js";
import { type AuditTarget, setAuditTarget } from "../middleware/audit-log.js";
import { type PushKeyState, createPushKey, getPushPublicKey } from "../queue/push-key.js";
import type { PushSender, PushTrouble } from "../queue/push-sender.js";
import {
  type PushCount,
  type PushOverview,
  type PushStoring,
  type PushSubscriptionInput,
  deleteAllSubscriptions,
  deleteBrowserSubscription,
  getSubscriptionOverview,
  putSubscription,
} from "../queue/push-subscriptions.js";
import { pushStateQuerySchema, pushSubscribeBodySchema, pushUnsubscribeBodySchema } from "../queue/schemas.js";
import { refuseBody, refuseUnlessMacPage } from "../remote/admin-routes.js";
import { replyOpaqueError } from "../remote/gate.js";
import { WindowLimiter, buildWindowLimitHook } from "../remote/limits.js";
import { getPageOriginSignal } from "../request-guards.js";
import { setNoStoreHeader } from "../response-headers.js";
import { handleParsed } from "./queue-request.js";

export const PUSH_PATH = {
  STATE: "/api/queue/owner/push",
  SUBSCRIBE: "/api/queue/owner/push/subscribe",
  UNSUBSCRIBE: "/api/queue/owner/push/unsubscribe",
} as const;

/** One budget for on and off together. */
const PUSH_SWITCH = { LIMIT: { limit: 10, windowMs: 60_000 }, BODY_BYTES_MAX: 4 * 1024 } as const;

type PushRefusal = Exclude<PushStoring["outcome"], "stored"> | "key_absent" | "key_refused" | "not_subscribed";

const REFUSAL_STATUS: Record<PushRefusal, number> = {
  address_invalid: 400,
  host_refused: 400,
  keys_invalid: 400,
  // an unknown address and a device's own get the same answer → it tells nothing about a device
  not_subscribed: 404,
  address_conflict: 409,
  list_full: 409,
  key_absent: 409,
  key_refused: 409,
};

export interface PushRouteDeps {
  readonly sender: Pick<PushSender, "requestTest" | "getTrouble">;
  readonly key: {
    readonly get: () => Promise<PushKeyState<string>>;
    /** makes the pair when none exists, and every stored subscription goes first */
    readonly create: () => Promise<PushKeyState<string>>;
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
export function getPushRouteDeps(sender: PushRouteDeps["sender"], keyDir: string, getDb: () => PrismaClient = getPrisma): PushRouteDeps {
  return {
    sender,
    key: { get: () => getPushPublicKey(keyDir), create: () => createPushKey(getDb(), keyDir) },
    store: {
      getOverview: () => getSubscriptionOverview(getDb()),
      put: (input) => putSubscription(getDb(), input),
      delete: (address) => deleteBrowserSubscription(getDb(), address),
      deleteAll: () => deleteAllSubscriptions(getDb()),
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
        work: ({ makeKey }) => getState(deps, makeKey === undefined ? deps.key.get : deps.key.create),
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
      work: async (body) => sendSwitched(request, reply, await subscribe(deps, body)),
    }),
  );
  scope.post(PUSH_PATH.UNSUBSCRIBE, options, (request, reply) =>
    handleParsed(request, reply, {
      route: PUSH_PATH.UNSUBSCRIBE,
      schema: pushUnsubscribeBodySchema,
      input: request.body,
      work: async (body) => sendSwitched(request, reply, await unsubscribe(deps, body)),
    }),
  );
}

interface PushState {
  readonly key: { readonly state: "ready"; readonly publicKey: string } | { readonly state: "absent" | "refused" };
  readonly count: PushCount;
  /** this computer's browsers → the page finds itself by the digest of the address it holds */
  readonly browsers: readonly { readonly digest: string; readonly trouble: PushTrouble | null }[];
}

async function getState({ sender, store }: PushRouteDeps, getKey: PushRouteDeps["key"]["get"]): Promise<PushState> {
  // first → a key made now has deleted what the overview would count
  const held = await getKey();
  const { count, browsers } = await store.getOverview();
  return {
    key: held.state === "ready" ? { state: held.state, publicKey: held.key } : { state: held.state },
    count,
    browsers: browsers.map(({ id, digest }) => ({ digest, trouble: sender.getTrouble(id) })),
  };
}

/** What a switch did, as its audit row names it. */
type PushSwitched = { readonly refusal: PushRefusal } | { readonly subscriptionId: number } | { readonly count: PushCount };

async function subscribe({ key, sender, store }: PushRouteDeps, input: PushSubscriptionInput): Promise<PushSwitched> {
  const held = await key.get();
  if (held.state !== "ready") return { refusal: `key_${held.state}` };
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

function sendSwitched(request: FastifyRequest, reply: FastifyReply, switched: PushSwitched): { ok: true } | { error: PushRefusal } {
  // the gate admits fetch metadata alone, so no page origin is needed to name the signal
  setAuditTarget(request, { signal: getPageOriginSignal(request.headers, new Set()), ...switched } satisfies AuditTarget);
  if (!("refusal" in switched)) return { ok: true };
  reply.code(REFUSAL_STATUS[switched.refusal]);
  return { error: switched.refusal };
}
