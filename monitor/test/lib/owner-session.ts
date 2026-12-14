// The page session of an app built by buildApp: read the shell as the page does, hand back the cookie it set.

import assert from "node:assert/strict";

import type { FastifyInstance } from "fastify";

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
