// Preload for a child process that runs the real main.ts: every import of the database module, and main.ts's imports of the
// browser, the queue timer and the remote listener, resolve to this module → a boot opens nothing but the loopback listeners.

import { registerHooks } from "node:module";
import { Server } from "node:net";

/** Names the address the child finds missing on its host. */
const ABSENT_ADDRESS_ENV = "BOOT_STUB_ABSENT_ADDRESS";

const DATABASE_IMPORT = /^\.{1,2}\/(?:.*\/)?db\.js$/;
const MAIN = {
  URL: new URL("../../src/server/main.ts", import.meta.url).href,
  IMPORTS: new Set([
    "./clauded-docs/browser-pool.js",
    "./maintenance/html-root-audit.js",
    "./queue/registry.js",
    "./queue/scheduler.js",
    "./remote/start.js",
  ]),
};
// loopback space no host configures → the system's own bind error, not an invented one
const UNASSIGNED_ADDRESS = "::2";

registerHooks({
  resolve: (specifier, context, nextResolve) => {
    const isStubbed = DATABASE_IMPORT.test(specifier) || (context.parentURL === MAIN.URL && MAIN.IMPORTS.has(specifier));
    return isStubbed ? { url: import.meta.url, shortCircuit: true } : nextResolve(specifier, context);
  },
});

const absentAddress = process.env[ABSENT_ADDRESS_ENV];
if (absentAddress !== undefined) {
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (this: Server, ...args: unknown[]): Server {
    const [options] = args;
    const isAbsent = typeof options === "object" && options !== null && "host" in options && options.host === absentAddress;
    // listen returns the server it was called on
    return Reflect.apply(listen, this, isAbsent ? [{ ...options, host: UNASSIGNED_ADDRESS }] : args) as Server;
    // the replacement forwards every overload unchanged
  } as typeof listen;
}

export const assertSessionTimezoneIsUtc = async (): Promise<void> => undefined;
export const disconnectPrisma = async (): Promise<void> => undefined;
// raw reads answer with no rows → the pre-warm goes on to its in-process requests, which start the app before it listens
export const getPrisma = (): { $queryRaw: () => Promise<unknown[]> } => ({ $queryRaw: async () => [] });
export const runWithPoolLimits = async (): Promise<never> => {
  throw new Error("a boot deletes nothing");
};
export const probeBrowserLaunch = async (): Promise<{ status: "ok" }> => ({ status: "ok" });
export const auditHtmlRootAtBoot = async (): Promise<void> => undefined;
export const clearRefusedNames = async (): Promise<number> => 0;
export const getSweepDeps = (): object => ({});
export const startQueueScheduler = (): { stop: () => Promise<void> } => ({ stop: async () => undefined });
export const buildRemoteAccessSwitch = (): { state: "unknown"; boot: () => Promise<void>; stop: () => Promise<void> } => ({
  state: "unknown",
  boot: async () => undefined,
  stop: async () => undefined,
});
