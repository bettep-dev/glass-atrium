// A registered device's own notifications: what its page may know of them. Registered by the remote app alone, behind the gate
// (routes.ts → registerRemoteDeviceRoutes) → the loopback listener has none of these routes.
// SECURITY: the device is the one the gate admitted, never a value of the request → nothing here reaches another device's
// subscription or one of this computer. A reply holds a digest, a fixed word or a fixed code, never an address or a browser's key.

import type { FastifyInstance } from "fastify";

import { getPrisma } from "../db.js";
import { type PushListing, findDeviceSubscription } from "../queue/push-subscriptions.js";
import { type PushBrowserView, type PushKeyView, type PushRouteDeps, getBrowserView, getKeyView, getPushKeyAccess } from "../routes/queue-push.js";
import { handleQueueRequest } from "../routes/queue-request.js";
import { getAdmittedDeviceOrThrow, refuseOtherOrigin } from "./gate.js";
import type { AccessState } from "./start.js";

export const REMOTE_PUSH_PATH = {
  STATE: "/api/remote/push",
} as const;

export interface RemotePushDeps extends Pick<PushRouteDeps, "sender" | "key"> {
  /** what the sender asks too → a device is sent to only while it is `on` */
  readonly getRemoteState: () => AccessState;
  /** each takes the device of the caller's session and reaches its row alone */
  readonly store: {
    readonly find: (remoteDeviceId: bigint) => Promise<PushListing | null>;
  };
}

/** What main.ts hands to the start of remote access, which adds its own state. */
export type RemotePushParts = Omit<RemotePushDeps, "getRemoteState">;

/** @param keyDir - named by the caller, so no test makes a key in the real folder unasked */
export function getRemotePushParts(sender: RemotePushDeps["sender"], keyDir: string): RemotePushParts {
  return {
    sender,
    key: getPushKeyAccess(keyDir),
    store: { find: (remoteDeviceId) => findDeviceSubscription(getPrisma(), remoteDeviceId) },
  };
}

export function registerRemotePushRoutes(app: FastifyInstance, deps: RemotePushDeps): void {
  app.get(REMOTE_PUSH_PATH.STATE, { onRequest: refuseOtherOrigin }, (request, reply) =>
    handleQueueRequest(request, reply, { route: REMOTE_PUSH_PATH.STATE, work: () => getState(deps, getAdmittedDeviceOrThrow(request).id) }),
  );
}

interface RemotePushState {
  readonly remoteAccess: AccessState;
  readonly key: PushKeyView;
  /** the caller's own; null → off on this device */
  readonly subscription: PushBrowserView | null;
}

/** Reads only: a key is never made here → a request without the page's CSRF value changes nothing. */
async function getState({ sender, key, getRemoteState, store }: RemotePushDeps, deviceId: bigint): Promise<RemotePushState> {
  const [held, own] = await Promise.all([key.get(), store.find(deviceId)]);
  return { remoteAccess: getRemoteState(), key: getKeyView(held), subscription: own === null ? null : getBrowserView(sender, own) };
}
