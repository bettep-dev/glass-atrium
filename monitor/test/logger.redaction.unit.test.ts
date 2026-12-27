// Logger redaction: device cookies, the CSRF header, the registration code and a browser's push subscription never reach a log line.

import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";

import pino from "pino";

import { LOGGER_OPTIONS } from "../src/server/logger.js";
import { CSRF_HEADER } from "../src/server/remote/session.js";

function getLogLine(entry: Record<string, unknown>): string {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString("utf8"));
      done();
    },
  });
  pino({ ...LOGGER_OPTIONS, level: "info" }, sink).info(entry, "request");
  assert.equal(lines.length, 1);
  return lines[0]!;
}

const shapes: readonly { name: string; build: (value: string) => Record<string, unknown> }[] = [
  { name: "request cookie header", build: (value) => ({ req: { headers: { cookie: `ga_device=${value}` } } }) },
  { name: "bare cookie header", build: (value) => ({ headers: { cookie: `ga_device=${value}` } }) },
  { name: "response set-cookie header", build: (value) => ({ res: { headers: { "set-cookie": `ga_device=${value}; Secure` } } }) },
  { name: "request CSRF header", build: (value) => ({ req: { headers: { [CSRF_HEADER]: value } } }) },
  { name: "bare CSRF header", build: (value) => ({ headers: { [CSRF_HEADER]: value } }) },
  { name: "registration code in a body", build: (value) => ({ body: { code: value, label: "Owner iPad" } }) },
  { name: "registration code in a nested body", build: (value) => ({ req: { body: { code: value } } }) },
  { name: "push address in a body", build: (value) => ({ body: { address: `https://push.example/${value}` } }) },
  { name: "push address in a nested body", build: (value) => ({ req: { body: { address: `https://push.example/${value}` } } }) },
  { name: "push address of a stored browser", build: (value) => ({ target: { address: `https://push.example/${value}` } }) },
  { name: "browser's push keys in a body", build: (value) => ({ body: { keys: { p256dh: value } } }) },
  { name: "browser's push keys in a nested body", build: (value) => ({ req: { body: { keys: { p256dh: value } } } }) },
  { name: "browser's push keys by their bare name", build: (value) => ({ keys: [value] }) },
  { name: "public key by its bare name", build: (value) => ({ p256dh: value }) },
  { name: "shared value by its bare name", build: (value) => ({ auth: value }) },
  { name: "public key of a stored browser", build: (value) => ({ target: { p256dh: value } }) },
  { name: "shared value of a stored browser", build: (value) => ({ target: { auth: value } }) },
  { name: "signed header of a push request", build: (value) => ({ headers: { authorization: `vapid t=${value}` } }) },
  { name: "signed header of a nested push request", build: (value) => ({ request: { headers: { authorization: `vapid t=${value}` } } }) },
];

for (const shape of shapes) {
  test(`redacts the ${shape.name}`, () => {
    const value = randomBytes(12).toString("hex");
    const line = getLogLine(shape.build(value));
    assert.ok(!line.includes(value), `value leaked: ${line}`);
    assert.match(line, /\[REDACTED\]/);
  });
}

test("keeps the caller's address of a refused remote connection", () => {
  assert.match(getLogLine({ reason: "connection_cap", address: "192.0.2.7" }), /"address":"192\.0\.2\.7"/);
});

test("keeps the fields around a redacted one", () => {
  const line = getLogLine({ body: { code: randomBytes(4).toString("hex"), label: "Owner iPad" } });
  assert.match(line, /"label":"Owner iPad"/);
});
