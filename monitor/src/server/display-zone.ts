// The zone the page shows times in, sent with the shell document, so the page's first render is already in it.
// A page that learns the zone only from its first health read starts in UTC and mounts a second time when the read lands.

import type { FastifyInstance } from "fastify";

import { isShellPath } from "./owner-session.js";

/** Read at load by public/src/ui.jsx, which spells the same name. */
export const DISPLAY_ZONE_COOKIE = "ga_zone";

// a served shell or its "not modified" answer; any other answer to a shell read carries no zone
const SERVED_STATUSES: ReadonlySet<number> = new Set([200, 304]);

/**
 * Sends the display zone with every shell document this instance serves. Call before the static shell registers.
 * @param zone - the IANA name /api/health reports as `timezone`
 */
export function setDisplayZone(app: FastifyInstance, zone: string): void {
  app.addHook("onSend", async (request, reply, payload: unknown) => {
    if (request.method === "GET" && isShellPath(request.url) && SERVED_STATUSES.has(reply.statusCode)) {
      // no HttpOnly → the page script reads it; no Max-Age → every shell read renews it, so a changed zone never lingers
      reply.header("set-cookie", `${DISPLAY_ZONE_COOKIE}=${encodeURIComponent(zone)}; Path=/; SameSite=Strict`);
    }
    return payload;
  });
}
