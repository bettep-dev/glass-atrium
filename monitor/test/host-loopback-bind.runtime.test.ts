// The addresses the monitor listens on: the two that every name below localhost leads to, and no other. And what its boot log advises when the browser cannot start.
// Each case runs the real main.ts in a child process on a port the system handed out; test/lib/boot-stubs.ts stands in for the database, the browser and the remote listener.
// Runner: npx tsx --test test/host-loopback-bind.runtime.test.ts

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test, { type TestContext, describe } from "node:test";
import assert from "node:assert/strict";

import { buildLaunchFailReason } from "../src/server/clauded-docs/browser-pool.js";

const MAIN = fileURLToPath(new URL("../src/server/main.ts", import.meta.url));
const STUBS = new URL("./lib/boot-stubs.ts", import.meta.url).href;
// boot-stubs.ts → the same two names; not imported, because loading that module patches the process it runs in
const ABSENT_ADDRESS_ENV = "BOOT_STUB_ABSENT_ADDRESS";
const BROWSER_FAIL_REASON_ENV = "BOOT_STUB_BROWSER_FAIL_REASON";
const V4 = "127.0.0.1";
const V6 = "::1";
const ERROR_LEVEL = 50;
const CASE_TIMEOUT = { timeout: 60_000 } as const;

interface LogLine {
  readonly level: number;
  readonly msg?: string;
  readonly address?: string;
  readonly step?: string;
  readonly reason?: string;
  readonly err?: { readonly code?: string };
}

interface Monitor {
  readonly child: ChildProcess;
  readonly port: number;
  readonly lines: LogLine[];
  readonly exited: Promise<[number | null, NodeJS.Signals | null]>;
}

/** Holds a port on one address as another program would. */
async function holdPort(address: string, port: number): Promise<net.Server> {
  const holder = net.createServer((socket) => socket.end("another program")).listen({ host: address, port });
  await once(holder, "listening");
  return holder;
}

function closeHolder(holder: net.Server): Promise<unknown> {
  return new Promise((resolve) => holder.close(resolve));
}

/**
 * A port that was free on both localhost addresses. main.ts refuses port 0 → it is released here and bound again by the child.
 * @param heldAddress - stays held, as by another program, until the case ends
 */
async function getPort(t: TestContext, heldAddress?: string, attempts = 10): Promise<number> {
  const v4 = await holdPort(V4, 0);
  // a TCP listener's address is always the object form
  const { port } = v4.address() as net.AddressInfo;
  let v6: net.Server;
  try {
    v6 = await holdPort(V6, port);
  } catch (error) {
    await closeHolder(v4);
    if (attempts > 1) return getPort(t, heldAddress, attempts - 1);
    throw error;
  }
  for (const [address, holder] of [[V4, v4], [V6, v6]] as const) {
    if (address === heldAddress) t.after(() => closeHolder(holder));
    else await closeHolder(holder);
  }
  return port;
}

function startMonitor(t: TestContext, port: number, env: Record<string, string> = {}): Monitor {
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--import", STUBS, MAIN], {
    // no .env in the working directory → nothing configured on this machine reaches the child
    cwd: tmpdir(),
    env: { PATH: process.env.PATH ?? "", TMPDIR: tmpdir(), LOG_LEVEL: "info", ATRIUM_MONITOR_PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines: LogLine[] = [];
  let pending = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    const parts = (pending + chunk).split("\n");
    pending = parts.pop() ?? "";
    // the logger writes one JSON object per line
    for (const part of parts) if (part.trim() !== "") lines.push(JSON.parse(part) as LogLine);
  });
  // the "exit" event carries exactly this pair
  const exited = once(child, "exit") as Monitor["exited"];
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  return { child, port, lines, exited };
}

function isBrowserReport(line: LogLine): boolean {
  return line.msg?.startsWith("chromium launch probe ") ?? false;
}

