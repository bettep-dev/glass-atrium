// Child process for the shutdown test: the real shutdown on a loopback app at port 0, a remote stop that never settles.
// No config, database or remote listener is read → never the live monitor's.

import Fastify from "fastify";

import { logger } from "../../src/server/logger.js";
import { attachShutdown } from "../../src/server/shutdown.js";

const app = Fastify({ loggerInstance: logger });
app.get("/", async () => "ok");
attachShutdown(app, {
  stopQueue: async () => undefined,
  stopRemote: () => new Promise<void>(() => undefined),
  disconnect: async () => undefined,
});
await app.listen({ host: "127.0.0.1", port: 0 });
