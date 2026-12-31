// Every route the loopback and remote assemblies register, on one bare instance: the surface, then the Mac page's
// remote-access routes, the CLI's, the device's and the notification switch. The stand-in deps are never called at registration.

import type { FastifyInstance } from "fastify";

import { registerSurface } from "../../src/server/app.js";
import { type RemoteAccessActs, registerRemoteAdminRoutes } from "../../src/server/remote/admin-routes.js";
import { registerRemoteCliRoutes } from "../../src/server/remote/cli-routes.js";
import { DeviceConnections } from "../../src/server/remote/connections.js";
import { RegistrationCodes } from "../../src/server/remote/registration-code.js";
import { registerRemoteDeviceRoutes } from "../../src/server/remote/routes.js";
import { REMOTE_PRE_AUTH_ROUTES } from "../../src/server/remote/route-classes.js";
import { getPushRouteDeps, registerPushRoutes } from "../../src/server/routes/queue-push.js";
import { IDLE_REMOTE_PUSH } from "./push-fixtures.js";

/** Registers the live route set on `app`; an onRoute hook the caller adds first sees every one. The clauded-docs registrar probes the DB once. */
export async function registerLiveRoutes(app: FastifyInstance): Promise<void> {
  await registerSurface(app);
  const devices = { list: async () => [], revoke: async () => false, revokeAll: async () => [] };
  const audit = { insertEvent: async () => undefined };
  const access: RemoteAccessActs = {
    getConfirmFacts: async () => {
      throw new Error("the confirm read is not part of this test");
    },
    turnOn: async () => ({ outcome: "write_failed", trustedCount: null, trust: null }),
    trust: async () => ({ outcome: "write_failed", trustedCount: null }),
    setOff: async () => "write_failed",
    close: async () => undefined,
    getSetupFacts: async () => {
      throw new Error("the setup read is not part of this test");
    },
    readCertificate: async () => null,
    isListening: false,
    pendingStage: null,
  };
  await registerRemoteAdminRoutes(app, {
    codes: new RegistrationCodes(),
    devices,
    connections: new DeviceConnections(),
    audit,
    access,
  });
  await registerRemoteCliRoutes(app, { devices, connections: new DeviceConnections(), audit });
  await registerRemoteDeviceRoutes(app, {
    preAuthRoutes: REMOTE_PRE_AUTH_ROUTES,
    registration: { codes: new RegistrationCodes(), createDevice: async () => ({ outcome: "cap_reached" }) },
    device: {
      revoke: async () => false,
      revokeAll: async () => [],
      markOff: () => undefined,
      turnOff: () => undefined,
      push: { ...IDLE_REMOTE_PUSH, getRemoteState: () => "off" },
    },
    connections: new DeviceConnections(),
    audit: { insertIntent: async () => 1n, setResult: async () => undefined, insertEvent: async () => undefined },
  });
  await registerIdlePushRoutes(app);
}

/** The notification routes with a sender that does nothing; the key folder and the store are reached by an answer alone. */
export function registerIdlePushRoutes(app: FastifyInstance): Promise<void> {
  return registerPushRoutes(app, getPushRouteDeps({ requestTest: () => undefined, getTrouble: () => null }, "/no-key-folder"));
}