/** Resolves once the boot is past every listener; a child that ends before that fails the case. */
async function waitForBoot(monitor: Monitor): Promise<void> {
  while (!monitor.lines.some(isBrowserReport)) {
    assert.equal(monitor.child.exitCode, null, "the monitor ended during its boot");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function getUrl(address: string, port: number): string {
  return `http://${net.isIPv6(address) ? `[${address}]` : address}:${port}/`;
}

async function isAnswered(address: string, port: number): Promise<boolean> {
  const socket = net.connect({ host: address, port });
  try {
    await once(socket, "connect", { signal: AbortSignal.timeout(2_000) });
    return true;
  } catch {
    return false;
  } finally {
    socket.destroy();
  }
}

/** Every address of this host, a link-local one with the interface it belongs to. */
function getHostAddresses(): string[] {
  const listed = Object.entries(networkInterfaces()).flatMap(([name, entries = []]) =>
    entries.map((entry) => (entry.family === "IPv6" && entry.scopeid !== 0 ? `${entry.address}%${name}` : entry.address)),
  );
  return [...new Set([V4, V6, ...listed])];
}

describe("the monitor's listeners", () => {
  const hosts: { name: string; env: Record<string, string> }[] = [
    { name: "no configured host", env: {} },
    { name: "the IPv6 loopback configured", env: { ATRIUM_MONITOR_HOST: V6 } },
    { name: "the localhost name configured", env: { ATRIUM_MONITOR_HOST: "localhost" } },
    { name: "the IPv4 loopback configured in its IPv6 form", env: { ATRIUM_MONITOR_HOST: `::ffff:${V4}` } },
  ];
  for (const { name, env } of hosts) {
    test(`${name}: both localhost addresses serve the page, no other address of the host answers`, CASE_TIMEOUT, async (t) => {
      const monitor = startMonitor(t, await getPort(t), env);
      await waitForBoot(monitor);
      const [v4Page, v6Page] = await Promise.all(
        [V4, V6].map(async (address) => {
          const response = await fetch(getUrl(address, monitor.port));
          return { status: response.status, body: await response.text() };
        }),
      );
      assert.equal(v4Page?.status, 200);
      assert.deepEqual(v6Page, v4Page);
      const answered = await Promise.all(getHostAddresses().map(async (address) => ((await isAnswered(address, monitor.port)) ? [address] : [])));
      assert.deepEqual(answered.flat(), [V4, V6]);
      assert.deepEqual(monitor.lines.filter((line) => line.address !== undefined), [], "no address reported as not held");
    });
  }
});

describe("an address the monitor cannot hold", () => {
  const causes = [
    { name: "another program holds it", code: "EADDRINUSE", isHeld: true },
    { name: "the host does not have it", code: "EADDRNOTAVAIL", isHeld: false },
  ];
  const required: { name: string; env: Record<string, string> }[] = [
    { name: "the configured address", env: {} },
    { name: "127.0.0.1 beside another configured address", env: { ATRIUM_MONITOR_HOST: V6 } },
  ];
  for (const { name, code, isHeld } of causes) {
    const getSetup = async (t: TestContext, address: string): Promise<{ port: number; env: Record<string, string> }> =>
      isHeld ? { port: await getPort(t, address), env: {} } : { port: await getPort(t), env: { [ABSENT_ADDRESS_ENV]: address } };

    test(`${name}, the second address: the monitor serves the configured one and reports the other as an error`, CASE_TIMEOUT, async (t) => {
      const { port, env } = await getSetup(t, V6);
      const monitor = startMonitor(t, port, env);
      await waitForBoot(monitor);
      assert.equal((await fetch(getUrl(V4, port))).status, 200);
      const reports = monitor.lines.filter((line) => line.address !== undefined);
      assert.deepEqual(
        reports.map((line) => ({ level: line.level, address: line.address, code: line.err?.code })),
        [{ level: ERROR_LEVEL, address: V6, code }],
      );
    });

    for (const address of required) {
      test(`${name}, ${address.name}: the monitor names the cause and ends with status 1`, CASE_TIMEOUT, async (t) => {
        const { port, env } = await getSetup(t, V4);
        const monitor = startMonitor(t, port, { ...env, ...address.env });
        assert.deepEqual(await monitor.exited, [1, null]);
        assert.deepEqual(
          monitor.lines.filter((line) => line.msg === "server bootstrap failed").map((line) => line.err?.code),
          [code],
        );
      });
    }
  }
});

describe("a browser that cannot start", () => {
  const causes = [
    {
      name: "its sandbox stopped it",
      error: new Error("Chromium sandboxing failed!"),
      advice: 'this system does not allow the browser its sandbox, see "HTML export on Linux" in the Glass Atrium README',
    },
    {
      name: "any other cause",
      error: new Error("Executable doesn't exist"),
      advice: "run `npx playwright install chromium` then restart the monitor",
    },
  ];
  for (const { name, error, advice } of causes) {
    test(`${name}: the boot log gives the advice that mends it`, CASE_TIMEOUT, async (t) => {
      // the pool words the reason → a wording main.ts does not know fails here
      const reason = buildLaunchFailReason(error);
      const monitor = startMonitor(t, await getPort(t), { [BROWSER_FAIL_REASON_ENV]: reason });
      await waitForBoot(monitor);
      const report = monitor.lines.find(isBrowserReport);
      assert.deepEqual(
        { level: report?.level, reason: report?.reason, msg: report?.msg },
        { level: ERROR_LEVEL, reason, msg: `chromium launch probe FAILED — html export is broken; ${advice}` },
      );
    });
  }
});

describe("a stop with a connection on the second address", () => {
  const rows = [
    { name: "an idle connection holds nothing up", request: null, timedOutSteps: [] },
    { name: "an open request is waited for, up to the step's bound", request: "GET / HTTP/1.1\r\n", timedOutSteps: ["loopback app close"] },
  ];
  for (const { name, request, timedOutSteps } of rows) {
    test(name, CASE_TIMEOUT, async (t) => {
      const monitor = startMonitor(t, await getPort(t));
      await waitForBoot(monitor);
      await (await fetch(getUrl(V6, monitor.port))).text();
      if (request !== null) {
        const held = net.connect({ host: V6, port: monitor.port });
        t.after(() => held.destroy());
        // the child's exit may end it as a reset
        held.on("error", () => undefined);
        // the full request answered → the partial one sent with it is read too
        held.write(`GET /nowhere HTTP/1.1\r\nHost: [${V6}]:${monitor.port}\r\n\r\n${request}`);
        await once(held, "data");
      }
      monitor.child.kill("SIGTERM");
      assert.deepEqual(await monitor.exited, [0, null]);
      assert.deepEqual(monitor.lines.filter((line) => line.step !== undefined).map((line) => line.step), timedOutSteps);
    });
  }
});
