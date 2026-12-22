// Graceful shutdown: a held connection or a remote stop that never ends cannot keep the process past launchd's kill window.
// A child process runs the real shutdown on a loopback app at port 0 (test/lib/shutdown-child.ts) → never the live monitor.

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const MONITOR_DIR = fileURLToPath(new URL("..", import.meta.url));
const CHILD = fileURLToPath(new URL("./lib/shutdown-child.ts", import.meta.url));
// launchd's 20 s SIGKILL window less a margin
const SHUTDOWN_BOUND_MS = 12_000;

interface LogLine {
  readonly msg?: string;
  readonly step?: string;
}

/** Every JSON line the child writes to stdout, appended as it arrives. */
function getLogLines(child: ChildProcess): LogLine[] {
  const lines: LogLine[] = [];
  let pending = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    const parts = (pending + chunk).split("\n");
    pending = parts.pop() ?? "";
    for (const part of parts) if (part.trim() !== "") lines.push(JSON.parse(part) as LogLine);
  });
  return lines;
}

async function getListenPort(lines: LogLine[]): Promise<number> {
  for (;;) {
    const listening = lines.find((line) => line.msg?.startsWith("Server listening at ") === true);
    if (listening?.msg !== undefined) return Number(new URL(listening.msg.slice("Server listening at ".length)).port);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("SIGTERM with a connection held mid-request and a remote stop that never ends still completes, naming each step that timed out", { timeout: 40_000 }, async () => {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
    cwd: MONITOR_DIR,
    env: { PATH: process.env.PATH ?? "", LOG_LEVEL: "info" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = getLogLines(child);
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  const held = new net.Socket();
  // the child's exit may end it as a reset
  held.on("error", () => undefined);
  try {
    const port = await getListenPort(lines);
    await new Promise<void>((resolve) => held.connect(port, "127.0.0.1", resolve));
    // the full request answered → the partial one sent with it is read too: mid-request, never a connection Node's own close ends as idle
    held.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\nGET / HTTP/1.1\r\n");
    await once(held, "data");
    const startedAt = Date.now();
    child.kill("SIGTERM");
    const exit = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), SHUTDOWN_BOUND_MS + 3_000))]);
    const elapsedMs = Date.now() - startedAt;
    assert.deepEqual(exit, [0, null], "the child did not exit 0 on its own");
    assert.ok(elapsedMs <= SHUTDOWN_BOUND_MS, `exited after ${elapsedMs} ms`);
    assert.deepEqual(
      lines.filter((line) => line.step !== undefined).map((line) => line.step),
      ["remote access stop", "loopback app close"],
    );
    assert.ok(lines.some((line) => line.msg === "graceful shutdown complete"));
  } finally {
    held.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});
