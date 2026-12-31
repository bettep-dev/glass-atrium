// A registered device's own notifications: what its page may know of them, turn on, turn off. Registered by the remote app
// alone, behind the gate (routes.ts → registerRemoteDeviceRoutes) → the loopback listener has none of these routes.
// The body limit, the refusal codes and the audit row's shape are this computer's routes' own (routes/queue-push.ts).
// SECURITY: the device is the one the gate admitted, never a value of the request → no answer tells of another device's
// subscription or one of this computer, and no address or browser's key is in a reply, an audit row or a log line.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { getPrisma } from "../db.js";
import { setAuditTarget } from "../middleware/audit-log.js";
import {
  type DevicePushStoring,
  type PushListing,
  type PushSubscriptionInput,
  deleteOwnDeviceSubscription,
  findDeviceSubscription,
  putDeviceSubscription,
} from "../queue/push-subscriptions.js";
import { remotePushSubscribeBodySchema } from "../queue/schemas.js";
import {
  type PushBrowserView,
  type PushKeyView,
  type PushRouteDeps,
  type PushSwitched,
  PUSH_SWITCH,
  getBrowserView,
  getKeyRefusal,
  getKeyView,
  getPushKeyAccess,
  sendSwitched,
} from "../routes/queue-push.js";
import { handleParsed, handleQueueRequest } from "../routes/queue-request.js";
import { getAdmittedDeviceOrThrow, getRemoteActor, getSourceAddress, refuseOtherOrigin } from "./gate.js";
import { WindowLimiter, buildWindowLimitHook } from "./limits.js";
import { EMPTY_BODY_LIMIT_BYTES, refuseBody } from "./request-body.js";
import type { AccessState } from "./start.js";

export const REMOTE_PUSH_PATH = {
  STATE: "/api/remote/push",
  SUBSCRIBE: "/api/remote/push/subscribe",
  UNSUBSCRIBE: "/api/remote/push/unsubscribe",
} as const;

export interface RemotePushDeps extends Pick<PushRouteDeps, "sender" | "key"> {
  /** what the sender asks too → a device is sent to only while it is `on` */
  readonly getRemoteState: () => AccessState;
  /** each takes the device of the caller's session and reaches its row alone */
  readonly store: {
    readonly find: (remoteDeviceId: bigint) => Promise<PushListing | null>;
    readonly put: (remoteDeviceId: bigint, input: PushSubscriptionInput) => Promise<DevicePushStoring>;
    /** @returns the subscription's number, null when the device had none */
    readonly delete: (remoteDeviceId: bigint) => Promise<bigint | null>;
  };
}

/** What main.ts hands to the start of remote access, which adds its own state. */
export type RemotePushParts = Omit<RemotePushDeps, "getRemoteState">;

/** @param keyDir - named by the caller, so no test makes a key in the real folder unasked */
export function getRemotePushParts(sender: RemotePushDeps["sender"], keyDir: string): RemotePushParts {
  return {
    sender,
    key: getPushKeyAccess(keyDir),
    store: {
      find: (remoteDeviceId) => findDeviceSubscription(getPrisma(), remoteDeviceId),
      put: (remoteDeviceId, input) => putDeviceSubscription(getPrisma(), remoteDeviceId, input),
      delete: (remoteDeviceId) => deleteOwnDeviceSubscription(getPrisma(), remoteDeviceId),
    },
  };
}

