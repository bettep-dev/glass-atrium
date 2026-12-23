// The page session in tests: the cookie of an app built by buildApp (read the shell as the page does), and the mark
// for a bare instance whose suite measures something other than the session.

import assert from "node:assert/strict";

import type { FastifyInstance } from "fastify";

import { setOwnerSessionGuardedElsewhere } from "../../src/server/owner-session.js";

/**
 * @param host - a loopback name at the app's port, as the page's address bar holds it
 * @returns the Cookie header value a page request carries after loading the shell (`name=value`)
 */
export async function getOwnerCookie(app: FastifyInstance, host: string): Promise<string> {
  const shell = await app.inject({ method: "GET", url: "/", headers: { host, "sec-fetch-site": "none" } });
  const [cookie] = shell.cookies;
  assert.ok(cookie, `the shell read at ${host} set no cookie (status ${shell.statusCode})`);
  return `${cookie.name}=${cookie.value}`;
}

/**
 * Marks a bare test instance as asking for no page session, the way the remote listener's root instance is marked.
 *
 * An instance given neither this mark nor a session refuses every owner request before the handler runs. A suite
 * that measures a route's own behaviour on a bare instance says so with this call; a suite that measures the
 * session gives its instance one with setOwnerSession, or builds the whole app.
 * @param app - the bare instance the suite registers its routes on
 */
export function askForNoOwnerSession(app: FastifyInstance): void {
  setOwnerSessionGuardedElsewhere(app);
}