export function registerRemotePushRoutes(app: FastifyInstance, deps: RemotePushDeps, now: () => number): void {
  // one window of each device for on and off, asked before the body, the audit row and the database → a refused press holds no connection
  const limitPresses = buildWindowLimitHook(new WindowLimiter(PUSH_SWITCH.LIMIT, now), (request) => String(getAdmittedDeviceOrThrow(request).id));
  app.get(REMOTE_PUSH_PATH.STATE, { onRequest: refuseOtherOrigin }, (request, reply) =>
    handleQueueRequest(request, reply, { route: REMOTE_PUSH_PATH.STATE, work: () => getState(deps, getAdmittedDeviceOrThrow(request).id) }),
  );
  app.post(REMOTE_PUSH_PATH.SUBSCRIBE, { bodyLimit: PUSH_SWITCH.BODY_BYTES_MAX, onRequest: limitPresses }, (request, reply) =>
    handleParsed(request, reply, {
      route: REMOTE_PUSH_PATH.SUBSCRIBE,
      schema: remotePushSubscribeBodySchema,
      input: request.body,
      work: (body) => ("makeKey" in body ? makeKey(request, reply, deps) : turnOn(request, reply, { deps, input: body })),
    }),
  );
  // no state asked and no audit row needed (gate.ts → REDUCE_ONLY_ROUTES) → neither keeps a device from turning itself off
  app.post(REMOTE_PUSH_PATH.UNSUBSCRIBE, { bodyLimit: EMPTY_BODY_LIMIT_BYTES, onRequest: [limitPresses, refuseBody] }, (request, reply) =>
    handleQueueRequest(request, reply, { route: REMOTE_PUSH_PATH.UNSUBSCRIBE, work: () => turnOff(request, reply, deps) }),
  );
}

interface RemotePushState {
  readonly remoteAccess: AccessState;
  readonly key: PushKeyView;
  /** the caller's own; null → off on this device */
  readonly subscription: PushBrowserView | null;
}

/** Reads only: a press makes the key (makeKey) → a request without the page's CSRF value changes nothing. */
async function getState({ sender, key, getRemoteState, store }: RemotePushDeps, deviceId: bigint): Promise<RemotePushState> {
  const [held, own] = await Promise.all([key.get(), store.find(deviceId)]);
  return { remoteAccess: getRemoteState(), key: getKeyView(held), subscription: own === null ? null : getBrowserView(sender, own) };
}

type SwitchReply = ReturnType<typeof sendSwitched>;

/** The caller's press before its first turning on; a key that is there already is answered and stays. */
async function makeKey(request: FastifyRequest, reply: FastifyReply, { key, getRemoteState }: RemotePushDeps): Promise<SwitchReply | { ok: true; publicKey: string }> {
  if (getRemoteState() !== "on") return sendSwitched(request, reply, { switched: { refusal: "access_not_on" } });
  const held = await key.create(getRemoteActor(getAdmittedDeviceOrThrow(request), getSourceAddress(request)));
  if (held.state !== "ready") return sendSwitched(request, reply, { switched: { refusal: `key_${held.state}` } });
  setAuditTarget(request, { key: held.state });
  return { ok: true, publicKey: held.key };
}

async function turnOn(
  request: FastifyRequest,
  reply: FastifyReply,
  { deps, input }: { readonly deps: RemotePushDeps; readonly input: PushSubscriptionInput },
): Promise<SwitchReply> {
  return sendSwitched(request, reply, { switched: await subscribe(deps, getAdmittedDeviceOrThrow(request).id, input) });
}

async function subscribe({ sender, key, getRemoteState, store }: RemotePushDeps, deviceId: bigint, input: PushSubscriptionInput): Promise<PushSwitched> {
  if (getRemoteState() !== "on") return { refusal: "access_not_on" };
  const refusal = getKeyRefusal(await key.get());
  if (refusal !== null) return { refusal };
  const stored = await store.put(deviceId, input);
  if (stored.outcome !== "stored") return { refusal: stored.outcome };
  const subscriptionId = Number(stored.id);
  // off since the first look → the sender deletes this row with its next pass
  if (getRemoteState() !== "on") return { refusal: "access_not_on", subscriptionId };
  sender.requestTest(stored.id);
  return { subscriptionId };
}

async function turnOff(request: FastifyRequest, reply: FastifyReply, { store }: RemotePushDeps): Promise<SwitchReply> {
  const id = await store.delete(getAdmittedDeviceOrThrow(request).id);
  return sendSwitched(request, reply, { switched: id === null ? { refusal: "not_subscribed" } : { subscriptionId: Number(id) } });
}
